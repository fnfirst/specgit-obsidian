export function mergeEntries<T>(opened: readonly T[], mine: readonly T[], theirs: readonly T[], key: (entry: T) => string): T[] {
  const had = new Set(opened.map(key));
  const kept = new Set(mine.map(key));
  const there = new Set(theirs.map(key));
  const added = mine.filter((entry) => !had.has(key(entry)) && !there.has(key(entry)));
  return [...theirs.filter((entry) => !had.has(key(entry)) || kept.has(key(entry))), ...added];
}

const LINK = /^(!?\[\[[^\n]+\]\]|https?:\/\/\S+)$/;

export const isLinkValue = (value: string): boolean => LINK.test(value.trim());
