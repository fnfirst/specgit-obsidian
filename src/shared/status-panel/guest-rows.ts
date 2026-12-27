import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Entry, Layout } from "./logic";
import { LANES } from "./logic";
import { isKnownItem, knownIdsOf } from "./stable-order";

const QUIET_MS = 1000;

const isForYou = (entry: Entry): boolean => entry.needs || entry.item.asksYou === true;
const isGuest = (entry: Entry): boolean =>
  !entry.open && !isForYou(entry) && (entry.item.teammate === true || (entry.lane === "none" && entry.live));

interface Seen {
  drawn: ReadonlyMap<string, readonly Entry[]>;
  members: ReadonlyMap<string, ReadonlySet<string>>;
  late: ReadonlySet<string>;
  started: boolean;
  place: string | null;
}

const fresh = (place: string | null): Seen => ({ drawn: new Map(), members: new Map(), late: new Set(), started: false, place });

function settle(
  key: string,
  next: readonly Entry[],
  elsewhere: ReadonlySet<string>,
  seen: Seen,
  late: Set<string>,
  held: boolean,
  holdGroups: boolean,
): { out: readonly Entry[]; members: ReadonlySet<string>; heldBack: boolean } {
  const before = seen.drawn.get(key) ?? [];
  const known = new Set(knownIdsOf(before));
  for (const id of seen.members.get(key) ?? []) known.add(id);
  const now = knownIdsOf(next);
  let heldBack = false;
  const out = next.filter((entry) => {
    if (!held && !isGuest(entry)) late.delete(entry.item.id);
    if (!seen.started || isKnownItem(entry.item, known) || !isGuest(entry)) return true;
    if (entry.item.kind === "group" ? holdGroups : held) {
      heldBack = true;
      return false;
    }
    late.add(entry.item.id);
    return true;
  });
  const sorted = [...out.filter((entry) => !late.has(entry.item.id)), ...out.filter((entry) => late.has(entry.item.id))];
  if (held) {
    before.forEach((entry, at) => {
      const id = entry.item.id;
      if (now.has(id) || entry.item.kind !== "doc" || !isGuest(entry) || (key !== "live" && elsewhere.has(id))) return;
      heldBack = true;
      sorted.splice(Math.min(at, sorted.length), 0, entry);
    });
  }
  const members = held ? new Set(seen.members.get(key)) : new Set<string>();
  for (const entry of sorted) {
    if (entry.item.kind === "group") {
      for (const member of entry.item.members) members.add(member.id);
    } else {
      members.delete(entry.item.id);
    }
  }
  return { out: sorted, members, heldBack };
}

function useListInUse(list: RefObject<HTMLElement | null>, touch: boolean, release: () => void, heldBack: RefObject<boolean>) {
  const busy = useRef(false);
  const pressing = useRef(false);
  useEffect(() => {
    const panel = list.current;
    if (!panel) return;
    const currentWin = (): Window => panel.ownerDocument.defaultView ?? window;
    let timer: number | null = null;
    let pressTimer: number | null = null;
    let pendingRelease = false;
    let windowUp: (() => void) | null = null;
    let upWin: Window | null = null;
    const stop = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const stopPressTimer = () => {
      if (pressTimer !== null) window.clearTimeout(pressTimer);
      pressTimer = null;
    };
    const detachWindowUp = () => {
      if (!windowUp || !upWin) return;
      const listener = windowUp;
      const target = upWin;
      windowUp = null;
      upWin = null;
      target.removeEventListener("pointerup", listener, true);
      target.removeEventListener("pointercancel", listener, true);
      target.removeEventListener("blur", listener);
      target.removeEventListener("pagehide", listener);
    };
    const finishPress = () => {
      pressTimer = null;
      pressing.current = false;
      const shouldRelease = pendingRelease || heldBack.current;
      pendingRelease = false;
      if (shouldRelease && !busy.current) release();
    };
    const scheduleFinishPress = () => {
      stopPressTimer();
      pressTimer = window.setTimeout(finishPress, 0);
    };
    const attachWindowUp = () => {
      const nextWin = currentWin();
      if (windowUp && upWin === nextWin) return;
      detachWindowUp();
      const onUp = () => {
        detachWindowUp();
        if (!pressing.current) return;
        scheduleFinishPress();
      };
      windowUp = onUp;
      upWin = nextWin;
      nextWin.addEventListener("pointerup", onUp, true);
      nextWin.addEventListener("pointercancel", onUp, true);
      nextWin.addEventListener("blur", onUp);
      nextWin.addEventListener("pagehide", onUp);
    };
    const clearBusy = () => {
      stop();
      const was = busy.current;
      busy.current = false;
      if (!was) return;
      if (pressing.current) pendingRelease = true;
      else release();
    };
    if (!touch) {
      const left = () => {
        if (pressing.current) {
          pendingRelease = true;
          return;
        }
        if (!busy.current) {
          stopPressTimer();
          pendingRelease = false;
          release();
        }
      };
      const key = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          clearBusy();
          return;
        }
        if (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return;
        stop();
        busy.current = true;
        timer = window.setTimeout(() => {
          timer = null;
          busy.current = false;
          if (pressing.current) pendingRelease = true;
          else release();
        }, QUIET_MS);
      };
      const down = (event: PointerEvent) => {
        if (typeof event.button === "number" && event.button !== 0) return;
        stopPressTimer();
        pressing.current = true;
        attachWindowUp();
        stop();
        if (busy.current) {
          busy.current = false;
          pendingRelease = true;
        }
      };
      const clicked = () => {
        if (!pressing.current) return;
        detachWindowUp();
        if (pressTimer !== null) return;
        if (pendingRelease || heldBack.current) scheduleFinishPress();
        else pressing.current = false;
      };
      const blurred = (event: FocusEvent) => {
        if (!panel.contains(event.relatedTarget as Node | null)) clearBusy();
      };
      panel.addEventListener("pointerleave", left);
      panel.addEventListener("keydown", key);
      panel.addEventListener("pointerdown", down);
      panel.addEventListener("click", clicked);
      panel.addEventListener("focusout", blurred);
      return () => {
        stop();
        stopPressTimer();
        detachWindowUp();
        busy.current = false;
        pressing.current = false;
        panel.removeEventListener("pointerleave", left);
        panel.removeEventListener("keydown", key);
        panel.removeEventListener("pointerdown", down);
        panel.removeEventListener("click", clicked);
        panel.removeEventListener("focusout", blurred);
      };
    }
    let finger = false;
    const rest = () => {
      stop();
      busy.current = true;
      if (finger) return;
      timer = window.setTimeout(() => {
        timer = null;
        busy.current = false;
        release();
      }, QUIET_MS);
    };
    const down = () => {
      finger = true;
      rest();
    };
    const up = () => {
      finger = false;
      rest();
    };
    panel.addEventListener("touchstart", down, { passive: true });
    panel.addEventListener("touchend", up);
    panel.addEventListener("touchcancel", up);
    panel.addEventListener("scroll", rest, { passive: true });
    return () => {
      stop();
      busy.current = false;
      pressing.current = false;
      panel.removeEventListener("touchstart", down);
      panel.removeEventListener("touchend", up);
      panel.removeEventListener("touchcancel", up);
      panel.removeEventListener("scroll", rest);
    };
  }, [list, touch, release, heldBack]);
  return () => ({
    held: touch ? busy.current : busy.current || pressing.current || list.current?.matches(":hover") === true,
    holdGroups: busy.current || pressing.current,
  });
}

export function useGuestRows(layout: Layout, list: RefObject<HTMLElement | null>, touch: boolean, loading: boolean): Layout {
  const [released, setReleased] = useState(0);
  const release = useRef(() => setReleased((count) => count + 1)).current;
  const heldBack = useRef(false);
  const inUse = useListInUse(list, touch, release, heldBack);
  const seen = useRef<Seen>(fresh(null));
  return useMemo(() => {
    if (loading) {
      heldBack.current = false;
      return layout;
    }
    const place = layout.pinned?.id ?? null;
    const prev = seen.current.place !== place ? fresh(place) : seen.current;
    const { held, holdGroups } = inUse();
    const listed = knownIdsOf([layout.all, ...LANES.map((lane) => layout.byLane[lane])].flat());
    const late = new Set(prev.late);
    const drawn = new Map<string, readonly Entry[]>();
    const members = new Map<string, ReadonlySet<string>>();
    let anyHeldBack = false;
    const take = (key: string, entries: readonly Entry[]) => {
      const settled = settle(key, entries, listed, prev, late, held, holdGroups);
      if (settled.heldBack) anyHeldBack = true;
      drawn.set(key, settled.out);
      members.set(key, settled.members);
      return [...settled.out];
    };
    const byLane = { ...layout.byLane };
    for (const lane of LANES) byLane[lane] = take(lane, layout.byLane[lane]);
    const next = { ...layout, all: take("all", layout.all), live: take("live", layout.live), byLane };
    heldBack.current = anyHeldBack;
    seen.current = { drawn, members, late, started: true, place };
    return next;
  }, [layout, list, touch, loading, released]);
}
