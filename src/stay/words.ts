import { CHOICE_SAVE_FAILED, STATUS_HELD_REASONS, STATUS_NOTE_HINT } from "../shared/review-flow";

export const STAY = {
  name: STATUS_NOTE_HINT.stay.name,
  what: STATUS_NOTE_HINT.stay.what,
  whileOpen: "It works while Obsidian is open, and catches up when you come back.",
  on: "On",
  off: "Off",
  standing: (on: boolean): string => (on ? "On for this vault." : "Off. Your edits stay on this device."),
} as const;

export const OFFER = {
  title: `${STATUS_NOTE_HINT.stay.name}?`,
  description: (repo: string): string => `Saves your edits to a GitHub draft in ${repo} as you go, and brings in other people's. Nothing publishes until you click Publish.`,
  confirm: "Turn on",
  cancel: "Not now",
} as const;

export const CHOICE_WORDS = {
  draft: "This note changed both here and in an unpublished draft.",
  main: "This note changed both here and on GitHub.",
  live: "Your copy and the live note are different.",
  review: "This note is in review, and GitHub changed it too.",
  choose: "Choose what to keep",
  catchUp: "Catch up",
  show: "Show it",
} as const;

export const changedInBothWords = (name: string): string => `${name} changed in both your vault and GitHub. Choose what to keep.`;

const CASE_NOTICE_MAX = 140;
const CASE_NOTICE_NAME_BUDGET = 30;
const clipCaseName = (name: string, max: number): string => (name.length <= max ? name : `${name.slice(0, Math.max(1, max - 1)).trimEnd()}…`);

export function caseCollisionWords(name: string, existingName?: string): string {
  const other = existingName ?? "a file here";
  const full = `${name} wasn't copied in because ${other} uses different capital letters. Rename one of them.`;
  if (full.length <= CASE_NOTICE_MAX) return full;
  return `${clipCaseName(name, CASE_NOTICE_NAME_BUDGET)} wasn't copied in because ${clipCaseName(other, CASE_NOTICE_NAME_BUDGET)} uses different capital letters. Rename one of them.`;
}

export const renamedNotesWords = (count: number): string => `Renamed ${count} notes to match GitHub.`;

export const renamedPhrase = (from: string, to: string): string => (from === to ? `Moved ${to}` : `Renamed ${from} to ${to}`);

export const DRAFT_SAID = {
  notApplied: (name: string): string => `${name} changed while you were choosing, so nothing was overwritten. Try again.`,
  choiceWaitingOnline: CHOICE_SAVE_FAILED.waitingOnline,
  choiceWaitingRetry: CHOICE_SAVE_FAILED.waitingRetry,
  choiceNotSaved: CHOICE_SAVE_FAILED.notSaved,
  discarded: (name: string): string => `The unpublished changes to ${name} were dropped, so it shows the published version again.`,
  offer: (by: string, name: string): string => `${by} has unpublished changes to ${name}.`,
  offerButton: "Add to my note",
  offerTogether: (count: number): string => `Other people have unpublished changes to ${count} ${count === 1 ? "note" : "notes"}.`,
  offerTogetherButton: "Show them",
  offerTogetherPlain: (count: number): string => `Other people have unpublished changes to ${count} ${count === 1 ? "note" : "notes"}.`,
  offerTogetherPlainButton: "Add them to my notes",
  renameKept: (name: string, newName: string, editedLocally = true): string =>
    editedLocally
      ? `${name} was renamed to ${newName} elsewhere, and you changed it here. Both are in Status.`
      : `${name} was renamed to ${newName} elsewhere. Both are in Status.`,
  renamed: (from: string, to: string): string => `${renamedPhrase(from, to)} to match GitHub.`,
  renameTaken: (from: string, to: string): string => `Couldn't rename ${from} to match GitHub: ${to} is already in your vault.`,
  renameFailed: (from: string, to: string): string => `Couldn't rename ${from} to ${to} to match GitHub.`,
  renamedWhileOffline: (newName: string): string => `Renamed to ${newName} on GitHub. Resume sync to update.`,
  renamePendingTarget: (oldName: string, paused = false): string =>
    paused ? `Renamed from ${oldName}. Resume sync to update.` : `Waiting for ${oldName} to finish renaming.`,
  renameConflict: (name: string, newName: string): string => `${name} was renamed to ${newName} on GitHub, and changed here. Choose what to keep.`,
  away: (count: number): string => `specgit added changes to ${count === 1 ? "1 note" : `${count} notes`} while this window was hidden.`,
  theirsDraft: (by: string, name: string): string => `${by} has unpublished changes to ${name}.`,
  theirsInReview: (by: string): string => `${by} has this file in review. It may publish soon.`,
  chooseButton: "Choose what to keep",
  closedElsewhere: (names: readonly string[], _byWhom: "someone else" | "unknown" = "someone else"): string =>
    names.length === 1
      ? `The review of ${names[0]} was closed on GitHub. Your note keeps the changes.`
      : `${names.length} reviews were closed on GitHub. Your notes keep the changes.`,
  closedElsewhereButton: "Show them",
  removedOnBranch: (name: string): string => `${name} was removed from its review on GitHub. Your note stays here.`,
  reopenedAfterDelete: (name: string): string => `${name} was deleted here, then reopened on GitHub. Choose what to keep.`,
  deletedKept: (name: string): string => `${name} was deleted on GitHub. Your note keeps your changes. Submit it to bring it back.`,
  deletedKeptMany: (count: number): string => `${count} notes were deleted on GitHub. They keep your changes. Submit them to bring them back.`,
} as const;

export const STAY_HELD = {
  closed: "Changed while Obsidian was closed. Not saved yet.",
  stopped: "Review stopped. Edit the note to save it again.",
  ended: "Review ended. Edit the note to save it again.",
  closedElsewhere: "Closed on GitHub. Changes kept here.",
  closedElsewhereNew: "Its review was closed, and someone started a new one.",
  removedOnBranch: "Removed on GitHub. Kept here.",
  reopenedAfterDelete: "Deleted here. Reopened on GitHub.",
  flurry: "Changed with many files at once. Not saved yet.",
  group: "Waiting for its group. Your changes are safe here.",
  github: "Changed or deleted on GitHub. Not saved yet.",
  tries: "Couldn't save after three tries. Edit it to try again.",
  deleted: "Deleted on GitHub. Submit it to bring it back.",
  baseline: "Here before Stay connected was turned on. Not saved yet.",
  caseCollision: STATUS_HELD_REASONS.caseCollision,
  held: "Not saved automatically. Edit it to try again.",
  offline: "Working offline on this note. Resume sync to reconnect.",
} as const;

export { ATTACHMENTS_SAID } from "../changes/attachment-memory";

export const ATTACHMENT_BOTH = (name: string): string => `The file ${name} changed here and in someone's unpublished changes. Yours stays in your vault.`;

export const STAY_DRAFTS_WORDS = {
  name: "Other people's unpublished changes",
  everyone: "Add them to my notes",
  mine: "Ask me first",
  description: "Other people's saved but unpublished changes. Your own from other devices are always added.",
} as const;

export const STAY_PAUSED_NOTICE = `${STATUS_NOTE_HINT.stay.name} is paused here because this vault's repository changed on another device.`;

export const stayPausedReplaced = (repo: string): string => `${STATUS_NOTE_HINT.stay.name} is paused here because ${repo} is now a different repository on GitHub.`;

export const customServerQuestion = (host: string): string => `Sign in to ${host} instead of specgit.com?`;

const manyAtOnce = (count: number): string =>
  count === 1 ? "1 file changed along with many others at once, so it wasn't saved. It's in the Status tab." : `${count} files changed at once, so they weren't saved one by one. They're in the Status tab.`;

export const STAY_SAID = {
  burst: (count: number) => manyAtOnce(count),
  burstRemaining: (count: number) =>
    count === 1 ? "1 file still isn't saved yet. It's in the Status tab." : `${count} files still aren't saved yet. They're in the Status tab.`,
  flurry: (count: number) => manyAtOnce(count),
  atStart: (count: number) => `${count} new or renamed ${count === 1 ? "file was" : "files were"} here when Obsidian opened. ${count === 1 ? "It's" : "They're"} in the Status tab.`,
  taken: (count: number) => `${count === 1 ? "A note was" : `${count} notes were`} removed by another app or a sync. Nothing is deleted from GitHub.`,
  editsClosed: (count: number) => `${count === 1 ? "1 note" : `${count} notes`} changed while Obsidian was closed. ${count === 1 ? "It's" : "They're"} in the Status tab, not saved yet.`,
  gaveUp: (count: number) => `specgit couldn't save ${count === 1 ? "a file" : `${count} files`} automatically. ${count === 1 ? "It's" : "They're"} in the Status tab.`,
} as const;
