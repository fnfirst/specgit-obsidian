import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BUSY_WORDS,
  GITHUB_STATUS_COPY,
  GITHUB_STATUS_PAGE_URL,
  GROUP_CARD,
  STATUS_BAR,
  STATUS_CHIPS,
  STATUS_COUNTS_LOADING,
  STATUS_EMPTY,
  STATUS_FAILED,
  STATUS_HELD_REASONS,
  STATUS_LABELS,
  STATUS_NO_STEP,
  STATUS_OFFLINE,
  STATUS_RESOLVE,
  STATUS_RETRY,
  STATUS_ROW_MENU,
  STATUS_SLOW,
  STATUS_SELECT_ALL,
  STATUS_SEPARATE,
  STATUS_CHIP_TIPS,
  STATUS_CONTROL_TIPS,
  STATUS_TIPS,
  STATUS_TITLE,
  STATUS_VIEW_ONLY,
  githubStatusHeadline,
  githubStatusTone,
  statusBarCount,
  statusBulkResult,
  statusDiscard,
  statusCopying,
  statusScopeHeading,
  statusShowMore,
  statusApproveLabel,
  statusPublishLabel,
  statusSubmitLabel,
  type GithubStatusSnapshot,
  type StatusGroupMenuItem,
} from "../review-flow";
import { CloseIcon } from "./icons";
import { cardMenuItemsFor } from "./card-menu";
import { FoldRow } from "./folds";
import { DRAW_LIMIT, SHOW_MORE_STEP, asksBeforeSubmit, checkablesOf, foldsOnScreen, isSoleOpen, layoutOf, loginsOf, offeredFoldDrawn, selectionOf, type Checkable, type Entry } from "./logic";
import { ConfirmDialog, MenuPopover, placeMenu, type OpenMenu } from "./overlays";
import { PINNED_MENU_LABEL, PinnedCard, type CardButton } from "./pinned";
import { GroupCard, Row, groupMenuItems, groupMenuLabel, isViewOnlyGroupMenuItem, isViewOnlyRowMenuItem, memberMenuId, menuInOrder, rowMenuItems, rowMenuLabel } from "./rows";
import { usePause, useRowOpening, useSubmitHold } from "./pause";
import { boxesWait, buttonsOff, cx, savingNow, DoBtn, DoingLive, doingFor, type Ctx } from "./shared";
import { hasProvisionalInStep, reconcileChecked } from "./selection-settle";
import { NewRowsPill, stabilizeEntries, useStableListOrder } from "./stable-order";
import { SubmitStep } from "./submit-step";
import { TipCard, safeTipHref, useTips, type TipContent } from "./tips";
import type { CheckKind, ConfirmQuestion, Lane, PanelAction, PanelHost, PanelMenuItem, StatusChipKey, StatusGroupMember, StatusNotice, StatusPanelModel } from "./types";

export { cardMenuItemsFor };

const NOTICE_MS = 4000;
const FLASH_MS = 1000;
const AGE_TICK_MS = 60_000;

const laneWord = (lane: Exclude<Lane, "none">): string => STATUS_CHIPS[lane];
const CHIP_LANES = ["approve", "publish", "drafts"] as const;

function useCoarse(): boolean {
  const [coarse, setCoarse] = useState(false);
  useLayoutEffect(() => {
    const query = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(pointer: coarse)") : null;
    if (!query) return;
    const update = () => setCoarse(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return coarse;
}

export const SLOW_LOOK_MS = 8_000;

function SkeletonRows() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_LOOK_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <>
      {[0, 1, 2, 3].map((n) => (
        <div key={n} className="sp-skeleton" />
      ))}
      {slow ? (
        <p className="sp-state" role="status" data-testid="sp-slow">
          {STATUS_SLOW}
        </p>
      ) : null}
    </>
  );
}

function GithubStatusBand({ status, host }: { status: GithubStatusSnapshot | null | undefined; host: PanelHost }) {
  const surface = host.noun === "note" ? "obsidian" : "editor";
  const headline = githubStatusHeadline(status, surface);
  const tone = githubStatusTone(status);
  if (!status || !headline || tone === "none") return null;
  const href = safeTipHref(status.statusUrl) ?? GITHUB_STATUS_PAGE_URL;
  return (
    <div className={cx("sp-band", "sp-github-status", `sp-github-status-${tone}`)} role="status" aria-live="polite" data-testid="sp-github-status" data-tone={tone}>
      <span className="sp-github-status-text">{headline}</span>
      <a
        className="sp-github-status-link"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={
          host.openUrl
            ? (event) => {
                event.preventDefault();
                host.openUrl?.(href);
              }
            : undefined
        }
      >
        {GITHUB_STATUS_COPY.statusLinkLabel}
      </a>
    </div>
  );
}

function Skeleton({ model, host }: { model: StatusPanelModel; host: PanelHost }) {
  return (
    <div className="sp-root" aria-busy="true" data-testid="sp-panel">
      <GithubStatusBand status={model.githubStatus} host={host} />
      {model.copying ? (
        <div className="sp-band sp-hydrating" role="status" aria-live="polite" data-testid="sp-hydrating">
          {statusCopying(model.copying.done, model.copying.total, host.noun)}
        </div>
      ) : null}
      <div className="sp-list">
        <SkeletonRows />
      </div>
    </div>
  );
}

export function StatusPanel({ model, host }: { model: StatusPanelModel; host: PanelHost }) {
  if (model.loading && !model.pinned) return <Skeleton model={model} host={host} />;
  return <Loaded model={model} host={host} />;
}

function Loaded({ model, host }: { model: StatusPanelModel; host: PanelHost }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const noun = host.noun;
  const pointerCoarse = useCoarse();
  const coarse = pointerCoarse || host.touch === true;
  const tips = useTips(rootRef);
  const layout = useMemo(() => layoutOf(model), [model]);
  const opening = useRowOpening(layout.pinned?.id);
  const cardOnly = !!model.cardOnly;
  const soleOpen = isSoleOpen(layout, model.folds);
  const singleOpen = !model.loading && !model.loadFailed && soleOpen;
  const hideList = cardOnly || singleOpen;
  const [chipRaw, setChip] = useState<StatusChipKey>(() => model.start?.chip ?? "all");
  const chip: StatusChipKey =
    chipRaw === "all" || (chipRaw === "live" ? layout.live.length > 0 : layout.counts[chipRaw] > 0) ? chipRaw : "all";
  useEffect(() => {
    if (chip !== chipRaw) setChip("all");
  }, [chip, chipRaw]);
  const offerDrawn = offeredFoldDrawn(model, layout, singleOpen, chip);
  const offeredCount = model.folds?.find((fold) => fold.id === "offered")?.count ?? 0;
  const reportOffer = host.offeredFold;
  useEffect(() => { reportOffer?.(offerDrawn); }, [reportOffer, offerDrawn, offeredCount]);
  useEffect(() => () => reportOffer?.(false), [reportOffer]);
  const [checkedRaw, setCheckedRaw] = useState<ReadonlySet<string>>(() => new Set(model.checked));
  const [shownLimits, setShownLimits] = useState<Readonly<Record<string, number>>>({});
  const [step, setStep] = useState<{ ids: readonly string[]; documents: number } | null>(() => (model.start?.step ? { ids: [...model.checked], documents: model.checked.length } : null));
  const [menu, setMenu] = useState<(OpenMenu & { id: string }) | null>(null);
  const [dialog, setDialog] = useState<{ question: ConfirmQuestion; resolve: (id: string) => void } | null>(null);
  const [shutFor, setShutFor] = useState<StatusNotice | null>(null);
  const [flash, setFlash] = useState<ReadonlySet<string>>(() => new Set(model.start?.flash ?? []));
  const [ageNow, setAgeNow] = useState<number | null>(null);
  const flashHeld = (model.start?.flash?.length ?? 0) > 0;
  useEffect(() => {
    const timer = window.setInterval(() => setAgeNow(Date.now()), AGE_TICK_MS);
    return () => window.clearInterval(timer);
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
  const uniformKind = useMemo((): CheckKind | null => {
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
  }, [settling, partialFailure, checkedRaw, entryById, allCheckables]);
  const checked = useMemo(() => {
    if (hideList) return new Set<string>();
    if (uniformKind !== null) return new Set([...checkedRaw].filter((id) => checkables.get(id)?.kind === uniformKind));
    const prevKinds = checkedKindsRef.current;
    const valid = [...checkedRaw].filter((id) => {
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
  }, [hideList, uniformKind, checkedRaw, checkables, noticeIds]);
  const selection = useMemo(() => selectionOf(checkables, checked), [checkables, checked]);
  const order = useMemo(() => [...checkables.keys()], [checkables]);
  const kind = selection.checked[0]?.kind ?? null;
  const { onAction, onChecked } = model;
  const act = useCallback((action: PanelAction): void => { void opening.run(action, () => onAction(action)); }, [onAction, opening.run]);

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
    if (![...checkedRaw].some((id) => joinedIds.has(id))) return;
    const next = new Set([...checkedRaw].filter((id) => !joinedIds.has(id)));
    setCheckedRaw(next);
    if (touched.current) onChecked?.([...next]);
  }, [joinedIds, checkedRaw, onChecked]);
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
  const pickChip = useCallback(
    (key: StatusChipKey) => {
      setChip(key);
      const shown = checkablesOf(layout, key);
      const kept = [...checked].filter((id) => shown.has(id));
      if (kept.length !== checked.size) setChecked(new Set(kept));
    },
    [checked, layout, setChecked],
  );
  const wait = boxesWait({ doing: model.doing });
  const toggleRef = useRef<(id: string, shift?: boolean) => void>(() => undefined);
  toggleRef.current = (id: string, shift?: boolean) => {
    if (wait) return;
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
      if (host.openMenu) host.openMenu(items, anchor);
      else setMenu({ items, anchor, id, ...placeMenu(rootRef.current, anchor, items.length, items.some((item) => item.reason)) });
    },
    [host, tips],
  );

  const busy = !!model.busy || !!model.doing;
  const off = buttonsOff({ offline: !!model.offline, busy });
  const offRef = useRef(off);
  offRef.current = off;
  const nowRef = useRef({ offline: !!model.offline, busy, saving: savingNow({ doing: model.doing }) });
  nowRef.current = { offline: !!model.offline, busy, saving: savingNow({ doing: model.doing }) };
  const holdStep = useSubmitHold(model.doing, () => setStep(null));
  const pause = usePause(model.doing, model.failed);

  const runStepItem = useCallback(
    (item: string, id: string, documents: number, other: () => void) => {
      if (offRef.current) return;
      if (item === "submit-only") setStep({ ids: [id], documents });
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
        const own = rowMenuItems(row, { noun, readOnly: !!model.readOnly }).map((item): PanelMenuItem => {
          const mutating = !isViewOnlyRowMenuItem(item);
          return {
            label: rowMenuLabel(item),
            ...(off && mutating ? { disabled: true } : {}),
            run: () => {
              if (mutating && offRef.current) return;
              if (mutating) runStepItem(item, id, 1, () => act({ type: "row", id, action: item }));
              else act({ type: "row", id, action: item });
            },
          };
        });
        return menuInOrder([...openNoteItems(id), ...own]);
      }
      if (row?.kind === "group") {
        return groupMenuItems(row, { readOnly: !!model.readOnly }).map((item: StatusGroupMenuItem) => {
          const mutating = !isViewOnlyGroupMenuItem(item);
          return {
            label: groupMenuLabel(item, row.name),
            ...(off && mutating ? { disabled: true } : {}),
            run: () => {
              if (mutating && offRef.current) return;
              if (mutating) runStepItem(item, id, Math.max(1, row.members.length), () => act({ type: "group", id, action: item }));
              else act({ type: "group", id, action: item });
            },
          };
        });
      }
      return [];
    },
    [act, layout, model.readOnly, noun, off, runStepItem],
  );

  const stableOrder = useStableListOrder(chip, listRef);
  const resolveMember = useCallback(
    async (group: string, member: StatusGroupMember) => {
      if (offRef.current) return;
      const canBringIn = member.bringIn !== false;
      const choice = await ask({
        title: STATUS_RESOLVE.groupMember.title(member.name),
        choices: [
          ...(canBringIn ? [{ id: "bring-in", label: STATUS_RESOLVE.groupMember.bringIn, primary: true }] : []),
          { id: "take-out", label: STATUS_RESOLVE.groupMember.takeOut, ...(canBringIn ? {} : { primary: true }) },
        ],
      });
      if (offRef.current) return;
      if (choice === "bring-in") act({ type: "row", id: member.id, action: "bring-in" });
      else if (choice === "take-out") act({ type: "take-out", group, id: member.id });
    },
    [act, ask],
  );

  const openGroups = useMemo(() => new Set(model.start?.openGroups ?? []), [model.start?.openGroups]);
  const menuFor = useCallback((id: string, anchor: HTMLElement) => openMenu(itemsFor(id), anchor, id), [itemsFor, openMenu]);
  const openItems = useCallback((items: readonly PanelMenuItem[], anchor: HTMLElement, id: string) => openMenu(items, anchor, id), [openMenu]);
  const memberMenuFor = useCallback(
    (group: string, member: string, anchor: HTMLElement) => {
      if (model.readOnly) return openMenu([], anchor, memberMenuId(member));
      const foundGroup = layout.entries.find((entry) => entry.item.kind === "group" && entry.item.id === group)?.item;
      const foundMember = foundGroup?.kind === "group" ? foundGroup.members.find((one) => one.id === member) : undefined;
      const items: PanelMenuItem[] = [
        ...(foundMember?.bringIn === true
          ? [
              {
                label: STATUS_ROW_MENU["bring-in"],
                ...(off ? { disabled: true } : {}),
                run: () => {
                  if (offRef.current) return;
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
                ...(off ? { disabled: true } : {}),
                run: () => {
                  if (offRef.current) return;
                  act({ type: "take-out", group, id: member });
                },
              },
            ]),
      ];
      openMenu(items, anchor, memberMenuId(member));
    },
    [act, layout, model.readOnly, off, openMenu],
  );
  const runResolveMember = useCallback((group: string, member: StatusGroupMember) => void resolveMember(group, member), [resolveMember]);
  const readNow = useCallback(() => nowRef.current, []);
  const openMenuId = menu?.id ?? null;
  const ctx: Ctx = useMemo(
    () => ({
      noun,
      readOnly: !!model.readOnly,
      offline: !!model.offline,
      busy,
      doing: model.doing,
      pinnedId: layout.pinned?.id,
      ...(ageNow !== null ? { ageNow } : {}),
      chip,
      checkables,
      boxes: !model.readOnly && checkables.size > 0,
      flashHeld,
      openMenuId, openingId: opening.openingId, openGroups,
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
    [noun, model.readOnly, model.offline, busy, model.doing, layout.pinned?.id, ageNow, chip, checkables, flashHeld, openMenuId, opening.openingId, openGroups, toggle, tips, menuFor, openItems, openNoteItems, memberMenuFor, runResolveMember, act, readNow],
  );

  const things: readonly Checkable[] = selection.checked;
  const submitFlow = useCallback(async () => {
    if (offRef.current) return;
    if (asksBeforeSubmit(things)) {
      const count = things.length;
      const canGroup = !model.groupsOff && !model.grouping && selection.drafts.length >= 2 && selection.groups.length === 0;
      const choice = await ask({
        title: STATUS_SEPARATE.title(count),
        choices: [...(canGroup ? [{ id: "group", label: STATUS_SEPARATE.group }] : []), { id: "submit", label: STATUS_SEPARATE.submit(count), primary: true }],
      });
      if (offRef.current) return;
      if (choice === "group") {
        const ids = things.filter((one) => !one.isGroup).map((one) => one.id);
        const answer = await onAction({ type: "group-together", ids });
        if (answer && typeof answer.groupId === "string") setStep({ ids: [answer.groupId], documents: ids.length });
        return;
      }
      if (choice !== "submit") return;
    }
    setStep({ ids: things.map((one) => one.id), documents: selection.documents });
  }, [ask, model.groupsOff, model.grouping, onAction, selection.documents, selection.drafts.length, selection.groups.length, things]);

  const onCardButton = (button: CardButton) => {
    if (offRef.current) return;
    const id = layout.pinned?.id ?? "";
    if (button === "submit" || button === "add") setStep({ ids: [id], documents: 1 });
    else if (button === "approve") act({ type: "approve", ids: [id] });
    else if (button === "publish") act({ type: "publish", ids: [id] });
    else if (button === "propose") act({ type: "pinned", action: "propose" });
    else act({ type: "pinned", action: "ask-changes" });
  };

  const cardMenu = cardMenuItemsFor(
    layout,
    { noun, readOnly: !!model.readOnly, cardOnly, singleOpen, busy: off },
    {
      onPinned: (action) => {
        if (action === "discard" && offRef.current) return;
        act({ type: "pinned", action });
      },
      onRow: (id, action) => {
        if (!isViewOnlyRowMenuItem(action)) {
          if (offRef.current) return;
          runStepItem(action, id, 1, () => act({ type: "row", id, action }));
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

  const dimGroupReason =
    model.grouping?.reason ??
    (selection.groups.length > 1
      ? `Groups can't be joined. Check one group and the ${noun}s to add.`
      : selection.groups.length === 1
        ? `Check ${noun}s to add to ${selection.groups[0]!.name}.`
        : STATUS_BAR.groupReason(noun));
  const dimGroup: TipContent = { picture: "group", name: STATUS_BAR.group, line: STATUS_TIPS.groupTogether(noun), reason: dimGroupReason, ...(model.grouping?.link ? { link: model.grouping.link } : {}) };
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
        tips.openAt(anchor, start.tip, { picture: "join", name: logins.join(", "), line: STATUS_TIPS.live(logins.length) });
      }
      else if (anchor) anchor.click();
    }
    if (start.scroll && listRef.current) listRef.current.scrollTop = start.scroll;
  }, []);

  const stepChip = chip !== "all" && chip !== "live";
  const { singleKind, groupableDrafts } = useMemo(() => {
    let only: CheckKind | null | undefined;
    let draftCount = 0;
    for (const one of checkables.values()) {
      if (only === undefined) only = one.kind;
      else if (only !== one.kind) only = null;
      if (one.kind === "submit" && one.isDraft && !one.isGroup) draftCount += 1;
    }
    return { singleKind: only ?? null, groupableDrafts: draftCount };
  }, [checkables]);
  const activeStepKind = kind ?? singleKind;
  const ofStep = useMemo(() => [...checkables.values()].filter((one) => one.kind === (activeStepKind ?? one.kind)).map((one) => one.id), [checkables, activeStepKind]);
  const hasStepProvisional = useMemo(() => hasProvisionalInStep(layout, chip, activeStepKind), [layout, chip, activeStepKind]);
  const allChecked = ofStep.length > 0 && !hasStepProvisional && checked.size === ofStep.length;
  const someChecked = checked.size > 0 && !allChecked;
  const selectAllWait = wait || hasStepProvisional;
  const allBox = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (allBox.current) allBox.current.indeterminate = someChecked;
  });

  const groupButton = (() => {
    const { drafts, groups } = selection;
    if (model.groupsOff) return null;
    if (chip !== "drafts" && kind !== "submit" && checked.size > 0 && !(chip === "all" && singleKind === "submit" && groupableDrafts >= 2)) return null;
    if (model.grouping) return { kind: "dim" as const, label: STATUS_BAR.group, run: () => undefined };
    if (drafts.length >= 1 && groups.length === 1) {
      const target = groups[0]!;
      return { kind: "add" as const, label: STATUS_BAR.addTo(drafts.length, target.name), run: () => act({ type: "add-to-group", ids: drafts.map((one) => one.id), group: target.id }) };
    }
    if (drafts.length >= 1 && groups.length >= 2) return { kind: "menu" as const, label: STATUS_BAR.addToMenu(drafts.length), run: () => undefined };
    if (drafts.length >= 2 && groups.length === 0) {
      return { kind: "group" as const, label: selection.checked.length === drafts.length ? STATUS_BAR.group : STATUS_BAR.groupCount(drafts.length), run: () => act({ type: "group-together", ids: drafts.map((one) => one.id) }) };
    }
    return { kind: "dim" as const, label: STATUS_BAR.group, run: () => undefined };
  })();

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
    if (step) return null;
    if (model.readOnly) return null;
    if (!kind || selection.documents === 0) return null;
    const label = (kind === "approve" ? statusApproveLabel : kind === "publish" ? statusPublishLabel : statusSubmitLabel)(selection.documents, false, noun);
    const ids = selection.checked.map((one) => one.id);
    return (
      <div className="sp-footer" data-testid="sp-footer">
        <div className="sp-footer-buttons">
          <DoBtn className="sp-btn sp-primary" doing={doingFor(ctx, "footer", ids.length === 1 && `row:${ids[0]}:${kind}`)} disabled={buttonsOff(ctx)} onPress={() => (kind === "submit" ? void submitFlow() : act({ type: kind, ids }))}>
            {label}
          </DoBtn>
        </div>
        {noun === "note" && selection.discardCount > 0 ? (
          <button type="button" className="sp-link sp-discard" disabled={buttonsOff(ctx)} onClick={() => act({ type: "discard", ids: selection.discardable.map((one) => one.id) })}>
            {statusDiscard(selection.discardCount, noun)}
          </button>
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
      isChecked: checked.has(id),
      otherKind,
      dimCount,
      flashing: flash.has(id),
      menuOpen: openMenuId === id,
    };
    return entry.item.kind === "group" ? <GroupCard key={id} {...props} /> : <Row key={id} {...props} />;
  };

  const rowsOf = (entries: readonly Entry[], key: string, laneChip: Lane) => {
    const ordered = stabilizeEntries(entries, stableOrder.lockedOrder, stableOrder.lockedKnown);
    const drawn = ordered.slice(0, shownLimits[key] ?? DRAW_LIMIT);
    const rest = ordered.length - drawn.length;
    return (
      <ul className="sp-rows" {...stableOrder.bind(ordered)}>
        <NewRowsPill entries={entries} order={stableOrder.lockedOrder} known={stableOrder.lockedKnown} takeIn={stableOrder.takeIn} />
        {drawn.map((entry) => renderEntry(entry, laneChip))}
        {rest > 0 ? (
          <li className="sp-more-row">
            <button type="button" className="sp-link sp-show-more" onClick={() => setShownLimits((prev) => ({ ...prev, [key]: (prev[key] ?? DRAW_LIMIT) + SHOW_MORE_STEP }))}>
              {statusShowMore(rest)}
            </button>
          </li>
        ) : null}
      </ul>
    );
  };

  const chips: { key: StatusChipKey; label: string; count?: number }[] = [
    { key: "all", label: STATUS_CHIPS.all },
    ...(layout.live.length > 0 ? [{ key: "live" as const, label: STATUS_CHIPS.live, count: layout.live.length }] : []),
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

  const quiet = !hideList && checked.size > 0;
  const hasOpenRow = !hideList && !model.loading && !model.loadFailed && layout.all.some((entry) => entry.open && entry.item.kind === "doc");
  const routineOfflineReason =
    layout.pinned?.state === "offline" &&
    (layout.pinned.reason === STATUS_NO_STEP.offline.line || layout.pinned.reason === STATUS_HELD_REASONS.workingOffline);
  const showCardReason = !hasOpenRow && !routineOfflineReason;
  const card = layout.pinned ? <PinnedCard pinned={layout.pinned} ctx={ctx} quiet={quiet} hasMore={cardMenu.length > 0} showReason={showCardReason} onButton={onCardButton} onMore={onCardMore} /> : null;
  const scopeHeading = layout.pinned && (layout.all.length > 0 || layout.live.length > 0) ? statusScopeHeading(model.scope) : null;
  const failed = (
    <div className="sp-state">
      <p>{STATUS_FAILED}</p>
      <button type="button" className="sp-btn" onClick={() => act({ type: "retry" })}>
        {STATUS_RETRY}
      </button>
    </div>
  );
  const openCommentsOf = (ids: readonly string[]): number =>
    ids.reduce((sum, id) => sum + ((layout.pinned?.id === id ? layout.pinned.openComments : layout.entries.find((entry) => entry.item.id === id)?.item.openComments) ?? 0), 0);

  return (
    <>
    <DoingLive words={model.doing?.words} />
      <div ref={rootRef} className={cx("sp-root", coarse && "sp-coarse")} data-testid="sp-panel" aria-label={STATUS_TITLE} aria-busy={busy || model.loading ? true : undefined} {...pause.rootProps}>
      {model.offline ? (
        <div className="sp-band sp-offline" role="status">
          {STATUS_OFFLINE}
        </div>
      ) : null}
      <GithubStatusBand status={model.githubStatus} host={host} />
      {!model.offline && model.rateLimited ? (
        <div className="sp-band sp-offline" role="status" data-testid="sp-rate-limited">
          {model.rateLimited}
        </div>
      ) : null}
      {model.copying ? (
        <div className="sp-band sp-hydrating" role="status" aria-live="polite" data-testid="sp-hydrating">
          {statusCopying(model.copying.done, model.copying.total, noun)}
        </div>
      ) : null}
      {notice ? (
        <div className="sp-band sp-notice" role="status">
          <span>{statusBulkResult(notice.done, notice.did, notice.needs)}</span>
          <button type="button" className="sp-icon-button" aria-label={STATUS_LABELS.close} onClick={() => setShutFor(notice)}>
            <CloseIcon />
          </button>
        </div>
      ) : null}
      <div className="sp-list" ref={listRef} onKeyDown={onListKey}>
        {cardOnly ? (
          card
        ) : model.loading ? (
          <>
            {card}
            <SkeletonRows />
          </>
        ) : model.loadFailed ? (
          <>
            {card}
            {!model.offline && model.rateLimited ? (
              <div className="sp-state">
                <button type="button" className="sp-btn" onClick={() => act({ type: "retry" })}>
                  {STATUS_RETRY}
                </button>
              </div>
            ) : (
              failed
            )}
          </>
        ) : layout.empty ? (
          <>
            {layout.pinned?.leftOut ? card : <p className="sp-state">{STATUS_EMPTY}</p>}
            {foldRows}
          </>
        ) : singleOpen ? (
          card
        ) : (
          <>
            {card}
            {scopeHeading ? (
              <h3 className="sp-scope-heading" data-testid="sp-scope-heading" title={scopeHeading}>
                {scopeHeading}
              </h3>
            ) : null}
            {chips.length > 1 ? (
            <div className="sp-chip-row" role="group" aria-label={STATUS_TITLE}>
              {chips.map((one) => {
                const active = chip === one.key;
                return (
                  <button key={one.key} type="button" className={cx("sp-chip-btn", active && "sp-chip-on")} aria-pressed={active} {...(model.countsIncomplete && one.count !== undefined && one.key !== "all" ? tips.bind(`chip:${one.key}`, { name: one.label, line: STATUS_COUNTS_LOADING }) : one.key === "live" || one.key === "approve" || one.key === "publish" || one.key === "drafts" ? tips.bind(`chip:${one.key}`, { name: one.label, line: STATUS_CHIP_TIPS[one.key] }) : one.key === "all" ? tips.bind("chip:all", STATUS_CONTROL_TIPS.all) : {})} onClick={() => pickChip(one.key)}>
                    {one.key === "live" ? <span className="sp-live-dot" aria-hidden="true" /> : null}
                    <span>{one.label}</span>
                    {one.count !== undefined ? (
                      <>
                        {" "}
                        <span className="sp-chip-count">{model.countsIncomplete ? `${one.count}+` : one.count}</span>
                      </>
                    ) : null}
                  </button>
                );
              })}
            </div>
            ) : null}
            {model.readOnly && !layout.pinned ? <p className="sp-view-only">{STATUS_VIEW_ONLY}</p> : null}
            {!model.readOnly && checkables.size > 0 ? (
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
                    <input key={hasStepProvisional ? "loading" : "ready"} ref={allBox} type="checkbox" className="sp-check" aria-label={STATUS_LABELS.selectAll} aria-disabled={selectAllWait ? "true" : undefined} checked={allChecked} onChange={() => undefined} />
                    <span className="sp-bar-count">{checked.size === 0 ? STATUS_SELECT_ALL : statusBarCount(selection.documents, selection.reviews)}</span>
                  </label>
                  {groupButton ? (
                    groupButton.kind === "dim" ? (
                      <button type="button" className="sp-link sp-bar-dim" aria-disabled="true" data-sp-menu="bar" {...tips.bind("bar:group", dimGroup)} onClick={(event) => (model.grouping?.retry ? act({ type: "retry" }) : tips.toggle(event.currentTarget, "bar:group", dimGroup))}>
                        {groupButton.label}
                      </button>
                    ) : (
                      <DoBtn
                        className="sp-btn"
                        doing={doingFor(ctx, "bar")}
                        aria-disabled={buttonsOff(ctx) ? "true" : undefined}
                        aria-haspopup={groupButton.kind === "menu" ? "menu" : undefined}
                        data-sp-menu="bar"
                        {...tips.bind("bar:group", liveGroup)}
                        onPress={(anchor) => (buttonsOff(ctx) ? undefined : onGroupButton(anchor))}
                      >
                        {groupButton.label}
                      </DoBtn>
                    )
                  ) : null}
                </div>
                {groupButton?.kind === "dim" && model.grouping?.retry ? (
                  <div className="sp-bar-note" role="status">
                    <span>{model.grouping.reason}</span>
                    <button type="button" className="sp-link" onClick={() => act({ type: "retry" })}>
                      {STATUS_RETRY}
                    </button>
                  </div>
                ) : null}
              </>
            ) : null}
            {chip === "all" ? (
              <>
                <section className="sp-section" aria-label={STATUS_CHIPS.all}>
                  {rowsOf(layout.all, "all", "none")}
                </section>
                {foldRows}
              </>
            ) : null}
            {chip === "live" ? (
              <section className="sp-section" aria-label={STATUS_CHIPS.live}>
                {rowsOf(layout.live, "live", "none")}
              </section>
            ) : null}
            {stepChip ? (
              <section className="sp-section" aria-label={laneWord(chip)}>
                {rowsOf(layout.byLane[chip], `step:${chip}`, chip)}
              </section>
            ) : null}
          </>
        )}
      </div>
      {step && !model.readOnly ? (
        <SubmitStep
          ids={step.ids}
          reviewers={model.reviewers ?? []}
          documents={step.documents}
          openComments={openCommentsOf(step.ids)}
          ctx={ctx}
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
      {tips.open && !menu && !dialog ? <TipCard tip={tips.open} id={tips.id} root={rootRef} onOpenUrl={host.openUrl} onPointerEnter={tips.holdOpen} onPointerLeave={tips.scheduleClose} /> : null}
      {menu ? <MenuPopover menu={menu} onClose={() => setMenu(null)} restoreFocus={tips.restoreFocus} /> : null}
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
    </>
  );
}
