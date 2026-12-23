const DOUBLE_TAP_MS = 500;

let pressed: { bar: Element; rect: DOMRect; at: number; stop: () => void } | null = null;

function onMoved(win: Window, signals: readonly string[], moved: () => void): () => void {
  const width = win.innerWidth;
  const resized = (): void => {
    if (win.innerWidth !== width) moved();
  };
  for (const type of signals) win.addEventListener(type, moved, true);
  win.addEventListener("resize", resized);
  return () => {
    for (const type of signals) win.removeEventListener(type, moved, true);
    win.removeEventListener("resize", resized);
  };
}

function forget(): void {
  pressed?.stop();
  pressed = null;
}

export function pressedHere(bar: Element): void {
  forget();
  const win = bar.ownerDocument.defaultView;
  if (win === null) return;
  pressed = { bar, rect: bar.getBoundingClientRect(), at: Date.now(), stop: onMoved(win, ["scroll"], forget) };
}

export function shieldWhereLeft(bar: Element): void {
  if (pressed?.bar !== bar) return;
  const { rect, at } = pressed;
  forget();
  const win = bar.ownerDocument.defaultView;
  if (win === null || Date.now() - at > DOUBLE_TAP_MS || rect.width === 0 || rect.height === 0) return;
  const shield = bar.ownerDocument.body.createDiv({ cls: "specgit-tap-shield", attr: { "aria-hidden": "true" } });
  shield.style.left = `${rect.left}px`;
  shield.style.top = `${rect.top}px`;
  shield.style.width = `${rect.width}px`;
  shield.style.height = `${rect.height}px`;
  shield.addEventListener("mousedown", (event) => event.preventDefault());
  const drop = (): void => {
    shield.remove();
    stop();
  };
  const stop = onMoved(win, ["wheel", "touchmove"], drop);
  win.setTimeout(drop, DOUBLE_TAP_MS);
}
