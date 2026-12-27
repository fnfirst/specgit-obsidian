import {
  BUSY_WORDS,
  CATCH_UP,
  CLOSE_DRAFT,
  controlStateOf,
  GROUP_BUSY_WORDS,
  isSettlementKind,
  STATUS_CARD,
  STATUS_DOING,
  type ActiveOperation,
  type OperationHandle,
  type OperationKind,
  type OperationLedger,
  type OperationScope,
  type OperationSource,
  type OperationSpec,
} from "../shared/review-flow";
import type { Acting, ConfirmQuestion, StatusDoing, StatusItem } from "../shared/status-panel";
import type { NoteChoice } from "../changes/awareness";
import type { ChangesState, Doing } from "../changes/model-types";
import { CATCH_UP_HERE } from "../review/words";

function kindFromDoing(doing: Doing, groupId?: string): OperationKind {
  if (doing.opKind !== undefined) return doing.opKind;
  switch (doing.kind) {
    case "submit":
      return "submit";
    case "approve":
      return "approve";
    case "publish":
      return "publish";
    case "propose":
      return "propose";
    case "save-held":
      return "save";
    case "group":
      return "group-create";
  }
  switch (doing.words) {
    case CATCH_UP.busy:
    case CATCH_UP_HERE.busy:
      return "catch-up";
    case STATUS_DOING.saving:
      return "save";
    case CLOSE_DRAFT.busy:
      return "stop-review";
    case "Deleting…":
    case STATUS_DOING.discarding:
      return "discard";
    case STATUS_DOING.copying:
      return "bring-in";
    case STATUS_DOING.bringingIn:
      return "bring-in-newer";
    case STATUS_CARD.connecting:
      return "connect-live";
    case GROUP_BUSY_WORDS.create:
      return "group-create";
    case GROUP_BUSY_WORDS.add:
      return "group-add";
    case GROUP_BUSY_WORDS.remove:
      return "group-take-out";
    case GROUP_BUSY_WORDS.ungroup:
      return "group-ungroup";
    case GROUP_BUSY_WORDS.stop:
      return "group-stop";
    case GROUP_BUSY_WORDS.rename:
      return groupId !== undefined ? "group-rename" : "publish";
    case GROUP_BUSY_WORDS.resolve:
    case GROUP_BUSY_WORDS.check:
      return "group-settle";
    case BUSY_WORDS["ask-review"]:
      return "add-reviewer";
    case BUSY_WORDS["ask-changes"]:
      return "ask-changes";
    case BUSY_WORDS.unsubmit:
      return "move-back";
    case BUSY_WORDS.submit:
      return "submit";
    case BUSY_WORDS.approve:
      return "approve";
    case BUSY_WORDS.publish:
      return "publish";
    default:
      return "custom";
  }
}

export function specFromDoing(
  doing: Doing | null | undefined,
  opts?: { groupId?: string; source?: OperationSource; target?: string },
): OperationSpec {
  if (!doing) {
    const groupId = opts?.groupId;
    return {
      kind: "custom",
      scope: groupId !== undefined ? "group" : "repo",
      entities: groupId !== undefined ? [groupId] : [],
      ...(opts?.target !== undefined ? { target: opts.target } : {}),
      source: opts?.source ?? "user",
      phase: "executing",
    };
  }
  const groupId = opts?.groupId ?? doing.groupId;
  const raw = groupId !== undefined ? [groupId, ...doing.paths] : [...doing.paths];
  const entities = [...new Set(raw.filter((id) => id !== ""))];
  const scope: OperationScope = groupId !== undefined ? "group" : doing.paths.length > 0 ? "note" : "repo";
  return {
    kind: kindFromDoing(doing, groupId),
    scope,
    entities,
    label: doing.words,
    ...(opts?.target !== undefined ? { target: opts.target } : {}),
    source: opts?.source ?? doing.source ?? "user",
    phase: "executing",
  };
}

function noteIdsOf(ids: readonly string[], items: readonly StatusItem[]): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    const group = id.startsWith("g:") ? items.find((one) => one.kind === "group" && one.id === id) : undefined;
    if (group?.kind === "group") for (const member of group.members) out.add(member.id);
    else out.add(id);
  }
  return out;
}

function ownsFlow(acting: Acting, paths: readonly string[], items: readonly StatusItem[], activePath: string | null): boolean {
  const pinned = acting.target.startsWith("pinned");
  const clicked = noteIdsOf(acting.ids ?? (pinned && activePath !== null ? [activePath] : []), items);
  if (paths.length === 0) return false;
  if (acting.target.startsWith("row:") || pinned) return clicked.size > 0 && paths.length === clicked.size && paths.every((path) => clicked.has(path));
  return paths.every((path) => clicked.has(path));
}

function ownsOperation(acting: Acting, op: ActiveOperation, items: readonly StatusItem[], activePath: string | null): boolean {
  if (op.phase === "confirming" || op.label === undefined || op.scope === "action") return false;
  if (op.target !== undefined && op.target === acting.target) return true;
  if (acting.target.startsWith("group:") && acting.ids !== undefined && op.entities.some((entity) => entity.startsWith("g:") && acting.ids!.includes(entity))) {
    return true;
  }
  const paths = op.entities.filter((entity) => !entity.startsWith("g:"));
  return ownsFlow(acting, paths, items, activePath);
}

export function doingFromLedger(
  state: ChangesState,
  acting: Acting | null | undefined,
  items: readonly StatusItem[],
  activePath: string | null,
): StatusDoing | undefined {
  if (!acting) return undefined;
  const ops = state.operations ?? [];
  for (const op of ops) {
    if (ownsOperation(acting, op, items, activePath)) return { target: acting.target, words: op.label! };
  }
  const flow = state.busy ? state.doing : null;
  if (flow && ownsFlow(acting, flow.paths, items, activePath)) return { target: acting.target, words: flow.words };
  const asking = ops.some((op) => op.kind === "submit" && op.phase === "confirming" && ownsFlow(acting, op.entities.filter((entity) => !entity.startsWith("g:")), items, activePath));
  return acting.words && !asking ? { target: acting.target, words: acting.words } : undefined;
}

export function noteBarOpState(
  operations: readonly ActiveOperation[],
  path: string,
): { choiceDisabled: boolean; choiceLabel?: string; joinDisabled: boolean; joinLabel?: string; addDisabled: boolean; addLabel?: string } {
  const choice = controlStateOf(operations, { kind: "choose", scope: "note", entities: [path] });
  const join = controlStateOf(operations, { kind: "connect-live", scope: "note", entities: [path] });
  const add = controlStateOf(operations, { kind: "bring-in", scope: "note", entities: [path] });
  return {
    choiceDisabled: choice.disabled,
    ...(choice.label !== undefined ? { choiceLabel: choice.label } : {}),
    joinDisabled: join.disabled,
    ...(join.label !== undefined ? { joinLabel: join.label } : {}),
    addDisabled: add.disabled,
    ...(add.label !== undefined ? { addLabel: add.label } : {}),
  };
}

export function staySwitchBlocked(operations: readonly ActiveOperation[]): boolean {
  return controlStateOf(operations, { kind: "stay-toggle", scope: "repo", entities: [] }).disabled;
}

type ModalConfirmSpec = Omit<OperationSpec, "source" | "phase" | "modal">;

export interface AskMeta {
  readonly kind?: OperationKind;
  readonly scope?: OperationScope;
  readonly entities?: readonly string[];
}

export async function withModalConfirm<T>(
  operations: OperationLedger | undefined,
  spec: ModalConfirmSpec,
  run: () => Promise<T>,
  fallback: T,
): Promise<T> {
  if (!operations) return run();
  const handle = operations.tryStart({ ...spec, source: "user", phase: "confirming", modal: true });
  if (handle === null) return fallback;
  try {
    return await run();
  } finally {
    handle.finish();
  }
}

export async function withHandleModalConfirm<T>(
  handle: OperationHandle | undefined,
  operations: OperationLedger | undefined,
  spec: ModalConfirmSpec,
  run: () => Promise<T>,
  fallback: T,
): Promise<T> {
  if (!handle) return withModalConfirm(operations, spec, run, fallback);
  if (operations?.hasAny((op) => op.id !== handle.id && (op.phase === "confirming" || op.modal))) return fallback;
  const prev = handle.op;
  handle.setPhase("confirming", { label: undefined, modal: true });
  try {
    return await run();
  } finally {
    handle.setPhase(prev.phase, { label: prev.label, modal: prev.modal });
  }
}

export async function withNestedModal<T, F = T>(
  operations: OperationLedger | undefined,
  spec: ModalConfirmSpec,
  run: () => Promise<T>,
  fallback: F,
): Promise<T | F> {
  if (!operations) return run();
  if (operations.hasAny((op) => op.phase === "confirming" || op.modal)) return fallback;
  const handle = operations.registerExternal({ ...spec, source: "user", phase: "confirming", modal: true });
  try {
    return await run();
  } finally {
    handle.finish();
  }
}

export async function withRepoModal<T>(operations: OperationLedger, run: () => Promise<T>): Promise<T> {
  const handle = operations.registerExternal({ kind: "custom", scope: "repo", entities: [], source: "user", phase: "confirming", modal: true });
  try {
    return await run();
  } finally {
    handle.finish();
  }
}

export function askWithModal(
  operations: OperationLedger | undefined,
  ask: ((question: ConfirmQuestion, signal?: AbortSignal) => Promise<string>) | undefined,
): (question: ConfirmQuestion, signal?: AbortSignal, meta?: AskMeta) => Promise<string> {
  return (question, signal, meta) => {
    if (!ask) return Promise.resolve("");
    return withModalConfirm(
      operations,
      { kind: meta?.kind ?? "custom", scope: meta?.scope ?? "note", entities: meta?.entities ?? [] },
      () => ask(question, signal),
      "",
    );
  };
}

export function isPathSettling(operations: OperationLedger | undefined, path: string): boolean {
  return operations?.hasAny((op) => isSettlementKind(op.kind) && (op.entities.length === 0 || op.entities.includes(path))) === true;
}

export function isChooseOrModalBusy(operations: OperationLedger | undefined, path: string): boolean {
  return (
    operations?.hasAny(
      (op) => op.phase === "confirming" || op.modal || (isSettlementKind(op.kind) && (op.entities.length === 0 || op.entities.includes(path))),
    ) === true
  );
}

export function wrapChoiceAction(
  operations: OperationLedger | undefined,
  path: string,
  choice: NoteChoice,
  onHandle?: (handle: OperationHandle | null) => void,
): NoteChoice {
  return {
    ...choice,
    run: async () => {
      if (!operations) return void (await choice.run());
      const handle = operations.tryStart({
        kind: "choose",
        scope: "note",
        entities: [path],
        label: CATCH_UP_HERE.busy,
        source: "user",
        phase: "executing",
      });
      if (handle === null) return;
      onHandle?.(handle);
      try {
        await choice.run();
      } finally {
        onHandle?.(null);
        handle.finish();
      }
    },
  };
}
