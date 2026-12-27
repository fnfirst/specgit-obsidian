import {
  COMMENT_ONLY_DETAIL,
  EMPTY_DRAFT_DETAIL,
  EMPTY_REVIEW_DETAIL,
  canOverrideChangesRequested,
  canTakeBack,
  draftWorkItems,
  groupEntry,
  groupHeld,
  groupFix,
  groupWriters,
  heldKind,
  heldWords,
  inFlightEntries,
  isAnonymousLogin,
  isSomeoneElses,
  mergedInFlightMap,
  openedBy,
  renameLinks,
  reviewStage,
  sameLogin,
  timeAgo,
  unitKey,
  viewerAnswered,
  askAgainOf,
  waitsOnViewer,
  withReviewFacts,
  type ChangeSetEntry,
  type GroupOverview,
  type InFlightBranch,
  type InFlightMap,
  type InFlightResponse,
  type PrChecks,
  type PrInfo,
  type PrMergeableState,
  type PrReviewDecision,
} from "../review-flow";
import type { CheckKind, Lane, StatusDoc, StatusGroup, StatusItem, StatusPerson, StatusPillState, StatusReviewer, StatusReviewNote } from "./types";

export interface ReviewFacts {
  isDraft: boolean;
  state: "open" | "closed" | "merged";
  mergeable?: boolean | null;
  mergeableState: PrMergeableState | null;
  headSha?: string | null;
  behind?: boolean;
  behindFiles?: readonly string[];
  emptyDiff?: boolean;
  openThreads?: number;
  reviewDecision: PrReviewDecision | null;
  requestedReviewers: readonly string[];
  authorLogin: string | null;
  autoMergeEnabled?: boolean;
  checks?: PrChecks;
  optionalFailed?: readonly string[];
  reviewers: readonly { login: string; avatarUrl?: string; state: "requested" | "approved" | "changes_requested"; body?: string }[];
}

export interface ReviewDetail {
  isDraft?: boolean;
  state?: string;
  merged?: boolean;
  mergeable?: boolean | null;
  mergeableState?: PrMergeableState | null;
  headSha?: string | null;
  behind?: boolean;
  behindFiles?: readonly string[] | null;
  emptyDiff?: boolean;
  openThreads?: number;
  reviewPolicy?: { reviewDecision?: PrReviewDecision | null; checks?: PrChecks; optionalFailed?: readonly string[] } | null;
  requestedReviewers?: readonly string[] | null;
  authorLogin?: string | null;
  autoMergeEnabled?: boolean;
  reviewers?: readonly { login: string; avatarUrl?: string | null; state: "requested" | "approved" | "changes_requested"; body?: string | null }[] | null;
}

export function factsFromDetail(detail: ReviewDetail): ReviewFacts {
  const reviewers = detail.reviewers ?? [];
  return {
    isDraft: detail.isDraft === true || detail.state === "draft",
    state: detail.merged || detail.state === "merged" ? "merged" : detail.state === "closed" ? "closed" : "open",
    ...(detail.mergeable === undefined ? {} : { mergeable: detail.mergeable }),
    mergeableState: detail.mergeable === false ? "dirty" : (detail.mergeableState ?? null),
    ...(detail.headSha === undefined ? {} : { headSha: detail.headSha }),
    behind: detail.behind === true,
    ...(detail.behindFiles ? { behindFiles: [...detail.behindFiles] } : {}),
    ...(detail.emptyDiff === true ? { emptyDiff: true } : {}),
    ...(detail.openThreads === undefined ? {} : { openThreads: detail.openThreads }),
    reviewDecision: detail.reviewPolicy?.reviewDecision ?? null,
    requestedReviewers: [...(detail.requestedReviewers ?? reviewers.filter((one) => one.state === "requested").map((one) => one.login))],
    authorLogin: detail.authorLogin ?? null,
    ...(detail.autoMergeEnabled === undefined ? {} : { autoMergeEnabled: detail.autoMergeEnabled }),
    ...(detail.reviewPolicy?.checks ? { checks: detail.reviewPolicy.checks } : {}),
    ...(detail.reviewPolicy?.optionalFailed?.length ? { optionalFailed: [...detail.reviewPolicy.optionalFailed] } : {}),
    reviewers: reviewers.map((one) => {
      const body = typeof one.body === "string" ? one.body.trim() : "";
      return {
        login: one.login,
        ...(one.avatarUrl ? { avatarUrl: one.avatarUrl } : {}),
        state: one.state,
        ...(body ? { body } : {}),
      };
    }),
  };
}

export function factsFromPr(pr: PrInfo | null | undefined): ReviewFacts | null {
  if (!pr) return null;
  const existing = pr.reviewers ?? pr.reviewPolicy?.reviewers ?? [];
  const seen = new Set(existing.map((one) => one.login.toLowerCase()));
  const extra = (pr.requestedReviewers ?? [])
    .filter((login) => !seen.has(login.toLowerCase()))
    .map((login) => ({ login, state: "requested" as const }));
  return factsFromDetail({ ...pr, reviewers: [...existing, ...extra] });
}

export const hasChangesRequestedFacts = (
  facts: Pick<ReviewFacts, "reviewDecision" | "reviewers"> | null | undefined,
): boolean =>
  Boolean(
    facts &&
      (facts.reviewDecision === "changes_requested" ||
        facts.reviewers.some((one) => one.state === "changes_requested")),
  );

export const isApprovedFacts = (facts: Pick<ReviewFacts, "reviewDecision" | "reviewers"> | null | undefined): boolean =>
  Boolean(
    facts &&
      (facts.reviewDecision === "approved" ||
        (!hasChangesRequestedFacts(facts) && facts.reviewers.some((one) => one.state === "approved"))),
  );

export function changesRequestedNotesOf(
  facts: Pick<ReviewFacts, "reviewers"> | null | undefined,
  viewer: string,
  names?: ReadonlyMap<string, string>,
): StatusReviewNote[] {
  if (!facts) return [];
  const notes: StatusReviewNote[] = [];
  for (const one of facts.reviewers) {
    if (one.state !== "changes_requested") continue;
    const body = one.body?.trim();
    if (!body) continue;
    notes.push({ login: tipName(one.login, viewer, names), body });
  }
  return notes;
}

export interface PillInput {
  deleted?: boolean;
  offline?: boolean;
  edited?: boolean;
  changedInBoth?: boolean;
  held?: string | null;
  behind?: boolean;
  fileBehind?: boolean;
  facts?: ReviewFacts | null;
  without?: "draft" | "in-review" | "published";
  policyLoading?: boolean;
}

function isCommentOnlyFacts(facts: ReviewFacts | null): boolean {
  return Boolean(facts && facts.emptyDiff === true && facts.state === "open" && (facts.openThreads ?? 0) > 0);
}

function isEmptyDraftFacts(facts: ReviewFacts | null): boolean {
  return Boolean(
    facts &&
      facts.emptyDiff === true &&
      facts.state === "open" &&
      facts.isDraft &&
      !(facts.openThreads !== undefined && facts.openThreads > 0),
  );
}

export function pillOf(input: PillInput): StatusPillState {
  const facts = input.facts ?? null;
  if (input.deleted) return "deleted";
  if (input.offline) return "offline";
  if (input.changedInBoth || facts?.mergeableState === "dirty") return "changed-in-both";
  if (input.held != null) return "held";
  if (input.edited) return "edited";
  if (input.fileBehind === undefined ? facts?.behind || input.behind : input.behind || input.fileBehind) return "out-of-date";
  if (!facts || facts.state === "closed") return input.without ?? "draft";
  if (facts.state === "merged") return "published";
  if (isCommentOnlyFacts(facts)) return "comments";
  if (facts.isDraft) return "draft";
  if (hasChangesRequestedFacts(facts)) return "changes-requested";
  const stage = reviewStage({ isDraft: false, mergeableState: facts.mergeableState, autoMergeEnabled: facts.autoMergeEnabled });
  return stage === "in_review" && facts.requestedReviewers.length === 0 && !input.policyLoading ? "ready" : "in-review";
}

const basename = (path: string): string => path.split("/").pop() ?? path;
const titleOf = (path: string): string => basename(path).replace(/\.[^./]+$/, "");
const folderOfPath = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

export function cameFrom(from: string, to: string): { renamedFrom?: string; movedFrom?: string } {
  const folder = folderOfPath(from);
  return {
    ...(titleOf(from) === titleOf(to) ? {} : { renamedFrom: titleOf(from) }),
    ...(folder === folderOfPath(to) ? {} : { movedFrom: folder }),
  };
}
const folderOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
};

export function asksYouOf(entry: ChangeSetEntry, facts: ReviewFacts | null | undefined, viewer: string): boolean {
  if (!facts || facts.state !== "open" || facts.isDraft) return false;
  const author = entry.authorLogin ?? facts.authorLogin;
  if (author !== null && sameLogin(author, viewer)) return false;
  if (facts.requestedReviewers.some((login) => sameLogin(login, viewer))) return true;
  if (facts.requestedReviewers.length > 0) return false;
  if (viewerAnswered(facts, viewer) || hasChangesRequestedFacts(facts)) return false;
  return waitsOnViewer(withReviewFacts(entry, facts), viewer);
}

const asYou = (login: string, viewer: string, names?: ReadonlyMap<string, string>): string | StatusPerson => {
  if (sameLogin(login, viewer)) return "you";
  const name = names?.get(login.toLowerCase());
  return name && !sameLogin(name, login) ? { login, name } : login;
};
const asYous = (logins: readonly string[], viewer: string, names?: ReadonlyMap<string, string>): (string | StatusPerson)[] => logins.map((login) => asYou(login, viewer, names));
const tipName = (login: string, viewer: string, names?: ReadonlyMap<string, string>): string => {
  if (sameLogin(login, viewer)) return "you";
  const name = names?.get(login.toLowerCase());
  return name && !sameLogin(name, login) ? name : login;
};
const withoutViewer = (people: readonly StatusPerson[] | undefined, viewer: string): StatusPerson[] => (people ?? []).filter((one) => one.agent === true || !sameLogin(one.login, viewer));
const putName = (out: Map<string, string>, login: string | null | undefined, raw: string | null | undefined): void => {
  const name = raw?.trim();
  if (!login || !name || isAnonymousLogin(login) || sameLogin(name, login)) return;
  const key = login.toLowerCase();
  if (!out.has(key)) out.set(key, name);
};
const namesOf = (branches: readonly (InFlightBranch | null | undefined)[], people?: readonly StatusPerson[]): Map<string, string> => {
  const out = new Map<string, string>();
  for (const one of people ?? []) if (!one.agent) putName(out, one.login, one.name);
  for (const one of branches) putName(out, one?.authorLogin, one?.authorName);
  return out;
};
export function repoNamesOf(
  inFlight: Pick<InFlightResponse, "paths" | "commentPrs" | "names"> | null | undefined,
  rooms?: ReadonlyMap<string, readonly StatusPerson[]>,
  extra?: readonly StatusPerson[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (inFlight?.names) {
    for (const [login, name] of Object.entries(inFlight.names)) putName(out, login, name);
  }
  for (const people of rooms?.values() ?? []) for (const one of people) if (!one.agent) putName(out, one.login, one.name);
  for (const one of extra ?? []) if (!one.agent) putName(out, one.login, one.name);
  for (const map of [inFlight?.paths, inFlight?.commentPrs]) {
    if (!map) continue;
    for (const entries of Object.values(map)) for (const one of entries) putName(out, one.authorLogin, one.authorName);
  }
  return out;
}
const mergeNames = (base: ReadonlyMap<string, string> | undefined, local: ReadonlyMap<string, string>): ReadonlyMap<string, string> => {
  if (!base || base.size === 0) return local;
  if (local.size === 0) return base;
  const out = new Map(base);
  for (const [key, value] of local) if (!out.has(key)) out.set(key, value);
  return out;
};
const enrichHere = (people: readonly StatusPerson[], names: ReadonlyMap<string, string>): StatusPerson[] => {
  if (names.size === 0 || people.length === 0) return [...people];
  return people.map((one) => {
    if (one.agent) return one;
    const known = names.get(one.login.toLowerCase());
    if (known && !sameLogin(known, one.login)) return one.name === known ? one : { ...one, name: known };
    return one;
  });
};

export interface DocExtra {
  deleted?: boolean;
  offline?: boolean;
  edited?: boolean;
  changedInBoth?: boolean;
  held?: string | null;
  behind?: boolean;
  fileBehind?: boolean;
  renamedFrom?: string;
  movedFrom?: string;
  hasChanges?: boolean;
  bringIn?: boolean;
  reason?: string;
  folder?: string;
  changed?: number;
}

export function askAgainField(isDraft: boolean, facts: Pick<ReviewFacts, "reviewers"> | null | undefined, author: string | null, viewer: string): { askAgain?: readonly string[] } {
  if (!isDraft || !facts) return {};
  const askAgain = askAgainOf(facts.reviewers, { author, viewer });
  return askAgain.length > 0 ? { askAgain } : {};
}

export interface DocItemInput {
  entry: ChangeSetEntry;
  branch?: InFlightBranch | null;
  facts?: ReviewFacts | null;
  here?: readonly StatusPerson[];
  names?: ReadonlyMap<string, string>;
  viewer: string;
  now: number;
  extra?: DocExtra;
}

export function docItemOf({ entry, branch = null, facts = null, here, names, viewer, now, extra = {} }: DocItemInput): StatusDoc {
  const known = facts ?? null;
  const enriched = known ? withReviewFacts(entry, known) : entry;
  const isDraft = known ? known.isDraft : entry.isDraft;
  const nothingToPublish = known !== null && known.emptyDiff === true && known.state === "open" && !known.isDraft && !(known.openThreads !== undefined && known.openThreads > 0) && !extra.deleted && !extra.offline && !extra.edited;
  const commentOnly = !extra.deleted && !extra.offline && isCommentOnlyFacts(known);
  const emptyDraft = !extra.deleted && !extra.offline && !extra.edited && isEmptyDraftFacts(known);
  const author = enriched.authorLogin;
  const writers = branch?.writers && branch.writers.length > 0 ? branch.writers : author ? [author] : [];
  const coWroteDraft = isDraft && viewer !== "" && writers.some((login) => sameLogin(login, viewer));
  const asksYou = !nothingToPublish && !commentOnly && asksYouOf(entry, known, viewer);
  const unassignedReview =
    asksYou &&
    known !== null &&
    known.reviewDecision === "review_required" &&
    !known.requestedReviewers.some((login) => sameLogin(login, viewer));
  const coWroteTeammateDraft = coWroteDraft && isSomeoneElses(enriched, viewer) && !asksYou;
  const inferredTeammate =
    author === null && !extra.edited && viewer !== "" && writers.length > 0 && !writers.some((login) => sameLogin(login, viewer));
  const teammate = (isSomeoneElses(enriched, viewer) || inferredTeammate) && !asksYou && !coWroteDraft;
  const without = entry.prNumber > 0 && !entry.isDraft ? "in-review" : "draft";
  const mergeabilityUncomputed =
    known === null || known.mergeable === null || known.mergeableState === "unknown" || known.mergeableState === null;
  const draftBehindFallback =
    known !== null && known.isDraft && !known.behind && known.mergeableState !== "dirty" && known.mergeable !== false;
  const fileBehind = extra.fileBehind ?? (known?.behindFiles ? known.behindFiles.includes(entry.path) : undefined);
  const state: StatusPillState = nothingToPublish
    ? "held"
    : commentOnly
      ? "comments"
      : pillOf({
          deleted: extra.deleted,
          offline: extra.offline,
          edited: extra.edited,
          changedInBoth: extra.changedInBoth || known?.mergeable === false || (mergeabilityUncomputed && branch?.prMergeableState === "dirty"),
          held: extra.held,
          behind:
            extra.behind ||
            (fileBehind === undefined &&
              (known === null || draftBehindFallback || (known.behind === undefined && known.mergeableState !== "dirty" && known.mergeable !== false)) &&
              branch?.prMergeableState === "behind"),
          fileBehind,
          facts: known,
          without,
        });
  const people = asksYou && author ? [author] : writers;
  const resolvedNames = mergeNames(names, namesOf([branch], here));
  const canPublishAfterChanges =
    known !== null &&
    state === "changes-requested" &&
    canOverrideChangesRequested({ ...known, isDraft: known.isDraft, state: known.state });
  const check: CheckKind | undefined = teammate || emptyDraft
    ? undefined
    : asksYou
      ? "approve"
      : state === "draft" || state === "edited" || (state === "out-of-date" && isDraft)
        ? "submit"
        : state === "ready" || state === "deleted" || canPublishAfterChanges
          ? "publish"
          : undefined;
  const changesRequesters = (known?.reviewers ?? [])
    .filter((one) => one.state === "changes_requested")
    .map((one) => tipName(one.login, viewer, resolvedNames));
  const tipPeople =
    state === "changes-requested"
      ? changesRequesters
      : asksYou && author
        ? [tipName(author, viewer, resolvedNames)]
        : state === "in-review"
          ? (known?.requestedReviewers ?? entry.requestedReviewers).map((login) => tipName(login, viewer, resolvedNames))
          : undefined;
  const ownedByViewer = viewer !== "" && enriched.authorLogin !== null && sameLogin(enriched.authorLogin, viewer);
  const coldMergeable = branch?.prMergeableState ?? null;
  const unresolvedCold =
    coldMergeable === "dirty" ||
    coldMergeable === "behind" ||
    coldMergeable === "blocked" ||
    coldMergeable === "unstable" ||
    extra.behind === true ||
    extra.changedInBoth === true ||
    entry.stage === "conflicts" ||
    entry.block !== null;
  const lane: Lane | undefined =
    known === null && ownedByViewer && !teammate && !asksYou && state === "in-review" && entry.prNumber > 0 && !entry.isDraft && entry.requestedReviewers.length === 0 && !unresolvedCold ? "publish" : undefined;
  const lastCommitAt = branch?.lastCommitAt;
  const changed = lastCommitAt ? Date.parse(lastCommitAt) : extra.changed;
  const whenIso = lastCommitAt || (extra.changed !== undefined && Number.isFinite(extra.changed) && extra.changed > 0 ? new Date(extra.changed).toISOString() : null);
  return {
    kind: "doc",
    id: entry.path,
    name: titleOf(entry.path),
    ...(extra.renamedFrom ? { renamedFrom: extra.renamedFrom } : {}),
    ...(extra.movedFrom !== undefined ? { movedFrom: extra.movedFrom } : {}),
    state,
    ...(whenIso ? { when: timeAgo(whenIso, now, true) } : {}),
    ...(changed !== undefined && changed > 0 ? { changed } : {}),
    people: asYous(people, viewer, resolvedNames),
    ...askAgainField(isDraft, known, author, viewer),
    asksYou,
    ...(unassignedReview ? { unassignedReview: true } : {}),
    here: enrichHere(withoutViewer(here, viewer), resolvedNames),
    teammate,
    ...(lane ? { lane } : {}),
    ...(check ? { check } : {}),
    ...(state === "out-of-date" ? { button: "catch-up" as const } : state === "changed-in-both" ? { button: "choose" as const } : {}),
    hasReview: entry.prNumber > 0,
    ...(coWroteTeammateDraft ? { noStopReview: true } : {}),
    ...(isDraft && !commentOnly ? { draft: true } : {}),
    ...(known?.autoMergeEnabled === true ? { autoPublish: true } : {}),
    ...(isApprovedFacts(known) && !nothingToPublish && !commentOnly ? { approved: true } : {}),
    ...(extra.hasChanges ? { hasChanges: true } : {}),
    ...(extra.bringIn ? { bringIn: true } : {}),
    ...(tipPeople ? { tipPeople } : {}),
    ...(extra.reason
      ? { reason: extra.reason }
      : nothingToPublish
        ? { reason: EMPTY_REVIEW_DETAIL }
        : commentOnly
          ? { reason: COMMENT_ONLY_DETAIL }
          : state === "held" && extra.held
            ? { reason: extra.held }
            : emptyDraft
              ? { reason: EMPTY_DRAFT_DETAIL }
              : {}),
    ...(extra.folder ? { folder: extra.folder } : {}),
  };
}

export interface GroupItemInput {
  overview: GroupOverview;
  entries: readonly InFlightBranch[];
  facts?: ReviewFacts | null;
  rooms?: ReadonlyMap<string, readonly StatusPerson[]>;
  names?: ReadonlyMap<string, string>;
  viewer: string;
  now: number;
  editing?: boolean;
}

const GROUP_FIX_BUTTON = { conflict: "choose", absent: "open-web", behind: "catch-up" } as const;

export function groupItemOf({ overview, entries, facts = null, rooms, names, viewer, now, editing }: GroupItemInput): StatusGroup {
  const unit = groupEntry(overview);
  const overviewAuthor = overview.authorLogin && overview.authorLogin !== "" ? overview.authorLogin : null;
  const entryAuthors = entries.flatMap((one) => [openedBy(one), one.prAuthorLogin ?? null]).filter((login): login is string => login !== null && login !== "");
  const fallbackAuthor = overviewAuthor ?? entryAuthors[0] ?? null;
  const own: ReviewFacts = { isDraft: overview.isDraft, state: "open", mergeableState: overview.mergeableState, reviewDecision: null, requestedReviewers: [], authorLogin: fallbackAuthor, reviewers: [] };
  const awaitingFacts = facts === null && overview.prNumber > 0 && !overview.isDraft;
  const freshMergeable = facts && facts.mergeableState !== null && facts.mergeableState !== "unknown" ? facts.mergeableState : overview.mergeableState;
  const merged: ReviewFacts | null = facts
    ? { ...facts, authorLogin: facts.authorLogin ?? fallbackAuthor, mergeableState: freshMergeable }
    : awaitingFacts
      ? null
      : own;
  const held = groupHeld(overview);
  const behind = overview.hold === "behind" && !overview.ending;
  const fileBehind = facts?.behindFiles ? overview.paths.some((path) => facts.behindFiles!.includes(path)) : undefined;
  const without = overview.prNumber > 0 && !overview.isDraft ? "in-review" : "draft";
  const state = pillOf({
    changedInBoth: freshMergeable === "dirty" || (facts === null && overview.mergeableState === "dirty"),
    held: held && !behind ? held.words : null,
    behind,
    fileBehind,
    facts: merged,
    without,
  });
  const asksYou = asksYouOf(unit, merged, viewer);
  const unassignedReview =
    asksYou &&
    merged !== null &&
    merged.reviewDecision === "review_required" &&
    !merged.requestedReviewers.some((login) => sameLogin(login, viewer));
  const writers = groupWriters(entries);
  const owners = [merged?.authorLogin ?? null, overviewAuthor, ...entryAuthors, ...writers].filter((login): login is string => login !== null && login !== "");
  const teammate = viewer !== "" && !asksYou && owners.length > 0 && !owners.some((login) => sameLogin(login, viewer));
  let lastCommitAt: string | undefined;
  for (const one of entries) if (lastCommitAt === undefined || one.lastCommitAt > lastCommitAt) lastCommitAt = one.lastCommitAt;
  const people = asksYou && merged?.authorLogin ? [merged.authorLogin] : writers;
  const here = new Map<string, StatusPerson>();
  for (const path of overview.paths) for (const one of rooms?.get(path) ?? []) if (!here.has(one.login.toLowerCase())) here.set(one.login.toLowerCase(), one);
  const resolvedNames = mergeNames(names, namesOf(entries, [...here.values()]));
  const canPublishAfterChanges =
    merged !== null &&
    state === "changes-requested" &&
    canOverrideChangesRequested(merged);
  const publishableInReview =
    merged !== null &&
    state === "in-review" &&
    !merged.isDraft &&
    merged.state === "open" &&
    canTakeBack(merged.authorLogin, viewer) &&
    overview.hold === null &&
    overview.ending === undefined &&
    reviewStage({ isDraft: false, mergeableState: merged.mergeableState, autoMergeEnabled: merged.autoMergeEnabled }) === "in_review";
  const check: CheckKind | undefined = teammate
    ? undefined
    : asksYou
      ? "approve"
      : state === "draft"
        ? "submit"
        : state === "ready" || canPublishAfterChanges || publishableInReview
          ? "publish"
          : undefined;
  const ownedByViewer = viewer !== "" && owners.some((login) => sameLogin(login, viewer));
  const unresolvedGroupCold =
    overview.mergeableState === "dirty" ||
    overview.mergeableState === "blocked" ||
    overview.hold !== null ||
    overview.ending !== undefined;
  const lane: Lane | undefined = awaitingFacts && ownedByViewer && !teammate && !asksYou && state === "in-review" && !unresolvedGroupCold ? "publish" : undefined;
  const words = heldWords(overview);
  const fix = groupFix(overview);
  const button = heldKind(overview.hold) || overview.ending ? ("choose" as const) : fix ? GROUP_FIX_BUTTON[fix] : undefined;
  const notInVault = overview.notInVault && overview.notInVault.length > 0 ? new Set(overview.notInVault) : null;
  return {
    kind: "group",
    id: unitKey(unit),
    ...(overview.prNumber > 0 ? { number: overview.prNumber } : {}),
    name: overview.name,
    members: overview.paths.map((path) => ({ id: path, name: titleOf(path), ...(notInVault?.has(path) ? { notInVault: true } : {}) })),
    state,
    ...(lastCommitAt ? { when: timeAgo(lastCommitAt, now, true), changed: Date.parse(lastCommitAt) } : {}),
    ...(words ? { reason: words } : {}),
    ...(button ? { button } : {}),
    ...(fix === "conflict" ? { settle: true as const } : {}),
    ...(overview.ending ? { ending: true } : {}),
    people: asYous(people, viewer, resolvedNames),
    ...askAgainField(merged ? merged.isDraft : overview.isDraft, merged, merged?.authorLogin ?? null, viewer),
    asksYou,
    ...(unassignedReview ? { unassignedReview: true } : {}),
    ...(teammate ? { teammate: true } : {}),
    ...(lane ? { lane } : {}),
    ...(check ? { check } : {}),
    ...(editing ? { editing: true } : {}),
    hasReview: overview.prNumber > 0,
    ...((facts ? facts.isDraft : overview.isDraft) ? { draft: true } : {}),
    ...(facts?.autoMergeEnabled === true ? { autoPublish: true } : {}),
    ...(isApprovedFacts(facts) ? { approved: true } : {}),
    here: enrichHere(withoutViewer([...here.values()], viewer), resolvedNames),
    ...(state === "changes-requested"
      ? {
          tipPeople: (merged?.reviewers ?? [])
            .filter((one) => one.state === "changes_requested")
            .map((one) => tipName(one.login, viewer, resolvedNames)),
        }
      : asksYou && merged?.authorLogin
        ? { tipPeople: [tipName(merged.authorLogin, viewer, resolvedNames)] }
        : state === "in-review"
          ? { tipPeople: (merged?.requestedReviewers ?? []).map((login) => tipName(login, viewer, resolvedNames)) }
          : {}),
  };
}

export interface ItemsInput {
  inFlight: InFlightResponse;
  facts: ReadonlyMap<number, ReviewFacts>;
  rooms: ReadonlyMap<string, readonly StatusPerson[]>;
  viewer: string;
  now: number;
  exclude?: ReadonlySet<string>;
  holdOf?: (path: string) => string | null;
}

export function itemsFromInFlight({ inFlight, facts, rooms, viewer, now, exclude, holdOf }: ItemsInput): StatusItem[] {
  const skip = exclude ?? new Set<string>();
  const names = repoNamesOf(inFlight, rooms);
  const entries = inFlightEntries(inFlight, viewer, inFlight.base);
  const branches = new Map<string, InFlightBranch>();
  for (const { path, entry } of draftWorkItems(mergedInFlightMap(inFlight), viewer, inFlight.base)) if (!branches.has(path)) branches.set(path, entry);
  const overviews = Object.entries(inFlight.groups ?? {}).filter(([, overview]) => overview.paths.length > 0 || overview.prNumber > 0);
  const grouped = new Set(overviews.flatMap(([, overview]) => overview.paths));
  const items: StatusItem[] = [];
  const listed = new Set<string>();
  for (const entry of entries) {
    if (grouped.has(entry.path) || skip.has(entry.path)) continue;
    listed.add(entry.path);
    const held = holdOf?.(entry.path) ?? null;
    items.push(docItemOf({ entry, branch: branches.get(entry.path), facts: entry.prNumber > 0 ? facts.get(entry.prNumber) : null, here: rooms.get(entry.path), names, viewer, now, ...(held !== null ? { extra: { held } } : {}) }));
  }
  for (const [branch, overview] of overviews) {
    const own = overview.paths.flatMap((path) => (inFlight.paths[path] ?? []).filter((one) => one.branch === branch).slice(0, 1));
    items.push(groupItemOf({ overview, entries: own, facts: facts.get(overview.prNumber), rooms, names, viewer, now }));
  }
  for (const [path, people] of rooms) {
    if (listed.has(path) || grouped.has(path) || skip.has(path)) continue;
    const here = enrichHere(withoutViewer(people, viewer), names);
    if (here.length === 0) continue;
    const peopleOfHere = here.map((one) => (one.agent || (one.name && !sameLogin(one.name, one.login)) ? one : one.login));
    items.push({ kind: "doc", id: path, name: titleOf(path), people: peopleOfHere, here });
  }
  return disambiguateDocTitles(items);
}

export function withRenameLinks(items: readonly StatusItem[], paths: InFlightMap, base: string, place?: (repoPath: string) => string): StatusItem[] {
  const links = renameLinks(paths, base, place);
  if (links.from.size === 0) return [...items];
  const named = new Map(items.flatMap((item) => (item.kind === "doc" ? [[item.id, item.name] as const] : [])));
  return items.map((item) => {
    if (item.kind !== "doc") return item;
    const to = links.to.get(item.id);
    const from = links.from.get(item.id);
    if (to !== undefined) {
      const { check: _check, ...rest } = item;
      return { ...rest, renamedTo: { id: to, name: named.get(to) ?? titleOf(to) } };
    }
    return from !== undefined && item.renamedFrom === undefined && item.movedFrom === undefined ? { ...item, ...cameFrom(from, item.id) } : item;
  });
}

export function disambiguateDocTitles(items: readonly StatusItem[]): StatusItem[] {
  const basesByStem = new Map<string, Set<string>>();
  for (const item of items) {
    if (item.kind !== "doc") continue;
    const stem = titleOf(item.id);
    const base = basename(item.id);
    let bases = basesByStem.get(stem);
    if (!bases) {
      bases = new Set();
      basesByStem.set(stem, bases);
    }
    bases.add(base);
  }
  const collidingExt = new Set<string>();
  for (const [stem, bases] of basesByStem) if (bases.size >= 2) collidingExt.add(stem);
  const renamed = collidingExt.size === 0
    ? items
    : items.map((item) => {
        if (item.kind !== "doc") return item;
        const stem = titleOf(item.id);
        if (!collidingExt.has(stem) || item.name !== stem) return item;
        return { ...item, name: basename(item.id) };
      });
  const nameCounts = new Map<string, number>();
  for (const item of renamed) {
    if (item.kind !== "doc") continue;
    nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
  }
  let hasDupNames = false;
  for (const count of nameCounts.values()) {
    if (count >= 2) {
      hasDupNames = true;
      break;
    }
  }
  if (!hasDupNames) return [...renamed];
  return renamed.map((item) => {
    if (item.kind !== "doc" || item.folder || (nameCounts.get(item.name) ?? 0) < 2) return item;
    const folder = folderOf(item.id);
    return folder ? { ...item, folder } : item;
  });
}

export function reviewerChips(facts: Pick<ReviewFacts, "reviewers">): StatusReviewer[] {
  return facts.reviewers.map((one) => ({ login: one.login, ...(one.avatarUrl ? { avatarUrl: one.avatarUrl } : {}), ...(one.state === "approved" ? { mark: "approved" as const } : one.state === "changes_requested" ? { mark: "changes" as const } : {}) }));
}
