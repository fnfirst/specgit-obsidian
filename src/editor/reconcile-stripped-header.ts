import type { ChangeSet, Text } from "@codemirror/state";
import { cellsOf, parseRow } from "./narrow";
import {
  type IntactOwnerSpan,
  type ProjectedSpace,
  projectCellLinks,
  stripTokenWrappers,
  unwrapNonEmptyLinks,
  WORD_CHAR,
} from "./reconcile-stripped-header-links";
import { posSurvived, type TableBlock } from "./reconcile-stripped-helpers";
import {
  cellIndexAt,
  iterLeftPipeInserts,
  retypedCellPos,
  survivingCellPos,
  survivingRoomLine,
  unescapedPipes,
} from "./reconcile-stripped-merges";

const OUTER_NON_WORD = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const AFFIX_SEP = /^[_./-]$/;

function editDistance(a: string, b: string, limit: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > limit) return limit + 1;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a[i - 1]!;
    for (let j = 1; j <= n; j++) {
      const cost = ca === b[j - 1]! ? 0 : 1;
      const val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > limit) return limit + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

function chunkMatchNeighborSpan(
  chunk: string,
  chunkBase: number,
  otherNorm: string,
  allowInexact: boolean,
  allowFuzzyEdit: boolean,
): readonly [number, number] | null {
  if (chunk.trim() === "") return null;
  const hasWord = WORD_CHAR.test(otherNorm);
  const tokens: Array<{ readonly raw: string; readonly cleaned: string; readonly start: number; readonly end: number }> = [];
  for (const m of chunk.matchAll(/\S+/g)) {
    const raw = m[0];
    const start = m.index;
    const end = start + raw.length;
    const cleaned = hasWord ? raw.replace(OUTER_NON_WORD, "") : raw;
    if (cleaned !== "") tokens.push({ raw, cleaned, start, end });
  }
  const otherWords = otherNorm.split(" ");
  const k = otherWords.length;
  if (tokens.length < k) return null;
  const otherLower = otherNorm.toLowerCase();
  for (let i = 0; i + k <= tokens.length; i++) {
    const slice = tokens.slice(i, i + k);
    const rawCand = slice.map((t) => t.raw).join(" ");
    const cand = slice.map((t) => t.cleaned).join(" ");
    const span: readonly [number, number] = [chunkBase + slice[0]!.start, chunkBase + slice[k - 1]!.end];
    if (rawCand === otherNorm || cand === otherNorm) return span;
    if (otherNorm.length === 1) continue;
    const candLower = cand.toLowerCase();
    if (candLower === otherLower || rawCand.toLowerCase() === otherLower) return span;
    if (
      (candLower.startsWith(otherLower) && AFFIX_SEP.test(cand[otherNorm.length] ?? "")) ||
      (candLower.endsWith(otherLower) && AFFIX_SEP.test(cand.at(-(otherNorm.length + 1)) ?? ""))
    ) {
      return span;
    }
    if (!allowInexact) continue;
    if (otherNorm.length === 2) {
      if ((candLower.startsWith(otherLower) || candLower.endsWith(otherLower)) && cand.length === 3) return span;
      continue;
    }
    if (
      (candLower.startsWith(otherLower) || candLower.endsWith(otherLower)) &&
      otherNorm.length * 2 >= cand.length
    ) {
      return span;
    }
    if (!allowFuzzyEdit) continue;
    const maxDist = Math.max(1, Math.floor(Math.max(cand.length, otherNorm.length) / 3));
    if (editDistance(candLower, otherLower, maxDist) <= maxDist) return span;
  }
  return null;
}

function neighborCarrySpans(
  remote: ChangeSet,
  bRoomLine: { readonly from: number; readonly to: number; readonly text: string },
  rCell: { readonly at: number; readonly text: string },
  rEnd: number,
  rawToProj: Int32Array,
  intactOwnerSpans: readonly IntactOwnerSpan[],
  leftOut: string,
  rightOut: string,
  rightBase: number,
  otherOc: number,
  otherCell: { readonly at: number; readonly text: string },
  preferLeft: boolean,
  allowInexact: boolean,
): ReadonlyArray<readonly [number, number]> {
  const otherTrim = otherCell.text.trim();
  if (otherTrim === "") return [];
  const otherRawNorm = otherTrim.replace(/\s+/g, " ");
  const otherUnwrapped = unwrapNonEmptyLinks(otherTrim).trim().replace(/\s+/g, " ");
  const oStart = otherCell.at + (otherCell.text.length - otherCell.text.trimStart().length);
  const oEnd = otherCell.at + otherCell.text.trimEnd().length;
  let survivedInCell = 0;
  let survivedOutsideCell = 0;
  const inCellGaps: Array<readonly [number, number]> = [];
  remote.iterGaps((fromA, fromB, len) => {
    const gStart = Math.max(fromA, oStart);
    const gEnd = Math.min(fromA + len, oEnd);
    if (gEnd <= gStart) return;
    const bStart = fromB + (gStart - fromA);
    const bEnd = fromB + (gEnd - fromA);
    if (bStart >= rCell.at && bEnd <= rEnd) {
      survivedInCell += gEnd - gStart;
      inCellGaps.push([bStart - rCell.at, bEnd - rCell.at]);
    } else if (bStart >= bRoomLine.from && bEnd <= bRoomLine.to) {
      survivedOutsideCell += gEnd - gStart;
    }
  });
  if (survivedOutsideCell * 2 >= otherTrim.length) return [];
  const spans: Array<readonly [number, number]> = [];
  for (const s of intactOwnerSpans) {
    if (s.owner === otherOc) spans.push([s.projStart, s.projEnd]);
  }
  const mappedGapSpans: Array<readonly [number, number]> = [];
  let projSurvived = 0;
  for (const [rs, re] of inCellGaps) {
    let pFirst = Number.POSITIVE_INFINITY;
    let pLast = -1;
    for (let r = rs; r < re; r++) {
      const p = rawToProj[r] ?? -1;
      if (p >= 0) {
        projSurvived++;
        if (p < pFirst) pFirst = p;
        if (p > pLast) pLast = p;
      }
    }
    if (pLast >= pFirst) mappedGapSpans.push([pFirst, pLast + 1]);
  }
  const strongGapCarry =
    survivedInCell === otherTrim.length ||
    spans.length > 0 ||
    (projSurvived >= 2 &&
      (survivedInCell * 2 >= otherTrim.length ||
        (otherUnwrapped !== "" && projSurvived * 2 >= otherUnwrapped.length)));
  if (strongGapCarry) {
    spans.push(...mappedGapSpans);
    return spans;
  }
  const allowInexactMatch = allowInexact || survivedInCell >= 1;
  const allowFuzzyEdit = survivedInCell >= 1;
  const tryMatch = (norm: string): readonly [number, number] | null => {
    if (norm === "") return null;
    const first = preferLeft
      ? chunkMatchNeighborSpan(leftOut, 0, norm, allowInexactMatch, allowFuzzyEdit)
      : chunkMatchNeighborSpan(rightOut, rightBase, norm, allowInexactMatch, allowFuzzyEdit);
    if (first !== null) return first;
    return preferLeft
      ? chunkMatchNeighborSpan(rightOut, rightBase, norm, allowInexactMatch, allowFuzzyEdit)
      : chunkMatchNeighborSpan(leftOut, 0, norm, allowInexactMatch, allowFuzzyEdit);
  };
  const rawHit = tryMatch(otherRawNorm);
  if (rawHit !== null) return [rawHit];
  if (otherUnwrapped !== otherRawNorm) {
    const unwrappedHit = tryMatch(otherUnwrapped);
    if (unwrappedHit !== null) return [unwrappedHit];
  }
  return [];
}

interface HeaderAlignment {
  readonly deletedCols: Set<number>;
  readonly retypedPos: Map<number, number>;
  readonly roomColOf: Map<number, number>;
}

export function alignHeaderColumns(
  kept: Text,
  roomDoc: Text,
  remote: ChangeSet,
  kTable: TableBlock,
  colMap: { readonly oldToNew: ReadonlyMap<number, number> },
): HeaderAlignment {
  const deletedCols = new Set<number>();
  const retypedPos = new Map<number, number>();
  const roomColOf = new Map<number, number>();
  const headerKeptLine = kept.line(kTable.first);
  const headerRoomLine = survivingRoomLine(remote, headerKeptLine, roomDoc);
  const headerRoomRow = headerRoomLine !== null ? parseRow(headerRoomLine.text) : null;
  const headerRoomCells = headerRoomLine !== null ? cellsOf({ text: headerRoomLine.text, at: headerRoomLine.from, row: true }) : null;
  if (headerRoomRow === null || headerRoomCells === null || headerRoomLine === null) {
    return { deletedCols, retypedPos, roomColOf };
  }
  const oldRows = kTable.rows;
  const headerOld = oldRows[0]!;
  const headerKeptCells = cellsOf({ text: headerKeptLine.text, at: headerKeptLine.from, row: true });
  const survivingAnchors: Array<readonly [number, number]> = [[-1, -1]];
  for (let oc = 0; oc < headerOld.cells.length; oc++) {
    const hCell = headerKeptCells[oc + 1];
    if (hCell === undefined) continue;
    const hPos = survivingCellPos(
      remote,
      hCell,
      headerOld.closed || oc < headerOld.cells.length - 1,
      headerOld.closed && oc === headerOld.cells.length - 1,
    );
    const hRc = hPos >= 0 ? cellIndexAt(headerRoomCells, headerRoomRow.cells.length, hPos) : -1;
    if (hRc >= 0) {
      roomColOf.set(oc, hRc);
      survivingAnchors.push([oc, hRc]);
    }
  }
  survivingAnchors.push([headerOld.cells.length, headerRoomRow.cells.length]);

  const inspectBody = (oc: number, allowShrink: boolean, gapOcs: readonly number[], preferredRc?: number) => {
    let withOc = 0;
    let survived = 0;
    let retyped = 0;
    let survivedRc: number | undefined;
    let retypedRc: number | undefined;
    for (let bRow = 2; bRow < oldRows.length; bRow++) {
      const bParsed = oldRows[bRow]!;
      if (oc >= bParsed.cells.length) continue;
      const bLine = kept.line(kTable.first + bRow);
      const bRoomLine = survivingRoomLine(remote, bLine, roomDoc);
      if (bRoomLine === null) continue;
      const bRoomRow = parseRow(bRoomLine.text);
      if (bRoomRow === null) continue;
      withOc++;
      const bKeptCells = cellsOf({ text: bLine.text, at: bLine.from, row: true });
      const bRoomCells = cellsOf({ text: bRoomLine.text, at: bRoomLine.from, row: true });
      const bCell = bKeptCells[oc + 1];
      if (bCell === undefined) continue;
      const bClosed = bParsed.closed || oc < bParsed.cells.length - 1;
      const leftPipeSurvived = posSurvived(remote, bCell.at - 1);
      const rightPipeSurvived = bClosed && posSurvived(remote, bCell.at + bCell.text.length);
      const hasBoundaryPipe = leftPipeSurvived || rightPipeSurvived;
      const hasBothPipes = leftPipeSurvived && (!bClosed || rightPipeSurvived);
      const trimmed = bCell.text.trim();
      let survivedChars = 0;
      let firstSurvivedB = Number.POSITIVE_INFINITY;
      let lastSurvivedB = -1;
      if (!hasBothPipes && trimmed !== "") {
        const cStart = bCell.at + (bCell.text.length - bCell.text.trimStart().length);
        const cEnd = bCell.at + bCell.text.trimEnd().length;
        remote.iterGaps((fromA, fromB, len) => {
          const gStart = Math.max(fromA, cStart);
          const gEnd = Math.min(fromA + len, cEnd);
          if (gEnd <= gStart) return;
          survivedChars += gEnd - gStart;
          const bStart = fromB + (gStart - fromA);
          const bEnd = fromB + (gEnd - fromA);
          if (bStart < firstSurvivedB) firstSurvivedB = bStart;
          if (bEnd - 1 > lastSurvivedB) lastSurvivedB = bEnd - 1;
        });
      }
      const bPos =
        hasBothPipes || (trimmed !== "" ? survivedChars * 2 >= trimmed.length : hasBoundaryPipe)
          ? survivingCellPos(remote, bCell, bClosed, bParsed.closed && oc === bParsed.cells.length - 1)
          : -1;
      const rawCol = bPos >= 0 ? cellIndexAt(bRoomCells, bRoomRow.cells.length, bPos) : -1;
      let bCol = -1;
      if (rawCol >= 0) {
        if (hasBothPipes) {
          bCol = rawCol;
        } else {
          const rCell = bRoomCells[rawCol + 1]!;
          const roomTrimmed = rCell.text.trim();
          const rEnd = rCell.at + rCell.text.length;
          if (trimmed === "") {
            if (roomTrimmed === "") bCol = rawCol;
          } else if (firstSurvivedB >= rCell.at && lastSurvivedB < rEnd) {
            const ownerOf = new Int32Array(rCell.text.length).fill(-1);
            const origPosOf = new Int32Array(rCell.text.length).fill(-1);
            const gapRanges: Array<{ readonly col: number; readonly start: number; readonly end: number }> = [];
            for (const c of gapOcs) {
              if (c >= bParsed.cells.length) continue;
              const cell = bKeptCells[c + 1];
              if (cell === undefined) continue;
              const cTrim = cell.text.trim();
              if (cTrim === "") continue;
              const cStart = cell.at + (cell.text.length - cell.text.trimStart().length);
              const cEnd = cell.at + cell.text.trimEnd().length;
              gapRanges.push({ col: c, start: cStart, end: cEnd });
            }
            remote.iterGaps((fromA, fromB, len) => {
              if (fromB + len <= rCell.at || fromB >= rEnd) return;
              for (const gr of gapRanges) {
                const gStart = Math.max(fromA, gr.start);
                const gEnd = Math.min(fromA + len, gr.end);
                if (gEnd <= gStart) continue;
                const bStart = Math.max(rCell.at, fromB + (gStart - fromA));
                const bEnd = Math.min(rEnd, fromB + (gEnd - fromA));
                for (let p = bStart - rCell.at; p < bEnd - rCell.at; p++) {
                  ownerOf[p] = gr.col;
                  origPosOf[p] = fromA + (rCell.at + p - fromB);
                }
              }
            });
            const proj = projectCellLinks(
              rCell.text,
              oc,
              ownerOf,
              kept,
              origPosOf,
              firstSurvivedB - rCell.at,
              lastSurvivedB + 1 - rCell.at,
              survivedChars,
              trimmed.length,
            );
            if (proj.insideLinkDest) {
              bCol = -1;
            } else {
              const computeSpaceCarry = (space: ProjectedSpace, spaceLen: number): number => {
                const leftOut = space.text.slice(0, space.survStart);
                const rightOut = space.text.slice(space.survEnd);
                const allowInexact = space.effSurvived * 2 < spaceLen;
                const carrySpans: Array<readonly [number, number]> = [];
                for (const otherOc of gapOcs) {
                  if (otherOc === oc || otherOc >= bParsed.cells.length) continue;
                  const otherCell = bKeptCells[otherOc + 1];
                  if (otherCell === undefined) continue;
                  for (const span of neighborCarrySpans(
                    remote,
                    bRoomLine,
                    rCell,
                    rEnd,
                    space.rawToProj,
                    space.intactOwnerSpans,
                    leftOut,
                    rightOut,
                    space.survEnd,
                    otherOc,
                    otherCell,
                    otherOc < oc,
                    allowInexact,
                  )) {
                    carrySpans.push(span);
                  }
                }
                carrySpans.sort((a, b) => a[0] - b[0]);
                let total = 0;
                let prevEnd = -1;
                for (const [s, e] of carrySpans) {
                  const effStart = Math.max(s, prevEnd);
                  if (e > effStart) {
                    total += space.text.slice(effStart, e).replace(/\s+/g, " ").length;
                    prevEnd = e;
                  }
                }
                return total;
              };
              const origVisible = unwrapNonEmptyLinks(trimmed).trim().replace(/\s+/g, " ");
              const matchZeroCarry = (space: ProjectedSpace, isRaw: boolean): boolean => {
                const effSurvived = space.effSurvived;
                const spaceNorm = space.text.trim().replace(/\s+/g, " ");
                const spaceLen = spaceNorm.length;
                if (isRaw && space.ocIntactCoversAllVisible) return true;
                const intactFullLabel =
                  !isRaw && proj.ocHasIntactLink && origVisible !== "" && effSurvived === origVisible.length;
                const rawIntactUrlEdit = isRaw && space.rawIntactContiguous;
                const contiguousMatch =
                  effSurvived > 0 &&
                  ((space.survEnd - space.survStart === effSurvived &&
                    (space.rawVisEnd - space.rawVisStart === effSurvived || intactFullLabel)) ||
                    rawIntactUrlEdit) &&
                  (proj.anyHidden || survivedChars === trimmed.length || intactFullLabel || rawIntactUrlEdit);
                if (contiguousMatch) {
                  const pText = space.text;
                  let tokStart = space.survStart;
                  while (tokStart > 0 && /\S/.test(pText[tokStart - 1]!)) tokStart--;
                  let tokEnd = space.survEnd;
                  while (tokEnd < pText.length && /\S/.test(pText[tokEnd]!)) tokEnd++;
                  const outsideLeft = pText.slice(0, tokStart);
                  const outsideRight = pText.slice(tokEnd);
                  let tokPrefix = pText.slice(tokStart, space.survStart);
                  if (isRaw && tokPrefix.endsWith("!") && pText[space.survStart] === "[") {
                    tokPrefix = tokPrefix.slice(0, -1);
                  }
                  const tokSuffix = pText.slice(space.survEnd, tokEnd);
                  const stripped = stripTokenWrappers(tokPrefix, tokSuffix, outsideLeft, outsideRight);
                  const hasWordOutside = WORD_CHAR.test(outsideLeft) || WORD_CHAR.test(outsideRight);
                  const cleanBoundary = stripped.prefix === "" && stripped.suffix === "";
                  const wrappedToken =
                    cleanBoundary &&
                    !hasWordOutside &&
                    (effSurvived >= 2 ||
                      spaceNorm === trimmed ||
                      intactFullLabel ||
                      (!isRaw && origVisible !== "" && effSurvived === origVisible.length && trimmed.length >= 3));
                  const standaloneWord = effSurvived >= 3 && cleanBoundary && effSurvived * 5 >= spaceLen;
                  const affixPrefixOk = stripped.prefix === "" || AFFIX_SEP.test(stripped.prefix.at(-1)!);
                  const affixSuffixOk = stripped.suffix === "" || AFFIX_SEP.test(stripped.suffix[0]!);
                  const affixedId =
                    effSurvived >= 3 &&
                    !hasWordOutside &&
                    !cleanBoundary &&
                    affixPrefixOk &&
                    affixSuffixOk &&
                    effSurvived * 3 >= spaceLen;
                  if (wrappedToken || standaloneWord || affixedId) return true;
                }
                return effSurvived >= 3
                  ? effSurvived * 2 >= spaceLen
                  : !proj.anyHidden &&
                      effSurvived < trimmed.length &&
                      effSurvived * 2 >= spaceLen &&
                      (hasBoundaryPipe || trimmed.length >= 3);
              };
              const visActive = !proj.hasEmptyIntact && proj.vis.effSurvived > 0;
              let visCarry = 0;
              let matched = false;
              if (visActive) {
                const space = proj.vis;
                const spaceLen = space.text.trim().replace(/\s+/g, " ").length;
                visCarry = computeSpaceCarry(space, spaceLen);
                matched =
                  visCarry > 0
                    ? space.effSurvived * 3 >= spaceLen * 2 && space.effSurvived >= visCarry * 2 + 2
                    : matchZeroCarry(space, false);
              }
              if (!matched && (proj.ocHasIntactLink || proj.hasEmptyIntact) && proj.raw.effSurvived > 0) {
                const space = proj.raw;
                const spaceLen = space.text.trim().replace(/\s+/g, " ").length;
                const rawCarry = Math.max(computeSpaceCarry(space, spaceLen), visActive ? visCarry : 0);
                matched =
                  rawCarry > 0
                    ? space.effSurvived * 3 >= spaceLen * 2 && space.effSurvived >= rawCarry * 2 + 2
                    : matchZeroCarry(space, true);
              }
              if (matched) bCol = rawCol;
            }
          }
        }
      }
      if (bCol >= 0) {
        survived++;
        if (survivedRc === undefined) survivedRc = bCol;
      } else if (allowShrink && rawCol >= 0 && (preferredRc === undefined || rawCol === preferredRc)) {
        retyped++;
        if (retypedRc === undefined) retypedRc = rawCol;
      } else {
        const bRetyped = retypedCellPos(
          remote,
          bRoomLine,
          bLine,
          bCell,
          /[^|\s]/,
          preferredRc,
          preferredRc !== undefined ? bRoomCells : undefined,
          preferredRc !== undefined ? bRoomRow.cells.length : undefined,
          !allowShrink,
          true,
        );
        const bRetypedCol = bRetyped >= 0 ? cellIndexAt(bRoomCells, bRoomRow.cells.length, bRetyped) : -1;
        if (bRetypedCol >= 0) {
          retyped++;
          if (retypedRc === undefined) retypedRc = bRetypedCol;
        }
      }
    }
    return { withOc, survived, retyped, survivedRc, retypedRc };
  };

  for (let g = 0; g + 1 < survivingAnchors.length; g++) {
    const [prevOc, prevRc] = survivingAnchors[g]!;
    const [nextOc, nextRc] = survivingAnchors[g + 1]!;
    const gapOcs: number[] = [];
    for (let oc = prevOc + 1; oc < nextOc; oc++) gapOcs.push(oc);
    const gapRcs: number[] = [];
    for (let rc = prevRc + 1; rc < nextRc; rc++) gapRcs.push(rc);
    if (gapOcs.length === 0) continue;
    if (gapRcs.length === 0) {
      for (const oc of gapOcs) deletedCols.add(oc);
      continue;
    }
    const info = new Map(gapOcs.map((oc) => [oc, inspectBody(oc, false, gapOcs)]));
    const assigned = new Map<number, { readonly rc: number; readonly pos: number }>();
    const findHeaderPos = (oc: number, rc: number): number => {
      const hCell = headerKeptCells[oc + 1];
      if (hCell === undefined) return -1;
      const pos = retypedCellPos(
        remote,
        headerRoomLine,
        headerKeptLine,
        hCell,
        /[^|\s]/,
        rc,
        headerRoomCells,
        headerRoomRow.cells.length,
        false,
        true,
      );
      return pos >= 0 && cellIndexAt(headerRoomCells, headerRoomRow.cells.length, pos) === rc ? pos : -1;
    };
    const tryAssign = (oc: number, hint: number | undefined, lo: number, hi: number): number => {
      if (lo > hi) return -1;
      const order: number[] = [];
      if (hint !== undefined && hint >= lo && hint <= hi) order.push(hint);
      for (let rc = lo; rc <= hi; rc++) {
        if (rc !== hint) order.push(rc);
      }
      for (const rc of order) {
        const pos = findHeaderPos(oc, rc);
        if (pos >= 0) {
          assigned.set(oc, { rc, pos });
          return rc;
        }
      }
      return -1;
    };

    const hasDirectHeaderInsert = (oc: number): number => {
      const hCell = headerKeptCells[oc + 1];
      if (hCell === undefined) return 0;
      const hEnd = hCell.at + hCell.text.length;
      const leftPipe = hCell.at - 1;
      let hit = 0;
      iterLeftPipeInserts(remote, headerRoomLine, headerKeptLine, leftPipe, hEnd, (_fromA, slice) => {
        if (hit !== 0) return;
        const insFrom = slice.atB - headerRoomLine.from;
        const pipes = unescapedPipes(headerRoomLine.text, insFrom, insFrom + slice.text.length);
        if (pipes.length > 0 && /\S/.test(slice.text.slice(pipes[0]! + 1).replace(/\|/g, ""))) hit = 1;
      });
      if (hit !== 0) return hit;
      remote.iterChanges((fromA, toA, fromB, toB, ins) => {
        if (hit !== 0) return;
        if (fromA === toA ? fromA < hCell.at || fromA > hEnd : toA <= hCell.at || fromA >= hEnd) return;
        const iFrom = Math.max(fromB, headerRoomLine.from);
        const iTo = Math.min(toB, headerRoomLine.to);
        if (iTo <= iFrom) return;
        if (/\S/.test(ins.sliceString(iFrom - fromB, iTo - fromB))) hit = 1;
      });
      return hit;
    };

    const bodySurviving = gapOcs.filter((oc) => info.get(oc)!.survived > 0);
    const rankedBody =
      bodySurviving.length <= gapRcs.length
        ? bodySurviving
        : [...bodySurviving].sort((a, b) => {
            const sa = info.get(a)!;
            const sb = info.get(b)!;
            if (sa.survived !== sb.survived) return sb.survived - sa.survived;
            const aDirect = hasDirectHeaderInsert(a);
            const bDirect = hasDirectHeaderInsert(b);
            if (aDirect !== bDirect) return bDirect - aDirect;
            return b - a;
          });
    const tier1Ocs: number[] = [];
    for (const oc of rankedBody) {
      if (tier1Ocs.length >= gapRcs.length) break;
      if (gapRcs.some((rc) => findHeaderPos(oc, rc) >= 0)) tier1Ocs.push(oc);
    }
    tier1Ocs.sort((a, b) => a - b);
    let minRc = prevRc + 1;
    for (let i = 0; i < tier1Ocs.length; i++) {
      const oc = tier1Ocs[i]!;
      const maxRc = nextRc - 1 - (tier1Ocs.length - 1 - i);
      const rc = tryAssign(oc, info.get(oc)!.survivedRc, minRc, maxRc);
      if (rc >= 0) minRc = rc + 1;
    }

    const subAnchors: Array<readonly [number, number]> = [[prevOc, prevRc]];
    for (const oc of gapOcs) {
      const hit = assigned.get(oc);
      if (hit !== undefined) subAnchors.push([oc, hit.rc]);
    }
    subAnchors.push([nextOc, nextRc]);

    for (let sg = 0; sg + 1 < subAnchors.length; sg++) {
      const [sPrevOc, sPrevRc] = subAnchors[sg]!;
      const [sNextOc, sNextRc] = subAnchors[sg + 1]!;
      const remOcs: number[] = [];
      for (let oc = sPrevOc + 1; oc < sNextOc; oc++) remOcs.push(oc);
      const remRcs: number[] = [];
      for (let rc = sPrevRc + 1; rc < sNextRc; rc++) remRcs.push(rc);
      if (remOcs.length === 0 || remRcs.length === 0) continue;

      if (remOcs.length <= remRcs.length) {
        let curMinRc = sPrevRc + 1;
        for (let i = 0; i < remOcs.length; i++) {
          const oc = remOcs[i]!;
          const st = info.get(oc)!;
          if (st.withOc > 0 && st.retyped < st.withOc) continue;
          const maxRc = sNextRc - 1 - (remOcs.length - 1 - i);
          const rc = tryAssign(oc, st.retypedRc, curMinRc, maxRc);
          if (rc >= 0) curMinRc = rc + 1;
        }
      } else {
        const keptByLocal = remOcs.filter((oc) => colMap.oldToNew.has(oc));
        const pool = keptByLocal.length >= remRcs.length ? keptByLocal : remOcs;
        const chosen = pool.slice(pool.length - remRcs.length);
        for (let i = 0; i < chosen.length; i++) {
          const oc = chosen[i]!;
          const rc = remRcs[i]!;
          const st = inspectBody(oc, true, gapOcs, rc);
          if (st.withOc > 0 && st.retyped < st.withOc) continue;
          tryAssign(oc, rc, rc, rc);
        }
      }
    }

    for (const oc of gapOcs) {
      const hit = assigned.get(oc);
      if (hit !== undefined) {
        retypedPos.set(oc, hit.pos);
        roomColOf.set(oc, hit.rc);
      } else {
        deletedCols.add(oc);
      }
    }
  }
  return { deletedCols, retypedPos, roomColOf };
}
