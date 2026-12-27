import * as Y from "yjs";
import {
  activeMvGenClients,
  BASE_FILL_FLOOR,
  BASE_META,
  collectNonSeedNewlines,
  createCausalOracle,
  digest,
  MV_NEWLINES_PREFIX,
  MV_SEED_BLOCKS_PREFIX,
  pushList,
  readMvMeta,
  readNonSeedNewlines,
  readSpanLogs,
  recordNonSeedNewlines,
  startShared,
  textSeedBounds,
  writeTextDetailed,
  type CausalOracle,
} from "./base-entries";
import type { BaseDocumentSpec } from "./base-schema";
import {
  clampContentEnd,
  coalesceBlockRanges,
  ended,
  findByClock,
  hasNumInRange,
  rangesOverlap,
  subtractBlockRanges,
  type EffectiveOwnerSpans,
  type SpanClaim,
  type TextChange,
} from "./base-seq-align";
import {
  collectNewlineOffsets,
  decodeBlockRangeList,
  decodeNumberList,
  decodeSpanClaims,
  encodeSpanClaims,
  foldSpanClaims,
  mergeWriterSpanClaims,
  prevInSorted,
} from "./base-filter-align";
import {
  collectRawBlockRanges,
  collectRawScalarInfo,
  encodeSeedBlocks,
  encodeSeedNewlines,
  isReadableBase,
  legacyEditedScalarPaths,
  scalarWasUnwrappedBefore,
} from "./base-text-ast";
import {
  charOffsetInItem,
  clockAtViewOffset,
  inBlockRange,
  isNonBlankNonBlockLine,
  trimItemTrailingBlanks,
  type BlockRange,
  type PreHeaderOriginCheck,
  type ScalarMvEntry,
  type TextEditSpan,
} from "./base-text-bleed";

export {
  BASE_FILL_FLOOR,
  fixedFill,
  MV_GEN_PREFIX,
  MV_NEWLINES_PREFIX,
  MV_PREFIX,
  MV_SEED_BLOCKS_PREFIX,
  MV_WRITER_PREFIX,
  recordScalarMvDiff,
  startShared,
  writeText,
} from "./base-entries";
export { lineRuns, rebaseText, type TextChange } from "./base-seq-align";
export { keepMergedIfConcurrent } from "./base-filter-align";
export { isReadableBase, keepsComments, patchTogether, rememberReadable, withSaved } from "./base-text-ast";
export { hasNonConcurrentDivergence, hasThreeWayBleed, matchViewConfigs, matchViewIndices, threeWayConcurrentScalars } from "./base-text-bleed";

const SOURCE_BASE_KEY = "sourceBase";
export const TEXT_PREFIX = "text:";
export const TEXT_OF_KEY = "textOf";
const REMEMBERED = 4;

export interface BaseTextDelta {
  retain?: number;
  insert?: string | object;
  delete?: number;
}

const hashed = new Map<string, string>();

function hashOf(source: string): string {
  const known = hashed.get(source);
  if (known !== undefined) return known;
  const hash = digest(source);
  hashed.set(source, hash);
  if (hashed.size > REMEMBERED) hashed.delete(hashed.keys().next().value!);
  return hash;
}

function namedText(meta: Y.Map<unknown>): { name: string; text: Y.Text } | null {
  const sourceBase = meta.get(SOURCE_BASE_KEY);
  const textOf = meta.get(TEXT_OF_KEY);
  if (typeof sourceBase !== "string" || typeof textOf !== "string") return null;
  const [name, hash] = textOf.split(":");
  const text = meta.get(TEXT_PREFIX + name);
  return text instanceof Y.Text && hash === hashOf(sourceBase) ? { name: name!, text } : null;
}

export function activeYText(meta: Y.Map<unknown>): Y.Text | null {
  return namedText(meta)?.text ?? null;
}

export function mergingText(meta: Y.Map<unknown>): string | null {
  const raw = namedText(meta)?.text.toJSON();
  if (raw === undefined) return null;
  const source = String(meta.get(SOURCE_BASE_KEY)).endsWith("\n") ? ended(raw) : raw;
  return isReadableBase(source) ? source : null;
}

interface YTextItemMeta {
  raw: Y.Item;
  client: number;
  clock: number;
  endClock: number;
  from: number;
  to: number;
  deleted: boolean;
  isSeed: boolean;
  origin: Y.ID | null;
  rightOrigin: Y.ID | null;
  str?: string;
  bomAtStart?: boolean;
  prevWasCr?: boolean;
}

function readSeedNewlines(meta: Y.Map<unknown>, activeGen: string, seedStart: number, seedEnd: number): number[] {
  const stored = decodeNumberList(meta.get(MV_NEWLINES_PREFIX + activeGen));
  if (stored !== null) return stored;
  const baselineRaw = meta.get("baseline");
  const activeGenHash = activeGen.split(".")[0]!.split("-")[0]!;
  if (typeof baselineRaw === "string" && seedStart >= 0 && seedEnd - seedStart === baselineRaw.length && hashOf(baselineRaw) === activeGenHash) {
    return collectNewlineOffsets(baselineRaw);
  }
  return [];
}

function readSeedRawBlocks(meta: Y.Map<unknown>, activeGen: string, seedStart: number, seedEnd: number): readonly BlockRange[] | null {
  const stored = decodeBlockRangeList(meta.get(MV_SEED_BLOCKS_PREFIX + activeGen));
  if (stored !== null) return stored;
  const baselineRaw = meta.get("baseline");
  const activeGenHash = activeGen.split(".")[0]!.split("-")[0]!;
  if (typeof baselineRaw === "string" && seedStart >= 0 && seedEnd - seedStart === baselineRaw.length && hashOf(baselineRaw) === activeGenHash) {
    return collectRawBlockRanges(baselineRaw);
  }
  return null;
}

function recordClientBlockSpans(
  meta: Y.Map<unknown>,
  clientID: number,
  beforeRaw: string | null,
  prevTextOfItem: Y.Item | null,
  ownTextOfItem: Y.Item | null,
): void {
  const doc = meta.doc;
  const active = namedText(meta);
  if (!doc || !active) return;
  const rawText = active.text.toJSON();
  const { seedClient, seedStart, seedEnd } = textSeedBounds(doc, active.text);
  const seedRaw = readSeedRawBlocks(meta, active.name, seedStart, seedEnd);
  const { writerLogs, maxRev } = readSpanLogs(meta, active.name);
  if (!rawText.includes("|") && !rawText.includes(">") && (seedRaw === null || seedRaw.length === 0) && writerLogs.length === 0) return;
  const scalarInfo = collectRawScalarInfo(rawText);
  if (scalarInfo === null) return;
  const { blocks, nonBlockScalars } = scalarInfo;
  const foundByOwnerBlock = new Map<string, { owner: number; list: BlockRange[] }>();
  const clearTriggersByOwner = new Map<number, Array<{ start: number; end: number; byClient: number; byClock: number; keyHash: number }>>();
  const liveBlockByOwner = new Map<number, Array<{ start: number; end: number }>>();
  const liveItemDocPos = new Map<Y.Item, number>();
  const liveItemSpans: Array<{ start: number; end: number; item: Y.Item; isSeed: boolean }> = [];
  const deletedItemDocPos = new Map<Y.Item, number>();
  const hasContentTriggers: Array<{ owner: number; start: number; end: number }> = [];
  const whitespaceNonBlock: Array<{ owner: number; start: number; end: number; item: Y.Item }> = [];
  const legacyNonBlockCandidates: Array<{ owner: number; start: number; end: number; hasContent: boolean; unwrapped?: boolean; item: Y.Item; byClient?: number; byClock?: number; keyHash?: number }> = [];
  const addSpan = (map: Map<number, Array<{ start: number; end: number }>>, owner: number, start: number, end: number) => {
    if (end > start) pushList(map, owner, { start, end });
  };
  const addClearTrigger = (owner: number, start: number, end: number, byClient: number, byClock: number, keyHash: number) => {
    if (end > start) pushList(clearTriggersByOwner, owner, { start, end, byClient, byClock, keyHash });
  };
  const mvGenClients = activeMvGenClients(meta, active.name, clientID);
  let pos = 0;
  let bi = 0;
  for (let item = active.text._start; item !== null; item = item.right) {
    if (item.deleted) {
      deletedItemDocPos.set(item, pos);
      continue;
    }
    if (!(item.content instanceof Y.ContentString)) continue;
    const str = item.content.str;
    const len = str.length;
    const itemStart = pos;
    const itemEnd = pos + len;
    pos = itemEnd;
    liveItemDocPos.set(item, itemStart);
    const isSeed = item.id.client === seedClient && item.id.clock >= seedStart && item.id.clock < seedEnd;
    liveItemSpans.push({ start: itemStart, end: itemEnd, item, isSeed });
    const owner = isSeed ? -1 : item.id.client;
    const baseClock = isSeed ? item.id.clock - seedStart : item.id.clock;
    const itemBlocks: BlockRange[] = [];
    while (bi < blocks.length && blocks[bi]!.end <= itemStart) bi += 1;
    for (let k = bi; k < blocks.length && blocks[k]!.start < itemEnd; k++) {
      const b = blocks[k]!;
      const ovStart = Math.max(itemStart, b.start);
      const ovEnd = Math.min(itemEnd, b.end);
      if (ovEnd > ovStart) {
        const bCe = b.contentEnd ?? b.end;
        const rStart = baseClock + (ovStart - itemStart);
        const rEnd = baseClock + (ovEnd - itemStart);
        const sub = str.slice(ovStart - itemStart, ovEnd - itemStart);
        const lineStart = rawText.lastIndexOf("\n", ovStart - 1) + 1;
        const startsLine = /^[ \t]*$/.test(rawText.slice(lineStart, ovStart));
        const trimmed = ovEnd < bCe ? trimItemTrailingBlanks(sub, startsLine) : 0;
        const contentEnd =
          ovEnd < bCe
            ? trimmed < sub.length || sub[sub.length - 1] === "\n"
              ? rStart + trimmed
              : rEnd + 1
            : Math.max(rStart, Math.min(rEnd, baseClock + (bCe - itemStart)));
        const range: BlockRange = { start: rStart, contentEnd, end: rEnd, indent: b.indent, keyHash: b.keyHash };
        itemBlocks.push(range);
        addSpan(liveBlockByOwner, owner, rStart, rEnd);
        const bk = `${owner}\0${k}`;
        const entry = foundByOwnerBlock.get(bk);
        if (entry) entry.list.push(range);
        else foundByOwnerBlock.set(bk, { owner, list: [range] });
      }
    }
    const nonBlock = subtractBlockRanges([{ start: baseClock, end: baseClock + len, indent: 0 }], itemBlocks);
    for (const r of nonBlock) {
      const hasContent = /\S/.test(str.slice(r.start - baseClock, r.end - baseClock));
      const docOffset = itemStart + (r.start - baseClock);
      if (hasContent) hasContentTriggers.push({ owner, start: r.start, end: r.end });
      else whitespaceNonBlock.push({ owner, start: r.start, end: r.end, item });
      if (owner >= 0 && !mvGenClients.has(owner)) {
        if (hasContent || isNonBlankNonBlockLine(rawText, docOffset, blocks)) {
          legacyNonBlockCandidates.push({ owner, start: r.start, end: r.end, hasContent, item });
        }
      }
    }
  }
  const foundBlocksByOwner = new Map<number, BlockRange[]>();
  for (const { owner, list } of foundByOwnerBlock.values()) {
    for (const r of coalesceBlockRanges(list, true)) pushList(foundBlocksByOwner, owner, r);
  }
  const effectiveByOwner = foldSpanClaims(seedRaw, writerLogs);
  const ownClearClock = ownTextOfItem?.id.clock ?? 0;
  const clearOriginFor = (keyHash: number | undefined, sc?: { start: number; end: number }): { byClient: number; byClock: number } => {
    const legacyPrev =
      prevTextOfItem !== null &&
      prevTextOfItem.id.client !== clientID &&
      prevTextOfItem.id.client !== seedClient &&
      !mvGenClients.has(prevTextOfItem.id.client);
    const scHit = sc !== undefined ? liveItemSpans.find((sp) => sc.start >= sp.start && sc.start < sp.end) : undefined;
    const legacyHit =
      scHit !== undefined &&
      !scHit.isSeed &&
      scHit.item.id.client < BASE_FILL_FLOOR &&
      !mvGenClients.has(scHit.item.id.client) &&
      !(effectiveByOwner.get(scHit.item.id.client)?.blocks.some((b) => scHit.item.id.clock >= b.start && scHit.item.id.clock < b.end) ?? false);
    if ((legacyPrev || legacyHit) && scalarWasUnwrappedBefore(beforeRaw, rawText, blocks, keyHash, sc)) {
      if (legacyPrev) return { byClient: prevTextOfItem.id.client, byClock: prevTextOfItem.id.clock };
      if (legacyHit) return { byClient: scHit.item.id.client, byClock: scHit.item.id.clock };
    }
    return { byClient: clientID, byClock: ownClearClock };
  };
  for (const hc of hasContentTriggers) {
    const eff = effectiveByOwner.get(hc.owner);
    if (!eff || eff.blocks.length === 0) continue;
    for (const r of eff.blocks) {
      const start = Math.max(r.start, hc.start);
      const end = Math.min(r.end, hc.end);
      if (end > start) {
        const who = clearOriginFor(r.keyHash);
        addClearTrigger(hc.owner, start, end, who.byClient, who.byClock, r.keyHash ?? 0);
      }
    }
  }
  let allItemsByClient: Map<number, Y.Item[]> | null = null;
  const sortedAllClients = new Set<number>();
  const getItemsByClient = (): Map<number, Y.Item[]> => {
    if (allItemsByClient === null) {
      allItemsByClient = new Map();
      for (let item = active.text._start; item !== null; item = item.right) pushList(allItemsByClient, item.id.client, item);
    }
    return allItemsByClient;
  };
  const originDocPosOf = (start: Y.Item): number | null => {
    const seen = new Set<Y.Item>();
    for (let cur: Y.Item | null = start; cur !== null && !seen.has(cur); ) {
      seen.add(cur);
      if (!cur.origin) return 0;
      const orig: Y.Item | null = findByClock(getItemsByClient(), sortedAllClients, cur.origin.client, cur.origin.clock, (x) => x.id.clock, (x) => x.id.clock + x.length);
      if (!orig) return null;
      if (!orig.deleted) {
        const origStart = liveItemDocPos.get(orig);
        return origStart !== undefined ? origStart + (cur.origin.clock - orig.id.clock) + 1 : null;
      }
      cur = orig;
    }
    return null;
  };
  const findStraddlingScalar = (posAt: number, blockKeyHash: number | undefined) =>
    nonBlockScalars.find(
      (sc) =>
        sc.entryStart <= posAt &&
        posAt <= sc.start &&
        (blockKeyHash === undefined || blockKeyHash === 0 || sc.keyHash === blockKeyHash),
    ) ?? null;
  const straddlesScalar = (cur: Y.Item, posAt: number, blockKeyHash: number | undefined) => {
    const direct = findStraddlingScalar(posAt, blockKeyHash);
    if (direct !== null) return direct;
    const originPos = originDocPosOf(cur);
    return originPos !== null ? findStraddlingScalar(originPos, blockKeyHash) : null;
  };
  const unwrappedScalarFor = (
    ws: { owner: number; start: number; end: number; item: Y.Item },
    ownBlock: BlockRange | undefined,
  ): { start: number; end: number; keyHash: number } | null => {
    const exactOwnHeader = ownBlock !== undefined && ownBlock.start < ws.start;
    for (let cur = ws.item.left, steps = 0; cur !== null && (exactOwnHeader || steps < 64); cur = cur.left, steps += 1) {
      if (cur.deleted) {
        const curDocPos = deletedItemDocPos.get(cur);
        if (curDocPos === undefined) return null;
        const cIsSeed = cur.id.client === seedClient && cur.id.clock >= seedStart && cur.id.clock < seedEnd;
        const cOwner = cIsSeed ? -1 : cur.id.client;
        const cStart = cIsSeed ? cur.id.clock - seedStart : cur.id.clock;
        const cEnd = cStart + cur.length;
        if (exactOwnHeader) {
          if (cOwner === ws.owner && ownBlock.start >= cStart && ownBlock.start < cEnd) {
            return straddlesScalar(cur, curDocPos, ownBlock.keyHash);
          }
        } else {
          const hostBlocks = effectiveByOwner.get(cOwner)?.blocks.filter((b) => b.start >= cStart && b.start < cEnd);
          if (hostBlocks && hostBlocks.length > 0) {
            for (const hb of hostBlocks) {
              const sc = straddlesScalar(cur, curDocPos, hb.keyHash);
              if (sc !== null) return sc;
            }
            if (!nonBlockScalars.some((sc) => sc.start <= curDocPos && curDocPos <= sc.end)) return null;
          }
        }
      } else if (!exactOwnHeader && cur.content instanceof Y.ContentString) {
        const cPos = liveItemDocPos.get(cur);
        const cLen = cur.content.str.length;
        if (cPos === undefined || blocks.some((b) => rangesOverlap(cPos, cPos + cLen, b.start, b.end))) return null;
      }
    }
    return null;
  };
  if (effectiveByOwner.size > 0) {
    for (const ws of whitespaceNonBlock) {
      const ownBlock = effectiveByOwner.get(ws.owner)?.blocks.find((b) => rangesOverlap(b.start, b.end, ws.start, ws.end));
      const isLegacyOwner = ws.owner >= 0 && !mvGenClients.has(ws.owner);
      if (ownBlock === undefined && !isLegacyOwner) continue;
      const sc = unwrappedScalarFor(ws, ownBlock);
      if (sc === null) continue;
      const kh = ownBlock?.keyHash ?? sc.keyHash;
      const who = clearOriginFor(kh, sc);
      addClearTrigger(ws.owner, ws.start, ws.end, who.byClient, who.byClock, kh);
      if (isLegacyOwner && ownBlock === undefined) {
        legacyNonBlockCandidates.push({ owner: ws.owner, start: ws.start, end: ws.end, hasContent: false, unwrapped: true, item: ws.item, byClient: who.byClient, byClock: who.byClock, keyHash: kh });
      }
    }
  }
  const nextRev = maxRev + 1;
  const newClaims: SpanClaim[] = [];
  for (const [owner, foundList] of foundBlocksByOwner) {
    const effBlocks = effectiveByOwner.get(owner)?.blocks ?? [];
    for (const b of foundList) {
      const bCe = b.contentEnd ?? b.end;
      const bKh = b.keyHash ?? 0;
      const covering = effBlocks.filter((r) => {
        if (!rangesOverlap(r.start, r.end, b.start, b.end) || r.indent > b.indent || (r.keyHash ?? 0) !== bKh) return false;
        const ovStart = Math.max(r.start, b.start);
        const ovEnd = Math.min(r.end, b.end);
        return clampContentEnd(ovStart, ovEnd, r.contentEnd ?? r.end) === clampContentEnd(ovStart, ovEnd, bCe);
      });
      const needed = covering.length > 0 ? subtractBlockRanges([b], covering) : [b];
      for (const piece of needed) {
        newClaims.push({ owner, start: piece.start, contentEnd: piece.contentEnd ?? piece.end, end: piece.end, indent: piece.indent, rev: nextRev, keyHash: piece.keyHash ?? 0, byClient: clientID, byClock: ownClearClock });
      }
    }
  }
  for (const [owner, eff] of effectiveByOwner) {
    const triggers = clearTriggersByOwner.get(owner);
    if (!triggers || triggers.length === 0 || eff.blocks.length === 0) continue;
    for (const r of eff.blocks) {
      for (const s of triggers) {
        const start = Math.max(r.start, s.start);
        const end = Math.min(r.end, s.end);
        if (end > start) {
          newClaims.push({ owner, start, contentEnd: end, end, indent: -1, rev: nextRev, keyHash: s.keyHash || (r.keyHash ?? 0), byClient: s.byClient, byClock: s.byClock });
        }
      }
    }
  }
  if (legacyNonBlockCandidates.length > 0 && effectiveByOwner.size > 0) {
    const itemsByClient = getItemsByClient();
    const effBlockAt = (owner: number, clock: number): BlockRange | undefined =>
      effectiveByOwner.get(owner)?.blocks.find((b) => clock >= b.start && clock < b.end);
    const isTrailingBlankAt = (owner: number, clock: number): boolean =>
      effectiveByOwner.get(owner)?.blocks.some((b) => clock >= (b.contentEnd ?? b.end) && clock < b.end) ?? false;
    const originInEffBlock = (startItem: Y.Item): BlockRange | undefined => {
      const seen = new Set<Y.Item>();
      let cur: Y.Item | null = startItem;
      while (cur !== null && !seen.has(cur)) {
        seen.add(cur);
        if (!cur.origin) return undefined;
        const orig: Y.Item | null = findByClock(itemsByClient, sortedAllClients, cur.origin.client, cur.origin.clock, (x) => x.id.clock, (x) => x.id.clock + x.length);
        if (!orig) return undefined;
        const origIsSeed = orig.id.client === seedClient && cur.origin.clock >= seedStart && cur.origin.clock < seedEnd;
        const origOwner = origIsSeed ? -1 : orig.id.client;
        const origClock = origIsSeed ? cur.origin.clock - seedStart : cur.origin.clock;
        const hit = effBlockAt(origOwner, origClock);
        if (hit !== undefined) return hit;
        if (orig.deleted) {
          cur = orig;
          continue;
        }
        if (origOwner >= 0 && !mvGenClients.has(origOwner)) {
          const liveBlk = liveBlockByOwner.get(origOwner);
          if (!(liveBlk?.some((b) => origClock >= b.start && origClock < b.end) ?? false)) {
            cur = orig;
            continue;
          }
        }
        return undefined;
      }
      return undefined;
    };
    for (const cand of legacyNonBlockCandidates) {
      if (!cand.hasContent && !cand.unwrapped && isTrailingBlankAt(cand.owner, cand.start)) continue;
      const effClears = effectiveByOwner.get(cand.owner)?.clears;
      if (effClears?.some((c) => cand.start >= c.start && cand.end <= c.end)) continue;
      if (cand.unwrapped) {
        newClaims.push({ owner: cand.owner, start: cand.start, contentEnd: cand.end, end: cand.end, indent: -1, rev: nextRev, keyHash: cand.keyHash ?? 0, byClient: cand.byClient ?? clientID, byClock: cand.byClock ?? ownClearClock });
        continue;
      }
      const effBlock = effectiveByOwner.get(cand.owner)?.blocks.find((b) => cand.start >= b.start && cand.start < b.end);
      if (effBlock !== undefined) {
        if (cand.hasContent) continue;
        const who = clearOriginFor(effBlock.keyHash);
        newClaims.push({ owner: cand.owner, start: cand.start, contentEnd: cand.end, end: cand.end, indent: -1, rev: nextRev, keyHash: effBlock.keyHash ?? 0, byClient: who.byClient, byClock: who.byClock });
      } else {
        const origBlock = originInEffBlock(cand.item);
        if (origBlock !== undefined) {
          newClaims.push({ owner: cand.owner, start: cand.start, contentEnd: cand.end, end: cand.end, indent: -1, rev: nextRev, keyHash: origBlock.keyHash ?? 0, byClient: cand.owner, byClock: cand.item.id.clock });
        }
      }
    }
  }
  if (newClaims.length === 0) return;
  const ownKey = `${MV_SEED_BLOCKS_PREFIX}${active.name}\u0001${clientID}`;
  const existingOwn = decodeSpanClaims(meta.get(ownKey)) ?? [];
  const merged = mergeWriterSpanClaims(existingOwn, newClaims);
  const encoded = encodeSpanClaims(merged);
  if (meta.get(ownKey) !== encoded) meta.set(ownKey, encoded);
}

export function ensureSeedBlocks(meta: Y.Map<unknown>, prevBaseline: unknown): void {
  if (typeof prevBaseline !== "string") return;
  const textOf = meta.get(TEXT_OF_KEY);
  if (typeof textOf !== "string") return;
  const gen = textOf.split(":")[0];
  if (!gen) return;
  const genHash = gen.split(".")[0]!.split("-")[0]!;
  if (hashOf(prevBaseline) !== genHash) return;
  if (!meta.has(MV_SEED_BLOCKS_PREFIX + gen)) meta.set(MV_SEED_BLOCKS_PREFIX + gen, encodeSeedBlocks(prevBaseline));
  if (!meta.has(MV_NEWLINES_PREFIX + gen)) meta.set(MV_NEWLINES_PREFIX + gen, encodeSeedNewlines(prevBaseline));
}

function ytextProvenance(
  doc: Y.Doc,
  ytext: Y.Text,
  meta: Y.Map<unknown>,
  activeGen: string,
  mvGenClients: ReadonlySet<number>,
): { editSpans: TextEditSpan[]; isPreHeader: PreHeaderOriginCheck } {
  const { seedClient, seedStart, seedEnd } = textSeedBounds(doc, ytext);
  const editSpans: TextEditSpan[] = [];
  const liveItems: YTextItemMeta[] = [];
  const byClient = new Map<number, YTextItemMeta[]>();
  let rawOffset = 0;
  let viewOffset = 0;
  let prevWasCr = false;
  for (let item = ytext._start; item !== null; item = item.right) {
    const client = item.id.client;
    const isSeed = client >= BASE_FILL_FLOOR || (client === seedClient && item.id.clock < seedEnd);
    if (item.deleted || !(item.content instanceof Y.ContentString)) {
      pushList(byClient, client, { raw: item, client, clock: item.id.clock, endClock: item.id.clock + item.length, from: viewOffset, to: viewOffset, deleted: item.deleted, isSeed, origin: item.origin, rightOrigin: item.rightOrigin });
      continue;
    }
    const str = item.content.str;
    const fromRaw = rawOffset;
    const fromView = viewOffset;
    const fromPrevCr = prevWasCr;
    if (rawOffset > 0 && !prevWasCr && !str.includes("\r")) {
      rawOffset += str.length;
      viewOffset += str.length;
    } else {
      for (let i = 0; i < str.length; i++) {
        const ch = str[i]!;
        if (rawOffset === 0 && ch === "\uFEFF") {
          rawOffset += 1;
          continue;
        }
        rawOffset += 1;
        if (ch === "\n" && prevWasCr) {
          prevWasCr = false;
          continue;
        }
        prevWasCr = ch === "\r";
        viewOffset += 1;
      }
    }
    const itemMeta: YTextItemMeta = {
      raw: item,
      client,
      clock: item.id.clock,
      endClock: item.id.clock + item.length,
      from: fromView,
      to: viewOffset,
      deleted: false,
      isSeed,
      origin: item.origin,
      rightOrigin: item.rightOrigin,
      ...(viewOffset - fromView !== item.length ? { str, bomAtStart: fromRaw === 0, prevWasCr: fromPrevCr } : {}),
    };
    pushList(byClient, client, itemMeta);
    if (viewOffset > fromView) {
      liveItems.push(itemMeta);
      if (!isSeed) editSpans.push({ start: fromView, end: viewOffset, client });
    }
  }
  const sorted = new Set<number>();
  const findItem = (client: number, clock: number): YTextItemMeta | null =>
    findByClock(byClient, sorted, client, clock, (x) => x.clock, (x) => x.endClock);
  let oracleCache: CausalOracle | null = null;
  const getOracle = (): CausalOracle => {
    if (oracleCache === null) oracleCache = createCausalOracle(doc, meta, TEXT_OF_KEY);
    return oracleCache;
  };
  let seedNlCache: number[] | null = null;
  let nonSeedNlCache: Map<number, number[]> | null = null;
  const itemHasNewline = (it: Y.Item): boolean => {
    if (it.content instanceof Y.ContentString) return /[\r\n]/.test(it.content.str);
    if (it.id.client === seedClient && it.id.clock >= seedStart && it.id.clock < seedEnd) {
      if (seedNlCache === null) seedNlCache = readSeedNewlines(meta, activeGen, seedStart, seedEnd);
      return hasNumInRange(seedNlCache, it.id.clock - seedStart, it.id.clock + it.length - seedStart);
    }
    if (nonSeedNlCache === null) nonSeedNlCache = readNonSeedNewlines(meta, activeGen);
    const list = nonSeedNlCache.get(it.id.client);
    return list !== undefined && hasNumInRange(list, it.id.clock, it.id.clock + it.length);
  };
  let viewTextCache: string | null = null;
  const getViewText = (): string => {
    if (viewTextCache === null) viewTextCache = ytext.toJSON().replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    return viewTextCache;
  };
  let rawSpanState: {
    seedRaw: readonly BlockRange[] | null;
    writerLogs: Array<{ writer: number; claims: SpanClaim[] }>;
    hasConditional: boolean;
    allFold: Map<number, EffectiveOwnerSpans>;
  } | null = null;
  const getRawSpanState = () => {
    if (rawSpanState !== null) return rawSpanState;
    const seedRaw = readSeedRawBlocks(meta, activeGen, seedStart, seedEnd);
    const { writerLogs } = readSpanLogs(meta, activeGen);
    const hasConditional = writerLogs.some((l) => l.claims.some((c) => c.indent < 0));
    rawSpanState = { seedRaw, writerLogs, hasConditional, allFold: foldSpanClaims(seedRaw, writerLogs) };
    return rawSpanState;
  };
  const clearKeyHashesAt = (owner: number, clock: number): number[] | null => {
    const st = getRawSpanState();
    if (!st.hasConditional) return null;
    const out: number[] = [];
    for (const log of st.writerLogs) {
      for (const c of log.claims) {
        if (c.indent < 0 && c.owner === owner && clock >= c.start && clock < c.end) {
          const kh = c.keyHash ?? 0;
          if (kh === 0 || (kh & 7) === 0) return null;
          if (!out.includes(kh)) out.push(kh);
        }
      }
    }
    return out.length > 0 ? out : null;
  };
  const conditionalCache = new Map<string, Map<number, EffectiveOwnerSpans>>();
  const getEffectiveFor = (startItem: YTextItemMeta): { seedRaw: readonly BlockRange[] | null; allFold: Map<number, EffectiveOwnerSpans>; byOwner: Map<number, EffectiveOwnerSpans> } => {
    const st = getRawSpanState();
    if (!st.hasConditional || startItem.isSeed) return { seedRaw: st.seedRaw, allFold: st.allFold, byOwner: st.allFold };
    const oracle = getOracle();
    const obsEnd = oracle.txEndOf(startItem.client, startItem.clock);
    const cacheKey = `${startItem.client}:${obsEnd}`;
    let hit = conditionalCache.get(cacheKey);
    if (!hit) {
      hit = foldSpanClaims(
        st.seedRaw,
        st.writerLogs,
        (c) =>
          c.byClient === undefined ||
          c.byClient < 0 ||
          oracle.causallyObserved(startItem.client, obsEnd, c.byClient, c.byClock ?? 0),
      );
      conditionalCache.set(cacheKey, hit);
    }
    return { seedRaw: st.seedRaw, allFold: st.allFold, byOwner: hit };
  };
  const headerHasSeed = (headerStart: number, headerEnd: number): boolean =>
    liveItems.some((it) => it.isSeed && it.from < headerEnd && it.to > headerStart);
  const inOtherBlock = (offset: number, lineIndent: number, headerStart: number, blocks: readonly BlockRange[]): boolean =>
    blocks.some((b) => b.start !== headerStart && inBlockRange(offset, lineIndent, b));
  const originatesBefore = (
    startItem: YTextItemMeta,
    checkFrom: number,
    commentFrom: number,
    itemNeedle: string,
    headerStart: number,
    headerEnd: number,
    lineIndent: number,
    blocks: readonly BlockRange[],
  ): boolean => {
    const { seedRaw, allFold, byOwner } = getEffectiveFor(startItem);
    if (startItem.isSeed) {
      const allSeedState = allFold.get(-1);
      const allSBlocks = seedRaw === null && allSeedState === undefined ? null : (allSeedState?.blocks ?? []);
      if (allSBlocks === null) return false;
      const rawSeedOffset = clockAtViewOffset(startItem, checkFrom) - seedStart;
      return !allSBlocks.some((b) => rawSeedOffset >= b.start && rawSeedOffset < b.end);
    }
    if (startItem.from < headerEnd && startItem.to > headerStart) return false;
    const itemClock = clockAtViewOffset(startItem, checkFrom);
    if (allFold.get(startItem.client)?.blocks.some((b) => itemClock >= b.start && itemClock < b.end) ?? false) return false;
    if (mvGenClients.has(startItem.client)) return true;
    if (allFold.get(startItem.client)?.clears.some((c) => itemClock >= c.start && itemClock < c.end) ?? false) return true;
    const seedState = byOwner.get(-1);
    const sBlocks: readonly BlockRange[] | null = seedRaw === null && seedState === undefined ? null : (seedState?.blocks ?? []);
    const commentLineStart = commentFrom - lineIndent;
    const authoredIndentFor = (orig: YTextItemMeta, origClock: number, b: BlockRange, isSeedOrigin: boolean): number => {
      const ce = b.contentEnd ?? b.end;
      if (origClock < ce || origClock >= b.end) return lineIndent;
      const origAfterPos = orig.deleted ? orig.from : charOffsetInItem(orig, origClock) + 1;
      if (origAfterPos < commentLineStart) return lineIndent;
      let prevNl = -1;
      if (isSeedOrigin) {
        if (seedNlCache === null) seedNlCache = readSeedNewlines(meta, activeGen, seedStart, seedEnd);
        if (hasNumInRange(seedNlCache, origClock, origClock + 1)) return lineIndent;
        prevNl = prevInSorted(seedNlCache, origClock);
      } else if (mvGenClients.has(orig.client)) {
        if (nonSeedNlCache === null) nonSeedNlCache = readNonSeedNewlines(meta, activeGen);
        const list = nonSeedNlCache.get(orig.client);
        if (list !== undefined && hasNumInRange(list, origClock, origClock + 1)) return lineIndent;
        prevNl = list !== undefined ? prevInSorted(list, origClock) : orig.clock - 1;
      } else {
        return lineIndent;
      }
      const lineStartOff = Math.max(ce, prevNl + 1, isSeedOrigin ? 0 : orig.clock);
      const beforeOrig = origClock - lineStartOff + 1;
      const afterOrig = Math.max(0, commentFrom - origAfterPos);
      return Math.max(lineIndent, beforeOrig + afterOrig);
    };
    const isRecordedBlockItem = (client: number, clock: number): boolean =>
      byOwner.get(client)?.blocks.some((b) => clock >= b.start && clock < b.end) ?? false;
    const inRecordedBlockOrigin = (orig: YTextItemMeta, clock: number): boolean =>
      byOwner.get(orig.client)?.blocks.some((b) => inBlockRange(clock, authoredIndentFor(orig, clock, b, false), b)) ?? false;
    const isClearedNonBlock = (client: number, clock: number): boolean =>
      byOwner.get(client)?.clears.some((c) => clock >= c.start && clock < c.end) ?? false;
    const txCleanCache = new Map<string, boolean>();
    const txClean = (khs: readonly number[]): boolean => {
      const key = khs.join(",");
      let hit = txCleanCache.get(key);
      if (hit === undefined) {
        hit = getOracle().txEntriesLiveAndClean(startItem.client, itemClock, itemNeedle, khs);
        txCleanCache.set(key, hit);
      }
      return hit;
    };
    let passedNonBlock = false;
    const visited = new Set<YTextItemMeta>();
    let cur: YTextItemMeta | null = startItem;
    while (cur !== null) {
      if (visited.has(cur)) return false;
      visited.add(cur);
      if (cur.origin === null) return true;
      const orig = findItem(cur.origin.client, cur.origin.clock);
      if (!orig) return false;
      if (orig.deleted && !orig.isSeed) {
        if (!passedNonBlock && inRecordedBlockOrigin(orig, cur.origin.clock)) {
          const khs = clearKeyHashesAt(orig.client, cur.origin.clock);
          if (khs === null || !txClean(khs)) return false;
          passedNonBlock = true;
        }
        if (
          (mvGenClients.has(orig.client) && !isRecordedBlockItem(orig.client, cur.origin.clock)) ||
          isClearedNonBlock(orig.client, cur.origin.clock)
        ) {
          passedNonBlock = true;
        }
        cur = orig;
        continue;
      }
      if (orig.isSeed) {
        const rawSeedOffset = cur.origin.clock - seedStart;
        const inSeedBlock =
          sBlocks !== null && sBlocks.some((b) => inBlockRange(rawSeedOffset, authoredIndentFor(orig, rawSeedOffset, b, true), b));
        if (sBlocks !== null) {
          if (!passedNonBlock && inSeedBlock) {
            const khs = clearKeyHashesAt(-1, rawSeedOffset);
            if (khs === null || !txClean(khs)) return false;
            passedNonBlock = true;
          }
        } else if (orig.deleted && !passedNonBlock) {
          return false;
        }
        const origOffset = charOffsetInItem(orig, cur.origin.clock);
        if (!passedNonBlock && inOtherBlock(origOffset, lineIndent, headerStart, blocks)) return false;
        if (origOffset < headerStart) return true;
        const seedOutsideBlocks = sBlocks !== null && !inSeedBlock;
        return (
          (passedNonBlock || sBlocks !== null || !orig.deleted) &&
          (passedNonBlock || !headerHasSeed(headerStart, headerEnd) || seedOutsideBlocks)
        );
      }
      const origOffset = charOffsetInItem(orig, cur.origin.clock);
      if (!passedNonBlock && inOtherBlock(origOffset, lineIndent, headerStart, blocks)) return false;
      if (origOffset < headerStart) return true;
      if (orig.from < headerEnd && orig.to > headerStart) return false;
      cur = orig;
    }
    return false;
  };
  const isUnknownDeletedLegacy = (it: Y.Item): boolean =>
    it.deleted &&
    !(it.id.client === seedClient && it.id.clock >= seedStart && it.id.clock < seedEnd) &&
    it.id.client < BASE_FILL_FLOOR &&
    !mvGenClients.has(it.id.client);
  const blocksDeleted = (it: Y.Item): boolean => itemHasNewline(it) || isUnknownDeletedLegacy(it);
  const hasBlockedBetween = (fromRaw: Y.Item, toRaw: Y.Item): boolean => {
    for (let cur = fromRaw.right; cur !== null && cur !== toRaw; cur = cur.right) {
      if (cur.deleted && blocksDeleted(cur)) return true;
    }
    return false;
  };
  const nextItemCausallyBound = (
    lastRaw: Y.Item,
    endRaw: Y.Item,
    targets?: ReadonlySet<Y.Item>,
    liveWs?: ReadonlySet<Y.Item>,
  ): boolean => {
    const isTarget = (it: Y.Item): boolean => (targets !== undefined ? targets.has(it) : it === endRaw);
    const indexOf = new Map<Y.Item, number>();
    let idx = 0;
    for (let cur = lastRaw.right; cur !== null && cur !== endRaw; cur = cur.right) indexOf.set(cur, idx++);
    indexOf.set(endRaw, idx);
    const forwardSeen = new Set<Y.Item>();
    if (lastRaw.rightOrigin !== null) {
      const first = findItem(lastRaw.rightOrigin.client, lastRaw.rightOrigin.clock)?.raw;
      if (first !== undefined && indexOf.has(first) && !hasBlockedBetween(lastRaw, first)) {
        if (isTarget(first)) return true;
        if (!blocksDeleted(first)) {
          const stack: Y.Item[] = [first];
          forwardSeen.add(first);
          const pushHop = (d: Y.Item, dIdx: number, hop: Y.Item | undefined) => {
            if (!hop || forwardSeen.has(hop) || (indexOf.get(hop) ?? -1) <= dIdx) return;
            if ((!isTarget(hop) && blocksDeleted(hop)) || hasBlockedBetween(d, hop)) return;
            forwardSeen.add(hop);
            stack.push(hop);
          };
          while (stack.length > 0) {
            const d = stack.pop()!;
            if (isTarget(d)) return true;
            if (!(d.deleted ? !blocksDeleted(d) : liveWs !== undefined && liveWs.has(d))) continue;
            const dIdx = indexOf.get(d)!;
            const split = findItem(d.id.client, d.id.clock + d.length)?.raw;
            if (split && split.origin?.client === d.id.client && split.origin.clock === d.id.clock + d.length - 1) {
              pushHop(d, dIdx, split);
            }
            if (d.rightOrigin) pushHop(d, dIdx, findItem(d.rightOrigin.client, d.rightOrigin.clock)?.raw);
          }
        }
      }
    }
    const checkBack = (target: Y.Item): boolean => {
      const seenOrigin = new Set<Y.Item>();
      for (let cur: Y.Item | null = target; cur !== null && !seenOrigin.has(cur); ) {
        seenOrigin.add(cur);
        if (!cur.origin) break;
        const orig: Y.Item | null = findItem(cur.origin.client, cur.origin.clock)?.raw ?? null;
        if (orig === lastRaw) return !hasBlockedBetween(orig, cur);
        if (!orig || !indexOf.has(orig) || blocksDeleted(orig) || hasBlockedBetween(orig, cur)) break;
        if (
          forwardSeen.has(orig) &&
          (getOracle().causallyObserved(lastRaw.id.client, lastRaw.id.clock, target.id.client, target.id.clock) ||
            getOracle().causallyObserved(target.id.client, target.id.clock, lastRaw.id.client, lastRaw.id.clock))
        ) {
          return true;
        }
        cur = orig;
      }
      return false;
    };
    if (targets === undefined) return checkBack(endRaw);
    for (const target of targets) if (checkBack(target)) return true;
    return false;
  };
  const isPreHeader: PreHeaderOriginCheck = (from, to, headerStart, headerEnd, lineIndent, blocks, requireCommentEnd) => {
    let saw = false;
    let lastItem: YTextItemMeta | null = null;
    let nextIdx = -1;
    const checkCoherent = requireCommentEnd === "coherent" || requireCommentEnd === "coherent-end";
    const checkEnd = requireCommentEnd === true || requireCommentEnd === "coherent-end";
    const spanItems = checkCoherent || checkEnd ? new Set<Y.Item>() : null;
    const originInSpan = (target: Y.Item): boolean => {
      const seen = new Set<Y.Item>();
      for (let cur: Y.Item | null = target; cur !== null && !seen.has(cur); ) {
        seen.add(cur);
        if (!cur.origin) break;
        const origMeta = findItem(cur.origin.client, cur.origin.clock);
        if (!origMeta) break;
        const orig = origMeta.raw;
        if (hasBlockedBetween(orig, cur)) break;
        if (spanItems!.has(orig) && charOffsetInItem(origMeta, cur.origin.clock) >= from) return true;
        if (blocksDeleted(orig) || (!orig.deleted && origMeta.from < from)) break;
        cur = orig;
      }
      return false;
    };
    const viewText = getViewText();
    const fullNeedle = viewText.slice(from, to).trim();
    for (let i = 0; i < liveItems.length; i++) {
      const item = liveItems[i]!;
      if (item.to <= from) continue;
      if (item.from >= to) {
        if (lastItem !== null && item.from === lastItem.to) nextIdx = i;
        break;
      }
      if (checkCoherent && lastItem !== null && !originInSpan(item.raw) && !nextItemCausallyBound(lastItem.raw, item.raw)) {
        return false;
      }
      saw = true;
      const itemStart = Math.max(from, item.from);
      const itemNeedle = viewText.slice(itemStart, Math.min(to, item.to)).trim();
      if (!originatesBefore(item, itemStart, from, itemNeedle !== "" ? itemNeedle : fullNeedle, headerStart, headerEnd, lineIndent, blocks)) {
        return false;
      }
      if (spanItems !== null) spanItems.add(item.raw);
      lastItem = item;
    }
    if (!saw) return false;
    if (checkEnd && lastItem !== null) {
      const tailInLast = lastItem.to > to ? viewText.slice(to, lastItem.to) : "";
      if (tailInLast !== "" && !/^[ \t]*(?:\r?\n|\r|$)/.test(tailInLast)) return false;
      if (!tailInLast.includes("\n") && !tailInLast.includes("\r")) {
        const liveWs = new Set<Y.Item>();
        const lineTargets = new Set<Y.Item>();
        let prevEnd = lastItem.to;
        let lineLast: Y.Item | null = null;
        while (nextIdx >= 0 && nextIdx < liveItems.length) {
          const nextItem = liveItems[nextIdx]!;
          if (nextItem.from !== prevEnd) break;
          const slice = viewText.slice(nextItem.from, nextItem.to);
          if (/^[ \t]*(?:\r?\n|\r)/.test(slice)) break;
          if (/^[ \t]+$/.test(slice)) {
            liveWs.add(nextItem.raw);
          } else {
            lineTargets.add(nextItem.raw);
            lineLast = nextItem.raw;
            if (slice.includes("\n") || slice.includes("\r")) break;
          }
          prevEnd = nextItem.to;
          nextIdx += 1;
        }
        if (lineLast !== null) {
          if (nextItemCausallyBound(lastItem.raw, lineLast, lineTargets, liveWs)) return false;
          for (const target of lineTargets) if (originInSpan(target)) return false;
        }
      }
    }
    return true;
  };
  return { editSpans, isPreHeader };
}

function newText(meta: Y.Map<unknown>, source: string, author: "shared" | "own" | "fill"): { name: string; text: Y.Text } {
  const stem = author === "own" ? `${hashOf(source)}-${meta.doc!.clientID}` : hashOf(source);
  const textOf = meta.get(TEXT_OF_KEY);
  const before = typeof textOf === "string" ? textOf.split(":")[0] : undefined;
  for (let turn = 0; ; turn++) {
    const name = turn === 0 ? stem : `${stem}.${turn}`;
    if (!meta.has(TEXT_PREFIX + name)) {
      if (author === "shared") startShared(meta, TEXT_PREFIX + name, () => new Y.Text(source));
      else meta.set(TEXT_PREFIX + name, new Y.Text(source));
    }
    const text = meta.get(TEXT_PREFIX + name);
    if (!(text instanceof Y.Text) || text.toJSON() !== source) continue;
    if (author !== "fill") {
      if (!meta.has(MV_SEED_BLOCKS_PREFIX + name)) meta.set(MV_SEED_BLOCKS_PREFIX + name, encodeSeedBlocks(source));
      if (!meta.has(MV_NEWLINES_PREFIX + name)) meta.set(MV_NEWLINES_PREFIX + name, encodeSeedNewlines(source));
    }
    for (const key of [...meta.keys()]) {
      if (key.startsWith(TEXT_PREFIX) && key !== TEXT_PREFIX + name && key !== TEXT_PREFIX + before) {
        const oldGen = key.slice(TEXT_PREFIX.length);
        const oldBlockKey = MV_SEED_BLOCKS_PREFIX + oldGen;
        const oldBlockPrefix = `${oldBlockKey}\u0001`;
        const oldNlKey = MV_NEWLINES_PREFIX + oldGen;
        const oldNlPrefix = `${oldNlKey}\u0001`;
        meta.delete(key);
        for (const mk of [...meta.keys()]) {
          if (mk === oldBlockKey || mk.startsWith(oldBlockPrefix) || mk === oldNlKey || mk.startsWith(oldNlPrefix)) {
            meta.delete(mk);
          }
        }
      }
    }
    return { name, text };
  }
}

const EMPTY_LEGACY_PATHS: ReadonlySet<string> = new Set();

interface ScalarConcurrencyInfo {
  concurrent: Map<string, readonly ScalarMvEntry[]>;
  allMv: Map<string, readonly ScalarMvEntry[]>;
  legacyPaths: ReadonlySet<string>;
  isPreHeader?: PreHeaderOriginCheck;
}

export function concurrentScalarInfo(doc: Y.Doc, spec?: BaseDocumentSpec): ScalarConcurrencyInfo {
  if (!doc.share.has(BASE_META)) return { concurrent: new Map(), allMv: new Map(), legacyPaths: EMPTY_LEGACY_PATHS };
  const meta = doc.getMap<unknown>(BASE_META);
  const activeText = namedText(meta);
  const { concurrent, allMv, mvGenClients, mvClientsByPath, singleMvByPath } = readMvMeta(doc, meta, activeText?.name ?? null, spec);
  const provenance = activeText ? ytextProvenance(doc, activeText.text, meta, activeText.name, mvGenClients) : undefined;
  const legacyPaths =
    activeText && provenance
      ? legacyEditedScalarPaths(activeText.text.toJSON(), provenance.editSpans, mvGenClients, mvClientsByPath, singleMvByPath)
      : EMPTY_LEGACY_PATHS;
  return { concurrent, allMv, legacyPaths, isPreHeader: provenance?.isPreHeader };
}

export function holdBaseSource(meta: Y.Map<unknown>, source: string, how: "typed" | "replaced" | "fill", merged: string = source, change?: TextChange): void {
  const named = namedText(meta);
  const start = how === "typed" ? meta.get(SOURCE_BASE_KEY) : source;
  const held = named && (how === "typed" || named.text.toJSON() === source) ? named : newText(meta, typeof start === "string" ? start : source, how === "typed" ? "shared" : how === "fill" ? "fill" : "own");
  const beforeRaw = how !== "fill" ? held.text.toJSON() : null;
  const prevTextOfItem = how !== "fill" ? (meta._map.get(TEXT_OF_KEY) ?? null) : null;
  const usableChange =
    how === "typed" && change !== undefined && beforeRaw !== null && beforeRaw.slice(0, change.from) + change.insert + beforeRaw.slice(change.to) === merged
      ? change
      : undefined;
  const doc = meta.doc;
  let beforeNewlines: Array<{ owner: number; clock: number }> | null = null;
  if (how !== "fill" && doc !== null && beforeRaw !== null && beforeRaw !== merged) {
    const mayTouchNewline =
      usableChange === undefined ||
      usableChange.insert.includes("\n") ||
      usableChange.insert.includes("\r") ||
      beforeRaw.slice(usableChange.from, usableChange.to).includes("\n") ||
      beforeRaw.slice(usableChange.from, usableChange.to).includes("\r");
    beforeNewlines = mayTouchNewline
      ? collectNonSeedNewlines(doc, held.text)
      : collectNonSeedNewlines(doc, held.text, activeMvGenClients(meta, held.name, doc.clientID));
  }
  const { mutated, newlineTouched } = writeTextDetailed(held.text, merged, usableChange);
  meta.set(SOURCE_BASE_KEY, source);
  meta.set(TEXT_OF_KEY, `${held.name}:${hashOf(source)}`);
  if (how !== "fill" && mutated && doc !== null) {
    if (newlineTouched) {
      const afterNewlines = collectNonSeedNewlines(doc, held.text);
      recordNonSeedNewlines(meta, held.name, doc.clientID, beforeNewlines ? [...beforeNewlines, ...afterNewlines] : afterNewlines);
    } else if (beforeNewlines !== null && beforeNewlines.length > 0) {
      recordNonSeedNewlines(meta, held.name, doc.clientID, beforeNewlines);
    }
    recordClientBlockSpans(meta, doc.clientID, beforeRaw, prevTextOfItem, meta._map.get(TEXT_OF_KEY) ?? null);
  }
}
