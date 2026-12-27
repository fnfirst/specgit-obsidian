import type { MainFile } from "../auth/git-copy";
import { toLf } from "../disk/line-endings";
import { docKey, type DocumentRef, noteName } from "../mapping";
import { MAIN_MOVED, type ReviewApi, reviewIsOpen, type ReviewStatus, type StepResult } from "../review/review-api";
import { GONE_FROM_VAULT } from "../review/words";
import { COULDNT_FINISH, parsePlanLimitUpgrade, type PrInfo } from "../shared/review-flow";
import type { SendOptions } from "./auto-commit";
import { gitBlobShaOfText } from "./blob-sha";
import { type Behind, type BranchHead, sameAsVault, saveRoomGuard, sendThroughBranch } from "./branch-send";
import type { FlowDeps } from "./flow-deps";
import { BOUND, failure, isDenied, type Sent, transientFailure, UNREADABLE } from "./flow-helpers";
import type { ChangeRow, ChangesModel } from "./model";
import { reviewKey } from "./review-key";
import { answerBranchOf, type SentMemory } from "./sent-memory";

export interface HeldSentMeta {
  sent: string | null;
  sentTo: ReturnType<ChangesModel["sentTo"]>;
  agreed: string | undefined;
  matchDisk?: true;
  baseText?: string;
}

export type HeldSentEntry = Omit<HeldSentMeta, "sent"> & { sent: string };

interface SendRenameHost {
  readonly deps: FlowDeps;
  readonly model: ChangesModel;
  memoryFor(bound?: () => boolean): SentMemory;
  alreadyThere(
    path: string,
    doc: DocumentRef,
    existing: NonNullable<Awaited<ReturnType<ReviewApi["status"]>>>,
    text: string,
    memory?: SentMemory,
  ): Promise<Sent>;
  saveToReview(
    row: ChangeRow,
    step: {
      text: string;
      body: string;
      there: BranchHead | undefined;
      main: MainFile;
      merged: boolean;
      levelledWith: string | null;
      options: SendOptions;
    },
  ): Promise<Sent | Behind>;
  closeSupersededFor(path: string, deps: FlowDeps): Promise<void>;
  noteMovedAway(from: string, to: string): void;
  queueChainedRename(from: string, to: string, held: HeldSentEntry): void;
  refusal(result: Extract<StepResult, { ok: false }>, doc: DocumentRef, fallback: string): string;
}

export async function resolveMovedBaseText(
  deps: Pick<FlowDeps, "model" | "baseText" | "documentFor" | "gitFile">,
  from: string,
  held: HeldSentMeta,
): Promise<string | null> {
  if (held.baseText !== undefined) return held.baseText;
  if (held.sent !== null) return null;
  const base = deps.model.removedEntry(from)?.base ?? deps.model.repoShaOf(from);
  if (base === null) return null;
  const algo = deps.model.hashAlgorithm?.() ?? "sha1";
  const local = deps.baseText(from);
  if (local !== null && gitBlobShaOfText(local, algo) === base) return local;
  const fromDoc = deps.documentFor(from);
  if (!fromDoc) return null;
  const old = await deps.gitFile(fromDoc);
  return old.kind === "file" && old.sha === base ? old.text : null;
}

export function settleMovedRename(
  ctx: {
    deps: Pick<FlowDeps, "model" | "documentFor" | "now">;
    memory: SentMemory;
    heldSent: Map<string, HeldSentEntry>;
    carrySent(): void;
  },
  from: string,
  to: string,
  held: HeldSentMeta | null,
  movedReview: ReviewStatus | null,
  baseText: string | null,
): void {
  const { deps, memory, heldSent } = ctx;
  const doomed = deps.model.doomedDraftFor(from)?.doomed ?? null;
  deps.model.clearLocalRename(to, from);
  deps.model.noteInboundDraftRename(from, to);
  deps.model.retireDraftSource(from, doomed);
  memory.move(from, to);
  if (held !== null) {
    const movedKey = reviewKey(movedReview?.pr) ?? deps.model.reviewOf(to);
    const resolvedText = held.baseText ?? baseText;
    const base =
      held.sent ??
      deps.model.removedEntry(from)?.base ??
      deps.model.repoShaOf(from) ??
      (resolvedText !== null ? gitBlobShaOfText(resolvedText, deps.model.hashAlgorithm?.() ?? "sha1") : null);
    const sentTo = movedKey ?? held.sentTo ?? null;
    const matchDisk = held.sent !== null ? held.matchDisk === true : true;
    if (base !== null) {
      heldSent.set(to, {
        sent: base,
        sentTo,
        agreed: matchDisk ? undefined : held.agreed,
        ...(matchDisk ? { matchDisk: true as const } : {}),
      });
    }
    const toDoc = deps.documentFor(to);
    if (resolvedText !== null && toDoc !== null && sentTo !== null && (matchDisk || memory.get(to) === null)) {
      memory.restore(to, {
        text: toLf(resolvedText),
        to: sentTo,
        doc: docKey(toDoc),
        at: (deps.now ?? Date.now)(),
        unwritten: true,
      });
    } else if (sentTo !== null) {
      const movedMem = memory.get(to);
      if (movedMem !== null && movedMem.to !== sentTo) memory.restore(to, { ...movedMem, to: sentTo });
    }
  }
  ctx.carrySent();
}

export async function sendRenameFile(
  host: SendRenameHost,
  row: ChangeRow,
  fromPath: string,
  options: SendOptions = {},
  preloadedOld?: Extract<MainFile, { kind: "file" }>,
): Promise<Sent> {
  const { change, doc } = row;
  const { deps, memory } = options.renameAuto ?? options.auto ?? { deps: host.deps, memory: host.memoryFor(options.bound) };
  const quiet = options.quiet === true;
  const bound = options.bound;
  if (quiet) {
    const text = await deps.readText(change.path);
    const existing = text === null ? null : await deps.review.status(doc);
    if (existing !== null && text !== null && reviewIsOpen(existing)) return host.alreadyThere(change.path, doc, existing, text, memory);
  }
  const from = deps.documentFor(fromPath);
  if (!from) return { ok: false, message: COULDNT_FINISH };
  const [old, target] = await Promise.all([
    preloadedOld !== undefined ? Promise.resolve(preloadedOld) : deps.gitFile(from),
    deps.gitFile(doc),
  ]);
  if (old.kind === "unreadable" || target.kind === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(noteName(fromPath)) };
  if (old.kind === "absent") return { ok: false, decide: true, message: `${noteName(fromPath)} is no longer on GitHub, so it was not renamed.` };
  const localRename = host.model.localRenameOf(change.path);
  const fromLocal = localRename !== null && localRename.from === fromPath ? localRename : null;
  const removed = host.model.removedEntry(fromPath);
  const expectedMain = fromLocal !== null ? (fromLocal.base ?? fromLocal.preSha ?? change.sha) : (removed?.base ?? removed?.sha ?? change.sha);
  if (expectedMain !== null && old.sha !== expectedMain) {
    return { ok: false, decide: true, message: `${noteName(fromPath)} changed on GitHub, so it wasn't renamed. Nothing was lost.` };
  }
  if (target.kind === "file") return { ok: false, decide: true, message: `${noteName(change.path)} already exists on GitHub, so ${noteName(fromPath)} wasn't renamed to it.` };
  if (bound?.()) return BOUND;
  const renamed = await deps.review.rename(from, doc.path, old.sha);
  if (!renamed.ok) {
    if (renamed.status === 409 && renamed.code === "room_unsaved") return { ok: false, unreadable: true, message: failure(renamed, COULDNT_FINISH) };
    if (renamed.status === 409 && renamed.body?.reason === "target_exists") return { ok: false, decide: true, message: failure(renamed, COULDNT_FINISH) };
    const transient = transientFailure(renamed, COULDNT_FINISH);
    if (transient !== null) return transient;
    if (isDenied(renamed)) return { ok: false, message: host.refusal(renamed, doc, COULDNT_FINISH), decide: true };
    const planLimit = parsePlanLimitUpgrade(renamed.body);
    if (planLimit) return { ok: false, message: failure(renamed, COULDNT_FINISH), decide: true, planLimit };
    return renamed.code === MAIN_MOVED ? { ok: false, message: failure(renamed, COULDNT_FINISH), moved: true } : { ok: false, message: failure(renamed, COULDNT_FINISH) };
  }
  const chainedTo = host.model.noteLocalRenameLanded(fromPath, change.path);
  host.noteMovedAway(fromPath, change.path);
  const renamedBranch = answerBranchOf(renamed.body);
  if (chainedTo !== null) {
    const toKey = reviewKey(renamed.body.pr as { number?: unknown; group?: unknown } | null | undefined);
    host.queueChainedRename(change.path, chainedTo, {
      sent: old.sha,
      sentTo: toKey,
      agreed: undefined,
      matchDisk: true,
      baseText: old.text,
    });
    return { ok: false, unreadable: true, message: GONE_FROM_VAULT };
  }
  const diskText = await deps.readText(change.path);
  if (diskText === null || sameAsVault(change.path, old.text, diskText)) {
    await memory.accepted(change.path, old.text, old.text, null, renamed.body, undefined, saveRoomGuard(options.roomWatch, {}));
    await host.closeSupersededFor(change.path, deps);
    return { ok: true, expectMain: null, renamedFrom: fromPath };
  }
  const commit = typeof renamed.body.commitSha === "string" && renamed.body.commitSha !== "" ? renamed.body.commitSha : undefined;
  const toKey = reviewKey(renamed.body.pr as { number?: unknown; group?: unknown } | null | undefined) ?? host.model.reviewOf(change.path);
  await memory.remember(change.path, old.text, toKey, diskText, commit, false);
  memory.learnFromAnswer(change.path, renamed.body);
  if (bound?.()) return BOUND;
  const branch = renamedBranch ?? (await deps.review.status(doc))?.reviewBranch ?? null;
  if (branch === null) return { ok: false, unreadable: true, message: UNREADABLE(noteName(change.path)) };
  const found = await deps.branchFile(doc, branch);
  if (found.kind === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(noteName(change.path)) };
  if (found.kind === "file" && sameAsVault(change.path, found.text, diskText)) {
    await memory.accepted(change.path, diskText, found.text, null, renamed.body, undefined, saveRoomGuard(options.roomWatch, { there: found }));
    await host.closeSupersededFor(change.path, deps);
    return { ok: true, expectMain: null, renamedFrom: fromPath };
  }
  if (bound?.()) return BOUND;
  const movedPr = (host.model.row(change.path)?.review?.pr ?? (renamed.body.pr as PrInfo | null | undefined)) ?? null;
  const movedReview: ReviewStatus = { reviewBranch: branch, pr: movedPr };
  const movedRow: ChangeRow = { ...row, review: movedReview };
  const saveOpts: SendOptions = {
    ...options,
    ...(options.renameAuto ? { auto: options.renameAuto } : {}),
    toReview: true,
    branch,
  };
  const saved = await sendThroughBranch(
    { deps, memory },
    movedRow,
    diskText,
    found.kind === "file" ? found : undefined,
    (body, there, levelledWith, roomWatch) =>
      host.saveToReview(movedRow, { text: diskText, body, there, main: { kind: "absent" }, merged: false, levelledWith, options: { ...saveOpts, roomWatch } }),
    {
      branch,
      held: old.text,
      ...(options.roomWatch ? { roomWatch: options.roomWatch } : {}),
      ...(options.stopOnBehind ? { stopOnBehind: true } : {}),
      level: "level",
    },
  );
  return saved.ok ? { ...saved, renamedFrom: fromPath } : saved;
}
