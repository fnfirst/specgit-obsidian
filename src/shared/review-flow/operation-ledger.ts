export type OperationScope = "note" | "group" | "repo" | "action";

type OperationPhase = "preflight" | "confirming" | "executing" | "settling";

export type OperationSource = "user" | "stay" | "system";

export type OperationKind =
  | "catch-up"
  | "choose"
  | "resolve"
  | "save"
  | "submit"
  | "approve"
  | "ask-changes"
  | "publish"
  | "propose"
  | "move-back"
  | "stop-review"
  | "discard"
  | "delete"
  | "direct"
  | "add-reviewer"
  | "connect-live"
  | "disconnect"
  | "show-changes"
  | "bring-in"
  | "copy-in"
  | "bring-in-newer"
  | "move-held-deletes"
  | "add-offered"
  | "group-create"
  | "group-add"
  | "group-take-out"
  | "group-ungroup"
  | "group-stop"
  | "group-rename"
  | "group-resolve"
  | "group-settle"
  | "stay-toggle"
  | "sign-in"
  | "retry"
  | "custom";

export interface OperationSpec {
  readonly kind: OperationKind;
  readonly scope: OperationScope;
  readonly entities: readonly string[];
  readonly label?: string;
  readonly target?: string;
  readonly source: OperationSource;
  readonly phase?: OperationPhase;
  readonly modal?: boolean;
}

export interface ActiveOperation {
  readonly id: number;
  readonly kind: OperationKind;
  readonly scope: OperationScope;
  readonly entities: readonly string[];
  readonly label: string | undefined;
  readonly target: string | undefined;
  readonly source: OperationSource;
  readonly phase: OperationPhase;
  readonly modal: boolean;
  readonly startedAt: number;
}

interface OperationPatch {
  readonly label?: string | undefined;
  readonly target?: string | undefined;
  readonly modal?: boolean;
  readonly entities?: readonly string[];
}

export interface OperationHandle {
  readonly id: number;
  readonly op: ActiveOperation;
  setPhase(phase: OperationPhase, patch?: OperationPatch): void;
  setLabel(label: string | undefined): void;
  finish(): void;
}

interface ConflictQuery {
  readonly kind: OperationKind;
  readonly scope: OperationScope;
  readonly entities: readonly string[];
  readonly modal?: boolean;
}

interface ControlQuery extends ConflictQuery {
  readonly targets?: readonly string[];
  readonly offline?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyAllowed?: boolean;
  readonly offlineAllowed?: boolean;
  readonly allowWhenBusy?: boolean;
}

type ControlStatus = "idle" | "busy-self" | "blocked";

export interface ControlState {
  readonly status: ControlStatus;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly label: string | undefined;
  readonly blockedBy: ActiveOperation | undefined;
}

type RunResult<T> =
  | { readonly started: true; readonly value: T }
  | { readonly started: false; readonly blockedBy: ActiveOperation };

function dedupe(items: readonly string[]): readonly string[] {
  if (items.length <= 1) return items.length === 1 ? [items[0]!] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function entitiesOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  for (let i = 0; i < a.length; i++) {
    const one = a[i]!;
    for (let j = 0; j < b.length; j++) {
      if (one === b[j]) return true;
    }
  }
  return false;
}

export function isSettlementKind(kind: OperationKind): boolean {
  return kind === "catch-up" || kind === "choose" || kind === "resolve" || kind === "group-settle" || kind === "group-resolve";
}

function isGroupMutationKind(kind: OperationKind): boolean {
  return kind === "group-create" || kind === "group-add";
}

function matchesControlKind(opKind: OperationKind, queryKind: OperationKind): boolean {
  if (opKind === queryKind) return true;
  if (isSettlementKind(opKind) && isSettlementKind(queryKind)) return true;
  if (opKind === "connect-live" && queryKind === "disconnect") return true;
  if (isGroupMutationKind(opKind) && isGroupMutationKind(queryKind)) return true;
  return false;
}

function operationConflicts(candidate: ConflictQuery, active: ActiveOperation): boolean {
  if (candidate.kind === "group-stop") {
    if (active.phase === "confirming" || active.modal) return true;
    if (active.kind === "group-stop") return entitiesOverlap(candidate.entities, active.entities);
    return false;
  }
  if (candidate.kind === "connect-live" && active.kind === "disconnect" && !active.modal && active.phase !== "confirming") {
    return false;
  }
  if (candidate.kind === "copy-in" && active.kind === "bring-in" && active.scope === "note" && !active.modal && active.phase !== "confirming") return false;
  if (candidate.scope === "action" || active.scope === "action") {
    if (candidate.scope !== "action" || active.scope !== "action") return false;
    return entitiesOverlap(candidate.entities, active.entities);
  }
  if (active.phase === "confirming" || active.modal) return true;
  if (candidate.modal && active.scope === "repo") return true;
  if (candidate.scope === "repo" || active.scope === "repo") {
    if (candidate.kind === "save" && active.kind === "save") {
      return entitiesOverlap(candidate.entities, active.entities);
    }
    return true;
  }
  return entitiesOverlap(candidate.entities, active.entities);
}

function sameEntityOperation(op: ActiveOperation, query: Pick<ControlQuery, "kind" | "scope" | "entities">): boolean {
  if (op.scope === "action" || query.scope === "action") {
    return op.scope === "action" && query.scope === "action" && entitiesOverlap(op.entities, query.entities);
  }
  if (!matchesControlKind(op.kind, query.kind)) return false;
  if (op.scope === "repo" && query.scope === "repo") return true;
  return entitiesOverlap(op.entities, query.entities);
}

export function controlStateOf(operations: readonly ActiveOperation[], query: ControlQuery): ControlState {
  if (query.readOnly && !query.readOnlyAllowed) {
    return { status: "blocked", disabled: true, busy: false, label: undefined, blockedBy: undefined };
  }
  if (query.offline && !query.offlineAllowed) {
    return { status: "blocked", disabled: true, busy: false, label: undefined, blockedBy: undefined };
  }
  let selfMatch: ActiveOperation | undefined;
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]!;
    const byTarget = query.targets !== undefined && op.target !== undefined && query.targets.includes(op.target);
    if (byTarget || sameEntityOperation(op, query)) {
      selfMatch = op;
      break;
    }
  }
  if (selfMatch !== undefined) {
    const showLabel = selfMatch.phase === "confirming" ? undefined : selfMatch.label;
    return {
      status: "busy-self",
      disabled: true,
      busy: showLabel !== undefined,
      label: showLabel,
      blockedBy: selfMatch,
    };
  }
  if (!query.allowWhenBusy) {
    for (let i = 0; i < operations.length; i++) {
      const op = operations[i]!;
      if (operationConflicts(query, op)) {
        return { status: "blocked", disabled: true, busy: false, label: undefined, blockedBy: op };
      }
    }
  }
  return { status: "idle", disabled: false, busy: false, label: undefined, blockedBy: undefined };
}

export function entityDoingOf(operations: readonly ActiveOperation[], entities: readonly string[]): ActiveOperation | undefined {
  if (entities.length === 0) return undefined;
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]!;
    if (op.scope === "action") continue;
    if (op.phase === "confirming" || op.label === undefined) continue;
    if (entitiesOverlap(op.entities, entities)) return op;
  }
  return undefined;
}

export class OperationLedger {
  private readonly active = new Map<number, ActiveOperation>();
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private cached: readonly ActiveOperation[] = [];

  constructor(private readonly now: () => number = () => Date.now()) {}

  snapshot(): readonly ActiveOperation[] {
    return this.cached;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  conflicts(candidate: ConflictQuery): ActiveOperation | null {
    for (const op of this.active.values()) {
      if (operationConflicts(candidate, op)) return op;
    }
    return null;
  }

  hasAny(predicate?: (op: ActiveOperation) => boolean): boolean {
    if (!predicate) return this.active.size > 0;
    for (const op of this.active.values()) {
      if (predicate(op)) return true;
    }
    return false;
  }

  forEntities(entities: readonly string[]): readonly ActiveOperation[] {
    if (entities.length === 0) return [];
    const out: ActiveOperation[] = [];
    for (const op of this.active.values()) {
      if (op.scope !== "action" && (op.scope === "repo" || entitiesOverlap(op.entities, entities))) out.push(op);
    }
    return out;
  }

  tryStart(spec: OperationSpec): OperationHandle | null {
    const blocker = this.conflicts(spec);
    if (blocker !== null) return null;
    return this.insert(spec);
  }

  registerExternal(spec: OperationSpec): OperationHandle {
    return this.insert(spec);
  }

  async run<T>(spec: OperationSpec, work: (handle: OperationHandle) => Promise<T>): Promise<RunResult<T>> {
    const handle = this.tryStart(spec);
    if (handle === null) {
      const blockedBy = this.conflicts(spec);
      if (blockedBy !== null) return { started: false, blockedBy };
      const retry = this.insert(spec);
      try {
        return { started: true, value: await work(retry) };
      } finally {
        retry.finish();
      }
    }
    try {
      return { started: true, value: await work(handle) };
    } finally {
      handle.finish();
    }
  }

  private insert(spec: OperationSpec): OperationHandle {
    const id = this.nextId++;
    const initial: ActiveOperation = {
      id,
      kind: spec.kind,
      scope: spec.scope,
      entities: dedupe(spec.entities),
      label: spec.label,
      target: spec.target,
      source: spec.source,
      phase: spec.phase ?? "executing",
      modal: spec.modal === true,
      startedAt: this.now(),
    };
    this.active.set(id, initial);
    this.emit();
    let current = initial;
    let done = false;
    const active = this.active;
    const emit = (): void => this.emit();
    return {
      id,
      get op(): ActiveOperation {
        return current;
      },
      setPhase(phase: OperationPhase, patch?: OperationPatch): void {
        if (done) return;
        const next: ActiveOperation = {
          ...current,
          phase,
          ...(patch && "label" in patch ? { label: patch.label } : {}),
          ...(patch && "target" in patch ? { target: patch.target } : {}),
          ...(patch && patch.modal !== undefined ? { modal: patch.modal } : {}),
          ...(patch && patch.entities !== undefined ? { entities: dedupe(patch.entities) } : {}),
        };
        current = next;
        active.set(id, next);
        emit();
      },
      setLabel(label: string | undefined): void {
        if (done || current.label === label) return;
        const next: ActiveOperation = { ...current, label };
        current = next;
        active.set(id, next);
        emit();
      },
      finish(): void {
        if (done) return;
        done = true;
        active.delete(id);
        emit();
      },
    };
  }

  private emit(): void {
    this.cached = Array.from(this.active.values());
    this.listeners.forEach((listener) => listener());
  }
}
