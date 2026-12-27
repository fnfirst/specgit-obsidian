import { describePublishBlock, PUBLISH_WHEN_APPROVED, type PublishBlock } from "./publish-policy";
import type { PrInfo, PrMergeableState } from "./pr-info";
import type { Noun } from "./status-list";

type LifecycleBusy = "submit" | "publish" | "ask-review" | "unsubmit" | "abandon" | "approve" | "ask-changes";

interface CountedWords {
  title: string;
  confirm: string;
  done: string;
}

const REVIEWERS_CLAUSE = ", and its reviewers will no longer see it";
const REVIEWERS_CLAUSE_MANY = ", and their reviewers will no longer see them";
const SENTENCE_MAX = 140;
const TARGET_NAME_MAX = 60;

const clipTargetName = (name: string | undefined): string => {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  if (trimmed === "") return "";
  return trimmed.length <= TARGET_NAME_MAX ? trimmed : `${trimmed.slice(0, TARGET_NAME_MAX - 1).trimEnd()}…`;
};

const whole = (count: number): number => (Number.isInteger(count) && count > 0 ? count : 0);

function including(riffChanges: number, waitingOptions: number): string {
  const changes = whole(riffChanges);
  const options = whole(waitingOptions);
  const named = [
    ...(changes > 0 ? [changes === 1 ? "1 Riff change" : `${changes} Riff changes`] : []),
    ...(options > 0 ? [options === 1 ? "1 waiting option" : `${options} waiting options`] : []),
  ];
  return named.length === 0 ? "" : `, including ${named.join(" and ")},`;
}

function discardBody(what: string, inReview: boolean, riffChanges: number, waitingOptions: number, clause: string = REVIEWERS_CLAUSE): string {
  const named = including(riffChanges, waitingOptions);
  const plain = `Your unpublished edits to ${what}${named} will be deleted`;
  const withReviewers = `${plain}${clause}.`;
  return inReview && (named === "" || withReviewers.length <= SENTENCE_MAX) ? withReviewers : `${plain}.`;
}

export const DISCARD_DRAFT = {
  item: "Discard draft…",
  itemMany: "Discard drafts…",
  title: "Discard this draft?",
  body: (file: string, inReview: boolean, riffChanges = 0, waitingOptions = 0): string => discardBody(file, inReview, riffChanges, waitingOptions),
  bodyGroup: (group: string, riffChanges = 0, waitingOptions = 0): string => `Your unpublished edits in ${group}${including(riffChanges, waitingOptions)} will be deleted.`,
  bodyMany: (count: number, riffChanges = 0, waitingOptions = 0, inReview = false): string => discardBody(`these ${count} files`, inReview, riffChanges, waitingOptions, REVIEWERS_CLAUSE_MANY),
  confirm: "Discard draft",
  busy: "Discarding…",
  done: "Draft discarded",
  backInFolder: "It was never published, so you're back in its folder.",
  forCount: (count: number): CountedWords =>
    count > 1 ? { title: `Discard ${count} drafts?`, confirm: "Discard drafts", done: `${count} drafts discarded` } : { title: DISCARD_DRAFT.title, confirm: DISCARD_DRAFT.confirm, done: DISCARD_DRAFT.done },
  failed: "Couldn't discard the draft",
} as const;

export const CLOSE_DRAFT = {
  item: "Close draft…",
  itemMany: "Close drafts…",
  title: "Close this draft?",
  body: "Its review closes, and your note stays exactly as it is.",
  bodyGroup: (group: string): string => `Their reviews close, and your notes in ${group} stay exactly as they are.`,
  confirm: "Close draft",
  busy: "Closing…",
  done: "Draft closed",
  forCount: (count: number): CountedWords =>
    count > 1 ? { title: `Close ${count} drafts?`, confirm: "Close drafts", done: `${count} drafts closed` } : { title: CLOSE_DRAFT.title, confirm: CLOSE_DRAFT.confirm, done: CLOSE_DRAFT.done },
  failed: "Couldn't close the draft",
} as const;

export const closeDraftConfirm = (name?: string) => {
  const target = clipTargetName(name);
  return {
    title: target ? `Close ${target}?` : CLOSE_DRAFT.title,
    description: CLOSE_DRAFT.body,
    confirm: CLOSE_DRAFT.confirm,
  } as const;
};

export const BUSY_WORDS: Record<LifecycleBusy, string> = {
  submit: "Submitting…",
  publish: "Publishing…",
  abandon: DISCARD_DRAFT.busy,
  "ask-review": "Asking…",
  unsubmit: "Moving back…",
  approve: "Approving…",
  "ask-changes": "Sending…",
};

export interface Words {
  title: string;
  description: string;
}

export const SUBMIT_ONLY_THIS = "Submit only this";
export const PUBLISH_ONLY_THIS = "Publish only this";

export const SUBMIT_STEP = {
  title: "Submit for review",
  reviewers: "Reviewers (optional)",
  note: "Reviewers get a GitHub notification. You can move it back to a draft from here until it's published.",
  back: "Back",
  submit: "Submit",
  addReviewer: "Add a reviewer",
  addAnother: "Add",
} as const;

type CopyNoun = Noun | "board" | "base";

export function openCommentsWarning(openComments: number, noun: CopyNoun = "document"): string | null {
  return openComments > 0 ? `${openComments} open ${openComments === 1 ? "comment" : "comments"} on this ${noun}.` : null;
}

export const SUBMITTED_TITLE = "Submitted for review";
export const submittedDescription = (reviewers: readonly string[]): string | null => (reviewers.length ? `${reviewers.join(", ")} will get a GitHub notification.` : null);
export const SUBMIT_FAILED = "Couldn't submit for review";
export const ASK_REVIEW_FAILED = "Couldn't ask for review";
export const REVIEW_REQUESTED = (login: string): Words => ({ title: "Review requested", description: `${login} was asked to review this document.` });
export const ADD_REVIEWER_DESCRIPTION = "They'll get a GitHub notification with a link that opens this document right here.";

export const MOVED_BACK: Words = { title: "Moved back to draft", description: "Submit it again when it's ready." };
export const MOVE_BACK_FAILED = "Couldn't move it back to a draft";

export const publishConfirm = (noun: Noun = "document", options?: { deleted?: boolean; name?: string }) => {
  const target = clipTargetName(options?.name);
  return {
    title: target ? `Publish ${target}?` : `Publish this ${noun}?`,
    description: options?.deleted
      ? `This removes the ${noun} from the official version.`
      : "Your changes become the official version everyone sees.",
    confirm: "Publish",
  } as const;
};
export const PUBLISH_CONFIRM = publishConfirm();
export const PUBLISHED: Words = { title: "Published", description: "Your changes are now live." };
export const ALREADY_PUBLISHED: Words = { title: "Already published", description: "This review was already published on GitHub." };
export const VIEW_ON_GITHUB = "View it on GitHub";
export const VIEW_ON_GITHUB_LINK = "View the review on GitHub";
export const VIEW_DRAFT_ON_GITHUB_LINK = "View the draft on GitHub";
export const viewOnGithubLink = (draft: boolean): string => (draft ? VIEW_DRAFT_ON_GITHUB_LINK : VIEW_ON_GITHUB_LINK);

export const upToDateWords = (_branch: string): string => "Matches the version everyone sees. Your next edit starts a draft.";

export const VIEW_ON_GITHUB_ITEM = "View on GitHub";

export const IDLE_WORDS = { nothing: "Nothing to do for these yet" } as const;

export const stepTitle = (label: string, count: number): string => (count > 1 ? `${label}, each in its own review` : label);
export const PUBLISH_FAILED = "Couldn't publish";
export const COULD_NOT_PUBLISH = "Could not publish";
export const PUBLISH_TRANSIENT_GITHUB_FAILED = "GitHub is having a temporary problem right now. Try again in a moment.";
export const PUBLISH_EMPTY_FALLBACK = "Try again in a moment.";

export const AUTO_PUBLISH_ON: Words = {
  title: "Automatic publish is on",
  description: "This document is published the moment it's approved. You can close the tab. Nothing else to do.",
};
export const AUTO_PUBLISH_FAILED = "Couldn't turn on automatic publish";
export const AUTO_PUBLISH_DECLINED = "GitHub declined. You can still publish manually once it's approved.";

export const MERGE_OFFER = {
  title: "Publish this review?",
  confirm: "Publish",
  description: (number: number | string) => `Review #${number} is ready to publish.`,
} as const;
export const STILL_CANT_PUBLISH = "Still can't publish";
const CANT_PUBLISH_YET = "Can't publish yet";
const ARM_OFFER = { confirm: PUBLISH_WHEN_APPROVED, cancel: "Not now", question: "Want it published automatically as soon as that happens?" } as const;

export const armOffer = (block: Pick<PublishBlock, "title" | "detail">, reason?: string | null) => ({
  title: block.title,
  description: `${reason ?? block.detail} ${ARM_OFFER.question}`,
  confirm: ARM_OFFER.confirm,
  cancel: ARM_OFFER.cancel,
});

export const approveConfirm = (count: number, noun: CopyNoun = "document", autoMerge = false, name?: string) => {
  const target = count === 1 ? clipTargetName(name) : "";
  return {
    title: count === 1 ? (target ? `Approve ${target}?` : `Approve this ${noun}?`) : `Approve ${count} ${noun}s?`,
    description:
      count === 1
        ? autoMerge
          ? "You're signing off on this version. It's set to publish automatically, so approving makes it go live."
          : "You're signing off on this version. Your approval is recorded, and publishing unlocks once every required approval is in."
        : "You're signing off on these versions. Your approvals are recorded, and each one can be published once every required approval is in.",
    confirm: "Approve",
  } as const;
};
export const APPROVE_FAILED = "Couldn't approve";
export const REVIEW_NOT_ACCEPTED = "GitHub didn't accept this review.";
export const approved = (autoMerge: boolean): Words => ({
  title: "Approved",
  description: autoMerge ? "Your sign-off is in. This publishes automatically in a moment." : "Your sign-off is in. Publish unlocks once every required approval is met.",
});
export const ASK_CHANGES_PROMPT = {
  title: "Ask for changes",
  description: "Tell the author what needs another pass. Publishing pauses until you approve an updated version.",
  label: "Note to the author",
  placeholder: "What should change?",
  confirm: "Send",
  required: "Add a short note so the author knows what to change.",
} as const;
export const ASK_CHANGES_SENT: Words = { title: "Sent to the author", description: "Publishing is paused until you approve an updated version." };
export const ASK_CHANGES_FAILED = "Couldn't send that";

export function askChangesPrompt(enforced: boolean | null = true) {
  return {
    ...ASK_CHANGES_PROMPT,
    description:
      enforced === true
        ? ASK_CHANGES_PROMPT.description
        : enforced === false
          ? "Tell the author what needs another pass. Publishing isn't blocked on GitHub here, though specgit asks them to review your note first."
          : "Tell the author what needs another pass.",
  } as const;
}

export function askChangesSent(enforced: boolean | null = true): Words {
  if (enforced === true) return ASK_CHANGES_SENT;
  if (enforced === false) {
    return {
      title: ASK_CHANGES_SENT.title,
      description: "Your note is on GitHub. This repo doesn't block publishing, so specgit will confirm your note before anyone publishes.",
    };
  }
  return {
    title: ASK_CHANGES_SENT.title,
    description: "Your note is posted on the review on GitHub.",
  };
}

export interface ChangesRequestedConfirmNote {
  login: string;
  body?: string;
  file?: string;
}

const NOTE_QUOTE_MAX = 280;
const NOTES_IN_MODAL_MAX = 3;

const clipNoteQuote = (raw: string): string => {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= NOTE_QUOTE_MAX) return clean;
  return `${clean.slice(0, NOTE_QUOTE_MAX - 1).trimEnd()}…`;
};

export function changesRequestedPublishConfirm(
  notes: readonly ChangesRequestedConfirmNote[],
  options?: { quota?: PublishQuota | null; needed?: number; repoLabel?: string; withBoard?: boolean; deleted?: boolean; noun?: Noun; count?: number; warning?: string | null },
): { title: string; quote?: string; lines: string[]; description: string; confirm: string } {
  const count = options?.count ?? 1;
  const noun = options?.noun ?? "document";
  const whoLogins = [...new Set(notes.map((one) => one.login))];
  const title =
    whoLogins.length === 1
      ? `${whoLogins[0]} asked for changes`
      : whoLogins.length === 2
        ? `${whoLogins[0]} and ${whoLogins[1]} asked for changes`
        : `${whoLogins.length} reviewers asked for changes`;
  const multiFile = new Set(notes.map((one) => one.file).filter(Boolean)).size > 1;
  const formattedLines = notes
    .slice(0, NOTES_IN_MODAL_MAX)
    .map((one) => {
      const quoted = one.body ? `"${clipNoteQuote(one.body)}"` : null;
      if (multiFile && one.file) {
        return quoted ? `${one.login} on ${one.file}: ${quoted}` : `${one.login} asked for changes on ${one.file}.`;
      }
      if (whoLogins.length > 1) {
        return quoted ? `${one.login}: ${quoted}` : `${one.login} asked for changes.`;
      }
      return quoted ?? "";
    })
    .filter(Boolean);
  if (notes.length > NOTES_IN_MODAL_MAX) {
    const extra = notes.length - NOTES_IN_MODAL_MAX;
    formattedLines.push(`${extra} more ${extra === 1 ? "note" : "notes"} requesting changes.`);
  }
  const quote = formattedLines.length > 0 ? formattedLines.join("\n") : undefined;
  const deletedLine = options?.deleted ? `This removes the ${noun} from the official version.` : "";
  const boardLine = count > 1 && options?.withBoard ? "Notes publish first and the board last, so its cards never point at unpublished notes." : "";
  const quotaLine = options?.needed && options.needed > 0
    ? publishQuotaSentence(options.needed, options.quota, undefined, options.repoLabel)
    : "";
  const question = "This repository doesn't require approval on GitHub. Publish anyway?";
  const tail = [options?.warning, question, deletedLine, boardLine, quotaLine].filter(Boolean).join(" ");
  const description = quote ? `${quote}\n\n${tail}` : tail;
  return {
    title,
    ...(quote ? { quote } : {}),
    lines: formattedLines,
    description,
    confirm: "Publish anyway",
  };
}
export interface BlockedPublish {
  mergeableState?: PrMergeableState | null;
  canMerge?: boolean;
  reason?: string | null;
  prUrl?: string | null;
  pr?: PrInfo | null;
}

type BlockedDecision =
  | { kind: "resolve" }
  | { kind: "merge"; title: string; description: string; confirm: string }
  | { kind: "arm"; title: string; description: string; confirm: string; cancel: string }
  | { kind: "alert"; title: string; description: string | null | undefined; href: string | null | undefined; hrefLabel: string };

export function decideBlocked(body: BlockedPublish, canResolve: boolean): BlockedDecision {
  const pr = body.pr ?? null;
  if (body.mergeableState === "dirty" && canResolve) return { kind: "resolve" };
  if (body.canMerge) {
    return { kind: "merge", title: MERGE_OFFER.title, description: body.reason || MERGE_OFFER.description(pr?.number ?? ""), confirm: MERGE_OFFER.confirm };
  }
  const block: PublishBlock | null = describePublishBlock(body.mergeableState ?? null, pr?.reviewPolicy, pr?.autoMergeEnabled);
  const approvalGate = block?.kind === "reviews" || block?.kind === "changes_requested";
  if (block && approvalGate && !pr?.autoMergeEnabled && pr?.reviewPolicy?.viewerCanEnableAutoMerge !== false) {
    return { kind: "arm", ...armOffer(block, body.reason) };
  }
  return { kind: "alert", title: block?.title ?? CANT_PUBLISH_YET, description: body.reason, href: body.prUrl, hrefLabel: VIEW_ON_GITHUB };
}

export const APPROVE_IN_SPECGIT = "Approve in specgit";

export type ItemOutcome = { path: string; status: "done" } | { path: string; status: "waiting" | "failed" | "skipped"; reason: string };

export function outcomeLine(outcome: ItemOutcome, nameOf: (path: string) => string = (path) => path.split("/").pop() ?? path): string {
  const name = nameOf(outcome.path);
  return outcome.status === "done" ? `${name}: done` : `${name}: ${outcome.reason}`;
}

export const NOT_EVERYTHING_WENT_THROUGH = "Some files weren't finished";

const countOf = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

export function outcomesDescription(groups: number, files: number, noun: Noun = "document"): string {
  return [groups && countOf(groups, "group"), files && countOf(files, noun)].filter(Boolean).join(" and ");
}

export function deletedWords(noun: CopyNoun, path: string, branch: string | null, deletedAssets: number): { title: string; description: string } {
  const assetNote = deletedAssets ? ` ${deletedAssets} unused image${deletedAssets === 1 ? "" : "s"} cleaned up.` : "";
  const title = noun === "board" ? "Board deleted" : noun === "base" ? "Base deleted" : noun === "note" ? "Note deleted" : "Document deleted";
  return { title, description: `${path} was removed${branch ? ` from ${branch}` : ""}.${assetNote}` };
}
export const couldntDeleteTitle = (noun: CopyNoun): string => `Couldn't delete the ${noun}`;

export const COULDNT_FINISH = "Couldn't finish that";
export const TRY_AGAIN = "Please try again.";

export function setOpenCommentsWarning(files: ReadonlyArray<{ name: string; openComments: number }>): string | null {
  const said = files.filter((file) => file.openComments > 0).map((file) => `${file.name} has ${file.openComments} open ${file.openComments === 1 ? "comment" : "comments"}.`);
  return said.length ? said.join(" ") : null;
}

export const setSubmitTitle = (count: number): string => `Submit ${count} ${count === 1 ? "file" : "files"} for review`;

export interface PublishQuota {
  limit: number | null;
  used: number;
  period?: "week" | "month";
  resetAt?: number;
  ownerLogin?: string;
  ownerKind?: "user" | "organization";
  canManageBilling?: boolean;
}

export function formatPublishResetCountdown(resetAt: number, now: number = Date.now()): string {
  const ms = resetAt - now;
  if (!Number.isFinite(ms) || ms < 60_000) return "soon";
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  if (days >= 1) return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
  if (hours >= 1) return minutes > 0 ? `in ${hours}h ${minutes}m` : `in ${hours}h`;
  return `in ${minutes}m`;
}

export function publishResetLabel(resetAt?: number, now: number = Date.now()): string {
  if (resetAt !== undefined && Number.isFinite(resetAt)) {
    return `Resets ${formatPublishResetCountdown(resetAt, now)}`;
  }
  return "Resets Monday";
}

export function publishQuotaSentence(count: number, quota?: PublishQuota | null, now?: number, repoLabel?: string): string {
  if (!quota || quota.limit === null || !Number.isFinite(quota.limit)) return "";
  const unit = quota.period === "month" ? "this month" : "this week";
  if (quota.canManageBilling === false) {
    const remaining = Math.max(0, quota.limit - quota.used);
    if (remaining <= 0 || count > remaining) return "";
    const left = Math.max(0, remaining - count);
    if (left > 0) return "";
    const target = repoLabel?.trim() ? repoLabel.trim() : "this repo";
    const reset = quota.resetAt !== undefined ? ` (resets ${formatPublishResetCountdown(quota.resetAt, now)})` : "";
    return count === 1
      ? `This uses the last free publish left for ${target} ${unit}${reset}.`
      : `This uses the last ${count} free publishes left for ${target} ${unit}${reset}.`;
  }
  const left = Math.max(0, quota.limit - quota.used - count);
  if (left === 0 && quota.resetAt !== undefined) {
    return `This uses ${count} of your ${quota.limit} publishes ${unit} (0 left, resets ${formatPublishResetCountdown(quota.resetAt, now)}).`;
  }
  return `This uses ${count} of your ${quota.limit} publishes ${unit} (${left} left).`;
}

export const unsentSentence = (unsent: number, count: number): string | null =>
  unsent === 0 ? null : unsent === count ? (count === 1 ? "It was never sent for review, so it goes straight into the published version." : "None of them was sent for review, so they go straight into the published version.") : `${unsent} of them ${unsent === 1 ? "was" : "were"} never sent for review, so ${unsent === 1 ? "it goes" : "they go"} straight into the published version.`;

export const submitReviewsWords = (reviews: number): string | null => (reviews > 1 ? `This sends ${reviews} reviews, one for each.` : null);

export const deletedPublishSentence = (deleted: number, count: number, noun: Noun = "note"): string | null =>
  deleted <= 0
    ? null
    : deleted === 1 && count === 1
      ? `This removes the ${noun} from the official version.`
      : deleted === count
        ? `This removes these ${noun}s from the official version.`
        : deleted === 1
          ? `This removes 1 ${noun} from the official version.`
          : `This removes ${deleted} ${noun}s from the official version.`;

export function setPublishConfirm(names: readonly string[], count: number, withBoard = false, quota?: PublishQuota | null, unsent = 0, publishes = count, deleted = 0, noun: Noun = "note", repoLabel?: string): { title: string; description: string; confirm: string } {
  const board = count > 1 && withBoard ? "Notes publish first and the board last, so its cards never point at unpublished notes." : "";
  return {
    title: count === 1 ? `Publish ${countOf(count, noun)}?` : `Publish ${countOf(count, noun)} together?`,
    description: [`${names.join(", ")}.`, deletedPublishSentence(deleted, count, noun), board, unsentSentence(unsent, count), publishQuotaSentence(publishes, quota, undefined, repoLabel)].filter(Boolean).join(" "),
    confirm: "Publish",
  };
}
