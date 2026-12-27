import type { Plugin } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import { createUntitledDeferrer, deferDuringUntitled, isPluginLocalOnlyNew, onLocalNewUpdate, onUntitledQuietEnd, trackFreshLocalNotes, untitledCreateRemainingMs } from "../changes/local-new";
import { PanelModel, type PanelDeps, type TabId } from "./model";
import type { PanelActions, PanelComments, PanelTabs } from "./panel";
import { PANEL_TYPE, PanelView } from "./view";

export interface PanelHandle {
  model: PanelModel;
  reveal(tab?: TabId): Promise<void>;
}

const OPEN_PANEL = "Open specgit panel";

function guardTabSubscribe(plugin: Plugin, tabs: PanelTabs): PanelTabs {
  return {
    ...tabs,
    subscribe: (listener) => {
      const deferred = createUntitledDeferrer(plugin, listener);
      const stop = tabs.subscribe(deferred.trigger);
      return () => {
        deferred.dispose();
        stop();
      };
    },
  };
}

function createPanelUpdater(plugin: Plugin, run: () => void): { immediate: () => void; deferred: () => void } {
  let queued = false;
  let timer: number | null = null;
  let alive = true;
  const clearAll = (): void => {
    queued = false;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };
  const flush = (): void => {
    if (!alive || !queued) return;
    queued = false;
    timer = null;
    run();
  };
  const immediate = (): void => {
    if (!alive) return;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (queued) return;
    queued = true;
    queueMicrotask(flush);
  };
  const deferred = (): void => {
    if (!alive || queued) return;
    const wait = untitledCreateRemainingMs(plugin);
    if (wait === 0) {
      immediate();
      return;
    }
    if (timer !== null) return;
    const fire = (): void => {
      timer = null;
      if (!alive || queued) return;
      const left = untitledCreateRemainingMs(plugin);
      if (left > 0) {
        timer = window.setTimeout(fire, left);
        return;
      }
      immediate();
    };
    timer = window.setTimeout(fire, wait);
  };
  const stopQuiet = onUntitledQuietEnd(() => {
    if (!alive || timer === null || untitledCreateRemainingMs(plugin) > 0) return;
    window.clearTimeout(timer);
    timer = null;
    immediate();
  });
  plugin.register(() => {
    alive = false;
    clearAll();
    stopQuiet();
  });
  return { immediate, deferred };
}

function isLayoutReady(workspace: Plugin["app"]["workspace"]): boolean {
  return (workspace as { layoutReady?: boolean }).layoutReady !== false;
}

function restoredActivePath(plugin: Plugin): string | null {
  const { workspace, vault } = plugin.app;
  const leaf = typeof workspace.getMostRecentLeaf === "function" ? workspace.getMostRecentLeaf() : null;
  const file = (leaf?.getViewState?.()?.state as { file?: unknown } | undefined)?.file;
  if (typeof file === "string" && file !== "" && vault?.getAbstractFileByPath?.(file) != null) return file;
  return null;
}

export function setUpPanel(plugin: Plugin, deps: PanelDeps, actions: PanelActions, comments: PanelComments): PanelHandle {
  const { workspace } = plugin.app;
  trackFreshLocalNotes(plugin);
  const layoutReady = deps.layoutReady ?? (() => isLayoutReady(workspace));
  const activeNote = (): string | null =>
    (typeof deps.activeNote === "function" ? deps.activeNote() : null) ?? (!layoutReady() ? restoredActivePath(plugin) : null);
  const model = new PanelModel({
    ...deps,
    activeNote,
    layoutReady,
    isLocalOnlyNew: deps.isLocalOnlyNew ?? ((path) => isPluginLocalOnlyNew(plugin, path)),
  });
  const guardedComments: PanelComments = comments.tabs ? { ...comments, tabs: guardTabSubscribe(plugin, comments.tabs) } : comments;
  plugin.registerView(PANEL_TYPE, (leaf) => new PanelView(leaf, model, actions, guardedComments));

  const show = async (): Promise<void> => {
    const [first, ...extra] = workspace.getLeavesOfType(PANEL_TYPE);
    for (const one of extra) one.detach();
    let leaf = first;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? undefined;
      await leaf?.setViewState({ type: PANEL_TYPE, active: true });
    }
    if (leaf) await workspace.revealLeaf(leaf);
  };
  const reveal = async (tab?: TabId): Promise<void> => {
    if (tab) model.selectTab(tab);
    await show();
  };
  plugin.addRibbonIcon(MARK_ICON, OPEN_PANEL, () => void show());
  plugin.addCommand({ id: "show-panel", name: OPEN_PANEL, aliases: ["status", "review", "publish", "sync", "github", "diff", "changes"], icon: MARK_ICON, callback: () => void show() });

  const readActive = (): string | null => activeNote();
  let lastActive: string | null = readActive();
  const updater = createPanelUpdater(plugin, () => {
    lastActive = readActive();
    model.update();
  });
  const scheduleAskPeople = deferDuringUntitled(plugin, () => model.askPeople());

  plugin.registerEvent(workspace.on("active-leaf-change", updater.immediate));
  plugin.registerEvent(workspace.on("file-open", updater.immediate));
  plugin.registerEvent(workspace.on("layout-change", updater.immediate));
  if (typeof workspace.onLayoutReady === "function") {
    workspace.onLayoutReady(updater.immediate);
  }
  if (plugin.app.vault && typeof plugin.app.vault.on === "function") {
    plugin.registerEvent(
      plugin.app.vault.on("rename", (file, oldPath) => {
        if (typeof oldPath !== "string") return;
        const cur = model.state();
        if (cur.note?.path === oldPath || cur.file?.path === oldPath || deps.activeNote() === file.path) {
          updater.immediate();
        }
      }),
    );
  }
  plugin.register(deps.status.subscribe(() => (readActive() !== lastActive ? updater.immediate() : updater.deferred())));
  plugin.register(deps.cameIn.subscribe(updater.deferred));
  plugin.register(onLocalNewUpdate(plugin, scheduleAskPeople));
  return { model, reveal };
}
