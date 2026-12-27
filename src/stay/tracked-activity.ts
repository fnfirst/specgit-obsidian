import type { AttachmentFile, BlobsAnswer, BranchFile, MainFile, RenamedTarget } from "../auth/git-copy";
import { noteBranch } from "../auth/note-branch";
import type { AttachmentMemory } from "../changes/attachment-memory";
import type { BroughtDraft, BroughtNewer } from "../changes/bring-in";
import type { CopyInFile, CopyInResult } from "../changes/copy-in";
import type { CopyProgress } from "../changes/copy-tally";
import type { Dialogs } from "../changes/flow-deps";
import type { ChangesFlows } from "../changes/flows";
import type { ChangesModel } from "../changes/model";
import type { Connections } from "../connect/connections";
import type { BaseWriters } from "../base-live/writers";
import type { BaseStore } from "../disk/bases";
import type { GuardedVaultOptions } from "../disk/guarded-vault";
import type { ReviewRequest } from "../editor/services";
import type { DocumentRef } from "../mapping";
import type { ReviewApi } from "../review/review-api";
import type { Settings } from "../settings";
import type { StatusBoard } from "../status";
import { Activity, ACTIVITY } from "./activity";
import type { Draft, StayDrafts } from "./draft-state";
import type { ConflictResolvedMeta } from "./own-blobs";
import type { Gated } from "./tie";
import type { DraftBase } from "./types";

export interface StayDeps {
  settings: () => Settings;
  setStayConnected: (on: boolean) => Promise<void>;
  model: ChangesModel;
  flows: ChangesFlows;
  review: Pick<ReviewApi, "status"> & Partial<Pick<ReviewApi, "details" | "mergePreview">>;
  status: StatusBoard;
  connections: Connections;
  bases: BaseStore;
  gitFile: (doc: DocumentRef, at?: string) => Promise<MainFile>;
  wasDeleted: (doc: DocumentRef) => Promise<{ deletedAt: number } | null | "unknown">;
  renamedTo?: (doc: DocumentRef) => Promise<RenamedTarget | null | "unknown">;
  gitBlobs?: (repo: string, commit: string, files: ReadonlyArray<{ sha: string; path: string }>) => Promise<BlobsAnswer>;
  gitExist?: (repo: string, paths: ReadonlyArray<string>) => Promise<{ kind: "answered"; files: Map<string, boolean> } | { kind: "missing" } | { kind: "outage" }>;
  gitBlobsByOid?: (repo: string, files: ReadonlyArray<{ sha: string; path: string }>) => Promise<BlobsAnswer>;
  gitAttachment?: (repo: string, at: string, path: string, options?: { ifNoneMatch?: string }) => Promise<AttachmentFile>;
  gitFindAttachment?: (repo: string, branch: string, notePath: string, embed: string) => Promise<AttachmentFile>;
  listing?: (repo: string) => Promise<{ commit: string | null; files: ReadonlyMap<string, string> } | null>;
  gitBlob: (doc: DocumentRef, sha: string) => Promise<string | null>;
  attachmentMemory?: () => AttachmentMemory;
  openStatus?: () => void;
  vaultPath: (path: string) => string;
  branchFile: (doc: DocumentRef, branch: string) => Promise<BranchFile>;
  signedIn: () => boolean;
  login: () => string;
  chooseWhatToKeep: (request: ReviewRequest) => Promise<string | null>;
  dialogs: Dialogs;
  wakePromptly?: (delayMs?: number) => void;
  isRemoteDeleted?: (path: string) => boolean;
  markOpenDeleted?: (path: string) => boolean;
  onDraftResolved?: (path: string) => void;
  switchFenced?: () => boolean;
  baseWriters?: BaseWriters;
}

export interface StayHandle extends Gated {
  readonly baseVault: GuardedVaultOptions;
  settingsChanged(): void;
  switchChanged(): void;
  flush(): void;
  offer(): Promise<void>;
  groupHeld(): Promise<void>;
  isKept(path: string): boolean;
  stopped(path: string): void;
  deletedOnGithub(path: string, at: number): void;
  deletedAt(path: string): number | null;
  restored(path: string): void;
  conflictResolved(path: string, head?: string, settled?: ConflictResolvedMeta): void;
  heldWhy(path: string): string | null;
  caseHeldPaths(): readonly string[];
  isLaunchHeld(path: string): boolean;
  hydratingDraftsCount(): number;
  looked(): boolean;
  copyProgress(): CopyProgress | null;
  isRetiredRenameSource(path: string): boolean;
  renameOutcome(from: string): Promise<boolean> | null;
  renameOwn(from: string, to: string): Promise<"renamed" | "exists" | "gone" | "failed">;
  isPendingInboundRenameTarget(path: string): boolean;
  isPendingInboundMove(path: string): boolean;
  isInboundMovePair(from: string, to: string): boolean;
  isInboundDraftMove(from: string, to: string): boolean;
  pendingMoveSignature(): string;
  clearHoldFor(path: string): void;
  refreshBurstNotice(path?: string): void;
  attachmentProblems(path: string, problems: ReadonlyArray<{ name: string; why: string }>): void;
  touched(path: string): void;
  roomWrote(path: string, text: string | null): void;
  roomAcked(path: string, text: string, pin?: boolean): void;
  hasLocalEdit(path: string, text: string): boolean;
  unchangedCopy(path: string, text: string): boolean;
  heardDraft(repoPath: string, sha?: string): void;
  addToMyNote(path: string): void;
  offered(): readonly string[];
  policyFor(path: string, draft: Pick<Draft, "blob">): StayDrafts;
  addOffered(): void;
  heardReview(branch: string): void;
  bringFor(path: string, text: string): Promise<void>;
  bringInNewer(only?: string): Promise<BroughtNewer>;
  bringInDraft(path: string): Promise<BroughtDraft>;
  copyIn(files: readonly CopyInFile[], skipped?: readonly string[]): Promise<CopyInResult>;
}

export async function readDraftBase(
  mergePreview: NonNullable<StayDeps["review"]["mergePreview"]>,
  doc: DocumentRef,
  branch: string,
): Promise<DraftBase | null> {
  const seen = await mergePreview(doc, branch, noteBranch(doc.repo));
  if (!seen.ok) return null;
  const body = seen.body as { baseSource?: unknown; theirsSource?: unknown } | null;
  if (typeof body?.baseSource !== "string" || body.baseSource === "" || typeof body?.theirsSource !== "string") return null;
  return { base: body.baseSource, main: body.theirsSource };
}

export class TrackedActivity extends Activity {
  private readonly ownUntil = new Map<string, number>();
  private readonly writingDepth = new Map<string, number>();

  constructor(private readonly clock: () => number = Date.now) {
    super(clock);
  }

  override ownWrite(...paths: string[]): void {
    const until = this.clock() + ACTIVITY.ownMs;
    for (const path of paths) this.ownUntil.set(path, until);
    super.ownWrite(...paths);
  }

  override async during<T>(paths: string[], run: () => Promise<T>, left?: (result: T) => Readonly<Record<string, string>> | null): Promise<T> {
    for (const path of paths) this.writingDepth.set(path, (this.writingDepth.get(path) ?? 0) + 1);
    let happened = left === undefined;
    try {
      return await super.during(paths, run, (result) => {
        const shas = left?.(result) ?? null;
        if (left !== undefined) happened = shas !== null;
        return shas;
      });
    } finally {
      const until = this.clock() + ACTIVITY.ownMs;
      for (const path of paths) {
        const next = (this.writingDepth.get(path) ?? 1) - 1;
        if (next > 0) this.writingDepth.set(path, next);
        else this.writingDepth.delete(path);
        if (happened) this.ownUntil.set(path, Math.max(this.ownUntil.get(path) ?? 0, until));
      }
    }
  }

  override notWritten(...paths: string[]): void {
    for (const path of paths) this.ownUntil.delete(path);
    super.notWritten(...paths);
  }

  override clearOwnWrite(path: string): void {
    this.ownUntil.delete(path);
    super.clearOwnWrite(path);
  }

  override isOwnWrite(path: string): boolean {
    if ((this.writingDepth.get(path) ?? 0) > 0) return true;
    const until = this.ownUntil.get(path);
    if (until === undefined) return false;
    if (until > this.clock()) return true;
    this.ownUntil.delete(path);
    return false;
  }
}
