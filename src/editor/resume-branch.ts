import type { BranchFile } from "../auth/git-copy";
import { Budget, withoutFinalBreaks } from "../disk/diff";
import { stripBom, toLf } from "../disk/line-endings";
import { mergeRegions, twoWayRegions } from "../disk/merge";
import { both, conflictsIn, isConflict, type Region, theirsStanding } from "../disk/regions";
import { noteRegions } from "../disk/structured-merge";
import { type DocumentRef, docKey } from "../mapping";
import { ROOM_BEHIND } from "../review/codes";
import { isLostAnswer } from "../shared/review-flow";
import { DRAFT_SAID } from "../stay/words";

export interface RemoteReviewStatus {
  readonly reviewBranch: string | null;
  readonly saver?: { readonly state: string; readonly reason?: string | null } | null;
}

const REMOTE_MERGE_MS = 400;

export interface RemoteBranchState {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly fileSha: string | null;
  readonly text: string | null;
  readonly saverBehind: boolean;
  readonly rewritten: boolean;
  readonly pushedOver?: boolean;
  readonly unreadable?: boolean;
  readonly chose?: { readonly mine: string };
  readonly withLive?: true;
  readonly besides?: { readonly sha: string; readonly text: string | null };
}

export interface RemoteBranchEvent {
  readonly path?: string;
  readonly branch?: string;
  readonly sha?: string;
  readonly rewritten?: boolean;
}

export type RemoteBranchOutcome =
  | { kind: "none" }
  | { kind: "behind" }
  | { kind: "apart" }
  | { kind: "take-remote"; text: string; notifyUpdated: boolean }
  | { kind: "merged"; text: string; base: string; remoteBranch: string | null }
  | {
      kind: "review";
      regions: Region[];
      fromBase: boolean;
      snapshot: { mine: string; theirs: string };
      base: string | null;
      other: "github";
      withLive?: true;
      remoteBranch: string | null;
    };

interface ChoiceRefusedOptions {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly retryScheduled?: boolean;
  readonly retryMode?: "online" | "backoff";
}

export class ChoiceRefused extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly retryScheduled?: boolean;
  readonly retryMode?: "online" | "backoff";

  constructor(message: string, readonly code: string | null, options: ChoiceRefusedOptions = {}) {
    super(message);
    this.name = "ChoiceRefused";
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.retryScheduled !== undefined) this.retryScheduled = options.retryScheduled;
    if (options.retryMode !== undefined) this.retryMode = options.retryMode;
  }
}

export const movedMeanwhile = (error: unknown): boolean => error instanceof ChoiceRefused && error.code === ROOM_BEHIND;

const TRANSIENT_CHOICE_CODES = new Set(["rate_limited", "github_error", "github_unavailable", "unavailable", "timeout"]);

export function isOfflineChoiceError(error: unknown): boolean {
  if (error instanceof ChoiceRefused) return error.code === "network";
  if (isLostAnswer(error)) return true;
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "network";
}

export function isTransientChoiceError(error: unknown): boolean {
  if (isOfflineChoiceError(error) || movedMeanwhile(error)) return false;
  if (typeof error !== "object" || error === null) return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  if (code === "rate_limited" || code === "timeout") return true;
  if (typeof status === "number") {
    if (status === 408 || status === 429) return true;
    if (status >= 500 && status !== 501) return true;
    if (status >= 400 && status < 500) return false;
  }
  return typeof code === "string" && TRANSIENT_CHOICE_CODES.has(code);
}

export function choiceFailureNotice(error: unknown, name: string): string {
  if (movedMeanwhile(error)) return DRAFT_SAID.notApplied(name);
  if (error instanceof ChoiceRefused && error.retryScheduled === true) {
    if (error.retryMode === "online") return DRAFT_SAID.choiceWaitingOnline(name);
    if (error.retryMode === "backoff") return DRAFT_SAID.choiceWaitingRetry(name);
    if (isOfflineChoiceError(error)) return DRAFT_SAID.choiceWaitingOnline(name);
    if (isTransientChoiceError(error)) return DRAFT_SAID.choiceWaitingRetry(name);
  }
  return DRAFT_SAID.choiceNotSaved(name);
}

const sameText = (a: string, b: string): boolean => withoutFinalBreaks(a) === withoutFinalBreaks(b);

export function remoteBesideRoom(input: { roomText: string; base: string | null; remote: RemoteBranchState; roomBaseSha: string | null; roomSaved: boolean }): RemoteBranchState | null | "read again" {
  const { roomText, base, remote, roomBaseSha, roomSaved } = input;
  if (remote.text === null || remote.saverBehind || remote.rewritten || remote.chose !== undefined) return remote;
  const draft = toLf(remote.text);
  if (sameText(draft, roomText)) return remote;
  if (roomBaseSha !== null) {
    if (roomBaseSha === remote.fileSha) return null;
    if (remote.besides?.sha !== roomBaseSha) return "read again";
    if (roomSaved || (base !== null && sameText(base, roomText))) return remote;
  }
  const from = remote.besides?.text ?? base;
  if (from === null || sameText(from, roomText)) return remote;
  const together = mergeRegions(from, draft, roomText, new Budget(REMOTE_MERGE_MS)).map((region) => (isConflict(region) ? both(region) : region.text)).join("");
  return sameText(together, roomText) ? null : { ...remote, text: together, withLive: true };
}

export function reconcileRemoteBranch(input: {
  editor: string;
  roomText: string;
  base: string | null;
  remote: RemoteBranchState;
  locallyEdited: boolean;
  readOnly: boolean;
  fromLive?: boolean;
}): RemoteBranchOutcome {
  const { editor, roomText, base, remote, locallyEdited, readOnly, fromLive = false } = input;
  if (remote.unreadable) return remote.saverBehind ? { kind: "behind" } : { kind: "none" };
  const remoteText = remote.text === null ? null : toLf(remote.text);
  if (remoteText !== null && remote.chose !== undefined && !readOnly && !sameText(remoteText, roomText) && sameText(editor, remote.chose.mine) && sameText(roomText, remote.chose.mine)) {
    return { kind: "take-remote", text: remoteText, notifyUpdated: false };
  }
  if (fromLive && !remote.rewritten && !remote.saverBehind) return { kind: "none" };
  if (remoteText !== null) {
    const moved = !sameText(remoteText, roomText) || remote.rewritten || (remote.saverBehind && !sameText(editor, remoteText));
    if (moved) {
      if (sameText(editor, remoteText)) {
        if (!sameText(roomText, remoteText)) return readOnly ? { kind: "behind" } : { kind: "take-remote", text: remoteText, notifyUpdated: false };
        return remote.saverBehind ? { kind: "behind" } : { kind: "none" };
      }
      const matchesBase = base !== null && sameText(editor, base);
      const matchesRoom = sameText(editor, roomText) && (base !== null ? sameText(base, roomText) : !remote.saverBehind);
      const localUnchanged = !locallyEdited && (matchesBase || matchesRoom);
      const heldRewrite = remote.rewritten && remote.saverBehind;
      if (localUnchanged && !heldRewrite) {
        return { kind: "take-remote", text: remoteText, notifyUpdated: remote.rewritten || fromLive };
      }
      if (readOnly) return { kind: "apart" };
      if (remote.rewritten || base === null) {
        return {
          kind: "review",
          regions: twoWayRegions(editor, remoteText, new Budget(REMOTE_MERGE_MS)),
          fromBase: false,
          snapshot: { mine: editor, theirs: remoteText },
          base: null,
          other: "github",
          ...(remote.withLive ? { withLive: true } : {}),
          remoteBranch: remote.branch,
        };
      }
      const merged = noteRegions(base, editor, remoteText, new Budget(REMOTE_MERGE_MS));
      if (merged !== null && conflictsIn(merged) === 0) {
        return { kind: "merged", text: theirsStanding(merged), base, remoteBranch: remote.branch };
      }
      return {
        kind: "review",
        regions: merged ?? twoWayRegions(editor, remoteText, new Budget(REMOTE_MERGE_MS)),
        fromBase: merged !== null,
        snapshot: { mine: editor, theirs: remoteText },
        base: merged !== null ? base : null,
        other: "github",
        ...(remote.withLive ? { withLive: true } : {}),
        remoteBranch: remote.branch,
      };
    }
  }
  return remote.saverBehind ? { kind: "behind" } : { kind: "none" };
}

export function choiceUsedUp(remote: RemoteBranchState, roomText: string, outcome: RemoteBranchOutcome): boolean {
  if (remote.chose === undefined) return false;
  if (outcome.kind === "merged" || outcome.kind === "review") return true;
  return remote.text !== null && sameText(toLf(remote.text), roomText);
}

export interface RemoteBranchTrackerDeps {
  reviewStatus(doc: DocumentRef, signal?: AbortSignal): Promise<RemoteReviewStatus | null>;
  readBranchFile(doc: DocumentRef, branch: string, signal?: AbortSignal): Promise<BranchFile>;
  readBlob?(doc: DocumentRef, sha: string, signal?: AbortSignal): Promise<string | null>;
}

export class RemoteBranchTracker {
  private readonly known = new Map<string, { branch: string | null; sha: string | null }>();
  private readonly rewrittenKeys = new Set<string>();
  private readonly branchToKey = new Map<string, string>();
  private readonly chosen = new Map<string, { mine: string; resolved: string }>();
  private readonly listeners = new Set<(event: RemoteBranchEvent) => void>();

  constructor(private readonly deps: RemoteBranchTrackerDeps) {}

  subscribe(listener: (event: RemoteBranchEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  emit(event: RemoteBranchEvent, doc: DocumentRef | null = null): void {
    const key = doc ? docKey(doc) : event.branch ? (this.branchToKey.get(event.branch) ?? null) : null;
    if (key && event.rewritten === true) {
      this.rewrittenKeys.add(key);
    }
    for (const listener of [...this.listeners]) listener(event);
  }

  knownSha(doc: DocumentRef): string | null {
    return this.known.get(docKey(doc))?.sha ?? null;
  }

  clearRewritten(doc: DocumentRef): void {
    this.rewrittenKeys.delete(docKey(doc));
    this.forgetChoice(doc);
  }

  forgetChoice(doc: DocumentRef): void {
    this.chosen.delete(docKey(doc));
  }

  chose(doc: DocumentRef, mine: string, resolved: string): () => void {
    const key = docKey(doc);
    const entry = { mine: stripBom(toLf(mine)), resolved: stripBom(toLf(resolved)) };
    this.chosen.set(key, entry);
    return () => {
      if (this.chosen.get(key) === entry) this.chosen.delete(key);
    };
  }

  async inspect(doc: DocumentRef, signal?: AbortSignal, savedSha?: string): Promise<RemoteBranchState | null> {
    if (signal?.aborted) return null;
    const status = await this.deps.reviewStatus(doc, signal);
    if (!status || signal?.aborted) return null;
    const saverBehind = status.saver?.state === "waiting" && status.saver.reason === "behind";
    const branch = status.reviewBranch;
    const key = docKey(doc);
    if (branch === null) {
      return saverBehind ? { branch: null, headSha: null, fileSha: null, text: null, saverBehind: true, rewritten: false } : null;
    }
    this.branchToKey.set(branch, key);
    const file = await this.deps.readBranchFile(doc, branch, signal);
    if (signal?.aborted) return null;
    if (file.kind === "unreadable") {
      return { branch, headSha: null, fileSha: null, text: null, saverBehind, rewritten: false, unreadable: true };
    }
    const blob = savedSha === undefined ? null : ((await this.deps.readBlob?.(doc, savedSha, signal)) ?? null);
    if (signal?.aborted) return null;
    const besides = savedSha === undefined ? {} : { besides: { sha: savedSha, text: blob === null ? null : stripBom(toLf(blob)) } };
    const text = file.kind === "file" ? file.text : null;
    const fileSha = file.kind === "file" ? file.sha : null;
    const pushedOver = this.rewrittenKeys.has(key);
    const rewritten = saverBehind || pushedOver;
    this.known.set(key, { branch, sha: fileSha });
    const chose = this.chosen.get(key);
    const choice = chose !== undefined && text !== null && sameText(stripBom(toLf(text)), chose.resolved) ? { chose: { mine: chose.mine } } : {};
    return { branch, headSha: null, fileSha, text, saverBehind, rewritten, ...(pushedOver ? { pushedOver } : {}), ...choice, ...besides };
  }
}
