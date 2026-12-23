import { ChangeSet, Text } from "@codemirror/state";
import { mergeFrontMatter } from "../properties/merge-front-matter";
import { Budget, diffTokens, splitLines } from "./diff";
import { pairs, PAIRS_MOST } from "./line-pairs";

interface Edit {
  from: number;
  to: number;
  insert: string;
  line: number;
}

const partsOf = (text: string): string[] => text.match(/[\p{L}\p{N}\p{M}_]+|[^]/gu) ?? [];

function editsWithin(base: string, text: string, at: number, budget: Budget): Edit[] {
  const [a, b] = [partsOf(base), partsOf(text)];
  const length = (parts: readonly string[], from: number, to: number): number => parts.slice(from, to).join("").length;
  return diffTokens(a, b, budget).map(({ aFrom, aTo, bFrom, bTo }) => {
    const from = at + length(a, 0, aFrom);
    return { from, to: from + length(a, aFrom, aTo), insert: b.slice(bFrom, bTo).join(""), line: at };
  });
}

function editsOfLines(a: readonly string[], b: readonly string[], at: number, budget: Budget): Edit[] {
  if (a.length * b.length > PAIRS_MOST) return a.join("") === b.join("") ? [] : [{ from: at, to: at + a.join("").length, insert: b.join(""), line: at }];
  const edits: Edit[] = [];
  let [i, j, place] = [0, 0, at];
  for (const [mine, other] of [...pairs(a, b), [a.length, b.length] as const]) {
    const gone = a.slice(i, mine).join("");
    const came = b.slice(j, other).join("");
    if (gone !== "" || came !== "") edits.push({ from: place, to: place + gone.length, insert: came, line: -1 - place });
    place += gone.length;
    if (mine === a.length) break;
    edits.push(...editsWithin(a[mine]!, b[other]!, place, budget));
    place += a[mine]!.length;
    [i, j] = [mine + 1, other + 1];
  }
  return edits;
}

function editsSince(base: string, text: string, budget: Budget): Edit[] {
  const [a, b] = [splitLines(base), splitLines(text)];
  const starts = [0];
  for (const line of a) starts.push(starts.at(-1)! + line.length);
  return diffTokens(a, b, budget).flatMap(({ aFrom, aTo, bFrom, bTo }) => editsOfLines(a.slice(aFrom, aTo), b.slice(bFrom, bTo), starts[aFrom]!, budget));
}

const cutsInto = (mine: Edit, theirs: Edit): boolean =>
  theirs.to > theirs.from && (mine.to > mine.from ? mine.from < theirs.to && mine.to > theirs.from : mine.from > theirs.from && mine.from < theirs.to);

function bodyEdits(base: string, mine: string, theirs: string, budget: Budget): string {
  const coming = editsSince(base, theirs, budget);
  const all = editsSince(base, mine, budget).filter((edit) => !coming.some(({ from, to, insert }) => from === edit.from && to === edit.to && `\n${insert}`.includes(`\n${edit.insert}`)));
  const lost = new Set(all.filter((edit) => coming.some((other) => cutsInto(edit, other))).map(({ line }) => line));
  const own = all.filter(({ line }) => !lost.has(line));
  const changes = ChangeSet.of(coming, base.length);
  return ChangeSet.of(own, base.length).map(changes).apply(changes.apply(Text.of(base.split("\n")))).toString();
}

function parted(text: string): { front: string; body: string } | null {
  const found = /^---[ \t]*\n((?:[^\n]*\n)*?)---[ \t]*(?:\n|$)/.exec(text);
  return found ? { front: found[1]!, body: text.slice(found[0].length) } : null;
}

export function bothEdits(base: string, mine: string, theirs: string, ms: number): string {
  const budget = new Budget(ms);
  const [was, own, other] = [base, mine, theirs].map(parted);
  if (!own && !other) return bodyEdits(base, mine, theirs, budget);
  const front = mergeFrontMatter(was?.front ?? "", own?.front ?? "", other?.front ?? "");
  const body = bodyEdits(was?.body ?? base, own?.body ?? mine, other?.body ?? theirs, budget);
  return front === "" ? body : `---\n${front}---\n${body}`;
}
