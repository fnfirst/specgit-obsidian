import type { DocumentRef } from "../mapping";
import { findConversation, type AnchoredThreadView } from "../shared/review-flow";
import type { KeptReply, KeptStore } from "./hub";

export class ReplyDrafts {
  private readonly drafts = new Map<string, string>();
  private readonly kept = new Map<string, KeptReply>();
  private readonly retries = new Map<string, { body: string; sendId: string }>();
  private readonly changed = new Set<string>();
  private movedTo: DocumentRef | null = null;
  private noteGone = false;

  constructor(
    private readonly doc: DocumentRef,
    private readonly store: KeptStore | undefined,
    private readonly onNotKept: () => void,
    private readonly onChange: () => void,
  ) {}

  restore(): void {
    for (const item of this.store?.readReplies?.(this.doc) ?? []) {
      this.drafts.set(item.threadId, item.body);
      this.kept.set(item.threadId, item);
      this.changed.add(item.threadId);
      if (item.sendId) this.retries.set(item.threadId, { body: item.body, sendId: item.sendId });
    }
  }

  get(threadId: string): string {
    return this.drafts.get(threadId) ?? "";
  }

  set(threadId: string, text: string): void {
    const retry = this.retries.get(threadId);
    const sendId = retry && retry.body === text ? retry.sendId : undefined;
    if (retry && !sendId) this.retries.delete(threadId);
    if (text === "") this.drafts.delete(threadId);
    else this.drafts.set(threadId, text);
    if (text.trim() === "") {
      if (this.kept.delete(threadId)) {
        this.changed.add(threadId);
        this.persist();
      }
    } else {
      this.kept.set(threadId, { threadId, body: text, ...(sendId ? { sendId } : {}) });
      this.changed.add(threadId);
      this.persist();
    }
    this.onChange();
  }

  clear(threadId: string): void {
    const hadDraft = this.drafts.delete(threadId);
    const hadKept = this.kept.delete(threadId);
    if (hadKept) {
      this.changed.add(threadId);
      this.persist();
    }
    if (hadDraft) this.onChange();
  }

  beginSend(threadId: string, body: string, makeSendId: () => string): { sendId: string; again: boolean } {
    const retry = this.retries.get(threadId);
    const matched = retry && retry.body === body ? retry.sendId : undefined;
    if (matched) this.retries.delete(threadId);
    const sendId = matched ?? makeSendId();
    this.kept.set(threadId, { threadId, body, sendId });
    this.changed.add(threadId);
    this.persist();
    return { sendId, again: matched !== undefined };
  }

  finishSend(threadId: string, sendId: string): void {
    if (this.retries.get(threadId)?.sendId === sendId) this.retries.delete(threadId);
    const current = this.kept.get(threadId);
    const movedMatch =
      !current &&
      this.movedTo !== null &&
      (this.store?.readReplies?.(this.movedTo) ?? []).some((one) => one.threadId === threadId && one.sendId === sendId);
    if (current?.sendId === sendId || movedMatch) {
      this.kept.delete(threadId);
      this.changed.add(threadId);
      this.persist();
    }
  }

  failSend(threadId: string, body: string, sendId: string, ambiguous: boolean): void {
    if (ambiguous) {
      this.retries.set(threadId, { body, sendId });
      return;
    }
    if (this.kept.get(threadId)?.sendId === sendId) {
      this.kept.set(threadId, { threadId, body });
      this.changed.add(threadId);
      this.persist();
    }
  }

  reconcileLanded(threads: readonly AnchoredThreadView[]): void {
    if (this.kept.size === 0) return;
    let deletedAny = false;
    let draftChanged = false;
    for (const item of [...this.kept.values()]) {
      if (!item.sendId) continue;
      const target = findConversation(threads, item.threadId);
      if (!target || !target.displayComments.some((c) => !c.pending && c.sendId === item.sendId)) continue;
      this.kept.delete(item.threadId);
      this.changed.add(item.threadId);
      deletedAny = true;
      if (this.retries.get(item.threadId)?.sendId === item.sendId) {
        this.retries.delete(item.threadId);
        if (this.drafts.get(item.threadId) === item.body) {
          this.drafts.delete(item.threadId);
          draftChanged = true;
        }
      }
    }
    if (!deletedAny) return;
    this.persist();
    if (draftChanged) this.onChange();
  }

  moveTo(to: DocumentRef): void {
    this.movedTo = to;
    this.changed.clear();
    this.drafts.clear();
    this.kept.clear();
    this.retries.clear();
  }

  deleted(): void {
    this.noteGone = true;
    this.changed.clear();
    this.drafts.clear();
    this.kept.clear();
    this.retries.clear();
  }

  private persist(): void {
    if (!this.store?.writeReplies || this.noteGone) return;
    const stored =
      this.movedTo === null
        ? this.store.writeReplies(this.doc, [...this.kept.values()])
        : this.writeMoved(this.store, this.movedTo);
    if (stored === false && this.kept.size > 0) this.onNotKept();
  }

  private writeMoved(store: KeptStore, to: DocumentRef): boolean {
    const there = (store.readReplies?.(to) ?? []).filter((one) => !this.changed.has(one.threadId));
    return store.writeReplies!(to, [...there, ...[...this.kept.values()].filter((one) => this.changed.has(one.threadId))]);
  }
}
