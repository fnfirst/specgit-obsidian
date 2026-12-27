import type { EditorView, ViewUpdate } from "@codemirror/view";
import { fileAttachmentLinks } from "../changes/attachment-links";
import type { PressClaim } from "../connect/press";
import { DELETED_WORDS } from "../deleted-words";
import { baseBelongsToRepo } from "../disk/bases";
import { Budget } from "../disk/diff";
import { eolOf, toLf } from "../disk/line-endings";
import { changesBetween, mergeRegions, unpublishedPlaces } from "../disk/merge";
import { cameInNow, changesIn, conflictsIn, joinedWords, resolved, theirsStanding } from "../disk/regions";
import { type DocumentRef, noteName } from "../mapping";
import { device } from "../network/device";
import { within } from "../patience";
import { leadingTab } from "../presence";
import { lineageOf } from "../room/lineage";
import { mergeLedgerOf } from "../room/merge-claims";
import type { Room } from "../room/room";
import { joinFailedWords, type NoteStatus } from "../status";
import { isBeingRenamed } from "./follow-rename";
import { addedAttachmentLinks, fromRoom, type LocalLinkSink } from "./binding";
import type { Outcome } from "./join";
import type { NoteNotices } from "./note-notices";
import { DRAFT_AUTHOR_PATIENCE_MS, SAID } from "./note-words";
import type { OwnWrites } from "./own-write";
import { joiningEditableField, pausedOfflineField, type Phase, phaseField, setJoiningEditable, setPausedOffline, setPhase } from "./phase";
import { choiceUsedUp, reconcileRemoteBranch, type RemoteBranchEvent, type RemoteBranchState } from "./resume-branch";
import { type DeletedRowRescue, notifyRowDeleted } from "./row-rescue";
import type { EditorServices } from "./services";
import { BACKGROUND_RELEASE_MS, isDomVisible } from "./visibility";
import { shownDom } from "./reading-view";

export interface BoundSession {
  readonly boundFrom: string;
  readonly boundBase: string | null;
  diskText: string | null;
  recorded: string | null;
}

export function rowRescueNotice(services: EditorServices, currentPath: () => string): (rescue: DeletedRowRescue) => void {
  return (rescue) => void notifyRowDeleted(services, currentPath(), rescue);
}

export function notifyDeletedOnSpecgit(services: EditorServices, told: NoteNotices, path: string, text: string, typed: boolean): void {
  if (told.deletedShown(path)) return;
  const words = typed ? `${DELETED_WORDS.title}. ${DELETED_WORDS.typed}` : DELETED_WORDS.title;
  if (!services.notifyActions) return services.notify(words, path);
  const close = { label: DELETED_WORDS.close, run: () => services.closeNote?.(path) };
  const copy = {
    label: DELETED_WORDS.copy,
    run: () => {
      const done = (): void => void services.notify(DELETED_WORDS.copyFailed);
      try {
        void navigator.clipboard.writeText(text).catch(done);
      } catch {
        done();
      }
    },
  };
  told.deletedRaised(path, services.notifyActions(words, typed ? [copy, close] : [close], path, typed));
}

export function typesWhileJoining(services: Pick<EditorServices, "canTypeWhileJoining" | "isLocalOnlyNew" | "bases"> & Partial<Pick<EditorServices, "documentFor">>, path: string, emptyDoc = false): boolean {
  if ((services.canTypeWhileJoining?.(path, emptyDoc) ?? services.isLocalOnlyNew?.(path)) === true) return true;
  if (!services.bases.intact(path)) return false;
  const doc = services.documentFor?.(path);
  if (!doc) return true;
  const read = services.bases.read(path);
  return read.status === "found" && baseBelongsToRepo(read.base, doc.repo);
}

export function typingWords(input: { phase: Phase; deleted: boolean; editable: boolean; readerOnly: boolean; buffered?: boolean; copyKept: () => boolean }): string | null {
  if (input.deleted && input.phase === "locked") return DELETED_WORDS.typing;
  if (input.phase !== "joining" || input.readerOnly) return null;
  if (!input.editable) return input.buffered ? SAID.joiningKept : SAID.joining;
  return input.copyKept() ? SAID.joiningKept : null;
}

export function announceCameIn(
  services: EditorServices,
  path: string,
  ref: DocumentRef | null,
  before: string,
  after: string,
  kept: boolean,
  git: string | null | undefined,
  room: string,
  isCurrent: () => boolean,
  unsaid = false,
): void {
  if (services.mainMoved?.(path)) services.notify(SAID.mainMoved);
  if (unsaid) return;
  const shown = changesBetween(before, after);
  if (shown === null) return;
  const unnamed = cameInNow(changesIn(shown), kept);
  const update = services.cameIn(path, shown, unnamed, ref !== null);
  if (!update || !ref) return;
  const patience = <T,>(read: Promise<T> | undefined, fallback: T): Promise<T> => within(read ?? Promise.resolve(fallback), DRAFT_AUTHOR_PATIENCE_MS, fallback).catch(() => fallback);
  void Promise.all([
    patience(services.draftBy?.(path), null),
    patience<string | null>(git !== undefined ? Promise.resolve(git) : services.gitCopy(ref).then((copy) => (copy === null ? null : toLf(copy))), null),
  ]).then(([by, gitText]) => {
    const split = isCurrent() ? unpublishedPlaces(shown, gitText, room) : null;
    if (split === null) update(unnamed);
    else update(joinedWords(split, by, kept), split.unpublished === 0 ? null : by);
  });
}

export function seedAuthoredLinks(services: EditorServices, path: string, before: string, roomBefore: string, base: string | null, git: string | null | undefined, kept: string): void {
  const ownLinks = services.ownLinks;
  if (!ownLinks || path === "") return;
  const local = fileAttachmentLinks(path, before);
  if (local.length === 0) return;
  const inKept = new Set(fileAttachmentLinks(path, kept));
  const known = new Set(fileAttachmentLinks(path, roomBefore));
  if (base !== null) for (const link of fileAttachmentLinks(path, base)) known.add(link);
  if (git !== undefined && git !== null) for (const link of fileAttachmentLinks(path, git)) known.add(link);
  const stored = services.bases.read(path);
  if (stored.status === "found") {
    const doc = services.documentFor(path);
    if (!doc || baseBelongsToRepo(stored.base, doc.repo)) {
      for (const link of fileAttachmentLinks(path, stored.base.text)) known.add(link);
    }
  }
  const authored = local.filter((link) => inKept.has(link) && !known.has(link));
  if (authored.length > 0) ownLinks.added(path, authored);
}

export function resolveFollowerBind(input: {
  followerText: string;
  roomText: string;
  readOnly: boolean;
  session: BoundSession | null;
  lostFrom?: string | null;
  locallyEdited: boolean;
  peerOwnWrites: readonly OwnWrites[];
}): { kind: "follow"; replaced: boolean } | { kind: "merge"; kept: string; base: string; both: number } {
  const { followerText, roomText, readOnly, session, lostFrom = null, locallyEdited, peerOwnWrites } = input;
  const knownSnapshot =
    followerText === roomText ||
    followerText === lostFrom ||
    followerText === session?.boundFrom ||
    (!locallyEdited &&
      (followerText === session?.boundBase ||
        followerText === session?.recorded ||
        followerText === session?.diskText ||
        peerOwnWrites.some((writes) => writes.holds(followerText))));
  if (knownSnapshot) return { kind: "follow", replaced: false };
  const ancestor = session?.boundBase ?? null;
  const base = lostFrom ?? (ancestor !== null && (ancestor !== roomText || locallyEdited) ? ancestor : null);
  if (readOnly || base === null) return { kind: "follow", replaced: true };
  const merged = mergeRegions(base, followerText, roomText, new Budget(250));
  if (conflictsIn(merged) === 0) return { kind: "merge", kept: theirsStanding(merged), base, both: 0 };
  const wovenTogether = conflictsIn(mergeRegions(base, followerText, roomText, new Budget(250), "overlap")) === 0;
  const kept = wovenTogether ? resolved(merged, Array.from({ length: conflictsIn(merged) }, () => "both")) : null;
  return kept === null ? { kind: "follow", replaced: true } : { kind: "merge", kept, base, both: conflictsIn(merged) };
}

export interface LiveRemoteHost {
  active(): { room: Room; ref: DocumentRef; path: string; text: string; base: string | null; locallyEdited: boolean; settlesAt?: number } | null;
  takeRemote(room: Room, text: string, notice: string | null): void;
  applyMerged(room: Room, path: string, ref: DocumentRef, text: string, base: string): void;
  review(outcome: Extract<Outcome, { kind: "review" }>): void;
  markBehind(): void;
  stayReadOnly(): void;
}

const TAB_TURN_MS = 15_000;
export const RENAME_SETTLES_MS = 30_000;
const SETTLING_LOOK_MS = 5_000;
const OWED_LOOK_MS = 30_000;

export class LiveRemoteController {
  private abort: AbortController | null = null;
  private checking = false;
  private turn: { key: string; since: number; timer: number | null } | null = null;
  private watching: { room: Room; run: () => void } | null = null;
  private settling: number | null = null;
  private owesQuestion = false;

  constructor(
    private readonly services: EditorServices,
    private readonly host: LiveRemoteHost,
  ) {}

  cancel(): void {
    this.abort?.abort();
    this.abort = null;
    this.checking = false;
    this.owesNothing();
    this.endTurn();
  }

  private stopWatching(): void {
    if (!this.watching) return;
    const { room, run } = this.watching;
    this.watching = null;
    room.awareness.off("change", run);
    room.waitOnReview(false);
  }

  private looksAgainSoon(settlesAt: number): boolean {
    const left = settlesAt - Date.now();
    this.owesQuestion = left > 0;
    if (this.owesQuestion) this.looksAgainIn(Math.min(left, SETTLING_LOOK_MS));
    return this.owesQuestion;
  }

  private owesNothing(): void {
    if (this.settling !== null) window.clearTimeout(this.settling);
    this.settling = null;
    this.owesQuestion = false;
  }

  private looksAgainIn(ms: number): void {
    this.settling ??= window.setTimeout(() => {
      this.settling = null;
      void this.check();
    }, ms);
  }

  private endTurn(): void {
    if (this.turn?.timer != null) window.clearTimeout(this.turn.timer);
    this.turn = null;
    this.stopWatching();
  }

  private waitsOnReview(room: Room): void {
    if (this.watching?.room === room) return;
    this.endTurn();
    const { awareness } = room;
    const run = (): void => {
      if (leadingTab(awareness)?.hold === "review") return;
      this.endTurn();
      void this.check();
    };
    awareness.on("change", run);
    this.watching = { room, run };
    room.waitOnReview(true);
  }

  private leavesItToATab(room: Room, remote: RemoteBranchState): boolean {
    const tab = leadingTab(room.awareness);
    if (tab === null) return false;
    if (tab.hold === "review") {
      this.waitsOnReview(room);
      return true;
    }
    this.stopWatching();
    const key = remote.fileSha ?? "";
    if (this.turn?.key !== key) {
      this.endTurn();
      this.turn = { key, since: Date.now(), timer: null };
    }
    const left = TAB_TURN_MS - (Date.now() - this.turn.since);
    if (left <= 0) return false;
    this.turn.timer ??= window.setTimeout(() => void this.recheck(), left);
    return true;
  }

  private recheck(): Promise<void> {
    if (this.turn) this.turn.timer = null;
    return this.check();
  }

  notified(event: RemoteBranchEvent): void {
    const cur = this.host.active();
    if (!cur) return;
    if (event.path !== undefined && event.path !== cur.path && event.path !== cur.ref.path) return;
    void this.check();
  }

  private writing(room: Room, sha: string | null, write: () => void): void {
    const claim = mergeLedgerOf(room).begin(sha);
    try {
      write();
    } finally {
      claim.end();
    }
  }

  async check(): Promise<void> {
    const cur = this.host.active();
    if (this.owesQuestion) this.looksAgainIn((cur?.settlesAt ?? 0) > Date.now() ? SETTLING_LOOK_MS : OWED_LOOK_MS);
    if (!this.services.remoteBranchState || !cur || this.checking) return;
    this.checking = true;
    const abort = new AbortController();
    this.abort?.abort();
    this.abort = abort;
    try {
      const remote = await this.services.remoteBranchState(cur.path, cur.ref, abort.signal);
      const after = this.host.active();
      if (abort.signal.aborted || !after || after.room !== cur.room || after.ref !== cur.ref) return;
      if (!remote) {
        if (after.room.bridgeBehind) this.host.markBehind();
        return;
      }
      const roomText = toLf(after.room.text.toJSON());
      const effectiveRemote = after.room.bridgeBehind ? { ...remote, saverBehind: true } : remote;
      const outcome = reconcileRemoteBranch({
        editor: toLf(after.text),
        roomText,
        base: after.base,
        remote: effectiveRemote,
        locallyEdited: after.locallyEdited,
        readOnly: after.room.readOnly,
        fromLive: true,
      });
      const writesRoom = outcome.kind === "take-remote" || outcome.kind === "merged";
      if (writesRoom && this.leavesItToATab(after.room, effectiveRemote)) return;
      if (outcome.kind === "review" && remote.pushedOver !== true && this.looksAgainSoon(after.settlesAt ?? 0)) return;
      this.owesNothing();
      this.endTurn();
      if (choiceUsedUp(effectiveRemote, roomText, outcome)) this.services.forgetRemoteChoice?.(after.ref);
      if (outcome.kind === "take-remote") {
        if (effectiveRemote.rewritten || effectiveRemote.chose !== undefined) this.services.clearRemoteRewritten?.(after.ref);
        this.writing(after.room, effectiveRemote.fileSha, () => this.host.takeRemote(after.room, outcome.text, null));
        if (outcome.notifyUpdated) this.services.notify(SAID.updatedOnGithub(noteName(after.path)), after.path);
      } else if (outcome.kind === "merged") {
        if (effectiveRemote.rewritten) this.services.clearRemoteRewritten?.(after.ref);
        this.writing(after.room, effectiveRemote.fileSha, () => this.host.applyMerged(after.room, after.path, after.ref, outcome.text, outcome.base));
      } else if (outcome.kind === "review") {
        this.host.review({ kind: "review", regions: outcome.regions, fromBase: outcome.fromBase, snapshot: outcome.snapshot, base: outcome.base, other: outcome.other });
      } else if (outcome.kind === "behind") this.host.markBehind();
      else if (outcome.kind === "apart") this.host.stayReadOnly();
      else if (after.room.bridgeBehind) this.host.markBehind();
      else if (effectiveRemote.rewritten) {
        this.services.clearRemoteRewritten?.(after.ref);
        this.services.notify(SAID.updatedOnGithub(noteName(after.path)), after.path);
      }
    } catch {
      const after = this.host.active();
      if (!abort.signal.aborted && after && after.room === cur.room && after.ref === cur.ref && after.room.bridgeBehind) this.host.markBehind();
    } finally {
      if (this.abort === abort) this.abort = null;
      this.checking = false;
    }
  }
}

export interface BackgroundParkHost {
  view: EditorView;
  path(): string;
  ref(): DocumentRef | null;
  hasActiveRoom(): boolean;
  isLiveOrJoining(): boolean;
  destroyed(): boolean;
  hasVisibleSibling(): boolean;
  onReconnect(): void;
  onPark(ref: DocumentRef): void;
  onCapPark(ref: DocumentRef, wasLive: boolean): void;
}

export class BackgroundParkController {
  parked = false;
  hiddenAt = 0;
  private timer: number | null = null;

  constructor(
    private readonly services: EditorServices,
    private readonly host: BackgroundParkHost,
  ) {}

  isVisible(): boolean {
    if (!isDomVisible(shownDom(this.host.view))) return false;
    return this.services.isVisible?.(this.host.path()) !== false;
  }

  clear(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  reset(): void {
    this.clear();
    this.parked = false;
    this.hiddenAt = 0;
  }

  changed(): void {
    if (this.host.destroyed() || !this.host.ref()) return;
    if (this.isVisible()) {
      this.clear();
      this.hiddenAt = 0;
      if (this.parked) {
        this.parked = false;
        this.host.onReconnect();
      }
      return;
    }
    if (this.hiddenAt === 0) this.hiddenAt = Date.now();
    if (this.host.hasActiveRoom() && this.host.isLiveOrJoining() && this.timer === null) {
      this.timer = window.setTimeout(() => this.park(), BACKGROUND_RELEASE_MS);
    }
  }

  park(): void {
    this.release(null);
  }

  parkForCap(wasLive: boolean): void {
    this.release(wasLive);
  }

  private release(forCap: boolean | null): void {
    this.clear();
    const ref = this.host.ref();
    if (this.host.destroyed() || !ref || !this.host.hasActiveRoom() || this.isVisible()) return;
    if (this.host.hasVisibleSibling()) return;
    this.parked = true;
    if (forCap === null) this.host.onPark(ref);
    else this.host.onCapPark(ref, forCap);
  }
}

export function createLinkSink(services: EditorServices, currentPath: () => string): LocalLinkSink | undefined {
  const ownLinks = services.ownLinks;
  if (!ownLinks) return undefined;
  return {
    get path() {
      return currentPath();
    },
    added: (links) => ownLinks.added(currentPath(), links),
  };
}

export async function recordEditorBase(input: {
  services: EditorServices;
  path: string;
  room: Room;
  session: BoundSession | null;
  stillActive: () => boolean;
  endsSoon: () => boolean;
  currentText: () => string;
}): Promise<void> {
  const { services, path, room, session, stillActive, endsSoon, currentText } = input;
  try {
    const file = await services.vault.read(path);
    if (!stillActive()) return;
    if (file !== null && session) session.diskText = toLf(file);
    const text = currentText();
    if (file === null || room.name === null || toLf(file) !== text || room.state !== "ready" || !room.online || !room.acknowledged) return;
    if (endsSoon()) return;
    services.bases.write(path, { room: room.name, repo: room.ref.repo, text, eol: eolOf(file), lineage: lineageOf(room.doc) });
    services.roomAcked?.(path, text);
    if (session) session.recorded = text;
  } catch {
    void 0;
  }
}

export function canRefocusView(view: EditorView): boolean {
  const dom = view.dom;
  if (!dom.isConnected || dom.offsetParent === null) return false;
  const leaf = dom.closest(".workspace-leaf");
  return leaf === null || leaf.classList.contains("mod-active");
}

export class PhaseFocusController {
  private restoreFocus = false;
  private dispatchPending = false;
  private pendingRefocus = false;
  private claim: PressClaim | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly pressedBy: () => PressClaim | null = () => null,
  ) {}

  clearFocus(): void {
    this.restoreFocus = false;
    this.claim = null;
  }

  hasActiveClaim(): boolean {
    return this.claim?.fresh === true;
  }

  holdsClaim(element: Element | null): boolean {
    return this.claim?.holds(element) === true;
  }

  transition(input: {
    prevPhase: Phase;
    prevEditable: boolean;
    nextPhase: Phase;
    nextEditable: boolean;
    mayOnlyRead: boolean;
    commit: (phase: Phase, editable: boolean) => void;
    current: () => { phase: Phase; editable: boolean; destroyed: boolean };
    onHeldJoining?: () => void;
    isBufferFocused?: () => boolean;
    beforeRefocus?: () => boolean;
    onUnlocked?: (phase: Phase) => void;
  }): void {
    const { prevPhase, prevEditable, nextPhase, nextEditable, mayOnlyRead, commit, current, onHeldJoining, isBufferFocused, beforeRefocus, onUnlocked } = input;
    const wasHeldJoining = prevPhase === "joining" && !prevEditable && !mayOnlyRead;
    if (prevPhase !== nextPhase || prevEditable !== nextEditable) {
      const checkHold = !wasHeldJoining && nextPhase === "joining" && !nextEditable && !mayOnlyRead;
      const checkLive = wasHeldJoining && (nextPhase === "live" || nextPhase === "offline" || nextPhase === "local" || nextPhase === "off" || (nextPhase === "joining" && nextEditable));
      if (checkHold || checkLive) {
        const doc = this.view.dom.ownerDocument;
        const active = doc.activeElement;
        const inBody = active !== null && this.view.contentDOM.contains(active);
        const canFocusNow = canRefocusView(this.view);
        const focused = canFocusNow && (inBody || (this.view.hasFocus && (active === null || active === doc.body)));
        if (checkHold) this.restoreFocus = focused;
        if (checkLive && canFocusNow && (focused || (this.restoreFocus && (active === null || active === doc.body || isBufferFocused?.() === true)))) this.pendingRefocus = true;
      }
      if (nextPhase === "joining" && prevPhase !== "joining" && prevPhase !== "live") this.claim = this.pressedBy();
      if (nextPhase !== "joining" && nextPhase !== "live") this.claim = null;
      if (nextPhase !== "joining") this.restoreFocus = false;
      commit(nextPhase, nextEditable);
      if (!this.dispatchPending) {
        this.dispatchPending = true;
        void Promise.resolve().then(() => {
          this.dispatchPending = false;
          const refocus = this.pendingRefocus;
          this.pendingRefocus = false;
          const state = current();
          if (state.destroyed) return;
          if (this.view.state.field(phaseField, false) !== state.phase || this.view.state.field(joiningEditableField, false) !== state.editable) {
            this.view.dispatch({ effects: [setJoiningEditable.of(state.editable), setPhase.of(state.phase)] });
          }
          if (state.phase === "joining" && !state.editable) {
            onHeldJoining?.();
            return;
          }
          const claim = state.phase === "live" ? this.claim : null;
          if (claim !== null) this.claim = null;
          const wasInBufferField = beforeRefocus?.() === true;
          const dom = this.view.dom;
          if (claim?.spend(dom.ownerDocument) === true && dom.isConnected && dom.offsetParent !== null) this.view.focus();
          else if ((refocus || wasInBufferField) && (state.phase === "live" || state.phase === "offline" || state.phase === "local" || state.phase === "off" || (state.phase === "joining" && state.editable)) && canRefocusView(this.view)) {
            const currentDoc = this.view.dom.ownerDocument;
            const activeEl = currentDoc.activeElement;
            if (activeEl === null || activeEl === currentDoc.body || this.view.contentDOM.contains(activeEl)) this.view.focus();
          }
          onUnlocked?.(state.phase);
        });
      }
    }
  }
}

export class LocalHoldTimer {
  until = 0;
  private timer: number | null = null;

  arm(ms: number, onFire: () => void): void {
    this.clear();
    this.until = Date.now() + ms;
    this.timer = window.setTimeout(onFire, ms);
  }

  clear(): void {
    this.until = 0;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  get active(): boolean {
    return this.until > Date.now();
  }
}

export function classifyDocUpdate(
  update: ViewUpdate,
  path: string,
  hasBinding: boolean,
  ownLinks: EditorServices["ownLinks"],
): { sawLocal: boolean; sawSet: boolean; sawRoom: boolean } {
  let sawLocal = false;
  let sawSet = false;
  let sawRoom = false;
  for (const tr of update.transactions) {
    if (!tr.docChanged) continue;
    if (tr.annotation(fromRoom) !== undefined) {
      sawRoom = true;
      continue;
    }
    if (tr.isUserEvent("set")) {
      sawSet = true;
      continue;
    }
    sawLocal = true;
    if (!hasBinding && ownLinks && path !== "") {
      const added = addedAttachmentLinks(path, tr);
      if (added.length > 0) ownLinks.added(path, added);
    }
  }
  return { sawLocal, sawSet, sawRoom };
}

export function storedEditorBase(services: Pick<EditorServices, "bases"> & Partial<Pick<EditorServices, "documentFor">>, path: string): string | null {
  const stored = services.bases.read(path);
  if (stored.status !== "found") return null;
  const doc = services.documentFor?.(path);
  if (doc && !baseBelongsToRepo(stored.base, doc.repo)) return null;
  return toLf(stored.base.text);
}

export function detachLiveUi(
  path: string,
  carets: { destroy(): void } | null,
  phaseFocus: PhaseFocusController,
  services: EditorServices,
  otherReading: (() => void) | null,
  review: { withdraw(): void },
): null {
  review.withdraw();
  phaseFocus.clearFocus();
  carets?.destroy();
  if (otherReading) otherReading();
  else services.reading?.publish(path, null);
  return null;
}

export const serverSaidNo = (room: Room | null): boolean => {
  if (room === null) return false;
  if (room.failureCode != null) return room.failureCode !== "network";
  return room.problem != null || room.stopped != null;
};

export function notifyGiveUp(
  services: Pick<EditorServices, "signedIn" | "notify">,
  room: Room | null,
  path: string,
): void {
  if ((device.away && !serverSaidNo(room)) || services.signedIn?.() === false || room?.failureCode === "signed_out" || isBeingRenamed(path)) return;
  const problem = room?.problem;
  if (problem) services.notify(joinFailedWords(problem), path);
  else if (room?.state === "ready" && room.bridgeReason !== "full") services.notify(SAID.stillPaused, path);
}

export function buildNoteStatus(input: {
  phase: Exclude<Phase, "off">;
  room: Room | null;
  returning?: Room | null;
  paused: boolean;
  choosing?: boolean;
  choosingBehind?: boolean;
  documentDeleted: boolean;
  behind: boolean;
  suppressBehind?: boolean;
  patienceTimedOut: boolean;
  blockedForSize?: boolean;
  capParked?: boolean;
  shut?: boolean;
  stayOn: boolean;
}): NoteStatus {
  const { phase, room, returning, paused, choosing, choosingBehind, documentDeleted, behind, suppressBehind, patienceTimedOut, blockedForSize, capParked, stayOn } = input;
  const why = (): NonNullable<NoteStatus["why"]> => {
    if (behind || room?.bridgeBehind) return "behind";
    if (room?.readOnly) return "read-only";
    if (room?.failureCode === "signed_out") return "revoked";
    if (room?.failureCode === "github_reconnect_needed") return "github-reconnect";
    if (capParked === true || room?.bridgeReason === "full") return "full";
    if (patienceTimedOut && room?.state !== "failed" && room?.problem === null && stayOn) return "timeout";
    return "unreachable";
  };
  const asking = choosing === true || suppressBehind === true;
  const refused = documentDeleted || blockedForSize === true || serverSaidNo(room) || (phase === "offline" && room?.readOnly === true);
  const lost = phase === "local" ? returning != null && !paused : device.away && (phase === "live" || phase === "joining" || phase === "offline");
  const away = lost && !asking && !refused;
  const resolvedWhy = phase === "offline" && !away ? why() : undefined;
  const reportedPhase = phase === "offline" && suppressBehind === true && resolvedWhy === "behind" ? "local" : phase;
  const statusWhy =
    choosing === true && choosingBehind === true
      ? ("behind" as const)
      : reportedPhase === "offline" && resolvedWhy !== undefined
        ? resolvedWhy
        : reportedPhase === "locked" && documentDeleted
          ? ("deleted" as const)
          : reportedPhase === "blocked" && blockedForSize === true
            ? ("too-large" as const)
            : undefined;
  return {
    phase: reportedPhase,
    online: !away && (room?.online ?? false),
    ...(away ? { away: true as const } : {}),
    ...(!away && room?.following === true && !room.online ? { following: true as const } : {}),
    ...(input.shut === true ? { shut: true as const } : {}),
    readOnly: (away ? (room ?? returning) : room)?.readOnly ?? false,
    others: room?.others ?? 0,
    ...(room && room.alsoIn !== "" ? { alsoIn: room.alsoIn } : {}),
    ...(room && room.otherPeople.length ? { here: room.otherPeople } : {}),
    ...(paused ? { paused: true } : {}),
    ...(choosing === true ? { choosing: true } : {}),
    ...(reportedPhase === "live" && room?.updateWaits === true ? { updateWaiting: true as const } : {}),
    ...(statusWhy !== undefined ? { why: statusWhy } : {}),
    ...(!away && reportedPhase === "offline" && room?.retryAt != null ? { retryAt: room.retryAt } : {}),
    ...(!away && reportedPhase === "offline" && room?.bridgeRetryAt != null ? { bridgeRetryAt: room.bridgeRetryAt } : {}),
  };
}

export function keepConnecting(room: Room | null, now: number, again: (ms: number) => void): boolean {
  const until = room?.state === "joining" ? room.bridgeStartingUntil : null;
  if (until === null || until <= now) return false;
  again(until - now);
  return true;
}

const pendingPausedOffline = new WeakMap<EditorView, { paused: boolean; isDestroyed: () => boolean; pending: boolean }>();

export function syncPausedOffline(view: EditorView, paused: boolean, isDestroyed: () => boolean): void {
  let slot = pendingPausedOffline.get(view);
  if (!slot) {
    slot = { paused, isDestroyed, pending: false };
    pendingPausedOffline.set(view, slot);
  } else {
    slot.paused = paused;
    slot.isDestroyed = isDestroyed;
  }
  if (slot.pending || view.state.field(pausedOfflineField, false) === paused) return;
  slot.pending = true;
  void Promise.resolve().then(() => {
    slot.pending = false;
    if (!slot.isDestroyed() && view.state.field(pausedOfflineField, false) !== slot.paused) {
      view.dispatch({ effects: setPausedOffline.of(slot.paused) });
    }
  });
}
