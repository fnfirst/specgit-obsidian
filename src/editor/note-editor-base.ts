import { noteLive } from "./follow-rename";
import { Decoration, type DecorationSet, type EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { CaretLayer, type PeerCaret, redrawCarets } from "../cursors/carets";
import { onLines } from "../cursors/reading";
import { type DocumentRef, noteName } from "../mapping";
import { wordFor } from "../status";
import type { Room } from "../room/room";
import type { RoomSteps } from "../token-source";
import type { Binding } from "./binding";
import { type Join, tooLargeDoc } from "./join";
import { syncLink } from "./link-lost";
import { type BackgroundParkController, type BoundSession, buildNoteStatus, keepConnecting, LocalHoldTimer, notifyGiveUp, type PhaseFocusController, serverSaidNo, syncPausedOffline } from "./note-editor-helpers";
import type { NoteEditor } from "./note-editor";
import { JOIN_PATIENCE_MS, SAID } from "./note-words";
import { type Phase, setDeleted, setReader } from "./phase";
import type { NoteRegistry } from "./registry";
import { RenameBases } from "./rename-hold";
import type { EditorServices } from "./services";
import type { RoomUndo } from "./undo";

export const later = (run: () => void): void => void Promise.resolve().then(run);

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
  protected resolvingRemote = false;
  protected choosing: "none" | "live" | "github" = "none";
  protected lastReportedPaused = false;
  protected lastReportedConflictChoice = false;
  protected phaseFocus!: PhaseFocusController;
  protected background!: BackgroundParkController;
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
    const info = this.view.state.field(editorInfoField, false);
    if (info === undefined) return true;
    return info.file === this.file;
  }

  protected resetRuntime(): void {
    this.clearLocalHold();
    this.localFallback = this.reconnectingFromFallback = this.pausedFromLive = this.patienceTimedOut = this.behind = this.resolvingRemote = false;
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
    this.phaseFocus.transition({
      prevPhase: this.phase,
      prevEditable: this.joiningEditable,
      nextPhase: phase,
      nextEditable: editable,
      mayOnlyRead: this.mayOnlyRead,
      commit: (next, nextEditable) => ((this.phase = next), (this.joiningEditable = nextEditable)),
      current: () => ({ phase: this.phase, editable: this.joiningEditable, destroyed: this.destroyed }),
    });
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

  constructor(
    protected readonly view: EditorView,
    protected readonly services: EditorServices,
    protected readonly registry: NoteRegistry<NoteEditor>,
  ) {}
}
