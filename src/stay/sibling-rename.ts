import { isEmptyBlob } from "../changes/blob-sha";
import { type CacheEntry } from "../changes/cache";
import { unchangedHere } from "../changes/unchanged-here";
import type { Looked } from "../changes/model";
import { lookedRenamedNames } from "../mapping";
import type { Draft } from "./draft-state";
import type { StayState } from "./state";
import type { StayPorts } from "./types";
import { DRAFT_SAID } from "./words";

interface SiblingRenameEnv {
  ports: StayPorts;
  state: StayState;
  emptyBlob: string;
  matchesDraftIdentity: (entry: Pick<CacheEntry, "sentTo">, draft: Pick<Draft, "prNumber" | "inGroup" | "branch">) => boolean;
  listedAsOtherDraft: (byPath: ReadonlyMap<string, Draft>, from: string, draft: Pick<Draft, "branch" | "prNumber">) => boolean;
  isRenamedFrom: (draft: Draft, from: string, to: string) => boolean;
  isRemovedBy: (draft: Draft, from: string) => boolean;
  isCleanRenameSource: (looked: Looked, byPath: ReadonlyMap<string, Draft>, from: string, to: string, entry: CacheEntry, draft: Draft) => { exactBlob: boolean; clean: boolean };
  hasConcurrentDraft: (looked: Looked, byPath: ReadonlyMap<string, Draft>, from: string, draft: Pick<Draft, "branch" | "prNumber">) => boolean;
  trailingNewlineMatch: (text: string, blob: string) => string | null;
}

export async function runTellSiblingRename(env: SiblingRenameEnv, looked: Looked, to: string, draft: Draft): Promise<void> {
  const { ports, state } = env;
  if (draft.inGroup === true) return;
  const byPath = looked.drafts?.byPath ?? new Map<string, Draft>();
  for (const [from, entry] of looked.files) {
    if (from === to || entry.sha === draft.blob || !env.matchesDraftIdentity(entry, draft) || ports.inGroup(from)) continue;
    const fromDoc = ports.documentFor(from);
    if (fromDoc === null) continue;
    if (env.listedAsOtherDraft(byPath, from, draft)) continue;
    if (draft.renamedFrom !== undefined && draft.renamedFrom !== from) continue;
    const sameDraftListed = byPath.has(from) && !env.listedAsOtherDraft(byPath, from, draft);
    const positiveEvidence = env.isRenamedFrom(draft, from, to) || env.isRemovedBy(draft, from) || sameDraftListed;
    if (!positiveEvidence) continue;
    const token = looked.repo.get(from) ?? state.data.seen?.[from] ?? draft.branch;
    let { clean } = env.isCleanRenameSource(looked, byPath, from, to, entry, draft);
    if (!clean && draft.blob !== null && draft.blob !== env.emptyBlob && !isEmptyBlob(draft.blob) && !env.hasConcurrentDraft(looked, byPath, from, draft)) {
      const localText = await ports.vault.read(from);
      clean = localText !== null && env.trailingNewlineMatch(localText, draft.blob) !== null;
    }
    const editedLocally = !clean && !unchangedHere(entry);
    if (state.noteRenameTold(from, to, token, ports.now())) {
      ports.notify(DRAFT_SAID.renameKept(...lookedRenamedNames(looked, from, to), editedLocally));
    }
    return;
  }
}
