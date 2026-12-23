import { Lexer, isMap, isNode, isScalar, parseDocument, visit } from "yaml";
import { walkCommentsUp } from "./base-merge";

interface Entry {
  lead: string;
  body: string;
  value: string;
  says: string;
}

interface Properties {
  open: string;
  close: string;
  entries: Map<string, Entry>;
  tail: string;
}

export interface SameProperties {
  kind: "same";
  text: string;
}

export interface AskedProperty {
  kind: "asked";
  name: string;
  base: string;
  ours: string;
  theirs: string;
}

export type PropertyPart = SameProperties | AskedProperty;

type Winner = Properties | "asked";

const NONE: Properties = { open: "", close: "", entries: new Map(), tail: "" };
const SCALAR_NEXT = "\u001f";

function commentsIn(text: string): string {
  const tokens = [...new Lexer().lex(text)];
  return JSON.stringify(tokens.filter((token, i) => token.startsWith("#") && tokens[i - 1] !== SCALAR_NEXT).map((token) => token.trimEnd()));
}

function writtenAs(value: unknown): string {
  const written: string[] = [];
  if (isNode(value)) {
    visit(value, {
      Node: (_, node) => {
        if (node.tag) written.push(node.tag);
        if (isScalar(node) && typeof node.value === "number") written.push(node.source ?? String(node.value));
      },
    });
  }
  return written.length === 0 ? "" : JSON.stringify(written);
}

function propertiesOf(region: string): Properties | null {
  if (region === "") return NONE;
  const open = region.slice(0, region.indexOf("\n") + 1);
  if (open.trimEnd() !== "---") return null;
  const closeAt = region.lastIndexOf("\n", region.length - 2) + 1;
  const content = region.slice(open.length, closeAt);
  const fences = { open, close: region.slice(closeAt) };
  const doc = parseDocument(content);
  if (doc.errors.length > 0) return null;
  if (doc.contents === null) return { ...fences, entries: new Map(), tail: content };
  if (!isMap(doc.contents) || doc.contents.flow || doc.contents.tag) return null;
  const values = doc.toJS() as Record<string, unknown>;
  const found: Array<{ key: string; from: number; at: number; written: string }> = [];
  let floor = 0;
  for (const pair of doc.contents.items) {
    if (!isScalar(pair.key) || !pair.key.range) return null;
    const name = pair.key.value;
    if (typeof name !== "string" && typeof name !== "number" && typeof name !== "boolean") return null;
    const key = String(name);
    const at = pair.key.range[0];
    if (key === "__proto__" || found.some((entry) => entry.key === key) || content.lastIndexOf("\n", at - 1) + 1 !== at) return null;
    found.push({ key, from: found.length === 0 ? 0 : walkCommentsUp(content, at, floor), at, written: writtenAs(pair.value) });
    floor = isNode(pair.value) && pair.value.range ? pair.value.range[1] : pair.key.range[1];
  }
  const end = walkCommentsUp(content, content.length, floor);
  const entries = new Map<string, Entry>();
  found.forEach(({ key, from, at, written }, i) => {
    const [lead, body] = [content.slice(from, at), content.slice(at, found[i + 1]?.from ?? end)];
    const value = JSON.stringify(values[key]) + written;
    entries.set(key, { lead, body, value, says: value + commentsIn(lead + body) });
  });
  return { ...fences, entries, tail: content.slice(end) };
}

function pick<T>(was: string | undefined, mine: string | undefined, theirs: string | undefined, ours: T, git: T): T | null {
  if (mine === theirs || theirs === was) return ours;
  return mine === was ? git : null;
}

function winners(base: Properties, ours: Properties, theirs: Properties, clash?: "theirs"): Map<string, Winner> {
  const from = new Map<string, Winner>();
  for (const key of new Set([...base.entries.keys(), ...ours.entries.keys(), ...theirs.entries.keys()])) {
    const [was, mine, their] = [base, ours, theirs].map((side) => side.entries.get(key)?.says);
    const side = pick(was, mine, their, ours, theirs) ?? (clash ? theirs : null);
    if (side === null) from.set(key, "asked");
    else if (side.entries.has(key)) from.set(key, side);
  }
  return from;
}

function orderOf(ours: Properties, theirs: Properties, from: ReadonlyMap<string, Winner>): string[] {
  const order = [...ours.entries.keys()].filter((key) => from.has(key));
  const theirKeys = [...theirs.entries.keys()];
  theirKeys.forEach((key, i) => {
    if (!from.has(key) || order.includes(key)) return;
    const above = order.indexOf(theirKeys[i - 1] ?? "");
    order.splice(above < 0 ? order.length : above + 1, 0, key);
  });
  return order;
}

function commentLines({ entries, tail }: Properties): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of [...[...entries.values()].map((entry) => entry.lead), tail]) {
    for (const line of text.split("\n").map((each) => each.trim())) {
      if (line.startsWith("#")) counts.set(line, (counts.get(line) ?? 0) + 1);
    }
  }
  return counts;
}

function onceEach(base: Properties, ours: Properties, theirs: Properties): (text: string) => string {
  const [was, mine, their] = [base, ours, theirs].map(commentLines);
  const written = new Map<string, number>();
  const room = (line: string) => {
    const [b, o, t] = [was, mine, their].map((counts) => counts!.get(line) ?? 0) as [number, number, number];
    return Math.max(o + t - b, Math.min(o, t));
  };
  return (text) =>
    (text.match(/[^\n]*\n|[^\n]+$/g) ?? [])
      .filter((part) => {
        const line = part.trim();
        if (!line.startsWith("#")) return true;
        written.set(line, (written.get(line) ?? 0) + 1);
        return written.get(line)! <= room(line);
      })
      .join("");
}

function askedPart(name: string, sides: readonly [Properties, Properties, Properties], once: (text: string) => string): PropertyPart[] {
  const [was, mine, their] = sides.map((side) => side.entries.get(name));
  const lead = mine !== undefined && their !== undefined && mine.lead === their.lead ? mine.lead : null;
  const textOf = (entry: Entry | undefined) => (entry === undefined ? "" : (lead === null ? entry.lead : "") + entry.body);
  const asked: AskedProperty = { kind: "asked", name, base: textOf(was), ours: textOf(mine), theirs: textOf(their) };
  return lead === null ? [asked] : [{ kind: "same", text: once(lead) }, asked];
}

function joined(parts: readonly PropertyPart[]): PropertyPart[] {
  const out: PropertyPart[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (part.kind === "asked") out.push(part);
    else if (last?.kind === "same") out[out.length - 1] = { kind: "same", text: last.text + part.text };
    else if (part.text !== "") out.push(part);
  }
  return out;
}

function readsAsMerged(parts: readonly PropertyPart[], side: "ours" | "theirs", sideOfPart: Properties, order: readonly string[], from: ReadonlyMap<string, Winner>): boolean {
  const read = propertiesOf(parts.map((part) => (part.kind === "same" ? part.text : part[side])).join(""));
  const held = order.flatMap((key) => {
    const winner = from.get(key)!;
    const value = (winner === "asked" ? sideOfPart : winner).entries.get(key)?.value;
    return value === undefined ? [] : [[key, value] as const];
  });
  return read !== null && read.entries.size === held.length && held.every(([key, value]) => read.entries.get(key)?.value === value);
}

export function mergeFrontmatterParts(base: string, ours: string, theirs: string, clash?: "theirs"): PropertyPart[] | null {
  try {
    const [was, mine, git] = [propertiesOf(base), propertiesOf(ours), propertiesOf(theirs)];
    if (!was || !mine || !git) return null;
    const from = winners(was, mine, git, clash);
    const footer = pick(commentsIn(was.tail), commentsIn(mine.tail), commentsIn(git.tail), mine, git);
    const asks = [...from.values()].includes("asked");
    if (footer === null || (asks && (mine.open === "" || git.open === ""))) return null;
    const order = orderOf(mine, git, from);
    if (order.length === 0 && footer.tail === "" && (mine.open === "" || git.open === "")) return [];
    const fences = mine.open === "" ? git : mine;
    const once = onceEach(was, mine, git);
    const written = order.flatMap((key): PropertyPart[] => {
      const winner = from.get(key)!;
      if (winner === "asked") return askedPart(key, [was, mine, git], once);
      const entry = winner.entries.get(key)!;
      return [{ kind: "same", text: once(entry.lead) + entry.body }];
    });
    const bare = [mine, git].every((side) => side.open !== "" && !side.close.endsWith("\n"));
    const close = bare ? fences.close : fences.close.replace(/\n?$/, "\n");
    const parts = joined([{ kind: "same", text: fences.open }, ...written, { kind: "same", text: once(footer.tail) + close }]);
    return readsAsMerged(parts, "ours", mine, order, from) && readsAsMerged(parts, "theirs", git, order, from) ? parts : null;
  } catch {
    return null;
  }
}

export function mergeFrontmatterKeys(base: string, ours: string, theirs: string, clash?: "theirs"): string | null {
  const parts = mergeFrontmatterParts(base, ours, theirs, clash);
  return parts?.every((part): part is SameProperties => part.kind === "same") ? parts.map((part) => part.text).join("") : null;
}
