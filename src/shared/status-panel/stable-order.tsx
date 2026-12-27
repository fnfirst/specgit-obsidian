import { statusNewRows } from "../review-flow";
import { useCallback, useEffect, useRef, useState } from "react";
import type { StatusItem } from "./types";
import { useSay } from "./say";

export function knownIdsOf(entries: readonly { item: StatusItem }[]): ReadonlySet<string> {
  const known = new Set<string>();
  for (const { item } of entries) {
    known.add(item.id);
    if (item.kind === "group") for (const member of item.members) known.add(member.id);
  }
  return known;
}

type Listed = { id: string; kind?: string; members?: readonly { id: string }[] };

export function isKnownItem(item: Listed, known: ReadonlySet<string> | null): boolean {
  if (!known) return false;
  if (known.has(item.id)) return true;
  return item.kind === "group" && !!item.members && item.members.length > 0 && item.members.every((member) => known.has(member.id));
}

export function stabilizeEntries<T extends { item: Listed }>(
  entries: readonly T[],
  order: readonly string[] | null,
  known: ReadonlySet<string> | null = null,
  heldEntries: ReadonlyMap<string, T> | null = null,
): readonly T[] {
  if (!order || order.length === 0) return entries;
  const byId = new Map(entries.map((entry) => [entry.item.id, entry] as const));
  const out: T[] = [];
  for (const id of order) {
    const entry = byId.get(id) ?? heldEntries?.get(id);
    if (!entry) continue;
    out.push(entry);
    byId.delete(id);
  }
  if (known && known.size > 0) for (const entry of entries) if (byId.has(entry.item.id) && isKnownItem(entry.item, known)) out.push(entry);
  return out;
}

export function newSinceLock<T extends { item: Listed }>(entries: readonly T[], order: readonly string[] | null, known: ReadonlySet<string> | null = null): number {
  if (!order || order.length === 0) return 0;
  const locked = new Set(order);
  return entries.reduce((count, entry) => count + (locked.has(entry.item.id) || isKnownItem(entry.item, known) ? 0 : 1), 0);
}

export function useStableListOrder(scopeKey: string, root?: { current: HTMLElement | null }, holdLocked = false, incomplete = false) {
  const [lockedOrder, setLockedOrder] = useState<readonly string[] | null>(null);
  const [, bump] = useState(0);
  const hoveringRef = useRef(false);
  const pressingRef = useRef(false);
  const pressedEntriesRef = useRef<ReadonlyMap<string, { item: StatusItem }> | null>(null);
  const heldRemovedRef = useRef(false);
  const holdRef = useRef(holdLocked);
  holdRef.current = holdLocked;
  const incompleteRef = useRef(incomplete);
  incompleteRef.current = incomplete;
  const lastVisibleRef = useRef<readonly string[] | null>(null);
  const shownRef = useRef<{ scope: string; ids: Set<string> }>({ scope: scopeKey, ids: new Set() });
  const [lockedKnown, setLockedKnown] = useState<ReadonlySet<string> | null>(null);
  const lockedRef = useRef<readonly string[] | null>(null);
  const knownRef = useRef<ReadonlySet<string> | null>(null);
  const releaseTimer = useRef<number | null>(null);
  const focusId = useRef<string | null>(null);
  const windowReleaseRef = useRef<(() => void) | null>(null);

  const clearTimer = useCallback(() => {
    if (releaseTimer.current !== null) {
      window.clearTimeout(releaseTimer.current);
      releaseTimer.current = null;
    }
  }, []);

  const unlock = useCallback(() => {
    clearTimer();
    heldRemovedRef.current = false;
    if (lockedRef.current === null) return;
    lockedRef.current = null;
    knownRef.current = null;
    setLockedOrder(null);
    setLockedKnown(null);
  }, [clearTimer]);

  const unlockIfFree = useCallback(() => {
    if (!pressingRef.current && !holdRef.current && (incompleteRef.current || !hoveringRef.current)) unlock();
  }, [unlock]);

  const releasePress = useCallback(() => {
    const dropped = heldRemovedRef.current;
    heldRemovedRef.current = false;
    pressedEntriesRef.current = null;
    pressingRef.current = false;
    if (dropped) bump((n) => n + 1);
    unlockIfFree();
  }, [unlockIfFree]);

  const detachWindowRelease = useCallback(() => {
    const cleanup = windowReleaseRef.current;
    if (!cleanup) return;
    windowReleaseRef.current = null;
    cleanup();
  }, []);

  const attachWindowRelease = useCallback(() => {
    if (windowReleaseRef.current) return;
    const onWindowUp = () => {
      detachWindowRelease();
      if (!pressingRef.current) return;
      clearTimer();
      releaseTimer.current = window.setTimeout(() => {
        releaseTimer.current = null;
        releasePress();
      }, 0);
    };
    const onWindowCancel = () => {
      detachWindowRelease();
      if (!pressingRef.current) return;
      clearTimer();
      releasePress();
    };
    window.addEventListener("pointerup", onWindowUp, true);
    window.addEventListener("pointercancel", onWindowUp, true);
    window.addEventListener("blur", onWindowCancel);
    window.addEventListener("contextmenu", onWindowCancel, true);
    windowReleaseRef.current = () => {
      window.removeEventListener("pointerup", onWindowUp, true);
      window.removeEventListener("pointercancel", onWindowUp, true);
      window.removeEventListener("blur", onWindowCancel);
      window.removeEventListener("contextmenu", onWindowCancel, true);
    };
  }, [clearTimer, detachWindowRelease, releasePress]);

  useEffect(() => {
    hoveringRef.current = false;
    pressingRef.current = false;
    pressedEntriesRef.current = null;
    heldRemovedRef.current = false;
    detachWindowRelease();
    unlock();
  }, [scopeKey, detachWindowRelease, unlock]);

  useEffect(
    () => () => {
      pressedEntriesRef.current = null;
      heldRemovedRef.current = false;
      detachWindowRelease();
      clearTimer();
    },
    [clearTimer, detachWindowRelease],
  );

  useEffect(() => {
    const id = focusId.current;
    if (id === null) return;
    focusId.current = null;
    const row = [...(root?.current?.querySelectorAll<HTMLElement>("li[data-row-id]") ?? [])].find((one) => one.dataset.rowId === id);
    (row?.querySelector<HTMLElement>(".sp-name-link") ?? row?.querySelector<HTMLElement>("button, input"))?.focus();
  });

  const lockIds = useCallback((ids: readonly string[]) => {
    if (lockedRef.current !== null) return;
    const known = new Set(shownRef.current.ids);
    lockedRef.current = ids;
    knownRef.current = known;
    setLockedOrder(ids);
    setLockedKnown(known);
  }, []);

  useEffect(() => {
    if (holdLocked || (!incomplete && hoveringRef.current)) {
      if (lockedRef.current === null && lastVisibleRef.current) lockIds(lastVisibleRef.current);
      return;
    }
    unlockIfFree();
  }, [holdLocked, incomplete, lockIds, unlockIfFree]);

  const bind = useCallback(
    (visible: readonly { item: StatusItem }[]) => {
      const visibleIds = visible.map((entry) => entry.item.id);
      if (shownRef.current.scope !== scopeKey) shownRef.current = { scope: scopeKey, ids: new Set() };
      for (const id of knownIdsOf(visible)) shownRef.current.ids.add(id);
      lastVisibleRef.current = visibleIds;
      return {
        onPointerEnter: (event: { pointerType?: string }) => {
          if (event.pointerType === "touch") return;
          hoveringRef.current = true;
          if (!incompleteRef.current) lockIds(visibleIds);
        },
        onPointerLeave: () => {
          hoveringRef.current = false;
          unlockIfFree();
        },
        onPointerDown: (event: { button?: number }) => {
          if (event.button !== undefined && event.button !== 0) return;
          clearTimer();
          if (!pressingRef.current) {
            pressingRef.current = true;
            heldRemovedRef.current = false;
            pressedEntriesRef.current = new Map(visible.map((entry) => [entry.item.id, entry] as const));
          }
          attachWindowRelease();
          lockIds(visibleIds);
        },
        onPointerCancel: () => {
          detachWindowRelease();
          clearTimer();
          releasePress();
        },
        onClick: () => {
          detachWindowRelease();
          if (!pressingRef.current) return;
          clearTimer();
          releasePress();
        },
      };
    },
    [attachWindowRelease, clearTimer, detachWindowRelease, lockIds, releasePress, scopeKey, unlockIfFree],
  );

  const heldEntries = useCallback(
    <T extends { item: StatusItem }>(entries: readonly T[]): ReadonlyMap<string, T> | null => {
      const held = pressedEntriesRef.current as ReadonlyMap<string, T> | null;
      if (!held) return null;
      const present = new Set(entries.map((entry) => entry.item.id));
      for (const id of held.keys()) {
        if (!present.has(id)) {
          heldRemovedRef.current = true;
          break;
        }
      }
      return held;
    },
    [],
  );

  const takeIn = useCallback(
    <T extends { item: StatusItem }>(entries: readonly T[]) => {
      const seen = new Set([...(lockedRef.current ?? []), ...(knownRef.current ?? [])]);
      focusId.current = entries.find((entry) => !seen.has(entry.item.id))?.item.id ?? null;
      clearTimer();
      if (!hoveringRef.current) return unlock();
      const ids = entries.map((entry) => entry.item.id);
      for (const id of knownIdsOf(entries)) shownRef.current.ids.add(id);
      const known = new Set(shownRef.current.ids);
      lockedRef.current = ids;
      knownRef.current = known;
      setLockedOrder(ids);
      setLockedKnown(known);
    },
    [clearTimer, unlock],
  );

  return { lockedOrder, lockedKnown, bind, heldEntries, takeIn };
}

export function NewRowsPill<T extends { item: StatusItem }>({ entries, order, known, takeIn }: { entries: readonly T[]; order: readonly string[] | null; known: ReadonlySet<string> | null; takeIn: (entries: readonly T[]) => void }) {
  const say = useSay();
  const waiting = newSinceLock(entries, order, known);
  if (waiting === 0) return null;
  return (
    <li className="sp-more-row sp-new-rows">
      <button type="button" className="sp-new-pill" onClick={() => takeIn(entries)}>
        {say(statusNewRows(waiting))}
      </button>
    </li>
  );
}
