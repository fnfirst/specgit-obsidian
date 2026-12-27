import * as Y from "yjs";
import type { Splice } from "./splice";

export interface Written extends Splice {
  typed: boolean;
}

const SPACES = /^ +$/;

const CELL_END = /^ *\|/;

export function typedOrPadding(edits: readonly Splice[], caret: number | null): boolean[] {
  let shift = 0;
  return edits.map(({ from, to, insert }) => {
    const start = from + shift;
    shift += insert.length - (to - from);
    return !SPACES.test(insert) || (caret !== null && start < caret && caret <= start + insert.length);
  });
}

function letterBeforeGonePadding(text: Y.Text, { doc: { store } }: Y.Transaction, at: number): Y.Item | null {
  if (at === 0) return null;
  const { item: id } = Y.createRelativePositionFromTypeIndex(text, at - 1);
  const letter = id === null ? null : Y.getItem(store, id);
  if (!(letter instanceof Y.Item) || letter.lastId.clock !== id!.clock || !letter.right?.deleted) return null;
  return CELL_END.test(text.toJSON().slice(at)) ? letter : null;
}

export function insertTyped(text: Y.Text, transaction: Y.Transaction, at: number, insert: string): void {
  const letter = letterBeforeGonePadding(text, transaction, at);
  if (letter === null) return text.insert(at, insert);
  const { store, clientID } = transaction.doc;
  const { right } = letter;
  new Y.Item(Y.createID(clientID, Y.getState(store, clientID)), letter, letter.lastId, right, right!.id, text, null, new Y.ContentString(insert)).integrate(transaction, 0);
  if (text._searchMarker) text._searchMarker.length = 0;
}

export function writeEdits(text: Y.Text, transaction: Y.Transaction, edits: readonly Written[]): void {
  for (const { from, to, insert, typed } of [...edits].reverse()) {
    if (to > from) text.delete(from, to - from);
    if (insert === "") continue;
    if (typed) insertTyped(text, transaction, from, insert);
    else text.insert(from, insert);
  }
}
