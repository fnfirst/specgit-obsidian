import { ChangeSet, type Line as DocLine, Text } from "@codemirror/state";
import { type Budget, diffTokens, splices } from "../disk/diff";
import { bare, cellsOf, FENCE, isUnescapedPipe, narrowed, type ParsedRow, parseRow, within } from "./narrow";
import { diff as trimEnds, type Splice } from "./splice";
import { isTableLine } from "./table-focus";

export interface TableBlock {
  readonly first: number;
  readonly last: number;
  readonly rows: readonly ParsedRow[];
  readonly maxCols: number;
  readonly ragged: boolean;
}

interface ColumnMap {
  readonly oldToNew: ReadonlyMap<number, number>;
  readonly newToOld: ReadonlyMap<number, number>;
  readonly pairs: ReadonlyArray<readonly [number, number]>;
}

export interface MatchedTablePlan {
  readonly kTable: TableBlock;
  readonly eTable: TableBlock;
  readonly rowPairs: ReadonlyArray<readonly [number, number]>;
  readonly origOldCols: ReadonlyMap<number, ReadonlyArray<number | null>>;
  readonly midBeforePipe: ReadonlyMap<number, number>;
  readonly reverted: boolean;
}

export function findTables(doc: Text): TableBlock[] {
  let openFence: string | null = null;
  const tables: TableBlock[] = [];
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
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
    const first = n;
    let last = n;
    while (last < doc.lines && isTableLine(doc.line(last + 1).text)) last++;
    n = last;
    if (last - first + 1 < 2) continue;
    const rows: ParsedRow[] = [];
    let valid = true;
    for (let lineNo = first; lineNo <= last; lineNo++) {
      const parsed = parseRow(doc.line(lineNo).text);
      if (parsed === null || parsed.cells.length === 0) {
        valid = false;
        break;
      }
      rows.push(parsed);
    }
    if (!valid) continue;
    const maxCols = Math.max(...rows.map((row) => row.cells.length));
    const ragged = rows.some((row) => row.cells.length < maxCols || !row.closed);
    tables.push({ first, last, rows, maxCols, ragged });
  }
  return tables;
}

function cellAlike(a: string, b: string): number {
  const ba = bare(a);
  const bb = bare(b);
  if (ba === "" || bb === "") return 0;
  if (ba === bb) return 100;
  if (bb.startsWith(ba) || ba.startsWith(bb)) return 40;
  return 0;
}

export function maxWeightMonotone(m: number, n: number, weight: (i: number, j: number) => number): Array<[number, number]> {
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      const w = weight(i, j);
      dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!, w > 0 ? w + dp[i + 1]![j + 1]! : 0);
    }
  }
  const pairs: Array<[number, number]> = [];
  for (let [i, j] = [0, 0]; i < m && j < n; ) {
    const w = weight(i, j);
    if (w > 0 && dp[i]![j] === w + dp[i + 1]![j + 1]!) {
      pairs.push([i++, j++]);
    } else if (dp[i]![j] === dp[i + 1]![j]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

export function buildColumnMap(oldRows: readonly ParsedRow[], newRows: readonly ParsedRow[], maxBefore: number, maxAfter: number): ColumnMap {
  const oldHeader = oldRows[0]!;
  const newHeader = newRows[0]!;
  const oldBody = oldRows.slice(2);
  const newBody = newRows.slice(2);

  const oldBodyEmpty = Array.from({ length: maxBefore }, (_, oc) =>
    oldBody.every((o) => oc >= o.cells.length || bare(o.cells[oc]!) === ""),
  );
  const oldEmpty = oldBodyEmpty.map((bodyEmpty, oc) => bodyEmpty && (oc >= oldHeader.cells.length || bare(oldHeader.cells[oc]!) === ""));
  const newBodyEmpty = Array.from({ length: maxAfter }, (_, nc) =>
    newBody.every((a) => nc >= a.cells.length || bare(a.cells[nc]!) === ""),
  );
  const newEmpty = newBodyEmpty.map((bodyEmpty, nc) => bodyEmpty && (nc >= newHeader.cells.length || bare(newHeader.cells[nc]!) === ""));

  const pairs = maxWeightMonotone(maxBefore, maxAfter, (oc, nc) => {
    let score = 0;
    if (oc < oldHeader.cells.length && nc < newHeader.cells.length) {
      score += cellAlike(oldHeader.cells[oc]!, newHeader.cells[nc]!) * 3;
    }
    for (const o of oldBody) {
      if (oc >= o.cells.length || bare(o.cells[oc]!) === "") continue;
      let best = 0;
      for (const a of newBody) {
        if (nc >= a.cells.length) continue;
        const s = cellAlike(o.cells[oc]!, a.cells[nc]!);
        if (s > best) best = s;
      }
      score += best;
    }
    if (score > 0) return score;
    const posBonus = oc === nc ? 2 : maxBefore - 1 - oc === maxAfter - 1 - nc ? 1 : 0;
    const oldE = oldEmpty[oc]!;
    const newE = newEmpty[nc]!;
    const oldH = !oldE && oldBodyEmpty[oc]!;
    const newH = !newE && newBodyEmpty[nc]!;
    const pastHeader = oc >= oldHeader.cells.length;
    if (oldE && newE) return posBonus > 0 ? 8 + posBonus : pastHeader ? 1 : 5;
    if (oldH && newH) return posBonus > 0 ? 6 + posBonus : 0;
    if (oldE && newH) return posBonus > 0 ? 4 + posBonus : pastHeader ? 1 : 5;
    if (!oldBodyEmpty[oc] && !newBodyEmpty[nc]) return posBonus > 0 ? 6 + posBonus : 0;
    if (pastHeader && oc === maxBefore - 1 && nc === maxAfter - 1 && newE && posBonus > 0) return 4 + posBonus;
    return posBonus;
  });

  const oldToNew = new Map<number, number>();
  const newToOld = new Map<number, number>();
  for (const [oc, nc] of pairs) {
    oldToNew.set(oc, nc);
    newToOld.set(nc, oc);
  }
  return { oldToNew, newToOld, pairs };
}

export function rowAlike(
  o: ParsedRow,
  a: ParsedRow,
  oldIdx: number,
  newIdx: number,
  sameLen: boolean,
  colPairs: ReadonlyArray<readonly [number, number]>,
): number {
  let score = 0;
  for (const [oc, nc] of colPairs) {
    if (oc >= o.cells.length || nc >= a.cells.length) continue;
    const s = cellAlike(o.cells[oc]!, a.cells[nc]!);
    if (s > 0) score += oc === 0 ? s + 50 : s;
  }
  if (sameLen && oldIdx === newIdx) score += 1;
  return score;
}

export function tableSimilarity(a: TableBlock, b: TableBlock, idxA: number, idxB: number, sameCount: boolean): number {
  const colMap = buildColumnMap(a.rows, b.rows, a.maxCols, b.maxCols);
  let score = 0;
  const headerA = a.rows[0]!;
  const headerB = b.rows[0]!;
  for (const [oc, nc] of colMap.pairs) {
    if (oc < headerA.cells.length && nc < headerB.cells.length) {
      score += cellAlike(headerA.cells[oc]!, headerB.cells[nc]!) * 2;
    }
  }
  const bodyA = a.rows.slice(2);
  const bodyB = b.rows.slice(2);
  const bodyPairs = maxWeightMonotone(bodyA.length, bodyB.length, (i, j) => rowAlike(bodyA[i]!, bodyB[j]!, i, j, false, colMap.pairs));
  for (const [i, j] of bodyPairs) {
    score += rowAlike(bodyA[i]!, bodyB[j]!, i, j, false, colMap.pairs);
  }
  if (sameCount && idxA === idxB) score += 1;
  return score;
}

function lineSpanSplices(
  before: Text,
  after: Text,
  kFrom: number,
  kTo: number,
  aFrom: number,
  aTo: number,
  budget: Budget,
): Splice[] {
  const oldLines: string[] = [];
  for (let n = kFrom; n <= kTo; n++) oldLines.push(before.line(n).text);
  const newLines: string[] = [];
  for (let n = aFrom; n <= aTo; n++) newLines.push(after.line(n).text);
  if (oldLines.length === 0 && newLines.length === 0) return [];
  const hunks = diffTokens(oldLines, newLines, budget);
  const out: Splice[] = [];
  for (const hunk of hunks) {
    const countA = hunk.aTo - hunk.aFrom;
    const countB = hunk.bTo - hunk.bFrom;
    if (countA === countB) {
      for (let k = 0; k < countA; k++) {
        const oldLine = before.line(kFrom + hunk.aFrom + k);
        const change = trimEnds(oldLine.text, newLines[hunk.bFrom + k]!);
        if (change) out.push({ from: oldLine.from + change.from, to: oldLine.from + change.to, insert: change.insert });
      }
      continue;
    }
    const startLine = kFrom + hunk.aFrom;
    const endLine = kFrom + hunk.aTo;
    const ins = newLines.slice(hunk.bFrom, hunk.bTo);
    if (endLine <= before.lines) {
      out.push({
        from: before.line(startLine).from,
        to: before.line(endLine).from,
        insert: ins.map((l) => `${l}\n`).join(""),
      });
    } else if (startLine > before.lines) {
      out.push({
        from: before.length,
        to: before.length,
        insert: ins.map((l) => `\n${l}`).join(""),
      });
    } else {
      const from = ins.length === 0 && startLine > 1 ? before.line(startLine - 1).to : before.line(startLine).from;
      out.push({ from, to: before.length, insert: ins.join("\n") });
    }
  }
  return out;
}

export function docChanges(before: Text, after: Text, budget: Budget): ChangeSet {
  if (before.lines === after.lines) {
    const specs: Array<{ from: number; to: number; insert: string }> = [];
    for (let n = 1; n <= before.lines; n++) {
      const oldLine = before.line(n);
      const change = trimEnds(oldLine.text, after.line(n).text);
      if (change) specs.push({ from: oldLine.from + change.from, to: oldLine.from + change.to, insert: change.insert });
    }
    return ChangeSet.of(specs, before.length);
  }
  const specs = lineSpanSplices(before, after, 1, before.lines, 1, after.lines, budget);
  const cs = ChangeSet.of(specs, before.length);
  return cs.apply(before).eq(after) ? cs : ChangeSet.of(splices(before.toString(), after.toString(), budget), before.length);
}

function narrowedSpanSplices(
  before: Text,
  after: Text,
  kFrom: number,
  kTo: number,
  aFrom: number,
  aTo: number,
  budget: Budget,
  caretInAfter: number | undefined,
  preferBody: boolean,
): Splice[] {
  if (kFrom <= kTo && aFrom <= aTo) {
    const oldLines: string[] = [];
    for (let n = kFrom; n <= kTo; n++) oldLines.push(before.line(n).text);
    const newLines: string[] = [];
    for (let n = aFrom; n <= aTo; n++) newLines.push(after.line(n).text);
    const sliceBefore = Text.of(oldLines);
    const sliceAfter = Text.of(newLines);
    const sliceRaw = docChanges(sliceBefore, sliceAfter, budget);
    if (sliceRaw.empty) return [];
    const baseOffset = before.line(kFrom).from;
    const afterStart = after.line(aFrom).from;
    const afterEnd = after.line(aTo).to;
    const localCaret =
      caretInAfter !== undefined && caretInAfter >= afterStart && caretInAfter <= afterEnd ? caretInAfter - afterStart : undefined;
    return narrowed(sliceBefore, sliceRaw, budget, [], localCaret, preferBody).map((edit) => ({
      from: baseOffset + edit.from,
      to: baseOffset + edit.to,
      insert: edit.insert,
    }));
  }
  return lineSpanSplices(before, after, kFrom, kTo, aFrom, aTo, budget);
}

export function posSurvived(remote: ChangeSet, pos: number): boolean {
  let ok = false;
  remote.iterGaps((fromA, _fromB, len) => {
    if (pos >= fromA && pos < fromA + len) ok = true;
  });
  return ok;
}

export function mappedInsertPos(remote: ChangeSet, pos: number): number {
  let landed = remote.mapPos(pos, -1);
  ChangeSet.of({ from: pos, insert: "x" }, remote.length)
    .map(remote)
    .iterChanges((fromA) => {
      landed = fromA;
    });
  return landed;
}

function deleteKeepingSurvivingPipe(
  remote: ChangeSet,
  oldCells: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  delStart: number,
  oldN: number,
  oldClosed: boolean,
  lineTo: number,
  trailing: string,
  preferLast: boolean,
  trimTrailing = false,
): Splice[] {
  const leftPipe = oldCells[delStart + 1]!.at - 1;
  const closingPipe = oldCells[oldN]!.at + oldCells[oldN]!.text.length;
  const endTo = oldClosed && !trimTrailing ? closingPipe + 1 : lineTo;
  const pipes: number[] = [];
  for (let c = delStart; c < oldN; c++) pipes.push(oldCells[c + 1]!.at - 1);
  if (oldClosed) pipes.push(closingPipe);
  let keepPipe = -1;
  if (oldClosed && !posSurvived(remote, closingPipe) && posSurvived(remote, closingPipe - 1)) {
    let replacedClosingPipe = false;
    remote.iterChanges((fromA, toA, _fromB, _toB, ins) => {
      if (!replacedClosingPipe && fromA === closingPipe && toA === closingPipe + 1 && ins.sliceString(0) === "|") {
        replacedClosingPipe = true;
      }
    });
    if (replacedClosingPipe) keepPipe = closingPipe;
  }
  if (keepPipe < 0) {
    if (preferLast) {
      for (let i = pipes.length - 1; i >= 0; i--) {
        if (posSurvived(remote, pipes[i]!)) {
          keepPipe = pipes[i]!;
          break;
        }
      }
    } else {
      for (let i = 0; i < pipes.length; i++) {
        if (posSurvived(remote, pipes[i]!)) {
          keepPipe = pipes[i]!;
          break;
        }
      }
    }
  }
  if (keepPipe < 0) keepPipe = preferLast ? pipes.at(-1)! : pipes[0]!;
  const out: Splice[] = [];
  if (leftPipe < keepPipe) out.push({ from: leftPipe, to: keepPipe, insert: "" });
  if (keepPipe + 1 < endTo || trailing !== "") {
    out.push({ from: keepPipe + 1, to: endTo, insert: trailing });
  }
  return out;
}

function columnAwareRowSplices(
  keptLine: DocLine,
  targetText: string,
  oldRow: ParsedRow,
  origOldCols: ReadonlyArray<number | null>,
  remote: ChangeSet,
  roomDoc: Text,
  budget: Budget,
  caretInLine?: number,
  preferBody = false,
  midCount = 0,
): Splice[] {
  if (keptLine.text === targetText) return [];
  const oldCells = cellsOf({ text: keptLine.text, at: keptLine.from, row: true });
  const oldN = oldRow.cells.length;
  if (targetText === `${oldRow.prefix}|` && oldN > 0) {
    return deleteKeepingSurvivingPipe(remote, oldCells, 0, oldN, oldRow.closed, keptLine.to, "", oldRow.closed, true);
  }
  if (targetText === oldRow.prefix && !oldRow.closed && oldN > 0) {
    return [{ from: oldCells[1]!.at - 1, to: keptLine.to, insert: "" }];
  }
  const targetRow = parseRow(targetText);
  if (targetRow === null || targetRow.cells.length !== origOldCols.length) {
    return within(keptLine.from, keptLine.text, targetText, budget, caretInLine, preferBody);
  }
  const mapped: Array<readonly [number, number]> = [];
  for (let tc = 0; tc < origOldCols.length; tc++) {
    const oc = origOldCols[tc];
    if (oc !== null && oc !== undefined && oc < oldRow.cells.length) mapped.push([oc, tc]);
  }
  if (mapped.length === 0) return within(keptLine.from, keptLine.text, targetText, budget, caretInLine, preferBody);

  const newCells = cellsOf({ text: targetText, at: 0, row: true });
  const targetN = targetRow.cells.length;
  const edits: Splice[] = [];

  if (oldRow.prefix !== targetRow.prefix) {
    edits.push(...within(oldCells[0]!.at, oldRow.prefix, targetRow.prefix, budget));
  }

  let [prevOc, prevTc] = [-1, -1];
  for (let k = 0; k <= mapped.length; k++) {
    const isEnd = k === mapped.length;
    const [oc, tc] = isEnd ? [oldN, targetN] : mapped[k]!;
    const delStart = prevOc + 1;
    const insStart = prevTc + 1;

    if (!isEnd) {
      if (delStart < oc || insStart < tc) {
        const leftPipe = oldCells[delStart + 1]!.at - 1;
        const rightPipe = oldCells[oc + 1]!.at - 1;
        let delFromA = -1;
        let delInsertedNonSpace = false;
        if (delStart < oc && !posSurvived(remote, leftPipe) && posSurvived(remote, rightPipe)) {
          remote.iterChanges((fromA, toA, _fromB, _toB, ins) => {
            if (delFromA < 0 && fromA <= leftPipe && toA > leftPipe) {
              delFromA = fromA;
              if (ins.sliceString(0).trim() !== "") delInsertedNonSpace = true;
            }
          });
        }
        let hasLeftSurvivingPipe = false;
        if (delFromA > keptLine.from && !delInsertedNonSpace) {
          let p = delFromA - 1;
          while (p > keptLine.from) {
            if (posSurvived(remote, p) && keptLine.text[p - keptLine.from] !== " ") break;
            p--;
          }
          if (p >= keptLine.from && isUnescapedPipe(keptLine.text, p - keptLine.from) && posSurvived(remote, p)) {
            let nonSpaceInserted = false;
            remote.iterChanges((fromA, toA, _fromB, _toB, ins) => {
              if (nonSpaceInserted) return;
              if (toA > p && fromA <= delFromA && ins.sliceString(0).trim() !== "") nonSpaceInserted = true;
            });
            hasLeftSurvivingPipe = !nonSpaceInserted;
          }
        }
        if (delStart < oc && !posSurvived(remote, leftPipe) && posSurvived(remote, rightPipe) && !hasLeftSurvivingPipe) {
          const insert = insStart < tc ? `|${targetRow.cells.slice(insStart, tc).join("|")}` : "";
          edits.push({ from: leftPipe, to: rightPipe, insert });
        } else if (delStart === oc && insStart < tc && !posSurvived(remote, rightPipe)) {
          const mappedAt = mappedInsertPos(remote, rightPipe);
          const roomLine = roomDoc.lineAt(Math.min(roomDoc.length, mappedAt));
          const offsetInRoom = mappedAt - roomLine.from;
          const atLineStart = roomLine.text.slice(0, offsetInRoom).trim() === "";
          const rest = roomLine.text.slice(offsetInRoom);
          const firstNonSpace = rest.search(/\S/);
          const pipeOnRight = firstNonSpace >= 0 && isUnescapedPipe(roomLine.text, offsetInRoom + firstNonSpace);
          if (pipeOnRight || atLineStart) {
            edits.push({ from: rightPipe, to: rightPipe, insert: `|${targetRow.cells.slice(insStart, tc).join("|")}` });
          } else {
            const from = oldCells[delStart + 1]!.at;
            edits.push({ from, to: from, insert: `${targetRow.cells.slice(insStart, tc).join("|")}|` });
          }
        } else {
          let from = oldCells[delStart + 1]!.at;
          let to = oldCells[oc + 1]!.at;
          if (
            delStart < oc &&
            insStart === tc &&
            newCells[tc + 1]!.text.startsWith(" ") &&
            keptLine.text[from - keptLine.from] === " " &&
            keptLine.text[to - keptLine.from] === " " &&
            posSurvived(remote, from) &&
            !posSurvived(remote, to)
          ) {
            from++;
            to++;
          }
          const insert = insStart < tc ? `${targetRow.cells.slice(insStart, tc).join("|")}|` : "";
          edits.push({ from, to, insert });
        }
      }
      const oldCell = oldCells[oc + 1]!;
      const newCell = newCells[tc + 1]!;
      if (oldCell.text !== newCell.text) {
        const local =
          caretInLine !== undefined && caretInLine >= newCell.at && caretInLine <= newCell.at + newCell.text.length
            ? caretInLine - newCell.at
            : undefined;
        edits.push(...within(oldCell.at, oldCell.text, newCell.text, budget, local, preferBody));
      }
    } else {
      const hasDel = delStart < oldN;
      const hasIns = insStart < targetN;
      const closeChanged = oldRow.closed !== targetRow.closed;
      if (hasDel && !hasIns && oldRow.closed && targetRow.closed) {
        edits.push(...deleteKeepingSurvivingPipe(remote, oldCells, delStart, oldN, true, keptLine.to, "", false));
      } else if (hasDel && !hasIns && !oldRow.closed && targetRow.closed) {
        edits.push(...deleteKeepingSurvivingPipe(remote, oldCells, delStart, oldN, false, keptLine.to, targetRow.trailing, false));
      } else if ((hasDel || midCount > 0) && hasIns && oldRow.closed && targetRow.closed) {
        const closingPipe = oldCells[oldN]!.at + oldCells[oldN]!.text.length;
        const inserted = targetRow.cells.slice(insStart);
        const beforeCount = midCount > 0 ? midCount : 1;
        const beforePart = inserted.slice(0, beforeCount);
        const afterPart = inserted.slice(beforeCount);
        const leftPipe = hasDel ? oldCells[delStart + 1]!.at - 1 : -1;
        if (!posSurvived(remote, closingPipe)) {
          const from = hasDel ? leftPipe : closingPipe + 1;
          edits.push({ from, to: closingPipe + 1, insert: `${hasDel ? "|" : ""}${inserted.join("|")}|` });
        } else if (hasDel && !posSurvived(remote, leftPipe)) {
          if (midCount > 0) {
            edits.push({ from: leftPipe, to: closingPipe, insert: `|${beforePart.join("|")}` });
            if (afterPart.length > 0) {
              edits.push({ from: closingPipe + 1, to: closingPipe + 1, insert: `${afterPart.join("|")}|` });
            }
          } else {
            edits.push({ from: leftPipe, to: closingPipe, insert: "" });
            edits.push({ from: closingPipe + 1, to: closingPipe + 1, insert: `${inserted.join("|")}|` });
          }
        } else {
          if (hasDel) {
            edits.push({ from: oldCells[delStart + 1]!.at, to: closingPipe, insert: beforePart.join("|") });
          } else {
            edits.push({ from: closingPipe, to: closingPipe, insert: `|${beforePart.join("|")}` });
          }
          if (afterPart.length > 0) {
            edits.push({ from: closingPipe + 1, to: closingPipe + 1, insert: `${afterPart.join("|")}|` });
          }
        }
      } else if (hasDel || hasIns || closeChanged) {
        const closingPipe = oldCells[oldN]!.at + oldCells[oldN]!.text.length;
        const from = hasDel
          ? oldCells[delStart + 1]!.at - 1
          : oldRow.closed
            ? targetRow.closed
              ? closingPipe + 1
              : closingPipe
            : keptLine.to;
        const to = keptLine.to;
        const tailCells = hasIns ? targetRow.cells.slice(insStart).join("|") : "";
        let insert = "";
        if (hasDel) {
          insert = `${hasIns ? `|${tailCells}` : ""}${targetRow.closed ? `|${targetRow.trailing}` : ""}`;
        } else if (oldRow.closed && targetRow.closed) {
          insert = `${hasIns ? `${tailCells}|` : ""}${targetRow.trailing}`;
        } else if (oldRow.closed && !targetRow.closed) {
          insert = hasIns ? `|${tailCells}` : "";
        } else {
          insert = `${hasIns ? `|${tailCells}` : ""}${targetRow.closed ? `|${targetRow.trailing}` : ""}`;
        }
        if (from !== to || insert !== "") edits.push({ from, to, insert });
      }
    }
    [prevOc, prevTc] = [oc, tc];
  }

  const merged: Splice[] = [];
  for (const edit of edits) {
    const prev = merged.at(-1);
    if (prev !== undefined && prev.to === edit.from && (prev.from === prev.to || edit.from === edit.to)) {
      merged[merged.length - 1] = { from: prev.from, to: edit.to, insert: prev.insert + edit.insert };
    } else {
      merged.push(edit);
    }
  }

  let built = "";
  let done = keptLine.from;
  let valid = true;
  for (const edit of merged) {
    if (edit.from < done || edit.to < edit.from || edit.to > keptLine.to) {
      valid = false;
      break;
    }
    built += keptLine.text.slice(done - keptLine.from, edit.from - keptLine.from) + edit.insert;
    done = edit.to;
  }
  built += keptLine.text.slice(done - keptLine.from);
  return valid && built === targetText ? merged : within(keptLine.from, keptLine.text, targetText, budget, caretInLine, preferBody);
}

export function buildDirectMine(
  kept: Text,
  keptAfter: Text,
  plans: readonly MatchedTablePlan[],
  remote: ChangeSet,
  roomDoc: Text,
  budget: Budget,
  caretOnKeptAfter: number | undefined,
  preferBody: boolean,
): ChangeSet | null {
  const edits: Splice[] = [];
  let kCursor = 1;
  let eCursor = 1;

  for (const plan of plans) {
    const { kTable, eTable, rowPairs, origOldCols, midBeforePipe, reverted } = plan;
    if (kCursor < kTable.first || eCursor < eTable.first) {
      edits.push(...narrowedSpanSplices(kept, keptAfter, kCursor, kTable.first - 1, eCursor, eTable.first - 1, budget, caretOnKeptAfter, preferBody));
    }
    if (!reverted) {
      let [prevO, prevE] = [-1, -1];
      for (let k = 0; k <= rowPairs.length; k++) {
        const isEnd = k === rowPairs.length;
        const [oRow, eRow] = isEnd ? [kTable.rows.length, eTable.rows.length] : rowPairs[k]!;
        const delStart = kTable.first + prevO + 1;
        const delEnd = kTable.first + oRow;
        const insStart = eTable.first + prevE + 1;
        const insEnd = eTable.first + eRow;
        if (delStart < delEnd || insStart < insEnd) {
          const insLines: string[] = [];
          for (let n = insStart; n < insEnd; n++) insLines.push(keptAfter.line(n).text);
          if (delEnd <= kept.lines) {
            edits.push({
              from: kept.line(delStart).from,
              to: kept.line(delEnd).from,
              insert: insLines.map((l) => `${l}\n`).join(""),
            });
          } else if (delStart > kept.lines) {
            edits.push({
              from: kept.length,
              to: kept.length,
              insert: insLines.map((l) => `\n${l}`).join(""),
            });
          } else {
            const from = insLines.length === 0 && delStart > 1 ? kept.line(delStart - 1).to : kept.line(delStart).from;
            edits.push({ from, to: kept.length, insert: insLines.join("\n") });
          }
        }
        if (!isEnd) {
          const keptLine = kept.line(kTable.first + oRow);
          const afterLine = keptAfter.line(eTable.first + eRow);
          const localCaret =
            caretOnKeptAfter !== undefined && caretOnKeptAfter >= afterLine.from && caretOnKeptAfter <= afterLine.to
              ? caretOnKeptAfter - afterLine.from
              : undefined;
          const cols = origOldCols.get(eRow);
          if (cols !== undefined) {
            edits.push(...columnAwareRowSplices(keptLine, afterLine.text, kTable.rows[oRow]!, cols, remote, roomDoc, budget, localCaret, preferBody, midBeforePipe.get(eRow) ?? 0));
          } else {
            edits.push(...within(keptLine.from, keptLine.text, afterLine.text, budget, localCaret, preferBody));
          }
        }
        [prevO, prevE] = [oRow, eRow];
      }
    }
    kCursor = kTable.last + 1;
    eCursor = eTable.last + 1;
  }

  if (kCursor <= kept.lines || eCursor <= keptAfter.lines) {
    edits.push(...narrowedSpanSplices(kept, keptAfter, kCursor, kept.lines, eCursor, keptAfter.lines, budget, caretOnKeptAfter, preferBody));
  }

  try {
    return ChangeSet.of(edits, kept.length);
  } catch {
    return null;
  }
}
