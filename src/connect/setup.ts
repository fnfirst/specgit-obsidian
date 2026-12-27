import type { Plugin } from "obsidian";
import { watchNewerInBases } from "../bases/newer";
import type { NewerSource } from "../bases/newer-count";
import { registerBaseViews } from "../bases/views";
import type { Dialogs } from "../changes/flow-deps";
import type { SpecgitAccount } from "../account";
import type { Board } from "../board";
import type { Shown } from "../disk/regions";
import { noteUrl, openExternalUrl } from "../links";
import { type DocumentRef, goesLive, type Place } from "../mapping";
import { showNotice } from "../notices";
import { cameInContext, type PanelModel } from "../panel/model";
import type { OnboardingWatch, PanelComments } from "../panel/panel";
import { type PanelHandle, setUpPanel } from "../panel/setup";
import type { CopyInProgressState } from "../pick/flow";
import { showChanges } from "../review/modals";
import { type OperationLedger, type PollSignals } from "../shared/review-flow";
import type { NotePhase, StatusBoard } from "../status";
import { registerSpecgitBasesView } from "../bases/review-view";
import { registerSpecgitCli } from "../cli/setup";
import { addNoteCommands } from "./commands";
import type { Connections } from "./connections";
import { NoteFlows } from "./flow";
import type { PendingOfflineRenameResult } from "./offline-rename";
import { pressedControl } from "./press";
import { registerPropertyMenu } from "./property-menu";

export interface ConnectDeps {
  placeOf: (path: string) => Place;
  server: () => string;
  connections: Connections;
  status: StatusBoard;
  cameIn: Board<Shown[]>;
  account: SpecgitAccount;
  signedIn: () => boolean;
  signIn: () => Promise<void>;
  mapped: () => boolean;
  joinsByItself?: (path: string, phase: NotePhase) => boolean;
  chooseRepository: () => void;
  onboard: () => void;
  continueUpload: () => void;
  onboarding: OnboardingWatch;
  repo: () => string;
  folder: () => string;
  stayConnected: () => boolean;
  setStayConnected: (on: boolean) => Promise<void>;
  peopleIn: (doc: DocumentRef) => Promise<number | null>;
  dialogs: Pick<Dialogs, "choose">;
  hasUnsentEdits: (path: string) => boolean;
  accessLost: () => boolean;
  comments: PanelComments;
  model?: NewerSource;
  disconnected?: () => void;
  applyPendingOfflineRename?: (path: string) => Promise<PendingOfflineRenameResult>;
  resolvePendingDraft?: (path: string) => Promise<"none" | "handled" | "continue">;
  tryNow?: () => void;
  signals?: PollSignals;
  unkeptSessionEnded?: () => boolean;
  copyingIn?: () => CopyInProgressState | null;
  isRemoteDeleted?: (path: string) => boolean;
  operations?: OperationLedger;
}

const LEAF_TYPES = ["markdown", "canvas", "bases"] as const;

export async function ensureOpen(plugin: Plugin, path: string, options?: { focus?: boolean }): Promise<void> {
  const { workspace, vault } = plugin.app;
  const shows = LEAF_TYPES.flatMap((type) => workspace.getLeavesOfType(type)).find(
    (leaf) => leaf.getViewState().state?.file === path,
  );
  if (shows) {
    await shows.loadIfDeferred();
    if (options?.focus) {
      if (typeof workspace.revealLeaf === "function") await workspace.revealLeaf(shows);
      workspace.setActiveLeaf?.(shows, { focus: true });
    }
    return;
  }
  const file = vault.getFileByPath(path);
  if (file) await workspace.getLeaf("tab").openFile(file);
}

export function connectPressed(connections: Connections, doc: DocumentRef): void {
  connections.choose(doc, true, true, pressedControl());
}

export function setUpConnect(plugin: Plugin, deps: ConnectDeps): PanelHandle {
  const { workspace } = plugin.app;
  const noteOpen = (): string | null => workspace.getActiveFile()?.path ?? null;
  const flows = new NoteFlows({
    placeOf: deps.placeOf,
    linked: () => ({ repo: deps.repo(), folder: deps.folder() }),
    connections: deps.connections,
    status: deps.status,
    signedIn: deps.signedIn,
    stayConnected: deps.stayConnected,
    ensureOpen: (path) => ensureOpen(plugin, path),
    notify: showNotice,
    noteUrl: (doc) => noteUrl(deps.server(), doc),
    openUrl: (url) => void openExternalUrl(url, deps.server()),
    copyText: (text) => navigator.clipboard.writeText(text),
    disconnected: deps.disconnected,
    ...(deps.applyPendingOfflineRename ? { applyPendingOfflineRename: deps.applyPendingOfflineRename } : {}),
    ...(deps.resolvePendingDraft ? { resolvePendingDraft: deps.resolvePendingDraft } : {}),
    ...(deps.operations ? { operations: deps.operations } : {}),
    choose: (options) => deps.dialogs.choose(options),
    hasUnsentEdits: deps.hasUnsentEdits,
    accessLost: deps.accessLost,
  });
  const panelDeps = {
    activeNote: noteOpen,
    placeOf: deps.placeOf,
    status: deps.status,
    cameIn: deps.cameIn,
    signedIn: deps.signedIn,
    mapped: deps.mapped,
    repo: deps.repo,
    folder: deps.folder,
    stayConnected: deps.stayConnected,
    peopleIn: deps.peopleIn,
    ...(deps.signals ? { signals: deps.signals } : {}),
    ...(deps.unkeptSessionEnded ? { unkeptSessionEnded: deps.unkeptSessionEnded } : {}),
    ...(deps.copyingIn ? { copyingIn: deps.copyingIn } : {}),
    ...(deps.joinsByItself ? { joinsByItself: deps.joinsByItself } : {}),
    ...(deps.isRemoteDeleted ? { isRemoteDeleted: deps.isRemoteDeleted } : {}),
  };
  const tryNow = (): void => {
    const path = noteOpen();
    const place = path === null ? null : deps.placeOf(path);
    if (place?.kind === "base" && goesLive(place)) deps.connections.choose(place.doc, true);
    deps.tryNow?.();
  };
  let panelModel: PanelModel | null = null;
  const dismissCameIn = (path: string): void => {
    if (panelModel) panelModel.dismissCameIn(path);
    else deps.cameIn.set(path, null);
  };
  const panel = setUpPanel(
    plugin,
    panelDeps,
    {
      connect: (path) => flows.connect(path, true),
      disconnect: (path) => flows.disconnect(path),
      signIn: () => deps.signIn(),
      chooseRepository: deps.chooseRepository,
      onboard: deps.onboard,
      continueUpload: deps.continueUpload,
      onboarding: deps.onboarding,
      setStayConnected: async (on) => {
        if (!deps.operations) {
          await deps.setStayConnected(on);
          return;
        }
        await deps.operations.run(
          { kind: "stay-toggle", scope: "repo", entities: [], source: "user", phase: "executing" },
          () => deps.setStayConnected(on),
        );
      },
      repo: deps.repo,
      ...(deps.tryNow ? { tryNow } : {}),
      openInSpecgit: (path) => flows.openInSpecgit(path),
      copyLink: (path) => flows.copyLink(path),
      seeChanges: (path) => {
        const shown = deps.cameIn.get(path);
        if (shown) {
          dismissCameIn(path);
          showChanges(plugin.app, shown, cameInContext(shown));
        }
      },
      dismissCameIn,
    },
    deps.comments,
  );
  panelModel = panel.model;
  plugin.register(deps.account.onChange(() => panel.model.update()));
  registerBaseViews(plugin, { openInSpecgit: (path) => void flows.openInSpecgit(path) });
  if (deps.model) watchNewerInBases(plugin, deps.model, () => panel.reveal("status"));
  addNoteCommands(plugin, {
    openNote: noteOpen,
    placeOf: deps.placeOf,
    status: deps.status,
    flows,
    stayConnected: deps.stayConnected,
    signedIn: deps.signedIn,
    openComments: (path) => void ensureOpen(plugin, path, { focus: true }).then(() => panel.reveal("comments")),
  });
  const changesModel = deps.comments.tabs?.model;
  registerSpecgitCli(plugin, {
    openNote: noteOpen,
    placeOf: deps.placeOf,
    server: deps.server,
    repo: deps.repo,
    folder: deps.folder,
    signedIn: deps.signedIn,
    stayConnected: deps.stayConnected,
    status: deps.status,
    flows,
    ...(changesModel ? { model: changesModel } : {}),
  });
  registerSpecgitBasesView(plugin, {
    repo: deps.repo,
    signedIn: deps.signedIn,
    statusReady: () => deps.signedIn() && changesModel?.state().phase === "ready",
    placeOf: deps.placeOf,
    phaseOf: (path) => deps.status.phaseOf(path),
    rowFor: (path) => changesModel?.row(path) ?? changesModel?.unchangedRow?.(path),
    subscribe: (listener) => {
      const stopStatus = deps.status.subscribe(listener);
      const stopModel = changesModel?.subscribe(listener);
      const stopAccount = deps.account.onChange(listener);
      return () => {
        stopStatus();
        stopModel?.();
        stopAccount();
      };
    },
    openInSpecgit: (path) => flows.openInSpecgit(path),
    openStatus: () => panel.reveal("status"),
  });
  registerPropertyMenu(plugin, {
    openNote: noteOpen,
    placeOf: deps.placeOf,
    openInSpecgit: (path) => flows.openInSpecgit(path),
    openStatus: () => panel.reveal("status"),
    openComments: () => panel.reveal("comments"),
    hasUnsentOrReview: (path) => deps.hasUnsentEdits(path) || changesModel?.row(path) !== undefined,
  });
  return panel;
}
