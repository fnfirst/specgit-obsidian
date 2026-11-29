import type { DocumentRef } from "../mapping";
import { type DetailsResult, reviewIsOpen, type ReviewStatus } from "../review/review-api";
import type { PrInfo } from "../shared/review-flow";

export type End = "open" | "published" | "discarded" | "closed" | "closedUnnamed" | "removed-on-branch" | "none";

export type ReviewStatusInput = ReviewStatus & {
  pending?: boolean;
  prClosed?: boolean;
  ended?: "discarded" | "merged";
};

export async function resolveReviewEnd(input: {
  doc: DocumentRef;
  status: (doc: DocumentRef) => Promise<ReviewStatusInput | null>;
  details?: (repo: string, numbers: readonly number[]) => Promise<DetailsResult>;
  login: string;
  group?: boolean;
  knownPr?: number | null;
}): Promise<End | "unknown"> {
  const read = await input.status(input.doc);
  if (read === null) return "unknown";
  if (read.ended === "merged") return "published";
  if (read.pr !== null) {
    if (reviewIsOpen(read)) return read.pr.emptyDiff === true ? "removed-on-branch" : "open";
    if (read.pr.state === "closed") {
      const got = await input.details?.(input.doc.repo, [read.pr.number]);
      const detail = got instanceof Map ? got.get(read.pr.number) : undefined;
      return endOf(detail ?? read.pr, input.login, input.group === true || read.pr.group !== undefined);
    }
    return endOf(read.pr, input.login, input.group === true);
  }
  const hasKnownPr = input.knownPr !== undefined && input.knownPr !== null;
  if (hasKnownPr && input.details) {
    const got = await input.details(input.doc.repo, [input.knownPr!]);
    const detail = got instanceof Map ? got.get(input.knownPr!) : undefined;
    if (detail) {
      if (reviewIsOpen({ reviewBranch: null, pr: detail })) return detail.emptyDiff === true ? "removed-on-branch" : "open";
      return endOf(detail, input.login, input.group === true || detail.group !== undefined);
    }
  }
  if (read.ended === "discarded" || read.prClosed === true) return "closedUnnamed";
  if (read.reviewBranch !== null) {
    if (hasKnownPr) return "closedUnnamed";
    return "open";
  }
  return "none";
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
  | { kind: "answered"; ends: Map<number, End | "unknown">; retryAfterMs?: number };

export async function readReviewEnds(
  files: ReadonlyArray<{ doc: DocumentRef; number: number; group?: boolean }>,
  details: ((repo: string, numbers: readonly number[]) => Promise<DetailsResult>) | undefined,
  login: () => string,
  batchSize: number,
): Promise<ReviewEndsResult> {
  if (files.length === 0) return { kind: "answered", ends: new Map() };
  if (!details) return { kind: "unsupported" };
  const ends = new Map<number, End | "unknown">();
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
      for (const [number, pr] of read) {
        const isOpen = reviewIsOpen({ reviewBranch: null, pr });
        ends.set(number, isOpen ? (pr.emptyDiff === true ? "removed-on-branch" : "open") : endOf(pr, login(), groups.has(pr.number)));
      }
    }
  }
  return { kind: "answered", ends, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}
