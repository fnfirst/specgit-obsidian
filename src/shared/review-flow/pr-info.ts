export type PrReviewDecision = "approved" | "changes_requested" | "review_required";

export interface PrChecks {
  failed: string[];
  running: boolean;
}

export interface PrReviewer {
  login: string;
  avatarUrl: string | null;
  state: "requested" | "approved" | "changes_requested";
  body?: string | null;
}

export interface PrReviewPolicy {
  checks?: PrChecks;
  optionalFailed?: string[];
  reviewDecision: PrReviewDecision | null;
  approvals: number;
  requiredApprovals: number | null;
  requiresCodeOwnerReview: boolean;
  reviewers?: PrReviewer[];
  viewerCanMergeAsAdmin?: boolean;
  viewerCanEnableAutoMerge?: boolean;
}

export type PrState = "draft" | "open" | "merged" | "closed";

export type PrMergeableState = "clean" | "dirty" | "blocked" | "unknown";

export type InFlightMergeableState = PrMergeableState | "behind" | "unstable";

export interface GroupLabel {
  name: string;
  files: number;
}

export interface PrInfo {
  closedBy?: string | null;
  closedAt?: string | null;
  viewerWrote?: boolean | "unknown";
  number: number;
  url: string;
  state: PrState;
  isDraft: boolean;
  baseRef?: string;
  mergeable?: boolean | null;
  mergeableState?: PrMergeableState | null;
  headSha?: string;
  reviewPolicy?: PrReviewPolicy | null;
  reviewers?: PrReviewer[];
  authorLogin?: string | null;
  autoMergeEnabled?: boolean;
  requestedReviewers?: string[];
  group?: GroupLabel;
  emptyDiff?: boolean;
  openThreads?: number;
}
