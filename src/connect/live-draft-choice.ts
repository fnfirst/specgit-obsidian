import type { App } from "obsidian";
import type { MainFile } from "../auth/git-copy";
import type { NoteChoice } from "../changes/awareness";
import type { ChangesModel } from "../changes/model";
import { baseBelongsToRepo, type BaseStore } from "../disk/bases";
import { Budget, withoutFinalBreaks } from "../disk/diff";
import { stripBom, toLf, withBomAndEol } from "../disk/line-endings";
import { buildReviewRequest, mergeFile } from "../disk/structured-merge";
import { ChoiceRefused, isOfflineChoiceError, isTransientChoiceError, type RemoteBranchTracker } from "../editor/resume-branch";
import type { ReviewRequest } from "../editor/services";
import { type DocumentRef, noteName } from "../mapping";
import { device } from "../network/device";
import { ROOM_BEHIND, type ReviewApi, type StepResult } from "../review/review-api";
import { CATCH_UP_HERE } from "../review/words";
import type { OperationHandle } from "../shared/review-flow";
import type { NoteStatus } from "../status";
import { withHandleModalConfirm } from "../status/op-wiring";
import type { ConflictResolvedMeta } from "../stay/own-blobs";
import { CHOOSE_MATCHED, CHOOSE_UNREADABLE } from "../stay/settle-choice";
import { CHOICE_WORDS, DRAFT_SAID } from "../stay/words";
import { ResolvedChoiceRetryQueue } from "./resolved-retry";

interface LiveDraftApp {
  vault: Pick<App["vault"], "getFileByPath" | "read" | "modify">;
  workspace: {
    iterateAllLeaves(callback: (leaf: { view: unknown }) => unknown): void;
  };
}

interface LiveDraftChoicesDeps {
  app: LiveDraftApp;
  documentFor(path: string): DocumentRef | null;
  publishedBranch(repo: string): string;
  stayOn(): boolean;
  bases: Pick<BaseStore, "read">;
  remoteBranch: Pick<RemoteBranchTracker, "inspect" | "knownSha" | "clearRewritten">;
  review: Pick<ReviewApi, "save" | "mergePreview">;
  model: Pick<ChangesModel, "offerChoice" | "learnSent" | "resolved" | "refresh" | "operations"> & {
    state(): { readonly choices: ReadonlyMap<string, NoteChoice> };
  } & Partial<Pick<ChangesModel, "sentTo" | "wasRecentlyClosedDraft">>;
  sentBase(path: string, doc: DocumentRef, since?: number, signal?: AbortSignal): Promise<string | null> | null;
  gitFile(doc: DocumentRef, signal?: AbortSignal): Promise<MainFile>;
  chooseWhatToKeep(request: ReviewRequest): Promise<string | null>;
  notify(message: string, path?: string): void;
  onCloseWhilePending(doc: DocumentRef): void;
  onDropBehind(doc: DocumentRef): void;
  onStayConflictResolved(path: string, head?: string, settled?: ConflictResolvedMeta): void;
  onEditorResolved(path: string, text: string, base: string): void;
}

export async function writeVaultResolved(app: LiveDraftApp, path: string, text: string): Promise<void> {
  const file = app.vault.getFileByPath(path);
  if (!file) return;
  const current = await app.vault.read(file);
  const next = withBomAndEol(text, current);
  if (current !== next) await app.vault.modify(file, next);
}

async function readOpenOrVaultText(app: LiveDraftApp, path: string): Promise<string | null> {
  let live: string | null = null;
  app.workspace.iterateAllLeaves((leaf) => {
    if (live !== null) return;
    const view = leaf.view as { file?: { path: string } | null; editor?: { getValue?: () => string } };
    if (view?.file?.path === path && typeof view.editor?.getValue === "function") {
      try {
        live = view.editor.getValue();
      } catch {
        void 0;
      }
    }
  });
  if (live !== null) return live;
  const file = app.vault.getFileByPath(path);
  return file ? app.vault.read(file).catch(() => null) : null;
}

interface CapturedBase {
  repo: string;
  storedBase: string | null;
}

interface PendingBehind {
  doc: DocumentRef;
  storedBase: string | null;
  token: number;
  timer: number;
}

interface ActiveDraftChoice {
  doc: DocumentRef;
  storedBase: string | null;
  savedFromBase: string | null;
  choice: NoteChoice;
  abort: AbortController | null;
}

type ResolveOutcome =
  | { kind: "resolved"; postFinish: () => void }
  | { kind: "dropped"; postFinish: () => void }
  | { kind: "cleared" }
  | { kind: "pending" };

function parseSaveBody(body: unknown): {
  savedSha: string | null;
  savedPr: `pr:${number}` | null;
  savedCommit: string | undefined;
} {
  const savedBody = body as { contentSha?: unknown; commitSha?: unknown; pr?: { number?: unknown } | null } | null;
  const savedSha = typeof savedBody?.contentSha === "string" && savedBody.contentSha !== "" ? savedBody.contentSha : null;
  const savedPr = typeof savedBody?.pr?.number === "number" && savedBody.pr.number > 0 ? (`pr:${savedBody.pr.number}` as const) : null;
  const savedCommit = typeof savedBody?.commitSha === "string" && savedBody.commitSha !== "" ? savedBody.commitSha : undefined;
  return { savedSha, savedPr, savedCommit };
}

const sameText = (a: string, b: string): boolean => withoutFinalBreaks(a) === withoutFinalBreaks(b);

export class LiveDraftChoices {
  private readonly captured = new Map<string, CapturedBase>();
  private readonly pending = new Map<string, PendingBehind>();
  private readonly pendingRetries = new Map<string, { token: number; timer: number }>();
  private readonly entries = new Map<string, ActiveDraftChoice>();
  private readonly retries: ResolvedChoiceRetryQueue;
  private nextToken = 0;

  constructor(private readonly deps: LiveDraftChoicesDeps) {
    this.retries = new ResolvedChoiceRetryQueue({
      canRetry: (path, doc) => {
        const current = this.deps.documentFor(path);
        if (!current || current.repo !== doc.repo || current.path !== doc.path) return false;
        if (this.deps.model.wasRecentlyClosedDraft?.(path) === true) return false;
        return this.deps.model.operations.conflicts({ kind: "choose", scope: "note", entities: [path] }) === null;
      },
      readText: (path) => readOpenOrVaultText(this.deps.app, path),
      save: (doc, text, expectBranch) => this.deps.review.save(doc, text, undefined, { toExistingReview: true, expectBranch }),
      onSaved: (path, doc, expectedText, currentText, body) => {
        const unchanged = currentText !== null && currentText === expectedText;
        const { savedSha, savedCommit } = this.learnSaved(path, body, unchanged);
        this.finishEntry(path, doc, {
          ...(savedCommit ? { head: savedCommit } : {}),
          ...(unchanged && savedSha ? { settled: { resolvedSha: savedSha } } : {}),
        });
        if (currentText !== null) this.deps.onEditorResolved(path, currentText, expectedText);
        void this.deps.model.refresh({ fresh: true });
      },
      onFailed: (path, doc, code) => {
        if (code === ROOM_BEHIND) {
          const existing = this.entries.get(path);
          if (!existing) this.offerNow(path, doc);
          else if (!this.deps.stayOn() && this.deps.model.state().choices.get(path) !== existing.choice) {
            this.deps.model.offerChoice(path, existing.choice);
          }
          this.deps.notify(DRAFT_SAID.notApplied(noteName(path)), path);
          return;
        }
        this.deps.notify(DRAFT_SAID.choiceNotSaved(noteName(path)), path);
      },
    });
  }

  captureBase(path: string, doc: DocumentRef): void {
    if (path === "" || this.entries.has(path) || this.pending.has(path) || this.retries.has(path)) return;
    const read = this.deps.bases.read(path);
    const storedBase = read.status === "found" && baseBelongsToRepo(read.base, doc.repo) ? stripBom(toLf(read.base.text)) : null;
    this.captured.set(path, { repo: doc.repo, storedBase });
  }

  async inspectRemote(path: string, doc: DocumentRef, signal?: AbortSignal, savedSha?: string): Promise<Awaited<ReturnType<RemoteBranchTracker["inspect"]>>> {
    this.captureBase(path, doc);
    return this.deps.remoteBranch.inspect(doc, signal, savedSha);
  }

  async saveResolved(path: string, doc: DocumentRef, text: string): Promise<void> {
    this.clearPendingRetry(path);
    this.retries.cancel(path);
    const expectBranch = this.deps.remoteBranch.knownSha(doc);
    let result: StepResult;
    let thrown: unknown = null;
    try {
      result = await this.deps.review.save(doc, text, undefined, {
        toExistingReview: true,
        ...(expectBranch ? { expectBranch } : {}),
      });
    } catch (error: unknown) {
      thrown = error;
      result = {
        ok: false,
        status: 0,
        code: isOfflineChoiceError(error) ? "network" : null,
        message: error instanceof Error ? error.message : "",
        body: null,
      };
    }
    if (!result.ok) {
      if (result.code === ROOM_BEHIND) this.armPending(path, doc);
      const failure = thrown ?? result;
      const networkError = isOfflineChoiceError(failure);
      const transient = !networkError && isTransientChoiceError(failure);
      const actuallyOffline = networkError && (device.away || (typeof navigator !== "undefined" && navigator.onLine === false));
      const retryMode = actuallyOffline ? "online" : networkError || transient ? "backoff" : null;
      const retryScheduled =
        retryMode !== null &&
        typeof expectBranch === "string" &&
        expectBranch !== "" &&
        this.retries.schedule({
          path,
          doc,
          text,
          expectBranch,
          mode: retryMode,
          ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
        });
      if (retryScheduled) this.armPendingRetry(path);
      throw new ChoiceRefused(result.message, result.code, {
        status: result.status,
        ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
        retryScheduled,
        ...(retryScheduled && retryMode !== null ? { retryMode } : {}),
      });
    }
    const { savedCommit } = this.learnSaved(path, result.body, true);
    this.finishEntry(path, doc, { ...(savedCommit ? { head: savedCommit } : {}), notifyModel: false });
  }

  onStatus(path: string, status: NoteStatus | null): void {
    const waitingRetry = this.pendingRetries.get(path);
    if (waitingRetry !== undefined) {
      if (status !== null && ((status.phase === "offline" && (status.why === "behind" || status.away === true)) || status.phase === "local")) {
        window.clearTimeout(waitingRetry.timer);
        this.pendingRetries.delete(path);
      } else if (status === null || status.phase === "live") {
        window.clearTimeout(waitingRetry.timer);
        this.pendingRetries.delete(path);
        this.retries.cancel(path);
      }
    }
    const pending = this.pending.get(path);
    if (pending) {
      if (status !== null && ((status.phase === "offline" && (status.why === "behind" || status.away === true)) || status.phase === "local")) {
        window.clearTimeout(pending.timer);
        this.pending.delete(path);
        this.offer(path, pending);
      }
      return;
    }
    if (status?.phase === "live") this.retries.cancel(path);
    const entry = this.entries.get(path);
    if (!entry) return;
    if (status === null) {
      this.deps.onCloseWhilePending(entry.doc);
      return;
    }
    if (status.phase === "live") {
      this.clear(path);
      return;
    }
    if (!this.deps.stayOn() && status.phase === "offline" && (status.why === "behind" || status.away === true) && this.deps.model.state().choices.get(path) !== entry.choice) {
      this.deps.model.offerChoice(path, entry.choice);
    }
  }

  syncStay(): void {
    if (this.deps.stayOn()) return;
    for (const [path, entry] of this.entries) {
      if (!this.deps.model.state().choices.has(path)) {
        this.deps.model.offerChoice(path, entry.choice);
      }
    }
  }

  isHeld(doc: DocumentRef): boolean {
    if (this.retries.isHeld(doc)) return true;
    for (const entry of this.entries.values()) {
      if (entry.doc.repo === doc.repo && entry.doc.path === doc.path) return true;
    }
    for (const pending of this.pending.values()) {
      if (pending.doc.repo === doc.repo && pending.doc.path === doc.path) return true;
    }
    return false;
  }

  async resolveIfPending(path: string): Promise<"none" | "handled" | "continue"> {
    if (!this.entries.has(path)) return "none";
    const outcome = await this.runChoice(path);
    switch (outcome) {
      case "dropped":
      case "pending":
        return "handled";
      case "resolved":
      case "cleared":
        return this.entries.has(path) ? "handled" : "continue";
    }
  }

  forget(path: string): void {
    this.clear(path);
  }

  renamed(oldPath: string, newPath: string): void {
    this.clear(oldPath);
    if (newPath !== oldPath) this.clear(newPath);
  }

  reset(): void {
    for (const waiting of this.pendingRetries.values()) window.clearTimeout(waiting.timer);
    this.pendingRetries.clear();
    this.retries.reset();
    for (const path of [...this.entries.keys()]) this.clear(path);
    for (const pending of this.pending.values()) window.clearTimeout(pending.timer);
    this.pending.clear();
    this.captured.clear();
  }

  private learnSaved(
    path: string,
    body: unknown,
    agreed: boolean,
  ): { savedSha: string | null; savedCommit: string | undefined } {
    const { savedSha, savedPr, savedCommit } = parseSaveBody(body);
    if (savedSha !== null) {
      this.deps.model.learnSent(path, savedSha, savedPr, {
        ...(agreed ? { agreed: savedSha } : {}),
        ...(savedCommit ? { commit: savedCommit } : {}),
      });
    }
    return { savedSha, savedCommit };
  }

  private finishEntry(
    path: string,
    doc: DocumentRef,
    options: { head?: string; notifyModel?: boolean; settled?: ConflictResolvedMeta } = {},
  ): void {
    this.deps.remoteBranch.clearRewritten(doc);
    this.clear(path);
    if (options.notifyModel !== false) this.deps.model.resolved(path, options.head ? { head: options.head } : undefined);
    this.deps.onStayConflictResolved(path, options.head, options.settled);
  }

  private clearPendingRetry(path: string): void {
    const waiting = this.pendingRetries.get(path);
    if (!waiting) return;
    window.clearTimeout(waiting.timer);
    this.pendingRetries.delete(path);
  }

  private armPendingRetry(path: string): void {
    this.clearPendingRetry(path);
    const token = ++this.nextToken;
    const timer = window.setTimeout(() => {
      if (this.pendingRetries.get(path)?.token === token) {
        this.pendingRetries.delete(path);
        this.retries.cancel(path);
      }
    }, 0);
    this.pendingRetries.set(path, { token, timer });
  }

  private storedBaseFor(path: string, doc: DocumentRef): string | null {
    const existing = this.entries.get(path);
    if (existing?.doc.repo === doc.repo && existing.doc.path === doc.path) return existing.storedBase;
    const saved = this.captured.get(path);
    return saved?.repo === doc.repo ? saved.storedBase : null;
  }

  private offerNow(path: string, doc: DocumentRef): void {
    this.offer(path, { doc, storedBase: this.storedBaseFor(path, doc), token: 0, timer: 0 });
  }

  private armPending(path: string, doc: DocumentRef): void {
    const prevPending = this.pending.get(path);
    if (prevPending) window.clearTimeout(prevPending.timer);
    const token = ++this.nextToken;
    const timer = window.setTimeout(() => {
      if (this.pending.get(path)?.token === token) this.pending.delete(path);
    }, 0);
    this.pending.set(path, {
      doc,
      storedBase: this.storedBaseFor(path, doc),
      token,
      timer,
    });
  }

  private offer(path: string, pending: PendingBehind): void {
    const prev = this.entries.get(path);
    if (prev && prev.doc.repo === pending.doc.repo && prev.doc.path === pending.doc.path) {
      if (!this.deps.stayOn() && this.deps.model.state().choices.get(path) !== prev.choice) {
        this.deps.model.offerChoice(path, prev.choice);
      }
      return;
    }
    prev?.abort?.abort();
    const choice: NoteChoice = {
      words: CHOICE_WORDS.draft,
      label: DRAFT_SAID.chooseButton,
      live: true,
      run: () => this.runChoice(path),
    };
    this.entries.set(path, {
      doc: pending.doc,
      storedBase: pending.storedBase,
      savedFromBase: null,
      choice,
      abort: null,
    });
    if (!this.deps.stayOn()) this.deps.model.offerChoice(path, choice);
  }

  private clear(path: string): void {
    this.clearPendingRetry(path);
    this.retries.cancel(path);
    const pending = this.pending.get(path);
    if (pending) {
      window.clearTimeout(pending.timer);
      this.pending.delete(path);
    }
    this.captured.delete(path);
    const entry = this.entries.get(path);
    if (!entry) return;
    this.entries.delete(path);
    entry.abort?.abort();
    entry.abort = null;
    if (this.deps.model.state().choices.get(path) === entry.choice) {
      this.deps.model.offerChoice(path, null);
    }
  }

  private async runChoice(path: string): Promise<ResolveOutcome["kind"]> {
    const entry = this.entries.get(path);
    if (!entry) return "cleared";
    const operations = this.deps.model.operations;
    const handle = operations.tryStart({
      kind: "choose",
      scope: "note",
      entities: [path],
      label: CATCH_UP_HERE.busy,
      source: "user",
      phase: "executing",
    });
    if (handle === null) return "pending";
    this.clearPendingRetry(path);
    this.retries.cancel(path);
    let outcome: ResolveOutcome = { kind: "pending" };
    const abort = new AbortController();
    entry.abort = abort;
    try {
      outcome = await this.resolve(path, entry, handle, abort.signal);
    } finally {
      if (entry.abort === abort) entry.abort = null;
      handle.finish();
    }
    if (outcome.kind === "resolved" || outcome.kind === "dropped") outcome.postFinish();
    return outcome.kind;
  }

  private async resolveBase(
    path: string,
    doc: DocumentRef,
    branch: string | null,
    entry: ActiveDraftChoice,
    mineLf: string,
    theirsLf: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (branch !== null && entry.savedFromBase !== null && !sameText(entry.savedFromBase, theirsLf)) {
      return entry.savedFromBase;
    }
    if (entry.storedBase !== null) {
      if (!sameText(entry.storedBase, theirsLf)) return entry.storedBase;
      if (branch === null && !sameText(entry.storedBase, mineLf)) return entry.storedBase;
    }
    const usable = (candidate: string | null): candidate is string =>
      candidate !== null && !sameText(candidate, mineLf) && !sameText(candidate, theirsLf);
    if (entry.savedFromBase === null) {
      const sentRead = this.deps.sentBase(path, doc, undefined, signal);
      const sent = sentRead ? await sentRead.catch(() => null) : null;
      if (signal.aborted) return null;
      const sentLf = sent === null ? null : stripBom(toLf(sent));
      if (usable(sentLf)) return sentLf;
    }
    if (branch !== null) {
      const preview = await this.deps.review.mergePreview(doc, branch, this.deps.publishedBranch(doc.repo)).catch(() => null);
      if (signal.aborted) return null;
      const baseSource = preview?.ok ? (preview.body as { baseSource?: unknown } | null)?.baseSource : null;
      const forkLf = typeof baseSource === "string" && baseSource !== "" ? stripBom(toLf(baseSource)) : null;
      if (usable(forkLf)) return forkLf;
    }
    return null;
  }

  private async mergeConcurrentTyping(
    path: string,
    entry: ActiveDraftChoice,
    mineLf: string,
    resolvedLf: string,
    signal: AbortSignal,
  ): Promise<{ kind: "unchanged"; text: string } | { kind: "merged"; text: string } | { kind: "conflict" } | null> {
    const nowRaw = await readOpenOrVaultText(this.deps.app, path);
    if (signal.aborted || this.entries.get(path) !== entry) return null;
    const nowLf = nowRaw === null ? null : stripBom(toLf(nowRaw));
    if (nowLf === null || sameText(nowLf, mineLf)) return { kind: "unchanged", text: resolvedLf };
    const combined = mergeFile(path, mineLf, nowLf, resolvedLf, new Budget(400));
    if (combined.kind === "clean") return { kind: "merged", text: stripBom(toLf(combined.text)) };
    return { kind: "conflict" };
  }

  private async resolveWithoutDraft(
    path: string,
    doc: DocumentRef,
    entry: ActiveDraftChoice,
    mineLf: string,
    handle: OperationHandle,
    signal: AbortSignal,
  ): Promise<ResolveOutcome> {
    const main = await this.deps.gitFile(doc, signal).catch((): MainFile => ({ kind: "unreadable" }));
    if (signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    if (main.kind === "unreadable") {
      this.deps.notify(CHOOSE_UNREADABLE, path);
      return { kind: "pending" };
    }
    if (main.kind === "absent") {
      this.finishEntry(path, doc, { settled: { clear: true } });
      return {
        kind: "dropped",
        postFinish: () => {
          this.deps.onDropBehind(doc);
          this.deps.notify(`${noteName(path)} is no longer on GitHub. Your local copy was kept.`, path);
          void this.deps.model.refresh({ fresh: true });
        },
      };
    }
    const mainLf = stripBom(toLf(main.text));
    if (sameText(mineLf, mainLf)) {
      this.finishEntry(path, doc, { settled: { clear: true } });
      return {
        kind: "resolved",
        postFinish: () => {
          this.deps.onEditorResolved(path, mineLf, mineLf);
          this.deps.notify(CHOOSE_MATCHED, path);
          void this.deps.model.refresh({ fresh: true });
        },
      };
    }
    const base = await this.resolveBase(path, doc, null, entry, mineLf, mainLf, signal);
    if (signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    const merged = mergeFile(path, base, mineLf, mainLf, new Budget(400));
    let chosen: string | null;
    if (merged.kind === "clean") {
      chosen = merged.text;
    } else {
      chosen = await withHandleModalConfirm(
        handle,
        this.deps.model.operations,
        { kind: "choose", scope: "note", entities: [path] },
        () => this.deps.chooseWhatToKeep(buildReviewRequest(path, merged.review, { other: "github", signal })),
        null,
      );
      if (chosen === null || signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    }
    const resolvedLf = stripBom(toLf(chosen));
    const after = await this.mergeConcurrentTyping(path, entry, mineLf, resolvedLf, signal);
    if (after === null) return { kind: "pending" };
    if (after.kind === "conflict") {
      this.deps.notify(DRAFT_SAID.notApplied(noteName(path)), path);
      return { kind: "pending" };
    }
    await writeVaultResolved(this.deps.app, path, after.text);
    if (signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    this.finishEntry(path, doc, { settled: { clear: true } });
    return {
      kind: "resolved",
      postFinish: () => {
        this.deps.onEditorResolved(path, after.text, mainLf);
        void this.deps.model.refresh({ fresh: true });
      },
    };
  }

  private async resolve(
    path: string,
    entry: ActiveDraftChoice,
    handle: OperationHandle,
    signal: AbortSignal,
  ): Promise<ResolveOutcome> {
    const doc = this.deps.documentFor(path);
    if (!doc || doc.repo !== entry.doc.repo || doc.path !== entry.doc.path) {
      this.clear(path);
      return { kind: "cleared" };
    }
    const [remote, mine] = await Promise.all([
      this.deps.remoteBranch.inspect(doc, signal).catch(() => ({
        branch: null,
        headSha: null,
        fileSha: null,
        text: null,
        saverBehind: false,
        rewritten: false,
        unreadable: true as const,
      })),
      readOpenOrVaultText(this.deps.app, path),
    ]);
    if (signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    if (remote?.unreadable === true || mine === null) {
      this.deps.notify(CHOOSE_UNREADABLE, path);
      return { kind: "pending" };
    }
    const mineLf = stripBom(toLf(mine));
    if (!remote || remote.branch === null || remote.text === null) {
      return this.resolveWithoutDraft(path, doc, entry, mineLf, handle, signal);
    }
    const theirsLf = stripBom(toLf(remote.text));
    if (sameText(mineLf, theirsLf)) {
      if (remote.fileSha !== null) {
        this.deps.model.learnSent(path, remote.fileSha, this.deps.model.sentTo?.(path) ?? null, { agreed: remote.fileSha });
      }
      this.finishEntry(path, doc, { ...(remote.fileSha ? { settled: { resolvedSha: remote.fileSha } } : {}) });
      return {
        kind: "resolved",
        postFinish: () => {
          this.deps.onEditorResolved(path, mineLf, mineLf);
          this.deps.notify(CHOOSE_MATCHED, path);
          void this.deps.model.refresh({ fresh: true });
        },
      };
    }
    const base = await this.resolveBase(path, doc, remote.branch, entry, mineLf, theirsLf, signal);
    if (signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    const merged = mergeFile(path, base, mineLf, theirsLf, new Budget(400));
    let chosen: string | null;
    if (merged.kind === "clean") {
      chosen = merged.text;
    } else {
      chosen = await withHandleModalConfirm(
        handle,
        this.deps.model.operations,
        { kind: "choose", scope: "note", entities: [path] },
        () => this.deps.chooseWhatToKeep(buildReviewRequest(path, merged.review, { other: "github", signal })),
        null,
      );
      if (chosen === null || signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    }
    const resolvedLf = stripBom(toLf(chosen));
    const saveResult = await this.deps.review.save(doc, resolvedLf, undefined, {
      toExistingReview: true,
      ...(remote.fileSha !== null ? { expectBranch: remote.fileSha } : {}),
    });
    if (signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    if (!saveResult.ok) {
      if (saveResult.code === ROOM_BEHIND) {
        this.deps.notify(DRAFT_SAID.notApplied(noteName(path)), path);
      } else {
        this.deps.notify(saveResult.message || CHOOSE_UNREADABLE, path);
      }
      return { kind: "pending" };
    }
    const after = await this.mergeConcurrentTyping(path, entry, mineLf, resolvedLf, signal);
    if (after === null) return { kind: "pending" };
    if (after.kind === "conflict") {
      this.learnSaved(path, saveResult.body, false);
      this.deps.remoteBranch.clearRewritten(doc);
      entry.savedFromBase = mineLf;
      this.deps.notify(DRAFT_SAID.notApplied(noteName(path)), path);
      return { kind: "pending" };
    }
    await writeVaultResolved(this.deps.app, path, after.text);
    if (signal.aborted || this.entries.get(path) !== entry) return { kind: "pending" };
    const agreed = after.kind === "unchanged";
    const { savedSha, savedCommit } = this.learnSaved(path, saveResult.body, agreed);
    this.finishEntry(path, doc, {
      ...(savedCommit ? { head: savedCommit } : {}),
      ...(agreed && savedSha ? { settled: { resolvedSha: savedSha } } : {}),
    });
    return {
      kind: "resolved",
      postFinish: () => {
        this.deps.onEditorResolved(path, after.text, resolvedLf);
        void this.deps.model.refresh({ fresh: true });
      },
    };
  }
}
