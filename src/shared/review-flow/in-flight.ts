import type { PublishQuota } from "./lifecycle-copy";
import { type GroupOverview, isGroupBranch } from "./groups";
import { sameLogin } from "./people";
import type { InFlightMergeableState } from "./pr-info";
import { branchNamespace, isSaveBranchFor, SHARED_NAMESPACE, type SavesTo, userNamespace } from "./review-branch-names";

export const IN_FLIGHT_ANSWER_SHAPE = 5;

export type InFlightActivity = "fresh" | "idle" | "stale";

export interface InFlightBranch {
  branch: string;
  isReviewBranch: boolean;
  authorLogin: string | null;
  authorName: string | null;
  authorAvatarUrl: string | null;
  lastCommitAt: string;
  activity: InFlightActivity;
  changedStatus: string;
  renamedFrom?: string;
  docBlobSha?: string;
  prNumber?: number;
  prTitle?: string;
  prUrl?: string;
  prIsDraft?: boolean;
  prAuthorLogin?: string | null;
  prMergeableState?: InFlightMergeableState | null;
  prHeadSha?: string | null;
  prMergeableHeadSha?: string | null;
  ownerLogin?: string;
  writers?: string[];
  boardNotes?: string[];
  namedForPath?: boolean;
  openThreads?: number;
}

export type InFlightMap = Record<string, InFlightBranch[]>;

export interface InFlightResponse {
  base: string;
  paths: InFlightMap;
  commentPrs?: InFlightMap;
  names?: Readonly<Record<string, string>>;
  pathsKnown?: false;
  groups?: Record<string, GroupOverview>;
  groupsLocked?: true;
  saves?: SavesTo;
  canPush?: boolean;
  publishQuota?: PublishQuota;
  unscanned?: number;
  stale?: boolean;
}

export const openedBy = (entry: Pick<InFlightBranch, "prAuthorLogin" | "prNumber" | "authorLogin" | "ownerLogin">): string | null => {
  if (entry.ownerLogin != null && entry.ownerLogin !== "") return entry.ownerLogin;
  if (entry.prAuthorLogin != null && entry.prAuthorLogin !== "") return entry.prAuthorLogin;
  return entry.prNumber === undefined && entry.authorLogin != null && entry.authorLogin !== "" ? entry.authorLogin : null;
};

export const isViewersBranch = (entry: Pick<InFlightBranch, "prAuthorLogin" | "prNumber" | "authorLogin" | "ownerLogin">, viewerLogin: string | null): boolean => {
  const by = openedBy(entry);
  return sameLogin(by, viewerLogin);
};

export function withViewerSaveEntries(
  entries: readonly InFlightBranch[] | undefined,
  viewerLogin: string | null,
): readonly InFlightBranch[] | undefined {
  if (!entries || entries.length === 0 || !viewerLogin) return entries;
  const own = userNamespace(viewerLogin);
  if (own === "" || own === SHARED_NAMESPACE) return entries;
  let changed = false;
  const mapped = entries.map((entry) => {
    if (
      openedBy(entry) === null &&
      branchNamespace(entry.branch) === own &&
      (entry.authorLogin == null || entry.authorLogin === "" || sameLogin(entry.authorLogin, viewerLogin)) &&
      !(entry.writers && entry.writers.length > 0 && !entry.writers.some((w) => sameLogin(w, viewerLogin)))
    ) {
      changed = true;
      return { ...entry, prAuthorLogin: viewerLogin };
    }
    return entry;
  });
  return changed ? mapped : entries;
}

export function withViewerSaveAttribution(
  paths: Readonly<Record<string, readonly InFlightBranch[]>>,
  viewerLogin: string | null,
  _saves?: SavesTo,
): InFlightMap {
  if (!viewerLogin) return paths as InFlightMap;
  const own = userNamespace(viewerLogin);
  if (own === "" || own === SHARED_NAMESPACE) return paths as InFlightMap;
  let changed = false;
  const next: InFlightMap = {};
  for (const [path, entries] of Object.entries(paths)) {
    const mapped = withViewerSaveEntries(entries, viewerLogin);
    if (mapped !== entries) changed = true;
    next[path] = (mapped ?? entries) as InFlightBranch[];
  }
  return changed ? next : (paths as InFlightMap);
}

export interface FileReviewPick {
  group: { entry: InFlightBranch; overview: GroupOverview } | null;
  own: InFlightBranch | null;
  branch: string | null;
}

export function liveInFlightEntries<T extends { changedStatus?: string }>(
  entries: readonly T[] | null | undefined,
): T[] {
  return (entries ?? []).filter((entry) => entry.changedStatus !== "removed");
}

export function hasLiveInFlight(
  entries: readonly { changedStatus?: string }[] | null | undefined,
): boolean {
  return liveInFlightEntries(entries).length > 0;
}

export function pickFileReview(entries: readonly InFlightBranch[] | undefined, viewerLogin: string | null, groups: ReadonlyMap<string, GroupOverview>, saves?: SavesTo): FileReviewPick {
  let group: FileReviewPick["group"] = null;
  let own: InFlightBranch | null = null;
  let holder: InFlightBranch | null = null;
  for (const entry of entries ?? []) {
    if (entry.changedStatus === "removed") continue;
    if (isGroupBranch(entry.branch)) {
      const overview = groups.get(entry.branch);
      if (overview && group === null) group = { entry, overview };
      continue;
    }
    if (!entry.isReviewBranch) continue;
    if (own === null && isViewersBranch(entry, viewerLogin)) own = entry;
    if (isSaveBranchFor(entry.branch, viewerLogin, saves) && (holder === null || entry.lastCommitAt > holder.lastCommitAt)) holder = entry;
  }
  return { group, own, branch: group ? (holder?.branch ?? group.entry.branch) : (own?.branch ?? null) };
}

export function ownReviewOf(entries: readonly InFlightBranch[] | undefined, path: string, login: string, saves?: SavesTo): InFlightBranch | null {
  let holder: InFlightBranch | null = null;
  let written: InFlightBranch | null = null;
  for (const entry of entries ?? []) {
    if (!entry.isReviewBranch || isGroupBranch(entry.branch) || entry.namedForPath === false) continue;
    if (isSaveBranchFor(entry.branch, login, saves)) {
      if (holder === null || entry.lastCommitAt > holder.lastCommitAt) holder = entry;
    } else if (written === null && isViewersBranch(entry, login)) written = entry;
  }
  return holder ?? written;
}

export interface DraftWorkItem {
  path: string;
  entry: InFlightBranch;
  isViewer: boolean;
}

export function compareDraftWorkItems(a: DraftWorkItem, b: DraftWorkItem): number {
  if (a.isViewer !== b.isViewer) return a.isViewer ? -1 : 1;
  return b.entry.lastCommitAt.localeCompare(a.entry.lastCommitAt);
}

export function mergedInFlightMap(inFlight: Pick<InFlightResponse, "paths" | "commentPrs"> | null | undefined): InFlightMap {
  if (!inFlight) return {};
  const comments = inFlight.commentPrs;
  if (!comments || Object.keys(comments).length === 0) return inFlight.paths;
  const merged: InFlightMap = { ...inFlight.paths };
  for (const [path, entries] of Object.entries(comments)) {
    const existing = merged[path];
    if (!existing || existing.length === 0) {
      merged[path] = entries;
      continue;
    }
    const seen = new Set(existing.map((entry) => entry.branch));
    const extra = entries.filter((entry) => !seen.has(entry.branch));
    if (extra.length > 0) merged[path] = [...existing, ...extra];
  }
  return merged;
}

export function scopeInFlightResponse(inFlight: InFlightResponse, scope: ReadonlySet<string>): InFlightResponse {
  const groups = Object.fromEntries(
    Object.entries(inFlight.groups ?? {}).filter(([, overview]) => overview.paths.some((path) => scope.has(path))),
  );
  const kept = new Set(scope);
  for (const overview of Object.values(groups)) {
    for (const path of overview.paths) kept.add(path);
  }
  const commentPrs = inFlight.commentPrs
    ? Object.fromEntries(Object.entries(inFlight.commentPrs).filter(([path]) => kept.has(path)))
    : undefined;
  const { commentPrs: _dropped, ...rest } = inFlight;
  return {
    ...rest,
    paths: Object.fromEntries(Object.entries(inFlight.paths).filter(([path]) => kept.has(path))),
    ...(commentPrs && Object.keys(commentPrs).length > 0 ? { commentPrs } : {}),
    ...(inFlight.groups ? { groups } : {}),
  };
}

export function draftWorkItems(map: InFlightMap, viewerLogin: string | null, browsedBranch: string): DraftWorkItem[] {
  const out: DraftWorkItem[] = [];
  for (const [path, entries] of Object.entries(map)) {
    for (const entry of entries) {
      if (!entry.isReviewBranch) continue;
      if (entry.branch === browsedBranch) continue;
      if (entry.changedStatus === "removed") continue;
      out.push({
        path,
        entry,
        isViewer: isViewersBranch(entry, viewerLogin),
      });
    }
  }
  return out.sort(compareDraftWorkItems);
}
