import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { anonymousDisplayName, faceInitials, STATUS_DOING, STATUS_LABELS, STATUS_NO_STEP, STATUS_PILL_WORDS, STATUS_TIPS, statusControlMoreTip, statusControlSelectTip, STATUS_OTHER_STEP, statusOtherStepLine, statusWho, type StatusPillState } from "../review-flow";
import { inNote } from "./doing";
import { loginsOf, type Checkable } from "./logic";
import type { Tips, TipContent } from "./tips";
import { DotsIcon } from "./icons";
import type { CheckKind, PanelAction, PanelMenuItem, StatusChipKey, StatusDoc, StatusGroup, StatusGroupMember, StatusDoing, StatusNoun, StatusPerson } from "./types";

export interface Ctx {
  noun: StatusNoun;
  readOnly: boolean;
  offline: boolean;
  busy: boolean;
  doing: StatusDoing | undefined;
  pinnedId: string | undefined;
  ageNow?: number | null;
  chip: StatusChipKey;
  checkables: ReadonlyMap<string, Checkable>;
  boxes: boolean;
  flashHeld: boolean;
  openMenuId: string | null;
  openingId?: string | null;
  openGroups: ReadonlySet<string>;
  toggle: (id: string, shift?: boolean) => void;
  tips: Tips;
  menuFor: (id: string, anchor: HTMLElement) => void;
  memberMenuFor: (group: string, member: string, anchor: HTMLElement) => void;
  resolveMember?: (group: string, member: StatusGroupMember) => void;
  openItems: (items: readonly PanelMenuItem[], anchor: HTMLElement, id: string) => void;
  openNoteItems?: (id: string) => readonly PanelMenuItem[];
  act: (action: PanelAction) => void;
  now: () => Pick<Ctx, "offline" | "busy"> & { saving?: boolean };
}

export const cx = (...names: (string | false | null | undefined)[]): string => names.filter(Boolean).join(" ");

export function pillTip(state: StatusPillState, tipPeople: readonly string[] = [], reason?: string, asksYou?: boolean, autoPublish?: boolean, approved?: boolean): TipContent | null {
  const name = STATUS_PILL_WORDS[state];
  switch (state) {
    case "edited":
      return { picture: "ladder", lit: null, name, line: STATUS_TIPS.edited };
    case "draft":
      return { picture: "ladder", lit: "draft", name, line: reason ?? STATUS_TIPS.draft };
    case "in-review":
      return { picture: "ladder", lit: "in-review", name, line: autoPublish ? STATUS_TIPS.autoPublish : asksYou ? STATUS_TIPS.waitingForYou(tipPeople) : STATUS_TIPS.inReview(tipPeople) };
    case "changes-requested":
      return { picture: "ladder", lit: "in-review", name, line: STATUS_TIPS.changesRequested(tipPeople) };
    case "ready":
      return { picture: "ladder", lit: "ready", name, line: approved ? STATUS_TIPS.ready : STATUS_TIPS.readyUnblocked };
    case "out-of-date":
      return { picture: "ladder", lit: "ready", name, line: reason ?? STATUS_TIPS.outOfDate };
    case "changed-in-both":
      return { picture: "ladder", lit: null, name, line: reason ?? STATUS_NO_STEP.changedInBoth.line };
    case "held":
      return { picture: "ladder", lit: null, name, line: reason ?? "" };
    case "offline":
      return { picture: "ladder", lit: null, name, line: reason ?? STATUS_TIPS.offline };
    case "deleted":
      return reason ? { picture: "ladder", lit: null, name, line: reason } : null;
    case "published":
      return null;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export interface PillStep {
  menuId: string;
  items: readonly PanelMenuItem[];
  label: string;
}

export const stepMenu = (reason: string | null | undefined, step: Omit<PanelMenuItem, "run"> & { run: () => void }): PanelMenuItem[] => [...(reason ? [{ label: reason, reason: true as const, run: () => undefined }] : []), step];

export function StepPill({ className, text, step, ctx }: { className: string; text: string; step: PillStep; ctx: Ctx }) {
  return (
    <button
      type="button"
      className={`sp-pill sp-pill-step ${className}`}
      aria-haspopup="menu"
      aria-expanded={ctx.openMenuId === step.menuId}
      aria-label={step.label}
      data-sp-menu={step.menuId}
      onClick={(event) => {
        ctx.tips.hide();
        ctx.openItems(step.items, event.currentTarget, step.menuId);
      }}
    >
      {text}
    </button>
  );
}

export function Pill({ state, tipPeople, reason, asksYou, autoPublish, approved, id, ctx, step, doing }: { state: StatusPillState; tipPeople?: readonly string[]; reason?: string; asksYou?: boolean; autoPublish?: boolean; approved?: boolean; id: string; ctx: Ctx; step?: PillStep; doing?: string | undefined }) {
  if (doing !== undefined) return <DoingPill words={doing} />;
  const word = STATUS_PILL_WORDS[state];
  if (step) return <StepPill className={`sp-pill-${state}`} text={word} step={step} ctx={ctx} />;
  const tip = pillTip(state, tipPeople, reason, asksYou, autoPublish, approved);
  if (!tip) return <span className={`sp-pill sp-pill-${state}`}>{word}</span>;
  const key = `${id}:pill:${state}`;
  return (
    <button type="button" className={`sp-pill sp-pill-${state}`} aria-describedby={ctx.tips.open?.key === key ? ctx.tips.id : undefined} {...ctx.tips.bind(key, tip)} onClick={(event) => ctx.tips.toggle(event.currentTarget, key, tip)}>
      {word}
    </button>
  );
}

export const checkClick = (toggle: Ctx["toggle"], id: string) => (event: { target: unknown; currentTarget: unknown; preventDefault: () => void; shiftKey?: boolean }) => {
  if (event.target === event.currentTarget) event.preventDefault();
  toggle(id, !!event.shiftKey);
};

export function noStepTip(item: StatusDoc | StatusGroup): TipContent {
  const card = (words: { name: string; line: string }): TipContent => ({ picture: "ladder", lit: item.state, name: words.name, line: words.line });
  if (item.kind === "doc" && item.teammate) {
    const step = item.state === "draft" || item.state === "edited" ? "submit" : "publish";
    return card({ name: STATUS_NO_STEP.teammate.name, line: STATUS_NO_STEP.teammate.line(statusWho(loginsOf(item.people)), step) });
  }
  if (item.kind === "doc" && item.bringIn && item.state === "draft") return card(STATUS_NO_STEP.notInVault);
  if (item.kind === "doc" && item.propose && (item.state === "draft" || item.state === "edited")) {
    return card({ name: STATUS_NO_STEP.propose.name, line: STATUS_NO_STEP.propose.line(item.propose) });
  }
  const { state } = item;
  switch (state) {
    case "in-review":
      return card(STATUS_NO_STEP.inReview);
    case "changes-requested":
      return card({
        name: STATUS_NO_STEP.changesRequested.name,
        line: item.tipPeople?.length ? STATUS_TIPS.changesRequested(item.tipPeople) : STATUS_NO_STEP.changesRequested.line,
      });
    case "out-of-date":
      return card(STATUS_NO_STEP.outOfDate);
    case "changed-in-both":
      return card({ name: STATUS_NO_STEP.changedInBoth.name, line: item.reason ?? STATUS_NO_STEP.changedInBoth.line });
    case "held":
      return card({ name: STATUS_NO_STEP.held.name, line: item.reason ?? STATUS_NO_STEP.held.line });
    case "offline":
      return card({ name: STATUS_NO_STEP.offline.name, line: item.reason ?? STATUS_NO_STEP.offline.line });
    case "deleted":
      return card(STATUS_NO_STEP.deleted);
    case "published":
      return card(STATUS_NO_STEP.published);
    case "draft":
    case "edited":
    case "ready":
    case undefined:
      return card(STATUS_NO_STEP.nothingToSend);
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function Check({ item, ctx, checked, otherKind, dimCount }: { item: StatusDoc | StatusGroup; ctx: Ctx; checked: boolean; otherKind: CheckKind | null; dimCount: number }) {
  const { id, name } = item;
  const tipKey = `${id}:check:${item.state ?? "none"}:${otherKind ?? "none"}`;
  const own = ctx.readOnly ? undefined : ctx.checkables.get(id);
  if (!own) return ctx.boxes ? <DimBox id={id} tipKey={tipKey} name={name} tip={noStepTip(item)} ctx={ctx} /> : null;
  if (otherKind && own.kind !== otherKind) return <DimBox id={id} tipKey={tipKey} name={name} tip={{ name: STATUS_OTHER_STEP, line: statusOtherStepLine(own.kind, otherKind, dimCount) }} ctx={ctx} />;
  return (
    <label className={cx("sp-check-hit", boxesWait(ctx) && "sp-check-wait")} {...ctx.tips.bind(tipKey, statusControlSelectTip(ctx.noun))} onClick={checkClick(ctx.toggle, id)}>
      <input type="checkbox" className="sp-check" aria-label={STATUS_LABELS.select(name)} aria-disabled={boxesWait(ctx) ? "true" : undefined} checked={checked} onChange={() => undefined} />
    </label>
  );
}

function DimBox({ id, tipKey, name, tip, ctx }: { id: string; tipKey: string; name: string; tip: TipContent; ctx: Ctx }) {
  const key = `${tipKey || id}:dim`;
  return (
    <label
      className="sp-check-hit sp-check-dim"
      {...ctx.tips.bind(key, tip)}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        ctx.tips.toggle(event.currentTarget, key, tip);
      }}
    >
      <input type="checkbox" className="sp-check" aria-label={STATUS_LABELS.select(name)} aria-disabled="true" checked={false} onChange={(event) => ctx.tips.toggle(event.currentTarget.parentElement ?? event.currentTarget, key, tip)} />
    </label>
  );
}

export const savingNow = (ctx: Pick<Ctx, "doing">): boolean => ctx.doing?.words === STATUS_DOING.saving;

export const buttonsOff = (ctx: Pick<Ctx, "offline" | "busy">): boolean => ctx.offline || ctx.busy;

export const boxesWait = (ctx: Pick<Ctx, "doing">): boolean => ctx.doing?.target === "step" || ctx.doing?.target === "footer";

export const doingFor = (ctx: Pick<Ctx, "doing">, ...targets: (string | false | undefined)[]): string | undefined => (ctx.doing && targets.includes(ctx.doing.target) ? ctx.doing.words : undefined);

export const noteDoing = (ctx: Pick<Ctx, "doing" | "pinnedId">, id: string): string | undefined =>
  ctx.doing && (inNote(ctx.doing.target, `row:${id}`) || (ctx.pinnedId === id && inNote(ctx.doing.target, "pinned"))) ? ctx.doing.words : undefined;

export function DoingLive({ words }: { words: string | undefined }) {
  return (
    <span className="sp-sr-only" role="status" aria-live="polite" data-testid="sp-doing-live">
      {words ?? ""}
    </span>
  );
}

export function DoingPill({ words }: { words: string }) {
  return (
    <span className="sp-pill sp-pill-doing sp-doing" aria-busy="true" aria-disabled="true">
      {words}
    </span>
  );
}

type DoBtnProps = Omit<ComponentPropsWithoutRef<"button">, "onClick" | "type" | "children" | "className"> & { className?: string; doing: string | undefined; onPress: (anchor: HTMLButtonElement) => void; children: ReactNode };

export function DoBtn({ doing, onPress, className, disabled, children, ...rest }: DoBtnProps) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const on = doing !== undefined;
  useLayoutEffect(() => {
    if (!on && ref.current) ref.current.style.removeProperty("min-width");
  }, [on]);
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      className={cx(className, on && "sp-doing")}
      disabled={on ? false : disabled}
      aria-busy={on ? true : undefined}
      aria-disabled={on ? true : rest["aria-disabled"]}
      onClick={(event) => {
        if (on) return;
        event.currentTarget.style.minWidth = `${event.currentTarget.offsetWidth}px`;
        onPress(event.currentTarget);
      }}
    >
      {on ? doing : children}
    </button>
  );
}

export function MoreButton({ id, name, ctx, disabled, open, expanded, busy }: { id: string; name: string; ctx: Ctx; disabled?: boolean; open?: (anchor: HTMLElement) => void; expanded?: boolean; busy?: boolean }) {
  return (
    <button
      type="button"
      className="sp-more"
      disabled={disabled}
      aria-disabled={busy ? true : undefined}
      aria-label={STATUS_LABELS.more(name)}
      aria-haspopup="menu"
      aria-expanded={expanded ?? ctx.openMenuId === id}
      data-sp-menu={id}
      {...ctx.tips.bind(`${id}:more`, statusControlMoreTip(ctx.noun))}
      onClick={(event) => {
        if (disabled || busy) return;
        ctx.tips.hide();
        (open ?? ((anchor: HTMLElement) => ctx.menuFor(id, anchor)))(event.currentTarget);
      }}
    >
      <DotsIcon />
    </button>
  );
}

export function Face({ login, url, name }: { login: string; url?: string; name?: string }) {
  return url ? <img className="sp-face" src={url} alt="" /> : <span className="sp-face sp-face-letter" aria-hidden="true">{name ? faceInitials(name) : login.slice(0, 1).toUpperCase()}</span>;
}

export function othersOf(people: readonly (string | StatusPerson)[]): StatusPerson[] {
  return people.map((one) => (typeof one === "string" ? { login: one } : one)).filter((one) => one.login !== "you");
}

export type FacesKind = "live" | "asked" | "worked";

const displayOf = (one: StatusPerson): string => one.name || anonymousDisplayName(one.login);

function WhoInitials({ people }: { people: readonly StatusPerson[] }) {
  return (
    <>
      <span className="sp-face sp-face-letter" aria-hidden="true">
        {faceInitials(displayOf(people[0]!))}
      </span>
      {people.length > 1 ? (
        <span className="sp-who-more" aria-hidden="true">
          +{people.length - 1}
        </span>
      ) : null}
    </>
  );
}

export function Faces({ people, id, kind, ctx }: { people: readonly (string | StatusPerson)[]; id: string; kind: FacesKind; ctx: Ctx }) {
  const others = othersOf(people);
  if (others.length === 0) return null;
  const names = others.map(displayOf).join(", ");
  const tip: TipContent = { picture: kind === "live" ? "join" : "changes", name: names, line: kind === "live" ? STATUS_TIPS.live(others.length) : kind === "asked" ? STATUS_TIPS.asked : STATUS_TIPS.worked };
  return (
    <span className="sp-who" tabIndex={0} role="group" aria-label={names} {...ctx.tips.bind(`${id}:faces`, tip)}>
      <WhoInitials people={others} />
    </span>
  );
}

export function LiveWho({ people, id, ctx }: { people: readonly (string | StatusPerson)[]; id: string; ctx: Ctx }) {
  const others = othersOf(people);
  if (others.length === 0) return null;
  const names = others.map(displayOf).join(", ");
  const tip: TipContent = { picture: "join", name: names, line: STATUS_TIPS.live(others.length) };
  return (
    <span className="sp-live-who" tabIndex={0} role="group" aria-label={names} {...ctx.tips.bind(`${id}:faces`, tip)}>
      <span className="sp-live-dot" aria-hidden="true" />
      <span className="sp-live-names">
        <WhoInitials people={others} />
      </span>
    </span>
  );
}

export function Edge({ when, more, open, reserve }: { when?: string; more: ReactNode; open?: boolean; reserve?: boolean }) {
  return (
    <span className={cx("sp-edge", !when && !reserve && "sp-edge-no-when", !more && "sp-edge-no-more", Boolean(more) && open && "sp-edge-open")}>
      {when ? (
        <span className="sp-when-slot">
          <span className="sp-when">{when}</span>
        </span>
      ) : null}
      {more}
    </span>
  );
}
