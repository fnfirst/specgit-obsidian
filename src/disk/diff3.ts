import { type Budget, diffTokens, type Hunk } from "./diff";

export type Chunk =
  | { kind: "merged"; tokens: string[] }
  | { kind: "conflict"; base: string[]; mine: string[]; theirs: string[]; mustAsk?: true };

interface Change extends Hunk {
  side: "mine" | "theirs";
}

interface Around {
  before: readonly string[];
  after: readonly string[];
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((token, i) => token === b[i]);

export function diff3(base: readonly string[], mine: readonly string[], theirs: readonly string[], budget: Budget, gap = 0): Chunk[] {
  const changes: Change[] = [
    ...diffTokens(base, mine, budget, gap).map((hunk): Change => ({ ...hunk, side: "mine" })),
    ...diffTokens(base, theirs, budget, gap).map((hunk): Change => ({ ...hunk, side: "theirs" })),
  ];
  changes.sort((a, b) => a.aFrom - b.aFrom);
  const chunks: Chunk[] = [];
  let at = 0;
  for (let i = 0; i < changes.length; ) {
    const first = changes[i] as Change;
    let end = first.aTo;
    let next = i + 1;
    for (let other = changes[next]; other && other.aFrom <= end; other = changes[next]) {
      end = Math.max(end, other.aTo);
      next++;
    }
    if (first.aFrom > at) chunks.push({ kind: "merged", tokens: base.slice(at, first.aFrom) });
    const stretch = changes.slice(i, next);
    const [ours, theirsHere] = [sideOf(stretch, "mine", mine, base, first.aFrom, end), sideOf(stretch, "theirs", theirs, base, first.aFrom, end)];
    const original = base.slice(first.aFrom, end);
    const around: Around = { before: lastWordOf(base.slice(at, first.aFrom)), after: firstWordOf(base.slice(end, changes[next]?.aFrom)) };
    chunks.push(...settle(original, ours, theirsHere, budget, gap, around));
    at = end;
    i = next;
  }
  if (at < base.length) chunks.push({ kind: "merged", tokens: base.slice(at) });
  return chunks;
}

function settle(base: readonly string[], mine: readonly string[], theirs: readonly string[], budget: Budget, gap: number, around: Around): Chunk[] {
  if (same(mine, theirs) || same(theirs, base)) return [{ kind: "merged", tokens: [...mine] }];
  if (same(mine, base)) return [{ kind: "merged", tokens: [...theirs] }];
  let head = 0;
  while (head < mine.length && head < theirs.length && mine[head] === theirs[head]) head++;
  let tail = 0;
  while (tail < mine.length - head && tail < theirs.length - head && mine[mine.length - 1 - tail] === theirs[theirs.length - 1 - tail]) tail++;
  const [ours, there] = [mine.slice(head, mine.length - tail), theirs.slice(head, theirs.length - tail)];
  const [byMine, byTheirs] = [diffTokens(base, mine, budget, gap), diffTokens(base, theirs, budget, gap)];
  const [inMine, inTheirs] = [baseAt(byMine, head, mine.length - tail), baseAt(byTheirs, head, theirs.length - tail)];
  const isTheirsAlone = same(ours, base.slice(...inMine));
  const isMineAlone = !isTheirsAlone && same(there, base.slice(...inTheirs));
  const wholeWords = (side: readonly string[]): string[] => unitsOf([...around.before, ...side, ...around.after]);
  const isLost =
    (isTheirsAlone && !(holdsSpaces(base, byMine, mine, byTheirs, theirs) && holds(wholeWords(base), wholeWords(mine), wholeWords(theirs), budget))) ||
    (isMineAlone && !(holdsSpaces(base, byTheirs, theirs, byMine, mine) && holds(wholeWords(base), wholeWords(theirs), wholeWords(mine), budget)));
  const middle: Chunk =
    (isTheirsAlone || isMineAlone) && !isLost
      ? { kind: "merged", tokens: isTheirsAlone ? there : ours }
      : { kind: "conflict", base: base.slice(Math.min(inMine[0], inTheirs[0]), Math.max(inMine[1], inTheirs[1])), mine: ours, theirs: there, ...(isLost ? { mustAsk: true as const } : {}) };
  return [
    ...(head > 0 ? [{ kind: "merged" as const, tokens: mine.slice(0, head) }] : []),
    middle,
    ...(tail > 0 ? [{ kind: "merged" as const, tokens: mine.slice(mine.length - tail) }] : []),
  ];
}

const isWord = (token: string): boolean => /[\p{L}\p{N}]/u.test(token);

const NO_SPACES = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}";
const UNIT = new RegExp(`[${NO_SPACES}]|(?:(?![${NO_SPACES}])[\\p{L}\\p{M}\\p{N}])+|\\n|\\S`, "gu");

const unitsOf = (tokens: readonly string[]): string[] => tokens.join("").match(UNIT) ?? [];

const isInWord = (token: string): boolean => /^[\p{L}\p{M}\p{N}]+$/u.test(token);

const firstWordOf = (tokens: readonly string[]): readonly string[] => {
  const end = tokens.findIndex((token) => !isInWord(token));
  return end < 0 ? tokens : tokens.slice(0, end);
};

const lastWordOf = (tokens: readonly string[]): readonly string[] => {
  let from = tokens.length;
  while (from > 0 && isInWord(tokens[from - 1]!)) from--;
  return tokens.slice(from);
};

const placesOf = (hunks: readonly Hunk[], from: "aFrom" | "bFrom", to: "aTo" | "bTo"): Set<number> => new Set(hunks.flatMap((hunk) => Array.from({ length: hunk[to] - hunk[from] }, (_, at) => hunk[from] + at)));

const SHORT_WORD = 3;
const FEW_WORDS = 200;

function countsOf(tokens: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

function without(tokens: readonly string[], others: readonly string[]): string[] {
  const left = countsOf(others);
  return tokens.filter((token) => {
    const count = left.get(token) ?? 0;
    if (count > 0) left.set(token, count - 1);
    return count === 0;
  });
}

function bringsBack(came: readonly string[], gone: ReadonlySet<string>): boolean {
  if (came.some((token) => gone.has(token))) return true;
  const words = [...gone].filter((word) => word.length >= SHORT_WORD && isWord(word));
  return words.length <= FEW_WORDS && came.some((token) => words.some((word) => word.length < token.length && token.includes(word)));
}

function countsAgree(base: readonly string[], own: readonly string[], other: readonly string[]): boolean {
  const counts = [base, own, other].map(countsOf);
  return [...new Set([...base, ...own])].filter(isWord).every((word) => {
    const [was, mine, there] = counts.map((one) => one.get(word) ?? 0) as [number, number, number];
    if (mine > was) return there >= mine || other.some((token) => token !== word && token.startsWith(word));
    return mine === was || there <= mine;
  });
}

function holds(base: readonly string[], own: readonly string[], other: readonly string[], budget: Budget): boolean {
  if (!countsAgree(base, own, other)) return false;
  const changes = diffTokens(base, own, budget);
  const written = placesOf(changes, "bFrom", "bTo");
  const goneThere = placesOf(diffTokens(base, other, budget), "aFrom", "aTo");
  const wrote = new Set([...written].map((at) => own[at]!).filter((token) => token === "\n" || isWord(token)));
  if ([...placesOf(changes, "aFrom", "aTo")].some((at) => wrote.has(base[at]!) && !goneThere.has(at))) return false;
  const gone = changes.flatMap((one) => without(base.slice(one.aFrom, one.aTo), own.slice(one.bFrom, one.bTo)));
  const words = gone.filter(isWord);
  const taken = new Set(words.length > 0 ? words : gone);
  return diffTokens(own, other, budget).every((step) => {
    const [before, after] = [own.slice(step.aFrom, step.aTo), other.slice(step.bFrom, step.bTo)];
    const lost = without(before.filter((_, at) => written.has(step.aFrom + at)), after);
    return (lost.length === 0 || after.join(" ").includes(lost.join(" "))) && !bringsBack(without(after, before), taken);
  });
}

function holdsSpaces(base: readonly string[], changes: readonly Hunk[], text: readonly string[], others: readonly Hunk[], other: readonly string[]): boolean {
  return changes.every((change, at) => {
    const wanted = text.slice(change.bFrom, change.bTo);
    if ([...base.slice(change.aFrom, change.aTo), ...wanted].some((token) => token === "\n" || token.trim() !== "")) return true;
    if (wanted.length > 0) return others.some((one) => one.aFrom <= change.aTo && one.aTo >= change.aFrom && other.slice(one.bFrom, one.bTo).join("").includes(wanted.join("")));
    const [left, right] = roomToSlide(base, change, changes[at - 1]?.aTo ?? 0, changes[at + 1]?.aFrom ?? base.length);
    return others.some((one) => Math.max(left, one.aFrom - change.aFrom) <= Math.min(right, one.aTo - change.aTo));
  });
}

function roomToSlide(base: readonly string[], { aFrom, aTo }: Hunk, from: number, until: number): [left: number, right: number] {
  let [left, right] = [0, 0];
  while (aFrom + left > from && base[aFrom + left - 1] === base[aTo + left - 1]) left--;
  while (aTo + right < until && base[aFrom + right] === base[aTo + right]) right++;
  return [left, right];
}

function baseAt(changes: readonly Hunk[], from: number, to: number): [number, number] {
  let delta = 0;
  let start: number | undefined;
  let end: number | undefined;
  for (const change of changes) {
    const deletion = change.bFrom === change.bTo;
    if (start === undefined) {
      if (from < change.bFrom) start = from - delta;
      else if (from < change.bTo || (deletion && from === change.bFrom)) start = change.aFrom;
    }
    if (end === undefined) {
      if (to < change.bFrom || (to === change.bFrom && !deletion)) end = to - delta;
      else if (to <= change.bTo) end = change.aTo;
    }
    if (start !== undefined && end !== undefined) break;
    delta = change.bTo - change.aTo;
  }
  return [start ?? from - delta, end ?? to - delta];
}

function sideOf(stretch: readonly Change[], side: Change["side"], text: readonly string[], base: readonly string[], from: number, to: number): string[] {
  const own = stretch.filter((change) => change.side === side);
  const [firstOwn, lastOwn] = [own[0], own.at(-1)];
  if (!firstOwn || !lastOwn) return base.slice(from, to);
  return text.slice(firstOwn.bFrom - (firstOwn.aFrom - from), lastOwn.bTo + (to - lastOwn.aTo));
}
