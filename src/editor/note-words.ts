import { STATUS_CARD } from "../shared/review-flow";
import { changedInBothWords } from "../stay/words";

export const JOIN_PATIENCE_MS = 8_000;

export const NEW_NOTE_JOIN_WINDOW_MS = 45_000;

export const LOCAL_FALLBACK_MS = 75_000;

export const MAX_REBINDS = 3;

export const DRAFT_AUTHOR_PATIENCE_MS = 5_000;

const KEEP_WRITING = "Keep writing, and your changes are shared when it's back.";

export const SAID = {
  outOfStep: (stayOn = true): string =>
    `Live editing stopped because this note got out of sync. Click ${stayOn ? STATUS_CARD.workOffline : STATUS_CARD.disconnect}, then ${stayOn ? STATUS_CARD.resumeSync : STATUS_CARD.connect}.`,
  paused: "specgit is updating this note, so you can't type in it for a moment.",
  keepWriting: KEEP_WRITING,
  stillPaused: `Reconnecting. ${KEEP_WRITING}`,
  readOnly: "You can read this note but not change it. You don't have write access on GitHub.",
  diverged: (stayOn = true): string =>
    `Some of your changes couldn't be shared, so this note is read-only. Click ${stayOn ? STATUS_CARD.workOffline : STATUS_CARD.disconnect}, then ${stayOn ? STATUS_CARD.resumeSync : STATUS_CARD.connect} to add them.`,
  declined: (stayOn = true): string =>
    stayOn ? "Nothing was changed. Choose what to keep when you're ready." : `Nothing was changed, and you can choose what to keep when you ${STATUS_CARD.connect} again.`,
  refused: (name: string, why: "riff" | "schema"): string =>
    why === "schema"
      ? `A change to ${name} couldn't be kept because specgit.com can't show it. It was put back.`
      : `A change to ${name} couldn't be kept because Obsidian can't show it. It was put back.`,
  mainMoved: "The published version has changed since you started. Open the Status tab to catch up.",
  joining: "Connecting to specgit. Keys you press now aren't kept, so wait a moment.",
  joiningKept: "Connecting to specgit. Keep typing, and your changes are added when it's ready.",
  liveNow: "Live. You can type now.",
  followerReplaced: "Another pane had different text while connecting, so it now matches the live note.",
  followerKeptBoth: "Another pane and the live note changed the same sentence, so both are kept.",
  changedInBoth: changedInBothWords,
  updatedOnGithub: (name: string): string => `${name} was updated on GitHub.`,
  capEvicted: (name: string): string => `${name} paused live sync because 10 live notes are already open.`,
  rowDeleted: "A teammate deleted the row you were typing in.",
  putRowBack: "Put it back",
  copyRow: "Copy",
};
