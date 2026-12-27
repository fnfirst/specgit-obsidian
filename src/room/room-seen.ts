import { gitBlobShaOfText } from "../changes/blob-sha";
import { Budget, diffTokens, type Hunk, splitLines, withoutFinalBreaks } from "../disk/diff";
import { stripBom, toLf } from "../disk/line-endings";
import { type DocumentRef, docKey } from "../mapping";

const MAX_TEXT_SHAS = 256;
const MAX_PINNED_TEXTS = 4;
const MAX_RECENT_TEXTS = 12;
const MAX_LARGE_RECENT_TEXTS = 4;
const LARGE_TEXT_CHARS = 200_000;
const MERGE_BUDGET_MS = 50;
const WORD_TOKENS = /\S+|\s+/g;

export interface RoomSeenSpec {
  readonly mine: string;
  readonly merged: string;
  readonly gitShas?: readonly string[];
  readonly gitTexts?: readonly string[];
}

export interface RoomWatch {
  saw(spec: RoomSeenSpec): boolean;
  stop(): void;
}

export interface RoomSeenSink {
  base(sha: string): void;
  text(text: string, pinned?: boolean): void;
  active(): boolean;
}

interface RoomSeenSource {
  seedSeen(into: Pick<RoomSeenSink, "base" | "text">): void;
}

const exactKey = (lf: string): string => `e:${gitBlobShaOfText(lf)}`;
const bodyKey = (lf: string): string => `b:${gitBlobShaOfText(withoutFinalBreaks(lf))}`;
const tokenizeWords = (line: string): string[] => line.match(WORD_TOKENS) ?? [];

const sliceEqual = (a: readonly string[], aFrom: number, aTo: number, b: readonly string[], bFrom: number, bTo: number): boolean => {
  const len = aTo - aFrom;
  if (len !== bTo - bFrom) return false;
  for (let i = 0; i < len; i++) {
    if (a[aFrom + i] !== b[bFrom + i]) return false;
  }
  return true;
};

function coveringHunk(g: Hunk, snapHunks: readonly Hunk[]): Hunk | null {
  let cover: Hunk | null = null;
  for (const s of snapHunks) {
    const overlaps = g.aFrom === g.aTo ? s.aFrom <= g.aFrom && g.aFrom <= s.aTo : s.aFrom < g.aTo && s.aTo > g.aFrom;
    if (!overlaps) continue;
    if (cover !== null || s.aFrom > g.aFrom || s.aTo < g.aTo) return null;
    cover = s;
  }
  return cover;
}

function lineChangeInSnapshot(mineLine: string, mergedLine: string, snapLine: string, budget: Budget): boolean {
  const mineToks = tokenizeWords(mineLine);
  const mergedToks = tokenizeWords(mergedLine);
  const snapToks = tokenizeWords(snapLine);
  const gitHunks = diffTokens(mineToks, mergedToks, budget);
  if (gitHunks.length === 0 || budget.over) return false;
  const snapHunks = diffTokens(mineToks, snapToks, budget);
  if (budget.over) return false;
  for (const g of gitHunks) {
    const s = coveringHunk(g, snapHunks);
    if (s === null) return false;
    if (s.aFrom === g.aFrom && s.aTo === g.aTo && sliceEqual(mergedToks, g.bFrom, g.bTo, snapToks, s.bFrom, s.bTo)) continue;
    return false;
  }
  return true;
}

function snapshotContainsDelta(mineBody: string, mergedBody: string, snapBody: string, budget: Budget): boolean {
  const mineLines = splitLines(`${mineBody}\n`);
  const mergedLines = splitLines(`${mergedBody}\n`);
  const snapLines = splitLines(`${snapBody}\n`);
  const gitHunks = diffTokens(mineLines, mergedLines, budget);
  if (gitHunks.length === 0 || budget.over) return false;
  const snapHunks = diffTokens(mineLines, snapLines, budget);
  if (budget.over) return false;
  for (const g of gitHunks) {
    const s = coveringHunk(g, snapHunks);
    if (s === null) return false;
    if (s.aFrom === g.aFrom && s.aTo === g.aTo && sliceEqual(mergedLines, g.bFrom, g.bTo, snapLines, s.bFrom, s.bTo)) continue;
    if (g.aTo - g.aFrom === 1 && g.bTo - g.bFrom === 1 && s.aTo - s.aFrom === 1 && s.bTo - s.bFrom === 1 && lineChangeInSnapshot(mineLines[g.aFrom]!, mergedLines[g.bFrom]!, snapLines[s.bFrom]!, budget)) {
      continue;
    }
    return false;
  }
  return true;
}

function roomAlreadyHad(
  seen: { baseShas: ReadonlySet<string>; textShas: ReadonlySet<string>; texts: readonly string[] },
  spec: RoomSeenSpec,
): boolean {
  const mineLf = stripBom(toLf(spec.mine));
  const mergedLf = stripBom(toLf(spec.merged));
  if (mineLf === mergedLf) return false;
  if (spec.gitShas !== undefined) {
    for (const sha of spec.gitShas) {
      if (sha !== "" && seen.baseShas.has(sha)) return true;
    }
  }
  const mineBody = withoutFinalBreaks(mineLf);
  const mergedBody = withoutFinalBreaks(mergedLf);
  const sameBody = mineBody === mergedBody;
  const key = sameBody ? exactKey : bodyKey;
  if (seen.textShas.has(key(mergedLf))) return true;
  if (spec.gitTexts !== undefined) {
    for (const text of spec.gitTexts) {
      if (seen.textShas.has(key(stripBom(toLf(text))))) return true;
    }
  }
  if (sameBody) return false;
  for (const snapshot of seen.texts) {
    const snapBody = withoutFinalBreaks(snapshot);
    if (snapBody === mineBody) continue;
    if (snapshotContainsDelta(mineBody, mergedBody, snapBody, new Budget(MERGE_BUDGET_MS))) return true;
  }
  return false;
}

class ActiveRoomWatch {
  readonly baseShas = new Set<string>();
  readonly textShas = new Set<string>();
  private readonly pinned: string[] = [];
  private readonly recent: string[] = [];

  recordBase(sha: string): void {
    if (sha !== "") this.baseShas.add(sha);
  }

  recordText(raw: string, pinned = false): void {
    const lf = stripBom(toLf(raw));
    const exact = exactKey(lf);
    const body = bodyKey(lf);
    if (this.textShas.size < MAX_TEXT_SHAS) {
      this.textShas.add(exact);
      this.textShas.add(body);
    }
    if (pinned) {
      if (this.pinned.length < MAX_PINNED_TEXTS && !this.pinned.includes(lf)) this.pinned.push(lf);
      return;
    }
    if (this.pinned.includes(lf) || this.recent.includes(lf)) return;
    const cap = lf.length > LARGE_TEXT_CHARS ? MAX_LARGE_RECENT_TEXTS : MAX_RECENT_TEXTS;
    this.recent.push(lf);
    while (this.recent.length > cap) this.recent.shift();
  }

  saw(spec: RoomSeenSpec): boolean {
    if (this.baseShas.size === 0 && this.textShas.size === 0) return false;
    return roomAlreadyHad({ baseShas: this.baseShas, textShas: this.textShas, texts: [...this.pinned, ...this.recent] }, spec);
  }
}

export class RoomWatchLedger {
  private readonly watchers = new Map<string, Set<ActiveRoomWatch>>();

  watch(ref: DocumentRef, current: Iterable<RoomSeenSource>): RoomWatch {
    const key = docKey(ref);
    const active = new ActiveRoomWatch();
    let set = this.watchers.get(key);
    if (!set) {
      set = new Set();
      this.watchers.set(key, set);
    }
    set.add(active);
    const seed = {
      base: (sha: string) => active.recordBase(sha),
      text: (text: string, pinned = false) => active.recordText(text, pinned),
    };
    for (const source of current) source.seedSeen(seed);
    let stopped = false;
    return {
      saw: (spec) => active.saw(spec),
      stop: () => {
        if (stopped) return;
        stopped = true;
        const currentSet = this.watchers.get(key);
        if (!currentSet) return;
        currentSet.delete(active);
        if (currentSet.size === 0) this.watchers.delete(key);
      },
    };
  }

  sinkFor(ref: DocumentRef): RoomSeenSink {
    const key = docKey(ref);
    return {
      base: (sha) => {
        const set = this.watchers.get(key);
        if (!set) return;
        for (const watch of set) watch.recordBase(sha);
      },
      text: (text, pinned = false) => {
        const set = this.watchers.get(key);
        if (!set) return;
        for (const watch of set) watch.recordText(text, pinned);
      },
      active: () => (this.watchers.get(key)?.size ?? 0) > 0,
    };
  }

  clear(): void {
    this.watchers.clear();
  }
}
