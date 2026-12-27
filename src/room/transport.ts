import { WebSocketStatus } from "@hocuspocus/provider";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";
import { retryAfterFromError } from "../api/retry-after";
import { AuthError } from "../auth/errors";
import type { BridgeReason, RoomTokenAnswer } from "../auth/token-source";
import type { DocumentRef } from "../mapping";
import { device } from "../network/device";
import { type Lease, rejoinDelay, type SocketPool } from "../network/sockets";
import { ROOM_DELETED_MESSAGE, ROOM_DISCARDED_MESSAGE, ROOM_DIVERGED_MESSAGE, ROOM_ENDED_REASON, ROOM_OVER_BUDGET, ROOM_RENAMED_MOVED_MESSAGE, ROOM_TOO_LARGE, sessionSeedClaim } from "../protocol";
import type { RoomSteps, RoomToken, TokenSource } from "../token-source";
import { sameAccount, tokenSub } from "./account";
import { type BridgeHint, positiveSeconds } from "./bridge-requests";
import { GuardedProvider, sameLineage } from "./lineage";

export type Stop = "diverged" | "too_large" | "deleted";

export interface Transport {
  readonly name: string;
  readonly steps: RoomSteps | null;
  readonly bridgeHint?: BridgeHint | null;
  readonly joinedAt?: number | null;
  readonly endedByDeleteAt?: number | null;
  setSteps(steps: RoomSteps | null): void;
  readonly synced: boolean;
  readonly acknowledged: boolean;
  readonly startOver: boolean;
  readonly ending?: boolean;
  readonly stopped: Stop | null;
  readonly following?: boolean;
  readonly outdated?: string | null;
  readonly online: boolean;
  readonly refusal: string | null;
  readonly readOnly: boolean;
  subscribe(listener: () => void): () => void;
  destroy(): void;
}

export type OpenTransport = (ref: DocumentRef, doc: Y.Doc, awareness: Awareness, options?: { create?: boolean }) => Promise<Transport>;

const FIRST_TOKEN_MAX_AGE_MS = 60_000;
const BUDGET_SETTLE_MS = 5_000;
export const ACK_GRACE_MS = 5_000;
export const FOLLOW_WAIT_MS = 5_000;

interface TokenEvents {
  readOnly(readOnly: boolean): void;
  startOver(): void;
  deleted(): void;
  outdated(message: string): void;
  steps(steps: RoomSteps | null): void;
  bridgeHint(hint: BridgeHint | null): void;
  retryAfter(ms: number): void;
}

function hintOfToken(token: RoomTokenAnswer): BridgeHint | null {
  const wait = typeof token.bridgeWaitSeconds === "number" && Number.isFinite(token.bridgeWaitSeconds) && token.bridgeWaitSeconds > 0 ? token.bridgeWaitSeconds : undefined;
  const reason: BridgeReason | undefined = token.bridgeReason === "full" ? "full" : undefined;
  const starting = positiveSeconds(token.bridgeStartingSeconds);
  if (wait === undefined && reason === undefined && starting === undefined) return null;
  return { ...(wait === undefined ? {} : { waitSeconds: wait }), ...(reason === undefined ? {} : { reason }), ...(starting === undefined ? {} : { startingSeconds: starting }) };
}

type ActiveTokenSource = Pick<TokenSource, "roomToken"> & {
  roomToken(doc: DocumentRef, options?: { session?: string | null; active?: boolean; create?: boolean }): Promise<RoomTokenAnswer>;
};

function tokensFor(
  ref: DocumentRef,
  source: ActiveTokenSource,
  first: RoomToken,
  now: () => number,
  on: TokenEvents,
  session: () => string | null,
  isActive?: (ref: DocumentRef) => boolean,
): () => Promise<string> {
  const issued = now();
  const account = tokenSub(first.token);
  let unused: string | null = first.token;
  return async () => {
    const given = unused;
    unused = null;
    if (given !== null && now() - issued < FIRST_TOKEN_MAX_AGE_MS) return given;
    let fresh: RoomTokenAnswer;
    try {
      fresh = await source.roomToken(ref, { session: session(), ...(isActive?.(ref) ? { active: true } : {}) });
    } catch (error) {
      if (error instanceof AuthError && (error.code === "room_ended" || error.code === "signed_out")) on.startOver();
      if (error instanceof AuthError && error.code === "document_deleted") on.deleted();
      if (error instanceof AuthError && error.code === "plugin_outdated") on.outdated(error.message);
      const waitMs = retryAfterFromError(error);
      if (waitMs !== undefined) on.retryAfter(waitMs);
      throw error;
    }
    const sub = tokenSub(fresh.token);
    if (account !== null && sub !== null && !sameAccount(sub, account)) {
      on.startOver();
      throw new Error("This note was connected under a different account.");
    }
    on.readOnly(fresh.readOnly === true);
    on.steps(fresh.steps ?? null);
    on.bridgeHint(hintOfToken(fresh));
    return fresh.token;
  };
}

class ManagedProvider extends GuardedProvider {
  private tokenFailed = false;

  override permissionDeniedHandler(reason: string): void {
    this.tokenFailed = true;
    super.permissionDeniedHandler(reason);
  }

  override async sendToken(): Promise<void> {
    this.tokenFailed = false;
    await super.sendToken();
  }

  override startSync(): void {
    if (this.tokenFailed) {
      this.tokenFailed = false;
      return;
    }
    super.startSync();
  }
}

class HocuspocusTransport implements Transport {
  refusal: string | null = null;
  startOver = false;
  ending = false;
  stopped: Stop | null = null;
  outdated: string | null = null;
  following = false;
  private followTimer: number | null = null;
  private readonly listeners = new Set<() => void>();
  private rejoins = 0;
  private budgetRejoins = 0;
  private budgetRefused = false;
  private rejoining: number | null = null;
  private budgetSettle: number | null = null;
  private connectOnClose = false;
  private pendingRetryAfterMs: number | null = null;
  private unacknowledgedTooLong = false;
  private ackTimer: number | null = null;
  private waitingEdits = 0;
  private probing = false;
  private readonly stopProbing = device.subscribe(() => {
    if (device.away) this.stopFollowing();
    if (device.away && this.live) this.probe();
  });

  constructor(
    private readonly provider: GuardedProvider,
    private readonly lease: Lease,
    readonly name: string,
    doc: Y.Doc,
    private isReadOnly: boolean,
    private latestSteps: RoomSteps | null,
    private latestBridgeHint: BridgeHint | null = null,
    private readonly random: () => number = Math.random,
    readonly joinedAt: number | null = null,
    readonly endedByDeleteAt: number | null = null,
  ) {
    provider.on("unsyncedChanges", (event?: { number?: number }) => {
      if (!this.probing) this.watchAcknowledgement(event?.number);
    });
    provider.on("synced", () => {
      this.ending = false;
      this.stopFollowing();
      this.rejoins = 0;
      this.connectOnClose = false;
      this.pendingRetryAfterMs = null;
      this.clearBudgetSettle();
      if (this.budgetRefused || this.budgetRejoins > 0) {
        this.budgetSettle = window.setTimeout(() => {
          this.budgetSettle = null;
          this.budgetRejoins = 0;
          this.budgetRefused = false;
          this.changed();
        }, BUDGET_SETTLE_MS);
      }
      provider.guardReconnects((roomVector) => {
        if (sameLineage(doc, roomVector)) return true;
        this.restart();
        return false;
      });
      this.changed();
    });
    provider.on("message", () => device.back());
    provider.on("status", () => {
      this.changed();
      this.connectIfClosed();
    });
    provider.on("authenticationFailed", ({ reason }: { reason: string }) => this.refused(reason));
    provider.on("authenticated", () => {
      this.refusal = null;
      this.connectOnClose = false;
      this.pendingRetryAfterMs = null;
      this.changed();
    });
    provider.on("stateless", ({ payload }: { payload: string }) => {
      if (payload === ROOM_DIVERGED_MESSAGE) this.stop("diverged");
      else if (payload === ROOM_TOO_LARGE) this.stop("too_large");
      else if (payload === ROOM_DELETED_MESSAGE) this.stop("deleted");
      else if (payload === ROOM_DISCARDED_MESSAGE) {
        if (this.live && !this.ending) {
          this.ending = true;
          this.changed();
        }
      } else if (payload === ROOM_RENAMED_MOVED_MESSAGE) this.expectMove();
      else if (payload === ROOM_OVER_BUDGET) {
        this.budgetRefused = true;
        this.changed();
        this.rejoin(true);
      }
    });
    provider.on("close", (payload?: { event?: { code?: number; reason?: string } }) => {
      if ((payload?.event?.code === 4205 || payload?.event?.reason === "Reset Connection") && this.live) this.ending = true;
      this.clearBudgetSettle();
      this.changed();
      if (this.connectOnClose) this.connectIfClosed();
      else if (this.lease.socket.status === WebSocketStatus.Connected) this.rejoin();
    });
    provider.attach();
  }

  get synced(): boolean {
    return this.provider.isSynced;
  }

  get online(): boolean {
    return this.live && this.lease.socket.status === WebSocketStatus.Connected && this.provider.isAuthenticated && !this.unacknowledgedTooLong;
  }

  private probe(): void {
    const waiting = this.provider.unsyncedChanges;
    this.probing = true;
    this.provider.forceSync();
    this.probing = false;
    this.provider.unsyncedChanges += waiting;
  }

  private watchAcknowledgement(reported?: number): void {
    const waiting = reported ?? (this.provider.hasUnsyncedChanges ? Math.max(this.waitingEdits, 1) : 0);
    const progressed = waiting < this.waitingEdits;
    this.waitingEdits = waiting;
    if (waiting === 0) {
      this.clearAckTimer();
      if (!this.unacknowledgedTooLong) return;
      this.unacknowledgedTooLong = false;
      this.changed();
      return;
    }
    if (progressed) {
      this.clearAckTimer();
      if (this.unacknowledgedTooLong) {
        this.unacknowledgedTooLong = false;
        this.changed();
      }
    }
    if (this.ackTimer !== null || this.unacknowledgedTooLong) return;
    this.ackTimer = window.setTimeout(() => {
      this.ackTimer = null;
      this.unacknowledgedTooLong = true;
      this.changed();
    }, ACK_GRACE_MS);
  }

  private clearAckTimer(): void {
    if (this.ackTimer !== null) window.clearTimeout(this.ackTimer);
    this.ackTimer = null;
  }

  get acknowledged(): boolean {
    return this.synced && this.online && !this.provider.hasUnsyncedChanges && !this.budgetRefused;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get readOnly(): boolean {
    return this.isReadOnly;
  }

  get steps(): RoomSteps | null {
    return this.latestSteps;
  }

  get bridgeHint(): BridgeHint | null {
    return this.latestBridgeHint;
  }

  setBridgeHint(hint: BridgeHint | null): void {
    if (hint === null && this.latestBridgeHint === null) return;
    this.latestBridgeHint = hint;
    this.changed();
  }

  setRetryAfter(ms: number): void {
    this.pendingRetryAfterMs = ms;
  }

  setSteps(steps: RoomSteps | null): void {
    if (steps !== null && steps.said !== null) this.latestSteps = steps;
  }

  setReadOnly(readOnly: boolean): void {
    if (readOnly === this.isReadOnly) return;
    this.isReadOnly = readOnly;
    this.changed();
  }

  restart(): void {
    if (!this.live) return;
    this.startOver = true;
    this.end();
    this.changed();
  }

  stopForDeleted(): void {
    this.stop("deleted");
  }

  stopForOutdated(message: string): void {
    if (!this.live) return;
    this.outdated = message;
    this.end();
    this.changed();
  }

  destroy(): void {
    this.listeners.clear();
    this.clearAckTimer();
    this.stopFollowing();
    this.stopProbing();
    this.stopRejoining();
    this.provider.destroy();
    this.lease.release();
  }

  private get live(): boolean {
    return this.stopped === null && !this.startOver && this.outdated === null;
  }

  private expectMove(): void {
    this.stopFollowing();
    this.following = true;
    this.followTimer = window.setTimeout(() => {
      this.stopFollowing();
      this.changed();
    }, FOLLOW_WAIT_MS);
    this.changed();
  }

  private stopFollowing(): void {
    if (this.followTimer !== null) window.clearTimeout(this.followTimer);
    this.followTimer = null;
    this.following = false;
  }

  private changed(): void {
    this.listeners.forEach((listener) => listener());
  }

  private refused(reason: string): void {
    this.clearBudgetSettle();
    if (!this.live) return;
    if (reason === ROOM_ENDED_REASON) return this.restart();
    if (reason === ROOM_TOO_LARGE) return this.stop("too_large");
    this.refusal = reason;
    this.changed();
    this.rejoin();
  }

  private stop(why: Stop): void {
    if (!this.live) return;
    this.stopped = why;
    this.end();
    this.changed();
  }

  private end(): void {
    this.pendingRetryAfterMs = null;
    this.stopFollowing();
    this.stopRejoining();
    this.provider.detach();
  }

  private connectIfClosed(): void {
    if (!this.connectOnClose || !this.live || this.lease.socket.status !== WebSocketStatus.Disconnected) return;
    this.connectOnClose = false;
    void this.lease.socket.connect();
  }

  private rejoin(budget = false): void {
    this.clearBudgetSettle();
    if (!this.live || this.rejoining !== null) return;
    const { socket } = this.lease;
    this.connectOnClose = false;
    socket.disconnect();
    const attempt = budget ? this.budgetRejoins++ : this.rejoins++;
    const retryAfterMs = this.pendingRetryAfterMs;
    this.pendingRetryAfterMs = null;
    const wait = Math.max(rejoinDelay(attempt, this.random), retryAfterMs ?? 0);
    this.rejoining = window.setTimeout(() => {
      this.rejoining = null;
      if (!this.live) return;
      if (socket.status === WebSocketStatus.Connected) this.connectOnClose = true;
      void socket.connect();
    }, wait);
  }

  private clearBudgetSettle(): void {
    if (this.budgetSettle !== null) window.clearTimeout(this.budgetSettle);
    this.budgetSettle = null;
  }

  private stopRejoining(): void {
    this.clearBudgetSettle();
    this.connectOnClose = false;
    if (this.rejoining !== null) window.clearTimeout(this.rejoining);
    this.rejoining = null;
  }
}

export function hocuspocusTransport(
  sockets: SocketPool,
  tokens: TokenSource,
  now: () => number = Date.now,
  isActive?: (ref: DocumentRef) => boolean,
  random: () => number = Math.random,
): OpenTransport {
  const source = tokens as ActiveTokenSource;
  return async (ref, doc, awareness, options) => {
    const first = await source.roomToken(ref, {
      session: sessionSeedClaim(doc),
      ...(isActive?.(ref) ? { active: true } : {}),
      ...(options?.create === true ? { create: true } : {}),
    });
    const lease = sockets.lease(first.url);
    let transport: HocuspocusTransport | null = null;
    const token = tokensFor(
      ref,
      source,
      first,
      now,
      {
        readOnly: (readOnly) => transport?.setReadOnly(readOnly),
        startOver: () => transport?.restart(),
        deleted: () => transport?.stopForDeleted(),
        outdated: (message) => transport?.stopForOutdated(message),
        steps: (steps) => transport?.setSteps(steps),
        bridgeHint: (hint) => transport?.setBridgeHint(hint),
        retryAfter: (ms) => transport?.setRetryAfter(ms),
      },
      () => sessionSeedClaim(doc),
      isActive,
    );
    const provider = new ManagedProvider({ websocketProvider: lease.socket, name: first.room, document: doc, awareness, token });
    transport = new HocuspocusTransport(provider, lease, first.room, doc, first.readOnly === true, first.steps ?? null, hintOfToken(first), random, first.joinedAt ?? null, first.endedByDeleteAt ?? null);
    return transport;
  };
}
