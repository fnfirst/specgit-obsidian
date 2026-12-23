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

function placed(view: EditorView, table: HTMLTableElement, row: number, cell: number, shown: string): number {
  const { doc } = view.state;
  const header = doc.lineAt(view.posAtDOM(table));
  if (!isTableLine(header.text)) return -1;
  const [first, last] = tableLines(doc, header.number);
  if (table.rows.length !== last - first) return -1;
  const line = doc.line(first + (row === 0 ? 0 : row + 1));
  const at = cellStart(line.text, cell);
  return at >= 0 && mirrored(view, shown, line.from + at) ? line.from + at : -1;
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
  const drawnAt = placed(view, table, [...table.rows].indexOf(row), column, shown);
  const start = drawnAt >= 0 ? drawnAt : mirrored(view, shown, outer.head - head) && outer.head - head === outer.anchor - anchor ? outer.head - head : -1;
  return {
    table: [...view.dom.querySelectorAll("table")].indexOf(table),
    row: [...table.rows].indexOf(row),
    cell: (cell as HTMLTableCellElement).cellIndex,
    anchor,
    head,
    start,
    was: table,
    line: start < 0 ? null : lineAt(view.state.doc, start),
    gone: null,
    length: shown.length,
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

export function writeIntoCell(focus: CellFocus, changes: ChangeSet): boolean {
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
  if (escaped(editor.state.update({ changes: specs }).newDoc.toString()) !== next + shown.slice(done)) return false;
  editor.dispatch({ changes: specs });
  return true;
}

const isTableLine = (text: string): boolean => /^[ \t>]*\|/.test(text);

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

function goneBy(line: { from: number; text: string }, changes: ChangeSet, before: Text): Gone | null {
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

export function mapCellFocus(focus: CellFocus, changes: ChangeSet, before: Text): CellFocus {
  if (focus.start < 0) return focus;
  const gone = focus.gone ? { ...focus.gone, to: focus.gone.to < 0 ? -1 : changes.mapPos(focus.gone.to, 1) } : focus.line ? goneBy(focus.line, changes, before) : null;
  let side = -1;
  changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    if (from === focus.start && to === from && inserted.lines > 1) side = 1;
  });
  const start = changes.mapPos(focus.start, side);
  if (gone !== null) return { ...focus, start, gone };
  const [anchor, head] = [focus.start + focus.anchor, focus.start + focus.head];
  const [from, to] = [Math.min(anchor, head), Math.max(anchor, head)];
  const caret = caretAfter(before, focus.start, head, changes);
  const mapped = anchor === head ? [caret, caret] : [changes.mapPos(from, 1), changes.mapPos(to, -1)];
  const [mappedFrom, mappedTo] = [mapped[0]!, mapped[1]!];
  const [newAnchor, newHead] = anchor <= head ? [mappedFrom, mappedTo] : [mappedTo, mappedFrom];
  return { ...focus, start, line: lineAt(changes.apply(before), start), anchor: Math.max(0, newAnchor - start), head: Math.max(0, newHead - start) };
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

function caretOf(editor: EditorView, focus: CellFocus): { missing: string; anchor: number; head: number } {
  const missing = trimmedSpaces(editor, focus);
  const shown = escaped(editor.state.doc.toString() + missing);
  const [anchor, head] = [focus.anchor, focus.head].map((at) => unescapedAt(shown, Math.min(shown.length, at))) as [number, number];
  return { missing, anchor, head };
}

function place(editor: EditorView, focus: CellFocus): void {
  const { missing, anchor, head } = caretOf(editor, focus);
  if (missing === "") editor.dispatch({ selection: { anchor, head } });
  else editor.dispatch({ changes: { from: editor.state.doc.length, insert: missing }, selection: { anchor, head }, userEvent: "set" });
}

function keep(focus: CellFocus, atOnce: boolean): boolean {
  const cell = focus.element.closest("td, th");
  const editor = cell ? inner(cell) : null;
  if (!editor) return false;
  const { anchor, head } = editor.state.selection.main;
  const wanted = caretOf(editor, focus);
  const jumped = atOnce && focus.start >= 0 ? anchor !== wanted.anchor || head !== wanted.head : anchor === 0 && head === 0 && (focus.anchor !== 0 || focus.head !== 0);
  if (!jumped && wanted.missing === "") return false;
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

function drawn(view: EditorView, focus: CellFocus, table: HTMLTableElement, late: boolean): boolean {
  if (!focus.within) return true;
  const { doc } = view.state;
  const [first, last] = tableLines(doc, doc.lineAt(Math.min(doc.length, focus.within[0])).number);
  const row = table.rows[focus.row];
  if (table.rows.length !== last - first || !row) return false;
  if (late || table !== focus.was) return focus.cell < row.cells.length;
  const note = cellsIn(doc.line(first + (focus.row === 0 ? 0 : focus.row + 1)).text);
  return row.cells.length === note.length && [...row.cells].every((cell, index) => shows(cell, note[index]!));
}

function settle(view: EditorView, focus: CellFocus, pressed: { done: boolean }, late = false, atOnce = false): boolean {
  const doc = view.dom.ownerDocument;
  if (focus.element.isConnected) return doc.activeElement !== focus.element || keep(focus, atOnce);
  const table = tableOf(view, focus);
  const cell = table?.rows[focus.row]?.cells[focus.cell];
  const there = cell !== undefined && cell.contains(doc.activeElement);
  if (!there && doc.activeElement && doc.activeElement !== doc.body) return true;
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
  const missing = head - escaped(editor.state.doc.toString()).length;
  return missing > 0 && missing <= tail.length ? tail.slice(-missing) : "";
}

function tableLines(doc: Text, line: number): [number, number] {
  let [first, last] = [line, line];
  while (first > 1 && isTableLine(doc.line(first - 1).text)) first--;
  while (last < doc.lines && isTableLine(doc.line(last + 1).text)) last++;
  return [first, last];
}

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
  const pipes = (line.text.slice(0, pos - line.from).replace(/\\\|/g, "").match(/\|/g) ?? []).length;
  return { from: doc.line(first).from, to: doc.line(last).to, row: offset === 0 ? 0 : offset - 1, cell: Math.max(0, pipes - 1) };
}

const pending = new WeakMap<EditorView, { focus: CellFocus; stop: () => void }>();

let pressing = false;

export function stopWaiting(view: EditorView): void {
  pending.get(view)?.stop();
}

export function waitingFocus(view: EditorView): CellFocus | null {
  return pending.get(view)?.focus ?? null;
}

export function restoreCellFocus(view: EditorView, moved: CellFocus): boolean {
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
  const focus = where ? { ...moved, tail, start, gone: null, line: lineAt(text, start), row: where.row, cell: where.cell, within: [where.from, where.to] as const } : { ...moved, tail };
  const pressed = { done: false };
  const own = (): EditorView | null => {
    const cell = focus.element.isConnected ? focus.element.closest("td, th") : null;
    return cell ? inner(cell) : null;
  };
  const attempt = (late: boolean, atOnce = false): boolean => {
    const run = (): boolean => settle(view, focus, pressed, late, atOnce);
    const old = own()?.dom.closest("table");
    if (heldKeys(view) && old && !drawn(view, focus, old, late)) return false;
    return heldKeys(view)?.attempt(run, own, (editor) => trimmedSpaces(editor, focus)) ?? run();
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
  const taken = (): void => {
    if (!pressing) stop();
  };
  const observer = new win.MutationObserver(() => attempt(late) && stop());
  const end = (): void => {
    if (heldKeys(view)?.composing) return void (timer = win.setTimeout(end, REDRAW_MS));
    late = true;
    if (attempt(late) || !pressed.done) return stop();
    timer = win.setTimeout(stop, REDRAW_MS);
  };
  let timer = win.setTimeout(end, REDRAW_MS);
  pending.set(view, { focus, stop });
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
