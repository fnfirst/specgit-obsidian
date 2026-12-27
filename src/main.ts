import { Platform, Plugin } from "obsidian";
import { registerMark } from "./brand/register";
import { SpecgitAccount } from "./account";
import { addAuthCommands, obsidianTransport, setUpAuth } from "./auth";
import { SignedInCache } from "./auth/signed-in";
import { noteBranch, readNoteBranchesFrom } from "./auth/note-branch";
import { ObsidianBaseWriters } from "./base-live/obsidian-writers";
import { Board } from "./board";
import { SpecgitApi } from "./api";
import { obsidianDialogs } from "./changes/dialogs";
import { bindLocalNewModel, deferDuringUntitled, isNameHeldFor, forgetFreshUntitled, forgetFreshUntitledIf, forgetLocallyCreated, isFreshUntitled, isLocallyCreated, isUntitledPath, onFreshUntitledCreate, trackFreshLocalNotes } from "./changes/local-new";
import { listRepository } from "./changes/mirror-listing";
import { OwnLinks } from "./changes/own-links";
import { setUpChanges } from "./changes/setup";
import { pageSignals, setUpComments } from "./comments/setup";
import { setUpEvents } from "./events/setup";
import { pendingMoveHooks, setUpStay, type StayHandle } from "./stay/setup";
import { type Draft, follows } from "./stay/draft-state";
import { Connections, disconnectedStore } from "./connect/connections";
import { keepQuestionsShown } from "./connect/kept-questions";
import { LiveDraftChoices, writeVaultResolved } from "./connect/live-draft-choice";
import { createOfflineLocalRenames } from "./connect/offline-local-rename";
import { launchHeldFor } from "./connect/launch-held";
import { connectPressed, ensureOpen, setUpConnect } from "./connect/setup";
import { followSignIn, watchConnection } from "./connect/watch";
import { setUpNameHint } from "./changes/name-hint";
import { setUpNoteBar } from "./changes/note-bar-setup";
import type { Shown } from "./disk/regions";
import { baseBelongsToRepo } from "./disk/bases";
import { GitBases } from "./disk/git-bases";
import { stripBom, toLf } from "./disk/line-endings";
import { diskPath } from "./disk/vault";
import { noteUrl, openExternalUrl } from "./links";
import { ReadingBars } from "./cursors/reading";
import { liveEditor } from "./editor/extension";
import { OpenDeletedMarks } from "./editor/registry";
import { REVIEW_BLOCKED } from "./editor/services";
import { RemoteBranchTracker } from "./editor/resume-branch";
import { isPathVisibleInWorkspace, VisibilityReport } from "./editor/visibility";
import { docKey, documentFor, type DocumentRef, fileFor, isRepoName, normalizeFolder, placeKeyOf, placeOf, knownRepoOf, withRepoFolder } from "./mapping";
import { applyMappingUpdate, learners, leaveRepo, type Mapping, RepoSwitchGate, shouldPreparePlaceSwitch } from "./mapping-switch";
import { setUpOnboard } from "./onboard/setup";
import { setUpPick } from "./pick/setup";
import { ConnectionLifecycle } from "./network/lifecycle";
import { SocketPool } from "./network/sockets";
import { setUpRenames } from "./editor/renames";
import { clearNotices, setAwareNotices, setNoticeStatusHandler, showNotice, showNoticeWithAction, showNoticeWithActions } from "./notices";
import { chooseWhatToKeep, showChanges } from "./review/modals";
import { closeMenus } from "./brand/menu";
import { closeDialogs } from "./brand/modal";
import { openOnFirstRun } from "./panel/first-run";
import { reportCameIn } from "./panel/model";
import type { PanelHandle } from "./panel/setup";
import { setUpReport } from "./report/setup";
import { gitBlobShaOfText } from "./changes/blob-sha";
import { createRemoteDeletedCoordinator, RemoteDeletedStore } from "./remote-deleted";
import { outdatedRooms, PLUGIN_OUTDATED_BANNER } from "./room/outdated";
import { OwnRestarts } from "./room/own-restarts";
import { RoomPool } from "./room/pool";
import { hocuspocusTransport } from "./room/transport";
import { DEFAULT_SETTINGS, DeviceSettings, identityFrom, readSettings, sameStayPlace, type Settings, type SettingsHost, SpecgitSettingTab, type StayPlace, stayPlaceOf, withoutDeviceSettings } from "./settings";
import { Signal } from "./signal";
import { isRetiredOnGitHub, type NotePhase, StatusBoard, wordFor } from "./status";
import { showStatusBar } from "./status-bar";
import { GithubStatusTracker } from "./status/github-status";
import { isChooseOrModalBusy, isPathSettling, withNestedModal } from "./status/op-wiring";
import { customServerQuestion, STAY_PAUSED_NOTICE, stayPausedReplaced } from "./stay/words";
import { UpdateNotice } from "./update-notice";
import { type OperationLedger } from "./shared/review-flow";

export default class SpecgitPlugin extends Plugin implements SettingsHost {
  config: Settings = DEFAULT_SETTINGS;
  private stay: StayHandle | null = null;
  private account: SpecgitAccount | null = null;
  private connections: Connections | null = null;
  private rooms: RoomPool | null = null;
  private teardownTransport: (() => void) | null = null;
  private device = new DeviceSettings({ load: () => null, save: () => undefined });
  private readonly settingsSaved = new Signal();
  private pickerSwitchFenced = false;
  private pendingStayOfferAfterPicker = false;
  private readonly repoSwitch = new RepoSwitchGate();
  private lastSavedPlace: string | null = null;
  private leaveRepo: (repo: string, startedOver: boolean) => void = () => undefined;
  private preparePlaceSwitch: (() => Promise<void>) | null = null;

  override async onload(): Promise<void> {
    this.device = new DeviceSettings({ load: (key) => this.app.loadLocalStorage(key) as unknown, save: (key, value) => this.app.saveLocalStorage(key, value) });
    this.config = { ...readSettings(await this.loadData()), ...this.device.read() };
    readNoteBranchesFrom((repo) => knownRepoOf(this.config, repo)?.branch);
    if (isRepoName(this.config.repo)) {
      this.config.repoFolders = withRepoFolder(this.config.repoFolders, this.config.repo, this.config.folder, this.config.server);
    }
    let stayPaused = false;
    if (this.config.stayConnected) {
      const current = stayPlaceOf(this.config);
      const placed = this.device.readStayPlace();
      if (placed === null) {
        if (isRepoName(this.config.repo)) this.device.writeStayPlace(current);
      } else if (!sameStayPlace(placed, current)) {
        this.config.stayConnected = false;
        this.device.write(this.config);
        stayPaused = true;
      }
    }
    registerMark();
    trackFreshLocalNotes(this);
    if (stayPaused) showNotice(STAY_PAUSED_NOTICE, true);

    const ownRestarts = new OwnRestarts(undefined, { load: (key) => this.app.loadLocalStorage(key) as unknown, save: (key, value) => this.app.saveLocalStorage(key, value) });
    const ownLinks = new OwnLinks();
    let pluginOutdated = false;
    const handleOutdated = (): void => {
      if (pluginOutdated) return;
      pluginOutdated = true;
      outdatedRooms.markAll(PLUGIN_OUTDATED_BANNER);
      showNotice(PLUGIN_OUTDATED_BANNER, true);
      this.stay?.settingsChanged();
    };
    let askCustomServer: ((host: string) => Promise<boolean>) | null = null;
    const visibility: VisibilityReport = new VisibilityReport(this.app, () => this.config, () => rooms, () => tokens);
    const { auth, tokens, gitCopy, roomPeople, binary, signIn, unkeptSessionEnded } = setUpAuth(this, {
      server: this.config.server,
      pendingSteps: (doc) => ownRestarts.asking(docKey(doc)),
      onOutdated: handleOutdated,
      visibleOf: (doc) => visibility.visibleOf(doc), onEvicted: (names) => rooms.evictedByServer(names), heldOf: () => visibility.held(),
      confirmServer: async (host) => {
        if (this.device.isTrustedServer(host)) return true;
        if (!askCustomServer) return false;
        const ok = await askCustomServer(host);
        if (ok) this.device.trustServer(host);
        return ok;
      },
    });
    addAuthCommands(this, { auth, signIn });
    if (!auth.isSignedIn() && (this.config.login !== "" || this.config.displayName !== "" || this.config.avatarUrl !== "")) {
      this.config.login = "";
      this.config.displayName = "";
      this.config.avatarUrl = "";
      this.device.write(this.config);
    }
    const account = new SpecgitAccount(auth, signIn, this);
    this.account = account;
    const signedInCache = new SignedInCache(() => auth.isSignedIn());
    const isSignedIn = (): boolean => signedInCache.isSignedIn();
    this.register(auth.onChange(() => signedInCache.invalidate()));

    const sockets = new SocketPool();
    let clearChosenOn = (_doc: DocumentRef): void => undefined;
    const backgroundParked = new Set<string>();
    let wasRecentlyClosedDraft = (_doc: DocumentRef): boolean => false;
    let hasOpenDraftFor = (_doc: DocumentRef): boolean => false;
    let clearRecentlyClosedDraft = (_doc: DocumentRef): void => undefined;
    const rooms = new RoomPool(
      hocuspocusTransport(sockets, tokens, Date.now, (ref) => visibility.isActive(ref)),
      () => identityFrom(this.config),
      (note) => { tokens.leave(note); if (!backgroundParked.delete(docKey(note)) && this.config.stayConnected && !rooms.hasActive(note)) clearChosenOn(note); rooms.retryFull(); },
      tokens,
      Date.now,
      (ref) => visibility.isActive(ref),
      (ref) => wasRecentlyClosedDraft(ref),
      { hasOpenDraft: (ref) => hasOpenDraftFor(ref), onCreatedClosed: (ref) => clearRecentlyClosedDraft(ref) },
    );
    this.rooms = rooms;
    for (const event of visibility.watch()) this.registerEvent(event);
    const board = new StatusBoard();
    const cameIn = new Board<Shown[]>();
    const deferredNew = new Map<string, string>();
    let isDeferredLocalNew = (_doc: DocumentRef): boolean => false;
    let isDeferredTeammateDraft = (_doc: DocumentRef): boolean => false;
    let isLaunchHeld = (_path: string, _parked?: boolean): boolean => false;
    let hasPendingDraftChoice = (_doc: DocumentRef): boolean => false;
    let changesPathFor = (doc: DocumentRef): string => doc.path;
    let changesModel: () => Parameters<typeof createRemoteDeletedCoordinator>[0]["model"] extends () => infer M ? M : never = () => undefined;
    const editorDeletedClearedListeners = new Set<(path: string) => void>();
    const openDeleted = new OpenDeletedMarks();
    const remoteDeleted = new RemoteDeletedStore({ load: (key) => this.app.loadLocalStorage(key) as unknown, save: (key, value) => this.app.saveLocalStorage(key, value) });
    const currentPlace = (): string => placeKeyOf(this.config);
    this.lastSavedPlace = currentPlace();
    let onRemoteDeletedUpdated = (): void => undefined;
    const deletedDocs = createRemoteDeletedCoordinator({
      store: remoteDeleted,
      place: currentPlace,
      boardStatus: (path) => board.get(path),
      model: () => changesModel(),
      statOf: (path) => this.app.vault.getFileByPath(path)?.stat,
      stayDeletedAt: (path) => this.stay?.deletedAt(path) ?? null,
      stayRestored: (path) => this.stay?.restored(path),
      hashOfText: (text) => gitBlobShaOfText(stripBom(toLf(text)), hashAlgorithmOf()),
      onCleared: (path) => editorDeletedClearedListeners.forEach((listener) => listener(path)),
      onUpdated: () => onRemoteDeletedUpdated(),
    });
    const isRemoteDeletedPath = deletedDocs.isDeleted;
    const connections = new Connections((doc, parked) => isSignedIn() && this.config.stayConnected && !isDeferredLocalNew(doc) && !isDeferredTeammateDraft(doc) && !isRemoteDeletedPath(changesPathFor(doc)) && !deletedDocs.hasPendingCreateOver(changesPathFor(doc)) && !hasPendingDraftChoice(doc) && !isLaunchHeld(changesPathFor(doc), parked), disconnectedStore(this.app));
    clearChosenOn = (doc) => connections.clearChosenOn(doc);
    this.connections = connections;
    const disk = diskPath(this.app);
    const offlineRenames = createOfflineLocalRenames({ app: this.app, config: () => this.config, place: currentPlace, connections, bases: disk.bases, notify: showNotice });
    let clearFreshSent = (_path: string): void => undefined;
    let pendingOffPersist = false;
    const flushFreshUntitledPersist = deferDuringUntitled(this, () => {
      if (pendingOffPersist) {
        pendingOffPersist = false;
        connections.persistOff();
      }
      disk.bases.flushForgets();
    });
    this.register(
      onFreshUntitledCreate(this, (path) => {
        const doc = documentFor(this.config, path);
        if (doc && connections.forget(doc, { deferSave: true })) pendingOffPersist = true;
        disk.bases.forgetDeferred(path);
        clearFreshSent(path);
        ownLinks.forget(path);
        if (cameIn.get(path) !== undefined) cameIn.set(path, null);
        flushFreshUntitledPersist();
      }),
    );
    const gitBases = new GitBases({
      bases: disk.bases,
      vault: disk.vault,
      documentFor: (path) => documentFor(this.config, path),
      gitCopy: (doc) => gitCopy.read(doc),
      signedIn: isSignedIn,
      repoSha: (path) => repoShaOf(path),
    });
    this.register(gitBases.watch());
    this.teardownTransport = () => {
      this.teardownTransport = null;
      rooms.destroy();
      sockets.destroy();
    };
    this.register(() => this.teardownTransport?.());

    let repoShaOf = (_path: string): string | null => null;
    let hashAlgorithmOf = (): "sha1" | "sha256" => "sha1";
    let isLocalOnlyNew = (_path: string): boolean => false;
    let isRetiredPublished = (_path: string): boolean => false;
    let isKnownPublished = (_path: string): boolean => false;
    let canTypeWhileJoining = (_path: string, _emptyDoc = false): boolean => false;
    let mainMoved = (_path: string): boolean => false;
    let draftBy = (_path: string): Promise<string | null> => Promise.resolve(null);
    let liveJoined = (_path: string): void => undefined;
    let sentBase = (_path: string, _doc: DocumentRef, _since?: number, _signal?: AbortSignal): Promise<string | null> | null => null;
    let readReviewStatus = (_doc: DocumentRef, _signal?: AbortSignal): Promise<import("./review/review-api").ReviewStatus | null> => Promise.resolve(null);
    let liveDraftChoices: LiveDraftChoices | null = null;
    let hasConflictChoice = (_path: string): boolean => false;
    const conflictChoiceListeners = new Set<() => void>();
    const editorConflictResolvedListeners = new Set<(path: string, text?: string, base?: string | null) => void>();
    const operationsListeners = new Set<() => void>();
    const remoteBranch = new RemoteBranchTracker({
      reviewStatus: (doc, signal) => readReviewStatus(doc, signal),
      readBranchFile: (doc, branch, signal) => gitCopy.readBranchFile(doc, branch, signal),
      readBlob: (doc, sha, signal) => gitCopy.readBlob(doc, sha, signal),
    });
    let deletedOnMain = (_path: string): boolean => false;
    let checkConnected = (): Promise<void> => Promise.resolve();
    let unsent = (): Promise<number | null> => Promise.resolve(null);
    let isSwitchFenced = (): boolean => this.pickerSwitchFenced;
    let notifyDefaultsChanged = (): void => undefined;
    let operationsOf = (): OperationLedger | undefined => undefined;
    const reading = new ReadingBars();
    let panel: PanelHandle | null = null;
    this.registerMarkdownPostProcessor((el, ctx) => reading.process(el, ctx));
    this.register(() => reading.destroy());
    const onLayout = (listener: () => void): (() => void) => {
      const active = this.app.workspace.on("active-leaf-change", listener);
      const layout = this.app.workspace.on("layout-change", listener);
      return () => { this.app.workspace.offref(active); this.app.workspace.offref(layout); };
    };
    this.registerEditorExtension(
      liveEditor({
        reading,
        isLocalOnlyNew: (path) => isLocalOnlyNew(path),
        isNameHeld: (path) => isNameHeldFor(this, path),
        canTypeWhileJoining: (path, emptyDoc) => canTypeWhileJoining(path, emptyDoc),
        isPickerFenced: () => this.pickerSwitchFenced,
        isSwitchFenced: () => isSwitchFenced(),
        onLayout,
        mainMoved: (path) => mainMoved(path),
        documentFor: (path) => documentFor(this.config, path),
        onMapping: (listener) => this.settingsSaved.subscribe(listener),
        rooms,
        connections,
        report: (path, status) => (board.set(path, status), liveDraftChoices?.onStatus(path, status)),
        notify: (message, path) => {
          showNotice(message, false, path !== undefined ? `note:${path}:${message}` : undefined);
          if (path !== undefined) board.markTold(path);
        },
        notifyActions: (message, actions, path, lasting, onDismiss) => {
          const shown = showNoticeWithActions(message, actions, lasting, { pinned: lasting, onDismiss });
          if (path !== undefined) board.markTold(path);
          return shown;
        },
        closeNote: (path) => {
          for (const leaf of this.app.workspace.getLeavesOfType("markdown")) if ((leaf.view as { file?: { path?: string } }).file?.path === path) leaf.detach();
        },
        review: (request) => {
          const doc = request.path ? documentFor(this.config, request.path) : null;
          if (request.path && doc) liveDraftChoices?.captureBase(request.path, doc);
          return withNestedModal(operationsOf(), { kind: "choose", scope: "note", entities: request.path ? [request.path] : [] }, () => chooseWhatToKeep(this.app, request), REVIEW_BLOCKED);
        },
        isModalBusy: (path) => isChooseOrModalBusy(operationsOf(), path),
        isPathSettling: (path) => isPathSettling(operationsOf(), path),
        onOperationsChange: (listener) => { operationsListeners.add(listener); return () => void operationsListeners.delete(listener); },
        draftBy: (path) => draftBy(path),
        joined: (path) => liveJoined(path),
        roomWrote: (path, text) => this.stay?.roomWrote(path, text),
        roomAcked: (path, text, pin) => this.stay?.roomAcked(path, text, pin),
        hasLocalEdit: (path, text) => this.stay?.hasLocalEdit(path, text) === true,
        unchangedCopy: (path, text) => this.stay?.unchangedCopy(path, text) === true,
        sentBase: (path, doc, since, signal) => sentBase(path, doc, since, signal),
        cameIn: (path, shown, words, naming) => reportCameIn({ board: cameIn, isStatusVisible: (p) => panel?.model.isStatusTabVisible(p) === true, notify: (text, onSee) => showNoticeWithAction(text, "See changes", onSee, false, { coalesce: true }), showChanges: (s, context) => showChanges(this.app, s, context) }, path, shown, words, naming),
        openStatus: () => void panel?.reveal("status"),
        gitCopy: (doc, signal) => gitCopy.read(doc, signal),
        gitFile: (doc, signal) => gitCopy.readFile(doc, undefined, signal),
        stayOn: () => this.config.stayConnected,
        signedIn: isSignedIn,
        isVisible: (path) => isPathVisibleInWorkspace(this.app, path),
        onVisibilityChange: onLayout,
        onBackgroundPark: (doc) => void backgroundParked.add(docKey(doc)),
        remoteBranchState: (path, doc, signal, savedSha) => liveDraftChoices?.inspectRemote(path, doc, signal, savedSha) ?? remoteBranch.inspect(doc, signal, savedSha),
        clearRemoteRewritten: (doc) => remoteBranch.clearRewritten(doc),
        forgetRemoteChoice: (doc) => remoteBranch.forgetChoice(doc),
        onRemoteBranchEvent: (listener) => remoteBranch.subscribe(listener),
        saveResolved: (path, doc, text) => liveDraftChoices?.saveResolved(path, doc, text) ?? Promise.resolve(),
        writeResolved: (path, text) => writeVaultResolved(this.app, path, text),
        hasConflictChoice: (path) => hasConflictChoice(path),
        onConflictChoice: (listener) => {
          conflictChoiceListeners.add(listener);
          return () => void conflictChoiceListeners.delete(listener);
        },
        onConflictResolved: (listener) => {
          editorConflictResolvedListeners.add(listener);
          return () => void editorConflictResolvedListeners.delete(listener);
        },
        onDeleted: (path, text, info) => deletedDocs.markDeleted(path, text, info),
        isRemoteDeleted: (path, text) => deletedDocs.isDeletedWithText(path, text),
        onMarkDeleted: openDeleted.subscribe,
        onDeletedCleared: (listener) => {
          editorDeletedClearedListeners.add(listener);
          return () => void editorDeletedClearedListeners.delete(listener);
        },
        isRetiredPublished: (path) => isRetiredPublished(path),
        isKnownPublished: (path) => isKnownPublished(path),
        renameOutcome: (from) => this.stay?.renameOutcome(from) ?? null,
        gitBases,
        ownRestarts,
        ownLinks,
        ...disk,
      }),
    );
    const updates = new UpdateNotice(this);
    this.register(() => updates.stop());
    const api = new SpecgitApi({ server: this.config.server, version: this.manifest.version, auth, transport: obsidianTransport, onOutdated: handleOutdated, onUpdateAvailable: updates.heard });
    const githubStatus = new GithubStatusTracker({ api, signedIn: isSignedIn });
    api.onGithubFastFail = (retryAfterMs) => githubStatus.noteFastFail(retryAfterMs);
    api.onGithubHealthy = () => githubStatus.noteHealthy();
    tokens.onGithubFastFail = api.onGithubFastFail;
    tokens.onGithubHealthy = api.onGithubHealthy;
    this.register(() => githubStatus.dispose());
    const events = setUpEvents(this, { api, repo: () => this.config.repo, signedIn: isSignedIn });
    this.register(this.settingsSaved.subscribe(() => events.settingsChanged()));
    const report = setUpReport(this, {
      api,
      server: () => this.config.server,
      version: this.manifest.version,
      repository: () => this.config.repo,
      signedIn: isSignedIn,
      noteState: () => {
        const path = this.app.workspace.getActiveFile()?.path;
        if (!path || !documentFor(this.config, path)) return null;
        const status = board.get(path);
        return status ? wordFor(status) : "Local";
      },
    });
    const listing = (repo: string) => listRepository(api, repo, (ms) => new Promise((resume) => window.setTimeout(resume, ms)));
    let notifyUpgradeOpened: (() => void) | null = null;
    const dialogs = { ...obsidianDialogs(this.app, (title, description) => report.openForAlert(title, description), () => this.config.server, () => notifyUpgradeOpened?.()), update: updates };
    askCustomServer = (host) => dialogs.confirm({ title: "Sign in", description: customServerQuestion(host), confirmLabel: "Sign in", cancelLabel: "Cancel" });
    const apply = async (mapping: Mapping, options?: { fromLink?: boolean }): Promise<void> => {
      const before = this.config.repo;
      await this.applyMapping(mapping, options);
      if (mapping.repo !== before) void checkConnected();
    };
    const onboarding = setUpOnboard(this, {
      api,
      server: () => this.config.server,
      binary,
      signedIn: () => auth.isSignedIn(),
      signIn,
      isWaiting: () => auth.isWaiting(),
      onAuth: (listener) => auth.onChange(listener),
      apply,
      repoChosen: () => isRepoName(this.config.repo),
    });
    let pickerCopyProgress: { repo: string; done: number; total: number } | null = null;
    const picker = setUpPick(this, {
      api,
      dialogs,
      server: () => this.config.server,
      signedIn: () => auth.isSignedIn(),
      signIn,
      settings: () => this.config,
      apply,
      onboard: () => onboarding.start(),
      unsent: () => unsent(),
      listing,
      copyIn: async (files, skipped) => void (await this.stay?.copyIn(files, skipped)),
      onCopyProgress: (next) => {
        pickerCopyProgress = next;
        panel?.model.update();
      },
      switchFence: (active, applied) => {
        this.pickerSwitchFenced = active;
        if (active) this.pendingStayOfferAfterPicker = false;
        this.stay?.switchChanged();
        if (!active && !applied) this.pendingStayOfferAfterPicker = false;
        if (!active) notifyDefaultsChanged();
      },
      onLinked: () => {
        if (!this.pendingStayOfferAfterPicker) return;
        this.pendingStayOfferAfterPicker = false;
        this.linked();
      },
    });
    this.addSettingTab(new SpecgitSettingTab(this.app, this, account, () => report.open(), picker, updates));
    const lifecycle = new ConnectionLifecycle(() => sockets.sockets(), Platform.isMobile, () => rooms.retryFailed());
    followSignIn({ plugin: this, auth, account, rooms, connections, gitBases, stayConnected: () => this.config.stayConnected });
    watchConnection({ plugin: this, lifecycle, account, onResume: () => signedInCache.invalidate() });

    const signals = pageSignals(this, () => events.connected());
    board.stayOn = () => this.config.stayConnected && isSignedIn();
    board.nameHeld = (path) => isNameHeldFor(this, path);
    const joinsByItself = (path: string, phase: NotePhase): boolean => board.joinsByItself(path, { fresh: isLocalOnlyNew(path) && !isRetiredOnGitHub(changes.model.row(path)?.change.onGitHub), phase, now: Date.now() });
    showStatusBar(this, { board, openPanel: () => void panel?.reveal(), isRemoteDeleted: isRemoteDeletedPath, onRemoteDeleted: (fn) => remoteDeleted.subscribe(fn), joinsByItself });
    const comments = setUpComments(this, {
      server: this.config.server,
      version: this.manifest.version,
      auth,
      documentFor: (path) => documentFor(this.config, path),
      status: board,
      signedIn: isSignedIn,
      stayConnected: () => this.config.stayConnected,
      me: () => ({ login: this.config.login, name: this.config.displayName || null, avatarUrl: this.config.avatarUrl || null }),
      showPanel: () => panel?.reveal("comments"),
      openInSpecgit: (path) => {
        const doc = documentFor(this.config, path);
        if (doc) openExternalUrl(noteUrl(this.config.server, doc), this.config.server);
      },
      dialogs,
      live: () => events.connected(),
      signals,
      rooms,
    });
    this.register(() => comments.hub.setActive(null));
    this.register(
      auth.onChange((event) => {
        if (event.kind === "keeping_changed") return;
        if (event.kind === "signed_in" && !event.over) comments.hub.refresh();
        else if (event.kind === "signed_in" || event.kind === "signed_out") comments.hub.reset();
        if (event.kind === "signed_out") githubStatus.reset();
        if (event.kind === "signed_out" || (event.kind === "signed_in" && event.over)) liveDraftChoices?.reset();
        events.settingsChanged();
      }),
    );

    const baseWriters = new ObsidianBaseWriters(this);
    const changes = setUpChanges(this, {
      api, binary, dialogs, onAuth: (listener) => auth.onChange(listener),
      settings: () => this.config,
      ...learners(() => this.config, () => this.device.write(this.config), (mapping) => this.applyMapping(mapping)),
      bases: disk.bases,
      gitCopy: (doc) => gitCopy.read(doc),
      gitFile: (doc) => gitCopy.readFile(doc),
      renamedTo: (doc) => gitCopy.renamedTo(doc),
      gitBlobs: (repo, commit, files, byBlob) => gitCopy.readBlobs(repo, commit, files, byBlob),
      branchFile: (doc, branch) => gitCopy.readBranchFile(doc, branch),
      gitBlob: (doc, sha, signal) => gitCopy.readBlob(doc, sha, signal),
      signedIn: isSignedIn,
      viewerLogin: () => this.config.login,
      phaseOf: (path) => board.phaseOf(path),
      noteStatus: (path) => board.get(path) ?? null,
      othersHere: (path) => board.get(path)?.others ?? 0,
      ownRestarts,
      server: () => this.config.server,
      openInSpecgit: (path) => {
        const doc = fileFor(this.config, path);
        if (doc) openExternalUrl(noteUrl(this.config.server, doc), this.config.server);
      },
      openComments: (path) => comments.hub.openCount(path),
      deletedOnMain: (path) => deletedOnMain(path),
      isLive: (path) => board.phaseOf(path) === "live",
      live: () => events.connected(),
      signals,
      stayOn: () => this.config.stayConnected,
      joinsByItself: (path, input) => board.joinsByItself(path, input),
      isPaused: (path) => {
        const doc = documentFor(this.config, path, board.basesLive);
        return doc !== null && connections.isPausedOffline(doc, this.config.stayConnected);
      },
      offlineLocalRenames: offlineRenames.port,
      watchRoom: (doc) => rooms.watchRoom(doc),
      stopped: (path) => this.stay?.stopped(path),
      deleted: (path, at) => this.stay?.deletedOnGithub(path, at),
      deletedAt: (path) => deletedDocs.deletedAt(path),
      restored: (path) => deletedDocs.restored(path),
      clearRemoteDeleted: (path, options) => deletedDocs.clear(path, options),
      noteDeletedAt: (path, at) => remoteDeleted.noteCreateOver(currentPlace(), path, at),
      approvedCreateOver: (path) => deletedDocs.approvedCreateOver(path),
      wasDeleted: (doc) => gitCopy.wasDeleted(doc),
      conflictResolved: (path, head, settled) => {
        liveDraftChoices?.forget(path);
        this.stay?.conflictResolved(path, head, settled);
        editorConflictResolvedListeners.forEach((listener) => listener(path, settled?.resolvedText));
      },
      chose: (doc, mine, resolved) => remoteBranch.chose(doc, mine, resolved),
      heldWhy: (path) => this.stay?.heldWhy(path) ?? null, caseHeldPaths: () => this.stay?.caseHeldPaths() ?? [],
      hydratingDraftsCount: () => this.stay?.hydratingDraftsCount() ?? 0,
      stayLooked: () => this.stay?.looked() ?? !this.config.stayConnected,
      copyProgress: () => this.stay?.copyProgress() ?? null,
      isRetiredRenameSource: (path) => this.stay?.isRetiredRenameSource(path) === true,
      isPendingInboundRenameTarget: (path) => this.stay?.isPendingInboundRenameTarget(path) === true,
      ...pendingMoveHooks(() => this.stay),
      isRemoteDeleted: (path) => isRemoteDeletedPath(path),
      isRemoteDeletedEdited: (path) => deletedDocs.isEditedDeleted(path),
      onSavedHeld: (path) => {
        this.stay?.clearHoldFor(path);
        this.stay?.refreshBurstNotice(path);
      },
      join: (path) => joinNote(path),
      addToMyNote: (path) => this.stay?.addToMyNote(path),
      offered: () => this.stay?.offered() ?? [],
      addOffered: () => this.stay?.addOffered(),
      touchNote: (path) => this.stay?.touched(path),
      attachmentProblems: (path, problems) => this.stay?.attachmentProblems(path, problems),
      bringFor: (path, text) => this.stay?.bringFor(path, text) ?? Promise.resolve(),
      copyIn: (files, skipped) => this.stay?.copyIn(files, skipped) ?? Promise.resolve(),
      bringInNewer: (only) => this.stay?.bringInNewer(only) ?? Promise.resolve({ brought: 0, skipped: 0 }),
      bringInDraft: (path) => this.stay?.bringInDraft(path) ?? Promise.resolve({ kind: "none" as const }),
      baseVault: () => this.stay?.baseVault,
      ownLinks,
      githubStatus,
    });
    operationsOf = () => changes.model.operations;
    this.register(changes.model.operations.subscribe(() => operationsListeners.forEach((listener) => listener())));
    notifyUpgradeOpened = changes.noteUpgradeOpened;
    readReviewStatus = (doc, signal) => changes.review.status(doc, signal);
    liveDraftChoices = new LiveDraftChoices({
      app: this.app, documentFor: (path) => documentFor(this.config, path), publishedBranch: noteBranch, stayOn: () => this.config.stayConnected, bases: disk.bases, remoteBranch, review: changes.review, model: changes.model,
      sentBase: (path, doc, since, signal) => changes.sentBase(path, doc, since, signal), gitFile: (doc, signal) => gitCopy.readFile(doc, undefined, signal),
      chooseWhatToKeep: (request) => chooseWhatToKeep(this.app, request), notify: (message, path) => (showNotice(message, false, path !== undefined ? `note:${path}:${message}` : undefined), path !== undefined && board.markTold(path)),
      onCloseWhilePending: (doc) => connections.clearChosenOn(doc), onDropBehind: (doc) => connections.choose(doc, false, false),
      onStayConflictResolved: (path, head, settled) => this.stay?.conflictResolved(path, head, settled), onEditorResolved: (path, text, base) => editorConflictResolvedListeners.forEach((listener) => listener(path, text, base)),
    });
    hasPendingDraftChoice = (doc) => liveDraftChoices?.isHeld(doc) === true;
    this.register(() => liveDraftChoices?.reset());
    hasConflictChoice = (path) => {
      if (changes.model.state().choices.has(path)) return true;
      const row = changes.model.row(path) ?? changes.model.unchangedRow(path);
      return row?.review?.pr?.mergeableState === "dirty" || row?.group?.overview.mergeableState === "dirty";
    };
    api.onWriteRefused = () => void changes.model.refresh({ fresh: true });
    keepQuestionsShown({ plugin: this, connections, model: changes.model, documentAt: (path) => documentFor(this.config, path) });
    this.register(changes.model.subscribe(() => conflictChoiceListeners.forEach((listener) => listener())));
    let lastDrafts: ReadonlyMap<string, Draft> | null = null;
    comments.env.offline = { is: () => changes.model.offline(), subscribe: (listener) => changes.model.subscribe(listener) };
    comments.env.accessLost = { is: () => changes.model.accessLost(), subscribe: (listener) => changes.model.subscribe(listener) };
    comments.env.githubLost = { is: () => changes.model.githubLost(), subscribe: (listener) => changes.model.subscribe(listener) };
    events.onEvent((event) => {
      if (event.kind === "threads") comments.hub.heard(event);
      else if (event.kind !== "main" || event.branch === noteBranch(this.config.repo)) changes.live.heard(event);
      if (event.kind === "review" && event.path !== undefined) this.stay?.heardDraft(event.path, event.sha);
      if (event.kind === "review" && event.branch !== undefined && (event.push !== true || (event.path === undefined && event.rewritten !== true))) this.stay?.heardReview(event.branch);
      if (event.kind === "review") {
        const vaultPath = event.path !== undefined ? changes.model.vaultPathFor(event.path) : undefined;
        const doc = vaultPath !== undefined ? documentFor(this.config, vaultPath) : null;
        remoteBranch.emit(
          {
            ...(vaultPath !== undefined ? { path: vaultPath } : {}),
            ...(event.branch !== undefined ? { branch: event.branch } : {}),
            ...(event.sha !== undefined ? { sha: event.sha } : {}),
            ...(event.rewritten === true ? { rewritten: true } : {}),
          },
          doc,
        );
      }
    });
    events.onConnect((reconnected) => {
      comments.hub.catchUp(!reconnected);
      changes.live.catchUp(!reconnected);
    });
    onRemoteDeletedUpdated = () => { connections.defaultsChanged(); changes.model.redraw(); panel?.model.update(); };
    changesModel = () => changes.model;
    bindLocalNewModel(this, changes.model);
    changesPathFor = (doc) => changes.model.vaultPathFor(doc.path);
    wasRecentlyClosedDraft = (doc) => changes.model.wasRecentlyClosedDraft(changesPathFor(doc));
    hasOpenDraftFor = (doc) => changes.model.hasOpenDraft(changesPathFor(doc));
    clearRecentlyClosedDraft = (doc) => changes.model.clearRecentlyClosedDraft(changesPathFor(doc));
    repoShaOf = (path) => changes.model.vault()?.files.get(path)?.repoSha ?? null;
    hashAlgorithmOf = () => changes.model.hashAlgorithm();
    clearFreshSent = (path) => changes.model.learnSent(path, null);
    isLocalOnlyNew = (path) => {
      const read = disk.bases.read(path);
      const doc = documentFor(this.config, path);
      if (read.status === "unreadable" || (read.status === "found" && (!doc || baseBelongsToRepo(read.base, doc.repo)))) {
        if (isFreshUntitled(this, path)) forgetFreshUntitled(this, path);
        return false;
      }
      return changes.model.isLocalOnlyNew(path);
    };
    canTypeWhileJoining = (path, emptyDoc = false) => {
      const locallyCreated = isLocallyCreated(this, path);
      const read = disk.bases.read(path);
      const doc = documentFor(this.config, path);
      if (read.status === "unreadable" || (read.status === "found" && (!doc || baseBelongsToRepo(read.base, doc.repo)))) {
        if (isFreshUntitled(this, path)) forgetFreshUntitled(this, path);
        if (locallyCreated) forgetLocallyCreated(this, path);
        return false;
      }
      if (this.config.stayDrafts === "mine" && this.config.login === "" && !locallyCreated) return false;
      return changes.model.canTypeWhileJoining(path, locallyCreated, emptyDoc);
    };
    isSwitchFenced = () => this.pickerSwitchFenced || this.repoSwitch.isLoading();
    this.leaveRepo = (repo, startedOver) => (liveDraftChoices?.reset(), offlineRenames.leaveRepo(repo, startedOver), leaveRepo(repo, startedOver, { deferredNew, bases: disk.bases }));
    const hasRemoteDraft = (path: string): boolean => {
      if (changes.model.draftFor(path) !== undefined) return true;
      if (changes.model.sentSha(path) !== null) return true;
      const row = changes.model.row(path);
      return row?.entry != null || row?.review?.reviewBranch != null;
    };
    isRetiredPublished = (path) => {
      const onGh = changes.model.row(path)?.change.onGitHub;
      return (onGh === "moved" || onGh === "deleted") && !hasRemoteDraft(path);
    };
    const isDeferredForeign = (path: string): boolean => changes.model.isForeign(path) || (!hasRemoteDraft(path) && !changes.model.hasRepoFile(path) && changes.model.isForeignOrigin(path));
    isKnownPublished = (path) => !hasRemoteDraft(path) && (repoShaOf(path) !== null || changes.model.cacheEntry(path)?.base != null);
    isDeferredLocalNew = (doc) => {
      if (isSwitchFenced()) return true;
      const key = docKey(doc);
      if (connections.isSeamlessMoved(doc)) {
        deferredNew.delete(key);
        return false;
      }
      const path = changes.model.vaultPathFor(doc.path);
      if (isFreshUntitled(this, path)) {
        deferredNew.set(key, path);
        return true;
      }
      if (isDeferredForeign(path)) {
        deferredNew.set(key, path);
        return true;
      }
      if (hasRemoteDraft(path)) {
        deferredNew.delete(key);
        return false;
      }
      const rowOnGitHub = changes.model.row(path)?.change.onGitHub;
      if (rowOnGitHub === "moved" || rowOnGitHub === "deleted") return !(changes.model.isPossibleMove(path) || this.stay?.isPendingInboundMove(path) === true);
      if (isLocalOnlyNew(path)) {
        deferredNew.set(key, path);
        return true;
      }
      if (changes.model.state().phase !== "ready" && deferredNew.get(key) === path) return true;
      deferredNew.delete(key);
      return false;
    };
    isDeferredTeammateDraft = (doc) => {
      if (rooms.hasActive(doc)) return false;
      const path = changes.model.vaultPathFor(doc.path);
      const askFirst = this.config.stayDrafts === "mine";
      if (!changes.model.draftsKnown()) return askFirst || this.stay?.offered().includes(path) === true;
      if (askFirst && this.config.login === "") return true;
      const { draft, sent, sentTo, holdsDraft } = changes.model.draftInfo(path);
      if (!draft || holdsDraft) return false;
      const policy = this.stay?.policyFor(path, draft) ?? this.config.stayDrafts;
      return !follows(draft, this.config.login, { sent, sentTo }, policy);
    };
    this.register(this.settingsSaved.subscribe(changes.settingsChanged));
    this.preparePlaceSwitch = changes.prepareSwitch;
    this.stay = setUpStay(this, {
      settings: () => (pluginOutdated ? { ...this.config, stayConnected: false } : this.config),
      setStayConnected: (on) => this.setStayConnected(on),
      model: changes.model,
      flows: changes.flows,
      review: changes.review,
      status: board,
      connections,
      bases: disk.bases,
      gitFile: (doc, at) => gitCopy.readFile(doc, at),
      wasDeleted: (doc) => gitCopy.wasDeleted(doc),
      renamedTo: (doc) => gitCopy.renamedTo(doc),
      gitBlobs: (repo, commit, files) => gitCopy.readBlobs(repo, commit, files),
      gitAttachment: (repo, at, path, options) => gitCopy.readAttachment(repo, at, path, options),
      gitFindAttachment: (repo, branch, notePath, embed) => gitCopy.findAttachment(repo, branch, notePath, embed),
      listing,
      gitBlob: (doc, sha) => gitCopy.readBlob(doc, sha),
      gitBlobsByOid: (repo, files) => gitCopy.readBlobs(repo, null, files, true),
      gitExist: (repo, paths) => gitCopy.readExist(repo, paths),
      branchFile: (doc, branch) => gitCopy.readBranchFile(doc, branch),
      vaultPath: (path) => changes.model.vaultPathFor(path),
      openStatus: () => void panel?.reveal("status"),
      attachmentMemory: () => changes.attachments(),
      signedIn: () => !pluginOutdated && isSignedIn(),
      login: () => this.config.login,
      chooseWhatToKeep: (request) => chooseWhatToKeep(this.app, request),
      dialogs,
      markOpenDeleted: openDeleted.mark,
      onDraftResolved: (path) => (liveDraftChoices?.forget(path), connections.defaultsChanged()),
      isRemoteDeleted: (path) => isRemoteDeletedPath(path),
      switchFenced: () => isSwitchFenced(),
      baseWriters,
    });
    setUpRenames(this, { changes, rooms, tokens, settings: () => this.config, renameOwn: (from, to) => this.stay?.renameOwn(from, to) ?? Promise.resolve("failed") });
    if ((board.basesLive = this.app.loadLocalStorage("specgit-live-bases") === true)) void import("./base-live/join").then(({ startLiveBases }) => startLiveBases(this, { config: () => this.config, onSaved: (listener) => this.onSaved(listener), auth, signedIn: isSignedIn, connections, stay: this.stay!, changes, status: board, sockets, tokens, gitCopy, ownRestarts, baseWriters, openStatus: () => void panel?.reveal("status") }));
    isLaunchHeld = launchHeldFor({
      stayHolds: (path) => this.stay?.isLaunchHeld(path) === true,
      isLocallyCreated: (path) => isLocallyCreated(this, path),
      phase: () => changes.model.state().phase,
      hasContent: (path) => { const file = this.app.vault.getFileByPath(path); return file !== null && (file.stat.size > 0 || repoShaOf(path) !== null); },
      hasActiveRoom: (path) => { const doc = documentFor(this.config, path); return doc !== null && rooms.hasActive(doc); },
    });
    this.register(this.settingsSaved.subscribe(() => (this.stay?.settingsChanged(), liveDraftChoices?.syncStay())));
    const defaultsChanged = deferDuringUntitled(this, () => {
      if (this.config.stayConnected && !isSwitchFenced()) connections.defaultsChanged();
    });
    notifyDefaultsChanged = defaultsChanged;
    this.registerEvent(this.app.vault.on("delete", (file) => { board.forget(file.path); liveDraftChoices?.forget(file.path); offlineRenames.onDelete(file); }));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!file || typeof file.path !== "string" || typeof oldPath !== "string" || "children" in file) return;
        const oldDoc = documentFor(this.config, oldPath);
        board.renamed(oldPath, file.path);
        liveDraftChoices?.renamed(oldPath, file.path);
        if (oldDoc) deferredNew.delete(docKey(oldDoc));
        if (!isUntitledPath(file.path)) {
          forgetFreshUntitled(this, oldPath);
          if (changes.model.state().phase === "ready") forgetFreshUntitled(this, file.path);
          if (this.config.stayConnected && isSignedIn() && documentFor(this.config, file.path) !== null) {
            this.stay?.touched(file.path);
            defaultsChanged();
          }
        }
        offlineRenames.onRename(file, oldPath);
      }),
    );
    this.register(remoteDeleted.subscribe(() => { connections.defaultsChanged(); changes.model.redraw(); panel?.model.update(); }));
    this.register(
      changes.model.onLooked((looked) => {
        lastDrafts = looked?.drafts?.byPath ?? null;
        if (looked === null) return;
        remoteDeleted.prune(currentPlace(), looked.files, looked.drafts?.byPath, looked.repo, {
          draftsLevel: looked.drafts?.level === true,
          isProtected: (path) => (board.get(path)?.phase === "locked" && board.get(path)?.why === "deleted") || changes.model.isLocallyDirty(path),
        });
        for (const [key, path] of [...deferredNew]) {
          const current = documentFor(this.config, path);
          if (!current || docKey(current) !== key || (!isFreshUntitled(this, path) && !isDeferredForeign(path) && (!looked.files.has(path) || hasRemoteDraft(path) || !isLocalOnlyNew(path)))) deferredNew.delete(key);
        }
        if (this.config.stayConnected) defaultsChanged();
      }),
    );
    let wasLoading = changes.model.state().phase === "loading";
    this.register(
      changes.model.subscribe(() => {
        const phase = changes.model.state().phase;
        const ready = phase === "ready";
        const loadingEnded = wasLoading && phase !== "loading";
        wasLoading = phase === "loading";
        const switchLoadSettled = this.repoSwitch.settleIfReady(phase);
        if (loadingEnded || switchLoadSettled) this.stay?.switchChanged();
        let released = false;
        for (const [key, path] of [...deferredNew]) {
          const current = documentFor(this.config, path);
          if (!current || docKey(current) !== key || (!isFreshUntitled(this, path) && !isDeferredForeign(path) && (hasRemoteDraft(path) || (ready && !isLocalOnlyNew(path))))) {
            deferredNew.delete(key);
            released = true;
          }
        }
        if (!released && this.config.stayConnected && isSignedIn()) {
          const active = this.app.workspace.getActiveFile()?.path;
          const activeDoc = active ? documentFor(this.config, active) : null;
          if (active && activeDoc && board.phaseOf(active) === "local" && !connections.isDisconnected(activeDoc) && !isFreshUntitled(this, active) && !changes.model.isForeign(active) && hasRemoteDraft(active)) {
            released = true;
          }
        }
        if ((released || loadingEnded || switchLoadSettled) && this.config.stayConnected) defaultsChanged();
      }),
    );
    mainMoved = (path) => changes.model.row(path)?.change.mainMoved === true;
    draftBy = (path) => changes.model.draftAuthor(path);
    liveJoined = (path) => {
      disk.bases.flushForget(path);
      forgetFreshUntitled(this, path);
      forgetLocallyCreated(this, path);
      changes.liveFiles.joined(path);
    };
    sentBase = (path, doc, since, signal) => changes.sentBase(path, doc, since, signal);
    this.register(
      connections.onChoice(() => {
        forgetFreshUntitledIf(this, (path) => {
          const doc = documentFor(this.config, path);
          const optedIn = doc !== null && connections.wants(doc);
          if (optedIn) disk.bases.flushForget(path);
          return optedIn;
        });
        changes.model.redraw();
      }),
    );
    setUpNoteBar(this, {
      model: changes.model,
      isLive: (path) => board.phaseOf(path) === "live" || board.get(path)?.away === true,
      onStatus: (listener) => board.subscribe(listener),
      join: (path) => void joinNote(path),
      addToMyNote: (path) => this.stay?.addToMyNote(path),
      offered: () => this.stay?.offered() ?? [],
      panelOffer: changes.panelOffer,
      stayOn: () => this.config.stayConnected,
      settleFromMain: (path) => {
        const row = changes.model.row(path) ?? changes.model.unchangedRow(path);
        if (row) void changes.flows.settleFromMain(row);
      },
      settling: (path) => changes.flows.claimed(path),
    });
    setUpNameHint(this, { settings: () => this.config, signedIn: isSignedIn, hasRepoFile: (path) => changes.model.hasRepoFile(path) });
    this.register(
      changes.model.subscribe(() => {
        setAwareNotices(changes.model.state().aware !== null);
        if (pickerCopyProgress !== null) {
          const copying = changes.model.state().copying;
          if (copying && (copying.done !== pickerCopyProgress.done || copying.total !== pickerCopyProgress.total)) {
            pickerCopyProgress = { repo: pickerCopyProgress.repo, done: copying.done, total: copying.total };
            panel?.model.update();
          }
        }
      }),
    );
    checkConnected = async () => {
      await changes.model.refresh();
      await changes.model.checkNow();
    };
    const joinNote = async (path: string): Promise<void> => {
      if (liveDraftChoices && (await liveDraftChoices.resolveIfPending(path)) === "handled") return;
      const doc = documentFor(this.config, path, board.basesLive);
      if (!doc || !auth.isSignedIn()) return;
      disk.bases.flushForget(path);
      await ensureOpen(this, path);
      connectPressed(connections, doc);
      forgetFreshUntitled(this, path);
    };
    unsent = async () => {
      if (changes.model.state().phase !== "ready") await changes.model.refresh();
      return changes.model.state().phase === "ready" ? changes.model.unsentPaths().length : null;
    };
    deletedOnMain = (path) => this.stay?.isKept(path) === true;

    panel = setUpConnect(this, {
      placeOf: (path) => placeOf(this.config, path, board.basesLive),
      server: () => this.config.server,
      connections,
      status: board,
      cameIn,
      account,
      signedIn: isSignedIn,
      signIn,
      mapped: () => isRepoName(this.config.repo),
      joinsByItself,
      copyingIn: () => pickerCopyProgress,
      repo: () => this.config.repo,
      folder: () => normalizeFolder(this.config.folder),
      stayConnected: () => this.config.stayConnected,
      setStayConnected: (on) => this.setStayConnected(on),
      chooseRepository: () => void picker.chooseRepository(),
      onboard: () => onboarding.start(),
      continueUpload: () => void onboarding.resume(),
      onboarding: { state: () => onboarding.state(), subscribe: (listener) => onboarding.subscribe(listener) },
      peopleIn: (doc) => roomPeople.read(doc),
      comments: { env: comments.env, tabs: changes }, model: changes.model,
      disconnected: () => changes.live.catchUp(),
      resolvePendingDraft: (path) => liveDraftChoices?.resolveIfPending(path) ?? Promise.resolve("none"),
      applyPendingOfflineRename: (path) =>
        offlineRenames.resolveOnResume(path, {
          ...(this.stay ? { stayPolicy: (candidate, draft) => this.stay!.policyFor(candidate, draft) } : {}),
          lastDrafts, flows: changes.flows, model: changes.model, readGroups: (repo) => changes.review.groups(repo), sentBase: (target, doc) => changes.sentBase(target, doc), renamedTo: (doc) => gitCopy.renamedTo(doc), gitCopyRead: (doc) => gitCopy.read(doc),
        }),
      tryNow: () => {
        lifecycle.online();
        rooms.retryFailed(0);
        void githubStatus.refresh({ force: true });
        void changes.model.refresh({ fresh: true });
      },
      dialogs,
      hasUnsentEdits: (path) => changes.model.hasUnsentChange(path),
      accessLost: () => changes.model.accessLost(),
      signals,
      unkeptSessionEnded,
      isRemoteDeleted: isRemoteDeletedPath,
      operations: changes.model.operations,
    });
    setNoticeStatusHandler(() => void panel?.reveal("status"));
    this.register(this.settingsSaved.subscribe(() => panel?.model.update()));
    this.register(() => {
      closeDialogs();
      closeMenus();
      clearNotices();
    });
    const opened = panel;
    this.app.workspace.onLayoutReady(() => openOnFirstRun({ load: (key) => this.app.loadLocalStorage(key) as unknown, save: (key, value) => this.app.saveLocalStorage(key, value) }, () => opened.reveal()));
  }

  override onunload(): void {
    this.stay?.flush();
    this.teardownTransport?.();
    outdatedRooms.clearAll();
    Reflect.deleteProperty(window, "__ $YJS$ __");
  }

  signIn(): Promise<void> {
    return this.account?.signIn() ?? Promise.resolve();
  }

  async setStayConnected(on: boolean): Promise<void> {
    const turningOn = on && !this.config.stayConnected;
    const turningOff = !on && this.config.stayConnected;
    if (turningOff) {
      this.connections?.pinOn(this.rooms?.liveRefs() ?? []);
    }
    this.config.stayConnected = on;
    this.config.stayOffered = true;
    if (turningOn && isRepoName(this.config.repo)) {
      this.connections?.clearDisconnected(this.config.repo, { notify: false });
    }
    await this.saveConfig(
      on && isRepoName(this.config.repo) ? { stayPlace: stayPlaceOf(this.config) } : undefined,
      () => {
        if (turningOn && isRepoName(this.config.repo)) {
          this.connections?.clearDisconnected(this.config.repo, { notify: false });
        }
        this.connections?.defaultsChanged();
      },
    );
  }

  recordStayPlace(): void {
    if (this.config.stayConnected && isRepoName(this.config.repo)) this.device.writeStayPlace(stayPlaceOf(this.config));
  }

  onSaved(listener: () => void): () => void {
    return this.settingsSaved.subscribe(listener);
  }

  async saveConfig(deviceOptions?: { stayPlace?: StayPlace | null }, beforeEmit?: () => void): Promise<void> {
    const nextPlace = placeKeyOf(this.config);
    const switchToken = this.repoSwitch.begin(this.lastSavedPlace !== null && nextPlace !== this.lastSavedPlace, isRepoName(this.config.repo));
    this.lastSavedPlace = nextPlace;
    try {
      await this.saveData(withoutDeviceSettings(this.config));
    } finally {
      this.device.write(this.config, deviceOptions);
      beforeEmit?.();
      this.repoSwitch.markEmitting(switchToken);
      this.settingsSaved.emit();
    }
  }

  async applyMapping(next: Mapping | (() => Mapping | null), options?: { fromLink?: boolean }): Promise<void> {
    await this.repoSwitch.enqueue(async () => {
      const mapping = typeof next === "function" ? next() : next;
      if (mapping === null) return;
      if (shouldPreparePlaceSwitch(this.config, mapping)) await this.preparePlaceSwitch?.();
      const { before, changedPlace, pausedFromLink, pausedReplaced, startedOver, deviceOptions } = applyMappingUpdate(this.config, this.device, mapping, options);
      if (isRepoName(before) && changedPlace) {
        this.leaveRepo(before, startedOver);
        this.rooms?.dropRepo(before);
      }
      await this.saveConfig(deviceOptions);
      if (pausedFromLink) showNotice(STAY_PAUSED_NOTICE, true);
      else if (pausedReplaced) showNotice(stayPausedReplaced(mapping.repo), true);
      else if (mapping.repo !== before) {
        if (this.pickerSwitchFenced) this.pendingStayOfferAfterPicker = true;
        else this.linked();
      }
    });
  }

  linked(): void {
    void this.stay?.offer();
  }
}
