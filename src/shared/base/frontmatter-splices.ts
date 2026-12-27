import { isMap, isNode, isScalar, parseDocument } from "yaml";

export interface FrontmatterSplice {
  from: number;
  to: number;
  insert: string;
}

interface ParsedEntry {
  key: string;
  keyStart: number;
  bodyEnd: number;
  afterEol: number;
  body: string;
  eol: string;
  valueSig: string;
}

interface ParsedRegion {
  open: string;
  openEnd: number;
  contentEnd: number;
  close: string;
  entries: ParsedEntry[];
}

const MAX_DP_CELLS = 25_000;

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

function charSplice(baseOffset: number, from: string, to: string): FrontmatterSplice | null {
  if (from === to) return null;
  const most = Math.min(from.length, to.length);
  let start = 0;
  while (start < most && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  let tail = 0;
  while (tail < most - start && from.charCodeAt(from.length - 1 - tail) === to.charCodeAt(to.length - 1 - tail)) tail++;
  if (start > 0 && isHighSurrogate(from.charCodeAt(start - 1))) start--;
  if (tail > 0 && isLowSurrogate(from.charCodeAt(from.length - tail))) tail--;
  return { from: baseOffset + start, to: baseOffset + from.length - tail, insert: to.slice(start, to.length - tail) };
}

function pushChar(out: FrontmatterSplice[], baseOffset: number, from: string, to: string): void {
  const splice = charSplice(baseOffset, from, to);
  if (splice) out.push(splice);
}

function lcsMatches<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): Array<[number, number]> | null {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return [];
  if (m * n > MAX_DP_CELLS) return null;
  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * width + j] = same(a[i]!, b[j]!)
        ? dp[(i + 1) * width + (j + 1)]! + 1
        : Math.max(dp[(i + 1) * width + j]!, dp[i * width + (j + 1)]!);
    }
  }
  const matches: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (same(a[i]!, b[j]!)) {
      matches.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      i++;
    } else {
      j++;
    }
  }
  return matches;
}

function walkDiff(
  a: readonly string[],
  b: readonly string[],
  same: (x: string, y: string) => boolean,
  onHunk: (aFrom: number, aTo: number, bFrom: number, bTo: number) => void,
  onMatch: (ai: number, bi: number) => void,
): void {
  let head = 0;
  let endA = a.length;
  let endB = b.length;
  while (head < endA && head < endB && same(a[head]!, b[head]!)) {
    onMatch(head, head);
    head++;
  }
  while (endA > head && endB > head && same(a[endA - 1]!, b[endB - 1]!)) {
    endA--;
    endB--;
  }
  const midA = a.slice(head, endA);
  const midB = b.slice(head, endB);
  const matches = head < endA && head < endB ? lcsMatches(midA, midB, same) : [];
  if (matches === null) {
    onHunk(head, endA, head, endB);
  } else {
    let ai = 0;
    let bi = 0;
    for (const [ma, mb] of matches) {
      if (ma > ai || mb > bi) onHunk(head + ai, head + ma, head + bi, head + mb);
      onMatch(head + ma, head + mb);
      ai = ma + 1;
      bi = mb + 1;
    }
    if (midA.length > ai || midB.length > bi) onHunk(head + ai, endA, head + bi, endB);
  }
  for (let s = 0; s < a.length - endA; s++) onMatch(endA + s, endB + s);
}

function tokenOffsets(tokens: readonly string[]): number[] {
  const offsets = [0];
  for (const token of tokens) offsets.push(offsets[offsets.length - 1]! + token.length);
  return offsets;
}

const splitTrailingLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const splitLeadingEolLines = (text: string): string[] => text.match(/\r?\n[^\n]*?(?=\r?\n|$)|^[^\n]*?(?=\r?\n|$)/g) ?? [text];
const leadingEolLen = (line: string): number => (line.startsWith("\r\n") ? 2 : line.startsWith("\n") ? 1 : 0);
const sameTrailingLine = (x: string, y: string): boolean => x === y || (x.endsWith("\n") && y.endsWith("\n") && x.replace(/\r\n$/, "\n") === y.replace(/\r\n$/, "\n"));
const sameLeadingLine = (x: string, y: string): boolean => x === y || (leadingEolLen(x) > 0 && leadingEolLen(y) > 0 && x.slice(leadingEolLen(x)) === y.slice(leadingEolLen(y)));

function valueSignature(node: unknown): string {
  try {
    return JSON.stringify(isNode(node) ? node.toJSON() : node);
  } catch {
    return "";
  }
}

function parseRegion(region: string): ParsedRegion | null {
  if (region === "") return null;
  const firstNl = region.indexOf("\n");
  if (firstNl < 0) return null;
  const openLine = region.slice(0, firstNl > 0 && region[firstNl - 1] === "\r" ? firstNl - 1 : firstNl);
  if (openLine.trimEnd() !== "---") return null;
  const openEnd = firstNl + 1;
  const endBreakLen = region.endsWith("\r\n") ? 2 : region.endsWith("\n") ? 1 : 0;
  const withoutEnd = region.slice(0, region.length - endBreakLen);
  const closeStart = withoutEnd.lastIndexOf("\n") + 1;
  if (closeStart < openEnd) return null;
  if (withoutEnd.slice(closeStart).trimEnd() !== "---") return null;

  const content = region.slice(openEnd, closeStart);
  let doc: ReturnType<typeof parseDocument>;
  try {
    doc = parseDocument(content);
  } catch {
    return null;
  }
  if (doc.errors.length > 0) return null;
  const base = { open: region.slice(0, openEnd), openEnd, contentEnd: closeStart, close: region.slice(closeStart) };
  if (doc.contents === null) return { ...base, entries: [] };
  if (!isMap(doc.contents) || doc.contents.flow || doc.contents.tag) return null;

  const items = doc.contents.items;
  const seenKeys = new Set<string>();
  const entries: ParsedEntry[] = [];
  let prevAfterEol = 0;

  for (let i = 0; i < items.length; i++) {
    const pair = items[i]!;
    if (!isScalar(pair.key) || !pair.key.range) return null;
    const rawKey = pair.key.value;
    if (typeof rawKey !== "string" && typeof rawKey !== "number" && typeof rawKey !== "boolean") return null;
    const key = String(rawKey);
    if (key === "__proto__" || seenKeys.has(key)) return null;
    seenKeys.add(key);

    const keyStart = pair.key.range[0];
    if ((keyStart > 0 && content[keyStart - 1] !== "\n") || keyStart < prevAfterEol) return null;
    const nextPair = items[i + 1];
    const nextKeyStart = nextPair && isScalar(nextPair.key) && nextPair.key.range ? nextPair.key.range[0] : content.length;

    const valRange = isNode(pair.value) ? pair.value.range : undefined;
    const valueEnd = valRange ? valRange[1] : pair.key.range[1];
    let rawEnd = Math.min(nextKeyStart, valRange ? valRange[2] : pair.key.range[2]);
    if (rawEnd < valueEnd) rawEnd = Math.min(nextKeyStart, valueEnd);
    if (rawEnd === keyStart || content[rawEnd - 1] !== "\n") {
      const nl = content.indexOf("\n", rawEnd);
      if (nl < 0 || nl + 1 > nextKeyStart) return null;
      rawEnd = nl + 1;
    }

    let afterEol = rawEnd;
    while (afterEol > valueEnd) {
      const lineStart = content.lastIndexOf("\n", afterEol - 2) + 1;
      if (lineStart < valueEnd || content.slice(lineStart, afterEol).trim() !== "") break;
      afterEol = lineStart;
    }
    if (afterEol <= keyStart || content[afterEol - 1] !== "\n") return null;
    const bodyEnd = afterEol - (afterEol >= 2 && content[afterEol - 2] === "\r" ? 2 : 1);
    if (bodyEnd < keyStart) return null;

    prevAfterEol = afterEol;
    entries.push({
      key,
      keyStart: openEnd + keyStart,
      bodyEnd: openEnd + bodyEnd,
      afterEol: openEnd + afterEol,
      body: content.slice(keyStart, bodyEnd),
      eol: content.slice(bodyEnd, afterEol),
      valueSig: valueSignature(pair.value),
    });
  }
  return { ...base, entries };
}

function pushWholeLineDiff(out: FrontmatterSplice[], baseOffset: number, beforeText: string, afterText: string): void {
  if (beforeText === afterText) return;
  const oldLines = splitTrailingLines(beforeText);
  const newLines = splitTrailingLines(afterText);
  const oldOffsets = tokenOffsets(oldLines);
  walkDiff(
    oldLines,
    newLines,
    sameTrailingLine,
    (aFrom, aTo, bFrom, bTo) => {
      out.push({ from: baseOffset + oldOffsets[aFrom]!, to: baseOffset + oldOffsets[aTo]!, insert: newLines.slice(bFrom, bTo).join("") });
    },
    (ai, bi) => pushChar(out, baseOffset + oldOffsets[ai]!, oldLines[ai]!, newLines[bi]!),
  );
}

function pushEntryBodyDiff(out: FrontmatterSplice[], baseOffset: number, beforeBody: string, afterBody: string): void {
  if (beforeBody === afterBody) return;
  if (!beforeBody.includes("\n") && !afterBody.includes("\n")) {
    pushChar(out, baseOffset, beforeBody, afterBody);
    return;
  }
  const oldLines = splitLeadingEolLines(beforeBody);
  const newLines = splitLeadingEolLines(afterBody);
  const oldOffsets = tokenOffsets(oldLines);
  walkDiff(
    oldLines,
    newLines,
    sameLeadingLine,
    (aFrom, aTo, bFrom, bTo) => {
      const aCount = aTo - aFrom;
      const bCount = bTo - bFrom;
      const oldStart = oldOffsets[aFrom]!;
      const oldEnd = oldOffsets[aTo]!;
      if (aCount === 0) {
        out.push({ from: baseOffset + oldStart, to: baseOffset + oldStart, insert: newLines.slice(bFrom, bTo).join("") });
      } else if (bCount === 0) {
        out.push({ from: baseOffset + oldStart, to: baseOffset + oldEnd, insert: "" });
      } else if (aCount === bCount) {
        for (let k = 0; k < aCount; k++) {
          const oldLine = oldLines[aFrom + k]!;
          const newLine = newLines[bFrom + k]!;
          const lineOffset = baseOffset + oldOffsets[aFrom + k]!;
          const oldLead = leadingEolLen(oldLine);
          const newLead = leadingEolLen(newLine);
          if (oldLead > 0 && newLead > 0) {
            pushChar(out, lineOffset, oldLine.slice(0, oldLead), newLine.slice(0, newLead));
            pushChar(out, lineOffset + oldLead, oldLine.slice(oldLead), newLine.slice(newLead));
          } else {
            pushChar(out, lineOffset, oldLine, newLine);
          }
        }
      } else if (aFrom === 0 && bFrom === 0 && (aCount === 1 || bCount === 1)) {
        pushChar(out, baseOffset, oldLines[0]!, newLines[0]!);
        const afterFirst = baseOffset + oldOffsets[1]!;
        out.push(bCount > 1 ? { from: afterFirst, to: afterFirst, insert: newLines.slice(1, bTo).join("") } : { from: afterFirst, to: baseOffset + oldEnd, insert: "" });
      } else {
        pushChar(out, baseOffset + oldStart, beforeBody.slice(oldStart, oldEnd), newLines.slice(bFrom, bTo).join(""));
      }
    },
    (ai, bi) => pushChar(out, baseOffset + oldOffsets[ai]!, oldLines[ai]!, newLines[bi]!),
  );
}

function pushEntryDiff(out: FrontmatterSplice[], be: ParsedEntry, ae: ParsedEntry): void {
  pushEntryBodyDiff(out, be.keyStart, be.body, ae.body);
  pushChar(out, be.bodyEnd, be.eol, ae.eol);
}

function verifies(before: string, splices: readonly FrontmatterSplice[], after: string): boolean {
  let out = "";
  let pos = 0;
  for (const { from, to, insert } of splices) {
    if (from < pos || to < from || to > before.length) return false;
    out += before.slice(pos, from) + insert;
    pos = to;
  }
  return out + before.slice(pos) === after;
}

export function frontmatterSplices(before: string, after: string): FrontmatterSplice[] | null {
  if (before === after) return [];
  const parsedBefore = parseRegion(before);
  const parsedAfter = parseRegion(after);
  if (!parsedBefore || !parsedAfter) return null;

  const anchors = lcsMatches(parsedBefore.entries, parsedAfter.entries, (a, b) => a.key === b.key);
  if (anchors === null) return null;

  const out: FrontmatterSplice[] = [];
  pushChar(out, 0, parsedBefore.open, parsedAfter.open);

  let prevB = -1;
  let prevA = -1;
  for (let g = 0; g <= anchors.length; g++) {
    const nextB = g < anchors.length ? anchors[g]![0] : parsedBefore.entries.length;
    const nextA = g < anchors.length ? anchors[g]![1] : parsedAfter.entries.length;

    const bFrom = prevB < 0 ? parsedBefore.openEnd : parsedBefore.entries[prevB]!.afterEol;
    const bTo = nextB < parsedBefore.entries.length ? parsedBefore.entries[nextB]!.keyStart : parsedBefore.contentEnd;
    const aFrom = prevA < 0 ? parsedAfter.openEnd : parsedAfter.entries[prevA]!.afterEol;
    const aTo = nextA < parsedAfter.entries.length ? parsedAfter.entries[nextA]!.keyStart : parsedAfter.contentEnd;

    if (nextB - prevB === 2 && nextA - prevA === 2 && parsedBefore.entries[prevB + 1]!.valueSig === parsedAfter.entries[prevA + 1]!.valueSig) {
      const be = parsedBefore.entries[prevB + 1]!;
      const ae = parsedAfter.entries[prevA + 1]!;
      pushWholeLineDiff(out, bFrom, before.slice(bFrom, be.keyStart), after.slice(aFrom, ae.keyStart));
      pushEntryDiff(out, be, ae);
      pushWholeLineDiff(out, be.afterEol, before.slice(be.afterEol, bTo), after.slice(ae.afterEol, aTo));
    } else {
      pushWholeLineDiff(out, bFrom, before.slice(bFrom, bTo), after.slice(aFrom, aTo));
    }

    if (g < anchors.length) {
      pushEntryDiff(out, parsedBefore.entries[nextB]!, parsedAfter.entries[nextA]!);
      prevB = nextB;
      prevA = nextA;
    }
  }

  pushChar(out, parsedBefore.contentEnd, parsedBefore.close, parsedAfter.close);
  return verifies(before, out, after) ? out : null;
}
