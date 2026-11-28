import type { App } from "obsidian";

export const BACKGROUND_RELEASE_MS = 25_000;

export const PRESSURE_ROOM_THRESHOLD = 8;

export function isDomVisible(dom: HTMLElement): boolean {
  if (!dom.isConnected) return false;
  let current: HTMLElement | null = dom;
  while (current !== null) {
    if (current.hidden || current.style?.display === "none" || current.classList?.contains("is-hidden")) return false;
    current = current.parentElement;
  }
  return dom.offsetParent !== null;
}

interface LeafLike {
  containerEl?: HTMLElement;
  view?: { file?: { path?: string } | null };
  getViewState?: () => { state?: { file?: unknown } };
  parent?: { children?: unknown[]; currentTab?: unknown };
}

function leafPath(leaf: LeafLike): string | null {
  const fromView = leaf.view?.file?.path;
  if (typeof fromView === "string" && fromView !== "") return fromView;
  const fromState = leaf.getViewState?.().state?.file;
  return typeof fromState === "string" && fromState !== "" ? fromState : null;
}

function isLeafVisible(leaf: LeafLike): boolean {
  if (leaf.containerEl && !isDomVisible(leaf.containerEl)) return false;
  const parent = leaf.parent;
  if (parent && Array.isArray(parent.children) && typeof parent.currentTab === "number") {
    return parent.children[parent.currentTab] === leaf;
  }
  return true;
}

export function isPathVisibleInWorkspace(app: Pick<App, "workspace">, path: string): boolean | null {
  const leaves = app.workspace.getLeavesOfType("markdown") as unknown as LeafLike[];
  const matching = leaves.filter((leaf) => leafPath(leaf) === path);
  if (matching.length === 0) return null;
  return matching.some((leaf) => isLeafVisible(leaf));
}

export function isPathActiveInWorkspace(app: Pick<App, "workspace">, path: string): boolean {
  return app.workspace.getActiveFile()?.path === path;
}

export interface ParkableEditor {
  readonly notePath: string;
  readonly hasRoom: boolean;
  readonly hiddenSince: number;
  isEditorVisible(): boolean;
  parkForBackground(): void;
}

export function evictHiddenEditors(
  editors: readonly ParkableEditor[],
  excludePath: string,
  activeCount: () => number,
  target: number = PRESSURE_ROOM_THRESHOLD,
): number {
  const byPath = new Map<string, ParkableEditor[]>();
  for (const editor of editors) {
    if (editor.notePath === excludePath || !editor.hasRoom) continue;
    const list = byPath.get(editor.notePath) ?? [];
    list.push(editor);
    byPath.set(editor.notePath, list);
  }
  const candidates: Array<{ since: number; group: ParkableEditor[] }> = [];
  for (const group of byPath.values()) {
    if (group.some((editor) => editor.isEditorVisible())) continue;
    const since = Math.min(...group.map((editor) => editor.hiddenSince));
    candidates.push({ since, group });
  }
  candidates.sort((a, b) => a.since - b.since);
  let evicted = 0;
  for (const { group } of candidates) {
    if (activeCount() < target) break;
    for (const editor of group) editor.parkForBackground();
    evicted++;
  }
  return evicted;
}
