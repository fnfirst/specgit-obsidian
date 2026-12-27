import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import * as Y from "yjs";
import { DELETED_WORDS } from "../deleted-words";
import type { Splice } from "./splice";
import type { EditorServices } from "./services";
import { SAID } from "./note-words";
import { escaped, isTableLine, tableRange } from "./table-focus";

export interface DeletedRowRescue {
  rowText(): string;
  putBack(): boolean;
  stop(): void;
}

interface RowRescueRoom {
  readonly text: Y.Text;
  readonly origin: object;
  readonly readOnly: boolean;
  markLocalEdit?(): void;
  readonly undo: { remember(selection: EditorView["state"]["selection"]): void };
}

interface RowRescueLens {
  readonly projected: string;
  toEditor(offset: number): number;
  toRoom(change: Splice): Splice;
}

interface RowRescueInput {
  readonly view: EditorView;
  readonly room: RowRescueRoom;
  readonly lens: RowRescueLens;
  readonly rowLine: string;
  readonly cellStartInLine: number;
  readonly caretInLine: number;
  readonly anchorPos: Y.RelativePosition;
  readonly headerLine: string | null;
  readonly ruleLine: string | null;
  readonly wasBodyRow: boolean;
  readonly isBound: () => boolean;
}

function spliceIntoRow(
  rowLine: string,
  cellStartInLine: number,
  anchor: number,
  head: number,
  insert: string,
): { line: string; caret: number } {
  const from = Math.max(cellStartInLine, Math.min(rowLine.length, cellStartInLine + Math.min(anchor, head)));
  const to = Math.max(from, Math.min(rowLine.length, cellStartInLine + Math.max(anchor, head)));
  const safe = escaped(insert.replace(/[\r\n]+/g, " "));
  return { line: rowLine.slice(0, from) + safe + rowLine.slice(to), caret: from + safe.length };
}

function rowHasWords(rowLine: string): boolean {
  const body = rowLine.replace(/^[ \t>]*\|/, "").replace(/\|[ \t]*$/, "");
  return (body.match(/(?:\\.|[^|\\])+/g) ?? []).some((part) => part.trim() !== "");
}

function tableContextOf(
  doc: Text,
  lineNumber: number,
): { headerLine: string | null; ruleLine: string | null; wasBodyRow: boolean } {
  const [first, last] = tableRange(doc, lineNumber);
  const headerLine = doc.line(first).text;
  const ruleLine = first < last ? doc.line(first + 1).text : null;
  return { headerLine, ruleLine, wasBodyRow: lineNumber >= first + 2 };
}

function lineIndexOf(text: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function insertionSplice(roomLf: string, anchorLf: number, row: string, headerLine: string | null, ruleLine: string | null, wasBodyRow: boolean): Splice {
  const lines = roomLf.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  const clamped = Math.max(0, Math.min(roomLf.length, anchorLf));
  let lineIdx = lineIndexOf(roomLf, clamped);
  const curLineStart = starts[lineIdx] ?? 0;
  const curLine = lines[lineIdx] ?? "";
  if (clamped > curLineStart) {
    if (clamped >= curLineStart + curLine.length || !isTableLine(curLine)) lineIdx = Math.min(lines.length, lineIdx + 1);
  }

  const prevIsRow = lineIdx > 0 && isTableLine(lines[lineIdx - 1] ?? "");
  const curIsRow = lineIdx < lines.length && isTableLine(lines[lineIdx] ?? "");
  const hasTable = prevIsRow || curIsRow;

  let insertLineIdx = lineIdx;
  let block = row;
  if (hasTable) {
    if (wasBodyRow) {
      let first = curIsRow ? lineIdx : lineIdx - 1;
      while (first > 0 && isTableLine(lines[first - 1] ?? "")) first--;
      if (insertLineIdx < first + 2) insertLineIdx = Math.min(lines.length, first + 2);
    }
  } else if (wasBodyRow && headerLine !== null && ruleLine !== null) {
    block = `${headerLine}\n${ruleLine}\n${row}`;
  }

  if (insertLineIdx >= lines.length) {
    if (roomLf === "") return { from: 0, to: 0, insert: `${block}\n` };
    if (roomLf.endsWith("\n")) return { from: roomLf.length, to: roomLf.length, insert: `${block}\n` };
    return { from: roomLf.length, to: roomLf.length, insert: `\n${block}` };
  }
  const pos = starts[insertLineIdx]!;
  return { from: pos, to: pos, insert: `${block}\n` };
}

function buildRowRescue(input: RowRescueInput): DeletedRowRescue {
  const { view, room, lens, anchorPos, headerLine, ruleLine, wasBodyRow, isBound } = input;
  const doc = view.dom.ownerDocument;
  let currentLine = input.rowLine;
  let caret = Math.max(input.cellStartInLine, Math.min(currentLine.length, input.caretInLine));
  let listening = true;

  const stop = (): void => {
    if (!listening) return;
    listening = false;
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("focusin", onFocusIn, true);
  };

  const onFocusIn = (event: FocusEvent): void => {
    const target = event.target as Node | null;
    if (target && target !== doc.body) stop();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!listening || doc.activeElement !== doc.body) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    if (event.key === "Enter" || event.key === "Escape" || event.key === "Tab") {
      stop();
      return;
    }
    if (event.key === "Backspace") {
      if (caret > input.cellStartInLine) {
        currentLine = currentLine.slice(0, caret - 1) + currentLine.slice(caret);
        caret -= 1;
      }
      return;
    }
    if (event.key.length === 1) {
      const safe = escaped(event.key);
      currentLine = currentLine.slice(0, caret) + safe + currentLine.slice(caret);
      caret += safe.length;
    }
  };

  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("focusin", onFocusIn, true);

  return {
    rowText: () => currentLine,
    putBack: (): boolean => {
      stop();
      const ydoc = room.text.doc;
      if (!isBound() || room.readOnly || !ydoc) return false;
      const resolved = Y.createAbsolutePositionFromRelativePosition(anchorPos, ydoc);
      const roomLf = lens.projected;
      const anchorLf = resolved ? lens.toEditor(resolved.index) : roomLf.length;
      const splice = insertionSplice(roomLf, anchorLf, currentLine, headerLine, ruleLine, wasBodyRow);
      const inRoom = lens.toRoom(splice);
      room.markLocalEdit?.();
      room.undo.remember(view.state.selection);
      ydoc.transact(() => {
        if (inRoom.to > inRoom.from) room.text.delete(inRoom.from, inRoom.to - inRoom.from);
        if (inRoom.insert !== "") room.text.insert(inRoom.from, inRoom.insert);
      }, room.origin);
      return true;
    },
    stop,
  };
}

interface StartRowRescueInput {
  readonly view: EditorView;
  readonly room: RowRescueRoom;
  readonly lens: RowRescueLens & { readonly length: number };
  readonly before: Text;
  readonly changes: { mapPos(pos: number, assoc?: number): number };
  readonly line: { from: number; text: string };
  readonly cellOffsetInLine: number;
  readonly anchor: number;
  readonly head: number;
  readonly caught: string;
  readonly isBound: () => boolean;
}

export function startRowRescue(input: StartRowRescueInput): DeletedRowRescue | null {
  const { room, lens, before, changes, line, cellOffsetInLine, anchor, head, caught } = input;
  if (room.readOnly || !room.text.doc) return null;
  const { line: rowLine, caret } =
    caught !== "" ? spliceIntoRow(line.text, cellOffsetInLine, anchor, head, caught) : { line: line.text, caret: cellOffsetInLine + head };
  if (!rowHasWords(rowLine)) return null;
  const { headerLine, ruleLine, wasBodyRow } = tableContextOf(before, before.lineAt(Math.min(before.length, line.from)).number);
  const anchorLf = Math.max(0, Math.min(lens.length, changes.mapPos(line.from, 1)));
  const anchorRoom = lens.toRoom({ from: anchorLf, to: anchorLf, insert: "" }).from;
  const anchorPos = Y.createRelativePositionFromTypeIndex(room.text, Math.min(room.text.length, anchorRoom), -1);
  return buildRowRescue({
    view: input.view,
    room,
    lens,
    rowLine,
    cellStartInLine: cellOffsetInLine,
    caretInLine: caret,
    anchorPos,
    headerLine,
    ruleLine,
    wasBodyRow,
    isBound: input.isBound,
  });
}

export function notifyRowDeleted(
  services: Pick<EditorServices, "notify" | "notifyActions">,
  path: string,
  rescue: DeletedRowRescue,
): { shown(): boolean; hide(): void } | void {
  if (!services.notifyActions) return services.notify(SAID.rowDeleted, path);
  const putBack = {
    label: SAID.putRowBack,
    run: () => void rescue.putBack(),
  };
  const copy = {
    label: SAID.copyRow,
    run: () => {
      rescue.stop();
      const text = rescue.rowText();
      const failed = (): void => void services.notify(DELETED_WORDS.copyFailed);
      try {
        void navigator.clipboard.writeText(text).catch(failed);
      } catch {
        failed();
      }
    },
  };
  return services.notifyActions(SAID.rowDeleted, [putBack, copy], path, true, () => rescue.stop());
}
