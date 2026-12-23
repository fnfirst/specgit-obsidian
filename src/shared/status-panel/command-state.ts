import { useCallback, useMemo, useRef, useState } from "react";
import {
  BUSY_WORDS,
  CATCH_UP,
  controlStateOf,
  entityDoingOf,
  GROUP_BUSY_WORDS,
  OperationLedger,
  STATUS_CARD,
  STATUS_DOING,
  type ActiveOperation,
  type ControlState,
  type OperationKind,
  type OperationScope,
  type OperationSpec,
} from "../review-flow";
import { doingOf, targetOf } from "./doing";
import type { PanelAction, StatusDoing, StatusItem, StatusPanelModel } from "./types";

const GROUP_PREFIX = "g:";

export function groupMembersMap(items: readonly StatusItem[]): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  for (const item of items) {
    if (item.kind === "group") out.set(item.id, item.members.map((member) => member.id));
  }
  return out;
}

export function expandEntities(ids: readonly string[], groupMembers: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (id !== "" && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const id of ids) {
    add(id);
    const members = groupMembers.get(id);
    if (members) for (const member of members) add(member);
  }
  return out;
}

function kindFromWords(words: string | undefined): OperationKind {
  switch (words) {
    case CATCH_UP.busy:
      return "catch-up";
    case STATUS_DOING.saving:
      return "save";
    case STATUS_DOING.copying:
      return "bring-in";
    case STATUS_DOING.bringingIn:
      return "bring-in-newer";
    case STATUS_DOING.discarding:
      return "discard";
    case BUSY_WORDS.submit:
      return "submit";
    case BUSY_WORDS.approve:
      return "approve";
    case BUSY_WORDS.publish:
      return "publish";
    case BUSY_WORDS["ask-changes"]:
      return "ask-changes";
    case BUSY_WORDS["ask-review"]:
      return "add-reviewer";
    case BUSY_WORDS.unsubmit:
      return "move-back";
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
      return "group-rename";
    case GROUP_BUSY_WORDS.resolve:
    case GROUP_BUSY_WORDS.check:
      return "group-settle";
    case "Proposing…":
      return "propose";
    default:
      return "custom";
  }
}

function kindFromToken(token: string, words: string | undefined): OperationKind {
  switch (token) {
    case "catch-up":
      return "catch-up";
    case "choose":
      return "choose";
    case "resolve":
    case "keep-copy":
      return "resolve";
    case "save-now":
    case "save-held":
      return "save";
    case "submit":
      return "submit";
    case "approve":
      return "approve";
    case "ask-changes":
      return "ask-changes";
    case "publish":
      return "publish";
    case "propose":
      return "propose";
    case "move-back":
      return "move-back";
    case "stop-review":
      return "stop-review";
    case "discard":
    case "move-to-trash":
      return "discard";
    case "add-reviewer":
      return "add-reviewer";
    case "connect-live":
    case "resume-sync":
      return "connect-live";
    case "disconnect":
      return "disconnect";
    case "bring-in":
      return "bring-in";
    default:
      return kindFromWords(words);
  }
}

function parseDoingTarget(
  doing: StatusDoing,
  pinnedId: string | undefined,
  groupMembers: ReadonlyMap<string, readonly string[]>,
  checked: readonly string[],
  legacyScope: OperationScope,
): ActiveOperation {
  const { target, words } = doing;
  let kind: OperationKind = kindFromWords(words);
  let entities: string[] = [];
  let scope: OperationScope = legacyScope;
  if (target.startsWith("row:")) {
    const rest = target.slice("row:".length);
    const knownSuffixes = [":approve", ":publish", ":discard", ":catch-up", ":choose", ":resolve", ":save-now", ":move-back", ":stop-review", ":bring-in", ":resume-sync", ":add-reviewer"];
    const suffix = knownSuffixes.find((one) => rest.endsWith(one));
    const id = suffix ? rest.slice(0, -suffix.length) : rest;
    if (suffix) kind = kindFromToken(suffix.slice(1), words);
    entities = expandEntities([id], groupMembers);
  } else if (target === "pinned" || target.startsWith("pinned:")) {
    const action = target.startsWith("pinned:") ? target.slice("pinned:".length) : "";
    if (action) kind = kindFromToken(action, words);
    entities = pinnedId ? expandEntities([pinnedId], groupMembers) : [];
  } else if (target.startsWith("group:")) {
    const id = target.slice("group:".length);
    entities = expandEntities([id], groupMembers);
  } else if (target.startsWith("fold:")) {
    const fold = target.slice("fold:".length);
    scope = "repo";
    kind = fold === "not-here" ? "copy-in" : fold === "newer" ? "bring-in-newer" : fold === "deleted" ? "move-held-deletes" : "add-offered";
  } else if (target === "bar") {
    kind = kind === "custom" ? "group-create" : kind;
    entities = expandEntities(checked, groupMembers);
  } else if (target === "step") {
    kind = "submit";
    entities = expandEntities(checked.length > 0 ? checked : pinnedId ? [pinnedId] : [], groupMembers);
  } else if (target === "footer") {
    entities = expandEntities(checked, groupMembers);
  } else if (target === "footer:discard") {
    kind = "discard";
    entities = expandEntities(checked, groupMembers);
  } else if (target === "reviewers") {
    kind = "add-reviewer";
    entities = expandEntities(checked.length > 0 ? checked : pinnedId ? [pinnedId] : [], groupMembers);
  }
  return {
    id: -1,
    kind,
    scope,
    entities,
    label: words,
    target,
    source: "user",
    phase: "executing",
    modal: false,
    startedAt: 0,
  };
}

export function actionToOperationSpec(
  action: PanelAction,
  pinnedId: string | undefined,
  groupMembers: ReadonlyMap<string, readonly string[]>,
  endingGroups?: ReadonlySet<string>,
): OperationSpec | null {
  const started = doingOf(action);
  const label = started?.words;
  const target = targetOf(action);
  const phase = label !== undefined ? "executing" : "preflight";
  switch (action.type) {
    case "row":
      switch (action.action) {
        case "open":
        case "review":
        case "show-changes":
        case "see-github":
        case "see-difference":
        case "view-on-github":
        case "submit-only":
        case "publish-only":
          return null;
        case "join":
          return { kind: "connect-live", scope: "note", entities: [action.id], label, target, source: "user", phase };
        case "bring-in":
        case "move-back":
        case "save-now":
        case "resume-sync":
        case "stop-review":
        case "discard":
        case "catch-up":
        case "choose":
        case "resolve":
        case "publish":
        case "add-reviewer":
          return {
            kind: kindFromToken(action.action, label),
            scope: "note",
            entities: [action.id],
            label,
            target,
            source: "user",
            phase,
          };
        default:
          return null;
      }
    case "group":
      switch (action.action) {
        case "rename":
        case "open-web":
        case "view-on-github":
        case "submit-only":
        case "publish-only":
          return null;
        case "ungroup":
          return { kind: "group-ungroup", scope: "group", entities: expandEntities([action.id], groupMembers), label, target, source: "user", phase };
        case "choose":
          return {
            kind: action.settle ? "group-settle" : endingGroups?.has(action.id) ? "group-stop" : "group-resolve",
            scope: "group",
            entities: expandEntities([action.id], groupMembers),
            label,
            target,
            source: "user",
            phase,
          };
        case "catch-up":
          return { kind: "group-settle", scope: "group", entities: expandEntities([action.id], groupMembers), label, target, source: "user", phase };
        case "move-back":
        case "stop-review":
        case "add-reviewer":
          return { kind: kindFromToken(action.action, label), scope: "group", entities: expandEntities([action.id], groupMembers), label, target, source: "user", phase };
        default:
          return null;
      }
    case "pinned":
      switch (action.action) {
        case "open-in-specgit":
        case "copy-link":
        case "view-on-github":
          return null;
        case "connect-live":
        case "disconnect":
        case "ask-changes":
        case "discard":
        case "move-to-trash":
        case "keep-copy":
        case "bring-in":
        case "catch-up":
        case "choose":
        case "add-reviewer":
        case "propose":
          return {
            kind: kindFromToken(action.action, label),
            scope: "note",
            entities: pinnedId ? [pinnedId] : [],
            label,
            target,
            source: "user",
            phase,
          };
        default:
          return null;
      }
    case "fold": {
      const kind: OperationKind = action.id === "not-here" ? "copy-in" : action.id === "newer" ? "bring-in-newer" : action.id === "deleted" ? "move-held-deletes" : "add-offered";
      return { kind, scope: "repo", entities: [], label, target, source: "user", phase };
    }
    case "submit":
      return { kind: "submit", scope: action.ids.some((id) => id.startsWith(GROUP_PREFIX)) ? "group" : "note", entities: expandEntities(action.ids, groupMembers), label, target, source: "user", phase };
    case "approve":
      return { kind: "approve", scope: action.ids.some((id) => id.startsWith(GROUP_PREFIX)) ? "group" : "note", entities: expandEntities(action.ids, groupMembers), label, target, source: "user", phase };
    case "publish":
      return { kind: "publish", scope: action.ids.some((id) => id.startsWith(GROUP_PREFIX)) ? "group" : "note", entities: expandEntities(action.ids, groupMembers), label, target, source: "user", phase };
    case "discard":
      return { kind: "discard", scope: "note", entities: expandEntities(action.ids, groupMembers), label, target, source: "user", phase };
    case "take-out":
      return { kind: "group-take-out", scope: "group", entities: expandEntities([action.group, action.id], groupMembers), label, target, source: "user", phase };
    case "group-together":
      return { kind: "group-create", scope: "group", entities: expandEntities(action.ids, groupMembers), label, target, source: "user", phase };
    case "add-to-group":
      return {
        kind: action.group === null ? "group-create" : "group-add",
        scope: "group",
        entities: expandEntities(action.group ? [action.group, ...action.ids] : action.ids, groupMembers),
        label,
        target,
        source: "user",
        phase,
      };
    case "add-reviewer":
      return { kind: "add-reviewer", scope: "note", entities: expandEntities(action.ids, groupMembers), label, target, source: "user", phase };
    case "retry":
      return { kind: "retry", scope: "action", entities: ["panel:retry"], label: undefined, target, source: "user", phase: "preflight" };
    case "show-changes":
      return action.on ? { kind: "show-changes", scope: "action", entities: ["panel:show-changes"], label: undefined, target, source: "user", phase: "preflight" } : null;
    case "fold-item":
      return action.action === "bring-in" ? { kind: "bring-in", scope: "note", entities: [action.id], label, target, source: "user", phase } : null;
    case "rename-group":
    case "remove-reviewer":
      return null;
  }
}

export function operationsFromModel(
  model: Pick<StatusPanelModel, "busy" | "doing" | "operations" | "pinned" | "checked">,
  groupMembers: ReadonlyMap<string, readonly string[]>,
  localPending: readonly ActiveOperation[],
): readonly ActiveOperation[] {
  const pinnedId = model.pinned?.id;
  const out: ActiveOperation[] = [];
  const hasExplicit = model.operations !== undefined;
  if (hasExplicit) {
    for (const op of model.operations!) out.push(op);
    if (model.doing) {
      const covered = out.some(
        (op) => (op.target !== undefined && op.target === model.doing!.target) || (op.label === model.doing!.words && op.phase !== "confirming"),
      );
      if (!covered) out.push(parseDoingTarget(model.doing, pinnedId, groupMembers, model.checked, "note"));
    }
  } else if (model.doing) {
    out.push(parseDoingTarget(model.doing, pinnedId, groupMembers, model.checked, "repo"));
  } else if (model.busy) {
    out.push({
      id: -2,
      kind: "custom",
      scope: "repo",
      entities: [],
      label: undefined,
      target: undefined,
      source: "system",
      phase: "executing",
      modal: false,
      startedAt: 0,
    });
  }
  for (const local of localPending) {
    const duplicate = out.some(
      (op) =>
        (local.target !== undefined && op.target === local.target) ||
        (op.kind === local.kind && op.scope === local.scope && (local.entities.length === 0 || local.entities.some((id) => op.entities.includes(id)))),
    );
    if (!duplicate) out.push(local);
  }
  return out;
}

export function controlFor(
  operations: readonly ActiveOperation[],
  options: {
    kind: OperationKind;
    scope: OperationScope;
    entities: readonly string[];
    targets?: readonly string[];
    offline: boolean;
    readOnly: boolean;
    offlineAllowed?: boolean;
    readOnlyAllowed?: boolean;
    allowWhenBusy?: boolean;
  },
): ControlState {
  return controlStateOf(operations, options);
}

export function entityBlocked(operations: readonly ActiveOperation[], entities: readonly string[], offline: boolean, readOnly = false): boolean {
  return controlStateOf(operations, { kind: "custom", scope: "note", entities, offline, readOnly }).disabled;
}

export function entityLabelOf(operations: readonly ActiveOperation[], entities: readonly string[]): string | undefined {
  if (entities.length === 0) return undefined;
  const scoped = operations.filter((op) => op.target !== "bar" && op.target !== "footer" && op.target !== "footer:discard" && op.target !== "step" && op.target !== "reviewers");
  return entityDoingOf(scoped, entities)?.label;
}

export function liveWordsOf(doing: StatusDoing | undefined, operations: readonly ActiveOperation[]): string | undefined {
  if (doing?.words) return doing.words;
  for (const op of operations) {
    if (op.scope !== "action" && op.phase !== "confirming" && op.label) return op.label;
  }
  return undefined;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof value === "object" && value !== null && "then" in value && typeof (value as { then?: unknown }).then === "function";
}

export function useLocalOperations() {
  const ledger = useMemo(() => new OperationLedger(), []);
  const [, bump] = useState(0);
  const bumpRef = useRef(() => bump((n) => n + 1));
  bumpRef.current = () => bump((n) => n + 1);

  const runWith = useCallback(
    <T,>(spec: OperationSpec, run: () => T | PromiseLike<T>, externalOps: readonly ActiveOperation[]): T | PromiseLike<T> | undefined => {
      if (controlStateOf(externalOps, { kind: spec.kind, scope: spec.scope, entities: spec.entities, modal: spec.modal }).disabled) return undefined;
      const handle = ledger.tryStart(spec);
      if (handle === null) return undefined;
      bumpRef.current();
      const done = () => {
        handle.finish();
        bumpRef.current();
      };
      let result: T | PromiseLike<T>;
      try {
        result = run();
      } catch (err) {
        done();
        throw err;
      }
      if (isPromiseLike(result)) {
        return Promise.resolve<T>(result).then(
          (value) => {
            done();
            return value;
          },
          (err: unknown) => {
            done();
            throw err;
          },
        );
      }
      done();
      return result;
    },
    [ledger],
  );

  return { ledger, snapshot: ledger.snapshot(), runWith };
}
