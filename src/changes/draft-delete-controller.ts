import { uniqueNoteName } from "../mapping";
import { ACTION_MS, type NoticeHandle, showProgress } from "../notices";
import { RoomPool } from "../room/pool";
import { keptOpenChangedOnGithubWords, undoFailedWords, undoNewReviewWords, undoReopenedFailedWords, undoReopenedWords } from "../shared/review-flow";
import { gitBlobShaOfText } from "./blob-sha";
import type { CacheEntry } from "./cache";
import { closeOneDoomedDraft, closeOneRetiredDraft, type CloseDoomedResult, type ClosedReviewRef, type DraftCloseHooks, type LateRetiredClose } from "./draft-lifecycle";
import type { DoomedDraftRef } from "./draft-lifecycle-store";
import type { FlowDeps } from "./flow-deps";
import { draftEntry, type ChangeRow } from "./model";
import type { SentRecord } from "./sent-memory";
import { closedDraftReviewWords, closingDraftReviewWords, couldntRestoreDraftWords, DELETE_CLOSE_DELAY_MS, deletedDraftRenamedOnGithubWords, deletedGroupMemberWords, RESTORE_LABEL, restoringDraftWords, UNDO_LABEL } from "./words";

function mergeDoomedRef(prev: DoomedDraftRef | null, next: DoomedDraftRef | null): DoomedDraftRef | null {
  const prNumber = next?.prNumber != null && next.prNumber > 0 ? next.prNumber : (prev?.prNumber ?? null);
  const branch = next?.branch != null && next.branch !== "" ? next.branch : (prev?.branch ?? null);
  const sha = next?.sha != null && next.sha !== "" ? next.sha : (prev?.sha ?? null);
  const authorLogin = next?.authorLogin != null && next.authorLogin !== "" ? next.authorLogin : (prev?.authorLogin ?? null);
  return prNumber === null && branch === null && sha === null && authorLogin === null
    ? null
    : { prNumber, branch, sha, ...(authorLogin !== null ? { authorLogin } : {}) };
}

export interface UndoDeleteRecord {
  path: string;
  text: string | null;
  cacheEntry: CacheEntry | null;
  sentRecord: SentRecord | null;
  doomed: DoomedDraftRef | null;
  notice: NoticeHandle | null;
  cancelTimer: (() => void) | null;
  phase: "armed" | "closing" | "retry" | "closed" | "reopened";
  closedReview: ClosedReviewRef | null;
}

const failedWordsFor = (record: UndoDeleteRecord): ((name: string) => string) =>
  record.phase === "reopened" ? undoReopenedFailedWords : record.phase === "closed" ? undoFailedWords : couldntRestoreDraftWords;

export interface DraftDeleteHost {
  deps(): FlowDeps;
  stayOn(): boolean;
  isPausedOffline?(path: string): boolean;
  hooks(): DraftCloseHooks;
  snapshotText(path: string): string | null;
  sentRecord(path: string): SentRecord | null;
  restoreSentRecord(path: string, record: SentRecord): void;
  forgetMemory(path: string): void;
  resaveAfterUndo(row: ChangeRow): Promise<void>;
}

const OWN_DELETE_SUPPRESS_MS = 5_000;
const LATE_RENAME_WATCH_MS = 2 * 60_000;
const LATE_RENAME_LOOKS_MS: readonly number[] = [3_000, 6_000, 12_000, 24_000, 48_000];
const DELETE_RETRY_WAITS_MS: readonly number[] = [5_000, 15_000, 60_000, 120_000, 300_000];

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const id = window.setTimeout(fn, ms);
  return () => window.clearTimeout(id);
};

export class DraftDeleteController {
  private readonly closing = new Map<string, Promise<CloseDoomedResult>>();
  private readonly liveCloses = new Map<string, { promise: Promise<CloseDoomedResult>; cancelled: boolean }>();
  private readonly liveDeleteRetries = new Map<string, { attempt: number; cancel: (() => void) | null }>();
  private readonly abandoning = new Map<string, { expectPr: number | null; done: Promise<boolean> }>();
  private readonly pendingSupersededRetries = new Set<string>();
  private readonly undos = new Map<string, UndoDeleteRecord>();
  private readonly restoring = new Set<string>();
  private readonly keptWatch = new Map<string, { doomed: DoomedDraftRef; until: number; renamedOnly: boolean }>();
  private readonly lateLooks = new Map<string, () => void>();
  private readonly suppressedDeletes = new Map<string, { depth: number; until: number }>();
  private supersededRetryAttempt = 0;
  private cancelSupersededRetry: (() => void) | null = null;
  private retryingSuperseded = false;
  private closingRetired = false;

  constructor(private readonly host: DraftDeleteHost) {}

  private now(): number {
    return this.host.deps().now?.() ?? Date.now();
  }

  private isSuppressedDelete(path: string): boolean {
    const entry = this.suppressedDeletes.get(path);
    if (!entry) return false;
    if (entry.depth > 0) return true;
    if (entry.until > this.now()) return true;
    this.suppressedDeletes.delete(path);
    return false;
  }

  async suppressLocalDelete<T>(path: string, run: () => Promise<T>, trashed: (result: T) => boolean): Promise<T> {
    const entry = this.suppressedDeletes.get(path) ?? { depth: 0, until: 0 };
    entry.depth += 1;
    this.suppressedDeletes.set(path, entry);
    let succeeded = false;
    try {
      const result = await run();
      succeeded = trashed(result);
      return result;
    } finally {
      entry.depth = Math.max(0, entry.depth - 1);
      if (succeeded) {
        entry.until = Math.max(entry.until, this.now() + OWN_DELETE_SUPPRESS_MS);
      } else if (entry.depth === 0 && entry.until <= this.now()) {
        this.suppressedDeletes.delete(path);
      }
    }
  }

  isClosing(path: string): boolean {
    return this.closing.has(path) || this.liveCloses.has(path);
  }

  isRestoringUndo(path: string): boolean {
    return this.restoring.has(path);
  }

  inFlightAbandon(path: string): { expectPr: number | null; done: Promise<boolean> } | undefined {
    return this.abandoning.get(path);
  }

  inFlightClose(path: string): Promise<CloseDoomedResult> | undefined {
    return this.closing.get(path);
  }

  hasPendingSupersededRetries(): boolean {
    return this.pendingSupersededRetries.size > 0;
  }

  private clearLiveDeleteRetry(path: string): void {
    const entry = this.liveDeleteRetries.get(path);
    if (!entry) return;
    entry.cancel?.();
    this.liveDeleteRetries.delete(path);
  }

  private scheduleLiveDeleteRetry(path: string): void {
    if (!this.host.stayOn()) {
      this.clearLiveDeleteRetry(path);
      return;
    }
    const deps = this.host.deps();
    if (deps.model.doomedDraftFor(path)?.kind !== "live-delete") {
      this.clearLiveDeleteRetry(path);
      return;
    }
    const prev = this.liveDeleteRetries.get(path);
    prev?.cancel?.();
    const attempt = prev ? prev.attempt + 1 : 0;
    const baseWait = DELETE_RETRY_WAITS_MS[Math.min(attempt, DELETE_RETRY_WAITS_MS.length - 1)]!;
    const limitedUntil = deps.model.state().rateLimitedUntil ?? 0;
    const delayMs = Math.max(baseWait, limitedUntil - this.now());
    const schedule = deps.scheduleTimer ?? defaultSchedule;
    const entry: { attempt: number; cancel: (() => void) | null } = { attempt, cancel: null };
    entry.cancel = schedule(() => {
      if (this.liveDeleteRetries.get(path) !== entry) return;
      entry.cancel = null;
      if (!this.host.stayOn()) {
        this.clearLiveDeleteRetry(path);
        return;
      }
      const curDeps = this.host.deps();
      if (curDeps.model.doomedDraftFor(path)?.kind !== "live-delete") {
        this.clearLiveDeleteRetry(path);
        return;
      }
      if (this.isClosing(path)) return;
      void this.runLiveDeleteClose(path, curDeps);
    }, delayMs);
    this.liveDeleteRetries.set(path, entry);
  }

  private clearSupersededRetry(): void {
    this.cancelSupersededRetry?.();
    this.cancelSupersededRetry = null;
    this.supersededRetryAttempt = 0;
  }

  private scheduleSupersededRetry(): void {
    if (this.pendingSupersededRetries.size === 0) {
      this.clearSupersededRetry();
      return;
    }
    if (this.cancelSupersededRetry !== null) return;
    const deps = this.host.deps();
    const baseWait = DELETE_RETRY_WAITS_MS[Math.min(this.supersededRetryAttempt, DELETE_RETRY_WAITS_MS.length - 1)]!;
    const limitedUntil = deps.model.state().rateLimitedUntil ?? 0;
    const delayMs = Math.max(baseWait, limitedUntil - this.now());
    this.supersededRetryAttempt += 1;
    const schedule = deps.scheduleTimer ?? defaultSchedule;
    this.cancelSupersededRetry = schedule(() => {
      this.cancelSupersededRetry = null;
      if (this.pendingSupersededRetries.size === 0) {
        this.supersededRetryAttempt = 0;
        return;
      }
      void this.retrySuperseded();
    }, delayMs);
  }

  private wrappedHooks(): DraftCloseHooks {
    const base = this.host.hooks();
    return {
      clearUploaded: () => base.clearUploaded(),
      forgetMemory: (path) => base.forgetMemory(path),
      onAbandonStart: (path, expectPr, done) => {
        const record = { expectPr, done };
        this.abandoning.set(path, record);
        base.onAbandonStart?.(path, expectPr, done);
        void done.finally(() => {
          if (this.abandoning.get(path) === record) this.abandoning.delete(path);
        });
      },
    };
  }

  noteLocalDelete(path: string, snapshot?: string): void {
    if (this.isSuppressedDelete(path)) return;
    const deps = this.host.deps();
    const existingUndo = this.undos.get(path);
    if (existingUndo && existingUndo.phase !== "closed") {
      if (snapshot !== undefined && existingUndo.text === null) existingUndo.text = snapshot;
      return;
    }
    const cacheEntry = deps.model.cacheEntry(path);
    const sentRecord = this.host.sentRecord(path);
    const text = snapshot ?? this.host.snapshotText(path) ?? sentRecord?.text ?? deps.liveText?.(path) ?? null;
    this.host.forgetMemory(path);
    if (!this.host.stayOn() || this.host.isPausedOffline?.(path) === true) {
      const offline = deps.model.noteOfflineOrStayOffDelete(path);
      if (offline.group !== null) this.notifyGroupDelete(path, text, cacheEntry, sentRecord, offline.group, deps);
      return;
    }
    const delayMs = deps.deleteCloseDelayMs ?? DELETE_CLOSE_DELAY_MS;
    const doomed = deps.model.noteLiveLocalDelete(path, delayMs > 0);
    if (!doomed.queued) {
      if (doomed.group !== null) this.notifyGroupDelete(path, text, cacheEntry, sentRecord, doomed.group, deps);
      return;
    }

    const record: UndoDeleteRecord = {
      path,
      text,
      cacheEntry: cacheEntry ? { ...cacheEntry } : null,
      sentRecord: sentRecord ? { ...sentRecord } : null,
      doomed: doomed.doomed,
      notice: null,
      cancelTimer: null,
      phase: delayMs > 0 ? "armed" : "closing",
      closedReview: null,
    };
    this.undos.set(path, record);

    const name = uniqueNoteName(path);
    if (deps.notifyDeleteWithUndo) {
      record.notice = deps.notifyDeleteWithUndo(closingDraftReviewWords(name), UNDO_LABEL, () => void this.undo(path));
    }

    if (delayMs > 0) {
      const schedule = deps.scheduleTimer ?? defaultSchedule;
      record.cancelTimer = schedule(() => {
        record.cancelTimer = null;
        if (this.undos.get(path) !== record || record.phase !== "armed") return;
        if (!this.host.stayOn()) {
          deps.model.cancelLiveDelete(path);
          record.notice?.hide();
          record.notice = null;
          this.undos.delete(path);
          return;
        }
        deps.model.disarmLiveDelete(path);
        void this.runLiveDeleteClose(path, deps);
      }, delayMs);
    } else {
      void this.runLiveDeleteClose(path, deps);
    }
  }

  cancelUndo(path: string): void {
    this.clearLiveDeleteRetry(path);
    const flight = this.liveCloses.get(path);
    if (flight) flight.cancelled = true;
    const record = this.undos.get(path);
    if (!record) return;
    record.cancelTimer?.();
    record.cancelTimer = null;
    record.notice?.hide();
    record.notice = null;
    this.undos.delete(path);
  }

  recordArmedSave(path: string, sent: string, sentTo: string | null): void {
    const record = this.undos.get(path);
    if (!record || record.phase !== "armed") return;
    record.cacheEntry = record.cacheEntry
      ? { ...record.cacheEntry, sent, agreed: sent, ...(sentTo !== null ? { sentTo } : {}) }
      : { mtime: 0, size: 0, sha: sent, at: 0, base: null, sent, agreed: sent, ...(sentTo !== null ? { sentTo } : {}) };
  }

  onLocalCreate(path: string, fromRename = false): boolean {
    this.suppressedDeletes.delete(path);
    if (this.restoring.has(path)) return false;
    const record = this.undos.get(path);
    const deps = this.host.deps();
    if (!fromRename && record && record.phase === "armed") {
      this.clearLiveDeleteRetry(path);
      const flight = this.liveCloses.get(path);
      if (flight) flight.cancelled = true;
      record.cancelTimer?.();
      record.cancelTimer = null;
      record.notice?.hide();
      record.notice = null;
      this.undos.delete(path);
      deps.model.cancelLiveDelete(path);
      if (record.cacheEntry) deps.model.restoreCacheEntry(path, { ...record.cacheEntry, mtime: 0, at: 0 });
      if (record.sentRecord) this.host.restoreSentRecord(path, record.sentRecord);
      return true;
    }
    if (record) {
      record.cancelTimer?.();
      record.cancelTimer = null;
      record.notice?.hide();
      record.notice = null;
      this.undos.delete(path);
    }
    const info = deps.model.doomedDraftFor(path);
    if (info?.kind === "live-delete" && this.host.stayOn()) {
      deps.model.disarmLiveDelete(path);
      void this.closeDoomed(path, deps, { allowArmed: true, refreshOnClose: true }).then(
        (res) => {
          if (res.outcome === "retry") this.scheduleLiveDeleteRetry(path);
          else this.clearLiveDeleteRetry(path);
        },
        () => this.scheduleLiveDeleteRetry(path),
      );
    }
    return false;
  }

  private renamedTargetIn(paths: NonNullable<ReturnType<FlowDeps["model"]["flightAnswer"]>>["paths"], skip: string, docPath: string, doomed: DoomedDraftRef | null, toVault: (repoPath: string) => string, renamedOnly = false): string | null {
    const knownPr = doomed?.prNumber ?? null;
    const knownBranch = doomed?.branch ?? null;
    const ofReview = (one: NonNullable<typeof paths[string]>[number]): boolean =>
      one.isReviewBranch && one.changedStatus !== "removed" && ((knownPr !== null && one.prNumber === knownPr) || (knownBranch !== null && one.branch === knownBranch));
    if (renamedOnly && (paths[docPath] ?? []).some(ofReview)) return null;
    for (const [repoPath, entries] of Object.entries(paths)) {
      if (repoPath === skip) continue;
      const matched = entries.some((one) => {
        if (!one.isReviewBranch || one.changedStatus === "removed") return false;
        if (knownPr !== null && one.prNumber === knownPr) return true;
        if (knownBranch !== null && one.branch === knownBranch) return true;
        return (
          one.renamedFrom === docPath &&
          (knownPr === null || one.prNumber === undefined || one.prNumber === knownPr) &&
          (knownBranch === null || one.branch === knownBranch)
        );
      });
      if (matched) return toVault(repoPath);
    }
    return null;
  }

  private async findRenamedDraftTarget(path: string, doomed: DoomedDraftRef | null, deps: FlowDeps, renamedOnly = false): Promise<string | null> {
    const doc = deps.documentFor(path);
    if (!doc) return null;
    const groups = await deps.review.groups(doc.repo).catch(() => null);
    const paths = groups && groups.kind !== "unknown" && groups.kind !== "rate_limited" ? groups.paths : deps.model.flightAnswer()?.paths;
    if (paths) {
      const found = this.renamedTargetIn(paths, doc.path, doc.path, doomed, (repoPath) => deps.model.vaultPathFor(repoPath), renamedOnly);
      if (found !== null) return found;
    }
    const moved = deps.renamedTo ? await deps.renamedTo(doc).catch(() => null) : null;
    if (moved && moved !== "unknown" && moved.path !== doc.path) {
      return deps.model.vaultPathFor(moved.path);
    }
    return null;
  }

  watchForLateRename(path: string, doomed: DoomedDraftRef | null, deps: FlowDeps, renamedOnly = false): void {
    if (doomed === null || (doomed.prNumber === null && doomed.branch === null) || deps.vault.exists(path)) return;
    this.keptWatch.set(path, { doomed, until: this.now() + LATE_RENAME_WATCH_MS, renamedOnly });
    this.lookForLateRename(path, deps);
  }

  private lookForLateRename(path: string, deps: FlowDeps, attempt = 0): void {
    const wait = LATE_RENAME_LOOKS_MS[attempt];
    if (wait === undefined) return;
    const schedule = deps.scheduleTimer ?? defaultSchedule;
    this.lateLooks.get(path)?.();
    this.lateLooks.set(path, schedule(() => {
      this.lateLooks.delete(path);
      const watch = this.keptWatch.get(path);
      if (!watch || this.now() >= watch.until || deps.vault.exists(path)) return;
      void this.findRenamedDraftTarget(path, watch.doomed, deps, watch.renamedOnly).then((target) => {
        if (this.keptWatch.get(path) !== watch) return;
        if (target === null) {
          this.lookForLateRename(path, deps, attempt + 1);
          return;
        }
        this.keptWatch.delete(path);
        deps.dialogs.toast(deletedDraftRenamedOnGithubWords(uniqueNoteName(path), uniqueNoteName(target)));
      });
    }, wait));
  }

  checkLateRenames(): void {
    if (this.keptWatch.size === 0) return;
    const deps = this.host.deps();
    const paths = deps.model.flightAnswer()?.paths;
    for (const [path, watch] of [...this.keptWatch]) {
      if (this.now() >= watch.until || deps.vault.exists(path)) {
        this.keptWatch.delete(path);
        continue;
      }
      const doc = deps.documentFor(path);
      if (!doc || !paths) continue;
      const target = this.renamedTargetIn(paths, path, doc.path, watch.doomed, (vaultPath) => vaultPath, watch.renamedOnly);
      if (target === null) continue;
      this.keptWatch.delete(path);
      this.lateLooks.get(path)?.();
      this.lateLooks.delete(path);
      deps.dialogs.toast(deletedDraftRenamedOnGithubWords(uniqueNoteName(path), uniqueNoteName(target)));
    }
  }

  private runLiveDeleteClose(path: string, deps: FlowDeps): Promise<CloseDoomedResult> {
    const existing = this.liveCloses.get(path);
    if (existing) return existing.promise;
    const retry = this.liveDeleteRetries.get(path);
    if (retry?.cancel) {
      retry.cancel();
      retry.cancel = null;
    }
    const flight: { promise: Promise<CloseDoomedResult>; cancelled: boolean } = {
      cancelled: false,
      promise: Promise.resolve({ outcome: "done", closed: false }),
    };
    const run = this.executeLiveDeleteClose(path, deps, flight).finally(() => {
      if (this.liveCloses.get(path) === flight) this.liveCloses.delete(path);
    });
    flight.promise = run;
    this.liveCloses.set(path, flight);
    return run;
  }

  private async executeLiveDeleteClose(
    path: string,
    deps: FlowDeps,
    flight: { cancelled: boolean },
  ): Promise<CloseDoomedResult> {
    const record = this.undos.get(path);
    const isCancelled = (): boolean => flight.cancelled;
    if (record) {
      record.phase = "closing";
      const modelDoomed = deps.model.doomedDraftFor(path)?.doomed ?? null;
      if (modelDoomed) record.doomed = mergeDoomedRef(record.doomed, modelDoomed);
      if (record.text === null) {
        const prefetched = await this.resolveRestoreText(path, record, deps);
        if (prefetched !== null) record.text = prefetched;
        if (isCancelled()) return { outcome: "retry", closed: false };
      }
    }
    const renamedTarget = await this.findRenamedDraftTarget(path, record?.doomed ?? deps.model.doomedDraftFor(path)?.doomed ?? null, deps);
    if (isCancelled()) return { outcome: "retry", closed: false };
    if (renamedTarget !== null) {
      this.clearLiveDeleteRetry(path);
      deps.model.cancelLiveDelete(path);
      if (record && this.undos.get(path) === record) {
        record.cancelTimer?.();
        record.cancelTimer = null;
        record.notice?.hide();
        record.notice = null;
        this.undos.delete(path);
      }
      deps.dialogs.toast(deletedDraftRenamedOnGithubWords(uniqueNoteName(path), uniqueNoteName(renamedTarget)));
      return { outcome: "done", closed: false };
    }
    const linkedSources = [...deps.model.draftRenameSources(path)];
    const result = await this.closeDoomed(path, deps, {
      allowArmed: true,
      refreshOnClose: true,
      onDoomed: (discovered) => {
        if (record) record.doomed = mergeDoomedRef(record.doomed, discovered);
      },
    });
    if (flight.cancelled) return result;
    if (result.outcome === "done") {
      this.clearLiveDeleteRetry(path);
    }
    if (result.outcome === "done" && result.keptOpen !== undefined) {
      if (record && this.undos.get(path) === record) {
        record.cancelTimer?.();
        record.cancelTimer = null;
        record.notice?.hide();
        record.notice = null;
        this.undos.delete(path);
      }
      const name = uniqueNoteName(path);
      const target = result.keptOpen.renamedTo;
      deps.dialogs.toast(target !== null ? deletedDraftRenamedOnGithubWords(name, uniqueNoteName(target)) : keptOpenChangedOnGithubWords(name));
      if (target === null) this.watchForLateRename(path, record?.doomed ?? null, deps, true);
      return result;
    }
    let closedLinked = false;
    if (result.outcome === "done" && !deps.vault.exists(path)) {
      for (const oldPath of linkedSources) {
        if (deps.model.doomedDraftFor(oldPath)?.kind !== "superseded") continue;
        const linked = await this.closeDoomed(oldPath, deps, { allowArmed: true });
        if (linked.closed) closedLinked = true;
      }
    }
    if (result.outcome === "retry") {
      if (this.undos.get(path) === record && record) {
        const latestDoomed = deps.model.doomedDraftFor(path)?.doomed ?? null;
        if (latestDoomed) record.doomed = mergeDoomedRef(record.doomed, latestDoomed);
        record.phase = "retry";
      }
      this.scheduleLiveDeleteRetry(path);
      return result;
    }
    if (this.undos.get(path) === record && record) {
      const latestDoomed = deps.model.doomedDraftFor(path)?.doomed ?? null;
      if (latestDoomed) record.doomed = mergeDoomedRef(record.doomed, latestDoomed);
      if (result.closed || closedLinked) {
        record.phase = "closed";
        record.closedReview = result.closedReview ?? null;
        const closedWords = closedDraftReviewWords(uniqueNoteName(path));
        if (record.notice?.reset) {
          record.notice.reset(closedWords);
        } else if (record.notice && record.notice.shown()) {
          record.notice(closedWords);
        } else if (deps.notifyDeleteWithUndo) {
          record.notice?.hide();
          record.notice = deps.notifyDeleteWithUndo(closedWords, UNDO_LABEL, () => void this.undo(path));
        }
        const schedule = deps.scheduleTimer ?? defaultSchedule;
        record.cancelTimer?.();
        record.cancelTimer = schedule(() => {
          record.cancelTimer = null;
          if (this.undos.get(path) === record && record.phase === "closed") {
            this.undos.delete(path);
          }
        }, ACTION_MS);
      } else {
        record.notice?.hide();
        record.notice = null;
        this.undos.delete(path);
        this.watchForLateRename(path, record.doomed, deps);
      }
    }
    return result;
  }

  private async resolveRestoreText(path: string, record: UndoDeleteRecord, deps: FlowDeps): Promise<string | null> {
    if (record.text !== null) return record.text;
    const doc = deps.documentFor(path);
    if (!doc) return null;
    const sha = record.doomed?.sha ?? record.cacheEntry?.sent ?? record.cacheEntry?.sha ?? null;
    if (sha !== null) {
      const fromBlob = await deps.gitBlob(doc, sha).catch(() => null);
      if (fromBlob !== null) return fromBlob;
    }
    let branch = record.doomed?.branch ?? null;
    if (branch === null) {
      const status = await deps.review.status(doc).catch(() => null);
      if (status?.reviewBranch) {
        branch = status.reviewBranch;
        record.doomed = mergeDoomedRef(record.doomed, {
          prNumber: status.pr && status.pr.number > 0 ? status.pr.number : null,
          branch: status.reviewBranch,
          sha: null,
        });
      }
    }
    if (branch !== null) {
      const fromBranch = await deps.branchFile(doc, branch).catch(() => ({ kind: "unreadable" as const }));
      if (fromBranch.kind === "file") return fromBranch.text;
    }
    return null;
  }

  private async restoreWithoutResave(path: string, record: UndoDeleteRecord, deps: FlowDeps): Promise<boolean> {
    const name = uniqueNoteName(path);
    const text = await this.resolveRestoreText(path, record, deps);
    if (text === null) {
      deps.model.cancelLiveDelete(path);
      deps.dialogs.toast(failedWordsFor(record)(name));
      return false;
    }
    const holds = !this.restoring.has(path);
    if (holds) this.restoring.add(path);
    let made: "created" | "exists" | "failed";
    try {
      made = await deps.vault.create(path, text);
      if (made === "created") {
        deps.model.cancelLiveDelete(path);
        if (record.cacheEntry) deps.model.restoreCacheEntry(path, record.cacheEntry);
        if (record.sentRecord) this.host.restoreSentRecord(path, record.sentRecord);
        deps.model.noteRestoredFromUndo(path);
      }
    } catch {
      deps.model.cancelLiveDelete(path);
      deps.dialogs.toast(failedWordsFor(record)(name));
      return false;
    } finally {
      if (holds) this.restoring.delete(path);
    }
    if (made === "exists") return false;
    if (made !== "created") {
      deps.model.cancelLiveDelete(path);
      deps.dialogs.toast(failedWordsFor(record)(name));
      return false;
    }
    await deps.model.refresh({ fresh: true });
    if (record.cacheEntry?.sent !== undefined) {
      deps.model.learnSent(path, record.cacheEntry.sent, (record.cacheEntry.sentTo as never) ?? null, {
        ...(record.cacheEntry.agreed !== undefined ? { agreed: record.cacheEntry.agreed } : {}),
        ...(record.cacheEntry.sentCommit !== undefined ? { commit: record.cacheEntry.sentCommit } : {}),
      });
    }
    deps.openNote?.(path);
    return true;
  }

  private notifyGroupDelete(
    path: string,
    text: string | null,
    cacheEntry: CacheEntry | null | undefined,
    sentRecord: SentRecord | null,
    group: { prNumber: number | null; name: string; branch: string | null },
    deps: FlowDeps,
  ): void {
    if (!deps.notifyDeleteWithUndo) return;
    const name = uniqueNoteName(path);
    const savedCache = cacheEntry ? { ...cacheEntry } : null;
    const savedSent = sentRecord ? { ...sentRecord } : null;
    let notice: NoticeHandle | null = null;
    notice = deps.notifyDeleteWithUndo(deletedGroupMemberWords(name, group.name), RESTORE_LABEL, () => {
      notice?.hide();
      void this.restoreGroupMember(path, text, savedCache, savedSent, group.branch, deps);
    });
  }

  private async restoreGroupMember(
    path: string,
    text: string | null,
    cacheEntry: CacheEntry | null,
    sentRecord: SentRecord | null,
    groupBranch: string | null,
    deps: FlowDeps,
  ): Promise<boolean> {
    if (deps.vault.exists(path)) return false;
    const name = uniqueNoteName(path);
    let resolved = text ?? this.host.snapshotText(path) ?? sentRecord?.text ?? null;
    if (resolved === null && groupBranch !== null) {
      const doc = deps.documentFor(path);
      if (doc) {
        const read = await deps.branchFile(doc, groupBranch).catch(() => null);
        if (read?.kind === "file") resolved = read.text;
      }
    }
    if (resolved === null) {
      deps.dialogs.toast(couldntRestoreDraftWords(name));
      return false;
    }
    this.restoring.add(path);
    let made: "created" | "exists" | "failed";
    try {
      made = await deps.vault.create(path, resolved);
      if (made === "created") {
        if (cacheEntry) deps.model.restoreCacheEntry(path, cacheEntry);
        if (sentRecord) this.host.restoreSentRecord(path, sentRecord);
        deps.model.noteRestoredFromUndo(path);
      }
    } catch {
      deps.dialogs.toast(couldntRestoreDraftWords(name));
      return false;
    } finally {
      this.restoring.delete(path);
    }
    if (made !== "created") {
      if (made === "failed") deps.dialogs.toast(couldntRestoreDraftWords(name));
      return false;
    }
    const restoreDoc = deps.documentFor(path);
    if (restoreDoc) (deps.keepRoom ?? ((one) => RoomPool.keepFor(one)))(restoreDoc);
    await deps.model.refresh({ fresh: true });
    deps.openNote?.(path);
    return true;
  }

  async undo(path: string): Promise<boolean> {
    const record = this.undos.get(path);
    if (!record) return false;
    const deps = this.host.deps();
    const name = uniqueNoteName(path);
    this.clearLiveDeleteRetry(path);
    record.cancelTimer?.();
    record.cancelTimer = null;
    record.notice?.hide();
    record.notice = null;
    this.undos.delete(path);

    if (record.phase === "armed" || record.phase === "retry") {
      try {
        return await this.restoreWithoutResave(path, record, deps);
      } catch {
        deps.dialogs.toast(failedWordsFor(record)(name));
        return false;
      }
    }

    const label = restoringDraftWords(name);
    const progress = (deps.showProgress ?? showProgress)(label);
    const op = deps.model.operations.tryStart({
      kind: "bring-in",
      scope: "note",
      entities: [path],
      label,
      source: "user",
      phase: "executing",
    });
    try {
      if (record.phase === "closing") {
        const flight = this.liveCloses.get(path);
        if (flight) flight.cancelled = true;
        const inFlight = flight?.promise ?? this.closing.get(path);
        const outcome = inFlight
          ? await inFlight.catch((): CloseDoomedResult => ({ outcome: "retry", closed: false }))
          : ({ outcome: "retry", closed: false } as const);
        if ((outcome.outcome === "retry" || outcome.keptOpen !== undefined) && !outcome.closed) {
          return await this.restoreWithoutResave(path, record, deps);
        }
        if (outcome.closedReview) record.closedReview = outcome.closedReview;
        if (outcome.closed) record.phase = "closed";
      }

      return await this.undoAfterClose(path, record, deps);
    } catch {
      deps.dialogs.toast(failedWordsFor(record)(name));
      return false;
    } finally {
      progress.hide();
      op?.finish();
    }
  }

  private async undoAfterClose(path: string, record: UndoDeleteRecord, deps: FlowDeps): Promise<boolean> {
    const name = uniqueNoteName(path);
    const text = await this.resolveRestoreText(path, record, deps);
    if (text === null) {
      deps.dialogs.toast(failedWordsFor(record)(name));
      return false;
    }
    record.text = text;
    if (deps.vault.exists(path)) return false;
    const closed = record.closedReview;
    const doc = deps.documentFor(path);
    if (closed && doc) {
      this.restoring.add(path);
      try {
        const answer = await deps.review.reopen(doc, closed);
        if (answer.ok) {
          record.phase = "reopened";
          (deps.keepRoom ?? ((one) => RoomPool.keepFor(one)))(doc);
          deps.model.noteReopened(path, closed.prNumber);
          const restored = await this.restoreWithoutResave(path, record, deps);
          if (restored) deps.dialogs.toast(undoReopenedWords(name));
          return restored;
        }
      } finally {
        this.restoring.delete(path);
      }
    }
    return this.restoreInNewReview(path, record, text, deps);
  }

  private async restoreInNewReview(path: string, record: UndoDeleteRecord, text: string, deps: FlowDeps): Promise<boolean> {
    const name = uniqueNoteName(path);
    this.restoring.add(path);
    let made: "created" | "exists" | "failed";
    try {
      made = await deps.vault.create(path, text);
      if (made === "created") {
        deps.model.finishDoomedDraft(path);
        deps.model.noteRestoredFromUndo(path);
      }
    } finally {
      this.restoring.delete(path);
    }
    if (made === "exists") return false;
    if (made !== "created") {
      deps.dialogs.toast(failedWordsFor(record)(name));
      return false;
    }
    await deps.model.refresh({ fresh: true });
    let row = deps.model.row(path);
    if (!row) {
      const doc = deps.documentFor(path);
      if (doc) {
        const change = {
          kind: "new" as const,
          path,
          sha: gitBlobShaOfText(text, deps.model.hashAlgorithm?.() ?? "sha1"),
          repoSha: null,
          mainMoved: false,
          base: null,
          baseUnknown: false,
        };
        row = { change, doc, review: null, entry: null, unit: draftEntry(change) };
      }
    }
    if (row) await this.host.resaveAfterUndo(row);
    const savedTo = /^pr:(\d+)$/.exec(deps.model.sentTo(path) ?? "")?.[1];
    if (record.closedReview) deps.model.noteReopened(path, record.closedReview.prNumber);
    if (savedTo !== undefined) deps.model.noteReopened(path, Number(savedTo));
    const restoreDoc = deps.documentFor(path);
    if (restoreDoc) (deps.keepRoom ?? ((one) => RoomPool.keepFor(one)))(restoreDoc);
    if (savedTo !== undefined && Number(savedTo) !== record.closedReview?.prNumber) deps.dialogs.toast(undoNewReviewWords(name));
    deps.openNote?.(path);
    return true;
  }

  closeDoomed(
    path: string,
    deps: FlowDeps = this.host.deps(),
    options: { allowArmed?: boolean; refreshOnClose?: boolean; onDoomed?: (doomed: DoomedDraftRef) => void } = {},
  ): Promise<CloseDoomedResult> {
    const existing = this.closing.get(path);
    if (existing) return existing;
    const run = closeOneDoomedDraft(path, deps, this.wrappedHooks(), options)
      .then((result) => {
        if (this.closing.get(path) === run) this.closing.delete(path);
        if (options.refreshOnClose === true && result.outcome === "done" && deps.vault.exists(path)) void deps.model.refresh({ fresh: true });
        return result;
      })
      .catch((err) => {
        if (this.closing.get(path) === run) this.closing.delete(path);
        throw err;
      });
    this.closing.set(path, run);
    return run;
  }

  async closeSupersededFor(newPath: string, deps: FlowDeps = this.host.deps()): Promise<void> {
    const sources = [...deps.model.draftRenameSources(newPath)];
    if (sources.length === 0) {
      this.pendingSupersededRetries.delete(newPath);
      if (this.pendingSupersededRetries.size === 0) this.clearSupersededRetry();
      return;
    }
    let needsRetry = false;
    for (const oldPath of sources) {
      if (oldPath === newPath || deps.model.hasRepoFile(oldPath)) {
        deps.model.forgetDraftRenameSource(newPath, oldPath);
        continue;
      }
      const result = await this.closeDoomed(oldPath, deps, { allowArmed: true });
      if (result.outcome === "retry") needsRetry = true;
    }
    if (needsRetry) {
      this.pendingSupersededRetries.add(newPath);
      this.scheduleSupersededRetry();
    } else {
      this.pendingSupersededRetries.delete(newPath);
      if (this.pendingSupersededRetries.size === 0) this.clearSupersededRetry();
    }
  }

  async retrySuperseded(): Promise<void> {
    if (this.retryingSuperseded || this.pendingSupersededRetries.size === 0) return;
    this.retryingSuperseded = true;
    try {
      for (const newPath of [...this.pendingSupersededRetries]) {
        await this.closeSupersededFor(newPath, this.host.deps());
      }
    } finally {
      this.retryingSuperseded = false;
      if (this.pendingSupersededRetries.size > 0) this.scheduleSupersededRetry();
    }
  }

  async closeLateRetired(entries: readonly LateRetiredClose[]): Promise<void> {
    if (this.closingRetired || entries.length === 0) return;
    this.closingRetired = true;
    try {
      for (const { path: oldPath, known } of entries) {
        await closeOneRetiredDraft(oldPath, this.host.deps(), this.wrappedHooks(), known);
      }
    } finally {
      this.closingRetired = false;
    }
  }

  async closeReadyLiveDeletes(): Promise<void> {
    if (!this.host.stayOn()) return;
    const deps = this.host.deps();
    const ready = [...deps.model.readyLiveDeletes()].filter((path) => !this.isClosing(path));
    for (const path of ready) {
      if (!this.host.stayOn() || this.isClosing(path)) continue;
      await this.runLiveDeleteClose(path, deps);
    }
  }

  dispose(): void {
    for (const flight of this.liveCloses.values()) {
      flight.cancelled = true;
    }
    this.liveCloses.clear();
    for (const entry of this.liveDeleteRetries.values()) {
      entry.cancel?.();
    }
    this.liveDeleteRetries.clear();
    this.clearSupersededRetry();
    this.pendingSupersededRetries.clear();
    for (const record of this.undos.values()) {
      record.cancelTimer?.();
      record.notice?.hide();
    }
    this.undos.clear();
    for (const cancel of this.lateLooks.values()) cancel();
    this.lateLooks.clear();
    this.keptWatch.clear();
    this.suppressedDeletes.clear();
  }
}
