import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { retryAfterFromError } from "../api/retry-after";
import { TreeIndex } from "../cursors/tree-index";
import { toLf } from "../disk/line-endings";
import { RoomUndo } from "../editor/undo";
import type { DocumentRef } from "../mapping";
import { device } from "../network/device";
import { AuthError, type AuthErrorCode } from "../auth/errors";
import { type BridgeReason, RoomTokenError } from "../auth/token-source";
import { type Here, type Identity, isOpenObsidianWindow, openObsidianWindowsIn, otherPeople, othersIn, ownPlacesIn, publishIdentity, whoIsThere } from "../presence";
import { isBaseFillClient, obsidianAlsoIn, personClientId } from "../shared/review-flow";
import { AGENT_ROOT, type AgentSuggestion, BRIDGE_FIELD, LINGERING_FIELD, MARKDOWN_ROOT, readPendingAgentSuggestions, sessionSeedClaim, TREE_ROOT } from "../protocol";
import type { RoomSteps } from "../token-source";
import { type BridgeHint, BridgeRequests, isTerminalBridgeError } from "./bridge-requests";
import { isBridgeBehind, isFresh, refusedBy, showsBridge, watchFreshness } from "./freshness";
import { holdsLineage, lineageOf, roomBaseSha, roomMatchesBaseSha, watchRoomBase } from "./lineage";
import { mergeLedgerOf } from "./merge-claims";
import { outdatedRooms, PLUGIN_OUTDATED_BANNER } from "./outdated";
import { OwnChanges } from "./own-changes";
import type { RoomSeenSink } from "./room-seen";
import type { OpenTransport, Stop, Transport } from "./transport";

export type RoomState = "connecting" | "joining" | "ready" | "failed";

export const RETRY_WAITS_MS: readonly number[] = [5_000, 10_000, 20_000, 30_000];

export const RECHECK_WAITS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];

export const RECHECK_BEFORE_TRIES = 35;

export const RECHECK_FAILED_TRIES = 10;

const askAgain = (steps: RoomSteps | null | undefined): boolean => steps?.failed === true || (steps?.said?.before.length ?? 0) > 0;

const stepsIn = (answer: unknown): RoomSteps | null => (typeof answer === "object" && answer !== null && "steps" in answer ? ((answer as { steps?: RoomSteps }).steps ?? null) : null);

export const BRIDGE_GRACE_MS = 1_500;

export const OFFLINE_GRACE_MS = 10_000;

const suggestionSig = (list: readonly AgentSuggestion[]): string =>
  list
    .map((one) => `${one.id}\0${one.agentName}\0${one.workstream ?? ""}\0${one.onBehalfOf}\0${one.start ?? ""}\0${one.end ?? ""}\0${one.before}\0${one.after}\0${one.summary ?? ""}`)
    .join("\n");

export class Room {
  readonly doc = Object.assign(new Y.Doc(), { clientID: personClientId() });
  readonly awareness = new Awareness(this.doc);
  readonly text = this.doc.getText(MARKDOWN_ROOT);
  readonly origin = {};
  readonly undo = new RoomUndo(this.text, this.origin);
  readonly tree = new TreeIndex(this.doc.getXmlFragment(TREE_ROOT));
  private readonly agentMap = this.doc.getMap(AGENT_ROOT);
  private readonly suggestionListeners = new Set<() => void>();
  private suggestionsCache: AgentSuggestion[] = [];
  private suggestionsSig = "";
  private transport: Transport | null = null;
  private stopWatchingTransport: (() => void) | null = null;
  private failure: string | null = null;
  private failedWith: AuthErrorCode | null = null;
  private terminalFailure = false;
  private connectingSinceMs: number | null = null;
  private connectAttempt = 0;
  private deletedAtValue: number | undefined;
  private ready = false;
  private destroyed = false;
  private lastSeen = "";
  private capEvicted = false;
  private capGapSeen = false;
  private present = false;
  private replacement: Room | null = null;
  private vouchedText: string | null = null;
  private vouchedSha: string | null = null;
  private readonly seenBaseShas = new Set<string>();
  private initialText: string | null = null;
  private boundText: string | null = null;
  private hadNonEmpty = false;
  private hasBound = false;
  private readonly seen?: RoomSeenSink;
  private prior: { vouched: string; carry: string; lineage: readonly number[]; startedOver: boolean } | null = null;
  private absence: number | null = null;
  private offlineTimer: number | null = null;
  private offlineExpired = false;
  private bridgeWentSilent = false;
  private ended = false;
  private lingering = false;
  private carried: Uint8Array | null = null;
  private carriedTaken = false;
  private readonly bridgeRequests: BridgeRequests;
  private readonly ask: () => Promise<unknown>;
  private recheckTimer: number | null = null;
  private retryTimer: number | null = null;
  private retryAtMs: number | null = null;
  private failedTries = 0;
  private readonly listeners = new Set<() => void>();
  private readonly stopWatchingFreshness: () => void;
  private readonly stopWatchingBase: () => void;
  private readonly stopWatchingDevice = device.subscribe(() => this.refresh());
  private readonly refusals = new Map<string, number>();
  private readonly activeObsidianPeers = new Set<number>();
  private peersSynced = false;
  private readonly own = new OwnChanges(this.text, { acknowledged: () => this.acknowledged, presentPeers: () => this.activeObsidianPeers });
  private readonly refusedListeners = new Set<(why: "riff" | "schema") => void>();
  private readonly leaving = new Map<number, boolean>();
  private wroteLocally = false;
  private waitsOnReview = false;
  private seenBridgeHint: BridgeHint | null = null;
  private createOnConnect: boolean;
  private readonly onCreated?: () => void;
  private readonly now: () => number;

  constructor(
    readonly ref: DocumentRef,
    private readonly open: OpenTransport,
    identity: Identity,
    askForBridge: (session: string | null) => Promise<unknown>,
    options: { create?: boolean; onCreated?: () => void; now?: () => number; seen?: RoomSeenSink } = {},
  ) {
    this.createOnConnect = options.create === true;
    this.onCreated = options.onCreated;
    this.now = options.now ?? Date.now;
    this.seen = options.seen;
    this.ask = () =>
      askForBridge(sessionSeedClaim(this.doc)).then(
        (answer) => {
          const steps = stepsIn(answer);
          if (steps) this.transport?.setSteps(steps);
          return answer;
        },
        (error) => {
          if (this.destroyed) throw error;
          if (error instanceof AuthError && error.code === "room_ended") {
            this.ended = true;
            this.stopRechecking();
            this.bridgeRequests.stop();
            this.refresh();
          } else if (error instanceof AuthError && error.code === "document_deleted") {
            this.failedWith = "document_deleted";
            this.deletedAtValue = error instanceof RoomTokenError ? error.deletedAt : undefined;
            this.stopRechecking();
            this.bridgeRequests.stop();
            this.refresh();
          } else if (error instanceof AuthError && error.code === "signed_out") {
            this.failedWith = "signed_out";
            this.stopRechecking();
            this.bridgeRequests.stop();
            this.refresh();
          } else if (error instanceof AuthError && error.code === "github_reconnect_needed") {
            this.failure = error.message;
            this.failedWith = "github_reconnect_needed";
            this.ready = false;
            this.present = false;
            this.stopRechecking();
            this.stopWaitingForBridge();
            this.stopWaitingOffline();
            this.dropTransport();
            this.retryLater(retryAfterFromError(error));
            this.refresh();
          } else if (error instanceof AuthError && error.code === "plugin_outdated") {
            this.failOutdated(error.message);
          } else if (isTerminalBridgeError(error)) {
            this.fail(error, true);
          }
          throw error;
        },
      );
    this.bridgeRequests = new BridgeRequests(this.ask, undefined, () => this.refresh());
    publishIdentity(this.awareness, identity);
    this.stopWatchingFreshness = watchFreshness(this.doc, this.awareness, () => this.refresh());
    this.stopWatchingBase = watchRoomBase(this.doc, this.onBaseMeta);
    this.suggestionsCache = readPendingAgentSuggestions(this.doc);
    this.suggestionsSig = suggestionSig(this.suggestionsCache);
    this.agentMap.observeDeep(this.onAgentChange);
    this.text.observe(this.onText);
    this.awareness.on("update", this.onAwareness);
    void this.connect();
  }

  onBridgeRefused(listener: (why: "riff" | "schema") => void): () => void {
    this.refusedListeners.add(listener);
    return () => void this.refusedListeners.delete(listener);
  }

  get state(): RoomState {
    if (this.failure !== null || this.offlineExpired) return "failed";
    if (this.ready) return "ready";
    if (this.transport?.refusal) return "failed";
    return this.transport?.synced ? "joining" : "connecting";
  }

  get problem(): string | null {
    return this.failure ?? this.transport?.refusal ?? null;
  }

  get name(): string | null {
    return this.transport?.name ?? null;
  }

  get steps(): RoomSteps | null {
    return this.transport?.steps ?? null;
  }

  get joinedAt(): number | null {
    return this.transport?.joinedAt ?? null;
  }

  get endedByDeleteAt(): number | null {
    return this.transport?.endedByDeleteAt ?? null;
  }

  get online(): boolean {
    return (this.transport?.online ?? false) && !this.bridgeWentSilent;
  }

  get following(): boolean {
    return this.transport?.following ?? false;
  }

  get readOnly(): boolean {
    return this.transport?.readOnly ?? false;
  }

  get acknowledged(): boolean {
    return this.transport?.acknowledged ?? false;
  }

  get startOver(): boolean {
    return this.ended || (this.transport?.startOver ?? false);
  }

  get stopped(): Stop | null {
    return this.transport?.stopped ?? (this.failedWith === "document_deleted" ? "deleted" : null);
  }

  get deletedAt(): number | undefined {
    return this.deletedAtValue;
  }

  get bridgeHere(): boolean {
    return this.present;
  }

  get bindable(): boolean {
    return this.state === "ready" && this.present && !this.stopped;
  }

  get acknowledgedText(): string {
    return this.own.acknowledgedText;
  }

  get tookCarried(): boolean {
    return this.carriedTaken;
  }

  get vouched(): string | null {
    return this.vouchedText;
  }

  get otherPeople(): Here[] {
    return otherPeople(this.awareness);
  }

  get failureCode(): AuthErrorCode | null {
    return this.failedWith;
  }

  get terminalFailed(): boolean {
    return this.terminalFailure;
  }

  get bridgeStopped(): boolean {
    return this.bridgeRequests.isStopped;
  }

  get connectingSince(): number | null {
    return this.state === "connecting" ? this.connectingSinceMs : null;
  }

  get alsoIn(): string {
    return obsidianAlsoIn(ownPlacesIn(this.awareness));
  }

  get others(): number {
    return othersIn(this.awareness);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  pendingSuggestions(): readonly AgentSuggestion[] {
    return this.suggestionsCache;
  }

  onSuggestions(listener: () => void): () => void {
    this.suggestionListeners.add(listener);
    return () => void this.suggestionListeners.delete(listener);
  }

  private readonly onAgentChange = (): void => {
    if (this.destroyed) return;
    const next = readPendingAgentSuggestions(this.doc);
    const sig = suggestionSig(next);
    if (sig === this.suggestionsSig) return;
    this.suggestionsSig = sig;
    this.suggestionsCache = next;
    for (const listener of [...this.suggestionListeners]) {
      if (this.suggestionListeners.has(listener)) listener();
    }
  };

  get retryAt(): number | null {
    return this.retryAtMs;
  }

  get bridgeRetryAt(): number | null {
    return this.bridgeRequests.retryAt;
  }

  get bridgeStartingUntil(): number | null {
    return this.bridgeRequests.startingUntil;
  }

  get bridgeReason(): BridgeReason | null {
    return this.capEvicted ? "full" : this.bridgeRequests.reason;
  }

  evictedByCap(): void {
    this.capEvicted = true;
    this.capGapSeen = false;
    this.refresh();
  }

  get bridgeBehind(): boolean {
    return isBridgeBehind(this.doc, this.awareness);
  }

  get updateWaits(): boolean {
    return this.waitsOnReview;
  }

  waitOnReview(waits: boolean): void {
    if (this.destroyed || this.waitsOnReview === waits) return;
    this.waitsOnReview = waits;
    this.refresh();
  }

  retry(): void {
    if (this.state !== "failed" || this.destroyed || this.ready || this.failedWith === "plugin_outdated" || this.failedWith === "document_deleted") return;
    this.stopWaitingToRetry();
    this.stopWaitingForBridge();
    this.stopWaitingOffline();
    this.stopRechecking();
    this.bridgeRequests.reset();
    this.failure = null;
    this.failedWith = null;
    this.terminalFailure = false;
    this.ready = false;
    this.present = false;
    this.offlineExpired = false;
    this.dropTransport();
    this.refresh();
    void this.connect();
  }

  nudgeBridge(force = false): void {
    if (
      this.destroyed ||
      (this.state !== "joining" && !this.bridgeBehind && !(this.state === "ready" && !this.present)) ||
      this.stopped !== null ||
      this.startOver ||
      this.readOnly ||
      this.terminalFailure ||
      this.failedWith === "signed_out" ||
      this.failedWith === "github_reconnect_needed" ||
      this.failedWith === "plugin_outdated"
    ) {
      return;
    }
    this.bridgeRequests.askNow(force);
  }

  get localEdited(): boolean {
    return this.wroteLocally;
  }

  markLocalEdit(): void {
    this.wroteLocally = true;
  }

  noteBound(text: string): void {
    if (this.destroyed) return;
    if (text !== "") this.hadNonEmpty = true;
    if (text !== "" || this.seenBaseShas.size > 0) this.boundText = text;
    this.hasBound = true;
    if (!this.lingering && this.seen) this.seedSeen(this.seen);
  }

  seedSeen(into: Pick<RoomSeenSink, "base" | "text">): void {
    if (!this.hasBound) return;
    for (const sha of this.seenBaseShas) into.base(sha);
    if (this.initialText !== null) into.text(this.initialText, true);
    if (this.boundText !== null) into.text(this.boundText, true);
    if (this.ready) {
      const current = this.text.toJSON();
      if (current !== "" || this.hadNonEmpty || this.seenBaseShas.size > 0) into.text(current);
    }
  }

  get successor(): Room | null {
    return this.replacement;
  }

  carry(update: Uint8Array): void {
    this.carried = update;
    if (this.ready) this.takeCarried();
  }

  private takeCarried(): void {
    const update = this.carried;
    this.carried = null;
    if (update === null) return;
    const was = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update));
    const now = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    if (![...was.keys()].some((client) => client !== this.doc.clientID && !isBaseFillClient(client) && now.has(client))) return;
    Y.applyUpdate(this.doc, update);
    this.carriedTaken = true;
  }

  setHeld(held: boolean): void {
    if (this.destroyed) return;
    const next = !held;
    if (next === this.lingering) return;
    this.lingering = next;
    if (next) this.hasBound = false;
    this.awareness.setLocalStateField(LINGERING_FIELD, next ? true : null);
  }

  carryBaseFor(base: string): string | null {
    if (this.prior === null || this.prior.vouched !== base) return null;
    if (!this.prior.startedOver && holdsLineage(this.doc, this.prior.lineage)) return null;
    return this.prior.carry;
  }

  supersede(next: Room): void {
    if (this.wroteLocally) next.markLocalEdit();
    const carry = this.vouchedText !== null ? this.own.carryBase(this.activeObsidianPeers) : null;
    if (this.vouchedText !== null && carry !== null && carry !== this.vouchedText) {
      next.prior = { vouched: this.vouchedText, carry, lineage: lineageOf(this.doc), startedOver: this.startOver };
    } else if (this.prior !== null) {
      next.prior = this.prior;
    }
    this.replacement = next;
    this.notify();
  }

  get gone(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    this.destroyed = true;
    outdatedRooms.clear(this.ref, this);
    this.stopRechecking();
    this.stopWaitingToRetry();
    this.listeners.clear();
    this.suggestionListeners.clear();
    this.agentMap.unobserveDeep(this.onAgentChange);
    this.text.unobserve(this.onText);
    this.stopWatchingFreshness();
    this.stopWatchingBase();
    this.stopWatchingDevice();
    this.awareness.off("update", this.onAwareness);
    this.stopWaitingForBridge();
    this.stopWaitingOffline();
    this.bridgeRequests.stop();
    this.dropTransport();
    this.own.stop();
    this.undo.destroy();
    this.tree.destroy();
    this.awareness.destroy();
    this.doc.destroy();
  }

  private async connect(): Promise<void> {
    const attempt = ++this.connectAttempt;
    this.connectingSinceMs = this.now();
    try {
      const creating = this.createOnConnect;
      const transport = creating
        ? await this.open(this.ref, this.doc, this.awareness, { create: true })
        : await this.open(this.ref, this.doc, this.awareness);
      if (creating) {
        this.createOnConnect = false;
        this.onCreated?.();
      }
      if (this.destroyed || attempt !== this.connectAttempt) return transport.destroy();
      this.transport = transport;
      this.consumeBridgeHint(transport);
      this.stopWatchingTransport = transport.subscribe(() => {
        this.consumeBridgeHint(transport);
        this.refresh();
      });
      this.failedTries = 0;
      this.failedWith = null;
      this.terminalFailure = false;
      outdatedRooms.clearRef(this.ref);
    } catch (error) {
      if (this.destroyed || attempt !== this.connectAttempt) return;
      if (error instanceof AuthError && error.code === "plugin_outdated") {
        this.failOutdated(error.message);
        return;
      }
      this.failure = error instanceof Error && error.message !== "" ? error.message : "Couldn't reach specgit.";
      this.failedWith = error instanceof AuthError ? error.code : null;
      this.deletedAtValue = error instanceof RoomTokenError ? error.deletedAt : undefined;
      this.terminalFailure = isTerminalBridgeError(error);
      if (this.failedWith !== "signed_out" && this.failedWith !== "document_deleted" && !this.terminalFailure) {
        this.retryLater(retryAfterFromError(error));
      }
    }
    this.refresh();
  }

  private fail(error: unknown, terminal: boolean): void {
    this.failure = error instanceof Error && error.message !== "" ? error.message : "Couldn't reach specgit.";
    this.failedWith = error instanceof AuthError ? error.code : null;
    this.deletedAtValue = error instanceof RoomTokenError ? error.deletedAt : undefined;
    this.terminalFailure = terminal;
    this.ready = false;
    this.present = false;
    this.stopWaitingToRetry();
    this.stopRechecking();
    this.stopWaitingForBridge();
    this.stopWaitingOffline();
    if (terminal) this.bridgeRequests.stop();
    this.dropTransport();
    this.refresh();
  }

  private failOutdated(message: string): void {
    if (this.destroyed) return;
    this.failure = message;
    this.failedWith = "plugin_outdated";
    this.stopWaitingToRetry();
    this.stopWaitingForBridge();
    this.stopWaitingOffline();
    this.stopRechecking();
    this.bridgeRequests.stop();
    this.dropTransport();
    outdatedRooms.mark(this.ref, this, PLUGIN_OUTDATED_BANNER);
    this.refresh();
  }

  private retryLater(retryAfterMs?: number): void {
    this.stopWaitingToRetry();
    const base = RETRY_WAITS_MS[Math.min(this.failedTries, RETRY_WAITS_MS.length - 1)] ?? 0;
    const wait = retryAfterMs === undefined ? base : Math.max(base, retryAfterMs);
    this.failedTries += 1;
    this.retryAtMs = Date.now() + wait;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.retry();
    }, wait);
  }

  private stopWaitingToRetry(): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryAtMs = null;
  }

  private stopRechecking(): void {
    if (this.recheckTimer !== null) window.clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
  }

  private recheck(tries = 0): void {
    if (tries === 0 && !askAgain(this.transport?.steps)) return;
    if (this.destroyed || this.stopped !== null || this.startOver || this.terminalFailure || this.failedWith === "signed_out" || this.failedWith === "github_reconnect_needed" || this.failedWith === "plugin_outdated") return;
    const again = (retryAfterMs?: number): void => {
      if (this.destroyed || this.stopped !== null || this.startOver || this.terminalFailure || this.failedWith === "signed_out" || this.failedWith === "github_reconnect_needed" || this.failedWith === "plugin_outdated") return;
      const base = RECHECK_WAITS_MS[Math.min(tries, RECHECK_WAITS_MS.length - 1)] ?? 0;
      const wait = retryAfterMs === undefined ? base : Math.max(base, retryAfterMs);
      this.recheckTimer = window.setTimeout(() => {
        this.recheckTimer = null;
        this.recheck(tries + 1);
      }, wait);
    };
    this.ask().then(
      (answer) => {
        const steps = stepsIn(answer);
        if (steps?.failed) {
          if (tries + 1 < RECHECK_FAILED_TRIES) again();
        } else if (askAgain(steps) && tries + 1 < RECHECK_BEFORE_TRIES) {
          again();
        }
      },
      (error) => {
        if (
          this.destroyed ||
          this.stopped !== null ||
          this.startOver ||
          this.failedWith === "plugin_outdated" ||
          this.failedWith === "document_deleted" ||
          this.failedWith === "signed_out" ||
          this.failedWith === "github_reconnect_needed" ||
          isTerminalBridgeError(error)
        ) {
          return;
        }
        if (tries + 1 < RECHECK_FAILED_TRIES) again(retryAfterFromError(error));
      },
    );
  }

  private consumeBridgeHint(transport: Transport): void {
    const hint = transport.bridgeHint ?? null;
    if (hint === this.seenBridgeHint) return;
    this.seenBridgeHint = hint;
    if (hint) this.bridgeRequests.seed(hint);
  }

  private dropTransport(): void {
    this.stopWatchingTransport?.();
    this.transport?.destroy();
    this.transport = null;
    this.seenBridgeHint = null;
    this.stopWatchingTransport = null;
  }

  private recordVouched(): void {
    this.vouchedText = this.text.toJSON();
    this.vouchedSha = roomBaseSha(this.doc);
    if (this.vouchedSha !== null) {
      this.seenBaseShas.add(this.vouchedSha);
      if (!this.lingering && this.hasBound) this.seen?.base(this.vouchedSha);
    }
    if (this.vouchedText !== "") this.hadNonEmpty = true;
    if (this.initialText === null && (this.vouchedText !== "" || this.vouchedSha !== null)) {
      this.initialText = this.vouchedText;
      if (!this.lingering && this.hasBound) this.seen?.text(this.vouchedText, true);
    }
    this.own.vouch();
  }

  private readonly onText = (): void => {
    if (this.destroyed || !this.ready) return;
    if (this.text.length > 0) this.hadNonEmpty = true;
    if (this.lingering || !this.hasBound || !this.seen?.active()) return;
    const raw = this.text.toJSON();
    if (raw !== "" || this.hadNonEmpty || this.seenBaseShas.size > 0) this.seen.text(raw);
  };

  private readonly onBaseMeta = (): void => {
    if (this.destroyed || !this.ready) return;
    const sha = roomBaseSha(this.doc);
    if (sha !== null) {
      this.seenBaseShas.add(sha);
      if (!this.lingering && this.hasBound) this.seen?.base(sha);
    }
    if (!this.present || sha === null || sha === this.vouchedSha) return;
    const raw = this.text.toJSON();
    if (roomMatchesBaseSha(raw, toLf(raw), sha)) this.recordVouched();
  };

  private syncPeers(changed?: Iterable<number>, removed?: Iterable<number>): void {
    if (this.transport?.ending || this.startOver) return;
    if (!this.online || !this.transport?.synced) {
      if (changed === undefined && !this.online) {
        this.activeObsidianPeers.clear();
        this.peersSynced = false;
      }
      return;
    }
    if (!this.peersSynced || changed === undefined) {
      this.activeObsidianPeers.clear();
      for (const client of openObsidianWindowsIn(this.awareness)) this.activeObsidianPeers.add(client);
      this.peersSynced = true;
      return;
    }
    for (const client of changed) {
      if (client === this.doc.clientID) continue;
      if (isOpenObsidianWindow(this.awareness.getStates().get(client))) this.activeObsidianPeers.add(client);
      else this.activeObsidianPeers.delete(client);
    }
    for (const client of removed ?? []) this.activeObsidianPeers.delete(client);
  }

  private readonly onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin?: unknown): void => {
    const lostBridgeQuietly = origin === "timeout" && removed.some((client) => this.leaving.has(client));
    for (const client of [...added, ...updated]) {
      const bridge: unknown = this.awareness.getStates().get(client)?.[BRIDGE_FIELD];
      if (typeof bridge === "object" && bridge !== null) this.leaving.set(client, (bridge as { leaving?: unknown }).leaving === true);
    }
    for (const client of removed) {
      if (this.leaving.get(client) === true) this.bridgeRequests.leftOnPurpose();
      this.leaving.delete(client);
    }
    for (const [session, refused] of refusedBy(this.awareness, [...added, ...updated])) {
      const before = this.refusals.get(session);
      this.refusals.set(session, refused.count);
      if (before === undefined) continue;
      for (const one of refused.recent.filter((recent) => recent.n > before)) {
        this.own.judge(one.range, one.landed, (told) => {
          if (told) [...this.refusedListeners].forEach((listener) => listener(one.why));
        });
      }
    }
    this.syncPeers([...added, ...updated], removed);
    if (this.ready && showsBridge(this.doc, this.awareness, [...added, ...updated])) this.recordVouched();
    if (lostBridgeQuietly && this.ready) {
      this.bridgeWentSilent = true;
      this.refresh();
    }
  };

  private refresh(): void {
    if (this.destroyed) return;
    if (this.transport?.outdated) {
      this.failOutdated(this.transport.outdated);
      return;
    }
    this.own.sweep();
    const synced = this.transport?.synced ?? false;
    const fresh = isFresh(this.doc, this.awareness);
    if (this.bridgeWentSilent && fresh) this.bridgeWentSilent = false;
    this.syncPeers();
    if (this.capEvicted) {
      if (!fresh) this.capGapSeen = true;
      else if (this.capGapSeen && synced) this.capEvicted = false;
    }
    const halted = this.stopped !== null || this.startOver || this.readOnly || this.terminalFailure || this.failedWith === "signed_out" || this.failedWith === "github_reconnect_needed" || this.failedWith === "plugin_outdated";
    const clearHint = (synced && fresh) || halted;
    this.bridgeRequests.missing(synced && !fresh && !halted, clearHint);
    if (!this.ready && synced && fresh) {
      this.takeCarried();
      this.ready = true;
      mergeLedgerOf(this);
      this.present = true;
      this.recordVouched();
      this.recheck();
    } else if (this.ready) this.followBridge(synced, fresh);
    if (this.state === "connecting") this.connectingSinceMs ??= this.now();
    else this.connectingSinceMs = null;
    const seen = `${this.state}/${this.online}/${this.readOnly}/${this.present}/${this.startOver}/${this.stopped}/${this.others}/${whoIsThere(this.awareness)}/${this.alsoIn}/${this.retryAtMs}/${this.failedWith ?? ""}/${this.bridgeRetryAt ?? ""}/${this.bridgeReason ?? ""}/${this.bridgeBehind}/${this.waitsOnReview}/${this.following}/${device.away}`;
    if (seen === this.lastSeen) return;
    this.lastSeen = seen;
    this.notify();
  }

  private followBridge(synced: boolean, fresh: boolean): void {
    const connected = this.online && synced && !this.transport?.refusal;
    if (device.away) this.stopWaitingForBridge();
    if (connected || device.away) {
      this.stopWaitingOffline();
      this.offlineExpired = false;
    } else {
      this.stopWaitingForBridge();
      if (!this.offlineExpired && this.offlineTimer === null && this.stopped === null && !this.startOver) {
        this.offlineTimer = window.setTimeout(() => {
          this.offlineTimer = null;
          if (!this.destroyed && (!this.online || !this.transport?.synced || Boolean(this.transport?.refusal)) && this.stopped === null && !this.startOver) {
            this.offlineExpired = true;
            this.present = false;
            this.refresh();
          }
        }, OFFLINE_GRACE_MS);
      }
    }
    if (fresh && connected) {
      this.stopWaitingForBridge();
      if (!this.present) {
        this.present = true;
        this.recordVouched();
      }
    } else if (connected && !device.away && this.present && this.absence === null) {
      this.absence = window.setTimeout(() => {
        this.absence = null;
        if (!this.destroyed && this.present && this.online && this.transport?.synced && !this.transport?.refusal && !isFresh(this.doc, this.awareness)) {
          this.present = false;
          this.refresh();
        }
      }, BRIDGE_GRACE_MS);
    }
  }

  private stopWaitingForBridge(): void {
    if (this.absence === null) return;
    window.clearTimeout(this.absence);
    this.absence = null;
  }

  private stopWaitingOffline(): void {
    if (this.offlineTimer === null) return;
    window.clearTimeout(this.offlineTimer);
    this.offlineTimer = null;
  }

  private notify(): void {
    let failed: Error | null = null;
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue;
      try {
        listener();
      } catch (error) {
        failed ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (failed) throw failed;
  }
}
