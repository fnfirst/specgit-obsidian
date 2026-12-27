import type { App } from "obsidian";
import { MENU_RULE, openLiveMenu, type MenuLine } from "../brand/menu";
import { askChoices } from "../changes/dialogs";
import type { PanelHost, PanelMenuItem } from "../shared/status-panel";

export type NativeMenuItem = PanelMenuItem & { section?: string };

export function menuLinesOf(items: readonly NativeMenuItem[]): Array<MenuLine | typeof MENU_RULE> {
  const lines: Array<MenuLine | typeof MENU_RULE> = [];
  let prevSection: string | undefined;
  let hadAction = false;
  let hadDanger = false;
  for (const item of items) {
    if (lines.length > 0) {
      const sectionBreak = (item.section !== undefined || prevSection !== undefined) && item.section !== prevSection;
      const dangerBreak = item.section === undefined && prevSection === undefined && item.danger === true && hadAction && !hadDanger;
      if (sectionBreak || dangerBreak) lines.push(MENU_RULE);
    }
    lines.push({
      label: item.label,
      ...(item.reason ? {} : { run: item.disabled ? () => undefined : item.run }),
      ...(item.danger ? { danger: true } : {}),
      ...(item.disabled ? { disabled: true } : {}),
    });
    prevSection = item.section;
    if (!item.reason) {
      hadAction = true;
      if (item.danger) hadDanger = true;
    }
  }
  return lines;
}

export const nativeHost = (app: App): Required<Pick<PanelHost, "openMenu" | "confirm">> => ({
  openMenu: (items, anchor, onClose) => {
    const live = openLiveMenu(anchor, menuLinesOf(items), () => onClose?.());
    return {
      update: (next) => live.update(menuLinesOf(next)),
      close: () => live.close(),
    };
  },
  confirm: (question, signal) => askChoices(app, question, signal),
});
