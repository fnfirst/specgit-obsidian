import { MOVE_BACK_FAILED, SUBMIT_FAILED } from "./lifecycle-copy";

export const LOST_ANSWER_TITLE = "We're not sure that worked";
export const LOST_ANSWER_DESCRIPTION = "specgit didn't answer, so we can't tell yet. We're checking now.";

export const LOST_ANSWER_WORDS = { title: LOST_ANSWER_TITLE, description: LOST_ANSWER_DESCRIPTION } as const;

export const LOST_ANSWER_WAITING_DESCRIPTION = "specgit didn't answer, so we can't tell yet. We'll check when your connection is back.";
export const LOST_ANSWER_NOT_DONE_TITLE_SUBMIT = SUBMIT_FAILED;
export const LOST_ANSWER_NOT_DONE_TITLE_DRAFT = MOVE_BACK_FAILED;
export const LOST_ANSWER_NOT_DONE_DESCRIPTION = "Your changes are kept.";
export const LOST_ANSWER_RETRY = "Try again";

export function lostAnswerKeptWords(names: readonly string[], several = names.length > 1): string {
  if (!several || names.length === 0) return LOST_ANSWER_NOT_DONE_DESCRIPTION;
  if (names.length === 1) return `Your changes to ${names[0]} are kept.`;
  return `Your changes to ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} are kept.`;
}

export function lostAnswerUnclearWords(names: readonly string[]): string {
  return names.length === 1 ? `The Status panel shows where ${names[0]} is now.` : "The Status panel shows where these notes are now.";
}

export const CHOICE_SAVE_FAILED = {
  waitingOnline: (name: string): string => `Couldn't save ${name} while offline. Your choice stays here and will retry when you're online.`,
  waitingRetry: (name: string): string => `GitHub is busy, so your choice for ${name} wasn't saved yet. It's kept here and will retry shortly.`,
  notSaved: (name: string): string => `Couldn't save your choice for ${name}. Your copy is kept here. Open Status to try again.`,
} as const;

const LOST_NAMES = new Set(["AbortError", "TimeoutError", "NetworkError"]);

const NETWORK_WORDS = /failed to fetch|networkerror|load failed|fetch failed|network (error|request failed|connection)|connection (reset|closed|lost)|terminated|ERR_[A-Z_]+/i;

export function isLostAnswer(err: unknown): boolean {
  const named = err as { name?: unknown; message?: unknown } | null | undefined;
  if (typeof named?.name !== "string") return false;
  if (LOST_NAMES.has(named.name)) return true;
  return named.name === "TypeError" && typeof named.message === "string" && NETWORK_WORDS.test(named.message);
}
