export const MERGE_CLAIMS_ROOT = "specgit:merged";
const MERGE_CLAIMS_MOST = 8;
const MERGE_STRETCHES_MOST = 4;

type MergeClaimSurface = "web" | "obsidian";

export interface MergeRange {
  from: number;
  to: number;
}

interface MergeClaim {
  sha: string;
  surface: MergeClaimSurface;
  ranges: readonly MergeRange[];
}

interface MergeClaimWire {
  sha: string;
  surface: MergeClaimSurface;
  from?: number;
  to?: number;
  earlier?: MergeRange[];
}

function unite(stretches: readonly MergeRange[]): MergeRange[] {
  const united: MergeRange[] = [];
  for (const { from, to } of [...stretches].sort((a, b) => a.from - b.from)) {
    const last = united[united.length - 1];
    if (last !== undefined && from <= last.to) last.to = Math.max(last.to, to);
    else united.push({ from, to });
  }
  return united;
}

export function mergeClaimOf(surface: MergeClaimSurface, sha: string, stretches?: MergeRange | readonly MergeRange[] | null): MergeClaimWire {
  const all = stretches === undefined || stretches === null ? [] : unite("from" in stretches ? [stretches] : stretches);
  const latest = all[all.length - 1];
  if (latest === undefined) return { sha, surface };
  const earlier = all.slice(-MERGE_STRETCHES_MOST, -1).map(({ from, to }) => ({ from, to }));
  return earlier.length === 0 ? { sha, surface, from: latest.from, to: latest.to } : { sha, surface, from: latest.from, to: latest.to, earlier };
}

export function readMergeRange(from: unknown, to: unknown): MergeRange | null {
  if (typeof from !== "number" || typeof to !== "number") return null;
  return Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to > from ? { from, to } : null;
}

function readEarlier(earlier: unknown): MergeRange[] {
  if (!Array.isArray(earlier)) return [];
  const read: MergeRange[] = [];
  for (const one of earlier.slice(0, MERGE_STRETCHES_MOST - 1)) {
    const { from, to } = (typeof one === "object" && one !== null ? one : {}) as { from?: unknown; to?: unknown };
    const range = readMergeRange(from, to);
    if (range !== null) read.push(range);
  }
  return read;
}

function readStretches(from: unknown, to: unknown, earlier: unknown): readonly MergeRange[] {
  const latest = readMergeRange(from, to);
  return latest === null ? [] : unite([...readEarlier(earlier), latest]);
}

function readMergeClaim(value: unknown): MergeClaim | null {
  if (typeof value !== "object" || value === null) return null;
  const { sha, surface, from, to, earlier } = value as { sha?: unknown; surface?: unknown; from?: unknown; to?: unknown; earlier?: unknown };
  if (typeof sha !== "string" || sha === "") return null;
  if (surface !== "web" && surface !== "obsidian") return null;
  return { sha, surface, ranges: readStretches(from, to, earlier) };
}

export interface MergeEvidence {
  tab: boolean;
  outranking: ReadonlySet<number>;
  windows: ReadonlySet<number>;
  lowerTabs: ReadonlyMap<number, readonly MergeRange[]>;
  higherTabs: ReadonlyMap<number, readonly MergeRange[]>;
  own: boolean;
}

export function mergeEvidence(entries: Iterable<readonly [string, unknown]>, sha: string, me: number): MergeEvidence {
  let tab = false;
  let own = false;
  const outranking = new Set<number>();
  const windows = new Set<number>();
  const lowerTabs = new Map<number, readonly MergeRange[]>();
  const higherTabs = new Map<number, readonly MergeRange[]>();
  for (const [key, value] of entries) {
    const claim = readMergeClaim(value);
    const client = Number(key);
    if (claim === null || !Number.isInteger(client)) continue;
    if (client === me && claim.sha === sha) own = true;
    if (claim.surface === "web") {
      tab ||= claim.sha === sha;
      if (claim.sha === sha && client < me) lowerTabs.set(client, claim.ranges);
      if (claim.sha === sha && client > me && claim.ranges.length > 0) higherTabs.set(client, claim.ranges);
    } else {
      windows.add(client);
      if (claim.sha === sha && client < me) outranking.add(client);
    }
  }
  return { tab, outranking, windows, lowerTabs, higherTabs, own };
}

export function hasMergeEvidence(evidence: MergeEvidence): boolean {
  return evidence.tab || evidence.outranking.size > 0;
}

export function writesLikeTwin(evidence: MergeEvidence, author: number, inObsidianNow: ReadonlySet<number>): boolean {
  if (evidence.outranking.has(author)) return true;
  return evidence.tab && !evidence.windows.has(author) && !inObsidianNow.has(author);
}

export function claimsToDrop(keys: readonly string[], values: ReadonlyMap<string, unknown>, keep: string, sha: string, most: number = MERGE_CLAIMS_MOST): string[] {
  if (keys.length <= most) return [];
  return keys.filter((key) => key !== keep && readMergeClaim(values.get(key))?.sha !== sha).slice(0, keys.length - most);
}
