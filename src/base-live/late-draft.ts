import type { MainFile } from "../auth/git-copy";
import { gitBlobShaOfText, hashAlgorithmOfOid } from "../changes/blob-sha";
import type { ChangesModel } from "../changes/model";

type DraftModel = Pick<ChangesModel, "vault" | "draftFor" | "draftsKnown" | "sentSha" | "cacheEntry" | "refresh">;

export const isVersion = (text: string | null, sha: string): boolean => text !== null && gitBlobShaOfText(text, hashAlgorithmOfOid(sha)) === sha;

export const isOtherDraft = (file: MainFile, known: { sha: string; main: boolean } | null): file is MainFile & { kind: "file" } => file.kind === "file" && known?.main === false && file.sha !== known.sha;

export const mainShaOf = (model: DraftModel, path: string): string | null => model.vault()?.files.get(path)?.repoSha ?? null;

export function isMainBeforeDraft(model: DraftModel, path: string, sha: string): boolean {
  const draft = model.draftFor(path);
  return draft !== undefined && draft.blob !== sha && mainShaOf(model, path) === sha;
}

function missesDraft(model: DraftModel, path: string, file: MainFile): boolean {
  if (file.kind !== "file") return false;
  const drafted = model.draftFor(path)?.blob ?? null;
  if (drafted !== null) return isMainBeforeDraft(model, path, file.sha) || (drafted !== file.sha && drafted === model.sentSha(path));
  const sent = model.draftsKnown() ? null : model.sentSha(path);
  return sent !== null && sent !== file.sha && mainShaOf(model, path) === file.sha;
}

const GITHUB_LATE_MS = 60_000;

interface Late {
  kind: "late";
  newest: string | null;
}

function isNewerThanTheList(model: DraftModel, path: string, sha: string): boolean {
  const sentAt = model.cacheEntry(path)?.sentAt ?? 0;
  return model.draftsKnown() && sha !== mainShaOf(model, path) && Date.now() - sentAt >= GITHUB_LATE_MS;
}

export async function withItsDraft(model: DraftModel, path: string, first: MainFile, read: () => Promise<MainFile>, waits: readonly number[], isOther: (file: MainFile) => boolean = () => false): Promise<MainFile | Late> {
  let file = first;
  let isLate = missesDraft(model, path, file) || isOther(file);
  for (const wait of waits) {
    if (!isLate) break;
    if (wait > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, wait));
    await model.refresh({ fresh: true });
    file = await read();
    isLate = !model.draftsKnown() || missesDraft(model, path, file) || isOther(file);
  }
  return isLate ? { kind: "late", newest: file.kind === "file" && isNewerThanTheList(model, path, file.sha) ? file.sha : null } : file;
}
