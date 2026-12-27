import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { STATUS_RESOLVE } from "../review-flow";
import { useSay } from "./say";
import type { ConfirmQuestion, PanelMenuItem } from "./types";

export interface OpenMenu {
  items: readonly PanelMenuItem[];
  anchor: HTMLElement;
  right: number;
  top?: number;
  bottom?: number;
  flush?: boolean;
}

const ITEM_HEIGHT = 36;

function isInlineEmbed(anchor: HTMLElement): boolean {
  if (anchor.ownerDocument.documentElement?.dataset.inlineEmbed === "1") return true;
  for (let node: HTMLElement | null = anchor; node !== null; node = node.parentElement) {
    if (node.getAttribute("data-testid") === "embed-root") {
      return node.getAttribute("data-mode") !== "fullscreen";
    }
  }
  return false;
}

export function placeMenu(root: HTMLElement | null, anchor: HTMLElement, count: number, flush = false): Pick<OpenMenu, "right" | "top" | "bottom"> {
  const box = root ? root.getBoundingClientRect() : { left: 0, top: 0, right: 0, width: 0, height: 4000 };
  const rect = anchor.getBoundingClientRect();
  const right = flush ? 8 : Math.max(4, box.width - (rect.right - box.left));
  const below = rect.bottom - box.top + 2;
  const inlineEmbed = isInlineEmbed(anchor);
  const view = anchor.ownerDocument.defaultView?.innerHeight ?? box.top + box.height;
  if (!inlineEmbed && rect.bottom + 2 + count * ITEM_HEIGHT + 8 > view && rect.top > count * ITEM_HEIGHT) return { right, bottom: box.height - (rect.top - box.top) + 2 };
  return { right, top: below };
}

export function MenuPopover({
  menu,
  rootRef,
  onClose,
  restoreFocus,
}: {
  menu: OpenMenu;
  rootRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  restoreFocus?: (el: HTMLElement) => void;
}) {
  const list = useRef<HTMLDivElement | null>(null);
  const say = useSay();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState<Pick<OpenMenu, "right" | "top" | "bottom">>(() => ({ right: menu.right, top: menu.top, bottom: menu.bottom }));
  useLayoutEffect(() => {
    const win = menu.anchor.ownerDocument.defaultView ?? window;
    const reposition = () => {
      if (!menu.anchor.isConnected) {
        onCloseRef.current();
        return;
      }
      const next = placeMenu(rootRef?.current ?? null, menu.anchor, menu.items.length, menu.flush);
      setPos((prev) => (prev.right === next.right && prev.top === next.top && prev.bottom === next.bottom ? prev : next));
    };
    reposition();
    const frame = win.requestAnimationFrame(reposition);
    win.addEventListener("resize", reposition, { passive: true });
    win.addEventListener("scroll", reposition, { capture: true, passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof win.ResizeObserver === "function") {
      observer = new win.ResizeObserver(reposition);
      const targets = new Set<Element>();
      const root = rootRef?.current;
      if (root) {
        targets.add(root);
        for (const el of root.querySelectorAll(".sp-pinned, .sp-list, .sp-rows")) targets.add(el);
      }
      targets.add(menu.anchor);
      const row = menu.anchor.closest("li, .sp-row");
      if (row) targets.add(row);
      for (const target of targets) observer.observe(target);
    }
    return () => {
      win.cancelAnimationFrame(frame);
      win.removeEventListener("resize", reposition);
      win.removeEventListener("scroll", reposition, { capture: true });
      observer?.disconnect();
    };
  }, [menu.anchor, menu.flush, menu.items.length, rootRef]);
  useEffect(() => {
    const win = menu.anchor.ownerDocument.defaultView ?? window;
    const onDown = (event: Event) => {
      if (!list.current?.contains(event.target as Node | null)) onCloseRef.current();
    };
    win.addEventListener("pointerdown", onDown, true);
    return () => win.removeEventListener("pointerdown", onDown, true);
  }, [menu.anchor]);
  const seenKeys = new Map<string, number>();
  const keyedItems = menu.items.map((item) => {
    const base = `${item.reason ? "why" : "item"}:${item.key ?? item.label}`;
    const seen = seenKeys.get(base) ?? 0;
    seenKeys.set(base, seen + 1);
    return { item, reactKey: seen === 0 ? base : `${base}#${seen}` };
  });
  const focusKey = keyedItems
    .map(({ item, reactKey }) => `${item.reason ? "w" : item.disabled ? "d" : "e"}:${reactKey}`)
    .join("\0");
  const prevAnchor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const container = list.current;
    if (!container) return;
    const opened = prevAnchor.current !== menu.anchor;
    prevAnchor.current = menu.anchor;
    const doc = container.ownerDocument;
    const active = doc.activeElement;
    const inContainer = active !== null && container.contains(active);
    if (active !== null && inContainer && active.matches("[role=menuitem]:not(:disabled)")) return;
    const canClaimFocus =
      opened ||
      inContainer ||
      active === menu.anchor ||
      active === null ||
      active === doc.body ||
      active === doc.documentElement;
    if (!canClaimFocus) return;
    const target = opened
      ? (container.querySelector<HTMLElement>("[role=menuitem]:not(:disabled)") ?? container)
      : (container.querySelector<HTMLElement>("[role=menuitem]:not(:disabled):not(.sp-danger):not([data-sp-caution])") ?? container);
    target.focus();
  }, [menu.anchor, focusKey]);
  const move = (by: number | "home") => {
    const enabled = Array.from(list.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)") ?? []);
    const all = enabled.length > 0 ? enabled : Array.from(list.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
    if (all.length === 0) return;
    if (by === "home") {
      all[0]?.focus();
      return;
    }
    const at = all.indexOf(list.current?.ownerDocument.activeElement as HTMLElement);
    const next = at < 0 ? (by < 0 ? all.length - 1 : 0) : (at + by + all.length) % all.length;
    all[next]?.focus();
  };
  return (
    <div
      ref={list}
      role="menu"
      tabIndex={-1}
      className="sp-menu"
      style={{ right: pos.right, ...(pos.bottom === undefined ? { top: pos.top } : { bottom: pos.bottom }) }}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home") {
          event.preventDefault();
          move(event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : "home");
        } else if (event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          onClose();
          (restoreFocus ?? ((el: HTMLElement) => el.focus()))(menu.anchor);
        }
      }}
    >
      {keyedItems.map(({ item, reactKey }) => item.reason ? (
        <div key={reactKey} role="none" className="sp-menu-why">
          {say(item.label)}
        </div>
      ) : (
        <button
          key={reactKey}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          data-sp-caution={item.caution ? "true" : undefined}
          className={item.danger ? "sp-menu-item sp-danger" : "sp-menu-item"}
          onClick={() => {
            if (item.disabled) return;
            onClose();
            item.run();
          }}
        >
          {item.verbatim ?? say(item.label)}
        </button>
      ))}
    </div>
  );
}

export function ConfirmDialog({ question, onChoose }: { question: ConfirmQuestion; onChoose: (id: string) => void }) {
  const box = useRef<HTMLDivElement | null>(null);
  const say = useSay();
  useEffect(() => {
    box.current?.querySelector<HTMLElement>(".sp-primary, button")?.focus();
  }, []);
  const hasCancel = question.choices.some((choice) => choice.id === "" || choice.id === "cancel" || choice.label === STATUS_RESOLVE.cancel);
  return (
    <div
      className="sp-scrim"
      onClick={(event) => {
        if (event.target === event.currentTarget) onChoose("");
      }}
      onKeyDown={(event) => event.key === "Escape" && onChoose("")}
    >
      <div ref={box} role="dialog" aria-modal="true" aria-label={say(question.title)} className="sp-dialog">
        <p className="sp-dialog-title">{say(question.title)}</p>
        {question.body ? <p className="sp-dialog-body">{say(question.body)}</p> : null}
        <div className="sp-dialog-buttons">
          {!hasCancel ? (
            <button type="button" className="sp-btn" onClick={() => onChoose("")}>
              {say(STATUS_RESOLVE.cancel)}
            </button>
          ) : null}
          {question.choices.map((choice) => (
            <button key={choice.id} type="button" className={choice.primary ? "sp-btn sp-primary" : "sp-btn"} onClick={() => onChoose(choice.id)}>
              {say(choice.label)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
