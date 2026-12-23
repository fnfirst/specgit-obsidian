import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { STATUS_LABELS, type StatusPillState } from "../review-flow";
import { CloseIcon } from "./icons";
import { positionCard } from "./place-card";
import { useSay } from "./say";

const HOVER_MS = 500;
const ARRIVE_HOLD_MS = 300;
const MOVED_PX = 1;
export const OVERLAYS = '[role="menu"], [role="dialog"]:not(.sp-tip), [role="alertdialog"], [aria-modal="true"], .menu, .modal-container, .prompt';
const overlayOpen = (anchor: HTMLElement): boolean => anchor.ownerDocument.querySelector(OVERLAYS) !== null;
const LEAVE_MS = 180;
const CARD_WIDTH = 264;

export type TipPicture = "ladder" | "join" | "group" | "changes" | "held";

export interface TipContent {
  picture?: TipPicture;
  lit?: StatusPillState | null;
  name: string;
  ownName?: true;
  line: string;
  reason?: string;
  link?: { label: string; href: string; sameTab?: boolean; onClick?: () => void };
}

interface OpenTip {
  key: string;
  anchor: HTMLElement;
  content: TipContent;
  pinned: boolean;
}

interface PointerLike {
  currentTarget: HTMLElement;
  pointerType?: string;
  clientX?: number;
  clientY?: number;
}

export interface TipHandlers {
  onPointerEnter: (event: PointerLike) => void;
  onPointerMove: (event: PointerLike) => void;
  onPointerLeave: (event: PointerLike) => void;
  onPointerDown: (event: PointerLike) => void;
  onPointerUp: (event: PointerLike) => void;
  onPointerCancel: () => void;
  onKeyDown: (event: { key: string }) => void;
  onFocus: (event: { currentTarget: HTMLElement }) => void;
  onBlur: () => void;
  "data-sp-tip": string;
}

export interface Tips {
  open: OpenTip | null;
  id: string;
  bind: (key: string, content: TipContent) => TipHandlers;
  toggle: (anchor: HTMLElement, key: string, content: TipContent) => void;
  openAt: (anchor: HTMLElement, key: string, content: TipContent) => void;
  hide: () => void;
  restoreFocus: (el: HTMLElement) => void;
  restoreAfter: <T>(answer: Promise<T>, root: { current: HTMLElement | null }) => Promise<T>;
  holdOpen: () => void;
  scheduleClose: () => void;
}

export function useTips(rootRef: { current: HTMLElement | null }): Tips {
  const id = useId();
  const [open, setOpen] = useState<OpenTip | null>(null);
  const timer = useRef(0);
  const leaveTimer = useRef(0);
  const restoring = useRef(false);
  const pending = useRef<{ anchor: HTMLElement; key: string } | null>(null);
  const arrived = useRef(new WeakMap<Node, number>());
  const held = useRef<{ anchor: HTMLElement; x: number; y: number } | null>(null);
  const lastSeen = useRef<{ x: number; y: number } | null>(null);
  const frozenAt = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const doc = root.ownerDocument;
    const win = doc.defaultView ?? window;
    const watch = new win.MutationObserver((records) => {
      const now = Date.now();
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) {
            arrived.current.set(node, now);
            if (lastSeen.current && !(node as Element).classList?.contains("sp-tip")) frozenAt.current = lastSeen.current;
          }
        }
        if (lastSeen.current) {
          for (const node of record.removedNodes) {
            if (node.nodeType === 1 && !(node as Element).classList?.contains("sp-tip")) frozenAt.current = lastSeen.current;
          }
        }
      }
    });
    watch.observe(root, { childList: true, subtree: true });
    const note = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const pt = { x: event.clientX, y: event.clientY };
      const frozen = frozenAt.current;
      if (frozen && (Math.abs(pt.x - frozen.x) >= MOVED_PX || Math.abs(pt.y - frozen.y) >= MOVED_PX)) {
        frozenAt.current = null;
      }
      lastSeen.current = pt;
    };
    const noteDown = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const pt = { x: event.clientX, y: event.clientY };
      frozenAt.current = pt;
      lastSeen.current = pt;
    };
    const noteClick = (event: MouseEvent) => {
      if (event.detail > 0) {
        const pt = { x: event.clientX, y: event.clientY };
        frozenAt.current = pt;
        lastSeen.current = pt;
      } else if (lastSeen.current) {
        frozenAt.current = lastSeen.current;
      }
    };
    doc.addEventListener("pointermove", note, true);
    doc.addEventListener("pointerdown", noteDown, true);
    doc.addEventListener("click", noteClick, true);
    return () => {
      watch.disconnect();
      doc.removeEventListener("pointermove", note, true);
      doc.removeEventListener("pointerdown", noteDown, true);
      doc.removeEventListener("click", noteClick, true);
    };
  }, [rootRef]);

  const justArrived = useCallback(
    (anchor: HTMLElement): boolean => {
      const now = Date.now();
      for (let node: Node | null = anchor; node && node !== rootRef.current?.parentNode; node = node.parentNode) {
        const at = arrived.current.get(node);
        if (at !== undefined && now - at < ARRIVE_HOLD_MS) return true;
      }
      return false;
    },
    [rootRef],
  );

  const clearLeave = useCallback(() => {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = 0;
  }, []);

  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    clearLeave();
    pending.current = null;
    setOpen(null);
  }, [clearLeave]);
  useEffect(() => {
    if (open && (!open.anchor.isConnected || open.anchor.getAttribute("data-sp-tip") !== open.key)) hide();
    if (pending.current && (!pending.current.anchor.isConnected || pending.current.anchor.getAttribute("data-sp-tip") !== pending.current.key)) {
      window.clearTimeout(timer.current);
      pending.current = null;
    }
  });
  const later = useCallback((ms: number, anchor: HTMLElement, key: string, run: () => void) => {
    window.clearTimeout(timer.current);
    clearLeave();
    pending.current = { anchor, key };
    timer.current = window.setTimeout(() => {
      pending.current = null;
      if (!anchor.isConnected || anchor.getAttribute("data-sp-tip") !== key || overlayOpen(anchor)) return;
      run();
    }, ms);
  }, [clearLeave]);
  useEffect(() => () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(leaveTimer.current);
    pending.current = null;
  }, []);

  const scheduleClose = useCallback(() => {
    clearLeave();
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = 0;
      setOpen((now) => (now?.pinned ? now : null));
    }, LEAVE_MS);
  }, [clearLeave]);

  const restoreFocus = useCallback((el: HTMLElement) => {
    restoring.current = true;
    try {
      el.focus();
    } finally {
      restoring.current = false;
    }
  }, []);

  const restoreAfter = useCallback(
    <T,>(answer: Promise<T>, root: { current: HTMLElement | null }): Promise<T> => {
      const opener = root.current?.ownerDocument.activeElement as HTMLElement | null;
      void answer.then(() => {
        hide();
        if (opener && opener.isConnected && root.current?.contains(opener)) restoreFocus(opener);
      }, () => undefined);
      return answer;
    },
    [hide, restoreFocus],
  );

  const dismiss = useCallback(() => {
    window.clearTimeout(timer.current);
    clearLeave();
    pending.current = null;
    setOpen((now) => (now?.pinned ? now : null));
  }, [clearLeave]);

  const place = useCallback((anchor: HTMLElement, key: string, content: TipContent, pinned: boolean): OpenTip => ({ key, anchor, content, pinned }), []);

  useEffect(() => {
    if (!open) return;
    const win = rootRef.current?.ownerDocument.defaultView ?? window;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        hide();
      }
    };
    const onDown = (event: Event) => {
      const mark = (event.target as Element | null)?.closest?.("[data-sp-tip]")?.getAttribute("data-sp-tip") ?? null;
      if (mark !== open.key) hide();
    };
    win.addEventListener("keydown", onKey, true);
    win.addEventListener("pointerdown", onDown, true);
    const onScroll = (event: Event) => {
      if (rootRef.current?.contains(event.target as Node | null)) hide();
    };
    win.addEventListener("scroll", onScroll, true);
    const onClick = (event: Event) => {
      if (!open.pinned && open.anchor.contains(event.target as Node | null)) hide();
    };
    win.addEventListener("click", onClick, true);
    return () => {
      win.removeEventListener("click", onClick, true);
      win.removeEventListener("keydown", onKey, true);
      win.removeEventListener("pointerdown", onDown, true);
      win.removeEventListener("scroll", onScroll, true);
    };
  }, [hide, open, rootRef]);

  const bind = useCallback(
    (key: string, content: TipContent): TipHandlers => ({
      "data-sp-tip": key,
      onPointerEnter: (event) => {
        if (event.pointerType === "touch") return;
        clearLeave();
        const anchor = event.currentTarget;
        const at = { x: event.clientX ?? 0, y: event.clientY ?? 0 };
        const frozen = frozenAt.current;
        const frozenHere = frozen !== null && Math.abs(at.x - frozen.x) < MOVED_PX && Math.abs(at.y - frozen.y) < MOVED_PX;
        if (frozen !== null && !frozenHere) frozenAt.current = null;
        const before = lastSeen.current;
        const stayed = !before || (Math.abs(at.x - before.x) < MOVED_PX && Math.abs(at.y - before.y) < MOVED_PX);
        if (frozenHere || (stayed && justArrived(anchor))) {
          window.clearTimeout(timer.current);
          pending.current = null;
          held.current = { anchor, ...at };
          return;
        }
        later(HOVER_MS, anchor, key, () => setOpen(place(anchor, key, content, false)));
      },
      onPointerMove: (event) => {
        const was = held.current;
        const anchor = event.currentTarget;
        if (event.pointerType === "touch" || !was || was.anchor !== anchor) return;
        if (Math.abs((event.clientX ?? 0) - was.x) < MOVED_PX && Math.abs((event.clientY ?? 0) - was.y) < MOVED_PX) return;
        held.current = null;
        later(HOVER_MS, anchor, key, () => setOpen(place(anchor, key, content, false)));
      },
      onPointerLeave: (event) => {
        if (event.pointerType === "touch") return;
        held.current = null;
        window.clearTimeout(timer.current);
        pending.current = null;
        if (content.link) scheduleClose();
        else setOpen((now) => (now?.pinned ? now : null));
      },
      onPointerDown: dismiss,
      onPointerUp: () => undefined,
      onPointerCancel: hide,
      onKeyDown: (event) => {
        if (event.key === "Enter" || event.key === " ") dismiss();
      },
      onFocus: (event) => {
        const anchor = event.currentTarget;
        if (anchor.matches(":focus-visible") && !overlayOpen(anchor) && !restoring.current) {
          clearLeave();
          setOpen(place(anchor, key, content, false));
        }
      },
      onBlur: () => {
        window.clearTimeout(timer.current);
        pending.current = null;
        if (content.link) scheduleClose();
        else setOpen((now) => (now?.pinned ? now : null));
      },
    }),
    [clearLeave, dismiss, hide, justArrived, later, place, scheduleClose],
  );

  const toggle = useCallback(
    (anchor: HTMLElement, key: string, content: TipContent) => {
      window.clearTimeout(timer.current);
      clearLeave();
      pending.current = null;
      setOpen((now) => (now?.pinned && now.key === key ? null : place(anchor, key, content, true)));
    },
    [clearLeave, place],
  );
  const openAt = useCallback(
    (anchor: HTMLElement, key: string, content: TipContent) => {
      clearLeave();
      setOpen(place(anchor, key, content, true));
    },
    [clearLeave, place],
  );

  return useMemo(
    () => ({ open, id, bind, toggle, openAt, hide, restoreFocus, restoreAfter, holdOpen: clearLeave, scheduleClose }),
    [open, id, bind, toggle, openAt, hide, restoreFocus, restoreAfter, clearLeave, scheduleClose],
  );
}

const LADDER: readonly StatusPillState[] = ["draft", "in-review", "ready", "published"];

function Picture({ content }: { content: TipContent }) {
  if (content.picture === "ladder") {
    return (
      <ol className="sp-ladder" aria-hidden="true">
        {LADDER.map((step) => (
          <li key={step} data-lit={content.lit === step ? "" : undefined} />
        ))}
      </ol>
    );
  }
  const common = { className: "sp-tip-art", width: 224, height: 44, viewBox: "0 0 224 44", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
  switch (content.picture) {
    case "join":
      return (
        <svg {...common}>
          <rect x="30" y="8" width="164" height="28" rx="5" />
          <path d="M44 18h60M44 26h40" />
          <path d="M120 16v12" className="sp-art-live" />
          <path d="M150 14v14" className="sp-art-accent" />
        </svg>
      );
    case "group":
      return (
        <svg {...common}>
          <path d="M70 9h70M70 22h70M70 35h70" />
          <path d="M150 7h6v30h-6M156 22h12" className="sp-art-accent" />
        </svg>
      );
    case "changes":
      return (
        <svg {...common}>
          <path d="M30 12h164M30 22h164M30 32h100" />
          <path d="M30 22h164" className="sp-art-accent" strokeWidth={6} opacity={0.35} />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <rect x="94" y="20" width="36" height="20" rx="4" />
          <path d="M101 20v-5a11 11 0 0 1 22 0v5" />
        </svg>
      );
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function safeTipHref(raw: string): string | null {
  if (typeof raw !== "string") return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (/^\/(?![/\\])/.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.username !== "" || url.password !== "") return null;
    if (url.protocol === "https:") return url.hostname !== "" ? url.href : null;
    if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ? url.href : null;
    return null;
  } catch {
    return null;
  }
}

export function TipCard({
  tip,
  id,
  root,
  onOpenUrl,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: {
  tip: OpenTip;
  id: string;
  root: { current: HTMLElement | null };
  onOpenUrl?: (url: string) => void;
  onClose?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useLayoutEffect(() => {
    const win = tip.anchor.ownerDocument.defaultView ?? window;
    const reposition = () => {
      if (!tip.anchor.isConnected) {
        onCloseRef.current?.();
        return;
      }
      const rect = tip.anchor.getBoundingClientRect();
      const hasBox = rect.width > 0 || rect.height > 0;
      if (hasBox && win.innerWidth > 0 && win.innerHeight > 0 && (rect.bottom <= 0 || rect.top >= win.innerHeight || rect.right <= 0 || rect.left >= win.innerWidth)) {
        onCloseRef.current?.();
        return;
      }
      if (card.current) positionCard(card.current, tip.anchor, root.current);
    };
    reposition();
    const frame = win.requestAnimationFrame(reposition);
    win.addEventListener("resize", reposition, { passive: true });
    win.visualViewport?.addEventListener("resize", reposition, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof win.ResizeObserver === "function") {
      observer = new win.ResizeObserver(reposition);
      const targets = new Set<Element>();
      const container = root.current;
      if (container) {
        targets.add(container);
        for (const el of container.querySelectorAll(".sp-pinned, .sp-list, .sp-rows")) targets.add(el);
      }
      targets.add(tip.anchor);
      const row = tip.anchor.closest("li, .sp-row");
      if (row) targets.add(row);
      for (const target of targets) observer.observe(target);
    }
    return () => {
      win.cancelAnimationFrame(frame);
      win.removeEventListener("resize", reposition);
      win.visualViewport?.removeEventListener("resize", reposition);
      observer?.disconnect();
    };
  }, [tip, root]);
  const linkHref = tip.content.link ? safeTipHref(tip.content.link.href) : null;
  const interactive = linkHref !== null;
  const say = useSay();
  const name = tip.content.ownName ? tip.content.name : say(tip.content.name);
  return (
    <div
      ref={card}
      id={id}
      role={interactive ? "dialog" : "tooltip"}
      aria-label={interactive ? name : undefined}
      className={interactive ? "sp-tip sp-tip-interactive" : "sp-tip"}
      data-sp-tip={tip.key}
      style={{ left: 0, top: 0, width: CARD_WIDTH }}
      onPointerEnter={interactive ? onPointerEnter : undefined}
      onPointerLeave={interactive ? onPointerLeave : undefined}
    >
      {interactive && onClose ? (
        <button type="button" className="sp-icon-button sp-tip-close" aria-label={say(STATUS_LABELS.close)} onClick={onClose}>
          <CloseIcon />
        </button>
      ) : null}
      {tip.content.picture ? <Picture content={tip.content} /> : null}
      <div className="sp-tip-name">{name}</div>
      <p className="sp-tip-line">{say(tip.content.line)}</p>
      {tip.content.reason ? <p className="sp-tip-reason">{say(tip.content.reason)}</p> : null}
      {tip.content.link && linkHref !== null ? (
        <a
          className="sp-tip-link"
          href={linkHref}
          {...(tip.content.link.sameTab && linkHref.startsWith("/") && !onOpenUrl ? {} : { target: "_blank", rel: "noopener noreferrer" })}
          onClick={
            onOpenUrl || tip.content.link.onClick
              ? (event) => {
                  tip.content.link?.onClick?.();
                  if (onOpenUrl) {
                    event.preventDefault();
                    onOpenUrl(linkHref);
                  }
                }
              : undefined
          }
        >
          {say(tip.content.link.label)}
        </a>
      ) : null}
    </div>
  );
}
