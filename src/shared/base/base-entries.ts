import * as Y from "yjs";
import {
  BASE_CHART_KEYS,
  BASE_VIEW_KEYS,
  holdChartWord,
  isSafeKey,
  type BaseDocumentSpec,
  type BaseFilterNode,
  type BaseGroupBy,
  type BasePropertyConfig,
  type BaseSortDirection,
  type BaseSortRule,
  type BaseViewConfig,
} from "./base-schema";
import {
  decodeNewlinePairs,
  decodeSpanClaims,
  encodeNewlinePairs,
  scalarKeyHash,
  VERBATIM_VIEW_DIRECT_KEYS,
} from "./base-filter-align";
import {
  hash53,
  parseMvEntry,
  textChanges,
  withinCharBound,
  type ScalarMvEntry,
  type SpanClaim,
  type TextChange,
} from "./base-seq-align";
import { collectSpecScalars, collectViewScalars } from "./base-text-bleed";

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

const BASE_ROOTS = [BASE_META, BASE_FORMULAS, BASE_PROPERTIES, BASE_SUMMARIES, BASE_VIEWS, BASE_VIEW_ORDER] as const;

const KNOWN_TOP_KEYS = new Set(["filters", "formulas", "properties", "summaries", "views"]);
const KNOWN_VIEW_KEYS = new Set<string>(BASE_VIEW_KEYS.filter((k) => k !== "columnSize" && k !== "rowHeight"));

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
  const strFields = ["image", "imageFit", "dateProperty", "endDateProperty", "milestoneProperty", "coordinates", "markerIcon", "markerColor"] as const;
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

export const BASE_FILL_FLOOR = 2 ** 32;

export function textSeedBounds(doc: Y.Doc, ytext: Y.Text): { seedClient: number; seedStart: number; seedEnd: number } {
  const holder = ytext._item;
  if (!holder) return { seedClient: -1, seedStart: -1, seedEnd: 0 };
  const seedClient = holder.id.client;
  const seedStart = holder.id.clock + holder.length;
  let seedEnd = seedStart;
  const structs = doc.store.clients.get(seedClient);
  if (!structs) return { seedClient, seedStart, seedEnd };
  for (const struct of structs) {
    if (struct.id.clock + struct.length <= seedEnd) continue;
    if (struct.id.clock > seedEnd) break;
    if (struct instanceof Y.Item && struct.parent !== ytext) break;
    seedEnd = struct.id.clock + struct.length;
  }
  return { seedClient, seedStart, seedEnd };
}

function fillBytes(author: number, write: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = author;
  write(doc);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return bytes;
}

export function fixedFill(write: (doc: Y.Doc) => void): { author: number; update: Uint8Array } {
  const author = BASE_FILL_FLOOR + (hash53(fillBytes(BASE_FILL_FLOOR, write)) % 2 ** 50);
  return { author, update: fillBytes(author, write) };
}

export function startShared(meta: Y.Map<unknown>, key: string, make: () => Y.Text | Y.Array<string>): void {
  const { update } = fixedFill((into) => void into.getMap(BASE_META).set(key, make()));
  const transaction = meta.doc!._transaction;
  const local = transaction?.local;
  Y.applyUpdate(meta.doc!, update);
  if (transaction && local !== undefined) transaction.local = local;
}

export function writeText(text: Y.Text, next: string, change?: TextChange): boolean {
  return writeTextDetailed(text, next, change).mutated;
}

export function writeTextDetailed(text: Y.Text, next: string, change?: TextChange): { mutated: boolean; newlineTouched: boolean } {
  const cur = text.toJSON();
  if (cur === next) return { mutated: false, newlineTouched: false };
  const changes =
    change && cur.slice(0, change.from) + change.insert + cur.slice(change.to) === next ? [change] : textChanges(cur, next);
  let newlineTouched = false;
  for (let i = changes.length - 1; i >= 0; i--) {
    const { from, to, insert } = changes[i]!;
    if (!newlineTouched && (insert.includes("\n") || insert.includes("\r"))) newlineTouched = true;
    if (to > from) {
      if (!newlineTouched) {
        const gone = cur.slice(from, to);
        if (gone.includes("\n") || gone.includes("\r")) newlineTouched = true;
      }
      text.delete(from, to - from);
    }
    if (insert !== "") text.insert(from, insert);
  }
  return { mutated: true, newlineTouched };
}

export function collectNonSeedNewlines(
  doc: Y.Doc,
  ytext: Y.Text,
  excludeClients?: ReadonlySet<number>,
): Array<{ owner: number; clock: number }> {
  const { seedClient, seedStart, seedEnd } = textSeedBounds(doc, ytext);
  const out: Array<{ owner: number; clock: number }> = [];
  for (let item = ytext._start; item !== null; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
    const isSeed = item.id.client === seedClient && item.id.clock >= seedStart && item.id.clock < seedEnd;
    if (isSeed || item.id.client >= BASE_FILL_FLOOR) continue;
    if (excludeClients !== undefined && excludeClients.has(item.id.client)) continue;
    const str = item.content.str;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      if (ch === 10 || ch === 13) out.push({ owner: item.id.client, clock: item.id.clock + i });
    }
  }
  return out;
}

function recordScalarMvPath(
  meta: Y.Map<unknown>,
  mvPrefix: string,
  clientID: number,
  path: string,
  prevVal: string | undefined,
  nextVal: string | undefined,
): void {
  const prefix = `${mvPrefix}${path}\u0001`;
  const ownKey = `${prefix}${clientID}`;
  let sawOther = false;
  let ownEntry: ScalarMvEntry | null = null;
  for (const key of [...meta.keys()]) {
    if (!key.startsWith(prefix)) continue;
    if (key === ownKey) {
      if (nextVal === undefined) meta.delete(key);
      else ownEntry = parseMvEntry(meta.get(key));
    } else {
      sawOther = true;
      meta.delete(key);
    }
  }
  if (nextVal === undefined) return;
  const recordedPrev =
    !sawOther &&
    ownEntry !== null &&
    prevVal !== undefined &&
    ownEntry.next === prevVal &&
    withinCharBound(ownEntry.prev, [{ next: prevVal, prev: prevVal }])
      ? ownEntry.prev
      : (prevVal ?? "");
  const encoded = JSON.stringify([nextVal, recordedPrev]);
  if (meta.get(ownKey) !== encoded) meta.set(ownKey, encoded);
}

export function recordScalarMvDiff(
  doc: Y.Doc,
  prev: BaseDocumentSpec,
  next: BaseDocumentSpec,
  viewItems: ReadonlyArray<{ key: string; prevView: BaseViewConfig | null; view: BaseViewConfig }>,
  changedWriters?: Map<string, boolean>,
): void {
  const meta = doc.getMap<unknown>(BASE_META);
  const prevS = collectSpecScalars(prev, []);
  const nextS = collectSpecScalars(next, []);
  for (const item of viewItems) {
    const keyHash = digest(item.key);
    if (item.prevView) collectViewScalars(item.prevView, keyHash, prevS);
    collectViewScalars(item.view, keyHash, nextS);
  }
  for (const path of new Set<string>([...prevS.keys(), ...nextS.keys()])) {
    if (path.endsWith("#len") || path.endsWith("#kind")) continue;
    const prevVal = prevS.get(path);
    const nextVal = nextS.get(path);
    if (prevVal === nextVal) continue;
    recordScalarMvPath(meta, "mv:", doc.clientID, path, prevVal, nextVal);
    changedWriters?.set(path, nextVal !== undefined);
  }
}

export const MV_PREFIX = "mv:";
export const MV_GEN_PREFIX = "mv:g\u0001";
export const MV_WRITER_PREFIX = "mv:w\u0001";
export const MV_SEED_BLOCKS_PREFIX = "mv:b\u0001";
export const MV_NEWLINES_PREFIX = "mv:n\u0001";

export function activeMvGenClients(meta: Y.Map<unknown>, gen: string, selfClient: number): Set<number> {
  const genPrefix = `${MV_GEN_PREFIX}${gen}\u0001`;
  const out = new Set<number>([selfClient]);
  meta.forEach((_raw, key) => {
    if (!key.startsWith(genPrefix)) return;
    const id = Number(key.slice(genPrefix.length));
    if (Number.isFinite(id)) out.add(id);
  });
  return out;
}

export function pushList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function readSpanLogs(
  meta: Y.Map<unknown>,
  activeGen: string,
): { writerLogs: Array<{ writer: number; claims: SpanClaim[] }>; maxRev: number } {
  const prefix = `${MV_SEED_BLOCKS_PREFIX}${activeGen}\u0001`;
  const writerLogs: Array<{ writer: number; claims: SpanClaim[] }> = [];
  let maxRev = 0;
  meta.forEach((raw, key) => {
    if (!key.startsWith(prefix)) return;
    const writer = Number(key.slice(prefix.length));
    if (!Number.isFinite(writer)) return;
    const claims = decodeSpanClaims(raw);
    if (!claims || claims.length === 0) return;
    writerLogs.push({ writer, claims });
    for (const c of claims) if (c.rev > maxRev) maxRev = c.rev;
  });
  return { writerLogs, maxRev };
}

export function readNonSeedNewlines(meta: Y.Map<unknown>, activeGen: string): Map<number, number[]> {
  const prefix = `${MV_NEWLINES_PREFIX}${activeGen}\u0001`;
  const byOwner = new Map<number, number[]>();
  meta.forEach((raw, key) => {
    if (!key.startsWith(prefix)) return;
    const pairs = decodeNewlinePairs(raw);
    if (!pairs) return;
    for (const { owner, clock } of pairs) pushList(byOwner, owner, clock);
  });
  for (const list of byOwner.values()) list.sort((a, b) => a - b);
  return byOwner;
}

export function recordNonSeedNewlines(
  meta: Y.Map<unknown>,
  activeGen: string,
  clientID: number,
  candidates: ReadonlyArray<{ owner: number; clock: number }>,
): void {
  if (candidates.length === 0) return;
  const prefix = `${MV_NEWLINES_PREFIX}${activeGen}\u0001`;
  const known = new Set<string>();
  meta.forEach((raw, key) => {
    if (!key.startsWith(prefix)) return;
    const pairs = decodeNewlinePairs(raw);
    if (!pairs) return;
    for (const p of pairs) known.add(`${p.owner}:${p.clock}`);
  });
  const added: Array<{ owner: number; clock: number }> = [];
  for (const c of candidates) {
    const k = `${c.owner}:${c.clock}`;
    if (!known.has(k)) {
      known.add(k);
      added.push(c);
    }
  }
  if (added.length === 0) return;
  const ownKey = `${prefix}${clientID}`;
  const existing = decodeNewlinePairs(meta.get(ownKey)) ?? [];
  const encoded = encodeNewlinePairs([...existing, ...added]);
  if (meta.get(ownKey) !== encoded) meta.set(ownKey, encoded);
}

export function readMvMeta(
  doc: Y.Doc,
  meta: Y.Map<unknown>,
  activeGen: string | null,
  spec?: BaseDocumentSpec,
): {
  concurrent: Map<string, readonly ScalarMvEntry[]>;
  allMv: Map<string, readonly ScalarMvEntry[]>;
  mvGenClients: Set<number>;
  mvClientsByPath: Map<string, Set<number>>;
  singleMvByPath: Map<string, ScalarMvEntry>;
} {
  const concurrent = new Map<string, readonly ScalarMvEntry[]>();
  const allMv = new Map<string, readonly ScalarMvEntry[]>();
  const activeGenPrefix = activeGen !== null ? `${MV_GEN_PREFIX}${activeGen}\u0001` : null;
  const activeWriterPrefix = activeGen !== null ? `${MV_WRITER_PREFIX}${activeGen}\u0001` : null;
  const grouped = new Map<string, Array<{ client: number; entry: ScalarMvEntry }>>();
  const historyWriters = new Map<string, Set<number>>();
  const mvGenClients = new Set<number>();
  meta.forEach((raw, key) => {
    if (!key.startsWith(MV_PREFIX)) return;
    if (key.startsWith(MV_SEED_BLOCKS_PREFIX) || key.startsWith(MV_NEWLINES_PREFIX)) return;
    if (key.startsWith(MV_GEN_PREFIX)) {
      if (activeGenPrefix !== null && key.startsWith(activeGenPrefix)) {
        const id = Number(key.slice(activeGenPrefix.length));
        if (Number.isFinite(id)) mvGenClients.add(id);
      }
      return;
    }
    if (key.startsWith(MV_WRITER_PREFIX)) {
      if (activeWriterPrefix !== null && key.startsWith(activeWriterPrefix)) {
        const rest = key.slice(activeWriterPrefix.length);
        const sep = rest.lastIndexOf("\u0001");
        if (sep > 0) {
          const client = Number(rest.slice(sep + 1));
          if (Number.isFinite(client)) {
            const path = rest.slice(0, sep);
            let set = historyWriters.get(path);
            if (!set) {
              set = new Set();
              historyWriters.set(path, set);
            }
            set.add(client);
          }
        }
      }
      return;
    }
    const sep = key.lastIndexOf("\u0001");
    if (sep <= MV_PREFIX.length) return;
    const client = Number(key.slice(sep + 1));
    if (!Number.isFinite(client)) return;
    const entry = parseMvEntry(raw);
    if (!entry) return;
    const path = key.slice(MV_PREFIX.length, sep);
    pushList(grouped, path, { client, entry });
  });
  let orderedViewKeys: string[] | null = null;
  let keyHashToIndex: Map<string, number> | null = null;
  const getOrderedViewKeys = (): string[] => {
    if (orderedViewKeys === null) {
      if (doc.share.has(BASE_VIEWS)) {
        const viewsMap = doc.getMap<unknown>(BASE_VIEWS);
        const present = new Set<string>();
        viewsMap.forEach((val, k) => {
          if (val instanceof Y.Map) present.add(k);
        });
        const orderRaw = doc.share.has(BASE_VIEW_ORDER) ? doc.getArray<string>(BASE_VIEW_ORDER).toArray() : [];
        orderedViewKeys = resolvedBaseOrder(orderRaw, present);
      } else {
        orderedViewKeys = [];
      }
    }
    return orderedViewKeys;
  };
  const resolvePath = (path: string): string | null => {
    if (!path.startsWith("views\0")) return path;
    const restAt = path.indexOf("\0", 6);
    if (restAt <= 6) return null;
    if (keyHashToIndex === null) {
      keyHashToIndex = new Map();
      getOrderedViewKeys().forEach((k, idx) => keyHashToIndex!.set(digest(k), idx));
    }
    const idx = keyHashToIndex.get(path.slice(6, restAt));
    return idx !== undefined ? `views\0${idx}${path.slice(restAt)}` : null;
  };
  const singleMvByPath = new Map<string, ScalarMvEntry>();
  const mvClientsByPath = new Map<string, Set<number>>();
  const addMvClient = (resolved: string, client: number) => {
    let set = mvClientsByPath.get(resolved);
    if (!set) {
      set = new Set();
      mvClientsByPath.set(resolved, set);
    }
    set.add(client);
  };
  for (const [path, writers] of historyWriters) {
    const resolved = resolvePath(path);
    if (resolved === null) continue;
    for (const client of writers) addMvClient(resolved, client);
  }
  for (const [path, items] of grouped) {
    const resolved = resolvePath(path);
    if (resolved === null) continue;
    for (const item of items) addMvClient(resolved, item.client);
    const entries = items.map((item) => item.entry);
    if (entries.length >= 1) allMv.set(resolved, entries);
    if (entries.length >= 2 && new Set(entries.map((e) => e.next)).size >= 2) {
      concurrent.set(resolved, entries);
    } else if (entries.length === 1) {
      singleMvByPath.set(resolved, entries[0]!);
    }
  }
  if (spec && singleMvByPath.size > 0) {
    const specScalars = collectSpecScalars(spec);
    for (const [resolved, only] of singleMvByPath) {
      const specVal = specScalars.get(resolved);
      if (specVal !== undefined && specVal !== only.next) {
        const pair = [only, { next: specVal, prev: only.prev }];
        concurrent.set(resolved, pair);
        allMv.set(resolved, pair);
      }
    }
  }
  return { concurrent, allMv, mvGenClients, mvClientsByPath, singleMvByPath };
}

export interface CausalOracle {
  txEndOf(client: number, clock: number): number;
  causallyObserved(obsClient: number, obsClock: number, targetClient: number, targetClock: number): boolean;
  txEntriesLiveAndClean(obsClient: number, obsClock: number, needle: string, targetKeyHashes: readonly number[]): boolean;
}

function valueContains(val: unknown, target: string, depth = 0): boolean {
  if (depth > 32) return true;
  if (typeof val === "string") return val.includes(target);
  if (Array.isArray(val)) return val.some((item) => valueContains(item, target, depth + 1));
  if (typeof val === "object" && val !== null) {
    for (const v of Object.values(val as Record<string, unknown>)) {
      if (valueContains(v, target, depth + 1)) return true;
    }
  }
  return false;
}

function itemContentContains(item: Y.Item, target: string, depth = 0): boolean {
  if (depth > 16) return true;
  if (item.content instanceof Y.ContentAny) return item.content.arr.some((v) => valueContains(v, target, depth));
  if (item.content instanceof Y.ContentString) return item.content.str.includes(target);
  if (item.content instanceof Y.ContentType) {
    const t = item.content.type;
    if (t instanceof Y.Map) {
      for (const head of t._map.values()) {
        for (let cur: Y.Item | null = head; cur !== null; cur = cur.left) {
          if (cur.deleted || itemContentContains(cur, target, depth + 1)) return true;
        }
      }
      return false;
    }
    if (t instanceof Y.Array || t instanceof Y.Text) {
      for (let cur = t._start; cur !== null; cur = cur.right) {
        if (cur.deleted || itemContentContains(cur, target, depth + 1)) return true;
      }
      return false;
    }
    return true;
  }
  return true;
}

export function createCausalOracle(doc: Y.Doc, meta: Y.Map<unknown>, textOfKey: string): CausalOracle {
  const textOfByClient = new Map<number, number[]>();
  for (let cur = meta._map.get(textOfKey) ?? null; cur !== null; cur = cur.left) {
    let list = textOfByClient.get(cur.id.client);
    if (!list) {
      list = [];
      textOfByClient.set(cur.id.client, list);
    }
    for (let k = 0; k < cur.length; k++) list.push(cur.id.clock + k);
  }
  for (const list of textOfByClient.values()) list.sort((a, b) => a - b);
  const baseRootNames = new Map<unknown, string>();
  for (const name of BASE_ROOTS) {
    const shared = doc.share.get(name);
    if (shared) baseRootNames.set(shared, name);
  }
  const viewsMap = doc.share.get(BASE_VIEWS);
  const rootNameOf = (item: Y.Item): string | null => {
    let p: unknown = item.parent;
    while (p instanceof Y.AbstractType && p._item) p = p._item.parent;
    return baseRootNames.get(p) ?? null;
  };
  const isEditStartItem = (item: Y.Item): boolean => {
    const rn = rootNameOf(item);
    if (rn === null) return false;
    if (rn !== BASE_META) return true;
    if (item.parent !== meta) return true;
    const sub = item.parentSub;
    if (sub === null || sub === "baseline") return false;
    return !(
      sub.startsWith(MV_GEN_PREFIX) ||
      sub.startsWith(MV_WRITER_PREFIX) ||
      sub.startsWith(MV_SEED_BLOCKS_PREFIX) ||
      sub.startsWith(MV_NEWLINES_PREFIX)
    );
  };
  const txEndOf = (client: number, clock: number): number => {
    const list = textOfByClient.get(client);
    if (!list) return clock;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]! < clock) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length ? list[lo]! : clock;
  };
  const txStartOf = (client: number, clock: number): number => {
    const list = textOfByClient.get(client);
    let prev = -1;
    if (list) {
      for (const t of list) {
        if (t < clock) prev = t;
        else break;
      }
    }
    const structs = doc.store.clients.get(client);
    if (structs) {
      for (const s of structs) {
        if (s.id.clock > clock) break;
        if (s.id.clock + s.length <= prev + 1) continue;
        if (s instanceof Y.Item && isEditStartItem(s)) return Math.max(s.id.clock, prev + 1);
      }
    }
    return clock;
  };
  const obsCache = new Map<string, Map<number, number>>();
  const observedAt = (obsClient: number, obsClock: number): Map<number, number> => {
    const key = `${obsClient}:${obsClock}`;
    const hit = obsCache.get(key);
    if (hit) return hit;
    const maxSeen = new Map<number, number>([[obsClient, obsClock]]);
    const scannedIdx = new Map<number, number>();
    const queue: number[] = [obsClient];
    const inQueue = new Set<number>([obsClient]);
    const mark = (client: number, clock: number) => {
      if ((maxSeen.get(client) ?? -1) < clock) {
        maxSeen.set(client, clock);
        if (!inQueue.has(client)) {
          inQueue.add(client);
          queue.push(client);
        }
      }
    };
    while (queue.length > 0) {
      const c = queue.pop()!;
      inQueue.delete(c);
      const limit = maxSeen.get(c)!;
      const structs = doc.store.clients.get(c);
      if (!structs) continue;
      let idx = scannedIdx.get(c) ?? 0;
      for (; idx < structs.length; idx++) {
        const s = structs[idx]!;
        if (s.id.clock > limit) break;
        if (!(s instanceof Y.Item) || rootNameOf(s) === null) continue;
        if (s.origin !== null) mark(s.origin.client, s.origin.clock);
        if (s.rightOrigin !== null) mark(s.rightOrigin.client, s.rightOrigin.clock);
      }
      scannedIdx.set(c, idx);
    }
    obsCache.set(key, maxSeen);
    return maxSeen;
  };
  let liveViewOrderSet: Set<string> | null = null;
  const getLiveViewOrderSet = (): Set<string> => {
    if (liveViewOrderSet === null) {
      liveViewOrderSet = new Set(doc.share.has(BASE_VIEW_ORDER) ? doc.getArray<string>(BASE_VIEW_ORDER).toArray() : []);
    }
    return liveViewOrderSet;
  };
  const txWindowStart = (client: number, obsEnd: number): number => {
    const list = textOfByClient.get(client);
    let prev = -1;
    if (list) {
      for (const t of list) {
        if (t < obsEnd) prev = t;
        else break;
      }
    }
    return prev + 1;
  };
  const causallyObserved = (obsClient: number, obsClock: number, targetClient: number, targetClock: number): boolean => {
    const obsEnd = txEndOf(obsClient, obsClock);
    if (obsClient === targetClient) return obsEnd >= targetClock;
    const maxObs = observedAt(obsClient, obsEnd).get(targetClient);
    return maxObs !== undefined && maxObs >= txStartOf(targetClient, targetClock);
  };
  return {
    txEndOf,
    causallyObserved,
    txEntriesLiveAndClean(obsClient, obsClock, needle, targetKeyHashes) {
      if (needle === "" || targetKeyHashes.length === 0) return false;
      const targetSet = new Set<number>();
      const targetBuckets = new Set<number>();
      for (const kh of targetKeyHashes) {
        const bucket = kh & 7;
        if (kh === 0 || bucket === 0) return false;
        targetSet.add(kh);
        targetBuckets.add(bucket);
      }
      const hasViewBucket = targetBuckets.has(4) || targetBuckets.has(6) || targetBuckets.has(7);
      const obsEnd = txEndOf(obsClient, obsClock);
      const start = txWindowStart(obsClient, obsEnd);
      const structs = doc.store.clients.get(obsClient);
      if (!structs) return true;
      const formulasMap = doc.share.get(BASE_FORMULAS);
      const summariesMap = doc.share.get(BASE_SUMMARIES);
      const propertiesMap = doc.share.get(BASE_PROPERTIES);
      const liveHeadOfSameClient = (s: Y.Item): Y.Item | null => {
        if (!s.deleted) return s;
        if (!(s.parent instanceof Y.Map) || s.parentSub === null) return null;
        const head = s.parent._map.get(s.parentSub) ?? null;
        if (head === null || head.deleted) return null;
        for (let cur = s.right; cur !== null; cur = cur.right) {
          if (cur.id.client !== obsClient) return null;
          if (cur === head) return head;
        }
        return null;
      };
      const checkViewAlive = (vm: Y.Map<unknown>): boolean => {
        const holder = vm._item;
        if (!holder || holder.deleted || holder.parent !== viewsMap || holder.parentSub === null) return false;
        return !doc.share.has(BASE_VIEW_ORDER) || getLiveViewOrderSet().has(holder.parentSub);
      };
      const checkRecordMatches = (s: Y.Item, head: Y.Item, hashForKey: (k: string) => number | null): boolean => {
        if (!(head.content instanceof Y.ContentAny) || head.content.arr.length !== 1) return false;
        const rec = (head.content.arr as readonly unknown[])[0];
        if (!isPlainRecord(rec)) return false;
        let matchedAny = false;
        for (const [k, v] of Object.entries(rec)) {
          const kh = hashForKey(k);
          if (kh !== null && targetSet.has(kh)) {
            matchedAny = true;
            if (valueContains(v, needle)) return false;
          }
        }
        return head === s || matchedAny;
      };
      for (const s of structs) {
        if (s.id.clock > obsEnd) break;
        if (s.id.clock + s.length <= start) continue;
        if (!(s instanceof Y.Item)) {
          if (hasViewBucket) return false;
          continue;
        }
        const parent = s.parent;
        const sub = s.parentSub;
        if (sub === null) continue;
        if (parent === formulasMap) {
          if (!targetSet.has(scalarKeyHash(`formulas\0${sub}`, 1))) continue;
          const head = liveHeadOfSameClient(s);
          if (!head || itemContentContains(head, needle)) return false;
        } else if (parent === summariesMap) {
          if (!targetSet.has(scalarKeyHash(`summaries\0${sub}`, 2))) continue;
          const head = liveHeadOfSameClient(s);
          if (!head || itemContentContains(head, needle)) return false;
        } else if (parent === propertiesMap) {
          const dHit = targetSet.has(scalarKeyHash(`properties\0${sub}\0displayName`, 3));
          const fHit = targetSet.has(scalarKeyHash(`properties\0${sub}\0format`, 3));
          if (!dHit && !fHit) continue;
          const head = liveHeadOfSameClient(s);
          if (!head || !checkRecordMatches(s, head, (k) => (k === "displayName" || k === "format" ? scalarKeyHash(`properties\0${sub}\0${k}`, 3) : null))) return false;
        } else if (parent === meta && sub === "extra") {
          if (!targetBuckets.has(5)) continue;
          const head = liveHeadOfSameClient(s);
          if (!head || !checkRecordMatches(s, head, (k) => (isSafeKey(k) && !KNOWN_TOP_KEYS.has(k) && k !== "extra" ? scalarKeyHash(k, 5) : null))) return false;
        } else if (hasViewBucket && parent instanceof Y.Map && parent._item?.parent === viewsMap) {
          if (VERBATIM_VIEW_DIRECT_KEYS.has(sub)) {
            if (!targetSet.has(scalarKeyHash(`views\0*\0${sub}`, 4))) continue;
            const head = liveHeadOfSameClient(s);
            if (!head || !checkViewAlive(parent) || itemContentContains(head, needle)) return false;
          } else if (sub === "extra") {
            if (!targetBuckets.has(6)) continue;
            const head = liveHeadOfSameClient(s);
            if (!head || !checkViewAlive(parent) || !checkRecordMatches(s, head, (k) => (isSafeKey(k) && k !== "extra" && k !== "columnSize" && (!KNOWN_VIEW_KEYS.has(k) || k === "rowHeight") ? scalarKeyHash(`views\0*\0${k}`, 6) : null))) return false;
          } else if (sub === "summaries") {
            if (!targetBuckets.has(7)) continue;
            const head = liveHeadOfSameClient(s);
            if (!head || !checkViewAlive(parent) || !checkRecordMatches(s, head, (k) => (isSafeKey(k) ? scalarKeyHash(`views\0*\0summaries\0${k}`, 7) : null))) return false;
          } else if (sub !== "columnSize" && (!KNOWN_VIEW_KEYS.has(sub) || sub === "rowHeight")) {
            if (!targetSet.has(scalarKeyHash(`views\0*\0${sub}`, 6))) continue;
            const head = liveHeadOfSameClient(s);
            if (!head || !checkViewAlive(parent) || itemContentContains(head, needle)) return false;
          }
        }
      }
      return true;
    },
  };
}
