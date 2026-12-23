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

export function mergeFrontMatter(base: string, mine: string, theirs: string): string {
  if (mine === base || mine === theirs) return theirs;
  if (theirs === base) return mine;
  const [was, own, other] = [base, mine, theirs].map(propertiesOf);
  if (!was || !own || !other) return theirs;
  let text = "";
  for (const key of new Set([...other.keys(), ...own.keys()])) {
    const [b, m, t] = [was.get(key), own.get(key), other.get(key)];
    if (m === t || m === b) text += t ?? "";
    else if (t === b) text += m ?? "";
    else text += m === undefined ? t! : t === undefined ? m : both(b ?? "", m, t);
  }
  return text;
}
