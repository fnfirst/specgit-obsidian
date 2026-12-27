import { Menu, type MenuItem } from "obsidian";
import { isHtmlElement } from "./dom";

export interface MenuLine {
  label: string;
  run?: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export const MENU_RULE = "rule" as const;

let open: { under: HTMLElement; menu: Menu } | null = null;
let lastClosed: { under: HTMLElement; at: number } | null = null;
let pressClosedIt = false;

interface LiveMenu {
  readonly menu: Menu;
  update: (lines: ReadonlyArray<MenuLine | typeof MENU_RULE>) => void;
  close: () => void;
}

interface MenuSlot {
  item: MenuItem;
  disabled: boolean;
  run: (() => void) | undefined;
}

function sameShape(
  a: ReadonlyArray<MenuLine | typeof MENU_RULE>,
  b: ReadonlyArray<MenuLine | typeof MENU_RULE>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === MENU_RULE || right === MENU_RULE) {
      if (left !== right) return false;
      continue;
    }
    if ((left.run === undefined) !== (right.run === undefined)) return false;
  }
  return true;
}

export function openLiveMenu(under: HTMLElement, lines: ReadonlyArray<MenuLine | typeof MENU_RULE>, closed: () => void): LiveMenu {
  let currentMenu: Menu | null = null;
  let currentLines: ReadonlyArray<MenuLine | typeof MENU_RULE> = lines;
  let slots: MenuSlot[] = [];
  let isClosed = false;

  const show = (nextLines: ReadonlyArray<MenuLine | typeof MENU_RULE>): Menu => {
    const prevMenu = currentMenu;
    const menu = new Menu();
    const nextSlots: MenuSlot[] = [];
    for (const line of nextLines) {
      if (line === MENU_RULE) {
        menu.addSeparator();
        continue;
      }
      menu.addItem((item) => {
        item.setTitle(line.label);
        const slot: MenuSlot = { item, disabled: line.disabled === true, run: line.run };
        nextSlots.push(slot);
        if (line.run === undefined) {
          item.setIsLabel(true);
          (item as MenuItem & { dom?: HTMLElement }).dom?.classList.add("specgit-menu-reason");
        } else {
          item.onClick(() => {
            if (!slot.disabled) slot.run?.();
          });
        }
        if (line.disabled === true) item.setDisabled(true);
        if (line.danger === true) item.setWarning(true);
      });
    }
    currentMenu = menu;
    slots = nextSlots;
    currentLines = nextLines;
    menu.onHide(() => {
      if (currentMenu !== menu) return;
      currentMenu = null;
      isClosed = true;
      if (open?.menu === menu) open = null;
      lastClosed = { under, at: performance.now() };
      closed();
    });
    if (prevMenu) prevMenu.hide();
    open = { under, menu };
    const box = under.getBoundingClientRect();
    menu.showAtPosition({ x: box.right, y: box.bottom + 4, left: true }, under.ownerDocument);
    return menu;
  };

  const first = show(lines);
  return {
    get menu() {
      return currentMenu ?? first;
    },
    update(nextLines) {
      if (isClosed || currentMenu === null) return;
      if (nextLines.length === 0) {
        currentMenu.hide();
        return;
      }
      if (sameShape(currentLines, nextLines)) {
        let slotAt = 0;
        for (let i = 0; i < nextLines.length; i += 1) {
          const next = nextLines[i]!;
          const prev = currentLines[i]!;
          if (next === MENU_RULE || prev === MENU_RULE) continue;
          const slot = slots[slotAt++]!;
          const nextDisabled = next.disabled === true;
          const prevDisabled = prev.disabled === true;
          const nextDanger = next.danger === true;
          const prevDanger = prev.danger === true;
          slot.disabled = nextDisabled;
          slot.run = next.run;
          if (next.label !== prev.label) slot.item.setTitle(next.label);
          if (nextDisabled !== prevDisabled) slot.item.setDisabled(nextDisabled);
          if (nextDanger !== prevDanger) slot.item.setWarning(nextDanger);
        }
        currentLines = nextLines;
        return;
      }
      if (!under.isConnected) {
        currentMenu.hide();
        return;
      }
      show(nextLines);
    },
    close() {
      currentMenu?.hide();
    },
  };
}

export function openMenu(under: HTMLElement, lines: ReadonlyArray<MenuLine | typeof MENU_RULE>, closed: () => void): Menu {
  return openLiveMenu(under, lines, closed).menu;
}

export function closeMenus(): void {
  open?.menu.hide();
}

export function menuButton(lines: () => ReadonlyArray<MenuLine | typeof MENU_RULE>, setOpen: (open: boolean) => void): { onMouseDown: (event: MouseEvent) => void; onClick: (event: MouseEvent) => void } {
  return {
    onMouseDown: (event) => {
      const under = event.currentTarget as Node | null;
      pressClosedIt = under === open?.under || (lastClosed !== null && lastClosed.under === under && performance.now() - lastClosed.at < 50);
    },
    onClick: (event) => {
      const under = event.currentTarget as Node | null;
      const closing = pressClosedIt;
      pressClosedIt = false;
      if (!isHtmlElement(under) || closing) return;
      if (open?.under === under) return void open.menu.hide();
      const menu = openMenu(under, lines(), () => setOpen(false));
      if (open?.menu === menu) setOpen(true);
    },
  };
}
