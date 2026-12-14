import { timeAgo } from "./comment-rules";

export type PauseCause = "allowance" | "github";

export const pauseCauseOfReason = (reason: unknown): PauseCause => (reason === "allowance" ? "allowance" : "github");

export const pauseCauseOf = (causes: readonly PauseCause[]): PauseCause => (causes.length > 0 && causes.every((cause) => cause === "allowance") ? "allowance" : "github");

export const ALLOWANCE_PAUSE_WORDS = "Teammates' changes may arrive late, and specgit keeps your changes.";

export const slowedBy = (cause: PauseCause): string => (cause === "allowance" ? "specgit slowed itself down" : "GitHub asked specgit to slow down");

const lastCheckedWords = (when: string): string => (when === "just now" ? when : /^\d/.test(when) ? `${when} ago` : `on ${when}`);

const checkedWhen = (checkedAgoMs: number | null | undefined, now: number): string | null => {
  const checkedAt = new Date(now - Math.max(0, checkedAgoMs ?? Number.NaN));
  return Number.isNaN(checkedAt.getTime()) ? null : lastCheckedWords(timeAgo(checkedAt.toISOString(), now));
};

export const allowancePauseWords = (checkedAgoMs: number | null | undefined, now: number): string => {
  const when = checkedWhen(checkedAgoMs, now);
  return when === null ? ALLOWANCE_PAUSE_WORDS : `Teammates' changes may arrive late, specgit last checked ${when}, and specgit keeps your changes.`;
};

export const lastCheckedSentence = (checkedAgoMs: number | null | undefined, now: number): string | null => {
  const when = checkedWhen(checkedAgoMs, now);
  return when === null ? null : `Last checked ${when}.`;
};
