import { STATUS_HELD_REASONS, STATUS_ROW_BUTTONS, type StatusRowButton } from "../shared/review-flow";
import { STAY_HELD } from "../stay/words";

export type HeldResolveKind = "missing-draft" | "removed-on-github" | "closed-on-github";
export type LiveDeletePhase = "armed" | "closing" | null;

export interface HeldDecoration {
  reason: string;
  button?: StatusRowButton;
  resolve?: HeldResolveKind;
  stripCheck?: boolean;
}

const OFFLINE_RENAME_SUFFIX = `${STATUS_ROW_BUTTONS["resume-sync"]} to update.`;

export function isOfflineHold(rawHold: string | null): boolean {
  if (rawHold === null) return false;
  return rawHold === STAY_HELD.offline || rawHold.startsWith(STATUS_HELD_REASONS.workingOffline) || rawHold.endsWith(OFFLINE_RENAME_SUFFIX);
}

export function offlineReasonOf(rawHold: string | null): string {
  if (rawHold !== null && rawHold.endsWith(OFFLINE_RENAME_SUFFIX)) return rawHold;
  return STATUS_HELD_REASONS.workingOffline;
}

export function missingDraftReasonOf(rawHold: string | null, isNewer: boolean): string {
  if (rawHold !== null && (rawHold === STATUS_HELD_REASONS.deletedHereReopenedOnGitHub || /reopened/i.test(rawHold))) {
    return STATUS_HELD_REASONS.deletedHereReopenedOnGitHub;
  }
  if (isNewer || (rawHold !== null && (rawHold === STATUS_HELD_REASONS.deletedHereNewerOnGitHub || /newer/i.test(rawHold)))) {
    return STATUS_HELD_REASONS.deletedHereNewerOnGitHub;
  }
  return STATUS_HELD_REASONS.deletedHereStillOnGitHub;
}

export function classifyLocalHold(rawHold: string | null): HeldDecoration | null {
  if (rawHold === null) return null;
  if (rawHold === STATUS_HELD_REASONS.removedOnGitHub || /^removed on github/i.test(rawHold)) {
    return { reason: STATUS_HELD_REASONS.removedOnGitHub, button: "resolve", resolve: "removed-on-github", stripCheck: true };
  }
  if (
    rawHold === STATUS_HELD_REASONS.closedOnGitHub ||
    rawHold === STAY_HELD.closedElsewhere ||
    rawHold === STAY_HELD.closedElsewhereNew ||
    rawHold === STAY_HELD.stopped ||
    rawHold === STAY_HELD.ended
  ) {
    return {
      reason: rawHold === STAY_HELD.closedElsewhereNew ? rawHold : STATUS_HELD_REASONS.closedOnGitHub,
      button: "resolve",
      resolve: "closed-on-github",
      stripCheck: true,
    };
  }
  if (rawHold === STAY_HELD.closed || rawHold === STATUS_HELD_REASONS.changedWhileClosed) {
    return { reason: STATUS_HELD_REASONS.changedWhileClosed, button: "save-now" };
  }
  if (rawHold === STAY_HELD.tries || rawHold === STATUS_HELD_REASONS.couldntSave) {
    return { reason: STATUS_HELD_REASONS.couldntSave, button: "save-now" };
  }
  if (
    rawHold === STAY_HELD.flurry ||
    rawHold === STAY_HELD.held ||
    rawHold === STAY_HELD.baseline ||
    rawHold === STAY_HELD.github ||
    rawHold === STATUS_HELD_REASONS.notSavedYet
  ) {
    return { reason: STATUS_HELD_REASONS.notSavedYet, button: "save-now" };
  }
  if (rawHold === STAY_HELD.group) {
    return { reason: rawHold };
  }
  return { reason: rawHold, button: "save-now" };
}
