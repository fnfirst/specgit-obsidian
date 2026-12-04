import type { Checkable, Entry, Layout } from "./logic";
import type { CheckKind, StatusChipKey } from "./types";

export const isProvisionalPublish = (entry: Entry | undefined): boolean =>
  entry !== undefined && entry.item.state === "in-review" && entry.lane === "publish" && entry.check === undefined;

export function hasProvisionalInStep(layout: Layout, chip: StatusChipKey, activeStepKind: CheckKind | null): boolean {
  if (activeStepKind !== "publish") return false;
  const entries = chip === "all" ? layout.all : chip === "live" ? layout.live : layout.byLane[chip];
  return entries.some(isProvisionalPublish);
}

export interface ReconcileInput {
  checkedRaw: ReadonlySet<string>;
  checked: ReadonlySet<string>;
  checkables: ReadonlyMap<string, Checkable>;
  allCheckables: ReadonlyMap<string, Checkable>;
  entryById: ReadonlyMap<string, Entry>;
  prevKinds: ReadonlyMap<string, CheckKind>;
  uniformKind: CheckKind | null;
  settling: boolean;
  partialFailure: boolean;
  pendingSubmit: boolean;
}

export interface ReconcileResult {
  kept: string[];
  pruned: boolean;
  nextKinds: Map<string, CheckKind>;
  clearPendingSubmit: boolean;
}

export function reconcileChecked(input: ReconcileInput): ReconcileResult {
  const { checkedRaw, checked, checkables, allCheckables, entryById, prevKinds, uniformKind, settling, partialFailure, pendingSubmit } = input;
  let hasProvisional = false;
  let hasSubmitPrev = false;
  let hasPublishNext = false;
  let hasLostCheckability = false;
  for (const id of checkedRaw) {
    const entry = entryById.get(id);
    if (!entry) continue;
    if (isProvisionalPublish(entry)) {
      hasProvisional = true;
      hasPublishNext = true;
      continue;
    }
    const whole = allCheckables.get(id);
    const prev = prevKinds.get(id);
    if (!whole) {
      if (prev !== undefined) hasLostCheckability = true;
      continue;
    }
    if (prev === "submit" && whole.kind === "submit") hasSubmitPrev = true;
    else if (prev === "submit" && whole.kind === "publish") hasPublishNext = true;
  }
  const splitHold = !partialFailure && pendingSubmit && uniformKind === null && hasPublishNext && (hasSubmitPrev || hasProvisional || hasLostCheckability);
  const hold = settling || hasProvisional || splitHold;
  const kept: string[] = [];
  let pruned = false;

  if (!settling && checkedRaw.size > 0) {
    for (const id of checkedRaw) {
      const entry = entryById.get(id);
      const present = entry !== undefined;
      const whole = allCheckables.get(id);
      const own = checkables.get(id);
      const prev = prevKinds.get(id);
      const provisional = isProvisionalPublish(entry);
      if (present && !whole && !provisional && prev !== undefined) {
        pruned = true;
        continue;
      }
      if (!hold) {
        const transitioned = uniformKind === null && present && prev !== undefined && whole?.kind !== prev;
        if (transitioned || (own !== undefined && !checked.has(id))) {
          pruned = true;
          continue;
        }
      }
      kept.push(id);
    }
  } else {
    kept.push(...checkedRaw);
  }

  const nextKinds = new Map<string, CheckKind>();
  for (const id of kept) {
    const prev = prevKinds.get(id);
    const own = allCheckables.get(id);
    if (hold && prev !== undefined) nextKinds.set(id, prev);
    else if (own) nextKinds.set(id, own.kind);
    else if (prev !== undefined) nextKinds.set(id, prev);
  }

  const clearPendingSubmit = partialFailure || kept.length === 0 || (uniformKind !== null && uniformKind !== "submit");
  return { kept, pruned, nextKinds, clearPendingSubmit };
}
