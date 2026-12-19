import type { HashAlgorithm } from "../changes/blob-sha";
import type { CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { roomShas } from "./room-writes";
import type { StayState } from "./state";

type RebasedEntry = Pick<CacheEntry, "sha" | "sent" | "base">;
type ResolvedToMain = { target: string; preSha: string | null; preSent: string | null };
export type ConflictResolvedMeta = { mainBlob?: string; resolvedSha?: string; preSha?: string; clear?: boolean };

export const OWN_AUTOSAVES_PER_NOTE = 128;
export const OWN_PINNED_PER_NOTE = 16;

const PIN_PREFIX = "!";

const revOfText = (text: string, algo: HashAlgorithm): string => roomShas(text, algo).join("|");

const isPinned = (item: string): boolean => item.startsWith(PIN_PREFIX);

const stripPin = (item: string): string => (isPinned(item) ? item.slice(PIN_PREFIX.length) : item);

const revMatches = (rev: string, sha: string): boolean => rev === sha || rev.split("|").includes(sha);

const revOverlaps = (a: string, b: string): boolean => a === b || a.split("|").some((sha) => revMatches(b, sha));

export class OwnBlobs {
  private readonly rebasedSent = new Map<string, string>();
  private readonly resolvedToMain = new Map<string, ResolvedToMain>();
  private readonly pendingRebasedPaths = new Set<string>();

  constructor(
    private readonly state: StayState,
    private readonly onChange: () => void,
    private readonly hashAlgorithm: () => HashAlgorithm = () => state.data.hashAlgorithm ?? "sha1",
  ) {}

  stop(): void {
    this.rebasedSent.clear();
    this.resolvedToMain.clear();
    this.pendingRebasedPaths.clear();
  }

  private sentStillFromResolve(entry: RebasedEntry | undefined, rec: ResolvedToMain): boolean {
    if (entry === undefined) return false;
    const sentMatches = entry.sent === undefined || entry.sent === rec.target || (rec.preSent !== null && entry.sent === rec.preSent);
    if (!sentMatches) return false;
    return entry.base === rec.target || entry.sent === rec.target || (rec.preSent !== null && entry.sent === rec.preSent);
  }

  private matchesResolved(entry: RebasedEntry | undefined, rec: ResolvedToMain): boolean {
    if (!this.sentStillFromResolve(entry, rec)) return false;
    return entry!.sha === rec.target || (rec.preSha !== null && entry!.sha === rec.preSha);
  }

  recordResolvedConflict(path: string, looked: Looked | null, settled?: ConflictResolvedMeta): void {
    this.pendingRebasedPaths.delete(path);
    if (settled?.clear === true) {
      this.resolvedToMain.delete(path);
      this.rebasedSent.delete(path);
      return;
    }
    if (settled?.mainBlob !== undefined && settled.resolvedSha !== undefined) {
      if (settled.resolvedSha === settled.mainBlob) {
        const entry = looked?.files.get(path);
        this.resolvedToMain.set(path, { target: settled.resolvedSha, preSha: settled.preSha ?? settled.resolvedSha, preSent: entry?.sent ?? settled.resolvedSha });
      } else {
        this.resolvedToMain.delete(path);
        this.rebasedSent.delete(path);
      }
      return;
    }
    const entry = looked?.files.get(path);
    if (entry?.sent !== undefined && entry.sent === entry.base && entry.sha === entry.base) {
      this.resolvedToMain.set(path, { target: entry.sent, preSha: entry.sha, preSent: entry.sent });
      return;
    }
    this.resolvedToMain.delete(path);
    this.pendingRebasedPaths.add(path);
  }

  reconcileRebased(looked: Looked): void {
    for (const [path, rec] of this.resolvedToMain) {
      if (!this.sentStillFromResolve(looked.files.get(path), rec)) this.resolvedToMain.delete(path);
    }
    if (this.pendingRebasedPaths.size === 0) return;
    for (const path of this.pendingRebasedPaths) {
      const entry = looked.files.get(path);
      if (entry?.sent !== undefined && entry.sent === entry.base && entry.sha === entry.base) {
        this.resolvedToMain.set(path, { target: entry.sent, preSha: entry.sha, preSent: entry.sent });
      }
    }
    this.pendingRebasedPaths.clear();
  }

  noteRebasedSent(path: string, sha: string): void {
    this.rebasedSent.set(path, sha);
  }

  hasRebasedSent(path: string, entry: RebasedEntry | undefined): boolean {
    const rec = this.resolvedToMain.get(path);
    return rec !== undefined && this.matchesResolved(entry, rec);
  }

  isOwnEmptyDiff(path: string, entry: RebasedEntry | undefined): boolean {
    const rec = this.resolvedToMain.get(path);
    return rec !== undefined && this.sentStillFromResolve(entry, rec);
  }

  noteOutboundSent(path: string, entry: RebasedEntry | undefined): void {
    if (!this.hasRebasedSent(path, entry)) this.clearRebasedSent(path);
  }

  rebasedCallbacks(): {
    hasRebasedSent: (path: string, entry: RebasedEntry) => boolean;
    isOwnEmptyDiff: (path: string, entry: RebasedEntry) => boolean;
    consumeRebasedSent: (path: string, sha: string) => boolean;
    clearRebasedSent: (path: string, keep?: string) => void;
  } {
    return {
      hasRebasedSent: (path, entry) => this.hasRebasedSent(path, entry),
      isOwnEmptyDiff: (path, entry) => this.isOwnEmptyDiff(path, entry),
      consumeRebasedSent: (path, sha) => this.consumeRebasedSent(path, sha),
      clearRebasedSent: (path, keep) => this.clearRebasedSent(path, keep),
    };
  }

  clearRebasedSent(path: string, keepTarget?: string): void {
    this.pendingRebasedPaths.delete(path);
    const rec = this.resolvedToMain.get(path);
    if (rec !== undefined && (keepTarget === undefined || rec.target !== keepTarget)) this.resolvedToMain.delete(path);
  }

  consumeRebasedSent(path: string, sha: string): boolean {
    let consumed = false;
    if (this.rebasedSent.get(path) === sha) {
      this.rebasedSent.delete(path);
      consumed = true;
    }
    if (this.resolvedToMain.get(path)?.target === sha) {
      this.resolvedToMain.delete(path);
      this.pendingRebasedPaths.delete(path);
      consumed = true;
    }
    return consumed;
  }

  recordSha(path: string, sha: string, pin = true): void {
    if (sha === "") return;
    this.append(path, sha, pin);
  }

  recordText(path: string, text: string, currentBase?: string | null): void {
    const rev = revOfText(text, this.hashAlgorithm());
    if (currentBase !== undefined && currentBase !== null && revMatches(rev, currentBase)) return;
    this.append(path, rev, false);
  }

  pinText(path: string, text: string): void {
    const map = this.state.data.ownBlobs;
    const list = map?.[path];
    if (!map || !list) return;
    const rev = revOfText(text, this.hashAlgorithm());
    let existing = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (revOverlaps(stripPin(list[i]!), rev)) {
        existing = i;
        break;
      }
    }
    if (existing === -1) return;
    const prior = stripPin(list[existing]!);
    const merged = prior.includes("|") ? prior : rev;
    const nextItem = `${PIN_PREFIX}${merged}`;
    if (list[existing] === nextItem) return;
    const next = [...list];
    next[existing] = nextItem;
    map[path] = this.cap(next);
    this.onChange();
  }

  matches(path: string, sha: string): boolean {
    return this.state.data.ownBlobs?.[path]?.some((item) => revMatches(stripPin(item), sha)) === true;
  }

  clear(path: string): void {
    this.settled(path, null);
  }

  settled(path: string, sha: string | null): void {
    if (sha === null || this.rebasedSent.get(path) !== sha) this.rebasedSent.delete(path);
    if (sha === null || this.resolvedToMain.get(path)?.target !== sha) this.resolvedToMain.delete(path);
    this.pendingRebasedPaths.delete(path);
    const map = this.state.data.ownBlobs;
    const list = map?.[path];
    if (!map || !list) return;
    if (sha === null) {
      delete map[path];
    } else {
      let last = -1;
      for (let i = list.length - 1; i >= 0; i--) {
        if (revMatches(stripPin(list[i]!), sha)) {
          last = i;
          break;
        }
      }
      const rest = last === -1 ? [] : list.slice(last + 1);
      if (rest.length === 0) delete map[path];
      else map[path] = rest;
    }
    if (Object.keys(map).length === 0) delete this.state.data.ownBlobs;
    this.onChange();
  }

  renamed(from: string, to: string): void {
    if (from === to) return;
    const moved = this.rebasedSent.get(from);
    if (moved !== undefined) {
      this.rebasedSent.delete(from);
      this.rebasedSent.set(to, moved);
    }
    const movedResolved = this.resolvedToMain.get(from);
    if (movedResolved !== undefined) {
      this.resolvedToMain.delete(from);
      this.resolvedToMain.set(to, movedResolved);
    }
    if (this.pendingRebasedPaths.delete(from)) this.pendingRebasedPaths.add(to);
    const map = this.state.data.ownBlobs;
    if (!map || map[from] === undefined) return;
    map[to] = map[from];
    delete map[from];
    this.onChange();
  }

  private append(path: string, rev: string, pin: boolean): void {
    const map = (this.state.data.ownBlobs ??= {});
    const list = [...(map[path] ?? [])];
    if (pin) {
      let existing = -1;
      for (let i = list.length - 1; i >= 0; i--) {
        if (revOverlaps(stripPin(list[i]!), rev)) {
          existing = i;
          break;
        }
      }
      if (existing !== -1) {
        const prior = stripPin(list[existing]!);
        const merged = prior.includes("|") ? prior : rev;
        const nextItem = `${PIN_PREFIX}${merged}`;
        if (list[existing] === nextItem) return;
        list[existing] = nextItem;
      } else {
        list.push(`${PIN_PREFIX}${rev}`);
      }
    } else {
      const last = list[list.length - 1];
      if (last !== undefined && revOverlaps(stripPin(last), rev)) return;
      list.push(rev);
    }
    map[path] = this.cap(list);
    this.onChange();
  }

  private cap(list: string[]): string[] {
    let pinned = 0;
    let autosaves = 0;
    for (const item of list) {
      if (isPinned(item)) pinned++;
      else autosaves++;
    }
    let dropPinned = Math.max(0, pinned - OWN_PINNED_PER_NOTE);
    let dropAutosaves = Math.max(0, autosaves - OWN_AUTOSAVES_PER_NOTE);
    if (dropPinned === 0 && dropAutosaves === 0) return list;
    const kept: string[] = [];
    for (const item of list) {
      if (isPinned(item)) {
        if (dropPinned > 0) dropPinned--;
        else kept.push(item);
      } else if (dropAutosaves > 0) {
        dropAutosaves--;
      } else {
        kept.push(item);
      }
    }
    return kept;
  }
}
