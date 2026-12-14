import { Decoration, type DecorationSet, type EditorView, type PluginValue, type ViewUpdate } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { CaretLayer, type PeerCaret, redrawCarets } from "../cursors/carets";
import { onLines } from "../cursors/reading";
import { withoutFinalBreaks } from "../disk/diff";
import { type Eol, toLf } from "../disk/line-endings";
import { type DocumentRef, docKey, noteName } from "../mapping";
import { holdsLineage, lineageOf } from "../room/lineage";
import { RoomPool } from "../room/pool";
import type { Room } from "../room/room";
import type { RoomSteps } from "../token-source";
import type { Stop } from "../room/transport";
import { Binding, ROOM_CHANGE } from "./binding";
import { Join, type Outcome, TOO_LARGE_MESSAGE, tooLargeDoc } from "./join";
import { isNoteEditor } from "./kind";
import { announceCameIn, BackgroundParkController, type BoundSession, buildNoteStatus, classifyDocUpdate, createLinkSink, detachLiveUi, keepConnecting, LiveRemoteController, LocalHoldTimer, notifyDeletedOnSpecgit, notifyGiveUp, PhaseFocusController, recordEditorBase, resolveFollowerBind, seedAuthoredLinks, storedEditorBase, syncPausedOffline, typesWhileJoining, typingWords } from "./note-editor-helpers";
import { JOIN_PATIENCE_MS, LOCAL_FALLBACK_MS, MAX_REBINDS, SAID } from "./note-words";
import { OwnWrites } from "./own-write";
import { NoteNotices } from "./note-notices";
import { type Phase, setDeleted, setReader } from "./phase";
import { NoteRegistry } from "./registry";
import { RenameBases } from "./rename-hold";
import { Review } from "./review";
import type { EditorServices } from "./services";
import type { RoomUndo } from "./undo";
import { evictForNewRoom, evictHiddenEditors, PRESSURE_ROOM_THRESHOLD } from "./visibility";

export { JOIN_PATIENCE_MS, LOCAL_FALLBACK_MS };

const later = (run: () => void): void => void Promise.resolve().then(run);

export class NoteEditor implements PluginValue {
  private path = "";
  private file: object | null = null;
  private filePath = "";
  private ref: DocumentRef | null = null;
  private room: Room | null = null;
  private takenText: string | null = null;
  private refusedTold = false;
  private binding: Binding | null = null;
  private carets: CaretLayer | null = null;
  private textVersion = 0;
  private locallyEdited = false;
  private phase: Phase = "off";
  private joiningEditable = false;
  private stops: Array<() => void> = [];
  private watching: Array<() => void> = [];
  private patience: number | null = null;
  private readonly join: Join;
  private reading = false;
  private rebinds = 0;
  private mayOnlyRead = false;
  private readonly review: Review;
  private announce = false;
  private answered: { key: string; steps: RoomSteps | null } | null = null;
  private ownWrites: OwnWrites;
  private destroyed = false;
  private documentDeleted = false;
  private attached = false;
  private waitLayout: (() => void) | null = null;
  private session: BoundSession | null = null;
  private shownNote = true;
  private baseOpened = false;
  private readonly localHold = new LocalHoldTimer();
  private localFallback = false;
  private reconnectingFromFallback = false;
  private pausedFromLive = false;
  private patienceTimedOut = false;
  private behind = false;
  private resolvingRemote = false;
  private choosing: "none" | "live" | "github" = "none";
  private lastReportedPaused = false;
  private lastReportedConflictChoice = false;
  private readonly phaseFocus: PhaseFocusController;
  private readonly background: BackgroundParkController;
  private readonly liveRemote: LiveRemoteController;
  private readonly renames = new RenameBases();

  get notePath(): string { return this.path; }
  get hasRoom(): boolean { return this.room !== null; }
  get hiddenSince(): number { return this.background.hiddenAt; }
  get decorations(): DecorationSet { return this.carets?.decorations ?? Decoration.none; }
  peers(): readonly PeerCaret[] { return this.carets?.peers ?? []; }
  history(): RoomUndo | null { return this.binding && this.room ? this.room.undo : null; }

  constructor(
    private readonly view: EditorView,
    private readonly services: EditorServices,
    private readonly registry: NoteRegistry<NoteEditor>,
    private readonly told: NoteNotices = new NoteNotices(),
  ) {
    this.ownWrites = new OwnWrites(view);
    this.phaseFocus = new PhaseFocusController(view, () => (this.leads() && this.ref !== null ? services.connections.pressedFrom(this.ref) : null));
    this.join = new Join(services, {
      path: () => this.path,
      ref: () => this.ref,
      destroyed: () => this.destroyed,
      again: () => this.bindIfReady(),
    });
    this.review = new Review(services, {
      name: () => noteName(this.path),
      path: () => this.path,
      room: () => this.room,
      text: () => this.view.state.doc.toString(),
      meet: (text, room) => this.join.meet(text, room),
    });
    this.background = new BackgroundParkController(services, {
      view,
      path: () => this.path,
      ref: () => this.ref,
      hasActiveRoom: () => this.room !== null,
      isLiveOrJoining: () => this.phase !== "off" && this.phase !== "local",
      destroyed: () => this.destroyed,
      hasVisibleSibling: () => this.registry.editorsOf(this.path).some((editor) => editor !== this && editor.isEditorVisible()),
      onReconnect: () => this.matchChoice(true),
      onPark: (ref) => (this.services.onBackgroundPark?.(ref), this.dropRoom(true), this.moveTo("local")),
      onCapPark: (ref, wasLive) => (this.services.onBackgroundPark?.(ref), this.dropRoom(true), this.moveTo("offline"), wasLive && this.leads() && this.services.notify(SAID.capEvicted(noteName(this.path)), this.path)),
    });
    this.liveRemote = new LiveRemoteController(services, {
      active: () => {
        if (this.destroyed || !this.room || !this.ref || !this.leads() || this.review.open || this.resolvingRemote) return null;
        if (this.phase !== "live" && !(this.phase === "joining" && this.room.bridgeBehind)) return null;
        const text = this.view.state.doc.toString();
        const base = this.session?.recorded ?? this.room.vouched ?? this.session?.boundBase ?? storedEditorBase(services, this.path);
        return { room: this.room, ref: this.ref, path: this.path, text, base, locallyEdited: this.room.localEdited || this.locallyEdited || (base !== null && toLf(text) !== toLf(base)) };
      },
      takeRemote: (room, text, notice) => (this.unbind(), this.applyRemoteResolution(room, text, notice, text, true)),
      applyMerged: (room, path, ref, text, base) => {
        this.unbind();
        const applied = this.applyRemoteResolution(room, text, null, base, false);
        this.saveRemoteResolution(room, path, ref, applied, base);
      },
      review: (outcome) => (this.unbind(), void this.chooseWhatToKeep(outcome)),
      markBehind: () => this.markBehind(),
      stayReadOnly: () => this.stayLocal(SAID.readOnly),
    });
    const file = view.state.field(editorInfoField, false)?.file;
    if (!file) return;
    this.path = file.path;
    this.file = file;
    this.filePath = file.path;
    this.whenAttached(() => this.attach());
  }

  update(update: ViewUpdate): void {
    if (this.syncLeafFile(update)) return;
    let flags = { sawLocal: false, sawSet: false, sawRoom: false };
    if (update.docChanged) {
      this.ownWrites.remember(update.state.doc);
      this.textVersion += 1;
      flags = classifyDocUpdate(update, this.path, this.binding !== null, this.services.ownLinks);
    }
    this.binding?.update(update);
    if (flags.sawLocal) {
      if (!this.binding) this.locallyEdited = true;
      this.room?.markLocalEdit();
      if (this.path !== "") this.services.roomWrote?.(this.path, null);
    } else if (flags.sawSet && this.binding && this.room?.localEdited && this.path !== "") {
      this.services.roomWrote?.(this.path, null);
    } else if (flags.sawRoom && this.binding && this.room && !this.room.localEdited && this.path !== "") {
      this.services.roomWrote?.(this.path, update.state.doc.toString());
    }
    this.carets?.update(update);
    if (this.phase === "blocked" && update.docChanged && tooLargeDoc(update.startState.doc) !== tooLargeDoc(update.state.doc)) this.report();
    if (this.phase === "local" && this.ref && !this.destroyed && !this.shownNote && this.showsItsNote()) this.matchChoice();
  }

  destroy(): void {
    this.destroyed = true;
    this.background.clear();
    this.liveRemote.cancel();
    this.clearLocalHold();
    this.waitLayout?.();
    this.waitLayout = null;
    this.watching.splice(0).forEach((stop) => stop());
    this.leave();
  }

  private syncLeafFile(update: ViewUpdate): boolean {
    const info = update.state.field(editorInfoField, false);
    if (info === undefined) return false;
    const active = info.file ?? null;
    if (active === this.file) {
      if (active !== null && active.path !== this.filePath) {
        this.filePath = active.path;
        this.placeAt(active.path);
      }
      return false;
    }
    this.switchLeafFile(active, update.state.doc);
    return true;
  }

  private switchLeafFile(nextFile: { path: string } | null, doc: EditorView["state"]["doc"]): void {
    this.renames.clear();
    this.leave();
    this.resetDocument();
    this.ownWrites = new OwnWrites(this.view);
    this.ownWrites.remember(doc);
    this.announce = false;
    this.rebinds = 0;
    this.shownNote = true;
    this.textVersion += 1;
    this.file = nextFile;
    this.filePath = nextFile?.path ?? "";
    this.path = nextFile?.path ?? "";
    this.moveTo("off");
    if (nextFile === null) return;
    if (!this.attached) {
      this.whenAttached(() => this.attach());
      return;
    }
    if (this.watching.length === 0) return;
    const ref = this.services.documentFor(this.path);
    if (ref) this.enter(ref);
  }

  tellReading(): void {
    const { reading } = this.services;
    if (!reading || !this.carets) return;
    reading.publish(this.path, onLines(this.view.state.doc, this.carets.peers), this.textVersion);
  }

  takeLead(): void {
    this.tellReading();
    if (this.phase === "joining" && this.patience === null && !this.review.open) this.waitForRoom();
    if (this.phase === "local" && !this.localFallback && this.ref) later(() => this.matchChoice());
    later(() => this.bindIfReady());
    for (const editor of this.registry.editorsOf(this.path)) if (editor !== this) later(() => editor.bindIfReady());
  }

  private whenAttached(run: () => void, frames = 0): void {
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

  private attach(): void {
    const { vault, connections } = this.services;
    this.watching.push(
      vault.onRename((from, to) => this.renamed(from, to)),
      vault.onDelete((path) => this.deleted(path)),
      vault.onModify((path) => path === this.path && this.saved()),
      connections.subscribe(() => this.matchChoice()),
      this.services.onMapping(() => this.placeAt(this.path)),
    );
    const stopChoice = connections.onChoice?.(() => {
      if (!this.localFallback && this.localHold.until === 0) return;
      this.reconnectFromLocalFallback();
    });
    if (stopChoice) this.watching.push(stopChoice);
    if (this.services.onVisibilityChange) this.watching.push(this.services.onVisibilityChange(() => this.background.changed()));
    if (this.services.onRemoteBranchEvent) this.watching.push(this.services.onRemoteBranchEvent((event) => this.liveRemote.notified(event)));
    if (this.services.onConflictChoice) this.watching.push(this.services.onConflictChoice(() => !this.destroyed && this.phase !== "off" && (this.services.hasConflictChoice?.(this.path) === true) !== this.lastReportedConflictChoice && this.report()));
    if (this.services.onOperationsChange) this.watching.push(this.services.onOperationsChange(() => { if (!this.destroyed && this.phase === "joining" && this.leads() && !this.review.open && this.services.isPathSettling?.(this.path)) this.retireLocal(); }));
    const ref = this.services.documentFor(this.path);
    if (ref) this.enter(ref);
  }

  private enter(ref: DocumentRef, seamless = false, base: string | null = null): void {
    if (base !== null) { this.join.cutOff(base, false); RoomPool.keepFor(ref); }
    this.ref = ref;
    this.baseOpened = false;
    this.registry.add(this.path, this);
    if (this.services.isRemoteDeleted?.(this.path, this.view.state.doc.toString()) === true) {
      this.markDeleted();
      this.moveTo("locked");
      return;
    }
    if (seamless && this.showsItsNote() && this.services.signedIn?.() !== false) {
      this.openGitBase(ref);
      this.connect(ref, { reconnecting: true });
      return;
    }
    this.moveTo("local");
    this.matchChoice();
  }

  private openGitBase(ref: DocumentRef): void {
    if (this.baseOpened || this.services.isLocalOnlyNew?.(this.path) === true) return;
    this.baseOpened = true;
    this.services.gitBases.opened(this.path, ref);
  }

  private matchChoice(wokeFromPark = false): void {
    const { ref } = this;
    if (this.destroyed || !ref) return;
    const shown = this.showsItsNote();
    this.shownNote = shown;
    if (!shown) return;
    if (this.services.signedIn?.() === false) {
      if (this.phase !== "local" || this.room !== null) {
        this.clearLocalHold();
        this.disconnect();
      } else this.report();
      return;
    }
    this.openGitBase(ref);
    const wanted = this.services.connections.wants(ref, wokeFromPark || this.background.parked);
    if (wanted && (this.phase === "local" || (wokeFromPark && this.phase === "offline"))) {
      let wakingFromPark = wokeFromPark;
      if (this.background.parked) {
        if (!this.isEditorVisible()) return;
        this.background.parked = false;
        wakingFromPark = true;
      } else if (!this.isEditorVisible() && !this.services.rooms.hasActive(ref) && this.services.rooms.activeCount >= PRESSURE_ROOM_THRESHOLD) {
        this.background.parked = true;
        this.background.hiddenAt = Date.now();
        return;
      }
      const fallbackSibling = this.registry.editorsOf(this.path).some((editor) => editor !== this && editor.localFallback);
      if (this.localFallback || fallbackSibling || this.localHold.active) return;
      const reconnecting = wakingFromPark || this.reconnectingFromFallback;
      this.reconnectingFromFallback = false;
      this.clearLocalHold();
      this.connect(ref, { reconnecting });
    } else if (!wanted && (this.phase !== "local" || this.room !== null) && this.phase !== "off" && !(this.documentDeleted && this.phase === "locked")) {
      this.clearLocalHold();
      this.disconnect();
    } else if (this.phase === "local") this.report();
  }

  private showsItsNote(): boolean {
    const info = this.view.state.field(editorInfoField, false);
    if (info === undefined) return true;
    return info.file === this.file;
  }

  private connect(ref: DocumentRef, options: { reconnecting?: boolean } = {}): void {
    if (this.services.signedIn?.() === false) return;
    if (tooLargeDoc(this.view.state.doc)) return this.block(TOO_LARGE_MESSAGE);
    this.background.reset();
    this.patienceTimedOut = false;
    this.behind = false;
    this.announce = true;
    this.join.prepareResume(this.services.connections, ref);
    if (!this.services.rooms.hasActive(ref) && this.services.rooms.activeCount >= PRESSURE_ROOM_THRESHOLD) evictForNewRoom(this.registry.allEditors(), this.path, () => this.services.rooms.activeCount);
    const editable = this.leads() && !this.mayOnlyRead && (options.reconnecting === true || typesWhileJoining(this.services, this.path));
    this.join.enterJoining(editable ? this.view.state.doc.toString() : null);
    this.joinRoom(this.services.rooms.acquire(ref));
    this.waitForRoom();
    this.moveTo("joining", editable);
    this.background.changed();
    later(() => this.roomChanged());
  }

  private resetRuntime(): void {
    this.clearLocalHold();
    this.localFallback = this.reconnectingFromFallback = this.pausedFromLive = this.patienceTimedOut = this.behind = this.resolvingRemote = false;
    this.choosing = "none";
  }

  private clearReadOnly(): void {
    if (!this.mayOnlyRead) return;
    this.mayOnlyRead = false;
    later(() => !this.destroyed && this.view.dispatch({ effects: setReader.of(false) }));
  }

  private disconnect(): void {
    this.background.reset();
    this.liveRemote.cancel();
    this.resetRuntime();
    this.dropRoom(true);
    this.services.cameIn(this.path, null);
    this.clearReadOnly();
    this.moveTo("local");
  }

  private startCarets(room: Room): void {
    this.carets?.destroy();
    this.carets = new CaretLayer(this.view, room.doc, room.awareness, room.tree, () => this.view.dispatch({ effects: redrawCarets.of(null) }));
    this.carets.listen(() => this.tellReading());
    this.tellReading();
  }

  private joinRoom(room: Room): void {
    this.room = room;
    this.rebinds = 0;
    this.startCarets(room);
    this.stops.push(room.subscribe(() => this.roomChanged()));
    this.stops.push(room.onBridgeRefused((why) => this.textPutBack(why)));
  }

  private textPutBack(why: "riff" | "schema"): void {
    if (this.refusedTold || !this.binding) return;
    this.refusedTold = true;
    this.services.notify(SAID.refused(noteName(this.path), why), this.path);
  }

  private dropRoom(now: boolean): void {
    this.review.withdraw();
    this.clearPatience();
    this.stops.splice(0).forEach((stop) => stop());
    this.unbind();
    this.session = null;
    this.phaseFocus.clearFocus();
    this.carets?.destroy();
    this.carets = null;
    const other = this.registry.editorsOf(this.path).find((editor) => editor !== this && editor.carets !== null);
    if (other) other.tellReading();
    else this.services.reading?.publish(this.path, null);
    this.join.leave();
    const room = this.room;
    if (!room) return;
    this.room = null;
    this.services.rooms.release(room, now);
  }

  private leave(now = false): void {
    const wasFallback = this.localFallback;
    this.background.reset();
    this.liveRemote.cancel();
    this.resetRuntime();
    this.dropRoom(now || wasFallback);
    if (!this.ref) return;
    this.ref = null;
    const next = this.registry.remove(this.path, this);
    if (this.registry.editorsOf(this.path).length === 0) {
      this.services.report(this.path, null);
      this.services.cameIn(this.path, null);
    }
    next?.takeLead();
  }

  private roomChanged(): void {
    const room = this.room;
    if (this.destroyed || !room) return;
    if (room.successor) return this.follow(room.successor);
    if (!this.localFallback || room.state === "ready") this.keepToAccess(room);
    if (room.stopped) {
      this.clearLocalHold();
      this.localFallback = false;
      return this.halt(room.stopped);
    }
    if (room.bridgeBehind) {
      if (!this.resolvingRemote && (this.phase === "live" || (this.phase === "joining" && !room.bindable && !this.review.open))) {
        if (this.services.remoteBranchState) void this.liveRemote.check();
        else this.markBehind();
      }
    } else if (this.behind) {
      this.behind = false;
      if (room.state === "ready" && room.bindable) later(() => this.meet());
    }
    if ((this.phase === "joining" || this.pausedFromLive) && room.bridgeReason === "full" && !room.bindable) {
      const freed = evictHiddenEditors(this.registry.allEditors(), this.path, () => this.services.rooms.activeCount, this.services.rooms.activeCount, true);
      if (freed > 0 && room.state === "joining") room.nudgeBridge(true);
      else { if (this.pausedFromLive && this.leads()) this.services.notify(SAID.capEvicted(noteName(this.path)), this.path); this.pausedFromLive = false; this.giveUp(false); }
    }
    if (room.state === "ready" && !this.behind) later(() => this.meet());
    else if (room.state === "failed") {
      if ((this.phase === "live" || this.pausedFromLive) && room.failureCode !== "github_reconnect_needed") return this.fallBackToLocal();
      if (this.phase === "live" || this.pausedFromLive) {
        if (this.binding) this.join.cutOff(room.vouched ?? "", false);
        this.pausedFromLive = false;
        this.detachLive();
        this.phase = "joining";
      }
      if (!this.localFallback) this.giveUp(false);
    }
    this.report();
  }

  private keepToAccess(room: Room): void {
    const reader = room.readOnly;
    if (reader === this.mayOnlyRead) return;
    this.mayOnlyRead = reader;
    later(() => { if (!this.destroyed) this.view.dispatch({ effects: setReader.of(reader) }); });
    if (reader && this.leads()) this.services.notify(SAID.readOnly);
  }

  private halt(why: Stop): void {
    this.clearPatience();
    this.unbind();
    if (this.left) return;
    if (why === "diverged") this.lock(SAID.diverged);
    else if (why === "deleted") this.deletedOnSpecgit();
    else this.block(TOO_LARGE_MESSAGE);
  }

  private deletedOnSpecgit(): void {
    const text = this.view.state.doc.toString();
    const typed = this.takenText !== null && text !== this.takenText;
    this.services.onDeleted?.(this.path, text);
    for (const editor of this.registry.editorsOf(this.path)) editor.markDeleted();
    this.holdAll("locked");
    notifyDeletedOnSpecgit(this.services, this.told, this.path, text, typed);
  }
  private markDeleted(): void {
    if (this.documentDeleted) return;
    this.documentDeleted = true;
    later(() => { if (!this.destroyed) this.view.dispatch({ effects: setDeleted.of(true) }); });
  }
  tryTyping(): void {
    const now = Date.now();
    const words = this.told.typingWaits(this.path, now) ? null : typingWords({ phase: this.phase, deleted: this.documentDeleted, editable: this.joiningEditable, readerOnly: this.mayOnlyRead, copyKept: () => this.services.bases.intact(this.path) });
    if (words !== null && this.told.typingDue(this.path, now)) this.services.notify(words);
  }
  private meet(): void {
    if (this.destroyed || !this.room || !this.showsItsNote()) return;
    if (!this.room.bridgeHere) return this.pause();
    this.bindIfReady();
  }

  private follow(next: Room): void {
    const wasFallback = this.localFallback;
    const wasLive = this.phase === "live";
    this.review.withdraw();
    this.resetRuntime();
    const key = this.ref ? docKey(this.ref) : null;
    const agreed = this.binding && this.room ? (this.room.vouched ?? "") : null;
    const keepEditable = this.leads() && !this.mayOnlyRead && !next.readOnly && (wasLive || (this.phase === "joining" && this.joiningEditable && agreed === null && typesWhileJoining(this.services, this.path)));
    if (agreed !== null && agreed !== "" && this.path !== "") this.services.roomAcked?.(this.path, agreed, true);
    this.takenText = this.room ? (this.room.vouched ?? this.room.text.toJSON()) : null;
    const leaving = this.room?.steps ?? null;
    if (key !== null && this.services.ownRestarts.pending(key)) this.join.cutOffEither((room) => this.ownStep(key, leaving, room), agreed);
    else if (agreed !== null) this.join.cutOff(agreed, true);
    this.unbind();
    this.stops.splice(0).forEach((stop) => stop());
    this.carets?.destroy();
    if (keepEditable) this.join.enterJoining(this.view.state.doc.toString());
    this.joinRoom(next);
    this.waitForRoom();
    this.moveTo("joining", keepEditable);
    later(() => this.roomChanged());
    if (wasFallback) {
      for (const editor of this.registry.editorsOf(this.path)) if (editor !== this && editor.phase === "local") later(() => editor.matchChoice());
    }
  }

  private pause(): void {
    if (this.phase !== "live") return;
    this.pausedFromLive = true;
    if (this.binding && this.room) {
      this.join.cutOff(this.room.vouched ?? "", false);
      this.unbind();
      if (this.leads() && this.view.hasFocus) this.services.notify(SAID.paused);
    }
    this.moveTo("joining");
    this.waitForRoom();
    if (this.room?.bridgeReason === "full") later(() => this.roomChanged());
  }

  private detachLive(): void {
    this.clearPatience();
    this.unbind();
    this.session = null;
    const other = this.registry.editorsOf(this.path).find((editor) => editor !== this && editor.carets !== null);
    this.carets = detachLiveUi(this.path, this.carets, this.phaseFocus, this.services, other ? () => other.tellReading() : null, this.review);
  }

  private fallBackToLocal(): void {
    if ((this.phase !== "live" && !this.pausedFromLive) || !this.room) return;
    const oldRoom = this.room;
    const oldLineage = lineageOf(oldRoom.doc);
    const vouched = oldRoom.vouched;
    this.pausedFromLive = false;
    this.localFallback = true;
    this.detachLive();
    this.join.forget();
    if (vouched !== null) this.join.cutOffEither((next) => (holdsLineage(next.doc, oldLineage) ? vouched : null), null);
    this.services.cameIn(this.path, null);
    this.clearReadOnly();
    this.localHold.arm(LOCAL_FALLBACK_MS, () => this.reconnectFromLocalFallback());
    this.moveTo("local");
  }

  private exitLocalFallback(): void {
    this.clearLocalHold();
    this.localFallback = false;
    this.dropRoom(true);
  }

  private reconnectFromLocalFallback(): void {
    const deadRoom = this.room;
    const editors = this.registry.editorsOf(this.path);
    const targets = editors.length > 0 ? editors : [this];
    for (const editor of targets) {
      if (editor.localFallback) {
        editor.exitLocalFallback();
        editor.reconnectingFromFallback = true;
      } else if (deadRoom !== null && editor.room === deadRoom) {
        editor.clearLocalHold();
        editor.pausedFromLive = false;
        editor.dropRoom(true);
        editor.reconnectingFromFallback = true;
        if (!editor.left && editor.phase !== "off" && editor.phase !== "local") editor.moveTo("local");
      } else editor.clearLocalHold();
    }
    for (const editor of targets) editor.matchChoice();
  }

  private clearLocalHold(): void {
    this.localHold.clear();
  }

  private waitForRoom(): void {
    this.clearPatience();
    this.patienceTimedOut = false;
    this.patience = window.setTimeout(() => this.giveUp(true), JOIN_PATIENCE_MS);
  }

  private clearPatience(): void {
    if (this.patience !== null) window.clearTimeout(this.patience);
    this.patience = null;
  }

  private giveUp(timedOut = false): void {
    if (this.phase !== "joining") return;
    if (timedOut && keepConnecting(this.room, Date.now(), (ms) => (this.patience = window.setTimeout(() => this.giveUp(true), ms)))) return;
    if (timedOut && this.room?.state === "joining" && this.room.bridgeReason === null) this.room.nudgeBridge(false);
    this.patienceTimedOut = timedOut;
    this.join.letOut(this.view.state.doc.toString());
    this.moveTo("offline");
    if (this.leads()) notifyGiveUp(this.services, this.room, this.path);
  }

  private bindIfReady(): void {
    const room = this.room;
    if (this.destroyed || !room?.bindable || this.left || this.binding || this.review.open || !this.showsItsNote()) return;
    if (!this.leads()) return this.bindToLead(room);
    const outcome = this.join.meet(this.view.state.doc.toString(), room);
    switch (outcome.kind) {
      case "wait":
        return;
      case "behind":
        return this.markBehind();
      case "lock":
        return this.lock(outcome.why);
      case "block":
        return this.block(outcome.why);
      case "apart":
        return this.stayLocal(outcome.why);
      case "retire":
        return this.retireLocal();
      case "review":
        return void this.chooseWhatToKeep(outcome);
      case "bind":
        this.bindTo(room, outcome.text, outcome.notice, outcome.kept, outcome.git, outcome.base, outcome.fromRemote === true);
        if (outcome.remoteSynced && this.ref) this.saveRemoteResolution(room, this.path, this.ref, outcome.text, outcome.base, outcome.fromRemote === true && !room.bridgeBehind);
        return;
    }
  }

  private preferredEol(): Eol | undefined {
    const read = this.services.bases.read(this.path);
    return read.status === "found" ? read.base.eol : undefined;
  }

  private bindTo(room: Room, text: string, notice: string | null, kept = false, git?: string | null, base: string | null = null, fromRemote = false): void {
    const wasFallback = this.localFallback;
    this.resetRuntime();
    if (!this.carets) this.startCarets(room);
    const before = this.view.state.doc.toString();
    const roomBefore = toLf(room.text.toJSON());
    const peers = this.registry.editorsOf(this.path);
    const pushedLocal = !fromRemote && !room.readOnly && withoutFinalBreaks(toLf(text)) !== withoutFinalBreaks(roomBefore);
    if (!fromRemote && (this.locallyEdited || peers.some((editor) => editor.locallyEdited) || pushedLocal || this.services.hasLocalEdit?.(this.path, before) === true)) {
      room.markLocalEdit();
    }
    this.session = {
      boundFrom: toLf(before),
      boundBase: base !== null ? toLf(base) : null,
      diskText: null,
      recorded: null,
    };
    this.locallyEdited = false;
    seedAuthoredLinks(this.services, this.path, before, roomBefore, base, git, text);
    const binding = Binding.bind(this.view, room, () => later(() => this.lost(binding)), text, createLinkSink(this.services, () => this.path), this.filePath || this.path, this.preferredEol());
    this.binding = binding;
    const written = toLf(this.view.state.doc.toString());
    if (room.localEdited) this.services.roomWrote?.(this.path, null);
    else if (toLf(before) !== written) this.services.roomWrote?.(this.path, written);
    this.join.bound();
    this.renames.bound(this.ref);
    if (this.answered !== null) this.services.ownRestarts.settle(this.answered.key, this.answered.steps, true);
    this.answered = null;
    this.moveTo("live");
    this.services.joined?.(this.path);
    if (notice !== null) this.services.notify(notice);
    if (this.announce) {
      this.announce = false;
      announceCameIn(this.services, this.path, this.ref, before, text, kept, git, roomBefore, () => !this.destroyed && this.binding === binding);
    }
    for (const editor of this.registry.editorsOf(this.path)) {
      if (editor === this) continue;
      if (wasFallback && editor.phase === "local") later(() => editor.matchChoice());
      else later(() => editor.bindIfReady());
    }
    void this.record();
  }

  private retireLocal(): void {
    const targets = this.registry.editorsOf(this.path);
    for (const editor of targets.length > 0 ? targets : [this]) { editor.clearPatience(); editor.pausedFromLive = false; editor.localFallback = true; editor.dropRoom(true); editor.moveTo("local"); }
  }

  private async chooseWhatToKeep(outcome: Extract<Outcome, { kind: "review" }>): Promise<void> {
    if (this.services.isModalBusy?.(this.path)) return this.retireLocal();
    for (const editor of this.registry.editorsOf(this.path)) { editor.clearLocalHold(); editor.localFallback = false; }
    this.choosing = outcome.other === "github" ? "github" : "live";
    this.setAll("joining");
    for (const editor of this.registry.editorsOf(this.path)) editor.clearPatience();
    if (outcome.other === "github") this.services.notify(SAID.changedInBoth(noteName(this.path)), this.path);
    let verdict: Awaited<ReturnType<Review["ask"]>>;
    try { verdict = await this.review.ask(outcome); } finally { this.choosing = "none"; }
    const room = this.room;
    if (verdict === "blocked") return this.retireLocal();
    if (verdict === "withdrawn" || !room) return this.report();
    if (verdict === "closed") return this.stayLocal(SAID.declined);
    if (outcome.other === "github" && this.ref) {
      this.behind = false;
      const applied = this.applyRemoteResolution(room, verdict.applied, null, outcome.base, false);
      this.saveRemoteResolution(room, this.path, this.ref, applied, outcome.base);
      return;
    }
    this.bindTo(room, verdict.applied, null, false, undefined, outcome.base);
  }

  private saveRemoteResolution(room: Room, path: string, ref: DocumentRef, text: string, base: string | null, bestEffort = false): void {
    if (!this.services.saveResolved) return;
    this.resolvingRemote = true;
    void Promise.resolve(this.services.saveResolved(path, ref, text))
      .then(() => {
        this.resolvingRemote = false;
        if (this.destroyed || this.room !== room) return;
        if (room.bindable && !room.bridgeBehind && !this.binding) this.bindTo(room, text, null, false, undefined, base, false);
        else if (!this.binding) {
          this.join.resolveWith(text, base);
          if (room.bridgeBehind) this.services.rooms.rejoin(ref);
          else { this.waitForRoom(); room.nudgeBridge(true); }
        }
      })
      .catch(() => {
        this.resolvingRemote = false;
        if (!bestEffort && !this.destroyed && this.room === room) this.markBehind();
      });
  }

  private applyRemoteResolution(room: Room, text: string, notice: string | null, base: string | null, fromRemote: boolean): string {
    if (room.bindable && (!room.bridgeBehind || fromRemote || !this.services.saveResolved)) {
      this.bindTo(room, text, notice, false, undefined, base, fromRemote);
      const actual = toLf(this.view.state.doc.toString());
      if (this.path !== "") void Promise.resolve(this.services.writeResolved?.(this.path, actual)).catch(() => undefined);
      return actual;
    }
    const cur = this.view.state.doc.toString();
    if (cur !== text) this.view.dispatch({ changes: { from: 0, to: cur.length, insert: text }, annotations: ROOM_CHANGE });
    const actual = toLf(this.view.state.doc.toString());
    if (this.path !== "") void Promise.resolve(this.services.writeResolved?.(this.path, actual)).catch(() => undefined);
    if (notice !== null) this.services.notify(notice);
    this.behind = false;
    this.moveTo("joining");
    this.waitForRoom();
    return actual;
  }

  private markBehind(): void {
    this.behind = true;
    this.clearPatience();
    this.unbind();
    this.moveTo("offline");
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

  private stayLocal(why: string): void {
    this.clearPatience();
    if (this.ref) this.services.connections.choose(this.ref, false, false);
    this.services.notify(why);
  }

  private bindToLead(room: Room): void {
    const lead = this.registry.editorsOf(this.path)[0];
    if (!lead?.binding) {
      if (this.localFallback) return;
      const next = lead && lead.phase !== "off" && lead.phase !== "local" ? lead.phase : "joining";
      this.moveTo(next);
      if (next === "joining") {
        if (lead?.review.open) this.clearPatience();
        else if (this.patience === null) this.waitForRoom();
      }
      return;
    }
    this.clearLocalHold();
    this.localFallback = false;
    if (!this.carets) this.startCarets(room);
    const followerText = toLf(this.view.state.doc.toString());
    const roomText = toLf(room.text.toJSON());
    const peers = this.registry.editorsOf(this.path);
    const session = lead.session;
    this.session = session;
    const plan = resolveFollowerBind({
      followerText,
      roomText,
      readOnly: room.readOnly,
      session,
      locallyEdited: this.locallyEdited,
      peerOwnWrites: peers.filter((editor) => editor !== this).map((editor) => editor.ownWrites),
    });
    if (plan.kind === "merge") {
      room.markLocalEdit();
      this.services.roomWrote?.(this.path, null);
      seedAuthoredLinks(this.services, this.path, followerText, roomText, plan.base, undefined, plan.kept);
      const binding = Binding.bind(this.view, room, () => later(() => this.lost(binding)), plan.kept, createLinkSink(this.services, () => this.path), this.filePath || this.path, this.preferredEol());
      this.binding = binding;
      if (plan.both > 0) this.services.notify(SAID.followerKeptBoth, this.path);
    } else {
      if (plan.replaced) this.services.notify(SAID.followerReplaced, this.path);
      const binding = Binding.follow(this.view, room, () => later(() => this.lost(binding)), createLinkSink(this.services, () => this.path), this.filePath || this.path, this.preferredEol());
      this.binding = binding;
    }
    this.pausedFromLive = false;
    this.locallyEdited = false;
    this.join.bound();
    this.moveTo("live");
  }

  private lost(from: Binding): void {
    if (this.destroyed || !this.room || this.binding !== from) return;
    this.join.cutOff(this.room.vouched ?? "", false);
    this.binding = null;
    if (++this.rebinds > MAX_REBINDS) return this.block(SAID.outOfStep);
    this.bindIfReady();
  }

  private block(why: string): void {
    this.holdAll("blocked");
    this.services.notify(why);
  }

  private unbind(): void { this.binding?.stop(); this.binding = null; }

  private holdAll(phase: "blocked" | "locked"): void {
    for (const editor of this.registry.editorsOf(this.path)) {
      editor.clearLocalHold();
      editor.localFallback = false;
    }
    this.setAll(phase);
    for (const editor of this.registry.editorsOf(this.path)) editor.unbind();
  }

  private lock(why: string): void {
    this.holdAll("locked");
    this.services.notify(why);
  }

  private saved(): void {
    this.ownWrites.takeSave(this.registry.editorsOf(this.path).map((editor) => editor.ownWrites));
    if (this.binding) this.rebinds = 0;
    void this.record();
  }

  private ownStep(key: string, leaving: RoomSteps | null, room: Room): string | null {
    const kept = this.services.ownRestarts.own(key, leaving, room.steps);
    if (kept !== null) this.announce = true;
    this.answered = { key, steps: room.steps };
    return kept;
  }

  private endsSoon(room: Room): boolean {
    if (!this.ref) return false;
    const key = docKey(this.ref);
    this.services.ownRestarts.settle(key, room.steps, false);
    return this.services.ownRestarts.pending(key);
  }

  private async record(): Promise<void> {
    const { binding, room } = this;
    if (!binding || !room || this.endsSoon(room) || !this.leads() || this.reading || this.view.state.doc.toString() === this.session?.recorded) return;
    const path = this.path;
    this.reading = true;
    try {
      await recordEditorBase({
        services: this.services,
        path,
        room,
        session: this.session,
        stillActive: () => this.binding === binding && this.path === path,
        endsSoon: () => this.endsSoon(room),
        currentText: () => this.view.state.doc.toString(),
      });
    } finally {
      this.reading = false;
    }
  }

  private renamed(from: string, to: string): void {
    if (from === this.path) this.placeAt(to);
  }

  private syncFilePath(): void {
    const current = this.view.state.field(editorInfoField, false)?.file;
    if (current && current === this.file) this.filePath = current.path;
  }

  private placeAt(to: string): void {
    const from = this.path;
    const next = this.services.documentFor(to), current = this.ref ?? (from === to ? this.renames.heldAt(from) : null);
    if (current && next && next.repo === current.repo && next.path === current.path) {
      if (from === to) {
        if (this.phase === "local" && this.isPausedOffline() !== this.lastReportedPaused) this.report();
        return;
      }
      this.registry.move(from, to);
      this.path = to;
      this.syncFilePath();
      this.binding?.retarget(this.file, this.filePath || null);
      this.services.bases.move(from, to);
      this.services.ownLinks?.moved(from, to);
      this.services.report(from, null);
      this.report();
      return;
    }
    const held = this.renames.take(from), old = this.ref ?? held?.ref ?? null;
    const wasLive = held !== null || this.phase === "live" || this.phase === "joining";
    const priorBase = held ? held.base : this.binding !== null && this.phase === "live" && this.room ? this.room.text.toJSON() : (this.session?.recorded ?? this.room?.vouched ?? this.session?.boundBase ?? this.takenText);
    if (old && priorBase !== null) this.renames.remember(old, toLf(priorBase));
    this.leave(true);
    if (old) RoomPool.dropFor(old);
    this.resetDocument();
    const remembered = next ? this.renames.recall(next) : null;
    if (next && remembered !== null) { this.join.cutOff(remembered, false); RoomPool.keepFor(next); }
    if (old) this.services.connections.move(old, next, { preserveLive: wasLive });
    if (from !== to && next !== null) this.services.bases.move(from, to);
    if (from !== to) this.services.ownLinks?.moved(from, to);
    this.path = to;
    this.syncFilePath();
    this.moveTo("off");
    const seamless = wasLive && next !== null && old !== null && next.repo === old.repo && this.services.stayOn?.() === true && !this.services.connections.isDisconnected(next);
    if (next && wasLive && old?.repo === next.repo && this.services.renameOutcome) { this.services.report(from, null); this.moveTo("joining", true); this.renames.hold(from, { path: to, ref: next, base: priorBase === null ? null : toLf(priorBase), waiting: held?.waiting ?? null }, (at) => this.services.renameOutcome?.(at) ?? null, (base) => !this.destroyed && this.ref === null && this.path === to && this.phase !== "off" && this.enter(next, seamless, base)); }
    else if (next) this.enter(next, seamless);
  }
  private resetDocument(): void {
    this.resetRuntime();
    this.baseOpened = this.locallyEdited = this.refusedTold = false;
    this.takenText = this.answered = null;
    this.join.forget();
    if (!this.mayOnlyRead && !this.documentDeleted) return;
    const clearReader = this.mayOnlyRead;
    const clearDeleted = this.documentDeleted;
    this.mayOnlyRead = this.documentDeleted = false;
    later(() => { if (!this.destroyed) this.view.dispatch({ effects: [...(clearReader ? [setReader.of(false)] : []), ...(clearDeleted ? [setDeleted.of(false)] : [])] }); });
  }
  private deleted(path: string): void {
    if (path !== this.path) return;
    this.renames.clear();
    const old = this.ref;
    this.leave(true);
    if (old) { RoomPool.dropFor(old); this.services.connections.forget(old); }
    this.services.ownLinks?.forget(path);
    this.moveTo("off");
  }

  private get left(): boolean { return this.phase === "blocked" || this.phase === "locked"; }
  private leads(): boolean { return this.registry.editorsOf(this.path)[0] === this; }
  private setAll(phase: Phase): void { for (const editor of this.registry.editorsOf(this.path)) editor.moveTo(phase); }
  private isPausedOffline(): boolean { return this.phase === "local" && !this.background.parked && this.ref !== null && this.services.stayOn?.() === true && this.services.connections.isDisconnected(this.ref); }

  private moveTo(phase: Phase, joiningEditable = false): void {
    const editable = phase === "joining" && joiningEditable;
    if (phase !== "joining") this.clearPatience();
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

  private report(): void {
    if (this.phase === "off") return syncPausedOffline(this.view, false, () => this.destroyed);
    const paused = this.isPausedOffline();
    const conflictChoice = this.services.hasConflictChoice?.(this.path) === true;
    this.lastReportedPaused = paused; this.lastReportedConflictChoice = conflictChoice;
    syncPausedOffline(this.view, paused, () => this.destroyed);
    this.services.report(this.path, buildNoteStatus({ phase: this.phase, room: this.localFallback ? null : this.room, paused, choosing: this.choosing !== "none", choosingBehind: this.choosing === "github", documentDeleted: this.documentDeleted, behind: this.behind, suppressBehind: conflictChoice, patienceTimedOut: this.patienceTimedOut, blockedForSize: this.phase === "blocked" && tooLargeDoc(this.view.state.doc), capParked: this.background.parked && this.phase === "offline", stayOn: this.services.stayOn?.() === true }));
  }
}
