import type { NewFilePermit } from "./rename-verdicts";
import type { BranchFile, MainFile } from "../auth/git-copy";
import { gitBlobShaOfText, hashAlgorithmOfOid } from "../changes/blob-sha";
import { agreedOf, clearSent, type CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { unchangedHere } from "../changes/unchanged-here";
import { Budget } from "../disk/diff";
import { stripBom, toLf, withBomAndEol } from "../disk/line-endings";
import { buildReviewRequest, type FileMerge, mergeFile } from "../disk/structured-merge";
import type { CasePathIndex, DocumentRef } from "../mapping";
import { lookedNoticeName } from "../mapping";
import type { Activity } from "./activity";
import { rewriteCanvasFileRefsOnRename } from "./canvas-rename";
import type { DraftDeletes } from "./draft-deletes";
import type { DraftRenames } from "./draft-renames";
import type { End } from "./ends";
import type { DraftTaken } from "./draft-start";
import { type Case, draftCase, type Draft, draftKey, draftWriter, type Ended, isClean } from "./draft-state";
import type { StayHolds } from "./holds";
import { NOTE_PHASE_POLICY } from "./inbound";
import type { StayNoticeDedupe } from "./notice-dedupe";
import { changeKey } from "./outbound";
import { type DraftMergeBase, isFreshLocalUntitled, RETRY_WAITS_MS, stepBackoff } from "./outbound-pass";
import { CHOOSE_MATCHED, CHOOSE_UNREADABLE, chooseBlockedWords, type LivePauseGuard, pauseLiveForSettle, type ResolvedChoice } from "./settle-choice";
import type { StayState } from "./state";
import type { Agreement, StayPorts } from "./types";
import { CHOICE_WORDS, DRAFT_SAID } from "./words";

export function isRebasedDraftToMain(
  path: string,
  entry: Pick<CacheEntry, "sha" | "sent" | "base"> | undefined,
  hasRebasedSent?: (path: string, entry: Pick<CacheEntry, "sha" | "sent" | "base">) => boolean,
): boolean {
  return entry !== undefined && hasRebasedSent?.(path, entry) === true;
}

export function trySettleRebasedDraft(input: {
  path: string;
  draft: Draft | null;
  level: boolean;
  same: CacheEntry | undefined;
  repoSha: string | undefined;
  endedMemoHas: boolean;
  consumeRebasedSent?: (path: string, sha: string) => boolean;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  agreed: (path: string, agreement: null) => void;
  clearSeen: (path: string) => void;
  settled: (path: string) => void;
  clearConflict: (path: string) => void;
  markRescan: () => void;
}): boolean {
  const { path, draft, level, same, repoSha, endedMemoHas } = input;
  if ((draft && draft.blob !== null) || !level || same?.sent === undefined || endedMemoHas) return false;
  const rebasedKey =
    same.base === same.sent
      ? same.sent
      : same.base !== null && same.sha === same.base
        ? same.base
        : undefined;
  if (rebasedKey === undefined || repoSha !== rebasedKey || input.consumeRebasedSent?.(path, rebasedKey) !== true) return false;
  input.clearSeen(path);
  const holdReason = input.holds.editHoldReason(path);
  if (holdReason === "removedOnBranch" || holdReason === "github") input.holds.clearEditHold(path);
  input.notices?.hide(path, "removed-on-branch");
  input.agreed(path, null);
  clearSent(same);
  input.settled(path);
  input.clearConflict(path);
  input.markRescan();
  return true;
}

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

export async function resolveReopenedDeletedDraft(input: {
  path: string;
  doc: DocumentRef;
  draft: Draft;
  looked?: Looked | null;
  ports: StayPorts;
  state: StayState;
  activity: Activity;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  signal: AbortSignal;
  isCurrent: () => boolean;
  permit: () => NewFilePermit | null;
  onRestored: (path: string, sha: string, text: string, agreedSha: string | undefined) => Promise<void>;
}): Promise<void> {
  const { path, doc, draft, ports, state, activity, holds, notices } = input;
  const there = await ports.draftFile(doc, draft.branch);
  if (!input.isCurrent()) return;
  if (there.kind !== "file") {
    ports.notify(CHOOSE_UNREADABLE);
    ports.lookAgain();
    return;
  }
  const merged = mergeFile(path, null, "", stripBom(toLf(there.text)), new Budget(400));
  const writer = draftWriter(draft);
  const other = writer !== null && writer.toLowerCase() !== ports.login().toLowerCase() ? { teammate: writer } : ("github" as const);
  const chosen = await ports.chooseWhatToKeep(buildReviewRequest(path, merged.review, { other, signal: input.signal }));
  if (chosen === null || !input.isCurrent()) return;
  if (chosen === "") {
    holds.clearReopenedDeleted(path);
    notices?.hide(path, "reopened-deleted");
    ports.choice?.(path, null);
    state.save();
    ports.lookAgain();
    return;
  }
  activity.ownWrite(path);
  const permit = input.permit();
  if (permit === null) return;
  const made = await ports.vault.create(path, chosen, permit);
  if (made !== "created") {
    activity.notWritten(path);
    ports.notify(DRAFT_SAID.notApplied(lookedNoticeName(input.looked, path)));
    return;
  }
  delete state.data.deletedLocally?.[path];
  holds.clearReopenedDeleted(path);
  notices?.hide(path, "reopened-deleted");
  ports.choice?.(path, null);
  state.data.committed.push(changeKey({ kind: "new", path }));
  const holdsDraft = stripBom(toLf(chosen)) === stripBom(toLf(there.text));
  await input.onRestored(path, there.sha, chosen, holdsDraft ? gitBlobShaOfText(chosen, hashAlgorithmOfOid(there.sha)) : undefined);
  state.save();
  ports.lookAgain();
}

export async function resolvePausedRenameConflict(input: {
  from: string;
  to: string;
  draft: Draft;
  looked: Looked;
  ports: StayPorts;
  state: StayState;
  activity: Activity;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  signal: AbortSignal;
  readBase: (path: string, doc: DocumentRef, entry: Pick<CacheEntry, "sent" | "base"> | undefined, draft: Draft) => Promise<string | null>;
  isCurrent: () => boolean;
  onRenamed: (from: string, to: string, sentSha: string, agreedSha: string | undefined, draft: Draft) => void;
}): Promise<void> {
  const { from, to, draft, looked, ports, state, activity, holds, notices } = input;
  const [fromDoc, toDoc] = [ports.documentFor(from), ports.documentFor(to)];
  if (!fromDoc || !toDoc) return;
  const [mine, there] = await Promise.all([ports.vault.read(from), ports.draftFile(toDoc, draft.branch)]);
  if (!input.isCurrent()) return;
  if (mine === null || there.kind !== "file") {
    ports.notify(CHOOSE_UNREADABLE);
    ports.lookAgain();
    return;
  }
  const entry = looked.files.get(from);
  const base = await input.readBase(from, fromDoc, entry, draft);
  if (!input.isCurrent()) return;
  const merged = mergeFile(to, base === null ? null : stripBom(toLf(base)), stripBom(toLf(mine)), stripBom(toLf(there.text)), new Budget(400));
  let chosen: string | null;
  if (merged.kind === "clean") {
    chosen = merged.text;
  } else {
    const writer = draftWriter(draft);
    const other = writer !== null && writer.toLowerCase() !== ports.login().toLowerCase() ? { teammate: writer } : ("github" as const);
    chosen = await ports.chooseWhatToKeep(buildReviewRequest(to, merged.review, { other, signal: input.signal }));
  }
  if (chosen === null || !input.isCurrent()) return;
  const nextText = withBomAndEol(toLf(chosen), mine);
  activity.ownWrite(from, to);
  if (nextText !== mine) {
    const wrote = await ports.vault.process(from, (cur) => (cur === mine ? nextText : null), { confirmed: true });
    if (wrote !== "written") {
      activity.notWritten(from, to);
      ports.notify(DRAFT_SAID.notApplied(lookedNoticeName(looked, from, [from, to])));
      return;
    }
  }
  const moved = await ports.vault.rename(from, to);
  if (moved !== "renamed") {
    activity.notWritten(from, to);
    ports.notify(DRAFT_SAID.notApplied(lookedNoticeName(looked, from, [from, to])));
    return;
  }
  holds.clearPausedRename(from);
  notices?.hide(from, "paused-rename-conflict");
  ports.choice?.(from, null);
  state.data.committed.push(changeKey({ kind: "new", path: to }), changeKey({ kind: "renamed", path: to, from }));
  const thereAlgo = hashAlgorithmOfOid(there.sha);
  await rewriteCanvasFileRefsOnRename(ports.vault, activity, state, ports.now(), from, to, (canvasPath) => looked.drafts?.byPath.has(canvasPath) === true, thereAlgo);
  const holdsDraft = stripBom(toLf(nextText)) === stripBom(toLf(there.text));
  input.onRenamed(from, to, there.sha, holdsDraft ? gitBlobShaOfText(nextText, thereAlgo) : undefined, draft);
  state.save();
  ports.lookAgain();
}

export function notifyChoiceWithDedupe(input: {
  ports: StayPorts;
  notices?: StayNoticeDedupe;
  path: string;
  kind: string;
  words: string;
  label: string;
  run: () => void | Promise<unknown>;
  notice: string;
  plain?: string;
  quiet?: boolean;
}): void {
  const { ports, notices, path, kind, words, label, run, notice } = input;
  const plain = input.plain ?? notice;
  const show = (msg: string, action: { label: string; run: () => void }): void => {
    if (notices) notices.show(ports, path, kind, msg, action, { lasting: true });
    else ports.notify(msg, action, { lasting: true });
  };
  if (!ports.aware()) {
    show(plain, { label, run: () => void run() });
    return;
  }
  ports.choice?.(path, { words, label, run });
  if ((words === CHOICE_WORDS.main || words === CHOICE_WORDS.draft) && ports.bannerShows?.(path) === true) return notices?.hide(path, kind);
  if (input.quiet === true) return;
  show(notice, { label: CHOICE_WORDS.show, run: () => ports.openStatus?.() });
}

export async function runSettleDraftNow(input: {
  path: string;
  doc: DocumentRef;
  draft: Draft | undefined;
  looked: Looked;
  ports: StayPorts;
  signal: AbortSignal;
  isCurrent: () => boolean;
  isRemoteRoom: (path: string, sha: string) => boolean;
  endOwn: (path: string, doc: DocumentRef, looked: Looked) => Promise<boolean>;
  readBase: (path: string, doc: DocumentRef, entry: Pick<CacheEntry, "sent" | "base"> | undefined, draft: Draft) => Promise<string | null>;
  writeText: (path: string, mine: string, target: string) => Promise<{ ok: true; text: string; changed: boolean } | { ok: false }>;
  baseFor: (taken: DraftTaken) => Promise<() => void>;
  agreeDraft: (path: string, entry: Pick<CacheEntry, "sent" | "base"> | undefined, agreement: Agreement) => void;
  clearConflict: (path: string) => void;
  onResolved?: (path: string) => void;
}): Promise<void> {
  const { path, doc, draft, looked, ports } = input;
  let pause: LivePauseGuard | null = null;
  let resolvedChoice: ResolvedChoice | undefined;
  try {
    if (!input.isCurrent() || input.signal.aborted) return;
    const phase = ports.phaseOf(path);
    if (!NOTE_PHASE_POLICY[phase].allowsStayOutbound) {
      const mainMoved = looked.repo.has(path) && looked.files.get(path)?.base !== looked.repo.get(path);
      if (draft && phase === "live" && mainMoved && !(await ports.vault.hasUnsavedText(path))) {
        await ports.settleReview(path);
        return;
      }
      const paused = await pauseLiveForSettle(ports, path, doc);
      if (paused === "blocked") {
        ports.notify(chooseBlockedWords(ports.enabled()));
        return;
      }
      pause = paused;
    }
    if (!draft) {
      await input.endOwn(path, doc, looked);
      ports.lookAgain();
      return;
    }
    const there = await ports.draftFile(doc, draft.branch);
    const mine = await ports.vault.read(path);
    if (!input.isCurrent()) return;
    if (there.kind === "absent") {
      input.clearConflict(path);
      input.onResolved?.(path);
      ports.notify(CHOOSE_MATCHED);
      ports.lookAgain();
      return;
    }
    if (there.kind !== "file" || mine === null) {
      ports.notify(CHOOSE_UNREADABLE);
      ports.lookAgain();
      return;
    }
    const entry = looked.files.get(path);
    if (isFreshLocalUntitled(path, entry)) return;
    const algo = hashAlgorithmOfOid(there.sha);
    if (stripBom(toLf(mine)) === stripBom(toLf(there.text))) {
      resolvedChoice = { text: mine, base: there.text };
      (await input.baseFor({ path, doc, draft, entry, samePublished: looked.repo.get(path) === there.sha }))();
      input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), agreed: gitBlobShaOfText(mine, algo) });
      input.clearConflict(path);
      input.onResolved?.(path);
      ports.notify(CHOOSE_MATCHED);
      ports.lookAgain();
      return;
    }
    const base = await input.readBase(path, doc, entry, draft);
    if (!input.isCurrent()) return;
    const merged = mergeFile(path, base === null ? null : stripBom(toLf(base)), stripBom(toLf(mine)), stripBom(toLf(there.text)), new Budget(400));
    const mineSha = gitBlobShaOfText(mine, algo);
    const clean = input.isRemoteRoom(path, mineSha) || (entry !== undefined && mineSha === entry.sha && isClean({ sha: entry.sha, ...(agreedOf(entry) !== undefined ? { agreed: agreedOf(entry)! } : {}), unchanged: unchangedHere(entry) }));
    let chosen: string | null;
    if (clean) chosen = there.text;
    else if (merged.kind === "clean") chosen = merged.text;
    else {
      const writer = draftWriter(draft);
      const other = writer !== null && writer.toLowerCase() !== ports.login().toLowerCase() ? { teammate: writer } : ("github" as const);
      chosen = await ports.chooseWhatToKeep(buildReviewRequest(path, merged.review, { other, signal: input.signal }));
    }
    if (chosen === null || !input.isCurrent()) return;
    const holdsDraft = stripBom(toLf(chosen)) === stripBom(toLf(there.text));
    const rebase = holdsDraft ? await input.baseFor({ path, doc, draft, entry, samePublished: looked.repo.get(path) === there.sha }) : null;
    if (!input.isCurrent()) return;
    const wrote = await input.writeText(path, mine, chosen);
    if (!wrote.ok) return;
    rebase?.();
    resolvedChoice = { text: wrote.text, base: holdsDraft ? wrote.text : base };
    input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), ...(rebase ? { agreed: gitBlobShaOfText(wrote.text, algo) } : {}) });
    input.clearConflict(path);
    input.onResolved?.(path);
    ports.lookAgain();
  } catch {
    ports.diagnose(draft ? "a choice between a note and its draft could not be applied" : "a choice between a note and the published version could not be applied");
    ports.notify(CHOOSE_UNREADABLE);
  } finally {
    pause?.resume(resolvedChoice);
  }
}

export async function runDraftTake(input: {
  path: string;
  doc: DocumentRef;
  looked: Looked;
  draft: Draft;
  knownMine?: string;
  ports: StayPorts;
  readDraft: (path: string, doc: DocumentRef, draft: Draft) => Promise<Extract<BranchFile, { kind: "file" }> | null>;
  writeText: (path: string, mine: string, target: string) => Promise<{ ok: true; text: string; changed: boolean } | { ok: false }>;
  baseFor: (taken: DraftTaken) => Promise<() => void>;
  agreeDraft: (path: string, entry: Pick<CacheEntry, "sent" | "base"> | undefined, agreement: Agreement) => void;
  settled: (path: string) => void;
  clearConflict: (path: string) => void;
  onResolved?: (path: string) => void;
  attachments: (path: string, doc: DocumentRef, draft: Draft, replace?: boolean, knownText?: string) => Promise<void>;
}): Promise<boolean> {
  const { path, doc, looked, draft, ports } = input;
  const entry = looked.files.get(path)!;
  const there = await input.readDraft(path, doc, draft);
  if (there === null) return false;
  const mine = input.knownMine ?? (await ports.vault.read(path));
  if (mine === null || gitBlobShaOfText(mine, hashAlgorithmOfOid(entry.sha)) !== entry.sha) return false;
  const rebase = await input.baseFor({ path, doc, draft, entry, samePublished: looked.repo.get(path) === there.sha });
  const wrote = await input.writeText(path, mine, there.text);
  if (!wrote.ok) return false;
  rebase();
  input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), agreed: gitBlobShaOfText(wrote.text, hashAlgorithmOfOid(there.sha)) });
  input.settled(path);
  input.clearConflict(path);
  input.onResolved?.(path);
  await input.attachments(path, doc, draft, true, wrote.text);
  return wrote.changed;
}

export async function runDraftCreate(input: {
  path: string;
  doc: DocumentRef;
  draft: Draft;
  ports: StayPorts;
  activity: Activity;
  state: StayState;
  caseIndex: CasePathIndex;
  awaiting: Map<string, { sent: string; to: string | null; agreed?: string }>;
  permit: NewFilePermit;
  created: () => void | Promise<void>;
  readDraft: (path: string, doc: DocumentRef, draft: Draft) => Promise<Extract<BranchFile, { kind: "file" }> | null>;
  holdCaseCollision: (path: string, key: string) => void;
  failCreate: (path: string, draft: Draft) => void;
  wait: (path: string) => void;
  settled: (path: string) => void;
  attachments: (path: string, doc: DocumentRef, draft: Draft, replace?: boolean, knownText?: string) => Promise<void>;
}): Promise<boolean> {
  const { path, doc, draft, ports, activity, state } = input;
  const there = await input.readDraft(path, doc, draft);
  if (there === null) return false;
  const algo = hashAlgorithmOfOid(there.sha);
  const made = await activity.during(
    [path],
    () => ports.vault.create(path, there.text, input.permit),
    (outcome) => (outcome === "created" ? { [path]: gitBlobShaOfText(there.text, algo) } : null),
  );
  if (made !== "created") {
    activity.notWritten(path);
    if (made === "exists" && !ports.vault.exists(path)) {
      input.holdCaseCollision(path, there.sha);
      return false;
    }
    if (made === "failed") input.failCreate(path, draft);
    else input.wait(path);
    return false;
  }
  input.caseIndex.add(path);
  state.data.committed.push(changeKey({ kind: "new", path }));
  input.awaiting.set(path, { sent: there.sha, to: draftKey(draft), agreed: gitBlobShaOfText(there.text, algo) });
  input.settled(path);
  await input.created();
  await input.attachments(path, doc, draft, true, there.text);
  return true;
}

export async function runDraftMergeOrClassify(input: {
  path: string;
  doc: DocumentRef;
  looked: Looked;
  draft: Draft;
  knownMine?: string;
  ports: StayPorts;
  holds: StayHolds;
  cleanMerges: Map<string, string>;
  baseWaits: Map<string, { strikes: number; until: number }>;
  isCurrent: () => boolean;
  told: (path: string, blob: string | null) => boolean;
  readDraft: (path: string, doc: DocumentRef, draft: Draft) => Promise<Extract<BranchFile, { kind: "file" }> | null>;
  resolveBase: (path: string, doc: DocumentRef, entry: Pick<CacheEntry, "sent" | "base"> | undefined, draft: Draft, countRead: boolean) => Promise<DraftMergeBase>;
  writeText: (path: string, mine: string, target: string) => Promise<{ ok: true; text: string; changed: boolean } | { ok: false }>;
  agreeDraft: (path: string, entry: Pick<CacheEntry, "sent" | "base"> | undefined, agreement: Agreement) => void;
  tellConflict: (path: string, blob: string | null) => void;
  clearConflict: (path: string) => void;
  wait: (path: string, ms?: number) => void;
  settled: (path: string) => void;
  markProgressed: () => void;
  markRescan: () => void;
  onResolved?: (path: string) => void;
  attachments: (path: string, doc: DocumentRef, draft: Draft) => Promise<void>;
}): Promise<boolean> {
  const { path, doc, looked, draft, ports, holds, cleanMerges, baseWaits } = input;
  const entry = looked.files.get(path)!;
  if (input.told(path, draft.blob)) return false;
  const there = await input.readDraft(path, doc, draft);
  if (there === null) return false;
  const mine = input.knownMine ?? (await ports.vault.read(path));
  if (!input.isCurrent() || mine === null || gitBlobShaOfText(mine, hashAlgorithmOfOid(entry.sha)) !== entry.sha) return false;
  const resolved = await input.resolveBase(path, doc, entry, draft, true);
  if (!input.isCurrent()) return false;
  if (resolved.kind === "transient") {
    if (ports.offline()) {
      input.wait(path);
      return false;
    }
    const now = ports.now();
    const until = stepBackoff(baseWaits, path, now, RETRY_WAITS_MS);
    if (until !== null) {
      input.wait(path, until - now);
      return false;
    }
    baseWaits.delete(path);
    cleanMerges.delete(path);
    input.tellConflict(path, there.sha);
    input.settled(path);
    return false;
  }
  if (resolved.kind === "unavailable") {
    cleanMerges.delete(path);
    input.tellConflict(path, there.sha);
    input.settled(path);
    return false;
  }
  let merged: FileMerge;
  let levelledMain: string | null = null;
  if (resolved.kind === "level") {
    const levelled = mergeFile(path, stripBom(toLf(resolved.entryBase)), stripBom(toLf(mine)), stripBom(toLf(resolved.main)), new Budget(400));
    if (levelled.kind === "conflict") {
      cleanMerges.delete(path);
      input.tellConflict(path, there.sha);
      input.settled(path);
      return false;
    }
    levelledMain = resolved.main;
    merged = mergeFile(path, stripBom(toLf(resolved.forkBase)), stripBom(toLf(levelled.text)), stripBom(toLf(there.text)), new Budget(400));
  } else {
    merged = mergeFile(path, stripBom(toLf(resolved.text)), stripBom(toLf(mine)), stripBom(toLf(there.text)), new Budget(400));
  }
  if (merged.kind === "conflict") {
    cleanMerges.delete(path);
    input.tellConflict(path, there.sha);
    input.settled(path);
    return false;
  }
  if (!holds.isEditHeld(path, entry.sha)) {
    const cleanKey = `${entry.sha}|${draft.blob ?? there.sha}`;
    if (cleanMerges.get(path) !== cleanKey) {
      cleanMerges.set(path, cleanKey);
      input.markProgressed();
    }
    input.clearConflict(path);
    input.settled(path);
    return false;
  }
  const wrote = await input.writeText(path, mine, merged.text);
  if (!wrote.ok) return false;
  const algo = hashAlgorithmOfOid(there.sha);
  if (levelledMain !== null) {
    ports.recordBase(path, doc, toLf(levelledMain), levelledMain);
    ports.rebase(path, gitBlobShaOfText(levelledMain, algo));
  }
  const nextSha = gitBlobShaOfText(wrote.text, algo);
  const holdsDraft = stripBom(toLf(wrote.text)) === stripBom(toLf(there.text));
  const clearGithub = holds.editHoldReason(path) === "github";
  input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), ...(holdsDraft ? { agreed: nextSha } : {}) });
  if (holdsDraft || clearGithub) holds.clearEditHold(path);
  else holds.advanceEditHold(path, entry.sha, nextSha);
  if (!wrote.changed) input.markRescan();
  input.settled(path);
  input.clearConflict(path);
  if (holdsDraft || clearGithub) input.onResolved?.(path);
  await input.attachments(path, doc, draft);
  return wrote.changed;
}

export async function runDraftEnd(input: {
  path: string;
  doc: DocumentRef;
  looked: Looked;
  kind: "settle" | "restore" | "end-own";
  discarded: boolean;
  choose: boolean;
  ports: StayPorts;
  state: StayState;
  holds: StayHolds;
  renames: DraftRenames;
  deletes: DraftDeletes;
  endedMemo: { get(path: string): { sent: string; ended: Ended; base?: string | null } | undefined; delete(path: string): void };
  signal: AbortSignal;
  isCurrent: () => boolean;
  mainOf: (path: string) => MainFile | null;
  spendRead: () => void;
  wait: (path: string) => void;
  waitEnd: (path: string) => void;
  tellConflict: (path: string, blob: string | null) => void;
  writeText: (path: string, mine: string, target: string, options: { confirmed?: boolean; notifyOnFail?: boolean }) => Promise<{ ok: true; text: string; changed: boolean } | { ok: false }>;
  clearOwnBlobs?: (path: string) => void;
  isLiveDeleted?: (path: string) => boolean;
  settled: (path: string) => void;
  clearConflict: (path: string) => void;
  onResolved?: (path: string) => void;
  markRescan: () => void;
}): Promise<boolean> {
  const { path, doc, looked, kind, discarded, choose, ports, state } = input;
  const entry = looked.files.get(path)!;
  const batched = input.mainOf(path);
  if (batched === null) input.spendRead();
  const main = batched ?? (await ports.gitFile(doc));
  if (!input.isCurrent()) return false;
  if (main.kind === "unreadable") {
    if (choose) ports.notify(CHOOSE_UNREADABLE);
    input.wait(path);
    return false;
  }
  if (main.kind === "absent") {
    if (input.renames.moving(looked, path, entry)) {
      input.waitEnd(path);
      return false;
    }
    await input.deletes.absentMain(path, doc, entry.sha, looked, kind, !discarded);
    if (input.endedMemo.get(path) === undefined) input.markRescan();
    return false;
  }
  const mine = await ports.vault.read(path);
  if (mine === null || (!choose && gitBlobShaOfText(mine, hashAlgorithmOfOid(entry.sha)) !== entry.sha)) {
    if (choose && mine === null) ports.notify(CHOOSE_UNREADABLE);
    return false;
  }
  let target = main.text;
  if (kind === "end-own") {
    const sentSha = input.endedMemo.get(path)?.sent ?? entry.sent!;
    const base = sentSha === main.sha ? main.text : (ports.baseText(path, sentSha) ?? (input.spendRead(), await ports.blobText(doc, sentSha)));
    const merged = mergeFile(path, base === null ? null : stripBom(toLf(base)), stripBom(toLf(mine)), stripBom(toLf(main.text)), new Budget(400));
    if (merged.kind === "conflict") {
      if (!choose) {
        input.tellConflict(path, `ended|${main.sha}`);
        return false;
      }
      const chosen = await ports.chooseWhatToKeep(buildReviewRequest(path, merged.review, { other: "github", signal: input.signal }));
      if (chosen === null || !input.isCurrent()) return false;
      target = chosen;
    } else target = merged.text;
  }
  const wrote = await input.writeText(path, mine, target, { confirmed: choose, notifyOnFail: choose });
  if (!wrote.ok) return false;
  ports.recordBase(path, doc, toLf(main.text), main.text);
  ports.rebase(path, main.sha);
  if (state.data.seen) state.data.seen[path] = main.sha;
  ports.agreed(path, null);
  input.clearOwnBlobs?.(path);
  input.endedMemo.delete(path);
  state.save();
  const alreadyDeleted = input.isLiveDeleted?.(path) === true;
  const nextSha = gitBlobShaOfText(wrote.text, hashAlgorithmOfOid(main.sha));
  if (nextSha === main.sha || stripBom(toLf(wrote.text)) === stripBom(toLf(main.text))) {
    if (input.holds.isEditHeld(path, entry.sha)) input.holds.clearEditHold(path);
  } else if (kind === "end-own" && discarded && !alreadyDeleted) {
    input.holds.holdEnded(path, nextSha);
  } else if (!choose && wrote.changed && input.holds.isEditHeld(path, entry.sha) && input.holds.editHoldReason(path) !== "github") {
    input.holds.advanceEditHold(path, entry.sha, nextSha);
  }
  input.settled(path);
  input.clearConflict(path);
  input.onResolved?.(path);
  if (kind === "restore" && wrote.changed && !alreadyDeleted) {
    ports.notify(DRAFT_SAID.discarded(lookedNoticeName(looked, path)));
  }
  if (choose && !wrote.changed) ports.notify(CHOOSE_MATCHED);
  if (!wrote.changed) input.markRescan();
  return wrote.changed;
}

export async function syncDraftAttachments(input: {
  path: string;
  doc: DocumentRef;
  draft: Draft;
  replace: boolean;
  knownText?: string;
  ports: StayPorts;
  attachmentsFor: Map<string, { blob: string; replaced: boolean }>;
  attachmentWaits: Map<string, { strikes: number; until: number }>;
  waitsMs: readonly number[];
  isCurrent: () => boolean;
  stepWait: (map: Map<string, { strikes: number; until: number }>, path: string, now: number, waits: readonly number[]) => number | null;
  onWakeUntil: (until: number, now: number) => void;
}): Promise<void> {
  const { path, doc, draft, replace, knownText, ports, attachmentsFor, attachmentWaits } = input;
  const done = attachmentsFor.get(path);
  if (!ports.bringAttachments || draft.blob === null || (done?.blob === draft.blob && (done.replaced || !replace))) return;
  const text = knownText ?? (await ports.vault.read(path));
  if (text === null || !input.isCurrent()) return;
  let completed = false;
  try {
    await ports.bringAttachments(doc, draft.branch, path, text, (words) => ((completed = true), ports.attachmentRow?.(path, words)), { replace });
  } catch {
    ports.diagnose("the attachments of a draft could not be brought in");
  }
  if (!input.isCurrent()) return;
  if (completed) {
    attachmentWaits.delete(path);
    attachmentsFor.set(path, { blob: draft.blob, replaced: replace || (done?.blob === draft.blob && done.replaced) });
    return;
  }
  const now = ports.now();
  const until = input.stepWait(attachmentWaits, path, now, input.waitsMs);
  if (until !== null) input.onWakeUntil(until, now);
}

export interface AwaitingRecord {
  sent: string;
  to: string | null;
  agreed?: string;
  preSha?: string;
}

export function applyAwaitingRecords(
  looked: Looked,
  awaiting: Map<string, AwaitingRecord>,
  ports: Pick<StayPorts, "agreed">,
): number {
  let kept = 0;
  for (const [path, record] of [...awaiting]) {
    const entry = looked.files.get(path);
    if (!entry) continue;
    if (record.agreed !== undefined && entry.sha !== record.agreed) {
      if (record.preSha !== undefined && entry.sha === record.preSha) continue;
      awaiting.delete(path);
      const partial = { sent: record.sent, to: record.to };
      ports.agreed(path, partial);
      Object.assign(entry, { sent: record.sent, ...(record.to === null ? {} : { sentTo: record.to }) });
      kept++;
      continue;
    }
    awaiting.delete(path);
    ports.agreed(path, record);
    Object.assign(entry, { sent: record.sent, ...(record.agreed !== undefined ? { agreed: record.agreed } : {}), ...(record.to === null ? {} : { sentTo: record.to }) });
    kept++;
  }
  return kept;
}

export interface SeenDraftEntry {
  prNumber: number | null;
  branch: string;
  group: boolean;
  blob: string | null;
  wasLive: boolean;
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
  phase: import("../status").NotePhase;
  inboundWillHandle: boolean;
  baseInput: Parameters<typeof draftCase>[0];
  ports: StayPorts;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  renames: DraftRenames;
  ends: ReadonlyMap<string, End | "unknown">;
  endsAsked: ReadonlySet<string>;
  endsRetryAfterMs: number | undefined;
  seenDrafts: Map<string, SeenDraftEntry>;
  heardEndPaths: Set<string>;
  branchRemovedChecked: Map<string, { tag: string; result: "present" | "removed" }>;
  endedMemo: { set(path: string, one: { sent: string; ended: Ended; base?: string | null }): void };
  isCurrent: () => boolean;
  ready: (spend: boolean) => boolean;
  spendRead: () => void;
  wait: () => void;
  waitEnd: (retryAfterMs?: number) => void;
  settled: () => void;
  markRescan?: () => void;
  ownEmptyDiff?: boolean;
  noteOwnBlob?: (path: string, sha: string) => void;
  keepClosed: (looked: Looked, path: string, doc: DocumentRef, unnamed: boolean, closedMeta?: { pr?: string; blob?: string }) => Promise<boolean>;
}): Promise<{ done: true; changed: boolean } | { done: false; ended: Ended; answer: Case }> {
  const { path, doc, looked, entry, seen, phase, ports } = input;
  if (entry && input.renames.moving(looked, path, entry)) {
    input.waitEnd();
    return { done: true, changed: false };
  }
  const together = input.ends.get(path);
  if (!input.ready(together === undefined && !input.endsAsked.has(path))) return { done: true, changed: false };
  if (together === undefined && !input.endsAsked.has(path)) input.spendRead();
  const knownPr = Number(/^(?:pr|group):(\d+)$/.exec(entry?.sentTo ?? "")?.[1] ?? "") || seen?.prNumber || null;
  const end = together ?? (input.endsAsked.has(path) ? "unknown" : await ports.reviewEnd(doc, entry?.sentTo?.startsWith("group:") === true || seen?.group === true, knownPr));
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
      input.seenDrafts.delete(path);
      input.heardEndPaths.delete(path);
      return { done: true, changed: false };
    }
  }
  if (end === "unknown" || end === "open") {
    input.waitEnd(end === "unknown" && input.endsAsked.has(path) ? input.endsRetryAfterMs : undefined);
    return { done: true, changed: false };
  }
  if (end === "closed" || end === "closedUnnamed" || ((phase === "live" || entry?.sent === undefined) && (end === "discarded" || end === "none"))) {
    const closedMeta = { ...(seen?.prNumber != null ? { pr: `${seen.group ? "group" : "pr"}:${seen.prNumber}` } : seen?.branch ? { pr: seen.branch } : {}), ...(seen?.blob ? { blob: seen.blob } : {}) };
    return { done: true, changed: await input.keepClosed(looked, path, doc, true, closedMeta) };
  }
  input.seenDrafts.delete(path);
  input.heardEndPaths.delete(path);
  const ended: Ended = end === "published" ? "published" : "discarded";
  const answer = draftCase({ ...input.baseInput, ended });
  if (answer.kind === "end-own" && entry?.sent !== undefined) {
    if (input.inboundWillHandle && ended === "published" && entry.sent === looked.repo.get(path)) input.noteOwnBlob?.(path, entry.sent);
    input.endedMemo.set(path, { sent: entry.sent, ended, base: entry.base });
    ports.agreed(path, null);
  }
  return { done: false, ended, answer };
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
    const msg = DRAFT_SAID.removedOnBranch(lookedNoticeName(input.looked, input.path));
    const action = { label: DRAFT_SAID.closedElsewhereButton, run: () => input.ports.openStatus?.() };
    if (input.notices) input.notices.show(input.ports, input.path, "removed-on-branch", msg, action, { lasting: true });
    else input.ports.notify(msg, action, { lasting: true });
  }
  input.settled();
}

const RENAME_SETTLE_MS = 3 * 60_000;

function renameMayExplain(input: { path: string; draft: Draft; ports: Pick<StayPorts, "isMoving" | "movedTo" | "now">; holds: StayHolds }): boolean {
  if (input.ports.isMoving?.(input.path) === true || input.ports.movedTo?.(input.path) === true) return true;
  return input.draft.renamedFrom !== undefined && input.ports.now() - (input.holds.quietSince(input.path) ?? input.ports.now()) < RENAME_SETTLE_MS;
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
  if (renameMayExplain(input)) {
    input.checked.delete(input.path);
    input.notices?.hide(input.path, "removed-on-branch");
    input.holds.holdRemovedQuietly(input.looked, input.path, input.ports.now());
    input.wait();
    return true;
  }
  notifyRemovedOnBranch(input);
  return true;
}

export function pruneDraftPassMaps(input: {
  looked: Looked;
  drafts: NonNullable<Looked["drafts"]>;
  now: number;
  retiredTtlMs: number;
  retiredInboundSources: Map<string, import("./draft-renames").RetiredInboundSource>;
  isFreshAtRetired: (retired: import("./draft-renames").RetiredInboundSource, draft: Draft | undefined) => boolean;
  pausedRenameConflicts: Map<string, { to: string; draft: Draft }>;
  clearPausedRenameConflict: (from: string) => void;
  reopenedTold: Map<string, string>;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  ports: StayPorts;
  noticed: Set<string>;
  endedMemoHas: (path: string) => boolean;
  clearConflict: (path: string) => void;
}): void {
  const { looked, drafts, now } = input;
  for (const [src, retired] of [...input.retiredInboundSources]) {
    if (looked.files.has(src) || looked.repo.has(src) || now - retired.at >= input.retiredTtlMs || input.isFreshAtRetired(retired, drafts.byPath.get(src))) {
      input.retiredInboundSources.delete(src);
    }
  }
  for (const [from, pending] of [...input.pausedRenameConflicts]) {
    if (!looked.files.has(from) || !drafts.byPath.has(pending.to)) input.clearPausedRenameConflict(from);
  }
  if (drafts.level) {
    for (const path of [...input.reopenedTold.keys()]) {
      if (!drafts.byPath.has(path)) {
        input.reopenedTold.delete(path);
        input.holds.clearReopenedDeleted(path);
        input.notices?.hide(path, "reopened-deleted");
        input.ports.choice?.(path, null);
      }
    }
  }
  for (const path of [...input.noticed]) {
    if (!looked.files.has(path) || (drafts.level && !drafts.byPath.has(path) && !input.endedMemoHas(path))) input.clearConflict(path);
  }
}

export function pruneStaleDraftKeys(input: {
  paths: ReadonlySet<string>;
  heldFrom: ReadonlySet<string>;
  maps: Array<Map<string, unknown>>;
  deferredUnsaved: Set<string>;
  unsaved: Map<string, unknown>;
  clearUnsaved: (path: string) => void;
}): void {
  for (const map of input.maps) {
    for (const path of [...map.keys()]) if (!input.paths.has(path)) map.delete(path);
  }
  for (const path of [...input.deferredUnsaved]) if (!input.paths.has(path) && !input.heldFrom.has(path)) input.clearUnsaved(path);
  for (const path of [...input.unsaved.keys()]) if (!input.paths.has(path) && !input.heldFrom.has(path)) input.unsaved.delete(path);
}

export async function draftLeftAlone(input: {
  looked: Looked;
  path: string;
  ports: StayPorts;
  activity: Activity;
  policyTable: Record<import("../status").NotePhase, { blocksInbound: boolean; blocksInboundAllowLive: boolean }>;
  recentMs: number;
  wakeAt: (ms: number) => void;
  options?: { allowLive?: boolean; transientOnly?: boolean; quietWake?: boolean };
}): Promise<import("./draft-state").LeftAlone | null> {
  const { looked, path, ports, activity, options } = input;
  if (options?.transientOnly !== true) {
    const doc = ports.documentFor(path);
    if (doc && ports.disconnected(doc)) return "disconnected";
    const policy = input.policyTable[ports.phaseOf(path)];
    if (options?.allowLive === true ? policy.blocksInboundAllowLive : policy.blocksInbound) return "live";
  }
  if (activity.isSuspect(path) || activity.isGit(path)) return "tool";
  const entry = looked.files.get(path);
  if (entry) {
    const age = ports.now() - entry.mtime;
    if (age < input.recentMs) {
      if (!options?.quietWake) input.wakeAt(input.recentMs - age);
      return "recent";
    }
  }
  return entry && (await ports.vault.hasUnsavedText(path)) ? "unsaved" : null;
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
