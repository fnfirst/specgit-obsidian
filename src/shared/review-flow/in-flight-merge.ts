import { isGroupBranch } from "./groups";
import type { InFlightResponse } from "./in-flight";

export function isIncompleteInFlight(body: InFlightResponse): boolean {
  return body.stale === true || (body.unscanned ?? 0) > 0;
}

export function pruneClosedInFlight(data: InFlightResponse, closedPrs?: ReadonlySet<number>): InFlightResponse {
  if (!closedPrs || closedPrs.size === 0) return data;
  let pathsChanged = false;
  const nextPaths: InFlightResponse["paths"] = {};
  for (const [path, entries] of Object.entries(data.paths)) {
    const keptEntries = entries.filter((e) => !(e.prNumber && e.prNumber > 0 && closedPrs.has(e.prNumber)));
    if (keptEntries.length !== entries.length) pathsChanged = true;
    if (keptEntries.length > 0) nextPaths[path] = keptEntries;
  }
  let groupsChanged = false;
  let nextGroups = data.groups;
  if (data.groups) {
    const keptGroups = Object.entries(data.groups).filter(([, overview]) => !(overview.prNumber > 0 && closedPrs.has(overview.prNumber)));
    if (keptGroups.length !== Object.keys(data.groups).length) {
      groupsChanged = true;
      nextGroups = Object.fromEntries(keptGroups);
    }
  }
  if (!pathsChanged && !groupsChanged) return data;
  return {
    ...data,
    ...(pathsChanged ? { paths: nextPaths } : {}),
    ...(groupsChanged ? { groups: nextGroups } : {}),
  };
}

export function mergeIncompleteInFlight(
  prev: InFlightResponse | null,
  next: InFlightResponse,
  closedPrs?: ReadonlySet<number>,
): InFlightResponse {
  return mergeHoldingInFlight(prev, next, closedPrs).merged;
}

export function mergeHoldingInFlight(
  prev: InFlightResponse | null,
  next: InFlightResponse,
  closedPrs?: ReadonlySet<number>,
): { merged: InFlightResponse; holding: boolean } {
  const cleanNext = pruneClosedInFlight(next, closedPrs);
  if (!prev || !isIncompleteInFlight(cleanNext)) return { merged: cleanNext, holding: false };
  const cleanPrev = pruneClosedInFlight(prev, closedPrs);
  const nextBranchByPr = new Map<number, string>();
  const nextReviewLatestByBranch = new Map<string, { latestAt: string; renamedFroms: Set<string> }>();
  for (const entries of Object.values(cleanNext.paths)) {
    for (const entry of entries) {
      if (entry.prNumber && entry.prNumber > 0) nextBranchByPr.set(entry.prNumber, entry.branch);
      if (entry.isReviewBranch && !isGroupBranch(entry.branch)) {
        let info = nextReviewLatestByBranch.get(entry.branch);
        if (!info) nextReviewLatestByBranch.set(entry.branch, (info = { latestAt: entry.lastCommitAt, renamedFroms: new Set() }));
        if (entry.lastCommitAt > info.latestAt) info.latestAt = entry.lastCommitAt;
        if (entry.renamedFrom) info.renamedFroms.add(entry.renamedFrom);
      }
    }
  }
  let pathsChanged = false;
  const mergedPaths: InFlightResponse["paths"] = { ...cleanNext.paths };
  for (const [path, prevEntries] of Object.entries(cleanPrev.paths)) {
    const cur = mergedPaths[path];
    const seenBranches = new Set((cur ?? []).map((e) => e.branch));
    const missing = prevEntries.filter((e) => {
      if (seenBranches.has(e.branch)) return false;
      if (e.prNumber && e.prNumber > 0) {
        const nextBranch = nextBranchByPr.get(e.prNumber);
        if (nextBranch !== undefined && nextBranch !== e.branch) return false;
      }
      if (e.isReviewBranch && !isGroupBranch(e.branch)) {
        const info = nextReviewLatestByBranch.get(e.branch);
        if (info && (info.latestAt >= e.lastCommitAt || info.renamedFroms.has(path))) return false;
      }
      return true;
    });
    if (missing.length > 0) {
      mergedPaths[path] = cur ? [...cur, ...missing] : missing;
      pathsChanged = true;
    }
  }
  const prevGroups = cleanPrev.groups ?? {};
  const nextGroups = cleanNext.groups ?? {};
  const nextGroupPrs = new Set(Object.values(nextGroups).flatMap((g) => (g.prNumber > 0 ? [g.prNumber] : [])));
  const extraGroups = Object.entries(prevGroups).filter(
    ([branch, overview]) => !(branch in nextGroups) && !(overview.prNumber > 0 && nextGroupPrs.has(overview.prNumber)),
  );
  const hasMissingGroup = extraGroups.length > 0;
  if (!pathsChanged && !hasMissingGroup) return { merged: cleanNext, holding: false };
  return {
    merged: {
      ...cleanNext,
      paths: pathsChanged ? mergedPaths : cleanNext.paths,
      ...(cleanPrev.groups !== undefined || cleanNext.groups !== undefined
        ? { groups: hasMissingGroup ? { ...Object.fromEntries(extraGroups), ...nextGroups } : cleanNext.groups }
        : {}),
    },
    holding: true,
  };
}
