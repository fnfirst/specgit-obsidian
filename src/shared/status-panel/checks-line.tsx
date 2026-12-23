import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

type Drawn = { words: string | null; room: number | undefined; gone: boolean };

const drawnNow = (words: string | null): Drawn => ({ words, room: undefined, gone: false });

const inUse = (panel: HTMLElement, touch: boolean): boolean => (touch ? panel.getClientRects().length > 0 : panel.matches(":hover, :focus-within"));

function heightWith(box: HTMLElement, words: string): number {
  const probe = box.cloneNode(true) as HTMLElement;
  probe.removeAttribute("data-testid");
  probe.removeAttribute("role");
  Object.assign(probe.style, { position: "absolute", visibility: "hidden", minHeight: "0", width: `${box.offsetWidth}px` });
  probe.firstElementChild!.textContent = words;
  box.after(probe);
  const height = probe.offsetHeight;
  probe.remove();
  return height;
}

export function ChecksLine({ words, covered, touch, root }: { words: string | null; covered: boolean; touch: boolean; root: RefObject<HTMLElement | null> }) {
  const box = useRef<HTMLParagraphElement>(null);
  const newest = useRef(words);
  newest.current = words;
  const [drawn, setDrawn] = useState<Drawn>(() => drawnNow(words));

  useLayoutEffect(() => {
    const panel = root.current;
    if (covered || !panel || !inUse(panel, touch)) return setDrawn(drawnNow(words));
    const shown = box.current;
    if (!shown) return;
    if (words === null) return setDrawn((was) => ({ ...was, gone: true }));
    const room = shown.offsetHeight;
    if (heightWith(shown, words) <= room) setDrawn({ words, room, gone: false });
  }, [words, covered, touch, root]);

  useEffect(() => {
    const panel = root.current;
    if (!panel) return;
    const release = () => setDrawn(drawnNow(newest.current));
    const left = () => {
      if (!touch && !panel.matches(":focus-within")) release();
    };
    const blurred = (event: FocusEvent) => {
      if (!touch && !panel.contains(event.relatedTarget as Node | null) && !panel.matches(":hover")) release();
    };
    const Observer = panel.ownerDocument.defaultView?.IntersectionObserver;
    const hidden = Observer
      ? new Observer((seen) => {
          if (seen.at(-1)?.isIntersecting === false) release();
        })
      : null;
    panel.addEventListener("pointerleave", left);
    panel.addEventListener("focusout", blurred);
    hidden?.observe(panel);
    return () => {
      panel.removeEventListener("pointerleave", left);
      panel.removeEventListener("focusout", blurred);
      hidden?.disconnect();
    };
  }, [touch, root]);

  if (covered || drawn.words === null) return null;
  return (
    <p ref={box} className="sp-card-warning" {...(drawn.gone ? { "aria-hidden": true } : { role: "status", "data-testid": "sp-card-warning" })} style={{ minHeight: drawn.room, visibility: drawn.gone ? "hidden" : undefined }}>
      <span>{drawn.words}</span>
    </p>
  );
}
