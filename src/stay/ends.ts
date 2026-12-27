import type { MainFile } from "../auth/git-copy";
import type { DocumentRef } from "../mapping";
import { type DetailsResult, reviewIsOpen, type ReviewStatus } from "../review/review-api";
import type { PrInfo } from "../shared/review-flow";

export type End = "open" | "published" | "discarded" | "closed" | "closedUnnamed" | "removed-on-branch" | "none";

export type ReviewStatusInput = ReviewStatus & {
  pending?: boolean;
  prClosed?: boolean;
  ended?: "discarded" | "merged";
};

export async function resolveReviewEndDetail(input: {
  doc: DocumentRef;
  status: (doc: DocumentRef) => Promise<ReviewStatusInput | null>;
  details?: (repo: string, numbers: readonly number[]) => Promise<DetailsResult>;
  login: string;
  group?: boolean;
  knownPr?: number | null;
}): Promise<{ end: End | "unknown"; closedByMe: boolean }> {
  const read = await input.status(input.doc);
  if (read === null) return { end: "unknown", closedByMe: false };
  if (read.ended === "merged") return { end: "published", closedByMe: false };
  if (read.pr !== null) {
    if (reviewIsOpen(read)) return { end: "open", closedByMe: false };
    if (read.pr.state === "closed") {
      const got = await input.details?.(input.doc.repo, [read.pr.number]);
      const detail = got instanceof Map ? got.get(read.pr.number) : undefined;
      const pr = detail ?? read.pr;
      return {
        end: endOf(pr, input.login, input.group === true || read.pr.group !== undefined),
        closedByMe: closedByMe(pr, input.login),
      };
    }
    return { end: endOf(read.pr, input.login, input.group === true), closedByMe: false };
  }
  const hasKnownPr = input.knownPr !== undefined && input.knownPr !== null;
  if (hasKnownPr && input.details) {
    const got = await input.details(input.doc.repo, [input.knownPr!]);
    const detail = got instanceof Map ? got.get(input.knownPr!) : undefined;
    if (detail) {
      if (reviewIsOpen({ reviewBranch: null, pr: detail })) return { end: "open", closedByMe: false };
      return {
        end: endOf(detail, input.login, input.group === true || detail.group !== undefined),
        closedByMe: detail.state === "closed" && closedByMe(detail, input.login),
      };
    }
  }
  if (read.ended === "discarded" || read.prClosed === true) return { end: "closedUnnamed", closedByMe: false };
  if (read.reviewBranch !== null) {
    if (hasKnownPr) return { end: "closedUnnamed", closedByMe: false };
    return { end: "open", closedByMe: false };
  }
  return { end: "none", closedByMe: false };
}

export async function resolveReviewEnd(input: Parameters<typeof resolveReviewEndDetail>[0]): Promise<End | "unknown"> {
  return (await resolveReviewEndDetail(input)).end;
}

const CLOCKS_APART_MS = 60_000;

interface Reviews {
  status(doc: DocumentRef): Promise<ReviewStatus | null>;
  details?(repo: string, numbers: readonly number[]): Promise<Map<number, PrInfo> | Exclude<DetailsResult, Map<number, unknown>>>;
}

async function discardOf(doc: DocumentRef, prNumber: number | null, review: Reviews): Promise<{ headSha: string | null; path: string } | false | null> {
  const read = await review.status(doc);
  if (read === null) return null;
  if (read.discardedAt === undefined) return false;
  const got = prNumber === null ? null : await review.details?.(doc.repo, [prNumber]);
  const pr = got instanceof Map ? got.get(prNumber!) : undefined;
  const itsDiscard = typeof pr?.closedAt !== "string" || read.discardedAt >= Date.parse(pr.closedAt) - CLOCKS_APART_MS;
  return itsDiscard && { headSha: pr?.headSha ?? null, path: read.discardedAs ?? doc.path };
}

export async function discardedInSpecgit(doc: DocumentRef, prNumber: number | null, review: Reviews): Promise<boolean | null> {
  const discard = await discardOf(doc, prNumber, review);
  return discard && true;
}

export async function readDiscardedDraft(doc: DocumentRef, prNumber: number, review: Reviews, readAt: (doc: DocumentRef, commit: string) => Promise<MainFile>): Promise<string | null> {
  const discard = await discardOf(doc, prNumber, review);
  if (!discard || discard.headSha === null) return null;
  const file = await readAt({ ...doc, path: discard.path }, discard.headSha);
  return file.kind === "file" ? file.text : null;
}

const same = (a: string | null | undefined, b: string): boolean => typeof a === "string" && b !== "" && a.toLowerCase() === b.toLowerCase();

export const closedByMe = (pr: Pick<PrInfo, "closedBy">, login: string): boolean => same(pr.closedBy, login);

export function endOf(pr: Pick<PrInfo, "state" | "closedBy" | "viewerWrote"> | null | undefined, login: string, group = false): End {
  if (pr?.state === "merged") return "published";
  if (pr?.state !== "closed") return "none";
  if (closedByMe(pr, login)) return "discarded";
  if (!group && pr.viewerWrote === false) return "discarded";
  return typeof pr.closedBy === "string" ? "closed" : "closedUnnamed";
}

export type ReviewEndsResult =
  | { kind: "unsupported" }
  | { kind: "answered"; ends: Map<number, End | "unknown">; closedByMe?: ReadonlySet<number>; retryAfterMs?: number };

export async function readReviewEnds(
  files: ReadonlyArray<{ doc: DocumentRef; number: number; group?: boolean }>,
  details: ((repo: string, numbers: readonly number[]) => Promise<DetailsResult>) | undefined,
  login: () => string,
  batchSize: number,
): Promise<ReviewEndsResult> {
  if (files.length === 0) return { kind: "answered", ends: new Map() };
  if (!details) return { kind: "unsupported" };
  const ends = new Map<number, End | "unknown">();
  const ownCloses = new Set<number>();
  let retryAfterMs: number | undefined;
  const byRepo = new Map<string, number[]>();
  const groups = new Set(files.filter((one) => one.group === true).map((one) => one.number));
  for (const { doc, number } of files) byRepo.set(doc.repo, [...(byRepo.get(doc.repo) ?? []), number]);
  outer: for (const [repo, numbers] of byRepo) {
    for (let at = 0; at < numbers.length; at += batchSize) {
      let read: DetailsResult;
      try {
        read = await details(repo, numbers.slice(at, at + batchSize));
      } catch {
        break outer;
      }
      if (read === null) return { kind: "unsupported" };
      if (!(read instanceof Map)) {
        if (typeof read === "object" && read.retryAfterMs !== undefined) retryAfterMs = read.retryAfterMs;
        break outer;
      }
      const viewer = login();
      for (const [number, pr] of read) {
        const isOpen = reviewIsOpen({ reviewBranch: null, pr });
        ends.set(number, isOpen ? "open" : endOf(pr, viewer, groups.has(pr.number)));
        if (!isOpen && pr.state === "closed" && closedByMe(pr, viewer)) ownCloses.add(number);
      }
    }
  }
  return {
    kind: "answered",
    ends,
    ...(ownCloses.size > 0 ? { closedByMe: ownCloses } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
