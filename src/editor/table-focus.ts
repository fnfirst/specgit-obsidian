import { ChangeSet, type Line, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Platform } from "obsidian";
import { heldKeys, REDRAW_MS } from "./held-keys";
import { guardTaps, keyboardTop } from "./keyboard-tap-guard";
import { byRows, type RoomChange } from "./row-changes";

interface Gone {
  left: string;
  cut: boolean;
  to: number;
}

export interface CellFocus {
  table: number;
  row: number;
  cell: number;
  anchor: number;
  head: number;
  start: number;
  length: number;
  isBlank?: boolean;
  composing: boolean;
  element: Element;
  was: Element;
  line: { from: number; text: string } | null;
  gone: Gone | null;
  tail?: string;
  within?: readonly [number, number];
}

const inner = (cell: Element): EditorView | null => {
  const dom = cell.querySelector<HTMLElement>(".cm-editor");
  return dom ? EditorView.findFromDOM(dom) : null;
};

export const escaped = (text: string): string => text.replace(/\\*\|/g, (run) => (run.length % 2 === 1 ? `${run.slice(0, -1)}\\|` : run));

const dropped = (text: string): number[] => [...text.matchAll(/\\+\|/g)].filter((run) => run[0].length % 2 === 0).map((run) => run.index + run[0].length - 2);

const unescapedAt = (text: string, at: number): number => at - dropped(text).filter((slash) => slash < at).length;

const mirrored = (view: EditorView, shown: string, start: number): boolean => start >= 0 && view.state.doc.sliceString(start, start + shown.length) === shown;

const typedLead = (shown: string): number => (shown.trim() === "" ? 0 : /^ */.exec(shown)![0].length);

function placed(view: EditorView, table: HTMLTableElement, row: number, cell: number, shown: string): { start: number; trimmed: boolean; end: number } {
  const { doc } = view.state;
  const header = doc.lineAt(view.posAtDOM(table));
  if (!isTableLine(header.text)) return { start: -1, trimmed: false, end: -1 };
  const [first, last] = tableLines(doc, header.number);
  if (table.rows.length !== last - first) return { start: -1, trimmed: false, end: -1 };
  const line = doc.line(first + (row === 0 ? 0 : row + 1));
  const start = cellStart(line.text, cell);
  const at = start - typedLead(shown);
  if (at >= 0 && mirrored(view, shown, line.from + at)) return { start: line.from + at, trimmed: false, end: -1 };
  const trimmed = shown.trim();
  if (start >= 0 && trimmed !== "" && mirrored(view, trimmed, line.from + start)) {
    const rest = /^(?:\\.|[^|])*/.exec(line.text.slice(start))![0].length;
    return { start: line.from + start, trimmed: true, end: rest };
  }
  return { start: -1, trimmed: false, end: -1 };
}

function cellStart(line: string, cell: number): number {
  const pipe = [...line.matchAll(/\\.|\|/g)].filter((found) => found[0] === "|")[cell];
  return pipe ? pipe.index + 1 + /^[ \t]*/.exec(line.slice(pipe.index + 1))![0].length : -1;
}

export function cellFocus(view: EditorView): CellFocus | null {
  const active = view.dom.ownerDocument.activeElement;
  if (!active || !view.dom.contains(active)) return null;
  const cell = active.closest("td, th");
  const table = cell?.closest("table");
  const row = cell?.closest("tr");
  if (!cell || !table || !row || !view.dom.contains(table)) return null;
  const editor = inner(cell);
  if (!editor) return null;
  const text = editor.state.doc.toString();
  const shown = escaped(text);
  const [anchor, head] = [editor.state.selection.main.anchor, editor.state.selection.main.head].map((at) => escaped(text.slice(0, at)).length) as [number, number];
  const outer = view.state.selection.main;
  const column = (cell as HTMLTableCellElement).cellIndex;
  const drawn = placed(view, table, [...table.rows].indexOf(row), column, shown);
  const start = drawn.start >= 0 ? drawn.start : mirrored(view, shown, outer.head - head) && outer.head - head === outer.anchor - anchor ? outer.head - head : -1;
  const lead = drawn.trimmed ? typedLead(shown) : 0;
  const clamp = (at: number): number => (drawn.trimmed ? Math.max(0, Math.min(drawn.end, at - lead)) : at);
  return {
    table: [...view.dom.querySelectorAll("table")].indexOf(table),
    row: [...table.rows].indexOf(row),
    cell: column,
    anchor: clamp(anchor),
    head: clamp(head),
    start,
    was: table,
    line: start < 0 ? null : lineAt(view.state.doc, start),
    gone: null,
    length: drawn.trimmed ? shown.trim().length : shown.length,
    isBlank: shown.trim() === "",
    composing: editor.composing || editor.compositionStarted,
    element: active,
  };
}

export function inCellText(focus: CellFocus, changes: ChangeSet): boolean {
  if (focus.start < 0) return false;
  let inside = true;
  changes.iterChangedRanges((from, to) => {
    if (from < focus.start || to > focus.start + focus.length) inside = false;
  });
  return inside;
}

export function writeIntoCell(focus: CellFocus, changes: ChangeSet, moved?: CellFocus | null): boolean {
  const cell = focus.element.closest("td, th");
  const editor = cell ? inner(cell) : null;
  const shown = editor ? escaped(editor.state.doc.toString()) : "";
  if (!editor || shown.length !== focus.length) return false;
  const specs: Array<{ from: number; to: number; insert: string }> = [];
  let [next, done] = ["", 0];
  changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    const [a, b, insert] = [from - focus.start, to - focus.start, inserted.toString()];
    next += shown.slice(done, a) + insert;
    done = b;
    specs.push({ from: unescapedAt(shown, a), to: unescapedAt(shown, b), insert });
  });
  if (specs.some((spec) => /[|\n\\]/.test(spec.insert))) return false;
  const after = next + shown.slice(done);
  if (focus.isBlank === true) {
    if (after.trim() === "") return false;
    if (moved?.line && isTableLine(moved.line.text)) {
      const blank = blankCellFront(moved.line, cellIndexAt(moved.line.text, moved.start - moved.line.from), focus.length > 0);
      if (blank !== null && blank.start + blank.front < moved.start) return false;
    }
  }
  if (escaped(editor.state.update({ changes: specs }).newDoc.toString()) !== after) return false;
  if (moved && moved.gone === null && moved.start >= 0) {
    const [anchor, head] = [moved.anchor, moved.head].map((at) => unescapedAt(after, Math.min(after.length, at))) as [number, number];
    editor.dispatch({ changes: specs, selection: { anchor, head } });
  } else {
    editor.dispatch({ changes: specs });
  }
  return true;
}

export const isTableLine = (text: string): boolean => /^[ \t>]*\|/.test(text);

const RESHAPES = /\n|(?:^|[^\\])(?:\\\\)*\|/;

function wholeRule(doc: Text, changes: readonly RoomChange[], rule: Line): RoomChange[] | null {
  const inside = changes.filter(({ from, to = from }) => from >= rule.from && to <= rule.to);
  if (inside.length === 0 || changes.some((change) => !inside.includes(change) && change.from < rule.to && (change.to ?? change.from) > rule.from)) return null;
  const local = inside.map(({ from, to = from, insert }) => ({ from: from - rule.from, to: to - rule.from, insert }));
  const insert = ChangeSet.of(local, rule.length).apply(Text.of([rule.text])).toString();
  if (insert.includes("\n") || cellsIn(insert).length !== cellsIn(rule.text).length) return null;
  return [...changes.filter((change) => !inside.includes(change)), { from: rule.from, to: rule.to, insert }].sort((a, b) => a.from - b.from);
}

const bars = (text: string): number => text.replace(/\\./g, "").split("|").length;

export function redrawing(doc: Text, changes: readonly RoomChange[]): RoomChange[] {
  const touched = new Map<number, RoomChange>();
  const rules = new Map<number, Line>();
  const reshaped = new Set<number>();
  const free = (from: number, to: number): boolean => !changes.some((other) => other.from < to && (other.to ?? other.from) > from);
  for (const { from, to = from, insert = "" } of changes) {
    const line = doc.lineAt(from);
    if (!isTableLine(line.text)) continue;
    const [first, last] = tableLines(doc, line.number);
    const rule = first < last ? doc.line(first + 1) : null;
    if (rule === null || rule.length < 2) continue;
    const cut = doc.sliceString(from, to);
    if (line.number === rule.number && !insert.includes("\n") && bars(cut) === bars(insert)) rules.set(rule.from, rule);
    else if (RESHAPES.test(insert) || cut.includes("\n")) {
      reshaped.add(rule.from);
      if (free(rule.from, rule.to)) touched.set(rule.from, { from: rule.from + 1, to: rule.from + 2, insert: rule.text.slice(1, 2) });
    }
  }
  let out = [...changes];
  for (const [from, rule] of rules) if (!reshaped.has(from)) out = wholeRule(doc, out, rule) ?? out;
  return [...out, ...touched.values()];
}

const lineAt = (doc: Text, at: number): { from: number; text: string } => {
  const { from, text } = doc.lineAt(Math.min(doc.length, at));
  return { from, text };
};

const PIPE = /(?:^|[^\\])(?:\\\\)*\|/;

const rowKey = (text: string): string => cellsIn(text).map(spaced).join("|");

export function rowGoneBy(line: { from: number; text: string }, changes: ChangeSet, before: Text): Gone | null {
  const end = line.from + line.text.length;
  let [left, taken, done] = ["", "", line.from];
  changes.iterChangedRanges((from, to) => {
    if (to <= line.from || from >= end) return;
    const [a, b] = [Math.max(done, from), Math.min(end, to)];
    left += line.text.slice(done - line.from, a - line.from);
    taken += line.text.slice(a - line.from, b - line.from);
    done = Math.max(done, b);
  });
  left += line.text.slice(done - line.from);
  if (taken === "" || PIPE.test(left)) return null;
  const rows = [rowKey(line.text), rowKey(taken)];
  let [breaks, moved] = [0, -1];
  changes.iterChanges((from, to, fromB, _toB, inserted) => {
    if (to >= line.from - 1 && from <= end + 1) breaks += inserted.lines - before.slice(from, to).lines;
    let at = fromB;
    for (let number = 1; number <= inserted.lines; number++) {
      const { text } = inserted.line(number);
      if (moved < 0 && isTableLine(text) && rows.includes(rowKey(text))) moved = at;
      at += text.length + 1;
    }
  });
  return { left, cut: breaks < 0, to: moved };
}

function caretAfter(before: Text, start: number, head: number, changes: ChangeSet): number {
  const typed = head < start || !/^ *(?:\||$)/.test(before.sliceString(head, before.lineAt(head).to)) ? 0 : / *$/.exec(before.sliceString(start, head))![0].length;
  const [letters, mapped] = [changes.mapPos(head - typed, -1), changes.mapPos(head, -1)];
  const after = changes.apply(before);
  if (typed === 0 || after.sliceString(letters, mapped).trim() !== "") return mapped;
  return letters + /^ */.exec(after.sliceString(letters, letters + typed))![0].length;
}

function cellIndexAt(line: string, offset: number): number {
  return Math.max(0, [...line.slice(0, offset).matchAll(/\\.|\|/g)].filter((found) => found[0] === "|").length - 1);
}

function blankCellFront(line: { from: number; text: string }, cell: number, hasSpace: boolean): { start: number; front: number } | null {
  const at = cellStart(line.text, cell);
  if (at < 0) return null;
  const text = /^(?:\\.|[^|])*/.exec(line.text.slice(at))![0].trimEnd();
  if (text === "") return null;
  const lead = / *$/.exec(line.text.slice(0, at))![0].length;
  const beforeIt = lead === 0 ? 0 : Math.min(hasSpace ? -1 : 0, 1 - lead);
  return { start: line.from + at, front: beforeIt };
}

export function mapCellFocus(focus: CellFocus, changes: ChangeSet, before: Text, activeCaret: number | null = null): CellFocus {
  if (focus.start < 0) return focus;
  const gone = focus.gone ? { ...focus.gone, to: focus.gone.to < 0 ? -1 : changes.mapPos(focus.gone.to, 1) } : focus.line ? rowGoneBy(focus.line, changes, before) : null;
  let side = -1;
  changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    if (from === focus.start && to === from && inserted.lines > 1) side = 1;
  });
  const start = changes.mapPos(focus.start, side);
  if (gone !== null) return { ...focus, start, gone };
  const after = changes.apply(before);
  const line = lineAt(after, start);
  const [anchor, head] = [focus.start + focus.anchor, focus.start + focus.head];
  const [from, to] = [Math.min(anchor, head), Math.max(anchor, head)];
  const nextBar = line.text.slice(start - line.from).match(/^(?:\\.|[^|])*/)?.[0].length ?? 0;
  const cellEnd = start + nextBar;
  const blank =
    focus.isBlank === true && anchor === head && isTableLine(line.text)
      ? blankCellFront(line, cellIndexAt(line.text, start - line.from), focus.length > 0)
      : null;
  const caret =
    blank !== null
      ? blank.start + blank.front
      : anchor === head && activeCaret !== null && activeCaret >= start && activeCaret <= cellEnd
        ? activeCaret
        : caretAfter(before, focus.start, head, changes);
  const mapped = anchor === head ? [caret, caret] : [changes.mapPos(from, 1), changes.mapPos(to, -1)];
  const [mappedFrom, mappedTo] = [mapped[0]!, mapped[1]!];
  const [newAnchor, newHead] = anchor <= head ? [mappedFrom, mappedTo] : [mappedTo, mappedFrom];
  return { ...focus, start, line, anchor: Math.max(0, newAnchor - start), head: Math.max(0, newHead - start) };
}

export function rowsKept(focus: CellFocus | null, before: Text, changes: readonly RoomChange[]): readonly RoomChange[] {
  if (focus === null || focus.gone !== null) return changes;
  const { gone } = mapCellFocus(focus, ChangeSet.of(changes, before.length), before);
  return gone?.cut === true && gone.left.trim() !== "" ? changes : byRows(before, changes);
}

function dropOldTap(win: NonNullable<Document["defaultView"]>): void {
  const taken = new win.MouseEvent("click", { cancelable: true });
  taken.preventDefault();
  win.dispatchEvent(taken);
}

function press(cell: Element): void {
  const win = cell.ownerDocument.defaultView;
  if (!win) return;
  const { left, top, width, height } = cell.getBoundingClientRect();
  const init = { pointerId: 1, isPrimary: true, button: 0, pointerType: "mouse", clientX: left + width / 2, clientY: top + height / 2 };
  const Pointer = win.PointerEvent ?? win.MouseEvent;
  const event = (type: string, extra: EventInit): Event => Object.defineProperty(new Pointer(type, { ...init, ...extra }), "view", { value: win });
  dropOldTap(win);
  cell.dispatchEvent(event("pointerdown", { bubbles: true, cancelable: true }));
  cell.dispatchEvent(event("click", { bubbles: true, cancelable: true }));
  win.dispatchEvent(event("pointercancel", {}));
}

function fromItsText(doc: Text, focus: CellFocus): CellFocus {
  const line = doc.lineAt(Math.min(doc.length, focus.start));
  const at = cellStart(line.text, focus.cell);
  const text = at < 0 ? "" : /^(?:\\.|[^|])*/.exec(line.text.slice(at))![0].trimEnd();
  const start = line.from + at;
  if (text === "") return focus;
  if (focus.isBlank === true) {
    const blank = blankCellFront(line, focus.cell, focus.length > 0);
    if (blank !== null) return { ...focus, start: blank.start, anchor: blank.front, head: blank.front };
  }
  if (start === focus.start) return focus;
  const most = text.length + (focus.tail ?? "").length;
  const [anchor, head] = [focus.anchor, focus.head].map((place) => Math.min(most, focus.start + place - start)) as [number, number];
  return { ...focus, start, anchor, head };
}

function caretOf(editor: EditorView, focus: CellFocus): { front: string; missing: string; anchor: number; head: number } {
  const missing = trimmedSpaces(editor, focus);
  const text = editor.state.doc.toString();
  const front = focus.start < 0 || text.trim() === "" ? "" : " ".repeat(Math.max(0, -Math.min(focus.anchor, focus.head) - typedLead(text)));
  const shown = escaped(front + text + missing);
  const lead = typedLead(shown);
  const [anchor, head] = [focus.anchor, focus.head].map((at) => unescapedAt(shown, Math.max(0, Math.min(shown.length, lead + at)))) as [number, number];
  return { front, missing, anchor, head };
}

function place(editor: EditorView, focus: CellFocus): void {
  const { front, missing, anchor, head } = caretOf(editor, focus);
  if (front + missing === "") editor.dispatch({ selection: { anchor, head } });
  else editor.dispatch({ changes: [{ from: 0, insert: front }, { from: editor.state.doc.length, insert: missing }], selection: { anchor, head }, userEvent: "set" });
}

function keep(focus: CellFocus, atOnce: boolean): boolean {
  const cell = focus.element.closest("td, th");
  const editor = cell ? inner(cell) : null;
  if (!editor) return false;
  const { anchor, head } = editor.state.selection.main;
  const wanted = caretOf(editor, focus);
  const jumped = atOnce && focus.start >= 0 ? anchor !== wanted.anchor || head !== wanted.head : anchor === 0 && head === 0 && (focus.anchor !== 0 || focus.head !== 0);
  if (!jumped && wanted.front + wanted.missing === "") return false;
  place(editor, focus);
  return true;
}

function tableOf(view: EditorView, focus: CellFocus): HTMLTableElement | undefined {
  const tables = [...view.dom.querySelectorAll("table")];
  if (!focus.within) return tables[focus.table];
  const [from, to] = focus.within;
  return tables.find((table) => {
    const at = view.posAtDOM(table);
    return at >= from && at <= to;
  });
}

const marked = /[*_~=`[\]<>!#$^%&\\]/;

const letters = (text: string): string => text.replace(/[^\p{L}\p{N}]/gu, "");

function within(part: string, whole: string): boolean {
  let at = 0;
  for (const letter of part) {
    at = whole.indexOf(letter, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

const spaced = (text: string): string => text.replace(/\s+/g, " ").trim();

function reads(screen: string, note: string): boolean {
  const plain = note.replace(/\\\|/g, "|");
  if (!marked.test(plain)) return spaced(screen) === spaced(plain);
  return within(letters(screen), letters(plain));
}

const cellsIn = (line: string): string[] => (line.replace(/^[ \t>]*\|/, "").trimEnd().match(/(?:\\.|[^|\\])*(?:\||$)/g) ?? []).filter((piece) => piece !== "").map((piece) => piece.replace(/\|$/, ""));

function shows(cell: Element, note: string): boolean {
  const editor = inner(cell);
  if (editor) return spaced(escaped(editor.state.doc.toString())) === spaced(note);
  return reads((cell.querySelector(".table-cell-wrapper") ?? cell).textContent ?? "", note);
}

function rowClosedWidth(text: string): number {
  let pipes = 0;
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "|") {
      pipes++;
      last = i;
    }
  }
  return pipes >= 2 && last === text.length - 1 ? pipes - 1 : -1;
}

export function isTableRagged(doc: Text, first: number, last: number): boolean {
  if (last - first + 1 < 2) return false;
  let width = -1;
  for (let n = first; n <= last; n++) {
    const cols = rowClosedWidth(doc.line(n).text);
    if (cols <= 0) return true;
    if (width < 0) width = cols;
    else if (cols !== width) return true;
  }
  return false;
}

function drawn(view: EditorView, focus: CellFocus, table: HTMLTableElement, late: boolean): boolean {
  if (!focus.within) return true;
  const { doc } = view.state;
  const [first, last] = tableLines(doc, doc.lineAt(Math.min(doc.length, focus.within[0])).number);
  const row = table.rows[focus.row];
  if (table.rows.length !== last - first || !row) return false;
  if (!late && isTableRagged(doc, first, last)) return false;
  if (late || table !== focus.was) return focus.cell < row.cells.length;
  const note = cellsIn(doc.line(first + (focus.row === 0 ? 0 : focus.row + 1)).text);
  return row.cells.length >= note.length && [...row.cells].every((cell, index) => shows(cell, note[index] ?? ""));
}

function settle(view: EditorView, focus: CellFocus, pressed: { done: boolean }, late = false, atOnce = false, waitRedraw = false, keptAtOnce = { done: false }): boolean {
  const doc = view.dom.ownerDocument;
  const heldField = heldKeys(view)?.field ?? null;
  const active = doc.activeElement;
  const holding = heldField !== null && active === heldField;
  if (focus.element.isConnected) {
    if (holding) {
      keep(focus, atOnce);
      return true;
    }
    if (active !== focus.element) return true;
    if (keptAtOnce.done && !atOnce) return false;
    const ran = keep(focus, atOnce);
    if (ran && waitRedraw && atOnce) {
      keptAtOnce.done = true;
      return false;
    }
    return ran;
  }
  const table = tableOf(view, focus);
  const cell = table?.rows[focus.row]?.cells[focus.cell];
  const there = cell !== undefined && cell.contains(active);
  if (!there && active && active !== doc.body && !holding) return true;
  if (!table || !cell || (!pressed.done && !drawn(view, focus, table, late))) return false;
  let editor = inner(cell);
  if (!editor && !pressed.done) {
    pressed.done = true;
    pressing = true;
    press(cell);
    pressing = false;
    editor = inner(tableOf(view, focus)?.rows[focus.row]?.cells[focus.cell] ?? cell);
  }
  if (!editor) return false;
  editor.focus();
  place(editor, focus);
  return true;
}

function trimmedSpaces(editor: EditorView, { head, tail = "" }: CellFocus): string {
  const shown = escaped(editor.state.doc.toString());
  const missing = typedLead(shown) + head - shown.length;
  return missing > 0 && missing <= tail.length ? tail.slice(-missing) : "";
}

function tableLines(doc: Text, line: number): [number, number] {
  let [first, last] = [line, line];
  while (first > 1 && isTableLine(doc.line(first - 1).text)) first--;
  while (last < doc.lines && isTableLine(doc.line(last + 1).text)) last++;
  return [first, last];
}

export const tableRange = tableLines;

export function stuckToRow(text: string, from: number, to: number): boolean {
  const start = from === 0 ? 0 : text.lastIndexOf("\n", from - 1) + 1;
  const next = text.indexOf("\n", to);
  const [before, after] = [text.slice(start, from), text.slice(to, next < 0 ? text.length : next)];
  return (before === "" && isTableLine(after)) || (after === "" && isTableLine(before));
}

function rowAfter(doc: Text, { line, start, cell, gone }: CellFocus): number {
  if (line === null || gone === null) return -1;
  const at = doc.lineAt(Math.min(doc.length, start)).number;
  const alike = (number: number): boolean => number > 0 && rowKey(doc.line(number).text) === rowKey(line.text);
  const number = gone.to >= 0 ? doc.lineAt(Math.min(doc.length, gone.to)).number : gone.cut ? [at, at - 1].find(alike) : at;
  const found = number === undefined ? null : doc.line(number);
  const from = found && isTableLine(found.text) ? cellStart(found.text, cell) : -1;
  return found && from >= 0 ? found.from + from : -1;
}

const leaving = new WeakMap<EditorView, () => void>();

const guarding = new WeakMap<EditorView, () => void>();

export function endLeave(view: EditorView): void {
  leaving.get(view)?.();
  guarding.get(view)?.();
}

function guardKeyboardArea(view: EditorView): void {
  if (!Platform.isMobile) return;
  const doc = view.dom.ownerDocument;
  const top = keyboardTop(doc);
  if (top === null) return;
  guarding.get(view)?.();
  guarding.set(view, guardTaps(doc.defaultView!, top, () => pressing));
}

function leave(view: EditorView): void {
  const doc = view.dom.ownerDocument;
  const blur = (element: Element | null): void => {
    if (element && view.dom.contains(element)) (element as HTMLElement).blur();
  };
  const held = (event: Event): void => blur(event.target as Element);
  const win = doc.defaultView ?? window;
  const release = (): void => {
    win.clearTimeout(timer);
    view.dom.removeEventListener("focusin", held);
    doc.removeEventListener("pointerdown", release, true);
    leaving.delete(view);
  };
  const timer = win.setTimeout(release, REDRAW_MS);
  leaving.get(view)?.();
  leaving.set(view, release);
  blur(doc.activeElement);
  view.dom.addEventListener("focusin", held);
  doc.addEventListener("pointerdown", release, true);
}

function locateCell(doc: Text, pos: number): { from: number; to: number; row: number; cell: number } | null {
  if (pos < 0 || pos > doc.length) return null;
  const line = doc.lineAt(pos);
  if (!isTableLine(line.text)) return null;
  const [first, last] = tableLines(doc, line.number);
  const offset = line.number - first;
  return { from: doc.line(first).from, to: doc.line(last).to, row: offset === 0 ? 0 : offset - 1, cell: cellIndexAt(line.text, pos - line.from) };
}

const pending = new WeakMap<EditorView, { focus: CellFocus; stop: () => void }>();

let pressing = false;

export function stopWaiting(view: EditorView): void {
  pending.get(view)?.stop();
}

export function syncWaiting(view: EditorView, current: CellFocus): void {
  const entry = pending.get(view);
  if (!entry) return;
  if (entry.focus.element !== current.element) return entry.stop();
  const cell = current.element.closest("td, th");
  const editor = cell ? inner(cell) : null;
  if (!editor) return;
  const shown = escaped(editor.state.doc.toString());
  const rawLead = typedLead(shown);
  const lead = current.length === shown.length ? rawLead : 0;
  const tail = / *$/.exec(shown.slice(rawLead, rawLead + Math.max(0, current.head - lead)))![0];
  const where = current.start >= 0 ? locateCell(view.state.doc, current.start) : null;
  entry.focus = {
    ...entry.focus,
    start: current.start >= 0 ? current.start + lead : entry.focus.start,
    anchor: current.anchor - lead,
    head: current.head - lead,
    length: current.length,
    isBlank: current.isBlank,
    line: current.line ?? entry.focus.line,
    tail,
    ...(where ? { row: where.row, cell: where.cell, within: [where.from, where.to] as const } : {}),
  };
}

export function waitingFocus(view: EditorView): CellFocus | null {
  return pending.get(view)?.focus ?? null;
}

export function isFocusTableRagged(view: EditorView): boolean {
  const focus = waitingFocus(view);
  if (!focus?.within) return false;
  const { doc } = view.state;
  const [first, last] = tableLines(doc, doc.lineAt(Math.min(doc.length, focus.within[0])).number);
  return isTableRagged(doc, first, last);
}

export function restoreCellFocus(view: EditorView, moved: CellFocus, waitRedraw = false): boolean {
  pending.get(view)?.stop();
  const { doc: text } = view.state;
  const start = moved.gone === null ? moved.start : rowAfter(text, moved);
  const where = start >= 0 ? locateCell(text, start) : null;
  if (moved.start >= 0 && !where && (moved.gone !== null || !moved.element.isConnected)) {
    guardKeyboardArea(view);
    heldKeys(view)?.drop();
    leave(view);
    return false;
  }
  const tail = moved.tail ?? (start < 0 ? "" : / *$/.exec(text.sliceString(start, start + moved.head))![0]);
  const focus = where ? fromItsText(text, { ...moved, tail, start, gone: null, line: lineAt(text, start), row: where.row, cell: where.cell, within: [where.from, where.to] as const }) : { ...moved, tail };
  const entry = { focus, stop: () => {} };
  const pressed = { done: false };
  const keptAtOnce = { done: false };
  const own = (): EditorView | null => {
    const cell = entry.focus.element.isConnected ? entry.focus.element.closest("td, th") : null;
    return cell ? inner(cell) : null;
  };
  const attempt = (late: boolean, atOnce = false): boolean => {
    const run = (): boolean => settle(view, entry.focus, pressed, late, atOnce, waitRedraw, keptAtOnce);
    const old = own()?.dom.closest("table");
    if (heldKeys(view) && old && !drawn(view, entry.focus, old, late)) return false;
    return heldKeys(view)?.attempt(run, own, (editor) => trimmedSpaces(editor, entry.focus)) ?? run();
  };
  if (attempt(false, true)) return true;
  const doc = view.dom.ownerDocument;
  const win = doc.defaultView ?? window;
  let late = false;
  const stop = (): void => {
    observer.disconnect();
    win.clearTimeout(timer);
    doc.removeEventListener("pointerdown", taken, true);
    if (pending.get(view)?.stop === stop) pending.delete(view);
  };
  entry.stop = stop;
  const taken = (): void => {
    if (!pressing) stop();
  };
  const observer = new win.MutationObserver(() => attempt(late) && stop());
  const end = (): void => {
    if (heldKeys(view) !== null) return void (timer = win.setTimeout(end, REDRAW_MS));
    late = true;
    if (attempt(late) || !pressed.done) return stop();
    timer = win.setTimeout(stop, REDRAW_MS);
  };
  let timer = win.setTimeout(end, REDRAW_MS);
  pending.set(view, entry);
  const keys = heldKeys(view);
  if (keys) {
    keys.quiet = false;
    keys.retry = (now) => {
      if (attempt(late || now)) stop();
    };
  }
  doc.addEventListener("pointerdown", taken, true);
  observer.observe(view.dom, { childList: true, subtree: true });
  return true;
}
