import type { ChangesModel } from "../changes/model";
import { onGitHubFiles } from "../changes/vault-state";

export type NewerSource = Pick<ChangesModel, "state" | "vault" | "row" | "draftInfo" | "draftsShown" | "subscribe">;

export function newerOnGitHub(model: NewerSource, paths: readonly string[]): string[] {
  const vault = model.vault();
  const published = new Set(vault ? onGitHubFiles(vault) : []);
  return paths.filter((path) => {
    if (published.has(path) || model.row(path)?.change.mainMoved === true) return true;
    const { draft, sent, holdsDraft } = model.draftInfo(path);
    return draft !== null && draft.blob !== null && !holdsDraft && draft.blob !== sent;
  });
}
