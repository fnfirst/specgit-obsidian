import { ACCESS_LOST_CODE, pauseCauseOfReason, type PauseCause, READ_DEADLINE_MS } from "../shared/review-flow";
import { GITHUB_RECONNECT_CODE } from "../auth/errors";
import type { LocalState } from "../disk/bases";
import { hashText } from "../hash";
import { splitRepo, type SpecgitApi } from "../api";
import { retryAfterFromError } from "../api/retry-after";
import { GIT_PROVIDER } from "../auth/config";
import { noteBranch } from "../auth/note-branch";
import { type HashAlgorithm, hashAlgorithmOfOid, isGitOid, parseHashAlgorithm } from "./blob-sha";

export const ADDED_KEPT = 2_000;
export const MAX_SNAPSHOT_FILES = 5_000;
export const DEFAULT_MIRROR_PAUSE_MS = 60_000;
export const MAX_MIRROR_RETRY_AFTER_MS = 60 * 60_000;

interface PersistedMirrorSnapshot {
  version: number;
  headSha: string | null;
  etag: string | null;
  repoId?: number;
  hashAlgorithm?: HashAlgorithm;
  files: Array<[string, string]>;
}

export interface MirrorFile {
  path: string;
  sha: string;
  size: number;
}

interface MirrorChange {
  added: MirrorFile[];
  modified: MirrorFile[];
  removed: string[];
  renamed: Array<{ from: string; to: string; sha: string; size: number }>;
}

const isFile = (value: unknown): value is MirrorFile => typeof value === "object" && value !== null && typeof (value as MirrorFile).path === "string" && typeof (value as MirrorFile).sha === "string";
const isChange = (value: unknown): value is MirrorChange => {
  const change = value as Partial<MirrorChange> | null;
  return (
    typeof change === "object" &&
    change !== null &&
    Array.isArray(change.added) && change.added.every(isFile) &&
    Array.isArray(change.modified) && change.modified.every(isFile) &&
    Array.isArray(change.removed) && change.removed.every((path) => typeof path === "string") &&
    Array.isArray(change.renamed) && change.renamed.every((move) => typeof move === "object" && move !== null && typeof move.from === "string" && typeof move.to === "string" && typeof move.sha === "string")
  );
};

const clampMirrorRetry = (ms: number): number | null =>
  Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), MAX_MIRROR_RETRY_AFTER_MS) : null;

const retryAfterOf = (answer: { retryAfterMs?: number; body: Record<string, unknown> | null }): number | null => {
  if (typeof answer.retryAfterMs === "number") return clampMirrorRetry(answer.retryAfterMs);
  const body = answer.body;
  if (!body) return null;
  if (typeof body.retryAfterMs === "number") return clampMirrorRetry(body.retryAfterMs);
  if (typeof body.retryAfterSec === "number") return clampMirrorRetry(body.retryAfterSec * 1000);
  if (typeof body.retryAfter === "number") return clampMirrorRetry(body.retryAfter * 1000);
  return null;
};

const pausedUntilOf = (body: Record<string, unknown>, now: number): { until: number; by: PauseCause; checkedAgoMs: number | null } | null => {
  const paused = body.paused;
  if (typeof paused !== "object" || paused === null || Array.isArray(paused)) return null;
  const { until, reason, checkedAgoMs } = paused as { until?: unknown; reason?: unknown; checkedAgoMs?: unknown };
  if (typeof until !== "number" || !Number.isFinite(until) || until <= now || reason === "failing") return null;
  return { until, by: pauseCauseOfReason(reason), checkedAgoMs: typeof checkedAgoMs === "number" && Number.isFinite(checkedAgoMs) ? Math.max(0, checkedAgoMs) : null };
};

const detectMirrorHashAlgorithm = (
  explicit: unknown,
  headSha: string | null,
  files: ReadonlyMap<string, string>,
): HashAlgorithm | undefined => {
  const parsed = parseHashAlgorithm(explicit);
  if (parsed !== undefined) return parsed;
  if (headSha !== null && isGitOid(headSha)) return hashAlgorithmOfOid(headSha);
  for (const sha of files.values()) {
    if (isGitOid(sha)) return hashAlgorithmOfOid(sha);
  }
  return undefined;
};

export type MirrorState =
  | {
      kind: "files";
      version: number;
      files: Map<string, string>;
      headSha: string | null;
      repoId?: number;
      hashAlgorithm?: HashAlgorithm;
      added: Set<string>;
      retryAfterMs?: number | null;
      by?: PauseCause;
      checkedAt?: number | null;
    }
  | { kind: "building" }
  | { kind: "not_installed" }
  | { kind: "not_seen" }
  | { kind: "access_lost" }
  | { kind: "github_lost" }
  | { kind: "rate_limited"; retryAfterMs: number | null; by: PauseCause }
  | { kind: "unknown"; status: number | null };

interface MirrorPlace {
  key: string;
  hadCommits(repoId: number | undefined): boolean;
}

export class MirrorClient {
  private version: number | null = null;
  private files = new Map<string, string>();
  private headSha: string | null = null;
  private repoId: number | undefined;
  private algo: HashAlgorithm = "sha1";
  private knownAlgo: HashAlgorithm | null = null;
  private etag: string | null = null;
  private added = new Map<string, number>();
  private pausedUntil = 0;
  private pausedWithFiles = false;
  private pausedBy: PauseCause = "github";
  private pausedCheckedAt: number | null = null;
  private pausedCount = 0;
  private snapshotDirty = false;
  private readonly branch: string;
  private readonly snapshotKey: string;
  private readonly algoKey: string;

  constructor(
    private readonly api: SpecgitApi,
    private readonly repo: string,
    private readonly folder: string,
    private readonly state?: LocalState,
    private readonly now: () => number = Date.now,
    private readonly snapshotState?: LocalState,
    private readonly place: MirrorPlace = { key: `${repo}\n${folder}`, hadCommits: () => false },
  ) {
    this.branch = noteBranch(repo);
    const placeHash = hashText(place.key);
    this.key = `specgit-mirror-added-${placeHash}`;
    this.snapshotKey = `specgit-mirror-snapshot-${placeHash}`;
    this.algoKey = `specgit-mirror-algo-${placeHash}`;
    try {
      const stored = state?.load(this.key);
      if (Array.isArray(stored)) {
        this.kept = new Map(stored.flatMap((one: unknown): Array<[string, number]> => (Array.isArray(one) && typeof one[0] === "string" && typeof one[1] === "number" ? [[one[0], one[1]]] : [])));
      }
    } catch {
      void 0;
    }
    this.loadAlgo();
    this.loadSnapshot();
  }

  private loadAlgo(): void {
    const store = this.snapshotState ?? this.state;
    if (!store) return;
    try {
      const parsed = parseHashAlgorithm(store.load(this.algoKey));
      if (parsed !== undefined) {
        this.knownAlgo = parsed;
        this.algo = parsed;
      }
    } catch {
      void 0;
    }
  }

  private saveAlgo(): void {
    const store = this.snapshotState ?? this.state;
    if (!store || this.knownAlgo === null) return;
    try {
      store.save(this.algoKey, this.knownAlgo);
    } catch {
      void 0;
    }
  }

  private loadSnapshot(): void {
    if (!this.snapshotState) return;
    try {
      const raw = this.snapshotState.load(this.snapshotKey);
      if (typeof raw !== "object" || raw === null) return;
      const snap = raw as Partial<PersistedMirrorSnapshot>;
      if (typeof snap.version !== "number" || !Number.isInteger(snap.version) || snap.version < 0 || !Array.isArray(snap.files)) return;
      if (snap.headSha !== null && typeof snap.headSha !== "string") return;
      if (snap.etag !== null && snap.etag !== undefined && typeof snap.etag !== "string") return;
      if (snap.files.length > MAX_SNAPSHOT_FILES) return;
      const files = new Map<string, string>();
      for (const entry of snap.files) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") return;
        files.set(entry[0], entry[1]);
      }
      this.version = snap.version;
      this.headSha = snap.headSha;
      this.repoId = typeof snap.repoId === "number" ? snap.repoId : undefined;
      const detected = detectMirrorHashAlgorithm(snap.hashAlgorithm, snap.headSha, files);
      if (detected !== undefined) {
        this.knownAlgo = detected;
        this.algo = detected;
      }
      this.etag = this.repoId !== undefined && typeof snap.etag === "string" && snap.etag !== "" ? snap.etag : null;
      this.files = files;
      if (this.kept.size > 0) {
        this.added = new Map([...this.kept].filter(([path]) => this.files.has(path)));
        this.kept = new Map();
      }
    } catch {
      void 0;
    }
  }

  private saveSnapshot(): void {
    if (!this.snapshotState || !this.snapshotDirty || this.version === null) return;
    this.snapshotDirty = false;
    if (this.files.size > MAX_SNAPSHOT_FILES) return;
    try {
      const payload: PersistedMirrorSnapshot = {
        version: this.version,
        headSha: this.headSha,
        etag: this.etag,
        ...(this.repoId === undefined ? {} : { repoId: this.repoId }),
        hashAlgorithm: this.algo,
        files: [...this.files.entries()],
      };
      this.snapshotState.save(this.snapshotKey, payload);
    } catch {
      void 0;
    }
  }

  private readonly key: string;
  private kept = new Map<string, number>();

  repoPath(vaultPath: string): string {
    return this.folder !== "" && vaultPath.startsWith(`${this.folder}/`) ? vaultPath.slice(this.folder.length + 1) : vaultPath;
  }

  vaultPath(path: string): string {
    return this.folder === "" ? path : `${this.folder}/${path}`;
  }

  hashAlgorithm(): HashAlgorithm {
    return this.algo;
  }

  knownHashAlgorithm(): HashAlgorithm | undefined {
    return this.knownAlgo ?? undefined;
  }

  async moved(): Promise<boolean> {
    if (this.now() < this.pausedUntil) return false;
    const before = this.version;
    const state = await this.read();
    return state.kind === "files" && state.version !== before;
  }

  async read(options: { fresh?: boolean; signal?: AbortSignal; deferSave?: boolean } = {}): Promise<MirrorState> {
    const named = splitRepo(this.repo);
    if (!named) return { kind: "unknown", status: null };
    const started = this.now();
    if (started < this.pausedUntil) {
      const retryAfterMs = clampMirrorRetry(this.pausedUntil - started);
      return this.pausedWithFiles && this.version !== null ? this.answered(this.version, retryAfterMs) : { kind: "rate_limited", retryAfterMs, by: this.pausedBy };
    }
    const query: Record<string, string> = { branch: this.branch, folder: "", empty: "1", ...(options.fresh === true ? { fresh: "1" } : {}) };
    if (this.version !== null) query.since = String(this.version);
    let answer;
    try {
      answer = await this.api.call("GET", `/api/repos/${GIT_PROVIDER}/${named.owner}/${named.repo}/changes`, {
        query,
        ...(this.version !== null && this.etag !== null ? { etag: this.etag } : {}),
        maxRetryAfterMs: MAX_MIRROR_RETRY_AFTER_MS,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: READ_DEADLINE_MS,
      });
    } catch (error) {
      const retryAfterMs = retryAfterFromError(error, MAX_MIRROR_RETRY_AFTER_MS);
      if (retryAfterMs !== undefined) {
        this.pausedCount += 1;
        this.pausedUntil = this.now() + retryAfterMs;
        this.pausedWithFiles = false;
        this.pausedBy = "github";
        this.pausedCheckedAt = null;
        return { kind: "rate_limited", retryAfterMs, by: "github" };
      }
      return { kind: "unknown", status: null };
    }
    if (answer.status === 202) return { kind: "building" };
    if (answer.code === "app_not_installed") return { kind: "not_installed" };
    if (answer.status === 404 && answer.code === "not_found" && this.version === null) return { kind: "not_seen" };
    if (answer.code === ACCESS_LOST_CODE) return { kind: "access_lost" };
    if (answer.code === GITHUB_RECONNECT_CODE) return { kind: "github_lost" };
    if (answer.status === 429 || answer.code === "rate_limited") {
      const retryAfterMs = retryAfterOf(answer);
      const pauseMs = retryAfterMs ?? Math.min(DEFAULT_MIRROR_PAUSE_MS * 2 ** Math.min(this.pausedCount, 4), MAX_MIRROR_RETRY_AFTER_MS);
      this.pausedCount += 1;
      this.pausedUntil = this.now() + pauseMs;
      this.pausedWithFiles = false;
      this.pausedBy = pauseCauseOfReason(answer.body?.pauseReason);
      this.pausedCheckedAt = null;
      return { kind: "rate_limited", retryAfterMs, by: this.pausedBy };
    }
    if ((answer.notModified === true || answer.status === 304) && this.version !== null) {
      this.pausedUntil = 0;
      this.pausedCount = 0;
      if (answer.etag && answer.etag !== this.etag) {
        this.etag = answer.etag;
        this.snapshotDirty = true;
        this.saveSnapshot();
      }
      return this.answered(this.version);
    }
    const body = answer.body;
    if (answer.status !== 200 || !body || typeof body.version !== "number") return { kind: "unknown", status: answer.status };
    const nextHeadSha = typeof body.headSha === "string" ? body.headSha : null;
    const nextRepoId = typeof body.repoId === "number" ? body.repoId : this.repoId;
    if (nextHeadSha === null && this.place.hadCommits(nextRepoId)) return { kind: "unknown", status: answer.status };
    const now = this.now();
    const paused = pausedUntilOf(body, now);
    const pausedUntil = paused?.until ?? null;
    this.pausedCount = paused === null ? 0 : this.pausedCount + 1;
    this.pausedUntil = pausedUntil ?? 0;
    this.pausedWithFiles = paused !== null;
    this.pausedBy = paused?.by ?? "github";
    this.pausedCheckedAt = paused === null || paused.checkedAgoMs === null ? null : now - paused.checkedAgoMs;
    let filesChanged = false;
    if (Array.isArray(body.files)) {
      if (!body.files.every(isFile)) return { kind: "unknown", status: answer.status };
      const before = this.files;
      this.files = new Map((body.files).map((file) => [this.vaultPath(file.path), file.sha]));
      filesChanged = true;
      const was = new Map([...this.kept, ...this.added]);
      const next = new Map([...was].filter(([path]) => this.files.has(path)));
      for (const path of this.files.keys()) if (!next.has(path) && before.size > 0 && !before.has(path)) next.set(path, this.now());
      if (next.size !== was.size || [...next.keys()].some((path) => !was.has(path))) this.changed = true;
      this.added = next;
      this.kept = new Map();
    } else if (Array.isArray(body.changes)) {
      if (!body.changes.every(isChange)) return { kind: "unknown", status: answer.status };
      for (const change of body.changes) {
        if (change.added.length > 0 || change.modified.length > 0 || change.removed.length > 0 || change.renamed.length > 0) filesChanged = true;
        this.apply(change);
      }
    }
    const detected = detectMirrorHashAlgorithm(body.hashAlgorithm, nextHeadSha, this.files);
    const nextAlgo = detected ?? this.algo;
    if (detected !== undefined && this.knownAlgo !== detected) {
      this.knownAlgo = detected;
      this.saveAlgo();
    }
    const nextEtag = pausedUntil === null && typeof answer.etag === "string" && answer.etag !== "" ? answer.etag : null;
    if (filesChanged || this.version !== body.version || this.headSha !== nextHeadSha || this.algo !== nextAlgo || this.etag !== nextEtag || this.repoId !== nextRepoId) {
      this.snapshotDirty = true;
    }
    this.version = body.version;
    this.algo = nextAlgo;
    this.etag = nextEtag;
    this.headSha = nextHeadSha;
    this.repoId = nextRepoId;
    if (options.deferSave !== true) this.flushSave();
    return this.answered(body.version, pausedUntil === null ? undefined : clampMirrorRetry(pausedUntil - now));
  }

  private answered(version: number, retryAfterMs?: number | null): MirrorState {
    return {
      kind: "files",
      version,
      files: new Map(this.files),
      headSha: this.headSha,
      ...(this.repoId === undefined ? {} : { repoId: this.repoId }),
      hashAlgorithm: this.algo,
      added: new Set(this.added.keys()),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs, by: this.pausedBy, checkedAt: this.pausedCheckedAt }),
    };
  }

  private changed = false;

  flushSave(): void {
    this.remember();
    this.saveSnapshot();
  }

  settle(inVault: ReadonlySet<string>): void {
    for (const path of [...this.added.keys()]) {
      if (inVault.has(path.toLowerCase())) {
        this.added.delete(path);
        this.changed = true;
      }
    }
    this.remember();
  }

  private remember(): void {
    if (!this.changed) return;
    this.changed = false;
    const oldestFirst = [...this.added].sort((a, b) => a[1] - b[1]);
    for (const [path] of oldestFirst.slice(0, Math.max(0, oldestFirst.length - ADDED_KEPT))) this.added.delete(path);
    try {
      this.state?.save(this.key, [...this.added].sort((a, b) => a[1] - b[1]));
    } catch {
      void 0;
    }
  }

  private apply(change: MirrorChange): void {
    for (const path of change.removed) {
      this.files.delete(this.vaultPath(path));
      this.changed = this.added.delete(this.vaultPath(path)) || this.changed;
    }
    for (const file of change.added) {
      this.files.set(this.vaultPath(file.path), file.sha);
      if (!this.added.has(this.vaultPath(file.path))) {
        this.changed = true;
        this.added.set(this.vaultPath(file.path), this.now());
      }
    }
    for (const file of change.modified) this.files.set(this.vaultPath(file.path), file.sha);
    for (const move of change.renamed) {
      this.files.delete(this.vaultPath(move.from));
      this.changed = this.added.delete(this.vaultPath(move.from)) || this.changed;
      this.files.set(this.vaultPath(move.to), move.sha);
      if (!this.added.has(this.vaultPath(move.to))) {
        this.changed = true;
        this.added.set(this.vaultPath(move.to), this.now());
      }
    }
  }
}
