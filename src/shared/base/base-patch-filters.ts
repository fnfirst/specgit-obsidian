import { isMap, isNode, isScalar, isSeq, type Document, type YAMLMap } from "yaml";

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

function rebuildEntries(doc: Document, values: readonly unknown[], before: unknown[]): unknown[] {
  const at = sameItems([...values], before);
  return values.map((value, index) => (at[index]! >= 0 ? before[at[index]!] : doc.createNode(value)));
}

export function setViewFilters(doc: Document, map: YAMLMap, data: unknown): boolean {
  const existing = map.get("filters", true);
  if (existing !== undefined && signatureOf(existing) === signatureOf(data)) return false;
  map.set("filters", rebuild(doc, data, poolOf([existing]), existing));
  return true;
}

export function setViewList(doc: Document, map: YAMLMap, key: string, values: readonly unknown[]): boolean | null {
  const held = map.get(key, true);
  if (!isSeq(held) || values.length === 0) return null;
  if (signatureOf(held) === JSON.stringify(values)) return false;
  held.items = rebuildEntries(doc, values, held.items);
  return true;
}
