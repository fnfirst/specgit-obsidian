import { ACCESS_LOST_WORDS, EMPTY_DRAFT_DETAIL, forBase, GROUP_BRANCH_PREFIX, GROUP_PRO_ONLY, inFlightEntries, isIncompleteInFlight, mayPublish, sameLogin, saverWaitingLine, sitePreviewSite, STATUS_FOLDS, STATUS_GROUP_MEMBER_DELETED, STATUS_HELD_REASONS, STATUS_REMOTE_DELETED_COPY, type ChangeSetEntry, type GithubStatusSnapshot, type InFlightBranch, type InFlightResponse, type PrInfo, type PublishQuota, type SaverStatus, type SitePreview, viewerAnswered } from "../shared/review-flow";
import { approvalOf, askAgainField, asksYouOf, changesRequestedNotesOf, disambiguateDocTitles, docItemOf, factsFromPr, groupItemOf, hasChangesRequestedFacts, isApprovedFacts, itemsFromInFlight, repoNamesOf, reviewerChips, withRenameLinks, type Acting, type ActionAnswer, type PanelAction, type PinnedMenuItem, type PluginLiveAction, type ReviewFacts, type StatusDoc, type StatusFold, type StatusGroup, type StatusItem, type StatusNotice, type StatusPanelModel, type StatusPerson, type StatusPinned, type StatusPillState, type StatusReviewer } from "../shared/status-panel";
import { statusPublishQuotaOf } from "./publish-quota";
import type { ChangeRow, ChangesState } from "../changes/model";
import type { CopyProgress } from "../changes/copy-tally";
import { type DocumentRef, isBasePath, noteName, pathKind } from "../mapping";
import { placeUnder } from "../changes/vault-state";
import { markListedRows, vaultFoldsOf } from "./panel-folds";
import { doingOf } from "./doing-of";
import { leftOutPinned } from "./left-out-card";
import { type NoteStatus, shownPhaseOf } from "../status";
import { behindPinned, branchesOf, type Drawn, fromChangeOf, hereOf, ownListedOf, cardNameOf, peopleOf, resolvePausedRenameSource, reviewRowOf, vaultFactsMap, withViewerSaveFlight } from "./panel-model-helpers";
import { decorateCaseHeld, isCaseHeldReason, publishedCaseHeldRows } from "./case-held-rows";
import {
  classifyLocalHold,
  isOfflineHold,
  isOfflineRenamePendingTarget,
  isUnsavableNameHold,
  missingDraftReasonOf,
  offlineCardReasonOf,
  offlineReasonOf,
  offlineRenamedTargetOf,
  type HeldResolveKind,
  type LiveDeletePhase,
} from "./held-rows";

export const groupId = (id: string): string => `g:${id}`;

export interface PanelInput {
  state: ChangesState;
  viewer: string;
  repo?: string;
  now: number;
  facts: ReadonlyMap<number, ReviewFacts>;
  flight: InFlightResponse | null;
  rooms: ReadonlyMap<string, readonly (string | StatusPerson)[]>;
  unchanged?: (path: string) => ChangeRow | undefined;
  vaultHas: (path: string) => boolean;
  docFor: (path: string) => DocumentRef | null;
  holdOf: (path: string) => string | null;
  holdLine?: (path: string) => string | null;
  told: (path: string) => string | null;
  both: ReadonlySet<string>;
  viewsOf: (path: string) => readonly ("github" | "difference")[];
  newer: readonly string[];
  notHere?: readonly string[];
  caseHeld?: readonly string[];
  heldDeletes: number;
  offered: number;
  isLive: (path: string) => boolean;
  theirsToDiscard?: (row: ChangeRow) => boolean;
  isLearned?: (path: string) => boolean;
  draftsKnown?: boolean;
  groupsUnreachable?: boolean;
  isPublished?: (path: string) => boolean;
  holdFallbackPill?: boolean;
  liveDeleteState?: (path: string) => LiveDeletePhase;
  wasDeletedLocally?: (path: string) => boolean;
  hydratingDraftsCount?: number;
  copyProgress?: CopyProgress | null;
  wasEverInVault?: (path: string) => boolean;
  isRetiredRenameSource?: (path: string) => boolean;
  isPendingInboundRenameTarget?: (path: string) => boolean;
  isMovingRename?: (path: string) => boolean;
  isPendingInboundMove?: (path: string) => boolean;
  isInboundDraftMove?: (from: string, to: string) => boolean;
  isRemoteDeleted?: (path: string) => boolean;
  isRemoteDeletedEdited?: (path: string) => boolean;
  stayOn?: () => boolean;
  isDraftNewer?: (path: string) => boolean;
  repoShaOf?: (path: string) => string | null;
  stay?: boolean;
  joinsByItself?: (path: string) => boolean;
  isPaused?: (path: string) => boolean;
  openComments: (path: string) => number;
  mtimeOf?: (path: string) => number | undefined;
  vaultPathOf?: (repoPath: string) => string;
  linked: string;
  plansUrl: string;
  serverUrl?: string;
  publishQuota?: PublishQuota | null;
  onUpgradeOpened?: () => void;
  active?: { path: string; status: NoteStatus | null; behind?: boolean; people?: number | null; saver?: SaverStatus | null; liveCapable?: boolean; outdated?: boolean; dirty?: boolean; leftOutFrom?: string; bringsIn?: boolean } | null;
  showChanges: boolean;
  checked: readonly string[];
  notice: StatusNotice | null;
  githubStatus?: GithubStatusSnapshot | null;
  sitePreview?: SitePreview | null;
  editingGroup: string | null;
  reviewers: readonly StatusReviewer[];
  readOnly: boolean;
  accessLost?: boolean;
  githubLost?: { reconnect: () => void };
  onAction: (action: PanelAction) => void | Promise<ActionAnswer>;
  onChecked?: (ids: readonly string[]) => void;
  acting?: Acting | null;
  failed?: boolean;
}

export interface Units {
  rows: ReadonlyMap<string, ChangeRow>;
  members: ReadonlyMap<string, ChangeRow>;
  urls: ReadonlyMap<string, string>;
  resolves?: ReadonlyMap<string, HeldResolveKind>;
}

export interface Built {
  model: StatusPanelModel;
  holdPill?: boolean;
  units: Units;
}

export { factsFromPr };

function movedAheadOf(flight: InFlightResponse | null, rows: readonly ChangeRow[], ownListed: ReadonlyMap<string, ChangeSetEntry>, branches: ReadonlyMap<string, InFlightBranch>, vaultHas: (path: string) => boolean, vaultPathOf: (repoPath: string) => string, stayMoves: (from: string, to: string) => boolean): Map<string, ChangeSetEntry> {
  const moved = new Map<string, ChangeSetEntry>();
  if (!flight) return moved;
  const unlisted = new Map<string, string[]>();
  for (const row of rows) {
    const { path, sha, kind } = row.change;
    if (row.entry !== null || kind === "deleted" || sha === "" || (flight.paths[path]?.length ?? 0) > 0) continue;
    unlisted.set(sha, [...(unlisted.get(sha) ?? []), path]);
  }
  for (const [to, entry] of ownListed) {
    const branch = branches.get(to);
    const blob = branch?.docBlobSha;
    if (blob == null || vaultHas(to)) continue;
    const from = unlisted.get(blob);
    const source = from?.length === 1 ? from[0] : undefined;
    if (source === undefined) continue;
    if ((branch?.renamedFrom !== undefined && vaultPathOf(branch.renamedFrom) === source) || stayMoves(source, to)) moved.set(source, entry);
  }
  return moved;
}

export type VaultPanelInput = Pick<
  PanelInput,
  | "state"
  | "viewer"
  | "now"
  | "facts"
  | "flight"
  | "rooms"
  | "vaultHas"
  | "docFor"
  | "holdOf"
  | "told"
  | "both"
  | "viewsOf"
  | "newer"
  | "notHere"
  | "caseHeld"
  | "heldDeletes"
  | "offered"
  | "isLive" | "theirsToDiscard"
  | "isLearned"
  | "isPaused"
  | "liveDeleteState"
  | "wasDeletedLocally"
  | "hydratingDraftsCount"
  | "wasEverInVault"
  | "isRetiredRenameSource"
  | "isPendingInboundMove"
  | "isInboundDraftMove"
  | "isPendingInboundRenameTarget"
  | "isRemoteDeleted"
  | "isRemoteDeletedEdited"
  | "isDraftNewer"
  | "repoShaOf"
  | "openComments"
  | "mtimeOf"
  | "vaultPathOf"
  | "linked"
  | "editingGroup"
>;

export type ActivePanelInput = Pick<
  PanelInput,
  | "state"
  | "viewer"
  | "repo"
  | "unchanged"
  | "holdOf"
  | "holdLine"
  | "isLive" | "theirsToDiscard"
  | "draftsKnown"
  | "groupsUnreachable"
  | "hydratingDraftsCount"
  | "copyProgress"
  | "isPendingInboundRenameTarget"
  | "isMovingRename"
  | "isRemoteDeleted"
  | "isRemoteDeletedEdited"
  | "stayOn"
  | "isDraftNewer"
  | "isPublished"
  | "holdFallbackPill"
  | "liveDeleteState"
  | "stay"
  | "joinsByItself"
  | "isPaused"
  | "openComments"
  | "plansUrl"
  | "serverUrl"
  | "publishQuota"
  | "onUpgradeOpened"
  | "active"
  | "showChanges"
  | "checked"
  | "notice"
  | "githubStatus"
  | "sitePreview"
  | "reviewers"
  | "readOnly"
  | "accessLost"
  | "githubLost"
  | "onAction"
  | "onChecked"
  | "acting"
  | "failed"
>;

export interface VaultPanelBase {
  readonly items: StatusItem[];
  readonly countsIncomplete: boolean;
  readonly listedCount: number;
  readonly docsCount: number;
  readonly folds: StatusFold[];
  readonly units: Units;
  readonly loosePaths: ReadonlySet<string>;
  readonly looseByPath: ReadonlyMap<string, ChangeRow>;
  readonly rowByPath: ReadonlyMap<string, ChangeRow>;
  readonly movedAhead: ReadonlyMap<string, ChangeSetEntry>;
  readonly groupByPath: ReadonlyMap<string, ChangeRow>;
  readonly groupItemByPath: ReadonlyMap<string, StatusGroup>;
  readonly docIndexById: ReadonlyMap<string, number>;
  readonly holdById: ReadonlyMap<string, string | null>;
  readonly liveDeleteById: ReadonlyMap<string, LiveDeletePhase>;
  readonly remoteDeletedById: ReadonlyMap<string, boolean>;
  readonly remoteDeletedEditedById: ReadonlyMap<string, boolean>;
  readonly pausedById: ReadonlyMap<string, boolean>;
  readonly learnedProtected: ReadonlySet<string>;
  readonly joinCandidates: ReadonlyArray<{ index: number; raw: StatusDoc }>;
  readonly factsOf: (number: number, pr?: PrInfo | null, path?: string, learnedPr?: PrInfo | null) => ReviewFacts | null;
  readonly drawDoc: (path: string, from: Drawn, holdOverride?: string | null) => StatusDoc;
  readonly fromChange: (row: ChangeRow, fileBehind?: boolean) => Drawn;
  readonly isPublishedChanged: (path: string) => boolean;
  readonly linkRenames: (items: readonly StatusItem[]) => StatusItem[];
  readonly repoNames: ReadonlyMap<string, string>;
}

export function vaultPanelOf(input: VaultPanelInput): VaultPanelBase {
  const { state, viewer, now } = input;
  const flight = withViewerSaveFlight(input.flight, viewer);
  const branches = branchesOf(flight, viewer);
  const ownListed = ownListedOf(flight, viewer);
  const movedAhead = movedAheadOf(flight, state.rows, ownListed, branches, input.vaultHas, (repoPath) => input.vaultPathOf?.(repoPath) ?? repoPath, (from, to) => input.isInboundDraftMove?.(from, to) === true);
  const movedTargets = new Set([...movedAhead.values()].map((entry) => entry.path));
  const firstListed = new Map(flight ? inFlightEntries(flight, viewer, flight.base).map((entry) => [entry.path, entry] as const) : []);
  const rooms = new Map(Array.from(input.rooms, ([path, logins]) => [path, peopleOf(logins)] as const));
  const repoNames = repoNamesOf(flight, rooms);
  const learnedProtected = new Set<string>();
  const protectLearnedFacts = (
    base: ReviewFacts | undefined,
    fallbackPr: PrInfo | null | undefined,
    path?: string,
    learnedPr?: PrInfo | null,
  ): ReviewFacts | null => {
    if (!base) return factsFromPr(fallbackPr);
    const pr = learnedPr ?? fallbackPr;
    if (!base.isDraft || !pr || pr.isDraft || pr.state === "draft" || path === undefined || input.isLearned?.(path) !== true) return base;
    learnedProtected.add(path);
    const prFacts = factsFromPr(pr);
    const requested = prFacts?.requestedReviewers ?? [];
    const seen = new Set([
      ...base.requestedReviewers.map((login) => login.toLowerCase()),
      ...base.reviewers.map((one) => one.login.toLowerCase()),
    ]);
    const missing = requested.filter((login) => !seen.has(login.toLowerCase()));
    return {
      ...base,
      isDraft: false,
      ...(missing.length > 0
        ? {
            requestedReviewers: [...base.requestedReviewers, ...missing],
            reviewers: [...base.reviewers, ...missing.map((login) => ({ login, state: "requested" as const }))],
          }
        : {}),
    };
  };
  const factsByNumber = vaultFactsMap(input.facts, input.vaultPathOf, input.linked);
  const factsOf = (number: number, pr?: PrInfo | null, path?: string, learnedPr?: PrInfo | null): ReviewFacts | null =>
    number > 0 ? protectLearnedFacts(factsByNumber.get(number), pr, path, learnedPr) : null;
  const rows = new Map<string, ChangeRow>();
  const members = new Map<string, ChangeRow>();
  const urls = new Map<string, string>();
  const resolves = new Map<string, HeldResolveKind>();
  const loosePaths = new Set<string>();
  const looseByPath = new Map<string, ChangeRow>();
  const rowByPath = new Map<string, ChangeRow>();
  const holdById = new Map<string, string | null>();
  const liveDeleteById = new Map<string, LiveDeletePhase>();
  const remoteDeletedById = new Map<string, boolean>();
  const remoteDeletedEditedById = new Map<string, boolean>();
  const pausedById = new Map<string, boolean>();
  const hydrating = (input.hydratingDraftsCount ?? 0) > 0;
  const caseHeldSet = new Set(input.caseHeld ?? []);
  for (const row of state.rows) if (!rowByPath.has(row.change.path)) rowByPath.set(row.change.path, row);

  const isPublishedChanged = (path: string): boolean =>
    input.newer.includes(path) || input.both.has(path) || rowByPath.get(path)?.change.mainMoved === true;
  const folderOf = (path: string): { folder?: string } => {
    const { folder } = placeUnder(input.linked, path);
    return folder === "" ? {} : { folder };
  };
  const applyDecorations = (path: string, item: StatusDoc, rawHold: string | null, inVault: boolean): StatusDoc => {
    const liveDel = input.liveDeleteState?.(path) ?? null;
    liveDeleteById.set(path, liveDel);
    if (liveDel === "armed" || liveDel === "closing") {
      const { check: _c, button: _b, bringIn: _bi, ...rest } = item;
      return { ...rest, state: "deleted", reason: STATUS_HELD_REASONS.closingDraft };
    }
    const isRemoteDeleted = input.isRemoteDeleted?.(path) === true;
    remoteDeletedById.set(path, isRemoteDeleted);
    remoteDeletedEditedById.set(path, isRemoteDeleted && input.isRemoteDeletedEdited?.(path) === true);
    if (isRemoteDeleted) {
      const { check: _c, button: _b, bringIn: _bi, reason: _r, ...rest } = item;
      return { ...rest, state: "deleted" };
    }
    const paused = input.isPaused?.(path) === true || isOfflineHold(rawHold);
    if (paused) pausedById.set(path, true);
    if (state.choices.has(path) && item.state !== "deleted") {
      const { check: _c, ...rest } = item;
      return { ...rest, state: "changed-in-both", button: "choose" };
    }
    if (paused) {
      const publishedChanged = isPublishedChanged(path);
      const isNewer = input.isDraftNewer?.(path) === true;
      const { check: _c, ...rest } = item;
      return { ...rest, state: "offline", reason: forBase(offlineReasonOf(rawHold, isNewer, publishedChanged), isBasePath(path) && input.isPaused?.(path) === true), button: "resume-sync" };
    }
    if (!inVault) {
      const caseDoc = decorateCaseHeld(path, item, rawHold, caseHeldSet, { docFor: input.docFor, urls });
      if (caseDoc !== null) return caseDoc;
      const deletedLocally = input.wasDeletedLocally?.(path) === true;
      const everInVault = input.wasEverInVault ? input.wasEverInVault(path) : true;
      const pendingInboundRename = input.isPendingInboundRenameTarget?.(path) === true || movedTargets.has(path);
      const isMissingOwnReview =
        !item.teammate &&
        !item.asksYou &&
        item.hasReview &&
        (item.state === "ready" || item.state === "in-review" || item.state === "changes-requested" || item.state === "out-of-date");
      const isMissingOwnDraft =
        !item.teammate &&
        !item.asksYou &&
        (item.state === "draft" || item.state === "held") &&
        (item.hasReview || rawHold !== null || deletedLocally || !everInVault);
      const isReopenedHold = rawHold !== null && /reopened/i.test(rawHold);
      if (isMissingOwnReview || isMissingOwnDraft || isReopenedHold) {
        if ((!deletedLocally && !everInVault && !isReopenedHold) || pendingInboundRename) {
          const calmState: StatusPillState = item.state === "held" ? "draft" : (item.state ?? "draft");
          if (hydrating || pendingInboundRename) {
            const { check: _c, button: _b, bringIn: _bi, ...rest } = item;
            return { ...rest, state: calmState, reason: STATUS_HELD_REASONS.copyingToVault };
          }
          const { check, button: _b, ...rest } = item;
          return { ...rest, state: calmState, ...(check && check !== "submit" ? { check } : {}), reason: STATUS_FOLDS.notHere.label, bringIn: true };
        }
        const isNewer = input.isDraftNewer?.(path) === true || input.newer.includes(path);
        resolves.set(path, isMissingOwnReview && !isReopenedHold ? "missing-review" : "missing-draft");
        const { check: _c, ...rest } = item;
        return { ...rest, state: "held", reason: missingDraftReasonOf(rawHold, isNewer), button: "resolve", bringIn: true };
      }
      return item.state === "deleted" && !item.teammate && rowByPath.get(path)?.change.kind === "deleted" ? { ...item, deletedHere: true } : item;
    }
    if (item.state === "held") {
      const dec = classifyLocalHold(rawHold ?? item.reason ?? null);
      if (dec) {
        if (dec.resolve) resolves.set(path, dec.resolve);
        const next: StatusDoc = dec.stripCheck ? (({ check: _c, ...rest }) => rest)(item) : { ...item };
        return { ...next, reason: dec.reason, ...(dec.button ? { button: dec.button } : {}) };
      }
    }
    return item;
  };
  const drawDoc = (path: string, from: Drawn, holdOverride?: string | null): StatusDoc => {
    const held = from.extra?.held !== undefined ? from.extra.held : holdOverride !== undefined ? holdOverride : input.holdOf(path);
    const changedInBoth = Boolean(from.extra?.changedInBoth) || state.choices.has(path);
    const item = docItemOf({ entry: from.entry, branch: branches.get(path) ?? null, facts: from.facts, here: rooms.get(path), names: repoNames, viewer, now, extra: { ...from.extra, changedInBoth, held, ...folderOf(path) } });
    const views = input.viewsOf(path);
    const comments = input.openComments(path);
    const decorated = applyDecorations(path, item, held, input.vaultHas(path));
    return { ...decorated, ...(input.theirsToDiscard?.(from.acts) ? { noDiscard: true } : {}), ...(views.length > 0 ? { views } : {}), ...(comments > 0 ? { openComments: comments } : {}) };
  };
  const drawn = (path: string, from: Drawn): StatusDoc => {
    rows.set(path, from.acts);
    if (from.url !== null) urls.set(path, from.url);
    const held = from.extra?.held !== undefined ? from.extra.held : input.holdOf(path);
    holdById.set(path, held);
    return drawDoc(path, from, held);
  };
  const fromChange = (row: ChangeRow, fileBehind?: boolean): Drawn =>
    fromChangeOf(
      { state, viewer, ownListed, movedAhead, firstListed, branches, factsMap: factsByNumber, factsOf, factsFromPr, docFor: input.docFor, both: input.both, told: input.told, ...(input.mtimeOf ? { mtimeOf: input.mtimeOf } : {}) },
      row,
      fileBehind,
    );
  const docs: StatusDoc[] = state.loose.flatMap((row) => {
    if (input.isRetiredRenameSource?.(row.change.path) === true || input.isPendingInboundMove?.(row.change.path) === true) return [];
    loosePaths.add(row.change.path);
    looseByPath.set(row.change.path, row);
    return [drawn(row.change.path, fromChange(row))];
  });
  const offlineRenameSources = new Set<string>();
  const offlineRenameTargetNames = new Set<string>();
  for (const doc of docs) {
    if (doc.state !== "offline") continue;
    const target = offlineRenamedTargetOf(holdById.get(doc.id) ?? null);
    if (target !== null) {
      offlineRenameSources.add(doc.id);
      offlineRenameTargetNames.add(target);
    }
  }

  const groupByPath = new Map<string, ChangeRow>();
  const groupItemByPath = new Map<string, StatusGroup>();
  const branchOf = (id: string): string => Object.entries(flight?.groups ?? {}).find(([, overview]) => overview.id === id)?.[0] ?? `${GROUP_BRANCH_PREFIX}${id}`;
  const groups: StatusGroup[] = state.groups.flatMap((card) => {
    const info = card.group;
    if (!info) return [];
    const { overview } = info;
    rows.set(groupId(overview.id), card);
    for (const file of info.files) {
      if (file.row) members.set(file.path, file.row);
      if (!groupByPath.has(file.path)) groupByPath.set(file.path, card);
    }
    const branch = branchOf(overview.id);
    const entries = overview.paths.flatMap((path) => (flight?.paths[path] ?? []).filter((one) => one.branch === branch).slice(0, 1));
    const rawGroupFacts = overview.prNumber > 0 ? factsByNumber.get(overview.prNumber) : undefined;
    const learnedFiles = !overview.isDraft ? info.files.filter((file) => input.isLearned?.(file.path) === true) : [];
    const learnedMember =
      learnedFiles.find((file) => {
        const pr = file.row?.review?.pr;
        return pr !== null && pr !== undefined && !pr.isDraft && pr.state !== "draft";
      }) ?? learnedFiles[0];
    const learnedPr = learnedMember?.row?.review?.pr;
    const groupLearnedPr =
      learnedPr && !learnedPr.isDraft && learnedPr.state !== "draft"
        ? learnedPr
        : { number: overview.prNumber, url: overview.prUrl, state: "open" as const, isDraft: false };
    const groupFacts =
      rawGroupFacts && rawGroupFacts.isDraft && learnedMember
        ? protectLearnedFacts(rawGroupFacts, null, learnedMember.path, groupLearnedPr)
        : (rawGroupFacts ?? null);
    const item = groupItemOf({ overview, entries, facts: groupFacts, rooms, names: repoNames, viewer, now, ...(input.editingGroup === groupId(overview.id) ? { editing: true } : {}) });
    const decoratedMembers = item.members.map((member) => {
      if (input.vaultHas(member.id)) return member;
      const liveDel = input.liveDeleteState?.(member.id) ?? null;
      if (liveDel === "armed" || liveDel === "closing") return { ...member, reason: STATUS_HELD_REASONS.closingDraft, noTakeOut: true as const };
      if (isCaseHeldReason(member.id, input.holdOf(member.id), caseHeldSet)) return { ...member, reason: STATUS_HELD_REASONS.caseCollision, noTakeOut: true as const };
      const deletedLocally = input.wasDeletedLocally?.(member.id) === true;
      const everInVault = input.wasEverInVault ? input.wasEverInVault(member.id) : true;
      const pendingInboundRename = input.isPendingInboundRenameTarget?.(member.id) === true;
      if ((!deletedLocally && !everInVault) || pendingInboundRename) {
        if (hydrating || pendingInboundRename) return { ...member, reason: STATUS_HELD_REASONS.copyingToVault, noTakeOut: true as const };
        return { ...member, bringIn: true as const, reason: STATUS_FOLDS.notHere.label, noTakeOut: true as const };
      }
      return { ...member, deletedHere: true as const, bringIn: true as const, reason: STATUS_GROUP_MEMBER_DELETED };
    });
    const nextItem = decoratedMembers.some((member, at) => member !== item.members[at]) ? { ...item, members: decoratedMembers } : item;
    const finalGroup = info.members.some((one) => !input.theirsToDiscard?.(one)) ? { ...nextItem, hasChanges: true } : nextItem;
    for (const file of info.files) if (!groupItemByPath.has(file.path)) groupItemByPath.set(file.path, finalGroup);
    for (const path of overview.paths) if (!groupItemByPath.has(path)) groupItemByPath.set(path, finalGroup);
    urls.set(nextItem.id, overview.prUrl);
    return [finalGroup];
  });

  const emittedOfflineSources = new Set<string>(offlineRenameSources);
  const named = new Set<string>([...docs.map((one) => one.id), ...groupByPath.keys()]);
  const listed: StatusItem[] = flight
    ? itemsFromInFlight({
        inFlight: flight,
        facts: factsByNumber,
        rooms,
        viewer,
        now,
        exclude: named,
        holdOf: (path) => {
          const held = input.holdOf(path);
          holdById.set(path, held);
          return held;
        },
      }).flatMap((item): StatusItem[] => {
        if (item.kind === "group") return [];
        if (input.isRetiredRenameSource?.(item.id) === true || input.isPendingInboundMove?.(item.id) === true) return [];
        const branch = branches.get(item.id) ?? null;
        if (branch?.changedStatus === "unchanged" && !(branch.openThreads !== undefined && branch.openThreads > 0)) return [];
        const inVault = input.vaultHas(item.id);
        const listedHold = holdById.get(item.id) ?? null;
        if (!inVault) {
          const pausedSource = resolvePausedRenameSource(input, item.id, branch?.renamedFrom, listedHold);
          if (pausedSource !== null) {
            if (loosePaths.has(pausedSource) || emittedOfflineSources.has(pausedSource)) return [];
            emittedOfflineSources.add(pausedSource);
            const sourceHold = input.holdOf(pausedSource);
            holdById.set(pausedSource, sourceHold);
            pausedById.set(pausedSource, true);
            const sourcePublishedChanged = isPublishedChanged(pausedSource);
            const sourceNewer = input.isDraftNewer?.(pausedSource) === true;
            const sourceEntry = flight.paths[item.id]?.find((one) => one.prUrl);
            if (sourceEntry?.prUrl) urls.set(pausedSource, sourceEntry.prUrl);
            const { check: _c, bringIn: _bi, ...rest } = item;
            return [
              {
                ...rest,
                id: pausedSource,
                name: noteName(pausedSource),
                ...folderOf(pausedSource),
                state: "offline",
                reason: offlineReasonOf(sourceHold, sourceNewer, sourcePublishedChanged),
                button: "resume-sync",
              },
            ];
          }
        }
        if (
          (branch?.renamedFrom !== undefined && offlineRenameSources.has(branch.renamedFrom)) ||
          (offlineRenameTargetNames.has(noteName(item.id)) && (!inVault || isOfflineRenamePendingTarget(listedHold)))
        ) {
          return [];
        }
        if (pathKind(item.id) === "board") {
          const repoSha = input.repoShaOf?.(item.id) ?? null;
          if (repoSha !== null && branch?.docBlobSha != null && branch.docBlobSha === repoSha) return [];
        }
        const entry = flight.paths[item.id]?.find((one) => one.prUrl);
        if (entry?.prUrl) urls.set(item.id, entry.prUrl);
        const listedItem: StatusDoc = { ...item, ...folderOf(item.id) };
        const decorated = applyDecorations(item.id, listedItem, listedHold, inVault);
        if (inVault) return [decorated];
        if (decorated.state === "deleted" || decorated.state === "offline" || decorated.button === "resolve" || decorated.button === "open-web" || decorated.reason === STATUS_HELD_REASONS.copyingToVault) return [decorated];
        const { check, ...rest } = decorated;
        return [{ ...(check === "submit" ? rest : decorated), bringIn: true }];
      })
    : [];
  const emittedIds = new Set<string>([...named, ...listed.flatMap((one) => (one.kind === "doc" ? [one.id] : []))]);
  const offlineNewer: StatusDoc[] = [];
  const visibleNewer: string[] = [];
  for (const path of input.newer) {
    const rawHold = input.holdOf(path);
    const paused = input.isPaused?.(path) === true || isOfflineHold(rawHold);
    if (!paused) {
      visibleNewer.push(path);
      continue;
    }
    if (emittedIds.has(path)) continue;
    emittedIds.add(path);
    holdById.set(path, rawHold);
    pausedById.set(path, true);
    offlineNewer.push({
      kind: "doc",
      id: path,
      name: noteName(path),
      ...folderOf(path),
      people: [],
      state: "offline",
      hasReview: false,
      reason: forBase(offlineReasonOf(rawHold, input.isDraftNewer?.(path) === true, true), isBasePath(path) && input.isPaused?.(path) === true),
      button: "resume-sync",
    });
  }
  const caseHeldDocs = publishedCaseHeldRows({ caseHeld: input.caseHeld ?? [], emittedIds, vaultHas: input.vaultHas, docFor: input.docFor, folderOf, holdById, urls });
  const linkRenames = (drawn: readonly StatusItem[]): StatusItem[] => (flight ? withRenameLinks(drawn, flight.paths, flight.base, input.vaultPathOf) : [...drawn]);
  const items: StatusItem[] = markListedRows(linkRenames(disambiguateDocTitles([...listed, ...docs, ...offlineNewer, ...caseHeldDocs, ...groups])), input.notHere ?? []);
  const docIndexById = new Map<string, number>();
  const joinCandidates: Array<{ index: number; raw: StatusDoc }> = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (item.kind !== "doc") continue;
    if (!docIndexById.has(item.id)) docIndexById.set(item.id, index);
    if ((item.here?.length ?? 0) > 0 && !item.button && item.state !== "deleted" && item.state !== "offline" && input.vaultHas(item.id)) {
      joinCandidates.push({ index, raw: item });
      if (!input.isLive(item.id)) items[index] = { ...item, button: "join" as const };
    }
  }
  if (flight) {
    for (const entry of inFlightEntries(flight, viewer, flight.base)) {
      if (named.has(entry.path) || entry.group || rows.has(entry.path)) continue;
      if (entry.prNumber <= 0 && !sameLogin(entry.authorLogin, viewer)) continue;
      const found = reviewRowOf(entry, branches.get(entry.path) ?? null, input.docFor(entry.path));
      if (found) rows.set(entry.path, found);
    }
  }

  const folds = vaultFoldsOf(state, { notHere: input.notHere ?? [], rows: items, newer: visibleNewer, heldDeletes: input.heldDeletes, offered: input.offered }, (path) => ({ id: path, name: noteName(path), ...folderOf(path) }));

  return {
    items,
    countsIncomplete: flight !== null && isIncompleteInFlight(flight),
    listedCount: listed.length,
    docsCount: docs.length + offlineNewer.length + caseHeldDocs.length,
    folds,
    units: { rows, members, urls, resolves },
    loosePaths,
    looseByPath,
    rowByPath,
    movedAhead,
    groupByPath,
    groupItemByPath,
    docIndexById,
    holdById,
    liveDeleteById,
    remoteDeletedById,
    remoteDeletedEditedById,
    pausedById,
    learnedProtected,
    joinCandidates,
    factsOf,
    drawDoc,
    fromChange,
    isPublishedChanged,
    linkRenames,
    repoNames,
  };
}

export function panelModelFromVault(base: VaultPanelBase, input: ActivePanelInput): Built {
  const { state } = input;
  const active = input.active ?? null;
  const openPath = active?.path ?? null;
  const activeHold = openPath !== null ? input.holdOf(openPath) : null;
  let items = base.items;
  let units = base.units;
  let shifted = false;
  let activeReplaced = false;

  const unchanged = openPath !== null && !base.loosePaths.has(openPath) ? input.unchanged?.(openPath) : undefined;
  if (openPath !== null && unchanged?.entry) {
    const { entry } = unchanged;
    const doc = base.drawDoc(openPath, { entry, facts: base.factsOf(entry.prNumber, unchanged.light && !entry.isDraft ? null : unchanged.review?.pr, openPath, unchanged.review?.pr), acts: unchanged, url: entry.prUrl, ...(active?.behind === undefined ? {} : { extra: { fileBehind: active.behind } }) }, activeHold);
    const listedSlice = base.items.slice(0, base.listedCount).filter((one) => !(one.kind === "doc" && one.id === openPath));
    const docsSlice = base.items.slice(base.listedCount, base.listedCount + base.docsCount);
    const groupsSlice = base.items.slice(base.listedCount + base.docsCount);
    items = [...listedSlice, ...docsSlice, doc, ...groupsSlice];
    const nextRows = new Map(base.units.rows);
    nextRows.set(openPath, unchanged);
    const nextUrls = new Map(base.units.urls);
    if (entry.prUrl !== null) nextUrls.set(openPath, entry.prUrl);
    units = { rows: nextRows, members: base.units.members, urls: nextUrls, ...(base.units.resolves ? { resolves: base.units.resolves } : {}) };
    shifted = true;
  }

  if (!shifted && openPath !== null) {
    const looseRow = base.looseByPath.get(openPath);
    const holdChanged = looseRow !== undefined && activeHold !== (base.holdById.get(openPath) ?? null);
    if (looseRow && (active?.behind !== undefined || holdChanged)) {
      const at = base.docIndexById.get(openPath);
      if (at !== undefined) {
        const updated = base.drawDoc(openPath, base.fromChange(looseRow, active?.behind), activeHold);
        items = [...base.items];
        items[at] = updated;
        activeReplaced = true;
      }
    }
  }

  if (base.joinCandidates.length > 0) {
    for (const { index, raw } of base.joinCandidates) {
      if (activeReplaced && raw.id === openPath) continue;
      const at = shifted ? items.findIndex((one) => one.kind === "doc" && one.id === raw.id) : index;
      if (at < 0) continue;
      const current = items[at] as StatusDoc;
      const wantJoin = !input.isLive(raw.id) && raw.id !== openPath;
      if ((current.button === "join") === wantJoin) continue;
      if (items === base.items) items = [...base.items];
      items[at] = wantJoin ? { ...raw, button: "join" as const } : raw;
    }
  }

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (item.kind !== "doc") continue;
    const comments = input.openComments(item.id);
    if ((item.openComments ?? 0) === comments) continue;
    if (items === base.items) items = [...base.items];
    if (comments > 0) items[index] = { ...item, openComments: comments };
    else {
      const { openComments: _, ...rest } = item;
      items[index] = rest;
    }
  }

  if (shifted || activeReplaced) {
    items = base.linkRenames(disambiguateDocTitles(items));
  }

  let ownDoc: StatusDoc | undefined;
  if (openPath !== null) {
    const at = shifted ? items.findIndex((one) => one.kind === "doc" && one.id === openPath) : base.docIndexById.get(openPath);
    ownDoc = at !== undefined && at >= 0 ? (items[at] as StatusDoc) : undefined;
    const waiting = ownDoc === undefined && base.movedAhead.has(openPath) ? base.rowByPath.get(openPath) : undefined;
    if (waiting) ownDoc = base.drawDoc(openPath, base.fromChange(waiting, active?.behind), activeHold);
  }

  const accessLost = state.phase === "offline" && input.accessLost === true;
  const offline = state.phase === "offline" && !accessLost;
  const githubLost = offline ? input.githubLost : undefined;
  const waitingForDrafts = state.phase === "loading" || state.phase === "signed-out" || (state.phase === "ready" && input.draftsKnown === false);
  const unreachable = state.phase === "ready" && input.groupsUnreachable === true;
  const built = active && !waitingForDrafts ? pinnedOf(input, active, activeHold, ownDoc, base.rowByPath, base.groupByPath, base.groupItemByPath, base.factsOf, units.rows, base.isPublishedChanged, base.repoNames) : null;
  const repo = input.repo?.trim() ?? "";
  const pinned = built && active?.leftOutFrom !== undefined ? leftOutPinned(built.pinned, active.leftOutFrom, repo) : built && behindPinned(built.pinned, base.folds, input);
  const holdPill = input.holdFallbackPill === true && built?.fallbackWord === true && pinned?.leftOut === undefined;
  const scope = !repo ? undefined : openPath !== null && pathKind(openPath) === "board" ? ({ kind: "board" } as const) : ({ kind: "repo", repo } as const);
  const doing = doingOf(state, input.acting, items, openPath);
  const publishQuota = statusPublishQuotaOf(input);
  const model: StatusPanelModel = {
    ...(state.phase === "loading" || state.phase === "signed-out" || waitingForDrafts ? { loading: true } : {}),
    ...(offline ? { offline: true } : {}),
    ...(accessLost ? { accessLost: ACCESS_LOST_WORDS } : {}),
    ...(githubLost ? { githubLost } : {}),
    ...((offline || accessLost) && items.length === 0 && !pinned ? { loadFailed: true } : {}),
    ...(state.busy ? { busy: true } : {}),
    ...(doing ? { doing } : {}),
    operations: state.operations,
    ...(input.failed ? { failed: true } : {}),
    ...(input.copyProgress ? { copying: input.copyProgress } : {}),
    ...(base.countsIncomplete || unreachable ? { countsIncomplete: true } : {}),
    ...(unreachable ? { unreachable: true } : {}),
    ...(state.groupsLocked ? { grouping: { reason: GROUP_PRO_ONLY.reason, link: { label: GROUP_PRO_ONLY.upgrade, href: input.plansUrl } } } : {}),
    ...(!state.groupsOn && !state.groupsLocked ? { groupsOff: true } : {}),
    ...(publishQuota ? { publishQuota } : {}),
    ...(input.readOnly ? { readOnly: true } : {}),
    ...(scope ? { scope } : {}),
    ...(pinned ? { pinned } : {}),
    items,
    ...(base.folds.length > 0 ? { folds: base.folds } : {}),
    foldsAboveTeammates: true,
    checked: input.checked,
    ...(input.reviewers.length > 0 ? { reviewers: input.reviewers } : {}),
    ...(input.notice ? { notice: input.notice } : {}),
    ...(input.githubStatus ? { githubStatus: input.githubStatus } : {}),
    ...(input.onChecked ? { onChecked: input.onChecked } : {}),
    onAction: input.onAction,
  };
  return { model, units, ...(holdPill ? { holdPill } : {}) };
}

export function panelModelOf(input: PanelInput): Built {
  const fallbackRepo = input.repo === undefined && input.active ? input.docFor(input.active.path)?.repo : undefined;
  return panelModelFromVault(vaultPanelOf(input), fallbackRepo ? { ...input, repo: fallbackRepo } : input);
}

function pinnedOf(
  input: ActivePanelInput,
  active: NonNullable<ActivePanelInput["active"]>,
  hold: string | null,
  own: StatusDoc | undefined,
  rowByPath: ReadonlyMap<string, ChangeRow>,
  groupByPath: ReadonlyMap<string, ChangeRow>,
  groupItemByPath: ReadonlyMap<string, StatusGroup>,
  factsOf: (number: number, pr?: PrInfo | null, path?: string, learnedPr?: PrInfo | null) => ReviewFacts | null,
  rows: ReadonlyMap<string, ChangeRow>,
  isPublishedChanged: (path: string) => boolean,
  repoNames: ReadonlyMap<string, string>,
): { pinned: StatusPinned; fallbackWord: boolean } {
  const { path, status } = active;
  const { state } = input;
  const row = rows.get(path) ?? rowByPath.get(path);
  const card = groupByPath.get(path);
  const groupItem = groupItemByPath.get(path);
  const memberRow = card?.group?.files.find((file) => file.path === path)?.row ?? null;
  const entry = row?.entry ?? null;
  const groupPrNumber = card?.group?.overview.prNumber ?? 0;
  const facts = entry
    ? factsOf(entry.prNumber, row?.light && !entry.isDraft ? null : row?.review?.pr, path, row?.review?.pr)
    : groupPrNumber > 0
      ? factsOf(groupPrNumber)
      : null;
  const groupPrBehind =
    card?.group !== undefined &&
    !card.group.overview.ending &&
    facts !== null &&
    facts.behind === true &&
    (facts.behindFiles === undefined || card.group.overview.paths.some((p) => facts.behindFiles!.includes(p)));
  const groupedBehind =
    card?.group !== undefined &&
    !card.group.overview.ending &&
    (groupPrBehind ||
      (memberRow !== null &&
        (active.behind === true || (card.group.overview.hold === "behind" && card.group.overview.holdPaths.includes(path)))));
  const submitted = (entry !== null || groupPrNumber > 0) && facts !== null && !facts.isDraft;
  const liveCapable = active.liveCapable !== false;
  const here = liveCapable ? hereOf(status) : [];
  const phase = liveCapable ? shownPhaseOf(status) : "local";
  const remoteDeleted = (status as { phase?: string } | null)?.phase === "deleted" || status?.why === "deleted" || input.isRemoteDeleted?.(path) === true;
  const remoteDeletedEdited = remoteDeleted && !input.readOnly && input.isRemoteDeletedEdited?.(path) === true;
  const liveDel = input.liveDeleteState?.(path) ?? null;
  const closingDelete = liveDel === "armed" || liveDel === "closing";
  const author = (card?.group ? (facts?.authorLogin ?? card.group.overview.authorLogin) : null) ?? entry?.authorLogin ?? facts?.authorLogin ?? null;
  const isMine = author === null || sameLogin(author, input.viewer);
  const groupMemberState: StatusPillState | undefined = groupItem
    ? groupItem.state === "out-of-date" && !groupedBehind
      ? groupItem.draft
        ? "draft"
        : groupItem.approved
          ? "ready"
          : "in-review"
      : groupItem.state
    : undefined;
  const prNumber = entry?.prNumber ?? groupPrNumber;
  const viewerRequestedChanges =
    facts !== null &&
    facts.state === "open" &&
    !facts.isDraft &&
    facts.reviewers.some((one) => one.state === "changes_requested" && sameLogin(one.login, input.viewer));
  const requestedList = facts?.requestedReviewers ?? entry?.requestedReviewers ?? [];
  const viewerInRequested = requestedList.some((login) => sameLogin(login, input.viewer));
  const viewerBlockedByOthers =
    (requestedList.length > 0 && !viewerInRequested) ||
    (hasChangesRequestedFacts(facts) && !viewerInRequested && !viewerRequestedChanges);
  const effectiveEntry = entry ?? (card?.group ? card.unit : null);
  const asksYouActive = effectiveEntry !== null && asksYouOf(effectiveEntry, facts, input.viewer);
  const canApprove =
    submitted &&
    facts?.state === "open" &&
    !isMine &&
    (viewerRequestedChanges || (!asksYouActive && !viewerBlockedByOthers));
  const comments = input.openComments(path);
  const saver = active.saver ?? row?.review?.saver ?? memberRow?.review?.saver ?? null;
  const paused = input.isPaused?.(path) === true || isOfflineHold(hold);
  const published = state.phase !== "loading" && state.phase !== "signed-out" && (input.isPublished ? input.isPublished(path) : true);
  const heldWithoutOwn = own === undefined && !state.choices.has(path) && !groupedBehind && hold !== null;
  const publishedHeld = heldWithoutOwn && !groupItem;
  const cleanPaused = paused && own === undefined && row === undefined && memberRow === null && !groupItem && published;
  const noChangesToShow = remoteDeleted || closingDelete || cleanPaused || (publishedHeld && row === undefined && memberRow === null && published);
  const choosing = status?.choosing === true;
  const resolvedState: StatusPillState = remoteDeleted || closingDelete
    ? "deleted"
    : choosing || state.choices.has(path)
      ? "changed-in-both"
      : paused
        ? "offline"
        : own?.state
          ? own.state
            : groupedBehind
              ? "out-of-date"
              : hold !== null
                ? "held"
                : groupMemberState
                  ? groupMemberState
                  : !published
                    ? saver?.state === "saved"
                      ? "draft"
                      : "edited"
                    : active.dirty === true
                      ? "edited"
                      : "published";
  const rawWarning = saver?.state === "waiting" ? saverWaitingLine(saver.reason, "note") : null;
  const suppressGenericWarning =
    rawWarning !== null &&
    rawWarning === saverWaitingLine(null, "note") &&
    (paused || phase === "offline" || (phase === "live" && resolvedState === "draft") || input.isPendingInboundRenameTarget?.(path) === true);
  const suppressBehindWarning = resolvedState === "changed-in-both" && saver?.state === "waiting" && saver.reason === "behind";
  const fallbackWord = !(remoteDeleted || closingDelete || choosing || state.choices.has(path) || paused || own?.state || groupedBehind || hold !== null || groupMemberState) && (resolvedState === "published" || resolvedState === "edited");
  const warning = suppressGenericWarning || suppressBehindWarning || input.isMovingRename?.(path) === true ? null : rawWarning;
  const outdated = active.outdated === true;
  const nameLine = hold === STATUS_HELD_REASONS.needsNewName && !paused ? (input.holdLine?.(path) ?? null) : null;
  const reason = nameLine !== null
    ? nameLine
    : closingDelete
    ? STATUS_HELD_REASONS.closingDraft
    : remoteDeleted
      ? undefined
      : paused && !state.choices.has(path)
        ? offlineCardReasonOf(hold, input.isDraftNewer?.(path) === true, isPublishedChanged(path))
        : (own?.reason ?? (heldWithoutOwn ? (classifyLocalHold(hold)?.reason ?? hold) : undefined));
  const hasLocalChanges =
    (!remoteDeleted || remoteDeletedEdited) && !closingDelete &&
    Boolean(own?.hasChanges || (memberRow !== null && !memberRow.unchanged) || (row !== undefined && !row.unchanged) || (!published && !groupItem) || active.dirty === true || remoteDeletedEdited);
  const hasDiscardTarget = (row !== undefined && !row.unchanged) || (memberRow !== null && !memberRow.unchanged) || remoteDeletedEdited;
  const isTeammate = own?.teammate === true || (own === undefined && groupItem?.teammate === true);
  const publishable = prNumber > 0 && mayPublish(resolvedState, author, input.viewer);
  const noDiscard = [row, memberRow].some((one) => one != null && input.theirsToDiscard?.(one));
  const canDiscard = !input.readOnly && (!remoteDeleted || remoteDeletedEdited) && !closingDelete && !isTeammate && !noDiscard && hasLocalChanges && hasDiscardTarget;
  const menu: PinnedMenuItem[] = canDiscard ? ["open-in-specgit", "copy-link", "discard"] : ["open-in-specgit", "copy-link"];
  const pinnedCheckValue =
    outdated || remoteDeleted || closingDelete || paused || state.choices.has(path)
      ? undefined
      : (own?.check ?? (!groupedBehind ? groupItem?.check : undefined));
  const emptyDraft = !outdated && !hasLocalChanges && !remoteDeleted && !closingDelete && !paused && !state.choices.has(path) && own?.reason === EMPTY_DRAFT_DETAIL;
  const nothingToSend = outdated || remoteDeleted || closingDelete || emptyDraft || (!publishable && ((own?.teammate && !own.hasChanges) || (own === undefined && groupItem?.teammate && memberRow === null)));
  const joinsByItself = phase === "local" && !paused && input.stay === true && input.joinsByItself?.(path) === true;
  const pluginAction: PluginLiveAction | undefined =
    phase === "joining" || joinsByItself || isUnsavableNameHold(hold)
      ? undefined
      : phase === "live"
        ? input.stay === false
          ? "disconnect"
          : "work-offline"
        : !input.stay
          ? paused
            ? "resume-sync"
            : undefined
          : paused
            ? "resume-sync"
            : "connect";
  const changesRequestedNotes = submitted && facts.state === "open" && !remoteDeleted && !closingDelete && !noChangesToShow ? changesRequestedNotesOf(facts, input.viewer, repoNames) : [];
  const localHeldStep = heldWithoutOwn && !paused ? classifyLocalHold(hold)?.button : undefined;
  const heldButton =
    own?.button === "resolve" || own?.button === "save-now" || own?.button === "resume-sync" || own?.button === "rename"
      ? own.button
      : localHeldStep === "resolve" || localHeldStep === "save-now" || localHeldStep === "resume-sync" || localHeldStep === "rename"
        ? localHeldStep
        : undefined;
  const pinnedStep: StatusPinned["step"] =
    !remoteDeleted && !closingDelete
      ? state.choices.has(path) || (!paused && own?.state === "changed-in-both")
        ? "choose"
        : heldButton
      : undefined;
  const pinned: StatusPinned = {
    id: path,
    ...cardNameOf(path, own),
    state: resolvedState,
    ...(own?.when ? { when: own.when } : {}),
    ...(own?.changed === undefined ? {} : { changed: own.changed }),
    people: own?.people ?? groupItem?.people ?? [],
    ...(own?.askAgain ? { askAgain: own.askAgain } : facts?.isDraft ? askAgainField(true, facts, facts.authorLogin ?? null, input.viewer) : {}),
    ...(own?.asksYou || (!own && groupItem?.asksYou) ? { asksYou: true } : {}),
    ...(own?.unassignedReview || (!own && groupItem?.unassignedReview) ? { unassignedReview: true } : {}),
    here,
    ...(liveCapable && phase === "live" && here.length > 0 ? { hereSaidAbove: true } : {}),
    ...(pinnedCheckValue ? { check: pinnedCheckValue } : {}),
    ...(publishedHeld || cleanPaused ? { lane: "none" as const } : own?.lane ? { lane: own.lane } : {}),
    ...(hasLocalChanges ? { hasChanges: true } : {}),
    ...(noChangesToShow ? { hideChanges: true } : {}),
    showChanges: input.showChanges,
    ...(submitted && facts?.state === "open" ? { reviewers: reviewerChips(facts) } : {}),
    ...(pinnedStep ? { step: pinnedStep } : {}),
    ...(own?.tipPeople ? { tipPeople: own.tipPeople } : groupItem?.tipPeople ? { tipPeople: groupItem.tipPeople } : {}),
    ...(card?.group ? { groupId: groupId(card.group.id), group: { name: card.group.overview.name, files: card.group.overview.paths.length } } : {}),
    hasReview: own?.hasReview ?? groupItem?.hasReview ?? false,
    ...(own?.draft || (!own && groupItem?.draft) || (groupedBehind && card?.group?.overview.isDraft) ? { draft: true } : {}),
    ...(own?.approved || (!own && groupItem?.approved) || isApprovedFacts(facts) ? { approved: true } : {}),
    ...(isTeammate ? { teammate: true } : {}),
    ...(nothingToSend ? { nothingToSend: true } : {}),
    ...(noDiscard ? { noDiscard } : emptyDraft && isMine && !isTeammate && !card ? { offerDiscard: true } : {}),
    ...(publishable && resolvedState !== "ready" ? { publishable } : {}), ...approvalOf({ publishable: publishable && resolvedState !== "ready", state: resolvedState, facts, policy: (row?.review?.pr ?? memberRow?.review?.pr)?.reviewPolicy, mine: isMine && submitted && !nothingToSend }),
    ...(!remoteDeleted && !closingDelete && canApprove ? { canApprove: true } : {}),
    ...(!remoteDeleted && !closingDelete && viewerRequestedChanges ? { viewerRequestedChanges: true } : {}),
    ...(submitted && facts && viewerAnswered(facts, input.viewer) ? { answered: true } : {}),
    ...(changesRequestedNotes.length > 0 ? { changesRequestedNotes } : {}),
    ...(comments > 0 ? { openComments: comments } : {}),
    ...(own?.autoPublish || (!own && groupItem?.autoPublish) ? { autoPublish: true } : {}),
    ...(reason ? { reason } : {}),
    ...(warning ? { warning } : {}),
    ...(own?.views ? { views: own.views } : {}),
    ...(input.sitePreview ? { site: sitePreviewSite(input.sitePreview) } : {}),
    menu,
    ...(remoteDeletedEdited
      ? {
          remoteDeleted: {
            line: STATUS_REMOTE_DELETED_COPY.line,
            keepCopy: STATUS_REMOTE_DELETED_COPY.keepCopy,
            moveToTrash: STATUS_REMOTE_DELETED_COPY.moveToTrash,
            ...(input.stayOn?.() === false ? { offlineAllowed: true } : {}),
          },
        }
      : {}),
    ...(liveCapable && !isUnsavableNameHold(hold) && !outdated && !choosing && !remoteDeleted && status?.why !== "full"
      ? {
          plugin: {
            connected: phase === "live" || phase === "joining" || joinsByItself,
            joining: phase === "joining" || joinsByItself,
            ...(pluginAction ? { action: pluginAction } : {}),
            ...(phase === "local" && (active.people ?? 0) > 0 ? { people: active.people! } : {}),
          },
        }
      : {}),
  };
  return { pinned, fallbackWord };
}
