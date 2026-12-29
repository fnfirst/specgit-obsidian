import { mergeTyped } from "./merge-words";

export type Values = Record<string, unknown>;

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const holds = (values: Values, key: string): boolean => Object.prototype.hasOwnProperty.call(values, key);

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && !(value instanceof Date) && Object.keys(value).length === 0;
}

function findRenames(base: Values, after: Values): Map<string, string> {
  const removed: Array<[string, string]> = [];
  const removedCounts = new Map<string, number>();
  for (const key of Object.keys(base)) {
    if (holds(after, key) || isEmptyValue(base[key])) continue;
    const sig = JSON.stringify(base[key]);
    removed.push([key, sig]);
    removedCounts.set(sig, (removedCounts.get(sig) ?? 0) + 1);
  }
  const addedCounts = new Map<string, number>();
  const addedBySig = new Map<string, string>();
  for (const key of Object.keys(after)) {
    if (holds(base, key) || isEmptyValue(after[key])) continue;
    const sig = JSON.stringify(after[key]);
    addedCounts.set(sig, (addedCounts.get(sig) ?? 0) + 1);
    addedBySig.set(sig, key);
  }
  const renames = new Map<string, string>();
  for (const [oldKey, sig] of removed) {
    if (removedCounts.get(sig) === 1 && addedCounts.get(sig) === 1) renames.set(oldKey, addedBySig.get(sig)!);
  }
  return renames;
}

export function findRenamedKey(base: Values, after: Values, key: string): string | null {
  return findRenames(base, after).get(key) ?? null;
}

function rekeyValues(values: Values, map: ReadonlyMap<string, string>): Values {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [map.get(key) ?? key, value]));
}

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
  const keepTheirsOrder = sameValue(Object.keys(base), Object.keys(mine));
  const steerMine = new Map<string, string>();
  for (const [oldKey, newKey] of findRenames(base, theirs)) {
    if (holds(mine, oldKey) && !holds(mine, newKey)) steerMine.set(oldKey, newKey);
  }
  const steerTheirs = new Map<string, string>();
  for (const [oldKey, newKey] of findRenames(base, mine)) {
    if (holds(theirs, oldKey) && !holds(theirs, newKey)) steerTheirs.set(oldKey, newKey);
  }
  const steerBase = new Map([...steerMine, ...steerTheirs]);
  const sBase = steerBase.size > 0 ? rekeyValues(base, steerBase) : base;
  const sMine = steerMine.size > 0 ? rekeyValues(mine, steerMine) : mine;
  const sTheirs = steerTheirs.size > 0 ? rekeyValues(theirs, steerTheirs) : theirs;
  const [first, second] = keepTheirsOrder ? [sTheirs, sMine] : [sMine, sTheirs];
  const merged: Array<[string, unknown]> = [];
  for (const key of new Set([...Object.keys(first), ...Object.keys(second)])) {
    if (holds(sMine, key) && holds(sTheirs, key)) merged.push([key, mergeValue(sBase[key], sMine[key], sTheirs[key])]);
    else if (holds(sMine, key) ? !holds(sBase, key) || !sameValue(sMine[key], sBase[key]) : !holds(sBase, key)) merged.push([key, holds(sMine, key) ? sMine[key] : sTheirs[key]]);
  }
  return Object.fromEntries(merged);
}
