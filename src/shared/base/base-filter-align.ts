import { BASE_VIEW_KEYS, isSafeKey, parseBaseDocument, type BaseDocumentSpec, type BaseFilterNode } from "./base-schema";
import {
  alignSequence,
  clampContentEnd,
  coalesceBlockRanges,
  exactLcsPairs,
  hashKey32,
  hasOverlappingDelete,
  keepsTextString,
  maxWeightAssignment,
  mergeCleanScalarList,
  rangesOverlap,
  rebaseText,
  subtractBlockRanges,
  withinCharBound,
  type BlockRange,
  type EffectiveOwnerSpans,
  type ScalarMvEntry,
  type SpanClaim,
} from "./base-seq-align";

function allFilterExprs(node: BaseFilterNode): string[] {
  return node.kind === "expr" ? [node.expr] : node.items.flatMap((x) => allFilterExprs(x));
}

function alignFilterGroups(
  baseGroups: readonly BaseFilterNode[],
  sideGroups: readonly BaseFilterNode[],
): Array<number | null> {
  const matched = new Array<number | null>(baseGroups.length).fill(null);
  if (baseGroups.length === 0 || sideGroups.length === 0) return matched;
  const baseJson = baseGroups.map((g) => JSON.stringify(g));
  const sideJson = sideGroups.map((g) => JSON.stringify(g));
  const usedSide = new Set<number>();
  for (const [bi, si] of exactLcsPairs(baseJson, sideJson)) {
    matched[bi] = si;
    usedSide.add(si);
  }
  const remBase: number[] = [];
  for (let bi = 0; bi < baseGroups.length; bi++) if (matched[bi] === null) remBase.push(bi);
  const remSide: number[] = [];
  for (let si = 0; si < sideGroups.length; si++) if (!usedSide.has(si)) remSide.push(si);
  if (remBase.length === 0 || remSide.length === 0) return matched;
  const baseExprs = remBase.map((bi) => allFilterExprs(baseGroups[bi]!));
  const sideExprs = remSide.map((si) => allFilterExprs(sideGroups[si]!));
  const scores = new Int32Array(remBase.length * remSide.length);
  for (let r = 0; r < remBase.length; r++) {
    const bg = baseGroups[remBase[r]!]!;
    const bExpr = baseExprs[r]!;
    for (let c = 0; c < remSide.length; c++) {
      const sg = sideGroups[remSide[c]!]!;
      const exprScore = alignSequence(bExpr, sideExprs[c]!).filter((x) => x !== null).length;
      if (exprScore > 0) {
        scores[r * remSide.length + c] = exprScore * 128 + (sg.kind === bg.kind ? 1 : 0);
      }
    }
  }
  const assigned = maxWeightAssignment(remBase.length, remSide.length, (r, c) => scores[r * remSide.length + c]!);
  for (let r = 0; r < remBase.length; r++) {
    const c = assigned[r];
    if (c !== null && c !== undefined) matched[remBase[r]!] = remSide[c]!;
  }
  return matched;
}

export function mergeCleanFilters(
  baseF: BaseFilterNode | undefined,
  cleanF: BaseFilterNode | undefined,
  typedF: BaseFilterNode | undefined,
  savedF: BaseFilterNode | undefined,
  mergedF: BaseFilterNode | undefined,
): BaseFilterNode | undefined {
  if (!baseF || !typedF || !savedF) return cleanF;
  if (baseF.kind === "expr" && typedF.kind === "expr" && savedF.kind === "expr") {
    if (cleanF?.kind === "expr" && cleanF.expr !== typedF.expr && cleanF.expr !== savedF.expr) return cleanF;
    if (hasOverlappingDelete(baseF.expr, typedF.expr, savedF.expr)) return cleanF;
    const cand = mergedF?.kind === "expr" ? mergedF.expr : rebaseText(baseF.expr, savedF.expr, typedF.expr);
    if (
      cand !== typedF.expr &&
      cand !== savedF.expr &&
      keepsTextString(cand, typedF.expr) &&
      keepsTextString(cand, savedF.expr) &&
      withinCharBound(cand, [{ next: typedF.expr, prev: baseF.expr }, { next: savedF.expr, prev: baseF.expr }])
    ) {
      return { kind: "expr", expr: cand };
    }
    return cleanF;
  }
  if (typedF.kind === "expr" || baseF.kind === "expr" || savedF.kind === "expr") return cleanF;
  const outKind =
    typedF.kind !== baseF.kind
      ? typedF.kind
      : savedF.kind !== baseF.kind
        ? savedF.kind
        : baseF.kind;
  const mergedItems = mergedF && mergedF.kind !== "expr" ? mergedF.items : undefined;
  const exprsOf = (items: readonly BaseFilterNode[]): string[] =>
    items.filter((x): x is { kind: "expr"; expr: string } => x.kind === "expr").map((x) => x.expr);
  const typedExprs = exprsOf(typedF.items);
  const nextExprs = mergeCleanScalarList(
    exprsOf(baseF.items),
    typedExprs,
    exprsOf(savedF.items),
    mergedItems ? exprsOf(mergedItems) : undefined,
  );
  const exprsChanged =
    nextExprs !== undefined && (nextExprs.length !== typedExprs.length || nextExprs.some((v, i) => v !== typedExprs[i]));
  const groupsOf = (items: readonly BaseFilterNode[]): BaseFilterNode[] => items.filter((x) => x.kind !== "expr");
  const baseGroups = groupsOf(baseF.items);
  const cleanGroups = cleanF && cleanF.kind !== "expr" ? groupsOf(cleanF.items) : [];
  const typedGroups = groupsOf(typedF.items);
  const savedGroups = groupsOf(savedF.items);
  const mergedGroups = mergedItems ? groupsOf(mergedItems) : [];
  const tGroupAlign = alignFilterGroups(baseGroups, typedGroups);
  const sGroupAlign = alignFilterGroups(baseGroups, savedGroups);
  const cGroupAlign = alignFilterGroups(baseGroups, cleanGroups);
  const mGroupAlign = alignFilterGroups(baseGroups, mergedGroups);
  const typedToBase = new Map<number, number>();
  tGroupAlign.forEach((ti, bi) => {
    if (ti !== null) typedToBase.set(ti, bi);
  });
  const usedSavedGroups = new Set<number>();
  for (const si of sGroupAlign) if (si !== null) usedSavedGroups.add(si);
  const unmatchedSavedCounts = new Map<string, number>();
  for (let si = 0; si < savedGroups.length; si++) {
    if (!usedSavedGroups.has(si)) {
      const sk = JSON.stringify(savedGroups[si]!);
      unmatchedSavedCounts.set(sk, (unmatchedSavedCounts.get(sk) ?? 0) + 1);
    }
  }
  const baseGroupCounts = new Map<string, number>();
  for (const g of baseGroups) {
    const k = JSON.stringify(g);
    baseGroupCounts.set(k, (baseGroupCounts.get(k) ?? 0) + 1);
  }
  for (let bi = 0; bi < baseGroups.length; bi++) {
    const si = sGroupAlign[bi];
    if (si !== null && si !== undefined && JSON.stringify(savedGroups[si]!) === JSON.stringify(baseGroups[bi]!)) {
      const k = JSON.stringify(baseGroups[bi]!);
      const rem = baseGroupCounts.get(k) ?? 0;
      if (rem > 0) baseGroupCounts.set(k, rem - 1);
    }
  }
  let gi = 0;
  let ei = 0;
  let seenExprSlots = 0;
  let changed = exprsChanged || outKind !== typedF.kind;
  const typedAddedCounts = new Map<string, number>();
  const items: BaseFilterNode[] = [];
  for (const item of typedF.items) {
    if (item.kind === "expr") {
      seenExprSlots += 1;
      if (!exprsChanged || !nextExprs) {
        items.push(item);
      } else if (seenExprSlots < typedExprs.length) {
        if (ei < nextExprs.length) items.push({ kind: "expr", expr: nextExprs[ei++]! });
      } else {
        while (ei < nextExprs.length) items.push({ kind: "expr", expr: nextExprs[ei++]! });
      }
    } else {
      const ti = gi++;
      const bi = typedToBase.get(ti);
      if (bi === undefined) {
        const tk = JSON.stringify(item);
        typedAddedCounts.set(tk, (typedAddedCounts.get(tk) ?? 0) + 1);
        items.push(item);
        continue;
      }
      const bg = baseGroups[bi]!;
      const bgJson = JSON.stringify(bg);
      const itemJson = JSON.stringify(item);
      const si = sGroupAlign[bi];
      if (si === null || si === undefined) {
        if (itemJson === bgJson) {
          const moved = unmatchedSavedCounts.get(bgJson) ?? 0;
          if (moved > 0) {
            unmatchedSavedCounts.set(bgJson, moved - 1);
            items.push(item);
          } else {
            changed = true;
          }
        } else {
          items.push(item);
        }
        continue;
      }
      const sg = savedGroups[si]!;
      const sgJson = JSON.stringify(sg);
      if (sgJson === bgJson) {
        items.push(item);
      } else if (itemJson === bgJson) {
        items.push(sg);
        changed = true;
      } else {
        const ci = cGroupAlign[bi];
        const cg = ci !== null && ci !== undefined ? cleanGroups[ci] : undefined;
        const mi = mGroupAlign[bi];
        const mg = mi !== null && mi !== undefined ? mergedGroups[mi] : undefined;
        const nextGroup = mergeCleanFilters(bg, cg ?? item, item, sg, mg) ?? item;
        if (nextGroup !== item) changed = true;
        items.push(nextGroup);
      }
    }
  }
  if (typedExprs.length === 0 && exprsChanged && nextExprs) {
    for (const expr of nextExprs) items.push({ kind: "expr", expr });
  }
  for (let si = 0; si < savedGroups.length; si++) {
    if (usedSavedGroups.has(si)) continue;
    const sg = savedGroups[si]!;
    const sk = JSON.stringify(sg);
    const rem = baseGroupCounts.get(sk) ?? 0;
    if (rem > 0) {
      baseGroupCounts.set(sk, rem - 1);
      continue;
    }
    const dup = typedAddedCounts.get(sk) ?? 0;
    if (dup > 0) {
      typedAddedCounts.set(sk, dup - 1);
      continue;
    }
    items.push(sg);
    changed = true;
  }
  return changed ? { kind: outKind, items } : cleanF;
}

export function seqItemMergedFrom(
  candidate: string,
  baseItems: readonly string[] | undefined,
  aItems: readonly string[] | undefined,
  bItems: readonly string[] | undefined,
  aAlign: ReadonlyArray<number | null>,
  bAlign: ReadonlyArray<number | null>,
): boolean {
  if (!baseItems || !aItems || !bItems || baseItems.length === 0) return false;
  for (let i = 0; i < baseItems.length; i++) {
    const ai = aAlign[i];
    const bi = bAlign[i];
    if (ai === null || ai === undefined || bi === null || bi === undefined) continue;
    const baseItem = baseItems[i]!;
    const aItem = aItems[ai]!;
    const bItem = bItems[bi]!;
    if (aItem === baseItem || bItem === baseItem) continue;
    if (withinCharBound(candidate, [{ next: aItem, prev: baseItem }, { next: bItem, prev: baseItem }])) {
      return true;
    }
  }
  return false;
}

export function filterNodeAt(spec: BaseDocumentSpec, viewKeys: readonly string[], path: string): BaseFilterNode | undefined {
  let node: BaseFilterNode | undefined;
  let rest = "";
  if (path === "filters" || path.startsWith("filters/")) {
    node = spec.filters;
    rest = path.slice(7);
  } else if (path.startsWith("views\0")) {
    const sep = path.indexOf("\0", 6);
    if (sep <= 6 || !path.slice(sep + 1).startsWith("filters")) return undefined;
    const vi = viewKeys.indexOf(path.slice(6, sep));
    if (vi < 0) return undefined;
    node = spec.views[vi]?.filters;
    rest = path.slice(sep + 8);
  } else {
    return undefined;
  }
  if (!rest) return node;
  for (const seg of rest.slice(1).split("/")) {
    if (!node || node.kind === "expr") return undefined;
    node = node.items[Number(seg)];
  }
  return node;
}

export function hasFilterNodeBleed(
  baseNode: BaseFilterNode | undefined,
  aNode: BaseFilterNode,
  bNode: BaseFilterNode,
  mNode: BaseFilterNode,
): boolean {
  if (aNode.kind === "expr" && bNode.kind === "expr" && mNode.kind === "expr") {
    if (!baseNode || baseNode.kind !== "expr") {
      return !withinCharBound(mNode.expr, [{ next: aNode.expr, prev: "" }, { next: bNode.expr, prev: "" }]);
    }
    const aCh = aNode.expr !== baseNode.expr;
    const bCh = bNode.expr !== baseNode.expr;
    if (aCh && bCh) {
      return !withinCharBound(mNode.expr, [{ next: aNode.expr, prev: baseNode.expr }, { next: bNode.expr, prev: baseNode.expr }]);
    }
    return mNode.expr !== (aCh ? aNode.expr : bCh ? bNode.expr : baseNode.expr);
  }
  if (aNode.kind === "expr" || bNode.kind === "expr") {
    return JSON.stringify(mNode) !== JSON.stringify(aNode) && JSON.stringify(mNode) !== JSON.stringify(bNode);
  }
  if (mNode.kind === "expr") return true;
  const effectiveBase: BaseFilterNode = baseNode && baseNode.kind !== "expr" ? baseNode : { kind: mNode.kind, items: [] };
  if (!baseNode || baseNode.kind === "expr") {
    if (mNode.kind !== aNode.kind && mNode.kind !== bNode.kind) return true;
  } else {
    const aKindCh = aNode.kind !== baseNode.kind;
    const bKindCh = bNode.kind !== baseNode.kind;
    if (!aKindCh && !bKindCh) {
      if (mNode.kind !== baseNode.kind) return true;
    } else if (aKindCh && !bKindCh) {
      if (mNode.kind !== aNode.kind) return true;
    } else if (!aKindCh && bKindCh) {
      if (mNode.kind !== bNode.kind) return true;
    } else if (mNode.kind !== aNode.kind && mNode.kind !== bNode.kind) {
      return true;
    }
  }
  const exprsOf = (n: BaseFilterNode): string[] =>
    n.kind === "expr" ? [] : n.items.filter((x): x is { kind: "expr"; expr: string } => x.kind === "expr").map((x) => x.expr);
  const baseE = exprsOf(effectiveBase);
  const aE = exprsOf(aNode);
  const bE = exprsOf(bNode);
  const mE = exprsOf(mNode);
  const baseEJson = JSON.stringify(baseE);
  const aEJson = JSON.stringify(aE);
  const bEJson = JSON.stringify(bE);
  const mEJson = JSON.stringify(mE);
  const aECh = aEJson !== baseEJson;
  const bECh = bEJson !== baseEJson;
  if (aECh && bECh) {
    const aSet = new Set(aE);
    const bSet = new Set(bE);
    const aAlign = alignSequence(baseE, aE);
    const bAlign = alignSequence(baseE, bE);
    for (const item of mE) {
      if (!aSet.has(item) && !bSet.has(item) && !seqItemMergedFrom(item, baseE, aE, bE, aAlign, bAlign)) return true;
    }
  } else if (mEJson !== (aECh ? aEJson : bECh ? bEJson : baseEJson)) {
    return true;
  }
  return filterChildrenBleed(effectiveBase, aNode, bNode, mNode);
}

function filterChildrenBleed(
  baseParent: BaseFilterNode,
  aParent: BaseFilterNode,
  bParent: BaseFilterNode,
  mParent: BaseFilterNode,
): boolean {
  const groupsOf = (n: BaseFilterNode): BaseFilterNode[] => (n.kind === "expr" ? [] : n.items.filter((x) => x.kind !== "expr"));
  const baseG = groupsOf(baseParent);
  const aG = groupsOf(aParent);
  const bG = groupsOf(bParent);
  const mG = groupsOf(mParent);
  const aAlign = alignFilterGroups(baseG, aG);
  const bAlign = alignFilterGroups(baseG, bG);
  const mAlign = alignFilterGroups(baseG, mG);
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const usedM = new Set<number>();
  for (const x of aAlign) if (x !== null) usedA.add(x);
  for (const x of bAlign) if (x !== null) usedB.add(x);
  for (const x of mAlign) if (x !== null) usedM.add(x);
  for (let bi = 0; bi < baseG.length; bi++) {
    const bg = baseG[bi]!;
    const bgJson = JSON.stringify(bg);
    const ai = aAlign[bi];
    const bi2 = bAlign[bi];
    const mi = mAlign[bi];
    const aVal = ai !== null && ai !== undefined ? aG[ai] : undefined;
    const bVal = bi2 !== null && bi2 !== undefined ? bG[bi2] : undefined;
    const mVal = mi !== null && mi !== undefined ? mG[mi] : undefined;
    const aJson = aVal ? JSON.stringify(aVal) : undefined;
    const bJson = bVal ? JSON.stringify(bVal) : undefined;
    const mJson = mVal ? JSON.stringify(mVal) : undefined;
    const aCh = aJson !== bgJson;
    const bCh = bJson !== bgJson;
    if (aCh && bCh) {
      if (aVal && bVal) {
        if (!mVal || hasFilterNodeBleed(bg, aVal, bVal, mVal)) return true;
      } else if (aVal && !bVal) {
        if (mVal && mJson !== aJson) return true;
      } else if (!aVal && bVal) {
        if (mVal && mJson !== bJson) return true;
      } else if (mVal) {
        return true;
      }
    } else {
      const expected = aCh ? aJson : bCh ? bJson : bgJson;
      if (mJson !== expected) return true;
    }
  }
  const addedA = new Map<string, number>();
  for (let ai = 0; ai < aG.length; ai++) {
    if (!usedA.has(ai)) {
      const k = JSON.stringify(aG[ai]!);
      addedA.set(k, (addedA.get(k) ?? 0) + 1);
    }
  }
  const addedB = new Map<string, number>();
  for (let bi2 = 0; bi2 < bG.length; bi2++) {
    if (!usedB.has(bi2)) {
      const k = JSON.stringify(bG[bi2]!);
      addedB.set(k, (addedB.get(k) ?? 0) + 1);
    }
  }
  const unmatchedM = new Map<string, number>();
  for (let mi = 0; mi < mG.length; mi++) {
    if (!usedM.has(mi)) {
      const k = JSON.stringify(mG[mi]!);
      unmatchedM.set(k, (unmatchedM.get(k) ?? 0) + 1);
    }
  }
  for (const k of new Set([...addedA.keys(), ...addedB.keys(), ...unmatchedM.keys()])) {
    const aN = addedA.get(k) ?? 0;
    const bN = addedB.get(k) ?? 0;
    const have = unmatchedM.get(k) ?? 0;
    if (have < Math.max(aN, bN) || have > aN + bN) return true;
  }
  return false;
}

function collectFilterPaths(node: BaseFilterNode | undefined, path: string, out: Map<string, string>, isRoot = false): void {
  if (!node) return;
  if (node.kind === "expr") {
    if (isRoot) out.set(path, JSON.stringify(node));
    return;
  }
  out.set(path, JSON.stringify(node));
  node.items.forEach((item, i) => collectFilterPaths(item, `${path}/${i}`, out));
}

export function collectSpecFilterTrees(spec: BaseDocumentSpec, viewKeys: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  collectFilterPaths(spec.filters, "filters", out, true);
  spec.views.forEach((view, i) => collectFilterPaths(view.filters, `views\0${viewKeys[i]!}\0filters`, out, true));
  return out;
}

export function shiftedFilterChildOf(path: string, concurrentSeqs: ReadonlySet<string>): { parent: string; child: string } | null {
  const clean = path.replace(/#(?:len|kind)$/, "");
  const rootMatch = /^(?:filters|views\0[^\0]+\0filters)/.exec(clean);
  if (!rootMatch) return null;
  let anc = rootMatch[0];
  let rest = clean.slice(anc.length);
  while (rest.startsWith("/")) {
    const nextSlash = rest.indexOf("/", 1);
    const child = nextSlash >= 0 ? `${anc}${rest.slice(0, nextSlash)}` : `${anc}${rest}`;
    if (concurrentSeqs.has(anc) && (path.startsWith(`${child}/`) || path.startsWith(`${child}#`))) {
      return { parent: anc, child };
    }
    if (nextSlash < 0) break;
    anc = child;
    rest = rest.slice(nextSlash);
  }
  return null;
}

function decodeNumberTuples(raw: unknown, width: number): number[] | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length % width !== 0) return null;
    for (let i = 0; i < parsed.length; i++) {
      if (typeof parsed[i] !== "number") return null;
    }
    return parsed as number[];
  } catch {
    return null;
  }
}

export function encodeBlockRangeList(blocks: readonly BlockRange[]): string {
  if (blocks.length === 0) return "[]";
  const flat: number[] = [];
  for (const b of blocks) flat.push(b.start, b.contentEnd ?? b.end, b.end, b.indent, b.keyHash ?? 0);
  return JSON.stringify(flat);
}

export function decodeBlockRangeList(raw: unknown): BlockRange[] | null {
  const nums = decodeNumberTuples(raw, 5);
  if (!nums) return null;
  const out: BlockRange[] = [];
  for (let i = 0; i < nums.length; i += 5) {
    out.push({ start: nums[i]!, contentEnd: nums[i + 1]!, end: nums[i + 2]!, indent: nums[i + 3]!, keyHash: nums[i + 4]! });
  }
  return out;
}

export function encodeSpanClaims(claims: readonly SpanClaim[]): string {
  if (claims.length === 0) return "[]";
  const flat: number[] = [];
  for (const c of claims) {
    flat.push(c.owner, c.start, c.contentEnd, c.end, c.indent, c.rev, c.keyHash ?? 0, c.byClient ?? -1, c.byClock ?? 0);
  }
  return JSON.stringify(flat);
}

export function decodeSpanClaims(raw: unknown): SpanClaim[] | null {
  const nums = decodeNumberTuples(raw, 9);
  if (!nums) return null;
  const out: SpanClaim[] = [];
  for (let i = 0; i < nums.length; i += 9) {
    const byClient = nums[i + 7]!;
    out.push({
      owner: nums[i]!,
      start: nums[i + 1]!,
      contentEnd: nums[i + 2]!,
      end: nums[i + 3]!,
      indent: nums[i + 4]!,
      rev: nums[i + 5]!,
      keyHash: nums[i + 6]!,
      ...(byClient >= 0 ? { byClient, byClock: nums[i + 8]! } : {}),
    });
  }
  return out;
}

export function collectNewlineOffsets(source: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13) out.push(i);
  }
  return out;
}

export function encodeNumberList(nums: readonly number[]): string {
  return nums.length === 0 ? "[]" : JSON.stringify(nums);
}

export function decodeNumberList(raw: unknown): number[] | null {
  return decodeNumberTuples(raw, 1);
}

export function encodeNewlinePairs(pairs: ReadonlyArray<{ owner: number; clock: number }>): string {
  if (pairs.length === 0) return "[]";
  const flat: number[] = [];
  for (const p of pairs) flat.push(p.owner, p.clock);
  return JSON.stringify(flat);
}

export function decodeNewlinePairs(raw: unknown): Array<{ owner: number; clock: number }> | null {
  const nums = decodeNumberTuples(raw, 2);
  if (!nums) return null;
  const out: Array<{ owner: number; clock: number }> = [];
  for (let i = 0; i < nums.length; i += 2) out.push({ owner: nums[i]!, clock: nums[i + 1]! });
  return out;
}

function subtractPlainSpans(existing: ReadonlyArray<{ start: number; end: number }>, cutStart: number, cutEnd: number): Array<{ start: number; end: number }> {
  if (existing.length === 0 || cutEnd <= cutStart) return [...existing];
  const next: Array<{ start: number; end: number }> = [];
  for (const r of existing) {
    if (cutEnd <= r.start || cutStart >= r.end) next.push(r);
    else {
      if (cutStart > r.start) next.push({ start: r.start, end: cutStart });
      if (cutEnd < r.end) next.push({ start: cutEnd, end: r.end });
    }
  }
  return next;
}

function coalescePlainSpans(spans: ReadonlyArray<{ start: number; end: number }>): Array<{ start: number; end: number }> {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Array<{ start: number; end: number }> = [];
  for (const cur of sorted) {
    const prev = out[out.length - 1];
    if (prev && cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else out.push({ start: cur.start, end: cur.end });
  }
  return out;
}

export function foldSpanClaims(
  seedBlocks: readonly BlockRange[] | null,
  writerLogs: ReadonlyArray<{ writer: number; claims: readonly SpanClaim[] }>,
  acceptClear?: (claim: SpanClaim) => boolean,
): Map<number, EffectiveOwnerSpans> {
  const events: Array<{ rev: number; writer: number; claim: SpanClaim }> = [];
  if (seedBlocks) {
    for (const b of seedBlocks) {
      events.push({ rev: 0, writer: -1, claim: { owner: -1, start: b.start, contentEnd: b.contentEnd ?? b.end, end: b.end, indent: b.indent, rev: 0, keyHash: b.keyHash ?? 0 } });
    }
  }
  for (const { writer, claims } of writerLogs) {
    for (const claim of claims) events.push({ rev: claim.rev, writer, claim });
  }
  events.sort((a, b) => a.rev - b.rev || a.writer - b.writer);
  const state = new Map<number, EffectiveOwnerSpans>();
  for (const { claim } of events) {
    let st = state.get(claim.owner);
    if (!st) {
      st = { blocks: [], clears: [] };
      state.set(claim.owner, st);
    }
    if (claim.indent < 0) {
      if (acceptClear && !acceptClear(claim)) continue;
      st.blocks = subtractBlockRanges(st.blocks, [{ start: claim.start, end: claim.end }]);
      st.clears = coalescePlainSpans([...st.clears, { start: claim.start, end: claim.end }]);
    } else {
      st.clears = subtractPlainSpans(st.clears, claim.start, claim.end);
      const cKh = claim.keyHash ?? 0;
      const bRange: BlockRange = { start: claim.start, contentEnd: claim.contentEnd, end: claim.end, indent: claim.indent, keyHash: cKh };
      const keptBlocks: BlockRange[] = [];
      for (const r of st.blocks) {
        if (!rangesOverlap(r.start, r.end, claim.start, claim.end)) {
          keptBlocks.push(r);
          continue;
        }
        const ovStart = Math.max(r.start, claim.start);
        const ovEnd = Math.min(r.end, claim.end);
        const rCe = clampContentEnd(ovStart, ovEnd, r.contentEnd ?? r.end);
        const cCe = clampContentEnd(ovStart, ovEnd, claim.contentEnd);
        const rKh = r.keyHash ?? 0;
        if (claim.indent < r.indent || cCe !== rCe || (cKh !== 0 && cKh !== rKh)) {
          keptBlocks.push(...subtractBlockRanges([r], [{ start: claim.start, end: claim.end }]));
          keptBlocks.push({ start: ovStart, contentEnd: cCe, end: ovEnd, indent: Math.min(r.indent, claim.indent), keyHash: cKh || rKh });
        } else {
          keptBlocks.push(r);
        }
      }
      const covering = keptBlocks.filter((r) => rangesOverlap(r.start, r.end, claim.start, claim.end));
      const added = covering.length > 0 ? subtractBlockRanges([bRange], covering) : [bRange];
      st.blocks = coalesceBlockRanges([...keptBlocks, ...added], false);
    }
  }
  return state;
}

export function mergeWriterSpanClaims(existing: readonly SpanClaim[], added: readonly SpanClaim[]): SpanClaim[] {
  if (added.length === 0) return [...existing];
  const kept: SpanClaim[] = [];
  for (const e of existing) {
    let pieces: SpanClaim[] = [e];
    for (const nc of added) {
      if (nc.owner !== e.owner) continue;
      if (nc.byClient !== undefined && nc.byClient >= 0) continue;
      const supersedes = (nc.indent < 0 && e.indent >= 0) || (e.indent >= 0 && nc.indent >= 0 && nc.indent <= e.indent);
      if (!supersedes) continue;
      const nextPieces: SpanClaim[] = [];
      for (const p of pieces) {
        if (nc.end <= p.start || nc.start >= p.end) nextPieces.push(p);
        else {
          if (nc.start > p.start) nextPieces.push({ ...p, end: nc.start, contentEnd: clampContentEnd(p.start, nc.start, p.contentEnd) });
          if (nc.end < p.end) nextPieces.push({ ...p, start: nc.end, contentEnd: clampContentEnd(nc.end, p.end, p.contentEnd) });
        }
      }
      pieces = nextPieces;
      if (pieces.length === 0) break;
    }
    kept.push(...pieces);
  }
  return [...kept, ...added];
}

const KNOWN_TOP_KEYS = new Set(["filters", "formulas", "properties", "summaries", "views"]);
const KNOWN_VIEW_KEYS = new Set<string>(BASE_VIEW_KEYS);

export const VERBATIM_VIEW_DIRECT_KEYS = new Set([
  "name",
  "image",
  "imageFit",
  "dateProperty",
  "endDateProperty",
  "milestoneProperty",
  "coordinates",
  "markerIcon",
  "markerColor",
]);

export function prevInSorted(sortedNums: readonly number[], before: number): number {
  let lo = 0;
  let hi = sortedNums.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedNums[mid]! < before) {
      ans = sortedNums[mid]!;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export function scalarKeyHash(path: string, bucket: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7): number {
  const base = (hashKey32(path) & ~7) >>> 0;
  return bucket === 0 ? base || 8 : (base | bucket) >>> 0;
}

export function scalarPathHash(segments: readonly (string | null)[]): number {
  const joined = segments.map((s) => s ?? "?").join("\0");
  if (segments.some((s) => s === null)) return scalarKeyHash(joined, 0);
  const parts = segments as readonly string[];
  const len = parts.length;
  if (len === 1) {
    const k = parts[0]!;
    return k !== "*" && k !== "extra" && !KNOWN_TOP_KEYS.has(k) && isSafeKey(k)
      ? scalarKeyHash(k, 5)
      : scalarKeyHash(joined, 0);
  }
  if (len === 2) {
    const [p0, p1] = parts as [string, string];
    if (p0 === "formulas" && isSafeKey(p1)) return scalarKeyHash(joined, 1);
    if (p0 === "summaries" && isSafeKey(p1)) return scalarKeyHash(joined, 2);
    return scalarKeyHash(joined, 0);
  }
  if (len === 3) {
    const [p0, p1, p2] = parts as [string, string, string];
    if (p0 === "properties" && isSafeKey(p1) && (p2 === "displayName" || p2 === "format")) {
      return scalarKeyHash(joined, 3);
    }
    if (p0 === "views" && p1 === "*") {
      if (VERBATIM_VIEW_DIRECT_KEYS.has(p2)) return scalarKeyHash(joined, 4);
      if (p2 === "rowHeight" || (p2 !== "*" && p2 !== "extra" && !KNOWN_VIEW_KEYS.has(p2) && isSafeKey(p2))) {
        return scalarKeyHash(joined, 6);
      }
    }
    return scalarKeyHash(joined, 0);
  }
  if (len === 4) {
    const [p0, p1, p2, p3] = parts as [string, string, string, string];
    if (p0 === "views" && p1 === "*" && p2 === "summaries" && isSafeKey(p3)) {
      return scalarKeyHash(joined, 7);
    }
  }
  return scalarKeyHash(joined, 0);
}

type ScalarGuard = (path: string, textVal: string) => boolean;

function keepsMergedString(
  textVal: string,
  baseVal: string | undefined,
  specVal: string,
  path: string,
  blocked: ScalarGuard,
): boolean {
  if (typeof baseVal !== "string") return false;
  if (blocked(path, textVal)) return false;
  if (specVal !== baseVal && keepsTextString(baseVal, specVal)) return false;
  return keepsTextString(textVal, baseVal) && keepsTextString(textVal, specVal);
}

function mergeStringRecords(
  spec: Record<string, string>,
  base: Record<string, string>,
  text: Record<string, string>,
  prefix: string,
  blocked: ScalarGuard,
): Record<string, string> {
  let changed = false;
  const out: Record<string, string> = { ...spec };
  for (const [k, v] of Object.entries(spec)) {
    const tv = text[k];
    if (typeof tv === "string" && keepsMergedString(tv, base[k], v, `${prefix}\0${k}`, blocked)) {
      out[k] = tv;
      changed = true;
    }
  }
  return changed ? out : spec;
}

function mergeExtraStrings(
  spec: Record<string, unknown> | undefined,
  base: Record<string, unknown> | undefined,
  text: Record<string, unknown> | undefined,
  prefix: string,
  blocked: ScalarGuard,
): Record<string, unknown> | undefined {
  if (!spec || !base || !text) return spec;
  let changed = false;
  const out: Record<string, unknown> = { ...spec };
  for (const [k, v] of Object.entries(spec)) {
    const bv = base[k];
    const tv = text[k];
    if (typeof v === "string" && typeof bv === "string" && typeof tv === "string" && keepsMergedString(tv, bv, v, `${prefix}\0${k}`, blocked)) {
      out[k] = tv;
      changed = true;
    }
  }
  return changed ? out : spec;
}

function mergeFilterStrings(
  spec: BaseDocumentSpec["filters"],
  base: BaseDocumentSpec["filters"],
  text: BaseDocumentSpec["filters"],
  path: string,
  blocked: ScalarGuard,
): BaseDocumentSpec["filters"] {
  if (!spec || !base || !text || spec.kind !== base.kind || spec.kind !== text.kind) return spec;
  if (spec.kind === "expr" && base.kind === "expr" && text.kind === "expr") {
    return keepsMergedString(text.expr, base.expr, spec.expr, path, blocked) ? text : spec;
  }
  if (spec.kind !== "expr" && base.kind !== "expr" && text.kind !== "expr" && spec.items.length === base.items.length && spec.items.length === text.items.length) {
    let changed = false;
    const items = spec.items.map((item, i) => {
      const next = mergeFilterStrings(item, base.items[i], text.items[i], `${path}/${i}`, blocked)!;
      if (next !== item) changed = true;
      return next;
    });
    return changed ? { kind: spec.kind, items } : spec;
  }
  return spec;
}

const VIEW_TEXT_FIELDS = ["name", "image", "dateProperty", "endDateProperty", "milestoneProperty", "coordinates", "markerIcon", "markerColor"] as const;

function sameOrGrown(candidate: string, orig: string): boolean {
  return candidate === orig || candidate.trim() === orig.trim() || keepsTextString(candidate, orig);
}

function sameViewSlot(baseViews: BaseDocumentSpec["views"], otherViews: BaseDocumentSpec["views"], i: number): boolean {
  const bv = baseViews[i]!;
  const ov = otherViews[i]!;
  if (ov.type !== bv.type) return false;
  if (!sameOrGrown(ov.name, bv.name)) {
    for (let k = 0; k < baseViews.length; k++) {
      if (k === i) continue;
      const bk = baseViews[k]!;
      const ok = otherViews[k]!;
      if (ok.type !== bk.type || !sameOrGrown(ok.name, bk.name)) return false;
      if (bk.type === bv.type && sameOrGrown(ov.name, bk.name)) return false;
    }
    return true;
  }
  for (let k = 0; k < baseViews.length; k++) {
    if (k === i) continue;
    const bk = baseViews[k]!;
    const ok = otherViews[k]!;
    if (bk.type !== bv.type) continue;
    const kMoved = ok.type !== bk.type || !sameOrGrown(ok.name, bk.name);
    if (kMoved && (sameOrGrown(ok.name, bv.name) || sameOrGrown(ov.name, bk.name))) return false;
    if (ov.name.trim() !== bv.name.trim() && ok.name.trim() !== bk.name.trim() && (sameOrGrown(ok.name, bv.name) || sameOrGrown(ov.name, bk.name))) {
      return false;
    }
  }
  return true;
}

function keepMergedStrings(spec: BaseDocumentSpec, base: BaseDocumentSpec, text: BaseDocumentSpec, blocked: ScalarGuard): BaseDocumentSpec {
  const formulas = mergeStringRecords(spec.formulas, base.formulas, text.formulas, "formulas", blocked);
  const summaries = mergeStringRecords(spec.summaries, base.summaries, text.summaries, "summaries", blocked);
  const filters = mergeFilterStrings(spec.filters, base.filters, text.filters, "filters", blocked);
  const extra = mergeExtraStrings(spec.extra, base.extra, text.extra, "extra", blocked);
  let propsChanged = false;
  const properties = { ...spec.properties };
  for (const [k, cfg] of Object.entries(spec.properties)) {
    const bc = base.properties[k];
    const tc = text.properties[k];
    if (!bc || !tc) continue;
    const propPrefix = `properties\0${k}`;
    const displayName =
      typeof cfg.displayName === "string" && typeof tc.displayName === "string" && keepsMergedString(tc.displayName, bc.displayName, cfg.displayName, `${propPrefix}\0displayName`, blocked)
        ? tc.displayName
        : cfg.displayName;
    const format =
      typeof cfg.format === "string" && typeof tc.format === "string" && keepsMergedString(tc.format, bc.format, cfg.format, `${propPrefix}\0format`, blocked)
        ? tc.format
        : cfg.format;
    const propExtra = mergeExtraStrings(cfg.extra, bc.extra, tc.extra, propPrefix, blocked);
    if (displayName !== cfg.displayName || format !== cfg.format || propExtra !== cfg.extra) {
      properties[k] = { ...cfg, ...(displayName !== undefined ? { displayName } : {}), ...(format !== undefined ? { format } : {}), ...(propExtra !== undefined ? { extra: propExtra } : {}) };
      propsChanged = true;
    }
  }
  let viewsChanged = false;
  const views =
    spec.views.length === base.views.length && spec.views.length === text.views.length
      ? spec.views.map((view, i) => {
          const bv = base.views[i]!;
          const tv = text.views[i]!;
          if (!sameViewSlot(base.views, spec.views, i) || !sameViewSlot(base.views, text.views, i)) return view;
          const viewPrefix = `views\0${i}`;
          let changed = false;
          const next = { ...view };
          for (const field of VIEW_TEXT_FIELDS) {
            const sv = view[field];
            const val = tv[field];
            if (typeof sv === "string" && typeof val === "string" && keepsMergedString(val, bv[field], sv, `${viewPrefix}\0${field}`, blocked)) {
              next[field] = val;
              changed = true;
            }
          }
          const viewFilters = mergeFilterStrings(view.filters, bv.filters, tv.filters, `${viewPrefix}\0filters`, blocked);
          if (viewFilters !== view.filters) {
            next.filters = viewFilters;
            changed = true;
          }
          const viewExtra = mergeExtraStrings(view.extra, bv.extra, tv.extra, viewPrefix, blocked);
          if (viewExtra !== view.extra) {
            next.extra = viewExtra;
            changed = true;
          }
          if (changed) viewsChanged = true;
          return changed ? next : view;
        })
      : spec.views;
  if (formulas === spec.formulas && summaries === spec.summaries && filters === spec.filters && extra === spec.extra && !propsChanged && !viewsChanged) return spec;
  return { ...spec, ...(filters !== undefined ? { filters } : {}), formulas, properties: propsChanged ? properties : spec.properties, summaries, views, ...(extra !== undefined ? { extra } : {}) };
}

export function keepMergedIfConcurrent(
  merged: string,
  sourceBase: string,
  spec: BaseDocumentSpec,
  concurrent?: ReadonlyMap<string, readonly ScalarMvEntry[]>,
  legacyPaths?: ReadonlySet<string>,
): BaseDocumentSpec {
  if (merged === sourceBase) return spec;
  const hasLegacy = legacyPaths !== undefined && legacyPaths.size > 0;
  if (!hasLegacy && (!concurrent || concurrent.size === 0)) return spec;
  const parsedMerged = parseBaseDocument(merged);
  if (!parsedMerged.ok) return spec;
  const parsedBase = parseBaseDocument(sourceBase);
  if (!parsedBase.ok) return spec;
  return keepMergedStrings(spec, parsedBase.spec, parsedMerged.spec, (path, textVal) => {
    const entries = concurrent?.get(path);
    if (entries) return !withinCharBound(textVal, entries);
    return !legacyPaths?.has(path);
  });
}
