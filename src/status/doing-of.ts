import type { ChangesState } from "../changes/model";
import type { Acting, StatusDoing, StatusItem } from "../shared/status-panel";

function noteIdsOf(ids: readonly string[], items: readonly StatusItem[]): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    const group = id.startsWith("g:") ? items.find((one) => one.kind === "group" && one.id === id) : undefined;
    if (group?.kind === "group") for (const member of group.members) out.add(member.id);
    else out.add(id);
  }
  return out;
}

function ownsFlow(acting: Acting, paths: readonly string[], items: readonly StatusItem[], activePath: string | null): boolean {
  const pinned = acting.target.startsWith("pinned");
  const clicked = noteIdsOf(acting.ids ?? (pinned && activePath !== null ? [activePath] : []), items);
  if (paths.length === 0) return false;
  if (acting.target.startsWith("row:") || pinned) return clicked.size > 0 && paths.length === clicked.size && paths.every((path) => clicked.has(path));
  return paths.every((path) => clicked.has(path));
}

export function doingOf(state: ChangesState, acting: Acting | null | undefined, items: readonly StatusItem[], activePath: string | null): StatusDoing | undefined {
  if (!acting) return undefined;
  const flow = state.busy ? state.doing : null;
  if (flow && ownsFlow(acting, flow.paths, items, activePath)) return { target: acting.target, words: flow.words };
  return acting.words ? { target: acting.target, words: acting.words } : undefined;
}
