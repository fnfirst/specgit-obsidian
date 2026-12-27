import { COMMITTED_AFTER_MS } from "../base-live/bases-internals";
import { DiskHistory } from "../base-live/history";
import { type BaseWriters, SeenWriters, type Sighted } from "../base-live/writers";
import { gitBlobShaOfText, hashAlgorithmOfOid } from "../changes/blob-sha";
import { isValidBaseYaml, sameBaseText } from "../changes/same-base";
import type { GuardedVaultOptions } from "../disk/guarded-vault";
import { toLf, withBomAndEol } from "../disk/line-endings";
import { isBasePath } from "../mapping";
import { baseProblem } from "../shared/base/base";
import { mergeBase } from "../shared/base/base-merge";
import { parseBaseDocument } from "../shared/base/base-schema";

const SAMPLE_MS = 250;
const TRACK_IDLE_MS = 10_000;
const WAKE_PAD_MS = 10;
const MAX_RESTORE_TRIES = 5;

type ModifyOutcome = "own-echo" | "restored-unchanged" | "restored-merged" | "conflict" | "pass";

interface BaseAgreement {
  base: string | null;
  sent: string | undefined;
  sentTo: string | undefined;
  agreed: string | undefined;
  commit: string | undefined;
}

interface PendingSave extends Sighted {
  at: number;
  ownSha: string | undefined;
  disk: Promise<string | null>;
  resolve: (outcome: ModifyOutcome) => void;
}

interface BaseTracker {
  readonly history: DiskHistory;
  readonly seen: SeenWriters;
  readonly agreements: Array<{ text: string; state: BaseAgreement }>;
  onDisk: string;
  writeGen: number;
  restoring: boolean;
  restoreModifies: number;
  lastWriteAt: number;
  sampler: number | null;
  saves: PendingSave[];
  draining: Promise<void> | null;
}

interface StayBaseGuardDeps {
  writers: BaseWriters;
  isBound: (path: string) => boolean;
  read: (path: string) => Promise<string | null>;
  write: (path: string, expected: string, next: string) => Promise<boolean>;
  onFree: (path: string) => void;
  readAgreement?: (path: string) => BaseAgreement | null;
  onConflict?: (path: string, priorText: string, current: string, prior: BaseAgreement) => void;
  now?: () => number;
  setTimeout?: (run: () => void, ms: number) => number;
  clearTimeout?: (id: number) => void;
}

const readableBase = (text: string): boolean => isValidBaseYaml(text) && baseProblem(text) === null && parseBaseDocument(text).ok;

export class StayBaseGuard {
  private readonly watches = new Map<string, () => void>();
  private readonly trackers = new Map<string, BaseTracker>();
  private readonly heldPaths = new Set<string>();
  private readonly wakes = new Map<string, number>();
  private disposed = false;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => number;
  private readonly clearTimer: (id: number) => void;

  constructor(private readonly deps: StayBaseGuardDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimeout ?? ((run, ms) => window.setTimeout(run, ms));
    this.clearTimer = deps.clearTimeout ?? ((id) => window.clearTimeout(id));
  }

  vaultOptions(): GuardedVaultOptions {
    return {
      baseHeld: (path, disk, confirmed) => this.isHeld(path, disk, confirmed),
      beforeBaseWrite: (path, before) => this.beforePluginWrite(path, before),
      afterBaseWrite: (path, before, after) => this.afterPluginWrite(path, before, after),
    };
  }

  watch(path: string): void {
    if (this.disposed || !isBasePath(path) || this.watches.has(path)) return;
    this.watches.set(
      path,
      this.deps.writers.onInputAppliedWhileListed(path, () => this.onWriterSignal(path)),
    );
  }

  watchPaths(paths: Iterable<string>): void {
    if (this.disposed) return;
    const next = new Set<string>();
    for (const path of paths) {
      if (!isBasePath(path)) continue;
      next.add(path);
      this.watch(path);
    }
    for (const [path, stop] of this.watches) {
      if (next.has(path) || this.trackers.has(path) || this.heldPaths.has(path)) continue;
      stop();
      this.watches.delete(path);
      this.clearWake(path);
    }
  }

  isHeld(path: string, disk: string, confirmed: boolean): boolean {
    if (this.disposed || !isBasePath(path) || this.deps.isBound(path)) return false;
    this.watch(path);
    for (const pane of this.deps.writers.panes(path)) {
      if (pane.data !== null && toLf(pane.data) !== toLf(disk) && !sameBaseText(pane.data, disk)) {
        this.heldPaths.add(path);
        return true;
      }
      if (!confirmed && pane.data === null) {
        this.heldPaths.add(path);
        return true;
      }
    }
    if (confirmed) return false;
    if (this.deps.writers.fields(path).open.length > 0) {
      this.heldPaths.add(path);
      return true;
    }
    const input = this.deps.writers.lastInputAt(path);
    if (input !== null) {
      const age = this.now() - input;
      if (age >= 0 && age < COMMITTED_AFTER_MS) {
        this.heldPaths.add(path);
        this.scheduleWake(path, COMMITTED_AFTER_MS - age + WAKE_PAD_MS);
        return true;
      }
    }
    this.heldPaths.delete(path);
    return false;
  }

  beforePluginWrite(path: string, before: string): void {
    if (this.disposed || !isBasePath(path) || this.deps.isBound(path)) return;
    this.watch(path);
    const tracker = this.trackerFor(path);
    const now = this.now();
    if (readableBase(before)) {
      this.recordAgreement(path, tracker, before);
      if (tracker.history.empty) {
        tracker.history.add(before, now);
        tracker.onDisk = before;
        tracker.writeGen++;
      } else if (tracker.history.current !== before) {
        if (sameBaseText(tracker.history.current, before)) tracker.history.reformat(before);
        else tracker.history.add(before, now);
        tracker.onDisk = before;
        tracker.writeGen++;
      }
    }
    if (!tracker.history.empty) tracker.seen.look(tracker.onDisk, true);
  }

  afterPluginWrite(path: string, before: string, after: string): void {
    if (this.disposed || !isBasePath(path) || this.deps.isBound(path)) return;
    if (before === after || sameBaseText(before, after)) return;
    this.watch(path);
    const tracker = this.trackerFor(path);
    const now = this.now();
    if (tracker.history.empty && readableBase(before)) {
      this.recordAgreement(path, tracker, before);
      tracker.history.add(before, now);
      tracker.onDisk = before;
      tracker.writeGen++;
      tracker.seen.look(before, true);
    }
    if (!readableBase(after)) return;
    tracker.onDisk = after;
    tracker.writeGen++;
    tracker.seen.look(after, true);
    if (readableBase(before)) {
      tracker.seen.changedByOthers(before, after);
      tracker.history.changed(before, after, now);
    }
    tracker.history.add(after, now);
    tracker.lastWriteAt = now;
    this.ensureSample(path, tracker);
  }

  noteModifyWhileWriting(path: string): void {
    if (this.disposed || !isBasePath(path)) return;
    const tracker = this.trackers.get(path);
    if (tracker?.restoring) tracker.restoreModifies++;
  }

  sightModify(path: string, ownSha: string | undefined): Promise<ModifyOutcome> | null {
    if (this.disposed || !isBasePath(path)) return null;
    if (this.deps.isBound(path)) {
      this.dropTracker(path);
      return null;
    }
    const tracker = this.trackers.get(path);
    if (!tracker || tracker.history.empty) return null;
    const gen = tracker.writeGen;
    const disk = this.deps.read(path);
    void disk.then(
      (text) => {
        if (text !== null && readableBase(text) && !this.disposed && this.trackers.get(path) === tracker && tracker.writeGen === gen) {
          tracker.onDisk = text;
        }
      },
      () => undefined,
    );
    return new Promise<ModifyOutcome>((resolve) => {
      tracker.saves.push({
        ...tracker.seen.look(tracker.onDisk, false),
        at: this.now(),
        ownSha,
        disk,
        resolve,
      });
      this.drain(path, tracker);
    });
  }

  bound(path: string): void {
    this.dropTracker(path);
    this.clearWake(path);
    this.heldPaths.delete(path);
  }

  deleted(path: string): void {
    this.unwatch(path);
    this.dropTracker(path);
    this.clearWake(path);
    this.heldPaths.delete(path);
  }

  renamed(from: string, to: string): void {
    const wasHeld = this.heldPaths.delete(from);
    this.unwatch(from);
    this.dropTracker(from);
    this.clearWake(from);
    if (isBasePath(to)) {
      this.watch(to);
      if (wasHeld) this.heldPaths.add(to);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const stop of this.watches.values()) stop();
    this.watches.clear();
    for (const id of this.wakes.values()) this.clearTimer(id);
    this.wakes.clear();
    for (const tracker of this.trackers.values()) {
      if (tracker.sampler !== null) this.clearTimer(tracker.sampler);
      for (const save of tracker.saves.splice(0)) save.resolve("pass");
    }
    this.trackers.clear();
    this.heldPaths.clear();
  }

  private trackerFor(path: string): BaseTracker {
    const existing = this.trackers.get(path);
    if (existing) return existing;
    const history = new DiskHistory();
    const seen = new SeenWriters(path, this.deps.writers, this.now, {
      openedOn: (openedAt) => history.openedOn(openedAt),
      cameSince: (text, at) => history.cameSince(text, at),
    });
    const tracker: BaseTracker = {
      history,
      seen,
      agreements: [],
      onDisk: "",
      writeGen: 0,
      restoring: false,
      restoreModifies: 0,
      lastWriteAt: this.now(),
      sampler: null,
      saves: [],
      draining: null,
    };
    this.trackers.set(path, tracker);
    return tracker;
  }

  private recordAgreement(path: string, tracker: BaseTracker, text: string): void {
    const state = this.deps.readAgreement?.(path);
    if (!state) return;
    const prev = tracker.agreements[tracker.agreements.length - 1];
    if (
      prev &&
      prev.text === text &&
      prev.state.base === state.base &&
      prev.state.sent === state.sent &&
      prev.state.sentTo === state.sentTo &&
      prev.state.agreed === state.agreed &&
      prev.state.commit === state.commit
    ) {
      return;
    }
    tracker.agreements.push({ text, state });
    if (tracker.agreements.length > 8) tracker.agreements.shift();
  }

  private matchAgreement(tracker: BaseTracker, from: string): { text: string; state: BaseAgreement } | null {
    for (let at = tracker.agreements.length - 1; at >= 0; at--) {
      if (sameBaseText(tracker.agreements[at]!.text, from)) return tracker.agreements[at]!;
    }
    return null;
  }

  private dropTracker(path: string): void {
    const tracker = this.trackers.get(path);
    if (!tracker) return;
    if (tracker.sampler !== null) this.clearTimer(tracker.sampler);
    tracker.sampler = null;
    this.trackers.delete(path);
    for (const save of tracker.saves.splice(0)) save.resolve("pass");
  }

  private unwatch(path: string): void {
    const stop = this.watches.get(path);
    if (!stop) return;
    stop();
    this.watches.delete(path);
  }

  private scheduleWake(path: string, ms: number): void {
    this.clearWake(path);
    this.wakes.set(
      path,
      this.setTimer(() => {
        this.wakes.delete(path);
        this.onWriterSignal(path);
      }, ms),
    );
  }

  private clearWake(path: string): void {
    const id = this.wakes.get(path);
    if (id === undefined) return;
    this.clearTimer(id);
    this.wakes.delete(path);
  }

  private isBoxOrInputHeld(path: string): boolean {
    if (this.deps.writers.fields(path).open.length > 0) return true;
    const input = this.deps.writers.lastInputAt(path);
    if (input === null) return false;
    const age = this.now() - input;
    return age >= 0 && age < COMMITTED_AFTER_MS;
  }

  private isPaneDirty(path: string, disk: string): boolean {
    return this.deps.writers.panes(path).some((pane) => pane.data !== null && toLf(pane.data) !== toLf(disk) && !sameBaseText(pane.data, disk));
  }

  private onWriterSignal(path: string): void {
    if (this.disposed || this.deps.isBound(path)) return;
    const tracker = this.trackers.get(path);
    if (tracker && !tracker.history.empty) tracker.seen.look(tracker.onDisk, true);
    if (!this.heldPaths.has(path)) return;
    if (this.deps.writers.fields(path).open.length > 0) return;
    const input = this.deps.writers.lastInputAt(path);
    if (input !== null) {
      const age = this.now() - input;
      if (age >= 0 && age < COMMITTED_AFTER_MS) {
        this.scheduleWake(path, COMMITTED_AFTER_MS - age + WAKE_PAD_MS);
        return;
      }
    }
    this.clearWake(path);
    this.heldPaths.delete(path);
    this.deps.onFree(path);
  }

  private ensureSample(path: string, tracker: BaseTracker): void {
    if (tracker.sampler !== null || this.disposed || tracker.history.empty) return;
    tracker.sampler = this.setTimer(() => {
      tracker.sampler = null;
      if (this.disposed || this.trackers.get(path) !== tracker) return;
      if (this.deps.isBound(path)) {
        this.dropTracker(path);
        return;
      }
      tracker.seen.look(tracker.onDisk, true);
      const dirty = this.isPaneDirty(path, tracker.onDisk);
      const boxOpen = this.deps.writers.fields(path).open.length > 0;
      if (this.heldPaths.has(path) && !boxOpen && !dirty && !this.isBoxOrInputHeld(path)) {
        this.heldPaths.delete(path);
        this.deps.onFree(path);
      }
      const keepSampling = boxOpen || dirty || this.heldPaths.has(path) || this.now() - tracker.lastWriteAt < TRACK_IDLE_MS;
      if (keepSampling) this.ensureSample(path, tracker);
    }, SAMPLE_MS);
  }

  private drain(path: string, tracker: BaseTracker): void {
    if (tracker.draining !== null) return;
    tracker.draining = (async () => {
      try {
        while (tracker.saves.length > 0 && !this.disposed && this.trackers.get(path) === tracker) {
          const save = tracker.saves[0]!;
          const disk = await save.disk;
          if (this.disposed || this.trackers.get(path) !== tracker || this.deps.isBound(path)) {
            tracker.saves.shift();
            save.resolve("pass");
            continue;
          }
          while (tracker.saves.length > 1) {
            const nextDisk = await tracker.saves[1]!.disk;
            if (this.disposed || this.trackers.get(path) !== tracker || this.deps.isBound(path) || nextDisk !== disk) break;
            const duplicate = tracker.saves.splice(1, 1)[0]!;
            duplicate.resolve("own-echo");
          }
          if (this.disposed || this.trackers.get(path) !== tracker || this.deps.isBound(path)) {
            tracker.saves.shift();
            save.resolve("pass");
            continue;
          }
          const outcome = await this.takeIn(path, tracker, disk, save);
          tracker.saves.shift();
          save.resolve(outcome);
        }
      } finally {
        tracker.draining = null;
        if (tracker.saves.length > 0 && !this.disposed && this.trackers.get(path) === tracker) this.drain(path, tracker);
      }
    })();
  }

  private async takeIn(path: string, tracker: BaseTracker, disk: string | null, save: PendingSave): Promise<ModifyOutcome> {
    if (disk === null) return "pass";
    if (save.ownSha !== undefined && gitBlobShaOfText(disk, hashAlgorithmOfOid(save.ownSha)) === save.ownSha) return "own-echo";
    let curDisk = disk;
    let curSave: Sighted = save;
    let curAt = save.at;
    let restoredOutcome: ModifyOutcome | null = null;
    for (let attempt = 0; attempt < MAX_RESTORE_TRIES; attempt++) {
      const current = tracker.history.current;
      if (curDisk === current) return restoredOutcome ?? (attempt === 0 ? "own-echo" : "restored-unchanged");
      if (!readableBase(curDisk)) {
        tracker.lastWriteAt = this.now();
        this.ensureSample(path, tracker);
        return "pass";
      }
      if (!readableBase(current)) {
        tracker.history.add(curDisk, curAt);
        tracker.onDisk = curDisk;
        tracker.writeGen++;
        return restoredOutcome ?? "pass";
      }
      const same = sameBaseText(curDisk, current);
      const writer = tracker.seen.saved(curDisk, curSave);
      const rawFrom = writer.base ?? tracker.history.unobserved(curDisk, curAt, writer.boxes);
      const from = readableBase(rawFrom) ? rawFrom : tracker.history.unobserved(curDisk, curAt, writer.boxes);
      if (sameBaseText(from, current)) {
        writer.took(current, tracker.saves.slice(1));
        tracker.history.changed(current, curDisk, curAt, writer.observed, writer.observed === null);
        if (same) tracker.history.reformat(curDisk);
        else tracker.history.add(curDisk, curAt);
        tracker.onDisk = curDisk;
        tracker.writeGen++;
        return restoredOutcome ?? "pass";
      }
      let target: string;
      if (sameBaseText(from, curDisk)) {
        target = current;
      } else {
        const merged = mergeBase(from, curDisk, current, { prefer: "ours" });
        if (!merged.ok || merged.conflicts.length > 0) {
          writer.took(current, tracker.saves.slice(1));
          tracker.history.changed(current, curDisk, curAt, writer.observed, writer.observed === null);
          tracker.history.add(curDisk, curAt);
          tracker.onDisk = curDisk;
          tracker.writeGen++;
          const prior = this.matchAgreement(tracker, from);
          if (prior !== null) {
            this.deps.onConflict?.(path, prior.text, current, prior.state);
            return "conflict";
          }
          return restoredOutcome ?? "pass";
        }
        target = merged.source;
      }
      const next = withBomAndEol(toLf(target), current);
      if (sameBaseText(next, curDisk)) {
        writer.took(current, tracker.saves.slice(1));
        tracker.history.changed(current, curDisk, curAt, writer.observed, writer.observed === null);
        tracker.history.add(curDisk, curAt);
        tracker.onDisk = curDisk;
        tracker.writeGen++;
        return restoredOutcome ?? "pass";
      }
      tracker.writeGen++;
      tracker.restoring = true;
      tracker.restoreModifies = 0;
      let wrote = false;
      try {
        wrote = await this.deps.write(path, curDisk, next);
      } finally {
        tracker.restoring = false;
      }
      if (this.disposed || this.trackers.get(path) !== tracker || this.deps.isBound(path)) return restoredOutcome ?? "pass";
      if (wrote) {
        const now = this.now();
        writer.took(current, tracker.saves.slice(1));
        tracker.history.changed(current, curDisk, curAt, writer.observed, writer.observed === null);
        tracker.history.add(curDisk, curAt);
        tracker.onDisk = next;
        tracker.writeGen++;
        tracker.seen.look(next, true);
        tracker.seen.changedByOthers(curDisk, next);
        tracker.history.changed(curDisk, next, now);
        tracker.history.add(next, now);
        tracker.lastWriteAt = now;
        this.ensureSample(path, tracker);
        const stepOutcome: ModifyOutcome = sameBaseText(next, current) ? "restored-unchanged" : "restored-merged";
        restoredOutcome = restoredOutcome === "restored-merged" || stepOutcome === "restored-merged" ? "restored-merged" : "restored-unchanged";
        if (tracker.restoreModifies === 0) return restoredOutcome;
      }
      const latest = await this.deps.read(path);
      if (this.disposed || this.trackers.get(path) !== tracker || this.deps.isBound(path)) return restoredOutcome ?? "pass";
      if (latest === null || latest === (wrote ? next : curDisk)) return restoredOutcome ?? "pass";
      curDisk = latest;
      curAt = this.now();
      curSave = tracker.seen.look(tracker.onDisk, false);
    }
    return restoredOutcome ?? "pass";
  }
}
