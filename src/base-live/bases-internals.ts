import type { App, WorkspaceLeaf } from "obsidian";

interface ViewLike {
  containerEl: HTMLElement;
  file?: { path?: unknown } | null;
  getViewType(): string;
  getViewData?: () => unknown;
  canvas?: { nodes?: unknown };
}

interface CanvasNodeLike {
  nodeEl?: { contains?: (other: Node) => boolean };
  file?: { path?: unknown } | null;
}

export const TOOLBAR_MENU = ".menu.bases-toolbar-menu";
export const ANY_MENU = ".menu, .suggestion-container, .cm-tooltip";
export const EMBED = ".bases-embed";
export const COMMITTED_AFTER_MS = 300;

const FORMULA_BOX = `${TOOLBAR_MENU}:not(.bases-toolbar-filter-menu) .cm-content`;
const RENAME_FORM = `${TOOLBAR_MENU}.bases-toolbar-views-menu .view-config-menu`;

export function known<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

const viewOf = (leaf: WorkspaceLeaf): ViewLike => leaf.view;

export const rootOf = (leaf: WorkspaceLeaf): HTMLElement => viewOf(leaf).containerEl;

export function paneFile(leaf: WorkspaceLeaf): string | null {
  return known(() => {
    const view = viewOf(leaf);
    if (view.getViewType() !== "bases") return null;
    return textOrNull(view.file?.path ?? leaf.getViewState().state?.file);
  }, null);
}

export function paneData(leaf: WorkspaceLeaf): string | null {
  return known(() => textOrNull(viewOf(leaf).getViewData?.()), null);
}

export function paneViewName(leaf: WorkspaceLeaf): string | null {
  return known(() => textOrNull(leaf.getViewState().state?.viewName), null);
}

export function moveToView(leaf: WorkspaceLeaf, path: string, viewName: string): void {
  known(() => void leaf.setViewState({ type: "bases", state: { file: path, viewName } }).catch(() => undefined), undefined);
}

export function openBoxes(doc: Document): Array<{ menu: Element; form: Element }> {
  const forms = [...doc.querySelectorAll(FORMULA_BOX)].filter((box) => box.closest(".view-config-menu") === null);
  return [...forms, ...doc.querySelectorAll(RENAME_FORM)].flatMap((form) => {
    const menu = form.closest(TOOLBAR_MENU);
    return menu === null ? [] : [{ menu, form }];
  });
}

const NEW_ITEM_BUTTON = ".bases-toolbar-new-item-menu";

export const markedIn = (surface: Element): Element | null => [...surface.querySelectorAll(".has-active-menu")].find((one) => one.closest(NEW_ITEM_BUTTON) === null) ?? null;

export const showsNoMenu = (doc: Document): boolean => doc.querySelector(".menu") === null;

const NOTE_EMBED = ".internal-embed, .markdown-embed";

function outerEmbeds(embed: Element): Element[] {
  const outer: Element[] = [];
  for (let at = embed.parentElement?.closest(NOTE_EMBED); at; at = at.parentElement?.closest(NOTE_EMBED)) outer.unshift(at);
  return outer;
}

export function embedFile(app: App, leaf: WorkspaceLeaf | undefined, embed: Element): string | null {
  return known(() => {
    const view = leaf === undefined ? undefined : viewOf(leaf);
    const resolve = (src: string, from: string): string | null => {
      const link = src.split("#")[0]!;
      return link === "" ? from : textOrNull(app.metadataCache.getFirstLinkpathDest(link, from)?.path);
    };
    const src = embed.getAttribute("src");
    if (src !== null) {
      let from: string | null = textOrNull(view?.file?.path) ?? "";
      for (const outer of outerEmbeds(embed)) {
        const note = outer.getAttribute("src");
        from = note === null || from === null ? null : resolve(note, from);
      }
      return from === null ? null : resolve(src, from);
    }
    const nodes = view?.canvas?.nodes;
    if (!(nodes instanceof Map)) return null;
    const node = ([...nodes.values()] as CanvasNodeLike[]).find((one) => one.nodeEl?.contains?.(embed) === true);
    return textOrNull(node?.file?.path);
  }, null);
}
