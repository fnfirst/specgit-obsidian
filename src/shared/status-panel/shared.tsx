import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from "react";
import { anonymousDisplayName, COMMENT_ONLY_DETAIL, faceInitials, publishRenamedWords, renamedToWords, STATUS_DOING, STATUS_LABELS, STATUS_NO_STEP, STATUS_PILL_WORDS, STATUS_TIPS, statusControlMoreTip, statusControlSelectTip, STATUS_OTHER_STEP, statusOtherStepLine, statusWho, type ActiveOperation, type StatusPillState } from "../review-flow";
import { entityLabelOf } from "./command-state";
import { inNote, PANEL_ARRIVE_MS } from "./doing";
import { shownPeopleOf, type Checkable } from "./logic";
import type { Tips, TipContent } from "./tips";
import { DotsIcon, RobotIcon } from "./icons";
import { useSay } from "./say";
import type { CheckKind, PanelAction, PanelMenuItem, StatusChipKey, StatusDoc, StatusGroup, StatusGroupMember, StatusDoing, StatusNoun, StatusPerson } from "./types";

export interface Ctx {
  noun: StatusNoun;
  changesAsModal?: boolean;
  stepActive?: (active: boolean) => void;
  openHistory?: () => void;
  prefetchHistory?: () => void;
  readOnly: boolean;
  offline: boolean;
  busy: boolean;
  running: boolean;
  doing: StatusDoing | undefined;
  operations: readonly ActiveOperation[];
  scopedOps: boolean;
  groupMembers: ReadonlyMap<string, readonly string[]>;
  pinnedId: string | undefined;
  publishQuotaExhausted?: boolean;
  publishResetLabel?: string;
  ageNow?: number | null;
  chip: StatusChipKey;
  checkables: ReadonlyMap<string, Checkable>;
  boxes: boolean;
  held: ReadonlySet<string>;
  flashHeld: boolean;
  openMenuId: string | null;
  openingId?: string | null;
  openGroups: ReadonlySet<string>;
  setGroupOpen: (id: string, open: boolean) => void;
  toggle: (id: string, shift?: boolean) => void;
  tips: Tips;
  menuFor: (id: string, anchor: HTMLElement) => void;
  memberMenuFor: (group: string, member: string, anchor: HTMLElement) => void;
  resolveMember?: (group: string, member: StatusGroupMember) => void;
  openItems: (items: readonly PanelMenuItem[], anchor: HTMLElement, id: string) => void;
  syncMenu?: (id: string, items: readonly PanelMenuItem[]) => void;
  closeMenuIf?: (id: string) => void;
  openNoteItems?: (id: string) => readonly PanelMenuItem[];
  act: (action: PanelAction) => void;
  now: () => Pick<Ctx, "offline" | "busy" | "operations"> & { saving?: boolean };
}

export const cx = (...names: (string | false | null | undefined)[]): string => names.filter(Boolean).join(" ");

interface PillTipContext {
  teammate?: boolean;
  author?: string;
  unassignedReview?: boolean;
  behind?: boolean;
}

export function pillTip(
  state: StatusPillState,
  tipPeople: readonly string[] = [],
  reason?: string,
  asksYou?: boolean,
  autoPublish?: boolean,
  approved?: boolean,
  publishQuotaExhausted?: boolean,
  publishResetLabel?: string,
  context?: PillTipContext,
): TipContent | null {
  const name = STATUS_PILL_WORDS[state];
  switch (state) {
    case "edited":
      return { picture: "ladder", lit: null, name, line: STATUS_TIPS.edited };
    case "draft":
      return { picture: "ladder", lit: "draft", name, line: reason ?? STATUS_TIPS.draft };
    case "in-review":
      return {
        picture: "ladder",
        lit: "in-review",
        name,
        line: autoPublish
          ? STATUS_TIPS.autoPublish
          : context?.unassignedReview
            ? STATUS_TIPS.needsApproval
            : asksYou
              ? STATUS_TIPS.waitingForYou(tipPeople)
              : STATUS_TIPS.inReview(tipPeople),
      };
    case "changes-requested":
      return { picture: "ladder", lit: "in-review", name, line: STATUS_TIPS.changesRequested(tipPeople) };
    case "ready":
      return {
        picture: "ladder",
        lit: "ready",
        name,
        line: context?.teammate
          ? STATUS_TIPS.readyForAuthor(context.author, approved)
          : publishQuotaExhausted
            ? STATUS_TIPS.readyQuotaWaiting(publishResetLabel)
            : approved
              ? STATUS_TIPS.ready
              : STATUS_TIPS.readyUnblocked,
      };
    case "out-of-date":
      return { ...(context?.behind ? {} : { picture: "ladder" as const, lit: "ready" as const }), name, line: reason ?? STATUS_TIPS.outOfDate };
    case "changed-in-both":
      return { picture: "ladder", lit: null, name, line: reason ?? STATUS_NO_STEP.changedInBoth.line };
    case "held":
      return { picture: "ladder", lit: null, name, line: reason ?? "" };
    case "offline":
      return { picture: "ladder", lit: null, name, line: reason ?? STATUS_TIPS.offline };
    case "deleted":
      return { picture: "ladder", lit: null, name, line: reason ?? STATUS_NO_STEP.deleted.line };
    case "published":
      return { picture: "ladder", lit: null, name, line: reason ?? "Up to date with the published version." };
    case "comments":
      return { picture: "ladder", lit: null, name, line: reason ?? COMMENT_ONLY_DETAIL };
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

export const stepMenu = (reason: string | null | undefined, step: Omit<PanelMenuItem, "run"> & { run: () => void }): PanelMenuItem[] => [...(reason ? [{ key: "reason", label: reason, reason: true as const, run: () => undefined }] : []), step];

export function StepPill({ className, text, step, ctx, disabled }: { className: string; text: string; step: PillStep; ctx: Ctx; disabled?: boolean }) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const arriving = useArriving(ref, `${step.menuId}:${text}`);
  const inactive = arriving || Boolean(disabled);
  const say = useSay();
  const { syncMenu, closeMenuIf } = ctx;
  useLayoutEffect(() => {
    syncMenu?.(step.menuId, step.items);
  }, [syncMenu, step.menuId, step.items]);
  useEffect(() => () => closeMenuIf?.(step.menuId), [closeMenuIf, step.menuId]);
  return (
    <button
      ref={ref}
      type="button"
      className={cx("sp-pill sp-pill-step", className, arriving && "sp-arriving")}
      aria-haspopup="menu"
      aria-expanded={ctx.openMenuId === step.menuId}
      aria-label={say(step.label)}
      title={say(step.label)}
      aria-disabled={inactive ? true : undefined}
      data-sp-menu={step.menuId}
      onClick={(event) => {
        if (disabled || (arriving && event.detail > 0)) return;
        ctx.tips.hide();
        ctx.openItems(step.items, event.currentTarget, step.menuId);
      }}
    >
      {say(text)}
    </button>
  );
}

export function Pill({ state, word: given, tipPeople, reason, asksYou, autoPublish, approved, teammate, author, unassignedReview, behind, id, ctx, step, doing }: { state: StatusPillState; word?: string; tipPeople?: readonly string[]; reason?: string; asksYou?: boolean; autoPublish?: boolean; approved?: boolean; teammate?: boolean; author?: string; unassignedReview?: boolean; behind?: boolean; id: string; ctx: Ctx; step?: PillStep; doing?: string | undefined }) {
  const say = useSay();
  if (doing !== undefined) return <DoingPill words={doing} />;
  const word = given ?? STATUS_PILL_WORDS[state];
  if (step) return <StepPill className={`sp-pill-${state}`} text={word} step={step} ctx={ctx} />;
  const tip = pillTip(state, tipPeople, reason, asksYou, autoPublish, approved, ctx.publishQuotaExhausted, ctx.publishResetLabel, { teammate, author, unassignedReview, behind });
  if (!tip) return <span className={`sp-pill sp-pill-${state}`} title={say(word)}>{say(word)}</span>;
  const key = `${id}:pill:${state}`;
  return (
    <button type="button" className={`sp-pill sp-pill-${state}`} title={say(word)} aria-describedby={ctx.tips.open?.key === key ? ctx.tips.id : undefined} {...ctx.tips.bind(key, tip)} onClick={(event) => ctx.tips.toggle(event.currentTarget, key, tip)}>
      {say(word)}
    </button>
  );
}

export const checkClick = (toggle: Ctx["toggle"], id: string) => (event: { target: unknown; currentTarget: unknown; preventDefault: () => void; shiftKey?: boolean }) => {
  if (event.target === event.currentTarget) event.preventDefault();
  toggle(id, !!event.shiftKey);
};

function noStepTip(item: StatusDoc | StatusGroup, noun: StatusNoun): TipContent {
  const card = (words: { name: string; line: string }): TipContent => ({ picture: "ladder", lit: item.state, name: words.name, line: words.line });
  if (item.kind === "doc" && item.renamedTo) return card({ name: renamedToWords(item.renamedTo.name), line: publishRenamedWords(noun, item.renamedTo.name) });
  if (item.kind === "doc" && item.teammate) {
    if (item.state === "ready") return card({ name: STATUS_NO_STEP.teammate.name, line: STATUS_NO_STEP.teammateReady(noun) });
    const step = item.state === "draft" || item.state === "edited" ? "submit" : "publish";
    return card({ name: STATUS_NO_STEP.teammate.name, line: STATUS_NO_STEP.teammate.line(statusWho(shownPeopleOf(item.people)), step) });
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
    case "comments":
      return card({ name: STATUS_NO_STEP.comments.name, line: item.reason ?? STATUS_NO_STEP.comments.line });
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
  const say = useSay();
  const own = ctx.readOnly ? undefined : ctx.checkables.get(id);
  const locked = wait ?? boxesWait(ctx);
  if (!own && ctx.held.has(id)) return <HeldBox name={name} />;
  if (!own) return ctx.boxes ? <DimBox id={id} tipKey={tipKey} name={name} tip={noStepTip(item, ctx.noun)} ctx={ctx} /> : null;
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
      <input type="checkbox" className="sp-check" aria-label={say(STATUS_LABELS.select(name))} aria-disabled={locked ? "true" : undefined} checked={checked} onChange={() => undefined} />
    </label>
  );
}

function HeldBox({ name }: { name: string }) {
  const say = useSay();
  return (
    <label className="sp-check-hit sp-check-wait">
      <input type="checkbox" className="sp-check" aria-label={say(STATUS_LABELS.select(name))} aria-disabled="true" checked onChange={() => undefined} />
    </label>
  );
}

function DimBox({ id, tipKey, name, tip, ctx }: { id: string; tipKey: string; name: string; tip: TipContent; ctx: Ctx }) {
  const key = `${tipKey || id}:dim`;
  const say = useSay();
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
      <input type="checkbox" className="sp-check" aria-label={say(STATUS_LABELS.select(name))} aria-disabled="true" checked={false} onChange={(event) => ctx.tips.toggle(event.currentTarget.parentElement ?? event.currentTarget, key, tip)} />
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
  const say = useSay();
  return (
    <span className="sp-sr-only" role="status" aria-live="polite" data-testid="sp-doing-live">
      {words ? say(words) : ""}
    </span>
  );
}

export function DoingPill({ words }: { words: string }) {
  const say = useSay();
  return (
    <span className="sp-pill sp-pill-doing sp-doing" aria-busy="true" aria-disabled="true" title={say(words)} aria-label={say(words)}>
      <span className="sp-doing-label">{say(words)}</span>
    </span>
  );
}

export interface ArrivalTracker {
  box: DOMRect | null;
  until: number;
  stepping: boolean;
}

export const ArrivalContext = createContext<ArrivalTracker | null>(null);

export function useArrivalTracker(rootRef: RefObject<HTMLElement | null>): ArrivalTracker {
  const tracker = useRef<ArrivalTracker>({ box: null, until: 0, stepping: false }).current;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const record = (event: MouseEvent) => {
      if (event.detail === 0) return;
      const hit = (event.target as Element | null)?.closest?.("button, [role=switch], label, input");
      tracker.box = hit ? hit.getBoundingClientRect() : null;
      tracker.until = Date.now() + PANEL_ARRIVE_MS;
      tracker.stepping = false;
    };
    root.addEventListener("click", record, true);
    return () => root.removeEventListener("click", record, true);
  }, [rootRef, tracker]);
  return tracker;
}

export function followStep(tracker: ArrivalTracker, running: boolean): void {
  if (running) tracker.stepping ||= Date.now() <= tracker.until;
  else if (tracker.stepping) {
    tracker.stepping = false;
    tracker.until = Date.now() + PANEL_ARRIVE_MS;
  }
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
    if (before === identity || !tracker?.box || !(tracker.stepping || Date.now() <= tracker.until) || !el || !overlaps(el.getBoundingClientRect(), tracker.box)) return;
    until.current = Date.now() + PANEL_ARRIVE_MS;
    setArriving(true);
  }, [identity, ref, tracker]);
  useEffect(() => {
    if (!arriving) return;
    const timer = window.setTimeout(() => setArriving(false), Math.max(0, until.current - Date.now()));
    return () => window.clearTimeout(timer);
  }, [arriving, identity]);
  return arriving;
}

type ActionBtnProps = Omit<ComponentPropsWithoutRef<"button">, "onClick" | "type" | "disabled" | "className"> & { className?: string; off?: boolean; onPress: (anchor: HTMLButtonElement) => void };

export function ActionBtn({ off, onPress, className, children, ...rest }: ActionBtnProps) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const arriving = useArriving(ref, identityOf(children, rest["aria-label"]));
  const inactive = !!off || arriving;
  return (
    <button {...rest} ref={ref} type="button" className={cx(className, arriving && "sp-arriving")} aria-disabled={inactive ? true : rest["aria-disabled"]} onClick={(event) => (off || (arriving && event.detail > 0) ? undefined : onPress(event.currentTarget))}>
      {children}
    </button>
  );
}

type DoBtnProps = Omit<ComponentPropsWithoutRef<"button">, "onClick" | "type" | "children" | "className" | "disabled"> & { className?: string; doing: string | undefined; disabled?: boolean; onPress: (anchor: HTMLButtonElement) => void; children: ReactNode };

export function DoBtn({ doing, onPress, className, disabled, children, ...rest }: DoBtnProps) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const on = doing !== undefined;
  const locked = on || !!disabled;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const clearFrameRef = useRef<number | null>(null);
  const identity = identityOf(children, rest["aria-label"]);
  const arriving = useArriving(ref, identity);
  const inactive = locked || arriving;
  const say = useSay();
  const cancelFrame = () => {
    if (clearFrameRef.current !== null) {
      window.cancelAnimationFrame(clearFrameRef.current);
      clearFrameRef.current = null;
    }
  };
  useLayoutEffect(() => {
    if (locked) {
      cancelFrame();
      return;
    }
    ref.current?.style.removeProperty("min-width");
  }, [locked, identity]);
  useEffect(() => cancelFrame, []);
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      className={cx(className, on && "sp-doing", arriving && "sp-arriving")}
      aria-busy={on ? true : undefined}
      aria-disabled={inactive ? true : rest["aria-disabled"]}
      onClick={(event) => {
        if (locked || (arriving && event.detail > 0)) return;
        const target = event.currentTarget;
        const width = target.offsetWidth;
        if (width > 0) target.style.minWidth = `${width}px`;
        cancelFrame();
        clearFrameRef.current = window.requestAnimationFrame(() => {
          clearFrameRef.current = null;
          if (!lockedRef.current) ref.current?.style.removeProperty("min-width");
        });
        onPress(target);
      }}
    >
      {on ? say(doing) : children}
    </button>
  );
}

export function MoreButton({ id, name, ctx, disabled, open, expanded, busy }: { id: string; name: string; ctx: Ctx; disabled?: boolean; open?: (anchor: HTMLElement) => void; expanded?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const arriving = useArriving(ref, id);
  const off = !!disabled || !!busy || (!ctx.scopedOps && ctx.running);
  const inactive = off || arriving;
  const say = useSay();
  return (
    <button
      ref={ref}
      type="button"
      className={cx("sp-more", arriving && "sp-arriving")}
      aria-disabled={inactive ? true : undefined}
      aria-label={say(STATUS_LABELS.more(name))}
      aria-haspopup="menu"
      aria-expanded={expanded ?? ctx.openMenuId === id}
      data-sp-menu={id}
      {...ctx.tips.bind(`${id}:more`, statusControlMoreTip(ctx.noun))}
      onClick={(event) => {
        if (off || (arriving && event.detail > 0)) return;
        ctx.tips.hide();
        (open ?? ((anchor: HTMLElement) => ctx.menuFor(id, anchor)))(event.currentTarget);
      }}
    >
      <DotsIcon />
    </button>
  );
}

const displayOf = (one: StatusPerson): string => one.name || anonymousDisplayName(one.login);

export function authorOf(people: readonly (string | StatusPerson)[] | undefined): string | undefined {
  const first = othersOf(people ?? [])[0];
  return first ? displayOf(first) : undefined;
}

export function Face({ login, url, name, agent, onBehalfOfAvatar }: { login: string; url?: string; name?: string; agent?: boolean; onBehalfOfAvatar?: string | null }) {
  if (agent) {
    return (
      <span className="sp-face sp-face-agent" aria-hidden="true">
        {onBehalfOfAvatar ? <img className="sp-face-agent-photo" src={onBehalfOfAvatar} alt="" /> : <RobotIcon />}
        {onBehalfOfAvatar ? (
          <span className="sp-face-agent-badge">
            <RobotIcon />
          </span>
        ) : null}
      </span>
    );
  }
  return url ? <img className="sp-face" src={url} alt="" /> : <span className="sp-face sp-face-letter" aria-hidden="true">{faceInitials(displayOf({ login, name }))}</span>;
}

export function othersOf(people: readonly (string | StatusPerson)[]): StatusPerson[] {
  return people.map((one) => (typeof one === "string" ? { login: one } : one)).filter((one) => one.login !== "you");
}

type FacesKind = "live" | "asked" | "unassigned" | "worked";

function WhoInitials({ people }: { people: readonly StatusPerson[] }) {
  const first = people[0]!;
  return (
    <>
      {first.agent ? (
        <Face login={first.login} name={first.name} agent onBehalfOfAvatar={first.onBehalfOfAvatar} />
      ) : (
        <span className="sp-face sp-face-letter" aria-hidden="true">
          {faceInitials(displayOf(first))}
        </span>
      )}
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
  const line =
    kind === "live"
      ? STATUS_TIPS.live(others.length)
      : kind === "asked"
        ? STATUS_TIPS.asked
        : kind === "unassigned"
          ? STATUS_TIPS.needsApproval
          : STATUS_TIPS.worked;
  const tip: TipContent = { picture: kind === "live" ? "join" : "changes", name: names, ownName: true, line };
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
  const tip: TipContent = { picture: "join", name: names, ownName: true, line: STATUS_TIPS.live(others.length) };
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
  const say = useSay();
  return (
    <span className={cx("sp-edge", !when && !reserve && "sp-edge-no-when", !more && "sp-edge-no-more", Boolean(more) && open && "sp-edge-open")}>
      {when ? (
        <span className="sp-when-slot">
          <span className="sp-when">{say(when)}</span>
        </span>
      ) : null}
      {more}
    </span>
  );
}
