import { isBeingRenamed, oldRoomOf } from "./follow-rename";
import type { Held } from "./rename-hold";
import type { EditorView, PluginValue, ViewUpdate } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { baseBelongsToRepo } from "../disk/bases";
import { withoutFinalBreaks } from "../disk/diff";
import { toLf } from "../disk/line-endings";
import { type DocumentRef, docKey, noteName } from "../mapping";
import { holdsLineage, lineageOf } from "../room/lineage";
import { RoomPool } from "../room/pool";
import type { Room } from "../room/room";
import type { RoomSteps } from "../token-source";
import type { Stop } from "../room/transport";
import { Binding, ROOM_CHANGE } from "./binding";
import { Join, type Outcome, TOO_LARGE_MESSAGE, tooLargeDoc } from "./join";
import { isLoadedLeafUpdate, LeafLoadGuard } from "./leaf-load-guard";
import { announceCameIn, BackgroundParkController, classifyDocUpdate, createLinkSink, detachLiveUi, LiveRemoteController, notifyDeletedOnSpecgit, PhaseFocusController, recordEditorBase, resolveFollowerBind, rowRescueNotice, seedAuthoredLinks, storedEditorBase, typesWhileJoining, typingWords, RENAME_SETTLES_MS } from "./note-editor-helpers";
import { later, NoteEditorBase, type SelectionRange } from "./note-editor-base";
import { LOCAL_FALLBACK_MS, MAX_REBINDS, SAID } from "./note-words";
import { choiceFailureNotice } from "./resume-branch";
import { device } from "../network/device";
import { OwnWrites } from "./own-write";
import { NoteNotices } from "./note-notices";
import { setDeleted } from "./phase";
import { NoteRegistry } from "./registry";
import { Review } from "./review";
import type { EditorServices } from "./services";
import { evictForNewRoom, evictHiddenEditors, PRESSURE_ROOM_THRESHOLD } from "./visibility";

export { JOIN_PATIENCE_MS, LOCAL_FALLBACK_MS } from "./note-words";

export class NoteEditor extends NoteEditorBase implements PluginValue {
  private readonly review: Review;
  private ownWrites: OwnWrites;
  private readonly liveRemote: LiveRemoteController;

  constructor(
    view: EditorView,
    services: EditorServices,
    registry: NoteRegistry<NoteEditor>,
    private readonly told: NoteNotices = new NoteNotices(),
  ) {
    super(view, services, registry);
    this.ownWrites = new OwnWrites(view);
    this.leafLoad = new LeafLoadGuard(view, services.vault, () => this.destroyed);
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
        if (this.destroyed || !this.room || !this.ref || !this.leads() || this.review.open || this.resolvingRemote || this.deferredRemote !== null) return null;
        if (this.phase !== "live" && !(this.phase === "joining" && this.room.bridgeBehind)) return null;
        if (this.phase === "joining" && !this.room.readOnly && !this.mayOnlyRead) this.flushBufferedKeepingCapture();
        const text = this.view.state.doc.toString();
        const base = this.session?.recorded ?? this.room.vouched ?? this.session?.boundBase ?? storedEditorBase(services, this.path);
        return { room: this.room, ref: this.ref, path: this.path, text, base, locallyEdited: this.room.localEdited || this.locallyEdited || (base !== null && toLf(text) !== toLf(base)), settlesAt: this.phase === "live" ? this.settlesAt : 0 };
      },
      takeRemote: (room, text, notice) => (this.unbind(), this.applyRemoteResolution(room, text, notice, text, true)),
      applyMerged: (room, path, ref, text, base) => {
        this.unbind();
        const applied = this.applyRemoteResolution(room, text, null, base, false);
        if (this.deferredRemote === null) this.saveRemoteResolution(room, path, ref, applied, base);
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
    if (this.leafLoad.active) {
      this.leafLoad.onUpdate(update);
      return;
    }
    let flags = { sawLocal: false, sawSet: false, sawRoom: false };
    if (update.docChanged) {
      this.ownWrites.remember(update.state.doc);
      this.textVersion += 1;
      flags = classifyDocUpdate(update, this.path, this.binding !== null, this.services.ownLinks);
    }
    this.binding?.update(update, this.peers());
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
    this.joiningBuffer.discard();
    this.leafLoad.cancel();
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
        if (this.leafLoad.active) {
          this.path = active.path;
          this.leafLoad.retarget(active, active.path);
        } else if (this.watching.length > 0) this.placeAt(active.path);
        else this.path = active.path;
      }
      return false;
    }
    this.switchLeafFile(active, update);
    return true;
  }

  private switchLeafFile(nextFile: { path: string } | null, update: ViewUpdate): void {
    this.joiningBuffer.discard();
    this.leafLoad.cancel();
    this.renames.clear();
    this.leave();
    this.resetDocument();
    this.announce = false;
    this.rebinds = 0;
    this.lostFrom = null;
    this.shownNote = true;
    this.textVersion += 1;
    this.file = nextFile;
    this.filePath = nextFile?.path ?? "";
    this.path = nextFile?.path ?? "";
    this.moveTo("off");
    const loaded = nextFile !== null && isLoadedLeafUpdate(update);
    this.ownWrites = new OwnWrites(this.view, false);
    if (nextFile === null) return;
    if (!loaded) {
      this.leafLoad.fence(nextFile, nextFile.path, (ready) => {
        if (this.file !== nextFile) return;
        if (ready.docChanged || ready.sawLocalEdit) this.textVersion += 1;
        if (ready.sawLocalEdit) {
          this.locallyEdited = true;
          this.preLoadDoc = ready.initialDoc;
          if (this.path !== "") this.services.roomWrote?.(this.path, null);
        }
        this.ownWrites.remember(this.view.state.doc);
        this.enterCurrentLeaf();
      }, update);
      return;
    }
    this.ownWrites.remember(update.state.doc);
    this.enterCurrentLeaf();
  }

  private enterCurrentLeaf(): void {
    if (!this.attached) {
      this.whenAttached(() => this.attach());
      return;
    }
    if (this.watching.length === 0 || this.leafLoad.active) return;
    const ref = this.services.documentFor(this.path);
    if (ref) this.enter(ref);
  }

  takeLead(): void {
    this.tellReading();
    if (this.phase === "joining" && this.patience === null && !this.review.open) this.waitForRoom();
    if (this.phase === "local" && !this.localFallback && this.ref) later(() => this.matchChoice());
    later(() => this.bindIfReady());
    for (const editor of this.registry.editorsOf(this.path)) if (editor !== this) later(() => editor.bindIfReady());
  }

  private attach(): void {
    const { vault, connections } = this.services;
    this.watching.push(
      vault.onRename((from, to) => this.renamed(from, to)),
      vault.onDelete((path) => this.deleted(path)),
      vault.onModify((path) => path === this.path && this.saved()),
      connections.subscribe(() => this.matchChoice()),
      this.services.onMapping(() => this.placeAt(this.path)),
      device.subscribe(() => device.away && this.renames.interrupted()),
    );
    const stopChoice = connections.onChoice?.(() => {
      if (!this.localFallback && this.localHold.until === 0) return;
      this.reconnectFromLocalFallback();
    });
    if (stopChoice) this.watching.push(stopChoice);
    if (this.services.onVisibilityChange) this.watching.push(this.services.onVisibilityChange(() => this.background.changed()));
    if (this.services.onRemoteBranchEvent) this.watching.push(this.services.onRemoteBranchEvent((event) => this.liveRemote.notified(event)));
    if (this.services.onConflictChoice) this.watching.push(this.services.onConflictChoice(() => !this.destroyed && this.phase !== "off" && (this.services.hasConflictChoice?.(this.path) === true) !== this.lastReportedConflictChoice && this.report()));
    if (this.services.onConflictResolved) this.watching.push(this.services.onConflictResolved((path, text, base) => this.conflictResolved(path, text, base)));
    if (this.services.onDeletedCleared) this.watching.push(this.services.onDeletedCleared((path) => { if (path === this.path) this.recoverDeleted(); }));
    if (this.services.onMarkDeleted) this.watching.push(this.services.onMarkDeleted((path) => this.deletedByStay(path)));
    if (this.services.onOperationsChange) this.watching.push(this.services.onOperationsChange(() => { if (!this.destroyed && this.phase === "joining" && this.leads() && !this.review.open && this.services.isPathSettling?.(this.path)) this.retireLocal(); }));
    const ref = this.services.documentFor(this.path);
    if (ref) this.enter(ref);
  }

  private renamedWhileTyping = false;

  private enter(ref: DocumentRef, seamless = false, moved: Pick<Held, "base" | "sure"> | null = null): void {
    if (this.leafLoad.active) return;
    if (moved !== null && moved.base !== null) {
      if (moved.sure === moved.base) this.join.cutOff(moved.base, false);
      else this.join.cutOffEither((room) => (room.tookCarried ? moved.base : moved.sure), null);
      RoomPool.keepFor(ref);
    }
    this.ref = ref;
    this.baseOpened = false;
    this.registry.add(this.path, this);
    if (this.services.isRemoteDeleted?.(this.path, this.view.state.doc.toString()) === true) {
      this.markDeleted();
      this.moveTo("locked");
      return;
    }
    if (seamless && this.showsItsNote() && this.services.signedIn?.() !== false) {
      if (this.fencedFor(ref)) {
        this.moveTo("local");
        this.report();
        return;
      }
      this.openGitBase(ref);
      this.connect(ref, { reconnecting: true });
      return;
    }
    this.moveTo("local");
    this.matchChoice();
  }

  private matchChoice(wokeFromPark = false): void {
    const { ref } = this;
    const waits = ref === null ? this.renames.heldAt(this.path) : null;
    if (waits && !this.destroyed && this.services.connections.isDisconnected(waits)) return (this.renames.interrupted(), this.renames.giveUp());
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
    if (this.fencedFor(ref)) {
      if (this.phase !== "local" || this.room !== null) {
        this.clearLocalHold();
        this.disconnect();
      } else this.report();
      return;
    }
    if (this.services.isNameHeld?.(this.path) === true) {
      if (this.phase !== "local" || this.room !== null) {
        if (this.path !== "") void Promise.resolve(this.services.writeResolved?.(this.path, toLf(this.view.state.doc.toString()))).catch(() => undefined);
        this.clearLocalHold();
        this.disconnect();
      } else this.report();
      return;
    }
    this.openGitBase(ref);
    const wanted = this.services.connections.wants(ref, wokeFromPark || this.background.parked);
    const retryConnect = wanted && this.services.connections.consumeRetry(ref);
    if (retryConnect && this.left && !this.documentDeleted) for (const editor of this.registry.editorsOf(this.path)) editor.disconnect();
    if (wanted && (this.phase === "local" || ((wokeFromPark || retryConnect) && this.phase === "offline"))) {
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
      const reconnecting = wakingFromPark || (retryConnect && this.phase === "offline") || this.reconnectingFromFallback;
      this.reconnectingFromFallback = false;
      this.clearLocalHold();
      this.connect(ref, { reconnecting });
    } else if (!wanted && (this.phase !== "local" || this.room !== null) && this.phase !== "off" && !(this.documentDeleted && this.phase === "locked")) {
      this.clearLocalHold();
      this.disconnect();
    } else if (this.phase === "local") this.report();
  }

  private connect(ref: DocumentRef, options: { reconnecting?: boolean } = {}): void {
    if (this.services.signedIn?.() === false || this.services.isNameHeld?.(this.path) === true) return;
    if (tooLargeDoc(this.view.state.doc)) return this.block(TOO_LARGE_MESSAGE);
    if (this.room !== null) {
      const stale = this.room.bridgeBehind || this.room.state === "failed";
      this.dropRoom(true);
      if (stale) this.services.rooms.rejoin(ref);
    }
    this.background.reset();
    this.patienceTimedOut = false;
    this.behind = this.behindFromSave = false;
    this.announce = true;
    this.join.prepareResume(this.services.connections, ref);
    if (!this.services.rooms.hasActive(ref) && this.services.rooms.activeCount >= PRESSURE_ROOM_THRESHOLD) evictForNewRoom(this.registry.allEditors(), this.path, () => this.services.rooms.activeCount);
    const editable = (this.leads() || this.renamedWhileTyping) && !this.mayOnlyRead && (options.reconnecting === true || typesWhileJoining(this.services, this.path, this.view.state.doc.length === 0));
    this.join.enterJoining(this.preLoadDoc ?? (editable ? this.view.state.doc.toString() : null));
    this.preLoadDoc = null;
    this.joinRoom(this.services.rooms.acquire(ref));
    this.waitForRoom();
    this.moveTo("joining", editable);
    this.background.changed();
    later(() => this.roomChanged());
  }

  private disconnect(): void {
    this.renames.interrupted();
    this.background.reset();
    this.liveRemote.cancel();
    this.resetRuntime();
    this.dropRoom(true);
    this.services.cameIn(this.path, null);
    this.clearReadOnly();
    this.moveTo("local");
  }

  private joinRoom(room: Room): void {
    this.room = room;
    this.rebinds = 0;
    this.startCarets(room);
    this.stops.push(room.subscribe(() => this.roomChanged()));
    this.stops.push(room.onBridgeRefused((why) => this.textPutBack(why)));
  }

  private dropRoom(now: boolean): void {
    this.deferredRemote = null;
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
    if (this.destroyed || !room || this.leafLoad.active) return;
    if (room.successor) return this.follow(room.successor);
    if (!this.localFallback || room.state === "ready") this.keepToAccess(room);
    if (room.stopped) {
      this.clearLocalHold();
      this.localFallback = false;
      return this.halt(room.stopped);
    }
    if (room.bridgeBehind) {
      if (this.deferredRemote !== null && this.leads()) this.handleDeferredRemote(() => this.review.open, () => this.finishDeferredRemote(), () => { this.waitForRoom(); this.bindIfReady(); });
      else if (!this.resolvingRemote && !this.join.hasResolved && this.deferredRemote === null && room.state !== "connecting" && (this.phase === "live" || (this.phase === "joining" && !room.bindable && !this.review.open))) {
        if (this.services.remoteBranchState) void this.liveRemote.check();
        else this.markBehind();
      }
    } else if (this.behind && !this.behindFromSave) {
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

  private halt(why: Stop): void {
    this.clearPatience();
    this.unbind();
    if (this.left) return;
    if (why === "diverged") this.lock(SAID.diverged(this.services.stayOn?.() !== false));
    else if (why === "deleted") this.deletedOnSpecgit();
    else this.block(TOO_LARGE_MESSAGE);
  }

  private deletedByStay(path: string): boolean {
    if (path !== this.path || this.ref === null || !this.showsItsNote()) return false;
    if (this.documentDeleted) return true;
    for (const editor of this.registry.editorsOf(this.path)) {
      editor.liveRemote.cancel();
      editor.background.reset();
      editor.resetRuntime();
      editor.dropRoom(true);
    }
    this.deletedOnSpecgit(true);
    return true;
  }

  private deletedOnSpecgit(nothingTyped = false): void {
    if (!nothingTyped) this.flushBufferedForReview();
    const text = this.view.state.doc.toString();
    const typed = !nothingTyped && this.takenText !== null && text !== this.takenText;
    const edited = !nothingTyped && (typed || this.locallyEdited);
    const deletedAt = this.room?.deletedAt;
    this.services.onDeleted?.(this.path, text, { typed, edited, ...(deletedAt === undefined ? {} : { deletedAt }) });
    for (const editor of this.registry.editorsOf(this.path)) editor.markDeleted();
    this.holdAll("locked");
    notifyDeletedOnSpecgit(this.services, this.told, this.path, text, typed);
  }

  recoverDeleted(): void {
    if (!this.documentDeleted && !(this.phase === "locked" && this.room?.stopped === "deleted")) return;
    const ref = this.ref;
    this.resetRuntime();
    if (ref) RoomPool.dropFor(ref);
    this.takenText = this.answered = this.preLoadDoc = null;
    this.join.forget();
    if (this.documentDeleted) {
      this.documentDeleted = false;
      this.view.dispatch({ effects: [setDeleted.of(false)] });
    }
    if (ref) this.enter(ref);
    else this.moveTo("local");
  }
  tryTyping(): void {
    const now = Date.now();
    const docRepo = this.ref?.repo ?? this.services.documentFor(this.path)?.repo;
    const words = this.told.typingWaits(this.path, now)
      ? null
      : typingWords({
          phase: this.phase,
          deleted: this.documentDeleted,
          editable: this.joiningEditable,
          readerOnly: this.mayOnlyRead,
          buffered: this.joiningBuffer.isBuffering,
          copyKept: () => {
            if (!this.services.bases.intact(this.path)) return false;
            const read = this.services.bases.read(this.path);
            return read.status === "found" && (!docRepo || baseBelongsToRepo(read.base, docRepo));
          },
        });
    if (words !== null && !(words === SAID.joiningKept && this.renames.awaits(this.path)) && this.told.typingDue(this.path, now)) this.services.notify(words);
  }
  private meet(): void {
    if (this.destroyed || !this.room || !this.showsItsNote()) return;
    if (!this.room.bridgeHere) return this.pause();
    this.bindIfReady();
  }

  private follow(next: Room): void {
    const wasFallback = this.localFallback;
    const wasLive = this.phase === "live";
    const keepResolved = this.join.hasResolved;
    this.review.withdraw();
    this.resetRuntime(true);
    const key = this.ref ? docKey(this.ref) : null;
    const agreed = this.binding && this.room ? (this.room.vouched ?? "") : null;
    const keepEditable = this.deferredRemote === null && (this.leads() || (isBeingRenamed(this.path) && !this.view.state.readOnly)) && !this.mayOnlyRead && !next.readOnly && (wasLive || keepResolved || (this.phase === "joining" && this.joiningEditable && agreed === null && typesWhileJoining(this.services, this.path, this.view.state.doc.length === 0)));
    if (agreed !== null && agreed !== "" && this.path !== "") this.services.roomAcked?.(this.path, agreed, true);
    this.takenText = this.room ? (this.room.vouched ?? this.room.text.toJSON()) : null;
    const leaving = this.room?.steps ?? null;
    if (key !== null && this.services.ownRestarts.pending(key)) this.join.cutOffEither((room) => this.ownStep(key, leaving, room), agreed);
    else if (agreed !== null) this.join.cutOff(agreed, true, this.room?.localEdited ? this.room.joinedAt : null);
    this.unbind();
    this.stops.splice(0).forEach((stop) => stop());
    this.carets?.destroy();
    if (keepEditable) this.join.enterJoining(this.view.state.doc.toString());
    this.joinRoom(next);
    if (this.joiningBuffer.isComposing) this.deferComposedFollow(() => this.review.open, () => this.finishDeferredRemote(), () => { this.waitForRoom(); this.bindIfReady(); });
    else this.waitForRoom();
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

  private lostFrom: { path: string; base: string } | null = null;

  private bindIfReady(): void {
    const room = this.room;
    if (this.destroyed || !room?.bindable || this.left || this.binding || this.review.open || this.leafLoad.active || !this.showsItsNote()) return;
    if (!this.leads()) return this.bindToLead(room);
    if (this.deferredRemote !== null) return void this.handleDeferredRemote(() => this.review.open, () => this.finishDeferredRemote(), () => { this.waitForRoom(); this.bindIfReady(); });
    if (room.bridgeBehind && !room.readOnly && !this.mayOnlyRead) this.flushBufferedKeepingCapture();
    const outcome = this.join.meet(this.view.state.doc.toString(), room);
    switch (outcome.kind) {
      case "wait": return;
      case "behind": return this.markBehind();
      case "lock": return this.lock(outcome.why);
      case "block": return this.block(outcome.why);
      case "apart": return this.stayLocal(outcome.why);
      case "retire": return this.retireLocal();
      case "review":
        if (this.flushBufferedForReview()) return this.bindIfReady();
        return void this.chooseWhatToKeep(outcome);
      case "bind": {
        const reconciled = this.reconcileBufferedForBind(room, outcome, () => this.bindIfReady());
        if (reconciled.kind === "wait") return;
        if (reconciled.kind === "review") return void this.chooseWhatToKeep(reconciled.outcome);
        this.bindTo(room, reconciled.text, outcome.notice, outcome.kept || reconciled.mergedBuffer, outcome.git, outcome.base, outcome.fromRemote === true && !reconciled.mergedBuffer, reconciled.selection);
        if (outcome.remoteSynced && this.ref) this.saveRemoteResolution(room, this.path, this.ref, reconciled.text, outcome.base, outcome.fromRemote === true && !room.bridgeBehind && !reconciled.mergedBuffer);
        return;
      }
    }
  }

  private bindTo(room: Room, text: string, notice: string | null, kept = false, git?: string | null, base: string | null = null, fromRemote = false, selection?: SelectionRange): void {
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
    const binding = Binding.bind(this.view, room, (base) => later(() => this.lost(binding, base)), text, createLinkSink(this.services, () => this.path), this.filePath || this.path, this.preferredEol(), rowRescueNotice(this.services, () => this.path));
    this.binding = binding;
    this.applySelection(selection);
    this.lostFrom = null;
    const written = toLf(this.view.state.doc.toString());
    room.noteBound(written);
    if (room.localEdited) this.services.roomWrote?.(this.path, null);
    else if (toLf(before) !== written) this.services.roomWrote?.(this.path, written);
    this.join.bound();
    const liveBeforeRename = this.renames.bound(this.ref, this.path);
    if (this.answered !== null) this.services.ownRestarts.settle(this.answered.key, this.answered.steps, true);
    this.answered = null;
    this.moveTo("live");
    this.services.joined?.(this.path);
    if (notice !== null) this.services.notify(notice);
    if (this.announce) {
      this.announce = false;
      announceCameIn(this.services, this.path, this.ref, before, written, kept, git, roomBefore, () => !this.destroyed && this.binding === binding, liveBeforeRename);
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
    if (this.flushBufferedForReview()) {
      if (outcome.other === "github") later(() => void this.liveRemote.check());
      else this.bindIfReady();
      return;
    }
    this.joiningBuffer.stopCapture();
    if (this.services.isModalBusy?.(this.path)) return this.retireLocal();
    for (const editor of this.registry.editorsOf(this.path)) { editor.clearLocalHold(); editor.localFallback = false; }
    this.choosing = outcome.other === "github" ? "github" : "live";
    this.setAll("joining");
    for (const editor of this.registry.editorsOf(this.path)) editor.clearPatience();
    if (outcome.other === "github") this.services.notify(SAID.changedInBoth(noteName(this.path)), this.path);
    const startRoom = this.room;
    let verdict: Awaited<ReturnType<Review["ask"]>>;
    try { verdict = await this.review.ask(outcome); } finally { this.choosing = "none"; }
    const room = this.room;
    if (verdict === "blocked") return ((this.deferredRemote = null), this.retireLocal());
    if (verdict === "withdrawn" || !room) return ((!room || room === startRoom) && (this.deferredRemote = null), this.report());
    if (verdict === "closed") return ((this.deferredRemote = null), this.stayLocal(SAID.declined(this.services.stayOn?.() !== false), this.services.stayOn?.() !== false));
    if (outcome.other === "github" && this.ref) {
      this.behind = this.behindFromSave = false;
      const applied = this.applyRemoteResolution(room, verdict.applied, null, outcome.base, false);
      this.saveRemoteResolution(room, this.path, this.ref, applied, outcome.base, false, true);
      return;
    }
    if (this.deferredRemote !== null) return this.finishDeferredRemote(verdict.applied);
    this.bindTo(room, verdict.applied, null, false, undefined, outcome.base);
  }

  private saveRemoteResolution(room: Room, path: string, ref: DocumentRef, text: string, base: string | null, bestEffort = false, chosen = false): void {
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
      .catch((error: unknown) => {
        this.resolvingRemote = false;
        if (bestEffort || this.destroyed || this.room !== room) return;
        this.markBehind(true);
        if (chosen) this.services.notify(choiceFailureNotice(error, noteName(path)), path);
      });
  }

  private finishDeferredRemote(chosenText?: string): void {
    const room = this.room;
    if (!room || this.destroyed) return;
    const settled = chosenText === undefined ? this.resolveDeferredRemote(room) : this.resolveDeferredAfterLiveChoice(room, chosenText);
    if (!settled) return;
    if (settled.kind === "bind") return this.bindIfReady();
    if (settled.kind === "review") return void this.chooseWhatToKeep(settled.outcome);
    const applied = this.applyRemoteResolution(room, settled.text, settled.notice, settled.base, settled.fromRemote, settled.selection);
    if (!settled.fromRemote && this.ref) this.saveRemoteResolution(room, this.path, this.ref, applied, settled.base);
  }
  private applyRemoteResolution(room: Room, text: string, notice: string | null, base: string | null, fromRemote: boolean, selection?: SelectionRange): string {
    if (this.deferRemoteIfComposingConflict(room, text, notice, base, fromRemote, () => this.finishDeferredRemote())) return text;
    if (room.bindable && (!room.bridgeBehind || fromRemote || !this.services.saveResolved)) {
      this.bindTo(room, text, notice, false, undefined, base, fromRemote, this.composingSelectionFor(text, selection));
      return this.syncResolvedDoc();
    }
    const actual = this.writeResolvedView(text, selection);
    if (notice !== null) this.services.notify(notice);
    this.behind = this.behindFromSave = false;
    this.moveTo("joining");
    this.waitForRoom();
    return actual;
  }

  private markBehind(fromSave = false): void {
    this.deferredRemote = null;
    this.behind = true;
    if (fromSave) this.behindFromSave = true;
    this.clearPatience();
    this.unbind();
    this.moveTo("offline");
  }

  private conflictResolved(path: string, text?: string, base?: string | null): void {
    if (this.destroyed || !this.ref || this.path !== path || this.resolvingRemote) return;
    const needsRecovery =
      this.behind ||
      this.phase === "offline" ||
      (this.room !== null && (this.room.bridgeBehind || this.room.state === "failed" || (this.phase === "joining" && !this.binding)));
    if (!needsRecovery) return;
    this.behind = this.behindFromSave = false;
    if (!this.leads()) {
      if (this.room === null && this.services.connections.wants(this.ref)) this.connect(this.ref, { reconnecting: true });
      return;
    }
    if (this.binding) this.unbind();
    const resolvedText = text ?? this.view.state.doc.toString();
    const resolvedBase = base ?? resolvedText;
    if (text !== undefined) {
      const cur = this.view.state.doc.toString();
      if (toLf(cur) !== toLf(text)) {
        this.view.dispatch({ changes: { from: 0, to: cur.length, insert: text }, annotations: ROOM_CHANGE });
      }
      this.locallyEdited = false;
    }
    this.join.resolveWith(resolvedText, resolvedBase);
      if (this.room === null) {
        if (this.services.connections.wants(this.ref)) { this.connect(this.ref, { reconnecting: true }); this.join.resolveWith(resolvedText, resolvedBase); }
        return;
      }
    if (this.room.bridgeBehind || this.room.state === "failed" || this.room.stopped !== null) {
      this.services.rooms.rejoin(this.ref);
      return;
    }
    this.moveTo("joining", !this.mayOnlyRead && !this.room.readOnly);
    this.waitForRoom();
    if (this.room.state === "ready" && this.room.bindable) later(() => this.meet());
    else this.room.nudgeBridge(true);
  }

  private stayLocal(why: string, asked = false): void {
    this.clearPatience();
    if (this.ref && asked) this.services.connections.leaveAsked(this.ref);
    else if (this.ref) this.services.connections.choose(this.ref, false, false);
    this.services.notify(why);
  }

  private bindToLead(room: Room): void {
    const lead = this.registry.editorsOf(this.path)[0];
    if (!lead?.binding) {
      if (this.localFallback) return;
      const next = lead && lead.phase !== "off" && lead.phase !== "local" ? lead.phase : "joining";
      this.moveTo(next, this.joiningEditable);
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
      lostFrom: this.lostFrom?.path === this.path ? this.lostFrom.base : null,
      locallyEdited: this.locallyEdited,
      peerOwnWrites: peers.filter((editor) => editor !== this).map((editor) => editor.ownWrites),
    });
    if (plan.kind === "merge") {
      room.markLocalEdit();
      this.services.roomWrote?.(this.path, null);
      seedAuthoredLinks(this.services, this.path, followerText, roomText, plan.base, undefined, plan.kept);
      const binding = Binding.bind(this.view, room, (base) => later(() => this.lost(binding, base)), plan.kept, createLinkSink(this.services, () => this.path), this.filePath || this.path, this.preferredEol(), rowRescueNotice(this.services, () => this.path));
      this.binding = binding;
      if (plan.both > 0) this.services.notify(SAID.followerKeptBoth, this.path);
    } else {
      if (plan.replaced) this.services.notify(SAID.followerReplaced, this.path);
      const binding = Binding.follow(this.view, room, (base) => later(() => this.lost(binding, base)), createLinkSink(this.services, () => this.path), this.filePath || this.path, this.preferredEol(), rowRescueNotice(this.services, () => this.path));
      this.binding = binding;
    }
    this.pausedFromLive = false;
    this.locallyEdited = false;
    this.lostFrom = null;
    this.join.bound();
    this.renames.bound(this.ref, this.path);
    this.moveTo("live");
  }

  private lost(from: Binding, base: string | undefined): void {
    if (this.destroyed || !this.room || this.binding !== from) return;
    this.join.cutOff(base ?? this.room.vouched ?? "", false);
    this.binding = null;
    this.lostFrom = base === undefined ? null : { path: this.path, base };
    if (++this.rebinds > MAX_REBINDS) return this.block(SAID.outOfStep(this.services.stayOn?.() !== false));
    this.bindIfReady();
  }

  private saved(): void {
    if (this.leafLoad.active) return;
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

  private placeAt(to: string): void {
    const from = this.path;
    if (this.leafLoad.active) {
      if (from !== to) {
        this.path = to;
        this.syncFilePath();
        this.leafLoad.retarget(this.file, to);
      }
      return;
    }
    const next = this.services.documentFor(to), current = this.ref ?? (from === to ? this.renames.heldAt(from) : null);
    if (current && next && next.repo === current.repo && next.path === current.path) {
      if (from === to) {
        if (this.room?.gone === true) {
          this.disconnect();
          this.matchChoice();
        } else if (this.phase === "local" && this.isPausedOffline() !== this.lastReportedPaused) this.report();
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
    const live = !held && this.binding !== null && this.phase === "live" ? this.room : null;
    const priorBase = held ? held.base : live ? live.text.toJSON() : (this.session?.recorded ?? this.room?.vouched ?? this.session?.boundBase ?? this.takenText);
    const sureBase = held ? held.sure : live ? live.acknowledgedText : priorBase;
    const oldRoom = held ? held.room : (oldRoomOf(this.room)?.update ?? null);
    const lf = (text: string | null): string | null => (text === null ? null : toLf(text));
    if (old && priorBase !== null) this.renames.remember(old, toLf(sureBase ?? priorBase));
    this.renamedWhileTyping = from !== to && !this.view.state.readOnly;
    if (from !== to) this.renames.renamed(from, to, this.phase === "live" && !device.away);
    if (from !== to) this.tellOtherPanes();
    this.leave(true);
    if (old) RoomPool.dropFor(old);
    this.resetDocument();
    const remembered = next ? this.renames.recall(next) : null;
    if (next && remembered !== null) { this.join.cutOff(remembered, false); RoomPool.keepFor(next); }
    if (old && from !== to) this.services.connections.move(old, next?.repo === old.repo ? next : null, { preserveLive: wasLive });
    if (from !== to) {
      if (next !== null && (!old || next.repo === old.repo)) this.services.bases.move(from, to);
      else this.services.bases.forget(from);
    }
    if (from !== to) this.services.ownLinks?.moved(from, to);
    this.path = to;
    this.syncFilePath();
    this.moveTo("off");
    const seamless = (): boolean => wasLive && next !== null && old !== null && next.repo === old.repo && this.services.stayOn?.() === true && !this.services.connections.isDisconnected(next);
    if (next && wasLive && old?.repo === next.repo && this.services.renameOutcome) {
      this.services.report(from, null);
      this.moveTo("joining", true);
      const moving: Held = { path: to, ref: next, base: lf(priorBase), sure: lf(sureBase), room: oldRoom, waiting: held?.waiting ?? null };
      this.renames.hold(from, moving, (at) => this.services.renameOutcome?.(at) ?? null, (moved) => {
        if (this.destroyed || this.ref !== null || this.path !== to || this.phase === "off") return;
        if (moved && oldRoom) this.services.rooms.carry(next, oldRoom);
        this.settlesAt = Date.now() + RENAME_SETTLES_MS;
        this.enter(next, seamless(), moved ? moving : null);
      });
    }
    else if (next) this.enter(next, seamless());
  }
  private deleted(path: string): void {
    if (path !== this.path) return;
    this.joiningBuffer.discard();
    this.leafLoad.cancel();
    this.renames.clear();
    const old = this.ref;
    this.leave(true);
    if (old) { RoomPool.dropFor(old); this.services.connections.forget(old); }
    this.services.ownLinks?.forget(path);
    this.moveTo("off");
  }
}
