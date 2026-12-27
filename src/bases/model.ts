import { BASE_WORDS } from "./words";
import type { Steps } from "./slices";
import { BASE_DUE_KEYS, BASE_END_DATE_KEYS, BASE_PAIR_END_KEYS, BASE_PAIR_START_KEYS, BASE_START_DATE_KEYS, isFinishedNote } from "../shared/review-flow";

export interface BaseRow {
  path: string;
  name: string;
  read(property: string): string | null;
  properties: Readonly<Record<string, unknown>>;
}

interface DatedItem {
  path: string;
  name: string;
  start: string;
  end: string | null;
  late: boolean;
  warning?: string;
}

interface DatedView {
  property: string | null;
  months: Array<{ month: string; items: DatedItem[] }>;
  undated: Array<{ path: string; name: string }>;
}

const propertyIdOf = (name: string): string => (/^(note|file|formula)\./.test(name) ? name : `note.${name}`);
const bareKey = (name: string): string => name.replace(/^note\./, "");
const isEmptyValue = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && value.trim() === "") ||
  (Array.isArray(value) && value.length === 0);

export function dayOf(value: string | null): string | null {
  const found = value === null ? null : /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!found) return null;
  const [, year, month, day] = found;
  const read = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return read.getUTCMonth() === Number(month) - 1 && read.getUTCDate() === Number(day) ? `${year}-${month}-${day}` : null;
}

const CANDIDATE_KEYS = [...new Set([...BASE_START_DATE_KEYS, ...BASE_END_DATE_KEYS, ...BASE_PAIR_START_KEYS, ...BASE_PAIR_END_KEYS])];

function* dateKeysHeld(rows: readonly BaseRow[]): Steps<ReadonlySet<string>> {
  const held = new Set<string>();
  for (const row of rows) {
    const properties = row.properties;
    for (const key of CANDIDATE_KEYS) {
      const value = held.has(key) ? undefined : properties[key];
      if (typeof value === "string" && dayOf(value) !== null) held.add(key);
    }
    yield;
  }
  return held;
}

function dateProperties(kind: "calendar" | "timeline", set: { date: unknown; end: unknown }, held: ReadonlySet<string>): { date: string | null; end: string | null } {
  const holds = (key: string): boolean => held.has(key);
  const chosen = typeof set.date === "string" && set.date.trim() !== "" ? bareKey(set.date.trim()) : null;
  let date = chosen ?? BASE_START_DATE_KEYS.find(holds) ?? null;
  if (!chosen && kind === "timeline" && BASE_PAIR_END_KEYS.some(holds)) date = BASE_PAIR_START_KEYS.find(holds) ?? date;
  let end = typeof set.end === "string" ? bareKey(set.end.trim()) || null : null;
  if (typeof set.end !== "string") {
    end = (kind === "timeline" && date && BASE_PAIR_START_KEYS.includes(date) ? BASE_PAIR_END_KEYS.find(holds) : undefined) ?? BASE_END_DATE_KEYS.find((key) => key !== date && holds(key)) ?? null;
  }
  return { date, end: end === date ? null : end };
}

export function* datedView(kind: "calendar" | "timeline", set: { date: unknown; end: unknown }, rows: readonly BaseRow[], today: string): Steps<DatedView> {
  const { date, end } = dateProperties(kind, set, yield* dateKeysHeld(rows));
  const items: DatedItem[] = [];
  const undated: DatedView["undated"] = [];
  for (const row of rows) {
    yield;
    const rawStart = date === null ? null : row.read(propertyIdOf(date));
    const start = dayOf(rawStart);
    const last = end === null ? null : dayOf(row.read(propertyIdOf(end)));
    if (start === null) {
      const startEmpty = date === null || (isEmptyValue(rawStart) && isEmptyValue(row.properties[bareKey(date)]));
      if (startEmpty && last !== null) {
        const late = !isFinishedNote(row.properties) && end !== null && BASE_DUE_KEYS.has(end.toLowerCase()) && last < today;
        items.push({ path: row.path, name: row.name, start: last, end: null, late });
        continue;
      }
      undated.push({ path: row.path, name: row.name });
      continue;
    }
    const early = kind === "timeline" && last !== null && last < start;
    const from = early ? last : start;
    const until = last !== null && last > start ? last : early ? start : null;
    const warning = !early ? undefined : BASE_DUE_KEYS.has(end!.toLowerCase()) ? BASE_WORDS.dueBeforeStart : BASE_WORDS.endsBeforeStart;
    const due: Array<readonly [string, string | null]> = [];
    if (end !== null && BASE_DUE_KEYS.has(end.toLowerCase())) due.push([end, last]);
    if (date !== null && BASE_DUE_KEYS.has(date.toLowerCase()) && due.length === 0) due.push([date, start]);
    const late = !isFinishedNote(row.properties) && due.some(([, day]) => day !== null && day < today);
    items.push({ path: row.path, name: row.name, start: from, end: until, late, ...(warning ? { warning } : {}) });
  }
  items.sort((a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name));
  const months: DatedView["months"] = [];
  for (const item of items) {
    const month = item.start.slice(0, 7);
    if (months.at(-1)?.month !== month) months.push({ month, items: [] });
    months.at(-1)!.items.push(item);
  }
  return { property: date ?? (items.length > 0 ? end : null), months, undated };
}

interface ChartBar {
  label: string;
  count: number;
  share: number;
}

export function chartBars(groups: ReadonlyArray<{ label: string; count: number }>, noValue: string): ChartBar[] {
  const counts = new Map<string, number>();
  for (const group of groups) {
    const label = group.label.trim() === "" || group.label === "null" ? noValue : group.label;
    counts.set(label, (counts.get(label) ?? 0) + group.count);
  }
  const unset = counts.get(noValue);
  if (unset !== undefined) {
    counts.delete(noValue);
    counts.set(noValue, unset);
  }
  const most = Math.max(0, ...counts.values());
  return [...counts].map(([label, count]) => ({ label, count, share: most === 0 ? 0 : count / most }));
}

const utc = (day: string): Date => new Date(`${day}T00:00:00Z`);
export const monthLabel = (month: string): string => utc(`${month}-01`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
export const dayLabel = (day: string): string => utc(day).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const localDay = (now: Date): string => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
