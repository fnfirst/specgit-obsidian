import { agreedOf, RETIRED_DRAFT_TTL_MS, type CacheEntry } from "../changes/cache";
import { notifyLookedInboundRename } from "../changes/draft-lifecycle";
import type { Looked } from "../changes/model";
import { CasePathIndex, type DocumentRef, lookedNoticeName, lookedRenamedNames } from "../mapping";
import type { Activity } from "./activity";
import { type Case, draftCase, type Draft, draftKey, type Ended, type FileFacts, follows, isClean, type LeftAlone, type StayDrafts } from "./draft-state";
import type { BranchFile, MainFile } from "../auth/git-copy";
import { DraftDeletes } from "./draft-deletes";
import { runConcurrent } from "./draft-batch";
import { acceptReadDraft, canHoldCreateCollision, draftFailureTag, failCreateOrWait, hasBatchedDrafts, pruneFailedCreates, readBatchedDraftTexts, scanDraftHydration } from "./draft-create-fails";
import { takeBackClosedElsewhere, tellClosedElsewhere } from "./closed-elsewhere";
import { applyAwaitingRecords, type AwaitingRecord, checkDraftEnded, collectBranchPaths, draftLeftAlone, handleRemovedOnBranchCheck, isOpenOnGitHub, isRebasedDraftToMain, notifyChoiceWithDedupe, pruneDraftPassMaps, pruneStaleDraftKeys, resolvePausedRenameConflict, runDraftCreate, runDraftEnd, runDraftMergeOrClassify, runDraftTake, runSettleDraftNow, seenDraftEntry, type SeenDraftEntry, syncDraftAttachments, trySettleRebasedDraft } from "./draft-hydrate";
import { TeammateOffers } from "./draft-offers";
import { DraftStarts } from "./draft-start";
import { captureRetiredInboundSource, sentReview, DraftRenames, isFreshDraftAtRetired, isRenameSourceOfOtherDraft, RENAME_HOLD_MS, type RetiredInboundSource } from "./draft-renames";
import type { End } from "./ends";
import { caseCollisionNotice, StayHolds, vaultCaseIndex } from "./holds";
import { FIRST_WAIT_MS, MAX_WAIT_MS, NOTE_PHASE_POLICY, prefetchBranchDrafts, READS_PER_PASS } from "./inbound";
import { MovedReviews } from "./moved-reviews";
import type { StayNoticeDedupe } from "./notice-dedupe";
import { admitDraftReads, backfillAgreed, collectDraftEnds, computeBusyBeforeDraftRun, endedMemoOf, excludeRenameLooked, fallbackHeardDraft, fileFactsOf, finalizeDraftBusy, isFreshLocalUntitled, isSkippableDraftMerge, matchesDraftBlobOnDisk, prioritizeDraftPaths, readDraftMergeBase, resolveDraftMergeBase, RETRY_WAITS_MS, retryWaitFor, snapshotDraftBusy, stepBackoff, writeDraftText, yieldQuiet } from "./outbound-pass";
import { CHOOSE_MATCHED, CHOOSE_UNREADABLE } from "./settle-choice";
import type { StayState } from "./state";
import type { Agreement, StayPorts } from "./types";
import { BackoffWaits, WakeClock } from "./wait";
import { CHOICE_WORDS, changedInBothWords, DRAFT_SAID } from "./words";

export const TEXTS_PER_PASS = 150;
export const DRAFTS_PER_PASS = 150;
export const RECENT_MS = 5_000;
export const ENDED_AFTER_MS = 60_000;
export const UNLEVEL_ENDED_WAITS_MS = [10_000, 20_000, 40_000, 80_000, 120_000] as const;
export const UNSAVED_WAITS_MS = [5_000, 10_000, 20_000, 40_000] as const;
export const TRANSIT_MS = 2_000;

export { RENAME_HOLD_MS };

export interface DraftContext {
  ports: StayPorts;
  state: StayState;
  activity: Activity;
  holds?: StayHolds;
  notices?: StayNoticeDedupe;
  isLiveDeleted?(path: string): boolean;
  shouldYieldDrafts?(): boolean;
  isRemoteRoom?(path: string, sha: string): boolean;
  isRemoteRoomBlob?(path: string, diskSha: string, draftBlob: string): boolean;
  noteOwnBlob?(path: string, sha: string): void;
  clearOwnBlobs?(path: string): void;
  renameOwnBlobs?(from: string, to: string): void;
  hasRebasedSent?(path: string, entry: Pick<CacheEntry, "sha" | "sent" | "base">): boolean;
  isOwnEmptyDiff?(path: string, entry: Pick<CacheEntry, "sha" | "sent" | "base">): boolean;
  consumeRebasedSent?(path: string, sha: string): boolean;
  clearRebasedSent?(path: string, keepTarget?: string): void;
  hasConflict?(path: string, looked: Looked): boolean;
  onResolved?(path: string): void;
  isFollowedEditLetGo?(path: string): boolean;
  sentSinceLook?: () => Iterable<string>;
  quietWaitMs?: () => number;
  current(): boolean;
}

export interface DraftPass {
  changed: number;
  rescan: boolean;
  more: boolean;
  wake: number | null;
  heldFrom: ReadonlySet<string>;
  busyPaths: ReadonlySet<string>;
}

export class DraftInbound {
  private reads = 0;
  private draftOps = 0;
  private cut = false;
  private progressed = false;
  private rescan = false;
  private readonly wake = new WakeClock();
  private readonly unlevel = new Map<string, { strikes: number; until: number }>();
  private readonly unsaved = new Map<string, { strikes: number; until: number }>();
  private readonly deferredUnsaved = new Set<string>();
  private deferredRenameSources: ReadonlySet<string> = new Set();
  private looked: Looked | null = null;
  private caseIndex = new CasePathIndex();
  private caseIndexLooked: Looked | null = null;
  private readonly waiting: BackoffWaits;
  private readonly endWaiting: BackoffWaits;
  private readonly holds: StayHolds;
  private readonly toldConflict = new Map<string, string>();
  private readonly cleanMerges = new Map<string, string>();
  private readonly noticed = new Set<string>();
  private readonly offers: TeammateOffers;
  private readonly starts: DraftStarts;
  private readonly attachmentsFor = new Map<string, { blob: string; replaced: boolean }>();
  private readonly attachmentWaits = new Map<string, { strikes: number; until: number }>();
  private readonly baseWaits = new Map<string, { strikes: number; until: number }>();
  private readonly endedMemo: ReturnType<typeof endedMemoOf>;
  private readyToSend = new Set<string>();
  pending(path: string): boolean { return this.endedMemo.has(path); }
  holdingRenameSource(path: string): boolean { return this.deferredRenameSources.has(path); }
  isPendingTrash(path: string): boolean { return this.deletes.isPendingTrash(path); }
  private ends = new Map<string, End | "unknown">();
  private endsAsked = new Set<string>();
  private endsClosedByMe = new Set<string>();
  private endsRetryAfterMs: number | undefined = undefined;
  private texts = new Map<string, string>();
  private draftTexts = new Map<string, string>();
  private prefetchedDrafts = new Map<string, BranchFile>();
  private draftsDeferred = new Set<string>();
  private batchOutage = false;
  private batchOutageStrikes = 0;
  private readonly batchFallbackPaths = new Set<string>();
  private emptyCutStrikes = 0;
  private chunkCutPaths = new Set<string>();
  private chunkAttachments: Array<() => Promise<void>> | null = null;
  private known: (sha: string) => string | undefined = () => undefined;
  private readonly awaiting = new Map<string, AwaitingRecord>();
  private readonly retiredInboundSources = new Map<string, RetiredInboundSource>();
  private readonly locallyRetiredRenames = new Map<string, RetiredInboundSource>();
  private readonly movedReviews: MovedReviews;
  private readonly seenDrafts = new Map<string, SeenDraftEntry>();
  private readonly heardEndPaths = new Set<string>();
  private readonly deletedHere = new Set<string>();
  private readonly branchRemovedChecked = new Map<string, { tag: string; result: "present" | "removed" }>();
  private readonly reopenedTold = new Map<string, string>();
  private readonly pausedRenameConflicts = new Map<string, { to: string; draft: Draft }>();
  private readonly failedCreates = new Map<string, string>();
  private readonly crlfMiss = new Map<string, string>();
  private readonly deciding = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  readonly renames: DraftRenames;
  private readonly deletes: DraftDeletes;

  constructor(private readonly ctx: DraftContext) {
    this.endedMemo = endedMemoOf(ctx.state);
    this.holds = ctx.holds ?? new StayHolds(ctx.state, ctx.activity, ctx.ports);
    this.starts = new DraftStarts(ctx.ports);
    this.offers = new TeammateOffers({ ports: ctx.ports, state: ctx.state, settleNow: (path) => this.settleNow(path) });
    const delayFor = (strikes: number): number => Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** strikes);
    this.waiting = new BackoffWaits(() => this.ctx.ports.now(), delayFor);
    this.endWaiting = new BackoffWaits(() => this.ctx.ports.now(), delayFor);
    this.movedReviews = new MovedReviews(this.ctx.state, () => this.ctx.ports.now());
    this.renames = new DraftRenames(ctx, {
      ready: (path, spend, pairing) => this.ready(path, spend, pairing),
      wait: (path) => this.wait(path),
      settled: (path) => this.settled(path),
      leftAlone: (looked, path, options) => this.leftAlone(looked, path, options),
      deferUnsaved: (path) => this.deferUnsaved(path),
      reads: () => this.reads,
      spendRead: () => void (this.reads++, (this.progressed = true)),
      cutPass: () => void (this.cut = true),
      caseCollision: (to, from) => this.caseIndex.collision(to, from) !== null,
      holdCaseCollision: (path, key) => this.holdCaseCollision(path, key),
      holdRenamedKept: (looked, path) => {
        this.seenDrafts.delete(path);
        this.heardEndPaths.delete(path);
        this.holds.holdRenamedKept(looked, path);
      },
      holdPausedRename: (from, to) => this.holds.holdPausedRename(from, to),
      clearPausedRename: (from) => this.holds.clearPausedRename(from),
      pausedRenameTarget: (from) => this.holds.pausedRenameTarget(from),
      setPendingRenameTargets: (targets) => this.holds.setPendingRenameTargets(targets),
      setVerdictMoves: (moves) => { const end = this.holds.setVerdictMoves(moves); if (end !== null) this.wake.at(end); },
      offerPausedRenameConflict: (from, to, draft) => this.offerPausedRenameConflict(from, to, draft),
      clearPausedRenameConflict: (from) => this.clearPausedRenameConflict(from),
      forgetEnded: (path) => this.endedMemo.delete(path),
      noteRenamed: (from, to) => {
        this.seenDrafts.delete(from);
        this.heardEndPaths.delete(from);
        this.caseIndex.removeFile(from, (dir) => this.ctx.ports.vault.exists(dir));
        this.caseIndex.add(to);
        if (from !== to && !this.looked?.repo.has(from)) {
          this.retiredInboundSources.delete(to);
          this.retiredInboundSources.set(from, captureRetiredInboundSource(this.looked, from, this.ctx.ports.now(), this.looked?.drafts?.byPath.get(to)));
        }
        if (this.looked) notifyLookedInboundRename(this.looked, from, to);
      },
      noteRemoved: (path) => {
        this.seenDrafts.delete(path);
        this.heardEndPaths.delete(path);
        this.caseIndex.removeFile(path, (dir) => this.ctx.ports.vault.exists(dir));
        if (!this.looked?.repo.has(path)) {
          this.retiredInboundSources.set(path, captureRetiredInboundSource(this.looked, path, this.ctx.ports.now()));
          if (this.looked) notifyLookedInboundRename(this.looked, path, "");
        }
      },
      awaiting: this.awaiting,
    });
    this.deletes = new DraftDeletes(ctx, {
      wait: (path) => this.wait(path),
      settled: (path) => this.settled(path),
      forgetEnded: (path) => { this.endedMemo.delete(path); this.seenDrafts.delete(path); this.heardEndPaths.delete(path); },
      forgetSeen: (path) => { this.seenDrafts.delete(path); this.heardEndPaths.delete(path); },
      holdDeleted: (looked, path, deletedAt) => this.holds.holdDeleted(looked, path, deletedAt),
      holdClosedElsewhere: (looked, path, closedMeta) => this.holds.holdClosedElsewhere(looked, path, closedMeta),
      noteRemoved: (path) => this.caseIndex.removeFile(path, (dir) => this.ctx.ports.vault.exists(dir)),
      ...(ctx.isLiveDeleted ? { isLiveDeleted: (path: string) => ctx.isLiveDeleted!(path) } : {}),
    });
  }

  isRetired(path: string): boolean { return this.retiredInboundSources.has(path); }
  noteHeardEnd(path: string): void { this.heardEndPaths.add(path); this.branchRemovedChecked.delete(path); }
  forgetSeen(path: string): void { this.seenDrafts.delete(path); this.heardEndPaths.delete(path); this.branchRemovedChecked.delete(path); }
  noteLocalDelete(path: string): void { this.deletedHere.add(path); }
  pathsForBranch(branch: string, looked: Looked | null): string[] { return collectBranchPaths(branch, looked, this.seenDrafts); }
  private isLocallyRetiredFor(path: string, draft: Draft): boolean {
    const retired = this.locallyRetiredRenames.get(path);
    return retired !== undefined && this.ctx.ports.now() - retired.at < RETIRED_DRAFT_TTL_MS && !isFreshDraftAtRetired(retired, draft);
  }
  private caseIndexFor(looked: Looked): CasePathIndex {
    if (this.caseIndexLooked !== looked) { this.caseIndex = vaultCaseIndex(looked, this.ctx.ports.vault); this.caseIndexLooked = looked; }
    return this.caseIndex;
  }
  private scanHydration(looked: Looked | null) {
    const index = looked ? this.caseIndexFor(looked) : this.caseIndex;
    return scanDraftHydration({ looked, ports: this.ctx.ports, isRetired: (p, d) => this.isRetired(p) || this.isLocallyRetiredFor(p, d) || this.renames.movedAway(p), isDeletedLocally: (p) => this.isDeletedLocally(p), isLiveDeleted: (p) => this.ctx.isLiveDeleted?.(p) === true, isDeletedHere: (p) => this.deletedHere.has(p), isCaseHeld: (p) => this.holds.isCaseHeld(p), hasCaseCollision: (p) => index.collision(p) !== null, isPausedRename: (p, d) => this.holds.isPausedRenameTarget(p) || this.renames.isConflictBlocked(looked!, p, d), isHeldDeleted: (p) => this.ctx.state.data.heldWhy?.[p] === "reopenedAfterDelete" || this.ctx.state.data.heldWhy?.[p] === "deleted", isFailedCreate: (p, d) => this.failedCreates.get(p) === draftFailureTag(d), policyFor: (p, d) => this.policyFor(p, d), failedKeys: this.failedCreates.keys() });
  }
  hydratingPaths(looked: Looked | null): Set<string> { return this.scanHydration(looked).pending; } deferredPaths(paths: ReadonlySet<string>): Set<string> { return new Set([...paths].filter((path) => this.waiting.deferred(path))); }
  skippedHydratingPaths(looked: Looked | null): Set<string> { return this.scanHydration(looked).skipped; }
  evictRetiredOnHeard(path: string, sha?: string): boolean {
    const retired = this.retiredInboundSources.get(path);
    if (!retired) return false;
    if (sha === undefined || sha === "" || !retired.blobs.has(sha)) { this.retiredInboundSources.delete(path); return true; }
    return false;
  }
  private holdCaseCollision(path: string, key: string): void { this.progressed = true; if (this.holds.holdCaseCollision(path, key)) this.ctx.ports.notify(caseCollisionNotice(this.looked, path, this.caseIndex.collision(path))); this.settled(path); }
  stop(): void {
    this.abort.abort();
    this.offers.stop();
    for (const path of [...this.noticed]) this.dropConflict(path);
    for (const map of [this.toldConflict, this.cleanMerges, this.attachmentsFor, this.attachmentWaits, this.baseWaits, this.unsaved, this.deferredUnsaved, this.crlfMiss, this.seenDrafts, this.heardEndPaths, this.deletedHere, this.branchRemovedChecked, this.reopenedTold, this.pausedRenameConflicts, this.failedCreates, this.batchFallbackPaths]) map.clear();
    this.caseIndexLooked = null; this.batchOutage = false; this.batchOutageStrikes = 0; this.emptyCutStrikes = 0; this.chunkAttachments = null; this.deferredRenameSources = new Set();
  }

  private offerPausedRenameConflict(from: string, to: string, draft: Draft): void {
    const prev = this.pausedRenameConflicts.get(from);
    if (prev?.to === to && prev.draft.blob === draft.blob) return;
    this.pausedRenameConflicts.set(from, { to, draft });
    const [fromName, toName] = lookedRenamedNames(this.looked, from, to);
    const notice = DRAFT_SAID.renameConflict(fromName, toName);
    notifyChoiceWithDedupe({
      ports: this.ctx.ports,
      ...(this.ctx.notices ? { notices: this.ctx.notices } : {}),
      path: from,
      kind: "paused-rename-conflict",
      words: DRAFT_SAID.renamedWhileOffline(toName),
      label: CHOICE_WORDS.choose,
      run: () => this.runPausedRenameConflict(from),
      notice,
    });
  }

  private clearPausedRenameConflict(from: string): void {
    if (!this.pausedRenameConflicts.delete(from)) return;
    this.ctx.notices?.hide(from, "paused-rename-conflict");
    this.ctx.ports.choice?.(from, null);
  }

  private runPausedRenameConflict(from: string): Promise<void> {
    const pending = this.pausedRenameConflicts.get(from);
    const looked = this.looked;
    if (!pending || !looked || !this.ctx.current() || this.deciding.has(from)) return Promise.resolve();
    this.deciding.add(from);
    this.queue = this.queue.then(async () => {
      try {
        await resolvePausedRenameConflict({
          from, to: pending.to, draft: pending.draft, looked, ports: this.ctx.ports, state: this.ctx.state, activity: this.ctx.activity, holds: this.holds,
          ...(this.ctx.notices ? { notices: this.ctx.notices } : {}), signal: this.abort.signal,
          readBase: (p, d, e, dr) => this.readBase(p, d, e, dr), isCurrent: () => this.ctx.current(),
          onRenamed: (f, t, sentSha, agreedSha, dr) => {
            this.pausedRenameConflicts.delete(f);
            this.caseIndex.removeFile(f, (dir) => this.ctx.ports.vault.exists(dir));
            this.caseIndex.add(t);
            this.ctx.ports.agreed(f, null);
            this.ctx.renameOwnBlobs?.(f, t);
            this.endedMemo.delete(f);
            this.settled(f);
            this.awaiting.set(t, { sent: sentSha, to: draftKey(dr), ...(agreedSha !== undefined ? { agreed: agreedSha } : {}) });
          },
        });
      } finally { this.deciding.delete(from); }
    });
    return this.queue;
  }

  private conflictTag(path: string, blob: string | null): string {
    if (blob !== null && blob !== "") return blob;
    return `branch|${this.looked?.drafts?.byPath.get(path)?.branch ?? path}`;
  }

  tellConflict(path: string, blob: string | null): void {
    const tag = this.conflictTag(path, blob);
    if (this.toldConflict.get(path) === tag) return;
    this.toldConflict.set(path, tag);
    this.progressed = true;
    const quiet = this.ctx.state.markConflictTold(path, this.looked?.files.get(path)?.sha ?? "", tag);
    if (this.noticed.has(path)) return;
    this.noticed.add(path);
    notifyChoiceWithDedupe({
      ports: this.ctx.ports,
      ...(this.ctx.notices ? { notices: this.ctx.notices } : {}),
      path,
      kind: "draft-conflict",
      words: CHOICE_WORDS.draft,
      label: DRAFT_SAID.chooseButton,
      run: () => this.settleNow(path),
      notice: changedInBothWords(lookedNoticeName(this.looked, path)), quiet,
    });
  }

  clearConflict(path: string): void { this.ctx.state.forgetConflictTold(path); this.dropConflict(path); }
  private dropConflict(path: string): void {
    this.toldConflict.delete(path);
    this.ctx.notices?.hide(path, "draft-conflict");
    if (this.noticed.delete(path)) this.ctx.ports.choice?.(path, null);
  }
  release(path: string): void { this.waiting.delete(path); this.endWaiting.delete(path); this.baseWaits.delete(path); this.clearUnsaved(path); }
  noteLocalRename(from: string, to: string, isMoved = false): void {
    const prevSeen = this.seenDrafts.get(from);
    for (const p of [from, to]) {
      this.seenDrafts.delete(p); this.heardEndPaths.delete(p); this.endedMemo.delete(p); this.branchRemovedChecked.delete(p); this.failedCreates.delete(p);
    }
    this.caseIndexLooked = null;
    this.locallyRetiredRenames.delete(to); this.retiredInboundSources.delete(to);
    this.clearConflict(to);
    if (from === to) return;
    const captured = captureRetiredInboundSource(this.looked, from, this.ctx.ports.now());
    const blobs = new Set(captured.blobs);
    if (prevSeen?.blob) blobs.add(prevSeen.blob);
    const left = { at: captured.at, prNumber: prevSeen?.prNumber ?? captured.prNumber, branch: prevSeen?.branch ?? captured.branch };
    this.movedReviews.add({ ...left, from }, () => (isMoved ? Promise.resolve(true) : (this.ctx.ports.renameOutcome?.(from) ?? null)));
    this.locallyRetiredRenames.set(from, { ...left, blobs, author: captured.author ?? (this.ctx.ports.login() || null) });
  }
  unsavedPaths(): string[] { return [...this.deferredUnsaved]; }
  private deferUnsaved(path: string): void {
    this.deferredUnsaved.add(path);
    const now = this.ctx.ports.now();
    const until = stepBackoff(this.unsaved, path, now, UNSAVED_WAITS_MS);
    if (until !== null) this.wake.until(until, now);
  }
  private clearUnsaved(path: string): void { this.deferredUnsaved.delete(path); this.unsaved.delete(path); }
  told(path: string, blob: string | null): boolean { return this.toldConflict.get(path) === this.conflictTag(path, blob); }

  private resetPass(looked: Looked): void {
    this.looked = looked;
    this.caseIndex = vaultCaseIndex(looked, this.ctx.ports.vault);
    this.caseIndexLooked = looked;
    this.reads = 0;
    this.draftOps = 0;
    this.cut = false;
    this.progressed = false;
    this.rescan = false;
    this.wake.reset();
  }

  async readOne(looked: Looked, path: string): Promise<{ changed: number; rescan: boolean; wake: number | null }> {
    const draft = looked.drafts?.byPath.get(path);
    this.resetPass(looked);
    const moved = fallbackHeardDraft(looked, path, this.ctx.ports.login());
    if (!looked.drafts && moved === null) return { changed: 0, rescan: false, wake: null };
    if (draft && looked.drafts && !looked.files.has(path) && this.renames.permitNew(looked, path, draft, false) === null) return { changed: 0, rescan: false, wake: null };
    this.forgetReads();
    const changed = ((await this.one(looked, path, moved, looked.drafts?.level ?? false)) ? 1 : 0) + (await this.deletes.flush(looked));
    this.deletes.tellKept();
    this.ctx.state.save();
    return { changed, rescan: this.rescan, wake: this.wake.value() };
  }

  async readEnded(looked: Looked, path: string): Promise<{ changed: number; rescan: boolean; wake: number | null }> {
    this.heardEndPaths.add(path);
    this.forgetReads();
    this.resetPass(looked);
    const changed = ((await this.one(looked, path, null, true)) ? 1 : 0) + (await this.deletes.flush(looked));
    this.tellClosed();
    this.deletes.tellKept();
    this.ctx.state.save();
    return { changed, rescan: this.rescan, wake: this.wake.value() };
  }

  busyBeforeRun(looked: Looked, committed: ReadonlySet<string>): Set<string> {
    const { ports } = this.ctx;
    return computeBusyBeforeDraftRun({ looked, awaiting: this.awaiting.keys(), endedKeys: this.endedMemo.keys(), deferredRenameSources: this.deferredRenameSources, committed, login: ports.login(), now: ports.now(), inGroup: (path) => ports.inGroup(path), policyFor: (path, draft) => this.policyFor(path, draft), isRemoteRoom: (path, sha) => this.isRemoteRoom(path, sha) });
  }

  keepDeleted(looked: Looked, path: string, deletedAt: number): void { this.deletes.keep(looked, path, deletedAt); }
  forgetDeleted(path: string): void { this.deletes.forget(path); }
  tellDeleted(): void { this.deletes.tellKept(); }

  private forgetReads(): void {
    this.ends = new Map(); this.endsAsked = new Set(); this.endsClosedByMe = new Set(); this.endsRetryAfterMs = undefined;
    this.texts = new Map(); this.draftTexts = new Map(); this.prefetchedDrafts = new Map(); this.draftsDeferred = new Set(); this.batchOutage = false;
  }

  async run(looked: Looked, known: (sha: string) => string | undefined = () => undefined, extraSkip: ReadonlySet<string> = new Set()): Promise<DraftPass> {
    const drafts = looked.drafts;
    this.resetPass(looked);
    this.known = known;
    this.deferredRenameSources = new Set();
    this.readyToSend = new Set();
    const awaitingAtStart = new Set(this.awaiting.keys());
    const busy = snapshotDraftBusy(looked, drafts, awaitingAtStart, this.endedMemo.keys());
    for (const path of extraSkip) busy.add(path);
    if (this.keepAwaiting(looked) > 0) this.rescan = true;
    let changed = 0;
    if (!drafts) {
      this.holds.setPendingRenameTargets(new Map());
      this.holds.setVerdictMoves([]);
      return { changed, rescan: this.rescan, more: false, wake: null, heldFrom: this.deferredRenameSources, busyPaths: finalizeDraftBusy(busy, { awaitingAtStart, awaiting: this.awaiting.keys(), endedKeys: this.endedMemo.keys() }) };
    }
    if (drafts.level) this.movedReviews.listed(drafts.byPath);
    this.holds.pruneCaseCollisions(looked, this.caseIndex);
    this.offers.noteInitial(looked, drafts);
    await backfillAgreed(looked, this.ctx.ports, () => this.ctx.current());
    this.deletes.dropGone(looked);
    pruneDraftPassMaps({ looked, drafts, now: this.ctx.ports.now(), retiredTtlMs: RETIRED_DRAFT_TTL_MS, retiredInboundSources: this.retiredInboundSources, isFreshAtRetired: isFreshDraftAtRetired, pausedRenameConflicts: this.pausedRenameConflicts, clearPausedRenameConflict: (f) => this.clearPausedRenameConflict(f), reopenedTold: this.reopenedTold, holds: this.holds, ...(this.ctx.notices ? { notices: this.ctx.notices } : {}), ports: this.ctx.ports, noticed: this.noticed, endedMemoHas: (p) => this.endedMemo.has(p), clearConflict: (p) => this.clearConflict(p) });
    pruneFailedCreates(this.failedCreates, looked, drafts);
    const pairLooked = excludeRenameLooked(looked, this.ctx.sentSinceLook?.() ?? new Set(), extraSkip);
    const pairByPath = extraSkip.size > 0 ? new Map([...drafts.byPath].filter(([path]) => !extraSkip.has(path))) : drafts.byPath;
    this.renames.dropSettled(pairLooked, pairByPath);
    const renamed = await this.renames.pair(pairLooked, pairByPath, looked);
    this.renames.publishMoving(looked);
    this.deferredRenameSources = renamed.heldFrom;
    changed += renamed.changed;
    const paths = new Set<string>([...drafts.byPath.keys(), ...this.endedMemo.keys(), ...this.seenDrafts.keys(), ...this.heardEndPaths, ...[...looked.files].filter(([, entry]) => entry.sent !== undefined).map(([path]) => path)]);
    const skip = new Set<string>([...renamed.paths, ...renamed.heldFrom, ...this.retiredInboundSources.keys(), ...extraSkip]);
    await this.readEnds(looked, paths, drafts, skip);
    pruneStaleDraftKeys({ paths, heldFrom: renamed.heldFrom, maps: [this.unlevel, this.crlfMiss, this.cleanMerges, this.attachmentWaits, this.baseWaits], deferredUnsaved: this.deferredUnsaved, unsaved: this.unsaved, clearUnsaved: (p) => this.clearUnsaved(p) });
    let remaining = prioritizeDraftPaths(paths, this.ctx.ports.activePath?.() ?? null, looked.repo);
    const batched = hasBatchedDrafts(this.ctx.ports);
    const drained = new Set<string>();
    let yielded = false;
    while (this.ctx.current()) {
      const chunkSkip = drained.size > 0 ? new Set<string>([...skip, ...drained]) : skip;
      const [prevChanged, prevProgressed, prevDrained] = [changed, this.progressed, drained.size];
      this.progressed = false;
      this.draftOps = 0;
      this.chunkCutPaths = new Set();
      this.chunkAttachments = [];
      await this.readDrafts(looked, paths, drafts, chunkSkip, remaining);
      for (const path of remaining) {
        if (!this.ctx.current()) break;
        if (chunkSkip.has(path)) continue;
        if (await this.one(looked, path, drafts.byPath.get(path) ?? null, drafts.level)) {
          changed++;
        }
        if (!this.chunkCutPaths.has(path)) drained.add(path);
      }
      const pendingAtt = this.chunkAttachments;
      this.chunkAttachments = null;
      if (pendingAtt.length > 0 && this.ctx.current()) await runConcurrent(pendingAtt);
      const chunkProgress = changed > prevChanged || this.progressed;
      this.progressed = prevProgressed || this.progressed;
      const shouldStop = () => !this.ctx.current() || this.ctx.ports.personBusy() || this.ctx.ports.hidden() || this.ctx.ports.offline() || this.ctx.shouldYieldDrafts?.() === true;
      const canContinue = this.cut && batched && !this.batchOutage && this.chunkCutPaths.size > 0 && drained.size > prevDrained && chunkProgress && !shouldStop();
      if (!canContinue) break;
      remaining = remaining.filter((path) => !drained.has(path));
      this.ctx.state.save();
      this.cut = false;
      await (this.ctx.ports.yieldChunk ? this.ctx.ports.yieldChunk() : Promise.resolve());
      if (shouldStop()) {
        this.cut = true;
        yielded = true;
        break;
      }
    }
    changed += await this.deletes.flush(looked);
    this.offers.tell(drafts);
    this.tellClosed();
    this.deletes.tellKept();
    this.ctx.state.save();
    const madeProgress = changed > 0 || this.rescan || this.progressed;
    if (madeProgress) this.emptyCutStrikes = 0;
    let more = this.cut && (madeProgress || yielded);
    if (!more && this.cut && !this.batchOutage && this.chunkCutPaths.size > 0 && this.wake.value() === null) {
      if (++this.emptyCutStrikes === 1) more = true;
      else this.wake.at(retryWaitFor(RETRY_WAITS_MS, this.emptyCutStrikes - 1));
    }
    return {
      changed,
      rescan: this.rescan,
      more,
      wake: this.wake.value(),
      heldFrom: this.deferredRenameSources,
      busyPaths: finalizeDraftBusy(busy, { awaitingAtStart, renamed: renamed.paths, heldFrom: renamed.heldFrom, awaiting: this.awaiting.keys(), endedKeys: this.endedMemo.keys(), readyToSend: this.readyToSend }),
    };
  }

  private keepAwaiting(looked: Looked): number {
    return applyAwaitingRecords(looked, this.awaiting, this.ctx.ports);
  }

  private isRemoteRoom(path: string, sha: string): boolean {
    return this.ctx.isRemoteRoom?.(path, sha) === true;
  }

  private isRemoteRoomBlob(path: string, diskSha: string, draftBlob: string): boolean {
    return this.ctx.isRemoteRoomBlob?.(path, diskSha, draftBlob) === true;
  }

  private isDeletedLocally(path: string): boolean {
    if (this.ctx.ports.wasDeletedLocally !== undefined) {
      const deleted = this.ctx.ports.wasDeletedLocally(path);
      if (!deleted && this.ctx.state.data.deletedLocally?.[path] !== undefined) delete this.ctx.state.data.deletedLocally[path];
      return deleted;
    }
    return this.ctx.state.data.deletedLocally?.[path] !== undefined;
  }

  private facts(looked: Looked, path: string): FileFacts {
    return fileFactsOf(looked, path, (one, sha) => this.isRemoteRoom(one, sha), this.isDeletedLocally(path));
  }

  private leftAlone(looked: Looked, path: string, options?: { allowLive?: boolean; transientOnly?: boolean; quietWake?: boolean }): Promise<LeftAlone | null> {
    return draftLeftAlone({ looked, path, ports: this.ctx.ports, activity: this.ctx.activity, policyTable: NOTE_PHASE_POLICY, recentMs: RECENT_MS, wakeAt: (ms) => this.wake.at(ms), ...(options ? { options } : {}) });
  }

  private async readEnds(looked: Looked, paths: ReadonlySet<string>, drafts: NonNullable<Looked["drafts"]>, skip: ReadonlySet<string>): Promise<void> {
    const vanished = new Set<string>(
      [...this.seenDrafts.keys()].filter((p) => {
        if (drafts.byPath.has(p)) return false;
        const e = looked.files.get(p);
        return this.ctx.ports.phaseOf(p) === "live" || e?.sent === undefined;
      }),
    );
    const collected = await collectDraftEnds({
      looked, paths, drafts, skip, ports: this.ctx.ports, endedAfterMs: ENDED_AFTER_MS,
      endedMemoHas: (path) => this.endedMemo.has(path), factsOf: (path) => this.facts(looked, path),
      isReady: (path) => this.ready(path, false), known: (sha) => this.known(sha), isCurrent: () => this.ctx.current(),
      vanished, heardEnds: this.heardEndPaths,
      knownPrOf: (path) => { const s = this.seenDrafts.get(path); return s?.prNumber != null ? { number: s.prNumber, group: s.group } : null; },
    });
    this.ends = collected.ends;
    this.endsAsked = collected.endsAsked; this.endsClosedByMe = collected.endsClosedByMe;
    this.endsRetryAfterMs = collected.endsRetryAfterMs;
    this.texts = collected.texts;
  }

  private failCreate(path: string, draft: Draft, permanent: boolean): void { failCreateOrWait({ path, draft, permanent, failedCreates: this.failedCreates, waiting: this.waiting, wait: (p) => this.wait(p), settled: (p) => this.settled(p), onSettledFail: () => { this.progressed = true; this.holds.noteChanged(); } }); }
  private holdCreateCollision(looked: Looked, path: string, draft: Draft): void { if (canHoldCreateCollision({ looked, path, draft, ports: this.ctx.ports, deletedHere: this.deletedHere.has(path), isLiveDeleted: this.ctx.isLiveDeleted?.(path) === true, isDeletedLocally: this.isDeletedLocally(path), facts: this.facts(looked, path), policy: this.policyFor(path, draft) })) this.holdCaseCollision(path, draft.blob ?? draft.branch); }
  private async readDrafts(looked: Looked, paths: ReadonlySet<string>, drafts: NonNullable<Looked["drafts"]>, skip: ReadonlySet<string>, ordered?: readonly string[]): Promise<void> {
    const { ports } = this.ctx;
    this.draftTexts = new Map(); this.prefetchedDrafts = new Map(); this.draftsDeferred = new Set(); this.batchOutage = false;
    const batched = hasBatchedDrafts(ports);
    const draftsPerPass = batched ? DRAFTS_PER_PASS : Math.min(DRAFTS_PER_PASS, Math.max(0, READS_PER_PASS - this.reads));
    const textsPerPass = batched ? TEXTS_PER_PASS : draftsPerPass;
    if (draftsPerPass === 0) return;
    const { asked, deferred, targets } = await admitDraftReads({ looked, paths, ...(ordered ? { ordered } : {}), drafts, skip, ports, transitMs: TRANSIT_MS, draftsPerPass, textsPerPass, cleanMerges: this.cleanMerges, factsOf: (path) => this.facts(looked, path), policyFor: (path, draft) => this.policyFor(path, draft), hasCollision: (path) => this.caseIndex.collision(path) !== null, isFailedCreate: (path, draft) => this.failedCreates.get(path) === draftFailureTag(draft), onCollision: (path, draft) => this.holdCreateCollision(looked, path, draft), isHeldMeet: (kind, path, entry) => this.isHeldMeet(kind, path, entry), isReady: (path) => this.ready(path, false), isTold: (path, blob) => this.told(path, blob), isEditHeld: (path, sha) => this.holds.isEditHeld(path, sha), isLeftAlone: (path) => this.leftAlone(looked, path, { quietWake: true }) });
    this.draftsDeferred = deferred;
    if (batched) {
      const res = await readBatchedDraftTexts({ asked, targets, skip, looked, drafts, ports, strikes: this.batchOutageStrikes, failedCreates: this.failedCreates, batchFallbackPaths: this.batchFallbackPaths, wake: this.wake, isCurrent: () => this.ctx.current(), failCreate: (p, dr) => this.failCreate(p, dr, true) });
      this.draftTexts = res.texts; this.batchOutage = res.outage; this.batchOutageStrikes = res.strikes; return;
    }
    if (targets.length > 0 && this.ctx.current()) this.prefetchedDrafts = await prefetchBranchDrafts(targets, (doc, branch) => ports.draftFile(doc, branch), () => this.ctx.current());
  }

  private draftOf(draft: Draft): BranchFile | null {
    const text = draft.blob ? this.draftTexts.get(draft.blob) : undefined;
    return text === undefined || !draft.blob ? null : { kind: "file", text, sha: draft.blob };
  }

  private mainOf(path: string): MainFile | null {
    const sha = this.looked?.repo.get(path);
    const text = sha === undefined ? undefined : (this.texts.get(sha) ?? this.known(sha));
    return sha !== undefined && text !== undefined ? { kind: "file", text, sha } : null;
  }

  private ready(path: string, spend = true, pairing = false): boolean {
    if (this.waiting.waiting(path, undefined, this.wake)) return false;
    if (!pairing && this.endWaiting.waiting(path, undefined, this.wake)) return false;
    if (spend && this.reads >= READS_PER_PASS) {
      this.cut = true;
      this.chunkCutPaths.add(path);
      return false;
    }
    return true;
  }

  private wait(path: string, ms?: number): void { this.progressed = true; this.waiting.defer(path, undefined, this.wake, ms); }

  private waitEnd(path: string, retryAfterMs?: number): void {
    this.progressed = true;
    this.endWaiting.defer(path, undefined, this.wake, retryAfterMs);
  }

  private settled(path: string): void { this.waiting.delete(path); this.endWaiting.delete(path); this.baseWaits.delete(path); }

  private isHeldMeet(kind: Case["kind"], path: string, entry: Pick<CacheEntry, "sha" | "base"> | undefined): boolean {
    return kind === "meet" && entry !== undefined && entry.base !== null && this.ctx.ports.draftBase !== undefined && this.holds.isEditHeld(path, entry.sha) && !this.endedMemo.has(path);
  }
  private needsEndedReconcile(looked: Looked, path: string, facts = this.facts(looked, path)): boolean { return this.endedMemo.has(path) && facts.present && !isClean(facts); }

  private agreeDraft(path: string, entry: Pick<CacheEntry, "sent" | "base"> | undefined, agreement: Agreement): void {
    this.progressed = true;
    this.cleanMerges.delete(path);
    this.ctx.clearRebasedSent?.(path, agreement.sent);
    if (entry?.sent !== undefined && entry.sent !== agreement.sent && entry.base !== entry.sent) {
      this.ctx.noteOwnBlob?.(path, entry.sent);
    }
    this.ctx.ports.agreed(path, agreement);
  }

  private matchesDraftBlob(path: string, same: CacheEntry, draftBlob: string, onRead?: (text: string) => void): Promise<boolean> {
    return matchesDraftBlobOnDisk(path, same, draftBlob, this.crlfMiss, (one, diskSha, blob) => this.isRemoteRoomBlob(one, diskSha, blob), (one) => this.ctx.ports.vault.read(one), () => this.ctx.current(), onRead);
  }

  private async one(looked: Looked, path: string, draft: Draft | null, level: boolean): Promise<boolean> {
    if (draft === null && this.deletes.isPendingTrash(path)) return false;
    const { ports } = this.ctx;
    const retired = this.retiredInboundSources.get(path);
    if (retired !== undefined) {
      if (!looked.files.has(path) && !looked.repo.has(path) && ports.now() - retired.at < RETIRED_DRAFT_TTL_MS && !isFreshDraftAtRetired(retired, draft ?? undefined)) return false;
      this.retiredInboundSources.delete(path);
    }
    const localRetired = this.locallyRetiredRenames.get(path);
    if (localRetired !== undefined) {
      if (ports.now() - localRetired.at >= RETIRED_DRAFT_TTL_MS) this.locallyRetiredRenames.delete(path);
      else if (draft !== null) {
        if (!isFreshDraftAtRetired(localRetired, draft)) return false;
        this.locallyRetiredRenames.delete(path);
      }
    }
    const doc = ports.documentFor(path);
    if (!doc || (ports.inGroup(path) && draft?.inGroup !== true)) {
      this.unlevel.delete(path);
      this.clearUnsaved(path);
      return false;
    }
    const same = looked.files.get(path);
    const doomed = ports.isDoomedDraft?.(path) === true;
    if (same !== undefined && draft !== null && this.ctx.state.data.heldWhy?.[path] === "closedElsewhere" && this.holds.isStaleClosedDraft(looked, path, draft)) return false;
    if (same !== undefined) {
      if (same.sent === undefined && (this.deletedHere.has(path) || doomed)) {
        if (!doomed) this.deletedHere.delete(path);
        this.forgetSeen(path);
        this.deletes.forget(path);
        this.endedMemo.delete(path);
      }
      if (this.ctx.state.data.deletedLocally?.[path] !== undefined) delete this.ctx.state.data.deletedLocally[path];
      this.holds.clearReopenedDeleted(path);
      if (this.reopenedTold.delete(path)) ports.choice?.(path, null);
      this.ctx.notices?.hide(path, "reopened-deleted");
    } else if (this.deletedHere.has(path) || doomed) this.forgetSeen(path);
    const phase = ports.phaseOf(path);
    const rebasedToMain = isRebasedDraftToMain(path, same, this.ctx.hasRebasedSent ? (p, e) => this.ctx.hasRebasedSent?.(p, e) ?? false : undefined);
    const ownEmptyDiff = rebasedToMain || isRebasedDraftToMain(path, same, this.ctx.isOwnEmptyDiff ? (p, e) => this.ctx.isOwnEmptyDiff?.(p, e) ?? false : undefined);
    if (draft !== null && !doomed && !(same === undefined && this.deletedHere.has(path)) && !(ownEmptyDiff && draft.blob === null)) {
      const prev = this.seenDrafts.get(path);
      this.seenDrafts.set(path, seenDraftEntry(prev, draft, phase === "live", ports.login()));
      if (prev === undefined || prev.prNumber !== draft.prNumber || prev.branch !== draft.branch || prev.blob !== draft.blob) { this.heardEndPaths.delete(path); this.baseWaits.delete(path); ports.live?.roomEnded.delete(path); }
    }
    if (draft !== null && draft.blob !== null) { this.branchRemovedChecked.delete(path); this.ctx.notices?.hide(path, "removed-on-branch"); }
    if (draft !== null && draft.blob === null && level && same !== undefined && !ownEmptyDiff && !ports.disconnected(doc) && this.ctx.isLiveDeleted?.(path) !== true && (same.sent !== undefined || phase === "live" || this.seenDrafts.has(path) || this.holds.editHoldReason(path) === "removedOnBranch") && !this.renames.moving(looked, path, same)) {
      const handled = await handleRemovedOnBranchCheck({ path, doc, draft, looked, ports, holds: this.holds, ...(this.ctx.notices ? { notices: this.ctx.notices } : {}), checked: this.branchRemovedChecked, isCurrent: () => this.ctx.current(), ready: () => this.ready(path, true), spendRead: () => { this.reads++; this.progressed = true; }, wait: () => this.wait(path), settled: () => this.settled(path), markRescan: () => void (this.rescan = true) });
      if (handled) return false;
    }
    if (draft !== null && isFreshLocalUntitled(path, same)) {
      this.offers.drop(path);
      this.unlevel.delete(path);
      this.clearUnsaved(path);
      return false;
    }
    let knownMine: string | undefined;
    if (
      draft &&
      draft.blob !== null &&
      same !== undefined &&
      !(same.sent === draft.blob && agreedOf(same) === same.sha && same.sentTo === (draftKey(draft) ?? undefined)) &&
      (follows(draft, ports.login(), same, this.policyFor(path, draft)) || this.isRemoteRoom(path, same.sha)) &&
      (!this.draftsDeferred.has(path) || same.sha === draft.blob || same.same === draft.blob || this.isRemoteRoomBlob(path, same.sha, draft.blob)) &&
      (await this.matchesDraftBlob(path, same, draft.blob, (text) => (knownMine = text))) &&
      (await this.leftAlone(looked, path, { allowLive: true })) === null
    ) {
      const to = draftKey(draft);
      const rebase = await this.starts.baseFor({ path, doc, draft, entry: same, samePublished: looked.repo.get(path) === draft.blob });
      if (!this.ctx.current()) return false;
      rebase();
      this.agreeDraft(path, same, { sent: draft.blob, to, agreed: same.sha });
      Object.assign(same, { sent: draft.blob, agreed: same.sha, ...(to === null ? {} : { sentTo: to }) });
      if (this.holds.isEditHeld(path, same.sha)) {
        this.holds.clearEditHold(path);
        this.rescan = true;
      }
      this.settled(path);
      this.clearConflict(path);
      this.ctx.onResolved?.(path);
      this.offers.drop(path);
      this.unlevel.delete(path);
      this.clearUnsaved(path);
      return false;
    }
    if (draft === null && ports.live?.roomEnded.has(path) === true) {
      takeBackClosedElsewhere(path, this.holds, this.ctx.notices);
      this.forgetSeen(path);
      this.settled(path);
      return false;
    }
    if (trySettleRebasedDraft({
      path, draft, level, same, repoSha: looked.repo.get(path), endedMemoHas: this.endedMemo.has(path), holds: this.holds,
      ...(this.ctx.consumeRebasedSent ? { consumeRebasedSent: (p, s) => this.ctx.consumeRebasedSent?.(p, s) ?? false } : {}), ...(this.ctx.notices ? { notices: this.ctx.notices } : {}),
      agreed: (p, a) => ports.agreed(p, a), clearSeen: (p) => { this.forgetSeen(p); this.unlevel.delete(p); this.clearUnsaved(p); }, settled: (p) => this.settled(p), clearConflict: (p) => this.clearConflict(p), markRescan: () => void (this.rescan = true),
    })) return false;
    const memo = this.endedMemo.get(path);
    const repoSha = looked.repo.get(path);
    if (memo?.ended === "published" && memo.base !== undefined && same !== undefined && repoSha !== undefined && same.base === repoSha && memo.base !== same.base) {
      this.seenDrafts.delete(path);
      this.heardEndPaths.delete(path);
      this.endedMemo.delete(path);
      this.settled(path);
      this.clearConflict(path);
      this.unlevel.delete(path);
      this.clearUnsaved(path);
      this.ctx.onResolved?.(path);
      this.rescan = true;
      return false;
    }
    const facts = this.facts(looked, path);
    const activeDraft = this.needsEndedReconcile(looked, path, facts) ? null : draft;
    const input = { file: memo && facts.sent === undefined && activeDraft === null ? { ...facts, sent: memo.sent } : facts, draft: activeDraft, login: ports.login(), policy: activeDraft ? this.policyFor(path, activeDraft) : ports.policy(), leftAlone: null, ended: memo?.ended ?? null } as const;
    const inboundWillHandle = draft === null && input.file.publishedMoved && this.ctx.state.data.seen?.[path] !== looked.repo.get(path);
    let answer: Case = draftCase(input);
    if (
      answer.kind === "none" &&
      same === undefined &&
      repoSha !== undefined &&
      draft !== null &&
      draft.blob !== null &&
      facts.deletedLocally !== true &&
      !ports.disconnected(doc) &&
      this.ctx.isLiveDeleted?.(path) !== true &&
      this.caseIndex.collision(path) === null &&
      follows(draft, ports.login(), undefined, this.policyFor(path, draft)) &&
      this.ctx.state.data.seen?.[path] === repoSha
    ) {
      const renameSource = isRenameSourceOfOtherDraft(looked, looked.drafts?.byPath, path, draft);
      if (renameSource.matched && (!facts.deletedHere || renameSource.targetAgreed)) {
        if (facts.deletedHere) ports.forgetDelete(path);
        delete this.ctx.state.data.seen[path];
        this.progressed = true;
        this.rescan = true;
        return false;
      }
    }
    let ended: Ended | null = memo?.ended ?? null;
    let closedByMe = memo?.closedByMe === true; let closedMeta: { pr?: string; blob?: string } | undefined;
    const entry = looked.files.get(path);
    if (draft || entry?.sent === undefined || level || memo || (answer.kind !== "none" && answer.kind !== "wait")) this.unlevel.delete(path);
    else {
      const now = ports.now();
      const until = stepBackoff(this.unlevel, path, now, UNLEVEL_ENDED_WAITS_MS);
      if (until !== null) this.wake.until(until, now);
    }
    if (!draft && entry?.sent !== undefined && level && !memo && ports.now() - (entry.sentAt ?? 0) <= ENDED_AFTER_MS && (answer.kind === "none" || answer.kind === "wait")) {
      this.wake.at(ENDED_AFTER_MS - (ports.now() - (entry.sentAt ?? 0)));
    }
    const seen = this.seenDrafts.get(path);
    const heardEnd = this.heardEndPaths.has(path);
    const liveOrUnrecorded = seen !== undefined && (phase === "live" || entry?.sent === undefined);
    const activeLocalRetired = this.locallyRetiredRenames.get(path);
    const moveKnown = this.movedReviews.known(seen ?? sentReview(entry?.sentTo));
    const suppressRetiredEnd = moveKnown === "moved" ||
      (activeLocalRetired !== undefined &&
      ports.now() - activeLocalRetired.at < RETIRED_DRAFT_TTL_MS &&
      (entry?.sent === undefined ||
        (seen !== undefined &&
          ((activeLocalRetired.prNumber !== null && seen.prNumber === activeLocalRetired.prNumber) ||
            (activeLocalRetired.branch !== null && seen.branch === activeLocalRetired.branch)))));
    if (suppressRetiredEnd && !draft) {
      this.seenDrafts.delete(path);
      this.heardEndPaths.delete(path);
    }
    const canCheckEnd =
      !rebasedToMain &&
      !suppressRetiredEnd && moveKnown !== "asking" &&
      !draft &&
      same !== undefined &&
      !memo &&
      (level || heardEnd || liveOrUnrecorded) &&
      (heardEnd || liveOrUnrecorded || (entry?.sent !== undefined && ports.now() - (entry.sentAt ?? 0) > ENDED_AFTER_MS)) &&
      (answer.kind === "none" || answer.kind === "wait" || (seen !== undefined && entry?.sent === undefined));
    if (canCheckEnd) {
      const checked = await checkDraftEnded({
        path, doc, looked, entry, seen, phase, inboundWillHandle, isMoveUnsure: moveKnown === "unsure", baseInput: input, ports, holds: this.holds,
        ...(this.ctx.notices ? { notices: this.ctx.notices } : {}), renames: this.renames, ends: this.ends, endsAsked: this.endsAsked, endsClosedByMe: this.endsClosedByMe,
        endsRetryAfterMs: this.endsRetryAfterMs, seenDrafts: this.seenDrafts, heardEndPaths: this.heardEndPaths,
        branchRemovedChecked: this.branchRemovedChecked, endedMemo: this.endedMemo, isCurrent: () => this.ctx.current(),
        ready: (spend) => this.ready(path, spend), spendRead: () => { this.reads++; this.progressed = true; },
        wait: () => this.wait(path), waitEnd: (ms) => this.waitEnd(path, ms), settled: () => this.settled(path),
        markRescan: () => void (this.rescan = true), ownEmptyDiff,
        ...(this.ctx.noteOwnBlob ? { noteOwnBlob: (p: string, s: string) => this.ctx.noteOwnBlob!(p, s) } : {}),
        keepClosed: (l, p, d, m) => this.keepClosed(l, p, d, m),
      });
      if (checked.done) return checked.changed;
      ended = checked.ended; answer = checked.answer; closedByMe = checked.closedByMe; closedMeta = checked.closedMeta;
    }
    if (answer.kind === "hold-deleted" && draft !== null) {
      if (this.ctx.state.data.heldWhy?.[path] !== "reopenedAfterDelete" && !(await isOpenOnGitHub({ path, doc, draft, ports, isCurrent: () => this.ctx.current(), ready: () => this.ready(path), spendRead: () => { this.reads++; this.progressed = true; }, waitEnd: (ms) => this.waitEnd(path, ms), retryAfterMs: this.endsRetryAfterMs }))) return false;
      const tag = draftKey(draft) ?? draft.blob ?? draft.branch;
      this.holds.holdReopenedDeleted(path);
      if (this.reopenedTold.get(path) !== tag) {
        this.reopenedTold.set(path, tag);
        const action = { label: DRAFT_SAID.closedElsewhereButton, run: () => ports.openStatus?.() };
        const msg = DRAFT_SAID.reopenedAfterDelete(lookedNoticeName(looked, path));
        if (this.ctx.notices) this.ctx.notices.show(ports, path, "reopened-deleted", msg, action, { lasting: true });
        else ports.notify(msg, action, { lasting: true });
      }
      this.offers.drop(path);
      this.clearUnsaved(path);
      return false;
    }
    const needAttachments = draft !== null && answer.kind === "settled" && this.needsAttachments(path, draft);
    const alone = needAttachments ? await this.leftAlone(looked, path) : null;
    if (needAttachments && (alone === null || alone === "live")) await this.attachments(path, doc, draft, alone === null);
    if (answer.kind === "settled" || answer.kind === "none") this.clearConflict(path);
    else if (answer.kind === "send" && draft?.blob !== null && !this.ctx.hasConflict?.(path, looked)) this.clearConflict(path);
    const canDropOffer = (draft !== null && draft.blob !== null) || (draft === null && level);
    const heldMeet = this.isHeldMeet(answer.kind, path, entry);
    const readsDraft = answer.kind === "take" || answer.kind === "create" || answer.kind === "merge" || heldMeet;
    if (!readsDraft && !["offer", "settle", "restore", "end-own"].includes(answer.kind)) {
      if (answer.kind === "send") this.readyToSend.add(path);
      if (canDropOffer) this.offers.drop(path);
      this.clearUnsaved(path);
      return false;
    }
    if (answer.kind === "end-own" && inboundWillHandle) {
      if (canDropOffer) this.offers.drop(path);
      this.clearUnsaved(path);
      return false;
    }
    if (answer.kind === "create" && draft !== null && this.failedCreates.get(path) === draftFailureTag(draft)) {
      this.clearUnsaved(path);
      return false;
    }
    if (readsDraft && isSkippableDraftMerge(answer.kind, path, entry, draft?.blob ?? null, (p, b) => this.told(p, b), (p, s) => this.holds.isEditHeld(p, s), this.cleanMerges)) {
      return false;
    }
    if (readsDraft && (this.draftsDeferred.has(path) || this.draftOps >= DRAFTS_PER_PASS || (this.batchOutage && draft !== null && this.draftOf(draft) === null))) {
      this.cut = true;
      this.chunkCutPaths.add(path);
      return false;
    }
    const left = await this.leftAlone(looked, path);
    if (!this.ctx.current()) return false;
    if (left !== null) {
      if (left === "unsaved") this.deferUnsaved(path);
      else this.clearUnsaved(path);
      return false;
    }
    this.clearUnsaved(path);
    if (answer.kind === "offer") {
      if (!facts.present && this.caseIndex.collision(path) !== null) return false;
      if (memo !== undefined && same !== undefined && repoSha !== undefined && same.base === repoSha && isClean(facts)) this.endedMemo.delete(path);
      this.offers.offer(path, looked.drafts?.byPath.get(path) ?? draft);
      return false;
    }
    if (canDropOffer) this.offers.drop(path, { keepAccepted: readsDraft && draft !== null });
    if (answer.kind === "create" && this.caseIndex.collision(path) !== null) {
      this.holdCaseCollision(path, draft?.blob ?? draft?.branch ?? "");
      return false;
    }
    const batched = (["settle", "restore", "end-own"].includes(answer.kind) && this.mainOf(path) !== null) || (draft !== null && readsDraft && (this.draftOf(draft) !== null || this.prefetchedDrafts.has(path)));
    if (!this.ready(path, !batched)) return false;
    if (readsDraft) this.draftOps++;
    await yieldQuiet(this.ctx);
    if (!this.ctx.current()) return false;
    try {
      switch (answer.kind) {
        case "take":
          return await this.take(path, doc, looked, draft!, knownMine);
        case "create":
          return await this.create(path, doc, looked, draft!);
        case "merge":
        case "meet":
          return await this.mergeOrClassify(path, doc, looked, draft!, knownMine);
        default:
          return await this.end(path, doc, looked, answer.kind as "settle" | "restore" | "end-own", ended === "discarded", false, { closedByMe, ...(closedMeta ? { closedMeta } : {}) });
      }
    } catch {
      this.ctx.activity.notWritten(path);
      ports.diagnose("a draft could not be brought into a note");
      if (answer.kind === "create" && draft !== null) this.failCreate(path, draft, false);
      else this.wait(path);
      return false;
    }
  }

  private readonly closedNow: string[] = [];

  private isAlreadyDeleted(path: string): boolean {
    return this.ctx.isLiveDeleted?.(path) === true || this.ctx.state.data.heldWhy?.[path] === "deleted" || this.ctx.state.data.deletedAt?.[path] !== undefined;
  }

  private async keepClosed(looked: Looked, path: string, doc: DocumentRef, closedMeta?: { pr?: string; blob?: string }): Promise<boolean> {
    const gone = this.isAlreadyDeleted(path) ? true : await this.deletes.ask(path, doc);
    if (!this.ctx.current()) return false;
    if (gone === "unknown") {
      this.wait(path);
      return false;
    }
    this.seenDrafts.delete(path);
    this.heardEndPaths.delete(path);
    this.ctx.ports.agreed(path, null);
    this.ctx.clearOwnBlobs?.(path);
    if (gone === null && this.holds.holdClosedElsewhere(looked, path, closedMeta)) this.closedNow.push(path);
    if (gone !== null && gone !== true && !looked.repo.has(path) && this.ctx.state.data.seen?.[path] === undefined && this.ctx.ports.vault.exists(path)) this.deletes.keep(looked, path, gone.deletedAt);
    this.settled(path);
    return false;
  }

  private tellClosed(): void {
    tellClosedElsewhere(this.closedNow.splice(0), this.looked, this.ctx.ports, this.ctx.notices);
  }

  private needsAttachments(path: string, draft: Draft): boolean {
    const done = this.attachmentsFor.get(path);
    return this.ctx.ports.bringAttachments !== undefined && draft.blob !== null && !(done?.blob === draft.blob && done.replaced);
  }

  private attachments(path: string, doc: DocumentRef, draft: Draft, replace = true, knownText?: string): Promise<void> {
    const run = () => syncDraftAttachments({ path, doc, draft, replace, ...(knownText !== undefined ? { knownText } : {}), ports: this.ctx.ports, attachmentsFor: this.attachmentsFor, attachmentWaits: this.attachmentWaits, waitsMs: UNLEVEL_ENDED_WAITS_MS, isCurrent: () => this.ctx.current(), stepWait: stepBackoff, onWakeUntil: (until, now) => this.wake.until(until, now) });
    if (this.chunkAttachments !== null) {
      this.chunkAttachments.push(run);
      return Promise.resolve();
    }
    return run();
  }

  noteInitial(looked: Looked): void { if (looked.drafts) { this.offers.noteInitial(looked, looked.drafts); this.renames.publishMoving(looked); } }
  policyFor(path: string, draft: Pick<Draft, "blob">): StayDrafts { return this.offers.policyFor(path, draft); }
  offered(): readonly string[] { return this.offers.offered(); }
  addAllOffered(): void { this.offers.addAll(); }
  livened(isLive: (path: string) => boolean): void { this.offers.livened(isLive); }
  addNow(looked: Looked, path: string): Promise<void> { this.looked = looked; return this.settleNow(path); }
  private writeText(path: string, mine: string, target: string, options: { confirmed?: boolean; notifyOnFail?: boolean } = {}): Promise<{ ok: true; text: string; changed: boolean } | { ok: false }> {
    return writeDraftText(this.ctx.ports, this.ctx.activity, path, mine, target, (one) => this.wait(one), {
      ...options,
      looked: this.looked,
    });
  }

  private async readDraft(path: string, doc: DocumentRef, draft: Draft, forCreate = false): Promise<Extract<BranchFile, { kind: "file" }> | null> {
    const together = this.draftOf(draft);
    const prefetched = together === null ? this.prefetchedDrafts.get(path) : undefined;
    if (prefetched !== undefined) this.prefetchedDrafts.delete(path);
    if (together === null) this.reads++;
    const there = together ?? prefetched ?? (await this.ctx.ports.draftFile(doc, draft.branch));
    if (!this.ctx.current()) return null;
    return acceptReadDraft({ path, draft, there, forCreate, minePolicy: this.policyFor(path, draft) === "mine", failedCreates: this.failedCreates, waiting: this.waiting, wait: (p) => this.wait(p), settled: (p) => this.settled(p), onSettledFail: () => { this.progressed = true; this.holds.noteChanged(); } });
  }

  private take(path: string, doc: DocumentRef, looked: Looked, draft: Draft, knownMine?: string): Promise<boolean> {
    return runDraftTake({ path, doc, looked, draft, ...(knownMine !== undefined ? { knownMine } : {}), ports: this.ctx.ports, readDraft: (p, d, dr) => this.readDraft(p, d, dr), writeText: (p, m, t) => this.writeText(p, m, t), baseFor: (taken) => this.starts.baseFor(taken), agreeDraft: (p, e, a) => this.agreeDraft(p, e, a), wait: (p) => this.wait(p), settled: (p) => this.settled(p), clearConflict: (p) => this.clearConflict(p), ...(this.ctx.onResolved ? { onResolved: (p: string) => this.ctx.onResolved!(p) } : {}), attachments: (p, d, dr, r, k) => this.attachments(p, d, dr, r, k) });
  }

  private create(path: string, doc: DocumentRef, looked: Looked, draft: Draft): Promise<boolean> {
    const permit = this.renames.permitNew(looked, path, draft);
    if (permit === null) return Promise.resolve(false);
    return runDraftCreate({ path, doc, draft, permit, created: () => (draft.renamedFrom !== undefined && this.ctx.ports.vault.exists(draft.renamedFrom) && this.ctx.ports.copied?.(draft.renamedFrom, path), this.renames.tellSiblingRename(looked, path, draft)), ports: this.ctx.ports, activity: this.ctx.activity, state: this.ctx.state, caseIndex: this.caseIndex, awaiting: this.awaiting, readDraft: (p, d, dr) => this.readDraft(p, d, dr, true), holdCaseCollision: (p, k) => this.holdCaseCollision(p, k), failCreate: (p, dr) => this.failCreate(p, dr, false), wait: (p) => this.wait(p), settled: (p) => this.settled(p), attachments: (p, d, dr, r, k) => this.attachments(p, d, dr, r, k) });
  }

  private readBase(path: string, doc: DocumentRef, entry: Pick<CacheEntry, "sent" | "base"> | undefined, draft: Pick<Draft, "branch" | "prNumber" | "inGroup">, countRead = false): Promise<string | null> {
    return readDraftMergeBase(this.ctx.ports, path, doc, entry, draft, countRead ? () => void this.reads++ : undefined);
  }

  private mergeOrClassify(path: string, doc: DocumentRef, looked: Looked, draft: Draft, knownMine?: string): Promise<boolean> {
    return runDraftMergeOrClassify({ path, doc, looked, draft, ...(knownMine !== undefined ? { knownMine } : {}), ports: this.ctx.ports, holds: this.holds, cleanMerges: this.cleanMerges, baseWaits: this.baseWaits, isCurrent: () => this.ctx.current(), told: (p, b) => this.told(p, b), readDraft: (p, d, dr) => this.readDraft(p, d, dr), resolveBase: (p, d, e, dr, c) => resolveDraftMergeBase(this.ctx.ports, p, d, e, dr, c ? () => void this.reads++ : undefined, true), writeText: (p, m, t) => this.writeText(p, m, t), agreeDraft: (p, e, a) => this.agreeDraft(p, e, a), tellConflict: (p, b) => this.tellConflict(p, b), clearConflict: (p) => this.clearConflict(p), wait: (p, ms) => this.wait(p, ms), settled: (p) => this.settled(p), markProgressed: () => void (this.progressed = true), markRescan: () => void (this.rescan = true), ...(this.ctx.onResolved ? { onResolved: (p: string) => this.ctx.onResolved!(p) } : {}), attachments: (p, d, dr) => this.attachments(p, d, dr) });
  }

  private end(path: string, doc: DocumentRef, looked: Looked, kind: "settle" | "restore" | "end-own", discarded: boolean, choose = false, meta?: { closedByMe?: boolean; closedMeta?: { pr?: string; blob?: string } }): Promise<boolean> {
    return runDraftEnd({ path, doc, looked, kind, discarded, ...(meta?.closedByMe ? { closedByMe: true } : {}), ...(meta?.closedMeta ? { closedMeta: meta.closedMeta } : {}), choose, ports: this.ctx.ports, state: this.ctx.state, holds: this.holds, renames: this.renames, deletes: this.deletes, endedMemo: this.endedMemo, signal: this.abort.signal, isCurrent: () => this.ctx.current(), mainOf: (p) => this.mainOf(p), spendRead: () => void this.reads++, wait: (p) => this.wait(p), waitEnd: (p) => this.waitEnd(p), tellConflict: (p, b) => this.tellConflict(p, b), writeText: (p, m, t, o) => this.writeText(p, m, t, o), ...(this.ctx.clearOwnBlobs ? { clearOwnBlobs: (p: string) => this.ctx.clearOwnBlobs!(p) } : {}), isLiveDeleted: (p) => this.isAlreadyDeleted(p), settled: (p) => this.settled(p), forgetSeen: (p) => { this.seenDrafts.delete(p); this.heardEndPaths.delete(p); }, clearConflict: (p) => this.clearConflict(p), ...(this.ctx.onResolved ? { onResolved: (p: string) => this.ctx.onResolved!(p) } : {}), markRescan: () => void (this.rescan = true) });
  }

  private settleNow(path: string): Promise<void> {
    this.offers.drop(path, { keepTold: true });
    if (!this.ctx.current() || this.deciding.has(path)) return Promise.resolve();
    const looked = this.looked;
    if (!looked) {
      this.ctx.ports.notify(CHOOSE_UNREADABLE);
      this.ctx.ports.lookAgain();
      return Promise.resolve();
    }
    const draft = this.needsEndedReconcile(looked, path) ? undefined : looked.drafts?.byPath.get(path);
    const doc = this.ctx.ports.documentFor(path);
    if (!doc || (!draft && looked.files.get(path)?.sent === undefined && !this.endedMemo.has(path))) {
      this.clearConflict(path);
      this.ctx.onResolved?.(path);
      this.ctx.ports.notify(CHOOSE_MATCHED);
      this.ctx.ports.lookAgain();
      return Promise.resolve();
    }
    this.deciding.add(path);
    this.queue = this.queue.then(async () => {
      try {
        await runSettleDraftNow({ path, doc, draft, looked, ports: this.ctx.ports, signal: this.abort.signal, isCurrent: () => this.ctx.current(), isRemoteRoom: (p, sha) => this.isRemoteRoom(p, sha), endOwn: (p, d, l) => this.end(p, d, l, "end-own", false, true), readBase: (p, d, e, dr) => this.readBase(p, d, e, dr), writeText: (p, m, t) => this.writeText(p, m, t, { confirmed: true, notifyOnFail: true }), baseFor: (taken) => this.starts.baseFor(taken), agreeDraft: (p, e, a) => this.agreeDraft(p, e, a), clearConflict: (p) => this.clearConflict(p), ...(this.ctx.onResolved ? { onResolved: (p: string) => this.ctx.onResolved!(p) } : {}) });
      } finally { this.deciding.delete(path); }
    });
    return this.queue;
  }
}
