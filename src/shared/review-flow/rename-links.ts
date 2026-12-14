import { isGroupBranch } from "./groups";
import type { InFlightMap } from "./in-flight";

export function renameLinks(paths: InFlightMap, browsedBranch: string, place: (repoPath: string) => string = (path) => path): { from: ReadonlyMap<string, string>; to: ReadonlyMap<string, string> } {
  const from = new Map<string, string>();
  const to = new Map<string, string>();
  const review = (branch: string): boolean => branch !== browsedBranch && !isGroupBranch(branch);
  for (const [path, entries] of Object.entries(paths)) {
    for (const entry of entries) {
      if (!entry.isReviewBranch || !review(entry.branch) || entry.changedStatus !== "renamed" || !entry.renamedFrom) continue;
      const old = place(entry.renamedFrom);
      if (old === path) continue;
      if (!from.has(path)) from.set(path, old);
      const kept = (paths[old] ?? []).some((other) => other.isReviewBranch && review(other.branch) && other.branch !== entry.branch && other.changedStatus !== "removed");
      if (kept && !to.has(old)) to.set(old, path);
    }
  }
  return { from, to };
}
