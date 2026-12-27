import { BUSY_WORDS, CATCH_UP, GROUP_BUSY_WORDS, STATUS_CARD, STATUS_DOING, STATUS_RUNNING, type StatusRunning } from "../review-flow";
import type { GroupAction, PanelAction, PinnedAction, RowAction, StatusDoing, StatusTarget } from "./types";

export function assertNever(value: never): never {
  throw new Error(`Unhandled status panel action: ${JSON.stringify(value)}`);
}

export const PANEL_ARRIVE_MS = 500;

export const inNote = (target: StatusTarget, base: string): boolean => target === base || target.startsWith(`${base}:`);

export function targetOf(action: PanelAction): StatusTarget {
  switch (action.type) {
    case "row":
      return `row:${action.id}`;
    case "group":
    case "rename-group":
      return `group:${action.id}`;
    case "take-out":
      return `group:${action.group}`;
    case "pinned":
      return `pinned:${action.action}`;
    case "show-changes":
      return "pinned:show-changes";
    case "fold":
      return `fold:${action.id}`;
    case "fold-item":
      return action.action === "bring-in" ? `row:${action.id}` : `fold:${action.fold}`;
    case "group-together":
    case "add-to-group":
      return "bar";
    case "approve":
    case "publish":
      return action.ids.length === 1 ? `row:${action.ids[0]}:${action.type}` : "footer";
    case "discard":
      return action.ids.length === 1 ? `row:${action.ids[0]}:discard` : "footer:discard";
    case "submit":
      return "step";
    case "add-reviewer":
    case "remove-reviewer":
      return "reviewers";
    case "retry":
      return "panel";
  }
}

interface ActionWords {
  now?: string;
  later?: string;
}

const NONE: ActionWords = {};
const DISCARDING: ActionWords = { later: STATUS_DOING.discarding };

const ROW_WORDS = {
  open: NONE,
  review: NONE,
  "show-changes": NONE,
  "see-github": NONE,
  "see-difference": NONE,
  "view-on-github": NONE,
  "open-web": NONE,
  "submit-only": NONE,
  "publish-only": NONE,
  join: NONE,
  "bring-in": { now: STATUS_DOING.copying },
  "bring-back": { later: STATUS_DOING.bringingIn },
  "delete-everyone": { later: BUSY_WORDS.publish },
  publish: { later: BUSY_WORDS.publish },
  rename: { now: GROUP_BUSY_WORDS.rename },
  "move-back": { now: BUSY_WORDS.unsubmit },
  "save-now": { now: STATUS_DOING.saving },
  "resume-sync": { now: STATUS_CARD.connecting },
  "stop-review": { later: GROUP_BUSY_WORDS.abandon },
  discard: DISCARDING,
  "catch-up": { later: CATCH_UP.busy },
  choose: { later: CATCH_UP.busy },
  resolve: { later: STATUS_DOING.saving },
  "add-reviewer": { later: BUSY_WORDS["ask-review"] },
} as const satisfies Record<RowAction, ActionWords>;

const GROUP_WORDS = {
  rename: NONE,
  "open-web": NONE,
  "view-on-github": NONE,
  "submit-only": NONE,
  "publish-only": NONE,
  "move-back": { now: BUSY_WORDS.unsubmit },
  ungroup: { later: GROUP_BUSY_WORDS.ungroup },
  "stop-review": { later: GROUP_BUSY_WORDS.abandon },
  "catch-up": { later: CATCH_UP.busy },
  choose: { later: CATCH_UP.busy },
  "add-reviewer": { later: BUSY_WORDS["ask-review"] },
} as const satisfies Record<GroupAction, ActionWords>;

const PINNED_WORDS = {
  "open-in-specgit": NONE,
  "copy-link": NONE,
  "view-on-github": NONE,
  disconnect: NONE,
  propose: NONE,
  "add-reviewer": NONE,
  "connect-live": { now: STATUS_CARD.connecting },
  "bring-in": { now: STATUS_DOING.bringingIn },
  "ask-changes": { later: BUSY_WORDS["ask-changes"] },
  discard: DISCARDING,
  "move-to-trash": DISCARDING,
  "keep-copy": { later: STATUS_DOING.saving },
  "catch-up": { later: CATCH_UP.busy },
  choose: { later: CATCH_UP.busy },
} as const satisfies Record<PinnedAction, ActionWords>;

function wordsOf(action: PanelAction): ActionWords {
  switch (action.type) {
    case "row":
      return ROW_WORDS[action.action];
    case "group":
      return GROUP_WORDS[action.action];
    case "pinned":
      return PINNED_WORDS[action.action];
    case "fold":
      return action.id === "not-here" ? { now: STATUS_DOING.copying } : action.id === "newer" ? { now: STATUS_DOING.bringingIn } : NONE;
    case "fold-item":
      return action.action === "bring-in" ? { now: STATUS_DOING.copying } : NONE;
    case "submit":
      return { now: BUSY_WORDS.submit };
    case "take-out":
      return { now: GROUP_BUSY_WORDS.remove };
    case "group-together":
      return { now: GROUP_BUSY_WORDS.create };
    case "add-to-group":
      return { now: action.group === null ? GROUP_BUSY_WORDS.create : GROUP_BUSY_WORDS.add };
    case "rename-group":
      return { now: GROUP_BUSY_WORDS.rename };
    case "approve":
      return { later: BUSY_WORDS.approve };
    case "publish":
      return { later: BUSY_WORDS.publish };
    case "discard":
      return DISCARDING;
    case "add-reviewer":
      return { now: BUSY_WORDS["ask-review"] };
    case "show-changes":
    case "remove-reviewer":
    case "retry":
      return NONE;
    default:
      return assertNever(action);
  }
}

export function doingOf(action: PanelAction): StatusDoing | null {
  const { now } = wordsOf(action);
  return now === undefined ? null : { target: targetOf(action), words: now };
}

export function notesOf(action: PanelAction): readonly string[] | undefined {
  switch (action.type) {
    case "row":
    case "group":
    case "rename-group":
      return [action.id];
    case "fold-item":
      return action.action === "bring-in" ? [action.id] : undefined;
    case "take-out":
      return [action.group];
    case "approve":
    case "publish":
    case "discard":
    case "submit":
    case "add-reviewer":
    case "group-together":
    case "add-to-group":
      return action.ids;
    default:
      return undefined;
  }
}

export const startsStep = (action: PanelAction): boolean =>
  action.type !== "rename-group" &&
  (doingOf(action) !== null ||
    wordsOf(action).later !== undefined ||
    action.type === "retry" ||
    (action.type === "show-changes" && action.on) ||
    (action.type === "pinned" && (action.action === "disconnect" || action.action === "propose" || action.action === "add-reviewer")) ||
    (action.type === "row" && action.action === "join") ||
    (action.type === "fold" && (action.id === "deleted" || action.id === "offered")));

export const wordsAfterDialog = (action: PanelAction): string | undefined => wordsOf(action).later;

export const pinnedDoing = (kind: StatusRunning | undefined): StatusDoing | undefined => (kind ? { target: kind === "submit" ? "step" : `pinned:${kind === "save-held" ? "save-now" : kind}`, words: STATUS_RUNNING[kind] } : undefined);
