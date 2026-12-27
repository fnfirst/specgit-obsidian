import { sameLogin } from "./people";
import type { PrChecks, PrMergeableState, PrReviewDecision, PrReviewPolicy, PrReviewer } from "./pr-info";

export interface PublishBlock {
  kind: "reviews" | "changes_requested" | "checks" | "check_failed" | "unknown";
  label: string;
  title: string;
  detail: string;
}

export const CHECKS_WAIT = "GitHub is running automated checks on these changes. You can publish as soon as they pass.";

export const PUBLISH_BLOCK_LABEL = {
  auto: "Publishes when approved",
  review: "Waiting on review",
  changes: "Changes requested",
  checks: "Waiting on checks",
  failed: "A check failed",
  unknown: "Blocked on GitHub",
} as const;

export const RULE_BLOCKS = "A rule on GitHub won't let this publish yet. View the review on GitHub to see why.";

export const AUTO_WAITS_ON_GITHUB = "specgit will publish these changes as soon as GitHub allows it.";

const NAME_MOST = 40;
const SENTENCE_MOST = 140;
const SEE_WHY = "View the review on GitHub to see what failed.";

const cut = (name: string): string => {
  const letters = [...name];
  return letters.length > NAME_MOST ? `${letters.slice(0, NAME_MOST).join("")}…` : name;
};

export function failedChecksSentence(failed: readonly string[]): string {
  const [first = "", second = ""] = failed.map(cut);
  const more = (n: number): string => `GitHub's ${first} check and ${n} more didn't pass. ${SEE_WHY}`;
  if (failed.length === 1) return `GitHub's ${first} check didn't pass. ${SEE_WHY}`;
  if (failed.length === 2) {
    const both = `GitHub's ${first} and ${second} checks didn't pass. ${SEE_WHY}`;
    return both.length <= SENTENCE_MOST ? both : more(1);
  }
  return more(failed.length - 1);
}

export const PUBLISH_ANYWAY = "Publish anyway";

export const publishAnywayQuestion = (warning: string): string => `${warning} ${PUBLISH_ANYWAY}?`;

type CheckResults = {
  checks?: { failed: readonly string[]; running: boolean } | null;
  optionalFailed?: readonly string[] | null;
};

function checksClause({ checks, optionalFailed }: CheckResults): string | null {
  const [first, ...more] = [...new Set([...(checks?.failed ?? []), ...(optionalFailed ?? [])])];
  if (first === undefined) return checks?.running ? "GitHub is still checking these changes" : null;
  return more.length === 0 ? `GitHub's ${cut(first)} check didn't pass` : `GitHub's ${cut(first)} check and ${more.length} more didn't pass`;
}

export function checksCardLine(results: CheckResults): string | null {
  const clause = checksClause(results);
  return clause === null ? null : `${clause}.`;
}

interface PublishWarningSource extends CheckResults {
  isDraft?: boolean | null;
  state?: string | null;
  mergeableState?: PrMergeableState | null;
  reviewDecision?: PrReviewDecision | null;
  requestedReviewers?: readonly string[] | null;
  reviewers?: readonly Pick<PrReviewer, "login" | "state">[] | null;
}

const publishable = (source: PublishWarningSource): boolean =>
  source.isDraft !== true &&
  (!source.state || source.state === "open") &&
  source.mergeableState !== "blocked" &&
  source.mergeableState !== "dirty" &&
  source.reviewDecision !== "changes_requested" &&
  source.reviewDecision !== "review_required";

export function publishWarningOf(
  sources: readonly PublishWarningSource[],
  viewer: string,
  except: readonly string[] = [],
  nameOf: (login: string) => string = (login) => login,
): string | null {
  const open = sources.filter(publishable);
  const asked = open.flatMap((source) => [...(source.requestedReviewers ?? []), ...(source.reviewers ?? []).filter((one) => one.state === "requested").map((one) => one.login)]);
  const waiting = asked
    .filter((login, at) => asked.findIndex((one) => sameLogin(one, login)) === at)
    .filter((login) => !sameLogin(login, viewer) && !except.some((one) => sameLogin(one, login)))
    .map((login) => cut(nameOf(login)));
  const checks = checksClause({
    checks: { failed: open.flatMap((source) => source.checks?.failed ?? []), running: open.some((source) => source.checks?.running === true) },
    optionalFailed: open.flatMap((source) => source.optionalFailed ?? []),
  });
  if (waiting.length === 0) return checks === null ? null : `${checks}.`;
  const [first, second] = waiting;
  const counted = waiting.length === 1 ? "1 person hasn't reviewed yet" : `${waiting.length} people haven't reviewed yet`;
  const named = waiting.length === 1 ? `${first} hasn't reviewed yet` : waiting.length === 2 ? `${first} and ${second} haven't reviewed yet` : counted;
  const whole = (who: string): string => (checks === null ? `${who}.` : `${checks}, and ${who}.`);
  return publishAnywayQuestion(whole(named)).length <= SENTENCE_MOST ? whole(named) : whole(counted);
}

export const PUBLISH_WHEN_APPROVED = "Publish when approved";

export const waitsOnApproval = (pr: { mergeableState?: PrMergeableState | null; reviewDecision?: PrReviewDecision | null; autoMergeEnabled?: boolean | null }): boolean =>
  pr.reviewDecision === "review_required" && pr.mergeableState !== "clean" && pr.autoMergeEnabled !== true;

type ApprovalOffer = "publish" | "arm" | "wait";

export const approvalOffer = (policy: Pick<PrReviewPolicy, "viewerCanMergeAsAdmin" | "viewerCanEnableAutoMerge"> | null | undefined): ApprovalOffer =>
  policy?.viewerCanMergeAsAdmin === true ? "publish" : policy?.viewerCanEnableAutoMerge === true ? "arm" : "wait";

const UNKNOWN_BLOCK: PublishBlock = {
  kind: "unknown",
  label: PUBLISH_BLOCK_LABEL.unknown,
  title: "Can't publish yet",
  detail: "GitHub is waiting on an approval or check before these changes can go live. View the review on GitHub to see why.",
};

export const UNKNOWN_PUBLISH_BLOCK_DETAIL = UNKNOWN_BLOCK.detail;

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
      detail: onChecks ? AUTO_WAITS_ON_GITHUB : "specgit will publish these changes as soon as a teammate approves them.",
    };
  }
  switch (policy?.reviewDecision) {
    case "review_required":
      return {
        kind: "reviews",
        label: PUBLISH_BLOCK_LABEL.review,
        title: "Waiting on review approval",
        detail: requiredApprovalsSentence(policy),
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
      return UNKNOWN_BLOCK;
  }
}

function requiredApprovalsSentence(policy: PrReviewPolicy): string {
  const n = policy.requiredApprovals;
  if (policy.requiresCodeOwnerReview) {
    if (n === null || n <= 1) {
      return "An owner of this file needs to approve these changes before you can publish.";
    }
    return policy.approvals > 0
      ? `These changes need ${n} approvals, including an owner of this file (${policy.approvals} so far).`
      : `These changes need ${n} approvals, including an owner of this file.`;
  }
  if (n === null || n <= 0) return "A teammate needs to approve these changes before you can publish.";
  if (n === 1) return "One teammate needs to approve these changes before you can publish.";
  return policy.approvals > 0
    ? `These changes need ${n} approvals before you can publish (${policy.approvals} so far).`
    : `These changes need ${n} approvals before you can publish.`;
}

type ChangesRequestedSource = {
  reviewPolicy?: PrReviewPolicy | null;
  reviewers?: readonly Pick<PrReviewer, "login" | "state" | "body">[] | null;
};

export function hasActiveChangesRequested(source: ChangesRequestedSource | null | undefined): boolean {
  if (!source) return false;
  if (source.reviewPolicy?.reviewDecision === "changes_requested") return true;
  const reviewers = source.reviewers ?? source.reviewPolicy?.reviewers ?? [];
  return reviewers.some((one) => one.state === "changes_requested");
}

export function changesRequestedReviewersOf(
  source: ChangesRequestedSource | null | undefined,
): { login: string; body?: string }[] {
  if (!source) return [];
  const byLogin = new Map<string, { login: string; body?: string }>();
  for (const list of [source.reviewPolicy?.reviewers ?? [], source.reviewers ?? []]) {
    for (const one of list) {
      if (one.state !== "changes_requested") continue;
      const body = typeof one.body === "string" ? one.body.trim() : "";
      const key = one.login.toLowerCase();
      const prev = byLogin.get(key);
      if (!prev || (!prev.body && body)) {
        byLogin.set(key, { login: one.login, ...(body ? { body } : {}) });
      }
    }
  }
  return [...byLogin.values()];
}

type ReviewEnforcedSource = {
  reviewPolicy?: PrReviewPolicy | null;
  reviewDecision?: PrReviewDecision | null;
};

export function reviewRulesEnforced(source: ReviewEnforcedSource | null | undefined): boolean | null {
  if (!source) return null;
  if ("reviewPolicy" in source && source.reviewPolicy !== undefined) {
    const policy = source.reviewPolicy;
    if (!policy) return null;
    if (policy.reviewDecision !== null) return true;
    return (policy.requiredApprovals ?? 0) > 0 || policy.requiresCodeOwnerReview;
  }
  if ("reviewDecision" in source && source.reviewDecision !== undefined) {
    return source.reviewDecision !== null;
  }
  return null;
}

export function combineReviewEnforced(sources: readonly (ReviewEnforcedSource | null | undefined)[]): boolean | null {
  const values = sources.map(reviewRulesEnforced);
  if (values.some((v) => v === true)) return true;
  if (values.length > 0 && values.every((v) => v === false)) return false;
  return null;
}

interface OverrideEligibilitySource extends ReviewEnforcedSource {
  isDraft?: boolean | null;
  state?: string | null;
  mergeableState?: PrMergeableState | null;
  autoMergeEnabled?: boolean | null;
}

export function canOverrideChangesRequested(source: OverrideEligibilitySource | null | undefined): boolean {
  if (!source) return false;
  if (source.isDraft === true || source.state === "draft") return false;
  if (source.state !== undefined && source.state !== null && source.state !== "open") return false;
  if (source.autoMergeEnabled === true) return false;
  if (source.mergeableState === "blocked" || source.mergeableState === "dirty") return false;
  if (source.reviewDecision === "changes_requested" || source.reviewDecision === "review_required") return false;
  if (source.reviewPolicy?.reviewDecision === "changes_requested" || source.reviewPolicy?.reviewDecision === "review_required") return false;
  return reviewRulesEnforced(source) !== true;
}

export interface ChangesNoteIdentity {
  login: string;
  body?: string;
  file?: string;
  target?: string;
}

const changesNoteKey = (note: ChangesNoteIdentity): string =>
  `${(note.target ?? note.file ?? "").trim()}\0${note.login.trim().toLowerCase()}\0${(note.body ?? "").replace(/\s+/g, " ").trim()}`;

export function hasUnacknowledgedChangesNotes(
  acknowledged: readonly ChangesNoteIdentity[],
  current: readonly ChangesNoteIdentity[],
): boolean {
  if (current.length === 0) return false;
  const counts = new Map<string, number>();
  for (const note of acknowledged) {
    const key = changesNoteKey(note);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const note of current) {
    const key = changesNoteKey(note);
    const left = counts.get(key) ?? 0;
    if (left === 0) return true;
    counts.set(key, left - 1);
  }
  return false;
}
