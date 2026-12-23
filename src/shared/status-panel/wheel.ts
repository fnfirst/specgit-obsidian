import { useCallback, useRef } from "react";

export function useSidewaysWheel() {
  const off = useRef<(() => void) | null>(null);
  return useCallback((row: HTMLElement | null) => {
    off.current?.();
    off.current = null;
    if (!row) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaX !== 0 || row.scrollWidth <= row.clientWidth) return;
      const step = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      row.scrollLeft += getComputedStyle(row).direction === "rtl" ? -step : step;
      event.preventDefault();
    };
    row.addEventListener("wheel", wheel, { passive: false });
    off.current = () => row.removeEventListener("wheel", wheel);
  }, []);
}
