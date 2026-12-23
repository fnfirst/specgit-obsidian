import { changeSetSummary, redConflict, REVIEW_STAGES, reviewStage, viewerRequestedOn, waitsOnViewer, type ChangeSet, type ChangeSetEntry, type ReviewStage } from "./change-set";
import { sameLogin } from "./people";
import type { PrInfo } from "./pr-info";
import { CONFLICTS_NAME } from "./merge-copy";
import { formatChangesRequestedTip, formatStatusWho } from "./changes-requested-tip";
import { changesRequestedReviewersOf, describePublishBlock, PUBLISH_BLOCK_LABEL, UNKNOWN_PUBLISH_BLOCK_DETAIL, type PublishBlock } from "./publish-policy";

export type ReviewTone = "muted" | "info" | "danger";

export type ReviewIcon = "alert-triangle" | "check" | "circle-dashed" | "git-pull-request" | "hourglass" | "message-square-warning" | "rocket" | "send" | "shield-check" | "user-check";

export interface ReviewState {
  kind: ReviewStage | "published" | "none";
  label: string;
  short: string;
  icon: ReviewIcon;
  tone: ReviewTone;
  title: string;
}

const BLOCK_ICON: Record<PublishBlock["kind"], ReviewIcon> = {
  reviews: "user-check",
  changes_requested: "message-square-warning",
  checks: "hourglass",
  check_failed: "message-square-warning",
  unknown: "hourglass",
};

const NOT_LIVE_DRAFT = "These changes aren't in review yet. specgit adds your edits when you submit or publish, or as you type once you connect live.";

function stageState(
  stage: ReviewStage,
  {
    block,
    yourReview,
    needsReview = false,
    requested,
    changesRequestedBy = [],
    viewerLogin = "",
    savesAsYouType = true,
    approved = false,
    policyLoading = false,
  }: {
    block: PublishBlock | null;
    yourReview: boolean;
    needsReview?: boolean;
    requested: readonly string[];
    changesRequestedBy?: readonly string[];
    viewerLogin?: string;
    savesAsYouType?: boolean;
    approved?: boolean;
    policyLoading?: boolean;
  },
): ReviewState {
  if (yourReview) {
    return {
      kind: stage,
      label: "Your review",
      short: "Your review",
      icon: "user-check",
      tone: "info",
      title: "A teammate asked you to review these changes. Open Status to approve or ask for changes.",
    };
  }
  if (needsReview) {
    return {
      kind: stage,
      label: "Needs review",
      short: "Needs review",
      icon: "user-check",
      tone: "info",
      title: "These changes need an approval before they can go live. Open Status to review and approve them.",
    };
  }
  switch (stage) {
    case "conflicts":
      return {
        kind: stage,
        label: CONFLICTS_NAME,
        short: CONFLICTS_NAME,
        icon: "alert-triangle",
        tone: "danger",
        title: "Both this review and the version everyone sees changed in the same place. Open Status to pick what to keep.",
      };
    case "in_progress":
      return {
        kind: stage,
        label: "Draft",
        short: "Draft",
        icon: "git-pull-request",
        tone: "muted",
        title: savesAsYouType
          ? "These changes aren't in review yet. specgit saves as you edit, and nothing goes live until you publish."
          : NOT_LIVE_DRAFT,
      };
    case "waiting":
      return {
        kind: stage,
        label: block?.label ?? "Waiting on review",
        short: block?.kind === "check_failed" ? "A check failed" : block?.kind === "changes_requested" ? PUBLISH_BLOCK_LABEL.changes : "Waiting",
        icon: block ? BLOCK_ICON[block.kind] : "hourglass",
        tone: "muted",
        title: block?.detail ?? UNKNOWN_PUBLISH_BLOCK_DETAIL,
      };
    case "auto_publish":
      return {
        kind: stage,
        label: "Auto-publish",
        short: "Auto-publish",
        icon: "rocket",
        tone: "muted",
        title: block?.detail ?? "specgit will publish these changes as soon as a teammate approves them.",
      };
    case "in_review": {
      if (changesRequestedBy.length > 0) {
        const who = viewerLogin
          ? changesRequestedBy.map((login) => (sameLogin(login, viewerLogin) ? "you" : login))
          : changesRequestedBy;
        const title =
          who.length === 1 && who[0] === "you"
            ? "You asked for changes on this review. Open Status when you're ready to approve."
            : `${formatChangesRequestedTip(who).replace(/\.$/, "")} before publishing. Open Status to see the review.`;
        return {
          kind: stage,
          label: PUBLISH_BLOCK_LABEL.changes,
          short: PUBLISH_BLOCK_LABEL.changes,
          icon: "message-square-warning",
          tone: "muted",
          title,
        };
      }
      const requestedPeople = requested.filter((login) => login.trim() !== "");
      if (requestedPeople.length > 0) {
        return {
          kind: stage,
          label: IN_REVIEW_LABEL,
          short: IN_REVIEW_LABEL,
          icon: "git-pull-request",
          tone: "muted",
          title: `This is with ${formatStatusWho(requestedPeople)} for review. You can publish whenever you're ready.`,
        };
      }
      if (policyLoading && !approved) {
        return {
          kind: stage,
          label: IN_REVIEW_LABEL,
          short: IN_REVIEW_LABEL,
          icon: "git-pull-request",
          tone: "muted",
          title: "This is in review while specgit checks review rules.",
        };
      }
      return {
        kind: stage,
        label: "Ready to publish",
        short: approved ? APPROVED_SHORT_LABEL : READY_SHORT_LABEL,
        icon: "rocket",
        tone: "info",
        title: approved
          ? "These changes are approved. Open Status to publish whenever you're ready."
          : "No approvals are needed here. Open Status to publish whenever you're ready.",
      };
    }
    default: {
      const _exhaustive: never = stage;
      return _exhaustive;
    }
  }
}

export function publishedState(_branch: string | null): ReviewState {
  return {
    kind: "published",
    label: "Published",
    short: "Published",
    icon: "check",
    tone: "muted",
    title: "Your changes are live in the version everyone sees.",
  };
}

export const IN_REVIEW_LABEL = "In review";
export const READY_SHORT_LABEL = "Ready";
export const APPROVED_SHORT_LABEL = "Approved";
export const PENDING_REVIEW_LABEL = "Saved, not in review yet";
export type NewFileNoun = "document" | "board" | "base";
const NEW_FILE_ACTION: Record<NewFileNoun, string> = {
  document: "start typing",
  board: "add something",
  base: "make a change",
};
export const newFileUnsavedDetail = (noun: NewFileNoun = "document"): string =>
  `This is a new ${noun}. specgit saves it to GitHub as soon as you ${NEW_FILE_ACTION[noun]}.`;
export const NO_CHANGES_LABEL = "No changes";
export const EMPTY_REVIEW_LABEL = "No changes to publish";
export const EMPTY_REVIEW_DETAIL = "These changes match the version everyone sees right now. You can keep editing or close this review.";
export const EMPTY_DRAFT_DETAIL = "No changes to submit yet.";
export const COMMENT_ONLY_LABEL = "Comments";
export const COMMENT_ONLY_DETAIL = "Open comments, no edits yet.";
export const UP_TO_DATE_DETAIL = "This document matches the version everyone sees. Nothing is waiting for review.";
export const CLOSE_REVIEW_LABEL = "Close review";

export const CHECKING_STATUS_LABEL = "Checking status…";
const NONE: ReviewState = {
  kind: "none",
  label: "Up to date",
  short: "Up to date",
  icon: "circle-dashed",
  tone: "muted",
  title: UP_TO_DATE_DETAIL,
};
const CHECKING: ReviewState = {
  kind: "none",
  label: CHECKING_STATUS_LABEL,
  short: CHECKING_STATUS_LABEL,
  icon: "circle-dashed",
  tone: "muted",
  title: CHECKING_STATUS_LABEL,
};
export function isPolicyUnresolved(policy: PrInfo["reviewPolicy"]): boolean {
  return (
    policy === undefined ||
    policy === null ||
    (policy.reviewDecision === null && ((policy.requiredApprovals ?? 0) > 0 || policy.requiresCodeOwnerReview))
  );
}
function newFileState(noun: NewFileNoun = "document"): ReviewState {
  return { kind: "in_progress", label: "Draft", short: "Draft", icon: "git-pull-request", tone: "muted", title: newFileUnsavedDetail(noun) };
}
const PENDING: ReviewState = {
  kind: "in_progress",
  label: PENDING_REVIEW_LABEL,
  short: PENDING_REVIEW_LABEL,
  icon: "git-pull-request",
  tone: "muted",
  title: "Your changes are saved to GitHub. Open Status when you're ready to submit them for review.",
};

function docStage(pr: PrInfo) {
  return {
    stage: reviewStage({ ...pr, isDraft: pr.isDraft || pr.state === "draft" }),
    block: pr.state === "open" ? describePublishBlock(pr.mergeableState, pr.reviewPolicy, pr.autoMergeEnabled) : null,
    authorLogin: pr.authorLogin ?? null,
    requestedReviewers: pr.requestedReviewers ?? [],
    changesRequestedBy: changesRequestedReviewersOf(pr).map((one) => one.login),
  };
}

export function isEmptyOpenPr(pr: PrInfo | null | undefined): boolean {
  return Boolean(pr?.emptyDiff && pr.state === "open" && !pr.isDraft && !(pr.openThreads !== undefined && pr.openThreads > 0));
}

export function isCommentOnlyPr(pr: PrInfo | null | undefined): boolean {
  return Boolean(pr?.emptyDiff && (pr.state === "open" || pr.state === "draft") && (pr.openThreads ?? 0) > 0);
}

export function isEmptyDraftPr(pr: PrInfo | null | undefined): boolean {
  return Boolean(
    pr?.emptyDiff &&
      (pr.state === "draft" || (pr.state === "open" && pr.isDraft)) &&
      !(pr.openThreads !== undefined && pr.openThreads > 0),
  );
}

export function viewerCanApprove(pr: PrInfo | null, viewerLogin: string): boolean {
  return pr !== null && pr.state === "open" && !isEmptyOpenPr(pr) && !isCommentOnlyPr(pr) && waitsOnViewer(docStage(pr), viewerLogin);
}

export function fileReviewState(
  pr: PrInfo | null,
  liveBranch: string | null,
  viewerLogin: string,
  { noun, policyLoading = false, prLoading = false, behind = false, ...options }: { savesAsYouType?: boolean; pending?: boolean; isNew?: boolean; noun?: NewFileNoun; policyLoading?: boolean; prLoading?: boolean; behind?: boolean } = {},
): ReviewState {
  if (liveBranch || pr?.state === "merged") return publishedState(liveBranch ?? pr?.baseRef ?? null);
  if (!pr || pr.state === "closed") return options.pending ? PENDING : options.isNew ? newFileState(noun) : prLoading ? CHECKING : NONE;
  const doc = docStage(pr);
  if (isEmptyOpenPr(pr)) {
    return {
      kind: doc.stage,
      label: EMPTY_REVIEW_LABEL,
      short: NO_CHANGES_LABEL,
      icon: "circle-dashed",
      tone: "muted",
      title: EMPTY_REVIEW_DETAIL,
    };
  }
  if (isCommentOnlyPr(pr)) {
    return {
      kind: doc.stage,
      label: COMMENT_ONLY_LABEL,
      short: COMMENT_ONLY_LABEL,
      icon: "circle-dashed",
      tone: "muted",
      title: COMMENT_ONLY_DETAIL,
    };
  }
  if (isEmptyDraftPr(pr)) {
    return {
      kind: "in_progress",
      label: "Draft",
      short: "Draft",
      icon: "git-pull-request",
      tone: "muted",
      title: EMPTY_DRAFT_DETAIL,
    };
  }
  if (behind && doc.stage !== "conflicts") {
    return {
      kind: doc.stage,
      label: "Out of date",
      short: "Out of date",
      icon: "alert-triangle",
      tone: "muted",
      title: "The published version changed. Open Status to catch up before publishing.",
    };
  }
  const canApprove = viewerCanApprove(pr, viewerLogin);
  const asked = canApprove && viewerRequestedOn(pr.requestedReviewers, viewerLogin);
  const hasChangesReq = doc.block?.kind === "changes_requested" || doc.changesRequestedBy.length > 0;
  return stageState(doc.stage, {
    block: doc.block,
    yourReview: asked,
    needsReview: canApprove && !asked && !hasChangesReq,
    requested: pr.requestedReviewers ?? [],
    changesRequestedBy: doc.changesRequestedBy,
    viewerLogin,
    approved: !hasChangesReq && (pr.reviewPolicy?.reviewDecision === "approved" || Boolean(pr.reviewers?.some((one) => one.state === "approved"))),
    policyLoading: policyLoading && isPolicyUnresolved(pr.reviewPolicy),
    ...options,
  });
}

export function entryReviewState(entry: ChangeSetEntry, viewerLogin: string): ReviewState {
  const changesRequestedBy = changesRequestedReviewersOf(entry).map((one) => one.login);
  const canApprove = waitsOnViewer({ ...entry, changesRequestedBy }, viewerLogin);
  const asked = canApprove && viewerRequestedOn(entry.requestedReviewers, viewerLogin);
  const hasChangesReq = entry.block?.kind === "changes_requested" || changesRequestedBy.length > 0;
  return stageState(entry.stage, {
    block: entry.block,
    yourReview: asked,
    needsReview: canApprove && !asked && !hasChangesReq,
    requested: entry.requestedReviewers,
    changesRequestedBy,
    viewerLogin,
    approved: !hasChangesReq && entry.reviewPolicy?.reviewDecision === "approved",
  });
}

const conflictOfAnother = (entry: ChangeSetEntry, viewerLogin: string): boolean =>
  entry.stage === "conflicts" && !redConflict({ ...entry, lookingAt: entry.kind === "board" }, viewerLogin);

function onlyYourConflicts(set: ChangeSet, viewerLogin: string): ChangeSet {
  if (!set.entries.some((entry) => conflictOfAnother(entry, viewerLogin))) return set;
  const entries = set.entries.map((entry): ChangeSetEntry =>
    conflictOfAnother(entry, viewerLogin) ? { ...entry, stage: reviewStage({ isDraft: entry.isDraft }) } : entry,
  );
  return { ...set, entries, stage: REVIEW_STAGES.find((stage) => entries.some((entry) => entry.stage === stage)) ?? null };
}

export function changeSetReviewState(listed: ChangeSet, viewerLogin: string, container: "board" | "base" = "board"): ReviewState | null {
  const set = onlyYourConflicts(listed, viewerLogin);
  if (set.entries.length === 0 || !set.stage) return null;
  const pick =
    set.entries.find((e) => e.stage === "conflicts") ??
    set.entries.find((e) => waitsOnViewer(e, viewerLogin)) ??
    set.entries.find((e) => e.stage === set.stage)!;
  const base = entryReviewState(pick, viewerLogin);
  if (set.entries.length === 1 && set.entries[0]?.kind === "board") return base;
  const summary = changeSetSummary(set, container);
  return summary ? { ...base, title: summary } : base;
}

export interface StatusBadge {
  label: string;
  tone: ReviewTone;
  icon: ReviewIcon;
  title: string;
  count?: number;
  done: boolean;
  idle: boolean;
}

function badgeOf(state: ReviewState, count?: number): StatusBadge {
  const inReview = state.kind !== "none" && state.kind !== "published";
  return {
    label: state.label,
    tone: state.tone,
    icon: state.icon,
    title: state.title,
    count: inReview && count && count > 1 ? count : undefined,
    done: state.kind === "published",
    idle: state.kind === "none",
  };
}

export function statusBadge(state: ReviewState | null, opts: { publishedHere: boolean; count?: number }): StatusBadge {
  return badgeOf(!state || (state.kind === "published" && !opts.publishedHere) ? NONE : state, opts.count);
}

export function changeSetBadge(
  set: ChangeSet,
  viewerLogin: string,
  publishedCount: number,
  publishedBranch: string,
  notOnGithub?: NewFileNoun,
  container: "board" | "base" = "board",
  loading = false,
): StatusBadge {
  const state =
    changeSetReviewState(set, viewerLogin, container) ??
    (publishedCount ? publishedState(publishedBranch) : notOnGithub ? newFileState(notOnGithub) : loading ? CHECKING : null);
  return statusBadge(state, { publishedHere: true, count: set.entries.length });
}

export function rowBadge(state: ReviewState): StatusBadge {
  return { ...badgeOf(state), label: state.short };
}

export const STEP_ICON = { submit: "send", approve: "user-check", publish: "rocket" } as const satisfies Record<string, ReviewIcon>;

export function actionWords(kind: "submit" | "approve" | "publish", count: number): string {
  const n = count === 1 ? "" : ` ${count}`;
  switch (kind) {
    case "submit":
      return `Submit${n} for review`;
    case "approve":
      return `Approve${n}`;
    case "publish":
      return `Publish${n}`;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export const submitLabel = (count: number): string => `${actionWords("submit", count)}…`;
