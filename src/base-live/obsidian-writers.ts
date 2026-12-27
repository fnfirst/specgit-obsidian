import type { Plugin, TAbstractFile, WorkspaceLeaf } from "obsidian";
import { type OnWindow, watchWindows } from "../windows";
import { ANY_MENU, COMMITTED_AFTER_MS, EMBED, TOOLBAR_MENU, embedFile, markedIn, moveToView, openBoxes, paneData, paneFile, paneViewName, rootOf, showsNoMenu } from "./bases-internals";
import type { BaseWriters } from "./writers";

type PaneNow = ReturnType<BaseWriters["panes"]>[number];
type FieldsNow = ReturnType<BaseWriters["fields"]>;

interface Surface {
  el: Element;
  leaf: WorkspaceLeaf | null;
  pane: string | null;
  path: string | null;
}

interface Box {
  id: string;
  owner: Surface | null;
  openedAt: number;
  lastKeyAt: number;
}

interface SeenBox extends Box {
  menu: Element;
}

const KEPT_MS = 10_000;

const keyOf = (surface: Surface): string | Element => surface.pane ?? surface.el;

const EVENTS = ["pointerdown", "pointerup", "click", "auxclick", "contextmenu", "keydown", "keyup", "input", "focusout"];

const KEY_EVENTS: ReadonlySet<string> = new Set(["keydown", "keyup", "input"]);

const elementOf = (target: EventTarget | null): Element | null => (target !== null && "closest" in target ? (target as Element) : null);

export class ObsidianBaseWriters implements BaseWriters {
  private readonly ids = new WeakMap<WorkspaceLeaf, string>();
  private made = 0;
  private readonly owners = new Map<Element, Surface | null>();
  private readonly boxes = new Map<Element, SeenBox>();
  private readonly unwatched = new Map<string | Element, Box>();
  private readonly closed = new Map<string | null, number>();
  private readonly inputs = new Map<string, number>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly paneListeners = new Set<() => void>();
  private readonly changed = new Set<Surface | null>();
  private readonly pending = new Set<Surface>();
  private readonly uncommitted = new Set<Surface>();
  private commitTimer: number | null = null;
  private readonly shown = new Map<WorkspaceLeaf, string | null>();
  private lastSurface: Surface | null = null;
  private watching: { stop: () => void; observer: MutationObserver; observed: WeakSet<Element> } | null = null;
  private timer: number | null = null;
  private unhookPanes: (() => void) | null = null;

  constructor(private readonly plugin: Plugin) {
    plugin.register(() => {
      this.listeners.clear();
      this.paneListeners.clear();
      this.unwatch();
      this.unhookPanes?.();
    });
  }

  panes(path: string): PaneNow[] {
    return this.paneLeaves(path).map((leaf) => ({ id: this.idOf(leaf), data: paneData(leaf) }));
  }

  paths(): string[] {
    return [...new Set(this.baseLeaves().flatMap((leaf) => paneFile(leaf) ?? []))];
  }

  hasPane(path: string): boolean {
    return this.paneLeaves(path).length > 0;
  }

  fields(path: string): FieldsNow {
    this.reconcile();
    const counts = this.countsFor(path);
    const open = [...this.boxes.values(), ...this.unwatched.values()].flatMap((box) => {
      const { id, owner, openedAt } = box;
      const at = owner === null ? null : this.pathOf(owner);
      if (!counts(at)) return [];
      const unseen = owner !== null && this.unwatched.get(keyOf(owner)) === box;
      const field = { id, pane: owner?.pane ?? null, openedAt, lastKeyAt: unseen ? Date.now() : box.lastKeyAt };
      return [at === null ? { ...field, unknown: true as const } : field];
    });
    const closedAt = Math.max(0, ...[...this.closed].filter(([at]) => counts(at)).map(([, when]) => when));
    return { open, closedAt: closedAt === 0 ? null : closedAt };
  }

  lastInputAt(path: string): number | null {
    this.reconcile();
    return this.inputs.get(path) ?? null;
  }

  onInputAppliedWhileListed(path: string, listener: () => void): () => void {
    const own = (): void => listener();
    const set = this.listeners.get(path) ?? new Set();
    this.listeners.set(path, set.add(own));
    this.watch();
    return () => {
      set.delete(own);
      if (set.size > 0 || this.listeners.get(path) !== set) return;
      this.listeners.delete(path);
      if (this.listeners.size === 0) this.unwatch();
    };
  }

  onPanes(listener: () => void): () => void {
    const own = (): void => listener();
    this.paneListeners.add(own);
    this.hookPanes();
    return () => {
      this.paneListeners.delete(own);
      if (this.paneListeners.size === 0) this.unhookPanes?.();
    };
  }

  showView(path: string, from: string, to: string): void {
    for (const leaf of this.paneLeaves(path)) {
      if (!this.shown.has(leaf)) {
        if (this.shown.size === 0) queueMicrotask(() => this.shown.clear());
        this.shown.set(leaf, paneViewName(leaf));
      }
      if (this.shown.get(leaf) === from) moveToView(leaf, path, to);
    }
  }

  private leaves(): WorkspaceLeaf[] {
    const leaves: WorkspaceLeaf[] = [];
    this.plugin.app.workspace?.iterateAllLeaves?.((leaf) => void leaves.push(leaf));
    return leaves;
  }

  private docs(): Set<Document> {
    return new Set(this.leaves().flatMap((leaf) => {
      const doc = rootOf(leaf)?.ownerDocument;
      return doc ? [doc] : [];
    }));
  }

  private baseLeaves(): WorkspaceLeaf[] {
    return this.plugin.app.workspace?.getLeavesOfType?.("bases") ?? [];
  }

  private paneLeaves(path: string): WorkspaceLeaf[] {
    return this.baseLeaves().filter((leaf) => paneFile(leaf) === path);
  }

  private idOf(leaf: WorkspaceLeaf): string {
    const id = this.ids.get(leaf) ?? `pane-${++this.made}`;
    this.ids.set(leaf, id);
    return id;
  }

  private leafAround(el: Element): WorkspaceLeaf | undefined {
    return this.leaves().find((leaf) => rootOf(leaf)?.contains?.(el) === true);
  }

  private embedSurface(embed: Element): Surface {
    return { el: embed, leaf: null, pane: null, path: embedFile(this.plugin.app, this.leafAround(embed), embed) };
  }

  private paneSurface(leaf: WorkspaceLeaf): Surface {
    return { el: rootOf(leaf), leaf, pane: this.idOf(leaf), path: paneFile(leaf) };
  }

  private pathOf(surface: Surface): string | null {
    const { el, leaf } = surface;
    const now = leaf !== null ? paneFile(leaf) : el.isConnected ? embedFile(this.plugin.app, this.leafAround(el), el) : null;
    surface.path = now ?? surface.path;
    return surface.path;
  }

  private embeds(): Surface[] {
    return [...this.docs()].flatMap((doc) => [...doc.querySelectorAll(EMBED)]).map((embed) => this.embedSurface(embed));
  }

  private surfaces(): Surface[] {
    const panes = this.baseLeaves().filter((leaf) => paneFile(leaf) !== null && rootOf(leaf) !== undefined).map((leaf) => this.paneSurface(leaf));
    return [...this.embeds(), ...panes];
  }

  private countsFor(path: string): (at: string | null) => boolean {
    let here: boolean | undefined;
    return (at) => {
      if (at !== null) return at === path;
      here ??= this.hasPane(path) || this.embeds().some((embed) => embed.path === path);
      return here;
    };
  }

  private surfaceAt(target: Element): Surface | null {
    const embed = target.closest(EMBED);
    if (embed !== null) return this.embedSurface(embed);
    const leaf = this.baseLeaves().find((one) => paneFile(one) !== null && rootOf(one)?.contains?.(target) === true);
    return leaf === undefined ? null : this.paneSurface(leaf);
  }

  private ownerOf(menu: Element): Surface | null {
    const known = this.owners.get(menu);
    if (known !== undefined) return known;
    const marked = this.surfaces().filter((one) => one.el.ownerDocument === menu.ownerDocument && markedIn(one.el) !== null);
    const last = this.lastSurface;
    const lastHere = last !== null && last.el.isConnected && last.el.ownerDocument === menu.ownerDocument;
    const owner = marked.length === 1 ? marked[0]! : lastHere && (marked.length === 0 || marked.some((one) => one.el === last.el)) ? last : null;
    this.owners.set(menu, owner);
    return owner;
  }

  private reconcile(): void {
    const now = Date.now();
    const docs = this.docs();
    const open = new Set<Element>();
    for (const doc of docs) {
      for (const menu of doc.querySelectorAll(TOOLBAR_MENU)) this.observe(menu, { childList: true, subtree: true });
      for (const { menu, form } of openBoxes(doc)) {
        open.add(form);
        if (this.boxes.has(form)) continue;
        const owner = this.ownerOf(menu);
        this.boxes.set(form, { id: `field-${++this.made}`, menu, owner, openedAt: now, lastKeyAt: now });
        if (this.listeners.size > 0) this.changed.add(owner);
      }
    }
    for (const [form, box] of this.boxes) {
      if (open.has(form)) continue;
      this.boxes.delete(form);
      this.closed.set(box.owner?.path ?? null, now);
      if (this.listeners.size > 0) this.changed.add(box.owner);
    }
    for (const menu of this.owners.keys()) if (!menu.isConnected || !docs.has(menu.ownerDocument)) this.owners.delete(menu);
    this.reconcileUnwatched(docs, now);
    for (const times of [this.closed, this.inputs]) for (const [path, at] of times) if (now - at > KEPT_MS) times.delete(path);
  }

  private reconcileUnwatched(docs: Set<Document>, now: number): void {
    if (this.unwatched.size === 0 && [...docs].every((doc) => doc.body === null || markedIn(doc.body) === null)) return;
    const marked = new Set<string | Element>();
    for (const owner of this.surfaces()) {
      const button = markedIn(owner.el);
      if (button === null) continue;
      const key = keyOf(owner);
      marked.add(key);
      this.observe(button, { attributeFilter: ["class"] });
      if (this.unwatched.has(key) || !showsNoMenu(owner.el.ownerDocument)) continue;
      this.unwatched.set(key, { id: `field-${++this.made}`, owner, openedAt: now, lastKeyAt: now });
      if (this.listeners.size > 0) this.changed.add(owner);
    }
    for (const { owner } of this.boxes.values()) if (owner !== null) this.unwatched.delete(keyOf(owner));
    for (const [key, { owner }] of this.unwatched) {
      if (marked.has(key) || owner === null) continue;
      this.unwatched.delete(key);
      this.closed.set(owner.path, now);
      if (owner.path !== null) this.inputs.set(owner.path, now);
      this.pending.add(owner);
      if (this.listeners.size > 0) {
        this.later();
        this.afterCommit(owner);
      }
    }
  }

  private observe(el: Element, options: MutationObserverInit): void {
    if (this.watching === null || this.watching.observed.has(el)) return;
    this.watching.observed.add(el);
    this.watching.observer.observe(el, options);
  }

  private watch(): void {
    if (this.watching !== null) return;
    const observer = new MutationObserver(() => {
      this.reconcile();
      this.fire(this.changedSurfaces());
    });
    const { workspace } = this.plugin.app;
    const closing = workspace.on("window-close", (_window, win) => {
      for (const menu of this.owners.keys()) if (menu.ownerDocument === win.document) this.owners.delete(menu);
    });
    const renamed = this.plugin.app.vault.on("rename", (file, from) => this.renamed(file, from));
    const unwatchWindows = watchWindows(this.plugin, (win: Window, on: OnWindow) => {
      observer.observe(win.document.body, { childList: true });
      for (const type of EVENTS) on(win, type, (event) => this.heard(event), { capture: true });
    });
    const stop = (): void => {
      unwatchWindows();
      workspace.offref(closing);
      this.plugin.app.vault.offref(renamed);
    };
    this.watching = { stop, observer, observed: new WeakSet() };
  }

  private unwatch(): void {
    this.watching?.stop();
    this.watching?.observer.disconnect();
    this.watching = null;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (this.commitTimer !== null) window.clearTimeout(this.commitTimer);
    this.commitTimer = null;
    this.lastSurface = null;
    for (const kept of [this.owners, this.boxes, this.unwatched, this.closed, this.inputs, this.changed, this.pending, this.uncommitted]) kept.clear();
  }

  private renamed({ path }: TAbstractFile, from: string): void {
    const held = [...this.boxes.values(), ...this.unwatched.values()].map((box) => box.owner);
    for (const surface of [...held, ...this.owners.values(), ...this.changed, ...this.pending, ...this.uncommitted, this.lastSurface]) if (surface?.path === from) surface.path = path;
    for (const times of [this.closed, this.inputs]) {
      const at = times.get(from);
      if (at === undefined) continue;
      times.delete(from);
      times.set(path, at);
    }
  }

  private heard(event: Event): void {
    const target = elementOf(event.target);
    if (target === null) return;
    if (event.type === "focusout") return this.leftMenu(target);
    this.reconcile();
    const menu = target.closest(ANY_MENU);
    let surface = this.lastSurface;
    if (menu !== null) surface = menu.matches(TOOLBAR_MENU) ? this.ownerOf(menu) : this.lastSurface;
    else if (target !== target.ownerDocument.body) surface = this.lastSurface = this.surfaceAt(target);
    const now = Date.now();
    if (surface !== null) {
      const path = this.pathOf(surface);
      if (path !== null) this.inputs.set(path, now);
      this.pending.add(surface);
      this.afterCommit(surface);
    }
    if (KEY_EVENTS.has(event.type)) for (const box of this.boxes.values()) if (box.menu === menu) box.lastKeyAt = now;
    this.later();
  }

  private leftMenu(target: Element): void {
    const menu = target.closest(TOOLBAR_MENU);
    const owner = menu === null ? null : this.ownerOf(menu);
    if (owner !== null) this.fire([owner]);
  }

  private later(): void {
    if (this.timer !== null) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.reconcile();
      const surfaces = [...this.pending, ...this.changedSurfaces()];
      this.pending.clear();
      this.fire(surfaces);
    }, 0);
  }

  private afterCommit(surface: Surface): void {
    this.uncommitted.add(surface);
    if (this.commitTimer !== null) window.clearTimeout(this.commitTimer);
    this.commitTimer = window.setTimeout(() => {
      this.commitTimer = null;
      const surfaces = [...this.uncommitted];
      this.uncommitted.clear();
      this.fire(surfaces);
    }, COMMITTED_AFTER_MS);
  }

  private changedSurfaces(): Surface[] {
    const surfaces = [...this.changed].flatMap((owner) => (owner === null ? this.surfaces() : [owner]));
    this.changed.clear();
    return surfaces;
  }

  private listed({ el, leaf }: Surface): boolean {
    return leaf === null ? el.isConnected : this.baseLeaves().includes(leaf);
  }

  private fire(surfaces: readonly Surface[]): void {
    const paths = new Set(surfaces.filter((surface) => this.listed(surface)).flatMap((surface) => this.pathOf(surface) ?? []));
    for (const path of paths) for (const listener of this.listeners.get(path) ?? []) listener();
  }

  private hookPanes(): void {
    if (this.unhookPanes !== null) return;
    const { workspace, vault } = this.plugin.app;
    const changed = (): void => this.paneListeners.forEach((listener) => listener());
    const refs = [workspace.on("layout-change", changed), workspace.on("file-open", changed), workspace.on("window-close", changed)];
    const renamed = vault.on("rename", changed);
    this.unhookPanes = () => {
      for (const ref of refs) workspace.offref(ref);
      vault.offref(renamed);
      this.unhookPanes = null;
    };
  }
}
