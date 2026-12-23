import * as Y from "yjs";
import type { DocumentRef } from "../mapping";
import type { CacheEntry } from "../changes/cache";
import type { ChangesModel } from "../changes/model";
import type { Room } from "../room/room";
import { lookedRenamedNames } from "../mapping";
import { DRAFT_SAID } from "../stay/words";
import { rememberPublished } from "./published-copies";

type Renamed = "renamed" | "exists" | "gone" | "failed";

const running = new Set<string>();
const joined = new WeakMap<object, string>();

const noteOf = (doc: DocumentRef): string => `${doc.repo}\n${doc.path}`;

export const noteLive = (file: object, doc: DocumentRef): void => void joined.set(file, noteOf(doc));

export const isBeingRenamed = (path: string): boolean => running.has(path);

const isPublished = (entry: CacheEntry | null): entry is CacheEntry => entry !== null && entry.sha === entry.base && (entry.sent ?? entry.sha) === entry.sha;

interface OldRoom {
  update: Uint8Array;
}

export const oldRoomOf = (room: Room | null): OldRoom | null => (room === null || room.text.length === 0 ? null : { update: Y.encodeStateAsUpdate(room.doc) });

interface FollowRenameDeps {
  onRenamed(listener: (doc: DocumentRef, to: string) => void): () => void;
  vaultPathFor(repoPath: string): string;
  documentFor(vaultPath: string): DocumentRef | null;
  fileAt(vaultPath: string): object | null;
  ownMoves?(vaultPath: string): Promise<void> | null;
  rejoinEnded?(doc: DocumentRef): void;
  onNoteBranch(doc: DocumentRef): boolean;
  oldRoom(doc: DocumentRef): OldRoom | null;
  carry(doc: DocumentRef, update: Uint8Array): void;
  uncarry(doc: DocumentRef): void;
  entries?: Pick<ChangesModel, "cacheEntry" | "followedRename">;
  renameOwn(from: string, to: string): Promise<Renamed>;
  toast(words: string): void;
}

export function followRenamedNotes(deps: FollowRenameDeps): () => void {
  const mine = new Set<string>();
  const told = new Map<string, string>();
  return deps.onRenamed((doc, to) => {
    const from = deps.vaultPathFor(doc.path);
    const target = deps.vaultPathFor(to);
    const mapped = deps.documentFor(target);
    if (from === target || mapped === null || mapped.repo !== doc.repo || mapped.path !== to) return;
    const moving = deps.ownMoves?.(from);
    if (moving) return void moving.then(() => deps.rejoinEnded?.(doc));
    const file = deps.fileAt(from);
    if (file === null || joined.get(file) !== noteOf(doc) || !deps.onNoteBranch(doc) || mine.has(from)) return;
    mine.add(from);
    running.add(from);
    const old = deps.oldRoom(doc);
    if (old !== null) deps.carry(mapped, old.update);
    const names = lookedRenamedNames(null, from, target);
    const entry = deps.entries?.cacheEntry(from) ?? null;
    const clean = isPublished(entry) ? entry : null;
    rememberPublished(target, old === null ? null : (clean?.sha ?? null));
    joined.set(file, noteOf(mapped));
    void deps
      .renameOwn(from, target)
      .catch((): Renamed => "failed")
      .then((done) => {
        if (done === "renamed") {
          if (clean !== null) deps.entries?.followedRename(from, target, clean);
          return (told.delete(from), deps.toast(DRAFT_SAID.renamed(...names)));
        }
        if (joined.get(file) === noteOf(mapped)) joined.set(file, noteOf(doc));
        deps.uncarry(mapped);
        rememberPublished(target, null);
        if (done === "gone" || told.get(from) === `${done} ${target}`) return;
        told.set(from, `${done} ${target}`);
        deps.toast(done === "exists" ? DRAFT_SAID.renameTaken(...names) : DRAFT_SAID.renameFailed(...names));
      })
      .finally(() => (mine.delete(from), running.delete(from)));
  });
}
