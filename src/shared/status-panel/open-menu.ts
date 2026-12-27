import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { GROUP_CARD, STATUS_BAR, STATUS_ROW_MENU, type ActiveOperation } from "../review-flow";
import { entityBlocked } from "./command-state";
import type { Entry } from "./logic";
import { placeMenu, type OpenMenu } from "./overlays";
import type { PanelAction, PanelHost, PanelMenuHandle, PanelMenuItem } from "./types";

type MenuSource =
  | { kind: "row"; id: string }
  | { kind: "member"; group: string; member: string }
  | { kind: "pinned"; id: string }
  | { kind: "bar" }
  | { kind: "items" };

interface OpenMenuSources {
  itemsFor: (id: string) => readonly PanelMenuItem[];
  memberItemsFor: (group: string, member: string) => readonly PanelMenuItem[];
  pinnedId: string | undefined;
  cardMenu: readonly PanelMenuItem[];
  barMenuItems: readonly PanelMenuItem[];
}

type ActiveWebMenu = OpenMenu & { id: string; source: MenuSource };

interface ActiveHostMenu {
  id: string;
  anchor: HTMLElement;
  source: MenuSource;
  handle: PanelMenuHandle;
}

interface OpenMenuState {
  menu: ActiveWebMenu | null;
  openMenu: (items: readonly PanelMenuItem[], anchor: HTMLElement, id?: string, source?: MenuSource) => void;
  closeMenu: () => void;
  syncMenu: (id: string, items: readonly PanelMenuItem[]) => void;
  closeMenuIf: (id: string) => void;
  hostMenuRef: MutableRefObject<ActiveHostMenu | null>;
  webItemsRef: MutableRefObject<{ id: string; items: readonly PanelMenuItem[] } | null>;
}

function sameMenuItems(a: readonly PanelMenuItem[], b: readonly PanelMenuItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.key !== right.key ||
      left.label !== right.label ||
      left.verbatim !== right.verbatim ||
      (left.reason === true) !== (right.reason === true) ||
      (left.danger === true) !== (right.danger === true) ||
      (left.caution === true) !== (right.caution === true) ||
      (left.disabled === true) !== (right.disabled === true)
    ) {
      return false;
    }
  }
  return true;
}

export function useOpenMenu(options: {
  hostOpenMenu: PanelHost["openMenu"];
  rootRef: RefObject<HTMLElement | null>;
  hideTips: () => void;
}): OpenMenuState {
  const { hostOpenMenu, rootRef, hideTips } = options;
  const [menu, setMenu] = useState<ActiveWebMenu | null>(null);
  const menuRef = useRef<ActiveWebMenu | null>(null);
  menuRef.current = menu;
  const webItemsRef = useRef<{ id: string; items: readonly PanelMenuItem[] } | null>(null);
  const hostMenuRef = useRef<ActiveHostMenu | null>(null);

  const closeMenu = useCallback(() => setMenu(null), []);

  useEffect(
    () => () => {
      const current = hostMenuRef.current;
      hostMenuRef.current = null;
      current?.handle.close();
    },
    [],
  );

  const wrapWebItems = useCallback(
    (id: string, items: readonly PanelMenuItem[]): PanelMenuItem[] =>
      items.map((item, index) => ({
        ...item,
        run: () => {
          const latest = webItemsRef.current;
          (latest?.id === id ? (latest.items[index]?.run ?? item.run) : item.run)();
        },
      })),
    [],
  );

  const openMenu = useCallback(
    (items: readonly PanelMenuItem[], anchor: HTMLElement, id = "", source: MenuSource = { kind: "items" }) => {
      if (items.length === 0) return;
      hideTips();
      const flush = items.some((item) => item.reason);
      if (hostOpenMenu) {
        const prev = hostMenuRef.current;
        hostMenuRef.current = null;
        prev?.handle.close();
        let closedSync = false;
        let active: ActiveHostMenu | null = null;
        const handle = hostOpenMenu(items, anchor, () => {
          closedSync = true;
          if (active !== null && hostMenuRef.current === active) hostMenuRef.current = null;
        });
        if (handle && !closedSync) {
          active = { id, anchor, source, handle };
          hostMenuRef.current = active;
        }
        return;
      }
      const nextItems = source.kind === "items" ? ((webItemsRef.current = { id, items }), wrapWebItems(id, items)) : ((webItemsRef.current = null), items);
      setMenu({ items: nextItems, anchor, id, source, flush, ...placeMenu(rootRef.current, anchor, items.length, flush) });
    },
    [hideTips, hostOpenMenu, rootRef, wrapWebItems],
  );

  const syncMenu = useCallback(
    (id: string, items: readonly PanelMenuItem[]) => {
      const hostMenu = hostMenuRef.current;
      if (hostMenu && hostMenu.id === id) {
        if (items.length === 0 || !hostMenu.anchor.isConnected) hostMenu.handle.close();
        else hostMenu.handle.update(items);
      }
      const webMenu = menuRef.current;
      if (webMenu && webMenu.id === id && webMenu.source.kind === "items") {
        if (items.length === 0 || !webMenu.anchor.isConnected) {
          setMenu((prev) => (prev && prev.id === id ? null : prev));
        } else {
          webItemsRef.current = { id, items };
          if (!sameMenuItems(webMenu.items, items)) {
            const wrapped = wrapWebItems(id, items);
            const flush = items.some((item) => item.reason);
            setMenu((prev) => (prev && prev.id === id ? { ...prev, items: wrapped, flush } : prev));
          }
        }
      }
    },
    [wrapWebItems],
  );

  const closeMenuIf = useCallback((id: string) => {
    const hostMenu = hostMenuRef.current;
    if (hostMenu && hostMenu.id === id) hostMenu.handle.close();
    if (menuRef.current?.id === id) setMenu((prev) => (prev && prev.id === id ? null : prev));
  }, []);

  return { menu, openMenu, closeMenu, syncMenu, closeMenuIf, hostMenuRef, webItemsRef };
}

export function memberMenuItemsFor(options: {
  entries: readonly Entry[];
  group: string;
  member: string;
  readOnly: boolean;
  offline: boolean;
  operations: readonly ActiveOperation[];
  isBlocked: () => boolean;
  act: (action: PanelAction) => void;
}): PanelMenuItem[] {
  if (options.readOnly) return [];
  const foundGroup = options.entries.find((entry) => entry.item.kind === "group" && entry.item.id === options.group)?.item;
  const foundMember = foundGroup?.kind === "group" ? foundGroup.members.find((one) => one.id === options.member) : undefined;
  if (!foundMember) return [];
  const memberOff = entityBlocked(options.operations, [options.group, options.member], options.offline, false);
  return [
    ...(foundMember.bringIn === true
      ? [
          {
            key: "bring-in",
            label: STATUS_ROW_MENU["bring-in"],
            ...(memberOff ? { disabled: true } : {}),
            run: () => {
              if (options.isBlocked()) return;
              options.act({ type: "row", id: options.member, action: "bring-in" });
            },
          },
        ]
      : []),
    ...(foundMember.noTakeOut === true
      ? []
      : [
          {
            key: "take-out",
            label: GROUP_CARD.takeOut,
            caution: true,
            ...(memberOff ? { disabled: true } : {}),
            run: () => {
              if (options.isBlocked()) return;
              options.act({ type: "take-out", group: options.group, id: options.member });
            },
          },
        ]),
  ];
}

export function barMenuItemsFor(options: {
  enabled: boolean;
  draftIds: readonly string[];
  groups: ReadonlyArray<{ id: string; name: string }>;
  off: boolean;
  isOff: () => boolean;
  act: (action: PanelAction) => void;
}): PanelMenuItem[] {
  if (!options.enabled) return [];
  const { draftIds, groups, off, isOff, act } = options;
  return [
    ...groups.map((one) => ({
      key: `group:${one.id}`,
      label: one.name,
      verbatim: one.name,
      ...(off ? { disabled: true } : {}),
      run: () => {
        if (isOff()) return;
        act({ type: "add-to-group", ids: draftIds, group: one.id });
      },
    })),
    {
      key: "new-group",
      label: STATUS_BAR.newGroup,
      ...(off ? { disabled: true } : {}),
      run: () => {
        if (isOff()) return;
        act({ type: "add-to-group", ids: draftIds, group: null });
      },
    },
  ];
}

export function useSyncOpenMenu(
  state: OpenMenuState,
  sources: OpenMenuSources,
  refreshKey: unknown,
): (OpenMenu & { id: string }) | null {
  const { menu, closeMenu, hostMenuRef, webItemsRef } = state;
  const { itemsFor, memberItemsFor, pinnedId, cardMenu, barMenuItems } = sources;
  const resolveSource = useCallback(
    (source: MenuSource): readonly PanelMenuItem[] | null => {
      switch (source.kind) {
        case "row":
          return itemsFor(source.id);
        case "member":
          return memberItemsFor(source.group, source.member);
        case "pinned":
          return pinnedId === source.id ? cardMenu : [];
        case "bar":
          return barMenuItems;
        case "items":
          return null;
      }
    },
    [barMenuItems, cardMenu, itemsFor, memberItemsFor, pinnedId],
  );
  const liveMenu = useMemo((): (OpenMenu & { id: string }) | null => {
    if (!menu) return null;
    const resolved = resolveSource(menu.source);
    if (resolved === null) return menu;
    if (resolved.length === 0) return null;
    return { ...menu, items: resolved, flush: resolved.some((item) => item.reason) };
  }, [menu, resolveSource]);

  useLayoutEffect(() => {
    const hostMenu = hostMenuRef.current;
    if (hostMenu) {
      if (!hostMenu.anchor.isConnected) {
        hostMenu.handle.close();
      } else {
        const resolved = resolveSource(hostMenu.source);
        if (resolved !== null) {
          if (resolved.length === 0) hostMenu.handle.close();
          else hostMenu.handle.update(resolved);
        }
      }
    }
    if (menu && (!menu.anchor.isConnected || liveMenu === null)) {
      closeMenu();
    } else if (!menu) {
      webItemsRef.current = null;
    }
  }, [closeMenu, hostMenuRef, liveMenu, menu, refreshKey, resolveSource, webItemsRef]);

  return liveMenu;
}
