import { parseYaml } from "obsidian";
import { CST, Lexer } from "yaml";
import { parseBaseWith } from "../changes/same-base";
import { baseView } from "../shared/base/base";
import { mergeColumns } from "../shared/base/base-columns";
import { mergeBase, patchBaseSpec, viewNamesMoved } from "../shared/base/base-merge";
import { sameBaseData } from "../shared/review-flow";

type Values = Record<string, unknown>;
type Four<T> = readonly [base: T, mine: T, theirs: T, merged: T];
type Same = (one: unknown, other: unknown) => boolean;

const isValues = (value: unknown): value is Values => value !== null && typeof value === "object" && !Array.isArray(value);
const entries = (value: Values): Map<string, unknown> => new Map(Object.entries(value));
const nameOf = (view: Values): string => view.name as string;

function parsed(text: string): Values | null {
  const read = parseBaseWith(text, parseYaml);
  return read === null ? null : ((read.value ?? {}) as Values);
}

const sameUnder = (key: string): Same => (one, other) => sameBaseData(one === undefined ? {} : { [key]: one }, other === undefined ? {} : { [key]: other });
const sameValue = sameUnder("value");
const sameView: Same = (one, other) => (one === undefined || other === undefined ? one === other : sameUnder("views")([one], [other]));
const sameViewField = (key: string): Same => (one, other) => sameUnder("views")([one === undefined ? {} : { [key]: one }], [other === undefined ? {} : { [key]: other }]);

function kept([base, mine, theirs, merged]: Four<unknown>, same: Same, bothChanged: () => boolean): boolean {
  if (same(mine, base)) return same(merged, theirs);
  if (same(theirs, base) || same(mine, theirs)) return same(merged, mine);
  return bothChanged();
}

function eachKey([base, mine, theirs, merged]: Four<ReadonlyMap<string, unknown>>, keptAt: (key: string, values: Four<unknown>) => boolean): boolean {
  const keys = new Set([base, mine, theirs, merged].flatMap((side) => [...side.keys()]));
  return [...keys].every((key) => keptAt(key, [base.get(key), mine.get(key), theirs.get(key), merged.get(key)]));
}

function keptInside([base = {}, mine, theirs, merged]: Four<unknown>): boolean {
  if (!isValues(base) || !isValues(mine) || !isValues(theirs) || !isValues(merged)) return false;
  return eachKey([entries(base), entries(mine), entries(theirs), entries(merged)], (_key, values) => kept(values, sameValue, () => keptInside(values)));
}

function viewList(value: unknown = []): Values[] | null {
  if (!Array.isArray(value)) return null;
  const views = value.filter((view: unknown): view is Values => isValues(view) && typeof view.name === "string");
  return views.length === value.length && new Set(views.map(nameOf)).size === views.length ? views : null;
}

function byIdentity(base: Values[], side: Values[]): Map<string, Values> {
  const inBase = new Set(base.map(nameOf));
  const inSide = new Set(side.map(nameOf));
  const gone = base.filter((was) => !inSide.has(nameOf(was)));
  return new Map(
    side.map((view) => {
      const at = inBase.has(nameOf(view)) ? -1 : gone.findIndex((was) => sameView({ ...view, name: nameOf(was) }, was));
      return [at < 0 ? nameOf(view) : nameOf(gone.splice(at, 1)[0]!), view];
    }),
  );
}

function namesAsMerged(base: Map<string, Values>, mine: Map<string, Values>, theirs: Map<string, Values>): Map<string, string> | null {
  const identities = new Map<string, string>();
  const added = (side: Map<string, Values>, other: Map<string, Values>): boolean => [...side.keys()].some((id) => !base.has(id) && !other.has(id));
  const bothDropped = [...base.keys()].some((id) => !mine.has(id) && !theirs.has(id));
  if (bothDropped && added(mine, theirs) && added(theirs, mine)) return null;
  for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
    const [own, other] = [mine.get(id), theirs.get(id)];
    if (base.has(id) && (!own || !other)) continue;
    const name = own && nameOf(own) !== id ? nameOf(own) : other ? nameOf(other) : id;
    identities.set(name, id);
  }
  return identities;
}

function orderKept([base, mine, theirs, merged]: Four<string[]>): boolean {
  return merged.every((first, at) =>
    merged.slice(at + 1).every((then) => {
      const firstLeads = (ids: string[]) => (ids.includes(first) && ids.includes(then) ? ids.indexOf(first) < ids.indexOf(then) : undefined);
      const was = firstLeads(base);
      const wants = [firstLeads(mine), firstLeads(theirs)].filter((want) => want !== undefined);
      const moved = wants.filter((want) => want !== was);
      return (moved.length > 0 ? moved : wants).every(Boolean);
    }),
  );
}

function viewsKept(values: Four<unknown>): boolean {
  const [base, mine, theirs, merged] = values.map((value) => viewList(value as unknown[] | undefined));
  if (!base || !mine || !theirs || !merged || viewNamesMoved(base, mine) || viewNamesMoved(base, theirs)) return false;
  const [was, own, other] = [byIdentity(base, base), byIdentity(base, mine), byIdentity(base, theirs)];
  const identities = namesAsMerged(was, own, other);
  if (!identities) return false;
  const result = new Map(merged.map((view) => [identities.get(nameOf(view)) ?? `\0${nameOf(view)}`, view]));
  return (
    orderKept([[...was.keys()], [...own.keys()], [...other.keys()], [...result.keys()]]) &&
    eachKey([was, own, other, result], (_id, views) =>
      kept(views, sameView, () => {
        const [before, one, two, out] = views as Four<Values | undefined>;
        if (!before || !one || !two || !out) return false;
        return eachKey([entries(before), entries(one), entries(two), entries(out)], (key, fields) => kept(fields, sameViewField(key), () => (key === "order" ? sameValue(fields[3], mergeColumns(fields[0], fields[1], fields[2], "theirs")?.list) : keptInside(fields))));
      }),
    )
  );
}

function everyChangeKept(sides: Values[], merged: Values): boolean {
  const [base, mine, theirs] = sides.map(entries);
  return eachKey([base!, mine!, theirs!, entries(merged)], (key, values) => kept(values, sameUnder(key), () => (key === "views" ? viewsKept(values) : keptInside(values))));
}

export function commentsOf(text: string): string[] {
  const tokens = [...new Lexer().lex(baseView(text))];
  return tokens.filter((token, at) => token.startsWith("#") && tokens[at - 1] !== CST.SCALAR).map((token) => token.trimEnd());
}

function commentsKept(sides: string[], merged: string): boolean {
  const have = commentsOf(merged);
  const times = (list: string[], comment: string): number => list.filter((one) => one === comment).length;
  return sides.map(commentsOf).every((side) => side.every((comment) => times(side, comment) <= times(have, comment)));
}

export function mergeBaseSettings(base: string, mine: string, theirs: string): string | null {
  try {
    const sides = [base, mine, theirs].map(parsed);
    const result = mergeBase(base, mine, theirs);
    if (!sides.every((side) => side !== null) || !result.ok || result.conflicts.some((conflict) => conflict.path !== "source")) return null;
    const fits = (text: string): boolean => {
      const merged = parsed(text);
      return merged !== null && commentsKept([mine, theirs], text) && everyChangeKept(sides, merged);
    };
    if (fits(result.source)) return result.source;
    return [patchBaseSpec(theirs, result.spec), patchBaseSpec(mine, result.spec)].find(fits) ?? null;
  } catch {
    return null;
  }
}
