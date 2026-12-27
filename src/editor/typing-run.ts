import { ChangeSet, type EditorState, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import * as Y from "yjs";
import { insertTyped } from "./cell-letters";
import type { Splice } from "./splice";
import { type CellFocus, cellFocus, isTableLine } from "./table-focus";

interface TypingLens {
  toEditor(offset: number): number;
  toRoom(change: Splice): Splice;
  changed(inserted: string): void;
}

interface TypingRoom {
  readonly text: Y.Text;
  readonly origin: object;
  readonly readOnly: boolean;
  markLocalEdit?(): void;
}

export function cellAround(text: string, at: number): { from: number; to: number } | null {
  const start = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
  if (!isTableLine(text.slice(start, end))) return null;
  const bars = [...text.slice(start, end).matchAll(/\\.|\|/g)].filter((found) => found[0] === "|").map((found) => start + found.index);
  const from = bars.filter((bar) => bar < at).at(-1);
  return from === undefined ? null : { from: from + 1, to: bars.find((bar) => bar >= at) ?? end };
}

export function currentCaret(view: EditorView, held: CellFocus | null = cellFocus(view), state: EditorState = view.state): number | null {
  if (held !== null && held.start >= 0) return held.anchor === held.head ? held.start + held.head : null;
  return state.selection.main.empty ? state.selection.main.head : null;
}

export function editsTouchCaret(edits: readonly Splice[], caret: number, before?: Text, after?: Text): boolean {
  let shift = 0;
  for (const { from, to, insert } of edits) {
    const start = from + shift;
    const end = start + insert.length;
    if (
      insert === "" &&
      to > from &&
      caret === start - 1 &&
      after !== undefined &&
      after.sliceString(caret, start) === "|"
    ) {
      return true;
    }
    if (caret >= start && caret <= end) {
      const trailingPadShrink =
        insert === "" &&
        to > from &&
        before !== undefined &&
        after !== undefined &&
        /^ +$/.test(before.sliceString(from, to)) &&
        isTableLine(after.lineAt(Math.min(after.length, caret)).text) &&
        /^ *(?:\||$)/.test(after.sliceString(caret, after.lineAt(Math.min(after.length, caret)).to));
      if (!trailingPadShrink) return true;
    }
    shift += insert.length - (to - from);
  }
  return false;
}

export class TypingAnchor {
  private run: { rel: Y.RelativePosition; at: number } | null = null;
  private absorbed: { rel: Y.RelativePosition; at: number; spaces: number } | null = null;

  constructor(
    private readonly room: TypingRoom,
    private readonly lens: TypingLens,
    private readonly metaKey: object,
  ) {}

  get active(): boolean {
    return this.run !== null;
  }

  get hasAbsorbed(): boolean {
    return this.absorbed !== null;
  }

  clear(): void {
    this.run = null;
    this.absorbed = null;
  }

  clearAbsorbed(): void {
    this.absorbed = null;
  }

  clearRun(): void {
    this.run = null;
  }

  onSelectionOnly(view: EditorView, state: EditorState): void {
    if (this.run === null && this.absorbed === null) return;
    const cur = currentCaret(view, cellFocus(view), state);
    if (this.run !== null && cur !== this.run.at) this.run = null;
    if (this.absorbed !== null && cur !== this.absorbed.at) this.absorbed = null;
  }

  onUnchangedCaret(caret: number | null): void {
    if (caret === null) return;
    if (this.run !== null && caret !== this.run.at) this.run = null;
    if (this.absorbed !== null && caret !== this.absorbed.at) this.absorbed = null;
  }

  private resolveRel(rel: Y.RelativePosition): number | null {
    const doc = this.room.text.doc;
    const id = rel.item;
    if (!doc || id === null) return null;
    const item = Y.getItem(doc.store, id);
    if (!(item instanceof Y.Item) || item.deleted) return null;
    const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc);
    return abs === null ? null : this.lens.toEditor(abs.index);
  }

  private resolveRun(): number | null {
    return this.run ? this.resolveRel(this.run.rel) : null;
  }

  activePos(view: EditorView, held: CellFocus | null): number | null {
    if (this.run === null) return null;
    if (currentCaret(view, held) !== this.run.at) {
      this.run = null;
      return null;
    }
    const resolved = this.resolveRun();
    if (resolved === null) {
      this.run = null;
      return null;
    }
    this.run.at = resolved;
    return resolved;
  }

  pin(editorPos: number | null): void {
    if (editorPos === null || editorPos <= 0 || !this.room.text.doc) {
      if (editorPos === null) this.run = null;
      return;
    }
    const roomPos = this.lens.toRoom({ from: editorPos, to: editorPos, insert: "" }).from;
    if (roomPos > 0) this.run = { rel: Y.createRelativePositionFromTypeIndex(this.room.text, roomPos, -1), at: editorPos };
  }

  afterEdits(edits: readonly Splice[], caret: number | null, before?: Text, after?: Text): void {
    if (caret === null || caret <= 0 || !this.room.text.doc) {
      if (caret === null) this.run = null;
      return;
    }
    if (editsTouchCaret(edits, caret, before, after)) {
      this.absorbed = null;
      this.pin(caret);
    } else if (after !== undefined && after.sliceString(caret - 1, caret) === " ") {
      this.noteAbsorbed(after, caret);
    } else {
      if (this.absorbed !== null && caret !== this.absorbed.at) this.absorbed = null;
      if (this.run !== null) {
        const resolved = this.resolveRun();
        if (resolved !== null) this.run.at = resolved;
      }
    }
  }

  reconcileMended(
    doc: Text,
    at: CellFocus | null,
    heldCaret: number | null,
  ): { at: CellFocus | null; sourceCaret: number | null } {
    if (heldCaret !== null) {
      this.run = null;
      if (heldCaret > 0 && heldCaret <= doc.length && doc.sliceString(heldCaret - 1, heldCaret) === " ") {
        this.noteAbsorbed(doc, heldCaret);
        if (at !== null && at.gone === null && at.start >= 0) {
          const cell = cellAround(doc.toString(), at.start);
          if (cell !== null && heldCaret >= at.start && heldCaret <= cell.to) {
            return { at: { ...at, anchor: heldCaret - at.start, head: heldCaret - at.start }, sourceCaret: null };
          }
        }
      } else {
        this.absorbed = null;
      }
      return { at, sourceCaret: null };
    }
    if (this.run === null) return { at, sourceCaret: null };
    const resolved = this.resolveRun();
    if (resolved === null) return { at, sourceCaret: null };
    if (at !== null && at.gone === null && at.start >= 0) {
      const cell = cellAround(doc.toString(), at.start);
      if (cell !== null && resolved >= at.start && resolved <= cell.to) {
        this.run.at = resolved;
        return { at: { ...at, anchor: resolved - at.start, head: resolved - at.start }, sourceCaret: null };
      }
      return { at, sourceCaret: null };
    }
    if (at === null && resolved <= doc.length) {
      this.run.at = resolved;
      return { at: null, sourceCaret: resolved };
    }
    return { at, sourceCaret: null };
  }

  noteAbsorbed(doc: Text, caret: number): void {
    this.run = null;
    if (!this.room.text.doc) return void (this.absorbed = null);
    const line = doc.lineAt(caret);
    if (!isTableLine(line.text) || !/^ *(?:\||$)/.test(doc.sliceString(caret, line.to))) return void (this.absorbed = null);
    const cell = cellAround(doc.toString(), caret);
    if (cell === null) return void (this.absorbed = null);
    const bodyEnd = cell.from + doc.sliceString(cell.from, caret).trimEnd().length;
    const spaces = caret - bodyEnd;
    if (bodyEnd <= cell.from || spaces <= 0) return void (this.absorbed = null);
    const roomBodyEnd = this.lens.toRoom({ from: bodyEnd, to: bodyEnd, insert: "" }).from;
    this.absorbed = roomBodyEnd > 0 ? { rel: Y.createRelativePositionFromTypeIndex(this.room.text, roomBodyEnd, -1), at: caret, spaces } : null;
  }

  resolveAbsorbed(
    view: EditorView,
    held: CellFocus | null,
    before: Text,
    wanted: ChangeSet,
    onLocalWrite: () => void,
  ): { activePos: number; extra: ChangeSet | null } | null {
    if (this.absorbed === null) return null;
    if (currentCaret(view, held) !== this.absorbed.at) return (this.absorbed = null);
    const bodyPos = this.resolveRel(this.absorbed.rel);
    if (bodyPos === null) return (this.absorbed = null);
    const after = wanted.apply(before);
    const clamped = Math.min(after.length, bodyPos);
    const line = after.lineAt(clamped);
    if (!isTableLine(line.text)) return (this.absorbed = null);
    const cellRest = /^(?:\\.|[^|])*/.exec(after.sliceString(clamped, line.to))?.[0] ?? "";
    if (cellRest.trim() === "") {
      const activePos = clamped + Math.min(this.absorbed.spaces, /^ */.exec(cellRest)![0].length);
      this.absorbed.at = activePos;
      return { activePos, extra: null };
    }
    if (this.room.readOnly || !this.room.text.doc) return (this.absorbed = null);
    const insert = " ".repeat(this.absorbed.spaces);
    const roomPos = this.lens.toRoom({ from: clamped, to: clamped, insert: "" }).from;
    this.room.markLocalEdit?.();
    onLocalWrite();
    this.room.text.doc.transact((written) => {
      written.meta.set(this.metaKey, true);
      insertTyped(this.room.text, written, roomPos, insert);
    }, this.room.origin);
    this.lens.changed(insert);
    this.absorbed = null;
    const activePos = clamped + insert.length;
    this.pin(activePos);
    return { activePos, extra: ChangeSet.of([{ from: clamped, insert }], after.length) };
  }
}
