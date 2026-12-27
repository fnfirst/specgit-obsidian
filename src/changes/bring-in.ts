import type { BlobsAnswer, BranchFile } from "../auth/git-copy";
import { CasePathIndex, casePathKey, type DocumentRef, isHiddenPath, type VaultPathEntry } from "../mapping";
import { gitBlobShaOfText, hashAlgorithmOfOid } from "./blob-sha";
import type { CopyInFile } from "./copy-in";
import { canBringIn, type VaultFile } from "./vault-state";

export interface BroughtNewer {
  brought: number;
  skipped: number;
}

export interface BringInNewerPorts {
  files(): ReadonlyMap<string, VaultFile> | null;
  isPaused?(path: string): boolean;
  inLiveRoom?(path: string): boolean;
  read(path: string): Promise<string | null>;
  bringIn(path: string): Promise<boolean>;
}

export async function bringInNewer(ports: BringInNewerPorts, only?: string): Promise<BroughtNewer> {
  const files = ports.files();
  const result: BroughtNewer = { brought: 0, skipped: 0 };
  if (files === null) return result;
  for (const file of [...files.values()]) {
    if ((only !== undefined && file.path !== only) || ports.isPaused?.(file.path) || ports.inLiveRoom?.(file.path) || !canBringIn(file)) continue;
    const here = await shaHere(ports, file.path, file.sha);
    if (here !== null && here === file.repoSha) continue;
    if (here !== file.sha) result.skipped++;
    else if ((await ports.bringIn(file.path)) || (await shaHere(ports, file.path, file.sha)) === file.repoSha) result.brought++;
    else result.skipped++;
  }
  return result;
}

async function shaHere(ports: Pick<BringInNewerPorts, "read">, path: string, like: string): Promise<string | null> {
  const text = await ports.read(path);
  return text === null ? null : gitBlobShaOfText(text, hashAlgorithmOfOid(like));
}

export interface DraftSource {
  doc: DocumentRef;
  branch: string;
  blob: string | null;
}

export interface BringInDraftPorts {
  draftOf(path: string): DraftSource | null;
  gitBlobsByOid?(repo: string, files: ReadonlyArray<{ sha: string; path: string }>): Promise<BlobsAnswer>;
  branchFile(doc: DocumentRef, branch: string): Promise<BranchFile>;
  vaultPaths(): Iterable<string>;
  loadedEntries?(): Iterable<VaultPathEntry>;
  create(path: string, text: string): Promise<"created" | "exists" | "failed">;
  bringFor?(path: string, text: string): Promise<void>;
}

export type BroughtDraft =
  | { kind: "brought" }
  | { kind: "exists" }
  | { kind: "case-collision"; existingPath?: string }
  | { kind: "none" }
  | { kind: "unreadable" }
  | { kind: "failed" };

export async function bringInDraft(ports: BringInDraftPorts, path: string): Promise<BroughtDraft> {
  const draft = ports.draftOf(path);
  if (draft === null || isHiddenPath(path)) return { kind: "none" };
  const key = casePathKey(path);
  const conflictHere = (): { kind: "exists" } | { kind: "case-collision"; existingPath?: string } | null => {
    const paths = [...ports.vaultPaths()];
    if (paths.includes(path)) return { kind: "exists" };
    const direct = paths.find((one) => casePathKey(one) === key);
    if (direct !== undefined) return { kind: "case-collision", existingPath: direct };
    const nested = CasePathIndex.fromPaths(paths, ports.loadedEntries?.()).collision(path);
    return nested !== null ? { kind: "case-collision", existingPath: nested } : null;
  };
  const before = conflictHere();
  if (before !== null) return before;
  const text = await draftText(ports, draft);
  if (text === null) return { kind: "unreadable" };
  const afterRead = conflictHere();
  if (afterRead !== null) return afterRead;
  const made = await ports.create(path, text);
  if (made === "exists") return conflictHere() ?? { kind: "exists" };
  if (made !== "created") return { kind: "failed" };
  try {
    await ports.bringFor?.(path, text);
  } catch {
    void 0;
  }
  return { kind: "brought" };
}

async function draftText(ports: BringInDraftPorts, draft: DraftSource): Promise<string | null> {
  if (draft.blob !== null && ports.gitBlobsByOid) {
    const answer = await ports.gitBlobsByOid(draft.doc.repo, [{ sha: draft.blob, path: draft.doc.path }]);
    if (answer.kind === "answered") {
      const read = answer.files.get(draft.blob);
      if (read?.kind === "text") return read.text;
    }
  }
  const file = await ports.branchFile(draft.doc, draft.branch);
  return file.kind === "file" ? file.text : null;
}

export async function copyListed(model: { missingFiles(): readonly CopyInFile[] }, ports: { copyIn?: (files: readonly CopyInFile[], skipped?: readonly string[]) => Promise<unknown> }, paths?: readonly string[], skipped?: readonly string[]): Promise<void> {
  const listed = paths && new Set(paths);
  const files = model.missingFiles().filter((one) => listed?.has(one.path) ?? true);
  if (files.length > 0 || skipped !== undefined) await ports.copyIn?.(files, skipped);
}
