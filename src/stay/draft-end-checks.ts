import { gitBlobShaOfText, hashAlgorithmOfOid } from "../changes/blob-sha";
import type { CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { type DocumentRef, lookedNoticeName } from "../mapping";
import { sameLogin } from "../shared/review-flow";
import type { NotePhase } from "../status";
import { leftToTheLiveFile } from "./closed-elsewhere";
import type { DraftRenames } from "./draft-renames";
import { type Case, draftCase, type Draft, type Ended } from "./draft-state";
import type { End } from "./ends";
import type { StayHolds } from "./holds";
import type { StayNoticeDedupe } from "./notice-dedupe";
import { saidOf } from "./said-of";
import type { StayPorts } from "./types";
import { DRAFT_SAID } from "./words";

export async function checkBranchFileRemoved(input: {
  path: string;
  doc: DocumentRef;
  draft: Draft;
  ports: Pick<StayPorts, "draftFile">;
  checked: Map<string, { tag: string; result: "present" | "removed" }>;
  isCurrent: () => boolean;
  ready: () => boolean;
  spendRead: () => void;
  wait: () => void;
  revertedMatchesMain?: { mainSha: string; sentSha: string };
}): Promise<"removed" | "present" | "wait"> {
  const tag = `${input.draft.branch}\0${input.draft.prNumber ?? ""}${input.revertedMatchesMain ? `\0reverted:${input.revertedMatchesMain.sentSha}` : ""}`;
  const cached = input.checked.get(input.path);
  if (cached?.tag === tag) return cached.result;
  if (!input.ready()) return "wait";
  input.spendRead();
  const there = await input.ports.draftFile(input.doc, input.draft.branch);
  if (!input.isCurrent()) return "wait";
  if (there.kind === "absent") {
    input.checked.set(input.path, { tag, result: "removed" });
    return "removed";
  }
  if (there.kind === "file") {
    if (
      input.revertedMatchesMain &&
      gitBlobShaOfText(there.text, hashAlgorithmOfOid(input.revertedMatchesMain.mainSha)) === input.revertedMatchesMain.mainSha
    ) {
      input.checked.set(input.path, { tag, result: "removed" });
      return "removed";
    }
    input.checked.set(input.path, { tag, result: "present" });
    return "present";
  }
  input.wait();
  return "wait";
}

export interface SeenDraftEntry {
  prNumber: number | null;
  branch: string;
  group: boolean;
  blob: string | null;
  wasLive: boolean;
  by?: string | null;
  lastBy?: string | null;
  byMe?: boolean;
}

export function seenDraftEntry(
  prev: SeenDraftEntry | undefined,
  draft: Pick<Draft, "prNumber" | "branch" | "inGroup" | "blob" | "by" | "lastBy">,
  isLive: boolean,
  login: string,
): SeenDraftEntry {
  const sameDraft = prev !== undefined && prev.prNumber === draft.prNumber && prev.branch === draft.branch;
  const byMe = (sameDraft && prev.byMe === true) || sameLogin(draft.by, login) || sameLogin(draft.lastBy, login);
  return {
    prNumber: draft.prNumber,
    branch: draft.branch,
    group: draft.inGroup === true,
    blob: draft.blob,
    wasLive: isLive || prev?.wasLive === true,
    by: draft.by,
    ...(draft.lastBy !== undefined ? { lastBy: draft.lastBy } : {}),
    ...(byMe ? { byMe: true } : {}),
  };
}

export function collectBranchPaths(
  branch: string,
  looked: Looked | null,
  seenDrafts: ReadonlyMap<string, SeenDraftEntry>,
): string[] {
  const out = new Set<string>();
  if (looked?.drafts) for (const [p, d] of looked.drafts.byPath) if (d.branch === branch) out.add(p);
  for (const [p, s] of seenDrafts) if (s.branch === branch) out.add(p);
  if (looked) for (const [p, e] of looked.files) if (e.sentTo === `branch:${branch}`) out.add(p);
  return [...out];
}

export async function checkDraftEnded(input: {
  path: string;
  doc: DocumentRef;
  looked: Looked;
  entry: CacheEntry | undefined;
  seen: SeenDraftEntry | undefined;
  phase: NotePhase;
  inboundWillHandle: boolean;
  isMoveUnsure: boolean;
  baseInput: Parameters<typeof draftCase>[0];
  ports: StayPorts;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  renames: DraftRenames;
  ends: ReadonlyMap<string, End | "unknown">;
  endsAsked: ReadonlySet<string>;
  endsClosedByMe?: ReadonlySet<string>;
  endsRetryAfterMs: number | undefined;
  seenDrafts: Map<string, SeenDraftEntry>;
  heardEndPaths: Set<string>;
  branchRemovedChecked: Map<string, { tag: string; result: "present" | "removed" }>;
  endedMemo: { set(path: string, one: { sent: string; ended: Ended; base?: string | null; closedByMe?: boolean }): void };
  isCurrent: () => boolean;
  ready: (spend: boolean) => boolean;
  spendRead: () => void;
  wait: () => void;
  waitEnd: (retryAfterMs?: number) => void;
  settled: () => void;
  markRescan?: () => void;
  ownEmptyDiff?: boolean;
  noteOwnBlob?: (path: string, sha: string) => void;
  keepClosed: (looked: Looked, path: string, doc: DocumentRef, closedMeta?: { pr?: string; blob?: string }) => Promise<boolean>;
}): Promise<{ done: true; changed: boolean } | { done: false; ended: Ended; answer: Case; closedByMe: boolean; closedMeta: { pr?: string; blob?: string } }> {
  const { path, doc, looked, entry, seen, phase, ports } = input;
  if (entry && input.renames.moving(looked, path, entry)) {
    input.waitEnd();
    return { done: true, changed: false };
  }
  const together = input.ends.get(path);
  if (!input.ready(together === undefined && !input.endsAsked.has(path))) return { done: true, changed: false };
  if (together === undefined && !input.endsAsked.has(path)) input.spendRead();
  const knownPr = Number(/^(?:pr|group):(\d+)$/.exec(entry?.sentTo ?? "")?.[1] ?? "") || seen?.prNumber || null;
  const isGroup = entry?.sentTo?.startsWith("group:") === true || seen?.group === true;
  let end: End | "unknown";
  let byMe = false;
  if (together !== undefined) {
    end = together;
    byMe = input.endsClosedByMe?.has(path) === true;
  } else if (input.endsAsked.has(path)) {
    end = "unknown";
  } else if (ports.reviewEndDetail) {
    const detail = await ports.reviewEndDetail(doc, isGroup, knownPr);
    end = detail.end;
    byMe = detail.closedByMe;
  } else {
    end = await ports.reviewEnd(doc, isGroup, knownPr);
  }
  if (!input.isCurrent()) return { done: true, changed: false };
  if (end === "removed-on-branch") {
    if (input.ownEmptyDiff === true) {
      input.waitEnd();
      return { done: true, changed: false };
    }
    input.seenDrafts.delete(path);
    input.heardEndPaths.delete(path);
    notifyRemovedOnBranch({ path, looked, ports, holds: input.holds, ...(input.notices ? { notices: input.notices } : {}), settled: input.settled });
    return { done: true, changed: false };
  }
  const listStillHoldsIt = looked.drafts?.level !== true && looked.drafts?.byPath.has(path) === true;
  if (end === "open" && input.ownEmptyDiff !== true && seen !== undefined && seen.prNumber !== null && !ports.disconnected(doc) && !listStillHoldsIt) {
    const fakeDraft: Draft = { branch: seen.branch, blob: null, by: null, prNumber: seen.prNumber };
    const mainSha = looked.repo.get(path);
    const revertedMatchesMain = entry?.sent !== undefined && mainSha !== undefined && entry.sent !== mainSha ? { mainSha, sentSha: entry.sent } : undefined;
    const removed = await handleRemovedOnBranchCheck({ path, doc, draft: fakeDraft, looked, ports, holds: input.holds, ...(input.notices ? { notices: input.notices } : {}), checked: input.branchRemovedChecked, isCurrent: input.isCurrent, ready: () => input.ready(true), spendRead: input.spendRead, wait: input.wait, settled: input.settled, ...(input.markRescan ? { markRescan: input.markRescan } : {}), ...(revertedMatchesMain ? { revertedMatchesMain } : {}) });
    if (removed) {
      if (input.holds.quietSince(path) === undefined) input.seenDrafts.delete(path);
      input.heardEndPaths.delete(path);
      return { done: true, changed: false };
    }
  }
  if (end === "unknown" || end === "open") {
    input.waitEnd(end === "unknown" && input.endsAsked.has(path) ? input.endsRetryAfterMs : undefined);
    return { done: true, changed: false };
  }
  if (await leftToTheLiveFile({ path, doc, end, prNumber: knownPr, onMain: looked.repo.has(path), ports, isCurrent: input.isCurrent, forgetSeen: () => void (input.seenDrafts.delete(path), input.heardEndPaths.delete(path)), waitEnd: input.waitEnd })) return { done: true, changed: false };
  if (end === "closed" || end === "closedUnnamed" || ((phase === "live" || entry?.sent === undefined || input.isMoveUnsure) && (end === "discarded" || end === "none"))) {
    const mayBeRenamed = await renameMayExplain({ path, doc, ports, holds: input.holds, within: CLOSED_SETTLE_MS });
    if (!input.isCurrent()) return { done: true, changed: false };
    if (mayBeRenamed) {
      input.holds.holdRemovedQuietly(looked, path, ports.now());
      input.waitEnd();
      return { done: true, changed: false };
    }
    const closedMeta = { ...(seen?.prNumber != null ? { pr: `${seen.group ? "group" : "pr"}:${seen.prNumber}` } : seen?.branch ? { pr: seen.branch } : {}), ...(seen?.blob ? { blob: seen.blob } : {}) };
    return { done: true, changed: await input.keepClosed(looked, path, doc, closedMeta) };
  }
  const closedMeta = {
    ...(seen?.prNumber != null ? { pr: `${seen.group ? "group" : "pr"}:${seen.prNumber}` } : seen?.branch ? { pr: seen.branch } : entry?.sentTo !== undefined ? { pr: entry.sentTo } : {}),
    ...(seen?.blob ? { blob: seen.blob } : entry?.sent !== undefined ? { blob: entry.sent } : {}),
  };
  const closedByMe =
    byMe ||
    end === "none" ||
    seen?.byMe === true ||
    sameLogin(seen?.by, ports.login()) ||
    sameLogin(seen?.lastBy, ports.login());
  const ended: Ended = end === "published" ? "published" : "discarded";
  const answer = draftCase({ ...input.baseInput, ended });
  if (answer.kind !== "restore" && answer.kind !== "settle") {
    input.seenDrafts.delete(path);
    input.heardEndPaths.delete(path);
  }
  if (answer.kind === "end-own" && entry?.sent !== undefined) {
    if (input.inboundWillHandle && ended === "published" && entry.sent === looked.repo.get(path)) input.noteOwnBlob?.(path, entry.sent);
    input.endedMemo.set(path, { sent: entry.sent, ended, base: entry.base, ...(closedByMe ? { closedByMe: true } : {}) });
    ports.agreed(path, null);
  }
  return { done: false, ended, answer, closedByMe, closedMeta };
}

export function notifyRemovedOnBranch(input: {
  path: string;
  looked: Looked;
  ports: StayPorts;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  settled: () => void;
}): void {
  const wasQuiet = input.holds.endQuiet(input.path);
  if (input.holds.holdRemovedOnBranch(input.looked, input.path) || wasQuiet) {
    const msg = saidOf(input.ports, input.path, DRAFT_SAID.removedOnBranch(lookedNoticeName(input.looked, input.path)));
    const action = { label: DRAFT_SAID.closedElsewhereButton, run: () => input.ports.openStatus?.() };
    if (input.notices) input.notices.show(input.ports, input.path, "removed-on-branch", msg, action, { lasting: true });
    else input.ports.notify(msg, action, { lasting: true });
  }
  input.settled();
}

const RENAME_SETTLE_MS = 3 * 60_000;
const CLOSED_SETTLE_MS = 60_000;

async function renameMayExplain({ path, doc, draft, ports, holds, within = RENAME_SETTLE_MS }: { path: string; doc: DocumentRef; draft?: Draft; ports: Pick<StayPorts, "isMoving" | "movedTo" | "now" | "renamedTo" | "followedFrom">; holds: StayHolds; within?: number }): Promise<boolean> {
  if (ports.isMoving?.(path) === true || ports.movedTo?.(path) === true) return true;
  if (ports.now() - (holds.quietSince(path) ?? ports.now()) >= within) return false;
  if (draft === undefined && ports.followedFrom?.(path) !== undefined) return true;
  return draft?.renamedFrom !== undefined || ((await ports.renamedTo?.(doc).catch(() => "unknown")) ?? null) !== null;
}

export async function handleRemovedOnBranchCheck(input: {
  path: string;
  doc: DocumentRef;
  draft: Draft;
  looked: Looked;
  ports: StayPorts;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  checked: Map<string, { tag: string; result: "present" | "removed" }>;
  isCurrent: () => boolean;
  ready: () => boolean;
  spendRead: () => void;
  wait: () => void;
  settled: () => void;
  markRescan?: () => void;
  revertedMatchesMain?: { mainSha: string; sentSha: string };
}): Promise<boolean> {
  const removedState = await checkBranchFileRemoved(input);
  if (!input.isCurrent()) return true;
  if (removedState === "present") {
    if (input.holds.editHoldReason(input.path) === "removedOnBranch") {
      input.holds.clearEditHold(input.path);
      input.markRescan?.();
    }
    input.notices?.hide(input.path, "removed-on-branch");
    return false;
  }
  if (removedState !== "removed") return false;
  const mayBeRenamed = await renameMayExplain(input);
  if (!input.isCurrent()) return true;
  if (mayBeRenamed) {
    input.checked.delete(input.path);
    input.notices?.hide(input.path, "removed-on-branch");
    input.holds.holdRemovedQuietly(input.looked, input.path, input.ports.now());
    input.wait();
    return true;
  }
  notifyRemovedOnBranch(input);
  return true;
}

export async function isOpenOnGitHub(input: {
  doc: DocumentRef;
  draft: Draft;
  ports: StayPorts;
  isCurrent: () => boolean;
  ready: () => boolean;
  spendRead: () => void;
  waitEnd: (retryAfterMs?: number) => void;
  retryAfterMs: number | undefined;
  path: string;
}): Promise<boolean> {
  if (input.ports.keptOpenAfterDelete?.(input.path, input.draft.prNumber) === true || input.ports.isDoomedDraft?.(input.path) === true) return false;
  if (!input.ready()) return false;
  input.spendRead();
  const end = await input.ports.reviewEnd(input.doc, input.draft.inGroup === true, input.draft.prNumber);
  if (!input.isCurrent()) return false;
  if (end === "open") return true;
  input.waitEnd(end === "unknown" ? input.retryAfterMs : undefined);
  return false;
}
