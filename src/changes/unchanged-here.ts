import { toLf, withEol } from "../disk/line-endings";
import { isTextOfBytes } from "./blob-sha";
import type { CacheEntry } from "./cache";

export function unchangedHere(entry: Pick<CacheEntry, "sha" | "base" | "same" | "sameBy">): boolean {
  return entry.base !== null && (entry.sha === entry.base || (entry.same === entry.base && entry.sameBy !== "server"));
}

export function isUnchangedCopy(entry: CacheEntry | null, stat: { mtime: number; size: number } | undefined, text: string): boolean {
  if (entry === null || entry.base === null || entry.sha !== entry.base || (entry.sent ?? entry.sha) !== entry.sha) return false;
  if (stat?.mtime !== entry.mtime || stat.size !== entry.size) return false;
  const lf = toLf(text);
  return isTextOfBytes(lf, entry.base) || isTextOfBytes(withEol(lf, "crlf"), entry.base);
}
