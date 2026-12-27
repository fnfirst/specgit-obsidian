import type { PanelAction } from "../shared/status-panel";

const READS_ONLY_ROW = new Set(["resolve", "open", "open-web", "review", "show-changes", "see-github", "see-difference", "view-on-github"]);
const READS_ONLY_GROUP = new Set(["rename", "open-web", "view-on-github"]);
const READS_ONLY_PINNED = new Set(["open-in-specgit", "copy-link", "disconnect", "view-on-github"]);

export function needsGitHub(action: PanelAction, reviewed: (id: string) => boolean = () => true, active: string | null = null): boolean {
  switch (action.type) {
    case "row":
      if (action.action === "discard") return reviewed(action.id);
      return !READS_ONLY_ROW.has(action.action);
    case "group":
      return !READS_ONLY_GROUP.has(action.action);
    case "pinned":
      if (action.action === "move-to-trash") return false;
      if (action.action === "discard") return active === null || reviewed(active);
      return !READS_ONLY_PINNED.has(action.action);
    case "discard":
      return action.ids.some(reviewed);
    case "fold":
    case "submit":
    case "approve":
    case "publish":
    case "take-out":
    case "group-together":
    case "add-to-group":
    case "rename-group":
    case "add-reviewer":
      return true;
    case "fold-item":
      return action.action === "bring-in";
    case "show-changes":
    case "remove-reviewer":
    case "retry":
      return false;
  }
}
