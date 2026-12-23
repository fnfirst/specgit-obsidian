import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { retryAfterFromError } from "../api/retry-after";
import { AuthError, type AuthErrorCode } from "../auth/errors";
import type { DocumentRef } from "../mapping";
import { type Here, type Identity, otherPeople, othersIn, publishIdentity, whoIsThere } from "../presence";
import { isTerminalBridgeError } from "../room/bridge-requests";
import { outdatedRooms, PLUGIN_OUTDATED_BANNER } from "../room/outdated";
import type { OpenTransport, Stop, Transport } from "../room/transport";
import { applyBaseRoomEdit, baseRoomBaseline, readBaseSource, reconcileBaseRoom } from "../shared/base/base-room";
import { personClientId } from "../shared/review-flow";

type BaseRoomState = "connecting" | "settling" | "ready" | "failed";

type BaseRoomReason = "no_copy" | "bad_copy" | "refused" | "unreachable" | AuthErrorCode;

interface BaseRoomProblem {
  reason: BaseRoomReason;
  message: string | null;
}

const SEED_WAIT_MS = 400;

const BASE_RETRY_WAITS_MS: readonly number[] = [5_000, 10_000, 20_000, 30_000];

export class LiveBaseRoom {
  readonly doc = Object.assign(new Y.Doc(), { clientID: personClientId() });
  readonly awareness = new Awareness(this.doc);
  private transport: Transport | null = null;
  private stopWatchingTransport: (() => void) | null = null;
  private failure: BaseRoomProblem | null = null;
  private ready = false;
  private settled = false;
  private destroyed = false;
  private ended = false;
  private attempt = 0;
  private settleTimer: number | null = null;
  private retryTimer: number | null = null;
  private failedTries = 0;
  private lastSeen = "";
  private readonly listeners = new Set<() => void>();
  private readonly sourceListeners = new Set<() => void>();

  constructor(
    readonly ref: DocumentRef,
    private readonly open: OpenTransport,
    identity: Identity,
    private readonly readGit: (ref: DocumentRef) => Promise<string | null>,
  ) {
    publishIdentity(this.awareness, identity);
    this.awareness.on("update", this.onAwareness);
    this.doc.on("update", this.onUpdate);
    void this.connect();
  }

  get state(): BaseRoomState {
    if (this.failure !== null) return "failed";
    if (this.ready) return "ready";
    if (this.transport?.refusal) return "failed";
    return this.transport?.synced ? "settling" : "connecting";
  }

  get problem(): BaseRoomProblem | null {
    if (this.failure !== null) return this.failure;
    const refusal = this.transport?.refusal;
    return refusal ? { reason: "refused", message: refusal } : null;
  }

  get online(): boolean {
    return this.transport?.online ?? false;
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
    return this.transport?.stopped ?? (this.failure?.reason === "document_deleted" ? "deleted" : null);
  }

  get others(): number {
    return othersIn(this.awareness);
  }

  get otherPeople(): Here[] {
    return otherPeople(this.awareness);
  }

  source(): string {
    return readBaseSource(this.doc);
  }

  apply(prev: string, next: string): boolean {
    if (this.destroyed || this.state !== "ready" || this.readOnly || this.stopped !== null || this.startOver) return false;
    return applyBaseRoomEdit(this.doc, prev, next, { keepText: true });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  onSource(listener: () => void): () => void {
    this.sourceListeners.add(listener);
    return () => void this.sourceListeners.delete(listener);
  }

  retry(): void {
    if (this.destroyed || this.ready || this.state !== "failed" || this.startOver) return;
    if (this.failure?.reason === "plugin_outdated" || this.failure?.reason === "document_deleted") return;
    this.stopTimers();
    this.failure = null;
    this.dropTransport();
    this.refresh();
    void this.connect();
  }

  destroy(): void {
    this.destroyed = true;
    outdatedRooms.clear(this.ref, this);
    this.stopTimers();
    this.listeners.clear();
    this.sourceListeners.clear();
    this.awareness.off("update", this.onAwareness);
    this.doc.off("update", this.onUpdate);
    this.dropTransport();
    this.awareness.destroy();
    this.doc.destroy();
  }

  private async connect(): Promise<void> {
    const attempt = ++this.attempt;
    try {
      const transport = await this.open(this.ref, this.doc, this.awareness);
      if (this.destroyed || attempt !== this.attempt) return transport.destroy();
      this.transport = transport;
      this.stopWatchingTransport = transport.subscribe(() => this.refresh());
      this.failedTries = 0;
      outdatedRooms.clearRef(this.ref);
    } catch (error) {
      if (this.destroyed || attempt !== this.attempt) return;
      const code = error instanceof AuthError ? error.code : null;
      if (code === "plugin_outdated") return this.failOutdated((error as AuthError).message);
      if (code === "room_ended") this.ended = true;
      this.fail(code ?? "unreachable", error);
      if (code !== "signed_out" && !isTerminalBridgeError(error)) this.retryLater(retryAfterFromError(error));
    }
    this.refresh();
  }

  private fail(reason: BaseRoomReason, error?: unknown): void {
    this.failure = { reason, message: error instanceof Error ? error.message : null };
  }

  private failOutdated(message: string): void {
    this.failure = { reason: "plugin_outdated", message };
    this.stopTimers();
    this.dropTransport();
    outdatedRooms.mark(this.ref, this, PLUGIN_OUTDATED_BANNER);
    this.refresh();
  }

  private retryLater(retryAfterMs?: number): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    const base = BASE_RETRY_WAITS_MS[Math.min(this.failedTries, BASE_RETRY_WAITS_MS.length - 1)] ?? 0;
    this.failedTries += 1;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.retry();
    }, Math.max(base, retryAfterMs ?? 0));
  }

  private stopTimers(): void {
    this.stopSettling();
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private stopSettling(): void {
    if (this.settleTimer !== null) window.clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.settled = false;
  }

  private dropTransport(): void {
    this.stopWatchingTransport?.();
    this.stopWatchingTransport = null;
    this.transport?.destroy();
    this.transport = null;
  }

  private async seed(): Promise<void> {
    const attempt = this.attempt;
    const overtaken = (): boolean => this.destroyed || attempt !== this.attempt || !this.transport?.synced || this.startOver || this.stopped !== null;
    let text: string | null;
    try {
      text = await this.readGit(this.ref);
    } catch (error) {
      if (overtaken() || this.ready) return;
      this.fail(error instanceof AuthError ? error.code : "unreachable", error);
      this.retryLater(retryAfterFromError(error));
      return this.refresh();
    }
    if (overtaken() || this.ready || this.readOnly) return;
    if (baseRoomBaseline(this.doc) === null) {
      if (text === null) this.fail("no_copy");
      else if (reconcileBaseRoom(this.doc, text).kind === "unseedable") this.fail("bad_copy");
    }
    this.refresh();
  }

  private readonly onAwareness = (): void => this.refresh();

  private readonly onUpdate = (_update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction): void => {
    this.refresh();
    if (!transaction.local && this.ready) [...this.sourceListeners].forEach((listener) => listener());
  };

  private refresh(): void {
    if (this.destroyed) return;
    if (this.transport?.outdated && this.failure?.reason !== "plugin_outdated") return this.failOutdated(this.transport.outdated);
    if (!this.ready) this.join();
    const seen = `${this.state}/${this.problem?.reason ?? ""}/${this.online}/${this.readOnly}/${this.acknowledged}/${this.startOver}/${this.stopped}/${this.others}/${whoIsThere(this.awareness)}/${this.following}`;
    if (seen === this.lastSeen) return;
    this.lastSeen = seen;
    [...this.listeners].forEach((listener) => listener());
  }

  private join(): void {
    if (!this.transport?.synced) return this.stopSettling();
    if (this.settled) {
      if (baseRoomBaseline(this.doc) === null) return;
      this.failure = null;
      this.ready = true;
    } else {
      this.settleTimer ??= window.setTimeout(() => {
        this.settleTimer = null;
        this.settled = true;
        if (baseRoomBaseline(this.doc) === null && !this.readOnly) void this.seed();
        else this.refresh();
      }, SEED_WAIT_MS);
    }
  }
}
