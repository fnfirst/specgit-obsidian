import { isCollection, isMap, isNode, isPair, isScalar, isSeq, type CST, type Document, type Node, type Pair, type YAMLMap } from "yaml";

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

function splitComment(value: unknown): { beside: string | null; below: string[] } {
  const whole = isNode(value) ? (value.comment ?? null) : null;
  const end = isNode(value) ? (value.srcToken as { end?: CST.SourceToken[] } | undefined)?.end : undefined;
  if (whole === null || !end) return { beside: whole, below: [] };
  const newline = end.findIndex((token) => token.type === "newline");
  const said = (tokens: CST.SourceToken[]) => tokens.filter((token) => token.type === "comment").map((token) => token.source.slice(1));
  if (newline < 0 || said(end).join("\n") !== whole.replace(/\n+/g, "\n")) return { beside: whole, below: [] };
  return { beside: said(end.slice(0, newline)).join("\n") || null, below: said(end.slice(newline)) };
}

export function takeCommentsBelow(value: unknown): string[] {
  if (!isNode(value)) return [];
  if (isCollection(value) && !value.flow) {
    const last: unknown = value.items.at(-1);
    const below = takeCommentsBelow(isMap(value) ? (last as Pair | undefined)?.value : last);
    if (value.comment) below.push(value.comment);
    value.comment = null;
    return below;
  }
  const { beside, below } = splitComment(value);
  value.comment = beside;
  if (below.length > 0) value.srcToken = undefined;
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

function handDown(value: unknown, next: unknown): void {
  if (!isNode(next)) return stayOnLine(value);
  putAbove(next, takeCommentsBelow(value));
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

function handDownMapKeys(map: YAMLMap, record: boolean): void {
  if (map.flow) return;
  map.items.slice(0, -1).forEach((from, index) => {
    const next = map.items[index + 1]!.key;
    if (!isNode(next)) return;
    const comments = takeCommentsBelow(from.value);
    putAbove(next, comments);
    if (record && comments.length > 0) handedDown.set(next, { from, comments });
  });
}

export function handDownViews(views: unknown): void {
  if (!isSeq(views) || views.flow) return;
  views.items.forEach((view) => {
    if (isMap(view)) handDownMapKeys(view, false);
  });
  views.items.slice(0, -1).forEach((item, index) => handDown(item, views.items[index + 1]));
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

function mapKeyName(key: unknown): string | null {
  const value: unknown = isScalar(key) ? key.value : key;
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : null;
}

function collectCommentLines(node: unknown, out: string[]): void {
  const push = (text: string | null | undefined) => {
    if (typeof text !== "string" || text.length === 0) return;
    for (const line of text.split("\n")) {
      if (line.trim() !== "") out.push(line);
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
  } else if (map.items.length === 0 && doc && doc.contents === map) {
    doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
  } else {
    map.comment = [map.comment, joined].filter(Boolean).join("\n");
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
      if (line.trim() !== "") lines.push(`#${line}\n`);
    }
  }
  return lines.join("");
}

function leadingNoteTexts(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed === "") continue;
    if (!trimmed.startsWith("#")) break;
    out.push(trimmed.slice(1).trim());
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

type CommentsBelow<T> = ReadonlyMap<T, { next: T | undefined; comments: string[]; fallback?: string[] }>;

export interface TrailingNotes {
  sections: CommentsBelow<Pair> | null;
  views: CommentsBelow<unknown> | null;
  rescued: ReadonlyMap<unknown, string[]> | null;
  appended: ReadonlyMap<unknown, string[]> | null;
}

export function takeBelow<T>(
  items: readonly T[],
  { value, above, bytes, take }: Neighbours<T>,
  tail?: { after?: { node: unknown; bytes: string }; suffix?: string; holder?: unknown },
): CommentsBelow<T> {
  const taken = new Map<T, { next: T | undefined; comments: string[]; fallback?: string[] }>();
  if (!tail && items.length > 0) stayOnLine(value(items.at(-1)!));
  const limit = tail ? items.length : Math.max(0, items.length - 1);
  for (let at = 0; at < limit; at++) {
    const [item, next] = [items[at]!, items[at + 1]];
    let comments = take ? take(item) : takeCommentsBelow(value(item));
    if (comments.length === 0) continue;
    let fallback: string[] | undefined;
    const nextNode = next !== undefined ? above(next) : tail?.after?.node;
    if (isNode(nextNode)) {
      const nextBytes = next !== undefined ? bytes(next) : tail!.after!.bytes;
      const split = splitTrailingNotes(comments, nextBytes, nextNode.commentBefore);
      if (split.moved.length > 0) {
        putAbove(nextNode, split.moved);
        if (tail && next !== undefined) fallback = split.moved;
      }
      comments = split.own;
    }
    if (next === undefined && tail?.suffix && isNode(tail.holder) && comments.length > 0) {
      const split = splitTrailingNotes(comments, tail.suffix, tail.holder.comment);
      if (split.moved.length > 0) tail.holder.comment = [tail.holder.comment, ...split.moved].filter(Boolean).join("\n");
      comments = split.own;
    }
    if (comments.length > 0 || fallback) taken.set(item, { next, comments, ...(fallback ? { fallback } : {}) });
  }
  return taken;
}

export function putBelow<T>(taken: CommentsBelow<T>, items: readonly T[], value: (item: T) => unknown): Map<unknown, string[]> {
  const appended = new Map<unknown, string[]>();
  for (const item of items) {
    const held = taken.get(item);
    if (!held) continue;
    const restored = held.fallback && held.next !== undefined && !items.includes(held.next) ? held.fallback : [];
    const all = [...held.comments, ...restored];
    if (all.length === 0) continue;
    const holder = value(item);
    if ((isMap(holder) || isSeq(holder)) && !holder.flow && holder.items.length > 0) {
      holder.comment = [...(holder.comment ? [holder.comment] : []), ...all].join("\n");
    } else {
      endOnLastLine(holder, all);
    }
    if (restored.length > 0) appended.set(item, restored);
  }
  return appended;
}

function rawTrailingBlock(piece: string): string {
  const lines = piece.replace(/\n$/, "").split("\n");
  let last = lines.length - 1;
  while (last >= 0 && (lines[last]!.trim() === "" || lines[last]!.trimStart().startsWith("#"))) last -= 1;
  return last >= 0 && last < lines.length - 1 ? `${lines.slice(last + 1).join("\n")}\n` : "";
}

export function restoreTail(written: string, origBytes: string, comments: readonly string[] | undefined): string {
  if (!comments || comments.length === 0) return written;
  const rawTail = rawTrailingBlock(origBytes);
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
    const prefix = lines.slice(0, at + 1).join("\n");
    return `${prefix}${prefix ? "\n" : ""}${rawTail}`;
  }
  const inline = comments.flatMap((c) => c.split("\n")).filter((line) => line !== "").map((line) => ` #${line}`).join("");
  let last = lines.length - 1;
  while (last >= 0 && (lines[last]!.trim() === "" || lines[last]!.trimStart().startsWith("#"))) last -= 1;
  if (last >= 0 && inline !== "" && lines[last]!.endsWith(inline)) {
    lines[last] = lines[last]!.slice(0, -inline.length);
    return `${lines.join("\n")}\n${rawTail}`;
  }
  return written;
}

export function prependNotes(piece: string, notes: readonly string[] | undefined): string {
  if (!notes || notes.length === 0) return piece;
  const pad = /^[ \t]*/.exec(piece.replace(/^(?:[ \t]*\n)*/, ""))?.[0] ?? "";
  const lines = notes.flatMap((c) => c.split("\n")).filter((l) => l.trim() !== "");
  return lines.length === 0 ? piece : `${lines.map((l) => `${pad}#${l}\n`).join("")}${piece}`;
}

export function appendNotes(piece: string, notes: readonly string[] | undefined): string {
  if (!notes || notes.length === 0) return piece;
  const body = piece.replace(/\n$/, "").split("\n");
  const last = [...body].reverse().find((line) => line.trim() !== "" && !line.trimStart().startsWith("#")) ?? "";
  const pad = /^[ \t]*/.exec(last)?.[0] ?? "";
  const lines = notes.flatMap((c) => c.split("\n")).filter((l) => l.trim() !== "");
  if (lines.length === 0) return piece;
  const base = piece.endsWith("\n") ? piece : `${piece}\n`;
  return `${base}${lines.map((l) => `${pad}#${l}\n`).join("")}`;
}

export function putBelowRemoved<T>(
  taken: ReadonlyMap<T, { next: T | undefined; comments: string[] }>,
  items: readonly T[],
  above: (item: T) => unknown,
  container: Node | undefined,
  doc: Document,
): Map<unknown, string[]> {
  const rescued = new Map<unknown, string[]>();
  for (const [item, held] of taken) {
    if (items.includes(item) || held.comments.length === 0) continue;
    const joined = held.comments.filter((line) => line.trim() !== "").join("\n");
    if (!joined) continue;
    const target = held.next !== undefined && items.includes(held.next) ? above(held.next) : undefined;
    if (isNode(target)) {
      target.commentBefore = [target.commentBefore, joined].filter(Boolean).join("\n");
      rescued.set(target, [...(rescued.get(target) ?? []), joined]);
    } else if (container && isMap(container) && container.items.length === 0 && doc.contents === container) {
      doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
    } else if (container) container.comment = [container.comment, joined].filter(Boolean).join("\n");
    else doc.commentBefore = [doc.commentBefore, joined].filter(Boolean).join("\n");
  }
  return rescued;
}

export function handCommentsDown(fields: readonly Pair[]): void {
  fields.forEach((field, index) => handDown(field.value, fields[index + 1]?.key));
}

export function handDownFrom(map: YAMLMap, value: unknown): void {
  const at = map.items.findIndex((pair) => pair.value === value);
  if (at >= 0) handDown(value, map.items[at + 1]?.key);
}
