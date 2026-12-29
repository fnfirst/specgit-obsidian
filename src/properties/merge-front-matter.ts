import { mergeTyped } from "./merge-words";

type Properties = Map<string, string>;

const KEY = /^(?:"([^"\n]+)"|'([^'\n]+)'|([^\s#"'\-:][^:\n]*?))[ \t]*:(?=[ \t]|$)/;

const PLAIN = /^(?:true|false|null|yes|no|~)$|^[\d.,:+-]+$/i;

function propertiesOf(text: string): Properties | null {
  const found: Properties = new Map();
  let key: string | null = null;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const named = KEY.exec(line.trimEnd());
    if (named) {
      key = named[1] ?? named[2] ?? named[3]!;
      if (found.has(key)) return null;
      found.set(key, line);
    } else if (key === null || !/^(?:[ \t]|- |-?\n|#)/.test(line)) return null;
    else found.set(key, found.get(key)! + line);
  }
  return found;
}

function itemsOf(property: string): { dash: string; items: string[] } | null {
  const [, ...lines] = property.split("\n").filter((line) => line !== "");
  const found = lines.map((line) => /^(\s*- +)(\S.*)$/.exec(line));
  const dash = found[0]?.[1];
  return dash !== undefined && found.every((one) => one?.[1] === dash) ? { dash, items: found.map((one) => one![2]!.trimEnd()) } : null;
}

function wordsOf(property: string): string | null {
  const value = /^[^\n]*?:[ \t]+([^\n]*)\n?$/.exec(property)?.[1]?.trim();
  return value !== undefined && /^[\p{L}\p{N}]/u.test(value) && !/[:#"'[\]{}]/.test(value) && !PLAIN.test(value) ? value : null;
}

function both(base: string, mine: string, theirs: string): string {
  const [was, ours, others] = [base, mine, theirs].map(itemsOf);
  if (ours && others) {
    const before = was?.items ?? [];
    const items = [...others.items.filter((item) => ours.items.includes(item) || !before.includes(item)), ...ours.items.filter((item) => !before.includes(item) && !others.items.includes(item))];
    return `${[theirs.split("\n")[0]!, ...items.map((item) => others.dash + item)].join("\n")}\n`;
  }
  const [before, own, other] = [base, mine, theirs].map(wordsOf);
  if (own == null || other == null || (base !== "" && before == null)) return theirs;
  const at = theirs.lastIndexOf(other);
  return theirs.slice(0, at) + mergeTyped(before ?? "", own, other) + theirs.slice(at + other.length);
}

function colonEnd(property: string): number {
  const nl = property.indexOf("\n");
  const head = nl < 0 ? property : property.slice(0, nl);
  const named = KEY.exec(head.trimEnd());
  return named ? named[0].length : -1;
}

const EMPTY_RAW = /^(?:|null|~|"[ \t]*"|'[ \t]*'|\[\s*\]|\{\s*\})$/i;

function valueSignature(property: string): string | null {
  const end = colonEnd(property);
  if (end < 0) return null;
  const list = itemsOf(property);
  if (list) return list.items.length > 0 ? `list:${JSON.stringify(list.items)}` : null;
  const trimmed = property.slice(end).replace(/\r\n/g, "\n").trim();
  if (EMPTY_RAW.test(trimmed)) return null;
  return `raw:${trimmed}`;
}

function rekeyProperty(renamed: string, edited: string): string {
  const renamedEnd = colonEnd(renamed);
  const editedEnd = colonEnd(edited);
  if (renamedEnd < 0 || editedEnd < 0) return edited;
  const combined = renamed.slice(0, renamedEnd) + edited.slice(editedEnd);
  return renamed.endsWith("\n") && !combined.endsWith("\n") ? `${combined}\n` : combined;
}

function findRenames(base: Properties, side: Properties): Map<string, string> {
  const removed: Array<[string, string]> = [];
  const removedCounts = new Map<string, number>();
  for (const [key, prop] of base) {
    if (side.has(key)) continue;
    const sig = valueSignature(prop);
    if (sig === null) continue;
    removed.push([key, sig]);
    removedCounts.set(sig, (removedCounts.get(sig) ?? 0) + 1);
  }
  const addedCounts = new Map<string, number>();
  const addedBySig = new Map<string, string>();
  for (const [key, prop] of side) {
    if (base.has(key)) continue;
    const sig = valueSignature(prop);
    if (sig === null) continue;
    addedCounts.set(sig, (addedCounts.get(sig) ?? 0) + 1);
    addedBySig.set(sig, key);
  }
  const renames = new Map<string, string>();
  for (const [oldKey, sig] of removed) {
    if (removedCounts.get(sig) === 1 && addedCounts.get(sig) === 1) renames.set(oldKey, addedBySig.get(sig)!);
  }
  return renames;
}

function remapProperties(source: Properties, updates: ReadonlyMap<string, [string, string]>): Properties {
  if (updates.size === 0) return source;
  const out: Properties = new Map();
  for (const [key, value] of source) {
    const mapped = updates.get(key);
    if (mapped) out.set(mapped[0], mapped[1]);
    else out.set(key, value);
  }
  return out;
}

export function mergeFrontMatter(base: string, mine: string, theirs: string): string {
  if (mine === base || mine === theirs) return theirs;
  if (theirs === base) return mine;
  const [was, own, other] = [base, mine, theirs].map(propertiesOf);
  if (!was || !own || !other) return theirs;
  const wasMap = new Map<string, [string, string]>();
  const ownMap = new Map<string, [string, string]>();
  const otherMap = new Map<string, [string, string]>();
  for (const [oldKey, newKey] of findRenames(was, other)) {
    if (own.has(oldKey) && !own.has(newKey)) {
      const target = other.get(newKey)!;
      wasMap.set(oldKey, [newKey, target]);
      ownMap.set(oldKey, [newKey, rekeyProperty(target, own.get(oldKey)!)]);
    }
  }
  for (const [oldKey, newKey] of findRenames(was, own)) {
    if (other.has(oldKey) && !other.has(newKey)) {
      const target = own.get(newKey)!;
      wasMap.set(oldKey, [newKey, target]);
      otherMap.set(oldKey, [newKey, rekeyProperty(target, other.get(oldKey)!)]);
    }
  }
  const sWas = remapProperties(was, wasMap);
  const sOwn = remapProperties(own, ownMap);
  const sOther = remapProperties(other, otherMap);
  let text = "";
  for (const key of new Set([...sOther.keys(), ...sOwn.keys()])) {
    const [b, m, t] = [sWas.get(key), sOwn.get(key), sOther.get(key)];
    if (m === t || m === b) text += t ?? "";
    else if (t === b) text += m ?? "";
    else text += m === undefined ? t! : t === undefined ? m : both(b ?? "", m, t);
  }
  return text;
}
