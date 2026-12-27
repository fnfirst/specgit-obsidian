import { noteLive } from "./follow-rename";
import { Decoration, type DecorationSet, type EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { CaretLayer, type PeerCaret, redrawCarets } from "../cursors/carets";
import { onLines } from "../cursors/reading";
import { baseBelongsToRepo } from "../disk/bases";
import { Budget, codePoints, diffTokens, fineSplices, splitLines } from "../disk/diff";
import { frontmatterRegion } from "../disk/front-matter";
import { type Eol, toLf } from "../disk/line-endings";
import { both, conflictsIn, isConflict, type Region, theirsStanding } from "../disk/regions";
import { noteRegions } from "../disk/structured-merge";
import { type DocumentRef, noteName } from "../mapping";
import { wordFor } from "../status";
import type { Room } from "../room/room";
import type { RoomSteps } from "../token-source";
import { type Binding, ROOM_CHANGE } from "./binding";
import { type Join, type Outcome, tooLargeDoc } from "./join";
import { isNoteEditor } from "./kind";
import type { LeafLoadGuard } from "./leaf-load-guard";
import { syncLink } from "./link-lost";
import { type BackgroundParkController, type BoundSession, buildNoteStatus, canRefocusView, keepConnecting, LocalHoldTimer, notifyGiveUp, type PhaseFocusController, serverSaidNo, syncPausedOffline } from "./note-editor-helpers";
import { JoiningBuffer } from "./joining-buffer";
import type { NoteEditor } from "./note-editor";
import { JOIN_PATIENCE_MS, SAID } from "./note-words";
import { type Phase, setDeleted, setReader } from "./phase";
import type { NoteRegistry } from "./registry";
import { RenameBases } from "./rename-hold";
import type { EditorServices } from "./services";
import type { RoomUndo } from "./undo";

export const later = (run: () => void): void => void Promise.resolve().then(run);

export type SelectionRange = { anchor: number; head: number };

function lineStartsOf(lines: readonly string[]): number[] {
  const out = [0];
  for (const line of lines) out.push(out.at(-1)! + line.length);
  return out;
}

function mapHunkOffset(
  before: string,
  edits: readonly { from: number; to: number; insert: string }[],
  afterLength: number,
  pos: number,
  assoc: -1 | 0 | 1,
): number {
  const atLineEnd = pos === before.length || before[pos] === "\n";
  const atLineStart = pos === 0 || before[pos - 1] === "\n";
  const lineStart = pos === 0 ? 0 : before.lastIndexOf("\n", pos - 1) + 1;
  const linePrefix = before.slice(lineStart, pos);
  let delta = 0;
  for (const s of edits) {
    const atPoint = s.from === pos && s.to === pos;
    const lastNl = atPoint ? s.insert.lastIndexOf("\n") : -1;
    const prefixSlid = lastNl > 0 && linePrefix.length > 0 && s.insert.slice(lastNl + 1) === linePrefix;
    const shiftAtPoint =
      atPoint &&
      (assoc === 1 ||
        (assoc === 0 &&
          (pos === 0 || (lastNl >= 0 && (!atLineEnd || prefixSlid || (atLineStart && s.insert.endsWith("\n")))))));
    if (s.to < pos || (s.to === pos && s.from < pos) || shiftAtPoint) {
      delta += s.insert.length - (s.to - s.from);
    } else if (s.from < pos) {
      return Math.max(0, Math.min(afterLength, s.from + delta + s.insert.length));
    } else break;
  }
  return Math.max(0, Math.min(afterLength, pos + delta));
}

const CJK_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const CJK_WORD_SRC = `[${CJK_CLASS}]|(?:(?![${CJK_CLASS}])[\\p{L}\\p{N}])+`;
const LINE_EDIT_RE = new RegExp(`${CJK_WORD_SRC}|\\s+|.`, "gu");
const SCORE_TOK_RE = new RegExp(`${CJK_WORD_SRC}|[^\\s\\p{L}\\p{N}]`, "gu");

function lineEdits(a: string, b: string, budget: Budget): { from: number; to: number; insert: string }[] {
  const [ap, bp] = [codePoints(a), codePoints(b)];
  let pre = 0;
  while (pre < ap.length && pre < bp.length && ap[pre] === bp[pre]) pre += 1;
  let aEnd = ap.length;
  let bEnd = bp.length;
  while (aEnd > pre && bEnd > pre && ap[aEnd - 1] === bp[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }
  if (pre === aEnd && pre === bEnd) return [];
  const [ao, bo] = [lineStartsOf(ap), lineStartsOf(bp)];
  const [aMid, bMid] = [ap.slice(pre, aEnd), bp.slice(pre, bEnd)];
  if (aMid.length + bMid.length <= 1_400) {
    return diffTokens(aMid, bMid, budget).map((h) => ({
      from: ao[pre + h.aFrom]!,
      to: ao[pre + h.aTo]!,
      insert: b.slice(bo[pre + h.bFrom], bo[pre + h.bTo]),
    }));
  }
  const aMidStr = a.slice(ao[pre], ao[aEnd]);
  const bMidStr = b.slice(bo[pre], bo[bEnd]);
  const aToks = aMidStr.match(LINE_EDIT_RE) ?? [];
  const bToks = bMidStr.match(LINE_EDIT_RE) ?? [];
  const [ato, bto] = [lineStartsOf(aToks), lineStartsOf(bToks)];
  const baseA = ao[pre]!;
  return diffTokens(aToks, bToks, budget).map((h) => ({
    from: baseA + ato[h.aFrom]!,
    to: baseA + ato[h.aTo]!,
    insert: bMidStr.slice(bto[h.bFrom], bto[h.bTo]),
  }));
}

function scoreLineMatch(aLine: string, bLine: string, budget: Budget): { score: number; recall: number } {
  const aCore = aLine.replace(/\n$/, "");
  const bCore = bLine.replace(/\n$/, "");
  if (aCore === "" || bCore === "") return { score: 0, recall: 0 };
  const aToks = aCore.match(SCORE_TOK_RE) ?? [];
  const bToks = bCore.match(SCORE_TOK_RE) ?? [];
  const aChars = aToks.reduce((n, t) => n + t.length, 0);
  const bChars = bToks.reduce((n, t) => n + t.length, 0);
  if (aChars === 0 || bChars === 0) return { score: 0, recall: 0 };
  const isWord = (t: string): boolean => /[\p{L}\p{N}]/u.test(t);
  let delChars = 0;
  let delWordChars = 0;
  let aWordChars = 0;
  for (const t of aToks) if (isWord(t)) aWordChars += t.length;
  for (const h of diffTokens(aToks, bToks, budget)) {
    for (let i = h.aFrom; i < h.aTo; i += 1) {
      const t = aToks[i]!;
      delChars += t.length;
      if (isWord(t)) delWordChars += t.length;
    }
  }
  const matched = aChars - delChars;
  const matchedWord = aWordChars - delWordChars;
  let score = matched >= 2 ? (2 * matched) / (aChars + bChars) : 0;
  let coverage = Math.max(matched / aChars, matched / bChars);
  const contained = coverage >= 0.7 && matched >= 3 && matchedWord >= 2;
  if (score < 0.35 && !contained && aCore.length + bCore.length <= 200) {
    const [ap, bp] = [codePoints(aCore), codePoints(bCore)];
    let cpDel = 0;
    for (const h of diffTokens(ap, bp, budget)) cpDel += h.aTo - h.aFrom;
    const cpMatched = ap.length - cpDel;
    const cpDice = cpMatched >= 2 ? (2 * cpMatched) / (ap.length + bp.length) : 0;
    if (cpDice >= 0.45 && cpDice > score) {
      score = cpDice;
      coverage = Math.max(cpMatched / ap.length, cpMatched / bp.length);
    }
  }
  const ok = score >= 0.35 || (coverage >= 0.7 && matched >= 3 && matchedWord >= 2);
  return ok ? { score, recall: coverage } : { score: 0, recall: 0 };
}

function matchLineInHunk(aLine: string, ai: number, bHunk: readonly string[], budget: Budget): number {
  let [bestJ, bestScore, bestRecall] = [-1, 0, 0];
  for (let j = 0; j < bHunk.length; j += 1) {
    const { score, recall } = scoreLineMatch(aLine, bHunk[j]!, budget);
    if (score === 0) continue;
    const better =
      score > bestScore + 1e-6 ||
      (Math.abs(score - bestScore) <= 1e-6 && (recall > bestRecall + 1e-6 || (Math.abs(recall - bestRecall) <= 1e-6 && Math.abs(j - ai) < Math.abs(bestJ - ai))));
    if (better) [bestJ, bestScore, bestRecall] = [j, score, recall];
  }
  return bestJ;
}

function hasFrontmatterConflict(regions: readonly Region[]): boolean {
  const fmMine = frontmatterRegion(regions.map((r) => (isConflict(r) ? r.mine : r.text)).join("")).length;
  const fmTheirs = frontmatterRegion(theirsStanding(regions)).length;
  let [oMine, oTheirs] = [0, 0];
  for (const r of regions) {
    if (isConflict(r)) {
      if (r.property !== undefined || oMine < fmMine || oTheirs < fmTheirs) return true;
      oMine += r.mine.length;
      oTheirs += r.theirs.length;
    } else {
      oMine += r.text.length;
      oTheirs += r.text.length;
    }
  }
  return false;
}

function mapPosition(before: string, after: string, pos: number, assoc: -1 | 0 | 1 = 0): number {
  if (before === after) return Math.max(0, Math.min(after.length, pos));
  const [aLines, bLines] = [splitLines(before), splitLines(after)];
  const [aStarts, bStarts] = [lineStartsOf(aLines), lineStartsOf(bLines)];
  const hunks = diffTokens(aLines, bLines, new Budget(250));
  for (const hunk of hunks) {
    const aFrom = aStarts[hunk.aFrom]!;
    const aTo = aStarts[hunk.aTo]!;
    const bFrom = bStarts[hunk.bFrom]!;
    const bTo = bStarts[hunk.bTo]!;
    if (pos < aFrom) return Math.max(0, Math.min(after.length, pos + (bFrom - aFrom)));
    if (aFrom === aTo && pos === aFrom) return Math.max(0, Math.min(after.length, assoc === -1 ? bFrom : bTo));
    if (pos < aTo || (pos === aTo && (aTo === before.length || assoc === -1))) {
      const aHunk = aLines.slice(hunk.aFrom, hunk.aTo);
      const bHunk = bLines.slice(hunk.bFrom, hunk.bTo);
      if (bHunk.length === 0) return Math.max(0, Math.min(after.length, bFrom));
      const budget = new Budget(250);
      if (aHunk.length === 1 && bHunk.length === 1) {
        const [aLine, bLine] = [aHunk[0]!, bHunk[0]!];
        return bFrom + mapHunkOffset(aLine, lineEdits(aLine, bLine, budget), bLine.length, pos - aFrom, assoc);
      }
      let ai = aHunk.length - 1;
      for (let i = 0; i < aHunk.length; i += 1) {
        if (pos < aStarts[hunk.aFrom + i + 1]!) {
          ai = i;
          break;
        }
      }
      const aLine = aHunk[ai]!;
      const lineOff = pos - aStarts[hunk.aFrom + ai]!;
      const bj = matchLineInHunk(aLine, ai, bHunk, budget);
      if (bj >= 0) {
        const bLine = bHunk[bj]!;
        return bStarts[hunk.bFrom + bj]! + mapHunkOffset(aLine, lineEdits(aLine, bLine, budget), bLine.length, lineOff, assoc);
      }
      for (let k = ai - 1; k >= 0; k -= 1) {
        const prevBj = matchLineInHunk(aHunk[k]!, k, bHunk, budget);
        if (prevBj >= 0) return Math.max(0, Math.min(after.length, bStarts[hunk.bFrom + prevBj + 1]!));
      }
      return Math.max(0, Math.min(after.length, bFrom));
    }
  }
  return Math.max(0, Math.min(after.length, pos + (after.length - before.length)));
}

function mapAnchor(before: string, after: string, anchor: number): number {
  return mapPosition(before, after, anchor, 0);
}

function mapSelection(before: string, after: string, sel: SelectionRange): SelectionRange {
  if (sel.anchor === sel.head) {
    const p = mapPosition(before, after, sel.head, 0);
    return { anchor: p, head: p };
  }
  const rev = sel.anchor > sel.head;
  const from = mapPosition(before, after, rev ? sel.head : sel.anchor, 1);
  const to = Math.max(from, mapPosition(before, after, rev ? sel.anchor : sel.head, -1));
  return rev ? { anchor: to, head: from } : { anchor: from, head: to };
}

export abstract class NoteEditorBase {
  protected path = "";
  protected file: object | null = null;
  protected filePath = "";
  protected ref: DocumentRef | null = null;
  protected room: Room | null = null;
  protected takenText: string | null = null;
  protected refusedTold = false;
  protected binding: Binding | null = null;
  protected carets: CaretLayer | null = null;
  protected textVersion = 0;
  protected locallyEdited = false;
  protected preLoadDoc: string | null = null;
  protected phase: Phase = "off";
  protected joiningEditable = false;
  protected stops: Array<() => void> = [];
  protected watching: Array<() => void> = [];
  protected patience: number | null = null;
  protected join!: Join;
  protected reading = false;
  protected rebinds = 0;
  protected mayOnlyRead = false;
  protected announce = false;
  protected answered: { key: string; steps: RoomSteps | null } | null = null;
  protected destroyed = false;
  protected documentDeleted = false;
  protected attached = false;
  protected waitLayout: (() => void) | null = null;
  protected session: BoundSession | null = null;
  protected shownNote = true;
  protected baseOpened = false;
  protected readonly localHold = new LocalHoldTimer();
  protected localFallback = false;
  protected toldComingBack = false;
  protected reconnectingFromFallback = false;
  protected pausedFromLive = false;
  protected patienceTimedOut = false;
  protected behind = false;
  protected behindFromSave = false;
  protected resolvingRemote = false;
  protected choosing: "none" | "live" | "github" = "none";
  protected lastReportedPaused = false;
  protected lastReportedConflictChoice = false;
  protected settlesAt = 0;
  protected phaseFocus!: PhaseFocusController;
  protected background!: BackgroundParkController;
  protected leafLoad!: LeafLoadGuard;
  protected readonly joiningBuffer: JoiningBuffer;
  protected readonly renames = new RenameBases();

  get notePath(): string { return this.path; }

  get hasRoom(): boolean { return this.room !== null; }

  get hiddenSince(): number { return this.background.hiddenAt; }

  get decorations(): DecorationSet { return this.carets?.decorations ?? Decoration.none; }

  peers(): readonly PeerCaret[] { return this.carets?.peers ?? []; }

  history(): RoomUndo | null { return this.binding && this.room ? this.room.undo : null; }

  tellReading(): void {
    const { reading } = this.services;
    if (!reading || !this.carets) return;
    reading.publish(this.path, onLines(this.view.state.doc, this.carets.peers), this.textVersion);
  }

  protected showsItsNote(): boolean {
    if (this.leafLoad?.active) return false;
    const info = this.view.state.field(editorInfoField, false);
    if (info === undefined) return true;
    return info.file === this.file;
  }

  isEditorVisible(): boolean {
    return this.background.isVisible();
  }

  parkForBackground(): void {
    this.background.park();
  }

  parkForCap(): void {
    this.background.parkForCap(this.phase === "live");
  }

  protected fencedFor(ref: DocumentRef): boolean {
    if (this.services.isPickerFenced?.() === true) return true;
    return this.services.isSwitchFenced?.() === true && !this.services.connections.hasExplicitConnect?.(ref);
  }

  protected openGitBase(ref: DocumentRef): void {
    if (this.baseOpened || this.services.isLocalOnlyNew?.(this.path) === true) return;
    this.baseOpened = true;
    this.services.gitBases.opened(this.path, ref);
  }

  protected tellOtherPanes(): void {
    const note = this.view.state.field(editorInfoField, false) as { data?: string | null; onInternalDataChange?(): void } | undefined;
    if (note?.data !== null) note?.onInternalDataChange?.();
  }

  protected whenAttached(run: () => void, frames = 0): void {
    const tryAttach = (): boolean => {
      if (this.destroyed || this.attached || !this.view.dom.isConnected) return false;
      this.attached = true;
      this.waitLayout?.();
      this.waitLayout = null;
      if (isNoteEditor(this.view.dom)) run();
      return true;
    };
    if (this.destroyed || this.attached || tryAttach()) return;
    if (frames < 30) window.requestAnimationFrame(() => this.whenAttached(run, frames + 1));
    else if (this.waitLayout === null && this.services.onLayout) this.waitLayout = this.services.onLayout(() => void tryAttach());
  }

  protected deferredRemote: {
    text: string;
    notice: string | null;
    base: string | null;
    ancestor: string | null;
    viewAtDefer: string;
    roomAtDefer: string;
    fromRemote: boolean;
    fromBridgeBehind: boolean;
  } | null = null;

  protected resetRuntime(keepDeferred = false): void {
    this.clearLocalHold();
    this.localFallback = this.reconnectingFromFallback = this.pausedFromLive = this.patienceTimedOut = this.behind = this.behindFromSave = this.resolvingRemote = false;
    if (!keepDeferred) this.deferredRemote = null;
    this.choosing = "none";
  }

  protected clearReadOnly(): void {
    if (!this.mayOnlyRead) return;
    this.mayOnlyRead = false;
    later(() => !this.destroyed && this.view.dispatch({ effects: setReader.of(false) }));
  }

  protected startCarets(room: Room): void {
    this.carets?.destroy();
    this.carets = new CaretLayer(this.view, room.doc, room.awareness, room.tree, () => this.view.dispatch({ effects: redrawCarets.of(null) }));
    this.carets.listen(() => this.tellReading());
    this.tellReading();
  }

  protected textPutBack(why: "riff" | "schema"): void {
    if (this.refusedTold || !this.binding) return;
    this.refusedTold = true;
    this.services.notify(SAID.refused(noteName(this.path), why), this.path);
  }

  protected keepToAccess(room: Room): void {
    const reader = room.readOnly;
    if (reader === this.mayOnlyRead) return;
    this.mayOnlyRead = reader;
    if (reader) {
      const hadWait = this.deferredRemote !== null || this.joiningBuffer.isComposing;
      this.joiningBuffer.discard();
      this.deferredRemote = null;
      const anyChoosing = this.registry.editorsOf(this.path).some((e) => e.choosing !== "none");
      if (hadWait && this.phase === "joining" && this.patience === null && !anyChoosing) this.waitForRoom();
    }
    later(() => { if (!this.destroyed) this.view.dispatch({ effects: setReader.of(reader) }); });
    if (reader && this.leads()) this.services.notify(SAID.readOnly);
  }

  protected markDeleted(): void {
    if (this.documentDeleted) return;
    this.documentDeleted = true;
    later(() => { if (!this.destroyed) this.view.dispatch({ effects: setDeleted.of(true) }); });
  }

  protected clearLocalHold(): void {
    this.localHold.clear();
  }

  protected waitForRoom(): void {
    this.clearPatience();
    this.patienceTimedOut = false;
    this.patience = window.setTimeout(() => this.giveUp(true), JOIN_PATIENCE_MS);
  }

  protected clearPatience(): void {
    if (this.patience !== null) window.clearTimeout(this.patience);
    this.patience = null;
  }

  protected giveUp(timedOut = false): void {
    if (this.phase !== "joining") return;
    if (timedOut && keepConnecting(this.room, Date.now(), (ms) => (this.patience = window.setTimeout(() => this.giveUp(true), ms)))) return;
    if (timedOut && this.room?.state === "joining" && this.room.bridgeReason === null) this.room.nudgeBridge(false);
    this.deferredRemote = null;
    this.patienceTimedOut = timedOut;
    this.join.letOut(this.view.state.doc.toString());
    this.moveTo("offline");
    if (this.leads()) notifyGiveUp(this.services, this.room, this.path);
  }

  protected block(why: string): void {
    this.holdAll("blocked");
    this.services.notify(why);
  }

  protected unbind(): void { this.binding?.stop(); this.binding = null; }

  protected holdAll(phase: "blocked" | "locked"): void {
    for (const editor of this.registry.editorsOf(this.path)) {
      editor.clearLocalHold();
      editor.localFallback = false;
    }
    this.setAll(phase);
    for (const editor of this.registry.editorsOf(this.path)) editor.unbind();
  }

  protected lock(why: string): void {
    this.holdAll("locked");
    this.services.notify(why);
  }

  protected syncFilePath(): void {
    const current = this.view.state.field(editorInfoField, false)?.file;
    if (current && current === this.file) this.filePath = current.path;
  }

  protected get comingBack(): boolean { return this.phase === "local" && this.localFallback && this.localHold.active && !serverSaidNo(this.room); }

  protected get left(): boolean { return this.phase === "blocked" || this.phase === "locked"; }

  protected leads(): boolean {
    const lead: NoteEditorBase | undefined = this.registry.editorsOf(this.path)[0];
    return lead === this;
  }

  protected setAll(phase: Phase): void { for (const editor of this.registry.editorsOf(this.path)) editor.moveTo(phase); }

  protected isPausedOffline(): boolean { return this.phase === "local" && !this.background.parked && this.ref !== null && this.services.stayOn?.() === true && this.services.connections.isDisconnected(this.ref) && !this.services.connections.isAsked(this.ref); }

  protected moveTo(phase: Phase, joiningEditable = false): void {
    const editable = phase === "joining" && joiningEditable;
    if (phase !== "joining") this.clearPatience();
    if (phase === "live" && this.file && this.ref) noteLive(this.file, this.ref);
    const holdsJoining = phase === "joining" && !editable && !this.mayOnlyRead && this.choosing === "none" && !this.documentDeleted;
    const doc = this.view.dom.ownerDocument;
    const active = doc.activeElement;
    const focused = holdsJoining && canRefocusView(this.view) && ((active !== null && this.view.contentDOM.contains(active)) || (this.view.hasFocus && (active === null || active === doc.body)));
    if (phase === "blocked" || phase === "locked") this.joiningBuffer.stopCapture();
    this.phaseFocus.transition({
      prevPhase: this.phase,
      prevEditable: this.joiningEditable,
      nextPhase: phase,
      nextEditable: editable,
      mayOnlyRead: this.mayOnlyRead,
      commit: (next, nextEditable) => ((this.phase = next), (this.joiningEditable = nextEditable)),
      current: () => ({ phase: this.phase, editable: this.joiningEditable, destroyed: this.destroyed }),
      onHeldJoining: () => {
        if (!this.destroyed && this.phase === "joining" && !this.joiningEditable && !this.mayOnlyRead && this.choosing === "none" && !this.documentDeleted) {
          this.joiningBuffer.ensureField();
        }
      },
      isBufferFocused: () => this.joiningBuffer.isFieldFocused(),
      beforeRefocus: () => this.joiningBuffer.releaseFieldForRefocus(),
      onUnlocked: (settled) => {
        if (this.destroyed) return;
        if (this.mayOnlyRead && settled === "live") {
          this.joiningBuffer.discard();
        } else if (!this.mayOnlyRead && !this.documentDeleted && (settled === "live" || settled === "offline" || settled === "local" || settled === "off" || (settled === "joining" && this.joiningEditable))) {
          this.joiningBuffer.flushToView(false);
        }
      },
    });
    if (holdsJoining) this.joiningBuffer.start(focused);
    this.report();
  }

  protected report(): void {
    if (this.phase === "off") return syncPausedOffline(this.view, false, () => this.destroyed);
    const paused = this.isPausedOffline();
    const conflictChoice = this.services.hasConflictChoice?.(this.path) === true;
    this.lastReportedPaused = paused; this.lastReportedConflictChoice = conflictChoice;
    syncPausedOffline(this.view, paused, () => this.destroyed);
    const status = buildNoteStatus({ phase: this.phase, room: this.localFallback ? null : this.room, returning: this.registry.editorsOf(this.path).find((editor) => editor.comingBack)?.room ?? null, paused, choosing: this.choosing !== "none" || (this.phase === "local" && this.ref !== null && this.services.connections.isAsked(this.ref)), choosingBehind: this.choosing === "github", documentDeleted: this.documentDeleted, behind: this.behind, suppressBehind: conflictChoice, patienceTimedOut: this.patienceTimedOut, blockedForSize: this.phase === "blocked" && tooLargeDoc(this.view.state.doc), capParked: this.background.parked && this.phase === "offline", shut: this.phase === "joining" && !this.joiningEditable, stayOn: this.services.stayOn?.() === true });
    const word = wordFor(status);
    syncLink(this.view, word === "Reconnecting…" ? "lost" : status.following === true && word === "Connecting…" ? "following" : null, () => this.destroyed);
    this.services.report(this.path, status);
    if (this.toldComingBack === this.comingBack) return;
    this.toldComingBack = this.comingBack;
    const panes: readonly NoteEditorBase[] = this.registry.editorsOf(this.path);
    for (const pane of panes) if (pane !== this && pane.phase === "local") pane.report();
  }

  abstract tryTyping(): void;

  protected flushBufferedForReview(): boolean {
    if (!this.joiningBuffer.hasPending || !this.joiningBuffer.flushToView(true, true)) return false;
    this.locallyEdited = true;
    if (this.path !== "") this.services.roomWrote?.(this.path, null);
    return true;
  }

  protected flushBufferedKeepingCapture(): boolean {
    if (!this.joiningBuffer.hasPending || !this.joiningBuffer.flushKeepingCapture()) return false;
    this.locallyEdited = true;
    if (this.path !== "") this.services.roomWrote?.(this.path, null);
    return true;
  }

  protected reconcileBufferedForBind(
    room: Room,
    outcome: Extract<Outcome, { kind: "bind" }>,
    retryBind: () => void,
  ):
    | { kind: "wait" }
    | { kind: "review"; outcome: Extract<Outcome, { kind: "review" }> }
    | { kind: "bind"; text: string; mergedBuffer: boolean; selection?: SelectionRange } {
    if (room.readOnly || this.mayOnlyRead) {
      this.joiningBuffer.discard();
      return { kind: "bind", text: outcome.text, mergedBuffer: false };
    }
    const before = toLf(this.view.state.doc.toString());
    const target = toLf(outcome.text);
    if (this.joiningBuffer.isComposing) {
      if (before !== target) {
        const probe = this.joiningBuffer.planComposingProbe();
        if (probe !== null && conflictsIn(noteRegions(before, toLf(probe.localAfter), target, new Budget(400))) > 0) {
          this.clearPatience();
          this.joiningBuffer.deferUntilComposed(retryBind);
          return { kind: "wait" };
        }
        const sel = this.view.state.selection.main;
        return { kind: "bind", text: outcome.text, mergedBuffer: false, selection: mapSelection(before, target, { anchor: sel.anchor, head: sel.head }) };
      }
      return { kind: "bind", text: outcome.text, mergedBuffer: false };
    }
    if (!this.joiningBuffer.hasPending) {
      return { kind: "bind", text: outcome.text, mergedBuffer: false };
    }
    const planned = this.joiningBuffer.planOnCurrentView();
    if (planned === null) {
      this.joiningBuffer.clearOps();
      return { kind: "bind", text: outcome.text, mergedBuffer: false };
    }
    if (before === target) {
      if (outcome.remoteSynced) {
        this.joiningBuffer.clearOps();
        return { kind: "bind", text: planned.localAfter, mergedBuffer: true, selection: { anchor: planned.anchor, head: planned.anchor } };
      }
      return { kind: "bind", text: outcome.text, mergedBuffer: false };
    }
    const localAfter = toLf(planned.localAfter);
    const regions = noteRegions(before, localAfter, target, new Budget(400));
    if (conflictsIn(regions) > 0) {
      this.flushBufferedForReview();
      const isGithub = outcome.remoteSynced === true || outcome.fromGithub === true;
      const theirs = isGithub ? target : toLf(room.text.toJSON());
      return {
        kind: "review",
        outcome: {
          kind: "review",
          regions,
          fromBase: true,
          snapshot: { mine: localAfter, theirs },
          base: outcome.base ?? before,
          ...(isGithub ? { other: "github" as const } : {}),
        },
      };
    }
    const merged = theirsStanding(regions);
    const anchor = mapAnchor(localAfter, merged, planned.anchor);
    this.joiningBuffer.clearOps();
    return { kind: "bind", text: merged, mergedBuffer: true, selection: { anchor, head: anchor } };
  }

  protected composingSelectionFor(
    text: string,
    selection?: SelectionRange,
    beforeRaw?: string,
  ): SelectionRange | undefined {
    if (selection !== undefined) return selection;
    if (!this.joiningBuffer.isComposing) return undefined;
    const sel = this.view.state.selection.main;
    return mapSelection(toLf(beforeRaw ?? this.view.state.doc.toString()), toLf(text), { anchor: sel.anchor, head: sel.head });
  }

  protected applySelection(selection?: SelectionRange): void {
    if (selection === undefined || this.destroyed) return;
    const len = this.view.state.doc.length;
    this.view.dispatch({ selection: { anchor: Math.max(0, Math.min(selection.anchor, len)), head: Math.max(0, Math.min(selection.head, len)) }, annotations: ROOM_CHANGE });
  }

  protected writeResolvedView(text: string, selection?: SelectionRange): string {
    const cur = this.view.state.doc.toString();
    if (cur !== text) {
      const edits = fineSplices(cur, text, new Budget(250));
      const nextSel = this.composingSelectionFor(text, selection, cur);
      if (edits.length > 0) {
        const clamped = nextSel === undefined ? undefined : {
          anchor: Math.max(0, Math.min(nextSel.anchor, text.length)),
          head: Math.max(0, Math.min(nextSel.head, text.length)),
        };
        this.view.dispatch({ changes: edits, ...(clamped === undefined ? {} : { selection: clamped }), annotations: ROOM_CHANGE });
      }
    }
    return this.syncResolvedDoc();
  }

  protected syncResolvedDoc(): string {
    const actual = toLf(this.view.state.doc.toString());
    if (this.path !== "") void Promise.resolve(this.services.writeResolved?.(this.path, actual)).catch(() => undefined);
    return actual;
  }

  protected deferRemoteIfComposingConflict(
    room: Room,
    text: string,
    notice: string | null,
    base: string | null,
    fromRemote: boolean,
    onComposed: () => void,
  ): boolean {
    if (!this.joiningBuffer.isComposing || room.readOnly || this.mayOnlyRead) return false;
    const before = toLf(this.view.state.doc.toString());
    const target = toLf(text);
    if (before === target) return false;
    const probe = this.joiningBuffer.planComposingProbe();
    if (probe === null || conflictsIn(noteRegions(before, toLf(probe.localAfter), target, new Budget(400))) === 0) return false;
    this.deferredRemote = {
      text,
      notice,
      base,
      ancestor: fromRemote ? before : base,
      viewAtDefer: before,
      roomAtDefer: toLf(room.text.toJSON()),
      fromRemote,
      fromBridgeBehind: room.bridgeBehind,
    };
    this.clearPatience();
    this.joiningBuffer.deferUntilComposed(onComposed);
    return true;
  }

  protected syncViewForReview(text: string, markLocal: boolean): void {
    this.joiningBuffer.clearOps();
    const cur = this.view.state.doc.toString();
    if (toLf(cur) !== text) {
      const edits = fineSplices(cur, text, new Budget(250));
      if (edits.length > 0) this.view.dispatch({ changes: edits, annotations: ROOM_CHANGE });
    }
    if (markLocal) {
      this.locallyEdited = true;
      if (this.path !== "") this.services.roomWrote?.(this.path, null);
    }
  }

  protected resolveDeferredRemote(room: Room):
    | null
    | { kind: "bind" }
    | { kind: "review"; outcome: Extract<Outcome, { kind: "review" }> }
    | { kind: "apply"; text: string; notice: string | null; base: string | null; fromRemote: boolean; mergedBuffer: boolean; selection?: SelectionRange } {
    const pending = this.deferredRemote;
    if (pending === null) return null;
    this.deferredRemote = null;
    if (room.readOnly || this.mayOnlyRead) {
      this.joiningBuffer.discard();
      return { kind: "bind" };
    }
    const before = toLf(this.view.state.doc.toString());
    const planned = this.joiningBuffer.hasPending ? this.joiningBuffer.planOnCurrentView() : null;
    if (pending.fromBridgeBehind && room.bindable && !room.bridgeBehind) {
      if (pending.ancestor === null) return { kind: "bind" };
      const liveTarget = toLf(room.text.toJSON());
      const localAfter = planned === null ? before : toLf(planned.localAfter);
      const regions = noteRegions(toLf(pending.ancestor), localAfter, liveTarget, new Budget(400));
      if (conflictsIn(regions) > 0) {
        this.flushBufferedForReview();
        return {
          kind: "review",
          outcome: { kind: "review", regions, fromBase: true, snapshot: { mine: localAfter, theirs: liveTarget }, base: pending.ancestor, other: "github" },
        };
      }
      const merged = theirsStanding(regions);
      const selection = planned === null ? undefined : { anchor: mapAnchor(localAfter, merged, planned.anchor), head: mapAnchor(localAfter, merged, planned.anchor) };
      this.joiningBuffer.clearOps();
      return { kind: "apply", text: merged, notice: pending.notice, base: pending.base, fromRemote: merged === liveTarget, mergedBuffer: planned !== null, selection };
    }
    const rawTarget = toLf(pending.text);
    const localAfter = planned === null ? before : toLf(planned.localAfter);
    const localBase = pending.fromBridgeBehind ? pending.viewAtDefer : pending.roomAtDefer;
    const hasLocal = planned !== null || before !== localBase;
    let target = rawTarget;
    let fromRemote = pending.fromRemote;
    if (!pending.fromBridgeBehind && room.bindable && !room.bridgeBehind) {
      const liveRoom = toLf(room.text.toJSON());
      if (liveRoom !== pending.roomAtDefer) {
        const liveVsRemote = noteRegions(pending.roomAtDefer, liveRoom, rawTarget, new Budget(400));
        if (conflictsIn(liveVsRemote) === 0) {
          target = theirsStanding(liveVsRemote);
          if (target !== rawTarget) fromRemote = false;
        } else if (!hasLocal) {
          this.syncViewForReview(liveRoom, false);
          return {
            kind: "review",
            outcome: { kind: "review", regions: liveVsRemote, fromBase: true, snapshot: { mine: liveRoom, theirs: rawTarget }, base: pending.base ?? pending.roomAtDefer, other: "github" },
          };
        } else {
          const mineLive = noteRegions(localBase, localAfter, liveRoom, new Budget(400));
          if (hasFrontmatterConflict(mineLive)) {
            this.deferredRemote = pending;
            this.join.cutOff(localBase, false);
            this.syncViewForReview(localAfter, true);
            return {
              kind: "review",
              outcome: { kind: "review", regions: mineLive, fromBase: true, snapshot: { mine: localAfter, theirs: liveRoom }, base: localBase },
            };
          }
          const mineCombined =
            conflictsIn(mineLive) === 0
              ? theirsStanding(mineLive)
              : mineLive.map((r) => (isConflict(r) ? both(r) : r.text)).join("");
          const combinedRegions = noteRegions(pending.roomAtDefer, mineCombined, rawTarget, new Budget(400));
          if (conflictsIn(combinedRegions) > 0) {
            this.syncViewForReview(mineCombined, true);
            return {
              kind: "review",
              outcome: { kind: "review", regions: combinedRegions, fromBase: true, snapshot: { mine: mineCombined, theirs: rawTarget }, base: pending.base ?? pending.roomAtDefer, other: "github" },
            };
          }
          const merged = theirsStanding(combinedRegions);
          const selection = planned === null ? undefined : { anchor: mapAnchor(localAfter, merged, planned.anchor), head: mapAnchor(localAfter, merged, planned.anchor) };
          this.joiningBuffer.clearOps();
          return { kind: "apply", text: merged, notice: pending.notice, base: pending.base, fromRemote: false, mergedBuffer: planned !== null, selection };
        }
      }
    }
    if (!hasLocal) {
      this.joiningBuffer.clearOps();
      return { kind: "apply", text: target === rawTarget ? pending.text : target, notice: pending.notice, base: pending.base, fromRemote, mergedBuffer: false };
    }
    const regions = noteRegions(localBase, localAfter, target, new Budget(400));
    if (conflictsIn(regions) > 0) {
      if (planned !== null) this.flushBufferedForReview();
      else this.syncViewForReview(localAfter, true);
      return {
        kind: "review",
        outcome: { kind: "review", regions, fromBase: true, snapshot: { mine: localAfter, theirs: target }, base: pending.base ?? localBase, other: "github" },
      };
    }
    const merged = theirsStanding(regions);
    const selection = planned === null ? undefined : { anchor: mapAnchor(localAfter, merged, planned.anchor), head: mapAnchor(localAfter, merged, planned.anchor) };
    this.joiningBuffer.clearOps();
    return { kind: "apply", text: merged, notice: pending.notice, base: pending.base, fromRemote: fromRemote && merged === target, mergedBuffer: planned !== null, selection };
  }

  protected resolveDeferredAfterLiveChoice(
    room: Room,
    chosenText: string,
  ):
    | null
    | { kind: "bind" }
    | { kind: "review"; outcome: Extract<Outcome, { kind: "review" }> }
    | { kind: "apply"; text: string; notice: string | null; base: string | null; fromRemote: boolean; selection?: SelectionRange } {
    const pending = this.deferredRemote;
    if (pending === null) return null;
    this.deferredRemote = null;
    if (room.readOnly || this.mayOnlyRead) {
      this.joiningBuffer.discard();
      return { kind: "bind" };
    }
    const chosen = toLf(chosenText);
    const rawTarget = toLf(pending.text);
    const regions = noteRegions(pending.roomAtDefer, chosen, rawTarget, new Budget(400));
    if (conflictsIn(regions) > 0) {
      this.syncViewForReview(chosen, true);
      return {
        kind: "review",
        outcome: { kind: "review", regions, fromBase: true, snapshot: { mine: chosen, theirs: rawTarget }, base: pending.base ?? pending.roomAtDefer, other: "github" },
      };
    }
    const merged = theirsStanding(regions);
    return { kind: "apply", text: merged, notice: pending.notice, base: pending.base, fromRemote: pending.fromRemote && merged === rawTarget };
  }

  protected deferComposedFollow(isBusy: () => boolean, onDeferred: () => void, onJoining: () => void): void {
    this.joiningBuffer.deferUntilComposed(() => {
      if (this.destroyed || this.left || this.binding || isBusy()) return;
      if (this.deferredRemote !== null && this.room !== null && (this.room.bindable || this.room.bridgeBehind)) onDeferred();
      else if (this.phase === "joining") onJoining();
    });
  }

  protected handleDeferredRemote(isBusy: () => boolean, onDeferred: () => void, onJoining: () => void): boolean {
    if (this.deferredRemote === null || this.destroyed || this.left || this.binding || isBusy() || !this.showsItsNote()) return false;
    if (this.joiningBuffer.isComposing) {
      this.clearPatience();
      this.deferComposedFollow(isBusy, onDeferred, onJoining);
      return true;
    }
    onDeferred();
    return true;
  }

  protected preferredEol(): Eol | undefined {
    if (!this.services.bases.intact(this.path)) return undefined;
    const read = this.services.bases.read(this.path);
    const docRepo = this.ref?.repo ?? this.services.documentFor(this.path)?.repo;
    return read.status === "found" && (!docRepo || baseBelongsToRepo(read.base, docRepo)) ? read.base.eol : undefined;
  }

  protected resetDocument(): void {
    this.resetRuntime();
    this.settlesAt = 0;
    this.baseOpened = this.locallyEdited = this.refusedTold = false;
    this.takenText = this.answered = this.preLoadDoc = null;
    this.join.forget();
    if (!this.mayOnlyRead && !this.documentDeleted) return;
    const clearReader = this.mayOnlyRead;
    const clearDeleted = this.documentDeleted;
    this.mayOnlyRead = this.documentDeleted = false;
    later(() => {
      if (!this.destroyed) {
        this.view.dispatch({ effects: [...(clearReader ? [setReader.of(false)] : []), ...(clearDeleted ? [setDeleted.of(false)] : [])] });
      }
    });
  }

  constructor(
    protected readonly view: EditorView,
    protected readonly services: EditorServices,
    protected readonly registry: NoteRegistry<NoteEditor>,
  ) {
    this.joiningBuffer = new JoiningBuffer(view, {
      hasPressClaim: () => this.phaseFocus?.hasActiveClaim() === true,
      holdsPressClaim: (element) => this.phaseFocus?.holdsClaim(element) === true,
      onBufferedEdit: () => this.tryTyping(),
    });
  }
}
