import * as Y from "yjs";
import {
  BASE_CHART_KEYS,
  holdChartWord,
  type BaseDocumentSpec,
  type BaseFilterNode,
  type BaseGroupBy,
  type BasePropertyConfig,
  type BaseSortDirection,
  type BaseSortRule,
  type BaseViewConfig,
} from "./base-schema";

export const BASE_META = "base:meta";
export const BASE_FORMULAS = "base:formulas";
export const BASE_PROPERTIES = "base:properties";
export const BASE_SUMMARIES = "base:summaries";
export const BASE_VIEWS = "base:views";
export const BASE_VIEW_ORDER = "base:viewOrder";

const COLUMNS = "columns:";
const COLUMNS_OF = "columnsOf:";

export function digest(input: string): string {
  return [0x811c9dc5, 0x9e3779b9]
    .map((seed) => {
      let h = seed;
      for (let i = 0; i < input.length; i++) h = Math.imul(h ^ input.charCodeAt(i), 0x01000193) >>> 0;
      return h.toString(16).padStart(8, "0");
    })
    .join("");
}

export const columnKeys = (view: string) => ({ lists: `${COLUMNS}${digest(view)}-`, of: `${COLUMNS_OF}${digest(view)}` });

export function columnsMark(meta: Y.Map<unknown>, view: string): string[] {
  const mark = meta.get(columnKeys(view).of);
  return typeof mark === "string" ? mark.split(":") : [];
}

export function heldColumns(meta: Y.Map<unknown>, view: string, order: unknown): { name: string; list: Y.Array<string> } | null {
  const [name, hash] = columnsMark(meta, view);
  const list = name && Array.isArray(order) && hash === digest(JSON.stringify(order)) ? meta.get(columnKeys(view).lists + name) : null;
  return list instanceof Y.Array ? { name: name!, list: list as Y.Array<string> } : null;
}

export function shownColumns(meta: Y.Map<unknown>, view: string, order: unknown): string[] | null {
  const shown = [...new Set(heldColumns(meta, view, order)?.list.toArray())];
  return shown.length > 0 ? shown : null;
}

const BASE_ROOTS = [
  BASE_META,
  BASE_FORMULAS,
  BASE_PROPERTIES,
  BASE_SUMMARIES,
  BASE_VIEWS,
  BASE_VIEW_ORDER,
] as const;

const BLOCKED_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const KNOWN_TOP_KEYS = new Set(["filters", "formulas", "properties", "summaries", "views"]);
const KNOWN_VIEW_KEYS = new Set([
  "type",
  "name",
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
]);

function isSafeKey(key: string): boolean {
  return !BLOCKED_KEYS.has(key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 32 || value === null || value === undefined) return null;
  if (value instanceof Y.Text) return value.toJSON();
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSafeKey(k) && v !== undefined) out[k] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

function readDirection(value: unknown): BaseSortDirection {
  return typeof value === "string" && value.trim().toUpperCase() === "DESC" ? "DESC" : "ASC";
}

function readFilterNode(value: unknown, depth = 0): BaseFilterNode | undefined {
  if (depth > 32 || !isPlainRecord(value)) return undefined;
  const kind = value.kind;
  if (kind === "expr" && typeof value.expr === "string" && value.expr.trim() !== "") {
    return { kind: "expr", expr: value.expr };
  }
  if ((kind === "and" || kind === "or" || kind === "not") && Array.isArray(value.items)) {
    const items: BaseFilterNode[] = [];
    for (const item of value.items) {
      const parsed = readFilterNode(item, depth + 1);
      if (parsed) items.push(parsed);
    }
    return { kind, items };
  }
  return undefined;
}

function readStringMap(map: Y.Map<unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = [...map.keys()].filter(isSafeKey).sort();
  for (const key of keys) {
    const raw = map.get(key);
    const val = raw instanceof Y.Text ? raw.toJSON() : raw;
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

function readPropertyConfig(raw: unknown): BasePropertyConfig {
  if (!isPlainRecord(raw)) return {};
  const out: BasePropertyConfig = {};
  if (typeof raw.displayName === "string") out.displayName = raw.displayName;
  if (typeof raw.format === "string") out.format = raw.format;
  const extra: Record<string, unknown> = {};
  if (isPlainRecord(raw.extra)) {
    for (const [k, v] of Object.entries(raw.extra)) {
      if (isSafeKey(k) && v !== undefined) extra[k] = sanitizeValue(v, 1);
    }
  }
  for (const [k, v] of Object.entries(raw)) {
    if (k === "displayName" || k === "format" || k === "extra" || !isSafeKey(k) || v === undefined) continue;
    extra[k] = sanitizeValue(v, 1);
  }
  if (Object.keys(extra).length > 0) out.extra = extra;
  return out;
}

function readPropertiesMap(map: Y.Map<unknown>): Record<string, BasePropertyConfig> {
  const out: Record<string, BasePropertyConfig> = {};
  const keys = [...map.keys()].filter(isSafeKey).sort();
  for (const key of keys) {
    const raw = map.get(key);
    out[key] = readPropertyConfig(raw instanceof Y.Map ? raw.toJSON() : raw);
  }
  return out;
}

function readStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isSafeKey(k) && typeof v === "string") out[k] = v;
  }
  return out;
}

function readSortRules(raw: unknown): BaseSortRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: BaseSortRule[] = [];
  for (const item of raw) {
    if (isPlainRecord(item) && typeof item.property === "string" && item.property !== "") {
      out.push({ property: item.property, direction: readDirection(item.direction) });
    }
  }
  return out;
}

function readGroupBy(raw: unknown): BaseGroupBy | undefined {
  if (!isPlainRecord(raw) || typeof raw.property !== "string" || raw.property === "") return undefined;
  return { property: raw.property, direction: readDirection(raw.direction) };
}

function readGroupOrder(raw: unknown): Array<string | number | boolean | null> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<string | number | boolean | null> = [];
  for (const item of raw as unknown[]) {
    if (item === null || typeof item === "string" || typeof item === "boolean") out.push(item);
    else if (typeof item === "number" && Number.isFinite(item)) out.push(item);
  }
  return out;
}

function readViewMap(map: Y.Map<unknown>, index: number): BaseViewConfig {
  const getVal = (key: string): unknown => {
    const v = map.get(key);
    return v instanceof Y.Text ? v.toJSON() : v;
  };
  const rawType = getVal("type");
  const rawName = getVal("name");
  const view: BaseViewConfig = {
    type: typeof rawType === "string" && rawType !== "" ? rawType : "table",
    name: typeof rawName === "string" ? rawName : `View ${index + 1}`,
  };
  const filters = readFilterNode(getVal("filters"));
  if (filters) view.filters = filters;
  const order = getVal("order");
  if (Array.isArray(order)) view.order = order.filter((s): s is string => typeof s === "string");
  const sort = readSortRules(getVal("sort"));
  if (sort) view.sort = sort;
  const groupBy = readGroupBy(getVal("groupBy"));
  if (groupBy) view.groupBy = groupBy;
  const groupOrder = readGroupOrder(getVal("groupOrder"));
  if (groupOrder) view.groupOrder = groupOrder;
  const subGroupBy = readGroupBy(getVal("subGroupBy"));
  if (subGroupBy) view.subGroupBy = subGroupBy;
  const groupLists = getVal("groupLists");
  if (groupLists === "each" || groupLists === "together") view.groupLists = groupLists;
  const limit = getVal("limit");
  if (typeof limit === "number" && Number.isInteger(limit) && limit >= 0) view.limit = limit;
  const summaries = readStringRecord(getVal("summaries"));
  if (summaries) view.summaries = summaries;
  const strFields = [
    "image",
    "imageFit",
    "dateProperty",
    "endDateProperty",
    "milestoneProperty",
    "coordinates",
    "markerIcon",
    "markerColor",
  ] as const;
  for (const field of strFields) {
    const val = getVal(field);
    if (typeof val === "string") view[field] = val;
  }
  const aspect = getVal("imageAspectRatio");
  if (typeof aspect === "number" && Number.isFinite(aspect) && aspect > 0) view.imageAspectRatio = aspect;
  const cardSize = getVal("cardSize");
  if (typeof cardSize === "number" && Number.isFinite(cardSize) && cardSize > 0) view.cardSize = cardSize;
  const range = getVal("defaultRange");
  if (range === "month" || range === "week") view.defaultRange = range;
  const scale = getVal("timelineScale");
  if (scale === "week" || scale === "month" || scale === "quarter") view.timelineScale = scale;
  const zoom = getVal("defaultZoom");
  if (typeof zoom === "number" && Number.isFinite(zoom)) view.defaultZoom = zoom;

  const extra: Record<string, unknown> = {};
  const rawExtra = getVal("extra");
  if (isPlainRecord(rawExtra)) {
    for (const [k, v] of Object.entries(rawExtra)) {
      if (isSafeKey(k) && !KNOWN_VIEW_KEYS.has(k) && v !== undefined) extra[k] = sanitizeValue(v, 1);
    }
  }
  for (const k of map.keys()) {
    if (!isSafeKey(k) || k === "extra" || KNOWN_VIEW_KEYS.has(k)) continue;
    const v = getVal(k);
    if (v !== undefined) extra[k] = sanitizeValue(v, 1);
  }
  if (isPlainRecord(extra.columnSize)) {
    view.columnSize = extra.columnSize;
    delete extra.columnSize;
  }
  if (typeof extra.rowHeight === "string") {
    view.rowHeight = extra.rowHeight;
    delete extra.rowHeight;
  }
  if (Object.keys(extra).length > 0) view.extra = extra;
  for (const key of BASE_CHART_KEYS) {
    const held = map.has(key) ? getVal(key) : isPlainRecord(rawExtra) ? rawExtra[key] : undefined;
    if (held !== undefined) holdChartWord(view, key, sanitizeValue(held, 1));
  }
  return view;
}

export function hasBaseRoots(doc: Y.Doc): boolean {
  return BASE_ROOTS.some((name) => doc.share.has(name));
}

export function resolvedBaseOrder(order: readonly string[], present: ReadonlySet<string>): string[] {
  const lastIndex = new Map<string, number>();
  order.forEach((id, i) => lastIndex.set(id, i));
  const out = order.filter((id, i) => present.has(id) && lastIndex.get(id) === i);
  const seen = new Set(out);
  const rest = [...present].filter((id) => !seen.has(id)).sort();
  return [...out, ...rest];
}

export function readBaseEntries(doc: Y.Doc): BaseDocumentSpec {
  const formulas = doc.share.has(BASE_FORMULAS) ? readStringMap(doc.getMap<unknown>(BASE_FORMULAS)) : {};
  const properties = doc.share.has(BASE_PROPERTIES) ? readPropertiesMap(doc.getMap<unknown>(BASE_PROPERTIES)) : {};
  const summaries = doc.share.has(BASE_SUMMARIES) ? readStringMap(doc.getMap<unknown>(BASE_SUMMARIES)) : {};

  const views: BaseViewConfig[] = [];
  if (doc.share.has(BASE_VIEWS)) {
    const viewsMap = doc.getMap<unknown>(BASE_VIEWS);
    const present = new Set<string>();
    viewsMap.forEach((val, key) => {
      if (val instanceof Y.Map) present.add(key);
    });
    const orderRaw = doc.share.has(BASE_VIEW_ORDER) ? doc.getArray<string>(BASE_VIEW_ORDER).toArray() : [];
    const orderedKeys = resolvedBaseOrder(orderRaw, present);
    orderedKeys.forEach((key, idx) => {
      const entry = viewsMap.get(key);
      if (!(entry instanceof Y.Map)) return;
      const shown = shownColumns(doc.getMap<unknown>(BASE_META), key, entry.get("order"));
      views.push({ ...readViewMap(entry, idx), ...(shown ? { order: shown } : {}) });
    });
  }

  let filters: BaseFilterNode | undefined;
  let extra: Record<string, unknown> | undefined;
  if (doc.share.has(BASE_META)) {
    const meta = doc.getMap<unknown>(BASE_META);
    filters = readFilterNode(meta.get("filters"));
    const rawExtra = meta.get("extra");
    if (isPlainRecord(rawExtra)) {
      const cleanExtra: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawExtra)) {
        if (isSafeKey(k) && !KNOWN_TOP_KEYS.has(k) && v !== undefined) cleanExtra[k] = sanitizeValue(v, 1);
      }
      if (Object.keys(cleanExtra).length > 0) extra = cleanExtra;
    }
  }

  return {
    ...(filters !== undefined ? { filters } : {}),
    formulas,
    properties,
    summaries,
    views,
    ...(extra !== undefined ? { extra } : {}),
  };
}
