import type { NewFilePermit } from "./rename-verdicts";
import { HYDRATION_UNKNOWN, isHydrationUnknown, type HydrationUnknown } from "./hydration-unknown";
import type { Looked } from "../changes/model";
import type { NoticeHandle } from "../notices";
import { LOST_ANSWER_DESCRIPTION, LOST_ANSWER_TITLE } from "../shared/review-flow";
import { Activity } from "./activity";
import { type AttachmentProblem, StayAttachments } from "./attachments";
import { DraftOffers, FirstLook } from "./aware-steps";
import { DraftInbound, UNSAVED_WAITS_MS } from "./draft-inbound";
import { isExternalLookChange } from "./draft-batch";
import { type Draft, follows, type StayDrafts } from "./draft-state";
import { DRAFT_SAID, STAY_SAID as SAID } from "./words";
import type { GitObservation } from "./git-watch";
import { StayHolds } from "./holds";
import { forgetRemembered, LeftPaths, releaseCaughtUp } from "./left-paths";
import { Inbound, NOTE_PHASE_POLICY } from "./inbound";
import { WRITES_PER_FILE } from "../changes/burst";
import { Pace, WriteBudget } from "./limits";
import { StayNoticeDedupe } from "./notice-dedupe";
import { type BlockedNew, changeKey, isEdit, type OutboundInput, type OutboundPlan, planOutbound } from "./outbound";
import { buildPlanInput, LaunchBurstWhy, type PlanEnv, type PlanUse } from "./plan-input";
import { cancelAndClearMap, clearTimerMap, groupBurstFiles, isUnchangedForFlurry, LiveDeletes, notifyOutboundRecorded, pruneDeletedLocally, reconcileHeardAwaiting, runFirstLookBaseline, syncBurstNoticeHandle, syncForeignOriginHolds } from "./outbound-helpers";
import { buildEditRules, copyBusyPaths, filterRowsForPartial, flushHeardQueue, inboundActivePaths, keepMissingBases, keptPathsReadOnly, LIVE_HEARD_PER_PASS, observeStayGit, pruneSentRecently, pruneStayLists, recordTypedTouch, refreshGithubHolds, RETRY_WAITS_MS, sendPlannedOutbound, stepBackoff, syncKeptPaths, UNSURE_RETRY_MS } from "./outbound-pass";
import { type ConflictResolvedMeta, OwnBlobs } from "./own-blobs";
import { RoomWrites } from "./room-writes";
import type { StayGitMark, StayState } from "./state";
import type { StayPorts, StayVault } from "./types";
import { WAKE_PAD_MS } from "./wait";

export const HEARD_MS = 1_500;
export const ENDED_WATCH_MS = 65_000;
export { LIVE_HEARD_PER_PASS, RETRY_WAITS_MS, UNSURE_RETRY_MS };
const MORE_MS = 2_000;
const TRIES = 3;

const QUIT_GRACE_MS = 5_000;

const SAVE_SOON_MS = 5_000;

type Timer = "inbound" | "outbound" | "edits" | "drafts" | "flurry";

export class StayConnected {
  private on = false;
  private generation = 0;
  private looked: Looked | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private hydratingDrafts = false;
  private yieldRequested = false;
  private pendingMore = false;
  private readonly pendingHiddenDrafts = new Set<string>();
  private readonly pendingHiddenReviews = new Set<string>();
  private copying: { generation: number; paths: Set<string>; lower: Set<string> } | null = null;
  private copyOutbound: Promise<void> | null = null;
  private copyOutboundAgain = false;
  private inbound: Inbound | null = null;
  private bringer: Inbound | null = null;
  private draftIn: DraftInbound | null = null;
  private readonly pace: Pace;
  private readonly holds: StayHolds;
  private readonly attachments: StayAttachments;
  private readonly roomWrites: RoomWrites;
  private readonly ownBlobs: OwnBlobs;
  private readonly conflicts = new Map<string, string>();
  private readonly githubHeldBase = new Map<string, string | null>();
  private readonly timers = new Map<Timer, { cancel: () => void; at: number }>();
  private readonly heard = new Map<string, () => void>();
  private readonly heardLater = new Set<string>();
  private readonly heardAwaitingLook = new Set<string>();
  private readonly heardAwaitingRetries = new Map<string, { strikes: number; until: number }>();
  private readonly notices = new StayNoticeDedupe();
  private burstNotice: NoticeHandle | null = null;
  private readonly burstPaths = new Set<string>();
  readonly liveDeleted = new LiveDeletes();
  private readonly leftPaths = new LeftPaths();
  private readonly sentRecently = new Map<string, number>();
  private saving: (() => void) | null = null;
  private readonly typedReads = new Map<string, () => void>();
  private readonly heardShas = new Map<string, { waiting: Set<string>; read: string[] }>();
  private readonly endWatch = new Map<string, () => void>();
  private away: { count: number } | null = null;
  private readonly retryAt = new Map<string, number>();
  private readonly tries = new Map<string, number>();
  private readonly laterTries = new Map<string, { count: number; generation: number }>();
  private readonly outboundUnsaved = new Map<string, { strikes: number; until: number }>();
  private readonly basesTried = new Set<string>();
  private readonly releasedAtStart = new Set<string>();
  private startedOutbound = false;
  private startedEdits = false;
  private gitChecked = false;
  private passedOnce = false;
  private gitMovedAtStart = false;
  private pendingGitMark: StayGitMark | null = null;
  private beganAt = 0;
  private grouping = false;
  private readonly firstLook = new FirstLook();
  private readonly offers = new DraftOffers({
    draftIn: (current) => this.draftInbound(current),
    existing: () => this.draftIn,
    on: () => this.on,
    looked: () => this.looked,
    phaseOf: (path) => this.ports.phaseOf(path),
  });

  private draftInbound(current: () => boolean): DraftInbound {
    return (this.draftIn ??= new DraftInbound({
      ports: this.ports,
      state: this.state,
      activity: this.activity,
      holds: this.holds,
      notices: this.notices,
      isLiveDeleted: (path) => this.isLiveDeleted(path),
      shouldYieldDrafts: () => this.yieldRequested || this.heardLater.size > 0 || this.ports.personBusy() || this.ports.hidden() || this.ports.offline(),
      isRemoteRoom: (path, sha) => this.roomWrites.matches(path, sha),
      isRemoteRoomBlob: (path, diskSha, draftBlob) => this.roomWrites.matchesPair(path, diskSha, draftBlob),
      noteOwnBlob: (path, sha) => this.ownBlobs.recordSha(path, sha),
      clearOwnBlobs: (path) => this.ownBlobs.clear(path),
      renameOwnBlobs: (from, to) => this.ownBlobs.renamed(from, to),
      ...this.ownBlobs.rebasedCallbacks(),
      hasConflict: (path, looked) => this.conflicts.get(path) === this.conflictKey(looked, path),
      onResolved: (path) => this.draftConflictResolved(path),
      sentSinceLook: () => this.sentRecently.keys(),
      ...(this.options?.quietWaitMs ? { quietWaitMs: this.options.quietWaitMs } : {}),
      current,
    }));
  }

  constructor(
    private readonly ports: StayPorts,
    private readonly state: StayState,
    readonly activity: Activity,
    private readonly budget: WriteBudget,
    private readonly options?: { quietWaitMs?: () => number },
  ) {
    this.pace = new Pace(budget, () => ports.now());
    this.holds = new StayHolds(state, activity, ports, (path, entry) => this.ownBlobs.isOwnEmptyDiff(path, entry));
    const algo = () => ports.hashAlgorithm?.() ?? state.data.hashAlgorithm ?? "sha1";
    this.roomWrites = new RoomWrites(state, () => this.saveSoon(), algo);
    this.ownBlobs = new OwnBlobs(state, () => this.saveSoon(), algo);
    this.attachments = new StayAttachments({ ports, state, activity, budget, on: () => this.on, generation: () => this.generation, current: (generation) => this.current(generation),
      looked: () => this.looked,
      saveSoon: () => this.saveSoon(),
    });
  }

  isOn(): boolean {
    return this.on;
  }

  private observeGit(obs: GitObservation | null, atStart: boolean): boolean {
    const res = observeStayGit(obs, atStart, this.state, this.activity, this.pendingGitMark);
    this.pendingGitMark = res.pendingGitMark;
    if (res.movedAtStart) this.gitMovedAtStart = true;
    return res.moved;
  }

  async pollGit(): Promise<boolean> {
    if (!this.on || !this.ports.git || !this.gitChecked) return false;
    const generation = this.generation;
    const res = await this.ports.git.poll().catch(() => null);
    if (!this.current(generation)) return false;
    return this.observeGit(res, false);
  }

  enable(): void {
    if (this.on) return;
    this.on = true;
    this.beganAt = this.ports.now();
    this.generation++;
    this.activity.listener = (path, deferRead, from) => this.typing(path, deferRead, from);
    this.activity.remoteCheck = (path, sha) => this.roomWrites.matches(path, sha);
    this.activity.onRename = (from, to) => {
      this.roomWrites.renamed(from, to);
      this.ownBlobs.renamed(from, to);
      this.noteLocalRename(from, to);
    };
    this.attachments.restore();
    this.ports.lookAgain();
  }

  roomWrote(path: string, text: string | null): void {
    if (!this.on && text !== null) return;
    if (text !== null) {
      this.typedReads.get(path)?.();
      this.typedReads.delete(path);
    }
    this.roomWrites.record(path, text);
  }

  roomAcked(path: string, text: string, pin = false): void {
    if (!this.on) return;
    if (pin) this.ownBlobs.pinText(path, text);
    else this.ownBlobs.recordText(path, text, this.looked?.files.get(path)?.base);
  }

  hasLocalEdit(path: string, text: string): boolean {
    return this.roomWrites.hasLocalEdit(this.looked, path, text);
  }

  private typing(path: string, deferRead = false, from?: string): void {
    if (!this.on || this.activity.isSuspect(path)) return;
    if (from !== undefined) {
      this.typedReads.get(from)?.();
      this.typedReads.delete(from);
    }
    if (NOTE_PHASE_POLICY[this.ports.phaseOf(path)].hasLiveRoom && this.roomWrites.has(path)) return;
    const generation = this.generation;
    if (this.copying?.generation === generation && !this.copying.lower.has(path.toLowerCase())) {
      this.sooner("outbound", this.activity.quietInFor(path, from) + WAKE_PAD_MS, () => this.wakeOutbound(generation));
    }
    recordTypedTouch({
      path,
      deferRead,
      ...(from !== undefined ? { from } : {}),
      state: this.state,
      ports: this.ports,
      typedReads: this.typedReads,
      isCurrent: () => this.current(generation),
      isSuspect: (one) => this.activity.isSuspect(one),
      isRemoteRoom: (one, sha) => this.roomWrites.matches(one, sha),
      saveSoon: () => this.saveSoon(),
    });
  }

  flush(): void {
    let hadPending = false;
    if (this.saving !== null) {
      this.saving();
      this.saving = null;
      hadPending = this.on;
    }
    this.state.flush(hadPending);
  }

  private saveSoon(): void {
    if (this.saving !== null) return;
    this.saving = this.ports.later(() => {
      this.saving = null;
      this.state.save();
    }, SAVE_SOON_MS);
  }

  stop(): void {
    this.leftPaths.clear();
    this.flush();
    this.on = false;
    this.offers.reset();
    this.activity.listener = null;
    this.activity.remoteCheck = null;
    this.activity.onRename = null;
    this.generation++;
    clearTimerMap(this.timers);
    this.inbound?.stop();
    this.bringer?.stop();
    this.draftIn?.stop();
    this.inbound = this.bringer = this.draftIn = null;
    this.conflicts.clear();
    this.githubHeldBase.clear();
    this.ownBlobs.stop();
    cancelAndClearMap(this.heard);
    cancelAndClearMap(this.typedReads);
    cancelAndClearMap(this.endWatch);
    this.heardLater.clear();
    this.pendingHiddenDrafts.clear();
    this.pendingHiddenReviews.clear();
    this.hydratingDrafts = this.yieldRequested = this.pendingMore = this.startedOutbound = this.startedEdits = this.gitChecked = this.gitMovedAtStart = false;
    this.heardAwaitingLook.clear();
    this.heardAwaitingRetries.clear();
    this.notices.clear();
    if (this.burstNotice?.shown()) this.burstNotice.hide();
    this.burstNotice = null;
    this.burstPaths.clear();
    this.liveDeleted.clear();
    this.sentRecently.clear();
    this.heardShas.clear();
    this.attachments.stop();
    this.away = this.looked = this.pendingGitMark = null;
    this.retryAt.clear();
    this.tries.clear();
    this.laterTries.clear();
    this.outboundUnsaved.clear();
    this.basesTried.clear();
    this.releasedAtStart.clear();
  }

  isKept(path: string): boolean {
    return this.on && this.state.data.kept.includes(path);
  }

  disable(): void {
    if (!this.on) return;
    this.stop();
    this.state.clear();
  }

  publishMoving(looked: Looked): void {
    const generation = this.generation;
    if (this.on && looked.drafts && this.ports.signedIn()) this.draftInbound(() => this.current(generation)).noteInitial(looked);
  }
  lookedAt(looked: Looked | null): void {
    const prev = this.looked;
    this.looked = looked;
    if (looked?.hashAlgorithm !== undefined) this.state.reconcileHashAlgorithm(looked.hashAlgorithm);
    if (!this.on || looked === null) return;
    this.ownBlobs.reconcileRebased(looked);
    const now = this.ports.now();
    pruneSentRecently(this.sentRecently, looked, now);
    this.liveDeleted.prune(looked, now);
    if (pruneDeletedLocally(looked, this.state.data)) this.saveSoon();
    this.publishMoving(looked);
    if (looked.drafts && this.ports.signedIn()) reconcileHeardAwaiting({ looked, now, heardAwaitingLook: this.heardAwaitingLook, heardLater: this.heardLater, retries: this.heardAwaitingRetries, stepWait: stepBackoff, onWake: (ms) => this.sooner("drafts", ms, () => this.ports.lookAgain()) });
    if (this.running) {
      this.again = true;
      if (!this.hydratingDrafts || isExternalLookChange(prev, looked, this.activity)) this.yieldRequested = true;
      if (this.copying?.generation === this.generation) this.runCopyOutbound(this.copying.generation);
      return;
    }
    this.track(this.pass());
  }

  private wakeOutbound(generation: number): void {
    if (!this.current(generation)) return;
    if (this.copying?.generation === generation) this.runCopyOutbound(generation);
    this.ports.lookAgain();
  }

  private runCopyOutbound(generation: number): void {
    if (this.copyOutbound) return void (this.copyOutboundAgain = true);
    this.copyOutbound = (async () => {
      try {
        while (this.current(generation) && this.copying?.generation === generation) {
          this.copyOutboundAgain = false;
          const looked = this.looked;
          if (!looked || !this.ports.signedIn() || this.ports.personBusy()) return;
          const busyPaths = copyBusyPaths(looked, this.state.data, this.copying.paths, this.copying.lower, {
            committed: new Set(this.state.data.committed),
            login: this.ports.login(),
            now: this.ports.now(),
            inGroup: (path) => this.ports.inGroup(path),
            policyFor: (path, draft) => this.policyFor(path, draft),
            isRemoteRoom: (path, sha) => this.roomWrites.matches(path, sha),
          });
          const sent = await this.outbound(looked, generation, { busyPaths });
          if (sent && this.current(generation) && this.copying?.generation === generation) this.ports.lookAgain();
          if (!this.copyOutboundAgain) return;
        }
      } finally {
        this.copyOutbound = null;
        this.copyOutboundAgain = false;
      }
    })();
  }

  private canRunHeard(): boolean {
    return this.ports.signedIn() && !this.ports.personBusy() && !this.ports.hidden() && !this.ports.offline();
  }

  private markHeardShasRead(path: string): void {
    const shas = this.heardShas.get(path);
    if (!shas) return;
    shas.read = [...shas.read, ...shas.waiting].slice(-8);
    shas.waiting.clear();
  }

  private flushHeardDrafts(looked: Looked, generation: number, draftIn: DraftInbound, handled?: Set<string>): Promise<{ changed: number; rescan: boolean }> {
    return flushHeardQueue({
      getLooked: () => this.looked ?? looked,
      sentRecently: this.sentRecently,
      heardLater: this.heardLater,
      heardAwaitingLook: this.heardAwaitingLook,
      ...(handled ? { handled } : {}),
      isCurrent: () => this.current(generation),
      canRun: () => this.canRunHeard(),
      policy: () => this.ports.policy(),
      markShasRead: (path) => this.markHeardShasRead(path),
      readOne: (cur, path) => draftIn.readOne(cur, path),
      onWake: (wake) => this.sooner("drafts", wake, () => this.ports.lookAgain()),
      onDiagnose: () => this.ports.diagnose("a draft that the events named could not be read"),
    });
  }

  private drainHeardLater(generation: number): void {
    const looked = this.looked;
    if (!looked || !this.current(generation) || !this.canRunHeard()) return;
    const draftIn = this.draftInbound(() => this.current(generation));
    this.track(
      (async () => {
        const done = await this.flushHeardDrafts(looked, generation, draftIn);
        if (this.current(generation) && (done.changed > 0 || done.rescan)) this.ports.lookAgain();
      })(),
    );
  }

  private track(work: Promise<void>): void {
    this.running = work.finally(() => {
      this.running = null;
      const generation = this.generation;
      if (!this.current(generation)) return;
      if (this.again) {
        this.again = false;
        if (this.looked) {
          this.lookedAt(this.looked);
          return;
        }
      }
      if (this.heardLater.size > 0 && this.looked && this.canRunHeard()) {
        this.drainHeardLater(generation);
      }
    });
  }

  async holdStopped(path: string): Promise<void> {
    if (!this.on) return;
    this.ownBlobs.clear(path);
    this.draftIn?.forgetSeen(path);
    const text = await this.ports.vault.read(path);
    if (text === null || !this.on) return;
    this.holds.holdStopped(path, text);
  }

  deletedOnGithub(path: string, at: number): void {
    const looked = this.looked;
    if (!this.on || !looked || !looked.files.has(path)) return;
    const draftIn = this.draftInbound(() => this.on);
    draftIn.keepDeleted(looked, path, at);
    draftIn.tellDeleted();
    this.state.save();
  }

  noteLocalDelete(path: string): void {
    if (!this.on) return;
    const tracked = this.looked?.files.get(path)?.sent !== undefined || this.looked?.drafts?.byPath.has(path) === true || this.state.data.committed.includes(changeKey({ kind: "new", path })) || this.ports.isDoomedDraft?.(path) === true;
    if (!tracked) return;
    this.draftInbound(() => this.on).noteLocalDelete(path);
    (this.state.data.deletedLocally ??= {})[path] = this.ports.now();
    this.saveSoon();
  }

  forgetSeen(path: string): void { this.draftIn?.forgetSeen(path); }

  pathLeft(path: string): void {
    this.liveDeleted.left(path);
    if (!this.on) return;
    const seen = this.state.data.seen?.[path];
    this.leftPaths.left(path, this.looked?.files.get(path) ?? (seen === undefined ? null : { sha: seen }), this.ports.now(), this.activity.leftByOwnTrash(path));
  }

  pathMade(path: string): void {
    if (this.on) this.leftPaths.made(path, this.ports.now());
  }

  private async forgetReplaced(looked: Looked, generation: number): Promise<boolean> {
    const { data } = this.state;
    const paths = await this.leftPaths.newNotes(looked, {
      read: (path) => this.ports.vault.read(path),
      wordOfDelete: (path) => this.liveDeleted.has(path),
      phase: (path) => this.ports.phaseOf(path),
      remembered: (path) => data.seen?.[path] !== undefined || data.kept.includes(path) || this.liveDeleted.has(path),
    });
    if (!this.current(generation) || paths.length === 0) return false;
    for (const path of paths) {
      forgetRemembered(data, [path]);
      this.liveDeleted.forget(path);
      this.ports.forgetDelete(path);
    }
    this.state.save();
    this.ports.lookAgain();
    return true;
  }

  liveDeletedOnSpecgit(path: string): void {
    if (!this.on) return;
    this.liveDeleted.told(path, this.ports.now(), this.looked);
    this.inbound?.release(path);
    this.draftIn?.release(path);
    this.ports.lookAgain();
  }

  private isLiveDeleted(path: string): boolean {
    if (this.liveDeleted.has(path) || this.ports.isRemoteDeleted?.(path) === true) return true;
    const status = this.ports.statusOf?.(path);
    return status?.phase === "locked" && status.why === "deleted";
  }

  deletedAt(path: string): number | null {
    return this.state.data.deletedAt?.[path] ?? null;
  }

  restored(path: string): void {
    this.draftIn?.forgetDeleted(path);
    this.holds.restored(path);
    this.ownBlobs.clear(path);
  }

  returned(): void {
    if (!this.on) return;
    this.away = { count: 0 };
    for (const path of this.pendingHiddenDrafts) this.heardLater.add(path);
    this.pendingHiddenDrafts.clear();
    const pendingReviews = [...this.pendingHiddenReviews];
    this.pendingHiddenReviews.clear();
    for (const branch of pendingReviews) this.heardReview(branch, 0);
    this.ports.wakePromptly?.();
    this.ports.lookAgain();
  }

  heardDraft(path: string, wait = HEARD_MS, generation = this.generation, sha?: string): void {
    if (!this.on || generation !== this.generation) return;
    this.draftIn?.evictRetiredOnHeard(path, sha);
    if (sha !== undefined) {
      const shas = this.heardShas.get(path) ?? { waiting: new Set<string>(), read: [] };
      this.heardShas.set(path, shas);
      if (shas.read.includes(sha)) return;
      shas.waiting.add(sha);
    }
    if (this.ports.hidden()) {
      this.pendingHiddenDrafts.add(path);
      this.heardLater.add(path);
      return;
    }
    this.ports.wakePromptly?.();
    this.heard.get(path)?.();
    this.heard.set(path, this.ports.later(() => { this.heard.delete(path); void this.readHeard(path, generation); }, wait));
  }

  heardReview(branch: string, wait = HEARD_MS, generation = this.generation): void {
    if (!this.on || generation !== this.generation) return;
    if (this.ports.hidden()) {
      this.pendingHiddenReviews.add(branch);
      return;
    }
    const draftIn = this.draftInbound(() => this.current(generation));
    for (const path of draftIn.pathsForBranch(branch, this.looked)) {
      draftIn.noteHeardEnd(path);
      this.endWatch.get(path)?.();
      this.endWatch.set(path, this.ports.later(() => { this.endWatch.delete(path); void this.readEnded(path, generation); }, wait));
    }
    this.ports.wakePromptly?.();
    this.ports.lookAgain();
  }

  private async readEnded(path: string, generation: number): Promise<void> {
    if (!this.current(generation) || !this.ports.signedIn() || this.ports.hidden()) return;
    if (this.running || this.ports.personBusy()) return void this.heardReviewAgain(path, generation);
    const looked = this.looked;
    if (!looked || this.ports.offline()) return;
    const draftIn = this.draftInbound(() => this.current(generation));
    this.track((async () => {
      try {
        const done = await draftIn.readEnded(looked, path);
        if (!this.current(generation)) return;
        if (done.wake !== null) this.sooner("drafts", done.wake, () => this.ports.lookAgain());
        if (done.changed > 0 || done.rescan) this.ports.lookAgain();
      } catch {
        this.ports.diagnose("a review that the events named could not be read");
      }
    })());
  }

  private heardReviewAgain(path: string, generation: number): void {
    this.endWatch.set(path, this.ports.later(() => { this.endWatch.delete(path); void this.readEnded(path, generation); }, 2_000));
  }

  private async readHeard(path: string, generation: number): Promise<void> {
    if (!this.current(generation) || !this.ports.signedIn() || this.ports.personBusy() || this.ports.hidden()) return;
    if (this.running) {
      this.heardLater.add(path);
      return;
    }
    const looked = this.looked;
    if (!looked || this.ports.offline()) return;
    if (this.ports.policy() === "mine") {
      this.markHeardShasRead(path);
      return this.ports.lookAgain();
    }
    const heardDoc = this.ports.documentFor(path);
    if (heardDoc && this.ports.disconnected(heardDoc)) {
      this.markHeardShasRead(path);
      this.ports.wakePromptly?.();
      return this.ports.lookAgain();
    }
    const known =
      looked.drafts?.byPath.has(path) === true ||
      (looked.files.get(path)?.sent !== undefined && !this.sentRecently.has(path)) ||
      looked.rows.some((one) => one.change.path === path && one.review?.reviewBranch != null);
    if (!known) {
      this.heardAwaitingLook.add(path);
      return this.ports.lookAgain();
    }
    this.heardAwaitingLook.delete(path);
    this.heardAwaitingRetries.delete(path);
    const draftIn = this.draftInbound(() => this.current(generation));
    this.track(
      (async () => {
        try {
          const done = await draftIn.readOne(looked, path);
          if (!this.current(generation)) return;
          this.markHeardShasRead(path);
          if (done.wake !== null) this.sooner("drafts", done.wake, () => this.ports.lookAgain());
          if (done.changed > 0 || done.rescan) this.ports.lookAgain();
        } catch {
          this.ports.diagnose("a draft that the events named could not be read");
        }
      })(),
    );
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private current(generation: number): boolean {
    return this.on && this.generation === generation && this.ports.enabled();
  }

  private async pass(): Promise<void> {
    const generation = this.generation;
    const looked = this.looked;
    if (!looked || !this.ports.signedIn()) return;
    if (this.ports.personBusy()) {
      if (this.pendingMore) this.sooner("drafts", MORE_MS, () => this.ports.lookAgain());
      return;
    }
    const preparing = this.ports.prepareBoilerplate?.();
    if (preparing) {
      await preparing;
      if (!this.current(generation) || this.looked !== looked) return;
    }
    this.roomWrites.prune(looked, (path) => (NOTE_PHASE_POLICY[this.ports.phaseOf(path)].hasLiveRoom ? "live" : "local"));
    const { data } = this.state;
    const recordForeignHold = (): void => { this.holds.noteChanged(); this.state.save(); };
    syncForeignOriginHolds(looked, data, this.ports.login(), recordForeignHold);
    if (data.seen === null || data.baseline === null) {
      const stopped = await runFirstLookBaseline({ looked, generation, ports: this.ports, state: this.state, beginFirstLook: () => this.firstLook.begin(), markStartedOutbound: () => void (this.startedOutbound = true), setCopying: (value) => { if (value !== null || this.copying?.generation === generation) this.copying = value; }, awaitCopyOutbound: async () => void (await this.copyOutbound), clearOwnBlobs: (path) => this.ownBlobs.clear(path), isCurrent: () => this.current(generation) });
      syncForeignOriginHolds(looked, data, this.ports.login(), recordForeignHold);
      if (stopped) return;
    }
    this.state.dropStaleConflictTold(looked);
    this.activity.pruneUnchanged((path) => isUnchangedForFlurry(looked, path, data.seen));
    if (!this.gitChecked) {
      if (this.ports.git) {
        const checked = await this.ports.git.checkSince(data.gitMark).catch(() => null);
        if (!this.current(generation)) return;
        this.observeGit(checked, true);
      }
      this.gitChecked = true;
    }
    const taken = looked.deleted.filter((gone) => this.activity.isGit(gone.path));
    if (taken.length > 0) {
      for (const gone of taken) {
        this.ports.forgetDelete(gone.path);
        this.activity.settled(gone.path);
      }
      this.ports.notify(SAID.taken(taken.length));
      return this.ports.lookAgain();
    }
    if (this.leftPaths.waiting(looked) && ((await this.forgetReplaced(looked, generation)) || !this.current(generation))) return;
    if (releaseCaughtUp(looked, data)) this.state.save();
    this.inbound ??= new Inbound({ newFilePermit: (path) => this.draftInbound(() => this.on).renames.permitUnrelated(path), ports: this.ports, state: this.state, activity: this.activity, holds: this.holds, notices: this.notices, isLiveDeleted: (path) => this.isLiveDeleted(path), isRemoteRoom: (path, sha) => this.roomWrites.matches(path, sha), isOwnBlob: (path, sha) => this.ownBlobs.matches(path, sha), onSettled: (path, sha) => this.ownBlobs.settled(path, sha), onRebasedSent: (path, sha) => this.ownBlobs.noteRebasedSent(path, sha), ...(this.options?.quietWaitMs ? { quietWaitMs: this.options.quietWaitMs } : {}), current: () => this.current(generation), onResolved: (path) => this.clearConflictState(path) });
    const draftIn = this.draftInbound(() => this.current(generation));
    const seenSnapshot = inboundActivePaths(looked, data.seen);
    let changed = 0;
    let rescan = false;
    let unfinished = false;
    let inboundFailed = false;
    let draftBusy: ReadonlySet<string> = new Set();
    const liveHandled = new Set<string>();
    const sentThisPass = new Set<string>();
    let sent = false;
    const shown = !this.ports.hidden();
    try {
      const done = shown ? await this.inbound.run(looked, this.away !== null) : { changed: 0, rescan: false, more: false, wake: null };
      changed = done.changed;
      rescan = done.rescan;
      unfinished = done.more;
      const inboundWake = done.more ? Math.min(MORE_MS, done.wake ?? Number.POSITIVE_INFINITY) : done.wake;
      if (inboundWake !== null && this.current(generation)) this.later("inbound", inboundWake, () => this.ports.lookAgain());
    } catch {
      this.ports.diagnose("a pass of main's changes failed");
      inboundFailed = true;
      unfinished = true;
    }
    if (!this.current(generation)) return;
    if (!inboundFailed && shown && this.heardLater.size > 0) {
      const liveDone = await this.flushHeardDrafts(looked, generation, draftIn, liveHandled);
      changed += liveDone.changed;
      rescan ||= liveDone.rescan;
    }
    if (!this.current(generation)) return;
    if (!inboundFailed && looked.rows.length > 0) {
      const preBusy = new Set([...seenSnapshot, ...liveHandled, ...draftIn.busyBeforeRun(looked, new Set(data.committed))]);
      if (filterRowsForPartial(looked.rows, preBusy).length > 0) {
        sent = (await this.outbound(looked, generation, { busyPaths: preBusy }, sentThisPass)) || sent;
      }
    }
    if (!this.current(generation)) return;
    if (!inboundFailed && shown) {
      this.yieldRequested = false;
      this.hydratingDrafts = true;
      try {
        const drafts = await draftIn.run(looked, (sha) => this.inbound?.textOf(sha), new Set([...liveHandled, ...sentThisPass]));
        changed += drafts.changed;
        rescan ||= drafts.rescan;
        draftBusy = drafts.busyPaths;
        this.firstLook.added(drafts.changed);
        if (drafts.more) unfinished = true;
        const draftWake = drafts.more ? Math.min(MORE_MS, drafts.wake ?? Number.POSITIVE_INFINITY) : drafts.wake;
        if (draftWake !== null && this.current(generation)) this.sooner("drafts", draftWake, () => this.ports.lookAgain());
      } catch {
        this.ports.diagnose("a pass of main's changes failed");
        inboundFailed = true;
        unfinished = true;
      } finally {
        this.hydratingDrafts = false;
      }
      if (this.current(generation) && this.heardLater.size > 0) {
        const afterLive = await this.flushHeardDrafts(looked, generation, draftIn, liveHandled);
        changed += afterLive.changed;
        rescan ||= afterLive.rescan;
      }
    }
    if (!this.current(generation)) return;
    if (this.away) {
      this.away.count += changed;
      if (changed === 0 && !unfinished && !rescan) {
        if (this.away.count > 0) this.ports.notify(DRAFT_SAID.away(this.away.count));
        this.away = null;
      }
    }
    if (shown) this.pendingMore = unfinished;
    const settlingInbound = changed > 0 || rescan || unfinished;
    if (!settlingInbound) {
      this.firstLook.report(this.ports);
      await this.keepBases(looked, generation);
      if (!this.current(generation)) return;
      sent = (await this.outbound(looked, generation, undefined, sentThisPass)) || sent;
      this.markPassed(generation);
      if (sent && this.current(generation)) this.ports.lookAgain();
      return;
    }
    if (!inboundFailed && this.current(generation)) {
      sent = (await this.outbound(looked, generation, { busyPaths: new Set([...seenSnapshot, ...liveHandled, ...draftBusy]) }, sentThisPass)) || sent;
    }
    this.markPassed(generation);
    if (!this.current(generation)) return;
    if (changed > 0 || rescan || sent) this.ports.lookAgain();
  }

  private markPassed(generation: number): void {
    if (this.passedOnce || !this.current(generation)) return;
    this.passedOnce = true;
    this.ports.holdsChanged?.();
  }

  passed(): boolean {
    return this.passedOnce;
  }

  async bringIn(path: string): Promise<boolean> {
    const looked = this.looked;
    if (!looked || !this.ports.signedIn()) return false;
    const generation = this.generation;
    this.bringer ??= new Inbound({ newFilePermit: (path) => this.draftInbound(() => this.on).renames.permitUnrelated(path), ports: this.ports, state: this.state, activity: this.activity, holds: this.holds, isRemoteRoom: (path, sha) => this.roomWrites.matches(path, sha), onSettled: (path, sha) => this.ownBlobs.settled(path, sha), ...(this.options?.quietWaitMs ? { quietWaitMs: this.options.quietWaitMs } : {}), current: () => this.generation === generation && this.ports.enabled() });
    return this.bringer.bringIn(looked, path);
  }

  addToMyNote = (path: string, always = false): void => void this.offers.add(path, always);
  addToMyNoteOnce = (path: string, always = true): Promise<void> => this.offers.add(path, always);
  offered = (): readonly string[] => this.offers.offered();
  policyFor(path: string, draft: Pick<Draft, "blob">): StayDrafts {
    return this.draftIn?.policyFor(path, draft) ?? this.ports.policy();
  }
  addOffered = (): void => this.offers.addAll();
  livened = (paths?: readonly string[]): void => {
    this.offers.livened();
    if (!paths || paths.length === 0) return;
    for (const path of paths) this.inbound?.release(path);
    this.ports.lookAgain();
  };

  freed(paths: readonly string[]): void {
    if (paths.length === 0) return;
    for (const path of paths) {
      this.inbound?.release(path);
      this.draftIn?.release(path);
      this.outboundUnsaved.delete(path);
    }
    this.ports.lookAgain();
  }

  private deferOutboundUnsaved(path: string): void {
    const now = this.ports.now();
    const until = stepBackoff(this.outboundUnsaved, path, now, UNSAVED_WAITS_MS);
    if (until !== null) this.sooner("drafts", until - now + WAKE_PAD_MS, () => this.ports.lookAgain());
  }

  panesChanged(onlyPath?: string): void {
    if (!this.on) return;
    const all = [...new Set([...(this.draftIn?.unsavedPaths() ?? []), ...(this.inbound?.unsavedPaths() ?? []), ...this.outboundUnsaved.keys()])];
    const paths = onlyPath === undefined ? all : all.filter((path) => path === onlyPath);
    if (paths.length === 0) return;
    const generation = this.generation;
    void Promise.all(paths.map(async (path) => ((await this.ports.vault.hasUnsavedText(path)) ? null : path))).then((checked) => {
      if (!this.current(generation)) return;
      const free = checked.filter((path): path is string => path !== null);
      if (free.length > 0) this.freed(free);
    });
  }

  private later(timer: Timer, ms: number, fn: () => void): void {
    this.cancelTimer(timer);
    this.timers.set(timer, { at: this.ports.now() + ms, cancel: this.ports.later(() => { this.timers.delete(timer); fn(); }, ms) });
  }
  private sooner(timer: Timer, ms: number, fn: () => void, floorMs = 0): void {
    const now = this.ports.now();
    const effective = Math.max(ms, floorMs);
    const existing = this.timers.get(timer);
    if (existing && existing.at >= now + floorMs && existing.at > now && existing.at < now + effective) return;
    this.later(timer, effective, fn);
  }
  private scheduleOutboundAt(ms: number, generation: number): void { this.sooner("outbound", ms, () => this.wakeOutbound(generation), Math.max(0, this.budget.waitFor(WRITES_PER_FILE))); }
  private cancelTimer(timer: Timer): void { this.timers.get(timer)?.cancel(); this.timers.delete(timer); }
  private keepBases(looked: Looked, generation: number): Promise<void> { return keepMissingBases(looked, this.ports, this.basesTried, () => this.current(generation)); }
  private burstFiles(looked: Looked): Looked["rows"] {
    const burst = new Set(this.state.data.burst);
    return looked.rows.filter((row) => row.change.kind === "new" && burst.has(changeKey(row.change)) && !this.ports.inGroup(row.change.path));
  }
  canGroupHeld(): boolean {
    const looked = this.looked;
    return this.on && looked !== null && !this.grouping && this.ports.groupsOn() && !this.ports.groupsLocked() && this.burstFiles(looked).length >= 2;
  }
  async groupHeld(): Promise<{ grouped: number; left: number }> {
    const looked = this.looked;
    if (!this.on || !looked || this.grouping || this.ports.personBusy()) return { grouped: 0, left: 0 };
    this.grouping = true;
    try {
      const done = await this.groupFiles(looked);
      if (done.grouped > 0 && this.burstNotice?.shown()) { this.burstNotice.hide(); this.burstNotice = null; this.burstPaths.clear(); }
      return done;
    } finally {
      this.grouping = false;
    }
  }
  private groupFiles(looked: Looked): Promise<{ grouped: number; left: number }> { return groupBurstFiles(looked, this.burstFiles(looked), this.ports, this.budget, this.state, () => this.on); }
  private pruneHeld(looked: Looked, committed: ReadonlySet<string>): { changed: boolean; releasedFlurry: Set<string> } {
    return this.holds.prune(looked, committed, (key) => { this.tries.delete(key); this.retryAt.delete(key); this.laterTries.delete(key); });
  }
  attachmentProblems(path: string, problems: ReadonlyArray<AttachmentProblem>): void { this.attachments.problems(path, problems); }

  attachmentRow(path: string, words: string | null): void { this.attachments.row(path, words); }
  heldWhy(path: string): string | null {
    const { looked } = this;
    return this.holds.why(looked, path, this.on, this.attachments.note(path)) ?? (this.on && !this.startedOutbound && looked !== null ? this.launchBurst.why(looked, path, () => this.planFor(looked, {}).plan) : null);
  }
  private launchBurst = new LaunchBurstWhy();
  private isLaunchPending(): boolean {
    const { data } = this.state;
    return !this.startedEdits || data.seen === null || data.baselinePending === true || this.gitMovedAtStart;
  }
  isLaunchHeld(path: string): boolean {
    if (!this.on) return false;
    if (this.gitMovedAtStart) return true;
    if (this.isLaunchPending()) {
      if (this.looked === null) return true;
      return this.looked.rows.some((row) => row.change.path === path && row.change.kind === "edited");
    }
    return this.holds.isLaunchHeld(this.looked, path);
  }
  hydratingDraftPaths(): Set<string> | HydrationUnknown {
    if (!this.on) return new Set<string>();
    if (!this.looked?.drafts) return HYDRATION_UNKNOWN;
    return this.draftIn?.hydratingPaths(this.looked) ?? new Set<string>();
  }
  skippedHydratingDraftPaths(): Set<string> {
    if (!this.on || !this.looked?.drafts) return new Set<string>();
    return this.draftIn?.skippedHydratingPaths(this.looked) ?? new Set<string>();
  }
  deferredHydratingDraftPaths(paths: ReadonlySet<string>): Set<string> { return this.draftIn?.deferredPaths(paths) ?? new Set<string>(); }
  hydratingDraftsCount(): number {
    const paths = this.hydratingDraftPaths();
    return isHydrationUnknown(paths) ? 0 : paths.size;
  }
  isRetiredRenameSource(path: string): boolean { return this.draftIn?.isRetired(path) === true; }
  isPendingInboundRenameTarget(path: string): boolean { return this.on && this.holds.isPendingRenameTarget(path); }
  get pendingMoves(): StayHolds | null { return this.on ? this.holds : null; }
  refreshBurstNotice(path?: string): void { this.burstNotice = syncBurstNoticeHandle(this.looked, this.state.data, this.burstPaths, this.burstNotice, path); }
  newFilePermit(path: string): NewFilePermit | null { return this.draftInbound(() => this.on).renames.permitUnrelated(path); }
  createNew(path: string, text: string): ReturnType<StayVault["create"]> { const permit = this.newFilePermit(path); return permit === null ? Promise.resolve("exists") : this.ports.vault.create(path, text, permit); }

  clearHoldFor(path: string): void { this.holds.clearHoldFor(path); this.notices.hide(path, "reopened-deleted"); this.refreshBurstNotice(path); }
  noteLocalRename(from: string, to: string): void {
    this.draftIn?.noteLocalRename(from, to);
    this.holds.clearHoldFor(to);
    const key = changeKey({ kind: "new", path: to });
    this.retryAt.delete(key);
    this.tries.delete(key);
    this.laterTries.delete(key);
  }

  private conflictKey(looked: Looked, path: string): string {
    const entry = looked.files.get(path);
    return `${looked.drafts?.byPath.get(path)?.blob ?? ""}|${entry?.sha ?? ""}|${entry?.sent ?? ""}|${entry?.base ?? ""}`;
  }

  private draftConflictResolved(path: string): void {
    this.conflicts.delete(path);
    this.githubHeldBase.delete(path);
    this.draftIn?.clearConflict(path);
    const reason = this.holds.editHoldReason(path);
    if (reason === "github" || reason === "removedOnBranch") this.holds.clearEditHold(path);
    if (this.state.data.endedOwn?.[path] !== undefined) { delete this.state.data.endedOwn[path]; this.state.save(); }
  }

  private clearConflictState(path: string, head?: string): void {
    this.draftConflictResolved(path);
    this.draftIn?.forgetSeen(path);
    this.inbound?.caughtUp(path, undefined, false);
    this.notices.hide(path);
    if (head !== undefined && this.ports.resolved) this.ports.resolved(path, { head });
    else this.ports.choice?.(path, null);
  }

  conflictResolved(path: string, head?: string, settled?: ConflictResolvedMeta): void {
    this.ownBlobs.recordResolvedConflict(path, this.looked, settled);
    this.clearConflictState(path, head);
  }

  private followed(looked: Looked, row: Looked["rows"][number], committed: ReadonlySet<string>, blockedNew: BlockedNew): boolean {
    const path = row.change.path;
    const draft = looked.drafts?.byPath.get(path);
    if (isEdit(row, committed, { looked, login: this.ports.login(), blockedNew }) && this.ports.inGroup(path)) {
      if (draft?.inGroup !== true) return false;
      return follows(draft, this.ports.login(), looked.files.get(path), this.policyFor(path, draft));
    }
    if (!draft) return true;
    return follows(draft, this.ports.login(), looked.files.get(path), this.policyFor(path, draft));
  }

  private editRules(looked: Looked): NonNullable<Parameters<typeof planOutbound>[0]["edits"]> | null {
    return buildEditRules({
      looked, data: this.state.data, login: this.ports.login(), quitGraceMs: QUIT_GRACE_MS, beganAt: this.beganAt, conflicts: this.conflicts,
      isSuspect: (p) => this.activity.isSuspect(p), isRemoteRoom: (p, s) => this.roomWrites.matches(p, s), ...this.ownBlobs.rebasedCallbacks(),
      isDraftPending: (p) => this.draftIn?.pending(p) === true, conflictKey: (c, p) => this.conflictKey(c, p), waitFor: (p, m, s) => this.pace.waitFor(p, m, s),
      changedByPersonSince: (p, s, m, t, h) => this.activity.changedByPersonSince(p, s, m, t, h),
    });
  }

  private scheduleFlurry(generation: number): void {
    const nextFlurry = this.holds.nextFlurryAt();
    if (nextFlurry !== null && this.current(generation)) this.later("flurry", Math.max(0, nextFlurry - this.ports.now()) + WAKE_PAD_MS, () => this.ports.lookAgain());
    else this.cancelTimer("flurry");
  }

  private ensureFlurryScheduled(generation: number): void {
    const next = this.holds.nextFlurryAt();
    if (next !== null && this.current(generation)) this.sooner("flurry", Math.max(MORE_MS, next - this.ports.now() + WAKE_PAD_MS), () => this.ports.lookAgain());
  }

  private startHoldNow = (): "baseline" | "closed" | null => (this.gitMovedAtStart ? "closed" : this.state.data.baselinePending === true ? "baseline" : null);

  private planFor(looked: Looked, opts: { partial?: { busyPaths: ReadonlySet<string> }; sentPaths?: Set<string> }): { plan: OutboundPlan; edits: OutboundInput["edits"] | null; startHold: "baseline" | "closed" | null; committed: Set<string>; blockedNew: BlockedNew } {
    const { data } = this.state;
    const { partial, sentPaths } = opts;
    const edits = this.editRules(looked);
    const startHold = this.startHoldNow();
    const committed = new Set(data.committed);
    const blockedNew: BlockedNew = { baseline: new Set(data.baseline), held: new Set(data.held), kept: partial ? keptPathsReadOnly(looked, data) : new Set(data.kept) };
    const env: PlanEnv = {
      ports: this.ports, data, activity: this.activity, roomWrites: this.roomWrites, draftIn: this.draftIn, retryAt: this.retryAt, released: this.releasedAtStart,
      policyFor: (path, draft) => this.policyFor(path, draft), isLiveDeleted: (path) => this.isLiveDeleted(path), followed: (row, held, blocked) => this.followed(looked, row, held, blocked),
    };
    const use: PlanUse = { startHold, atStart: !this.startedOutbound, editsAtStart: edits !== null && !this.startedEdits, edits, committed, blockedNew, ...(partial ? { partial } : {}), ...(sentPaths ? { sentPaths } : {}) };
    const plan = planOutbound(buildPlanInput(env, looked, use));
    return { plan, edits, startHold, committed, blockedNew };
  }

  private async outbound(looked: Looked, generation: number, partial?: { busyPaths: ReadonlySet<string> }, sentPaths?: Set<string>): Promise<boolean> {
    const { data } = this.state;
    const login = this.ports.login();
    if (!partial) pruneStayLists(looked, data, login);
    const prepared = this.holds.batch(() => {
      const wasLaunchPending = this.isLaunchPending();
      if (!partial) {
        refreshGithubHolds(looked, data, this.githubHeldBase, (path, base) => {
          this.clearConflictState(path);
          this.inbound?.caughtUp(path, base);
        });
        const pruned = this.pruneHeld(looked, new Set(data.committed));
        if (!this.startedOutbound || !this.startedEdits) for (const path of pruned.releasedFlurry) this.releasedAtStart.add(path);
        if (syncKeptPaths(looked, data)) {
          this.holds.noteChanged();
          this.ports.lookAgain();
        }
      }
      const quiet = this.activity.quietIn();
      if (quiet > 0 && !partial && !this.startedOutbound) {
        this.scheduleFlurry(generation);
        this.state.save();
        this.later("outbound", quiet + WAKE_PAD_MS, () => this.wakeOutbound(generation));
        return null;
      }
      const { plan, edits, startHold, committed, blockedNew } = this.planFor(looked, { ...(partial ? { partial } : {}), ...(sentPaths ? { sentPaths } : {}) });
      if (!partial) {
        this.startedOutbound = true;
        if (edits) this.startedEdits = true;
      }
      if (!partial) {
        const recorded = this.holds.recordHeld(looked, plan.hold, { startReason: startHold ?? "closed", burst: plan.burst !== null });
        if (this.startedOutbound && this.startedEdits && edits !== null && quiet === 0 && !this.activity.hasGit()) {
          this.releasedAtStart.clear();
          this.gitMovedAtStart = false;
          if (data.baselinePending) delete data.baselinePending;
          if (this.pendingGitMark !== null) {
            data.gitMark = this.pendingGitMark;
            this.pendingGitMark = null;
          }
        }
        if (wasLaunchPending && !this.isLaunchPending()) this.holds.noteChanged();
        this.burstNotice = syncBurstNoticeHandle(looked, data, this.burstPaths, this.burstNotice);
        this.burstNotice = notifyOutboundRecorded({ recorded, plan, groupable: this.burstFiles(looked).length, ports: this.ports, burstPaths: this.burstPaths, burstNotice: this.burstNotice, groupHeld: () => void this.groupHeld() });
        this.scheduleFlurry(generation);
      } else this.ensureFlurryScheduled(generation);
      const needCalm = !partial && quiet > 0 && (data.baselinePending === true || this.pendingGitMark !== null || this.releasedAtStart.size > 0 || this.gitMovedAtStart);
      const wait = Math.min(plan.wait ?? Number.POSITIVE_INFINITY, needCalm ? quiet : Number.POSITIVE_INFINITY);
      if (wait !== Number.POSITIVE_INFINITY && this.current(generation)) this.later("edits", wait + WAKE_PAD_MS, () => this.wakeOutbound(generation));
      this.state.save();
      return { plan, committed, blockedNew };
    });
    if (prepared === null) return false;
    const { plan, committed, blockedNew } = prepared;
    if (!partial) {
      const rowPaths = new Set(looked.rows.map((row) => row.change.path));
      for (const path of [...this.outboundUnsaved.keys()]) if (!rowPaths.has(path)) this.outboundUnsaved.delete(path);
    }
    const { sent, gaveUp, unsure } = await sendPlannedOutbound({
      rows: plan.send, looked, generation, login, committed, blockedNew, writesPerFile: WRITES_PER_FILE, maxTries: TRIES,
      ports: this.ports, state: this.state, activity: this.activity, budget: this.budget, pace: this.pace, holds: this.holds,
      githubHeldBase: this.githubHeldBase, conflicts: this.conflicts, retryAt: this.retryAt, tries: this.tries, laterTries: this.laterTries, outboundUnsaved: this.outboundUnsaved,
      ...(sentPaths ? { sentPaths } : {}),
      onSent: (path) => { this.ownBlobs.noteOutboundSent(path, this.looked?.files.get(path)); this.sentRecently.set(path, this.ports.now()); },
      isCurrent: () => this.current(generation),
      isDraftPending: (path) => this.draftIn?.pending(path) === true, memberBranchOf: (path) => (this.looked?.drafts?.byPath.get(path)?.inGroup ? this.looked.drafts.byPath.get(path)!.branch : undefined),
      clearDraftConflict: (path) => void this.draftIn?.clearConflict(path), tellDraftConflict: (path, blob) => void this.draftIn?.tellConflict(path, blob),
      conflictKey: (cur, path) => this.conflictKey(cur, path), deferOutboundUnsaved: (path) => this.deferOutboundUnsaved(path),
      deletedOnGithub: (path, at) => this.deletedOnGithub(path, at), scheduleOutbound: (ms) => this.scheduleOutboundAt(ms, generation),
    });
    if (!this.current(generation)) return false;
    if (unsure > 0) this.ports.notify(`${LOST_ANSWER_TITLE}. ${LOST_ANSWER_DESCRIPTION}`);
    const next = Math.min(...[...this.retryAt.values()].filter((at) => at > this.ports.now()), Number.POSITIVE_INFINITY);
    if (next !== Number.POSITIVE_INFINITY) this.scheduleOutboundAt(next - this.ports.now() + WAKE_PAD_MS, generation);
    if (gaveUp > 0) this.ports.notify(SAID.gaveUp(gaveUp));
    if (sent > 0 && !partial) this.ports.lookAgain();
    return sent > 0;
  }
}
