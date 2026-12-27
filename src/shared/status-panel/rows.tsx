import { memo, useEffect, useId, useRef, useState } from "react";
import {
  cameFromWords,
  GROUP_BUSY_WORDS,
  GROUP_CARD,
  openRenamedWords,
  renamedToWords,
  STATUS_CARD,
  STATUS_DRAFT_END,
  STATUS_GROUP_MEMBER_DELETED,
  STATUS_GROUP_MENU,
  STATUS_HELD_REASONS,
  STATUS_LABELS,
  STATUS_NO_STEP,
  STATUS_ROW_BUTTONS,
  STATUS_PILL_WORDS,
  STATUS_ROW_MENU,
  STATUS_TIPS,
  statusClipReason,
  statusGroupCount,
  statusGroupMark,
  statusGroupMembersDeleted,
  statusGroupSubmit,
  statusPillMenuLabel,
  statusShowMore,
  statusStepLabel,
  statusWho,
  type StatusDraftEnd,
  type StatusPillState,
  type StatusStepButton,
  timeAgo,
  type StatusGroupMenuItem,
  type StatusRowMenuItem,
  type OperationKind,
} from "../review-flow";
import { controlFor, entityBlocked, entityLabelOf } from "./command-state";
import { BringInButton } from "./folds";
import { ChevronIcon } from "./icons";
import { inNote } from "./doing";
import { useSay } from "./say";
import { ActionBtn, authorOf, boxesWait, Check, cx, Edge, Faces, LiveWho, MoreButton, noteDoing, Pill, pillTip, savingNow, StepPill, stepMenu, type Ctx, type PillStep } from "./shared";
import { DRAW_LIMIT, pillRepeatsChip, shownPeopleOf, type Entry, type Layout, type Selection } from "./logic";
import type { CheckKind, GroupAction, Lane, PanelAction, StatusDoc, StatusGroup, StatusGroupMember, StatusItem, StatusPanelModel, StatusRowButton } from "./types";

const ROW_MENU_ORDER: readonly StatusRowMenuItem[] = ["open", "bring-back", "show-changes", "see-github", "see-difference", "submit-only", "publish-only", "delete-everyone", "add-reviewer", "move-back", "discard", "stop-review", "view-on-github", "bring-in"];
const VIEW_ONLY_MENU: readonly StatusRowMenuItem[] = ["open", "show-changes", "see-github", "see-difference", "view-on-github"];

function menuFor(doc: StatusDoc): readonly StatusRowMenuItem[] {
  if (doc.deletedHere) return ["bring-back", ...(doc.check ? (["delete-everyone"] as const) : [])];
  if (doc.state === "held" && doc.button === "open-web") {
    return ["open", ...(doc.hasReview && !doc.teammate && !doc.noStopReview ? (["stop-review"] as const) : []), "view-on-github"];
  }
  const withReview: readonly StatusRowMenuItem[] = doc.hasReview ? [...(doc.noStopReview ? [] : (["stop-review"] as const)), "view-on-github"] : [];
  if (doc.teammate) return ["open", ...(doc.bringIn ? (["bring-in"] as const) : []), ...(doc.hasReview ? (["view-on-github"] as const) : [])];
  if (doc.asksYou) return ["open", "show-changes", "view-on-github"];
  if (doc.propose) return ["open", "show-changes", ...withReview];
  return [...COMPARISONS, ...ownMenu(doc, withReview), ...(doc.bringIn ? (["bring-in"] as const) : [])];
}

const COMPARISONS: readonly StatusRowMenuItem[] = ["see-github", "see-difference"];

function ownMenu(doc: StatusDoc, withReview: readonly StatusRowMenuItem[]): readonly StatusRowMenuItem[] {
  switch (doc.state) {
    case "in-review":
    case "changes-requested":
      return ["open", "show-changes", "add-reviewer", "move-back", "discard", "stop-review", "view-on-github"];
    case "out-of-date":
      return doc.draft
        ? ["open", "show-changes", ...(doc.check === "submit" ? (["submit-only"] as const) : []), "discard", ...withReview]
        : ["open", "show-changes", "add-reviewer", "move-back", "discard", "stop-review", "view-on-github"];
    case "ready":
      return ["open", "show-changes", "publish-only", "add-reviewer", "move-back", "discard", "stop-review", "view-on-github"];
    case "draft":
    case "edited":
      return ["open", "show-changes", ...(doc.check === "submit" ? (["submit-only"] as const) : []), "discard", ...withReview];
    case "changed-in-both":
      return ["open", "show-changes", "discard", ...withReview];
    case "held":
      return ["open", "show-changes", ...(doc.check === "submit" ? (["submit-only"] as const) : []), "discard", ...withReview];
    case "offline":
      return ["open", "show-changes", "discard", ...withReview];
    case "deleted":
      return [...(doc.check === "publish" ? (["publish-only"] as const) : []), "discard", ...(doc.hasReview ? (["view-on-github"] as const) : [])];
    default:
      return ["open"];
  }
}

export function rowMenuItems(doc: StatusDoc, ctx: Pick<Ctx, "noun" | "readOnly">): StatusRowMenuItem[] {
  const given = menuFor(doc);
  return ROW_MENU_ORDER.filter((item) => {
    if (!given.includes(item)) return false;
    if (doc.renamedTo && (item === "submit-only" || item === "publish-only")) return false;
    if (item === "discard" && !(ctx.noun === "note" && doc.hasChanges && !doc.noDiscard)) return false;
    if (item === "see-github" && !doc.views?.includes("github")) return false;
    if (item === "see-difference" && !doc.views?.includes("difference")) return false;
    if (ctx.readOnly && !VIEW_ONLY_MENU.includes(item)) return false;
    return true;
  });
}

const OPEN_NOTE_MENU_LABELS: readonly string[] = [
  STATUS_ROW_MENU.open,
  STATUS_CARD.openInSpecgit,
  STATUS_CARD.copyLink,
  ...ROW_MENU_ORDER.slice(1).flatMap((item) =>
    item === "stop-review"
      ? Object.values(STATUS_DRAFT_END).flatMap((words) => [words.one, words.group, ...("review" in words && words.review ? [words.review] : [])])
      : [STATUS_ROW_MENU[item]],
  ),
];

export function menuInOrder<T extends { label: string }>(items: readonly T[]): T[] {
  const place = (item: T): number => {
    const at = OPEN_NOTE_MENU_LABELS.indexOf(item.label);
    return at < 0 ? OPEN_NOTE_MENU_LABELS.length : at;
  };
  return items.map((item, index) => ({ item, index })).sort((a, b) => place(a.item) - place(b.item) || a.index - b.index).map((one) => one.item);
}

export const menuIsWorthDrawing = (items: readonly StatusRowMenuItem[]): boolean => items.some((item) => item !== "open");

const isActiveReviewState = (state?: StatusPillState): boolean => state === "in-review" || state === "changes-requested";

export const rowMenuLabel = (item: StatusRowMenuItem, draftEnd: StatusDraftEnd = STATUS_DRAFT_END.web, state?: StatusPillState): string =>
  item === "stop-review" ? (isActiveReviewState(state) && draftEnd.review ? draftEnd.review : draftEnd.one) : STATUS_ROW_MENU[item === "publish-only" && state === "deleted" ? "delete-everyone" : item];

export function groupMenuItems(group: Pick<StatusGroup, "state" | "hasReview" | "draft" | "check">, ctx: Pick<Ctx, "readOnly">): StatusGroupMenuItem[] {
  if (ctx.readOnly) return group.hasReview ? ["view-on-github"] : [];
  const withReview: StatusGroupMenuItem[] = group.hasReview ? ["stop-review", "view-on-github"] : [];
  const wanted: StatusGroupMenuItem[] = ["rename"];
  if (group.state !== "held") wanted.push("ungroup");
  switch (group.state) {
    case "draft":
      wanted.push("submit-only", ...withReview);
      break;
    case "ready":
      wanted.push("publish-only", "add-reviewer", "move-back", "stop-review", "view-on-github");
      break;
    case "in-review":
    case "changes-requested":
      if (group.check === "publish") wanted.push("publish-only");
      wanted.push("add-reviewer", "move-back", "stop-review", "view-on-github");
      break;
    case "out-of-date":
      wanted.push(...(group.draft ? withReview : (["add-reviewer", "move-back", "stop-review", "view-on-github"] as const)));
      break;
    default:
      wanted.push(...withReview);
  }
  return (Object.keys(STATUS_GROUP_MENU) as StatusGroupMenuItem[]).filter((item) => wanted.includes(item));
}
function canDiscardDraft(item: StatusItem | undefined): boolean {
  if (!item) return false;
  return item.kind === "group" ? groupMenuItems(item, { readOnly: false }).includes("stop-review") : rowMenuItems(item, { noun: "document", readOnly: false }).includes("stop-review");
}
export function discardsOf(
  noun: Ctx["noun"],
  offered: boolean,
  selection: Selection,
  entries: ReadonlyMap<string, Entry>,
): { ids: string[]; count: number; hasExcludedOpen: boolean } {
  const eligible =
    noun === "note"
      ? selection.discardable
      : offered
        ? selection.checked.filter((one) => canDiscardDraft(entries.get(one.id)?.item))
        : [];
  const picked = eligible.filter((one) => !one.isOpen);
  return {
    ids: picked.map((one) => one.id),
    count: picked.reduce((sum, one) => sum + one.documents, 0),
    hasExcludedOpen: eligible.some((one) => one.isOpen),
  };
}
export const memberMenuId = (member: string): string => `member:${member}`;
export const groupMenuLabel = (item: StatusGroupMenuItem, name?: string, draftEnd: StatusDraftEnd = STATUS_DRAFT_END.web, state?: StatusPillState): string =>
  item === "submit-only" && name ? statusGroupSubmit(name) : item === "stop-review" ? (isActiveReviewState(state) && draftEnd.review ? draftEnd.review : draftEnd.group) : STATUS_GROUP_MENU[item];
export const isViewOnlyRowMenuItem = (item: StatusRowMenuItem): boolean => VIEW_ONLY_MENU.includes(item);
export const isViewOnlyGroupMenuItem = (item: StatusGroupMenuItem): boolean => item === "view-on-github";
export const isCautionRowMenuItem = (item: StatusRowMenuItem, state?: StatusPillState): boolean =>
  item === "stop-review" || item === "discard" || item === "delete-everyone" || (item === "publish-only" && state === "deleted");
export const isCautionGroupMenuItem = (item: StatusGroupMenuItem): boolean => item === "stop-review" || item === "ungroup";

const isGroupButton = (button: StatusRowButton): button is GroupAction & StatusRowButton => button === "choose" || button === "catch-up" || button === "open-web";

interface StepOf {
  button: StatusRowButton;
  id: string;
  ctx: Ctx;
  group?: boolean;
  ending?: boolean;
  settle?: boolean;
  checking?: boolean;
}

const stepAction = ({ button, id, group, settle }: StepOf): PanelAction => (group && isGroupButton(button) ? { type: "group", id, action: button, ...(settle && button === "choose" ? { settle: true as const } : {}) } : { type: "row", id, action: button });

const stepKindOf = (button: StatusRowButton, group?: boolean, ending?: boolean, settle?: boolean): OperationKind => {
  if (group && ending && button === "choose") return "group-stop";
  if (group && (button === "catch-up" || (button === "choose" && settle))) return "group-settle";
  if (group && button === "choose") return "group-resolve";
  switch (button) {
    case "save-now":
      return "save";
    case "catch-up":
      return "catch-up";
    case "choose":
      return "choose";
    case "resolve":
      return "resolve";
    case "resume-sync":
    case "join":
      return "connect-live";
    case "publish":
      return "publish";
    default:
      return "custom";
  }
};

const stepOff = ({ button, id, ctx, group, ending, settle, checking }: StepOf, live = false): boolean => {
  if (checking === true) return true;
  const now = live ? ctx.now() : { offline: ctx.offline, busy: ctx.busy, operations: ctx.operations, saving: savingNow(ctx) };
  const entities = group ? [id, ...(ctx.groupMembers.get(id) ?? [])] : [id];
  return controlFor(now.operations, {
    kind: stepKindOf(button, group, ending, settle),
    scope: group ? "group" : "note",
    entities,
    offline: now.offline,
    readOnly: ctx.readOnly,
  }).disabled;
};

function pillStep(of: StepOf, name: string, word: string, reason: string | null | undefined, who: readonly string[]): PillStep {
  const off = stepOff(of);
  const label = of.checking ? GROUP_BUSY_WORDS.check : statusStepLabel(of.button as StatusStepButton, name, statusWho(who));
  const menuId = `${of.id}:step`;
  return {
    menuId,
    label: statusPillMenuLabel(word, name),
    items: stepMenu(of.button === "join" ? STATUS_TIPS.join : reason, {
      key: `step:${of.button}`,
      label,
      ...(off ? { disabled: true } : {}),
      run: () => {
        if (stepOff(of, true)) return;
        of.ctx.act(stepAction(of));
      },
    }),
  };
}

export function RowButton({ button, id, ctx, group, ending, settle, checking }: { button: StatusRowButton; id: string; ctx: Ctx; group?: boolean; ending?: boolean; settle?: boolean; checking?: boolean }) {
  const label = checking ? GROUP_BUSY_WORDS.check : STATUS_ROW_BUTTONS[button];
  const tip = button === "join" ? { picture: "join" as const, name: label, line: STATUS_TIPS.join } : null;
  const key = `${id}:button:${button}`;
  const of: StepOf = { button, id, ctx, ...(group ? { group } : {}), ...(ending ? { ending } : {}), ...(settle ? { settle } : {}), ...(checking ? { checking } : {}) };
  const say = useSay();
  return (
    <ActionBtn className="sp-btn sp-row-button" off={stepOff(of)} {...(tip ? ctx.tips.bind(key, tip) : {})} onPress={() => (stepOff(of, true) ? undefined : ctx.act(stepAction(of)))}>
      {say(label)}
    </ActionBtn>
  );
}

const flashClass = (flashing: boolean, flashHeld: boolean): string | false => flashing && (flashHeld ? "sp-flash sp-flash-hold" : "sp-flash");

function Name({ doc, ctx, opening }: { doc: StatusDoc; ctx: Ctx; opening: boolean }) {
  const was = doc.renamedFrom ? ctx.tips.bind(`${doc.id}:name`, { picture: "changes", name: doc.name, ownName: true, line: STATUS_TIPS.wasNamed(doc.renamedFrom) }) : {};
  const button = (
    <ActionBtn className="sp-name sp-name-link" aria-busy={opening ? true : undefined} title={doc.renamedFrom ? undefined : doc.folder ? `${doc.folder}/${doc.name}` : doc.name} {...was} onPress={() => ctx.act({ type: "row", id: doc.id, action: doc.deletedHere && !ctx.readOnly ? "bring-back" : "open" })}>
      {doc.name}
    </ActionBtn>
  );
  if (!doc.folder) return button;
  return (
    <span className="sp-name-group" title={doc.renamedFrom ? undefined : `${doc.folder}/${doc.name}`}>
      {button}
      <span className="sp-folder">{doc.folder}/</span>
    </span>
  );
}

const FIX_BUTTONS: readonly StatusRowButton[] = ["join", "catch-up", "choose", "open-web", "resolve", "save-now", "resume-sync", "rename"];

const keepsReasonWithStep = (doc: Pick<StatusDoc, "button" | "state">): boolean =>
  doc.button === "rename" || (doc.button === "open-web" && doc.state === "held");

function docRowShowsReason(doc: Pick<StatusDoc, "button" | "state" | "reason" | "renamedTo">, readOnly: boolean): boolean {
  if (doc.renamedTo) return true;
  const hasStep = !readOnly && !keepsReasonWithStep(doc) && Boolean(doc.button && FIX_BUTTONS.includes(doc.button) && doc.state);
  return !hasStep && Boolean(doc.reason);
}

export function shouldShowCardReason(
  layout: Pick<Layout, "pinned" | "all">,
  hideList: boolean,
  model: Pick<StatusPanelModel, "loading" | "loadFailed" | "readOnly">,
): boolean {
  const openDocEntry =
    !hideList && !model.loading && !model.loadFailed
      ? layout.all.find((entry): entry is Entry & { item: StatusDoc } => entry.open && entry.item.kind === "doc")
      : undefined;
  const openRowShowsReason = openDocEntry !== undefined && !keepsReasonWithStep(openDocEntry.item) && docRowShowsReason(openDocEntry.item, Boolean(model.readOnly));
  const routineOfflineReason =
    layout.pinned?.state === "offline" &&
    (layout.pinned.reason === STATUS_NO_STEP.offline.line || layout.pinned.reason === STATUS_HELD_REASONS.workingOffline);
  return !openRowShowsReason && !routineOfflineReason;
}

interface RowProps {
  entry: Entry;
  ctx: Ctx;
  lane: Lane;
  isChecked: boolean;
  otherKind: CheckKind | null;
  dimCount: number;
  flashing: boolean;
  menuOpen?: boolean;
}

export const Row = memo(function Row({ entry, ctx, lane, isChecked, otherKind, dimCount, flashing, menuOpen = false }: RowProps) {
  const doc = entry.item as StatusDoc;
  const say = useSay();
  const menu = rowMenuItems(doc, ctx);
  const doing = noteDoing(ctx, doc.id);
  const rowBlocked = entityBlocked(ctx.operations, [doc.id], false, false);
  const more = menuIsWorthDrawing(menu) || (ctx.openNoteItems?.(doc.id).length ?? 0) > 0 ? <MoreButton id={doc.id} name={doc.name} ctx={ctx} expanded={menuOpen} busy={doing !== undefined || rowBlocked} /> : null;
  const when = ctx.ageNow != null && doc.changed ? timeAgo(new Date(doc.changed).toISOString(), ctx.ageNow, true) : doc.when;
  const edge = <Edge when={when} more={more} open={menuOpen} reserve />;
  const fix = !ctx.readOnly && doc.button && FIX_BUTTONS.includes(doc.button) ? doc.button : null;
  const checkWait = ctx.scopedOps ? rowBlocked : boxesWait(ctx);
  const check = <Check item={doc} ctx={ctx} checked={isChecked} otherKind={otherKind} dimCount={dimCount} wait={checkWait} />;
  const dropPill = !!doc.state && !fix && !doc.reason && pillRepeatsChip(lane, doc.state, doc.asksYou);
  const step: PillStep | null = fix && doc.state ? pillStep({ button: fix, id: doc.id, ctx }, doc.name, STATUS_PILL_WORDS[doc.state], doc.reason ?? pillTip(doc.state, doc.tipPeople, undefined, doc.asksYou, doc.autoPublish, doc.approved, ctx.publishQuotaExhausted, ctx.publishResetLabel, { teammate: doc.teammate, author: authorOf(doc.people), unassignedReview: doc.unassignedReview })?.line, shownPeopleOf(doc.here)) : null;
  const button = fix && !step ? <RowButton button={fix} id={doc.id} ctx={ctx} /> : null;
  const pill = doc.state && (!dropPill || doing !== undefined) ? <Pill state={doc.state} tipPeople={doc.tipPeople} reason={doc.reason} asksYou={doc.asksYou} autoPublish={doc.autoPublish} approved={doc.approved} teammate={doc.teammate} author={authorOf(doc.people)} unassignedReview={doc.unassignedReview} id={doc.id} ctx={ctx} doing={doing} {...(step ? { step } : {})} /> : null;
  const opening = ctx.openingId === doc.id;
  const nameId = useId();
  const bring = doc.bringListed && !ctx.readOnly ? <BringInButton id={doc.id} ctx={ctx} nameId={nameId} name={doc.name} words={undefined} busy={doing !== undefined} onPress={() => ctx.act({ type: "fold-item", fold: "not-here", id: doc.id, action: "bring-in" })} /> : null;
  const classes = cx("sp-row", entry.open && "sp-row-open", entry.needs && "sp-row-needs", opening && "sp-row-opening", flashClass(flashing, ctx.flashHeld));
  const conflict = doc.state === "changed-in-both";
  const hasNote = (!step || keepsReasonWithStep(doc)) && Boolean(doc.reason);
  const cameFrom = cameFromWords({ ...(doc.renamedFrom ? { name: doc.renamedFrom } : {}), ...(doc.movedFrom !== undefined ? { folder: doc.movedFrom } : {}) });
  const boxed = ctx.boxes || (!ctx.readOnly && ctx.checkables.has(doc.id));
  const middle = entry.live ? (
    <LiveWho people={doc.here ?? []} id={doc.id} ctx={ctx} />
  ) : step ? (
    (doc.reason || conflict) && !(conflict && doc.teammate) ? null : (
      <Faces people={doc.people} id={doc.id} kind={doc.asksYou ? (doc.unassignedReview ? "unassigned" : "asked") : "worked"} ctx={ctx} />
    )
  ) : (
    <Faces people={doc.people} id={doc.id} kind={doc.asksYou ? (doc.unassignedReview ? "unassigned" : "asked") : "worked"} ctx={ctx} />
  );
  return (
    <li className={cx(classes, "sp-row-one", entry.live && "sp-row-live")} data-row-id={doc.id} data-opening={opening ? "true" : undefined} aria-busy={opening ? true : undefined}>
      <div className={cx("sp-line", doing !== undefined && "sp-line-doing")}>
        {check}
        <Name doc={doc} ctx={ctx} opening={opening} />
        {opening ? <span className="sp-opening-spin" aria-hidden="true" /> : null}
        {middle}
        {pill ? <span className="sp-pill-slot">{pill}</span> : null}
        {button}
        {fix === "join" && !when && !more ? null : edge}
      </div>
      {doc.renamedTo ? (
        <div className={cx("sp-line sp-line-note sp-line-renamed", !boxed && "sp-line-flush")}>
          <span className="sp-reason">{say(renamedToWords(doc.renamedTo.name))}</span>
          <ActionBtn className="sp-btn sp-row-button" onPress={() => ctx.act({ type: "row", id: doc.renamedTo!.id, action: "open" })}>
            {say(openRenamedWords(doc.renamedTo.name))}
          </ActionBtn>
        </div>
      ) : hasNote || bring ? (
        <div className={cx("sp-line sp-line-note", !boxed && "sp-line-flush")}>
          {hasNote ? <span className="sp-reason">{statusClipReason(say(doc.reason!))}</span> : null}
          {bring}
        </div>
      ) : cameFrom !== null && !doc.reason ? (
        <div className={cx("sp-line sp-line-note", !boxed && "sp-line-flush")}>
          <span className="sp-reason">{say(cameFrom)}</span>
        </div>
      ) : null}
    </li>
  );
});

const TOUCH_BLUR_WINDOW_MS = 500;
const TOUCH_BLUR_FALLBACK_MS = 250;

function GroupNameInput({ group, ctx }: { group: Pick<StatusGroup, "id" | "name">; ctx: Pick<Ctx, "act"> }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const winRef = useRef<Window | null>(null);
  const committed = useRef(false);
  const say = useSay();
  const pointerActive = useRef(false);
  const lastTouchEnd = useRef(0);
  const pendingName = useRef<string | null>(null);
  const flushTimer = useRef<number | null>(null);
  const fallbackTimer = useRef<number | null>(null);
  const clickCleanup = useRef<(() => void) | null>(null);
  const latest = useRef({ id: group.id, name: group.name, act: ctx.act });
  latest.current = { id: group.id, name: group.name, act: ctx.act };

  const winOf = (): Window => winRef.current ?? inputRef.current?.ownerDocument.defaultView ?? window;

  const clearFallback = () => {
    if (fallbackTimer.current !== null) {
      winOf().clearTimeout(fallbackTimer.current);
      fallbackTimer.current = null;
    }
    if (clickCleanup.current) {
      clickCleanup.current();
      clickCleanup.current = null;
    }
  };

  const clearTimers = () => {
    if (flushTimer.current !== null) {
      winOf().clearTimeout(flushTimer.current);
      flushTimer.current = null;
    }
    clearFallback();
  };

  const commit = (name: string) => {
    if (committed.current) return;
    committed.current = true;
    pendingName.current = null;
    clearTimers();
    latest.current.act({ type: "rename-group", id: latest.current.id, name });
  };

  const flush = () => {
    const name = pendingName.current;
    clearTimers();
    if (name === null) return;
    commit(name);
  };

  const scheduleFlush = () => {
    if (committed.current || pendingName.current === null) return;
    clearFallback();
    if (flushTimer.current === null) {
      flushTimer.current = winOf().setTimeout(flush, 0);
    }
  };

  const waitForClickOrFallback = (doc: Document) => {
    clearTimers();
    const win = doc.defaultView ?? window;
    winRef.current = win;
    const onClick = () => {
      scheduleFlush();
    };
    doc.addEventListener("click", onClick, true);
    clickCleanup.current = () => doc.removeEventListener("click", onClick, true);
    fallbackTimer.current = win.setTimeout(flush, TOUCH_BLUR_FALLBACK_MS);
  };

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const doc = el.ownerDocument;
    winRef.current = doc.defaultView ?? window;
    const onDown = (event: Event) => {
      const button = (event as MouseEvent).button;
      if (event.target !== el && (button === undefined || button === 0)) pointerActive.current = true;
    };
    const onUp = (event: Event) => {
      pointerActive.current = false;
      if (pendingName.current === null) return;
      const touchWindow = Date.now() - lastTouchEnd.current < TOUCH_BLUR_WINDOW_MS;
      if (event.type === "pointerup" && ((event as PointerEvent).pointerType === "touch" || touchWindow)) {
        waitForClickOrFallback(doc);
        return;
      }
      if (event.type === "mouseup" && (clickCleanup.current !== null || touchWindow)) {
        if (clickCleanup.current === null) waitForClickOrFallback(doc);
        return;
      }
      scheduleFlush();
    };
    const onContextMenu = () => {
      pointerActive.current = false;
      if (pendingName.current !== null) scheduleFlush();
    };
    const onTouchEnd = (event: Event) => {
      if (event.target !== el) lastTouchEnd.current = Date.now();
    };
    const onDocClick = (event: Event) => {
      if (event.target !== el && pendingName.current === null) lastTouchEnd.current = 0;
    };
    doc.addEventListener("pointerdown", onDown, true);
    doc.addEventListener("mousedown", onDown, true);
    doc.addEventListener("touchstart", onDown, true);
    doc.addEventListener("pointerup", onUp, true);
    doc.addEventListener("mouseup", onUp, true);
    doc.addEventListener("pointercancel", onUp, true);
    doc.addEventListener("touchcancel", onUp, true);
    doc.addEventListener("contextmenu", onContextMenu, true);
    doc.addEventListener("touchend", onTouchEnd, true);
    doc.addEventListener("click", onDocClick, true);
    return () => {
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("mousedown", onDown, true);
      doc.removeEventListener("touchstart", onDown, true);
      doc.removeEventListener("pointerup", onUp, true);
      doc.removeEventListener("mouseup", onUp, true);
      doc.removeEventListener("pointercancel", onUp, true);
      doc.removeEventListener("touchcancel", onUp, true);
      doc.removeEventListener("contextmenu", onContextMenu, true);
      doc.removeEventListener("touchend", onTouchEnd, true);
      doc.removeEventListener("click", onDocClick, true);
      const pending = pendingName.current;
      pendingName.current = null;
      clearTimers();
      if (!committed.current && pending !== null) {
        committed.current = true;
        latest.current.act({ type: "rename-group", id: latest.current.id, name: pending });
      }
    };
  }, []);

  return (
    <input
      className="sp-name sp-name-input"
      aria-label={say(GROUP_CARD.name)}
      defaultValue={group.name}
      ref={(el) => {
        inputRef.current = el;
        if (el && el.ownerDocument.activeElement !== el && !el.dataset.focused) {
          el.dataset.focused = "1";
          el.focus();
          el.select();
        }
      }}
      onFocus={() => {
        if (!committed.current && pendingName.current !== null) {
          pendingName.current = null;
          clearTimers();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit(event.currentTarget.value.trim() || group.name);
        } else if (event.key === "Escape") {
          event.preventDefault();
          commit(group.name);
        }
      }}
      onBlur={(event) => {
        if (committed.current) return;
        const nextName = event.currentTarget.value.trim() || group.name;
        if (pointerActive.current) {
          pendingName.current = nextName;
          return;
        }
        if (Date.now() - lastTouchEnd.current < TOUCH_BLUR_WINDOW_MS) {
          pendingName.current = nextName;
          waitForClickOrFallback(event.currentTarget.ownerDocument);
          return;
        }
        commit(nextName);
      }}
    />
  );
}

const toggleFromRow = (toggle: () => void) => (event: { currentTarget: HTMLElement; target: EventTarget | null }) => {
  if (!event.currentTarget.contains(event.target as Node)) return;
  if ((event.target as Element).closest("button, a, input, label, .sp-pill-slot, .sp-who, .sp-live-who, .sp-edge")) return;
  if (window.getSelection()?.toString()) return;
  toggle();
};

export const GroupCard = memo(function GroupCard({ entry, ctx, lane, isChecked, otherKind, dimCount, flashing, menuOpen = false }: RowProps) {
  const group = entry.item as StatusGroup;
  const say = useSay();
  const hasMembers = group.members.length > 0;
  const [open, setOpen] = useState(ctx.openGroups.has(group.id));
  const toggleOpen = () => {
    ctx.setGroupOpen(group.id, !open);
    setOpen(!open);
  };
  const [all, setAll] = useState(false);
  const shown = all ? group.members.length : DRAW_LIMIT;
  const rest = group.members.length - shown;
  const checkable = !ctx.readOnly && ctx.checkables.has(group.id);
  const boxed = ctx.boxes || checkable;
  const fix = !ctx.readOnly && group.button && FIX_BUTTONS.includes(group.button) ? group.button : null;
  const step: PillStep | null = fix ? pillStep({ button: fix, id: group.id, ctx, group: true, ...(group.ending ? { ending: true } : {}), ...(group.settle ? { settle: true } : {}), ...(group.checking ? { checking: true } : {}) }, group.name, STATUS_PILL_WORDS[group.state], group.reason ?? pillTip(group.state, group.tipPeople, undefined, group.asksYou, group.autoPublish, group.approved, ctx.publishQuotaExhausted, ctx.publishResetLabel, { teammate: group.teammate, author: authorOf(group.people), unassignedReview: group.unassignedReview })?.line, shownPeopleOf(group.here)) : null;
  const deletedMembers = group.members.filter((member) => member.deletedHere);
  const deletedSummary = deletedMembers.length > 0 ? statusGroupMembersDeleted(deletedMembers.length) : null;
  const inlineReason = !step && group.reason ? group.reason : null;
  const notes = [inlineReason, deletedSummary].filter((line): line is string => Boolean(line));
  const hasSecondLine = notes.length > 0;
  const resolvable = (member: StatusGroupMember): boolean => member.deletedHere === true && !ctx.readOnly;
  const groupEntities = [group.id, ...group.members.map((member) => member.id)];
  const groupBlocked = entityBlocked(ctx.operations, groupEntities, false, false);
  const memberStep = (member: StatusGroupMember): PillStep => ({
    menuId: `${memberMenuId(member.id)}:step`,
    label: statusPillMenuLabel(STATUS_PILL_WORDS.held, member.name),
    items: stepMenu(member.reason ?? STATUS_GROUP_MEMBER_DELETED, {
      key: `member-step:${member.id}`,
      label: statusStepLabel("resolve", member.name),
      ...(entityBlocked(ctx.operations, [group.id, member.id], ctx.offline, ctx.readOnly) ? { disabled: true } : {}),
      run: () => {
        const liveNow = ctx.now();
        if (entityBlocked(liveNow.operations, [group.id, member.id], liveNow.offline, ctx.readOnly)) return;
        ctx.resolveMember?.(group.id, member);
      },
    }),
  });
  const listId = `${group.id}-members`;
  const memberIds = useId();
  const count = statusGroupCount(group.members.length, ctx.noun);
  const doingOps = group.ending ? ctx.operations.filter((op) => op.kind !== "group-ungroup") : ctx.operations;
  const doing =
    entityLabelOf(doingOps, groupEntities) ??
    (ctx.doing && !(group.ending && ctx.doing.words === GROUP_BUSY_WORDS.ungroup) && (inNote(ctx.doing.target, `group:${group.id}`) || group.members.some((member) => inNote(ctx.doing!.target, `row:${member.id}`))) ? ctx.doing.words : undefined);
  const groupMore = groupMenuItems(group, ctx).length > 0 ? <MoreButton id={group.id} name={group.name} ctx={ctx} expanded={menuOpen} busy={doing !== undefined || groupBlocked} /> : null;
  const groupCheckWait = ctx.scopedOps ? groupBlocked : boxesWait(ctx);
  const showPill = !(pillRepeatsChip(lane, group.state) && !step && !group.reason && doing === undefined);
  const middle = group.editing ? null : entry.live ? (
    <LiveWho people={group.here ?? []} id={group.id} ctx={ctx} />
  ) : (
    <Faces people={group.people} id={group.id} kind={group.asksYou ? (group.unassignedReview ? "unassigned" : "asked") : "worked"} ctx={ctx} />
  );
  return (
    <li className={cx("sp-group", entry.open && "sp-row-open", entry.live && "sp-row-live", flashClass(flashing, ctx.flashHeld))} data-row-id={group.id}>
      <div className={cx("sp-row sp-group-row", hasSecondLine ? "sp-row-two" : "sp-row-one", hasMembers && !group.editing && "sp-group-opens")} onClick={hasMembers && !group.editing ? toggleFromRow(toggleOpen) : undefined}>
        <div className={cx("sp-line", group.editing && "sp-row-editing", showPill && "sp-group-has-pill", doing !== undefined && "sp-line-doing", !boxed && "sp-line-flush")}>
          <Check item={group} ctx={ctx} checked={isChecked} otherKind={otherKind} dimCount={dimCount} wait={groupCheckWait} />
          {hasMembers ? (
            <button type="button" className={cx("sp-twisty", open && "sp-twisty-open")} aria-expanded={open} aria-controls={listId} aria-label={say(count)} onClick={toggleOpen}>
              <ChevronIcon />
            </button>
          ) : null}
          {group.editing ? (
            <GroupNameInput group={group} ctx={ctx} />
          ) : (
            <>
              <span className="sp-name" title={group.name}>
                {group.name}
              </span>
              {hasMembers ? <span className="sp-group-count">{say(statusGroupMark(group.members.length))}</span> : null}
            </>
          )}
          {middle}
          {showPill ? (
            <span className="sp-pill-slot">
              <Pill state={group.state} tipPeople={group.tipPeople} reason={group.reason} asksYou={group.asksYou} autoPublish={group.autoPublish} approved={group.approved} teammate={group.teammate} author={authorOf(group.people)} unassignedReview={group.unassignedReview} id={group.id} ctx={ctx} doing={doing} {...(step ? { step } : {})} />
            </span>
          ) : null}
          <Edge when={ctx.ageNow != null && group.changed ? timeAgo(new Date(group.changed).toISOString(), ctx.ageNow, true) : group.when} more={groupMore} open={menuOpen} />
        </div>
        {notes.map((line) => (
          <div key={line} className={cx("sp-line sp-line-note", !boxed && "sp-line-flush")}>
            <span className="sp-reason">{say(line)}</span>
          </div>
        ))}
      </div>
      {open && hasMembers ? (
        <ul className={cx("sp-members", !boxed && "sp-members-flush")} id={listId} aria-label={say(STATUS_LABELS.files(group.name, ctx.noun))}>
          {group.members.slice(0, shown).map((member, at) => {
            const memberOpening = ctx.openingId === member.id;
            const nameId = `${memberIds}-${at}`;
            const bring = member.bringListed && !ctx.readOnly ? <BringInButton id={member.id} ctx={ctx} nameId={nameId} name={member.name} words={noteDoing(ctx, member.id)} busy={doing !== undefined} onPress={() => ctx.act({ type: "fold-item", fold: "not-here", id: member.id, action: "bring-in" })} /> : null;
            return (
              <li key={member.id} className={cx("sp-member", member.deletedHere && "sp-member-deleted", bring !== null && "sp-member-bring", memberOpening && "sp-row-opening")} data-opening={memberOpening ? "true" : undefined} aria-busy={memberOpening ? true : undefined}>
                <button type="button" className="sp-name-link" aria-busy={memberOpening ? true : undefined} onClick={() => ctx.act({ type: "row", id: member.id, action: "open" })}>
                  {member.name}
                </button>
                {memberOpening ? <span className="sp-opening-spin" aria-hidden="true" /> : null}
                {resolvable(member) ? null : bring ? bring : member.deletedHere || member.reason ? <span className="sp-member-note">{statusClipReason(say(member.reason ?? STATUS_GROUP_MEMBER_DELETED))}</span> : null}
                {resolvable(member) ? <StepPill className="sp-pill-held sp-member-resolve" text={STATUS_PILL_WORDS.held} step={memberStep(member)} ctx={ctx} /> : null}
                {!ctx.readOnly && (member.bringIn === true || !member.noTakeOut) ? <MoreButton id={memberMenuId(member.id)} name={member.name} ctx={ctx} disabled={entityBlocked(ctx.operations, [group.id, member.id], ctx.offline, ctx.readOnly)} open={(anchor) => ctx.memberMenuFor(group.id, member.id, anchor)} /> : null}
              </li>
            );
          })}
          {rest > 0 ? (
            <li className="sp-more-row">
              <button type="button" className="sp-link sp-show-more" onClick={() => setAll(true)}>
                {say(statusShowMore(rest))}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
});
