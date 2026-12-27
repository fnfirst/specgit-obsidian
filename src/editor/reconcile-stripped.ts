import { ChangeSet, Text } from "@codemirror/state";
import type { Budget } from "../disk/diff";
import { bare, cellsOf, DASHES, narrowed, parseRow, PLAIN_DASHES, unclosedTail } from "./narrow";
import { alignPlainDividerCols, computeDividerAligns, resolveDividerRetypedCols } from "./reconcile-stripped-divider";
import { alignHeaderColumns } from "./reconcile-stripped-header";
import {
  buildColumnMap,
  buildDirectMine,
  docChanges,
  findTables,
  mappedInsertPos,
  type MatchedTablePlan,
  maxWeightMonotone,
  posSurvived,
  rowAlike,
  type TableBlock,
  tableSimilarity,
} from "./reconcile-stripped-helpers";
import {
  applyRoomCellMerges,
  cellIndexAt,
  cellTouchedByRemote,
  parseDividerAlign,
  retypedCellPos,
  type RoomCellEdit,
  type RoomColInsert,
  type RoomDividerAlign,
  type RoomRowMerge,
  survivingCellPos,
  survivingRoomLine,
} from "./reconcile-stripped-merges";

interface ReconciledStrippedEdit {
  readonly own: ChangeSet;
  readonly coming: ChangeSet;
  readonly target: string;
  readonly mineOnKept: ChangeSet;
  readonly onTarget: ChangeSet;
}

function tableDiffersFromShown(kept: Text, shown: Text, block: TableBlock): boolean {
  for (let lineNo = block.first; lineNo <= block.last; lineNo++) {
    if (kept.line(lineNo).text !== shown.line(lineNo).text) return true;
  }
  return false;
}

export function reconcileStrippedEdit(
  kept: Text,
  shown: Text,
  mine: ChangeSet,
  remote: ChangeSet,
  roomDoc: Text,
  budget: Budget,
  caret: number | null,
  preferBody: boolean,
  readOnly: boolean,
  allowPurePadding = true,
): ReconciledStrippedEdit | null {
  if (kept.lines !== shown.lines) return null;
  const keptTables = findTables(kept);
  if (!keptTables.some((table) => table.ragged)) return null;

  const editorNow = mine.apply(shown);
  const editorTables = findTables(editorNow);
  if (editorTables.length === 0) return null;

  const sameTableCount = keptTables.length === editorTables.length;
  const matchedTables = maxWeightMonotone(keptTables.length, editorTables.length, (i, j) =>
    tableSimilarity(keptTables[i]!, editorTables[j]!, i, j, sameTableCount),
  );
  if (matchedTables.length === 0) return null;

  const keptAfterLines: string[] = [];
  for (let n = 1; n <= editorNow.lines; n++) keptAfterLines.push(editorNow.line(n).text);
  const cellMerges: RoomRowMerge[] = [];
  const tablePlans: MatchedTablePlan[] = [];

  for (const [kIdx, eIdx] of matchedTables) {
    const kTable = keptTables[kIdx]!;
    if (!kTable.ragged) continue;
    const eTable = editorTables[eIdx]!;
    const differsFromShown = tableDiffersFromShown(kept, shown, kTable);

    const oldRows = kTable.rows;
    const newRows = eTable.rows;
    const colMap = buildColumnMap(oldRows, newRows, kTable.maxCols, eTable.maxCols);

    const rowMap = new Map<number, number>();
    const rowPairs: Array<readonly [number, number]> = [
      [0, 0],
      [1, 1],
    ];
    rowMap.set(0, 0);
    rowMap.set(1, 1);
    const oldBody = oldRows.slice(2);
    const newBody = newRows.slice(2);
    const sameBodyLen = oldBody.length === newBody.length;
    for (const [oi, ni] of maxWeightMonotone(oldBody.length, newBody.length, (i, j) =>
      rowAlike(oldBody[i]!, newBody[j]!, i, j, sameBodyLen, colMap.pairs),
    )) {
      rowMap.set(ni + 2, oi + 2);
      rowPairs.push([oi + 2, ni + 2]);
    }
    const structuralRowChanged = oldRows.length !== newRows.length || rowMap.size !== oldRows.length;

    let existingTextChanged = false;
    let hasRealTrailing = false;
    const {
      deletedCols: headerDeletedCols,
      retypedPos: headerRetypedPos,
      roomColOf: headerRoomColOf,
    } = alignHeaderColumns(kept, roomDoc, remote, kTable, colMap);

    const candidateLines: string[] = [];
    const tableMerges: RoomRowMerge[] = [];
    const origOldCols = new Map<number, ReadonlyArray<number | null>>();
    const midBeforePipe = new Map<number, number>();

    for (let eRow = 0; eRow < newRows.length; eRow++) {
      const editorText = editorNow.line(eTable.first + eRow).text;
      const oRow = rowMap.get(eRow);
      if (oRow === undefined) {
        candidateLines.push(editorText);
        continue;
      }

      const o = oldRows[oRow]!;
      const a = newRows[eRow]!;
      const oldN = o.cells.length;
      const newN = a.cells.length;
      const keptLine = kept.line(kTable.first + oRow);
      const isDivider =
        oRow === 1 &&
        o.cells.slice(0, o.closed ? oldN : oldN - 1).every((cell) => DASHES.test(cell.trim())) &&
        (o.closed || o.cells[oldN - 1]!.trim() === "" || DASHES.test(o.cells[oldN - 1]!.trim()));
      const isSyntheticCell = (cell: string): boolean => (isDivider ? cell.trim() === "" || PLAIN_DASHES.test(cell.trim()) : cell.trim() === "");

      const oTail = o.cells[oldN - 1]!;
      const hasEmptyUnclosedTail = !o.closed && oTail.trim() === "";
      const hasNonEmptyUnclosedTail = !o.closed && oTail.trim() !== "";
      const effectiveOldN = hasEmptyUnclosedTail ? oldN - 1 : oldN;

      let lastExistingNew = -1;
      let firstRaggedNew = newN;
      for (let nc = 0; nc < newN; nc++) {
        const oc = colMap.newToOld.get(nc);
        if (oc !== undefined) {
          if (oc < effectiveOldN) lastExistingNew = nc;
          else if (firstRaggedNew === newN) firstRaggedNew = nc;
        }
      }

      for (let oc = 0; oc < effectiveOldN; oc++) {
        const nc = colMap.oldToNew.get(oc);
        if (nc === undefined || nc >= newN) existingTextChanged = true;
        else if (bare(o.cells[oc]!) !== bare(a.cells[nc]!)) existingTextChanged = true;
      }
      for (let nc = 0; nc < firstRaggedNew; nc++) {
        if (!colMap.newToOld.has(nc)) existingTextChanged = true;
      }

      const tailNewCol = hasNonEmptyUnclosedTail ? colMap.oldToNew.get(oldN - 1) : undefined;
      const tailDeleted =
        hasNonEmptyUnclosedTail && (tailNewCol === undefined || tailNewCol >= newN) && !headerRetypedPos.has(oldN - 1);
      const aTail = tailNewCol !== undefined && tailNewCol < newN ? a.cells[tailNewCol] : undefined;
      const tailEdited = hasNonEmptyUnclosedTail && aTail !== undefined && bare(oTail) !== bare(aTail);

      const basePrefixCells = a.cells.slice(0, lastExistingNew + 1);
      const basePrefixOrig: Array<number | null> = [];
      for (let nc = 0; nc <= lastExistingNew; nc++) basePrefixOrig.push(colMap.newToOld.get(nc) ?? null);
      if (headerRetypedPos.size > 0) {
        const present = new Set(basePrefixOrig.filter((x): x is number => x !== null));
        for (let oc = 0; oc < effectiveOldN; oc++) {
          if (!headerRetypedPos.has(oc) || present.has(oc)) continue;
          let insIdx = 0;
          for (let i = basePrefixOrig.length - 1; i >= 0; i--) {
            const cur = basePrefixOrig[i];
            if (cur !== null && cur !== undefined && cur < oc) {
              insIdx = i + 1;
              break;
            }
          }
          basePrefixOrig.splice(insIdx, 0, oc);
          basePrefixCells.splice(insIdx, 0, o.cells[oc]!);
        }
      }
      const midNewCells = a.cells.slice(lastExistingNew + 1, firstRaggedNew);

      let lastReal = -1;
      for (let nc = firstRaggedNew; nc < newN; nc++) {
        const oc = colMap.newToOld.get(nc);
        if (oc === undefined || !isSyntheticCell(a.cells[nc]!)) lastReal = nc;
      }

      const roomLine = survivingRoomLine(remote, keptLine, roomDoc);
      const roomRow = roomLine !== null ? parseRow(roomLine.text) : null;
      const keptCells = roomLine !== null ? cellsOf({ text: keptLine.text, at: keptLine.from, row: true }) : null;
      const roomCells = roomLine !== null ? cellsOf({ text: roomLine.text, at: roomLine.from, row: true }) : null;
      const dividerRetypedMap =
        isDivider && o.closed && roomLine !== null && roomRow !== null && roomCells !== null && keptCells !== null
          ? resolveDividerRetypedCols(
              remote,
              o,
              roomLine,
              keptLine,
              keptCells,
              roomRow,
              roomCells,
              headerDeletedCols,
              headerRetypedPos,
              headerRoomColOf,
              effectiveOldN,
              basePrefixCells,
              basePrefixOrig,
            )
          : null;
      const alignedDivider =
        dividerRetypedMap !== null && roomRow !== null && roomCells !== null && keptCells !== null
          ? alignPlainDividerCols(
              remote,
              o,
              keptCells,
              roomRow,
              roomCells,
              headerDeletedCols,
              headerRoomColOf,
              effectiveOldN,
              basePrefixCells,
              basePrefixOrig,
              dividerRetypedMap,
            )
          : null;
      const swappedDividerGone = alignedDivider?.swappedOut ?? new Set<number>();
      const keptDividerSurvived = alignedDivider?.keptSurvived ?? new Set<number>();
      let poppedTrailingNulls = 0;
      if (isDivider && o.closed) {
        const trailingNew: string[] = [];
        while (basePrefixOrig.length > 0 && basePrefixOrig.at(-1) === null) {
          basePrefixOrig.pop();
          trailingNew.push(basePrefixCells.pop()!);
        }
        if (trailingNew.length > 0) {
          poppedTrailingNulls = trailingNew.length;
          midNewCells.unshift(...trailingNew.reverse());
        }
      }
      const survivingPos = (oc: number): number => {
        if (dividerRetypedMap !== null && dividerRetypedMap.has(oc)) return -1;
        if (keptCells === null) return -1;
        const cell = keptCells[oc + 1];
        if (cell === undefined) return -1;
        const colDeletedInHeader = oRow > 0 && headerDeletedCols.has(oc) && !keptDividerSurvived.has(oc);
        const allowUnclosedRight =
          ((o.closed && oc === oldN - 1) || (hasEmptyUnclosedTail && oc === effectiveOldN - 1)) &&
          !colDeletedInHeader;
        const pos = survivingCellPos(remote, cell, o.closed || oc < oldN - 1, allowUnclosedRight, colDeletedInHeader);
        if (
          pos >= 0 &&
          oRow > 0 &&
          o.closed &&
          headerRetypedPos.has(oc) &&
          roomLine !== null &&
          roomRow !== null &&
          roomCells !== null
        ) {
          const preferred = headerRoomColOf.get(oc);
          if (preferred !== undefined && cellIndexAt(roomCells, roomRow.cells.length, pos) !== preferred) {
            const retyped =
              dividerRetypedMap !== null
                ? (dividerRetypedMap.get(oc) ?? -1)
                : retypedCellPos(
                    remote,
                    roomLine,
                    keptLine,
                    cell,
                    /[^|\s]/,
                    preferred,
                    roomCells,
                    roomRow.cells.length,
                    false,
                    true,
                  );
            if (retyped >= 0) return -1;
          }
        }
        return pos;
      };
      const roomColPos = (oc: number, avoidRoomCols?: ReadonlySet<number>): number => {
        if (dividerRetypedMap !== null && dividerRetypedMap.has(oc)) return dividerRetypedMap.get(oc)!;
        const pos = survivingPos(oc);
        if (pos >= 0) return pos;
        if (oRow === 0) return headerRetypedPos.get(oc) ?? -1;
        if (dividerRetypedMap !== null) return -1;
        if ((o.closed || !hasEmptyUnclosedTail || oc < oldN - 1) && !headerDeletedCols.has(oc) && keptCells !== null && roomLine !== null && roomRow !== null && roomCells !== null) {
          const cell = keptCells[oc + 1];
          if (cell !== undefined) {
            return retypedCellPos(
              remote,
              roomLine,
              keptLine,
              cell,
              isDivider ? /[-:]/ : /[^|\s]/,
              headerRoomColOf.get(oc),
              roomCells,
              roomRow.cells.length,
              false,
              !isDivider,
              !isDivider,
              avoidRoomCols,
            );
          }
        }
        return -1;
      };
      const deferredNullInserts: RoomColInsert[] = [];
      if (roomRow !== null && roomCells !== null && keptCells !== null) {
        const keptCellsOut: string[] = [];
        const keptOrigOut: Array<number | null> = [];
        for (let i = 0; i < basePrefixOrig.length; ) {
          if (basePrefixOrig[i] !== null) {
            keptCellsOut.push(basePrefixCells[i]!);
            keptOrigOut.push(basePrefixOrig[i]!);
            i++;
            continue;
          }
          let end = i;
          while (end < basePrefixOrig.length && basePrefixOrig[end] === null) end++;
          const nextOc = end < basePrefixOrig.length ? basePrefixOrig[end] : null;
          let deferredAt = -1;
          if (nextOc !== null && nextOc !== undefined && nextOc < effectiveOldN) {
            const nextCell = keptCells[nextOc + 1];
            if (nextCell !== undefined) {
              const nextRoomPos = roomColPos(nextOc);
              const nextRc = nextRoomPos >= 0 ? cellIndexAt(roomCells, roomRow.cells.length, nextRoomPos) : -1;
              if (nextRc >= 0) {
                const cellStart = roomCells[nextRc + 1]!.at;
                const spliceAnchor = posSurvived(remote, nextCell.at - 1) ? nextCell.at : nextCell.at - 1;
                const landed = mappedInsertPos(remote, spliceAnchor);
                if (cellStart < landed || landed < cellStart - 1) {
                  deferredAt = cellStart;
                }
              }
            }
          }
          if (deferredAt >= 0) {
            deferredNullInserts.push({ beforeCol: keptCellsOut.length, at: deferredAt, cells: basePrefixCells.slice(i, end) });
          } else {
            for (let k = i; k < end; k++) {
              keptCellsOut.push(basePrefixCells[k]!);
              keptOrigOut.push(null);
            }
          }
          i = end;
        }
        if (deferredNullInserts.length > 0) {
          basePrefixCells.splice(0, basePrefixCells.length, ...keptCellsOut);
          basePrefixOrig.splice(0, basePrefixOrig.length, ...keptOrigOut);
        }
      }
      const trailingPlan: Array<{ readonly oc?: number; readonly cell: string; readonly isMissingRetyped?: boolean }> = [];
      let leadingMidCount = 0;
      if (midNewCells.length > 0 || lastReal >= 0) {
        const missingRetypedOcs = [...headerRetypedPos.keys()]
          .filter((oc) => oc >= effectiveOldN && !colMap.oldToNew.has(oc))
          .sort((x, y) => x - y);
        const blankCell = isDivider ? " --- " : "  ";
        let mi = 0;
        const flushMissing = (limitOc: number): number => {
          let added = 0;
          while (mi < missingRetypedOcs.length && missingRetypedOcs[mi]! < limitOc) {
            trailingPlan.push({ oc: missingRetypedOcs[mi++]!, cell: blankCell, isMissingRetyped: true });
            added++;
          }
          return added;
        };
        const firstRaggedOldOc =
          firstRaggedNew < newN ? (colMap.newToOld.get(firstRaggedNew) ?? kTable.maxCols) : kTable.maxCols;
        leadingMidCount += flushMissing(firstRaggedOldOc);
        for (const cell of midNewCells) {
          trailingPlan.push({ cell });
          leadingMidCount++;
        }
        if (lastReal >= 0) {
          for (let nc = firstRaggedNew; nc <= lastReal; nc++) {
            const oc = colMap.newToOld.get(nc);
            if (oc !== undefined) {
              flushMissing(oc);
              if (headerDeletedCols.has(oc) && isSyntheticCell(a.cells[nc]!)) continue;
              trailingPlan.push({ oc, cell: a.cells[nc]! });
            } else {
              let nextMappedOc = kTable.maxCols;
              for (let k = nc + 1; k <= lastReal; k++) {
                const mapped = colMap.newToOld.get(k);
                if (mapped !== undefined) {
                  nextMappedOc = mapped;
                  break;
                }
              }
              flushMissing(nextMappedOc);
              trailingPlan.push({ cell: a.cells[nc]! });
            }
          }
        }
      }
      let roomTailAt = -1;
      let roomTailCol = -1;
      let roomAddedCols = 0;
      let tailPopulated = false;
      let postBaseAt: number | undefined;
      if (roomRow !== null && roomCells !== null && keptCells !== null) {
        let lastPriorCol = -1;
        if (!o.closed) {
          const priorRoomCols = new Set<number>();
          for (let oc = 0; oc < oldN - 1; oc++) {
            const pos = roomColPos(oc, priorRoomCols);
            if (pos >= 0) {
              const rc = cellIndexAt(roomCells, roomRow.cells.length, pos);
              if (rc >= 0) {
                priorRoomCols.add(rc);
                lastPriorCol = Math.max(lastPriorCol, rc);
              }
            }
          }
          roomTailAt = hasEmptyUnclosedTail ? survivingPos(oldN - 1) : roomColPos(oldN - 1, priorRoomCols);
          roomTailCol = roomTailAt >= 0 ? cellIndexAt(roomCells, roomRow.cells.length, roomTailAt) : -1;
        }
        if (!o.closed && hasEmptyUnclosedTail && roomTailCol >= 0) {
          tailPopulated =
            roomRow.closed ||
            roomRow.cells[roomTailCol]!.trim() !== "" ||
            roomRow.cells.length > roomTailCol + 1;
          roomAddedCols = Math.max(0, roomRow.cells.length - roomTailCol);
          if (roomAddedCols > 0) postBaseAt = roomCells[roomTailCol + 1]!.at;
        } else {
          let lastOldCol = !o.closed ? (roomTailCol >= 0 ? roomTailCol : lastPriorCol) : -1;
          if (o.closed) {
            const seenRoomCols = new Set<number>();
            for (let oc = 0; oc < oldN; oc++) {
              const pos = roomColPos(oc, seenRoomCols);
              if (pos < 0) continue;
              const rc = cellIndexAt(roomCells, roomRow.cells.length, pos);
              if (rc >= 0) {
                seenRoomCols.add(rc);
                lastOldCol = Math.max(lastOldCol, rc);
              }
            }
          }
          if (lastOldCol >= 0) {
            roomAddedCols = Math.max(0, roomRow.cells.length - 1 - lastOldCol);
            if (roomAddedCols > 0) postBaseAt = roomCells[lastOldCol + 2]!.at;
          } else {
            roomAddedCols = roomRow.cells.length;
            if (roomAddedCols > 0) postBaseAt = roomCells[1]!.at;
          }
        }
      }
      const remoteAddedPostBase = hasEmptyUnclosedTail && roomTailCol >= 0 ? tailPopulated : roomAddedCols > 0;
      const remoteClosedOrExtendedTail =
        roomRow !== null && !o.closed && roomTailCol >= 0 && (roomRow.closed || remoteAddedPostBase);
      const remoteEditedTail =
        roomRow !== null && !o.closed && roomTailCol >= 0 && roomRow.cells[roomTailCol]!.trim() !== oTail.trim();
      const deferTailDeleteToRoom =
        roomRow !== null &&
        !o.closed &&
        tailDeleted &&
        roomTailCol >= 0 &&
        (roomRow.closed || roomAddedCols > 0 || remoteEditedTail || roomRow.cells.length !== oldN);
      const keptClosingPipe =
        o.closed && keptCells !== null && keptCells[oldN] !== undefined
          ? keptCells[oldN].at + keptCells[oldN].text.length
          : -1;
      const closedPipeReplaced = keptClosingPipe >= 0 && !posSurvived(remote, keptClosingPipe);
      const remoteAddedTrailing =
        roomRow !== null &&
        (o.closed
          ? roomAddedCols > 0 || !roomRow.closed || closedPipeReplaced
          : deferTailDeleteToRoom ||
            (hasEmptyUnclosedTail && roomTailCol < 0) ||
            (tailDeleted
              ? roomTailCol < 0 && (roomAddedCols > 0 || roomRow.closed)
              : remoteAddedPostBase || roomRow.closed || (roomTailCol >= 0 && remoteEditedTail)));

      const deferredDeletes: Array<{ readonly oc: number; readonly at: number }> = [];
      const keptPriorRoomCols = new Set<number>();
      if (roomRow !== null && roomCells !== null && keptCells !== null) {
        const keptBaseOcs = new Set<number>();
        const keptRoomCols = new Set<number>();
        for (const oc of basePrefixOrig) {
          if (oc === null) continue;
          keptBaseOcs.add(oc);
          const pos = !o.closed && oc === oldN - 1 ? roomTailAt : roomColPos(oc, keptRoomCols);
          if (pos < 0) continue;
          const rc = cellIndexAt(roomCells, roomRow.cells.length, pos);
          if (rc >= 0) {
            keptRoomCols.add(rc);
            if (o.closed || oc < oldN - 1) keptPriorRoomCols.add(rc);
          }
        }
        for (let oc = 0; oc < effectiveOldN; oc++) {
          if (keptBaseOcs.has(oc) || swappedDividerGone.has(oc)) continue;
          if (!o.closed && oc === oldN - 1) {
            if (deferTailDeleteToRoom && !keptRoomCols.has(roomTailCol)) deferredDeletes.push({ oc, at: roomTailAt });
            continue;
          }
          const cell = keptCells[oc + 1];
          if (cell === undefined) continue;
          const survivedAt = roomColPos(oc, keptRoomCols);
          if (survivedAt < 0) continue;
          const rc = cellIndexAt(roomCells, roomRow.cells.length, survivedAt);
          if (rc < 0 || keptRoomCols.has(rc)) continue;
          if (cellTouchedByRemote(remote, cell.at, cell.at + cell.text.length) || roomRow.cells[rc]!.trim() !== o.cells[oc]!.trim()) {
            deferredDeletes.push({ oc, at: survivedAt });
          }
        }
      }
      const hasDeferredDeletes = deferredDeletes.length > 0;

      let tailDelStart = 0;
      for (let i = basePrefixOrig.length - 1; i >= 0; i--) {
        if (basePrefixOrig[i] !== null) {
          tailDelStart = basePrefixOrig[i]! + 1;
          break;
        }
      }
      let keepDeletedTailPipe = false;
      if (!o.closed && tailDeleted && roomRow !== null && roomTailCol < 0 && keptCells !== null) {
        for (let c = tailDelStart; c < oldN; c++) {
          const cell = keptCells[c + 1];
          if (cell !== undefined && posSurvived(remote, cell.at - 1)) {
            keepDeletedTailPipe = true;
            break;
          }
        }
      }

      const buildUnclosedBase = (tailText: string): { line: string; cols: Array<number | null> } => {
        if (hasEmptyUnclosedTail) {
          return {
            line: `${a.prefix}|${[...basePrefixCells, oTail].join("|")}`,
            cols: [...basePrefixOrig, oldN - 1],
          };
        }
        if (tailDeleted) {
          return {
            line: `${a.prefix}|${basePrefixCells.join("|")}${keepDeletedTailPipe ? "|" : ""}`,
            cols: basePrefixOrig,
          };
        }
        const beforeTail = basePrefixCells.slice(0, -1);
        return {
          line: `${a.prefix}|${[...beforeTail, tailText].join("|")}`,
          cols: basePrefixOrig,
        };
      };

      const useRoomMerge =
        roomRow !== null &&
        (remoteAddedTrailing || hasDeferredDeletes || deferredNullInserts.length > 0 || (tailEdited && remoteClosedOrExtendedTail));

      if (!hasDeferredDeletes && deferredNullInserts.length === 0 && basePrefixCells.length === 0 && !hasEmptyUnclosedTail) {
        if (!useRoomMerge) {
          const endIdx = lastReal >= 0 ? lastReal + 1 : Math.max(1, firstRaggedNew);
          const keptCells = a.cells.slice(0, endIdx);
          const keptOrig: Array<number | null> = [];
          for (let nc = 0; nc < endIdx; nc++) keptOrig.push(colMap.newToOld.get(nc) ?? null);
          candidateLines.push(`${a.prefix}|${keptCells.join("|")}${a.closed ? `|${a.trailing}` : ""}`);
          origOldCols.set(eRow, keptOrig);
          continue;
        }
        if (lastReal < 0 && midNewCells.length === 0) {
          candidateLines.push(o.closed || keepDeletedTailPipe ? `${a.prefix}|` : a.prefix);
          origOldCols.set(eRow, []);
          continue;
        }
      }

      const dividerAligns: RoomDividerAlign[] | undefined =
        isDivider && roomRow !== null && roomCells !== null && keptCells !== null
          ? computeDividerAligns(
              remote,
              keptLine,
              keptCells,
              o,
              roomRow,
              roomCells,
              basePrefixCells,
              basePrefixOrig,
              roomColPos,
              headerDeletedCols,
              headerRoomColOf,
            )
          : undefined;
      const retypedDividerEdits: RoomCellEdit[] = [];
      if (isDivider && o.closed && roomRow !== null && roomCells !== null) {
        for (let i = 0; i < basePrefixOrig.length; i++) {
          const oc = basePrefixOrig[i];
          if (oc === null || oc === undefined || oc >= o.cells.length) continue;
          if (survivingPos(oc) >= 0) continue;
          const rPos = roomColPos(oc);
          const av = basePrefixCells[i]!.trim();
          const ov = o.cells[oc]!.trim();
          if (av !== ov) {
            basePrefixCells[i] = o.cells[oc]!;
            if (rPos >= 0 && DASHES.test(av)) {
              const oAlign = DASHES.test(ov) ? parseDividerAlign(ov) : { left: false, right: false };
              const aAlign = parseDividerAlign(av);
              if (aAlign.left !== oAlign.left || aAlign.right !== oAlign.right) {
                retypedDividerEdits.push({ col: i, at: rPos, value: av, oldVal: ov });
              }
            }
          }
        }
      }
      const pushPassiveDividerMerge = (): void => {
        if (isDivider && roomLine !== null) {
          tableMerges.push({ roomLineFrom: roomLine.from, isDivider: true, dividerAligns, cells: retypedDividerEdits, inserts: [] });
        }
      };

      if (!hasDeferredDeletes && deferredNullInserts.length === 0 && lastReal < 0 && midNewCells.length === 0) {
        if (o.closed) {
          candidateLines.push(`${a.prefix}|${basePrefixCells.join("|")}|${o.trailing}`);
          origOldCols.set(eRow, basePrefixOrig);
          pushPassiveDividerMerge();
          continue;
        }
        if (tailEdited) {
          if (remoteClosedOrExtendedTail) {
            const base = buildUnclosedBase(oTail);
            candidateLines.push(base.line);
            origOldCols.set(eRow, base.cols);
            tableMerges.push({
              roomLineFrom: roomLine!.from,
              isDivider,
              dividerAligns,
              cells: [{ col: basePrefixCells.length - 1, at: roomTailAt, value: aTail.trim(), oldVal: oTail.trim() }],
              inserts: [],
            });
          } else if (roomRow !== null && roomTailCol < 0) {
            const base = buildUnclosedBase(oTail);
            candidateLines.push(base.line);
            origOldCols.set(eRow, base.cols);
            pushPassiveDividerMerge();
          } else {
            const base = buildUnclosedBase(unclosedTail(oTail, aTail));
            candidateLines.push(base.line);
            origOldCols.set(eRow, base.cols);
            pushPassiveDividerMerge();
          }
          continue;
        }
        const base = buildUnclosedBase(oTail);
        candidateLines.push(base.line);
        origOldCols.set(eRow, base.cols);
        pushPassiveDividerMerge();
        continue;
      }

      if (lastReal >= 0) hasRealTrailing = true;

      if (!useRoomMerge) {
        if (
          !o.closed &&
          hasEmptyUnclosedTail &&
          !isDivider &&
          lastReal >= 0 &&
          lastReal === firstRaggedNew &&
          colMap.newToOld.get(lastReal) === oldN - 1
        ) {
          candidateLines.push(`${a.prefix}|${[...basePrefixCells, ...midNewCells, unclosedTail(oTail, a.cells[lastReal]!)].join("|")}`);
          origOldCols.set(eRow, [...basePrefixOrig, ...midNewCells.map(() => null), oldN - 1]);
          continue;
        }
        const rowOutCells = [...basePrefixCells, ...trailingPlan.map((item) => item.cell)];
        if (!o.closed && !tailDeleted && tailNewCol !== undefined && tailNewCol < rowOutCells.length && roomRow !== null && roomTailCol < 0) {
          rowOutCells[tailNewCol] = oTail;
        }
        const keptOrig: Array<number | null> = [
          ...basePrefixOrig,
          ...trailingPlan.map((item) => (item.isMissingRetyped ? null : (item.oc ?? null))),
        ];
        candidateLines.push(`${a.prefix}|${rowOutCells.join("|")}${a.closed ? `|${a.trailing}` : ""}`);
        origOldCols.set(eRow, keptOrig);
        if (o.closed && leadingMidCount > 0 && (oldN < kTable.maxCols || poppedTrailingNulls > 0)) {
          midBeforePipe.set(eRow, leadingMidCount);
        }
        pushPassiveDividerMerge();
        continue;
      }

      const baseCols = basePrefixCells.length;
      if (hasDeferredDeletes) {
        const stepCells: string[] = [];
        const stepOrig: Array<number | null> = [];
        let di = 0;
        for (let i = 0; i < basePrefixCells.length; i++) {
          const mappedOc = basePrefixOrig[i];
          if (mappedOc !== null && mappedOc !== undefined) {
            while (di < deferredDeletes.length && deferredDeletes[di]!.oc < mappedOc) {
              const doc = deferredDeletes[di++]!.oc;
              stepCells.push(o.cells[doc]!);
              stepOrig.push(doc);
            }
          }
          const isUntouchedTail = !o.closed && !tailDeleted && !hasEmptyUnclosedTail && mappedOc === oldN - 1;
          stepCells.push(isUntouchedTail ? oTail : basePrefixCells[i]!);
          stepOrig.push(mappedOc ?? null);
        }
        while (di < deferredDeletes.length) {
          const doc = deferredDeletes[di++]!.oc;
          stepCells.push(o.cells[doc]!);
          stepOrig.push(doc);
        }
        if (o.closed) {
          candidateLines.push(`${a.prefix}|${stepCells.join("|")}|${o.trailing}`);
          origOldCols.set(eRow, stepOrig);
        } else if (hasEmptyUnclosedTail) {
          candidateLines.push(`${a.prefix}|${[...stepCells, oTail].join("|")}`);
          origOldCols.set(eRow, [...stepOrig, oldN - 1]);
        } else {
          candidateLines.push(`${a.prefix}|${stepCells.join("|")}${keepDeletedTailPipe ? "|" : ""}`);
          origOldCols.set(eRow, stepOrig);
        }
      } else if (baseCols === 0 && !hasEmptyUnclosedTail) {
        candidateLines.push(o.closed || keepDeletedTailPipe ? `${a.prefix}|` : a.prefix);
        origOldCols.set(eRow, []);
      } else if (o.closed) {
        candidateLines.push(`${a.prefix}|${basePrefixCells.join("|")}|${o.trailing}`);
        origOldCols.set(eRow, basePrefixOrig);
      } else {
        const base = buildUnclosedBase(oTail);
        candidateLines.push(base.line);
        origOldCols.set(eRow, base.cols);
      }

      const roomAdded = roomAddedCols;
      const midTotalCols = baseCols + roomAdded;
      const rowCells: RoomCellEdit[] = [...retypedDividerEdits];
      const rowInserts: RoomColInsert[] = [...deferredNullInserts];
      const extraCells: string[] = [];

      if (tailEdited && !tailDeleted && baseCols > 0 && roomTailAt >= 0 && !keptPriorRoomCols.has(roomTailCol)) {
        rowCells.push({ col: baseCols - 1, at: roomTailAt, value: aTail.trim(), oldVal: oTail.trim() });
      }
      let maxTrailingOc = effectiveOldN - 1;
      for (const item of trailingPlan) {
        if (item.oc !== undefined && !headerDeletedCols.has(item.oc) && item.oc > maxTrailingOc) {
          maxTrailingOc = item.oc;
        }
      }
      let allNonDeletedPostBase = 0;
      let compactPostBase = 0;
      for (let c = effectiveOldN; c <= maxTrailingOc; c++) {
        if (headerDeletedCols.has(c)) continue;
        allNonDeletedPostBase++;
        if (colMap.oldToNew.has(c) || headerRetypedPos.has(c)) compactPostBase++;
      }
      const postBaseStartRc =
        postBaseAt !== undefined && roomCells !== null
          ? cellIndexAt(roomCells, roomRow.cells.length, postBaseAt)
          : roomRow.cells.length;
      const offsetFor = (oc: number, compact: boolean): number => {
        let count = 0;
        for (let c = effectiveOldN; c < oc; c++) {
          if (headerDeletedCols.has(c)) continue;
          if (compact && !colMap.oldToNew.has(c) && !headerRetypedPos.has(c)) continue;
          count++;
        }
        return count;
      };
      let useCompactOffset = false;
      if (roomAdded > 0 && roomAdded < allNonDeletedPostBase && roomAdded === compactPostBase) {
        let fullMatches = 0;
        let compactMatches = 0;
        let compactCollisions = 0;
        for (const item of trailingPlan) {
          if (item.oc === undefined || headerDeletedCols.has(item.oc)) continue;
          const want = item.isMissingRetyped || isSyntheticCell(item.cell) ? "" : item.cell.trim();
          const fOff = offsetFor(item.oc, false);
          if (want !== "" && fOff < roomAdded && (roomRow.cells[postBaseStartRc + fOff]?.trim() ?? "") === want) {
            fullMatches++;
          }
          const cOff = offsetFor(item.oc, true);
          if (cOff < roomAdded) {
            const rv = roomRow.cells[postBaseStartRc + cOff]?.trim() ?? "";
            if (want !== "" && rv === want) compactMatches++;
            else if (rv !== want) compactCollisions++;
          }
        }
        useCompactOffset = compactCollisions === 0 && compactMatches === roomAdded && compactMatches > fullMatches;
      }
      const postBaseOffset = (oc: number): number => offsetFor(oc, useCompactOffset);
      let nextMidCol = baseCols;
      for (const item of trailingPlan) {
        if (item.oc !== undefined && !headerDeletedCols.has(item.oc)) {
          const midCol = baseCols + postBaseOffset(item.oc);
          if (midCol < midTotalCols) {
            if (!item.isMissingRetyped && !isSyntheticCell(item.cell)) {
              rowCells.push({ col: midCol, value: item.cell.trim() });
            }
          } else {
            extraCells.push(item.cell);
          }
          nextMidCol = Math.max(nextMidCol, midCol + 1);
        } else if (nextMidCol < midTotalCols) {
          rowInserts.push({ beforeCol: nextMidCol, cells: [item.cell] });
        } else {
          extraCells.push(item.cell);
        }
      }

      if (hasDeferredDeletes || rowCells.length > 0 || rowInserts.length > 0 || extraCells.length > 0 || isDivider) {
        tableMerges.push({
          roomLineFrom: roomLine!.from,
          isDivider,
          dividerAligns,
          deleteCellAts: hasDeferredDeletes ? deferredDeletes.map((d) => d.at) : undefined,
          postBaseAt,
          baseCols,
          cells: rowCells,
          inserts: rowInserts,
          extraCells: extraCells.length > 0 ? extraCells : undefined,
        });
      }
    }

    const hasActiveMerge = tableMerges.some(
      (m) => m.cells.length > 0 || m.inserts.length > 0 || m.deleteCellAts !== undefined || m.extraCells !== undefined,
    );
    const keepCandidates = existingTextChanged || hasRealTrailing || structuralRowChanged || hasActiveMerge;
    if (!keepCandidates && !differsFromShown && !allowPurePadding) continue;
    for (let r = 0; r < candidateLines.length; r++) {
      keptAfterLines[eTable.first + r - 1] = keepCandidates ? candidateLines[r]! : kept.line(kTable.first + r).text;
    }
    if (keepCandidates) cellMerges.push(...tableMerges);
    tablePlans.push({ kTable, eTable, rowPairs, origOldCols, midBeforePipe, reverted: !keepCandidates });
  }

  if (tablePlans.length === 0) return null;

  const keptAfter = Text.of(keptAfterLines);
  let caretOnKeptAfter: number | undefined;
  if (caret !== null) {
    const clamped = Math.max(0, Math.min(editorNow.length, caret));
    const eLine = editorNow.lineAt(clamped);
    const kLine = keptAfter.line(eLine.number);
    caretOnKeptAfter = kLine.from + Math.min(clamped - eLine.from, kLine.length);
  }
  const directMine = buildDirectMine(kept, keptAfter, tablePlans, remote, roomDoc, budget, caretOnKeptAfter, preferBody);
  const mineOnKept =
    directMine !== null && directMine.apply(kept).eq(keptAfter)
      ? directMine
      : ChangeSet.of(narrowed(kept, docChanges(kept, keptAfter, budget), budget, [], caretOnKeptAfter, preferBody), kept.length);
  const baseOwn = readOnly ? ChangeSet.empty(roomDoc.length) : mineOnKept.map(remote);
  const midDoc = baseOwn.apply(roomDoc);
  const cellMerge = readOnly ? ChangeSet.empty(midDoc.length) : applyRoomCellMerges(midDoc, baseOwn, cellMerges);
  const own = baseOwn.compose(cellMerge);
  const targetDoc = cellMerge.apply(midDoc);
  const target = targetDoc.toString();
  const baseOnTarget = readOnly ? mineOnKept.invert(kept).compose(remote) : remote.map(mineOnKept, true);
  const onTarget = baseOnTarget.compose(cellMerge);
  const rawComing = docChanges(editorNow, targetDoc, budget);
  const coming = ChangeSet.of(narrowed(editorNow, rawComing, budget), editorNow.length);
  return { own, coming, target, mineOnKept, onTarget };
}
