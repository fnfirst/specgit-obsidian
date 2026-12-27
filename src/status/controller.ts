import { holdLineOf } from "../changes/name-hold-notices";
import { DEFAULT_SERVER } from "../auth/config";
import { onceAtATime, reconnectUrl } from "../links";
import { ACCESS_LOST_WORDS, type CatchUpPreview, STATUS_DRAFT_END } from "../shared/review-flow";
import { ActionTrack, type ActionAnswer, type PanelAction, type PanelHost, type ReviewFacts, type StatusNotice, type StatusReviewer } from "../shared/status-panel";
import { canBringIn, onGitHubFiles, type VaultStates } from "../changes/vault-state";
import { type Built, panelModelFromVault, type VaultPanelBase, vaultPanelOf } from "./panel-model";
import { statusPortsOf } from "./controller-ports";
import { runAction } from "./panel-actions";
import type { ChangeRow, ChangesPhase, ChangesState, Looked } from "../changes/model";
import type { PanelState } from "../panel/model";
import type { PanelActions } from "../panel/panel";
import { factsOf } from "../review/review-api";
import { isRetiredOnGitHub, phaseOf, shownPhaseOf } from "../status";
import { activeFileOf, BaseChangeTracker } from "./base-refresh";
import { JoinsWatch } from "./joins-watch";
import { needsGitHub } from "./needs-github";
import { outdatedRooms } from "../room/outdated";
import { catchUpQuestion, collectReviewNumbers, ControllerTrackers, draftsReadOf, draftSigsOf, OptimisticRenames, reviewNumbersAt, saverSignature, SinceView, statusSignature, unchangedSignature, vaultConflictViews } from "./controller-state";
import { activeRateLimitUntil, DraftHold, HELD_RECHECK_MS } from "./draft-hold";
import { UncomputedRechecks } from "./uncomputed-recheck";
import { isOfflineHold } from "./held-rows";
import { publishQuotaSignature } from "./publish-quota";
import { askWithModal } from "./op-wiring";
import type { StatusEnv } from "./controller-env";

export { catchUpQuestion, SinceView };
export type { StatusEnv };

export const FACTS_PER_REQUEST = 50;
export const FACTS_FRESH_MS = 120_000;
const FIRST_LOOK_WAIT_MS = 15_000;
export const FACTS_RETRY_MS = 15_000;
export const FACTS_RETRY_MAX_MS = 120_000;
export const RECOVERY_JITTER_MIN_MS = 500;
export const RECOVERY_JITTER_MAX_MS = 4_000;
export { HELD_RECHECK_MS };

export interface StatusView {
  state: PanelState;
  actions: PanelActions;
}

export class StatusController {
  private readonly listeners = new Set<() => void>();
  private facts = new Map<number, ReviewFacts>();
  private factsFor = "";
  private readonly holds: DraftHold;
  private readonly trackers = new ControllerTrackers();
  private readonly renames = new OptimisticRenames();
  private readonly baseTracker = new BaseChangeTracker();
  private seq = 0;
  private asked = "";
  private askedSet = new Set<number>();
  private readAt = 0;
  private retry: unknown = null;
  private retryMs = FACTS_RETRY_MS;
  private limitedUntil = 0;
  private fullRefreshPending = false;
  private pendingRefresh = new Set<number>();
  private readonly uncomputed: UncomputedRechecks;
  private draftSigs = new Map<number, string>();
  private lastChoices = new Set<string>();
  private wasBusy = false;
  private reading: Promise<void> | null = null;
  private again = false;
  private readonly joins = new JoinsWatch((run, ms) => this.setTimer(run, ms), (handle) => this.clearTimer(handle));
  private checked: readonly string[] | null = null;
  private checkedFor = "";
  private reviewers: readonly StatusReviewer[] = [];
  private notice: StatusNotice | null = null;
  private editing: string | null = null;
  private verdict: { path: string; is: "behind" | "up_to_date" | "unknown" } | null = null;
  private previewing = "";
  private previewRead = 0;
  private previewPath: string | null = null;
  private version = 0;
  private firstLookOver = false;
  private firstLookTimer: unknown = null;
  private readonly track = new ActionTrack(() => this.changed(false));
  private vaultVersion = 0;
  private vaultBuilt: { key: unknown[]; value: VaultPanelBase } | null = null;
  private vaultToldById = new Map<string, string | null>();
  private built: { key: unknown[]; value: Built } | null = null;
  private lastView: StatusView | null = null;
  private lastViewMeta = "";
  private lastModelState: ChangesState;
  private lastModelVault: VaultStates | null;
  private watchedPath: string | null = null;
  private watchedSignature = "";
  private watchedSaver = "";
  private watchedReadPending = false;
  private units: Built["units"] = { rows: new Map(), members: new Map(), urls: new Map() };
  private disposed = false;
  private readonly stops: Array<() => void> = [];
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly modalAsk: ReturnType<typeof askWithModal>;

  private readonly openReconnect: (url: string) => void;

  constructor(private readonly env: StatusEnv) {
    this.openReconnect = onceAtATime((url) => this.env.note.openUrl(url));
    this.now = env.now ?? Date.now;
    this.random = env.random ?? Math.random;
    this.modalAsk = askWithModal(env.model.operations, env.ask);
    this.lastModelState = env.model.state();
    this.lastModelVault = env.model.vault();
    this.draftSigs = this.currentDraftSigs() ?? new Map<number, string>();
    this.lastChoices = new Set(this.lastModelState.choices.keys());
    this.uncomputed = new UncomputedRechecks({ fact: (n) => this.facts.get(n), flightPaths: () => this.trackers.gated(env.model.flightAnswer?.() ?? null)?.paths, setTimer: (run, ms) => this.setTimer(run, ms), clearTimer: (h) => this.clearTimer(h), read: (n) => void this.read(false, [n]), disposed: () => this.disposed });
    this.holds = new DraftHold({
      now: this.now,
      repo: () => env.repo(),
      setTimer: (run, ms) => this.setTimer(run, ms),
      clearTimer: (handle) => this.clearTimer(handle),
      recheck: (numbers) => void (this.disposed ? undefined : this.read(false, numbers)),
      onChanged: () => { if (!this.disposed) this.changed(); },
      rateLimitedUntil: () => activeRateLimitUntil(this.limitedUntil, env.model.state(), this.now(), FACTS_RETRY_MS),
      isReading: () => this.reading !== null,
    });
    this.stops.push(env.model.onLooked((looked) => this.look(looked)));
    this.stops.push(env.model.subscribe(() => this.modelChanged()));
    if (typeof env.model.onResolved === "function") this.stops.push(env.model.onResolved((path, landing) => {
      this.previewRead++;
      this.previewing = "";
      this.trackers.noteLanded(reviewNumbersAt(env.model, path), landing.head, landing.mainBlob, () => this.changed());
    }));
    this.stops.push(env.model.onDraftMoved((prNumber, isDraft, requestedReviewers) => this.holdDraft(prNumber, isDraft, requestedReviewers)));
    this.stops.push(env.since.subscribe(() => this.changed(false)));
    this.stops.push(outdatedRooms.subscribe(() => this.changed(false)));
    if (env.sitePreview) this.stops.push(env.sitePreview.subscribe(() => this.changed(false)));
    if (env.githubStatus) {
      this.stops.push(env.githubStatus.subscribe(() => this.changed(false)));
      this.stops.push(env.githubStatus.onRecover(() => this.githubRecovered()));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.limitedUntil = 0;
    this.fullRefreshPending = false;
    this.pendingRefresh.clear();
    this.draftSigs.clear();
    this.lastChoices.clear();
    this.cancelRetry();
    if (this.firstLookTimer !== null) this.clearTimer(this.firstLookTimer);
    this.joins.stop();
    this.uncomputed.clear();
    this.holds.clear();
    this.trackers.clear();
    this.renames.clear();
    this.baseTracker.reset();
    this.stops.forEach((stop) => stop());
    this.listeners.clear();
  }

  noteLocalEdit(): void {
    if (!this.disposed) this.changed(false);
  }

  noteRenamed(oldPath: string, newPath: string): void {
    if (this.disposed || oldPath === newPath) return;
    if (this.env.isInboundMovePair?.(oldPath, newPath) === true) {
      this.changed(true);
      return;
    }
    this.syncRepo();
    this.renames.record(oldPath, newPath);
    if (this.checked?.includes(oldPath)) this.checked = this.checked.map((id) => (id === oldPath ? newPath : id));
    this.changed(true);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private changed(vaultWide = true): void {
    if (vaultWide) this.vaultVersion++;
    this.version++;
    this.listeners.forEach((listener) => listener());
  }

  private shouldRead(prNumber: number): boolean {
    return this.holds.has(prNumber) || this.facts.get(prNumber)?.isDraft === false || this.facts.get(prNumber)?.mergeableState === "dirty" || this.trackers.hasAnyConflict(prNumber) || this.uncomputed.needsRecheck(prNumber);
  }

  private numbers(): number[] {
    return this.collectNumbers().all;
  }

  private collectNumbers(): { all: number[]; ordered: number[]; known: Set<number> } {
    return collectReviewNumbers(this.env.model.state(), this.env.model.flightAnswer(), this.env.viewer(), (n) => this.shouldRead(n));
  }

  private setTimer(run: () => void, ms: number): unknown {
    return (this.env.timers?.set ?? ((fn, wait) => window.setTimeout(fn, wait)))(run, ms);
  }

  private clearTimer(handle: unknown): void {
    (this.env.timers?.clear ?? ((id) => window.clearTimeout(id as number)))(handle);
  }

  private cancelRetry(): void {
    if (this.retry === null) return;
    this.clearTimer(this.retry);
    this.retry = null;
  }

  private scheduleRetry(wait: number, after?: () => void): void {
    this.cancelRetry();
    const run = (): void => {
      this.retry = null;
      if (this.disposed) return;
      after?.();
      void this.read(true);
    };
    this.retry = this.setTimer(run, wait);
  }

  private jitter(ms: number): number {
    return Math.round(ms * (0.8 + this.random() * 0.4));
  }

  private retryLater(): void {
    const wait = this.jitter(this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, FACTS_RETRY_MAX_MS);
    this.scheduleRetry(wait);
  }

  private githubRecovered(): void {
    if (this.disposed) return;
    this.limitedUntil = 0;
    this.retryMs = FACTS_RETRY_MS;
    this.fullRefreshPending = true;
    const wait = Math.round(RECOVERY_JITTER_MIN_MS + this.random() * (RECOVERY_JITTER_MAX_MS - RECOVERY_JITTER_MIN_MS));
    this.scheduleRetry(wait, () => {
      if (this.env.model.state().phase === "offline") void this.env.model.refresh?.();
    });
  }

  private syncRepo(): void {
    const repo = this.env.repo();
    if (this.factsFor === repo) return;
    this.factsFor = repo;
    this.facts = new Map();
    this.asked = "";
    this.askedSet = new Set();
    this.readAt = 0;
    this.limitedUntil = 0;
    this.fullRefreshPending = false;
    this.pendingRefresh.clear();
    this.draftSigs.clear();
    this.lastChoices.clear();
    this.cancelRetry();
    this.uncomputed.clear();
    this.holds.clear();
    this.trackers.clear();
    this.renames.clear();
    this.baseTracker.reset();
  }

  private syncNumbers(current: readonly number[]): void {
    this.syncRepo();
    const nextKey = current.join(",");
    if (nextKey === this.asked) return;
    if (this.readAt === 0) {
      void this.read();
      return;
    }
    const added = current.filter((number) => !this.askedSet.has(number));
    this.asked = nextKey;
    this.askedSet = new Set(current);
    if (added.length > 0) {
      void this.read(false, added);
      return;
    }
    if (!this.reading) {
      const kept = new Map<number, ReviewFacts>();
      for (const number of current) {
        const fact = this.facts.get(number);
        if (fact) kept.set(number, fact);
      }
      if (kept.size !== this.facts.size) {
        this.facts = kept;
        this.changed();
      }
    }
  }

  holdDraft(prNumber: number, isDraft: boolean, requestedReviewers?: readonly string[]): void {
    if (this.disposed) return;
    this.syncRepo();
    if (this.holds.record(prNumber, isDraft, ++this.seq, this.facts, this.reading !== null, requestedReviewers)) this.changed();
  }

  private joinKeyOf(vaultBase: VaultPanelBase): string {
    return vaultBase.joinCandidates.length === 0 ? "" : vaultBase.joinCandidates.map(({ raw }) => (this.env.isLive(raw.id) ? "1" : "0")).join("");
  }

  private viewMeta(vaultBase: VaultPanelBase, view: StatusView | null): string {
    const path = this.shownPath(view);
    const stay = view ? view.state.stay : this.env.stayOn?.() === true;
    const paused = path !== null && this.env.isPaused?.(path) === true;
    const hold = path !== null ? this.env.model.holdOf(path) : null;
    const quotaSig = publishQuotaSignature(typeof this.env.model.publishQuota === "function" ? this.env.model.publishQuota() : null);
    return [stay ? "1" : "0", paused ? "1" : "0", hold ?? "", this.joinKeyOf(vaultBase), quotaSig].join("\0");
  }

  private vaultMetaChanged(): boolean {
    if (!this.vaultBuilt) return true;
    const { model } = this.env;
    if (this.vaultBuilt.key[4] !== (this.env.offered?.().length ?? 0)) return true;
    if (this.vaultBuilt.key[5] !== this.env.viewer() || this.vaultBuilt.key[6] !== this.env.folder()) return true;
    if (this.vaultBuilt.key[9] !== (this.env.hydratingDraftsCount?.() ?? 0)) return true;
    const nowCopying = this.env.copyProgress?.() ?? null;
    if (this.vaultBuilt.key[14] !== `${this.env.pendingMoveSignature?.() ?? ""}#${model.possibleMoveSignature?.() ?? ""}`) return true;
    if (this.vaultBuilt.key[12] !== (nowCopying === null ? "" : `${nowCopying.done}/${nowCopying.total}`)) return true;
    if (this.vaultBuilt.key[18] !== (this.env.caseHeldPaths?.() ?? []).join("\0")) return true;
    for (const [id, prev] of this.vaultBuilt.value.holdById) if (model.holdOf(id) !== prev) return true;
    for (const [id, prev] of this.vaultBuilt.value.liveDeleteById) if ((typeof model.liveDeleteState === "function" ? model.liveDeleteState(id) : null) !== prev) return true;
    for (const [id, prev] of this.vaultBuilt.value.remoteDeletedById) if ((this.env.isRemoteDeleted?.(id) === true) !== prev) return true;
    for (const [id, prev] of this.vaultBuilt.value.remoteDeletedEditedById) if ((this.env.isRemoteDeletedEdited?.(id) === true) !== prev) return true;
    for (const [id, prev] of this.vaultBuilt.value.pausedById) if ((this.env.isPaused?.(id) === true) !== prev) return true;
    for (const [id, prev] of this.vaultToldById) if (model.toldWords(id) !== prev) return true;
    return false;
  }

  private currentDraftSigs(): Map<number, string> | null {
    return draftSigsOf(this.env.model.flightAnswer?.());
  }

  private dirtyDraftsMoved(): number[] {
    const moved = new Set<number>();
    const nextSigs = this.currentDraftSigs();
    if (nextSigs !== null) {
      for (const [number, sig] of nextSigs) {
        const prev = this.draftSigs.get(number);
        if (prev !== sig && (this.facts.get(number)?.mergeableState === "dirty" || this.trackers.hasAnyConflict(number))) moved.add(number);
      }
      this.draftSigs = nextSigs;
    }
    const choices = new Set(this.env.model.state().choices.keys());
    const flightPaths = this.env.model.flightAnswer?.()?.paths;
    for (const path of this.lastChoices) {
      if (choices.has(path)) continue;
      const prNumber = this.env.model.row(path)?.entry?.prNumber ?? this.env.model.unchangedRow(path)?.entry?.prNumber;
      if (prNumber !== undefined && prNumber > 0 && (this.facts.get(prNumber)?.mergeableState === "dirty" || this.trackers.hasAnyConflict(prNumber))) moved.add(prNumber);
      for (const one of flightPaths?.[path] ?? []) {
        if (one.prNumber !== undefined && one.prNumber > 0 && (this.facts.get(one.prNumber)?.mergeableState === "dirty" || this.trackers.hasAnyConflict(one.prNumber))) moved.add(one.prNumber);
      }
    }
    this.lastChoices = choices;
    return [...moved];
  }

  private dispatchDirty(dirtyMoved: readonly number[]): boolean {
    if (this.pendingRefresh.size === 0 && dirtyMoved.length === 0) return false;
    if (this.pendingRefresh.size === 0 && this.reading !== null) void this.read(false, dirtyMoved);
    else {
      for (const number of dirtyMoved) this.pendingRefresh.add(number);
      void this.read(true);
    }
    return true;
  }

  private deferConflictPath(prNumber: number): string | null {
    const path = this.env.activePath();
    if (!path || this.env.model.state().busy) return null;
    return this.env.model.row(path)?.entry?.prNumber === prNumber ? path : null;
  }

  private repreviewDeferred(deferred: readonly string[], fallbackPreview: boolean, notify = true): void {
    let flushed = false;
    for (const path of deferred) if (!this.preview(path, notify) && this.trackers.clearPendingConflict(path)) flushed = true;
    if (flushed) { if (notify) this.changed(); else { this.vaultVersion++; this.version++; } }
    if (deferred.length === 0 && fallbackPreview) this.preview(undefined, notify);
  }

  private trackCurrentFlight(notify = true): void {
    const { model } = this.env;
    const sent = typeof model.sentSha === "function" ? (one: string) => model.sentSha(one) : undefined;
    const { cleared, deferred } = this.trackers.trackFlight(model.flightAnswer(), this.env.viewer(), (one) => model.vaultHas(one), sent, this.draftSigs, this.env.isPaused, (pr) => this.deferConflictPath(pr));
    if (!cleared && deferred.length === 0) return;
    this.previewing = "";
    if (notify) { if (cleared) this.changed(); this.repreviewDeferred(deferred, cleared); }
    else { if (cleared) { this.vaultVersion++; this.version++; } this.repreviewDeferred(deferred, cleared, false); }
  }

  private modelChanged(): void {
    if (this.disposed) return;
    this.syncRepo();
    if (this.baseTracker.moved(this.env.model)) { this.env.review.invalidateDetails?.(this.env.repo()); this.fullRefreshPending = true; }
    const state = this.env.model.state();
    const vault = this.env.model.vault();
    const sameVault = state === this.lastModelState && vault === this.lastModelVault;
    this.lastModelState = state;
    this.lastModelVault = vault;
    const { busy } = state;
    const ended = this.wasBusy && !busy;
    this.wasBusy = busy;
    const dirtyMoved = this.dirtyDraftsMoved();
    this.trackCurrentFlight();
    if (state.phase === "rate-limited") {
      for (const number of dirtyMoved) this.pendingRefresh.add(number);
    } else if (ended || this.fullRefreshPending) {
      void this.read();
    } else if (!this.dispatchDirty(dirtyMoved)) {
      this.syncNumbers(this.numbers());
    }
    this.preview();
    if (sameVault && this.watchedPath !== null && !this.vaultMetaChanged()) {
      const nextSig = unchangedSignature(this.env.model.unchangedRow(this.watchedPath));
      const nextSaver = saverSignature(this.env.model.saverOf(this.watchedPath));
      if (nextSig !== this.watchedSignature || nextSaver !== this.watchedSaver) {
        this.watchedSignature = nextSig;
        this.watchedSaver = nextSaver;
        this.watchedReadPending = false;
        this.changed(false);
        return;
      }
      if (this.watchedReadPending) {
        this.watchedReadPending = false;
        if (this.vaultBuilt && this.viewMeta(this.vaultBuilt.value, this.lastView) !== this.lastViewMeta) {
          this.changed(false);
        }
        return;
      }
    }
    this.changed();
  }

  private look(looked: Looked | null = null): void {
    if (this.disposed) return;
    this.trackers.lookedOnce();
    if (this.renames.prune(looked)) this.changed(true);
    this.syncRepo();
    if (this.baseTracker.moved(this.env.model)) { this.env.review.invalidateDetails?.(this.env.repo()); this.fullRefreshPending = true; }
    void this.env.githubStatus?.refresh();
    const dirtyMoved = this.dirtyDraftsMoved();
    this.trackCurrentFlight(true);
    if (this.env.model.state().phase === "rate-limited") {
      for (const number of dirtyMoved) this.pendingRefresh.add(number);
      return;
    }
    if (this.readAt === 0 || this.fullRefreshPending || this.now() - this.readAt >= FACTS_FRESH_MS) void this.read();
    else if (!this.dispatchDirty(dirtyMoved)) this.syncNumbers(this.numbers());
  }

  reviewsChanged(): void {
    if (this.disposed) return;
    this.env.review.invalidateDetails?.(this.env.repo());
    void this.env.githubStatus?.refresh();
    void this.read();
  }

  private read(retrying = false, only?: readonly number[]): Promise<void> {
    this.syncRepo();
    if (this.env.model.state().phase === "rate-limited") {
      if (only) for (const number of only) this.pendingRefresh.add(number);
      else if (!retrying) this.fullRefreshPending = true;
      return this.reading ?? Promise.resolve();
    }
    const repo = this.env.repo();
    const remaining = this.limitedUntil - this.now();
    if (remaining > 0) {
      if (only) for (const number of only) this.pendingRefresh.add(number);
      else if (!retrying) this.fullRefreshPending = true;
      if (this.retry === null) this.scheduleRetry(remaining);
      return this.reading ?? Promise.resolve();
    }
    this.limitedUntil = 0;
    if (this.reading) {
      if (only) for (const number of only) this.pendingRefresh.add(number);
      else this.fullRefreshPending = true;
      this.again = true;
      return this.reading;
    }
    if (!only) this.cancelRetry();
    const { all: current, ordered: numbers, known } = this.collectNumbers();
    let wanted: number[];
    if (only) {
      const targets = new Set(only);
      const listed = new Set<number>();
      wanted = [];
      for (const number of numbers) {
        if (!targets.has(number) || listed.has(number)) continue;
        listed.add(number);
        wanted.push(number);
      }
      for (const number of only) {
        if (!known.has(number) || listed.has(number)) continue;
        listed.add(number);
        wanted.push(number);
      }
      if (wanted.length === 0) return Promise.resolve();
    } else {
      this.asked = current.join(",");
      this.askedSet = new Set(current);
      const full = !retrying || this.fullRefreshPending;
      if (full) this.readAt = this.now();
      this.fullRefreshPending = false;
      const pending = this.pendingRefresh;
      this.pendingRefresh = new Set();
      wanted = full ? numbers : numbers.filter((number) => !this.facts.has(number) || pending.has(number));
    }
    const startedSeq = ++this.seq;
    this.reading = (async () => {
      const next = new Map<number, ReviewFacts>();
      let complete = true;
      let refused = false;
      let clearedConflict = false;
      const deferredConflicts = new Set<string>();
      let backedOff: { retryAfterMs?: number; unavailable?: true; fastFail?: boolean } | null = null;
      let stoppedAt = wanted.length;
      if (only) this.env.review.invalidateDetails?.(repo, only);
      for (let at = 0; at < wanted.length; at += FACTS_PER_REQUEST) {
        const answer = await this.env.review.details(repo, wanted.slice(at, at + FACTS_PER_REQUEST));
        if (this.disposed || this.env.repo() !== repo) return;
        if (!(answer instanceof Map)) {
          complete = false;
          stoppedAt = at;
          if (answer === "failed") refused = true;
          else if (answer !== null) backedOff = answer;
          break;
        }
        for (const [number, detail] of answer) {
          next.set(number, this.trackers.reconcileFact(number, factsOf(detail), this.draftSigs.get(number) ?? "", (deferred) => {
            this.previewing = "";
            clearedConflict = true;
            if (deferred !== null) deferredConflicts.add(deferred);
          }, this.deferConflictPath(number)));
        }
      }
      if (this.disposed || this.env.repo() !== repo) return;
      if (complete) {
        this.retryMs = FACTS_RETRY_MS;
        this.limitedUntil = 0;
        if (wanted.length > 0) this.env.githubStatus?.noteHealthy();
      } else if (backedOff !== null || refused) {
        for (const number of wanted.slice(stoppedAt)) this.pendingRefresh.add(number);
        if (refused || backedOff?.unavailable) {
          if (backedOff?.fastFail) this.env.githubStatus?.noteFastFail(backedOff.retryAfterMs);
          void this.env.githubStatus?.refresh();
        }
        if (backedOff !== null) {
          const wait = backedOff.retryAfterMs ?? this.jitter(this.retryMs);
          if (backedOff.retryAfterMs === undefined) this.retryMs = Math.min(this.retryMs * 2, FACTS_RETRY_MAX_MS);
          this.limitedUntil = this.now() + wait;
          this.scheduleRetry(wait);
        } else this.retryLater();
      }
      if (complete || next.size > 0) {
        const kept = new Map<number, ReviewFacts>();
        for (const number of numbers) {
          const fresh = next.get(number) ?? this.facts.get(number);
          if (fresh) kept.set(number, fresh);
        }
        for (const [number, fresh] of next) {
          if (known.has(number) && !kept.has(number)) kept.set(number, fresh);
        }
        this.facts = kept;
        this.holds.reconcile(this.facts, next, startedSeq);
        this.uncomputed.watch([...this.facts.keys()]);
        this.changed();
        if (clearedConflict) this.repreviewDeferred([...deferredConflicts], true);
        const open = this.env.activePath();
        const unchangedPr = open === null ? undefined : this.env.model.unchangedRow(open)?.entry?.prNumber;
        if (unchangedPr !== undefined && next.has(unchangedPr)) { this.previewing = ""; this.preview(open); }
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        this.reading = null;
        if (this.again && !this.disposed) {
          this.again = false;
          const full = this.fullRefreshPending;
          void this.read(!full);
        }
      });
    return this.reading;
  }

  private preview(targetPath?: string | null, notify = true): boolean {
    const path = targetPath !== undefined ? targetPath : this.env.activePath();
    if (this.trackers.flushPendingConflictClear(path)) {
      this.previewing = "";
      if (notify) this.changed();
      else { this.vaultVersion++; this.version++; }
    }
    const state = this.env.model.state();
    const row = path === null ? undefined : (this.env.model.row(path) ?? this.env.model.unchangedRow(path));
    if (!path || !row || !row.entry || state.busy) return false;
    const draftSig = this.draftSigs.get(row.entry.prNumber) ?? "";
    const mainSha = row.unchanged ? this.env.model.vault()?.files.get(path)?.repoSha : row.change.repoSha;
    const key = `${path}|${row.entry.prNumber}|${row.change.sha}|${mainSha ?? ""}|${draftSig}`;
    if (key === this.previewing) return true;
    this.previewing = key;
    const read = ++this.previewRead;
    void this.env.flows.preview(row.doc).catch(() => null).then(async (answer: CatchUpPreview | null) => {
      if (this.disposed || this.previewing !== key || this.previewRead !== read) return;
      const pending = this.trackers.takePendingConflictClear(path, row.entry!.prNumber);
      const lineMerge = answer?.kind === "behind" && answer.merge === "conflicts" ? await this.env.flows.mergeWouldConflict?.(row, answer).catch(() => null) : null;
      if (this.disposed || this.previewing !== key || this.previewRead !== read) return;
      if (answer?.kind === "behind" && answer.merge === "conflicts" && lineMerge !== false) {
        this.trackers.notePreviewConflict(path, row.entry!.prNumber, draftSig, { ...(answer.reviewTip === undefined ? {} : { reviewTip: answer.reviewTip }), mainBlob: answer.mainBlob });
        this.verdict = { path, is: "unknown" };
        this.changed();
        return;
      }
      if (answer?.kind === "up_to_date" || answer?.kind === "no_review") {
        this.trackers.clearPreviewConflict(path, row.entry!.prNumber);
        this.verdict = { path, is: answer.kind === "up_to_date" ? "up_to_date" : "unknown" };
        this.changed();
        return;
      }
      const clear = pending || (answer?.kind === "behind" && this.trackers.hasMovedConflictSig(path, row.entry!.prNumber, draftSig));
      if (clear) this.trackers.clearPreviewConflict(path, row.entry!.prNumber);
      const isBehind = answer?.kind === "behind" && !this.trackers.hasConfirmedConflict(row.entry!.prNumber);
      this.verdict = { path, is: isBehind ? "behind" : "unknown" };
      this.changed(clear);
    });
    return true;
  }

  private activeFile(view: StatusView | null): { path: string; liveCapable: boolean } | null {
    return activeFileOf(view, this.env.activePath, this.env.documentFor);
  }

  private shownPath(view: StatusView | null): string | null {
    return this.activeFile(view)?.path ?? null;
  }

  private isLocalOnlyNew(path: string): boolean {
    return typeof this.env.model.isLocalOnlyNew === "function" && this.env.model.isLocalOnlyNew(path);
  }

  unchangedPath(view: StatusView | null): string | null {
    const path = this.shownPath(view);
    return path !== null && !this.env.model.row(path) && !this.isLocalOnlyNew(path) ? path : null;
  }

  unreadPath(view: StatusView | null): string | null {
    const path = this.shownPath(view);
    if (path === null || this.isLocalOnlyNew(path)) return null;
    const row = this.env.model.row(path);
    return row && (row.unread || row.light) ? row.change.path : null;
  }

  readRow(path: string | null): void {
    if (path === null || this.isLocalOnlyNew(path)) return;
    const row = this.env.model.row(path);
    if (row) void this.env.model.read([row]);
  }

  watchUnchanged(path: string | null): () => void {
    const target = path !== null && this.isLocalOnlyNew(path) ? null : path;
    this.watchedPath = target;
    this.watchedSignature = target === null ? "" : unchangedSignature(this.env.model.unchangedRow(target));
    this.watchedSaver = target === null ? "" : saverSignature(this.env.model.saverOf(target));
    this.watchedReadPending = target !== null && !this.env.model.row(target);
    this.env.model.watchUnchanged(target);
    return () => {
      if (this.watchedPath === target) {
        this.watchedPath = null;
        this.watchedSignature = "";
        this.watchedSaver = "";
        this.watchedReadPending = false;
      }
      this.env.model.watchUnchanged(null);
    };
  }

  build(view: StatusView | null): Built {
    const { model } = this.env;
    this.syncRepo();
    if (this.holds.reconcile(this.facts)) {
      this.vaultVersion++;
      this.version++;
    }
    const rawState = model.state();
    const vault = model.vault();
    const rawFlight = this.trackers.gated(typeof model.flightShown === "function" ? model.flightShown() : model.flightAnswer());
    const activeRenames = this.renames.activeMap((one) => model.vaultHas(one), this.env.documentFor);
    const renameSig = this.renames.signature(activeRenames);
    const state = this.renames.remapState(rawState, activeRenames, this.env.documentFor);
    const flight = this.renames.remapFlight(rawFlight, activeRenames);
    const origFor = (one: string): string => this.renames.sourceOf(activeRenames, one) ?? one;
    const viewer = this.env.viewer();
    const linked = this.env.folder();
    const stay = view ? view.state.stay : this.env.stayOn?.() === true;
    const hydratingDraftsCount = this.env.hydratingDraftsCount?.() ?? 0;
    const copyProgress = this.env.copyProgress?.() ?? null;
    const copyKey = copyProgress === null ? "" : `${copyProgress.done}/${copyProgress.total}`;
    const offered = this.env.offered?.().length ?? 0;
    const active = this.activeFile(view);
    const path = active?.path ?? null;
    if (this.trackers.flushPendingConflictClear(path)) { this.previewing = ""; this.vaultVersion++; this.version++; }
    if (path !== this.previewPath) {
      this.previewPath = path;
      if (path !== null) this.preview(path, false);
    }
    const liveCapable = active?.liveCapable ?? true;
    this.trackers.stayState(stay);
    const holdOf = (one: string): string | null => {
      const lookup = origFor(one);
      const row = model.row(one) ?? (lookup !== one ? model.row(lookup) : undefined);
      const unsentSha =
        row && row.entry === null && row.review === null && (typeof model.sentSha !== "function" || model.sentSha(row.change.path) !== row.change.sha)
          ? row.change.sha
          : null;
      return this.trackers.effectiveHold(one, model.holdOf(one) ?? (lookup !== one ? model.holdOf(lookup) : null), stay, unsentSha);
    };
    const hold = path !== null ? holdOf(path) : null;
    const activeLiveDelete = path !== null && typeof model.liveDeleteState === "function" ? model.liveDeleteState(path) : null;
    const activeRemoteDeleted = path !== null && this.env.isRemoteDeleted?.(path) === true;
    const activeRemoteDeletedEdited = activeRemoteDeleted && path !== null && this.env.isRemoteDeletedEdited?.(path) === true;
    this.trackCurrentFlight(false);
    const caseHeld = this.env.caseHeldPaths?.() ?? [];
    const vaultKey: unknown[] = [rawState, this.facts, this.vaultVersion, vault, offered, viewer, linked, this.editing, this.trackers.flightSignature(), hydratingDraftsCount, stay, renameSig, copyKey, this.env.sitePreview?.snapshot(), `${this.env.pendingMoveSignature?.() ?? ""}#${model.possibleMoveSignature?.() ?? ""}`, this.trackers.gateSignature(), rawFlight?.stale === true, model.missingFiles?.(), caseHeld.join("\0")];
    let learnedExpired = false;
    if (this.vaultBuilt !== null) {
      for (const one of this.vaultBuilt.value.learnedProtected) {
        if (model.isLearned?.(one) !== true) {
          learnedExpired = true;
          break;
        }
      }
    }
    const vaultMatches =
      this.vaultBuilt !== null &&
      this.vaultBuilt.key.length === vaultKey.length &&
      this.vaultBuilt.key.every((one, at) => one === vaultKey[at]) &&
      !learnedExpired &&
      !(path !== null && !this.vaultBuilt.value.looseByPath.has(path) && this.vaultBuilt.value.holdById.has(path) && hold !== this.vaultBuilt.value.holdById.get(path)) &&
      !(path !== null && this.vaultBuilt.value.liveDeleteById.has(path) && activeLiveDelete !== this.vaultBuilt.value.liveDeleteById.get(path)) &&
      !(path !== null && this.vaultBuilt.value.remoteDeletedById.has(path) && activeRemoteDeleted !== this.vaultBuilt.value.remoteDeletedById.get(path)) &&
      !(path !== null && this.vaultBuilt.value.remoteDeletedEditedById.has(path) && activeRemoteDeletedEdited !== this.vaultBuilt.value.remoteDeletedEditedById.get(path)) &&
      !(path !== null && (this.env.isPaused?.(path) === true || isOfflineHold(hold)) !== (this.vaultBuilt.value.pausedById.get(path) === true)) &&
      ![...this.vaultBuilt.value.pausedById.keys()].some((one) => !(this.env.isPaused?.(one) === true || isOfflineHold(holdOf(one))));
    let vaultBase: VaultPanelBase;
    if (vaultMatches) {
      vaultBase = this.vaultBuilt!.value;
    } else {
      const { both, views } = vaultConflictViews(vault, (one) => model.row(one), this.trackers);
      const toldById = new Map<string, string | null>();
      vaultBase = vaultPanelOf({
        state,
        viewer,
        now: this.now(),
        facts: this.trackers.applyStickyFacts(this.holds.apply(this.facts)),
        flight,
        rooms: model.roomsNow(),
        vaultHas: (one) => model.vaultHas(one),
        docFor: this.env.documentFor,
        holdOf,
        told: (one) => {
          const words = model.toldWords(one);
          toldById.set(one, words);
          return words;
        },
        both,
        viewsOf: (one) => views.get(one) ?? [],
        newer: vault ? onGitHubFiles(vault) : [],
        notHere: model.missingFiles?.().map((file) => file.path) ?? [],
        ...(caseHeld.length > 0 ? { caseHeld } : {}),
        heldDeletes: state.heldDeletes?.count ?? 0,
        offered,
        isLive: (one) => this.env.isLive(one),
        theirsToDiscard: (row) => this.env.flows.theirsToDiscard?.(row) === true,
        isLearned: (one) => model.isLearned?.(one) === true,
        ...(this.env.isPaused ? { isPaused: this.env.isPaused } : {}),
        ...(typeof model.liveDeleteState === "function" ? { liveDeleteState: (one) => model.liveDeleteState(one) } : {}),
        ...(typeof model.wasDeletedLocally === "function" ? { wasDeletedLocally: (one) => model.wasDeletedLocally(one) } : {}),
        ...(hydratingDraftsCount > 0 ? { hydratingDraftsCount } : {}),
        ...(this.env.wasEverInVault ? { wasEverInVault: this.env.wasEverInVault } : {}),
        ...(this.env.isRetiredRenameSource ? { isRetiredRenameSource: this.env.isRetiredRenameSource } : {}),
        ...(this.env.isPendingInboundRenameTarget ? { isPendingInboundRenameTarget: this.env.isPendingInboundRenameTarget } : {}),
        isPendingInboundMove: (one) => this.env.isPendingInboundMove?.(one) === true || model.isPossibleMove?.(one) === true,
        ...(this.env.isInboundDraftMove ? { isInboundDraftMove: this.env.isInboundDraftMove } : {}),
        ...(this.env.isRemoteDeleted ? { isRemoteDeleted: this.env.isRemoteDeleted } : {}),
        ...(this.env.isRemoteDeletedEdited ? { isRemoteDeletedEdited: this.env.isRemoteDeletedEdited } : {}),
        isDraftNewer: (one) => this.trackers.isDraftNewer(one),
        ...(vault ? { repoShaOf: (one) => vault.files.get(one)?.repoSha ?? null } : {}),
        openComments: (one) => this.env.openComments(one),
        mtimeOf: (one) => model.mtimeOf?.(one),
        vaultPathOf: (one) => model.vaultPathFor(one),
        linked,
        editingGroup: this.editing,
      });
      this.vaultToldById = toldById;
      this.vaultBuilt = { key: vaultKey, value: vaultBase };
    }
    const status = liveCapable ? (view?.state.status ?? null) : null;
    const verdict = path !== null && this.verdict?.path === path ? this.verdict.is : "unknown";
    const behind = verdict === "unknown" ? undefined : verdict === "behind";
    const activeOrig = path !== null ? origFor(path) : null;
    const saver = path !== null ? (model.saverOf(path) ?? (activeOrig && activeOrig !== path ? model.saverOf(activeOrig) : null)) : null;
    const paused = path !== null && (this.env.isPaused?.(path) === true || (activeOrig !== null && activeOrig !== path && this.env.isPaused?.(activeOrig) === true));
    const showChanges = path !== null && this.env.since.isOpenFor(path);
    const unchangedOf = (one: string): ChangeRow | undefined => {
      const direct = model.unchangedRow(one);
      if (direct) return direct;
      const orig = origFor(one);
      if (orig === one) return undefined;
      const fromOrig = model.unchangedRow(orig);
      return fromOrig ? this.renames.remapRow(fromOrig, one, this.env.documentFor) : undefined;
    };
    const unchanged = path !== null && !vaultBase.loosePaths.has(path) ? unchangedOf(path) : undefined;
    const activeComments = path !== null ? this.env.openComments(path) : 0;
    const readOnly = model.readOnly();
    const accessLost = model.accessLost();
    const githubLost = model.githubLost();
    const plansUrl = this.env.plansUrl();
    const serverUrl = this.env.serverUrl?.();
    const publishQuota = typeof model.publishQuota === "function" ? model.publishQuota() : null;
    const publishQuotaSig = publishQuotaSignature(publishQuota);
    const repo = this.env.repo();
    const outdated = path !== null && outdatedRooms.messageForNote(repo, linked, path) !== null;
    const joinKey = this.joinKeyOf(vaultBase);
    this.lastViewMeta = [stay ? "1" : "0", paused ? "1" : "0", hold ?? "", joinKey, publishQuotaSig].join("\0");
    const place = this.env.place();
    if (this.checked === null || this.checkedFor !== place) {
      this.checked = [];
      this.checkedFor = place;
    }
    const { known: draftsKnown, shown: draftsShown, unreachable: groupsUnreachable } = draftsReadOf(model);
    if (this.checked.length > 0 && state.phase === "ready" && draftsKnown) {
      const validIds = new Set(vaultBase.items.map((one) => one.id));
      if (path !== null && unchanged?.entry) validIds.add(path);
      const pruned = this.checked.filter((id) => validIds.has(id));
      if (pruned.length !== this.checked.length) this.checked = pruned;
    }
    const githubStatus = this.env.githubStatus?.snapshot() ?? null;
    const activePeople = liveCapable && shownPhaseOf(status) === "local" && (view?.state.people ?? 0) > 0 ? view!.state.people! : 0;
    const activeLearned = path !== null && model.isLearned?.(path) === true;
    const isPublishedPath = (one: string): boolean => {
      if (this.isLocalOnlyNew(one)) return false;
      if (state.phase === "loading" || state.phase === "signed-out") return false;
      if (typeof model.hasRepoFile === "function") return vault !== null && model.hasRepoFile(one);
      return true;
    };
    const activePublished = path === null ? true : isPublishedPath(path);
    const activeJoinsByItself = path !== null && liveCapable && this.joins.check(this.env.joinsByItself?.(path, { fresh: this.isLocalOnlyNew(path) && !isRetiredOnGitHub(this.env.model.row(path)?.change.onGitHub), phase: phaseOf(status), now: this.now() }) === true, () => this.changed(false));
    const activeDirty = path !== null && this.env.isLocallyDirty?.(path) === true;
    const activeGitHub = path !== null && (state.phase === "offline" || state.phase === "rate-limited") && !this.isLocalOnlyNew(path) ? this.env.differsFromGitHub?.(path) : undefined;
    const holdPill = this.awaitingFirstLook() || activeGitHub === "unknown";
    const activeLeftOutFrom = path !== null && !this.isLocalOnlyNew(path) ? (model.foreignOrigin?.(path) ?? undefined) : undefined;
    const key: unknown[] = [vaultBase, this.version, path, liveCapable, behind, statusSignature(status), activePeople, saverSignature(saver), stay, paused, hold, showChanges, unchangedSignature(unchanged), activeComments, activeLearned, draftsKnown, draftsShown, groupsUnreachable, activePublished, activeJoinsByItself, activeDirty, activeGitHub, holdPill, activeLeftOutFrom, activeLiveDelete, activeRemoteDeleted, this.checked, this.notice, githubStatus, this.reviewers, readOnly, accessLost, githubLost, plansUrl, serverUrl, publishQuotaSig, joinKey, repo, outdated, hydratingDraftsCount, renameSig, copyKey, state.operations, ...this.track.signature];
    if (this.built && this.built.key.length === key.length && this.built.key.every((one, at) => one === key[at])) {
      this.lastView = view;
      return this.built.value;
    }
    const value = panelModelFromVault(vaultBase, {
      state,
      viewer,
      repo,
      unchanged: (one) => (one === path ? unchanged : unchangedOf(one)),
      plansUrl,
      ...(serverUrl ? { serverUrl } : {}),
      ...(publishQuota ? { publishQuota } : {}),
      ...(this.env.onUpgradeOpened ? { onUpgradeOpened: this.env.onUpgradeOpened } : {}),
      holdOf: (one) => (one === path ? hold : holdOf(one)),
      holdLine: (one) => holdLineOf(model.nameHold?.(one) ?? null, one),
      isLive: (one) => this.env.isLive(one),
      theirsToDiscard: (row) => this.env.flows.theirsToDiscard?.(row) === true,
      draftsKnown: draftsShown, groupsUnreachable,
      ...(hydratingDraftsCount > 0 ? { hydratingDraftsCount } : {}),
      ...(copyProgress ? { copyProgress } : {}),
      ...(this.env.isPendingInboundRenameTarget ? { isPendingInboundRenameTarget: this.env.isPendingInboundRenameTarget } : {}),
      isMovingRename: (one) => this.env.flows.isMovingRename?.(one) === true,
      ...(this.env.isRemoteDeleted ? { isRemoteDeleted: this.env.isRemoteDeleted } : {}),
      ...(this.env.isRemoteDeletedEdited ? { isRemoteDeletedEdited: this.env.isRemoteDeletedEdited } : {}),
      ...(this.env.stayOn ? { stayOn: this.env.stayOn } : {}),
      isDraftNewer: (one) => this.trackers.isDraftNewer(one),
      ...(holdPill ? { holdFallbackPill: true } : {}),
      isPublished: (one) => (one !== path ? isPublishedPath(one) : activeGitHub === "same" || (activeGitHub !== "differs" && activePublished)),
      ...(typeof model.liveDeleteState === "function" ? { liveDeleteState: (one) => model.liveDeleteState(one) } : {}),
      stay,
      joinsByItself: (one) => one === path && activeJoinsByItself,
      ...(this.env.isPaused ? { isPaused: this.env.isPaused } : {}),
      openComments: (one) => this.env.openComments(one),
      active: path ? { path, status, behind, people: liveCapable ? (view?.state.people ?? null) : null, liveCapable, ...(outdated ? { outdated: true } : {}), ...(saver ? { saver } : {}), ...(activeDirty ? { dirty: true } : {}), ...(activeLeftOutFrom !== undefined ? { leftOutFrom: activeLeftOutFrom } : {}), ...(canBringIn(vault?.files.get(path)) ? { bringsIn: true } : {}) } : null,
      showChanges,
      checked: this.checked,
      notice: this.notice,
      ...(githubStatus ? { githubStatus } : {}),
      sitePreview: this.env.sitePreview?.snapshot() ?? null,
      reviewers: this.reviewers,
      readOnly,
      accessLost,
      ...(githubLost ? { githubLost: { reconnect: () => this.openReconnect(reconnectUrl(this.env.serverUrl?.() ?? DEFAULT_SERVER)) } } : {}),
      onAction: (action) => this.act(action),
      onChecked: (ids) => this.remember(ids),
      acting: this.track.current,
      failed: this.track.failed,
    });
    const safeUnits = this.renames.stripSyntheticUnits(value.units, rawState, activeRenames, (one) => Boolean(model.row(one) || model.unchangedRow(one)));
    const builtValue = { ...value, units: safeUnits };
    this.units = builtValue.units;
    this.lastView = view;
    this.built = { key, value: builtValue };
    return builtValue;
  }

  private awaitingFirstLook(): boolean {
    if (this.firstLookOver || this.env.stayLooked?.() !== false) {
      this.firstLookOver = true;
      return false;
    }
    if (this.firstLookTimer === null)
      this.firstLookTimer = this.setTimer(() => {
        this.firstLookOver = true;
        this.changed(false);
      }, FIRST_LOOK_WAIT_MS);
    return true;
  }

  phase(): ChangesPhase { return this.env.model.state().phase; }
  notSeen(): boolean { return this.phase() === "offline" && this.env.model.state().notSeen === true; }
  private remember(ids: readonly string[]): void { this.checked = ids; }

  private offerOnScreen = false;
  private stepOnScreen = false;
  private readonly offerListeners = new Set<() => void>();
  private readonly reportOffer = (drawn: boolean): void => { this.offerOnScreen = drawn; this.offerListeners.forEach((listener) => listener()); };
  private readonly reportStep = (active: boolean): void => { if (this.stepOnScreen !== active) { this.stepOnScreen = active; this.changed(false); } };
  offerDrawn = (): boolean => this.offerOnScreen;
  stepActive = (): boolean => this.stepOnScreen;
  onOfferDrawn = (listener: () => void): (() => void) => { this.offerListeners.add(listener); return () => void this.offerListeners.delete(listener); };

  get host(): PanelHost {
    return {
      noun: "note",
      changesAsModal: true,
      draftEnd: STATUS_DRAFT_END.plugin,
      offeredFold: this.reportOffer,
      stepActive: this.reportStep,
      openUrl: this.env.note.openUrl,
      ...(this.env.openMenu ? { openMenu: this.env.openMenu } : {}),
      ...(this.env.ask ? { confirm: this.modalAsk } : {}),
      ...(this.env.touch ? { touch: true } : {}),
    };
  }

  private sendsToGitHub(id: string): boolean {
    const row = this.env.model.row(id) ?? this.env.model.unchangedRow(id);
    return !row || row.group !== undefined || row.entry !== null || row.review?.reviewBranch != null;
  }

  act(action: PanelAction): Promise<ActionAnswer> {
    return this.track.run(action, () => this.run(action));
  }

  private run(action: PanelAction): Promise<ActionAnswer> {
    const { env } = this;
    if (env.model.accessLost() && needsGitHub(action, (id) => this.sendsToGitHub(id), this.activeFile(this.lastView)?.path ?? null)) {
      env.dialogs.toast(ACCESS_LOST_WORDS);
      return Promise.resolve();
    }
    if (action.type === "fold-item" && action.action === "bring-in") return Promise.resolve(env.copyOne?.(action.id)).then(() => undefined);
    const ports = statusPortsOf(env, {
      view: this.lastView,
      units: () => this.units,
      activePath: (view) => this.activeFile(view)?.path ?? null,
      modalAsk: this.modalAsk,
      subscribe: this.subscribe,
      confirmCatchUp: (row, preview) => this.confirmCatchUp(row, preview),
      editGroup: (id) => {
        this.editing = id;
        this.changed();
      },
      reviewersAre: () => this.reviewers,
      listed: () => this.built?.value.model.folds?.find((fold) => fold.id === "not-here")?.items?.map((item) => item.id),
      setReviewers: (next) => {
        this.reviewers = next;
        this.changed(false);
      },
      setNotice: (notice) => {
        this.notice = notice;
        this.changed(false);
      },
    });
    if (action.type === "submit" || action.type === "approve" || action.type === "publish") {
      this.notice = null;
      this.changed(false);
    }
    return runAction(action, ports);
  }

  private async confirmCatchUp(row: ChangeRow, preview: CatchUpPreview | null): Promise<boolean> {
    return this.env.dialogs.confirm(catchUpQuestion(row, preview));
  }
}
