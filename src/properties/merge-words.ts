import { Budget, diffTokens } from "../disk/diff";
import { diff3 } from "../disk/diff3";

declare const Intl: { Segmenter?: new (locale?: string, options?: { granularity: "word" }) => { segment(text: string): Iterable<{ segment: string }> } };

const MERGE_MS = 250;

export const words = (text: string): string[] =>
  Intl.Segmenter === undefined
    ? (text.match(/\s+|[\p{L}\p{M}\p{N}_'’]+|[^]/gu) ?? [])
    : Array.from(new Intl.Segmenter(undefined, { granularity: "word" }).segment(text), (part) => part.segment);

const spaced = (first: string, second: string): string =>
  first !== "" && second !== "" && !/\s$/u.test(first) && !/^[\s\p{P}]/u.test(second) ? `${first} ${second}` : first + second;

const extendsBase = (side: readonly string[], base: readonly string[]): boolean => base.every((token, at) => side[at] === token);

const endsWithBase = (side: readonly string[], base: readonly string[]): boolean => base.every((token, at) => side[side.length - base.length + at] === token);

function bothKept(base: readonly string[], mine: readonly string[], theirs: readonly string[]): string {
  if (extendsBase(mine, base)) return spaced(theirs.join(""), mine.slice(base.length).join(""));
  if (extendsBase(theirs, base)) return spaced(mine.join(""), theirs.slice(base.length).join(""));
  if (endsWithBase(mine, base)) return spaced(mine.slice(0, mine.length - base.length).join(""), theirs.join(""));
  return spaced(theirs.join(""), mine.join(""));
}

interface Edit {
  from: number;
  to: number;
  insert: string;
}

function editBetween(before: string, after: string, at = 0): Edit {
  const [a, b] = [Array.from(before), Array.from(after)];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let [endA, endB] = [a.length, b.length];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) [endA, endB] = [endA - 1, endB - 1];
  const from = at + a.slice(0, start).join("").length;
  return { from, to: from + a.slice(start, endA).join("").length, insert: b.slice(start, endB).join("") };
}

function editsOf(base: string, mine: string, caret?: number): Edit[] {
  const more = mine.length - base.length;
  const from = (caret ?? mine.length) - more;
  if (more > 0 && from >= 0 && mine.slice(0, from) + mine.slice(from + more) === base) return [{ from, to: from, insert: mine.slice(from, from + more) }];
  const [a, b] = [words(base), words(mine)];
  const lengthOf = (tokens: readonly string[]): number => tokens.join("").length;
  return diffTokens(a, b, new Budget(MERGE_MS)).map((hunk) => editBetween(a.slice(hunk.aFrom, hunk.aTo).join(""), b.slice(hunk.bFrom, hunk.bTo).join(""), lengthOf(a.slice(0, hunk.aFrom))));
}

const apply = (text: string, edits: readonly Edit[]): string => edits.reduceRight((all, { from, to, insert }) => all.slice(0, from) + insert + all.slice(to), text);

const sticks = (left: string, right: string): boolean => /\S$/u.test(left) && /^\S/u.test(right);

function comesFirst(mine: string, theirs: string, base: string, at: number): boolean {
  const [before, after] = [base.slice(0, at), base.slice(at)];
  if (sticks(before, theirs)) return false;
  return sticks(before, mine) || (sticks(theirs, after) && !sticks(mine, after));
}

const clashes = (typed: Edit, own: Edit): boolean => (own.to > own.from ? own.from <= typed.to && own.to >= typed.from : own.from > typed.from && own.from < typed.to);

function whereTyped(base: string, typed: Edit, own: readonly Edit[], went: number | undefined): Edit {
  let clear: Edit | null = null;
  for (let one = typed; ; ) {
    if (one.from === one.to && one.to === went) return one;
    if (clear === null && !own.some((mine) => clashes(one, mine))) clear = one;
    const last = one.to > one.from ? base[one.to - 1] : one.insert.at(-1);
    if (one.from === 0 || last === undefined || base[one.from - 1] !== last) return clear ?? typed;
    one = { from: one.from - 1, to: one.to - 1, insert: one.insert === "" ? "" : last + one.insert.slice(0, -1) };
  }
}

export function typedInto(base: string, mine: string, theirs: string, caret?: number, went?: number): { text: string; moved: (at: number) => number; went: number } | null {
  const change = theirs.startsWith(base) ? { from: base.length, to: base.length, insert: theirs.slice(base.length) } : editBetween(base, theirs);
  if (change.to > change.from && change.insert !== "") return null;
  const own = editsOf(base, mine, caret);
  const typed = whereTyped(base, change, own, went);
  if (own.some((one) => clashes(typed, one))) return null;
  const beside = own.find(({ from }) => from === typed.from);
  const mineFirst = beside !== undefined && (typed.to > typed.from || comesFirst(beside.insert, typed.insert, base, typed.from));
  const shift = own.filter((one) => one.from < typed.from || (mineFirst && one === beside)).reduce((sum, { from, to, insert }) => sum + insert.length - (to - from), 0);
  const place = typed.from + shift;
  const next = mine.slice(place);
  const insert = beside !== undefined && !mineFirst ? spaced(typed.insert, next).slice(0, -next.length || undefined) : typed.insert;
  const gone = typed.to - typed.from;
  return {
    text: apply(mine, [{ from: place, to: place + gone, insert }]),
    moved: (at) => (at <= place ? at : Math.max(place, at - gone) + insert.length),
    went: typed.from + typed.insert.length,
  };
}

export function mergeTyped(base: string, mine: string, theirs: string): string {
  if (mine === base) return theirs;
  if (theirs === base || theirs === mine) return mine;
  const letterByLetter = typedInto(base, mine, theirs);
  if (letterByLetter !== null) return letterByLetter.text;
  return diff3(words(base), words(mine), words(theirs), new Budget(MERGE_MS)).reduce(
    (text, chunk) => text + (chunk.kind === "merged" ? chunk.tokens.join("") : bothKept(chunk.base, chunk.mine, chunk.theirs)),
    "",
  );
}
