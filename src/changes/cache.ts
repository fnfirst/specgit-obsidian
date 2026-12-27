import type { LocalState } from "../disk/bases";
import { stripBom, toLf } from "../disk/line-endings";
import { hashText } from "../hash";
import { BaseOrigins } from "./base-origins";
import { gitBlobSha, gitBlobShaOfText, type HashAlgorithm, hashAlgorithmOfOid, isGitOid, isOidForAlgorithm, parseHashAlgorithm } from "./blob-sha";
import {
  DraftLifecycleStore,
  DraftTextSnapshots,
  RETIRED_DRAFT_SETTLE_MS,
  RETIRED_DRAFT_TTL_MS,
  REVIEW_TOMBSTONE_TTL_MS,
  type DoomedDraftInfo,
  type DoomedDraftRef,
} from "./draft-lifecycle-store";

export { RETIRED_DRAFT_SETTLE_MS, RETIRED_DRAFT_TTL_MS, REVIEW_TOMBSTONE_TTL_MS };

const utf8Decoder = new TextDecoder("utf-8");

export interface CacheEntry {
  mtime: number;
  size: number;
  sha: string;
  lfSha?: string;
  at: number;
  base: string | null;
  sent?: string;
  sentTo?: string;
  agreed?: string;
  sentCommit?: string;
  sentAt?: number;
  same?: string;
  sameBy?: "server";
  differs?: string;
  localOnly?: true;
}

export interface Listed {
  path: string;
  mtime: number;
  size: number;
}

export interface Gone {
  path: string;
  sha: string;
  base: string | null;
  sent?: string;
  localOnly?: true;
}

export interface Scanned {
  files: Map<string, CacheEntry>;
  gone: Gone[];
  hashed: number;
}

const KEY_PREFIX = "specgit-file-cache";
export const SLICE_MS = 12;
export const SCAN_CONCURRENCY = 4;
export const RACY_MS = 2_000;

export interface ForeignSwitchHint {
  leftMtime: number;
  leftSize: number;
  leftAt: number;
  dirty: boolean;
  switchMtime?: number;
  switchSize?: number;
}

function shouldAdoptPendingForeign(
  scanned: Pick<CacheEntry, "mtime" | "size" | "sha">,
  pending: ForeignSwitchHint,
  foreignSha: string,
): boolean {
  if (scanned.sha === foreignSha) return false;
  if (pending.switchMtime === undefined || pending.switchSize === undefined) return false;
  if (scanned.mtime !== pending.switchMtime || scanned.size !== pending.switchSize) return false;
  const changedBeforeSwitch = pending.switchMtime !== pending.leftMtime || pending.switchSize !== pending.leftSize;
  const racyBeforeSwitch = pending.leftAt - pending.leftMtime <= RACY_MS;
  return changedBeforeSwitch || racyBeforeSwitch || pending.dirty;
}
export const COPIED_KEPT_MS = 10 * 60_000;
export const CACHE_SAVE_DEBOUNCE_MS = 30_000;
export const MAX_FOREIGN = 5_000;
export const MAX_REMOVED = 5_000;

export type SaveScheduler = (run: () => void, ms: number) => () => void;

const defaultSchedule: SaveScheduler = (run, ms) => {
  const timer = window.setTimeout(run, ms);
  return () => window.clearTimeout(timer);
};

function capMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const sentOf = (entry: CacheEntry | undefined): Pick<CacheEntry, "sent" | "sentTo" | "agreed" | "sentCommit" | "sentAt"> =>
  entry?.sent
    ? { sent: entry.sent, ...(entry.sentTo === undefined ? {} : { sentTo: entry.sentTo }), ...(entry.agreed === undefined ? {} : { agreed: entry.agreed }), ...(entry.sentCommit === undefined ? {} : { sentCommit: entry.sentCommit }), ...(entry.sentAt === undefined ? {} : { sentAt: entry.sentAt }) }
    : {};

export const clearSent = (entry: CacheEntry): void => {
  delete entry.sent;
  delete entry.sentTo;
  delete entry.agreed;
  delete entry.sentCommit;
  delete entry.sentAt;
};

const isMismatchedOid = (value: string, algo: HashAlgorithm): boolean => isGitOid(value) && !isOidForAlgorithm(value, algo);

const sanitizeEntryForAlgorithm = (entry: CacheEntry, algo: HashAlgorithm): CacheEntry | null => {
  if (isMismatchedOid(entry.sha, algo)) return null;
  const next: CacheEntry = { ...entry };
  if (next.lfSha !== undefined && isMismatchedOid(next.lfSha, algo)) delete next.lfSha;
  if (next.base !== null && isMismatchedOid(next.base, algo)) next.base = null;
  if (next.sent !== undefined && isMismatchedOid(next.sent, algo)) clearSent(next);
  if (next.agreed !== undefined && isMismatchedOid(next.agreed, algo)) delete next.agreed;
  if (next.sentCommit !== undefined && isMismatchedOid(next.sentCommit, algo)) delete next.sentCommit;
  if (next.same !== undefined && isMismatchedOid(next.same, algo)) {
    delete next.same;
    delete next.sameBy;
  }
  if (next.differs !== undefined && isMismatchedOid(next.differs, algo)) delete next.differs;
  return next;
};

const normalizedLfSha = (bytes: ArrayBuffer, sha: string, algo: HashAlgorithm = "sha1"): string | undefined => {
  const view = new Uint8Array(bytes);
  const hasBom = view.length >= 3 && view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf;
  let hasCr = false;
  if (!hasBom) {
    for (let i = 0; i < view.length; i++) if (view[i] === 0x0d) { hasCr = true; break; }
  }
  if (!hasBom && !hasCr) return undefined;
  const lfSha = gitBlobShaOfText(stripBom(toLf(utf8Decoder.decode(view))), algo);
  return lfSha !== sha ? lfSha : undefined;
};

const withMeta = (
  core: Pick<CacheEntry, "mtime" | "size" | "sha" | "at" | "lfSha">,
  base: string | null,
  from: CacheEntry | undefined,
): CacheEntry => ({
  ...core,
  base,
  ...sentOf(from),
  ...(from?.localOnly && base === null && from.sent === undefined ? { localOnly: true as const } : {}),
  ...(from?.same && from.sha === core.sha ? { same: from.same, ...(from.sameBy ? { sameBy: from.sameBy } : {}) } : {}),
  ...(from?.differs && from.sha === core.sha ? { differs: from.differs } : {}),
});

export const agreedOf = (entry: Pick<CacheEntry, "sha" | "sent" | "agreed">): string | undefined => entry.agreed ?? (entry.sent !== undefined && entry.sha === entry.sent ? entry.sha : undefined);

const isEntry = (value: unknown): value is CacheEntry => {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.mtime === "number" && typeof entry.size === "number" && typeof entry.sha === "string" && (entry.lfSha === undefined || typeof entry.lfSha === "string") && typeof entry.at === "number" && (entry.base === null || typeof entry.base === "string") && (entry.sent === undefined || typeof entry.sent === "string") && (entry.sentTo === undefined || typeof entry.sentTo === "string") && (entry.agreed === undefined || typeof entry.agreed === "string") && (entry.sentCommit === undefined || typeof entry.sentCommit === "string") && (entry.sentAt === undefined || typeof entry.sentAt === "number") && (entry.same === undefined || typeof entry.same === "string") && (entry.sameBy === undefined || entry.sameBy === "server") && (entry.differs === undefined || typeof entry.differs === "string") && (entry.localOnly === undefined || entry.localOnly === true);
};

export class FileCache {
  private entries = new Map<string, CacheEntry>();
  private removed = new Map<string, Gone>();
  private foreign = new Map<string, string>();
  private foreignFrom = new Map<string, string>();
  private foreignPast = new Set<string>();
  private pendingForeign = new Map<string, ForeignSwitchHint>();
  readonly lifecycle: DraftLifecycleStore;
  readonly snapshots = new DraftTextSnapshots();
  private readonly copied = new Map<string, { sha: string; at: number }>();
  private readonly followed = new Map<string, string>();
  readonly origins = new BaseOrigins(() => ((this.dirty = true), this.save()));
  private readonly activeScans = new Set<Set<string>>();
  private readonly activeRenameTargets = new Set<Set<string>>();
  private restoreGen = 0;
  private readonly restoredAtGen = new Map<string, number>();
  private dirty = false;
  private pendingSave: (() => void) | null = null;

  private readonly key: string;
  private algo: HashAlgorithm;

  constructor(
    place: string,
    private readonly state: LocalState,
    private readonly now: () => number = Date.now,
    private readonly schedule: SaveScheduler = defaultSchedule,
    private readonly debounceMs: number = CACHE_SAVE_DEBOUNCE_MS,
    repoIdentity?: string,
    hashAlgorithm?: HashAlgorithm,
  ) {
    this.key = repoIdentity ? `${KEY_PREFIX}-${hashText(`${repoIdentity}\0${place}`)}` : `${KEY_PREFIX}-${hashText(place)}`;
    this.algo = hashAlgorithm ?? "sha1";
    this.lifecycle = new DraftLifecycleStore(this.now);
    this.load(hashAlgorithm);
  }

  hashAlgorithm(): HashAlgorithm {
    return this.algo;
  }

  setHashAlgorithm(next: HashAlgorithm): boolean {
    if (this.algo === next) return false;
    this.algo = next;
    for (const [path, entry] of [...this.entries]) {
      const clean = isOidForAlgorithm(entry.sha, next) ? sanitizeEntryForAlgorithm(entry, next) : null;
      if (clean === null) this.entries.delete(path);
      else this.entries.set(path, clean);
    }
    for (const [path, gone] of [...this.removed]) {
      if (!isOidForAlgorithm(gone.sha, next)) {
        this.removed.delete(path);
        continue;
      }
      const nextBase = gone.base !== null && isMismatchedOid(gone.base, next) ? null : gone.base;
      const nextSent = gone.sent !== undefined && isMismatchedOid(gone.sent, next) ? undefined : gone.sent;
      if (nextBase !== gone.base || nextSent !== gone.sent) {
        const { sent: _sent, ...rest } = gone;
        this.removed.set(path, { ...rest, base: nextBase, ...(nextSent === undefined ? {} : { sent: nextSent }) });
      }
    }
    for (const [path, sha] of [...this.foreign]) {
      if (!isOidForAlgorithm(sha, next)) {
        this.foreign.delete(path);
        this.foreignFrom.delete(path);
      }
    }
    for (const [path, copied] of [...this.copied]) {
      if (!isOidForAlgorithm(copied.sha, next)) this.copied.delete(path);
    }
    this.dirty = true;
    this.save();
    return true;
  }

  private load(explicitAlgo?: HashAlgorithm): void {
    try {
      const stored = this.state.load(this.key);
      const record =
        typeof stored === "object" && stored !== null
          ? (stored as { hashAlgorithm?: unknown; files?: unknown; removed?: unknown; foreign?: unknown; foreignFrom?: unknown; foreignPast?: unknown; copied?: unknown; followed?: unknown; baseOrigins?: unknown; draftLifecycle?: unknown; draftRenames?: unknown; retiredDraftSources?: unknown; recentlyAbandonedDrafts?: unknown })
          : {};
      const storedAlgo = parseHashAlgorithm(record.hashAlgorithm);
      if (explicitAlgo === undefined) {
        if (storedAlgo !== undefined) {
          this.algo = storedAlgo;
        } else {
          for (const entry of Object.values((record.files ?? {}) as Record<string, unknown>)) {
            if (isEntry(entry) && isGitOid(entry.sha)) {
              this.algo = hashAlgorithmOfOid(entry.sha);
              break;
            }
          }
        }
      }
      const algoMismatch = explicitAlgo !== undefined && storedAlgo !== undefined && storedAlgo !== this.algo;
      if (!algoMismatch) {
        for (const [path, kept] of Object.entries((typeof record.copied === "object" && record.copied !== null ? record.copied : {}) as Record<string, unknown>)) {
          if (Array.isArray(kept) && typeof kept[0] === "string" && typeof kept[1] === "number" && !isMismatchedOid(kept[0], this.algo)) {
            this.copied.set(path, { sha: kept[0], at: kept[1] });
          }
        }
        for (const [path, entry] of Object.entries((record.files ?? {}) as Record<string, unknown>)) {
          if (!isEntry(entry)) continue;
          const clean = sanitizeEntryForAlgorithm(entry, this.algo);
          if (clean !== null) this.entries.set(path, clean);
        }
        for (const [path, sha] of Object.entries((typeof record.foreign === "object" && record.foreign !== null ? record.foreign : {}) as Record<string, unknown>)) {
          if (typeof sha === "string" && !isMismatchedOid(sha, this.algo)) this.foreign.set(path, sha);
        }
        for (const [path, repo] of Object.entries((typeof record.foreignFrom === "object" && record.foreignFrom !== null ? record.foreignFrom : {}) as Record<string, unknown>)) {
          if (typeof repo === "string" && repo !== "" && this.foreign.has(path)) this.foreignFrom.set(path, repo);
        }
        if (Array.isArray(record.foreignPast)) {
          for (const path of record.foreignPast) if (typeof path === "string" && path !== "") this.foreignPast.add(path);
        }
      }
      for (const [here, there] of Object.entries((typeof record.followed === "object" && record.followed !== null ? record.followed : {}) as Record<string, unknown>)) {
        if (typeof there === "string" && there !== "") this.followed.set(here, there);
      }
      this.lifecycle.load(record.draftLifecycle, record, new Set(this.entries.keys()));
      if (!algoMismatch) {
        this.origins.load(record.baseOrigins, (blob) => !isMismatchedOid(blob, this.algo));
        for (const gone of Array.isArray(record.removed) ? (record.removed as unknown[]) : []) {
          const candidate = gone as Partial<Gone> | null;
          if (candidate && typeof candidate.path === "string" && typeof candidate.sha === "string" && !isMismatchedOid(candidate.sha, this.algo)) {
            const base = typeof candidate.base === "string" && !isMismatchedOid(candidate.base, this.algo) ? candidate.base : null;
            const sent = typeof candidate.sent === "string" && candidate.sent !== "" && !isMismatchedOid(candidate.sent, this.algo) ? candidate.sent : undefined;
            this.removed.set(candidate.path, {
              path: candidate.path,
              sha: candidate.sha,
              base,
              ...(sent !== undefined ? { sent } : {}),
              ...(candidate.localOnly === true ? { localOnly: true as const } : {}),
            });
          }
        }
      }
      if (algoMismatch) this.dirty = true;
      capMap(this.foreign, MAX_FOREIGN);
      capMap(this.removed, MAX_REMOVED);
    } catch {
      void 0;
    }
  }

  save(): void {
    if (!this.dirty || this.pendingSave !== null) return;
    this.pendingSave = this.schedule(() => {
      this.pendingSave = null;
      this.flush();
    }, this.debounceMs);
  }

  flush(): void {
    if (this.pendingSave !== null) {
      this.pendingSave();
      this.pendingSave = null;
    }
    if (!this.dirty) return;
    try {
      const draftLifecycle = this.lifecycle.serialize();
      this.state.save(this.key, {
        hashAlgorithm: this.algo,
        files: Object.fromEntries(this.entries),
        removed: [...this.removed.values()],
        ...(this.foreign.size > 0 ? { foreign: Object.fromEntries(this.foreign) } : {}),
        ...(this.foreign.size > 0 && this.foreignFrom.size > 0 ? { foreignFrom: Object.fromEntries([...this.foreignFrom].filter(([path]) => this.foreign.has(path))) } : {}),
        ...(this.foreignPast.size > 0 ? { foreignPast: [...this.foreignPast] } : {}),
        ...(this.copied.size > 0 ? { copied: Object.fromEntries([...this.copied].map(([path, one]) => [path, [one.sha, one.at]])) } : {}),
        ...(this.followed.size > 0 ? { followed: Object.fromEntries(this.followed) } : {}),
        ...this.origins.stored(),
        ...(draftLifecycle ? { draftLifecycle } : {}),
      });
      this.dirty = false;
    } catch {
      void 0;
    }
  }

  get(path: string): CacheEntry | undefined {
    return this.entries.get(path);
  }

  getRemoved(path: string): Gone | undefined {
    return this.removed.get(path);
  }

  restoreEntry(path: string, entry: CacheEntry): void {
    this.restoreGen += 1;
    this.restoredAtGen.set(path, this.restoreGen);
    for (const scanDropped of this.activeScans) scanDropped.delete(path);
    this.entries.set(path, { ...entry });
    this.removed.delete(path);
    this.dirty = true;
    this.save();
  }

  matchedFiles(): Map<string, string> {
    return new Map([...this.entries].filter(([, entry]) => entry.base !== null).map(([path, entry]) => [path, entry.sha]));
  }

  matchedOrSentFiles(): Map<string, string> {
    return new Map([...this.entries].filter(([, entry]) => entry.base !== null || entry.sent !== undefined).map(([path, entry]) => [path, entry.sha]));
  }

  matchedOrSentSnapshots(): Map<string, { sha: string; mtime: number; size: number; at: number }> {
    return new Map(
      [...this.entries]
        .filter(([, entry]) => entry.base !== null || entry.sent !== undefined)
        .map(([path, entry]) => [path, { sha: entry.sha, mtime: entry.mtime, size: entry.size, at: entry.at }]),
    );
  }

  pendingForeignHints(): ReadonlyMap<string, ForeignSwitchHint> {
    return this.pendingForeign;
  }

  markPendingForeign(hints: ReadonlyMap<string, ForeignSwitchHint>): void {
    for (const [path, hint] of hints) {
      if (this.foreign.has(path)) this.pendingForeign.set(path, hint);
    }
  }

  async refreshMatchedOrSent(
    listed: ReadonlyArray<{ path: string; mtime: number; size: number }>,
    readBytes: (path: string) => Promise<ArrayBuffer | null>,
    dirtyPaths?: ReadonlySet<string>,
  ): Promise<void> {
    const byPath = new Map(listed.map((file) => [file.path, file]));
    let updated = false;
    for (const [path, before] of [...this.entries]) {
      if (before.base === null && before.sent === undefined) continue;
      const file = byPath.get(path);
      if (!file) continue;
      if (!dirtyPaths?.has(path) && file.mtime === before.mtime && file.size === before.size && before.at - before.mtime > RACY_MS) continue;
      const bytes = await readBytes(path).catch(() => null);
      if (bytes === null) continue;
      const sha = await gitBlobSha(bytes, this.algo);
      const lfSha = normalizedLfSha(bytes, sha, this.algo);
      const next = withMeta({ mtime: file.mtime, size: file.size, sha, ...(lfSha !== undefined ? { lfSha } : {}), at: this.now() }, before.base, before);
      if (this.activeScans.size > 0) {
        this.restoreGen += 1;
        this.restoredAtGen.set(path, this.restoreGen);
      }
      this.entries.set(path, next);
      updated = true;
    }
    if (updated) {
      this.dirty = true;
      this.save();
    }
  }

  foreignOrigins(): Set<string> {
    return new Set([...this.foreign.keys(), ...this.foreignPast]);
  }

  inherit(files: ReadonlyMap<string, string>, from: (path: string) => string = () => ""): void {
    if (files.size === 0) return;
    for (const [path, sha] of files) {
      this.foreign.delete(path);
      this.foreign.set(path, sha);
      this.foreignPast.add(path);
      const origin = from(path);
      if (origin === "") this.foreignFrom.delete(path);
      else this.foreignFrom.set(path, origin);
    }
    capMap(this.foreign, MAX_FOREIGN);
    this.dirty = true;
    this.save();
  }

  foreignOrigin(path: string): string | null {
    return this.foreign.has(path) ? (this.foreignFrom.get(path) ?? null) : null;
  }

  foreignFiles(): ReadonlyMap<string, string> {
    return this.foreign;
  }

  clearForeign(paths: Iterable<string>, options?: { preservePast?: boolean }): void {
    for (const path of paths) {
      this.foreignFrom.delete(path);
      this.pendingForeign.delete(path);
      this.dirty = this.foreign.delete(path) || this.dirty;
      if (!options?.preservePast && this.foreignPast.delete(path)) this.dirty = true;
    }
  }

  deleted(): Gone[] {
    return [...this.removed.values()];
  }

  async scan(
    listed: readonly Listed[],
    read: (path: string) => Promise<ArrayBuffer>,
    pause: () => Promise<void> = () => new Promise((resolve) => window.setTimeout(resolve, 0)),
    clock: () => number = () => performance.now(),
  ): Promise<Scanned> {
    const algo = this.algo;
    const startGen = this.restoreGen;
    const scanDropped = new Set<string>();
    const scanRenamedTargets = new Set<string>();
    const next = new Map<string, CacheEntry>();
    this.activeScans.add(scanDropped);
    this.activeRenameTargets.add(scanRenamedTargets);
    try {
      const stale: Listed[] = [];
      for (const file of listed) {
        const before = this.entries.get(file.path);
        if (before && !isMismatchedOid(before.sha, algo) && before.mtime === file.mtime && before.size === file.size && before.at - file.mtime > RACY_MS) next.set(file.path, before);
        else stale.push(file);
      }
      let hashed = 0;
      let at = 0;
      let sliceStart = clock();
      const work = async (): Promise<void> => {
        while (at < stale.length) {
          const file = stale[at++]!;
          if (scanDropped.has(file.path) || this.algo !== algo) continue;
          let bytes: ArrayBuffer;
          try {
            bytes = await read(file.path);
          } catch {
            const before = this.entries.get(file.path);
            if (before && !isMismatchedOid(before.sha, algo) && !scanDropped.has(file.path)) next.set(file.path, before);
            continue;
          }
          if (scanDropped.has(file.path) || this.algo !== algo) continue;
          const sha = await gitBlobSha(bytes, algo);
          if (scanDropped.has(file.path) || this.algo !== algo) continue;
          const before = this.entries.get(file.path);
          hashed++;
          const written = this.copied.get(file.path)?.sha;
          this.copied.delete(file.path);
          const base = before?.base ?? this.removed.get(file.path)?.base ?? (written === sha ? sha : null);
          if (base === sha && !this.removed.has(file.path)) this.origins.forget(file.path);
          if (base === null) this.snapshots.remember(file.path, utf8Decoder.decode(bytes));
          const lfSha = normalizedLfSha(bytes, sha, algo);
          next.set(file.path, withMeta({ mtime: file.mtime, size: file.size, sha, ...(lfSha !== undefined ? { lfSha } : {}), at: this.now() }, base, before));
          this.removed.delete(file.path);
          if (clock() - sliceStart >= SLICE_MS && at < stale.length) {
            await pause();
            sliceStart = clock();
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, stale.length) }, work));
      if (this.algo !== algo) return { files: new Map(this.entries), gone: [], hashed: 0 };
      const present = new Set<string>();
      const files = new Map<string, CacheEntry>();
      for (const file of listed) {
        if (scanDropped.has(file.path)) continue;
        present.add(file.path);
        const entry = next.get(file.path);
        if (!entry) continue;
        const live = this.entries.get(file.path);
        if ((this.restoredAtGen.get(file.path) ?? 0) > startGen && live) {
          files.set(file.path, live);
        } else if (live && (live.base !== entry.base || live.sent !== entry.sent || live.sentTo !== entry.sentTo || live.agreed !== entry.agreed || live.sentCommit !== entry.sentCommit || live.sentAt !== entry.sentAt || live.localOnly !== entry.localOnly || (live.sha === entry.sha && (live.same !== entry.same || live.sameBy !== entry.sameBy || live.differs !== entry.differs)))) {
          files.set(file.path, withMeta({ mtime: entry.mtime, size: entry.size, sha: entry.sha, ...(entry.lfSha !== undefined ? { lfSha: entry.lfSha } : {}), at: entry.at }, live.base, live));
        } else files.set(file.path, entry);
      }
      for (const [path, gen] of this.restoredAtGen) {
        if (gen <= startGen || present.has(path)) continue;
        const live = this.entries.get(path);
        if (!live) continue;
        files.set(path, live);
        present.add(path);
      }
      const gone: Gone[] = [];
      for (const [path, entry] of this.entries) {
        if (present.has(path) || scanDropped.has(path)) continue;
        const isLocalOnly = entry.localOnly === true && entry.base === null && entry.sent === undefined;
        const lost: Gone = {
          path,
          sha: entry.sha,
          base: entry.base,
          ...(entry.sent !== undefined ? { sent: entry.sent } : {}),
          ...(isLocalOnly ? { localOnly: true as const } : {}),
        };
        this.removed.delete(path);
        this.removed.set(path, lost);
        this.origins.forget(path);
        gone.push(lost);
      }
      if (this.lifecycle.onScan(present, scanRenamedTargets, scanDropped)) this.dirty = true;
      capMap(this.removed, MAX_REMOVED);
      this.entries = files;
      for (const [path, sha] of [...this.foreign]) {
        const scanned = files.get(path);
        const pending = this.pendingForeign.get(path);
        if (scanned && pending && shouldAdoptPendingForeign(scanned, pending, sha)) {
          if (scanned.sha !== sha) {
            this.foreign.set(path, scanned.sha);
            this.dirty = true;
          }
          continue;
        }
        if (scanned?.sha !== sha) {
          this.foreign.delete(path);
          this.foreignFrom.delete(path);
          this.foreignPast.add(path);
          this.dirty = true;
        }
      }
      this.pendingForeign.clear();
      for (const [path, one] of this.copied) {
        if (!present.has(path) && this.now() - one.at > COPIED_KEPT_MS) {
          this.copied.delete(path);
          this.dirty = true;
        }
      }
      this.dirty ||= hashed > 0 || gone.length > 0;
      this.save();
      return { files, gone, hashed };
    } finally {
      this.activeScans.delete(scanDropped);
      this.activeRenameTargets.delete(scanRenamedTargets);
      if (this.activeScans.size === 0) this.restoredAtGen.clear();
    }
  }

  copiedFrom(path: string, sha: string): void {
    this.copied.set(path, { sha, at: this.now() });
    this.dirty = true;
  }

  follow(from: string, to: string): void {
    const first = this.followed.get(from) ?? from;
    this.followed.delete(from);
    if (first === to) this.followed.delete(to);
    else this.followed.set(to, first);
    this.dirty = true;
    this.save();
  }

  carry(from: string, to: string): void {
    const entry = this.entries.get(from);
    this.origins.moved(from, to, entry?.base ?? null);
    if (entry && !this.entries.has(to)) this.restoreEntry(to, { ...entry, base: this.removed.get(to)?.base ?? null });
  }

  unfollow(path: string): void {
    if (!this.followed.delete(path)) return;
    this.dirty = true;
    this.save();
  }

  renamedHere(from: string, to: string, isOnGitHub: boolean): void {
    this.unfollow(from);
    this.unfollow(to);
    this.origins.moved(from, to, isOnGitHub ? (this.entries.get(from)?.base ?? null) : null);
  }

  followedNames(): ReadonlyMap<string, string> {
    return this.followed;
  }

  isCopied(path: string): boolean {
    return this.copied.has(path);
  }

  recordDraftRename(oldPath: string, newPath: string, doomed: DoomedDraftRef | null = null): void {
    if (oldPath === newPath) return;
    for (const scanDropped of this.activeScans) scanDropped.add(oldPath);
    for (const scanRenamedTargets of this.activeRenameTargets) scanRenamedTargets.add(newPath);
    this.snapshots.rename(oldPath, newPath);
    if (this.lifecycle.onLocalRename(oldPath, newPath, doomed)) {
      this.dirty = true;
      this.save();
    }
  }

  onLocalCreate(path: string): { changed: boolean; disarmedLiveDelete: boolean } {
    const res = this.lifecycle.onLocalCreate(path);
    if (res.changed) {
      this.dirty = true;
      this.save();
    }
    return res;
  }

  noteLiveDelete(path: string, doomed: DoomedDraftRef | null, options: { armed: boolean; liveFlushSha: string | null }): boolean {
    const changed = this.lifecycle.onLiveDelete(path, doomed, options);
    if (changed) {
      this.dirty = true;
      this.save();
    }
    return changed;
  }

  updateDoomed(path: string, doomed: DoomedDraftRef): boolean {
    if (!this.lifecycle.updateDoomed(path, doomed)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  disarmLiveDelete(path: string): boolean {
    if (!this.lifecycle.disarmLiveDelete(path)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  cancelLiveDelete(path: string): boolean {
    if (!this.lifecycle.cancelLiveDelete(path)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  markWaitingLiveFlush(path: string): boolean {
    if (!this.lifecycle.markWaitingLiveFlush(path)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  promoteLiveFlush(path: string, doomed: DoomedDraftRef | null): boolean {
    if (!this.lifecycle.promoteLiveFlush(path, doomed)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  clearActiveLifecycle(path: string): boolean {
    if (!this.lifecycle.clearActive(path)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  draftRenameSources(newPath: string): readonly string[] {
    return this.lifecycle.supersededSourcesFor(newPath);
  }

  draftRenameSource(newPath: string): string | null {
    return this.lifecycle.supersededSourcesFor(newPath)[0] ?? null;
  }

  draftRenameTargets(): ReadonlyMap<string, readonly string[]> {
    return this.lifecycle.supersededTargets();
  }

  retireDraftSource(oldPath: string, doomed: DoomedDraftRef | null = null, inbound = false, isPresent = this.entries.has(oldPath)): void {
    if (this.lifecycle.retireSource(oldPath, isPresent, doomed, inbound)) {
      if (!inbound) {
        this.dirty = true;
        this.save();
      }
    }
  }

  retiredSources(): ReadonlyMap<string, number> {
    return this.lifecycle.retiredSources();
  }

  retiredSourceEntries(): ReadonlyMap<string, { at: number; doomed: DoomedDraftRef | null; target: string | null }> {
    return this.lifecycle.retiredSourceEntries();
  }

  noteClosedDraft(path: string, branch: string | null, prNumber: number | null): void {
    if (this.lifecycle.noteClosed(path, branch, prNumber)) {
      this.dirty = true;
      this.save();
    }
  }

  noteReopenedDraft(path: string, prNumber: number): void {
    const forgotClosed = this.lifecycle.forgetClosed(path, prNumber);
    const clearedTombstone = this.lifecycle.clearTombstone(path);
    if (forgotClosed || clearedTombstone) {
      this.dirty = true;
      this.save();
    }
  }

  pruneStaleSentTo(
    activePrsByPath: ReadonlyMap<string, ReadonlySet<number>>,
    activePrPaths: ReadonlyMap<number, ReadonlySet<string>>,
    activePrRenamedFrom: ReadonlyMap<number, ReadonlySet<string>>,
    activeGroupPaths?: ReadonlyMap<number, ReadonlySet<string>>,
  ): void {
    let changed = false;
    for (const [path, entry] of this.entries) {
      const sentTo = entry.sentTo ?? "";
      if (sentTo.startsWith("group:")) {
        if (activeGroupPaths === undefined) continue;
        const groupPr = Number(sentTo.slice(6));
        if (Number.isInteger(groupPr) && groupPr > 0 && activeGroupPaths.get(groupPr)?.has(path)) continue;
        delete entry.sent;
        delete entry.sentTo;
        delete entry.agreed;
        delete entry.sentAt;
        changed = true;
        continue;
      }
      const match = /^pr:(\d+)$/.exec(sentTo);
      if (!match) continue;
      const prNum = Number(match[1]);
      const pathsForPr = activePrPaths.get(prNum);
      if (!pathsForPr || pathsForPr.has(path)) continue;
      const renamedForPr = activePrRenamedFrom.get(prNum);
      if (renamedForPr?.has(path)) continue;
      const onAnotherActivePr = activePrsByPath.has(path) && !activePrsByPath.get(path)!.has(prNum);
      const renamedElsewhere = (renamedForPr?.size ?? 0) > 0;
      if (!onAnotherActivePr && !renamedElsewhere) continue;
      delete entry.sentTo;
      changed = true;
    }
    if (changed) {
      this.dirty = true;
      this.save();
    }
  }

  noteAbandonedDraft(path: string): void {
    if (this.lifecycle.noteAbandonedTombstone(path)) {
      this.dirty = true;
      this.save();
    }
  }

  wasRecentlyAbandonedDraft(path: string): boolean {
    return this.lifecycle.wasRecentlyClosed(path);
  }

  clearAbandonedDraftTombstone(path: string): void {
    if (this.lifecycle.clearTombstone(path)) {
      this.dirty = true;
      this.save();
    }
  }

  isSupersededDraftSource(oldPath: string): boolean {
    return this.lifecycle.isSupersededSource(oldPath, this.entries.has(oldPath));
  }

  forgetDraftRenameSource(newPath: string, oldPath: string): boolean {
    if (!this.lifecycle.forgetSupersededFor(newPath, oldPath)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  forgetDraftRename(newPath: string): boolean {
    if (!this.lifecycle.forgetSupersededFor(newPath)) return false;
    this.dirty = true;
    this.save();
    return true;
  }

  doomedFor(path: string): DoomedDraftInfo | null {
    return this.lifecycle.doomedFor(path);
  }

  hasPendingDraftDelete(path: string): boolean {
    return this.lifecycle.hasPendingLiveDelete(path);
  }

  draftDeletes(readyOnly = false): ReadonlySet<string> {
    return this.lifecycle.pendingLiveDeletes(readyOnly);
  }

  liveDeleteState(path: string): "armed" | "closing" | null {
    return this.lifecycle.liveDeleteState(path);
  }

  noteLocallyDeleted(path: string, prNumber: number | null = null): void {
    if (this.lifecycle.noteLocallyDeleted(path, prNumber)) {
      this.dirty = true;
      this.save();
    }
  }

  noteKeptOpen(path: string, prNumber: number | null): void {
    this.lifecycle.noteKeptOpen(path, prNumber);
    this.dirty = true;
    this.save();
  }

  wasKeptOpen(path: string, prNumber: number | null): boolean {
    return this.lifecycle.wasKeptOpen(path, prNumber);
  }

  wasLocallyDeleted(path: string): boolean {
    return this.lifecycle.wasLocallyDeleted(path);
  }

  createdHere(path: string): void {
    this.origins.made(path);
    this.clearLocallyDeleted(path);
  }

  clearLocallyDeleted(path: string): void {
    if (this.lifecycle.clearLocallyDeleted(path)) {
      this.dirty = true;
      this.save();
    }
  }

  waitingLiveFlushes(): ReadonlyMap<string, { sha: string; at: number }> {
    return this.lifecycle.waitingLiveFlushes();
  }

  matched(path: string, sha: string): void {
    const entry = this.entries.get(path);
    if (entry?.sha !== sha || (entry.base === sha && !entry.localOnly)) return;
    const { localOnly: _local, ...rest } = entry;
    this.entries.set(path, { ...rest, base: sha });
    this.origins.forget(path);
    this.dirty = true;
  }

  rebased(path: string, sha: string | null): void {
    const entry = this.entries.get(path);
    if (!entry || (entry.base === sha && !entry.localOnly)) return;
    const { localOnly: _local, ...rest } = entry;
    this.entries.set(path, { ...rest, base: sha });
    if (sha !== null) this.origins.forget(path);
    this.dirty = true;
  }

  setLocalOnly(path: string, localOnly: boolean): void {
    const entry = this.entries.get(path);
    if (!entry) return;
    if (localOnly) {
      if (entry.base !== null || entry.sent !== undefined || entry.localOnly) return;
      this.entries.set(path, { ...entry, localOnly: true });
      this.dirty = true;
      return;
    }
    if (!entry.localOnly) return;
    const { localOnly: _local, ...rest } = entry;
    this.entries.set(path, rest);
    this.dirty = true;
  }

  reconcile(
    repo: ReadonlyMap<string, string>,
    inFlight: ReadonlySet<string>,
    draftsKnown: boolean,
    rawInFlight?: ReadonlySet<string>,
    closingDeletes = false,
  ): void {
    for (const [path, entry] of this.entries) {
      const repoSha = repo.get(path);
      if (repoSha === entry.sha) this.matched(path, entry.sha);
      else if (repoSha !== undefined && entry.same === repoSha) this.rebased(path, repoSha);
      else if (repoSha !== undefined || inFlight.has(path)) this.setLocalOnly(path, false);
      else if (draftsKnown && entry.base === null && entry.sent === undefined) this.setLocalOnly(path, true);
    }
    const rawSet = rawInFlight ?? inFlight;
    if (this.lifecycle.onReconcile(repo, new Set(this.entries.keys()), rawSet, draftsKnown, closingDeletes)) {
      this.dirty = true;
    }
    for (const gone of [...this.removed.values()]) {
      if (gone.localOnly && !this.lifecycle.hasPendingLiveDelete(gone.path) && draftsKnown && !rawSet.has(gone.path)) {
        this.settled(gone.path);
        continue;
      }
      const activeKind = this.lifecycle.entries().get(gone.path)?.active?.kind;
      if (
        gone.base === null &&
        !repo.has(gone.path) &&
        !this.lifecycle.hasPendingLiveDelete(gone.path) &&
        ((activeKind === "retired" && !this.lifecycle.wasLocallyDeleted(gone.path)) ||
          (draftsKnown && !inFlight.has(gone.path) && !this.isSupersededDraftSource(gone.path)))
      ) {
        this.settled(gone.path);
      }
    }
  }

  sentAs(path: string, sha: string | null, to: string | null = null, agreement: { agreed?: string; commit?: string; at?: number } = {}): void {
    if (sha !== null && this.lifecycle.onSent(path, to)) this.dirty = true;
    if (sha === null) {
      const gone = this.removed.get(path);
      if (gone?.sent !== undefined) {
        const { sent: _removedSent, ...restGone } = gone;
        this.removed.set(path, restGone);
        this.dirty = true;
      }
    }
    const entry = this.entries.get(path);
    const next: Pick<CacheEntry, "sent" | "sentTo" | "agreed" | "sentCommit" | "sentAt"> =
      sha === null ? {} : { sent: sha, ...(to === null ? {} : { sentTo: to }), ...(agreement.agreed === undefined ? {} : { agreed: agreement.agreed }), ...(agreement.commit === undefined ? {} : { sentCommit: agreement.commit }), ...(agreement.at === undefined ? {} : { sentAt: agreement.at }) };
    if (!entry || (entry.sent === next.sent && entry.sentTo === next.sentTo && entry.agreed === next.agreed && entry.sentCommit === next.sentCommit && entry.sentAt === next.sentAt && (sha === null || !entry.localOnly))) return;
    const { sent: _was, sentTo: _to, agreed: _agreed, sentCommit: _commit, sentAt: _at, localOnly: _local, ...rest } = entry;
    this.entries.set(path, { ...rest, ...(sha === null && entry.localOnly ? { localOnly: true as const } : {}), ...next });
    this.dirty = true;
  }

  agreedAs(path: string, agreed: string): void {
    const entry = this.entries.get(path);
    if (!entry?.sent || entry.agreed === agreed) return;
    this.entries.set(path, { ...entry, agreed });
    this.dirty = true;
  }

  sameAs(path: string, sha: string, repoSha: string, by?: "server"): void {
    const entry = this.entries.get(path);
    if (!entry || entry.sha !== sha || (entry.same === repoSha && entry.sameBy === by)) return;
    const { differs: _differs, sameBy: _by, ...rest } = entry;
    this.entries.set(path, { ...rest, same: repoSha, ...(by ? { sameBy: by } : {}) });
    this.dirty = true;
  }

  differsFrom(path: string, sha: string, repoSha: string): void {
    const entry = this.entries.get(path);
    if (!entry || entry.sha !== sha || entry.differs === repoSha) return;
    this.entries.set(path, { ...entry, differs: repoSha });
    this.dirty = true;
  }

  settled(path: string): void {
    this.dirty = this.removed.delete(path) || this.dirty;
    this.save();
  }

  dropped(path: string): void {
    for (const scanDropped of this.activeScans) scanDropped.add(path);
    const hadEntry = this.entries.delete(path);
    const hadCopied = this.copied.delete(path);
    this.snapshots.forget(path);
    if (hadEntry || hadCopied) this.dirty = true;
    this.settled(path);
  }
}
