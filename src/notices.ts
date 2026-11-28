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

export function showNotice(message: string, lasting = false, key?: string): void {
  replaceKeyed(key);
  const notice = new Notice(message, lasting ? 0 : undefined);
  trackKeyed(key, notice);
  if (lasting) stack(notice);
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

export function showNoticeWithAction(message: string, label: string, run: () => void, lasting = false, key?: string): NoticeHandle {
  const duration = lasting ? 0 : ACTION_MS;
  let words: HTMLElement | null = null;
  let current: Notice;
  let acted = false;
  const act = (): void => {
    if (acted) return;
    acted = true;
    untrackKeyed(key, current);
    current.hide();
    run();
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

export function showNoticeWithActions(message: string, actions: ReadonlyArray<{ label: string; run: () => void }>, lasting = true, key?: string): { shown(): boolean; hide(): void } {
  replaceKeyed(key);
  const notice: Notice = new Notice(
    createFragment((fragment) => {
      const body = fragment.createSpan({ cls: "specgit-notice-body" });
      body.createSpan({ text: message });
      for (const action of actions) {
        body.createEl("a", { text: action.label, cls: "specgit-notice-link", attr: { href: "#", role: "button" } }, (link) =>
          link.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            untrackKeyed(key, notice);
            notice.hide();
            action.run();
          }),
        );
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
