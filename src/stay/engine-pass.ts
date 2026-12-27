import type { Looked } from "../changes/model";
import type { Activity } from "./activity";
import type { FirstLook } from "./aware-steps";
import type { DraftInbound } from "./draft-inbound";
import type { GitObservation } from "./git-watch";
import type { StayHolds } from "./holds";
import { Inbound, NOTE_PHASE_POLICY } from "./inbound";
import { type LeftPaths, releaseCaughtUp } from "./left-paths";
import { isUnchangedForFlurry, runFirstLookBaseline, syncForeignOriginHolds } from "./outbound-helpers";
import { filterRowsForPartial, inboundActivePaths } from "./outbound-pass";
import type { OwnBlobs } from "./own-blobs";
import type { PutBack } from "./put-back";
import type { RoomWrites } from "./room-writes";
import type { StayState } from "./state";
import type { StayPorts } from "./types";
import { DRAFT_SAID, STAY_SAID as SAID } from "./words";

interface StayPassContext {
  readonly generation: number;
  readonly looked: Looked;
  readonly moreMs: number;
  readonly ports: StayPorts;
  readonly state: StayState;
  readonly activity: Activity;
  readonly holds: StayHolds;
  readonly roomWrites: RoomWrites;
  readonly ownBlobs: OwnBlobs;
  readonly firstLook: FirstLook;
  readonly leftPaths: LeftPaths;
  readonly heardLater: ReadonlySet<string>;
  readonly getPendingMore: () => boolean;
  readonly setPendingMore: (value: boolean) => void;
  readonly isCurrent: () => boolean;
  readonly isLookedCurrent: () => boolean;
  readonly getGitChecked: () => boolean;
  readonly setGitChecked: (value: boolean) => void;
  readonly observeGit: (obs: GitObservation | null, atStart: boolean) => boolean;
  readonly markStartedOutbound: () => void;
  readonly setCopying: (value: { generation: number; paths: Set<string>; lower: Set<string> } | null) => void;
  readonly awaitCopyOutbound: () => Promise<void>;
  readonly forgetReplaced: () => Promise<boolean>;
  readonly getInbound: () => Inbound;
  readonly getDraftInbound: () => DraftInbound;
  readonly getPutBack: () => PutBack;
  readonly getAway: () => { count: number } | null;
  readonly clearAway: () => void;
  readonly resetYield: () => void;
  readonly setHydratingDrafts: (value: boolean) => void;
  readonly flushHeardDrafts: (draftIn: DraftInbound, handled: Set<string>) => Promise<{ changed: number; rescan: boolean }>;
  readonly laterInbound: (ms: number) => void;
  readonly soonerDrafts: (ms: number) => void;
  readonly keepBases: () => Promise<void>;
  readonly outbound: (partial?: { busyPaths: ReadonlySet<string> }, sentPaths?: Set<string>) => Promise<boolean>;
  readonly markPassed: () => void;
}

export async function runStayPass(ctx: StayPassContext): Promise<void> {
  const { generation, looked, ports, state } = ctx;
  if (!ports.signedIn()) return;
  if (ports.personBusy()) {
    if (ctx.getPendingMore()) ctx.soonerDrafts(ctx.moreMs);
    return;
  }
  const preparing = ports.prepareBoilerplate?.();
  if (preparing) {
    await preparing;
    if (!ctx.isCurrent() || !ctx.isLookedCurrent()) return;
  }
  ctx.roomWrites.prune(looked, (path) => (NOTE_PHASE_POLICY[ports.phaseOf(path)].hasLiveRoom ? "live" : "local"));
  const { data } = state;
  const recordForeignHold = (): void => {
    ctx.holds.noteChanged();
    state.save();
  };
  syncForeignOriginHolds(looked, data, ports.login(), recordForeignHold);
  if (data.seen === null || data.baseline === null) {
    const stopped = await runFirstLookBaseline({
      looked,
      generation,
      ports,
      state,
      beginFirstLook: () => ctx.firstLook.begin(),
      markStartedOutbound: ctx.markStartedOutbound,
      setCopying: ctx.setCopying,
      awaitCopyOutbound: ctx.awaitCopyOutbound,
      clearOwnBlobs: (path) => ctx.ownBlobs.clear(path),
      isCurrent: ctx.isCurrent,
    });
    syncForeignOriginHolds(looked, data, ports.login(), recordForeignHold);
    if (stopped) return;
  }
  state.dropStaleConflictTold(looked);
  ctx.activity.pruneUnchanged((path) => isUnchangedForFlurry(looked, path, data.seen));
  if (!ctx.getGitChecked()) {
    if (ports.git) {
      const checked = await ports.git.checkSince(data.gitMark).catch(() => null);
      if (!ctx.isCurrent()) return;
      ctx.observeGit(checked, true);
    }
    ctx.setGitChecked(true);
  }
  const taken = looked.deleted.filter((gone) => ctx.activity.isGit(gone.path));
  if (taken.length > 0) {
    for (const gone of taken) {
      ports.forgetDelete(gone.path);
      ctx.activity.settled(gone.path);
    }
    ports.notify(SAID.taken(taken.length));
    return ports.lookAgain();
  }
  if (ctx.leftPaths.waiting(looked) && ((await ctx.forgetReplaced()) || !ctx.isCurrent())) return;
  if (releaseCaughtUp(looked, data)) state.save();
  const inbound = ctx.getInbound();
  const draftIn = ctx.getDraftInbound();
  const seenSnapshot = inboundActivePaths(looked, data.seen);
  let changed = 0;
  let rescan = false;
  let unfinished = false;
  let inboundFailed = false;
  let draftBusy: ReadonlySet<string> = new Set();
  const liveHandled = new Set<string>();
  const sentThisPass = new Set<string>();
  let sent = false;
  const shown = !ports.hidden();
  const putBack = ctx.getPutBack();
  const followed = shown ? await putBack.run(looked, ctx.isCurrent) : null;
  if (!ctx.isCurrent()) return;
  if (followed !== null && followed.back > 0) return ports.lookAgain();
  try {
    if (shown) ctx.holds.releaseMadeAgain(looked);
    const done = shown ? await inbound.run(looked, ctx.getAway() !== null) : { changed: 0, rescan: false, more: false, wake: null };
    changed = done.changed;
    rescan = done.rescan;
    unfinished = done.more;
    const inboundWake = done.more ? Math.min(ctx.moreMs, done.wake ?? Number.POSITIVE_INFINITY) : done.wake;
    if (inboundWake !== null && ctx.isCurrent()) ctx.laterInbound(inboundWake);
  } catch {
    ports.diagnose("a pass of main's changes failed");
    inboundFailed = true;
    unfinished = true;
  }
  if (!ctx.isCurrent()) return;
  if (!inboundFailed && shown && ctx.heardLater.size > 0) {
    const liveDone = await ctx.flushHeardDrafts(draftIn, liveHandled);
    changed += liveDone.changed;
    rescan ||= liveDone.rescan;
  }
  if (!ctx.isCurrent()) return;
  if (!inboundFailed && looked.rows.length > 0) {
    const preBusy = new Set([...seenSnapshot, ...liveHandled, ...draftIn.busyBeforeRun(looked, new Set(data.committed))]);
    if (filterRowsForPartial(looked.rows, preBusy).length > 0) {
      sent = (await ctx.outbound({ busyPaths: preBusy }, sentThisPass)) || sent;
    }
  }
  if (!ctx.isCurrent()) return;
  if (!inboundFailed && shown) {
    ctx.resetYield();
    ctx.setHydratingDrafts(true);
    try {
      const drafts = await draftIn.run(looked, (sha) => inbound.textOf(sha), new Set([...liveHandled, ...sentThisPass, ...(followed?.waiting ?? [])]));
      changed += drafts.changed;
      rescan ||= drafts.rescan;
      draftBusy = drafts.busyPaths;
      ctx.firstLook.added(drafts.changed);
      if (drafts.more) unfinished = true;
      const draftWake = drafts.more ? Math.min(ctx.moreMs, drafts.wake ?? Number.POSITIVE_INFINITY) : drafts.wake;
      if (draftWake !== null && ctx.isCurrent()) ctx.soonerDrafts(draftWake);
    } catch {
      ports.diagnose("a pass of main's changes failed");
      inboundFailed = true;
      unfinished = true;
    } finally {
      ctx.setHydratingDrafts(false);
    }
    if (ctx.isCurrent() && ctx.heardLater.size > 0) {
      const afterLive = await ctx.flushHeardDrafts(draftIn, liveHandled);
      changed += afterLive.changed;
      rescan ||= afterLive.rescan;
    }
  }
  if (!ctx.isCurrent()) return;
  const away = ctx.getAway();
  if (away) {
    away.count += changed;
    if (changed === 0 && !unfinished && !rescan) {
      if (away.count > 0) ports.notify(DRAFT_SAID.away(away.count));
      ctx.clearAway();
    }
  }
  if (shown) ctx.setPendingMore(unfinished);
  const settlingInbound = changed > 0 || rescan || unfinished;
  if (!settlingInbound) {
    ctx.firstLook.report(ports);
    await ctx.keepBases();
    if (!ctx.isCurrent()) return;
    sent = (await ctx.outbound(undefined, sentThisPass)) || sent;
    ctx.markPassed();
    if (sent && ctx.isCurrent()) ports.lookAgain();
    return;
  }
  if (!inboundFailed && ctx.isCurrent()) {
    sent = (await ctx.outbound({ busyPaths: new Set([...seenSnapshot, ...liveHandled, ...draftBusy]) }, sentThisPass)) || sent;
  }
  ctx.markPassed();
  if (!ctx.isCurrent()) return;
  if (changed > 0 || rescan || sent) ports.lookAgain();
}
