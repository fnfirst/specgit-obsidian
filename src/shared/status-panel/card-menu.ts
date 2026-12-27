import type { StatusGroupMenuItem } from "../review-flow";
import type { Layout } from "./logic";
import { PINNED_MENU_LABEL, cardButtons, showsDiscardDraft } from "./pinned";
import { groupMenuItems, groupMenuLabel, isCautionGroupMenuItem, isCautionRowMenuItem, isViewOnlyGroupMenuItem, isViewOnlyRowMenuItem, menuInOrder, rowMenuItems, rowMenuLabel } from "./rows";
import type { PanelMenuItem, PinnedMenuItem, StatusDraftEnd, StatusNoun, StatusRowMenuItem } from "./types";

const GROUP_CARD_ITEMS: readonly StatusGroupMenuItem[] = ["add-reviewer", "move-back", "stop-review", "view-on-github"];

export function cardMenuItemsFor(
  layout: Pick<Layout, "pinned" | "entries">,
  options: { noun: StatusNoun; readOnly: boolean; cardOnly: boolean; singleOpen: boolean; busy?: boolean; quiet?: boolean; draftEnd?: StatusDraftEnd },
  callbacks: {
    onPinned: (action: PinnedMenuItem) => void;
    onRow: (id: string, action: StatusRowMenuItem) => void;
    onGroup: (id: string, action: StatusGroupMenuItem) => void;
  },
): PanelMenuItem[] {
  const open = layout.pinned;
  if (!open) return [];
  const ownItems = open.menu ?? [];
  const before = ownItems
    .filter((item) => item !== "view-on-github" && item !== "discard")
    .map((item): PanelMenuItem => ({ key: `pinned:${item}`, label: PINNED_MENU_LABEL[item], run: () => callbacks.onPinned(item) }));
  const discardOwn: PanelMenuItem[] =
    !options.readOnly && ownItems.includes("discard")
      ? [
          {
            key: "pinned:discard",
            label: PINNED_MENU_LABEL.discard,
            caution: true,
            ...(options.busy ? { disabled: true } : {}),
            run: () => {
              if (options.busy) return;
              callbacks.onPinned("discard");
            },
          },
        ]
      : [];
  const after = ownItems
    .filter((item) => item === "view-on-github")
    .map((item): PanelMenuItem => ({ key: `pinned:${item}`, label: PINNED_MENU_LABEL[item], run: () => callbacks.onPinned(item) }));
  const ownNames = new Set<string>(ownItems);
  const buttons = options.readOnly ? [] : cardButtons(open);
  const ownStep = (item: StatusRowMenuItem): boolean =>
    item === "open" ||
    item === "show-changes" ||
    (item === "submit-only" && (open.local === true || buttons.includes("submit"))) ||
    (item === "publish-only" && (open.local === true || buttons.includes("publish"))) ||
    (item === "stop-review" && showsDiscardDraft(open, { readOnly: options.readOnly, quiet: options.quiet, buttonCount: buttons.length }));
  const openEntry = layout.entries.find((entry) => entry.open);
  let derived: PanelMenuItem[] = [];
  if (openEntry?.item.kind === "doc" && open.step !== "bring-in") {
    const row = openEntry.item;
    derived = rowMenuItems(row, { noun: options.noun, readOnly: options.readOnly })
      .filter((item) => !ownStep(item) && !ownNames.has(item))
      .map((item): PanelMenuItem => {
        const mutating = !isViewOnlyRowMenuItem(item);
        return {
          key: `row:${item}`,
          label: rowMenuLabel(item, options.draftEnd, row.state),
          ...(isCautionRowMenuItem(item, row.state) ? { caution: true } : {}),
          ...(options.busy && mutating ? { disabled: true } : {}),
          run: () => {
            if (options.busy && mutating) return;
            callbacks.onRow(row.id, item);
          },
        };
      });
  } else if (openEntry?.item.kind === "group") {
    const group = openEntry.item;
    derived = groupMenuItems(group, { readOnly: options.readOnly })
      .filter((item) => GROUP_CARD_ITEMS.includes(item) && !ownNames.has(item))
      .map((item): PanelMenuItem => {
        const mutating = !isViewOnlyGroupMenuItem(item);
        return {
          key: `group:${item}`,
          label: groupMenuLabel(item, group.name, options.draftEnd, group.state),
          ...(isCautionGroupMenuItem(item) ? { caution: true } : {}),
          ...(options.busy && mutating ? { disabled: true } : {}),
          run: () => {
            if (options.busy && mutating) return;
            callbacks.onGroup(group.id, item);
          },
        };
      });
  }
  return menuInOrder([...before, ...derived, ...discardOwn, ...after]);
}
