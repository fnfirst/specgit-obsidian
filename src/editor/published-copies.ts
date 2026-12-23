import { isTextOfBytes } from "../changes/blob-sha";
import { withEol } from "../disk/line-endings";

const REMEMBERED_MS = 30_000;

const published = new Map<string, { sha: string; at: number }>();

export function rememberPublished(path: string, sha: string | null): void {
  if (sha === null) published.delete(path);
  else published.set(path, { sha, at: Date.now() });
}

export function isPublishedCopy(path: string, text: string): boolean {
  const known = published.get(path);
  if (known === undefined || Date.now() - known.at > REMEMBERED_MS) return false;
  return isTextOfBytes(text, known.sha) || isTextOfBytes(withEol(text, "crlf"), known.sha);
}
