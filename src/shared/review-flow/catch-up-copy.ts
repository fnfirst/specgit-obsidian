import type { ChangeLine } from "./catch-up-protocol";

const places = (n: number) => (n === 1 ? "1 place" : `${n} places`);

export const CATCH_UP = {
  title: (_base?: string) => "Catch up with the published version",
  done: (_base?: string) => "Caught up with the published version",
  behind: (kind: "document" | "board") => `The published version has changed since your review began. This ${kind === "board" ? "board" : "document"} is behind it.`,
  keeps: "Catching up adds those changes to your review. Everything in your review stays.",
  conflicts: (n: number) => `You and the published version both changed ${places(n)}. You'll choose what to keep.`,
  button: (_base?: string) => "Catch up",
  busy: "Catching up…",
  choose: "Choose what to keep…",
  inSpecgit: "Resolve in specgit",
  checking: "Checking the published version…",
  unread: "Couldn't read the published version.",
  elsewhere: "The published version hasn't changed this file since your review began, but it conflicts with your review in another file.",
  moreLines: (n: number) => `and ${n} more`,
  line: (line: ChangeLine): string => {
    switch (line.kind) {
      case "added":
        return `Added: ${line.text}`;
      case "removed":
        return `Removed: ${line.text}`;
      case "moved":
        return `Moved: ${line.text}`;
      case "resized":
        return `Resized: ${line.text}`;
      case "changed":
        return line.before === undefined ? `Changed: ${line.text}` : `Now: ${line.text}`;
    }
  },
  was: (before: string) => `It said: ${before}`,
  stays: "Everything in your review is still here.",
  toastDone: (summary: string, _base?: string) => ({ title: "Caught up with the published version", description: `${summary} Your edits are all still here.` }),
  toastMoved: { title: "The published version changed again", description: "Here is what it changed now. Look it over, then catch up." },
  confirm: {
    title: "Catch up this review?",
    description:
      "The published changes are added to your review. Your local edits stay. Reviewers may be asked to look again.",
    confirmLabel: "Catch up",
  },
  notShown: { title: "Caught up, but this page didn't update", description: "Reload this page to see the published changes." },
  noAnswer: { title: "Catch up is taking too long", description: "It may still go through. Your edits are safe. Reload this page to see where it stands." },
  failed: "Couldn't catch up with the published version",
  failedBody: "Please try again in a moment.",
} as const;

export const otherFileConflictsFirst = (files: string): string => `Resolve conflicts in ${files} first, then catch up the group.`;

const thingAt = (path: string): string => (path.endsWith(".canvas") ? "board" : path.endsWith(".base") ? "base" : "note");

export const DELETED_KEEP = {
  title: (name: string) => `${name} was deleted on GitHub`,
  body: (path: string, offersDiscard: boolean) => `Your draft is still saved. Keep it to publish the ${thingAt(path)} again${offersDiscard ? ", or discard it" : ""}.`,
  keep: "Keep my draft",
  keeping: "Keeping your draft…",
  keptTitle: "Draft kept",
  kept: (name: string) => `Publish it to put ${name} back on GitHub.`,
} as const;
