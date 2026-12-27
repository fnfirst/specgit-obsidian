import { gitBlobShaOfText, type HashAlgorithm } from "../changes/blob-sha";
import { agreedOf, type CacheEntry } from "../changes/cache";
import type { ChangeRow, Looked } from "../changes/model";
import type { GuardedVault } from "../disk/guarded-vault";
import { CasePathIndex, casePathKey, type DocumentRef, lookedNoticeName, uniqueNoteName } from "../mapping";
import type { Activity } from "./activity";
import { type Draft, draftKey } from "./draft-state";
import { changeKey, hasOwnOrAgreedRow, isEdit } from "./outbound";
import type { StayData, StayState } from "./state";
import { STATUS_HELD_REASONS } from "../shared/review-flow";
import { RENAMING_WORDS } from "../changes/words";
import { DRAFT_SAID, STAY_HELD, caseCollisionWords } from "./words";

export type HoldReason = NonNullable<StayData["heldWhy"]>[string];

const hasPendingDraft = (looked: Looked, path: string): boolean => {
  const draft = looked.drafts?.byPath.get(path);
  const entry = looked.files.get(path);
  const base = entry?.sent ?? entry?.base ?? null;
  return draft !== undefined && draft.blob !== null && base !== null && draft.blob !== base;
};

export function caseCollisionNotice(looked: Looked | null, path: string, existingPath: string | null, extra?: Iterable<string>): string {
  const key = casePathKey(path);
  let twin = existingPath;
  if (looked !== null && (twin === null || casePathKey(twin) !== key)) {
    for (const candidate of looked.files.keys()) {
      if (candidate !== path && casePathKey(candidate) === key) {
        twin = candidate;
        break;
      }
    }
  }
  const peers = [path, ...(twin ? [twin] : []), ...(extra ?? [])];
  const folderHit = twin !== null && casePathKey(path).startsWith(`${casePathKey(twin)}/`);
  const name = folderHit ? uniqueNoteName(path) : lookedNoticeName(looked, path, peers);
  const existing = twin === null ? undefined : folderHit ? twin : lookedNoticeName(looked, twin, peers);
  return caseCollisionWords(name, existing);
}

export const vaultCaseIndex = (looked: Looked, vault: Pick<GuardedVault, "loadedEntries">): CasePathIndex =>
  CasePathIndex.fromPaths(looked.files.keys(), vault.loadedEntries?.());

export interface HoldPorts {
  login(): string;
  inGroup(path: string): boolean;
  now(): number;
  documentFor(path: string): DocumentRef | null;
  disconnected(doc: DocumentRef): boolean;
  vault?: Pick<GuardedVault, "loadedEntries">;
  isMoving?(path: string): boolean;
  movedTo?(path: string): boolean;
  nameHeld?(path: string): boolean;
  holdsChanged?(): void;
  hashAlgorithm?(): HashAlgorithm;
}

export function keepRemovedOnBranchHold(
  path: string,
  entry: CacheEntry | undefined,
  draft: Draft | undefined,
  repoSha: string | undefined,
  hasRebasedSent?: (path: string, entry: Pick<CacheEntry, "sha" | "sent" | "base">) => boolean,
): boolean {
  if (entry === undefined) return false;
  if (hasRebasedSent?.(path, entry) === true) return false;
  return draft === undefined ? entry.sha !== repoSha : draft.blob === null;
}

const heldKeyForPath = (key: string, path: string): boolean => key.startsWith(`new|${path}|`) || key.startsWith(`renamed|${path}|`);
export const MOVE_QUIET_MS = 2_000;
const MOVE_LANDED_MS = 10_000;
const LAUNCH_HOLD_REASONS: ReadonlySet<string> = new Set(["closed", "baseline", "flurry"]);

export class StayHolds {
  private static readonly EMPTY_SET: ReadonlySet<string> = new Set();
  private readonly quietRemovals = new Map<string, number>();
  private batching = 0;
  private dirty = false;
  private readonly rowIndexes = new WeakMap<Looked["rows"], { length: number; newOrRenamed: Map<string, ChangeRow>; edited: Set<string> }>();
  private heldCache: { ref: readonly string[]; length: number; set: Set<string> } | null = null;
  private burstCache: { ref: readonly string[]; length: number; set: Set<string> } | null = null;
  private baselineCache: { ref: readonly string[]; length: number; set: Set<string> } | null = null;
  private readonly pausedRenames = new Map<string, string>();
  private readonly toldDeletions = new Map<string, number>();
  private readonly madeAgain = new Set<string>();
  private readonly pendingRenameTargets = new Map<string, { from: string; paused: boolean }>();
  private readonly pendingMoves = new Map<string, { to: string; since: number; landedAt: number | null }>();
  private readonly verdictMoves = new Map<string, { from: string | null; since: number }>();

  constructor(
    private readonly state: StayState,
    private readonly activity: Activity,
    private readonly ports: HoldPorts,
    private readonly hasRebasedSent?: (path: string, entry: Pick<CacheEntry, "sha" | "sent" | "base">) => boolean,
  ) {}

  private rowsIndex(looked: Looked): { newOrRenamed: ReadonlyMap<string, ChangeRow>; edited: ReadonlySet<string> } {
    const { rows } = looked;
    const cached = this.rowIndexes.get(rows);
    if (cached !== undefined && cached.length === rows.length) return cached;
    const newOrRenamed = new Map<string, ChangeRow>();
    const edited = new Set<string>();
    for (const one of rows) {
      if (one.change.kind === "new" || one.change.kind === "renamed") {
        if (!newOrRenamed.has(one.change.path)) newOrRenamed.set(one.change.path, one);
      } else if (one.change.kind === "edited") {
        edited.add(one.change.path);
      }
    }
    const built = { length: rows.length, newOrRenamed, edited };
    this.rowIndexes.set(rows, built);
    return built;
  }

  private heldSet(): ReadonlySet<string> {
    const ref = this.state.data.held;
    if (this.heldCache !== null && this.heldCache.ref === ref && this.heldCache.length === ref.length) return this.heldCache.set;
    const set = new Set(ref);
    this.heldCache = { ref, length: ref.length, set };
    return set;
  }

  private burstSet(): ReadonlySet<string> {
    const ref = this.state.data.burst;
    if (this.burstCache !== null && this.burstCache.ref === ref && this.burstCache.length === ref.length) return this.burstCache.set;
    const set = new Set(ref);
    this.burstCache = { ref, length: ref.length, set };
    return set;
  }

  private baselineSet(): ReadonlySet<string> {
    const ref = this.state.data.baseline;
    if (ref === null) {
      this.baselineCache = null;
      return StayHolds.EMPTY_SET;
    }
    if (this.baselineCache !== null && this.baselineCache.ref === ref && this.baselineCache.length === ref.length) return this.baselineCache.set;
    const set = new Set(ref);
    this.baselineCache = { ref, length: ref.length, set };
    return set;
  }

  private addHeld(key: string): void {
    const ref = this.state.data.held;
    if (this.heldSet().has(key)) return;
    ref.push(key);
    if (this.heldCache !== null && this.heldCache.ref === ref) {
      this.heldCache.set.add(key);
      this.heldCache.length = ref.length;
    }
  }

  private addBurst(key: string): void {
    const ref = this.state.data.burst;
    if (this.burstSet().has(key)) return;
    ref.push(key);
    if (this.burstCache !== null && this.burstCache.ref === ref) {
      this.burstCache.set.add(key);
      this.burstCache.length = ref.length;
    }
  }

  private invalidateSets(): void {
    this.heldCache = null;
    this.burstCache = null;
    this.baselineCache = null;
  }

  noteChanged(): void {
    if (this.batching > 0) this.dirty = true;
    else this.ports.holdsChanged?.();
  }

  batch<T>(run: () => T): T {
    this.batching++;
    try {
      return run();
    } finally {
      this.batching--;
      if (this.batching === 0 && this.dirty) {
        this.dirty = false;
        this.ports.holdsChanged?.();
      }
    }
  }

  holdStopped(path: string, text: string): void {
    (this.state.data.editsHeld ??= {})[path] = gitBlobShaOfText(text, this.ports.hashAlgorithm?.() ?? this.state.data.hashAlgorithm ?? "sha1");
    (this.state.data.heldWhy ??= {})[path] = "stopped";
    this.setFlurryUntil(path, null);
    this.state.save();
    this.noteChanged();
  }

  holdEdit(looked: Looked, path: string, why: HoldReason, options?: { flurryUntil?: number }): boolean {
    const sha = looked.files.get(path)?.sha;
    if (sha === undefined) return false;
    (this.state.data.editsHeld ??= {})[path] = sha;
    (this.state.data.heldWhy ??= {})[path] = why;
    this.setFlurryUntil(path, why === "flurry" ? (options?.flurryUntil ?? null) : null);
    this.noteChanged();
    return hasPendingDraft(looked, path);
  }

  holdNew(looked: Looked, key: string, path: string, why: HoldReason, options?: { flurryUntil?: number; burst?: boolean }): void {
    this.addHeld(key);
    if (options?.burst === true) this.addBurst(key);
    (this.state.data.heldWhy ??= {})[path] = why;
    const sha = looked.files.get(path)?.sha;
    if (sha !== undefined) (this.state.data.heldShas ??= {})[key] = sha;
    this.setFlurryUntil(path, why === "flurry" ? (options?.flurryUntil ?? null) : null);
    this.noteChanged();
  }

  holdPausedRename(from: string, to: string): void {
    const prev = this.pausedRenames.get(from);
    if (prev === to) return;
    this.pausedRenames.set(from, to);
    this.noteChanged();
  }

  clearPausedRename(from: string): void {
    if (!this.pausedRenames.delete(from)) return;
    this.noteChanged();
  }

  pausedRenameTarget(from: string): string | undefined {
    return this.pausedRenames.get(from);
  }

  isPendingRenameTarget(path: string): boolean {
    if (this.pendingRenameTargets.has(path)) return true;
    for (const target of this.pausedRenames.values()) if (target === path) return true;
    return false;
  }

  isPausedRenameTarget(path: string): boolean {
    if (this.pendingRenameTargets.get(path)?.paused === true) return true;
    for (const target of this.pausedRenames.values()) if (target === path) return true;
    return false;
  }

  setPendingRenameTargets(targets: ReadonlyMap<string, { from: string; paused: boolean }>): void {
    let changed = this.pendingRenameTargets.size !== targets.size;
    if (!changed) {
      for (const [to, next] of targets) {
        const prev = this.pendingRenameTargets.get(to);
        if (!prev || prev.from !== next.from || prev.paused !== next.paused) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    this.pendingRenameTargets.clear();
    for (const [to, next] of targets) this.pendingRenameTargets.set(to, next);
    this.noteChanged();
  }

  pendingMoveSignature(): string { return this.quietMovePaths(this.ports.now()); }

  private quietMovePaths(now: number): string {
    const quiet: string[] = [];
    for (const [from, move] of this.pendingMoves) if (move.landedAt !== null || now - move.since < MOVE_QUIET_MS) quiet.push(from, move.to);
    for (const [to, move] of this.verdictMoves) if (now - move.since < MOVE_QUIET_MS) quiet.push(to, ...(move.from === null ? [] : [move.from]));
    const pairs = [...this.verdictMoves].flatMap(([to, move]) => (move.from === null ? [] : [`${move.from}>${to}`]));
    return [...quiet.sort(), ...pairs.sort()].join("|");
  }

  setVerdictMoves(moves: ReadonlyArray<{ from: string | null; to: string }>): number | null {
    const now = this.ports.now();
    const before = this.quietMovePaths(now);
    const next = new Map<string, { from: string | null; since: number }>();
    for (const { from, to } of moves) next.set(to, { from, since: this.verdictMoves.get(to)?.since ?? now });
    this.verdictMoves.clear();
    for (const [to, move] of next) this.verdictMoves.set(to, move);
    if (this.quietMovePaths(now) !== before) this.noteChanged();
    return this.nextMoveQuietEnd();
  }

  setPendingMoves(moves: ReadonlyArray<{ from: string; to: string }>): void {
    const now = this.ports.now();
    const before = this.quietMovePaths(now);
    const next = new Map<string, { to: string; since: number; landedAt: number | null }>();
    for (const [from, move] of this.pendingMoves) if (move.landedAt !== null && now - move.landedAt < MOVE_LANDED_MS) next.set(from, move);
    for (const { from, to } of moves) {
      const prev = this.pendingMoves.get(from);
      next.set(from, { to, since: prev?.to === to ? prev.since : now, landedAt: null });
    }
    this.pendingMoves.clear();
    for (const [from, move] of next) this.pendingMoves.set(from, move);
    if (this.quietMovePaths(now) !== before) this.noteChanged();
  }

  landPendingMove(from: string): void {
    const move = this.pendingMoves.get(from);
    if (move === undefined || move.landedAt !== null) return;
    move.landedAt = this.ports.now();
    this.noteChanged();
  }

  confirmLandedMoves(files: ReadonlyMap<string, unknown>): void {
    let changed = false;
    for (const [from, move] of [...this.pendingMoves]) {
      if (move.landedAt !== null && files.has(move.to) && !files.has(from)) changed = this.pendingMoves.delete(from) || changed;
    }
    if (changed) this.noteChanged();
  }

  isPendingMovePair(from: string, to: string): boolean {
    return this.pendingMoves.get(from)?.to === to;
  }

  isDraftMovePair(from: string, to: string): boolean {
    return this.verdictMoves.get(to)?.from === from;
  }

  isPendingMovePath(path: string): boolean {
    const now = this.ports.now();
    for (const [from, move] of this.pendingMoves) {
      if ((from === path || move.to === path) && (move.landedAt !== null || now - move.since < MOVE_QUIET_MS)) return true;
    }
    for (const [to, move] of this.verdictMoves) {
      if ((to === path || move.from === path) && now - move.since < MOVE_QUIET_MS) return true;
    }
    return false;
  }

  nextMoveQuietEnd(): number | null {
    const now = this.ports.now();
    let soonest: number | null = null;
    for (const move of this.pendingMoves.values()) {
      if (move.landedAt !== null) continue;
      const left = move.since + MOVE_QUIET_MS - now;
      if (left > 0 && (soonest === null || left < soonest)) soonest = left;
    }
    for (const move of this.verdictMoves.values()) {
      const left = move.since + MOVE_QUIET_MS - now;
      if (left > 0 && (soonest === null || left < soonest)) soonest = left;
    }
    return soonest;
  }

  holdClosedElsewhere(looked: Looked, path: string, closedMeta?: { pr?: string; blob?: string }): boolean {
    const { data } = this.state;
    const entry = looked.files.get(path);
    if (entry === undefined || entry.sha === looked.repo.get(path)) return false;
    const already = data.heldWhy?.[path] === "closedElsewhere" && data.editsHeld?.[path] === entry.sha;
    if (!looked.repo.has(path)) {
      const newKey = changeKey({ kind: "new", path });
      data.committed = data.committed.filter((key) => key !== newKey && !key.startsWith(`renamed|${path}|`));
      this.addHeld(newKey);
      (data.heldShas ??= {})[newKey] = entry.sha;
      for (const row of looked.rows) {
        if (row.change.path === path && row.change.kind === "renamed") {
          const renKey = changeKey(row.change);
          this.addHeld(renKey);
          (data.heldShas ??= {})[renKey] = entry.sha;
        }
      }
    }
    (data.editsHeld ??= {})[path] = entry.sha;
    (data.heldWhy ??= {})[path] = "closedElsewhere";
    const metaEntry: { at: number; pr?: string; blob?: string } = { at: this.ports.now() };
    const pr = closedMeta?.pr ?? entry.sentTo;
    const blob = closedMeta?.blob ?? entry.sent;
    if (pr !== undefined) metaEntry.pr = pr;
    if (blob !== undefined) metaEntry.blob = blob;
    (data.closedElsewhereMeta ??= {})[path] = metaEntry;
    this.setFlurryUntil(path, null);
    this.noteChanged();
    return !already;
  }

  holdRemovedOnBranch(looked: Looked, path: string): boolean {
    const { data } = this.state;
    const entry = looked.files.get(path);
    if (entry === undefined) return false;
    const already = data.heldWhy?.[path] === "removedOnBranch" && data.editsHeld?.[path] === entry.sha;
    if (!looked.repo.has(path)) {
      const newKey = changeKey({ kind: "new", path });
      data.committed = data.committed.filter((key) => key !== newKey && !key.startsWith(`renamed|${path}|`));
      this.addHeld(newKey);
      (data.heldShas ??= {})[newKey] = entry.sha;
      for (const row of looked.rows) {
        if (row.change.path === path && row.change.kind === "renamed") {
          const renKey = changeKey(row.change);
          this.addHeld(renKey);
          (data.heldShas ??= {})[renKey] = entry.sha;
        }
      }
    }
    (data.editsHeld ??= {})[path] = entry.sha;
    (data.heldWhy ??= {})[path] = "removedOnBranch";
    this.setFlurryUntil(path, null);
    this.noteChanged();
    return !already;
  }

  private quietWords(path: string): string {
    return this.ports.isMoving?.(path) === true || this.ports.movedTo?.(path) === true ? RENAMING_WORDS : STAY_HELD.github;
  }

  quietSince(path: string): number | undefined {
    return this.quietRemovals.get(path);
  }

  holdRemovedQuietly(looked: Looked, path: string, now: number): void {
    if (!this.quietRemovals.has(path)) this.quietRemovals.set(path, now);
    this.holdRemovedOnBranch(looked, path);
  }

  endQuiet(path: string): boolean {
    return this.quietRemovals.delete(path);
  }

  holdReopenedDeleted(path: string): boolean {
    const { data } = this.state;
    const already = data.heldWhy?.[path] === "reopenedAfterDelete";
    (data.heldWhy ??= {})[path] = "reopenedAfterDelete";
    if (!already) this.noteChanged();
    return !already;
  }

  clearReopenedDeleted(path: string): void {
    const { data } = this.state;
    if (data.heldWhy?.[path] !== "reopenedAfterDelete") return;
    delete data.heldWhy[path];
    this.noteChanged();
  }

  holdEnded(path: string, sha: string): void {
    (this.state.data.editsHeld ??= {})[path] = sha;
    (this.state.data.heldWhy ??= {})[path] = "ended";
    this.setFlurryUntil(path, null);
    this.noteChanged();
  }

  holdRenamedKept(looked: Looked, path: string): void {
    const { data } = this.state;
    const entry = looked.files.get(path);
    if (!entry) return;
    const newKey = changeKey({ kind: "new", path });
    const row = this.rowsIndex(looked).newOrRenamed.get(path);
    const rowKey = row ? changeKey(row.change) : newKey;
    data.committed = data.committed.filter((one) => one !== newKey && !one.startsWith(`renamed|${path}|`));
    if (row !== undefined || !looked.repo.has(path)) {
      this.addHeld(rowKey);
      (data.heldShas ??= {})[rowKey] = entry.sha;
    }
    (data.editsHeld ??= {})[path] = entry.sha;
    (data.heldWhy ??= {})[path] = "ended";
    this.setFlurryUntil(path, null);
    this.noteChanged();
  }

  holdDeleted(looked: Looked, path: string, deletedAt: number): boolean {
    const { data } = this.state;
    const entry = looked.files.get(path);
    data.committed = data.committed.filter((key) => key !== changeKey({ kind: "new", path }) && !key.startsWith(`renamed|${path}|`));
    if (!looked.repo.has(path)) this.addHeld(changeKey({ kind: "new", path }));
    if (entry) {
      (data.editsHeld ??= {})[path] = entry.sha;
      (data.heldWhy ??= {})[path] = "deleted";
    }
    this.setFlurryUntil(path, null);
    const newlyTold = data.deletedAt?.[path] === undefined && this.toldDeletions.get(path) !== deletedAt;
    this.toldDeletions.set(path, deletedAt);
    (data.deletedAt ??= {})[path] = deletedAt;
    this.noteChanged();
    return newlyTold;
  }

  holdCaseCollision(path: string, key: string): boolean {
    const { data } = this.state;
    const prev = data.caseHeld?.[path];
    if (prev === key) return false;
    (data.caseHeld ??= {})[path] = key;
    this.noteChanged();
    return prev === undefined;
  }

  isCaseHeld(path: string, key?: string): boolean {
    const held = this.state.data.caseHeld?.[path];
    return held !== undefined && (key === undefined || held === key);
  }

  pruneCaseCollisions(looked: Looked, index: CasePathIndex): boolean {
    return this.pruneCaseHeld(
      (path) => index.collision(path) !== null && (looked.repo.has(path) || looked.drafts === undefined || looked.drafts.byPath.has(path)),
    );
  }

  pruneCaseHeld(keep: (path: string) => boolean): boolean {
    const { data } = this.state;
    if (!data.caseHeld) return false;
    let changed = false;
    for (const path of Object.keys(data.caseHeld)) {
      if (!keep(path)) {
        delete data.caseHeld[path];
        changed = true;
      }
    }
    if (Object.keys(data.caseHeld).length === 0) delete data.caseHeld;
    if (changed) this.noteChanged();
    return changed;
  }

  private setFlurryUntil(path: string, until: number | null): void {
    const { data } = this.state;
    if (until === null) {
      if (!data.flurryUntil) return;
      delete data.flurryUntil[path];
      if (Object.keys(data.flurryUntil).length === 0) delete data.flurryUntil;
      return;
    }
    (data.flurryUntil ??= {})[path] = until;
  }

  private expireFlurry(path: string, now: number): boolean {
    const { data } = this.state;
    const flurryAt = data.flurryUntil?.[path];
    if (data.heldWhy?.[path] !== "flurry" || flurryAt === undefined) return false;
    if (this.activity.isGit(path)) {
      this.setFlurryUntil(path, null);
      return false;
    }
    if (this.activity.isSuspect(path)) {
      this.setFlurryUntil(path, Math.max(flurryAt, this.activity.flurryDeadline(path)));
      return false;
    }
    if (now >= flurryAt) {
      this.setFlurryUntil(path, null);
      return true;
    }
    return false;
  }

  nextFlurryAt(): number | null {
    const { data } = this.state;
    if (!data.flurryUntil) return null;
    let earliest: number | null = null;
    for (const [path, at] of Object.entries(data.flurryUntil)) {
      if (data.heldWhy?.[path] !== "flurry") continue;
      if (data.editsHeld?.[path] === undefined && !data.held.some((key) => heldKeyForPath(key, path))) continue;
      earliest = earliest === null ? at : Math.min(earliest, at);
    }
    return earliest;
  }

  restored(path: string): void {
    const { data } = this.state;
    const key = changeKey({ kind: "new", path });
    if (data.deletedAt) delete data.deletedAt[path];
    if (data.heldWhy?.[path] === "deleted") {
      delete data.heldWhy[path];
      delete data.editsHeld?.[path];
    }
    data.held = data.held.filter((one) => one !== key);
    data.burst = data.burst.filter((one) => one !== key);
    this.invalidateSets();
    delete data.heldShas?.[key];
    this.setFlurryUntil(path, null);
    this.state.save();
    this.noteChanged();
  }

  releaseMadeAgain(looked: Looked): void {
    const { data } = this.state;
    this.madeAgain.clear();
    if (!data.seen) return;
    for (const [path, why] of Object.entries(data.heldWhy ?? {})) {
      if (why !== "deleted" || !looked.repo.has(path) || data.seen[path] !== undefined) continue;
      const mine = looked.files.get(path)?.sha;
      this.restored(path);
      if (mine === undefined || mine === looked.repo.get(path)) continue;
      (data.editsHeld ??= {})[path] = mine;
      this.madeAgain.add(path);
      this.noteChanged();
    }
  }

  isMadeAgain(path: string): boolean {
    return this.madeAgain.has(path);
  }

  isStaleClosedDraft(looked: Looked | null, path: string, draft: Draft | undefined): boolean {
    if (!draft || !looked?.drafts) return true;
    if (!looked.drafts.level) return true;
    const meta = this.state.data.closedElsewhereMeta?.[path];
    if (meta === undefined) return false;
    const entry = looked.files.get(path);
    if (entry?.sent !== undefined && agreedOf(entry) === entry.sha && (entry.sentTo === undefined || meta.pr === undefined || entry.sentTo !== meta.pr)) {
      return false;
    }
    if (looked.drafts.asOf !== undefined && looked.drafts.asOf <= meta.at) return true;
    if (looked.drafts.asOf === undefined && meta.pr !== undefined && (draftKey(draft) === meta.pr || draft.branch === meta.pr) && (meta.blob === undefined || draft.blob === meta.blob)) {
      return true;
    }
    return false;
  }

  private isConfirmedReopen(looked: Looked, path: string, entry: CacheEntry | undefined, draft: Draft | undefined): boolean {
    if (!draft || draft.blob === null || this.isStaleClosedDraft(looked, path, draft)) return false;
    return (draft.by ?? "").toLowerCase() === this.ports.login().toLowerCase() || (entry !== undefined && agreedOf(entry) !== undefined);
  }

  private hasSyncedOpenDraft(entry: CacheEntry | undefined, draft: Draft | undefined): boolean {
    return entry !== undefined && draft !== undefined && draft.blob !== null && (entry.sha === draft.blob || entry.same === draft.blob || agreedOf(entry) === entry.sha);
  }

  clearHoldFor(path: string): boolean {
    const { data } = this.state;
    let changed = false;
    if (data.editsHeld?.[path] !== undefined) {
      delete data.editsHeld[path];
      changed = true;
    }
    if (data.heldWhy?.[path] !== undefined) {
      delete data.heldWhy[path];
      changed = true;
    }
    if (data.deletedAt?.[path] !== undefined) {
      delete data.deletedAt[path];
      changed = true;
    }
    if (data.closedElsewhereMeta?.[path] !== undefined) {
      delete data.closedElsewhereMeta[path];
      changed = true;
    }
    if (this.pausedRenames.delete(path)) changed = true;
    const prevHeld = data.held.length;
    data.held = data.held.filter((key) => !heldKeyForPath(key, path));
    const prevBurst = data.burst.length;
    data.burst = data.burst.filter((key) => !heldKeyForPath(key, path));
    if (data.baseline !== null) {
      const prevBase = data.baseline.length;
      data.baseline = data.baseline.filter((key) => !heldKeyForPath(key, path));
      if (data.baseline.length !== prevBase) changed = true;
    }
    if (data.foreignOrigins) {
      const nextOrigins = data.foreignOrigins.filter((one) => one !== path);
      if (nextOrigins.length !== data.foreignOrigins.length) {
        if (nextOrigins.length === 0) delete data.foreignOrigins;
        else data.foreignOrigins = nextOrigins;
        changed = true;
      }
    }
    if (data.heldShas) {
      for (const key of Object.keys(data.heldShas)) {
        if (heldKeyForPath(key, path)) {
          delete data.heldShas[key];
          changed = true;
        }
      }
    }
    if (data.held.length !== prevHeld || data.burst.length !== prevBurst) changed = true;
    this.setFlurryUntil(path, null);
    if (!changed) return false;
    this.invalidateSets();
    this.state.save();
    this.noteChanged();
    return true;
  }

  prune(looked: Looked, committed: ReadonlySet<string>, onUnhold: (key: string) => void): { changed: boolean; releasedFlurry: Set<string> } {
    const { data } = this.state;
    const now = this.ports.now();
    let changed = false;
    const releasedFlurry = new Set<string>();
    const rowByKey = new Map(looked.rows.map((row) => [changeKey(row.change), row] as const));
    const newOrRenamed = this.rowsIndex(looked).newOrRenamed;
    const login = this.ports.login();
    for (const [path, sha] of Object.entries(data.editsHeld ?? {})) {
      const entry = looked.files.get(path);
      const draft = looked.drafts?.byPath.get(path);
      const reopened = this.isConfirmedReopen(looked, path, entry, draft);
      const why = this.editHoldReason(path);
      if (why === "deleted" && entry !== undefined && data.deletedAt?.[path] !== undefined && draft === undefined && !looked.repo.has(path)) {
        data.editsHeld![path] = entry.sha;
        continue;
      }
      if (why === "deleted") delete data.deletedAt?.[path];
      if (why === "closedElsewhere" && entry !== undefined && entry.sha !== looked.repo.get(path) && !reopened) {
        data.editsHeld![path] = entry.sha;
        continue;
      }
      if (why === "removedOnBranch" && keepRemovedOnBranchHold(path, entry, draft, looked.repo.get(path), this.hasRebasedSent)) {
        data.editsHeld![path] = entry!.sha;
        continue;
      }
      const suspect = this.activity.isSuspect(path);
      if (this.expireFlurry(path, now)) {
        delete data.editsHeld![path];
        if (data.heldWhy) delete data.heldWhy[path];
        if (entry !== undefined && entry.sha === sha) releasedFlurry.add(path);
        changed = true;
        continue;
      }
      if (why === "closedElsewhere" || why === "removedOnBranch" || entry === undefined) {
        delete data.editsHeld![path];
        if (data.heldWhy) delete data.heldWhy[path];
        delete data.closedElsewhereMeta?.[path];
        this.setFlurryUntil(path, null);
        changed = true;
        continue;
      }
      const nrRow = newOrRenamed.get(path);
      const onGithubNew = nrRow !== undefined && (hasOwnOrAgreedRow(nrRow, looked, login) || (nrRow.review?.pr?.number ?? 0) > 0);
      if (why !== "github" && (this.hasSyncedOpenDraft(entry, draft) || (why !== "ended" && onGithubNew))) {
        delete data.editsHeld![path];
        if (data.heldWhy) delete data.heldWhy[path];
        this.setFlurryUntil(path, null);
        changed = true;
        continue;
      }
      if (entry.sha !== sha) {
        if (suspect) {
          data.editsHeld![path] = entry.sha;
          changed = true;
        } else {
          delete data.editsHeld![path];
          if (data.heldWhy) delete data.heldWhy[path];
          this.setFlurryUntil(path, null);
          changed = true;
        }
      }
    }
    const keptHeld: string[] = [];
    const heldPaths = new Set<string>();
    for (const key of data.held) {
      const row = rowByKey.get(key);
      if (!row) {
        changed = true;
        continue;
      }
      const path = row.change.path;
      const entry = looked.files.get(path);
      const heldSha = data.heldShas?.[key];
      const why = data.heldWhy?.[path];
      const draft = looked.drafts?.byPath.get(path);
      const reopened = this.isConfirmedReopen(looked, path, entry, draft);
      const sticky =
        (why === "deleted" && data.deletedAt?.[path] !== undefined && !looked.repo.has(path)) ||
        (why === "closedElsewhere" && entry !== undefined && entry.sha !== looked.repo.get(path) && !reopened) ||
        (why === "removedOnBranch" && keepRemovedOnBranchHold(path, entry, draft, looked.repo.get(path), this.hasRebasedSent));
      const suspect = this.activity.isSuspect(path);
      if (!sticky && (hasOwnOrAgreedRow(row, looked, login) || (row.review?.pr?.number ?? 0) > 0 || this.hasSyncedOpenDraft(entry, draft))) {
        delete data.heldShas?.[key];
        this.setFlurryUntil(path, null);
        onUnhold(key);
        changed = true;
        continue;
      }
      if (this.expireFlurry(path, now)) {
        delete data.heldShas?.[key];
        onUnhold(key);
        if (entry !== undefined && (heldSha === undefined || entry.sha === heldSha)) releasedFlurry.add(path);
        changed = true;
        continue;
      }
      if (!sticky && heldSha !== undefined && entry !== undefined && entry.sha !== heldSha && !suspect) {
        delete data.heldShas?.[key];
        this.setFlurryUntil(path, null);
        onUnhold(key);
        changed = true;
        continue;
      }
      if (entry !== undefined && (sticky || heldSha === undefined || suspect)) {
        if (heldSha !== entry.sha) changed = true;
        (data.heldShas ??= {})[key] = entry.sha;
      }
      keptHeld.push(key);
      heldPaths.add(path);
    }
    data.held = keptHeld;
    const keptHeldSet = new Set(keptHeld);
    data.burst = data.burst.filter((key) => keptHeldSet.has(key));
    this.invalidateSets();
    if (data.heldShas) for (const key of Object.keys(data.heldShas)) if (!keptHeldSet.has(key)) delete data.heldShas[key];
    for (const path of Object.keys(data.heldWhy ?? {})) {
      if (data.heldWhy![path] === "reopenedAfterDelete" && !looked.files.has(path) && looked.drafts?.byPath.has(path) === true) continue;
      if (data.editsHeld?.[path] === undefined && !heldPaths.has(path)) {
        delete data.heldWhy![path];
        delete data.closedElsewhereMeta?.[path];
        changed = true;
      }
    }
    if (data.flurryUntil) {
      for (const path of Object.keys(data.flurryUntil)) {
        if (data.heldWhy?.[path] !== "flurry" || (data.editsHeld?.[path] === undefined && !heldPaths.has(path))) delete data.flurryUntil[path];
      }
      if (Object.keys(data.flurryUntil).length === 0) delete data.flurryUntil;
    }
    const blockedNew = { baseline: new Set(data.baseline ?? []), held: new Set(data.held), kept: new Set(data.kept) };
    const own = new Set(
      looked.rows.flatMap((row) => {
        const entry = looked.files.get(row.change.path);
        return isEdit(row, committed, { looked, login, blockedNew }) && entry !== undefined && (agreedOf(entry) === undefined || entry.sha !== agreedOf(entry)) ? [row.change.path] : [];
      }),
    );
    for (const path of Object.keys(data.typed ?? {})) if (!own.has(path)) delete data.typed![path];
    for (const [from, to] of [...this.pausedRenames]) {
      if (!looked.files.has(from) || (!looked.repo.has(to) && looked.drafts?.byPath.has(to) !== true)) {
        this.pausedRenames.delete(from);
        changed = true;
      }
    }
    if (changed) this.noteChanged();
    return { changed, releasedFlurry };
  }

  isEditHeld(path: string, sha: string): boolean {
    return this.state.data.editsHeld?.[path] === sha;
  }

  editHoldReason(path: string): HoldReason | undefined {
    return this.state.data.editsHeld?.[path] !== undefined ? (this.state.data.heldWhy?.[path] ?? "github") : undefined;
  }

  isLaunchHeld(looked: Looked | null, path: string): boolean {
    const why = this.editHoldReason(path);
    if (why === undefined || !LAUNCH_HOLD_REASONS.has(why)) return false;
    if (looked === null) return true;
    const reason = this.why(looked, path, true, null);
    return reason === STAY_HELD.closed || reason === STAY_HELD.baseline || reason === STAY_HELD.flurry;
  }

  advanceEditHold(path: string, fromSha: string, toSha: string): void {
    const { data } = this.state;
    if (data.editsHeld?.[path] !== fromSha) return;
    data.editsHeld[path] = toSha;
    this.state.save();
    this.noteChanged();
  }

  clearEditHold(path: string): void {
    const { data } = this.state;
    this.quietRemovals.delete(path);
    if (data.editsHeld?.[path] === undefined) return;
    delete data.editsHeld[path];
    if (data.heldWhy && !data.held.some((key) => heldKeyForPath(key, path))) delete data.heldWhy[path];
    this.setFlurryUntil(path, null);
    this.state.save();
    this.noteChanged();
  }

  recordHeld(
    looked: Looked,
    hold: ReadonlyArray<{ key: string; path: string; edit?: true; atStart?: true }>,
    options: { startReason: "baseline" | "closed"; burst: boolean },
  ): { closedEdits: number; atStartNew: number; arrived: number; pendingDraft: boolean } {
    let closedEdits = 0;
    let atStartNew = 0;
    let arrived = 0;
    let pendingDraft = false;
    const flurryUntil = (path: string, isStart: boolean): number | undefined =>
      !isStart && !options.burst && !this.activity.isGit(path) ? this.activity.flurryDeadline(path) : undefined;
    for (const held of hold) {
      const isStart = held.atStart === true;
      const until = flurryUntil(held.path, isStart);
      if (held.edit === true) {
        if (this.holdEdit(looked, held.path, isStart ? options.startReason : "flurry", until !== undefined ? { flurryUntil: until } : undefined)) pendingDraft = true;
        if (isStart && options.startReason === "closed") closedEdits++;
      } else {
        this.holdNew(looked, held.key, held.path, isStart ? options.startReason : "flurry", { ...(isStart ? {} : { burst: true }), ...(until !== undefined ? { flurryUntil: until } : {}) });
        if (isStart) atStartNew++;
      }
      if (!isStart) arrived++;
    }
    for (const { path } of hold) this.activity.settled(path);
    return { closedEdits, atStartNew, arrived, pendingDraft };
  }

  private caseTwin(looked: Looked | null, path: string): string | null {
    if (this.state.data.caseHeld?.[path] === undefined) return null;
    const loaded = this.ports.vault?.loadedEntries?.();
    if (looked === null && !loaded) return null;
    return CasePathIndex.fromPaths(looked?.files.keys() ?? [], loaded).collision(path);
  }

  caseHeldPaths(looked: Looked | null): string[] {
    const held = this.state.data.caseHeld;
    if (!held) return [];
    const keys = Object.keys(held);
    if (keys.length === 0) return [];
    const loaded = this.ports.vault?.loadedEntries?.();
    if (looked === null && !loaded) return [];
    const index = CasePathIndex.fromPaths(looked?.files.keys() ?? [], loaded);
    return keys.filter(
      (path) =>
        index.collision(path) !== null &&
        (looked === null || (!looked.files.has(path) && (looked.repo.has(path) || looked.drafts === undefined || looked.drafts.byPath.has(path)))),
    );
  }

  whyWhileOff(looked: Looked | null, path: string): string | null {
    if (this.ports.nameHeld?.(path) === true) return STATUS_HELD_REASONS.needsNewName;
    if (this.caseTwin(looked, path) !== null) return STATUS_HELD_REASONS.caseCollision;
    const { data } = this.state;
    const entry = looked?.files.get(path);
    const draft = looked?.drafts?.byPath.get(path);
    if (this.hasSyncedOpenDraft(entry, draft)) return null;
    const index = looked !== null ? this.rowsIndex(looked) : null;
    const row = index?.newOrRenamed.get(path);
    if (row !== undefined && (hasOwnOrAgreedRow(row, looked, this.ports.login()) || (row.review?.pr?.number ?? 0) > 0)) return null;
    const newWhy = data.heldWhy?.[path];
    if (row !== undefined) {
      const key = changeKey(row.change);
      if (this.burstSet().has(key) || (this.heldSet().has(key) && (newWhy === "flurry" || newWhy === "caseCollision" || newWhy === undefined))) {
        return newWhy !== undefined ? STAY_HELD[newWhy] : this.burstSet().has(key) ? STAY_HELD.flurry : STAY_HELD.held;
      }
    } else if (looked === null && (data.burst.some((key) => heldKeyForPath(key, path)) || (data.held.some((key) => heldKeyForPath(key, path)) && (newWhy === "flurry" || newWhy === "caseCollision")))) {
      return newWhy !== undefined ? STAY_HELD[newWhy] : STAY_HELD.flurry;
    }
    const editWhy = this.editHoldReason(path);
    if ((editWhy === "flurry" || editWhy === "caseCollision") && (looked === null || entry?.sha === data.editsHeld?.[path])) {
      return STAY_HELD[editWhy];
    }
    return null;
  }

  why(looked: Looked | null, path: string, on: boolean, attachmentNote: string | null): string | null {
    if (!on) return this.whyWhileOff(looked, path);
    const doc = this.ports.documentFor(path);
    if (doc !== null && this.ports.disconnected(doc)) {
      const renamedTo = this.pausedRenames.get(path);
      const base = renamedTo !== undefined ? DRAFT_SAID.renamedWhileOffline(lookedNoticeName(looked, renamedTo, [path, renamedTo])) : STAY_HELD.offline;
      return attachmentNote !== null ? `${base} ${attachmentNote}` : base;
    }
    if (this.ports.nameHeld?.(path) === true) return STATUS_HELD_REASONS.needsNewName;
    if (this.caseTwin(looked, path) !== null) {
      return attachmentNote !== null ? `${STATUS_HELD_REASONS.caseCollision} ${attachmentNote}` : STATUS_HELD_REASONS.caseCollision;
    }
    const { data } = this.state;
    if (data.heldWhy?.[path] === "reopenedAfterDelete" && !looked?.files.has(path) && looked?.drafts?.byPath.has(path) === true) {
      return attachmentNote !== null ? `${STAY_HELD.reopenedAfterDelete} ${attachmentNote}` : STAY_HELD.reopenedAfterDelete;
    }
    const pendingTarget = !looked?.files.has(path) ? this.pendingRenameTargets.get(path) : undefined;
    if (pendingTarget !== undefined) {
      const words = DRAFT_SAID.renamePendingTarget(lookedNoticeName(looked, pendingTarget.from, [pendingTarget.from, path]), pendingTarget.paused);
      return attachmentNote !== null ? `${words} ${attachmentNote}` : words;
    }
    const entry = looked?.files.get(path);
    const draft = looked?.drafts?.byPath.get(path);
    const index = looked !== null ? this.rowsIndex(looked) : null;
    const held = data.editsHeld?.[path];
    const reason = this.editHoldReason(path);
    const sticky = reason === "closedElsewhere" || reason === "removedOnBranch" || reason === "deleted" || reason === "github";
    const nrRow = index?.newOrRenamed.get(path);
    const onGithubNew = nrRow !== undefined && (hasOwnOrAgreedRow(nrRow, looked, this.ports.login()) || (nrRow.review?.pr?.number ?? 0) > 0);
    const syncedOwn = !sticky && (this.hasSyncedOpenDraft(entry, draft) || onGithubNew);
    const own =
      !syncedOwn && held !== undefined && reason !== undefined && entry?.sha === held
        ? reason === "closedElsewhere" && draft !== undefined && !this.isStaleClosedDraft(looked, path, draft)
          ? STAY_HELD.closedElsewhereNew
          : reason === "removedOnBranch" && this.quietRemovals.has(path)
            ? this.quietWords(path)
            : STAY_HELD[reason]
        : null;
    const row = own === null ? nrRow : undefined;
    const onGithub = row !== undefined && (hasOwnOrAgreedRow(row, looked, this.ports.login()) || (row.review?.pr?.number ?? 0) > 0);
    const key = row && !onGithub ? changeKey(row.change) : null;
    const newWhy = data.heldWhy?.[path];
    const heldNew =
      key !== null && this.heldSet().has(key)
        ? newWhy !== undefined
          ? STAY_HELD[newWhy]
          : this.burstSet().has(key)
            ? STAY_HELD.flurry
            : STAY_HELD.held
        : null;
    const baseline = key !== null && heldNew === null && this.baselineSet().has(key) ? STAY_HELD.baseline : null;
    const grouped = own === null && heldNew === null && baseline === null && this.ports.inGroup(path) && looked?.drafts?.byPath.get(path)?.inGroup !== true && index?.edited.has(path) === true ? STAY_HELD.group : null;
    const found = own ?? heldNew ?? baseline ?? grouped;
    return found !== null && attachmentNote !== null ? `${found} ${attachmentNote}` : (found ?? attachmentNote);
  }
}
