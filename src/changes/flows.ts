import { changesBetween } from "../disk/merge";
import { stripBom, toLf } from "../disk/line-endings";
import { BURST_FROM } from "./burst";
import type { Shown } from "../disk/regions";
import { type DocumentRef, noteName, uniqueNoteName, pathKind } from "../mapping";
import { GITHUB_RECONNECT_CODE } from "../auth/errors";
import type { MainFile } from "../auth/git-copy";
import { DELETED_WORDS } from "../deleted-words";
import { deletedAtOf, isLostAnswerResult, MAIN_MOVED, type ReviewApi, reviewIsOpen, type Reviewer, type StepResult } from "../review/review-api";
import {
  couldntDeleteTitle,
  deletedPublishSentence,
  deletedWords,
  type ItemOutcome,
  NOT_EVERYTHING_WENT_THROUGH,
  outcomeLine,
  outcomesDescription,
  canMoveBackToDraft,
  COULD_NOT_PUBLISH,
  COULDNT_FINISH,
  MOVE_BACK_FAILED,
  openCommentsWarning,
  setOpenCommentsWarning,
  MOVED_BACK,
  parsePlanLimitUpgrade,
  type PlanLimitDetail,
  planLimitModalCopy,
  publishConfirm,
  type ChangesRequestedConfirmNote,
  canOverrideChangesRequested,
  changesRequestedPublishConfirm,
  changesRequestedReviewersOf,
  type PublishLimitDetail,
  publishLimitFromQuota,
  publishLimitModalCopy,
  publishQuotaRemaining,
  publishQuotaSentence,
  BUSY_WORDS,
  LOST_ANSWER_DESCRIPTION,
  LOST_ANSWER_TITLE,
  type PrInfo,
  documentsIn,
  setPublishConfirm,
  submitReviewsWords,
  SUBMIT_FAILED,
  SUBMITTED_TITLE,
  submittedDescription,
  type CatchUpPreview,
  ASK_REVIEW_FAILED,
  type GroupPlan,
  groupPublishWords,
  unitKey,
  unitLabel,
  unitsWords,
  asksBeforeSeparate,
  isGroupBranch,
  newSeparateReviews,
  SEPARATE_ASK,
  ATTACHMENT_WORDS,
  type OperationHandle,
  type OperationSource,
  type PauseCause,
} from "../shared/review-flow";
import { watchActiveNote } from "./active-abort";
import { LostAnswers } from "./lost-answers";
import { ATTACHMENT_LATER, ATTACHMENT_NOT_SENT, ATTACHMENTS_SAID, attachmentName, toldOf } from "./attachment-memory";
import { carriesAttachments } from "./attachment-links";
import { gitBlobShaOfText, isTextOfBytes } from "./blob-sha";
import { AutoCommitFlows, type FileRow, type SendOptions } from "./auto-commit";
import { type Behind, behindOf, type BranchHead, deletedOnGitHub, lastMatched, levelWith, sameAsVault, sendThroughBranch } from "./branch-send";
import { type CatchUpAsked, CatchUpFlows } from "./catch-up-flows";
import { attachmentAnswer, attachmentEntry, attachmentsToCarry, INLINE_ATTACHMENT_MAX_RAW, nameAttachments, type NamedAttachment, uploadOneAttachment } from "./attachment-send";
import { linksKeptWords, MoveFlows, obsidianDeleteNoun } from "./move-flows";
import { PublishFlows } from "./publish-flows";
import { ADD_REVIEWER_BEFORE_SUBMIT, ADD_REVIEWER_HERE, CHANGES_VIEW, DELETE_CONFIRM, DELETE_HELD_BACK, GONE_FROM_VAULT, partialReview, PUBLISHED_HERE, readOnlyRepo, REVIEW_REQUESTED_HERE, NOT_LIVE, STAGE_REVIEWER_BUTTON, STAGE_REVIEWER_TITLE } from "../review/words";
import { alreadyPublishedWords, type AutoCommit, type AutoCommitOutcome, type Carried, DELETED_ON_GITHUB, failure, isDenied, isLimited, mapLimit, MOVED_AGAIN, MOVED_ATTEMPTS, names, NO_CHANGE_TITLE, noChangeWords, REVIEW_UNCHECKED, REVIEW_UNCHECKED_TITLE, type Sent, transientFailure, UNREADABLE } from "./flow-helpers";
import { type GroupChange, GroupFlows, groupableRows } from "./group-flows";
import { GroupSettle, type SettleMode } from "./group-settle";
import { Claims, DISCARD_CLAIM } from "./claims";
import { Discard } from "./discard";
import { StopReview } from "./stop-review";
import { ApproveFlows } from "./approve";
import { MemberSync } from "./member-sync";
import { mergedWith } from "./note-merge";
import { inRepoEndings } from "./repo-endings";
import { asGitHubWrites } from "./base-as-github";
import { SentMemory } from "./sent-memory";
import { writeCost } from "./write-cost";
import { CHECKING_WORDS, closedHeldDraftReviewWords, closedReviewWords, couldntSaveHeldWords, heldSaveNeedsChoiceWords, RENAMING_WORDS } from "./words";
import { withoutNameHeld } from "./name-hold";
import { RenameMover } from "./rename-move";
import { type ChangeRow, ChangesModel, type Doing, draftEntry, type Looked } from "./model";
import { specFromDoing, withHandleModalConfirm, withModalConfirm } from "../status/op-wiring";
import type { StatusRunning } from "../shared/status-panel";
import type { SendHooks } from "../stay/types";
import { type ReadBackDeps, ReadBacks, reviewHolds } from "./read-back";
import type { AttachmentQuery, Dialogs, FlowDeps } from "./flow-deps";
import type { ChangesContext } from "../review/words";
import type { VaultFile } from "./vault-state";
import { readSince, type SinceView } from "./vault-since";
import { isAnotherAuthor } from "./review-owner";
import { DraftDeleteController } from "./draft-delete-controller";
import { closeOneRetiredDraft, type DraftCloseHooks } from "./draft-lifecycle";

const READS: ReadonlySet<string> = new Set(["status", "groups", "mergePreview", "catchUpPreview", "reviewers", "movesKnown"]);
const SAVE_HELD_KIND: string = "save-held";
const saveHeldDoing = (paths: readonly string[]): Doing => ({ words: "Saving…", paths, kind: SAVE_HELD_KIND as StatusRunning });
const laterBy = (fn: () => void, ms: number): (() => void) => {
  const id = window.setTimeout(fn, ms);
  return () => window.clearTimeout(id);
};

export type Since = { kind: "same" } | { kind: "unreadable" } | { kind: "gone" } | { kind: "changes"; shown: Shown[] };

export type { AutoCommit, AutoCommitOutcome };

const refusedAttachment = (result: StepResult): boolean => !result.ok && [400, 409, 413, 415, 422].includes(result.status);

const attachmentWhy = (why: "exists" | "changed"): string => (why === "changed" ? "it was changed by someone else in the unpublished changes, so yours was not sent. Yours is still in your vault" : "a different file with that name is already on GitHub");

function attachmentRefusal(result: StepResult): string {
  if (result.ok) return "";
  if (result.code === "file_changed") return attachmentWhy("changed");
  if (result.code === "file_exists") return attachmentWhy("exists");
  if (result.status === 413) return ATTACHMENT_WORDS.tooLarge;
  return "it is not a file specgit can store";
}

function attachmentNotSent(result: StepResult): { why: string; server?: true } {
  if (!result.ok && (result.code === "file_exists" || result.code === "file_changed" || result.status === 413)) return { why: attachmentRefusal(result) };
  return { why: failure(result as Extract<StepResult, { ok: false }>, ATTACHMENT_NOT_SENT), server: true };
}

export interface SubmitPlan {
  key: string;
  title: string;
  names: string;
  reviews: string | null;
  warning: string | null;
  pickReviewer: () => Promise<Reviewer | null>;
  submit: (reviewers: readonly Reviewer[]) => Promise<boolean>;
  stale: () => boolean;
}

export class ChangesFlows {
  private readonly uploaded = new Map<string, string | null>();
  private readonly approvedCreateOvers = new Map<string, number>();
  private stayOnCheck: (() => boolean) | null = null;
  private onDoomedClosed: ((path: string) => void) | null = null;
  private readonly deletes: DraftDeleteController;
  private readonly saveHeldQueue: Array<{ path: string; promise: Promise<boolean>; resolve: (ok: boolean) => void }> = [];
  private activeSaveHeld: { path: string; promise: Promise<boolean> } | null = null;
  private activeSaveHeldHandle: OperationHandle | null = null;
  private drainingSaveHeld = false;

  private readonly deps: FlowDeps;
  private readonly busyHandles = new Set<OperationHandle>();
  private activeBusy = 0;
  private lostAnswers = 0;
  private readonly lostSteps: LostAnswers;
  private readonly stopOnline: () => void;
  private lostSeen = 0;
  private refusals = 0;
  private readonly stopOps: () => void;

  private readonly meter = { writes: 0 };
  private readonly groups: GroupFlows;
  private readonly settling: GroupSettle;
  private readonly members: MemberSync;
  private readonly settleSync: MemberSync;
  private readonly memory: SentMemory;
  private readonly catchUps: CatchUpFlows;
  private readonly publishing: PublishFlows;
  private readonly moving: MoveFlows;
  private readonly discarding: Discard;
  private readonly claims = new Claims(() => this.deps.model.redraw());
  private readonly stopping: StopReview;
  private readonly approving: ApproveFlows;
  private readonly auto: AutoCommitFlows;
  private readonly renames: RenameMover<{ sent: string | null; sentTo: ReturnType<ChangesModel["sentTo"]>; agreed: string | undefined }>;
  private readonly heldSent = new Map<string, { sent: string; sentTo: ReturnType<ChangesModel["sentTo"]>; agreed: string | undefined }>();

  constructor(deps: FlowDeps) {
    this.deps = { ...deps, review: this.watched(deps.review, deps.model) };
    this.memory = new SentMemory({ deps: this.deps, model: this.deps.model }, undefined, deps.sentText);
    this.catchUps = new CatchUpFlows({ deps: this.deps, model: this.deps.model, memory: this.memory, busy: (work, doing, opts) => this.busy(work, doing, opts), alert: (options) => this.alert(options), send: (row, options) => this.send(row, options), syncMember: (row) => this.settleSync.syncAll([row], "this group"), stayOn: () => this.stayOnCheck?.() === true, inReviewOfSomeoneElse: (row) => this.inReviewOfSomeoneElse(row), discard: (rows) => this.discard(rows) });
    this.moving = new MoveFlows(this.deps);
    this.publishing = new PublishFlows({
      deps: this.deps,
      sendUnit: (row) => this.sendUnit(row),
      alert: (options, handle) => this.alert(options, handle),
      refusal: (result, doc, fallback) => this.refusal(result, doc, fallback),
      publishLimit: (detail, handle) => this.showPublishLimit(detail, {}, 1, handle),
      planLimit: (detail, handle) => this.showPlanLimit(detail, handle),
      quotaChanged: () => void this.model.refresh({ fresh: true }),
    });
    this.discarding = new Discard({
      deps: this.deps,
      model: this.deps.model,
      memory: this.memory,
      busy: (work, doing) => this.busy(work, doing),
      alert: (options) => this.alert(options),
      readReviews: (files) => this.readReviews(files),
      readReviewsFromMap: (files) => this.readReviewsFromMap(files),
      inReviewOfSomeoneElse: (row) => this.inReviewOfSomeoneElse(row),
      closeReviews: (rows, step, expectPr) => this.closeReviews(rows, step, expectPr),
      suppressLocalDelete: (path, run, trashed) => this.deletes.suppressLocalDelete(path, run, trashed),
      stayOn: () => (this.stayOnCheck !== null ? this.stayOnCheck() : true),
    });
    this.stopping = new StopReview({
      deps: this.deps,
      model: this.deps.model,
      busy: (work, doing) => this.busy(work, doing),
      alert: (options) => this.alert(options),
      readReviews: (files) => this.readReviews(files),
      closeReviews: (rows, step) => this.closeReviews(rows, step),
      forget: (path) => {
        this.uploaded.clear();
        this.memory.forget(path);
      },
    });
    this.approving = new ApproveFlows({
      deps: this.deps,
      readUnits: (asked) => this.readUnits(asked),
      filesOf: (unit) => this.filesOf(unit),
      busy: (work, doing) => this.busy(work, doing),
      alert: (options) => this.alert(options),
      refusal: (result, doc, fallback) => this.refusal(result, doc, fallback),
    });
    this.members = new MemberSync({ deps: this.deps, backs: this.backs, memory: this.memory, send: (row) => this.send(row, { afresh: true }) });
    this.settleSync = new MemberSync({ deps: this.deps, backs: this.backs, memory: this.memory, levelWithMain: false, send: (row) => this.send(row, { toReview: true, afresh: true }) });
    this.groups = new GroupFlows({
      deps: this.deps,
      model: this.deps.model,
      backs: this.backs,
      meter: this.meter,
      busy: (work, doing, opts) => this.busy(work, doing, opts),
      alert: (options) => this.alert(options),
      syncAll: (rows, group) => this.members.syncAll(rows, group),
      memory: this.memory,
      takeBranchText: (row) => this.members.takeBranchText(row),
    });
    this.settling = new GroupSettle({ deps: this.deps, model: this.deps.model, catchUps: this.catchUps, busy: (work, doing, opts) => this.busy(work, doing, opts) });
    this.deletes = new DraftDeleteController({
      deps: () => this.deps,
      stayOn: () => this.stayOnCheck?.() === true,
      isPausedOffline: (path) => this.deps.isPausedOffline?.(path) === true,
      hooks: () => this.draftCloseHooks(),
      snapshotText: (path) => this.deps.model.snapshotText(path),
      sentRecord: (path) => this.memory.get(path),
      restoreSentRecord: (path, record) => this.memory.restore(path, record),
      forgetMemory: (path) => this.memory.forget(path),
      resaveAfterUndo: async (row) => {
        await this.send(row, { afresh: true });
      },
    });
    this.deps.model.setOnLocalCreate((path, fromRename) => this.deletes.onLocalCreate(path, fromRename));
    this.renames = new RenameMover({
      rename: (from, to) => deps.review.rename(from, to),
      status: (doc) => deps.review.status(doc),
      documentFor: (path) => this.deps.documentFor(path),
      fileAt: (path) => this.deps.fileAt?.(path) ?? null,
      isSavingDraft: (path) => this.deps.model.isSavingDraft(path),
      othersHere: (path) => this.deps.othersHere(path),
      toast: (words) => this.deps.dialogs.toast(words),
      scheduleTimer: (fn, ms) => (this.deps.scheduleTimer ?? laterBy)(fn, ms),
      now: () => this.deps.now?.() ?? Date.now(),
      learn: (path, review) => this.deps.model.learn(path, review),
      run: (paths, work) => this.busy(work, { words: RENAMING_WORDS, paths, source: "stay", opKind: "custom" }),
      hold: (path) => this.heldSent.get(path) ?? { sent: this.deps.model.sentSha(path), sentTo: this.deps.model.sentTo(path), agreed: this.deps.model.cacheEntry(path)?.agreed },
      settled: (from, to, held) => {
        const doomed = this.deps.model.doomedDraftFor(from)?.doomed ?? null;
        this.deps.model.noteInboundDraftRename(from, to);
        this.deps.model.retireDraftSource(from, doomed);
        if (held?.sent) this.heldSent.set(to, { sent: held.sent, sentTo: held.sentTo, agreed: held.agreed });
        this.carrySent();
      },
      fallBack: (_from, to) => this.flushSupersededIfReady(to),
    });
    this.lostSteps = new LostAnswers({
      review: () => this.deps.review,
      documentFor: (path) => this.deps.documentFor(path),
      currentName: (path) => this.renames.currentName(path),
      readText: (path) => this.deps.readText(path),
      gitFile: (doc) => this.deps.gitFile(doc),
      now: () => this.deps.now?.() ?? Date.now(),
      pause: (ms) => this.deps.pause?.(ms) ?? new Promise((resolve) => window.setTimeout(resolve, ms)),
      signedIn: () => this.deps.signedIn?.() !== false,
      rows: (path) => this.model.state().rows.filter((row) => row.change.path === path),
      dialogs: this.deps.dialogs,
      submit: (rows, reviewers) => this.submit(rows, reviewers),
      publish: (rows) => this.publish(rows),
      refresh: () => void this.model.refresh({ fresh: true }),
    });
    let wasOffline = false;
    this.stopOnline = this.deps.model.subscribe(() => {
      const offline = this.deps.model.offline();
      if (wasOffline && !offline) this.lostSteps.reconnected();
      wasOffline = offline;
    });
    this.deps.model.setOnLocalMove((from, to, facts) => {
      if (this.deps.isPausedOffline?.(from) === true || this.deps.isPausedOffline?.(to) === true) return;
      if (facts.live || (facts.draft && this.stayOnCheck?.() === true) || this.renames.isMoving(from)) this.renames.queue(from, to, facts.live);
    });
    this.deps.model.setOnLocalRename((_oldPath, newPath) => this.flushSupersededIfReady(newPath));
    this.deps.model.setIsRestoringUndo((path) => this.deletes.isRestoringUndo(path));
    this.auto = new AutoCommitFlows({
      deps: this.deps,
      model: this.deps.model,
      backs: this.backs,
      memory: this.memory,
      meter: this.meter,
      goneAt: this.goneAt,
      isClosingDeletedDraft: (path) => this.deletes.isClosing(path),
      hasApprovedCreateOver: (path) => this.approvedCreateOverFor(path) !== null,
      sendOnce: (row, options) => this.sendOnce(row, options),
      sendAttachmentsAlone: (row, deps) => this.sendAttachmentsAlone(row, deps, false, { onlyMine: true, branch: row.review?.reviewBranch ?? null }),
    });
    this.deps.model.onLooked((looked) => {
      if (!looked) return;
      if (looked.drafts) this.renames.forgetPassed(looked.drafts.byPath);
      this.carrySent();
      this.flushReadySuperseded(looked);
      if (this.deletes.hasPendingSupersededRetries()) void this.deletes.retrySuperseded();
      this.deletes.checkLateRenames();
      const lateRetired = this.deps.model.takeLateRetiredCloses();
      if (lateRetired.length > 0) void this.deletes.closeLateRetired(lateRetired);
      if (this.stayOnCheck?.() === true && this.deps.model.readyLiveDeletes().size > 0) void this.deletes.closeReadyLiveDeletes();
    });
    this.stopOps = this.deps.model.operations.subscribe(() => {
      if (!this.drainingSaveHeld && this.saveHeldQueue.length > 0 && this.canDrainAnySaveHeld()) void this.drainSaveHeldQueue();
    });
  }

  dispose(): void {
    this.lostSteps.stop();
    this.stopOnline();
    this.stopOps();
    this.deletes.dispose();
  }

  bindStayOn(fn: () => boolean): void {
    this.stayOnCheck = fn;
    this.deps.model.setStayOnCheck(fn);
  }

  bindDoomedClosed(fn: (path: string) => void): void {
    this.onDoomedClosed = fn;
  }

  noteLocalDelete(path: string, snapshot?: string): void {
    this.deps.model.noteDeleted(path);
    this.deletes.noteLocalDelete(path, snapshot);
  }

  isMovingRename(path: string): boolean {
    return this.renames.isMoving(path);
  }

  currentName(path: string): string {
    return this.renames.currentName(path);
  }

  isMovedTo(path: string): boolean {
    return this.renames.isMovedTo(path);
  }

  isMovedAway(path: string): boolean {
    return this.renames.isMovedAway(path);
  }

  get moves(): Pick<RenameMover<unknown>, "settled" | "cameBack" | "joinedNote"> {
    return this.renames;
  }

  renameOutcome(from: string): Promise<boolean> | null {
    return this.renames.outcomeOf(from);
  }

  private carrySent(): void {
    for (const [path, held] of this.heldSent) {
      if (this.deps.vault.exists(path) && this.deps.model.cacheEntry(path) === null) continue;
      this.heldSent.delete(path);
      if (this.deps.vault.exists(path) && this.deps.model.sentSha(path) === null) this.deps.model.learnSent(path, held.sent, held.sentTo, held.agreed === undefined ? {} : { agreed: held.agreed });
    }
  }

  private flushSupersededIfReady(target: string, looked?: Looked): void {
    if (this.renames.isMoving(target) || this.deps.model.draftRenameSources(target).length === 0) return;
    if (!this.deps.vault.exists(target)) return;
    const entry = looked ? looked.files.get(target) : (this.deps.model.cacheEntry(target) ?? undefined);
    const rowReview = this.deps.model.row(target)?.review ?? null;
    const hasOpenDraft =
      looked?.drafts?.byPath.has(target) === true ||
      this.deps.model.draftFor(target) !== undefined ||
      (rowReview !== null && reviewIsOpen(rowReview));
    const hasSent = entry?.sent !== undefined;
    if (hasOpenDraft || hasSent || this.deps.model.hasRepoFile(target)) {
      void this.deletes.closeSupersededFor(target, this.deps);
    }
  }

  private flushReadySuperseded(looked: Looked): void {
    for (const target of this.deps.model.pendingDraftRenames().keys()) {
      this.flushSupersededIfReady(target, looked);
    }
  }

  private draftCloseHooks(): DraftCloseHooks {
    return {
      clearUploaded: () => this.uploaded.clear(),
      forgetMemory: (path) => {
        this.memory.forget(path);
        this.onDoomedClosed?.(path);
      },
    };
  }

  private watched(review: ReviewApi, model: ChangesModel): ReviewApi {
    const lost = (key: string, args: readonly unknown[]): void => {
      this.lostAnswers += 1;
      if (key === "share" || key === "requestReview" || key === "publish") this.lostSteps.note(args[0] as DocumentRef, { reviewers: key === "requestReview" ? (args[1] as readonly string[]) : [], ...(key === "publish" ? { mainBefore: args[2] as string | null } : {}) });
    };
    const refused = (): void => void (this.refusals += 1);
    const answered = (doc: DocumentRef, by: "publish" | "submit"): void => this.lostSteps.answered(doc, by);
    const meter = this.meter;
    return new Proxy(review, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as unknown;
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const cost = writeCost(String(key), args);
          meter.writes += cost;
          const result: unknown = await (value as (...a: unknown[]) => unknown).apply(target, args);
          if (String(key) === "moves" && result !== null && typeof result === "object") {
            const said = ((result as { body?: Record<string, unknown> | null }).body ?? {}).writes;
            if (typeof said === "number") meter.writes += said - cost;
          }
          if (result !== null && typeof result === "object" && "ok" in result) {
            if (isLostAnswerResult(result as StepResult)) lost(String(key), args);
            else if ((result as StepResult).ok === false) refused();
            else if (!READS.has(String(key))) {
              model.wroteOk();
              if (key === "share" || key === "requestReview" || key === "publish") answered(args[0] as DocumentRef, key === "publish" ? "publish" : "submit");
            }
          }
          return result;
        };
      },
    });
  }

  private async alert(options: Parameters<Dialogs["alert"]>[0], handle?: OperationHandle | null): Promise<void> {
    const during = this.activeBusy > 0;
    const unanswered = during && this.lostAnswers > this.lostSeen;
    if (unanswered) {
      this.lostSeen = this.lostAnswers;
      this.deps.dialogs.toast(LOST_ANSWER_TITLE, LOST_ANSWER_DESCRIPTION);
      void this.model.refresh({ fresh: true });
      if (this.refusals === 0) return;
    }
    const target = handle === null ? undefined : (handle ?? (this.busyHandles.size === 1 ? [...this.busyHandles][0] : undefined));
    if (target) {
      this.busyHandles.delete(target);
      target.finish();
    }
    const alertHandle = this.model.operations.registerExternal({
      kind: "custom",
      scope: "repo",
      entities: [],
      source: "user",
      phase: "confirming",
      modal: true,
    });
    try {
      return await this.deps.dialogs.alert(options);
    } finally {
      alertHandle.finish();
    }
  }

  private refusal(result: Extract<StepResult, { ok: false }>, doc: DocumentRef, fallback: string): string {
    if (isLimited(result) || result.code === GITHUB_RECONNECT_CODE) return failure(result, fallback);
    if (result.status === 401) return NOT_LIVE.revoked;
    if (this.model.readOnly()) return readOnlyRepo(doc.repo);
    if (result.code === "already_merged") return "This note is already published.";
    if (result.code === "no_review") return "There's no review of this note yet.";
    return failure(result, fallback);
  }

  private get model(): ChangesModel {
    return this.deps.model;
  }

  private async busy<T>(
    work: (handle: OperationHandle) => Promise<T>,
    doing: Doing,
    opts?: { groupId?: string; source?: OperationSource; handle?: OperationHandle },
  ): Promise<T> {
    if (this.activeBusy === 0) {
      this.lostAnswers = 0;
      this.lostSeen = 0;
      this.refusals = 0;
    }
    this.activeBusy += 1;
    const lostBefore = this.lostAnswers;
    const owned = opts?.handle ? null : this.model.operations.registerExternal(specFromDoing(doing, opts));
    const handle = opts?.handle ?? owned!;
    if (opts?.handle && doing?.words && handle.op.phase !== "confirming") handle.setLabel(doing.words);
    const press = doing?.kind === "submit" || doing?.kind === "publish" ? this.lostSteps.press(doing.kind, doing.paths) : undefined;
    const addedHandle = !this.busyHandles.has(handle);
    if (addedHandle) this.busyHandles.add(handle);
    try {
      return await work(handle);
    } finally {
      if (addedHandle) this.busyHandles.delete(handle);
      if (this.lostAnswers > Math.max(lostBefore, this.lostSeen)) {
        this.lostSeen = this.lostAnswers;
        this.deps.dialogs.toast(LOST_ANSWER_TITLE, LOST_ANSWER_DESCRIPTION);
      }
      this.activeBusy -= 1;
      const looking = press && this.lostSteps.holds(press) ? this.model.operations.registerExternal(specFromDoing(doing, { ...opts, source: "system" })) : null;
      owned?.finish();
      const announce = press ? await this.lostSteps.settle(press) : undefined;
      looking?.finish();
      if (this.activeBusy === 0) {
        this.lostAnswers = 0;
        this.lostSeen = 0;
        this.refusals = 0;
      }
      announce?.();
      void this.model.refresh({ fresh: true });
      if (!this.drainingSaveHeld && this.saveHeldQueue.length > 0 && this.canDrainAnySaveHeld()) void this.drainSaveHeldQueue();
    }
  }

  private approvedCreateOverFor(path: string): number | null {
    const mem = this.approvedCreateOvers.get(path);
    if (mem !== undefined) return mem;
    return this.deps.approvedCreateOver?.(path) ?? null;
  }

  private async send(row: ChangeRow, options: { toReview?: boolean; afresh?: boolean; createOver?: number } = {}): Promise<Sent> {
    let carried: Carried | undefined;
    for (let attempt = 1; ; attempt++) {
      const sent = await this.sendOnce(row, { ...options, carried });
      if (sent.ok || "held" in sent || !sent.moved) return sent;
      if (attempt >= MOVED_ATTEMPTS) return { ok: false, message: MOVED_AGAIN(noteName(row.change.path)) };
      carried = sent.carried;
    }
  }

  private async sendOnce(row: ChangeRow, options: SendOptions = {}): Promise<Sent> {
    const { change, doc } = row;
    const { deps, memory } = options.auto ?? { deps: this.deps, memory: this.memory };
    const name = noteName(change.path);
    if (options.quiet && this.model.groupOf(change.path) && !options.viaGroup) return { ok: false, held: true };
    if (this.model.nameHold(change.path) !== null) return { ok: false, held: true };
    if (change.kind === "deleted") return { ok: true, expectMain: null };
    if (change.kind === "renamed" && change.from && !(row.entry && (await this.reviewHoldsRename(row, change.from)))) return options.toReview ? { ok: false, message: COULDNT_FINISH } : this.sendRename(row, change.from, options.quiet === true);
    const text = await deps.readText(change.path);
    if (text === null) return { ok: false, message: COULDNT_FINISH };
    const main: MainFile = options.toReview ? { kind: "absent" } : await deps.gitFile(doc);
    if (main.kind === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(name) };
    const requestedCreateOver = options.createOver ?? this.approvedCreateOverFor(change.path);
    if (!options.toReview && requestedCreateOver === null && deletedOnGitHub(row, main)) return options.quiet ? { ok: false, held: true } : { ok: false, message: DELETED_ON_GITHUB(name) };
    const closingPrevDoomed = main.kind === "absent" && this.deletes.isClosing(change.path);
    if (main.kind === "absent" && deps.model.hasDoomedDraft(change.path) && !closingPrevDoomed) {
      const closedPrev = await this.deletes.closeDoomed(change.path, deps, { allowArmed: true });
      if (closedPrev.outcome === "retry") return { ok: false, unreadable: true, message: UNREADABLE(name) };
    }
    const resumingCreateOver = requestedCreateOver !== null && main.kind === "absent" && !options.toReview;
    if (options.quiet && (options.toReview || (options.edit && !resumingCreateOver))) {
      if (options.edit && (main.kind !== "file" || !lastMatched(row, main))) return { ok: false, held: true };
    } else if (options.quiet) {
      if (main.kind === "file") return { ok: false, held: true };
      if (!closingPrevDoomed) {
        const existing = await deps.review.status(doc);
        if (existing === null) return { ok: false, unreadable: true, message: UNREADABLE(name) };
        if (reviewIsOpen(existing)) return this.alreadyThere(change.path, doc, existing, text, memory);
      }
    }
    const branch = closingPrevDoomed ? undefined : (options.quiet ? options.branch : (row.theirs?.branch ?? row.review?.reviewBranch ?? undefined));
    const found = options.found ?? (branch ? await deps.branchFile(doc, branch) : undefined);
    if (found?.kind === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(name) };
    const first = found?.kind === "file" ? found : undefined;
    const prior = options.carried?.text === text ? options.carried : undefined;
    const moved = main.kind === "file" && !lastMatched(row, main);
    let throughDraft = false;
    if (moved && first !== undefined && prior === undefined) {
      if (sameAsVault(change.path, first.text, text)) throughDraft = true;
      else {
        const sent = await memory.lastSent(row, first, branch);
        if (sent === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(name) };
        throughDraft = sent !== "never";
      }
    }
    const merging = moved && !throughDraft;
    let mine = text;
    if (main.kind === "file" && merging) {
      const made = prior ? (prior.main === main.text ? prior.body : await mergedWith(deps, row, prior.body, main.text, { kind: "known", text: prior.main })) : await mergedWith(deps, row, text, main.text);
      if (made === null) return { ok: false, held: true };
      mine = made;
    }
    return sendThroughBranch({ deps: deps, memory: memory }, row, mine, first, (body, there, levelledWith) => this.saveToReview(row, { text, body, there, main, merged: merging, levelledWith, options }), {
      branch,
      ...(merging && prior?.branch !== undefined ? { held: prior.branch } : {}),
      ...(options.stopOnBehind ? { stopOnBehind: true } : {}),
      level: options.toReview && deps.phaseOf(change.path) !== "live" ? async (mine) => levelWith(deps, row, mine, await deps.gitFile(doc)) : "level",
    });
  }

  private async nameAttachments(row: FileRow, deps: FlowDeps, query?: AttachmentQuery): Promise<{ named: Array<NamedAttachment & { key: string }>; problems: Array<{ name: string; why: string; server?: true }> }> {
    const { change, doc } = row;
    const named: Array<NamedAttachment & { key: string }> = [];
    const problems: Array<{ name: string; why: string; server?: true }> = [];
    if (!carriesAttachments(change.path)) return { named, problems };
    const used = await deps.attachments(change.path, query);
    deps.attachmentTold?.(change.path, toldOf(used));
    for (const attachment of used) {
      if ("skipped" in attachment) continue;
      const base64Of = async (): Promise<string> => (typeof attachment.base64 === "string" ? attachment.base64 : attachment.base64());
      const sha = attachment.sha ?? (await nameAttachments([{ repoPath: attachment.repoPath, base64: await base64Of() }], this.model.hashAlgorithm?.() ?? "sha1"))[0]!.sha;
      const key = `${doc.repo}\n${doc.path}\n${attachment.repoPath}\n${sha}`;
      if (this.uploaded.get(key) === (row.review?.reviewBranch ?? null)) continue;
      if (attachment.sha !== undefined && attachment.size !== undefined && attachment.size > INLINE_ATTACHMENT_MAX_RAW) {
        named.push({ repoPath: attachment.repoPath, sha, size: attachment.size, key, ...(attachment.binary ? { binary: attachment.binary } : {}), ...(attachment.expectSha === undefined ? {} : { expectSha: attachment.expectSha }) });
        continue;
      }
      const base64 = await base64Of();
      const size = attachment.size ?? Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
      named.push({ repoPath: attachment.repoPath, base64, sha, size, key, ...(attachment.binary ? { binary: attachment.binary } : {}), ...(attachment.expectSha === undefined ? {} : { expectSha: attachment.expectSha }) });
    }
    return { named, problems };
  }

  private async sendAttachmentsAlone(row: FileRow, deps: FlowDeps, onlyDue = false, query?: AttachmentQuery): Promise<Sent | null> {
    const picked = await this.nameAttachments(row, deps, query);
    const { problems } = picked;
    const named = onlyDue ? picked.named.filter((attachment) => deps.attachmentHeld?.(attachment.repoPath, attachment.sha) !== true) : picked.named;
    for (const attachment of named) {
      const { result: uploaded, sha } = await uploadOneAttachment(deps.review, row.doc, attachment, this.model.hashAlgorithm?.() ?? "sha1");
      if (!uploaded.ok) {
        const deleted = deletedAtOf(uploaded);
        if (deleted !== null) return this.gone(row.change.path, deleted);
        if (refusedAttachment(uploaded)) {
          problems.push({ name: attachmentName(attachment.repoPath), why: attachmentRefusal(uploaded) });
          continue;
        }
        const transient = transientFailure(uploaded, COULDNT_FINISH);
        if (transient !== null) return transient;
        return { ok: false, message: failure(uploaded, COULDNT_FINISH) };
      }
      const body = uploaded.body as { path?: unknown; reviewBranch?: unknown };
      if (typeof body.path === "string" && body.path !== attachment.repoPath) {
        problems.push({ name: attachmentName(attachment.repoPath), why: "The server stored this file under a different name." });
        continue;
      }
      const at = body.reviewBranch;
      this.uploaded.set(`${row.doc.repo}\n${row.doc.path}\n${attachment.repoPath}\n${sha}`, typeof at === "string" ? at : (row.review?.reviewBranch ?? null));
      deps.attachmentAgreed?.(attachment.repoPath, sha);
    }
    deps.attachmentProblems?.(row.change.path, problems);
    return null;
  }

  async sendLiveFiles(path: string): Promise<void> {
    const doc = this.deps.documentFor(path);
    if (doc === null) return;
    await this.sendAttachmentsAlone({ doc, change: { path }, review: null }, this.deps, true, { onlyMine: true });
  }

  private async saveToReview(row: ChangeRow, step: { text: string; body: string; there: BranchHead | undefined; main: MainFile; merged: boolean; levelledWith: string | null; options: SendOptions }): Promise<Sent | Behind> {
    const { change, doc } = row;
    const { deps, memory } = step.options.auto ?? { deps: this.deps, memory: this.memory };
    const { text, body, there, main, merged, levelledWith, options } = step;
    const expectMain = main.kind === "file" ? main.sha : null;
    const lenient = step.options.auto !== undefined;
    const automatic = lenient || step.options.quiet === true;
    if (!deps.vault.exists(change.path) || deps.model.isSupersededDraftSource(change.path)) {
      return automatic ? { ok: false, unreadable: true, message: GONE_FROM_VAULT } : { ok: false, message: GONE_FROM_VAULT };
    }
    const baselines: string[] = [];
    if (main.kind === "file") baselines.push(main.text);
    if (there !== undefined) baselines.push(there.text);
    const branch = there !== undefined ? null : (options.branch ?? row.review?.reviewBranch ?? null);
    deps.model.noteSavingDraft(change.path, true);
    const { named, problems } = await this.nameAttachments(row, deps, automatic ? { onlyMine: true, baselines, ...(branch !== null ? { branch } : {}) } : undefined).catch((error: unknown) => {
      deps.model.noteSavingDraft(change.path, false);
      throw error;
    });
    const probe = change.kind !== "new" || Boolean(row.review?.reviewBranch);
    const carried = probe ? new Set<NamedAttachment>() : attachmentsToCarry(named);
    const like = main.kind === "file" ? main.text : options.toReview ? there?.text : undefined;
    let onGitHub = there?.text ?? (main.kind === "file" ? main.text : undefined);
    if (onGitHub === undefined && options.toReview && pathKind(change.path) === "base") {
      const read = await deps.gitFile(doc);
      if (read.kind === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(noteName(change.path)) };
      if (read.kind === "file") onGitHub = read.text;
    }
    const written = asGitHubWrites(change.path, body, onGitHub);
    const outgoing = like === undefined ? written : inRepoEndings(written, like);
    const approvedCreateOver = options.toReview ? null : this.approvedCreateOverFor(change.path);
    const createOver = options.toReview ? null : (options.createOver ?? approvedCreateOver ?? (lenient ? null : (this.deps.deletedAt?.(change.path) ?? null)));
    const inFlightAbandon = main.kind === "absent" ? this.deletes.inFlightAbandon(change.path) : undefined;
    const hadDoomed =
      main.kind === "absent" &&
      (inFlightAbandon !== undefined || this.deletes.isClosing(change.path) || deps.model.hasDoomedDraft(change.path));
    const doomedTarget = hadDoomed ? deps.model.doomedDraftFor(change.path)?.doomed : undefined;
    const runSave = async (override?: { afresh?: true; clean?: true }): Promise<StepResult> => {
      const useClean = override?.clean === true;
      const effectiveThere = useClean ? undefined : there;
      const toExisting = useClean ? false : options.toReview === true;
      const hasReview = useClean ? false : Boolean(row.review?.reviewBranch);
      const useAfresh = override?.afresh === true || options.afresh === true || (!toExisting && (approvedCreateOver !== null || options.createOver !== undefined));
      return this.backs.save(
        row.doc,
        outgoing,
        await deps.review.save(doc, outgoing, toExisting ? undefined : expectMain, {
          toExistingReview: toExisting,
          ...(createOver === null ? {} : { createOver }),
          ...(useAfresh ? { afresh: true } : {}),
          ...(hasReview ? { hasReview: true } : {}),
          ...(effectiveThere ? { expectBranch: effectiveThere.sha } : {}),
          ...(named.length > 0 ? { attachments: named.map((attachment) => attachmentEntry(attachment, carried.has(attachment))), ...(lenient ? { attachmentsKeepGoing: true as const } : {}) } : {}),
        }),
      );
    };
    let saved: StepResult;
    try {
      saved = await runSave();
      const activeAbandon = this.deletes.inFlightAbandon(change.path) ?? inFlightAbandon;
      const doomedPr = activeAbandon?.expectPr ?? doomedTarget?.prNumber ?? null;
      const savedPr = saved.ok ? ((saved.body.pr as { number?: unknown } | null | undefined)?.number ?? null) : null;
      const hitDoomedBranch =
        hadDoomed &&
        (saved.ok
          ? doomedPr !== null
            ? savedPr === doomedPr
            : activeAbandon !== undefined || saved.body.unchanged === true
          : saved.status === 409);
      if (hitDoomedBranch) {
        let closedDoomed = false;
        deps.model.noteSavingDraft(change.path, false);
        try {
          const stillClosing = this.deletes.inFlightClose(change.path);
          if (activeAbandon) {
            closedDoomed = await activeAbandon.done;
            if (stillClosing) await stillClosing;
          } else if (stillClosing) {
            closedDoomed = (await stillClosing).outcome === "done";
          } else if (deps.model.hasDoomedDraft(change.path)) {
            closedDoomed = (await this.deletes.closeDoomed(change.path, deps, { allowArmed: true })).outcome === "done";
          } else {
            closedDoomed = true;
          }
        } finally {
          deps.model.noteSavingDraft(change.path, true);
        }
        if (!closedDoomed) {
          return { ok: false, unreadable: true, message: UNREADABLE(noteName(change.path)) };
        }
        if (!deps.vault.exists(change.path) || deps.model.isSupersededDraftSource(change.path)) {
          return automatic ? { ok: false, unreadable: true, message: GONE_FROM_VAULT } : { ok: false, message: GONE_FROM_VAULT };
        }
        saved = await runSave({ afresh: true, clean: true });
      } else if (!saved.ok && saved.status === 409 && saved.code === "conflict" && main.kind === "absent" && !options.toReview && !options.afresh && (deps.model.wasRecentlyClosedDraft(change.path) || deps.model.draftRenameSources(change.path).length > 0)) {
        saved = await runSave({ afresh: true, clean: true });
      }
    } finally {
      deps.model.noteSavingDraft(change.path, false);
    }
    if (saved.ok && createOver !== null) {
      this.approvedCreateOvers.delete(change.path);
      this.deps.restored?.(change.path);
    }
    const moving = saved.ok && !deps.vault.exists(change.path) ? this.renames.outcomeOf(change.path) : null;
    if (moving !== null && (await moving)) return automatic ? { ok: false, unreadable: true, message: GONE_FROM_VAULT } : { ok: false, message: GONE_FROM_VAULT };
    if (saved.ok) {
      if (deps.model.isSupersededDraftSource(change.path)) {
        const savedPrObj = saved.body.pr as { number?: unknown; isDraft?: unknown; group?: unknown; authorLogin?: unknown } | null | undefined;
        const savedPrNum = typeof savedPrObj?.number === "number" && savedPrObj.number > 0 ? savedPrObj.number : null;
        const savedBranchName = typeof saved.body.reviewBranch === "string" && saved.body.reviewBranch !== "" ? saved.body.reviewBranch : null;
        const savedSha = typeof saved.body.contentSha === "string" && saved.body.contentSha !== "" ? saved.body.contentSha : gitBlobShaOfText(outgoing, deps.model.hashAlgorithm?.() ?? "sha1");
        const savedAuthor = typeof savedPrObj?.authorLogin === "string" ? savedPrObj.authorLogin : null;
        const viewer = deps.viewerLogin();
        const savedForbidden =
          Boolean(savedPrObj?.group) ||
          savedPrObj?.isDraft === false ||
          (savedBranchName !== null && isGroupBranch(savedBranchName)) ||
          (savedAuthor !== null && (viewer === "" || isAnotherAuthor(savedAuthor, viewer)));
        if (savedForbidden) {
          return automatic ? { ok: false, unreadable: true, message: GONE_FROM_VAULT } : { ok: false, message: GONE_FROM_VAULT };
        }
        const savedSoleOwn = viewer === "" ? savedAuthor === null : savedAuthor !== null && !isAnotherAuthor(savedAuthor, viewer);
        const savedDoomed = {
          prNumber: savedPrNum,
          branch: savedBranchName,
          sha: savedSha,
          ...(savedAuthor !== null ? { authorLogin: savedAuthor } : {}),
        };
        deps.model.updateDoomedDraft(change.path, savedDoomed);
        const safeKnown = savedSoleOwn ? { prNumber: savedPrNum, branch: savedBranchName, authorLogin: savedAuthor, fromSave: true } : undefined;
        const closedRetired = await closeOneRetiredDraft(change.path, deps, this.draftCloseHooks(), safeKnown);
        if (closedRetired && !deps.vault.exists(change.path)) deps.model.retireDraftSource(change.path, savedDoomed);
        return automatic ? { ok: false, unreadable: true, message: GONE_FROM_VAULT } : { ok: false, message: GONE_FROM_VAULT };
      }
      if (!deps.vault.exists(change.path)) {
        const savedPrObj = saved.body.pr as { number?: unknown } | null | undefined;
        const savedPrNum = typeof savedPrObj?.number === "number" && savedPrObj.number > 0 ? savedPrObj.number : null;
        const savedBranchName = typeof saved.body.reviewBranch === "string" && saved.body.reviewBranch !== "" ? saved.body.reviewBranch : null;
        const savedSha = typeof saved.body.contentSha === "string" && saved.body.contentSha !== "" ? saved.body.contentSha : gitBlobShaOfText(outgoing, deps.model.hashAlgorithm?.() ?? "sha1");
        const sentTo = savedPrNum !== null ? (`pr:${savedPrNum}` as const) : null;
        const heldHere = deps.model.wasDeletedLocally(change.path) && deps.model.doomedDraftFor(change.path) === null;
        if (heldHere) {
          deps.model.learnSent(change.path, savedSha, sentTo, { agreed: savedSha });
          deps.model.noteOfflineOrStayOffDelete(change.path, { prNumber: savedPrNum });
        } else if (this.stayOnCheck?.() === true) {
          deps.model.learnSent(change.path, savedSha, sentTo, { agreed: savedSha });
          if (deps.model.doomedDraftFor(change.path)?.armed === true) {
            deps.model.updateDoomedDraft(change.path, { prNumber: savedPrNum, branch: savedBranchName, sha: savedSha });
            this.deletes.recordArmedSave(change.path, savedSha, sentTo);
          } else {
            this.deletes.noteLocalDelete(change.path, outgoing);
            if (deps.model.doomedDraftFor(change.path)?.armed === true) {
              deps.model.updateDoomedDraft(change.path, { prNumber: savedPrNum, branch: savedBranchName, sha: savedSha });
              this.deletes.recordArmedSave(change.path, savedSha, sentTo);
            } else {
              deps.model.noteLiveLocalDelete(change.path, false);
              await this.deletes.closeDoomed(change.path, deps, { allowArmed: true });
            }
          }
        }
        return automatic ? { ok: false, unreadable: true, message: GONE_FROM_VAULT } : { ok: false, message: GONE_FROM_VAULT };
      }
      const postDoomed = deps.model.doomedDraftFor(change.path);
      if (postDoomed?.recreated === true && !hadDoomed) {
        const savedPrObj = saved.body.pr as { number?: unknown } | null | undefined;
        const savedPrNum = typeof savedPrObj?.number === "number" && savedPrObj.number > 0 ? savedPrObj.number : null;
        const savedBranchName = typeof saved.body.reviewBranch === "string" ? saved.body.reviewBranch : null;
        const savedSha = typeof saved.body.contentSha === "string" && saved.body.contentSha !== "" ? saved.body.contentSha : gitBlobShaOfText(outgoing, deps.model.hashAlgorithm?.() ?? "sha1");
        deps.model.updateDoomedDraft(change.path, { prNumber: savedPrNum, branch: savedBranchName, sha: savedSha });
        await this.deletes.closeDoomed(change.path, deps, { allowArmed: true });
        return automatic ? { ok: false, unreadable: true, message: GONE_FROM_VAULT } : { ok: false, message: GONE_FROM_VAULT };
      }
      deps.model.finishDoomedDraft(change.path);
      const savedBranch = typeof saved.body.reviewBranch === "string" ? saved.body.reviewBranch : (row.review?.reviewBranch ?? null);
      if (named.length > 0) {
        const sent = await this.sendMissingAttachments(row, named, saved.body, savedBranch, { expectMain, outgoing, options }, deps, problems, lenient);
        if (sent !== null) return sent;
      }
      if (lenient) deps.attachmentProblems?.(change.path, problems);
      if (saved.body.unchanged === true && expectMain !== null && saved.body.contentSha === expectMain && body === text) {
        const ours = main.kind === "file" && sameAsVault(change.path, main.text, text);
        if (isTextOfBytes(text, change.sha)) deps.model.learnSame(change.path, change.sha, expectMain, ours ? undefined : "server");
        if (!automatic && (row.review?.pr || row.review?.reviewBranch) && (await deps.review.status(doc))?.ended === "merged") return { ok: true, expectMain, unchanged: true, published: true };
        return { ok: true, expectMain, unchanged: true };
      }
      const inVault = await memory.accepted(change.path, text, outgoing, merged && main.kind === "file" && !options.toReview ? main.sha : levelledWith, saved.body, written === body ? undefined : body);
      await this.deletes.closeSupersededFor(change.path, deps);
      const said = { ...(!lenient && problems.length > 0 ? { attachments: ATTACHMENTS_SAID(problems) } : {}), ...(typeof saved.body.commitSha === "string" && saved.body.commitSha !== "" ? { commit: saved.body.commitSha } : {}) };
      return inVault ? { ok: true, expectMain, ...said } : { ok: true, expectMain, inVault: false, ...said };
    }
    const deleted = deletedAtOf(saved);
    if (deleted !== null) return this.gone(change.path, deleted);
    const transient = transientFailure(saved, COULDNT_FINISH);
    if (transient !== null) return transient;
    if (isDenied(saved)) return { ok: false, message: this.refusal(saved, doc, COULDNT_FINISH), decide: true };
    const behind = behindOf(saved, COULDNT_FINISH);
    if (behind) return behind;
    const planLimit = parsePlanLimitUpgrade(saved.body);
    if (planLimit) return { ok: false, message: failure(saved, COULDNT_FINISH), decide: true, planLimit };
    if (saved.code !== MAIN_MOVED) return { ok: false, message: failure(saved, COULDNT_FINISH) };
    return { ok: false, message: failure(saved, COULDNT_FINISH), moved: true, ...(merged && main.kind === "file" ? { carried: { text, body, main: main.text, ...(there ? { branch: there.text } : {}) } } : {}) };
  }

  private async sendMissingAttachments(
    row: ChangeRow,
    named: ReadonlyArray<NamedAttachment & { key: string }>,
    answer: Record<string, unknown>,
    branch: string | null,
    again: { expectMain: string | null; outgoing: string; options: { toReview?: boolean; afresh?: boolean } },
    deps: FlowDeps,
    problems: Array<{ name: string; why: string; server?: true }>,
    lenient: boolean,
  ): Promise<Sent | null> {
    const said = attachmentAnswer(answer);
    const done = new Set<string>();
    const sent = (attachment: NamedAttachment & { key: string }, at: string | null, agreedSha = attachment.sha): void => {
      done.add(attachment.repoPath);
      this.uploaded.set(`${row.doc.repo}\n${row.doc.path}\n${attachment.repoPath}\n${agreedSha}`, at);
      deps.attachmentAgreed?.(attachment.repoPath, agreedSha);
    };
    const refused = (attachment: NamedAttachment, why: "exists" | "changed"): void => {
      done.add(attachment.repoPath);
      problems.push({ name: attachmentName(attachment.repoPath), why: attachmentWhy(why) });
    };
    const settle = (reply: ReturnType<typeof attachmentAnswer>, attachments: ReadonlyArray<NamedAttachment & { key: string }>): void => {
      if (!reply) return;
      for (const attachment of attachments) {
        if (reply.written.has(attachment.repoPath) || reply.held.has(attachment.repoPath)) sent(attachment, branch);
        else if (reply.refused.has(attachment.repoPath)) refused(attachment, reply.refused.get(attachment.repoPath)!);
      }
    };
    settle(said, named);
    let needed = named.filter((attachment) => !done.has(attachment.repoPath));
    if (needed.length === 0) return null;
    const doc = row.doc;
    if (said) {
      const carry = attachmentsToCarry(needed);
      if (carry.size > 0) {
        const second = await deps.review.save(doc, again.outgoing, undefined, { toExistingReview: true, hasReview: true, ...(again.options.afresh ? { afresh: true } : {}), ...(typeof answer.contentSha === "string" ? { expectBranch: answer.contentSha } : {}), attachments: needed.map((attachment) => attachmentEntry(attachment, carry.has(attachment))), ...(lenient ? { attachmentsKeepGoing: true as const } : {}) });
        if (!second.ok) {
          const why = lenient ? { why: ATTACHMENT_LATER } : attachmentNotSent(second);
          for (const attachment of needed) problems.push({ name: attachmentName(attachment.repoPath), ...why });
          return null;
        }
        settle(attachmentAnswer(second.body), needed);
        needed = needed.filter((attachment) => !done.has(attachment.repoPath));
      }
    }
    for (const attachment of needed) {
      const { result: uploaded, sha } = await uploadOneAttachment(deps.review, doc, attachment);
      if (!uploaded.ok) {
        if (lenient && refusedAttachment(uploaded)) {
          problems.push({ name: attachmentName(attachment.repoPath), why: attachmentRefusal(uploaded) });
          continue;
        }
        problems.push({ name: attachmentName(attachment.repoPath), ...(lenient ? { why: ATTACHMENT_LATER } : attachmentNotSent(uploaded)) });
        continue;
      }
      const body = uploaded.body as { path?: unknown; reviewBranch?: unknown };
      if (typeof body.path === "string" && body.path !== attachment.repoPath) {
        problems.push({ name: attachmentName(attachment.repoPath), why: "The server stored this file under a different name." });
        continue;
      }
      sent(attachment, typeof body.reviewBranch === "string" ? body.reviewBranch : branch, sha);
    }
    return null;
  }

  private async alreadyThere(path: string, doc: DocumentRef, existing: NonNullable<Awaited<ReturnType<ReviewApi["status"]>>>, text: string, memory: SentMemory = this.memory): Promise<Sent> {
    const holds = await reviewHolds(this.back, doc, text, existing);
    if (holds === null) return { ok: false, unreadable: true, message: UNREADABLE(noteName(doc.path)) };
    if (!holds) return { ok: false, held: true };
    await memory.accepted(path, text, text, null, { reviewBranch: existing.reviewBranch, pr: existing.pr });
    await this.deletes.closeSupersededFor(path, this.deps);
    return { ok: true, expectMain: null };
  }

  private get back(): ReadBackDeps {
    return { review: this.deps.review, branchFile: (doc, branch) => this.deps.branchFile(doc, branch), pause: (ms) => this.deps.pause?.(ms) ?? new Promise((done) => window.setTimeout(done, ms)) };
  }

  private readonly backs = new ReadBacks(
    () => this.back,
    (submitted) => {
      this.lostAnswers = Math.max(this.lostSeen, this.lostAnswers - 1);
      if (submitted) this.lostSteps.forget(submitted);
    },
  );

  private async reviewHoldsRename(row: ChangeRow, fromPath: string): Promise<boolean> {
    const branch = row.review?.reviewBranch;
    const from = this.deps.documentFor(fromPath);
    if (!branch || !from) return false;
    const [old, there] = await Promise.all([this.deps.branchFile(from, branch), this.deps.branchFile(row.doc, branch)]);
    return old.kind === "absent" && there.kind === "file";
  }

  private async sendRename(row: ChangeRow, fromPath: string, quiet = false): Promise<Sent> {
    const { change, doc } = row;
    if (quiet) {
      const text = await this.deps.readText(change.path);
      const existing = text === null ? null : await this.deps.review.status(doc);
      if (existing !== null && text !== null && reviewIsOpen(existing)) return this.alreadyThere(change.path, doc, existing, text);
    }
    const from = this.deps.documentFor(fromPath);
    if (!from) return { ok: false, message: COULDNT_FINISH };
    const [old, target] = await Promise.all([this.deps.gitFile(from), this.deps.gitFile(doc)]);
    if (old.kind === "unreadable" || target.kind === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(noteName(fromPath)) };
    if (old.kind === "absent") return { ok: false, decide: true, message: `${noteName(fromPath)} is no longer on GitHub, so it was not renamed.` };
    if (old.sha !== change.sha) return { ok: false, decide: true, message: `${noteName(fromPath)} changed on GitHub, so it wasn't renamed. Nothing was lost.` };
    if (target.kind === "file") return { ok: false, decide: true, message: `${noteName(change.path)} already exists on GitHub, so ${noteName(fromPath)} wasn't renamed to it.` };
    const renamed = await this.deps.review.rename(from, doc.path, old.sha);
    if (renamed.ok) {
      await this.memory.accepted(change.path, old.text, old.text, null, renamed.body);
      await this.deletes.closeSupersededFor(change.path, this.deps);
      return { ok: true, expectMain: null };
    }
    const transient = transientFailure(renamed, COULDNT_FINISH);
    if (transient !== null) return transient;
    if (isDenied(renamed)) return { ok: false, message: this.refusal(renamed, doc, COULDNT_FINISH), decide: true };
    const planLimit = parsePlanLimitUpgrade(renamed.body);
    if (planLimit) return { ok: false, message: failure(renamed, COULDNT_FINISH), decide: true, planLimit };
    return renamed.code === MAIN_MOVED ? { ok: false, message: failure(renamed, COULDNT_FINISH), moved: true } : { ok: false, message: failure(renamed, COULDNT_FINISH) };
  }

  private readonly goneAt = new Map<string, number>();

  private gone(path: string, at: number): Sent {
    this.goneAt.set(path, at);
    this.deps.deleted?.(path, at);
    return { ok: false, message: DELETED_WORDS.title, deleted: at };
  }

  autoCommit(row: ChangeRow, isCurrent: () => boolean, hooks?: SendHooks): Promise<AutoCommitOutcome> {
    if (this.lostSteps.isLookingAt(row.change.path)) return Promise.resolve({ result: "later", writes: 0 });
    return this.auto.autoCommit(row, isCurrent, hooks);
  }

  autoAttachments(row: ChangeRow, isCurrent: () => boolean, hooks: SendHooks): Promise<{ result: "done" | "later" | "limited"; writes: number; retryAfterMs?: number; by?: PauseCause }> {
    return this.auto.autoAttachments(row, isCurrent, hooks);
  }

  forgetSent(path: string): void {
    this.memory.forget(path);
  }

  localSentBase(path: string, doc: DocumentRef, draft: { branch: string; prNumber: number | null; inGroup?: true }): Promise<string | null> {
    return this.memory.localSentBase(path, doc, draft);
  }

  private expand(rows: readonly ChangeRow[]): ChangeRow[] {
    const seen = new Set<string>();
    return rows.flatMap((row) => {
      const unit = row.group ? row : (this.model.groupOf(row.change.path) ?? row);
      const key = unit.group ? `g:${unit.group.id}` : unit.change.path;
      if (seen.has(key)) return [];
      seen.add(key);
      return [unit];
    });
  }

  private filesOf(unit: ChangeRow): ChangeRow[] {
    return unit.group ? unit.group.members : [unit];
  }

  private async readUnits(asked: readonly ChangeRow[]): Promise<ChangeRow[]> {
    const units = this.expand(asked);
    const read = await this.model.read(units.flatMap((unit) => (unit.group && unit.group.members.length > BURST_FROM ? unit.group.members.slice(0, 1) : this.filesOf(unit))));
    const unchecked = read.filter((row) => row.unchecked === true);
    if (unchecked.length > 0) {
      await this.alert({ title: REVIEW_UNCHECKED_TITLE, description: REVIEW_UNCHECKED(unchecked.map((row) => noteName(row.change.path))) });
      return [];
    }
    const by = new Map(read.map((row) => [row.change.path, row]));
    return units.map((unit) => (unit.group ? (this.model.group(unit.group.id) ?? unit) : (by.get(unit.change.path) ?? unit)));
  }

  private async sendUnit(unit: ChangeRow): Promise<Sent> {
    if (!unit.group) return this.send(unit, { afresh: true });
    const synced = await this.members.syncAll(unit.group.members, unit.unit.name);
    if (!synced.ok) return synced;
    const main = await this.deps.gitFile(unit.doc);
    if (main.kind === "unreadable") return { ok: false, message: UNREADABLE(noteName(unit.change.path)) };
    return { ok: true, expectMain: main.kind === "file" ? main.sha : null };
  }

  submitPlan(asked: readonly ChangeRow[]): SubmitPlan {
    const rows = this.expand(asked);
    return {
      key: rows.map((row) => unitKey(row.unit)).join("\n"),
      title: `Submit ${unitsWords(rows.map((row) => row.unit))} for review`,
      names: rows.map((row) => unitLabel(row.unit, () => noteName(row.change.path))).join(", "),
      reviews: submitReviewsWords(rows.length),
      warning: this.commentsWarning(rows.flatMap((row) => this.filesOf(row))),
      pickReviewer: async () =>
        withModalConfirm(
          this.model.operations,
          { kind: "add-reviewer", scope: this.singleGroupId(rows) ? "group" : "note", entities: this.entitiesOfUnits(rows) },
          async () => this.deps.dialogs.pickReviewer(await this.deps.candidates(rows[0]!.doc), ADD_REVIEWER_BEFORE_SUBMIT, { title: STAGE_REVIEWER_TITLE, actionLabel: STAGE_REVIEWER_BUTTON }),
          null,
        ),
      submit: (reviewers) => this.submit(rows, reviewers.map((one) => one.login)),
      stale: () => rows.every((unit) => {
        const now = unit.group ? this.model.group(unit.group.id) : this.model.row(unit.change.path);
        return !now || !now.unit.isDraft;
      }),
    };
  }

  private commentsWarning(rows: readonly ChangeRow[]): string | null {
    const open = (row: ChangeRow): number => this.deps.openComments?.(row.change.path) ?? row.entry?.openComments ?? 0;
    if (rows.length === 1) return openCommentsWarning(open(rows[0]!), "note");
    return setOpenCommentsWarning(rows.map((row) => ({ name: noteName(row.change.path), openComments: open(row) })));
  }

  async changesSinceMain(row: ChangeRow): Promise<Since> {
    const [main, mine] = await Promise.all([row.change.kind === "new" ? Promise.resolve("") : this.deps.gitCopy(row.doc), this.deps.readText(row.change.path)]);
    if (mine === null) return { kind: "gone" };
    if (main === null) return { kind: "unreadable" };
    const shown = changesBetween(stripBom(toLf(main)), stripBom(toLf(mine)));
    return shown === null ? { kind: "same" } : { kind: "changes", shown };
  }

  async showRowChanges(row: ChangeRow, existingHandle?: OperationHandle): Promise<void> {
    const handle =
      existingHandle ??
      this.model.operations.tryStart({
        kind: "show-changes",
        scope: "action",
        entities: [`show-changes:${row.change.path}`],
        source: "user",
        phase: "preflight",
      });
    if (handle === null) return;
    try {
      const since = await this.changesSinceMain(row);
      if (since.kind !== "changes") return this.deps.dialogs.toast(since.kind === "same" ? CHANGES_VIEW.none : since.kind === "gone" ? GONE_FROM_VAULT : CHANGES_VIEW.couldNotRead);
      this.deps.showChanges(since.shown, { kind: "yours", name: noteName(row.change.path) });
    } finally {
      handle.finish();
    }
  }

  async showVaultView(file: VaultFile, view: SinceView): Promise<void> {
    if (view === "yours") {
      const row = this.model.row(file.path);
      if (row) await this.showRowChanges(row);
      return;
    }
    const doc = this.deps.documentFor(file.path);
    if (!doc) return;
    const read = await readSince(this.deps, doc, file, view);
    if (read.kind === "said") return this.deps.dialogs.toast(read.words);
    this.deps.showChanges(read.shown, read.context);
  }

  private entitiesOfUnits(units: readonly ChangeRow[]): string[] {
    return [...new Set([...units.flatMap((unit) => (unit.group ? [`g:${unit.group.id}`] : [])), ...this.pathsOfUnits(units)])];
  }

  private async askSeparate(
    fresh: readonly ChangeRow[],
    learned = false,
    mayRename = false,
    kind: "submit" | "publish" = "submit",
    handle?: OperationHandle,
  ): Promise<"separate" | "group" | "cancel"> {
    if (!asksBeforeSeparate(newSeparateReviews(fresh.map(() => ({ hasReview: false }))))) return "separate";
    const state = this.model.state();
    const groupable = fresh.filter((row) => row.change.kind !== "renamed" && row.change.kind !== "deleted");
    const canGroup = state.groupsOn && !state.groupsLocked && groupable.length >= 2;
    const renamed = fresh.filter((row) => row.change.kind === "renamed").length;
    const words = { title: SEPARATE_ASK.title(fresh.length, mayRename && renamed > 0), description: SEPARATE_ASK.description(canGroup, renamed, groupable.length, learned, mayRename) };
    const paths = fresh.map((row) => row.change.path);
    return withHandleModalConfirm(
      handle,
      this.model.operations,
      { kind, scope: "note", entities: paths },
      async () => {
        if (!canGroup) return (await this.deps.dialogs.confirm({ ...words, confirmLabel: SEPARATE_ASK.separate })) ? "separate" : "cancel";
        const answer = await this.deps.dialogs.choose({ ...words, confirmLabel: SEPARATE_ASK.group, cancelLabel: SEPARATE_ASK.separate });
        return answer === null ? "cancel" : answer ? "group" : "separate";
      },
      "cancel",
    );
  }

  private freshOf(rows: readonly ChangeRow[]): ChangeRow[] {
    return rows.filter((row) => !row.group && row.change.kind !== "deleted" && !(row.review?.reviewBranch || row.review?.pr || row.entry));
  }

  private async groupThem(fresh: readonly ChangeRow[]): Promise<ChangeRow | null> {
    const made = await this.groups.createGroup(groupableRows(fresh));
    if (!made.ok) return null;
    await this.model.refresh({ fresh: true });
    return this.model.state().groups.find((row) => row.group?.id === made.id) ?? null;
  }

  private unheld(rows: readonly ChangeRow[]): readonly ChangeRow[] {
    return withoutNameHeld(rows, (path) => this.model.nameHold(path) !== null);
  }

  async submit(asked: readonly ChangeRow[], reviewers: readonly string[], options: { asked?: true } = {}): Promise<boolean> {
    asked = this.unheld(asked);
    if (asked.length === 0) return false;
    const freshAsked = options.asked ? [] : this.freshOf(asked);
    if (asksBeforeSeparate(freshAsked.length)) {
      const fresh = freshAsked;
      const choice = await this.askSeparate(fresh);
      if (choice === "cancel") return false;
      if (choice === "group") {
        const grouped = await this.groupThem(fresh);
        if (!grouped) return false;
        const left = asked.filter((row) => !fresh.includes(row) || row.change.kind === "renamed");
        return this.submit([grouped, ...left], reviewers, { asked: true });
      }
    }
    return this.busy(async () => {
      const rows = await this.readUnits(asked);
      if (rows.length === 0) return false;
      const problems: string[] = [];
      const wereAsked: string[] = [];
      const refused: string[] = [];
      let held = false;
      const unchanged: string[] = [];
      const published: string[] = [];
      const attachmentNotes: string[] = [];
      for (const row of rows) {
        const sent = await this.sendUnit(row);
        if ("held" in sent) {
          held = true;
          break;
        }
        if (!sent.ok) {
          if (sent.planLimit) {
            await this.showPlanLimit(sent.planLimit);
            return false;
          }
          problems.push(`${unitLabel(row.unit, () => noteName(row.change.path))}: ${sent.message}`);
          continue;
        }
        if (sent.attachments) attachmentNotes.push(sent.attachments);
        if (sent.unchanged && !row.group) {
          (sent.published ? published : unchanged).push(noteName(row.change.path));
          continue;
        }
        const result = await this.backs.submit(row.doc, reviewers.length ? await this.deps.review.requestReview(row.doc, reviewers) : await this.deps.review.share(row.doc), reviewers);
        if (!result.ok && result.code === "reviewer_rejected" && reviewers.length) {
          const each = await this.askEach(row, reviewers);
          if (each) {
            wereAsked.push(...each.asked);
            refused.push(...each.refused);
            continue;
          }
        }
        if (!result.ok) problems.push(`${unitLabel(row.unit, () => noteName(row.change.path))}: ${failure(result, reviewers.length ? ASK_REVIEW_FAILED : SUBMIT_FAILED)}`);
        else this.learnFrom(row, result.body, reviewers);
      }
      const partial = refused.length ? partialReview([...new Set(wereAsked)], [...new Set(refused)]) : null;
      const unchangedWords = noChangeWords(unchanged, unchanged.length === rows.length);
      const publishedWords = published.length > 0 ? alreadyPublishedWords(published) : null;
      if (problems.length) {
        await this.alert({ title: reviewers.length ? ASK_REVIEW_FAILED : SUBMIT_FAILED, description: [problems.join("\n"), partial && `${partial.title}. ${partial.description}`, unchangedWords, publishedWords].filter(Boolean).join("\n") });
        return false;
      }
      if (partial) await this.alert({ title: partial.title, description: [partial.description, ...attachmentNotes].join(" ") });
      if (held) return false;
      if (rows.length > 0 && published.length > 0 && unchanged.length + published.length === rows.length) {
        if (unchangedWords) await this.alert({ title: NO_CHANGE_TITLE, description: unchangedWords });
        this.deps.dialogs.toast(publishedWords!);
        return false;
      }
      if (rows.length > 0 && unchanged.length === rows.length) {
        await this.alert({ title: NO_CHANGE_TITLE, description: unchangedWords! });
        return false;
      }
      if (partial) return true;
      this.deps.dialogs.toast(SUBMITTED_TITLE, [submittedDescription(reviewers), unchangedWords, publishedWords, ...attachmentNotes].filter(Boolean).join(" ") || undefined);
      return true;
    }, { words: BUSY_WORDS.submit, paths: this.pathsOfUnits(asked), kind: "submit", ...(this.singleGroupId(asked) ? { groupId: this.singleGroupId(asked)! } : {}) });
  }

  private async askEach(row: ChangeRow, reviewers: readonly string[]): Promise<{ asked: string[]; refused: string[] } | null> {
    const asked: string[] = [];
    const refused: string[] = [];
    for (const login of reviewers) {
      const one = await this.deps.review.requestReview(row.doc, [login]);
      if (one.ok) {
        asked.push(login);
        this.learnFrom(row, one.body, [login]);
      } else if (one.code === "reviewer_rejected") refused.push(login);
      else return null;
    }
    if (asked.length === 0) {
      const shared = await this.deps.review.share(row.doc);
      if (!shared.ok) return null;
      this.learnFrom(row, shared.body);
    }
    return { asked, refused };
  }

  private mergeReviewers(existing: readonly string[] | undefined, added: readonly string[] | undefined): string[] | undefined {
    if (!added || added.length === 0) return existing ? [...existing] : undefined;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const login of [...(existing ?? []), ...added]) {
      const key = login.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(login);
    }
    return out;
  }

  private fallbackPrOf(row: ChangeRow): PrInfo | null {
    if (row.review?.pr && row.review.pr.number > 0) return row.review.pr;
    if (row.group && row.group.overview.prNumber > 0) {
      return {
        number: row.group.overview.prNumber,
        url: row.group.overview.prUrl,
        state: "open",
        isDraft: false,
        baseRef: "main",
        authorLogin: row.entry?.authorLogin ?? null,
        requestedReviewers: row.entry?.requestedReviewers ?? [],
      };
    }
    if (row.entry && row.entry.prNumber > 0) {
      return {
        number: row.entry.prNumber,
        url: row.entry.prUrl,
        state: "open",
        isDraft: false,
        baseRef: "main",
        authorLogin: row.entry.authorLogin ?? null,
        requestedReviewers: row.entry.requestedReviewers ?? [],
      };
    }
    return null;
  }

  private learnFrom(row: ChangeRow, body: Record<string, unknown>, askedReviewers?: readonly string[]): void {
    const rawPr = body.pr as (PrInfo & { headRef?: unknown }) | undefined;
    const validBodyPr = rawPr && typeof rawPr.number === "number" && typeof rawPr.state === "string" && rawPr.isDraft === false ? rawPr : null;
    const basePr = validBodyPr ?? (askedReviewers && askedReviewers.length > 0 ? this.fallbackPrOf(row) : null);
    if (!basePr || basePr.number <= 0) return;
    const requestedReviewers = this.mergeReviewers(basePr.requestedReviewers, askedReviewers);
    const pr: PrInfo = {
      ...basePr,
      state: basePr.state === "draft" ? "open" : basePr.state,
      isDraft: false,
      ...(requestedReviewers ? { requestedReviewers } : {}),
    };
    const headRef = rawPr && typeof rawPr.headRef === "string" ? rawPr.headRef : null;
    const files = this.filesOf(row);
    const targets = files.length > 0 ? files : [row];
    for (const file of targets) {
      this.model.learn(file.change.path, { reviewBranch: headRef ?? file.review?.reviewBranch ?? row.review?.reviewBranch ?? null, pr });
    }
    if (row.group) this.model.change({ kind: "draft", paths: [], groupIds: [row.group.id], isDraft: false });
    else this.model.change({ kind: "draft", paths: [row.doc.path], groupIds: [], isDraft: false, prNumbers: [pr.number] });
  }

  async addReviewer(asked: readonly ChangeRow[]): Promise<void> {
    const rows = await this.readUnits(asked);
    if (rows.length === 0) return;
    const picked = await withModalConfirm(
      this.model.operations,
      { kind: "add-reviewer", scope: this.singleGroupId(rows) ? "group" : "note", entities: this.entitiesOfUnits(rows) },
      async () => this.deps.dialogs.pickReviewer(await this.deps.candidates(rows[0]!.doc), ADD_REVIEWER_HERE),
      null,
    );
    if (!picked) return;
    const { login } = picked;
    await this.busy(async () => {
      for (const row of rows) {
        const result = await this.deps.review.requestReview(row.doc, [login]);
        if (!result.ok) return this.alert({ title: ASK_REVIEW_FAILED, description: failure(result, COULDNT_FINISH) });
        this.learnFrom(row, result.body, [login]);
      }
      const said = REVIEW_REQUESTED_HERE(login);
      this.deps.dialogs.toast(said.title, said.description);
    }, { words: BUSY_WORDS["ask-review"], paths: this.pathsOfUnits(rows), ...(this.singleGroupId(rows) ? { groupId: this.singleGroupId(rows)! } : {}) });
  }

  async moveBackToDraft(asked: readonly ChangeRow[]): Promise<void> {
    const rows = await this.readUnits(asked);
    if (rows.length === 0) return;
    await this.busy(async () => {
      for (const row of rows) {
        const result = await this.deps.review.unsubmit(row.doc);
        if (!result.ok) return this.alert({ title: MOVE_BACK_FAILED, description: failure(result, MOVE_BACK_FAILED) });
        this.learnDraft(row);
      }
      this.deps.dialogs.toast(MOVED_BACK.title, MOVED_BACK.description);
    }, { words: BUSY_WORDS.unsubmit, paths: this.pathsOfUnits(rows), ...(this.singleGroupId(rows) ? { groupId: this.singleGroupId(rows)! } : {}) });
  }

  private learnDraft(unit: ChangeRow): void {
    if (unit.group) this.model.change({ kind: "draft", paths: [], groupIds: [unit.group.id], isDraft: true });
    else {
      const prNumber = unit.review?.pr?.number ?? unit.entry?.prNumber;
      this.model.change({ kind: "draft", paths: [unit.doc.path], groupIds: [], isDraft: true, ...(prNumber && prNumber > 0 ? { prNumbers: [prNumber] } : {}) });
    }
    const files = this.filesOf(unit);
    const targets = files.length > 0 ? files : [unit];
    for (const file of targets) {
      const pr = file.review?.pr;
      if (pr) this.model.learn(file.change.path, { reviewBranch: file.review?.reviewBranch ?? null, pr: { ...pr, isDraft: true, state: "draft" } });
    }
  }

  showChanges(shown: Shown[], context: ChangesContext): void {
    this.deps.showChanges(shown, context);
  }

  canMoveBack(row: ChangeRow): boolean {
    return row.entry !== null && canMoveBackToDraft(row.entry, this.deps.viewerLogin());
  }

  private async readToPublish(asked: readonly ChangeRow[]): Promise<{ rows: ChangeRow[]; held: ChangeRow[]; gone: ChangeRow[]; expectOf: Map<ChangeRow, string> }> {
    let rows = await this.readUnits(asked);
    const checked = await mapLimit(
      rows.filter((row) => row.change.kind === "deleted" && !row.group),
      4,
      async (row) => ({ row, main: await this.deps.gitFile(row.doc) }),
    );
    const held = checked.filter(({ row, main }) => main.kind === "unreadable" || (main.kind === "file" && main.sha !== (row.change.base ?? row.change.sha))).map(({ row }) => row);
    const gone = checked.filter(({ main }) => main.kind === "absent").map(({ row }) => row);
    if (gone.length) {
      for (const row of gone) this.deps.model.settledDelete(row.change.path);
      this.model.remember(gone);
      rows = rows.filter((row) => !gone.includes(row));
    }
    const expectOf = new Map(checked.flatMap(({ row, main }) => (main.kind === "file" ? [[row, main.sha] as const] : [])));
    return { rows, held, gone, expectOf };
  }

  private waitingReviewsCount(
    done: { paths?: ReadonlySet<string>; groupIds?: ReadonlySet<string>; count?: number } = {},
    fallback = 0,
  ): number {
    const { loose, groups } = this.model.state();
    const viewer = this.deps.viewerLogin();
    let ready = 0;
    for (const row of loose) {
      if (row.change.kind === "deleted") continue;
      if (done.paths?.has(row.change.path)) continue;
      if (row.unit.next !== "publish" || row.unit.block !== null) continue;
      if (row.unit.authorLogin && viewer && isAnotherAuthor(row.unit.authorLogin, viewer)) continue;
      ready += 1;
    }
    for (const card of groups) {
      if (card.group && done.groupIds?.has(card.group.id)) continue;
      if (card.unit.next !== "publish" || card.unit.block !== null) continue;
      if (card.unit.authorLogin && viewer && isAnotherAuthor(card.unit.authorLogin, viewer)) continue;
      ready += 1;
    }
    if (ready > 0) return ready;
    return Math.max(0, fallback - (done.count ?? 0));
  }

  private async showPublishLimit(
    detail: PublishLimitDetail,
    done: { paths?: ReadonlySet<string>; groupIds?: ReadonlySet<string>; count?: number } = {},
    fallback = 0,
    handle?: OperationHandle,
  ): Promise<void> {
    if (handle) {
      this.busyHandles.delete(handle);
      handle.finish();
    }
    void this.model.refresh({ fresh: true });
    const waitingReviews = this.waitingReviewsCount(done, fallback);
    if (this.deps.dialogs.publishLimit) {
      const modalHandle = this.model.operations.registerExternal({
        kind: "custom",
        scope: "repo",
        entities: [],
        source: "user",
        phase: "confirming",
        modal: true,
      });
      try {
        await this.deps.dialogs.publishLimit({ detail, waitingReviews });
      } finally {
        modalHandle.finish();
      }
      return;
    }
    const copy = publishLimitModalCopy(detail, { noun: "note", waitingReviews });
    await this.alert({ title: copy.title, description: copy.lead }, null);
  }

  private async showPlanLimit(detail: PlanLimitDetail, handle?: OperationHandle): Promise<void> {
    if (handle) {
      this.busyHandles.delete(handle);
      handle.finish();
    }
    void this.model.refresh({ fresh: true });
    if (this.deps.dialogs.planLimit) {
      const modalHandle = this.model.operations.registerExternal({
        kind: "custom",
        scope: "repo",
        entities: [],
        source: "user",
        phase: "confirming",
        modal: true,
      });
      try {
        await this.deps.dialogs.planLimit({ detail });
      } finally {
        modalHandle.finish();
      }
      return;
    }
    const copy = planLimitModalCopy(detail);
    await this.alert({ title: copy.title, description: copy.lead }, null);
  }

  private async unprotectedChangesNotes(others: readonly ChangeRow[]): Promise<ChangesRequestedConfirmNote[]> {
    const missingByRepo = new Map<string, Set<number>>();
    const prOfRow = new Map<ChangeRow, PrInfo>();
    for (const row of others) {
      const pr = row.review?.pr ?? this.fallbackPrOf(row);
      if (!pr || pr.number <= 0 || pr.isDraft || pr.state === "draft") continue;
      prOfRow.set(row, pr);
      if (row.review?.pr?.reviewers === undefined && row.doc.repo) {
        let set = missingByRepo.get(row.doc.repo);
        if (!set) missingByRepo.set(row.doc.repo, (set = new Set()));
        set.add(pr.number);
      }
    }
    const fetchedByRepo = new Map<string, Map<number, PrInfo>>();
    if (missingByRepo.size > 0 && typeof this.deps.review.details === "function") {
      for (const [repo, set] of missingByRepo) {
        const result = await this.deps.review.details(repo, [...set]).catch(() => null);
        if (result instanceof Map) fetchedByRepo.set(repo, result);
      }
    }
    const notes: ChangesRequestedConfirmNote[] = [];
    for (const row of others) {
      const base = prOfRow.get(row);
      const pr = (row.doc.repo ? fetchedByRepo.get(row.doc.repo)?.get(base?.number ?? 0) : undefined) ?? base;
      if (!canOverrideChangesRequested(pr)) continue;
      const file = row.group ? row.group.overview.name : noteName(row.change.path);
      for (const one of changesRequestedReviewersOf(pr)) {
        notes.push({ login: one.login, ...(one.body ? { body: one.body } : {}), file });
      }
    }
    return notes;
  }

  async publish(asked: readonly ChangeRow[], options: { document?: boolean; asked?: true; knownPerFile?: true; countedRenames?: true } = {}): Promise<boolean> {
    asked = this.unheld(asked);
    if (asked.length === 0) return false;
    const expectedPath = this.deps.activePath?.() ?? (asked.length === 1 ? asked[0]!.change.path : null);
    const guard = options.document === true ? watchActiveNote(this.deps, expectedPath) : null;
    try {
      const { rows: ready, held, expectOf } = await this.busy(() => this.readToPublish(asked), { words: CHECKING_WORDS, paths: asked.map((row) => row.change.path) });
      if (guard?.stale()) return false;
      let rows = ready;
      if (rows.length === 0) return false;
      if (held.length) {
        await this.alert({
          title: "Not deleted",
          description: `${names(held)} ${held.length === 1 ? "was" : "were"} changed on GitHub after you last had ${held.length === 1 ? "it" : "them"}, or couldn't be checked just now. Deleting could remove someone's newer work, so nothing was deleted. Restore ${held.length === 1 ? "it" : "them"} to see the change, or delete ${held.length === 1 ? "it" : "them"} in specgit.`,
        });
        rows = rows.filter((row) => !held.includes(row));
        if (rows.length === 0) return false;
      }
      const toDelete = rows.filter((row) => row.change.kind === "deleted" && !row.group);
      const others = rows.filter((row) => !toDelete.includes(row));
      const currentState = this.model.state();
      const canGroup = currentState.groupsOn && !currentState.groupsLocked;
      const costing = others.filter((row) => row.unit.stage !== "auto_publish" && row.review?.pr?.autoMergeEnabled !== true).length;
      if (costing > 0 && (!canGroup || publishQuotaRemaining(this.model.publishQuota()) === 0)) {
        const blocked = publishLimitFromQuota(this.model.publishQuota(), costing);
        if (blocked) {
          await this.showPublishLimit(blocked, {}, costing);
          return false;
        }
      }
      let knownPerFile = options.knownPerFile === true;
      let countedRenames = options.countedRenames === true;
      if (!options.asked) {
        let sets = this.moving.renamesFor(others, toDelete);
        let countRenames = false;
        if (sets.length > 0) {
          const known = await this.moving.knownNeedsReview(sets);
          if (known === "needs") {
            knownPerFile = true;
            sets = [];
          } else countRenames = known === "unknown";
        }
        countedRenames = countRenames;
        const fresh = this.freshOf(others.filter((row) => countRenames || !sets.includes(row)));
        const choice = await this.askSeparate(fresh, false, countRenames, "publish");
        if (choice === "cancel") return false;
        if (choice === "group") {
          const grouped = await this.groupThem(fresh);
          if (!grouped) return false;
          return this.publish([grouped, ...rows.filter((row) => !fresh.includes(row) || row.change.kind === "renamed")], { ...options, asked: true, ...(knownPerFile ? { knownPerFile: true as const } : {}), ...(countedRenames ? { countedRenames: true as const } : {}) });
        }
      }
      if (guard?.stale()) return false;
      if (costing > 0) {
        const blocked = publishLimitFromQuota(this.model.publishQuota(), costing);
        if (blocked) {
          await this.showPublishLimit(blocked, {}, costing);
          return false;
        }
      }
      const group = rows.length === 1 ? rows[0]!.unit.group : undefined;
      const hasBoard = others.some((row) => (row.group ? row.group.files.some((file) => /\.canvas$/i.test(file.path)) : /\.canvas$/i.test(row.change.path)));
      const hasNote = others.some((row) => (row.group ? row.group.files.some((file) => !/\.canvas$/i.test(file.path)) : !/\.canvas$/i.test(row.change.path)));
      const withBoard = hasBoard && hasNote;
      const allNames = rows.map((row) => unitLabel(row.unit, () => noteName(row.change.path)));
      const totalCount = rows.reduce((n, row) => n + documentsIn(row.unit), 0);
      const targetRepos = new Set((others.length > 0 ? others : rows).map((row) => row.doc.repo).filter(Boolean));
      const repoLabel = targetRepos.size === 1 ? [...targetRepos][0] : undefined;
      const single = publishConfirm("note", others.length === 1 ? { name: noteName(others[0]!.change.path) } : undefined);
      const quota = costing > 0 ? this.model.publishQuota() : null;
      const singleQuota = publishQuotaSentence(1, quota, undefined, repoLabel);
      const crNotes = await this.unprotectedChangesNotes(others);
      const words =
        crNotes.length > 0
          ? changesRequestedPublishConfirm(crNotes, {
              quota: group ? null : quota,
              needed: group ? 0 : costing,
              repoLabel,
              withBoard,
              noun: "note",
              count: totalCount,
            })
          : group
            ? { ...groupPublishWords(group, "note"), confirm: "Publish" }
            : options.document
              ? { ...single, description: singleQuota ? `${single.description} ${singleQuota}` : single.description }
              : setPublishConfirm(
                  allNames,
                  totalCount,
                  withBoard,
                  quota,
                  0,
                  costing,
                  toDelete.length,
                  "note",
                  repoLabel,
                );
      if (
        others.length > 0 &&
        !(await withModalConfirm(
          this.model.operations,
          { kind: "publish", scope: this.singleGroupId(rows) ? "group" : "note", entities: this.entitiesOfUnits(rows) },
          () => this.deps.dialogs.confirm({ title: words.title, description: words.description, confirmLabel: words.confirm, ...(guard ? { signal: guard.signal } : {}) }),
          false,
        ))
      ) {
        return false;
      }
      if (guard?.stale()) return false;
      if (toDelete.length && !(await this.confirmDeletes(toDelete, guard?.signal))) return false;
      guard?.stop();
      if (others.length === 1 && toDelete.length === 0) {
        await this.publishSingle(others[0]!);
        return true;
      }
      const moves = knownPerFile ? [] : this.moving.renamesFor(others, toDelete);
      return this.publishSet(others.filter((row) => !moves.includes(row)), toDelete, expectOf, rows, moves, countedRenames);
    } finally {
      guard?.stop();
    }
  }

  private async publishSingle(row: ChangeRow): Promise<void> {
    await this.busy(async (handle) => {
      const done: ChangeRow[] = [];
      const unchanged: string[] = [];
      let published = false;
      try {
        const went = await this.publishing.single(row, handle);
        if (went === "published") published = true;
        else if (went === "unchanged") unchanged.push(noteName(row.change.path));
        else if (!went) return;
        else {
          done.push(...this.filesOf(row));
          if (row.group) this.model.change({ kind: "gone", prNumbers: [row.group.overview.prNumber], paths: [], groupIds: [row.group.id] });
        }
      } finally {
        if (done.length) this.model.remember(done);
      }
      const unchangedWords = noChangeWords(unchanged, done.length === 0);
      if (unchangedWords) await this.alert({ title: NO_CHANGE_TITLE, description: unchangedWords });
      if (published) this.deps.dialogs.toast(alreadyPublishedWords([noteName(row.change.path)]));
    }, { words: BUSY_WORDS.publish, paths: this.pathsOfUnits([row]), kind: "publish", ...(this.singleGroupId([row]) ? { groupId: this.singleGroupId([row])! } : {}) });
  }

  private async publishSet(others: readonly ChangeRow[], toDelete: readonly ChangeRow[], expectOf: ReadonlyMap<ChangeRow, string>, rows: readonly ChangeRow[], moves: readonly ChangeRow[] = [], countedRenames = false): Promise<boolean> {
    return this.busy(async (handle) => {
      const done: ChangeRow[] = [];
      const unchanged: string[] = [];
      const published: string[] = [];
      const outcomes: Array<ItemOutcome> = [];
      const deleteToasts: Array<{ title: string; description: string }> = [];
      const linksKept: string[] = [];
      const publishedInPass = new Set<string>();
      let publishLimit: PublishLimitDetail | null = null;
      let planLimit: PlanLimitDetail | null = null;
      const limitHit = (): boolean => publishLimit !== null || planLimit !== null;
      let doneUnits = 0;
      const donePaths = new Set<string>();
      const doneGroupIds = new Set<string>();
      const recordPublished = (publishedRows: readonly ChangeRow[]): void => {
        for (const item of publishedRows) {
          publishedInPass.add(item.doc.path);
          publishedInPass.add(item.change.path);
        }
      };
      const nameOf = (path: string): string => {
        const row = rows.find((one) => one.change.path === path);
        return row ? unitLabel(row.unit, () => noteName(path)) : noteName(path);
      };
      const hasBoardFile = (row: ChangeRow): boolean =>
        row.group ? row.group.files.some((file) => /\.canvas$/i.test(file.path)) : /\.canvas$/i.test(row.change.path);
      const isBoardOnly = (row: ChangeRow): boolean =>
        row.group ? row.group.files.every((file) => /\.canvas$/i.test(file.path)) : /\.canvas$/i.test(row.change.path);
      const pureNonBoards = others.filter((row) => !hasBoardFile(row));
      const mixedBoardGroups = others.filter((row) => hasBoardFile(row) && !isBoardOnly(row));
      const pureBoards = others.filter((row) => isBoardOnly(row));
      const boards = [...mixedBoardGroups, ...pureBoards];
      try {
        let unsettled = false;
        const runOne = async (row: ChangeRow): Promise<void> => {
          if (limitHit()) return;
          const went = await this.publishing.forSet(row, publishedInPass);
          if (went === "held") {
            unsettled = true;
            return;
          }
          if (went === "unchanged" || went === "published") {
            (went === "published" ? published : unchanged).push(noteName(row.change.path));
            return;
          }
          if ("kind" in went) {
            if (went.kind === "publish-limit") publishLimit = went.detail;
            else planLimit = went.detail;
            return;
          }
          outcomes.push(went);
          if (went.status !== "done") return;
          doneUnits += 1;
          const finished = this.filesOf(row);
          done.push(...finished);
          for (const item of finished) donePaths.add(item.change.path);
          if (row.group) doneGroupIds.add(row.group.id);
          recordPublished(finished);
          if (row.group) this.model.change({ kind: "gone", prNumbers: [row.group.overview.prNumber], paths: [], groupIds: [row.group.id] });
        };
        for (const row of pureNonBoards) {
          await runOne(row);
          if (limitHit()) break;
        }
        let through = !limitHit() && !unsettled && !outcomes.some((one) => one.status !== "done");
        let deletesBatched = false;
        if (!limitHit() && (moves.length > 0 || (boards.length === 0 && toDelete.length >= 2 && through))) {
          const batchDeletes = boards.length === 0 && through ? toDelete : [];
          deletesBatched = batchDeletes.length > 0;
          const sent = await this.moving.publish(moves, batchDeletes, expectOf);
          outcomes.push(...sent.outcomes);
          done.push(...sent.done);
          for (const item of sent.done) donePaths.add(item.change.path);
          doneUnits += sent.done.filter((item) => !toDelete.includes(item)).length;
          recordPublished(sent.done);
          deleteToasts.push(...sent.deleteToasts);
          linksKept.push(...sent.linksKept);
          if (sent.publishLimit) {
            publishLimit = sent.publishLimit;
            deletesBatched = false;
          } else if (sent.planLimit) {
            planLimit = sent.planLimit;
            deletesBatched = false;
          } else if (sent.perFile) {
            deletesBatched = false;
            const choice = countedRenames ? "separate" : await this.askSeparate(this.freshOf(moves), sent.learned, false, "publish", handle);
            if (countedRenames && sent.learned) this.deps.dialogs.toast("Renaming one by one", SEPARATE_ASK.reason);
            if (choice === "cancel") unsettled = true;
            else {
              for (const row of moves) {
                await runOne(row);
                if (limitHit()) break;
              }
            }
            through = !limitHit() && !unsettled && !outcomes.some((one) => one.status !== "done");
          }
        }
        if (!limitHit()) {
          for (const row of boards) {
            await runOne(row);
            if (limitHit()) break;
          }
        }
        through = !limitHit() && !unsettled && !outcomes.some((one) => one.status !== "done");
        if (!limitHit() && !deletesBatched && boards.length > 0 && toDelete.length >= 2 && through) {
          const sent = await this.moving.publish([], toDelete, expectOf);
          outcomes.push(...sent.outcomes);
          done.push(...sent.done);
          deleteToasts.push(...sent.deleteToasts);
          linksKept.push(...sent.linksKept);
          if (sent.planLimit) {
            planLimit = sent.planLimit;
            deletesBatched = false;
          } else {
            deletesBatched = !sent.perFile;
          }
        }
        if (!limitHit()) {
          for (const row of toDelete) {
            if (deletesBatched) continue;
            if (!through) {
              outcomes.push({ path: row.change.path, status: "skipped", reason: DELETE_HELD_BACK });
              continue;
            }
            let removed = await this.deps.review.remove(row.doc, expectOf.get(row) ?? null);
            if (!removed.ok && removed.code === MAIN_MOVED && (await this.deps.gitFile(row.doc)).kind === "absent") removed = { ok: true, body: {} };
            if (!removed.ok) {
              const reason = removed.code === MAIN_MOVED ? `${noteName(row.change.path)} was changed on GitHub just now, so it was not deleted. Nothing was removed.` : failure(removed, COULD_NOT_PUBLISH);
              outcomes.push({ path: row.change.path, status: "failed", reason });
              continue;
            }
            this.deps.model.settledDelete(row.change.path);
            done.push(row);
            outcomes.push({ path: row.change.path, status: "done" });
            deleteToasts.push(deletedWords(obsidianDeleteNoun(row.change.path), row.change.path, null, 0));
          }
        }
      } finally {
        if (done.length) this.model.remember(done);
      }
      if (publishLimit || planLimit) {
        for (const deleted of deleteToasts) this.deps.dialogs.toast(deleted.title, deleted.description);
        if (linksKept.length > 0) {
          const kept = linksKeptWords(linksKept.map((path) => noteName(path)));
          this.deps.dialogs.toast(kept.title, kept.description);
        }
        const published = outcomes.filter((one) => one.status === "done" && !toDelete.some((row) => row.change.path === one.path));
        if (published.length > 0) {
          const groups = published.filter((one) => rows.find((row) => row.change.path === one.path)?.group).length;
          this.deps.dialogs.toast(PUBLISHED_HERE.title, `${outcomesDescription(groups, published.length - groups)}.`);
        }
        if (publishLimit) {
          await this.showPublishLimit(publishLimit, { paths: donePaths, groupIds: doneGroupIds, count: doneUnits }, others.length + moves.length, handle);
        } else if (planLimit) {
          await this.showPlanLimit(planLimit, handle);
        }
        return done.length > 0;
      }
      const complete = !outcomes.some((one) => one.status !== "done");
      if (!complete) {
        const lone = outcomes.length === 1 && outcomes[0]!.status === "failed" && toDelete.length === 1;
        if (lone) await this.alert({ title: couldntDeleteTitle(obsidianDeleteNoun(toDelete[0]!.change.path)), description: (outcomes[0] as { reason: string }).reason });
        else await this.alert({ title: NOT_EVERYTHING_WENT_THROUGH, description: outcomes.map((one) => outcomeLine(one, nameOf)).join("\n") });
      } else {
        for (const deleted of deleteToasts) this.deps.dialogs.toast(deleted.title, deleted.description);
        if (linksKept.length > 0) {
          const kept = linksKeptWords(linksKept.map((path) => noteName(path)));
          this.deps.dialogs.toast(kept.title, kept.description);
        }
        const published = outcomes.filter((one) => !toDelete.some((row) => row.change.path === one.path));
        if (published.length) {
          const groups = published.filter((one) => rows.find((row) => row.change.path === one.path)?.group).length;
          this.deps.dialogs.toast(PUBLISHED_HERE.title, `${outcomesDescription(groups, published.length - groups)}.`);
        }
      }
      const unchangedWords = noChangeWords(unchanged, outcomes.length === 0 && published.length === 0);
      if (unchangedWords) {
        if (outcomes.length === 0 && published.length === 0) await this.alert({ title: NO_CHANGE_TITLE, description: unchangedWords });
        else this.deps.dialogs.toast(NO_CHANGE_TITLE, unchangedWords);
      }
      if (published.length > 0) this.deps.dialogs.toast(alreadyPublishedWords(published));
      return true;
    }, { words: others.length === 0 && moves.length === 0 ? "Deleting…" : moves.length > 0 && others.length === 0 && toDelete.length === 0 ? RENAMING_WORDS : BUSY_WORDS.publish, paths: rows.map((row) => row.change.path), kind: "publish" });
  }

  private confirmDeletes(rows: readonly ChangeRow[], signal?: AbortSignal): Promise<boolean> {
    const description = rows.length === 1 ? publishConfirm("note", { deleted: true }).description : (deletedPublishSentence(rows.length, rows.length, "note") ?? undefined);
    return withModalConfirm(
      this.model.operations,
      { kind: "delete", scope: "note", entities: rows.map((row) => row.change.path) },
      () =>
        this.deps.dialogs.confirm({
          title: rows.length === 1 ? DELETE_CONFIRM.title(noteName(rows[0]!.change.path), rows[0]!.doc.repo) : DELETE_CONFIRM.titleMany(rows.length, rows[0]!.doc.repo),
          ...(description ? { description } : {}),
          points: rows.length === 1 ? DELETE_CONFIRM.points : DELETE_CONFIRM.pointsMany,
          confirmLabel: DELETE_CONFIRM.confirm,
          destructive: true,
          ...(signal ? { signal } : {}),
        }),
      false,
    );
  }

  preview(doc: DocumentRef): Promise<CatchUpPreview | null> {
    return this.catchUps.preview(doc);
  }

  settleFromMain(row: ChangeRow, options: CatchUpAsked = {}): Promise<boolean> {
    return this.claims.hold(row.change.path, false, () => this.catchUps.settleFromMain(row, options));
  }

  askAndCatchUp(row: ChangeRow, ask: () => Promise<boolean>): Promise<void> {
    return this.claims.hold(row.change.path, undefined, async () => {
      const ok = await withModalConfirm(this.model.operations, { kind: "catch-up", scope: "note", entities: [row.change.path] }, ask, false);
      if (ok) await this.catchUps.settleFromMain(row, { asked: true });
    });
  }

  claimed(key: string): boolean {
    return this.claims.has(key) || this.model.operations.forEntities([key]).length > 0;
  }

  catchUpWithMain(row: ChangeRow): Promise<boolean> {
    return this.catchUps.catchUpWithMain(row);
  }

  mergeWouldConflict(row: ChangeRow, preview: Extract<CatchUpPreview, { kind: "behind" }>): Promise<boolean | null> {
    return this.catchUps.mergeWouldConflict(row, preview);
  }

  conflictPlaces(row: ChangeRow, preview: Extract<CatchUpPreview, { kind: "behind" }>): Promise<number | null> {
    return this.catchUps.conflictPlaces(row, preview);
  }

  catchUp(row: ChangeRow, preview: Extract<CatchUpPreview, { kind: "behind" }>, options: CatchUpAsked = {}): Promise<boolean> {
    return this.catchUps.catchUp(row, preview, options);
  }

  groupPlan(selected: readonly ChangeRow[]): GroupPlan {
    return this.groups.groupPlan(selected);
  }

  createGroup(asked: readonly ChangeRow[]): Promise<GroupChange> {
    return this.groups.createGroup(this.unheld(asked));
  }

  addToGroup(group: ChangeRow, asked: readonly ChangeRow[]): Promise<GroupChange> {
    return this.groups.addToGroup(group, this.unheld(asked));
  }

  takeOut(group: ChangeRow, path: string): Promise<GroupChange> {
    return this.groups.takeOut(group, path);
  }

  ungroup(group: ChangeRow): Promise<GroupChange> {
    return this.groups.ungroup(group);
  }

  stopEnding(group: ChangeRow): Promise<GroupChange> {
    return this.groups.stopEnding(group);
  }

  renameGroup(group: ChangeRow, name: string): Promise<GroupChange> {
    return this.groups.renameGroup(group, name);
  }

  resolveGroup(group: ChangeRow, pick: "mine" | "theirs"): Promise<GroupChange> {
    return this.groups.resolveGroup(group, pick);
  }

  settleGroup(group: ChangeRow, mode: SettleMode, open?: (path: string) => void): Promise<void> {
    return this.settling.settle(group, mode, open);
  }

  discard(asked: readonly ChangeRow[], options?: { excludedOpen?: boolean }): Promise<void> {
    return this.claims.hold(DISCARD_CLAIM, undefined, async () => {
      await this.discarding.run(asked, options);
      for (const row of asked) {
        if (!this.deps.vault.exists(row.change.path)) this.approvedCreateOvers.delete(row.change.path);
      }
    });
  }

  bringBack(row: ChangeRow): Promise<void> {
    return this.claims.hold(DISCARD_CLAIM, undefined, () => this.discarding.run([row], { bringBack: true }));
  }

  discardAll(look: () => Promise<void>): Promise<void> {
    return this.claims.hold(DISCARD_CLAIM, undefined, async () => {
      await look();
      await this.discarding.run(this.model.state().rows);
    });
  }

  async readReviews(files: readonly ChangeRow[]): Promise<ChangeRow[]> {
    const rows = await this.model.read(files);
    this.uploaded.clear();
    return rows;
  }

  async readReviewsFromMap(files: readonly ChangeRow[]): Promise<ChangeRow[]> {
    const rows = await this.model.readFromInFlight(files);
    this.uploaded.clear();
    return rows;
  }

  inReviewOfSomeoneElse(row: ChangeRow): boolean {
    return row.entry !== null && isAnotherAuthor(row.entry.authorLogin, this.deps.viewerLogin());
  }

  async closeReviews(rows: readonly ChangeRow[], step?: string, expectPr?: number | null): Promise<{ closed: ChangeRow[]; failed: { row: ChangeRow; result: Extract<StepResult, { ok: false }> } | null }> {
    const closed: ChangeRow[] = [];
    for (const row of rows) {
      const shown = row.entry?.prNumber;
      const expected = expectPr === null ? undefined : (expectPr ?? (row.review?.pr?.group === undefined && shown !== undefined && shown > 0 ? shown : undefined));
      const draft = this.model.draftFor(row.change.path);
      const closedPr =
        expected ??
        (row.review?.pr && row.review.pr.number > 0 ? row.review.pr.number : null) ??
        (shown !== undefined && shown > 0 ? shown : null) ??
        (draft?.prNumber != null && draft.prNumber > 0 ? draft.prNumber : null);
      const closedBranch = row.review?.reviewBranch ?? draft?.branch ?? null;
      const result = await this.deps.review.abandon(row.doc, step, expected);
      if (!result.ok && !(this.deps.isRemoteDeleted?.(row.change.path) === true && (result.status === 404 || result.status === 410))) {
        return { closed, failed: { row, result } };
      }
      this.uploaded.clear();
      this.memory.forget(row.change.path);
      this.model.learnSent(row.change.path, null);
      this.model.learn(row.change.path, { reviewBranch: null, pr: null });
      const existsNow = this.deps.vault.exists(row.change.path);
      this.model.clearInFlightPath(row.change.path, closedBranch, closedPr);
      this.model.change({
        kind: "gone",
        prNumbers: closedPr !== null ? [closedPr] : [],
        paths: existsNow && closedPr !== null ? [] : [row.doc.path],
        groupIds: [],
      });
      closed.push(row);
    }
    return { closed, failed: null };
  }

  abandon(asked: readonly ChangeRow[]): Promise<void> {
    return this.stopping.run(asked);
  }

  approve(asked: readonly ChangeRow[], options?: { document?: boolean }): Promise<ItemOutcome[]> {
    return this.approving.approve(asked, options);
  }

  askForChanges(asked: readonly ChangeRow[], options?: { document?: boolean }): Promise<ItemOutcome[]> {
    return this.approving.askForChanges(asked, options);
  }

  abandonGroup(group: ChangeRow): Promise<void> {
    return this.stopping.runGroup(group);
  }

  private async rowForLocalPath(path: string, doc: DocumentRef): Promise<ChangeRow | null> {
    const existing = this.model.row(path);
    if (existing) return existing;
    const text = await this.deps.readText(path);
    if (text === null) return null;
    const file = this.model.vault()?.files.get(path);
    const repoSha = file?.repoSha ?? null;
    const base = file?.base ?? null;
    const change = {
      kind: repoSha !== null ? ("edited" as const) : ("new" as const),
      path,
      sha: gitBlobShaOfText(text, this.model.hashAlgorithm?.() ?? "sha1"),
      repoSha,
      mainMoved: false,
      base,
      baseUnknown: repoSha !== null && base === null,
    };
    return { change, doc, review: null, entry: null, unit: draftEntry(change) };
  }

  private singleGroupId(rows: readonly ChangeRow[]): string | undefined {
    return rows.length === 1 && rows[0]!.group ? `g:${rows[0]!.group.id}` : undefined;
  }

  private pathsOfUnits(rows: readonly ChangeRow[]): string[] {
    return [...new Set(rows.flatMap((row) => {
      const files = this.filesOf(row).map((file) => file.change.path);
      return files.length > 0 ? files : [row.change.path];
    }))];
  }

  async closeHeldDraft(path: string): Promise<boolean> {
    if (this.model.operations.conflicts({ kind: "stop-review", scope: "note", entities: [path] }) !== null || this.model.groupOf(path) !== undefined) return false;
    const doc = this.deps.documentFor(path);
    if (!doc) return false;
    let wasDraft = true;
    const closedOk = await this.busy(async () => {
      const status = await this.deps.review.status(doc);
      if (status === null) {
        await this.alert({ title: COULDNT_FINISH, description: REVIEW_UNCHECKED([noteName(path)]) });
        return false;
      }
      if (reviewIsOpen(status)) {
        wasDraft = status.pr?.isDraft !== false;
        const viewer = this.deps.viewerLogin();
        const author = status.pr?.authorLogin ?? null;
        const grouped = Boolean(status.pr?.group) || (status.reviewBranch !== null && isGroupBranch(status.reviewBranch));
        const someoneElses = viewer === "" ? author !== null : isAnotherAuthor(author, viewer);
        if (grouped || someoneElses) return false;
        const expectPr = status.pr && status.pr.number > 0 ? status.pr.number : undefined;
        const closed = await this.deps.review.abandon(doc, undefined, expectPr);
        if (!closed.ok && closed.status !== 404) {
          await this.alert({ title: COULDNT_FINISH, description: this.refusal(closed, doc, COULDNT_FINISH) });
          return false;
        }
        this.uploaded.clear();
        this.memory.forget(path);
        this.model.learnSent(path, null);
        this.model.learn(path, { reviewBranch: null, pr: null });
        this.model.clearInFlightPath(path, status.reviewBranch, expectPr ?? null);
        this.model.change({ kind: "gone", prNumbers: expectPr !== undefined ? [expectPr] : [], paths: [doc.path], groupIds: [] });
      } else {
        this.memory.forget(path);
        this.model.learnSent(path, null);
        this.model.learn(path, { reviewBranch: null, pr: null });
        this.model.clearInFlightPath(path, null, null);
      }
      this.deletes.cancelUndo(path);
      this.model.finishDoomedDraft(path);
      if (!this.deps.vault.exists(path)) this.model.settledDelete(path);
      this.model.clearLocallyDeleted(path);
      return true;
    }, { words: "Closing…", paths: [path] });
    if (closedOk) {
      this.deps.onSavedHeld?.(path);
      const name = uniqueNoteName(path);
      this.deps.dialogs.toast(wasDraft ? closedHeldDraftReviewWords(name) : closedReviewWords(name));
      await this.model.refresh({ fresh: true });
    }
    return closedOk;
  }

  async startNewDraftAfterClose(path: string): Promise<boolean> {
    if (this.model.operations.conflicts({ kind: "save", scope: "note", entities: [path] }) !== null || !this.deps.vault.exists(path)) return false;
    const doc = this.deps.documentFor(path);
    if (!doc) return false;
    const started = await this.busy(async () => {
      this.memory.forget(path);
      this.model.learnSent(path, null);
      this.model.learn(path, { reviewBranch: null, pr: null });
      this.model.clearLocallyDeleted(path);
      const row = await this.rowForLocalPath(path, doc);
      if (!row) return false;
      const sent = await this.send({ ...row, review: null, entry: null }, { afresh: true });
      if (!sent.ok) {
        if (!("held" in sent)) await this.alert({ title: COULDNT_FINISH, description: sent.message });
        return false;
      }
      return true;
    }, { words: "Saving…", paths: [path] });
    if (started) await this.model.refresh({ fresh: true });
    return started;
  }

  private canSaveHeldPath(path: string, ignoreHandleId?: number): boolean {
    const conflict = this.model.operations.conflicts({ kind: "save", scope: "note", entities: [path] });
    return conflict === null || (ignoreHandleId !== undefined && conflict.id === ignoreHandleId);
  }

  private canDrainAnySaveHeld(): boolean {
    return this.saveHeldQueue.some((item) => this.canSaveHeldPath(item.path));
  }

  saveHeldNow(path: string): Promise<boolean> {
    if (this.activeSaveHeld?.path === path) return this.activeSaveHeld.promise;
    const queued = this.saveHeldQueue.find((item) => item.path === path);
    if (queued) return queued.promise;
    if (!this.deps.vault.exists(path) || !this.deps.documentFor(path)) {
      this.deps.dialogs.toast(couldntSaveHeldWords(noteName(path)));
      return Promise.resolve(false);
    }
    let resolve!: (ok: boolean) => void;
    const promise = new Promise<boolean>((done) => {
      resolve = done;
    });
    this.saveHeldQueue.push({ path, promise, resolve });
    const liveSave =
      this.drainingSaveHeld && this.activeSaveHeld && this.activeSaveHeldHandle
        ? this.model.operations.snapshot().find((op) => op.id === this.activeSaveHeldHandle!.id)
        : undefined;
    if (liveSave && liveSave.phase === "executing") {
      const handleId = this.activeSaveHeldHandle!.id;
      const ready = this.saveHeldQueue.filter((item) => this.canSaveHeldPath(item.path, handleId)).map((item) => item.path);
      this.activeSaveHeldHandle!.setPhase("executing", { modal: false, label: "Saving…", entities: [this.activeSaveHeld!.path, ...ready] });
    } else if (!this.drainingSaveHeld && this.canDrainAnySaveHeld()) {
      void this.drainSaveHeldQueue();
    }
    return promise;
  }

  private async saveOneHeld(path: string, handle?: OperationHandle): Promise<boolean> {
    if (!this.deps.vault.exists(path)) {
      this.deps.dialogs.toast(couldntSaveHeldWords(noteName(path)));
      return false;
    }
    const doc = this.deps.documentFor(path);
    if (!doc) {
      this.deps.dialogs.toast(couldntSaveHeldWords(noteName(path)));
      return false;
    }
    let row = await this.rowForLocalPath(path, doc);
    if (!row) {
      this.deps.dialogs.toast(couldntSaveHeldWords(noteName(path)));
      return false;
    }
    if (this.model.row(path)) {
      const read = await this.model.read([row]);
      row = read[0] ?? row;
    } else {
      const status = await this.deps.review.status(doc);
      if (status !== null) row = { ...row, review: status };
    }
    const group = this.model.groupOf(path);
    const sent = group ? await this.members.syncAll([row], group.unit.name) : await this.send(row, { afresh: false });
    if (!sent.ok) {
      if ("held" in sent) this.deps.dialogs.toast(heldSaveNeedsChoiceWords(noteName(path)));
      else await this.alert({ title: COULDNT_FINISH, description: sent.message }, handle);
      return false;
    }
    return true;
  }

  private async drainSaveHeldQueue(): Promise<void> {
    if (this.drainingSaveHeld) return;
    this.drainingSaveHeld = true;
    try {
      while (this.canDrainAnySaveHeld()) {
        const pendingResolves: Array<() => void> = [];
        let anySaved = false;
        const firstIndex = this.saveHeldQueue.findIndex((item) => this.canSaveHeldPath(item.path));
        if (firstIndex < 0) break;
        const initialPath = this.saveHeldQueue[firstIndex]!.path;
        let handle = this.model.operations.registerExternal(specFromDoing(saveHeldDoing([initialPath])));
        this.activeSaveHeldHandle = handle;
        try {
          await this.busy(async () => {
            while (true) {
              const nextIndex = this.saveHeldQueue.findIndex((item) => this.canSaveHeldPath(item.path, handle.id));
              if (nextIndex < 0) break;
              const [item] = this.saveHeldQueue.splice(nextIndex, 1);
              if (!item) break;
              this.activeSaveHeld = { path: item.path, promise: item.promise };
              const ready = this.saveHeldQueue.filter((q) => this.canSaveHeldPath(q.path, handle.id)).map((q) => q.path);
              const stillActive = this.model.operations.snapshot().some((op) => op.id === handle.id);
              if (!stillActive) {
                handle = this.model.operations.registerExternal(specFromDoing(saveHeldDoing([item.path, ...ready])));
                this.busyHandles.add(handle);
                this.activeSaveHeldHandle = handle;
              } else {
                handle.setPhase("executing", { modal: false, label: "Saving…", entities: [item.path, ...ready] });
              }
              let saved = false;
              try {
                saved = await this.saveOneHeld(item.path, handle);
              } catch {
                this.deps.dialogs.toast(couldntSaveHeldWords(noteName(item.path)));
                saved = false;
              }
              if (saved) {
                anySaved = true;
                this.deps.onSavedHeld?.(item.path);
              }
              const moreReady = this.saveHeldQueue.some((q) => this.canSaveHeldPath(q.path, handle.id));
              if (moreReady) item.resolve(saved);
              else pendingResolves.push(() => item.resolve(saved));
            }
            this.activeSaveHeld = null;
          }, saveHeldDoing([initialPath]), { handle });
        } finally {
          this.busyHandles.delete(handle);
          this.activeSaveHeldHandle = null;
          handle.finish();
        }
        if (anySaved) await this.model.refresh({ fresh: true });
        for (const done of pendingResolves) done();
      }
    } finally {
      this.activeSaveHeld = null;
      this.activeSaveHeldHandle = null;
      this.drainingSaveHeld = false;
    }
  }

  private readonly recoveringRemoteDeleted = new Set<string>();

  async recoverRemoteDeleted(path: string): Promise<boolean> {
    if (this.recoveringRemoteDeleted.has(path)) return false;
    this.recoveringRemoteDeleted.add(path);
    try {
      const stayOn = this.deps.stayOn ? this.deps.stayOn() : this.stayOnCheck !== null ? this.stayOnCheck() : true;
      const doc = this.deps.documentFor(path);
      if (!doc) return false;
      const ensureDeletedAt = async (): Promise<number> => {
        const known = this.approvedCreateOverFor(path) ?? this.deps.deletedAt?.(path) ?? null;
        if (known !== null) {
          this.deps.noteDeletedAt?.(path, known);
          return known;
        }
        const asked = this.deps.wasDeleted ? await this.deps.wasDeleted(doc) : null;
        const resolved = asked && asked !== "unknown" ? asked.deletedAt : (this.deps.now?.() ?? Date.now());
        this.deps.noteDeletedAt?.(path, resolved);
        return resolved;
      };
      return await this.busy(
        async (handle) => {
          await this.deps.settleText?.(path);
          const at = await ensureDeletedAt();
          this.approvedCreateOvers.set(path, at);
          if (!stayOn) {
            this.deps.clearRemoteDeleted?.(path, { keepCreateOver: true });
            await this.model.refresh();
            return true;
          }
          if (!this.deps.vault.exists(path)) {
            this.approvedCreateOvers.delete(path);
            this.deps.dialogs.toast(couldntSaveHeldWords(noteName(path)));
            return false;
          }
          await this.model.refresh();
          const row = await this.rowForLocalPath(path, doc);
          if (!row) {
            this.approvedCreateOvers.delete(path);
            this.deps.dialogs.toast(couldntSaveHeldWords(noteName(path)));
            return false;
          }
          const sent = await this.send({ ...row, review: null, entry: null }, { afresh: true, createOver: at });
          if (!sent.ok) {
            this.approvedCreateOvers.delete(path);
            if ("held" in sent) this.deps.dialogs.toast(heldSaveNeedsChoiceWords(noteName(path)));
            else await this.alert({ title: COULDNT_FINISH, description: sent.message }, handle);
            return false;
          }
          this.approvedCreateOvers.delete(path);
          this.model.clearLocallyDeleted(path);
          this.deps.clearRemoteDeleted?.(path);
          this.deps.onSavedHeld?.(path);
          await this.model.refresh({ fresh: true });
          return true;
        },
        { words: "Saving…", paths: [path], opKind: "resolve" },
      );
    } finally {
      this.recoveringRemoteDeleted.delete(path);
    }
  }
}

export type { GroupChange } from "./group-flows";
