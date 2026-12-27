import { docKey, type DocumentRef } from "../mapping";
import type { AgentSuggestion } from "../protocol";
import { placeQuote, looseText, plainQuote } from "../shared/anchoring/anchor";
import {
  type AnchoredThreadView,
  COMMENT_SAVE_WAIT,
  COMMENT_WORDS,
  countOccurrences,
  createLocalIntents,
  extractSuggestionFromComments,
  failureWords,
  findConversation, holdsSuggestion,
  concernsDocument,
  createPollGateFor,
  type LiveEvent,
  normalizeLineEndings,
  openThreadCount,
  type PrInfo,
  ReviewOpener,
  SUGGEST_WORDS,
  type ThreadAnchorLines,
  ThreadsStore,
} from "../shared/review-flow";
import { isAmbiguousCommentsError, isReviewNotOpen } from "./api";
import type { CommentsHost } from "./host";
import type { ApplyStatus, MarkThread } from "./marks";
import { copyOfWords, findLines, placeMark, type Span } from "./place";
import { type AppliedSuggestion, isAppliedPresent } from "./applied";
import { clearStoredKept, moveStoredKept } from "./kept";
import { ReplyDrafts } from "./reply-drafts";
import { aroundOf, findByAround, suggestionFor, typedIn, whyNoSuggestion } from "./suggest";
import { SaveCancelled, SaveTimedOut, SaveWait, SuggestRefused } from "./waits";
import { PLUGIN_COMMENT_WORDS } from "./words";

export type { CommentsHost };

export interface Draft {
  quote: string;
  from: number;
  to: number;
  lineStart: number;
  lineEnd: number;
  suggest?: boolean;
  block?: string;
  around?: { before: string; after: string };
}

export interface NoteUi {
  selectedId: string | null;
  openId: string | null;
  draft: Draft | null;
  draftBody: string;
  posting: boolean;
  focusRequests: number;
  waiting: boolean;
  waitingIds: readonly string[];
  applyingId: string | null;
  why: string | null;
}

interface HeldDraft {
  draft: Draft;
  body: string;
  key: string | null;
  id: string;
  sendId?: string;
}

export interface KeptComment {
  id: string;
  quote: string;
  lineStart: number;
  lineEnd: number;
  body: string;
  sendId?: string;
  suggest?: true;
  around?: Draft["around"];
}

export interface KeptReply {
  threadId: string;
  body: string;
  sendId?: string;
}

const SUGGEST_DRAFT = "suggest-draft";

function newSendId(now: number): string {
  return `send:${now}:${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeWords(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export interface KeptStore {
  read(doc: DocumentRef): KeptComment[];
  write(doc: DocumentRef, items: KeptComment[]): boolean;
  readReplies?(doc: DocumentRef): KeptReply[];
  writeReplies?(doc: DocumentRef, items: KeptReply[]): boolean;
}

export class NoteComments {
  readonly store: ThreadsStore;
  private ui: NoteUi = { selectedId: null, openId: null, draft: null, draftBody: "", posting: false, focusRequests: 0, waiting: false, waitingIds: [], applyingId: null, why: null };
  private readonly listeners = new Set<() => void>();
  private readonly applied = new Map<string, AppliedSuggestion>();
  private readonly replies: ReplyDrafts;
  private inFlight = 0;
  private readonly waitingFor = new Map<string, SaveWait>();
  private readonly held: HeldDraft[] = [];
  private readonly kept = new Map<string, KeptComment>();
  private readonly keptChanged = new Set<string>();
  private keptMovedTo: DocumentRef | null = null;
  private noteGone = false;
  private boxKept: string | null = null;
  private boxSendId: string | null = null;
  private keptSeq = 0;
  private notKeptTold = false;
  private applying = false;
  private seq = 0;
  private pendingSuggestions: readonly AgentSuggestion[] = [];
  private outdatedSuggestions = new Set<string>();
  private readonly stopSuggestions: (() => void) | null;

  constructor(
    readonly path: string,
    readonly doc: DocumentRef,
    private readonly host: CommentsHost,
    store: ThreadsStore,
  ) {
    this.store = store;
    this.replies = new ReplyDrafts(
      doc,
      host.kept,
      () => this.tellNotKept(),
      () => this.listeners.forEach((listener) => listener()),
    );
    store.subscribe(() => {
      if (!this.applying) {
        const threads = this.store.getState().threads;
        for (const id of [...this.applied.keys()]) {
          if (findConversation(threads, id)?.resolved) this.applied.delete(id);
        }
      }
      this.reconcileLandedKept();
      this.show();
    });
    this.pendingSuggestions = host.agentSuggestions?.list(doc) ?? [];
    this.showSuggestions();
    this.stopSuggestions = host.agentSuggestions ? host.agentSuggestions.subscribe(doc, () => this.syncSuggestions()) : null;
    this.restoreKept();
    this.reconcileLandedKept();
  }

  dispose(): void {
    this.stopSuggestions?.();
  }

  suggestions = (): readonly AgentSuggestion[] => this.pendingSuggestions;

  suggestionOutOfDate = (id: string): boolean => this.outdatedSuggestions.has(id);

  revealSuggestion(id: string): void {
    if (this.host.marks.revealSuggestion(this.path, id)) this.host.afterJump();
  }

  private computeOutdatedSuggestions(): Set<string> {
    const out = new Set<string>();
    const checkStatus = this.host.agentSuggestions?.status;
    const resolve = this.host.agentSuggestions?.resolve;
    const docText = this.host.marks.text?.(this.path) ?? null;
    for (const item of this.pendingSuggestions) {
      if (checkStatus) {
        if (checkStatus(this.doc, item, docText) === "out_of_date") out.add(item.id);
      } else if (resolve && docText !== null) {
        const res = resolve(this.doc, item, docText);
        if (res && typeof res === "object" && "status" in res && res.status === "out_of_date") out.add(item.id);
      }
    }
    return out;
  }

  private showSuggestions(): boolean {
    const resolve = this.host.agentSuggestions?.resolve;
    this.host.marks.showSuggestions(
      this.path,
      this.pendingSuggestions.map((item) => ({
        id: item.id,
        before: item.before,
        ...(resolve ? { resolve: (docText: string) => resolve(this.doc, item, docText) } : {}),
      })),
    );
    const nextOutdated = this.computeOutdatedSuggestions();
    const outChanged =
      nextOutdated.size !== this.outdatedSuggestions.size || [...nextOutdated].some((id) => !this.outdatedSuggestions.has(id));
    this.outdatedSuggestions = nextOutdated;
    return outChanged;
  }

  private syncSuggestions(): void {
    const next = this.host.agentSuggestions?.list(this.doc) ?? [];
    const changed = next !== this.pendingSuggestions;
    this.pendingSuggestions = next;
    const outChanged = this.showSuggestions();
    if (changed || outChanged) this.listeners.forEach((listener) => listener());
  }

  refreshSuggestionStatus(): void {
    const nextOutdated = this.computeOutdatedSuggestions();
    const outChanged =
      nextOutdated.size !== this.outdatedSuggestions.size || [...nextOutdated].some((id) => !this.outdatedSuggestions.has(id));
    if (!outChanged) return;
    this.outdatedSuggestions = nextOutdated;
    this.listeners.forEach((listener) => listener());
  }

  getUi = (): NoteUi => this.ui;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private patch(change: Partial<NoteUi>): void {
    const selection = this.ui.selectedId;
    this.ui = { ...this.ui, ...change };
    if (this.ui.selectedId !== selection) this.host.marks.setActive(this.path, this.ui.selectedId);
    this.listeners.forEach((listener) => listener());
  }

  show(): void {
    const threads: MarkThread[] = this.store.getState().visible.map((thread) => ({
      id: thread.id,
      anchor: thread.anchor && {
        lineStart: thread.anchor.lineStart,
        lineEnd: thread.anchor.lineEnd,
        quotedText: thread.anchor.quotedText,
        exactText: thread.anchor.exactText,
        exactCopy: thread.anchor.exactCopy,
        repeats: thread.anchor.repeats,
        prefix: thread.anchor.prefix,
        suffix: thread.anchor.suffix,
      },
    }));
    this.host.marks.show(this.path, threads, this.ui.selectedId);
  }

  async beginDraft(draft: Draft): Promise<boolean> {
    const { draft: current, draftBody } = this.ui;
    if (current && typedIn(current, draftBody)) {
      const same = current.from === draft.from && current.to === draft.to && current.suggest === draft.suggest;
      if (same || !(await this.host.discardUnsent(plainQuote(current.quote), current.suggest))) {
        this.patch({ focusRequests: this.ui.focusRequests + 1 });
        return same;
      }
    }
    this.boxSendId = null;
    this.dropBoxKept();
    const text = draft.suggest ? this.host.marks.text(this.path) : null;
    this.watch(draft.suggest ? draft : null);
    if (text !== null) draft = { ...draft, around: aroundOf(text, draft) };
    this.patch({ draft, draftBody: draft.suggest ? draft.quote : "", why: null, openId: null, focusRequests: this.ui.focusRequests + 1 });
    return true;
  }

  private watch(draft: Draft | null): void {
    this.host.marks.release(this.path, SUGGEST_DRAFT);
    if (draft && draft.to > draft.from) this.host.marks.follow(this.path, SUGGEST_DRAFT, draft);
  }

  private spanOf(draft: Draft): Span | null {
    const text = this.host.marks.text(this.path);
    return this.host.marks.tracked(this.path, SUGGEST_DRAFT) ?? (text === null ? null : findByAround(text, draft));
  }

  private focusHandled = 0;

  claimFocus(request: number): boolean {
    if (request <= this.focusHandled) return false;
    this.focusHandled = request;
    return true;
  }

  focusBox(): void {
    this.patch({ focusRequests: this.ui.focusRequests + 1 });
  }

  setDraftBody(draftBody: string): void {
    this.patch({ draftBody });
    this.followBoxKept();
  }

  cancelDraft(): void {
    this.watch(null);
    this.boxSendId = null;
    this.dropBoxKept();
    this.patch({ draft: null, draftBody: "", why: null });
    this.bringBack();
  }

  commentInstead(): void {
    const { draft, draftBody } = this.ui;
    if (!draft) return;
    this.boxSendId = null;
    this.dropBoxKept();
    const { suggest: _suggest, around: _around, ...words } = draft;
    this.watch(null);
    this.patch({ draft: words, draftBody: draftBody === draft.quote ? "" : draftBody, why: null, focusRequests: this.ui.focusRequests + 1 });
    this.followBoxKept();
  }

  replyDraft = (threadId: string): string => this.replies.get(threadId);
  setReplyDraft = (threadId: string, text: string): void => this.replies.set(threadId, text);
  clearReplyDraft = (threadId: string): void => this.replies.clear(threadId);

  open(id: string): void {
    this.patch({ selectedId: id, ...(this.host.phone?.() === true ? { openId: id } : {}) });
    this.host.marks.reveal(this.path, id);
  }

  close(id?: string): void {
    if (this.ui.openId !== null && (id === undefined || this.ui.openId === id)) this.patch({ openId: null });
  }

  select(id: string, from: "card" | "mark" | "field"): void {
    this.patch({ selectedId: id, ...(from === "mark" && this.host.phone?.() === true ? { openId: id } : {}) });
    if (from === "mark") void this.host.showPanel();
    this.host.marks.reveal(this.path, id);
    if (from === "card") this.host.afterJump();
  }

  deselect(): void {
    if (this.ui.selectedId !== null) this.patch({ selectedId: null });
  }

  private async locate(draft: Draft): Promise<ThreadAnchorLines | null> {
    const source = await this.host.api.savedSource(this.doc);
    if (draft.block !== undefined) return findLines(source, draft.block, draft.lineStart);
    const placed = placeQuote(source, { lineStart: draft.lineStart, lineEnd: draft.lineEnd, exactText: draft.quote });
    return placed ? { lineStart: placed.lineStart, lineEnd: placed.lineEnd } : null;
  }

  private copyOf(draft: Draft): number | undefined {
    const text = this.host.marks.text(this.path);
    if (text === null || text.slice(draft.from, draft.to) !== draft.quote) return undefined;
    return copyOfWords(text, draft, plainQuote(draft.quote), draft.from);
  }

  private async placeInSavedFile(draft: Draft): Promise<ThreadAnchorLines> {
    const anchor = await this.locate(draft);
    if (!anchor) {
      if (draft.block !== undefined) throw new SuggestRefused(whyNoSuggestion(await this.host.api.savedSource(this.doc), draft, this.host.isLive(this.path)));
      throw new Error(this.host.isLive(this.path) ? PLUGIN_COMMENT_WORDS.notSavedYet : PLUGIN_COMMENT_WORDS.onlyHere(this.host.stayConnected?.() !== false));
    }
    return anchor;
  }

  private async waitForSave(draft: Draft, wait: SaveWait): Promise<ThreadAnchorLines> {
    const { everyMs, maxMs } = COMMENT_SAVE_WAIT;
    for (let waited = 0; waited < maxMs; waited += everyMs) {
      await Promise.race([this.host.wait(everyMs), wait.ended]);
      wait.check();
      const found = await this.locate(draft).catch(() => null);
      wait.check();
      if (found) return found;
    }
    throw new SaveTimedOut();
  }

  private async anchorFor(draft: Draft, sendingId: () => string | null, keepWords: () => void): Promise<ThreadAnchorLines> {
    if (!this.host.isLive(this.path)) return this.placeInSavedFile(draft);
    const found = await this.locate(draft).catch(() => null);
    if (found) return found;
    if (!this.host.isLive(this.path)) return this.placeInSavedFile(draft);
    const id = sendingId();
    const wait = new SaveWait();
    keepWords();
    if (id !== null) this.waitOn(id, wait);
    try {
      return await this.waitForSave(draft, wait);
    } finally {
      if (id !== null) this.waitOn(id, null);
    }
  }

  private waitOn(id: string, wait: SaveWait | null): void {
    if (wait) this.waitingFor.set(id, wait);
    else this.waitingFor.delete(id);
    this.patch({ waiting: this.waitingFor.size > 0, waitingIds: [...this.waitingFor.keys()] });
  }

  cancelWaiting(id: string): void {
    this.waitingFor.get(id)?.cancel();
  }

  private boxFree(): boolean {
    return this.ui.draft === null && this.ui.draftBody === "";
  }

  private newKeptId(): string {
    const stamp = (this.host.now?.() ?? Date.now()).toString(36);
    let id = `${stamp}-${++this.keptSeq}`;
    while (this.kept.has(id)) id = `${stamp}-${++this.keptSeq}`;
    return id;
  }

  private setKept(item: KeptComment): void {
    this.kept.set(item.id, item);
    this.keptChanged.add(item.id);
  }

  private deleteKept(id: string): void {
    this.kept.delete(id);
    this.keptChanged.add(id);
  }

  private tellNotKept(): void {
    if (this.notKeptTold) return;
    this.notKeptTold = true;
    this.host.error(PLUGIN_COMMENT_WORDS.notKept.title, PLUGIN_COMMENT_WORDS.notKept.description);
  }

  private persist(): void {
    const store = this.host.kept;
    if (!store || this.noteGone) return;
    const stored = this.keptMovedTo === null ? store.write(this.doc, [...this.kept.values()]) : this.writeMoved(store, this.keptMovedTo);
    if (stored === false && this.kept.size > 0) this.tellNotKept();
  }

  private writeMoved(store: KeptStore, to: DocumentRef): boolean {
    const there = store.read(to).filter((one) => !this.keptChanged.has(one.id));
    return store.write(to, [...there, ...[...this.kept.values()].filter((one) => this.keptChanged.has(one.id))]);
  }

  moveKept(to: DocumentRef): void {
    this.keptMovedTo = to;
    this.keptChanged.clear();
    this.kept.clear();
    this.replies.moveTo(to);
  }

  noteDeleted(): void {
    this.noteGone = true;
    this.keptChanged.clear();
    this.kept.clear();
    this.held.length = 0;
    this.replies.deleted();
  }

  private restoreKept(): void {
    for (const item of this.host.kept?.read(this.doc) ?? []) {
      this.setKept(item);
      this.held.push({ draft: { quote: item.quote, from: 0, to: 0, lineStart: item.lineStart, lineEnd: item.lineEnd, ...(item.suggest ? { suggest: true, around: item.around } : {}) }, body: item.body, key: null, id: item.id, ...(item.sendId ? { sendId: item.sendId } : {}) });
    }
    this.replies.restore();
    this.bringBack();
  }

  private dropBoxKept(): void {
    if (this.boxKept === null) return;
    this.deleteKept(this.boxKept);
    this.boxKept = null;
    this.persist();
  }

  private followBoxKept(): void {
    const { draft, draftBody } = this.ui;
    if (draft ? !typedIn(draft, draftBody) : draftBody.trim() === "") {
      this.boxSendId = null;
      this.dropBoxKept();
      return;
    }
    const item = this.boxKept === null ? undefined : this.kept.get(this.boxKept);
    if (!item) {
      if (!draft) return;
      const id = this.newKeptId();
      this.boxKept = id;
      this.boxSendId = null;
      this.setKept({ id, quote: draft.quote, lineStart: draft.lineStart, lineEnd: draft.lineEnd, body: draftBody, ...(draft.suggest ? { suggest: true as const, ...(draft.around ? { around: draft.around } : {}) } : {}) });
      this.persist();
      return;
    }
    const changed = draftBody !== item.body;
    if (changed) this.boxSendId = null;
    this.setKept({ id: item.id, quote: item.quote, lineStart: item.lineStart, lineEnd: item.lineEnd, body: draftBody, ...(item.suggest ? { suggest: item.suggest, around: item.around } : {}), ...(!changed && item.sendId ? { sendId: item.sendId } : {}) });
    this.persist();
  }

  private reconcileLandedKept(): void {
    const state = this.store.getState();
    if (state.loading || state.error !== null) return;
    this.replies.reconcileLanded(state.threads);
    if (this.kept.size === 0) return;
    const landedSendIds = new Set<string>();
    for (const thread of state.threads) {
      if (thread.pending) continue;
      const first = thread.displayComments[0];
      if (!first || first.pending) continue;
      if (typeof first.sendId === "string" && first.sendId !== "") landedSendIds.add(first.sendId);
    }
    if (landedSendIds.size === 0) return;
    let deletedAny = false;
    let boxCleared = false;
    for (const item of [...this.kept.values()]) {
      if (!item.sendId || !landedSendIds.has(item.sendId)) continue;
      this.deleteKept(item.id);
      deletedAny = true;
      for (let i = this.held.length - 1; i >= 0; i -= 1) {
        const entry = this.held[i]!;
        if (entry.id !== item.id) continue;
        this.held.splice(i, 1);
        if (entry.key !== null) this.host.marks.release(this.path, entry.key);
      }
      if (this.boxKept === item.id) {
        if (this.boxSendId === item.sendId) {
          this.boxKept = null;
          this.boxSendId = null;
          boxCleared = true;
        } else {
          this.boxKept = null;
        }
      }
    }
    if (!deletedAny) return;
    this.persist();
    if (boxCleared) {
      this.patch({ draft: null, draftBody: "", why: null });
      this.bringBack();
    }
  }

  private keep(draft: Draft, body: string, key: string | null, error: unknown, keptId: string | null, sendId?: string): void {
    const suggest = draft.suggest === true;
    const failedTitle = suggest ? SUGGEST_WORDS.failedTitle : COMMENT_WORDS.postFailedTitle;
    if (this.noteGone) {
      this.host.error(failedTitle, failureWords(error));
      return;
    }
    const timedOut = error instanceof SaveTimedOut;
    const cancelled = error instanceof SaveCancelled;
    const id = keptId ?? this.newKeptId();
    const refused = error instanceof SuggestRefused ? error.message : null;
    this.setKept({ id, quote: draft.quote, lineStart: draft.lineStart, lineEnd: draft.lineEnd, body, ...(suggest ? { suggest: true as const, around: draft.around } : {}), ...(sendId ? { sendId } : {}) });
    this.persist();
    const { block: _block, ...reopened } = draft;
    if (this.boxFree()) {
      const range = this.takeBack(key, draft);
      this.boxKept = id;
      this.boxSendId = sendId ?? null;
      const why = refused ?? (suggest && timedOut ? SUGGEST_WORDS.notSaved : null);
      const back = range ? { ...reopened, from: range.from, to: range.to } : reopened;
      this.watch(suggest && range ? back : null);
      this.patch({ draft: back, draftBody: body, why });
      if (cancelled || why !== null) return;
      if (timedOut) this.stayOrSay(COMMENT_WORDS.saveTimedOut);
      else this.host.error(failedTitle, failureWords(error));
      return;
    }
    this.held.push({ draft: reopened, body, key, id, ...(sendId ? { sendId } : {}) });
    const kept = suggest ? SUGGEST_WORDS.keptForLater : COMMENT_WORDS.keptForLater;
    if (cancelled && suggest) this.host.error(SUGGEST_WORDS.cancelledTitle, SUGGEST_WORDS.cancelledBody);
    else if (cancelled) this.host.error(COMMENT_WORDS.cancelledKept.title, COMMENT_WORDS.cancelledKept.description);
    else if (timedOut && !suggest) this.stayOrSay(COMMENT_WORDS.saveTimedOutKept);
    else this.host.error(failedTitle, `${(timedOut ? SUGGEST_WORDS.notSaved : failureWords(error)).replace(/[.!?]+$/, "")}. ${kept}`);
  }

  private stayOrSay(notice: { title: string; description: string }): void {
    try {
      this.host.stay(notice.title, notice.description);
    } catch (error) {
      this.host.error(COMMENT_WORDS.postFailedTitle, failureWords(error));
    }
  }

  private placeNow(draft: Draft): { from: number; to: number } | null {
    const text = this.host.marks.text(this.path);
    return text === null ? null : placeMark(text, { lineStart: draft.lineStart, lineEnd: draft.lineEnd, quotedText: draft.quote, exactText: draft.quote });
  }

  private takeBack(key: string | null, draft: Draft): { from: number; to: number } | null {
    return key === null ? this.placeNow(draft) : this.host.marks.release(this.path, key);
  }

  private bringBack(): void {
    if (this.inFlight > 0 || !this.boxFree()) return;
    const next = this.held.shift();
    if (!next) return;
    const range = next.draft.suggest ? this.spanOf(next.draft) : this.takeBack(next.key, next.draft);
    this.watch(next.draft.suggest && range ? { ...next.draft, ...range } : null);
    this.boxKept = next.id;
    this.boxSendId = next.sendId ?? null;
    this.patch({ draft: range ? { ...next.draft, from: range.from, to: range.to } : next.draft, draftBody: next.body });
  }

  private adoptCreatedThread(thread: AnchoredThreadView, key: string | null, sendingId: string | null, keptId: string | null): void {
    const range = key === null ? null : this.host.marks.release(this.path, key);
    if (range) this.host.marks.place(this.path, thread.id, range);
    this.patch({ selectedId: thread.id, ...(sendingId !== null && this.ui.openId === sendingId ? { openId: thread.id } : {}) });
    if (keptId !== null) {
      this.deleteKept(keptId);
      this.persist();
    }
  }

  private findLandedThread(sendId: string, body: string, quote: string, beforeIds: ReadonlySet<string>): AnchoredThreadView | undefined {
    const threads = this.store.getState().threads;
    const login = this.host.me().login;
    const plain = normalizeWords(plainQuote(quote));
    const words = normalizeWords(body);
    const byKey = threads.find((t) => !t.pending && t.displayComments[0]?.sendId === sendId);
    if (byKey) return byKey;
    return threads.find((t) => {
      if (t.pending || beforeIds.has(t.id)) return false;
      const first = t.displayComments[0];
      if (!first || first.author?.login !== login || normalizeWords(first.body) !== words) return false;
      if (!t.anchor) return true;
      return [t.anchor.quotedText, t.anchor.exactText].some((q) => q !== undefined && [plain, normalizeWords(quote)].includes(normalizeWords(q)));
    });
  }

  private findLandedReply(threadId: string, sendId: string, body: string, beforeIds: ReadonlySet<string>): boolean {
    const target = findConversation(this.store.getState().threads, threadId);
    if (!target) return false;
    const login = this.host.me().login;
    const words = normalizeWords(body);
    return target.displayComments.some(
      (c) => !c.pending && (c.sendId === sendId || (!beforeIds.has(c.id) && c.author?.login === login && normalizeWords(c.body) === words)),
    );
  }

  private async reconcileCreatedThread(
    error: unknown,
    sendId: string,
    body: string,
    quote: string,
    beforeIds: ReadonlySet<string>,
  ): Promise<AnchoredThreadView | undefined> {
    if (!isAmbiguousCommentsError(error)) return undefined;
    await this.store.reload();
    if (this.store.getState().error !== null) return undefined;
    return this.findLandedThread(sendId, body, quote, beforeIds);
  }

  async postDraft(): Promise<void> {
    const open = this.ui.draft;
    const typed = open?.suggest ? this.ui.draftBody : this.ui.draftBody.trim();
    if (!open || !typedIn(open, typed)) return;
    this.patch({ why: null });
    const made = open.suggest ? suggestionFor(this.host.marks.text(this.path), open, typed, () => this.spanOf(open)) : null;
    if (typeof made === "string") {
      this.patch({ why: made });
      return;
    }
    if (made) this.watch(null);
    const draft = made?.draft ?? open;
    const body = made?.body ?? typed;
    const span = made?.span ?? (draft.to > draft.from ? { from: draft.from, to: draft.to } : this.placeNow(draft));
    const key = span ? `post:${++this.seq}` : null;
    if (key !== null && span) {
      try {
        this.host.marks.follow(this.path, key, span);
      } catch (error) {
        this.host.error(COMMENT_WORDS.postFailedTitle, failureWords(error));
        return;
      }
    }
    const exactCopy = made ? made.copy : this.copyOf(draft);
    const words = made ? draft.quote : plainQuote(draft.quote);
    let keptId = this.boxKept;
    const retrySendId = this.boxSendId;
    const sendId = retrySendId ?? newSendId(this.host.now?.() ?? Date.now());
    const again = retrySendId !== null;
    this.boxKept = null;
    this.boxSendId = null;
    const beforeIds = new Set(this.store.getState().threads.filter((t) => !t.pending).map((t) => t.id));
    const saveKept = (id: string): void => {
      this.setKept({ id, quote: draft.quote, lineStart: draft.lineStart, lineEnd: draft.lineEnd, body: typed, ...(made ? { suggest: true as const, around: draft.around } : {}), sendId });
      this.persist();
    };
    const keepWords = (): void => {
      if (keptId === null) saveKept((keptId = this.newKeptId()));
    };
    if (keptId !== null) saveKept(keptId);
    this.inFlight += 1;
    this.patch({ draft: null, draftBody: "", why: null, posting: true });
    let sendingId: string | null = null;
    try {
      const thread = await this.store.createThread(
        { lineStart: draft.lineStart, lineEnd: draft.lineEnd, body, quotedText: words, ...(exactCopy !== undefined ? { exactCopy } : {}), key: sendId, again },
        () => this.anchorFor(draft, () => sendingId, keepWords),
        (id) => {
          sendingId = id;
        },
      );
      this.adoptCreatedThread(thread, key, sendingId, keptId);
    } catch (error) {
      const landed = await this.reconcileCreatedThread(error, sendId, body, draft.quote, beforeIds);
      if (landed) this.adoptCreatedThread(landed, key, sendingId, keptId);
      else this.keep(draft, typed, key, error, keptId, sendId);
    } finally {
      this.inFlight -= 1;
      this.patch({ posting: this.inFlight > 0 });
      this.bringBack();
    }
  }

  async postReply(threadId: string, body: string): Promise<void> {
    const { sendId, again } = this.replies.beginSend(threadId, body, () => newSendId(this.host.now?.() ?? Date.now()));
    const beforeThread = findConversation(this.store.getState().threads, threadId);
    const beforeIds = new Set((beforeThread?.displayComments ?? []).filter((c) => !c.pending).map((c) => c.id));
    try {
      await this.store.reply(threadId, body, { key: sendId, again });
      this.replies.finishSend(threadId, sendId);
    } catch (error) {
      if (isAmbiguousCommentsError(error)) {
        await this.store.reload();
        if (this.store.getState().error === null && this.findLandedReply(threadId, sendId, body, beforeIds)) {
          this.replies.finishSend(threadId, sendId);
          return;
        }
        this.replies.failSend(threadId, body, sendId, true);
      } else {
        this.replies.failSend(threadId, body, sendId, false);
      }
      throw error;
    }
  }

  async applySuggestion(id: string): Promise<void> {
    if (this.applying) return;
    const thread = findConversation(this.store.getState().threads, id);
    if (thread && (thread.pending || (thread.displayComments.some((c) => c.pending) && !holdsSuggestion(thread)))) return;
    this.applying = true;
    this.patch({ applyingId: id });
    try {
      const key = thread?.id ?? id;
      const currentText = this.host.marks.text(this.path);
      const existing = this.applied.get(key) ?? this.applied.get(id);
      let entry: AppliedSuggestion | undefined;
      if (existing && isAppliedPresent(existing, currentText)) {
        entry = existing;
      } else {
        this.applied.delete(key);
        this.applied.delete(id);
        const beforeText = currentText ?? "";
        const replacement = thread ? extractSuggestionFromComments(thread.displayComments) : null;
        const { anchor } = thread ?? {};
        let status: ApplyStatus = "failed";
        if (anchor && replacement !== null) {
          status = this.host.marks.applyEdit(this.path, { lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, quotedText: anchor.quotedText, exactText: anchor.exactText, exactCopy: anchor.exactCopy, prefix: anchor.prefix, suffix: anchor.suffix }, replacement);
        }
        if (status !== "applied") {
          await this.host.alert(COMMENT_WORDS.applyFailedTitle, status === "property" ? SUGGEST_WORDS.propertyChanged : COMMENT_WORDS.applyFailedBody);
          return;
        }
        const afterText = this.host.marks.text(this.path) ?? "";
        const find = normalizeLineEndings(anchor?.exactText?.trim() || anchor?.quotedText || "");
        const replace = normalizeLineEndings(replacement ?? "");
        entry = {
          snapshot: {
            replaceNeedle: replace,
            beforeReplaceCount: countOccurrences(beforeText, replace),
            afterReplaceCount: countOccurrences(afterText, replace),
            findNeedle: find,
            beforeFindCount: countOccurrences(beforeText, find),
            afterFindCount: countOccurrences(afterText, find),
            sourceReplace: replace,
            beforeSourceCount: countOccurrences(beforeText, replace),
            afterSourceCount: countOccurrences(afterText, replace),
          },
          saved: false,
          savedText: null,
        };
        this.applied.set(key, entry);
      }
      const persist = async (): Promise<boolean> => {
        try {
          await this.host.saveNote(this.path);
          return true;
        } catch (error) {
          this.host.error(COMMENT_WORDS.saveFailedTitle, failureWords(error));
          return false;
        }
      };
      const needsSave = !entry.saved || this.host.marks.text(this.path) !== entry.savedText;
      if (needsSave) {
        if (!(await persist())) return;
        entry.saved = true;
        entry.savedText = this.host.marks.text(this.path);
      }
      const committed = this.host.marks.text(this.path);
      const resolved = await this.store.resolve(id, true);
      if (resolved) {
        this.applied.delete(key);
        this.applied.delete(id);
      }
      if (this.host.marks.text(this.path) !== committed) {
        if (await persist()) {
          entry.saved = true;
          entry.savedText = this.host.marks.text(this.path);
        }
      }
    } finally {
      this.applying = false;
      this.patch({ applyingId: null });
    }
  }
}

export class CommentsHub {
  private readonly notes = new Map<string, NoteComments>();
  private readonly listeners = new Set<() => void>();
  private readonly intents = createLocalIntents();
  private readonly unmasked = new Set<string>();
  private readonly opener: ReviewOpener<PrInfo>;
  private active: string | null = null;
  private stopPolling: (() => void) | null = null;

  constructor(private readonly host: CommentsHost) {
    this.opener = new ReviewOpener<PrInfo>({ wait: (ms) => host.wait(ms), later: (run, ms) => host.later(run, ms) });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(): void {
    this.listeners.forEach((listener) => listener());
  }

  private isLocalNew(path: string): boolean {
    return !this.unmasked.has(path) && this.host.isLocalOnlyNew?.(path) === true;
  }

  forNote(path: string): NoteComments | null {
    const doc = this.host.documentFor(path);
    const known = this.notes.get(path);
    if (known && doc && docKey(known.doc) === docKey(doc)) return known;
    if (known) {
      const wasActive = this.active === path;
      this.drop(path);
      if (wasActive && doc) queueMicrotask(() => this.setActive(path));
    }
    if (!doc) return null;
    const { api } = this.host;
    const baseIo = api.io(doc, {
      run: (write, onPr) => this.opener.run(docKey(doc), write, { isNotOpen: isReviewNotOpen, start: () => api.startReview(doc), onPr }),
    });
    const io = {
      ...baseIo,
      list: (history: boolean) =>
        this.isLocalNew(path)
          ? Promise.resolve({ threads: [], revisions: [], historyLoaded: history, prNumber: null })
          : baseIo.list(history),
      create: async (input: Parameters<typeof baseIo.create>[0]) => {
        try {
          const thread = await baseIo.create(input);
          this.unmasked.add(path);
          queueMicrotask(() => this.wakeActive());
          return thread;
        } catch (error) {
          if (isAmbiguousCommentsError(error)) this.unmasked.add(path);
          throw error;
        }
      },
    };
    const note = new NoteComments(path, doc, this.host, new ThreadsStore({ io, me: () => this.host.me(), intents: this.intents, failed: ({ title, message }) => this.host.error(title, message), ...(this.host.now ? { now: () => this.host.now!() } : {}) }));
    this.notes.set(path, note);
    note.store.subscribe(() => this.emit());
    note.subscribe(() => this.emit());
    if (this.isLocalNew(path)) void note.store.reload();
    return note;
  }

  openCount(path: string | null): number {
    if (path === null) return 0;
    const note = this.notes.get(path);
    const open = note ? openThreadCount(note.store.getState().threads) : 0;
    if (note) return open + note.suggestions().length;
    const doc = this.host.documentFor(path);
    return open + (doc ? (this.host.agentSuggestions?.list(doc).length ?? 0) : 0);
  }

  setActive(path: string | null): void {
    const localNew = path !== null && this.isLocalNew(path);
    if (path === this.active && (path === null || this.stopPolling !== null || localNew)) return;
    this.stopPolling?.();
    this.stopPolling = null;
    this.active = path;
    this.emit();
    if (path === null || !this.host.signedIn() || localNew) return;
    const note = this.forNote(path);
    if (note) this.stopPolling = note.store.startPolling(createPollGateFor(this.host.signals), (run, ms) => this.host.every(run, ms));
  }

  wakeActive(): void {
    if (this.active !== null && this.stopPolling === null && this.host.signedIn() && !this.isLocalNew(this.active)) {
      this.setActive(this.active);
    }
  }

  heard(event: LiveEvent): void {
    if (this.active !== null) {
      const doc = this.notes.get(this.active)?.doc ?? this.host.documentFor(this.active);
      if (doc && concernsDocument(event, doc.path)) {
        this.unmasked.add(this.active);
        this.wakeActive();
        this.notes.get(this.active)?.store.heard(event);
        return;
      }
    }
    this.wakeActive();
    const note = this.active === null ? undefined : this.notes.get(this.active);
    if (note && concernsDocument(event, note.doc.path)) note.store.heard(event);
  }

  catchUp(first = false): void {
    this.wakeActive();
    if (this.active !== null) this.notes.get(this.active)?.store.catchUp(first);
  }

  refresh(): void {
    const { active } = this;
    this.active = null;
    this.setActive(active);
  }

  reset(): void {
    const { active } = this;
    this.stopPolling?.();
    this.stopPolling = null;
    for (const [path, note] of this.notes) {
      note.dispose();
      this.host.marks.forget(path);
    }
    this.notes.clear();
    this.unmasked.clear();
    this.intents.clear();
    this.active = null;
    this.emit();
    this.setActive(active);
  }

  private drop(path: string): void {
    this.notes.get(path)?.dispose();
    this.notes.delete(path);
    this.unmasked.delete(path);
    this.host.marks.forget(path);
    if (this.active === path) {
      this.active = null;
      this.stopPolling?.();
      this.stopPolling = null;
    }
  }

  forget(path: string): void {
    this.drop(path);
    this.emit();
  }

  deleted(path: string): void {
    const note = this.notes.get(path);
    const store = this.host.kept;
    note?.noteDeleted();
    if (store) {
      const docs = [note?.doc, this.host.documentFor(path)].filter((doc): doc is DocumentRef => !!doc);
      for (const doc of new Map(docs.map((one) => [docKey(one), one])).values()) clearStoredKept(store, doc);
    }
    this.forget(path);
  }

  moveKept(from: string, to: string): void {
    const store = this.host.kept;
    const note = this.notes.get(from);
    const oldDoc = note?.doc ?? this.host.documentFor(from);
    const newDoc = this.host.documentFor(to);
    if (!store || !oldDoc || !newDoc || docKey(oldDoc) === docKey(newDoc)) return;
    const moved = moveStoredKept(store, oldDoc, newDoc);
    if (moved === "failed") return;
    if (moved === "moved" && this.notes.has(to)) this.drop(to);
    note?.moveKept(newDoc);
  }

  async startComment(path: string, selection: Draft): Promise<boolean> {
    const note = this.forNote(path);
    if (!note || looseText(selection.quote) === "") return false;
    const shown = Promise.resolve(this.host.showPanel());
    const started = await note.beginDraft(selection);
    await shown;
    if (started) note.focusBox();
    return started;
  }
}
