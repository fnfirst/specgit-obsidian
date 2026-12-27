import type { CopyProgress } from "./copy-tally";
import type { SpecgitBinaryFetch } from "../auth/binary-fetch";
import type { BlobsAnswer } from "../auth/git-copy";
import { clientPollOffset, createPollGateFor, GROUP_PRO_ONLY, type LiveEvent, type PollSignals } from "../shared/review-flow";
import { Platform, type Plugin, TFile } from "obsidian";
import { addBringNoteCommand } from "./bring-note";
import type { SpecgitApi } from "../api";
import { isDefaultServer, normalizeServer } from "../auth/config";
import { noteBranch } from "../auth/note-branch";
import type { Learners } from "../mapping-switch";
import { RoomPool } from "../room/pool";
import { openExternalUrl } from "../links";
import { accessActions } from "../status/access-actions";
import { baseBelongsToRepo, type BaseStore } from "../disk/bases";
import { forwardBaseVault, guardedVault, type GuardedVaultOptions, processWithBaseHooks } from "../disk/guarded-vault";
import { hashVaultBinary, readVaultBinaryBlob } from "../disk/vault-binary";
import { trashOption } from "../disk/obsidian-config";
import type { NotePhase, NoteStatus } from "../status";
import { changesBetween } from "../disk/merge";
import { cameInWords, changesIn } from "../disk/regions";
import { stripBom, toLf } from "../disk/line-endings";
import { type DocumentRef, fileFor, hadCommits, LISTED_FILE, type MappingSettings, normalizeFolder, placeKeyOf, underMappingFolder } from "../mapping";
import { pageSignals } from "../comments/setup";
import { showNoticeWithAction, showProgress } from "../notices";
import { renameHeldNote } from "./name-hold-notices";
import type { PanelTabs } from "../panel/panel";
import { PANEL_TYPE } from "../panel/view";
import { nativeHost } from "../status/host";
import { SinceView, StatusController } from "../status/controller";
import { SitePreviewStore } from "../status/site-preview";
import type { GithubStatusReader } from "../status/github-status";
import { StatusPanelTab } from "../status/status-panel-tab";
import { staySwitchBlocked } from "../status/op-wiring";
import { copyListed, type BroughtDraft, type BroughtNewer } from "./bring-in";
import { chooseWhatToKeep, showChanges } from "../review/modals";
import { ReviewApi } from "../review/review-api";
import type { BranchFile, MainFile } from "../auth/git-copy";
import { isDefaultTemplateUntitled } from "./default-template";
import { DirtyCheck } from "./clean-check";
import { GitHubTextCheck } from "./github-text";
import { FileCache } from "./cache";
import { inheritForeignOnSwitch, prepareSwitchCache } from "./foreign-switch";
import { reconcileLookedDirtyPaths } from "./dirty-paths";
import type { CopyInFile } from "./copy-in";
import { writeIfHolds } from "./guarded-write";
import { openNote } from "./open-note";
import { keepGitBase } from "./main-base";
import { DISCARD } from "./discard-words";
import { DISCARD_CLAIM } from "./claims";
import { lookBeforeDiscard } from "./look-first";
import { fileAttachmentLinks } from "./attachment-links";
import type { AttachmentQuery, Dialogs } from "./flow-deps";
import { ChangesFlows } from "./flows";
import { FILES_PER_BATCH } from "./copy-in";
import { collectAttachments } from "./collect-attachments";
import { attachmentRenamed, RENAME_LOOKS_AFTER_MS } from "./attachment-rename";
import { deferDuringUntitled, isFreshUntitled, isPluginOwnWrite, registerPluginOwnWrites, untitledCreateRemainingMs } from "./local-new";
export { registerPluginOwnWrites };
import type { OfflineLocalRenamePort } from "../connect/offline-local-rename";
import { LiveFiles } from "./live-files";
import { type Attachment, AttachmentMemory } from "./attachment-memory";
import { MirrorClient } from "./mirror";
import type { OwnLinks } from "./own-links";
import { ReviewEvents } from "./review-events";
import type { ReviewKey } from "./review-key";
import { BLOB_CACHE_MAX, BlobCache, matchesCleanFile, sameAsRepo } from "./same-text";
import { sentBaseFor, type SentRecord } from "./sent-memory";
import { CHECK_EVERY_MS, restingSignals, Watch, watchSignature } from "./watch";
import { ChangesModel } from "./model";
import { type IgnoreAdapter, VaultIgnore } from "../onboard/ignore";
import type { OwnRestarts } from "../room/own-restarts";
import { appHidden, watchWindows } from "../windows";

export interface ChangesSetup {
  api: SpecgitApi;
  binary?: Pick<SpecgitBinaryFetch, "uploadAttachment">;
  settings: () => MappingSettings;
  learnBranch?: Learners["learnBranch"];
  learnRepo?: Learners["learnRepo"];
  bases: BaseStore;
  gitCopy: (doc: DocumentRef) => Promise<string | null>;
  gitFile: (doc: DocumentRef) => Promise<MainFile>;
  renamedTo?: (doc: DocumentRef) => Promise<{ path: string } | null | "unknown">;
  gitBlobs?: (repo: string, commit: string | null, files: ReadonlyArray<{ sha: string; path: string }>, byBlob?: boolean) => Promise<BlobsAnswer>;
  branchFile: (doc: DocumentRef, branch: string) => Promise<BranchFile>;
  gitBlob: (doc: DocumentRef, sha: string, signal?: AbortSignal) => Promise<string | null>;
  signedIn: () => boolean;
  viewerLogin: () => string;
  phaseOf: (path: string) => NotePhase;
  noteStatus?: (path: string) => NoteStatus | null;
  othersHere: (path: string) => number;
  ownRestarts: Pick<OwnRestarts, "expect" | "sent" | "done">;
  server: () => string;
  openInSpecgit: (path: string) => void;
  openComments?: (path: string) => number;
  deletedOnMain?: (path: string) => boolean;
  isLive: (path: string) => boolean;
  copyIn?: (files: readonly CopyInFile[], skipped?: readonly string[]) => Promise<unknown>;
  dialogs: Dialogs;
  live?: () => boolean;
  signals?: PollSignals;
  stayOn?: () => boolean;
  isPaused?: (path: string) => boolean;
  joinsByItself?: (path: string, input: { fresh: boolean; phase: NotePhase; now: number }) => boolean;
  stopped?: (path: string) => void;
  deleted?: (path: string, at: number) => void;
  deletedAt?: (path: string) => number | null;
  restored?: (path: string) => void;
  conflictResolved?: (path: string, head?: string, settled?: import("../stay/own-blobs").ConflictResolvedMeta & { resolvedText?: string }) => void;
  chose?: (doc: DocumentRef, mine: string, resolved: string) => () => void;
  touchNote?: (path: string) => void;
  bringFor?: (path: string, text: string) => Promise<void>;
  attachmentProblems?: (path: string, problems: ReadonlyArray<{ name: string; why: string }>) => void;
  heldWhy?: (path: string) => string | null; caseHeldPaths?: () => readonly string[];
  hydratingDraftsCount?: () => number;
  stayLooked?: () => boolean;
  copyProgress?: () => CopyProgress | null;
  wasEverInVault?: (path: string) => boolean;
  isRetiredRenameSource?: (path: string) => boolean;
  isPendingInboundRenameTarget?: (path: string) => boolean;
  isPendingInboundMove?: (path: string) => boolean;
  isInboundMovePair?: (from: string, to: string) => boolean;
  isInboundDraftMove?: (from: string, to: string) => boolean;
  pendingMoveSignature?: () => string;
  isRemoteDeleted?: (path: string) => boolean;
  isRemoteDeletedEdited?: (path: string) => boolean;
  clearRemoteDeleted?: (path: string, options?: { keepCreateOver?: boolean }) => void;
  noteDeletedAt?: (path: string, at: number) => void;
  approvedCreateOver?: (path: string) => number | null;
  wasDeleted?: (doc: DocumentRef) => Promise<{ deletedAt: number } | null | "unknown">;
  onSavedHeld?: (path: string) => void;
  join?: (path: string) => void | Promise<unknown>;
  addToMyNote?: (path: string) => void;
  offered?: () => readonly string[];
  addOffered?: () => void | Promise<unknown>;
  bringInNewer?: (only?: string) => Promise<BroughtNewer>;
  bringInDraft?: (path: string) => Promise<BroughtDraft>;
  ownLinks?: OwnLinks;
  githubStatus?: GithubStatusReader;
  isOwnWrite?: (path: string) => boolean; baseVault?: () => GuardedVaultOptions | undefined;
  offlineLocalRenames?: OfflineLocalRenamePort; watchRoom?: (doc: DocumentRef) => import("../room/room-seen").RoomWatch;
  onAuth?: (listener: (event: { kind: string; over?: boolean }) => void) => () => void;
}
export const LOOK_DEBOUNCE_MS = 1_500;
export const MAX_LOOK_WAIT_MS = 3_500;
export const OWN_WRITE_LOOK_MS = 4_000;
const UNTITLED_LOOK_PAD_MS = 50;
export const RESUME_FLOOR_MS = 30_000;
const UPGRADE_REFRESH_WINDOW_MS = 15 * 60_000;
const UPGRADE_REFRESH_COOLDOWN_MS = 3_000;

const base64Of = (buffer: ArrayBuffer): string => {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return window.btoa(binary);
};

function ignoreAdapterOf(vault: { adapter?: unknown }): IgnoreAdapter | null {
  const candidate = vault.adapter;
  if (typeof candidate !== "object" || candidate === null) return null;
  const stat = Reflect.get(candidate, "stat") as unknown;
  const read = Reflect.get(candidate, "read") as unknown;
  if (typeof stat !== "function" || typeof read !== "function") return null;
  return {
    stat: (path) => (stat as IgnoreAdapter["stat"]).call(candidate, path),
    read: (path) => (read as IgnoreAdapter["read"]).call(candidate, path),
  };
}
export function setUpChanges(plugin: Plugin & { liveEventsReaction?: () => { heard: number; pending: boolean } }, deps: ChangesSetup): PanelTabs & { model: ChangesModel; flows: ChangesFlows; review: ReviewApi; panelOffer: { drawn: () => boolean; subscribe: (listener: () => void) => () => void }; prepareSwitch: () => Promise<void>; settingsChanged: () => void; attachments: () => AttachmentMemory; liveFiles: LiveFiles; sentBase: (path: string, doc: DocumentRef, since?: number, signal?: AbortSignal) => Promise<string | null> | null; noteUpgradeOpened: () => void; live: { heard: (event: LiveEvent) => void; catchUp: (first?: boolean) => void } } {
  const { app } = plugin;
  const repo = (): string => deps.settings().repo;
  const folder = (): string => normalizeFolder(deps.settings().folder);
  const mapped = (path: string): DocumentRef | null => fileFor(deps.settings(), path);
  const localState = { load: (name: string) => app.loadLocalStorage(name) as unknown, save: (name: string, value: unknown) => app.saveLocalStorage(name, value) };
  const review = new ReviewApi(deps.api, deps.binary, localState);
  plugin.register(() => review.dispose());
  const sentText = new Map<string, SentRecord>();
  const dirtyPaths = new Set<string>();
  const forgottenOnSwitch = new Set<string>();
  const heldCommits = new Set<string>();
  const placeKey = (): string => placeKeyOf(deps.settings());
  let lookedAt = placeKey();
  let current: { key: string; cacheKey: string; cache: FileCache; mirror: MirrorClient; attachments: AttachmentMemory } | null = null;
  const placed = (): { cache: FileCache; mirror: MirrorClient; attachments: AttachmentMemory } => {
    const key = placeKey();
    const server = deps.server();
    const repoIdentity = isDefaultServer(server) ? undefined : normalizeServer(server);
    const cacheKey = repoIdentity ? `${repoIdentity}\0${key}` : key;
    if (current?.cacheKey !== cacheKey) {
      const left = current;
      left?.cache.flush();
      sentText.clear();
      const leftDirty = new Set(dirtyPaths);
      if (left) for (const path of dirtyPaths) forgottenOnSwitch.add(path);
      dirtyPaths.clear();
      heldCommits.clear();
      const mirror = new MirrorClient(deps.api, repo(), folder(), localState, undefined, localState, { key, hadCommits: (id) => hadCommits(deps.settings(), id) });
      const knownAlgo = mirror.knownHashAlgorithm();
      const cache = new FileCache(key, localState, undefined, undefined, undefined, repoIdentity, knownAlgo);
      const algo = knownAlgo ?? cache.hashAlgorithm();
      if (left) {
        inheritForeignOnSwitch({
          left: left.cache,
          next: cache,
          leftRepo: left.key.split("\n")[0] ?? "",
          nextRepo: repo(),
          dirtyPaths: leftDirty,
          statOf: (path) => (app.vault.getFileByPath(path) as { stat?: { mtime?: unknown; size?: unknown } } | null)?.stat,
        });
      }
      current = { key, cacheKey, cache, mirror, attachments: new AttachmentMemory(key, localState, algo) };
    }
    return current;
  };
  const activePath = (): string | null => app.workspace.getActiveFile()?.path ?? null;
  const fetched = new BlobCache(BLOB_CACHE_MAX);
  const blobKey = (repoName: string, sha: string): string => `${repoName}\n${sha}`;
  const vaultIgnore = new VaultIgnore(ignoreAdapterOf(app.vault));
  const isOwnWrite = (path: string): boolean => deps.isOwnWrite?.(path) === true || isPluginOwnWrite(plugin, path);
  const model = new ChangesModel({
    editedHere: () => dirtyPaths,
    isDefaultTemplateUntitled: (path, size, sha) => isDefaultTemplateUntitled(app, path, size, sha),
    prefetchBlobs: async (reads) => {
      if (!deps.gitBlobs) return;
      const missing: Array<{ doc: DocumentRef; sha: string }> = [];
      const seen = new Set<string>();
      for (const read of reads) {
        const key = blobKey(read.doc.repo, read.sha);
        if (fetched.has(key) || seen.has(key)) continue;
        seen.add(key);
        missing.push(read);
      }
      for (let at = 0; at < missing.length; at += FILES_PER_BATCH) {
        const run = missing.slice(at, at + FILES_PER_BATCH);
        const answer = await deps.gitBlobs(run[0]!.doc.repo, null, run.map(({ doc, sha }) => ({ sha, path: doc.path })), true);
        if (answer.kind !== "answered") return;
        for (const { doc, sha } of run) {
          const read = answer.files.get(sha);
          if (read?.kind === "text") fetched.set(blobKey(doc.repo, sha), read.text);
        }
      }
    },
    sameAsRepo: (path, doc, sha, repoSha, mayRead) =>
      sameAsRepo(
        {
          readBytes: async (one) => {
            const file = app.vault.getFileByPath(one);
            return file ? app.vault.readBinary(file).catch(() => null) : null;
          },
          readBlob: async (doc, sha) => {
            const key = blobKey(doc.repo, sha);
            const hit = fetched.get(key);
            if (hit !== undefined) return hit;
            const text = await deps.gitBlob(doc, sha);
            if (text !== null) fetched.set(key, text);
            return text;
          },
        },
        path,
        doc,
        sha,
        repoSha,
        mayRead,
      ),
    listFiles: () => app.vault.getFiles().map((file) => ({ path: file.path, mtime: file.stat.mtime, size: file.stat.size })),
    vaultHas: (path) => app.vault.getFileByPath(path) !== null,
    readBytes: async (path) => {
      const file = app.vault.getFileByPath(path);
      if (!file) throw new Error("gone");
      return app.vault.readBinary(file);
    },
    get cache() {
      return placed().cache;
    },
    get mirror() {
      return placed().mirror;
    },
    place: () => placeKey(),
    learnBranch: deps.learnBranch,
    learnRepo: deps.learnRepo,
    review,
    groups: (options) => review.groups(repo(), options),
    presence: () => review.presence(repo()),
    vaultPath: (path) => placed().mirror.vaultPath(path),
    documentFor: mapped,
    activePath,
    viewerLogin: deps.viewerLogin,
    signedIn: deps.signedIn,
    openComments: (path) => deps.openComments?.(path) ?? 0,
    deletedOnMain: (path) => deps.deletedOnMain?.(path) === true,
    heldWhy: (path) => deps.heldWhy?.(path) ?? null,
    isLive: (path) => deps.isLive(path),
    refreshIgnore: () => vaultIgnore.refresh(),
    isIgnored: (path) => vaultIgnore.isIgnored(path),
    isOwnWrite: (path) => isOwnWrite(path),
    onHashAlgorithm: (algo) => placed().attachments.setHashAlgorithm(algo),
  });
  const repoPathOf = (path: string): string | null => underMappingFolder(deps.settings(), path);
  const ownOnly = (path: string): ((link: string) => boolean) => (link) => deps.ownLinks?.has(path, link) === true;
  const mineFor = async (path: string, links: readonly string[], query: AttachmentQuery): Promise<(link: string) => boolean> => {
    if (deps.isLive(path)) return ownOnly(path);
    const known: string[] = [...(query.baselines ?? [])];
    const stored = deps.bases.read(path);
    if (stored.status === "found" && baseBelongsToRepo(stored.base, deps.settings().repo)) known.push(stored.base.text);
    const cacheEntry = placed().cache.get(path);
    const draft = model.draftFor(path);
    const theirs = model.theirReview(path);
    const row = model.row(path);
    const onMain = model.vault()?.files.get(path)?.repoSha != null;
    const tracked =
      onMain ||
      cacheEntry?.base != null ||
      cacheEntry?.sent !== undefined ||
      draft !== undefined ||
      theirs !== undefined ||
      row?.review?.reviewBranch != null ||
      stored.status !== "none";
    const doc = mapped(path);
    const branch = query.branch !== undefined ? query.branch : (draft?.branch ?? theirs?.branch ?? row?.review?.reviewBranch ?? null);
    if (query.baselines === undefined) {
      if (!doc || branch === null) return ownOnly(path);
      const [branchResult, mainCopy] = await Promise.all([
        deps.branchFile(doc, branch).catch((): BranchFile => ({ kind: "unreadable" })),
        onMain ? deps.gitCopy(doc).catch(() => null) : Promise.resolve<string | null>(null),
      ]);
      if (branchResult.kind === "unreadable") return ownOnly(path);
      if (onMain && mainCopy === null && stored.status !== "found") return ownOnly(path);
      if (branchResult.kind === "file") known.push(branchResult.text);
      if (mainCopy !== null) known.push(mainCopy);
    } else if (branch !== null) {
      if (!doc) return ownOnly(path);
      const branchResult = await deps.branchFile(doc, branch).catch((): BranchFile => ({ kind: "unreadable" }));
      if (branchResult.kind === "unreadable") return ownOnly(path);
      if (branchResult.kind === "file") known.push(branchResult.text);
    }
    if (!tracked && known.length === 0) return () => true;
    if (known.length === 0) return ownOnly(path);
    const baselineLinks = new Set<string>();
    for (const copy of known) for (const link of fileAttachmentLinks(path, copy)) baselineLinks.add(link);
    const authored = links.filter((link) => !baselineLinks.has(link));
    if (authored.length > 0) deps.ownLinks?.added(path, authored);
    return (link) => deps.ownLinks?.has(path, link) === true || !baselineLinks.has(link);
  };
  const attachmentsOf = async (path: string, query?: AttachmentQuery): Promise<Attachment[]> => {
    const file = app.vault.getFileByPath(path);
    if (!file) return [];
    const text = await app.vault.read(file);
    await vaultIgnore.refresh();
    const memory = placed().attachments;
    const bytesOf = async (one: { path: string }): Promise<ArrayBuffer> => {
      const target = app.vault.getFileByPath(one.path);
      if (!target) throw new Error("gone");
      return app.vault.readBinary(target);
    };
    const links = query?.onlyMine ? fileAttachmentLinks(path, text) : [];
    const mine = query?.onlyMine && links.length > 0 ? await mineFor(path, links, query) : undefined;
    return collectAttachments(
      {
        resolve: (link, from) => {
          const target = app.metadataCache.getFirstLinkpathDest(link, from);
          if (!target) return null;
          const targetRepoPath = repoPathOf(target.path);
          const published = model.attachmentSha(target.path);
          const heldOnGitHub = (targetRepoPath !== null && memory.agreedOf(targetRepoPath) !== undefined) || (published !== undefined && published !== null);
          if (!heldOnGitHub && vaultIgnore.isIgnored(target.path)) return null;
          return { path: target.path, mtime: target.stat.mtime, size: target.stat.size };
        },
        repoPathOf,
        sha: (one) => memory.hash(one.path, { mtime: one.mtime, size: one.size }, () => hashVaultBinary(app, one.path, one.size, undefined, model.hashAlgorithm())),
        binary: (one) => readVaultBinaryBlob(app, one.path),
        base64: async (one) => base64Of(await bytesOf(one)),
        agreedOf: (repoPath) => memory.agreedOf(repoPath),
        publishedSha: (vaultPath) => model.attachmentSha(vaultPath),
        ...(mine ? { mine } : {}),
      },
      path,
      text,
    );
  };
  const baseVault = forwardBaseVault(() => deps.baseVault?.()); const vault = guardedVault(app, baseVault);
  const since = new SinceView();
  const settleText = async (path: string): Promise<void> => {
    const saves: Array<Promise<unknown>> = [];
    app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as { file?: { path: string } | null; save?: () => unknown };
      if (view?.file?.path === path && typeof view.save === "function") saves.push(Promise.resolve(view.save()).catch(() => undefined));
    });
    await Promise.all(saves);
  };
  const liveText = (path: string): string | null => {
    let found: string | null = null;
    app.workspace.iterateAllLeaves((leaf) => {
      if (found !== null) return;
      const view = leaf.view as { file?: { path: string } | null; editor?: { getValue(): string }; getViewData?: () => string };
      if (view?.file?.path !== path) return;
      if (typeof view.editor?.getValue === "function") {
        try {
          found = view.editor.getValue();
        } catch {
          void 0;
        }
      } else if (typeof view.getViewData === "function") {
        try {
          const data = view.getViewData();
          if (typeof data === "string") found = data;
        } catch {
          void 0;
        }
      }
    });
    return found;
  };
  const flows = new ChangesFlows({
    review,
    model,
    dialogs: deps.dialogs,
    readText: (path) => vault.read(path),
    writeText: async (path, text, expected, refused) => {
      const file = app.vault.getFileByPath(path);
      if (!(file instanceof TFile)) return false;
      const before = stripBom(toLf((await vault.read(path)) ?? ""));
      let written = "";
      if (!(await writeIfHolds((edit) => processWithBaseHooks(app.vault, file, edit, baseVault), expected, text, (saved) => void (written = saved), refused))) return false;
      const shown = changesBetween(before, stripBom(toLf(written)));
      if (shown) showNoticeWithAction(cameInWords(changesIn(shown)), "See changes", () => showChanges(app, shown));
      return written;
    },
    vault, fileAt: (path) => app.vault.getFileByPath(path),
    phaseOf: deps.phaseOf,
    ...(deps.noteStatus ? { statusOf: deps.noteStatus } : {}),
    ...(deps.stayOn ? { stayOn: deps.stayOn } : {}),
    ...(deps.isRemoteDeleted ? { isRemoteDeleted: deps.isRemoteDeleted } : {}),
    ...(deps.clearRemoteDeleted ? { clearRemoteDeleted: deps.clearRemoteDeleted } : {}),
    ...(deps.noteDeletedAt ? { noteDeletedAt: deps.noteDeletedAt } : {}),
    ...(deps.approvedCreateOver ? { approvedCreateOver: deps.approvedCreateOver } : {}),
    ...(deps.wasDeleted ? { wasDeleted: deps.wasDeleted } : {}),
    othersHere: deps.othersHere,
    ownRestarts: deps.ownRestarts,
    hasRoomBase: (path) => {
      const read = deps.bases.read(path);
      return read.status === "found" && read.base.room !== null && baseBelongsToRepo(read.base, deps.settings().repo);
    },
    keepBase: (path, doc, raw) => keepGitBase(deps.bases, path, doc, raw),
    deletesForGood: () => trashOption(app) === "none",
    gitCopy: deps.gitCopy,
    gitFile: deps.gitFile,
    ...(deps.renamedTo ? { renamedTo: deps.renamedTo } : {}),
    ...(deps.gitBlobs ? { gitBlobs: deps.gitBlobs } : {}),
    branchFile: deps.branchFile,
    gitBlob: deps.gitBlob,
    baseText: (path) => {
      const read = deps.bases.read(path);
      return read.status === "found" && read.base.room === null && baseBelongsToRepo(read.base, deps.settings().repo) ? read.base.text : null;
    },
    sentCommit: (path) => placed().cache.get(path)?.sentCommit,
    sentText,
    chooseWhatToKeep: (request) => chooseWhatToKeep(app, request),
    attachments: attachmentsOf,
    attachmentTold: (path, words) => model.attachmentTold(path, words),
    attachmentHeld: (repoPath, sha) => placed().attachments.agreedOf(repoPath) === sha,
    ...(deps.bringFor ? { bringFor: deps.bringFor } : {}),
    attachmentAgreed: (repoPath, sha) => placed().attachments.agree(repoPath, sha),
    ...(deps.attachmentProblems ? { attachmentProblems: deps.attachmentProblems } : {}),
    documentFor: mapped,
    signedIn: deps.signedIn,
    viewerLogin: deps.viewerLogin,
    candidates: (doc) => review.reviewers(doc),
    openComments: (path) => deps.openComments?.(path) ?? 0,
    showChanges: (shown, context) => {
      const yours = context.kind === "yours";
      if (yours) since.close();
      let token: (() => void) | undefined;
      const modal = showChanges(app, shown, context, yours ? () => since.closed(token) : undefined);
      if (yours) token = since.opened(() => modal.close());
    },
    notifyDeleteWithUndo: (message, actionLabel, run) => showNoticeWithAction(message, actionLabel, run),
    showProgress,
    keepRoom: (doc) => RoomPool.keepFor(doc), ...(deps.watchRoom ? { watchRoom: deps.watchRoom } : {}),
    settleText,
    liveText,
    openNote: (path) => openNote(app, path),
    publishedBranch: noteBranch,
    ...(deps.stopped ? { stopped: deps.stopped } : {}),
    ...(deps.deleted ? { deleted: deps.deleted } : {}),
    ...(deps.deletedAt ? { deletedAt: deps.deletedAt } : {}),
    ...(deps.restored ? { restored: deps.restored } : {}),
    ...(deps.conflictResolved ? { conflictResolved: deps.conflictResolved } : {}),
    ...(deps.chose ? { chose: deps.chose } : {}),
    ...(deps.onSavedHeld ? { onSavedHeld: deps.onSavedHeld } : {}),
    ...(deps.isPaused ? { isPausedOffline: deps.isPaused } : {}),
    ...(deps.offlineLocalRenames ? { offlineLocalRenames: deps.offlineLocalRenames } : {}),
    activePath,
    onActivePathChange: (listener) => {
      const ref = app.workspace.on("active-leaf-change", () => listener(activePath()));
      return () => {
        if (typeof app.workspace.offref === "function") app.workspace.offref(ref);
      };
    },
  });
  const actions = {
    openNote: (path: string, event?: MouseEvent | KeyboardEvent) => openNote(app, path, event),
    openUrl: (url: string) => void openExternalUrl(url, deps.server()),
    openInSpecgit: deps.openInSpecgit,
    owner: () => repo().split("/")[0] ?? "",
    repo,
    folder,
    isLive: (path: string) => deps.isLive(path),
    ...accessActions(deps, repo),
    copyIn: (paths?: readonly string[]) => copyListed(model, deps, paths, model.missingSkipped()),
    ...(deps.join ? { join: deps.join } : {}),
    ...(deps.addToMyNote ? { addToMyNote: deps.addToMyNote } : {}),
    ...(deps.offered ? { offered: deps.offered } : {}),
    ...(deps.addOffered ? { addOffered: deps.addOffered } : {}),
  };
  const host = nativeHost(app);
  const sitePreview = new SitePreviewStore({
    ask: (named, prs, page) => review.previews(named, prs, page),
    repo,
    active: activePath,
    page: repoPathOf,
    review: (path) => (model.row(path) ?? model.unchangedRow(path))?.review?.pr ?? null,
    published: (path) => model.state().published.some((one) => one.change.path === path),
    visible: () => {
      if (appHidden()) return false;
      const leaves: unknown = app.workspace.getLeavesOfType?.(PANEL_TYPE);
      if (!Array.isArray(leaves)) return true;
      return leaves.some((leaf: { view?: { containerEl?: { isShown?: () => boolean } } }) => leaf.view?.containerEl?.isShown?.() ?? true);
    },
  });
  plugin.register(() => sitePreview.dispose());
  plugin.registerEvent(app.workspace.on("layout-change", () => sitePreview.wake()));
  plugin.registerEvent(app.workspace.on("active-leaf-change", () => sitePreview.wake()));
  let upgradeOpenedAt: number | null = null;
  let lastUpgradeRefreshAt = Number.NEGATIVE_INFINITY;
  const noteUpgradeOpened = (): void => {
    upgradeOpenedAt = Date.now();
  };
  const onReturnFromUpgrade = (): "refreshed" | "cooldown" | "idle" => {
    if (upgradeOpenedAt === null) return "idle";
    const now = Date.now();
    if (now - upgradeOpenedAt > UPGRADE_REFRESH_WINDOW_MS || model.publishQuota()?.limit === null) {
      upgradeOpenedAt = null;
      return "idle";
    }
    if (now - lastUpgradeRefreshAt < UPGRADE_REFRESH_COOLDOWN_MS) return "cooldown";
    lastUpgradeRefreshAt = now;
    clearLookTimer();
    firstUserEventAt = null;
    void model.refresh({ fresh: true });
    return "refreshed";
  };
  plugin.register(
    model.subscribe(() => {
      if (upgradeOpenedAt !== null && model.publishQuota()?.limit === null) upgradeOpenedAt = null;
    }),
  );
  const status = new StatusController({
    model,
    flows,
    review,
    dialogs: deps.dialogs,
    viewer: deps.viewerLogin,
    repo,
    folder,
    place: placeKey,
    activePath,
    storage: { load: (name) => app.loadLocalStorage(name) as unknown, save: (name, value) => app.saveLocalStorage(name, value) },
    renameHeld: (path) => renameHeldNote(app, model, path),
    note: { open: (path) => openNote(app, path), openInSpecgit: deps.openInSpecgit, openUrl: actions.openUrl, ...(deps.join ? { join: deps.join } : {}) },
    copyIn: actions.copyIn, copyOne: (path) => copyListed(model, deps, [path]),
    bringInNewer: (only) => deps.bringInNewer?.(only) ?? Promise.resolve(undefined),
    bringInDraft: (path) => deps.bringInDraft?.(path) ?? Promise.resolve({ kind: "none" as const }),
    inVault: (path) => app.vault.getFileByPath(path) !== null,
    deletesForGood: () => trashOption(app) === "none",
    ...(deps.hydratingDraftsCount ? { hydratingDraftsCount: deps.hydratingDraftsCount } : {}), ...(deps.caseHeldPaths ? { caseHeldPaths: deps.caseHeldPaths } : {}),
    ...(deps.stayLooked ? { stayLooked: deps.stayLooked } : {}),
    differsFromGitHub: (path) => githubText.read(path),
    ...(deps.copyProgress ? { copyProgress: deps.copyProgress } : {}),
    wasEverInVault: (path) =>
      deps.wasEverInVault
        ? deps.wasEverInVault(path)
        : app.vault.getFileByPath(path) !== null ||
          placed().cache.get(path) !== undefined ||
          model.wasDeletedLocally(path) ||
          (() => {
            const read = deps.bases.read(path);
            return read.status === "found" ? baseBelongsToRepo(read.base, deps.settings().repo) : read.status !== "none";
          })(),
    ...(deps.isRetiredRenameSource ? { isRetiredRenameSource: deps.isRetiredRenameSource } : {}),
    ...(deps.isPendingInboundRenameTarget ? { isPendingInboundRenameTarget: deps.isPendingInboundRenameTarget } : {}),
    ...(deps.isPendingInboundMove ? { isPendingInboundMove: deps.isPendingInboundMove } : {}),
    ...(deps.isInboundMovePair ? { isInboundMovePair: deps.isInboundMovePair } : {}),
    ...(deps.isInboundDraftMove ? { isInboundDraftMove: deps.isInboundDraftMove } : {}),
    ...(deps.pendingMoveSignature ? { pendingMoveSignature: deps.pendingMoveSignature } : {}),
    ...(deps.isRemoteDeleted ? { isRemoteDeleted: deps.isRemoteDeleted } : {}),
    ...(deps.isRemoteDeletedEdited ? { isRemoteDeletedEdited: deps.isRemoteDeletedEdited } : {}),
    isLocallyDirty: (path) => dirtyPaths.has(path),
    settleText,
    isLive: (path) => deps.isLive(path),
    ...(deps.stayOn ? { stayOn: deps.stayOn } : {}),
    ...(deps.isPaused ? { isPaused: deps.isPaused } : {}),
    ...(deps.joinsByItself ? { joinsByItself: deps.joinsByItself } : {}),
    openComments: (path) => deps.openComments?.(path) ?? 0,
    ...(deps.offered ? { offered: deps.offered } : {}),
    ...(deps.addOffered ? { addOffered: deps.addOffered } : {}),
    documentFor: mapped,
    ask: host.confirm,
    openMenu: host.openMenu,
    touch: Platform.isMobile,
    since,
    plansUrl: () => `${deps.server().replace(/\/+$/, "")}${GROUP_PRO_ONLY.upgradePath}`,
    serverUrl: deps.server,
    onUpgradeOpened: noteUpgradeOpened,
    ...(deps.githubStatus ? { githubStatus: deps.githubStatus } : {}),
    sitePreview,
  });
  plugin.register(() => status.dispose());
  plugin.register(status.subscribe(() => sitePreview.sync()));

  let timer: number | undefined;
  let timerDueAt = Number.POSITIVE_INFINITY;
  let firstUserEventAt: number | null = null;
  const clearLookTimer = (): void => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    timerDueAt = Number.POSITIVE_INFINITY;
  };
  const fireLook = (): void => {
    timer = undefined;
    timerDueAt = Number.POSITIVE_INFINITY;
    const now = Date.now();
    const currentState = model.state();
    if (currentState.phase === "rate-limited" && (currentState.rateLimitedUntil ?? 0) > now) {
      firstUserEventAt = null;
      return;
    }
    const quietLeft = untitledCreateRemainingMs(plugin, now);
    if (quietLeft > 0) {
      const delay = quietLeft + UNTITLED_LOOK_PAD_MS;
      timerDueAt = now + delay;
      timer = window.setTimeout(fireLook, delay);
      return;
    }
    firstUserEventAt = null;
    void model.refresh();
  };
  const armLookTimer = (dueAt: number, now: number): void => {
    const delay = Math.max(0, dueAt - now);
    window.clearTimeout(timer);
    timerDueAt = now + delay;
    timer = window.setTimeout(fireLook, delay);
  };
  const lookSoon = (source: "user" | "own" | "poll" = "user"): void => {
    const now = Date.now();
    const currentState = model.state();
    if (currentState.phase === "rate-limited" && (currentState.rateLimitedUntil ?? 0) > now) return;
    if (source === "own") {
      if (timer !== undefined) return;
      armLookTimer(now + OWN_WRITE_LOOK_MS, now);
      return;
    }
    if (source === "poll") {
      const wanted = now + LOOK_DEBOUNCE_MS;
      if (timer !== undefined && timerDueAt <= wanted) return;
      armLookTimer(wanted, now);
      return;
    }
    if (firstUserEventAt === null) firstUserEventAt = now;
    const wanted = Math.min(now + LOOK_DEBOUNCE_MS, firstUserEventAt + MAX_LOOK_WAIT_MS);
    armLookTimer(wanted, now);
  };
  const watch = (file: { path: string }, oldPath?: string): void => {
    const listed =
      LISTED_FILE.test(file.path) ||
      file.path === ".gitignore" ||
      (typeof oldPath === "string" && (LISTED_FILE.test(oldPath) || oldPath === ".gitignore"));
    if (!listed) return;
    if (isOwnWrite(file.path) || (typeof oldPath === "string" && isOwnWrite(oldPath))) {
      lookSoon("own");
      return;
    }
    unquiet();
    lookSoon("user");
  };
  const scheduleWatch = deferDuringUntitled(plugin, () => {
    unquiet();
    lookSoon("user");
  });
  const snapshotDraft = (file: { path: string }): void => {
    if (!LISTED_FILE.test(file.path) || model.hasRepoFile(file.path)) return;
    const tfile = app.vault.getFileByPath(file.path);
    if (!tfile) return;
    void app.vault.read(tfile).then(
      (text) => placed().cache.snapshots.remember(file.path, text),
      () => undefined,
    );
  };
  plugin.registerEvent(
    app.vault.on("create", (file) => {
      if (!LISTED_FILE.test(file.path) && file.path !== ".gitignore") return;
      snapshotDraft(file);
      if (isOwnWrite(file.path)) {
        lookSoon("own");
        return;
      }
      if (isFreshUntitled(plugin, file.path)) {
        scheduleWatch();
        return;
      }
      unquiet();
      lookSoon("user");
    }),
  );
  const liveFiles = new LiveFiles({
    isLive: (path) => deps.isLive(path),
    later: (run, ms) => {
      const timer = window.setTimeout(run, ms);
      return () => window.clearTimeout(timer);
    },
    read: async (path) => {
      const file = app.vault.getFileByPath(path);
      return file ? app.vault.read(file) : null;
    },
    bring: (path, text) => deps.bringFor?.(path, text) ?? Promise.resolve(),
    send: (path) => flows.sendLiveFiles(path),
  });
  plugin.registerEvent(app.vault.on("modify", (file) => (/\.md$/i.test(file.path) ? liveFiles.changed(file.path) : undefined)));
  plugin.register(() => liveFiles.dispose());
  const settleDirty = (path: string, dirty: boolean): void => {
    if (dirty === dirtyPaths.has(path)) return;
    if (dirty) dirtyPaths.add(path);
    else dirtyPaths.delete(path);
    status.noteLocalEdit();
  };
  const dirtyCheck = new DirtyCheck({
    read: liveText,
    known: (path) => {
      const vaultFile = model.vault()?.files.get(path);
      return vaultFile?.repoSha ? { repoSha: vaultFile.repoSha, diskSha: vaultFile.sha } : null;
    },
    edited: (path) => settleDirty(path, true),
    settled: (path, clean) => settleDirty(path, !clean),
  });
  plugin.register(() => dirtyCheck.dispose());
  const offline = (): boolean => model.state().phase === "offline" || model.state().phase === "rate-limited";
  const githubText = new GitHubTextCheck({
    cached: (path) => placed().cache.get(path),
    repoSha: (path) => model.vault()?.files.get(path)?.repoSha,
    stat: (path) => app.vault.getFileByPath(path)?.stat,
    text: liveText,
    matches: matchesCleanFile,
    offline,
    answered: () => status.noteLocalEdit(),
  });
  plugin.register(() => githubText.dispose());
  plugin.registerEvent(
    app.workspace.on("editor-change", (editor, info) => {
      const path = (info as { file?: { path?: string } | null } | null)?.file?.path ?? activePath();
      if (!path || !LISTED_FILE.test(path) || mapped(path) === null || isFreshUntitled(plugin, path)) return;
      forgottenOnSwitch.delete(path);
      githubText.changed(path);
      if (offline()) status.noteLocalEdit();
      const vaultFile = model.vault()?.files.get(path);
      if (!vaultFile?.repoSha) return;
      const size = (editor as { cm?: { state?: { doc?: { length?: number } } } } | null)?.cm?.state?.doc?.length;
      if (dirtyCheck.changed(path, size ?? editor?.getValue?.().length ?? 0)) return;
      const text = typeof editor?.getValue === "function" ? editor.getValue() : null;
      if (text === null) return;
      settleDirty(path, !matchesCleanFile(text, vaultFile.repoSha, vaultFile.sha));
    }),
  );
  const renames = new Set<number>();
  plugin.registerEvent(
    app.vault.on("rename", (file, oldPath) => {
      if (typeof oldPath === "string") {
        deps.ownLinks?.moved(oldPath, file.path);
        if (dirtyPaths.delete(oldPath)) dirtyPaths.add(file.path);
        if (LISTED_FILE.test(file.path) || LISTED_FILE.test(oldPath)) status.noteRenamed(oldPath, file.path);
      }
      watch(file, typeof oldPath === "string" ? oldPath : undefined);
      if (LISTED_FILE.test(file.path) || underMappingFolder(deps.settings(), file.path) === null) return;
      const timer = window.setTimeout(() => {
        renames.delete(timer);
        attachmentRenamed(
          { resolved: () => app.metadataCache.resolvedLinks, isLive: (path) => deps.isLive(path), live: (path) => liveFiles.joined(path), local: (path) => deps.touchNote?.(path) },
          file.path,
        );
      }, RENAME_LOOKS_AFTER_MS);
      renames.add(timer);
    }),
  );
  plugin.register(() => renames.forEach((timer) => window.clearTimeout(timer)));
  plugin.registerEvent(
    app.vault.on("modify", (file) => {
      if (isOwnWrite(file.path) && dirtyPaths.delete(file.path)) status.noteLocalEdit();
      snapshotDraft(file);
      watch(file);
      githubText.changed(file.path);
      if (offline()) status.noteLocalEdit();
    }),
  );
  plugin.registerEvent(
    app.vault.on("delete", (file) => {
      deps.ownLinks?.forget(file.path);
      if (file instanceof TFile) model.noteGone(file.path, file.stat);
      if (dirtyPaths.delete(file.path)) status.noteLocalEdit();
      watch(file);
    }),
  );
  const signals = deps.signals ?? pageSignals(plugin, deps.live);
  const watcher = new Watch({ signals, moved: () => placed().mirror.moved(), live: () => deps.live?.() === true, look: () => lookSoon("poll"), stay: () => deps.stayOn?.() === true });
  const unquiet = (): void => watcher.unquiet();
  plugin.register(
    model.onLooked((looked) => {
      const open = looked === null ? activePath() : null;
      if (open !== null) githubText.read(open);
      const changed = reconcileLookedDirtyPaths({
        looked,
        dirtyPaths,
        forgottenOnSwitch,
        hasRow: (path) => Boolean(model.row(path)),
        liveText,
        isRemoteDeleted: (path) => deps.isRemoteDeleted?.(path) === true,
        matchesCleanFile,
        isCandidatePath: (path) => /\.md$/i.test(path) && mapped(path) !== null && !isFreshUntitled(plugin, path),
        openEditors: () => {
          const editors = new Map<string, string>();
          app.workspace.iterateAllLeaves((leaf) => {
            const view = leaf.view as { file?: { path?: string } | null; editor?: { getValue?: () => string } } | null;
            const path = view?.file?.path;
            if (!path || editors.has(path) || typeof view?.editor?.getValue !== "function") return;
            editors.set(path, view.editor.getValue());
          });
          return editors;
        },
      });
      if (changed) status.noteLocalEdit();
      watcher.looked(watchSignature(looked));
    }),
  );
  let lastResumedAt = Number.NEGATIVE_INFINITY;
  const resumed = (): void => {
    if (appHidden()) return;
    unquiet();
    if (onReturnFromUpgrade() === "idle") lookSoon("user");
    const now = Date.now();
    if (now - lastResumedAt < RESUME_FLOOR_MS) return;
    lastResumedAt = now;
    sitePreview.wake();
    void model.refreshPresence();
    const currentState = model.state();
    if (currentState.phase !== "rate-limited" || (currentState.rateLimitedUntil ?? 0) <= now) status.reviewsChanged();
  };
  watchWindows(plugin, (win, on) => {
    on(win.document, "visibilitychange", () => {
      if (appHidden()) current?.cache.flush();
      else resumed();
    });
    on(win, "focus", resumed);
    on(win, "beforeunload", () => current?.cache.flush());
    on(win, "pagehide", () => current?.cache.flush());
  });
  const first = window.setTimeout(() => plugin.registerInterval(window.setInterval(() => void watcher.tick(), CHECK_EVERY_MS)), clientPollOffset(CHECK_EVERY_MS));
  plugin.register(() => window.clearTimeout(first));
  plugin.register(() => clearLookTimer());
  plugin.register(() => current?.cache.flush());
  plugin.register(() => flows.dispose());
  plugin.register(() => model.dispose());
  const reviewEvents = new ReviewEvents();
  const reaction = createPollGateFor(restingSignals(signals, () => deps.stayOn?.() === true)).reaction(({ expireReviews }) => {
    if (expireReviews) {
      model.expireReviews(reviewEvents.named(Date.now()));
      status.reviewsChanged();
    }
    unquiet();
    lookSoon("poll");
  });
  plugin.register(reaction.start());
  let heardEvents = 0;
  plugin.liveEventsReaction = () => ({ heard: heardEvents, pending: reaction.pending });
  if (deps.onAuth) {
    plugin.register(
      deps.onAuth((event) => {
        if (event.kind === "signed_out" || (event.kind === "signed_in" && event.over)) review.invalidateDetails();
      }),
    );
  }
  app.workspace.onLayoutReady(() => { unquiet(); void model.refresh(); });
  const discardAll = (): Promise<void> => flows.discardAll(() => lookBeforeDiscard(model, settleText, DISCARD.busy));
  plugin.addCommand({
    id: "discard-all", name: DISCARD.command, icon: "rotate-ccw", aliases: ["revert", "reset", "undo changes"],
    checkCallback: (checking) => {
      if (model.state().busy || flows.claimed(DISCARD_CLAIM)) return false;
      if (!checking) void discardAll();
      return true;
    },
  });
  addBringNoteCommand(plugin, () => model.missingFiles().map((file) => file.path), (path) => void copyListed(model, deps, [path]));
  const sentBase = (path: string, doc: DocumentRef, since?: number, signal?: AbortSignal): Promise<string | null> | null =>
    sentBaseFor(
      {
        sentText,
        heldCommits,
        cacheEntry: (one, targetRepo) => {
          if (repo() !== targetRepo) return null;
          const entry = placed().cache.get(one);
          return entry?.sent ? { sha: entry.sent, to: (entry.sentTo as ReviewKey | undefined) ?? null, commit: entry.sentCommit, at: entry.sentAt } : null;
        },
        review,
        gitBlob: deps.gitBlob,
        publishedBranch: noteBranch,
        forget: (one) => {
          if (repo() !== doc.repo) return;
          flows.forgetSent(one);
          model.learnSent(one, null);
        },
      },
      path,
      doc,
      since,
      signal,
    );

  return {
    model,
    flows,
    review,
    panelOffer: { drawn: status.offerDrawn, subscribe: status.onOfferDrawn },
    liveFiles,
    sentBase,
    noteUpgradeOpened,
    attachments: () => placed().attachments,
    prepareSwitch: async () => {
      if (!current) return;
      const openPaths: string[] = [];
      app.workspace.iterateAllLeaves((leaf) => {
        const path = (leaf.view as { file?: { path?: string } | null } | undefined)?.file?.path;
        if (typeof path === "string" && path !== "") openPaths.push(path);
      });
      await prepareSwitchCache({
        cache: current.cache,
        dirtyPaths,
        openPaths,
        liveText,
        getFile: (path) => app.vault.getFileByPath(path),
        readText: (file) => app.vault.read(file),
        readBinary: (file) => app.vault.readBinary(file),
        listFiles: () =>
          app.vault.getFiles().map((file) => {
            const stat = (file as { stat?: { mtime?: unknown; size?: unknown } }).stat;
            return { path: file.path, mtime: typeof stat?.mtime === "number" ? stat.mtime : 0, size: typeof stat?.size === "number" ? stat.size : 0 };
          }),
        settleText,
      });
    },
    settingsChanged: () => {
      review.invalidateDetails();
      void model.refreshPresence(true);
      if (placeKey() === lookedAt) {
        model.redraw();
        return;
      }
      lookedAt = placeKey();
      clearLookTimer();
      firstUserEventAt = null;
      void model.refresh();
    },
    subscribe: (listener) => {
      const stops = [model.subscribe(listener), status.subscribe(listener)];
      return () => stops.forEach((stop) => stop());
    },
    live: {
      heard: (event) => {
        if (event.kind === "presence") return void model.refreshPresence();
        reviewEvents.heard(event, Date.now());
        heardEvents += 1;
        reaction.heard(event);
      },
      catchUp: (first = false) => {
        reaction.catchUp(first);
        if (first) return;
        void model.refreshPresence(true);
        status.reviewsChanged();
      },
    },
    contents: (view) =>
      model.state().phase === "rate-limited" && model.vault() === null
        ? {}
        : { status: <StatusPanelTab controller={status} view={view ?? null} actions={actions} /> },
    badges: () => ({ comments: { open: 0 } }),
    stayBlocked: () => staySwitchBlocked(model.state().operations),
    stepActive: status.stepActive,
    rateLimit: () => {
      const state = model.state();
      return state.phase === "rate-limited" ? { retryAfterMs: state.retryAfterMs ?? null, until: state.rateLimitedUntil ?? null, by: state.limitedBy ?? "github", checkedAt: state.limitedCheckedAt ?? null, tryAgain: () => model.refresh({ fresh: true }) } : null;
    },
  };
}
