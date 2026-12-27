import { isGroupBranch } from "./groups";
import type { InFlightResponse } from "./in-flight";

export function isIncompleteInFlight(body: InFlightResponse): boolean {
  return body.stale === true || (body.unscanned ?? 0) > 0;
}

function pruneMapClosed(map: InFlightResponse["paths"], closedPrs: ReadonlySet<number>): { map: InFlightResponse["paths"]; changed: boolean } {
  let changed = false;
  const next: InFlightResponse["paths"] = {};
  for (const [path, entries] of Object.entries(map)) {
    const keptEntries = entries.filter((e) => !(e.prNumber && e.prNumber > 0 && closedPrs.has(e.prNumber)));
    if (keptEntries.length !== entries.length) changed = true;
    if (keptEntries.length > 0) next[path] = keptEntries;
  }
  return { map: changed ? next : map, changed };
}

export function pruneClosedInFlight(data: InFlightResponse, closedPrs?: ReadonlySet<number>): InFlightResponse {
  if (!closedPrs || closedPrs.size === 0) return data;
  const pathsPruned = pruneMapClosed(data.paths, closedPrs);
  const commentsPruned = data.commentPrs ? pruneMapClosed(data.commentPrs, closedPrs) : null;
  let groupsChanged = false;
  let nextGroups = data.groups;
  if (data.groups) {
    const keptGroups = Object.entries(data.groups).filter(([, overview]) => !(overview.prNumber > 0 && closedPrs.has(overview.prNumber)));
    if (keptGroups.length !== Object.keys(data.groups).length) {
      groupsChanged = true;
      nextGroups = Object.fromEntries(keptGroups);
    }
  }
  if (!pathsPruned.changed && !commentsPruned?.changed && !groupsChanged) return data;
  const next: InFlightResponse = {
    ...data,
    ...(pathsPruned.changed ? { paths: pathsPruned.map } : {}),
    ...(commentsPruned?.changed ? (Object.keys(commentsPruned.map).length > 0 ? { commentPrs: commentsPruned.map } : {}) : {}),
    ...(groupsChanged ? { groups: nextGroups } : {}),
  };
  if (commentsPruned?.changed && Object.keys(commentsPruned.map).length === 0) delete next.commentPrs;
  return next;
}

function mergeMapFromPrev(
  prevMap: InFlightResponse["paths"],
  nextMap: InFlightResponse["paths"],
  nextBranchByPr: ReadonlyMap<number, string>,
  nextReviewLatestByBranch: ReadonlyMap<string, { latestAt: string; renamedFroms: Set<string> }>,
): { map: InFlightResponse["paths"]; changed: boolean } {
  let changed = false;
  const merged: InFlightResponse["paths"] = { ...nextMap };
  for (const [path, prevEntries] of Object.entries(prevMap)) {
    const cur = merged[path];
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
      merged[path] = cur ? [...cur, ...missing] : missing;
      changed = true;
    }
  }
  return { map: merged, changed };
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
  for (const map of [cleanNext.paths, cleanNext.commentPrs]) {
    if (!map) continue;
    for (const entries of Object.values(map)) {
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
  }
  const pathsMerged = mergeMapFromPrev(cleanPrev.paths, cleanNext.paths, nextBranchByPr, nextReviewLatestByBranch);
  const commentsMerged = cleanPrev.commentPrs || cleanNext.commentPrs
    ? mergeMapFromPrev(cleanPrev.commentPrs ?? {}, cleanNext.commentPrs ?? {}, nextBranchByPr, nextReviewLatestByBranch)
    : null;
  const prevGroups = cleanPrev.groups ?? {};
  const nextGroups = cleanNext.groups ?? {};
  const nextGroupPrs = new Set(Object.values(nextGroups).flatMap((g) => (g.prNumber > 0 ? [g.prNumber] : [])));
  const extraGroups = Object.entries(prevGroups).filter(
    ([branch, overview]) => !(branch in nextGroups) && !(overview.prNumber > 0 && nextGroupPrs.has(overview.prNumber)),
  );
  const hasMissingGroup = extraGroups.length > 0;
  if (!pathsMerged.changed && !commentsMerged?.changed && !hasMissingGroup) return { merged: cleanNext, holding: false };
  const mergedNames = cleanPrev.names || cleanNext.names ? { ...cleanPrev.names, ...cleanNext.names } : undefined;
  return {
    merged: {
      ...cleanNext,
      paths: pathsMerged.changed ? pathsMerged.map : cleanNext.paths,
      ...(commentsMerged?.changed ? { commentPrs: commentsMerged.map } : {}),
      ...(mergedNames && Object.keys(mergedNames).length > 0 ? { names: mergedNames } : {}),
      ...(cleanPrev.groups !== undefined || cleanNext.groups !== undefined
        ? { groups: hasMissingGroup ? { ...Object.fromEntries(extraGroups), ...nextGroups } : cleanNext.groups }
        : {}),
    },
    holding: true,
  };
}
