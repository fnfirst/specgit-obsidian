import { anonymousDisplayName, APPROVE_IN_SPECGIT, saverWaitingLine, sitePreviewUrl, STATUS_CARD, STATUS_CONTROL_TIPS, STATUS_LABELS, STATUS_PINNED, STATUS_REVIEWER_MARK, STATUS_ROW_MENU, STATUS_TIPS, STATUS_VIEW_ONLY, statusApproveLabel, statusControlMoreTip, statusHere, statusPeopleHere, statusProposeLabel, statusPublishLabel, statusSubmitLabel, type OperationKind } from "../review-flow";
import { controlFor, entityBlocked, entityLabelOf } from "./command-state";
import { CheckIcon, DotsIcon } from "./icons";
import { shownName } from "./logic";
import { ActionBtn, cx, DoBtn, doingFor, Face, noteDoing, othersOf, Pill, type Ctx } from "./shared";
import type { PinnedMenuItem, StatusPinned } from "./types";

const RELOAD_WARNINGS = new Set([saverWaitingLine("no_lineage"), saverWaitingLine("uncompared")]);

export type CardButton = "add" | "propose" | "submit" | "approve" | "ask-changes" | "publish";

export const PINNED_MENU_LABEL: Record<PinnedMenuItem, string> = { "open-in-specgit": STATUS_CARD.openInSpecgit, "copy-link": STATUS_CARD.copyLink, discard: STATUS_ROW_MENU.discard, "view-on-github": STATUS_CARD.viewOnGitHub };

export function cardButtons(pinned: Pick<StatusPinned, "leftOut" | "state" | "asksYou" | "canApprove" | "publishable" | "propose" | "approveInSpecgit" | "local" | "nothingToSend">): CardButton[] {
  if (pinned.local || pinned.leftOut) return [];
  const reviewer: CardButton[] | null = pinned.state === "in-review" && (pinned.asksYou || pinned.canApprove) ? (pinned.approveInSpecgit ? ["approve"] : ["approve", "ask-changes"]) : null;
  if (pinned.nothingToSend) return reviewer ?? [];
  const unsent = pinned.state === "draft" || pinned.state === "edited";
  if (pinned.propose && unsent) return ["propose"];
  if (unsent) return ["submit"];
  if (reviewer) return reviewer;
  if (pinned.state === "ready") return ["publish"];
  if ((pinned.state === "in-review" || pinned.state === "changes-requested") && pinned.publishable) return ["publish"];
  return [];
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

export function PinnedCard({ pinned, ctx, quiet, hasMore, showReason = false, onButton, onMore }: { pinned: StatusPinned; ctx: Ctx; quiet: boolean; hasMore: boolean; showReason?: boolean; onButton: (button: CardButton) => void; onMore: (anchor: HTMLElement) => void }) {
  const here = othersOf(pinned.here ?? []);
  const plugin = pinned.plugin;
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
  const catchUpShown = !ctx.readOnly && pinned.state === "out-of-date" && !pinned.fixBelow;
  const chooseShown = !ctx.readOnly && pinned.step === "choose" && !pinned.fixBelow;
  const catchUpState = catchUpShown ? ctrl("catch-up", ["pinned:catch-up", `row:${pinned.id}:catch-up`]) : null;
  const chooseState = chooseShown ? ctrl("choose", ["pinned:choose", `row:${pinned.id}:choose`]) : null;
  const trashState = pinned.leftOut ? ctrl("discard", ["pinned:move-to-trash", `row:${pinned.id}:discard`]) : null;
  const addReviewerState = pinned.reviewers ? ctrl("add-reviewer", ["pinned:add-reviewer", "reviewers"]) : null;
  const buttonStateOf = (button: CardButton) => {
    if (button === "add") return ctrl("submit", ["pinned:add"]);
    if (button === "submit") return ctrl("submit", [`row:${pinned.id}:submit`, "pinned:submit"]);
    return ctrl(button, [`row:${pinned.id}:${button}`, `pinned:${button}`]);
  };
  const buttonStates = buttons.length > 0 && !quiet ? buttons.map((button) => ({ button, state: buttonStateOf(button) })) : [];
  const doingOnButton = (button: CardButton, label: string | undefined): string | undefined => (button === "submit" || button === "add" ? undefined : label);
  const byButton =
    buttonStates.some(({ button, state }) => doingOnButton(button, state.label) !== undefined) ||
    (liveState !== null && (liveDoing !== undefined || Boolean(plugin?.joining))) ||
    Boolean(catchUpState?.label) ||
    Boolean(chooseState?.label) ||
    Boolean(trashState?.label);
  const label = (button: CardButton): string => {
    switch (button) {
      case "add":
        return pinned.leftOut?.add ?? "";
      case "propose":
        return statusProposeLabel(pinned.propose ?? "");
      case "submit":
        return statusSubmitLabel(1, true, ctx.noun);
      case "approve":
        return pinned.approveInSpecgit ? APPROVE_IN_SPECGIT : statusApproveLabel(1, true, ctx.noun);
      case "publish":
        return statusPublishLabel(1, true, ctx.noun);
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
            <span className="sp-pill sp-pill-left-out">{leftOut.pill}</span>
          </div>
          <p className="sp-card-note" data-testid="sp-card-note">
            {leftOut.line}
          </p>
          {ctx.readOnly ? (
            <p className="sp-view-only">{STATUS_VIEW_ONLY}</p>
          ) : (
            <div className="sp-card-actions">
              <ActionBtn className="sp-btn sp-primary" off={cardBlocked} onPress={() => onButton("add")}>
                {leftOut.add}
              </ActionBtn>
              <DoBtn className="sp-btn" doing={trashState?.label} disabled={trashState?.disabled ?? cardBlocked} onPress={() => ctx.act({ type: "pinned", action: "move-to-trash" })}>
                {leftOut.trash}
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
        <div className={cx("sp-pinned-head", hasMore && "sp-pinned-head-more")}>
          <span className="sp-name sp-grow">{pinned.name}</span>
          <Pill state={pinned.state} tipPeople={pinned.tipPeople} reason={pinned.reason} asksYou={pinned.asksYou} autoPublish={pinned.autoPublish} approved={pinned.approved} id={pinned.id} ctx={ctx} doing={byButton ? undefined : doing} />
          {hasMore ? (
            <button
              type="button"
              className="sp-more"
              aria-label={STATUS_LABELS.more(pinned.name)}
              aria-haspopup="menu"
              aria-disabled={doing !== undefined || moreBlocked ? true : undefined}
              aria-expanded={ctx.openMenuId === "pinned"}
              data-sp-menu="pinned"
              {...ctx.tips.bind(`${pinned.id}:more`, statusControlMoreTip(ctx.noun))}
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
        {pinned.site ? (
          <p className="sp-site" data-state={pinned.site.state} data-testid="sp-site">
            <span {...ctx.tips.bind(`${pinned.id}:site`, { name: pinned.site.label, line: pinned.site.tip })}>{pinned.site.label}</span>
            {pinned.site.link && siteHref ? (
              <>
                {" "}
                <a className="sp-site-link" href={siteHref} target="_blank" rel="noopener noreferrer">
                  {pinned.site.link}
                </a>
              </>
            ) : null}
          </p>
        ) : null}
        {pinned.warning ? (
          <p className="sp-card-warning" role="status" data-testid="sp-card-warning">
            <span>{pinned.warning}</span>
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
                  Reload
                </ActionBtn>
              </>
            ) : null}
          </p>
        ) : null}
        {showReason && pinned.reason ? (
          <p className="sp-reason sp-card-reason" data-testid="sp-card-reason">
            {pinned.reason}
          </p>
        ) : null}
        {here.length > 0 || plugin ? (
          <div className="sp-pinned-here">
            {here.length > 0 ? (
              <>
                <span className="sp-faces" tabIndex={0} role="group" aria-label={here.map((one) => anonymousDisplayName(shownName(one))).join(", ")} {...ctx.tips.bind(`${pinned.id}:faces`, { picture: "join", name: here.map((one) => anonymousDisplayName(shownName(one))).join(", "), line: STATUS_TIPS.live(here.length) })}>
                  {here.slice(0, 3).map((one) => (
                    <Face key={one.login} login={one.login} url={one.avatarUrl} name={one.name} />
                  ))}
                </span>
                <span className="sp-grow">{statusHere(here.map(shownName))}</span>
              </>
            ) : plugin && !plugin.connected && (plugin.people ?? 0) > 0 ? (
              <span className="sp-grow">{statusPeopleHere(plugin.people ?? 0)}</span>
            ) : null}
            {plugin && live ? (
              <DoBtn
                className={cx("sp-btn sp-live-btn", !plugin.connected && "sp-live-connect")}
                doing={liveDoing ?? (plugin.joining ? STATUS_CARD.connecting : undefined)}
                disabled={plugin.joining || Boolean(liveState?.disabled) || (!ctx.scopedOps && ctx.running)}
                {...(live.tip ? ctx.tips.bind(`${pinned.id}:live:${pinned.state}:${live.action}`, live.tip) : {})}
                onPress={() => {
                  ctx.tips.hide();
                  ctx.act({ type: "pinned", action: live.action === "disconnect" || live.action === "work-offline" ? "disconnect" : "connect-live" });
                }}
              >
                {live.label}
              </DoBtn>
            ) : null}
          </div>
        ) : null}
        {pinned.state !== "published" && !pinned.hideChanges ? (
          <div className="sp-switch-row">
            <span {...ctx.tips.bind(`${pinned.id}:changes`, showTip)}>{STATUS_LABELS.showChanges}</span>
            <ActionBtn role="switch" className="sp-switch" aria-checked={pinned.showChanges} aria-label={STATUS_LABELS.showChanges} {...ctx.tips.bind(`${pinned.id}:changes`, showTip)} off={switchBlocked} onPress={() => ctx.act({ type: "show-changes", on: !pinned.showChanges })}>
              <span className="sp-switch-knob" />
            </ActionBtn>
          </div>
        ) : null}
        {pinned.reviewers ? (
          <div className="sp-chips">
            {pinned.reviewers.map((one) => (
              <span key={one.login} className="sp-chip" aria-label={one.mark ? `${one.login}, ${STATUS_REVIEWER_MARK[one.mark]}` : one.login}>
                <Face login={one.login} url={one.avatarUrl} />
                <span>{one.login}</span>
                {one.mark === "approved" ? (
                  <span className="sp-mark sp-mark-approved">
                    <CheckIcon />
                  </span>
                ) : null}
                {one.mark === "changes" ? <span className="sp-mark sp-mark-changes" /> : null}
              </span>
            ))}
            <ActionBtn className="sp-chip sp-chip-add" off={Boolean(addReviewerState?.disabled) || ctx.readOnly} onPress={() => ctx.act({ type: "pinned", action: "add-reviewer" })}>
              {STATUS_PINNED.add}
            </ActionBtn>
          </div>
        ) : null}
        {ctx.readOnly ? (
          <p className="sp-view-only">{STATUS_VIEW_ONLY}</p>
        ) : (
          <>
            {catchUpShown && catchUpState ? (
              <div className="sp-card-actions">
                <DoBtn className="sp-btn sp-primary" doing={catchUpState.label} disabled={catchUpState.disabled} onPress={() => ctx.act({ type: "pinned", action: "catch-up" })}>
                  {STATUS_PINNED.catchUp}
                </DoBtn>
              </div>
            ) : null}
            {chooseShown && chooseState ? (
              <div className="sp-card-actions">
                <DoBtn className="sp-btn sp-primary" doing={chooseState.label} disabled={chooseState.disabled} onPress={() => ctx.act({ type: "pinned", action: "choose" })}>
                  {STATUS_PINNED.choose}
                </DoBtn>
              </div>
            ) : null}
            {buttonStates.length > 0 ? (
              <>
                {buttons.includes("publish") && pinned.note ? (
                  <p className="sp-card-note" data-testid="sp-card-note">
                    {pinned.note}
                  </p>
                ) : null}
                <div className="sp-card-actions">
                  {buttonStates.map(({ button, state }, index) => (
                    <DoBtn key={button} className={cx("sp-btn", index === 0 && "sp-primary")} doing={doingOnButton(button, state.label)} disabled={state.disabled} onPress={() => onButton(button)}>
                      {label(button)}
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
