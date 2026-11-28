import type { BranchFile, MainFile } from "../auth/git-copy";
import { gitBlobShaOfText } from "../changes/blob-sha";
import { agreedOf, type CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { unchangedHere } from "../changes/unchanged-here";
import { Budget } from "../disk/diff";
import { stripBom, toLf, withBomAndEol } from "../disk/line-endings";
import { buildReviewRequest, mergeFile } from "../disk/structured-merge";
import type { CasePathIndex, DocumentRef } from "../mapping";
import { noteName } from "../mapping";
import type { Activity } from "./activity";
import { rewriteCanvasFileRefsOnRename } from "./canvas-rename";
import type { DraftDeletes } from "./draft-deletes";
import type { DraftRenames } from "./draft-renames";
import { type Draft, draftKey, draftWriter, type Ended, isClean } from "./draft-state";
import type { StayHolds } from "./holds";
import { NOTE_PHASE_POLICY } from "./inbound";
import type { StayNoticeDedupe } from "./notice-dedupe";
import { changeKey } from "./outbound";
import { isFreshLocalUntitled } from "./outbound-pass";
import type { StayState } from "./state";
import type { StayPorts } from "./types";
import { CHOICE_WORDS, DRAFT_SAID } from "./words";

const CHOOSE_MATCHED = "This note already matches GitHub. Nothing to resolve.";
const CHOOSE_BLOCKED = "Save or disconnect this note first, then try Choose what to keep again.";
const CHOOSE_UNREADABLE = "specgit couldn't read GitHub's version just now. Try again in a moment.";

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
}): Promise<"removed" | "present" | "wait"> {
  const tag = `${input.draft.branch}\0${input.draft.prNumber ?? ""}`;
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
  ports: StayPorts;
  state: StayState;
  activity: Activity;
  holds: StayHolds;
  notices?: StayNoticeDedupe;
  signal: AbortSignal;
  isCurrent: () => boolean;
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
  const made = await ports.vault.create(path, chosen);
  if (made !== "created") {
    activity.notWritten(path);
    ports.notify(DRAFT_SAID.notApplied(noteName(path)));
    return;
  }
  delete state.data.deletedLocally?.[path];
  holds.clearReopenedDeleted(path);
  notices?.hide(path, "reopened-deleted");
  ports.choice?.(path, null);
  state.data.committed.push(changeKey({ kind: "new", path }));
  const holdsDraft = stripBom(toLf(chosen)) === stripBom(toLf(there.text));
  await input.onRestored(path, there.sha, chosen, holdsDraft ? gitBlobShaOfText(chosen) : undefined);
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
      ports.notify(DRAFT_SAID.notApplied(noteName(from)));
      return;
    }
  }
  const moved = await ports.vault.rename(from, to);
  if (moved !== "renamed") {
    activity.notWritten(from, to);
    ports.notify(DRAFT_SAID.notApplied(noteName(from)));
    return;
  }
  holds.clearPausedRename(from);
  notices?.hide(from, "paused-rename-conflict");
  ports.choice?.(from, null);
  state.data.committed.push(changeKey({ kind: "new", path: to }), changeKey({ kind: "renamed", path: to, from }));
  await rewriteCanvasFileRefsOnRename(ports.vault, activity, state, ports.now(), from, to);
  const holdsDraft = stripBom(toLf(nextText)) === stripBom(toLf(there.text));
  input.onRenamed(from, to, there.sha, holdsDraft ? gitBlobShaOfText(nextText) : undefined, draft);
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
  run: () => void;
  notice: string;
  plain?: string;
}): void {
  const { ports, notices, path, kind, words, label, run, notice } = input;
  const plain = input.plain ?? notice;
  const show = (msg: string, action: { label: string; run: () => void }): void => {
    if (notices) notices.show(ports, path, kind, msg, action, { lasting: true });
    else ports.notify(msg, action, { lasting: true });
  };
  if (!ports.aware()) {
    show(plain, { label, run });
    return;
  }
  ports.choice?.(path, { words, label, run });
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
  agreeDraft: (path: string, entry: Pick<CacheEntry, "sent" | "base"> | undefined, agreement: { sent: string; to: string | null; agreed?: string }) => void;
  clearConflict: (path: string) => void;
  onResolved?: (path: string) => void;
}): Promise<void> {
  const { path, doc, draft, looked, ports } = input;
  try {
    if (!input.isCurrent() || input.signal.aborted) return;
    const phase = ports.phaseOf(path);
    if (!NOTE_PHASE_POLICY[phase].allowsStayOutbound) {
      const mainMoved = looked.repo.has(path) && looked.files.get(path)?.base !== looked.repo.get(path);
      if (draft && phase === "live" && mainMoved && !(await ports.vault.hasUnsavedText(path))) ports.settleReview(path);
      else ports.notify(CHOOSE_BLOCKED);
      return;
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
    if (stripBom(toLf(mine)) === stripBom(toLf(there.text))) {
      input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), agreed: gitBlobShaOfText(mine) });
      input.clearConflict(path);
      input.onResolved?.(path);
      ports.notify(CHOOSE_MATCHED);
      ports.lookAgain();
      return;
    }
    const base = await input.readBase(path, doc, entry, draft);
    if (!input.isCurrent()) return;
    const merged = mergeFile(path, base === null ? null : stripBom(toLf(base)), stripBom(toLf(mine)), stripBom(toLf(there.text)), new Budget(400));
    const mineSha = gitBlobShaOfText(mine);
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
    const wrote = await input.writeText(path, mine, chosen);
    if (!wrote.ok) return;
    const holdsDraft = stripBom(toLf(wrote.text)) === stripBom(toLf(there.text));
    input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), ...(holdsDraft ? { agreed: gitBlobShaOfText(wrote.text) } : {}) });
    input.clearConflict(path);
    input.onResolved?.(path);
    ports.lookAgain();
  } catch {
    ports.diagnose(draft ? "a choice between a note and its draft could not be applied" : "a choice between a note and the published version could not be applied");
    ports.notify(CHOOSE_UNREADABLE);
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
  agreeDraft: (path: string, entry: Pick<CacheEntry, "sent" | "base"> | undefined, agreement: { sent: string; to: string | null; agreed?: string }) => void;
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
  if (mine === null || gitBlobShaOfText(mine) !== entry.sha) return false;
  const wrote = await input.writeText(path, mine, there.text);
  if (!wrote.ok) return false;
  input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), agreed: gitBlobShaOfText(wrote.text) });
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
  readDraft: (path: string, doc: DocumentRef, draft: Draft) => Promise<Extract<BranchFile, { kind: "file" }> | null>;
  holdCaseCollision: (path: string, key: string) => void;
  wait: (path: string) => void;
  settled: (path: string) => void;
  attachments: (path: string, doc: DocumentRef, draft: Draft, replace?: boolean, knownText?: string) => Promise<void>;
}): Promise<boolean> {
  const { path, doc, draft, ports, activity, state } = input;
  const there = await input.readDraft(path, doc, draft);
  if (there === null) return false;
  activity.ownWrite(path);
  const made = await ports.vault.create(path, there.text);
  if (made !== "created") {
    activity.notWritten(path);
    if (made === "exists" && !ports.vault.exists(path)) {
      input.holdCaseCollision(path, there.sha);
      return false;
    }
    input.wait(path);
    return false;
  }
  input.caseIndex.add(path);
  state.data.committed.push(changeKey({ kind: "new", path }));
  input.awaiting.set(path, { sent: there.sha, to: draftKey(draft), agreed: gitBlobShaOfText(there.text) });
  input.settled(path);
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
  isCurrent: () => boolean;
  told: (path: string, blob: string | null) => boolean;
  readDraft: (path: string, doc: DocumentRef, draft: Draft) => Promise<Extract<BranchFile, { kind: "file" }> | null>;
  readBase: (path: string, doc: DocumentRef, entry: Pick<CacheEntry, "sent" | "base"> | undefined, draft: Draft, countRead: boolean) => Promise<string | null>;
  writeText: (path: string, mine: string, target: string) => Promise<{ ok: true; text: string; changed: boolean } | { ok: false }>;
  agreeDraft: (path: string, entry: Pick<CacheEntry, "sent" | "base"> | undefined, agreement: { sent: string; to: string | null; agreed?: string }) => void;
  tellConflict: (path: string, blob: string | null) => void;
  clearConflict: (path: string) => void;
  wait: (path: string) => void;
  settled: (path: string) => void;
  markProgressed: () => void;
  markRescan: () => void;
  onResolved?: (path: string) => void;
  attachments: (path: string, doc: DocumentRef, draft: Draft) => Promise<void>;
}): Promise<boolean> {
  const { path, doc, looked, draft, ports, holds, cleanMerges } = input;
  const entry = looked.files.get(path)!;
  if (input.told(path, draft.blob)) return false;
  const there = await input.readDraft(path, doc, draft);
  if (there === null) return false;
  const mine = input.knownMine ?? (await ports.vault.read(path));
  if (!input.isCurrent() || mine === null || gitBlobShaOfText(mine) !== entry.sha) return false;
  const base = await input.readBase(path, doc, entry, draft, true);
  if (!input.isCurrent()) return false;
  if (base === null) {
    input.wait(path);
    return false;
  }
  const merged = mergeFile(path, stripBom(toLf(base)), stripBom(toLf(mine)), stripBom(toLf(there.text)), new Budget(400));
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
  const nextSha = gitBlobShaOfText(wrote.text);
  const holdsDraft = stripBom(toLf(wrote.text)) === stripBom(toLf(there.text));
  input.agreeDraft(path, entry, { sent: there.sha, to: draftKey(draft), ...(holdsDraft ? { agreed: nextSha } : {}) });
  if (holdsDraft) holds.clearEditHold(path);
  else holds.advanceEditHold(path, entry.sha, nextSha);
  if (!wrote.changed) input.markRescan();
  input.settled(path);
  input.clearConflict(path);
  if (holdsDraft) input.onResolved?.(path);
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
    await input.deletes.absentMain(path, doc, entry.sha, looked, kind);
    return false;
  }
  const mine = await ports.vault.read(path);
  if (mine === null || (!choose && gitBlobShaOfText(mine) !== entry.sha)) {
    if (choose && mine === null) ports.notify(CHOOSE_UNREADABLE);
    return false;
  }
  let target = main.text;
  if (kind === "end-own") {
    const sentSha = input.endedMemo.get(path)?.sent ?? entry.sent!;
    const base = sentSha === main.sha ? main.text : (input.spendRead(), await ports.blobText(doc, sentSha));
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
  if (kind === "end-own" && discarded) input.holds.holdEnded(path, gitBlobShaOfText(wrote.text));
  input.settled(path);
  input.clearConflict(path);
  input.onResolved?.(path);
  if (kind === "restore" && wrote.changed) ports.notify(DRAFT_SAID.discarded(noteName(path)));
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
}): Promise<boolean> {
  const removedState = await checkBranchFileRemoved(input);
  if (!input.isCurrent()) return true;
  if (removedState !== "removed") return false;
  if (input.holds.holdRemovedOnBranch(input.looked, input.path)) {
    const msg = DRAFT_SAID.removedOnBranch(noteName(input.path));
    const action = { label: DRAFT_SAID.closedElsewhereButton, run: () => input.ports.openStatus?.() };
    if (input.notices) input.notices.show(input.ports, input.path, "removed-on-branch", msg, action, { lasting: true });
    else input.ports.notify(msg, action, { lasting: true });
  }
  input.settled();
  return true;
}
