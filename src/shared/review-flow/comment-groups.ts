import { isGitOid } from "./git-oid";
import type { AnchoredThreadView, RevisionView, ThreadComment } from "./threads";

export interface ThreadGroup {
  key: string;
  label: string | null;
  threads: AnchoredThreadView[];
}

export function shortDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

export function groupThreads(threads: readonly AnchoredThreadView[], revisions: readonly RevisionView[] = []): ThreadGroup[] {
  if (!threads.some((t) => t.status)) return threads.length ? [{ key: "all", label: null, threads: [...threads] }] : [];
  const open = threads.filter((t) => !t.resolved);
  const current = threads.filter((t) => t.resolved && t.status !== "resolved_earlier");
  const earlier = new Map<number, AnchoredThreadView[]>();
  for (const t of threads) {
    if (t.status !== "resolved_earlier") continue;
    const pr = t.prNumber ?? 0;
    earlier.set(pr, [...(earlier.get(pr) ?? []), t]);
  }
  const labelled = earlier.size > 0 || (open.length > 0 && current.length > 0);
  const groups: ThreadGroup[] = [];
  if (open.length) groups.push({ key: "open", label: labelled ? "Open" : null, threads: open });
  if (current.length) groups.push({ key: "resolved_current", label: labelled ? "Resolved in this revision" : null, threads: current });
  for (const pr of [...earlier.keys()].sort((a, b) => b - a)) {
    const rev = revisions.find((r) => r.prNumber === pr);
    const when = shortDate(rev?.mergedAt);
    groups.push({
      key: `earlier:${pr}`,
      label: `Resolved earlier · #${pr}${when ? ` (published ${when})` : ""}`,
      threads: earlier.get(pr)!,
    });
  }
  return groups;
}

interface CarriedFromSummary {
  prNumber: number;
  date: string | null;
  label: string;
}

type CarriedThreadLike = Pick<AnchoredThreadView, "prNumber" | "status"> & {
  segments?: ReadonlyArray<{ prNumber: number; date?: string | null }>;
  origin?: { prNumber: number; createdAt?: string | null } | null;
};

export function carriedFromLabel(prNumber: number, date?: string | null): string {
  return `carried from #${prNumber}${date ? ` · ${date}` : ""}`;
}

export function carriedFromSummary(thread: CarriedThreadLike): CarriedFromSummary | null {
  const segments = thread.segments ?? [];
  if (segments.length < 2 || thread.status === "resolved_earlier") return null;
  const first = segments[0]!;
  const prNumber = thread.origin?.prNumber ?? first.prNumber;
  if (thread.prNumber != null && prNumber === thread.prNumber) return null;
  const date = shortDate(thread.origin?.createdAt ?? first.date);
  return {
    prNumber,
    date,
    label: carriedFromLabel(prNumber, date),
  };
}

export function carriedChip(thread: AnchoredThreadView): string | null {
  return carriedFromSummary(thread)?.label ?? null;
}

const MAX_EXCERPT_CHARS = 240;

function stripLinksAndImages(raw: string): string {
  return raw.replace(/\\.|(!?)\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?)\)/g, (match, bang: string, label: string) => {
    if (match[0] === "\\") return match;
    if (!bang && label === "") return match;
    return label;
  });
}

function stripDelim(text: string, marker: string, wordGuard: boolean): string {
  const len = marker.length;
  const ch = marker[0]!;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (text.startsWith(marker, i)) {
      const prev = i > 0 ? text[i - 1]! : "";
      const after = i + len < text.length ? text[i + len]! : "";
      const canOpen = after !== "" && !/\s/.test(after) && (!wordGuard || (after !== ch && !/\w/.test(prev) && prev !== ch));
      if (canOpen) {
        let j = i + len;
        let closeAt = -1;
        while (j < text.length) {
          if (text[j] === "\\" && j + 1 < text.length) {
            j += 2;
            continue;
          }
          if (len === 1 && text[j] === "\n") break;
          if (len === 2 && text[j] === ch && text[j + 1] !== ch) {
            j += 1;
            continue;
          }
          if (text.startsWith(marker, j)) {
            const innerPrev = text[j - 1]!;
            const nextAfter = j + len < text.length ? text[j + len]! : "";
            const canClose = !/\s/.test(innerPrev) && (!wordGuard || (nextAfter !== ch && !/\w/.test(nextAfter)));
            if (canClose && j > i + len) {
              closeAt = j;
              break;
            }
          }
          j++;
        }
        if (closeAt !== -1) {
          out += text.slice(i + len, closeAt);
          i = closeAt + len;
          continue;
        }
      }
    }
    out += text[i]!;
    i++;
  }
  return out;
}

export function plainMarkdownExcerpt(raw: string, maxChars = MAX_EXCERPT_CHARS): string {
  const withoutBlocks = stripLinksAndImages(raw.replace(/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/gm, ""))
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^ {0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^ {0,3}>+[ \t]?/gm, "");
  const stripped = stripDelim(
    stripDelim(
      stripDelim(
        stripDelim(
          stripDelim(stripDelim(stripDelim(withoutBlocks, "***", false), "___", false), "**", false),
          "__",
          false,
        ),
        "~~",
        false,
      ),
      "*",
      true,
    ),
    "_",
    true,
  );
  return stripped
    .replace(/\\([\\`*_[\]<>#|~()-])/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

export function revisionDivider(comments: readonly ThreadComment[], index: number): number | null {
  if (index === 0) return null;
  const prev = comments[index - 1]?.prNumber;
  const cur = comments[index]?.prNumber;
  return prev !== undefined && cur !== undefined && cur !== prev ? cur : null;
}

export interface ThreadVersion {
  key: "commented" | "published";
  label: string;
  sha: string;
  path: string;
}

export function threadVersions(thread: AnchoredThreadView, revisions: readonly RevisionView[] = []): ThreadVersion[] {
  const path = thread.origin?.path ?? thread.anchor?.path;
  const sha = thread.origin?.commitSha ?? thread.anchor?.commitSha;
  if (!path) return [];
  const out: ThreadVersion[] = [];
  if (sha && isGitOid(sha)) out.push({ key: "commented", label: "When commented", sha, path });
  const pr = thread.origin?.prNumber ?? thread.segments?.[0]?.prNumber;
  const merged = revisions.find((r) => r.prNumber === pr)?.mergeCommitSha;
  if (pr && merged && isGitOid(merged)) out.push({ key: "published", label: `As published in #${pr}`, sha: merged, path });
  return out;
}
