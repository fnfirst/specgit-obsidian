import { keyboardHeightOf } from "../phone/above-keyboard";

const HOLD_MS = 700;
const VIEWPORT_MIN_PX = 100;
const EVENTS = ["pointerdown", "touchstart", "pointerup", "touchend", "mousedown", "mouseup", "click"] as const;

export function keyboardTop(doc: Document): number | null {
  const win = doc.defaultView;
  if (!win) return null;
  const viewport = win.visualViewport;
  const seen = viewport ? viewport.height + viewport.offsetTop : win.innerHeight;
  const covered = Math.max(keyboardHeightOf(doc) - (viewport?.offsetTop ?? 0), win.innerHeight - seen >= VIEWPORT_MIN_PX ? win.innerHeight - seen : 0);
  return covered > 0 ? win.innerHeight - covered : null;
}

export function guardTaps(win: Window, top: number, ours: () => boolean): () => void {
  let [swallowing, down, expired] = [false, false, false];
  const release = (): void => {
    win.clearTimeout(timer);
    for (const name of EVENTS) win.removeEventListener(name, heard, true);
    win.removeEventListener("pointercancel", ended, true);
  };
  const ended = (): void => {
    if (ours() || !down) return;
    down = false;
    if (expired) timer = win.setTimeout(release, 0);
  };
  const heard = (event: Event): void => {
    if (ours()) return;
    if (event.type === "pointerdown" && (event as PointerEvent).isPrimary) {
      swallowing = !expired && (event as PointerEvent).clientY >= top;
      down = swallowing;
    }
    if (!swallowing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "pointerup") ended();
  };
  for (const name of EVENTS) win.addEventListener(name, heard, { capture: true, passive: false });
  win.addEventListener("pointercancel", ended, true);
  let timer = win.setTimeout(() => {
    expired = true;
    if (!down) release();
  }, HOLD_MS);
  return release;
}
