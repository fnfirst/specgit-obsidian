import { formatPublishResetCountdown, publishResetLabel, type PublishQuota } from "./lifecycle-copy";
import type { Noun } from "./status-list";

export interface PublishLimitDetail {
  used: number;
  limit: number;
  needed: number;
  period: "week" | "month";
  resetAt?: number;
  ownerLogin?: string;
  ownerKind?: "user" | "organization";
  canManageBilling?: boolean;
  upgradePath?: string;
}

export type PublishQuotaTone = "neutral" | "low" | "exhausted";

export interface PublishQuotaStripCopy {
  tone: "neutral" | "low";
  remaining: number;
  limit: number;
  countLabel: string;
  resetLabel: string;
  linkLabel: string;
  collaborator: boolean;
  tip: {
    name: string;
    line: string;
    reason?: string;
    linkLabel: string;
  };
}

export interface PublishQuotaExhaustedCopy {
  collaborator: boolean;
  title: string;
  body: string;
  ctaLabel: string;
  copiedLabel: string;
  copyFailedLabel: string;
}

export interface PublishLimitModalCopy {
  collaborator: boolean;
  title: string;
  lead: string;
  bullets: readonly string[];
  partialNote: string | null;
  primaryLabel: string;
  secondaryLabel: string;
  dismissLabel: string;
  copiedLabel: string;
  copyFailedLabel: string;
}

const PRO_MODAL_BULLETS = [
  "Unlimited publishes and unlimited repositories",
  "Group together: bundle related files into one review and one publish",
  "$8 per editor a month ($6.40 billed annually). Viewers and commenters are always free.",
] as const;

const COPIED_LABEL = "Copied";
const COPY_FAILED_LABEL = "Couldn't copy. The link is selected for you.";
const DEFAULT_WEEKLY_LIMIT = 5;

function ownerLabel(ownerLogin?: string): string {
  return ownerLogin ? `@${ownerLogin}` : "The repository owner";
}

function ownerMidSentence(ownerLogin?: string): string {
  return ownerLogin ? `@${ownerLogin}` : "the repository owner";
}

function resetWordsOf(resetAt?: number, now: number = Date.now()): string {
  if (resetAt !== undefined && Number.isFinite(resetAt)) {
    return formatPublishResetCountdown(resetAt, now);
  }
  return "Monday";
}

export function publishQuotaRemaining(quota?: Pick<PublishQuota, "limit" | "used"> | null): number | null {
  if (!quota || quota.limit === null || !Number.isFinite(quota.limit)) return null;
  return Math.max(0, quota.limit - quota.used);
}

export function publishQuotaTone(quota?: Pick<PublishQuota, "limit" | "used"> | null): PublishQuotaTone | null {
  const remaining = publishQuotaRemaining(quota);
  if (remaining === null) return null;
  if (remaining <= 0) return "exhausted";
  if (remaining === 1) return "low";
  return "neutral";
}

export function parsePublishLimitUpgrade(body: unknown, needed = 1): PublishLimitDetail | null {
  if (!body || typeof body !== "object") return null;
  const candidate = (body as { upgrade?: unknown }).upgrade;
  if (!candidate || typeof candidate !== "object") return null;
  const raw = candidate as Record<string, unknown>;
  if (raw.reason !== "publish_limit") return null;
  const limit =
    typeof raw.limit === "number" && Number.isFinite(raw.limit) && raw.limit > 0
      ? raw.limit
      : DEFAULT_WEEKLY_LIMIT;
  const used =
    typeof raw.used === "number" && Number.isFinite(raw.used) && raw.used >= 0
      ? raw.used
      : limit;
  const period = raw.period === "month" ? "month" : "week";
  const resetAt = typeof raw.resetAt === "number" && Number.isFinite(raw.resetAt) ? raw.resetAt : undefined;
  const ownerLogin =
    typeof raw.ownerLogin === "string" && raw.ownerLogin.trim() !== "" ? raw.ownerLogin.trim() : undefined;
  const ownerKind =
    raw.ownerKind === "organization" || raw.ownerKind === "user" ? raw.ownerKind : undefined;
  const canManageBilling = typeof raw.canManageBilling === "boolean" ? raw.canManageBilling : undefined;
  const upgradePath =
    typeof raw.upgradePath === "string" && raw.upgradePath.trim() !== "" ? raw.upgradePath.trim() : undefined;
  return {
    used,
    limit,
    needed: Math.max(1, Math.floor(needed)),
    period,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(ownerLogin ? { ownerLogin } : {}),
    ...(ownerKind ? { ownerKind } : {}),
    ...(canManageBilling !== undefined ? { canManageBilling } : {}),
    ...(upgradePath ? { upgradePath } : {}),
  };
}

export function publishLimitFromQuota(quota?: PublishQuota | null, needed = 1): PublishLimitDetail | null {
  if (!quota || quota.limit === null || !Number.isFinite(quota.limit)) return null;
  const count = Math.max(1, Math.floor(needed));
  const remaining = Math.max(0, quota.limit - quota.used);
  if (remaining >= count) return null;
  return {
    used: Math.max(0, quota.used),
    limit: quota.limit,
    needed: count,
    period: quota.period === "month" ? "month" : "week",
    ...(quota.resetAt !== undefined && Number.isFinite(quota.resetAt) ? { resetAt: quota.resetAt } : {}),
    ...(quota.ownerLogin ? { ownerLogin: quota.ownerLogin } : {}),
    ...(quota.ownerKind ? { ownerKind: quota.ownerKind } : {}),
    ...(quota.canManageBilling !== undefined ? { canManageBilling: quota.canManageBilling } : {}),
  };
}

export function publishQuotaStripCopy(quota?: PublishQuota | null, now: number = Date.now()): PublishQuotaStripCopy | null {
  if (!quota || quota.limit === null || !Number.isFinite(quota.limit)) return null;
  const tone = publishQuotaTone(quota);
  if (tone !== "neutral" && tone !== "low") return null;
  const remaining = Math.max(0, quota.limit - quota.used);
  const collaborator = quota.canManageBilling === false;
  const countLabel = `${remaining} of ${quota.limit} free publishes left`;
  const resetLabel = publishResetLabel(quota.resetAt, now);
  return {
    tone,
    remaining,
    limit: quota.limit,
    countLabel,
    resetLabel,
    linkLabel: collaborator ? "Plans" : tone === "low" ? "Go unlimited" : "Upgrade",
    collaborator,
    tip: {
      name: countLabel,
      line: `${resetLabel}. Drafts, comments, and live editing are always unlimited.`,
      ...(collaborator && quota.ownerLogin
        ? { reason: `Publishes count toward @${quota.ownerLogin}'s Free plan.` }
        : {}),
      linkLabel: collaborator ? "See plans" : "Upgrade to Pro",
    },
  };
}

export function publishQuotaExhaustedCopy(
  quota?: PublishQuota | null,
  waitingReviews = 0,
  now: number = Date.now(),
): PublishQuotaExhaustedCopy | null {
  if (!quota || quota.limit === null || !Number.isFinite(quota.limit)) return null;
  const collaborator = quota.canManageBilling === false;
  const waiting = Math.max(0, Math.floor(waitingReviews));
  const resetLabel = publishResetLabel(quota.resetAt, now);
  if (collaborator) {
    const ownerStart = ownerLabel(quota.ownerLogin);
    const ownerMid = ownerMidSentence(quota.ownerLogin);
    const body =
      waiting > 0
        ? `${waiting} ${waiting === 1 ? "review is" : "reviews are"} waiting. ${resetLabel}, or ask ${ownerMid} to upgrade.`
        : `${resetLabel}, or ask ${ownerMid} to upgrade.`;
    return {
      collaborator: true,
      title: `${ownerStart} used all ${quota.limit} free publishes this week`,
      body,
      ctaLabel: quota.ownerLogin ? `Copy upgrade link for @${quota.ownerLogin}` : "Copy upgrade link",
      copiedLabel: COPIED_LABEL,
      copyFailedLabel: COPY_FAILED_LABEL,
    };
  }
  const body =
    waiting > 0
      ? `${waiting} ${waiting === 1 ? "review is" : "reviews are"} ready to publish. ${resetLabel}, or upgrade to Pro to publish now.`
      : `${resetLabel}, or upgrade to Pro for unlimited publishes.`;
  return {
    collaborator: false,
    title: `0 of ${quota.limit} free publishes left`,
    body,
    ctaLabel: "Upgrade to Pro",
    copiedLabel: COPIED_LABEL,
    copyFailedLabel: COPY_FAILED_LABEL,
  };
}

export function publishLimitModalCopy(
  detail: PublishLimitDetail,
  options?: { noun?: Noun; waitingReviews?: number; now?: number },
): PublishLimitModalCopy {
  const noun: Noun = options?.noun ?? "document";
  const nounPlural = `${noun}s`;
  const remaining = Math.max(0, detail.limit - detail.used);
  const needed = Math.max(1, Math.floor(detail.needed));
  const waiting = Math.max(0, Math.floor(options?.waitingReviews ?? 0));
  const resetWords = resetWordsOf(detail.resetAt, options?.now);
  const partial = needed > 1 && remaining > 0;

  if (detail.canManageBilling === false) {
    const ownerStart = ownerLabel(detail.ownerLogin);
    const ownerMid = ownerMidSentence(detail.ownerLogin);
    return {
      collaborator: true,
      title: partial
        ? `Publishing ${needed} ${nounPlural} needs ${needed} publishes (${ownerMid} has ${remaining} left)`
        : `${ownerStart} used all ${detail.limit} free publishes this week`,
      lead: `Publishing counts toward ${ownerMid}'s plan. Your edits and reviews are safe in GitHub. Free publishes reset ${resetWords}, or ${ownerMid} can upgrade to Pro ($8 per editor a month) to publish now.`,
      bullets: [],
      partialNote: null,
      primaryLabel: detail.ownerLogin ? `Copy upgrade link for @${detail.ownerLogin}` : "Copy upgrade link",
      secondaryLabel: "See plans",
      dismissLabel: "Not now",
      copiedLabel: COPIED_LABEL,
      copyFailedLabel: COPY_FAILED_LABEL,
    };
  }

  const waitingPrefix =
    waiting > 0 ? `${waiting} ${waiting === 1 ? "review is" : "reviews are"} ready to publish. ` : "";
  return {
    collaborator: false,
    title: partial
      ? `Publishing ${needed} ${nounPlural} needs ${needed} publishes (${remaining} left)`
      : `You've used all ${detail.limit} free publishes this week`,
    lead: `${waitingPrefix}Your edits and reviews are safe in GitHub. Free publishes reset ${resetWords}, or upgrade to Pro to publish right now.`,
    bullets: PRO_MODAL_BULLETS,
    partialNote: partial
      ? `You can still publish ${remaining} ${remaining === 1 ? noun : nounPlural} now, or upgrade to publish all ${needed}.`
      : null,
    primaryLabel: "Upgrade to Pro",
    secondaryLabel: "Compare all plans",
    dismissLabel: "Not now",
    copiedLabel: COPIED_LABEL,
    copyFailedLabel: COPY_FAILED_LABEL,
  };
}
