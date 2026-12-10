import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Checkable } from "./logic";
import type { PanelAction, StatusChipKey, StatusDoing, StatusPinned } from "./types";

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

export interface SubmitStepState {
  ids: readonly string[];
  documents: number;
  pendingGroup?: true;
  fromPinned?: true;
}

export function useControlledChipAndStep(input: {
  controlledChip: StatusChipKey | undefined;
  checkedRaw: ReadonlySet<string>;
  checkables: ReadonlyMap<string, Checkable>;
  step: SubmitStepState | null;
  pinned: Pick<StatusPinned, "id" | "groupId" | "leftOut"> | null;
  settling: boolean;
  setChecked: (next: Set<string>) => void;
  setStep: (next: SubmitStepState | null) => void;
}): void {
  const { controlledChip, checkedRaw, checkables, step, pinned, settling, setChecked, setStep } = input;
  const prevControlledChipRef = useRef<StatusChipKey | undefined>(controlledChip);
  useEffect(() => {
    if (prevControlledChipRef.current === controlledChip) return;
    prevControlledChipRef.current = controlledChip;
    if (controlledChip === undefined) return;
    const kept = [...checkedRaw].filter((id) => checkables.has(id));
    if (kept.length !== checkedRaw.size) setChecked(new Set(kept));
    else if (!step?.fromPinned) setStep(null);
  }, [controlledChip, checkedRaw, checkables, step, setChecked, setStep]);
  useEffect(() => {
    if (!step || settling) return;
    const allVisible = step.ids.every(
      (id) => checkables.has(id) || (Boolean(step.fromPinned) && pinned !== null && (id === pinned.id || id === pinned.groupId)),
    );
    if (step.pendingGroup) {
      if (allVisible) setStep({ ids: step.ids, documents: step.documents });
      return;
    }
    if (!allVisible) setStep(null);
  }, [step, checkables, pinned, settling, setStep]);
}
