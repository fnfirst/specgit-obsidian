import { parseYaml } from "obsidian";
import { parseBaseWith } from "../changes/same-base";

export interface ViewRename {
  from: string;
  to: string;
}

interface View {
  name: string;
  label: string;
  type: string;
  settings: Map<string, string>;
}

interface Read {
  top: Map<string, string>;
  views: View[];
}

const path = (...steps: string[]): string => JSON.stringify(steps);
const stepsOf = (key: string): string[] => JSON.parse(key) as string[];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? "null";
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

function addView(views: View[], value: unknown): void {
  const record = isRecord(value) ? value : {};
  const name = typeof record.name === "string" ? record.name : "";
  const taken = views.filter((view) => view.name === name).length;
  views.push({
    name,
    label: taken === 0 ? name : `${name}#${taken + 1}`,
    type: canonical(record.type),
    settings: new Map(Object.entries(record).map(([key, one]) => [key, canonical(one)])),
  });
}

function read(text: string): Read | null {
  const parsed = parseBaseWith(text, parseYaml);
  if (parsed === null) return null;
  const top = new Map<string, string>();
  const views: View[] = [];
  for (const [key, value] of Object.entries(isRecord(parsed.value) ? parsed.value : {})) {
    if (key === "views" && Array.isArray(value)) value.forEach((view) => addView(views, view));
    else if ((key === "formulas" || key === "summaries") && isRecord(value)) {
      for (const [name, one] of Object.entries(value)) top.set(path(key, name), canonical(one));
    } else if (key === "properties" && isRecord(value)) {
      for (const [name, config] of Object.entries(value)) {
        if (!isRecord(config)) top.set(path(key, name), canonical(config));
        else for (const [field, one] of Object.entries(config)) top.set(path(key, name, field), canonical(one));
      }
    } else top.set(path(key), canonical(value));
  }
  return { top, views };
}

function flat(top: Map<string, string>, views: readonly View[]): Map<string, string> {
  const out = new Map(top);
  if (views.length > 0) out.set(path("views"), canonical(views.map((view) => view.label)));
  for (const view of views) for (const [key, value] of view.settings) out.set(path("views", view.label, key), value);
  return out;
}

export function settingsOf(text: string): Map<string, string> | null {
  const found = read(text);
  return found === null ? null : new Map([...flat(found.top, found.views)].map(([key, value]) => [stepsOf(key).join("."), value]));
}

function alike(a: View, b: View): number {
  const keys = new Set([...a.settings.keys(), ...b.settings.keys()]);
  keys.delete("name");
  if (keys.size === 0) return 1;
  return [...keys].filter((key) => a.settings.get(key) === b.settings.get(key)).length / keys.size;
}

function pairViews(before: readonly View[], after: readonly View[]): Map<number, number> {
  const candidates = before.flatMap((was, i) =>
    after.flatMap((is, j) => {
      const score = was.type === is.type ? alike(was, is) : 0;
      return score >= 0.5 ? [{ i, j, score, renamed: was.name === is.name ? 0 : 1, apart: Math.abs(i - j) }] : [];
    }),
  );
  candidates.sort((a, b) => b.score - a.score || a.renamed - b.renamed || a.apart - b.apart);
  const pairs = new Map<number, number>();
  const used = new Set<number>();
  const claim = (i: number, j: number): void => {
    pairs.set(i, j);
    used.add(j);
  };
  for (const { i, j } of candidates) if (!pairs.has(i) && !used.has(j)) claim(i, j);
  const free = (name: string): number => after.findIndex((view, j) => !used.has(j) && view.name === name);
  before.forEach((was, i) => {
    const paired = pairs.get(i);
    if (paired !== undefined && after[paired]?.name === was.name) return;
    const namesake = free(was.name);
    if (namesake < 0) return;
    if (paired !== undefined) used.delete(paired);
    claim(i, namesake);
  });
  return pairs;
}

export function renamedViews(before: string, after: string): ViewRename[] {
  const was = read(before);
  const is = read(after);
  if (was === null || is === null) return [];
  return [...pairViews(was.views, is.views)].flatMap(([i, j]) => {
    const from = was.views[i]!;
    const to = is.views[j]!;
    return from.name !== to.name && from.type === to.type ? [{ from: from.name, to: to.name }] : [];
  });
}

export function viewsToLeave(before: string, after: string): ViewRename[] {
  const [was, is] = [read(before), read(after)];
  const first = is?.views[0];
  if (was === null || is === null || first === undefined) return [];
  const pairs = pairViews(was.views, is.views);
  return was.views.flatMap((view, i) => (pairs.has(i) || is.views.some((one) => one.name === view.name) ? [] : [{ from: view.name, to: first.name }]));
}

function formulasIn(one: Read): Map<string, string> {
  return new Map([...one.top].flatMap(([key, value]) => (stepsOf(key)[0] === "formulas" ? [[stepsOf(key)[1]!, value] as const] : [])));
}

function renamedFormulas(before: Read, after: Read): Array<[from: string, to: string]> {
  const [was, is] = [formulasIn(before), formulasIn(after)];
  const fresh = [...is].filter(([name]) => !was.has(name));
  return [...was].flatMap(([name, value]) => {
    const same = is.has(name) ? [] : fresh.filter(([, one]) => one === value);
    return same.length === 1 ? [[name, same[0]![0]] as [string, string]] : [];
  });
}

export function followFormulaNames(texts: readonly [from: string, saved: string], room: string): readonly [from: string, saved: string] {
  const [was, is, now] = [read(texts[0]), read(texts[1]), read(room)];
  if (was === null || is === null || now === null) return texts;
  const names = renamedFormulas(was, now);
  if (names.length === 0) return texts;
  const renamed = (json: string): string => names.reduce((out, [from, to]) => out.replaceAll(JSON.stringify(`formula.${from}`), JSON.stringify(`formula.${to}`)), json);
  const under = (key: string): string => names.reduce((out, [from, to]) => (out === path("formulas", from) ? path("formulas", to) : out), renamed(key));
  const [first, second] = [was, is].map((one) => written(new Map([...flat(one.top, one.views)].map(([key, value]) => [under(key), renamed(value)]))));
  return [first!, second!];
}

export function renamesToShow(writes: readonly ViewRename[][], current: string): ViewRename[] {
  let moved = new Map<string, string>();
  for (const renames of writes) {
    const next = new Map(moved);
    for (const { from, to } of renames) next.set([...moved].find(([, latest]) => latest === from)?.[0] ?? from, to);
    moved = next;
  }
  const names = new Set(read(current)?.views.map((view) => view.name));
  return [...moved].flatMap(([from, to]) => (from !== to && names.has(to) ? [{ from, to }] : []));
}

function against(entry: Read, saved: Read): Map<string, string> {
  const pairs = pairViews(entry.views, saved.views);
  const relabelled = entry.views.map((view, i) => {
    const partner = pairs.get(i);
    return { ...view, label: partner === undefined ? `${view.label}\n` : saved.views[partner]!.label };
  });
  return flat(entry.top, relabelled);
}

function differing(one: Map<string, string>, other: Map<string, string>): string[] {
  return [...new Set([...one.keys(), ...other.keys()])].filter((key) => one.get(key) !== other.get(key));
}

export function distance(a: string, b: string): number {
  const one = read(a);
  const other = read(b);
  if (one === null || other === null) return Number.POSITIVE_INFINITY;
  return differing(against(one, other), flat(other.top, other.views)).length;
}

function written(settings: Map<string, string>): string {
  const base: Record<string, unknown> = {};
  const views = new Map<string, Record<string, unknown>>();
  let order: string[] = [];
  const within = (holder: Record<string, unknown>, key: string): Record<string, unknown> => (holder[key] ??= {}) as Record<string, unknown>;
  for (const [key, json] of settings) {
    const [section, name, field] = stepsOf(key) as [string, string?, string?];
    const value: unknown = JSON.parse(json);
    if (section === "views" && name === undefined) order = value as string[];
    else if (section === "views") views.set(name!, { ...views.get(name!), [field!]: value });
    else if (name === undefined) base[section] = value;
    else if (field === undefined) within(base, section)[name] = value;
    else within(within(base, section), name)[field] = value;
  }
  const labels = [...new Set([...order, ...views.keys()])].filter((label) => views.has(label));
  if (labels.length > 0) base.views = labels.map((label) => views.get(label));
  return JSON.stringify(base);
}

export interface BoxSeen {
  texts: string[];
  foreign: Array<[before: string, after: string]>;
}

function reverted(target: Map<string, string>, from: Map<string, string>, keys: Iterable<string>): string {
  const base = new Map(target);
  for (const key of keys) {
    const was = from.get(key);
    if (was === undefined) base.delete(key);
    else base.set(key, was);
  }
  return written(base);
}

export function commonBase(saved: string, entries: readonly string[]): string {
  const to = read(saved)!;
  const target = flat(to.top, to.views);
  const froms = entries.map((entry) => against(read(entry)!, to));
  const sent = froms.map((from) => new Set(differing(from, target))).reduce((all, one) => new Set([...all].filter((key) => one.has(key))));
  return reverted(target, froms[froms.length - 1]!, sent);
}

type Difference = readonly [before: string, after: string];

interface Lately {
  replaced: readonly Difference[];
  teammate: readonly Difference[];
  held: readonly string[];
  boxes: readonly BoxSeen[];
}

export function unobservedBase(saved: string, current: string, lately: Lately): string {
  const to = read(saved)!;
  const target = flat(to.top, to.views);
  const known = new Map<string, Map<string, string>>();
  const aligned = (text: string): Map<string, string> => {
    let settings = known.get(text);
    if (settings === undefined) {
      const found = read(text);
      settings = found === null ? new Map<string, string>() : against(found, to);
      known.set(text, settings);
    }
    return settings;
  };
  const sides = ([before, after]: Difference) => ({ was: aligned(before), is: aligned(after) });
  const now = aligned(current);
  const replaced = lately.replaced.map(sides);
  const teammate = lately.teammate.map(sides).reverse();
  const held = lately.held.map(aligned);
  const boxes = lately.boxes.map((box) => ({
    foreign: new Set(box.foreign.flatMap(([before, after]) => differing(aligned(before), aligned(after)))),
    held: box.texts.map(aligned),
  }));
  const leftOut = (key: string): boolean => {
    const value = target.get(key);
    if (replaced.some(({ was, is }) => was.get(key) !== is.get(key) && was.get(key) === value)) return true;
    if (boxes.some((box) => box.foreign.has(key) && box.held.some((text) => text.get(key) === value))) return true;
    const newest = teammate.find(({ was, is }) => was.get(key) !== is.get(key));
    return newest !== undefined && newest.is.get(key) !== value && held.some((text) => text.get(key) === value);
  };
  return reverted(target, now, differing(now, target).filter((key) => !leftOut(key)));
}
