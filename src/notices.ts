import { Notice, requireApiVersion } from "obsidian";
import { FIRST_RUN_PUBLISH_HINT } from "./shared/review-flow";

export const ACTION_MS = 15_000;
const MOBILE_BURST_WINDOW_MS = 5_000;

const STACK_GAP_PX = 8;
const OPEN_STATUS_LABEL = FIRST_RUN_PUBLISH_HINT.openStatus;
const STATUS_ACTION_LABELS = new Set<string>(["Show it", "Show them", OPEN_STATUS_LABEL]);
const stacked: HTMLElement[] = [];
const fading = new WeakSet<HTMLElement>();
const keyed = new Map<string, Notice>();
const onClosedByObsidian = new WeakMap<Notice, () => void>();
let stackWatch: MutationObserver | null = null;
let stackContainer: HTMLElement | null = null;
let awareNotices = false;
let openStatusHandler: (() => void) | null = null;

interface MobileSlot {
  notice: Notice;
  lastAt: number;
  key: string | undefined;
  durationMs: number | undefined;
  lastEntryId: string;
  seen: Set<string>;
  keyEntries: Map<string, string>;
  coalesceable: boolean;
  coalesced: boolean;
  fallbackStatusRun: (() => void) | null;
  activeStatusRun: (() => void) | null;
}

let mobileSlot: MobileSlot | null = null;

function isMobile(): boolean {
  return activeDocument.body.classList.contains("is-mobile");
}

function isNativeNotice(notice: Notice): boolean {
  return requireApiVersion("1.16.0") && notice.containerEl.classList.contains("mod-native");
}

function isLiveNotice(notice: Notice): boolean {
  return notice.containerEl.isConnected || notice.messageEl.isConnected;
}

function hideNotice(notice: Notice, immediate = isMobile()): void {
  notice.hide();
  if (immediate && !isNativeNotice(notice)) notice.containerEl.remove();
}

function clearMobileSlot(notice?: Notice): void {
  if (!mobileSlot) return;
  if (notice !== undefined && mobileSlot.notice !== notice) return;
  mobileSlot = null;
}

function restack(): void {
  for (let i = stacked.length - 1; i >= 0; i--) if (!stacked[i]!.isConnected) stacked.splice(i, 1);
  for (const [k, notice] of keyed) {
    if (isLiveNotice(notice)) continue;
    keyed.delete(k);
    onClosedByObsidian.get(notice)?.();
  }
  if (mobileSlot && !isLiveNotice(mobileSlot.notice)) mobileSlot = null;
  let lift = 0;
  for (const box of [...stacked].reverse().sort((a, b) => Number(fading.has(a)) - Number(fading.has(b)))) {
    box.style.setProperty("--specgit-notice-lift", `${lift}px`);
    lift += box.offsetHeight + STACK_GAP_PX;
  }
  if (stacked.length === 0) {
    stackWatch?.disconnect();
    stackWatch = null;
    stackContainer = null;
  }
}

function replaceKeyed(key: string | undefined): void {
  if (!key) return;
  const prev = keyed.get(key);
  if (!prev) return;
  keyed.delete(key);
  clearMobileSlot(prev);
  if (isLiveNotice(prev)) hideNotice(prev);
  restack();
}

function trackKeyed(key: string | undefined, notice: Notice): void {
  if (!key) return;
  keyed.set(key, notice);
}

function untrackKeyed(key: string | undefined, notice: Notice): void {
  if (key && keyed.get(key) === notice) keyed.delete(key);
}

function closeNotice(key: string | undefined, notice: Notice): void {
  untrackKeyed(key, notice);
  clearMobileSlot(notice);
  hideNotice(notice);
  restack();
}

function stack(notice: Notice, lasting: boolean): void {
  if (!lasting && isNativeNotice(notice)) return;
  const box = notice.containerEl;
  box.classList.add("specgit-notice-lasting-host");
  if (!lasting) fading.add(box);
  if (!lasting && isMobile()) {
    box.addEventListener(
      "click",
      (event) => {
        if ((event.target as Element | null)?.closest("a, button")) return;
        clearMobileSlot(notice);
      },
      { once: true },
    );
  }
  stacked.push(box);
  const container = box.parentElement;
  if (container && (stackWatch === null || stackContainer !== container)) {
    stackWatch?.disconnect();
    stackContainer = container;
    stackWatch = new MutationObserver(restack);
    stackWatch.observe(container, { childList: true });
  }
  restack();
}

export function setNoticeStatusHandler(handler: (() => void) | null): void {
  openStatusHandler = handler;
}

export function clearNotices(): void {
  if (mobileSlot && isLiveNotice(mobileSlot.notice)) hideNotice(mobileSlot.notice, true);
  mobileSlot = null;
  openStatusHandler = null;
  for (const notice of [...keyed.values()]) if (isLiveNotice(notice)) hideNotice(notice, true);
  keyed.clear();
  for (const box of [...stacked]) box.remove();
  stacked.length = 0;
  stackWatch?.disconnect();
  stackWatch = null;
  stackContainer = null;
}

export function dismissNotice(key: string): void {
  replaceKeyed(key);
}

function appendDismiss(container: HTMLElement, onClick: () => void): void {
  container.createEl("button", { text: "Dismiss", cls: "specgit-notice-link specgit-notice-dismiss", attr: { type: "button", "aria-label": "Dismiss" } }, (button) =>
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    }),
  );
}

function buildSingleActionFragment(
  text: string,
  label: string,
  onAct: () => void,
  lasting: boolean,
  onDismissClick: () => void,
): { fragment: DocumentFragment; words: HTMLElement } {
  let words!: HTMLElement;
  const fragment = createFragment((root) => {
    if (!awareNotices) {
      const body = root.createSpan();
      words = body.createSpan({ text });
      body.createEl("button", { text: label, cls: "specgit-notice-action" }, (button) =>
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          onAct();
        }),
      );
      if (lasting) appendDismiss(body, onDismissClick);
      return;
    }
    const body = root.createSpan({ cls: "specgit-notice-body" });
    words = body.createSpan({ text });
    body.createEl("a", { text: label, cls: "specgit-notice-link", attr: { href: "#", role: "button" } }, (link) =>
      link.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        onAct();
      }),
    );
    if (lasting) appendDismiss(body, onDismissClick);
  });
  return { fragment, words };
}

function maxDuration(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function summaryText(count: number, hasStatus: boolean): string {
  return hasStatus ? `${count} updates in Status.` : `${count} updates.`;
}

function statusRunOf(actions: ReadonlyArray<{ label: string; run: () => void }>): (() => void) | null {
  for (const action of actions) if (STATUS_ACTION_LABELS.has(action.label)) return action.run;
  return null;
}

function canUpdateMobileNotice(notice: Notice): boolean {
  return !(mobileSlot?.notice === notice && mobileSlot.coalesced);
}

function updateMobileEntry(notice: Notice, nextEntryId: string): void {
  if (mobileSlot?.notice !== notice || mobileSlot.coalesced) return;
  mobileSlot.seen.delete(mobileSlot.lastEntryId);
  mobileSlot.seen.add(nextEntryId);
  if (mobileSlot.key !== undefined) mobileSlot.keyEntries.set(mobileSlot.key, nextEntryId);
  mobileSlot.lastEntryId = nextEntryId;
}

function createCoalescedMobileNotice(count: number, statusAction: (() => void) | null, durationMs: number | undefined): Notice {
  const message = summaryText(count, statusAction !== null);
  if (!statusAction) return new Notice(message, durationMs);
  let notice!: Notice;
  const { fragment } = buildSingleActionFragment(
    message,
    OPEN_STATUS_LABEL,
    () => {
      clearMobileSlot(notice);
      hideNotice(notice, true);
      restack();
      statusAction();
    },
    false,
    () => undefined,
  );
  notice = new Notice(fragment, durationMs ?? ACTION_MS);
  return notice;
}

function mountNonLasting(input: {
  entryId: string;
  key: string | undefined;
  durationMs: number | undefined;
  coalesce: boolean;
  statusRun: (() => void) | null;
  createVerbatim: () => { notice: Notice; words: HTMLElement | null };
}): { notice: Notice | null; words: HTMLElement | null; coalesced: boolean } {
  if (!isMobile()) {
    const created = input.createVerbatim();
    trackKeyed(input.key, created.notice);
    stack(created.notice, false);
    return { ...created, coalesced: false };
  }
  if (mobileSlot && !isLiveNotice(mobileSlot.notice)) mobileSlot = null;
  const now = Date.now();
  const prev = mobileSlot;
  if (prev) {
    const canCoalesce = input.coalesce && prev.coalesceable && now - prev.lastAt <= MOBILE_BURST_WINDOW_MS;
    if (canCoalesce) {
      if (prev.coalesced && prev.seen.has(input.entryId)) {
        return { notice: null, words: null, coalesced: true };
      }
      if (!prev.coalesced && prev.seen.has(input.entryId)) {
        untrackKeyed(prev.key, prev.notice);
        hideNotice(prev.notice, true);
        mobileSlot = null;
        restack();
      } else {
        const prevCount = prev.seen.size;
        if (input.key !== undefined) {
          const prevEntry = prev.keyEntries.get(input.key);
          if (prevEntry !== undefined) prev.seen.delete(prevEntry);
          prev.keyEntries.set(input.key, input.entryId);
        }
        prev.seen.add(input.entryId);
        const count = prev.seen.size;
        const fallbackStatusRun = prev.fallbackStatusRun ?? input.statusRun;
        const statusAction = openStatusHandler ?? fallbackStatusRun;
        if (prev.coalesced && count === prevCount && statusAction === prev.activeStatusRun) {
          prev.lastAt = now;
          return { notice: null, words: null, coalesced: true };
        }
        const durationMs = maxDuration(prev.durationMs, input.durationMs);
        untrackKeyed(prev.key, prev.notice);
        hideNotice(prev.notice, true);
        restack();
        if (count >= 2) {
          const notice = createCoalescedMobileNotice(count, statusAction, durationMs);
          mobileSlot = {
            notice,
            lastAt: now,
            key: undefined,
            durationMs,
            lastEntryId: input.entryId,
            seen: prev.seen,
            keyEntries: prev.keyEntries,
            coalesceable: true,
            coalesced: true,
            fallbackStatusRun,
            activeStatusRun: statusAction,
          };
          stack(notice, false);
          return { notice: null, words: null, coalesced: true };
        }
      }
    } else {
      untrackKeyed(prev.key, prev.notice);
      hideNotice(prev.notice, true);
      mobileSlot = null;
      restack();
    }
  }
  const created = input.createVerbatim();
  trackKeyed(input.key, created.notice);
  mobileSlot = {
    notice: created.notice,
    lastAt: now,
    key: input.key,
    durationMs: input.durationMs,
    lastEntryId: input.entryId,
    seen: new Set([input.entryId]),
    keyEntries: new Map(input.key !== undefined ? [[input.key, input.entryId]] : []),
    coalesceable: input.coalesce,
    coalesced: false,
    fallbackStatusRun: input.statusRun,
    activeStatusRun: null,
  };
  stack(created.notice, false);
  return { ...created, coalesced: false };
}

function mountNotice(input: {
  lasting: boolean;
  entryId: string;
  key: string | undefined;
  durationMs: number | undefined;
  coalesce: boolean;
  statusRun: (() => void) | null;
  createVerbatim: () => { notice: Notice; words: HTMLElement | null };
}): { notice: Notice | null; words: HTMLElement | null; coalesced: boolean } {
  if (input.lasting) {
    const created = input.createVerbatim();
    trackKeyed(input.key, created.notice);
    stack(created.notice, true);
    return { ...created, coalesced: false };
  }
  return mountNonLasting(input);
}

export function showNotice(message: string, lasting = false, key?: string, onDismiss?: () => void, durationMs?: number, coalesce = false): NoticeHandle {
  replaceKeyed(key);
  let words: HTMLElement | null = null;
  let dismissed = false;
  const createVerbatim = (): { notice: Notice; words: HTMLElement | null } => {
    const notice: Notice = new Notice(message, lasting ? 0 : durationMs);
    if (lasting && notice.messageEl) {
      notice.messageEl.replaceChildren();
      const body = notice.messageEl.createSpan({ cls: "specgit-notice-body" });
      words = body.createSpan({ text: message });
      appendDismiss(body, () => {
        if (dismissed) return;
        dismissed = true;
        closeNotice(key, notice);
        onDismiss?.();
      });
    }
    return { notice, words };
  };
  const mounted = mountNotice({
    lasting,
    entryId: `${message}\0`,
    key,
    durationMs,
    coalesce,
    statusRun: null,
    createVerbatim,
  });
  const notice = mounted.notice;
  const update = ((text: string): void => {
    if (!notice || !canUpdateMobileNotice(notice)) return;
    if (words) words.textContent = text;
    else notice.setMessage(text);
    updateMobileEntry(notice, `${text}\0`);
  }) as NoticeHandle;
  update.hide = () => {
    if (notice) closeNotice(key, notice);
  };
  update.shown = () => notice !== null && notice.messageEl.isConnected;
  return update;
}

export function showProgress(message: string): { set(message: string): void; hide(): void } {
  const notice = new Notice(message, 0);
  return { set: (words) => void notice.setMessage(words), hide: () => notice.hide() };
}

export function setAwareNotices(on: boolean): void {
  awareNotices = on;
}

export type NoticeHandle = ((message: string) => void) & {
  hide(): void;
  shown(): boolean;
  reset?(message: string): void;
};

const lastsUntilDismissed = (lasting: boolean, pinned: boolean): boolean => lasting && (pinned || !awareNotices);

export interface NoticeOptions {
  key?: string;
  onDismiss?: () => void;
  pinned?: boolean;
  coalesce?: boolean;
}

export function showNoticeWithAction(message: string, label: string, run: () => void, wantsLasting = false, { key, onDismiss, pinned = false, coalesce = false }: NoticeOptions = {}): NoticeHandle {
  const lasting = lastsUntilDismissed(wantsLasting, pinned);
  const duration = lasting ? 0 : ACTION_MS;
  let words: HTMLElement | null = null;
  let current: Notice | null = null;
  let acted = false;
  const act = (): void => {
    if (acted) return;
    acted = true;
    if (current) closeNotice(key, current);
    run();
  };
  const dismiss = (): void => {
    if (acted) return;
    acted = true;
    if (current) closeNotice(key, current);
    onDismiss?.();
  };
  const create = (text: string): Notice | null => {
    replaceKeyed(key);
    words = null;
    acted = false;
    const createVerbatim = (): { notice: Notice; words: HTMLElement | null } => {
      const built = buildSingleActionFragment(text, label, act, lasting, dismiss);
      words = built.words;
      const notice = new Notice(built.fragment, duration);
      if (lasting) onClosedByObsidian.set(notice, dismiss);
      return { notice, words: built.words };
    };
    const mounted = mountNotice({
      lasting,
      entryId: `${text}\0${label}`,
      key,
      durationMs: ACTION_MS,
      coalesce,
      statusRun: statusRunOf([{ label, run }]),
      createVerbatim,
    });
    words = mounted.coalesced ? null : mounted.words;
    return mounted.notice;
  };
  current = create(message);
  const update = ((text: string): void => {
    if (!current || !canUpdateMobileNotice(current)) return;
    if (words) void words.setText(text);
    else void current.setMessage(text);
    updateMobileEntry(current, `${text}\0${label}`);
  }) as NoticeHandle;
  update.hide = () => {
    if (current) closeNotice(key, current);
  };
  update.shown = () => current !== null && current.messageEl.isConnected;
  update.reset = (text: string) => {
    const prev = current;
    if (prev) {
      untrackKeyed(key, prev);
      hideNotice(prev);
    }
    current = create(text);
  };
  return update;
}

export function showNoticeWithActions(message: string, actions: ReadonlyArray<{ label: string; run: () => void }>, wantsLasting = true, { key, onDismiss, pinned = false, coalesce = false }: NoticeOptions = {}): { shown(): boolean; hide(): void } {
  const lasting = lastsUntilDismissed(wantsLasting, pinned);
  replaceKeyed(key);
  let closed = false;
  const createVerbatim = (): { notice: Notice; words: HTMLElement | null } => {
    const built = new Notice(
      createFragment((fragment) => {
        const body = fragment.createSpan({ cls: "specgit-notice-body" });
        body.createSpan({ text: message });
        for (const action of actions) {
          body.createEl("a", { text: action.label, cls: "specgit-notice-link", attr: { href: "#", role: "button" } }, (link) =>
            link.addEventListener("click", (event) => {
              event.preventDefault();
              event.stopPropagation();
              if (closed) return;
              closed = true;
              closeNotice(key, built);
              action.run();
            }),
          );
        }
        if (lasting && !actions.some((action) => /^dismiss$/i.test(action.label))) {
          appendDismiss(body, () => {
            if (closed) return;
            closed = true;
            closeNotice(key, built);
            onDismiss?.();
          });
        }
      }),
      lasting ? 0 : ACTION_MS,
    );
    return { notice: built, words: null };
  };
  const notice = mountNotice({
    lasting,
    entryId: `${message}\0${actions.map((action) => action.label).join("|")}`,
    key,
    durationMs: ACTION_MS,
    coalesce,
    statusRun: statusRunOf(actions),
    createVerbatim,
  }).notice;
  return {
    shown: () => notice !== null && notice.messageEl.isConnected,
    hide: () => {
      if (notice) closeNotice(key, notice);
    },
  };
}
