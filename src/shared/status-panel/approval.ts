import { approvalOffer, waitsOnApproval, type PrReviewPolicy } from "../review-flow";
import type { ReviewFacts } from "./from-review";
import type { StatusPillState, StatusPinned } from "./types";

export interface ApprovalInput {
  publishable: boolean;
  state: StatusPillState;
  facts: ReviewFacts | null;
  policy: Pick<PrReviewPolicy, "reviewDecision" | "viewerCanMergeAsAdmin" | "viewerCanEnableAutoMerge"> | null | undefined;
  mine: boolean;
}

const NOTE_STATES: ReadonlySet<StatusPillState> = new Set(["in-review", "ready", "changes-requested"]);

export function approvalOf({ publishable, state, facts, policy, mine }: ApprovalInput): Pick<StatusPinned, "needsApproval" | "approvalNote"> {
  const known = policy?.viewerCanMergeAsAdmin !== undefined || policy?.viewerCanEnableAutoMerge !== undefined;
  const offer = approvalOffer(policy);
  const needs = known && publishable && state === "in-review" && facts !== null && waitsOnApproval(facts);
  const reviewRequired = facts?.reviewDecision != null || policy?.reviewDecision != null;
  const note = needs && offer === "publish" ? "admin" : mine && reviewRequired && NOTE_STATES.has(state) ? "room" : null;
  return { ...(needs ? { needsApproval: offer } : {}), ...(note ? { approvalNote: note } : {}) };
}
