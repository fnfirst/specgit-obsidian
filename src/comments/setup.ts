import { Notice, Platform, type Plugin, type Editor, type MarkdownFileInfo, type MarkdownView } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import { type Bearer } from "../auth/bearer";
import { obsidianTransport } from "../auth/obsidian-transport";
import type { Dialogs } from "../changes/flow-deps";
import { coalesceDuringUntitled, deferDuringUntitled, isPluginLocalOnlyNew, onLocalNewUpdate, trackFreshLocalNotes, untitledCreateRemainingMs } from "../changes/local-new";
import { Alignment } from "../cursors/alignment";
import { resolveInFragment } from "../cursors/yjs-reanchor";
import { openExternalUrl } from "../links";
import type { DocumentRef } from "../mapping";
import { TREE_ROOT, type AgentSuggestion } from "../protocol";
import type { RoomPool } from "../room/pool";
import type { Room } from "../room/room";
import { looseText, plainQuote } from "../shared/anchoring/anchor";
import { ACCESS_LOST_WORDS, SUGGEST_WORDS, type PollSignals, type ThreadsStoreDeps } from "../shared/review-flow";
import type { StatusBoard } from "../status";
import { CommentsApi } from "./api";
import { CommentsHub, type CommentsHost } from "./hub";
import { KeptComments } from "./kept";
import { CommentMarks, type SuggestionPlacement } from "./marks";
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
  stayConnected?: () => boolean;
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

function bindRoomSuggestions(room: Room | null, listener: () => void): (() => void) | null {
  if (!room) return null;
  const stopAgent = room.onSuggestions(listener);
  const stopTree = room.tree.subscribe(() => {
    if (room.pendingSuggestions().length > 0) listener();
  });
  return () => {
    stopAgent();
    stopTree();
  };
}

function resolveSuggestionSpan(
  room: Room,
  suggestion: AgentSuggestion,
  docText: string,
  alignmentFor: (room: Room, docText: string) => Alignment,
): SuggestionPlacement | null {
  const resolved = resolveInFragment(room.doc, suggestion);
  if (!resolved) return null;
  if (resolved.kind === "none") return { status: "out_of_date", span: null };

  const alignment = alignmentFor(room, docText);
  if (resolved.kind === "inline") {
    const from = alignment.toText(resolved.text, resolved.from, resolved.from === resolved.to ? -1 : 0);
    const to = alignment.toText(resolved.text, resolved.to, -1);
    if (from === null || to === null || to <= from) {
      if (suggestion.before === "") return { status: resolved.status, span: { from: 0, to: 0 } };
      return { status: "out_of_date", span: null };
    }
    const slice = docText.slice(from, to);
    const docMatches = slice === suggestion.before || looseText(slice) === looseText(plainQuote(suggestion.before));
    const status = resolved.status === "current" && docMatches ? "current" : "out_of_date";
    return { status, span: { from, to } };
  }

  const fragment = room.doc.getXmlFragment(TREE_ROOT);
  const from = alignment.toText(fragment, resolved.from, 0);
  const to = alignment.toText(fragment, resolved.to, -1);
  if (from === null || to === null || to <= from) return { status: "out_of_date", span: null };
  return { status: resolved.status, span: { from, to } };
}

function roomAgentSuggestions(rooms: Pick<RoomPool, "roomFor" | "onRoomsChanged">): NonNullable<CommentsHost["agentSuggestions"]> {
  const alignments = new WeakMap<Room, { text: string; version: number; alignment: Alignment }>();
  const alignmentFor = (room: Room, docText: string): Alignment => {
    const cached = alignments.get(room);
    if (cached && cached.text === docText && cached.version === room.tree.version) return cached.alignment;
    const alignment = new Alignment(room.tree.runs(), docText);
    alignments.set(room, { text: docText, version: room.tree.version, alignment });
    return alignment;
  };
  return {
    list: (doc) => rooms.roomFor(doc)?.pendingSuggestions() ?? [],
    subscribe: (doc, listener) => {
      let currentRoom = rooms.roomFor(doc);
      let stopRoom = bindRoomSuggestions(currentRoom, listener);
      const stopPool = rooms.onRoomsChanged(() => {
        const nextRoom = rooms.roomFor(doc);
        if (nextRoom === currentRoom) return;
        stopRoom?.();
        currentRoom = nextRoom;
        stopRoom = bindRoomSuggestions(currentRoom, listener);
        listener();
      });
      return () => {
        stopRoom?.();
        stopPool();
      };
    },
    resolve: (doc, suggestion, docText) => {
      const room = rooms.roomFor(doc);
      return room ? resolveSuggestionSpan(room, suggestion, docText, alignmentFor) : null;
    },
    status: (doc, suggestion, docText) => {
      const room = rooms.roomFor(doc);
      if (!room) return "current";
      if (docText !== null) {
        const placed = resolveSuggestionSpan(room, suggestion, docText, alignmentFor);
        return placed?.status ?? "current";
      }
      const resolved = resolveInFragment(room.doc, suggestion);
      return resolved?.status ?? "current";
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
    ...(deps.stayConnected ? { stayConnected: deps.stayConnected } : {}),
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
    discardUnsent: (quote, suggest) =>
      deps.dialogs.confirm({
        title: suggest ? SUGGEST_WORDS.unsentTitle : PLUGIN_COMMENT_WORDS.unsent.title,
        description: suggest ? SUGGEST_WORDS.unsentBody(quote) : PLUGIN_COMMENT_WORDS.unsent.description(quote),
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
    kept: new KeptComments({ load: (key) => app.loadLocalStorage(key) as unknown, save: (key, value) => app.saveLocalStorage(key, value) }, () => deps.me().login),
    ...(deps.rooms ? { agentSuggestions: roomAgentSuggestions(deps.rooms) } : {}),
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
      docChanged: (path) => {
        hub.forNote(path)?.refreshSuggestionStatus();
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
    vault.on("rename", (file, oldPath) => {
      hub.moveKept(oldPath, file.path);
      if (untitledCreateRemainingMs(plugin) > 0) pendingForget.add(oldPath);
      else hub.forget(oldPath);
      scheduleFollow();
    }),
  );
  plugin.registerEvent(vault.on("delete", (file) => hub.deleted(file.path)));
  plugin.register(onLocalNewUpdate(plugin, scheduleWake));
  workspace.onLayoutReady(follow);

  const comment = (editor: Editor, path: string, offered: Span | null = null, lost?: () => void, suggest = false): void => {
    if (env.accessLost.is()) {
      void new Notice(ACCESS_LOST_WORDS);
      return;
    }
    void startCommentOn(hub, marks.editorFor(editor), path, offered, lost, suggest);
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
      menu.addItem((item) => item.setTitle(SUGGEST_WORDS.commandName).setIcon("pencil-line").onClick(() => comment(editor, path, view ? marks.offeredNow(view) : null, () => void new Notice(SUGGEST_WORDS.menuWordsChanged), true)));
    }),
  );
  plugin.addCommand({
    id: "comment-on-selection",
    name: PLUGIN_COMMENT_WORDS.commandName,
    aliases: ["annotate", "review comment", "feedback", "thread"],
    icon: MARK_ICON,
    editorCheckCallback: (checking, editor, info) => {
      const path = commentable(info, editor);
      if (!path) return false;
      if (!checking) comment(editor, path);
      return true;
    },
  });

  plugin.addCommand({
    id: "suggest-on-selection",
    name: SUGGEST_WORDS.commandName,
    icon: "pencil-line",
    editorCheckCallback: (checking, editor, info) => {
      const path = commentable(info, editor);
      if (!path) return false;
      if (!checking) comment(editor, path, null, undefined, true);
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
    startComment: async (path, suggest) => {
      if (env.accessLost.is()) {
        void new Notice(ACCESS_LOST_WORDS);
        return;
      }
      await startCommentOn(hub, marks.editorOf(path), path, null, undefined, suggest);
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
