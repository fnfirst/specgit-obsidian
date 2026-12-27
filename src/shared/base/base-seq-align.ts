const WORD_CHAR_BASE = /[\p{L}\p{N}]/u;
const SLUG_OR_ALNUM = /[\p{L}\p{N}_\-/.]/u;
const DIGIT_CHAR = /\p{N}/u;
const CJK_OR_KANA = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|[\u3005\u3031-\u3035\u309B-\u309E\u30FC-\u30FE\uFF70\uFF9E\uFF9F]/u;
const LOWER_CHAR = /\p{Ll}/u;
const UPPER_CHAR = /\p{Lu}/u;
const isWordChar = (ch: string | undefined): boolean => ch !== undefined && WORD_CHAR_BASE.test(ch);

function isSameWordRun(prev: string | undefined, next: string | undefined, after?: string): boolean {
  if (!isWordChar(prev) || !isWordChar(next)) return false;
  if (CJK_OR_KANA.test(prev!) || CJK_OR_KANA.test(next!)) return false;
  if (DIGIT_CHAR.test(prev!) !== DIGIT_CHAR.test(next!)) return false;
  if (LOWER_CHAR.test(prev!) && UPPER_CHAR.test(next!)) return false;
  if (UPPER_CHAR.test(prev!) && UPPER_CHAR.test(next!) && after !== undefined && LOWER_CHAR.test(after)) return false;
  return true;
}

function alnumOf(text: string): string {
  return text.replace(/[^\p{L}\p{N}_]+/gu, "");
}

function isWholeTokenExtension(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 0) return false;
  if (long.startsWith(short)) {
    const next = long[short.length];
    return next !== undefined && !isWordChar(next);
  }
  if (long.endsWith(short)) {
    const prev = long[long.length - short.length - 1];
    return prev !== undefined && !isWordChar(prev);
  }
  return false;
}

function isSingleCharPrefixMatch(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 0 || long.length <= short.length || !long.startsWith(short)) return false;
  const next = long[short.length]!;
  if (!SLUG_OR_ALNUM.test(next)) return true;
  return short.length === 1 && !DIGIT_CHAR.test(short) && DIGIT_CHAR.test(next);
}

function isWrappedTokenExtension(u: string, v: string, pre: number, suf: number): boolean {
  if (pre === 0 || suf === 0) return false;
  const uRest = u.slice(pre, u.length - suf);
  const vRest = v.slice(pre, v.length - suf);
  const delta = uRest === "" ? vRest : vRest === "" ? uRest : "";
  if (delta.length === 0) return false;
  const short = uRest === "" ? u : v;
  if (isWordChar(short[pre - 1]) && !isWordChar(short[short.length - suf]) && !isWordChar(delta[0])) {
    return true;
  }
  return !isWordChar(short[pre - 1]) && isWordChar(short[short.length - suf]) && !isWordChar(delta[delta.length - 1]);
}

function commonHeadTailAlnum(a: string, b: string): { raw: number; alnum: number } {
  const limit = Math.min(a.length, b.length);
  let head = 0;
  while (head < limit && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < limit - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  return {
    raw: head + tail,
    alnum: alnumOf(a.slice(0, head)).length + alnumOf(a.slice(a.length - tail)).length,
  };
}

function longestCommonSubstrLen(a: string, b: string): number {
  if (a.length === 0 || b.length === 0 || a.length * b.length > 16_384) return 0;
  const prev = new Uint16Array(b.length + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    const ch = a.charCodeAt(i - 1);
    for (let j = b.length; j >= 1; j--) {
      if (ch === b.charCodeAt(j - 1)) {
        const next = prev[j - 1]! + 1;
        prev[j] = next;
        if (next > best) best = next;
      } else {
        prev[j] = 0;
      }
    }
  }
  return best;
}

function scorePairCore(a: string, b: string, allowSingleExact: boolean, dist: number): number {
  const ua = alnumOf(a);
  const ub = alnumOf(b);
  const minAlnum = Math.min(ua.length, ub.length);
  const maxAlnum = Math.max(ua.length, ub.length);
  if (minAlnum === 0 || maxAlnum === 0) return 0;
  const edge = commonHeadTailAlnum(a, b);
  const shared = Math.max(edge.alnum, longestCommonSubstrLen(ua, ub));
  const ok =
    shared >= 3 ||
    edge.alnum >= 2 ||
    (allowSingleExact && minAlnum === 1 && edge.alnum === 1 && isSingleCharPrefixMatch(a, b));
  if (!ok || shared * 5 < minAlnum * 2) return 0;
  const edgeContains = a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a);
  const baseScore =
    minAlnum >= 2 && edge.alnum === minAlnum && edgeContains
      ? 1000 - Math.min(200, dist * 10)
      : Math.max(1, Math.round((shared / maxAlnum) ** 3 * 1000));
  return baseScore * 64 + Math.min(63, edge.raw);
}

function commonPrefix2(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let k = 0;
  while (k < limit && a[k] === b[k]) k += 1;
  return k;
}

function commonSuffix2(a: string, b: string, pre: number): number {
  const limit = Math.min(a.length - pre, b.length - pre);
  let k = 0;
  while (k < limit && a[a.length - 1 - k] === b[b.length - 1 - k]) k += 1;
  return k;
}

function rawCommonPrefix3(a: string, b: string, c: string): number {
  const limit = Math.min(a.length, b.length, c.length);
  let k = 0;
  while (k < limit && a[k] === b[k] && b[k] === c[k]) k += 1;
  return k;
}

function rawCommonSuffix3(a: string, b: string, c: string, pre: number): number {
  const limit = Math.min(a.length - pre, b.length - pre, c.length);
  let k = 0;
  while (k < limit && a[a.length - 1 - k] === b[b.length - 1 - k] && b[b.length - 1 - k] === c[c.length - 1 - k]) {
    k += 1;
  }
  return k;
}

function commonPrefix3(a: string, b: string, c: string): number {
  let k = rawCommonPrefix3(a, b, c);
  if (
    k > 0 &&
    (isSameWordRun(a[k - 1], a[k], a[k + 1]) ||
      isSameWordRun(b[k - 1], b[k], b[k + 1]) ||
      isSameWordRun(c[k - 1], c[k], c[k + 1]))
  ) {
    while (k > 0 && isSameWordRun(a[k - 1], a[k], a[k + 1])) k -= 1;
  }
  return k;
}

function commonSuffix3(a: string, b: string, c: string, pre: number): number {
  let k = rawCommonSuffix3(a, b, c, pre);
  if (
    k > 0 &&
    (isSameWordRun(a[a.length - 1 - k], a[a.length - k], a[a.length - k + 1]) ||
      isSameWordRun(b[b.length - 1 - k], b[b.length - k], b[b.length - k + 1]) ||
      isSameWordRun(c[c.length - 1 - k], c[c.length - k], c[c.length - k + 1]))
  ) {
    while (k > 0 && isSameWordRun(a[a.length - 1 - k], a[a.length - k], a[a.length - k + 1])) k -= 1;
  }
  return k;
}

function scoreGapPair(
  u: string,
  v: string,
  bSlice: readonly string[],
  nSlice: readonly string[],
  bi: number,
  ni: number,
): number {
  const dist = Math.abs(bi - ni);
  if (bSlice.length + nSlice.length >= 3) {
    const pairPre = commonPrefix2(u, v);
    const pairSuf = commonSuffix2(u, v, pairPre);
    let boilerPre = 0;
    let maxRawPre = 0;
    for (let k = 0; k < bSlice.length; k++) {
      if (k === bi) continue;
      const w = bSlice[k]!;
      const pre = commonPrefix3(u, v, w);
      if (pre > boilerPre) boilerPre = pre;
      const raw = rawCommonPrefix3(u, v, w);
      if (raw > maxRawPre) maxRawPre = raw;
    }
    for (let k = 0; k < nSlice.length; k++) {
      if (k === ni) continue;
      const w = nSlice[k]!;
      const pre = commonPrefix3(u, v, w);
      if (pre > boilerPre) boilerPre = pre;
      const raw = rawCommonPrefix3(u, v, w);
      if (raw > maxRawPre) maxRawPre = raw;
    }
    let boilerSuf = 0;
    let maxRawSuf = 0;
    for (let k = 0; k < bSlice.length; k++) {
      if (k === bi) continue;
      const w = bSlice[k]!;
      const suf = commonSuffix3(u, v, w, boilerPre);
      if (suf > boilerSuf) boilerSuf = suf;
      const raw = rawCommonSuffix3(u, v, w, maxRawPre);
      if (raw > maxRawSuf) maxRawSuf = raw;
    }
    for (let k = 0; k < nSlice.length; k++) {
      if (k === ni) continue;
      const w = nSlice[k]!;
      const suf = commonSuffix3(u, v, w, boilerPre);
      if (suf > boilerSuf) boilerSuf = suf;
      const raw = rawCommonSuffix3(u, v, w, maxRawPre);
      if (raw > maxRawSuf) maxRawSuf = raw;
    }
    const useRawPre = maxRawPre > boilerPre && maxRawPre === pairPre;
    const useRawSuf = maxRawSuf > boilerSuf && maxRawSuf === pairSuf;
    const stripPre = useRawPre ? maxRawPre : boilerPre;
    const stripSuf = Math.min(useRawSuf ? maxRawSuf : boilerSuf, Math.min(u.length, v.length) - stripPre);
    if (stripPre > 0 || stripSuf > 0) {
      const uStripped = u.slice(stripPre, u.length - stripSuf);
      const vStripped = v.slice(stripPre, v.length - stripSuf);
      if (alnumOf(uStripped).length > 0 && alnumOf(vStripped).length > 0) {
        return scorePairCore(uStripped, vStripped, true, dist);
      }
      return isWholeTokenExtension(u, v) || isWrappedTokenExtension(u, v, stripPre, stripSuf)
        ? (1000 - Math.min(200, dist * 10)) * 64 + Math.min(63, Math.min(u.length, v.length))
        : 0;
    }
  }
  return scorePairCore(u, v, false, dist);
}

export function exactLcsPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  if (n * m > 4096) {
    const out: Array<[number, number]> = [];
    let j = 0;
    for (let i = 0; i < n && j < m; i++) {
      const at = b.indexOf(a[i]!, j);
      if (at >= 0) {
        out.push([i, at]);
        j = at + 1;
      }
    }
    return out;
  }
  const width = m + 1;
  const dp = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + j + 1]! + 1
          : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function alignGap(
  base: readonly string[],
  next: readonly string[],
  bFrom: number,
  bTo: number,
  nFrom: number,
  nTo: number,
  matched: Array<number | null>,
): void {
  const n = bTo - bFrom;
  const m = nTo - nFrom;
  if (n <= 0 || m <= 0 || n * m > 4096) return;
  const bSlice = base.slice(bFrom, bTo);
  const nSlice = next.slice(nFrom, nTo);
  const scores = new Int32Array(n * m);
  for (let i = 0; i < n; i++) {
    const bv = bSlice[i]!;
    for (let j = 0; j < m; j++) scores[i * m + j] = scoreGapPair(bv, nSlice[j]!, bSlice, nSlice, i, j);
  }
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      let best = Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
      const score = scores[i * m + j]!;
      if (score > 0) {
        const diag = score + dp[(i + 1) * width + j + 1]!;
        if (diag > best) best = diag;
      }
      dp[i * width + j] = best;
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const score = scores[i * m + j]!;
    if (score > 0 && dp[i * width + j] === score + dp[(i + 1) * width + j + 1]!) {
      matched[bFrom + i] = nFrom + j;
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
}

export function alignSequence(base: readonly string[], next: readonly string[]): Array<number | null> {
  const matched = new Array<number | null>(base.length).fill(null);
  if (base.length === 0 || next.length === 0) return matched;
  const anchors = exactLcsPairs(base, next);
  let prevB = -1;
  let prevN = -1;
  for (const [bi, ni] of anchors) {
    matched[bi] = ni;
    alignGap(base, next, prevB + 1, bi, prevN + 1, ni, matched);
    prevB = bi;
    prevN = ni;
  }
  alignGap(base, next, prevB + 1, base.length, prevN + 1, next.length, matched);
  return matched;
}

const LCS_CELLS = 250_000;

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

export const ended = (source: string): string => (source === "" || source.endsWith("\n") ? source : `${source}\n`);

function linesOf(source: string): string[] {
  return source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

const splitsPair = (source: string, at: number): boolean => {
  const code = source.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff;
};

const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;
const splitsWord = (source: string, at: number): boolean =>
  at > 0 && at < source.length && WORD_CHAR.test(source[at - 1]!) && WORD_CHAR.test(source[at]!);

function charChange(a: string, b: string, offset: number): TextChange[] {
  if (a === b) return [];
  const most = Math.min(a.length, b.length);
  let head = 0;
  while (head < most && a[head] === b[head]) head += 1;
  if (head > 0 && splitsPair(a, head)) head -= 1;
  let tail = 0;
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  if (tail > 0 && splitsPair(a, a.length - tail)) tail -= 1;
  const rewritten = head + tail < a.length && head + tail < b.length && (head + tail) * 2 < most;
  if (rewritten) return [{ from: offset, to: offset + a.length, insert: b }];
  if (head + tail === a.length && b.length > a.length && splitsWord(a, head)) {
    const insLen = b.length - a.length;
    let pos = head;
    while (pos > 0 && b[pos - 1] === b[pos + insLen - 1]) {
      pos -= 1;
      if (!splitsWord(a, pos) && !splitsPair(a, pos)) {
        return [{ from: offset + pos, to: offset + pos, insert: b.slice(pos, pos + insLen) }];
      }
    }
  }
  if (head + tail === b.length && a.length > b.length && splitsWord(b, head)) {
    const delLen = a.length - b.length;
    let pos = head;
    while (pos > 0 && a[pos - 1] === a[pos + delLen - 1]) {
      pos -= 1;
      if (!splitsWord(b, pos) && !splitsPair(b, pos)) {
        return [{ from: offset + pos, to: offset + pos + delLen, insert: "" }];
      }
    }
  }
  return [{ from: offset + head, to: offset + a.length - tail, insert: b.slice(head, b.length - tail) }];
}

export function lineRuns(a: readonly string[], b: readonly string[]): Array<[number, number, number, number]> {
  if (a.length === 0 || b.length === 0 || a.length * b.length > LCS_CELLS) return [[0, a.length, 0, b.length]];
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] =
        a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const runs: Array<[number, number, number, number]> = [];
  let i = 0;
  let j = 0;
  let fromA = 0;
  let fromB = 0;
  const close = () => {
    if (i > fromA || j > fromB) runs.push([fromA, i, fromB, j]);
  };
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      close();
      i += 1;
      j += 1;
      fromA = i;
      fromB = j;
    } else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) i += 1;
    else j += 1;
  }
  i = a.length;
  j = b.length;
  close();
  return runs;
}

export function textChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const a = linesOf(before);
  const b = linesOf(after);
  let head = 0;
  let offset = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) offset += a[head++]!.length;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const changes: TextChange[] = [];
  let at = offset;
  let done = 0;
  for (const [fromA, toA, fromB, toB] of lineRuns(midA, midB)) {
    while (done < fromA) at += midA[done++]!.length;
    if (toA - fromA === toB - fromB) {
      for (let k = 0; k < toA - fromA; k++) {
        changes.push(...charChange(midA[done]!, midB[fromB + k]!, at));
        at += midA[done++]!.length;
      }
      continue;
    }
    const gone = midA.slice(fromA, toA).join("");
    changes.push(...charChange(gone, midB.slice(fromB, toB).join(""), at));
    at += gone.length;
    done = toA;
  }
  return changes;
}

export function rebaseText(base: string, mine: string, theirs: string): string {
  if (theirs === base) return mine;
  if (mine === base) return theirs;
  const moved = textChanges(base, theirs);
  const shiftedTo = (position: number): number => {
    let shift = 0;
    for (const change of moved) {
      if (change.to <= position) shift += change.insert.length - (change.to - change.from);
      else if (change.from < position) return change.from + shift + change.insert.length;
      else break;
    }
    return position + shift;
  };
  const onTheirs: TextChange[] = [];
  for (const { from, to, insert } of textChanges(base, mine)) {
    const at = shiftedTo(from);
    let kept = from;
    const remove = (end: number) => {
      if (end <= kept) return;
      const start = shiftedTo(kept);
      onTheirs.push({ from: start, to: start + (end - kept), insert: "" });
    };
    if (insert !== "") onTheirs.push({ from: at, to: at, insert });
    for (const change of moved) {
      if (change.to <= kept || change.from >= to) continue;
      remove(Math.max(kept, change.from));
      kept = Math.min(to, change.to);
    }
    remove(to);
  }
  let out = theirs;
  for (let i = onTheirs.length - 1; i >= 0; i--) {
    const change = onTheirs[i]!;
    out = out.slice(0, change.from) + change.insert + out.slice(change.to);
  }
  return mine.endsWith("\n") && theirs.endsWith("\n") ? ended(out) : out;
}

export interface ScalarMvEntry {
  next: string;
  prev: string;
}

export interface TextEditSpan {
  start: number;
  end: number;
  client: number;
}

export interface BlockRange {
  start: number;
  contentEnd?: number;
  end: number;
  indent: number;
  keyHash?: number;
}

export interface SpanClaim {
  owner: number;
  start: number;
  contentEnd: number;
  end: number;
  indent: number;
  rev: number;
  keyHash?: number;
  byClient?: number;
  byClock?: number;
}

export interface EffectiveOwnerSpans {
  blocks: BlockRange[];
  clears: Array<{ start: number; end: number }>;
}

export function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function clampContentEnd(start: number, end: number, contentEnd: number): number {
  return Math.max(start, Math.min(end + 1, contentEnd));
}

export function subtractBlockRanges(
  existing: readonly BlockRange[],
  subtract: ReadonlyArray<{ start: number; end: number }>,
): BlockRange[] {
  if (existing.length === 0 || subtract.length === 0) return [...existing];
  let current: BlockRange[] = [...existing];
  for (const cut of subtract) {
    if (cut.end <= cut.start) continue;
    const next: BlockRange[] = [];
    for (const r of current) {
      if (cut.end <= r.start || cut.start >= r.end) next.push(r);
      else {
        const ce = r.contentEnd ?? r.end;
        const kh = r.keyHash !== undefined ? { keyHash: r.keyHash } : {};
        if (cut.start > r.start) next.push({ start: r.start, contentEnd: clampContentEnd(r.start, cut.start, ce), end: cut.start, indent: r.indent, ...kh });
        if (cut.end < r.end) next.push({ start: cut.end, contentEnd: clampContentEnd(cut.end, r.end, ce), end: r.end, indent: r.indent, ...kh });
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}

export function hasNumInRange(sorted: readonly number[], from: number, to: number): boolean {
  if (sorted.length === 0 || to <= from) return false;
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = sorted[mid]!;
    if (val < from) lo = mid + 1;
    else if (val >= to) hi = mid - 1;
    else return true;
  }
  return false;
}

export function findByClock<T>(
  byClient: ReadonlyMap<number, T[]>,
  sorted: Set<number>,
  client: number,
  clock: number,
  startOf: (item: T) => number,
  endOf: (item: T) => number,
): T | null {
  const list = byClient.get(client);
  if (!list || list.length === 0) return null;
  if (!sorted.has(client)) {
    list.sort((a, b) => startOf(a) - startOf(b));
    sorted.add(client);
  }
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cur = list[mid]!;
    if (clock < startOf(cur)) hi = mid - 1;
    else if (clock >= endOf(cur)) lo = mid + 1;
    else return cur;
  }
  return null;
}

export function parseMvEntry(raw: unknown): ScalarMvEntry | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { next: parsed[0], prev: parsed[1] };
    }
  } catch {
    return null;
  }
  return null;
}

export function hashKey32(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0;
  return h === 0 ? 1 : h;
}

export function hash53(bytes: Uint8Array): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 2654435761);
    h2 = Math.imul(h2 ^ byte, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function coalesceBlockRanges(ranges: readonly BlockRange[], mergeTouching = false): BlockRange[] {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end || a.indent - b.indent || (a.keyHash ?? 0) - (b.keyHash ?? 0));
  const out: BlockRange[] = [];
  for (const cur of sorted) {
    const prev = out[out.length - 1];
    const prevCe = prev ? (prev.contentEnd ?? prev.end) : 0;
    const curCe = cur.contentEnd ?? cur.end;
    const sameKey = prev !== undefined && (cur.keyHash ?? 0) === (prev.keyHash ?? 0);
    if (prev && sameKey && cur.indent === prev.indent && cur.start < prev.end) {
      if (cur.end > prev.end) {
        prev.end = cur.end;
        if (curCe > cur.start) prev.contentEnd = curCe;
      } else if (curCe > prevCe) {
        prev.contentEnd = curCe;
      }
    } else if (
      prev &&
      mergeTouching &&
      sameKey &&
      cur.indent === prev.indent &&
      cur.start === prev.end &&
      ((prevCe > prev.end && curCe > cur.start) || (prevCe <= prev.end && curCe <= cur.start))
    ) {
      prev.end = cur.end;
      if (curCe > cur.start) prev.contentEnd = curCe;
    } else {
      out.push({ start: cur.start, contentEnd: curCe, end: cur.end, indent: cur.indent, ...(cur.keyHash !== undefined ? { keyHash: cur.keyHash } : {}) });
    }
  }
  return out;
}

export type PreHeaderOriginCheck = (
  from: number,
  to: number,
  headerStart: number,
  headerEnd: number,
  lineIndent: number,
  blocks: readonly BlockRange[],
  requireCommentEnd?: boolean | "coherent" | "coherent-end",
) => boolean;

export function inBlockRange(offset: number, lineIndent: number, block: BlockRange): boolean {
  if (offset < block.start || offset >= block.end) return false;
  const boundary = (block.contentEnd ?? block.end) - 1;
  return offset < boundary || lineIndent >= block.indent;
}

export const commentsOf = (source: string): string[] => Array.from(source.matchAll(/(?:^|[ \t])(#[^\r\n]*)/gm), (found) => found[1]!);

export function keepsTextString(textVal: string, specVal: string): boolean {
  if (textVal === specVal) return false;
  const have = textVal.trim().split(/\s+/).filter(Boolean);
  const want = specVal.trim().split(/\s+/).filter(Boolean);
  if (have.length < want.length || want.length === 0) return false;
  let exact = 0;
  let grew = have.length > want.length;
  let at = 0;
  for (const word of have) {
    if (at >= want.length) break;
    const target = want[at]!;
    if (word === target) {
      exact += 1;
      at += 1;
    } else if (word.startsWith(target) || word.endsWith(target)) {
      grew = true;
      at += 1;
    }
  }
  return at === want.length && exact > 0 && (grew || textVal.length > specVal.length);
}

function nonWsCharCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  return counts;
}

export function withinCharBound(candidate: string, entries: readonly ScalarMvEntry[]): boolean {
  if (entries.length === 0) return false;
  const candCounts = nonWsCharCounts(candidate);
  if (candCounts.size === 0) return true;
  const maxBase = new Map<string, number>();
  const added = new Map<string, number>();
  for (const entry of entries) {
    const prevCounts = nonWsCharCounts(entry.prev);
    const nextCounts = nonWsCharCounts(entry.next);
    for (const [ch, n] of prevCounts) {
      if (n > (maxBase.get(ch) ?? 0)) maxBase.set(ch, n);
    }
    for (const [ch, n] of nextCounts) {
      const diff = n - (prevCounts.get(ch) ?? 0);
      if (diff > 0) added.set(ch, (added.get(ch) ?? 0) + diff);
    }
  }
  for (const [ch, n] of candCounts) {
    if (n > (maxBase.get(ch) ?? 0) + (added.get(ch) ?? 0)) return false;
  }
  return true;
}

export function matchViewIndices(
  existing: ReadonlyArray<{ name: string; type: string }>,
  next: ReadonlyArray<{ name: string; type: string }>,
): Array<number | null> {
  const existingCounts = new Map<string, number>();
  for (const item of existing) existingCounts.set(item.name, (existingCounts.get(item.name) ?? 0) + 1);
  const nextCounts = new Map<string, number>();
  for (const view of next) nextCounts.set(view.name, (nextCounts.get(view.name) ?? 0) + 1);
  const used = new Set<number>();
  const matched: Array<number | null> = new Array<number | null>(next.length).fill(null);
  next.forEach((v, j) => {
    if (nextCounts.get(v.name) !== 1 || existingCounts.get(v.name) !== 1) return;
    const hit = existing.findIndex((item, i) => !used.has(i) && item.name === v.name);
    if (hit >= 0) {
      matched[j] = hit;
      used.add(hit);
    }
  });
  next.forEach((v, j) => {
    if (matched[j] !== null) return;
    const typed = existing.findIndex((item, i) => !used.has(i) && item.name === v.name && item.type === v.type);
    const hit = typed >= 0 ? typed : existing.findIndex((item, i) => !used.has(i) && item.name === v.name);
    if (hit >= 0) {
      matched[j] = hit;
      used.add(hit);
    }
  });
  next.forEach((v, j) => {
    if (matched[j] === null && j < existing.length && !used.has(j) && existing[j]!.type === v.type) {
      matched[j] = j;
      used.add(j);
    }
  });
  next.forEach((_v, j) => {
    if (matched[j] === null && j < existing.length && !used.has(j)) {
      matched[j] = j;
      used.add(j);
    }
  });
  return matched;
}

export function hasOverlappingDelete(base: string, a: string, b: string): boolean {
  const aEdits = textChanges(base, a);
  const bEdits = textChanges(base, b);
  return aEdits.some((x) => x.to > x.from && bEdits.some((y) => y.to > y.from && x.from < y.to && y.from < x.to));
}

export function mergeCleanScalarList<T extends string | number | boolean | null>(
  baseList: readonly T[] | undefined,
  typedList: readonly T[] | undefined,
  savedList: readonly T[] | undefined,
  mergedList: readonly T[] | undefined,
): T[] | undefined {
  if (!baseList || !typedList || !savedList) {
    return typedList ? [...typedList] : undefined;
  }
  const asStrings = (items: readonly T[]): string[] => items.map((v) => String(v));
  const tAlign = alignSequence(asStrings(baseList), asStrings(typedList));
  const sAlign = alignSequence(asStrings(baseList), asStrings(savedList));
  const usedSaved = new Set<number>();
  for (const si of sAlign) if (si !== null) usedSaved.add(si);
  const unmatchedSavedCounts = new Map<T, number>();
  for (let si = 0; si < savedList.length; si++) {
    if (!usedSaved.has(si)) {
      const sv = savedList[si]!;
      unmatchedSavedCounts.set(sv, (unmatchedSavedCounts.get(sv) ?? 0) + 1);
    }
  }
  const out = [...typedList];
  const dropIndices = new Set<number>();
  let changed = false;
  const extras: T[] = [];
  for (let bi = 0; bi < baseList.length; bi++) {
    const ti = tAlign[bi];
    const si = sAlign[bi];
    const bv = baseList[bi];
    if (si === null || si === undefined) {
      if (ti !== null && ti !== undefined && typedList[ti] === bv) {
        const moved = bv !== undefined ? (unmatchedSavedCounts.get(bv) ?? 0) : 0;
        if (moved > 0 && bv !== undefined) {
          unmatchedSavedCounts.set(bv, moved - 1);
        } else {
          dropIndices.add(ti);
          changed = true;
        }
      }
      continue;
    }
    const sv = savedList[si];
    if (ti === null || ti === undefined) {
      if (sv !== bv && sv !== undefined && !out.includes(sv)) {
        extras.push(sv);
        changed = true;
      }
      continue;
    }
    const tv = typedList[ti];
    if (sv === bv) continue;
    if (tv === bv && sv !== undefined) {
      out[ti] = sv;
      changed = true;
      continue;
    }
    if (typeof bv !== "string" || typeof tv !== "string" || typeof sv !== "string" || tv === sv) continue;
    if (hasOverlappingDelete(bv, tv, sv)) continue;
    const pick = (cand: T | undefined): cand is T =>
      typeof cand === "string" &&
      cand !== tv &&
      cand !== sv &&
      keepsTextString(cand, tv) &&
      keepsTextString(cand, sv) &&
      withinCharBound(cand, [{ next: tv, prev: bv }, { next: sv, prev: bv }]);
    const rebased = rebaseText(bv, sv, tv) as T;
    const hit =
      (mergedList && pick(mergedList[ti]) ? mergedList[ti] : undefined) ??
      mergedList?.find((cand) => pick(cand)) ??
      (pick(rebased) ? rebased : undefined);
    if (hit !== undefined) {
      out[ti] = hit;
      changed = true;
    }
  }
  const kept = dropIndices.size > 0 ? out.filter((_, idx) => !dropIndices.has(idx)) : out;
  const baseLeft = new Map<T, number>();
  for (const bv of baseList) baseLeft.set(bv, (baseLeft.get(bv) ?? 0) + 1);
  for (let bi = 0; bi < baseList.length; bi++) {
    const si = sAlign[bi];
    if (si !== null && si !== undefined && savedList[si] === baseList[bi]) {
      const bv = baseList[bi]!;
      const rem = baseLeft.get(bv) ?? 0;
      if (rem > 0) baseLeft.set(bv, rem - 1);
    }
  }
  const addedFromSaved: T[] = [];
  for (let si = 0; si < savedList.length; si++) {
    if (usedSaved.has(si)) continue;
    const sv = savedList[si]!;
    const rem = baseLeft.get(sv) ?? 0;
    if (rem > 0) {
      baseLeft.set(sv, rem - 1);
      continue;
    }
    if (!kept.includes(sv) && !extras.includes(sv) && !addedFromSaved.includes(sv)) {
      addedFromSaved.push(sv);
      changed = true;
    }
  }
  return changed ? [...extras, ...kept, ...addedFromSaved] : [...typedList];
}

export function maxWeightAssignment(
  rows: number,
  cols: number,
  weight: (row: number, col: number) => number,
): Array<number | null> {
  const result = new Array<number | null>(rows).fill(null);
  if (rows === 0 || cols === 0) return result;
  const n = Math.max(rows, cols);
  if (n > 64) {
    const used = new Set<number>();
    for (let i = 0; i < rows; i++) {
      let bestJ = -1;
      let bestW = 0;
      for (let j = 0; j < cols; j++) {
        if (used.has(j)) continue;
        const w = weight(i, j);
        if (w > bestW) {
          bestW = w;
          bestJ = j;
        }
      }
      if (bestJ >= 0) {
        result[i] = bestJ;
        used.add(bestJ);
      }
    }
    return result;
  }
  const distCap = 1023;
  const scale = 1024 * (n + 1);
  const cost = (i: number, j: number): number => {
    if (i >= rows || j >= cols) return 0;
    const w = weight(i, j);
    return w > 0 ? -(w * scale - Math.min(distCap, Math.abs(i - j))) : 0;
  };
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = cost(i0 - 1, j - 1) - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          const rowIdx = p[j]!;
          u[rowIdx] = u[rowIdx]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }
  for (let j = 1; j <= n; j++) {
    const i = p[j]! - 1;
    const col = j - 1;
    if (i >= 0 && i < rows && col < cols && weight(i, col) > 0) result[i] = col;
  }
  return result;
}
