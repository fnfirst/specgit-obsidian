import { draftWorkItems, inFlightEntries, isGroupBranch, isSomeoneElses, mergedInFlightMap, sameLogin, STATUS_PINNED, type ChangeSetEntry, type InFlightBranch, type InFlightResponse, type PrInfo } from "../shared/review-flow";
import { cameFrom, type DocExtra, type ReviewFacts, type StatusFold, type StatusPerson, type StatusPinned } from "../shared/status-panel";
import { writersOf } from "../changes/aware";
import { withViewerSavePaths } from "../changes/batch-reviews";
import { draftEntry, type ChangeRow, type ChangesState } from "../changes/model";
import { noteName, pathKind, type DocumentRef } from "../mapping";
import { shownIn } from "../presence";
import { type NoteStatus, shownPhaseOf } from "../status";
import { isOfflineHold, offlineRenamedFromOf } from "./held-rows";
import type { PanelInput } from "./panel-model";

export interface Drawn {
  entry: ChangeSetEntry;
  facts: ReviewFacts | null;
  acts: ChangeRow;
  url: string | null;
  extra?: DocExtra;
}

export const peopleOf = (entries: readonly (string | StatusPerson)[] | undefined): StatusPerson[] =>
  (entries ?? []).map((entry) => (typeof entry === "string" ? { login: entry } : entry));

export function vaultFactsMap(
  facts: ReadonlyMap<number, ReviewFacts>,
  vaultPathOf?: (repoPath: string) => string,
  linked = "",
): ReadonlyMap<number, ReviewFacts> {
  const prefix = linked.replace(/^\/+|\/+$/g, "");
  const toVault =
    vaultPathOf ??
    (prefix !== ""
      ? (repoPath: string) => (repoPath === prefix || repoPath.startsWith(`${prefix}/`) ? repoPath : `${prefix}/${repoPath}`)
      : undefined);
  if (!toVault) return facts;
  let mapped: Map<number, ReviewFacts> | null = null;
  for (const [number, one] of facts) {
    if (!one.behindFiles || one.behindFiles.length === 0) continue;
    const next = one.behindFiles.map((path) => toVault(path));
    if (next.every((path, at) => path === one.behindFiles![at])) continue;
    if (mapped === null) mapped = new Map(facts);
    mapped.set(number, { ...one, behindFiles: next });
  }
  return mapped ?? facts;
}

export function hereOf(status: NoteStatus | null): StatusPerson[] {
  return (status?.here ?? []).flatMap((one) =>
    (one.login ?? one.name) === ""
      ? []
      : [
          {
            login: one.login ?? one.name,
            name: shownIn(one),
            ...(one.picture ? { avatarUrl: one.picture } : {}),
            ...(one.agent ? { agent: true } : {}),
            ...(one.onBehalfOfAvatar ? { onBehalfOfAvatar: one.onBehalfOfAvatar } : {}),
          },
        ],
  );
}

export function reviewRowOf(entry: ChangeSetEntry, branch: InFlightBranch | null, doc: DocumentRef | null): ChangeRow | null {
  if (!doc) return null;
  const change = { kind: "edited" as const, path: entry.path, sha: "", repoSha: null, mainMoved: false, baseUnknown: true, base: null };
  if (entry.prNumber <= 0) return branch ? { change, doc, review: { reviewBranch: branch.branch, pr: null }, entry: null, unit: entry, unchanged: true } : null;
  const pr: PrInfo = { number: entry.prNumber, url: entry.prUrl, state: entry.isDraft ? "draft" : "open", isDraft: entry.isDraft, authorLogin: entry.authorLogin, requestedReviewers: entry.requestedReviewers };
  return { change, doc, review: { reviewBranch: branch?.branch ?? null, pr }, entry, unit: entry, unchanged: true };
}

interface FromChangeContext {
  state: ChangesState;
  viewer: string;
  ownListed: ReadonlyMap<string, ChangeSetEntry>;
  movedAhead: ReadonlyMap<string, ChangeSetEntry>;
  firstListed: ReadonlyMap<string, ChangeSetEntry>;
  branches: ReadonlyMap<string, InFlightBranch>;
  factsMap: ReadonlyMap<number, ReviewFacts>;
  factsOf: (number: number, pr?: PrInfo | null, path?: string, learnedPr?: PrInfo | null) => ReviewFacts | null;
  factsFromPr: (pr: PrInfo | null | undefined) => ReviewFacts | null;
  docFor: (path: string) => DocumentRef | null;
  both: ReadonlySet<string>;
  told: (path: string) => string | null;
  mtimeOf?: (path: string) => number | undefined;
}

export function fromChangeOf(ctx: FromChangeContext, row: ChangeRow, fileBehind?: boolean): Drawn {
  const { state, viewer, ownListed, movedAhead, firstListed, branches, factsMap, factsOf, factsFromPr, docFor, both, told: readTold, mtimeOf } = ctx;
  const path = row.change.path;
  const listedOwn = row.entry === null ? (ownListed.get(path) ?? movedAhead.get(path) ?? null) : null;
  const settled = state.aware?.settled.has(path) === true;
  const localViewerEdit = row.hasLocalViewerEdit !== false;
  const branch = branches.get(path) ?? null;
  const wroteIn = state.aware?.own.has(path) === true || (branch !== null && writersOf(branch).some((login) => sameLogin(login, viewer)));
  const rawCandidate =
    listedOwn === null && (settled || !localViewerEdit) && (row.entry === null || isSomeoneElses(row.entry, viewer))
      ? (firstListed.get(path) ?? null)
      : null;
  const candidate =
    rawCandidate && isSomeoneElses(rawCandidate, viewer) && (branch === null || !isGroupBranch(branch.branch))
      ? rawCandidate
      : null;
  const candidateFacts =
    candidate && candidate.prNumber > 0
      ? (factsMap.get(candidate.prNumber) ??
        (row.entry?.prNumber === candidate.prNumber && !(row.light && !row.entry.isDraft) ? factsFromPr(row.review?.pr) : null))
      : null;
  const theirs = candidate && (!wroteIn || !(candidateFacts?.isDraft ?? candidate.isDraft)) ? candidate : null;
  if (theirs) {
    const reviewRow = theirs.prNumber > 0 ? reviewRowOf(theirs, branch, docFor(path)) : null;
    return { entry: theirs, facts: candidateFacts, acts: reviewRow ?? row, url: theirs.prUrl || null };
  }
  const reviewed = row.entry ?? listedOwn ?? row.unit;
  const facts = row.entry ? factsOf(row.entry.prNumber, row.light && !row.entry.isDraft ? null : row.review?.pr, path, row.review?.pr) : listedOwn ? factsOf(listedOwn.prNumber, null, path) : null;
  const yours = localViewerEdit && listedOwn === null && isSomeoneElses(reviewed, viewer) && (!settled || (facts?.isDraft ?? reviewed.isDraft));
  const unsent = listedOwn === null && !settled && (row.entry === null || yours);
  const deleted = row.change.kind === "deleted";
  const { from } = row.change;
  const told = readTold(path);
  const mtime = mtimeOf?.(path);
  return {
    entry: yours ? draftEntry(row.change) : reviewed,
    facts: yours ? null : facts,
    acts: row,
    url: row.entry ? row.entry.prUrl : listedOwn?.prUrl || null,
    extra: {
      deleted,
      edited: unsent && !deleted,
      changedInBoth: state.choices.has(path) || both.has(path) || (unsent && row.change.mainMoved),
      ...(told === null ? {} : { reason: told }),
      ...(fileBehind === undefined ? {} : { fileBehind }),
      ...(row.change.kind === "renamed" && from ? cameFrom(from, path) : {}),
      ...(row.unchanged ? {} : { hasChanges: true }),
      ...(mtime !== undefined && mtime > 0 ? { changed: mtime } : {}),
    },
  };
}

export function withViewerSaveFlight(flight: InFlightResponse | null, viewer: string): InFlightResponse | null {
  if (!flight) return null;
  const paths = withViewerSavePaths(flight.paths, viewer);
  const commentPrs = flight.commentPrs ? withViewerSavePaths(flight.commentPrs, viewer) : undefined;
  if (paths === flight.paths && commentPrs === flight.commentPrs) return flight;
  return { ...flight, paths, ...(commentPrs ? { commentPrs } : {}) };
}

export function branchesOf(flight: InFlightResponse | null, viewer: string): Map<string, InFlightBranch> {
  const branches = new Map<string, InFlightBranch>();
  if (!flight) return branches;
  for (const { path, entry } of draftWorkItems(mergedInFlightMap(flight), viewer, flight.base)) if (!branches.has(path)) branches.set(path, entry);
  return branches;
}

export function ownListedOf(flight: InFlightResponse | null, viewer: string): Map<string, ChangeSetEntry> {
  const own = new Map<string, ChangeSetEntry>();
  if (!flight) return own;
  const mine = new Set<string>();
  const seen = new Set<string>();
  for (const { path, entry, isViewer } of draftWorkItems(mergedInFlightMap(flight), viewer, flight.base)) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (isViewer && !isGroupBranch(entry.branch)) mine.add(path);
  }
  for (const entry of inFlightEntries(flight, viewer, flight.base)) if (mine.has(entry.path)) own.set(entry.path, entry);
  return own;
}

export function behindPinned(pinned: StatusPinned, folds: readonly StatusFold[], input: Pick<PanelInput, "state" | "active" | "holdFallbackPill">): StatusPinned {
  const newer = folds.some((fold) => fold.id === "newer" && fold.items?.some((item) => item.id === pinned.id));
  const joined = pinned.plugin?.joining === true || (input.active?.liveCapable !== false && shownPhaseOf(input.active?.status) !== "local");
  if (!newer || input.active?.bringsIn !== true || joined || pinned.state !== "published" || input.state.phase === "offline" || input.holdFallbackPill === true) return pinned;
  return { ...pinned, state: "out-of-date", reason: STATUS_PINNED.newerText, step: "bring-in", lane: "none", hideChanges: true };
}

export function cardNameOf(path: string, own: { name: string } | undefined): { name: string; noun?: "Base" | "board" } {
  const kind = pathKind(path);
  const name = (own && own.name.includes(".") ? own.name : noteName(path)).replace(/\.(base|canvas)$/i, "");
  return kind === "base" ? { name, noun: "Base" } : kind === "board" ? { name, noun: "board" } : { name };
}

export function resolvePausedRenameSource(
  input: Pick<PanelInput, "linked" | "vaultHas" | "isPaused" | "holdOf">,
  targetPath: string,
  renamedFrom: string | undefined,
  listedHold: string | null,
): string | null {
  const candidates: string[] = [];
  const linked = input.linked.replace(/^\/+|\/+$/g, "");
  if (renamedFrom) {
    candidates.push(renamedFrom);
    if (linked) {
      if (renamedFrom.startsWith(`${linked}/`)) candidates.push(renamedFrom.slice(linked.length + 1));
      else candidates.push(`${linked}/${renamedFrom}`);
    }
  }
  const oldName = offlineRenamedFromOf(listedHold);
  if (oldName) {
    const slash = targetPath.lastIndexOf("/");
    const dir = slash >= 0 ? targetPath.slice(0, slash + 1) : "";
    const base = slash >= 0 ? targetPath.slice(slash + 1) : targetPath;
    const dot = base.lastIndexOf(".");
    const ext = dot > 0 ? base.slice(dot) : "";
    if (ext && !oldName.endsWith(ext)) candidates.push(`${dir}${oldName}${ext}`);
    candidates.push(`${dir}${oldName}`);
  }
  for (const candidate of candidates) {
    if (input.vaultHas(candidate) && (input.isPaused?.(candidate) === true || isOfflineHold(input.holdOf(candidate)))) {
      return candidate;
    }
  }
  return null;
}
