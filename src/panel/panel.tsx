import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { CommentsTab, type CommentsTabEnv } from "../comments/tab";
import { EmptyState, Icon, Mark, Wordmark } from "../brand/parts";
import { Tip, useTipOpen, useTipTouch } from "../brand/tip";
import { allowancePauseWords, BASE_NOT_ON_GITHUB, BASE_UNREADABLE, forBase, lastCheckedSentence, type PauseCause, slowedBy, STATUS_CONTROL_TIPS } from "../shared/review-flow";
import type { OnboardState } from "../onboard/flow";
import { ChooseRepository, CopyInProgress, OnboardProgress, type OnboardActions, Welcome } from "./states";
import { StayControl } from "./stay-control";
import { cameInWords } from "../disk/regions";
import { CHANGED_IN_BOTH_WORD, isNotLive, type NoteWord, phaseOf, statusTip, UPDATE_WAITING, wordFor } from "../status";
import { FILE_WORDS, outsideFolderWords } from "../pick/words";
import { effectiveStatusOf, type PanelModel, type PanelState, saysReconnecting, type TabId } from "./model";
import type { NoteHint } from "./note-hint";
import { NEVER, useWatch } from "./use-watch";
import { NOT_LIVE } from "../review/words";
import { SAID } from "../editor/note-words";
import { typing } from "../phone/above-keyboard";
import { outdatedRooms } from "../room/outdated";
import { HereNames } from "./here-names";
import type { StatusView } from "../status/controller";

export interface OnboardingWatch {
  state: () => OnboardState;
  subscribe: (listener: () => void) => () => void;
}

const IDLE: OnboardState = { kind: "idle" };

export interface PanelActions extends OnboardActions {
  onboarding?: OnboardingWatch;
  connect: (path: string) => void | Promise<unknown>;
  disconnect: (path: string) => void | Promise<unknown>;
  signIn: () => void | Promise<unknown>;
  chooseRepository: () => void;
  openInSpecgit: (path: string) => void | Promise<unknown>;
  copyLink: (path: string) => void | Promise<unknown>;
  seeChanges: (path: string) => void | Promise<unknown>;
  dismissCameIn?: (path: string) => void;
  setStayConnected: (on: boolean) => void | Promise<unknown>;
  repo?: () => string;
  tryNow?: () => void | Promise<unknown>;
  noteHint?: NoteHint;
}

export type { TabId };

export interface TabBadges {
  comments: { open: number };
}

export const NO_BADGES: TabBadges = { comments: { open: 0 } };

const ALL_TABS: ReadonlyArray<{ id: TabId; label: string; icon: string }> = [
  { id: "status", label: "Status", icon: "activity" },
  { id: "comments", label: "Comments", icon: "message-square" },
];

function useModel(model: PanelModel): PanelState {
  const [state, setState] = useState(model.state());
  useEffect(() => {
    setState(model.state());
    return model.subscribe(() => setState(model.state()));
  }, [model]);
  return state;
}

export interface PanelComments {
  env: CommentsTabEnv;
  tabs?: PanelTabs;
}

export interface RateLimitNotice {
  retryAfterMs: number | null;
  until: number | null;
  by?: PauseCause;
  checkedAt?: number | null;
  tryAgain?: () => void | Promise<unknown>;
}

export type TabContents = Partial<Record<TabId, ComponentChildren>>;
export interface PanelTabs {
  contents: (view?: StatusView) => TabContents;
  badges: () => TabBadges;
  subscribe: (listener: () => void) => () => void;
  rateLimit?: () => RateLimitNotice | null;
  stayBlocked?: () => boolean;
  stepActive?: () => boolean;
  model?: {
    state(): import("../changes/model").ChangesState;
    row(path: string): import("../changes/model").ChangeRow | undefined;
    unchangedRow?(path: string): import("../changes/model").ChangeRow | undefined;
    refresh(options?: { fresh?: boolean }): Promise<void>;
    subscribe(listener: () => void): () => void;
  };
}

function usePendingAction(): { pending: boolean; run: (fn: () => void | Promise<unknown>) => void } {
  const [pending, setPending] = useState(false);
  const busyRef = useRef(false);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const run = (fn: () => void | Promise<unknown>): void => {
    if (busyRef.current) return;
    const result = fn();
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      busyRef.current = true;
      setPending(true);
      void Promise.resolve(result).finally(() => {
        busyRef.current = false;
        if (alive.current) setPending(false);
      });
    }
  };
  return { pending, run };
}

function rateLimitWords(notice: RateLimitNotice, now = Date.now()): string {
  if (notice.by === "allowance") return allowancePauseWords(notice.checkedAt == null ? null : now - notice.checkedAt, now);
  const ms = notice.until !== null ? Math.max(0, notice.until - now) : (notice.retryAfterMs ?? 0);
  const checked = lastCheckedSentence(notice.checkedAt == null ? null : now - notice.checkedAt, now);
  const kept = `${checked === null ? "" : `${checked} `}Your changes are kept.`;
  if (ms >= 60_000) {
    const mins = Math.max(1, Math.round(ms / 60_000));
    return `${slowedBy("github")}. Trying again in about ${mins} min. ${kept}`;
  }
  return `${slowedBy("github")}. Trying again in a moment. ${kept}`;
}

function RateLimitBanner({ notice, coldStart }: { notice: RateLimitNotice; coldStart: boolean }) {
  const [now, setNow] = useState(Date.now);
  const retrying = usePendingAction();
  useEffect(() => {
    const current = Date.now();
    setNow(current);
    if (notice.by === "allowance") {
      if (notice.checkedAt == null) return;
      const ticking = window.setInterval(() => setNow(Date.now()), 15_000);
      return () => window.clearInterval(ticking);
    }
    if (notice.until === null || current >= notice.until) return;
    const timer = window.setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (notice.until !== null && next >= notice.until) window.clearInterval(timer);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [notice.until, notice.retryAfterMs, notice.by, notice.checkedAt]);
  return (
    <div class="specgit-said">
      <span role="status" data-testid="rate-limit-banner">
        {rateLimitWords(notice, now)}
      </span>
      {coldStart && notice.tryAgain && (
        <span class="specgit-said-actions">
          <button
            type="button"
            class="specgit-button"
            data-testid="rate-limit-try-again"
            disabled={retrying.pending}
            aria-disabled={retrying.pending ? "true" : undefined}
            aria-busy={retrying.pending ? "true" : undefined}
            onClick={() => retrying.run(notice.tryAgain!)}
          >
            Try again
          </button>
        </span>
      )}
    </div>
  );
}

export function Panel({ model, actions, badges = NO_BADGES, comments }: { model: PanelModel; actions: PanelActions; badges?: TabBadges; comments: PanelComments }) {
  const state = useModel(model);
  const { note, cameIn, cameInSaid } = state;
  const tab = useWatch(model.subscribe, model.tab);
  const ids = useId();
  const open = useWatch(comments.env.hub.subscribe, () => comments.env.hub.openCount(note?.path ?? null));
  const mine = comments.tabs;
  const own = useWatch(mine?.subscribe ?? NEVER, () => mine?.badges() ?? badges);
  const limited = useWatch(mine?.subscribe ?? NEVER, () => mine?.rateLimit?.() ?? null);
  const stayBlocked = useWatch(mine?.subscribe ?? NEVER, () => mine?.stayBlocked?.() ?? false);
  const stepOpen = useWatch(mine?.subscribe ?? NEVER, () => mine?.stepActive?.() ?? false);
  const shown: TabBadges = { ...own, comments: { open } };
  const onboarding = useWatch(actions.onboarding?.subscribe ?? NEVER, () => actions.onboarding?.state() ?? IDLE);
  const seeing = usePendingAction();
  const typingNow = useWatch(typing.subscribe, typing.is);
  const hint = actions.noteHint;
  useEffect(() => {
    hint?.observe(state);
  }, [hint, state]);
  if (!state.signedIn || !state.mapped || Boolean(state.copyingIn)) {
    return (
      <div class="specgit-panel">
        <Top repo={state.signedIn ? (state.copyingIn?.repo || state.repo) : ""}>{note && <p class="specgit-state-note" title={note.name}>{note.name}</p>}</Top>
        <div class="specgit-panel-body">
          {onboarding.kind === "running" ? (
            <OnboardProgress phase={onboarding.phase} done={onboarding.done} total={onboarding.total} name={onboarding.name} folder={onboarding.folder} show={actions.onboard} />
          ) : state.signedIn && state.copyingIn ? (
            <CopyInProgress done={state.copyingIn.done} total={state.copyingIn.total} />
          ) : state.signedIn ? (
            <ChooseRepository chooseRepository={actions.chooseRepository} onboarding={onboarding} actions={actions} />
          ) : (
            <Welcome signIn={actions.signIn} mapped={state.mapped} onboarding={onboarding} actions={actions} unkeptSessionEnded={state.unkeptSessionEnded} />
          )}
        </div>
      </div>
    );
  }
  const statusTab = tab === "status" ? mine?.contents({ state, actions }).status : null;
  const showCameIn = tab === "status" && note !== null && cameIn !== null && !stepOpen;
  const said = tab === "status" && (limited !== null || showCameIn);
  const onPhoneComments = tab === "comments" && comments.env.phone;
  return (
    <div class={`specgit-panel${onPhoneComments && typingNow ? " is-typing" : ""}`}>
      <Header state={state} actions={actions} stayBlocked={stayBlocked} folded={onPhoneComments} />
      <Tabs ids={ids} tab={tab} tabs={ALL_TABS} select={model.selectTab} badges={shown} />
      <div class={`specgit-panel-body${statusTab || said ? " specgit-panel-body-status" : ""}${said ? " specgit-panel-body-has-said" : ""}`} role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-tab-${tab}`}>
        {tab === "comments" ? <CommentsTab env={comments.env} path={note?.path ?? null} file={note?.base ? "base" : state.file?.kind} /> : statusTab}
        {tab === "status" && limited !== null && <RateLimitBanner notice={limited} coldStart={statusTab == null} />}
        {showCameIn && (
          <p class="specgit-said" role="status">
            <span>{cameInSaid ?? cameInWords(cameIn)}</span>
            <span class="specgit-said-actions">
              <button
                type="button"
                class="specgit-button"
                disabled={seeing.pending}
                aria-disabled={seeing.pending ? "true" : undefined}
                aria-busy={seeing.pending ? "true" : undefined}
                onClick={() => seeing.run(() => actions.seeChanges(note.path))}
              >
                See changes
              </button>
              <button
                type="button"
                class="specgit-button"
                onClick={() => (actions.dismissCameIn ? actions.dismissCameIn(note.path) : model.dismissCameIn(note.path))}
              >
                Dismiss
              </button>
            </span>
          </p>
        )}
      </div>
    </div>
  );
}

const TONES: Record<NoteWord, "quiet" | "live" | "working" | "warn"> = {
  Local: "quiet",
  Offline: "quiet",
  "Connecting…": "working",
  [CHANGED_IN_BOTH_WORD]: "warn",
  Live: "live",
  "Reconnecting…": "working",
  "Not live": "warn",
};

function toneFor(word: NoteWord, status: PanelState["status"]): "quiet" | "live" | "working" | "warn" {
  if (word === "Not live" && (status?.why === "full" || status?.why === "timeout")) return "quiet";
  return TONES[word];
}

function NotLiveWhy({ status, actions, outdated, base }: { status: PanelState["status"]; actions: PanelActions; outdated?: string | null; base: boolean }) {
  const signingIn = usePendingAction();
  const bridgeRetryAt = status?.bridgeRetryAt ?? null;
  const idle = status?.idle === true;
  const retryAt = bridgeRetryAt !== null && status?.retryAt != null ? Math.max(bridgeRetryAt, status.retryAt) : (bridgeRetryAt ?? status?.retryAt ?? null);
  switch (status?.why) {
    case "read-only":
      return <p class="specgit-hint" data-testid="not-live-why">{NOT_LIVE.readOnly(actions.repo?.() ?? "this repository")}</p>;
    case "revoked":
      return (
        <>
          <p class="specgit-hint" data-testid="not-live-why">{NOT_LIVE.revoked}</p>
          <button
            type="button"
            class="specgit-button is-primary"
            disabled={signingIn.pending}
            aria-disabled={signingIn.pending ? "true" : undefined}
            aria-busy={signingIn.pending ? "true" : undefined}
            onClick={() => signingIn.run(actions.signIn)}
          >
            {NOT_LIVE.signIn}
          </button>
        </>
      );
    case "github-reconnect":
      return (
        <>
          <p class="specgit-hint" data-testid="not-live-why">{forBase(NOT_LIVE.githubReconnect, base)}</p>
          <Retrying at={retryAt} idle={idle} disableUntil={bridgeRetryAt} tryNow={actions.tryNow} />
        </>
      );
    case "full":
      return (
        <>
          <p class="specgit-hint" data-testid="not-live-why">{NOT_LIVE.full}</p>
          {retryAt !== null && <Retrying at={retryAt} />}
        </>
      );
    case "timeout":
      return (
        <>
          <p class="specgit-hint" data-testid="not-live-why">{NOT_LIVE.timeout}</p>
          <Retrying at={retryAt} idle={idle} disableUntil={bridgeRetryAt} tryNow={actions.tryNow} />
        </>
      );
    case "behind":
      return (
        <>
          <p class="specgit-hint" data-testid="not-live-why">{forBase(NOT_LIVE.behind, base)}</p>
          <Retrying at={retryAt} idle={idle} disableUntil={bridgeRetryAt} tryNow={actions.tryNow} />
        </>
      );
    case "unreachable":
      if (outdated) return <p class="specgit-hint" data-testid="not-live-why">{outdated}</p>;
      return (
        <>
          <p class="specgit-hint" data-testid="not-live-why">{forBase(NOT_LIVE.unreachable, base)}</p>
          <Retrying at={retryAt} idle={idle} disableUntil={bridgeRetryAt} tryNow={actions.tryNow} />
        </>
      );
    case "not-on-github":
      return <p class="specgit-hint" data-testid="not-live-why">{BASE_NOT_ON_GITHUB}</p>;
    case "too-large":
      return <p class="specgit-hint" data-testid="not-live-why">{forBase(NOT_LIVE.tooLarge, base)}</p>;
    case "deleted":
      return <p class="specgit-hint" data-testid="not-live-why">{forBase(NOT_LIVE.deleted, base)}</p>;
    default:
      if (outdated) return <p class="specgit-hint" data-testid="not-live-why">{outdated}</p>;
      return <p class="specgit-hint">{forBase("This note couldn't connect live. Try again in a moment.", base)}</p>;
  }
}

function Retrying({ at, idle = false, disableUntil = null, tryNow }: { at: number | null; idle?: boolean; disableUntil?: number | null; tryNow?: (() => void | Promise<unknown>) | undefined }) {
  const [now, setNow] = useState(Date.now);
  const retrying = usePendingAction();
  useEffect(() => {
    setNow(Date.now());
    if (at === null && disableUntil === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [at, disableUntil]);
  const seconds = at === null ? 0 : Math.ceil((at - now) / 1_000);
  const waiting = disableUntil !== null && disableUntil > now;
  const disabled = waiting || retrying.pending;
  return (
    <p class="specgit-hint specgit-retrying" data-testid="not-live-retry" role="status">
      {!idle && <span>{seconds > 0 ? NOT_LIVE.retryIn(seconds) : NOT_LIVE.trying}</span>}
      {tryNow && (
        <button
          type="button"
          class="specgit-retry-now"
          disabled={disabled}
          aria-disabled={disabled ? "true" : undefined}
          aria-busy={retrying.pending ? "true" : undefined}
          title={waiting ? NOT_LIVE.retryWaiting : undefined}
          onClick={() => retrying.run(tryNow)}
        >
          {NOT_LIVE.tryNow}
        </button>
      )}
    </p>
  );
}

function StatePill({ word, status, base }: { word: NoteWord; status: PanelState["status"]; base: boolean }) {
  const pill = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useTipOpen(pill);
  const touch = useTipTouch(setOpen);
  const tipId = useId();
  const tip = forBase(statusTip(status ?? { phase: "local" }), base);
  useEffect(() => {
    setOpen(false);
  }, [word, tip, setOpen]);
  return (
    <>
      <p
        ref={pill}
        class="specgit-state"
        role="status"
        tabIndex={0}
        aria-describedby={open ? tipId : undefined}
        onPointerEnter={(event: PointerEvent) => event.pointerType !== "touch" && setOpen(true)}
        onPointerLeave={(event: PointerEvent) => event.pointerType !== "touch" && setOpen(false)}
        onFocus={(event: FocusEvent) => (event.currentTarget as HTMLElement).matches(":focus-visible") && setOpen(true)}
        onBlur={() => setOpen(false)}
        {...touch.handlers}
      >
        <span class={`specgit-dot is-${toneFor(word, status)}`} aria-hidden="true" />
        <span class="specgit-state-word">{word}</span>
      </p>
      {open && pill.current && (
        <Tip id={tipId} anchor={pill.current} testId="header-state-tip">
          <span>{tip}</span>
        </Tip>
      )}
    </>
  );
}

function Header({ state, actions, stayBlocked, folded }: { state: PanelState; actions: PanelActions; stayBlocked: boolean; folded: boolean }) {
  const { note } = state;
  const effectiveStatus = effectiveStatusOf(state);
  const word = effectiveStatus ? wordFor(effectiveStatus) : "Local";
  const outdated = useWatch(outdatedRooms.subscribe, () => outdatedRooms.messageForNote(state.repo, state.folder, note?.path));
  const reserveSlot = note !== null || state.starting === true;
  const body = note
    ? noteLines(state, actions, outdated)
    : state.file
      ? <FileBlock file={state.file} actions={actions} />
      : state.starting === true
        ? null
        : <NoNote elsewhere={state.elsewhere} elsewhereOwner={state.elsewhereOwner} repo={state.repo} folder={state.folder} />;
  return (
    <Top
      repo={folded ? undefined : state.repo}
      tools={folded ? undefined : <StayControl on={state.stay} set={actions.setStayConnected} disabled={stayBlocked} />}
      bar={note && (
        <>
          <StatePill word={word} status={effectiveStatus} base={note.base === true} />
          <HereNames status={effectiveStatus} />
        </>
      )}
      reserveSlot={reserveSlot}
    >
      {body}
    </Top>
  );
}

function FileBlock({ file, actions }: { file: NonNullable<PanelState["file"]>; actions: PanelActions }) {
  return (
    <>
      {file.kind === "other" && (
        <p class="specgit-state-note" title={file.name}>
          {file.name}
        </p>
      )}
      <p class="specgit-hint" data-testid="file-words">{FILE_WORDS[file.kind]}</p>
      {file.kind !== "other" && <Links path={file.path} actions={actions} />}
    </>
  );
}

function Links({ path, actions }: { path: string; actions: PanelActions }) {
  const opening = usePendingAction();
  const copying = usePendingAction();
  return (
    <div class="specgit-links">
      <button
        type="button"
        class="specgit-button"
        disabled={opening.pending}
        aria-disabled={opening.pending ? "true" : undefined}
        aria-busy={opening.pending ? "true" : undefined}
        onClick={() => opening.run(() => actions.openInSpecgit(path))}
      >
        <Icon name="external-link" />
        Open in specgit
      </button>
      <button
        type="button"
        class="specgit-button"
        disabled={copying.pending}
        aria-disabled={copying.pending ? "true" : undefined}
        aria-busy={copying.pending ? "true" : undefined}
        onClick={() => copying.run(() => actions.copyLink(path))}
      >
        <Icon name="copy" />
        Copy link
      </button>
    </div>
  );
}

function NoNote({ elsewhere, elsewhereOwner, repo, folder }: { elsewhere: PanelState["elsewhere"]; elsewhereOwner?: PanelState["elsewhereOwner"]; repo: string; folder: string }) {
  return (
    <EmptyState icon={elsewhere ? "folder-x" : "file-text"} compact>
      {elsewhere ? outsideFolderWords(folder, repo, elsewhere, elsewhereOwner) : "Open a note to connect it."}
    </EmptyState>
  );
}

function noteLines(state: PanelState, actions: PanelActions, outdated: string | null): ComponentChildren {
  const effectiveStatus = effectiveStatusOf(state);
  const phase = phaseOf(effectiveStatus);
  const choosingBehind = effectiveStatus?.choosing === true && effectiveStatus?.why === "behind";
  const readOnly = phase === "live" && effectiveStatus?.readOnly === true;
  const updateWaiting = phase === "live" && !readOnly && effectiveStatus?.updateWaiting === true;
  const base = state.note?.base === true;
  const unreadable = phase === "live" && !readOnly && effectiveStatus?.unreadable === true;
  const reconnecting = saysReconnecting(state);
  if (!isNotLive(phase) && !reconnecting && !choosingBehind && !readOnly && !updateWaiting && !unreadable) return null;
  return (
    <>
      {choosingBehind && <p class="specgit-hint" data-testid="not-live-why">{forBase(NOT_LIVE.behind, base)}</p>}
      {reconnecting && <p class="specgit-hint" data-testid="reconnecting">{effectiveStatus?.readOnly === true || effectiveStatus?.shut === true ? NOT_LIVE.reconnecting : SAID.keepWriting}</p>}
      {isNotLive(phase) && !reconnecting && <NotLiveWhy status={effectiveStatus} actions={actions} outdated={outdated} base={base} />}
      {readOnly && <p class="specgit-hint">{base ? NOT_LIVE.readOnly(state.repo) : "You can read this note live but not change it."}</p>}
      {unreadable && <p class="specgit-hint" data-testid="base-unreadable">{BASE_UNREADABLE}</p>}
      {updateWaiting && <p class="specgit-hint" data-testid="update-waiting">{UPDATE_WAITING}</p>}
    </>
  );
}

function Top({ bar, repo, tools, reserveSlot = false, children }: { bar?: ComponentChildren; repo?: string; tools?: ComponentChildren; reserveSlot?: boolean; children?: ComponentChildren }) {
  return (
    <div class="specgit-top">
      <div class="specgit-brandbar">
        <span class="specgit-brand">
          <Mark />
          <Wordmark />
        </span>
        {bar}
      </div>
      {repo && (
        <p class="specgit-repo" title={repo} data-testid="panel-repo">
          {repo}
        </p>
      )}
      {tools}
      {reserveSlot ? (
        <div class="specgit-header-slot">
          {children && <div class="specgit-header">{children}</div>}
        </div>
      ) : (
        children && <div class="specgit-header">{children}</div>
      )}
    </div>
  );
}

function Tabs({ ids, tab, tabs, select, badges }: { ids: string; tab: TabId; tabs: ReadonlyArray<{ id: TabId; label: string; icon: string }>; select: (tab: TabId) => void; badges: TabBadges }) {
  const move = (event: KeyboardEvent): void => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    const next = tabs[(tabs.findIndex((candidate) => candidate.id === tab) + step + tabs.length) % tabs.length];
    if (!next) return;
    select(next.id);
    const tablist = event.currentTarget as HTMLElement;
    tablist.win.requestAnimationFrame(() => tablist.doc.getElementById(`${ids}-tab-${next.id}`)?.focus());
  };
  return (
    <div class="specgit-tabs is-two" role="tablist" aria-label="specgit panels" onKeyDown={move}>
      {tabs.map(({ id, label, icon }) => (
        <TabButton key={id} ids={ids} id={id} icon={icon} label={label} selected={tab === id} aria={labelFor(id, label, badges)} tip={tipOf(id)} select={select}>
          <Badge id={id} badges={badges} />
        </TabButton>
      ))}
    </div>
  );
}

function tipOf(id: TabId): { name: string; line: string } {
  return id === "status" ? STATUS_CONTROL_TIPS.statusTab : STATUS_CONTROL_TIPS.commentsTab;
}

function TabButton({ ids, id, icon, label, selected, aria, tip, select, children }: { ids: string; id: TabId; icon: string; label: string; selected: boolean; aria: string; tip: { name: string; line: string } | undefined; select: (tab: TabId) => void; children: ComponentChildren }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useTipOpen(button);
  const touch = useTipTouch(setOpen);
  const tipId = `${ids}-tip-${id}`;
  return (
    <>
      <button
        ref={button}
        type="button"
        role="tab"
        id={`${ids}-tab-${id}`}
        aria-selected={selected}
        aria-controls={`${ids}-panel`}
        aria-label={aria}
        aria-describedby={open && tip ? tipId : undefined}
        tabIndex={selected ? 0 : -1}
        class="specgit-tab"
        {...(tip
          ? {
              onPointerEnter: (event: PointerEvent) => event.pointerType !== "touch" && setOpen(true),
              onPointerLeave: (event: PointerEvent) => event.pointerType !== "touch" && setOpen(false),
              onFocus: (event: FocusEvent) => (event.currentTarget as HTMLElement).matches(":focus-visible") && setOpen(true),
              onBlur: () => setOpen(false),
              ...touch.handlers,
            }
          : {})}
        onClick={tip ? touch.guardClick(() => (setOpen(false), select(id))) : () => select(id)}
      >
        <span class="specgit-tab-icon">
          <Icon name={icon} />
        </span>
        <span class="specgit-tab-label">{label}</span>
        {children}
      </button>
      {tip && open && button.current && (
        <Tip id={tipId} anchor={button.current}>
          <b>{tip.name}</b>
          <span>{tip.line}</span>
        </Tip>
      )}
    </>
  );
}

function labelFor(id: TabId, label: string, badges: TabBadges): string {
  return id === "comments" && badges.comments.open > 0 ? `${label}, ${badges.comments.open} open` : label;
}

function Badge({ id, badges }: { id: TabId; badges: TabBadges }) {
  return id === "comments" && badges.comments.open > 0 ? <span class="specgit-badge is-info">{badges.comments.open}</span> : null;
}
