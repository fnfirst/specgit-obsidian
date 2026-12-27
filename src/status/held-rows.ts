import { RENAMING_WORDS } from "../changes/words";
import { STATUS_HELD_REASONS, STATUS_NO_STEP, type StatusRowButton } from "../shared/review-flow";
import { STAY_HELD } from "../stay/words";

export type HeldResolveKind = "missing-draft" | "missing-review" | "removed-on-github" | "closed-on-github";
export type LiveDeletePhase = "armed" | "closing" | null;

export interface HeldDecoration {
  reason: string;
  button?: StatusRowButton;
  resolve?: HeldResolveKind;
  stripCheck?: boolean;
}

const OFFLINE_RENAMED_TO = /^Renamed to (.+) on GitHub\. Resume sync to update\.$/;
const OFFLINE_RENAMED_FROM = /^Renamed from (.+)\. Resume sync to update\.$/;

const isOfflineRenameHold = (rawHold: string | null): boolean =>
  rawHold !== null && (OFFLINE_RENAMED_TO.test(rawHold) || OFFLINE_RENAMED_FROM.test(rawHold));

export function isOfflineHold(rawHold: string | null): boolean {
  if (rawHold === null) return false;
  return (
    rawHold.startsWith(STAY_HELD.offline) ||
    rawHold === STATUS_HELD_REASONS.workingOfflinePublishedChanged ||
    rawHold === STATUS_HELD_REASONS.workingOfflineNewerOnGitHub ||
    rawHold.startsWith(STATUS_HELD_REASONS.workingOffline) ||
    isOfflineRenameHold(rawHold)
  );
}

export function offlineReasonOf(rawHold: string | null, isNewer = false, publishedChanged = false): string {
  if (isOfflineRenameHold(rawHold)) return rawHold!;
  if (publishedChanged) return STATUS_HELD_REASONS.workingOfflinePublishedChanged;
  if (isNewer) return STATUS_HELD_REASONS.workingOfflineNewerOnGitHub;
  return STATUS_HELD_REASONS.workingOffline;
}

export function offlineCardReasonOf(rawHold: string | null, isNewer = false, publishedChanged = false): string {
  if (isOfflineRenameHold(rawHold)) return rawHold!;
  if (publishedChanged) return STATUS_HELD_REASONS.workingOfflinePublishedChanged;
  if (isNewer) return STATUS_HELD_REASONS.workingOfflineNewerOnGitHub;
  return STATUS_NO_STEP.offline.line;
}

export function offlineRenamedTargetOf(rawHold: string | null): string | null {
  const match = rawHold?.match(OFFLINE_RENAMED_TO);
  return match?.[1] ?? null;
}

export function offlineRenamedFromOf(rawHold: string | null): string | null {
  const match = rawHold?.match(OFFLINE_RENAMED_FROM);
  return match?.[1] ?? null;
}

export function isOfflineRenamePendingTarget(rawHold: string | null): boolean {
  return rawHold !== null && OFFLINE_RENAMED_FROM.test(rawHold);
}

export function isBurstHold(rawHold: string | null): boolean {
  return (
    rawHold === STAY_HELD.flurry ||
    rawHold === STAY_HELD.held ||
    rawHold === STAY_HELD.baseline ||
    rawHold === STATUS_HELD_REASONS.notSavedYet
  );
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
  if (isUnsavableNameHold(rawHold)) {
    return { reason: rawHold, button: "rename", stripCheck: true };
  }
  if (rawHold === STAY_HELD.group || rawHold === RENAMING_WORDS) {
    return { reason: rawHold };
  }
  return { reason: rawHold, button: "save-now" };
}

export const isCaseCollisionHold = (rawHold: string | null): boolean =>
  rawHold === STATUS_HELD_REASONS.caseCollision || (rawHold !== null && rawHold.startsWith(`${STATUS_HELD_REASONS.caseCollision} `));

export const isUnsavableNameHold = (rawHold: string | null): boolean =>
  rawHold === STATUS_HELD_REASONS.needsNewName || isCaseCollisionHold(rawHold);

export function isModelReviewOpen(
  model: {
    state(): { phase: string; groups: ReadonlyArray<{ group?: { id: string; overview: { paths: readonly string[] } } }> };
    draftsKnown?: () => boolean;
    row(path: string): { entry: unknown } | undefined;
    unchangedRow(path: string): { entry: unknown } | undefined;
    flightAnswer(): { paths?: Record<string, ReadonlyArray<{ isReviewBranch?: boolean; changedStatus?: string }>> } | null;
    vaultPathFor(path: string): string;
  },
  docPath: string | null,
  path: string,
  group?: string,
): boolean {
  const state = model.state();
  if (state.phase !== "ready") return true;
  if (typeof model.draftsKnown === "function" && !model.draftsKnown()) return true;
  if (group !== undefined) {
    return state.groups.some((card) => card.group !== undefined && `g:${card.group.id}` === group && card.group.overview.paths.includes(path));
  }
  if (model.row(path)?.entry != null || model.unchangedRow(path)?.entry != null) return true;
  const flight = model.flightAnswer();
  if (!flight?.paths) return false;
  for (const [repoPath, entries] of Object.entries(flight.paths)) {
    if (repoPath !== path && repoPath !== docPath && model.vaultPathFor(repoPath) !== path) continue;
    if (entries.some((one) => one.isReviewBranch && one.changedStatus !== "removed")) return true;
  }
  return false;
}
