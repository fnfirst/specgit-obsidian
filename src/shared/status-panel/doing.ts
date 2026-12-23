import { BUSY_WORDS, CATCH_UP, GROUP_BUSY_WORDS, STATUS_CARD, STATUS_DOING, STATUS_RUNNING, type StatusRunning } from "../review-flow";
import type { PanelAction, StatusDoing, StatusTarget } from "./types";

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

const DISCARDING: ActionWords = { later: STATUS_DOING.discarding };

function wordsOf(action: PanelAction): ActionWords {
  switch (action.type) {
    case "row":
      switch (action.action) {
        case "bring-in":
          return { now: STATUS_DOING.copying };
        case "move-back":
          return { now: BUSY_WORDS.unsubmit };
        case "save-now":
          return { now: STATUS_DOING.saving };
        case "resume-sync":
          return { now: STATUS_CARD.connecting };
        case "stop-review":
          return { later: GROUP_BUSY_WORDS.abandon };
        case "discard":
          return DISCARDING;
        case "catch-up":
        case "choose":
          return { later: CATCH_UP.busy };
        case "resolve":
          return { later: STATUS_DOING.saving };
        case "add-reviewer":
          return { later: BUSY_WORDS["ask-review"] };
        default:
          return {};
      }
    case "group":
      switch (action.action) {
        case "move-back":
          return { now: BUSY_WORDS.unsubmit };
        case "ungroup":
          return { later: GROUP_BUSY_WORDS.ungroup };
        case "stop-review":
          return { later: GROUP_BUSY_WORDS.abandon };
        case "catch-up":
        case "choose":
          return { later: CATCH_UP.busy };
        case "add-reviewer":
          return { later: BUSY_WORDS["ask-review"] };
        default:
          return {};
      }
    case "pinned":
      switch (action.action) {
        case "connect-live":
          return { now: STATUS_CARD.connecting };
        case "bring-in":
          return { now: STATUS_DOING.bringingIn };
        case "ask-changes":
          return { later: BUSY_WORDS["ask-changes"] };
        case "discard":
        case "move-to-trash":
          return DISCARDING;
        case "keep-copy":
          return { later: STATUS_DOING.saving };
        case "catch-up":
        case "choose":
          return { later: CATCH_UP.busy };
        default:
          return {};
      }
    case "fold":
      return action.id === "not-here" ? { now: STATUS_DOING.copying } : action.id === "newer" ? { now: STATUS_DOING.bringingIn } : {};
    case "fold-item":
      return action.action === "bring-in" ? { now: STATUS_DOING.copying } : {};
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
    default:
      return {};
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
