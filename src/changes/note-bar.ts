import { StateEffect, StateField } from "@codemirror/state";
import { EditorView, type Panel, showPanel } from "@codemirror/view";
import { ADD_TO_MY_NOTE, JOIN, noteBarDraft, noteBarLive } from "./aware-words";
import type { AwareRow } from "./aware";
import { pressedHere, shieldWhereLeft } from "./tap-shield";

export interface BarLine {
  kind: "choice" | "live" | "draft";
  words: string;
  action: { label: string; run: () => void; disabled?: boolean };
}

export function barLines(
  row: AwareRow | undefined,
  live: boolean,
  doing: { join: () => void; add: () => void; joinDisabled?: boolean; joinLabel?: string; addDisabled?: boolean; addLabel?: string },
  panelShown: boolean,
  choice?: { words: string; label: string; buttonLabel?: string; run: () => void; disabled?: boolean },
  panelOffersAdd = false,
): BarLine[] {
  const lines: BarLine[] = [];
  if (choice) {
    lines.push({
      kind: "choice",
      words: `${choice.words} ${choice.label}.`,
      action: { label: choice.buttonLabel ?? choice.label, run: choice.run, ...(choice.disabled === true ? { disabled: true } : {}) },
    });
  }
  if (row?.who && !live && !panelShown) {
    lines.push({
      kind: "live",
      words: noteBarLive(row.who.names, row.who.many),
      action: { label: doing.joinLabel ?? JOIN, run: doing.join, ...(doing.joinDisabled === true ? { disabled: true } : {}) },
    });
  }
  const draft = row?.draft;
  const draftWho = !draft || draft.inNote !== false ? "" : !draft.mine ? draft.others : (draft.lastOther ?? "");
  const draftMany = !draft ? false : draft.mine ? false : (draft.othersMany ?? (draftWho.includes(" and ") || draftWho.includes(", ")));
  if (!choice && draftWho !== "" && !live && !(panelShown && panelOffersAdd)) {
    lines.push({
      kind: "draft",
      words: noteBarDraft(draftWho, draftMany),
      action: { label: doing.addLabel ?? ADD_TO_MY_NOTE, run: doing.add, ...(doing.addDisabled === true ? { disabled: true } : {}) },
    });
  }
  return lines;
}

export const setBar = StateEffect.define<readonly BarLine[]>();

function drawBar(lines: readonly BarLine[]): Panel {
  const dom = createDiv({ cls: "specgit-note-bar" });
  dom.setAttribute("data-testid", "aware-note-bar");
  dom.setAttribute("role", "status");
  for (const line of lines) {
    const row = dom.createDiv({ cls: "specgit-note-bar-line", attr: { "data-kind": line.kind } });
    row.createSpan({ cls: "specgit-note-bar-words", text: line.words });
    row.createEl("button", { text: line.action.label, cls: "specgit-note-bar-action", attr: line.action.disabled === true ? { "aria-disabled": "true" } : {} }, (button) =>
      button.addEventListener("click", (event) => {
        event.preventDefault();
        if (button.getAttribute("aria-disabled") === "true") return;
        if (event.detail > 0) pressedHere(dom);
        line.action.run();
      }),
    );
  }
  return { dom, top: true, destroy: () => shieldWhereLeft(dom) };
}

export const noteBar = StateField.define<readonly BarLine[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setBar)) return effect.value;
    return value;
  },
  provide: (field) => [
    showPanel.from(field, (lines) => (lines.length === 0 ? null : (): Panel => drawBar(lines))),
    EditorView.editorAttributes.from(field, (lines): Record<string, string> => (lines.length === 0 ? {} : { class: "specgit-has-note-bar" })),
  ],
});

export const sameLines = (a: readonly BarLine[], b: readonly BarLine[]): boolean => a.length === b.length && a.every((line, at) => line.kind === b[at]!.kind && line.words === b[at]!.words && line.action.label === b[at]!.action.label && line.action.disabled === b[at]!.action.disabled);

export function showBar(view: EditorView, lines: readonly BarLine[]): void {
  void Promise.resolve().then(() => {
    try {
      if (sameLines(view.state.field(noteBar, false) ?? [], lines)) return;
      view.dispatch({ effects: setBar.of(lines) });
    } catch {
      void 0;
    }
  });
}
