import { type MergeRange, readMergeRange } from "./merge-claims";

export const SERVER_MERGES_ROOT = "specgit:merged-by-server";
const SERVER_MERGES_MOST = 4;
const SERVER_MERGE_PRIOR_MOST = 7;
const SERVER_MERGE_WORDS_MOST = 4;
const SERVER_MERGE_WORD_LEAST = 8;
const SERVER_MERGE_WORD_MOST = 200;

export interface ServerMergePrior {
  sha: string;
  stretch: MergeRange;
}

export interface ServerMerge {
  sha: string;
  words: string[];
  stretch?: MergeRange;
  prior?: readonly ServerMergePrior[];
}

interface ServerMergePriorWire {
  sha: string;
  from: number;
  to: number;
}

interface ServerMergeWire {
  sha: string;
  words: string[];
  from?: number;
  to?: number;
  prior?: ServerMergePriorWire[];
}

function wordsOf(pieces: unknown): string[] {
  if (!Array.isArray(pieces)) return [];
  const kept = pieces.filter((piece): piece is string => typeof piece === "string" && piece.length >= SERVER_MERGE_WORD_LEAST && piece.length <= SERVER_MERGE_WORD_MOST);
  return kept.slice(0, SERVER_MERGE_WORDS_MOST);
}

export function serverMergeOf(
  sha: string,
  words: readonly string[] = [],
  stretch?: MergeRange | null,
  prior?: readonly ServerMergePrior[],
): ServerMergeWire {
  const range = stretch === undefined || stretch === null ? null : readMergeRange(stretch.from, stretch.to);
  const wire: ServerMergeWire = range === null ? { sha, words: wordsOf(words) } : { sha, words: wordsOf(words), from: range.from, to: range.to };
  if (prior !== undefined && prior.length > 0) {
    const kept: ServerMergePriorWire[] = [];
    for (const one of prior) {
      if (one.sha === "" || one.sha === sha) continue;
      const valid = readMergeRange(one.stretch.from, one.stretch.to);
      if (valid !== null) kept.push({ sha: one.sha, from: valid.from, to: valid.to });
    }
    if (kept.length > 0) wire.prior = kept.slice(-SERVER_MERGE_PRIOR_MOST);
  }
  return wire;
}

function readServerPrior(prior: unknown, latestSha: string): ServerMergePrior[] {
  if (!Array.isArray(prior)) return [];
  const read: ServerMergePrior[] = [];
  for (const one of prior.slice(0, SERVER_MERGE_PRIOR_MOST)) {
    if (typeof one !== "object" || one === null) continue;
    const { sha, from, to } = one as { sha?: unknown; from?: unknown; to?: unknown };
    if (typeof sha !== "string" || sha === "" || sha === latestSha) continue;
    const stretch = readMergeRange(from, to);
    if (stretch !== null) read.push({ sha, stretch });
  }
  return read;
}

export function readServerMerge(value: unknown): ServerMerge | null {
  if (typeof value !== "object" || value === null) return null;
  const { sha, words, from, to, prior } = value as { sha?: unknown; words?: unknown; from?: unknown; to?: unknown; prior?: unknown };
  if (typeof sha !== "string" || sha === "") return null;
  const stretch = readMergeRange(from, to);
  const older = readServerPrior(prior, sha);
  return {
    sha,
    words: wordsOf(words),
    ...(stretch !== null ? { stretch } : {}),
    ...(older.length > 0 ? { prior: older } : {}),
  };
}

export function serverStretches(entries: Iterable<readonly [string, unknown]>, sha: string): Map<number, readonly MergeRange[]> {
  const stretches = new Map<number, readonly MergeRange[]>();
  for (const [key, value] of entries) {
    const merge = readServerMerge(value);
    const client = Number(key);
    if (merge === null || !Number.isInteger(client)) continue;
    const matched: MergeRange[] = [];
    if (merge.sha === sha && merge.stretch !== undefined) matched.push(merge.stretch);
    if (merge.prior !== undefined) {
      for (const one of merge.prior) if (one.sha === sha) matched.push(one.stretch);
    }
    if (matched.length > 0) stretches.set(client, matched);
  }
  return stretches;
}

export function serverMergesToDrop(keys: readonly string[], values: ReadonlyMap<string, unknown>, keep: string, sha: string, most: number = SERVER_MERGES_MOST): string[] {
  if (keys.length <= most) return [];
  return keys
    .filter((key) => {
      if (key === keep) return false;
      const merge = readServerMerge(values.get(key));
      return merge === null || (merge.sha !== sha && !(merge.prior?.some((one) => one.sha === sha) ?? false));
    })
    .slice(0, keys.length - most);
}
