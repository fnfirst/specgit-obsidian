import { statusNewRows } from "../review-flow";
import { useCallback, useEffect, useRef, useState } from "react";
import type { StatusItem } from "./types";

export function knownIdsOf(entries: readonly { item: StatusItem }[]): ReadonlySet<string> {
  const known = new Set<string>();
  for (const { item } of entries) {
    known.add(item.id);
    if (item.kind === "group") for (const member of item.members) known.add(member.id);
  }
  return known;
}

type Listed = { id: string; kind?: string; members?: readonly { id: string }[] };

function isKnown(item: Listed, known: ReadonlySet<string> | null): boolean {
  if (!known) return false;
  if (known.has(item.id)) return true;
  return item.kind === "group" && !!item.members && item.members.length > 0 && item.members.every((member) => known.has(member.id));
}

export function stabilizeEntries<T extends { item: Listed }>(entries: readonly T[], order: readonly string[] | null, known: ReadonlySet<string> | null = null): readonly T[] {
  if (!order || order.length === 0) return entries;
  const byId = new Map(entries.map((entry) => [entry.item.id, entry] as const));
  const out: T[] = [];
  for (const id of order) {
    const entry = byId.get(id);
    if (!entry) continue;
    out.push(entry);
    byId.delete(id);
  }
  if (known && known.size > 0) for (const entry of entries) if (byId.has(entry.item.id) && isKnown(entry.item, known)) out.push(entry);
  return out;
}

function departedMembers(previous: ReadonlyMap<string, readonly string[]>, visible: readonly { item: Listed }[]): { groups: Map<string, readonly string[]>; gone: string[] } {
  const groups = new Map<string, readonly string[]>();
  const shown = new Set<string>();
  for (const { item } of visible) {
    shown.add(item.id);
    if (item.kind === "group" && item.members) {
      groups.set(item.id, item.members.map((member) => member.id));
      for (const member of item.members) shown.add(member.id);
    }
  }
  const gone: string[] = [];
  for (const [id, members] of previous) if (!groups.has(id)) for (const member of members) if (!shown.has(member)) gone.push(member);
  return { groups, gone };
}

export function newSinceLock<T extends { item: Listed }>(entries: readonly T[], order: readonly string[] | null, known: ReadonlySet<string> | null = null): number {
  if (!order || order.length === 0) return 0;
  const locked = new Set(order);
  return entries.reduce((count, entry) => count + (locked.has(entry.item.id) || isKnown(entry.item, known) ? 0 : 1), 0);
}

export function useStableListOrder(scopeKey: string, root?: { current: HTMLElement | null }, holdLocked = false) {
  const [lockedOrder, setLockedOrder] = useState<readonly string[] | null>(null);
  const hoveringRef = useRef(false);
  const pressingRef = useRef(false);
  const holdRef = useRef(holdLocked);
  holdRef.current = holdLocked;
  const lastVisibleRef = useRef<{ ids: readonly string[]; known: ReadonlySet<string> } | null>(null);
  const groupsRef = useRef<ReadonlyMap<string, readonly string[]>>(new Map());
  const departedRef = useRef<Set<string>>(new Set());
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
    if (lockedRef.current === null) return;
    lockedRef.current = null;
    knownRef.current = null;
    setLockedOrder(null);
    setLockedKnown(null);
  }, [clearTimer]);

  const detachWindowRelease = useCallback(() => {
    const listener = windowReleaseRef.current;
    if (!listener) return;
    windowReleaseRef.current = null;
    window.removeEventListener("pointerup", listener, true);
    window.removeEventListener("pointercancel", listener, true);
  }, []);

  const attachWindowRelease = useCallback(() => {
    if (windowReleaseRef.current) return;
    const onWindowUp = () => {
      detachWindowRelease();
      if (!pressingRef.current) return;
      clearTimer();
      releaseTimer.current = window.setTimeout(() => {
        releaseTimer.current = null;
        pressingRef.current = false;
        if (!hoveringRef.current && !holdRef.current) unlock();
      }, 0);
    };
    windowReleaseRef.current = onWindowUp;
    window.addEventListener("pointerup", onWindowUp, true);
    window.addEventListener("pointercancel", onWindowUp, true);
  }, [clearTimer, detachWindowRelease, unlock]);

  useEffect(() => {
    hoveringRef.current = false;
    pressingRef.current = false;
    groupsRef.current = new Map();
    departedRef.current = new Set();
    detachWindowRelease();
    unlock();
  }, [scopeKey, detachWindowRelease, unlock]);

  useEffect(
    () => () => {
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

  const lockIds = useCallback((ids: readonly string[], known: ReadonlySet<string>) => {
    if (lockedRef.current !== null) return;
    lockedRef.current = ids;
    knownRef.current = known;
    setLockedOrder(ids);
    setLockedKnown(known);
  }, []);

  useEffect(() => {
    if (holdLocked) {
      if (lockedRef.current === null && lastVisibleRef.current) {
        lockIds(lastVisibleRef.current.ids, lastVisibleRef.current.known);
      }
      return;
    }
    if (!hoveringRef.current && !pressingRef.current) unlock();
  }, [holdLocked, lockIds, unlock]);

  const bind = useCallback(
    (visible: readonly { item: StatusItem }[]) => {
      const visibleIds = visible.map((entry) => entry.item.id);
      const known = new Set(knownIdsOf(visible));
      const { groups, gone } = departedMembers(groupsRef.current, visible);
      groupsRef.current = groups;
      for (const id of gone) departedRef.current.add(id);
      for (const id of known) departedRef.current.delete(id);
      for (const id of departedRef.current) known.add(id);
      lastVisibleRef.current = { ids: visibleIds, known };
      return {
        onPointerEnter: (event: { pointerType?: string }) => {
          if (event.pointerType === "touch") return;
          hoveringRef.current = true;
          lockIds(visibleIds, known);
        },
        onPointerLeave: () => {
          hoveringRef.current = false;
          if (!pressingRef.current && !holdRef.current) unlock();
        },
        onPointerDown: () => {
          clearTimer();
          pressingRef.current = true;
          attachWindowRelease();
          lockIds(visibleIds, known);
        },
        onPointerCancel: () => {
          detachWindowRelease();
          clearTimer();
          pressingRef.current = false;
          if (!hoveringRef.current && !holdRef.current) unlock();
        },
        onClick: () => {
          detachWindowRelease();
          if (!pressingRef.current) return;
          clearTimer();
          pressingRef.current = false;
          if (!hoveringRef.current && !holdRef.current) unlock();
        },
      };
    },
    [attachWindowRelease, clearTimer, detachWindowRelease, lockIds, unlock],
  );

  const takeIn = useCallback(
    <T extends { item: StatusItem }>(entries: readonly T[]) => {
      const seen = new Set([...(lockedRef.current ?? []), ...(knownRef.current ?? [])]);
      focusId.current = entries.find((entry) => !seen.has(entry.item.id))?.item.id ?? null;
      clearTimer();
      if (!hoveringRef.current) return unlock();
      const ids = entries.map((entry) => entry.item.id);
      const known = new Set([...knownIdsOf(entries), ...departedRef.current]);
      lockedRef.current = ids;
      knownRef.current = known;
      setLockedOrder(ids);
      setLockedKnown(known);
    },
    [clearTimer, unlock],
  );

  return { lockedOrder, lockedKnown, bind, takeIn };
}

export function NewRowsPill<T extends { item: StatusItem }>({ entries, order, known, takeIn }: { entries: readonly T[]; order: readonly string[] | null; known: ReadonlySet<string> | null; takeIn: (entries: readonly T[]) => void }) {
  const waiting = newSinceLock(entries, order, known);
  if (waiting === 0) return null;
  return (
    <li className="sp-more-row sp-new-rows">
      <button type="button" className="sp-new-pill" onClick={() => takeIn(entries)}>
        {statusNewRows(waiting)}
      </button>
    </li>
  );
}
