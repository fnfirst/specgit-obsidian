import type { ChangeSet, Text } from "@codemirror/state";
import { type Budget, diffTokens, type Hunk, splices } from "../disk/diff";
import type { Splice } from "./splice";

const FENCE = /^[ \t>]*(`{3,}|~{3,})/;

const ROW = /^[ \t>]*\|/;

const DASHES = /^:?-+:?$/;

const MOVED_AROUND = 40;

interface Line {
  readonly text: string;
  readonly at: number;
  readonly row: boolean;
}

interface Cell {
  readonly text: string;
  readonly at: number;
}

function linesOf(segment: string, from: number, fence: string | null): Line[] {
  let [at, open] = [from, fence];
  return segment.split("\n").map((text) => {
    const marks = FENCE.exec(text)?.[1];
    const line = { text, at, row: open === null && marks === undefined && ROW.test(text) };
    if (open === null) open = marks ?? null;
    else if (marks?.startsWith(open)) open = null;
    at += text.length + 1;
    return line;
  });
}

function fenceBefore(doc: Text, line: number): string | null {
  let open: string | null = null;
  for (let n = 1; n < line; n++) {
    const marks = FENCE.exec(doc.line(n).text)?.[1];
    if (open === null) open = marks ?? null;
    else if (marks?.startsWith(open)) open = null;
  }
  return open;
}

function cellsOf(line: Line): Cell[] {
  const cells: Cell[] = [];
  let start = 0;
  for (let i = 0; i <= line.text.length; i++) {
    if (line.text[i] === "\\") i++;
    else if (i >= line.text.length || line.text[i] === "|") {
      cells.push({ text: line.text.slice(start, i), at: line.at + start });
      start = i + 1;
    }
  }
  return cells;
}

const bare = (cell: string): string => {
  const text = cell.trim();
  return DASHES.test(text) ? text.replace(/-+/, "-") : text;
};

const keyOf = (line: Line): string => (line.row ? cellsOf(line).map((cell) => bare(cell.text)).join("|") : `\n${line.text}`);

function within(at: number, old: string, now: string, budget: Budget): Splice[] {
  return splices(old, now, budget).map(({ from, to, insert }) => ({ from: at + from, to: at + to, insert }));
}

function rowChanges(old: Line, now: Line, budget: Budget): Splice[] {
  const [cells, next] = [cellsOf(old), cellsOf(now)];
  if (cells.length !== next.length) return within(old.at, old.text, now.text, budget);
  return cells.flatMap((cell, index) => (cell.text === next[index]!.text ? [] : within(cell.at, cell.text, next[index]!.text, budget)));
}

function paired(old: readonly Line[], now: readonly Line[]): Array<[number, number]> {
  if (old.length === now.length) return old.map((_, index) => [index, index]);
  const alike = (a: Line, b: Line): number => {
    const next = cellsOf(b).map((cell) => bare(cell.text));
    return next.length === cellsOf(a).length ? cellsOf(a).filter((cell, index) => bare(cell.text) !== "" && bare(cell.text) === next[index]).length : -1;
  };
  const pairs: Array<[number, number]> = [];
  let from = 0;
  old.forEach((line, index) => {
    let [best, score] = [-1, 0];
    for (let j = from; j < now.length; j++) {
      const found = alike(line, now[j]!);
      if (found > score) [best, score] = [j, found];
    }
    if (best < 0) return;
    pairs.push([index, best]);
    from = best + 1;
  });
  return pairs;
}

function aligned(old: readonly Line[], now: readonly Line[], typing: readonly number[], budget: Budget): Hunk[] {
  const [before, after] = [old.map(keyOf), now.map(keyOf)];
  const takesOut = (hunks: readonly Hunk[], row: number): boolean => hunks.some((hunk) => hunk.aFrom <= row && row < hunk.aTo);
  const displaced = (hunks: readonly Hunk[]): number => typing.filter((row) => takesOut(hunks, row)).length;
  const usual = diffTokens(before, after, budget);
  let best = usual;
  for (const row of typing) {
    if (!old[row]?.row || !takesOut(usual, row)) continue;
    const to = after.findIndex((key, index) => key === before[row] && usual.some((hunk) => hunk.bFrom <= index && index < hunk.bTo));
    if (to < 0) continue;
    const below = diffTokens(before.slice(row + 1), after.slice(to + 1), budget);
    const kept = [
      ...diffTokens(before.slice(0, row), after.slice(0, to), budget),
      ...below.map(({ aFrom, aTo, bFrom, bTo }) => ({ aFrom: aFrom + row + 1, aTo: aTo + row + 1, bFrom: bFrom + to + 1, bTo: bTo + to + 1 })),
    ];
    if (displaced(kept) < displaced(best) && kept.reduce((sum, hunk) => sum + hunk.aTo - hunk.aFrom, 0) <= MOVED_AROUND) best = kept;
  }
  return best;
}

function tableChanges(old: readonly Line[], now: readonly Line[], end: number, typing: readonly number[], budget: Budget): Splice[] {
  const starts = (index: number): number => (index < old.length ? old[index]!.at : end + 1);
  const whole = (aFrom: number, aTo: number, lines: readonly Line[]): Splice[] => {
    const text = lines.map((line) => `${line.text}\n`).join("");
    const [from, to] = [starts(aFrom), starts(aTo)];
    if (from === to && text === "") return [];
    return from > end ? [{ from: end, to: end, insert: `\n${text.slice(0, -1)}` }] : to > end ? [{ from: text === "" ? from - 1 : from, to: end, insert: text.slice(0, -1) }] : [{ from, to, insert: text }];
  };
  const block = (aFrom: number, aTo: number, bFrom: number, bTo: number): Splice[] => {
    const [a, b] = [old.slice(aFrom, aTo), now.slice(bFrom, bTo)];
    if (![...a, ...b].every((line) => line.row)) {
      if (a.length > 0 && b.length > 0) return within(starts(aFrom), a.map((line) => line.text).join("\n"), b.map((line) => line.text).join("\n"), budget);
      return whole(aFrom, aTo, b);
    }
    const changes: Splice[] = [];
    let [i, j] = [0, 0];
    for (const [x, y] of [...paired(a, b), [a.length, b.length] as [number, number]]) {
      changes.push(...whole(aFrom + i, aFrom + x, b.slice(j, y)));
      if (x < a.length) changes.push(...rowChanges(a[x]!, b[y]!, budget));
      [i, j] = [x + 1, y + 1];
    }
    return changes;
  };
  const hunks = aligned(old, now, typing, budget);
  const changes: Splice[] = [];
  let [i, j] = [0, 0];
  for (const hunk of [...hunks, { aFrom: old.length, aTo: old.length, bFrom: now.length, bTo: now.length }]) {
    for (; i < hunk.aFrom && j < hunk.bFrom; i++, j++) changes.push(...rowChanges(old[i]!, now[j]!, budget));
    changes.push(...block(hunk.aFrom, hunk.aTo, hunk.bFrom, hunk.bTo));
    [i, j] = [hunk.aTo, hunk.bTo];
  }
  return changes;
}

function gives(before: string, edits: readonly Splice[], after: string): boolean {
  let [made, done] = ["", 0];
  for (const { from, to, insert } of edits) {
    if (from < done) return false;
    made += before.slice(done, from) + insert;
    done = to;
  }
  return made + before.slice(done) === after;
}

export function narrowed(before: Text, changes: ChangeSet, budget: Budget, carets: readonly number[] = []): Splice[] {
  const edits: Splice[] = [];
  let [first, last] = [before.length, 0];
  let table = false;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    [first, last] = [Math.min(first, fromA), Math.max(last, toA)];
    for (let n = before.lineAt(fromA).number; n <= before.lineAt(toA).number; n++) table ||= ROW.test(before.line(n).text);
    for (const change of splices(before.sliceString(fromA, toA), inserted.sliceString(0), budget)) {
      edits.push({ from: fromA + change.from, to: fromA + change.to, insert: change.insert });
    }
  });
  if (!table) return edits;
  const [start, end] = [before.lineAt(first), before.lineAt(last)];
  const after = changes.apply(before);
  const fence = fenceBefore(before, start.number);
  const old = linesOf(before.sliceString(start.from, end.to), start.from, fence);
  if (!old.some((line) => line.row)) return edits;
  const now = linesOf(after.sliceString(changes.mapPos(start.from, -1), changes.mapPos(end.to, 1)), 0, fence);
  const typing = carets.filter((at) => at >= start.from && at <= end.to).map((at) => before.lineAt(at).number - start.number);
  const found = tableChanges(old, now, end.to, typing, budget);
  return gives(before.toString(), found, after.toString()) ? found : edits;
}
