import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Tip, useTipOpen, useTipTouch } from "../brand/tip";
import { shownIn } from "../presence";
import { phaseOf } from "../status";
import { fitHere, shortHere } from "./fit-here";
import type { PanelState } from "./model";

export function HereNames({ status }: { status: PanelState["status"] }) {
  const names = phaseOf(status) !== "live" ? [] : (status?.here ?? []).map((one) => shownIn(one) || one.login).filter((name): name is string => Boolean(name && name.trim() !== ""));
  const all = names.length ? `Editing with ${names.join(", ")}` : "";
  const line = useRef<HTMLParagraphElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const [fitted, setFitted] = useState({ all: "", text: "" });
  const [open, setOpen] = useTipOpen(line);
  const touch = useTipTouch(setOpen);
  const tipId = useId();
  useLayoutEffect(() => {
    const box = line.current;
    const measure = ruler.current;
    if (!box || !measure) return;
    const words = box.firstElementChild as HTMLElement;
    const fit = (): void => {
      if (box.ownerDocument.defaultView?.getComputedStyle(words).position === "absolute") return setFitted({ all, text: all });
      const text = fitHere(names, (candidate) => {
        measure.textContent = candidate;
        return box.clientWidth === 0 || measure.offsetWidth <= box.clientWidth;
      });
      measure.textContent = "";
      setFitted({ all, text });
    };
    fit();
    const Observer = box.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const watching = new Observer(fit);
    watching.observe(box);
    return () => watching.disconnect();
  }, [all]);
  if (!names.length) return null;
  return (
    <>
      <p
        ref={line}
        class="specgit-hint specgit-here"
        data-testid="header-here"
        data-short={shortHere(names)}
        role="status"
        aria-label={all}
        tabIndex={0}
        aria-describedby={open ? tipId : undefined}
        onClick={() => setOpen(true)}
        onPointerEnter={(event: PointerEvent) => event.pointerType !== "touch" && setOpen(true)}
        onPointerLeave={(event: PointerEvent) => event.pointerType !== "touch" && setOpen(false)}
        onFocus={(event: FocusEvent) => (event.currentTarget as HTMLElement).matches(":focus-visible") && setOpen(true)}
        onBlur={() => setOpen(false)}
        {...touch.handlers}
      >
        <span class="specgit-here-words">{fitted.all === all ? fitted.text : all}</span>
        <span ref={ruler} class="specgit-here-ruler" aria-hidden="true" />
      </p>
      {open && line.current && (
        <Tip id={tipId} anchor={line.current} testId="header-here-tip">
          <span>{all}</span>
        </Tip>
      )}
    </>
  );
}
