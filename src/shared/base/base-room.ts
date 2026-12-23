import * as Y from "yjs";
import { baseProblem } from "./base";
import { mergeColumns } from "./base-columns";
import { mergeBase, patchBaseSpec, type BaseMergeConflict } from "./base-merge";
import {
  BASE_CHART_KEYS,
  chartWordOf,
  parseBaseDocument,
  type BaseDocumentSpec,
  type BaseViewConfig,
} from "./base-schema";
import {
  BASE_FORMULAS,
  BASE_META,
  BASE_PROPERTIES,
  BASE_SUMMARIES,
  BASE_VIEW_ORDER,
  BASE_VIEWS,
  columnKeys,
  columnsMark,
  digest,
  hasBaseRoots,
  heldColumns,
  readBaseEntries,
  resolvedBaseOrder,
  shownColumns,
} from "./base-entries";
import { BASE_FILL_FLOOR, fixedFill, holdBaseSource, isReadableBase, lineRuns, mergingText, patchTogether, rebaseText, rememberReadable, startShared, withSaved } from "./base-text";

export * from "./base-entries";
export { BASE_FILL_FLOOR, fixedFill };

export const LOCAL_BASE_ORIGIN = "base-local";
const BASELINE_KEY = "baseline";
const SOURCE_BASE_KEY = "sourceBase";

const BLOCKED_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const isSafeKey = (key: string): boolean => !BLOCKED_KEYS.has(key);

function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => isSafeKey(k) && Object.prototype.hasOwnProperty.call(rec, k) && rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

function cloneSafe<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return (value as unknown[]).map((item) => cloneSafe(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSafeKey(k) && v !== undefined) out[k] = cloneSafe(v);
  }
  return out as T;
}

function viewToEntries(view: BaseViewConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: view.type,
    name: view.name,
  };
  if (view.filters !== undefined) out.filters = cloneSafe(view.filters);
  if (view.order !== undefined) out.order = [...view.order];
  if (view.sort !== undefined) out.sort = view.sort.map((s) => ({ property: s.property, direction: s.direction }));
  if (view.groupBy !== undefined) out.groupBy = { property: view.groupBy.property, direction: view.groupBy.direction };
  if (view.groupOrder !== undefined) out.groupOrder = [...view.groupOrder];
  if (view.subGroupBy !== undefined) out.subGroupBy = { property: view.subGroupBy.property, direction: view.subGroupBy.direction };
  if (view.groupLists !== undefined) out.groupLists = view.groupLists;
  if (view.limit !== undefined) out.limit = view.limit;
  if (view.summaries !== undefined) out.summaries = cloneSafe(view.summaries);
  if (view.image !== undefined) out.image = view.image;
  if (view.imageAspectRatio !== undefined) out.imageAspectRatio = view.imageAspectRatio;
  if (view.imageFit !== undefined) out.imageFit = view.imageFit;
  if (view.cardSize !== undefined) out.cardSize = view.cardSize;
  if (view.dateProperty !== undefined) out.dateProperty = view.dateProperty;
  if (view.endDateProperty !== undefined) out.endDateProperty = view.endDateProperty;
  if (view.milestoneProperty !== undefined) out.milestoneProperty = view.milestoneProperty;
  if (view.defaultRange !== undefined) out.defaultRange = view.defaultRange;
  if (view.timelineScale !== undefined) out.timelineScale = view.timelineScale;
  if (view.coordinates !== undefined) out.coordinates = view.coordinates;
  if (view.markerIcon !== undefined) out.markerIcon = view.markerIcon;
  if (view.markerColor !== undefined) out.markerColor = view.markerColor;
  if (view.defaultZoom !== undefined) out.defaultZoom = view.defaultZoom;
  const extra: Record<string, unknown> = { ...view.extra };
  if (view.columnSize !== undefined) extra.columnSize = view.columnSize;
  if (view.rowHeight !== undefined) extra.rowHeight = view.rowHeight;
  for (const key of BASE_CHART_KEYS) {
    const held = chartWordOf(view, key);
    if (held !== undefined) out[key] = held;
    delete extra[key];
  }
  if (Object.keys(extra).length > 0) out.extra = cloneSafe(extra);
  return out;
}

function deterministicViewKey(name: string, used: ReadonlySet<string>): string {
  const base = `v:${name}`;
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base}#${i}`)) i += 1;
  return `${base}#${i}`;
}

function sanitizeRecord(next: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if (isSafeKey(k) && v !== undefined) clean[k] = cloneSafe(v);
  }
  return clean;
}

function readMapValue(val: unknown): unknown {
  return val instanceof Y.Text ? val.toJSON() : val instanceof Y.Map ? val.toJSON() : val;
}

function syncRecordMap(map: Y.Map<unknown>, next: Record<string, unknown>): void {
  const clean = sanitizeRecord(next);
  for (const key of [...map.keys()]) {
    if (!Object.prototype.hasOwnProperty.call(clean, key)) map.delete(key);
  }
  for (const [k, v] of Object.entries(clean)) {
    const curVal = readMapValue(map.get(k));
    if (!map.has(k) || canonicalJson(curVal) !== canonicalJson(v)) map.set(k, v);
  }
}

function diffRecordMap(map: Y.Map<unknown>, prev: Record<string, unknown>, next: Record<string, unknown>): void {
  const cleanPrev = sanitizeRecord(prev);
  const cleanNext = sanitizeRecord(next);
  for (const key of Object.keys(cleanPrev)) {
    if (!Object.prototype.hasOwnProperty.call(cleanNext, key)) map.delete(key);
  }
  for (const [k, v] of Object.entries(cleanNext)) {
    const hadPrev = Object.prototype.hasOwnProperty.call(cleanPrev, k);
    if (hadPrev && canonicalJson(cleanPrev[k]) === canonicalJson(v)) continue;
    const curVal = readMapValue(map.get(k));
    if (!map.has(k) || canonicalJson(curVal) !== canonicalJson(v)) map.set(k, v);
  }
}

const isColumns = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === "string") && new Set(value).size === value.length;

function columnListOf(meta: Y.Map<unknown>, view: string, order: string[]): { name: string; list: Y.Array<string> } {
  const held = heldColumns(meta, view, order);
  if (held) return held;
  const { lists } = columnKeys(view);
  const before = lists + columnsMark(meta, view)[0];
  for (let turn = 0; ; turn++) {
    const name = `${digest(JSON.stringify(order))}.${turn}`;
    if (!meta.has(lists + name)) startShared(meta, lists + name, () => Y.Array.from(order));
    const list = meta.get(lists + name);
    if (!(list instanceof Y.Array) || canonicalJson(list.toArray()) !== canonicalJson(order)) continue;
    for (const key of [...meta.keys()]) if (key.startsWith(lists) && key !== lists + name && key !== before) meta.delete(key);
    return { name, list: list as Y.Array<string> };
  }
}

function forgetColumns(doc: Y.Doc, view: string): void {
  const meta = doc.getMap<unknown>(BASE_META);
  const { lists, of } = columnKeys(view);
  for (const key of [...meta.keys()]) if (key === of || key.startsWith(lists)) meta.delete(key);
}

const viewValue = (map: Y.Map<unknown>, view: string, field: string): unknown => {
  const value = readMapValue(map.get(field));
  return field === "order" ? (shownColumns(map.doc!.getMap<unknown>(BASE_META), view, value) ?? value) : value;
};

function deleteViewValue(map: Y.Map<unknown>, view: string, field: string): void {
  if (field === "order") map.doc!.getMap<unknown>(BASE_META).delete(columnKeys(view).of);
  map.delete(field);
}

function setViewValue(map: Y.Map<unknown>, view: string, field: string, value: unknown): void {
  const order = map.get("order");
  const meta = map.doc!.getMap<unknown>(BASE_META);
  if (field === "order" && isColumns(order) && isColumns(value)) {
    const { name, list } = columnListOf(meta, view, order);
    const shown = [...new Set(list.toArray())];
    const added: number[] = [];
    for (const [fromA, toA, fromB, toB] of lineRuns(shown, value)) {
      const gone = new Set(shown.slice(fromA, toA));
      const held = list.toArray();
      for (let at = held.length - 1; at >= 0; at--) if (gone.has(held[at]!)) list.delete(at, 1);
      for (let at = fromB; at < toB; at++) added.push(at);
    }
    for (const at of added) list.insert(at === 0 ? 0 : list.toArray().indexOf(value[at - 1]!) + 1, [value[at]!]);
    meta.set(columnKeys(view).of, `${name}:${digest(JSON.stringify(value))}`);
  } else if (field === "order") meta.delete(columnKeys(view).of);
  map.set(field, value);
}

function updateViewMap(map: Y.Map<unknown>, view: string, entries: Record<string, unknown>): void {
  for (const key of [...map.keys()]) {
    if (!Object.prototype.hasOwnProperty.call(entries, key)) deleteViewValue(map, view, key);
  }
  for (const [k, v] of Object.entries(entries)) {
    if (!map.has(k) || canonicalJson(viewValue(map, view, k)) !== canonicalJson(v)) setViewValue(map, view, k, v);
  }
}

function diffViewMap(map: Y.Map<unknown>, view: string, prevEntries: Record<string, unknown>, nextEntries: Record<string, unknown>): void {
  for (const key of Object.keys(prevEntries)) {
    if (!Object.prototype.hasOwnProperty.call(nextEntries, key)) deleteViewValue(map, view, key);
  }
  for (const [k, v] of Object.entries(nextEntries)) {
    const hadPrev = Object.prototype.hasOwnProperty.call(prevEntries, k);
    if (hadPrev && canonicalJson(prevEntries[k]) === canonicalJson(v)) continue;
    const curVal = viewValue(map, view, k);
    const wanted = k === "order" ? (mergeColumns(prevEntries[k], v, curVal, "ours")?.list ?? v) : v;
    if (!map.has(k) || canonicalJson(curVal) !== canonicalJson(wanted)) setViewValue(map, view, k, wanted);
  }
}

function insertAfterPredecessor(order: Y.Array<string>, nextIds: readonly string[], pos: number): void {
  const arr = order.toArray();
  const held = new Set(arr);
  if (!nextIds.slice(pos + 1).some((id) => held.has(id))) {
    order.push([nextIds[pos]!]);
    return;
  }
  let at = 0;
  for (let j = pos - 1; j >= 0; j--) {
    const idx = arr.lastIndexOf(nextIds[j]!);
    if (idx >= 0) {
      at = idx + 1;
      break;
    }
  }
  order.insert(at, [nextIds[pos]!]);
}

function matchViewIndices(
  existing: ReadonlyArray<{ name: string; type: string }>,
  next: ReadonlyArray<{ name: string; type: string }>,
): Array<number | null> {
  const existingCounts = new Map<string, number>();
  for (const item of existing) existingCounts.set(item.name, (existingCounts.get(item.name) ?? 0) + 1);
  const nextCounts = new Map<string, number>();
  for (const view of next) nextCounts.set(view.name, (nextCounts.get(view.name) ?? 0) + 1);

  const usedExisting = new Set<number>();
  const matched: Array<number | null> = new Array<number | null>(next.length).fill(null);

  next.forEach((v, j) => {
    if (nextCounts.get(v.name) !== 1 || existingCounts.get(v.name) !== 1) return;
    const hit = existing.findIndex((item, i) => !usedExisting.has(i) && item.name === v.name);
    if (hit >= 0) {
      matched[j] = hit;
      usedExisting.add(hit);
    }
  });
  next.forEach((v, j) => {
    if (matched[j] !== null) return;
    const typedHit = existing.findIndex((item, i) => !usedExisting.has(i) && item.name === v.name && item.type === v.type);
    const hit = typedHit >= 0 ? typedHit : existing.findIndex((item, i) => !usedExisting.has(i) && item.name === v.name);
    if (hit >= 0) {
      matched[j] = hit;
      usedExisting.add(hit);
    }
  });
  next.forEach((v, j) => {
    if (matched[j] === null && j < existing.length && !usedExisting.has(j) && existing[j]!.type === v.type) {
      matched[j] = j;
      usedExisting.add(j);
    }
  });
  next.forEach((_v, j) => {
    if (matched[j] === null && j < existing.length && !usedExisting.has(j)) {
      matched[j] = j;
      usedExisting.add(j);
    }
  });
  return matched;
}

function readExistingViews(doc: Y.Doc): Array<{ key: string; name: string; type: string }> {
  const viewsMap = doc.getMap<Y.Map<unknown>>(BASE_VIEWS);
  const order = doc.getArray<string>(BASE_VIEW_ORDER);
  const existingKeys = resolvedBaseOrder(order.toArray(), new Set(viewsMap.keys()));
  return existingKeys.map((key) => {
    const m = viewsMap.get(key);
    const rawName = m instanceof Y.Map ? readMapValue(m.get("name")) : undefined;
    const rawType = m instanceof Y.Map ? readMapValue(m.get("type")) : undefined;
    return {
      key,
      name: typeof rawName === "string" ? rawName : "",
      type: typeof rawType === "string" ? rawType : "table",
    };
  });
}

function reorderedKeySet(baseIds: readonly string[], nextIds: readonly string[]): Set<string> {
  const pos = new Map<string, number>();
  baseIds.forEach((id, i) => pos.set(id, i));
  const seq = nextIds.filter((id) => pos.has(id));
  if (seq.length <= 1) return new Set();
  const dp: number[] = new Array<number>(seq.length).fill(1);
  const prev: number[] = new Array<number>(seq.length).fill(-1);
  let best = 0;
  for (let i = 0; i < seq.length; i++) {
    for (let j = 0; j < i; j++) {
      if (pos.get(seq[j]!)! < pos.get(seq[i]!)! && dp[j]! + 1 > dp[i]!) {
        dp[i] = dp[j]! + 1;
        prev[i] = j;
      }
    }
    if (dp[i]! > dp[best]!) best = i;
  }
  const keep = new Set<string>();
  for (let k = best; k >= 0; k = prev[k]!) keep.add(seq[k]!);
  return new Set(seq.filter((id) => !keep.has(id)));
}

function syncViews(doc: Y.Doc, views: readonly BaseViewConfig[]): void {
  const viewsMap = doc.getMap<Y.Map<unknown>>(BASE_VIEWS);
  const order = doc.getArray<string>(BASE_VIEW_ORDER);
  const existing = readExistingViews(doc);
  const matched = matchViewIndices(existing, views);

  const usedKeys = new Set<string>(matched.flatMap((idx) => (idx === null ? [] : [existing[idx]!.key])));
  const nextKeys: string[] = views.map((v, j) => {
    const idx = matched[j];
    if (typeof idx === "number") return existing[idx]!.key;
    const fresh = deterministicViewKey(v.name, usedKeys);
    usedKeys.add(fresh);
    return fresh;
  });

  const nextSet = new Set(nextKeys);
  for (const key of [...viewsMap.keys()]) {
    if (nextSet.has(key)) continue;
    viewsMap.delete(key);
    forgetColumns(doc, key);
  }
  views.forEach((view, j) => {
    const key = nextKeys[j]!;
    const entries = viewToEntries(view);
    const cur = viewsMap.get(key);
    if (cur instanceof Y.Map) {
      updateViewMap(cur, key, entries);
    } else {
      const fresh = new Y.Map<unknown>();
      for (const [k, v] of Object.entries(entries)) fresh.set(k, v);
      viewsMap.set(key, fresh);
    }
  });

  const current = order.toArray();
  const common = resolvedBaseOrder(current, new Set(current.filter((id) => nextSet.has(id))));
  const commonSet = new Set(common);
  const nextCommon = nextKeys.filter((id) => commonSet.has(id));
  if (canonicalJson(common) !== canonicalJson(nextCommon)) {
    order.delete(0, order.length);
    if (nextKeys.length > 0) order.push(nextKeys);
    return;
  }
  for (let i = current.length - 1; i >= 0; i--) {
    if (!nextSet.has(current[i]!)) order.delete(i, 1);
  }
  const had = new Set(current);
  nextKeys.forEach((id, pos) => {
    if (!had.has(id)) insertAfterPredecessor(order, nextKeys, pos);
  });
}

function diffViews(doc: Y.Doc, prevViews: readonly BaseViewConfig[], nextViews: readonly BaseViewConfig[]): void {
  const viewsMap = doc.getMap<Y.Map<unknown>>(BASE_VIEWS);
  const order = doc.getArray<string>(BASE_VIEW_ORDER);
  const existing = readExistingViews(doc);
  const prevToExisting = matchViewIndices(existing, prevViews);
  const prevKeys: Array<string | null> = prevToExisting.map((idx) => (idx === null ? null : existing[idx]!.key));
  const nextToPrev = matchViewIndices(prevViews, nextViews);

  const usedKeys = new Set<string>(viewsMap.keys());
  const keptPrevIndices = new Set<number>();
  const resolved: Array<{ key: string; view: BaseViewConfig; prevView: BaseViewConfig | null }> = [];

  nextViews.forEach((view, j) => {
    const pi = nextToPrev[j];
    if (typeof pi === "number") {
      keptPrevIndices.add(pi);
      const existingKey = prevKeys[pi]!;
      if (existingKey !== null && viewsMap.has(existingKey)) {
        resolved.push({ key: existingKey, view, prevView: prevViews[pi]! });
        return;
      }
      if (canonicalJson(viewToEntries(prevViews[pi]!)) === canonicalJson(viewToEntries(view))) {
        return;
      }
    }
    const fresh = deterministicViewKey(view.name, usedKeys);
    usedKeys.add(fresh);
    resolved.push({ key: fresh, view, prevView: null });
  });

  const deletedKeys = new Set<string>();
  prevKeys.forEach((key, i) => {
    if (key !== null && !keptPrevIndices.has(i)) {
      deletedKeys.add(key);
      viewsMap.delete(key);
      forgetColumns(doc, key);
    }
  });

  for (const item of resolved) {
    const entries = viewToEntries(item.view);
    const cur = viewsMap.get(item.key);
    if (cur instanceof Y.Map && item.prevView !== null) {
      diffViewMap(cur, item.key, viewToEntries(item.prevView), entries);
    } else if (cur instanceof Y.Map) {
      updateViewMap(cur, item.key, entries);
    } else {
      const fresh = new Y.Map<unknown>();
      for (const [k, v] of Object.entries(entries)) fresh.set(k, v);
      viewsMap.set(item.key, fresh);
    }
  }

  const nextKeyList = resolved.map((item) => item.key);
  const nextKeySet = new Set(nextKeyList);
  const prevSurviving = prevKeys.filter((k): k is string => k !== null && !deletedKeys.has(k) && nextKeySet.has(k));
  const nextSurviving = nextKeyList.filter((k) => prevSurviving.includes(k));
  const moved = reorderedKeySet(prevSurviving, nextSurviving);

  for (let i = order.length - 1; i >= 0; i--) {
    const id = order.get(i);
    if (deletedKeys.has(id) || moved.has(id)) order.delete(i, 1);
  }
  const placed = new Set(order.toArray());
  nextKeyList.forEach((id, pos) => {
    if (!placed.has(id) && viewsMap.has(id)) {
      insertAfterPredecessor(order, nextKeyList, pos);
      placed.add(id);
    }
  });
}

function writeSpecToDoc(doc: Y.Doc, spec: BaseDocumentSpec): void {
  const meta = doc.getMap<unknown>(BASE_META);
  if (spec.filters === undefined) {
    if (meta.has("filters")) meta.delete("filters");
  } else {
    const nextFilters = cloneSafe(spec.filters);
    if (!meta.has("filters") || canonicalJson(meta.get("filters")) !== canonicalJson(nextFilters)) {
      meta.set("filters", nextFilters);
    }
  }
  const cleanExtra = spec.extra ? cloneSafe(spec.extra) : {};
  if (Object.keys(cleanExtra).length === 0) {
    if (meta.has("extra")) meta.delete("extra");
  } else if (!meta.has("extra") || canonicalJson(meta.get("extra")) !== canonicalJson(cleanExtra)) {
    meta.set("extra", cleanExtra);
  }
  syncRecordMap(doc.getMap<unknown>(BASE_FORMULAS), spec.formulas);
  syncRecordMap(doc.getMap<unknown>(BASE_PROPERTIES), spec.properties);
  syncRecordMap(doc.getMap<unknown>(BASE_SUMMARIES), spec.summaries);
  syncViews(doc, spec.views);
}

function writeFill(doc: Y.Doc, source: string, spec: BaseDocumentSpec, how: "fill" | "replaced"): void {
  doc.transact(() => {
    writeSpecToDoc(doc, spec);
    const meta = doc.getMap<unknown>(BASE_META);
    meta.set(BASELINE_KEY, source);
    holdBaseSource(meta, source, how);
  }, LOCAL_BASE_ORIGIN);
}

function holdsSettings(doc: Y.Doc): boolean {
  const maps = [BASE_META, BASE_VIEWS, BASE_FORMULAS, BASE_PROPERTIES, BASE_SUMMARIES];
  return maps.some((name) => doc.getMap(name).size > 0) || doc.getArray(BASE_VIEW_ORDER).length > 0;
}

type MarkFill = (author: number, upTo: number) => void;

function fillRoom(doc: Y.Doc, source: string, spec: BaseDocumentSpec, markFill?: MarkFill): number {
  if (markFill === undefined || holdsSettings(doc)) {
    writeFill(doc, source, spec, "replaced");
    markFill?.(doc.clientID, 0);
    return doc.clientID;
  }
  const { author, update } = fixedFill((into) => writeFill(into, source, spec, "fill"));
  markFill(author, Y.parseUpdateMeta(update).to.get(author) ?? 0);
  Y.applyUpdate(doc, update, LOCAL_BASE_ORIGIN);
  return author;
}

function diffSpecToDoc(doc: Y.Doc, prev: BaseDocumentSpec, next: BaseDocumentSpec): void {
  const meta = doc.getMap<unknown>(BASE_META);
  if (canonicalJson(prev.filters) !== canonicalJson(next.filters)) {
    if (next.filters === undefined) meta.delete("filters");
    else meta.set("filters", cloneSafe(next.filters));
  }
  const prevExtra = prev.extra ? sanitizeRecord(prev.extra) : {};
  const nextExtra = next.extra ? sanitizeRecord(next.extra) : {};
  if (canonicalJson(prevExtra) !== canonicalJson(nextExtra)) {
    const curRaw = meta.get("extra");
    const merged: Record<string, unknown> =
      typeof curRaw === "object" && curRaw !== null && !Array.isArray(curRaw)
        ? sanitizeRecord(curRaw as Record<string, unknown>)
        : {};
    for (const k of Object.keys(prevExtra)) {
      if (!Object.prototype.hasOwnProperty.call(nextExtra, k)) delete merged[k];
    }
    for (const [k, v] of Object.entries(nextExtra)) {
      if (!Object.prototype.hasOwnProperty.call(prevExtra, k) || canonicalJson(prevExtra[k]) !== canonicalJson(v)) {
        merged[k] = v;
      }
    }
    if (Object.keys(merged).length === 0) meta.delete("extra");
    else meta.set("extra", merged);
  }
  diffRecordMap(doc.getMap<unknown>(BASE_FORMULAS), prev.formulas, next.formulas);
  diffRecordMap(doc.getMap<unknown>(BASE_PROPERTIES), prev.properties, next.properties);
  diffRecordMap(doc.getMap<unknown>(BASE_SUMMARIES), prev.summaries, next.summaries);
  diffViews(doc, prev.views, next.views);
}

function textToKeep(doc: Y.Doc): string | null {
  if (!hasBaseRoots(doc)) return null;
  const meta = doc.getMap<unknown>(BASE_META);
  const stored = meta.get(SOURCE_BASE_KEY) ?? meta.get(BASELINE_KEY);
  return typeof stored === "string" && baseProblem(stored) === null ? readBaseSource(doc) : null;
}

export function applyBaseRoomEdit(
  doc: Y.Doc,
  prevSource: string,
  nextSource: string,
  opts?: { keepText?: boolean },
): boolean {
  if (baseProblem(nextSource) !== null) return false;
  const parsed = parseBaseDocument(nextSource);
  if (!parsed.ok) return false;
  if (prevSource === nextSource) return true;
  rememberReadable(nextSource);
  const prevParsed = baseProblem(prevSource) === null ? parseBaseDocument(prevSource) : null;
  const roomText = opts?.keepText ? textToKeep(doc) : null;
  doc.transact(() => {
    const merges = hasBaseRoots(doc) && prevParsed?.ok === true;
    const meta = doc.getMap<unknown>(BASE_META);
    const merging = mergingText(meta);
    const stored = meta.get(SOURCE_BASE_KEY);
    const basis = merging ?? (typeof stored === "string" && isReadableBase(stored) ? stored : null);
    let seen: string | null = null;
    if (merges && prevParsed?.ok) {
      if (basis !== null && roomText === null) {
        seen = basis === prevSource ? prevSource : patchTogether(basis, stored as string, readBaseEntries(doc));
      }
      diffSpecToDoc(doc, prevParsed.spec, parsed.spec);
    } else {
      writeSpecToDoc(doc, parsed.spec);
    }
    let text = nextSource;
    let how: "typed" | "replaced" = seen === null ? "replaced" : "typed";
    if (roomText !== null) {
      text = patchBaseSpec(roomText, readBaseEntries(doc));
      how = "typed";
    } else if (seen !== null) {
      const together = rebaseText(prevSource, nextSource, seen);
      if (isReadableBase(together)) text = together;
    }
    const unchanged = roomText === null ? text === stored && (merging === null || merging === text) : text === roomText;
    const merged = seen !== null && basis !== null && seen !== basis ? rebaseText(seen, text, basis) : text;
    if (!unchanged) holdBaseSource(meta, text, how, merged);
  }, LOCAL_BASE_ORIGIN);
  return true;
}

export function replaceBaseRoom(doc: Y.Doc, nextSource: string, baseline: string = nextSource): boolean {
  if (baseProblem(nextSource) !== null) return false;
  const parsed = parseBaseDocument(nextSource);
  if (!parsed.ok) return false;
  doc.transact(() => {
    writeSpecToDoc(doc, parsed.spec);
    const meta = doc.getMap<unknown>(BASE_META);
    meta.set(BASELINE_KEY, baseline);
    holdBaseSource(meta, nextSource, "replaced");
  }, LOCAL_BASE_ORIGIN);
  return true;
}

export function baseRoomBaseline(doc: Y.Doc): string | null {
  if (!doc.share.has(BASE_META)) return null;
  const baseline = doc.getMap<unknown>(BASE_META).get(BASELINE_KEY);
  return typeof baseline === "string" ? baseline : null;
}

export function setBaseRoomBaseline(doc: Y.Doc, baseline: string): void {
  doc.transact(() => {
    const meta = doc.getMap<unknown>(BASE_META);
    if (meta.get(BASELINE_KEY) !== baseline) meta.set(BASELINE_KEY, baseline);
  }, LOCAL_BASE_ORIGIN);
}

export function markBaseSaved(doc: Y.Doc, source: string): void {
  doc.transact(() => {
    const meta = doc.getMap<unknown>(BASE_META);
    const prevBaseline = meta.get(BASELINE_KEY);
    const prevSourceBase = meta.get(SOURCE_BASE_KEY);
    if (prevBaseline !== source) meta.set(BASELINE_KEY, source);
    if ((prevSourceBase === undefined || prevSourceBase === prevBaseline) && prevSourceBase !== source) {
      const merging = mergingText(meta);
      if (merging !== null && merging !== source && merging !== prevBaseline) holdBaseSource(meta, source, "typed", withSaved(typeof prevBaseline === "string" ? prevBaseline : source, merging, source));
      else holdBaseSource(meta, source, merging === source ? "typed" : "replaced");
    }
  }, LOCAL_BASE_ORIGIN);
}

export function readBaseSource(doc: Y.Doc, fallbackBaseline?: string | null): string {
  const spec = readBaseEntries(doc);
  const meta = doc.share.has(BASE_META) ? doc.getMap<unknown>(BASE_META) : null;
  const sourceBase = meta?.get(SOURCE_BASE_KEY);
  const baseline = meta?.get(BASELINE_KEY);
  const raw =
    typeof sourceBase === "string"
      ? sourceBase
      : typeof baseline === "string"
        ? baseline
        : (fallbackBaseline ?? "");
  const merging = meta ? mergingText(meta) : null;
  return merging === null ? patchBaseSpec(raw, spec) : patchTogether(merging, raw, spec);
}

export type BaseReconcileResult =
  | { kind: "seeded"; author: number }
  | { kind: "current" }
  | { kind: "merged"; source: string; conflicts: BaseMergeConflict[] }
  | { kind: "conflicts"; conflicts: BaseMergeConflict[]; roomSource: string; gitSource: string }
  | { kind: "unseedable" };

export function reconcileBaseRoom(
  doc: Y.Doc,
  gitSource: string,
  opts?: { holdConflicts?: boolean; prefer?: "theirs" | "ours"; markFill?: MarkFill },
): BaseReconcileResult {
  if (baseProblem(gitSource) !== null) return { kind: "unseedable" };
  const parsed = parseBaseDocument(gitSource);
  if (!parsed.ok) return { kind: "unseedable" };

  const baseline = baseRoomBaseline(doc);
  if (baseline === null) {
    return { kind: "seeded", author: fillRoom(doc, gitSource, parsed.spec, opts?.markFill) };
  }
  if (baseline === gitSource) return { kind: "current" };

  const roomSource = readBaseSource(doc, baseline);
  if (roomSource === gitSource) {
    markBaseSaved(doc, gitSource);
    return { kind: "merged", source: gitSource, conflicts: [] };
  }
  const merged = mergeBase(baseline, roomSource, gitSource, opts?.prefer ? { prefer: opts.prefer } : undefined);
  if (!merged.ok) return { kind: "unseedable" };
  if (opts?.holdConflicts && merged.conflicts.length > 0) {
    return { kind: "conflicts", conflicts: merged.conflicts, roomSource, gitSource };
  }
  doc.transact(() => {
    writeSpecToDoc(doc, merged.spec);
    const meta = doc.getMap<unknown>(BASE_META);
    meta.set(BASELINE_KEY, gitSource);
    holdBaseSource(meta, merged.source, "replaced");
  }, LOCAL_BASE_ORIGIN);
  return { kind: "merged", source: merged.source, conflicts: merged.conflicts };
}

export type BaseFreshReconcileResult = BaseReconcileResult | { kind: "retry" };

export async function reconcileBaseRoomFresh<G extends { source: string }>(
  doc: Y.Doc,
  fileSource: string,
  readGit: () => Promise<G>,
  opts?: { holdConflicts?: boolean; prefer?: "theirs" | "ours"; markFill?: MarkFill },
): Promise<{ result: BaseFreshReconcileResult; git: G | null }> {
  const baseline = baseRoomBaseline(doc);
  if (baseline === null || baseline === fileSource) {
    return { result: reconcileBaseRoom(doc, fileSource, opts), git: null };
  }
  let fresh: G;
  try {
    fresh = await readGit();
  } catch {
    return { result: { kind: "retry" }, git: null };
  }
  if (fresh.source === fileSource) {
    return { result: reconcileBaseRoom(doc, fileSource, opts), git: null };
  }
  return { result: reconcileBaseRoom(doc, fresh.source, opts), git: fresh };
}
