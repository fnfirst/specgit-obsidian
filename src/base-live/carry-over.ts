import * as Y from "yjs";
import { holdsCommentsOf } from "../shared/base/base-comments";
import { editedInPlace, mergeBase, patchBaseSpec } from "../shared/base/base-merge";
import { parseBaseDocument } from "../shared/base/base-schema";
import { BASE_META, baseRoomBaseline, readBaseSource } from "../shared/base/base-room";
import { sameBaseText } from "../changes/same-base";
import { isBaseFillClient } from "../shared/review-flow";

export const CARRIED_KEY = "carried";
const NOTE_LIMIT_BYTES = 512 * 1024;

export interface LeftRoom {
  agreed: string;
  saved: string;
  room: Uint8Array;
}

interface CarryOver {
  agreed: string;
  room: string;
  note: Uint8Array | null;
}

type Prefer = "ours" | "theirs";

const viewsIn = (text: string) => parseBaseDocument(text).spec.views;

const merged = (base: string, ours: string, theirs: string, prefer: Prefer = "theirs") => mergeBase(base, ours, theirs, { prefer });

export function moved(text: string, from: string, to: string): string {
  const result = merged(from, text, to);
  return result.ok ? result.source : text;
}

export const movedAll = (text: string, steps: ReadonlyArray<readonly [from: string, to: string]>): string => steps.reduce((now, [from, to]) => moved(now, from, to), text);

function renamedInPlace(before: string, after: string): Map<string, string> {
  const [was, now] = [viewsIn(before), viewsIn(after)];
  if (was.length !== now.length) return new Map();
  const isNamedIn = (views: typeof was, name: string): boolean => views.some((view) => view.name === name);
  const pairs = was.map((view, at) => [view, now[at]!] as const).filter(([view, then]) => !isNamedIn(now, view.name) && !isNamedIn(was, then.name) && editedInPlace(view, then));
  return new Map(pairs.map(([view, then]) => [view.name, then.name]));
}

function surelyRenamed(before: string, after: string): Map<string, string> {
  const [was, now] = [viewsIn(before), viewsIn(after)];
  const columnsOf = (views: typeof was, name: string): string[] => views.find((view) => view.name === name)?.order ?? [];
  return new Map(
    [...renamedInPlace(before, after)].filter(([old, name]) => {
      const left = columnsOf(now, name);
      return left.length > 1 && left.every((column) => columnsOf(was, old).includes(column));
    }),
  );
}

export function mergeMine(since: string, mine: string, theirs: string, { prefer = "theirs", theirNames }: { prefer?: Prefer; theirNames?: ReadonlyMap<string, string> } = {}): ReturnType<typeof mergeBase> {
  return mergeBase(since, mine, theirs, { prefer, ourNames: surelyRenamed(since, mine), theirNames });
}

function writtenOver(layout: string, says: string): string | null {
  const isIn = (views: readonly { name: string }[], name: string): boolean => views.some((view) => view.name === name);
  const text = patchBaseSpec(layout, parseBaseDocument(says).spec, undefined, (there, next) =>
    next.map(({ name }, at) => {
      if (isIn(there, name)) return there.findIndex((view) => view.name === name);
      return there[at] !== undefined && !isIn(next, there[at].name) ? at : null;
    }),
  );
  return sameBaseText(text, says) ? text : null;
}

function inOneLayout(mine: string, theirs: string): { mine: string; theirs: string } | null {
  if (holdsCommentsOf(theirs, mine)) {
    const text = writtenOver(theirs, mine);
    return text === null ? null : { mine: text, theirs };
  }
  const text = holdsCommentsOf(mine, theirs) ? writtenOver(mine, theirs) : null;
  return text === null ? null : { mine, theirs: text };
}

export function clashOnly(agreed: string | null, mine: string, theirs: string, seenNames?: ReadonlyMap<string, string>): { agreed: string | null; mine: string; theirs: string; isClash: boolean } {
  const asTheyAre = { agreed, mine, theirs, isClash: false };
  if (agreed === null) return asTheyAre;
  const [ourNames, theirNames] = [renamedInPlace(agreed, mine), seenNames ?? renamedInPlace(agreed, theirs)];
  const own = mergeBase(agreed, mine, theirs, { prefer: "ours", ourNames, theirNames });
  const other = mergeBase(agreed, mine, theirs, { prefer: "theirs", ourNames, theirNames });
  if (!own.ok || !other.ok || own.conflicts.length === 0 || own.conflicts.some(({ kind, path }) => kind !== "field" || path === "views" || path === "source")) return asTheyAre;
  const sides = inOneLayout(own.source, other.source);
  return sides === null ? asTheyAre : { agreed: null, ...sides, isClash: true };
}

export function docOf(...states: readonly Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const state of states) Y.applyUpdate(doc, state);
  return doc;
}

export function noteIn(doc: Y.Doc): Uint8Array | null {
  const note = doc.getMap<unknown>(BASE_META).get(CARRIED_KEY);
  return note instanceof Uint8Array ? note : null;
}

export interface Unconfirmed {
  client: number;
  confirmed: Uint8Array;
  sent: ReadonlyArray<{ upTo: number; update: Uint8Array }>;
}

export function arrivedIn(room: Y.Doc, { client, confirmed, sent }: Unconfirmed): { before: string; now: string } | null {
  const upTo = Y.getState(room.store, client);
  const arrived = sent.filter((one) => one.upTo <= upTo);
  if (arrived.length === 0) return null;
  return { before: readBaseSource(docOf(confirmed)), now: readBaseSource(docOf(confirmed, ...arrived.map((one) => one.update))) };
}

const clocksOf = (state: Uint8Array): Map<number, number> => Y.decodeStateVector(Y.encodeStateVectorFromUpdate(state));

function typedInBoth(one: Uint8Array, other: Uint8Array): number {
  const theirs = clocksOf(other);
  let typed = 0;
  for (const [client, clock] of clocksOf(one)) if (!isBaseFillClient(client)) typed += Math.min(clock, theirs.get(client) ?? 0);
  return typed;
}

function sameRoomIn(note: Uint8Array | null, mine: Uint8Array): Uint8Array | null {
  let best: Uint8Array | null = null;
  let most = 0;
  for (let one = note; one !== null; one = noteIn(docOf(one))) {
    const typed = typedInBoth(one, mine);
    if (typed > most) [best, most] = [one, typed];
  }
  return best;
}

export const agreedWithoutUnsaved = ({ agreed, saved, room }: LeftRoom): string => moved(agreed, readBaseSource(docOf(room)), saved);

export const hasUnsaved = ({ saved, room }: LeftRoom): boolean => !sameBaseText(readBaseSource(docOf(room)), saved);

export function carryOver(left: LeftRoom, room: string, note: Uint8Array | null, discarded: string | null): CarryOver {
  const known = sameRoomIn(note, left.room);
  const whole = docOf(...(known ? [known] : []), left.room);
  const saved = baseRoomBaseline(whole) ?? left.saved;
  const unsavedIn = (text: string): string => {
    const result = discarded === null ? null : merged(discarded, text, saved, "ours");
    return result?.ok ? result.source : text;
  };
  const from = known ? unsavedIn(readBaseSource(docOf(known))) : saved;
  const to = unsavedIn(readBaseSource(whole));
  if (sameBaseText(from, to)) return { agreed: left.agreed, room, note: null };
  const next = merged(from, to, room);
  if (!next.ok || next.conflicts.length > 0) return { agreed: moved(left.agreed, to, from), room: next.ok ? next.source : room, note: null };
  const state = Y.encodeStateAsUpdate(whole);
  return { agreed: left.agreed, room: next.source, note: state.byteLength > NOTE_LIMIT_BYTES ? null : state };
}
