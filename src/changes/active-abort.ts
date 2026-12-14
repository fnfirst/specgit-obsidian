import type { FlowDeps } from "./flow-deps";

interface ActiveNoteGuard {
  readonly signal: AbortSignal;
  stale(): boolean;
  stop(): void;
}

export function watchActiveNote(deps: Pick<FlowDeps, "activePath" | "onActivePathChange">, expectedPath: string | null): ActiveNoteGuard {
  const controller = new AbortController();
  let changed = false;
  const check = (current: string | null | undefined): boolean => {
    if (expectedPath === null || current === undefined) return false;
    if (current !== expectedPath) {
      changed = true;
      if (!controller.signal.aborted) controller.abort();
      return true;
    }
    return false;
  };
  const unsubscribe =
    expectedPath !== null && deps.onActivePathChange
      ? deps.onActivePathChange((next) => {
          check(next);
        })
      : null;
  check(deps.activePath?.());
  return {
    signal: controller.signal,
    stale: () => changed || controller.signal.aborted || check(deps.activePath?.()),
    stop: () => {
      unsubscribe?.();
    },
  };
}
