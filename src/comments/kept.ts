import type { LocalState } from "../disk/bases";
import { hashText } from "../hash";
import type { DocumentRef } from "../mapping";
import type { KeptComment, KeptReply, KeptStore } from "./hub";

const KEY_PREFIX = "specgit-comments-kept-";
const REPLIES_PREFIX = "specgit-comments-replies-";

const isText = (value: unknown): value is string => typeof value === "string";
const isLine = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;

function isAround(value: unknown): value is { before: string; after: string } {
  const around = value as { before?: unknown; after?: unknown } | null;
  return typeof around === "object" && around !== null && isText(around.before) && isText(around.after);
}

function readItems(stored: unknown): KeptComment[] {
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { id, quote, lineStart, lineEnd, body, sendId, suggest, around } = item as Record<string, unknown>;
    if (!isText(id) || id === "" || !isText(quote) || quote === "" || !isText(body) || (suggest !== true && body.trim() === "") || !isLine(lineStart) || !isLine(lineEnd)) return [];
    return [{ id, quote, lineStart, lineEnd, body, ...(suggest === true ? { suggest, ...(isAround(around) ? { around } : {}) } : {}), ...(isText(sendId) && sendId !== "" ? { sendId } : {}) }];
  });
}

function readReplyItems(stored: unknown): KeptReply[] {
  if (!Array.isArray(stored)) return [];
  const byThread = new Map<string, KeptReply>();
  for (const item of stored) {
    if (typeof item !== "object" || item === null) continue;
    const { threadId, body, sendId } = item as Record<string, unknown>;
    if (!isText(threadId) || threadId === "" || !isText(body) || body.trim() === "") continue;
    byThread.set(threadId, { threadId, body, ...(isText(sendId) && sendId !== "" ? { sendId } : {}) });
  }
  return [...byThread.values()];
}

export class KeptComments implements KeptStore {
  constructor(
    private readonly storage: LocalState,
    private readonly login: () => string,
  ) {}

  private keyFor(doc: DocumentRef, prefix = KEY_PREFIX): string | null {
    const login = this.login();
    return login === "" ? null : `${prefix}${hashText(`${login.toLowerCase()}|${doc.repo}|${doc.path}`)}`;
  }

  read(doc: DocumentRef): KeptComment[] {
    const key = this.keyFor(doc);
    if (key === null) return [];
    try {
      return readItems(this.storage.load(key));
    } catch {
      return [];
    }
  }

  write(doc: DocumentRef, items: KeptComment[]): boolean {
    const key = this.keyFor(doc);
    if (key === null) return items.length === 0;
    try {
      this.storage.save(key, items.length > 0 ? items : null);
      return true;
    } catch {
      return false;
    }
  }

  readReplies(doc: DocumentRef): KeptReply[] {
    const key = this.keyFor(doc, REPLIES_PREFIX);
    if (key === null) return [];
    try {
      return readReplyItems(this.storage.load(key));
    } catch {
      return [];
    }
  }

  writeReplies(doc: DocumentRef, items: KeptReply[]): boolean {
    const key = this.keyFor(doc, REPLIES_PREFIX);
    if (key === null) return items.length === 0;
    try {
      this.storage.save(key, items.length > 0 ? items : null);
      return true;
    } catch {
      return false;
    }
  }
}

export function clearStoredKept(store: KeptStore, doc: DocumentRef): void {
  if (store.read(doc).length > 0) store.write(doc, []);
  if ((store.readReplies?.(doc).length ?? 0) > 0) store.writeReplies?.(doc, []);
}

export function moveStoredKept(store: KeptStore, oldDoc: DocumentRef, newDoc: DocumentRef): "none" | "moved" | "failed" {
  const moving = store.read(oldDoc);
  let movedComments = false;
  if (moving.length > 0) {
    const there = store.read(newDoc);
    const taken = new Set(there.map((one) => one.id));
    if (store.write(newDoc, [...there, ...moving.filter((one) => !taken.has(one.id))]) === false) return "failed";
    store.write(oldDoc, []);
    movedComments = true;
  }
  const movingReplies = store.readReplies?.(oldDoc) ?? [];
  if (movingReplies.length > 0 && store.writeReplies) {
    const thereReplies = store.readReplies?.(newDoc) ?? [];
    const takenReplies = new Set(thereReplies.map((one) => one.threadId));
    if (store.writeReplies(newDoc, [...thereReplies, ...movingReplies.filter((one) => !takenReplies.has(one.threadId))]) === false) {
      return movedComments ? "moved" : "failed";
    }
    store.writeReplies(oldDoc, []);
    return "moved";
  }
  return movedComments ? "moved" : "none";
}
