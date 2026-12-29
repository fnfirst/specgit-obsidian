import { isCollection, isMap, isNode, isPair, isScalar, isSeq, Parser, type CST, type Document, type Node, type Pair, type YAMLMap, type YAMLSeq } from "yaml";

const signatureOf = (value: unknown): string => JSON.stringify(isNode(value) ? value.toJSON() : value);

interface Pool {
  says: Map<string, unknown[]>;
  parent: Map<unknown, unknown>;
  free: Set<unknown>;
  whole: Set<unknown>;
}

const childrenOf = (node: unknown): unknown[] => (isSeq(node) ? node.items : isMap(node) ? node.items.map((pair) => pair.value) : []);

function poolOf(roots: readonly unknown[]): Pool {
  const pool: Pool = { says: new Map(), parent: new Map(), free: new Set(), whole: new Set() };
  const collect = (node: unknown, parent: unknown): void => {
    if (!isNode(node)) return;
    const signature = signatureOf(node);
    pool.says.set(signature, [...(pool.says.get(signature) ?? []), node]);
    pool.parent.set(node, parent);
    pool.free.add(node);
    pool.whole.add(node);
    childrenOf(node).forEach((child) => collect(child, node));
  };
  roots.forEach((root) => collect(root, undefined));
  return pool;
}

function takeWhole(pool: Pool, data: unknown, only?: unknown): unknown {
  const node = pool.says.get(signatureOf(data))?.find((one) => pool.free.has(one) && pool.whole.has(one) && (only === undefined || one === only));
  if (node === undefined) return undefined;
  const claim = (one: unknown): void => {
    pool.free.delete(one);
    childrenOf(one).forEach(claim);
  };
  claim(node);
  for (let up = pool.parent.get(node); up !== undefined; up = pool.parent.get(up)) pool.whole.delete(up);
  return node;
}

function sameItems(items: unknown[], before: unknown[]): number[] {
  const [now, was] = [items.map(signatureOf), before.map(signatureOf)];
  const at = items.map(() => -1);
  const used = new Set<number>();
  const pair = (find: (index: number) => number): void => {
    now.forEach((signature, index) => {
      const found = at[index]! < 0 ? find(index) : -1;
      if (found < 0 || used.has(found) || was[found] !== signature) return;
      at[index] = found;
      used.add(found);
    });
  };
  pair((index) => index);
  pair((index) => index + was.length - now.length);
  pair((index) => was.findIndex((signature, one) => !used.has(one) && signature === now[index]));
  return at;
}

function replaced(at: readonly number[], before: unknown[]): unknown[] {
  const used = new Set(at);
  return at.map((found, i) => {
    if (found >= 0) return undefined;
    let low = i - 1;
    while (low >= 0 && at[low]! < 0) low -= 1;
    let high = i + 1;
    while (high < at.length && at[high]! < 0) high += 1;
    const free = before.slice(low >= 0 ? at[low]! + 1 : 0, high < at.length ? at[high]! : before.length).filter((node) => !used.has(before.indexOf(node)));
    return free.length === high - low - 1 ? free[i - low - 1] : undefined;
  });
}

function rebuild(doc: Document, data: unknown, pool: Pool, previous?: unknown): unknown {
  const kept = takeWhole(pool, data);
  if (kept !== undefined) return kept;
  const made = make(doc, data, pool, previous);
  if (made !== previous && isNode(previous) && isNode(made) && pool.free.delete(previous)) {
    Object.assign(made, { comment: previous.comment, commentBefore: previous.commentBefore });
  }
  return made;
}

function make(doc: Document, data: unknown, pool: Pool, previous: unknown): unknown {
  if (typeof data !== "object" || data === null) {
    if (!isScalar(previous) || typeof previous.value !== typeof data || !pool.free.delete(previous)) return doc.createNode(data);
    previous.value = data;
    return previous;
  }
  const [kind, items] = Object.entries(data as Record<string, unknown[]>)[0]!;
  const same = isMap(previous) && previous.items.length === 1 && isSeq(previous.get(kind, true)) && pool.free.delete(previous);
  const map: YAMLMap = same ? previous : doc.createNode({ [kind]: [] });
  const list = map.get(kind, true);
  if (isSeq(list)) list.items = rebuildList(doc, items, pool, same ? list.items : []);
  return map;
}

function rebuildList(doc: Document, items: unknown[], pool: Pool, before: unknown[]): unknown[] {
  const at = sameItems(items, before);
  const old = replaced(at, before);
  const next = items.map((item, index) => (at[index]! >= 0 ? takeWhole(pool, item, before[at[index]!]) : undefined));
  const isGroup = (item: unknown): boolean => typeof item === "object" && item !== null;
  for (const groups of [true, false]) {
    items.forEach((item, index) => {
      if (next[index] === undefined && isGroup(item) === groups) next[index] = rebuild(doc, item, pool, old[index]);
    });
  }
  return next;
}

function changedEntry(doc: Document, was: YAMLMap, value: Record<string, unknown>): YAMLMap {
  handCommentsDown(was.items);
  for (const pair of [...was.items]) if (!(String(isScalar(pair.key) ? pair.key.value : pair.key) in value)) removeSetting(was, isNode(pair.key) ? pair.key : String(pair.key), doc);
  for (const [key, next] of Object.entries(value)) {
    const held = was.get(key, true);
    if (isScalar(held)) held.value = next;
    else was.set(key, doc.createNode(next));
  }
  return was;
}

const propertyOf = (value: unknown): unknown =>
  isMap(value) ? value.get("property") : value !== null && typeof value === "object" ? (value as { property?: unknown }).property : undefined;

export function matchSeqItems<T>(
  values: readonly T[],
  before: readonly unknown[],
  onMiss: (value: T, matched?: YAMLMap) => unknown,
): unknown[] {
  const at = sameItems([...values], [...before]);
  const left = before.filter((_, index) => !at.includes(index));
  return values.map((value, index) => {
    const exact = at[index];
    if (exact !== undefined && exact >= 0) return before[exact];
    const property = propertyOf(value);
    const was = property === undefined ? -1 : left.findIndex((one) => isMap(one) && one.get("property") === property);
    return onMiss(value, was < 0 ? undefined : (left.splice(was, 1)[0] as YAMLMap));
  });
}

function rebuildEntries(doc: Document, values: readonly unknown[], before: unknown[]): unknown[] {
  return matchSeqItems(values, before, (value, was) =>
    was ? changedEntry(doc, was, value as Record<string, unknown>) : doc.createNode(value),
  );
}

export function setViewFilters(doc: Document, map: YAMLMap, data: unknown): boolean {
  const existing = map.get("filters", true);
  if (existing !== undefined && signatureOf(existing) === signatureOf(data)) return false;
  const ownNotes = isNode(existing) ? [existing.commentBefore, existing.comment].flatMap((text) => text?.split("\n").filter((line) => line.trim() !== "") ?? []) : [];
  const filters = rebuild(doc, data, poolOf([existing]), existing);
  handDownInside(filters);
  map.set("filters", filters);
  if (ownNotes.length > 0 && filters !== existing) {
    const kept: string[] = [];
    collectCommentLines(filters, kept);
    const missing = ownNotes.filter((line) => {
      const at = kept.indexOf(line);
      if (at >= 0) {
        kept.splice(at, 1);
        return false;
      }
      return true;
    });
    if (missing.length > 0) {
      const pair = map.items.find((one) => mapKeyName(one.key) === "filters");
      if (pair) {
        if (!isNode(pair.key)) pair.key = doc.createNode(pair.key);
        if (isNode(pair.key)) pair.key.commentBefore = [pair.key.commentBefore, ...missing].filter(Boolean).join("\n");
      }
    }
  }
  return true;
}

export const inlineEmptyFlow = (seq: unknown): boolean =>
  isSeq(seq) && seq.items.length === 0 && Boolean(seq.flow) && !seq.commentBefore && splitComment(seq).beside !== null;

export function setViewList(doc: Document, map: YAMLMap, key: string, values: readonly unknown[]): boolean | null {
  const held = map.get(key, true);
  if (!isSeq(held) || (held.items.length === 0 && !inlineEmptyFlow(held)) || values.length === 0) return null;
  if (signatureOf(held) === JSON.stringify(values)) return false;
  handDownFrom(map, held);
  const before = [...held.items];
  const next = rebuildEntries(doc, values, before);
  if (!held.flow) {
    const kept = new Set(next);
    const pending: string[] = [];
    for (const item of before) {
      if (kept.has(item)) {
        if (pending.length > 0 && isNode(item)) putAbove(item, pending.splice(0));
      } else pending.push(...takeCommentsBelow(item));
    }
    if (pending.length > 0) held.comment = [held.comment, ...pending].filter(Boolean).join("\n");
  }
  held.items = next;
  handDownInside(held);
  return true;
}

export interface FallbackTokens {
  tokens: CST.SourceToken[];
  indicator: "map-value-ind" | "seq-item-ind";
  beforeTarget?: Node;
}

export const tokenComments = (list: CST.SourceToken[]): string[] =>
  list.filter((token) => token.type === "comment").map((token) => token.source.slice(1) || " ");

export const nonEmptyLines = (lines: readonly string[]): string => lines.filter((line) => line !== "").join("\n");

export function splitComment(
  value: unknown,
  fallback?: FallbackTokens,
): { before: string[]; beside: string | null; below: string[] } {
  const whole = isNode(value) ? (value.comment ?? null) : null;
  const ownEnd = isNode(value) ? (value.srcToken as { end?: CST.SourceToken[] } | undefined)?.end : undefined;
  const tokens = ownEnd ?? fallback?.tokens;
  if (whole === null || !tokens) return { before: [], beside: whole, below: [] };
  const ind = ownEnd || !fallback ? -1 : tokens.findIndex((token) => token.type === fallback.indicator);
  const newline = tokens.findIndex((token, index) => index > ind && token.type === "newline");
  if (nonEmptyLines(tokenComments(tokens)) !== nonEmptyLines(whole.split("\n"))) return { before: [], beside: whole, below: [] };
  const splitAt = newline >= 0 ? newline : tokens.length;
  const before = ind >= 0 ? tokenComments(tokens.slice(0, ind)) : [];
  const besideLines = tokenComments(tokens.slice(ind + 1, splitAt));
  return {
    before,
    beside: besideLines.length > 0 ? besideLines.join("\n") : null,
    below: tokenComments(tokens.slice(splitAt)),
  };
}

export function pairSepTokens(pair: Pair | undefined): FallbackTokens | undefined {
  const sep = (pair?.srcToken as { sep?: CST.SourceToken[] } | undefined)?.sep;
  if (!sep) return undefined;
  return { tokens: sep, indicator: "map-value-ind", beforeTarget: isNode(pair?.key) ? pair.key : undefined };
}

export function seqItemTokens(seq: YAMLSeq, index: number): FallbackTokens | undefined {
  const items = (seq.srcToken as { items?: Array<{ start?: CST.SourceToken[] }> } | undefined)?.items;
  const start = items?.[index]?.start;
  return start ? { tokens: start, indicator: "seq-item-ind" } : undefined;
}

function lastChildWithTokens(collection: YAMLMap | YAMLSeq): { child: unknown; fallback?: FallbackTokens } {
  const last: unknown = collection.items.at(-1);
  if (isMap(collection)) {
    const pair = last as Pair | undefined;
    return { child: pair?.value, fallback: pairSepTokens(pair) };
  }
  return { child: last, fallback: seqItemTokens(collection, collection.items.length - 1) };
}

export function takeCommentsBelow(value: unknown, fallback?: FallbackTokens): string[] {
  if (isPair(value)) return takeCommentsBelow(value.value, pairSepTokens(value));
  if (!isNode(value)) return [];
  if (isCollection(value) && !value.flow) {
    const { child, fallback: childFallback } = lastChildWithTokens(value);
    const below = takeCommentsBelow(child, childFallback);
    if (value.comment) below.push(value.comment);
    value.comment = null;
    return below;
  }
  const { before, beside, below } = splitComment(value, fallback);
  if (below.length > 0) {
    if (before.length > 0) {
      const target = fallback?.beforeTarget ?? value;
      target.commentBefore = joinComment(target.commentBefore, before.join("\n"));
    }
    value.comment = beside;
    value.srcToken = undefined;
  }
  return below;
}

function leafOf(value: unknown): unknown {
  let last = value;
  while (isCollection(last) && !last.flow && last.items.length > 0) {
    const next = isMap(last) ? last.items.at(-1)?.value : last.items.at(-1);
    if (!isNode(next)) break;
    last = next;
  }
  return last;
}

function handDown(value: unknown, next: unknown, fallback?: FallbackTokens): void {
  if (!isNode(next)) return stayOnLine(value);
  putAbove(next, takeCommentsBelow(value, fallback));
}

function putAbove(next: Node, comments: readonly string[]): void {
  if (comments.length > 0) next.commentBefore = [...comments, ...(next.commentBefore ? [next.commentBefore] : [])].join("\n");
}

function stayOnLine(value: unknown): void {
  const last = leafOf(value);
  const { beside, below } = splitComment(last);
  if (!isNode(last) || below.length === 0) return;
  last.comment = [...(beside === null ? [] : [beside]), ...below].join(" #");
  last.srcToken = undefined;
}

function endOnLastLine(value: unknown, comments: readonly string[]): void {
  const last = leafOf(value);
  if (!isNode(last)) return;
  const lines = comments.flatMap((one) => one.split("\n")).filter((line) => line !== "");
  if (lines.length === 0) return;
  const existing = last.comment ? last.comment.split("\n").filter((line) => line !== "") : [];
  last.comment = [...existing, ...lines].join(" #");
  last.srcToken = undefined;
}

function handDownInside(value: unknown): void {
  if (isMap(value)) value.items.forEach((pair) => handDownInside(pair.value));
  if (!isSeq(value) || value.flow) return;
  value.items.forEach(handDownInside);
  value.items.forEach((item, index) => handDown(item, value.items[index + 1]));
}

const handedDown = new WeakMap<object, { from: Pair; comments: string[] }>();
const handedDownSeq = new WeakMap<object, { from: Node; comments: string[] }>();

function handDownMapKeys(map: YAMLMap, record: boolean): void {
  if (map.flow) return;
  map.items.slice(0, -1).forEach((from, index) => {
    const next = map.items[index + 1]!.key;
    if (!isNode(next)) return;
    const comments = takeCommentsBelow(from.value, pairSepTokens(from));
    putAbove(next, comments);
    if (record && comments.length > 0) handedDown.set(next, { from, comments });
  });
}

export function handDownViews(views: unknown): void {
  if (!isSeq(views) || views.flow) return;
  views.items.forEach((view) => {
    if (isMap(view)) handDownMapKeys(view, false);
  });
  views.items.slice(0, -1).forEach((item, index) => {
    const next = views.items[index + 1];
    if (!isNode(next)) return stayOnLine(item);
    const comments = takeCommentsBelow(item, seqItemTokens(views, index));
    putAbove(next, comments);
    if (isNode(item) && comments.length > 0) handedDownSeq.set(next, { from: item, comments });
  });
}

function leafValueEnd(value: unknown): number | undefined {
  let cur = value;
  while (isCollection(cur) && !cur.flow && cur.items.length > 0) {
    const last: unknown = cur.items.at(-1);
    if (isMap(cur)) {
      const pair = last as Pair | undefined;
      if (isNode(pair?.value)) {
        cur = pair.value;
        continue;
      }
      return isNode(pair?.key) ? pair.key.range?.[1] : undefined;
    }
    if (!isNode(last)) break;
    cur = last;
  }
  return isNode(cur) ? cur.range?.[1] : undefined;
}

export function viewsTailEnd(
  text: string,
  lastStart: number,
  sectionEnd: number,
  dashIndent: string | null,
  lastItem?: unknown,
): number {
  if (dashIndent === null || lastStart >= sectionEnd) return sectionEnd;
  const dash = dashIndent.length;
  const lastValueEnd = leafValueEnd(lastItem);
  let scanFrom = lastStart;
  if (lastValueEnd !== undefined && lastValueEnd > lastStart && lastValueEnd <= sectionEnd) {
    if (text[lastValueEnd - 1] === "\n") {
      scanFrom = lastValueEnd;
    } else {
      const nl = text.indexOf("\n", lastValueEnd);
      if (nl < 0 || nl + 1 >= sectionEnd) return sectionEnd;
      scanFrom = nl + 1;
    }
  } else {
    const lines = text.slice(lastStart, sectionEnd).split("\n");
    let lastYaml = lines.length - 1;
    while (lastYaml >= 0 && (lines[lastYaml]!.trim() === "" || lines[lastYaml]!.trimStart().startsWith("#"))) lastYaml -= 1;
    if (lastYaml < 0) return sectionEnd;
    for (let i = 0; i <= lastYaml; i++) scanFrom += lines[i]!.length + 1;
  }
  const tailLines = text.slice(scanFrom, sectionEnd).split("\n");
  let offset = scanFrom;
  let blankStart = -1;
  for (let i = 0; i < tailLines.length; i++) {
    const line = tailLines[i]!;
    const trimmed = line.trimStart();
    if (trimmed === "") {
      if (blankStart < 0) blankStart = offset;
    } else if (trimmed.startsWith("#") && line.length - trimmed.length <= dash) {
      return blankStart >= 0 ? blankStart : offset;
    } else {
      blankStart = -1;
    }
    offset += line.length + 1;
  }
  return sectionEnd;
}

function joinComment(a: string | null | undefined, b: string | null | undefined): string | null {
  if (a != null && a !== "" && b != null && b !== "") return `${a}\n${b}`;
  if (a != null && a !== "") return a;
  if (b != null && b !== "") return b;
  return null;
}

function trimMatchingSuffixLines(
  lines: readonly string[],
  want: string[],
): { kept: string[]; removed: string[] } {
  let cut = lines.length;
  const removed: string[] = [];
  while (cut > 0 && want.length > 0) {
    const line = lines[cut - 1]!;
    if (line === "") {
      cut -= 1;
      continue;
    }
    if (line.trim() !== want.at(-1)) break;
    want.pop();
    removed.unshift(line);
    cut -= 1;
  }
  if (removed.length === 0) return { kept: [...lines], removed: [] };
  const kept = lines.slice(0, cut);
  while (kept.length > 0 && kept.at(-1) === "") kept.pop();
  return { kept, removed };
}

function dropTrailingMatching(comment: string | null | undefined, want: string[]): void {
  if (!comment || want.length === 0) return;
  trimMatchingSuffixLines(comment.split("\n"), want);
}

function stripSuffixComments(node: unknown, want: string[], fallback?: FallbackTokens): string[] {
  if (want.length === 0 || !isNode(node)) return [];
  const removed: string[] = [];
  if (isCollection(node) && !node.flow) {
    if (node.comment) {
      const { kept, removed: matched } = trimMatchingSuffixLines(node.comment.split("\n"), want);
      if (matched.length > 0) {
        removed.unshift(...matched);
        node.comment = kept.length > 0 ? kept.join("\n") : null;
        node.srcToken = undefined;
      }
    }
    if (want.length > 0 && node.items.length > 0) {
      const { child, fallback: childFallback } = lastChildWithTokens(node);
      removed.unshift(...stripSuffixComments(child, want, childFallback));
    }
    return removed;
  }
  const { before, beside, below } = splitComment(node, fallback);
  if (below.length === 0) return [];
  const { kept, removed: matched } = trimMatchingSuffixLines(below, want);
  if (matched.length > 0) {
    removed.unshift(...matched);
    if (before.length > 0) {
      const target = fallback?.beforeTarget ?? node;
      target.commentBefore = joinComment(target.commentBefore, before.join("\n"));
    }
    node.comment = joinComment(beside, kept.length > 0 ? kept.join("\n") : null);
    node.srcToken = undefined;
  }
  return removed;
}

export function liftViewsTailComments(views: unknown, suffix: string, doc?: Document): void {
  if (!isSeq(views) || views.flow || views.items.length === 0 || !suffix) return;
  const want = suffix
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("#"))
    .map((line) => line.slice(1).trim());
  if (want.length === 0) return;
  dropTrailingMatching(doc?.comment, want);
  dropTrailingMatching(views.comment, want);
  if (want.length === 0) return;
  const lifted = stripSuffixComments(views.items.at(-1), want);
  if (lifted.length > 0) views.comment = joinComment(lifted.join("\n"), views.comment);
}

export function handDownWithin(value: unknown): void {
  if (!isCollection(value) || value.flow) return;
  if (isSeq(value)) {
    value.items.forEach(handDownWithin);
    value.items.slice(0, -1).forEach((item, index) => handDown(item, value.items[index + 1]));
  } else if (isMap(value)) {
    value.items.forEach((pair) => handDownWithin(pair.value));
    handDownMapKeys(value, true);
  }
}

export function mapKeyName(key: unknown): string | null {
  const value: unknown = isScalar(key) ? key.value : key;
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : null;
}

export function collectCommentLines(node: unknown, out: string[]): void {
  const push = (text: string | null | undefined) => {
    if (typeof text !== "string" || text.length === 0) return;
    for (const line of text.split("\n")) {
      if (line !== "") out.push(line);
    }
  };
  if (isPair(node)) {
    collectCommentLines(node.key, out);
    collectCommentLines(node.value, out);
    return;
  }
  if (!isNode(node)) return;
  push(node.commentBefore);
  if (isMap(node)) {
    for (const pair of node.items) collectCommentLines(pair, out);
  } else if (isSeq(node)) {
    for (const item of node.items) collectCommentLines(item, out);
  }
  push(node.comment);
}

function stripPrefixLines(text: string | null | undefined, prefix: readonly string[]): { matched: boolean; rest: string | null } {
  if (!text) return { matched: false, rest: null };
  const drop = prefix.flatMap((line) => line.split("\n"));
  const lines = text.split("\n");
  if (drop.length === 0 || drop.length > lines.length || drop.some((line, i) => lines[i] !== line)) {
    return { matched: false, rest: text };
  }
  return { matched: true, rest: lines.slice(drop.length).join("\n") || null };
}

type MapRemovalHook = (removed: Pair, next: Pair | null, toDocBefore: boolean, notes: readonly string[]) => void;
const mapRemovalHooks = new WeakMap<YAMLMap, MapRemovalHook>();

export function onMapRemove(map: YAMLMap, hook: MapRemovalHook): void {
  mapRemovalHooks.set(map, hook);
}

export function removeSetting(map: YAMLMap, name: string | Node, doc?: Document): boolean {
  const want = typeof name === "string" ? name : null;
  const at = map.items.findIndex((pair) => (want !== null ? mapKeyName(pair.key) === want : pair.key === name));
  if (at < 0) return false;
  const [removed] = map.items.splice(at, 1);
  if (!removed) return false;
  const keyNode = isNode(removed.key) ? removed.key : null;
  const handed = keyNode ? handedDown.get(keyNode) : undefined;
  if (handed && keyNode && map.items.includes(handed.from)) {
    const stripped = stripPrefixLines(keyNode.commentBefore, handed.comments);
    if (stripped.matched) {
      keyNode.commentBefore = stripped.rest;
      endOnLastLine(handed.from.value, handed.comments);
    }
  }
  const notes: string[] = [];
  collectCommentLines(removed, notes);
  if (notes.length === 0) return true;
  const joined = notes.join("\n");
  const next = map.items[at];
  if (next) {
    if (!isNode(next.key) && doc) next.key = doc.createNode(next.key);
    if (isNode(next.key)) next.key.commentBefore = [joined, next.key.commentBefore].filter(Boolean).join("\n");
    else if (doc) doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
    else map.comment = [map.comment, joined].filter(Boolean).join("\n");
    mapRemovalHooks.get(map)?.(removed, isNode(next.key) ? next : null, !isNode(next.key) && Boolean(doc), notes);
  } else if (map.items.length === 0 && doc && doc.contents === map) {
    doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
    mapRemovalHooks.get(map)?.(removed, null, true, notes);
  } else {
    map.comment = [map.comment, joined].filter(Boolean).join("\n");
    mapRemovalHooks.get(map)?.(removed, null, false, notes);
  }
  return true;
}

export function removeAt(doc: Document, path: readonly (string | number)[]): boolean {
  if (path.length === 0) return false;
  const parent = path.length === 1 ? doc.contents : doc.getIn(path.slice(0, -1), true);
  const last = path.at(-1)!;
  if (isMap(parent) && typeof last === "string") return removeSetting(parent, last, doc);
  return doc.deleteIn(path);
}

export function emptyDocComments(doc: Document, root: YAMLMap): string {
  const lines: string[] = [];
  for (const text of [doc.commentBefore, root.commentBefore, root.comment, doc.comment]) {
    if (typeof text !== "string" || text.length === 0) continue;
    for (const line of text.split("\n")) {
      if (line !== "") lines.push(line === " " ? "#\n" : `#${line}\n`);
    }
  }
  return lines.join("");
}

function leadingNoteTexts(text: string, includeAfterDash = false): string[] {
  const out: string[] = [];
  let sawDash = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) {
      out.push(trimmed.slice(1).trim());
      continue;
    }
    if (includeAfterDash && !sawDash && /^-(?:$|[ \t])/.test(trimmed)) {
      const rest = trimmed.slice(1);
      const inline = /(?:^|[ \t])(#.*)$/.exec(rest);
      const before = (inline ? rest.slice(0, inline.index) : rest).trim();
      if (before === "" || /^(?:(?:&|!)\S+[ \t]*)+$/.test(before)) {
        sawDash = true;
        if (inline) out.push(inline[1]!.slice(1).trim());
        continue;
      }
    }
    break;
  }
  return out;
}

function splitTrailingNotes(
  comments: readonly string[],
  nextText: string,
  alreadyOnNext: string | null | undefined,
): { own: string[]; moved: string[] } {
  const want = leadingNoteTexts(nextText);
  const existing = (alreadyOnNext ?? "").split("\n").filter((line) => line !== "").map((line) => line.trim());
  if (want.length === 0 || existing.length > want.length || existing.some((line, i) => want[want.length - existing.length + i] !== line)) {
    return { own: [...comments], moved: [] };
  }
  const need = want.slice(0, want.length - existing.length);
  if (need.length === 0) return { own: [...comments], moved: [] };
  const rawLines = comments.flatMap((c) => c.split("\n"));
  let at = rawLines.length - 1;
  let k = need.length - 1;
  while (at >= 0 && k >= 0) {
    if (rawLines[at] === "") {
      at -= 1;
      continue;
    }
    if (rawLines[at]!.trim() !== need[k]) return { own: [...comments], moved: [] };
    at -= 1;
    k -= 1;
  }
  if (k >= 0) return { own: [...comments], moved: [] };
  const movedStart = at + 1;
  let ownEnd = movedStart;
  while (ownEnd > 0 && rawLines[ownEnd - 1] === "") ownEnd -= 1;
  return {
    own: ownEnd > 0 ? [rawLines.slice(0, ownEnd).join("\n")] : [],
    moved: [rawLines.slice(movedStart).join("\n")],
  };
}

export interface Neighbours<T> {
  value: (item: T) => unknown;
  above: (item: T) => unknown;
  bytes: (item: T) => string;
  take?: (item: T) => string[];
}

type CommentsBelow<T> = Map<T, { next: T | undefined; comments: string[] }>;

export interface TrailingNotes {
  sections: CommentsBelow<Pair> | null;
  views: CommentsBelow<unknown> | null;
  rescued: ReadonlyMap<unknown, string[]> | null;
  carried?: ReadonlyMap<unknown, readonly string[]>;
}

export function rescueRemovedSeqItemComments(
  seq: YAMLSeq,
  before: readonly unknown[],
  doc?: Document,
  rescued?: Map<unknown, string[]>,
  keepNote?: (line: string) => boolean,
): void {
  const kept = new Set(seq.items);
  const pending: string[] = [];
  const push = (lines: readonly string[]): void => {
    for (const line of lines) if (line !== "" && (!keepNote || keepNote(line))) pending.push(line);
  };
  for (let i = 0; i < before.length; i++) {
    const item = before[i];
    if (kept.has(item)) {
      if (pending.length > 0 && isNode(item)) {
        const notes = pending.splice(0);
        putAbove(item, notes);
        if (rescued) rescued.set(item, [...(rescued.get(item) ?? []), ...notes]);
      }
      continue;
    }
    if (i === 0 && rescued && seq.commentBefore) {
      push(seq.commentBefore.split("\n"));
      seq.commentBefore = null;
    }
    if (isNode(item)) {
      const handed = handedDownSeq.get(item);
      if (handed && kept.has(handed.from)) {
        const stripped = stripPrefixLines(item.commentBefore, handed.comments);
        if (stripped.matched) {
          item.commentBefore = stripped.rest;
          if ((isMap(handed.from) || isSeq(handed.from)) && !handed.from.flow && handed.from.items.length > 0) {
            handed.from.comment = [handed.from.comment, ...handed.comments].filter(Boolean).join("\n");
          } else {
            endOnLastLine(handed.from, handed.comments);
          }
        }
      }
      const notes: string[] = [];
      collectCommentLines(item, notes);
      push(notes);
    }
  }
  if (pending.length === 0) return;
  const joined = pending.join("\n");
  if (seq.items.length === 0 && doc && isMap(doc.contents) && !doc.contents.items.some((pair) => pair.value === seq)) {
    doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
  } else {
    seq.comment = [joined, seq.comment].filter(Boolean).join("\n");
  }
}

const CST_WALK_KEYS = ["start", "key", "sep", "value", "items", "end", "props"] as const;

export interface YamlCommentToken {
  offset: number;
  end: number;
  indent: number;
  text: string;
  raw: string;
}

export function yamlComments(text: string): YamlCommentToken[] {
  if (!text.includes("#")) return [];
  const out: YamlCommentToken[] = [];
  const walk = (token: unknown): void => {
    if (!token || typeof token !== "object") return;
    if (Array.isArray(token)) { for (const item of token) walk(item); return; }
    const node = token as Record<string, unknown>;
    if (node.type === "comment" && typeof node.offset === "number" && typeof node.source === "string") {
      out.push({
        offset: node.offset,
        end: node.offset + node.source.length,
        indent: typeof node.indent === "number" ? node.indent : 0,
        text: node.source.trimEnd(),
        raw: node.source.slice(1) || " ",
      });
      return;
    }
    for (const key of CST_WALK_KEYS) if (key in node) walk(node[key]);
  };
  for (const token of new Parser().parse(text)) walk(token);
  return out.sort((a, b) => a.offset - b.offset);
}

function cstTrailingComments(text: string): { texts: string[]; raw: string } {
  const found = yamlComments(text);
  if (found.length === 0) return { texts: [], raw: "" };
  const popped: Array<{ token: YamlCommentToken; ls: number }> = [];
  let end = text.length;
  for (let i = found.length - 1; i >= 0; i -= 1) {
    const c = found[i]!;
    if (text.slice(c.end, end).trim() !== "") break;
    const ls = text.lastIndexOf("\n", c.offset - 1) + 1;
    if (text.slice(ls, c.offset).trim() !== "") break;
    popped.push({ token: c, ls });
    end = ls;
  }
  if (popped.length === 0) return { texts: [], raw: "" };
  popped.reverse();
  let lead = popped[0]!.ls;
  while (lead > 0) {
    const above = lead <= 1 ? 0 : text.lastIndexOf("\n", lead - 2) + 1;
    if (text.slice(above, lead - 1).trim() !== "") break;
    lead = above;
  }
  const lastNl = text.indexOf("\n", popped.at(-1)!.token.end);
  const raw = `${text.slice(lead, lastNl < 0 ? text.length : lastNl)}\n`;
  return { texts: popped.map((c) => c.token.raw.trim()), raw };
}

function splitLeadingNotes(
  alreadyOnNext: string | null | undefined,
  nextText: string,
  prevText: string,
  alreadyTaken: readonly string[] = [],
): { movedBack: string[]; keepOnNext: string | null } | null {
  if (!alreadyOnNext) return null;
  const rawLines = alreadyOnNext.split("\n");
  const existing = rawLines.filter((line) => line !== "").map((line) => line.trim());
  const want = leadingNoteTexts(nextText, true);
  if (existing.length <= want.length || want.some((line, i) => existing[existing.length - want.length + i] !== line)) {
    return null;
  }
  const excess = existing.slice(0, existing.length - want.length);
  let prevTail = cstTrailingComments(prevText).texts;
  const taken = alreadyTaken.flatMap((c) => c.split("\n")).filter((line) => line !== "").map((line) => line.trim());
  if (taken.length > 0 && prevTail.length >= taken.length && taken.every((line, i) => prevTail[i] === line)) {
    prevTail = prevTail.slice(taken.length);
  }
  if (prevTail.length < excess.length || excess.some((line, i) => prevTail[prevTail.length - excess.length + i] !== line)) {
    return null;
  }
  let at = rawLines.length - 1;
  let k = want.length - 1;
  while (at >= 0 && k >= 0) {
    if (rawLines[at] !== "") k -= 1;
    at -= 1;
  }
  const keepStart = at + 1;
  let backEnd = keepStart;
  while (backEnd > 0 && rawLines[backEnd - 1] === "") backEnd -= 1;
  const keep = rawLines.slice(keepStart).join("\n");
  return {
    movedBack: backEnd > 0 ? [rawLines.slice(0, backEnd).join("\n")] : [],
    keepOnNext: want.length > 0 && keep !== "" ? keep : null,
  };
}

export function takeBelow<T>(
  items: readonly T[],
  { value, above, bytes, take }: Neighbours<T>,
  tail?: { after?: { node: unknown; bytes: string }; suffix?: string; holder?: unknown },
): CommentsBelow<T> {
  const taken = new Map<T, { next: T | undefined; comments: string[] }>();
  if (!tail && items.length > 0) stayOnLine(value(items.at(-1)!));
  const limit = tail ? items.length : Math.max(0, items.length - 1);
  for (let at = 0; at < limit; at++) {
    const [item, next] = [items[at]!, items[at + 1]];
    let comments = take ? take(item) : takeCommentsBelow(value(item));
    const nextNode = next !== undefined ? above(next) : tail?.after?.node;
    if (next !== undefined && isNode(nextNode)) {
      const back = splitLeadingNotes(nextNode.commentBefore, bytes(next), bytes(item), comments);
      if (back) {
        nextNode.commentBefore = back.keepOnNext;
        comments = [...comments, ...back.movedBack];
      }
    }
    if (next === undefined && tail && isNode(tail.holder) && tail.holder.comment) {
      const back = splitLeadingNotes(tail.holder.comment, tail.suffix ?? "", bytes(item), comments);
      if (back) {
        tail.holder.comment = back.keepOnNext;
        comments = [...comments, ...back.movedBack];
      }
    }
    if (comments.length > 0) {
      if (isNode(nextNode)) {
        const nextBytes = next !== undefined ? bytes(next) : tail!.after!.bytes;
        const split = splitTrailingNotes(comments, nextBytes, nextNode.commentBefore);
        if (split.moved.length > 0) putAbove(nextNode, split.moved);
        comments = split.own;
      }
      if (next === undefined && tail?.suffix && isNode(tail.holder) && comments.length > 0) {
        const split = splitTrailingNotes(comments, tail.suffix, tail.holder.comment);
        if (split.moved.length > 0) tail.holder.comment = [...split.moved, tail.holder.comment].filter(Boolean).join("\n");
        comments = split.own;
      }
    }
    taken.set(item, { next, comments });
  }
  return taken;
}

export function putBelow<T>(taken: CommentsBelow<T>, items: readonly T[], value: (item: T) => unknown): void {
  for (const item of items) {
    const held = taken.get(item);
    if (!held || held.comments.length === 0) continue;
    const holder = value(item);
    if ((isMap(holder) || isSeq(holder)) && !holder.flow && holder.items.length > 0) {
      holder.comment = [...(holder.comment ? [holder.comment] : []), ...held.comments].join("\n");
    } else {
      endOnLastLine(holder, held.comments);
    }
  }
}

function rawTrailingBlock(piece: string): string {
  return cstTrailingComments(piece).raw;
}

export function restoreTail(written: string, origBytes: string, comments: readonly string[] | undefined, rawOverride?: string): string {
  if (!comments || comments.length === 0) return written;
  const rawTail = rawOverride ?? rawTrailingBlock(origBytes);
  if (rawTail === "") return written;
  const want = comments.flatMap((c) => c.split("\n")).filter((line) => line !== "").map((line) => line.trim());
  if (want.length === 0) return written;
  const lines = written.replace(/\n$/, "").split("\n");
  let [at, k] = [lines.length - 1, want.length - 1];
  while (at >= 0 && k >= 0) {
    const trimmed = lines[at]!.trimStart();
    if (trimmed === "") {
      at -= 1;
      continue;
    }
    if (!trimmed.startsWith("#") || trimmed.slice(1).trim() !== want[k]) break;
    at -= 1;
    k -= 1;
  }
  if (k < 0) {
    while (at >= 0 && lines[at]!.trim() === "") at -= 1;
    const prefix = lines.slice(0, at + 1).join("\n");
    return `${prefix}${prefix ? "\n" : ""}${rawTail}`;
  }
  const inline = comments.flatMap((c) => c.split("\n")).filter((line) => line !== "").map((line) => ` #${line}`).join("");
  if (inline !== "") {
    let tailLine = lines.length - 1;
    while (tailLine >= 0 && lines[tailLine]!.trim() === "") tailLine -= 1;
    if (tailLine >= 0 && lines[tailLine]!.trim() === inline.trim()) {
      const prefix = lines.slice(0, tailLine).join("\n");
      return `${prefix}${prefix ? "\n" : ""}${rawTail}`;
    }
    let last = tailLine;
    while (last >= 0 && (lines[last]!.trim() === "" || lines[last]!.trimStart().startsWith("#"))) last -= 1;
    const inlineEnd = inline.trimEnd();
    if (last >= 0 && lines[last]!.trimEnd().endsWith(inlineEnd)) {
      lines[last] = lines[last]!.trimEnd().slice(0, -inlineEnd.length);
      return `${lines.join("\n")}\n${rawTail}`;
    }
  }
  return written;
}

export function prependNotes(piece: string, notes: readonly string[] | undefined): string {
  if (!notes || notes.length === 0) return piece;
  const pad = /^[ \t]*/.exec(piece.replace(/^(?:[ \t]*\n)*/, ""))?.[0] ?? "";
  const lines = notes.flatMap((c) => c.split("\n")).filter((l) => l !== "");
  return lines.length === 0
    ? piece
    : `${lines.map((l) => (l === " " ? `${pad}#\n` : `${pad}#${l}\n`)).join("")}${piece}`;
}

export function putBelowRemoved<T>(
  taken: ReadonlyMap<T, { next: T | undefined; comments: string[] }>,
  items: readonly T[],
  above: (item: T) => unknown,
  container: Node | undefined,
  doc: Document,
  rescued = new Map<unknown, string[]>(),
  keepNote?: (line: string) => boolean,
  origBefore?: ReadonlyMap<Node, string | null | undefined>,
): Map<unknown, string[]> {
  const byTarget = new Map<Node, string[]>();
  for (const [item, held] of taken) {
    if (items.includes(item) || held.comments.length === 0) continue;
    const joined = held.comments.flatMap((c) => c.split("\n")).filter((line) => line !== "" && (!keepNote || keepNote(line))).join("\n");
    if (!joined) continue;
    let next = held.next;
    while (next !== undefined && !items.includes(next)) next = taken.get(next)?.next;
    const target = next !== undefined ? above(next) : undefined;
    if (isNode(target)) {
      const list = byTarget.get(target);
      if (list) list.push(joined);
      else byTarget.set(target, [joined]);
      rescued.set(target, [...(rescued.get(target) ?? []), joined]);
    } else if (container && isMap(container) && container.items.length === 0 && doc.contents === container) {
      doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
    } else if (container) container.comment = [container.comment, joined].filter(Boolean).join("\n");
    else doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
  }
  for (const [target, batch] of byTarget) {
    const joined = batch.join("\n");
    const cur = target.commentBefore;
    const orig = origBefore?.get(target);
    if (!orig) target.commentBefore = [cur, joined].filter(Boolean).join("\n");
    else if (!cur || cur === orig) target.commentBefore = [joined, orig].join("\n");
    else if (cur.endsWith(`\n${orig}`)) target.commentBefore = [cur.slice(0, cur.length - orig.length - 1), joined, orig].filter(Boolean).join("\n");
    else target.commentBefore = [joined, cur].filter(Boolean).join("\n");
  }
  return rescued;
}

export function handCommentsDown(fields: readonly Pair[]): void {
  fields.forEach((field, index) => handDown(field.value, fields[index + 1]?.key, pairSepTokens(field)));
}

export function handDownFrom(map: YAMLMap, value: unknown): void {
  const at = map.items.findIndex((pair) => pair.value === value);
  if (at >= 0) handDown(value, map.items[at + 1]?.key, pairSepTokens(map.items[at]));
}
