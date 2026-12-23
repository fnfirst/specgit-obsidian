import * as Y from "yjs";
import { baseProblem } from "./base";
import { patchBaseSpec } from "./base-merge";
import { BASE_META, digest } from "./base-entries";
import { parseBaseDocument, type BaseDocumentSpec } from "./base-schema";

const SOURCE_BASE_KEY = "sourceBase";
const TEXT_PREFIX = "text:";
const TEXT_OF_KEY = "textOf";
const LCS_CELLS = 250_000;
const REMEMBERED = 4;

interface TextChange {
  from: number;
  to: number;
  insert: string;
}

const readable: string[] = [];

export function rememberReadable(source: string): void {
  if (readable.includes(source)) return;
  readable.push(source);
  if (readable.length > REMEMBERED) readable.shift();
}

export function isReadableBase(source: string): boolean {
  if (readable.includes(source)) return true;
  if (baseProblem(source) !== null || !parseBaseDocument(source).ok) return false;
  rememberReadable(source);
  return true;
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

const ended = (source: string): string => (source === "" || source.endsWith("\n") ? source : `${source}\n`);

export function mergingText(meta: Y.Map<unknown>): string | null {
  const raw = namedText(meta)?.text.toJSON();
  if (raw === undefined) return null;
  const source = String(meta.get(SOURCE_BASE_KEY)).endsWith("\n") ? ended(raw) : raw;
  return isReadableBase(source) ? source : null;
}

export const BASE_FILL_FLOOR = 2 ** 32;

function fillBytes(author: number, write: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = author;
  write(doc);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return bytes;
}

function hash53(bytes: Uint8Array): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 2654435761);
    h2 = Math.imul(h2 ^ byte, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function fixedFill(write: (doc: Y.Doc) => void): { author: number; update: Uint8Array } {
  const author = BASE_FILL_FLOOR + (hash53(fillBytes(BASE_FILL_FLOOR, write)) % 2 ** 50);
  return { author, update: fillBytes(author, write) };
}

export function startShared(meta: Y.Map<unknown>, key: string, make: () => Y.Text | Y.Array<string>): void {
  const { update } = fixedFill((into) => void into.getMap(BASE_META).set(key, make()));
  const transaction = meta.doc!._transaction;
  const local = transaction?.local;
  Y.applyUpdate(meta.doc!, update);
  if (transaction && local !== undefined) transaction.local = local;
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
    for (const key of [...meta.keys()]) {
      if (key.startsWith(TEXT_PREFIX) && key !== TEXT_PREFIX + name && key !== TEXT_PREFIX + before) meta.delete(key);
    }
    return { name, text };
  }
}

function linesOf(source: string): string[] {
  return source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

const splitsPair = (source: string, at: number): boolean => {
  const code = source.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff;
};

function charChange(a: string, b: string, offset: number): TextChange[] {
  if (a === b) return [];
  const most = Math.min(a.length, b.length);
  let head = 0;
  while (head < most && a[head] === b[head]) head += 1;
  if (head > 0 && splitsPair(a, head)) head -= 1;
  let tail = 0;
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  if (tail > 0 && splitsPair(a, a.length - tail)) tail -= 1;
  const rewritten = head + tail < a.length && head + tail < b.length && (head + tail) * 2 < most;
  if (rewritten) return [{ from: offset, to: offset + a.length, insert: b }];
  return [{ from: offset + head, to: offset + a.length - tail, insert: b.slice(head, b.length - tail) }];
}

export function lineRuns(a: readonly string[], b: readonly string[]): Array<[number, number, number, number]> {
  if (a.length === 0 || b.length === 0 || a.length * b.length > LCS_CELLS) return [[0, a.length, 0, b.length]];
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] =
        a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const runs: Array<[number, number, number, number]> = [];
  let i = 0;
  let j = 0;
  let fromA = 0;
  let fromB = 0;
  const close = () => {
    if (i > fromA || j > fromB) runs.push([fromA, i, fromB, j]);
  };
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      close();
      i += 1;
      j += 1;
      fromA = i;
      fromB = j;
    } else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) i += 1;
    else j += 1;
  }
  i = a.length;
  j = b.length;
  close();
  return runs;
}

function textChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const a = linesOf(before);
  const b = linesOf(after);
  let head = 0;
  let offset = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) offset += a[head++]!.length;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const changes: TextChange[] = [];
  let at = offset;
  let done = 0;
  for (const [fromA, toA, fromB, toB] of lineRuns(midA, midB)) {
    while (done < fromA) at += midA[done++]!.length;
    if (toA - fromA === toB - fromB) {
      for (let k = 0; k < toA - fromA; k++) {
        changes.push(...charChange(midA[done]!, midB[fromB + k]!, at));
        at += midA[done++]!.length;
      }
      continue;
    }
    const gone = midA.slice(fromA, toA).join("");
    changes.push(...charChange(gone, midB.slice(fromB, toB).join(""), at));
    at += gone.length;
    done = toA;
  }
  return changes;
}

export function rebaseText(base: string, mine: string, theirs: string): string {
  if (theirs === base) return mine;
  if (mine === base) return theirs;
  const moved = textChanges(base, theirs);
  const shiftedTo = (position: number): number => {
    let shift = 0;
    for (const change of moved) {
      if (change.to <= position) shift += change.insert.length - (change.to - change.from);
      else if (change.from < position) return change.from + shift + change.insert.length;
      else break;
    }
    return position + shift;
  };
  const onTheirs: TextChange[] = [];
  for (const { from, to, insert } of textChanges(base, mine)) {
    const at = shiftedTo(from);
    let kept = from;
    const remove = (end: number) => {
      if (end <= kept) return;
      const start = shiftedTo(kept);
      onTheirs.push({ from: start, to: start + (end - kept), insert: "" });
    };
    if (insert !== "") onTheirs.push({ from: at, to: at, insert });
    for (const change of moved) {
      if (change.to <= kept || change.from >= to) continue;
      remove(Math.max(kept, change.from));
      kept = Math.min(to, change.to);
    }
    remove(to);
  }
  let out = theirs;
  for (let i = onTheirs.length - 1; i >= 0; i--) {
    const change = onTheirs[i]!;
    out = out.slice(0, change.from) + change.insert + out.slice(change.to);
  }
  return mine.endsWith("\n") && theirs.endsWith("\n") ? ended(out) : out;
}

export function writeText(text: Y.Text, next: string): void {
  const changes = textChanges(text.toJSON(), next);
  for (let i = changes.length - 1; i >= 0; i--) {
    const { from, to, insert } = changes[i]!;
    if (to > from) text.delete(from, to - from);
    if (insert !== "") text.insert(from, insert);
  }
}

const commentsOf = (source: string): string[] => Array.from(source.matchAll(/(?:^|[ \t])(#[^\n]*)/gm), (found) => found[1]!);

function keepsComments(wanted: string, got: string): boolean {
  const left = commentsOf(got);
  return commentsOf(wanted).every((comment) => {
    const at = left.indexOf(comment);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

export function withSaved(baseline: string, typed: string, saved: string): string {
  if (keepsComments(saved, typed)) return typed;
  const both = rebaseText(baseline, typed, saved);
  return isReadableBase(both) && keepsComments(typed, both) && keepsComments(saved, both) ? both : typed;
}

export function patchTogether(merged: string, sourceBase: string, spec: BaseDocumentSpec): string {
  const out = patchBaseSpec(merged, spec);
  if (out === merged || merged === sourceBase) return out;
  const alone = patchBaseSpec(sourceBase, spec);
  return keepsComments(alone, out) && keepsComments(out, merged) ? out : alone;
}

export function holdBaseSource(meta: Y.Map<unknown>, source: string, how: "typed" | "replaced" | "fill", merged: string = source): void {
  const named = namedText(meta);
  const start = how === "typed" ? meta.get(SOURCE_BASE_KEY) : source;
  const held = named && (how === "typed" || named.text.toJSON() === source) ? named : newText(meta, typeof start === "string" ? start : source, how === "typed" ? "shared" : how === "fill" ? "fill" : "own");
  writeText(held.text, merged);
  meta.set(SOURCE_BASE_KEY, source);
  meta.set(TEXT_OF_KEY, `${held.name}:${hashOf(source)}`);
}
