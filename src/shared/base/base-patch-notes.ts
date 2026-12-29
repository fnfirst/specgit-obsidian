import { isCollection, isMap, isNode, isPair, isScalar, isSeq, parseDocument, type Document, type Node, type Pair, type YAMLMap, type YAMLSeq } from "yaml";
import { baseView } from "./base";
import { choosePeerSplit, expandWrittenNotes, isSubsequence, viewBoundariesOf, type ViewBoundary } from "./base-end-comments";
import { collectCommentLines, mapKeyName, nonEmptyLines, pairSepTokens, seqItemTokens, splitComment, tokenComments, yamlComments, type FallbackTokens, type YamlCommentToken } from "./base-patch-filters";
import { analyzePiece, commentOffsetsOf, newNotes, strictSeqTailEnd, topStarts, walkCommentsUp, type PieceLayout } from "./base-section-notes";
export { strictSeqTailEnd, topStarts, walkCommentsUp } from "./base-section-notes";

const notesIn = (text: string): string[] => yamlComments(text).map((comment) => comment.text);
const linesOf = (piece: string): string[] => piece.replace(/\n$/, "").split("\n");

export function collectNotes(node: unknown, out: string[]): void {
  const push = (comment: string | null | undefined) => {
    if (typeof comment === "string" && comment.length > 0) out.push(comment);
  };
  if (!node || typeof node !== "object") return;
  if (isNode(node)) push(node.commentBefore);
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      collectNotes(pair.key, out);
      collectNotes(pair.value, out);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) collectNotes(item, out);
  }
  if (isNode(node)) push(node.comment);
}

export function extractYamlComments(raw: string): string {
  if (!raw.includes("#")) return "[]";
  const doc = parseDocument(baseView(raw));
  const out: string[] = [];
  if (doc.commentBefore) out.push(doc.commentBefore);
  collectNotes(doc.contents, out);
  if (doc.comment) out.push(doc.comment);
  return JSON.stringify(out);
}

export const commentLines = (raw: string): string => (JSON.parse(extractYamlComments(raw)) as string[]).sort().join("\n");

function itemDashOffset(seq: YAMLSeq, index: number): number | undefined {
  return seqItemTokens(seq, index)?.tokens.find((token) => token.type === "seq-item-ind")?.offset;
}

function viewsSectionEnd(shown: string, items: readonly Pair[], viewsIdx: number, commentOffsets: ReadonlySet<number>): number {
  const trimmedEnd = shown.replace(/\n+$/, "").length;
  if (viewsIdx + 1 < items.length) {
    const nextKey = items[viewsIdx + 1]!.key;
    const keyStart = isScalar(nextKey) ? nextKey.range?.[0] : undefined;
    if (keyStart !== undefined && shown.lastIndexOf("\n", keyStart - 1) + 1 === keyStart) {
      let pos = keyStart;
      while (pos > 0) {
        const above = pos <= 1 ? 0 : shown.lastIndexOf("\n", pos - 2) + 1;
        const line = shown.slice(above, pos - 1);
        const trimmed = line.trimStart();
        if (trimmed !== "" && (!trimmed.startsWith("#") || line.length - trimmed.length > 0 || !commentOffsets.has(above))) break;
        pos = above;
      }
      return pos;
    }
  }
  return trimmedEnd === 0 ? shown.length : Math.min(shown.length, trimmedEnd + 1);
}

interface ParsedBlockViews {
  shown: string;
  comments: YamlCommentToken[];
  starts: number[];
  dashLines: number[];
  indents: number[];
  ceil: number;
  strictEnd: number;
}

function parseBlockViews(raw: string): ParsedBlockViews | null {
  const shown = baseView(raw);
  let doc: Document.Parsed;
  try {
    doc = parseDocument(shown, { keepSourceTokens: true });
  } catch {
    return null;
  }
  if (doc.errors.length > 0 || !isMap(doc.contents) || doc.contents.flow) return null;
  const viewsIdx = doc.contents.items.findIndex((p) => isPair(p) && mapKeyName(p.key) === "views" && isSeq(p.value));
  if (viewsIdx < 0) return null;
  const seq = doc.contents.items[viewsIdx]!.value as YAMLSeq;
  if (seq.flow || seq.items.length === 0) return null;
  const keyStart = isScalar(doc.contents.items[viewsIdx]!.key) ? doc.contents.items[viewsIdx]!.key.range?.[0] : undefined;
  const floor = keyStart ?? 0;
  const comments = yamlComments(shown);
  const offsets = new Set(comments.map((comment) => comment.offset));
  const ceil = viewsSectionEnd(shown, doc.contents.items, viewsIdx, offsets);
  const starts: number[] = [];
  const dashLines: number[] = [];
  const indents: number[] = [];
  let prev = floor;
  for (let i = 0; i < seq.items.length; i += 1) {
    const dashOffset = itemDashOffset(seq, i);
    if (dashOffset === undefined) return null;
    const dashLine = shown.lastIndexOf("\n", dashOffset - 1) + 1;
    const indent = dashOffset - dashLine;
    let start = dashLine;
    const maxInd = starts.length === 0 ? Infinity : indent;
    while (start > prev) {
      const above = start <= 1 ? 0 : shown.lastIndexOf("\n", start - 2) + 1;
      if (above < prev) break;
      const line = shown.slice(above, start - 1);
      const trimmed = line.trimStart();
      if (trimmed !== "" && (!trimmed.startsWith("#") || line.length - trimmed.length > maxInd || !offsets.has(above + (line.length - trimmed.length)))) break;
      start = above;
    }
    starts.push(start);
    dashLines.push(dashLine);
    indents.push(indent);
    prev = dashLine;
  }
  const strictEnd = strictSeqTailEnd(shown, prev, ceil, indents.at(-1)!);
  return { shown, comments, starts, dashLines, indents, ceil, strictEnd };
}

interface ViewPieces {
  shown: string;
  starts: number[];
  end: number;
  ceil: number;
  pieces: string[];
}

export function seqBounds(text: string, seq: YAMLSeq, floor: number, ceil: number, allowAfterBlank = false, peer?: ViewsAppendPeer | null): { starts: number[]; end: number } | null {
  if (seq.flow || seq.items.length === 0) return null;
  const offsets = commentOffsetsOf(text);
  const starts: number[] = [];
  let [lastRange, lastIndent] = [floor, 0];
  for (let i = 0; i < seq.items.length; i += 1) {
    const item = seq.items[i];
    const rangeStart = isNode(item) ? item.range?.[0] : undefined;
    const dashOffset = itemDashOffset(seq, i);
    let lineStart: number;
    let indent: number;
    let itemFloor: number;
    if (rangeStart !== undefined && /^[ \t]*-[ \t]*$/.test(text.slice(text.lastIndexOf("\n", rangeStart - 1) + 1, rangeStart))) {
      lineStart = text.lastIndexOf("\n", rangeStart - 1) + 1;
      indent = text.slice(lineStart, rangeStart).indexOf("-");
      itemFloor = rangeStart;
    } else if (dashOffset !== undefined) {
      lineStart = text.lastIndexOf("\n", dashOffset - 1) + 1;
      indent = dashOffset - lineStart;
      itemFloor = rangeStart ?? dashOffset;
    } else return null;
    const start = walkCommentsUp(text, lineStart, floor, starts.length === 0 ? Infinity : indent, allowAfterBlank && starts.length > 0, offsets);
    if (start < floor || start > ceil) return null;
    starts.push(start);
    [lastRange, lastIndent] = [itemFloor, indent];
  }
  const end = peer !== undefined ? seqSuffixStart(text, lastRange, ceil, lastIndent, peer ?? undefined) : strictSeqTailEnd(text, lastRange, ceil, lastIndent);
  return { starts, end };
}

function blockViewsPieces(raw: string, useSuffix = false): ViewPieces | null {
  const parsed = parseBlockViews(raw);
  if (!parsed) return null;
  const end = useSuffix
    ? seqSuffixStart(parsed.shown, parsed.dashLines.at(-1)!, parsed.ceil, parsed.indents.at(-1)!)
    : parsed.strictEnd;
  const pieces = parsed.starts.map((from, i) => parsed.shown.slice(from, parsed.starts[i + 1] ?? end));
  return { shown: parsed.shown, starts: parsed.starts, end, ceil: parsed.ceil, pieces };
}

export function viewPieces(raw: string, useSuffix = false): ViewPieces | null {
  const shown = baseView(raw);
  const doc = parseDocument(shown, { keepSourceTokens: true });
  const tops = topStarts(shown, doc);
  const top = tops && isMap(doc.contents) ? doc.contents.items.findIndex((pair) => mapKeyName(pair.key) === "views") : -1;
  const seq = top >= 0 ? (doc.contents as YAMLMap).items[top]?.value : undefined;
  const ceil = tops && top >= 0 ? (tops[top + 1] ?? shown.length) : shown.length;
  const bounds = tops && isSeq(seq) ? seqBounds(shown, seq, tops[top]!, ceil, false, useSuffix ? null : undefined) : null;
  if (bounds && bounds.starts.length > 0) {
    return { shown, starts: bounds.starts, end: bounds.end, ceil, pieces: bounds.starts.map((from, i) => shown.slice(from, bounds.starts[i + 1] ?? bounds.end)) };
  }
  return blockViewsPieces(raw, useSuffix);
}

export function viewCommentLists(raw: string): string[][] | null {
  const side = viewPieces(raw);
  return side ? commentsInRanges(side.shown, side.starts, side.end) : null;
}

export function viewBoundaryLists(raw: string): ViewBoundary[] | null {
  const side = viewPieces(raw);
  return side ? viewBoundariesOf(side) : null;
}

function eofIndentZeroNotes(shown: string): string[] {
  const trimmed = shown.replace(/\n+$/, "").length;
  const end = trimmed === 0 ? shown.length : Math.min(shown.length, trimmed + 1);
  const start = strictSeqTailEnd(shown, 0, end, 0);
  return yamlComments(shown)
    .filter((c) => c.offset >= start && c.offset < end)
    .map((c) => c.text);
}

export function viewSuffixNotes(raw: string, includeEof = false, afterKeys?: ReadonlySet<string>): string[] {
  const side = viewPieces(raw, true);
  if (side) {
    return yamlComments(side.shown)
      .filter((c) => c.offset >= side.end && c.offset < side.ceil)
      .map((c) => c.text);
  }
  const shown = baseView(raw);
  const doc = parseDocument(shown, { keepSourceTokens: true });
  const tops = topStarts(shown, doc);
  const top = tops && isMap(doc.contents) ? doc.contents.items.findIndex((pair) => mapKeyName(pair.key) === "views") : -1;
  if (!tops || top < 0) {
    if (!includeEof) return [];
    if (afterKeys && afterKeys.size > 0 && isMap(doc.contents)) {
      const hasAfter = doc.contents.items.some((pair) => {
        const key = mapKeyName(pair.key);
        return key !== null && afterKeys.has(key);
      });
      if (hasAfter) return [];
    }
    return eofIndentZeroNotes(shown);
  }
  const pair = (doc.contents as YAMLMap).items[top]!;
  const ceil = tops[top + 1] ?? shown.length;
  const anchor = isCollection(pair.value) && pair.value.range ? pair.value.range[1] : isNode(pair.key) && pair.key.range ? pair.key.range[1] : tops[top]!;
  const nl = shown.indexOf("\n", anchor);
  const start = nl < 0 ? ceil : nl + 1;
  return yamlComments(shown)
    .filter((c) => c.offset >= start && c.offset < ceil)
    .map((c) => c.text);
}

export function viewNotes(raw: string): string[] {
  if (!raw.includes("#")) return [];
  const lists = viewCommentLists(raw);
  if (lists) return lists.map((list) => list.sort().join("\n"));
  const seq = parseDocument(baseView(raw)).get("views", true);
  if (!isSeq(seq)) return [];
  return seq.items.map((item) => {
    const out: string[] = [];
    collectCommentLines(item, out);
    return out.map((line) => `#${line}`.trimEnd()).sort().join("\n");
  });
}

export function appendSplitOnly(baseRaw: string, sideRaw: string, sideIdx: number): boolean {
  const base = parseBlockViews(baseRaw);
  const side = parseBlockViews(sideRaw);
  if (!base || !side || sideIdx < 0 || sideIdx + 1 >= side.starts.length) return false;
  const last = base.starts.length - 1;
  const baseOwnedEnd = seqSuffixStart(base.shown, base.dashLines[last]!, base.ceil, base.indents[last]!);
  if (baseOwnedEnd >= base.strictEnd) return false;
  const baseOwned = base.comments.filter((c) => c.offset >= base.starts[last]! && c.offset < baseOwnedEnd).map((c) => c.text).sort();
  const baseSuffix = base.comments.filter((c) => c.offset >= baseOwnedEnd && c.offset < base.ceil).map((c) => c.text);
  if (baseSuffix.length === 0) return false;
  const nextStart = side.starts[sideIdx + 1]!;
  const sideOwnedEnd = seqSuffixStart(side.shown, side.dashLines[sideIdx]!, nextStart, side.indents[sideIdx]!);
  const sideOwned = side.comments.filter((c) => c.offset >= side.starts[sideIdx]! && c.offset < sideOwnedEnd).map((c) => c.text).sort();
  if (!sameList(baseOwned, sideOwned)) return false;
  const sidePreAppend = side.comments.filter((c) => c.offset >= sideOwnedEnd && c.offset < nextStart).map((c) => c.text);
  if (sidePreAppend.length > baseSuffix.length || sidePreAppend.some((c, i) => c !== baseSuffix[i])) return false;
  const sideAfterAppend = side.comments.filter((c) => c.offset >= nextStart && c.offset < side.ceil).map((c) => c.text);
  return isSubsequence(baseSuffix.slice(sidePreAppend.length), sideAfterAppend);
}

function baseTailSplit(baseRaw: string): { deep: string[]; shallow: string[] } | null {
  const parsed = parseBlockViews(baseRaw);
  if (!parsed) return null;
  const lastDashLine = parsed.dashLines.at(-1)!;
  const lastIndent = parsed.indents.at(-1)!;
  const defaultEnd = seqSuffixStart(parsed.shown, lastDashLine, parsed.ceil, lastIndent);
  const tail = standaloneTrailing(parsed.shown, parsed.comments, lastDashLine, parsed.ceil);
  return {
    deep: tail.filter((c) => c.offset < defaultEnd).map((c) => c.text),
    shallow: tail.filter((c) => c.offset >= defaultEnd).map((c) => c.text),
  };
}

export function commentsInRanges(text: string, starts: readonly number[], end: number): string[][] {
  const found = yamlComments(text);
  return starts.map((from, index) => {
    const to = starts[index + 1] ?? end;
    return found.filter((comment) => comment.offset >= from && comment.offset < to).map((comment) => comment.text);
  });
}

function countNotes(notes: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const note of notes) counts.set(note, (counts.get(note) ?? 0) + 1);
  return counts;
}

function lostInScope(
  [had, mine, other, now]: readonly [Map<string, number>, Map<string, number>, Map<string, number>, Map<string, number>],
  [oursBare, theirsBare]: readonly [boolean, boolean],
): boolean {
  for (const note of new Set([...had.keys(), ...mine.keys(), ...other.keys()])) {
    const [b, o, t, s] = [had.get(note) ?? 0, mine.get(note) ?? 0, other.get(note) ?? 0, now.get(note) ?? 0];
    const need = oursBare
      ? Math.max(0, Math.min(b, o) + t - b)
      : theirsBare
        ? Math.max(0, o + Math.min(b, t) - b)
        : o > b && t > b
          ? Math.max(o, t)
          : Math.max(0, o + t - b);
    if (s < need) return true;
  }
  return false;
}

function stripTrailingComments(
  shown: string,
  found: readonly YamlCommentToken[],
  start: number,
  to: number,
): { comments: YamlCommentToken[]; end: number } {
  const comments = found.filter((comment) => comment.offset >= start && comment.offset < to);
  let end = to;
  while (comments.length > 0) {
    const last = comments.at(-1)!;
    if (shown.slice(last.end, end).trim() !== "") break;
    const lineStart = shown.lastIndexOf("\n", last.offset - 1) + 1;
    if (lineStart < start || shown.slice(lineStart, last.offset).trim() !== "") break;
    comments.pop();
    end = lineStart;
  }
  return { comments, end };
}

export interface ViewsAppendPeer {
  raw: string;
  appendIdx: number;
  baseRaw?: string;
  requireMatch?: boolean;
  revived?: boolean;
}

export function appendPeer(
  raw: string,
  from: readonly (number | null)[],
  origViewCount: number,
  places?: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[],
  side?: "ours" | "theirs",
  other?: "ours" | "theirs",
  baseRaw?: string,
): ViewsAppendPeer | undefined {
  if (origViewCount <= 0) return undefined;
  const posOfLast = from.indexOf(origViewCount - 1);
  if (posOfLast < 0 || posOfLast + 1 >= from.length || from[posOfLast + 1] !== null) return undefined;
  if (side && other) {
    if (!places) return undefined;
    const nextPlace = places[posOfLast + 1];
    if (!nextPlace) return undefined;
    const appendIdx = nextPlace[other];
    if (appendIdx === undefined || appendIdx < 1) return undefined;
    if (nextPlace.revived) {
      if (places[posOfLast]?.[other] !== appendIdx - 1) return undefined;
      if (places.some((p) => { const pi = p[other]; return pi !== undefined && pi >= appendIdx && !p.revived; })) return undefined;
      return { raw, appendIdx, baseRaw, requireMatch: true, revived: true };
    }
    let anchor = posOfLast;
    while (anchor > 0 && places[anchor]?.base === undefined && places[anchor]?.[other] === undefined) anchor -= 1;
    if (places[anchor]?.[other] !== appendIdx - 1) return undefined;
    if (places.some((p) => { const pi = p[other]; return pi !== undefined && pi >= appendIdx && (p[side] !== undefined || p.revived); })) return undefined;
    return { raw, appendIdx, baseRaw, requireMatch: anchor !== posOfLast };
  }
  if (!from.slice(posOfLast + 1).every((idx) => idx === null)) return undefined;
  return { raw, appendIdx: posOfLast + 1, baseRaw };
}

function standaloneTrailing(text: string, comments: readonly YamlCommentToken[], from: number, to: number): YamlCommentToken[] {
  const out: YamlCommentToken[] = [];
  let end = to;
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const c = comments[i]!;
    if (c.offset >= to) continue;
    if (c.offset < from) break;
    if (text.slice(c.end, end).trim() !== "") break;
    const ls = text.lastIndexOf("\n", c.offset - 1) + 1;
    if (ls < from || text.slice(ls, c.offset).trim() !== "") break;
    out.push(c);
    end = ls;
  }
  return out.reverse();
}

function peerViewsSplit(peerRaw: string, appendIdx: number): { before: YamlCommentToken[]; after: YamlCommentToken[]; prevIndent: number; lastIndent: number } | null {
  const shown = baseView(peerRaw);
  let doc: Document.Parsed;
  try {
    doc = parseDocument(shown, { keepSourceTokens: true });
  } catch {
    return null;
  }
  if (doc.errors.length > 0 || !isMap(doc.contents) || doc.contents.flow) return null;
  const viewsIdx = doc.contents.items.findIndex((p) => isPair(p) && mapKeyName(p.key) === "views" && isSeq(p.value));
  if (viewsIdx < 0) return null;
  const seq = doc.contents.items[viewsIdx]!.value as YAMLSeq;
  if (seq.flow || appendIdx < 1 || appendIdx >= seq.items.length) return null;
  const prevDash = itemDashOffset(seq, appendIdx - 1);
  const appDash = itemDashOffset(seq, appendIdx);
  const lastDash = itemDashOffset(seq, seq.items.length - 1);
  if (prevDash === undefined || appDash === undefined || lastDash === undefined) return null;
  const comments = yamlComments(shown);
  const sectionEnd = viewsSectionEnd(shown, doc.contents.items, viewsIdx, new Set(comments.map((comment) => comment.offset)));
  const appLineStart = shown.lastIndexOf("\n", appDash - 1) + 1;
  const prevIndent = prevDash - (shown.lastIndexOf("\n", prevDash - 1) + 1);
  const lastIndent = lastDash - (shown.lastIndexOf("\n", lastDash - 1) + 1);
  return {
    before: standaloneTrailing(shown, comments, prevDash, appLineStart),
    after: standaloneTrailing(shown, comments, lastDash, sectionEnd),
    prevIndent,
    lastIndent,
  };
}

function seqSuffixStart(text: string, floor: number, ceil: number, maxIndent: number, peer?: ViewsAppendPeer): number {
  if (ceil <= floor) return ceil;
  const hasNl = text[ceil - 1] === "\n";
  const end = hasNl ? ceil : ceil + 1;
  const src = hasNl ? text : `${text.slice(0, ceil)}\n`;
  const allComments = yamlComments(src);
  const offsets = new Set(allComments.map((c) => c.offset));
  let top = end;
  while (top > floor) {
    const above = top <= 1 ? 0 : src.lastIndexOf("\n", top - 2) + 1;
    if (above < floor) break;
    const line = src.slice(above, top - 1);
    const trimmed = line.trimStart();
    if (trimmed !== "" && (!trimmed.startsWith("#") || !offsets.has(above + (line.length - trimmed.length)))) break;
    top = above;
  }
  let blankStart = -1;
  let pos = top;
  let defaultEnd = ceil;
  while (pos < end) {
    const nl = src.indexOf("\n", pos);
    const next = nl < 0 ? end : nl + 1;
    const line = src.slice(pos, nl < 0 ? end : nl);
    const trimmed = line.trimStart();
    if (trimmed === "") {
      if (blankStart < 0) blankStart = pos;
    } else if (line.length - trimmed.length <= maxIndent) {
      defaultEnd = Math.min(ceil, blankStart >= 0 ? blankStart : pos);
      break;
    } else {
      blankStart = -1;
    }
    pos = next;
  }
  if (pos >= end && blankStart >= 0) defaultEnd = Math.min(ceil, blankStart);
  if (!peer) return defaultEnd;
  const origTail = standaloneTrailing(src, allComments, floor, end);
  if (origTail.length === 0) return defaultEnd;
  const rawDefaultIdx = origTail.findIndex((c) => c.offset >= defaultEnd);
  const defaultIdx = rawDefaultIdx < 0 ? origTail.length : rawDefaultIdx;
  const offsetAt = (s: number): number => {
    if (s === origTail.length) {
      const lastNl = src.indexOf("\n", origTail.at(-1)!.end);
      return Math.min(ceil, lastNl < 0 ? ceil : lastNl + 1);
    }
    const minLine = s > 0 ? (src.indexOf("\n", origTail[s - 1]!.end) + 1) : top;
    let start = src.lastIndexOf("\n", origTail[s]!.offset - 1) + 1;
    while (start > minLine) {
      const above = start <= 1 ? 0 : src.lastIndexOf("\n", start - 2) + 1;
      if (above < minLine || src.slice(above, start - 1).trim() !== "") break;
      start = above;
    }
    return Math.min(ceil, start);
  };
  let floorIdx = defaultIdx;
  if (peer.revived) {
    for (let i = origTail.length - 1; i >= 0; i -= 1) {
      if (origTail[i]!.indent > maxIndent) { floorIdx = i + 1; break; }
    }
  }
  const floorEnd = floorIdx === defaultIdx ? defaultEnd : offsetAt(floorIdx);
  const split = peerViewsSplit(peer.raw, peer.appendIdx);
  if (!split || (split.before.length === 0 && split.after.length === 0)) return floorEnd;
  const { bestS, bestMatch } = choosePeerSplit(origTail, floorIdx, maxIndent, split, Boolean(peer.revived));
  if (bestMatch <= 0) {
    if (peer.revived || peer.requireMatch || bestS === floorIdx) return floorEnd;
    const baseInfo = peer.baseRaw ? baseTailSplit(peer.baseRaw) : null;
    if (!baseInfo) return floorEnd;
    const beforeTexts = split.before.map((c) => c.text);
    const afterTexts = split.after.map((c) => c.text);
    if (bestS < floorIdx && (beforeTexts.length > 0 || !baseInfo.deep.some((c) => afterTexts.includes(c)))) return floorEnd;
    if (bestS > floorIdx && (afterTexts.length > 0 || !baseInfo.shallow.some((c) => beforeTexts.includes(c)))) return floorEnd;
  }
  return offsetAt(bestS);
}

export function viewsSuffix(body: string, origSuffix: string, wSuffix: string, wPiece: string): string {
  const want = yamlComments(wPiece).map((c) => c.text);
  if (sameList(yamlComments(body + origSuffix).map((c) => c.text), want)) return origSuffix;
  return sameList(yamlComments(body + wSuffix).map((c) => c.text), want) ? wSuffix : origSuffix;
}

function viewBodyComments(shown: string): string[][] | null {
  const seq = parseDocument(shown).get("views", true);
  if (!isSeq(seq)) return null;
  const found = yamlComments(shown);
  return seq.items.map((item, index) => {
    const range = isNode(item) ? item.range : undefined;
    if (!range) return [];
    let to = range[1];
    while (to > range[0] && (shown[to - 1] === " " || shown[to - 1] === "\t")) to -= 1;
    if (!seq.flow) {
      if (to < shown.length && shown[to - 1] !== "\n") {
        const nl = shown.indexOf("\n", to);
        to = nl < 0 ? shown.length : nl;
      }
      const next = seq.items[index + 1];
      if (isNode(next) && next.range) {
        const nextLine = shown.lastIndexOf("\n", next.range[0] - 1) + 1;
        if (nextLine >= range[0]) to = Math.min(to, nextLine);
      }
      return stripTrailingComments(shown, found, range[0], to).comments.map((comment) => comment.text);
    }
    return found.filter((comment) => comment.offset >= range[0] && comment.offset < to).map((comment) => comment.text);
  });
}

function gapTailOf(shown: string, found: readonly YamlCommentToken[], target: Node | Pair): string[] | null {
  let start: number;
  let rangeEnd: number;
  let isFlow: boolean;
  if (isPair(target)) {
    const kr = isNode(target.key) ? target.key.range : undefined;
    const vr = isNode(target.value) ? target.value.range : undefined;
    if (!kr && !vr) return null;
    start = kr ? kr[0] : vr![0];
    rangeEnd = Math.max(kr ? kr[1] : 0, vr ? vr[1] : 0);
    isFlow = isNode(target.value) && isCollection(target.value) && Boolean(target.value.flow);
  } else {
    if (!target.range) return null;
    start = target.range[0];
    rangeEnd = target.range[1];
    isFlow = isCollection(target) && Boolean(target.flow);
  }
  let to = rangeEnd;
  while (to > start && (shown[to - 1] === " " || shown[to - 1] === "\t")) to -= 1;
  let cursor: number;
  if (isFlow) {
    const nl = shown.indexOf("\n", to);
    const lineEnd = nl < 0 ? shown.length : nl;
    let p = to;
    while (p < lineEnd && (shown[p] === " " || shown[p] === "\t" || shown[p] === "," || shown[p] === "]" || shown[p] === "}")) p += 1;
    if (p < lineEnd && !found.some((comment) => comment.offset === p)) return [];
    cursor = nl < 0 ? shown.length : nl + 1;
  } else {
    if (to < shown.length && shown[to - 1] !== "\n") {
      const nl = shown.indexOf("\n", to);
      to = nl < 0 ? shown.length : nl;
    }
    cursor = stripTrailingComments(shown, found, start, to).end;
  }
  const out: string[] = [];
  for (const comment of found) {
    if (comment.offset < cursor) continue;
    const between = shown.slice(cursor, comment.offset);
    if ((isFlow ? between.replace(/[\]},]/g, "") : between).trim() !== "") break;
    out.push(`${comment.indent}:${comment.raw}`);
    cursor = comment.end;
  }
  return out;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((entry, idx) => entry === b[idx]);

export function documentCommentSlots(
  doc: Document,
  baseDoc?: Document,
  fromViews?: readonly (number | null)[],
  curShown?: string,
  baseShown?: string,
): string[] {
  const out: string[] = [];
  const curComments = curShown !== undefined ? yamlComments(curShown) : [];
  const baseComments = baseShown !== undefined ? yamlComments(baseShown) : [];
  const pushLines = (text: string | null | undefined) => {
    if (typeof text === "string") for (const line of text.split("\n")) if (line !== "") out.push(`L${line}`);
  };
  const pushBefore = (node: Node, fallback?: FallbackTokens, markBoundary = false) => {
    if (!node.commentBefore) { if (markBoundary) out.push("\0"); return; }
    const ind = fallback ? fallback.tokens.findIndex((token) => token.type === fallback.indicator) : -1;
    if (fallback && ind >= 0) {
      const newline = fallback.tokens.findIndex((token, index) => index > ind && token.type === "newline");
      const splitAt = newline >= 0 ? newline : fallback.tokens.length;
      const [before, eol, post] = [tokenComments(fallback.tokens.slice(0, ind)), tokenComments(fallback.tokens.slice(ind + 1, splitAt)), tokenComments(fallback.tokens.slice(splitAt))];
      if (nonEmptyLines([...before, ...eol, ...post]) === nonEmptyLines(node.commentBefore.split("\n"))) {
        for (const line of before) if (line !== "") out.push(`L${line}`);
        if (markBoundary) out.push("\0");
        for (const line of eol) if (line !== "") out.push(`E${line}`);
        for (const line of post) if (line !== "") out.push(`L${line}`);
        return;
      }
    }
    pushLines(node.commentBefore);
    if (markBoundary) out.push("\0");
  };
  const hasAnyComment = (node: unknown): boolean => {
    if (isPair(node)) return hasAnyComment(node.key) || hasAnyComment(node.value);
    return isNode(node) && (Boolean(node.commentBefore || node.comment) || (isCollection(node) && node.items.some(hasAnyComment)));
  };
  const onlyTailComments = (node: unknown, fallback?: FallbackTokens): boolean => {
    if (isPair(node)) return !(isNode(node.key) && (node.key.commentBefore || node.key.comment)) && onlyTailComments(node.value, pairSepTokens(node));
    if (!isNode(node) || node.commentBefore) return false;
    if (isCollection(node) && !node.flow) {
      if (node.items.slice(0, -1).some(hasAnyComment)) return false;
      const last = node.items.at(-1);
      return last === undefined || !hasAnyComment(last) || onlyTailComments(last, isSeq(node) ? seqItemTokens(node, node.items.length - 1) : undefined);
    }
    if (isCollection(node) && node.items.some(hasAnyComment)) return false;
    if (!node.comment) return true;
    const { before, beside } = splitComment(node, fallback);
    return before.length === 0 && beside === null;
  };
  const tailDiff = (
    pair: Pair,
    sep: FallbackTokens | undefined,
    curMap: YAMLMap | null,
    baseMap: YAMLMap | null,
    isLast: boolean,
  ): { owned: boolean; tag: string | null } => {
    const anyOnPair = hasAnyComment(pair);
    if (!isLast || !curMap || !baseMap) return { owned: anyOnPair, tag: null };
    if (anyOnPair && !onlyTailComments(pair, sep)) return { owned: true, tag: null };
    if (curShown === undefined || baseShown === undefined) return { owned: anyOnPair, tag: null };
    const [curGap, baseGap] = [gapTailOf(curShown, curComments, curMap), gapTailOf(baseShown, baseComments, baseMap)];
    if (!curGap || !baseGap) return { owned: true, tag: null };
    if (sameList(curGap, baseGap)) return { owned: false, tag: null };
    let anchorIdx = curMap.items.length - 2;
    while (anchorIdx >= 0) {
      const prev = curMap.items[anchorIdx]!;
      const prevName = mapKeyName(prev.key);
      if (prevName !== null && baseMap.has(prevName)) break;
      if (hasAnyComment(prev)) { anchorIdx = -1; break; }
      anchorIdx -= 1;
    }
    if (anchorIdx >= 0) {
      const prevGap = gapTailOf(curShown, curComments, curMap.items[anchorIdx]!);
      if (prevGap && prevGap.length > 0 && sameList([...prevGap, ...curGap], baseGap)) return { owned: false, tag: null };
    }
    return { owned: true, tag: `\x02${curGap.join("\n")}` };
  };
  const pushTail = (beside: string | null, below: readonly string[]) => {
    if (beside) out.push(`E${beside}`);
    for (const line of below) if (line !== "") out.push(`L${line}`);
  };
  const pushComment = (node: Node, fallback?: FallbackTokens) => {
    if (!node.comment) return;
    if (isCollection(node) && !node.flow) { pushLines(node.comment); return; }
    const { before, beside, below } = splitComment(node, fallback);
    for (const line of before) if (line !== "") out.push(`L${line}`);
    pushTail(beside, below);
  };
  const viewsOf = (d: Document | undefined): YAMLSeq | null => { const r: unknown = d && isMap(d.contents) ? d.contents.get("views", true) : undefined; return isSeq(r) ? r : null; };
  const [viewsSeq, baseViewItems] = [viewsOf(doc), viewsOf(baseDoc)?.items ?? []];
  const walkBody = (node: Node, baseNode?: unknown, skipTail = false): void => {
    if (isMap(node)) {
      for (let i = 0; i < node.items.length; i++) walk(node.items[i], undefined, baseNode, i === node.items.length - 1, node, skipTail);
    } else if (isSeq(node)) {
      const isViews = node === viewsSeq;
      const baseSeqItems = !isViews && isSeq(baseNode) ? baseNode.items : [];
      for (let i = 0; i < node.items.length; i++) {
        const item = node.items[i];
        if (!isNode(item)) { out.push("\0"); continue; }
        const bi = isViews ? (fromViews ? fromViews[i] : i) : i;
        const baseItem = isViews ? (bi !== null && bi !== undefined ? baseViewItems[bi] : undefined) : baseSeqItems[i];
        const itemFallback = seqItemTokens(node, i);
        if (!item.commentBefore && item.comment && (!isCollection(item) || item.flow)) {
          const { before, beside, below } = splitComment(item, itemFallback);
          for (const line of before) if (line !== "") out.push(`L${line}`);
          out.push("\0");
          walkBody(item, baseItem, skipTail);
          pushTail(beside, below);
        } else {
          pushBefore(item, itemFallback, true);
          walkBody(item, baseItem, skipTail);
          pushComment(item, itemFallback);
        }
      }
    }
  };
  const walk = (node: unknown, fallback?: FallbackTokens, baseNode?: unknown, isLast = false, curMap: YAMLMap | null = null, skipTail = false): void => {
    if (isPair(node)) {
      const sep = pairSepTokens(node);
      if (isNode(node.key)) pushLines(node.key.commentBefore);
      const name = mapKeyName(node.key);
      const baseMap = isMap(baseNode) ? baseNode : null;
      const hasBase = baseMap !== null && name !== null && baseMap.has(name);
      const tail = !hasBase && !skipTail ? tailDiff(node, sep, curMap, baseMap, isLast) : { owned: false, tag: null };
      if (hasBase || tail.owned) out.push("\0");
      if (tail.tag !== null) out.push(tail.tag);
      if (isNode(node.key)) pushComment(node.key, sep);
      walk(node.value, sep, baseMap !== null && name !== null && hasBase ? baseMap.get(name, true) : undefined, false, null, skipTail || (!hasBase && onlyTailComments(node, sep)));
      if (curMap === doc.contents && (hasBase || tail.owned) && name !== "views") out.push("\x01");
      return;
    }
    if (!isNode(node)) return;
    pushBefore(node, fallback);
    walkBody(node, baseNode, skipTail);
    pushComment(node, fallback);
  };
  pushLines(doc.commentBefore);
  walk(doc.contents, undefined, baseDoc?.contents);
  pushLines(doc.comment);
  return out;
}

export function droppedComment(
  [base, ours, theirs]: readonly [string, string, string],
  source: string,
  bare: readonly [boolean, boolean],
  places?: ReadonlyArray<{ base?: number; ours?: number; theirs?: number }>,
): boolean {
  if (bare[0] && bare[1]) return false;
  const whole = [base, ours, theirs, source].map((raw) => countNotes(yamlComments(raw).map((comment) => comment.text))) as [
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
  ];
  if (lostInScope(whole, bare)) return true;
  if (!places || places.length === 0) return false;
  const sViews = viewBodyComments(source);
  if (!sViews || sViews.length !== places.length) return false;
  const [bViews, oViews, tViews] = [viewBodyComments(base), viewBodyComments(ours), viewBodyComments(theirs)];
  return places.some((place, index) => {
    if ((place.base !== undefined && !bViews) || (place.ours !== undefined && !oViews) || (place.theirs !== undefined && !tViews)) return false;
    return lostInScope(
      [
        countNotes(place.base !== undefined ? (bViews![place.base] ?? []) : []),
        countNotes(place.ours !== undefined ? (oViews![place.ours] ?? []) : []),
        countNotes(place.theirs !== undefined ? (tViews![place.theirs] ?? []) : []),
        countNotes(sViews[index] ?? []),
      ],
      bare,
    );
  });
}

export function createSaidNotes(before = "") {
  const heading = notesIn(before);
  const said: string[] = [...heading];

  return {
    keep(untouched: string, written: string): string {
      const { above, below } = newNotes(untouched, written, heading, expandWrittenNotes);
      const piece = above + (below !== "" && !untouched.endsWith("\n") ? `${untouched}\n` : untouched) + below;
      const wTrail = new Map<string, number>();
      for (const note of analyzePiece(written).trailNotes) wTrail.set(note, (wTrail.get(note) ?? 0) + 1);
      for (const note of analyzePiece(piece).trailNotes) {
        const left = wTrail.get(note) ?? 0;
        if (left > 0) wTrail.set(note, left - 1);
        else said.push(note);
      }
      return piece;
    },
    once(piece: string): string {
      const layout: PieceLayout = analyzePiece(piece);
      const { lines, standalone, first, last } = layout;
      const kept = lines.filter((line, index) => {
        if (!standalone.has(index) || (first >= 0 && index > first && index < last)) return true;
        const at = said.indexOf(line.trim());
        if (at >= 0) said.splice(at, 1);
        return at < 0;
      });
      return kept.join("\n") + (piece.endsWith("\n") ? "\n" : "");
    },
  };
}

export function createViewSaidNotes(prefix: string, untouchedPieces: ReadonlyArray<string | null>, wSeqPieces: readonly string[]) {
  const budget = new Map<string, number>();
  for (let i = 0; i < untouchedPieces.length; i += 1) {
    const u = untouchedPieces[i];
    if (u === null || u === undefined) continue;
    const uNotes = notesIn(u);
    for (const note of expandWrittenNotes(uNotes, notesIn(wSeqPieces[i]!))) budget.set(note, (budget.get(note) ?? 0) + 1);
    for (const note of uNotes) budget.set(note, (budget.get(note) ?? 0) - 1);
  }
  const heading = notesIn(prefix);
  const trailOf = (piece: string): string[] => analyzePiece(piece).trailNotes;
  let prevOverflow = new Map<string, number>();
  const stripLead = (piece: string, drop: Map<string, number>): string => {
    if (drop.size === 0 || !piece) return piece;
    const { lines, standalone, first } = analyzePiece(piece);
    const limit = first < 0 ? lines.length : first;
    const kept = lines.filter((line, idx) => {
      if (idx >= limit || !standalone.has(idx)) return true;
      const note = line.trim();
      const left = drop.get(note) ?? 0;
      if (left <= 0) return true;
      if (left > 1) drop.set(note, left - 1);
      else drop.delete(note);
      return false;
    });
    return kept.join("\n") + (piece.endsWith("\n") ? "\n" : "");
  };
  const cap = (block: string): string => {
    if (!block) return block;
    return linesOf(block)
      .filter((line) => {
        const note = line.trim();
        if (!note) return false;
        const left = budget.get(note) ?? 0;
        if (left <= 0) return false;
        budget.set(note, left - 1);
        return true;
      })
      .map((line) => `${line}\n`)
      .join("");
  };
  return {
    keep(untouched: string, written: string): string {
      const { above, below } = newNotes(untouched, written, heading, expandWrittenNotes);
      const freshAbove = cap(stripLead(above, prevOverflow));
      const freshBelow = cap(below);
      const piece = freshAbove + (freshBelow !== "" && !untouched.endsWith("\n") ? `${untouched}\n` : untouched) + freshBelow;
      const pieceNotes = notesIn(piece);
      const surplus = new Map<string, number>();
      for (const note of pieceNotes) surplus.set(note, (surplus.get(note) ?? 0) + 1);
      for (const note of expandWrittenNotes(pieceNotes, notesIn(written))) {
        const left = surplus.get(note) ?? 0;
        if (left > 1) surplus.set(note, left - 1);
        else surplus.delete(note);
      }
      const next = new Map<string, number>();
      for (const note of trailOf(piece)) {
        const left = surplus.get(note) ?? 0;
        if (left <= 0) continue;
        next.set(note, (next.get(note) ?? 0) + 1);
        if (left > 1) surplus.set(note, left - 1);
        else surplus.delete(note);
      }
      prevOverflow = next;
      return piece;
    },
    once(piece: string): string {
      const out = stripLead(piece, prevOverflow);
      prevOverflow = new Map();
      return out;
    },
  };
}
