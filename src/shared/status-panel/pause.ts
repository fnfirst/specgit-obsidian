import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { pinnedCheck, type Checkable } from "./logic";
import type { ActionAnswer, PanelAction, StatusChipKey, StatusPanelModel, StatusPinned } from "./types";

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

export function useSubmitHold(running: boolean, close: () => void, stayed: () => void): (answer: unknown) => void {
  const [sent, setSent] = useState(false);
  const portsRef = useRef({ close, stayed });
  portsRef.current = { close, stayed };
  useLayoutEffect(() => {
    if (!sent || running) return;
    setSent(false);
    portsRef.current.close();
  }, [sent, running]);
  return (answer) => {
    const hear = (said: ActionAnswer): void => (said?.stayed ? portsRef.current.stayed() : setSent(true));
    if (typeof (answer as PromiseLike<ActionAnswer> | undefined)?.then === "function") void (answer as PromiseLike<ActionAnswer>).then(hear, () => setSent(true));
    else hear(answer as ActionAnswer);
  };
}

export interface SubmitStepState {
  ids: readonly string[];
  documents: number;
  groupName?: string;
  pendingGroup?: true;
  fromPinned?: true;
  beforeLook?: true;
}

export function pinnedSubmitStep(pinned: StatusPinned | null, button: "submit" | "add"): SubmitStepState {
  const id = pinned?.id ?? "";
  const group = pinned?.group;
  return {
    ids: [id],
    documents: group ? group.files : 1,
    ...(group ? { groupName: group.name } : {}),
    fromPinned: true,
    ...(button === "add" || pinned?.state === "edited" ? { beforeLook: true } : {}),
  };
}

export function initialSubmitStep(
  start: StatusPanelModel["start"],
  checked: readonly string[],
  pinned: StatusPinned | null,
  cardOnly: boolean,
): SubmitStepState | null {
  if (!start?.step) return null;
  if (
    start.step === "submit" &&
    pinned &&
    (cardOnly || (checked.length === 1 && checked[0] === pinned.id))
  ) {
    return pinnedSubmitStep(pinned, "submit");
  }
  return { ids: [...checked], documents: checked.length };
}

export function useControlledChipAndStep(input: {
  controlledChip: StatusChipKey | undefined;
  checkedRaw: ReadonlySet<string>;
  checkables: ReadonlyMap<string, Checkable>;
  step: SubmitStepState | null;
  pinned: StatusPinned | null;
  settling: boolean;
  readOnly?: boolean;
  setChecked: (next: Set<string>) => void;
  setStep: (next: SubmitStepState | null) => void;
}): void {
  const { controlledChip, checkedRaw, checkables, step, pinned, settling, readOnly = false, setChecked, setStep } = input;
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
    if (readOnly) {
      setStep(null);
      return;
    }
    const allVisible = step.ids.every((id) => {
      const item = checkables.get(id);
      if (item) return item.kind === "submit";
      if (pinned === null) return false;
      const matchesPinned = id === pinned.id || (Boolean(step.fromPinned) && id === pinned.groupId);
      if (!matchesPinned) return false;
      if (pinnedCheck(pinned) === "submit") return true;
      return Boolean(step.beforeLook) && (Boolean(pinned.leftOut) || Boolean(pinned.remoteDeleted) || pinned.state === "published");
    });
    if (step.pendingGroup) {
      if (allVisible) setStep({ ids: step.ids, documents: step.documents, ...(step.groupName ? { groupName: step.groupName } : {}) });
      return;
    }
    if (!allVisible) setStep(null);
  }, [step, checkables, pinned, settling, readOnly, setStep]);
}
