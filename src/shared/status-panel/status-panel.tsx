import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BUSY_WORDS, GROUP_CARD, STATUS_BAR, STATUS_CHIPS, STATUS_COUNTS_LOADING, STATUS_EMPTY, STATUS_FAILED,
  STATUS_LABELS, STATUS_RESOLVE, STATUS_RETRY, STATUS_ROW_MENU, STATUS_SELECT_ALL, STATUS_SEPARATE,
  STATUS_CHIP_TIPS, STATUS_CONTROL_TIPS, STATUS_TIPS, STATUS_TITLE, STATUS_VIEW_ONLY, statusBarCount, statusBulkResult, statusDiscard, statusDiscardDrafts,
  statusPinnedHeading, statusScopeHeading, statusShowMore, statusApproveLabel, statusPublishLabel, statusSubmitLabel, formatPublishResetCountdown, publishQuotaTone, type StatusGroupMenuItem,
} from "../review-flow";
import { CloseIcon } from "./icons";
import { cardMenuItemsFor } from "./card-menu";
import { FoldRow } from "./folds";
import { dimGroupReasonOf, groupButtonOf, kindsOf } from "./group-button";
import { DRAW_LIMIT, SHOW_MORE_STEP, asksBeforeSubmit, checkablesOf, foldsOnScreen, isSoleOpen, isTheirs, groupPlaces, layoutOf, type GroupPlaces, loginsOf, offeredFoldDrawn, selectionOf, type Checkable, type Entry } from "./logic";
import { ConfirmDialog, MenuPopover, placeMenu, type OpenMenu } from "./overlays";
import { useOpenGroups, type OpenGroups } from "./open-groups";
import { PINNED_MENU_LABEL, PinnedCard, type CardButton } from "./pinned";
import { GroupCard, Row, discardsOf, groupMenuItems, groupMenuLabel, isViewOnlyGroupMenuItem, isViewOnlyRowMenuItem, memberMenuId, menuInOrder, rowMenuItems, rowMenuLabel, shouldShowCardReason } from "./rows";
import { Skeleton, SkeletonRows, bandsInOrder, copyingBand, githubBand, useCoarse, type Band } from "./bands";
import { offlineBand, useUnreachable } from "./unreachable";
import { PublishQuotaStrip, publishQuotaBand, publishQuotaStripShows } from "./quota";
import { actionToOperationSpec, controlFor, entityBlocked, expandEntities, groupMembersMap, liveWordsOf, operationsFromModel, useLocalOperations } from "./command-state";
import { startsStep } from "./doing";
import { initialSubmitStep, pinnedSubmitStep, useControlledChipAndStep, useRowOpening, useSubmitHold, type SubmitStepState } from "./pause";
import { ActionBtn, ArrivalContext, boxesWait, buttonsOff, cx, savingNow, useArrivalTracker, followStep, DoBtn, DoingLive, doingFor, type Ctx } from "./shared";
import { checkedWithNewGroup, createdGroupIdOf, deriveChecked, deriveUniformKind, effectiveLocalOperations, followCreatedGroup, hasProvisionalInStep, isProvisionalPublish, reconcileChecked, settleJoinedSelection, startPendingGroup, type PendingGroupCreation } from "./selection-settle";
import { useGuestRows } from "./guest-rows";
import { useSidewaysWheel } from "./wheel";
import { NewRowsPill, stabilizeEntries, useStableListOrder } from "./stable-order";
import { useTakenOut } from "./taken-out";
import { useSay } from "./say";
import { SubmitStep } from "./submit-step";
import { TipCard, useTips, type TipContent } from "./tips";
import type { CheckKind, ConfirmQuestion, Lane, PanelAction, PanelHost, PanelMenuItem, StatusChipKey, StatusGroupMember, StatusNotice, StatusPanelModel } from "./types";

export { cardMenuItemsFor };

const NOTICE_MS = 4000;
const FLASH_MS = 1000;
const AGE_TICK_MS = 60_000;

const laneWord = (lane: Exclude<Lane, "none">): string => STATUS_CHIPS[lane];
const CHIP_LANES = ["approve", "publish", "drafts"] as const;

export function StatusPanel({ model, host, cardLine }: { model: StatusPanelModel; host: PanelHost; cardLine?: ReactNode }) {
  const open = useOpenGroups(model.start?.openGroups);
  const { model: shown, slow } = useUnreachable(model);
  return shown.loading && !shown.pinned ? <Skeleton model={shown} host={host} slow={slow} /> : <Loaded model={shown} host={host} open={open} slow={slow} cardLine={cardLine} />;
}

function Loaded({ model: given, host, open, slow, cardLine }: { model: StatusPanelModel; host: PanelHost; open: OpenGroups; slow: boolean; cardLine?: ReactNode }) {
  const taken = useTakenOut(given);
  const model = taken.model;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const noun = host.noun;
  const say = useSay();
  const pointerCoarse = useCoarse();
  const coarse = pointerCoarse || host.touch === true;
  const tips = useTips(rootRef);
  const [places, setPlaces] = useState<GroupPlaces>(() => new Map());
  const placesNow = groupPlaces(model.items, places);
  if (placesNow !== places) setPlaces(placesNow);
  const wholeLayout = useMemo(() => layoutOf(model, taken.under, placesNow), [model, taken.under, placesNow]);
  const layout = useGuestRows(wholeLayout, listRef, coarse, !!model.loading);
  const opening = useRowOpening(layout.pinned?.id);
  const cardOnly = !!model.cardOnly;
  const soleOpen = isSoleOpen(layout, model.folds);
  const singleOpen = !model.loading && !model.loadFailed && soleOpen;
  const hideList = cardOnly || singleOpen;
  const [chipRaw, setChip] = useState<StatusChipKey>(() => model.start?.chip ?? "all");
  const controlledChip = model.chip;
  const chip: StatusChipKey = controlledChip ?? (chipRaw === "all" || (chipRaw === "live" ? layout.live.length > 0 : layout.counts[chipRaw] > 0) ? chipRaw : "all");
  useEffect(() => {
    if (controlledChip === undefined && chip !== chipRaw) setChip("all");
  }, [controlledChip, chip, chipRaw]);
  const offerDrawn = offeredFoldDrawn(model, layout, singleOpen, chip);
  const offeredCount = model.folds?.find((fold) => fold.id === "offered")?.count ?? 0;
  const reportOffer = host.offeredFold;
  useEffect(() => { reportOffer?.(offerDrawn); }, [reportOffer, offerDrawn, offeredCount]);
  useEffect(() => () => reportOffer?.(false), [reportOffer]);
  const [checkedRaw, setCheckedRaw] = useState<ReadonlySet<string>>(() => new Set(model.checked));
  const checkedRawRef = useRef(checkedRaw);
  checkedRawRef.current = checkedRaw;
  const modelItemsRef = useRef(model.items);
  modelItemsRef.current = model.items;
  const pendingGroupRef = useRef<PendingGroupCreation | null>(null);
  const mountedRef = useRef(true);
  const [shownLimits, setShownLimits] = useState<Readonly<Record<string, number>>>({});
  const [step, setStep] = useState<SubmitStepState | null>(() => initialSubmitStep(model.start, model.checked, layout.pinned, cardOnly));
  const [menu, setMenu] = useState<(OpenMenu & { id: string }) | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const [dialog, setDialog] = useState<{ question: ConfirmQuestion; resolve: (id: string) => void } | null>(null);
  const [shutFor, setShutFor] = useState<StatusNotice | null>(null);
  const [flash, setFlash] = useState<ReadonlySet<string>>(() => new Set(model.start?.flash ?? []));
  const [ageNow, setAgeNow] = useState<number | null>(null);
  const flashHeld = (model.start?.flash?.length ?? 0) > 0;
  useEffect(() => {
    mountedRef.current = true;
    const timer = window.setInterval(() => setAgeNow(Date.now()), AGE_TICK_MS);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, []);
  const lastChecked = useRef<string | null>(null);
  const previousLanes = useRef<ReadonlyMap<string, Lane> | null>(null);
  const checkedKindsRef = useRef<Map<string, CheckKind>>(new Map());
  const submittedIdsRef = useRef<ReadonlySet<string> | null>(null);
  const pendingSubmitRef = useRef(false);
  const submitNoticeRef = useRef<StatusNotice | null>(null);

  const checkables = useMemo(() => checkablesOf(layout, chip), [layout, chip]);
  const allCheckables = useMemo(() => (chip === "all" ? checkables : checkablesOf(layout, "all")), [chip, checkables, layout]);
  const allCheckablesRef = useRef(allCheckables);
  allCheckablesRef.current = allCheckables;
  const entryById = useMemo(() => new Map(layout.entries.map((entry) => [entry.item.id, entry] as const)), [layout]);
  const noticeIds = model.notice && model.notice.needs > 0 && model.notice.ids?.length ? model.notice.ids : null;
  const partialFailure = Boolean(model.notice && model.notice.needs > 0);
  const settling = Boolean(model.loading || model.busy || model.doing || hideList);
  const coversChecked = (ids: ReadonlySet<string>): boolean => [...checkedRaw].every((id) => ids.has(id));
  if (model.doing?.words === BUSY_WORDS.submit && checkedRaw.size > 0 && (submittedIdsRef.current === null || coversChecked(submittedIdsRef.current))) pendingSubmitRef.current = true;
  if (model.notice && model.notice !== submitNoticeRef.current && model.notice.did === "submitted" && model.notice.needs === 0 && checkedRaw.size > 0 && (submittedIdsRef.current === null || coversChecked(submittedIdsRef.current))) {
    submitNoticeRef.current = model.notice;
    pendingSubmitRef.current = true;
  }
  if (partialFailure || checkedRaw.size === 0) pendingSubmitRef.current = false;
  const uniformKind = useMemo(
    () => deriveUniformKind(settling, partialFailure, checkedRaw, entryById, allCheckables),
    [settling, partialFailure, checkedRaw, entryById, allCheckables],
  );
  const arrivedGroupId = createdGroupIdOf(model.items, pendingGroupRef.current);
  const effectiveCheckedRaw = useMemo(
    () => (arrivedGroupId && pendingGroupRef.current ? checkedWithNewGroup(checkedRaw, pendingGroupRef.current.groupedIds, arrivedGroupId) : checkedRaw),
    [arrivedGroupId, checkedRaw],
  );
  const checked = useMemo(
    () => deriveChecked(hideList, uniformKind, effectiveCheckedRaw, checkables, checkedKindsRef.current, noticeIds),
    [hideList, uniformKind, effectiveCheckedRaw, checkables, noticeIds],
  );
  const selection = useMemo(() => selectionOf(checkables, checked), [checkables, checked]);
  const order = useMemo(() => [...checkables.keys()], [checkables]);
  const kind = selection.checked[0]?.kind ?? null;
  const { onAction, onChecked } = model;
  const groupMembers = useMemo(() => groupMembersMap(model.items), [model.items]);
  const endingGroups = useMemo(() => new Set(model.items.filter((item) => item.kind === "group" && item.ending).map((item) => item.id)), [model.items]);
  const endingGroupsRef = useRef(endingGroups);
  endingGroupsRef.current = endingGroups;
  const localOps = useLocalOperations();
  const hostOps = useMemo(() => operationsFromModel(model, groupMembers, []), [model, groupMembers]);
  const hostOpsRef = useRef(hostOps);
  hostOpsRef.current = hostOps;
  const localEffective = useMemo(() => effectiveLocalOperations(localOps.snapshot, hostOps, pendingGroupRef.current, arrivedGroupId), [localOps.snapshot, hostOps, arrivedGroupId]);
  const operations = useMemo(() => operationsFromModel(model, groupMembers, localEffective), [model, groupMembers, localEffective]);
  const operationsRef = useRef(operations);
  operationsRef.current = operations;
  const scopedOps = model.operations !== undefined;
  const pending = localEffective.some((op) => op.scope !== "action");
  const whileStepping = useCallback(
    <T,>(run: () => T | PromiseLike<T>, entities: readonly string[] = []): T | PromiseLike<T> | undefined =>
      localOps.runWith({ kind: "custom", scope: entities.length > 0 ? "note" : "repo", entities, source: "user", phase: "confirming", modal: true }, run, hostOpsRef.current),
    [localOps],
  );
  const act = useCallback(
    (action: PanelAction): void => {
      const spec = actionToOperationSpec(action, layout.pinned?.id, groupMembers, endingGroupsRef.current);
      const pendingGroup = startPendingGroup(action, modelItemsRef.current);
      if (pendingGroup) pendingGroupRef.current = pendingGroup;
      const run = !startsStep(action) || spec === null
        ? opening.run(action, () => onAction(action))
        : opening.run(action, () => localOps.runWith(!scopedOps && spec.scope !== "action" ? { ...spec, scope: "repo" as const } : spec, () => onAction(action), scopedOps ? hostOpsRef.current : hostOpsRef.current.filter((op) => op.id > 0)));
      if (action.type === "take-out") taken.follow(action.group, action.id, run);
      followCreatedGroup(
        action,
        run,
        (groupId, groupedIds) => {
          if (!mountedRef.current || pendingGroup?.userTouched || pendingGroup?.appliedGroupId === groupId) return;
          if (pendingGroup) pendingGroup.appliedGroupId = groupId;
          const next = checkedWithNewGroup(checkedRawRef.current, groupedIds, groupId, checkedKindsRef.current);
          touched.current = true;
          pendingSubmitRef.current = false;
          submittedIdsRef.current = null;
          setCheckedRaw(next);
          onChecked?.([...next]);
        },
        () => {
          if (pendingGroup && pendingGroupRef.current === pendingGroup) pendingGroupRef.current = null;
        },
      );
    },
    [groupMembers, layout.pinned?.id, localOps, onAction, onChecked, opening.run, scopedOps, taken.follow],
  );

  const touched = useRef(false);
  const startKey = model.checked.join("\n");
  useEffect(() => {
    if (!touched.current) setCheckedRaw(new Set(startKey === "" ? [] : startKey.split("\n")));
  }, [startKey]);
  useEffect(() => {
    if (!singleOpen || checkedRaw.size === 0) return;
    setCheckedRaw(new Set());
    if (touched.current) onChecked?.([]);
  }, [singleOpen, checkedRaw, onChecked]);
  const setChecked = useCallback(
    (next: Set<string>) => {
      touched.current = true;
      if (pendingGroupRef.current) {
        pendingGroupRef.current.userTouched = true;
        pendingGroupRef.current = null;
      }
      const nextKinds = new Map<string, CheckKind>();
      for (const id of next) {
        const own = allCheckablesRef.current.get(id);
        if (own) nextKinds.set(id, own.kind);
        else if (checkedKindsRef.current.has(id)) nextKinds.set(id, checkedKindsRef.current.get(id)!);
      }
      checkedKindsRef.current = nextKinds;
      pendingSubmitRef.current = false;
      submittedIdsRef.current = null;
      setStep(null);
      setCheckedRaw(next);
      onChecked?.([...next]);
    },
    [onChecked],
  );
  const joinedIds = useMemo(() => new Set(model.items.flatMap((item) => (item.kind === "group" ? item.members.map((member) => member.id) : []))), [model.items]);
  useEffect(() => {
    const settled = settleJoinedSelection(checkedRaw, joinedIds, arrivedGroupId, pendingGroupRef.current, checkedKindsRef.current);
    if (!settled) return;
    if (settled.adopted) {
      touched.current = true;
      pendingSubmitRef.current = false;
      submittedIdsRef.current = null;
    }
    setCheckedRaw(settled.next);
    if (settled.notify && (settled.adopted || touched.current)) onChecked?.([...settled.next]);
  }, [arrivedGroupId, joinedIds, checkedRaw, onChecked]);
  const deletedIds = useMemo(() => new Set(model.items.flatMap((item) => (item.kind === "doc" && item.state === "deleted" ? [item.id] : []))), [model.items]);
  const wasDeleted = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const before = wasDeleted.current;
    wasDeleted.current = deletedIds;
    if (!before) return;
    const turned = [...deletedIds].filter((id) => !before.has(id) && checkedRaw.has(id));
    if (turned.length === 0) return;
    const next = new Set([...checkedRaw].filter((id) => !turned.includes(id)));
    setCheckedRaw(next);
    onChecked?.([...next]);
    setStep((now) => (now && now.ids.some((id) => turned.includes(id)) ? null : now));
  }, [deletedIds, checkedRaw, onChecked]);
  useEffect(() => {
    const result = reconcileChecked({
      checkedRaw,
      checked,
      checkables,
      allCheckables,
      entryById,
      prevKinds: checkedKindsRef.current,
      uniformKind,
      settling,
      partialFailure,
      pendingSubmit: pendingSubmitRef.current,
    });
    if (result.pruned) {
      setCheckedRaw(new Set(result.kept));
      onChecked?.(result.kept);
    }
    checkedKindsRef.current = result.nextKinds;
    if (result.clearPendingSubmit) {
      pendingSubmitRef.current = false;
      submittedIdsRef.current = null;
    }
  }, [settling, partialFailure, uniformKind, checkedRaw, checked, checkables, allCheckables, entryById, onChecked]);
  useControlledChipAndStep({ controlledChip, checkedRaw, checkables, step, pinned: layout.pinned, settling: Boolean(model.loading || model.busy || model.doing), readOnly: Boolean(model.readOnly), setChecked, setStep });
  const pickChip = useCallback(
    (key: StatusChipKey) => {
      setChip(key);
      const shown = checkablesOf(layout, key);
      const kept = [...checked].filter((id) => shown.has(id));
      if (kept.length !== checked.size) setChecked(new Set(kept));
    },
    [checked, layout, setChecked],
  );
  const wait = boxesWait({ running: scopedOps ? operations.some((op) => op.scope === "repo" || op.modal) : !!model.doing || pending });
  const toggleRef = useRef<(id: string, shift?: boolean) => void>(() => undefined);
  toggleRef.current = (id: string, shift?: boolean) => {
    if (wait || (scopedOps && entityBlocked(operationsRef.current, expandEntities([id], groupMembers), false, false))) return;
    const own = checkables.get(id);
    if (!own) return;
    const next = new Set(checked);
    const willCheck = !next.has(id);
    const activeKind = kind ?? own.kind;
    if (willCheck && own.kind !== activeKind) return;
    const from = lastChecked.current ? order.indexOf(lastChecked.current) : -1;
    const to = order.indexOf(id);
    if (shift && from >= 0 && to >= 0) {
      for (const one of order.slice(Math.min(from, to), Math.max(from, to) + 1)) {
        if (!willCheck) next.delete(one);
        else if (checkables.get(one)?.kind === activeKind) next.add(one);
      }
    } else if (willCheck) next.add(id);
    else next.delete(id);
    lastChecked.current = id;
    setChecked(next);
  };
  const toggle = useCallback((id: string, shift?: boolean) => toggleRef.current(id, shift), []);

  const laneMap = useMemo(() => new Map(layout.entries.map((entry) => [entry.item.id, entry.lane] as const)), [layout]);
  useEffect(() => {
    const before = previousLanes.current;
    previousLanes.current = laneMap;
    if (!before) return;
    const moved = [...laneMap].filter(([id, lane]) => before.has(id) && before.get(id) !== lane).map(([id]) => id);
    if (moved.length === 0) return;
    setFlash(new Set(moved));
    const timer = window.setTimeout(() => setFlash(new Set()), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [laneMap]);

  const notice = model.notice && shutFor !== model.notice ? model.notice : null;
  useEffect(() => {
    if (!notice || notice.needs > 0 || model.start?.holdNotice) return;
    const timer = window.setTimeout(() => setShutFor(notice), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice, model.start?.holdNotice]);

  const ownConfirm = useCallback((question: ConfirmQuestion) => new Promise<string>((resolve) => setDialog({ question, resolve })), []);
  const ask = useCallback((question: ConfirmQuestion) => {
    tips.hide();
    return tips.restoreAfter((host.confirm ?? ownConfirm)(question), rootRef);
  }, [host.confirm, ownConfirm, tips]);

  const openMenu = useCallback(
    (items: readonly PanelMenuItem[], anchor: HTMLElement, id = "") => {
      if (items.length === 0) return;
      tips.hide();
      const flush = items.some((item) => item.reason);
      if (host.openMenu) host.openMenu(items, anchor);
      else setMenu({ items, anchor, id, flush, ...placeMenu(rootRef.current, anchor, items.length, flush) });
    },
    [host, tips],
  );

  const hostBusy = !!model.busy || !!model.doing || hostOps.some((op) => op.scope !== "action");
  const busy = hostBusy || pending;
  const running = !!model.doing || pending || (scopedOps && operations.some((op) => op.scope !== "action" && op.phase !== "confirming"));
  const held = useMemo((): ReadonlySet<string> => {
    if (hideList) return new Set<string>();
    return new Set([...checkedRaw].filter((id) => entryById.has(id) && !checked.has(id) && (running || isProvisionalPublish(entryById.get(id)))));
  }, [running, hideList, checkedRaw, entryById, checked]);
  const shown = useMemo((): ReadonlySet<string> => (held.size === 0 ? checked : new Set([...checked, ...held])), [checked, held]);
  const off = buttonsOff({ offline: !!model.offline, busy: scopedOps ? hostOps.some((op) => op.scope === "repo" || op.modal) : hostBusy });
  const offRef = useRef(off);
  offRef.current = off;
  const nowRef = useRef({ offline: !!model.offline, busy, operations, saving: savingNow({ doing: model.doing }) || operations.some((op) => op.kind === "save") });
  nowRef.current = { offline: !!model.offline, busy, operations, saving: savingNow({ doing: model.doing }) || operations.some((op) => op.kind === "save") };
  const stepEntities = step ? expandEntities(step.ids, groupMembers) : [];
  const stepSubmitting = operations.some((op) => op.kind === "submit" && op.entities.some((entity) => stepEntities.includes(entity)));
  const holdStep = useSubmitHold(model.doing !== undefined || stepSubmitting, () => setStep(null));
  const arrival = useArrivalTracker(rootRef);
  followStep(arrival, running);

  const runStepItem = useCallback(
    (item: string, id: string, documents: number, other: () => void, fromPinned?: true) => {
      if (offRef.current) return;
      if (item === "submit-only") setStep({ ids: [id], documents, ...(fromPinned ? { fromPinned } : {}) });
      else if (item === "publish-only") act({ type: "publish", ids: [id] });
      else other();
    },
    [act],
  );
  const openNoteItems = useCallback(
    (id: string): PanelMenuItem[] =>
      layout.pinned?.id === id
        ? (layout.pinned.menu ?? [])
            .filter((item) => item === "open-in-specgit" || item === "copy-link")
            .map((item): PanelMenuItem => ({ label: PINNED_MENU_LABEL[item], run: () => act({ type: "pinned", action: item }) }))
        : [],
    [act, layout.pinned],
  );
  const itemsFor = useCallback(
    (id: string): PanelMenuItem[] => {
      const row = layout.entries.find((entry) => entry.item.id === id)?.item;
      if (row?.kind === "doc") {
        const rowOff = entityBlocked(operations, [id], !!model.offline, false);
        const own = rowMenuItems(row, { noun, readOnly: !!model.readOnly }).map((item): PanelMenuItem => {
          const mutating = !isViewOnlyRowMenuItem(item);
          return {
            label: rowMenuLabel(item, host.draftEnd, row.state),
            ...(rowOff && mutating ? { disabled: true } : {}),
            run: () => {
              if (mutating && entityBlocked(operationsRef.current, [id], !!model.offline, false)) return;
              if (mutating) runStepItem(item, id, 1, () => act({ type: "row", id, action: item }));
              else act({ type: "row", id, action: item });
            },
          };
        });
        return menuInOrder([...openNoteItems(id), ...own]);
      }
      if (row?.kind === "group") {
        const groupIds = expandEntities([id], groupMembers);
        const groupOff = entityBlocked(operations, groupIds, !!model.offline, false);
        return groupMenuItems(row, { readOnly: !!model.readOnly }).map((item: StatusGroupMenuItem) => {
          const mutating = !isViewOnlyGroupMenuItem(item);
          return {
            label: groupMenuLabel(item, row.name, host.draftEnd, row.state),
            ...(groupOff && mutating ? { disabled: true } : {}),
            run: () => {
              if (mutating && entityBlocked(operationsRef.current, groupIds, !!model.offline, false)) return;
              if (mutating) runStepItem(item, id, Math.max(1, row.members.length), () => act({ type: "group", id, action: item }));
              else act({ type: "group", id, action: item });
            },
          };
        });
      }
      return [];
    },
    [act, groupMembers, host.draftEnd, layout, model.offline, model.readOnly, noun, openNoteItems, operations, runStepItem],
  );

  const stableOrder = useStableListOrder(chip, listRef, menu !== null, !!model.countsIncomplete);
  const heldCounts = useRef<Partial<Record<StatusChipKey, number>>>({});
  const resolveMember = useCallback(
    async (group: string, member: StatusGroupMember) => {
      const targetIds = [group, member.id];
      if (entityBlocked(operationsRef.current, targetIds, !!model.offline, !!model.readOnly)) return;
      const canBringIn = member.bringIn !== false;
      const choice = await whileStepping(
        () =>
          ask({
            title: STATUS_RESOLVE.groupMember.title(member.name),
            choices: [
              ...(canBringIn ? [{ id: "bring-in", label: STATUS_RESOLVE.groupMember.bringIn, primary: true }] : []),
              { id: "take-out", label: STATUS_RESOLVE.groupMember.takeOut, ...(canBringIn ? {} : { primary: true }) },
            ],
          }),
        targetIds,
      );
      if (entityBlocked(hostOpsRef.current, targetIds, !!model.offline, !!model.readOnly)) return;
      if (choice === "bring-in") act({ type: "row", id: member.id, action: "bring-in" });
      else if (choice === "take-out") act({ type: "take-out", group, id: member.id });
    },
    [act, ask, model.offline, model.readOnly, whileStepping],
  );

  const menuFor = useCallback((id: string, anchor: HTMLElement) => openMenu(itemsFor(id), anchor, id), [itemsFor, openMenu]);
  const openItems = useCallback((items: readonly PanelMenuItem[], anchor: HTMLElement, id: string) => openMenu(items, anchor, id), [openMenu]);
  const memberMenuFor = useCallback(
    (group: string, member: string, anchor: HTMLElement) => {
      if (model.readOnly) return openMenu([], anchor, memberMenuId(member));
      const foundGroup = layout.entries.find((entry) => entry.item.kind === "group" && entry.item.id === group)?.item;
      const foundMember = foundGroup?.kind === "group" ? foundGroup.members.find((one) => one.id === member) : undefined;
      const memberOff = entityBlocked(operations, [group, member], !!model.offline, false);
      const items: PanelMenuItem[] = [
        ...(foundMember?.bringIn === true
          ? [
              {
                label: STATUS_ROW_MENU["bring-in"],
                ...(memberOff ? { disabled: true } : {}),
                run: () => {
                  if (entityBlocked(operationsRef.current, [group, member], !!model.offline, false)) return;
                  act({ type: "row", id: member, action: "bring-in" });
                },
              },
            ]
          : []),
        ...(foundMember?.noTakeOut === true
          ? []
          : [
              {
                label: GROUP_CARD.takeOut,
                ...(memberOff ? { disabled: true } : {}),
                run: () => {
                  if (entityBlocked(operationsRef.current, [group, member], !!model.offline, false)) return;
                  act({ type: "take-out", group, id: member });
                },
              },
            ]),
      ];
      openMenu(items, anchor, memberMenuId(member));
    },
    [act, layout, model.offline, model.readOnly, openMenu, operations],
  );
  const runResolveMember = useCallback((group: string, member: StatusGroupMember) => void resolveMember(group, member), [resolveMember]);
  const readNow = useCallback(() => ({ ...nowRef.current, operations: operationsRef.current, busy: nowRef.current.busy || localOps.ledger.hasAny((op) => op.scope !== "action") }), [localOps.ledger]);
  const openMenuId = menu?.id ?? null;
  const quotaNow = ageNow ?? Date.now();
  const visibleQuota = !model.readOnly && model.publishQuota && model.publishQuota.limit !== null ? model.publishQuota : null;
  const publishQuotaExhausted = visibleQuota !== null && publishQuotaTone(visibleQuota) === "exhausted";
  const publishResetLabel = publishQuotaExhausted ? say(visibleQuota.resetAt !== undefined && Number.isFinite(visibleQuota.resetAt) ? formatPublishResetCountdown(visibleQuota.resetAt, quotaNow) : "Monday") : undefined;
  const ctx: Ctx = useMemo(
    () => ({
      noun,
      ...(host.changesAsModal ? { changesAsModal: true } : {}), ...(host.stepActive ? { stepActive: host.stepActive } : {}),
      ...(host.openHistory ? { openHistory: host.openHistory } : {}),
      ...(host.prefetchHistory ? { prefetchHistory: host.prefetchHistory } : {}),
      readOnly: !!model.readOnly,
      offline: !!model.offline,
      busy,
      running,
      held,
      doing: model.doing,
      operations,
      scopedOps,
      groupMembers,
      pinnedId: layout.pinned?.id,
      ...(publishQuotaExhausted ? { publishQuotaExhausted: true, ...(publishResetLabel ? { publishResetLabel } : {}) } : {}),
      ...(ageNow !== null ? { ageNow } : {}),
      chip,
      checkables,
      boxes: !model.readOnly && (checkables.size > 0 || held.size > 0),
      flashHeld,
      openMenuId, openingId: opening.openingId, openGroups: open.opened, setGroupOpen: open.setGroupOpen,
      toggle,
      tips,
      menuFor,
      openItems,
      openNoteItems,
      memberMenuFor,
      resolveMember: runResolveMember,
      act,
      now: readNow,
    }),
    [noun, host.changesAsModal, host.stepActive, host.openHistory, host.prefetchHistory, model.readOnly, model.offline, busy, running, held, model.doing, operations, scopedOps, groupMembers, layout.pinned?.id, publishQuotaExhausted, publishResetLabel, ageNow, chip, checkables, flashHeld, openMenuId, opening.openingId, open, toggle, tips, menuFor, openItems, openNoteItems, memberMenuFor, runResolveMember, act, readNow],
  );

  const things: readonly Checkable[] = selection.checked;
  const submitFlow = useCallback(async () => {
    const pickedIds = things.map((one) => one.id);
    if (offRef.current || entityBlocked(operationsRef.current, expandEntities(pickedIds, groupMembers), !!model.offline, !!model.readOnly)) return;
    if (!asksBeforeSubmit(things)) {
      setStep({ ids: pickedIds, documents: selection.documents });
      return;
    }
    await whileStepping(async () => {
      const count = things.length;
      const canGroup = !model.groupsOff && !model.grouping && selection.drafts.length >= 2 && selection.groups.length === 0;
      const choice = await ask({
        title: STATUS_SEPARATE.title(count),
        choices: [...(canGroup ? [{ id: "group", label: STATUS_SEPARATE.group }] : []), { id: "submit", label: STATUS_SEPARATE.submit(count), primary: true }],
      });
      if (offRef.current) return;
      if (choice === "group") {
        const ids = selection.drafts.map((one) => one.id);
        const besides = pickedIds.filter((id) => !ids.includes(id));
        const answer = await onAction({ type: "group-together", ids });
        if (answer && typeof answer.groupId === "string") setStep({ ids: [answer.groupId, ...besides], documents: selection.documents, pendingGroup: true });
        return;
      }
      if (choice !== "submit") return;
      setStep({ ids: pickedIds, documents: selection.documents });
    }, expandEntities(pickedIds, groupMembers));
  }, [ask, groupMembers, model.groupsOff, model.grouping, model.offline, model.readOnly, onAction, selection.documents, selection.drafts, selection.groups.length, things, whileStepping]);

  const onCardButton = (button: CardButton) => {
    const id = layout.pinned?.id ?? "";
    const pinnedIds = layout.pinned?.groupId ? [id, layout.pinned.groupId] : [id];
    if (entityBlocked(operationsRef.current, pinnedIds, !!model.offline, !!model.readOnly)) return;
    if (button === "submit" || button === "add") setStep(pinnedSubmitStep(layout.pinned, button));
    else if (button === "approve") act({ type: "approve", ids: [id] });
    else if (button === "publish") act({ type: "publish", ids: [id] });
    else if (button === "propose") act({ type: "pinned", action: "propose" });
    else act({ type: "pinned", action: "ask-changes" });
  };

  const quiet = (!hideList && checked.size > 0) || (step !== null && !model.readOnly);
  const cardMenuBusy = layout.pinned ? entityBlocked(operations, layout.pinned.groupId ? [layout.pinned.id, layout.pinned.groupId] : [layout.pinned.id], !!model.offline, !!model.readOnly) : off;
  const cardMenu = cardMenuItemsFor(
    layout,
    { noun, readOnly: !!model.readOnly, cardOnly, singleOpen, busy: cardMenuBusy, quiet, ...(host.draftEnd ? { draftEnd: host.draftEnd } : {}) },
    {
      onPinned: (action) => {
        if (action === "discard" && offRef.current) return;
        act({ type: "pinned", action });
      },
      onRow: (id, action) => {
        if (!isViewOnlyRowMenuItem(action)) {
          if (offRef.current) return;
          runStepItem(action, id, 1, () => act({ type: "row", id, action }), true);
        } else {
          act({ type: "row", id, action });
        }
      },
      onGroup: (id, action) => {
        if (!isViewOnlyGroupMenuItem(action) && offRef.current) return;
        act({ type: "group", id, action });
      },
    },
  );
  const onCardMore = (anchor: HTMLElement) => openMenu(cardMenu, anchor, "pinned");

  const dimGroup: TipContent = { picture: "group", name: STATUS_BAR.group, line: STATUS_TIPS.groupTogether(noun), reason: dimGroupReasonOf(model.grouping, selection.groups, noun), ...(model.grouping?.link ? { link: model.grouping.link } : {}) };
  const liveGroup: TipContent = { picture: "group", name: STATUS_BAR.group, line: STATUS_TIPS.groupTogether(noun) };

  const start = model.start;
  const started = useRef(false);
  useEffect(() => {
    if (!start || started.current) return;
    started.current = true;
    if (start.askSeparate) void submitFlow();
    const root = rootRef.current;
    if (start.menu && root) {
      const anchor = root.querySelector<HTMLElement>(`[data-sp-menu="${start.menu}"]`);
      if (anchor) anchor.click();
    }
    if (start.tip && root) {
      const anchor =
        root.querySelector<HTMLElement>(`[data-sp-tip="${start.tip}"]`) ??
        root.querySelector<HTMLElement>(`[data-sp-tip^="${start.tip}:"]`);
      if (anchor && start.tip.endsWith(":faces")) {
        const logins = loginsOf(layout.entries.find((entry) => `${entry.item.id}:faces` === start.tip)?.item.here);
        tips.openAt(anchor, start.tip, { picture: "join", name: logins.join(", "), ownName: true, line: STATUS_TIPS.live(logins.length) });
      }
      else if (anchor) anchor.click();
    }
    if (start.scroll && listRef.current) listRef.current.scrollTop = start.scroll;
  }, []);

  const stepChip = chip !== "all" && chip !== "live";
  const { singleKind, groupableDrafts } = useMemo(() => kindsOf(checkables), [checkables]);
  const activeStepKind = kind ?? singleKind;
  const ofStep = useMemo(() => [...checkables.values()].filter((one) => one.kind === (activeStepKind ?? one.kind)).map((one) => one.id), [checkables, activeStepKind]);
  const hasStepProvisional = useMemo(() => hasProvisionalInStep(layout, chip, activeStepKind), [layout, chip, activeStepKind]);
  const lastCount = useRef({ documents: 0, reviews: 0 });
  if (selection.checked.length > 0) lastCount.current = { documents: selection.documents, reviews: selection.reviews };
  const lastOfStep = useRef<readonly string[]>([]);
  if (!running && ofStep.length > 0) lastOfStep.current = ofStep;
  const holdingAll = held.size > 0 && lastOfStep.current.length > 0 && lastOfStep.current.every((id) => shown.has(id));
  const allChecked = holdingAll || (ofStep.length > 0 && !hasStepProvisional && checked.size === ofStep.length);
  const someChecked = checked.size > 0 && !allChecked;
  const selectAllWait = wait || hasStepProvisional || held.size > 0;
  const allBox = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (allBox.current) allBox.current.indeterminate = someChecked;
  });

  const groupButton = groupButtonOf({ model, selection, chip, kind, checkedCount: checked.size, singleKind, groupableDrafts, act });

  const onGroupButton = (anchor: HTMLElement) => {
    if (!groupButton) return;
    if (groupButton.kind === "dim") return model.grouping?.retry ? void act({ type: "retry" }) : tips.toggle(anchor, "bar:group", dimGroup);
    if (offRef.current) return;
    if (groupButton.kind === "menu") {
      const ids = selection.drafts.map((one) => one.id);
      tips.hide();
      openMenu(
        [
          ...selection.groups.map((one) => ({
            label: one.name,
            verbatim: one.name,
            run: () => {
              if (offRef.current) return;
              act({ type: "add-to-group", ids, group: one.id });
            },
          })),
          {
            label: STATUS_BAR.newGroup,
            run: () => {
              if (offRef.current) return;
              act({ type: "add-to-group", ids, group: null });
            },
          },
        ],
        anchor,
        "bar",
      );
      return;
    }
    groupButton.run();
  };

  const footer = (() => {
    if (step || model.readOnly || !kind || selection.documents === 0) return null;
    const label = (kind === "approve" ? statusApproveLabel : kind === "publish" ? statusPublishLabel : statusSubmitLabel)(selection.documents, false, noun);
    const ids = selection.checked.map((one) => one.id);
    const singleTarget = ids.length === 1 && `row:${ids[0]}:${kind}`;
    const footerState = controlFor(operations, { kind, scope: "note", entities: expandEntities(ids, groupMembers), targets: singleTarget ? ["footer", singleTarget] : ["footer"], offline: !!model.offline, readOnly: !!model.readOnly });
    const discards = discardsOf(noun, model.discardDrafts === true, selection, entryById);
    const singleDiscard = discards.ids.length === 1 && `row:${discards.ids[0]}:discard`;
    const discardState = controlFor(operations, { kind: "discard", scope: "note", entities: expandEntities(discards.ids, groupMembers), targets: singleDiscard ? ["footer:discard", singleDiscard] : ["footer:discard"], offline: !!model.offline, readOnly: !!model.readOnly });
    return (
      <div className="sp-footer" data-testid="sp-footer">
        <div className="sp-footer-buttons">
          <DoBtn className={cx("sp-btn", !(kind === "publish" && publishQuotaExhausted) && "sp-primary")} doing={footerState.label ?? doingFor(ctx, "footer", singleTarget)} disabled={footerState.disabled} onPress={() => (kind === "submit" ? void submitFlow() : act({ type: kind, ids }))}>
            {say(label)}
          </DoBtn>
        </div>
        {discards.count > 0 ? (
          <DoBtn className="sp-link sp-discard" doing={discardState.label ?? doingFor(ctx, "footer:discard", singleDiscard)} disabled={discardState.disabled} onPress={() => act({ type: "discard", ids: discards.ids, ...(discards.hasExcludedOpen ? { hasExcludedOpen: true } : {}) })}>
            {say(noun === "note" ? statusDiscard(discards.count, noun, discards.hasExcludedOpen) : statusDiscardDrafts(discards.count, discards.hasExcludedOpen))}
          </DoBtn>
        ) : null}
      </div>
    );
  })();

  const renderEntry = (entry: Entry, laneChip: Lane) => {
    const id = entry.item.id;
    const ownKind = checkables.get(id)?.kind;
    const otherKind = kind !== null && ownKind !== undefined && ownKind !== kind ? kind : null;
    const dimCount = otherKind !== null ? checked.size : 0;
    const props = {
      entry,
      ctx,
      lane: laneChip,
      isChecked: shown.has(id),
      otherKind,
      dimCount,
      flashing: flash.has(id),
      menuOpen: openMenuId === id,
    };
    return entry.item.kind === "group" ? <GroupCard key={id} {...props} /> : <Row key={id} {...props} />;
  };

  const rowsOf = (entries: readonly Entry[], key: string, laneChip: Lane, held = true) => {
    const takeIn = held ? stableOrder.takeIn : (mine: readonly Entry[]) => stableOrder.takeIn([...mine, ...layout.all.filter((entry) => !mine.includes(entry))]);
    const ordered = stabilizeEntries(entries, stableOrder.lockedOrder, stableOrder.lockedKnown);
    const drawn = ordered.slice(0, shownLimits[key] ?? DRAW_LIMIT);
    const rest = ordered.length - drawn.length;
    return (
      <ul className="sp-rows" {...(held ? stableOrder.bind(ordered) : {})}>
        <NewRowsPill entries={entries} order={stableOrder.lockedOrder} known={stableOrder.lockedKnown} takeIn={takeIn} />
        {drawn.map((entry) => renderEntry(entry, laneChip))}
        {rest > 0 ? (
          <li className="sp-more-row">
            <button type="button" className="sp-link sp-show-more" onClick={() => setShownLimits((prev) => ({ ...prev, [key]: (prev[key] ?? DRAW_LIMIT) + SHOW_MORE_STEP }))}>
              {say(statusShowMore(rest))}
            </button>
          </li>
        ) : null}
      </ul>
    );
  };

  const chipRowRef = useSidewaysWheel();
  const chips: { key: StatusChipKey; label: string; count?: number }[] = [
    { key: "all", label: STATUS_CHIPS.all },
    ...(wholeLayout.live.length > 0 || chip === "live" ? [{ key: "live" as const, label: STATUS_CHIPS.live, count: wholeLayout.live.length }] : []),
    ...CHIP_LANES.flatMap((lane) => (layout.counts[lane] > 0 ? [{ key: lane, label: laneWord(lane), count: layout.counts[lane] }] : [])),
  ];

  const onListKey = (event: { key: string; shiftKey: boolean; target: EventTarget | null; preventDefault: () => void }) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== " ") return;
    const target = event.target as HTMLElement | null;
    const li = target?.closest?.<HTMLElement>("li[data-row-id]");
    if (!target || !li || !listRef.current) return;
    const id = li.getAttribute("data-row-id") ?? "";
    if (event.key === " ") {
      if (target.tagName === "INPUT" || !checkables.has(id)) return;
      event.preventDefault();
      toggle(id, event.shiftKey);
      return;
    }
    const rows = Array.from(listRef.current.querySelectorAll<HTMLElement>("li[data-row-id]"));
    const next = rows[rows.indexOf(li) + (event.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    if (event.shiftKey) {
      const more = new Set(checked);
      const step = kind ?? checkables.get(id)?.kind;
      for (const one of [id, next.getAttribute("data-row-id") ?? ""]) if (checkables.get(one)?.kind === step) more.add(one);
      lastChecked.current = next.getAttribute("data-row-id");
      if (!wait) setChecked(more);
    }
    (next.querySelector<HTMLElement>(".sp-check") ?? next.querySelector<HTMLElement>(".sp-name-link, .sp-name"))?.focus();
  };

  const foldRows =
    model.folds && model.folds.length > 0 && foldsOnScreen(model, layout, singleOpen, chip) ? (
      <div className="sp-folds">
        {model.folds.map((fold) => (
          <FoldRow key={fold.id} fold={fold} ctx={ctx} />
        ))}
      </div>
    ) : null;

  const allRows = () => {
    if (!model.foldsAboveTeammates) {
      return (
        <>
          <section className="sp-section" aria-label={say(STATUS_CHIPS.all)}>
            {rowsOf(layout.all, "all", "none")}
          </section>
          {foldRows}
        </>
      );
    }
    const own = layout.all.filter((entry) => !isTheirs(entry));
    const theirs = layout.all.filter(isTheirs);
    return (
      <section className="sp-section" aria-label={say(STATUS_CHIPS.all)} {...stableOrder.bind(stabilizeEntries(layout.all, stableOrder.lockedOrder, stableOrder.lockedKnown))}>
        {own.length > 0 ? rowsOf(own, "all", "none", false) : null}
        {foldRows}
        {theirs.length > 0 ? rowsOf(theirs, "theirs", "none", false) : null}
      </section>
    );
  };

  const showCardReason = shouldShowCardReason(layout, hideList, model);
  const card = layout.pinned ? (
    <>
      <h3 className="sp-pinned-heading" data-testid="sp-pinned-heading">{say(statusPinnedHeading(layout.pinned.noun ?? noun))}</h3>
      <PinnedCard pinned={layout.pinned} ctx={ctx} quiet={quiet} hasMore={cardMenu.length > 0} showReason={showCardReason} onButton={onCardButton} onMore={onCardMore} root={rootRef} touch={coarse} line={cardLine} />
    </>
  ) : null;
  const showCard = cardOnly || model.loading || model.loadFailed || !layout.empty || Boolean(layout.pinned?.leftOut || layout.pinned?.remoteDeleted);
  const scopeHeading = layout.pinned && (layout.all.length > 0 || layout.live.length > 0) ? statusScopeHeading(model.scope, noun) : null;
  const retryState = controlFor(operations, { kind: "retry", scope: "action", entities: ["panel:retry"], targets: ["panel"], offline: !!model.offline, readOnly: false, readOnlyAllowed: true, offlineAllowed: model.unreachable === true });
  const retry = { off: retryState.disabled, press: () => act({ type: "retry" }) };
  const failed = (
    <div className="sp-state">
      <p>{say(STATUS_FAILED)}</p>
      <ActionBtn className="sp-btn" off={retryState.disabled} onPress={() => act({ type: "retry" })}>
        {say(STATUS_RETRY)}
      </ActionBtn>
    </div>
  );
  const openCommentsOf = (ids: readonly string[]): number =>
    ids.reduce((sum, id) => sum + ((layout.pinned?.id === id ? layout.pinned.openComments : layout.entries.find((entry) => entry.item.id === id)?.item.openComments) ?? 0), 0);
  const waitingReviews = visibleQuota?.waitingReviews ?? layout.counts.publish;
  const bandList: ReadonlyArray<Band> = [
    offlineBand(model, retry),
    githubBand(model, host),
    {
      key: "rate",
      shown: !model.offline && !!model.rateLimited,
      draw: (last) => (
        <div className={cx("sp-band sp-offline", last && "sp-band-last")} role="status" data-testid="sp-rate-limited">
          {model.rateLimited ? say(model.rateLimited) : model.rateLimited}
        </div>
      ),
    },
    copyingBand(model, host),
    {
      key: "notice",
      shown: !!notice,
      draw: (last) =>
        notice ? (
          <div className={cx("sp-band sp-notice", last && "sp-band-last")} role="status">
            <span>{say(statusBulkResult(notice.done, notice.did, notice.needs))}</span>
            <button type="button" className="sp-icon-button" aria-label={say(STATUS_LABELS.close)} onClick={() => setShutFor(notice)}>
              <CloseIcon />
            </button>
          </div>
        ) : null,
    },
    publishQuotaBand(visibleQuota, waitingReviews, quotaNow, host),
  ];
  const bands = bandsInOrder(bandList, (!!step && !model.readOnly) || (!hideList && footer !== null) || publishQuotaStripShows(visibleQuota, quotaNow));

  return (
    <ArrivalContext.Provider value={arrival}>
    <DoingLive words={liveWordsOf(model.doing, operations)} />
      <div ref={rootRef} className={cx("sp-root", coarse && "sp-coarse")} data-testid="sp-panel" aria-label={say(STATUS_TITLE)} aria-busy={running ? true : undefined}>
      <div className={cx("sp-list", bands.any && "sp-list-before-band")} ref={listRef} onKeyDown={onListKey}>
        {showCard && card ? card : cardLine}
        {cardOnly ? null : model.loading ? (
          <SkeletonRows slow={slow} retry={retry} />
        ) : model.loadFailed ? (
          !model.offline && model.rateLimited ? (
            <div className="sp-state">
              <ActionBtn className="sp-btn" off={retryState.disabled} onPress={() => act({ type: "retry" })}>
                {say(STATUS_RETRY)}
              </ActionBtn>
            </div>
          ) : (
            failed
          )
        ) : layout.empty ? (
          <>
            {layout.pinned?.leftOut || layout.pinned?.remoteDeleted ? null : <p className="sp-state">{say(STATUS_EMPTY)}</p>}
            {foldRows}
          </>
        ) : singleOpen ? null : (
          <>
            {scopeHeading ? (
              <>
                <hr className="sp-scope-divider" aria-hidden="true" />
                <h3 className="sp-scope-heading" data-testid="sp-scope-heading" title={say(scopeHeading)}>
                  {say(scopeHeading)}
                </h3>
              </>
            ) : null}
            {!model.hideChips && (chips.length > 1 || noun === "note") ? (
            <div ref={chipRowRef} className="sp-chip-row" role="group" aria-label={say(STATUS_TITLE)}>
              {chips.map((one) => {
                const active = chip === one.key;
                return (
                  <button key={one.key} type="button" className={cx("sp-chip-btn", active && "sp-chip-on")} aria-pressed={active} {...(model.countsIncomplete && one.count !== undefined && one.key !== "all" ? tips.bind(`chip:${one.key}`, { name: one.label, line: STATUS_COUNTS_LOADING }) : one.key === "live" || one.key === "approve" || one.key === "publish" || one.key === "drafts" ? tips.bind(`chip:${one.key}`, { name: one.label, line: STATUS_CHIP_TIPS[one.key] }) : one.key === "all" ? tips.bind("chip:all", STATUS_CONTROL_TIPS.all) : {})} onClick={() => pickChip(one.key)}>
                    {one.key === "live" ? <span className="sp-live-dot" aria-hidden="true" /> : null}
                    <span>{say(one.label)}</span>
                    {one.count !== undefined ? (
                      <>
                        {" "}
                        <span className="sp-chip-count">{model.countsIncomplete ? (heldCounts.current[one.key] ?? `${one.count}+`) : (heldCounts.current[one.key] = one.count)}</span>
                      </>
                    ) : null}
                  </button>
                );
              })}
            </div>
            ) : null}
            {model.readOnly && !layout.pinned ? <p className="sp-view-only">{say(STATUS_VIEW_ONLY)}</p> : null}
            {!model.readOnly && (checkables.size > 0 || held.size > 0) ? (
              <>
                <div className="sp-bar" data-testid="sp-bar">
                  <label
                    className={cx("sp-check-hit", selectAllWait && "sp-check-wait")}
                    onClick={(event) => {
                      if (event.target !== allBox.current) event.preventDefault();
                      if (selectAllWait) return;
                      setChecked(allChecked ? new Set() : new Set(ofStep));
                    }}
                  >
                    <input key={hasStepProvisional ? "loading" : "ready"} ref={allBox} type="checkbox" className="sp-check" aria-label={say(STATUS_LABELS.selectAll)} aria-disabled={selectAllWait ? "true" : undefined} checked={allChecked} onChange={() => undefined} />
                    <span className="sp-bar-count">{say(shown.size === 0 ? STATUS_SELECT_ALL : statusBarCount(held.size > 0 && selection.checked.length === 0 ? lastCount.current.documents : selection.documents, held.size > 0 && selection.checked.length === 0 ? lastCount.current.reviews : selection.reviews))}</span>
                  </label>
                  {groupButton ? (
                    groupButton.kind === "dim" ? (
                      <ActionBtn className="sp-link sp-bar-dim" off={model.grouping?.retry ? retryState.disabled : false} aria-disabled={model.grouping?.link || model.grouping?.retry ? undefined : "true"} data-sp-menu="bar" {...tips.bind("bar:group", dimGroup)} onPress={(anchor) => (model.grouping?.retry ? act({ type: "retry" }) : tips.toggle(anchor, "bar:group", dimGroup))}>
                        {say(groupButton.label)}
                      </ActionBtn>
                    ) : (
                      <DoBtn
                        className="sp-btn"
                        doing={doingFor(ctx, "bar") ?? controlFor(operations, { kind: groupButton.kind === "add" || groupButton.kind === "menu" ? "group-add" : "group-create", scope: "group", entities: expandEntities(selection.checked.map((one) => one.id), groupMembers), targets: ["bar"], offline: !!model.offline, readOnly: !!model.readOnly }).label}
                        disabled={controlFor(operations, { kind: groupButton.kind === "add" || groupButton.kind === "menu" ? "group-add" : "group-create", scope: "group", entities: expandEntities(selection.checked.map((one) => one.id), groupMembers), targets: ["bar"], offline: !!model.offline, readOnly: !!model.readOnly }).disabled}
                        aria-haspopup={groupButton.kind === "menu" ? "menu" : undefined}
                        data-sp-menu="bar"
                        {...tips.bind("bar:group", liveGroup)}
                        onPress={(anchor) => onGroupButton(anchor)}
                      >
                        {say(groupButton.label)}
                      </DoBtn>
                    )
                  ) : null}
                </div>
                {groupButton?.kind === "dim" && model.grouping?.retry ? (
                  <div className="sp-bar-note" role="status">
                    <span>{say(model.grouping.reason)}</span>
                    <ActionBtn className="sp-link" off={retryState.disabled} onPress={() => act({ type: "retry" })}>
                      {say(STATUS_RETRY)}
                    </ActionBtn>
                  </div>
                ) : null}
              </>
            ) : null}
            {chip === "all" ? allRows() : null}
            {chip === "live" ? (
              <section className="sp-section" aria-label={say(STATUS_CHIPS.live)}>
                {rowsOf(layout.live, "live", "none")}
              </section>
            ) : null}
            {stepChip ? (
              <section className="sp-section" aria-label={say(laneWord(chip))}>
                {rowsOf(layout.byLane[chip], `step:${chip}`, chip)}
              </section>
            ) : null}
          </>
        )}
      </div>
      {bands.nodes}
      {step && !model.readOnly ? (
        <SubmitStep
          ids={step.ids}
          reviewers={model.reviewers ?? []}
          documents={step.documents} groupName={step.groupName}
          openComments={openCommentsOf(step.ids)}
          ctx={layout.pinned?.noun && step.ids.length === 1 && step.ids[0] === layout.pinned.id ? { ...ctx, noun: layout.pinned.noun } : ctx}
          onBack={() => setStep(null)}
          onSubmit={() => {
            submittedIdsRef.current = new Set(step.ids);
            if (checkedRaw.size > 0 && coversChecked(submittedIdsRef.current)) pendingSubmitRef.current = true;
            act({ type: "submit", ids: step.ids, reviewers: (model.reviewers ?? []).map((one) => one.login) });
            holdStep();
          }}
        />
      ) : hideList ? null : (
        footer
      )}
      <PublishQuotaStrip quota={visibleQuota} now={quotaNow} tips={tips} host={host} />
      {tips.open && !menu && !dialog ? <TipCard tip={tips.open} id={tips.id} root={rootRef} onOpenUrl={host.openUrl} onClose={tips.hide} onPointerEnter={tips.holdOpen} onPointerLeave={tips.scheduleClose} /> : null}
      {menu ? <MenuPopover menu={menu} rootRef={rootRef} onClose={closeMenu} restoreFocus={tips.restoreFocus} /> : null}
      {dialog ? (
        <ConfirmDialog
          question={dialog.question}
          onChoose={(id) => {
            dialog.resolve(id);
            setDialog(null);
          }}
        />
      ) : null}
    </div>
    </ArrivalContext.Provider>
  );
}
