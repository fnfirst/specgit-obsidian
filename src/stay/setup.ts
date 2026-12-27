import { noteBarOnScreen } from "../changes/note-bar-setup";
import { isHydrationUnknown } from "./hydration-unknown";
import { type Plugin, TFile } from "obsidian";
import { ObsidianBaseWriters } from "../base-live/obsidian-writers";
import { gitBlobSha, gitBlobShaOfText, type HashAlgorithm, hashAlgorithmOfOid } from "../changes/blob-sha";
import { limitOf } from "../changes/flow-helpers";
import type { LocalState } from "../disk/bases";
import { withEol } from "../disk/line-endings";
import { guardedBinaryCreate, guardedVault, watchCanvasEditing } from "../disk/guarded-vault";
import { keepViewShown } from "../disk/shown-view";
import { deletesForGood } from "../disk/obsidian-config";
import { guardedBinaryCreateStream, hashVaultBinary, replaceAttachmentStream } from "../disk/vault-binary";
import type { ReviewKey } from "../changes/review-key";
import { showChanges } from "../review/modals";
import { type DocumentRef, fileFor, isBasePath, isHiddenPath, normalizeFolder, placeKeyOf, underMappingFolder } from "../mapping";
import { bringInDraft, bringInNewer, type BroughtDraft } from "../changes/bring-in";
import { copiedWords, copyIn, FILES_PER_BATCH, type CopyInFile, type CopyInOptions, type CopyInPorts, type CopyInResult } from "../changes/copy-in";
import { defaultTemplateBoilerplate } from "../changes/default-template";
import { deferDuringUntitled, untitledCreateRemainingMs } from "../changes/local-new";
import { registerPluginOwnWrites } from "../changes/setup";

import { fetchDraftBlobBatchResult, fetchDraftTextBatches, NOTE_PHASE_POLICY } from "./draft-batch";
import { discardedInSpecgit, readReviewEnds, resolveReviewEnd, resolveReviewEndDetail } from "./ends";
import { StayHolds } from "./holds";
import { fileAttachmentLinks } from "../changes/attachment-links";
import { attachmentPlacement, type BringPorts, AttachmentLooks, draftElseMain } from "../changes/bring-attachments";
import { isAttachmentPath } from "../shared/review-flow";
import { replaceAttachment } from "./replace-attachment";
import { isLeftOutKind, leftOutKinds } from "../changes/left-out";
import { copyingWords } from "../pick/words";
import { CopyTally, type CopyProgress } from "../changes/copy-tally";
import { showNotice, showNoticeWithAction, showNoticeWithActions, showProgress } from "../notices";
import { holdRenameFor, renameHeldNote, setUpNameHoldNotices } from "../changes/name-hold-notices";
import { reviewIsOpen } from "../review/review-api";
import { ENDING_WRITES_PER_HOUR, GROUP_BUSY_WORDS, STATUS_DOING, type OperationHandle, type OperationSpec } from "../shared/review-flow";
import { withNestedModal, wrapChoiceAction } from "../status/op-wiring";
import type { ChangeRow, Looked } from "../changes/model";
import { recordMainBase } from "../changes/main-base";
import { isUnchangedCopy } from "../changes/unchanged-here";
import { locateGit } from "./git-desktop";
import { LiveGate, tiedTo } from "./tie";
import { noteBranch } from "../auth/note-branch";
import { GitWatch } from "./git-watch";
import { StayConnected } from "./engine";
import { createStaySwitchGate } from "./switch-gate";
import { follows } from "./draft-state";
import { WriteBudget } from "./limits";
import { StayState } from "./state";
import { pauseLiveInApp } from "./settle-choice";
import type { AutoCommitOutcome, StayPorts } from "./types";
import { OFFER } from "./words";
import { appHidden, watchWindows } from "../windows";
import { RoomPool } from "../room/pool";
import { StayBaseGuard } from "./base-guard";
import { readDraftBase, TrackedActivity, type StayDeps, type StayHandle } from "./tracked-activity";

export { TrackedActivity, type StayDeps, type StayHandle };

export const PLACE_SETTLES_MS = 1_000;

export function setUpStay(plugin: Plugin, deps: StayDeps): StayHandle {
  const { app } = plugin;
  const localState: LocalState = { load: (name) => app.loadLocalStorage(name) as unknown, save: (name, value) => app.saveLocalStorage(name, value) };
  const activity = new TrackedActivity(), live = new LiveGate((paths) => engine?.freed(paths), activity);
  plugin.register(registerPluginOwnWrites(plugin, (path, from) => activity.isOwnWrite(path) && (from === undefined || !activity.undoesOwnMove(from, path))));
  const quietWaitMs = (): number => untitledCreateRemainingMs(plugin);
  const deferredCheckpoint = deferDuringUntitled(plugin, () => deps.model.checkpoint());
  const rawGuarded = guardedVault(app);
  const baseWriters = deps.baseWriters ?? new ObsidianBaseWriters(plugin);
  const baseGuard = new StayBaseGuard({
    writers: baseWriters,
    isBound: (path) => live.isBound(path),
    read: (path) => rawGuarded.read(path),
    write: async (path, expected, next) => {
      const file = app.vault.getFileByPath(path);
      if (!(file instanceof TFile)) return false;
      const algo = deps.model.hashAlgorithm?.() ?? "sha1";
      let wrote = false;
      try {
        await activity.during(
          [path],
          () =>
            app.vault.process(file, (current) => {
              wrote = false;
              if (current !== expected || live.isBound(path)) return current;
              wrote = true;
              return next;
            }),
          () => (wrote ? { [path]: gitBlobShaOfText(next, algo) } : null),
        );
      } catch {
        return false;
      }
      return wrote;
    },
    onFree: (path) => engine?.panesChanged(path),
    readAgreement: (path) => {
      const entry = deps.model.cacheEntry(path);
      return entry ? { base: entry.base, sent: entry.sent, sentTo: entry.sentTo, agreed: entry.agreed, commit: entry.sentCommit } : null;
    },
    onConflict: (path, priorText, _current, prior) => {
      const entry = deps.model.cacheEntry(path);
      if (!entry) return;
      if (entry.sent !== prior.sent) {
        deps.flows.forgetSent(path);
        if (prior.sent === undefined) deps.model.learnSent(path, null);
        else {
          deps.model.learnSent(path, prior.sent, (prior.sentTo as ReviewKey | undefined) ?? null, {
            ...(prior.agreed === undefined ? {} : { agreed: prior.agreed }),
            ...(prior.commit === undefined ? {} : { commit: prior.commit }),
          });
        }
        return;
      }
      if (entry.sent === undefined && prior.base !== null && entry.base !== prior.base) {
        const doc = mapped(path);
        if (doc) recordMainBase(deps.bases, path, doc, priorText);
        deps.model.rebased(path, prior.base);
        engine?.reopenMainSeen(path, prior.base);
      }
    },
  });
  const baseVault = baseGuard.vaultOptions();
  const guarded = guardedVault(app, { ...baseVault, afterBaseWrite: (path, before, after) => (keepViewShown(app, path, before, after), baseVault.afterBaseWrite?.(path, before, after)) });
  const vault = { ...guarded, rename: (from: string, to: string) => (activity.moving(from, to), guarded.rename(from, to)) };
  const place = (): string => placeKeyOf(deps.settings());
  const identity = (): string => `${place()}\n${deps.login()}`;
  const mapped = (path: string): DocumentRef | null => fileFor(deps.settings(), path);
  let lookTimer: number | undefined;
  let unloaded = false;
  const runLookAgain = (): void => {
    lookTimer = undefined;
    if (unloaded) return;
    const quietLeft = quietWaitMs();
    if (quietLeft > 0) {
      lookTimer = window.setTimeout(runLookAgain, quietLeft + 50);
      return;
    }
    void deps.model.refresh();
  };
  const lookAgain = (): void => {
    window.clearTimeout(lookTimer);
    lookTimer = window.setTimeout(runLookAgain, 400);
  };
  plugin.register(() => {
    unloaded = true;
    window.clearTimeout(lookTimer);
    baseGuard.dispose();
  });

  const planFor = async (files: readonly CopyInFile[]): Promise<{ files: CopyInFile[]; options: CopyInOptions }> => {
    const states = deps.model.vault();
    if (files.length > 0 && files.every((file) => file.doc.repo === deps.settings().repo) && states !== null) {
      return { files: files.map((file) => ({ ...file, sha: file.sha ?? states.files.get(file.path)?.repoSha ?? null })), options: deps.model.copyOptions() };
    }
    const first = files[0];
    const listed = first ? await deps.listing?.(first.doc.repo).catch(() => null) : null;
    if (!first || !listed) return { files: [...files], options: {} };
    const prefix = first.path.slice(0, first.path.length - first.doc.path.length);
    const vaultPaths = new Set(app.vault.getFiles().map((file) => file.path.toLowerCase()));
    const others = [...listed.files.keys()].filter((path) => isLeftOutKind(path) && !vaultPaths.has(`${prefix}${path}`.toLowerCase())).map((path) => `${prefix}${path}`);
    return {
      files: files.map((file) => ({ ...file, sha: file.sha ?? listed.files.get(file.doc.path) ?? null })),
      options: { commit: listed.commit, others, attachments: new Map(others.filter((path) => isAttachmentPath(path)).map((path) => [path, path.slice(prefix.length)])) },
    };
  };

  interface CopyJob {
    key: string;
    paths: ReadonlySet<string>;
    active: boolean;
    wanted: Array<() => boolean>;
    result: Promise<CopyInResult>;
  }
  let job: CopyJob | null = null;
  const draftsComingIn = new Set<Promise<BroughtDraft>>();
  const tally = new CopyTally();
  let toastSet: ((text: string) => void) | null = null;
  const sampleCopy = (): CopyProgress | null => {
    const pending = engine ? engine.hydratingDraftPaths() : new Set<string>();
    if (!isHydrationUnknown(pending)) {
      const waiting = engine?.deferredHydratingDraftPaths(pending) ?? new Set<string>();
      tally.drafts(new Set([...pending].filter((path) => !waiting.has(path))), new Set([...(engine?.skippedHydratingDraftPaths() ?? []), ...waiting]));
    }
    return tally.progress();
  };
  const registerOp = (spec: OperationSpec): OperationHandle | undefined => deps.model.operations?.registerExternal(spec);
  const nothing = (): CopyInResult => ({ created: 0, attachments: 0, existed: 0, gone: 0, left: 0, unreadable: [], skipped: [], leftOut: leftOutKinds([]), stopped: null });
  const copyNotesIn = async (files: readonly CopyInFile[], isCurrent: () => boolean = () => true, skipped: readonly string[] = []): Promise<CopyInResult> => {
    if (files.length === 0 && skipped.length === 0) return nothing();
    const repo = files[0]?.doc.repo ?? "";
    const prefix = files[0] ? files[0].path.slice(0, files[0].path.length - files[0].doc.path.length) : "";
    const key = `${repo}\0${prefix}\0${identity()}`;
    const top = normalizeFolder(deps.settings().folder);
    const paths = new Set(files.map((file) => file.path.toLowerCase()));
    let waited = false;
    while (job !== null || draftsComingIn.size > 0) {
      const running = job;
      if (running === null) {
        waited = true;
        await Promise.allSettled(draftsComingIn);
        continue;
      }
      if (running.active && running.key === key && running.wanted.some((wanted) => wanted()) && [...paths].every((path) => running.paths.has(path))) {
        running.wanted.push(isCurrent);
        return running.result;
      }
      waited = true;
      await running.result.catch(() => undefined);
    }
    if (!isCurrent()) return { ...nothing(), left: files.length, stopped: "unloaded" };
    const inVault = waited ? new Set(app.vault.getFiles().map((file) => file.path.toLowerCase())) : null;
    const lacking = inVault ? files.filter((file) => !inVault.has(file.path.toLowerCase())) : files;
    if (lacking.length === 0 && skipped.length === 0) return { ...nothing(), existed: files.length };
    const mine: CopyJob = { key, paths, active: true, wanted: [isCurrent], result: Promise.resolve(nothing()) };
    mine.result = (async (): Promise<CopyInResult> => {
      const one = lacking.length === 1 ? lacking[0]!.path : null;
      const op = registerOp({ ...(one === null ? { kind: "copy-in" as const, scope: "repo" as const, entities: [] } : { kind: "bring-in" as const, scope: "note" as const, entities: [one] }), label: STATUS_DOING.copying, source: "stay", phase: "executing" });
      let copiedNow = 0;
      tally.main(0, lacking.length);
      const first = sampleCopy() ?? { done: 0, total: lacking.length };
      deps.model.copying(first);
      const shown = showProgress(copyingWords(first.done, first.total));
      toastSet = (text) => shown.set(text);
      try {
        const plan = await planFor(lacking);
        const copying: CopyInPorts = {
          gitFile: (doc, at) => deps.gitFile(doc, at ?? undefined),
          ...(deps.gitBlobs ? { gitBlobs: deps.gitBlobs } : {}),
          ...(deps.gitAttachment ? { gitAttachment: (from, at, path) => deps.gitAttachment!(from, at ?? noteBranch(from), path) } : {}),
          create: (path, text) => (engine ? engine.createNew(path, text) : vault.create(path, text)),
          createBinary: guardedBinaryCreate(app),
          createBinaryStream: guardedBinaryCreateStream(app, () => deps.model.hashAlgorithm?.() ?? "sha1"),
          folderAt: (path) => "children" in (app.vault.getAbstractFileByPath(path) ?? {}),
          agreed: (repoPath, sha) => deps.attachmentMemory?.().agree(repoPath, sha),
          recordBase: (file, _text, sha) => deps.model.copiedFrom(file.path, sha),
          checkpoint: () => (quietWaitMs() > 0 && !unloaded ? deferredCheckpoint() : deps.model.checkpoint()),
          vaultPaths: () => app.vault.getFiles().map((file) => file.path),
          notWritten: (path) => activity.notWritten(path),
          during: (paths, run, left) => activity.during(paths, run, left),
          blockedFor: () => WriteBudget.open(localState, deps.login()).waitFor(0),
          blockedBy: () => WriteBudget.open(localState, deps.login()).blockedBy(),
          quietWaitMs,
          pause: (ms) => new Promise((resume) => window.setTimeout(resume, ms)),
          clock: () => performance.now(),
          current: () => mine.wanted.some((wanted) => wanted()),
          progress: (done, total) => {
            tally.main(done, total);
            const now = sampleCopy() ?? { done, total };
            shown.set(copyingWords(now.done, now.total));
            deps.model.copying(now);
          },
        };
        const result = await copyIn(copying, plan.files, skipped, { ...plan.options, top, hashAlgorithm: deps.model.hashAlgorithm?.() ?? "sha1" });
        showNotice(copiedWords(result));
        copiedNow = result.created;
        return result;
      } finally {
        mine.active = false;
        tally.mainEnded();
        toastSet = null;
        shown.hide();
        try {
          await deps.model.refresh();
          if (copiedNow > 0) await deps.model.checkNow();
        } catch {
          void 0;
        } finally {
          job = null;
          deps.model.copying(null);
          op?.finish();
        }
      }
    })();
    job = mine;
    return mine.result;
  };

  const blobTexts = async (asked: ReadonlyArray<{ doc: DocumentRef; sha: string }>): Promise<Map<string, string>> => {
    const found = new Map<string, string>();
    const commit = deps.model.copyOptions().commit;
    if (!deps.gitBlobs || commit === null || commit === undefined) return found;
    for (let at = 0; at < asked.length; at += FILES_PER_BATCH) {
      const run = asked.slice(at, at + FILES_PER_BATCH);
      const answer = await deps.gitBlobs(run[0]!.doc.repo, commit, run.map(({ doc, sha }) => ({ sha, path: doc.path })));
      if (answer.kind !== "answered") break;
      for (const { sha } of run) {
        const read = answer.files.get(sha);
        if (read?.kind === "text") found.set(sha, read.text);
      }
    }
    return found;
  };

  const draftTexts = async (asked: ReadonlyArray<{ doc: DocumentRef; sha: string }>): Promise<Map<string, string>> => {
    if (!deps.gitBlobsByOid) return new Map();
    return fetchDraftTextBatches(asked, (repo, files) => deps.gitBlobsByOid!(repo, files), FILES_PER_BATCH);
  };
  const draftBatch = (asked: ReadonlyArray<{ doc: DocumentRef; sha: string }>) =>
    fetchDraftBlobBatchResult(asked, (repo, files) => deps.gitBlobsByOid!(repo, files), FILES_PER_BATCH);

  const confirmGone = async (docs: ReadonlyArray<DocumentRef>): Promise<Map<string, boolean> | null> => {
    if (!deps.gitExist) return null;
    const found = new Map<string, boolean>();
    for (let at = 0; at < docs.length; at += FILES_PER_BATCH) {
      const run = docs.slice(at, at + FILES_PER_BATCH);
      const answer = await deps.gitExist(run[0]!.repo, run.map((one) => one.path));
      if (answer.kind === "missing") return null;
      if (answer.kind === "outage") break;
      for (const [path, exists] of answer.files) found.set(path, exists);
    }
    return found;
  };

  const attachmentLooks = new AttachmentLooks();
  const bringAttachments = async (doc: DocumentRef, branch: string, notePath: string, text: string, said: (words: string | null) => void, options: { replace?: boolean } = {}): Promise<void> => {
    if (!deps.gitAttachment || !deps.gitFindAttachment) return;
    const memory = deps.attachmentMemory?.();
    const folder = normalizeFolder(deps.settings().folder);
    const configDir = (app.vault as { configDir?: string }).configDir;
    const published = noteBranch(doc.repo);
    const ports: BringPorts = {
      publishedBranch: published,
      ...(configDir !== undefined ? { configDir } : {}),
      now: () => Date.now(),
      resolve: (link, from) => {
        const file = app.metadataCache.getFirstLinkpathDest(link, from);
        return file ? { path: file.path, mtime: file.stat.mtime, size: file.stat.size } : null;
      },
      repoPathOf: (vaultPath) => underMappingFolder(deps.settings(), vaultPath),
      vaultPathOf: (repoPath) => attachmentPlacement(folder, repoPath, configDir),
      findAttachment: (link) => deps.gitFindAttachment!(doc.repo, branch, doc.path, link),
      told: (path, words) => deps.model.attachmentTold(path, words, "bring"),
      draftAttachment:
        branch === published
          ? (repoPath, ifNoneMatch) => deps.gitAttachment!(doc.repo, published, repoPath, ifNoneMatch ? { ifNoneMatch } : undefined)
          : draftElseMain(
              (repoPath, ifNoneMatch) => deps.gitAttachment!(doc.repo, branch, repoPath, ifNoneMatch ? { ifNoneMatch } : undefined),
              (repoPath, ifNoneMatch) => deps.gitAttachment!(doc.repo, published, repoPath, ifNoneMatch ? { ifNoneMatch } : undefined),
            ),
      vaultSha: (file) => {
        const target = app.vault.getFileByPath(file.path);
        return memory && target ? memory.hash(file.path, file, () => hashVaultBinary(app, file.path, file.size, undefined, deps.model.hashAlgorithm?.() ?? "sha1")) : Promise.resolve("");
      },
      shaOf: (bytes) => gitBlobSha(bytes, deps.model.hashAlgorithm?.() ?? "sha1"),
      notWritten: (path) => activity.notWritten(path),
      during: (paths, run, left) => activity.during(paths, run, left),
      replace: (path, bytes, expectedSha) => replaceAttachment(app.vault, path, bytes, expectedSha),
      replaceStream: replaceAttachmentStream(app, () => deps.model.hashAlgorithm?.() ?? "sha1"),
      create: async (path, bytes) => {
        const made = await guardedBinaryCreate(app)(path, bytes);
        return made;
      },
      createStream: guardedBinaryCreateStream(app, () => deps.model.hashAlgorithm?.() ?? "sha1"),
      branchActive: (candidate) => {
        const drafts = lastLooked?.drafts;
        if (!drafts || !drafts.level) return true;
        for (const draft of drafts.byPath.values()) if (draft.branch === candidate) return true;
        return false;
      },
      publishedSha: (vaultPath) => (typeof deps.model.attachmentSha === "function" ? deps.model.attachmentSha(vaultPath) : undefined),
    };
    await attachmentLooks.bring(ports, memory, branch, notePath, text, said, options);
  };
  const bringFor = async (path: string, text: string): Promise<void> => {
    const doc = mapped(path);
    if (!doc || !deps.gitAttachment || !deps.gitFindAttachment) return;
    if (fileAttachmentLinks(path, text).every((link) => app.metadataCache.getFirstLinkpathDest(link, path) !== null)) return;
    try {
      const status = await deps.review.status(doc);
      await bringAttachments(doc, status?.reviewBranch ?? noteBranch(doc.repo), path, text, (words) => engine?.attachmentRow(path, words));
    } catch {
      void 0;
    }
  };

  const git = new GitWatch(() => locateGit(app), activity);

  const activeChoiceHandles = new Map<string, OperationHandle>();
  const ports: StayPorts = {
    copyIn: copyNotesIn,
    now: () => Date.now(),
    enabled: () => deps.settings().stayConnected, bound: live.isBound, live, liveBases: () => deps.status.basesLive,
    signedIn: deps.signedIn,
    hashAlgorithm: (): HashAlgorithm => deps.model.hashAlgorithm?.() ?? "sha1",
    activePath: () => app.workspace?.getActiveFile?.()?.path ?? null,
    documentFor: mapped,
    phaseOf: (path) => deps.status.phaseOf(path),
    statusOf: (path) => deps.status.get?.(path),
    ...(deps.isRemoteDeleted ? { isRemoteDeleted: deps.isRemoteDeleted } : {}),
    ...(deps.markOpenDeleted ? { markOpenDeleted: deps.markOpenDeleted } : {}),
    disconnected: (doc) => deps.connections.isDisconnected(doc),
    ...(typeof deps.model.wasDeletedLocally === "function" ? { wasDeletedLocally: (path: string) => deps.model.wasDeletedLocally(path) } : {}),
    ...(typeof deps.model.hasDoomedDraft === "function" ? { isDoomedDraft: (path: string) => deps.model.hasDoomedDraft(path) } : {}),
    ...(typeof deps.model.nameHold === "function" ? { nameHeld: (path: string) => deps.model.nameHold(path) !== null } : {}),
    ...(typeof deps.flows.isMovingRename === "function" ? { isMoving: (path: string) => deps.flows.isMovingRename(path), renameOutcome: (from: string) => deps.flows.renameOutcome?.(from) ?? null } : {}),
    ...(typeof deps.flows.isRenameCollided === "function" ? { isRenameCollided: (path: string) => deps.flows.isRenameCollided(path) } : {}),
    ...(typeof deps.flows.isMovedTo === "function" ? { movedTo: (path: string) => deps.flows.isMovedTo(path) } : {}),
    copied: (from, to) => deps.model.noteFollowedCopy(from, to), followedFrom: (path) => deps.model.followedFrom(path),
    ...(typeof deps.flows.isMovedAway === "function" ? { movedAway: (path: string) => deps.flows.isMovedAway(path) } : {}),
    ...(typeof deps.model.wasKeptOpen === "function" ? { keptOpenAfterDelete: (path: string, prNumber: number | null) => deps.model.wasKeptOpen(path, prNumber) } : {}),
    deletesForGood: () => deletesForGood(app),
    yieldChunk: () => new Promise<void>((resolve) => window.setTimeout(resolve, 16)),
    gitFile: deps.gitFile,
    wasDeleted: deps.wasDeleted,
    ...(deps.renamedTo ? { renamedTo: deps.renamedTo } : {}),
    git: { checkSince: (saved) => git.checkSince(saved), poll: () => git.poll() },
    ...(deps.gitBlobs ? { blobTexts: blobTexts } : {}),
    ...(deps.gitBlobsByOid ? { draftTexts, draftBatch } : {}),
    ...(deps.gitExist ? { confirmGone } : {}),
    ...(deps.gitAttachment && deps.gitFindAttachment ? { bringAttachments, bringFor } : {}),
    attachmentRow: (path, words) => engine?.attachmentRow(path, words),
    reviewOf: async (doc) => {
      const read = await deps.review.status(doc);
      if (read === null) return "unknown";
      return reviewIsOpen(read) ? "open" : "none";
    },
    vault,
    blobText: deps.gitBlob,
    baseText: (path, sha) => {
      const read = deps.bases.read(path);
      if (sha === null || read.status !== "found") return null;
      const algo = hashAlgorithmOfOid(sha);
      return gitBlobShaOfText(withEol(read.base.text, read.base.eol), algo) === sha || gitBlobShaOfText(read.base.text, algo) === sha ? read.base.text : null;
    },
    recordBase: (path, doc, _text, raw) => recordMainBase(deps.bases, path, doc, raw),
    rebase: (path, sha) => deps.model.rebased(path, sha), landed: (path) => deps.model.landed(path),
    chooseWhatToKeep: (request) => withNestedModal(deps.model.operations, { kind: "choose", scope: "note", entities: request.path ? [request.path] : [] }, () => deps.chooseWhatToKeep(request), null),
    commit: async (row: ChangeRow, isCurrent, hooks): Promise<AutoCommitOutcome> => {
      const op = registerOp({ kind: "save", scope: "note", entities: [row.change.path], label: STATUS_DOING.saving, source: "stay", phase: "executing" });
      try {
        const done = await deps.flows.autoCommit(row, isCurrent, hooks);
        const movedFrom = row.change.from ?? done.renamedFrom;
        if (done.result === "committed" && movedFrom && deps.model.followedFrom(row.change.path) !== movedFrom) engine?.noteLocalRename(movedFrom, row.change.path, true);
        if (done.result === "committed" && done.inVault !== false && (row.change.kind === "new" || row.change.kind === "renamed")) deps.connections.defaultsChanged();
        return done;
      } finally {
        op?.finish();
      }
    },
    localSentBase: (path, doc, draft) => deps.flows.localSentBase?.(path, doc, draft) ?? Promise.resolve(null),
    retryAttachments: (row, isCurrent, hooks) => deps.flows.autoAttachments(row, isCurrent, hooks),
    hidden: appHidden,
    offline: () => deps.model.offline(),
    login: deps.login,
    policy: () => deps.settings().stayDrafts,
    draftFile: deps.branchFile,
    ...(deps.review.mergePreview
      ? {
          draftBase: (doc, branch) => readDraftBase((...args) => deps.review.mergePreview!(...args), doc, branch),
        }
      : {}),
    reviewEnd: (doc, group = false, knownPr?: number | null) =>
      resolveReviewEnd({
        doc,
        status: (one) => deps.review.status(one),
        ...(deps.review.details ? { details: (repo, numbers) => deps.review.details!(repo, numbers) } : {}),
        login: deps.login(),
        group,
        ...(knownPr !== undefined ? { knownPr } : {}),
      }),
    reviewEndDetail: (doc, group = false, knownPr?: number | null) =>
      resolveReviewEndDetail({
        doc,
        status: (one) => deps.review.status(one),
        ...(deps.review.details ? { details: (repo, numbers) => deps.review.details!(repo, numbers) } : {}),
        login: deps.login(),
        group,
        ...(knownPr !== undefined ? { knownPr } : {}),
      }),
    discardedInSpecgit: (doc, number) => discardedInSpecgit(doc, number, deps.review), reviewEnds: (files) => readReviewEnds(files, deps.review.details ? (repo, numbers) => deps.review.details!(repo, numbers) : undefined, deps.login, FILES_PER_BATCH),
    agreed: (path, agreement) => {
      deps.flows.forgetSent(path);
      if (agreement === null) deps.model.learnSent(path, null);
      else deps.model.learnSent(path, agreement.sent, agreement.to as ReviewKey | null, { ...(agreement.agreed === undefined ? {} : { agreed: agreement.agreed }), ...(agreement.commit === undefined ? {} : { commit: agreement.commit }) });
    },
    agreedAs: (path, agreed) => deps.model.learnAgreed(path, agreed),
    notify: (message, action, options) => (action ? showNoticeWithAction(message, action.label, action.run, options?.lasting === true, { ...(options?.onDismiss ? { onDismiss: options.onDismiss } : {}), pinned: options?.pinned === true, coalesce: true }) : showNotice(message, options?.lasting === true, undefined, options?.onDismiss, options?.durationMs, true)),
    holdsChanged: () => {
      deps.model.redraw?.();
      deps.connections.defaultsChanged();
    },
    aware: () => deps.model.state().aware !== null,
    awareLine: (about) => void deps.model.checkNow(about),
    heldDeletes: (offer) => deps.model.holdDeletes(offer),
    choice: (path, choice) =>
      deps.model.offerChoice(
        path,
        choice
          ? wrapChoiceAction(deps.model.operations, path, choice, (handle) => {
              if (handle) activeChoiceHandles.set(path, handle);
              else activeChoiceHandles.delete(path);
            })
          : null,
      ),
    ...(deps.onDraftResolved ? { onDraftResolved: deps.onDraftResolved } : {}),
    resolved: (path, landing) => deps.model.resolved(path, landing),
    lookAgain,
    wakePromptly: (delayMs) => {
      deps.wakePromptly?.(delayMs);
      lookAgain();
    },
    seeChanges: (shown) => showChanges(app, shown, { kind: "from-github" }),
    openStatus: () => void deps.openStatus?.(),
    bannerShows: (path) => noteBarOnScreen(app.workspace, path),
    pauseLiveForChoice: (path, doc) => pauseLiveInApp(app, deps.connections, () => deps.settings().stayConnected, path, doc),
    settleReview: (path) => {
      const row = deps.model.row(path) ?? deps.model.unchangedRow(path);
      const handle = activeChoiceHandles.get(path);
      return row ? deps.flows.settleFromMain(row, { source: handle ? "user" : "stay", ...(handle ? { handle } : {}) }) : Promise.resolve(false);
    },
    personBusy: () => (deps.model.operations ? deps.model.operations.hasAny((op) => op.source === "user") : deps.model.state().busy),
    forgetDelete: (path) => deps.model.settledDelete(path),
    groupsOn: () => deps.model.state().groupsOn,
    groupsLocked: () => deps.model.state().groupsLocked,
    inGroup: (path) => deps.model.groupOf(path) !== undefined,
    createGroup: async (rows) => {
      const made = await deps.flows.createGroup(rows);
      return {
        outcome: made.ok ? "made" : made.limited === true ? "limited" : "failed",
        writes: made.writes ?? 0,
        ...(made.ok ? {} : limitOf(made)),
      };
    },
    ...defaultTemplateBoilerplate(app),
    diagnose: (what) => console.debug(`specgit: stay connected: ${what}`),
    later: (fn, ms) => {
      const id = window.setTimeout(fn, ms);
      return () => window.clearTimeout(id);
    },
  };

  let engine: StayConnected | null = null;
  let engineIdentity = "";
  let lastLooked: Looked | null = null;
  const oneShots = new Set<StayConnected>();
  let draftOnce: { engine: StayConnected; pending: number } | null = null;
  const flushAll = (): void => {
    engine?.flush();
    for (const one of oneShots) one.flush();
  };
  const stopOneShots = (): void => {
    draftOnce = null;
    for (const one of oneShots) one.stop();
    oneShots.clear();
  };
  deps.flows.bindStayOn?.(() => deps.settings().stayConnected && deps.signedIn());
  deps.flows.bindDoomedClosed?.((path) => engine?.forgetSeen(path));
  const stop = deps.model.onLooked((looked) => {
    lastLooked = looked;
    baseGuard.watchPaths(looked ? [...looked.files.keys()].filter(isBasePath) : []);
    if (engine && engineIdentity !== identity()) settingsChanged();
    engine?.lookedAt(looked);
  });
  plugin.register(stop);
  const stopEarly = deps.model.beforeTold?.((looked) => engine?.publishMoving(looked));
  if (stopEarly) plugin.register(stopEarly);
  plugin.register(() => {
    engine?.stop();
    stopOneShots();
  });
  let notLocal = new Set<string>();
  let joiningPaths = new Set<string>();
  let seenLiveDeleted = new Set<string>();
  plugin.register(
    deps.status.subscribe(() => {
      const nowJoining = new Set(deps.status.paths().filter((path) => deps.status.phaseOf(path) === "joining"));
      const becameLive = [...joiningPaths].filter((path) => deps.status.phaseOf(path) === "live");
      joiningPaths = nowJoining;
      for (const path of becameLive) baseGuard.bound(path);
      engine?.livened(becameLive);
      const now = new Set(
        deps.status.paths().filter((path) => {
          const phase = deps.status.phaseOf(path);
          return phase === "joining" || phase === "live";
        }),
      );
      const freed = [...notLocal].filter((path) => !now.has(path));
      notLocal = now;
      const nowDeleted = new Set(
        deps.status.paths().filter((path) => {
          const entry = deps.status.get?.(path);
          return entry?.phase === "locked" && entry.why === "deleted";
        }),
      );
      const closedDeleted = [...seenLiveDeleted].filter((path) => !nowDeleted.has(path));
      for (const path of nowDeleted) if (!seenLiveDeleted.has(path)) engine?.liveDeletedOnSpecgit(path);
      seenLiveDeleted = nowDeleted;
      const allFreed = [...new Set([...freed, ...closedDeleted])];
      engine?.freed(allFreed);
    }),
  );

  const fresh = (always = false): StayConnected => {
    const allowed: StayPorts = always ? { ...ports, enabled: () => true } : ports;
    const at = identity();
    if (!always) engineIdentity = at;
    const current = deps.settings();
    const settings = { repo: current.repo, folder: current.folder, server: current.server, ...(current.repoFolders ? { repoFolders: current.repoFolders } : {}) };
    const tied = tiedTo(allowed, at, identity, (path) => fileFor(settings, path), activity);
    const state = new StayState(place(), localState, undefined, undefined, quietWaitMs);
    const serverTakes = (): number => (deps.model.state().groups.some((row) => row.group?.overview.ending !== undefined && row.group.overview.ending.stopped === undefined) ? ENDING_WRITES_PER_HOUR : 0);
    return new StayConnected(tied, state, activity, WriteBudget.open(localState, deps.login(), Date.now, serverTakes), { quietWaitMs });
  };

  const touched = (path: string, deferRead = false): void => {
    if (deps.switchFenced?.() === true) return;
    activity.touched(path, deferRead);
  };
  const isTrackedPath = (path: string): boolean => !isHiddenPath(path) && mapped(path) !== null;
  const isTrackedFile = (file: { path: string; children?: unknown }): boolean => !("children" in file) && isTrackedPath(file.path);
  if (typeof deps.model.nameProblem === "function") {
    setUpNameHoldNotices(plugin, app, {
      nameHold: (path) => deps.model.nameProblem(path),
      active: () => deps.signedIn() && deps.settings().stayConnected && deps.settings().repo !== "" && deps.model.state().phase !== "offline",
      show: (message, actions) => showNoticeWithActions(message, actions, true, { key: "specgit-name-hold" }),
      rename: (path) => void renameHeldNote(app, deps.model, path),
      labelFor: (path) => holdRenameFor(app, deps.model, path)?.label ?? "",
      openStatus: () => deps.openStatus?.(),
      later: (run, ms) => {
        const timer = window.setTimeout(run, ms);
        return () => window.clearTimeout(timer);
      },
      tracked: isTrackedPath,
      subscribe: (listener) => deps.model.subscribe(listener),
    });
  }
  app.workspace.onLayoutReady(() => {
    plugin.registerEvent(
      app.vault.on("create", (file) => {
        if (!isTrackedFile(file)) return;
        if (isBasePath(file.path)) baseGuard.watch(file.path);
        engine?.pathMade(file.path);
        touched(file.path, true);
      }),
    );
    plugin.registerEvent(
      app.vault.on("modify", (file) => {
        if (!isTrackedFile(file)) return;
        if (/\.canvas$/i.test(file.path) && vault.restoreCompactCanvas) {
          void activity
            .during([file.path], () => vault.restoreCompactCanvas!(file.path))
            .then((restored) => {
              if (unloaded || restored) return;
              const ownSha = activity.isOwnWrite(file.path) && !activity.isWriting(file.path) ? activity.lastWrittenSha(file.path) : undefined;
              if (ownSha !== undefined) {
                void vault.read(file.path).then((text) => {
                  if (unloaded || text === null || gitBlobShaOfText(text, hashAlgorithmOfOid(ownSha)) === ownSha) return;
                  activity.clearOwnWrite(file.path);
                  touched(file.path);
                  engine?.panesChanged(file.path);
                  lookAgain();
                });
                return;
              }
              touched(file.path);
              engine?.panesChanged(file.path);
            });
          return;
        }
        const ownSha = activity.isOwnWrite(file.path) && !activity.isWriting(file.path) ? activity.lastWrittenSha(file.path) : undefined;
        if (isBasePath(file.path)) {
          if (activity.isWriting(file.path)) {
            baseGuard.noteModifyWhileWriting(file.path);
          } else {
            const baseCheck = baseGuard.sightModify(file.path, ownSha);
            if (baseCheck !== null) {
              void baseCheck.then((outcome) => {
                if (unloaded || outcome === "own-echo") return;
                if (outcome === "restored-unchanged") {
                  engine?.panesChanged(file.path);
                  lookAgain();
                  return;
                }
                if (outcome === "restored-merged" || outcome === "conflict" || ownSha !== undefined) activity.clearOwnWrite(file.path);
                touched(file.path);
                engine?.panesChanged(file.path);
                if (outcome === "restored-merged" || outcome === "conflict" || ownSha !== undefined) lookAgain();
              });
              return;
            }
          }
        }
        if (ownSha !== undefined) {
          void vault.read(file.path).then((text) => {
            if (unloaded || text === null || gitBlobShaOfText(text, hashAlgorithmOfOid(ownSha)) === ownSha) return;
            activity.clearOwnWrite(file.path);
            touched(file.path);
            engine?.panesChanged(file.path);
            lookAgain();
          });
          return;
        }
        touched(file.path);
        engine?.panesChanged(file.path);
      }),
    );
    plugin.registerEvent(
      app.vault.on("delete", (file) => {
        if ("children" in file) return;
        baseGuard.deleted(file.path);
        const delDoc = mapped(file.path);
        if (delDoc) RoomPool.dropFor(delDoc);
        engine?.pathLeft(file.path);
        if (!isHiddenPath(file.path) && !activity.isOwnWrite(file.path)) {
          deps.flows.noteLocalDelete?.(file.path);
          engine?.noteLocalDelete(file.path);
        }
        if (isTrackedFile(file)) touched(file.path, true);
      }),
    );
    plugin.registerEvent(
      app.vault.on("rename", (file, from) => {
        if ("children" in file) return;
        baseGuard.renamed(from, file.path);
        const fromDoc = mapped(from);
        if (fromDoc) RoomPool.dropFor(fromDoc);
        engine?.pathLeft(from);
        engine?.pathMade(file.path);
        if (isTrackedPath(file.path)) activity.renamed(from, file.path);
        else if (isTrackedPath(from)) {
          deps.flows.clearRenameCollision?.(from);
          engine?.noteLocalRename(from, file.path);
          touched(from, true);
        }
      }),
    );
    plugin.registerEvent(app.workspace.on("active-leaf-change", () => engine?.panesChanged()));
    plugin.registerEvent(app.workspace.on("layout-change", () => engine?.panesChanged()));
  });
  if (typeof app.workspace?.on === "function" && typeof plugin.registerEvent === "function") {
    plugin.registerEvent(
      app.workspace.on("file-open", (file) => {
        if (!file?.path || !deps.settings().stayConnected || !deps.signedIn()) return;
        const doc = mapped(file.path);
        if (!doc || typeof deps.model.draftInfo !== "function") return;
        const vaultPath = deps.vaultPath(doc.path);
        const info = deps.model.draftInfo(vaultPath);
        if (info.draft !== null && !info.holdsDraft && info.draft.blob !== info.sent) {
          const policy = engine?.policyFor(vaultPath, info.draft) ?? deps.settings().stayDrafts;
          if (follows(info.draft, deps.login(), { sent: info.sent, sentTo: info.sentTo }, policy)) {
            engine?.heardDraft(vaultPath, 0);
          }
        }
      }),
    );
  }

  let wasHidden = false;
  const hasCanvasLeaf = (): boolean => app.workspace.getLeavesOfType("canvas").length > 0;
  watchWindows(plugin, (win, on) => {
    on(win.document, "visibilitychange", () => {
      if (appHidden()) {
        wasHidden = true;
        flushAll();
      } else if (wasHidden) {
        wasHidden = false;
        engine?.returned();
      }
    });
    on(win, "beforeunload", () => flushAll());
    on(win, "pagehide", () => flushAll());
    watchCanvasEditing(win, on, () => engine?.panesChanged(), hasCanvasLeaf);
    on(win, "keyup", (event) => {
      const key = event as KeyboardEvent;
      if (hasCanvasLeaf() && (key.ctrlKey || key.metaKey) && key.key.toLowerCase() === "z") engine?.panesChanged();
    });
  });

  plugin.registerInterval(window.setInterval(() => void engine?.pollGit(), 1_000));

  const { sync, settingsChanged, switchChanged } = createStaySwitchGate({
    settleMs: PLACE_SETTLES_MS,
    settings: () => deps.settings(),
    ...(deps.switchFenced ? { switchFenced: deps.switchFenced } : {}),
    identity,
    currentIdentity: () => engineIdentity,
    getEngine: () => engine,
    setEngine: (next) => {
      engine = next;
    },
    createEngine: () => fresh(),
    stopOneShots,
    defaultsChanged: () => deps.connections.defaultsChanged(),
    registerCleanup: (cleanup) => plugin.register(cleanup),
  });
  sync();

  plugin.addCommand({
    id: "group-held",
    name: "Group the files that arrived at once",
    icon: "layers",
    aliases: ["batch", "bundle", "group together", "review group"],
    checkCallback: (checking) => {
      if (engine?.canGroupHeld() !== true) return false;
      if (!checking) void engine.groupHeld();
      return true;
    },
  });

  return {
    baseVault,
    settingsChanged,
    switchChanged,
    flush: flushAll,
    groupHeld: async () => {
      const op = registerOp({ kind: "group-create", scope: "repo", entities: [], label: GROUP_BUSY_WORDS.create, source: "user", phase: "executing" });
      try {
        await engine?.groupHeld();
      } finally {
        op?.finish();
      }
    },
    live, isKept: (path) => engine?.isKept(path) === true,
    stopped: (path) => void engine?.holdStopped(path),
    deletedOnGithub: (path, at) => engine?.deletedOnGithub(path, at),
    deletedAt: (path) => engine?.deletedAt(path) ?? null,
    restored: (path) => engine?.restored(path),
    conflictResolved: (path, head, settled) => engine?.conflictResolved(path, head, settled),
    heldWhy: (path) => {
      if (engine) return engine.heldWhy(path);
      const persisted = new StayState(place(), localState, undefined, undefined, quietWaitMs);
      return new StayHolds(persisted, activity, ports).whyWhileOff(lastLooked, path);
    },
    caseHeldPaths: () => {
      if (engine) return engine.caseHeldPaths();
      const persisted = new StayState(place(), localState, undefined, undefined, quietWaitMs);
      return new StayHolds(persisted, activity, ports).caseHeldPaths(lastLooked);
    },
    isLaunchHeld: (path) =>
      engine ? engine.isLaunchHeld(path) : new StayHolds(new StayState(place(), localState, undefined, undefined, quietWaitMs), activity, ports).isLaunchHeld(lastLooked, path),
    hydratingDraftsCount: () => engine?.hydratingDraftsCount() ?? 0,
    looked: () => !deps.settings().stayConnected || !deps.signedIn() || engine?.passed() === true,
    copyProgress: () => {
      const now = sampleCopy();
      if (now !== null) toastSet?.(copyingWords(now.done, now.total));
      return now;
    },
    isRetiredRenameSource: (path) => engine?.isRetiredRenameSource(path) === true,
    renameOwn: (from, to) => activity.during([from, to], () => vault.rename(from, to), (result) => (result === "renamed" ? {} : null)),
    renameOutcome: (from) => (typeof deps.flows.renameOutcome === "function" ? deps.flows.renameOutcome(from) : null),
    isPendingInboundRenameTarget: (path) => engine?.isPendingInboundRenameTarget(path) === true,
    isPendingInboundMove: (path) => engine?.pendingMoves?.isPendingMovePath(path) === true,
    isInboundMovePair: (from, to) => engine?.pendingMoves?.isPendingMovePair(from, to) === true,
    isInboundDraftMove: (from, to) => engine?.pendingMoves?.isDraftMovePair(from, to) === true,
    pendingMoveSignature: () => engine?.pendingMoves?.pendingMoveSignature() ?? "",
    clearHoldFor: (path) => engine?.clearHoldFor(path),
    refreshBurstNotice: (path) => engine?.refreshBurstNotice(path),
    attachmentProblems: (path, problems) => engine?.attachmentProblems(path, problems),
    heardDraft: (repoPath, sha) => engine?.heardDraft(deps.vaultPath(repoPath), undefined, undefined, sha),
    offered: () => engine?.offered() ?? [],
    policyFor: (path, draft) => engine?.policyFor(path, draft) ?? deps.settings().stayDrafts,
    addOffered: () => {
      const op = registerOp({ kind: "add-offered", scope: "repo", entities: [], source: "user", phase: "executing" });
      try {
        engine?.addOffered();
      } finally {
        op?.finish();
      }
    },
    addToMyNote: (path) => {
      const op = registerOp({ kind: "bring-in", scope: "note", entities: [path], label: STATUS_DOING.copying, source: "user", phase: "executing" });
      if (engine) {
        void engine
          .addToMyNoteOnce(path, false)
          .then(() => deps.model.refresh())
          .finally(() => op?.finish());
        return;
      }
      if (!draftOnce || !oneShots.has(draftOnce.engine)) {
        const once = fresh(true);
        once.lookedAt(lastLooked);
        oneShots.add(once);
        draftOnce = { engine: once, pending: 0 };
      }
      const slot = draftOnce;
      slot.pending++;
      void slot.engine
        .addToMyNoteOnce(path)
        .then(() => deps.model.refresh())
        .finally(() => {
          op?.finish();
          slot.pending--;
          if (slot.pending === 0) {
            if (draftOnce === slot) draftOnce = null;
            if (oneShots.delete(slot.engine)) slot.engine.stop();
          }
        });
    },
    heardReview: (branch) => engine?.heardReview(branch),
    bringInNewer: async (only) => {
      const what = only === undefined ? { kind: "bring-in-newer" as const, scope: "repo" as const, entities: [] } : { kind: "bring-in" as const, scope: "note" as const, entities: [only] };
      const op = registerOp({ ...what, label: STATUS_DOING.bringingIn, source: "user", phase: "executing" });
      const box: { current: StayConnected | null } = { current: null };
      try {
        return await bringInNewer({
          files: () => deps.model.vault()?.files ?? null,
          isPaused: (path) => {
            if (!deps.settings().stayConnected) return false;
            const doc = mapped(path);
            return doc !== null && deps.connections.isDisconnected(doc);
          },
          inLiveRoom: (path) => NOTE_PHASE_POLICY[deps.status.phaseOf(path)].blocksInbound,
          read: (path) => vault.read(path),
          bringIn: async (path) => {
            if (engine) return engine.bringIn(path);
            if (!box.current || !oneShots.has(box.current)) {
              const once = fresh(true);
              once.lookedAt(lastLooked);
              oneShots.add(once);
              box.current = once;
            }
            return box.current.bringIn(path);
          },
        }, only);
      } finally {
        if (box.current && oneShots.delete(box.current)) box.current.stop();
        op?.finish();
      }
    },
    bringInDraft: (path) => {
      const op = registerOp({ kind: "bring-in", scope: "note", entities: [path], label: STATUS_DOING.copying, source: "user", phase: "executing" });
      const coming = (async () => {
        const brought = await bringInDraft(
          {
            draftOf: (one) => {
              const draft = deps.model.draftFor(one);
              const doc = mapped(one);
              return draft && doc ? { doc, branch: draft.branch, blob: draft.blob } : null;
            },
            ...(deps.gitBlobsByOid ? { gitBlobsByOid: deps.gitBlobsByOid } : {}),
            branchFile: deps.branchFile,
            vaultPaths: () => app.vault.getFiles().map((file) => file.path),
            ...(vault.loadedEntries ? { loadedEntries: () => vault.loadedEntries!() } : {}),
            create: (target, text) => activity.during([target], () => (engine ? engine.createNew(target, text) : vault.create(target, text)), (result) => (result === "created" ? { [target]: gitBlobShaOfText(text, deps.model.hashAlgorithm?.() ?? "sha1") } : null)),
            bringFor,
          },
          path,
        );
        if (brought.kind === "brought") engine?.clearHoldFor(path);
        return brought;
      })().finally(() => {
        draftsComingIn.delete(coming);
        op?.finish();
      });
      draftsComingIn.add(coming);
      return coming;
    },
    bringFor,
    touched: (path) => touched(path),
    roomWrote: (path, text) => engine?.roomWrote(path, text),
    roomAcked: (path, text, pin) => engine?.roomAcked(path, text, pin),
    hasLocalEdit: (path, text) => engine?.hasLocalEdit(path, text) === true,
    unchangedCopy: (path, text) => isUnchangedCopy(deps.model.cacheEntry(path), app.vault.getFileByPath(path)?.stat, text),
    copyIn: (files, skipped) => {
      const at = identity();
      let alive = true;
      return copyNotesIn(files, () => (alive &&= !unloaded && deps.signedIn() && identity() === at), skipped);
    },
    offer: async () => {
      const settings = deps.settings();
      if (settings.stayOffered || settings.stayConnected) return;
      settings.stayOffered = true;
      const yes = await deps.dialogs.confirm({ title: OFFER.title, description: OFFER.description(settings.repo), confirmLabel: OFFER.confirm, cancelLabel: OFFER.cancel });
      await deps.setStayConnected(yes);
    },
  };
}

export const pendingMoveHooks = (stay: () => StayHandle | null | undefined) => ({
  isPendingInboundMove: (path: string): boolean => stay()?.isPendingInboundMove(path) === true,
  isInboundMovePair: (from: string, to: string): boolean => stay()?.isInboundMovePair(from, to) === true,
  isInboundDraftMove: (from: string, to: string): boolean => stay()?.isInboundDraftMove(from, to) === true,
  pendingMoveSignature: (): string => stay()?.pendingMoveSignature() ?? "",
});
