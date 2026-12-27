import { POSSIBLE_MOVE_MS, PossibleMoves } from "./possible-moves";
import { ALL_SELECTED, applyPending, AskAgain, CHANGE_GRACE_MS, type ChangeSetEntry, type GroupOverview, type InFlightChange, type InFlightResponse, isGroupBranch, isSelected, mergeHoldingInFlight, type OperationHandle, OperationLedger, type OperationKind, type PendingChange, type PublishQuota, sameLogin, stillPending, expectArrival, forgetJoined, freshSelectionMemory, keepSelection, reviewSections, reviewStage, selectableUnits, selectAllKeys, selectionUnits, settleArrivals, type SavesTo, type SelectionMemory, withSelection, selectKeys, selectOnlyKey, type StatusGroup, statusUnits, unitKey } from "../shared/review-flow";
import { isHiddenPath, LISTED_FILE, repoOfPlaceKey } from "../mapping";
import type { GroupsRead, PresenceRead, ReviewStatus } from "../review/review-api";
import { Awareness, awareLayout, type AwareLine, type HeldDeletes, type NoteChoice, withChoice } from "./awareness";
import { type HashAlgorithm, hashAlgorithmOfOid, isGitOid } from "./blob-sha";
import { agreedOf, type CacheEntry, type FileCache } from "./cache";
import { unchangedHere } from "./unchanged-here";
import { matchesClosedDraftGuard, type DoomedDraftInfo, type DoomedDraftRef } from "./draft-lifecycle-store";

export type { AwareLine, NoteChoice };
export type { ChangeRow, ChangesDeps, ChangesPhase, ChangesSectionId, ChangesState, Doing, GroupInfo, Looked } from "./model-types";
import type { ChangeRow, ChangesDeps, ChangesState, Doing, Looked } from "./model-types";
import type { MirrorState } from "./mirror";
import type { StatusPerson, StatusRunning } from "../shared/status-panel";
import { specFromDoing } from "../status/op-wiring";

import { type BatchReview, draftOf, removalsByBranch, reviewFromInFlight, teammateReviews } from "./batch-reviews";
import type { Draft } from "../stay/draft-state";
import { carriedFrom, draftRenamedPaths, localRenameBaseOf, localRenamePreShaOf, LocalRenames, type LocalRenameEntry } from "./local-renames";
import { changeOf, type LocalChange, type LocalChangeKind, localChanges } from "./plan";
import type { CopyInFile, CopyInOptions } from "./copy-in";
import { isAttachmentPath, type NameProblem, pauseCauseOf, type PauseCause } from "../shared/review-flow";
import { isLeftOutKind, leftOutKinds, NOTHING_LEFT_OUT } from "./left-out";
import { settleSameness } from "./same-text";
import { writesOffWords } from "../review/words";
import { broughtIn, type Landed, rebasedOnto, type TheirReview, type VaultStates, vaultStates, withLanded } from "./vault-state";
import type { PrInfo, SaverStatus } from "../shared/review-flow";
import { type ReviewKey, reviewKey } from "./review-key";
import { isAnotherAuthor } from "./review-owner";
import { nameHoldOf, RenamedFromGithub } from "./name-hold";
import { isBlankUntitledContent, isLocalOnlyNew as checkLocalOnlyNew, isUntitledPath, repoLowerSet } from "./local-new";
import { RoomPool } from "../room/pool";
import { bindLookedInboundRename, draftReviewSnapshotOf, type DraftReviewSnapshot, filterDoomedFlightEntries, hasOtherWriterEntry, hasSoleViewerDraftEntry, inboundRetiredRef, isOpenDraftEntry, isSoleViewerDraftEntry, sanitizeDoomedReviewStatus, type LateRetiredClose } from "./draft-lifecycle";

const utf8Decoder = new TextDecoder("utf-8");

type Limited = { retryAfterMs?: number; by?: PauseCause };
type LimitCause = { by: PauseCause; checkedAt: number | null };
type MirrorLimit = { by?: PauseCause; checkedAt: number | null };
const mirrorLimitOf = (repo: MirrorState): MirrorLimit | null => {
  if (repo.kind === "rate_limited") return { by: repo.by, checkedAt: null };
  return repo.kind === "files" && repo.retryAfterMs !== undefined ? { by: repo.by, checkedAt: repo.checkedAt ?? null } : null;
};
const limitCauseOf = (limited: ReadonlyArray<{ by?: PauseCause } | null>, mirror: MirrorLimit | null = null): LimitCause => ({
  by: pauseCauseOf([...limited, mirror].flatMap((one) => (one === null ? [] : [one.by ?? "github"]))),
  checkedAt: mirror?.checkedAt ?? null,
});

const EMPTY_REMOVALS: ReadonlyMap<string, string | null> = new Map();

const PRESENCE_RETRY_MS = 2_000;
const PRESENCE_RETRY_MOST_MS = 30_000;

const ASK_AT_ONCE = 4;
const DETAILS_PER_REQUEST = 50;
export const LOOK_BUDGET = 40;
export const STATUS_TTL_MS = 30_000;
export const DETAIL_TTL_MS = 10 * 60_000;
export const LEARN_GRACE_MS = CHANGE_GRACE_MS;
const FILL_IN_MS = 1_000;
export const RETRY_AFTER_FAILED_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000, 30_000];
const MIN_RATE_LIMIT_MS = 5_000;
const MAX_RATE_LIMIT_MS = 60 * 60_000;
const DEFAULT_RATE_LIMIT_MS: readonly number[] = [60_000, 120_000, 240_000, 480_000, 900_000];
const RETRY_MS = 10_000;

export interface Landing {
  head: string;
  mainBlob?: string;
}

interface Watched {
  path: string;
  review: ReviewStatus | null;
  read: boolean;
  version: number;
  learnedAt: number | null;
}

interface Lookups {
  rows: Map<string, ChangeRow>;
  groupById: Map<string, ChangeRow>;
  groupByPath: Map<string, ChangeRow>;
}

interface StatusRecord {
  key: string;
  at: number;
  review: ReviewStatus | null;
  light?: boolean;
  withoutSaver?: boolean;
  draftSig?: string;
  mainSha?: string;
}

interface VerifyTarget {
  change: LocalChange;
  known: StatusRecord;
  pr: PrInfo;
  fallback: ReviewStatus | null;
  fromStale: boolean;
  downgraded?: boolean;
}

type Flight = { paths: NonNullable<GroupsRead["paths"]>; stale: boolean; unscanned?: number; overviews: ReadonlyMap<string, GroupOverview>; saves?: SavesTo; asOf?: number; names?: Readonly<Record<string, string>> };

function flightOf(groups: GroupsRead): Flight | null {
  return groups.kind !== "unknown" && groups.kind !== "rate_limited" && groups.paths ? { paths: groups.paths, stale: groups.stale === true, ...(groups.unscanned !== undefined ? { unscanned: groups.unscanned } : {}), overviews: new Map(groups.kind === "groups" ? Object.entries(groups.overviews) : []), ...(groups.saves ? { saves: groups.saves } : {}), ...(groups.asOf === undefined ? {} : { asOf: groups.asOf }), ...(groups.names ? { names: groups.names } : {}) } : null;
}

const nameOf =(path: string) => path.split("/").pop() ?? path;

const uncheckedUntilSent = (change: LocalChange): boolean => change.kind === "new" || (change.kind === "edited" && change.baseUnknown);
const startsUnsent = (row: ChangeRow): boolean => row.entry === null && uncheckedUntilSent(row.change);

export function entryFor(change: LocalChange, review: ReviewStatus | null, openComments = 0): ChangeSetEntry | null {
  const pr = review?.pr;
  if (!pr || pr.state === "merged" || pr.state === "closed") return null;
  const isDraft = pr.isDraft || pr.state === "draft";
  const stage = reviewStage({ isDraft, mergeableState: pr.mergeableState, autoMergeEnabled: pr.autoMergeEnabled });
  return {
    path: change.path,
    kind: "note",
    name: nameOf(change.path),
    prNumber: pr.number,
    prUrl: pr.url,
    isDraft,
    authorLogin: pr.authorLogin ?? null,
    stage,
    block: null,
    next: isDraft ? "submit" : stage === "conflicts" ? null : "publish",
    existsOnBase: change.kind !== "new",
    requestedReviewers: pr.requestedReviewers ?? [],
    openComments,
  };
}

export function draftEntry(change: LocalChange, theirs?: TheirReview): ChangeSetEntry {
  return { path: change.path, kind: "note", name: nameOf(change.path), prNumber: 0, prUrl: "", isDraft: true, authorLogin: theirs?.by ?? null, stage: "in_progress", block: null, next: change.kind === "deleted" ? "publish" : "submit", existsOnBase: change.kind !== "new", requestedReviewers: [], openComments: 0 };
}

export class ChangesModel {
  private current: ChangesState = {
    phase: "loading",
    rows: [],
    set: { entries: [], dependencies: [], stage: null },
    sections: [],
    groupsOn: false,
    groupsLocked: false,
    groups: [],
    loose: [],
    units: { groups: [], loose: [] },
    selection: ALL_SELECTED,
    selected: [],
    published: [],
    busy: false,
    doing: null,
    operations: [],
    missing: 0,
    hidden: 0,
    leftOut: NOTHING_LEFT_OUT,
    copying: null,
    aware: null,
    changedHere: [],
    progressRows: new Map(),
    line: null,
    choices: new Map(),
    heldDeletes: null,
    retryAfterMs: null,
    rateLimitedUntil: null,
  };
  private readonly awareness = new Awareness(() => this.now());
  private presenceRetry: number | null = null;
  private presenceFailures = 0;
  private presenceGen = 0;
  private lastViewer: string | null = null;
  private theirs: ReadonlyMap<string, TheirReview> | undefined;
  private notHere: CopyInFile[] = [];
  private notHereSkipped: string[] = [];
  private commit: string | null = null;
  private otherFiles: string[] = [];
  private otherAttachments = new Map<string, string>();
  private readonly unsure = new Map<string, number>();
  private readonly notBase = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly overlay = new Map<string, { sha: string | null; before: string | null;  sent: string | null }>();
  private readonly statuses = new Map<string, StatusRecord>();
  private pending: PendingChange[] = [];
  private denied = false;
  private lost = false;
  private cutOff = false;
  catchUpOff(repo: string, hasReview: boolean): string | null {
    return writesOffWords(this.offline(), this.denied && hasReview, repo, this.accessLost(), this.githubLost());
  }

  private quota: PublishQuota | null = null;
  private flight: Flight | null = null;
  private held: Flight | null = null;
  private groupsFailed = false;
  private draftsChecked = false;
  private levelAt: number | null = null;
  private attachmentShas: ReadonlyMap<string, string> | null = null;
  private readonly learnedAt = new Map<string, number>();
  private readonly behindCleared = new Map<string, { at: number; epoch: number }>();
  private memory: SelectionMemory = freshSelectionMemory();
  private readonly fromCheckedGroup = new Map<string, LocalChangeKind>();
  private groupsRead: { on: boolean; locked: boolean; overviews: Record<string, GroupOverview> } = { on: false, locked: false, overviews: {} };
  private place: string | null = null;
  private watched: Watched | null = null;
  private timer: number | null = null;
  private timerDue = 0;
  private readonly asking = new AskAgain();
  private readonly unreadAsking = new AskAgain();
  private disposed = false;
  private failedLooks = 0;
  private rateLimitedLooks = 0;
  private groupsLimitedUntil = 0;
  private detailsLimitedUntil = 0;
  private groupsLimitedBy: PauseCause = "github";
  private detailsLimitedBy: PauseCause = "github";
  private refreshing: Promise<void> | null = null;
  private readonly landedWhileLooking = new Map<string, Landed>();
  private again: { scheduled: boolean; fresh: boolean } | null = null;
  private reading: AbortController | null = null;
  private scanGen = 0;
  private readonly lookListeners = new Set<(looked: Looked | null) => void>();
  private readonly firstLookListeners = new Set<(looked: Looked) => void>();
  private readonly draftListeners = new Set<(prNumber: number, isDraft: boolean, requestedReviewers?: readonly string[]) => void>();
  private looked: { rows: ChangeRow[]; groups: ChangeRow[]; maps: Lookups } | null = null;
  private states: VaultStates | null = null;
  private repoFiles: ReadonlyMap<string, string> | null = null;
  private readonly possibleMoves = new PossibleMoves();
  private readonly localRenames = new LocalRenames();
  private rawFlight: ReturnType<typeof flightOf> = null;
  private cachedVisibleFlight: { raw: ReturnType<typeof flightOf>; stamp: string; value: ReturnType<typeof flightOf> } | null = null;
  private readonly lateRetiredCloses = new Map<string, DoomedDraftRef>();
  private readonly savingDraftPaths = new Set<string>();
  private readonly discardingPaths = new Set<string>();
  private readonly liveSeenPaths = new Set<string>();
  private presentFiles = new Set<string>();
  private stayOnCheck: (() => boolean) | null = null;
  private onLocalCreateListener: ((path: string, fromRename?: boolean) => boolean | void) | null = null;
  private onLocalRenameListener: ((oldPath: string, newPath: string) => void) | null = null;
  private onLocalMoveListener: ((oldPath: string, newPath: string, facts: { live: boolean; draft: boolean }) => void) | null = null;
  private isRestoringUndoCheck: ((path: string) => boolean) | null = null;
  readonly operations = new OperationLedger();
  private legacyBusyHandle: OperationHandle | null = null;
  private readonly stopOps: () => void;
  private algo: HashAlgorithm;

  constructor(private readonly deps: ChangesDeps) {
    this.algo = deps.mirror.knownHashAlgorithm?.() ?? deps.cache.hashAlgorithm?.() ?? deps.mirror.hashAlgorithm?.() ?? "sha1";
    this.stopOps = this.operations.subscribe(() => this.syncOperations());
  }

  hashAlgorithm(): HashAlgorithm {
    if (this.place !== null && (this.deps.place?.() ?? "") !== this.place) {
      return this.deps.mirror.knownHashAlgorithm?.() ?? this.deps.cache.hashAlgorithm?.() ?? this.deps.mirror.hashAlgorithm?.() ?? "sha1";
    }
    return this.algo;
  }

  private syncHashAlgorithm(next: HashAlgorithm): boolean {
    const prev = this.algo;
    this.algo = next;
    const cacheChanged = this.deps.cache.setHashAlgorithm?.(next) ?? false;
    if (prev !== next || cacheChanged) this.deps.onHashAlgorithm?.(next);
    return cacheChanged || prev !== next;
  }

  dispose(): void {
    this.disposed = true;
    this.stopOps();
    this.presenceGen += 1;
    this.watched = null;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (this.presenceRetry !== null) window.clearTimeout(this.presenceRetry);
    this.presenceRetry = null;
    this.listeners.clear();
    this.lookListeners.clear();
    this.firstLookListeners.clear();
    this.draftListeners.clear();
  }

  private cancelLookTimer(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  private lookLater(ms: number): void {
    if (this.disposed) return;
    const due = Date.now() + ms;
    if (this.timer !== null) {
      if (due >= this.timerDue) return;
      window.clearTimeout(this.timer);
    }
    this.timerDue = due;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.lookAgain(true);
    }, ms);
  }

  state(): ChangesState { return this.current; }
  scanGeneration(): number { return this.scanGen; }

  onLooked(listener: (looked: Looked | null) => void): () => void {
    this.lookListeners.add(listener);
    return () => this.lookListeners.delete(listener);
  }

  beforeTold(listener: (looked: Looked) => void): () => void {
    this.firstLookListeners.add(listener);
    return () => this.firstLookListeners.delete(listener);
  }

  onDraftMoved(listener: (prNumber: number, isDraft: boolean, requestedReviewers?: readonly string[]) => void): () => void {
    this.draftListeners.add(listener);
    return () => this.draftListeners.delete(listener);
  }

  private emitDraftMoved(prNumber: number, isDraft: boolean, requestedReviewers?: readonly string[]): void { this.draftListeners.forEach((listener) => listener(prNumber, isDraft, requestedReviewers)); }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private pendingApplied(flight: Flight | null): InFlightResponse {
    const answer: InFlightResponse = {
      base: "",
      paths: flight?.paths ?? {},
      ...(flight === null ? { pathsKnown: false as const } : {}),
      ...(flight?.saves ? { saves: flight.saves } : {}),
      ...(flight?.names ? { names: flight.names } : {}), ...(this.groupsRead.on ? { groups: this.groupsRead.overviews } : {}),
    };
    this.pending = stillPending(answer, this.pending, this.now());
    return applyPending(answer, this.pending);
  }

  private toVaultOverviews(shown: Record<string, GroupOverview> | undefined): Record<string, GroupOverview> | undefined {
    if (!this.groupsRead.on) return undefined;
    const vault = (path: string): string => this.deps.vaultPath?.(path) ?? path;
    return Object.fromEntries(
      Object.entries(shown ?? {}).map(([branch, one]) => {
        const paths = one.paths.map(vault);
        const missing = paths.filter((path) => !this.vaultHas(path));
        return [branch, { ...one, paths, holdPaths: one.holdPaths.map(vault), ...(one.conflictPaths ? { conflictPaths: one.conflictPaths.map(vault) } : {}), ...(missing.length > 0 ? { notInVault: missing } : {}) }];
      }),
    );
  }

  private vaultOverviews(): Record<string, GroupOverview> | undefined {
    if (!this.groupsRead.on) return undefined;
    return this.toVaultOverviews(this.pendingApplied(this.visibleFlight()).groups);
  }

  private groupRow(group: StatusGroup, byPath: ReadonlyMap<string, ChangeRow>): ChangeRow | null {
    const files = group.files.map((file) => ({ path: file.path, row: byPath.get(file.path) ?? null }));
    const members = files.flatMap((file) => (file.row ? [file.row] : []));
    const ask = members.find((row) => row.change.kind !== "deleted") ?? members[0];
    const path = group.overview.paths[0];
    const doc = ask?.doc ?? (path === undefined ? null : this.deps.documentFor(path));
    if (!doc || path === undefined) return null;
    const change = ask?.change ?? { kind: "edited" as const, path, sha: "", repoSha: null, mainMoved: false, baseUnknown: true, base: null };
    return { change, doc, review: ask?.review ?? null, entry: group.entry, unit: group.entry, group: { id: group.overview.id, overview: group.overview, held: group.held, files, members } };
  }

  private set(patch: Partial<ChangesState>, tell = true): void {
    const next = { ...this.current, ...patch };
    const byPath = new Map(next.rows.map((row) => [row.change.path, row]));
    const allUnits = statusUnits(next.rows.map((row) => row.unit), this.vaultOverviews());
    const groups = allUnits.groups.flatMap((group) => this.groupRow(group, byPath) ?? []);
    const loose = allUnits.loose.flatMap((entry) => byPath.get(entry.path) ?? []);
    const viewer = this.deps.viewerLogin?.() ?? null;
    const aware = this.awareness.state({ viewer, flight: this.visibleFlight(), vaultPath: (path) => this.deps.vaultPath?.(path) ?? path, documentFor: (path) => this.deps.documentFor(path) }, next.aware);
    const layout = awareLayout({ aware, loose, units: allUnits, line: next.line, live: (path) => this.deps.isLive?.(path) === true });
    const { units } = layout;
    this.settleLeftGroup(units.loose, byPath);
    this.memory = keepSelection(
      withSelection(this.memory, next.selection),
      selectionUnits(units, (entry) => {
        const row = byPath.get(entry.path);
        return row !== undefined && (row.change.kind === "deleted" || (startsUnsent(row) && !this.fromCheckedGroup.has(row.change.path)));
      }),
      viewer,
      Date.now(),
    );
    next.selection = this.memory.selection;
    const byKey = new Map([...loose, ...groups].map((row) => [unitKey(row.unit), row]));
    next.selected = selectableUnits(units)
      .filter((unit) => isSelected(next.selection, unitKey(unit)))
      .flatMap((unit) => byKey.get(unitKey(unit)) ?? []);
    next.set = { entries: next.rows.flatMap((row) => (row.entry ? [row.entry] : [])), dependencies: [], stage: null };
    const reviewed = reviewSections({ entries: loose.flatMap((row) => (row.entry ? [row.entry] : [])), dependencies: [], stage: null }, []).map(({ section, rows }) => ({ section, rows: rows.map(({ entry }) => byPath.get(entry.path)!) }));
    const unsent = loose.filter((row) => !row.entry);
    const published = next.published.filter((row) => !byPath.has(row.change.path));
    next.sections = [...(unsent.length ? [{ section: "changed" as const, rows: unsent }] : []), ...reviewed, ...(published.length ? [{ section: "published" as const, rows: published }] : [])];
    next.aware = aware;
    next.changedHere = layout.changedHere;
    next.progressRows = layout.progressRows;
    next.line = layout.line;
    next.groupsOn = this.groupsRead.on;
    next.groupsLocked = this.groupsRead.locked;
    next.groups = groups;
    next.loose = loose;
    next.units = units;
    this.current = next;
    if (tell) this.tellSubscribers();
  }

  private tellSubscribers(): void {
    this.listeners.forEach((listener) => listener());
  }

  private askPresence(): (() => Promise<PresenceRead>) | undefined {
    const { deps } = this;
    return deps.presence ? () => deps.presence!() : undefined;
  }

  async refreshPresence(again = false): Promise<void> {
    if (!this.deps.presence || this.disposed || !this.deps.signedIn()) return;
    if (again) this.awareness.forgetOff();
    const place = this.deps.place?.() ?? "";
    const read = await this.awareness.read(this.askPresence(), true);
    if (this.disposed || (this.deps.place?.() ?? "") !== place) return;
    if (read.kind === "unknown") return this.retryPresence();
    this.presenceFailures = 0;
    if (this.presenceRetry !== null) window.clearTimeout(this.presenceRetry);
    this.presenceRetry = null;
    if (this.awareness.heard(read)) this.set({});
  }

  private random(): number {
    return Math.min(Math.max(this.deps.random?.() ?? Math.random(), 0), 1);
  }

  private jitterRetry(ms: number): number {
    if (ms <= 0) return ms;
    return Math.max(1, Math.round(ms * (0.8 + this.random() * 0.4)));
  }

  private jitterRateLimit(base: number): number {
    const spread = Math.min(Math.round(base * 0.2), 15_000);
    return Math.min(MAX_RATE_LIMIT_MS, base + Math.round(this.random() * spread));
  }

  private retryPresence(): void {
    if (this.disposed || this.presenceRetry !== null) return;
    const wait = this.jitterRetry(Math.min(PRESENCE_RETRY_MS * 2 ** this.presenceFailures, PRESENCE_RETRY_MOST_MS));
    this.presenceFailures += 1;
    this.presenceRetry = window.setTimeout(() => {
      this.presenceRetry = null;
      void this.refreshPresence();
    }, wait);
  }

  private enterRateLimit(retryAfterMs?: number | null, patch: Partial<ChangesState> = {}, bucket?: "groups" | "details", cause: LimitCause = limitCauseOf([])): number {
    const now = this.now();
    const activeUntil =
      bucket === "groups" ? this.groupsLimitedUntil : bucket === "details" ? this.detailsLimitedUntil : 0;
    const alreadyLimited = activeUntil > now;
    const fallback = DEFAULT_RATE_LIMIT_MS[Math.min(this.rateLimitedLooks, DEFAULT_RATE_LIMIT_MS.length - 1)] ?? 60_000;
    const base = retryAfterMs != null ? Math.min(Math.max(retryAfterMs, MIN_RATE_LIMIT_MS), MAX_RATE_LIMIT_MS) : fallback;
    const wait = alreadyLimited ? Math.max(activeUntil - now, retryAfterMs ?? 0) : this.jitterRateLimit(base);
    const until = alreadyLimited ? Math.max(activeUntil, now + wait) : now + wait;
    if (bucket === "groups") this.groupsLimitedUntil = Math.max(this.groupsLimitedUntil, until);
    else if (bucket === "details") this.detailsLimitedUntil = Math.max(this.detailsLimitedUntil, until);
    const effectiveUntil = Math.max(
      until,
      bucket === "groups" ? this.groupsLimitedUntil : bucket === "details" ? this.detailsLimitedUntil : 0,
    );
    const effectiveWait = Math.max(wait, effectiveUntil - now);
    if (!alreadyLimited) this.rateLimitedLooks += 1;
    this.cancelLookTimer();
    this.lookLater(effectiveWait);
    this.set({ ...patch, phase: "rate-limited", retryAfterMs: effectiveWait, rateLimitedUntil: effectiveUntil, limitedBy: cause.by, limitedCheckedAt: cause.checkedAt });
    return effectiveWait;
  }

  private kickPresence(place: string): void {
    const ask = this.askPresence();
    if (!ask) return;
    const gen = this.presenceGen;
    void this.awareness
      .read(ask)
      .then((presence) => {
        if (this.disposed || this.presenceGen !== gen || !this.deps.signedIn() || (this.deps.place?.() ?? "") !== place) return;
        const changed = this.awareness.heard(presence);
        if (presence.kind === "unknown") {
          this.retryPresence();
          return;
        }
        this.presenceFailures = 0;
        if (this.presenceRetry !== null) {
          window.clearTimeout(this.presenceRetry);
          this.presenceRetry = null;
        }
        if (changed && this.awareness.hasFiles()) this.set({});
      })
      .catch(() => undefined);
  }

  private async readGroups(fresh = false, signal?: AbortSignal): Promise<GroupsRead> {
    if (!this.deps.groups) return { kind: "off" };
    const remaining = this.groupsLimitedUntil - this.now();
    if (remaining > 0) return { kind: "rate_limited", retryAfterMs: remaining, by: this.groupsLimitedBy };
    this.groupsLimitedUntil = 0;
    const repo = repoOfPlaceKey(this.deps.place?.() ?? "");
    const read = await this.deps.groups(fresh || signal !== undefined ? { ...(fresh ? { fresh: true } : {}), ...(signal === undefined ? {} : { signal }) } : undefined);
    if (read.kind === "rate_limited") this.groupsLimitedBy = read.by ?? "github";
    if (read.branch !== undefined) await this.deps.learnBranch?.(repo, read.branch);
    return read;
  }

  private readFlight(groups: GroupsRead): Flight | null {
    const raw = flightOf(groups);
    this.rawFlight = raw;
    this.deps.cache.lifecycle.noteListAsOf(raw?.asOf);
    const closedGuards = this.deps.cache.lifecycle.closedGuards();
    if (!raw || closedGuards.size === 0) return raw;
    let nextPaths: NonNullable<GroupsRead["paths"]> | null = null;
    for (const [vaultPath, closed] of closedGuards) {
      const repoPath = this.deps.documentFor(vaultPath)?.path ?? vaultPath;
      const entries = raw.paths[repoPath];
      if (!entries) continue;
      const filtered = entries.filter((one) => !matchesClosedDraftGuard(closed, one));
      if (filtered.length === entries.length) continue;
      nextPaths ??= { ...raw.paths };
      if (filtered.length > 0) nextPaths[repoPath] = filtered;
      else delete nextPaths[repoPath];
    }
    return nextPaths ? { ...raw, paths: nextPaths } : raw;
  }

  private holding = false;

  private keepFuller(next: Flight | null): Flight | null {
    const prev = this.flight;
    if (!next || !prev) {
      this.holding = false;
      return next;
    }
    if ((next.unscanned ?? 0) === 0 && this.levelAt !== null && this.now() - this.levelAt >= DETAIL_TTL_MS) {
      this.holding = false;
      return next;
    }
    const asResponse =(one: Flight): InFlightResponse => ({ base: "", paths: one.paths, ...(one.names ? { names: one.names } : {}), groups: Object.fromEntries(one.overviews), stale: one.stale, ...(one.unscanned === undefined ? {} : { unscanned: one.unscanned }) });
    const { merged, holding } = mergeHoldingInFlight(asResponse(prev), asResponse(next));
    this.holding = holding;
    if (!holding) return next;
    return { ...next, paths: merged.paths, ...(merged.names ? { names: merged.names } : {}), overviews: new Map(Object.entries(merged.groups ?? {})) };
  }

  async checkNow(about: { added?: number } = {}): Promise<void> {
    if (this.disposed || !this.deps.signedIn() || this.awareness.asleep()) return;
    if (this.current.phase === "rate-limited" && this.now() < (this.current.rateLimitedUntil ?? 0)) return;
    const place = this.deps.place?.() ?? "";
    this.kickPresence(place);
    const groups = await this.readGroups();
    if (this.disposed || (this.deps.place?.() ?? "") !== place) return;
    if (groups.kind === "rate_limited") {
      this.enterRateLimit(groups.retryAfterMs, {}, "groups", limitCauseOf([groups]));
      return;
    }
    const flight = this.keepFuller(this.readFlight(groups));
    if (flight) {
      this.flight = flight;
      this.draftsChecked = true;
    }
    const visible = this.visibleFlight();
    if (!visible || !this.awareness.hasFiles()) return;
    const viewer = this.deps.viewerLogin?.() ?? null;
    const aware = this.awareness.state({ viewer, flight: visible, vaultPath: (path) => this.deps.vaultPath?.(path) ?? path, documentFor: (path) => this.deps.documentFor(path) }, this.current.aware);
    if (aware === null) return this.set({ line: null });
    if (about.added !== undefined && about.added > 0) this.set({ line: { added: about.added } });
  }

  offerChoice(path: string, choice: NoteChoice | null): void {
    const next = withChoice(this.current.choices, path, choice);
    if (next !== null) this.set({ choices: next });
  }

  onResolved(listener: (path: string, landing: Landing) => void): () => void {
    this.resolvedListeners.add(listener);
    return () => this.resolvedListeners.delete(listener);
  }

  resolved(path: string, landing?: { head?: string; mainBlob?: string }): void {
    const { changed, nextRows } = this.clearBehindSaver(path);
    if (landing?.head) this.resolvedListeners.forEach((listener) => listener(path, { head: landing.head!, ...(landing.mainBlob === undefined ? {} : { mainBlob: landing.mainBlob }) }));
    const hadChoice = this.current.choices.has(path);
    this.offerChoice(path, null);
    if (nextRows !== null) this.set({ rows: nextRows });
    else if (changed && !hadChoice) this.redraw();
  }

  private clearBehindSaver(path: string): { changed: boolean; nextRows: ChangeRow[] | null } {
    const prevEpoch = this.behindCleared.get(path)?.epoch ?? 0;
    this.behindCleared.set(path, { at: this.now(), epoch: prevEpoch + 1 });
    const dropSaver = (review: ReviewStatus): ReviewStatus => {
      const { saver: _drop, ...rest } = review;
      return rest;
    };
    let changed = false;
    const known = this.statuses.get(path);
    if (known?.review?.saver?.state === "waiting" && known.review.saver.reason === "behind") {
      this.statuses.set(path, { ...known, review: dropSaver(known.review) });
      changed = true;
    }
    if (this.watched?.path === path && this.watched.review?.saver?.state === "waiting" && this.watched.review.saver.reason === "behind") {
      this.watched.review = dropSaver(this.watched.review);
      changed = true;
    }
    let nextRows: ChangeRow[] | null = null;
    if (this.current.rows.some((row) => row.change.path === path && row.review?.saver?.state === "waiting" && row.review.saver.reason === "behind")) {
      nextRows = this.current.rows.map((row) =>
        row.change.path === path && row.review?.saver?.state === "waiting" && row.review.saver.reason === "behind" && row.review
          ? { ...row, review: dropSaver(row.review) }
          : row,
      );
      changed = true;
    }
    return { changed, nextRows };
  }

  private sanitizeBehindSaver(path: string, review: ReviewStatus, pollEpoch: number): ReviewStatus {
    if (review.saver?.state !== "waiting" || review.saver.reason !== "behind") return review;
    const cleared = this.behindCleared.get(path);
    if (cleared === undefined) return review;
    if (pollEpoch !== cleared.epoch || (review.saver.at ?? 0) <= cleared.at) {
      const { saver: _drop, ...rest } = review;
      return rest;
    }
    return review;
  }

  private setStatus(path: string, entry: StatusRecord, pollEpoch?: number): void {
    const epoch = pollEpoch ?? (this.behindCleared.get(path)?.epoch ?? 0);
    const review = entry.review ? this.sanitizeBehindSaver(path, entry.review, epoch) : entry.review;
    this.statuses.set(path, review === entry.review ? entry : { ...entry, review });
  }

  holdDeletes(offer: HeldDeletes | null): void {
    this.set({ heldDeletes: offer });
  }

  private readonly resolvedListeners = new Set<(path: string, landing: Landing) => void>();
  private readonly told = new Map<string, Map<string, readonly string[]>>();

  attachmentTold(path: string, words: readonly string[], source: "send" | "bring" = "send"): void {
    const sources = this.told.get(path) ?? new Map<string, readonly string[]>();
    if ((sources.get(source) ?? []).join("\n") === words.join("\n")) return;
    if (words.length === 0) sources.delete(source);
    else sources.set(source, words);
    if (sources.size === 0) this.told.delete(path);
    else this.told.set(path, sources);
    this.redraw();
  }

  private toldOf(path: string): string[] {
    return [...new Set([...(this.told.get(path)?.values() ?? [])].flat())];
  }

  redraw(): void {
    this.tellSubscribers();
  }

  closeLine(): void {
    if (this.current.line !== null) this.set({ line: null });
    else this.set({});
  }

  private readonly learned = new Set<string>();

  private runningKindOf(kind: OperationKind): StatusRunning | undefined {
    switch (kind) {
      case "submit":
      case "approve":
      case "publish":
      case "propose":
        return kind;
      case "save":
        return "save-held";
      default:
        return undefined;
    }
  }

  private syncOperations(): void {
    if (this.disposed) return;
    const ops = this.operations.snapshot();
    const busy = ops.some((op) => op.scope !== "action" && op.phase !== "confirming" && op.source !== "system");
    const activeDoing = ops.find((op) => op.phase !== "confirming" && op.label !== undefined);
    const kind = activeDoing ? this.runningKindOf(activeDoing.kind) : undefined;
    const doing: Doing | null = activeDoing
      ? {
          words: activeDoing.label!,
          paths: activeDoing.entities.filter((entity) => !entity.startsWith("g:")),
          ...(kind !== undefined ? { kind } : {}),
        }
      : null;
    const ended = this.current.busy && !busy;
    if (ended) {
      for (const [path, known] of this.statuses) if (!this.learned.has(path)) known.at = 0;
      this.learned.clear();
    }
    this.set({ operations: ops, busy, doing });
    if (ended && this.watched && !this.watched.read) void this.readWatched(true);
  }

  setBusy(busy: false): void;
  setBusy(busy: true, doing: NonNullable<ChangesState["doing"]>): void;
  setBusy(busy: boolean, doing: ChangesState["doing"] = null): void {
    if (busy && doing) {
      const prev = this.legacyBusyHandle;
      this.legacyBusyHandle = this.operations.registerExternal(specFromDoing(doing));
      prev?.finish();
      return;
    }
    const prev = this.legacyBusyHandle;
    this.legacyBusyHandle = null;
    prev?.finish();
  }

  learn(path: string, review: ReviewStatus): void {
    const pr = review.pr;
    if (pr && pr.number > 0 && (pr.state === "open" || pr.state === "draft")) {
      this.deps.cache.lifecycle.onLearnedOpenPr(path, pr.number);
      this.emitDraftMoved(pr.number, pr.isDraft || pr.state === "draft", pr.requestedReviewers);
    }
    const row = this.row(path);
    if (!row) {
      const watched = this.watched;
      if (watched?.path === path) {
        watched.review = review;
        watched.read = true;
        watched.version++;
        watched.learnedAt = this.now();
        this.tellSubscribers();
      }
      return;
    }
    const draftSig = this.draftSigOf(path, review.reviewBranch);
    this.setStatus(path, { key: this.keyOf(row.change), at: this.now(), review, mainSha: row.change.repoSha ?? "", ...(draftSig === undefined ? {} : { draftSig }) });
    this.learnedAt.set(path, this.now());
    this.learned.add(path);
    const next = this.rowOf(row.change);
    if (next) this.set({ rows: this.current.rows.map((one) => (one.change.path === path ? next : one)) });
  }

  private trimOverlappingDraft(one: PendingChange, next: Extract<InFlightChange, { kind: "draft" }>): PendingChange | null {
    if (one.change.kind !== "draft") return one;
    const earlier = one.change;
    const dropGroups = new Set(next.groupIds);
    const scopesOverlap =
      (!earlier.branches?.length || !next.branches?.length || earlier.branches.some((branch) => next.branches!.includes(branch))) &&
      (!earlier.prNumbers?.length || !next.prNumbers?.length || earlier.prNumbers.some((n) => next.prNumbers!.includes(n))) &&
      (!earlier.viewer || !next.viewer || sameLogin(earlier.viewer, next.viewer));
    const dropPaths = scopesOverlap ? new Set(next.paths) : new Set<string>();
    const groupIds = earlier.groupIds.filter((id) => !dropGroups.has(id));
    const paths = earlier.paths.filter((path) => !dropPaths.has(path));
    if (groupIds.length === 0 && paths.length === 0) return null;
    if (groupIds.length === earlier.groupIds.length && paths.length === earlier.paths.length) return one;
    const nextPrNumbers =
      earlier.prNumbers && next.prNumbers?.length
        ? earlier.prNumbers.filter((n) => !next.prNumbers!.includes(n))
        : earlier.prNumbers;
    return {
      ...one,
      change: {
        ...earlier,
        groupIds,
        paths,
        ...(nextPrNumbers && nextPrNumbers.length > 0 ? { prNumbers: nextPrNumbers } : {}),
      },
    };
  }

  change(change: InFlightChange): void {
    const kept =
      change.kind === "draft"
        ? this.pending.flatMap((one) => {
            const trimmed = this.trimOverlappingDraft(one, change);
            return trimmed ? [trimmed] : [];
          })
        : this.pending;
    this.pending = [...kept, { change, madeAt: this.now() }];
    if (change.kind === "draft") {
      for (const id of change.groupIds) {
        const prNumber = this.group(id)?.group?.overview.prNumber ?? Object.values(this.groupsRead.overviews).find((one) => one.id === id)?.prNumber;
        if (prNumber && prNumber > 0) this.emitDraftMoved(prNumber, change.isDraft);
      }
      for (const path of change.paths) {
        const prNumber = (this.row(this.vaultPathFor(path)) ?? this.row(path))?.entry?.prNumber;
        if (prNumber && prNumber > 0) this.emitDraftMoved(prNumber, change.isDraft);
      }
    }
    this.set({});
  }

  select(key: string, on: boolean): void {
    this.selectMany([key], on);
  }

  selectMany(keys: readonly string[], on: boolean): void {
    this.set({ selection: selectKeys(this.current.selection, keys, on) });
  }

  isSelected(key: string): boolean {
    return isSelected(this.current.selection, key);
  }

  selectAll(on: boolean): void {
    this.set({ selection: selectAllKeys(on) });
  }

  selectOnly(path: string): void {
    this.set({ selection: selectOnlyKey(path) });
  }

  leftGroup(paths: readonly string[], groupWasChecked: boolean): void {
    if (!groupWasChecked) return;
    for (const path of paths) {
      const row = this.row(path);
      if (row) this.fromCheckedGroup.set(path, row.change.kind);
    }
    this.set({ selection: selectKeys(this.current.selection, paths, true) });
  }

  private settleLeftGroup(loose: readonly ChangeSetEntry[], byPath: ReadonlyMap<string, ChangeRow>): void {
    if (this.fromCheckedGroup.size === 0) return;
    const shown = new Map(loose.map((entry) => [entry.path, entry]));
    const offered = new Set(this.memory.offered);
    for (const [path, kind] of [...this.fromCheckedGroup]) {
      const row = byPath.get(path);
      const entry = shown.get(path);
      const still = row !== undefined && row.change.kind === kind && uncheckedUntilSent(row.change);
      if (still && entry === undefined) continue;
      if (still && entry !== undefined && row.entry === null) offered.add(unitKey(entry));
      this.fromCheckedGroup.delete(path);
    }
    this.memory = { ...this.memory, offered };
  }

  arrive(key: string): void {
    this.memory = expectArrival(this.memory, key);
    this.set({ selection: selectKeys(this.current.selection, [key], true) });
  }

  joined(keys: readonly string[]): void {
    this.memory = forgetJoined(withSelection(this.memory, this.current.selection), keys);
    this.set({ selection: this.memory.selection });
  }

  private lookups(): Lookups {
    const { rows, groups } = this.current;
    if (this.looked?.rows === rows && this.looked.groups === groups) return this.looked.maps;
    const maps = { rows: new Map<string, ChangeRow>(), groupById: new Map<string, ChangeRow>(), groupByPath: new Map<string, ChangeRow>() };
    for (const row of rows) if (!maps.rows.has(row.change.path)) maps.rows.set(row.change.path, row);
    for (const group of groups) {
      if (!maps.groupById.has(group.group!.id)) maps.groupById.set(group.group!.id, group);
      for (const file of group.group!.files) if (!maps.groupByPath.has(file.path)) maps.groupByPath.set(file.path, group);
    }
    this.looked = { rows, groups, maps };
    return maps;
  }

  group(id: string): ChangeRow | undefined {
    return this.lookups().groupById.get(id);
  }

  groupOf(path: string): ChangeRow | undefined {
    return this.lookups().groupByPath.get(path);
  }

  remember(rows: readonly ChangeRow[]): void {
    this.cachedVisibleFlight = null;
    for (const row of rows) {
      this.localRenames.delete(row.change.path);
      const sent = this.deps.cache.get(row.change.path)?.sent ?? null;
      if (row.unchanged) {
        if (sent !== null) this.overlay.set(row.change.path, { sha: sent, before: this.repoFiles?.get(row.change.path) ?? null, sent });
        continue;
      }
      this.overlay.set(row.change.path, { sha: row.change.kind === "deleted" ? null : row.change.sha, before: row.change.repoSha, sent });
      if (row.change.from) {
        const fromBefore = this.repoFiles?.get(row.change.from) ?? this.deps.cache.deleted().find((gone) => gone.path === row.change.from)?.sha ?? row.change.sha;
        this.overlay.set(row.change.from, { sha: null, before: fromBefore, sent: null });
      }
    }
    const paths = new Set(rows.map((row) => row.change.path));
    this.set({ published: [...this.current.published.filter((row) => !paths.has(row.change.path)), ...rows.map((row) => ({ ...row, entry: null, review: null, unit: row.unit }))] });
  }

  expireReviews(only?: { branches: ReadonlySet<string>; prs: ReadonlySet<number> }): void {
    this.deps.review.invalidateDetails?.();
    for (const known of this.statuses.values()) {
      if (only === undefined || (known.review?.reviewBranch != null && only.branches.has(known.review.reviewBranch)) || (known.review?.pr != null && only.prs.has(known.review.pr.number))) known.at = 0;
    }
  }

  refresh(options?: { fresh?: boolean; restart?: boolean }): Promise<void> {
    return this.lookAgain(false, options?.fresh === true, options?.restart === true);
  }

  private lookAgain(scheduled: boolean, fresh = false, restart = false): Promise<void> {
    if (this.refreshing) {
      this.again = { scheduled: scheduled && (this.again?.scheduled ?? true), fresh: fresh || (this.again?.fresh ?? false) };
      return restart ? this.restartRead(this.refreshing) : this.refreshing;
    }
    this.refreshing = this.look(scheduled, fresh).finally(() => {
      this.refreshing = null;
      this.reading = null;
      const next = this.again;
      this.again = null;
      if (next) void this.lookAgain(next.scheduled, next.fresh);
    });
    return this.refreshing;
  }

  private restartRead(ending: Promise<void>): Promise<void> {
    if (this.reading === null) return ending;
    this.reading.abort();
    return ending.then(() => this.refreshing ?? undefined);
  }

  private async look(scheduled: boolean, fresh = false): Promise<void> {
    this.landedWhileLooking.clear();
    const place = this.deps.place?.() ?? "";
    if (this.disposed) return;
    if (!scheduled) {
      this.asking.reset();
      this.unreadAsking.reset();
    }
    if (this.place !== null && this.place !== place) {
      this.overlay.clear();
      this.statuses.clear();
      this.learnedAt.clear();
      this.behindCleared.clear();
      this.deps.cache.lifecycle.clearTransient();
      this.cachedVisibleFlight = null;
      this.liveSeenPaths.clear();
      this.presentFiles.clear(); this.localRenames.clear();
      this.discardingPaths.clear();
      this.flight = null;
      this.held = null;
      this.rawFlight = null;
      this.groupsFailed = false;
      this.draftsChecked = false;
      this.levelAt = null;
      this.denied = false;
      this.lost = false;
      this.cutOff = false;
      this.quota = null;
      this.pending = [];
      this.memory = freshSelectionMemory();
      this.fromCheckedGroup.clear();
      this.groupsRead = { on: false, locked: false, overviews: {} };
      this.notHere = [];
      this.notHereSkipped = [];
      this.states = null;
      this.repoFiles = null;
      this.theirs = undefined;
      this.awareness.reset();
      this.presenceGen += 1;
      if (this.presenceRetry !== null) {
        window.clearTimeout(this.presenceRetry);
        this.presenceRetry = null;
      }
      this.watched = null;
      this.commit = null;
      this.algo = this.deps.mirror.knownHashAlgorithm?.() ?? this.deps.cache.hashAlgorithm?.() ?? this.deps.mirror.hashAlgorithm?.() ?? "sha1";
      this.otherFiles = [];
      this.otherAttachments = new Map();
      this.rateLimitedLooks = 0;
      this.groupsLimitedUntil = 0;
      this.detailsLimitedUntil = 0;
      this.set({ rows: [], published: [], selection: ALL_SELECTED, phase: "loading", missing: 0, hidden: 0, leftOut: NOTHING_LEFT_OUT, line: null, aware: null, changedHere: [], progressRows: new Map(), choices: new Map(), heldDeletes: null, retryAfterMs: null, rateLimitedUntil: null, operations: this.operations.snapshot() });
    }
    this.place = place;
    if (!this.deps.signedIn()) {
      this.presenceGen += 1;
      this.awareness.reset();
      if (this.presenceRetry !== null) {
        window.clearTimeout(this.presenceRetry);
        this.presenceRetry = null;
      }
      this.deps.review.invalidateDetails?.();
      this.lastViewer = null;
      this.held = null;
      this.groupsFailed = false;
      this.draftsChecked = false;
      this.rateLimitedLooks = 0;
      this.groupsLimitedUntil = 0;
      this.detailsLimitedUntil = 0;
      this.lookListeners.forEach((listener) => listener(null));
      this.states = null;
      this.repoFiles = null; this.localRenames.clear();
      this.cachedVisibleFlight = null;
      return this.set({ phase: "signed-out", rows: [], aware: null, retryAfterMs: null, rateLimitedUntil: null });
    }
    const viewer = this.deps.viewerLogin?.() ?? "";
    if (this.lastViewer !== null && this.lastViewer !== viewer) this.deps.review.invalidateDetails?.();
    this.lastViewer = viewer;
    if (scheduled && this.current.phase === "rate-limited") {
      const until = this.current.rateLimitedUntil ?? 0;
      if (this.now() < until) {
        this.lookLater(until - this.now());
        return;
      }
    }
    const scanGen = ++this.scanGen;
    const everyFile = this.deps.listFiles();
    const listed = everyFile.filter((file) => this.deps.documentFor(file.path) !== null);
    if (this.current.phase !== "ready" && this.current.phase !== "offline" && this.current.phase !== "rate-limited") this.set({ phase: "loading" });
    this.kickPresence(place);
    const scanAlgo = this.deps.cache.hashAlgorithm?.() ?? this.algo;
    const reads = new AbortController();
    this.reading = reads;
    const [initialScanned, repo, groups] = await Promise.all([
      this.deps.cache.scan(listed, (path) => this.deps.readBytes(path), undefined, this.deps.sliceClock),
      this.deps.mirror.read({ ...(fresh ? { fresh: true } : {}), signal: reads.signal, deferSave: true }),
      this.readGroups(fresh, reads.signal),
      this.deps.refreshIgnore?.(),
    ]);
    if (repo.kind === "files" && repo.repoId !== undefined && !reads.signal.aborted && !this.movedFrom(place)) {
      await this.deps.learnRepo?.(repoOfPlaceKey(place), { id: repo.repoId, noCommits: repo.headSha === null });
    }
    if (this.reading === reads) this.reading = null;
    if (reads.signal.aborted || this.movedFrom(place)) return;
    this.deps.mirror.flushSave?.();
    let scanned = initialScanned;
    if (repo.kind === "files") {
      let repoAlgo: HashAlgorithm | undefined = repo.hashAlgorithm;
      if (repoAlgo === undefined && repo.headSha !== null && isGitOid(repo.headSha)) repoAlgo = hashAlgorithmOfOid(repo.headSha);
      if (repoAlgo === undefined) {
        for (const sha of repo.files.values()) {
          if (isGitOid(sha)) {
            repoAlgo = hashAlgorithmOfOid(sha);
            break;
          }
        }
      }
      const nextAlgo = repoAlgo ?? this.algo;
      const algoChanged = this.syncHashAlgorithm(nextAlgo);
      if (algoChanged || scanAlgo !== nextAlgo) {
        scanned = await this.deps.cache.scan(listed, (path) => this.deps.readBytes(path), undefined, this.deps.sliceClock);
        if (this.movedFrom(place)) return;
      }
    }
    this.lost = repo.kind === "access_lost";
    this.cutOff = repo.kind === "github_lost";
    this.awareness.scanned(scanned.files);
    if (groups.kind !== "unknown" && groups.kind !== "rate_limited") {
      this.denied = groups.canPush === false;
      this.quota = groups.publishQuota ?? null;
    }
    if (groups.kind !== "rate_limited") {
      this.groupsFailed = groups.kind === "unknown";
      if (groups.kind !== "unknown") this.held = null;
      else if (this.flight !== null) this.held = { ...this.flight, stale: true };
      this.flight = this.keepFuller(this.readFlight(groups));
      this.draftsChecked = groups.kind !== "unknown";
      if (this.flight && (!this.flight.stale || this.levelAt === null)) this.levelAt = this.now();
      if (groups.kind !== "unknown") {
        this.groupsRead = groups.kind === "groups" ? { on: true, locked: groups.locked, overviews: groups.overviews } : { on: false, locked: false, overviews: {} };
        this.memory = settleArrivals(withSelection(this.memory, this.current.selection));
        this.current = { ...this.current, selection: this.memory.selection };
      }
    }
    if (repo.kind === "not_installed") {
      this.repoFiles = null;
      this.cachedVisibleFlight = null;
      this.rateLimitedLooks = 0;
      this.lookListeners.forEach((listener) => listener(null));
      return this.set({ phase: "not-installed", retryAfterMs: null, rateLimitedUntil: null });
    }
    if (repo.kind === "rate_limited" || groups.kind === "rate_limited") {
      if (repo.kind !== "files" && repo.kind !== "building") {
        this.repoFiles = null;
        this.cachedVisibleFlight = null;
      }
      if (repo.kind === "files") this.failedLooks = 0;
      this.lookListeners.forEach((listener) => listener(null));
      const repoWait = repo.kind === "rate_limited" ? (repo.retryAfterMs ?? 0) : 0;
      const groupsWait = groups.kind === "rate_limited" ? (groups.retryAfterMs ?? 0) : 0;
      const waitHint = Math.max(repoWait, groupsWait) || null;
      this.enterRateLimit(waitHint, {}, groups.kind === "rate_limited" ? "groups" : undefined, limitCauseOf([groups.kind === "rate_limited" ? groups : null], mirrorLimitOf(repo)));
      return;
    }
    if (repo.kind === "building") {
      this.rateLimitedLooks = 0;
      if (this.current.phase === "rate-limited" || this.current.retryAfterMs !== null || this.current.rateLimitedUntil !== null) {
        this.set({ phase: this.states !== null ? "ready" : "loading", retryAfterMs: null, rateLimitedUntil: null });
      }
      this.lookLater(this.jitterRetry(3_000));
      return;
    }
    if (repo.kind !== "files") {
      this.repoFiles = null;
      this.cachedVisibleFlight = null;
      this.rateLimitedLooks = 0;
      this.lookListeners.forEach((listener) => listener(null));
      const retry = RETRY_AFTER_FAILED_MS[Math.min(this.failedLooks, RETRY_AFTER_FAILED_MS.length - 1)] ?? 0;
      this.failedLooks += 1;
      this.lookLater(this.jitterRetry(retry));
      return this.set({ phase: "offline", notSeen: repo.kind === "not_seen" && groups.kind === "unknown" && groups.notFound === true, retryAfterMs: null, rateLimitedUntil: null });
    }
    this.failedLooks = 0;
    const hidden = [...repo.files.keys()].filter((path) => LISTED_FILE.test(path) && isHiddenPath(path)).length;
    const inVault = new Set(everyFile.map((file) => file.path.toLowerCase()));
    const others = [...repo.files.keys()].filter((path) => isLeftOutKind(path) && !inVault.has(path.toLowerCase()));
    this.deps.mirror.settle?.(inVault);
    this.commit = repo.headSha;
    this.otherFiles = others;
    this.attachmentShas = new Map([...repo.files].filter(([path]) => isAttachmentPath(path)));
    this.otherAttachments = new Map(others.flatMap((path) => (isAttachmentPath(path) ? [[path, this.deps.mirror.repoPath(path)] as const] : [])));
    const repoFiles = new Map([...repo.files].filter(([path]) => LISTED_FILE.test(path) && !isHiddenPath(path)));
    for (const [path, { sha, before, sent }] of this.overlay) {
      const actual = repoFiles.get(path) ?? null;
      this.learnOwnPublish(path, sha, sent, actual);
      if (actual === sha || actual !== before) this.overlay.delete(path);
      else if (sha === null) repoFiles.delete(path);
      else repoFiles.set(path, sha);
    }
    let unread = 0;
    if (this.deps.sameAsRepo) {
      unread = await settleSameness({ files: scanned.files, repo: repoFiles, cache: this.deps.cache, ask: this.deps.sameAsRepo, prefetch: this.deps.prefetchBlobs, documentFor: (path) => this.deps.documentFor(path), unsure: this.unsure, notBase: this.notBase, now: () => this.now(), alive: () => !this.disposed && (this.deps.place?.() ?? "") === place });
      if (this.movedFrom(place)) return;
    }
    const cache = this.deps.cache;
    this.presentFiles = new Set(scanned.files.keys());
    if (this.possibleMoves.update(this.repoFiles, repoFiles, scanned.files, this.now())) this.lookLater(POSSIBLE_MOVE_MS);
    for (const path of scanned.files.keys()) {
      const scanDoc = this.deps.documentFor(path);
      if (this.deps.isLive?.(path) === true || (scanDoc !== null && RoomPool.hasRoomFor(scanDoc))) {
        this.liveSeenPaths.add(path);
      }
    }
    const rawFlight = this.rawFlight ?? this.flight;
    const rawInFlightSet = new Set(Object.keys(rawFlight?.paths ?? {}).map((repoPath) => this.vaultPathFor(repoPath)));
    const login = this.deps.viewerLogin?.() ?? "";
    this.repoFiles = repoFiles;
    this.cachedVisibleFlight = null;
    for (const [path, rec] of [...cache.lifecycle.entries()]) {
      const active = rec.active;
      if (!active || (active.kind !== "live-delete" && active.kind !== "superseded")) continue;
      if (active.kind === "live-delete" && active.waitingLiveFlush) continue;
      if (active.doomed?.prNumber != null) continue;
      const presentEntry = scanned.files.get(path);
      const unsentPresent = presentEntry !== undefined && presentEntry.sent === undefined;
      if (presentEntry !== undefined && !unsentPresent && active.doomed?.sha == null) continue;
      const pendingGone = cache.deleted().find((one) => one.path === path);
      const targetSha = active.doomed?.sha ?? pendingGone?.sha ?? null;
      const pendingDoc = this.deps.documentFor(path);
      const pendingEntries = pendingDoc ? rawFlight?.paths[pendingDoc.path] : undefined;
      const matchedEntry = pendingEntries?.find(
        (one) =>
          one.isReviewBranch &&
          isSoleViewerDraftEntry(one, login) &&
          (presentEntry === undefined ||
            unsentPresent ||
            (targetSha !== null && (one.docBlobSha === targetSha || typeof one.docBlobSha !== "string" || one.docBlobSha === "") && one.docBlobSha !== presentEntry.sent)),
      );
      if (matchedEntry || (targetSha !== null && active.doomed === null)) {
        cache.updateDoomed(path, {
          prNumber: matchedEntry?.prNumber ?? null,
          branch: matchedEntry?.branch ?? null,
          sha: targetSha ?? matchedEntry?.docBlobSha ?? null,
        });
      }
    }
    let waitingUnflushedSha = false;
    for (const [unflushedPath, unflushed] of [...cache.waitingLiveFlushes()]) {
      if (scanned.files.has(unflushedPath) || repoFiles.has(unflushedPath) || this.hasRepoFile(unflushedPath)) {
        cache.clearActiveLifecycle(unflushedPath);
        continue;
      }
      const unflushedDoc = this.deps.documentFor(unflushedPath);
      if (!unflushedDoc) {
        cache.clearActiveLifecycle(unflushedPath);
        continue;
      }
      const rawEntries = rawFlight?.paths[unflushedDoc.path];
      if (!rawEntries || rawEntries.length === 0) continue;
      const activeOwn = rawEntries.filter((one) => one.isReviewBranch && isSoleViewerDraftEntry(one, login));
      const matchedFlush = activeOwn.find((one) => one.docBlobSha === unflushed.sha);
      if (matchedFlush) {
        cache.promoteLiveFlush(unflushedPath, {
          prNumber: matchedFlush.prNumber ?? null,
          branch: matchedFlush.branch,
          sha: unflushed.sha,
        });
        continue;
      }
      if (activeOwn.some((one) => typeof one.docBlobSha !== "string" || one.docBlobSha === "")) {
        waitingUnflushedSha = true;
        continue;
      }
      cache.clearActiveLifecycle(unflushedPath);
    }
    const stampBeforeReconcile = this.visibleFlightStamp();
    const initialDrafts = this.draftsLooked().drafts;
    const draftsKnown = initialDrafts !== undefined ? initialDrafts.level : this.deps.groups === undefined;
    if (draftsKnown && rawFlight && !rawFlight.stale) this.pruneStaleSentTo(cache, rawFlight);
    cache.reconcile(repoFiles, new Set(initialDrafts?.byPath.keys()), draftsKnown, rawInFlightSet, this.stayOnCheck?.() === true);
    for (const path of [...this.liveSeenPaths]) {
      if (!scanned.files.has(path) && !cache.hasPendingDraftDelete(path)) this.liveSeenPaths.delete(path);
    }
    const drafts = this.visibleFlightStamp() !== stampBeforeReconcile ? this.draftsLooked().drafts : initialDrafts;
    this.lateRetiredCloses.clear();
    const closedGuards = cache.lifecycle.closedGuards();
    for (const [retiredPath, retired] of cache.retiredSourceEntries()) {
      if (scanned.files.has(retiredPath) || repoFiles.has(retiredPath) || this.isNonSupersedableSource(retiredPath)) continue;
      const retiredDoc = this.deps.documentFor(retiredPath);
      if (!retiredDoc) continue;
      const rawEntries = rawFlight?.paths[retiredDoc.path];
      if (!hasSoleViewerDraftEntry(rawEntries, login)) continue;
      const closed = closedGuards.get(retiredPath);
      const retiredDoomed = retired.doomed;
      if (retiredDoomed === null) continue;
      let matchedLateFlush = false;
      const successorShas = new Set<string>();
      if (retired.target !== null) {
        const successor = scanned.files.get(retired.target);
        if (successor?.sha) successorShas.add(successor.sha);
        const successorSent = cache.get(retired.target)?.sent;
        if (successorSent) successorShas.add(successorSent);
      }
      const match = rawEntries?.find((one) => {
        if (!one.isReviewBranch || !isSoleViewerDraftEntry(one, login)) return false;
        if (closed && matchesClosedDraftGuard(closed, one)) return false;
        if (retiredDoomed.prNumber === null && retiredDoomed.branch === null) {
          if (typeof one.docBlobSha !== "string" || one.docBlobSha === "") return false;
          return one.docBlobSha === retiredDoomed.sha || (successorShas.size > 0 && successorShas.has(one.docBlobSha));
        }
        if (retiredDoomed.branch !== null && one.branch !== retiredDoomed.branch) return false;
        const onePr = typeof one.prNumber === "number" && one.prNumber > 0 ? one.prNumber : null;
        if (retiredDoomed.prNumber !== null) {
          if (onePr === null) return false;
          if (onePr !== retiredDoomed.prNumber) {
            const sameCanonicalLateFlush =
              retiredDoomed.branch !== null &&
              one.branch === retiredDoomed.branch &&
              retiredDoomed.sha !== null &&
              typeof one.docBlobSha === "string" &&
              one.docBlobSha === retiredDoomed.sha;
            if (!sameCanonicalLateFlush) return false;
            matchedLateFlush = true;
          }
        } else if (retiredDoomed.sha !== null && typeof one.docBlobSha === "string" && one.docBlobSha !== "" && one.docBlobSha !== retiredDoomed.sha) {
          return false;
        }
        return true;
      });
      if (match) {
        const matchPr = typeof match.prNumber === "number" && match.prNumber > 0 ? match.prNumber : null;
        const matchBranch = typeof match.branch === "string" && match.branch !== "" ? match.branch : null;
        const matchSha = typeof match.docBlobSha === "string" && match.docBlobSha !== "" ? match.docBlobSha : null;
        const authorLogin = match.prAuthorLogin ?? match.authorLogin ?? retiredDoomed.authorLogin ?? null;
        this.lateRetiredCloses.set(retiredPath, {
          prNumber: matchedLateFlush ? matchPr : (retiredDoomed.prNumber ?? matchPr),
          branch: retiredDoomed.branch ?? matchBranch,
          sha: retiredDoomed.sha ?? matchSha,
          ...(authorLogin !== null ? { authorLogin } : {}),
        });
      }
    }
    cache.clearForeign([...cache.foreignFiles()].filter(([path, sha]) => scanned.files.get(path)?.sha !== sha).map(([path]) => path), { preservePast: true });
    cache.save();
    const theirs = this.theirReviews();
    if (theirs) this.theirs = theirs;
    const renamed = draftRenamedPaths(drafts?.byPath, scanned.files, login);
    this.localRenames.prune((path) => this.vaultHas(path), repoFiles, (path) => this.sentSha(path) !== null, scanned.files);
    const localRenamed = new Set<string>();
    this.localRenames.mergeInto(renamed, localRenamed, scanned.files, repoFiles);
    const isIgnored = this.deps.isIgnored;
    const leftOut = isIgnored ? (path: string): boolean => !repoFiles.has(path) && (scanned.files.get(path)?.base ?? null) === null && isIgnored(path) : undefined;
    const visibleDeleted = cache.deleted().filter((gone) => !gone.localOnly || this.hasPendingDraftDelete(gone.path));
    const overlapBefore = new Map<string, boolean | undefined>();
    const overlapping = (path: string): boolean | undefined => {
      const value = this.overlappingOf(path, repoFiles.get(path) ?? null);
      overlapBefore.set(path, value);
      return value;
    };
    const stateFacts = { files: scanned.files, repo: repoFiles, added: repo.added, deleted: visibleDeleted, foreign: cache.foreignFiles(), keptFromMain: (path: string) => this.deps.deletedOnMain?.(path) === true, theirs, overlapping, ...(leftOut ? { leftOut } : {}), ...(renamed.size > 0 ? { renamed } : {}), ...(localRenamed.size > 0 ? { localRenamed } : {}) };
    let states = withLanded(vaultStates(stateFacts), this.landedWhileLooking);
    const arrived = [...(repo.added ?? [])];
    const newestFirst = new Set([...arrived.reverse(), ...states.missing.copy]);
    const missingCopy = new Set(states.missing.copy);
    this.notHere = [...newestFirst].filter((path) => missingCopy.has(path)).flatMap((path) => {
      const doc = this.deps.documentFor(path);
      return doc ? [{ path, doc, sha: repoFiles.get(path) ?? null }] : [];
    });
    this.notHereSkipped = states.missing.skipped;
    const blankUntitled = new Set<string>();
    for (const [path, entry] of scanned.files) {
      if (entry.base !== null || entry.sent !== undefined || repoFiles.has(path) || this.deps.deletedOnMain?.(path) === true) continue;
      if (isBlankUntitledContent(path, entry.size)) {
        if (entry.size === 0) {
          blankUntitled.add(path);
          continue;
        }
        const rawBytes = await this.deps.readBytes(path).catch(() => null);
        if (rawBytes !== null && isBlankUntitledContent(path, utf8Decoder.decode(rawBytes))) blankUntitled.add(path);
      } else if (this.deps.isDefaultTemplateUntitled && (await this.deps.isDefaultTemplateUntitled(path, entry.size, entry.sha))) {
        blankUntitled.add(path);
      }
    }
    if (this.movedFrom(place)) return;
    const plannedChanges = blankUntitled.size > 0 ? localChanges(states).filter((change) => !blankUntitled.has(change.path)) : localChanges(states);
    const { rows, limited } = await this.rowsFor(plannedChanges, fresh);
    if (this.movedFrom(place)) return;
    let overlapChanged = false;
    for (const [path, prev] of overlapBefore) {
      if (this.overlappingOf(path, repoFiles.get(path) ?? null) !== prev) {
        overlapChanged = true;
        break;
      }
    }
    if (overlapChanged) {
      states = vaultStates({ ...stateFacts, overlapping: (path) => this.overlappingOf(path, repoFiles.get(path) ?? null) });
    }
    this.states = withLanded(states, this.landedWhileLooking);
    this.repoFiles = repoFiles;
    if (limited !== null || repo.retryAfterMs !== undefined) {
      this.lookListeners.forEach((listener) => listener(null));
      const wait = Math.max(limited?.retryAfterMs ?? 0, repo.retryAfterMs ?? 0) || null;
      this.enterRateLimit(wait, { rows, missing: this.notHere.length, hidden, leftOut: leftOutKinds(others) }, limited !== null ? "details" : undefined, limitCauseOf([limited], mirrorLimitOf(repo)));
      return;
    }
    this.rateLimitedLooks = 0;
    this.set({ phase: "ready", rows, missing: this.notHere.length, hidden, leftOut: leftOutKinds(others), retryAfterMs: null, rateLimitedUntil: null }, false);
    if (unread > 0) {
      const again = this.unreadAsking.after({ unread: true });
      if (again !== null) this.lookLater(again);
    } else {
      this.unreadAsking.reset();
      if (waitingUnflushedSha) this.lookLater(1_500);
    }
    const lookedDeleted = this.deps.cache.deleted().filter((gone) => {
      if (gone.localOnly && !this.hasPendingDraftDelete(gone.path)) return false;
      if (gone.base === null && !repoFiles.has(gone.path) && !this.hasPendingDraftDelete(gone.path) && !this.wasDeletedLocally(gone.path)) {
        const activeKind = this.deps.cache.lifecycle.entries().get(gone.path)?.active?.kind;
        if (activeKind === "superseded" || activeKind === "retired") return false;
      }
      return true;
    });
    const foreignOrigins = typeof this.deps.cache.foreignOrigins === "function" ? this.deps.cache.foreignOrigins() : undefined;
    const followed = this.followedAndLeft(scanned.files, repoFiles, drafts);
    const looked: Looked = { files: scanned.files, repo: repoFiles, deleted: lookedDeleted, rows, hashAlgorithm: this.algo, scanGen, ...(foreignOrigins && foreignOrigins.size > 0 ? { foreign: foreignOrigins } : {}), ...(drafts ? { drafts: this.renamedFromHere(scanned.files, drafts) } : {}), ...(followed.size > 0 ? { followed } : {}) };
    bindLookedInboundRename(looked, (from, to) => this.noteInboundDraftRename(from, to));
    try {
      this.firstLookListeners.forEach((listener) => listener(looked));
    } finally {
      this.tellSubscribers();
    }
    this.lookListeners.forEach((listener) => listener(looked));
    void this.readWatched();
  }

  private learnOwnPublish(path: string, published: string | null, sent: string | null, actual: string | null): void {
    if (published !== null && sent !== null && actual === sent && actual !== published) this.deps.cache.sameAs(path, published, actual, "server");
  }

  private theirReviews(): Map<string, TheirReview> | undefined {
    const flight = this.visibleFlight();
    return flight ? teammateReviews(flight.paths, this.deps.viewerLogin?.() ?? null, flight.overviews, flight.saves, (path) => this.deps.vaultPath?.(path) ?? path) : undefined;
  }

  vaultPathFor(path: string): string {
    return this.deps.vaultPath?.(path) ?? path;
  }

  private draftsLooked(): Pick<Looked, "drafts"> {
    const flight = this.visibleFlight();
    if (!flight) return {};
    const login = this.deps.viewerLogin?.() ?? null;
    const byPath = new Map<string, Draft>();
    const vaultPath = (path: string): string => this.deps.vaultPath?.(path) ?? path;
    const removals = removalsByBranch(flight.paths, vaultPath);
    for (const path in flight.paths) {
      const here = vaultPath(path);
      const entries = flight.paths[path];
      if (!entries) continue;
      const draft = draftOf(entries, login, flight.overviews, flight.saves);
      if (!draft) continue;
      if (draft.removedOnBranch) {
        const present = this.deps.cache.get(here) !== undefined || this.presentFiles.has(here);
        const renamedTarget = removals.get(draft.branch)?.get(here);
        if (!present || typeof renamedTarget === "string") continue;
      }
      draft.removes = removals.size > 0 ? (removals.get(draft.branch) ?? EMPTY_REMOVALS) : EMPTY_REMOVALS;
      const rawMatch = entries?.find((one) => one.branch === draft.branch && typeof one.renamedFrom === "string" && one.renamedFrom !== "");
      if (rawMatch?.renamedFrom) draft.renamedFrom = vaultPath(rawMatch.renamedFrom);
      if (entries.some((one) => one.branch === draft.branch && one.changedStatus === "added")) draft.added = true;
      byPath.set(here, draft);
    }
    return { drafts: { byPath, level: !flight.stale, ...(flight.asOf === undefined ? {} : { asOf: flight.asOf }) } };
  }

  draftFor(path: string): Draft | undefined {
    return this.draftsLooked().drafts?.byPath.get(path);
  }

  draftsKnown(): boolean {
    return this.place !== null && this.place === (this.deps.place?.() ?? "") && this.current.phase === "ready" && this.draftsChecked;
  }

  groupsUnreadable(): boolean {
    return this.groupsFailed && !this.draftsChecked && this.place !== null && this.place === (this.deps.place?.() ?? "") && this.current.phase === "ready";
  }

  draftsShown(): boolean {
    return this.draftsKnown() || (this.held !== null && this.place !== null && this.place === (this.deps.place?.() ?? ""));
  }

  draftInfo(path: string): { draft: Draft | null; sent: string | undefined; sentTo: string | undefined; holdsDraft: boolean } {
    if (this.place === null || this.place !== (this.deps.place?.() ?? "")) return { draft: null, sent: undefined, sentTo: undefined, holdsDraft: false };
    const flight = this.visibleFlight();
    const doc = this.deps.documentFor(path);
    const entries = flight && doc ? flight.paths[doc.path] : undefined;
    const draft = flight && entries ? draftOf(entries, this.deps.viewerLogin?.() ?? null, flight.overviews, flight.saves) : null;
    const entry = this.deps.cache.get(path);
    const holdsDraft = draft !== null && draft.blob !== null && entry !== undefined && (entry.sha === draft.blob || (entry.sent === draft.blob && agreedOf(entry) === entry.sha));
    return { draft, sent: entry?.sent, sentTo: entry?.sentTo, holdsDraft };
  }

  theirReview(path: string): TheirReview | undefined {
    return this.theirs?.get(path);
  }

  async draftAuthor(path: string, again = 1_500): Promise<string | null> {
    const viewer = this.deps.viewerLogin?.() ?? null;
    const place = this.deps.place?.() ?? "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const read = await this.readGroups();
      if (read.kind === "rate_limited" || (this.deps.place?.() ?? "") !== place) return null;
      if (read.kind !== "unknown" && read.paths) {
        const overviews = new Map(read.kind === "groups" ? Object.entries(read.overviews) : []);
        const by = teammateReviews(read.paths, viewer, overviews, read.saves, (file) => this.deps.vaultPath?.(file) ?? file).get(path)?.by ?? null;
        if (by !== null || read.stale !== true) return by;
      }
      if (attempt === 0) await new Promise((done) => window.setTimeout(done, again));
    }
    return null;
  }

  looking(): boolean {
    return this.refreshing !== null;
  }

  vault(): VaultStates | null {
    return this.states;
  }

  isLocalOnlyNew(path: string, confirmedOnly = false): boolean {
    return checkLocalOnlyNew({
      path,
      place: this.place,
      currentPlace: this.deps.place?.() ?? "",
      phase: this.current.phase,
      states: this.states,
      repoFiles: this.repoFiles,
      flight: this.visibleFlight(),
      overlay: this.overlay,
      cache: this.deps.cache,
      documentFor: (one) => this.deps.documentFor(one),
      ...(this.deps.deletedOnMain ? { deletedOnMain: (one: string) => this.deps.deletedOnMain?.(one) === true } : {}),
      vaultPathFor: (repoPath) => this.vaultPathFor(repoPath),
    }, confirmedOnly);
  }

  private readonly renamedFromGithub = new RenamedFromGithub();
  readonly blobBeforeRename = (path: string): string | null => this.deps.cache.origins.of(path);

  githubLacks(path: string): boolean {
    if (!this.draftsKnown() || this.repoFiles === null || this.deps.deletedOnMain?.(path) === true) return false;
    const row = this.row(path);
    return !this.hasRepoFile(path) && !this.hasForeignDraft(path) && this.draftFor(path) === undefined && this.sentSha(path) === null && row?.entry == null && row?.review?.reviewBranch == null;
  }

  private mayBeOnGithub(path: string): boolean {
    return !this.draftsKnown() || this.repoFiles === null || !this.githubLacks(path);
  }

  nameProblem(path: string): NameProblem | null {
    return nameHoldOf(path, { documentFor: (one) => this.deps.documentFor(one), githubLacks: (one) => this.githubLacks(one) });
  }

  nameHold(path: string): NameProblem | null {
    return this.renamedFromGithub.has(path) ? null : this.nameProblem(path);
  }

  noteDeleted(path: string): void {
    this.renamedFromGithub.forget(path);
    this.localRenames.delete(path);
    this.deps.cache.unfollow(path);
  }

  isOwnWrite(path: string): boolean {
    return this.deps.cache.isCopied(path) || this.deps.isOwnWrite?.(path) === true;
  }

  possibleMoveSignature(): string {
    return this.possibleMoves.signature(this.now());
  }

  isPossibleMove(path: string): boolean {
    return this.possibleMoves.has(path, this.now());
  }

  hasRepoFile(path: string): boolean {
    const lower = path.toLowerCase();
    if (this.repoFiles !== null && repoLowerSet(this.repoFiles).has(lower)) return true;
    for (const [overPath, over] of this.overlay) if (overPath.toLowerCase() === lower && over.sha !== null) return true;
    return (this.deps.cache.get(path)?.base ?? null) !== null;
  }

  hasForeignDraft(path: string): boolean {
    if (this.theirs?.has(path)) return true;
    if (this.deps.cache.foreignFiles().has(path)) return true;
    const doc = this.deps.documentFor(path);
    const entries = this.flight && doc ? this.filterDoomedEntries(path, this.flight.paths[doc.path]) : undefined;
    if (!entries || entries.length === 0) return false;
    const viewer = this.deps.viewerLogin?.() ?? "";
    for (const one of entries) {
      if (!one.isReviewBranch || one.changedStatus === "removed") continue;
      const author = one.prAuthorLogin ?? one.authorLogin ?? null;
      if (viewer === "" ? author !== null : isAnotherAuthor(author, viewer)) return true;
    }
    return false;
  }

  hasUnagreedRemoteDraft(path: string): boolean {
    if (this.deps.cache.get(path)?.sent !== undefined) return false;
    const doc = this.deps.documentFor(path);
    const visible = this.visibleFlight();
    const entries = visible && doc ? visible.paths[doc.path] : undefined;
    return entries !== undefined && entries.some((one) => one.isReviewBranch && one.changedStatus !== "removed");
  }

  canTypeWhileJoining(path: string, locallyCreated = false, emptyDoc = false): boolean {
    if (this.place !== null && this.place !== (this.deps.place?.() ?? "")) return false;
    if (this.deps.documentFor(path) === null) return false;
    if (this.deps.deletedOnMain?.(path) === true) return false;
    if (this.hasRepoFile(path) || this.hasForeignDraft(path)) return false;
    if (locallyCreated || this.isLocalOnlyNew(path, true) || (emptyDoc && this.isLocalOnlyNew(path))) return true;
    const cached = this.deps.cache.get(path);
    if (cached === undefined || cached.base !== null || this.repoFiles === null) return false;
    return !this.hasUnagreedRemoteDraft(path);
  }

  setStayOnCheck(fn: () => boolean): void {
    this.stayOnCheck = fn;
  }

  setOnLocalCreate(fn: (path: string, fromRename?: boolean) => boolean | void): void {
    this.onLocalCreateListener = fn;
  }

  setOnLocalRename(fn: (oldPath: string, newPath: string) => void): void {
    this.onLocalRenameListener = fn;
  }

  setOnLocalMove(fn: (oldPath: string, newPath: string, facts: { live: boolean; draft: boolean }) => void): void {
    this.onLocalMoveListener = fn;
  }

  setIsRestoringUndo(fn: (path: string) => boolean): void {
    this.isRestoringUndoCheck = fn;
  }

  draftRenamedFrom(newPath: string): string | null {
    return this.deps.cache.draftRenameSource(newPath);
  }

  draftRenameSources(newPath: string): readonly string[] {
    return this.deps.cache.draftRenameSources(newPath);
  }

  pendingDraftRenames(): ReadonlyMap<string, readonly string[]> {
    return this.deps.cache.draftRenameTargets();
  }

  rawDraftBlobFor(path: string, prNumber: number): string | null {
    const doc = this.deps.documentFor(path);
    const entries = doc ? (this.rawFlight ?? this.flight)?.paths[doc.path] : undefined;
    const hit = entries?.find((one) => one.prNumber === prNumber && typeof one.docBlobSha === "string" && one.docBlobSha !== "");
    return hit?.docBlobSha ?? null;
  }

  hasOtherWriterInDraft(path: string, prNumber: number | null = null): boolean {
    const doc = this.deps.documentFor(path);
    const activeFlight = this.rawFlight ?? this.flight;
    const entries = activeFlight && doc ? activeFlight.paths[doc.path] : undefined;
    return hasOtherWriterEntry(entries, this.deps.viewerLogin?.() ?? "", prNumber);
  }

  draftReviewSnapshot(path: string, prNumber: number | null = null, branch: string | null = null): DraftReviewSnapshot {
    const doc = this.deps.documentFor(path);
    const activeFlight = this.rawFlight ?? this.flight;
    const entries = activeFlight && doc ? activeFlight.paths[doc.path] : undefined;
    return draftReviewSnapshotOf(entries, this.deps.viewerLogin?.() ?? "", prNumber, branch, this.awareness.names(), activeFlight?.names ?? this.flight?.names);
  }

  private isNonSupersedableSource(path: string): boolean {
    if (this.hasRepoFile(path) || this.hasForeignDraft(path)) return true;
    if (this.hasOtherWriterInDraft(path)) return true;
    const cached = this.deps.cache.get(path);
    if (cached?.sentTo?.startsWith("group:") === true) return true;
    if (this.groupOf(path) !== undefined) return true;
    for (const one of Object.values(this.groupsRead.overviews)) {
      const vaultPaths = one.paths.map((repoPath) => this.deps.vaultPath?.(repoPath) ?? repoPath);
      if (vaultPaths.includes(path)) return true;
    }
    const doc = this.deps.documentFor(path);
    const viewer = this.deps.viewerLogin?.() ?? "";
    const entries = this.flight && doc ? this.flight.paths[doc.path] : undefined;
    if (entries) {
      for (const one of entries) {
        if (!one.isReviewBranch || one.changedStatus === "removed") continue;
        const author = one.prAuthorLogin ?? one.authorLogin ?? null;
        if (one.prIsDraft === false || isGroupBranch(one.branch) || (viewer === "" ? author !== null : isAnotherAuthor(author, viewer))) {
          return true;
        }
      }
    }
    const knownReview = this.statuses.get(path)?.review;
    if (knownReview?.reviewBranch && isGroupBranch(knownReview.reviewBranch)) return true;
    const knownPr = knownReview?.pr ?? null;
    if (knownPr && knownPr.state !== "merged" && knownPr.state !== "closed") {
      if ((!knownPr.isDraft && knownPr.state !== "draft") || Boolean(knownPr.group)) return true;
      if (viewer === "" ? Boolean(knownPr.authorLogin) : isAnotherAuthor(knownPr.authorLogin ?? null, viewer)) return true;
    }
    return false;
  }

  isSupersededDraftSource(oldPath: string): boolean {
    if (!this.deps.cache.isSupersededDraftSource(oldPath)) return false;
    return !this.isNonSupersedableSource(oldPath);
  }

  noteLocalCreate(path: string): void {
    this.localRenames.noteCreated(path);
    this.deps.cache.unfollow(path);
    if (this.isRestoringUndoCheck?.(path) === true) return;
    this.presentFiles.add(path);
    this.deps.cache.createdHere(path);
    const armedLiveDelete = this.deps.cache.doomedFor(path);
    let notified = false;
    if (armedLiveDelete?.kind === "live-delete" && armedLiveDelete.armed) {
      notified = true;
      if (this.onLocalCreateListener?.(path, false) === true) return;
    }
    const res = this.deps.cache.onLocalCreate(path);
    const hasDoomed = this.deps.cache.doomedFor(path) !== null;
    const wasClosed = this.deps.cache.wasRecentlyAbandonedDraft(path);
    if (res.changed || hasDoomed || wasClosed) {
      if (this.deps.cache.get(path)?.sent !== undefined || this.deps.cache.getRemoved(path)?.sent !== undefined) this.deps.cache.sentAs(path, null);
      this.statuses.delete(path);
      this.learnedAt.delete(path);
      this.cachedVisibleFlight = null;
      this.set({});
    }
    if (!notified) this.onLocalCreateListener?.(path, false);
  }

  noteFollowedRename(from: string, to: string): void {
    if (from === to || this.deps.documentFor(from) === null || this.deps.documentFor(to) === null) return;
    this.localRenames.delete(from); this.localRenames.delete(to);
    this.deps.cache.carry(from, to);
    this.deps.cache.follow(from, to);
  }

  noteFollowedCopy(from: string, to: string): void {
    this.deps.cache.follow(from, to);
  }

  followedFrom(path: string): string | undefined {
    return this.deps.cache.followedNames().get(path);
  }

  private renamedFromHere(files: Looked["files"], drafts: NonNullable<Looked["drafts"]>): NonNullable<Looked["drafts"]> {
    const here = new Map([...this.deps.cache.followedNames()].filter(([name, there]) => files.has(name) && !files.has(there) && !drafts.byPath.has(name)).map(([name, there]) => [there, name]));
    if (here.size === 0) return drafts;
    const named = [...drafts.byPath].map(([to, draft]) => {
      const name = files.has(to) ? undefined : here.get(carriedFrom(to, draft) ?? "");
      return [to, name === undefined ? draft : { ...draft, renamedFrom: name }] as const;
    });
    return { ...drafts, byPath: new Map(named) };
  }

  private followedAndLeft(files: Looked["files"], repo: Looked["repo"], drafts: Looked["drafts"]): ReadonlyMap<string, string> {
    const left = new Map<string, string>();
    const flight = (this.rawFlight ?? this.flight)?.paths;
    const carriedTo = new Map([...(drafts?.byPath ?? [])].map(([to, draft]) => [carriedFrom(to, draft), to] as const));
    const login = this.deps.viewerLogin?.() ?? "";
    for (const [here, draft] of drafts?.byPath ?? []) {
      const there = draft.renamedFrom;
      const entry = files.get(here);
      if (there === undefined || !entry || (files.has(there) && agreedOf(entry) !== entry.sha) || !repo.has(there) || !draft.by || login === "" || sameLogin(draft.by, login)) continue;
      if (!this.deps.cache.followedNames().has(here)) this.deps.cache.follow(there, here);
    }
    for (const [here, there] of [...this.deps.cache.followedNames()]) {
      const entry = files.get(here);
      const doc = this.deps.documentFor(here);
      if (repo.has(here) || doc === null || !(this.deps.vaultHas?.(here) ?? entry !== undefined)) {
        this.deps.cache.unfollow(here);
        continue;
      }
      const isListed = drafts?.byPath.has(here) === true || flight?.[doc.path]?.some((one) => one.isReviewBranch && one.changedStatus !== "removed") === true || this.groupOf(here) !== undefined;
      if (!entry || isListed || (!repo.has(there) && drafts?.byPath.has(there) !== true)) continue;
      const now = carriedTo.get(there) ?? there;
      if (now !== there && !files.has(now)) continue;
      if (files.has(now) && agreedOf(entry) !== entry.sha && !unchangedHere(entry)) continue;
      left.set(here, now);
    }
    return left;
  }

  noteLocalRename(oldPath: string, newPath: string): void {
    this.deps.cache.renamedHere(oldPath, newPath, this.repoFiles === null || this.hasRepoFile(oldPath));
    const oldDoc = this.deps.documentFor(oldPath);
    const newDoc = this.deps.documentFor(newPath);
    if (oldPath === newPath || oldDoc === null || newDoc === null) return;
    this.renamedFromGithub.renamed(oldPath, newPath, this.mayBeOnGithub(oldPath));
    this.presentFiles.delete(oldPath);
    this.presentFiles.add(newPath);
    this.deps.cache.clearLocallyDeleted(newPath);
    const oldWasLiveSeen = this.liveSeenPaths.delete(oldPath);
    if (oldWasLiveSeen) this.liveSeenPaths.add(newPath);
    const isCycleReclaim = this.deps.cache.draftRenameSources(oldPath).includes(newPath);
    const nonSupersedableOld = this.isNonSupersedableSource(oldPath);
    const cachedOld = this.deps.cache.get(oldPath);
    const oldHasBase = Boolean(cachedOld && cachedOld.base !== null);
    const chained = this.deps.cache.draftRenameSources(oldPath);
    const viewer = this.deps.viewerLogin?.() ?? "";
    const rawEntries = (this.rawFlight ?? this.flight)?.paths[oldDoc.path];
    const flightEntries = this.flight ? this.flight.paths[oldDoc.path] : undefined;
    const soleFlight = (rawEntries ?? flightEntries)?.find((one) => one.isReviewBranch && isSoleViewerDraftEntry(one, viewer));
    const hasOwnFlightDraft = soleFlight !== undefined;
    const knownReview = this.statuses.get(oldPath)?.review;
    const knownPr = knownReview?.pr ?? null;
    const hasOwnKnownDraft =
      ((knownReview?.reviewBranch != null && !isGroupBranch(knownReview.reviewBranch)) || knownPr != null) &&
      knownPr?.state !== "merged" &&
      knownPr?.state !== "closed" &&
      knownPr?.isDraft !== false &&
      !knownPr?.group &&
      (viewer === "" ? (knownPr?.authorLogin ?? null) === null : !isAnotherAuthor(knownPr?.authorLogin ?? null, viewer));
    const hasUnlistedOwnSent =
      cachedOld?.sent !== undefined &&
      !cachedOld.sentTo?.startsWith("group:") &&
      (flightEntries === undefined || flightEntries.length === 0) &&
      knownReview === undefined;
    const followsSharedDraft = cachedOld?.sent !== undefined && (rawEntries ?? flightEntries ?? []).some(isOpenDraftEntry);
    const wasActiveOrSaving =
      this.deps.isLive?.(oldPath) === true ||
      oldWasLiveSeen ||
      RoomPool.hasRoomFor(oldDoc) ||
      this.savingDraftPaths.has(oldPath);
    const grouped =
      this.groupOf(oldPath) !== undefined ||
      cachedOld?.sentTo?.startsWith("group:") === true ||
      (rawEntries ?? flightEntries ?? []).some((one) => isGroupBranch(one.branch)) ||
      (knownReview?.reviewBranch != null && isGroupBranch(knownReview.reviewBranch)) ||
      Boolean(knownPr?.group);
    if (this.deps.signedIn() && !this.readOnly() && !grouped) {
      this.onLocalMoveListener?.(oldPath, newPath, { live: wasActiveOrSaving, draft: hasOwnFlightDraft || hasOwnKnownDraft || hasUnlistedOwnSent || followsSharedDraft });
    }
    const isFreshUntitledRecreate =
      isUntitledPath(oldPath) &&
      !nonSupersedableOld &&
      !oldHasBase &&
      chained.length === 0 &&
      !hasOwnFlightDraft &&
      !hasOwnKnownDraft &&
      !hasUnlistedOwnSent &&
      !this.savingDraftPaths.has(oldPath);
    if (!isFreshUntitledRecreate) this.localRenames.record(oldPath, newPath, localRenameBaseOf(cachedOld, this.deps.cache.getRemoved(oldPath), this.repoFiles?.get(oldPath) ?? null), localRenamePreShaOf(cachedOld, this.deps.cache.getRemoved(oldPath)), this.now());
    if (!isCycleReclaim) {
      const armedLiveDelete = this.deps.cache.doomedFor(newPath);
      if (isFreshUntitledRecreate && armedLiveDelete?.kind === "live-delete" && armedLiveDelete.armed) {
        if (this.onLocalCreateListener?.(newPath, false) === true) {
          this.cachedVisibleFlight = null;
          this.set({});
          return;
        }
      }
      const destRes = this.deps.cache.onLocalCreate(newPath);
      const destHasDoomed = this.deps.cache.doomedFor(newPath) !== null;
      const destWasClosed = this.deps.cache.wasRecentlyAbandonedDraft(newPath);
      if (destRes.changed || destHasDoomed || destWasClosed) {
        if (this.deps.cache.get(newPath)?.sent !== undefined || this.deps.cache.getRemoved(newPath)?.sent !== undefined) this.deps.cache.sentAs(newPath, null);
        this.statuses.delete(newPath);
        this.learnedAt.delete(newPath);
        this.cachedVisibleFlight = null;
        this.set({});
      }
      this.onLocalCreateListener?.(newPath, true);
    }
    if (nonSupersedableOld || oldHasBase) return;
    if (chained.some((src) => this.isNonSupersedableSource(src))) return;
    if (chained.length === 0 && !hasOwnFlightDraft && !hasOwnKnownDraft && !hasUnlistedOwnSent && !wasActiveOrSaving) return;
    const sentPr = cachedOld?.sentTo?.startsWith("pr:") ? Number(cachedOld.sentTo.slice(3)) : NaN;
    const prNumber = (Number.isInteger(sentPr) && sentPr > 0 ? sentPr : null) ?? soleFlight?.prNumber ?? (hasOwnKnownDraft ? (knownPr?.number ?? null) : null);
    const branch = soleFlight?.branch ?? (hasOwnKnownDraft ? (knownReview?.reviewBranch ?? null) : null);
    const inheritedSha =
      chained.map((src) => this.deps.cache.doomedFor(src)?.doomed?.sha ?? this.deps.cache.getRemoved(src)?.sha ?? null).find((val) => val !== null) ?? null;
    const sha = cachedOld?.sent ?? cachedOld?.sha ?? soleFlight?.docBlobSha ?? inheritedSha;
    const authorLogin = soleFlight?.prAuthorLogin ?? soleFlight?.authorLogin ?? (hasOwnKnownDraft ? (knownPr?.authorLogin ?? null) : null);
    const doomed: DoomedDraftRef | null =
      prNumber === null && branch === null && sha === null && authorLogin === null
        ? null
        : { prNumber, branch, sha, ...(authorLogin !== null ? { authorLogin } : {}) };
    this.deps.cache.recordDraftRename(oldPath, newPath, doomed);
    this.statuses.delete(oldPath);
    this.learnedAt.delete(oldPath);
    this.cachedVisibleFlight = null;
    const filtered = this.current.rows.filter((row) => row.change.path !== oldPath);
    this.set(filtered.length === this.current.rows.length ? {} : { rows: filtered });
    this.onLocalRenameListener?.(oldPath, newPath);
  }

  forgetDraftRenameSource(newPath: string, oldPath: string): void {
    if (this.deps.cache.forgetDraftRenameSource(newPath, oldPath)) {
      this.cachedVisibleFlight = null;
      this.set({});
    }
  }

  forgetDraftRename(newPath: string): void {
    if (this.deps.cache.forgetDraftRename(newPath)) {
      this.cachedVisibleFlight = null;
      this.set({});
    }
  }

  retireDraftSource(oldPath: string, doomed: DoomedDraftRef | null = null): void {
    if (this.hasRepoFile(oldPath)) return;
    const present = this.deps.vaultHas ? this.deps.vaultHas(oldPath) : this.presentFiles.has(oldPath);
    this.deps.cache.retireDraftSource(oldPath, doomed, false, present);
    this.cachedVisibleFlight = null;
  }

  noteInboundDraftRename(from: string, to: string): void {
    if (from === "" || from === to || this.hasRepoFile(from)) return;
    const fromDoc = this.deps.documentFor(from);
    const alreadyRetired = this.deps.cache.retiredSources().has(from);
    const doomed = inboundRetiredRef(this.deps.cache.get(from), fromDoc ? (this.rawFlight ?? this.flight)?.paths[fromDoc.path] : undefined, this.deps.viewerLogin?.() ?? "");
    this.presentFiles.delete(from);
    if (to !== "") { this.presentFiles.add(to); this.deps.cache.forgetDraftRenameSource(to, from); }
    if (!alreadyRetired) this.deps.cache.clearActiveLifecycle(from);
    this.liveSeenPaths.delete(from);
    this.deps.cache.dropped(from);
    if (doomed !== null) this.deps.cache.retireDraftSource(from, doomed, !alreadyRetired);
    this.statuses.delete(from);
    this.learnedAt.delete(from);
    this.cachedVisibleFlight = null;
  }

  noteSavingDraft(path: string, saving: boolean): void {
    if (saving) this.savingDraftPaths.add(path);
    else this.savingDraftPaths.delete(path);
  }

  isSavingDraft(path: string): boolean {
    return this.savingDraftPaths.has(path);
  }

  noteDiscarding(path: string, discarding: boolean): void {
    const changed = discarding ? !this.discardingPaths.has(path) : this.discardingPaths.has(path);
    if (!changed) return;
    if (discarding) this.discardingPaths.add(path);
    else this.discardingPaths.delete(path);
    this.set({});
  }

  cacheEntry(path: string): CacheEntry | null {
    return this.deps.cache.get(path) ?? null;
  }

  restoreCacheEntry(path: string, entry: CacheEntry): void {
    this.deps.cache.restoreEntry(path, entry);
  }

  followedRename(from: string, to: string, entry: CacheEntry): void {
    this.restoreCacheEntry(to, entry);
    this.cachedVisibleFlight = null;
    this.set({ rows: this.current.rows.filter((row) => row.change.path !== from) });
  }

  noteRestoredFromUndo(path: string): void {
    this.presentFiles.add(path);
    this.deps.cache.clearLocallyDeleted(path);
    this.cachedVisibleFlight = null;
  }

  noteReopened(path: string, prNumber: number): void {
    this.pending = this.pending.filter((one) => !(one.change.kind === "gone" && one.change.prNumbers.includes(prNumber)));
    this.deps.cache.noteReopenedDraft(path, prNumber);
    this.deps.cache.cancelLiveDelete(path);
    this.statuses.delete(path);
    this.learnedAt.delete(path);
    this.learned.delete(path);
    this.cachedVisibleFlight = null;
    this.set({});
  }

  private pruneStaleSentTo(cache: FileCache, flight: NonNullable<typeof this.rawFlight>): void {
    const activePrsByPath = new Map<string, Set<number>>();
    const activePrPaths = new Map<number, Set<string>>();
    const activePrRenamedFrom = new Map<number, Set<string>>();
    const activeGroupPaths = new Map<number, Set<string>>();
    const vaultPath = (repoPath: string): string => this.deps.vaultPath?.(repoPath) ?? repoPath;
    const recordGroup = (prNumber: number, path: string): void => {
      if (prNumber <= 0) return;
      let paths = activeGroupPaths.get(prNumber);
      if (!paths) activeGroupPaths.set(prNumber, (paths = new Set()));
      paths.add(path);
    };
    for (const overview of flight.overviews.values()) {
      for (const member of overview.paths) recordGroup(overview.prNumber, vaultPath(member));
    }
    if (this.groupsRead?.on) {
      for (const overview of Object.values(this.groupsRead.overviews)) {
        for (const member of overview.paths) recordGroup(overview.prNumber, vaultPath(member));
      }
    }
    for (const [repoPath, entries] of Object.entries(flight.paths)) {
      const here = vaultPath(repoPath);
      for (const one of entries) {
        if (!one.isReviewBranch || typeof one.prNumber !== "number" || one.prNumber <= 0) continue;
        if (one.changedStatus === "removed") {
          let sources = activePrRenamedFrom.get(one.prNumber);
          if (!sources) activePrRenamedFrom.set(one.prNumber, (sources = new Set()));
          sources.add(here);
          continue;
        }
        if (isGroupBranch(one.branch)) recordGroup(one.prNumber, here);
        let prs = activePrsByPath.get(here);
        if (!prs) activePrsByPath.set(here, (prs = new Set()));
        prs.add(one.prNumber);
        let paths = activePrPaths.get(one.prNumber);
        if (!paths) activePrPaths.set(one.prNumber, (paths = new Set()));
        paths.add(here);
        if (typeof one.renamedFrom === "string" && one.renamedFrom !== "") {
          let sources = activePrRenamedFrom.get(one.prNumber);
          if (!sources) activePrRenamedFrom.set(one.prNumber, (sources = new Set()));
          sources.add(vaultPath(one.renamedFrom));
        }
      }
    }
    cache.pruneStaleSentTo(activePrsByPath, activePrPaths, activePrRenamedFrom, activeGroupPaths);
  }

  private groupMemberOf(path: string): { prNumber: number | null; name: string; branch: string | null } | null {
    const groupRow = this.groupOf(path);
    if (groupRow?.group) {
      const overview = groupRow.group.overview;
      const doc = this.deps.documentFor(path);
      const branch =
        (doc ? (this.rawFlight ?? this.flight)?.paths[doc.path] : undefined)?.find((one) => one.isReviewBranch && isGroupBranch(one.branch))?.branch ??
        `specgit/group/${overview.id}`;
      return { prNumber: overview.prNumber > 0 ? overview.prNumber : null, name: overview.name.trim() || "this group", branch };
    }
    const doc = this.deps.documentFor(path);
    const repoPath = doc?.path ?? path;
    const rawFlight = this.rawFlight ?? this.flight;
    const overviews = this.groupsRead?.on ? Object.values(this.groupsRead.overviews) : rawFlight ? [...rawFlight.overviews.values()] : [];
    const matchedOverview = overviews.find((one) => one.paths.includes(repoPath) || one.paths.includes(path));
    if (matchedOverview) {
      return {
        prNumber: matchedOverview.prNumber > 0 ? matchedOverview.prNumber : null,
        name: matchedOverview.name.trim() || "this group",
        branch: `specgit/group/${matchedOverview.id}`,
      };
    }
    const entries = doc ? rawFlight?.paths[doc.path] : undefined;
    const groupEntry = entries?.find((one) => one.isReviewBranch && isGroupBranch(one.branch) && one.changedStatus !== "removed");
    if (groupEntry) {
      return { prNumber: typeof groupEntry.prNumber === "number" && groupEntry.prNumber > 0 ? groupEntry.prNumber : null, name: "this group", branch: groupEntry.branch };
    }
    const knownPr = this.statuses.get(path)?.review?.pr ?? null;
    if (knownPr !== null && knownPr.state === "open" && knownPr.group) {
      return { prNumber: knownPr.number > 0 ? knownPr.number : null, name: "this group", branch: this.statuses.get(path)?.review?.reviewBranch ?? null };
    }
    const authoritative = this.groupsRead?.on === true || (rawFlight !== null && !rawFlight.stale);
    if (authoritative) return null;
    const sentTo = this.deps.cache.get(path)?.sentTo;
    if (sentTo?.startsWith("group:")) {
      const parsed = Number(sentTo.slice(6));
      return { prNumber: Number.isInteger(parsed) && parsed > 0 ? parsed : null, name: "this group", branch: null };
    }
    return null;
  }

  private noteGroupMemberDeleted(path: string): { prNumber: number | null; name: string; branch: string | null } | null {
    const group = this.groupMemberOf(path);
    if (group === null) return null;
    if (!this.hasRepoFile(path)) {
      this.deps.cache.noteLocallyDeleted(path, group.prNumber);
      this.cachedVisibleFlight = null;
      this.set({});
    }
    return group;
  }

  snapshotText(path: string): string | null {
    return this.deps.cache.snapshots.get(path);
  }

  private ownReviewOf(path: string, kind: "draft" | "submitted"): { prNumber: number | null } | null {
    const doc = this.deps.documentFor(path);
    const viewer = this.deps.viewerLogin?.() ?? "";
    const entries = doc ? (this.rawFlight ?? this.flight)?.paths[doc.path] : undefined;
    const knownPr = this.statuses.get(path)?.review?.pr ?? null;
    if (kind === "draft") {
      const sole = entries?.find((one) => one.isReviewBranch && isSoleViewerDraftEntry(one, viewer));
      if (sole === undefined && knownPr === null) return null;
      return { prNumber: sole?.prNumber ?? (knownPr !== null && knownPr.number > 0 ? knownPr.number : null) };
    }
    const submitted = entries?.find(
      (one) => one.isReviewBranch && one.changedStatus !== "removed" && one.prIsDraft === false && !isGroupBranch(one.branch) && !isAnotherAuthor(one.prAuthorLogin ?? one.authorLogin ?? null, viewer),
    );
    const known =
      knownPr !== null && knownPr.state === "open" && !knownPr.isDraft && !knownPr.group && !isAnotherAuthor(knownPr.authorLogin ?? null, viewer) ? knownPr : null;
    if (submitted === undefined && known === null) return null;
    const prNumber = submitted?.prNumber ?? known?.number ?? null;
    return { prNumber: prNumber !== null && prNumber > 0 ? prNumber : null };
  }

  noteOfflineOrStayOffDelete(path: string, saved: { prNumber: number | null } | null = null): { group: { prNumber: number | null; name: string; branch: string | null } | null } {
    this.presentFiles.delete(path);
    this.liveSeenPaths.delete(path);
    const group = this.noteGroupMemberDeleted(path);
    if (group !== null) return { group };
    if (this.hasRepoFile(path)) return { group: null };
    const cached = this.deps.cache.get(path);
    const sentPr = cached?.sentTo?.startsWith("pr:") ? Number(cached.sentTo.slice(3)) : NaN;
    const own = this.ownReviewOf(path, "draft");
    const prNumber = saved?.prNumber ?? (Number.isInteger(sentPr) && sentPr > 0 ? sentPr : null) ?? own?.prNumber ?? null;
    if (prNumber !== null || cached?.sent !== undefined || own !== null || saved !== null || this.savingDraftPaths.has(path)) {
      this.deps.cache.noteLocallyDeleted(path, prNumber);
      if (saved !== null) this.deps.cache.noteKeptOpen(path, prNumber);
    }
    return { group: null };
  }

  private noteSubmittedReviewDeleted(path: string): void {
    const own = this.ownReviewOf(path, "submitted");
    if (own === null) return;
    this.deps.cache.noteLocallyDeleted(path, own.prNumber);
    this.cachedVisibleFlight = null;
    this.set({});
  }

  noteLiveLocalDelete(path: string, armed: boolean): { queued: boolean; doomed: DoomedDraftRef | null; group: { prNumber: number | null; name: string; branch: string | null } | null } {
    this.presentFiles.delete(path);
    const group = this.noteGroupMemberDeleted(path);
    if (group !== null) return { queued: false, doomed: null, group };
    if (this.hasRepoFile(path)) return { queued: false, doomed: null, group: null };
    if (this.isNonSupersedableSource(path) || this.deps.cache.isSupersededDraftSource(path)) {
      this.noteSubmittedReviewDeleted(path);
      return { queued: false, doomed: null, group: null };
    }
    const cached = this.deps.cache.get(path);
    const doc = this.deps.documentFor(path);
    const viewer = this.deps.viewerLogin?.() ?? "";
    const rawEntries = doc ? (this.rawFlight ?? this.flight)?.paths[doc.path] : undefined;
    const soleFlight = rawEntries?.find((one) => one.isReviewBranch && isSoleViewerDraftEntry(one, viewer));
    const knownReview = this.statuses.get(path)?.review;
    const knownPr = knownReview?.pr ?? null;
    const hasOwnKnown =
      ((knownReview?.reviewBranch != null && !isGroupBranch(knownReview.reviewBranch)) || knownPr != null) &&
      knownPr?.state !== "merged" &&
      knownPr?.state !== "closed" &&
      knownPr?.isDraft !== false &&
      !knownPr?.group &&
      (viewer === "" ? (knownPr?.authorLogin ?? null) === null : !isAnotherAuthor(knownPr?.authorLogin ?? null, viewer)) &&
      !this.hasOtherWriterInDraft(path, knownPr?.number ?? null);
    const hasSent = cached?.sent !== undefined && !cached.sentTo?.startsWith("group:");
    const linkedSources = this.deps.cache.draftRenameSources(path);
    const wasLiveOrSaving =
      this.deps.isLive?.(path) === true ||
      this.liveSeenPaths.has(path) ||
      (doc !== null && RoomPool.hasRoomFor(doc)) ||
      this.savingDraftPaths.has(path);
    if (!hasSent && !soleFlight && !hasOwnKnown && !wasLiveOrSaving && linkedSources.length === 0) {
      return { queued: false, doomed: null, group: null };
    }
    const sentPr = cached?.sentTo?.startsWith("pr:") ? Number(cached.sentTo.slice(3)) : NaN;
    const prNumber = (Number.isInteger(sentPr) && sentPr > 0 ? sentPr : null) ?? soleFlight?.prNumber ?? (hasOwnKnown ? (knownPr?.number ?? null) : null);
    const branch = soleFlight?.branch ?? (hasOwnKnown ? (knownReview?.reviewBranch ?? null) : null);
    const goneSha = cached === undefined ? (this.deps.cache.deleted().find((g) => g.path === path)?.sha ?? null) : null;
    const sha = cached?.sent ?? cached?.sha ?? goneSha ?? soleFlight?.docBlobSha ?? null;
    const doomed: DoomedDraftRef | null = prNumber === null && branch === null && sha === null ? null : { prNumber, branch, sha };
    const liveFlushSha = wasLiveOrSaving ? (cached?.sha ?? goneSha ?? sha) : null;
    const queued = this.deps.cache.noteLiveDelete(path, doomed, { armed, liveFlushSha });
    this.liveSeenPaths.delete(path);
    if (queued) {
      this.cachedVisibleFlight = null;
      this.set({});
    }
    return { queued, doomed, group: null };
  }

  doomedDraftFor(path: string): DoomedDraftInfo | null {
    if (this.hasRepoFile(path)) return null;
    return this.deps.cache.doomedFor(path);
  }

  hasDoomedDraft(path: string): boolean {
    const info = this.doomedDraftFor(path);
    if (!info) return false;
    if (info.kind === "live-delete") return this.stayOnCheck?.() === true;
    return true;
  }

  updateDoomedDraft(path: string, doomed: DoomedDraftRef): void {
    if (this.deps.cache.updateDoomed(path, doomed)) this.cachedVisibleFlight = null;
  }

  disarmLiveDelete(path: string): void {
    if (this.deps.cache.disarmLiveDelete(path)) {
      this.cachedVisibleFlight = null;
      this.set({});
    }
  }

  cancelLiveDelete(path: string): void {
    if (this.deps.cache.cancelLiveDelete(path)) {
      this.cachedVisibleFlight = null;
      this.set({});
    }
  }

  markWaitingLiveFlush(path: string): void {
    if (this.deps.cache.markWaitingLiveFlush(path)) {
      this.cachedVisibleFlight = null;
      this.set({});
    }
  }

  finishDoomedDraft(path: string): void {
    if (this.deps.cache.clearActiveLifecycle(path)) {
      this.cachedVisibleFlight = null;
      this.set({});
    }
  }

  readyLiveDeletes(): ReadonlySet<string> {
    return this.deps.cache.draftDeletes(true);
  }

  hasPendingDraftDelete(path: string): boolean {
    return !this.hasRepoFile(path) && !this.isSupersededDraftSource(path) && this.deps.cache.hasPendingDraftDelete(path);
  }

  pendingDraftDeletes(): ReadonlySet<string> {
    return this.deps.cache.draftDeletes(false);
  }

  liveDeleteState(path: string): "armed" | "closing" | null {
    if (this.discardingPaths.has(path)) return "closing";
    if (this.hasRepoFile(path) || (this.stayOnCheck !== null && !this.stayOnCheck())) return null;
    return this.deps.cache.liveDeleteState(path);
  }

  noteKeptOpen(path: string, prNumber: number | null): void {
    this.deps.cache.noteKeptOpen(path, prNumber);
  }

  wasKeptOpen(path: string, prNumber: number | null): boolean {
    return this.deps.cache.wasKeptOpen(path, prNumber);
  }

  private unseenEdits = new Set<string>();

  noteGone(path: string, stat: { mtime: number; size: number }): void {
    const known = this.deps.cache.get(path);
    if (known && (known.mtime !== stat.mtime || known.size !== stat.size)) this.unseenEdits.add(path);
    else this.unseenEdits.delete(path);
  }

  editedUnseen(path: string): boolean {
    return this.unseenEdits.has(path);
  }

  wasDeletedLocally(path: string): boolean {
    return this.deps.cache.wasLocallyDeleted(path);
  }

  clearLocallyDeleted(path: string): void {
    this.deps.cache.clearLocallyDeleted(path);
  }

  private filterDoomedEntries<T extends Parameters<typeof filterDoomedFlightEntries>[0] extends readonly (infer U)[] | undefined ? U : never>(
    vaultPath: string,
    entries: readonly T[] | undefined,
  ): readonly T[] | undefined {
    if (this.hasRepoFile(vaultPath)) return entries;
    return filterDoomedFlightEntries(entries, {
      active: this.deps.cache.lifecycle.entries().get(vaultPath)?.active,
      stayOn: this.stayOnCheck?.() === true,
      present: this.presentFiles.has(vaultPath),
      login: this.deps.viewerLogin?.() ?? "",
      cachedSent: this.deps.cache.get(vaultPath)?.sent,
      now: this.now(),
    });
  }

  private visibleFlightStamp(): string {
    const stay = this.stayOnCheck?.() === true ? "1" : "0";
    const entries = this.deps.cache.lifecycle.entries();
    if (entries.size === 0) return stay;
    const parts = [stay];
    for (const [path, rec] of entries) {
      const active = rec.active;
      if (!active) continue;
      if (active.kind === "superseded") {
        parts.push(`s:${path}:${active.target}:${active.recreated ? 1 : 0}:${active.doomed?.prNumber ?? ""}:${active.doomed?.sha ?? ""}:${this.presentFiles.has(path) ? 1 : 0}:${this.deps.cache.get(path)?.sent ?? ""}:${this.isNonSupersedableSource(path) ? 1 : 0}`);
      } else if (active.kind === "retired") {
        const on = !this.presentFiles.has(path) && this.deps.cache.lifecycle.retireHolds(active.at) && (active.inbound === true || !this.isNonSupersedableSource(path)) ? 1 : 0;
        parts.push(`r:${path}:${on}:${active.inbound ? 1 : 0}:${active.doomed?.prNumber ?? ""}:${active.doomed?.branch ?? ""}:${active.doomed?.sha ?? ""}`);
      } else {
        parts.push(`d:${path}:${active.waitingLiveFlush ? 1 : 0}:${active.armed ? 1 : 0}:${active.recreated ? 1 : 0}:${this.presentFiles.has(path) ? 1 : 0}:${this.hasRepoFile(path) ? 1 : 0}:${this.deps.cache.get(path)?.sent ?? ""}:${active.doomed?.prNumber ?? ""}:${active.doomed?.sha ?? ""}`);
      }
    }
    return parts.join("|");
  }

  private visibleFlight(): typeof this.flight {
    return this.visibleFlightOf(this.flight);
  }

  private visibleFlightOf(flight: Flight | null): Flight | null {
    if (!flight) return null;
    const stamp = this.visibleFlightStamp();
    if (this.cachedVisibleFlight?.raw === flight && this.cachedVisibleFlight.stamp === stamp) {
      return this.cachedVisibleFlight.value;
    }
    let nextPaths: NonNullable<GroupsRead["paths"]> | null = null;
    for (const repoPath in flight.paths) {
      const here = this.vaultPathFor(repoPath);
      if (this.isSupersededDraftSource(here)) {
        nextPaths ??= { ...flight.paths };
        delete nextPaths[repoPath];
        continue;
      }
      const orig = flight.paths[repoPath];
      const filtered = this.filterDoomedEntries(here, orig);
      if (filtered !== orig) {
        nextPaths ??= { ...flight.paths };
        if (filtered && filtered.length > 0) nextPaths[repoPath] = [...filtered];
        else delete nextPaths[repoPath];
      }
    }
    const value = nextPaths ? { ...flight, paths: nextPaths } : flight;
    this.cachedVisibleFlight = { raw: flight, stamp, value };
    return value;
  }

  hasOpenDraft(path: string): boolean {
    return this.draftFor(path) !== undefined || this.theirReview(path) !== undefined;
  }

  wasRecentlyClosedDraft(path: string): boolean {
    if (this.hasOpenDraft(path)) return false;
    return this.deps.cache.wasRecentlyAbandonedDraft(path);
  }

  clearRecentlyClosedDraft(path: string): void {
    this.deps.cache.clearAbandonedDraftTombstone(path);
  }

  private sanitizeStatusForDoomedDraft(path: string, review: ReviewStatus): ReviewStatus {
    return sanitizeDoomedReviewStatus(review, {
      info: this.doomedDraftFor(path),
      stayOn: this.stayOnCheck?.() === true,
      viewer: this.deps.viewerLogin?.() ?? "",
      hasOtherWriter: (prNum) => this.hasOtherWriterInDraft(path, prNum),
      present: this.presentFiles.has(path),
      cachedSent: this.deps.cache.get(path)?.sent,
    });
  }

  takeLateRetiredCloses(): LateRetiredClose[] {
    if (this.lateRetiredCloses.size === 0) return [];
    const list = [...this.lateRetiredCloses].map(([path, known]) => ({ path, known }));
    this.lateRetiredCloses.clear();
    return list;
  }

  clearInFlightPath(path: string, branch: string | null = null, prNumber: number | null = null): void {
    const repoPath = this.deps.documentFor(path)?.path ?? path;
    const closed = { branch, prNumber };
    if (branch !== null || prNumber !== null) {
      this.deps.cache.noteClosedDraft(path, branch, prNumber);
    } else {
      this.deps.cache.noteAbandonedDraft(path);
    }
    const knownReview = this.statuses.get(path)?.review ?? null;
    const matchesKnown =
      knownReview === null ||
      (branch === null && prNumber === null) ||
      matchesClosedDraftGuard(closed, { branch: knownReview.reviewBranch ?? "", prNumber: knownReview.pr?.number ?? null });
    if (matchesKnown) {
      this.statuses.delete(path);
      this.learnedAt.delete(path);
    }
    if (this.flight && repoPath in this.flight.paths) {
      const nextPaths = { ...this.flight.paths };
      const kept = (nextPaths[repoPath] ?? []).filter((one) => !matchesClosedDraftGuard(closed, one));
      if (kept.length > 0) nextPaths[repoPath] = kept;
      else delete nextPaths[repoPath];
      this.flight = { ...this.flight, paths: nextPaths };
    }
    this.cachedVisibleFlight = null;
    this.set({});
  }

  missingFiles(): readonly CopyInFile[] {
    return this.notHere;
  }

  copyOptions(): CopyInOptions {
    return { commit: this.commit, others: this.otherFiles, attachments: this.otherAttachments };
  }

  checkpoint(): void {
    this.deps.cache.flush();
  }

  copiedFrom(path: string, sha: string): void {
    this.deps.cache.copiedFrom(path, sha);
  }

  copying(progress: { done: number; total: number } | null): void {
    this.current = { ...this.current, copying: progress };
    this.listeners.forEach((listener) => listener());
  }

  missingSkipped(): readonly string[] {
    return this.notHereSkipped;
  }

  private movedFrom(place: string): boolean {
    if (this.disposed) return true;
    if ((this.deps.place?.() ?? "") === place) return false;
    this.again = { scheduled: false, fresh: false };
    return true;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private keyOf(change: LocalChange): string {
    return `${change.kind}|${change.sha}|${change.repoSha ?? ""}`;
  }

  private draftSigOf(path: string, branch: string | null | undefined): string | undefined {
    if (!this.flight || !branch) return undefined;
    const repoPath = this.deps.documentFor(path)?.path ?? path;
    const entry = this.flight.paths[repoPath]?.find((one) => one.branch === branch);
    return entry ? `${entry.docBlobSha ?? ""}\0${entry.lastCommitAt ?? ""}` : undefined;
  }

  private fresh(change: LocalChange): boolean {
    const known = this.statuses.get(change.path);
    return known !== undefined && known.light !== true && known.key === this.keyOf(change) && this.now() - known.at < STATUS_TTL_MS;
  }

  isLearned(path: string): boolean {
    const now = this.now();
    const at = this.learnedAt.get(path);
    if (at !== undefined && now - at < LEARN_GRACE_MS) return true;
    return this.watched?.path === path && this.watched.learnedAt !== null && now - this.watched.learnedAt < LEARN_GRACE_MS;
  }

  private isStaleDraftDowngrade(path: string, incoming: PrInfo | null | undefined): boolean {
    const learned = this.learnedAt.get(path);
    if (learned === undefined || this.now() - learned >= LEARN_GRACE_MS) return false;
    const current = this.statuses.get(path)?.review?.pr ?? null;
    if (!current || current.state === "merged" || current.state === "closed" || current.isDraft || current.state === "draft") return false;
    if (!incoming || incoming.state === "merged" || incoming.state === "closed") return false;
    return incoming.number === current.number && (incoming.isDraft || incoming.state === "draft");
  }

  private async ask(changes: readonly LocalChange[], mode: "look" | "step" = "look", fresh = false): Promise<{ failedReads: Set<string>; limited: Limited | null }> {
    const failedReads = new Set<string>();
    let limited: Limited | null = null;
    const place = this.deps.place?.() ?? "";
    const active = this.deps.activePath?.() ?? null;
    const numbered = this.deps.review.details
      ? changes.flatMap((change) => {
          const known = this.statuses.get(change.path);
          const light = known?.review?.pr;
          const doc = this.deps.documentFor(change.path);
          if (!known || !light || !doc || light.group) return [];
          if (change.path === active || known.review?.saver?.state === "waiting") return [];
          return [{ change, known, light, repo: doc.repo }];
        })
      : [];
    const runStatus = async (list: readonly LocalChange[]): Promise<void> => {
      if (list.length === 0) return;
      let next = 0;
      let halted = false;
      const worker = async (): Promise<void> => {
        for (let at = next++; at < list.length; at = next++) {
          const change = list[at]!;
          const doc = this.deps.documentFor(change.path);
          if (!doc) continue;
          if (halted) {
            failedReads.add(change.path);
            continue;
          }
          const askEpoch = this.behindCleared.get(change.path)?.epoch ?? 0;
          const rawReview = await this.deps.review.status(doc);
          if ((this.deps.place?.() ?? "") !== place || this.disposed) return;
          if (rawReview === null) {
            failedReads.add(change.path);
            if (mode === "step") halted = true;
            continue;
          }
          const review = this.sanitizeBehindSaver(change.path, this.sanitizeStatusForDoomedDraft(change.path, rawReview), askEpoch);
          if (this.isStaleDraftDowngrade(change.path, review.pr)) {
            const current = this.statuses.get(change.path);
            if (current) {
              this.setStatus(
                change.path,
                {
                  ...current,
                  key: this.keyOf(change),
                  review: current.review ? { ...current.review, ...(review.saver ? { saver: review.saver } : {}) } : current.review,
                },
                askEpoch,
              );
            }
            continue;
          }
          const prevKnownPr = this.statuses.get(change.path)?.review?.pr;
          const keepDirty =
            prevKnownPr?.mergeableState === "dirty" &&
            review.pr != null &&
            review.pr.number === prevKnownPr.number &&
            (review.pr.mergeableState === undefined || review.pr.mergeableState === "unknown");
          const finalReview = keepDirty && review.pr ? { ...review, pr: { ...review.pr, mergeableState: "dirty" as const } } : review;
          const draftSig = this.draftSigOf(change.path, finalReview.reviewBranch);
          this.setStatus(change.path, { key: this.keyOf(change), at: this.now(), review: finalReview, mainSha: change.repoSha ?? "", ...(draftSig === undefined ? {} : { draftSig }) }, askEpoch);
        }
      };
      await Promise.all(Array.from({ length: Math.min(ASK_AT_ONCE, list.length) }, worker));
    };
    const given = new Set<string>();
    const remaining = this.detailsLimitedUntil - this.now();
    const numberedPaths = new Set(numbered.map((one) => one.change.path));
    const preStatus = remaining <= 0 && numbered.length > 0 ? changes.filter((change) => !numberedPaths.has(change.path)) : [];
    const preStatusPaths = new Set(preStatus.map((change) => change.path));
    const preStatusTask = runStatus(preStatus);
    if (remaining > 0 && numbered.length > 0) {
      limited = { retryAfterMs: remaining, by: this.detailsLimitedBy };
      if (mode === "look") for (const { change } of numbered) given.add(change.path);
    } else if (numbered.length > 0) {
      this.detailsLimitedUntil = 0;
      if (fresh) this.deps.review.invalidateDetails?.(numbered[0]!.repo);
      for (const at of [...numbered.keys()].filter((i) => i % DETAILS_PER_REQUEST === 0)) {
        const run = numbered.slice(at, at + DETAILS_PER_REQUEST);
        const epochByPath = new Map(run.map((one) => [one.change.path, this.behindCleared.get(one.change.path)?.epoch ?? 0]));
        const details = await this.deps.review.details!(run[0]!.repo, run.map((one) => one.light.number));
        if ((this.deps.place?.() ?? "") !== place || this.disposed) {
          await preStatusTask;
          return { failedReads, limited };
        }
        if (details === null) break;
        if (!(details instanceof Map)) {
          if (typeof details === "object" && "limited" in details && details.limited) {
            this.detailsLimitedBy = details.by ?? "github";
            limited = { ...(details.retryAfterMs === undefined ? {} : { retryAfterMs: details.retryAfterMs }), by: this.detailsLimitedBy };
          }
          if (mode === "look") for (const { change } of numbered) given.add(change.path);
          break;
        }
        for (const { change, known, light } of run) {
          const detail = details.get(light.number);
          if (!detail) continue;
          const prevDirty = known.review?.pr?.number === light.number && known.review.pr.mergeableState === "dirty";
          const nextMergeable = prevDirty && (detail.mergeableState === undefined || detail.mergeableState === "unknown") ? "dirty" : detail.mergeableState;
          const pr: PrInfo = { ...detail, ...(nextMergeable === undefined ? {} : { mergeableState: nextMergeable }), url: light.url || detail.url, authorLogin: light.authorLogin ?? detail.authorLogin ?? null, ...(light.group ? { group: light.group } : {}) };
          const rowEpoch = epochByPath.get(change.path) ?? 0;
          if (this.isStaleDraftDowngrade(change.path, pr)) {
            const current = this.statuses.get(change.path);
            if (current) this.setStatus(change.path, { ...current, key: this.keyOf(change) }, rowEpoch);
            given.add(change.path);
            continue;
          }
          const draftSig = this.draftSigOf(change.path, known.review?.reviewBranch);
          this.setStatus(change.path, { key: this.keyOf(change), at: this.now(), review: { reviewBranch: known.review?.reviewBranch ?? null, pr }, withoutSaver: true, mainSha: change.repoSha ?? "", ...(draftSig === undefined ? {} : { draftSig }) }, rowEpoch);
          given.add(change.path);
        }
      }
    }
    await preStatusTask;
    if ((this.deps.place?.() ?? "") !== place || this.disposed) return { failedReads, limited };
    if (limited !== null && mode === "look") return { failedReads, limited };
    await runStatus(changes.filter((change) => !given.has(change.path) && !preStatusPaths.has(change.path)));
    return { failedReads, limited };
  }

  private syncGroupDraft(pr: PrInfo | null | undefined): void {
    if (!pr || pr.number <= 0 || !this.groupsRead.on) return;
    const isDraft = pr.isDraft || pr.state === "draft";
    let changed = false;
    const next: Record<string, GroupOverview> = {};
    for (const [branch, one] of Object.entries(this.groupsRead.overviews)) {
      if (one.prNumber === pr.number && one.isDraft !== isDraft) {
        next[branch] = { ...one, isDraft };
        changed = true;
      } else {
        next[branch] = one;
      }
    }
    if (changed) this.groupsRead = { ...this.groupsRead, overviews: next };
  }

  private async verifyReviews(targets: readonly VerifyTarget[]): Promise<Limited | null> {
    if (targets.length === 0) return null;
    const place = this.deps.place?.() ?? "";
    const remaining = this.detailsLimitedUntil - this.now();
    if (remaining > 0) return { retryAfterMs: remaining, by: this.detailsLimitedBy };
    this.detailsLimitedUntil = 0;
    const needsStatus = (target: VerifyTarget): boolean => target.fromStale || target.downgraded === true;
    const learnedBefore = new Map(targets.map((target) => [target.change.path, this.learnedAt.get(target.change.path)]));
    const epochBefore = new Map(targets.map((target) => [target.change.path, this.behindCleared.get(target.change.path)?.epoch ?? 0]));
    const superseded = (path: string): boolean => this.learnedAt.get(path) !== learnedBefore.get(path);
    const applyFallback = (target: VerifyTarget): void => {
      if (superseded(target.change.path)) return;
      this.learnedAt.delete(target.change.path);
      this.setStatus(
        target.change.path,
        { key: this.keyOf(target.change), at: this.now(), review: target.fallback, light: true },
        epochBefore.get(target.change.path) ?? 0,
      );
    };
    const verifyViaStatus = async (list: readonly VerifyTarget[]): Promise<void> => {
      for (const target of list) {
        const doc = this.deps.documentFor(target.change.path);
        if (!doc) continue;
        const askEpoch = this.behindCleared.get(target.change.path)?.epoch ?? 0;
        const rawReview = await this.deps.review.status(doc);
        if ((this.deps.place?.() ?? "") !== place || this.disposed) return;
        if (rawReview === null || superseded(target.change.path)) continue;
        const review = this.sanitizeBehindSaver(target.change.path, this.sanitizeStatusForDoomedDraft(target.change.path, rawReview), askEpoch);
        const pr = review.pr && review.pr.number === target.pr.number && target.pr.group && !review.pr.group ? { ...review.pr, group: target.pr.group } : review.pr;
        if (this.isStaleDraftDowngrade(target.change.path, pr)) continue;
        const nextReview = pr === review.pr ? review : { ...review, pr };
        const draftSig = this.draftSigOf(target.change.path, nextReview.reviewBranch);
        this.setStatus(
          target.change.path,
          { key: this.keyOf(target.change), at: this.now(), review: nextReview, mainSha: target.change.repoSha ?? "", ...(draftSig === undefined ? {} : { draftSig }) },
          askEpoch,
        );
        this.syncGroupDraft(pr);
        if (!pr || pr.state === "merged" || pr.state === "closed") this.learnedAt.delete(target.change.path);
      }
    };
    const numbered = targets.flatMap((target) => {
      const doc = this.deps.documentFor(target.change.path);
      return doc ? [{ target, repo: doc.repo }] : [];
    });
    if (!this.deps.review.details) {
      const statusOnes: VerifyTarget[] = [];
      for (const { target } of numbered) {
        if (needsStatus(target)) statusOnes.push(target);
        else applyFallback(target);
      }
      await verifyViaStatus(statusOnes.slice(0, LOOK_BUDGET));
      return null;
    }
    const missing: VerifyTarget[] = [];
    for (let at = 0; at < numbered.length; at += DETAILS_PER_REQUEST) {
      const run = numbered.slice(at, at + DETAILS_PER_REQUEST);
      const numbers = [...new Set(run.map((one) => one.target.pr.number))];
      this.deps.review.invalidateDetails?.(run[0]!.repo, numbers);
      const details = await this.deps.review.details(run[0]!.repo, numbers);
      if ((this.deps.place?.() ?? "") !== place || this.disposed) return null;
      if (details === null) {
        const statusOnes: VerifyTarget[] = [];
        for (const { target } of numbered.slice(at)) {
          if (needsStatus(target)) statusOnes.push(target);
          else applyFallback(target);
        }
        await verifyViaStatus(statusOnes.slice(0, LOOK_BUDGET));
        return null;
      }
      if (!(details instanceof Map)) {
        if (typeof details === "object" && "limited" in details && details.limited) {
          this.detailsLimitedBy = details.by ?? "github";
          return { ...(details.retryAfterMs === undefined ? {} : { retryAfterMs: details.retryAfterMs }), by: this.detailsLimitedBy };
        }
        return null;
      }
      for (const { target } of run) {
        if (superseded(target.change.path)) continue;
        const targetEpoch = epochBefore.get(target.change.path) ?? 0;
        const detail = details.get(target.pr.number);
        if (!detail) {
          if (needsStatus(target)) missing.push(target);
          else applyFallback(target);
          continue;
        }
        if (detail.state === "merged" || detail.state === "closed") {
          this.learnedAt.delete(target.change.path);
          const endedReview: ReviewStatus | null = target.fallback?.pr?.number === target.pr.number ? { reviewBranch: null, pr: detail, ...(target.known.review?.saver ? { saver: target.known.review.saver } : {}) } : target.fallback;
          this.setStatus(target.change.path, { key: this.keyOf(target.change), at: this.now(), review: endedReview, light: true }, targetEpoch);
          continue;
        }
        const mergedPr: PrInfo = { ...detail, url: target.pr.url || detail.url, authorLogin: target.pr.authorLogin ?? detail.authorLogin ?? null, ...(target.pr.group ? { group: target.pr.group } : {}) };
        if (this.isStaleDraftDowngrade(target.change.path, mergedPr)) continue;
        const draftSig = this.draftSigOf(target.change.path, target.known.review?.reviewBranch);
        this.setStatus(
          target.change.path,
          {
            key: this.keyOf(target.change),
            at: this.now(),
            review: { reviewBranch: target.known.review?.reviewBranch ?? null, pr: mergedPr, ...(target.known.review?.saver ? { saver: target.known.review.saver } : {}) },
            withoutSaver: true,
            mainSha: target.change.repoSha ?? "",
            ...(draftSig === undefined ? {} : { draftSig }),
          },
          targetEpoch,
        );
        this.syncGroupDraft(mergedPr);
      }
    }
    if (missing.length > 0) await verifyViaStatus(missing.slice(0, LOOK_BUDGET));
    return null;
  }

  private rowOf(change: LocalChange): ChangeRow | null {
    const doc = this.deps.documentFor(change.path);
    if (!doc) return null;
    const known = this.statuses.get(change.path);
    const review = known?.review ?? null;
    const entry = entryFor(change, review, this.deps.openComments?.(change.path) ?? 0);
    const theirs = this.theirs?.get(change.path);
    const entryCache = this.deps.cache.get(change.path);
    const hasLocalViewerEdit =
      change.kind === "deleted" || this.deps.editedHere?.().has(change.path) === true
        ? true
        : !(this.deps.isOwnWrite?.(change.path) === true || (entryCache !== undefined && agreedOf(entryCache) === entryCache.sha));
    return {
      change,
      doc,
      review,
      entry,
      unit: entry ?? draftEntry(change, theirs),
      hasLocalViewerEdit,
      ...(theirs ? { theirs } : {}),
      ...(known ? {} : { unread: true }),
      ...(known?.light ? { light: true as const } : {}),
    };
  }

  private applyFlight(changes: readonly LocalChange[]): { detailed: LocalChange[]; verify: VerifyTarget[] } {
    const flight = this.visibleFlight();
    const detailed: LocalChange[] = [];
    const verify: VerifyTarget[] = [];
    if (!flight) return { detailed, verify };
    const login = this.deps.viewerLogin?.() ?? null;
    const active = this.deps.activePath?.() ?? null;
    const now = this.now();
    let prPaths: Map<number, Set<string>> | null = null;
    const listedElsewhere = (prNumber: number, repoPath: string): boolean => {
      if (prPaths === null) {
        prPaths = new Map();
        for (const path in flight.paths) for (const entry of flight.paths[path]!) if (typeof entry.prNumber === "number" && entry.prNumber > 0) {
          let paths = prPaths.get(entry.prNumber);
          if (!paths) { paths = new Set(); prPaths.set(entry.prNumber, paths); }
          paths.add(path);
        }
      }
      const paths = prPaths.get(prNumber);
      if (!paths) return false;
      for (const path of paths) if (path !== repoPath) return true;
      return false;
    };
    for (const change of changes) {
      const known = this.statuses.get(change.path);
      const repoPath = this.deps.documentFor(change.path)?.path ?? change.path;
      const there = flight.paths[repoPath];
      const batch: BatchReview = reviewFromInFlight(there, login, flight.overviews, flight.saves);
      const listed = there !== undefined;
      const light = batch.review?.pr ?? null;
      const was = known?.review?.pr ?? null;
      const wasOpen = was !== null && was.state !== "merged" && was.state !== "closed";
      const waiting = known?.review?.saver?.state === "waiting";
      const needsActiveSaver = change.path === active && known?.withoutSaver === true;
      const learned = this.learnedAt.get(change.path);
      const withinGrace = learned !== undefined && now - learned < LEARN_GRACE_MS;
      const keepSaver = waiting ? known?.review?.saver : undefined;
      const nextReview: ReviewStatus | null = batch.review
        ? keepSaver
          ? { ...batch.review, saver: keepSaver }
          : batch.review
        : keepSaver
          ? { reviewBranch: null, pr: null, saver: keepSaver }
          : null;
      const droppedOpen = wasOpen && light === null;
      const downgradedOpen = wasOpen && !was.isDraft && was.state !== "draft" && light !== null && light.number === was.number && light.isDraft;
      if (flight.stale && known) {
        if (droppedOpen || downgradedOpen) {
          this.setStatus(change.path, { ...known, key: this.keyOf(change) });
          if (downgradedOpen) this.syncGroupDraft(was);
          const readyToVerify = !withinGrace && was.number > 0 && now - known.at >= STATUS_TTL_MS;
          const levelExpired = this.levelAt === null || now - this.levelAt >= DETAIL_TTL_MS;
          if (readyToVerify && (listed || levelExpired)) {
            verify.push({ change, known, pr: was, fallback: nextReview, fromStale: true, downgraded: downgradedOpen });
          }
          continue;
        }
        if (!listed && this.levelAt !== null && now - this.levelAt < DETAIL_TTL_MS) {
          this.setStatus(change.path, { ...known, key: this.keyOf(change) });
          continue;
        }
      }
      if (known && withinGrace && (light?.number !== was?.number || light?.isDraft !== was?.isDraft)) {
        if (was && light && was.number === light.number && was.isDraft !== light.isDraft) this.syncGroupDraft(was);
        continue;
      }
      if (!flight.stale && known && was && was.number > 0 && ((droppedOpen && !was.group && !listedElsewhere(was.number, repoPath)) || downgradedOpen)) {
        this.setStatus(change.path, { ...known, key: this.keyOf(change) });
        if (downgradedOpen) this.syncGroupDraft(was);
        verify.push({ change, known, pr: was, fallback: nextReview, fromStale: false, downgraded: downgradedOpen });
        continue;
      }
      if (known && known.light !== true && !waiting && !needsActiveSaver && !was && !light && !known.review?.reviewBranch && !batch.review && now - known.at < DETAIL_TTL_MS) {
        this.setStatus(change.path, { ...known, key: this.keyOf(change) });
        continue;
      }
      const draftSig = this.draftSigOf(change.path, batch.review?.reviewBranch ?? known?.review?.reviewBranch);
      const mainSha = change.repoSha ?? "";
      const mainChanged = known !== undefined && known.light !== true && known.mainSha !== undefined && known.mainSha !== mainSha && was !== null;
      const dirtyMoved = was?.mergeableState === "dirty" && draftSig !== undefined && known?.draftSig !== draftSig;
      const liveMainDiverged = this.deps.isLive?.(change.path) === true && (change.mainMoved || (change.repoSha !== null && change.baseUnknown));
      const choiceMoved = (this.current.choices.has(change.path) || liveMainDiverged) && light !== null && draftSig !== undefined && known?.draftSig !== draftSig;
      const expiredDirty = was?.mergeableState === "dirty" && known !== undefined && known.light !== true && now - known.at >= DETAIL_TTL_MS;
      const draftMainMoved = change.mainMoved && light !== null && !light.group && (known === undefined || known.light === true || mainChanged);
      if (known && known.light !== true && !waiting && !needsActiveSaver && !dirtyMoved && !choiceMoved && !mainChanged && was && light && was.number === light.number && was.isDraft === light.isDraft && now - known.at < DETAIL_TTL_MS) {
        const keepSig = draftSig ?? known.draftSig;
        this.setStatus(change.path, { ...known, key: this.keyOf(change), ...(keepSig === undefined ? {} : { draftSig: keepSig }), review: { reviewBranch: batch.review!.reviewBranch ?? known.review?.reviewBranch ?? null, pr: { ...was, ...(light.group ? { group: light.group, mergeableState: light.mergeableState } : {}) }, ...(known.review?.saver ? { saver: known.review.saver } : {}) } });
        continue;
      }
      const stickyDirty =
        was !== null &&
        was.mergeableState === "dirty" &&
        nextReview?.pr != null &&
        nextReview.pr.number === was.number &&
        nextReview.pr.mergeableState === undefined;
      const preservedReview: ReviewStatus | null = stickyDirty && nextReview?.pr
        ? { ...nextReview, pr: { ...nextReview.pr, mergeableState: "dirty" } }
        : nextReview;
      this.setStatus(change.path, { key: this.keyOf(change), at: now, review: preservedReview, light: true, ...(draftSig === undefined ? {} : { draftSig }) });
      if (batch.needsDetail || waiting || needsActiveSaver || dirtyMoved || choiceMoved || expiredDirty || (mainChanged && light !== null) || draftMainMoved) detailed.push(change);
    }
    return { detailed, verify };
  }

  private async rowsFor(changes: LocalChange[], fresh = false): Promise<{ rows: ChangeRow[]; limited: Limited | null }> {
    const listed = new Set(changes.map((change) => change.path));
    for (const path of [...this.statuses.keys()]) if (!listed.has(path)) this.statuses.delete(path);
    for (const path of [...this.learnedAt.keys()]) if (!this.statuses.has(path)) this.learnedAt.delete(path);
    const active = this.deps.activePath?.() ?? null;
    const place = this.deps.place?.() ?? "";
    const applied = this.flight ? this.applyFlight(changes) : { detailed: [], verify: [] };
    let limited = await this.verifyReviews(applied.verify);
    if ((this.deps.place?.() ?? "") !== place || this.disposed) {
      this.statuses.clear();
      this.learnedAt.clear();
      this.behindCleared.clear();
      return { rows: [], limited: null };
    }
    const wanted = [...applied.detailed].sort((a, b) => Number(b.path === active) - Number(a.path === active));
    if (limited === null) {
      const asked = await this.ask(wanted.slice(0, LOOK_BUDGET), "look", fresh);
      limited = asked.limited;
    }
    if ((this.deps.place?.() ?? "") !== place) {
      this.statuses.clear();
      this.learnedAt.clear();
      this.behindCleared.clear();
    }
    const rows = changes.flatMap((change) => this.rowOf(change) ?? []);
    if (limited !== null) return { rows, limited };
    if (wanted.length > LOOK_BUDGET) this.lookLater(FILL_IN_MS);
    else if (this.flight) {
      const wait = this.asking.after({ stale: this.flight.stale && !((this.flight.unscanned ?? 0) > 0), ...(this.flight.unscanned === undefined ? {} : { unscanned: this.flight.unscanned }) }, this.holding);
      if (wait !== null) this.lookLater(wait);
    } else if (!this.draftsChecked || changes.some((change) => !this.statuses.has(change.path))) this.lookLater(this.jitterRetry(RETRY_MS));
    return { rows, limited: null };
  }

  watchUnchanged(path: string | null): void {
    if (path === null || this.row(path)) {
      this.watched = null;
      return;
    }
    if (this.watched?.path === path) return;
    this.watched = { path, review: null, read: false, version: 0, learnedAt: null };
    void this.readWatched(true);
  }

  private async readWatched(first = false): Promise<void> {
    const watched = this.watched;
    if (!watched || this.disposed || this.current.busy || this.row(watched.path)) return;
    const doc = this.deps.documentFor(watched.path);
    if (!doc) return;
    const listed = (this.visibleFlight()?.paths[doc.path]?.length ?? 0) > 0;
    if (!first && !listed && !this.ownOpen(watched.review) && watched.review?.saver?.state !== "waiting" && this.sentTo(watched.path) === null) return;
    const place = this.deps.place?.() ?? "";
    const version = watched.version;
    const readEpoch = this.behindCleared.get(watched.path)?.epoch ?? 0;
    const rawReview = await this.deps.review.status(doc);
    if (rawReview === null || this.watched !== watched || watched.version !== version || this.disposed || (this.deps.place?.() ?? "") !== place) return;
    const review = this.sanitizeBehindSaver(watched.path, rawReview, readEpoch);
    if (this.heldByStep(watched, review.pr)) return;
    watched.review = review;
    watched.read = true;
    this.listeners.forEach((listener) => listener());
  }

  private ownOpen(review: ReviewStatus | null): boolean {
    const pull = review?.pr;
    const viewer = this.deps.viewerLogin?.();
    return !!pull && (pull.state === "open" || pull.state === "draft") && viewer !== undefined && !isAnotherAuthor(pull.authorLogin, viewer);
  }

  private heldByStep(watched: Watched, heard: PrInfo | null | undefined): boolean {
    if (watched.learnedAt === null || this.now() - watched.learnedAt >= LEARN_GRACE_MS) return false;
    const known = watched.review?.pr ?? null;
    return (heard?.number ?? null) !== (known?.number ?? null) || (heard?.isDraft ?? null) !== (known?.isDraft ?? null);
  }

  unchangedRow(path: string): ChangeRow | undefined {
    const watched = this.watched;
    if (!watched || watched.path !== path || this.row(path)) return undefined;
    const review = watched.review;
    const pull = review?.pr;
    if (!review || !pull || (pull.state !== "open" && pull.state !== "draft")) return undefined;
    if (pull.group || this.groupOf(path)) return undefined;
    const viewer = this.deps.viewerLogin?.();
    if (viewer === undefined || isAnotherAuthor(pull.authorLogin, viewer)) return undefined;
    const doc = this.deps.documentFor(path);
    if (!doc) return undefined;
    const change = { kind: "edited" as const, path, sha: "", repoSha: null, mainMoved: false, baseUnknown: true, base: null };
    const entry = entryFor(change, review, this.deps.openComments?.(path) ?? 0);
    return entry ? { change, doc, review, entry, unit: entry, unchanged: true } : undefined;
  }

  private async readUnchanged(row: ChangeRow): Promise<ChangeRow> {
    const watched = this.watched?.path === row.change.path ? this.watched : null;
    const place = this.deps.place?.() ?? "";
    const review = await this.deps.review.status(row.doc);
    if (review !== null && watched && this.watched === watched && !this.disposed && (this.deps.place?.() ?? "") === place) {
      const current = watched.review?.pr ?? null;
      const staleDowngrade =
        watched.learnedAt !== null &&
        this.now() - watched.learnedAt < LEARN_GRACE_MS &&
        current !== null &&
        current.state !== "merged" &&
        current.state !== "closed" &&
        !current.isDraft &&
        current.state !== "draft" &&
        review.pr !== null &&
        review.pr.state !== "merged" &&
        review.pr.state !== "closed" &&
        review.pr.number === current.number &&
        (review.pr.isDraft || review.pr.state === "draft");
      if (!staleDowngrade) {
        watched.review = review;
        watched.read = true;
        watched.version++;
      }
    }
    const now = review ?? row.review;
    return this.unchangedRow(row.change.path) ?? { ...row, review: now, entry: entryFor(row.change, now, this.deps.openComments?.(row.change.path) ?? 0) };
  }

  async read(rows: readonly ChangeRow[]): Promise<ChangeRow[]> {
    const asks = this.ask(rows.filter((row) => !row.unchanged).map((row) => row.change).filter((change) => !this.fresh(change)), "step");
    const unchanged = new Map((await Promise.all(rows.filter((row) => row.unchanged).map((row) => this.readUnchanged(row)))).map((row) => [row.change.path, row]));
    const { failedReads: failed } = await asks;
    const fresh = rows.map((row) => (row.unchanged ? (unchanged.get(row.change.path) ?? row) : failed.has(row.change.path) ? { ...(this.rowOf(row.change) ?? row), unchecked: true } : (this.rowOf(row.change) ?? row)));
    const by = new Map(fresh.filter((row) => !row.unchanged).map((row) => [row.change.path, row]));
    this.set({ rows: this.current.rows.map((row) => by.get(row.change.path) ?? row) });
    return fresh;
  }

  async readFromInFlight(rows: readonly ChangeRow[]): Promise<ChangeRow[]> {
    const place = this.deps.place?.() ?? "";
    const mapFresh = (): boolean => this.flight !== null && !this.flight.stale && this.levelAt !== null && this.now() - this.levelAt < STATUS_TTL_MS;
    if (!mapFresh() && this.deps.groups) {
      const groups = await this.readGroups();
      if ((this.deps.place?.() ?? "") !== place || this.disposed) return this.read(rows);
      if (groups.kind === "rate_limited") {
        this.enterRateLimit(groups.retryAfterMs, {}, "groups", limitCauseOf([groups]));
        return rows.map((row) => ({ ...row, unchecked: true }));
      }
      const asked = this.keepFuller(this.readFlight(groups));
      if (asked) {
        this.flight = asked;
        this.draftsChecked = true;
        if (!asked.stale) this.levelAt = this.now();
      }
    }
    if (!mapFresh()) return this.read(rows);
    const changes = rows.filter((row) => !row.unchanged).map((row) => row.change);
    const { verify } = this.applyFlight(changes);
    const limited = await this.verifyReviews(verify);
    const unchanged = new Map((await Promise.all(rows.filter((row) => row.unchanged).map((row) => this.readUnchanged(row)))).map((row) => [row.change.path, row]));
    const fresh = rows.map((row) => (row.unchanged ? (unchanged.get(row.change.path) ?? row) : (this.rowOf(row.change) ?? row)));
    const by = new Map(fresh.filter((row) => !row.unchanged).map((row) => [row.change.path, row]));
    const nextRows = this.current.rows.map((row) => by.get(row.change.path) ?? row);
    if (limited !== null) {
      this.enterRateLimit(limited.retryAfterMs, { rows: nextRows }, "details", limitCauseOf([limited]));
    } else {
      this.set({ rows: nextRows });
    }
    return fresh;
  }

  rebased(path: string, sha: string | null): void {
    this.deps.cache.rebased(path, sha);
    this.deps.cache.save();
    if (sha === null) return;
    const file = this.states?.files.get(path);
    const now = file && rebasedOnto(file, sha);
    if (!this.states || !now || now === file) return;
    this.states = { ...this.states, files: new Map(this.states.files).set(path, now) };
    const change = changeOf(now);
    if (change) this.set({ rows: this.current.rows.map((one) => (one.change.path === path ? { ...one, change } : one)) });
  }

  landed(path: string): void {
    const file = this.states?.files.get(path);
    if (!this.states || !file) return;
    const now = broughtIn(file);
    this.states = { ...this.states, files: new Map(this.states.files).set(path, now) };
    if (this.refreshing) this.landedWhileLooking.set(path, { over: file.sha, sha: now.sha });
    this.redraw();
  }

  readOnly(): boolean {
    return this.denied;
  }

  offline(): boolean {
    return this.current.phase === "offline";
  }

  githubLost(): boolean {
    return this.cutOff && this.current.phase === "offline";
  }

  accessLost(): boolean {
    return this.lost && this.current.phase === "offline";
  }

  writesOff(repo: string): string | null {
    return writesOffWords(this.offline(), this.denied, repo, this.accessLost(), this.githubLost());
  }

  publishQuota(): PublishQuota | null {
    return this.quota;
  }

  wroteOk(): void {
    if (!this.denied) return;
    this.denied = false;
    this.set({});
  }

  learnSame(path: string, sha: string, repoSha: string, by?: "server"): void {
    this.localRenames.confirmOnRepo(path);
    this.deps.cache.sameAs(path, sha, repoSha, by);
    this.deps.cache.save();
  }

  attachmentSha(vaultPath: string): string | null | undefined {
    return this.attachmentShas === null ? undefined : (this.attachmentShas.get(vaultPath) ?? null);
  }

  holdOf(path: string): string | null {
    return this.deps.heldWhy?.(path) ?? null;
  }

  toldWords(path: string): string | null {
    return this.toldOf(path).join(" ") || null;
  }

  private overlappingOf(path: string, repoSha: string | null): boolean | undefined {
    if (this.current.choices.has(path)) return true;
    const known = this.statuses.get(path);
    const pr = known?.review?.pr;
    if (!pr || pr.state === "merged" || pr.state === "closed") return undefined;
    if (pr.mergeableState === "dirty") return true;
    if (
      known?.light !== true &&
      repoSha !== null &&
      known?.mainSha === repoSha &&
      (pr.mergeableState === "clean" || pr.mergeableState === "blocked")
    ) {
      return false;
    }
    return undefined;
  }

  sentSha(path: string): string | null {
    const entry = this.deps.cache.get(path);
    if (entry !== undefined) return entry.sent ?? null;
    return this.deps.cache.getRemoved(path)?.sent ?? null;
  }

  sentTo(path: string): ReviewKey | null {
    return (this.deps.cache.get(path)?.sentTo as ReviewKey | undefined) ?? null;
  }

  reviewOf(path: string): ReviewKey | null {
    const group = this.groupOf(path)?.group;
    if (group) return `group:${group.overview.prNumber}`;
    const row = this.row(path);
    return reviewKey(row?.review?.pr) ?? (typeof row?.theirs?.prNumber === "number" ? `pr:${row.theirs.prNumber}` : null);
  }

  learnSent(path: string, sha: string | null, to: ReviewKey | null = null, agreement: { agreed?: string; commit?: string } = {}): void {
    this.deps.cache.sentAs(path, sha, to, sha === null ? {} : { ...agreement, at: this.now() });
    this.deps.cache.save();
  }

  learnSentMany(sent: Iterable<readonly [string, string | null, (ReviewKey | null)?, { agreed?: string; commit?: string }?]>): void {
    for (const [path, sha, to, agreement] of sent) this.deps.cache.sentAs(path, sha, to ?? null, sha === null ? {} : { ...agreement, at: this.now() });
    this.deps.cache.save();
  }

  learnAgreed(path: string, agreed: string): void {
    this.deps.cache.agreedAs(path, agreed);
    this.deps.cache.save();
  }

  placeNow(): string {
    return this.deps.place?.() ?? "";
  }

  settledDelete(path: string): void {
    this.presentFiles.delete(path);
    this.localRenames.delete(path);
    this.liveSeenPaths.delete(path);
    this.deps.cache.dropped(path);
  }
  localRenameOf(path: string): LocalRenameEntry | null { return this.localRenames.get(path); }
  clearLocalRename(path: string, from?: string): void { if (from === undefined) this.localRenames.delete(path); else this.localRenames.settled(from, path); }
  noteLocalRenameLanded(from: string, to: string): string | null { return this.localRenames.landed(from, to); }
  hasPendingLocalRenameFrom(from: string): boolean { return this.localRenames.hasPendingFrom(from, this.now(), (to) => this.sentSha(to) !== null, (path) => this.vaultHas(path)); }
  removedEntry(path: string): { sha: string; base: string | null } | null { return this.deps.cache.getRemoved(path) ?? null; }
  repoShaOf(path: string): string | null { return this.repoFiles?.get(path) ?? null; }

  row(path: string): ChangeRow | undefined {
    return this.lookups().rows.get(path);
  }

  foreignOrigin(path: string): string | null {
    return this.isForeign(path) ? this.deps.cache.foreignOrigin(path) : null;
  }

  isForeign(path: string): boolean {
    const state = this.vault()?.files.get(path)?.state;
    return state?.kind === "leftOut" && state.why === "foreign";
  }

  isForeignOrigin(path: string): boolean {
    return this.deps.cache.foreignOrigins().has(path);
  }

  adoptForeign(path: string): void {
    this.deps.cache.clearForeign([path]);
  }

  leftOutRow(path: string): ChangeRow | undefined {
    const doc = this.deps.documentFor(path);
    const file = this.vault()?.files.get(path);
    if (!doc || !file || !this.isForeign(path)) return undefined;
    const change: LocalChange = { kind: "new", path, sha: file.sha ?? "", repoSha: null, mainMoved: false, base: null, baseUnknown: false };
    return { change, doc, review: null, entry: null, unit: draftEntry(change) };
  }

  localDiscardRow(path: string, options?: { remoteDeleted?: boolean }): ChangeRow | undefined {
    if (!options?.remoteDeleted) {
      const existing = this.row(path);
      if (existing) return existing;
    }
    const doc = this.deps.documentFor(path);
    if (!doc || !this.vaultHas(path)) return undefined;
    const sha = this.vault()?.files.get(path)?.sha ?? this.cacheEntry(path)?.sha ?? "";
    const change: LocalChange = { kind: "new", path, sha, repoSha: null, mainMoved: false, base: null, baseUnknown: false };
    return { change, doc, review: null, entry: null, unit: draftEntry(change) };
  }

  isLocallyDirty(path: string): boolean {
    return this.deps.editedHere?.().has(path) === true;
  }

  private editedOnMain(path: string): boolean {
    return this.deps.editedHere?.().has(path) === true && this.deps.documentFor(path) !== null && this.hasRepoFile(path);
  }

  unsentPaths(): string[] {
    const paths = new Set(this.current.rows.filter((row) => row.change.kind !== "new" || row.entry !== null).map((row) => row.change.path));
    for (const path of this.deps.editedHere?.() ?? []) if (this.editedOnMain(path)) paths.add(path);
    return [...paths];
  }

  hasUnsentChange(path: string): boolean {
    return this.row(path)?.change.kind !== undefined || this.editedOnMain(path);
  }

  saverOf(path: string): SaverStatus | null {
    const review = this.statuses.get(path)?.review ?? (this.watched?.path === path ? this.watched.review : null);
    return review?.saver ?? null;
  }

  roomsNow(): ReadonlyMap<string, readonly (string | StatusPerson)[]> {
    return this.awareness.rooms((path) => this.vaultPathFor(path));
  }

  vaultHas(path: string): boolean {
    if (this.deps.vaultHas) return this.deps.vaultHas(path);
    return this.deps.listFiles().some((file) => file.path === path);
  }

  mtimeOf(path: string): number | undefined {
    return this.deps.cache.get(path)?.mtime;
  }

  flightAnswer(): InFlightResponse | null {
    return this.answerOf(this.visibleFlight());
  }

  flightShown(): InFlightResponse | null {
    const answered = this.flightAnswer();
    if (answered !== null || this.held === null || this.place === null || this.place !== (this.deps.place?.() ?? "")) return answered;
    return this.answerOf(this.visibleFlightOf(this.held));
  }

  private answerOf(flight: Flight | null): InFlightResponse | null {
    if (!flight) return null;
    const shown = this.pendingApplied(flight);
    const paths: Record<string, InFlightResponse["paths"][string]> = {};
    for (const path in shown.paths) {
      const here = this.vaultPathFor(path);
      if (this.deps.documentFor(here) !== null && !isHiddenPath(here)) paths[here] = shown.paths[path]!;
    }
    return { base: "", paths, ...(flight.names ? { names: flight.names } : {}), groups: this.toVaultOverviews(shown.groups) ?? {}, ...(flight.stale ? { stale: true } : {}), ...((flight.unscanned ?? 0) > 0 ? { unscanned: flight.unscanned } : {}) };
  }
}
