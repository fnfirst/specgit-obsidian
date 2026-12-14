export const KEYBOARD_GAP_PX = 16;

export const MIN_SCROLL_PX = 4;

export const RELEASE_MS = 120;

interface Span {
  top: number;
  bottom: number;
}

interface KeepOptions {
  reach?: Element | null;
  dock?: HTMLElement | null;
}

interface Hold {
  own: number;
  dock: HTMLElement | null;
  owner: symbol;
  timer?: number;
}

const KEYBOARD_SHOWN = ["keyboardWillShow", "keyboardDidShow"] as const;
const VISUAL_VIEWPORT_MIN_PX = 100;
const holds = new WeakMap<HTMLElement, Hold>();
const activeStops = new WeakMap<HTMLElement, () => void>();
const eventHeights = new WeakMap<Window, number>();
const typers = new Set<HTMLElement>();
const typingListeners = new Set<() => void>();

export const typing = {
  is: (): boolean => typers.size > 0,
  subscribe: (listener: () => void): (() => void) => {
    typingListeners.add(listener);
    return () => void typingListeners.delete(listener);
  },
};

function cssKeyboardHeight(view: Window, element: Element | null): number {
  if (!element) return 0;
  const height = parseFloat(view.getComputedStyle(element).getPropertyValue("--keyboard-height"));
  return height > 0 ? height : 0;
}

export function keyboardHeightOf(doc: Document): number {
  const view = doc.defaultView;
  if (!view) return 0;
  const rootHeight = cssKeyboardHeight(view, doc.documentElement);
  if (rootHeight > 0) return rootHeight;
  const bodyHeight = cssKeyboardHeight(view, doc.body);
  if (bodyHeight > 0) return bodyHeight;
  const fromEvent = eventHeights.get(view) ?? 0;
  if (fromEvent > 0) return fromEvent;
  const viewportHeight = view.visualViewport?.height;
  if (typeof viewportHeight === "number" && Number.isFinite(viewportHeight)) {
    const shrunk = Math.max(0, Math.round(view.innerHeight - viewportHeight));
    if (shrunk >= VISUAL_VIEWPORT_MIN_PX) return shrunk;
  }
  return 0;
}

export function coveredBy(scrollerBottom: number, keyboardTop: number): number {
  return Math.max(0, scrollerBottom - keyboardTop);
}

export function scrollDeltaFor(reach: Span, scroller: Span, coveredFrom: number): number {
  const visibleBottom = Math.min(scroller.bottom, coveredFrom) - KEYBOARD_GAP_PX;
  const visibleTop = scroller.top;
  let delta = 0;
  if (reach.bottom > visibleBottom) delta = Math.min(reach.bottom - visibleBottom, reach.top - visibleTop);
  else if (reach.top < visibleTop) delta = reach.top - visibleTop;
  return Math.abs(delta) < MIN_SCROLL_PX ? 0 : delta;
}

const spanOf = (element: Element): Span => {
  const { top, bottom } = element.getBoundingClientRect();
  return { top, bottom };
};

function scrollerOf(field: HTMLElement): HTMLElement | null {
  for (let element = field.parentElement; element; element = element.parentElement) {
    const { overflowY } = field.win.getComputedStyle(element);
    if (overflowY === "auto" || overflowY === "scroll") return element;
  }
  return null;
}

function release(scroller: HTMLElement): void {
  const hold = holds.get(scroller);
  if (!hold) return;
  scroller.win.clearTimeout(hold.timer);
  scroller.style.removeProperty("padding-bottom");
  hold.dock?.style.removeProperty("bottom");
  holds.delete(scroller);
  if (typers.delete(scroller)) {
    if (typers.size === 0) eventHeights.delete(scroller.win);
    typingListeners.forEach((listener) => listener());
  }
}

export function keepAboveKeyboard(field: HTMLElement, options: KeepOptions = {}): () => void {
  const { doc, win } = field;
  if (!doc.body.classList.contains("is-phone")) return () => undefined;
  const scroller = scrollerOf(field);
  if (!scroller) return () => undefined;
  activeStops.get(field)?.();
  const owner = Symbol("keyboard-hold");
  const reach = options.reach ?? field;
  const dock = options.dock ?? null;
  const existing = holds.get(scroller);
  if (existing) {
    win.clearTimeout(existing.timer);
    existing.owner = owner;
  }

  let observer: MutationObserver | null = null;
  let sizes: ResizeObserver | null = null;
  let stopped = false;
  let hiding = false;
  let sawKeyboard = false;

  const engage = (): Hold => {
    const hold = holds.get(scroller) ?? { own: parseFloat(win.getComputedStyle(scroller).paddingBottom) || 0, dock: null, owner };
    hold.owner = owner;
    if (hold.dock !== dock) hold.dock?.style.removeProperty("bottom");
    hold.dock = dock;
    holds.set(scroller, hold);
    if (!typers.has(scroller)) {
      typers.add(scroller);
      typingListeners.forEach((listener) => listener());
    }
    return hold;
  };
  const place = (): void => {
    const hold = engage();
    const height = keyboardHeightOf(doc);
    if (height === 0) return;
    sawKeyboard = true;
    const keyboardTop = win.innerHeight - height;
    const covered = coveredBy(scroller.getBoundingClientRect().bottom, keyboardTop);
    scroller.setCssProps({ "padding-bottom": `${hold.own + covered}px` });
    dock?.setCssProps({ bottom: `${covered}px` });
    const coveredFrom = dock ? Math.min(keyboardTop, dock.getBoundingClientRect().top) : keyboardTop;
    const delta = scrollDeltaFor(spanOf(reach), spanOf(scroller), coveredFrom);
    if (delta !== 0) scroller.scrollTop += delta;
  };
  const onViewportResize = (): void => {
    if (stopped || hiding || !field.isConnected) return;
    if (keyboardHeightOf(doc) > 0) return place();
    if (!sawKeyboard) return;
    sawKeyboard = false;
    if (holds.get(scroller)?.owner === owner) release(scroller);
  };
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    for (const type of KEYBOARD_SHOWN) win.removeEventListener(type, shown);
    win.removeEventListener("keyboardWillHide", hidden);
    win.visualViewport?.removeEventListener("resize", onViewportResize);
    field.removeEventListener("blur", left);
    observer?.disconnect();
    observer = null;
    sizes?.disconnect();
    sizes = null;
    if (activeStops.get(field) === stop) activeStops.delete(field);
  };
  const cleanup = (): void => {
    stop();
    if (holds.get(scroller)?.owner === owner) release(scroller);
  };
  const shown = (event: Event): void => {
    const raw = (event as { keyboardHeight?: unknown }).keyboardHeight;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) eventHeights.set(win, raw);
    hiding = false;
    if (field.isConnected) return place();
    cleanup();
  };
  const hidden = (): void => {
    eventHeights.delete(win);
    hiding = true;
    sawKeyboard = false;
    if (holds.get(scroller)?.owner === owner) release(scroller);
    if (!field.isConnected) stop();
  };
  const left = (): void => {
    stop();
    const hold = holds.get(scroller);
    if (hold && hold.owner === owner) {
      hold.timer = win.setTimeout(() => {
        if (holds.get(scroller)?.owner === owner) release(scroller);
      }, RELEASE_MS);
    }
  };

  activeStops.set(field, stop);
  for (const type of KEYBOARD_SHOWN) win.addEventListener(type, shown);
  win.addEventListener("keyboardWillHide", hidden);
  win.visualViewport?.addEventListener("resize", onViewportResize);
  field.addEventListener("blur", left);
  if (typeof MutationObserver === "function") {
    observer = new MutationObserver(() => {
      if (!field.isConnected) cleanup();
    });
    observer.observe(doc.body, { childList: true, subtree: true });
  }
  if (typeof ResizeObserver === "function") {
    sizes = new ResizeObserver(() => {
      if (!stopped && !hiding && field.isConnected) place();
    });
    sizes.observe(scroller, { box: "border-box" });
  }
  place();
  return cleanup;
}
