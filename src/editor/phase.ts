import { EditorState, Facet, Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { setIcon } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import { statusTip, statusText } from "../status";
import type { NotePhase } from "../status";
import { fromRoom } from "./binding";
import { linkField } from "./link-lost";

export type Phase = "off" | NotePhase;

export const setPhase = StateEffect.define<Phase>();
export const setReader = StateEffect.define<boolean>();
export const setDeleted = StateEffect.define<boolean>();
export const setPausedOffline = StateEffect.define<boolean>();
export const setJoiningEditable = StateEffect.define<boolean>();
export const openStatusFacet = Facet.define<(() => void) | undefined, (() => void) | null>({
  combine: (values) => values.find((value): value is () => void => typeof value === "function") ?? null,
});

export const deletedField = StateField.define<boolean>({
  create: () => false,
  update: (deleted, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setDeleted)) return effect.value;
    return deleted;
  },
});

export const pausedOfflineField = StateField.define<boolean>({
  create: () => false,
  update: (paused, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setPausedOffline)) return effect.value;
    return paused;
  },
});

export const readerField = StateField.define<boolean>({
  create: () => false,
  update: (reader, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setReader)) return effect.value;
    return reader;
  },
});

export const joiningEditableField = StateField.define<boolean>({
  create: () => false,
  update: (editable, transaction) => {
    let next = editable;
    for (const effect of transaction.effects) {
      if (effect.is(setJoiningEditable)) next = effect.value;
      else if (effect.is(setPhase) && effect.value !== "joining") next = false;
    }
    return next;
  },
});

export const phaseField = StateField.define<Phase>({
  create: () => "off",
  update: (phase, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setPhase)) return effect.value;
    return phase;
  },
  provide: (field) => {
    const held = (state: EditorState): boolean => {
      if (state.field(readerField, false) === true) return true;
      const phase = state.field(field);
      if (phase === "locked") return true;
      return phase === "joining" && state.field(joiningEditableField, false) !== true;
    };
    return [
      joiningEditableField,
      Prec.highest(EditorState.readOnly.computeN([field, readerField, joiningEditableField], (state) => (held(state) ? [true] : []))),
      Prec.highest(EditorView.editable.computeN([field, readerField, joiningEditableField], (state) => (held(state) ? [false] : []))),
      Prec.highest(EditorView.contentAttributes.computeN([field, readerField, joiningEditableField], (state) => (held(state) ? [{ contenteditable: "false", tabindex: "-1" }] : []))),
      Prec.highest(EditorState.changeFilter.of((tr) => !tr.docChanged || !held(tr.startState) || tr.annotation(fromRoom) === true || tr.isUserEvent("set"))),
      EditorView.editorAttributes.compute([field, readerField, joiningEditableField], (state): Record<string, string> => {
        const phase = state.field(field);
        return phase === "off" ? {} : { "data-specgit-room": phase, ...(held(state) ? { "data-specgit-held": "true" } : {}) };
      }),
    ];
  },
});

export function headerActions(editor: HTMLElement): HTMLElement | null {
  return editor.closest(".workspace-leaf-content")?.querySelector<HTMLElement>(".view-header .view-actions") ?? null;
}

export const phaseBadge = ViewPlugin.fromClass(
  class {
    private readonly badge: HTMLElement;
    private shown = "";
    private full = 0;
    private watching: HTMLElement | null = null;
    private readonly resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.fit());
    private readonly words = new MutationObserver(() => {
      this.badge.classList.remove("is-compact");
      this.fit();
    });

    constructor(private readonly view: EditorView) {
      this.badge = view.dom.createDiv({ cls: "specgit-room-badge" });
      const mark = this.badge.createSpan({ cls: "specgit-room-badge-mark" });
      setIcon(mark, MARK_ICON);
      const words = this.badge.createSpan({ cls: "specgit-room-badge-words" });
      this.words.observe(words, { childList: true, characterData: true, subtree: true });
      const onOpenStatus = view.state.facet(openStatusFacet);
      if (onOpenStatus) {
        this.badge.setAttribute("role", "button");
        this.badge.tabIndex = 0;
        this.badge.addEventListener("click", () => {
          if (!this.badge.hidden) onOpenStatus();
        });
        this.badge.addEventListener("keydown", (event: KeyboardEvent) => {
          if (!this.badge.hidden && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            onOpenStatus();
          }
        });
      }
      this.draw();
      this.place();
    }

    update(update: ViewUpdate): void {
      if (!this.badge.isConnected || !this.badge.classList.contains("is-in-header")) this.place();
      if (
        update.startState.field(phaseField) !== update.state.field(phaseField) ||
        update.startState.field(readerField) !== update.state.field(readerField) ||
        update.startState.field(deletedField, false) !== update.state.field(deletedField, false) ||
        update.startState.field(pausedOfflineField, false) !== update.state.field(pausedOfflineField, false) ||
        update.startState.field(linkField, false) !== update.state.field(linkField, false)
      ) {
        this.draw();
      }
    }

    destroy(): void {
      this.resize?.disconnect();
      this.words.disconnect();
      this.badge.remove();
    }

    private place(): void {
      const actions = headerActions(this.view.dom);
      if (actions) {
        if (this.badge.parentElement !== actions) actions.prepend(this.badge);
        this.badge.classList.add("is-in-header");
        this.watch(actions.closest<HTMLElement>(".view-header"));
        return;
      }
      this.badge.classList.remove("is-in-header", "is-compact");
      if (!this.badge.isConnected) this.view.dom.appendChild(this.badge);
    }

    private watch(header: HTMLElement | null): void {
      if (header === this.watching) return;
      this.resize?.disconnect();
      this.watching = header;
      if (header) this.resize?.observe(header);
    }

    private fit(): void {
      const header = this.watching;
      if (!header || !(header.ownerDocument ?? activeDocument).body.classList.contains("is-phone") || this.badge.hidden) return this.badge.classList.remove("is-compact");
      const compact = this.badge.classList.contains("is-compact");
      if (!compact) this.full = this.badge.offsetWidth;
      const others = [...(this.badge.parentElement?.children ?? [])].filter((child) => child !== this.badge).reduce((sum, child) => sum + (child as HTMLElement).offsetWidth, 0);
      const room = header.clientWidth - 96 - others - 40;
      this.badge.classList.toggle("is-compact", this.full > room);
    }

    private draw(): void {
      const inner = this.view.state.field(phaseField);
      const readOnly = this.view.state.field(readerField);
      const paused = this.view.state.field(pausedOfflineField, false) === true;
      const phase = inner === "local" && !paused && this.view.state.field(linkField, false) === "lost" ? "live" : inner;
      const offline = phase === "local" && paused;
      const hidden = phase === "off" || (phase === "local" && !paused);
      const link = this.view.state.field(linkField, false);
      const lost = link === "lost" && phase !== "local";
      const following = link === "following" && phase === "live";
      this.badge.hidden = hidden;
      this.badge.classList.toggle("is-offline", offline);
      if (hidden) return;
      this.badge.setAttribute("aria-label", statusTip({ phase: following ? "joining" : phase, readOnly, ...(lost ? { away: true, shut: inner === "local" || phase === "joining" && this.view.state.field(joiningEditableField, false) !== true } : {}), ...(paused ? { paused: true } : {}), ...(this.view.state.field(deletedField, false) ? { why: "deleted" as const } : {}) }));
      this.badge.setAttribute("data-phase", offline ? "offline" : following ? "joining" : phase);
      const words = statusText({ phase, online: !following, readOnly, others: 0, ...(following ? { following: true as const } : {}), ...(lost ? { away: true as const } : {}), ...(paused ? { paused: true } : {}) });
      if (this.shown !== words) this.badge.querySelector(".specgit-room-badge-words")!.textContent = words;
      this.shown = words;
      this.fit();
    }
  },
);
