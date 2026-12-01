import { heldKind, type GroupOverview } from "./groups";
import { groupFix, type HeldGroup } from "./status-list";

export interface GroupControls {
  ungroup: boolean;
  stop: boolean;
  settle: boolean;
  picks: { mine: boolean; theirs: boolean };
}

export function groupControls(overview: Pick<GroupOverview, "hold" | "ending"> & Partial<HeldGroup>): GroupControls {
  const ending = overview.ending;
  return {
    ungroup: !ending,
    stop: Boolean(ending),
    settle: groupFix({ mergeableState: null, ...overview }) === "conflict",
    picks: { mine: heldKind(overview.hold), theirs: overview.hold === "overlap" },
  };
}

export const stoppedEndingWords = (name: string, remaining: number | undefined): string =>
  remaining === undefined
    ? `Stopped taking ${name} apart. The files still in it stay in it.`
    : `Stopped taking ${name} apart. ${remaining === 1 ? "1 file stays" : `${remaining} files stay`} in the group.`;
