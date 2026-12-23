import { isNode, isScalar, isSeq, parseDocument, type Document, type YAMLSeq } from "yaml";
import { baseView } from "./base";

const isColumns = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === "string") && new Set(value).size === value.length;

export function mergeColumns(base: unknown, ours: unknown, theirs: unknown, prefer: "theirs" | "ours"): { list: string[]; clash: boolean } | null {
  if (!isColumns(base) || !isColumns(ours) || !isColumns(theirs)) return null;
  const [had, mine, yours] = [base, ours, theirs].map((list) => new Set(list)) as [Set<string>, Set<string>, Set<string>];
  const stays = (name: string): boolean => !had.has(name) || (mine.has(name) && yours.has(name));
  const orderOf = (list: readonly string[]): string => JSON.stringify(list.filter((name) => had.has(name) && mine.has(name) && yours.has(name)));
  const [was, own, other] = [orderOf(base), orderOf(ours), orderOf(theirs)];
  const counts = (own === was) === (other === was) ? prefer : own === was ? "theirs" : "ours";
  const [lead, follow] = counts === "ours" ? [ours, theirs] : [theirs, ours];
  const list = lead.filter(stays);
  let behind = 0;
  for (const name of follow.filter(stays)) {
    const at = list.indexOf(name);
    if (at >= 0) behind = at + 1;
    else list.splice(behind++, 0, name);
  }
  return { list, clash: own !== was && other !== was && own !== other };
}

export interface ColumnMerge {
  odd: ReadonlySet<string>;
  woven: WeakSet<object>;
  carried: Map<string, number>;
}

export function columnMerge(raws: readonly string[]): ColumnMerge {
  const odd = raws.flatMap((raw) => {
    const views = (parseDocument(baseView(raw)).toJS() as { views?: Array<{ order?: unknown }> } | null)?.views ?? [];
    return views.flatMap(({ order }) => (Array.isArray(order) && order.some((name) => typeof name !== "string") ? [JSON.stringify(order.map(String))] : []));
  });
  return { odd: new Set(odd), woven: new WeakSet(), carried: new Map() };
}

export function weaveColumns(columns: ColumnMerge, view: object, base: unknown, ours: unknown, theirs: unknown, prefer: "theirs" | "ours"): ReturnType<typeof mergeColumns> {
  const [had, mine, yours] = [base, ours, theirs].map((list) => JSON.stringify(list));
  if (mine === had || yours === had || mine === yours || [had, mine, yours].some((list) => columns.odd.has(list!))) return null;
  const merged = mergeColumns(base, ours, theirs, prefer);
  if (merged) columns.woven.add(view);
  return merged;
}

interface ColumnSource {
  raw: string;
  at: number;
}

const notesOf = (node: unknown): string[] => (isNode(node) ? [node.commentBefore, node.comment].flatMap((text) => text?.split("\n") ?? []).filter((line) => line.trim() !== "") : []);
const listNotes = (seq: YAMLSeq): string[] => [...notesOf(seq), ...seq.items.flatMap(notesOf)];
const times = (lines: readonly string[], line: string): number => lines.filter((one) => one === line).length;

function listIn({ raw, at }: ColumnSource): YAMLSeq | null {
  const node = parseDocument(baseView(raw)).getIn(["views", at, "order"], true);
  return isSeq(node) ? node : null;
}

export function rewriteColumns(columns: ColumnMerge, doc: Document, view: number, here: ColumnSource, there: ColumnSource, list: readonly string[]): boolean {
  const [mine, other] = [listIn(here), listIn(there)];
  if (!mine || !other) return false;
  const itemOf = (name: string) => [mine, other].flatMap((side) => side.items.filter((item) => isScalar(item) && item.value === name)).sort((a, b) => notesOf(b).length - notesOf(a).length)[0];
  const seq = mine.clone() as YAMLSeq;
  seq.items = list.map((name) => itemOf(name) ?? doc.createNode(name));
  seq.flow = (mine.items.length > 0 ? mine : other).flow;
  const sides = [listNotes(mine), listNotes(other)];
  const lost = [...new Set(sides.flat())].sort().flatMap((line) => Array<string>(Math.max(0, Math.max(...sides.map((side) => times(side, line))) - times(listNotes(seq), line))).fill(line));
  for (const line of new Set(lost)) columns.carried.set(`#${line}`.trim(), Math.max(times(lost, line), columns.carried.get(`#${line}`.trim()) ?? 0));
  if (lost.length > 0) seq.commentBefore = [seq.commentBefore, ...lost].filter((text) => text).join("\n");
  doc.setIn(["views", view, "order"], seq);
  return true;
}
