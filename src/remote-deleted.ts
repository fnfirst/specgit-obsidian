import type { LocalState } from "./disk/bases";
import { hashText } from "./hash";

const KEY_PREFIX = "specgit-remote-deleted-";
const CREATE_OVER_PREFIX = "specgit-remote-deleted-over-";
const MAX_ENTRIES = 500;

function matchesSha(recorded: string, currentSha?: string | readonly (string | null | undefined)[] | null): boolean {
  if (currentSha === undefined) return true;
  if (currentSha === null) return false;
  if (typeof currentSha === "string") return currentSha === recorded;
  return currentSha.some((sha) => sha === recorded);
}

function readCreateOverMap(stored: unknown): Record<string, number> {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

interface RemoteDeletedEntry {
  sha: string;
  seenGone?: boolean;
  edited?: boolean;
  deletedAt?: number;
}

function readMap(stored: unknown): Record<string, RemoteDeletedEntry> {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  const out: Record<string, RemoteDeletedEntry> = {};
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof value === "string" && value !== "") {
      out[key] = { sha: value };
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const rec = value as { sha?: unknown; seenGone?: unknown; edited?: unknown; deletedAt?: unknown };
      if (typeof rec.sha === "string" && rec.sha !== "") {
        out[key] = {
          sha: rec.sha,
          ...(rec.seenGone === true ? { seenGone: true } : {}),
          ...(rec.edited === true ? { edited: true } : {}),
          ...(typeof rec.deletedAt === "number" && Number.isFinite(rec.deletedAt) ? { deletedAt: rec.deletedAt } : {}),
        };
      }
    }
  }
  return out;
}

export class RemoteDeletedStore {
  private readonly cache = new Map<string, Record<string, RemoteDeletedEntry>>();
  private readonly createOvers = new Map<string, Record<string, number>>();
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

  private createOverKeyFor(place: string): string {
    return `${CREATE_OVER_PREFIX}${hashText(place)}`;
  }

  private createOverTable(place: string): Record<string, number> {
    let entries = this.createOvers.get(place);
    if (!entries) {
      try {
        entries = readCreateOverMap(this.storage.load(this.createOverKeyFor(place)));
      } catch {
        entries = {};
      }
      this.createOvers.set(place, entries);
    }
    return entries;
  }

  private saveCreateOvers(place: string, entries: Record<string, number>): void {
    const keys = Object.keys(entries);
    if (keys.length > MAX_ENTRIES) {
      for (const old of keys.slice(0, keys.length - MAX_ENTRIES)) delete entries[old];
    }
    try {
      this.storage.save(this.createOverKeyFor(place), entries);
    } catch (error) {
      void error;
    }
    this.listeners.forEach((listener) => listener());
  }

  mark(place: string, path: string, diskSha: string, options?: { edited?: boolean; deletedAt?: number }): void {
    if (place === "" || path === "" || diskSha === "") return;
    const entries = this.table(place);
    const prev = entries[path];
    const edited = options?.edited === true || (prev?.sha === diskSha && prev.edited === true);
    const deletedAt =
      typeof options?.deletedAt === "number" && Number.isFinite(options.deletedAt)
        ? options.deletedAt
        : prev?.sha === diskSha
          ? prev.deletedAt
          : undefined;
    if (
      prev?.sha === diskSha &&
      prev.seenGone !== true &&
      Boolean(prev.edited) === edited &&
      prev.deletedAt === deletedAt
    ) {
      return;
    }
    entries[path] = {
      sha: diskSha,
      ...(edited ? { edited: true } : {}),
      ...(deletedAt !== undefined ? { deletedAt } : {}),
    };
    this.save(place, entries);
  }

  clear(place: string, path: string): void {
    if (place === "" || path === "") return;
    const entries = this.table(place);
    if (entries[path] === undefined) return;
    delete entries[path];
    this.save(place, entries);
  }

  has(place: string, path: string, currentSha?: string | readonly (string | null | undefined)[] | null): boolean {
    if (place === "" || path === "") return false;
    const recorded = this.table(place)[path];
    if (recorded === undefined) return false;
    return matchesSha(recorded.sha, currentSha);
  }

  isEdited(place: string, path: string, currentSha?: string | readonly (string | null | undefined)[] | null): boolean {
    if (place === "" || path === "") return false;
    const recorded = this.table(place)[path];
    if (recorded === undefined || recorded.edited !== true) return false;
    return matchesSha(recorded.sha, currentSha);
  }

  deletedAtOf(place: string, path: string): number | null {
    if (place === "" || path === "") return null;
    return this.table(place)[path]?.deletedAt ?? this.createOverTable(place)[path] ?? null;
  }

  noteCreateOver(place: string, path: string, deletedAt: number): void {
    if (place === "" || path === "" || !Number.isFinite(deletedAt)) return;
    const entries = this.createOverTable(place);
    if (entries[path] === deletedAt) return;
    entries[path] = deletedAt;
    this.saveCreateOvers(place, entries);
  }

  createOverOf(place: string, path: string): number | null {
    if (place === "" || path === "") return null;
    return this.createOverTable(place)[path] ?? null;
  }

  clearCreateOver(place: string, path: string): void {
    if (place === "" || path === "") return;
    const entries = this.createOverTable(place);
    if (entries[path] === undefined) return;
    delete entries[path];
    this.saveCreateOvers(place, entries);
  }

  prune(
    place: string,
    files: ReadonlyMap<string, { sha: string; lfSha?: string }>,
    drafts?: ReadonlyMap<string, unknown>,
    repo?: ReadonlyMap<string, unknown>,
    options?: { draftsLevel?: boolean; isProtected?: (path: string) => boolean },
  ): boolean {
    if (place === "") return false;
    const entries = this.table(place);
    let changed = false;
    for (const [path, recorded] of Object.entries(entries)) {
      const file = files.get(path);
      const shaMatches = file !== undefined && (file.sha === recorded.sha || file.lfSha === recorded.sha);
      if (!shaMatches) {
        if (file !== undefined && recorded.edited === true && (!options?.isProtected || options.isProtected(path))) {
          continue;
        }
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

interface RemoteDeletedModelSlice {
  vault(): { files: ReadonlyMap<string, { sha: string | null; lfSha?: string }> } | null;
  cacheEntry(path: string): { mtime: number; size: number; base: string | null; sha: string; lfSha?: string; agreed?: string; sent?: string } | null;
  isLocallyDirty(path: string): boolean;
  row(path: string): { review?: { reviewBranch?: string | null } | null } | undefined;
  redraw(): void;
}

export function createRemoteDeletedCoordinator(deps: {
  store: RemoteDeletedStore;
  place: () => string;
  boardStatus: (path: string) => { phase: string; why?: string } | undefined;
  model: () => RemoteDeletedModelSlice | undefined;
  statOf: (path: string) => { mtime: number; size: number } | undefined;
  stayDeletedAt: (path: string) => number | null;
  stayRestored: (path: string) => void;
  hashOfText: (text: string) => string;
  onCleared: (path: string) => void;
  onUpdated: () => void;
}) {
  const fileShasOf = (file: { sha: string | null; lfSha?: string } | undefined): readonly string[] =>
    file ? [file.sha, file.lfSha].filter((sha): sha is string => typeof sha === "string") : [];

  const diskMatchShas = (path: string): readonly string[] => {
    const model = deps.model();
    const file = model?.vault()?.files.get(path);
    if (file && file.sha !== null) return fileShasOf(file);
    const entry = model?.cacheEntry(path);
    return entry ? [entry.sha, ...(entry.lfSha ? [entry.lfSha] : [])] : [];
  };

  const currentDiskShas = (path: string, explicitSha?: string): { shas: readonly string[]; bufferEdited: boolean } => {
    const diskShas = diskMatchShas(path);
    if (explicitSha === undefined) return { shas: diskShas, bufferEdited: false };
    const bufferEdited = diskShas.length > 0 && !diskShas.includes(explicitSha);
    return {
      shas: bufferEdited ? [explicitSha] : [...new Set([explicitSha, ...diskShas])],
      bufferEdited,
    };
  };

  const lockedAsDeleted = (path: string): boolean => {
    const status = deps.boardStatus(path);
    return status?.phase === "locked" && status.why === "deleted";
  };

  const scanIsBehind = (path: string): boolean => {
    const stat = deps.statOf(path);
    if (!stat) return false;
    const model = deps.model();
    const entry = model?.cacheEntry(path);
    if (!entry || entry.mtime !== stat.mtime || entry.size !== stat.size) return true;
    const files = model?.vault()?.files;
    return files !== undefined && files.get(path)?.sha !== entry.sha;
  };

  const isDeleted = (path: string): boolean => {
    if (lockedAsDeleted(path)) return true;
    const files = deps.model()?.vault()?.files;
    const file = files?.get(path);
    if (files !== undefined && (!file || file.sha === null)) return false;
    const shas = fileShasOf(file);
    return deps.store.has(deps.place(), path, shas.length > 0 ? shas : undefined);
  };

  const isDeletedWithText = (path: string, text: string): boolean => {
    if (lockedAsDeleted(path)) return true;
    if (scanIsBehind(path)) return deps.store.has(deps.place(), path, deps.hashOfText(text));
    if (isDeleted(path)) return true;
    const files = deps.model()?.vault()?.files;
    const file = files?.get(path);
    if (files !== undefined && (!file || file.sha === null)) return false;
    const shas = [...new Set([deps.hashOfText(text), ...fileShasOf(file)])];
    return deps.store.has(deps.place(), path, shas);
  };

  const hasOfflineEdits = (path: string, explicitSha?: string, typed?: boolean): boolean => {
    if (typed === true) return true;
    const place = deps.place();
    const { shas, bufferEdited } = currentDiskShas(path, explicitSha);
    if (bufferEdited) return true;
    const status = deps.boardStatus(path);
    const lockedDeleted = status?.phase === "locked" && status.why === "deleted";
    const model = deps.model();
    const dirty = model?.isLocallyDirty(path) === true;
    const expected = lockedDeleted || dirty ? undefined : shas.length > 0 ? shas : undefined;
    if (deps.store.isEdited(place, path, expected)) return true;
    if (dirty) return true;
    const entry = model?.cacheEntry(path);
    if (!entry || shas.length === 0) return false;
    if (entry.base !== null) return !shas.includes(entry.base);
    const synced = entry.agreed ?? entry.sent;
    return synced !== undefined && !shas.includes(synced);
  };

  const clear = (path: string, options?: { keepCreateOver?: boolean }): void => {
    const place = deps.place();
    if (options?.keepCreateOver) {
      const knownAt = deps.stayDeletedAt(path) ?? deps.store.createOverOf(place, path) ?? deps.store.deletedAtOf(place, path);
      if (knownAt !== null) deps.store.noteCreateOver(place, path, knownAt);
    } else {
      deps.store.clearCreateOver(place, path);
    }
    deps.store.clear(place, path);
    deps.stayRestored(path);
    deps.onCleared(path);
    deps.onUpdated();
  };

  return {
    isDeleted,
    isDeletedWithText,
    isEditedDeleted: (path: string): boolean => isDeleted(path) && hasOfflineEdits(path),
    hasPendingCreateOver: (path: string): boolean =>
      deps.store.createOverOf(deps.place(), path) !== null && !deps.model()?.row(path)?.review?.reviewBranch,
    approvedCreateOver: (path: string): number | null => deps.store.createOverOf(deps.place(), path),
    markDeleted: (path: string, text: string, info?: { typed?: boolean; edited?: boolean; deletedAt?: number }): void => {
      const sha = deps.hashOfText(text);
      const edited = hasOfflineEdits(path, sha, info?.edited === true || info?.typed === true);
      deps.store.mark(deps.place(), path, sha, { edited, ...(info?.deletedAt === undefined ? {} : { deletedAt: info.deletedAt }) });
    },
    deletedAt: (path: string): number | null =>
      deps.stayDeletedAt(path) ?? deps.store.createOverOf(deps.place(), path) ?? deps.store.deletedAtOf(deps.place(), path) ?? null,
    clear,
    restored: (path: string): void => clear(path),
  };
}
