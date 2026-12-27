import { JOIN_PATIENCE_MS } from "../editor/note-words";
import { type DocumentRef, docKey as keyOf } from "../mapping";
import { type Identity, publishIdentity } from "../presence";
import { Room } from "./room";
import { type RoomWatch, RoomWatchLedger } from "./room-seen";
import type { TokenSource } from "../token-source";
import type { OpenTransport } from "./transport";

export const LINGER_MS = 15_000;

export const RETRY_AFTER_MS = 5_000;

const RETIRED_TTL_MS = 15 * 60_000;
const KEPT_ENDED_MS = 60_000;
const MAX_RETIRED = 500;

interface Entry {
  room: Room;
  holders: number;
  closing: number | null;
  lastTried: number;
  noLinger?: boolean;
}

type PoolTokens = Pick<TokenSource, "askForBridge"> & {
  retire?(doc: DocumentRef): void;
  unretire?(doc: DocumentRef): void;
  keeps?(doc: DocumentRef): unknown;
};

export class RoomPool {
  private static readonly activePools = new Set<RoomPool>();
  private readonly entries = new Map<string, Entry>();
  private readonly retired = new Set<Entry>();
  private readonly retiredPaths = new Map<string, number>();
  private readonly keptPaths = new Map<string, number>();
  private readonly roomListeners = new Set<() => void>();
  private readonly carried = new Map<string, { update: Uint8Array; at: number }>();
  private readonly watches = new RoomWatchLedger();

  constructor(
    private readonly open: OpenTransport,
    private readonly identity: () => Identity,
    private readonly closed: (ref: DocumentRef) => void,
    private readonly tokens: PoolTokens,
    private readonly now: () => number = Date.now,
    private readonly isActive?: (ref: DocumentRef) => boolean,
    private readonly wasRecentlyClosed?: (ref: DocumentRef) => boolean,
    private readonly draftHooks?: { hasOpenDraft?: (ref: DocumentRef) => boolean; onCreatedClosed?: (ref: DocumentRef) => void },
  ) {
    RoomPool.activePools.add(this);
  }

  static dropFor(ref: DocumentRef): void {
    for (const pool of RoomPool.activePools) pool.drop(ref);
  }

  static keepFor(ref: DocumentRef): void {
    for (const pool of RoomPool.activePools) pool.keep(ref);
  }

  static hasRoomFor(ref: DocumentRef): boolean {
    for (const pool of RoomPool.activePools) if (pool.hasRoom(ref)) return true;
    return false;
  }

  static watchFor(ref: DocumentRef): RoomWatch {
    const watches = [...RoomPool.activePools].map((pool) => pool.watchRoom(ref));
    if (watches.length === 1) return watches[0]!;
    return {
      saw: (spec) => watches.some((one) => one.saw(spec)),
      stop: () => watches.forEach((one) => one.stop()),
    };
  }

  watchRoom(ref: DocumentRef): RoomWatch {
    const key = keyOf(ref);
    const current: Room[] = [];
    const active = this.entries.get(key);
    if (active && active.holders > 0) current.push(active.room);
    for (const old of this.retired) if (old.holders > 0 && keyOf(old.room.ref) === key) current.push(old.room);
    return this.watches.watch(ref, current);
  }

  hasRoom(ref: DocumentRef): boolean {
    return this.entries.has(keyOf(ref));
  }

  carry(ref: DocumentRef, update: Uint8Array): void {
    const key = keyOf(ref);
    const room = this.entries.get(key)?.room;
    if (room) room.carry(update);
    else this.carried.set(key, { update, at: this.now() });
  }

  uncarry(ref: DocumentRef): void {
    this.carried.delete(keyOf(ref));
  }

  roomFor(ref: DocumentRef): Room | null {
    return this.entries.get(keyOf(ref))?.room ?? null;
  }

  onRoomsChanged(listener: () => void): () => void {
    this.roomListeners.add(listener);
    return () => void this.roomListeners.delete(listener);
  }

  private notifyRooms(): void {
    for (const listener of [...this.roomListeners]) {
      if (this.roomListeners.has(listener)) listener();
    }
  }

  hasActive(ref: DocumentRef): boolean {
    return (this.entries.get(keyOf(ref))?.holders ?? 0) > 0;
  }

  get activeCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.holders > 0) count++;
    return count;
  }

  heldRooms(): Array<{ room: string; ref: DocumentRef }> {
    const held: Array<{ room: string; ref: DocumentRef }> = [];
    for (const entry of this.entries.values()) if (entry.holders > 0 && entry.room.name !== null) held.push({ room: entry.room.name, ref: entry.room.ref });
    return held;
  }

  evictedByServer(names: readonly string[]): void {
    for (const entry of this.entries.values()) if (entry.room.name !== null && names.includes(entry.room.name)) entry.room.evictedByCap();
  }

  retryFull(): void {
    for (const entry of this.entries.values()) if (entry.room.bridgeReason === "full") entry.room.nudgeBridge(true);
  }

  activeRefs(): DocumentRef[] {
    const active: DocumentRef[] = [];
    for (const entry of this.entries.values()) if (entry.holders > 0) active.push(entry.room.ref);
    return active;
  }

  liveRefs(): DocumentRef[] {
    const live: DocumentRef[] = [];
    for (const entry of this.entries.values()) {
      if (entry.holders > 0 && entry.room.state !== "failed" && entry.room.bridgeReason !== "full" && entry.room.stopped === null) {
        live.push(entry.room.ref);
      }
    }
    return live;
  }

  private rememberRetired(key: string): void {
    this.retiredPaths.delete(key);
    this.retiredPaths.set(key, this.now());
    while (this.retiredPaths.size > MAX_RETIRED) {
      const oldest = this.retiredPaths.keys().next().value;
      if (oldest === undefined) break;
      this.retiredPaths.delete(oldest);
    }
  }

  private isRetired(key: string): boolean {
    const at = this.retiredPaths.get(key);
    if (at === undefined) return false;
    if (this.now() - at > RETIRED_TTL_MS) {
      this.retiredPaths.delete(key);
      return false;
    }
    return true;
  }

  keep(ref: DocumentRef): void {
    const key = keyOf(ref);
    this.retiredPaths.delete(key);
    this.keptPaths.set(key, this.now());
    for (const old of [...this.retired]) {
      if (keyOf(old.room.ref) !== key || old.holders > 0) continue;
      this.retired.delete(old);
      old.room.destroy();
    }
    const entry = this.entries.get(key);
    if (entry && entry.holders <= 0 && (entry.noLinger === true || entry.room.state === "failed" || entry.room.bridgeBehind || entry.room.startOver)) {
      if (entry.closing !== null) window.clearTimeout(entry.closing);
      this.entries.delete(key);
      entry.room.destroy();
    }
    this.tokens.unretire?.(ref);
  }

  drop(ref: DocumentRef): void {
    const key = keyOf(ref);
    this.rememberRetired(key);
    this.tokens.retire?.(ref);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (entry.closing !== null) {
      window.clearTimeout(entry.closing);
      entry.closing = null;
    }
    entry.noLinger = true;
    if (entry.holders <= 0) entry.room.destroy();
    else this.retired.add(entry);
    this.closed(entry.room.ref);
    this.notifyRooms();
  }

  rejoin(ref: DocumentRef): void {
    const key = keyOf(ref);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.replace(key, entry, entry.room);
  }

  acquire(ref: DocumentRef): Room {
    const key = keyOf(ref);
    let entry = this.entries.get(key);
    if (entry?.noLinger === true) {
      this.entries.delete(key);
      this.retired.add(entry);
      entry = undefined;
    } else if (
      entry &&
      entry.holders <= 0 &&
      (entry.room.state === "failed" || entry.room.bridgeStopped) &&
      entry.room.failureCode !== "plugin_outdated" &&
      entry.room.failureCode !== "document_deleted"
    ) {
      if (entry.closing !== null) window.clearTimeout(entry.closing);
      this.entries.delete(key);
      entry.room.destroy();
      this.closed(ref);
      entry = undefined;
    }
    const existing = entry !== undefined;
    if (!entry) {
      entry = { room: this.newRoom(ref), holders: 0, closing: null, lastTried: this.now() };
      this.entries.set(key, entry);
      this.watch(key, entry);
      this.notifyRooms();
    }
    if (entry.closing !== null) {
      window.clearTimeout(entry.closing);
      entry.closing = null;
      entry.room.setHeld(true);
    }
    entry.holders++;
    if (existing && entry.room.state === "joining") entry.room.nudgeBridge();
    return entry.room;
  }

  release(room: Room, now = false): void {
    let current = room;
    while (current.successor) current = current.successor;
    const key = keyOf(current.ref);
    const entry = this.entries.get(key);
    if (entry && entry.room === current) {
      if (--entry.holders > 0) return;
      const close = (): void => {
        current.destroy();
        if (this.entries.get(key) === entry) this.entries.delete(key);
        this.closed(room.ref);
        this.notifyRooms();
      };
      if (now || entry.noLinger === true) close();
      else {
        current.setHeld(false);
        entry.closing = window.setTimeout(close, LINGER_MS);
      }
      return;
    }
    for (const old of this.retired) {
      if (old.room !== current) continue;
      if (--old.holders > 0) return;
      this.retired.delete(old);
      current.destroy();
      return;
    }
  }

  private newRoom(ref: DocumentRef): Room {
    const key = keyOf(ref);
    const create = !this.tokens.keeps?.(ref) && this.draftHooks?.hasOpenDraft?.(ref) !== true && (this.isRetired(key) || this.wasRecentlyClosed?.(ref) === true);
    const ask = this.tokens.askForBridge as (doc: DocumentRef, options?: { session?: string | null; active?: boolean }) => Promise<unknown>;
    const seen = this.watches.sinkFor(ref);
    const room = new Room(
      ref,
      this.open,
      this.identity(),
      (session) => ask.call(this.tokens, ref, { session, ...(this.isActive?.(ref) ? { active: true } : {}) }),
      create ? { create: true, onCreated: () => { this.retiredPaths.delete(key); this.draftHooks?.onCreatedClosed?.(ref); }, now: this.now, seen } : { now: this.now, seen },
    );
    const carried = this.carried.get(key);
    if (carried && this.now() - carried.at <= KEPT_ENDED_MS) room.carry(carried.update);
    this.carried.delete(key);
    return room;
  }

  identityChanged(): void {
    for (const entry of this.entries.values()) publishIdentity(entry.room.awareness, this.identity());
  }

  reset(): void {
    this.retiredPaths.clear();
    for (const [key, entry] of [...this.entries]) this.replace(key, entry, entry.room);
  }

  dropRepo(repo: string): void {
    for (const [key, entry] of [...this.entries]) {
      if (entry.room.ref.repo !== repo) continue;
      if (entry.closing !== null) window.clearTimeout(entry.closing);
      this.entries.delete(key);
      entry.room.destroy();
      this.closed(entry.room.ref);
    }
    for (const old of [...this.retired]) {
      if (old.room.ref.repo !== repo) continue;
      if (old.closing !== null) window.clearTimeout(old.closing);
      this.retired.delete(old);
      old.room.destroy();
    }
    for (const key of [...this.retiredPaths.keys()]) {
      if (key.startsWith(`${repo}\0`)) this.retiredPaths.delete(key);
    }
    for (const key of [...this.keptPaths.keys()]) {
      if (key.startsWith(`${repo}\0`)) this.keptPaths.delete(key);
    }
    this.notifyRooms();
  }

  retryFailed(gap = RETRY_AFTER_MS): void {
    const now = this.now();
    const explicit = gap === 0;
    for (const [key, entry] of [...this.entries]) {
      if (now - entry.lastTried < gap) continue;
      if (entry.room.bridgeBehind && entry.room.stopped === null && !entry.room.startOver) {
        entry.lastTried = now;
        this.replace(key, entry, entry.room);
        continue;
      }
      const unrecoverable = entry.room.failureCode === "plugin_outdated" || entry.room.failureCode === "document_deleted";
      if (explicit && !unrecoverable && entry.room.stopped === null && !entry.room.startOver) {
        const stuckConnecting =
          entry.room.state === "connecting" &&
          entry.room.connectingSince !== null &&
          now - entry.room.connectingSince >= JOIN_PATIENCE_MS;
        if (stuckConnecting || (entry.room.state !== "failed" && entry.room.bridgeStopped)) {
          entry.lastTried = now;
          this.replace(key, entry, entry.room);
          continue;
        }
      }
      if (entry.room.state === "joining" || (entry.room.state === "ready" && !entry.room.bridgeHere)) {
        if (entry.room.bridgeStopped) continue;
        entry.lastTried = now;
        entry.room.nudgeBridge(explicit);
        continue;
      }
      if (entry.room.state !== "failed" || unrecoverable) continue;
      if (!explicit && entry.room.terminalFailed) continue;
      entry.lastTried = now;
      if (explicit && (entry.room.terminalFailed || entry.room.bridgeStopped)) {
        this.replace(key, entry, entry.room);
      } else {
        entry.room.retry();
      }
    }
  }

  destroy(): void {
    RoomPool.activePools.delete(this);
    for (const entry of this.entries.values()) {
      if (entry.closing !== null) window.clearTimeout(entry.closing);
      entry.room.destroy();
      this.closed(entry.room.ref);
    }
    for (const entry of this.retired) {
      if (entry.closing !== null) window.clearTimeout(entry.closing);
      entry.room.destroy();
    }
    this.entries.clear();
    this.retired.clear();
    this.retiredPaths.clear();
    this.roomListeners.clear();
    this.watches.clear();
  }

  private watch(key: string, entry: Entry): void {
    const room = entry.room;
    const stop = room.subscribe(() => {
      if (!room.startOver && !(room.failureCode === "room_ended" && this.keptPaths.has(key))) return;
      stop();
      void Promise.resolve().then(() => this.replace(key, entry, room));
    });
  }

  private replace(key: string, entry: Entry, old: Room): void {
    if (entry.room !== old || this.entries.get(key) !== entry) return;
    this.closed(old.ref);
    const keptAt = this.keptPaths.get(key);
    this.keptPaths.delete(key);
    if (keptAt !== undefined && this.now() - keptAt <= KEPT_ENDED_MS && (old.startOver || old.failureCode === "room_ended")) {
      this.rememberRetired(key);
      this.tokens.retire?.(old.ref);
    }
    if (entry.holders === 0) {
      if (entry.closing !== null) window.clearTimeout(entry.closing);
      this.entries.delete(key);
    } else {
      entry.room = this.newRoom(old.ref);
      entry.lastTried = this.now();
      this.watch(key, entry);
      old.supersede(entry.room);
    }
    old.destroy();
    this.notifyRooms();
  }
}
