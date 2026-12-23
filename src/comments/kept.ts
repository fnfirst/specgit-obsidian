import type { LocalState } from "../disk/bases";
import { hashText } from "../hash";
import type { DocumentRef } from "../mapping";
import type { KeptComment, KeptStore } from "./hub";

const KEY_PREFIX = "specgit-comments-kept-";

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

export class KeptComments implements KeptStore {
  constructor(
    private readonly storage: LocalState,
    private readonly login: () => string,
  ) {}

  private keyFor(doc: DocumentRef): string | null {
    const login = this.login();
    return login === "" ? null : `${KEY_PREFIX}${hashText(`${login.toLowerCase()}|${doc.repo}|${doc.path}`)}`;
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
}
