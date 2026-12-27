import { formatChangesRequestedTip, formatStatusWho } from "./changes-requested-tip";
import { anonymousDisplayName } from "./dog-names";
import { GROUP_BUSY_WORDS } from "./group-words";
import { BUSY_WORDS, CLOSE_DRAFT, DISCARD_DRAFT, openCommentsWarning, PUBLISH_ONLY_THIS, SUBMIT_ONLY_THIS } from "./lifecycle-copy";
import { CONFLICTS_NAME } from "./merge-copy";
import { ALLOWANCE_PAUSE_WORDS, type PauseCause } from "./pause-copy";
import { COMMENT_ONLY_DETAIL, COMMENT_ONLY_LABEL } from "./review-state";

export const STATUS_PILL_STATES = ["edited", "draft", "in-review", "changes-requested", "ready", "out-of-date", "held", "offline", "published", "changed-in-both", "deleted", "comments"] as const;
export type StatusPillState = (typeof STATUS_PILL_STATES)[number];

export const STATUS_PILL_WORDS = {
  edited: "Edited",
  draft: "Draft",
  "in-review": "In review",
  "changes-requested": "Changes requested",
  ready: "Ready to publish",
  "out-of-date": "Out of date",
  held: "Needs attention",
  offline: "Offline",
  published: "Published",
  "changed-in-both": CONFLICTS_NAME,
  deleted: "Deleted",
  comments: COMMENT_ONLY_LABEL,
} as const satisfies Record<StatusPillState, string>;

export type StatusNoun = "document" | "note" | "Base" | "board";

export const statusPlural = (noun: StatusNoun, count: number): string => (count === 1 ? noun : `${noun}s`);
const counted = (count: number, noun: StatusNoun): string => `${count} ${statusPlural(noun, count)}`;

export const STATUS_TITLE = "Status";

export type StatusListScope = { readonly kind: "repo"; readonly repo: string } | { readonly kind: "board" };

export const STATUS_ACTIVE_ON_BOARD = "Active on this board";

function statusRepoShort(repo: string): string | null {
  if (typeof repo !== "string") return null;
  const raw = repo.trim();
  const trimmed = raw.replace(/\/+$/, "");
  if (raw.endsWith("/") && !trimmed.includes("/")) return null;
  const slash = trimmed.lastIndexOf("/");
  const short = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim();
  return short || null;
}

export const statusPinnedHeading = (noun: StatusNoun = "document"): string => {
  if (noun === "note") return "This note";
  if (noun === "Base") return "This Base";
  return noun === "board" ? "This board" : "This document";
};

export function statusActiveInRepo(repo: string, noun: StatusNoun = "document"): string | null {
  const short = statusRepoShort(repo);
  return short ? `Active ${statusPlural(noun, 2)} in ${short}` : null;
}

export function statusLeftOutWords(from: string, to: string): { pill: string; line: string; add: string; trash: string } {
  const fromShort = statusRepoShort(from);
  const toShort = statusRepoShort(to);
  const same = fromShort === null || toShort === null || fromShort === toShort;
  const fromName = same ? String(from).trim() : fromShort;
  const toName = same ? String(to).trim() : toShort;
  return {
    pill: `Not in ${toName}`,
    line: `This note is from ${fromName} and isn't part of ${toName}.`,
    add: `Add to ${toName}`,
    trash: "Move to trash",
  };
}

export function statusScopeHeading(scope?: StatusListScope | null, noun: StatusNoun = "document"): string | null {
  if (!scope || typeof scope !== "object") return null;
  if (scope.kind === "board") return STATUS_ACTIVE_ON_BOARD;
  if (scope.kind === "repo") return statusActiveInRepo(scope.repo, noun);
  return null;
}

export const STATUS_CHIPS = {
  all: "All",
  live: "Live",
  approve: "To approve",
  publish: "To publish",
  drafts: "My drafts",
  others: "With others",
} as const;
export const STATUS_COUNTS_LOADING = "Still loading.";
export const STATUS_CHIP_TIPS = {
  live: "Files someone is editing right now.",
  approve: "Reviews in this repository that ask you.",
  publish: "Your reviews ready to publish in this repository.",
  drafts: "Your unsubmitted changes in this repository.",
} as const;
export type StatusChipKey = "all" | "live" | "approve" | "publish" | "drafts";
type StatusStep = "submit" | "approve" | "publish";
const STEP_VERB: Record<StatusStep, string> = { submit: "submit", approve: "approve", publish: "publish" };
export const STATUS_OTHER_STEP = "One step at a time";
export const statusOtherStepLine = (row: StatusStep, chosen: StatusStep, checked: number): string =>
  `You checked ${checked === 1 ? "one" : checked} to ${STEP_VERB[chosen]}. To ${STEP_VERB[row]} this, uncheck ${checked === 1 ? "it" : "them"} first.`;
export const STATUS_NO_STEP = {
  teammate: { name: "Someone else's", line: (who: string, step: "submit" | "publish"): string => `Only ${who || "the person who wrote it"} can ${step} it.` },
  teammateReady: (noun: StatusNoun): string => `Open this ${noun} to publish it.`,
  notInVault: { name: "Not in this vault", line: "Open the ⋯ menu and choose Bring into this vault to submit it here." },
  propose: { name: "Propose instead", line: (repo: string): string => `Propose this to ${repo} from the card above.` },
  inReview: { name: "In review", line: "You can publish this once it's approved." },
  changesRequested: { name: "Changes requested", line: "Update this before publishing." },
  outOfDate: { name: "Catch up first", line: "The version everyone sees changed." },
  changedInBoth: { name: "Choose what to keep first", line: "Changed here and on GitHub. Pick what to keep first." },
  held: { name: "Save or resolve first", line: "Save or resolve it before submitting." },
  offline: { name: "Offline", line: "You're working offline on this note. Resume sync to reconnect." },
  deleted: { name: "Deleted", line: "There's nothing to submit or publish." },
  published: { name: "Published", line: "There are no unpublished changes to send." },
  comments: { name: "No edits yet", line: COMMENT_ONLY_DETAIL },
  nothingToSend: { name: "No step right now", line: "There's nothing to submit or publish here." },
} as const;

export const statusHere = (logins: readonly string[]): string => {
  const shown = logins.map(anonymousDisplayName);
  if (shown.length <= 2) return `${statusWho(logins)} ${shown.length > 1 ? "are" : "is"} here`;
  const rest = shown.length - 2;
  return `${shown[0]}, ${shown[1]}, and ${rest} ${rest === 1 ? "other" : "others"} are here`;
};

export const STATUS_CARD = {
  connect: "Connect Live",
  connecting: "Connecting…",
  disconnect: "Disconnect",
  workOffline: "Work offline",
  resumeSync: "Resume sync",
  openInSpecgit: "Open in specgit",
  copyLink: "Copy link",
  viewOnGitHub: "View on GitHub",
} as const;

export const STATUS_NOTE_HINT = {
  local: "Local keeps your edits in this vault, and Live lets others see them as you type.",
  connecting: "Your edits stay in this vault until this note is live.",
  live: "This note is live, so everyone editing it sees your changes as you type.",
  close: "Got it",
  stay: {
    name: "Stay connected",
    what: "Saves your edits for review as you go, and brings in other people's.",
  },
} as const;

export const statusPeopleHere = (count: number): string => `${count} ${count === 1 ? "person" : "people"} here`;

export const statusFoldRow = (heading: string, count: number): string => `${heading} · ${count}`;
export const STATUS_FOLDS = {
  notHere: { label: "Not in this vault", button: "Bring into this vault", why: "On GitHub, not in this vault yet." },
  newer: { label: "Newer on GitHub", button: "Bring in", why: "GitHub has newer text for these." },
  deleted: { label: "Deleted on GitHub", button: "Move to trash", why: "Deleted on GitHub, still in this vault." },
  offered: { label: "Changes you can add", button: "Add", why: "Open before Stay connected turned on." },
} as const;
export const STATUS_FOLD_STEP = {
  "not-here": (count: number, noun: StatusNoun): string => `Bring ${count} ${statusPlural(noun, count)} into this vault`,
  newer: (count: number, noun: StatusNoun): string => `Bring in ${count} newer ${statusPlural(noun, count)}`,
  deleted: (count: number, noun: StatusNoun): string => `Move ${count} ${statusPlural(noun, count)} to trash`,
  offered: (count: number): string => `Add ${count} ${count === 1 ? "change" : "changes"}`,
} as const;
export const STATUS_BRING_BACK = {
  title: (name: string): string => `Bring back ${name}?`,
  body: (deletesForGood: boolean): string => `GitHub's version comes back. Changes you hadn't sent are ${deletesForGood ? "gone" : "in your trash"}.`,
  done: (name: string): string => `${name} is back`,
  failed: (name: string): string => `specgit couldn't bring back ${name}`,
} as const;
export const STATUS_FOLD_SEARCH = { label: "Search notes not in this vault", placeholder: "Search by name or folder", none: "No note has that name." } as const;
export const statusNotBroughtIn = (count: number): string => (count === 1 ? "1 note wasn't brought in. Try again." : `${count} notes weren't brought in. Try again.`);
export const statusFoldMenuLabel = (heading: string): string => `${heading}, options`;
export const statusFoldProgress = (done: number, total: number): string => `Copying ${done} of ${total}…`;
export const statusShowMore = (count: number): string => `Show ${count} more`;
export const statusNewRows = (count: number): string => `${count} new`;
export const statusGroupCount = (count: number, noun: StatusNoun): string => counted(count, noun);
export const statusGroupMark = (count: number): string => `· ${count}`;
export const statusPinnedGroup = (name: string, files: number): string => `In ${name} · ${files}`;
const GROUP_NAME_MAX = 28;
export const statusGroupSubmit = (name: string): string => `Submit ${name.length <= GROUP_NAME_MAX ? name : name.slice(0, GROUP_NAME_MAX - 1).trimEnd()}…`;
export const STATUS_GROUP_MEMBER_DELETED = "Deleted here, still in group";
export const statusGroupMembersDeleted = (count: number): string =>
  count === 1 ? STATUS_GROUP_MEMBER_DELETED : `${count} deleted here, still in group`;

export const statusWho = formatStatusWho;

export const statusLiveWho = (logins: readonly string[]): string => {
  const shown = logins.map(anonymousDisplayName);
  return shown.length <= 1 ? (shown[0] ?? "") : `${shown[0]} +${shown.length - 1}`;
};

export const STATUS_ROW_BUTTONS = {
  join: "Join",
  review: "Review",
  publish: "Publish…",
  choose: "Choose what to keep…",
  "catch-up": "Catch up",
  open: "Open",
  "open-web": "Open on specgit.com",
  resolve: "Resolve…",
  "save-now": "Save now",
  "resume-sync": "Resume sync",
  rename: "Rename",
} as const;
export type StatusRowButton = keyof typeof STATUS_ROW_BUTTONS;

const STEP_NAME_MAX = 48;
const stepName = (name: string): string => (name.length <= STEP_NAME_MAX ? name : `${name.slice(0, STEP_NAME_MAX - 1).trimEnd()}…`);
export const STATUS_STEP_MENU = {
  choose: (name: string): string => `Choose what to keep in ${stepName(name)}…`,
  "catch-up": (name: string): string => `Catch up ${stepName(name)}`,
  join: (name: string, who: string): string => (who ? `Join ${who} in ${stepName(name)}` : `Join ${stepName(name)}`),
  "open-web": (name: string): string => `Open ${stepName(name)} on specgit.com`,
  resolve: (name: string): string => `Resolve ${stepName(name)}…`,
  "save-now": (name: string): string => `Save ${stepName(name)} now`,
  "resume-sync": (name: string): string => `Resume sync for ${stepName(name)}`,
  rename: (): string => STATUS_ROW_BUTTONS.rename,
} as const;
export type StatusStepButton = keyof typeof STATUS_STEP_MENU;
export const statusStepLabel = (button: StatusStepButton, name: string, who = ""): string => (button === "join" ? STATUS_STEP_MENU.join(name, who) : STATUS_STEP_MENU[button](name));
export const statusPillMenuLabel = (pill: string, name: string): string => `${pill}, ${name} options`;

export const STATUS_HELD_REASONS = {
  deletedHereStillOnGitHub: "Deleted here. Still on GitHub.",
  deletedHereNewerOnGitHub: "Deleted here. Newer on GitHub.",
  deletedHereReopenedOnGitHub: "Deleted here. Reopened on GitHub.",
  removedOnGitHub: "Removed on GitHub. Kept here.",
  closedOnGitHub: "Closed on GitHub. Changes kept here.",
  notSavedYet: "Not saved yet",
  changedWhileClosed: "Changed while closed",
  couldntSave: "Couldn't save",
  needsNewName: "Needs a new name",
  caseCollision: "Same name with different capitals. Rename one of them.",
  closingDraft: "Closing draft…",
  copyingToVault: "Copying to this vault…",
  workingOffline: "You're working offline on this note.",
  workingOfflineNewerOnGitHub: "Working offline. GitHub has newer changes, so resume sync to choose what to keep.",
  workingOfflinePublishedChanged: "Working offline. The version everyone sees changed, so resume sync to catch up.",
} as const;

export const nameHoldsLine = (count: number): string => `${count} notes need new names to save to GitHub. They're in the Status tab.`;

export const STATUS_RESOLVE = {
  cancel: "Cancel",
  missingDraft: {
    title: (name: string): string => `${name} was deleted here, still on GitHub`,
    bringBack: "Bring back to vault",
    deleteEverywhere: "Delete draft everywhere",
    deleteConfirm: "This closes the draft review and removes its draft copy on GitHub. You can still restore it from the closed review on GitHub.",
  },
  missingReview: {
    title: (name: string): string => `${name} was deleted here, still on GitHub`,
    bringBack: "Bring back to vault",
    stopReview: "Stop the review",
    stopConfirm: "This closes the review on GitHub. You can still restore it from the closed review on GitHub.",
  },
  groupMember: {
    title: (name: string): string => `${name} was deleted here, still in group`,
    bringIn: "Bring into this vault",
    takeOut: "Take out of this group",
    takeOutConfirm: "Taking this note out removes it from the group review on GitHub without a separate draft.",
  },
  removedOnGitHub: {
    title: (name: string): string => `${name} was removed on GitHub`,
    keepCopy: "Keep my copy",
    moveToTrash: "Move to trash",
  },
  closedOnGitHub: {
    title: (name: string): string => `The review of ${name} was closed on GitHub`,
    startNewDraft: "Start a new draft",
    discardLocal: "Discard local changes",
  },
} as const;

export const STATUS_REMOTE_DELETED_COPY = {
  line: "Deleted on GitHub. Choose Keep my copy to save your edits.",
  keepCopy: STATUS_RESOLVE.removedOnGitHub.keepCopy,
  moveToTrash: STATUS_RESOLVE.removedOnGitHub.moveToTrash,
} as const;

export interface StatusDraftEnd {
  one: string;
  group: string;
  review?: string;
}
export const STATUS_DRAFT_END = {
  web: { one: DISCARD_DRAFT.item, group: DISCARD_DRAFT.itemMany },
  plugin: { one: CLOSE_DRAFT.item, group: CLOSE_DRAFT.itemMany, review: "Stop the review…" },
} as const satisfies Record<string, StatusDraftEnd>;

export const STATUS_ROW_MENU = {
  open: "Open",
  "show-changes": "Unpublished changes",
  "see-github": "See GitHub's changes",
  "see-difference": "See how it differs from GitHub",
  "submit-only": SUBMIT_ONLY_THIS,
  "publish-only": PUBLISH_ONLY_THIS,
  "add-reviewer": "Add reviewer…",
  "move-back": "Move back to draft",
  "stop-review": STATUS_DRAFT_END.web.one,
  discard: "Discard my changes…",
  "view-on-github": "View on GitHub",
  "bring-in": "Bring into this vault",
  "bring-back": "Bring back",
  "delete-everyone": "Delete for everyone…",
} as const;
export type StatusRowMenuItem = keyof typeof STATUS_ROW_MENU;

export const STATUS_GROUP_MENU = {
  rename: "Rename",
  ungroup: "Ungroup",
  "submit-only": SUBMIT_ONLY_THIS,
  "publish-only": PUBLISH_ONLY_THIS,
  "add-reviewer": "Add reviewer…",
  "move-back": "Move back to draft",
  "stop-review": STATUS_DRAFT_END.web.group,
  "view-on-github": "View on GitHub",
} as const;
export type StatusGroupMenuItem = keyof typeof STATUS_GROUP_MENU;
export const STATUS_GROUP_BUTTONS = { choose: "Choose what to keep…" } as const;

export const STATUS_REASON_MAX = 60;
export const statusClipReason = (reason: string): string => (reason.length <= STATUS_REASON_MAX ? reason : `${reason.slice(0, STATUS_REASON_MAX - 1).trimEnd()}…`);

export const STATUS_SELECT_ALL = "Select all";
export const statusBarCount = (documents: number, reviews: number): string =>
  documents <= 0 || reviews <= 0 ? STATUS_SELECT_ALL : `${documents} selected · ${reviews} ${reviews === 1 ? "review" : "reviews"}`;
export const STATUS_BAR = {
  group: "Group together",
  addTo: (count: number, name: string): string => `Add ${count} to ${name}`,
  addToMenu: (count: number): string => `Add ${count} to…`,
  newGroup: "New group",
  groupReason: (noun: StatusNoun): string => `Check two ${statusPlural(noun, 2)} that are drafts to group them.`,
  groupCount: (count: number): string => `Group ${count} together`,
} as const;

export const statusSubmitLabel = (count: number, openOne: boolean, noun: StatusNoun): string => (count === 1 && openOne ? `Submit this ${noun}…` : `Submit ${counted(count, noun)}…`);
export const statusPublishLabel = (count: number, openOne: boolean, noun: StatusNoun): string => (count === 1 && openOne ? "Publish…" : `Publish ${counted(count, noun)}…`);
export const statusApproveLabel = (count: number, openOne: boolean, noun: StatusNoun): string => (count === 1 && openOne ? "Approve" : `Approve ${counted(count, noun)}…`);
export const statusProposeLabel = (upstream: string): string => `Propose to ${upstream}`;
export type StatusRunning = "submit" | "approve" | "publish" | "propose" | "save-held" | "group";
export const STATUS_RUNNING: Record<StatusRunning, string> = { submit: BUSY_WORDS.submit, approve: BUSY_WORDS.approve, publish: BUSY_WORDS.publish, propose: "Proposing…", "save-held": "Saving…", group: GROUP_BUSY_WORDS.create };
export const STATUS_DOING = { copying: "Copying…", bringingIn: "Bringing in…", discarding: "Discarding…", saving: STATUS_RUNNING["save-held"] } as const;
export const statusCopying = (done: number, total: number, noun: StatusNoun): string => `Copying ${done} of ${counted(total, noun)}…`;
export const STATUS_VIEW_ONLY = "View only";
export const statusDiscard = (count: number, noun: StatusNoun, other = false): string =>
  `Discard changes to ${count} ${other ? "other " : ""}${statusPlural(noun, count)}…`;
export const statusDiscardDrafts = (count: number, other = false): string =>
  `Discard ${count} ${other ? "other " : ""}${count === 1 ? "draft" : "drafts"}…`;
export const statusDiscardExcludedOpen = (noun: StatusNoun): string =>
  `The open ${noun === "note" ? "note" : "document"} isn't included. Discard it from its menu.`;

export const STATUS_SEPARATE = {
  title: (count: number): string => `Submit ${count} separate reviews?`,
  group: "Group them",
  submit: (count: number): string => `Submit ${count}`,
} as const;

export const STATUS_SUBMIT_STEP = {
  title: (count: number, noun: StatusNoun, groupName?: string): string =>
    typeof groupName === "string" && groupName.trim() !== ""
      ? `Submit ${groupName.trim()} (${counted(count, noun)})`
      : `Submit ${counted(count, noun)}`,
  reviewers: "Reviewers",
  add: "+ Add",
  remove: (login: string): string => `Don't ask ${login}`,
  askedForChanges: (logins: readonly string[]): string => `${formatStatusWho(logins)} asked for changes, so Submit asks again.`,
  notAsked: (logins: readonly string[]): string => `GitHub couldn't ask ${formatStatusWho(logins)} to review again.`,
  back: "Back",
  submit: "Submit",
} as const;
export const statusOpenComments = (comments: number, documents: number, noun: StatusNoun): string | null =>
  comments === 0 ? null : documents === 1 ? openCommentsWarning(comments, noun === "Base" ? "base" : noun) : `${comments} open ${comments === 1 ? "comment" : "comments"} on these ${statusPlural(noun, 2)}.`;

export const STATUS_NEEDS_APPROVAL = "Needs an approval";

export const STATUS_ADMIN_MAY_PUBLISH = "As an admin you can publish without it.";

export const STATUS_PINNED = {
  showChanges: "Unpublished changes",
  showChangesModal: "Unpublished changes…",
  viewHistory: "View history",
  add: "+ Add",
  catchUp: "Catch up",
  askChanges: "Ask for changes…",
  choose: "Choose what to keep…",
  newerText: "GitHub has newer text.",
} as const;
export const STATUS_REVIEWER_MARK = { approved: "approved", changes: "asked for changes", asked: "asked" } as const;

export const STATUS_EMPTY = "Everything is published.";
export const STATUS_FAILED = "Couldn't load.";
export const STATUS_RETRY = "Try again";
export const STATUS_OFFLINE = "Offline. Your changes are kept.";
export const STATUS_OFFLINE_READ_ONLY = "Offline. Read-only until connected.";
export const STATUS_UNREACHABLE = "specgit can't reach GitHub right now and keeps trying.";
export const ACCESS_LOST_WORDS = "You no longer have access to this repository on GitHub. Ask a repository admin to add you back.";
export const ACCESS_LOST_CODE = "access_lost";
export const STATUS_GITHUB_LOST = "specgit lost its access to GitHub. Your changes are kept.";
export const STATUS_RECONNECT = "Reconnect";
export const STATUS_SLOW = "Still waiting for GitHub. It's slower than usual.";
export const STATUS_RATE_LIMITED = "GitHub asked specgit to slow down. Status will refresh in a moment.";
export const statusRateLimited = (retryAfterMs?: number | null, cause: PauseCause = "github"): string => {
  if (cause === "allowance") return ALLOWANCE_PAUSE_WORDS;
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 60_000) return STATUS_RATE_LIMITED;
  const mins = Math.max(1, Math.round(retryAfterMs / 60_000));
  return `GitHub asked specgit to slow down. Status will refresh in about ${mins} min.`;
};

export const statusBulkResult = (done: number, did: "published" | "submitted" | "approved", needs: number): string =>
  needs === 0 ? `${done} ${did}.` : `${done} ${did}. ${needs} ${needs === 1 ? "needs" : "need"} you.`;

export const STATUS_LABELS = {
  select: (name: string): string => `Select ${name}`,
  selectAll: "Select all",
  more: (name: string): string => `More for ${name}`,
  close: "Close",
  files: (name: string, noun: StatusNoun = "document"): string => `${noun === "note" ? "Notes" : "Documents"} in ${name}`,
  showChanges: "Unpublished changes",
} as const;

const peopleList = (logins: readonly string[]): string => statusWho(logins);
const nonEmptyLogins = (logins: readonly string[]): readonly string[] => logins.filter((login) => login.trim() !== "");
export const STATUS_TIPS = {
  edited: "These changes are only on this device so far.",
  draft: "These changes aren't in review yet.",
  inReview: (logins: readonly string[]): string => {
    const named = nonEmptyLogins(logins);
    return named.length === 0 ? "This is in review." : `This is with ${peopleList(named)} for review.`;
  },
  changesRequested: formatChangesRequestedTip,
  ready: "These changes are approved. Publish whenever you're ready.",
  readyUnblocked: "No approvals are needed here. Publish whenever you're ready.",
  readyForAuthor: (author?: string, approved?: boolean): string => {
    const who = typeof author === "string" && author.trim() !== "" ? anonymousDisplayName(author.trim()) : "";
    if (who !== "") return approved ? `Approved, and ready for ${who} to publish.` : `Ready for ${who} to publish.`;
    return approved ? "Approved, and ready for the author to publish." : "Ready for the author to publish.";
  },
  needsApproval: "These changes need an approval before they can go live.",
  readyQuotaWaiting: (resetLabel?: string): string =>
    typeof resetLabel === "string" && resetLabel.trim() !== ""
      ? `Ready once free publishes reset (${resetLabel}).`
      : "Ready once free publishes reset.",
  outOfDate: "The published version changed. Catch up before publishing.",
  offline: "You're working offline on this note. Resume sync to reconnect.",
  waitingForYou: (logins: readonly string[]): string => {
    const named = nonEmptyLogins(logins);
    return named.length === 0 ? "A teammate asked for your review." : `${peopleList(named)} asked for your review.`;
  },
  live: (count: number): string => (count > 1 ? "Are in it now." : "Is in it now."),
  worked: "Has worked on it.",
  asked: "Asked you.",
  wasNamed: (before: string): string => `Was ${before}.`,
  join: "Open it and write with them.",
  groupTogether: (noun: StatusNoun): string => `One review for the checked ${statusPlural(noun, 2)}.`,
  showChanges: "Highlights what's new since it was published.",
  autoPublish: "specgit will publish this as soon as it's approved.",
} as const;

export const STATUS_CONTROL_TIPS = {
  statusTab: { name: "Status", line: "Where your edits are saved, and where the review stands." },
  commentsTab: { name: "Comments", line: "Talk about the text, one thread at a time." },
  all: { name: "All", line: "Everything in this list, yours and your teammates'." },
  select: { name: "Select", line: "Check notes to act on them together." },
  more: { name: "More", line: "Other things you can do with this note." },
  workOffline: { name: "Work offline", line: "Pause live editing and saving for this note only. Your other notes stay connected." },
  disconnect: { name: "Disconnect", line: "Disconnect this note from live editing." },
  resumeSync: { name: "Resume sync", line: "Reconnect this note and bring it back in sync with GitHub." },
} as const;

export const statusControlSelectTip = (noun: StatusNoun = "note"): { name: string; line: string } => ({
  name: STATUS_CONTROL_TIPS.select.name,
  line: `Check ${statusPlural(noun, 2)} to act on them together.`,
});

export const statusControlMoreTip = (noun: StatusNoun = "note"): { name: string; line: string } => ({
  name: STATUS_CONTROL_TIPS.more.name,
  line: `Other things you can do with this ${noun}.`,
});

export { SAVER_PAUSED_LABEL, saverWaitingLine, type SaverReason, type SaverStatus, type SaverWaiting } from "./saver-words";
