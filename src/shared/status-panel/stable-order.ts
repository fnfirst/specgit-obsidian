import { useCallback, useEffect, useRef, useState } from "react";

export function stabilizeEntries<T extends { item: { id: string } }>(entries: readonly T[], order: readonly string[] | null): readonly T[] {
  if (!order || order.length === 0) return entries;
  const byId = new Map(entries.map((entry) => [entry.item.id, entry] as const));
  const out: T[] = [];
  for (const id of order) {
    const entry = byId.get(id);
    if (!entry) continue;
    out.push(entry);
    byId.delete(id);
  }
  for (const entry of byId.values()) out.push(entry);
  return out;
}

export function useStableListOrder(scopeKey: string) {
  const [lockedOrder, setLockedOrder] = useState<readonly string[] | null>(null);
  const hoveringRef = useRef(false);
  const pressingRef = useRef(false);
  const lockedRef = useRef<readonly string[] | null>(null);
  const releaseTimer = useRef<number | null>(null);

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
    setLockedOrder(null);
  }, [clearTimer]);

  useEffect(() => {
    hoveringRef.current = false;
    pressingRef.current = false;
    unlock();
  }, [scopeKey, unlock]);

  useEffect(() => {
    const onWindowUp = () => {
      if (!pressingRef.current) return;
      clearTimer();
      releaseTimer.current = window.setTimeout(() => {
        releaseTimer.current = null;
        pressingRef.current = false;
        if (!hoveringRef.current) unlock();
      }, 0);
    };
    window.addEventListener("pointerup", onWindowUp, true);
    window.addEventListener("pointercancel", onWindowUp, true);
    return () => {
      window.removeEventListener("pointerup", onWindowUp, true);
      window.removeEventListener("pointercancel", onWindowUp, true);
      clearTimer();
    };
  }, [clearTimer, unlock]);

  const lockIds = useCallback((ids: readonly string[]) => {
    if (lockedRef.current !== null) return;
    lockedRef.current = ids;
    setLockedOrder(ids);
  }, []);

  const bind = useCallback(
    (visibleIds: readonly string[]) => ({
      onPointerEnter: (event: { pointerType?: string }) => {
        if (event.pointerType === "touch") return;
        hoveringRef.current = true;
        lockIds(visibleIds);
      },
      onPointerLeave: () => {
        hoveringRef.current = false;
        if (!pressingRef.current) unlock();
      },
      onPointerDown: () => {
        clearTimer();
        pressingRef.current = true;
        lockIds(visibleIds);
      },
      onPointerCancel: () => {
        pressingRef.current = false;
        if (!hoveringRef.current) unlock();
      },
      onClick: () => {
        if (!pressingRef.current) return;
        clearTimer();
        pressingRef.current = false;
        if (!hoveringRef.current) unlock();
      },
    }),
    [clearTimer, lockIds, unlock],
  );

  return { lockedOrder, bind };
}
