import { changedInBothWords } from "../stay/words";

export const JOIN_PATIENCE_MS = 8_000;

export const NEW_NOTE_JOIN_WINDOW_MS = 45_000;

export const LOCAL_FALLBACK_MS = 75_000;

export const MAX_REBINDS = 3;

export const DRAFT_AUTHOR_PATIENCE_MS = 5_000;

export const SAID = {
  outOfStep: "Live editing stopped because this note got out of sync. Click Disconnect, then Connect Live.",
  paused: "specgit is updating this note, so you can't type in it for a moment.",
  stillPaused: "Reconnecting. Keep writing, and your changes are shared when it's back.",
  readOnly: "You can read this note but not change it. You don't have write access on GitHub.",
  diverged:
    "Some of your changes couldn't be shared, so this note is read-only. Click Disconnect, then Connect Live to add them.",
  declined: "Nothing was changed, and you can choose what to keep when you Connect Live again.",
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
};
