import { gitBlobShaOfText, type HashAlgorithm, hashAlgorithmOfOid, isEmptyBlob } from "../changes/blob-sha";
import type { CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { hasBom, stripBom, toLf } from "../disk/line-endings";

const trimTrailingNewlines = (text: string): string => stripBom(toLf(text)).replace(/\n+$/, "");

export function sameIgnoringTrailingNewlines(a: string, b: string): boolean {
  const left = trimTrailingNewlines(a);
  if (left.trim() === "") return false;
  return left === trimTrailingNewlines(b);
}

export function trailingNewlineVariants(text: string, algo: HashAlgorithm = "sha1"): Map<string, string> {
  const map = new Map<string, string>();
  const add = (candidate: string): void => {
    const sha = gitBlobShaOfText(candidate, algo);
    if (!map.has(sha)) map.set(sha, candidate);
  };
  add(text);
  const lf = toLf(text);
  const noBom = stripBom(lf);
  const trimmed = noBom.replace(/\n+$/, "");
  if (trimmed.trim() === "") return map;
  const bom = hasBom(text);
  const candidates = new Set<string>([
    lf,
    noBom,
    trimmed,
    `${trimmed}\n`,
    `${trimmed}\n\n`,
    `${noBom}\n`,
  ]);
  if (bom) {
    candidates.add(`\uFEFF${trimmed}`);
    candidates.add(`\uFEFF${trimmed}\n`);
  }
  const crlf = trimmed.replace(/\n/g, "\r\n");
  candidates.add(crlf);
  candidates.add(`${crlf}\r\n`);
  if (bom) {
    candidates.add(`\uFEFF${crlf}`);
    candidates.add(`\uFEFF${crlf}\r\n`);
  }
  for (const candidate of candidates) add(candidate);
  return map;
}

export function trailingNewlineMatch(text: string, targetSha: string): string | null {
  if (targetSha === "") return null;
  const algo = hashAlgorithmOfOid(targetSha);
  if (gitBlobShaOfText(text, algo) === targetSha) return text;
  return trailingNewlineVariants(text, algo).get(targetSha) ?? null;
}

export interface PairedMove {
  from: string;
  to: string;
  sha: string;
  held: string;
  targetText?: string;
}

export async function pairTrailingNewlineMoves(input: {
  looked: Looked;
  added: ReadonlyArray<[string, string]>;
  removed: ReadonlyArray<[string, string]>;
  seen: Readonly<Record<string, string>>;
  inMove: ReadonlySet<string>;
  texts: ReadonlyMap<string, string>;
  emptyBlob: string;
  isUnchanged: (path: string, entry: CacheEntry) => boolean;
  readVault: (path: string) => Promise<string | null>;
  isCurrent: () => boolean;
}): Promise<PairedMove[]> {
  const unmatchedAdded = input.added.filter(
    ([path, sha]) => !input.inMove.has(path) && sha !== "" && sha !== input.emptyBlob && !isEmptyBlob(sha) && input.seen[path] === undefined && !input.looked.files.has(path),
  );
  if (unmatchedAdded.length === 0) return [];
  const unmatchedRemoved = input.removed.filter(([from, sha]) => {
    if (input.inMove.has(from) || sha === "" || sha === input.emptyBlob || isEmptyBlob(sha)) return false;
    const entry = input.looked.files.get(from);
    return entry !== undefined && (entry.sha === sha || input.isUnchanged(from, entry));
  });
  if (unmatchedRemoved.length === 0) return [];
  const taken = new Set<string>();
  const moves: PairedMove[] = [];
  for (const [from] of unmatchedRemoved) {
    if (!input.isCurrent()) break;
    const entry = input.looked.files.get(from);
    if (!entry) continue;
    const localText = await input.readVault(from);
    if (localText === null || !input.isCurrent()) continue;
    const algo = input.looked.hashAlgorithm ?? hashAlgorithmOfOid(entry.sha);
    const variants = trailingNewlineVariants(localText, algo);
    const hits: Array<{ path: string; sha: string; text: string }> = [];
    for (const [path, otherSha] of unmatchedAdded) {
      if (taken.has(path)) continue;
      const variant = otherSha === "" ? null : (variants.get(otherSha) ?? null);
      if (variant !== null) {
        hits.push({ path, sha: otherSha, text: variant });
        continue;
      }
      const remoteText = input.texts.get(otherSha);
      if (remoteText !== undefined && sameIgnoringTrailingNewlines(localText, remoteText)) {
        hits.push({ path, sha: otherSha, text: remoteText });
      }
    }
    if (hits.length !== 1) continue;
    const hit = hits[0]!;
    taken.add(hit.path);
    moves.push({ from, to: hit.path, sha: hit.sha, held: entry.sha, targetText: hit.text });
  }
  return moves;
}
