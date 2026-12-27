import { noteBranch } from "../auth/note-branch";
import { type DocumentRef, noteName } from "../mapping";
import { STATUS_HELD_REASONS } from "../shared/review-flow";
import type { StatusDoc } from "../shared/status-panel";
import { isCaseCollisionHold } from "./held-rows";

const encodeSegments = (value: string): string => value.split("/").map(encodeURIComponent).join("/");

function caseHeldGithubUrl(doc: DocumentRef): string {
  return `https://github.com/${doc.repo}/blob/${encodeSegments(noteBranch(doc.repo))}/${encodeSegments(doc.path)}`;
}

export function isCaseHeldReason(path: string, rawHold: string | null, caseHeldSet: ReadonlySet<string>): boolean {
  return isCaseCollisionHold(rawHold) || caseHeldSet.has(path);
}

export function decorateCaseHeld(
  path: string,
  item: StatusDoc,
  rawHold: string | null,
  caseHeldSet: ReadonlySet<string>,
  fallback?: { docFor: (one: string) => DocumentRef | null; urls: Map<string, string> },
): StatusDoc | null {
  if (!isCaseHeldReason(path, rawHold, caseHeldSet)) return null;
  if (fallback && !fallback.urls.has(path)) {
    const doc = fallback.docFor(path);
    if (doc !== null) fallback.urls.set(path, caseHeldGithubUrl(doc));
  }
  const { check: _c, bringIn: _bi, bringListed: _bl, ...rest } = item;
  return {
    ...rest,
    state: "held",
    reason: STATUS_HELD_REASONS.caseCollision,
    button: "open-web",
  };
}

export function publishedCaseHeldRows(input: {
  caseHeld: readonly string[];
  emittedIds: Set<string>;
  vaultHas: (path: string) => boolean;
  docFor: (path: string) => DocumentRef | null;
  folderOf: (path: string) => { folder?: string };
  holdById: Map<string, string | null>;
  urls: Map<string, string>;
}): StatusDoc[] {
  const out: StatusDoc[] = [];
  for (const path of input.caseHeld) {
    if (input.emittedIds.has(path) || input.vaultHas(path)) continue;
    input.emittedIds.add(path);
    input.holdById.set(path, STATUS_HELD_REASONS.caseCollision);
    const doc = input.docFor(path);
    if (doc !== null && !input.urls.has(path)) input.urls.set(path, caseHeldGithubUrl(doc));
    out.push({
      kind: "doc",
      id: path,
      name: noteName(path),
      ...input.folderOf(path),
      people: [],
      state: "held",
      hasReview: false,
      reason: STATUS_HELD_REASONS.caseCollision,
      button: "open-web",
    });
  }
  return out;
}
