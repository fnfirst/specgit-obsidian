import { ChangeSet, MapMode, Text } from "@codemirror/state";
import { type Budget, codePoints, diffTokens, splices } from "../disk/diff";
import { diff as trimEnds, type Splice } from "./splice";

const MARKER = /^([ \t>]*)(\d+)(?=[.)](?:[ \t]|$))/;

const FENCE = /^[ \t>]*(`{3,}|~{3,})/;

const bare = (text: string): string => text.replace(/\d+/g, "#");

const unpadded = (text: string): string => text.replace(/[ \t]+/g, "").replace(/-+/g, "-");

function additions(change: Splice, before: string, budget: Budget): Splice[] {
  const [old, now] = [codePoints(before.slice(change.from, change.to)), codePoints(change.insert)];
  const hunks = diffTokens(old, now, budget);
  if (hunks.some((hunk) => hunk.aTo > hunk.aFrom)) return [change];
  return hunks.map((hunk) => {
    const at = change.from + old.slice(0, hunk.aFrom).join("").length;
    return { from: at, to: at, insert: now.slice(hunk.bFrom, hunk.bTo).join("") };
  });
}

export function lineByLine(before: string, after: string, budget: Budget): Splice[] {
  const whole = splices(before, after, budget);
  if (whole.every((change) => change.to === change.from)) return whole;
  const [old, now] = [before.split("\n"), after.split("\n")];
  if (old.length !== now.length) return whole.flatMap((change) => additions(change, before, budget));
  let next = 0;
  return old.flatMap((line, index) => {
    const at = next;
    next += line.length + 1;
    const change = trimEnds(line, now[index]!);
    return change ? additions({ from: at + change.from, to: at + change.to, insert: change.insert }, before, budget) : [];
  });
}

function unnumber(text: string): { masked: string; digits: Map<number, string>; masks: Map<number, number>; code: Set<number> } {
  const code = new Set<number>();
  const digits = new Map<number, string>();
  const masks = new Map<number, number>();
  let [at, maskedAt] = [0, 0];
  let fence: string | null = null;
  const masked = text.split("\n").map((line) => {
    const marks = FENCE.exec(line)?.[1];
    const fenced = fence !== null || marks !== undefined;
    if (fence === null) fence = marks ?? null;
    else if (marks?.startsWith(fence)) fence = null;
    if (fenced) code.add(maskedAt);
    const found = fenced ? null : MARKER.exec(line);
    const out = found ? `${found[1]}#${line.slice(found[0].length)}` : line;
    if (found) {
      const delimiter = maskedAt + found[1]!.length + 1;
      digits.set(delimiter, found[2]!);
      masks.set(at + found[0].length, delimiter);
    }
    at += line.length + 1;
    maskedAt += out.length + 1;
    return out;
  });
  return { masked: masked.join("\n"), digits, masks, code };
}

export interface Removed {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

export function removedBy(before: Text, changes: ChangeSet): Removed[] {
  const removed: Removed[] = [];
  changes.iterChanges((from, to, at) => {
    if (to > from) removed.push({ from: at, to: at, text: before.sliceString(from, to) });
  });
  return removed;
}

const shows = (inserted: string, at: number, removed: Removed): boolean => {
  const [old, put] = [bare(removed.text), bare(inserted)];
  const near = old.length + put.length;
  if (at < removed.from - near || at > removed.to + near) return false;
  const [tightOld, tightPut] = [unpadded(old), unpadded(put)];
  return `${old}${old}`.includes(put) || put.includes(old) || (tightOld !== "" && tightPut !== "" && (`${tightOld}${tightOld}`.includes(tightPut) || tightPut.includes(tightOld)));
};

export function retypedNumbers(before: Text, changes: ChangeSet): number[] {
  const after = changes.apply(before);
  const held: number[] = [];
  let at = 0;
  for (const line of after.iterLines()) {
    const found = MARKER.exec(line);
    if (found) {
      const delimiter = at + found[0].length;
      const end = at + line.length;
      let was: number | null = null;
      changes.iterGaps((from, to, length) => {
        const first = Math.max(delimiter, to);
        if (was === null && first < Math.min(end, to + length)) was = from + first - to;
      });
      was ??= changes.invertedDesc.mapPos(at, 1, MapMode.TrackAfter);
      const old = was === null ? null : MARKER.exec(before.lineAt(was).text);
      if (old && old[2] !== found[2]) held.push(delimiter);
    }
    at += line.length + 1;
  }
  return held;
}

export function touchedBy(before: Text, theirs: ChangeSet, shown: Text, mine: ChangeSet, own: ChangeSet, onTarget: ChangeSet): { retyped: number[]; removed: Removed[] } {
  const moved = (changes: ChangeSet, removed: Removed[]): Removed[] => removed.map(({ from, to, text }) => ({ from: changes.mapPos(from, -1), to: changes.mapPos(to, 1), text }));
  return {
    retyped: [...retypedNumbers(before, theirs).map((at) => own.mapPos(at, 1)), ...retypedNumbers(shown, mine).map((at) => onTarget.mapPos(at, 1))],
    removed: [...moved(own, removedBy(before, theirs)), ...moved(onTarget, removedBy(shown, mine))],
  };
}

const padsTable = (text: string, code: ReadonlySet<number>, at: number, insert: string): boolean => {
  const start = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at);
  const line = text.slice(start, end < 0 ? undefined : end);
  return !code.has(start) && line.includes("|") && (/^[ \t|:-]*$/.test(line) ? /^[ \t-]*$/ : /^[ \t]*$/).test(insert);
};

export function onlyMadeByObsidian(target: string, now: string, held: readonly number[], removed: readonly Removed[], budget: Budget): boolean {
  const [wanted, got] = [unnumber(target), unnumber(now)];
  const added = lineByLine(wanted.masked, got.masked, budget);
  if (added.some((change) => change.to !== change.from)) return false;
  const words = added.filter((change) => !padsTable(wanted.masked, wanted.code, change.from, change.insert));
  const maskedAt = (at: number): number => {
    let shift = 0;
    for (const [end, masked] of wanted.masks) {
      if (end > at) break;
      shift = masked - end;
    }
    return at + shift;
  };
  const gone = words.length > 0 ? removed.map(({ from, to, text }) => ({ from: maskedAt(from), to: maskedAt(to), text })) : [];
  if (gone.some((one) => words.some((change) => shows(change.insert, change.from, one)))) return false;
  return held.every((position) => {
    const masked = wanted.masks.get(position);
    if (masked === undefined) return true;
    const shifted = added.reduce((to, change) => (change.from <= masked ? to + change.insert.length : to), masked);
    return got.digits.get(shifted) === wanted.digits.get(masked);
  });
}

const unpaddedCell = (cell: string): string => cell.replace(/^[ -]+|[ -]+$/g, "");

const unpaddedRows = (text: string): string =>
  text
    .split("\n")
    .map((line) => (/^\s*\|/.test(line) ? line.split("|").map(unpaddedCell).join("|") : line))
    .join("\n");

export function differsByPaddingAndAdditions(before: string, room: string, now: string, budget: Budget): boolean {
  const [was, wanted, got] = [unpaddedRows(before), unpaddedRows(room), unpaddedRows(now)];
  const started = Text.of(was.split("\n"));
  const theirs = ChangeSet.of(splices(was, wanted, budget), was.length);
  return onlyMadeByObsidian(wanted, got, retypedNumbers(started, theirs), removedBy(started, theirs), budget);
}

export const samePadded = (a: string, b: string): boolean => unpaddedRows(a) === unpaddedRows(b);
