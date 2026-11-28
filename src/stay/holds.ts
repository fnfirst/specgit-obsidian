import { gitBlobShaOfText } from "../changes/blob-sha";
import { agreedOf } from "../changes/cache";
import type { ChangeRow, Looked } from "../changes/model";
import type { GuardedVault } from "../disk/guarded-vault";
import { CasePathIndex, type DocumentRef, noteName } from "../mapping";
import type { Activity } from "./activity";
import { changeKey, hasOwnOrAgreedRow, isEdit } from "./outbound";
import type { StayData, StayState } from "./state";
import { DRAFT_SAID, STAY_HELD } from "./words";

export type HoldReason = NonNullable<StayData["heldWhy"]>[string];

const hasPendingDraft = (looked: Looked, path: string): boolean => {
  const draft = looked.drafts?.byPath.get(path);
  const entry = looked.files.get(path);
  const base = entry?.sent ?? entry?.base ?? null;
  return draft !== undefined && draft.blob !== null && base !== null && draft.blob !== base;
};

export const caseCollisionWords = (name: string): string => `${name} on GitHub differs from a note here only in capital letters, so it was not copied in.`;

export const vaultCaseIndex = (looked: Looked, vault: Pick<GuardedVault, "loadedEntries">): CasePathIndex =>
  CasePathIndex.fromPaths(looked.files.keys(), vault.loadedEntries?.());

export interface HoldPorts {
  login(): string;
  inGroup(path: string): boolean;
  now(): number;
  documentFor(path: string): DocumentRef | null;
  disconnected(doc: DocumentRef): boolean;
  holdsChanged?(): void;
}

const heldKeyForPath = (key: string, path: string): boolean => key.startsWith(`new|${path}|`) || key.startsWith(`renamed|${path}|`);

export class StayHolds {
  private static readonly EMPTY_SET: ReadonlySet<string> = new Set();
  private batching = 0;
  private dirty = false;
  private readonly rowIndexes = new WeakMap<Looked["rows"], { length: number; newOrRenamed: Map<string, ChangeRow>; edited: Set<string> }>();
  private heldCache: { ref: readonly string[]; length: number; set: Set<string> } | null = null;
  private burstCache: { ref: readonly string[]; length: number; set: Set<string> } | null = null;
  private baselineCache: { ref: readonly string[]; length: number; set: Set<string> } | null = null;
  private readonly pausedRenames = new Map<string, string>();
  private readonly pendingRenameTargets = new Map<string, { from: string; paused: boolean }>();

  constructor(
    private readonly state: StayState,
    private readonly activity: Activity,
    private readonly ports: HoldPorts,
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
    (this.state.data.editsHeld ??= {})[path] = gitBlobShaOfText(text);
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

  holdClosedElsewhere(looked: Looked, path: string): boolean {
    const { data } = this.state;
    const entry = looked.files.get(path);
    if (entry === undefined || entry.sha === looked.repo.get(path)) return false;
    const already = data.heldWhy?.[path] === "closedElsewhere" && data.editsHeld?.[path] === entry.sha;
    if (!looked.repo.has(path)) {
      const newKey = changeKey({ kind: "new", path });
      data.committed = data.committed.filter((key) => key !== newKey && !key.startsWith(`renamed|${path}|`));
      this.addHeld(newKey);
      (data.heldShas ??= {})[newKey] = entry.sha;
    }
    (data.editsHeld ??= {})[path] = entry.sha;
    (data.heldWhy ??= {})[path] = "closedElsewhere";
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
    }
    (data.editsHeld ??= {})[path] = entry.sha;
    (data.heldWhy ??= {})[path] = "removedOnBranch";
    this.setFlurryUntil(path, null);
    this.noteChanged();
    return !already;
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
    const newlyTold = data.deletedAt?.[path] === undefined;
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

  prune(looked: Looked, committed: ReadonlySet<string>, onUnhold: (key: string) => void): { changed: boolean; releasedFlurry: Set<string> } {
    const { data } = this.state;
    const now = this.ports.now();
    let changed = false;
    const releasedFlurry = new Set<string>();
    for (const [path, sha] of Object.entries(data.editsHeld ?? {})) {
      const entry = looked.files.get(path);
      const draft = looked.drafts?.byPath.get(path);
      const reopened = draft !== undefined && ((draft.by ?? "").toLowerCase() === this.ports.login().toLowerCase() || (entry !== undefined && agreedOf(entry) !== undefined));
      if (data.heldWhy?.[path] === "deleted" && entry !== undefined && data.deletedAt?.[path] !== undefined && draft === undefined && !looked.repo.has(path)) {
        data.editsHeld![path] = entry.sha;
        continue;
      }
      if (data.heldWhy?.[path] === "deleted") delete data.deletedAt?.[path];
      if (data.heldWhy?.[path] === "closedElsewhere" && entry !== undefined && entry.sha !== looked.repo.get(path) && !reopened) {
        data.editsHeld![path] = entry.sha;
        continue;
      }
      if (data.heldWhy?.[path] === "removedOnBranch" && entry !== undefined && (draft === undefined ? entry.sha !== looked.repo.get(path) : draft.blob === null)) {
        data.editsHeld![path] = entry.sha;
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
      if (data.heldWhy?.[path] === "closedElsewhere" || data.heldWhy?.[path] === "removedOnBranch" || entry === undefined) {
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
    const rowByKey = new Map(looked.rows.map((row) => [changeKey(row.change), row] as const));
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
      const reopened = draft !== undefined && ((draft.by ?? "").toLowerCase() === this.ports.login().toLowerCase() || (entry !== undefined && agreedOf(entry) !== undefined));
      const sticky =
        (why === "deleted" && data.deletedAt?.[path] !== undefined && !looked.repo.has(path)) ||
        (why === "closedElsewhere" && entry !== undefined && entry.sha !== looked.repo.get(path) && !reopened) ||
        (why === "removedOnBranch" && entry !== undefined && (draft === undefined ? entry.sha !== looked.repo.get(path) : draft.blob === null));
      const suspect = this.activity.isSuspect(path);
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
    const login = this.ports.login();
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

  advanceEditHold(path: string, fromSha: string, toSha: string): void {
    const { data } = this.state;
    if (data.editsHeld?.[path] !== fromSha) return;
    data.editsHeld[path] = toSha;
    this.state.save();
    this.noteChanged();
  }

  clearEditHold(path: string): void {
    const { data } = this.state;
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

  why(looked: Looked | null, path: string, on: boolean, attachmentNote: string | null): string | null {
    if (!on) return null;
    const doc = this.ports.documentFor(path);
    if (doc !== null && this.ports.disconnected(doc)) {
      const renamedTo = this.pausedRenames.get(path);
      const base = renamedTo !== undefined ? DRAFT_SAID.renamedWhileOffline(noteName(renamedTo)) : STAY_HELD.offline;
      return attachmentNote !== null ? `${base} ${attachmentNote}` : base;
    }
    const { data } = this.state;
    if (data.heldWhy?.[path] === "reopenedAfterDelete" && !looked?.files.has(path) && looked?.drafts?.byPath.has(path) === true) {
      return attachmentNote !== null ? `${STAY_HELD.reopenedAfterDelete} ${attachmentNote}` : STAY_HELD.reopenedAfterDelete;
    }
    const pendingTarget = !looked?.files.has(path) ? this.pendingRenameTargets.get(path) : undefined;
    if (pendingTarget !== undefined) {
      const words = DRAFT_SAID.renamePendingTarget(noteName(pendingTarget.from), pendingTarget.paused);
      return attachmentNote !== null ? `${words} ${attachmentNote}` : words;
    }
    const held = data.editsHeld?.[path];
    const reason = data.heldWhy?.[path] ?? "github";
    const own = held !== undefined && looked?.files.get(path)?.sha === held ? (reason === "closedElsewhere" && looked?.drafts?.byPath.has(path) ? STAY_HELD.closedElsewhereNew : STAY_HELD[reason]) : null;
    const index = looked !== null ? this.rowsIndex(looked) : null;
    const row = own === null ? index?.newOrRenamed.get(path) : undefined;
    const onGithub = row !== undefined && hasOwnOrAgreedRow(row, looked, this.ports.login());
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
