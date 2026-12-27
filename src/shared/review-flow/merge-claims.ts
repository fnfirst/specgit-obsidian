export const MERGE_CLAIMS_ROOT = "specgit:merged";
const MERGE_CLAIMS_MOST = 8;
const MERGE_STRETCHES_MOST = 4;
const MERGE_PRIOR_MOST = 15;
const MERGE_CUT_CLIENTS_MOST = 16;
const MERGE_CUT_RANGES_MOST = 32;

type MergeClaimSurface = "web" | "obsidian";

export interface MergeRange {
  from: number;
  to: number;
}

export interface MergePriorInput {
  sha: string;
  base?: string | null;
  ranges: readonly MergeRange[];
  supersededBy?: string | null;
}

interface MergePriorWire {
  sha: string;
  base?: string;
  from?: number;
  to?: number;
  earlier?: MergeRange[];
  supersededBy?: string;
}

interface MergeClaimWire extends MergePriorWire {
  surface: MergeClaimSurface;
  prior?: MergePriorWire[];
  cuts?: Record<string, MergeRange[]>;
}

interface MergeClaimRecord {
  sha: string;
  base?: string;
  ranges: readonly MergeRange[];
  supersededBy?: string;
}

interface ClientMergeClaim {
  surface: MergeClaimSurface;
  latest: MergeClaimRecord;
  entries: readonly MergeClaimRecord[];
  cuts: Readonly<Record<string, readonly MergeRange[]>>;
}

interface MergeClaimMeta {
  base?: string | null;
  supersededBy?: string | null;
  prior?: readonly MergePriorInput[];
  cuts?: Readonly<Record<string, readonly MergeRange[]>>;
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

export function uniteMergeRanges(stretches: readonly MergeRange[]): MergeRange[] {
  const valid: MergeRange[] = [];
  for (const { from, to } of stretches) {
    const range = readMergeRange(from, to);
    if (range !== null) valid.push(range);
  }
  return unite(valid);
}

function encodeRecord(sha: string, stretches?: MergeRange | readonly MergeRange[] | null, base?: string | null, supersededBy?: string | null): MergePriorWire {
  const all = stretches === undefined || stretches === null ? [] : unite("from" in stretches ? [stretches] : stretches);
  const latest = all[all.length - 1];
  const record: MergePriorWire = { sha };
  if (typeof base === "string" && base !== "") record.base = base;
  if (latest !== undefined) {
    record.from = latest.from;
    record.to = latest.to;
    const earlier = all.slice(-MERGE_STRETCHES_MOST, -1).map(({ from, to }) => ({ from, to }));
    if (earlier.length > 0) record.earlier = earlier;
  }
  if (typeof supersededBy === "string" && supersededBy !== "" && supersededBy !== sha) record.supersededBy = supersededBy;
  return record;
}

export function mergeClaimOf(
  surface: MergeClaimSurface,
  sha: string,
  stretches?: MergeRange | readonly MergeRange[] | null,
  meta?: MergeClaimMeta,
): MergeClaimWire {
  const top = encodeRecord(sha, stretches, meta?.base, meta?.supersededBy);
  const wire: MergeClaimWire = { ...top, surface };
  if (meta?.prior !== undefined && meta.prior.length > 0) {
    const kept: MergePriorWire[] = [];
    for (const entry of meta.prior) {
      if (entry.sha === "" || entry.sha === sha) continue;
      kept.push(encodeRecord(entry.sha, entry.ranges, entry.base, entry.supersededBy));
    }
    if (kept.length > 0) wire.prior = kept.slice(-MERGE_PRIOR_MOST);
  }
  if (meta?.cuts !== undefined) {
    const cuts = encodeCutsMap(meta.cuts);
    if (Object.keys(cuts).length > 0) wire.cuts = cuts;
  }
  return wire;
}

export function readMergeRange(from: unknown, to: unknown): MergeRange | null {
  if (typeof from !== "number" || typeof to !== "number") return null;
  return Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to > from ? { from, to } : null;
}

export function mergeCutRanges(prev: readonly MergeRange[], added: readonly MergeRange[]): MergeRange[] {
  const merged = unite([...prev, ...added]).map(({ from, to }) => ({ from, to }));
  if (merged.length <= MERGE_CUT_RANGES_MOST) return merged;
  const mustKeep = new Set(merged.filter((r) => added.some((a) => a.from < r.to && r.from < a.to)));
  const rest = merged.filter((r) => !mustKeep.has(r));
  const keep = rest.slice(-(MERGE_CUT_RANGES_MOST - Math.min(mustKeep.size, MERGE_CUT_RANGES_MOST)));
  return unite([...keep, ...mustKeep]).slice(-MERGE_CUT_RANGES_MOST).map(({ from, to }) => ({ from, to }));
}

function readCutList(value: unknown): MergeRange[] {
  if (!Array.isArray(value)) return [];
  const read: MergeRange[] = [];
  for (const one of value.slice(0, MERGE_CUT_RANGES_MOST)) {
    const { from, to } = (typeof one === "object" && one !== null ? one : {}) as { from?: unknown; to?: unknown };
    const range = readMergeRange(from, to);
    if (range !== null) read.push(range);
  }
  return unite(read);
}

function isClientKey(key: string): boolean {
  const num = Number(key);
  return Number.isInteger(num) && num >= 0 && String(num) === key;
}

function readCutsMap(value: unknown): Record<string, MergeRange[]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, MergeRange[]> = {};
  let count = 0;
  for (const [key, list] of Object.entries(value)) {
    if (count >= MERGE_CUT_CLIENTS_MOST) break;
    if (!isClientKey(key)) continue;
    const parsed = readCutList(list);
    if (parsed.length === 0) continue;
    out[key] = parsed;
    count += 1;
  }
  return out;
}

function encodeCutsMap(value: Readonly<Record<string, readonly MergeRange[]>>): Record<string, MergeRange[]> {
  const entries: Array<[string, MergeRange[]]> = [];
  for (const [key, list] of Object.entries(value)) {
    if (!isClientKey(key)) continue;
    const united = uniteMergeRanges(list).slice(-MERGE_CUT_RANGES_MOST).map(({ from, to }) => ({ from, to }));
    if (united.length > 0) entries.push([key, united]);
  }
  const out: Record<string, MergeRange[]> = {};
  for (const [key, list] of entries.slice(-MERGE_CUT_CLIENTS_MOST)) out[key] = list;
  return out;
}

export function readClaimCuts(value: unknown): Record<string, MergeRange[]> {
  if (typeof value !== "object" || value === null) return {};
  return readCutsMap((value as { cuts?: unknown }).cuts);
}

export function readAllCutsFor(entries: Iterable<readonly [string, unknown]>, targetClient: number): readonly MergeRange[] {
  const key = String(targetClient);
  const found: MergeRange[] = [];
  for (const [, value] of entries) {
    const claim = readClientClaim(value);
    if (claim === null || claim.surface !== "web") continue;
    const list = claim.cuts[key];
    if (list !== undefined) found.push(...list);
  }
  return found.length === 0 ? [] : unite(found);
}

export function withCutFor(existing: unknown, targetClient: number, added: readonly MergeRange[]): Record<string, unknown> | null {
  if (typeof existing !== "object" || existing === null) return null;
  const targetKey = String(targetClient);
  if (!isClientKey(targetKey)) return null;
  const valid = uniteMergeRanges(added);
  if (valid.length === 0) return null;
  const prevMap = readCutsMap((existing as { cuts?: unknown }).cuts);
  const prev = prevMap[targetKey] ?? [];
  const next = mergeCutRanges(prev, valid);
  if (prev.length === next.length && prev.every((one, at) => one.from === next[at]!.from && one.to === next[at]!.to)) return null;
  const ordered: Array<[string, MergeRange[]]> = Object.entries(prevMap).filter(([k]) => k !== targetKey);
  ordered.push([targetKey, next]);
  const cuts: Record<string, MergeRange[]> = {};
  for (const [k, list] of ordered.slice(-MERGE_CUT_CLIENTS_MOST)) cuts[k] = list;
  return { ...(existing as Record<string, unknown>), cuts };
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

function readRecord(value: unknown): MergeClaimRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const { sha, base, from, to, earlier, supersededBy } = value as {
    sha?: unknown;
    base?: unknown;
    from?: unknown;
    to?: unknown;
    earlier?: unknown;
    supersededBy?: unknown;
  };
  if (typeof sha !== "string" || sha === "") return null;
  const record: MergeClaimRecord = { sha, ranges: readStretches(from, to, earlier) };
  if (typeof base === "string" && base !== "") record.base = base;
  if (typeof supersededBy === "string" && supersededBy !== "" && supersededBy !== sha) record.supersededBy = supersededBy;
  return record;
}

function readClientClaim(value: unknown): ClientMergeClaim | null {
  if (typeof value !== "object" || value === null) return null;
  const { surface, prior, cuts } = value as { surface?: unknown; prior?: unknown; cuts?: unknown };
  if (surface !== "web" && surface !== "obsidian") return null;
  const latest = readRecord(value);
  if (latest === null) return null;
  const entries: MergeClaimRecord[] = [];
  if (Array.isArray(prior)) {
    for (const one of prior.slice(0, MERGE_PRIOR_MOST)) {
      const parsed = readRecord(one);
      if (parsed !== null && parsed.sha !== latest.sha) entries.push(parsed);
    }
  }
  entries.push(latest);
  return { surface, latest, entries, cuts: readCutsMap(cuts) };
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
    const claim = readClientClaim(value);
    const client = Number(key);
    if (claim === null || !Number.isInteger(client)) continue;
    const matching = claim.entries.filter((entry) => entry.sha === sha);
    if (client === me && matching.length > 0) own = true;
    if (claim.surface === "web") {
      if (matching.length === 0) continue;
      tab = true;
      const ranges = unite(matching.flatMap((entry) => entry.ranges));
      if (client < me) lowerTabs.set(client, ranges);
      if (client > me && ranges.length > 0) higherTabs.set(client, ranges);
    } else {
      windows.add(client);
      if (matching.length > 0 && client < me) outranking.add(client);
    }
  }
  return { tab, outranking, windows, lowerTabs, higherTabs, own };
}

export interface WebMergePeer {
  client: number;
  twinKey: string;
  base?: string;
  shas: readonly string[];
  hasDescendant: boolean;
  twinRanges: readonly MergeRange[];
  bridgeRanges: readonly MergeRange[];
  cutRanges: readonly MergeRange[];
  sameSha: boolean;
  supersededBy?: string;
  supersederRanges: readonly MergeRange[];
}

interface WebMergeEvidence {
  own: boolean;
  lower: readonly WebMergePeer[];
  higher: readonly WebMergePeer[];
}

export function chainFrom<T extends { sha: string; base?: string | null }>(records: readonly T[], start: (record: T) => boolean): T[] {
  const reached = new Set<T>();
  const shas = new Set<string>();
  for (const record of records) {
    if (start(record)) {
      reached.add(record);
      shas.add(record.sha);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const record of records) {
      if (reached.has(record)) continue;
      if (typeof record.base === "string" && record.base !== "" && shas.has(record.base)) {
        reached.add(record);
        shas.add(record.sha);
        grew = true;
      }
    }
  }
  return records.filter((record) => reached.has(record));
}

export function ancestorChain<T extends { sha: string; base?: string | null }>(
  records: readonly T[],
  fromBase: string,
  toSha: string,
): T[] | null {
  if (fromBase === "" || toSha === "" || fromBase === toSha) return null;
  const pathIndices = new Set<number>();
  const visited = new Set<string>();
  const walk = (sha: string): boolean => {
    if (visited.has(sha)) return false;
    visited.add(sha);
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i]!;
      if (record.sha !== sha) continue;
      const prev = typeof record.base === "string" && record.base !== "" ? record.base : null;
      if (prev === null) continue;
      if (prev === fromBase || walk(prev)) {
        pathIndices.add(i);
        return true;
      }
    }
    return false;
  };
  if (!walk(toSha)) return null;
  return records.filter((_, i) => pathIndices.has(i));
}

export function ancestorsOf<T extends { sha: string; base?: string | null }>(records: readonly T[], toSha: string): T[] {
  if (toSha === "") return [];
  const pathShas = new Set<string>();
  const walk = (sha: string): void => {
    if (pathShas.has(sha)) return;
    pathShas.add(sha);
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i]!;
      if (record.sha !== sha) continue;
      const prev = typeof record.base === "string" && record.base !== "" ? record.base : null;
      if (prev !== null) walk(prev);
    }
  };
  walk(toSha);
  return records.filter((record) => pathShas.has(record.sha));
}

function supersededTipOf(records: readonly MergeClaimRecord[], sha: string): { tip: string; ranges: readonly MergeRange[] } | null {
  const latestBySha = new Map<string, MergeClaimRecord>();
  for (const record of records) latestBySha.set(record.sha, record);
  const first = latestBySha.get(sha);
  if (first === undefined || first.supersededBy === undefined) return null;
  const visited = new Set<string>([sha]);
  let cur: string = first.supersededBy;
  while (true) {
    if (visited.has(cur)) return null;
    visited.add(cur);
    const next = latestBySha.get(cur);
    if (next === undefined) return null;
    if (next.supersededBy === undefined) {
      const ranges = unite(records.filter((r) => r.sha === cur).flatMap((r) => r.ranges));
      return { tip: cur, ranges };
    }
    cur = next.supersededBy;
  }
}

export function webMergeEvidence(
  entries: Iterable<readonly [string, unknown]>,
  sha: string,
  me: number,
  base?: string | null,
): WebMergeEvidence {
  let own = false;
  const lower: WebMergePeer[] = [];
  const higher: WebMergePeer[] = [];
  const wantedBase = typeof base === "string" && base !== "" ? base : null;
  const parsedClaims: Array<{ client: number; claim: ClientMergeClaim }> = [];
  const cutsByTarget = new Map<number, MergeRange[]>();
  for (const [key, value] of entries) {
    const claim = readClientClaim(value);
    const client = Number(key);
    if (claim === null || !Number.isInteger(client) || claim.surface !== "web") continue;
    parsedClaims.push({ client, claim });
    for (const [targetKey, list] of Object.entries(claim.cuts)) {
      const target = Number(targetKey);
      const bucket = cutsByTarget.get(target);
      if (bucket !== undefined) bucket.push(...list);
      else cutsByTarget.set(target, [...list]);
    }
  }
  for (const { client, claim } of parsedClaims) {
    const same = claim.entries.filter((entry) => entry.sha === sha);
    if (client === me) {
      if (same.length > 0) own = true;
      continue;
    }
    const superseded = same.length > 0 ? supersededTipOf(claim.entries, sha) : null;
    let twinKey: string;
    let peerBase: string | undefined;
    let shas: string[];
    let hasDescendant = false;
    let twinRanges: readonly MergeRange[];
    let bridgeRanges: readonly MergeRange[];
    if (same.length > 0) {
      peerBase = same[same.length - 1]?.base;
      const absorbed = claim.entries.filter((entry) => entry.sha !== sha && supersededTipOf(claim.entries, entry.sha)?.tip === sha);
      const sameAncestors = wantedBase !== null ? ancestorChain(claim.entries, wantedBase, sha) : null;
      const sameRanges = unite([...same, ...absorbed, ...(sameAncestors ?? [])].flatMap((entry) => entry.ranges));
      const descendants = chainFrom(claim.entries, (entry) => entry.sha === sha);
      const ancestors = ancestorsOf(claim.entries, sha);
      hasDescendant = descendants.some((entry) => entry.sha !== sha);
      twinKey = sha;
      shas = [sha];
      twinRanges = sameRanges;
      bridgeRanges = unite([...sameRanges, ...descendants.flatMap((entry) => entry.ranges), ...ancestors.flatMap((entry) => entry.ranges)]);
    } else if (wantedBase !== null) {
      const siblings = chainFrom(claim.entries, (entry) => entry.base === wantedBase);
      if (siblings.length === 0) continue;
      shas = [];
      for (const entry of siblings) if (!shas.includes(entry.sha)) shas.push(entry.sha);
      twinKey = shas.join(",");
      twinRanges = unite(siblings.flatMap((entry) => entry.ranges));
      bridgeRanges = twinRanges;
    } else {
      continue;
    }
    const peerCuts = cutsByTarget.get(client);
    const peer: WebMergePeer = {
      client,
      twinKey,
      ...(peerBase !== undefined ? { base: peerBase } : {}),
      shas,
      hasDescendant,
      twinRanges,
      bridgeRanges,
      cutRanges: peerCuts !== undefined ? unite(peerCuts) : [],
      sameSha: same.length > 0,
      ...(superseded !== null ? { supersededBy: superseded.tip } : {}),
      supersederRanges: superseded !== null ? superseded.ranges : [],
    };
    if (client < me) lower.push(peer);
    else if (client > me) higher.push(peer);
  }
  lower.sort((a, b) => a.client - b.client);
  higher.sort((a, b) => a.client - b.client);
  return { own, lower, higher };
}

export function hasMergeEvidence(evidence: MergeEvidence): boolean {
  return evidence.tab || evidence.outranking.size > 0;
}

export function writesLikeTwin(evidence: MergeEvidence, author: number, inObsidianNow: ReadonlySet<number>): boolean {
  if (evidence.outranking.has(author)) return true;
  return evidence.tab && !evidence.windows.has(author) && !inObsidianNow.has(author);
}

export function claimsToDrop(
  keys: readonly string[],
  values: ReadonlyMap<string, unknown>,
  keep: string,
  sha: string,
  most: number = MERGE_CLAIMS_MOST,
): string[] {
  if (keys.length <= most) return [];
  const want = keys.length - most;
  const parsed = new Map<string, ClientMergeClaim | null>();
  const protectedKeys = new Set<string>([keep]);
  for (const key of keys) {
    const claim = readClientClaim(values.get(key));
    parsed.set(key, claim);
    if (claim !== null && claim.entries.some((entry) => entry.sha === sha)) protectedKeys.add(key);
  }
  const live = new Set(keys);
  const dropped = new Set<string>();
  const holdsLiveCut = (key: string): boolean => {
    const claim = parsed.get(key);
    if (claim === null || claim === undefined) return false;
    return Object.keys(claim.cuts).some((target) => target !== key && live.has(target) && !dropped.has(target));
  };
  let grew = true;
  while (grew && dropped.size < want) {
    grew = false;
    for (const key of keys) {
      if (dropped.size >= want) break;
      if (protectedKeys.has(key) || dropped.has(key) || holdsLiveCut(key)) continue;
      dropped.add(key);
      grew = true;
    }
  }
  return [...dropped];
}
