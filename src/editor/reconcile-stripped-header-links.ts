import type { Text } from "@codemirror/state";
import {
  collectLinkSpansPostOrder,
  findLinkSpans,
  isEscaped,
  linkKind,
  linkMidIndex,
  type LinkSpan,
} from "./reconcile-stripped-link-spans";

export const WORD_CHAR = /[\p{L}\p{N}]/u;

const END_PUNCT = /[.,;!?]+$/;
const PAIR_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ["==", "=="],
  ["*", "*"],
  ["_", "_"],
  ["~", "~"],
  ["`", "`"],
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ['"', '"'],
  ["'", "'"],
  ["\u201c", "\u201d"],
  ["\u2018", "\u2019"],
];

export interface IntactOwnerSpan {
  readonly owner: number;
  readonly projStart: number;
  readonly projEnd: number;
}

export interface ProjectedSpace {
  readonly text: string;
  readonly survStart: number;
  readonly survEnd: number;
  readonly rawVisStart: number;
  readonly rawVisEnd: number;
  readonly rawToProj: Int32Array;
  readonly intactOwnerSpans: readonly IntactOwnerSpan[];
  readonly effSurvived: number;
  readonly ocIntactCoversAllVisible: boolean;
  readonly rawIntactContiguous: boolean;
}

interface ProjectedCell {
  readonly vis: ProjectedSpace;
  readonly raw: ProjectedSpace;
  readonly ocHasIntactLink: boolean;
  readonly hasEmptyIntact: boolean;
  readonly insideLinkDest: boolean;
  readonly anyHidden: boolean;
}

function spanOuterBracketsOwnedBy(cellText: string, span: LinkSpan, ownerOf: Int32Array, owner: number): boolean {
  const open = cellText[span.start] === "!" ? span.start + 1 : span.start;
  if (ownerOf[open] !== owner) return false;
  if (span.destStart === span.labelEnd + 1) {
    return ownerOf[span.labelEnd] === owner && ownerOf[span.destStart] === owner && ownerOf[span.end - 1] === owner;
  }
  return ownerOf[open + 1] === owner && ownerOf[span.end - 2] === owner && ownerOf[span.end - 1] === owner;
}

function spanDelimitersOwnedBy(cellText: string, span: LinkSpan, ownerOf: Int32Array, owner: number): boolean {
  if (!spanOuterBracketsOwnedBy(cellText, span, ownerOf, owner)) return false;
  const midIdx = linkMidIndex(span);
  if (midIdx < 0 || span.destStart === span.labelEnd + 1) return true;
  if (span.destStart === span.start) {
    return ownerOf[midIdx] === owner && ownerOf[midIdx + 1] === owner;
  }
  return ownerOf[midIdx] === owner;
}

function spanNeighborOwners(
  cur: string,
  span: LinkSpan,
  projToRaw: readonly number[],
  ownerOf: Int32Array,
  oc: number,
): number[] {
  const openIdx = cur[span.start] === "!" ? span.start + 1 : span.start;
  const openOwner = ownerOf[projToRaw[openIdx]!]!;
  const closeOwner = ownerOf[projToRaw[span.end - 1]!]!;
  const midIdx = linkMidIndex(span);
  if (span.destStart === span.labelEnd + 1) {
    const midClose = ownerOf[projToRaw[midIdx]!]!;
    const midOpen = ownerOf[projToRaw[midIdx + 1]!]!;
    return midClose >= 0 &&
      midClose !== oc &&
      midOpen === midClose &&
      (openOwner === midClose || closeOwner === midClose)
      ? [midClose]
      : [];
  }
  const open2 = ownerOf[projToRaw[openIdx + 1]!]!;
  const close2 = ownerOf[projToRaw[span.end - 2]!]!;
  const openPair = openOwner >= 0 && openOwner !== oc && open2 === openOwner ? openOwner : -1;
  const closePair = closeOwner >= 0 && closeOwner !== oc && close2 === closeOwner ? closeOwner : -1;
  if (midIdx >= 0) {
    const midOwner = ownerOf[projToRaw[midIdx]!]!;
    const twoChar = span.destStart === span.start;
    return midOwner >= 0 &&
      midOwner !== oc &&
      (!twoChar || ownerOf[projToRaw[midIdx + 1]!] === midOwner) &&
      (openPair === midOwner || closePair === midOwner)
      ? [midOwner]
      : [];
  }
  const owners: number[] = [];
  if (openPair >= 0) owners.push(openPair);
  if (closePair >= 0 && closePair !== openPair) owners.push(closePair);
  return owners;
}

interface OrigNeighborSpan {
  readonly origLabelRanges: ReadonlyArray<readonly [number, number]>;
  readonly origDestRanges: ReadonlyArray<readonly [number, number]>;
  readonly allMatchedEmpty: boolean;
}

interface MatchedSpanRanges {
  readonly labelRanges: ReadonlyArray<readonly [number, number]>;
  readonly destRange: readonly [number, number] | null;
  readonly midMatched: boolean;
  readonly wasEmpty: boolean;
}

const isWikiKind = (kind: number): boolean => kind === 0 || kind === 3 || kind === 4;

function wikiContentRanges(
  cellText: string,
  cellFrom: number,
  s: LinkSpan,
  sKind: number,
  from: number,
  to: number,
): Array<readonly [number, number]> {
  if (from >= to) return [];
  const gaps: Array<readonly [number, number]> = [];
  const sOpenEnd = (cellText[s.start] === "!" ? s.start + 1 : s.start) + 2;
  const targetEnd = sKind === 3 ? s.labelStart - 2 : s.end - 2;
  const hashEnd = Math.min(to, targetEnd);
  for (let i = Math.max(from, sOpenEnd); i < hashEnd; i++) {
    if (cellText[i] === "#") gaps.push([i, i + 1]);
  }
  if (sKind === 3) {
    const gs = Math.max(from, s.labelStart - 2);
    const ge = Math.min(to, s.labelStart);
    if (gs < ge) gaps.push([gs, ge]);
  }
  const out: Array<readonly [number, number]> = [];
  let cur = from;
  for (const [gs, ge] of gaps) {
    if (gs > cur) out.push([cellFrom + cur, cellFrom + gs]);
    if (ge > cur) cur = ge;
  }
  if (cur < to) out.push([cellFrom + cur, cellFrom + to]);
  return out;
}

function matchSingleOrigSpan(
  cellText: string,
  cellFrom: number,
  s: LinkSpan,
  curKind: number,
  relOpen: number,
  relMid: number,
  relClose: number,
): MatchedSpanRanges | null {
  const sKind = linkKind(cellText, s);
  const openMatch =
    relOpen >= 0 && (s.start === relOpen || (cellText[s.start] === "!" && s.start + 1 === relOpen));
  const closeMatch = relClose >= 0 && s.end === relClose + 1;
  if (!isWikiKind(curKind)) {
    const midMatch = sKind === curKind && relMid >= 0 && linkMidIndex(s) === relMid;
    if (!openMatch && !midMatch && !closeMatch) return null;
    const wasEmpty = cellText.slice(s.labelStart, s.labelEnd).trim() === "";
    if (!midMatch || (!openMatch && !closeMatch)) {
      return { labelRanges: [], destRange: null, midMatched: false, wasEmpty };
    }
    return {
      labelRanges: [[cellFrom + s.labelStart, cellFrom + s.labelEnd]],
      destRange: [cellFrom + s.destStart, cellFrom + s.destEnd],
      midMatched: true,
      wasEmpty,
    };
  }
  if (!isWikiKind(sKind)) {
    if (!openMatch && !closeMatch) return null;
    return {
      labelRanges: [],
      destRange: null,
      midMatched: false,
      wasEmpty: cellText.slice(s.labelStart, s.labelEnd).trim() === "",
    };
  }
  const sOpenEnd = (cellText[s.start] === "!" ? s.start + 1 : s.start) + 2;
  const sCloseStart = s.end - 2;
  if (curKind === 0) {
    if (!openMatch && !closeMatch) return null;
    const labelRanges = wikiContentRanges(cellText, cellFrom, s, sKind, sOpenEnd, sCloseStart);
    return { labelRanges, destRange: null, midMatched: false, wasEmpty: true };
  }
  const midMatch =
    relMid >= sOpenEnd && (curKind === 3 ? relMid + 2 <= sCloseStart : relMid < sCloseStart);
  if (!openMatch && !midMatch && !closeMatch) return null;
  const origLabelStart = curKind === 3 ? relMid + 2 : sOpenEnd;
  const origLabelEnd = curKind === 3 ? sCloseStart : relMid;
  const origDestStart = curKind === 3 ? s.start : relMid;
  const origDestEnd = curKind === 3 ? relMid + 2 : sCloseStart;
  const wasEmpty = cellText.slice(s.labelStart, s.labelEnd).trim() === "";
  if (!midMatch || (!openMatch && !closeMatch)) {
    return { labelRanges: [], destRange: null, midMatched: false, wasEmpty };
  }
  return {
    labelRanges: wikiContentRanges(cellText, cellFrom, s, sKind, origLabelStart, origLabelEnd),
    destRange: [cellFrom + origDestStart, cellFrom + origDestEnd],
    midMatched: true,
    wasEmpty,
  };
}

function matchOrigNeighborSpan(
  kept: Text,
  origPosOf: Int32Array,
  ownerOf: Int32Array,
  neighborOwner: number,
  cur: string,
  span: LinkSpan,
  projToRaw: readonly number[],
): OrigNeighborSpan | null {
  const openIdx = cur[span.start] === "!" ? span.start + 1 : span.start;
  const curKind = linkKind(cur, span);
  const isWiki = isWikiKind(curKind);
  const origAt = (idx: number): number => {
    const raw = projToRaw[idx]!;
    return ownerOf[raw] === neighborOwner ? origPosOf[raw]! : -1;
  };
  const open0 = origAt(openIdx);
  const openOrig = open0 >= 0 && (!isWiki || origAt(openIdx + 1) === open0 + 1) ? open0 : -1;
  const closeLast = origAt(span.end - 1);
  const closeOrig = closeLast >= 0 && (!isWiki || origAt(span.end - 2) === closeLast - 1) ? closeLast : -1;
  const midIdx = linkMidIndex(span);
  const midTwoChar = curKind === 1 || curKind === 2 || curKind === 3;
  const midOrig = midIdx >= 0 ? origAt(midIdx) : -1;
  const mid2Orig = midTwoChar ? origAt(midIdx + 1) : -1;
  if (curKind !== 0 && (midOrig < 0 || (midTwoChar && mid2Orig !== midOrig + 1))) return null;
  const anchor = midOrig >= 0 ? midOrig : openOrig >= 0 ? openOrig : closeOrig;
  if (anchor < 0) return null;
  const line = kept.lineAt(anchor);
  const relAnchor = anchor - line.from;
  let cellStart = relAnchor;
  while (cellStart > 0 && !(line.text[cellStart - 1] === "|" && !isEscaped(line.text, cellStart - 1))) {
    cellStart--;
  }
  let cellEnd = relAnchor;
  while (cellEnd < line.text.length && !(line.text[cellEnd] === "|" && !isEscaped(line.text, cellEnd))) {
    cellEnd++;
  }
  const cellText = line.text.slice(cellStart, cellEnd);
  const cellFrom = line.from + cellStart;
  const cellTo = line.from + cellEnd;
  const spans: LinkSpan[] = [];
  collectLinkSpansPostOrder(cellText, 0, spans);
  const relOpen = openOrig >= cellFrom && openOrig < cellTo ? openOrig - cellFrom : -1;
  const relMid = midOrig >= cellFrom && midOrig < cellTo ? midOrig - cellFrom : -1;
  const relClose = closeOrig >= cellFrom && closeOrig < cellTo ? closeOrig - cellFrom : -1;
  const origLabelRanges: Array<readonly [number, number]> = [];
  const origDestRanges: Array<readonly [number, number]> = [];
  let allMatchedEmpty = true;
  let midMatched = false;
  for (const s of spans) {
    const matched = matchSingleOrigSpan(cellText, cellFrom, s, curKind, relOpen, relMid, relClose);
    if (matched === null) continue;
    if (!matched.wasEmpty) allMatchedEmpty = false;
    if (matched.midMatched) midMatched = true;
    for (const r of matched.labelRanges) origLabelRanges.push(r);
    if (matched.destRange !== null) origDestRanges.push(matched.destRange);
  }
  if (curKind !== 0 && !midMatched) return null;
  if (curKind === 0 && origLabelRanges.length === 0) return null;
  return { origLabelRanges, origDestRanges, allMatchedEmpty };
}

function origWasHeadingWikilink(kept: Text, origPosOf: Int32Array, open: number, closeLast: number): boolean {
  const origStart = origPosOf[open]!;
  const origEnd = origPosOf[closeLast]!;
  if (origStart < 0 || origEnd <= origStart) return false;
  const origSlice = kept.sliceString(origStart, origEnd + 1);
  const spans = findLinkSpans(origSlice);
  return (
    spans.length === 1 &&
    spans[0]!.start === 0 &&
    spans[0]!.end === origSlice.length &&
    spans[0]!.destStart === spans[0]!.labelEnd &&
    spans[0]!.destEnd > spans[0]!.destStart
  );
}

function spanOwnedIntact(
  cellText: string,
  span: LinkSpan,
  ownerOf: Int32Array,
  syntaxOrDest: Uint8Array,
  intactEmptyOwner: Int32Array,
  intactAnyOwner: Int32Array,
  owner: number,
  kept: Text,
  origPosOf: Int32Array,
): { readonly intact: boolean; readonly isEmptyVisible: boolean } {
  if (!spanOuterBracketsOwnedBy(cellText, span, ownerOf, owner)) return { intact: false, isEmptyVisible: false };
  const open = cellText[span.start] === "!" ? span.start + 1 : span.start;
  const aliasWikilink = span.destStart === span.start;
  const headingWikilink = span.destStart === span.labelEnd && span.destEnd > span.destStart;
  let hasOwnedLabelWord = false;
  let hasOwnedLabelSymbol = false;
  let hasForeignLabelWord = false;
  let hasIntactOwnedChild = false;
  let hasNonEmptyIntactChild = false;
  let hasForeignNonSpace = false;
  for (let p = span.labelStart; p < span.labelEnd; p++) {
    const ch = cellText[p]!;
    if (intactAnyOwner[p] === owner) {
      hasIntactOwnedChild = true;
      if (intactEmptyOwner[p] !== owner) hasNonEmptyIntactChild = true;
    }
    if (ownerOf[p] === owner && syntaxOrDest[p] === 0) {
      if (WORD_CHAR.test(ch)) hasOwnedLabelWord = true;
      else if (/\S/.test(ch)) hasOwnedLabelSymbol = true;
    } else if (intactAnyOwner[p] !== owner && ownerOf[p] !== owner && /\S/.test(ch)) {
      hasForeignNonSpace = true;
      if (syntaxOrDest[p] === 0 && WORD_CHAR.test(ch)) hasForeignLabelWord = true;
    }
  }
  const hasOwnedLabel = hasOwnedLabelWord || (hasOwnedLabelSymbol && !hasForeignLabelWord);
  if (hasOwnedLabel) {
    if (aliasWikilink && !spanDelimitersOwnedBy(cellText, span, ownerOf, owner)) {
      return { intact: false, isEmptyVisible: false };
    }
    if (
      headingWikilink &&
      ownerOf[span.destStart] !== owner &&
      !origWasHeadingWikilink(kept, origPosOf, open, span.end - 1)
    ) {
      return { intact: false, isEmptyVisible: false };
    }
    return { intact: true, isEmptyVisible: false };
  }
  if (!spanDelimitersOwnedBy(cellText, span, ownerOf, owner)) return { intact: false, isEmptyVisible: false };
  if (hasIntactOwnedChild || !hasForeignNonSpace) {
    return { intact: true, isEmptyVisible: !hasForeignNonSpace && !hasNonEmptyIntactChild };
  }
  return { intact: false, isEmptyVisible: false };
}

function analyzeCellLinks(
  cellText: string,
  oc: number,
  ownerOf: Int32Array,
  kept: Text,
  origPosOf: Int32Array,
): {
  readonly anyHidden: boolean;
  readonly hasVisibleWord: boolean;
  readonly ocHasIntactLink: boolean;
  readonly hasEmptyIntact: boolean;
  readonly hidden: Uint8Array;
  readonly syntaxOrDest: Uint8Array;
  readonly intactAnyOwner: Int32Array;
  readonly allIntactKeys: ReadonlySet<string>;
  readonly ocIntactSpans: ReadonlyArray<{
    readonly rawStart: number;
    readonly rawEnd: number;
    readonly destStart: number;
    readonly destEnd: number;
    readonly origDestStart: number;
    readonly origDestEnd: number;
  }>;
  readonly intactOwners: ReadonlyArray<{ readonly owner: number; readonly rawStart: number; readonly rawEnd: number }>;
} {
  const allSpans: LinkSpan[] = [];
  collectLinkSpansPostOrder(cellText, 0, allSpans);
  const hidden = new Uint8Array(cellText.length);
  const syntaxOrDest = new Uint8Array(cellText.length);
  const intactAnyOwner = new Int32Array(cellText.length).fill(-1);
  const allIntactKeys = new Set<string>();
  const ocIntactSpans: Array<{
    readonly rawStart: number;
    readonly rawEnd: number;
    readonly destStart: number;
    readonly destEnd: number;
    readonly origDestStart: number;
    readonly origDestEnd: number;
  }> = [];
  const intactOwners: Array<{ readonly owner: number; readonly rawStart: number; readonly rawEnd: number }> = [];
  if (allSpans.length === 0) {
    return {
      anyHidden: false,
      hasVisibleWord: true,
      ocHasIntactLink: false,
      hasEmptyIntact: false,
      hidden,
      syntaxOrDest,
      intactAnyOwner,
      allIntactKeys,
      ocIntactSpans,
      intactOwners,
    };
  }
  const intactEmptyOwner = new Int32Array(cellText.length).fill(-1);
  const visibleSymbolOwned = new Uint8Array(cellText.length);
  const intactList: Array<{
    readonly key: string;
    readonly owner: number;
    readonly rawStart: number;
    readonly rawEnd: number;
    readonly destStart: number;
    readonly destEnd: number;
    readonly origDestStart: number;
    readonly origDestEnd: number;
    readonly isEmptyVisible: boolean;
  }> = [];
  let anyHidden = false;
  for (const span of allSpans) {
    let isHiddenSpan = false;
    if (span.destEnd > span.destStart) {
      let hitsDest = false;
      for (let p = span.destStart; p < span.destEnd; p++) {
        if (ownerOf[p] === oc) {
          hitsDest = true;
          break;
        }
      }
      if (hitsDest) {
        const bracketsOwnedByOc = spanOuterBracketsOwnedBy(cellText, span, ownerOf, oc);
        const delimsOwnedByOc = spanDelimitersOwnedBy(cellText, span, ownerOf, oc);
        let hasPlainLabelWord = false;
        let hasPlainLabelSymbol = false;
        let hasForeignLabelWord = false;
        let hasIntactChildLabelSurv = false;
        let labelHasNewNonSpace = false;
        for (let p = span.labelStart; p < span.labelEnd; p++) {
          const ch = cellText[p]!;
          if (ownerOf[p] === oc && hidden[p] === 0 && syntaxOrDest[p] === 0) {
            if (WORD_CHAR.test(ch)) hasPlainLabelWord = true;
            else if (/\S/.test(ch)) hasPlainLabelSymbol = true;
          }
          if (hidden[p] === 0 && intactAnyOwner[p] === oc) {
            hasIntactChildLabelSurv = true;
          }
          if (intactAnyOwner[p] !== oc && ownerOf[p] !== oc && /\S/.test(ch)) {
            labelHasNewNonSpace = true;
            if (syntaxOrDest[p] === 0 && WORD_CHAR.test(ch)) hasForeignLabelWord = true;
          }
        }
        const hasPlainLabelSurv =
          hasPlainLabelWord || (bracketsOwnedByOc && hasPlainLabelSymbol && !hasForeignLabelWord);
        const hasLabelSurv =
          hasPlainLabelSurv || (hasIntactChildLabelSurv && (delimsOwnedByOc || !labelHasNewNonSpace));
        if (!hasLabelSurv && (labelHasNewNonSpace || !delimsOwnedByOc)) {
          isHiddenSpan = true;
          anyHidden = true;
          for (let p = span.start; p < span.labelStart; p++) hidden[p] = 1;
          for (let p = span.labelEnd; p < span.end; p++) hidden[p] = 1;
          for (let p = span.destStart; p < span.destEnd; p++) hidden[p] = 1;
          for (let p = span.labelStart; p < span.labelEnd; p++) {
            if (intactEmptyOwner[p] === oc) intactEmptyOwner[p] = -1;
            if (intactAnyOwner[p] === oc) {
              intactAnyOwner[p] = -1;
              visibleSymbolOwned[p] = 0;
              hidden[p] = 1;
            }
          }
          for (let i = intactList.length - 1; i >= 0; i--) {
            const item = intactList[i]!;
            if (item.owner === oc && item.rawStart >= span.labelStart && item.rawEnd <= span.labelEnd) {
              intactList.splice(i, 1);
            }
          }
        } else if (hasPlainLabelSurv && hasPlainLabelSymbol && !hasForeignLabelWord) {
          for (let p = span.labelStart; p < span.labelEnd; p++) {
            if (ownerOf[p] === oc && hidden[p] === 0 && syntaxOrDest[p] === 0 && /\S/.test(cellText[p]!)) {
              visibleSymbolOwned[p] = 1;
            }
          }
        }
      }
    }
    const open = cellText[span.start] === "!" ? span.start + 1 : span.start;
    const delimOwner = ownerOf[open]!;
    if (delimOwner >= 0 && (!isHiddenSpan || delimOwner !== oc)) {
      const owned = spanOwnedIntact(
        cellText,
        span,
        ownerOf,
        syntaxOrDest,
        intactEmptyOwner,
        intactAnyOwner,
        delimOwner,
        kept,
        origPosOf,
      );
      if (owned.intact) {
        let origDestStart = -1;
        let origDestEnd = -1;
        if (delimOwner === oc && span.destEnd > span.destStart) {
          const openOrig = origPosOf[open]!;
          const bangOrig = ownerOf[span.start] === oc ? origPosOf[span.start]! : -1;
          const origStart = span.start < open && bangOrig >= 0 && bangOrig === openOrig - 1 ? bangOrig : openOrig;
          const origEnd = origPosOf[span.end - 1]!;
          if (origStart >= 0 && origEnd >= origStart) {
            const origSlice = kept.sliceString(origStart, origEnd + 1);
            const origSpans = findLinkSpans(origSlice);
            if (
              origSpans.length === 1 &&
              origSpans[0]!.start === 0 &&
              origSpans[0]!.end === origSlice.length &&
              linkKind(origSlice, origSpans[0]!) === linkKind(cellText, span)
            ) {
              origDestStart = origStart + origSpans[0]!.destStart;
              origDestEnd = origStart + origSpans[0]!.destEnd;
            }
          }
        }
        intactList.push({
          key: `${span.start}:${span.end}`,
          owner: delimOwner,
          rawStart: span.start,
          rawEnd: span.end,
          destStart: span.destStart,
          destEnd: span.destEnd,
          origDestStart,
          origDestEnd,
          isEmptyVisible: owned.isEmptyVisible,
        });
        for (let p = span.start; p < span.end; p++) intactAnyOwner[p] = delimOwner;
        if (owned.isEmptyVisible) {
          for (let p = span.start; p < span.end; p++) intactEmptyOwner[p] = delimOwner;
        }
      }
    }
    for (let p = span.start; p < span.labelStart; p++) syntaxOrDest[p] = 1;
    for (let p = span.labelEnd; p < span.end; p++) syntaxOrDest[p] = 1;
    for (let p = span.destStart; p < span.destEnd; p++) syntaxOrDest[p] = 1;
  }
  let ocHasIntactLink = false;
  let hasEmptyIntact = false;
  for (const item of intactList) {
    allIntactKeys.add(item.key);
    if (item.owner === oc) {
      ocHasIntactLink = true;
      ocIntactSpans.push({
        rawStart: item.rawStart,
        rawEnd: item.rawEnd,
        destStart: item.destStart,
        destEnd: item.destEnd,
        origDestStart: item.origDestStart,
        origDestEnd: item.origDestEnd,
      });
    } else {
      intactOwners.push({ owner: item.owner, rawStart: item.rawStart, rawEnd: item.rawEnd });
    }
    if (item.isEmptyVisible) hasEmptyIntact = true;
  }
  if (!anyHidden) {
    return {
      anyHidden: false,
      hasVisibleWord: true,
      ocHasIntactLink,
      hasEmptyIntact,
      hidden,
      syntaxOrDest,
      intactAnyOwner,
      allIntactKeys,
      ocIntactSpans,
      intactOwners,
    };
  }
  let hasVisibleWord = false;
  for (let p = 0; p < cellText.length; p++) {
    if (ownerOf[p] !== oc || hidden[p] === 1) continue;
    if ((syntaxOrDest[p] === 0 && (WORD_CHAR.test(cellText[p]!) || visibleSymbolOwned[p] === 1)) || intactAnyOwner[p] === oc) {
      hasVisibleWord = true;
      break;
    }
  }
  return {
    anyHidden: true,
    hasVisibleWord,
    ocHasIntactLink,
    hasEmptyIntact,
    hidden,
    syntaxOrDest,
    intactAnyOwner,
    allIntactKeys,
    ocIntactSpans,
    intactOwners,
  };
}

function emptyProjectedSpace(cellText: string, survStart: number, survEnd: number): ProjectedSpace {
  return {
    text: cellText,
    survStart,
    survEnd,
    rawVisStart: survStart,
    rawVisEnd: survEnd,
    rawToProj: new Int32Array(0),
    intactOwnerSpans: [],
    effSurvived: 0,
    ocIntactCoversAllVisible: false,
    rawIntactContiguous: false,
  };
}

export function projectCellLinks(
  cellText: string,
  oc: number,
  ownerOf: Int32Array,
  kept: Text,
  origPosOf: Int32Array,
  survStart: number,
  survEnd: number,
  totalSurvived: number,
  origCellLen: number,
): ProjectedCell {
  const dest = analyzeCellLinks(cellText, oc, ownerOf, kept, origPosOf);
  const emptySpace = emptyProjectedSpace(cellText, survStart, survEnd);
  const insideDestResult = (): ProjectedCell => ({
    vis: emptySpace,
    raw: emptySpace,
    ocHasIntactLink: false,
    hasEmptyIntact: false,
    insideLinkDest: true,
    anyHidden: true,
  });
  if (dest.anyHidden && !dest.hasVisibleWord) return insideDestResult();

  const runProjection = (
    shouldKeep: (
      span: LinkSpan,
      rawStart: number,
      rawEnd: number,
      cur: string,
      projToRaw: readonly number[],
    ) => boolean,
    checkIntactCoverage: boolean,
  ): ProjectedSpace => {
    const projectRange = (text: string, map: number[]): { readonly text: string; readonly map: number[] } => {
      let cur = text;
      let projToRaw = map;
      for (;;) {
        const spans = findLinkSpans(cur);
        if (spans.length === 0) break;
        let out = "";
        const nextProjToRaw: number[] = [];
        let cursor = 0;
        let changed = false;
        for (const span of spans) {
          if (span.start < cursor) continue;
          const rawStart = projToRaw[span.start]!;
          const rawEnd = projToRaw[span.end - 1]! + 1;
          if (shouldKeep(span, rawStart, rawEnd, cur, projToRaw)) {
            if (span.labelEnd > span.labelStart) {
              const inner = projectRange(
                cur.slice(span.labelStart, span.labelEnd),
                projToRaw.slice(span.labelStart, span.labelEnd),
              );
              if (inner.text.length < span.labelEnd - span.labelStart) {
                out += cur.slice(cursor, span.labelStart) + inner.text + cur.slice(span.labelEnd, span.end);
                for (let k = cursor; k < span.labelStart; k++) nextProjToRaw.push(projToRaw[k]!);
                for (const r of inner.map) nextProjToRaw.push(r);
                for (let k = span.labelEnd; k < span.end; k++) nextProjToRaw.push(projToRaw[k]!);
                cursor = span.end;
                changed = true;
              }
            }
            continue;
          }
          out += cur.slice(cursor, span.start) + cur.slice(span.labelStart, span.labelEnd);
          for (let k = cursor; k < span.start; k++) nextProjToRaw.push(projToRaw[k]!);
          for (let k = span.labelStart; k < span.labelEnd; k++) nextProjToRaw.push(projToRaw[k]!);
          cursor = span.end;
          changed = true;
        }
        if (!changed) break;
        out += cur.slice(cursor);
        for (let k = cursor; k < cur.length; k++) nextProjToRaw.push(projToRaw[k]!);
        if (out.length >= cur.length) break;
        cur = out;
        projToRaw = nextProjToRaw;
      }
      return { text: cur, map: projToRaw };
    };
    const projected = projectRange(
      cellText,
      Array.from({ length: cellText.length }, (_, i) => i),
    );
    const cur = projected.text;
    const projToRaw = projected.map;
    let tStart = 0;
    while (tStart < cur.length && /\s/.test(cur[tStart]!)) tStart++;
    let tEnd = cur.length;
    while (tEnd > tStart && /\s/.test(cur[tEnd - 1]!)) tEnd--;
    let pStart = Number.POSITIVE_INFINITY;
    let pEnd = -1;
    let rStart = Number.POSITIVE_INFINITY;
    let rEnd = -1;
    let count = 0;
    for (let i = tStart; i < tEnd; i++) {
      const r = projToRaw[i]!;
      if (ownerOf[r] !== oc || dest.hidden[r] === 1) continue;
      count++;
      if (i < pStart) pStart = i;
      if (i + 1 > pEnd) pEnd = i + 1;
      if (r < rStart) rStart = r;
      if (r + 1 > rEnd) rEnd = r + 1;
    }
    if (count === 0) return emptySpace;
    const rawToProj = new Int32Array(cellText.length).fill(-1);
    for (let i = 0; i < projToRaw.length; i++) rawToProj[projToRaw[i]!] = i;
    const intactOwnerSpans: IntactOwnerSpan[] = [];
    for (const item of dest.intactOwners) {
      let pFirst = Number.POSITIVE_INFINITY;
      let pLast = -1;
      for (let r = item.rawStart; r < item.rawEnd; r++) {
        const p = rawToProj[r] ?? -1;
        if (p >= 0) {
          if (p < pFirst) pFirst = p;
          if (p > pLast) pLast = p;
        }
      }
      if (pLast >= pFirst) intactOwnerSpans.push({ owner: item.owner, projStart: pFirst, projEnd: pLast + 1 });
    }
    let ocIntactCoversAllVisible = false;
    let rawIntactContiguous = false;
    let destCredit = 0;
    if (checkIntactCoverage && dest.ocIntactSpans.length > 0) {
      const inOcIntact = new Uint8Array(cur.length);
      const inOcIntactRaw = new Uint8Array(cellText.length);
      for (const item of dest.ocIntactSpans) {
        for (let r = item.rawStart; r < item.rawEnd; r++) {
          inOcIntactRaw[r] = 1;
          const p = rawToProj[r] ?? -1;
          if (p >= 0) inOcIntact[p] = 1;
        }
      }
      ocIntactCoversAllVisible = true;
      for (let i = 0; i < cur.length; i++) {
        if (!WORD_CHAR.test(cur[i]!)) continue;
        const r = projToRaw[i]!;
        if (ownerOf[r] === oc) continue;
        if (dest.syntaxOrDest[r] === 1 && inOcIntact[i] === 1) continue;
        ocIntactCoversAllVisible = false;
        break;
      }
      rawIntactContiguous = true;
      for (let r = rStart; r < rEnd; r++) {
        if (dest.hidden[r] === 1) {
          rawIntactContiguous = false;
          break;
        }
        if (ownerOf[r] === oc) continue;
        if (dest.syntaxOrDest[r] === 1 && inOcIntactRaw[r] === 1) continue;
        rawIntactContiguous = false;
        break;
      }
      for (const item of dest.ocIntactSpans) {
        if (
          dest.ocIntactSpans.some(
            (other) => other !== item && other.rawStart <= item.rawStart && other.rawEnd >= item.rawEnd,
          )
        ) {
          continue;
        }
        if (item.origDestEnd <= item.origDestStart || item.destEnd <= item.destStart) continue;
        let origDestOwned = 0;
        for (let i = tStart; i < tEnd; i++) {
          const r = projToRaw[i]!;
          if (ownerOf[r] !== oc || dest.hidden[r] === 1) continue;
          const origPos = origPosOf[r]!;
          if (origPos >= item.origDestStart && origPos < item.origDestEnd) origDestOwned++;
        }
        let spanDestEdits = 0;
        for (let r = item.destStart; r < item.destEnd; r++) {
          if (rawToProj[r] === -1 || dest.hidden[r] === 1) continue;
          if (ownerOf[r] === -1) spanDestEdits++;
        }
        const replacedDest = Math.max(0, item.origDestEnd - item.origDestStart - origDestOwned);
        destCredit += Math.min(replacedDest, spanDestEdits);
      }
    }
    return {
      text: cur,
      survStart: pStart,
      survEnd: pEnd,
      rawVisStart: rStart,
      rawVisEnd: rEnd,
      rawToProj,
      intactOwnerSpans,
      effSurvived: Math.min(origCellLen, Math.min(totalSurvived, count) + destCredit),
      ocIntactCoversAllVisible,
      rawIntactContiguous,
    };
  };

  const neighborSpanIsLive = (
    cur: string,
    span: LinkSpan,
    projToRaw: readonly number[],
    neighborOwner: number,
  ): boolean => {
    const orig = matchOrigNeighborSpan(kept, origPosOf, ownerOf, neighborOwner, cur, span, projToRaw);
    if (orig === null) return false;
    const label = cur.slice(span.labelStart, span.labelEnd);
    if (label.trim() !== "") {
      let hasNeighborWord = false;
      let hasNeighborSymbol = false;
      let hasNeighborIntactChild = false;
      let hasForeignWord = false;
      for (let k = span.labelStart; k < span.labelEnd; k++) {
        const r = projToRaw[k]!;
        const ch = cur[k]!;
        const origPos = origPosOf[r]!;
        const inOrigLabel = orig.origLabelRanges.some(([ls, le]) => origPos >= ls && origPos < le);
        if (dest.intactAnyOwner[r] === neighborOwner) {
          if (inOrigLabel) hasNeighborIntactChild = true;
        } else if (ownerOf[r] === neighborOwner && dest.syntaxOrDest[r] === 0) {
          if (inOrigLabel) {
            if (WORD_CHAR.test(ch)) hasNeighborWord = true;
            else if (/\S/.test(ch)) hasNeighborSymbol = true;
          }
        } else if (ownerOf[r] !== neighborOwner && dest.syntaxOrDest[r] === 0 && WORD_CHAR.test(ch)) {
          hasForeignWord = true;
        }
      }
      return hasNeighborWord || hasNeighborIntactChild || (hasNeighborSymbol && !hasForeignWord);
    }
    if (!orig.allMatchedEmpty) return false;
    for (let k = span.destStart; k < span.destEnd; k++) {
      const r = projToRaw[k]!;
      if (ownerOf[r] !== neighborOwner || !WORD_CHAR.test(cur[k]!)) continue;
      const origPos = origPosOf[r]!;
      if (orig.origDestRanges.some(([ds, de]) => origPos >= ds && origPos < de)) return true;
    }
    return false;
  };

  const hasLiveNeighborSpan = (cur: string, span: LinkSpan, projToRaw: readonly number[]): boolean =>
    spanNeighborOwners(cur, span, projToRaw, ownerOf, oc).some((neighborOwner) =>
      neighborSpanIsLive(cur, span, projToRaw, neighborOwner),
    );

  const vis = dest.hasEmptyIntact
    ? emptySpace
    : runProjection((span, _rawStart, _rawEnd, cur, projToRaw) => {
        const label = cur.slice(span.labelStart, span.labelEnd);
        if (label.trim() !== "") return false;
        if (hasLiveNeighborSpan(cur, span, projToRaw)) return true;
        for (let k = span.start; k < span.end; k++) {
          if (dest.hidden[projToRaw[k]!] === 1) return false;
        }
        return true;
      }, false);

  const raw =
    dest.ocHasIntactLink || dest.hasEmptyIntact
      ? runProjection((span, rawStart, rawEnd, cur, projToRaw) => {
          if (dest.allIntactKeys.has(`${rawStart}:${rawEnd}`)) return true;
          if (hasLiveNeighborSpan(cur, span, projToRaw)) return true;
          let hasOcChar = false;
          let touchesHidden = false;
          for (let k = span.start; k < span.end; k++) {
            const r = projToRaw[k]!;
            if (ownerOf[r] === oc) hasOcChar = true;
            if (dest.hidden[r] === 1) touchesHidden = true;
          }
          if (touchesHidden) return false;
          if (!hasOcChar) return true;
          return cur.slice(span.labelStart, span.labelEnd).trim() === "";
        }, true)
      : emptySpace;

  if (vis.effSurvived === 0 && raw.effSurvived === 0) return insideDestResult();
  return {
    vis,
    raw,
    ocHasIntactLink: dest.ocHasIntactLink,
    hasEmptyIntact: dest.hasEmptyIntact,
    insideLinkDest: false,
    anyHidden: dest.anyHidden,
  };
}

export function unwrapNonEmptyLinks(text: string): string {
  let cur = text;
  for (;;) {
    let out = "";
    let cursor = 0;
    for (const span of findLinkSpans(cur)) {
      if (span.start < cursor) continue;
      const label = cur.slice(span.labelStart, span.labelEnd);
      if (label.trim() === "") continue;
      out += cur.slice(cursor, span.start) + label;
      cursor = span.end;
    }
    if (cursor === 0) break;
    out += cur.slice(cursor);
    if (out.length >= cur.length) break;
    cur = out;
  }
  return cur;
}

function hasBoundaryClose(text: string, close: string): boolean {
  let at = text.indexOf(close);
  while (at >= 0) {
    const after = at + close.length < text.length ? text[at + close.length]! : " ";
    if (!WORD_CHAR.test(after)) return true;
    at = text.indexOf(close, at + 1);
  }
  return false;
}

function hasBoundaryOpen(text: string, open: string): boolean {
  let at = text.indexOf(open);
  while (at >= 0) {
    const before = at > 0 ? text[at - 1]! : " ";
    if (!WORD_CHAR.test(before)) return true;
    at = text.indexOf(open, at + 1);
  }
  return false;
}

export function stripTokenWrappers(
  prefix: string,
  suffix: string,
  outsideLeft: string,
  outsideRight: string,
): { readonly prefix: string; readonly suffix: string } {
  let p = prefix;
  let s = suffix;
  for (;;) {
    let changed = false;
    if (END_PUNCT.test(s)) {
      s = s.replace(END_PUNCT, "");
      changed = true;
      continue;
    }
    for (const [open, close] of PAIR_WRAPPERS) {
      if (p.startsWith(open) && s.endsWith(close)) {
        p = p.slice(open.length);
        s = s.slice(0, s.length - close.length);
        changed = true;
        break;
      }
      if (p.startsWith(open) && hasBoundaryClose(outsideRight, close)) {
        p = p.slice(open.length);
        changed = true;
        break;
      }
      if (s.endsWith(close) && hasBoundaryOpen(outsideLeft, open)) {
        s = s.slice(0, s.length - close.length);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return { prefix: p, suffix: s };
}
