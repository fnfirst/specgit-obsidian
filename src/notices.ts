import { Notice } from "obsidian";

export const ACTION_MS = 15_000;

const STACK_GAP_PX = 8;
const stacked: HTMLElement[] = [];
const fading = new WeakSet<HTMLElement>();
const keyed = new Map<string, Notice>();
let stackWatch: MutationObserver | null = null;
let stackContainer: HTMLElement | null = null;

function isLiveNotice(notice: Notice): boolean {
  return notice.containerEl.isConnected || notice.messageEl.isConnected;
}

function restack(): void {
  for (let i = stacked.length - 1; i >= 0; i--) if (!stacked[i]!.isConnected) stacked.splice(i, 1);
  for (const [k, notice] of keyed) if (!isLiveNotice(notice)) keyed.delete(k);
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
  if (isLiveNotice(prev)) prev.hide();
  restack();
}

function trackKeyed(key: string | undefined, notice: Notice): void {
  if (!key) return;
  keyed.set(key, notice);
}

function untrackKeyed(key: string | undefined, notice: Notice): void {
  if (key && keyed.get(key) === notice) keyed.delete(key);
}

function stack(notice: Notice, lasting: boolean): void {
  if (!lasting && activeDocument.body.classList.contains("is-mobile")) return;
  const box = notice.containerEl;
  box.classList.add("specgit-notice-lasting-host");
  if (!lasting) fading.add(box);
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

export function showNotice(message: string, lasting = false, key?: string, onDismiss?: () => void, durationMs?: number): NoticeHandle {
  replaceKeyed(key);
  let words: HTMLElement | null = null;
  let dismissed = false;
  const notice: Notice = new Notice(message, lasting ? 0 : durationMs);
  if (lasting && notice.messageEl) {
    notice.messageEl.replaceChildren();
    const body = notice.messageEl.createSpan({ cls: "specgit-notice-body" });
    words = body.createSpan({ text: message });
    appendDismiss(body, () => {
      if (dismissed) return;
      dismissed = true;
      untrackKeyed(key, notice);
      notice.hide();
      restack();
      onDismiss?.();
    });
  }
  trackKeyed(key, notice);
  stack(notice, lasting);
  const update = ((text: string): void => {
    if (words) words.textContent = text;
    else notice.setMessage(text);
  }) as NoticeHandle;
  update.hide = () => {
    untrackKeyed(key, notice);
    notice.hide();
    restack();
  };
  update.shown = () => notice.messageEl.isConnected;
  return update;
}

export function showProgress(message: string): { set(message: string): void; hide(): void } {
  const notice = new Notice(message, 0);
  return { set: (words) => void notice.setMessage(words), hide: () => notice.hide() };
}

let awareNotices = false;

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
}

export function showNoticeWithAction(message: string, label: string, run: () => void, wantsLasting = false, { key, onDismiss, pinned = false }: NoticeOptions = {}): NoticeHandle {
  const lasting = lastsUntilDismissed(wantsLasting, pinned);
  const duration = lasting ? 0 : ACTION_MS;
  let words: HTMLElement | null = null;
  let current: Notice;
  let acted = false;
  const act = (): void => {
    if (acted) return;
    acted = true;
    untrackKeyed(key, current);
    current.hide();
    restack();
    run();
  };
  const dismiss = (): void => {
    if (acted) return;
    acted = true;
    untrackKeyed(key, current);
    current.hide();
    restack();
    onDismiss?.();
  };
  const create = (text: string): Notice => {
    replaceKeyed(key);
    words = null;
    acted = false;
    const notice = new Notice(
      createFragment((fragment) => {
        if (!awareNotices) {
          const body = fragment.createSpan();
          words = body.createSpan({ text });
          body.createEl("button", { text: label, cls: "specgit-notice-action" }, (button) =>
            button.addEventListener("click", (event) => {
              event.stopPropagation();
              act();
            }),
          );
          if (lasting) appendDismiss(body, dismiss);
          return;
        }
        const body = fragment.createSpan({ cls: "specgit-notice-body" });
        words = body.createSpan({ text });
        body.createEl("a", { text: label, cls: "specgit-notice-link", attr: { href: "#", role: "button" } }, (link) =>
          link.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            act();
          }),
        );
        if (lasting) appendDismiss(body, dismiss);
      }),
      duration,
    );
    trackKeyed(key, notice);
    stack(notice, lasting);
    return notice;
  };
  current = create(message);
  const update = ((text: string): void => (words ? void words.setText(text) : void current.setMessage(text))) as NoticeHandle;
  update.hide = () => {
    untrackKeyed(key, current);
    current.hide();
    restack();
  };
  update.shown = () => current.messageEl.isConnected;
  update.reset = (text: string) => {
    untrackKeyed(key, current);
    current.hide();
    current = create(text);
  };
  return update;
}

export function showNoticeWithActions(message: string, actions: ReadonlyArray<{ label: string; run: () => void }>, wantsLasting = true, { key, onDismiss, pinned = false }: NoticeOptions = {}): { shown(): boolean; hide(): void } {
  const lasting = lastsUntilDismissed(wantsLasting, pinned);
  replaceKeyed(key);
  let closed = false;
  const notice: Notice = new Notice(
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
            untrackKeyed(key, notice);
            notice.hide();
            restack();
            action.run();
          }),
        );
      }
      if (lasting && !actions.some((action) => /^dismiss$/i.test(action.label))) {
        appendDismiss(body, () => {
          if (closed) return;
          closed = true;
          untrackKeyed(key, notice);
          notice.hide();
          restack();
          onDismiss?.();
        });
      }
    }),
    lasting ? 0 : ACTION_MS,
  );
  trackKeyed(key, notice);
  stack(notice, lasting);
  return {
    shown: () => notice.messageEl.isConnected,
    hide: () => {
      untrackKeyed(key, notice);
      notice.hide();
      restack();
    },
  };
}
