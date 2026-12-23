import type { Extension } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { bothEdits } from "../disk/both-edits";
import { Budget, splices } from "../disk/diff";
import { toLf } from "../disk/line-endings";
import { phaseField } from "./phase";

interface Preview {
  set?(text: string): void;
  renderer?: { text?: string; set?(text: string): void };
}

interface ShownNote {
  file?: object | null;
  data?: string | null;
  containerEl?: HTMLElement;
  editMode?: { cm?: unknown };
  previewMode?: Preview;
  getMode?(): string;
  setMode?(mode: unknown): unknown;
  onInternalDataChange?(): void;
  requestSave?(): void;
}

const DIFF_MS = 30;

const MERGE_MS = 250;

const REMEMBERED = 32;

const noteOf = (view: EditorView): ShownNote | undefined => view.state.field(editorInfoField, false);

export function shownDom(view: EditorView): HTMLElement {
  const note = noteOf(view);
  return note?.editMode?.cm === view && note.getMode?.() === "preview" && note.containerEl ? note.containerEl : view.dom;
}

function hook(target: object, name: string, before: (args: unknown[]) => void, after: () => void): () => void {
  const owned = Object.prototype.hasOwnProperty.call(target, name);
  const original = Reflect.get(target, name) as (...args: unknown[]) => unknown;
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    before(args);
    const result = original.apply(this, args);
    after();
    return result;
  };
  Reflect.set(target, name, wrapped);
  return () => {
    if (Reflect.get(target, name) !== wrapped) return;
    if (owned) Reflect.set(target, name, original);
    else Reflect.deleteProperty(target, name);
  };
}

class ReadingView {
  private file: object | null | undefined;
  private agreed: string | null = null;
  private entering = false;
  private queued = false;
  private destroyed = false;
  private unhook: Array<() => void> | null = null;
  private readonly held: string[] = [];

  constructor(private readonly view: EditorView) {
    this.file = noteOf(view)?.file;
    this.later();
  }

  update(update: ViewUpdate): void {
    if (this.unhook && !this.reading()) return;
    if (update.docChanged && this.reading()) {
      this.held.push(update.state.doc.toString());
      if (this.held.length > REMEMBERED) this.held.shift();
    }
    if (update.docChanged || update.startState.readOnly !== update.state.readOnly || update.startState.field(phaseField, false) !== update.state.field(phaseField, false)) this.later();
  }

  destroy(): void {
    this.destroyed = true;
    this.unhook?.forEach((restore) => restore());
    this.unhook = null;
  }

  private reading(): boolean {
    return noteOf(this.view)?.getMode?.() === "preview";
  }

  private later(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.destroyed) this.reconcile();
    });
  }

  private hooked(note: ShownNote): boolean {
    if (this.unhook) return true;
    const preview = note.previewMode;
    const renderer = preview?.renderer;
    if (note.editMode?.cm !== this.view || !renderer?.set || !preview?.set || !note.setMode || !note.getMode || !note.onInternalDataChange) return false;
    this.unhook = [
      hook(renderer, "set", () => undefined, () => this.later()),
      hook(
        note,
        "setMode",
        ([mode]) => (this.entering ||= mode === preview && note.getMode?.() !== "preview"),
        () => this.later(),
      ),
    ];
    return true;
  }

  private reconcile(): void {
    const note = noteOf(this.view);
    if (!note || !this.hooked(note)) return;
    if (!this.reading()) {
      this.file = note.file;
      this.agreed = null;
      this.held.length = 0;
      return;
    }
    const doc = this.view.state.doc.toString();
    const raw = note.previewMode?.renderer?.text;
    if (note.file !== this.file) {
      if (typeof raw !== "string" || toLf(raw) !== doc) return;
      this.file = note.file;
    }
    if (typeof raw !== "string" || note.data === null) return;
    const shown = toLf(raw);
    if (shown === doc) {
      this.agreed = doc;
      this.entering = false;
      return;
    }
    const phase = this.view.state.field(phaseField, false);
    if (phase === undefined || phase === "off" || phase === "local") return;
    const base = this.agreed;
    let next: string;
    if (this.entering || base === null || base === shown) next = doc;
    else if (base === doc) next = shown;
    else next = this.held.includes(shown) ? doc : bothEdits(base, shown, doc, MERGE_MS);
    this.entering = false;
    const writable = !this.view.state.readOnly;
    if (next !== doc && writable) {
      this.view.dispatch({ changes: splices(doc, next, new Budget(DIFF_MS)), userEvent: "set" });
      if (this.view.state.doc.toString() !== next) return;
    }
    this.agreed = this.view.state.doc.toString();
    if (next !== shown) {
      note.previewMode?.set?.(next);
      note.onInternalDataChange?.();
    }
    note.requestSave?.();
  }
}

export const readingView: Extension = ViewPlugin.define((view) => new ReadingView(view));
