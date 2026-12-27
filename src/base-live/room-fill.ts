import * as Y from "yjs";
import { type BaseReconcileResult, reconcileBaseRoom } from "../shared/base/base-room";

const COUNTED_ROOT = "specgit:counted";
const FILLED_KEY = "filled";

const clockOf = (doc: Y.Doc): number => Y.getState(doc.store, doc.clientID);

function markCounted(doc: Y.Doc, client: number, from: number, to: number): void {
  if (to <= from) return;
  const counted = doc.getMap<number>(COUNTED_ROOT);
  doc.transact(() => {
    const key = `${client}:${from}`;
    if ((counted.get(key) ?? 0) < to) counted.set(key, to);
  });
}

function markSeeded(doc: Y.Doc, author: number, upTo: number): void {
  const counted = doc.getMap<number>(COUNTED_ROOT);
  if (!counted.has(FILLED_KEY)) counted.set(FILLED_KEY, 1);
  counted.set(`${FILLED_KEY}:${doc.clientID}`, 1);
  if (author !== doc.clientID) markCounted(doc, author, 0, upTo);
}

export function reconcileFromGitHub(doc: Y.Doc, gitSource: string, prefer?: "theirs"): BaseReconcileResult {
  const from = clockOf(doc);
  const result = reconcileBaseRoom(doc, gitSource, { ...(prefer ? { prefer } : { holdConflicts: true }), markFill: (author, upTo) => markSeeded(doc, author, upTo) });
  markCounted(doc, doc.clientID, from, clockOf(doc));
  return result;
}
