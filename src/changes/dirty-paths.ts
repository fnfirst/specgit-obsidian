export function reconcileLookedDirtyPaths(input: {
  looked: { files: ReadonlyMap<string, { sha: string }>; repo: ReadonlyMap<string, string> } | null;
  dirtyPaths: Set<string>;
  forgottenOnSwitch: Set<string>;
  hasRow: (path: string) => boolean;
  liveText: (path: string) => string | null;
  isRemoteDeleted: (path: string) => boolean;
  matchesCleanFile: (live: string, repoSha: string, fileSha: string | null) => boolean;
  isCandidatePath: (path: string) => boolean;
  openEditors: () => ReadonlyMap<string, string>;
}): boolean {
  const { looked, dirtyPaths, forgottenOnSwitch, hasRow, liveText, isRemoteDeleted, matchesCleanFile, isCandidatePath, openEditors } = input;
  let changed = false;
  if (dirtyPaths.size > 0) {
    for (const path of [...dirtyPaths]) {
      if (hasRow(path) || !looked?.files.has(path)) {
        dirtyPaths.delete(path);
        changed = true;
        continue;
      }
      const repoSha = looked.repo.get(path);
      const vf = looked.files.get(path);
      const live = liveText(path);
      if (live === null || (!repoSha && !isRemoteDeleted(path))) {
        dirtyPaths.delete(path);
        changed = true;
        continue;
      }
      if (repoSha && matchesCleanFile(live, repoSha, vf?.sha ?? null)) {
        dirtyPaths.delete(path);
        changed = true;
      }
    }
  }
  if (looked !== null) {
    for (const path of [...forgottenOnSwitch]) {
      const vf = looked.files.get(path);
      const repoSha = looked.repo.get(path);
      const live = liveText(path);
      if (hasRow(path) || !vf || !repoSha || live === null || matchesCleanFile(live, repoSha, vf.sha)) {
        forgottenOnSwitch.delete(path);
      }
    }
    for (const [path, live] of openEditors()) {
      if (!isCandidatePath(path) || hasRow(path) || dirtyPaths.has(path) || forgottenOnSwitch.has(path)) continue;
      const vf = looked.files.get(path);
      const repoSha = looked.repo.get(path);
      if (!vf || !repoSha) continue;
      if (!matchesCleanFile(live, repoSha, vf.sha)) {
        dirtyPaths.add(path);
        changed = true;
      }
    }
  }
  return changed;
}
