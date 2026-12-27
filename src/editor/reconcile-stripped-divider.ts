import type { ChangeSet, Line as DocLine } from "@codemirror/state";
import { DASHES, type ParsedRow, PLAIN_DASHES } from "./narrow";
import { maxWeightMonotone, posSurvived } from "./reconcile-stripped-helpers";
import {
  cellIndexAt,
  parseDividerAlign,
  retypedCellPos,
  type RoomDividerAlign,
  survivingCellPos,
  unescapedPipes,
} from "./reconcile-stripped-merges";

function remoteDividerAlign(
  remote: ChangeSet,
  keptLine: DocLine,
  cell: { readonly at: number; readonly text: string },
  roomCell: { readonly at: number; readonly text: string },
  oAlign: { readonly left: boolean; readonly right: boolean },
  rv: string,
): { readonly left: boolean; readonly right: boolean } {
  const cellEnd = cell.at + cell.text.length;
  const roomEnd = roomCell.at + roomCell.text.length;
  const firstDashOffset = cell.text.indexOf("-");
  const lastDashOffset = cell.text.lastIndexOf("-");
  const keptFirstDash = firstDashOffset >= 0 ? cell.at + firstDashOffset : -1;
  const keptLastDash = lastDashOffset >= 0 ? cell.at + lastDashOffset : -1;
  let ocFirstDashB = Number.POSITIVE_INFINITY;
  let ocLastDashB = -1;
  const survived = { left: false, right: false };
  remote.iterGaps((fromA, fromB, len) => {
    const gStart = Math.max(fromA, cell.at);
    const gEnd = Math.min(fromA + len, cellEnd);
    for (let p = gStart; p < gEnd; p++) {
      const pB = fromB + (p - fromA);
      if (pB < roomCell.at || pB >= roomEnd) continue;
      const ch = keptLine.text[p - keptLine.from];
      if (ch === "-") {
        if (pB < ocFirstDashB) ocFirstDashB = pB;
        if (pB > ocLastDashB) ocLastDashB = pB;
      } else if (ch === ":") {
        if (keptFirstDash >= 0 && p < keptFirstDash) survived.left = true;
        if (keptLastDash >= 0 && p > keptLastDash) survived.right = true;
      }
    }
  });
  let left = oAlign.left && survived.left;
  let right = oAlign.right && survived.right;
  const roomFirstDashOffset = roomCell.text.indexOf("-");
  const roomLastDashOffset = roomCell.text.lastIndexOf("-");
  const roomFirstDashB = roomFirstDashOffset >= 0 ? roomCell.at + roomFirstDashOffset : -1;
  const roomLastDashB = roomLastDashOffset >= 0 ? roomCell.at + roomLastDashOffset : -1;
  remote.iterChanges((_fromA, _toA, fromB, toB, ins) => {
    const iFrom = Math.max(fromB, roomCell.at);
    const iTo = Math.min(toB, roomEnd);
    if (iTo <= iFrom) return;
    const seg = ins.sliceString(iFrom - fromB, iTo - fromB);
    if (!seg.includes(":")) return;
    if (seg.includes("-")) {
      const segAlign = parseDividerAlign(seg);
      if (segAlign.left) left = true;
      if (segAlign.right) right = true;
      return;
    }
    for (let k = 0; k < seg.length; k++) {
      if (seg[k] !== ":") continue;
      const posB = iFrom + k;
      if (ocLastDashB >= 0) {
        if (posB < ocFirstDashB) left = true;
        else right = true;
      } else if (roomFirstDashB >= 0 && posB < roomFirstDashB) {
        left = true;
      } else if (roomLastDashB >= 0 && posB > roomLastDashB) {
        right = true;
      } else {
        const parsed = parseDividerAlign(rv);
        if (parsed.left) left = true;
        if (parsed.right) right = true;
      }
    }
  });
  return { left, right };
}

export function computeDividerAligns(
  remote: ChangeSet,
  keptLine: DocLine,
  keptCells: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  o: ParsedRow,
  roomRow: ParsedRow,
  roomCells: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  basePrefixCells: readonly string[],
  basePrefixOrig: ReadonlyArray<number | null>,
  roomColPos: (oc: number) => number,
  headerDeletedCols?: ReadonlySet<number>,
  headerRoomColOf?: ReadonlyMap<number, number>,
): RoomDividerAlign[] {
  const entryByRc = new Map<number, { readonly rank: number; readonly align: RoomDividerAlign }>();
  for (let i = 0; i < basePrefixOrig.length; i++) {
    const oc = basePrefixOrig[i];
    if (oc === null || oc === undefined || oc >= o.cells.length) continue;
    const pos = roomColPos(oc);
    if (pos < 0) continue;
    const rc = cellIndexAt(roomCells, roomRow.cells.length, pos);
    if (rc < 0) continue;
    const ov = o.cells[oc]!.trim();
    const oAlign = DASHES.test(ov) ? parseDividerAlign(ov) : { left: false, right: false };
    const av = basePrefixCells[i]!.trim();
    const aAlign = DASHES.test(av) ? parseDividerAlign(av) : oAlign;
    const rv = roomRow.cells[rc]!.trim();
    let entry: RoomDividerAlign | null = null;
    if (DASHES.test(rv)) {
      const rAlign = parseDividerAlign(rv);
      if (oAlign.left || oAlign.right || aAlign.left || aAlign.right || rAlign.left || rAlign.right) {
        entry = {
          at: pos,
          left: aAlign.left !== oAlign.left ? aAlign.left : rAlign.left,
          right: aAlign.right !== oAlign.right ? aAlign.right : rAlign.right,
          fromThreeWay: true,
        };
      }
    } else if (rv !== "" && /^[-:\s]+$/.test(rv)) {
      const cell = keptCells[oc + 1];
      const roomCell = roomCells[rc + 1];
      const rAlign =
        cell !== undefined && roomCell !== undefined
          ? remoteDividerAlign(remote, keptLine, cell, roomCell, oAlign, rv)
          : oAlign;
      if (oAlign.left || oAlign.right || aAlign.left || aAlign.right || rAlign.left || rAlign.right) {
        entry = {
          at: pos,
          left: aAlign.left !== oAlign.left ? aAlign.left : rAlign.left,
          right: aAlign.right !== oAlign.right ? aAlign.right : rAlign.right,
          fromThreeWay: true,
        };
      }
    } else if (oAlign.left || oAlign.right || aAlign.left || aAlign.right) {
      entry = { at: pos, left: aAlign.left, right: aAlign.right, fromThreeWay: true };
    }
    if (entry !== null) {
      const exact = headerRoomColOf?.get(oc) === rc ? 2 : headerDeletedCols?.has(oc) ? 0 : 1;
      const changed = aAlign.left !== oAlign.left || aAlign.right !== oAlign.right ? 1 : 0;
      const rank = exact * 2 + changed;
      const prev = entryByRc.get(rc);
      if (prev === undefined || rank >= prev.rank) entryByRc.set(rc, { rank, align: entry });
    }
  }
  const out: RoomDividerAlign[] = [...entryByRc.values()].map((e) => e.align);
  for (let rc = 0; rc < roomRow.cells.length; rc++) {
    if (entryByRc.has(rc)) continue;
    const rv = roomRow.cells[rc]!.trim();
    if (rv === "" || !/^[-:\s]+$/.test(rv) || PLAIN_DASHES.test(rv)) continue;
    const rAlign = parseDividerAlign(rv);
    if (!rAlign.left && !rAlign.right) continue;
    const cell = roomCells[rc + 1];
    if (cell !== undefined) out.push({ at: cell.at, left: rAlign.left, right: rAlign.right });
  }
  return out;
}

interface AlignedDividerCols {
  readonly swappedOut: Set<number>;
  readonly keptSurvived: Set<number>;
}

export function resolveDividerRetypedCols(
  remote: ChangeSet,
  o: ParsedRow,
  roomLine: DocLine,
  keptLine: DocLine,
  keptCells: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  roomRow: ParsedRow,
  roomCells: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  headerDeletedCols: ReadonlySet<number>,
  headerRetypedPos: ReadonlyMap<number, number>,
  headerRoomColOf: ReadonlyMap<number, number>,
  effectiveOldN: number,
  basePrefixCells: readonly string[],
  basePrefixOrig: ReadonlyArray<number | null>,
): Map<number, number> {
  const retypedMap = new Map<number, number>();
  const localKeptOcs = new Set<number>();
  const localAlignedOcs = new Set<number>();
  for (let i = 0; i < basePrefixOrig.length; i++) {
    const oc = basePrefixOrig[i];
    if (oc === null || oc === undefined || oc >= effectiveOldN) continue;
    localKeptOcs.add(oc);
    const ov = o.cells[oc]!.trim();
    const av = basePrefixCells[i]!.trim();
    if (DASHES.test(av)) {
      const oAlign = DASHES.test(ov) ? parseDividerAlign(ov) : { left: false, right: false };
      const aAlign = parseDividerAlign(av);
      if (aAlign.left !== oAlign.left || aAlign.right !== oAlign.right) localAlignedOcs.add(oc);
    }
  }
  const claimedRcs = new Set<number>();
  const survivedRc = new Array<number>(effectiveOldN).fill(-1);
  for (let oc = 0; oc < effectiveOldN; oc++) {
    const cell = keptCells[oc + 1];
    if (cell === undefined) continue;
    const colDeleted = headerDeletedCols.has(oc);
    const pos = survivingCellPos(remote, cell, true, oc === effectiveOldN - 1 && !colDeleted, colDeleted);
    const rc = pos >= 0 ? cellIndexAt(roomCells, roomRow.cells.length, pos) : -1;
    if (rc >= 0 && headerRetypedPos.has(oc)) {
      const preferred = headerRoomColOf.get(oc);
      if (
        preferred !== undefined &&
        rc !== preferred &&
        retypedCellPos(remote, roomLine, keptLine, cell, /[-:]/, preferred, roomCells, roomRow.cells.length) >= 0
      ) {
        continue;
      }
    }
    survivedRc[oc] = rc;
    if (rc >= 0) claimedRcs.add(rc);
  }

  const anchors: Array<readonly [number, number]> = [[-1, -1]];
  for (let oc = 0; oc < effectiveOldN; oc++) {
    const rc = survivedRc[oc]!;
    if (rc >= 0 && rc > anchors.at(-1)![1]) anchors.push([oc, rc]);
  }
  anchors.push([effectiveOldN, roomRow.cells.length]);

  for (let g = 0; g + 1 < anchors.length; g++) {
    const [prevOc, prevRc] = anchors[g]!;
    const [nextOc, nextRc] = anchors[g + 1]!;
    const gapOcs: number[] = [];
    for (let oc = prevOc + 1; oc < nextOc; oc++) {
      if (survivedRc[oc]! < 0 && !headerDeletedCols.has(oc) && keptCells[oc + 1] !== undefined) {
        gapOcs.push(oc);
      }
    }
    const gapRcs: number[] = [];
    for (let rc = prevRc + 1; rc < nextRc; rc++) {
      if (!claimedRcs.has(rc)) gapRcs.push(rc);
    }
    if (gapOcs.length === 0 || gapRcs.length === 0) continue;
    const posGrid: number[][] = gapOcs.map((oc) => {
      const cell = keptCells[oc + 1]!;
      return gapRcs.map((rc) =>
        retypedCellPos(remote, roomLine, keptLine, cell, /[-:]/, rc, roomCells, roomRow.cells.length, false, false, false, claimedRcs),
      );
    });
    const matched = maxWeightMonotone(gapOcs.length, gapRcs.length, (i, j) => {
      if (posGrid[i]![j]! < 0) return 0;
      const oc = gapOcs[i]!;
      const rc = gapRcs[j]!;
      const preferred = headerRoomColOf.get(oc);
      const exactBonus = preferred === rc ? 100 : 0;
      const nearBonus = 50 - Math.min(40, Math.abs(rc - (preferred ?? oc)));
      return 1000 + exactBonus + nearBonus;
    });
    for (const [i, j] of matched) {
      const oc = gapOcs[i]!;
      const rc = gapRcs[j]!;
      retypedMap.set(oc, posGrid[i]![j]!);
      claimedRcs.add(rc);
    }
  }

  const mappedRcOf = (col: number): number => {
    const s = survivedRc[col]!;
    if (s >= 0) return s;
    const rPos = retypedMap.get(col);
    return rPos !== undefined ? cellIndexAt(roomCells, roomRow.cells.length, rPos) : -1;
  };
  const cellSplitByRemote = (col: number): boolean => {
    const cell = keptCells[col + 1];
    if (cell === undefined) return false;
    const cellEnd = cell.at + cell.text.length;
    let split = false;
    remote.iterChanges((fromA, toA, fromB, toB) => {
      if (split || fromA >= cellEnd || (fromA === toA ? fromA < cell.at : toA <= cell.at)) return;
      const iFrom = Math.max(fromB, roomLine.from);
      const iTo = Math.min(toB, roomLine.to);
      if (iTo <= iFrom) return;
      const insFrom = iFrom - roomLine.from;
      const insPipes = unescapedPipes(roomLine.text, insFrom, insFrom + (iTo - iFrom)).length;
      if (insPipes === 0) return;
      if (fromA >= cell.at) {
        split = true;
        return;
      }
      const dFrom = Math.max(fromA, cell.at - 1) - keptLine.from;
      const dTo = Math.min(toA, cellEnd + 1) - keptLine.from;
      const delPipes = dTo > dFrom ? unescapedPipes(keptLine.text, dFrom, dTo).length : 0;
      if (insPipes > delPipes) split = true;
    });
    return split;
  };

  for (let oc = 0; oc < effectiveOldN; ) {
    const rc = survivedRc[oc]!;
    if (
      rc < 0 ||
      headerDeletedCols.has(oc) ||
      !PLAIN_DASHES.test(o.cells[oc]!.trim()) ||
      !PLAIN_DASHES.test(roomRow.cells[rc]!.trim())
    ) {
      oc++;
      continue;
    }
    let runEnd = oc;
    while (
      runEnd + 1 < effectiveOldN &&
      survivedRc[runEnd + 1] === rc + (runEnd + 1 - oc) &&
      !headerDeletedCols.has(runEnd + 1) &&
      PLAIN_DASHES.test(o.cells[runEnd + 1]!.trim()) &&
      PLAIN_DASHES.test(roomRow.cells[rc + (runEnd + 1 - oc)]!.trim())
    ) {
      runEnd++;
    }
    const runLen = runEnd - oc + 1;
    let prevAnchorOc = -1;
    let prevAnchorRc = -1;
    for (let p = oc - 1; p >= 0; p--) {
      const prc = mappedRcOf(p);
      if (prc >= 0) {
        prevAnchorOc = p;
        prevAnchorRc = prc;
        break;
      }
    }
    let nextAnchorOc = effectiveOldN;
    let nextAnchorRc = roomRow.cells.length;
    for (let n = runEnd + 1; n < effectiveOldN; n++) {
      const nrc = mappedRcOf(n);
      if (nrc >= 0) {
        nextAnchorOc = n;
        nextAnchorRc = nrc;
        break;
      }
    }
    const unclaimedLeft: number[] = [];
    for (let r = prevAnchorRc + 1; r < rc; r++) {
      if (!claimedRcs.has(r)) unclaimedLeft.push(r);
    }
    if (prevAnchorOc === oc - 1 && cellSplitByRemote(prevAnchorOc)) {
      const unclaimedRight: number[] = [];
      for (let r = rc + runLen; r < nextAnchorRc; r++) {
        if (!claimedRcs.has(r)) unclaimedRight.push(r);
      }
      const goneRight: number[] = [];
      for (let g = runEnd + 1; g < nextAnchorOc; g++) {
        if (
          survivedRc[g]! < 0 &&
          !retypedMap.has(g) &&
          !headerDeletedCols.has(g) &&
          PLAIN_DASHES.test(o.cells[g]!.trim())
        ) {
          goneRight.push(g);
        } else {
          break;
        }
      }
      if (goneRight.length > unclaimedRight.length && unclaimedLeft.length > 0) {
        const shift = Math.min(unclaimedLeft.length, goneRight.length - unclaimedRight.length);
        const blockOcs: number[] = [];
        for (let k = oc; k <= runEnd; k++) blockOcs.push(k);
        for (let k = 0; k < shift; k++) blockOcs.push(goneRight[k]!);
        const blockRcs: number[] = [...unclaimedLeft.slice(unclaimedLeft.length - shift)];
        for (let k = 0; k < runLen; k++) blockRcs.push(rc + k);
        for (let k = 0; k < blockOcs.length; k++) {
          const targetCell = roomCells[blockRcs[k]! + 1];
          if (targetCell !== undefined) {
            retypedMap.set(blockOcs[k]!, targetCell.at);
            claimedRcs.add(blockRcs[k]!);
            survivedRc[blockOcs[k]!] = -1;
          }
        }
        oc = Math.max(runEnd + 1, goneRight[shift - 1]! + 1);
        continue;
      }
    }
    let segStart = oc;
    while (segStart > 0 && PLAIN_DASHES.test(o.cells[segStart - 1]!.trim())) segStart--;
    let segEnd = runEnd;
    while (segEnd + 1 < effectiveOldN && PLAIN_DASHES.test(o.cells[segEnd + 1]!.trim())) segEnd++;
    let segmentHasDelete = false;
    for (let k = segStart; k <= segEnd; k++) {
      if (headerDeletedCols.has(k) || !localKeptOcs.has(k)) {
        segmentHasDelete = true;
        break;
      }
    }
    const goneLeft: number[] = [];
    if (!segmentHasDelete) {
      for (let g = oc - 1; g > prevAnchorOc; g--) {
        if (
          survivedRc[g]! < 0 &&
          !retypedMap.has(g) &&
          !headerDeletedCols.has(g) &&
          PLAIN_DASHES.test(o.cells[g]!.trim())
        ) {
          goneLeft.unshift(g);
        } else {
          break;
        }
      }
    }
    if (goneLeft.length > 0 && unclaimedLeft.length === 0) {
      const unclaimedPlainRight: number[] = [];
      for (let r = rc + runLen; r < nextAnchorRc; r++) {
        if (!claimedRcs.has(r) && PLAIN_DASHES.test(roomRow.cells[r]!.trim())) {
          unclaimedPlainRight.push(r);
        } else {
          break;
        }
      }
      const availRcs: number[] = [];
      for (let k = 0; k < runLen; k++) availRcs.push(rc + k);
      for (const r of unclaimedPlainRight) availRcs.push(r);
      const poolOcs = [...goneLeft];
      for (let k = oc; k <= runEnd; k++) poolOcs.push(k);
      if (poolOcs.every((c) => headerRoomColOf.has(c))) {
        const evalShift = (shift: number): { readonly aligned: number; readonly dropsAligned: boolean; readonly score: number } => {
          const start = goneLeft.length - shift;
          const mappedLen = Math.min(availRcs.length, poolOcs.length - start);
          let aligned = 0;
          let err = (poolOcs.length - mappedLen) * 100;
          for (let j = 0; j < mappedLen; j++) {
            const col = poolOcs[start + j]!;
            if (localAlignedOcs.has(col)) aligned++;
            err += Math.abs(headerRoomColOf.get(col)! - availRcs[j]!);
          }
          let dropsAligned = false;
          for (let k = start + mappedLen; k < poolOcs.length; k++) {
            if (localAlignedOcs.has(poolOcs[k]!)) {
              dropsAligned = true;
              break;
            }
          }
          return { aligned, dropsAligned, score: err };
        };
        const base = evalShift(0);
        let bestShift = 0;
        let best = base;
        for (let shift = 1; shift <= goneLeft.length; shift++) {
          const cand = evalShift(shift);
          const better =
            cand.aligned !== best.aligned
              ? cand.aligned > best.aligned
              : cand.dropsAligned !== best.dropsAligned
                ? !cand.dropsAligned
                : cand.score < best.score;
          if (better) {
            best = cand;
            bestShift = shift;
          }
        }
        if (bestShift > 0) {
          const start = goneLeft.length - bestShift;
          const mappedLen = Math.min(availRcs.length, poolOcs.length - start);
          for (let k = oc; k <= runEnd; k++) survivedRc[k] = -1;
          for (let j = 0; j < mappedLen; j++) {
            const targetRc = availRcs[j]!;
            const targetCell = roomCells[targetRc + 1];
            if (targetCell !== undefined) {
              retypedMap.set(poolOcs[start + j]!, targetCell.at);
              claimedRcs.add(targetRc);
            }
          }
          for (let k = start + mappedLen; k < poolOcs.length; k++) {
            retypedMap.set(poolOcs[k]!, -1);
          }
        }
      }
    }
    oc = runEnd + 1;
  }
  return retypedMap;
}

export function alignPlainDividerCols(
  remote: ChangeSet,
  o: ParsedRow,
  keptCells: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  roomRow: ParsedRow,
  roomCells: ReadonlyArray<{ readonly at: number; readonly text: string }>,
  headerDeletedCols: ReadonlySet<number>,
  headerRoomColOf: ReadonlyMap<number, number>,
  effectiveOldN: number,
  basePrefixCells: string[],
  basePrefixOrig: Array<number | null>,
  dividerRetypedMap: ReadonlyMap<number, number>,
): AlignedDividerCols {
  const swappedOut = new Set<number>();
  const keptSurvived = new Set<number>();
  let mappedCount = 0;
  let hasLocalNull = false;
  for (const oc of basePrefixOrig) {
    if (oc !== null) mappedCount++;
    else hasLocalNull = true;
  }
  if (mappedCount >= effectiveOldN && headerDeletedCols.size === 0 && !hasLocalNull) return { swappedOut, keptSurvived };
  const fixedIndices: number[] = [];
  const fixedOcs = new Set<number>();
  for (let i = 0; i < basePrefixOrig.length; i++) {
    const oc = basePrefixOrig[i];
    if (oc === null || oc === undefined) continue;
    const isPlainOrig = oc < effectiveOldN && PLAIN_DASHES.test(o.cells[oc]!.trim());
    if (!isPlainOrig) {
      fixedIndices.push(i);
      fixedOcs.add(oc);
    }
  }
  const roomColOf = new Array<number>(effectiveOldN).fill(-1);
  const fixedRoomCols = new Set<number>();
  const retypedCols = new Set<number>();
  let alreadyGonePlainCount = 0;
  for (let oc = 0; oc < effectiveOldN; oc++) {
    const cell = keptCells[oc + 1];
    if (cell === undefined) continue;
    const colDeletedInHeader = headerDeletedCols.has(oc);
    let pos: number;
    if (!colDeletedInHeader && dividerRetypedMap.has(oc)) {
      pos = dividerRetypedMap.get(oc)!;
      if (pos >= 0) retypedCols.add(oc);
    } else {
      pos = survivingCellPos(remote, cell, true, !colDeletedInHeader, false);
    }
    const rc = pos >= 0 ? cellIndexAt(roomCells, roomRow.cells.length, pos) : -1;
    roomColOf[oc] = rc;
    if (rc < 0 && PLAIN_DASHES.test(o.cells[oc]!.trim())) alreadyGonePlainCount++;
    if (rc >= 0 && (fixedOcs.has(oc) || !PLAIN_DASHES.test(o.cells[oc]!.trim()))) {
      fixedRoomCols.add(rc);
    }
  }
  let plainHeaderDeletedCount = 0;
  for (let oc = 0; oc < effectiveOldN; oc++) {
    if (headerDeletedCols.has(oc) && PLAIN_DASHES.test(o.cells[oc]!.trim())) plainHeaderDeletedCount++;
  }
  if (alreadyGonePlainCount < plainHeaderDeletedCount && o.closed && effectiveOldN > 0) {
    const lastOc = effectiveOldN - 1;
    const lastCell = keptCells[lastOc + 1];
    const lastRc = roomColOf[lastOc]!;
    if (
      lastCell !== undefined &&
      lastRc >= 0 &&
      PLAIN_DASHES.test(o.cells[lastOc]!.trim()) &&
      !posSurvived(remote, lastCell.at + lastCell.text.length)
    ) {
      const roomVal = roomRow.cells[lastRc]!.trim();
      if (!DASHES.test(roomVal) && !roomVal.includes(":")) roomColOf[lastOc] = -1;
    }
  }
  const isAlignedInRoom = (oc: number): boolean => {
    const rc = roomColOf[oc]!;
    if (rc < 0) return false;
    const val = roomRow.cells[rc]!.trim();
    return DASHES.test(val) && !PLAIN_DASHES.test(val);
  };
  const segBounds = [-1, ...fixedIndices, basePrefixOrig.length];
  for (let s = 0; s + 1 < segBounds.length; s++) {
    const leftIdx = segBounds[s]!;
    const rightIdx = segBounds[s + 1]!;
    const slotIndices: number[] = [];
    for (let i = leftIdx + 1; i < rightIdx; i++) {
      if (basePrefixOrig[i] !== null) slotIndices.push(i);
    }
    if (slotIndices.length === 0) continue;
    let minOc = 0;
    for (let i = leftIdx; i >= 0; i--) {
      if (basePrefixOrig[i] !== null) {
        minOc = basePrefixOrig[i]! + 1;
        break;
      }
    }
    let maxOc = effectiveOldN;
    for (let i = rightIdx; i < basePrefixOrig.length; i++) {
      if (basePrefixOrig[i] !== null) {
        maxOc = basePrefixOrig[i]!;
        break;
      }
    }
    const plainOcs: number[] = [];
    for (let oc = minOc; oc < maxOc; oc++) {
      if (PLAIN_DASHES.test(o.cells[oc]!.trim())) plainOcs.push(oc);
    }
    const origChosenSet = new Set(slotIndices.map((i) => basePrefixOrig[i]!));
    const claimRank = (oc: number): number => {
      if (!headerDeletedCols.has(oc) && origChosenSet.has(oc)) return 0;
      if (!headerDeletedCols.has(oc)) return 1;
      return origChosenSet.has(oc) ? 2 : 3;
    };
    const survivedSetAll = new Set<number>();
    const claimed = new Set<number>();
    for (const oc of [...plainOcs].sort((a, b) => claimRank(a) - claimRank(b) || b - a)) {
      const rc = roomColOf[oc]!;
      if (rc >= 0 && !fixedRoomCols.has(rc) && !claimed.has(rc)) {
        claimed.add(rc);
        survivedSetAll.add(oc);
      }
    }
    const survivedPlain: number[] = [];
    const gonePlain: number[] = [];
    for (const oc of plainOcs) {
      if (survivedSetAll.has(oc)) survivedPlain.push(oc);
      else gonePlain.push(oc);
    }
    if (gonePlain.length === 0) continue;
    let targetKeepInSeg = 0;
    for (const oc of plainOcs) {
      if (!headerDeletedCols.has(oc) && origChosenSet.has(oc)) targetKeepInSeg++;
    }
    const segHasNull = rightIdx - leftIdx - 1 > slotIndices.length;
    const lastSlotOc = basePrefixOrig[slotIndices.at(-1)!]!;
    const lastSlotHeaderRc = headerRoomColOf.get(lastSlotOc);
    const shiftedForRemoteTail =
      segHasNull &&
      lastSlotHeaderRc !== undefined &&
      roomColOf[lastSlotOc]! >= 0 &&
      roomColOf[lastSlotOc]! < lastSlotHeaderRc &&
      roomRow.cells.length > roomColOf[lastSlotOc]! + 1 &&
      slotIndices.every((idx) => PLAIN_DASHES.test(basePrefixCells[idx]!.trim()) && !isAlignedInRoom(basePrefixOrig[idx]!));
    if (survivedPlain.length + gonePlain.length <= slotIndices.length && targetKeepInSeg >= slotIndices.length && !shiftedForRemoteTail) {
      continue;
    }
    const keepSurvived = Math.min(targetKeepInSeg, survivedPlain.length, slotIndices.length);
    const needGone = slotIndices.length - keepSurvived;
    if (needGone > gonePlain.length) continue;
    const rankSurvived = (oc: number): number => {
      const keptByBoth = !headerDeletedCols.has(oc) && origChosenSet.has(oc);
      if (keptByBoth) return isAlignedInRoom(oc) ? 0 : 1;
      if (!headerDeletedCols.has(oc)) {
        if (isAlignedInRoom(oc)) return 2;
        if (retypedCols.has(oc)) return 3;
        return 4;
      }
      return origChosenSet.has(oc) ? 5 : 6;
    };
    const pickedSurvived = [...survivedPlain]
      .sort((a, b) => rankSurvived(a) - rankSurvived(b))
      .slice(0, keepSurvived)
      .sort((x, y) => x - y);
    const pickedGone = [
      ...gonePlain.filter((oc) => origChosenSet.has(oc)),
      ...gonePlain.filter((oc) => !origChosenSet.has(oc)),
    ]
      .slice(0, needGone)
      .sort((x, y) => x - y);
    const nextOrig: Array<number | null> = [];
    const nextCells: string[] = [];
    let pi = 0;
    let gi = 0;
    const flushGoneBefore = (limit: number): void => {
      while (gi < pickedGone.length && pickedGone[gi]! < limit) {
        const goc = pickedGone[gi++]!;
        nextOrig.push(goc);
        nextCells.push(o.cells[goc]!);
      }
    };
    for (let idx = leftIdx + 1; idx < rightIdx; idx++) {
      const prevOc = basePrefixOrig[idx];
      if (prevOc === null || prevOc === undefined) {
        if (pi < pickedSurvived.length) flushGoneBefore(pickedSurvived[pi]!);
        nextOrig.push(null);
        nextCells.push(basePrefixCells[idx]!);
      } else if (!headerDeletedCols.has(prevOc) && pi < pickedSurvived.length) {
        const nextOc = pickedSurvived[pi++]!;
        flushGoneBefore(nextOc);
        const localCell = basePrefixCells[idx]!;
        nextOrig.push(nextOc);
        nextCells.push(isAlignedInRoom(nextOc) && PLAIN_DASHES.test(localCell.trim()) ? o.cells[nextOc]! : localCell);
      }
    }
    flushGoneBefore(Number.POSITIVE_INFINITY);
    for (const oc of pickedSurvived) keptSurvived.add(oc);
    let changed = false;
    for (let k = 0; k < nextOrig.length; k++) {
      const idx = leftIdx + 1 + k;
      if (basePrefixOrig[idx] !== nextOrig[k] || basePrefixCells[idx] !== nextCells[k]) {
        changed = true;
        break;
      }
    }
    if (!changed) continue;
    const chosenSet = new Set([...pickedSurvived, ...pickedGone]);
    for (const oc of gonePlain) {
      if (!chosenSet.has(oc)) swappedOut.add(oc);
    }
    for (let k = 0; k < nextOrig.length; k++) {
      const idx = leftIdx + 1 + k;
      basePrefixOrig[idx] = nextOrig[k]!;
      basePrefixCells[idx] = nextCells[k]!;
    }
  }
  return { swappedOut, keptSurvived };
}
