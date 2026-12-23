import { Platform, type Plugin } from "obsidian";
import { hasPathCaseCollision, isRepoFile, placeOf, underMappingFolder, type MappingSettings } from "../mapping";
import { NAME_GUIDE_FAILS, NAME_GUIDE_WORKS, nameHint, nameHintWaitMs, newPathProblem, useNameLabel } from "../shared/review-flow";
import { watchWindows } from "../windows";
import { inlineTitleElementOf } from "./title-rescue";
import { HintView, type HintWords } from "./name-hint-view";

interface NameHintDeps {
  settings: () => MappingSettings;
  signedIn: () => boolean;
  hasRepoFile: (vaultPath: string) => boolean;
  forbidden?: RegExp;
}

interface Typing {
  execCommand(command: string, showUI: boolean, value: string): boolean;
}

interface Target {
  field: HTMLElement;
  path: string;
  folder: boolean;
  inNote: boolean;
}

const LIST_FIELD = ".nav-file-title-content, .nav-folder-title-content";
const OBSIDIAN_NOTE_BELOW = /[#^[\]|]/;
const WINDOWS_FORBIDDEN = /[*"\\/<>:|?]/;
const OTHERS_FORBIDDEN = /[\\/:]/;

const closestOf = (raw: unknown, selector: string): HTMLElement | null => {
  const el = raw as { closest?: (selector: string) => unknown } | null;
  return typeof el?.closest === "function" ? ((el.closest(selector) as HTMLElement | null) ?? null) : null;
};

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);

const baseOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

export function setUpNameHint(plugin: Plugin, deps: NameHintDeps): () => void {
  const { workspace, vault } = plugin.app;
  const forbidden = deps.forbidden ?? (Platform.isWin || Platform.isAndroidApp ? WINDOWS_FORBIDDEN : OTHERS_FORBIDDEN);
  const composing = new WeakSet<HTMLElement>();
  let shown: (Target & { suggestion: string | null }) | null = null;

  const view = new HintView(() => use());

  const targetOf = (raw: unknown): Target | null => {
    const title = inlineTitleElementOf(raw);
    if (title) {
      const leafEl = closestOf(title, ".workspace-leaf-content");
      let path: string | null = null;
      workspace.iterateAllLeaves(({ view: held }) => {
        const file = "file" in held ? (held.file as { path?: unknown } | null) : null;
        if (path === null && leafEl !== null && held.containerEl === leafEl && typeof file?.path === "string") path = file.path;
      });
      return path === null ? null : { field: title, path, folder: false, inNote: true };
    }
    const row = closestOf(raw, LIST_FIELD);
    const self = closestOf(row, ".is-being-renamed");
    const path = self?.getAttribute("data-path") ?? null;
    if (!row || !path) return null;
    return { field: row, path, folder: row.classList.contains("nav-folder-title-content"), inNote: false };
  };

  const eligible = (target: Target): boolean => {
    if (!deps.signedIn()) return false;
    const settings = deps.settings();
    return target.folder ? underMappingFolder(settings, target.path) !== null : isRepoFile(placeOf(settings, target.path));
  };

  const ownMessage = (target: Target, name: string): boolean => {
    if (forbidden.test(name) || name.startsWith(".")) return true;
    const entry = vault.getAbstractFileByPath(target.path);
    const extension = entry && "extension" in entry && typeof entry.extension === "string" ? entry.extension : "";
    const want = (extension !== "" && !target.folder ? `${name}.${extension}` : name).toLowerCase();
    return (entry?.parent?.children ?? []).some((one) => one !== entry && one.name.toLowerCase() === want);
  };

  const siblingsOf = (target: Target): Array<{ path: string; folder: boolean }> => {
    const entry = vault.getAbstractFileByPath(target.path);
    return (entry?.parent?.children ?? []).map((one) => ({ path: one.path, folder: "children" in one }));
  };

  const wordsFor = (target: Target): (HintWords & { suggestion: string | null; clear: boolean; waitMs: number }) | null => {
    const name = (target.field.textContent ?? "").trim();
    if (name === "" || !eligible(target)) return null;
    const tail = target.folder ? "/x.md" : `.${target.path.slice(target.path.lastIndexOf(".") + 1)}`;
    const problem = newPathProblem(`${name}${tail}`, { typing: true });
    if (!problem || ownMessage(target, name)) return null;
    if (!target.folder && name === baseOf(target.path) && deps.hasRepoFile(target.path)) return null;
    const suggestion = problem.suggestion?.endsWith(tail) ? problem.suggestion.slice(0, -tail.length) : null;
    const shaped = { ...problem, suggestion: suggestion === "" ? null : suggestion };
    const there = siblingsOf(target);
    const wanted = `${parentOf(target.path)}${shaped.suggestion}${target.folder ? "" : tail}`;
    const taken = shaped.suggestion !== null && (there.some((one) => one.path === wanted && one.path !== target.path) || hasPathCaseCollision(there, wanted, target.path));
    if (taken) shaped.suggestion = null;
    return {
      sentence: nameHint(shaped),
      works: NAME_GUIDE_WORKS,
      fails: NAME_GUIDE_FAILS,
      label: shaped.suggestion === null ? null : useNameLabel(shaped.suggestion),
      suggestion: shaped.suggestion,
      clear: target.inNote && OBSIDIAN_NOTE_BELOW.test(name),
      waitMs: nameHintWaitMs(problem),
    };
  };

  let renaming: MutationObserver | null = null;
  let waiting: { field: HTMLElement; cancel: () => void } | null = null;
  const hide = (): void => {
    waiting?.cancel();
    waiting = null;
    shown = null;
    renaming?.disconnect();
    renaming = null;
    view.hide();
  };

  const check = (raw: unknown): void => {
    const target = targetOf(raw);
    if (!target) return hide();
    if (composing.has(target.field)) return;
    const words = wordsFor(target);
    if (!words) return hide();
    if (words.waitMs === 0) return reveal(target, words);
    hide();
    const win = target.field.ownerDocument.defaultView;
    if (!win) return;
    const timer = win.setTimeout(() => {
      waiting = null;
      if (target.field.isConnected) reveal(target, words);
    }, words.waitMs);
    waiting = { field: target.field, cancel: () => win.clearTimeout(timer) };
  };

  const reveal = (target: Target, words: HintWords & { suggestion: string | null; clear: boolean }): void => {
    waiting?.cancel();
    waiting = null;
    const moved = shown?.field !== target.field;
    shown = { ...target, suggestion: words.suggestion };
    view.show(target.field, words, words.clear);
    if (moved || renaming === null) watchRename();
  };

  const use = (): void => {
    const field = shown?.field;
    const name = shown?.suggestion ?? null;
    if (!field || name === null || !field.isConnected) return;
    const doc = field.ownerDocument;
    const selection = doc.getSelection();
    const earlier = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
    const range = doc.createRange();
    range.selectNodeContents(field);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const editing: Typing = doc;
    if (editing.execCommand("insertText", false, name)) return;
    selection?.removeAllRanges();
    if (earlier) selection?.addRange(earlier);
  };

  const watchRename = (): void => {
    const field = shown?.field;
    const self = closestOf(field, ".is-being-renamed");
    renaming?.disconnect();
    renaming = null;
    if (!field || !self) return;
    const observer = new MutationObserver(() => {
      if (!self.classList.contains("is-being-renamed") || !field.isConnected) hide();
    });
    observer.observe(self, { attributes: true, attributeFilter: ["class"] });
    renaming = observer;
  };

  const stop = watchWindows(plugin, (win, on) => {
    const doc = win.document;
    on(doc, "input", (event) => {
      if ((event as InputEvent).isComposing) return;
      check(event.target);
    }, { capture: true });
    on(doc, "input", () => view.place());
    on(doc, "compositionstart", (event) => {
      const field = targetOf(event.target)?.field;
      if (!field) return;
      composing.add(field);
      waiting?.cancel();
      waiting = null;
    }, { capture: true });
    on(doc, "compositionend", (event) => {
      const field = targetOf(event.target)?.field;
      if (field) composing.delete(field);
      if (field) check(event.target);
    }, { capture: true });
    on(doc, "focusout", (event) => {
      const field = inlineTitleElementOf(event.target) ?? closestOf(event.target, LIST_FIELD);
      if (field) composing.delete(field);
      if (field && field === (shown?.field ?? waiting?.field)) hide();
    }, { capture: true });
    on(doc, "keydown", (event) => {
      const key = (event as KeyboardEvent).key;
      if (key === "Escape" || key === "Enter" || key === "Tab") hide();
    }, { capture: true });
    on(doc, "scroll", () => view.place(), { capture: true, passive: true });
    on(win, "resize", () => view.place());
    for (const type of ["keyboardWillShow", "keyboardDidShow", "keyboardWillHide"]) on(win, type, () => view.place());
  });

  const settle = (): void => {
    const field = shown?.field ?? waiting?.field;
    if (field && (!field.isConnected || field.ownerDocument.activeElement !== field)) hide();
  };
  plugin.registerEvent(workspace.on("active-leaf-change", settle));
  plugin.registerEvent(workspace.on("layout-change", settle));
  plugin.registerEvent(
    workspace.on("window-close", (_closed, win) => {
      if ((shown?.field ?? waiting?.field)?.ownerDocument === win.document) hide();
    }),
  );

  const stopAll = (): void => {
    stop();
    hide();
  };
  plugin.register(stopAll);
  return stopAll;
}
