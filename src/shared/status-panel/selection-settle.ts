import type { ActiveOperation } from "../review-flow";
import type { Checkable, Entry, Layout } from "./logic";
import type { CheckKind, StatusChipKey, StatusItem } from "./types";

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

export interface PendingGroupCreation {
  readonly groupedIds: readonly string[];
  readonly existingGroupIds: ReadonlySet<string>;
  appliedGroupId: string | null;
  userTouched: boolean;
}

export function startPendingGroup(
  action: { type: string; ids?: readonly string[]; group?: string | null },
  items: readonly StatusItem[],
): PendingGroupCreation | null {
  if (action.type !== "group-together" && !(action.type === "add-to-group" && action.group === null)) return null;
  return {
    groupedIds: [...(action.ids ?? [])],
    existingGroupIds: new Set(items.filter((item) => item.kind === "group").map((item) => item.id)),
    appliedGroupId: null,
    userTouched: false,
  };
}

export function createdGroupIdOf(items: readonly StatusItem[], pending: PendingGroupCreation | null): string | null {
  if (!pending || pending.userTouched || pending.groupedIds.length === 0) return null;
  if (pending.appliedGroupId && items.some((item) => item.kind === "group" && item.id === pending.appliedGroupId)) return pending.appliedGroupId;
  const wanted = new Set(pending.groupedIds);
  for (const item of items) {
    if (item.kind !== "group" || pending.existingGroupIds.has(item.id)) continue;
    if (item.members.some((member) => wanted.has(member.id))) return item.id;
  }
  return null;
}

export function effectiveLocalOperations(
  localPending: readonly ActiveOperation[],
  hostOps: readonly ActiveOperation[],
  pending: PendingGroupCreation | null,
  arrivedGroupId: string | null,
): readonly ActiveOperation[] {
  if (!arrivedGroupId || !pending || hostOps.some((op) => op.kind === "group-create")) return localPending;
  const grouped = new Set(pending.groupedIds);
  return localPending.filter((op) => !(op.kind === "group-create" && op.entities.some((id) => grouped.has(id))));
}

export function followCreatedGroup(
  action: { type: string; ids?: readonly string[]; group?: string | null },
  result: unknown,
  onGroup: (groupId: string, groupedIds: readonly string[]) => void,
  onDone?: () => void,
): void {
  if (action.type !== "group-together" && !(action.type === "add-to-group" && action.group === null)) return;
  const ids = action.ids ?? [];
  const apply = (answer: unknown): void => {
    const groupId = groupIdOfAnswer(answer);
    if (groupId) onGroup(groupId, ids);
    onDone?.();
  };
  if (result && typeof (result as PromiseLike<unknown>).then === "function") void Promise.resolve(result).then(apply, () => onDone?.());
  else apply(result);
}

function groupIdOfAnswer(answer: unknown): string | null {
  return answer && typeof answer === "object" && typeof (answer as { groupId?: unknown }).groupId === "string"
    ? (answer as { groupId: string }).groupId
    : null;
}

export function deriveUniformKind(
  settling: boolean,
  partialFailure: boolean,
  checkedRaw: ReadonlySet<string>,
  entryById: ReadonlyMap<string, Entry>,
  allCheckables: ReadonlyMap<string, Checkable>,
): CheckKind | null {
  if (settling || partialFailure || checkedRaw.size === 0) return null;
  let found: CheckKind | null = null;
  let presentCount = 0;
  for (const id of checkedRaw) {
    if (!entryById.has(id)) continue;
    presentCount += 1;
    const own = allCheckables.get(id);
    if (!own) return null;
    if (found === null) found = own.kind;
    else if (found !== own.kind) return null;
  }
  return presentCount > 0 ? found : null;
}

export function deriveChecked(
  hideList: boolean,
  uniformKind: CheckKind | null,
  effectiveCheckedRaw: ReadonlySet<string>,
  checkables: ReadonlyMap<string, Checkable>,
  prevKinds: ReadonlyMap<string, CheckKind>,
  noticeIds: readonly string[] | null,
): Set<string> {
  if (hideList) return new Set<string>();
  if (uniformKind !== null) return new Set([...effectiveCheckedRaw].filter((id) => checkables.get(id)?.kind === uniformKind));
  const valid = [...effectiveCheckedRaw].filter((id) => {
    const own = checkables.get(id);
    if (!own) return false;
    const prev = prevKinds.get(id);
    return prev === undefined || prev === own.kind;
  });
  if (valid.length === 0) return new Set<string>();
  let targetKind = checkables.get(valid[0]!)!.kind;
  if (noticeIds) {
    const preferred = valid.find((id) => noticeIds.includes(id));
    if (preferred) targetKind = checkables.get(preferred)!.kind;
  }
  return new Set(valid.filter((id) => checkables.get(id)?.kind === targetKind));
}

export function settleJoinedSelection(
  checkedRaw: ReadonlySet<string>,
  joinedIds: ReadonlySet<string>,
  arrivedGroupId: string | null,
  pendingGroup: PendingGroupCreation | null,
  kinds: Map<string, CheckKind>,
): { next: Set<string>; notify: boolean; adopted: boolean } | null {
  if (arrivedGroupId && pendingGroup && !pendingGroup.userTouched) {
    if (checkedRaw.has(arrivedGroupId) && !pendingGroup.groupedIds.some((id) => checkedRaw.has(id))) return null;
    const first = pendingGroup.appliedGroupId !== arrivedGroupId;
    pendingGroup.appliedGroupId = arrivedGroupId;
    return { next: checkedWithNewGroup(checkedRaw, pendingGroup.groupedIds, arrivedGroupId, kinds), notify: first, adopted: true };
  }
  if (![...checkedRaw].some((id) => joinedIds.has(id))) return null;
  return { next: new Set([...checkedRaw].filter((id) => !joinedIds.has(id))), notify: true, adopted: false };
}

export function checkedWithNewGroup(
  current: ReadonlySet<string>,
  groupedIds: readonly string[],
  groupId: string,
  kinds?: Map<string, CheckKind>,
): Set<string> {
  const grouped = new Set(groupedIds);
  const next = new Set([...current].filter((id) => !grouped.has(id)));
  next.add(groupId);
  if (kinds) {
    for (const id of grouped) kinds.delete(id);
    kinds.set(groupId, "submit");
  }
  return next;
}
