import { useEffect, useMemo, useRef, useState } from "react";
import type { layoutOf } from "./logic";
import type { Lane } from "./types";

const FLASH_MS = 1000;

export function useLaneFlash(layout: Pick<ReturnType<typeof layoutOf>, "entries">, start: readonly string[] | undefined): ReadonlySet<string> {
  const [flash, setFlash] = useState<ReadonlySet<string>>(() => new Set(start ?? []));
  const previousLanes = useRef<ReadonlyMap<string, Lane> | null>(null);
  const laneMap = useMemo(() => new Map(layout.entries.map((entry) => [entry.item.id, entry.lane] as const)), [layout]);
  useEffect(() => {
    const before = previousLanes.current;
    previousLanes.current = laneMap;
    if (!before) return;
    const moved = [...laneMap].filter(([id, lane]) => before.has(id) && before.get(id) !== lane).map(([id]) => id);
    if (moved.length === 0) return;
    setFlash(new Set(moved));
    const timer = window.setTimeout(() => setFlash(new Set()), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [laneMap]);
  return flash;
}
