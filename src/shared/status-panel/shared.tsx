import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from "react";
import { anonymousDisplayName, faceInitials, STATUS_DOING, STATUS_LABELS, STATUS_NO_STEP, STATUS_PILL_WORDS, STATUS_TIPS, statusControlMoreTip, statusControlSelectTip, STATUS_OTHER_STEP, statusOtherStepLine, statusWho, type ActiveOperation, type StatusPillState } from "../review-flow";
import { entityLabelOf } from "./command-state";
import { inNote, PANEL_ARRIVE_MS } from "./doing";
import { loginsOf, type Checkable } from "./logic";
import type { Tips, TipContent } from "./tips";
import { DotsIcon } from "./icons";
import type { CheckKind, PanelAction, PanelMenuItem, StatusChipKey, StatusDoc, StatusGroup, StatusGroupMember, StatusDoing, StatusNoun, StatusPerson } from "./types";

export interface Ctx {
  noun: StatusNoun;
  readOnly: boolean;
  offline: boolean;
  busy: boolean;
  running: boolean;
  doing: StatusDoing | undefined;
  operations: readonly ActiveOperation[];
  scopedOps: boolean;
  groupMembers: ReadonlyMap<string, readonly string[]>;
  pinnedId: string | undefined;
  ageNow?: number | null;
  chip: StatusChipKey;
  checkables: ReadonlyMap<string, Checkable>;
  boxes: boolean;
  held: ReadonlySet<string>;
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
  now: () => Pick<Ctx, "offline" | "busy" | "operations"> & { saving?: boolean };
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

export function StepPill({ className, text, step, ctx, disabled }: { className: string; text: string; step: PillStep; ctx: Ctx; disabled?: boolean }) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const arriving = useArriving(ref, `${step.menuId}:${text}`);
  const inactive = arriving || Boolean(disabled);
  return (
    <button
      ref={ref}
      type="button"
      className={cx("sp-pill sp-pill-step", className, arriving && "sp-arriving")}
      aria-haspopup="menu"
      aria-expanded={ctx.openMenuId === step.menuId}
      aria-label={step.label}
      aria-disabled={inactive ? true : undefined}
      data-sp-menu={step.menuId}
      onClick={(event) => {
        if (inactive) return;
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

export function Check({ item, ctx, checked, otherKind, dimCount, wait }: { item: StatusDoc | StatusGroup; ctx: Ctx; checked: boolean; otherKind: CheckKind | null; dimCount: number; wait?: boolean }) {
  const { id, name } = item;
  const tipKey = `${id}:check:${item.state ?? "none"}:${otherKind ?? "none"}`;
  const own = ctx.readOnly ? undefined : ctx.checkables.get(id);
  const locked = wait ?? boxesWait(ctx);
  if (!own && ctx.held.has(id)) return <HeldBox name={name} />;
  if (!own) return ctx.boxes ? <DimBox id={id} tipKey={tipKey} name={name} tip={noStepTip(item)} ctx={ctx} /> : null;
  if (otherKind && own.kind !== otherKind) return <DimBox id={id} tipKey={tipKey} name={name} tip={{ name: STATUS_OTHER_STEP, line: statusOtherStepLine(own.kind, otherKind, dimCount) }} ctx={ctx} />;
  return (
    <label
      className={cx("sp-check-hit", locked && "sp-check-wait")}
      {...ctx.tips.bind(tipKey, statusControlSelectTip(ctx.noun))}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
        if (!locked) ctx.toggle(id, !!event.shiftKey);
      }}
    >
      <input type="checkbox" className="sp-check" aria-label={STATUS_LABELS.select(name)} aria-disabled={locked ? "true" : undefined} checked={checked} onChange={() => undefined} />
    </label>
  );
}

function HeldBox({ name }: { name: string }) {
  return (
    <label className="sp-check-hit sp-check-wait">
      <input type="checkbox" className="sp-check" aria-label={STATUS_LABELS.select(name)} aria-disabled="true" checked onChange={() => undefined} />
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

export const boxesWait = (ctx: Pick<Ctx, "running">): boolean => ctx.running;

export const doingFor = (ctx: Pick<Ctx, "doing">, ...targets: (string | false | undefined)[]): string | undefined => (ctx.doing && targets.includes(ctx.doing.target) ? ctx.doing.words : undefined);

export const noteDoing = (ctx: Pick<Ctx, "doing" | "pinnedId" | "operations">, id: string): string | undefined =>
  entityLabelOf(ctx.operations, [id]) ??
  (ctx.doing && (inNote(ctx.doing.target, `row:${id}`) || (ctx.pinnedId === id && inNote(ctx.doing.target, "pinned"))) ? ctx.doing.words : undefined);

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

export interface ArrivalTracker {
  box: DOMRect | null;
  endedAt: number | null;
}

export const ArrivalContext = createContext<ArrivalTracker | null>(null);

export function useArrivalTracker(rootRef: RefObject<HTMLElement | null>): ArrivalTracker & { was: boolean } {
  const tracker = useRef<ArrivalTracker & { was: boolean }>({ box: null, endedAt: null, was: false }).current;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const record = (event: Event) => {
      const hit = (event.target as Element | null)?.closest?.("button, [role=switch], label, input");
      tracker.box = hit ? hit.getBoundingClientRect() : null;
    };
    root.addEventListener("click", record, true);
    return () => root.removeEventListener("click", record, true);
  }, [rootRef, tracker]);
  return tracker;
}

export function ArrivalWatch({ tracker, running, failed }: { tracker: ArrivalTracker & { was: boolean }; running: boolean; failed: boolean }) {
  useLayoutEffect(() => {
    if (running) tracker.endedAt = null;
    else if (tracker.was && !failed) tracker.endedAt = Date.now();
    tracker.was = running;
  }, [tracker, running, failed]);
  return null;
}

const overlaps = (a: DOMRect, b: DOMRect): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

const identityOf = (node: unknown, label?: unknown): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return (node as unknown[]).map((one) => (typeof one === "string" || typeof one === "number" ? String(one) : "")).join("");
  return typeof label === "string" ? label : "";
};

export function useArriving(ref: RefObject<HTMLElement | null>, identity: string): boolean {
  const tracker = useContext(ArrivalContext);
  const [arriving, setArriving] = useState(false);
  const was = useRef<string | null>(null);
  const until = useRef(0);
  useLayoutEffect(() => {
    const before = was.current;
    was.current = identity;
    const el = ref.current;
    if (before === identity || !tracker || tracker.endedAt === null || !tracker.box || !el) return;
    const left = PANEL_ARRIVE_MS - (Date.now() - tracker.endedAt);
    if (left <= 0 || !overlaps(el.getBoundingClientRect(), tracker.box)) return;
    until.current = Date.now() + left;
    setArriving(true);
  }, [identity, ref, tracker]);
  useEffect(() => {
    if (!arriving) return;
    const timer = window.setTimeout(() => setArriving(false), Math.max(0, until.current - Date.now()));
    return () => window.clearTimeout(timer);
  }, [arriving]);
  return arriving;
}

type ActionBtnProps = Omit<ComponentPropsWithoutRef<"button">, "onClick" | "type" | "disabled" | "className"> & { className?: string; off?: boolean; onPress: (anchor: HTMLButtonElement) => void };

export function ActionBtn({ off, onPress, className, children, ...rest }: ActionBtnProps) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const arriving = useArriving(ref, identityOf(children, rest["aria-label"]));
  const inactive = !!off || arriving;
  return (
    <button {...rest} ref={ref} type="button" className={cx(className, arriving && "sp-arriving")} aria-disabled={inactive ? true : rest["aria-disabled"]} onClick={(event) => (inactive ? undefined : onPress(event.currentTarget))}>
      {children}
    </button>
  );
}

type DoBtnProps = Omit<ComponentPropsWithoutRef<"button">, "onClick" | "type" | "children" | "className" | "disabled"> & { className?: string; doing: string | undefined; disabled?: boolean; onPress: (anchor: HTMLButtonElement) => void; children: ReactNode };

export function DoBtn({ doing, onPress, className, disabled, children, ...rest }: DoBtnProps) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const on = doing !== undefined;
  const arriving = useArriving(ref, identityOf(children, rest["aria-label"]));
  const inactive = on || !!disabled || arriving;
  useLayoutEffect(() => {
    if (!on && ref.current) ref.current.style.removeProperty("min-width");
  }, [on]);
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      className={cx(className, on && "sp-doing", arriving && "sp-arriving")}
      aria-busy={on ? true : undefined}
      aria-disabled={inactive ? true : rest["aria-disabled"]}
      onClick={(event) => {
        if (inactive) return;
        event.currentTarget.style.minWidth = `${event.currentTarget.offsetWidth}px`;
        onPress(event.currentTarget);
      }}
    >
      {on ? doing : children}
    </button>
  );
}

export function MoreButton({ id, name, ctx, disabled, open, expanded, busy }: { id: string; name: string; ctx: Ctx; disabled?: boolean; open?: (anchor: HTMLElement) => void; expanded?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const arriving = useArriving(ref, id);
  const inactive = !!disabled || !!busy || (!ctx.scopedOps && ctx.running) || arriving;
  return (
    <button
      ref={ref}
      type="button"
      className={cx("sp-more", arriving && "sp-arriving")}
      aria-disabled={inactive ? true : undefined}
      aria-label={STATUS_LABELS.more(name)}
      aria-haspopup="menu"
      aria-expanded={expanded ?? ctx.openMenuId === id}
      data-sp-menu={id}
      {...ctx.tips.bind(`${id}:more`, statusControlMoreTip(ctx.noun))}
      onClick={(event) => {
        if (inactive) return;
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
