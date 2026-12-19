import { STATUS_BAR } from "../review-flow";
import type { Checkable, Selection } from "./logic";
import type { CheckKind, PanelAction, StatusChipKey, StatusNoun, StatusPanelModel } from "./types";

interface GroupButton {
  kind: "dim" | "add" | "menu" | "group";
  label: string;
  run: () => void;
}

export function kindsOf(checkables: ReadonlyMap<string, Checkable>): { singleKind: CheckKind | null; groupableDrafts: number } {
  let only: CheckKind | null | undefined;
  let draftCount = 0;
  for (const one of checkables.values()) {
    if (only === undefined) only = one.kind;
    else if (only !== one.kind) only = null;
    if (one.kind === "submit" && one.isDraft && !one.isGroup) draftCount += 1;
  }
  return { singleKind: only ?? null, groupableDrafts: draftCount };
}

export function groupButtonOf(input: {
  model: Pick<StatusPanelModel, "groupsOff" | "grouping">;
  selection: Selection;
  chip: StatusChipKey;
  kind: CheckKind | null;
  checkedCount: number;
  singleKind: CheckKind | null;
  groupableDrafts: number;
  act: (action: PanelAction) => void;
}): GroupButton | null {
  const { model, selection, chip, kind, checkedCount, singleKind, groupableDrafts, act } = input;
  const { drafts, groups } = selection;
  if (model.groupsOff) return null;
  if (chip !== "drafts" && kind !== "submit" && checkedCount > 0 && !(chip === "all" && singleKind === "submit" && groupableDrafts >= 2)) return null;
  if (model.grouping) return { kind: "dim", label: STATUS_BAR.group, run: () => undefined };
  if (drafts.length >= 1 && groups.length === 1) {
    const target = groups[0]!;
    return { kind: "add", label: STATUS_BAR.addTo(drafts.length, target.name), run: () => act({ type: "add-to-group", ids: drafts.map((one) => one.id), group: target.id }) };
  }
  if (drafts.length >= 1 && groups.length >= 2) return { kind: "menu", label: STATUS_BAR.addToMenu(drafts.length), run: () => undefined };
  if (drafts.length >= 2 && groups.length === 0) {
    return { kind: "group", label: selection.checked.length === drafts.length ? STATUS_BAR.group : STATUS_BAR.groupCount(drafts.length), run: () => act({ type: "group-together", ids: drafts.map((one) => one.id) }) };
  }
  return { kind: "dim", label: STATUS_BAR.group, run: () => undefined };
}

export function dimGroupReasonOf(grouping: StatusPanelModel["grouping"], groups: readonly Checkable[], noun: StatusNoun): string {
  return (
    grouping?.reason ??
    (groups.length > 1
      ? `Groups can't be joined. Check one group and the ${noun}s to add.`
      : groups.length === 1
        ? `Check ${noun}s to add to ${groups[0]!.name}.`
        : STATUS_BAR.groupReason(noun))
  );
}
