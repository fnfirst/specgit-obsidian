import { type MergeRange, readMergeRange } from "./merge-claims";

export const SERVER_MERGES_ROOT = "specgit:merged-by-server";
const SERVER_MERGES_MOST = 4;
const SERVER_MERGE_WORDS_MOST = 4;
const SERVER_MERGE_WORD_LEAST = 8;
const SERVER_MERGE_WORD_MOST = 200;

export interface ServerMerge {
  sha: string;
  words: string[];
  stretch?: MergeRange;
}

interface ServerMergeWire {
  sha: string;
  words: string[];
  from?: number;
  to?: number;
}

function wordsOf(pieces: unknown): string[] {
  if (!Array.isArray(pieces)) return [];
  const kept = pieces.filter((piece): piece is string => typeof piece === "string" && piece.length >= SERVER_MERGE_WORD_LEAST && piece.length <= SERVER_MERGE_WORD_MOST);
  return kept.slice(0, SERVER_MERGE_WORDS_MOST);
}

export function serverMergeOf(sha: string, words: readonly string[] = [], stretch?: MergeRange | null): ServerMergeWire {
  const range = stretch === undefined || stretch === null ? null : readMergeRange(stretch.from, stretch.to);
  return range === null ? { sha, words: wordsOf(words) } : { sha, words: wordsOf(words), from: range.from, to: range.to };
}

export function readServerMerge(value: unknown): ServerMerge | null {
  if (typeof value !== "object" || value === null) return null;
  const { sha, words, from, to } = value as { sha?: unknown; words?: unknown; from?: unknown; to?: unknown };
  if (typeof sha !== "string" || sha === "") return null;
  const stretch = readMergeRange(from, to);
  return stretch === null ? { sha, words: wordsOf(words) } : { sha, words: wordsOf(words), stretch };
}

export function serverStretches(entries: Iterable<readonly [string, unknown]>, sha: string): Map<number, readonly MergeRange[]> {
  const stretches = new Map<number, readonly MergeRange[]>();
  for (const [key, value] of entries) {
    const merge = readServerMerge(value);
    const client = Number(key);
    if (merge !== null && merge.sha === sha && merge.stretch !== undefined && Number.isInteger(client)) stretches.set(client, [merge.stretch]);
  }
  return stretches;
}

export function serverMergesToDrop(keys: readonly string[], values: ReadonlyMap<string, unknown>, keep: string, sha: string, most: number = SERVER_MERGES_MOST): string[] {
  if (keys.length <= most) return [];
  return keys.filter((key) => key !== keep && readServerMerge(values.get(key))?.sha !== sha).slice(0, keys.length - most);
}
