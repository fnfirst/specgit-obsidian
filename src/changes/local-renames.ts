import { sameLogin } from "../shared/review-flow";
import { draftKey, draftWriter, type Draft } from "../stay/draft-state";
import { hasOwnOrAgreedDraft } from "../stay/outbound";
import type { CacheEntry } from "./cache";

export interface LocalRenameEntry {
  readonly from: string;
  readonly base: string | null;
  readonly preSha: string | null;
  readonly at: number;
  readonly chain?: readonly string[];
}

const LOCAL_RENAME_HOLD_MS = 180_000;

export const carriedFrom = (to: string, draft: Draft): string | undefined =>
  draft.renamedFrom ?? (draft.removes ? [...draft.removes].find(([, target]) => target === to)?.[0] : undefined);

export function draftRenamedPaths(
  drafts: ReadonlyMap<string, Draft> | undefined,
  files: ReadonlyMap<string, CacheEntry>,
  login: string,
): Map<string, string> {
  const renamed = new Map<string, string>();
  if (!drafts) return renamed;
  for (const [to, draft] of drafts) {
    const directFrom = carriedFrom(to, draft);
    if (directFrom === undefined) continue;
    const entry = files.get(to);
    if (!entry) continue;
    const key = draftKey(draft);
    const matchingEntry = entry.sentTo !== undefined && key !== null && entry.sentTo !== key ? undefined : entry;
    const related =
      login === "" ||
      hasOwnOrAgreedDraft(matchingEntry, draft, login) ||
      sameLogin(draftWriter(draft), login) ||
      (draft.blob !== null && entry.sha === draft.blob);
    if (related) renamed.set(to, directFrom);
  }
  return renamed;
}

export class LocalRenames {
  private readonly byTarget = new Map<string, LocalRenameEntry>();
  private readonly created = new Set<string>();

  record(oldPath: string, newPath: string, base: string | null, preSha: string | null, now: number): void {
    if (oldPath === "" || newPath === "" || oldPath === newPath) return;
    const wasCreated = this.created.delete(oldPath);
    for (const [to, entry] of [...this.byTarget]) {
      if (entry.from === newPath && to !== oldPath) this.byTarget.delete(to);
    }
    const prev = this.byTarget.get(oldPath);
    if (prev !== undefined) {
      this.byTarget.delete(oldPath);
      if (prev.from === newPath) {
        this.byTarget.delete(newPath);
        return;
      }
      const chain = prev.chain?.includes(oldPath) ? prev.chain : [...(prev.chain ?? []), oldPath];
      this.byTarget.set(newPath, { from: prev.from, base: prev.base, preSha: prev.preSha, at: now, chain });
      return;
    }
    this.byTarget.set(newPath, { from: oldPath, base: wasCreated ? null : base, preSha, at: now });
  }

  noteCreated(path: string): void {
    this.forgetPath(path);
    this.created.add(path);
  }

  confirmOnRepo(path: string): void {
    this.created.delete(path);
  }

  get(path: string): LocalRenameEntry | null {
    return this.byTarget.get(path) ?? null;
  }

  delete(path: string): void {
    this.byTarget.delete(path);
    this.created.delete(path);
  }

  private isChainedFrom(entry: LocalRenameEntry, nextTo: string, from: string, to: string): boolean {
    return nextTo !== to && (entry.from === to || (entry.from === from && entry.chain?.includes(to) === true));
  }

  landed(from: string, to: string): string | null {
    this.byTarget.delete(to);
    let chained: string | null = null;
    for (const [nextTo, entry] of [...this.byTarget]) {
      if (this.isChainedFrom(entry, nextTo, from, to)) {
        this.byTarget.delete(nextTo);
        chained ??= nextTo;
        continue;
      }
      if (entry.from === from) this.byTarget.delete(nextTo);
    }
    return chained;
  }

  settled(from: string, to: string): void {
    this.byTarget.delete(to);
    for (const [nextTo, entry] of [...this.byTarget]) {
      if (entry.from === from && !this.isChainedFrom(entry, nextTo, from, to)) this.byTarget.delete(nextTo);
    }
  }

  forgetPath(path: string): void {
    this.byTarget.delete(path);
    for (const [to, entry] of [...this.byTarget]) {
      if (entry.from === path) this.byTarget.delete(to);
    }
  }

  clear(): void {
    this.byTarget.clear();
    this.created.clear();
  }

  prune(
    vaultHas: (path: string) => boolean,
    repo: ReadonlyMap<string, string>,
    isSent?: (to: string) => boolean,
    files?: ReadonlyMap<string, { sha: string; base: string | null; same?: string }>,
  ): void {
    for (const path of [...this.created]) {
      if (!vaultHas(path)) {
        this.created.delete(path);
        continue;
      }
      const entry = files?.get(path);
      const repoSha = repo.get(path);
      if (entry !== undefined && repoSha !== undefined && (entry.sha === repoSha || entry.same === repoSha || entry.base === entry.sha)) {
        this.created.delete(path);
      }
    }
    for (const [to, entry] of [...this.byTarget]) {
      const repoFromSha = repo.get(entry.from);
      const unpolledMismatch = entry.base === null && entry.preSha !== null && repoFromSha !== undefined && repoFromSha !== entry.preSha;
      if (!vaultHas(to) || repo.has(to) || vaultHas(entry.from) || isSent?.(to) === true || unpolledMismatch) {
        this.byTarget.delete(to);
      }
    }
  }

  hasPendingFrom(
    from: string,
    now: number,
    isSent: (to: string) => boolean,
    vaultHas: (path: string) => boolean,
  ): boolean {
    if (vaultHas(from)) return false;
    for (const [to, entry] of this.byTarget) {
      if (entry.from !== from) continue;
      if (now - entry.at >= LOCAL_RENAME_HOLD_MS) continue;
      if (!vaultHas(to) || isSent(to)) continue;
      return true;
    }
    return false;
  }

  mergeInto(
    renamed: Map<string, string>,
    localRenamed: Set<string>,
    files: ReadonlyMap<string, { sha: string }>,
    repo: ReadonlyMap<string, string>,
  ): void {
    const takenSources = new Set(renamed.values());
    for (const [to, entry] of this.byTarget) {
      if (renamed.has(to) || takenSources.has(entry.from) || files.has(entry.from) || repo.has(to)) continue;
      const target = files.get(to);
      const repoFromSha = repo.get(entry.from);
      if (target === undefined || repoFromSha === undefined) continue;
      if (target.sha !== repoFromSha) continue;
      if (entry.base === null && (entry.preSha ?? target.sha) !== repoFromSha) continue;
      renamed.set(to, entry.from);
      takenSources.add(entry.from);
      localRenamed.add(to);
    }
  }
}

export function localRenameBaseOf(
  cachedOld: { sha: string; base: string | null; sent?: string } | undefined,
  removedOld: { base: string | null } | undefined,
  repoSha: string | null,
): string | null {
  if (cachedOld?.base != null) return cachedOld.base;
  if (removedOld?.base != null) return removedOld.base;
  if (cachedOld !== undefined && repoSha !== null && cachedOld.sha === repoSha) return repoSha;
  return null;
}

export function localRenamePreShaOf(
  cachedOld: { sha: string } | undefined,
  removedOld: { sha: string } | undefined,
): string | null {
  return cachedOld?.sha ?? removedOld?.sha ?? null;
}
