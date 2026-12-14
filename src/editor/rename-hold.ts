import { type DocumentRef, docKey } from "../mapping";

export const RENAME_HOLD_MS = 10_000;
const REMEMBER_MS = 60_000;
const REMEMBERED = 8;

export interface Held {
  path: string;
  ref: DocumentRef;
  base: string | null;
  waiting: Promise<boolean> | null;
}

export class RenameBases {
  private readonly remembered = new Map<string, { text: string; at: number }>();
  private held: Held | null = null;
  private turn = 0;
  private timer: number | null = null;

  remember(old: DocumentRef, text: string): void {
    this.remembered.set(docKey(old), { text, at: Date.now() });
    if (this.remembered.size > REMEMBERED) this.remembered.delete(this.remembered.keys().next().value!);
  }

  recall(next: DocumentRef): string | null {
    const found = this.remembered.get(docKey(next));
    this.remembered.delete(docKey(next));
    return found !== undefined && Date.now() - found.at <= REMEMBER_MS ? found.text : null;
  }

  bound(ref: DocumentRef | null): void {
    if (ref) this.remembered.delete(docKey(ref));
    for (const [key, entry] of this.remembered) if (Date.now() - entry.at > REMEMBER_MS) this.remembered.delete(key);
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
    this.held = null;
    this.turn += 1;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    return held;
  }

  hold(from: string, held: Held, outcomeOf: (from: string) => Promise<boolean> | null, release: (base: string | null) => void): void {
    this.take(null);
    const turn = this.turn;
    this.held = held;
    const end = (moved: boolean): void => {
      if (this.turn !== turn) return;
      this.take(null);
      release(moved ? held.base : null);
    };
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
