import { StateEffect, StateField } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export type Link = "lost" | "following" | null;

const setLink = StateEffect.define<Link>();

export const linkField = StateField.define<Link>({
  create: () => null,
  update: (link, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setLink)) return effect.value;
    return link;
  },
});

const pending = new WeakMap<EditorView, { link: Link; isDestroyed: () => boolean; queued: boolean }>();

export function syncLink(view: EditorView, link: Link, isDestroyed: () => boolean): void {
  const slot = pending.get(view) ?? { link, isDestroyed, queued: false };
  pending.set(view, slot);
  slot.link = link;
  slot.isDestroyed = isDestroyed;
  if (slot.queued || (view.state.field(linkField, false) ?? null) === link) return;
  slot.queued = true;
  void Promise.resolve().then(() => {
    slot.queued = false;
    if (slot.isDestroyed() || (view.state.field(linkField, false) ?? null) === slot.link) return;
    view.dispatch({ effects: setLink.of(slot.link) });
  });
}
