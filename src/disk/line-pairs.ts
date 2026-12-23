export const PAIRS_MOST = 40_000;

const ALIKE = 0.5;

const ITEM = /^([ \t]*)(?:([-*+])|\d+([.)]))[ \t].*\n$/;

const levelOf = (line: string): string | null => {
  const found = ITEM.exec(line);
  return found && `${found[1]}${found[2] ?? found[3]}`;
};

const wordsOf = (line: string): string[] => line.match(/[\p{L}\p{N}\p{M}_]+/gu) ?? [];

function likeness(a: readonly string[], b: readonly string[]): number {
  if (a.length + b.length === 0) return 1;
  const left = [...b];
  const shared = a.filter((word) => {
    const at = left.indexOf(word);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
  return (2 * shared.length) / (a.length + b.length);
}

export function pairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const [left, right] = [a.map(wordsOf), b.map(wordsOf)];
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  const alike = (i: number, j: number): number => {
    const like = likeness(left[i]!, right[j]!);
    return like > ALIKE ? like : 0;
  };
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, alike(i, j) > 0 ? alike(i, j) + best[i + 1]![j + 1]! : 0);
  const found: Array<[number, number]> = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (alike(i, j) > 0 && best[i]![j] === alike(i, j) + best[i + 1]![j + 1]!) found.push([i++, j++]);
    else if (best[i]![j] === best[i]![j + 1]) j++;
    else i++;
  }
  return found;
}

interface Side {
  lines: Array<string | null>;
  added: string[];
}

function sideOf(base: readonly string[], text: readonly string[]): Side | null {
  const side: Side = { lines: base.map(() => null), added: new Array<string>(base.length + 1).fill("") };
  let [i, j] = [0, 0];
  for (const [was, now] of [...pairs(base, text), [base.length, text.length] as const]) {
    if (was > i && now > j) return null;
    side.added[was] = text.slice(j, now).join("");
    if (was < base.length) side.lines[was] = text[now]!;
    [i, j] = [was + 1, now + 1];
  }
  return side;
}

export function itemsApart(base: readonly string[], mine: readonly string[], theirs: readonly string[]): string | null {
  const all = [...base, ...mine, ...theirs];
  const level = all.length === 0 ? null : levelOf(all[0]!);
  if (level === null || base.length * Math.max(mine.length, theirs.length) > PAIRS_MOST || !all.every((line) => levelOf(line) === level)) return null;
  const [own, other] = [sideOf(base, mine), sideOf(base, theirs)];
  if (!own || !other) return null;
  let text = "";
  for (let i = 0; i <= base.length; i++) {
    const [a, b] = [own.added[i]!, other.added[i]!];
    if (a !== "" && b !== "" && a !== b) return null;
    text += a || b;
    if (i === base.length) break;
    const [m, t] = [own.lines[i]!, other.lines[i]!];
    if (m !== t && m !== base[i] && t !== base[i]) return null;
    text += (m === base[i] ? t : m) ?? "";
  }
  return text;
}
