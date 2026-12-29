import { GROUP_BRANCH_PREFIX, isGroupBranch, type GroupOverview } from "./groups";
import { isViewersBranch, mergedInFlightMap, openedBy, type InFlightBranch, type InFlightMap, type InFlightResponse } from "./in-flight";
import { sameLogin } from "./people";
import { branchNamespace, isSaveBranchFor, SHARED_NAMESPACE, userNamespace, type SavesTo } from "./review-branch-names";

export const CHANGE_GRACE_MS = 45_000;

export type InFlightChange =
  | { kind: "grouped"; id: string; name: string; nameFromServer?: true; prNumber: number; prUrl: string; paths: readonly string[]; viewer: string | null; at: string; branches?: readonly string[] }
  | {
      kind: "released";
      id: string;
      ended: boolean;
      files: ReadonlyArray<{ path: string; branch: string; prNumber: number; prUrl: string; isDraft: boolean }>;
      ending?: { remaining: number; total: number };
      viewer: string | null;
      at: string;
    }
  | { kind: "renamed"; id: string; name: string }
  | { kind: "endingStopped"; id: string }
  | { kind: "draft"; paths: readonly string[]; groupIds: readonly string[]; isDraft: boolean; prNumbers?: readonly number[]; viewer?: string | null; branches?: readonly string[] }
  | { kind: "gone"; prNumbers: readonly number[]; paths: readonly string[]; groupIds?: readonly string[]; viewer?: string | null; branches?: readonly string[] };

export const releasedChange = (id: string, ended: boolean, files: Extract<InFlightChange, { kind: "released" }>["files"], viewer: string | null, at: string, ending?: { remaining: number; total: number }): InFlightChange => ({ kind: "released", id, ended, files, viewer, at, ...(ending ? { ending } : {}) });

const branchOf = (id: string): string => `${GROUP_BRANCH_PREFIX}${id}`;

const groupInPaths = (response: InFlightResponse, branch: string): boolean => Object.values(response.paths).some((entries) => entries.some((entry) => entry.branch === branch));

const isReview = (entry: InFlightBranch): boolean => entry.isReviewBranch;

function entryMatchesViewer(entry: InFlightBranch, viewer: string, saves?: SavesTo): boolean {
  if (isViewersBranch(entry, viewer)) return true;
  const owner = openedBy(entry);
  if (owner !== null) return false;
  const ns = branchNamespace(entry.branch);
  if (ns !== null && ns !== SHARED_NAMESPACE) return ns === userNamespace(viewer);
  if (entry.authorLogin != null && entry.authorLogin !== "") return sameLogin(entry.authorLogin, viewer);
  return isSaveBranchFor(entry.branch, viewer, saves);
}

function matchesDraftEntry(
  entry: InFlightBranch,
  change: Pick<Extract<InFlightChange, { kind: "draft" }>, "prNumbers" | "branches" | "viewer">,
  saves?: SavesTo,
): boolean {
  const hasBranches = change.branches !== undefined && change.branches.length > 0;
  const hasNumbers = change.prNumbers !== undefined && change.prNumbers.length > 0;
  if (hasBranches) {
    if (!change.branches!.includes(entry.branch)) return false;
    return !hasNumbers || entry.prNumber === undefined || change.prNumbers!.includes(entry.prNumber);
  }
  if (hasNumbers) {
    if (entry.prNumber !== undefined) return change.prNumbers!.includes(entry.prNumber);
    return change.viewer ? entryMatchesViewer(entry, change.viewer, saves) : false;
  }
  if (change.viewer) return entryMatchesViewer(entry, change.viewer, saves);
  return true;
}

function matchesGoneScope(
  entry: InFlightBranch,
  change: Pick<Extract<InFlightChange, { kind: "gone" }>, "branches" | "viewer">,
  saves?: SavesTo,
): boolean {
  if (change.branches && change.branches.length > 0) return change.branches.includes(entry.branch);
  if (change.viewer) return entryMatchesViewer(entry, change.viewer, saves);
  return true;
}

function matchesGoneGroup(branch: string, prNumber: number | undefined, numbers: ReadonlySet<number>, groupBranches: ReadonlySet<string>): boolean {
  if (prNumber !== undefined && prNumber > 0 && numbers.has(prNumber)) return true;
  return groupBranches.has(branch) && (numbers.size === 0 || prNumber === undefined || prNumber <= 0);
}

function matchesGoneEntry(
  entry: InFlightBranch,
  path: string,
  numbers: ReadonlySet<number>,
  files: ReadonlySet<string>,
  groupBranches: ReadonlySet<string>,
  change: Extract<InFlightChange, { kind: "gone" }>,
  saves?: SavesTo,
): boolean {
  if (!isReview(entry)) return false;
  if (isGroupBranch(entry.branch)) return matchesGoneGroup(entry.branch, entry.prNumber, numbers, groupBranches);
  if (entry.prNumber !== undefined && entry.prNumber > 0) {
    if (numbers.has(entry.prNumber)) return true;
    return numbers.size === 0 && files.has(path) && matchesGoneScope(entry, change, saves);
  }
  return files.has(path) && matchesGoneScope(entry, change, saves);
}

function scopesOverlap(
  a: { prNumbers?: readonly number[]; branches?: readonly string[]; viewer?: string | null },
  b: { prNumbers?: readonly number[]; branches?: readonly string[]; viewer?: string | null },
): boolean {
  if (a.branches?.length && b.branches?.length && !a.branches.some((branch) => b.branches!.includes(branch))) return false;
  if (a.prNumbers?.length && b.prNumbers?.length && !a.prNumbers.some((n) => b.prNumbers!.includes(n))) return false;
  if (a.viewer && b.viewer && !sameLogin(a.viewer, b.viewer)) return false;
  return true;
}

function withPaths(
  response: InFlightResponse,
  paths: InFlightMap,
  groups: Record<string, GroupOverview> | undefined,
  commentPrs: InFlightMap | undefined = response.commentPrs,
): InFlightResponse {
  const hasComments = commentPrs !== undefined && Object.keys(commentPrs).length > 0;
  const base: InFlightResponse = { ...response, paths, ...(groups ? { groups } : {}) };
  if (hasComments) base.commentPrs = commentPrs;
  else delete base.commentPrs;
  return base;
}

function authorNameLookup(response: InFlightResponse): (login: string | null, fallback?: string | null) => string | null {
  let scanned: Map<string, string> | null = null;
  const fromScan = (key: string): string | undefined => {
    if (scanned === null) {
      scanned = new Map<string, string>();
      for (const map of [response.paths, response.commentPrs]) {
        if (!map) continue;
        for (const entries of Object.values(map)) {
          for (const entry of entries) {
            const candidate = entry.authorName?.trim();
            if (entry.authorLogin && candidate && !sameLogin(candidate, entry.authorLogin)) {
              const entryKey = entry.authorLogin.toLowerCase();
              if (!scanned.has(entryKey)) scanned.set(entryKey, candidate);
            }
          }
        }
      }
    }
    return scanned.get(key);
  };
  return (login, fallback) => {
    if (!login) return fallback ?? null;
    const key = login.toLowerCase();
    const fromMap = response.names?.[key]?.trim();
    if (fromMap && !sameLogin(fromMap, login)) return fromMap;
    const local = fallback?.trim();
    if (local && !sameLogin(local, login)) return local;
    return fromScan(key) ?? login;
  };
}

function withoutEntries(paths: InFlightMap, drop: (entry: InFlightBranch, path: string) => boolean): InFlightMap {
  return Object.fromEntries(Object.entries(paths).flatMap(([path, entries]) => {
    const kept = entries.filter((entry) => !drop(entry, path));
    return kept.length > 0 ? [[path, kept] as const] : [];
  }));
}

const ownerOf = (old: InFlightBranch | undefined, viewer: string | null, branch: string): string | null => (old === undefined ? viewer : old.branch === branch ? (old.ownerLogin ?? null) : openedBy(old));

export function applyChange(response: InFlightResponse, change: InFlightChange): InFlightResponse {
  const groups = response.groups ? { ...response.groups } : undefined;
  switch (change.kind) {
    case "grouped": {
      if (!groups) return response;
      const branch = branchOf(change.id);
      const moving = new Set(change.paths);
      for (const [otherBranch, other] of Object.entries(groups)) {
        if (otherBranch === branch) continue;
        const kept = other.paths.filter((path) => !moving.has(path));
        if (kept.length === other.paths.length) continue;
        if (kept.length === 0) delete groups[otherBranch];
        else groups[otherBranch] = { ...other, paths: kept };
      }
      const existing = groups[branch]?.prNumber === change.prNumber ? groups[branch] : undefined;
      const members = [...new Set([...(existing?.paths ?? []), ...change.paths])];
      const name = change.nameFromServer ? change.name : (existing?.name ?? change.name);
      const overview: GroupOverview = { isDraft: true, mergeableState: null, hold: null, holdPaths: [], ...existing, id: change.id, name, prNumber: change.prNumber, prUrl: change.prUrl, paths: members };
      groups[branch] = overview;
      const explicitBranches = change.branches && change.branches.length > 0 ? new Set(change.branches) : null;
      const paths: InFlightMap = { ...response.paths };
      const nameOf = authorNameLookup(response);
      for (const path of change.paths) {
        const prior = paths[path] ?? [];
        const nonGroupReviews = prior.filter((one) => isReview(one) && !isGroupBranch(one.branch));
        const replacing = (one: InFlightBranch): boolean => {
          if (!isReview(one)) return false;
          if (one.branch === branch || isGroupBranch(one.branch)) return true;
          if (explicitBranches) return explicitBranches.has(one.branch);
          if (!change.viewer) return true;
          if (entryMatchesViewer(one, change.viewer, response.saves)) return true;
          return response.saves !== "own" && nonGroupReviews.length === 1 && branchNamespace(one.branch) === SHARED_NAMESPACE;
        };
        const old = prior.find((one) => one.branch === branch) ?? prior.find(replacing);
        const owner = ownerOf(old, change.viewer, branch);
        const authorLogin = old?.authorLogin ?? change.viewer;
        const authorName = nameOf(authorLogin, old?.authorName);
        const entry: InFlightBranch = {
          branch,
          isReviewBranch: true,
          authorLogin,
          ...(change.viewer ? { prAuthorLogin: change.viewer } : {}),
          ...(owner ? { ownerLogin: owner } : {}),
          authorName,
          authorAvatarUrl: old?.authorAvatarUrl ?? null,
          lastCommitAt: change.at,
          activity: "fresh",
          changedStatus: old?.changedStatus ?? "modified",
          ...(old?.docBlobSha ? { docBlobSha: old.docBlobSha } : {}),
          prNumber: change.prNumber,
          prTitle: overview.name,
          prUrl: change.prUrl,
          prIsDraft: overview.isDraft,
        };
        paths[path] = [entry, ...prior.filter((one) => !replacing(one))];
      }
      return withPaths(response, paths, groups);
    }
    case "released": {
      const branch = branchOf(change.id);
      const returned = new Map(change.files.map((file) => [file.path, file]));
      const overview = groups?.[branch];
      if (groups && overview) {
        if (change.ended) delete groups[branch];
        else {
          const remainingPaths = overview.paths.filter((path) => !returned.has(path));
          if (remainingPaths.length === 0 && !change.ending) delete groups[branch];
          else groups[branch] = { ...overview, paths: remainingPaths, ...(change.ending ? { ending: change.ending } : {}) };
        }
      }
      const paths: InFlightMap = {};
      const nameOf = authorNameLookup(response);
      for (const [path, entries] of Object.entries(response.paths)) {
        const inGroup = entries.find((entry) => entry.branch === branch);
        const file = returned.get(path);
        const leaving = inGroup !== undefined && (change.ended || file !== undefined);
        if (!leaving) {
          paths[path] = entries;
          continue;
        }
        const rest = entries.filter((entry) => entry.branch !== branch);
        const { prAuthorLogin: _groupsOpener, ...held } = inGroup ?? ({} as InFlightBranch);
        const own: InFlightBranch[] = file ? [{ ...held, authorName: nameOf(held.authorLogin, held.authorName), branch: file.branch, prNumber: file.prNumber, prUrl: file.prUrl, prIsDraft: file.isDraft }] : [];
        if (own.length + rest.length > 0) paths[path] = [...own, ...rest];
      }
      for (const file of change.files) {
        if (paths[file.path]) continue;
        paths[file.path] = [
          {
            branch: file.branch,
            isReviewBranch: true,
            authorLogin: change.viewer,
            authorName: nameOf(change.viewer),
            authorAvatarUrl: null,
            lastCommitAt: change.at,
            activity: "fresh",
            changedStatus: "modified",
            prNumber: file.prNumber,
            prUrl: file.prUrl,
            prIsDraft: file.isDraft,
          },
        ];
      }
      return withPaths(response, paths, groups);
    }
    case "renamed": {
      const overview = groups?.[branchOf(change.id)];
      if (!groups || !overview) return response;
      groups[branchOf(change.id)] = { ...overview, name: change.name };
      return { ...response, groups };
    }
    case "endingStopped": {
      const branch = branchOf(change.id);
      const overview = groups?.[branch];
      if (!groups || !overview || overview.ending === undefined) return response;
      const { ending: _ending, ...rest } = overview;
      groups[branch] = rest;
      return { ...response, groups };
    }
    case "draft": {
      const branches = new Set(change.groupIds.map(branchOf));
      const files = new Set(change.paths);
      const applyDraft = (map: InFlightMap): InFlightMap =>
        Object.fromEntries(
          Object.entries(map).map(([path, entries]) => [
            path,
            entries.map((entry) =>
              isReview(entry) && (branches.has(entry.branch) || (files.has(path) && !isGroupBranch(entry.branch) && matchesDraftEntry(entry, change, response.saves)))
                ? { ...entry, prIsDraft: change.isDraft }
                : entry,
            ),
          ] as const),
        );
      const paths = applyDraft(response.paths);
      const commentPrs = response.commentPrs ? applyDraft(response.commentPrs) : undefined;
      if (groups) for (const branch of branches) if (groups[branch]) groups[branch] = { ...groups[branch], isDraft: change.isDraft };
      return withPaths(response, paths, groups, commentPrs);
    }
    case "gone": {
      const numbers = new Set(change.prNumbers);
      const files = new Set(change.paths);
      const groupBranches = new Set((change.groupIds ?? []).map(branchOf));
      if (groups) {
        for (const [branch, overview] of Object.entries(groups)) {
          if (matchesGoneGroup(branch, overview.prNumber, numbers, groupBranches)) delete groups[branch];
        }
      }
      const drop = (entry: InFlightBranch, path: string) => matchesGoneEntry(entry, path, numbers, files, groupBranches, change, response.saves);
      return withPaths(
        response,
        withoutEntries(response.paths, drop),
        groups,
        response.commentPrs ? withoutEntries(response.commentPrs, drop) : undefined,
      );
    }
    default: {
      const _exhaustive: never = change;
      return _exhaustive;
    }
  }
}

export function agrees(response: InFlightResponse, change: InFlightChange): boolean {
  const files = response.pathsKnown !== false;
  const hasEntry = (path: string, test: (entry: InFlightBranch) => boolean) => (response.paths[path] ?? []).some(test);
  switch (change.kind) {
    case "grouped": {
      const branch = branchOf(change.id);
      const overview = response.groups?.[branch];
      const members = new Set(overview?.paths);
      return overview !== undefined && overview.prNumber === change.prNumber && change.paths.every((path) => members.has(path) && (!files || hasEntry(path, (entry) => entry.branch === branch)));
    }
    case "released": {
      return releasedSettled(response, change, []);
    }
    case "renamed": {
      const branch = branchOf(change.id);
      const overview = response.groups?.[branch];
      return overview === undefined ? !groupInPaths(response, branch) : overview.name === change.name;
    }
    case "endingStopped": {
      const overview = response.groups?.[branchOf(change.id)];
      return overview === undefined || overview.ending === undefined;
    }
    case "draft": {
      if (change.paths.length > 0 && !files) return false;
      const groupsDone = change.groupIds.every((id) => {
        const overview = response.groups?.[branchOf(id)];
        return overview !== undefined && overview.isDraft === change.isDraft;
      });
      const merged = mergedInFlightMap(response);
      const filesDone = change.paths.every((path) => {
        const matching = (merged[path] ?? []).filter(
          (entry) => isReview(entry) && !isGroupBranch(entry.branch) && matchesDraftEntry(entry, change, response.saves),
        );
        return matching.length > 0 && matching.every((entry) => entry.prIsDraft === change.isDraft);
      });
      return groupsDone && filesDone;
    }
    case "gone": {
      if (!files) {
        if (change.paths.length > 0) return false;
        if (change.prNumbers.length > 0 && (!change.groupIds || change.groupIds.length === 0)) return false;
      }
      const numbers = new Set(change.prNumbers);
      const groupBranches = new Set((change.groupIds ?? []).map(branchOf));
      const stands = Object.entries(response.groups ?? {}).some(([branch, overview]) => matchesGoneGroup(branch, overview.prNumber, numbers, groupBranches));
      const filePaths = new Set(change.paths);
      const merged = mergedInFlightMap(response);
      const listed = Object.entries(merged).some(([path, entries]) =>
        entries.some((entry) => matchesGoneEntry(entry, path, numbers, filePaths, groupBranches, change, response.saves)),
      );
      return !stands && !listed;
    }
    default: {
      const _exhaustive: never = change;
      return _exhaustive;
    }
  }
}

export interface PendingChange {
  change: InFlightChange;
  madeAt: number;
}

export function applyPending(response: InFlightResponse, pending: readonly PendingChange[]): InFlightResponse {
  return pending.reduce((shown, { change }) => applyChange(shown, change), response);
}

const goneMatches = (file: { path: string; prNumber: number }, numbers: ReadonlySet<number>, paths: ReadonlySet<string>): boolean =>
  file.prNumber > 0 && numbers.size > 0 ? numbers.has(file.prNumber) : paths.has(file.path);

function undoes(later: InFlightChange, earlier: InFlightChange): "wholly" | "partly" | null {
  if (earlier.kind === "released") {
    if (later.kind === "grouped") {
      const put = new Set(later.paths);
      const moved = earlier.files.filter((file) => put.has(file.path)).length;
      if (moved > 0) return moved === earlier.files.length ? "wholly" : "partly";
      return earlier.ended && later.id === earlier.id ? (earlier.files.length === 0 ? "wholly" : "partly") : null;
    }
    if (later.kind === "released" && later.id === earlier.id && later.ended && earlier.files.length === 0) return "wholly";
    if (later.kind === "endingStopped" && later.id === earlier.id && earlier.ending !== undefined) return earlier.files.length === 0 ? "wholly" : "partly";
    if (later.kind === "gone") {
      if (earlier.files.length === 0 && later.groupIds?.includes(earlier.id)) return "wholly";
      const numbers = new Set(later.prNumbers);
      const paths = new Set(later.paths);
      const dropped = earlier.files.filter((file) => goneMatches(file, numbers, paths)).length;
      return dropped === 0 ? null : dropped === earlier.files.length ? "wholly" : "partly";
    }
    if (later.kind === "draft") {
      return earlier.files.some((file) => later.paths.includes(file.path) && later.isDraft !== file.isDraft) ? "partly" : null;
    }
    return null;
  }
  if (earlier.kind === "renamed") {
    if (later.kind === "released" && later.id === earlier.id && later.ended) return "wholly";
    if (later.kind === "gone" && later.groupIds?.includes(earlier.id)) return "wholly";
    if (later.kind === "renamed" && later.id === earlier.id && later.name !== earlier.name) return "wholly";
    if (later.kind === "grouped" && later.nameFromServer && later.id === earlier.id && later.name !== earlier.name) return "wholly";
    return null;
  }
  if (earlier.kind === "endingStopped") {
    if (later.kind === "released" && later.id === earlier.id && (later.ended || later.ending !== undefined)) return "wholly";
    if (later.kind === "gone" && later.groupIds?.includes(earlier.id)) return "wholly";
    return null;
  }
  if (earlier.kind === "draft") {
    const named = earlier.paths.length + earlier.groupIds.length;
    if (later.kind === "draft" && later.isDraft !== earlier.isDraft) {
      const paths = new Set(later.paths);
      const groupIds = new Set(later.groupIds);
      const pathMoved = scopesOverlap(earlier, later) ? earlier.paths.filter((path) => paths.has(path)).length : 0;
      const moved = pathMoved + earlier.groupIds.filter((id) => groupIds.has(id)).length;
      return moved === 0 ? null : moved === named ? "wholly" : "partly";
    }
    if (later.kind === "released" && later.ended) {
      const moved = earlier.groupIds.filter((id) => id === later.id).length;
      return moved === 0 ? null : moved === named ? "wholly" : "partly";
    }
    if (later.kind === "gone") {
      const ids = new Set(later.groupIds ?? []);
      const gonePaths = new Set(later.paths);
      const allPrsGone = earlier.prNumbers !== undefined && earlier.prNumbers.length > 0 && earlier.prNumbers.every((n) => later.prNumbers.includes(n));
      const pathMoved = allPrsGone ? earlier.paths.length : scopesOverlap(earlier, later) ? earlier.paths.filter((path) => gonePaths.has(path)).length : 0;
      const moved = earlier.groupIds.filter((id) => ids.has(id)).length + pathMoved;
      return moved === 0 ? null : moved === named ? "wholly" : "partly";
    }
    if (later.kind === "grouped") {
      const put = new Set(later.paths);
      const moved = scopesOverlap(earlier, later) ? earlier.paths.filter((path) => put.has(path)).length : 0;
      return moved === 0 ? null : moved === named ? "wholly" : "partly";
    }
    return null;
  }
  if (earlier.kind !== "grouped") return null;
  if (later.kind === "grouped") {
    if (later.id === earlier.id) return later.prNumber !== earlier.prNumber ? "wholly" : null;
    const moved = new Set(later.paths);
    const inside = earlier.paths.filter((path) => moved.has(path)).length;
    return inside === 0 ? null : inside === earlier.paths.length ? "wholly" : "partly";
  }
  if (later.kind === "renamed") return later.id === earlier.id && later.name !== earlier.name ? "partly" : null;
  if (later.kind === "draft") return later.groupIds.includes(earlier.id) ? "partly" : null;
  if (later.kind === "gone") {
    return later.prNumbers.includes(earlier.prNumber) || (later.prNumbers.length === 0 && Boolean(later.groupIds?.includes(earlier.id))) ? "wholly" : null;
  }
  if (later.kind !== "released" || later.id !== earlier.id) return null;
  if (later.ended) return "wholly";
  const left = new Set(later.files.map((file) => file.path));
  const inside = earlier.paths.filter((path) => left.has(path)).length;
  return inside === 0 ? null : inside === earlier.paths.length ? "wholly" : "partly";
}

function prOfGroupAt(all: readonly PendingChange[], at: number, id: string): number | null {
  const goneBefore = new Set<number>();
  for (let i = at - 1; i >= 0; i--) {
    const change = all[i]!.change;
    if (change.kind === "gone") for (const n of change.prNumbers) goneBefore.add(n);
    else if (change.kind === "grouped" && change.id === id) return goneBefore.has(change.prNumber) ? null : change.prNumber;
    else if (change.kind === "released" && change.id === id && change.ended) return null;
  }
  for (let i = at + 1; i < all.length; i++) {
    const change = all[i]!.change;
    if (change.kind === "grouped" && change.id === id) return change.prNumber;
    if (change.kind === "released" && change.id === id && change.ended) return null;
    if (change.kind === "gone") return null;
  }
  return null;
}

function endedGroups(all: readonly PendingChange[], at: number, ids: readonly string[], later: readonly InFlightChange[]): Set<string> {
  const ended = new Set<string>();
  const goneNumbers = new Set<number>();
  const groupedPrs = new Map<string, Set<number>>();
  for (const one of later) {
    if (one.kind === "released" && one.ended) ended.add(one.id);
    else if (one.kind === "gone") {
      for (const n of one.prNumbers) goneNumbers.add(n);
      if (one.groupIds) for (const id of one.groupIds) ended.add(id);
    } else if (one.kind === "grouped") {
      let prs = groupedPrs.get(one.id);
      if (!prs) groupedPrs.set(one.id, (prs = new Set()));
      prs.add(one.prNumber);
    }
  }
  if (goneNumbers.size > 0 || groupedPrs.size > 0) {
    for (const id of ids) {
      if (ended.has(id)) continue;
      const pr = prOfGroupAt(all, at, id);
      if (pr !== null && (goneNumbers.has(pr) || [...(groupedPrs.get(id) ?? [])].some((next) => next !== pr))) ended.add(id);
    }
  }
  return ended;
}

function draftOutcome(
  response: InFlightResponse,
  change: Extract<InFlightChange, { kind: "draft" }>,
  laterSettled: readonly InFlightChange[],
  endedGroupIds: ReadonlySet<string>,
): { settled: boolean; groupIds: readonly string[]; paths: readonly string[] } {
  const undoneGroups = new Set<string>(endedGroupIds);
  const droppedPaths = new Set<string>();
  const undonePaths = new Set<string>();
  for (const later of laterSettled) {
    if (later.kind === "draft" && later.isDraft !== change.isDraft) {
      for (const id of later.groupIds) undoneGroups.add(id);
      if (scopesOverlap(change, later)) for (const path of later.paths) undonePaths.add(path);
    } else if (later.kind === "grouped") {
      if (scopesOverlap(change, later)) {
        for (const path of later.paths) {
          droppedPaths.add(path);
          undonePaths.add(path);
        }
      }
    } else if (later.kind === "gone") {
      const allPrsGone = change.prNumbers !== undefined && change.prNumbers.length > 0 && change.prNumbers.every((n) => later.prNumbers.includes(n));
      if (allPrsGone) {
        for (const path of change.paths) {
          droppedPaths.add(path);
          undonePaths.add(path);
        }
      } else if (scopesOverlap(change, later)) {
        for (const path of later.paths) {
          droppedPaths.add(path);
          undonePaths.add(path);
        }
      }
    }
  }
  const filesKnown = response.pathsKnown !== false;
  const groupsDone = change.groupIds.every((id) => {
    if (undoneGroups.has(id)) return true;
    const overview = response.groups?.[branchOf(id)];
    return overview !== undefined && overview.isDraft === change.isDraft;
  });
  const merged = mergedInFlightMap(response);
  const filesDone = change.paths.every((path) => {
    if (undonePaths.has(path)) return true;
    if (!filesKnown) return false;
    const matching = (merged[path] ?? []).filter(
      (entry) => isReview(entry) && !isGroupBranch(entry.branch) && matchesDraftEntry(entry, change, response.saves),
    );
    return matching.length > 0 && matching.every((entry) => entry.prIsDraft === change.isDraft);
  });
  return {
    settled: groupsDone && filesDone,
    groupIds: change.groupIds.filter((id) => !endedGroupIds.has(id)),
    paths: change.paths.filter((path) => !droppedPaths.has(path)),
  };
}

function releasedSettled(response: InFlightResponse, change: Extract<InFlightChange, { kind: "released" }>, laterSettled: readonly InFlightChange[]): boolean {
  const files = response.pathsKnown !== false;
  const branch = branchOf(change.id);
  const overview = response.groups?.[branch];
  const members = new Set(overview?.paths);
  const hasEntry = (path: string, test: (entry: InFlightBranch) => boolean) => (response.paths[path] ?? []).some(test);
  const regroupedHere = new Set<string>();
  const regroupedElsewhere = new Set<string>();
  const goneNumbers = new Set<number>();
  const gonePaths = new Set<string>();
  let groupedSame = false;
  let endedLater = false;
  let endingStoppedLater = false;
  for (const later of laterSettled) {
    if (later.kind === "grouped") {
      if (later.id === change.id) groupedSame = true;
      const target = later.id === change.id ? regroupedHere : regroupedElsewhere;
      for (const path of later.paths) target.add(path);
    } else if (later.kind === "released") {
      if (later.id === change.id && later.ended) endedLater = true;
    } else if (later.kind === "endingStopped") {
      if (later.id === change.id) endingStoppedLater = true;
    } else if (later.kind === "gone") {
      for (const n of later.prNumbers) goneNumbers.add(n);
      for (const path of later.paths) gonePaths.add(path);
      if (later.groupIds?.includes(change.id) || (overview !== undefined && overview.prNumber > 0 && later.prNumbers.includes(overview.prNumber))) endedLater = true;
    }
  }
  if (change.ended && overview !== undefined && !groupedSame && !endedLater) return false;
  if (!change.ended && change.ending !== undefined && overview !== undefined && overview.ending === undefined && !groupedSame && !endedLater && !endingStoppedLater) return false;
  return change.files.every((file) => {
    if (regroupedHere.has(file.path)) return true;
    const left = !members.has(file.path) && (!files || !hasEntry(file.path, (entry) => entry.branch === branch));
    if (!left) return false;
    if (regroupedElsewhere.has(file.path)) return true;
    if (!files || hasEntry(file.path, (entry) => entry.branch === file.branch)) return true;
    return goneMatches(file, goneNumbers, gonePaths);
  });
}

export function stillPending(response: InFlightResponse, pending: readonly PendingChange[], now: number): PendingChange[] {
  const youngEntries = pending.flatMap((one, index) => (now - one.madeAt < CHANGE_GRACE_MS ? [{ one, index }] : []));
  const young = youngEntries.map((entry) => entry.one);
  const confirmed = new Set(young.filter((one) => agrees(response, one.change)));
  const settled = new Set<PendingChange>();
  const trimmedDrafts = new Map<PendingChange, PendingChange>();
  for (let at = youngEntries.length - 1; at >= 0; at--) {
    const { one, index } = youngEntries[at]!;
    if (confirmed.has(one) && (one.change.kind !== "renamed" || response.groups?.[branchOf(one.change.id)] !== undefined)) {
      settled.add(one);
      continue;
    }
    const laterSettled = young.slice(at + 1).filter((later) => settled.has(later)).map((later) => later.change);
    if (one.change.kind === "released") {
      if (releasedSettled(response, one.change, laterSettled)) settled.add(one);
    } else if (one.change.kind === "draft") {
      const ended = endedGroups(pending, index, one.change.groupIds, laterSettled);
      const outcome = draftOutcome(response, one.change, laterSettled, ended);
      if (outcome.settled) settled.add(one);
      else if (outcome.groupIds.length < one.change.groupIds.length || outcome.paths.length < one.change.paths.length) {
        trimmedDrafts.set(one, { ...one, change: { ...one.change, groupIds: outcome.groupIds, paths: outcome.paths } });
      }
    } else if (one.change.kind === "renamed") {
      if (endedGroups(pending, index, [one.change.id], laterSettled).has(one.change.id) || laterSettled.some((later) => undoes(later, one.change) === "wholly")) settled.add(one);
    } else if (laterSettled.some((later) => undoes(later, one.change) === "wholly")) {
      settled.add(one);
    }
  }
  for (let at = young.length - 1; at >= 0; at--) {
    const one = young[at]!;
    if (one.change.kind !== "renamed" || settled.has(one) || !confirmed.has(one)) continue;
    const id = one.change.id;
    if (!young.some((earlier, i) => i < at && !settled.has(earlier) && earlier.change.kind === "grouped" && earlier.change.id === id)) settled.add(one);
  }
  const kept = new Set<PendingChange>();
  const effective = (one: PendingChange): PendingChange => trimmedDrafts.get(one) ?? one;
  for (let at = 0; at < young.length; at++) {
    const one = young[at]!;
    if (!settled.has(one) || young.some((earlier, i) => i < at && kept.has(earlier) && undoes(one.change, effective(earlier).change) !== null)) kept.add(one);
  }
  return young.filter((one) => kept.has(one)).map(effective);
}

export function draftFlagsPending(shown: InFlightResponse, pending: readonly PendingChange[]): Map<number, boolean> {
  const moved = new Map<number, boolean>();
  for (let at = 0; at < pending.length; at++) {
    const { change } = pending[at]!;
    if (change.kind !== "draft") continue;
    const ended = endedGroups(pending, at, change.groupIds, pending.slice(at + 1).map((one) => one.change));
    for (const id of change.groupIds) {
      if (ended.has(id)) continue;
      const branch = branchOf(id);
      const overview = shown.groups?.[branch];
      if (overview && overview.prNumber > 0) moved.set(overview.prNumber, change.isDraft);
      for (const entries of Object.values(shown.paths)) {
        for (const entry of entries) if (entry.branch === branch && isReview(entry) && entry.prNumber && entry.prNumber > 0) moved.set(entry.prNumber, change.isDraft);
      }
    }
    const merged = mergedInFlightMap(shown);
    for (const path of change.paths) {
      for (const entry of merged[path] ?? []) {
        if (isReview(entry) && !isGroupBranch(entry.branch) && matchesDraftEntry(entry, change, shown.saves) && entry.prNumber && entry.prNumber > 0) {
          moved.set(entry.prNumber, change.isDraft);
        }
      }
    }
  }
  return moved;
}
