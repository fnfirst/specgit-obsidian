interface Change {
  from: number;
  to: number;
  put: string[];
}

const TOKEN = /[\p{L}\p{N}_]+|\s+|./gsu;

const tokens = (text: string): string[] => text.match(TOKEN) ?? [];

function changes(base: string[], other: string[]): Change[] {
  const common = Array.from({ length: base.length + 1 }, () => new Int32Array(other.length + 1));
  for (let i = base.length - 1; i >= 0; i--) {
    for (let j = other.length - 1; j >= 0; j--) common[i]![j] = base[i] === other[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const out: Change[] = [];
  let i = 0;
  let j = 0;
  let open: Change | null = null;
  while (i < base.length || j < other.length) {
    if (i < base.length && j < other.length && base[i] === other[j]) {
      open = null;
      i++;
      j++;
      continue;
    }
    if (!open) out.push((open = { from: i, to: i, put: [] }));
    if (j >= other.length || (i < base.length && common[i + 1]![j]! >= common[i]![j + 1]!)) open.to = ++i;
    else open.put.push(other[j++]!);
  }
  return out;
}

export function mergeSuggestedLines(reviewed: string, current: string, replacement: string): string | null {
  if (current === reviewed) return replacement;
  if (current === replacement) return current;
  const base = tokens(reviewed);
  const mine = changes(base, tokens(current));
  const theirs = changes(base, tokens(replacement));
  if (mine.some((a) => theirs.some((b) => a.from <= b.to && b.from <= a.to))) return null;
  const merged = [...base];
  for (const change of [...mine, ...theirs].sort((a, b) => b.from - a.from)) merged.splice(change.from, change.to - change.from, ...change.put);
  return merged.join("");
}
