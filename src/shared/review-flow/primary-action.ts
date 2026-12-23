import { DISCARD_DRAFT } from "./lifecycle-copy";
import type { PrInfo } from "./pr-info";
import { CLOSE_REVIEW_LABEL, isCommentOnlyPr, isEmptyDraftPr, isEmptyOpenPr, viewerCanApprove } from "./review-state";

export type PrimaryKind = "submit" | "publish" | "approve" | "published" | "propose" | "resolve" | "discard";

export function resolvePrimary(
  pr: PrInfo | null,
  liveBranch: string | null,
  viewerLogin: string,
  canResolve: boolean,
  upstream?: { owner: string; repo: string } | null,
): { kind: PrimaryKind; label: string } {
  const active = pr?.state === "closed" ? null : pr;
  if (liveBranch || active?.state === "merged") {
    return { kind: "published", label: "Published" };
  }
  if (isEmptyOpenPr(active) || isCommentOnlyPr(active)) {
    return { kind: "discard", label: `${CLOSE_REVIEW_LABEL}…` };
  }
  if (isEmptyDraftPr(active)) {
    return { kind: "discard", label: DISCARD_DRAFT.item };
  }
  if (upstream) {
    return { kind: "propose", label: `Propose to ${upstream.owner}/${upstream.repo}` };
  }
  if (canResolve && active?.mergeableState === "dirty") return { kind: "resolve", label: "Resolve conflicts…" };
  if (!active || active.isDraft || active.state === "draft") {
    return { kind: "submit", label: "Submit for review…" };
  }
  if (viewerCanApprove(active, viewerLogin)) {
    return { kind: "approve", label: "Approve" };
  }
  return { kind: "publish", label: "Publish…" };
}
