import { hashText } from "../hash";
import type { Eol } from "./line-endings";

export interface LocalState {
  load(key: string): unknown;
  save(key: string, value: unknown): void;
}

export interface Base {
  room: string | null;
  doc?: string;
  repo?: string;
  text: string;
  hash: string;
  eol: Eol;
  lineage: number[];
  marks?: string;
  at: number;
}

export type BaseRead = { status: "none" } | { status: "found"; base: Base } | { status: "unreadable" };

export interface BaseLimits {
  notes: number;
  chars: number;
  note: number;
}

export const BASE_LIMITS: BaseLimits = { notes: 300, chars: 1_000_000, note: 250_000 };

const NOTE_BASES = "specgit-base";

interface Entry {
  path: string;
  size: number;
  git?: true;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function readRecord(value: unknown, path: string): Base | null {
  if (!isObject(value) || value.path !== path) return null;
  const { room, text, hash, eol, lineage, at, doc, repo, marks } = value;
  if ((room !== null && typeof room !== "string") || typeof text !== "string" || typeof hash !== "string" || typeof at !== "number") return null;
  if ((eol !== "lf" && eol !== "crlf") || !Array.isArray(lineage) || !lineage.every((client) => typeof client === "number")) return null;
  if (room === null ? typeof doc !== "string" : doc !== undefined) return null;
  if (repo !== undefined && typeof repo !== "string") return null;
  if (marks !== undefined && typeof marks !== "string") return null;
  return hashText(text) === hash
    ? { room, ...(typeof doc === "string" ? { doc } : {}), ...(typeof repo === "string" ? { repo } : {}), text, hash, eol, lineage, ...(typeof marks === "string" ? { marks } : {}), at }
    : null;
}

export function baseBelongsToRepo(base: Pick<Base, "doc" | "repo">, repo: string): boolean {
  if (typeof base.doc === "string") {
    const split = base.doc.indexOf("\0");
    if (split > 0) return base.doc.slice(0, split) === repo;
  }
  if (typeof base.repo === "string") return base.repo === repo;
  return true;
}

export class BaseStore {
  private readonly pendingForgets = new Set<string>();

  constructor(
    private readonly state: LocalState,
    private readonly limits: BaseLimits = BASE_LIMITS,
    private readonly now: () => number = Date.now,
    private readonly prefix: string = NOTE_BASES,
  ) {}

  private keyOf(path: string): string {
    return `${this.prefix}-${hashText(path)}`;
  }

  private get indexKey(): string {
    return `${this.prefix}s`;
  }

  has(path: string): boolean {
    if (this.pendingForgets.has(path)) return false;
    try {
      const stored = this.state.load(this.keyOf(path));
      return stored !== null && stored !== undefined;
    } catch {
      return true;
    }
  }

  intact(path: string): boolean {
    if (this.pendingForgets.has(path)) return false;
    try {
      return readRecord(this.state.load(this.keyOf(path)), path) !== null;
    } catch {
      return false;
    }
  }

  read(path: string): BaseRead {
    if (this.pendingForgets.has(path)) return { status: "none" };
    let stored: unknown;
    try {
      stored = this.state.load(this.keyOf(path));
    } catch {
      return { status: "unreadable" };
    }
    if (stored === null || stored === undefined) return { status: "none" };
    const base = readRecord(stored, path);
    if (base) return { status: "found", base };
    this.forget(path);
    return { status: "unreadable" };
  }

  write(path: string, base: Pick<Base, "room" | "doc" | "repo" | "text" | "eol" | "lineage" | "marks">): void {
    this.put(path, base, this.now());
  }

  move(from: string, to: string): void {
    if (from === to) return;
    const read = this.read(from);
    if (read.status !== "found") return;
    this.forget(from);
    this.put(to, read.base, read.base.at);
  }

  private put(path: string, base: Pick<Base, "room" | "doc" | "repo" | "text" | "eol" | "lineage" | "marks">, at: number): void {
    this.pendingForgets.delete(path);
    if (base.text.length > this.limits.note) return this.forget(path);
    const { repo, ...rest } = base;
    const record = { path, ...rest, ...(typeof repo === "string" ? { repo } : {}), hash: hashText(base.text), at };
    const entries = this.entries().filter((entry) => entry.path !== path);
    entries.push({ path, size: base.text.length, ...(base.room === null ? { git: true as const } : {}) });
    const total = (): number => entries.reduce((sum, entry) => sum + entry.size, 0);
    while (entries.length > this.limits.notes || total() > this.limits.chars) this.dropOldest(entries);
    while (entries.some((entry) => entry.path === path) && !this.keep(path, record)) this.dropOldest(entries);
    this.saveEntries(entries);
  }

  forget(path: string): void {
    this.pendingForgets.delete(path);
    this.clear(path);
    this.saveEntries(this.entries().filter((entry) => entry.path !== path));
  }

  forgetRepo(repo: string): void {
    for (const { path } of this.entries()) {
      const read = this.read(path);
      if (read.status === "found" && baseBelongsToRepo(read.base, repo)) this.forget(path);
    }
  }

  forgetDeferred(path: string): void {
    this.pendingForgets.add(path);
  }

  flushForget(path: string): void {
    if (!this.pendingForgets.delete(path)) return;
    if (this.has(path)) this.forget(path);
  }

  flushForgets(): void {
    for (const path of [...this.pendingForgets]) this.flushForget(path);
  }

  private clear(path: string): void {
    try {
      this.state.save(this.keyOf(path), null);
    } catch {
      void 0;
    }
  }

  private dropOldest(entries: Entry[]): string | undefined {
    const [oldest] = entries.splice(Math.max(entries.findIndex((entry) => entry.git), 0), 1);
    if (oldest) this.clear(oldest.path);
    return oldest?.path;
  }

  private keep(path: string, record: unknown): boolean {
    try {
      this.state.save(this.keyOf(path), record);
      return true;
    } catch {
      return false;
    }
  }

  private entries(): Entry[] {
    try {
      const stored = this.state.load(this.indexKey);
      if (!Array.isArray(stored)) return [];
      return stored.filter((entry): entry is Entry => isObject(entry) && typeof entry.path === "string" && typeof entry.size === "number");
    } catch {
      return [];
    }
  }

  private saveEntries(entries: Entry[]): void {
    try {
      this.state.save(this.indexKey, entries);
    } catch {
      void 0;
    }
  }
}
