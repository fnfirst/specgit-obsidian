import { YAMLMap, YAMLSeq, isMap, isNode, isPair, isScalar, isSeq, parseDocument, type Document, type Pair } from "yaml";
import { applyBaseEdit, baseProblem, baseView, keepOnKeyLine, writtenLike } from "./base";
import { columnMerge, rewriteColumns, weaveColumns, type ColumnMerge } from "./base-columns";
import { keepEndComments } from "./base-end-comments";
import { keepWrittenParts, serializeNewBase } from "./base-patch";
import { appendNotes, emptyDocComments, handDownFrom, handDownWithin, prependNotes, putBelow, putBelowRemoved, removeAt, removeSetting, restoreTail, setViewFilters, setViewList, takeBelow, takeCommentsBelow, type Neighbours, type TrailingNotes } from "./base-patch-filters";
import { collectNotes, commentLines, commentsInRanges, createSaidNotes, droppedComment, extractYamlComments, yamlComments } from "./base-patch-notes";
import { readBase, saidBase, saidLeaves, type BaseSaidPath } from "./base-said";
import { BASE_CHART_KEYS, chartWordOf, filterNodeToYamlData, holdChartWord, parseBaseDocument, viewConfigToYamlData, type BaseDocumentSpec, type BasePropertyConfig, type BaseViewConfig } from "./base-schema";

export interface BaseMergeConflict {
  path: string;
  kind: "field" | "view_delete";
}

export type BaseMergeResult =
  | { ok: true; spec: BaseDocumentSpec; source: string; conflicts: BaseMergeConflict[]; changed: boolean }
  | { ok: false };

const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
const KNOWN_TOP_KEYS = new Set(["filters", "formulas", "properties", "summaries", "views"]);
const VIEW_FIELDS = [
  "type", "name", "filters", "order", "sort", "groupBy", "groupOrder", "subGroupBy", "groupLists", "limit", "summaries",
  "image", "imageAspectRatio", "imageFit", "cardSize", "dateProperty", "endDateProperty",
  "milestoneProperty", "defaultRange", "timelineScale", "chartType", "chartValue", "chartSummary", "coordinates", "markerIcon", "markerColor", "defaultZoom",
  "columnSize", "rowHeight",
] as const;
const KNOWN_VIEW_KEYS = new Set<string>(VIEW_FIELDS);
const CHART_KEYS = new Set<string>(BASE_CHART_KEYS);
const withoutChart = (extra: Record<string, unknown> | undefined) => extra && Object.fromEntries(Object.entries(extra).filter(([key]) => !CHART_KEYS.has(key)));

const isSafeKey = (key: string): boolean => !BLOCKED_KEYS.has(key);
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);
const keyNameOf = (key: unknown): string | null =>
  isScalar<string>(key) ? (key.value === null || key.value === undefined ? null : String(key.value)) : typeof key === "string" || typeof key === "number" || typeof key === "boolean" ? String(key) : null;

function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).filter((k) => isSafeKey(k) && hasOwn(rec, k) && rec[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

function cloneSafe<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return (value as unknown[]).map((item) => cloneSafe(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (isSafeKey(k) && v !== undefined) out[k] = cloneSafe(v);
  return out as T;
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
  return isNode(node) ? node.toJSON() : node;
}

const pairSig = (pair: Pair): string => JSON.stringify([keyNameOf(pair.key), stableNodeValue(pair.value)]);
const nodeSig = (node: unknown): string => JSON.stringify(stableNodeValue(node));
const sliceByStarts = (text: string, starts: number[], end: number): string[] => starts.map((from, i) => text.slice(from, starts[i + 1] ?? end));
const joinLines = (pieces: string[]): string => pieces.map((p) => (p.endsWith("\n") ? p : `${p}\n`)).join("");

function semanticMeaning(text: string): string | null {
  try {
    const doc = parseDocument(text);
    return doc.errors.length > 0 ? null : JSON.stringify(stableNodeValue(doc.contents));
  } catch {
    return null;
  }
}

export function walkCommentsUp(text: string, start: number, floor: number, maxIndent = Infinity, allowAfterBlank = false): number {
  let pos = start;
  let [sawBlank, sawNote] = [false, false];
  while (pos > floor) {
    const above = pos <= 1 ? 0 : text.lastIndexOf("\n", pos - 2) + 1;
    if (above < floor) break;
    const line = text.slice(above, pos - 1);
    const trimmed = line.trimStart();
    if (trimmed === "") { if (!sawNote) sawBlank = true; }
    else if (!trimmed.startsWith("#") || (line.length - trimmed.length > maxIndent && !(allowAfterBlank && sawBlank))) break;
    else sawNote = true;
    pos = above;
  }
  return pos;
}

function topStarts(text: string, doc: Document): number[] | null {
  if (!isMap(doc.contents) || doc.contents.flow || doc.contents.items.length === 0) return null;
  const starts: number[] = [];
  for (const pair of doc.contents.items) {
    const keyStart = isScalar(pair.key) ? pair.key.range?.[0] : undefined;
    if (keyStart === undefined || text.lastIndexOf("\n", keyStart - 1) + 1 !== keyStart) return null;
    starts.push(starts.length === 0 ? 0 : walkCommentsUp(text, keyStart, 0, 0));
  }
  return starts;
}

function seqBounds(text: string, seq: YAMLSeq, floor: number, ceil: number, allowAfterBlank = false): { starts: number[]; end: number } | null {
  if (seq.flow || seq.items.length === 0) return null;
  const starts: number[] = [];
  let [lastRange, lastIndent] = [floor, 0];
  for (const item of seq.items) {
    const rangeStart = isNode(item) ? item.range?.[0] : undefined;
    if (rangeStart === undefined) return null;
    const lineStart = text.lastIndexOf("\n", rangeStart - 1) + 1;
    const prefix = text.slice(lineStart, rangeStart);
    if (!/^[ \t]*-[ \t]*$/.test(prefix)) return null;
    const indent = prefix.indexOf("-");
    const start = walkCommentsUp(text, lineStart, floor, starts.length === 0 ? Infinity : indent, allowAfterBlank && starts.length > 0);
    if (start < floor || start > ceil) return null;
    starts.push(start);
    [lastRange, lastIndent] = [rangeStart, indent];
  }
  const end = ceil <= lastRange ? ceil : text[ceil - 1] === "\n" ? walkCommentsUp(text, ceil, lastRange, lastIndent) : Math.min(ceil, walkCommentsUp(`${text.slice(0, ceil)}\n`, ceil + 1, lastRange, lastIndent));
  return { starts, end };
}

interface PairSlice { pair: Pair; key: string; says: string; bytes: string; }
interface ViewsSnap { prefix: string; suffix: string; items: Array<{ node: unknown; says: string; bytes: string }>; }

function restoreTrailing(candidate: string, original: string): string {
  const body = candidate.replace(/\n+$/, "");
  if (body === "") return "";
  if (original.trim() === "") return `${body}\n`;
  return body + "\n".repeat(original.length - original.replace(/\n+$/, "").length);
}

function preserveUntouched(original: string, origFields: PairSlice[] | null, origViews: ViewsSnap | null, doc: Document, written: string, notes: TrailingNotes): string {
  const expected = semanticMeaning(written);
  if (!origFields || !isMap(doc.contents)) return restoreTrailing(written, original);
  const again = parseDocument(written);
  if (again.errors.length > 0 || !isMap(again.contents)) return restoreTrailing(written, original);
  const wStarts = topStarts(written, again);
  if (!wStarts || wStarts.length !== doc.contents.items.length) return restoreTrailing(written, original);
  const wLimit = Math.min(written.length, written.replace(/\n+$/, "").length + 1);
  const wPieces = sliceByStarts(written, wStarts, wLimit);
  const byPair = new Map(origFields.map((f) => [f.pair, f]));
  const byViewNode = origViews ? new Map(origViews.items.map((item) => [item.node, item])) : null;
  for (const nested of [true, false]) {
    const said = createSaidNotes();
    const candidate = joinLines(wPieces.map((wPiece, idx) => {
      const mp = (doc.contents as YAMLMap).items[idx]!;
      const was = byPair.get(mp);
      if (was && was.says === pairSig(mp)) return said.keep(was.bytes, wPiece);
      const ap = (again.contents as YAMLMap).items[idx];
      if (nested && was && was.key === "views" && origViews && byViewNode && isSeq(mp.value) && ap && isSeq(ap.value)) {
        const wSeq = seqBounds(written, ap.value, wStarts[idx]!, wStarts[idx + 1] ?? wLimit);
        if (wSeq && wSeq.starts.length === mp.value.items.length) {
          const wSeqPieces = sliceByStarts(written, wSeq.starts, wSeq.end);
          return said.keep(origViews.prefix + joinLines(wSeqPieces.map((wBytes, vi) => {
            const view = (mp.value as YAMLSeq).items[vi];
            const origItem = byViewNode.get(view);
            if (origItem && origItem.says === nodeSig(view)) return appendNotes(prependNotes(origItem.bytes, notes.rescued?.get(view)), notes.appended?.get(view));
            return origItem ? restoreTail(wBytes, origItem.bytes, notes.views?.get(view)?.comments) : wBytes;
          })) + origViews.suffix, wPiece);
        }
      }
      return was ? restoreTail(wPiece, was.bytes, notes.sections?.get(mp)?.comments) : said.once(wPiece);
    }));
    if (expected !== null && semanticMeaning(candidate) === expected) return restoreTrailing(candidate, original);
  }
  return restoreTrailing(written, original);
}

function propertyData(cfg: BasePropertyConfig): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  if (cfg.displayName !== undefined) entry.displayName = cfg.displayName;
  if (cfg.format !== undefined) entry.format = cfg.format;
  for (const [k, v] of Object.entries(cfg.extra ?? {})) if (isSafeKey(k) && !(k in entry)) entry[k] = v;
  return entry;
}

function findPairByKeyName(map: YAMLMap, name: string): Pair | undefined {
  for (const pair of map.items) {
    if (isPair(pair) && keyNameOf(pair.key) === name) return pair;
  }
  return undefined;
}

function remade(doc: Document, map: YAMLMap, was: unknown, value: unknown): unknown {
  const made = doc.createNode(value);
  handDownFrom(map, was);
  keepWrittenParts(was, made);
  return made;
}

function syncMapKeys(doc: Document, map: YAMLMap, prev: Record<string, unknown>, next: Record<string, unknown>, skipKey?: (key: string) => boolean): boolean {
  let changed = false;
  for (let i = map.items.length - 1; i >= 0; i--) {
    const pair = map.items[i]!;
    if (!isPair(pair)) continue;
    const k = keyNameOf(pair.key);
    if (k === null || skipKey?.(k)) continue;
    if (!isSafeKey(k) || !hasOwn(next, k)) {
      if (!removeSetting(map, k, doc)) map.items.splice(i, 1);
      changed = true;
    }
  }
  for (const [k, v] of Object.entries(next)) {
    if (!isSafeKey(k) || skipKey?.(k)) continue;
    const existingPair = findPairByKeyName(map, k);
    if (hasOwn(prev, k) && canonicalJson(prev[k]) === canonicalJson(v) && existingPair !== undefined) continue;
    const cur = existingPair?.value;
    if (v !== null && typeof v === "object" && !Array.isArray(v) && isMap(cur) && prev[k] && typeof prev[k] === "object" && !Array.isArray(prev[k])) {
      if (syncMapKeys(doc, cur, prev[k] as Record<string, unknown>, v as Record<string, unknown>)) changed = true;
    } else if (existingPair !== undefined) {
      existingPair.value = remade(doc, map, cur, cloneSafe(v));
      changed = true;
    } else {
      map.set(k, doc.createNode(cloneSafe(v)));
      changed = true;
    }
  }
  return changed;
}

function syncSection(doc: Document, root: YAMLMap, key: "formulas" | "properties" | "summaries", prev: Record<string, unknown>, next: Record<string, unknown>): boolean {
  if (canonicalJson(prev) === canonicalJson(next)) return false;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) if (isSafeKey(k)) clean[k] = v;
  if (Object.keys(clean).length === 0) return removeSetting(root, key, doc);
  const existing = root.get(key, true);
  const map = isMap(existing) ? existing : new YAMLMap();
  if (!isMap(existing)) root.set(key, map);
  syncMapKeys(doc, map, prev, clean);
  return true;
}

function viewFieldYaml(view: BaseViewConfig, field: (typeof VIEW_FIELDS)[number]): unknown {
  const val = view[field];
  if (val === undefined) return undefined;
  if (field === "filters") return filterNodeToYamlData(view.filters!);
  if (field === "groupBy") return { property: view.groupBy!.property, direction: view.groupBy!.direction };
  if (field === "sort") return view.sort!.map((s) => ({ property: s.property, direction: s.direction }));
  if (field === "summaries") return { ...view.summaries! };
  return cloneSafe(val);
}

function patchViewMap(doc: Document, map: YAMLMap, prev: BaseViewConfig, next: BaseViewConfig): void {
  if (canonicalJson(prev) === canonicalJson(next)) return;
  for (const field of VIEW_FIELDS) {
    if (canonicalJson(prev[field]) === canonicalJson(next[field])) continue;
    if ((field === "columnSize" || field === "summaries") && next[field]) {
      const nested = map.get(field, true);
      if (isMap(nested)) { syncMapKeys(doc, nested, prev[field] ?? {}, next[field]); continue; }
    }
    const val = viewFieldYaml(next, field);
    if (val === undefined) {
      if (!CHART_KEYS.has(field) || next.extra?.[field] === undefined) removeSetting(map, field, doc);
    } else if (field === "filters") setViewFilters(doc, map, val);
    else if (!Array.isArray(val) || setViewList(doc, map, field, val) === null) map.set(field, remade(doc, map, map.get(field, true), val));
  }
  const unread = (k: string) => CHART_KEYS.has(k) && next[k as keyof BaseViewConfig] === undefined && (prev.extra?.[k] !== undefined || next.extra?.[k] !== undefined);
  syncMapKeys(doc, map, prev.extra ?? {}, next.extra ?? {}, (k) => KNOWN_VIEW_KEYS.has(k) && !unread(k));
}

function nameCounts(views: readonly BaseViewConfig[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const v of views) counts.set(v.name, (counts.get(v.name) ?? 0) + 1);
  return counts;
}

function uniqueIndex(views: readonly BaseViewConfig[], counts: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  views.forEach((v, i) => {
    if (counts.get(v.name) === 1) out.set(v.name, i);
  });
  return out;
}

type ViewMatch = (prev: readonly BaseViewConfig[], next: readonly BaseViewConfig[]) => Array<number | null>;

function matchByName(prev: readonly BaseViewConfig[], next: readonly BaseViewConfig[]) {
  const [prevCounts, nextCounts] = [nameCounts(prev), nameCounts(next)];
  const prevUnique = uniqueIndex(prev, prevCounts);
  const used = new Set<number>();
  const matched: Array<number | null> = new Array<number | null>(next.length).fill(null);
  const claim = (j: number, i: number) => {
    matched[j] = i;
    used.add(i);
  };
  next.forEach((v, j) => {
    const hit = nextCounts.get(v.name) === 1 ? prevUnique.get(v.name) : undefined;
    if (hit !== undefined && !used.has(hit)) claim(j, hit);
  });
  next.forEach((v, j) => {
    if (matched[j] !== null) return;
    const hit = prev.findIndex((c, i) => !used.has(i) && c.name === v.name && c.type === v.type);
    if (hit >= 0) claim(j, hit);
  });
  next.forEach((v, j) => {
    if (matched[j] !== null) return;
    const hit = prev.findIndex((c, i) => !used.has(i) && c.name === v.name);
    if (hit >= 0) claim(j, hit);
  });
  return { matched, used, claim };
}

const matchExistingViews: ViewMatch = (prev, next) => {
  const { matched, used, claim } = matchByName(prev, next);
  if (prev.length === next.length) {
    next.forEach((_v, j) => {
      if (matched[j] === null && !used.has(j)) claim(j, j);
    });
  }
  return matched;
};

type NamedView = BaseViewConfig | Record<string, unknown>;

function settingsOf(view: NamedView): Record<string, unknown> {
  const { name, extra, ...fields } = view as BaseViewConfig;
  return { ...extra, ...fields };
}

function likeness(one: NamedView, other: NamedView): { same: number; sure: boolean } | null {
  const [was, now] = [settingsOf(one), settingsOf(other)];
  if (was.type !== now.type) return null;
  const keys = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  const same = keys.filter((key) => canonicalJson(was[key]) === canonicalJson(now[key])).length;
  if (same === keys.length || (same > 1 && same * 2 >= keys.length)) return { same, sure: true };
  return same === 1 ? { same, sure: false } : null;
}

export function editedInPlace(one: NamedView, other: NamedView): boolean {
  const [was, now] = [settingsOf(one), settingsOf(other)];
  if (was.type !== now.type) return false;
  const keys = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((key) => key !== "type");
  const kept = keys.filter((key) => canonicalJson(was[key]) === canonicalJson(now[key]) || (key === "order" && mostColumnsKept(was[key], now[key])));
  return keys.length > 0 && kept.length * 2 >= keys.length;
}

function mostColumnsKept(was: unknown, now: unknown): boolean {
  if (!Array.isArray(was) || !Array.isArray(now)) return false;
  return was.filter((column) => now.includes(column)).length * 2 >= Math.max(was.length, now.length);
}

function pairRenamedViews(prev: readonly BaseViewConfig[], next: readonly BaseViewConfig[], newNames: ReadonlyMap<string, string> = new Map()) {
  const { matched, used, claim } = matchByName(prev, next);
  prev.forEach((view, i) => {
    const at = used.has(i) ? -1 : next.findIndex((one, j) => matched[j] === null && one.name === newNames.get(view.name));
    if (at >= 0) claim(at, i);
  });
  const gone = prev.flatMap((_view, i) => (used.has(i) ? [] : [i]));
  const fresh = next.flatMap((_view, j) => (matched[j] === null ? [j] : []));
  const pairs = gone.flatMap((i) => fresh.flatMap((j) => {
    const like = likeness(prev[i]!, next[j]!);
    return like ? [{ i, j, ...like, apart: Math.abs(i - j) }] : [];
  }));
  pairs.sort((a, b) => Number(b.sure) - Number(a.sure) || b.same - a.same || a.apart - b.apart || a.i - b.i);
  const unsure = new Set<number>();
  const free = (pair: { i: number; j: number }) => matched[pair.j] === null && !used.has(pair.i);
  for (const pair of pairs) {
    if (!free(pair)) continue;
    const rivalled = pairs.some((rival) => rival !== pair && free(rival) && (rival.i === pair.i || rival.j === pair.j) && rival.sure === pair.sure && rival.same === pair.same && rival.apart === pair.apart);
    claim(pair.j, pair.i);
    if (!pair.sure || rivalled) unsure.add(pair.i);
  }
  return { matched, unsure };
}

const matchRenamedViews: ViewMatch = (prev, next) => pairRenamedViews(prev, next).matched;

function syncViewsSection(doc: Document, root: YAMLMap, prev: readonly BaseViewConfig[], next: readonly BaseViewConfig[], match: ViewMatch): boolean {
  const existing = root.get("views", true);
  if (canonicalJson(prev) === canonicalJson(next) && ((next.length === 0 && !root.has("views")) || (isSeq(existing) && existing.items.length === prev.length))) return false;
  if (next.length === 0) return removeSetting(root, "views", doc);
  const seq = isSeq(existing) ? existing : new YAMLSeq();
  if (!isSeq(existing)) root.set("views", seq);
  seq.flow = false;
  const origMaps = seq.items.filter((item): item is YAMLMap => isMap(item));
  const matched = match(prev, next);
  seq.items = next.map((view, j) => {
    const hit = matched[j];
    const origMap = hit !== null && hit !== undefined ? origMaps[hit] : undefined;
    if (!origMap) return doc.createNode(viewConfigToYamlData(view));
    patchViewMap(doc, origMap, prev[hit!]!, view);
    return origMap;
  });
  return true;
}

function carryFirstComment(doc: Document, from: ReadonlyArray<number | null>): boolean {
  const seq = doc.get("views", true);
  const at = from.indexOf(0);
  if (!isSeq(seq) || !seq.commentBefore || at <= 0) return false;
  const view = seq.items[at];
  if (!isMap(view)) return false;
  view.commentBefore = view.commentBefore ? `${seq.commentBefore}\n${view.commentBefore}` : seq.commentBefore;
  seq.commentBefore = null;
  return true;
}

export function patchBaseSpec(raw: string, next: BaseDocumentSpec, alsoWrite?: (doc: Document) => boolean, match: ViewMatch = matchExistingViews): string {
  const written = writeSpec(raw, next, alsoWrite, match);
  if (written === raw) return raw;
  const shown = baseView(written);
  const kept = keepEndComments(baseView(raw), shown);
  return kept === shown ? written : applyBaseEdit(raw, kept);
}

function writeSpec(raw: string, next: BaseDocumentSpec, alsoWrite?: (doc: Document) => boolean, match: ViewMatch = matchExistingViews): string {
  const fallback = (): string => {
    const fresh = serializeNewBase(next);
    const applied = applyBaseEdit(raw, fresh);
    return baseProblem(applied) === null ? applied : fresh;
  };
  const shown = baseView(raw);
  if (shown.trim() === "") {
    const fresh = serializeNewBase(next);
    if (fresh === "") return raw;
    return raw === "" ? fresh : fallback();
  }
  let doc: Document.Parsed;
  try {
    doc = parseDocument(shown, { keepSourceTokens: true });
  } catch {
    return fallback();
  }
  if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) return fallback();
  if (doc.contents === null) {
    const fresh = serializeNewBase(next);
    if (fresh === "") return raw;
    const prefix = shown.trim().startsWith("#") ? (shown.endsWith("\n") ? shown : `${shown}\n`) : "";
    const out = applyBaseEdit(raw, prefix + fresh);
    return baseProblem(out) === null ? out : fallback();
  }
  const parsed = parseBaseDocument(shown);
  if (!parsed.ok) return fallback();
  if (!alsoWrite && canonicalJson(parsed.spec) === canonicalJson(next)) return raw;
  const root = doc.contents as YAMLMap;
  const viewsPair = findPairByKeyName(root, "views");
  if (viewsPair) keepOnKeyLine(shown, viewsPair);
  const starts = topStarts(shown, doc);
  const trimmedEnd = shown.replace(/\n+$/, "").length;
  const limit = trimmedEnd === 0 ? shown.length : Math.min(shown.length, trimmedEnd + 1);
  const origFields: PairSlice[] | null = starts ? sliceByStarts(shown, starts, limit).map((bytes, i) => ({ pair: root.items[i]!, key: keyNameOf(root.items[i]!.key) ?? "", says: pairSig(root.items[i]!), bytes })) : null;
  let origViews: ViewsSnap | null = null;
  let viewsIdx = -1;
  if (origFields && starts) {
    viewsIdx = origFields.findIndex((f) => f.key === "views" && isSeq(f.pair.value));
    if (viewsIdx >= 0) {
      const seq = origFields[viewsIdx]!.pair.value as YAMLSeq;
      const vSectionEnd = starts[viewsIdx + 1] ?? limit;
      const vBounds = seqBounds(shown, seq, starts[viewsIdx]!, vSectionEnd, true);
      if (vBounds && vBounds.starts.length > 0) {
        const vPieces = sliceByStarts(shown, vBounds.starts, vBounds.end);
        origViews = { prefix: shown.slice(starts[viewsIdx], vBounds.starts[0]), suffix: shown.slice(vBounds.end, vSectionEnd), items: seq.items.map((node, i) => ({ node, says: nodeSig(node), bytes: vPieces[i]! })) };
      }
    }
  }
  const sections: Neighbours<Pair> = {
    value: (pair) => pair.value,
    above: (pair) => pair.key,
    bytes: (pair) => origFields?.find((one) => one.pair === pair)?.bytes ?? "",
    take: (pair) => {
      if (origViews && pair === viewsPair && isSeq(pair.value)) {
        const comment = pair.value.comment;
        pair.value.comment = null;
        return comment ? [comment] : [];
      }
      return takeCommentsBelow(pair.value);
    },
  };
  const viewsIn: Neighbours<unknown> = { value: (view) => view, above: (view) => view, bytes: (view) => origViews?.items.find((one) => one.node === view)?.bytes ?? "" };
  const afterViews = viewsIdx >= 0 && origFields?.[viewsIdx + 1] ? { node: origFields[viewsIdx + 1]!.pair.key, bytes: origFields[viewsIdx + 1]!.bytes } : undefined;
  const belowViews = origViews && isSeq(viewsPair?.value) ? takeBelow(viewsPair.value.items, viewsIn, { after: afterViews, suffix: origViews.suffix, holder: viewsPair.value }) : null;
  const belowSections = origFields ? takeBelow(root.items, sections) : null;
  if (belowSections) for (const pair of root.items) (pair === viewsPair && isSeq(pair.value) ? pair.value.items : [pair.value]).forEach(handDownWithin);
  const mapProps = (props: Record<string, BasePropertyConfig>): Record<string, unknown> => Object.fromEntries(Object.entries(props).filter(([k]) => isSafeKey(k)).map(([k, cfg]) => [k, propertyData(cfg)]));
  let mutated = false;
  if (canonicalJson(parsed.spec.filters) !== canonicalJson(next.filters)) {
    if (next.filters === undefined) mutated = removeSetting(root, "filters", doc) || mutated;
    else mutated = setViewFilters(doc, root, filterNodeToYamlData(next.filters)) || mutated;
  }
  if (syncSection(doc, root, "formulas", parsed.spec.formulas, next.formulas)) mutated = true;
  if (syncSection(doc, root, "properties", mapProps(parsed.spec.properties), mapProps(next.properties))) mutated = true;
  if (syncSection(doc, root, "summaries", parsed.spec.summaries, next.summaries)) mutated = true;
  if (syncViewsSection(doc, root, parsed.spec.views, next.views, match)) mutated = true;
  if (canonicalJson(parsed.spec.extra ?? {}) !== canonicalJson(next.extra ?? {}) && syncMapKeys(doc, root, parsed.spec.extra ?? {}, next.extra ?? {}, (k) => KNOWN_TOP_KEYS.has(k))) mutated = true;
  if (alsoWrite?.(doc)) mutated = true;
  if (!mutated) return raw;
  let [rescuedViews, appendedViews]: [Map<unknown, string[]> | null, Map<unknown, string[]> | null] = [null, null];
  if (belowViews && isSeq(viewsPair?.value)) { const kept = root.items.includes(viewsPair) ? viewsPair.value.items : []; appendedViews = putBelow(belowViews, kept, viewsIn.value); rescuedViews = putBelowRemoved(belowViews, kept, viewsIn.above, kept.length > 0 ? viewsPair.value : root, doc); }
  if (belowSections) { putBelow(belowSections, root.items, sections.value); putBelowRemoved(belowSections, root.items, sections.above, root, doc); }
  if (root.items.length === 0) { const empty = emptyDocComments(doc, root); return baseProblem(applyBaseEdit(raw, empty)) === null ? applyBaseEdit(raw, empty) : empty; }
  const out = applyBaseEdit(raw, preserveUntouched(shown, origFields, origViews, doc, writtenLike(shown, doc), { sections: belowSections, views: belowViews, rescued: rescuedViews, appended: appendedViews }));
  return baseProblem(out) === null ? out : fallback();
}

type MergePrefer = "theirs" | "ours";

function mergeValue<T>(path: string, base: T, ours: T, theirs: T, conflicts: BaseMergeConflict[], prefer: MergePrefer): T {
  const [jb, jo, jt] = [canonicalJson(base), canonicalJson(ours), canonicalJson(theirs)];
  if (jo === jt || jo === jb) return cloneSafe(theirs);
  if (jt === jb) return cloneSafe(ours);
  conflicts.push({ path, kind: "field" });
  return cloneSafe(prefer === "ours" ? ours : theirs);
}

function mergeRequired<T>(path: string, base: T | undefined, ours: T, theirs: T, conflicts: BaseMergeConflict[], prefer: MergePrefer): T {
  const [jb, jo, jt] = [canonicalJson(base), canonicalJson(ours), canonicalJson(theirs)];
  if (jo === jt || (base !== undefined && jo === jb)) return cloneSafe(theirs);
  if (base !== undefined && jt === jb) return cloneSafe(ours);
  conflicts.push({ path, kind: "field" });
  return cloneSafe(prefer === "ours" ? ours : theirs);
}

function mergeRecord<V>(section: string, base: Record<string, V> | undefined, ours: Record<string, V> | undefined, theirs: Record<string, V> | undefined, conflicts: BaseMergeConflict[], prefer: MergePrefer): Record<string, V> {
  const keys = new Set<string>();
  for (const src of [theirs, ours, base]) if (src) for (const k of Object.keys(src)) if (isSafeKey(k)) keys.add(k);
  const out: Record<string, V> = {};
  for (const k of keys) {
    const picked = mergeValue(`${section}.${k}`, base && hasOwn(base, k) ? base[k] : undefined, ours && hasOwn(ours, k) ? ours[k] : undefined, theirs && hasOwn(theirs, k) ? theirs[k] : undefined, conflicts, prefer);
    if (picked !== undefined) out[k] = picked;
  }
  return out;
}

function mergeViewFields(base: BaseViewConfig | undefined, ours: BaseViewConfig, theirs: BaseViewConfig, conflicts: BaseMergeConflict[], prefer: MergePrefer, columns: ColumnMerge): BaseViewConfig {
  const prefix = `views.${theirs.name || ours.name || base?.name || "view"}`;
  const merged: BaseViewConfig = {
    type: mergeRequired(`${prefix}.type`, base?.type, ours.type, theirs.type, conflicts, prefer),
    name: mergeRequired(`${prefix}.name`, base?.name, ours.name, theirs.name, conflicts, prefer),
  };
  const setOpt = <K extends (typeof VIEW_FIELDS)[number]>(field: K): void => {
    const val = mergeValue(`${prefix}.${field}`, base?.[field], ours[field], theirs[field], conflicts, prefer);
    if (val !== undefined) merged[field] = val;
  };
  for (const field of VIEW_FIELDS) {
    if (field === "type" || field === "name" || CHART_KEYS.has(field)) continue;
    if (field === "summaries") {
      if (base?.summaries !== undefined || ours.summaries !== undefined || theirs.summaries !== undefined) {
        const sums = mergeRecord(`${prefix}.summaries`, base?.summaries, ours.summaries, theirs.summaries, conflicts, prefer);
        if (Object.keys(sums).length > 0) merged.summaries = sums;
      }
      continue;
    }
    if (field === "columnSize") {
      const sizes = mergeRecord(`${prefix}.columnSize`, base?.columnSize, ours.columnSize, theirs.columnSize, conflicts, prefer);
      if (Object.keys(sizes).length > 0) merged.columnSize = sizes;
      continue;
    }
    const woven = field === "order" ? weaveColumns(columns, merged, base?.order, ours.order, theirs.order, prefer) : null;
    if (!woven) setOpt(field);
    else {
      merged.order = woven.list;
      if (woven.clash) conflicts.push({ path: `${prefix}.order`, kind: "field" });
    }
  }
  const extra = mergeRecord(prefix, withoutChart(base?.extra), withoutChart(ours.extra), withoutChart(theirs.extra), conflicts, prefer);
  if (Object.keys(extra).length > 0) merged.extra = extra;
  for (const key of BASE_CHART_KEYS) {
    const held = mergeValue(`${prefix}.${key}`, chartWordOf(base, key), chartWordOf(ours, key), chartWordOf(theirs, key), conflicts, prefer);
    if (held !== undefined) holdChartWord(merged, key, held);
  }
  return merged;
}

function closeness(one: NamedView, other: NamedView): number {
  const like = likeness(one, other);
  return like ? (like.sure ? like.same + 1 : 1) : 0;
}

const closer = (view: NamedView, to: NamedView, than: NamedView): boolean => canonicalJson({ ...view, name: to.name }) === canonicalJson(to) || closeness(view, to) > closeness(view, than);

export function viewNamesMoved(base: readonly NamedView[], side: readonly NamedView[]): boolean {
  const named = (list: readonly NamedView[], name: unknown): NamedView | undefined => list.find((view) => view.name === name);
  const gone = base.filter((was) => !named(side, was.name));
  const fresh = side.filter((view) => !named(base, view.name));
  const left = base.filter((was) => !side.some((view) => canonicalJson(view) === canonicalJson(was)));
  const taken = base.some((own) => {
    const view = named(side, own.name);
    if (!view || canonicalJson(view) === canonicalJson(own)) return false;
    return left.some((was) => was.name !== own.name && closer(view, was, own)) || fresh.some((moved) => closer(moved, own, view));
  });
  const shuffled = base.length === side.length && side.some((view, at) => fresh.includes(view) && gone.includes(base[at]!) && gone.some((was) => closer(view, was, base[at]!)) && canonicalJson({ ...view, name: base[at]!.name }) !== canonicalJson(base[at]));
  return taken || shuffled;
}

function alignSide(baseViews: readonly BaseViewConfig[], views: readonly BaseViewConfig[], notes: readonly string[] | null, newNames?: ReadonlyMap<string, string>) {
  const matched = new Set<number>();
  const toSide: Array<number | null> = new Array<number | null>(baseViews.length).fill(null);
  const pairs = pairRenamedViews(baseViews, views, newNames);
  pairs.matched.forEach((bi, si) => {
    if (bi === null) return;
    toSide[bi] = si;
    matched.add(si);
  });
  return { views, notes, toSide, matched, unsure: pairs.unsure };
}

type AlignedSide = ReturnType<typeof alignSide>;

function changed(base: readonly BaseViewConfig[], side: AlignedSide, bi: number): boolean {
  const at = side.toSide[bi];
  if (at === null || at === undefined) return false;
  return canonicalJson(side.views[at]) !== canonicalJson(base[bi]);
}

function touched(base: readonly BaseViewConfig[], baseNotes: readonly string[], side: AlignedSide, bi: number): boolean {
  const at = side.toSide[bi];
  return changed(base, side, bi) || (at !== null && at !== undefined && side.notes !== null && (side.notes[at] ?? "") !== (baseNotes[bi] ?? ""));
}

interface ViewNotes { base: readonly string[]; ours: readonly string[] | null; theirs: readonly string[] | null; theirNames?: ReadonlyMap<string, string> | undefined; ourNames?: ReadonlyMap<string, string> | undefined; }

function alignViews(base: readonly BaseViewConfig[], oursViews: readonly BaseViewConfig[], theirsViews: readonly BaseViewConfig[], notes: ViewNotes) {
  const sides: [AlignedSide, AlignedSide] = [alignSide(base, oursViews, notes.ours, notes.ourNames), alignSide(base, theirsViews, notes.theirs, notes.theirNames)];
  const [ours, theirs] = sides;
  const newName = (side: AlignedSide, bi: number): string | null => {
    const at = side.toSide[bi];
    const name = at === null || at === undefined ? undefined : side.views[at]!.name;
    return name === undefined || name === base[bi]!.name ? null : name;
  };
  const confirms = (side: AlignedSide, at: number, other: AlignedSide, bi: number): boolean => {
    const view = side.views[at]!;
    return at === bi && view.name === newName(other, bi) && view.type === base[bi]!.type && editedInPlace(base[bi]!, view);
  };
  base.forEach((was, bi) => {
    for (const [side, other] of [[ours, theirs], [theirs, ours]] as const) {
      if (side.toSide[bi] !== null || other.unsure.has(bi) || newName(other, bi) === null || side.views.some((view) => view.name === was.name)) continue;
      if (side.views[bi] === undefined || side.matched.has(bi) || !confirms(side, bi, other, bi)) continue;
      side.toSide[bi] = bi;
      side.matched.add(bi);
    }
  });
  const broken = sides.map((side) => {
    const other = side === ours ? theirs : ours;
    const addedThere = (mine: BaseViewConfig): boolean => other.views.some((view, at) => view.name === mine.name && (!other.matched.has(at) || canonicalJson(view) === canonicalJson(mine)));
    return [...side.unsure].filter((bi) => !other.unsure.has(bi) && !confirms(side, side.toSide[bi]!, other, bi) && (addedThere(side.views[side.toSide[bi]!]!) || changed(base, other, bi)));
  });
  sides.forEach((side, k) => {
    for (const bi of broken[k]!) {
      side.matched.delete(side.toSide[bi]!);
      side.toSide[bi] = null;
    }
  });
  return sides;
}

type ViewPlace = { [side in MergePrefer]?: number } & { base?: number; revived?: boolean };

function mergeViews(baseViews: readonly BaseViewConfig[], oursViews: readonly BaseViewConfig[], theirsViews: readonly BaseViewConfig[], conflicts: BaseMergeConflict[], prefer: MergePrefer, notes: ViewNotes, columns: ColumnMerge): { views: BaseViewConfig[]; places?: ViewPlace[]; pairs?: { [side in MergePrefer]: ViewMatch } } {
  const [start, ourList, theirList] = [canonicalJson(baseViews), canonicalJson(oursViews), canonicalJson(theirsViews)];
  if (ourList !== start && theirList !== start && ourList !== theirList && [oursViews, theirsViews].some((side) => viewNamesMoved(baseViews, side))) {
    conflicts.push({ path: "views", kind: "field" });
    return { views: cloneSafe([...(prefer === "ours" ? oursViews : theirsViews)]) };
  }
  const [oursAlign, theirsAlign] = alignViews(baseViews, oursViews, theirsViews, notes);
  const places = new Map<BaseViewConfig, ViewPlace>();
  const origins = new Map<BaseViewConfig, { was: string; ours?: string; theirs?: string }>();
  const resolved = new Map<number, BaseViewConfig>();
  const extraOurs: BaseViewConfig[] = [];
  const [theirsToBase, oursToBase] = [new Map<number, number>(), new Map<number, number>()];
  baseViews.forEach((b, bi) => {
    const [oi, ti] = [oursAlign.toSide[bi], theirsAlign.toSide[bi]];
    const [o, t] = [oi !== null && oi !== undefined ? oursViews[oi] : undefined, ti !== null && ti !== undefined ? theirsViews[ti] : undefined];
    if (!o && !t) return;
    if (!o && t) {
      if (touched(baseViews, notes.base, theirsAlign, bi)) {
        conflicts.push({ path: `views.${t.name || b.name}`, kind: "view_delete" });
        if (prefer !== "ours") {
          const kept = cloneSafe(t);
          origins.set(kept, { was: b.name, theirs: t.name });
          places.set(kept, { base: bi, theirs: ti!, revived: true });
          resolved.set(ti!, kept);
          theirsToBase.set(ti!, bi);
        }
      }
      return;
    }
    if (o && !t) {
      if (touched(baseViews, notes.base, oursAlign, bi)) {
        conflicts.push({ path: `views.${o.name || b.name}`, kind: "view_delete" });
        if (prefer === "ours") {
          const kept = cloneSafe(o);
          origins.set(kept, { was: b.name, ours: o.name });
          places.set(kept, { base: bi, ours: oi!, revived: true });
          extraOurs.push(kept);
        }
      }
      return;
    }
    const both = mergeViewFields(b, o!, t!, conflicts, prefer, columns);
    origins.set(both, { was: b.name, ours: o!.name, theirs: t!.name });
    places.set(both, { base: bi, ours: oi!, theirs: ti! });
    resolved.set(ti!, both);
    theirsToBase.set(ti!, bi);
    oursToBase.set(oi!, bi);
  });
  const theirsAdded: number[] = [];
  theirsViews.forEach((t, ti) => {
    if (theirsAlign.matched.has(ti)) return;
    theirsAdded.push(ti);
    const added = cloneSafe(t);
    places.set(added, { theirs: ti });
    resolved.set(ti, added);
  });
  const oursAdded: number[] = [];
  oursViews.forEach((_o, oi) => {
    if (!oursAlign.matched.has(oi)) oursAdded.push(oi);
  });
  const usedTheirs = new Set<number>();
  const pairedAdded = new Map<number, number>();
  const pairAdded = (match: (o: BaseViewConfig, t: BaseViewConfig) => boolean): void => {
    for (const oi of oursAdded) {
      if (pairedAdded.has(oi)) continue;
      const o = oursViews[oi]!;
      const ti = theirsAdded.find((idx) => !usedTheirs.has(idx) && match(o, theirsViews[idx]!));
      if (ti !== undefined) {
        pairedAdded.set(oi, ti);
        usedTheirs.add(ti);
      }
    }
  };
  pairAdded((o, t) => canonicalJson(o) === canonicalJson(t));
  pairAdded((o, t) => o.name === t.name && o.type === t.type);
  pairAdded((o, t) => o.name === t.name);
  for (const oi of oursAdded) {
    const o = oursViews[oi]!;
    const pairedTi = pairedAdded.get(oi);
    if (pairedTi !== undefined) {
      const t = theirsViews[pairedTi]!;
      const one = canonicalJson(o) === canonicalJson(t) ? cloneSafe(t) : mergeViewFields(undefined, o, t, conflicts, prefer, columns);
      places.set(one, { ours: oi, theirs: pairedTi });
      resolved.set(pairedTi, one);
    } else {
      const added = cloneSafe(o);
      places.set(added, { ours: oi });
      extraOurs.push(added);
    }
  }
  const inOrder = (toBase: Map<number, number>): number[] => [...toBase.entries()].sort((a, b) => a[0] - b[0]).map(([, bi]) => bi);
  const common = new Set(inOrder(oursToBase).filter((bi) => inOrder(theirsToBase).includes(bi)));
  const [mine, other] = [inOrder(oursToBase), inOrder(theirsToBase)].map((list) => list.filter((bi) => common.has(bi))) as [number[], number[]];
  const straight = canonicalJson([...common].sort((a, b) => a - b));
  const [oursMoved, theirsMoved] = [canonicalJson(mine) !== straight, canonicalJson(other) !== straight];
  const sureOrder = (list: number[]) => canonicalJson(list.filter((bi) => !oursAlign.unsure.has(bi) && !theirsAlign.unsure.has(bi)));
  const sureStraight = sureOrder([...common].sort((a, b) => a - b));
  if (sureOrder(mine) !== sureStraight && sureOrder(other) !== sureStraight && sureOrder(mine) !== sureOrder(other)) conflicts.push({ path: "views", kind: "field" });
  let order = [...resolved.keys()].sort((a, b) => a - b);
  if (oursMoved && (!theirsMoved || prefer === "ours")) {
    const baseToTi = new Map([...theirsToBase.entries()].map(([ti, bi]) => [bi, ti]));
    let slot = 0;
    order = order.map((ti) => (common.has(theirsToBase.get(ti) ?? -1) ? baseToTi.get(mine[slot++]!)! : ti));
  }
  const views = order.map((ti) => resolved.get(ti)!);
  for (const view of extraOurs) {
    const oi = places.get(view)!.ours!;
    const replaces = !oursAlign.matched.has(oi) && baseViews.length === oursViews.length && oursAlign.toSide[oi] === null;
    views.splice(replaces ? oi : views.length, 0, view);
  }
  const named = (list: readonly BaseViewConfig[], name: string): number => list.filter((view) => view.name === name).length;
  for (const name of new Set(views.map((view) => view.name))) {
    if (named(views, name) <= Math.max(named(oursViews, name), named(theirsViews, name))) continue;
    conflicts.push({ path: `views.${name}.name`, kind: "field" });
    for (const view of views) {
      const from = origins.get(view);
      if (view.name === name && from && from[prefer] !== name) view.name = from.was;
    }
  }
  const pairing = ({ toSide }: AlignedSide): ViewMatch => (_base, side) => side.map((_view, at) => (toSide.includes(at) ? toSide.indexOf(at) : null));
  return { views, places: views.map((view) => places.get(view)!), pairs: { ours: pairing(oursAlign), theirs: pairing(theirsAlign) } };
}

interface ViewPieces { shown: string; starts: number[]; end: number; pieces: string[]; }

function viewPieces(raw: string): ViewPieces | null {
  const shown = baseView(raw);
  const doc = parseDocument(shown);
  const tops = topStarts(shown, doc);
  if (!tops || !isMap(doc.contents)) return null;
  const top = doc.contents.items.findIndex((pair) => keyNameOf(pair.key) === "views");
  const seq = doc.contents.items[top]?.value;
  if (!isSeq(seq)) return null;
  const end = tops[top + 1] ?? shown.length;
  const bounds = seqBounds(shown, seq, tops[top]!, end);
  return bounds && bounds.starts.length > 0 ? { shown, starts: bounds.starts, end: bounds.end, pieces: sliceByStarts(shown, bounds.starts, bounds.end) } : null;
}

const commentsIn = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("#"));
const viewCommentLists = (raw: string): string[][] | null => { const side = viewPieces(raw); return side ? commentsInRanges(side.shown, side.starts, side.end) : null; };

function viewNotes(raw: string): string[] {
  if (!raw.includes("#")) return [];
  const lists = viewCommentLists(raw);
  if (lists) return lists.map((list) => list.sort().join("\n"));
  const seq = parseDocument(baseView(raw)).get("views", true);
  if (!isSeq(seq)) return [];
  return seq.items.map((item) => {
    const out: string[] = [];
    collectNotes(item, out);
    return out.flatMap((text) => text.split("\n").map((line) => `#${line}`.trimEnd())).sort().join("\n");
  });
}

function dropRepeatedNotes(source: string, [base, ours, theirs]: readonly [string, string, string], places: readonly ViewPlace[], carriedNotes: ReadonlyMap<string, number>): string {
  const read = source.includes("#") ? viewPieces(source) : null;
  if (!read || read.pieces.length !== places.length) return source;
  const { shown, starts, pieces } = read;
  const whole = commentsIn(shown);
  if (whole.length === 0) return source;
  const times = (list: readonly string[], line: string): number => list.filter((one) => one === line).length;
  const files = [base, ours, theirs].map((raw) => yamlComments(baseView(raw)).map((comment) => comment.text));
  const [mine, other] = [viewCommentLists(ours), viewCommentLists(theirs)];
  const held = (side: string[][] | null, at: number | undefined): string[] => (at === undefined ? [] : (side?.[at] ?? []));
  const owned = places.map((place) => [held(mine, place.ours), held(other, place.theirs)] as const);
  const above = (piece: string): string => piece.slice(0, Math.max(0, piece.search(/^[ \t]*-/m)));
  const lines = shown.split("\n");
  const firstLine = (j: number): number => shown.slice(0, starts[j]).split("\n").length - 1;
  const revived = new Set<number>();
  const carried = new Set<number>();
  places.forEach((place, j) => {
    if (!place.revived) return;
    const [remover, keeper] = place.ours === undefined ? (["ours", "theirs"] as const) : (["theirs", "ours"] as const);
    const replacements = places.flatMap((next, k) => (!next.revived && next[remover] !== undefined && next[keeper] === undefined ? commentsIn(above(pieces[k]!)) : []));
    pieces[j]!.split("\n").slice(0, -1).forEach((line, at) => {
      revived.add(firstLine(j) + at);
      if (at < above(pieces[j]!).split("\n").length - 1 && replacements.includes(line.trim())) carried.add(firstLine(j) + at);
    });
  });
  const drop = new Set<number>();
  for (const comment of new Set(whole)) {
    const at = lines.flatMap((line, index) => (line.trim() === comment ? [index] : []));
    const written = Math.max(...files.map((list) => times(list, comment)));
    const views = owned.reduce((sum, [a, b]) => sum + Math.max(times(a, comment), times(b, comment)), 0);
    const spare = [...at].reverse().sort((a, b) => Number(carried.has(b)) - Number(carried.has(a)) || Number(revived.has(b)) - Number(revived.has(a)));
    const moved = times(files[0]!, comment) === 1 && at.some((index) => carried.has(index)) ? 1 : 0;
    for (const index of spare.slice(0, Math.max(0, at.length - Math.max(written, views) - (carriedNotes.get(comment) ?? 0), moved))) drop.add(index);
  }
  if (drop.size === 0) return source;
  const out = lines.filter((_line, index) => !drop.has(index)).join("\n");
  return semanticMeaning(out) === semanticMeaning(shown) ? applyBaseEdit(source, out) : source;
}

function writeAsSaid(source: string, merged: BaseDocumentSpec, sides: ReadonlyArray<{ raw: string; said: BaseDocumentSpec }>): string {
  const parsed = parseBaseDocument(source).spec;
  const now = saidBase(source, parsed);
  if (now === null || canonicalJson(now) === canonicalJson(merged)) return source;
  const kind = (path: BaseSaidPath, value: unknown): string => canonicalJson([path.map((step) => (typeof step === "number" ? 0 : step)), value]);
  const written = new Map<string, unknown>();
  for (const side of sides) {
    const doc = parseDocument(baseView(side.raw));
    for (const [path, value] of saidLeaves(side.said)) if (!written.has(kind(path, value))) written.set(kind(path, value), doc.getIn(path, true));
  }
  const byPath = (said: BaseDocumentSpec) => new Map(saidLeaves(said).map((leaf) => [JSON.stringify(leaf[0]), leaf]));
  const [want, have] = [byPath(merged), byPath(now)];
  return writeSpec(source, parsed, (doc) => {
    let changed = false;
    for (const key of new Set([...have.keys(), ...want.keys()])) {
      const [to, from] = [want.get(key), have.get(key)];
      if (to && from && canonicalJson(to[1]) === canonicalJson(from[1])) continue;
      const node = to ? written.get(kind(to[0], to[1])) : undefined;
      if (!to) removeAt(doc, from![0]);
      else if (isNode(node)) doc.setIn(to[0], node.clone());
      else continue;
      changed = true;
    }
    return changed;
  });
}

function mergeWholeFiles(raws: readonly [string, string, string], specs: Record<MergePrefer, BaseDocumentSpec>, prefer: MergePrefer): BaseMergeResult {
  const baseNotes = commentLines(raws[0]);
  const [base, ours, theirs] = raws.map((raw) => `${canonicalJson(stableNodeValue(parseDocument(baseView(raw)).contents))}\n${commentLines(raw) || baseNotes}`);
  const side: MergePrefer | null = ours === theirs || ours === base ? "theirs" : theirs === base ? "ours" : null;
  const conflicts: BaseMergeConflict[] = side === null ? [{ path: "source", kind: "field" }] : [];
  const source = (side ?? prefer) === "ours" ? raws[1] : raws[2];
  return { ok: true, spec: specs[side ?? prefer], source, conflicts, changed: source !== raws[2] };
}

export function mergeBase(baseRaw: string, oursRaw: string, theirsRaw: string, opts?: { prefer?: MergePrefer; theirNames?: ReadonlyMap<string, string>; ourNames?: ReadonlyMap<string, string> }): BaseMergeResult {
  if (baseProblem(baseRaw) !== null || baseProblem(oursRaw) !== null || baseProblem(theirsRaw) !== null) return { ok: false };
  const [baseParsed, oursParsed, theirsParsed] = [parseBaseDocument(baseRaw), parseBaseDocument(oursRaw), parseBaseDocument(theirsRaw)];
  if (!baseParsed.ok || !oursParsed.ok || !theirsParsed.ok) return { ok: false };
  const prefer: MergePrefer = opts?.prefer ?? "theirs";
  const conflicts: BaseMergeConflict[] = [];
  const [base, ours, theirs] = [saidBase(baseRaw, baseParsed.spec), saidBase(oursRaw, oursParsed.spec), saidBase(theirsRaw, theirsParsed.spec)];
  if (!base || !ours || !theirs) return mergeWholeFiles([baseRaw, oursRaw, theirsRaw], { ours: oursParsed.spec, theirs: theirsParsed.spec }, prefer);
  const [baseNotes, oursNotes, theirsNotes] = [commentLines(baseRaw), commentLines(oursRaw), commentLines(theirsRaw)];
  const [oursBare, theirsBare] = [oursNotes, theirsNotes].map((notes) => notes === "" && baseNotes !== "");
  if (canonicalJson(base) === canonicalJson(ours) && canonicalJson(base) === canonicalJson(theirs)) {
    let side: MergePrefer | null = null;
    if (oursRaw === theirsRaw) side = "theirs";
    else if (oursBare !== theirsBare) side = oursBare ? "theirs" : "ours";
    else if (oursRaw === baseRaw || (oursNotes === baseNotes && theirsNotes !== baseNotes)) side = "theirs";
    else if (theirsRaw === baseRaw || (theirsNotes === baseNotes && oursNotes !== baseNotes)) side = "ours";
    else conflicts.push({ path: "source", kind: "field" });
    const source = (side ?? prefer) === "ours" ? oursRaw : theirsRaw;
    return { ok: true, spec: (side ?? prefer) === "ours" ? oursParsed.spec : theirsParsed.spec, source, conflicts, changed: source !== theirsRaw };
  }
  const filters = mergeValue("filters", base.filters, ours.filters, theirs.filters, conflicts, prefer);
  const formulas = mergeRecord("formulas", base.formulas, ours.formulas, theirs.formulas, conflicts, prefer);
  const properties = mergeRecord("properties", base.properties, ours.properties, theirs.properties, conflicts, prefer);
  const summaries = mergeRecord("summaries", base.summaries, ours.summaries, theirs.summaries, conflicts, prefer);
  const extra = mergeRecord("extra", base.extra, ours.extra, theirs.extra, conflicts, prefer);
  const notes: ViewNotes = { base: viewNotes(baseRaw), ours: oursBare ? null : viewNotes(oursRaw), theirs: theirsBare ? null : viewNotes(theirsRaw), theirNames: opts?.theirNames, ourNames: opts?.ourNames };
  const columns = columnMerge([baseRaw, oursRaw, theirsRaw]);
  const { views, places, pairs } = mergeViews(base.views, ours.views, theirs.views, conflicts, prefer, notes, columns);
  const said: BaseDocumentSpec = { ...(filters !== undefined ? { filters } : {}), formulas, properties, summaries, views, ...(Object.keys(extra).length > 0 ? { extra } : {}) };
  const spec = readBase(said);
  const sideDocs = { ours: { raw: oursRaw, said: ours }, theirs: { raw: theirsRaw, said: theirs } };
  const write = (raw: string, side: MergePrefer): string => {
    const there = parseBaseDocument(raw).spec;
    const from = places?.map((place) => place[side] ?? null) ?? matchExistingViews(there.views, spec.views);
    const bring = (doc: Document): boolean => {
      let brought = carryFirstComment(doc, from);
      from.forEach((at, j) => {
        const place = places?.[j];
        const other: MergePrefer = side === "ours" ? "theirs" : "ours";
        const index = place?.revived ? place[other] : undefined;
        if (at !== null || index === undefined) return;
        const theirSide = sideDocs[other];
        const seq = parseDocument(baseView(theirSide.raw)).get("views", true);
        const node = isSeq(seq) ? seq.items[index] : undefined;
        if (!isMap(node) || canonicalJson(theirSide.said.views[index]) !== canonicalJson(said.views[j])) return;
        const copy = node.clone() as YAMLMap;
        if (index === 0 && (seq as YAMLSeq).commentBefore) copy.commentBefore = (seq as YAMLSeq).commentBefore;
        doc.setIn(["views", j], copy);
        brought = true;
      });
      from.forEach((at, j) => {
        const place = places?.[j];
        if (at === null || !columns.woven.has(said.views[j]!)) return;
        const other: MergePrefer = side === "ours" ? "theirs" : "ours";
        brought = rewriteColumns(columns, doc, j, { raw, at }, { raw: sideDocs[other].raw, at: place![other]! }, said.views[j]!.order!) || brought;
      });
      return brought;
    };
    return writeSpec(raw, readBase(said, { ...there, views: from.map((at) => (at === null ? undefined : there.views[at])) }), bring, () => from);
  };
  const project = (side: BaseDocumentSpec, match: ViewMatch): string => {
    const empty = baseParsed.spec.views.length > 0 && side.views.length === 0 && spec.views.length > 0;
    const from = empty ? [null] : match(baseParsed.spec.views, side.views);
    return writeSpec(baseRaw, empty ? { ...side, views: [{ type: "table", name: "" }] } : side, (doc) => carryFirstComment(doc, from), () => from);
  };
  let source: string;
  if (oursBare !== theirsBare) {
    source = oursBare ? write(theirsRaw, "theirs") : write(oursRaw, "ours");
  } else {
    const oursEditedComments = extractYamlComments(oursRaw) !== extractYamlComments(writeSpec(baseRaw, oursParsed.spec, undefined, pairs?.ours ?? matchRenamedViews));
    const theirsEditedComments = extractYamlComments(theirsRaw) !== extractYamlComments(writeSpec(baseRaw, theirsParsed.spec, undefined, pairs?.theirs ?? matchRenamedViews));
    if (oursEditedComments && !theirsEditedComments) source = write(oursRaw, "ours");
    else if (!oursEditedComments && theirsEditedComments) source = write(theirsRaw, "theirs");
    else if (oursEditedComments && theirsEditedComments) {
      const [oursOut, theirsOut] = [write(oursRaw, "ours"), write(theirsRaw, "theirs")];
      if (extractYamlComments(oursOut) !== extractYamlComments(theirsOut) || viewNotes(oursOut).join("\0") !== viewNotes(theirsOut).join("\0")) {
        conflicts.push({ path: "source", kind: "field" });
        source = prefer === "ours" ? oursOut : theirsOut;
      } else source = theirsOut;
    } else source = prefer === "ours" && conflicts.length > 0 ? write(oursRaw, "ours") : write(theirsRaw, "theirs");
  }
  source = writeAsSaid(source, said, [{ raw: theirsRaw, said: theirs }, { raw: oursRaw, said: ours }, { raw: baseRaw, said: base }]);
  if (places) source = dropRepeatedNotes(source, [baseRaw, oursRaw, theirsRaw], places, columns.carried);
  const wrote = saidBase(source, parseBaseDocument(source).spec);
  if (wrote === null || canonicalJson(wrote) !== canonicalJson(said)) conflicts.push({ path: "source", kind: "field" });
  else if (conflicts.length === 0 && (baseNotes !== "" || oursNotes !== "" || theirsNotes !== "")) {
    const [oRaw, tRaw] = [oursBare && !theirsBare ? project(oursParsed.spec, pairs?.ours ?? matchRenamedViews) : oursRaw, theirsBare && !oursBare ? project(theirsParsed.spec, pairs?.theirs ?? matchRenamedViews) : theirsRaw];
    if (droppedComment([baseView(baseRaw), baseView(oRaw), baseView(tRaw)], baseView(source), [Boolean(oursBare), Boolean(theirsBare)], places)) conflicts.push({ path: "source", kind: "field" });
  }
  const asked = [...new Map(conflicts.map((conflict) => [`${conflict.kind}:${conflict.path}`, conflict])).values()];
  return { ok: true, spec, source, conflicts: asked, changed: source !== theirsRaw };
}
