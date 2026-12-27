import type { BurstFile, CatchUpPreview, GroupAction, GroupOverview, InFlightMap, PrInfo, PublishQuota, SaverReason, SaverStatus, SavesTo, SitePreview } from "../shared/review-flow";
import { factsFromDetail, type ReviewFacts } from "../shared/status-panel";
import { type ApiAnswer, docParams, splitRepo, type SpecgitApi } from "../api";
import type { SpecgitBinaryFetch } from "../auth/binary-fetch";
import { GIT_PROVIDER } from "../auth/config";
import { noteBranch } from "../auth/note-branch";
import { NETWORK_MESSAGE } from "../auth/errors";
import { drawableAvatar, GITHUB_UNAVAILABLE_CODE, type LagRefusal, pauseCauseOfReason, type PauseCause, READ_DEADLINE_MS, refusalFacts, safeText, sitePreviewUrl, TRY_AGAIN, withLagRetry } from "../shared/review-flow";
import { DOCUMENT_DELETED_CODE } from "../deleted-words";
import type { LocalState } from "../disk/bases";
import { hashText } from "../hash";
import type { DocumentRef } from "../mapping";

export const DETAILS_SHARE_TTL_MS = 2_000;

export type StepResult<Body = Record<string, unknown>> =
  | { ok: true; body: Body }
  | { ok: false; status: number; code: string | null; message: string; body: Record<string, unknown> | null; retryAfterMs?: number; fastFail?: boolean };

export type DetailsResult =
  | Map<number, PrDetail>
  | null
  | "failed"
  | { limited: true; retryAfterMs?: number; by?: PauseCause }
  | { unavailable: true; retryAfterMs?: number; fastFail?: boolean };

export const pausedBy = (body: Record<string, unknown> | null): { by?: PauseCause } => (body?.pauseReason === undefined ? {} : { by: pauseCauseOfReason(body.pauseReason) });

export interface ReviewStatus {
  reviewBranch: string | null;
  pr: PrInfo | null;
  pending?: boolean;
  ended?: "discarded" | "merged";
  prClosed?: boolean;
  discardedAt?: number;
  discardedAs?: string;
  saver?: SaverStatus;
}

export interface DetailReviewer {
  login: string;
  avatarUrl: string | null;
  state: "requested" | "approved" | "changes_requested";
  body?: string;
}

export type PrDetail = PrInfo & { reviewers: DetailReviewer[]; behind: boolean; behindFiles?: readonly string[] };

const DECISIONS: readonly string[] = ["approved", "changes_requested", "review_required"];
const REVIEWER_STATES: readonly string[] = ["requested", "approved", "changes_requested"];

function parseChecks(raw: unknown): { failed: string[]; running: boolean } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { failed, running } = raw as { failed?: unknown; running?: unknown };
  if (!Array.isArray(failed)) return null;
  return { failed: failed.filter((name): name is string => typeof name === "string"), running: running === true };
}

function parseDetail(one: PrInfo & { reviewers?: unknown; behind?: unknown; behindFiles?: unknown; emptyDiff?: unknown; openThreads?: unknown }): PrDetail {
  const { reviewers, behind, behindFiles, reviewPolicy, emptyDiff, openThreads, ...rest } = one;
  const people: DetailReviewer[] = Array.isArray(reviewers)
    ? reviewers.flatMap((person: unknown) => {
        const { login, avatarUrl, state, body } = (person ?? {}) as { login?: unknown; avatarUrl?: unknown; state?: unknown; body?: unknown };
        const note = typeof body === "string" ? body.trim() : "";
        return typeof login === "string" && login !== "" && typeof state === "string" && REVIEWER_STATES.includes(state)
          ? [{ login, avatarUrl: typeof avatarUrl === "string" && avatarUrl !== "" ? avatarUrl : null, state: state as DetailReviewer["state"], ...(note !== "" ? { body: note } : {}) }]
          : [];
      })
    : [];
  const policy = reviewPolicy as Partial<NonNullable<PrInfo["reviewPolicy"]>> | null | undefined;
  const checks = parseChecks(policy?.checks);
  const kept = typeof policy === "object" && policy !== null && typeof policy.approvals === "number" ? { reviewPolicy: { reviewDecision: typeof policy.reviewDecision === "string" && DECISIONS.includes(policy.reviewDecision) ? policy.reviewDecision : null, approvals: policy.approvals, requiredApprovals: typeof policy.requiredApprovals === "number" ? policy.requiredApprovals : null, requiresCodeOwnerReview: policy.requiresCodeOwnerReview === true, ...(checks ? { checks } : {}) } } : {};
  const parsedBehindFiles = strings(behindFiles) ? behindFiles : undefined;
  const parsedEmptyDiff = typeof emptyDiff === "boolean" ? emptyDiff : undefined;
  const parsedOpenThreads = typeof openThreads === "number" && Number.isInteger(openThreads) && openThreads >= 0 ? openThreads : undefined;
  return {
    ...rest,
    ...kept,
    reviewers: people,
    behind: behind === true,
    ...(parsedBehindFiles !== undefined ? { behindFiles: parsedBehindFiles } : {}),
    ...(parsedEmptyDiff !== undefined ? { emptyDiff: parsedEmptyDiff } : {}),
    ...(parsedOpenThreads !== undefined ? { openThreads: parsedOpenThreads } : {}),
  };
}

function parseSaverStatus(raw: unknown): SaverStatus | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const one = raw as { state?: unknown; reason?: unknown; at?: unknown; retryAt?: unknown };
  if (one.state !== "saved" && one.state !== "waiting") return undefined;
  if (one.reason !== null && typeof one.reason !== "string") return undefined;
  if (typeof one.at !== "number" || !Number.isFinite(one.at)) return undefined;
  if (one.retryAt !== null && (typeof one.retryAt !== "number" || !Number.isFinite(one.retryAt))) return undefined;
  return { state: one.state, reason: one.reason as SaverReason | null, at: one.at, retryAt: one.retryAt };
}

function parsePublishQuota(raw: unknown): PublishQuota | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const quota = raw as {
    limit?: unknown;
    used?: unknown;
    period?: unknown;
    resetAt?: unknown;
    ownerLogin?: unknown;
    ownerKind?: unknown;
    canManageBilling?: unknown;
  };
  const limit = quota.limit === null ? null : typeof quota.limit === "number" && Number.isFinite(quota.limit) ? quota.limit : undefined;
  if (limit === undefined || typeof quota.used !== "number" || !Number.isFinite(quota.used)) return undefined;
  const period = quota.period === "week" || quota.period === "month" ? quota.period : undefined;
  const resetAt = typeof quota.resetAt === "number" && Number.isFinite(quota.resetAt) ? quota.resetAt : undefined;
  const ownerLogin = typeof quota.ownerLogin === "string" && quota.ownerLogin.trim() !== "" ? quota.ownerLogin.trim() : undefined;
  const ownerKind = quota.ownerKind === "user" || quota.ownerKind === "organization" ? quota.ownerKind : undefined;
  const canManageBilling = typeof quota.canManageBilling === "boolean" ? quota.canManageBilling : undefined;
  return {
    limit,
    used: quota.used,
    ...(period ? { period } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(ownerLogin ? { ownerLogin } : {}),
    ...(ownerKind ? { ownerKind } : {}),
    ...(canManageBilling !== undefined ? { canManageBilling } : {}),
  };
}

export const factsOf = (detail: PrDetail): ReviewFacts =>
  factsFromDetail({
    ...detail,
    behindFiles: detail.behindFiles ?? null,
    emptyDiff: detail.emptyDiff === true && detail.openThreads !== undefined,
  });

export const reviewIsOpen = (status: ReviewStatus): boolean => {
  if (status.ended === "discarded" || status.ended === "merged" || status.prClosed === true) return false;
  if (status.pr !== null) return status.pr.state !== "merged" && status.pr.state !== "closed";
  return status.reviewBranch !== null && status.pending !== true;
};

export type GroupsRead = (
  | { kind: "groups"; overviews: Record<string, GroupOverview>; base: string; locked: boolean }
  | { kind: "off" }
  | { kind: "unknown"; notFound?: true }
  | { kind: "rate_limited"; retryAfterMs?: number; by?: PauseCause }
) & {
  paths?: InFlightMap;
  commentPrs?: InFlightMap;
  names?: Readonly<Record<string, string>>;
  stale?: true;
  unscanned?: number;
  asOf?: number;
  saves?: SavesTo;
  canPush?: boolean;
  publishQuota?: PublishQuota;
  branch?: string;
};

type GroupsSnapshot = Extract<GroupsRead, { kind: "groups" | "off" }>;

export interface PresenceAgent {
  agentName: string | null;
  workstream?: string;
  onBehalfOf: string | null;
  onBehalfOfName?: string;
  onBehalfOfAvatar?: string;
  surface: string | null;
}

export type PresenceRead = { kind: "docs"; docs: ReadonlyArray<{ path: string; people: readonly string[]; agents: number; agentList?: readonly PresenceAgent[] }>; names?: Readonly<Record<string, string>> } | { kind: "off" } | { kind: "unknown" };

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string");
const isOverview = (value: unknown): value is GroupOverview => {
  const group = value as Partial<GroupOverview> | null;
  return typeof group === "object" && group !== null && typeof group.id === "string" && typeof group.name === "string" && typeof group.prNumber === "number" && strings(group.paths) && strings(group.holdPaths);
};
export const isLostAnswerResult = (result: StepResult): boolean => !result.ok && result.status === 0 && result.code === "network";

export const MAIN_MOVED = "main_moved";
export { ROOM_BEHIND } from "./codes";
export const deletedAtOf = (result: StepResult): number | null => {
  if (result.ok || result.status !== 410 || result.code !== DOCUMENT_DELETED_CODE) return null;
  const at = result.body?.deletedAt ?? (typeof result.body?.error === "object" && result.body.error !== null ? (result.body.error as { deletedAt?: unknown }).deletedAt : undefined);
  return typeof at === "number" && Number.isFinite(at) ? at : Date.now();
};

const claim = (expectMain: string | null | undefined): Record<string, unknown> => (expectMain === undefined ? {} : { expectMain });

const GITHUB_DID_NOT_ACCEPT_REVIEW = "GitHub didn't accept this review.";

const lagRefusalOf = (result: StepResult): LagRefusal | null => (result.ok ? null : { status: result.status, code: result.code, ...refusalFacts(result.body) });

const failed = (answer: ApiAnswer, fallback: string): StepResult<never> => ({
  ok: false,
  status: answer.status,
  code: answer.code,
  message: answer.message ?? fallback,
  body: answer.body,
  ...(answer.retryAfterMs === undefined ? {} : { retryAfterMs: answer.retryAfterMs }),
  ...(answer.fastFail ? { fastFail: true } : {}),
});

export interface Reviewer {
  login: string;
  avatarUrl: string | null;
  name?: string | null;
}

const isPathsMap = (value: unknown): boolean =>
  value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(Array.isArray));

function parseNamesMap(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [login, value] of Object.entries(raw as Record<string, unknown>)) {
    const shown = safeText(value, 40);
    if (!login || shown === "") continue;
    out[login.toLowerCase()] = shown;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

const GROUPS_CACHE_VERSION = 2;

function isPersistedGroupsEntry(value: unknown): value is { v: typeof GROUPS_CACHE_VERSION; etag: string; snapshot: GroupsSnapshot } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { v?: unknown; etag?: unknown; snapshot?: unknown };
  if (record.v !== GROUPS_CACHE_VERSION) return false;
  if (typeof record.etag !== "string" || record.etag === "" || typeof record.snapshot !== "object" || record.snapshot === null) return false;
  const snap = record.snapshot as Partial<GroupsSnapshot>;
  if (snap.stale === true || (typeof snap.unscanned === "number" && snap.unscanned > 0)) return false;
  if (snap.names !== undefined && parseNamesMap(snap.names) === undefined) return false;
  if (snap.kind === "off") return isPathsMap(snap.paths);
  if (snap.kind !== "groups") return false;
  if (typeof snap.base !== "string" || typeof snap.locked !== "boolean") return false;
  if (typeof snap.overviews !== "object" || snap.overviews === null || Array.isArray(snap.overviews)) return false;
  if (!Object.values(snap.overviews).every(isOverview)) return false;
  return isPathsMap(snap.paths) && isPathsMap(snap.commentPrs);
}

export class ReviewApi {
  readonly canUploadBinary: boolean;
  private readonly groupsCache = new Map<string, { etag: string; snapshot: GroupsSnapshot }>();
  private readonly detailsInFlight = new Map<string, Map<number, Promise<DetailsResult>>>();
  private readonly detailsCache = new Map<string, Map<number, { detail: PrDetail; at: number }>>();
  private readonly detailsGen = new Map<string, number>();
  private readonly unloaded = new AbortController();

  constructor(
    private readonly api: Pick<SpecgitApi, "call">,
    private readonly binary?: Pick<SpecgitBinaryFetch, "uploadAttachment">,
    private readonly storage?: LocalState,
    private readonly now: () => number = Date.now,
  ) {
    this.canUploadBinary = binary !== undefined;
  }

  dispose(): void {
    this.unloaded.abort();
  }

  private groupsStorageKey(cacheKey: string): string {
    return `specgit-in-flight-cache-${hashText(cacheKey)}`;
  }

  private loadGroupsCache(cacheKey: string): { etag: string; snapshot: GroupsSnapshot } | undefined {
    const inMem = this.groupsCache.get(cacheKey);
    if (inMem) return inMem;
    if (!this.storage) return undefined;
    try {
      const stored = this.storage.load(this.groupsStorageKey(cacheKey));
      if (!isPersistedGroupsEntry(stored)) return undefined;
      this.groupsCache.set(cacheKey, stored);
      return stored;
    } catch {
      return undefined;
    }
  }

  private saveGroupsCache(cacheKey: string, entry: { etag: string; snapshot: GroupsSnapshot } | null): void {
    if (!this.storage) return;
    try {
      const persist =
        entry && entry.snapshot.stale !== true && (entry.snapshot.unscanned ?? 0) === 0
          ? { v: GROUPS_CACHE_VERSION, ...entry }
          : null;
      this.storage.save(this.groupsStorageKey(cacheKey), persist);
    } catch {
      void 0;
    }
  }

  invalidateDetails(repo?: string, numbers?: readonly number[]): void {
    if (repo === undefined) {
      for (const key of new Set([...this.detailsCache.keys(), ...this.detailsInFlight.keys(), ...this.detailsGen.keys()])) {
        this.detailsGen.set(key, (this.detailsGen.get(key) ?? 0) + 1);
      }
      this.detailsCache.clear();
      this.detailsInFlight.clear();
      return;
    }
    const named = splitRepo(repo);
    if (!named) return;
    const repoKey = `${named.owner}/${named.repo}`;
    this.detailsGen.set(repoKey, (this.detailsGen.get(repoKey) ?? 0) + 1);
    if (numbers === undefined) {
      this.detailsCache.delete(repoKey);
      this.detailsInFlight.delete(repoKey);
      return;
    }
    const cached = this.detailsCache.get(repoKey);
    const active = this.detailsInFlight.get(repoKey);
    for (const n of numbers) {
      cached?.delete(n);
      active?.delete(n);
    }
  }

  private mutate(repo: string, run: () => Promise<StepResult>): Promise<StepResult> {
    this.invalidateDetails(repo);
    return run().finally(() => this.invalidateDetails(repo));
  }

  private send(path: string, doc: DocumentRef, extra: Record<string, unknown> = {}, fallback = TRY_AGAIN): Promise<StepResult> {
    const params = docParams(doc);
    return this.sendRaw(path, params && { ...params, ...extra }, fallback);
  }

  private async fetchDetails(owner: string, repo: string, numbers: readonly number[], fresh = false): Promise<DetailsResult> {
    try {
      const answer = await this.api.call("POST", "/api/docs/pr/details", {
        body: { provider: GIT_PROVIDER, owner, repo, numbers, ...(fresh ? { fresh: true } : {}) },
      });
      if (answer.status === 404 || answer.status === 405 || answer.status === 501) return null;
      if (answer.status === 429 || answer.code === "rate_limited") return { limited: true, ...(answer.retryAfterMs === undefined ? {} : { retryAfterMs: answer.retryAfterMs }), ...pausedBy(answer.body) };
      if (answer.status === 503 || answer.code === GITHUB_UNAVAILABLE_CODE || answer.fastFail) {
        return {
          unavailable: true,
          ...(answer.retryAfterMs === undefined ? {} : { retryAfterMs: answer.retryAfterMs }),
          ...(answer.fastFail ? { fastFail: true } : {}),
        };
      }
      const prs = answer.status === 200 ? answer.body?.prs : undefined;
      if (!Array.isArray(prs)) return "failed";
      return new Map(prs.flatMap((one: unknown) => (typeof one === "object" && one !== null && typeof (one as PrInfo).number === "number" ? [[(one as PrInfo).number, parseDetail(one as PrInfo)] as const] : [])));
    } catch {
      return "failed";
    }
  }

  async details(repo: string, numbers: readonly number[], options?: { fresh?: boolean }): Promise<DetailsResult> {
    const named = splitRepo(repo);
    if (!named || numbers.length === 0) return new Map();
    const repoKey = `${named.owner}/${named.repo}`;
    const unique: number[] = [];
    const seen = new Set<number>();
    for (const n of numbers) {
      if (!seen.has(n)) {
        seen.add(n);
        unique.push(n);
      }
    }
    const fresh = options?.fresh === true;
    if (fresh) this.invalidateDetails(repo, unique);
    const now = this.now();
    const cached = new Map<number, PrDetail>();
    const reused = new Set<Promise<DetailsResult>>();
    const needed: number[] = [];
    const repoCache = this.detailsCache.get(repoKey);
    const repoInFlight = this.detailsInFlight.get(repoKey);
    for (const n of unique) {
      const hit = repoCache?.get(n);
      if (hit && now - hit.at < DETAILS_SHARE_TTL_MS) {
        cached.set(n, hit.detail);
        continue;
      }
      const flight = repoInFlight?.get(n);
      if (flight) {
        reused.add(flight);
        continue;
      }
      needed.push(n);
    }
    let ownPromise: Promise<DetailsResult> | null = null;
    if (needed.length > 0) {
      const gen = this.detailsGen.get(repoKey) ?? 0;
      const run = this.fetchDetails(named.owner, named.repo, needed, fresh).then((result) => {
        if (result instanceof Map && (this.detailsGen.get(repoKey) ?? 0) === gen) {
          let cache = this.detailsCache.get(repoKey);
          if (!cache) {
            cache = new Map();
            this.detailsCache.set(repoKey, cache);
          }
          const at = this.now();
          for (const [num, detail] of result) {
            if (detail.mergeable !== null && detail.mergeableState != null && detail.mergeableState !== "unknown") {
              cache.set(num, { detail, at });
            }
          }
        }
        return result;
      });
      ownPromise = run.finally(() => {
        const active = this.detailsInFlight.get(repoKey);
        if (!active) return;
        for (const n of needed) if (active.get(n) === ownPromise) active.delete(n);
        if (active.size === 0) this.detailsInFlight.delete(repoKey);
      });
      let active = this.detailsInFlight.get(repoKey);
      if (!active) {
        active = new Map();
        this.detailsInFlight.set(repoKey, active);
      }
      for (const n of needed) active.set(n, ownPromise);
    }
    const promises = [...reused, ...(ownPromise ? [ownPromise] : [])];
    if (promises.length === 0) return cached;
    const settled = await Promise.all(promises);
    const merged = new Map<number, PrDetail>(cached);
    for (const one of settled) {
      if (one instanceof Map) {
        for (const n of unique) {
          const found = one.get(n);
          if (found) merged.set(n, found);
        }
        continue;
      }
      if (one !== null && typeof one === "object" && "limited" in one) return one;
    }
    for (const one of settled) {
      if (!(one instanceof Map) && one !== null && typeof one === "object" && "unavailable" in one) return one;
    }
    for (const one of settled) {
      if (one === null) return null;
    }
    for (const one of settled) {
      if (one === "failed") return "failed";
    }
    return merged;
  }

  async status(doc: DocumentRef, signal?: AbortSignal): Promise<ReviewStatus | null> {
    if (signal?.aborted) return null;
    const params = docParams(doc);
    if (!params) return null;
    try {
      const answer = await this.api.call("GET", "/api/docs/pr", { query: params, ...(signal === undefined ? {} : { signal }) });
      if (answer.status !== 200 || !answer.body) return null;
      const reviewBranch = typeof answer.body.reviewBranch === "string" ? answer.body.reviewBranch : null;
      const saver = parseSaverStatus(answer.body.saver);
      const ended = answer.body.ended === "discarded" || answer.body.ended === "merged" ? answer.body.ended : undefined;
      return {
        reviewBranch,
        pr: (answer.body.pr as PrInfo | null | undefined) ?? null,
        ...(answer.body.pending === true ? { pending: true } : {}),
        ...(ended ? { ended } : {}),
        ...(answer.body.prClosed === true ? { prClosed: true } : {}),
        ...(typeof answer.body.discardedAt === "number" ? { discardedAt: answer.body.discardedAt } : {}),
        ...(typeof answer.body.discardedAs === "string" ? { discardedAs: answer.body.discardedAs } : {}),
        ...(saver ? { saver } : {}),
      };
    } catch {
      return null;
    }
  }

  async groups(repo: string, options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<GroupsRead> {
    const named = splitRepo(repo);
    if (!named) return { kind: "unknown" };
    const branch = noteBranch(repo);
    const cacheKey = `${named.owner}/${named.repo}\0${branch}`;
    const fresh = options.fresh === true;
    const cached = fresh ? undefined : this.loadGroupsCache(cacheKey);
    try {
      const answer = await this.api.call("GET", `/api/repos/${GIT_PROVIDER}/${named.owner}/${named.repo}/in-flight`, {
        ...(fresh ? { query: { fresh: "1" } } : {}),
        ...(cached ? { etag: cached.etag } : {}),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: READ_DEADLINE_MS,
      });
      if (answer.status === 429 || answer.code === "rate_limited") {
        return { kind: "rate_limited", ...(answer.retryAfterMs === undefined ? {} : { retryAfterMs: answer.retryAfterMs }), ...pausedBy(answer.body) };
      }
      if ((answer.notModified === true || answer.status === 304) && cached) {
        if (answer.etag && answer.etag !== cached.etag) {
          const updated = { etag: answer.etag, snapshot: cached.snapshot };
          this.groupsCache.set(cacheKey, updated);
          this.saveGroupsCache(cacheKey, updated);
        }
        return cached.snapshot;
      }
      if (answer.status === 404 && answer.code === "not_found") return { kind: "unknown", notFound: true };
      if (answer.status !== 200 || !answer.body) return { kind: "unknown" };
      const groups = answer.body.groups;
      const found = answer.body.paths;
      const paths = typeof found === "object" && found !== null && !Array.isArray(found) ? { paths: found as InFlightMap } : {};
      const foundComments = answer.body.commentPrs;
      const commentPrs = typeof foundComments === "object" && foundComments !== null && !Array.isArray(foundComments) ? { commentPrs: foundComments as InFlightMap } : {};
      const parsedNames = parseNamesMap(answer.body.names);
      const namesField = parsedNames ? { names: parsedNames } : {};
      const said = answer.body.saves;
      const saves: { saves?: SavesTo } = said === "shared" || said === "own" ? { saves: said } : {};
      const publishQuota = parsePublishQuota(answer.body.publishQuota);
      const known: { canPush?: boolean; publishQuota?: PublishQuota } = {
        ...(typeof answer.body.canPush === "boolean" ? { canPush: answer.body.canPush } : {}),
        ...(publishQuota ? { publishQuota } : {}),
      };
      const age = answer.body.ageMs;
      const asOf = typeof age === "number" && Number.isFinite(age) && age >= 0 ? { asOf: this.now() - age } : {};
      const unscanned = typeof answer.body.unscanned === "number" && Number.isFinite(answer.body.unscanned) && answer.body.unscanned > 0 ? answer.body.unscanned : 0;
      const stale = answer.body.stale === true || unscanned > 0;
      const readOn = typeof answer.body.base === "string" ? { branch: answer.body.base } : {};
      const rest = { ...paths, ...commentPrs, ...namesField, ...saves, ...known, ...asOf, ...readOn, ...(stale ? { stale: true as const } : {}), ...(unscanned > 0 ? { unscanned } : {}) };
      let snapshot: GroupsSnapshot;
      if (groups === undefined) {
        snapshot = { kind: "off", ...rest };
      } else {
        if (typeof groups !== "object" || groups === null) return { kind: "unknown" };
        const overviews = Object.fromEntries(Object.entries(groups).filter(([, one]) => isOverview(one))) as Record<string, GroupOverview>;
        snapshot = { kind: "groups", overviews, base: readOn.branch ?? branch, locked: answer.body.groupsLocked === true, ...rest };
      }
      if (answer.etag) {
        const entry = { etag: answer.etag, snapshot };
        this.groupsCache.delete(cacheKey);
        this.groupsCache.set(cacheKey, entry);
        this.saveGroupsCache(cacheKey, entry);
        if (this.groupsCache.size > 32) {
          const oldest = this.groupsCache.keys().next().value;
          if (oldest !== undefined) this.groupsCache.delete(oldest);
        }
      } else {
        this.groupsCache.delete(cacheKey);
        this.saveGroupsCache(cacheKey, null);
      }
      return snapshot;
    } catch {
      return { kind: "unknown" };
    }
  }

  async previews(repo: string, prs: readonly { number: number; merged: boolean }[], page: string | null = null): Promise<{ previews: Map<number, SitePreview>; siteMode: boolean } | null> {
    const named = splitRepo(repo);
    if (!named || prs.length === 0) return null;
    const merged = prs.filter((one) => one.merged).map((one) => one.number);
    try {
      const answer = await this.api.call("GET", `/api/repos/${GIT_PROVIDER}/${named.owner}/${named.repo}/previews`, {
        query: { prs: prs.map((one) => one.number).join(","), ...(merged.length > 0 ? { merged: merged.join(",") } : {}), ...(page ? { path: page } : {}) },
      });
      const found = answer.status === 200 ? answer.body?.previews : undefined;
      if (typeof found !== "object" || found === null || Array.isArray(found)) return null;
      const out = new Map<number, SitePreview>();
      for (const [key, one] of Object.entries(found as Record<string, unknown>)) {
        const number = Number(key);
        const entry = one as { phase?: unknown; state?: unknown; url?: unknown } | null;
        if (!Number.isInteger(number) || typeof entry !== "object" || entry === null) continue;
        if (entry.phase !== "preview" && entry.phase !== "live") continue;
        if (entry.state !== "building" && entry.state !== "ready" && entry.state !== "failed") continue;
        if (entry.url !== null && typeof entry.url !== "string") continue;
        out.set(number, { phase: entry.phase, state: entry.state, url: sitePreviewUrl(entry.url) });
      }
      return { previews: out, siteMode: answer.body?.siteMode !== false };
    } catch {
      return null;
    }
  }

  async presence(repo: string): Promise<PresenceRead> {
    const named = splitRepo(repo);
    if (!named) return { kind: "docs", docs: [] };
    try {
      const answer = await this.api.call("GET", `/api/repos/${GIT_PROVIDER}/${named.owner}/${named.repo}/presence`);
      if (answer.status === 404) return { kind: "off" };
      const found = answer.status === 200 ? answer.body?.docs : undefined;
      if (!Array.isArray(found)) return { kind: "unknown" };
      const names = new Map<string, string>();
      const docs = found.flatMap((one: unknown) => {
        const doc = one as { path?: unknown; people?: unknown; agents?: unknown; agentList?: unknown } | null;
        if (typeof doc !== "object" || doc === null || typeof doc.path !== "string") return [];
        const people = Array.isArray(doc.people)
          ? doc.people.flatMap((person: unknown) => {
              if (typeof person !== "object" || person === null || typeof (person as { login?: unknown }).login !== "string") return [];
              const { login, name } = person as { login: string; name?: unknown };
              const shown = safeText(name, 40);
              if (shown !== "") {
                const key = login.toLowerCase();
                const existing = names.get(key);
                if (!existing || (existing.toLowerCase() === key && shown.toLowerCase() !== key)) names.set(key, shown);
              }
              return [login];
            })
          : [];
        const agents = typeof doc.agents === "number" && Number.isFinite(doc.agents) && doc.agents > 0 ? Math.floor(doc.agents) : 0;
        const agentList: PresenceAgent[] = Array.isArray(doc.agentList)
          ? doc.agentList.flatMap((raw: unknown) => {
              if (typeof raw !== "object" || raw === null) return [];
              const item = raw as { agentName?: unknown; workstream?: unknown; onBehalfOf?: unknown; onBehalfOfName?: unknown; onBehalfOfAvatar?: unknown; surface?: unknown };
              const agentName = safeText(item.agentName, 40) || null;
              const workstream = safeText(item.workstream, 40);
              const onBehalfOf = safeText(item.onBehalfOf, 40) || null;
              const onBehalfOfName = safeText(item.onBehalfOfName, 40);
              const onBehalfOfAvatar = drawableAvatar(item.onBehalfOfAvatar);
              const surface = typeof item.surface === "string" && item.surface !== "" && item.surface.length <= 20 ? item.surface : null;
              return [{ agentName, ...(workstream ? { workstream } : {}), onBehalfOf, ...(onBehalfOfName ? { onBehalfOfName } : {}), ...(onBehalfOfAvatar ? { onBehalfOfAvatar } : {}), surface }];
            })
          : [];
        return [{ path: doc.path, people, agents, ...(agentList.length > 0 ? { agentList } : {}) }];
      });
      return { kind: "docs", docs, ...(names.size > 0 ? { names: Object.fromEntries(names) } : {}) };
    } catch {
      return { kind: "unknown" };
    }
  }

  group(repo: string, action: GroupAction, body: { id?: string; paths?: readonly string[]; name?: string; resolve?: "mine" | "theirs"; discard?: boolean; unsent?: readonly { path: string; sha: string }[]; dryRun?: boolean; upload?: { uploadId: string; last: boolean; files: readonly BurstFile[]; attachments?: readonly { filePath: string; sha: string; size: number; base64?: string }[] } }): Promise<StepResult> {
    const named = splitRepo(repo);
    const post = () => this.sendRaw("/api/docs/group", named && { provider: GIT_PROVIDER, ...named, branch: noteBranch(repo), action, ...body });
    const sentAgain = async (): Promise<StepResult> => {
      let last: StepResult | undefined;
      const reply = await withLagRetry(async () => (last = await post()), lagRefusalOf, this.unloaded.signal);
      return reply ?? last!;
    };
    const run = body.upload === undefined ? sentAgain : post;
    return body.dryRun ? run() : this.mutate(repo, run);
  }

  save(doc: DocumentRef, source: string, expectMain?: string | null, options: {  attachments?: readonly { filePath: string; sha: string; size: number; base64?: string; expectSha?: string | null }[];  attachmentsKeepGoing?: true; toExistingReview?: boolean;  afresh?: boolean; expectBranch?: string;  hasReview?: boolean;  createOver?: number } = {}): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/save", doc, { source, ...claim(expectMain), ...(options.toExistingReview ? { toExistingReview: true } : {}), ...(options.afresh ? { afresh: true } : {}), ...(options.expectBranch === undefined ? {} : { expectBranch: options.expectBranch }), ...(options.attachments && options.attachments.length > 0 ? { attachments: options.attachments } : {}), ...(options.attachmentsKeepGoing ? { attachmentsKeepGoing: true } : {}), ...(options.createOver === undefined ? {} : { createOver: options.createOver }) }));
  }

  share(doc: DocumentRef, notAgain: readonly string[] = []): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/share", doc, notAgain.length > 0 ? { notAgain } : {}));
  }

  requestReview(doc: DocumentRef, reviewers: readonly string[], notAgain: readonly string[] = []): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/request-review", doc, { reviewers, ...(notAgain.length > 0 ? { notAgain } : {}) }));
  }

  unsubmit(doc: DocumentRef): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/unsubmit", doc));
  }

  publish(doc: DocumentRef, whenApproved = false, expectMain?: string | null): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/publish", doc, { strategy: "squash", whenApproved, ...claim(expectMain) }));
  }

  review(doc: DocumentRef, verdict: "approve" | "request_changes", note?: string): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/review", doc, { verdict, ...(note === undefined ? {} : { note }) }, GITHUB_DID_NOT_ACCEPT_REVIEW));
  }

  abandon(doc: DocumentRef, step?: string, expectPr?: number, options: { onlyIfLastCommitMine?: boolean; renamedTo?: string; expectHeadSha?: string } = {}): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/abandon", doc, { ...(step === undefined ? {} : { step }), ...(expectPr === undefined ? {} : { expectPr }), ...(options.onlyIfLastCommitMine ? { onlyIfLastCommitMine: true } : {}), ...(options.renamedTo === undefined ? {} : { renamedTo: options.renamedTo }), ...(options.expectHeadSha === undefined ? {} : { expectHeadSha: options.expectHeadSha }) }));
  }

  reopen(doc: DocumentRef, closed: { prNumber: number; reviewBranch: string; tipSha: string }): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/reopen", doc, { prNumber: closed.prNumber, reviewBranch: closed.reviewBranch, tipSha: closed.tipSha }));
  }

  rename(doc: DocumentRef, to: string, expectMain?: string | null): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/rename", doc, { newPath: to, ...claim(expectMain) }));
  }

  remove(doc: DocumentRef, expectMain?: string | null): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/delete", doc, claim(expectMain)));
  }

  moves(repo: string, set: { moves: readonly { path: string; newPath: string; expectMain: string | null }[]; deletes: readonly { path: string; expectMain: string | null }[] }): Promise<StepResult> {
    const named = splitRepo(repo);
    return this.mutate(repo, () => this.sendRaw("/api/docs/moves", named && { provider: GIT_PROVIDER, ...named, branch: noteBranch(repo), ...set }));
  }

  movesKnown(repo: string, set: { moves: readonly { path: string; newPath: string; expectMain: string | null }[] }): Promise<StepResult> {
    const named = splitRepo(repo);
    return this.sendRaw("/api/docs/moves/known", named && { provider: GIT_PROVIDER, ...named, branch: noteBranch(repo), path: set.moves[0]?.path });
  }

  attachment(note: DocumentRef, filePath: string, base64: string, expectSha?: string | null): Promise<StepResult> {
    return this.send("/api/docs/attachment", note, { filePath, base64, ...(expectSha === undefined ? {} : { expectSha }) });
  }

  uploadAttachment(
    note: DocumentRef,
    input: { filePath: string; blobSha: string; body: Blob | Uint8Array; expectSha?: string | null; createOver?: number },
  ): Promise<StepResult> {
    if (!this.binary) return Promise.resolve({ ok: false, status: 501, code: "unsupported", message: TRY_AGAIN, body: null });
    return this.binary.uploadAttachment({ note, ...input });
  }

  async reviewers(doc: DocumentRef): Promise<Reviewer[]> {
    const params = docParams(doc);
    if (!params) return [];
    try {
      const answer = await this.api.call("GET", "/api/docs/reviewers", { query: params });
      const list = answer.status === 200 ? answer.body?.reviewers : undefined;
      return Array.isArray(list)
        ? list.flatMap((one: unknown) => {
            const { login, avatarUrl, name } = (one ?? {}) as { login?: unknown; avatarUrl?: unknown; name?: unknown };
            const cleanName = typeof name === "string" && name.trim() !== "" ? name.trim() : null;
            return typeof login === "string" ? [{ login, avatarUrl: typeof avatarUrl === "string" && avatarUrl !== "" ? avatarUrl : null, ...(cleanName ? { name: cleanName } : {}) }] : [];
          })
        : [];
    } catch {
      return [];
    }
  }

  async catchUpPreview(doc: DocumentRef): Promise<CatchUpPreview | null> {
    const params = docParams(doc);
    if (!params) return null;
    try {
      const answer = await this.api.call("GET", "/api/docs/catch-up", { query: params });
      return answer.status === 200 && answer.body?.preview ? (answer.body.preview as CatchUpPreview) : null;
    } catch {
      return null;
    }
  }

  catchUp(doc: DocumentRef, expectMain: string | null, branch?: string): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/catch-up", doc, { expectMain, ...(branch === undefined ? {} : { branch }) }));
  }

  keepRemoved(doc: DocumentRef): Promise<StepResult> {
    return this.mutate(doc.repo, () => this.send("/api/docs/catch-up", doc, { removed: "keep" }));
  }

  mergePreview(doc: DocumentRef, ours: string, theirs: string, holds?: string, signal?: AbortSignal): Promise<StepResult> {
    const params = docParams(doc);
    return this.sendRaw("/api/docs/merge-preview", params && { provider: params.provider, owner: params.owner, repo: params.repo, path: params.path, ours, theirs, ...(holds === undefined ? {} : { holds }) }, TRY_AGAIN, signal);
  }

  resolveMerge(doc: DocumentRef, input: { ours: string; theirs: string; oursTipSha: string; theirsTipSha: string; resolvedSource: string }): Promise<StepResult> {
    const params = docParams(doc);
    return this.mutate(doc.repo, () => this.sendRaw("/api/docs/resolve-merge", params && { provider: params.provider, owner: params.owner, repo: params.repo, path: params.path, ...input, commitMode: "merge" }));
  }

  private async sendRaw(path: string, body: Record<string, unknown> | null, fallback = TRY_AGAIN, signal?: AbortSignal): Promise<StepResult> {
    if (!body) return { ok: false, status: 0, code: null, message: fallback, body: null };
    if (signal?.aborted) return { ok: false, status: 0, code: "network", message: NETWORK_MESSAGE, body: null };
    try {
      const answer = await this.api.call("POST", path, { body, ...(signal === undefined ? {} : { signal }) });
      const answered = answer.status >= 200 && answer.status < 300;
      if (answered && !answer.body) return { ok: false, status: 0, code: "network", message: NETWORK_MESSAGE, body: null };
      return answered && answer.body ? { ok: true, body: answer.body } : failed(answer, fallback);
    } catch {
      return { ok: false, status: 0, code: "network", message: NETWORK_MESSAGE, body: null };
    }
  }
}
