import { isMap, isNode, isScalar, isSeq, parseDocument, type Document, type Node, type Pair, type YAMLMap } from "yaml";
import { baseView } from "./base";
import { mapKeyName, yamlComments, type YamlCommentToken } from "./base-patch-filters";
import { createPostViewsLeadMatcher } from "./base-post-views-leads";

export interface PieceLayout {
  lines: string[];
  lineStarts: number[];
  standalone: Set<number>;
  first: number;
  last: number;
  leadNotes: string[];
  bodyNotes: string[];
  trailNotes: string[];
  allNotes: string[];
}

export function commentOffsetsOf(text: string): ReadonlySet<number> | undefined {
  return text.includes("#") ? new Set(yamlComments(text).map((comment) => comment.offset)) : undefined;
}

export function analyzePiece(text: string): PieceLayout {
  const raw = text.endsWith("\n") ? text.slice(0, -1) : text;
  const lines = raw.split("\n");
  const lineStarts: number[] = [];
  let pos = 0;
  for (const line of lines) {
    lineStarts.push(pos);
    pos += line.length + 1;
  }
  const comments = yamlComments(text);
  const standalone = new Set<number>();
  const commentLines: Array<{ li: number; text: string }> = [];
  let li = 0;
  for (const comment of comments) {
    while (li + 1 < lineStarts.length && lineStarts[li + 1]! <= comment.offset) li += 1;
    if (text.slice(lineStarts[li], comment.offset).trim() === "") standalone.add(li);
    commentLines.push({ li, text: comment.text });
  }
  const isContent = (idx: number): boolean => lines[idx]!.trim() !== "" && !standalone.has(idx);
  let first = -1;
  let last = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!isContent(i)) continue;
    if (first < 0) first = i;
    last = i;
  }
  const leadNotes: string[] = [];
  const bodyNotes: string[] = [];
  const trailNotes: string[] = [];
  const allNotes: string[] = [];
  for (const entry of commentLines) {
    allNotes.push(entry.text);
    if (first < 0 || entry.li < first) leadNotes.push(entry.text);
    else if (entry.li <= last) bodyNotes.push(entry.text);
    else trailNotes.push(entry.text);
  }
  return { lines, lineStarts, standalone, first, last, leadNotes, bodyNotes, trailNotes, allNotes };
}

export function newNotes(
  untouched: string,
  written: string,
  before: readonly string[],
  expandBody?: (pieceNotes: readonly string[], writtenNotes: readonly string[]) => string[],
): { above: string; below: string } {
  const u = analyzePiece(untouched);
  const w = analyzePiece(written);
  const addCounts = (map: Map<string, number>, list: readonly string[]): void => {
    for (const note of list) map.set(note, (map.get(note) ?? 0) + 1);
  };
  const take = (map: Map<string, number>, key: string): boolean => {
    const left = map.get(key) ?? 0;
    if (left <= 0) return false;
    if (left > 1) map.set(key, left - 1);
    else map.delete(key);
    return true;
  };
  const remBefore = new Map<string, number>();
  const remBody = new Map<string, number>();
  const remLead = new Map<string, number>();
  const remTrail = new Map<string, number>();
  addCounts(remBefore, before);
  addCounts(remBody, u.bodyNotes);
  addCounts(remLead, u.leadNotes);
  addCounts(remTrail, u.trailNotes);
  const bodyUsed = expandBody ? expandBody(u.allNotes, w.bodyNotes) : w.bodyNotes;
  for (const note of bodyUsed) {
    if (!take(remBody, note) && !take(remBefore, note) && !take(remTrail, note)) take(remLead, note);
  }
  const matchOwn = (want: readonly string[], excess: Map<string, number>): { own: Map<string, number>; excess: Map<string, number> } => {
    const own = new Map<string, number>();
    for (const note of want) {
      if (take(excess, note)) own.set(note, (own.get(note) ?? 0) + 1);
    }
    return { own, excess };
  };
  const lead = matchOwn(w.leadNotes, remLead);
  const trail = matchOwn(w.trailNotes, remTrail);
  const pool = new Map<string, number>();
  for (const map of [remBefore, remBody, lead.excess, trail.excess]) {
    for (const [note, n] of map) pool.set(note, (pool.get(note) ?? 0) + n);
  }
  const emit = (from: number, to: number, own: Map<string, number>): string => {
    let out = "";
    for (let idx = from; idx < to; idx += 1) {
      if (!w.standalone.has(idx)) continue;
      const line = w.lines[idx]!;
      const note = line.trim();
      if (take(own, note) || take(pool, note)) continue;
      out += `${line}\n`;
    }
    return out;
  };
  return {
    above: emit(0, Math.max(0, w.first), lead.own),
    below: w.first < 0 ? "" : emit(w.last + 1, w.lines.length, trail.own),
  };
}

export function walkCommentsUp(
  text: string,
  start: number,
  floor: number,
  maxIndent = Infinity,
  allowAfterBlank = false,
  commentOffsets?: ReadonlySet<number>,
): number {
  let pos = start;
  let [sawBlank, sawNote] = [false, false];
  while (pos > floor) {
    const above = pos <= 1 ? 0 : text.lastIndexOf("\n", pos - 2) + 1;
    if (above < floor) break;
    const line = text.slice(above, pos - 1);
    const trimmed = line.trimStart();
    if (trimmed === "") { if (!sawNote) sawBlank = true; }
    else {
      const indent = line.length - trimmed.length;
      if (
        !trimmed.startsWith("#") ||
        (commentOffsets !== undefined && !commentOffsets.has(above + indent)) ||
        (indent > maxIndent && !(allowAfterBlank && sawBlank))
      ) break;
      sawNote = true;
    }
    pos = above;
  }
  return pos;
}

export function strictSeqTailEnd(text: string, floor: number, ceil: number, maxIndent: number): number {
  if (ceil <= floor) return ceil;
  if (text[ceil - 1] === "\n") return walkCommentsUp(text, ceil, floor, maxIndent, false, commentOffsetsOf(text));
  const src = `${text.slice(0, ceil)}\n`;
  return Math.min(ceil, walkCommentsUp(src, ceil + 1, floor, maxIndent, false, commentOffsetsOf(src)));
}

export function topStarts(text: string, doc: Document): number[] | null {
  if (!isMap(doc.contents) || doc.contents.flow || doc.contents.items.length === 0) return null;
  const offsets = commentOffsetsOf(text);
  const starts: number[] = [];
  for (const pair of doc.contents.items) {
    const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
    if (keyStart === undefined || text.lastIndexOf("\n", keyStart - 1) + 1 !== keyStart) return null;
    starts.push(starts.length === 0 ? 0 : walkCommentsUp(text, keyStart, 0, 0, false, offsets));
  }
  return starts;
}

export function bodyLineIndices(pieces: readonly string[], firstLine: (index: number) => number): Set<number> {
  const inside = new Set<number>();
  pieces.forEach((piece, j) => {
    const { first, last } = analyzePiece(piece);
    for (let k = first + 1; k < last; k += 1) inside.add(firstLine(j) + k);
  });
  return inside;
}

export function keepNotesNotDropped(baseNotes: readonly string[], sideNotes: readonly string[]): (line: string) => boolean {
  const counts = new Map<string, number>();
  for (const note of baseNotes) counts.set(note, (counts.get(note) ?? 0) + 1);
  for (const note of sideNotes) counts.set(note, (counts.get(note) ?? 0) - 1);
  return (line: string): boolean => {
    const key = `#${line}`.trim();
    const dropped = counts.get(key) ?? 0;
    if (dropped > 0) {
      counts.set(key, dropped - 1);
      return false;
    }
    return true;
  };
}

interface TopSection {
  key: string;
  start: number;
  keyStart: number;
  contentEnd: number;
  bodyEnd: number;
  end: number;
}

interface ParsedTopSections {
  shown: string;
  limit: number;
  sections: TopSection[];
  comments: YamlCommentToken[];
}

function parseTopSectionsOrEmpty(raw: string): ParsedTopSections | null {
  const shown = baseView(raw);
  const doc = parseDocument(shown, { keepSourceTokens: true });
  if (doc.errors.length > 0) return null;
  const trimmed = shown.replace(/\n+$/, "").length;
  const limit = trimmed === 0 ? shown.length : Math.min(shown.length, trimmed + 1);
  const comments = yamlComments(shown);
  if (doc.contents === null) return { shown, limit, sections: [], comments };
  const tops = topStarts(shown, doc);
  if (!tops || !isMap(doc.contents)) return null;
  const items = doc.contents.items;
  const sections: TopSection[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const pair = items[i]!;
    const key = mapKeyName(pair.key);
    const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
    if (key === null || keyStart === undefined) return null;
    const start = tops[i]!;
    const end = i + 1 < items.length ? tops[i + 1]! : limit;
    const bodyEnd = strictSeqTailEnd(shown, keyStart, end, 0);
    const contentEnd = strictSeqTailEnd(shown, keyStart, bodyEnd, Infinity);
    sections.push({ key, start, keyStart, contentEnd, bodyEnd, end });
  }
  return { shown, limit, sections, comments };
}

function parseTopSections(raw: string): ParsedTopSections | null {
  const parsed = parseTopSectionsOrEmpty(raw);
  return parsed && parsed.sections.length > 0 ? parsed : null;
}

function countInRange(comments: readonly YamlCommentToken[], from: number, to: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (const comment of comments) {
    if (comment.offset >= from && comment.offset < to) counts.set(comment.text, (counts.get(comment.text) ?? 0) + 1);
  }
  return counts;
}

export function baseViewNeighbourKeys(baseRaw: string): { before: Set<string>; after: Set<string> } {
  const shown = baseView(baseRaw);
  const doc = parseDocument(shown);
  const before = new Set<string>();
  const after = new Set<string>();
  if (!isMap(doc.contents)) return { before, after };
  const top = doc.contents.items.findIndex((pair) => mapKeyName(pair.key) === "views");
  if (top < 0) return { before, after };
  for (let i = 0; i < doc.contents.items.length; i += 1) {
    if (i === top) continue;
    const key = mapKeyName(doc.contents.items[i]!.key);
    if (key !== null) (i < top ? before : after).add(key);
  }
  return { before, after };
}

type OriginCounts = Map<string, Map<string, number>>;

export interface SectionDeposits {
  side: "ours" | "theirs";
  byDest: Map<string, OriginCounts>;
  eof: OriginCounts;
  docBefore: OriginCounts;
}

const normComment = (line: string): string => (line === " " ? "#" : `#${line}`).trimEnd();

function addOriginCount(dst: OriginCounts, fromKey: string, text: string, n = 1): void {
  if (n <= 0) return;
  let cMap = dst.get(fromKey);
  if (!cMap) { cMap = new Map(); dst.set(fromKey, cMap); }
  cMap.set(text, (cMap.get(text) ?? 0) + n);
}

function mergeOrigins(dst: OriginCounts, src: OriginCounts): void {
  for (const [fromKey, cMap] of src) {
    for (const [text, n] of cMap) addOriginCount(dst, fromKey, text, n);
  }
}

function cloneOrigins(src: OriginCounts | undefined): OriginCounts {
  const out: OriginCounts = new Map();
  if (src) mergeOrigins(out, src);
  return out;
}

function commentLinesCount(texts: readonly (string | null | undefined)[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const text of texts) {
    if (typeof text !== "string" || text.length === 0) continue;
    for (const line of text.split("\n")) {
      if (line === "") continue;
      const key = normComment(line);
      out.set(key, (out.get(key) ?? 0) + 1);
    }
  }
  return out;
}

export function hasMissingTrail(written: string, orig: string): boolean {
  const want = analyzePiece(orig).trailNotes;
  if (want.length === 0) return false;
  const counts = new Map<string, number>();
  for (const note of analyzePiece(written).trailNotes) counts.set(note, (counts.get(note) ?? 0) + 1);
  for (const note of want) {
    const left = counts.get(note) ?? 0;
    if (left <= 0) return true;
    counts.set(note, left - 1);
  }
  return false;
}

function endsWithIndentZeroComment(shown: string): boolean {
  let end = shown.length;
  while (end > 0 && (shown[end - 1] === "\n" || shown[end - 1] === "\r" || shown[end - 1] === " " || shown[end - 1] === "\t")) end -= 1;
  if (end === 0) return false;
  return shown[shown.lastIndexOf("\n", end - 1) + 1] === "#";
}

export function hoistGluedEofComment(doc: Document, root: YAMLMap, shown: string): void {
  const origLastPair = root.items.at(-1);
  const origLastKey = origLastPair ? mapKeyName(origLastPair.key) : null;
  if (!origLastPair || origLastKey === null || !endsWithIndentZeroComment(shown)) return;
  const parsedShown = parseTopSections(shown);
  const lastSec = parsedShown?.sections.at(-1);
  if (!parsedShown || !lastSec || lastSec.key !== origLastKey) return;
  const eofTokens = parsedShown.comments.filter((comment) => comment.offset >= lastSec.bodyEnd && comment.offset < parsedShown.limit);
  if (eofTokens.length === 0) return;
  const want = eofTokens.map((comment) => comment.text);
  const trailingDoc: string[] = [];
  for (const text of [root.comment, doc.comment]) {
    if (typeof text !== "string" || text.length === 0) continue;
    for (const line of text.split("\n")) if (line !== "") trailingDoc.push(normComment(line));
  }
  let ti = trailingDoc.length - 1;
  while (want.length > 0 && ti >= 0 && want.at(-1) === trailingDoc[ti]) {
    want.pop();
    ti -= 1;
  }
  if (want.length === 0) return;
  const chain: Node[] = [];
  let cur: unknown = origLastPair.value;
  while (isNode(cur)) {
    chain.push(cur);
    if (isMap(cur) && !cur.flow && cur.items.length > 0) cur = cur.items.at(-1)!.value;
    else if (isSeq(cur) && !cur.flow && cur.items.length > 0) cur = cur.items.at(-1);
    else break;
  }
  for (let k = 0; k < chain.length; k += 1) {
    const holder = chain[k]!;
    if (!holder.comment) continue;
    const lines = holder.comment.split("\n");
    let wi = want.length - 1;
    let idx = lines.length - 1;
    while (idx >= 0 && wi >= 0) {
      if (lines[idx] === "") { idx -= 1; continue; }
      if (normComment(lines[idx]!) !== want[wi]) break;
      wi -= 1;
      idx -= 1;
    }
    if (wi >= 0) continue;
    let keepEnd = idx + 1;
    while (keepEnd > 0 && lines[keepEnd - 1] === "") keepEnd -= 1;
    const kept = lines.slice(0, keepEnd).join("\n");
    const hoisted = lines.slice(keepEnd).join("\n");
    holder.comment = kept !== "" ? kept : null;
    if (root.comment) root.comment = `${hoisted}\n${root.comment}`;
    else doc.comment = doc.comment ? `${hoisted}\n${doc.comment}` : hoisted;
    return;
  }
}

export function createDepositTracker(
  root: YAMLMap,
  doc: Document,
  register: (map: YAMLMap, hook: (removed: Pair, next: Pair | null, toDocBefore: boolean, notes: readonly string[]) => void) => void,
  prev?: SectionDeposits,
  shown?: string,
) {
  const origPairKey = new Map<Pair, string>();
  for (const pair of root.items) {
    const key = mapKeyName(pair.key);
    if (key !== null) origPairKey.set(pair, key);
  }
  const carried = new Map<Pair, OriginCounts>();
  const eofOrigins: OriginCounts = cloneOrigins(prev?.eof);
  const docBeforeOrigins: OriginCounts = new Map();
  const pairCarried = (pair: Pair): OriginCounts => {
    let map = carried.get(pair);
    if (!map) { map = new Map(); carried.set(pair, map); }
    return map;
  };
  const origFirstPair = root.items[0];
  const origFirstKey = origFirstPair ? origPairKey.get(origFirstPair) : undefined;
  const origLastPair = root.items.at(-1);
  const origLastKey = origLastPair ? origPairKey.get(origLastPair) : undefined;
  const lastPairEof = new Map<string, number>();
  if (shown !== undefined && origLastPair !== undefined && origLastKey !== undefined && endsWithIndentZeroComment(shown)) {
    const parsedShown = parseTopSections(shown);
    const lastSec = parsedShown?.sections.at(-1);
    if (parsedShown && lastSec && lastSec.key === origLastKey) {
      const eofActual = countInRange(parsedShown.comments, lastSec.bodyEnd, parsedShown.limit);
      const accountedEof = commentLinesCount([doc.comment, root.comment]);
      for (const [text, n] of eofActual) {
        const glued = n - (accountedEof.get(text) ?? 0);
        if (glued > 0) lastPairEof.set(text, glued);
      }
    }
  }
  const docLeadAvail = commentLinesCount([doc.commentBefore, root.commentBefore]);
  if (prev) {
    const key0LeadAvail = origFirstPair && isNode(origFirstPair.key) ? commentLinesCount([origFirstPair.key.commentBefore]) : new Map<string, number>();
    const takeFrom = (avail: Map<string, number>, dest: OriginCounts, fromKey: string, text: string, rem: number): number => {
      const take = Math.min(rem, avail.get(text) ?? 0);
      if (take > 0) { addOriginCount(dest, fromKey, text, take); avail.set(text, (avail.get(text) ?? 0) - take); }
      return rem - take;
    };
    const splitLead = (src: OriginCounts, preferDoc: boolean): void => {
      const firstDest = origFirstPair ? pairCarried(origFirstPair) : null;
      for (const [fromKey, cMap] of src) {
        for (const [text, n] of cMap) {
          let rem = n;
          if (preferDoc) {
            rem = takeFrom(docLeadAvail, docBeforeOrigins, fromKey, text, rem);
            if (rem > 0 && firstDest) rem = takeFrom(key0LeadAvail, firstDest, fromKey, text, rem);
            if (rem > 0) addOriginCount(docBeforeOrigins, fromKey, text, rem);
          } else {
            if (firstDest) rem = takeFrom(key0LeadAvail, firstDest, fromKey, text, rem);
            if (rem > 0) rem = takeFrom(docLeadAvail, docBeforeOrigins, fromKey, text, rem);
            if (rem > 0 && firstDest) addOriginCount(firstDest, fromKey, text, rem);
          }
        }
      }
    };
    splitLead(prev.docBefore, true);
    if (origFirstPair && origFirstKey !== undefined) {
      const fromFirst = prev.byDest.get(origFirstKey);
      if (fromFirst) splitLead(fromFirst, false);
    }
    for (let i = 1; i < root.items.length; i += 1) {
      const pair = root.items[i]!;
      const k = origPairKey.get(pair);
      if (k === undefined) continue;
      const from = prev.byDest.get(k);
      if (from) mergeOrigins(pairCarried(pair), from);
    }
  }
  register(root, (removed, next, toDocBefore, notes) => {
    const rem = commentLinesCount(notes);
    const moved: OriginCounts = new Map();
    const takenFromHad = new Map<string, number>();
    const had = carried.get(removed);
    if (had) {
      for (const [fromKey, cMap] of had) {
        for (const [text, n] of cMap) {
          const take = Math.min(n, rem.get(text) ?? 0);
          if (take <= 0) continue;
          addOriginCount(moved, fromKey, text, take);
          rem.set(text, (rem.get(text) ?? 0) - take);
          takenFromHad.set(text, (takenFromHad.get(text) ?? 0) + take);
        }
      }
      carried.delete(removed);
    }
    const own = origPairKey.get(removed);
    if (own !== undefined && own !== "views") {
      const keyLead = isNode(removed.key) ? commentLinesCount([removed.key.commentBefore]) : new Map<string, number>();
      const isLast = removed === origLastPair;
      for (const [text, n] of rem) {
        if (n <= 0) continue;
        const ownLead = Math.max(0, (keyLead.get(text) ?? 0) - (takenFromHad.get(text) ?? 0));
        const asLead = Math.min(n, ownLead);
        if (asLead > 0) addOriginCount(moved, `${own}\0lead`, text, asLead);
        let rest = n - asLead;
        if (isLast && rest > 0) {
          const glued = lastPairEof.get(text) ?? 0;
          const asEof = Math.min(rest, glued);
          if (asEof > 0) {
            addOriginCount(moved, "\0eof", text, asEof);
            lastPairEof.set(text, glued - asEof);
            rest -= asEof;
          }
        }
        if (rest > 0) addOriginCount(moved, `${own}\0body`, text, rest);
      }
    }
    if (moved.size === 0) return;
    if (next !== null) mergeOrigins(pairCarried(next), moved);
    else if (toDocBefore) mergeOrigins(docBeforeOrigins, moved);
    else mergeOrigins(eofOrigins, moved);
  });
  return {
    finish(
      belowSections: ReadonlyMap<Pair, { next: Pair | undefined; comments: string[] }> | null,
      out: SectionDeposits,
    ): void {
      if (origFirstPair !== undefined && origFirstKey !== undefined && origFirstKey !== "views" && !root.items.includes(origFirstPair)) {
        for (const [text, n] of docLeadAvail) addOriginCount(docBeforeOrigins, `${origFirstKey}\0lead`, text, n);
      }
      if (origLastPair !== undefined && lastPairEof.size > 0) {
        const lastIdx = root.items.indexOf(origLastPair);
        if (lastIdx >= 0 && lastIdx < root.items.length - 1) {
          const dest = pairCarried(root.items[lastIdx + 1]!);
          const originKey = origLastKey === "views" ? "\0viewsSuffixEof" : "\0eof";
          for (const [text, n] of lastPairEof) addOriginCount(dest, originKey, text, n);
        }
      }
      if (belowSections) {
        for (const [pair, held] of belowSections) {
          if (root.items.includes(pair) || held.comments.length === 0) continue;
          const own = origPairKey.get(pair);
          if (own === undefined || own === "views") continue;
          const counts = commentLinesCount(held.comments);
          if (counts.size === 0) continue;
          let next = held.next;
          while (next !== undefined && !root.items.includes(next)) next = belowSections.get(next)?.next;
          const target = next !== undefined ? pairCarried(next) : root.items.length === 0 ? docBeforeOrigins : eofOrigins;
          for (const [text, n] of counts) addOriginCount(target, `${own}\0tail`, text, n);
        }
      }
      out.byDest.clear();
      out.eof.clear();
      out.docBefore.clear();
      for (const pair of root.items) {
        const key = mapKeyName(pair.key);
        const from = carried.get(pair);
        if (key !== null && from && from.size > 0) out.byDest.set(key, cloneOrigins(from));
      }
      mergeOrigins(out.eof, eofOrigins);
      mergeOrigins(out.docBefore, docBeforeOrigins);
    },
  };
}

export function lcsLen(a: readonly string[], b: readonly string[]): number {
  const dp = new Array<number>(b.length + 1).fill(0);
  for (let i = 0; i < a.length; i += 1) {
    let prev = 0;
    for (let j = 0; j < b.length; j += 1) {
      const saved = dp[j + 1]!;
      dp[j + 1] = a[i] === b[j] ? prev + 1 : Math.max(dp[j + 1]!, dp[j]!);
      prev = saved;
    }
  }
  return dp[b.length]!;
}

export function isSubsequence(sub: readonly string[], full: readonly string[]): boolean {
  let j = 0;
  for (let i = 0; i < full.length && j < sub.length; i += 1) {
    if (full[i] === sub[j]) j += 1;
  }
  return j === sub.length;
}

export function postShallowValid(
  aShallow: readonly string[],
  bShallow: readonly string[],
  postShallow: readonly (string | null)[],
  origAfter: readonly string[],
  peerAfterShallow: readonly string[],
  defaultIdx: number,
  afterMinMatch: number,
): { validPrefixAt: (s: number) => string[] | null; bestPost: { s: number; prefix: string[]; lcs: number } } {
  const missing = new Map<string, number>();
  for (const k of bShallow) missing.set(k, (missing.get(k) ?? 0) + 1);
  for (const k of aShallow) missing.set(k, Math.max(0, (missing.get(k) ?? 0) - 1));
  const validPrefixAt = (s: number): string[] | null => {
    const shallowBefore = postShallow.slice(0, s - defaultIdx).filter((k): k is string => k !== null);
    const used = new Map<string, number>();
    if (
      shallowBefore.length === 0 ||
      !shallowBefore.every((k) => { const next = (used.get(k) ?? 0) + 1; used.set(k, next); return next <= (missing.get(k) ?? 0); }) ||
      !isSubsequence(shallowBefore, bShallow) ||
      lcsLen([...aShallow, ...shallowBefore], bShallow) <= lcsLen([...aShallow, ...shallowBefore.slice(0, -1)], bShallow) ||
      lcsLen(origAfter.slice(s), peerAfterShallow) < afterMinMatch
    ) return null;
    return shallowBefore;
  };
  let bestPost = { s: defaultIdx, prefix: [] as string[], lcs: lcsLen(aShallow, bShallow) };
  for (let s = defaultIdx + 1; s <= defaultIdx + postShallow.length; s += 1) {
    const prefix = validPrefixAt(s);
    if (!prefix) continue;
    const lcs = lcsLen([...aShallow, ...prefix], bShallow);
    if (lcs > bestPost.lcs) bestPost = { s, prefix, lcs };
  }
  return { validPrefixAt, bestPost };
}

export function restoreTrailing(candidate: string, original: string): string {
  const body = candidate.replace(/\n+$/, "");
  if (body === "") return "";
  if (original.trim() === "") return `${body}\n`;
  return body + "\n".repeat(original.length - original.replace(/\n+$/, "").length);
}

export function snapshotOrigBefore(root: YAMLMap, viewsPair: Pair | undefined): Map<Node, string | null | undefined> {
  const origBefore = new Map<Node, string | null | undefined>();
  for (const pair of root.items) if (isNode(pair.key)) origBefore.set(pair.key, pair.key.commentBefore);
  if (isSeq(viewsPair?.value)) for (const item of viewsPair.value.items) if (isNode(item)) origBefore.set(item, item.commentBefore);
  return origBefore;
}

export function handoffRemovedViews(
  doc: Document,
  root: YAMLMap,
  viewsPair: Pair | undefined,
  belowViews: ReadonlyMap<unknown, { next: unknown; comments: string[] }> | null,
  belowSections: Map<Pair, { next: Pair | undefined; comments: string[] }> | null,
  savedViewsTail: string | null | undefined,
  keepNote?: (line: string) => boolean,
): void {
  const viewsRemoved: string[] = [];
  if (belowViews) {
    for (const held of belowViews.values()) {
      const joined = held.comments.flatMap((c) => c.split("\n")).filter((line) => line !== "" && (!keepNote || keepNote(line))).join("\n");
      if (joined) viewsRemoved.push(joined);
    }
  }
  if (savedViewsTail) viewsRemoved.push(savedViewsTail);
  if (viewsRemoved.length === 0) return;
  if (belowSections && viewsPair) {
    const held = belowSections.get(viewsPair);
    if (held) held.comments.unshift(...viewsRemoved);
    else belowSections.set(viewsPair, { next: undefined, comments: viewsRemoved });
  } else if (root.items.length === 0) doc.commentBefore = [doc.commentBefore, ...viewsRemoved].filter(Boolean).join("\n");
  else root.comment = [root.comment, ...viewsRemoved].filter(Boolean).join("\n");
}

export interface SectionDropZone {
  at: readonly number[];
  cap: number;
  postEof?: boolean;
}

export function createSectionRescueAudit(
  shown: string,
  baseRaw: string,
  oursRaw: string,
  theirsRaw: string,
  beforeKeys: ReadonlySet<string>,
  afterKeys: ReadonlySet<string>,
  places: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[],
  baseLists: readonly (readonly string[])[] | null,
  pieceNotes: readonly (readonly string[])[],
  toSide: { ours: readonly (number | null)[]; theirs: readonly (number | null)[] },
  suffixes: readonly [readonly string[], readonly string[], readonly string[]],
  viewsAtEof: boolean,
  deposits?: SectionDeposits,
): { plan: (comment: string, suffixAtCount: number) => { suffixFloor?: number; sectionZones: SectionDropZone[]; maxSectionDrop?: number } } {
  const noop = { plan: () => ({ sectionZones: [] as SectionDropZone[] }) };
  if (!deposits) return noop;
  const chosenSide = deposits.side;
  const chosenRaw = chosenSide === "ours" ? oursRaw : theirsRaw;
  const otherRaw = chosenSide === "ours" ? theirsRaw : oursRaw;
  const cur = parseTopSections(shown);
  const base = parseTopSections(baseRaw);
  const side = parseTopSectionsOrEmpty(chosenRaw);
  const other = parseTopSectionsOrEmpty(otherRaw);
  if (!cur || !base || !side || !other) return noop;
  const viewsIdxInCur = cur.sections.findIndex((sec) => sec.key === "views");
  if (viewsIdxInCur < 0) return noop;
  const viewsIdxInSide = side.sections.findIndex((sec) => sec.key === "views");
  const sideRemovedViews = viewsIdxInSide < 0;
  const baseByKey = new Map<string, { sec: TopSection; idx: number }>();
  base.sections.forEach((sec, idx) => baseByKey.set(sec.key, { sec, idx }));
  const sideByKey = new Map<string, { sec: TopSection; idx: number }>();
  side.sections.forEach((sec, idx) => sideByKey.set(sec.key, { sec, idx }));
  const isTailInSide = (baseIdx: number): boolean => {
    const sideMap = toSide[chosenSide];
    for (let bi = baseIdx + 1; bi < sideMap.length; bi += 1) {
      if (sideMap[bi] !== null && sideMap[bi] !== undefined) return false;
    }
    return true;
  };
  const tailRemoverIsSide = places.some(
    (place) => place.revived && place[chosenSide] === undefined && place.base !== undefined && isTailInSide(place.base),
  );
  const ownEofCounts = (parsed: ParsedTopSections): Map<string, number> => {
    if (parsed.sections.length === 0) return countInRange(parsed.comments, 0, parsed.limit);
    const last = parsed.sections.at(-1)!;
    return last.key === "views" ? new Map<string, number>() : countInRange(parsed.comments, last.bodyEnd, parsed.limit);
  };
  const viewsEofCounts = (parsed: ParsedTopSections): Map<string, number> => {
    const last = parsed.sections.at(-1);
    return last?.key === "views" ? countInRange(parsed.comments, last.bodyEnd, parsed.limit) : new Map<string, number>();
  };
  const [baseOwnEof, sideOwnEof, otherOwnEof] = [ownEofCounts(base), ownEofCounts(side), ownEofCounts(other)];
  const [baseViewsEof, sideViewsEof, otherViewsEof] = [viewsEofCounts(base), viewsEofCounts(side), viewsEofCounts(other)];
  const [baseSuffix, chosenSuffix, otherSuffix] = [
    suffixes[0],
    chosenSide === "ours" ? suffixes[1] : suffixes[2],
    chosenSide === "ours" ? suffixes[2] : suffixes[1],
  ];
  const baseViewsSec = base.sections.find((sec) => sec.key === "views");
  const sideViewsSec = side.sections.find((sec) => sec.key === "views");
  const otherViewsSec = other.sections.find((sec) => sec.key === "views");
  const baseViewsLead = baseViewsSec ? countInRange(base.comments, baseViewsSec.start, baseViewsSec.keyStart) : new Map<string, number>();
  const sideViewsLead = sideViewsSec ? countInRange(side.comments, sideViewsSec.start, sideViewsSec.keyStart) : new Map<string, number>();
  const otherViewsLead = otherViewsSec ? countInRange(other.comments, otherViewsSec.start, otherViewsSec.keyStart) : new Map<string, number>();
  const sideLeadMap = new Map<string, Map<string, number>>();
  const baseLeadMap = new Map<string, Map<string, number>>();
  for (const sec of side.sections) {
    if (sec.key !== "views") sideLeadMap.set(sec.key, countInRange(side.comments, sec.start, sec.keyStart));
  }
  for (const sec of base.sections) {
    if (sec.key !== "views") baseLeadMap.set(sec.key, countInRange(base.comments, sec.start, sec.keyStart));
  }
  const rescueLeadKeys = new Set<string>();
  for (let i = 0; i < side.sections.length; i += 1) {
    const sec = side.sections[i]!;
    if (sec.key === "views") continue;
    if (!sideRemovedViews && (i <= viewsIdxInSide || !tailRemoverIsSide)) continue;
    const startFrom = sideRemovedViews ? 0 : viewsIdxInSide + 1;
    const prefix = side.sections.slice(startFrom, i);
    let lastBefore = startFrom - 1;
    for (let k = i - 1; k >= startFrom; k -= 1) {
      if (beforeKeys.has(side.sections[k]!.key)) { lastBefore = k; break; }
    }
    const sinceLastBefore = side.sections.slice(lastBefore + 1, i);
    let eligible = false;
    if (afterKeys.has(sec.key)) {
      const curBaseIdx = baseByKey.get(sec.key)?.idx ?? -1;
      eligible = !sinceLastBefore.some((s) => afterKeys.has(s.key) && (baseByKey.get(s.key)?.idx ?? Infinity) < curBaseIdx);
    } else if (beforeKeys.has(sec.key)) {
      eligible = prefix.some((s) => afterKeys.has(s.key));
    } else {
      eligible = !side.sections.slice(i + 1).some((s) => beforeKeys.has(s.key)) && !sinceLastBefore.some((s) => afterKeys.has(s.key));
    }
    if (eligible) rescueLeadKeys.add(sec.key);
  }
  const matchPostViewsAdded = !sideRemovedViews && tailRemoverIsSide
    ? createPostViewsLeadMatcher({
      baseSections: base.sections,
      sideSections: side.sections,
      viewsIdxInSide,
      beforeKeys,
      afterKeys,
      rescueLeadKeys,
      baseByKey,
      sideByKey,
      baseViewsLead,
      sideViewsLead,
      baseLeadMap,
      sideLeadMap,
    })
    : () => new Map<string, number>();
  const sideHasAfterKey = side.sections.some((sec) => afterKeys.has(sec.key));
  const sideTotalCounts = countInRange(side.comments, 0, side.limit);
  const baseNonViewsCounts = new Map<string, number>();
  for (const comment of base.comments) {
    if (baseViewsSec && comment.offset >= baseViewsSec.start && comment.offset < baseViewsSec.end) continue;
    baseNonViewsCounts.set(comment.text, (baseNonViewsCounts.get(comment.text) ?? 0) + 1);
  }
  const sideNonViewsCounts = new Map<string, number>();
  for (const comment of side.comments) {
    if (sideViewsSec && comment.offset >= sideViewsSec.start && comment.offset < sideViewsSec.end) continue;
    sideNonViewsCounts.set(comment.text, (sideNonViewsCounts.get(comment.text) ?? 0) + 1);
  }
  const baseViewsLast = base.sections.at(-1)?.key === "views";
  const standaloneLinesIn = (from: number, to: number): Map<string, number[]> => {
    const map = new Map<string, number[]>();
    for (const comment of cur.comments) {
      if (comment.offset < from || comment.offset >= to) continue;
      const ls = shown.lastIndexOf("\n", comment.offset - 1) + 1;
      if (shown.slice(ls, comment.offset).trim() !== "") continue;
      const lineIdx = shown.slice(0, comment.offset).split("\n").length - 1;
      const list = map.get(comment.text);
      if (list) list.push(lineIdx);
      else map.set(comment.text, [lineIdx]);
    }
    return map;
  };
  const activeSectionRescue = sideRemovedViews || tailRemoverIsSide;
  const sideViewsLast = !sideRemovedViews && viewsIdxInSide === side.sections.length - 1;
  const curSectionLines = cur.sections.map((sec) => standaloneLinesIn(sec.start, sec.keyStart));
  const curPostEofLines = !viewsAtEof && activeSectionRescue
    ? standaloneLinesIn(cur.sections.at(-1)!.bodyEnd, cur.limit)
    : new Map<string, number[]>();
  const times = (list: readonly string[], c: string): number => list.filter((one) => one === c).length;
  const depositedEof = (c: string): number => {
    let total = (deposits.eof.get("\0eof")?.get(c) ?? 0) + (deposits.docBefore.get("\0eof")?.get(c) ?? 0);
    for (const origins of deposits.byDest.values()) total += origins.get("\0eof")?.get(c) ?? 0;
    return total;
  };
  return {
    plan(comment: string, suffixAtCount: number) {
      const maxSectionRescued = places.reduce((sum, place, j) => {
        if (!place.revived || place[chosenSide] !== undefined || place.base === undefined) return sum;
        if (!sideRemovedViews && !isTailInSide(place.base)) return sum;
        const broughtCnt = times(pieceNotes[j]!, comment);
        if (broughtCnt <= 0) return sum;
        const baseCnt = baseLists
          ? times(baseLists[place.base] ?? [], comment) + (place.base === baseLists.length - 1 ? times(baseSuffix, comment) : 0)
          : broughtCnt;
        return sum + Math.min(baseCnt, broughtCnt);
      }, 0);
      const keptBaseTailEof = Math.min(
        times(baseSuffix, comment) + (baseOwnEof.get(comment) ?? 0),
        times(otherSuffix, comment) + (otherOwnEof.get(comment) ?? 0),
      );
      const baseViewsOwn = Math.max(0, times(baseSuffix, comment) - (baseViewsEof.get(comment) ?? 0));
      const otherViewsOwn = Math.max(0, times(otherSuffix, comment) - (otherViewsEof.get(comment) ?? 0));
      const keptBaseViewsOwn = Math.min(baseViewsOwn, otherViewsOwn);
      const baseDocEof = (baseOwnEof.get(comment) ?? 0) + (baseViewsEof.get(comment) ?? 0);
      const otherDocEof = (otherOwnEof.get(comment) ?? 0) + (otherViewsEof.get(comment) ?? 0);
      const keptBaseDocEof = Math.min(baseDocEof, otherDocEof);
      const postViewsAdded = matchPostViewsAdded(comment);
      const viewsSuffixCaps = (() => {
        if (sideRemovedViews || !tailRemoverIsSide) return { own: 0, eof: 0 };
        const sideEof = sideViewsLast ? (sideViewsEof.get(comment) ?? 0) : 0;
        const sideViewsOwn = Math.max(0, times(chosenSuffix, comment) - sideEof);
        let addedLead = 0;
        for (const n of postViewsAdded.values()) addedLead += n;
        const rawReindented = Math.max(0, keptBaseDocEof - sideEof - (sideOwnEof.get(comment) ?? 0) - addedLead);
        const nonViewsLost = Math.max(0, (baseNonViewsCounts.get(comment) ?? 0) - (sideNonViewsCounts.get(comment) ?? 0));
        const reindentedDocEof = baseViewsLast ? rawReindented : Math.min(rawReindented, nonViewsLost);
        const deindentedViewsOwn = Math.max(0, keptBaseViewsOwn - sideViewsOwn);
        return {
          own: Math.max(0, sideViewsOwn - keptBaseViewsOwn - reindentedDocEof),
          eof: sideViewsLast ? Math.max(0, sideEof - keptBaseDocEof - deindentedViewsOwn) : 0,
        };
      })();
      const slotRescuedCap = (originKey: string): number => {
        if (originKey === "\0eof") {
          if (!sideRemovedViews || sideHasAfterKey) return 0;
          return Math.max(0, (sideOwnEof.get(comment) ?? 0) - keptBaseTailEof);
        }
        if (originKey === "\0viewsSuffixOwn") return viewsSuffixCaps.own;
        if (originKey === "\0viewsSuffixEof") return viewsSuffixCaps.eof;
        if (originKey.endsWith("\0lead")) {
          const key = originKey.slice(0, -5);
          if (!rescueLeadKeys.has(key)) return 0;
          if (!sideRemovedViews) return postViewsAdded.get(key) ?? 0;
          return Math.max(0, (sideLeadMap.get(key)?.get(comment) ?? 0) - (baseLeadMap.get(key)?.get(comment) ?? 0));
        }
        return 0;
      };
      let totalSiteRescued = slotRescuedCap("\0eof") + slotRescuedCap("\0viewsSuffixOwn") + slotRescuedCap("\0viewsSuffixEof");
      for (const key of rescueLeadKeys) totalSiteRescued += slotRescuedCap(`${key}\0lead`);
      let nonRescueAdded = 0;
      if (sideRemovedViews) {
        let rescueSideTotal = sideHasAfterKey ? 0 : (sideOwnEof.get(comment) ?? 0);
        let rescueBaseTotal = sideHasAfterKey ? 0 : (baseOwnEof.get(comment) ?? 0);
        for (const key of rescueLeadKeys) {
          rescueSideTotal += sideLeadMap.get(key)?.get(comment) ?? 0;
          rescueBaseTotal += baseLeadMap.get(key)?.get(comment) ?? 0;
        }
        const sideNonRescue = (sideTotalCounts.get(comment) ?? 0) - rescueSideTotal;
        const baseNonRescue = (baseNonViewsCounts.get(comment) ?? 0) - rescueBaseTotal;
        nonRescueAdded = Math.max(0, sideNonRescue - baseNonRescue);
      }
      const keptBaseViewsLead = Math.min(baseViewsLead.get(comment) ?? 0, otherViewsLead.get(comment) ?? 0);
      const viewsLeadInRescue = Math.max(0, keptBaseViewsLead - nonRescueAdded);
      const globalRescuedBudget = Math.min(
        maxSectionRescued,
        sideRemovedViews ? Math.max(0, totalSiteRescued - viewsLeadInRescue) : totalSiteRescued,
      );
      const remCap = new Map<string, number>();
      const getRemCap = (originKey: string): number => {
        const hit = remCap.get(originKey);
        if (hit !== undefined) return hit;
        const init = slotRescuedCap(originKey);
        remCap.set(originKey, init);
        return init;
      };
      const addOrigins = (dst: Map<string, number>, src: OriginCounts | undefined): void => {
        if (!src) return;
        for (const [originKey, cMap] of src) {
          const n = cMap.get(comment) ?? 0;
          if (n > 0) dst.set(originKey, (dst.get(originKey) ?? 0) + n);
        }
      };
      const addOne = (dst: Map<string, number>, originKey: string, n: number): void => {
        if (n > 0) dst.set(originKey, (dst.get(originKey) ?? 0) + n);
      };
      const evalZone = (origins: Map<string, number>) => {
        let accounted = 0;
        let rescued = 0;
        for (const [originKey, n] of origins) {
          accounted += n;
          rescued += Math.min(n, getRemCap(originKey));
        }
        return { accounted, rescued };
      };
      const consumeRemCap = (origins: Map<string, number>, used: number): void => {
        let left = used;
        for (const [originKey, n] of origins) {
          if (left <= 0) break;
          const avail = getRemCap(originKey);
          const take = Math.min(left, n, avail);
          if (take > 0) { remCap.set(originKey, avail - take); left -= take; }
        }
      };
      const stillOnDocEof = Math.max(0, (sideOwnEof.get(comment) ?? 0) - depositedEof(comment));
      const chosenSuffixTotal = times(chosenSuffix, comment);
      const viewsEofCount = sideViewsEof.get(comment) ?? 0;
      const sectionZones: SectionDropZone[] = [];
      if (activeSectionRescue && !viewsAtEof) {
        const postEofLines = curPostEofLines.get(comment) ?? [];
        if (postEofLines.length > 0) {
          const origins = new Map<string, number>();
          addOrigins(origins, deposits.eof);
          if (side.sections.length > 0) addOne(origins, "\0eof", stillOnDocEof);
          if (sideViewsLast) addOne(origins, "\0viewsSuffixEof", viewsEofCount);
          const zoneEval = evalZone(origins);
          const cap = Math.min(postEofLines.length, zoneEval.rescued);
          if (cap > 0) {
            consumeRemCap(origins, cap);
            sectionZones.push({ at: postEofLines, cap, postEof: true });
          }
        }
      }
      const suffixOrigins = new Map<string, number>();
      if (viewsAtEof) {
        addOrigins(suffixOrigins, deposits.eof);
        if (sideRemovedViews) {
          if (side.sections.length > 0) addOne(suffixOrigins, "\0eof", stillOnDocEof);
        } else {
          addOne(suffixOrigins, "\0viewsSuffixOwn", Math.max(0, chosenSuffixTotal - viewsEofCount));
          if (sideViewsLast) addOne(suffixOrigins, "\0viewsSuffixEof", viewsEofCount);
          if (viewsIdxInSide < side.sections.length - 1) addOne(suffixOrigins, "\0eof", stillOnDocEof);
        }
      } else if (!sideRemovedViews) {
        addOne(suffixOrigins, "\0viewsSuffixOwn", sideViewsLast ? Math.max(0, chosenSuffixTotal - viewsEofCount) : chosenSuffixTotal);
      }
      const suffixEval = evalZone(suffixOrigins);
      const effectiveSuffixRescued = Math.min(suffixEval.rescued, globalRescuedBudget);
      const unaccountedSuffix = Math.max(0, suffixAtCount - suffixEval.accounted);
      const suffixFloor = Math.min(suffixAtCount, unaccountedSuffix + Math.max(0, suffixEval.accounted - effectiveSuffixRescued));
      const suffixDropCap = Math.max(0, suffixAtCount - suffixFloor);
      if (suffixDropCap > 0) consumeRemCap(suffixOrigins, suffixDropCap);
      if (activeSectionRescue) {
        const order: number[] = [viewsIdxInCur];
        for (let i = 0; i < cur.sections.length; i += 1) if (i !== viewsIdxInCur) order.push(i);
        for (const i of order) {
          const destLines = curSectionLines[i]!.get(comment) ?? [];
          if (destLines.length === 0) continue;
          const sec = cur.sections[i]!;
          const origins = new Map<string, number>();
          addOrigins(origins, deposits.byDest.get(sec.key));
          if (i === 0) {
            addOrigins(origins, deposits.docBefore);
            if (side.sections.length === 0) addOne(origins, "\0eof", stillOnDocEof);
          }
          if (sec.key !== "views" && sideByKey.has(sec.key)) {
            addOne(origins, `${sec.key}\0lead`, sideLeadMap.get(sec.key)?.get(comment) ?? 0);
          }
          const zoneEval = evalZone(origins);
          const cap = Math.min(destLines.length, zoneEval.rescued);
          if (cap > 0) {
            consumeRemCap(origins, cap);
            sectionZones.push({ at: destLines, cap });
          }
        }
      }
      return { suffixFloor, sectionZones, maxSectionDrop: globalRescuedBudget };
    },
  };
}
