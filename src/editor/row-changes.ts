import { ChangeSet, type Line, Text } from "@codemirror/state";

export interface RoomChange {
  from: number;
  to?: number;
  insert?: string;
}

const MOST_PAIRS = 40_000;

const SHARED = 1000;

const RULE = /^[ \t>]*\|[ \t:|-]*-[ \t:|-]*$/m;

const isTableLine = (text: string): boolean => /^[ \t>]*\|/.test(text);

const piecesOf = (line: string): string[] => line.match(/(?:\\[^]|[^|\\])*\||(?:\\[^]|[^|\\])+$/g) ?? [];

const plain = (piece: string): string => piece.replace(/\s+/g, " ").replace(/ ?\| ?$/, "").trim();

const keepsLine = (doc: Text, { from, to = from, insert = "" }: RoomChange): boolean => !insert.includes("\n") && !doc.sliceString(from, to).includes("\n");

function keepsLines(doc: Text, { from, to = from, insert = "" }: RoomChange): boolean {
  if (keepsLine(doc, { from, to, insert })) return true;
  const cut = doc.sliceString(from, to);
  const line = doc.lineAt(from);
  if (from === line.from && [cut, insert].every((text) => text === "" || text.endsWith("\n"))) return true;
  return from === line.to && to === doc.lineAt(to).to && [cut, insert].every((text) => text === "" || text.startsWith("\n"));
}

function replaced(was: string, now: string, base: number): RoomChange[] {
  if (was === now) return [];
  let [head, tail] = [0, 0];
  const most = Math.min(was.length, now.length);
  while (head < most && was[head] === now[head]) head++;
  while (tail < most - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  return [{ from: base + head, to: base + was.length - tail, insert: now.slice(head, now.length - tail) }];
}

function pieceChanges(was: string, now: string, base: number): RoomChange[] {
  if (plain(was) !== plain(now)) return replaced(was, now, base);
  const [a, b] = [was, now].map((text): string[] => text.match(/\s+|\S+/g) ?? []) as [string[], string[]];
  if (/^\S/.test(was)) a.unshift("");
  if (/^\S/.test(now)) b.unshift("");
  if (a.length !== b.length) return replaced(was, now, base);
  let at = base;
  return a.flatMap((part, i) => {
    at += part.length;
    return replaced(part, b[i]!, at - part.length);
  });
}

function rowChanges(was: string, now: string, base: number): RoomChange[] {
  const [a, b] = [piecesOf(was), piecesOf(now)];
  if (a.length !== b.length) return replaced(was, now, base);
  let at = base;
  return a.flatMap((piece, i) => {
    at += piece.length;
    return pieceChanges(piece, b[i]!, at - piece.length);
  });
}

function closeness(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let [head, tail] = [0, 0];
  while (head < most && a[head] === b[head]) head++;
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return (head + tail) / Math.max(1, a.length, b.length);
}

function pairs(was: string[], now: string[]): [number, number][] {
  const cells = (line: string): string[] => piecesOf(RULE.test(line) ? line.replace(/-+/g, "-") : line).map(plain);
  const [a, b] = [was, now].map((lines) => lines.map(cells)) as [string[][], string[][]];
  const alike = (i: number, j: number): number => {
    const [mine, theirs] = [a[i]!, b[j]!];
    if (mine.length !== theirs.length) return 0;
    if (mine.every((cell, k) => cell === theirs[k])) return 4 * SHARED * mine.length;
    const filled = mine.map((cell, k) => [cell, theirs[k]!] as const).filter(([cell, other]) => cell !== "" || other !== "");
    const shared = filled.filter(([cell, other]) => cell === other).length;
    const close = filled.reduce((sum, [cell, other]) => sum + closeness(cell, other), 0) / filled.length;
    return shared > 0 || close >= 0.5 ? SHARED * shared + Math.floor((SHARED - 1) * close) : 0;
  };
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, alike(i, j) + best[i + 1]![j + 1]!);
  const out: [number, number][] = [];
  for (let [i, j] = [0, 0]; i < a.length && j < b.length; ) {
    const score = alike(i, j);
    if (score > 0 && best[i]![j] === score + best[i + 1]![j + 1]!) out.push([i++, j++]);
    else if (best[i]![j] === best[i + 1]![j]) i++;
    else j++;
  }
  return out;
}

function rowPairs(was: string[], now: string[]): [number, number][] {
  if (was.length * now.length > MOST_PAIRS) return [];
  const out: [number, number][] = [];
  let [i, j] = [0, 0];
  for (const [p, q] of [...pairs(was, now), [was.length, now.length] as const]) {
    if (p - i === q - j) for (let k = 0; k < p - i; k++) out.push([i + k, j + k]);
    if (p < was.length) out.push([p, q]);
    [i, j] = [p + 1, q + 1];
  }
  return out;
}

const cellOf = (piece: string): string => /^((?:\\[^]|[^|\\])*)\|?$/.exec(piece)?.[1] ?? piece;

function surplus(now: string, was: string, own: (at: number) => boolean): number[] | null {
  if (now.length * was.length > MOST_PAIRS) return null;
  const trimmed = now.trim();
  if (trimmed.length <= was.length) return trimmed === was ? [] : null;
  const memo = new Array<boolean | undefined>(now.length);
  const isOwn = (i: number): boolean => (memo[i] ??= own(i));
  const outer = (i: number, j: number): boolean => (j === 0 || j === was.length) && /\s/.test(now[i]!);
  const fits = Array.from({ length: now.length + 1 }, () => new Array<boolean>(was.length + 1).fill(false));
  fits[now.length]![was.length] = true;
  for (let i = now.length - 1; i >= 0; i--) {
    for (let j = was.length; j >= 0; j--) {
      fits[i]![j] = (now[i] === was[j] && fits[i + 1]![j + 1]!) || (fits[i + 1]![j]! && (outer(i, j) || isOwn(i)));
    }
  }
  if (!fits[0]![0]) return null;
  const out: number[] = [];
  for (let [i, j] = [0, 0]; i < now.length; i++) {
    if (outer(i, j) && fits[i + 1]![j]) continue;
    if (fits[i + 1]![j] && isOwn(i)) out.push(i);
    else j++;
  }
  return out;
}

function surplusInRow(now: string, was: string, own: (at: number) => boolean): number[] | null {
  const [a, b] = [piecesOf(now), piecesOf(was)];
  if (a.length !== b.length) return null;
  const out: number[] = [];
  let at = 0;
  for (const [i, piece] of a.entries()) {
    const found = surplus(cellOf(piece), cellOf(b[i]!).trim(), (k) => own(at + k));
    if (found === null) return null;
    out.push(...found.map((k) => at + k));
    at += piece.length;
  }
  return out;
}

function tableLines(doc: Text, from: number, to: number): Line[] {
  let [first, last] = [doc.lineAt(from).number, doc.lineAt(to).number];
  while (first > 1 && isTableLine(doc.line(first - 1).text)) first--;
  while (last < doc.lines && isTableLine(doc.line(last + 1).text)) last++;
  return Array.from({ length: last - first + 1 }, (_, i) => doc.line(first + i)).filter((line) => isTableLine(line.text));
}

const reads = (line: string): string => piecesOf(line).map(plain).join("|");

export function carriedOver(before: Text, after: Text, changes: ChangeSet, ownRow: number, own: (at: number) => boolean): number[] {
  const table = tableLines(before, ownRow, ownRow);
  if (table.length === 0) return [];
  const at = (pos: number, side: number): number => Math.min(after.length, changes.mapPos(Math.min(changes.length, pos), side));
  const mine = before.lineAt(ownRow);
  const was = table.filter((line) => line.number !== mine.number).map((line) => line.text);
  const now = tableLines(after, at(table[0]!.from, -1), at(table.at(-1)!.to, 1));
  const alike = (line: string): boolean => reads(line) === reads(mine.text);
  if (now.filter((line) => alike(line.text)).length > was.filter(alike).length) return [];
  const pairs = rowPairs(
    was,
    now.map((line) => line.text),
  );
  if (pairs.length === 0) return [];
  const unpaired = now.filter((_, j) => !pairs.some(([, paired]) => paired === j));
  if (unpaired.some((line) => surplusInRow(mine.text, line.text, () => true) !== null || surplusInRow(line.text, mine.text, (k) => own(line.from + k)) !== null)) return [];
  return pairs.flatMap(([i, j]) => {
    const { from, text } = now[j]!;
    if (text === was[i]! || (RULE.test(was[i]!) && RULE.test(text))) return [];
    return (surplusInRow(text, was[i]!, (k) => own(from + k)) ?? []).map((k) => from + k);
  });
}

const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function keptRow(doc: Text, changes: readonly RoomChange[], from: number, was: string, now: string): RoomChange[] {
  const to = from + was.replace(/\n$/, "").length;
  const own = changes.filter((change) => change.from >= from && (change.to ?? change.from) <= to && keepsLine(doc, change));
  const alone = own.map((change) => ({ ...change, from: change.from - from, to: (change.to ?? change.from) - from }));
  const same = ChangeSet.of(alone, was.length).apply(Text.of(was.split("\n"))).toString() === now;
  return same ? own : rowChanges(was, now, from);
}

function blockChanges(doc: Text, changes: readonly RoomChange[], was: string[], now: string[], base: number): RoomChange[] | null {
  const starts = was.reduce<number[]>((all, line) => [...all, all.at(-1)! + line.length], [base]);
  const out: RoomChange[] = [];
  let [i, j] = [0, 0];
  for (const [p, q] of [...pairs(was, now), [was.length, now.length] as const]) {
    const [gone, come] = [p - i, q - j];
    if (gone > 0 && come > 0 && gone !== come) return null;
    if (gone === come) for (let k = 0; k < gone; k++) out.push(...keptRow(doc, changes, starts[i + k]!, was[i + k]!, now[j + k]!));
    else out.push({ from: starts[i]!, to: starts[p]!, insert: now.slice(j, q).join("") });
    if (p < was.length) out.push(...keptRow(doc, changes, starts[p]!, was[p]!, now[q]!));
    [i, j] = [p + 1, q + 1];
  }
  return out;
}

export function byRows(doc: Text, changes: readonly RoomChange[]): readonly RoomChange[] {
  const split = changes.find((change) => !keepsLines(doc, change));
  const swapped = !split && new Set(changes.map((change) => doc.lineAt(change.from).number)).size > 1;
  const seen = split ?? (swapped ? changes.find((change) => isTableLine(doc.lineAt(change.from).text)) : undefined);
  if (!seen || !isTableLine(doc.lineAt(seen.from).text)) return changes;
  let [first, last] = [doc.lineAt(seen.from), doc.lineAt(seen.from)];
  while (first.number > 1 && isTableLine(doc.line(first.number - 1).text)) first = doc.line(first.number - 1);
  while (last.number < doc.lines && isTableLine(doc.line(last.number + 1).text)) last = doc.line(last.number + 1);
  const [from, to] = [first.from, Math.min(doc.length, last.to + 1)];
  const inside = changes.filter((change) => change.from >= from && (change.to ?? change.from) <= to);
  const others = changes.filter((change) => !inside.includes(change));
  if (others.some((change) => change.from < to && (change.to ?? change.from) > from)) return changes;
  const after = ChangeSet.of(inside, doc.length).apply(doc);
  const [was, now] = [linesOf(doc.sliceString(from, to)), linesOf(after.sliceString(from, to + after.length - doc.length))];
  if (was.length * now.length > MOST_PAIRS) return changes;
  const rows = blockChanges(doc, inside, was, now, from);
  if (rows === null || (swapped && rows.every((change) => keepsLine(doc, change)))) return changes;
  const out = [...others, ...rows].sort((a, b) => a.from - b.from);
  return ChangeSet.of(out, doc.length).apply(doc).eq(ChangeSet.of(changes, doc.length).apply(doc)) ? out : changes;
}
