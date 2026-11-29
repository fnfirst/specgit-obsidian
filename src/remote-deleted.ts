import type { LocalState } from "./disk/bases";
import { hashText } from "./hash";

const KEY_PREFIX = "specgit-remote-deleted-";
const MAX_ENTRIES = 500;

interface RemoteDeletedEntry {
  sha: string;
  seenGone?: boolean;
}

function readMap(stored: unknown): Record<string, RemoteDeletedEntry> {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  const out: Record<string, RemoteDeletedEntry> = {};
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof value === "string" && value !== "") {
      out[key] = { sha: value };
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const rec = value as { sha?: unknown; seenGone?: unknown };
      if (typeof rec.sha === "string" && rec.sha !== "") {
        out[key] = { sha: rec.sha, ...(rec.seenGone === true ? { seenGone: true } : {}) };
      }
    }
  }
  return out;
}

export class RemoteDeletedStore {
  private readonly cache = new Map<string, Record<string, RemoteDeletedEntry>>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage: LocalState) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private keyFor(place: string): string {
    return `${KEY_PREFIX}${hashText(place)}`;
  }

  private table(place: string): Record<string, RemoteDeletedEntry> {
    let entries = this.cache.get(place);
    if (!entries) {
      try {
        entries = readMap(this.storage.load(this.keyFor(place)));
      } catch {
        entries = {};
      }
      this.cache.set(place, entries);
    }
    return entries;
  }

  private save(place: string, entries: Record<string, RemoteDeletedEntry>): void {
    const keys = Object.keys(entries);
    if (keys.length > MAX_ENTRIES) {
      for (const old of keys.slice(0, keys.length - MAX_ENTRIES)) delete entries[old];
    }
    try {
      this.storage.save(this.keyFor(place), entries);
    } catch (error) {
      void error;
    }
    this.listeners.forEach((listener) => listener());
  }

  mark(place: string, path: string, diskSha: string): void {
    if (place === "" || path === "" || diskSha === "") return;
    const entries = this.table(place);
    const prev = entries[path];
    if (prev?.sha === diskSha && prev.seenGone !== true) return;
    entries[path] = { sha: diskSha };
    this.save(place, entries);
  }

  clear(place: string, path: string): void {
    if (place === "" || path === "") return;
    const entries = this.table(place);
    if (entries[path] === undefined) return;
    delete entries[path];
    this.save(place, entries);
  }

  has(place: string, path: string, currentSha?: string | null): boolean {
    if (place === "" || path === "") return false;
    const recorded = this.table(place)[path];
    if (recorded === undefined) return false;
    return currentSha === undefined ? true : currentSha === recorded.sha;
  }

  prune(
    place: string,
    files: ReadonlyMap<string, { sha: string; lfSha?: string }>,
    drafts?: ReadonlyMap<string, unknown>,
    repo?: ReadonlyMap<string, unknown>,
    options?: { draftsLevel?: boolean },
  ): boolean {
    if (place === "") return false;
    const entries = this.table(place);
    let changed = false;
    for (const [path, recorded] of Object.entries(entries)) {
      const file = files.get(path);
      const shaMatches = file !== undefined && (file.sha === recorded.sha || file.lfSha === recorded.sha);
      if (!shaMatches) {
        delete entries[path];
        changed = true;
        continue;
      }
      const remotePresent = drafts?.has(path) === true || repo?.has(path) === true;
      if (!remotePresent) {
        if (drafts !== undefined && repo !== undefined && options?.draftsLevel !== false && recorded.seenGone !== true) {
          recorded.seenGone = true;
          changed = true;
        }
      } else if (recorded.seenGone === true) {
        delete entries[path];
        changed = true;
      }
    }
    if (changed) this.save(place, entries);
    return changed;
  }
}
