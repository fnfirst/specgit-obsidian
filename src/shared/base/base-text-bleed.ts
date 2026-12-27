import {
  collectSpecFilterTrees,
  filterNodeAt,
  hasFilterNodeBleed,
  mergeCleanFilters,
  seqItemMergedFrom,
  shiftedFilterChildOf,
} from "./base-filter-align";
import {
  alignSequence,
  commentsOf,
  inBlockRange,
  keepsTextString,
  matchViewIndices,
  maxWeightAssignment,
  mergeCleanScalarList,
  rangesOverlap,
  withinCharBound,
  type BlockRange,
  type PreHeaderOriginCheck,
  type ScalarMvEntry,
  type TextEditSpan,
} from "./base-seq-align";
import {
  parseBaseDocument,
  type BaseDocumentSpec,
  type BaseFilterNode,
  type BaseViewConfig,
} from "./base-schema";

export {
  commentsOf,
  inBlockRange,
  matchViewIndices,
  withinCharBound,
  type BlockRange,
  type PreHeaderOriginCheck,
  type ScalarMvEntry,
  type TextEditSpan,
};

const VIEW_SCALAR_KEYS = [
  "type",
  "name",
  "groupLists",
  "limit",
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
  "rowHeight",
] as const;

function scalarRepr(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return JSON.stringify(value);
  return undefined;
}

function collectFilterScalars(node: BaseFilterNode | undefined, path: string, out: Map<string, string>): void {
  if (!node) return;
  if (node.kind === "expr") {
    out.set(path, node.expr);
    return;
  }
  out.set(`${path}#kind`, node.kind);
  out.set(`${path}#len`, String(node.items.length));
  node.items.forEach((item, i) => collectFilterScalars(item, `${path}/${i}`, out));
}

function collectUnknownScalars(value: unknown, path: string, out: Map<string, string>, depth = 0): void {
  if (depth > 16 || value === undefined) return;
  const repr = scalarRepr(value);
  if (repr !== undefined) {
    out.set(path, repr);
    return;
  }
  if (Array.isArray(value)) {
    out.set(`${path}#len`, String(value.length));
    value.forEach((item, i) => collectUnknownScalars(item, `${path}\0${i}`, out, depth + 1));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) collectUnknownScalars(v, `${path}\0${k}`, out, depth + 1);
    }
  }
}

export function collectViewScalars(view: BaseViewConfig, viewKey: string, out: Map<string, string>): void {
  const p = `views\0${viewKey}`;
  for (const field of VIEW_SCALAR_KEYS) {
    const repr = scalarRepr(view[field]);
    if (repr !== undefined) out.set(`${p}\0${field}`, repr);
  }
  collectFilterScalars(view.filters, `${p}\0filters`, out);
  if (view.order !== undefined) {
    out.set(`${p}\0order#len`, String(view.order.length));
    view.order.forEach((col, j) => out.set(`${p}\0order\0${j}`, col));
  }
  if (view.groupOrder !== undefined) {
    out.set(`${p}\0groupOrder#len`, String(view.groupOrder.length));
    view.groupOrder.forEach((val, j) => {
      const repr = scalarRepr(val);
      if (repr !== undefined) out.set(`${p}\0groupOrder\0${j}`, repr);
    });
  }
  if (view.sort !== undefined) {
    out.set(`${p}\0sort#len`, String(view.sort.length));
    view.sort.forEach((rule, j) => {
      out.set(`${p}\0sort\0${j}\0property`, rule.property);
      out.set(`${p}\0sort\0${j}\0direction`, rule.direction);
    });
  }
  if (view.groupBy !== undefined) {
    out.set(`${p}\0groupBy\0property`, view.groupBy.property);
    out.set(`${p}\0groupBy\0direction`, view.groupBy.direction);
  }
  if (view.subGroupBy !== undefined) {
    out.set(`${p}\0subGroupBy\0property`, view.subGroupBy.property);
    out.set(`${p}\0subGroupBy\0direction`, view.subGroupBy.direction);
  }
  if (view.summaries !== undefined) {
    for (const [k, v] of Object.entries(view.summaries)) out.set(`${p}\0summaries\0${k}`, v);
  }
  if (view.columnSize !== undefined) collectUnknownScalars(view.columnSize, `${p}\0columnSize`, out);
  if (view.extra !== undefined) collectUnknownScalars(view.extra, p, out);
}

export function collectSpecScalars(spec: BaseDocumentSpec, viewKeys?: ReadonlyArray<string | null>): Map<string, string> {
  const out = new Map<string, string>();
  collectFilterScalars(spec.filters, "filters", out);
  for (const [k, v] of Object.entries(spec.formulas)) out.set(`formulas\0${k}`, v);
  for (const [k, v] of Object.entries(spec.summaries)) out.set(`summaries\0${k}`, v);
  for (const [k, cfg] of Object.entries(spec.properties)) {
    const p = `properties\0${k}`;
    if (cfg.displayName !== undefined) out.set(`${p}\0displayName`, cfg.displayName);
    if (cfg.format !== undefined) out.set(`${p}\0format`, cfg.format);
    if (cfg.extra !== undefined) collectUnknownScalars(cfg.extra, p, out);
  }
  if (spec.extra !== undefined) collectUnknownScalars(spec.extra, "extra", out);
  spec.views.forEach((view, i) => {
    const key = viewKeys === undefined ? String(i) : viewKeys[i];
    if (typeof key === "string") collectViewScalars(view, key, out);
  });
  return out;
}

interface ScalarItemOffsets {
  clock: number;
  endClock: number;
  from: number;
  to: number;
  deleted: boolean;
  str?: string;
  bomAtStart?: boolean;
  prevWasCr?: boolean;
}

export function charOffsetInItem(orig: ScalarItemOffsets, targetClock: number): number {
  if (orig.deleted || orig.to <= orig.from) return orig.from;
  const delta = Math.max(0, targetClock - orig.clock);
  if (orig.str === undefined) {
    return orig.from + Math.min(orig.to - orig.from - 1, delta);
  }
  let view = orig.from;
  let prevWasCr = orig.prevWasCr ?? false;
  const limit = Math.min(orig.str.length - 1, delta);
  for (let i = 0; i < limit; i++) {
    const ch = orig.str[i]!;
    if (orig.bomAtStart && i === 0 && ch === "\uFEFF") continue;
    if (ch === "\n" && prevWasCr) {
      prevWasCr = false;
      continue;
    }
    prevWasCr = ch === "\r";
    view += 1;
  }
  return Math.min(orig.to - 1, view);
}

export function clockAtViewOffset(item: ScalarItemOffsets, targetView: number): number {
  const delta = Math.max(0, targetView - item.from);
  if (item.str === undefined) return Math.min(item.endClock - 1, item.clock + delta);
  let view = item.from;
  let prevWasCr = item.prevWasCr ?? false;
  for (let i = 0; i < item.str.length; i++) {
    const ch = item.str[i]!;
    if (item.bomAtStart && i === 0 && ch === "\uFEFF") continue;
    if (ch === "\n" && prevWasCr) {
      prevWasCr = false;
      continue;
    }
    if (view >= targetView) return item.clock + i;
    prevWasCr = ch === "\r";
    view += 1;
  }
  return Math.max(item.clock, item.endClock - 1);
}

export function trimTrailingBlankLines(source: string, start: number, end: number): number {
  const firstNl = source.indexOf("\n", start);
  if (firstNl < 0 || firstNl >= end) return end;
  let ce = end;
  while (ce > firstNl + 1) {
    let lineEnd = ce;
    if (lineEnd > firstNl + 1 && source[lineEnd - 1] === "\n") lineEnd -= 1;
    if (lineEnd > firstNl + 1 && source[lineEnd - 1] === "\r") lineEnd -= 1;
    const lineStart = source.lastIndexOf("\n", lineEnd - 1) + 1;
    if (lineStart < firstNl + 1) break;
    if (!/^[ \t]*$/.test(source.slice(lineStart, lineEnd))) break;
    ce = lineStart;
  }
  return ce;
}

export function isNonBlankNonBlockLine(rawText: string, docOffset: number, blocks: readonly BlockRange[]): boolean {
  const lineStart = rawText.lastIndexOf("\n", docOffset - 1) + 1;
  let lineEnd: number;
  if (rawText[docOffset] === "\n" || (rawText[docOffset] === "\r" && rawText[docOffset + 1] === "\n")) {
    lineEnd = docOffset;
  } else {
    const nl = rawText.indexOf("\n", docOffset);
    lineEnd = nl >= 0 ? nl : rawText.length;
  }
  if (!/\S/.test(rawText.slice(lineStart, lineEnd))) return false;
  return !blocks.some((b) => rangesOverlap(lineStart, Math.max(lineStart + 1, lineEnd), b.start, b.end));
}

export function trimItemTrailingBlanks(sub: string, startsLine: boolean): number {
  let ce = sub.length;
  while (ce > 0) {
    let lineEnd = ce;
    if (sub[lineEnd - 1] === "\n") lineEnd -= 1;
    if (lineEnd > 0 && sub[lineEnd - 1] === "\r") lineEnd -= 1;
    const lineStart = lineEnd > 0 ? sub.lastIndexOf("\n", lineEnd - 1) + 1 : 0;
    if (lineStart === 0 && !startsLine) break;
    if (!/^[ \t]*$/.test(sub.slice(lineStart, lineEnd))) break;
    ce = lineStart;
  }
  return ce;
}

export function hasNonConcurrentDivergence(
  candidateSource: string,
  authoritativeSpec: BaseDocumentSpec,
  concurrent: ReadonlyMap<string, readonly ScalarMvEntry[]>,
  legacyPaths?: ReadonlySet<string>,
): boolean {
  const parsed = parseBaseDocument(candidateSource);
  if (!parsed.ok) return true;
  const candS = collectSpecScalars(parsed.spec);
  const authS = collectSpecScalars(authoritativeSpec);
  const paths = new Set<string>([...authS.keys(), ...candS.keys()]);
  for (const path of paths) {
    const authVal = authS.get(path);
    const candVal = candS.get(path);
    if (candVal === authVal) continue;
    const entries = concurrent.get(path);
    if (entries && candVal !== undefined && withinCharBound(candVal, entries)) continue;
    if (legacyPaths?.has(path) && candVal !== undefined && authVal !== undefined && keepsTextString(candVal, authVal)) {
      continue;
    }
    return true;
  }
  return false;
}

function seqParentOf(path: string): string | null {
  const clean = path.replace(/#(?:len|kind)$/, "");
  const isMeta = clean !== path;
  if (clean === "filters" || clean.startsWith("filters/")) {
    if (isMeta) return clean;
    const last = clean.lastIndexOf("/");
    return last > 0 ? clean.slice(0, last) : null;
  }
  const viewFilter = /^(views\0[^\0]+\0filters(?:\/.+)?)$/.exec(clean);
  if (viewFilter) {
    const full = viewFilter[1]!;
    if (isMeta) return full;
    const last = full.lastIndexOf("/");
    return last > 0 ? full.slice(0, last) : null;
  }
  const match = /^(views\0[^\0]+\0(?:order|groupOrder|sort))(?:[\0]|$)/.exec(clean);
  return match ? match[1]! : null;
}

function collectFilterSeqSnapshots(node: BaseFilterNode | undefined, path: string, out: Map<string, string>): void {
  if (!node || node.kind === "expr") return;
  const direct = node.items.map((item) => (item.kind === "expr" ? item.expr : { $group: item.kind }));
  out.set(path, JSON.stringify({ kind: node.kind, items: direct }));
  node.items.forEach((item, i) => collectFilterSeqSnapshots(item, `${path}/${i}`, out));
}

function collectSeqSnapshots(spec: BaseDocumentSpec, viewKeys: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  collectFilterSeqSnapshots(spec.filters, "filters", out);
  spec.views.forEach((view, i) => {
    const p = `views\0${viewKeys[i]!}`;
    if (view.order !== undefined) out.set(`${p}\0order`, JSON.stringify(view.order));
    if (view.groupOrder !== undefined) out.set(`${p}\0groupOrder`, JSON.stringify(view.groupOrder));
    if (view.sort !== undefined) out.set(`${p}\0sort`, JSON.stringify(view.sort));
    collectFilterSeqSnapshots(view.filters, `${p}\0filters`, out);
  });
  return out;
}

function seqListKeyOf(path: string): string | null {
  const sortMatch = /^(views\0[^\0]+\0sort)\0\d+\0(property|direction)$/.exec(path);
  if (sortMatch) return `${sortMatch[1]!}\0${sortMatch[2]!}`;
  return seqParentOf(path);
}

function collectSeqValueLists(scalars: ReadonlyMap<string, string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [path, val] of scalars) {
    if (path.endsWith("#len") || path.endsWith("#kind")) continue;
    const key = seqListKeyOf(path);
    if (!key) continue;
    let list = out.get(key);
    if (!list) {
      list = [];
      out.set(key, list);
    }
    list.push(val);
  }
  return out;
}

interface KnownViewMatcher {
  key: string;
  names: Set<string>;
  type: string;
  fields: Set<string>;
}

function viewFieldSignature(view: BaseViewConfig): Set<string> {
  const scalars = new Map<string, string>();
  collectViewScalars(view, "", scalars);
  const out = new Set<string>();
  for (const [path, val] of scalars) {
    if (path === "views\0\0name" || path === "views\0\0type" || path.endsWith("#len") || path.endsWith("#kind")) continue;
    out.add(`${path}\0${val}`);
  }
  return out;
}

function addViewFields(target: Set<string>, view: BaseViewConfig): void {
  for (const entry of viewFieldSignature(view)) target.add(entry);
}

function fieldOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const entry of a) if (b.has(entry)) count += 1;
  return count;
}

function matchKnownViews(
  known: readonly KnownViewMatcher[],
  next: readonly BaseViewConfig[],
  allowBlindTypeFallback = true,
  distinctNames?: ReadonlySet<string>,
  forbidden?: ReadonlySet<string>,
): Array<number | null> {
  const canPair = (item: KnownViewMatcher, view: BaseViewConfig, ki: number, nj: number): boolean => {
    if (forbidden?.has(`${nj}:${ki}`)) return false;
    if (!distinctNames || !distinctNames.has(view.name)) return true;
    for (const name of item.names) if (name !== view.name && distinctNames.has(name)) return false;
    return true;
  };
  const nextCounts = new Map<string, number>();
  for (const view of next) nextCounts.set(view.name, (nextCounts.get(view.name) ?? 0) + 1);
  const knownNameCounts = new Map<string, number>();
  for (const item of known) {
    for (const name of item.names) knownNameCounts.set(name, (knownNameCounts.get(name) ?? 0) + 1);
  }
  const used = new Set<number>();
  const matched: Array<number | null> = new Array<number | null>(next.length).fill(null);
  next.forEach((v, j) => {
    if (nextCounts.get(v.name) !== 1 || knownNameCounts.get(v.name) !== 1) return;
    const hit = known.findIndex((item, i) => !used.has(i) && item.names.has(v.name) && !forbidden?.has(`${j}:${i}`));
    if (hit >= 0) {
      matched[j] = hit;
      used.add(hit);
    }
  });
  next.forEach((v, j) => {
    if (matched[j] !== null) return;
    const typed = known.findIndex((item, i) => !used.has(i) && item.names.has(v.name) && item.type === v.type && !forbidden?.has(`${j}:${i}`));
    const hit = typed >= 0 ? typed : known.findIndex((item, i) => !used.has(i) && item.names.has(v.name) && !forbidden?.has(`${j}:${i}`));
    if (hit >= 0) {
      matched[j] = hit;
      used.add(hit);
    }
  });
  const remNext: number[] = [];
  for (let j = 0; j < next.length; j++) if (matched[j] === null) remNext.push(j);
  const remKnown: number[] = [];
  for (let i = 0; i < known.length; i++) if (!used.has(i)) remKnown.push(i);
  if (remNext.length > 0 && remKnown.length > 0) {
    const nextSigs = remNext.map((j) => viewFieldSignature(next[j]!));
    const pairScore = (r: number, c: number): number => {
      const nj = remNext[r]!;
      const ki = remKnown[c]!;
      const v = next[nj]!;
      const item = known[ki]!;
      if (item.type !== v.type || !canPair(item, v, ki, nj)) return 0;
      const sig = nextSigs[r]!;
      if (sig.size === 0) return 0;
      const overlap = fieldOverlap(sig, item.fields);
      if (overlap === 0) return 0;
      const nameHit = [...item.names].some((name) => keepsTextString(v.name, name) || keepsTextString(name, v.name))
        ? 2
        : [...item.names].some((name) => Math.min(v.name.length, name.length) >= 4 && (v.name.includes(name) || name.includes(v.name)))
          ? 1
          : 0;
      const mismatches = sig.size - overlap + (item.fields.size - overlap);
      return overlap * 1000 + nameHit * 100 + Math.max(0, 99 - mismatches);
    };
    const assigned = maxWeightAssignment(remNext.length, remKnown.length, pairScore);
    for (let r = 0; r < remNext.length; r++) {
      const c = assigned[r];
      if (c !== null && c !== undefined) {
        const ki = remKnown[c]!;
        matched[remNext[r]!] = ki;
        used.add(ki);
      }
    }
  }
  next.forEach((v, j) => {
    if (matched[j] !== null) return;
    const hit = known.findIndex(
      (item, i) =>
        !used.has(i) &&
        item.type === v.type &&
        canPair(item, v, i, j) &&
        [...item.names].some(
          (name) =>
            keepsTextString(v.name, name) ||
            keepsTextString(name, v.name) ||
            (Math.min(v.name.length, name.length) >= 4 && (v.name.includes(name) || name.includes(v.name))),
        ),
    );
    if (hit >= 0) {
      matched[j] = hit;
      used.add(hit);
    }
  });
  next.forEach((v, j) => {
    if (matched[j] === null && j < known.length && !used.has(j) && known[j]!.type === v.type && canPair(known[j]!, v, j, j)) {
      matched[j] = j;
      used.add(j);
    }
  });
  if (allowBlindTypeFallback) {
    next.forEach((v, j) => {
      if (matched[j] !== null) return;
      const hit = known.findIndex((item, i) => !used.has(i) && item.type === v.type && canPair(item, v, i, j));
      if (hit >= 0) {
        matched[j] = hit;
        used.add(hit);
      }
    });
  }
  next.forEach((v, j) => {
    if (matched[j] === null && j < known.length && !used.has(j) && canPair(known[j]!, v, j, j)) {
      matched[j] = j;
      used.add(j);
    }
  });
  return matched;
}

export function matchViewConfigs(
  existing: readonly BaseViewConfig[],
  next: readonly BaseViewConfig[],
): Array<number | null> {
  const matchers: KnownViewMatcher[] = existing.map((v, i) => ({
    key: String(i),
    names: new Set([v.name]),
    type: v.type,
    fields: viewFieldSignature(v),
  }));
  return matchKnownViews(matchers, next, false);
}

function viewMatchStrength(baseView: BaseViewConfig, candView: BaseViewConfig): number {
  if (baseView.name === candView.name) return 10000 + (baseView.type === candView.type ? 1000 : 0);
  if (baseView.type !== candView.type) return -1000;
  const baseSig = viewFieldSignature(baseView);
  const candSig = viewFieldSignature(candView);
  const overlap = fieldOverlap(baseSig, candSig);
  const mismatches = baseSig.size - overlap + (candSig.size - overlap);
  const fieldKeyOf = (entry: string) => entry.slice(0, entry.lastIndexOf("\0"));
  const baseFieldKeys = new Set([...baseSig].map(fieldKeyOf));
  let sharedKeys = 0;
  for (const key of new Set([...candSig].map(fieldKeyOf))) if (baseFieldKeys.has(key)) sharedKeys += 1;
  const grown = keepsTextString(candView.name, baseView.name) || keepsTextString(baseView.name, candView.name);
  const sub =
    Math.min(candView.name.length, baseView.name.length) >= 4 &&
    (candView.name.includes(baseView.name) || baseView.name.includes(candView.name));
  return overlap * 100 - mismatches * 10 + sharedKeys * 5 + (grown ? 20 : 0) + (sub ? 2 : 0);
}

function resolveDistinctViewClashes(
  baseMatchers: readonly KnownViewMatcher[],
  baseViews: readonly BaseViewConfig[],
  aViews: readonly BaseViewConfig[],
  bViews: readonly BaseViewConfig[],
  aMatch: Array<number | null>,
  bMatch: Array<number | null>,
  distinctNames: ReadonlySet<string>,
): void {
  const forbiddenA = new Set<string>();
  const forbiddenB = new Set<string>();
  const maxRounds = (aViews.length + bViews.length + 1) * Math.max(1, baseViews.length);
  for (let round = 0; round < maxRounds; round++) {
    let changedA = false;
    let changedB = false;
    for (let aj = 0; aj < aMatch.length; aj++) {
      const bi = aMatch[aj];
      if (bi === null || bi === undefined) continue;
      const bj = bMatch.indexOf(bi);
      if (bj < 0) continue;
      const aView = aViews[aj]!;
      const bView = bViews[bj]!;
      if (aView.name === bView.name || !distinctNames.has(aView.name) || !distinctNames.has(bView.name)) continue;
      const baseView = baseViews[bi]!;
      const aScore = viewMatchStrength(baseView, aView);
      const bScore = viewMatchStrength(baseView, bView);
      if (aScore > bScore) {
        forbiddenB.add(`${bj}:${bi}`);
        changedB = true;
      } else if (bScore > aScore) {
        forbiddenA.add(`${aj}:${bi}`);
        changedA = true;
      } else {
        forbiddenA.add(`${aj}:${bi}`);
        forbiddenB.add(`${bj}:${bi}`);
        changedA = true;
        changedB = true;
      }
    }
    if (!changedA && !changedB) break;
    if (changedA) {
      const nextA = matchKnownViews(baseMatchers, aViews, true, distinctNames, forbiddenA);
      for (let i = 0; i < aMatch.length; i++) aMatch[i] = nextA[i] ?? null;
    }
    if (changedB) {
      const nextB = matchKnownViews(baseMatchers, bViews, true, distinctNames, forbiddenB);
      for (let i = 0; i < bMatch.length; i++) bMatch[i] = nextB[i] ?? null;
    }
  }
}

export function hasThreeWayBleed(
  baseSource: string,
  aSource: string,
  bSource: string,
  mergedSource: string,
): boolean {
  const m = parseBaseDocument(mergedSource);
  if (!m.ok) return true;
  const base = parseBaseDocument(baseSource);
  const a = parseBaseDocument(aSource);
  const b = parseBaseDocument(bSource);
  if (!base.ok || !a.ok || !b.ok) return false;

  const baseKeys = base.spec.views.map((_, i) => `b:${i}`);
  const baseMatchers: KnownViewMatcher[] = base.spec.views.map((v, i) => ({
    key: baseKeys[i]!,
    names: new Set([v.name]),
    type: v.type,
    fields: viewFieldSignature(v),
  }));
  const mergedNames = new Set(m.spec.views.map((v) => v.name));
  const aMatch = matchKnownViews(baseMatchers, a.spec.views, true, mergedNames);
  const bMatch = matchKnownViews(baseMatchers, b.spec.views, true, mergedNames);
  resolveDistinctViewClashes(baseMatchers, base.spec.views, a.spec.views, b.spec.views, aMatch, bMatch, mergedNames);
  const aKeys = a.spec.views.map((_, j) => (aMatch[j] !== null ? baseKeys[aMatch[j]!]! : `a:${j}`));
  const bKeys = b.spec.views.map((_, j) => (bMatch[j] !== null ? baseKeys[bMatch[j]!]! : `c:${j}`));

  const knownViews: KnownViewMatcher[] = baseMatchers.map((item) => ({
    key: item.key,
    names: new Set(item.names),
    type: item.type,
    fields: new Set(item.fields),
  }));
  a.spec.views.forEach((v, j) => {
    const idx = aMatch[j];
    if (typeof idx === "number") {
      knownViews[idx]!.names.add(v.name);
      addViewFields(knownViews[idx]!.fields, v);
    } else {
      knownViews.push({ key: aKeys[j]!, names: new Set([v.name]), type: v.type, fields: viewFieldSignature(v) });
    }
  });
  b.spec.views.forEach((v, j) => {
    const idx = bMatch[j];
    if (typeof idx === "number") {
      knownViews[idx]!.names.add(v.name);
      addViewFields(knownViews[idx]!.fields, v);
    } else {
      knownViews.push({ key: bKeys[j]!, names: new Set([v.name]), type: v.type, fields: viewFieldSignature(v) });
    }
  });
  const mMatch = matchKnownViews(knownViews, m.spec.views);
  const mKeys = m.spec.views.map((_, j) => (mMatch[j] !== null ? knownViews[mMatch[j]!]!.key : `m:${j}`));

  const baseS = collectSpecScalars(base.spec, baseKeys);
  const aS = collectSpecScalars(a.spec, aKeys);
  const bS = collectSpecScalars(b.spec, bKeys);
  const mS = collectSpecScalars(m.spec, mKeys);

  const baseSeqs = collectSeqSnapshots(base.spec, baseKeys);
  const aSeqs = collectSeqSnapshots(a.spec, aKeys);
  const bSeqs = collectSeqSnapshots(b.spec, bKeys);
  const concurrentSeqs = new Set<string>();
  for (const key of new Set([...baseSeqs.keys(), ...aSeqs.keys(), ...bSeqs.keys()])) {
    if (aSeqs.get(key) !== baseSeqs.get(key) && bSeqs.get(key) !== baseSeqs.get(key)) concurrentSeqs.add(key);
  }
  const baseSeqLists = concurrentSeqs.size > 0 ? collectSeqValueLists(baseS) : null;
  const aSeqLists = concurrentSeqs.size > 0 ? collectSeqValueLists(aS) : null;
  const bSeqLists = concurrentSeqs.size > 0 ? collectSeqValueLists(bS) : null;
  const aSeqSets = aSeqLists ? new Map([...aSeqLists].map(([k, v]) => [k, new Set(v)])) : null;
  const bSeqSets = bSeqLists ? new Map([...bSeqLists].map(([k, v]) => [k, new Set(v)])) : null;
  const alignCache = new Map<string, { a: Array<number | null>; b: Array<number | null> }>();

  const baseFilterTrees = collectSpecFilterTrees(base.spec, baseKeys);
  const aFilterTrees = collectSpecFilterTrees(a.spec, aKeys);
  const bFilterTrees = collectSpecFilterTrees(b.spec, bKeys);
  const concurrentFilterTrees = new Set<string>(concurrentSeqs);
  for (const key of new Set([...baseFilterTrees.keys(), ...aFilterTrees.keys(), ...bFilterTrees.keys()])) {
    if (aFilterTrees.get(key) !== baseFilterTrees.get(key) && bFilterTrees.get(key) !== baseFilterTrees.get(key)) {
      concurrentFilterTrees.add(key);
    }
  }
  const validatedFilterAncs = new Set<string>();
  for (const anc of concurrentFilterTrees) {
    if (anc !== "filters" && !anc.startsWith("filters/") && !anc.includes("\0filters")) continue;
    if (shiftedFilterChildOf(`${anc}#kind`, concurrentFilterTrees) !== null) continue;
    const baseN = filterNodeAt(base.spec, baseKeys, anc);
    const aN = filterNodeAt(a.spec, aKeys, anc);
    const bN = filterNodeAt(b.spec, bKeys, anc);
    const mN = filterNodeAt(m.spec, mKeys, anc);
    if (aN && bN) {
      if (!mN) return true;
      if (hasFilterNodeBleed(baseN, aN, bN, mN)) return true;
      validatedFilterAncs.add(anc);
    } else if (!aN && !bN) {
      if (mN) return true;
      validatedFilterAncs.add(anc);
    } else {
      if (mN && JSON.stringify(mN) !== JSON.stringify(aN ?? bN)) return true;
      validatedFilterAncs.add(anc);
    }
  }
  const deletedConflict = new Map<string, "a" | "b" | "drop">();
  for (const key of baseKeys) {
    const inA = aKeys.includes(key);
    const inB = bKeys.includes(key);
    if (inA === inB) continue;
    if (!mKeys.includes(key)) {
      deletedConflict.set(key, "drop");
      continue;
    }
    const surviving = inA ? aS : bS;
    const prefix = `views\0${key}\0`;
    let edited = false;
    for (const p of new Set([...baseS.keys(), ...surviving.keys()])) {
      if (p.startsWith(prefix) && surviving.get(p) !== baseS.get(p)) {
        edited = true;
        break;
      }
    }
    if (edited) deletedConflict.set(key, inA ? "a" : "b");
  }

  const allPaths = new Set<string>([...baseS.keys(), ...aS.keys(), ...bS.keys(), ...mS.keys()]);
  for (const path of allPaths) {
    const baseVal = baseS.get(path);
    const aVal = aS.get(path);
    const bVal = bS.get(path);
    const mVal = mS.get(path);
    if (path.startsWith("views\0") && deletedConflict.size > 0) {
      const end = path.indexOf("\0", 6);
      const mode = end > 6 ? deletedConflict.get(path.slice(6, end)) : undefined;
      if (mode !== undefined) {
        if (mode === "drop" ? mVal === undefined : mVal === (mode === "a" ? aVal : bVal)) continue;
        return true;
      }
    }
    if (
      validatedFilterAncs.size > 0 &&
      (validatedFilterAncs.has(path) ||
        validatedFilterAncs.has(path.replace(/#(?:len|kind)$/, "")) ||
        shiftedFilterChildOf(path, validatedFilterAncs) !== null ||
        [...validatedFilterAncs].some((anc) => path.startsWith(`${anc}/`)))
    ) {
      continue;
    }
    const aChanged = aVal !== baseVal;
    const bChanged = bVal !== baseVal;
    const seqParent = seqParentOf(path);
    if (seqParent && concurrentSeqs.has(seqParent)) {
      if (mVal === undefined || path.endsWith("#len") || path.endsWith("#kind")) continue;
      const listKey = seqListKeyOf(path) ?? seqParent;
      if (aSeqSets?.get(listKey)?.has(mVal) || bSeqSets?.get(listKey)?.has(mVal)) continue;
      const baseList = baseSeqLists?.get(listKey);
      const aList = aSeqLists?.get(listKey);
      const bList = bSeqLists?.get(listKey);
      let aligned = alignCache.get(listKey);
      if (!aligned) {
        aligned = {
          a: baseList && aList ? alignSequence(baseList, aList) : [],
          b: baseList && bList ? alignSequence(baseList, bList) : [],
        };
        alignCache.set(listKey, aligned);
      }
      if (seqItemMergedFrom(mVal, baseList, aList, bList, aligned.a, aligned.b)) {
        continue;
      }
      return true;
    }
    if (aChanged && bChanged) {
      if (mVal === undefined || path.endsWith("#len") || path.endsWith("#kind")) continue;
      if (!withinCharBound(mVal, [{ next: aVal ?? "", prev: baseVal ?? "" }, { next: bVal ?? "", prev: baseVal ?? "" }])) {
        return true;
      }
      continue;
    }
    const expected = aChanged ? aVal : bChanged ? bVal : baseVal;
    if (mVal !== expected) return true;
  }
  return false;
}

export function threeWayConcurrentScalars(
  prevSource: string,
  nextSource: string,
  seenSource: string,
  afterSpec: BaseDocumentSpec,
  existing?: ReadonlyMap<string, readonly ScalarMvEntry[]>,
): Map<string, readonly ScalarMvEntry[]> {
  const out = new Map<string, readonly ScalarMvEntry[]>(existing ?? []);
  const prev = parseBaseDocument(prevSource);
  const next = parseBaseDocument(nextSource);
  const seen = parseBaseDocument(seenSource);
  if (!prev.ok || !next.ok || !seen.ok) return out;

  const afterMatchers: KnownViewMatcher[] = afterSpec.views.map((v, i) => ({
    key: String(i),
    names: new Set([v.name]),
    type: v.type,
    fields: viewFieldSignature(v),
  }));
  const prevMatch = matchKnownViews(afterMatchers, prev.spec.views);
  const prevKeys = prevMatch.map((idx) => (idx === null ? null : String(idx)));
  prev.spec.views.forEach((v, j) => {
    const idx = prevMatch[j];
    if (typeof idx === "number") {
      afterMatchers[idx]!.names.add(v.name);
      addViewFields(afterMatchers[idx]!.fields, v);
    }
  });
  const nextKeys = matchKnownViews(afterMatchers, next.spec.views).map((idx) => (idx === null ? null : String(idx)));
  const seenKeys = matchKnownViews(afterMatchers, seen.spec.views).map((idx) => (idx === null ? null : String(idx)));

  const prevS = collectSpecScalars(prev.spec, prevKeys);
  const nextS = collectSpecScalars(next.spec, nextKeys);
  const seenS = collectSpecScalars(seen.spec, seenKeys);

  for (const path of new Set([...nextS.keys(), ...seenS.keys()])) {
    if (path.endsWith("#len") || path.endsWith("#kind")) continue;
    const prevVal = prevS.get(path);
    const nextVal = nextS.get(path);
    const seenVal = seenS.get(path);
    if (nextVal === undefined || seenVal === undefined) continue;
    if (nextVal !== prevVal && seenVal !== prevVal && nextVal !== seenVal) {
      out.set(path, [
        { next: nextVal, prev: prevVal ?? "" },
        { next: seenVal, prev: prevVal ?? "" },
      ]);
    }
  }
  return out;
}

export function promoteCleanSeqMerges(
  baseSpec: BaseDocumentSpec,
  cleanSpec: BaseDocumentSpec,
  typedSpec: BaseDocumentSpec,
  savedSpec: BaseDocumentSpec,
  mergedSpec: BaseDocumentSpec | null,
): BaseDocumentSpec {
  const filters =
    typedSpec.filters &&
    savedSpec.filters &&
    JSON.stringify(typedSpec.filters) !== JSON.stringify(baseSpec.filters) &&
    JSON.stringify(savedSpec.filters) !== JSON.stringify(baseSpec.filters)
      ? mergeCleanFilters(baseSpec.filters, cleanSpec.filters, typedSpec.filters, savedSpec.filters, mergedSpec?.filters)
      : cleanSpec.filters;
  const cleanNames = new Set(cleanSpec.views.map((v) => v.name));
  const baseMatchers: KnownViewMatcher[] = baseSpec.views.map((v, i) => ({
    key: `b:${i}`,
    names: new Set([v.name]),
    type: v.type,
    fields: viewFieldSignature(v),
  }));
  const tMatch = matchKnownViews(baseMatchers, typedSpec.views, true, cleanNames);
  const sMatch = matchKnownViews(baseMatchers, savedSpec.views, true, cleanNames);
  resolveDistinctViewClashes(baseMatchers, baseSpec.views, typedSpec.views, savedSpec.views, tMatch, sMatch, cleanNames);
  const knownViews: KnownViewMatcher[] = baseMatchers.map((item) => ({
    key: item.key,
    names: new Set(item.names),
    type: item.type,
    fields: new Set(item.fields),
  }));
  const typedByKey = new Map<string, BaseViewConfig>();
  typedSpec.views.forEach((v, j) => {
    const idx = tMatch[j];
    if (typeof idx === "number") {
      knownViews[idx]!.names.add(v.name);
      addViewFields(knownViews[idx]!.fields, v);
      typedByKey.set(knownViews[idx]!.key, v);
    } else {
      const key = `t:${j}`;
      knownViews.push({ key, names: new Set([v.name]), type: v.type, fields: viewFieldSignature(v) });
      typedByKey.set(key, v);
    }
  });
  const savedByKey = new Map<string, BaseViewConfig>();
  savedSpec.views.forEach((v, j) => {
    const idx = sMatch[j];
    if (typeof idx === "number") {
      knownViews[idx]!.names.add(v.name);
      addViewFields(knownViews[idx]!.fields, v);
      savedByKey.set(knownViews[idx]!.key, v);
    } else {
      const key = `s:${j}`;
      knownViews.push({ key, names: new Set([v.name]), type: v.type, fields: viewFieldSignature(v) });
      savedByKey.set(key, v);
    }
  });
  const baseByKey = new Map<string, BaseViewConfig>(baseSpec.views.map((v, i) => [`b:${i}`, v]));
  const mergedByKey = new Map<string, BaseViewConfig>();
  if (mergedSpec) {
    matchKnownViews(knownViews, mergedSpec.views).forEach((ki, mi) => {
      if (ki !== null) mergedByKey.set(knownViews[ki]!.key, mergedSpec.views[mi]!);
    });
  }
  const cMatch = matchKnownViews(knownViews, cleanSpec.views);
  let viewsChanged = false;
  const views = cleanSpec.views.map((cv, ci) => {
    const ki = cMatch[ci];
    if (ki === null || ki === undefined) return cv;
    const key = knownViews[ki]!.key;
    const bv = baseByKey.get(key);
    const tv = typedByKey.get(key);
    const sv = savedByKey.get(key);
    const mv = mergedByKey.get(key);
    if (!bv || !tv || !sv) return cv;
    const groupOrder = tv.groupOrder && sv.groupOrder && JSON.stringify(tv.groupOrder) !== JSON.stringify(bv.groupOrder) && JSON.stringify(sv.groupOrder) !== JSON.stringify(bv.groupOrder)
      ? mergeCleanScalarList(bv.groupOrder, tv.groupOrder, sv.groupOrder, mv?.groupOrder)
      : cv.groupOrder;
    const vf =
      tv.filters &&
      sv.filters &&
      JSON.stringify(tv.filters) !== JSON.stringify(bv.filters) &&
      JSON.stringify(sv.filters) !== JSON.stringify(bv.filters)
        ? mergeCleanFilters(bv.filters, cv.filters, tv.filters, sv.filters, mv?.filters)
        : cv.filters;
    const goChanged = groupOrder !== cv.groupOrder && JSON.stringify(groupOrder) !== JSON.stringify(cv.groupOrder);
    if (!goChanged && vf === cv.filters) return cv;
    viewsChanged = true;
    return { ...cv, ...(goChanged ? { groupOrder } : {}), ...(vf !== cv.filters ? { filters: vf } : {}) };
  });
  if (filters === cleanSpec.filters && !viewsChanged) return cleanSpec;
  return { ...cleanSpec, ...(filters !== undefined ? { filters } : {}), views };
}
