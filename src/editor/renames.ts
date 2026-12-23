import type { Plugin } from "obsidian";
import { guardLinkUpdates } from "../changes/link-guard";
import type { setUpChanges } from "../changes/setup";
import type { DocumentRef } from "../mapping";
import { showNotice } from "../notices";
import { keepOpenPropertiesCurrent } from "../properties/open-field";
import type { RoomPool } from "../room/pool";
import { followRenamedNotes, oldRoomOf } from "./follow-rename";

interface RenamePorts {
  changes: Pick<ReturnType<typeof setUpChanges>, "flows" | "model">;
  rooms: Pick<RoomPool, "carry" | "rejoin" | "roomFor" | "uncarry">;
  tokens: { onRenamed(listener: (doc: DocumentRef, to: string) => void): () => void; keeps?: (doc: DocumentRef) => { joined(): void } | null };
  documentFor: (path: string) => DocumentRef | null;
  renameOwn: (from: string, to: string) => Promise<"renamed" | "exists" | "gone" | "failed">;
}

export function setUpRenames(plugin: Plugin, { changes, rooms, tokens, documentFor, renameOwn }: RenamePorts): void {
  keepOpenPropertiesCurrent(plugin, (path) => documentFor(path) !== null);
  guardLinkUpdates(plugin, {
    synced: (path) => documentFor(path) !== null,
    renameOutcome: (from) => changes.flows.renameOutcome(from),
    endUndoStep: (path) => {
      const doc = documentFor(path);
      if (doc) rooms.roomFor(doc)?.undo.endStep();
    },
  });
  tokens.keeps = (doc) => {
    const path = changes.model.vaultPathFor(doc.path);
    const { moves } = changes.flows;
    if (!moves.cameBack(path)) return null;
    const quiet = (): boolean => moves.settled(path) === null;
    const askedQuiet = quiet();
    return { joined: () => void (askedQuiet && quiet() && moves.joinedNote(path)) };
  };
  plugin.register(
    followRenamedNotes({
      onRenamed: (listener) => tokens.onRenamed(listener),
      vaultPathFor: (path) => changes.model.vaultPathFor(path),
      documentFor,
      fileAt: (path) => plugin.app.vault.getFileByPath(path),
      ownMoves: (path) => changes.flows.moves.settled(path),
      rejoinEnded: (doc) => {
        if (rooms.roomFor(doc)?.failureCode === "room_ended") rooms.rejoin(doc);
      },
      onNoteBranch: () => true,
      oldRoom: (doc) => oldRoomOf(rooms.roomFor(doc)),
      carry: (doc, update) => rooms.carry(doc, update),
      uncarry: (doc) => rooms.uncarry(doc),
      entries: changes.model,
      renameOwn,
      toast: (words) => showNotice(words),
    }),
  );
}
