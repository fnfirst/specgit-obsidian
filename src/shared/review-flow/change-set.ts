import { sameLogin } from "./people";
import type { InFlightMergeableState, PrInfo, PrMergeableState, PrReviewPolicy, PrReviewer } from "./pr-info";
import { changesRequestedReviewersOf, describePublishBlock, type PublishBlock } from "./publish-policy";
import type { StatusPillState } from "./status-panel-words";

export const REVIEW_STAGES = ["conflicts", "in_progress", "waiting", "auto_publish", "in_review"] as const;
export type ReviewStage = (typeof REVIEW_STAGES)[number];

const STAGE_LABEL: Record<ReviewStage, string> = {
  conflicts: "Resolve conflicts",
  in_progress: "In progress",
  waiting: "Waiting on review",
  auto_publish: "Publishes when approved",
  in_review: "In review",
};

export const stageLabel = (stage: ReviewStage): string => STAGE_LABEL[stage];

export interface GroupRef {
  id: string;
  name: string;
  files: number;
}

export interface ChangeSetEntry {
  path: string;
  kind: "board" | "note";
  name: string;
  prNumber: number;
  prUrl: string;
  isDraft: boolean;
  authorLogin: string | null;
  stage: ReviewStage;
  block: PublishBlock | null;
  next: "submit" | "publish" | null;
  existsOnBase: boolean;
  requestedReviewers: string[];
  reviewPolicy?: PrReviewPolicy | null;
  reviewers?: PrReviewer[];
  openComments: number;
  group?: GroupRef;
  ownerUnknown?: true;
  writers?: readonly string[];
}

interface ConflictedReview {
  lookingAt: boolean;
  authorLogin: string | null;
  ownerUnknown?: true;
  writers?: readonly string[];
  requestedReviewers?: readonly string[];
}

export function redConflict(review: ConflictedReview, viewerLogin: string): boolean {
  if (review.lookingAt) return true;
  if (review.authorLogin === null && review.ownerUnknown !== true) return true;
  return (
    sameLogin(review.authorLogin, viewerLogin) ||
    (review.writers ?? []).some((login) => sameLogin(login, viewerLogin)) ||
    viewerRequestedOn(review.requestedReviewers, viewerLogin)
  );
}

export type ChangeSetAction = "submit" | "approve" | "publish";

export interface ChangeSet {
  entries: ChangeSetEntry[];
  dependencies: string[];
  stage: ReviewStage | null;
}

const nameOf = (path: string) => path.split("/").pop() ?? path;

export function reviewStage(pr: { isDraft: boolean; mergeableState?: InFlightMergeableState | null; autoMergeEnabled?: boolean | null }): ReviewStage {
  if (pr.mergeableState === "dirty") return "conflicts";
  if (pr.isDraft) return "in_progress";
  if (pr.mergeableState === "blocked") return pr.autoMergeEnabled ? "auto_publish" : "waiting";
  return "in_review";
}

function nextStep(isDraft: boolean, stage: ReviewStage): ChangeSetEntry["next"] {
  if (isDraft) return "submit";
  return stage === "conflicts" ? null : "publish";
}

export interface ChangeSetCardStatus {
  repoPath: string | null;
  state: "ok" | "moved" | "missing" | "draft_only";
  review: {
    pr: {
      number: number;
      url: string;
      isDraft: boolean;
      merged: boolean;
      mergeableState: PrMergeableState | null;
      authorLogin: string | null;
      autoMergeEnabled: boolean;
      requestedReviewers?: string[];
      reviewPolicy?: PrReviewPolicy | null;
      reviewers?: PrReviewer[];
    } | null;
    openThreads: number;
  } | null;
  inFlight?: readonly { prNumber?: number; writers?: readonly string[] }[];
}

export interface ChangeSetStatus {
  boardOnBase: boolean;
  cards: Record<string, ChangeSetCardStatus>;
}

export function buildChangeSet(boardPath: string, boardPr: PrInfo | null, status: ChangeSetStatus | null, boardComments = 0): ChangeSet {
  const entries: ChangeSetEntry[] = [];
  const seen = new Set<string>();
  for (const card of Object.values(status?.cards ?? {})) {
    const pr = card.review?.pr;
    if (!pr || pr.merged || !card.repoPath || seen.has(card.repoPath) || card.repoPath === boardPath) continue;
    seen.add(card.repoPath);
    const stage = reviewStage(pr);
    const writers = card.inFlight?.find((one) => one.prNumber === pr.number)?.writers;
    entries.push({
      path: card.repoPath,
      kind: "note",
      name: nameOf(card.repoPath),
      prNumber: pr.number,
      prUrl: pr.url,
      isDraft: pr.isDraft,
      authorLogin: pr.authorLogin,
      stage,
      block: null,
      next: nextStep(pr.isDraft, stage),
      existsOnBase: card.state !== "draft_only",
      requestedReviewers: pr.requestedReviewers ?? [],
      ...(pr.reviewPolicy !== undefined ? { reviewPolicy: pr.reviewPolicy } : {}),
      ...(pr.reviewers ? { reviewers: pr.reviewers } : {}),
      ...(writers ? { writers } : {}),
      openComments: card.review?.openThreads ?? 0,
    });
  }
  if (boardPr && boardPr.state !== "merged" && boardPr.state !== "closed") {
    const stage = reviewStage(boardPr);
    entries.unshift({
      path: boardPath,
      kind: "board",
      name: nameOf(boardPath),
      prNumber: boardPr.number,
      prUrl: boardPr.url,
      isDraft: boardPr.isDraft,
      authorLogin: boardPr.authorLogin ?? null,
      stage,
      block: describePublishBlock(boardPr.mergeableState, boardPr.reviewPolicy, boardPr.autoMergeEnabled),
      next: nextStep(boardPr.isDraft, stage),
      existsOnBase: status?.boardOnBase ?? true,
      requestedReviewers: boardPr.requestedReviewers ?? [],
      ...(boardPr.reviewPolicy !== undefined ? { reviewPolicy: boardPr.reviewPolicy } : {}),
      ...(boardPr.reviewers ? { reviewers: boardPr.reviewers } : {}),
      openComments: boardComments,
    });
  }
  const dependencies = Object.values(status?.cards ?? {})
    .filter((c) => c.state === "draft_only" && c.repoPath)
    .map((c) => c.repoPath!);
  const stage = REVIEW_STAGES.find((s) => entries.some((e) => e.stage === s)) ?? null;
  return { entries, dependencies, stage };
}

export type NextAction = { kind: ChangeSetAction; targets: readonly ChangeSetEntry[] } | { kind: "none"; targets: readonly ChangeSetEntry[] };

export function viewerRequestedOn(requestedReviewers: readonly string[] | undefined, viewerLogin: string): boolean {
  return Boolean(requestedReviewers && requestedReviewers.some((r) => sameLogin(r, viewerLogin)));
}

export function viewerAnswered(
  review: {
    requestedReviewers?: readonly string[];
    reviewPolicy?: PrReviewPolicy | null;
    reviewers?: readonly { login: string; state: PrReviewer["state"] }[];
  },
  viewerLogin: string,
): boolean {
  if (viewerRequestedOn(review.requestedReviewers, viewerLogin)) return false;
  const verdicts = [...(review.reviewPolicy?.reviewers ?? []), ...(review.reviewers ?? [])];
  return verdicts.some((one) => one.state !== "requested" && sameLogin(one.login, viewerLogin));
}

export function askAgainOf(
  reviewers: readonly { login: string; state: PrReviewer["state"] }[],
  skip: { author?: string | null; viewer?: string; notAgain?: readonly string[] } = {},
): string[] {
  const left = [skip.author ?? "", skip.viewer ?? "", ...(skip.notAgain ?? [])].filter(Boolean);
  const out: string[] = [];
  for (const one of reviewers) {
    if (one.state !== "changes_requested" || left.some((login) => sameLogin(login, one.login)) || out.some((login) => sameLogin(login, one.login))) continue;
    out.push(one.login);
  }
  return out;
}

export function withAskedAgain(chosen: readonly string[], again: readonly string[]): string[] {
  return [...chosen, ...again.filter((login) => !chosen.some((one) => sameLogin(one, login)))];
}

export function waitsOnViewer(
  e: {
    stage: ReviewStage;
    authorLogin: string | null;
    block: PublishBlock | null;
    requestedReviewers?: readonly string[];
    changesRequestedBy?: readonly string[];
    reviewPolicy?: PrReviewPolicy | null;
    reviewers?: readonly PrReviewer[];
  },
  viewerLogin: string,
): boolean {
  if (e.authorLogin === null || sameLogin(e.authorLogin, viewerLogin)) return false;
  const requesters = e.changesRequestedBy ?? changesRequestedReviewersOf(e).map((one) => one.login);
  if (requesters.some((r) => sameLogin(r, viewerLogin))) {
    return e.stage !== "conflicts" && e.stage !== "in_progress";
  }
  if (e.stage !== "waiting" && e.stage !== "auto_publish") return false;
  if (e.requestedReviewers && e.requestedReviewers.length > 0) {
    if (!viewerRequestedOn(e.requestedReviewers, viewerLogin)) return false;
    return e.block === null || e.block.kind === "reviews" || e.block.kind === "changes_requested";
  }
  if (e.block?.kind === "changes_requested" || requesters.length > 0) return false;
  return e.block === null || e.block.kind === "reviews";
}

export const canTakeBack = (authorLogin: string | null | undefined, viewerLogin: string) => sameLogin(authorLogin, viewerLogin);

export const canMoveBackToDraft = (entry: Pick<ChangeSetEntry, "isDraft" | "authorLogin" | "group">, viewerLogin: string): boolean => !entry.isDraft && (entry.group !== undefined || canTakeBack(entry.authorLogin, viewerLogin));

export const mayPublish = (state: StatusPillState | undefined, authorLogin: string | null | undefined, viewerLogin: string): boolean =>
  state === "ready" || ((state === "in-review" || state === "changes-requested") && canTakeBack(authorLogin, viewerLogin));

export function nextAction(entries: readonly ChangeSetEntry[], viewerLogin: string): NextAction {
  const drafts = entries.filter((e) => e.next === "submit");
  if (drafts.length) return { kind: "submit", targets: drafts };
  const toApprove = entries.filter((e) => waitsOnViewer(e, viewerLogin) && !viewerAnswered(e, viewerLogin));
  if (toApprove.length) return { kind: "approve", targets: toApprove };
  const ready = publishable(entries);
  return ready.length ? { kind: "publish", targets: ready } : { kind: "none", targets: [] };
}

export function publishable(entries: readonly ChangeSetEntry[]): ChangeSetEntry[] {
  return entries.filter((e) => e.next === "publish");
}

export type ReviewSectionId = "conflicts" | "draft" | "review" | "published";

const SECTION_OF: Record<ReviewStage, Exclude<ReviewSectionId, "published">> = {
  conflicts: "conflicts",
  in_progress: "draft",
  waiting: "review",
  auto_publish: "review",
  in_review: "review",
};

export interface ReviewListRow {
  entry: ChangeSetEntry;
  published: boolean;
}

export function reviewSections(set: ChangeSet, published: readonly ChangeSetEntry[]): { section: ReviewSectionId; rows: ReviewListRow[] }[] {
  const open = new Set(set.entries.map((e) => e.path));
  const boardFirst = (rows: ReviewListRow[]) => [...rows.filter((r) => r.entry.kind === "board"), ...rows.filter((r) => r.entry.kind === "note")];
  const order: ReviewSectionId[] = ["conflicts", "draft", "review", "published"];
  return order
    .map((section) => ({
      section,
      rows: boardFirst(
        section === "published"
          ? published.filter((e) => !open.has(e.path)).map((entry) => ({ entry, published: true }))
          : set.entries.filter((e) => SECTION_OF[e.stage] === section).map((entry) => ({ entry, published: false })),
      ),
    }))
    .filter((s) => s.rows.length > 0);
}

export function changeSetScope(set: ChangeSet): string | null {
  const notes = set.entries.filter((e) => e.kind === "note").length;
  const board = set.entries.some((e) => e.kind === "board");
  const counted = `${notes} ${notes === 1 ? "note" : "notes"}`;
  if (board) return notes ? `Board + ${counted}` : "Board";
  return notes ? counted : null;
}

export function changeSetCounts(set: ChangeSet): string {
  return countStages(set.entries.map((e) => e.stage));
}

export function countStages(stages: readonly ReviewStage[]): string {
  return REVIEW_STAGES.map((s) => [s, stages.filter((stage) => stage === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${STAGE_LABEL[s].toLowerCase()}`)
    .join(" · ");
}

function joinNatural(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

function stagePhrase(stage: ReviewStage, n: number): string {
  switch (stage) {
    case "conflicts":
      return `${n} with conflicts`;
    case "in_progress":
      return `${n} ${n === 1 ? "draft" : "drafts"}`;
    case "waiting":
      return `${n} waiting on review`;
    case "auto_publish":
      return `${n} publishing when approved`;
    case "in_review":
      return `${n} in review`;
  }
}

export function changeSetSummary(set: ChangeSet, container: "board" | "base" = "board"): string | null {
  const { entries } = set;
  if (entries.length === 0) return null;
  const notes = entries.filter((e) => e.kind === "note").length;
  const board = entries.some((e) => e.kind === "board");
  const counted = `${notes} ${notes === 1 ? "note" : "notes"}`;
  const subject = board
    ? notes > 0
      ? `This ${container} and ${counted}`
      : `This ${container}`
    : `${counted} on this ${container}`;
  const verb = !board && notes === 1 ? "has" : board && notes === 0 ? "has" : "have";
  if (entries.length > 1 && entries.every((e) => e.stage === "in_progress")) {
    return `${subject} ${verb} drafts in progress.`;
  }
  const stages = entries.map((e) => e.stage);
  const parts = REVIEW_STAGES.map((s) => [s, stages.filter((stage) => stage === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => stagePhrase(s, n));
  return `${subject} ${verb} unpublished changes: ${joinNatural(parts)}.`;
}
