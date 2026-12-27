import type { NoticeHandle } from "../notices";
import type { Shown } from "../disk/regions";
import type { GuardedVault } from "../disk/guarded-vault";
import type { NewFilePermit } from "./rename-verdicts";
import type { BranchFile, MainFile, RenamedTarget } from "../auth/git-copy";
import type { HashAlgorithm } from "../changes/blob-sha";
import type { AutoCommit, AutoCommitOutcome } from "../changes/flow-helpers";
import type { Draft, StayDrafts } from "./draft-state";
import type { DraftTextBatchResult } from "./draft-batch";
import type { End, ReviewEndsResult } from "./ends";
import type { LiveGate } from "./live-gate";
import type { ChangeRow } from "../changes/model";
import type { CopyInFile, CopyInResult } from "../changes/copy-in";
import type { ReviewRequest } from "../editor/services";
import type { DocumentRef } from "../mapping";
import type { PauseCause } from "../shared/review-flow";
import type { NotePhase, NoteStatus } from "../status";
import type { GitObservation } from "./git-watch";
import type { StayGitMark } from "./state";

export type StayVault = Omit<GuardedVault, "create"> & { create(path: string, text: string, permit: NewFilePermit): ReturnType<GuardedVault["create"]> };

export type Committed = AutoCommit;
export type { AutoCommitOutcome };

export interface SendHooks {
  memberBranch?: string;
  edit?: true;
  ended?: true;
  policy?: StayDrafts;
  bound?: (path: string) => boolean;
  notWritten(path: string): void;
  during<T>(paths: string[], run: () => Promise<T>, left?: (result: T) => Readonly<Record<string, string>> | null): Promise<T>;
}

export interface Agreement {
  sent: string;
  to: string | null;
  agreed?: string;
  commit?: string;
}

export interface DraftBase {
  base: string;
  main: string;
}

export interface StayPorts {
  copyIn(files: readonly CopyInFile[], isCurrent: () => boolean, skipped?: readonly string[]): Promise<CopyInResult>;
  now(): number;
  enabled(): boolean;
  bound?: (path: string) => boolean;
  liveBases?: () => boolean;
  live?: Pick<LiveGate, "owns" | "roomEnded" | "waiting">;
  discardedInSpecgit?(doc: DocumentRef, prNumber: number | null): Promise<boolean | null>;
  signedIn(): boolean;
  hashAlgorithm?(): HashAlgorithm;
  activePath?(): string | null;
  documentFor(path: string): DocumentRef | null;
  phaseOf(path: string): NotePhase;
  statusOf?(path: string): { phase: NotePhase; why?: NoteStatus["why"] } | undefined;
  isRemoteDeleted?(path: string): boolean;
  markOpenDeleted?(path: string): boolean;
  disconnected(doc: DocumentRef): boolean;
  wasDeletedLocally?(path: string): boolean;
  isDoomedDraft?(path: string): boolean;
  isMoving?(path: string): boolean;
  isRenameCollided?(path: string): boolean;
  renameOutcome?(from: string): Promise<boolean> | null;
  nameHeld?(path: string): boolean;
  movedAway?(path: string): boolean;
  movedTo?(path: string): boolean;
  copied?(from: string, to: string): void;
  followedFrom?(path: string): string | undefined;
  prepareBoilerplate?: () => Promise<void> | void;
  isBoilerplateBlob?: (sha: string) => boolean;
  keptOpenAfterDelete?(path: string, prNumber: number | null): boolean;
  deletesForGood?(): boolean;
  yieldChunk?(): Promise<void>;
  gitFile(doc: DocumentRef): Promise<MainFile>;
  blobTexts?(files: ReadonlyArray<{ doc: DocumentRef; sha: string }>): Promise<Map<string, string>>;
  reviewOf(doc: DocumentRef): Promise<"open" | "none" | "unknown">;
  vault: StayVault;
  baseText(path: string, sha: string | null): string | null;
  blobText(doc: DocumentRef, sha: string): Promise<string | null>;
  recordBase(path: string, doc: DocumentRef, text: string, raw: string): void;
  rebase(path: string, sha: string | null): void;
  landed?(path: string): void;
  chooseWhatToKeep(request: ReviewRequest): Promise<string | null>;
  commit(row: ChangeRow, isCurrent: () => boolean, hooks?: SendHooks): Promise<AutoCommitOutcome>;
  localSentBase?(path: string, doc: DocumentRef, draft: Pick<Draft, "branch" | "prNumber" | "inGroup">): Promise<string | null>;
  retryAttachments?(row: ChangeRow, isCurrent: () => boolean, hooks: SendHooks): Promise<{ result: "done" | "later" | "limited"; writes: number; retryAfterMs?: number; by?: PauseCause }>;
  hidden(): boolean;
  offline(): boolean;
  login(): string;
  policy(): StayDrafts;
  confirmGone?(docs: ReadonlyArray<DocumentRef>): Promise<Map<string, boolean> | null>;
  draftTexts?(files: ReadonlyArray<{ doc: DocumentRef; sha: string }>): Promise<Map<string, string>>;
  draftBatch?(files: ReadonlyArray<{ doc: DocumentRef; sha: string }>): Promise<DraftTextBatchResult>;
  draftFile(doc: DocumentRef, branch: string): Promise<BranchFile>;
  draftBase?(doc: DocumentRef, branch: string): Promise<DraftBase | null>;
  wasDeleted(doc: DocumentRef): Promise<{ deletedAt: number } | null | "unknown">;
  renamedTo?(doc: DocumentRef): Promise<RenamedTarget | null | "unknown">;
  reviewEnd(doc: DocumentRef, group?: boolean, knownPr?: number | null): Promise<End | "unknown">;
  reviewEndDetail?(doc: DocumentRef, group?: boolean, knownPr?: number | null): Promise<{ end: End | "unknown"; closedByMe: boolean }>;
  reviewEnds?(files: ReadonlyArray<{ doc: DocumentRef; number: number; group?: boolean }>): Promise<ReviewEndsResult>;
  agreed(path: string, agreement: Agreement | null): void;
  agreedAs(path: string, agreed: string): void;
  forgetDelete(path: string): void;
  groupsOn(): boolean;
  groupsLocked(): boolean;
  inGroup(path: string): boolean;
  createGroup(rows: ChangeRow[]): Promise<{ outcome: "made" | "limited" | "failed"; writes: number; retryAfterMs?: number; by?: PauseCause }>;
  diagnose(what: string): void;
  aware(): boolean;
  notify(message: string, action?: { label: string; run: () => void }, options?: { lasting?: boolean; pinned?: boolean; onDismiss?: () => void; durationMs?: number }): NoticeHandle | void;
  holdsChanged?(): void;
  choice?(path: string, choice: { words: string; label: string; run: () => void | Promise<unknown> } | null): void;
  onDraftResolved?(path: string): void;
  resolved?(path: string, landing: { head: string }): void;
  heldDeletes?(offer: { count: number; move: () => void | Promise<unknown> } | null): void;
  awareLine?(about: { added: number }): void;
  seeChanges?(shown: Shown[]): void;
  attachmentRow?(path: string, words: string | null): void;
  bringFor?(path: string, text: string): Promise<void>;
  bringAttachments?(doc: DocumentRef, branch: string, notePath: string, text: string, said: (words: string | null) => void, options?: { replace?: boolean }): Promise<void>;
  openStatus?(): void;
  bannerShows?(path: string): boolean;
  pauseLiveForChoice?(path: string, doc: DocumentRef): Promise<{ resume: () => void } | null>;
  settleReview(path: string): Promise<unknown>;
  lookAgain(): void;
  wakePromptly?(delayMs?: number): void;
  personBusy(): boolean;
  later(fn: () => void, ms: number): () => void;
  git?: {
    checkSince(saved: StayGitMark | undefined): Promise<GitObservation>;
    poll(): Promise<GitObservation>;
  };
}

export interface Said {
  updated: string[];
  merged: string[];
  created: string[];
  moved: Array<{ from: string; to: string }>;
  trashed: string[];
  trashedSpecgit: string[];
  came: Array<{ path: string; shown: Shown[] }>;
  matched?: true;
}
