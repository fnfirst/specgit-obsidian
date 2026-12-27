import type { App } from "obsidian";
import type { Connections } from "../connect/connections";
import type { OfflineLocalRenameFlush } from "./offline-local-rename";
import { baseBelongsToRepo, type BaseStore } from "../disk/bases";
import { type Eol, eolOf, toLf } from "../disk/line-endings";
import { docKey, type DocumentRef, fileFor, type MappingSettings } from "../mapping";
import { within } from "../patience";
import type { GroupsRead } from "../review/review-api";
import { type InFlightBranch, sameLogin } from "../shared/review-flow";
import { type Draft, follows, type StayDrafts } from "../stay/draft-state";

export type PendingOfflineRenameResult = string | null | { kind: "conflict" | "retry" };

export async function resolvePendingOfflineRename(deps: {
  app: App;
  path: string;
  config: MappingSettings & { login: string; stayConnected: boolean; stayDrafts: StayDrafts };
  connections: Connections;
  stayPolicy?: (path: string, draft: Draft) => StayDrafts;
  renamedTo: (doc: DocumentRef) => Promise<{ path: string } | null | "unknown">;
  readGroups: (repo: string) => Promise<GroupsRead>;
  vaultPathFor: (repoPath: string) => string;
  lastDrafts: ReadonlyMap<string, Draft> | null;
  bases: BaseStore;
  sentBase: (path: string, doc: DocumentRef) => Promise<string | null> | null;
  gitCopyRead: (doc: DocumentRef) => Promise<string | null>;
  flushLocal?: (path: string) => Promise<OfflineLocalRenameFlush>;
  duringOwnRename?: <T>(from: string, to: string, run: () => Promise<T>) => Promise<T>;
}): Promise<PendingOfflineRenameResult> {
  const doc = fileFor(deps.config, deps.path);
  if (!doc || !deps.connections.isPausedOffline(doc, deps.config.stayConnected)) return null;
  if (deps.flushLocal) {
    const flushed = await deps.flushLocal(deps.path);
    if (flushed.kind === "conflict" || flushed.kind === "retry") return { kind: flushed.kind };
    if (flushed.kind !== "none") return null;
  }
  const matchesInFlightEntry = (entry: InFlightBranch): boolean =>
    entry.changedStatus !== "removed" &&
    typeof entry.renamedFrom === "string" &&
    entry.renamedFrom !== "" &&
    (entry.renamedFrom === doc.path || deps.vaultPathFor(entry.renamedFrom) === deps.path) &&
    (deps.config.stayDrafts === "everyone" ||
      (deps.config.login !== "" &&
        (sameLogin(entry.authorLogin, deps.config.login) ||
          sameLogin(entry.prAuthorLogin, deps.config.login) ||
          sameLogin(entry.ownerLogin, deps.config.login) ||
          (entry.writers?.some((one) => sameLogin(one, deps.config.login)) ?? false))));
  let nextPath: string | null = null;
  const moved = await deps.renamedTo(doc).catch(() => null);
  if (moved && moved !== "unknown") {
    nextPath = deps.vaultPathFor(moved.path);
  } else {
    if (deps.lastDrafts !== null) {
      for (const [candidate, draft] of deps.lastDrafts) {
        if (candidate === deps.path || fileFor(deps.config, candidate) === null) continue;
        if (draft.renamedFrom !== deps.path && draft.removes?.get(deps.path) !== candidate) continue;
        const policy = deps.stayPolicy?.(candidate, draft) ?? deps.config.stayDrafts;
        if (follows(draft, deps.config.login, undefined, policy) || (deps.config.login !== "" && sameLogin(draft.by, deps.config.login))) {
          nextPath = candidate;
          break;
        }
      }
    }
    if (nextPath === null && moved === null) {
      const groups = await within(deps.readGroups(doc.repo).catch(() => null), 1_500, null);
      if (groups && groups.kind !== "unknown" && groups.kind !== "rate_limited" && groups.paths) {
        for (const [repoTarget, entries] of Object.entries(groups.paths)) {
          const candidate = deps.vaultPathFor(repoTarget);
          if (candidate === deps.path || fileFor(deps.config, candidate) === null) continue;
          if (entries.some(matchesInFlightEntry)) {
            nextPath = candidate;
            break;
          }
        }
      }
    }
  }
  const nextDoc = nextPath !== null ? fileFor(deps.config, nextPath) : null;
  if (nextPath === null || nextPath === deps.path || nextDoc === null) return null;
  if (deps.app.vault.getAbstractFileByPath(nextPath) !== null) return null;
  const file = deps.app.vault.getFileByPath(deps.path);
  if (!file) return null;
  const storedBase = deps.bases.read(deps.path);
  const sameRepoBase = storedBase.status === "found" && baseBelongsToRepo(storedBase.base, doc.repo);
  let ancestorText: string | null = sameRepoBase ? storedBase.base.text : null;
  let ancestorEol: Eol | null = sameRepoBase ? storedBase.base.eol : null;
  if (ancestorText === null) {
    const pendingSent = deps.sentBase(deps.path, doc);
    if (pendingSent !== null) ancestorText = await pendingSent.catch(() => null);
  }
  if (ancestorText === null) ancestorText = await deps.gitCopyRead(doc).catch(() => null);
  if (ancestorText !== null && ancestorEol === null) {
    const currentDisk = await deps.app.vault.read(file).catch(() => null);
    ancestorEol = currentDisk !== null ? eolOf(currentDisk) : "lf";
  }
  const runRename = async (): Promise<void> => {
    const fm = deps.app.fileManager as { renameFile?: (target: typeof file, to: string) => Promise<void> } | undefined;
    if (typeof fm?.renameFile === "function") await fm.renameFile(file, nextPath);
    else await deps.app.vault.rename(file, nextPath);
  };
  if (deps.duringOwnRename) await deps.duringOwnRename(deps.path, nextPath, runRename);
  else await runRename();
  if (ancestorText !== null) {
    deps.bases.write(nextPath, { room: null, doc: docKey(nextDoc), text: toLf(ancestorText), eol: ancestorEol ?? "lf", lineage: [] });
  }
  return nextPath;
}
