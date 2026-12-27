import { isFastFailResponse, retryAfterFromResponse } from "../api/retry-after";
import { safeRealtimeUrl } from "../links";
import { positiveSeconds } from "../room/bridge-requests";
import type { DocumentRef } from "../mapping";
import type { AskedStep, RoomSteps, RoomToken, TokenSource } from "../token-source";
import { type Bearer, withBearer } from "./bearer";
import { GIT_PROVIDER, HASH_ALGORITHMS_HEADER, normalizeServer, PLUGIN_OUTDATED_CODE, SUPPORTED_HASH_ALGORITHMS, VERSION_HEADER } from "./config";
import { noteBranch } from "./note-branch";
import { DELETED_WORDS, DOCUMENT_DELETED_CODE } from "../deleted-words";
import { AuthError, GITHUB_RECONNECT_CODE, GITHUB_RECONNECT_MESSAGE, NETWORK_MESSAGE, ROOM_ENDED_MESSAGE, SIGNED_OUT_MESSAGE } from "./errors";
import { jsonObject, type Transport } from "./transport";
import { GITHUB_UNAVAILABLE_CODE } from "../shared/review-flow";

export interface TokenSourceOptions {
  server: string;
  version: string;
  auth: Bearer;
  transport: Transport;
  pendingSteps?: (doc: DocumentRef) => readonly AskedStep[];
  onOutdated?: (message: string) => void;
  onGithubFastFail?: (retryAfterMs: number | undefined) => void;
  onGithubHealthy?: () => void;
  visibleOf?: (doc: DocumentRef) => boolean;
  heldOf?: () => ReadonlyArray<{ room: string; visible: boolean }>;
  onEvicted?: (rooms: readonly string[]) => void;
  now?: () => number;
}

const MOST_STEPS = 16;
const RETIRED_TTL_MS = 15 * 60_000;
const MAX_RETIRED = 500;

export class RoomTokenError extends AuthError {
  constructor(
    code: AuthError["code"],
    message: string,
    status: number,
    readonly reason: string | null,
    readonly deletedAt?: number,
    readonly retryAfterMs?: number,
  ) {
    super(code, message, status);
    this.name = "RoomTokenError";
  }
}

const ROOM_ENDED = "room_ended";

const renamedPathOf = (answer: Answer): string | null => {
  if (answer.reason !== ROOM_ENDED) return null;
  const moved = answer.body?.renamedTo;
  const path = typeof moved === "object" && moved !== null ? (moved as { path?: unknown }).path : undefined;
  return typeof path === "string" && path !== "" ? path : null;
};

const OLD_SERVER_WAIT_S = 60;

const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string");

const timeOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

function stepsOf(value: unknown): RoomSteps["said"] {
  if (typeof value !== "object" || value === null) return null;
  const { before, after } = value as Record<string, unknown>;
  return isIds(before) && isIds(after) ? { before, after } : null;
}

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
  reason: string | null;
  message: string | null;
  retryAfterMs?: number;
  fastFail?: boolean;
}

export type BridgeReason = "full";

export type RoomTokenAnswer = RoomToken & { bridgeWaitSeconds?: number; bridgeReason?: BridgeReason; bridgeStartingSeconds?: number };

export type BridgeAskAnswer = { steps?: RoomSteps; bridgeWaitSeconds?: number; bridgeReason?: BridgeReason; bridgeStartingSeconds?: number };

function bridgeHintFrom(body: Record<string, unknown> | null): { waitSeconds?: number; reason?: BridgeReason; startingSeconds?: number } {
  if (!body) return {};
  const bridge = typeof body.bridge === "object" && body.bridge !== null ? (body.bridge as { waitSeconds?: unknown; reason?: unknown; startingSeconds?: unknown }) : null;
  const rawWait = bridge?.waitSeconds ?? body.bridgeWaitSeconds;
  const waitSeconds = typeof rawWait === "number" && Number.isFinite(rawWait) && rawWait > 0 ? rawWait : undefined;
  const rawReason = bridge?.reason ?? body.bridgeReason;
  const reason = rawReason === "full" ? ("full" as const) : undefined;
  const startingSeconds = positiveSeconds(bridge?.startingSeconds);
  return { ...(waitSeconds === undefined ? {} : { waitSeconds }), ...(reason === undefined ? {} : { reason }), ...(startingSeconds === undefined ? {} : { startingSeconds }) };
}

export class SpecgitTokenSource implements TokenSource {
  private readonly server: string;
  private readonly joinedAt = new Map<string, number>();
  private readonly retiredPaths = new Map<string, number>();
  private readonly now: () => number;
  onGithubFastFail?: (retryAfterMs: number | undefined) => void;
  onGithubHealthy?: () => void;
  keeps?: (doc: DocumentRef) => { joined(): void } | null;

  constructor(private readonly options: TokenSourceOptions) {
    this.server = normalizeServer(options.server);
    this.now = options.now ?? Date.now;
    this.onGithubFastFail = options.onGithubFastFail;
    this.onGithubHealthy = options.onGithubHealthy;
  }

  private readonly renamedListeners = new Set<(doc: DocumentRef, to: string) => void>();

  onRenamed(listener: (doc: DocumentRef, to: string) => void): () => void {
    this.renamedListeners.add(listener);
    return () => void this.renamedListeners.delete(listener);
  }

  private noteRenamed(doc: DocumentRef, answer: Answer): void {
    const to = renamedPathOf(answer);
    if (to !== null) for (const listener of [...this.renamedListeners]) listener(doc, to);
  }

  private static keyOf(doc: DocumentRef): string {
    return `${doc.repo.toLowerCase()}\n${doc.path}`;
  }

  retire(doc: DocumentRef): void {
    const key = SpecgitTokenSource.keyOf(doc);
    this.joinedAt.delete(key);
    this.retiredPaths.delete(key);
    this.retiredPaths.set(key, this.now());
    while (this.retiredPaths.size > MAX_RETIRED) {
      const oldest = this.retiredPaths.keys().next().value;
      if (oldest === undefined) break;
      this.retiredPaths.delete(oldest);
    }
  }

  unretire(doc: DocumentRef): void {
    const key = SpecgitTokenSource.keyOf(doc);
    this.retiredPaths.delete(key);
    this.joinedAt.delete(key);
  }

  private isRetired(key: string): boolean {
    const at = this.retiredPaths.get(key);
    if (at === undefined) return false;
    if (this.now() - at > RETIRED_TTL_MS) {
      this.retiredPaths.delete(key);
      return false;
    }
    return true;
  }

  async roomToken(doc: DocumentRef, options: { session?: string | null; active?: boolean; visible?: boolean; create?: boolean } = {}): Promise<RoomTokenAnswer> {
    const [owner, repo, ...rest] = doc.repo.split("/");
    if (!owner || !repo || rest.length > 0) throw new RoomTokenError("unexpected", `"${doc.repo}" isn't a repository name like owner/name.`, 0, null);
    const key = SpecgitTokenSource.keyOf(doc);

    const joinedAt = this.joinedAt.get(key);
    const kept = this.keeps?.(doc) ?? null;
    const create = joinedAt === undefined && kept === null && (options.create === true || this.isRetired(key));
    const asked = (this.options.pendingSteps?.(doc) ?? []).slice(-MOST_STEPS).map(({ id, sent }) => ({ id, sent }));
    const session = joinedAt !== undefined && asked.length > 0 && options.session ? { session: options.session } : {};
    const body = { provider: GIT_PROVIDER, owner, repo, branch: noteBranch(doc.repo), path: doc.path, ...(joinedAt === undefined ? {} : { joinedAt }), ...(create ? { create: true } : {}), ...(asked.length === 0 ? {} : { steps: asked.map((step) => step.id) }), ...session, ...(options.active === true ? { active: true } : {}), ...this.visibility(doc, options.visible) };
    const answer = await withBearer(this.options.auth, (token) => this.ask(token, body));
    if (answer.status !== 200) {
      this.noteRenamed(doc, answer);
      throw this.failure(answer);
    }
    const token = this.joined(key, answer.body, asked);
    kept?.joined();
    return token;
  }

  async askForBridge(doc: DocumentRef, options: { session?: string | null; active?: boolean; visible?: boolean } = {}): Promise<BridgeAskAnswer> {
    const [owner, repo, ...rest] = doc.repo.split("/");
    if (!owner || !repo || rest.length > 0) throw new RoomTokenError("unexpected", `"${doc.repo}" isn't a repository name like owner/name.`, 0, null);
    const key = SpecgitTokenSource.keyOf(doc);
    const joinedAt = this.joinedAt.get(key);
    const asked = (this.options.pendingSteps?.(doc) ?? []).slice(-MOST_STEPS).map(({ id, sent }) => ({ id, sent }));
    const body = { provider: GIT_PROVIDER, owner, repo, branch: noteBranch(doc.repo), path: doc.path, ...(joinedAt === undefined ? {} : { joinedAt }), ...(asked.length === 0 ? {} : { steps: asked.map((step) => step.id) }), ...(joinedAt !== undefined && asked.length > 0 && options.session ? { session: options.session } : {}), ...(options.active === true ? { active: true } : {}), ...this.visibility(doc, options.visible), bridgeAsk: true };
    const answer = await withBearer(this.options.auth, (token) => this.ask(token, body));
    if (answer.status !== 200) {
      this.noteRenamed(doc, answer);
      throw this.failure(answer);
    }
    const hint = bridgeHintFrom(answer.body);
    const old = typeof answer.body?.token === "string";
    const seconds = hint.waitSeconds ?? 0;
    const wait = old ? Math.max(seconds, OLD_SERVER_WAIT_S) : seconds;
    const failed = answer.body !== null && "steps" in answer.body && answer.body.steps === null;
    return {
      ...(asked.length === 0 ? {} : { steps: { asked, said: stepsOf(answer.body?.steps), ...(failed ? { failed: true as const } : {}) } }),
      ...(wait > 0 ? { bridgeWaitSeconds: wait } : {}),
      ...(hint.reason ? { bridgeReason: hint.reason } : {}),
      ...(hint.startingSeconds === undefined ? {} : { bridgeStartingSeconds: hint.startingSeconds }),
    };
  }

  private visibility(doc: DocumentRef, given: boolean | undefined): { visible?: boolean; held?: ReadonlyArray<{ room: string; visible: boolean }> } {
    const visible = given ?? this.options.visibleOf?.(doc);
    const held = this.options.heldOf?.() ?? [];
    return { ...(visible === undefined ? {} : { visible }), ...(held.length === 0 ? {} : { held }) };
  }

  leave(doc: DocumentRef): void {
    this.joinedAt.delete(SpecgitTokenSource.keyOf(doc));
  }

  private async ask(token: string, body: Record<string, unknown>): Promise<Answer> {
    let response;
    try {
      response = await this.options.transport({
        url: `${this.server}/api/realtime/token`,
        method: "POST",
        contentType: "application/json",
        headers: {
          Authorization: `Bearer ${token}`,
          [VERSION_HEADER]: this.options.version,
          [HASH_ALGORITHMS_HEADER]: SUPPORTED_HASH_ALGORITHMS,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new RoomTokenError("network", NETWORK_MESSAGE, 0, null);
    }
    const parsed = jsonObject(response.text);
    const evicted = Array.isArray(parsed?.bridgeEvicted) ? parsed.bridgeEvicted.filter((room): room is string => typeof room === "string") : [];
    if (evicted.length > 0) this.options.onEvicted?.(evicted);
    const error = typeof parsed?.error === "object" && parsed.error !== null ? (parsed.error as Record<string, unknown>) : null;
    const reason = typeof error?.code === "string" ? error.code : typeof parsed?.code === "string" ? parsed.code : null;
    const fastFail = isFastFailResponse(response.headers, parsed);
    const githubUnavailable = response.status === 503 || reason === GITHUB_UNAVAILABLE_CODE || fastFail;
    const retryAfterMs =
      response.status === 429 || reason === "rate_limited" || response.status >= 500 || githubUnavailable
        ? retryAfterFromResponse(response.headers, parsed, this.now())
        : undefined;
    if (fastFail || (response.status === 503 && reason === GITHUB_UNAVAILABLE_CODE)) {
      this.onGithubFastFail?.(retryAfterMs);
    } else if (response.status >= 200 && response.status < 300 && parsed !== null && parsed.stale !== true) {
      this.onGithubHealthy?.();
    }
    return {
      status: response.status,
      body: parsed,
      reason,
      message: typeof error?.message === "string" ? error.message : null,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(fastFail ? { fastFail: true } : {}),
    };
  }

  private joined(key: string, body: Record<string, unknown> | null, asked: readonly AskedStep[]): RoomTokenAnswer {
    const { url, room, token, readOnly, joinedAt, steps, endedByDeleteAt } = body ?? {};
    if (typeof url !== "string" || typeof room !== "string" || typeof token !== "string") {
      throw new RoomTokenError("unexpected", "This version of specgit is out of date. Update it in Community plugins.", 200, null);
    }
    const safeUrl = safeRealtimeUrl(url, this.server);
    if (safeUrl === null) {
      throw new RoomTokenError("unexpected", "specgit couldn't connect that note live just now.", 200, null);
    }
    if (typeof joinedAt === "number") this.joinedAt.set(key, joinedAt);
    this.retiredPaths.delete(key);
    const failed = body !== null && "steps" in body && steps === null;
    const hint = bridgeHintFrom(body);
    const joinedTime = timeOf(joinedAt);
    const deletedTime = timeOf(endedByDeleteAt);
    return {
      url: safeUrl,
      room,
      token,
      ...(readOnly === true ? { readOnly: true } : {}),
      ...(joinedTime === undefined ? {} : { joinedAt: joinedTime }),
      ...(deletedTime === undefined ? {} : { endedByDeleteAt: deletedTime }),
      ...(asked.length === 0 ? {} : { steps: { asked, said: stepsOf(steps), ...(failed ? { failed: true as const } : {}) } }),
      ...(hint.waitSeconds === undefined ? {} : { bridgeWaitSeconds: hint.waitSeconds }),
      ...(hint.reason === undefined ? {} : { bridgeReason: hint.reason }),
      ...(hint.startingSeconds === undefined ? {} : { bridgeStartingSeconds: hint.startingSeconds }),
    };
  }

  private failure(answer: Answer): RoomTokenError {
    if (answer.reason === PLUGIN_OUTDATED_CODE || answer.status === 426) {
      const message = answer.message ?? "This version of specgit is out of date. Update it in Community plugins.";
      this.options.onOutdated?.(message);
      return new RoomTokenError("plugin_outdated", message, answer.status, answer.reason);
    }
    if (answer.reason === DOCUMENT_DELETED_CODE) {
      const at = answer.body?.deletedAt;
      return new RoomTokenError("document_deleted", DELETED_WORDS.title, answer.status, answer.reason, typeof at === "number" && Number.isFinite(at) ? at : undefined);
    }
    if (answer.reason === ROOM_ENDED) return new RoomTokenError("room_ended", ROOM_ENDED_MESSAGE, answer.status, answer.reason);
    if (answer.reason === GITHUB_RECONNECT_CODE) {
      return new RoomTokenError("github_reconnect_needed", GITHUB_RECONNECT_MESSAGE, answer.status, answer.reason);
    }
    if (answer.status === 401) return new RoomTokenError("signed_out", SIGNED_OUT_MESSAGE, 401, answer.reason);
    if (answer.status >= 500 || answer.status === 429 || answer.reason === "rate_limited" || answer.fastFail) {
      return new RoomTokenError("network", answer.message ?? NETWORK_MESSAGE, answer.status, answer.reason, undefined, answer.retryAfterMs);
    }
    return new RoomTokenError("unexpected", answer.message ?? "specgit couldn't connect that note live just now.", answer.status, answer.reason);
  }
}
