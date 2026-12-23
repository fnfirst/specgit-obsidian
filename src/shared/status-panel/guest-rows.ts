import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Entry, Layout } from "./logic";
import { LANES } from "./logic";

const TOUCH_QUIET_MS = 1000;

const isForYou = (entry: Entry): boolean => entry.needs || (entry.item.kind === "doc" && entry.item.asksYou === true);
const isGuest = (entry: Entry): boolean => !entry.open && !isForYou(entry) && (entry.item.teammate === true || (entry.lane === "none" && entry.live));

interface Seen {
  drawn: ReadonlyMap<string, readonly Entry[]>;
  late: Set<string>;
  started: boolean;
  place: string | null;
}

const fresh = (place: string | null): Seen => ({ drawn: new Map(), late: new Set(), started: false, place });

function settle(key: string, next: readonly Entry[], elsewhere: ReadonlySet<string>, seen: Seen, held: boolean): readonly Entry[] {
  const before = seen.drawn.get(key) ?? [];
  const known = new Set(before.map((entry) => entry.item.id));
  const now = new Set(next.map((entry) => entry.item.id));
  const out = next.filter((entry) => {
    if (!held && !isGuest(entry)) seen.late.delete(entry.item.id);
    if (!seen.started || known.has(entry.item.id) || !isGuest(entry)) return true;
    if (held) return false;
    seen.late.add(entry.item.id);
    return true;
  });
  const sorted = [...out.filter((entry) => !seen.late.has(entry.item.id)), ...out.filter((entry) => seen.late.has(entry.item.id))];
  if (held) {
    before.forEach((entry, at) => {
      const id = entry.item.id;
      if (now.has(id) || !isGuest(entry) || (key !== "live" && elsewhere.has(id))) return;
      sorted.splice(Math.min(at, sorted.length), 0, entry);
    });
  }
  return sorted;
}

function useListInUse(list: RefObject<HTMLElement | null>, touch: boolean, release: () => void) {
  const busy = useRef(false);
  useEffect(() => {
    const panel = list.current;
    if (!panel) return;
    if (!touch) {
      const left = () => {
        if (!panel.matches(":focus-within")) release();
      };
      const blurred = (event: FocusEvent) => {
        if (!panel.contains(event.relatedTarget as Node | null) && !panel.matches(":hover")) release();
      };
      panel.addEventListener("pointerleave", left);
      panel.addEventListener("focusout", blurred);
      return () => {
        panel.removeEventListener("pointerleave", left);
        panel.removeEventListener("focusout", blurred);
      };
    }
    let finger = false;
    let timer: number | null = null;
    const stop = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const rest = () => {
      stop();
      busy.current = true;
      if (finger) return;
      timer = window.setTimeout(() => {
        timer = null;
        busy.current = false;
        release();
      }, TOUCH_QUIET_MS);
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
      panel.removeEventListener("touchstart", down);
      panel.removeEventListener("touchend", up);
      panel.removeEventListener("touchcancel", up);
      panel.removeEventListener("scroll", rest);
    };
  }, [list, touch, release]);
  return () => (touch ? busy.current : list.current?.matches(":hover, :focus-within") === true);
}

export function useGuestRows(layout: Layout, list: RefObject<HTMLElement | null>, touch: boolean, loading: boolean): Layout {
  const [released, setReleased] = useState(0);
  const release = useRef(() => setReleased((count) => count + 1)).current;
  const inUse = useListInUse(list, touch, release);
  const seen = useRef<Seen>(fresh(null));
  return useMemo(() => {
    if (loading) return layout;
    const place = layout.pinned?.id ?? null;
    if (seen.current.place !== place) seen.current = fresh(place);
    const held = inUse();
    const listed = new Set([layout.all, ...LANES.map((lane) => layout.byLane[lane])].flatMap((entries) => entries.map((entry) => entry.item.id)));
    const drawn = new Map<string, readonly Entry[]>();
    const take = (key: string, entries: readonly Entry[]) => {
      const out = settle(key, entries, listed, seen.current, held);
      drawn.set(key, out);
      return [...out];
    };
    const byLane = { ...layout.byLane };
    for (const lane of LANES) byLane[lane] = take(lane, layout.byLane[lane]);
    const next = { ...layout, all: take("all", layout.all), live: take("live", layout.live), byLane };
    seen.current = { drawn, late: seen.current.late, started: true, place };
    return next;
  }, [layout, list, touch, loading, released]);
}
