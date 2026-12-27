import { parseYaml, stringifyYaml } from "obsidian";
import { type Document, isMap, isNode, isScalar, isSeq, type Pair, parseDocument } from "yaml";
import { Budget, splitLines } from "../disk/diff";
import { diff3 } from "../disk/diff3";
import { type DocumentRef, pathKind } from "../mapping";
import { baseView } from "../shared/base/base";
import { commentsOf, holdsCommentsOf, withoutComments } from "../shared/base/base-comments";
import { patchBaseSpec } from "../shared/base/base-merge";
import { parseBaseDocument } from "../shared/base/base-schema";
import { sameBaseData } from "../shared/review-flow";
import { isValidBaseYaml, sameBaseText } from "./same-base";

type Wrap = (value: unknown) => unknown;

const MERGE_MS = 400;

function inObsidiansStyle(text: string): string | null {
  if (!isValidBaseYaml(text)) return null;
  try {
    return stringifyYaml(parseYaml(text));
  } catch {
    return null;
  }
}

const asObsidianWrites = (text: string): boolean => inObsidiansStyle(text) === text;

const rewrittenByObsidian = (path: string, mine: string, onGitHub: string): boolean =>
  pathKind(path) === "base" && asObsidianWrites(mine) && !asObsidianWrites(baseView(onGitHub)) && isValidBaseYaml(onGitHub);

const keyOf = (pair: Pair): string => String(isScalar(pair.key) ? pair.key.value : pair.key);
const valueOf = (node: unknown): unknown => (isNode(node) ? node.toJSON() : node);
const same = (one: unknown, other: unknown, wrap: Wrap): boolean => sameBaseData(wrap(valueOf(one)), wrap(valueOf(other)));
const under =
  (wrap: Wrap, key: string): Wrap =>
  (value) =>
    wrap({ [key]: value });
const inList =
  (wrap: Wrap): Wrap =>
  (value) =>
    wrap([value]);

function carryComments(was: unknown, now: unknown): void {
  if (!isNode(was) || !isNode(now)) return;
  now.comment ??= was.comment;
  now.commentBefore ??= was.commentBefore;
  now.spaceBefore ??= was.spaceBefore;
}

const bare = (text: string): string => text.replace(/^note\./, "");
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function looseKey(value: unknown): string {
  return JSON.stringify(value, (_key, one: unknown) => {
    if (typeof one === "string") return bare(one);
    return isRecord(one) ? Object.fromEntries(Object.entries(one).sort(([a], [b]) => a.localeCompare(b))) : one;
  });
}

const COMPARISON = /^\s*([^&|]+?)\s*(==|!=|>=|<=|>|<)\s*(?:"[^"]*"|'[^']*'|-?[\d.]+|true|false)\s*$/;

function compared(value: unknown): string | null {
  const found = typeof value === "string" ? COMPARISON.exec(value) : null;
  return found ? `${bare(found[1]!)} ${found[2]!}` : null;
}

function alike(one: unknown, other: unknown): boolean {
  const [a, b] = [valueOf(one), valueOf(other)];
  if (!isRecord(a) || !isRecord(b)) return compared(a) !== null && compared(a) === compared(b);
  for (const key of ["property", "name"]) {
    const named = a[key];
    if (typeof named === "string") return typeof b[key] === "string" && bare(named) === bare(b[key]);
  }
  const [mine, theirs] = [Object.values(a), Object.values(b)];
  if (mine.length !== 1 || theirs.length !== 1 || !Array.isArray(mine[0]) || !Array.isArray(theirs[0])) return false;
  const held = new Set(theirs[0].map(looseKey));
  return mine[0].some((item) => held.has(looseKey(item)));
}

function writtenList(was: unknown[], now: unknown[], wrap: Wrap): unknown[] {
  const byValue = new Map<string, number[]>();
  was.forEach((item, at) => {
    const key = looseKey(valueOf(item));
    byValue.set(key, [...(byValue.get(key) ?? []), at]);
  });
  const free = new Set(was.keys());
  const kept = now.map((item) => {
    const at = byValue.get(looseKey(valueOf(item)))?.find((one) => free.has(one) && same(was[one], item, inList(wrap)));
    if (at === undefined) return undefined;
    free.delete(at);
    return was[at];
  });
  const gone = [...free].map((at) => was[at]);
  const fresh = now.filter((_item, at) => kept[at] === undefined);
  return now.map((item, at) => {
    if (kept[at] !== undefined) return kept[at];
    const [old, ...others] = gone.filter((one) => alike(one, item));
    const onlyThis = old !== undefined && others.length === 0 && fresh.filter((one) => alike(old, one)).length === 1;
    return onlyThis ? written(old, item, inList(wrap)) : item;
  });
}

function written(was: unknown, now: unknown, wrap: Wrap): unknown {
  if (same(was, now, wrap)) return was;
  if (isSeq(was) && isSeq(now)) {
    was.items = writtenList(was.items, now.items, wrap);
    return was;
  }
  if (isMap(was) && isMap(now)) {
    const [before, after]: [Pair[], Pair[]] = [was.items, now.items];
    if (before.length === 1 && after.length === 1 && keyOf(before[0]!) !== keyOf(after[0]!)) {
      if (!alike(was, now)) return now;
      carryComments(before[0]!.key, after[0]!.key);
      after[0]!.value = written(before[0]!.value, after[0]!.value, under(wrap, keyOf(after[0]!)));
      carryComments(was, now);
      return now;
    }
    const wanted = new Map(after.map((pair) => [keyOf(pair), pair]));
    const stays = before.flatMap((pair) => {
      const next = wanted.get(keyOf(pair));
      if (!next) return [];
      wanted.delete(keyOf(pair));
      pair.value = written(pair.value, next.value, under(wrap, keyOf(pair)));
      return [pair];
    });
    was.items = [...stays, ...wanted.values()];
    return was;
  }
  carryComments(was, now);
  if (isScalar(was) && isScalar(now) && typeof was.value === "string" && typeof now.value === "string") now.type = was.type;
  return now;
}

const writtenAnew = (item: unknown): boolean => isNode(item) && !item.range;

function restored(now: unknown, was: unknown, wrap: Wrap, atTop = false): unknown {
  if (!isNode(now) || !isNode(was)) return now;
  if (!now.range) return written(was, now, wrap);
  if (isMap(now) && isMap(was)) {
    for (const pair of now.items) {
      const old = was.items.find((one) => keyOf(one) === keyOf(pair));
      if (!old) continue;
      const inside = under(wrap, keyOf(pair));
      const views = atTop && keyOf(pair) === "views";
      const changedList = !views && isSeq(pair.value) && isSeq(old.value) && pair.value.items.some(writtenAnew);
      pair.value = changedList ? written(old.value, pair.value, inside) : restored(pair.value, old.value, inside);
    }
  } else if (isSeq(now) && isSeq(was)) {
    now.items = now.items.map((item) => {
      const old = isNode(item) && item.range ? was.items.find((one) => isNode(one) && one.range?.[0] === item.range![0]) : undefined;
      return old === undefined ? item : restored(item, old, inList(wrap));
    });
  }
  return now;
}

export async function baseBeforeRename(
  { change, doc }: { change: { path: string }; doc: DocumentRef },
  deps: { model: { blobBeforeRename(path: string): string | null }; gitBlob(doc: DocumentRef, sha: string): Promise<string | null> },
): Promise<string | undefined> {
  const blob = pathKind(change.path) === "base" ? deps.model.blobBeforeRename(change.path) : null;
  return blob === null ? undefined : ((await deps.gitBlob(doc, blob)) ?? undefined);
}

const commentsAbove = (mine: string, theirs: string): string => {
  const indent = /^ */.exec(theirs)![0];
  return `${commentsOf(mine).map((comment) => `${indent}${comment}\n`).join("")}${theirs}`;
};

function besideGitHubsComments(path: string, mine: string, onGitHub: string): string {
  const own = pathKind(path) === "base" ? commentsOf(mine) : [];
  if (own.length === 0 || own.some((comment) => holdsCommentsOf(onGitHub, comment))) return mine;
  const bare = inObsidiansStyle(mine);
  if (bare === null || withoutComments(mine) !== bare) return mine;
  const theirs = asGitHubWrites(path, bare, onGitHub);
  if (theirs === bare) return mine;
  const chunks = diff3(splitLines(bare), splitLines(mine), splitLines(theirs), new Budget(MERGE_MS));
  const text = chunks.map((chunk) => (chunk.kind === "merged" ? chunk.tokens.join("") : commentsAbove(chunk.mine.join(""), chunk.theirs.join("")))).join("");
  return sameBaseText(text, mine) && holdsCommentsOf(text, mine) && holdsCommentsOf(text, theirs) ? text : mine;
}

export function asGitHubWrites(path: string, mine: string, onGitHub: string | null | undefined): string {
  if (onGitHub === null || onGitHub === undefined) return mine;
  if (!rewrittenByObsidian(path, mine, onGitHub)) return besideGitHubsComments(path, mine, onGitHub);
  try {
    if (sameBaseText(onGitHub, mine)) return onGitHub;
    const next = parseBaseDocument(mine);
    if (!next.ok) return mine;
    const before = parseDocument(baseView(onGitHub));
    const keepInPlace = (doc: Document): boolean => {
      restored(doc.contents, before.contents, (value) => value, true);
      return false;
    };
    for (const alsoWrite of [keepInPlace, undefined]) {
      const patched = patchBaseSpec(onGitHub, next.spec, alsoWrite);
      if (sameBaseText(patched, mine)) return patched;
    }
    return mine;
  } catch {
    return mine;
  }
}
