import type { BlobsAnswer, BranchFile } from "../auth/git-copy";
import { gitBlobShaOfText } from "../changes/blob-sha";
import type { CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { stripBom } from "../disk/line-endings";
import { mayTrash } from "../disk/trash-guard";
import type { DocumentRef } from "../mapping";
import type { NotePhase } from "../status";
import type { Activity } from "./activity";
import type { StayPorts } from "./types";

export interface NotePhasePolicy {
  readonly hasLiveRoom: boolean;
  readonly blocksInbound: boolean;
  readonly blocksInboundAllowLive: boolean;
  readonly allowsStayOutbound: boolean;
}

export const NOTE_PHASE_POLICY: Readonly<Record<NotePhase, NotePhasePolicy>> = {
  local: { hasLiveRoom: false, blocksInbound: false, blocksInboundAllowLive: false, allowsStayOutbound: true },
  joining: { hasLiveRoom: false, blocksInbound: true, blocksInboundAllowLive: true, allowsStayOutbound: false },
  live: { hasLiveRoom: true, blocksInbound: true, blocksInboundAllowLive: false, allowsStayOutbound: false },
  offline: { hasLiveRoom: false, blocksInbound: false, blocksInboundAllowLive: false, allowsStayOutbound: true },
  blocked: { hasLiveRoom: false, blocksInbound: false, blocksInboundAllowLive: false, allowsStayOutbound: false },
  locked: { hasLiveRoom: false, blocksInbound: false, blocksInboundAllowLive: false, allowsStayOutbound: false },
};

export const allowsOutbound = (ports: { phaseOf(path: string): NotePhase; statusOf?(path: string): { phase: NotePhase; why?: string } | undefined }, path: string): boolean => {
  const phase = ports.phaseOf(path);
  if (NOTE_PHASE_POLICY[phase].allowsStayOutbound) return true;
  return phase === "blocked" && ports.statusOf?.(path)?.why === "too-large";
};

export const blocksInboundNow = (ports: { phaseOf(path: string): NotePhase; bound?: (path: string) => boolean }, path: string): boolean =>
  ports.bound?.(path) === true || NOTE_PHASE_POLICY[ports.phaseOf(path)].blocksInbound;

export const blocksMoveFromNow = (ports: { phaseOf(path: string): NotePhase; bound?: (path: string) => boolean }, path: string): boolean =>
  ports.bound?.(path) === true || NOTE_PHASE_POLICY[ports.phaseOf(path)].blocksInboundAllowLive;

export const holdsOpenDeletedNote = (ports: { statusOf?(path: string): { phase: NotePhase; why?: string } | undefined }, path: string): boolean => {
  const status = ports.statusOf?.(path);
  return status?.phase === "locked" && status.why === "deleted";
};

export const leftToOpenEditor = async (ports: Pick<StayPorts, "markOpenDeleted" | "vault">, path: string, sha: string): Promise<boolean> =>
  ports.markOpenDeleted !== undefined && mayTrash(await ports.vault.read(path), sha, () => false) && !(await ports.vault.hasUnsavedText(path)) && ports.markOpenDeleted(path);

export const READS_PER_PASS = 40;
export const BRANCH_READ_CONCURRENCY = 5;

export async function prefetchBranchDrafts(
  items: ReadonlyArray<{ path: string; doc: DocumentRef; branch: string }>,
  read: (doc: DocumentRef, branch: string) => Promise<BranchFile>,
  isCurrent: () => boolean,
  concurrency = BRANCH_READ_CONCURRENCY,
): Promise<Map<string, BranchFile>> {
  const out = new Map<string, BranchFile>();
  if (items.length === 0) return out;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (isCurrent()) {
      const i = cursor++;
      if (i >= items.length) return;
      const item = items[i]!;
      try {
        const file = await read(item.doc, item.branch);
        if (isCurrent()) out.set(item.path, file);
      } catch {
        void 0;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

export const trashedWords = (names: readonly string[], options?: { permanent?: boolean; source?: "github" | "specgit" }): string => {
  const one = names.length === 1;
  const target = one ? names[0]! : `${names.length} notes`;
  const where = options?.source === "specgit" ? "GitHub or specgit.com" : "GitHub";
  const action = options?.permanent === true ? `Permanently deleted ${target}.` : `Moved ${target} to the trash.`;
  return `${action} ${one ? "It was" : "They were"} deleted on ${where}.`;
};

export const heldDeletesWords = (count: number, permanent = false): string =>
  `${count} notes were deleted on GitHub at once, so none was ${permanent ? "permanently deleted" : "moved to the trash"}.`;

export const BATCHES_AT_ONCE = 3;

export const UNTITLED_NOTE = /(?:^|\/)Untitled(?: \d+)?\.(?:md|canvas|base)$/i;
export const UNTITLED_CANVAS = /(?:^|\/)Untitled(?: \d+)?\.canvas$/i;
export const BLANK_CANVAS_MAX_BYTES = 64;

export const isBlankUntitledCanvasText = (text: string): boolean => {
  const trimmed = stripBom(text).trim();
  if (trimmed === "" || trimmed === "{}") return true;
  if (trimmed.length > BLANK_CANVAS_MAX_BYTES) return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.some((key) => key !== "nodes" && key !== "edges")) return false;
    const nodesOk = record.nodes === undefined || (Array.isArray(record.nodes) && record.nodes.length === 0);
    const edgesOk = record.edges === undefined || (Array.isArray(record.edges) && record.edges.length === 0);
    return nodesOk && edgesOk;
  } catch {
    return false;
  }
};

export const BLANK_CANVAS_SHAS: ReadonlySet<string> = new Set(
  [
    "",
    "{}",
    "{}\n",
    "{}\r\n",
    '{"nodes":[],"edges":[]}',
    '{"nodes":[],"edges":[]}\n',
    '{"nodes":[],"edges":[]}\r\n',
    '{"edges":[],"nodes":[]}',
    '{"edges":[],"nodes":[]}\n',
    '{\n  "nodes": [],\n  "edges": []\n}',
    '{\n  "nodes": [],\n  "edges": []\n}\n',
    '{\n  "nodes": [],\n  "edges": []\n}\r\n',
    '{\n\t"nodes": [],\n\t"edges": []\n}',
    '{\n\t"nodes": [],\n\t"edges": []\n}\n',
    '{\n\t"nodes": [],\n\t"edges": []\n}\r\n',
  ].flatMap((text) => [gitBlobShaOfText(text, "sha1"), gitBlobShaOfText(text, "sha256")]),
);

const BLANK_BASE_MAX_BYTES = 64;
export const BLANK_BASE_SHAS: ReadonlySet<string> = new Set(
  [
    "views:\n  - type: table\n    name: Table\n",
    "views:\n  - type: table\n    name: Table",
    "views:\r\n  - type: table\r\n    name: Table\r\n",
    "views:\r\n  - type: table\r\n    name: Table",
    "views: []",
    "views: []\n",
    "views: []\r\n",
  ].flatMap((text) => [gitBlobShaOfText(text, "sha1"), gitBlobShaOfText(text, "sha256")]),
);

export const isFreshLocalUntitled = (path: string, entry: Pick<CacheEntry, "base" | "sent"> | undefined): boolean =>
  entry !== undefined && entry.base === null && entry.sent === undefined && UNTITLED_NOTE.test(path);

export const isBlankLocalNew = (
  path: string,
  entry: Pick<CacheEntry, "base" | "sent" | "size" | "sha"> | undefined,
): boolean => {
  if (entry === undefined || entry.base !== null || entry.sent !== undefined) return false;
  if (entry.size === 0) return true;
  if (/\.canvas$/i.test(path)) return entry.size <= BLANK_CANVAS_MAX_BYTES && BLANK_CANVAS_SHAS.has(entry.sha);
  if (/\.base$/i.test(path) && UNTITLED_NOTE.test(path)) return entry.size <= BLANK_BASE_MAX_BYTES && BLANK_BASE_SHAS.has(entry.sha);
  return false;
};

export const isBlankLocalUntitled = (
  path: string,
  entry: Pick<CacheEntry, "base" | "sent" | "size" | "sha"> | undefined,
): boolean => isFreshLocalUntitled(path, entry) && isBlankLocalNew(path, entry);

export interface DraftTextBatchResult {
  texts: Map<string, string>;
  outage: boolean;
  failedShas: Set<string>;
}

export async function fetchDraftBlobBatchResult(
  asked: ReadonlyArray<{ doc: DocumentRef; sha: string }>,
  fetchBatch: (repo: string, files: ReadonlyArray<{ sha: string; path: string }>) => Promise<BlobsAnswer>,
  batchSize: number,
  concurrency = BATCHES_AT_ONCE,
): Promise<DraftTextBatchResult> {
  const texts = new Map<string, string>();
  const failedShas = new Set<string>();
  if (asked.length === 0) return { texts, outage: false, failedShas };
  const chunks: Array<ReadonlyArray<{ doc: DocumentRef; sha: string }>> = [];
  for (let at = 0; at < asked.length; at += batchSize) {
    chunks.push(asked.slice(at, at + batchSize));
  }
  let cursor = 0;
  let stopped = false;
  let outage = false;
  const worker = async (): Promise<void> => {
    while (!stopped) {
      const index = cursor++;
      if (index >= chunks.length) return;
      const run = chunks[index]!;
      const answer = await fetchBatch(
        run[0]!.doc.repo,
        run.map(({ doc, sha }) => ({ sha, path: doc.path })),
      );
      if (answer.kind !== "answered") {
        outage = answer.kind === "outage";
        stopped = true;
        return;
      }
      for (const { sha } of run) {
        const read = answer.files.get(sha);
        if (read?.kind === "text") texts.set(sha, read.text);
        else if (read?.kind === "too_large" || read?.kind === "not_text") failedShas.add(sha);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker()));
  return { texts, outage, failedShas };
}

export async function fetchDraftTextBatches(
  asked: ReadonlyArray<{ doc: DocumentRef; sha: string }>,
  fetchBatch: (repo: string, files: ReadonlyArray<{ sha: string; path: string }>) => Promise<BlobsAnswer>,
  batchSize: number,
  concurrency = BATCHES_AT_ONCE,
): Promise<Map<string, string>> {
  return (await fetchDraftBlobBatchResult(asked, fetchBatch, batchSize, concurrency)).texts;
}

export function isExternalLookChange(prev: Looked | null, next: Looked, activity: Pick<Activity, "isWriting" | "lastWrittenSha">): boolean {
  if (prev === null) return true;
  if (prev.repo.size !== next.repo.size) return true;
  for (const [path, sha] of next.repo) {
    if (prev.repo.get(path) !== sha) return true;
  }
  const prevDeleted = new Set(prev.deleted.map((gone) => gone.path));
  for (const gone of next.deleted) {
    if (!prevDeleted.has(gone.path)) return true;
  }
  const prevDrafts = prev.drafts?.byPath;
  const nextDrafts = next.drafts?.byPath;
  if ((prevDrafts === undefined) !== (nextDrafts === undefined)) return true;
  if (prevDrafts && nextDrafts) {
    if (prevDrafts.size !== nextDrafts.size) return true;
    for (const [path, draft] of nextDrafts) {
      const before = prevDrafts.get(path);
      if (!before || before.blob !== draft.blob || before.branch !== draft.branch || before.prNumber !== draft.prNumber) return true;
    }
  }
  for (const path of prev.files.keys()) {
    if (!next.files.has(path) && !activity.isWriting(path) && activity.lastWrittenSha(path) === undefined) return true;
  }
  for (const [path, entry] of next.files) {
    const before = prev.files.get(path);
    if (before !== undefined && before.sha === entry.sha) continue;
    if (activity.isWriting(path) || activity.lastWrittenSha(path) === entry.sha) continue;
    return true;
  }
  return false;
}

export async function runConcurrent(tasks: ReadonlyArray<() => Promise<void>>, concurrency = BATCHES_AT_ONCE): Promise<void> {
  if (tasks.length === 0) return;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++]!;
      await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
}
