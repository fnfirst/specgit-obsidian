import type { Noun } from "./status-list";

export function commentWords(noun: Noun = "document") {
  return {
    title: "Comments",
    hide: "Hide comments",
    loading: "Loading…",
    loadFailed: "Failed to load comments",
    emptyWriter: `Select text in the ${noun} and choose “Comment” to start a thread.`,
    emptyReader: `No comments on this ${noun} yet.`,
  emptyOpen: "No open comments.",
  emptyResolved: "No resolved comments.",
  emptyAll: "No comments yet.",
  showAll: "Show all comments",
  historyLoading: "Loading earlier revisions…",

  selectionFallback: "(selection)",
  cancel: "Cancel",
  composerPlaceholder: "Add a comment… (Markdown, @mentions). ⌘/Ctrl+Enter to post.",
  comment: "Comment",
  posting: "Posting…",
  waitingForSave: "Waiting for the note to save…",
  saveTimedOut: { title: "The note hasn't saved yet", description: "Your comment was not posted, and your words are still in the box. Press Comment again once the note has saved." },
  saveTimedOutKept: { title: "The note hasn't saved yet", description: "Your comment was not posted. Your words come back once you post or cancel this one." },
  keptForLater: "Your words are kept and come back once you post or cancel this one.",
  cancelledKept: { title: "Comment not sent", description: "Your words are kept and come back once you post or cancel the comment you're writing." },
  postFailedTitle: "Couldn't post the comment",

  replyPlaceholder: "Reply…",
  replySending: "Sending…",
  send: "Send",
  replyFailedTitle: "Couldn't send the reply",

  sendingBadge: "sending…",
  sendingAuthor: "Sending…",
  outdated: "Outdated",
  nowReads: "Now reads:",
  wordsRemoved: "These words were removed.",
  wordsChanged: "These words changed since the comment.",
  resolved: "Resolved",
  reopened: "Reopened",
  resolve: "Resolve",
  reopen: "Reopen",
  resolveFailedTitle: "Couldn't resolve the comment",
  reopenFailedTitle: "Couldn't reopen the comment",
  unknownAuthor: "unknown",
  wholeFile: `On the whole ${noun}`,
  wholeNote: "On the whole note",
  reopenedEarlierNote: "Someone reopened an earlier copy of this conversation on GitHub. Replies here continue it on the current revision.",
  resolvedIn: (pr: number): string => `Resolved in #${pr}`,
  revision: (pr: number): string => `Revision #${pr}`,

  apply: "Apply suggestion",
  applying: "Applying…",
  applyFailedTitle: "Couldn't apply the suggestion",
  applyFailedBody: "The text it targets has been edited. Fix the sentence directly instead.",
  saveFailedTitle: "Couldn't save the suggestion",

  viewVersion: "View in that version",

  openLine: (count: number): string => `${count} open`,
  resolveAll: "Resolve all",

    saveFailed: "The comment couldn't be saved.",
    needsReview: "Comments need an open review. Starting one automatically failed. Make any edit, then post.",
  } as const;
}

export const COMMENT_WORDS = commentWords("document");
