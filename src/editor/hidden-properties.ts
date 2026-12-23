import { Annotation, EditorState, type Extension, Prec, type Text, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { fromRoom } from "./binding";

const pastHiddenProperties = Annotation.define<true>();

function propertiesEnd(doc: Text): number {
  if (doc.line(1).text !== "---") return -1;
  for (let line = 2; line <= doc.lines; line++) if (doc.line(line).text === "---") return doc.line(line).to;
  return -1;
}

function obsidianWouldDrop(transaction: Transaction): boolean {
  if (!transaction.docChanged || transaction.annotation(fromRoom) === undefined) return false;
  const end = propertiesEnd(transaction.startState.doc);
  if (end === -1 || !transaction.newSelection.ranges.some((range) => range.from <= end)) return false;
  let reaches = false;
  transaction.changes.iterChangedRanges((from) => (reaches ||= from <= end + 1));
  return reaches;
}

interface ShownNote {
  data?: string | null;
  requestSave?(): void;
  onInternalDataChange?(): void;
}

export const roomChangesReachProperties: Extension = [
  Prec.lowest(EditorState.transactionFilter.of((transaction) => (obsidianWouldDrop(transaction) ? [transaction, { annotations: [Transaction.userEvent.of("set"), pastHiddenProperties.of(true)], sequential: true }] : transaction))),
  EditorView.updateListener.of((update) => {
    if (!update.transactions.some((transaction) => transaction.annotation(pastHiddenProperties))) return;
    const note = update.state.field(editorInfoField, false) as ShownNote | undefined;
    queueMicrotask(() => {
      note?.requestSave?.();
      if (note?.data !== null) note?.onInternalDataChange?.();
    });
  }),
];
