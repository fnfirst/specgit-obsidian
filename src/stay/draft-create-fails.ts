import type { BranchFile } from "../auth/git-copy";
import type { Looked } from "../changes/model";
import { isFreshLocalUntitled } from "./draft-batch";
import { draftCase, follows, type Draft, type FileFacts, type StayDrafts } from "./draft-state";
import { RETRY_WAITS_MS, retryWaitFor } from "./outbound-pass";
import type { StayPorts } from "./types";
import type { BackoffWaits, WakeClock } from "./wait";

const MAX_CREATE_FAIL_STRIKES = 3;

export function draftFailureTag(draft: Pick<Draft, "branch" | "blob" | "prNumber">): string {
  return `${draft.branch}\0${draft.blob ?? ""}\0${draft.prNumber ?? ""}`;
}

function isPermanentCreateError(file: BranchFile): boolean {
  return file.kind === "absent" || (file.kind === "unreadable" && file.outage !== true);
}

export function failCreateOrWait(input: {
  path: string;
  draft: Draft;
  permanent: boolean;
  failedCreates: Map<string, string>;
  waiting: BackoffWaits;
  wait: (path: string) => void;
  settled: (path: string) => void;
  onSettledFail: () => void;
}): void {
  if (!input.permanent && input.waiting.failures(input.path, undefined) + 1 < MAX_CREATE_FAIL_STRIKES) {
    input.wait(input.path);
    return;
  }
  input.failedCreates.set(input.path, draftFailureTag(input.draft));
  input.settled(input.path);
  input.onSettledFail();
}

export function canHoldCreateCollision(input: {
  looked: Looked;
  path: string;
  draft: Draft;
  ports: Pick<StayPorts, "documentFor" | "disconnected" | "isDoomedDraft" | "login">;
  deletedHere: boolean;
  isLiveDeleted: boolean;
  isDeletedLocally: boolean;
  facts: FileFacts;
  policy: StayDrafts;
}): boolean {
  const doc = input.ports.documentFor(input.path);
  if (!doc || input.ports.disconnected(doc) || input.ports.isDoomedDraft?.(input.path) === true || input.deletedHere || input.isLiveDeleted || input.looked.repo.has(input.path) || input.isDeletedLocally) return false;
  return draftCase({ file: input.facts, draft: input.draft, login: input.ports.login(), policy: input.policy, leftAlone: null, ended: null }).kind === "create";
}

export const hasBatchedDrafts = (ports: Pick<StayPorts, "draftBatch" | "draftTexts">): boolean =>
  ports.draftBatch !== undefined || ports.draftTexts !== undefined;

export async function readBatchedDraftTexts(input: {
  asked: ReadonlyArray<{ doc: import("../mapping").DocumentRef; sha: string }>;
  targets: ReadonlyArray<{ path: string }>;
  skip: ReadonlySet<string>;
  looked: Looked;
  drafts: NonNullable<Looked["drafts"]>;
  ports: Pick<StayPorts, "draftBatch" | "draftTexts" | "documentFor" | "disconnected" | "inGroup">;
  strikes: number;
  failedCreates: ReadonlyMap<string, string>;
  batchFallbackPaths: Set<string>;
  wake: WakeClock;
  isCurrent: () => boolean;
  failCreate: (path: string, draft: Draft) => void;
}): Promise<{ texts: Map<string, string>; outage: boolean; strikes: number }> {
  const { asked, targets, skip, looked, drafts, ports, failedCreates, batchFallbackPaths } = input;
  for (const path of [...batchFallbackPaths]) {
    const dr = drafts.byPath.get(path);
    if (!dr || skip.has(path) || looked.files.has(path) || looked.repo.has(path) || failedCreates.get(path) === draftFailureTag(dr)) {
      batchFallbackPaths.delete(path);
    }
  }
  const baseStrikes = batchFallbackPaths.size === 0 && input.strikes >= MAX_CREATE_FAIL_STRIKES ? 0 : input.strikes;
  if (asked.length === 0) return { texts: new Map(), outage: false, strikes: baseStrikes };
  if (!input.isCurrent()) return { texts: new Map(), outage: false, strikes: baseStrikes };
  if (ports.draftBatch) {
    const batch = await ports.draftBatch(asked);
    if (!input.isCurrent()) return { texts: new Map(), outage: false, strikes: baseStrikes };
    if (batch.failedShas.size > 0) {
      for (const [path, dr] of drafts.byPath) {
        if (skip.has(path) || !dr.blob || !batch.failedShas.has(dr.blob) || looked.files.has(path) || looked.repo.has(path)) continue;
        const doc = ports.documentFor(path);
        if (!doc || ports.disconnected(doc) || (ports.inGroup(path) && dr.inGroup !== true) || isFreshLocalUntitled(path, undefined)) continue;
        input.failCreate(path, dr);
      }
    }
    const strikes = batch.outage ? baseStrikes + 1 : 0;
    const outage = batch.outage && strikes < MAX_CREATE_FAIL_STRIKES;
    if (batch.outage && !outage) {
      for (const { path } of targets) {
        if (!failedCreates.has(path)) batchFallbackPaths.add(path);
      }
    } else if (!batch.outage) batchFallbackPaths.clear();
    if (outage) input.wake.at(retryWaitFor(RETRY_WAITS_MS, strikes));
    return { texts: batch.texts, outage, strikes };
  }
  const texts = await ports.draftTexts!(asked);
  if (!input.isCurrent()) return { texts: new Map(), outage: false, strikes: baseStrikes };
  const strikes = texts.size > 0 ? 0 : baseStrikes + 1;
  const outage = texts.size === 0 && strikes < MAX_CREATE_FAIL_STRIKES;
  if (texts.size === 0 && !outage) {
    for (const { path } of targets) {
      if (!failedCreates.has(path)) batchFallbackPaths.add(path);
    }
  } else if (texts.size > 0) batchFallbackPaths.clear();
  if (outage) input.wake.at(retryWaitFor(RETRY_WAITS_MS, strikes));
  return { texts, outage, strikes };
}

export function acceptReadDraft(input: {
  path: string;
  draft: Draft;
  there: BranchFile;
  forCreate: boolean;
  minePolicy: boolean;
  failedCreates: Map<string, string>;
  waiting: BackoffWaits;
  wait: (path: string) => void;
  settled: (path: string) => void;
  onSettledFail: () => void;
}): Extract<BranchFile, { kind: "file" }> | null {
  const { path, draft, there, forCreate, minePolicy } = input;
  if (there.kind !== "file") {
    if (forCreate) {
      failCreateOrWait({ path, draft, permanent: isPermanentCreateError(there), failedCreates: input.failedCreates, waiting: input.waiting, wait: input.wait, settled: input.settled, onSettledFail: input.onSettledFail });
    } else input.wait(path);
    return null;
  }
  if (minePolicy && draft.blob !== there.sha) {
    if (forCreate) {
      failCreateOrWait({ path, draft, permanent: false, failedCreates: input.failedCreates, waiting: input.waiting, wait: input.wait, settled: input.settled, onSettledFail: input.onSettledFail });
    } else input.wait(path);
    return null;
  }
  return there;
}

export function pruneFailedCreates(
  failedCreates: Map<string, string>,
  looked: Looked,
  drafts: NonNullable<Looked["drafts"]>,
): void {
  for (const [path, tag] of failedCreates) {
    const draft = drafts.byPath.get(path);
    if (!draft || looked.files.has(path) || looked.repo.has(path) || draftFailureTag(draft) !== tag) {
      failedCreates.delete(path);
    }
  }
}

interface HydrationScanInput {
  looked: Looked | null;
  ports: Pick<StayPorts, "documentFor" | "vault" | "login" | "disconnected" | "inGroup" | "isDoomedDraft">;
  isRetired: (path: string, draft: Draft) => boolean;
  isDeletedLocally: (path: string) => boolean;
  isLiveDeleted: (path: string) => boolean;
  isDeletedHere: (path: string) => boolean;
  isCaseHeld: (path: string) => boolean;
  hasCaseCollision: (path: string) => boolean;
  isPausedRename: (path: string, draft: Draft) => boolean;
  isHeldDeleted: (path: string) => boolean;
  isFailedCreate: (path: string, draft: Draft) => boolean;
  policyFor: (path: string, draft: Pick<Draft, "blob">) => StayDrafts;
  failedKeys?: Iterable<string>;
}

export function scanDraftHydration(input: HydrationScanInput): { pending: Set<string>; skipped: Set<string> } {
  const pending = new Set<string>();
  const skipped = new Set<string>();
  const drafts = input.looked?.drafts;
  if (!drafts) return { pending, skipped };
  const { looked, ports } = input;
  for (const [path, draft] of drafts.byPath) {
    if (draft.blob === null || ports.vault.exists(path) || looked!.repo.has(path)) continue;
    const doc = ports.documentFor(path);
    const permanentSkip =
      doc === null ||
      ports.disconnected(doc) ||
      (ports.inGroup(path) && draft.inGroup !== true) ||
      input.isLiveDeleted(path) ||
      ports.isDoomedDraft?.(path) === true ||
      input.isDeletedHere(path) ||
      isFreshLocalUntitled(path, undefined) ||
      input.isRetired(path, draft) ||
      input.isDeletedLocally(path) ||
      input.isCaseHeld(path) ||
      input.hasCaseCollision(path) ||
      input.isPausedRename(path, draft) ||
      input.isHeldDeleted(path) ||
      input.isFailedCreate(path, draft) ||
      looked!.deleted.some((g) => g.path === path) ||
      !follows(draft, ports.login(), undefined, input.policyFor(path, draft));
    if (permanentSkip) skipped.add(path);
    else pending.add(path);
  }
  if (input.failedKeys) {
    for (const path of input.failedKeys) {
      if (!ports.vault.exists(path) && !looked!.repo.has(path) && !pending.has(path)) skipped.add(path);
    }
  }
  return { pending, skipped };
}
