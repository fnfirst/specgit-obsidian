import { ChangeSet, Text } from "@codemirror/state";
import { type Budget, diffTokens, type Hunk, splices } from "../disk/diff";
import { diff as trimEnds, type Splice } from "./splice";
import { isTableLine, isTableRagged } from "./table-focus";

export const FENCE = /^[ \t>]*(`{3,}|~{3,})/;

export const DASHES = /^:?-+:?$/;

export const PLAIN_DASHES = /^-+$/;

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

export interface ParsedRow {
  readonly prefix: string;
  readonly cells: readonly string[];
  readonly closed: boolean;
  readonly trailing: string;
}

export interface StrippedTablePadding {
  readonly changes: ChangeSet;
  readonly doc: Text;
  readonly mapPos: (posInAfter: number) => number;
}

function linesOf(segment: string, from: number, fence: string | null): Line[] {
  let [at, open] = [from, fence];
  return segment.split("\n").map((text) => {
    const marks = FENCE.exec(text)?.[1];
    const line = { text, at, row: open === null && marks === undefined && isTableLine(text) };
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

export function cellsOf(line: Line): Cell[] {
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

export function parseRow(text: string): ParsedRow | null {
  const parts = cellsOf({ text, at: 0, row: true }).map((cell) => cell.text);
  if (parts.length < 2) return null;
  const prefix = parts[0]!;
  const rest = parts.slice(1);
  const last = rest.at(-1)!;
  if (last === "") {
    return { prefix, cells: rest.slice(0, -1), closed: true, trailing: "" };
  }
  return { prefix, cells: rest, closed: false, trailing: "" };
}

export const bare = (cell: string): string => {
  const text = cell.trim();
  return DASHES.test(text) ? text.replace(/-+/, "-") : text;
};

const keyOf = (line: Line): string => (line.row ? cellsOf(line).map((cell) => bare(cell.text)).join("|") : `\n${line.text}`);

const isLpPaddedCell = (cell: string): boolean => (cell.startsWith(" ") && cell.endsWith(" ")) || DASHES.test(cell.trim());

export function tableStateAfter(doc: Text, changes: ChangeSet): "ragged" | "rectangular" | "none" {
  let state: "ragged" | "rectangular" | "none" = "none";
  const seen = new Set<number>();
  changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    if (state === "ragged") return;
    const firstLine = doc.lineAt(Math.min(doc.length, fromB)).number;
    const lastLine = doc.lineAt(Math.min(doc.length, toB)).number;
    for (let n = firstLine; n <= lastLine; n++) {
      if (!isTableLine(doc.line(n).text)) continue;
      let tFirst = n;
      while (tFirst > 1 && isTableLine(doc.line(tFirst - 1).text)) tFirst--;
      if (seen.has(tFirst)) {
        while (n < doc.lines && isTableLine(doc.line(n + 1).text)) n++;
        continue;
      }
      seen.add(tFirst);
      let tLast = n;
      while (tLast < doc.lines && isTableLine(doc.line(tLast + 1).text)) tLast++;
      if (tLast - tFirst + 1 >= 2 && fenceBefore(doc, tFirst) === null) {
        if (isTableRagged(doc, tFirst, tLast)) {
          state = "ragged";
          return;
        }
        state = "rectangular";
      }
      n = tLast;
    }
  });
  return state;
}

export function unclosedTail(oTail: string, aTail: string): string {
  const lead = /^ */.exec(oTail)![0];
  const trimmed = aTail.trim();
  return trimmed === "" ? lead : `${lead}${trimmed}`;
}

export function stripSyntheticTablePadding(before: Text, changes: ChangeSet, cellFocused: boolean, allowPurePadding = true): StrippedTablePadding | null {
  if (changes.empty) return null;
  let [first, last, hunks] = [before.length, 0, 0];
  let table = false;
  let singleRawPipe = false;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    hunks++;
    [first, last] = [Math.min(first, fromA), Math.max(last, toA)];
    for (let n = before.lineAt(fromA).number; n <= before.lineAt(toA).number; n++) table ||= isTableLine(before.line(n).text);
    const added = inserted.sliceString(0);
    singleRawPipe = hunks === 1 && fromA === toA && !added.includes("\n") && added.includes("|");
  });
  if (!table || (!cellFocused && singleRawPipe)) return null;

  const after = changes.apply(before);
  if (before.lines !== after.lines) return null;

  const firstLine = before.lineAt(first).number;
  const lastLine = before.lineAt(last).number;
  let openFence = fenceBefore(before, firstLine);
  const keptLines: string[] = [];
  let strippedAny = false;

  const ensureKeptLines = (): void => {
    if (keptLines.length > 0) return;
    for (let n = 1; n <= after.lines; n++) keptLines.push(after.line(n).text);
  };

  for (let n = firstLine; n <= lastLine; n++) {
    const text = before.line(n).text;
    const marks = FENCE.exec(text)?.[1];
    if (openFence !== null) {
      if (marks?.startsWith(openFence)) openFence = null;
      continue;
    }
    if (marks !== undefined) {
      openFence = marks;
      continue;
    }
    if (!isTableLine(text)) continue;

    let tFirst = n;
    while (tFirst > 1 && isTableLine(before.line(tFirst - 1).text) && fenceBefore(before, tFirst - 1) === null) tFirst--;
    let tLast = n;
    while (tLast < before.lines && isTableLine(before.line(tLast + 1).text)) tLast++;
    n = tLast;

    if (tLast - tFirst + 1 < 2) continue;
    if (tFirst > 1 && isTableLine(after.line(tFirst - 1).text)) continue;
    if (tLast < after.lines && isTableLine(after.line(tLast + 1).text)) continue;

    const oldRows: ParsedRow[] = [];
    const newRows: ParsedRow[] = [];
    let valid = true;
    for (let lineNo = tFirst; lineNo <= tLast; lineNo++) {
      const aText = after.line(lineNo).text;
      if (!isTableLine(aText)) {
        valid = false;
        break;
      }
      const o = parseRow(before.line(lineNo).text);
      const a = parseRow(aText);
      if (o === null || a === null || o.cells.length === 0 || a.cells.length === 0) {
        valid = false;
        break;
      }
      oldRows.push(o);
      newRows.push(a);
    }
    if (!valid) continue;

    const maxBefore = Math.max(...oldRows.map((row) => row.cells.length));
    const maxAfter = Math.max(...newRows.map((row) => row.cells.length));
    if (maxAfter !== maxBefore) continue;
    if (!oldRows.some((row) => row.cells.length < maxBefore || !row.closed)) continue;

    let syntheticRows = 0;
    let realNewColChange = false;
    let existingTextChanged = false;
    let existingPadChanged = false;
    const candidateLines: string[] = [];
    const pendingUnclosedCloses: Array<{ r: number; text: string }> = [];

    for (let r = 0; r < oldRows.length; r++) {
      const o = oldRows[r]!;
      const a = newRows[r]!;
      const oldN = o.cells.length;
      const newN = a.cells.length;
      const afterText = after.line(tFirst + r).text;
      const isDivider =
        r === 1 &&
        o.cells.slice(0, o.closed ? oldN : oldN - 1).every((cell) => DASHES.test(cell.trim())) &&
        (o.closed || o.cells[oldN - 1]!.trim() === "" || DASHES.test(o.cells[oldN - 1]!.trim()));
      const isSyntheticCell = (cell: string): boolean => (isDivider ? cell.trim() === "" || PLAIN_DASHES.test(cell.trim()) : cell.trim() === "");

      const oTail = o.cells[oldN - 1]!;
      const aTail = a.cells[oldN - 1];
      const unclosedSameTail =
        !o.closed &&
        a.closed &&
        newN >= oldN &&
        aTail !== undefined &&
        (bare(oTail) === bare(aTail) || (isDivider && oTail.trim() === "" && PLAIN_DASHES.test(aTail.trim())));
      if (
        newN < oldN ||
        (newN > oldN && !a.cells.slice(oldN).every(isSyntheticCell)) ||
        (!o.closed && oTail.trim() === "" && aTail !== undefined && !isSyntheticCell(aTail))
      ) {
        realNewColChange = true;
      }
      let keptText = afterText;
      if (newN > oldN && a.cells.slice(oldN).every(isSyntheticCell)) {
        if (o.closed) {
          keptText = `${a.prefix}|${a.cells.slice(0, oldN).join("|")}|${o.trailing}`;
        } else if (unclosedSameTail) {
          keptText = `${a.prefix}|${[...a.cells.slice(0, oldN - 1), o.cells[oldN - 1]!].join("|")}`;
        } else {
          keptText = `${a.prefix}|${[...a.cells.slice(0, oldN - 1), unclosedTail(oTail, aTail!)].join("|")}`;
        }
      } else if (newN === oldN && unclosedSameTail) {
        keptText = `${a.prefix}|${[...a.cells.slice(0, oldN - 1), o.cells[oldN - 1]!].join("|")}`;
      } else if (newN === oldN && !o.closed && a.closed && !unclosedSameTail && oTail.trim() !== "" && aTail !== undefined) {
        pendingUnclosedCloses.push({ r, text: `${a.prefix}|${[...a.cells.slice(0, oldN - 1), unclosedTail(oTail, aTail)].join("|")}` });
      }
      if (keptText !== afterText) syntheticRows++;
      candidateLines.push(keptText);

      const existingLimit = unclosedSameTail ? oldN - 1 : Math.min(oldN, newN);
      for (let c = 0; c < existingLimit; c++) {
        const oldCell = o.cells[c]!;
        const newCell = a.cells[c]!;
        if (bare(oldCell) !== bare(newCell)) existingTextChanged = true;
        else if (oldCell !== newCell && isLpPaddedCell(newCell)) existingPadChanged = true;
      }
    }

    if (!realNewColChange && pendingUnclosedCloses.length > 0 && (cellFocused || syntheticRows > 0)) {
      for (const { r, text: strippedLine } of pendingUnclosedCloses) {
        candidateLines[r] = strippedLine;
        syntheticRows++;
      }
    }

    if (realNewColChange || syntheticRows === 0) continue;
    if (!existingTextChanged && !allowPurePadding) continue;
    if (!cellFocused && !existingTextChanged && !existingPadChanged && syntheticRows < 2) continue;

    ensureKeptLines();
    for (let r = 0; r < candidateLines.length; r++) {
      keptLines[tFirst + r - 1] = existingTextChanged ? candidateLines[r]! : before.line(tFirst + r).text;
    }
    strippedAny = true;
  }

  if (!strippedAny) return null;
  const keptDoc = Text.of(keptLines);
  const specs: Array<{ from: number; to: number; insert: string }> = [];
  for (let n = 1; n <= before.lines; n++) {
    const oldLine = before.line(n);
    const change = trimEnds(oldLine.text, keptLines[n - 1]!);
    if (change) specs.push({ from: oldLine.from + change.from, to: oldLine.from + change.to, insert: change.insert });
  }
  const keptChanges = ChangeSet.of(specs, before.length);
  const mapPos = (posInAfter: number): number => {
    const clamped = Math.max(0, Math.min(after.length, posInAfter));
    const line = after.lineAt(clamped);
    const keptLine = keptDoc.line(line.number);
    return keptLine.from + Math.min(clamped - line.from, keptLine.length);
  };
  return { changes: keptChanges, doc: keptDoc, mapPos };
}

function anchoredInCell(at: number, old: string, now: string, caret: number, preferBody = false): Splice[] | null {
  if (caret < 0 || caret > now.length) return null;
  const rawDelta = now.length - old.length;
  const bodyDelta = now.trimEnd().length - old.trimEnd().length;
  if (rawDelta > 0 || bodyDelta > 0) {
    const order = preferBody ? [bodyDelta, rawDelta, 1, 2] : [rawDelta, bodyDelta, 1, 2];
    const insLens = new Set<number>(order.filter((n) => n > 0 && n <= caret));
    for (const len of insLens) {
      const start = caret - len;
      const without = now.slice(0, start) + now.slice(caret);
      if (without === old) return [{ from: at + start, to: at + start, insert: now.slice(start, caret) }];
      if (old.startsWith(without) && /^ +$/.test(old.slice(without.length))) {
        return [
          { from: at + start, to: at + start, insert: now.slice(start, caret) },
          { from: at + without.length, to: at + old.length, insert: "" },
        ];
      }
      if (start <= old.length && without.startsWith(old) && /^ +$/.test(without.slice(old.length))) {
        return [
          { from: at + start, to: at + start, insert: now.slice(start, caret) },
          { from: at + old.length, to: at + old.length, insert: without.slice(old.length) },
        ];
      }
    }
  }
  const delLens = new Set<number>([-rawDelta, -bodyDelta, 1, 2].filter((n) => n > 0 && caret + n <= old.length));
  for (const len of delLens) {
    const without = old.slice(0, caret) + old.slice(caret + len);
    if (without === now) return [{ from: at + caret, to: at + caret + len, insert: "" }];
    if (now.startsWith(without) && /^ +$/.test(now.slice(without.length))) {
      return [
        { from: at + caret, to: at + caret + len, insert: "" },
        { from: at + old.length, to: at + old.length, insert: now.slice(without.length) },
      ];
    }
    if (without.startsWith(now) && /^ +$/.test(without.slice(now.length))) {
      const cut = without.length - now.length;
      if (caret + len <= old.length - cut) {
        return [
          { from: at + caret, to: at + caret + len, insert: "" },
          { from: at + old.length - cut, to: at + old.length, insert: "" },
        ];
      }
    }
  }
  return null;
}

function paddingSplices(at: number, oldPad: string, nowPad: string, budget: Budget): Splice[] {
  if (oldPad === nowPad) return [];
  if (/^ *$/.test(oldPad) && /^ *$/.test(nowPad)) {
    if (nowPad.length > oldPad.length) return [{ from: at + oldPad.length, to: at + oldPad.length, insert: " ".repeat(nowPad.length - oldPad.length) }];
    return [{ from: at + nowPad.length, to: at + oldPad.length, insert: "" }];
  }
  return splices(oldPad, nowPad, budget).map(({ from, to, insert }) => ({ from: at + from, to: at + to, insert }));
}

const leadOf = (text: string): number => /^ */.exec(text)![0].length;

export function within(at: number, old: string, now: string, budget: Budget, caret?: number, preferBody = false): Splice[] {
  if (old === now) return [];
  if (caret !== undefined) {
    const anchored = anchoredInCell(at, old, now, caret, preferBody);
    if (anchored !== null) return anchored;
  }
  const [oldLead, nowLead] = [leadOf(old), leadOf(now)];
  if (caret === undefined && oldLead === old.length && nowLead < now.length) {
    const kept = Math.min(oldLead, nowLead);
    const [text, pad] = [now.slice(kept).trimEnd(), now.slice(now.trimEnd().length)];
    return [{ from: at + kept, to: at + kept, insert: text }, ...paddingSplices(at + kept, old.slice(kept), pad, budget)];
  }
  if (oldLead !== nowLead && oldLead < old.length && nowLead < now.length && (caret === undefined || caret > nowLead)) {
    const lead = nowLead > oldLead ? { from: at, to: at, insert: " ".repeat(nowLead - oldLead) } : { from: at, to: at + oldLead - nowLead, insert: "" };
    return [lead, ...within(at + oldLead, old.slice(oldLead), now.slice(nowLead), budget, caret === undefined ? undefined : caret - nowLead, preferBody)];
  }
  const [oldBodyEnd, nowBodyEnd] = [old.trimEnd().length, now.trimEnd().length];
  const [oldPad, nowPad] = [old.slice(oldBodyEnd), now.slice(nowBodyEnd)];
  if ((oldPad !== "" || nowPad !== "") && oldPad !== nowPad && (caret === undefined || caret <= nowBodyEnd)) {
    const [oldBody, nowBody] = [old.slice(0, oldBodyEnd), now.slice(0, nowBodyEnd)];
    const bodyEdits =
      oldBody === nowBody
        ? []
        : (caret !== undefined ? anchoredInCell(at, oldBody, nowBody, caret, preferBody) : null) ??
          splices(oldBody, nowBody, budget).map(({ from, to, insert }) => ({ from: at + from, to: at + to, insert }));
    return [...bodyEdits, ...paddingSplices(at + oldBodyEnd, oldPad, nowPad, budget)];
  }
  return splices(old, now, budget).map(({ from, to, insert }) => ({ from: at + from, to: at + to, insert }));
}

export function isUnescapedPipe(text: string, index: number): boolean {
  if (index < 0 || index >= text.length || text[index] !== "|") return false;
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 0;
}

function rowChanges(old: Line, now: Line, budget: Budget, caret?: number, preferBody = false): Splice[] {
  const [cells, next] = [cellsOf(old), cellsOf(now)];
  if (cells.length !== next.length) {
    if (
      cells.length >= 3 &&
      next.length > cells.length &&
      cells.at(-1)!.text.trim() === "" &&
      next.at(-1)!.text.trim() === "" &&
      cells.slice(1, -1).every((cell, idx) => bare(cell.text) === bare(next[idx + 1]!.text))
    ) {
      const existing = cells.slice(0, -1).flatMap((cell, index) => {
        const target = next[index]!;
        if (cell.text === target.text) return [];
        const local = caret !== undefined && caret >= target.at && caret <= target.at + target.text.length ? caret - target.at : undefined;
        return within(cell.at, cell.text, target.text, budget, local, preferBody);
      });
      const tail = cells.at(-1)!;
      const appended = next.slice(cells.length - 1).map((cell) => cell.text).join("|");
      return [...existing, ...within(tail.at, tail.text, appended, budget)];
    }
    if (
      next.length >= 3 &&
      cells.length > next.length &&
      cells.at(-1)!.text.trim() === "" &&
      next.at(-1)!.text.trim() === "" &&
      next.slice(1, -1).every((cell, idx) => bare(cells[idx + 1]!.text) === bare(cell.text))
    ) {
      const delLen = old.text.length - now.text.length;
      const rawLocal = caret !== undefined && caret >= now.at && caret <= now.at + now.text.length ? caret - now.at : undefined;
      const isTrailingPipeDel =
        rawLocal !== undefined &&
        rawLocal > 0 &&
        isUnescapedPipe(old.text, rawLocal - 1) &&
        isUnescapedPipe(old.text, rawLocal + delLen - 1);
      const isLeadingPipeDel =
        rawLocal !== undefined &&
        isUnescapedPipe(old.text, rawLocal) &&
        isUnescapedPipe(old.text, rawLocal + delLen);
      if (
        delLen > 0 &&
        rawLocal !== undefined &&
        (isTrailingPipeDel || isLeadingPipeDel) &&
        old.text.slice(0, rawLocal) + old.text.slice(rawLocal + delLen) === now.text
      ) {
        const delFrom =
          isLeadingPipeDel && old.text.slice(0, rawLocal + 1) + old.text.slice(rawLocal + 1 + delLen) === now.text
            ? rawLocal + 1
            : rawLocal;
        return [{ from: old.at + delFrom, to: old.at + delFrom + delLen, insert: "" }];
      }
      const existing = next.slice(0, -1).flatMap((target, index) => {
        const cell = cells[index]!;
        if (cell.text === target.text) return [];
        const local = caret !== undefined && caret >= target.at && caret <= target.at + target.text.length ? caret - target.at : undefined;
        return within(cell.at, cell.text, target.text, budget, local, preferBody);
      });
      const tailStart = cells[next.length - 1]!.at;
      const removed = cells.slice(next.length - 1).map((cell) => cell.text).join("|");
      return [...existing, ...within(tailStart, removed, next.at(-1)!.text, budget)];
    }
    const rawLocal =
      now.text.length > old.text.length && caret !== undefined && caret >= now.at && caret <= now.at + now.text.length
        ? caret - now.at
        : undefined;
    const start = rawLocal !== undefined ? rawLocal - (now.text.length - old.text.length) : -1;
    const local =
      rawLocal !== undefined &&
      start >= 0 &&
      ((start > 0 && isUnescapedPipe(old.text, start - 1) && isUnescapedPipe(now.text, rawLocal - 1)) ||
        (start === 0 && isUnescapedPipe(old.text, 0) && isUnescapedPipe(now.text, 0)) ||
        (start > 0 &&
          isUnescapedPipe(old.text, start) &&
          isUnescapedPipe(now.text, start) &&
          isUnescapedPipe(now.text, rawLocal))) &&
      now.text.slice(0, start) + now.text.slice(rawLocal) === old.text
        ? rawLocal
        : undefined;
    return within(old.at, old.text, now.text, budget, local, preferBody);
  }
  return cells.flatMap((cell, index) => {
    const target = next[index]!;
    if (cell.text === target.text) return [];
    const local = caret !== undefined && caret >= target.at && caret <= target.at + target.text.length ? caret - target.at : undefined;
    return within(cell.at, cell.text, target.text, budget, local, preferBody);
  });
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

function tableChanges(old: readonly Line[], now: readonly Line[], end: number, typing: readonly number[], budget: Budget, caret?: number, preferBody = false): Splice[] {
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
      if (x < a.length) changes.push(...rowChanges(a[x]!, b[y]!, budget, caret, preferBody));
      [i, j] = [x + 1, y + 1];
    }
    return changes;
  };
  const hunks = aligned(old, now, typing, budget);
  const changes: Splice[] = [];
  let [i, j] = [0, 0];
  for (const hunk of [...hunks, { aFrom: old.length, aTo: old.length, bFrom: now.length, bTo: now.length }]) {
    for (; i < hunk.aFrom && j < hunk.bFrom; i++, j++) changes.push(...rowChanges(old[i]!, now[j]!, budget, caret, preferBody));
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

export function narrowed(before: Text, changes: ChangeSet, budget: Budget, carets: readonly number[] = [], caret?: number, preferBody = false): Splice[] {
  const edits: Splice[] = [];
  let [first, last] = [before.length, 0];
  let table = false;
  let directCell = true;
  let hunks = 0;
  changes.iterChanges((fromA, toA, _fromB, toB, inserted) => {
    hunks++;
    [first, last] = [Math.min(first, fromA), Math.max(last, toA)];
    for (let n = before.lineAt(fromA).number; n <= before.lineAt(toA).number; n++) table ||= isTableLine(before.line(n).text);
    const removed = before.sliceString(fromA, toA);
    const added = inserted.sliceString(0);
    if (
      hunks > 1 ||
      (fromA !== toA && added !== "") ||
      (caret !== undefined && added !== "" && caret !== toB) ||
      removed.includes("\n") ||
      added.includes("\n") ||
      removed.includes("|") ||
      added.includes("|")
    ) {
      directCell = false;
    }
    for (const change of splices(removed, added, budget)) {
      edits.push({ from: fromA + change.from, to: fromA + change.to, insert: change.insert });
    }
  });
  if (!table || directCell) return edits;
  const [start, end] = [before.lineAt(first), before.lineAt(last)];
  const after = changes.apply(before);
  const fence = fenceBefore(before, start.number);
  const old = linesOf(before.sliceString(start.from, end.to), start.from, fence);
  if (!old.some((line) => line.row)) return edits;
  const nowFrom = changes.mapPos(start.from, -1);
  const now = linesOf(after.sliceString(nowFrom, changes.mapPos(end.to, 1)), nowFrom, fence);
  const typing = carets.filter((at) => at >= start.from && at <= end.to).map((at) => before.lineAt(at).number - start.number);
  const found = tableChanges(old, now, end.to, typing, budget, caret, preferBody);
  return gives(before.toString(), found, after.toString()) ? found : edits;
}
