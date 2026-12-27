import { STATUS_HELD_REASONS } from "../shared/review-flow";

export const CHECKING_WORDS = "Checking…";
export const GIVE_ACCESS_LABEL = "Give specgit access";
export const notInstalledWords = (owner: string): string => `specgit doesn't have access to ${owner} on GitHub yet. Click Give specgit access.`;
export const notSeenWords = (repo: string): string => `specgit can't see ${repo} on GitHub. If the name is right, click Give specgit access.`;
export const ADMIN_MAY_APPROVE = "If your repository belongs to an organization, an admin there may have to approve specgit first.";
export const ownerAdminWords = (owner: string): string => `If ${owner} is an organization, an admin there may have to approve it.`;
export const ADMIN_BRIEF_LABEL = "What to send your admin";

export const DELETE_CLOSE_DELAY_MS = 5_000;
export const UNDO_LABEL = "Undo";
export const RESTORE_LABEL = "Restore";
export const restoringDraftWords = (name: string): string => `Restoring ${name}…`;
export const deletedGroupMemberWords = (name: string, groupName: string): string => `Deleted ${name} from this vault. It's still in ${groupName}.`;
export const closingDraftReviewWords = (name: string): string => `Closing the draft review of ${name}.`;
export const closedDraftReviewWords = (name: string): string => `Closed the draft review of ${name}. Click Undo to bring it back, or restore it on GitHub.`;
export const closedHeldDraftReviewWords = (name: string): string => `Closed the draft review of ${name}. You can still restore it from the closed review on GitHub.`;
export const closedReviewWords = (name: string): string => `Closed the review of ${name}. You can still restore it from the closed review on GitHub.`;
export const couldntRestoreDraftWords = (name: string): string => `Couldn't restore ${name}.`;
export const deletedDraftRenamedOnGithubWords = (name: string, toName: string): string =>
  `${name} was renamed to ${toName} on GitHub, so the draft review was kept open.`;
export const staleClosedReviewWords = (name: string): string => `The review of ${name} was already closed on GitHub.`;
export const couldntSaveHeldWords = (name: string): string => `${STATUS_HELD_REASONS.couldntSave} ${name} just now. Your note is still in your vault.`;
export const heldSaveNeedsChoiceWords = (name: string): string => `${name} needs a choice before it can be saved. Open Status to resolve it.`;
export const RENAMING_WORDS = "Renaming…";
export const renamedWithDraftWords = "Renamed, and its draft moved with it.";
export const renamedWithPeopleWords = "Renamed, and the people in this note moved with it.";

const MAX_NOTICE_CHARS = 140;

const clipNoticeName = (name: string, max: number): string => {
  if (name.length <= max) return name;
  if (max <= 1) return "…";
  const slash = name.lastIndexOf("/");
  if (slash > 0) {
    const folder = name.slice(0, slash);
    const tail = name.slice(slash + 1);
    const tailBudget = max - tail.length - 2;
    if (tailBudget >= 1) return `…${folder.slice(-tailBudget)}/${tail}`;
    if (tail.length + 2 <= max) return `…/${tail}`;
    return `${tail.slice(0, max - 1)}…`;
  }
  return `${name.slice(0, max - 1)}…`;
};

export const renameCollisionWords = (fromName: string, toName: string): string => {
  const line = (from: string, to: string): string =>
    `Couldn't rename ${from} to ${to} because ${to} is already on GitHub. Your draft stayed at ${from}.`;
  const full = line(fromName, toName);
  if (full.length <= MAX_NOTICE_CHARS) return full;
  const pairBudget = Math.floor((MAX_NOTICE_CHARS - line("", "").length) / 2);
  const half = Math.floor(pairBudget / 2);
  const fromLimit = toName.length < pairBudget - half ? pairBudget - toName.length : half;
  const shortFrom = clipNoticeName(fromName, fromLimit);
  const shortTo = clipNoticeName(toName, pairBudget - shortFrom.length);
  const clipped = line(shortFrom, shortTo);
  return clipped.length <= MAX_NOTICE_CHARS ? clipped : `${clipped.slice(0, MAX_NOTICE_CHARS - 1)}…`;
};
