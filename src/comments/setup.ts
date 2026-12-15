import { Notice, Platform, type Plugin, type Editor, type MarkdownFileInfo, type MarkdownView } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import { type Bearer } from "../auth/bearer";
import { obsidianTransport } from "../auth/obsidian-transport";
import type { Dialogs } from "../changes/flow-deps";
import { coalesceDuringUntitled, deferDuringUntitled, isPluginLocalOnlyNew, onLocalNewUpdate, trackFreshLocalNotes, untitledCreateRemainingMs } from "../changes/local-new";
import { openExternalUrl } from "../links";
import type { DocumentRef } from "../mapping";
import type { RoomPool } from "../room/pool";
import { ACCESS_LOST_WORDS, type PollSignals, type ThreadsStoreDeps } from "../shared/review-flow";
import type { StatusBoard } from "../status";
import { CommentsApi } from "./api";
import { CommentsHub } from "./hub";
import { CommentMarks } from "./marks";
import { commentableIn, startCommentOn } from "./commentable";
import type { Span } from "./place";
import { renderCommentBody } from "./render-body";
import type { CommentsTabEnv } from "./tab";
import { toolbarOffer, type ToolbarWorld } from "./toolbar";
import { PLUGIN_COMMENT_WORDS } from "./words";
import { appHidden, watchWindows } from "../windows";

export interface CommentsSetup {
  server: string;
  version: string;
  auth: Bearer;
  documentFor: (path: string) => DocumentRef | null;
  status: StatusBoard;
  signedIn: () => boolean;
  me: ThreadsStoreDeps["me"];
  showPanel: () => void | Promise<void>;
  openInSpecgit: (path: string) => void;
  dialogs: Pick<Dialogs, "alert" | "confirm">;
  live?: () => boolean;
  signals?: PollSignals;
  rooms?: Pick<RoomPool, "roomFor" | "onRoomsChanged">;
}

export interface CommentsParts {
  hub: CommentsHub;
  env: CommentsTabEnv;
  marks: CommentMarks;
}

export function pageSignals(plugin: Plugin, live?: () => boolean): PollSignals {
  const page = { input: Number.NEGATIVE_INFINITY, activity: Date.now() };
  const shown = new Set<() => void>();
  const focusedCallbacks = new Set<() => void>();
  const activeCallbacks = new Set<() => void>();
  const typed = (): void => {
    page.input = Date.now();
    activeCallbacks.forEach((callback) => callback());
  };
  const touched = (): void => {
    page.activity = Date.now();
    activeCallbacks.forEach((callback) => callback());
  };
  const options = { capture: true, passive: true } as const;
  watchWindows(plugin, (win, on) => {
    for (const type of ["keydown", "beforeinput", "compositionend", "paste"] as const) on(win.document, type, typed, options);
    for (const type of ["pointerdown", "pointermove", "wheel", "scroll", "touchstart"] as const) on(win.document, type, touched, options);
    on(win, "focus", touched, options);
    on(win, "focus", () => focusedCallbacks.forEach((callback) => callback()));
    on(win.document, "visibilitychange", () => {
      if (appHidden()) return;
      touched();
      shown.forEach((callback) => callback());
    });
  });
  return {
    now: Date.now,
    hidden: appHidden,
    focused: () => activeDocument.hasFocus(),
    ...(live ? { live } : {}),
    lastInputAt: () => page.input,
    lastActivityAt: () => Math.max(page.activity, page.input),
    onShown(callback) {
      shown.add(callback);
      return () => void shown.delete(callback);
    },
    onFocused(callback) {
      focusedCallbacks.add(callback);
      return () => void focusedCallbacks.delete(callback);
    },
    onActive(callback) {
      activeCallbacks.add(callback);
      return () => void activeCallbacks.delete(callback);
    },
  };
}

export function setUpComments(plugin: Plugin, deps: CommentsSetup): CommentsParts {
  const { app } = plugin;
  const { workspace, vault } = app;
  trackFreshLocalNotes(plugin);
  const marks = new CommentMarks();
  const api = new CommentsApi({ server: deps.server, version: deps.version, auth: deps.auth, transport: obsidianTransport });

  const markdownViewOf = (path: string): MarkdownView | undefined =>
    workspace.getLeavesOfType("markdown").flatMap((leaf) => ((leaf.view as MarkdownView).file?.path === path ? [leaf.view as MarkdownView] : []))[0];

  const error = (title: string, description: string): void => {
    new Notice(
      createFragment((fragment) => {
        fragment.createEl("strong", { text: title });
        fragment.createDiv({ text: description });
      }),
      8_000,
    );
  };

  const onPhone = (): boolean => activeDocument.body.classList.contains("is-phone");

  const hub = new CommentsHub({
    marks,
    api,
    documentFor: deps.documentFor,
    signedIn: deps.signedIn,
    me: deps.me,
    isLive: (path) => deps.status.phaseOf(path) === "live",
    phone: onPhone,
    isLocalOnlyNew: (path) => isPluginLocalOnlyNew(plugin, path),
    saveNote: async (path) => {
      await markdownViewOf(path)?.save();
      const status = deps.status.get(path);
      if (status?.phase === "live" && !status.online) throw new Error(PLUGIN_COMMENT_WORDS.notReachable);
    },
    error,
    stay: (title, description) =>
      void new Notice(
        createFragment((fragment) => {
          fragment.createEl("strong", { text: title });
          fragment.createDiv({ text: description });
        }),
        0,
      ),
    alert: (title, description) => deps.dialogs.alert({ title, description }),
    discardUnsent: (quote) =>
      deps.dialogs.confirm({
        title: PLUGIN_COMMENT_WORDS.unsent.title,
        description: PLUGIN_COMMENT_WORDS.unsent.description(quote),
        confirmLabel: PLUGIN_COMMENT_WORDS.unsent.discard,
        cancelLabel: PLUGIN_COMMENT_WORDS.unsent.keep,
        destructive: true,
      }),
    showPanel: deps.showPanel,
    afterJump: () => {
      if (Platform.isMobile) workspace.rightSplit.collapse();
    },
    signals: deps.signals ?? pageSignals(plugin, deps.live),
    every: (run, ms) => {
      const id = window.setInterval(run, ms);
      plugin.registerInterval(id);
      return () => window.clearInterval(id);
    },
    wait: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    later: (run, ms) => void window.setTimeout(run, ms),
    ...(deps.rooms
      ? {
          agentSuggestions: {
            list: (doc) => deps.rooms!.roomFor(doc)?.pendingSuggestions() ?? [],
            subscribe: (doc, listener) => {
              let currentRoom = deps.rooms!.roomFor(doc);
              let stopRoom: (() => void) | null = currentRoom?.onSuggestions(listener) ?? null;
              const stopPool = deps.rooms!.onRoomsChanged(() => {
                const nextRoom = deps.rooms!.roomFor(doc);
                if (nextRoom === currentRoom) return;
                stopRoom?.();
                currentRoom = nextRoom;
                stopRoom = currentRoom?.onSuggestions(listener) ?? null;
                listener();
              });
              return () => {
                stopRoom?.();
                stopPool();
              };
            },
          },
        }
      : {}),
  });

  const selectionListeners = new Set<() => void>();
  const selectionChanged = (): void => selectionListeners.forEach((listener) => listener());
  const scheduleSelection = deferDuringUntitled(plugin, selectionChanged);
  const editorSelectionListeners = new Set<() => void>();

  plugin.registerEditorExtension(
    marks.extension({
      selected: (read) => {
        if (!read) editorSelectionListeners.forEach((listener) => listener());
        scheduleSelection();
      },
      clicked: (path, threadId) => {
        const note = hub.forNote(path);
        if (!note) return;
        if (threadId === null) note.deselect();
        else note.select(threadId, "mark");
      },
    }),
  );

  const pendingForget = new Set<string>();
  plugin.register(() => pendingForget.clear());
  const follow = (): void => {
    for (const oldPath of pendingForget) hub.forget(oldPath);
    pendingForget.clear();
    hub.setActive(workspace.getActiveFile()?.path ?? null);
    selectionChanged();
  };
  const scheduleFollow = coalesceDuringUntitled(plugin, follow);
  const scheduleWake = deferDuringUntitled(plugin, () => hub.wakeActive());
  plugin.registerEvent(workspace.on("active-leaf-change", scheduleFollow));
  plugin.registerEvent(workspace.on("file-open", scheduleFollow));
  plugin.registerEvent(
    vault.on("rename", (_file, oldPath) => {
      if (untitledCreateRemainingMs(plugin) > 0) pendingForget.add(oldPath);
      else hub.forget(oldPath);
      scheduleFollow();
    }),
  );
  plugin.registerEvent(vault.on("delete", (file) => hub.forget(file.path)));
  plugin.register(onLocalNewUpdate(plugin, scheduleWake));
  workspace.onLayoutReady(follow);

  const comment = (editor: Editor, path: string, offered: Span | null = null, lost?: () => void): void => {
    if (env.accessLost.is()) {
      void new Notice(ACCESS_LOST_WORDS);
      return;
    }
    void startCommentOn(hub, marks.editorFor(editor), path, offered, lost);
  };

  const commentable = (info: MarkdownView | MarkdownFileInfo | null, editor: Editor): string | null => {
    const path = info?.file?.path;
    return path && commentableIn(marks.editorFor(editor), path, deps) ? path : null;
  };

  plugin.registerEvent(
    workspace.on("editor-menu", (menu, editor, info) => {
      const path = commentable(info, editor);
      if (!path) return;
      const view = marks.editorFor(editor);
      const selected = view?.state.selection.main;
      if (view && selected && !selected.empty) marks.offer(view, { from: selected.from, to: selected.to });
      menu.addItem((item) => item.setTitle(PLUGIN_COMMENT_WORDS.menuItem).setIcon(MARK_ICON).onClick(() => comment(editor, path, view ? marks.offeredNow(view) : null, () => void new Notice(PLUGIN_COMMENT_WORDS.menuWordsChanged))));
    }),
  );
  plugin.addCommand({
    id: "comment-on-selection",
    name: PLUGIN_COMMENT_WORDS.commandName,
    icon: MARK_ICON,
    editorCheckCallback: (checking, editor, info) => {
      const path = commentable(info, editor);
      if (!path) return false;
      if (!checking) comment(editor, path);
      return true;
    },
  });

  const toolbar = Platform.isMobile ? toolbarOffer(app as unknown as ToolbarWorld, `${plugin.manifest.id}:comment-on-selection`) : null;

  const env: CommentsTabEnv = {
    hub,
    renderBody: (element, markdown) => renderCommentBody(element, markdown, (url) => env.openUrl(url)),
    canApply: (path) => {
      const view = marks.editorOf(path);
      return !!view && !view.state.readOnly;
    },
    mobile: Platform.isMobile,
    get phone(): boolean {
      return onPhone();
    },
    toolbar,
    told: (message) => void new Notice(message),
    canComment: (path) => commentableIn(marks.editorOf(path), path, deps),
    startComment: async (path) => {
      if (env.accessLost.is()) {
        void new Notice(ACCESS_LOST_WORDS);
        return;
      }
      await startCommentOn(hub, marks.editorOf(path), path);
    },
    onSelection: (listener) => {
      selectionListeners.add(listener);
      return () => void selectionListeners.delete(listener);
    },
    onEditorSelection: (listener) => {
      editorSelectionListeners.add(listener);
      return () => void editorSelectionListeners.delete(listener);
    },
    openInSpecgit: deps.openInSpecgit,
    offline: { is: () => false, subscribe: () => () => undefined },
    accessLost: { is: () => false, subscribe: () => () => undefined },
    server: deps.server,
    openUrl: (url) => void openExternalUrl(url, deps.server),
    error,
    now: Date.now,
  };
  return { hub, env, marks };
}
