import type { App } from "obsidian";
import { type DocumentRef, docKey as keyOf } from "../mapping";
import { PressClaim } from "./press";

export interface DisconnectedStore {
  load(): string[];
  save(keys: string[]): void;
}

const DISCONNECTED_KEY = "specgit-disconnected";

export const disconnectedStore = (app: Pick<App, "loadLocalStorage" | "saveLocalStorage">): DisconnectedStore => ({
  load: () => {
    const stored = app.loadLocalStorage(DISCONNECTED_KEY) as unknown;
    return Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : [];
  },
  save: (keys) => app.saveLocalStorage(DISCONNECTED_KEY, keys),
});

export class Connections {
  private readonly chosen = new Map<string, boolean>();
  private readonly off: Set<string>;
  private readonly resumed = new Set<string>();
  private readonly retries = new Set<string>();
  private readonly asked = new Set<string>();
  private readonly settledChoice = new Map<string, { text: string; base: string | null }>();
  private readonly seamlessMoved = new Set<string>();
  private readonly pressed = new Map<string, PressClaim>();
  private readonly listeners = new Set<() => void>();
  private readonly choiceListeners = new Set<() => void>();

  constructor(
    private readonly byDefault: (doc: DocumentRef, parked: boolean) => boolean = () => false,
    private readonly store: DisconnectedStore | null = null,
  ) {
    this.off = new Set(store?.load() ?? []);
  }

  wants(doc: DocumentRef, parked = false): boolean {
    const key = keyOf(doc);
    return !this.asked.has(key) && (this.chosen.get(key) ?? (this.off.has(key) ? false : this.byDefault(doc, parked)));
  }

  hasExplicitConnect(doc: DocumentRef): boolean {
    return this.chosen.get(keyOf(doc)) === true;
  }

  isDisconnected(doc: DocumentRef): boolean {
    const key = keyOf(doc);
    return this.asked.has(key) || this.chosen.get(key) === false || (this.chosen.get(key) === undefined && this.off.has(key));
  }

  isAsked(doc: DocumentRef): boolean {
    return this.asked.has(keyOf(doc));
  }

  leaveAsked(doc: DocumentRef): void {
    this.choose(doc, false, false);
    this.asked.add(keyOf(doc));
    this.notifyChoices();
  }

  askedDocs(): DocumentRef[] {
    return [...this.asked].map((key) => ({ repo: key.slice(0, key.indexOf("\0")), path: key.slice(key.indexOf("\0") + 1) }));
  }

  moveAsked(from: DocumentRef | null, to: DocumentRef | null): void {
    if (from === null || !this.asked.delete(keyOf(from))) return;
    if (to !== null && to.repo === from.repo) this.asked.add(keyOf(to));
    this.notifyChoices();
  }

  isPausedOffline(doc: DocumentRef, stayOn: boolean): boolean {
    return stayOn && this.isDisconnected(doc);
  }

  isSeamlessMoved(doc: DocumentRef): boolean {
    return this.seamlessMoved.has(keyOf(doc));
  }

  clearSeamlessMoved(doc: DocumentRef): void {
    this.seamlessMoved.delete(keyOf(doc));
  }

  pinOn(docs: Iterable<DocumentRef>): void {
    for (const doc of docs) {
      const key = keyOf(doc);
      if (this.chosen.get(key) === false || this.off.has(key) || this.asked.has(key)) continue;
      this.chosen.set(key, true);
    }
  }

  isResuming(doc: DocumentRef): boolean {
    return this.resumed.has(keyOf(doc));
  }

  consumeResuming(doc: DocumentRef): boolean {
    return this.resumed.delete(keyOf(doc));
  }

  consumeRetry(doc: DocumentRef): boolean {
    return this.retries.delete(keyOf(doc));
  }

  consumeSettledChoice(doc: DocumentRef): { text: string; base: string | null } | null {
    const key = keyOf(doc);
    const found = this.settledChoice.get(key) ?? null;
    this.settledChoice.delete(key);
    return found;
  }

  resumeFromChoice(doc: DocumentRef, resolved?: { text: string; base: string | null }): void {
    const key = keyOf(doc);
    this.release(key);
    if (this.byDefault(doc, false)) this.chosen.delete(key);
    else this.chosen.set(key, true);
    this.resumed.delete(key);
    if (resolved) this.settledChoice.set(key, resolved);
    else this.settledChoice.delete(key);
    if (this.off.delete(key)) this.keepOff();
    this.notifyChoices();
  }

  private keepOff(): void {
    this.store?.save([...this.off]);
  }

  private notifyChoices(): void {
    this.listeners.forEach((listener) => listener());
    this.choiceListeners.forEach((listener) => listener());
  }

  private release(key: string): void {
    this.asked.delete(key);
    this.pressed.get(key)?.drop();
    this.pressed.delete(key);
  }

  choose(doc: DocumentRef, on: boolean, lasting = true, pressed: PressClaim | null = null): void {
    const key = keyOf(doc);
    this.release(key);
    if (on && pressed !== null) this.pressed.set(key, pressed);
    else pressed?.drop();
    const wasDisconnected = this.isDisconnected(doc);
    if (on && this.byDefault(doc, false)) this.chosen.delete(key);
    else this.chosen.set(key, on);
    if (on && wasDisconnected) this.resumed.add(key);
    else if (!on) {
      this.resumed.delete(key);
      this.settledChoice.delete(key);
      this.seamlessMoved.delete(key);
    }
    if (on) this.retries.add(key);
    else this.retries.delete(key);
    const offChanged = on ? this.off.delete(key) : lasting && !this.off.has(key) && (this.off.add(key), true);
    if (offChanged) this.keepOff();
    this.notifyChoices();
  }

  pressedFrom(doc: DocumentRef): PressClaim | null {
    const key = keyOf(doc);
    const claim = this.pressed.get(key);
    if (claim === undefined) return null;
    if (claim.fresh) return claim;
    this.release(key);
    return null;
  }

  defaultsChanged(): void {
    this.listeners.forEach((listener) => listener());
  }

  move(from: DocumentRef, to: DocumentRef | null, options?: { preserveLive?: boolean }): void {
    if (to !== null && to.repo !== from.repo) return;
    this.moveAsked(from, to);
    const key = keyOf(from);
    const choice = this.chosen.get(key);
    const wasOff = this.off.delete(key);
    this.resumed.delete(key);
    this.retries.delete(key);
    this.settledChoice.delete(key);
    this.seamlessMoved.delete(key);
    this.release(key);
    if (wasOff) {
      if (to) this.off.add(keyOf(to));
      this.keepOff();
    }
    if (choice === undefined) {
      if (!wasOff && options?.preserveLive === true && to && to.repo === from.repo) {
        const nextKey = keyOf(to);
        this.chosen.set(nextKey, true);
        this.seamlessMoved.add(nextKey);
      }
      return;
    }
    this.chosen.delete(key);
    if (to && (!choice || to.repo === from.repo)) {
      const nextKey = keyOf(to);
      this.chosen.set(nextKey, choice);
      if (choice && options?.preserveLive === true) this.seamlessMoved.add(nextKey);
    }
  }

  forget(doc: DocumentRef, options?: { deferSave?: boolean }): boolean {
    const key = keyOf(doc);
    this.chosen.delete(key);
    this.resumed.delete(key);
    this.retries.delete(key);
    this.settledChoice.delete(key);
    this.seamlessMoved.delete(key);
    this.release(key);
    if (!this.off.delete(key)) return false;
    if (options?.deferSave !== true) this.keepOff();
    return true;
  }

  persistOff(): void {
    this.keepOff();
  }

  clearChosenOn(doc: DocumentRef): void {
    const key = keyOf(doc);
    this.seamlessMoved.delete(key);
    if (this.chosen.get(key) === true) this.chosen.delete(key);
  }

  clearDisconnected(repo?: string, options: { notify?: boolean; includeOffline?: boolean } = {}): void {
    const prefix = repo !== undefined ? `${repo}\0` : null;
    const matches = (key: string): boolean => prefix === null || key.startsWith(prefix);
    let offChanged = false;
    let chosenChanged = false;
    if (options.includeOffline === true) {
      for (const key of [...this.off, ...this.asked]) {
        if (matches(key)) {
          this.off.delete(key);
          this.asked.delete(key);
          this.resumed.add(key);
          offChanged = true;
        }
      }
    }
    for (const [key, on] of [...this.chosen]) {
      if (!on && matches(key) && (options.includeOffline === true || !this.off.has(key))) {
        this.chosen.delete(key);
        this.resumed.add(key);
        chosenChanged = true;
      }
    }
    if (!offChanged && !chosenChanged) return;
    if (offChanged) this.keepOff();
    if (options.notify !== false) this.notifyChoices();
  }

  reset(): void {
    this.chosen.clear();
    this.asked.clear();
    this.resumed.clear();
    this.retries.clear();
    this.settledChoice.clear();
    this.seamlessMoved.clear();
    this.pressed.forEach((claim) => claim.drop());
    this.pressed.clear();
    this.notifyChoices();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onChoice(listener: () => void): () => void {
    this.choiceListeners.add(listener);
    return () => this.choiceListeners.delete(listener);
  }
}
