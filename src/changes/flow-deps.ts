import type { Attachment } from "./attachment-memory";
import type { BlobsAnswer } from "../auth/git-copy";
import type { GuardedVault } from "../disk/guarded-vault";
import type { NotePhase, NoteStatus } from "../status";
import type { Budget } from "../disk/diff";
import type { Shown } from "../disk/regions";
import type { ReviewRequest } from "../editor/services";
import type { DocumentRef } from "../mapping";
import type { NoticeHandle } from "../notices";
import type { BranchFile, MainFile } from "../auth/git-copy";
import type { Reviewer, ReviewApi } from "../review/review-api";
import type { ChangesContext } from "../review/words";
import type { PlanLimitDetail, PublishLimitDetail } from "../shared/review-flow";
import type { OwnRestarts } from "../room/own-restarts";
import type { RoomWatch } from "../room/room-seen";
import type { ConfirmQuestion } from "../shared/status-panel";
import type { ChangesModel } from "./model";
import type { SentRecord } from "./sent-memory";
import type { ConflictResolvedMeta } from "../stay/own-blobs";
import type { OfflineLocalRenamePort } from "../connect/offline-local-rename";

export interface Point {
  icon: string;
  text: string;
  details?: readonly string[];
}

export interface DialogWords {
  description?: string;
  points?: readonly Point[];
  note?: string;
}

export function dialogText({ description, points, note }: DialogWords): string {
  return [description, ...(points ?? []).map(({ text }) => (/[.?!…]$/.test(text) ? text : `${text}.`)), note].filter(Boolean).join(" ");
}

export interface UpdatePort {
  due(): boolean;
  ask(step: "submit" | "publish"): Promise<boolean>;
  insist(message: string): Promise<void>;
}

export interface Dialogs {
  update?: UpdatePort;
  confirm(options: { title: string; confirmLabel: string; cancelLabel?: string; destructive?: boolean; signal?: AbortSignal } & DialogWords): Promise<boolean>;
  choose(options: { title: string; confirmLabel: string; cancelLabel: string } & DialogWords): Promise<boolean | null>;
  alert(options: { title: string; href?: string | null; hrefLabel?: string } & DialogWords): Promise<void>;
  publishLimit?(options: { detail: PublishLimitDetail; waitingReviews?: number }): Promise<void>;
  planLimit?(options: { detail: PlanLimitDetail }): Promise<void>;
  toast(title: string, description?: string): void;
  choices?(question: ConfirmQuestion): Promise<string>;
  toastWithAction?(title: string, description: string | undefined, label: string, run: () => void): void;
  askNote(options: { title: string; description: string; label: string; placeholder: string; confirmLabel: string; required: string; signal?: AbortSignal }): Promise<string | null>;
  pickReviewer(candidates: readonly Reviewer[], description: string, options?: { title?: string; actionLabel?: string }): Promise<Reviewer | null>;
}

export interface AttachmentQuery {
  onlyMine?: boolean;
  baselines?: readonly string[];
  branch?: string | null;
}

export interface FlowDeps {
  review: ReviewApi;
  model: ChangesModel;
  dialogs: Dialogs;
  readText(path: string): Promise<string | null>;
  writeText(path: string, text: string, expected: string, refused?: () => boolean): Promise<boolean | string>;
  vault: GuardedVault;
  fileAt?(path: string): object | null;
  phaseOf(path: string): NotePhase;
  statusOf?(path: string): NoteStatus | null;
  isRemoteDeleted?(path: string): boolean;
  clearRemoteDeleted?(path: string, options?: { keepCreateOver?: boolean }): void;
  noteDeletedAt?(path: string, at: number): void;
  wasDeleted?(doc: DocumentRef): Promise<{ deletedAt: number } | null | "unknown">;
  stayOn?(): boolean;
  hasRoomBase(path: string): boolean;
  othersHere(path: string): number;
  ownRestarts: Pick<OwnRestarts, "expect" | "sent" | "done">;
  keepBase(path: string, doc: DocumentRef, raw: string): () => void;
  deletesForGood(): boolean;
  gitCopy(doc: DocumentRef): Promise<string | null>;
  gitFile(doc: DocumentRef): Promise<MainFile>;
  renamedTo?(doc: DocumentRef): Promise<{ path: string } | null | "unknown">;
  gitBlobs?(repo: string, commit: string | null, files: ReadonlyArray<{ sha: string; path: string }>, byBlob?: boolean): Promise<BlobsAnswer>;
  branchFile(doc: DocumentRef, branch: string): Promise<BranchFile>;
  baseText(path: string): string | null;
  sentCommit?(path: string): string | undefined;
  sentText?: Map<string, SentRecord>;
  now?: () => number;
  pause?(ms: number): Promise<void>;
  gitBlob(doc: DocumentRef, sha: string): Promise<string | null>;
  chooseWhatToKeep(request: ReviewRequest): Promise<string | null>;
  attachments(path: string, query?: AttachmentQuery): Promise<Attachment[]>;
  attachmentAgreed?(repoPath: string, sha: string): void;
  bringFor?(path: string, text: string): Promise<void>;
  attachmentHeld?(repoPath: string, sha: string): boolean;
  attachmentTold?(path: string, words: readonly string[]): void;
  attachmentProblems?(path: string, problems: ReadonlyArray<{ name: string; why: string }>): void;
  documentFor(path: string): DocumentRef | null;
  signedIn?(): boolean;
  viewerLogin(): string;
  candidates(doc: DocumentRef): Promise<Reviewer[]>;
  openComments?(path: string): number;
  showChanges(shown: Shown[], context: ChangesContext): void;
  stopped?(path: string): void;
  deleted?(path: string, at: number): void;
  deletedAt?(path: string): number | null;
  approvedCreateOver?(path: string): number | null;
  restored?(path: string): void;
  conflictResolved?(path: string, head?: string, settled?: ConflictResolvedMeta & { resolvedText?: string }): void;
  chose?(doc: DocumentRef, mine: string, resolved: string): () => void;
  publishedBranch: (repo: string) => string;
  budget?: () => Budget;
  deleteCloseDelayMs?: number;
  scheduleTimer?: (fn: () => void, ms: number) => () => void;
  notifyDeleteWithUndo?: (message: string, label: string, run: () => void) => NoticeHandle;
  showProgress?: (message: string) => { set(message: string): void; hide(): void };
  keepRoom?: (doc: DocumentRef) => void;
  watchRoom?: (doc: DocumentRef) => RoomWatch;
  settleText?: (path: string) => Promise<void>;
  liveText?: (path: string) => string | null;
  openNote?: (path: string) => void;
  onSavedHeld?: (path: string) => void;
  isPausedOffline?: (path: string) => boolean;
  offlineLocalRenames?: OfflineLocalRenamePort;
  activePath?: () => string | null;
  onActivePathChange?: (listener: (path: string | null) => void) => () => void;
}
