import type { PrChecks, PrMergeableState, PrReviewPolicy } from "./pr-info";

export interface PublishBlock {
  kind: "reviews" | "changes_requested" | "checks" | "check_failed" | "unknown";
  label: string;
  title: string;
  detail: string;
}

export const CHECKS_WAIT = "GitHub is running this repo's required checks. Publishing unlocks when they pass.";

export const PUBLISH_BLOCK_LABEL = {
  auto: "Publishes when approved",
  review: "Waiting on review",
  changes: "Changes requested",
  checks: "Waiting on checks",
  failed: "A check failed",
  unknown: "Blocked on GitHub",
} as const;

export const RULE_BLOCKS = "A rule on this repository blocks publishing. Open the review on GitHub to see which one.";
export const AUTO_WAITS_ON_GITHUB = "Automatic publish is on. This is published as soon as GitHub allows it.";

const NAME_MOST = 40;
const SENTENCE_MOST = 140;
const SEE_WHY = "Open the review on GitHub to see why.";

const cut = (name: string): string => {
  const letters = [...name];
  return letters.length > NAME_MOST ? `${letters.slice(0, NAME_MOST).join("")}…` : name;
};

export function failedChecksSentence(failed: readonly string[]): string {
  const [first = "", second = ""] = failed.map(cut);
  const more = (n: number): string => `The ${first} check and ${n} more failed on GitHub. ${SEE_WHY}`;
  if (failed.length === 1) return `The ${first} check failed on GitHub. ${SEE_WHY}`;
  if (failed.length === 2) {
    const both = `The ${first} and ${second} checks failed on GitHub. ${SEE_WHY}`;
    return both.length <= SENTENCE_MOST ? both : more(1);
  }
  return more(failed.length - 1);
}

const UNKNOWN_BLOCK: PublishBlock = { kind: "unknown", label: PUBLISH_BLOCK_LABEL.unknown, title: "Can't publish yet", detail: "GitHub is waiting on a required review or check before this can be published." };

function describeChecksBlock(checks: PrChecks | null | undefined): PublishBlock {
  if (!checks) return UNKNOWN_BLOCK;
  if (checks.failed.length > 0) return { kind: "check_failed", label: PUBLISH_BLOCK_LABEL.failed, title: "A check failed", detail: failedChecksSentence(checks.failed) };
  if (checks.running) return { kind: "checks", label: PUBLISH_BLOCK_LABEL.checks, title: "Waiting on GitHub checks", detail: CHECKS_WAIT };
  return { kind: "unknown", label: PUBLISH_BLOCK_LABEL.unknown, title: "Blocked on GitHub", detail: RULE_BLOCKS };
}

export function describePublishBlock(
  mergeableState: PrMergeableState | null | undefined,
  policy: PrReviewPolicy | null | undefined,
  autoPublish = false,
): PublishBlock | null {
  if (mergeableState !== "blocked") return null;
  const onChecks = policy?.reviewDecision === "approved" || policy?.reviewDecision === null;
  if (autoPublish) {
    return {
      kind: onChecks ? "checks" : "reviews",
      label: PUBLISH_BLOCK_LABEL.auto,
      title: "Publishes when approved",
      detail: onChecks ? AUTO_WAITS_ON_GITHUB : "Automatic publish is on. This is published as soon as a teammate approves.",
    };
  }
  switch (policy?.reviewDecision) {
    case "review_required":
      return {
        kind: "reviews",
        label: PUBLISH_BLOCK_LABEL.review,
        title: "Waiting on review approval",
        detail: `${requiredApprovalsSentence(policy)} Ask a teammate to approve it, then publish.`,
      };
    case "changes_requested":
      return {
        kind: "changes_requested",
        label: PUBLISH_BLOCK_LABEL.changes,
        title: "Changes requested",
        detail:
          "A reviewer asked for changes. You can publish once they approve your update.",
      };
    case "approved":
    case null:
      return describeChecksBlock(policy.checks);
    default:
      return {
        kind: "unknown",
        label: PUBLISH_BLOCK_LABEL.unknown,
        title: "Can't publish yet",
        detail: "GitHub is waiting on a required review or check before this can be published.",
      };
  }
}

function requiredApprovalsSentence(policy: PrReviewPolicy): string {
  const n = policy.requiredApprovals;
  if (n === null) return "This repo requires an approving review before this can be published.";
  const codeOwner = policy.requiresCodeOwnerReview ? " (including a code owner)" : "";
  return `Publishing needs ${n} approving review${n === 1 ? "" : "s"}${codeOwner}: ${policy.approvals} so far.`;
}
