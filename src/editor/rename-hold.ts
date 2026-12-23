import { type DocumentRef, docKey } from "../mapping";
import { RENAME_SETTLES_MS } from "./note-editor-helpers";

export const RENAME_HOLD_MS = 120_000;
const REMEMBER_MS = 60_000;
const REMEMBERED = 8;

export interface Held {
  path: string;
  ref: DocumentRef;
  base: string | null;
  sure: string | null;
  room: Uint8Array | null;
  waiting: Promise<boolean> | null;
}

export class RenameBases {
  private readonly remembered = new Map<string, { text: string; at: number }>();
  private held: Held | null = null;
  private turn = 0;
  private timer: number | null = null;
  private end: (() => void) | null = null;
  private fresh: { path: string; at: number; waits: boolean } | null = null;

  remember(old: DocumentRef, text: string): void {
    this.remembered.set(docKey(old), { text, at: Date.now() });
    if (this.remembered.size > REMEMBERED) this.remembered.delete(this.remembered.keys().next().value!);
  }

  recall(next: DocumentRef): string | null {
    const found = this.remembered.get(docKey(next));
    this.remembered.delete(docKey(next));
    return found !== undefined && Date.now() - found.at <= REMEMBER_MS ? found.text : null;
  }

  renamed(from: string, to: string, live: boolean): void {
    const at = this.fresh?.path === from ? this.fresh.at : live ? Date.now() : null;
    this.fresh = at === null ? null : { path: to, at, waits: false };
  }

  interrupted(): void {
    this.fresh = null;
  }

  justRenamed(path: string): boolean {
    return this.fresh?.path === path && Date.now() - this.fresh.at < RENAME_SETTLES_MS;
  }

  awaits(path: string): boolean {
    return this.justRenamed(path) && this.fresh!.waits;
  }

  bound(ref: DocumentRef | null, path: string): boolean {
    const again = this.justRenamed(path);
    this.fresh = null;
    if (ref) this.remembered.delete(docKey(ref));
    for (const [key, entry] of this.remembered) if (Date.now() - entry.at > REMEMBER_MS) this.remembered.delete(key);
    return again;
  }

  clear(): void {
    this.remembered.clear();
    this.take(null);
  }

  heldAt(path: string): DocumentRef | null {
    return this.held?.path === path ? this.held.ref : null;
  }

  take(path: string | null): Held | null {
    const held = this.held !== null && this.held.path === path ? this.held : null;
    this.held = this.end = null;
    this.turn += 1;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    return held;
  }

  giveUp(): void {
    this.end?.();
  }

  hold(from: string, held: Held, outcomeOf: (from: string) => Promise<boolean> | null, release: (moved: boolean) => void): void {
    this.take(null);
    const turn = this.turn;
    this.held = held;
    if (this.fresh?.path === held.path) this.fresh.waits = true;
    const end = (moved: boolean): void => {
      if (this.turn !== turn) return;
      this.take(null);
      if (!moved && this.fresh?.path === held.path) this.fresh.waits = false;
      release(moved);
    };
    this.end = () => end(false);
    void Promise.resolve().then(() => {
      if (this.turn !== turn) return;
      const waiting = outcomeOf(from) ?? held.waiting;
      if (waiting === null) return end(false);
      held.waiting = waiting;
      this.timer = window.setTimeout(() => end(false), RENAME_HOLD_MS);
      void waiting.then(end, () => end(false));
    });
  }
}
