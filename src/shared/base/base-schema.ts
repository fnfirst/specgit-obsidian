import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, type Document, type YAMLMap } from "yaml";
import { baseView } from "./base";

export type BaseFilterNode =
  | { kind: "expr"; expr: string }
  | { kind: "and"; items: BaseFilterNode[] }
  | { kind: "or"; items: BaseFilterNode[] }
  | { kind: "not"; items: BaseFilterNode[] };

export type BaseSortDirection = "ASC" | "DESC";

export interface BaseSortRule {
  property: string;
  direction: BaseSortDirection;
}

export interface BaseGroupBy {
  property: string;
  direction: BaseSortDirection;
}

export interface BasePropertyConfig {
  displayName?: string;
  format?: string;
  extra?: Record<string, unknown>;
}

export type BaseCalendarRange = "month" | "week";
export type BaseTimelineScale = "week" | "month" | "quarter";
export const BASE_CHART_TYPES = ["bar", "line", "donut", "number"] as const;
export const BASE_CHART_SUMMARIES = ["Sum", "Average", "Min", "Max", "Median"] as const;
export type BaseChartType = (typeof BASE_CHART_TYPES)[number];
export type BaseChartSummary = (typeof BASE_CHART_SUMMARIES)[number];
export const BASE_CHART_KEYS = ["chartType", "chartValue", "chartSummary"] as const;
export type BaseChartKey = (typeof BASE_CHART_KEYS)[number];
export type BaseGroupLists = "each" | "together";

export type BaseViewType = "table" | "cards" | "list" | "kanban" | "board" | "calendar" | "map" | (string & {});

export interface BaseViewConfig {
  type: BaseViewType;
  name: string;
  filters?: BaseFilterNode;
  order?: string[];
  sort?: BaseSortRule[];
  groupBy?: BaseGroupBy;
  groupOrder?: Array<string | number | boolean | null>;
  subGroupBy?: BaseGroupBy;
  groupLists?: BaseGroupLists;
  limit?: number;
  summaries?: Record<string, string>;
  image?: string;
  imageAspectRatio?: number;
  imageFit?: string;
  cardSize?: number;
  dateProperty?: string;
  endDateProperty?: string;
  milestoneProperty?: string;
  defaultRange?: BaseCalendarRange;
  timelineScale?: BaseTimelineScale;
  chartType?: BaseChartType;
  chartValue?: string;
  chartSummary?: BaseChartSummary;
  coordinates?: string;
  markerIcon?: string;
  markerColor?: string;
  defaultZoom?: number;
  columnSize?: Record<string, unknown>;
  rowHeight?: string;
  extra?: Record<string, unknown>;
}

export interface BaseDocumentSpec {
  filters?: BaseFilterNode;
  formulas: Record<string, string>;
  properties: Record<string, BasePropertyConfig>;
  summaries: Record<string, string>;
  views: BaseViewConfig[];
  extra?: Record<string, unknown>;
}

export interface BaseDiagnostic {
  severity: "error" | "warning";
  message: string;
  path?: string;
  line?: number;
}

export interface ParsedBaseDocument {
  ok: boolean;
  spec: BaseDocumentSpec;
  diagnostics: BaseDiagnostic[];
}

const MAX_SCHEMA_DEPTH = 32;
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
export const BASE_VIEW_KEYS = [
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
  "columnSize",
  "rowHeight",
] as const;
const KNOWN_VIEW_KEYS = new Set<string>(BASE_VIEW_KEYS);

export function isSafeKey(key: string): boolean {
  return !BLOCKED_KEYS.has(key);
}

function emptySpec(): BaseDocumentSpec {
  return {
    formulas: {},
    properties: {},
    summaries: {},
    views: [],
  };
}

function scalarString(node: unknown): string | null {
  if (!isScalar<string>(node)) return null;
  if (node.value === null || node.value === undefined) return null;
  return String(node.value);
}

function knownWord<T extends string>(node: unknown, words: readonly T[], path: string, diagnostics: BaseDiagnostic[]): T | undefined {
  const value = scalarString(node);
  if (value === null) return undefined;
  const found = words.find((word) => word.toLowerCase() === value.trim().toLowerCase());
  if (!found) {
    diagnostics.push({ severity: "warning", path, message: `Unsupported value "${value}". Expected ${words.join(", ")}.` });
  }
  return found;
}

export const chartWordOf = (view: BaseViewConfig | undefined, key: BaseChartKey): unknown => view?.[key] ?? view?.extra?.[key];

export function holdChartWord(view: BaseViewConfig, key: BaseChartKey, held: unknown): void {
  const type = BASE_CHART_TYPES.find((word) => word === held);
  const summary = BASE_CHART_SUMMARIES.find((word) => word === held);
  if (key === "chartType" && type) view.chartType = type;
  else if (key === "chartSummary" && summary) view.chartSummary = summary;
  else if (key === "chartValue" && typeof held === "string" && held !== "") view.chartValue = held;
  else view.extra = { ...view.extra, [key]: held };
}

function scalarNumber(node: unknown): number | null {
  if (!isScalar(node)) return null;
  if (typeof node.value === "number" && Number.isFinite(node.value)) return node.value;
  if (typeof node.value === "string" && node.value.trim() !== "") {
    const parsed = Number(node.value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function scalarPrimitive(node: unknown): string | number | boolean | null | undefined {
  if (!isScalar(node)) return undefined;
  const v = node.value as string | number | boolean | null | undefined;
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return String(v);
}

function nodeToSafeJs(node: unknown, depth: number): unknown {
  if (depth > MAX_SCHEMA_DEPTH || node === null || node === undefined) return null;
  if (isAlias(node)) return null;
  if (isScalar(node)) return scalarPrimitive(node) ?? null;
  if (isSeq(node)) {
    const out: unknown[] = [];
    for (const item of node.items) out.push(nodeToSafeJs(item, depth + 1));
    return out;
  }
  if (isMap(node)) {
    const out: Record<string, unknown> = {};
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const key = scalarString(pair.key);
      if (key === null || !isSafeKey(key)) continue;
      out[key] = nodeToSafeJs(pair.value, depth + 1);
    }
    return out;
  }
  return null;
}

function normalizeDirection(raw: string | null, path: string, diagnostics: BaseDiagnostic[]): BaseSortDirection {
  if (raw === null) return "ASC";
  const upper = raw.trim().toUpperCase();
  if (upper === "ASC" || upper === "DESC") return upper;
  diagnostics.push({
    severity: "warning",
    path,
    message: `Unsupported sort direction "${raw}"; defaulting to ASC.`,
  });
  return "ASC";
}

function parseFilterNode(node: unknown, path: string, depth: number, diagnostics: BaseDiagnostic[]): BaseFilterNode | undefined {
  if (node === null || node === undefined) return undefined;
  if (depth > MAX_SCHEMA_DEPTH) {
    diagnostics.push({
      severity: "error",
      path,
      message: `Filter nesting exceeds maximum depth of ${MAX_SCHEMA_DEPTH}.`,
    });
    return undefined;
  }
  if (isAlias(node)) {
    diagnostics.push({
      severity: "warning",
      path,
      message: "YAML aliases are not supported in filter expressions.",
    });
    return undefined;
  }
  if (isScalar(node)) {
    const expr = scalarString(node);
    if (expr === null || expr.trim() === "") return undefined;
    return { kind: "expr", expr };
  }
  if (isSeq(node)) {
    const items: BaseFilterNode[] = [];
    for (let i = 0; i < node.items.length; i++) {
      const parsed = parseFilterNode(node.items[i], `${path}[${i}]`, depth + 1, diagnostics);
      if (parsed) items.push(parsed);
    }
    return items.length > 0 ? { kind: "and", items } : undefined;
  }
  if (isMap(node)) {
    const clauses: BaseFilterNode[] = [];
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const op = scalarString(pair.key);
      if (op === "and" || op === "or" || op === "not") {
        const items: BaseFilterNode[] = [];
        if (isSeq(pair.value)) {
          for (let i = 0; i < pair.value.items.length; i++) {
            const parsed = parseFilterNode(pair.value.items[i], `${path}.${op}[${i}]`, depth + 1, diagnostics);
            if (parsed) items.push(parsed);
          }
        } else {
          const single = parseFilterNode(pair.value, `${path}.${op}`, depth + 1, diagnostics);
          if (single) items.push(single);
        }
        clauses.push({ kind: op, items });
      } else if (op !== null) {
        diagnostics.push({
          severity: "warning",
          path: `${path}.${op}`,
          message: `Unknown filter operator "${op}". Expected "and", "or", or "not".`,
        });
      }
    }
    if (clauses.length === 0) return undefined;
    return clauses.length === 1 ? clauses[0] : { kind: "and", items: clauses };
  }
  diagnostics.push({
    severity: "warning",
    path,
    message: "Expected filter expression string or logical mapping.",
  });
  return undefined;
}

function parseStringRecord(node: unknown, path: string, diagnostics: BaseDiagnostic[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (node === null || node === undefined) return out;
  if (!isMap(node)) {
    diagnostics.push({ severity: "warning", path, message: `Expected a mapping for ${path}.` });
    return out;
  }
  for (const pair of node.items) {
    if (!isPair(pair)) continue;
    const key = scalarString(pair.key);
    if (key === null || !isSafeKey(key)) continue;
    const val = scalarString(pair.value);
    if (val === null) {
      diagnostics.push({
        severity: "warning",
        path: `${path}.${key}`,
        message: `Expected string value for ${path}.${key}.`,
      });
      continue;
    }
    out[key] = val;
  }
  return out;
}

function parsePropertiesMap(node: unknown, diagnostics: BaseDiagnostic[]): Record<string, BasePropertyConfig> {
  const out: Record<string, BasePropertyConfig> = {};
  if (node === null || node === undefined) return out;
  if (!isMap(node)) {
    diagnostics.push({ severity: "warning", path: "properties", message: "Expected a mapping for properties." });
    return out;
  }
  for (const pair of node.items) {
    if (!isPair(pair)) continue;
    const propKey = scalarString(pair.key);
    if (propKey === null || !isSafeKey(propKey)) continue;
    if (!isMap(pair.value)) {
      if (pair.value !== null && pair.value !== undefined) {
        diagnostics.push({
          severity: "warning",
          path: `properties.${propKey}`,
          message: `Expected a mapping for property config "${propKey}".`,
        });
      }
      out[propKey] = {};
      continue;
    }
    const config: BasePropertyConfig = {};
    let extra: Record<string, unknown> | undefined;
    for (const sub of pair.value.items) {
      if (!isPair(sub)) continue;
      const k = scalarString(sub.key);
      if (k === null || !isSafeKey(k)) continue;
      if (k === "displayName") {
        const v = scalarString(sub.value);
        if (v !== null) config.displayName = v;
      } else if (k === "format") {
        const v = scalarString(sub.value);
        if (v !== null) config.format = v;
      } else {
        extra ??= {};
        extra[k] = nodeToSafeJs(sub.value, 1);
      }
    }
    if (extra) config.extra = extra;
    out[propKey] = config;
  }
  return out;
}

function parseStringList(node: unknown, path: string, diagnostics: BaseDiagnostic[]): string[] | undefined {
  if (node === null || node === undefined) return undefined;
  if (!isSeq(node)) {
    diagnostics.push({ severity: "warning", path, message: `Expected a list for ${path}.` });
    return undefined;
  }
  const out: string[] = [];
  for (const item of node.items) {
    const val = scalarString(item);
    if (val !== null) out.push(val);
  }
  return out;
}

function parseSortList(node: unknown, path: string, diagnostics: BaseDiagnostic[]): BaseSortRule[] | undefined {
  if (node === null || node === undefined) return undefined;
  if (!isSeq(node)) {
    diagnostics.push({ severity: "warning", path, message: `Expected a list for ${path}.` });
    return undefined;
  }
  const out: BaseSortRule[] = [];
  for (let i = 0; i < node.items.length; i++) {
    const item = node.items[i];
    if (isScalar(item)) {
      const prop = scalarString(item);
      if (prop) out.push({ property: prop, direction: "ASC" });
      continue;
    }
    if (!isMap(item)) {
      diagnostics.push({ severity: "warning", path: `${path}[${i}]`, message: "Expected sort rule mapping." });
      continue;
    }
    let property: string | null = null;
    let direction: string | null = null;
    for (const pair of item.items) {
      if (!isPair(pair)) continue;
      const k = scalarString(pair.key);
      if (k === "property") property = scalarString(pair.value);
      else if (k === "direction") direction = scalarString(pair.value);
    }
    if (!property) {
      diagnostics.push({ severity: "warning", path: `${path}[${i}]`, message: "Sort rule is missing property." });
      continue;
    }
    out.push({ property, direction: normalizeDirection(direction, `${path}[${i}].direction`, diagnostics) });
  }
  return out;
}

function parseGroupBy(node: unknown, path: string, diagnostics: BaseDiagnostic[]): BaseGroupBy | undefined {
  if (node === null || node === undefined) return undefined;
  if (isScalar(node)) {
    const prop = scalarString(node);
    return prop ? { property: prop, direction: "ASC" } : undefined;
  }
  if (!isMap(node)) {
    diagnostics.push({ severity: "warning", path, message: `Expected mapping or property name for ${path}.` });
    return undefined;
  }
  let property: string | null = null;
  let direction: string | null = null;
  for (const pair of node.items) {
    if (!isPair(pair)) continue;
    const k = scalarString(pair.key);
    if (k === "property") property = scalarString(pair.value);
    else if (k === "direction") direction = scalarString(pair.value);
  }
  if (!property) {
    diagnostics.push({ severity: "warning", path, message: `${path.slice(path.lastIndexOf(".") + 1)} is missing property.` });
    return undefined;
  }
  return { property, direction: normalizeDirection(direction, `${path}.direction`, diagnostics) };
}

function parseGroupOrder(node: unknown, path: string, diagnostics: BaseDiagnostic[]): Array<string | number | boolean | null> | undefined {
  if (node === null || node === undefined) return undefined;
  if (!isSeq(node)) {
    diagnostics.push({ severity: "warning", path, message: `Expected a list for ${path}.` });
    return undefined;
  }
  const out: Array<string | number | boolean | null> = [];
  for (const item of node.items) {
    const prim = scalarPrimitive(item);
    if (prim !== undefined) out.push(prim);
  }
  return out;
}

function parseView(node: unknown, index: number, diagnostics: BaseDiagnostic[]): BaseViewConfig | null {
  const path = `views[${index}]`;
  if (!isMap(node)) {
    diagnostics.push({ severity: "warning", path, message: `View at index ${index} must be a YAML mapping.` });
    return null;
  }
  const view: BaseViewConfig = {
    type: "table",
    name: `View ${index + 1}`,
  };
  let extra: Record<string, unknown> | undefined;
  for (const pair of node.items) {
    if (!isPair(pair)) continue;
    const key = scalarString(pair.key);
    if (key === null || !isSafeKey(key)) continue;
    if (!KNOWN_VIEW_KEYS.has(key)) {
      extra ??= {};
      extra[key] = nodeToSafeJs(pair.value, 1);
      continue;
    }
    switch (key) {
      case "type": {
        const v = scalarString(pair.value);
        if (v) view.type = v;
        break;
      }
      case "name": {
        const v = scalarString(pair.value);
        if (v !== null) view.name = v;
        break;
      }
      case "filters": {
        const parsed = parseFilterNode(pair.value, `${path}.filters`, 0, diagnostics);
        if (parsed) view.filters = parsed;
        break;
      }
      case "order": {
        const list = parseStringList(pair.value, `${path}.order`, diagnostics);
        if (list) view.order = list;
        break;
      }
      case "sort": {
        const list = parseSortList(pair.value, `${path}.sort`, diagnostics);
        if (list) view.sort = list;
        break;
      }
      case "groupBy": {
        const gb = parseGroupBy(pair.value, `${path}.groupBy`, diagnostics);
        if (gb) view.groupBy = gb;
        break;
      }
      case "subGroupBy": {
        const gb = parseGroupBy(pair.value, `${path}.subGroupBy`, diagnostics);
        if (gb) view.subGroupBy = gb;
        break;
      }
      case "groupLists": {
        const v = scalarString(pair.value);
        if (v === "each" || v === "together") view.groupLists = v;
        else if (v !== null) {
          diagnostics.push({
            severity: "warning",
            path: `${path}.groupLists`,
            message: `Unsupported groupLists "${v}". Expected "each" or "together".`,
          });
        }
        break;
      }
      case "groupOrder": {
        const go = parseGroupOrder(pair.value, `${path}.groupOrder`, diagnostics);
        if (go) view.groupOrder = go;
        break;
      }
      case "limit": {
        const num = scalarNumber(pair.value);
        if (num !== null && Number.isInteger(num) && num >= 0) view.limit = num;
        else if (pair.value !== null && !(isScalar(pair.value) && pair.value.value === null)) {
          diagnostics.push({ severity: "warning", path: `${path}.limit`, message: "Expected non-negative integer limit." });
        }
        break;
      }
      case "summaries": {
        view.summaries = parseStringRecord(pair.value, `${path}.summaries`, diagnostics);
        break;
      }
      case "image": {
        const v = scalarString(pair.value);
        if (v !== null) view.image = v;
        break;
      }
      case "imageAspectRatio": {
        const num = scalarNumber(pair.value);
        if (num !== null && num > 0) view.imageAspectRatio = num;
        break;
      }
      case "imageFit": {
        const v = scalarString(pair.value);
        if (v !== null) view.imageFit = v;
        break;
      }
      case "cardSize": {
        const num = scalarNumber(pair.value);
        if (num !== null && num > 0) view.cardSize = num;
        break;
      }
      case "dateProperty": {
        const v = scalarString(pair.value);
        if (v !== null) view.dateProperty = v;
        break;
      }
      case "endDateProperty": {
        const v = scalarString(pair.value);
        if (v !== null) view.endDateProperty = v;
        break;
      }
      case "milestoneProperty": {
        const v = scalarString(pair.value);
        if (v !== null) view.milestoneProperty = v;
        break;
      }
      case "chartType": {
        const type = knownWord(pair.value, BASE_CHART_TYPES, `${path}.chartType`, diagnostics);
        if (type) view.chartType = type;
        else extra = { ...extra, chartType: nodeToSafeJs(pair.value, 1) };
        break;
      }
      case "chartValue": {
        const v = scalarString(pair.value);
        if (v) view.chartValue = v;
        else extra = { ...extra, chartValue: nodeToSafeJs(pair.value, 1) };
        break;
      }
      case "chartSummary": {
        const summary = knownWord(pair.value, BASE_CHART_SUMMARIES, `${path}.chartSummary`, diagnostics);
        if (summary) view.chartSummary = summary;
        else extra = { ...extra, chartSummary: nodeToSafeJs(pair.value, 1) };
        break;
      }
      case "defaultRange": {
        const v = scalarString(pair.value);
        if (v === "month" || v === "week") view.defaultRange = v;
        else if (v !== null) {
          diagnostics.push({
            severity: "warning",
            path: `${path}.defaultRange`,
            message: `Unsupported calendar defaultRange "${v}". Expected "month" or "week".`,
          });
        }
        break;
      }
      case "timelineScale": {
        const v = scalarString(pair.value);
        if (v === "week" || v === "month" || v === "quarter") view.timelineScale = v;
        else if (v !== null) {
          diagnostics.push({
            severity: "warning",
            path: `${path}.timelineScale`,
            message: `Unsupported timelineScale "${v}". Expected "week", "month" or "quarter".`,
          });
        }
        break;
      }
      case "coordinates": {
        const v = scalarString(pair.value);
        if (v !== null) view.coordinates = v;
        break;
      }
      case "markerIcon": {
        const v = scalarString(pair.value);
        if (v !== null) view.markerIcon = v;
        break;
      }
      case "markerColor": {
        const v = scalarString(pair.value);
        if (v !== null) view.markerColor = v;
        break;
      }
      case "defaultZoom": {
        const num = scalarNumber(pair.value);
        if (num !== null) view.defaultZoom = num;
        break;
      }
      case "columnSize": {
        if (isMap(pair.value)) view.columnSize = nodeToSafeJs(pair.value, 1) as Record<string, unknown>;
        else extra = { ...extra, columnSize: nodeToSafeJs(pair.value, 1) };
        break;
      }
      case "rowHeight": {
        const v = scalarString(pair.value);
        if (v !== null) view.rowHeight = v;
        else extra = { ...extra, rowHeight: nodeToSafeJs(pair.value, 1) };
        break;
      }
    }
  }
  if (extra) view.extra = extra;
  return view;
}

function parseViewsSeq(node: unknown, diagnostics: BaseDiagnostic[]): BaseViewConfig[] {
  if (node === null || node === undefined) return [];
  if (!isSeq(node)) {
    diagnostics.push({ severity: "warning", path: "views", message: "Expected views to be a YAML sequence." });
    return [];
  }
  const out: BaseViewConfig[] = [];
  for (let i = 0; i < node.items.length; i++) {
    const view = parseView(node.items[i], i, diagnostics);
    if (view) out.push(view);
  }
  return out;
}

function parseRootMap(root: YAMLMap<unknown, unknown>, diagnostics: BaseDiagnostic[]): BaseDocumentSpec {
  const spec = emptySpec();
  let extra: Record<string, unknown> | undefined;
  for (const pair of root.items) {
    if (!isPair(pair)) continue;
    const key = scalarString(pair.key);
    if (key === null || !isSafeKey(key)) continue;
    if (!KNOWN_TOP_KEYS.has(key)) {
      extra ??= {};
      extra[key] = nodeToSafeJs(pair.value, 1);
      continue;
    }
    switch (key) {
      case "filters": {
        const parsed = parseFilterNode(pair.value, "filters", 0, diagnostics);
        if (parsed) spec.filters = parsed;
        break;
      }
      case "formulas":
        spec.formulas = parseStringRecord(pair.value, "formulas", diagnostics);
        break;
      case "properties":
        spec.properties = parsePropertiesMap(pair.value, diagnostics);
        break;
      case "summaries":
        spec.summaries = parseStringRecord(pair.value, "summaries", diagnostics);
        break;
      case "views":
        spec.views = parseViewsSeq(pair.value, diagnostics);
        break;
    }
  }
  if (extra) spec.extra = extra;
  return spec;
}

export function parseBaseDocumentDoc(raw: string): ParsedBaseDocument & { doc: Document.Parsed | null; text: string } {
  const text = baseView(raw);
  if (text.trim() === "") {
    return { ok: true, spec: emptySpec(), diagnostics: [], doc: null, text };
  }
  let doc: Document.Parsed;
  try {
    doc = parseDocument(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to parse YAML.";
    return {
      ok: false,
      spec: emptySpec(),
      diagnostics: [{ severity: "error", message }],
      doc: null,
      text,
    };
  }
  const diagnostics: BaseDiagnostic[] = [];
  for (const err of doc.errors) {
    const line = err.linePos?.[0]?.line;
    const reason = err.message.split(" at line ")[0]!.trim();
    diagnostics.push({ severity: "error", message: reason, line });
  }
  if (doc.errors.length > 0) {
    return { ok: false, spec: emptySpec(), diagnostics, doc, text };
  }
  if (doc.contents === null) {
    return { ok: true, spec: emptySpec(), diagnostics, doc, text };
  }
  if (!isMap(doc.contents)) {
    diagnostics.push({
      severity: "error",
      message: "A base is a YAML mapping of filters, formulas and views. This file holds something else.",
    });
    return { ok: false, spec: emptySpec(), diagnostics, doc, text };
  }
  const spec = parseRootMap(doc.contents, diagnostics);
  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return { ok: !hasErrors, spec, diagnostics, doc, text };
}

export function parseBaseDocument(raw: string): ParsedBaseDocument {
  const { ok, spec, diagnostics } = parseBaseDocumentDoc(raw);
  return { ok, spec, diagnostics };
}

export function filterNodeToYamlData(node: BaseFilterNode): unknown {
  if (node.kind === "expr") return node.expr;
  return { [node.kind]: node.items.map(filterNodeToYamlData) };
}

export function viewConfigToYamlData(view: BaseViewConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: view.type,
    name: view.name,
  };
  if (view.filters !== undefined) out.filters = filterNodeToYamlData(view.filters);
  if (view.limit !== undefined) out.limit = view.limit;
  if (view.groupBy !== undefined) out.groupBy = { property: view.groupBy.property, direction: view.groupBy.direction };
  if (view.subGroupBy !== undefined) out.subGroupBy = { property: view.subGroupBy.property, direction: view.subGroupBy.direction };
  if (view.groupLists !== undefined) out.groupLists = view.groupLists;
  if (view.groupOrder !== undefined) out.groupOrder = [...view.groupOrder];
  if (view.order !== undefined) out.order = [...view.order];
  if (view.sort !== undefined) out.sort = view.sort.map((s) => ({ property: s.property, direction: s.direction }));
  if (view.summaries !== undefined) out.summaries = { ...view.summaries };
  if (view.image !== undefined) out.image = view.image;
  if (view.imageAspectRatio !== undefined) out.imageAspectRatio = view.imageAspectRatio;
  if (view.imageFit !== undefined) out.imageFit = view.imageFit;
  if (view.cardSize !== undefined) out.cardSize = view.cardSize;
  if (view.dateProperty !== undefined) out.dateProperty = view.dateProperty;
  if (view.endDateProperty !== undefined) out.endDateProperty = view.endDateProperty;
  if (view.milestoneProperty !== undefined) out.milestoneProperty = view.milestoneProperty;
  if (view.defaultRange !== undefined) out.defaultRange = view.defaultRange;
  if (view.timelineScale !== undefined) out.timelineScale = view.timelineScale;
  if (view.chartType !== undefined) out.chartType = view.chartType;
  if (view.chartValue !== undefined) out.chartValue = view.chartValue;
  if (view.chartSummary !== undefined) out.chartSummary = view.chartSummary;
  if (view.coordinates !== undefined) out.coordinates = view.coordinates;
  if (view.markerIcon !== undefined) out.markerIcon = view.markerIcon;
  if (view.markerColor !== undefined) out.markerColor = view.markerColor;
  if (view.defaultZoom !== undefined) out.defaultZoom = view.defaultZoom;
  if (view.columnSize !== undefined) out.columnSize = view.columnSize;
  if (view.rowHeight !== undefined) out.rowHeight = view.rowHeight;
  if (view.extra) {
    for (const [k, v] of Object.entries(view.extra)) {
      if (isSafeKey(k) && !(k in out)) out[k] = v;
    }
  }
  return out;
}
