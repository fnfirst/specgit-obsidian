import { asGitHubWrites } from "../changes/base-as-github";
import { gitBlobShaOfText, hashAlgorithmOfOid, isEmptyBlob } from "../changes/blob-sha";
import type { CacheEntry } from "../changes/cache";
import { type DocumentRef, pathKind } from "../mapping";
import type { Draft } from "./draft-state";
import { READS_PER_PASS } from "./inbound";
import type { StayPorts } from "./types";

export async function baseHeldByDraft(
  ports: Pick<StayPorts, "vault" | "draftFile">,
  budget: { reads(): number; spendRead(): void; cutPass(): void },
  path: string,
  entry: Pick<CacheEntry, "sha">,
  doc: DocumentRef,
  draft: Pick<Draft, "blob" | "branch">,
): Promise<boolean | "wait"> {
  if (pathKind(path) !== "base" || draft.blob === null || isEmptyBlob(draft.blob)) return false;
  const mine = await ports.vault.read(path);
  if (mine === null || gitBlobShaOfText(mine, hashAlgorithmOfOid(entry.sha)) !== entry.sha) return "wait";
  if (budget.reads() >= READS_PER_PASS) {
    budget.cutPass();
    return "wait";
  }
  budget.spendRead();
  const there = await ports.draftFile(doc, draft.branch);
  if (there.kind !== "file" || there.sha !== draft.blob || (await ports.vault.read(path)) !== mine) return "wait";
  return asGitHubWrites(path, mine, there.text) === there.text;
}
