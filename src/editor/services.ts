import type { MainFile } from "../auth/git-copy";
import type { OwnLinks } from "../changes/own-links";
import type { PeerBoard } from "../cursors/reading";
import type { Connections } from "../connect/connections";
import type { BaseStore } from "../disk/bases";
import type { GitBases } from "../disk/git-bases";
import type { Region, Shown } from "../disk/regions";
import type { VaultPort } from "../disk/vault";
import type { DocumentRef } from "../mapping";
import type { OwnRestarts } from "../room/own-restarts";
import type { RoomPool } from "../room/pool";
import type { CanvasMergeResult } from "../shared/canvas/canvas-types";
import type { NoteStatus } from "../status";
import type { RemoteBranchEvent, RemoteBranchState } from "./resume-branch";

export type ReviewFormat = "note" | "canvas" | "base";

export type Settle = null | { regions: Region[] } | { error: string };

export type ReviewSide = "live" | "github" | { teammate: string; submitted?: true };

export type ReviewPayload =
  | { kind: "text"; regions: Region[]; format: ReviewFormat; fromBase: boolean; merged?: Shown[] }
  | { kind: "canvas"; result: CanvasMergeResult; fromBase: boolean };

interface ReviewRequestBase {
  name: string;
  path?: string;
  other?: ReviewSide;
  signal: AbortSignal;
}

export type TextReviewRequest = ReviewRequestBase & {
  kind: "text";
  regions: Region[];
  format?: ReviewFormat;
  fromBase: boolean;
  merged?: Shown[];
  settle?: () => Settle;
};

export type LiveReviewRequest = TextReviewRequest & { settle: () => Settle };

export type CanvasReviewRequest = ReviewRequestBase & {
  kind: "canvas";
  result: CanvasMergeResult;
  fromBase: boolean;
};

export type ReviewRequest = TextReviewRequest | CanvasReviewRequest;

export const REVIEW_BLOCKED: unique symbol = Symbol("review-blocked");

export interface EditorServices {
  reading?: PeerBoard;
  documentFor(path: string): DocumentRef | null;
  onMapping(listener: () => void): () => void;
  rooms: RoomPool;
  connections: Connections;
  report(path: string, status: NoteStatus | null): void;
  notify(message: string, path?: string): void;
  notifyActions?(message: string, actions: ReadonlyArray<{ label: string; run: () => void }>, path?: string, lasting?: boolean, onDismiss?: () => void): { shown(): boolean; hide(): void } | void;
  closeNote?(path: string): void;
  review(request: LiveReviewRequest): Promise<string | null | typeof REVIEW_BLOCKED>;
  isModalBusy?(path: string): boolean;
  isPathSettling?(path: string): boolean;
  onOperationsChange?(listener: () => void): () => void;
  cameIn(path: string, shown: Shown[] | null, words?: string, naming?: boolean): ((words: string, draftBy?: string | null) => void) | void;
  draftBy?(path: string): Promise<string | null>;
  vault: VaultPort;
  bases: BaseStore;
  gitBases: Pick<GitBases, "opened" | "underway">;
  isLocalOnlyNew?(path: string): boolean;
  isNameHeld?(path: string): boolean;
  canTypeWhileJoining?(path: string, emptyDoc?: boolean): boolean;
  onLayout?(listener: () => void): () => void;
  mainMoved?(path: string): boolean;
  ownRestarts: Pick<OwnRestarts, "pending" | "own" | "settle">;
  ownLinks?: Pick<OwnLinks, "added" | "moved" | "forget">;
  joined?(path: string): void;
  roomWrote?(path: string, text: string | null): void;
  roomAcked?(path: string, text: string, pin?: boolean): void;
  hasLocalEdit?(path: string, text: string): boolean;
  unchangedCopy?(path: string, text: string): boolean;
  sentBase?(path: string, doc: DocumentRef, since?: number, signal?: AbortSignal): Promise<string | null> | null;
  gitCopy(doc: DocumentRef, signal?: AbortSignal): Promise<string | null>;
  gitFile?(doc: DocumentRef, signal?: AbortSignal): Promise<MainFile>;
  stayOn?(): boolean;
  isPickerFenced?(): boolean;
  isSwitchFenced?(): boolean;
  signedIn?(): boolean;
  isVisible?(path: string): boolean | null;
  onVisibilityChange?(listener: () => void): () => void;
  onBackgroundPark?(doc: DocumentRef): void;
  remoteBranchState?(path: string, doc: DocumentRef, signal?: AbortSignal, savedSha?: string): Promise<RemoteBranchState | null>;
  clearRemoteRewritten?(doc: DocumentRef): void;
  forgetRemoteChoice?(doc: DocumentRef): void;
  onRemoteBranchEvent?(listener: (event: RemoteBranchEvent) => void): () => void;
  saveResolved?(path: string, doc: DocumentRef, text: string): Promise<void> | void;
  writeResolved?(path: string, text: string): Promise<void> | void;
  hasConflictChoice?(path: string): boolean;
  onConflictChoice?(listener: () => void): () => void;
  onConflictResolved?(listener: (path: string, text?: string, base?: string | null) => void): () => void;
  onDeleted?(path: string, text: string, info?: { typed?: boolean; edited?: boolean; deletedAt?: number }): void;
  isRemoteDeleted?(path: string, text: string): boolean;
  onDeletedCleared?(listener: (path: string) => void): () => void;
  onMarkDeleted?(listener: (path: string) => boolean): () => void;
  isRetiredPublished?(path: string): boolean;
  isKnownPublished?(path: string): boolean;
  renameOutcome?(from: string): Promise<boolean> | null;
  openStatus?(): void;
}
