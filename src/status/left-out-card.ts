import { statusLeftOutWords } from "../shared/review-flow";
import type { StatusPinned } from "../shared/status-panel";

export function leftOutPinned(pinned: StatusPinned, from: string | undefined, repo: string | undefined): StatusPinned {
  if (!from || !repo || from === repo) return pinned;
  return { id: pinned.id, name: pinned.name, state: pinned.state, people: [], showChanges: false, hasReview: false, hideChanges: true, menu: [], leftOut: statusLeftOutWords(from, repo) };
}
