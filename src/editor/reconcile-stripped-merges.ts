import { ChangeSet, type Line as DocLine, type Text } from "@codemirror/state";
import { cellsOf, DASHES, isUnescapedPipe, parseRow, PLAIN_DASHES } from "./narrow";
import { posSurvived } from "./reconcile-stripped-helpers";
import { isTableLine } from "./table-focus";

export interface RoomCellEdit {
  readonly col: number;
  readonly at?: number;
  readonly value: string;
  readonly oldVal?: string;
}

export interface RoomColInsert {
  readonly beforeCol: number;
  readonly at?: number;
  readonly cells: readonly string[];
}

export interface RoomDividerAlign {
  readonly at: number;
  readonly left: boolean;
  readonly right: boolean;
  readonly fromThreeWay?: boolean;
}

export interface RoomRowMerge {
  readonly roomLineFrom: number;
  readonly isDivider: boolean;
  readonly dividerAligns?: readonly RoomDividerAlign[];
  readonly deleteCellAts?: readonly number[];
  readonly postBaseAt?: number;
  readonly baseCols?: number;
  readonly cells: readonly RoomCellEdit[];
  readonly inserts: readonly RoomColInsert[];
  readonly extraCells?: readonly string[];
}

export function survivingRoomLine(remote: ChangeSet, keptLine: DocLine, roomDoc: Text): DocLine | null {
  let atB = -1;
  remote.iterGaps((fromA, fromB, len) => {
    if (atB >= 0) return;
    if (fromA < keptLine.to && fromA + len > keptLine.from) {
      const startInLine = Math.max(fromA, keptLine.from);
      atB = fromB + (startInLine - fromA);
    }
  });
  if (atB < 0) return null;
  const line = roomDoc.lineAt(atB);
  return isTableLine(line.text) ? line : null;
}

export function parseDividerAlign(val: string): { readonly left: boolean; readonly right: boolean } {
  const trimmed = val.trim();
  const firstDash = trimmed.indexOf("-");
  const lastDash = trimmed.lastIndexOf("-");
  if (firstDash < 0) {
    const colons = (trimmed.match(/:/g) ?? []).length;
    return { left: colons >= 1, right: colons >= 2 };
  }
  let left = false;
  let right = false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== ":") continue;
    let runStart = i;
    while (runStart > 0 && trimmed[runStart - 1] === ":") runStart--;
    if (runStart < firstDash) left = true;
    else if (i > lastDash) right = true;
    else if (/\s/.test(trimmed[runStart - 1]!)) left = true;
    else right = true;
  }
  return { left, right };
}

function sanitizeDividerCell(val: string, align?: RoomDividerAlign): string {
  const trimmed = val.trim();
  const dashes = Math.max(3, (trimmed.match(/-/g) ?? []).length);
  const valAlign = parseDividerAlign(trimmed);
  const left = align?.fromThreeWay === true ? align.left : (align?.left ?? false) || valAlign.left;
  const right = align?.fromThreeWay === true ? align.right : (align?.right ?? false) || valAlign.right;
  return `${left ? ":" : ""}${"-".repeat(dashes)}${right ? ":" : ""}`;
}

function mergeDividerText(roomVal: string, mineVal: string, align?: RoomDividerAlign): string {
  const cleanRoom = roomVal !== "" && !DASHES.test(roomVal) && /^[-:\s]+$/.test(roomVal) ? sanitizeDividerCell(roomVal, align) : roomVal;
  if (align?.fromThreeWay === true) {
    const dashes = Math.max(3, cleanRoom.replace(/[^-]/g, "").length, mineVal.replace(/[^-]/g, "").length);
    return `${align.left ? ":" : ""}${"-".repeat(dashes)}${align.right ? ":" : ""}`;
  }
  if (PLAIN_DASHES.test(cleanRoom)) return mineVal;
  const left = cleanRoom.startsWith(":") || mineVal.startsWith(":");
  const right = cleanRoom.endsWith(":") || mineVal.endsWith(":");
  const dashes = Math.max(3, cleanRoom.replace(/[^-]/g, "").length, mineVal.replace(/[^-]/g, "").length);
  return `${left ? ":" : ""}${"-".repeat(dashes)}${right ? ":" : ""}`;
}

export function cellIndexAt(cells: ReadonlyArray<{ readonly at: number; readonly text: string }>, count: number, pos: number): number {
  for (let i = 0; i < count; i++) {
    const cell = cells[i + 1]!;
    if (pos >= cell.at && pos <= cell.at + cell.text.length) return i;
  }
  return -1;
}

export function survivingCellPos(
  remote: ChangeSet,
  cell: { readonly at: number; readonly text: string },
  isClosed: boolean,
  allowUnclosedRight = false,
  contentOnly = false,
): number {
  const start = cell.at;
  const end = cell.at + cell.text.length;
  const trimmed = cell.text.trim();
  const contentStart = trimmed === "" ? start : start + (cell.text.length - cell.text.trimStart().length);
  const contentEnd = trimmed === "" ? end : start + cell.text.trimEnd().length;
  let contentHit = -1;
  let cellHit = -1;
  let leftPipeAt = -1;
  let rightPipeAt = -1;
  remote.iterGaps((fromA, fromB, len) => {
    const toA = fromA + len;
    if (leftPipeAt < 0 && start - 1 >= fromA && start - 1 < toA) leftPipeAt = fromB + (start - 1 - fromA);
    if (isClosed && rightPipeAt < 0 && end >= fromA && end < toA) rightPipeAt = fromB + (end - fromA);
    if (contentHit < 0 && trimmed !== "" && fromA < contentEnd && toA > contentStart) {
      const hitA = Math.max(fromA, contentStart);
      contentHit = fromB + (hitA - fromA);
    }
    if (cellHit < 0 && fromA < end && toA > start) {
      const hitA = Math.max(fromA, start);
      cellHit = fromB + (hitA - fromA);
    }
  });
  if (contentOnly && isClosed && (leftPipeAt < 0 || rightPipeAt < 0)) return -1;
  if (contentHit >= 0) return contentHit;
  if (contentOnly && !isClosed) return -1;
  if (allowUnclosedRight && leftPipeAt >= 0 && cellHit >= 0) return cellHit;
  if (isClosed && (leftPipeAt < 0 || rightPipeAt < 0)) return -1;
  if (!isClosed && leftPipeAt < 0) return -1;
  if (cellHit >= 0) return cellHit;
  if (isClosed && leftPipeAt >= 0 && rightPipeAt > leftPipeAt) return leftPipeAt + 1;
  if (!isClosed && leftPipeAt >= 0) return leftPipeAt + 1;
  return -1;
}

export function cellTouchedByRemote(remote: ChangeSet, start: number, end: number): boolean {
  let touched = false;
  remote.iterChanges((fromA, toA) => {
    if (touched) return;
    if (fromA === toA ? fromA > start && fromA <= end : toA > start && fromA < end) touched = true;
  });
  return touched;
}

export function unescapedPipes(fullText: string, from = 0, to = fullText.length): number[] {
  const pipes: number[] = [];
  for (let i = from; i < to; i++) {
    if (isUnescapedPipe(fullText, i)) pipes.push(i - from);
  }
  return pipes;
}

export function iterLeftPipeInserts(
  remote: ChangeSet,
  roomLine: DocLine,
  keptLine: DocLine,
  leftPipe: number,
  end: number,
  cb: (fromA: number, slice: { readonly text: string; readonly atB: number }) => void,
): void {
  if (!posSurvived(remote, leftPipe) || posSurvived(remote, end)) return;
  remote.iterChanges((fromA, toA, fromB, toB, ins) => {
    if (
      fromA !== toA ||
      fromA > leftPipe ||
      fromA < keptLine.from ||
      keptLine.text.slice(fromA - keptLine.from, leftPipe - keptLine.from).trim() !== ""
    ) {
      return;
    }
    const slice = roomLineSlice(roomLine, fromB, toB, ins);
    if (slice !== null) cb(fromA, slice);
  });
}

function firstNonSpaceSurvived(remote: ChangeSet, keptLine: DocLine, fromPos: number): number {
  let firstNonSpace = keptLine.to;
  remote.iterGaps((fromA, _fromB, len) => {
    if (firstNonSpace < keptLine.to) return;
    const gStart = Math.max(fromA, fromPos);
    const gEnd = Math.min(fromA + len, keptLine.to);
    for (let p = gStart; p < gEnd; p++) {
      if (keptLine.text[p - keptLine.from] !== " ") {
        firstNonSpace = p;
        return;
      }
    }
  });
  return firstNonSpace;
}

function lastNonSpaceSurvivedBefore(remote: ChangeSet, keptLine: DocLine, beforePos: number): number {
  let lastNonSpace = keptLine.from - 1;
  remote.iterGaps((fromA, _fromB, len) => {
    const gStart = Math.max(fromA, keptLine.from);
    const gEnd = Math.min(fromA + len, beforePos);
    for (let p = gEnd - 1; p >= gStart; p--) {
      if (keptLine.text[p - keptLine.from] !== " ") {
        if (p > lastNonSpace) lastNonSpace = p;
        return;
      }
    }
  });
  return lastNonSpace;
}

function surroundingSurvivingPipes(remote: ChangeSet, keptLine: DocLine, leftPos: number, rightPos: number): readonly [number, number] {
  let lastPipe = keptLine.from - 1;
  let nextPipe = keptLine.to;
  remote.iterGaps((fromA, _fromB, len) => {
    const gStart = Math.max(fromA, keptLine.from);
    const gEnd = Math.min(fromA + len, keptLine.to);
    for (let p = gStart; p < gEnd; p++) {
      if (!isUnescapedPipe(keptLine.text, p - keptLine.from)) continue;
      if (p < leftPos && p > lastPipe) lastPipe = p;
      else if (p >= rightPos && p < nextPipe) nextPipe = p;
    }
  });
  return [lastPipe, nextPipe];
}

function roomLineSlice(
  roomLine: DocLine,
  fromB: number,
  toB: number,
  ins: Text,
): { readonly text: string; readonly atB: number } | null {
  const start = Math.max(fromB, roomLine.from);
  const end = Math.min(toB, roomLine.to);
  if (end <= start) return null;
  return { text: ins.sliceString(start - fromB, end - fromB), atB: start };
}

function pickCandidatePos(
  candidates: readonly number[],
  preferredRoomCol?: number,
  roomCells?: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  roomCellCount?: number,
  fallbackToFirst = false,
  avoidRoomCols?: ReadonlySet<number>,
): number {
  if (candidates.length === 0) return -1;
  const allowed = (cand: number): boolean => {
    if (avoidRoomCols === undefined || roomCells === undefined || roomCellCount === undefined) return true;
    const rc = cellIndexAt(roomCells, roomCellCount, cand);
    return rc >= 0 && !avoidRoomCols.has(rc);
  };
  if (preferredRoomCol === undefined || roomCells === undefined || roomCellCount === undefined) {
    for (const cand of candidates) {
      if (allowed(cand)) return cand;
    }
    return -1;
  }
  for (const cand of candidates) {
    if (cellIndexAt(roomCells, roomCellCount, cand) === preferredRoomCol && allowed(cand)) return cand;
  }
  if (!fallbackToFirst) return -1;
  for (const cand of candidates) {
    if (allowed(cand)) return cand;
  }
  return -1;
}

export function retypedCellPos(
  remote: ChangeSet,
  roomLine: DocLine,
  keptLine: DocLine,
  cell: { readonly at: number; readonly text: string },
  pattern: RegExp,
  preferredRoomCol?: number,
  roomCells?: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  roomCellCount?: number,
  noShrink = false,
  allowBlank = false,
  fallbackToFirst = false,
  avoidRoomCols?: ReadonlySet<number>,
): number {
  const leftPipe = cell.at - 1;
  const end = cell.at + cell.text.length;
  const candidates: number[] = [];
  const hasPreferred = preferredRoomCol !== undefined && roomCells !== undefined && roomCellCount !== undefined;
  const pipesNotShrunk = (fromA: number, toA: number, slice: { readonly text: string; readonly atB: number }): boolean => {
    if (!noShrink) return true;
    const delFrom = Math.max(fromA, keptLine.from) - keptLine.from;
    const delTo = Math.min(toA, keptLine.to) - keptLine.from;
    const deletedPipes = delTo > delFrom ? unescapedPipes(keptLine.text, delFrom, delTo).length : 0;
    const insFrom = slice.atB - roomLine.from;
    return unescapedPipes(roomLine.text, insFrom, insFrom + slice.text.length).length >= deletedPipes;
  };
  const pipeBefore = (idx: number): boolean => {
    let p = idx - 1;
    while (p >= 0 && roomLine.text[p] === " ") p--;
    return p >= 0 && isUnescapedPipe(roomLine.text, p);
  };
  const pipeAfter = (idx: number): boolean => {
    let p = idx;
    while (p < roomLine.text.length && roomLine.text[p] === " ") p++;
    return p < roomLine.text.length && isUnescapedPipe(roomLine.text, p);
  };
  const collectSegments = (
    slice: { readonly text: string; readonly atB: number },
    startPipeCount = 0,
    firstOnly = false,
  ) => {
    const insFrom = slice.atB - roomLine.from;
    const pipes = unescapedPipes(roomLine.text, insFrom, insFrom + slice.text.length);
    if (startPipeCount > pipes.length) return;
    const firstK = startPipeCount;
    const lastK = firstOnly ? firstK : pipes.length;
    let segStart = firstK > 0 ? pipes[firstK - 1]! + 1 : 0;
    for (let k = firstK; k <= lastK; k++) {
      const segEnd = k < pipes.length ? pipes[k]! : slice.text.length;
      const hasClosingPipe = k < pipes.length || pipeAfter(insFrom + segEnd);
      const seg = slice.text.slice(segStart, segEnd);
      const isBlankCell = allowBlank && hasClosingPipe && pipeBefore(insFrom + segStart);
      if (pattern.test(seg) || isBlankCell) candidates.push(slice.atB + segStart);
      segStart = segEnd + 1;
    }
  };
  if (posSurvived(remote, leftPipe)) {
    remote.iterChanges((fromA, toA, fromB, toB, ins) => {
      if (fromA === toA ? fromA < cell.at || fromA > end : toA <= cell.at || fromA >= end) return;
      const slice = roomLineSlice(roomLine, fromB, toB, ins);
      if (slice === null || !pipesNotShrunk(fromA, toA, slice)) return;
      collectSegments(slice, 0, !hasPreferred);
    });
    if (candidates.length === 0 && !posSurvived(remote, end)) {
      const firstNonSpace = firstNonSpaceSurvived(remote, keptLine, cell.at);
      remote.iterChanges((fromA, toA, fromB, toB, ins) => {
        if ((!hasPreferred && candidates.length > 0) || fromA < end || fromA > firstNonSpace) return;
        const slice = roomLineSlice(roomLine, fromB, toB, ins);
        if (slice === null || slice.text.startsWith("|") || !pipesNotShrunk(cell.at, toA, slice)) return;
        collectSegments(slice, 0, !hasPreferred);
      });
    }
    if (candidates.length === 0) {
      iterLeftPipeInserts(remote, roomLine, keptLine, leftPipe, end, (fromA, slice) => {
        if (pipesNotShrunk(fromA, end, slice)) collectSegments(slice, 1, false);
      });
    }
    return pickCandidatePos(candidates, preferredRoomCol, roomCells, roomCellCount, fallbackToFirst, avoidRoomCols);
  }
  let leftHunkFromA = -1;
  remote.iterChanges((fromA, toA) => {
    if (leftHunkFromA < 0 && fromA <= leftPipe && toA > leftPipe) leftHunkFromA = fromA;
  });
  if (leftHunkFromA < 0) return -1;
  if (hasPreferred) {
    const [lastPipe, nextPipe] = surroundingSurvivingPipes(remote, keptLine, leftPipe, end);
    const spanLo = Math.min(leftHunkFromA, lastPipe + 1);
    remote.iterChanges((fromA, toA, fromB, toB, ins) => {
      if (fromA === toA ? fromA < spanLo || fromA > nextPipe : toA <= spanLo || fromA >= nextPipe) return;
      const slice = roomLineSlice(roomLine, fromB, toB, ins);
      if (slice === null) return;
      if (fromA >= end && slice.text.startsWith("|")) return;
      if (!pipesNotShrunk(fromA, toA, slice)) return;
      collectSegments(slice, 0, false);
    });
    return pickCandidatePos(candidates, preferredRoomCol, roomCells, roomCellCount, fallbackToFirst, avoidRoomCols);
  }
  const firstNonSpace = firstNonSpaceSurvived(remote, keptLine, leftPipe);
  if (firstNonSpace < end) return -1;
  const lastNonSpace = lastNonSpaceSurvivedBefore(remote, keptLine, leftHunkFromA);
  let spanFromA = leftHunkFromA;
  remote.iterChanges((fromA, toA) => {
    if (toA > lastNonSpace && fromA < spanFromA) spanFromA = fromA;
  });
  const preStart = Math.max(spanFromA, keptLine.from) - keptLine.from;
  const preEnd = Math.max(preStart, leftPipe - keptLine.from);
  const startPipeCount = unescapedPipes(keptLine.text, preStart, preEnd).length + 1;
  remote.iterChanges((fromA, toA, fromB, toB, ins) => {
    if (fromA === toA ? fromA < spanFromA || fromA > firstNonSpace : toA <= spanFromA || fromA > firstNonSpace) return;
    const slice = roomLineSlice(roomLine, fromB, toB, ins);
    if (slice === null) return;
    if (fromA >= end && slice.text.startsWith("|")) return;
    if (!pipesNotShrunk(spanFromA, toA, slice)) return;
    collectSegments(slice, startPipeCount, false);
  });
  return pickCandidatePos(candidates, preferredRoomCol, roomCells, roomCellCount, fallbackToFirst, avoidRoomCols);
}

export function applyRoomCellMerges(midDoc: Text, baseOwn: ChangeSet, merges: readonly RoomRowMerge[]): ChangeSet {
  if (merges.length === 0) return ChangeSet.empty(midDoc.length);
  const specs: Array<{ from: number; to: number; insert: string }> = [];
  for (const merge of merges) {
    const midLine = midDoc.lineAt(baseOwn.mapPos(merge.roomLineFrom, 1));
    if (!isTableLine(midLine.text)) continue;
    const midRow = parseRow(midLine.text);
    if (midRow === null) continue;
    const cells = cellsOf({ text: midLine.text, at: midLine.from, row: true });
    const delSet = new Set<number>();
    if (merge.deleteCellAts !== undefined) {
      for (const at of merge.deleteCellAts) {
        const dc = cellIndexAt(cells, midRow.cells.length, baseOwn.mapPos(at, 1));
        if (dc >= 0) delSet.add(dc);
      }
    }
    const delCols = [...delSet].sort((a, b) => a - b);
    const baseCols = merge.baseCols ?? 0;
    let postBaseStart = midRow.cells.length;
    if (merge.postBaseAt !== undefined) {
      const c = cellIndexAt(cells, midRow.cells.length, baseOwn.mapPos(merge.postBaseAt, 1));
      postBaseStart = c >= 0 ? c : midRow.cells.length;
    }
    const mapCol = (col: number): number => {
      if (merge.baseCols === undefined && delCols.length === 0) return col;
      if (col >= baseCols) return postBaseStart + (col - baseCols);
      let seen = 0;
      for (let i = 0; i < midRow.cells.length; i++) {
        if (delSet.has(i)) continue;
        if (seen === col) return i;
        seen++;
      }
      return midRow.cells.length;
    };

    const prefixBefore = new Map<number, string>();
    let tailInsert = "";
    for (const ins of merge.inserts) {
      const piece = `${ins.cells.join("|")}|`;
      const rawBeforeCol =
        ins.at !== undefined
          ? cellIndexAt(cells, midRow.cells.length, baseOwn.mapPos(ins.at, 1))
          : mapCol(ins.beforeCol);
      if (rawBeforeCol >= 0 && rawBeforeCol < midRow.cells.length) {
        prefixBefore.set(rawBeforeCol, `${prefixBefore.get(rawBeforeCol) ?? ""}${piece}`);
      } else {
        tailInsert += piece;
      }
    }

    let appendedAtTail = false;
    const tailExtra = merge.extraCells !== undefined ? `${merge.extraCells.join("|")}|` : "";
    const tailOut = `${tailInsert}${tailExtra}`;

    if (delCols.length > 0) {
      if (delCols.length === midRow.cells.length) {
        const cell0 = cells[1]!;
        const closingPipe = cells[midRow.cells.length]!.at + cells[midRow.cells.length]!.text.length;
        if (tailOut !== "") {
          specs.push({ from: cell0.at, to: midRow.closed ? closingPipe + 1 : midLine.to, insert: tailOut });
        } else {
          const blank = merge.isDivider ? " --- " : "  ";
          if (midRow.closed) {
            specs.push({ from: cell0.at, to: closingPipe, insert: blank });
          } else {
            specs.push({ from: cell0.at, to: midLine.to, insert: `${blank}|` });
          }
        }
        continue;
      }
      for (let i = 0; i < delCols.length; ) {
        const runStart = delCols[i]!;
        let runEnd = runStart;
        while (i + 1 < delCols.length && delCols[i + 1] === runEnd + 1) {
          i++;
          runEnd = delCols[i]!;
        }
        i++;
        if (runEnd < midRow.cells.length - 1) {
          specs.push({ from: cells[runStart + 1]!.at, to: cells[runEnd + 2]!.at, insert: "" });
        } else if (midRow.closed) {
          const closingPipe = cells[midRow.cells.length]!.at + cells[midRow.cells.length]!.text.length;
          specs.push({ from: cells[runStart + 1]!.at, to: closingPipe + 1, insert: "" });
        } else {
          specs.push({ from: cells[runStart + 1]!.at, to: midLine.to, insert: tailOut });
          if (tailOut !== "") appendedAtTail = true;
        }
      }
    }

    const dividerAlignMap = new Map<number, RoomDividerAlign>();
    if (merge.dividerAligns !== undefined) {
      for (const a of merge.dividerAligns) {
        const dc = cellIndexAt(cells, midRow.cells.length, baseOwn.mapPos(a.at, 1));
        if (dc >= 0) dividerAlignMap.set(dc, a);
      }
    }

    const editedCols = new Set<number>();
    for (const { col, at: cellAt, value, oldVal } of merge.cells) {
      const rawCol =
        cellAt !== undefined
          ? cellIndexAt(cells, midRow.cells.length, baseOwn.mapPos(cellAt, 1))
          : mapCol(col);
      if (rawCol < 0 || delSet.has(rawCol) || editedCols.has(rawCol)) continue;
      const targetCell = cells[rawCol + 1];
      if (targetCell === undefined) continue;
      editedCols.add(rawCol);
      const pre = prefixBefore.get(rawCol) ?? "";
      prefixBefore.delete(rawCol);
      const roomVal = targetCell.text.trim();
      const isUnclosedTail = !midRow.closed && rawCol === midRow.cells.length - 1;
      const suffix = isUnclosedTail && tailOut !== "" ? ` |${tailOut}` : isUnclosedTail ? (roomVal === "" ? " |" : " ") : " ";
      if (merge.isDivider && DASHES.test(value) && (roomVal === "" || DASHES.test(roomVal) || /^[-:\s]+$/.test(roomVal))) {
        const merged = roomVal === "" ? value : mergeDividerText(roomVal, value, dividerAlignMap.get(rawCol));
        const replacement = ` ${merged}${suffix}`;
        if (pre !== "" || targetCell.text !== replacement || (isUnclosedTail && tailOut !== "")) {
          specs.push({ from: targetCell.at, to: targetCell.at + targetCell.text.length, insert: `${pre}${replacement}` });
          if (isUnclosedTail && tailOut !== "") appendedAtTail = true;
        }
        continue;
      }
      if (roomVal === "" || (oldVal !== undefined && roomVal === oldVal)) {
        const replacement = ` ${value}${suffix}`;
        if (pre !== "" || targetCell.text !== replacement || (isUnclosedTail && tailOut !== "")) {
          specs.push({ from: targetCell.at, to: targetCell.at + targetCell.text.length, insert: `${pre}${replacement}` });
          if (isUnclosedTail && tailOut !== "") appendedAtTail = true;
        }
      } else if (roomVal !== value) {
        const at = targetCell.at + targetCell.text.trimEnd().length;
        const delta = oldVal !== undefined && value.startsWith(oldVal) && roomVal.startsWith(oldVal) ? value.slice(oldVal.length) : ` ${value}`;
        if (pre !== "" && at > targetCell.at) {
          specs.push({ from: targetCell.at, to: targetCell.at, insert: pre });
        }
        const leadPre = at === targetCell.at ? pre : "";
        if (leadPre !== "" || delta !== "" || (isUnclosedTail && tailOut !== "")) {
          if (isUnclosedTail && tailOut !== "") {
            specs.push({ from: at, to: midLine.to, insert: `${leadPre}${delta} |${tailOut}` });
            appendedAtTail = true;
          } else {
            specs.push({ from: at, to: at, insert: `${leadPre}${delta}` });
          }
        }
      } else if (pre !== "") {
        specs.push({ from: targetCell.at, to: targetCell.at, insert: pre });
      }
    }

    if (merge.isDivider) {
      for (let c = 0; c < midRow.cells.length; c++) {
        if (delSet.has(c) || editedCols.has(c)) continue;
        const targetCell = cells[c + 1];
        if (targetCell === undefined) continue;
        const val = targetCell.text.trim();
        if (val !== "" && !DASHES.test(val) && /^[-:\s]+$/.test(val)) {
          const pre = prefixBefore.get(c) ?? "";
          prefixBefore.delete(c);
          const isUnclosedTail = !midRow.closed && c === midRow.cells.length - 1;
          const suffix = isUnclosedTail && tailOut !== "" ? ` |${tailOut}` : " ";
          specs.push({
            from: targetCell.at,
            to: targetCell.at + targetCell.text.length,
            insert: `${pre} ${sanitizeDividerCell(val, dividerAlignMap.get(c))}${suffix}`,
          });
          if (isUnclosedTail && tailOut !== "") appendedAtTail = true;
        }
      }
    }

    for (const [beforeCol, pre] of prefixBefore) {
      const targetCell = cells[beforeCol + 1];
      if (targetCell !== undefined) {
        specs.push({ from: targetCell.at, to: targetCell.at, insert: pre });
      }
    }

    if (tailOut !== "" && !appendedAtTail) {
      const sep = midRow.closed ? "" : midLine.text.endsWith(" ") ? "|" : " |";
      specs.push({ from: midLine.to, to: midLine.to, insert: `${sep}${tailOut}` });
    }
  }
  return ChangeSet.of(specs, midDoc.length);
}
