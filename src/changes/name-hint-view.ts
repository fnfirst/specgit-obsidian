import { setIcon } from "obsidian";
import { keyboardHeightOf } from "../phone/above-keyboard";

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface HintWords {
  sentence: string;
  works: string;
  fails: string;
  label: string | null;
}

const NOTE_REACH_PX = 24;
const MARGIN_PX = 8;
const GAP_PX = 6;
const HINT_ID = "specgit-name-hint";

export function placeHint(
  anchor: Box,
  size: { width: number; height: number },
  frame: { width: number; height: number },
  rtl: boolean,
  preferAbove = false,
): { left: number; top: number; above: boolean } {
  const width = Math.min(size.width, frame.width - 2 * MARGIN_PX);
  const wanted = rtl ? anchor.right - width : anchor.left;
  const left = Math.max(MARGIN_PX, Math.min(wanted, frame.width - MARGIN_PX - width));
  const below = anchor.bottom + GAP_PX;
  const aboveTop = anchor.top - GAP_PX - size.height;
  const fitsBelow = below + size.height <= frame.height - MARGIN_PX;
  const above = (preferAbove || !fitsBelow) && aboveTop >= MARGIN_PX;
  const top = Math.max(MARGIN_PX, Math.min(above ? aboveTop : below, frame.height - MARGIN_PX - size.height));
  return { left, top, above };
}

function noteBelow(doc: Document, field: Box): Box | null {
  let nearest: Box | null = null;
  for (const note of Array.from(doc.querySelectorAll(".tooltip"))) {
    const rect = note.getBoundingClientRect();
    const reach = rect.top - field.bottom;
    const beside = rect.left < field.right && rect.right > field.left;
    if (beside && reach >= -2 && reach <= NOTE_REACH_PX && (nearest === null || rect.top < nearest.top)) {
      nearest = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    }
  }
  return nearest;
}

function line(parent: HTMLElement, icon: string, tone: string, live: boolean): HTMLElement {
  const row = parent.createDiv({ cls: `specgit-name-hint-line is-${tone}` });
  setIcon(row.createSpan({ cls: "specgit-name-hint-icon", attr: { "aria-hidden": "true" } }), icon);
  return row.createSpan({ cls: "specgit-name-hint-text", attr: live ? { role: "status" } : {} });
}

export class HintView {
  private root: HTMLElement | null = null;
  private field: HTMLElement | null = null;
  private before: string | null = null;
  private sentence: HTMLElement | null = null;
  private works: HTMLElement | null = null;
  private fails: HTMLElement | null = null;
  private preferAbove = false;

  constructor(private readonly onUse: () => void) {}

  get shownAt(): HTMLElement | null {
    return this.field;
  }

  show(field: HTMLElement, words: HintWords, preferAbove = false): void {
    if (this.field !== field) this.hide();
    const doc = field.ownerDocument;
    if (!this.root) this.draw(doc);
    this.field = field;
    this.preferAbove = preferAbove;
    this.root?.setAttribute("data-prefer", preferAbove ? "above" : "below");
    this.write(words);
    this.describe(field);
    this.place();
  }

  hide(): void {
    const field = this.field;
    if (field) {
      if (this.before === null) field.removeAttribute("aria-describedby");
      else field.setAttribute("aria-describedby", this.before);
    }
    this.root?.remove();
    this.root = this.field = this.sentence = this.works = this.fails = null;
    this.before = null;
  }

  place(): void {
    const { root, field } = this;
    if (!root || !field) return;
    if (!field.isConnected) {
      this.hide();
      return;
    }
    const doc = field.ownerDocument;
    const view = doc.defaultView;
    if (!view) return;
    const frame = { width: view.innerWidth, height: view.innerHeight - keyboardHeightOf(doc) };
    const size = { width: root.offsetWidth, height: root.offsetHeight };
    const rtl = view.getComputedStyle(field).direction === "rtl";
    const rect = field.getBoundingClientRect();
    let at = placeHint(rect, size, frame, rtl, this.preferAbove);
    const note = this.preferAbove && !at.above ? noteBelow(doc, rect) : null;
    if (note !== null) at = placeHint({ left: rect.left, top: rect.top, right: rect.right, bottom: Math.max(rect.bottom, note.bottom) }, size, frame, rtl);
    root.style.left = `${at.left}px`;
    root.style.top = `${at.top}px`;
    root.classList.toggle("is-above", at.above);
  }

  private draw(doc: Document): void {
    const root = doc.body.createDiv({ cls: "specgit-name-hint", attr: { id: HINT_ID } });
    this.sentence = line(root, "lucide-alert-triangle", "warning", true);
    this.works = line(root, "lucide-check", "works", false);
    this.fails = line(root, "lucide-x", "fails", false);
    this.root = root;
  }

  private write(words: HintWords): void {
    for (const [el, text] of [
      [this.sentence, words.sentence],
      [this.works, words.works],
      [this.fails, words.fails],
    ] as const) {
      if (el && el.textContent !== text) el.textContent = text;
    }
    const root = this.root;
    if (!root) return;
    const old = root.querySelector("button");
    if (words.label === null) {
      old?.remove();
      return;
    }
    if (old) {
      if (old.textContent !== words.label) old.textContent = words.label;
      return;
    }
    const button = root.createEl("button", { text: words.label, cls: "specgit-name-hint-use", attr: { type: "button", tabindex: "-1" } });
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("touchstart", (event) => event.preventDefault(), { passive: false });
    button.addEventListener("touchend", (event) => {
      event.preventDefault();
      this.onUse();
    });
    button.addEventListener("click", () => this.onUse());
  }

  private describe(field: HTMLElement): void {
    const id = HINT_ID;
    const current = field.getAttribute("aria-describedby");
    if (current?.split(" ").includes(id)) return;
    this.before = current;
    field.setAttribute("aria-describedby", current ? `${current} ${id}` : id);
  }
}
