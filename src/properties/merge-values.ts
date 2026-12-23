import { mergeTyped } from "./merge-words";

export type Values = Record<string, unknown>;

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const holds = (values: Values, key: string): boolean => Object.prototype.hasOwnProperty.call(values, key);

function mergeValue(base: unknown, mine: unknown, theirs: unknown): unknown {
  if (sameValue(mine, base)) return theirs;
  if (sameValue(theirs, base) || sameValue(theirs, mine)) return mine;
  if (typeof mine === "string" && typeof theirs === "string") return mergeTyped(typeof base === "string" ? base : "", mine, theirs);
  if (![mine, theirs].some(Array.isArray) || ![mine, theirs].every((side) => Array.isArray(side) || side === null)) return mine;
  const [was, ours, others] = [base, mine, theirs].map((side): unknown[] => (Array.isArray(side) ? side : [])) as [unknown[], unknown[], unknown[]];
  return [...others.filter((item) => ours.includes(item) || !was.includes(item)), ...ours.filter((item) => !was.includes(item) && !others.includes(item))];
}

export function mergeValues(base: Values, mine: Values, theirs: Values): Values {
  if (sameValue(base, theirs)) return mine;
  const [first, second] = sameValue(Object.keys(base), Object.keys(mine)) ? [theirs, mine] : [mine, theirs];
  const merged: Array<[string, unknown]> = [];
  for (const key of new Set([...Object.keys(first), ...Object.keys(second)])) {
    if (holds(mine, key) && holds(theirs, key)) merged.push([key, mergeValue(base[key], mine[key], theirs[key])]);
    else if (holds(mine, key) ? !holds(base, key) || !sameValue(mine[key], base[key]) : !holds(base, key)) merged.push([key, holds(mine, key) ? mine[key] : theirs[key]]);
  }
  return Object.fromEntries(merged);
}
