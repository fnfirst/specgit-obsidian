import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { anonymousDisplayName, APPROVE_IN_SPECGIT, PUBLISH_WHEN_APPROVED, DISCARD_DRAFT, forBase, saverWaitingLine, sitePreviewUrl, STATUS_CARD, STATUS_CONTROL_TIPS, STATUS_FOLDS, STATUS_ADMIN_MAY_PUBLISH, STATUS_LABELS, STATUS_NEEDS_APPROVAL, STATUS_NOTE_HINT, STATUS_PILL_WORDS, STATUS_PINNED, STATUS_REVIEWER_MARK, STATUS_ROW_MENU, STATUS_STEP_MENU, STATUS_SUBMIT_STEP, STATUS_TIPS, STATUS_VIEW_ONLY, statusApproveLabel, statusControlMoreTip, statusGroupSubmit, statusHere, statusPeopleHere, statusPinnedGroup, statusProposeLabel, statusPublishLabel, statusSubmitLabel, type OperationKind } from "../review-flow";
import { ChecksLine } from "./checks-line";
import { controlFor, entityBlocked, entityLabelOf } from "./command-state";
import { CheckIcon, ChevronRightIcon, ClockFadingIcon, DotsIcon, FileDiffIcon } from "./icons";
import { shownName } from "./logic";
import { ReviewNotes } from "./review-notes";
import { useSay } from "./say";
import { ActionBtn, authorOf, cx, DoBtn, doingFor, Face, noteDoing, othersOf, Pill, type Ctx } from "./shared";
import type { PinnedAction, PinnedMenuItem, StatusPinned } from "./types";

const RELOAD_WARNINGS = new Set([
  saverWaitingLine("no_lineage", "document"),
  saverWaitingLine("uncompared", "document"),
  saverWaitingLine("no_lineage", "note"),
  saverWaitingLine("uncompared", "note"),
  saverWaitingLine("no_lineage", "board"),
  saverWaitingLine("uncompared", "board"),
  saverWaitingLine("no_lineage", "base"),
  saverWaitingLine("uncompared", "base"),
]);

export type CardButton = "add" | "propose" | "submit" | "approve" | "ask-changes" | "publish";

const REVIEW_PILLS: ReadonlySet<StatusPinned["state"]> = new Set(["in-review", "ready", "changes-requested"]);
const REVIEW_WORDS = [STATUS_PILL_WORDS["in-review"], STATUS_PILL_WORDS.ready, STATUS_PILL_WORDS["changes-requested"], STATUS_NEEDS_APPROVAL];
const DRAFT_PILLS: ReadonlySet<StatusPinned["state"]> = new Set(["edited", "draft"]);
const DRAFT_WORDS = [STATUS_PILL_WORDS.edited, STATUS_PILL_WORDS.draft];

export const PINNED_MENU_LABEL: Record<PinnedMenuItem, string> = { "open-in-specgit": STATUS_CARD.openInSpecgit, "copy-link": STATUS_CARD.copyLink, discard: STATUS_ROW_MENU.discard, "view-on-github": STATUS_CARD.viewOnGitHub };

export function cardButtons(pinned: Pick<StatusPinned, "leftOut" | "remoteDeleted" | "state" | "asksYou" | "canApprove" | "viewerRequestedChanges" | "publishable" | "needsApproval" | "propose" | "approveInSpecgit" | "local" | "nothingToSend">): CardButton[] {
  if (pinned.local || pinned.leftOut || pinned.remoteDeleted) return [];
  const reviewable = pinned.state === "in-review" || pinned.state === "changes-requested";
  const reviewer: CardButton[] | null =
    reviewable && (pinned.asksYou || pinned.canApprove)
      ? pinned.approveInSpecgit || pinned.viewerRequestedChanges
        ? ["approve"]
        : ["approve", "ask-changes"]
      : null;
  if (pinned.nothingToSend) return reviewer ?? [];
  const unsent = pinned.state === "draft" || pinned.state === "edited";
  if (pinned.propose && unsent) return ["propose"];
  if (unsent) return ["submit"];
  if (reviewer) return reviewer;
  if (pinned.state === "ready") return ["publish"];
  if ((pinned.state === "in-review" || pinned.state === "changes-requested") && pinned.publishable) return ["publish"];
  return [];
}

export function showsDiscardDraft(
  pinned: Pick<StatusPinned, "offerDiscard" | "fixBelow">,
  options: { readOnly: boolean; quiet?: boolean; buttonCount: number },
): boolean {
  return !options.readOnly && !options.quiet && pinned.offerDiscard === true && !pinned.fixBelow && options.buttonCount === 0;
}

function liveControl(plugin: NonNullable<StatusPinned["plugin"]>): { action: "joining" | "work-offline" | "resume-sync" | "disconnect" | "connect"; label: string; tip: { name: string; line: string } | null } {
  if (plugin.joining) return { action: "joining", label: STATUS_CARD.connecting, tip: null };
  const action = plugin.action ?? (plugin.connected ? "disconnect" : "connect");
  switch (action) {
    case "work-offline":
      return { action, label: STATUS_CARD.workOffline, tip: STATUS_CONTROL_TIPS.workOffline };
    case "resume-sync":
      return { action, label: STATUS_CARD.resumeSync, tip: STATUS_CONTROL_TIPS.resumeSync };
    case "disconnect":
      return { action, label: STATUS_CARD.disconnect, tip: STATUS_CONTROL_TIPS.disconnect };
    case "connect":
      return { action, label: STATUS_CARD.connect, tip: null };
  }
}

export function PinnedCard({ pinned, ctx, quiet, hasMore, showReason = false, onButton, onMore, root, touch, line }: { pinned: StatusPinned; ctx: Ctx; quiet: boolean; hasMore: boolean; showReason?: boolean; onButton: (button: CardButton) => void; onMore: (anchor: HTMLElement) => void; root: RefObject<HTMLElement | null>; touch: boolean; line?: ReactNode }) {
  const say = useSay();
  const nameRef = useRef<HTMLSpanElement | null>(null);
  const slotRef = useRef<HTMLSpanElement | null>(null);
  const [wrapped, setWrapped] = useState(false);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    const name = nameRef.current;
    if (!slot || !name || typeof ResizeObserver === "undefined") return;
    const look = () => setWrapped(slot.offsetTop > name.offsetTop);
    look();
    const observer = new ResizeObserver(look);
    observer.observe(slot.parentElement ?? slot);
    return () => observer.disconnect();
  }, []);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const keepFocus = useCallback((node: HTMLDivElement | null) => {
    if (!node && actionsRef.current?.contains(actionsRef.current.ownerDocument.activeElement)) nameRef.current?.focus();
    actionsRef.current = node;
  }, []);
  const here = pinned.hereSaidAbove ? [] : othersOf(pinned.here ?? []);
  const hereNames = here.map((one) => anonymousDisplayName(shownName(one))).join(", ");
  const reviewNotes = pinned.state !== "draft" && pinned.state !== "published" && !pinned.local ? (pinned.changesRequestedNotes ?? []) : [];
  const plugin = pinned.plugin;
  const named = (words: string): string => forBase(words, pinned.noun === "Base" && plugin !== undefined);
  const siteHref = pinned.site?.url ? sitePreviewUrl(pinned.site.url) : null;
  const live = plugin ? liveControl(plugin) : null;
  const showTip = { picture: "changes" as const, name: STATUS_PINNED.showChanges, line: STATUS_TIPS.showChanges };
  const buttons = ctx.readOnly ? [] : cardButtons(pinned);
  const pinnedEntities = pinned.groupId ? [pinned.id, pinned.groupId] : [pinned.id];
  const doing = entityLabelOf(ctx.operations, pinnedEntities) ?? noteDoing(ctx, pinned.id);
  const cardBlocked = entityBlocked(ctx.operations, pinnedEntities, ctx.offline, ctx.readOnly);
  const moreBlocked = entityBlocked(ctx.operations, pinnedEntities, false, false) || (!ctx.scopedOps && ctx.running);
  const switchState = controlFor(ctx.operations, { kind: "show-changes", scope: "action", entities: ["panel:show-changes"], offline: false, readOnly: false });
  const switchBlocked = entityBlocked(ctx.operations, pinnedEntities, false, false) || switchState.disabled || (!ctx.scopedOps && ctx.running);
  const ctrl = (kind: OperationKind, targets?: readonly string[], opts?: { offlineAllowed?: boolean; readOnlyAllowed?: boolean }) =>
    controlFor(ctx.operations, { kind, scope: "note", entities: pinnedEntities, targets, offline: ctx.offline, readOnly: ctx.readOnly, ...opts });
  const liveKind: OperationKind = live && (live.action === "disconnect" || live.action === "work-offline") ? "disconnect" : "connect-live";
  const liveState = plugin && live ? ctrl(liveKind, [`pinned:${liveKind}`, "pinned:connect-live", "pinned:disconnect"], { offlineAllowed: liveKind === "disconnect", readOnlyAllowed: true }) : null;
  const liveDoing = liveState?.label ?? (plugin ? doingFor(ctx, "pinned:connect-live", `row:${pinned.id}:connect-live`) : undefined);
  const bringInShown = !ctx.readOnly && pinned.step === "bring-in" && !pinned.fixBelow;
  const catchUpShown = !ctx.readOnly && pinned.state === "out-of-date" && pinned.step !== "bring-in" && !pinned.fixBelow;
  const chooseShown = !ctx.readOnly && pinned.step === "choose" && !pinned.fixBelow;
  const heldAction =
    !ctx.readOnly &&
    !quiet &&
    !pinned.fixBelow &&
    (pinned.step === "resolve" || pinned.step === "save-now" || pinned.step === "rename" || (pinned.step === "resume-sync" && plugin?.action !== "resume-sync"))
      ? pinned.step
      : null;
  const heldKind: OperationKind | null =
    heldAction === "resolve" ? "resolve" : heldAction === "save-now" ? "save" : heldAction === "resume-sync" ? "connect-live" : heldAction === "rename" ? "custom" : null;
  const bringInState = bringInShown ? ctrl("bring-in", ["pinned:bring-in", `row:${pinned.id}:bring-in`]) : null;
  const catchUpState = catchUpShown ? ctrl("catch-up", ["pinned:catch-up", `row:${pinned.id}:catch-up`]) : null;
  const chooseState = chooseShown ? ctrl("choose", ["pinned:choose", `row:${pinned.id}:choose`]) : null;
  const heldState = heldAction && heldKind ? ctrl(heldKind, [`pinned:${heldAction}`, `row:${pinned.id}:${heldAction}`]) : null;
  const discardDraftShown = showsDiscardDraft(pinned, { readOnly: ctx.readOnly, quiet, buttonCount: buttons.length });
  const discardDraftState = discardDraftShown ? ctrl("stop-review", [`row:${pinned.id}:stop-review`, "pinned:stop-review"]) : null;
  const heldLabel =
    heldAction === "resume-sync"
      ? STATUS_CARD.resumeSync
      : heldAction
        ? STATUS_STEP_MENU[heldAction](pinned.name)
        : null;
  const keepCopyState = pinned.remoteDeleted
    ? ctrl("resolve", ["pinned:keep-copy", `row:${pinned.id}:resolve`], ...(pinned.remoteDeleted.offlineAllowed ? [{ offlineAllowed: true }] : []))
    : null;
  const trashState = pinned.leftOut
    ? ctrl("discard", ["pinned:move-to-trash", `row:${pinned.id}:discard`])
    : pinned.remoteDeleted
      ? ctrl("discard", ["pinned:move-to-trash", `row:${pinned.id}:discard`], { offlineAllowed: true })
      : null;
  const addReviewerState = pinned.reviewers ? ctrl("add-reviewer", ["pinned:add-reviewer", "reviewers"]) : null;
  const buttonStateOf = (button: CardButton) => {
    if (button === "add") return ctrl("submit", ["pinned:add"]);
    if (button === "submit") return ctrl("submit", [`row:${pinned.id}:submit`, "pinned:submit"]);
    const state = ctrl(button, [`row:${pinned.id}:${button}`, `pinned:${button}`]);
    return button === "publish" && pinned.needsApproval === "wait" ? { ...state, disabled: true } : state;
  };
  const buttonStates = buttons.length > 0 && !quiet ? buttons.map((button) => ({ button, state: buttonStateOf(button) })) : [];
  const doingOnButton = (button: CardButton, label: string | undefined): string | undefined => (button === "submit" || button === "add" ? undefined : label);
  const byButton =
    buttonStates.some(({ button, state }) => doingOnButton(button, state.label) !== undefined) ||
    (liveState !== null && (liveDoing !== undefined || Boolean(plugin?.joining))) ||
    Boolean(bringInState?.label) ||
    Boolean(catchUpState?.label) ||
    Boolean(chooseState?.label) ||
    Boolean(heldState?.label) ||
    Boolean(discardDraftState?.label) ||
    Boolean(keepCopyState?.label) ||
    Boolean(trashState?.label);
  const label = (button: CardButton): string => {
    switch (button) {
      case "add":
        return pinned.leftOut?.add ?? "";
      case "propose":
        return statusProposeLabel(pinned.propose ?? "");
      case "submit":
        return pinned.group ? statusGroupSubmit(pinned.group.name) : statusSubmitLabel(1, true, pinned.noun ?? ctx.noun);
      case "approve":
        return pinned.approveInSpecgit ? APPROVE_IN_SPECGIT : statusApproveLabel(1, true, ctx.noun);
      case "publish":
        return pinned.needsApproval === "arm" ? PUBLISH_WHEN_APPROVED : statusPublishLabel(1, true, ctx.noun);
      default:
        return STATUS_PINNED.askChanges;
    }
  };
  if (pinned.leftOut) {
    const { leftOut } = pinned;
    return (
      <section className="sp-pinned" data-testid="sp-pinned">
        <div className="sp-card">
          <div className="sp-pinned-head">
            <span className="sp-name sp-grow">{pinned.name}</span>
            <span className="sp-pill sp-pill-left-out">{say(leftOut.pill)}</span>
          </div>
          {line}
          <p className="sp-card-note" data-testid="sp-card-note">
            {say(leftOut.line)}
          </p>
          {ctx.readOnly ? (
            <p className="sp-view-only">{say(STATUS_VIEW_ONLY)}</p>
          ) : (
            <div className="sp-card-actions">
              <ActionBtn className="sp-btn sp-primary" off={cardBlocked} onPress={() => onButton("add")}>
                {say(leftOut.add)}
              </ActionBtn>
              <DoBtn className="sp-btn" doing={trashState?.label} disabled={trashState?.disabled ?? cardBlocked} onPress={() => ctx.act({ type: "pinned", action: "move-to-trash" })}>
                {say(leftOut.trash)}
              </DoBtn>
            </div>
          )}
        </div>
      </section>
    );
  }
  return (
    <section className="sp-pinned" data-testid="sp-pinned">
      <div className="sp-card">
        <div className="sp-pinned-head">
          <span className="sp-name sp-grow" ref={nameRef} tabIndex={-1}>{pinned.name}</span>
          <span ref={slotRef} className={cx("sp-pill-slot", wrapped && "sp-pill-slot-wrapped")}>
            <Pill behind={pinned.step === "bring-in"} state={pinned.state} word={pinned.needsApproval ? STATUS_NEEDS_APPROVAL : undefined} tipPeople={pinned.tipPeople} reason={pinned.reason && named(pinned.reason)} asksYou={pinned.asksYou} autoPublish={pinned.autoPublish} approved={pinned.approved} teammate={pinned.teammate} author={authorOf(pinned.people)} unassignedReview={pinned.unassignedReview} id={pinned.id} ctx={ctx} doing={byButton ? undefined : doing} />
            {REVIEW_PILLS.has(pinned.state)
              ? REVIEW_WORDS.map((word) => (
                  <span key={word} className="sp-pill-room" aria-hidden="true" data-word={say(word)} />
                ))
              : DRAFT_PILLS.has(pinned.state)
                ? DRAFT_WORDS.map((word) => (
                    <span key={word} className="sp-pill-room" aria-hidden="true" data-word={say(word)} />
                  ))
                : null}
          </span>
          {hasMore ? (
            <button
              type="button"
              className="sp-more"
              aria-label={say(STATUS_LABELS.more(pinned.name))}
              aria-haspopup="menu"
              aria-disabled={doing !== undefined || moreBlocked ? true : undefined}
              aria-expanded={ctx.openMenuId === "pinned"}
              data-sp-menu="pinned"
              {...ctx.tips.bind(`${pinned.id}:more`, statusControlMoreTip(pinned.noun ?? ctx.noun))}
              onClick={(event) => {
                if (doing !== undefined || moreBlocked) return;
                ctx.tips.hide();
                onMore(event.currentTarget);
              }}
            >
              <DotsIcon />
            </button>
          ) : null}
        </div>
        {line}
        {pinned.group ? (
          <p className="sp-pinned-group" data-testid="sp-pinned-group">
            {say(statusPinnedGroup(pinned.group.name, pinned.group.files))}
          </p>
        ) : null}
        <ReviewNotes key={`notes:${pinned.id}`} id={pinned.id} notes={reviewNotes} touch={touch} root={root} />
        {pinned.site ? (
          <p className="sp-site" data-state={pinned.site.state} data-testid="sp-site">
            <span {...ctx.tips.bind(`${pinned.id}:site`, { name: pinned.site.label, line: pinned.site.tip })}>{say(pinned.site.label)}</span>
            {pinned.site.link && siteHref ? (
              <>
                {" "}
                <a className="sp-site-link" href={siteHref} target="_blank" rel="noopener noreferrer">
                  {say(pinned.site.link)}
                </a>
              </>
            ) : null}
          </p>
        ) : null}
        {pinned.warning ? (
          <p className="sp-card-warning" role="status" data-testid="sp-card-warning">
            <span>{say(named(pinned.warning))}</span>
            {!ctx.readOnly && RELOAD_WARNINGS.has(pinned.warning) ? (
              <>
                {" "}
                <ActionBtn
                  className="sp-link sp-live-connect"
                  data-testid="sp-card-warning-reload"
                  off={Boolean(plugin?.joining) || cardBlocked}
                  onPress={() => {
                    const liveNow = ctx.now();
                    if (plugin?.joining || entityBlocked(liveNow.operations, pinnedEntities, liveNow.offline, ctx.readOnly)) return;
                    ctx.tips.hide();
                    if (plugin?.connected) ctx.act({ type: "pinned", action: "disconnect" });
                    ctx.act({ type: "pinned", action: "connect-live" });
                    ctx.act({ type: "retry" });
                  }}
                >
                  {say("Reload")}
                </ActionBtn>
              </>
            ) : null}
          </p>
        ) : null}
        <ChecksLine key={pinned.id} words={pinned.checksLine ? say(pinned.checksLine) : null} covered={Boolean(pinned.warning)} touch={touch} root={root} />
        {(showReason || pinned.offerDiscard) && pinned.reason ? (
          <p className="sp-reason sp-card-reason" data-testid="sp-card-reason">
            {say(named(pinned.reason))}
          </p>
        ) : null}
        {here.length > 0 || plugin ? (
          <div className="sp-pinned-here">
            {here.length > 0 ? (
              <>
                <span className="sp-faces" tabIndex={0} role="group" aria-label={hereNames} {...ctx.tips.bind(`${pinned.id}:faces`, { picture: "join", name: hereNames, ownName: true, line: STATUS_TIPS.live(here.length) })}>
                  {here.slice(0, 3).map((one) => (
                    <Face key={one.login} login={one.login} url={one.avatarUrl} name={one.name} agent={one.agent} onBehalfOfAvatar={one.onBehalfOfAvatar} />
                  ))}
                </span>
                <span className="sp-grow" title={hereNames}>{say(statusHere(here.map(shownName)))}</span>
              </>
            ) : plugin && !plugin.connected && (plugin.people ?? 0) > 0 ? (
              <span className="sp-grow">{say(statusPeopleHere(plugin.people ?? 0))}</span>
            ) : null}
            {plugin && live ? (
              <DoBtn
                className={cx("sp-btn sp-live-btn", !plugin.connected && "sp-live-connect")}
                doing={liveDoing ?? (plugin.joining ? STATUS_CARD.connecting : undefined)}
                disabled={plugin.joining || Boolean(liveState?.disabled) || (!ctx.scopedOps && ctx.running)}
                {...(live.tip ? ctx.tips.bind(`${pinned.id}:live:${pinned.state}:${live.action}`, { ...live.tip, line: named(live.tip.line) }) : {})}
                onPress={() => {
                  ctx.tips.hide();
                  ctx.act({ type: "pinned", action: live.action === "disconnect" || live.action === "work-offline" ? "disconnect" : "connect-live" });
                }}
              >
                {say(live.label)}
              </DoBtn>
            ) : null}
          </div>
        ) : null}
        {plugin?.hint && !ctx.readOnly && !pinned.warning ? (
          <div className="sp-hint" role="note" data-testid="sp-card-hint" data-hint={plugin.hint.state}>
            <p>{say(named(STATUS_NOTE_HINT[plugin.hint.state]))}</p>
            {plugin.hint.state !== "connecting" ? (
              <p className="sp-hint-stay">
                <b>{say(STATUS_NOTE_HINT.stay.name)}</b>
                {say(STATUS_NOTE_HINT.stay.what)}
              </p>
            ) : null}
            <ActionBtn className="sp-link sp-hint-close" onPress={plugin.hint.onClose}>
              {say(STATUS_NOTE_HINT.close)}
            </ActionBtn>
          </div>
        ) : null}
        {pinned.state !== "published" && !pinned.hideChanges ? (
          ctx.changesAsModal ? (
            <div className="sp-card-actions">
              <ActionBtn className="sp-btn" {...ctx.tips.bind(`${pinned.id}:changes`, showTip)} off={switchBlocked} onPress={() => { ctx.tips.hide(); ctx.act({ type: "show-changes", on: true }); }}>
                <FileDiffIcon className="sp-control-icon" />
                <span>{say(STATUS_PINNED.showChangesModal)}</span>
              </ActionBtn>
            </div>
          ) : (
            <div className="sp-switch-row">
              <span className="sp-control-label" {...ctx.tips.bind(`${pinned.id}:changes`, showTip)}>
                <FileDiffIcon className="sp-control-icon" />
                <span>{say(STATUS_LABELS.showChanges)}</span>
              </span>
              <ActionBtn role="switch" className="sp-switch" aria-checked={pinned.showChanges} aria-label={say(STATUS_LABELS.showChanges)} {...ctx.tips.bind(`${pinned.id}:changes`, showTip)} off={switchBlocked} onPress={() => ctx.act({ type: "show-changes", on: !pinned.showChanges })}>
                <span className="sp-switch-knob" />
              </ActionBtn>
            </div>
          )
        ) : null}
        {pinned.showHistory && !pinned.local && ctx.openHistory ? (
          <button
            type="button"
            className="sp-drill-row"
            data-testid="sp-view-history"
            onPointerEnter={() => ctx.prefetchHistory?.()}
            onFocus={() => ctx.prefetchHistory?.()}
            onClick={() => {
              ctx.tips.hide();
              ctx.openHistory?.();
            }}
          >
            <span className="sp-control-label">
              <ClockFadingIcon className="sp-control-icon" />
              <span>{say(STATUS_PINNED.viewHistory)}</span>
            </span>
            <ChevronRightIcon className="sp-drill-chevron" />
          </button>
        ) : null}
        {pinned.reviewers ? (
          <div className="sp-reviewers">
            <div className="sp-label">{say(STATUS_SUBMIT_STEP.reviewers)}</div>
            <div className="sp-chips" role="group" aria-label={say(STATUS_SUBMIT_STEP.reviewers)}>
              {pinned.reviewers.map((one) => (
                <span key={one.login} className="sp-chip" aria-label={one.mark ? `${one.login}, ${say(STATUS_REVIEWER_MARK[one.mark])}` : one.login}>
                  <Face login={one.login} url={one.avatarUrl} />
                  <span>{one.login}</span>
                  {one.mark === "approved" ? (
                    <span className="sp-mark sp-mark-approved">
                      <CheckIcon />
                    </span>
                  ) : one.mark === "changes" ? (
                    <span className="sp-mark">
                      <span className="sp-mark-changes" />
                    </span>
                  ) : (
                    <span className="sp-mark" aria-hidden="true" />
                  )}
                </span>
              ))}
              <ActionBtn className="sp-chip sp-chip-add" off={Boolean(addReviewerState?.disabled) || ctx.readOnly} onPress={() => ctx.act({ type: "pinned", action: "add-reviewer" })}>
                {say(STATUS_PINNED.add)}
              </ActionBtn>
            </div>
          </div>
        ) : null}
        {pinned.remoteDeleted ? (
          <p className="sp-card-note" data-testid="sp-card-note">
            {say(pinned.remoteDeleted.line)}
          </p>
        ) : null}
        {ctx.readOnly ? (
          <p className="sp-view-only">{say(STATUS_VIEW_ONLY)}</p>
        ) : (
          <>
            {pinned.remoteDeleted && keepCopyState && trashState ? (
              <div className="sp-card-actions">
                <DoBtn className="sp-btn sp-primary" doing={keepCopyState.label} disabled={keepCopyState.disabled} onPress={() => ctx.act({ type: "pinned", action: "keep-copy" satisfies PinnedAction })}>
                  {say(pinned.remoteDeleted.keepCopy)}
                </DoBtn>
                <DoBtn className="sp-btn" doing={trashState.label} disabled={trashState.disabled} onPress={() => ctx.act({ type: "pinned", action: "move-to-trash" })}>
                  {say(pinned.remoteDeleted.moveToTrash)}
                </DoBtn>
              </div>
            ) : null}
            {bringInState ? (
              <div className="sp-card-actions" ref={keepFocus}>
                <DoBtn className="sp-btn sp-primary" doing={bringInState.label} disabled={bringInState.disabled} onPress={() => ctx.act({ type: "pinned", action: "bring-in" })}>
                  {STATUS_FOLDS.newer.button}
                </DoBtn>
              </div>
            ) : null}
            {catchUpShown && catchUpState ? (
              <div className="sp-card-actions">
                <DoBtn className="sp-btn sp-primary" doing={catchUpState.label} disabled={catchUpState.disabled} onPress={() => ctx.act({ type: "pinned", action: "catch-up" })}>
                  {say(STATUS_PINNED.catchUp)}
                </DoBtn>
              </div>
            ) : null}
            {chooseShown && chooseState ? (
              <div className="sp-card-actions">
                <DoBtn className="sp-btn sp-primary" doing={chooseState.label} disabled={chooseState.disabled} onPress={() => ctx.act({ type: "pinned", action: "choose" })}>
                  {say(STATUS_PINNED.choose)}
                </DoBtn>
              </div>
            ) : null}
            {heldAction && heldState && heldLabel ? (
              <div className="sp-card-actions">
                <DoBtn className="sp-btn sp-primary" doing={heldState.label} disabled={heldState.disabled} onPress={() => ctx.act({ type: "row", id: pinned.id, action: heldAction })}>
                  {say(heldLabel)}
                </DoBtn>
              </div>
            ) : null}
            {discardDraftShown && discardDraftState ? (
              <div className="sp-card-actions">
                <DoBtn
                  className="sp-btn"
                  doing={discardDraftState.label}
                  disabled={discardDraftState.disabled}
                  onPress={() => ctx.act({ type: "row", id: pinned.id, action: "stop-review" })}
                >
                  {say(DISCARD_DRAFT.confirm)}
                </DoBtn>
              </div>
            ) : null}
            {buttonStates.length > 0 && pinned.approvalNote && REVIEW_PILLS.has(pinned.state) ? (
              pinned.approvalNote === "admin" ? (
                <p className="sp-card-note" data-testid="sp-card-admin">
                  {say(STATUS_ADMIN_MAY_PUBLISH)}
                </p>
              ) : (
                <p className="sp-card-note sp-card-note-room" aria-hidden="true" data-word={say(STATUS_ADMIN_MAY_PUBLISH)} />
              )
            ) : null}
            {buttonStates.length > 0 ? (
              <>
                {buttons.includes("publish") && pinned.note ? (
                  <p className="sp-card-note" data-testid="sp-card-note">
                    {say(pinned.note)}
                  </p>
                ) : null}
                <div className="sp-card-actions">
                  {buttonStates.map(({ button, state }, index) => (
                    <DoBtn key={button} className={cx("sp-btn", index === 0 && !(button === "publish" && ctx.publishQuotaExhausted) && "sp-primary")} doing={doingOnButton(button, state.label)} disabled={state.disabled} onPress={() => onButton(button)}>
                      {say(label(button))}
                    </DoBtn>
                  ))}
                </div>
              </>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
