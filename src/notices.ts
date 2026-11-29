import { Notice } from "obsidian";

export const ACTION_MS = 15_000;

const STACK_GAP_PX = 8;
const stacked: HTMLElement[] = [];
const keyed = new Map<string, Notice>();
let stackWatch: MutationObserver | null = null;

function isLiveNotice(notice: Notice): boolean {
  return notice.containerEl.isConnected || notice.messageEl.isConnected;
}

function restack(): void {
  for (let i = stacked.length - 1; i >= 0; i--) if (!stacked[i]!.isConnected) stacked.splice(i, 1);
  for (const [k, notice] of keyed) if (!isLiveNotice(notice)) keyed.delete(k);
  let lift = 0;
  for (let i = stacked.length - 1; i >= 0; i--) {
    stacked[i]!.style.setProperty("--specgit-notice-lift", `${lift}px`);
    lift += stacked[i]!.offsetHeight + STACK_GAP_PX;
  }
  if (stacked.length === 0) {
    stackWatch?.disconnect();
    stackWatch = null;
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

function stack(notice: Notice): void {
  const box = notice.containerEl;
  box.classList.add("specgit-notice-lasting-host");
  stacked.push(box);
  const container = box.parentElement;
  if (container && !stackWatch) {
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
  if (lasting && notice.messageEl?.ownerDocument) {
    const doc = notice.messageEl.ownerDocument;
    const body = doc.createElement("span");
    body.className = "specgit-notice-body";
    words = doc.createElement("span");
    words.textContent = message;
    body.append(words);
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "specgit-notice-link specgit-notice-dismiss";
    button.textContent = "Dismiss";
    button.setAttribute("aria-label", "Dismiss");
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (dismissed) return;
      dismissed = true;
      untrackKeyed(key, notice);
      notice.hide();
      restack();
      onDismiss?.();
    });
    body.append(button);
    notice.messageEl.replaceChildren(body);
  }
  trackKeyed(key, notice);
  if (lasting) stack(notice);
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

export function showNoticeWithAction(message: string, label: string, run: () => void, lasting = false, key?: string, onDismiss?: () => void): NoticeHandle {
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
    if (lasting) stack(notice);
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

export function showNoticeWithActions(message: string, actions: ReadonlyArray<{ label: string; run: () => void }>, lasting = true, key?: string, onDismiss?: () => void): { shown(): boolean; hide(): void } {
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
  if (lasting) stack(notice);
  return {
    shown: () => notice.messageEl.isConnected,
    hide: () => {
      untrackKeyed(key, notice);
      notice.hide();
      restack();
    },
  };
}
