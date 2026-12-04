import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PANEL_SETTLE_MS } from "./doing";
import type { PanelAction, StatusDoing } from "./types";

export const OPENING_TIMEOUT_MS = 10_000;
const NAV_ROW_ACTIONS = new Set<string>(["open", "review", "show-changes", "catch-up", "choose"]);

export function useRowOpening(activeId: string | undefined): {
  openingId: string | null;
  run: (action: PanelAction, invoke: () => unknown) => unknown;
} {
  const [openingId, setOpeningId] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const seq = useRef(0);
  const clear = useCallback(() => {
    seq.current += 1;
    window.clearTimeout(timer.current);
    timer.current = undefined;
    setOpeningId(null);
  }, []);
  const run = useCallback(
    (action: PanelAction, invoke: () => unknown): unknown => {
      const track = action.type === "row" && NAV_ROW_ACTIONS.has(action.action) && (activeId === undefined || action.id !== activeId);
      const id = track ? ++seq.current : 0;
      if (track) {
        window.clearTimeout(timer.current);
        setOpeningId(action.id);
        timer.current = window.setTimeout(() => {
          if (seq.current !== id) return;
          timer.current = undefined;
          setOpeningId(null);
        }, OPENING_TIMEOUT_MS);
      }
      const clearMine = () => {
        if (seq.current !== id) return;
        clear();
      };
      let result: unknown;
      try {
        result = invoke();
      } catch (err) {
        if (track) clearMine();
        throw err;
      }
      if (track) {
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(result).then(clearMine, clearMine);
        } else if (result && typeof result === "object" && (result as { stayed?: boolean }).stayed === true) {
          clearMine();
        }
      }
      return result;
    },
    [activeId, clear],
  );
  useEffect(() => {
    clear();
  }, [activeId, clear]);
  useEffect(() => {
    window.addEventListener("pageshow", clear);
    return () => {
      window.removeEventListener("pageshow", clear);
      window.clearTimeout(timer.current);
    };
  }, [clear]);
  return { openingId, run };
}

export function usePause(doing: StatusDoing | undefined, failed: boolean | undefined): { settling: boolean; rootProps: { "data-settling"?: "true"; onClickCapture: (event: { stopPropagation: () => void; preventDefault: () => void }) => void } } {
  const pausing = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const had = useRef(false);
  const [settling, setSettling] = useState(false);
  useLayoutEffect(() => {
    const now = !!doing;
    const ended = had.current && !now && !failed;
    had.current = now;
    if (!ended) return;
    window.clearTimeout(timer.current);
    pausing.current = true;
    setSettling(true);
    timer.current = window.setTimeout(() => {
      pausing.current = false;
      setSettling(false);
    }, PANEL_SETTLE_MS);
  }, [doing, failed]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return {
    settling,
    rootProps: {
      ...(settling ? { "data-settling": "true" as const } : {}),
      onClickCapture: (event) => {
        if (!pausing.current) return;
        event.stopPropagation();
        event.preventDefault();
      },
    },
  };
}

export function useSubmitHold(doing: StatusDoing | undefined, close: () => void): () => void {
  const [held, setHeld] = useState(false);
  const closeRef = useRef(close);
  closeRef.current = close;
  useLayoutEffect(() => {
    if (!held || doing) return;
    setHeld(false);
    closeRef.current();
  }, [held, doing]);
  return () => setHeld(true);
}
