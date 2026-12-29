import {
  isCollection,
  Document,
  YAMLMap,
  YAMLSeq,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  type Pair,
} from "yaml";
import { applyBaseEdit, baseView, writtenLike } from "./base";
import { keepEndComments } from "./base-end-comments";
import {
  filterNodeToYamlData,
  viewConfigToYamlData,
  type BaseCalendarRange,
  type BaseTimelineScale,
  type BaseChartType,
  type BaseChartSummary,
  type BaseGroupLists,
  type BaseDocumentSpec,
  type BaseFilterNode,
  type BaseGroupBy,
  type BasePropertyConfig,
  type BaseSortRule,
  type BaseViewConfig,
  type BaseViewType,
} from "./base-schema";
import { emptyDocComments, handCommentsDown, handDownFrom, handDownViews, inlineEmptyFlow, liftViewsTailComments, matchSeqItems, removeSetting, rescueRemovedSeqItemComments, setViewFilters, setViewList, viewsTailEnd, yamlComments } from "./base-patch-filters";
import { createSaidNotes } from "./base-patch-notes";

export interface BaseViewPatch {
  type?: BaseViewType;
  name?: string;
  filters?: BaseFilterNode | null;
  order?: string[] | null;
  sort?: BaseSortRule[] | null;
  groupBy?: BaseGroupBy | null;
  groupOrder?: Array<string | number | boolean | null> | null;
  subGroupBy?: BaseGroupBy | null;
  groupLists?: BaseGroupLists | null;
  limit?: number | null;
  summaries?: Record<string, string> | null;
  image?: string | null;
  imageAspectRatio?: number | null;
  imageFit?: string | null;
  cardSize?: number | null;
  dateProperty?: string | null;
  endDateProperty?: string | null;
  milestoneProperty?: string | null;
  defaultRange?: BaseCalendarRange | null;
  timelineScale?: BaseTimelineScale | null;
  chartType?: BaseChartType | null;
  chartValue?: string | null;
  chartSummary?: BaseChartSummary | null;
  coordinates?: string | null;
  markerIcon?: string | null;
  markerColor?: string | null;
  defaultZoom?: number | null;
  columnSize?: Record<string, unknown> | null;
  rowHeight?: string | null;
  extra?: Record<string, unknown>;
}

export interface BaseDocumentPatch {
  filters?: BaseFilterNode | null;
  formulas?: Record<string, string | null>;
  properties?: Record<string, BasePropertyConfig | null>;
  summaries?: Record<string, string | null>;
}

const BLOCKED_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

function isSafeKey(key: string): boolean {
  return !BLOCKED_KEYS.has(key);
}

function keyNameOf(key: unknown): string | null {
  if (isScalar<string>(key)) return key.value === null || key.value === undefined ? null : String(key.value);
  if (typeof key === "string" || typeof key === "number" || typeof key === "boolean") return String(key);
  return null;
}

function stableNodeValue(node: unknown): unknown {
  if (node === null || node === undefined) return null;
  if (isScalar(node)) return node.value ?? null;
  if (isSeq(node)) return node.items.map(stableNodeValue);
  if (isMap(node)) {
    const out: Record<string, unknown> = {};
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const k = keyNameOf(pair.key);
      if (k !== null && isSafeKey(k)) out[k] = stableNodeValue(pair.value);
    }
    return out;
  }
  if (isNode(node)) return node.toJSON();
  if (Array.isArray(node)) return node.map(stableNodeValue);
  if (typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (isSafeKey(k)) out[k] = stableNodeValue(v);
    }
    return out;
  }
  return node;
}

function pairSignature(pair: Pair): string {
  return JSON.stringify([keyNameOf(pair.key), stableNodeValue(pair.value)]);
}

function nodeSignature(node: unknown): string {
  return JSON.stringify(stableNodeValue(node));
}

interface TopFieldSlice {
  pair: Pair;
  key: string;
  says: string;
  bytes: string;
}

interface SeqItemSlice {
  node: unknown;
  says: string;
  bytes: string;
}

interface MapEntrySlice {
  pair: Pair;
  key: string;
  says: string;
  bytes: string;
}

function topFieldStarts(text: string, doc: Document): number[] | null {
  const map = doc.contents;
  if (!isMap(map) || map.flow || map.items.length === 0) return null;
  const starts: number[] = [];
  for (const pair of map.items) {
    const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
    if (keyStart === undefined || text.lastIndexOf("\n", keyStart - 1) + 1 !== keyStart) return null;
    let start = keyStart;
    while (start > 0) {
      const above = start <= 1 ? 0 : text.lastIndexOf("\n", start - 2) + 1;
      const line = text.slice(above, start - 1);
      if (line.trim() !== "" && !line.trimStart().startsWith("#")) break;
      start = above;
    }
    starts.push(starts.length === 0 ? 0 : start);
  }
  return starts;
}

function sliceByStarts(text: string, starts: number[], endOffset: number): string[] {
  return starts.map((from, i) => text.slice(from, starts[i + 1] ?? endOffset));
}

function captureTopFields(text: string, doc: Document): TopFieldSlice[] | null {
  const starts = topFieldStarts(text, doc);
  if (!starts || !isMap(doc.contents)) return null;
  const trimmedEnd = text.replace(/\n+$/, "").length;
  const limit = trimmedEnd === 0 ? text.length : Math.min(text.length, trimmedEnd + 1);
  const pieces = sliceByStarts(text, starts, limit);
  return doc.contents.items.map((pair, i) => ({
    pair,
    key: isScalar(pair.key) ? String(pair.key.value) : "",
    says: pairSignature(pair),
    bytes: pieces[i]!,
  }));
}

function seqItemStarts(text: string, seq: YAMLSeq, sectionStart: number, sectionEnd: number): number[] | null {
  if (seq.flow || seq.items.length === 0) return null;
  const starts: number[] = [];
  for (const item of seq.items) {
    const rangeStart = isNode(item) ? item.range?.[0] : undefined;
    if (rangeStart === undefined) return null;
    const lineStart = text.lastIndexOf("\n", rangeStart - 1) + 1;
    const prefix = text.slice(lineStart, rangeStart);
    if (!/^[ \t]*-[ \t]*$/.test(prefix)) return null;
    let start = lineStart;
    while (start > sectionStart) {
      const above = start <= 1 ? 0 : text.lastIndexOf("\n", start - 2) + 1;
      if (above < sectionStart) break;
      const line = text.slice(above, start - 1);
      if (line.trim() !== "" && !line.trimStart().startsWith("#")) break;
      start = above;
    }
    if (start < sectionStart || start > sectionEnd) return null;
    starts.push(start);
  }
  return starts;
}

function captureSeqItems(text: string, seq: YAMLSeq, sectionStart: number, sectionEnd: number): { prefix: string; items: SeqItemSlice[] } | null {
  const starts = seqItemStarts(text, seq, sectionStart, sectionEnd);
  if (!starts || starts.length === 0) return null;
  const pieces = sliceByStarts(text, starts, sectionEnd);
  return {
    prefix: text.slice(sectionStart, starts[0]),
    items: seq.items.map((node, i) => ({
      node,
      says: nodeSignature(node),
      bytes: pieces[i]!,
    })),
  };
}

function blockMapEntryStarts(text: string, map: YAMLMap, blockStart: number, blockEnd: number): number[] | null {
  if (map.flow || map.items.length === 0) return null;
  const starts: number[] = [];
  for (let i = 0; i < map.items.length; i++) {
    const pair = map.items[i]!;
    const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
    if (keyStart === undefined || keyStart < blockStart || keyStart > blockEnd) return null;
    if (i === 0) {
      starts.push(blockStart);
      continue;
    }
    const lineStart = text.lastIndexOf("\n", keyStart - 1) + 1;
    const indent = text.slice(lineStart, keyStart);
    if (!/^[ \t]+$/.test(indent)) return null;
    let start = lineStart;
    while (start > blockStart) {
      const above = start <= 1 ? 0 : text.lastIndexOf("\n", start - 2) + 1;
      if (above < blockStart) break;
      const line = text.slice(above, start - 1);
      if (line.trim() !== "" && !line.trimStart().startsWith("#")) break;
      start = above;
    }
    starts.push(start);
  }
  return starts;
}

function captureMapEntries(text: string, map: YAMLMap, blockStart: number, blockEnd: number): MapEntrySlice[] | null {
  const starts = blockMapEntryStarts(text, map, blockStart, blockEnd);
  if (!starts) return null;
  const pieces = sliceByStarts(text, starts, blockEnd);
  return map.items.map((pair, i) => ({
    pair,
    key: isScalar(pair.key) ? String(pair.key.value) : "",
    says: pairSignature(pair),
    bytes: pieces[i]!,
  }));
}

function semanticMeaning(text: string): string | null {
  try {
    const doc = parseDocument(text);
    if (doc.errors.length > 0) return null;
    return JSON.stringify(stableNodeValue(doc.contents));
  } catch {
    return null;
  }
}

interface CapturedViewsSnapshot {
  prefix: string;
  suffix: string;
  items: SeqItemSlice[];
  dashIndent: string | null;
  mapEntries: Map<YAMLMap, { entries: MapEntrySlice[]; continuationIndent: string | null }>;
}

function captureViewsSnapshot(
  text: string,
  seq: YAMLSeq,
  sectionStart: number,
  sectionEnd: number,
): CapturedViewsSnapshot | null {
  const starts = seqItemStarts(text, seq, sectionStart, sectionEnd);
  const firstStart = starts?.[0];
  const lastStart = starts?.at(-1);
  if (!starts || firstStart === undefined || lastStart === undefined) return null;
  const dashIndent = detectSeqDashIndent(text.slice(firstStart, starts[1] ?? sectionEnd));
  const itemsEnd = viewsTailEnd(text, lastStart, sectionEnd, dashIndent, seq.items.at(-1));
  const captured = captureSeqItems(text, seq, sectionStart, itemsEnd);
  if (!captured) return null;
  const mapEntries = new Map<YAMLMap, { entries: MapEntrySlice[]; continuationIndent: string | null }>();
  for (let i = 0; i < seq.items.length; i++) {
    const node = seq.items[i];
    if (!isMap(node)) continue;
    const itemStart = starts[i]!;
    const itemEnd = starts[i + 1] ?? itemsEnd;
    const entries = captureMapEntries(text, node, itemStart, itemEnd);
    if (entries) {
      mapEntries.set(node, {
        entries,
        continuationIndent: detectViewContinuationIndent(text, itemStart, itemEnd),
      });
    }
  }
  return {
    prefix: captured.prefix,
    suffix: text.slice(itemsEnd, sectionEnd),
    items: captured.items,
    dashIndent,
    mapEntries,
  };
}

function spliceViewMapPiece(
  origSnapshot: { entries: MapEntrySlice[]; continuationIndent: string | null },
  writtenMap: YAMLMap,
  writtenText: string,
  writtenStart: number,
  writtenEnd: number,
  mutatedMap: YAMLMap,
  before: string,
): string | null {
  const writtenEntries = captureMapEntries(writtenText, writtenMap, writtenStart, writtenEnd);
  if (!writtenEntries) return null;
  if (writtenEntries.length !== mutatedMap.items.length) return null;
  const byPair = new Map(origSnapshot.entries.map((entry) => [entry.pair, entry]));
  const firstOrigIndent = origSnapshot.continuationIndent;
  const firstWrittenIndent = detectViewContinuationIndent(writtenText, writtenStart, writtenEnd);
  const said = createSaidNotes(before);
  const merged = writtenEntries.map((entry, idx) => {
    const mutatedPair = mutatedMap.items[idx]!;
    const was = byPair.get(mutatedPair);
    if (was && was.says === pairSignature(mutatedPair)) return said.keep(was.bytes, entry.bytes);
    const bytes = was ? entry.bytes : said.once(entry.bytes);
    if (idx > 0 && firstOrigIndent && firstWrittenIndent && firstOrigIndent !== firstWrittenIndent) {
      return reindentBlock(bytes, firstWrittenIndent, firstOrigIndent);
    }
    return bytes;
  });
  return merged.map((piece) => (piece.endsWith("\n") ? piece : `${piece}\n`)).join("");
}

function detectViewContinuationIndent(text: string, start: number, end: number): string | null {
  const slice = text.slice(start, end);
  const lines = slice.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^([ \t]+)/.exec(line);
    if (match) return match[1]!;
  }
  return null;
}

function reindentBlock(block: string, fromIndent: string, toIndent: string): string {
  return block
    .split("\n")
    .map((line) => (line.startsWith(fromIndent) ? toIndent + line.slice(fromIndent.length) : line))
    .join("\n");
}

function spliceViewsFieldPiece(
  origSnapshot: CapturedViewsSnapshot,
  writtenText: string,
  writtenViewsStart: number,
  writtenViewsEnd: number,
  writtenViewsSeq: YAMLSeq,
  mutatedViewsSeq: YAMLSeq,
): string | null {
  const writtenStarts = seqItemStarts(writtenText, writtenViewsSeq, writtenViewsStart, writtenViewsEnd);
  const firstWrittenStart = writtenStarts?.[0];
  const lastWrittenStart = writtenStarts?.at(-1);
  if (!writtenStarts || firstWrittenStart === undefined || lastWrittenStart === undefined) return null;
  const origItemIndent = origSnapshot.dashIndent;
  const writtenItemIndent = detectSeqDashIndent(writtenText.slice(firstWrittenStart, writtenStarts[1] ?? writtenViewsEnd));
  const writtenItemsEnd = origSnapshot.suffix
    ? viewsTailEnd(writtenText, lastWrittenStart, writtenViewsEnd, writtenItemIndent, writtenViewsSeq.items.at(-1))
    : writtenViewsEnd;
  const writtenCaptured = captureSeqItems(writtenText, writtenViewsSeq, writtenViewsStart, writtenItemsEnd);
  if (!writtenCaptured || writtenCaptured.items.length !== mutatedViewsSeq.items.length) return null;

  const byNode = new Map<unknown, SeqItemSlice>();
  for (const slice of origSnapshot.items) byNode.set(slice.node, slice);

  const said = createSaidNotes(origSnapshot.prefix);
  const pieces = writtenCaptured.items.map((wItem, idx) => {
    const mutatedNode = mutatedViewsSeq.items[idx];
    const was = byNode.get(mutatedNode);
    if (was) {
      if (was.says === nodeSignature(mutatedNode)) return said.keep(was.bytes, wItem.bytes);
      if (isMap(was.node) && isMap(wItem.node) && isMap(mutatedNode)) {
        const mapSnapshot = origSnapshot.mapEntries.get(was.node);
        if (mapSnapshot) {
          const wStart = writtenStarts[idx]!;
          const wEnd = writtenStarts[idx + 1] ?? writtenItemsEnd;
          const patchedMap = spliceViewMapPiece(
            mapSnapshot,
            wItem.node,
            writtenText,
            wStart,
            wEnd,
            mutatedNode,
            origSnapshot.prefix,
          );
          if (patchedMap !== null) return said.keep(patchedMap, wItem.bytes);
        }
      }
    }
    const bytes = was ? wItem.bytes : said.once(wItem.bytes);
    if (origItemIndent !== null && writtenItemIndent !== null && origItemIndent !== writtenItemIndent) {
      return reindentBlock(bytes, writtenItemIndent, origItemIndent);
    }
    return bytes;
  });
  const writtenSuffix = writtenText.slice(writtenItemsEnd, writtenViewsEnd);
  const suffixNotes = (text: string): string => yamlComments(text).map((comment) => comment.text).join("\n");
  const tail = origSnapshot.suffix && suffixNotes(writtenSuffix) === suffixNotes(origSnapshot.suffix) ? origSnapshot.suffix : writtenSuffix;
  return origSnapshot.prefix + pieces.map((piece) => (piece.endsWith("\n") ? piece : `${piece}\n`)).join("") + tail;
}

function detectSeqDashIndent(itemText: string): string | null {
  for (const line of itemText.split("\n")) {
    const match = /^([ \t]*)-/.exec(line);
    if (match) return match[1]!;
  }
  return null;
}

function trailingNewlineCount(text: string): number {
  return text.length - text.replace(/\n+$/, "").length;
}

function restoreTrailingNewlines(candidate: string, originalShown: string): string {
  const body = candidate.replace(/\n+$/, "");
  if (body === "") return "";
  if (originalShown.trim() === "") return `${body}\n`;
  const count = trailingNewlineCount(originalShown);
  return body + "\n".repeat(count);
}

function preserveUntouchedBytes(
  originalShown: string,
  origFields: TopFieldSlice[] | null,
  origViewsSnapshot: CapturedViewsSnapshot | null,
  mutatedDoc: Document,
  written: string,
): string {
  const expectedMeaning = semanticMeaning(written);
  if (!origFields || !isMap(mutatedDoc.contents)) {
    return restoreTrailingNewlines(written, originalShown);
  }
  const again = parseDocument(written);
  if (again.errors.length > 0 || !isMap(again.contents)) {
    return restoreTrailingNewlines(written, originalShown);
  }
  const writtenStarts = topFieldStarts(written, again);
  if (!writtenStarts || writtenStarts.length !== mutatedDoc.contents.items.length) {
    return restoreTrailingNewlines(written, originalShown);
  }
  const writtenLimit = Math.min(written.length, written.replace(/\n+$/, "").length + 1);
  const writtenPieces = sliceByStarts(written, writtenStarts, writtenLimit);
  const origByPair = new Map(origFields.map((field) => [field.pair, field]));

  const buildTop = (allowNestedViewsSplice: boolean): string => {
    const said = createSaidNotes();
    const pieces = writtenPieces.map((writtenPiece, idx) => {
      const mutatedPair = (mutatedDoc.contents as YAMLMap).items[idx]!;
      const was = origByPair.get(mutatedPair);
      if (was && was.says === pairSignature(mutatedPair)) {
        return said.keep(was.bytes, writtenPiece);
      }
      if (
        allowNestedViewsSplice &&
        was &&
        was.key === "views" &&
        origViewsSnapshot &&
        isSeq(mutatedPair.value)
      ) {
        const againPair = (again.contents as YAMLMap).items[idx];
        if (againPair && isSeq(againPair.value)) {
          const wStart = writtenStarts[idx]!;
          const wEnd = writtenStarts[idx + 1] ?? writtenLimit;
          const spliced = spliceViewsFieldPiece(
            origViewsSnapshot,
            written,
            wStart,
            wEnd,
            againPair.value,
            mutatedPair.value,
          );
          if (spliced !== null) return said.keep(spliced, writtenPiece);
        }
      }
      return was ? writtenPiece : said.once(writtenPiece);
    });
    return pieces.map((piece) => (piece.endsWith("\n") ? piece : `${piece}\n`)).join("");
  };

  for (const allowNested of [true, false]) {
    const candidate = buildTop(allowNested);
    if (expectedMeaning !== null && semanticMeaning(candidate) === expectedMeaning) {
      return restoreTrailingNewlines(candidate, originalShown);
    }
  }
  return restoreTrailingNewlines(written, originalShown);
}

export function editBaseDocument(raw: string, mutate: (doc: Document.Parsed, root: YAMLMap) => boolean): string {
  const shown = baseView(raw);
  const doc = parseDocument(shown, { keepSourceTokens: true });
  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    throw new Error(`Cannot patch invalid .base YAML: ${first.message}`);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error("Cannot patch .base file whose root is not a YAML mapping.");
  }

  const beforeMeaning = semanticMeaning(shown);
  const origFields = doc.contents ? captureTopFields(shown, doc) : null;
  let origViewsSnapshot: CapturedViewsSnapshot | null = null;
  if (origFields && isMap(doc.contents)) {
    const starts = topFieldStarts(shown, doc);
    if (starts) {
      const trimmedEnd = shown.replace(/\n+$/, "").length;
      const limit = trimmedEnd === 0 ? shown.length : Math.min(shown.length, trimmedEnd + 1);
      for (let i = 0; i < origFields.length; i++) {
        const field = origFields[i]!;
        if (field.key === "views" && isSeq(field.pair.value)) {
          origViewsSnapshot = captureViewsSnapshot(shown, field.pair.value, starts[i]!, starts[i + 1] ?? limit);
          break;
        }
      }
    }
  }

  if (doc.contents === null) {
    const map = new YAMLMap();
    const trimmedCommentOnly = shown.trim().startsWith("#");
    doc.contents = map as unknown as typeof doc.contents;
    const mutated = mutate(doc, map);
    if (!mutated) return raw;
    const written = writtenLike(shown, doc);
    const prefix = trimmedCommentOnly ? (shown.endsWith("\n") ? shown : `${shown}\n`) : "";
    const finalShown = prefix + restoreTrailingNewlines(written, "");
    return applyBaseEdit(raw, finalShown);
  }

  const root = doc.contents as YAMLMap;
  if (origFields) {
    if (origViewsSnapshot?.suffix) liftViewsTailComments(root.get("views", true), origViewsSnapshot.suffix, doc);
    handCommentsDown(root.items);
    handDownViews(root.get("views", true));
  }
  const mutated = mutate(doc, root);
  if (!mutated) return raw;

  const written = root.items.length === 0 ? emptyDocComments(doc, root) : writtenLike(shown, doc);
  if (beforeMeaning !== null && semanticMeaning(written) === beforeMeaning) {
    return raw;
  }

  const finalShown = keepEndComments(shown, preserveUntouchedBytes(shown, origFields, origViewsSnapshot, doc, written));
  return applyBaseEdit(raw, finalShown);
}

export function keepWrittenParts(existing: unknown, next: unknown): void {
  if (isCollection(existing) && isCollection(next) && (existing.items.length > 0 || inlineEmptyFlow(existing))) next.flow = existing.flow;
  if (isScalar(existing) && isScalar(next)) {
    Object.assign(next, { comment: existing.comment, commentBefore: existing.commentBefore });
    if (typeof existing.value === "string" && typeof next.value === "string" && existing.type?.startsWith("QUOTE")) next.type = existing.type;
  } else if (isSeq(existing) && isSeq(next)) {
    Object.assign(next, { comment: existing.comment, commentBefore: existing.commentBefore });
    next.items = matchSeqItems(next.items, existing.items, (item, old) => {
      if (old) keepWrittenParts(old, item);
      return item;
    });
  } else if (isMap(existing) && isMap(next)) {
    Object.assign(next, { comment: existing.comment, commentBefore: existing.commentBefore });
    handCommentsDown(existing.items);
    const keyOf = (key: unknown) => String(isScalar(key) ? key.value : key);
    next.items = next.items.map((pair) => {
      const old = existing.items.find((item) => keyOf(item.key) === keyOf(pair.key));
      if (!old) return pair;
      if (nodeSignature(old.value) === nodeSignature(pair.value)) return old;
      keepWrittenParts(old.value, pair.value);
      pair.key = old.key;
      return pair;
    });
  }
}

function setOrDeleteMapField(doc: Document, map: YAMLMap, key: string, value: unknown): boolean {
  if (value === undefined) return false;
  if (value === null) {
    return removeSetting(map, key, doc);
  }
  const existing = map.get(key, true);
  const nextNode = doc.createNode(value);
  if (existing !== undefined && nodeSignature(existing) === nodeSignature(nextNode)) {
    return false;
  }
  handDownFrom(map, existing);
  keepWrittenParts(existing, nextNode);
  map.set(key, nextNode);
  return true;
}

function editMapInPlace(doc: Document, map: YAMLMap, entry: Record<string, unknown>): boolean {
  let changed = false;
  for (const key of map.items.map((pair) => String(isScalar(pair.key) ? pair.key.value : pair.key))) {
    if (!Object.prototype.hasOwnProperty.call(entry, key) && removeSetting(map, key, doc)) changed = true;
  }
  for (const [key, value] of Object.entries(entry)) {
    if (value !== null && setOrDeleteMapField(doc, map, key, value)) changed = true;
  }
  return changed;
}

function applyViewPatchToMap(doc: Document, map: YAMLMap, patch: BaseViewPatch): boolean {
  let changed = false;
  const apply = (key: string, value: unknown) => {
    if (setOrDeleteMapField(doc, map, key, value)) changed = true;
  };
  const applyList = (key: string, values: readonly unknown[] | null | undefined) => {
    const listed = values ? setViewList(doc, map, key, values) : null;
    if (listed === null) apply(key, values);
    else if (listed) changed = true;
  };
  apply("type", patch.type);
  apply("name", patch.name);
  if (patch.filters === null) apply("filters", null);
  else if (patch.filters !== undefined && setViewFilters(doc, map, filterNodeToYamlData(patch.filters))) changed = true;
  apply("limit", patch.limit);
  if (patch.groupBy !== undefined) {
    apply("groupBy", patch.groupBy === null ? null : { property: patch.groupBy.property, direction: patch.groupBy.direction });
  }
  if (patch.subGroupBy !== undefined) {
    apply("subGroupBy", patch.subGroupBy === null ? null : { property: patch.subGroupBy.property, direction: patch.subGroupBy.direction });
  }
  apply("groupLists", patch.groupLists);
  applyList("groupOrder", patch.groupOrder);
  applyList("order", patch.order);
  if (patch.sort !== undefined) {
    applyList("sort", patch.sort === null ? null : patch.sort.map((s) => ({ property: s.property, direction: s.direction })));
  }
  apply("summaries", patch.summaries);
  apply("image", patch.image);
  apply("imageAspectRatio", patch.imageAspectRatio);
  apply("imageFit", patch.imageFit);
  apply("cardSize", patch.cardSize);
  apply("dateProperty", patch.dateProperty);
  apply("endDateProperty", patch.endDateProperty);
  apply("milestoneProperty", patch.milestoneProperty);
  apply("defaultRange", patch.defaultRange);
  apply("timelineScale", patch.timelineScale);
  apply("chartType", patch.chartType);
  apply("chartValue", patch.chartValue);
  apply("chartSummary", patch.chartSummary);
  apply("coordinates", patch.coordinates);
  apply("markerIcon", patch.markerIcon);
  apply("markerColor", patch.markerColor);
  apply("defaultZoom", patch.defaultZoom);
  const sizes = map.get("columnSize", true);
  if (patch.columnSize && isMap(sizes)) {
    for (const [k, v] of Object.entries(patch.columnSize)) {
      if (!isSafeKey(k)) continue;
      const node = sizes.get(k, true);
      if (isScalar(node) && typeof v === "number") {
        if (node.value !== v) changed = true;
        node.value = v;
      } else if (setOrDeleteMapField(doc, sizes, k, v)) changed = true;
    }
    if (sizes.items.length === 0) removeSetting(map, "columnSize", doc);
  } else apply("columnSize", patch.columnSize);
  apply("rowHeight", patch.rowHeight);
  if (patch.extra) {
    for (const [k, v] of Object.entries(patch.extra)) {
      if (!isSafeKey(k)) continue;
      apply(k, v);
    }
  }
  return changed;
}

export function patchBaseFilters(raw: string, filters: BaseFilterNode | null): string {
  return editBaseDocument(raw, (doc, root) =>
    filters === null ? removeSetting(root, "filters", doc) : setViewFilters(doc, root, filterNodeToYamlData(filters)),
  );
}

export function patchBaseView(raw: string, viewIndex: number, patch: BaseViewPatch): string {
  if (!Number.isInteger(viewIndex) || viewIndex < 0) {
    throw new RangeError(`Invalid view index: ${viewIndex}`);
  }
  return editBaseDocument(raw, (doc, root) => {
    const views = root.get("views", true);
    if (!isSeq(views) || viewIndex >= views.items.length) {
      throw new RangeError(`View index ${viewIndex} is out of bounds.`);
    }
    const target = views.items[viewIndex];
    if (!isMap(target)) {
      throw new Error(`View at index ${viewIndex} is not a YAML mapping.`);
    }
    return applyViewPatchToMap(doc, target, patch);
  });
}

const OPTIONAL_VIEW_KEYS = [
  "filters",
  "order",
  "sort",
  "groupBy",
  "groupOrder",
  "subGroupBy",
  "groupLists",
  "limit",
  "summaries",
  "image",
  "imageAspectRatio",
  "imageFit",
  "cardSize",
  "dateProperty",
  "endDateProperty",
  "milestoneProperty",
  "defaultRange",
  "timelineScale",
  "chartType",
  "chartValue",
  "chartSummary",
  "coordinates",
  "markerIcon",
  "markerColor",
  "defaultZoom",
  "columnSize",
  "rowHeight",
] as const;

function findViewIndexInSeq(
  seq: YAMLSeq,
  viewName: string,
  options?: { index?: number; matchByName?: boolean },
): number {
  if (options?.index !== undefined) {
    return Number.isInteger(options.index) && options.index >= 0 && options.index < seq.items.length
      ? options.index
      : -1;
  }
  if (options?.matchByName !== false) {
    const needle = viewName.trim().toLowerCase();
    return seq.items.findIndex(
      (item) =>
        isMap(item) &&
        isScalar(item.get("name", true)) &&
        String((item.get("name", true) as { value: unknown }).value).trim().toLowerCase() === needle,
    );
  }
  return -1;
}

type BaseViewUpsertInput = BaseViewConfig | (BaseViewPatch & { type: BaseViewType; name: string });

function buildNewViewPayload(view: BaseViewUpsertInput): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: view.type,
    name: view.name,
  };
  if (view.filters !== undefined && view.filters !== null) out.filters = filterNodeToYamlData(view.filters);
  if (view.limit !== undefined && view.limit !== null) out.limit = view.limit;
  if (view.groupBy !== undefined && view.groupBy !== null) {
    out.groupBy = { property: view.groupBy.property, direction: view.groupBy.direction };
  }
  if (view.subGroupBy !== undefined && view.subGroupBy !== null) {
    out.subGroupBy = { property: view.subGroupBy.property, direction: view.subGroupBy.direction };
  }
  if (view.groupLists !== undefined && view.groupLists !== null) out.groupLists = view.groupLists;
  if (view.groupOrder !== undefined && view.groupOrder !== null) out.groupOrder = [...view.groupOrder];
  if (view.order !== undefined && view.order !== null) out.order = [...view.order];
  if (view.sort !== undefined && view.sort !== null) {
    out.sort = view.sort.map((s) => ({ property: s.property, direction: s.direction }));
  }
  if (view.summaries !== undefined && view.summaries !== null) out.summaries = { ...view.summaries };
  if (view.image !== undefined && view.image !== null) out.image = view.image;
  if (view.imageAspectRatio !== undefined && view.imageAspectRatio !== null) out.imageAspectRatio = view.imageAspectRatio;
  if (view.imageFit !== undefined && view.imageFit !== null) out.imageFit = view.imageFit;
  if (view.cardSize !== undefined && view.cardSize !== null) out.cardSize = view.cardSize;
  if (view.dateProperty !== undefined && view.dateProperty !== null) out.dateProperty = view.dateProperty;
  if (view.endDateProperty !== undefined && view.endDateProperty !== null) out.endDateProperty = view.endDateProperty;
  if (view.milestoneProperty !== undefined && view.milestoneProperty !== null) out.milestoneProperty = view.milestoneProperty;
  if (view.defaultRange !== undefined && view.defaultRange !== null) out.defaultRange = view.defaultRange;
  if (view.timelineScale !== undefined && view.timelineScale !== null) out.timelineScale = view.timelineScale;
  if (view.chartType !== undefined && view.chartType !== null) out.chartType = view.chartType;
  if (view.chartValue !== undefined && view.chartValue !== null) out.chartValue = view.chartValue;
  if (view.chartSummary !== undefined && view.chartSummary !== null) out.chartSummary = view.chartSummary;
  if (view.coordinates !== undefined && view.coordinates !== null) out.coordinates = view.coordinates;
  if (view.markerIcon !== undefined && view.markerIcon !== null) out.markerIcon = view.markerIcon;
  if (view.markerColor !== undefined && view.markerColor !== null) out.markerColor = view.markerColor;
  if (view.defaultZoom !== undefined && view.defaultZoom !== null) out.defaultZoom = view.defaultZoom;
  if (view.columnSize !== undefined && view.columnSize !== null) out.columnSize = { ...view.columnSize };
  if (view.rowHeight !== undefined && view.rowHeight !== null) out.rowHeight = view.rowHeight;
  if (view.extra) {
    for (const [k, v] of Object.entries(view.extra)) {
      if (isSafeKey(k) && v !== undefined && v !== null && !(k in out)) out[k] = v;
    }
  }
  return out;
}

export function upsertBaseView(
  raw: string,
  view: BaseViewUpsertInput,
  options?: { index?: number; matchByName?: boolean; remove?: boolean; replace?: boolean },
): string {
  return editBaseDocument(raw, (doc, root) => {
    const existingViews = root.get("views", true);
    if (options?.remove === true) {
      if (!isSeq(existingViews)) return false;
      const targetIndex = findViewIndexInSeq(existingViews, view.name, options);
      if (targetIndex < 0) return false;
      const before = [...existingViews.items];
      existingViews.items.splice(targetIndex, 1);
      rescueRemovedSeqItemComments(existingViews, before, doc);
      return true;
    }
    let seq: YAMLSeq;
    if (isSeq(existingViews)) {
      seq = existingViews;
    } else {
      seq = new YAMLSeq();
      root.set("views", seq);
    }
    const targetIndex = findViewIndexInSeq(seq, view.name, options);
    if (targetIndex >= 0) {
      const existing = seq.items[targetIndex];
      if (isMap(existing)) {
        let changed = false;
        if (options?.replace === true) {
          const payload = buildNewViewPayload(view);
          const sizes = existing.get("columnSize", true);
          const wanted = payload.columnSize as Record<string, unknown> | undefined;
          if (isMap(sizes) && wanted) {
            for (const pair of [...sizes.items]) {
              const key = String(isScalar(pair.key) ? pair.key.value : pair.key);
              if (!Object.prototype.hasOwnProperty.call(wanted, key) && removeSetting(sizes, isNode(pair.key) ? pair.key : key, doc)) changed = true;
            }
          }
          for (const optKey of OPTIONAL_VIEW_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(payload, optKey) && removeSetting(existing, optKey, doc)) {
              changed = true;
            }
          }
        }
        if (applyViewPatchToMap(doc, existing, view)) changed = true;
        return changed;
      }
      seq.items[targetIndex] = doc.createNode(buildNewViewPayload(view));
      return true;
    }
    seq.add(doc.createNode(buildNewViewPayload(view)));
    return true;
  });
}

export function patchBaseDocument(raw: string, patch: BaseDocumentPatch): string {
  return editBaseDocument(raw, (doc, root) => {
    let changed = false;
    if (patch.filters !== undefined) {
      const next = patch.filters === null ? null : filterNodeToYamlData(patch.filters);
      if (setOrDeleteMapField(doc, root, "filters", next)) changed = true;
    }
    if (patch.formulas) {
      const existingFormulas = root.get("formulas", true);
      let formulaMap: YAMLMap;
      if (isMap(existingFormulas)) {
        formulaMap = existingFormulas;
      } else {
        formulaMap = new YAMLMap();
        root.set("formulas", formulaMap);
      }
      for (const [k, v] of Object.entries(patch.formulas)) {
        if (!isSafeKey(k)) continue;
        if (setOrDeleteMapField(doc, formulaMap, k, v)) changed = true;
      }
      if (formulaMap.items.length === 0) {
        removeSetting(root, "formulas", doc);
      }
    }
    if (patch.properties) {
      const existingProps = root.get("properties", true);
      let propMap: YAMLMap;
      if (isMap(existingProps)) {
        propMap = existingProps;
      } else {
        propMap = new YAMLMap();
        root.set("properties", propMap);
      }
      for (const [k, v] of Object.entries(patch.properties)) {
        if (!isSafeKey(k)) continue;
        if (v === null) {
          if (setOrDeleteMapField(doc, propMap, k, null)) changed = true;
        } else {
          const entry: Record<string, unknown> = {};
          if (v.displayName !== undefined) entry.displayName = v.displayName;
          if (v.format !== undefined) entry.format = v.format;
          if (v.extra) {
            for (const [ek, ev] of Object.entries(v.extra)) {
              if (isSafeKey(ek) && !(ek in entry)) entry[ek] = ev;
            }
          }
          const held = propMap.get(k, true);
          if (isMap(held)) {
            if (editMapInPlace(doc, held, entry)) changed = true;
          } else if (setOrDeleteMapField(doc, propMap, k, entry)) changed = true;
        }
      }
      if (propMap.items.length === 0) {
        removeSetting(root, "properties", doc);
      }
    }
    if (patch.summaries) {
      const existingSums = root.get("summaries", true);
      let sumMap: YAMLMap;
      if (isMap(existingSums)) {
        sumMap = existingSums;
      } else {
        sumMap = new YAMLMap();
        root.set("summaries", sumMap);
      }
      for (const [k, v] of Object.entries(patch.summaries)) {
        if (!isSafeKey(k)) continue;
        if (setOrDeleteMapField(doc, sumMap, k, v)) changed = true;
      }
      if (sumMap.items.length === 0) {
        removeSetting(root, "summaries", doc);
      }
    }
    return changed;
  });
}

export function serializeNewBase(spec: Partial<BaseDocumentSpec>): string {
  const payload: Record<string, unknown> = {};
  if (spec.filters !== undefined) {
    payload.filters = filterNodeToYamlData(spec.filters);
  }
  if (spec.formulas && Object.keys(spec.formulas).length > 0) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.formulas)) {
      if (isSafeKey(k)) clean[k] = v;
    }
    if (Object.keys(clean).length > 0) payload.formulas = clean;
  }
  if (spec.properties && Object.keys(spec.properties).length > 0) {
    const clean: Record<string, Record<string, unknown>> = {};
    for (const [k, cfg] of Object.entries(spec.properties)) {
      if (!isSafeKey(k)) continue;
      const entry: Record<string, unknown> = {};
      if (cfg.displayName !== undefined) entry.displayName = cfg.displayName;
      if (cfg.format !== undefined) entry.format = cfg.format;
      if (cfg.extra) {
        for (const [ek, ev] of Object.entries(cfg.extra)) {
          if (isSafeKey(ek) && !(ek in entry)) entry[ek] = ev;
        }
      }
      clean[k] = entry;
    }
    if (Object.keys(clean).length > 0) payload.properties = clean;
  }
  if (spec.summaries && Object.keys(spec.summaries).length > 0) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.summaries)) {
      if (isSafeKey(k)) clean[k] = v;
    }
    if (Object.keys(clean).length > 0) payload.summaries = clean;
  }
  if (spec.views && spec.views.length > 0) {
    payload.views = spec.views.map(viewConfigToYamlData);
  }
  if (spec.extra) {
    for (const [k, v] of Object.entries(spec.extra)) {
      if (isSafeKey(k) && !(k in payload)) payload[k] = v;
    }
  }
  if (Object.keys(payload).length === 0) return "";
  const doc = new Document(payload);
  return doc.toString({ lineWidth: 0 });
}
