import { isAlias, isMap, isPair, isScalar, isSeq, type Document } from "yaml";
import { baseProblem } from "./base";
import {
  collectNewlineOffsets,
  encodeBlockRangeList,
  encodeNumberList,
  keepMergedIfConcurrent,
  scalarPathHash,
} from "./base-filter-align";
import { mergeBase, patchBaseSpec } from "./base-merge";
import { parseBaseDocument, parseBaseDocumentDoc, type BaseDocumentSpec } from "./base-schema";
import {
  commentsOf,
  rebaseText,
  type BlockRange,
  type PreHeaderOriginCheck,
  type ScalarMvEntry,
  type TextEditSpan,
} from "./base-seq-align";
import {
  collectSpecScalars,
  hasThreeWayBleed,
  matchViewConfigs,
  promoteCleanSeqMerges,
  threeWayConcurrentScalars,
  trimTrailingBlankLines,
} from "./base-text-bleed";

interface BlockContentLine {
  text: string;
  start: number;
  end: number;
}

interface ScalarAstEntry {
  path: string;
  contentLines: BlockContentLine[];
  value: string;
  block: boolean;
  quoted: boolean;
  start: number;
  headerEnd: number;
  end: number;
  indent: number;
}

function scalarKeyOf(node: unknown): string | null {
  if (!isScalar<string>(node) || node.value === null || node.value === undefined) return null;
  return String(node.value);
}

function collectScalarAstEntry(path: string, text: string, node: unknown, value: string, out: ScalarAstEntry[]): void {
  if (!isScalar(node) || !node.range) return;
  const block = node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED";
  const quoted = node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE";
  const contentLines: BlockContentLine[] = [];
  let headerEnd = node.range[0];
  let indent = 0;
  if (block) {
    indent = blockIndentOf(text, node.range[0], node.range[1]);
    const nl = text.indexOf("\n", node.range[0]);
    headerEnd = nl >= 0 && nl < node.range[1] ? nl + 1 : node.range[1];
    if (headerEnd < node.range[1]) {
      const bodyRaw = text.slice(headerEnd, node.range[1]).replace(/[\r\n]+$/, "");
      let at = headerEnd;
      for (const line of bodyRaw.split("\n")) {
        contentLines.push({ text: line, start: at, end: at + line.length });
        at += line.length + 1;
      }
    }
  }
  out.push({ path, contentLines, value, block, quoted, start: node.range[0], headerEnd, end: node.range[1], indent });
}

function collectFilterAstScalars(node: unknown, text: string, path: string, out: ScalarAstEntry[], depth = 0): boolean {
  if (depth > 32 || node === null || node === undefined || isAlias(node)) return false;
  if (isScalar(node)) {
    const expr = scalarKeyOf(node);
    if (expr === null || expr.trim() === "") return false;
    collectScalarAstEntry(path, text, node, expr, out);
    return true;
  }
  if (isSeq(node)) {
    let idx = 0;
    for (const item of node.items) if (collectFilterAstScalars(item, text, `${path}/${idx}`, out, depth + 1)) idx += 1;
    return idx > 0;
  }
  if (isMap(node)) {
    const clauses: Array<unknown[]> = [];
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const op = scalarKeyOf(pair.key);
      if (op === "and" || op === "or" || op === "not") clauses.push(isSeq(pair.value) ? pair.value.items : [pair.value]);
    }
    if (clauses.length === 0) return false;
    const write = (items: unknown[], basePath: string) => {
      let idx = 0;
      for (const item of items) if (collectFilterAstScalars(item, text, `${basePath}/${idx}`, out, depth + 1)) idx += 1;
    };
    if (clauses.length === 1) write(clauses[0]!, path);
    else clauses.forEach((items, c) => write(items, `${path}/${c}`));
    return true;
  }
  return false;
}

function walkAstScalars(node: unknown, text: string, path: string, out: ScalarAstEntry[], depth = 0): void {
  if (depth > 32 || node === null || node === undefined || isAlias(node)) return;
  if (isScalar(node)) {
    collectScalarAstEntry(path, text, node, scalarKeyOf(node) ?? "", out);
    return;
  }
  if (isSeq(node)) {
    node.items.forEach((item, i) => walkAstScalars(item, text, `${path}\0${i}`, out, depth + 1));
    return;
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const key = scalarKeyOf(pair.key);
      if (key !== null) walkAstScalars(pair.value, text, `${path}\0${key}`, out, depth + 1);
    }
  }
}

function collectAstScalars(doc: Document.Parsed | null, text: string): ScalarAstEntry[] {
  const out: ScalarAstEntry[] = [];
  if (!doc || !isMap(doc.contents)) return out;
  for (const pair of doc.contents.items) {
    if (!isPair(pair)) continue;
    const key = scalarKeyOf(pair.key);
    if (key === null) continue;
    if (key === "filters") collectFilterAstScalars(pair.value, text, "filters", out);
    else if (key === "formulas" || key === "summaries" || key === "properties") walkAstScalars(pair.value, text, key, out);
    else if (key === "views" && isSeq(pair.value)) {
      let viewIdx = 0;
      for (const item of pair.value.items) {
        if (!isMap(item)) continue;
        for (const field of item.items) {
          if (!isPair(field)) continue;
          const fieldKey = scalarKeyOf(field.key);
          if (fieldKey === null) continue;
          if (fieldKey === "filters") collectFilterAstScalars(field.value, text, `views\0${viewIdx}\0filters`, out);
          else walkAstScalars(field.value, text, `views\0${viewIdx}\0${fieldKey}`, out);
        }
        viewIdx += 1;
      }
    } else walkAstScalars(pair.value, text, `extra\0${key}`, out);
  }
  return out;
}

export function legacyEditedScalarPaths(
  source: string,
  editSpans: readonly TextEditSpan[],
  mvGenClients: ReadonlySet<number>,
  mvClientsByPath: ReadonlyMap<string, ReadonlySet<number>>,
  singleMvByPath: ReadonlyMap<string, ScalarMvEntry>,
): Set<string> {
  const out = new Set<string>();
  if (!editSpans.some((span) => !mvGenClients.has(span.client))) return out;
  const parsed = parseBaseDocumentDoc(source);
  if (!parsed.ok) return out;
  for (const entry of collectAstScalars(parsed.doc, parsed.text)) {
    const onlyMv = singleMvByPath.get(entry.path);
    if (onlyMv !== undefined && onlyMv.prev === "") continue;
    let sawLegacy = false;
    let sawUnrecordedMv = false;
    const mvWriters = mvClientsByPath.get(entry.path);
    for (const span of editSpans) {
      if (span.start >= entry.end || span.end <= entry.start) continue;
      if (mvGenClients.has(span.client)) {
        if (!mvWriters?.has(span.client)) {
          sawUnrecordedMv = true;
          break;
        }
      } else {
        sawLegacy = true;
      }
    }
    if (sawLegacy && !sawUnrecordedMv) out.add(entry.path);
  }
  return out;
}

const REMEMBERED = 4;
const readable: string[] = [];

export function rememberReadable(source: string): void {
  if (readable.includes(source)) return;
  readable.push(source);
  if (readable.length > REMEMBERED) readable.shift();
}

export function isReadableBase(source: string): boolean {
  if (readable.includes(source)) return true;
  if (baseProblem(source) !== null || !parseBaseDocument(source).ok) return false;
  rememberReadable(source);
  return true;
}

export function keepsComments(wanted: string, got: string): boolean {
  const left = commentsOf(got);
  return commentsOf(wanted).every((comment) => {
    const at = left.indexOf(comment);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

function healWithSaved(baseline: string, typed: string, saved: string, both: string): string | null {
  const base = parseBaseDocument(baseline);
  const t = parseBaseDocument(typed);
  const s = parseBaseDocument(saved);
  if (!base.ok || !t.ok || !s.ok) return null;
  const m = parseBaseDocument(both);
  const merged = mergeBase(baseline, typed, saved, { prefer: "ours" });
  const startSpec = merged.ok ? merged.spec : t.spec;
  const concurrent = threeWayConcurrentScalars(baseline, typed, saved, startSpec);
  const withScalars = m.ok ? keepMergedIfConcurrent(both, baseline, startSpec, concurrent) : startSpec;
  const cleanSpec = promoteCleanSeqMerges(base.spec, withScalars, t.spec, s.spec, m.ok ? m.spec : null);
  return rebaseText(patchBaseSpec(baseline, cleanSpec), patchBaseSpec(typed, cleanSpec), patchBaseSpec(saved, cleanSpec));
}

export function withSaved(baseline: string, typed: string, saved: string): string {
  if (keepsComments(saved, typed)) return typed;
  const both = rebaseText(baseline, typed, saved);
  if (
    isReadableBase(both) &&
    keepsComments(typed, both) &&
    keepsComments(saved, both) &&
    !hasThreeWayBleed(baseline, typed, saved, both)
  ) {
    return both;
  }
  const healed = healWithSaved(baseline, typed, saved, both);
  if (
    healed !== null &&
    isReadableBase(healed) &&
    !hasThreeWayBleed(baseline, typed, saved, healed) &&
    keepsComments(typed, healed) &&
    keepsComments(saved, healed)
  ) {
    return healed;
  }
  return typed;
}

function countTextHits(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let at = 0;
  while ((at = haystack.indexOf(needle, at)) >= 0) {
    count += 1;
    at += needle.length;
  }
  return count;
}

function collectAllScalarRanges(
  node: unknown,
  text: string,
  out: Array<{ start: number; end: number; quoted: boolean; block: boolean }>,
  depth = 0,
): void {
  if (depth > 40 || node === null || node === undefined || isAlias(node)) return;
  if (isScalar(node) && node.range) {
    let start = node.range[0];
    const block = node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED";
    if (block) {
      const nl = text.indexOf("\n", start);
      if (nl < 0 || nl >= node.range[1]) return;
      start = nl + 1;
    }
    const quoted = node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE";
    out.push({ start, end: node.range[1], quoted, block });
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) collectAllScalarRanges(item, text, out, depth + 1);
  } else if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      collectAllScalarRanges(pair.key, text, out, depth + 1);
      collectAllScalarRanges(pair.value, text, out, depth + 1);
    }
  }
}

function docCommentEntries(
  doc: Document.Parsed | null,
  text: string,
  excludeAllScalars: boolean,
): Array<{ text: string; inBlock: boolean }> {
  const ranges: Array<{ start: number; end: number; quoted: boolean; block: boolean }> = [];
  if (doc) collectAllScalarRanges(doc.contents, text, ranges);
  const excluded = ranges.filter((r) => excludeAllScalars || r.quoted);
  const blockRanges = excludeAllScalars ? [] : ranges.filter((r) => r.block);
  const out: Array<{ text: string; inBlock: boolean }> = [];
  let at = 0;
  while (at < text.length) {
    const hashAt = text.indexOf("#", at);
    if (hashAt < 0) break;
    const inside = excluded.find((r) => hashAt >= r.start && hashAt < r.end);
    if (inside) {
      at = inside.end;
      continue;
    }
    const prev = hashAt > 0 ? text[hashAt - 1] : "\n";
    if (prev === "\n" || prev === "\r" || prev === " " || prev === "\t") {
      let end = text.indexOf("\n", hashAt);
      if (end < 0) end = text.length;
      if (end > hashAt && text[end - 1] === "\r") end -= 1;
      const inBlock = blockRanges.some((r) => hashAt >= r.start && hashAt < r.end);
      out.push({ text: text.slice(hashAt, end), inBlock });
      at = end;
    } else {
      at = hashAt + 1;
    }
  }
  return out;
}

function docComments(doc: Document.Parsed | null, text: string, excludeAllScalars: boolean): string[] {
  return docCommentEntries(doc, text, excludeAllScalars).map((e) => e.text);
}

function findBoundedCommentIn(seg: string, comment: string): number {
  let at = 0;
  while ((at = seg.indexOf(comment, at)) >= 0) {
    const beforeOk = at === 0 || seg[at - 1] === " " || seg[at - 1] === "\t";
    const end = at + comment.length;
    const afterOk = end === seg.length || seg[end] === " " || seg[end] === "\t";
    if (beforeOk && afterOk) return at;
    at += 1;
  }
  return -1;
}

function keepsRealCommentsIn(wanted: string, got: string): boolean {
  const pW = parseBaseDocumentDoc(wanted);
  const pG = parseBaseDocumentDoc(got);
  if (!pW.ok || !pG.ok) return keepsComments(wanted, got);
  const left = docCommentEntries(pG.doc, pG.text, false).map((e) => ({ ...e, parts: [e.text] }));
  const remaining: string[] = [];
  for (const comment of docComments(pW.doc, pW.text, true)) {
    let at = left.findIndex((e) => !e.inBlock && e.text === comment);
    if (at < 0) at = left.findIndex((e) => e.text === comment);
    if (at >= 0) left.splice(at, 1);
    else remaining.push(comment);
  }
  remaining.sort((a, b) => b.length - a.length);
  return remaining.every((comment) => {
    for (let i = 0; i < left.length; i++) {
      const entry = left[i]!;
      if (!entry.inBlock) continue;
      for (let pi = 0; pi < entry.parts.length; pi++) {
        const seg = entry.parts[pi]!;
        const idx = findBoundedCommentIn(seg, comment);
        if (idx < 0) continue;
        const nextParts: string[] = [];
        const before = seg.slice(0, idx).trimEnd();
        const after = seg.slice(idx + comment.length).trimStart();
        if (before !== "") nextParts.push(before);
        if (after !== "") nextParts.push(after);
        entry.parts.splice(pi, 1, ...nextParts);
        if (entry.parts.length === 0) left.splice(i, 1);
        return true;
      }
    }
    return false;
  });
}

function alignViewPath(
  path: string,
  viewMap: ReadonlyArray<number | null>,
  srcViews: BaseDocumentSpec["views"],
  targetViews: BaseDocumentSpec["views"],
): string | null {
  if (!path.startsWith("views\0")) return path;
  const sep = path.indexOf("\0", 6);
  if (sep <= 6) return null;
  const vi = Number(path.slice(6, sep));
  if (!Number.isInteger(vi) || vi < 0 || vi >= srcViews.length) return null;
  let ti = viewMap[vi] ?? null;
  if (ti === null) {
    const sv = srcViews[vi]!;
    const dup = targetViews.findIndex((tv) => tv.name === sv.name && tv.type === sv.type);
    if (dup >= 0) ti = dup;
  }
  return ti !== null ? `views\0${ti}${path.slice(sep)}` : null;
}

function keepsSurvivingAloneComments(
  alone: string,
  sourceBase: string,
  merged: string,
  out: string,
  mvEntries?: ReadonlyMap<string, readonly ScalarMvEntry[]>,
  isPreHeader?: PreHeaderOriginCheck,
): boolean {
  const parsedAlone = parseBaseDocumentDoc(alone);
  const parsedMerged = parseBaseDocumentDoc(merged);
  const parsedOut = parseBaseDocumentDoc(out);
  if (!parsedAlone.ok || !parsedMerged.ok || !parsedOut.ok) return false;
  const inAlone = new Map<string, number>();
  for (const c of docComments(parsedAlone.doc, parsedAlone.text, true)) inAlone.set(c, (inAlone.get(c) ?? 0) + 1);
  if (inAlone.size === 0) return true;
  const inOut = new Map<string, number>();
  for (const c of docComments(parsedOut.doc, parsedOut.text, true)) inOut.set(c, (inOut.get(c) ?? 0) + 1);
  const missing: string[] = [];
  for (const [c, aCount] of inAlone) {
    if ((inOut.get(c) ?? 0) < aCount) missing.push(c);
  }
  if (missing.length === 0) return true;
  const inMerged = new Map<string, number>();
  for (const c of docComments(parsedMerged.doc, parsedMerged.text, true)) inMerged.set(c, (inMerged.get(c) ?? 0) + 1);
  for (const c of missing) {
    if ((inMerged.get(c) ?? 0) > (inOut.get(c) ?? 0)) return false;
  }
  const parsedBase = parseBaseDocumentDoc(sourceBase);
  const baseQuotedPaths = new Set<string>();
  if (parsedBase.ok) {
    const baseViewToOut = matchViewConfigs(parsedOut.spec.views, parsedBase.spec.views);
    for (const e of collectAstScalars(parsedBase.doc, parsedBase.text)) {
      if (!e.quoted) continue;
      const aligned = alignViewPath(e.path, baseViewToOut, parsedBase.spec.views, parsedOut.spec.views);
      if (aligned !== null) baseQuotedPaths.add(aligned);
    }
  }
  const mergedScalars = collectAstScalars(parsedMerged.doc, parsedMerged.text);
  const outScalars = collectAstScalars(parsedOut.doc, parsedOut.text);
  const mergedBlockRanges: BlockRange[] = isPreHeader
    ? mergedScalars
        .filter((e) => e.block)
        .map((b) => ({ start: b.start, contentEnd: trimTrailingBlankLines(parsedMerged.text, b.start, b.end), end: b.end, indent: b.indent }))
    : [];
  const outScalarValueByPath = new Map<string, string>();
  for (const e of outScalars) outScalarValueByPath.set(e.path, e.value);
  const mergedViewToOut = matchViewConfigs(parsedOut.spec.views, parsedMerged.spec.views);
  const alignMergedPath = (path: string): string | null =>
    alignViewPath(path, mergedViewToOut, parsedMerged.spec.views, parsedOut.spec.views);
  const countPreHeaderBlockSwallowed = (needle: string): number => {
    if (!isPreHeader) return 0;
    let total = 0;
    for (const e of mergedScalars) {
      if (!e.block || e.headerEnd >= e.end) continue;
      const aligned = alignMergedPath(e.path);
      const entries = aligned !== null ? mvEntries?.get(aligned) : undefined;
      const outVal = aligned !== null ? outScalarValueByPath.get(aligned) : undefined;
      const inAllowedValue = (phrase: string): boolean => {
        if (outVal !== undefined && outVal.includes(phrase)) return true;
        if (entries) {
          for (const entry of entries) if (entry.next.includes(phrase)) return true;
        }
        return false;
      };
      let totalHits = 0;
      let preHeaderHits = 0;
      for (const line of e.contentLines) {
        const trimmed = line.text.trimStart();
        if (trimmed === "") continue;
        const lineIndent = line.text.length - trimmed.length;
        if (trimmed.startsWith("#")) {
          const from = line.start + lineIndent;
          if (trimmed === needle) {
            totalHits += 1;
            if (isPreHeader(from, line.end, e.start, e.headerEnd, lineIndent, mergedBlockRanges)) preHeaderHits += 1;
          } else if (
            !isPreHeader(from, line.end, e.start, e.headerEnd, lineIndent, mergedBlockRanges) ||
            inAllowedValue(trimmed)
          ) {
            totalHits += countTextHits(trimmed, needle);
          }
          continue;
        }
        let rel = 0;
        while ((rel = line.text.indexOf(needle, rel)) >= 0) {
          const prevCh = rel > 0 ? line.text[rel - 1] : undefined;
          const relEnd = rel + needle.length;
          const wsBefore = prevCh === " " || prevCh === "\t";
          if (wsBefore) {
            const after = line.text.slice(relEnd);
            const requireEnd = relEnd < line.text.length && !/^[ \t]#/.test(after);
            const isPre = isPreHeader(
              line.start + rel,
              line.start + relEnd,
              e.start,
              e.headerEnd,
              lineIndent,
              mergedBlockRanges,
              requireEnd,
            );
            if (isPre) {
              totalHits += 1;
              preHeaderHits += 1;
            } else if (!requireEnd) {
              totalHits += 1;
            } else {
              const nextHash = /[ \t]#/.exec(after);
              const phrase = (nextHash ? line.text.slice(rel, relEnd + nextHash.index) : line.text.slice(rel)).trimEnd();
              if (
                !isPreHeader(line.start + rel, line.start + relEnd, e.start, e.headerEnd, lineIndent, mergedBlockRanges, false) ||
                inAllowedValue(phrase)
              ) {
                totalHits += 1;
              }
            }
          } else {
            totalHits += 1;
          }
          rel = relEnd;
        }
      }
      if (preHeaderHits === 0) continue;
      let mvAllowed = 0;
      if (entries) {
        for (const entry of entries) mvAllowed += countTextHits(entry.next, needle);
      }
      const allowed = outVal !== undefined ? Math.max(mvAllowed, countTextHits(outVal, needle)) : mvAllowed;
      const excess = Math.max(0, totalHits - allowed);
      total += Math.min(preHeaderHits, excess);
    }
    return total;
  };
  const countSwallowed = (
    text: string,
    scalars: readonly ScalarAstEntry[],
    needle: string,
    skipBlocks: boolean,
    alignViewPaths: boolean,
  ): number => {
    let total = 0;
    for (const e of scalars) {
      if (skipBlocks && e.block) continue;
      const path = alignViewPaths ? alignMergedPath(e.path) : e.path;
      if (e.quoted && path !== null && baseQuotedPaths.has(path)) continue;
      const sliceFrom = e.block ? e.headerEnd : e.start;
      if (sliceFrom >= e.end) continue;
      const hits = countTextHits(text.slice(sliceFrom, e.end), needle);
      if (hits === 0) continue;
      let allowed = 0;
      if (path !== null) {
        const entries = mvEntries?.get(path);
        if (entries) {
          for (const entry of entries) allowed += countTextHits(entry.next, needle);
        }
      }
      if (hits > allowed) total += hits - allowed;
    }
    return total;
  };
  const skipBlocks = isPreHeader !== undefined;
  for (const c of missing) {
    const mergedCount =
      (inMerged.get(c) ?? 0) +
      countPreHeaderBlockSwallowed(c) +
      countSwallowed(parsedMerged.text, mergedScalars, c, skipBlocks, true);
    const outCount = (inOut.get(c) ?? 0) + countSwallowed(parsedOut.text, outScalars, c, skipBlocks, false);
    if (mergedCount > outCount) return false;
  }
  return true;
}

export function patchTogether(
  merged: string,
  sourceBase: string,
  spec: BaseDocumentSpec,
  concurrent?: ReadonlyMap<string, readonly ScalarMvEntry[]>,
  legacyPaths?: ReadonlySet<string>,
  isPreHeader?: PreHeaderOriginCheck,
  allMv?: ReadonlyMap<string, readonly ScalarMvEntry[]>,
): string {
  const effective = keepMergedIfConcurrent(merged, sourceBase, spec, concurrent, legacyPaths);
  let out = patchBaseSpec(merged, effective);
  if (out === merged || merged === sourceBase) return out;
  out = rescueBlockComments(merged, out, effective, isPreHeader, allMv ?? concurrent);
  const alone = patchBaseSpec(sourceBase, effective);
  const readableMerged = isReadableBase(merged);
  const keepsAlone = readableMerged
    ? keepsSurvivingAloneComments(alone, sourceBase, merged, out, allMv ?? concurrent, isPreHeader)
    : keepsComments(alone, out);
  const keepsOut = readableMerged ? keepsRealCommentsIn(out, merged) : keepsComments(out, merged);
  return keepsAlone && keepsOut ? out : alone;
}

function findSeqDashAnchor(source: string, valStart: number, floor: number): number {
  let i = valStart - 1;
  while (i >= floor) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i -= 1;
      continue;
    }
    const lineStart = Math.max(floor, source.lastIndexOf("\n", i) + 1);
    const cm = /(?:^|[ \t])#/.exec(source.slice(lineStart, i + 1));
    if (cm) {
      const hashOffset = lineStart + cm.index + cm[0].length - 1;
      if (hashOffset <= i) {
        i = hashOffset - 1;
        continue;
      }
    }
    if (ch === "-" && (i === 0 || /[ \t\r\n]/.test(source[i - 1]!))) return i;
    return -1;
  }
  return -1;
}

function isNonBlockScalarValue(node: unknown): boolean {
  return (
    isScalar(node) &&
    node.type !== "BLOCK_LITERAL" &&
    node.type !== "BLOCK_FOLDED" &&
    node.value !== null &&
    node.value !== undefined
  );
}

function blockIndentOf(text: string, start: number, end: number): number {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const keyLine = text.slice(lineStart, start);
  let indent = keyLine.length - keyLine.trimStart().length + 1;
  const nl = text.indexOf("\n", start);
  const headerEnd = nl >= 0 && nl < end ? nl + 1 : end;
  if (headerEnd < end) {
    const bodyRaw = text.slice(headerEnd, end).replace(/[\r\n]+$/, "");
    for (const line of bodyRaw.split("\n")) {
      const t = line.trimStart();
      if (t.length > 0) {
        indent = line.length - t.length;
        break;
      }
    }
  }
  return indent;
}

function makeRawBlockRange(
  source: string,
  normText: string,
  normStart: number,
  normEnd: number,
  mapOff: (offset: number) => number,
  keyHash: number,
): BlockRange {
  const start = mapOff(normStart);
  const rawEnd = mapOff(normEnd);
  const contentEnd = trimTrailingBlankLines(source, start, rawEnd);
  let end = rawEnd;
  while (end < source.length) {
    const nl = source.indexOf("\n", end);
    const lineEnd = nl >= 0 ? nl + 1 : source.length;
    if (lineEnd <= end || !/^[ \t]*\r?\n?$/.test(source.slice(end, lineEnd))) break;
    end = lineEnd;
  }
  return { start, contentEnd, end, indent: blockIndentOf(normText, normStart, normEnd), keyHash };
}

function collectRawScalars(
  node: unknown,
  source: string,
  normText: string,
  mapOff: (offset: number) => number,
  segments: readonly (string | null)[],
  inFilters: boolean,
  includeNonBlock: boolean,
  blocks: BlockRange[],
  nonBlockScalars: Array<{ entryStart: number; start: number; end: number; keyHash: number }>,
  depth = 0,
): void {
  if (depth > 40 || node === null || node === undefined || isAlias(node)) return;
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const keyStr = scalarKeyOf(pair.key);
      const isBadViewsStar = keyStr === "*" && segments.length === 1 && segments[0] === "views";
      const seg = isBadViewsStar
        ? null
        : inFilters && (keyStr === "and" || keyStr === "or" || keyStr === "not")
          ? "*"
          : keyStr;
      const childSegs = [...segments, seg];
      const childInFilters =
        inFilters || (keyStr === "filters" && (segments.length === 0 || (segments.length === 2 && segments[0] === "views" && segments[1] === "*")));
      const val = pair.value;
      if (isScalar(val) && val.range) {
        const keyHash = scalarPathHash(childSegs);
        if (val.type === "BLOCK_LITERAL" || val.type === "BLOCK_FOLDED") {
          blocks.push(makeRawBlockRange(source, normText, val.range[0], val.range[1], mapOff, keyHash));
        } else if (includeNonBlock && isNonBlockScalarValue(val)) {
          const key = pair.key;
          const keyStart = isScalar(key) && key.range ? mapOff(key.range[0]) : -1;
          const keyEnd = isScalar(key) && key.range ? mapOff(key.range[1]) : -1;
          const start = mapOff(val.range[0]);
          const end = mapOff(val.range[1]);
          const colon = keyEnd >= 0 ? source.indexOf(":", keyEnd) : -1;
          if (colon >= 0 && colon < start && start < end) {
            const lineStart = keyStart >= 0 ? source.lastIndexOf("\n", keyStart - 1) + 1 : -1;
            const entryStart =
              keyStart >= 0 ? (/^[ \t]*$/.test(source.slice(lineStart, keyStart)) ? lineStart : keyStart) : colon + 1;
            nonBlockScalars.push({ entryStart, start, end, keyHash });
          }
        }
      } else {
        collectRawScalars(val, source, normText, mapOff, childSegs, childInFilters, includeNonBlock, blocks, nonBlockScalars, depth + 1);
      }
    }
    return;
  }
  if (isSeq(node)) {
    let floor = node.range ? mapOff(node.range[0]) : 0;
    const childSegs = [...segments, "*"];
    const keyHash = scalarPathHash(childSegs);
    for (const item of node.items) {
      if (isScalar(item) && item.range) {
        const start = mapOff(item.range[0]);
        const end = mapOff(item.range[1]);
        if (item.type === "BLOCK_LITERAL" || item.type === "BLOCK_FOLDED") {
          blocks.push(makeRawBlockRange(source, normText, item.range[0], item.range[1], mapOff, keyHash));
        } else if (includeNonBlock && isNonBlockScalarValue(item) && start < end) {
          const dash = findSeqDashAnchor(source, start, floor);
          if (dash >= 0) nonBlockScalars.push({ entryStart: dash + 1, start, end, keyHash });
        }
        floor = end;
      } else {
        collectRawScalars(item, source, normText, mapOff, childSegs, inFilters, includeNonBlock, blocks, nonBlockScalars, depth + 1);
        const itemRange = (item as { range?: readonly number[] } | null)?.range;
        if (itemRange && typeof itemRange[1] === "number") floor = mapOff(itemRange[1]);
      }
    }
  }
}

export function collectRawScalarInfo(
  source: string,
  includeNonBlock = true,
): {
  blocks: BlockRange[];
  nonBlockScalars: Array<{ entryStart: number; start: number; end: number; keyHash: number }>;
} | null {
  const parsed = parseBaseDocumentDoc(source);
  if (!parsed.ok) return null;
  let normToRaw: number[] | null = null;
  if (source.startsWith("\uFEFF") || source.includes("\r")) {
    normToRaw = [];
    let prevCr = false;
    for (let i = 0; i < source.length; i++) {
      const ch = source[i]!;
      if (i === 0 && ch === "\uFEFF") continue;
      if (ch === "\n" && prevCr) {
        prevCr = false;
        continue;
      }
      prevCr = ch === "\r";
      normToRaw.push(i);
    }
    normToRaw.push(source.length);
  }
  const mapOff = (offset: number): number => (normToRaw ? (normToRaw[offset] ?? source.length) : offset);
  const blocks: BlockRange[] = [];
  const nonBlockScalars: Array<{ entryStart: number; start: number; end: number; keyHash: number }> = [];
  if (parsed.doc) {
    collectRawScalars(parsed.doc.contents, source, parsed.text, mapOff, [], false, includeNonBlock, blocks, nonBlockScalars);
  }
  blocks.sort((a, b) => a.start - b.start);
  return { blocks, nonBlockScalars };
}

const EMPTY_BLOCK_RANGES: readonly BlockRange[] = [];
const cachedBlockRanges = new Map<string, readonly BlockRange[] | null>();

export function collectRawBlockRanges(source: string): readonly BlockRange[] | null {
  if (!source.includes("|") && !source.includes(">")) return EMPTY_BLOCK_RANGES;
  const known = cachedBlockRanges.get(source);
  if (known !== undefined) return known;
  const result: readonly BlockRange[] | null = collectRawScalarInfo(source, false)?.blocks ?? null;
  cachedBlockRanges.set(source, result);
  if (cachedBlockRanges.size > REMEMBERED) cachedBlockRanges.delete(cachedBlockRanges.keys().next().value!);
  return result;
}

export function encodeSeedBlocks(source: string): string {
  const blocks = collectRawBlockRanges(source);
  return blocks ? encodeBlockRangeList(blocks) : "[]";
}

export function encodeSeedNewlines(source: string): string {
  return encodeNumberList(collectNewlineOffsets(source));
}

export function scalarWasUnwrappedBefore(
  beforeRaw: string | null,
  rawText: string,
  curBlocks: readonly BlockRange[],
  keyHash: number | undefined,
  sc?: { start: number; end: number },
): boolean {
  if (beforeRaw === null) return false;
  if (sc !== undefined) {
    const prevInfo = collectRawScalarInfo(beforeRaw, true);
    if (!prevInfo) return false;
    const scVal = rawText.slice(sc.start, sc.end);
    return prevInfo.nonBlockScalars.some(
      (n) => ((keyHash ?? 0) === 0 || n.keyHash === keyHash) && beforeRaw.slice(n.start, n.end) === scVal,
    );
  }
  const prevBlocks = collectRawBlockRanges(beforeRaw);
  if (!prevBlocks || prevBlocks.length === 0) return true;
  const curTexts: string[] = [];
  for (const b of curBlocks) {
    if ((keyHash ?? 0) === 0 || b.keyHash === keyHash) curTexts.push(rawText.slice(b.start, b.contentEnd ?? b.end));
  }
  for (const b of prevBlocks) {
    if ((keyHash ?? 0) !== 0 && b.keyHash !== keyHash) continue;
    const at = curTexts.indexOf(beforeRaw.slice(b.start, b.contentEnd ?? b.end));
    if (at < 0) return false;
    curTexts.splice(at, 1);
  }
  return true;
}

function rescueBlockComments(
  merged: string,
  patched: string,
  effective: BaseDocumentSpec,
  isPreHeader?: PreHeaderOriginCheck,
  mvEntries?: ReadonlyMap<string, readonly ScalarMvEntry[]>,
): string {
  if (!isPreHeader) return patched;
  const parsedMerged = parseBaseDocumentDoc(merged);
  const parsedPatched = parseBaseDocumentDoc(patched);
  if (!parsedMerged.ok || !parsedPatched.ok) return patched;
  const mergedComments = docComments(parsedMerged.doc, parsedMerged.text, false);
  const patchedComments = docComments(parsedPatched.doc, parsedPatched.text, false);
  const missing = new Map<string, number>();
  for (const comment of mergedComments) missing.set(comment, (missing.get(comment) ?? 0) + 1);
  for (const comment of patchedComments) {
    const n = missing.get(comment) ?? 0;
    if (n <= 1) missing.delete(comment);
    else missing.set(comment, n - 1);
  }
  if (missing.size === 0) return patched;
  const blocks = collectAstScalars(parsedMerged.doc, parsedMerged.text).filter((e) => e.block);
  if (blocks.length === 0) return patched;
  const blockRanges: BlockRange[] = blocks.map((b) => ({
    start: b.start,
    contentEnd: trimTrailingBlankLines(parsedMerged.text, b.start, b.end),
    end: b.end,
    indent: b.indent,
  }));
  const effectiveS = collectSpecScalars(effective);
  const mergedViewToEff = matchViewConfigs(effective.views, parsedMerged.spec.views);
  const rescued: string[] = [];
  for (const entry of blocks) {
    const aligned = alignViewPath(entry.path, mergedViewToEff, parsedMerged.spec.views, effective.views);
    const effectiveVal = aligned !== null ? (effectiveS.get(aligned) ?? effectiveS.get(`${aligned}\0property`)) : undefined;
    if (effectiveVal === entry.value) continue;
    const mvList = aligned !== null ? mvEntries?.get(aligned) : undefined;
    const rawBody = entry.contentLines.map((l) => l.text).join("\n");
    const commentBudget = new Map<string, number>();
    const takeComment = (comment: string, missingKey = comment, allowConsumed = false): boolean => {
      const need = allowConsumed ? 0 : (missing.get(missingKey) ?? 0);
      if (need <= 0 && !allowConsumed) return false;
      let left = commentBudget.get(comment);
      if (left === undefined) {
        let mvAllowed = 0;
        if (mvList) for (const item of mvList) mvAllowed += countTextHits(item.next, comment);
        const valAllowed = effectiveVal !== undefined ? Math.max(mvAllowed, countTextHits(effectiveVal, comment)) : mvAllowed;
        left = Math.max(0, countTextHits(rawBody, comment) - valAllowed);
      }
      if (left <= 0) return false;
      commentBudget.set(comment, left - 1);
      if (need > 0) {
        if (need <= 1) missing.delete(missingKey);
        else missing.set(missingKey, need - 1);
      }
      rescued.push(comment);
      return true;
    };
    const rescuePrefixCuts = (
      slice: string,
      fromOffset: number,
      indent: number,
      mode: true | "coherent-end",
      fullComment: string,
      allowConsumed: boolean,
    ): number => {
      for (let cut = slice.length; cut > 1; ) {
        const sp = slice.lastIndexOf(" ", cut - 1);
        const tb = slice.lastIndexOf("\t", cut - 1);
        cut = Math.max(sp, tb);
        if (cut <= 1) break;
        while (cut > 1 && (slice[cut - 1] === " " || slice[cut - 1] === "\t")) cut -= 1;
        const prefix = slice.slice(0, cut);
        if (
          prefix.length > 1 &&
          isPreHeader(fromOffset, fromOffset + prefix.length, entry.start, entry.headerEnd, indent, blockRanges, mode) &&
          takeComment(prefix, fullComment, allowConsumed)
        ) {
          return prefix.length;
        }
      }
      return 0;
    };
    for (const line of entry.contentLines) {
      const trimmed = line.text.trimStart();
      if (trimmed === "") continue;
      const indent = line.text.length - trimmed.length;
      let fullComment: string | null = null;
      let suffixFrom = 0;
      let consumedFullOnLine = false;
      if (trimmed.startsWith("#")) {
        fullComment = trimmed;
        suffixFrom = indent + 1;
        const from = line.start + indent;
        if (isPreHeader(from, line.end, entry.start, entry.headerEnd, indent, blockRanges) && takeComment(trimmed)) {
          continue;
        }
        const rescuedLen = rescuePrefixCuts(trimmed, from, indent, true, fullComment, false);
        if (rescuedLen > 0) {
          consumedFullOnLine = true;
          suffixFrom = indent + rescuedLen;
        }
      }
      for (let pos = suffixFrom; (pos = line.text.indexOf("#", pos)) >= 0; ) {
        if (pos === 0 || (line.text[pos - 1] !== " " && line.text[pos - 1] !== "\t")) {
          pos += 1;
          continue;
        }
        const tail = line.text.slice(pos);
        if (fullComment === null) fullComment = tail;
        if (isPreHeader(line.start + pos, line.end, entry.start, entry.headerEnd, indent, blockRanges, "coherent")) {
          if (takeComment(tail, fullComment, consumedFullOnLine)) break;
        }
        const rescuedLen = rescuePrefixCuts(tail, line.start + pos, indent, "coherent-end", fullComment, consumedFullOnLine);
        if (rescuedLen > 0) consumedFullOnLine = true;
        pos += rescuedLen > 0 ? rescuedLen : 1;
      }
    }
  }
  if (rescued.length === 0) return patched;
  const eol = patched.includes("\r\n") ? "\r\n" : "\n";
  const base = patched === "" || patched.endsWith("\n") ? patched : `${patched}${eol}`;
  const candidate = `${base}${rescued.join(eol)}${eol}`;
  const reparsed = parseBaseDocument(candidate);
  if (!reparsed.ok) return patched;
  const reparsedS = collectSpecScalars(reparsed.spec);
  if (reparsedS.size !== effectiveS.size) return patched;
  for (const [k, v] of effectiveS) if (reparsedS.get(k) !== v) return patched;
  return candidate;
}
