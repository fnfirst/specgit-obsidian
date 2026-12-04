import type { App, EventRef } from "obsidian";
import { docKey, documentFor, type DocumentRef, type MappingSettings } from "../mapping";

export const BACKGROUND_RELEASE_MS = 25_000;

export const PRESSURE_ROOM_THRESHOLD = 8;

export const LIVE_NOTE_LIMIT = 10;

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
  parkForCap(): void;
}

export function evictHiddenEditors(
  editors: readonly ParkableEditor[],
  excludePath: string,
  activeCount: () => number,
  target: number = PRESSURE_ROOM_THRESHOLD,
  forCap = false,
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
    for (const editor of group) (forCap ? editor.parkForCap() : editor.parkForBackground());
    evicted++;
  }
  return evicted;
}

export function evictForNewRoom(editors: readonly ParkableEditor[], excludePath: string, activeCount: () => number): number {
  const atLimit = activeCount() >= LIVE_NOTE_LIMIT;
  return evictHiddenEditors(editors, excludePath, activeCount, atLimit ? LIVE_NOTE_LIMIT : PRESSURE_ROOM_THRESHOLD, atLimit);
}

interface Rooms {
  activeRefs(): DocumentRef[];
  heldRooms(): Array<{ room: string; ref: DocumentRef }>;
  retryFull(): void;
}

interface Tokens {
  askForBridge(doc: DocumentRef, options: { active?: boolean; visible?: boolean }): Promise<unknown>;
}

export class VisibilityReport {
  private readonly reported = new Map<string, boolean>();

  constructor(
    private readonly app: App,
    private readonly settings: () => MappingSettings,
    private readonly rooms: () => Rooms,
    private readonly tokens: () => Tokens,
  ) {}

  isActive(ref: DocumentRef): boolean {
    const active = this.app.workspace.getActiveFile()?.path;
    const doc = active && isPathActiveInWorkspace(this.app, active) ? documentFor(this.settings(), active) : null;
    return doc !== null && docKey(doc) === docKey(ref);
  }

  private onScreen(): Set<string> {
    const keys = new Set<string>();
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const path = (leaf.view as { file?: { path?: string } }).file?.path;
      const doc = path === undefined ? null : documentFor(this.settings(), path);
      if (path !== undefined && doc !== null && isPathVisibleInWorkspace(this.app, path) === true) keys.add(docKey(doc));
    }
    return keys;
  }

  watch(): EventRef[] {
    return [this.app.workspace.on("layout-change", () => this.check()), this.app.workspace.on("active-leaf-change", () => this.check())];
  }

  held(): Array<{ room: string; visible: boolean }> {
    const visible = this.onScreen();
    return this.rooms().heldRooms().slice(0, 50).map(({ room, ref }) => ({ room, visible: visible.has(docKey(ref)) }));
  }

  visibleOf(doc: DocumentRef): boolean {
    const visible = this.onScreen().has(docKey(doc));
    this.reported.set(docKey(doc), visible);
    return visible;
  }

  check(): void {
    const visible = this.onScreen();
    const held = new Set<string>();
    for (const ref of this.rooms().activeRefs()) {
      const key = docKey(ref);
      held.add(key);
      const now = visible.has(key);
      if (this.reported.get(key) === now) continue;
      this.reported.set(key, now);
      void this.tokens()
        .askForBridge(ref, { visible: now, ...(this.isActive(ref) ? { active: true } : {}) })
        .catch(() => undefined)
        .then(() => this.rooms().retryFull());
    }
    for (const key of [...this.reported.keys()]) if (!held.has(key)) this.reported.delete(key);
  }
}
