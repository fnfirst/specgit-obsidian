import type { TFile } from "obsidian";
import type { MainFile } from "../auth/git-copy";
import { gitBlobShaOfText } from "../changes/blob-sha";
import type { ChangesModel } from "../changes/model";
import type { ReviewKey } from "../changes/review-key";
import { sameBaseText } from "../changes/same-base";
import type { Connections } from "../connect/connections";
import type { BaseStore, LocalState } from "../disk/bases";
import { Budget } from "../disk/diff";
import type { GuardedVault } from "../disk/guarded-vault";
import { toLf, withBomAndEol } from "../disk/line-endings";
import { mergeFile } from "../disk/structured-merge";
import { JOIN_PATIENCE_MS, SAID } from "../editor/note-words";
import type { ReviewRequest } from "../editor/services";
import { docKey, type DocumentRef, noteName } from "../mapping";
import { device } from "../network/device";
import type { Identity } from "../presence";
import type { OwnRestarts } from "../room/own-restarts";
import { OFFLINE_GRACE_MS } from "../room/room";
import { FOLLOW_WAIT_MS, type OpenTransport } from "../room/transport";
import { forBase, sameLogin } from "../shared/review-flow";
import { draftKey, draftWriter } from "../stay/draft-state";
import type { LiveGate } from "../stay/live-gate";
import { joinFailedWords, type NoteStatus, type StatusBoard } from "../status";
import { CHOICE_WORDS, DRAFT_SAID, STAY_HELD } from "../stay/words";
import type { RoomSteps } from "../token-source";
import { BaseBinding, type BindingPorts } from "./binding";
import { agreedWithoutUnsaved, carryOver, clashOnly, hasUnsaved, type LeftRoom, moved, movedAll, type Unconfirmed } from "./carry-over";
import { isMainBeforeDraft, isOtherDraft, isVersion, mainShaOf, withItsDraft } from "./late-draft";
import { ManagerRoom } from "./manager-room";
import { MERGE_MS, Question } from "./question";
import type { TellPorts, Told } from "./told";
import type { BaseWriters } from "./writers";

interface BasePanes extends BaseWriters {
  paths(): readonly string[];
  onPanes(listener: () => void): () => void;
  showView(path: string, from: string, to: string): void;
}

export interface LivePorts extends TellPorts {
  panes: BasePanes;
  file: Pick<GuardedVault, "read" | "process" | "hasUnsavedText">;
  gate: Pick<LiveGate, "bind" | "end" | "move" | "write" | "roomEnded" | "waiting">;
  model: Pick<ChangesModel, "learnSent" | "rebased" | "offerChoice" | "vault" | "draftFor" | "draftsKnown" | "sentSha" | "sentTo" | "cacheEntry" | "hashAlgorithm" | "state" | "refresh" | "subscribe" | "onLooked" | "accessLost" | "operations">;
  connections: Connections;
  status: Pick<StatusBoard, "set" | "get" | "stayOn">;
  documentFor(path: string): DocumentRef | null;
  place(): string;
  signedIn(): boolean;
  login(): string;
  identity(): Identity;
  open: OpenTransport;
  leave(doc: DocumentRef): void;
  readGitHub(doc: DocumentRef): Promise<MainFile>;
  gitBlob(doc: DocumentRef, sha: string): Promise<string | null>;
  ask(request: ReviewRequest): Promise<string | null>;
  renameOutcome(from: string): Promise<boolean> | null;
  discardedDraft(doc: DocumentRef, prNumber: number): Promise<string | null>;
  heldWhy(path: string): string | null;
  ownRestarts: Pick<OwnRestarts, "pending" | "own" | "settle">;
  joined(path: string, doc: DocumentRef): void;
  storage: LocalState;
  onSettings(listener: () => void): () => void;
}

type EndReason = "left" | "dropped" | "failed" | "conflict" | "offline" | "blocked" | "deleted" | "ending";

export interface Waiting {
  ready(): boolean;
  modified(): void;
  decided(): Decided | null;
  renamed(file: TFile, doc: DocumentRef): boolean;
  handOver(): Handed;
  drop(): void;
}

interface Decided {
  text: string;
  sha: string;
}

interface Handed {
  room: ManagerRoom | null;
  agreed: string | null;
  agreedSha: string | null;
  shared: string | null;
  mainUnderDraft: string | null;
  closedHere: boolean;
  prNumber: number | null;
}

interface Version {
  sha: string;
  main: boolean;
  to: ReviewKey | null;
}

export interface Left extends LeftRoom {
  prNumber: number | null;
  marks: string;
  typedBefore?: readonly number[];
  unconfirmed?: Unconfirmed;
}

interface Pair {
  github: string;
  baseline: string;
}

interface Contradiction extends Pair {
  path: string;
  main: boolean;
  text: string;
  askedOn: string | null;
}

export const NOT_LIVE = { online: false, readOnly: false, others: 0 } as const;
const asking = (): NoteStatus => ({ ...NOT_LIVE, phase: "local", choosing: true, why: "behind" });

const RETRY_AFTER_MS = 60_000;
const SERVER_BASELINE_WAIT_MS = 10_000;
const LATE_DRAFT_MS: readonly number[] = [0, 2_000, 5_000];
const LAST_SAVE_WAIT_MS = 1_000;
const LEAVE_LOOKS_MS: readonly number[] = [15_000, 30_000, 45_000];
const LEAVE_LIMIT_MS = 60_000;
const BLOB_AGAIN_MS = 60_000;
const ENDS_TO_LET_GO = 3;
const SOCKET_NOTICES_MS = 10_000;
const SOCKET_SWAP_MS = 300;
const ROOM_AGAIN_LIMIT_MS = 5 * 60_000;
const ROOM_AGAIN_SPREAD = 0.25;
const STEADY_MS = 60_000;
const MOVE_SEEN_MS = 120_000;

export const keptAs = (place: string, doc: DocumentRef): string => `${place}\0${docKey(doc)}`;

const gapAfter = (first: number, times: number): number => Math.round(Math.min(first * 2 ** (times - 1), ROOM_AGAIN_LIMIT_MS) * (1 - (times === 1 ? 0 : ROOM_AGAIN_SPREAD * Math.random())));

export class LiveFile {
  private room: ManagerRoom | null = null;
  private binding: BaseBinding | null = null;
  private stopRoom: (() => void) | null = null;
  private live = false;
  private choosing = false;
  private following = false;
  private unreadable = false;
  private isNowhere = false;
  private agreedSha: string | null = null;
  private wasOnline = false;
  private replaced = false;
  private over = false;
  private bringing = false;
  private again = false;
  private moved = false;
  private carried = false;
  private agreed: string | null = null;
  private shared: string | null = null;
  private leftSteps: RoomSteps | null = null;
  private lastVersion: string | null = null;
  private renames = 0;
  private mainUnderDraft: string | null = null;
  private closedHere = false;
  private prNumber: number | null = null;
  private leaving: { saved: boolean; timers: number[] } | null = null;
  private patience: number | null = null;
  private offline: number | null = null;
  private swapUntil = 0;
  private lineBackAt = Number.NEGATIVE_INFINITY;
  private follow: number | null = null;
  private steady: number | null = null;
  private asking = new AbortController();
  private readonly unread = new Map<string, number>();
  private readonly question: Question;

  constructor(
    public path: string,
    private handle: TFile,
    private doc: DocumentRef,
    private readonly ports: LivePorts,
    private readonly kept: BaseStore,
    private readonly endings: Map<string, number>,
    private readonly lefts: Map<string, Left>,
    private readonly ended: (waiting: Waiting | null) => void,
    private readonly recheck: () => void,
    private readonly failures: Map<string, number>,
    private readonly told: Told,
    private decided: Decided | null,
  ) {
    this.question = new Question(ports);
  }

  get key(): string {
    return docKey(this.doc);
  }

  isRenaming(path: string): boolean {
    return this.handle.path !== this.path && (path === this.path || path === this.handle.path);
  }

  start(handed: Handed | null): void {
    this.ports.gate.bind(this.path);
    if (handed !== null) Object.assign(this, handed);
    if (this.room === null) return this.open();
    this.ports.model.offerChoice(this.path, null);
    this.startOver();
  }

  modified(): void {
    if (this.over) return;
    void this.binding?.sync("disk");
    this.lastSave();
  }

  seen(): void {
    if (this.over) return;
    if (this.ports.model.accessLost()) return this.end("blocked");
    this.landed();
    const version = this.version();
    this.noteClosed();
    if (this.binding !== null && version?.main === false) this.ports.gate.roomEnded.delete(this.path);
    if (this.binding !== null && version !== null && version.sha !== this.lastVersion) {
      this.lastVersion = version.sha;
      if (!this.holds(version.sha)) void this.bring();
    }
    void this.tell();
    void this.checkLeft();
  }

  leave(): void {
    if (this.over || this.leaving !== null) return;
    const timers = [
      window.setTimeout(() => this.lastSave(), LAST_SAVE_WAIT_MS),
      ...LEAVE_LOOKS_MS.map((wait) => window.setTimeout(() => void this.ports.model.refresh({ fresh: true }), wait)),
      window.setTimeout(() => this.end("left"), LEAVE_LIMIT_MS),
    ];
    this.leaving = { saved: false, timers };
  }

  stay(): void {
    this.leaving?.timers.forEach((timer) => window.clearTimeout(timer));
    this.leaving = null;
  }

  async renamed(from: string, file: TFile, doc: DocumentRef | null): Promise<void> {
    const turn = ++this.renames;
    if (this.choosing) this.ports.model.offerChoice(from, null);
    this.handle = file;
    this.path = file.path;
    this.moved = this.agreed !== null;
    this.closeRoom();
    if (doc !== null) this.carry(doc);
    if (doc !== null) this.doc = doc;
    this.following = true;
    await Promise.resolve();
    this.ports.status.set(from, null);
    if (doc === null || this.over) return this.end("dropped");
    this.report();
    await this.ports.renameOutcome(from)?.catch(() => false);
    if (!this.over && this.room === null && this.renames === turn) this.open();
  }

  private carry(to: DocumentRef): void {
    const { connections } = this.ports;
    const chosen = connections.hasExplicitConnect(this.doc);
    connections.move(this.doc, to, { preserveLive: true });
    this.carried ||= !chosen;
  }

  private landed(): void {
    if (!this.carried || this.binding === null || this.version() === null) return;
    this.carried = false;
    this.ports.connections.clearChosenOn(this.doc);
  }

  end(reason: EndReason, { pair = null, wait = null }: { pair?: Contradiction | null; wait?: number | null } = {}): void {
    if (this.over) return;
    this.over = true;
    if (reason === "offline" && this.room?.unsent) this.leaveUnsent(this.room);
    const rest = this.rest(reason, pair, wait);
    if (this.carried) this.ports.connections.clearChosenOn(this.doc);
    const watch = reason === "failed" || reason === "conflict" || reason === "offline" || reason === "blocked" || reason === "deleted" || reason === "ending";
    const room = reason === "deleted" || reason === "ending" ? null : this.room;
    const waiting = watch ? this.waiting(reason, room, pair, wait) : null;
    if (watch && reason !== "blocked" && reason !== "deleted") this.ports.gate.waiting.set(this.path, (prNumber) => this.backToMain(prNumber));
    this.closeRoom(watch && room !== null);
    this.stay();
    this.ended(waiting);
    this.ports.gate.end(this.path);
    this.ports.status.set(this.path, rest);
    if (pair !== null) this.raise(pair);
  }

  private failed(again: boolean): void {
    if (!again || device.away) return this.end("failed");
    const times = (this.failures.get(this.key) ?? 0) + 1;
    this.failures.set(this.key, times);
    this.end("failed", { wait: gapAfter(RETRY_AFTER_MS, times) });
  }

  private notRead(kind: "absent" | "unreadable"): void {
    this.isNowhere = kind === "absent";
    this.failed(kind === "unreadable");
  }

  private rest(reason: EndReason, pair: Contradiction | null, wait: number | null): NoteStatus | null {
    const room = this.room;
    const next = wait === null ? { idle: true as const } : { retryAt: Date.now() + wait };
    if (pair !== null) return pair.askedOn === null ? { ...NOT_LIVE, ...next, phase: "offline", why: "behind" } : asking();
    if (reason === "offline" || (reason === "failed" && device.away)) return { ...NOT_LIVE, phase: "local", away: true, readOnly: room?.readOnly ?? false };
    if (reason !== "failed" && reason !== "blocked" && reason !== "ending") return null;
    const problem = room?.problem ?? null;
    if (problem?.message && reason !== "ending" && problem.reason !== "signed_out" && problem.reason !== "plugin_outdated") this.told.refused(this.path, forBase(joinFailedWords(problem.message)));
    if (reason === "blocked") return { ...NOT_LIVE, phase: "blocked", online: true };
    const slow = reason === "failed" && wait !== null && problem === null && room?.stopped === null && this.ports.status.stayOn();
    const isNowhere = problem?.reason === "no_copy" || this.isNowhere || (this.ports.model.vault() !== null && this.version() === null);
    const why = isNowhere ? "not-on-github" : room?.readOnly ? "read-only" : problem?.reason === "github_reconnect_needed" ? "github-reconnect" : slow ? "timeout" : "unreachable";
    return { ...NOT_LIVE, ...next, phase: "offline", why };
  }

  private recheckIn(ms: number): () => void {
    const timer = window.setTimeout(() => this.recheck(), ms);
    return () => window.clearTimeout(timer);
  }

  private showQuestion(): void {
    if (this.ports.status.get(this.path)?.choosing !== true) this.ports.status.set(this.path, asking());
  }

  private raise(pair: Contradiction): void {
    if (pair.askedOn === null) return this.told.answered(this.path);
    this.offer(() => this.choose(pair));
    if (!this.ports.status.stayOn()) this.told.question(this.path);
  }

  private offer(ask: () => Promise<void>): void {
    const run = async (): Promise<void> => {
      this.question.askAnyway();
      await ask();
    };
    this.ports.model.offerChoice(this.path, { words: forBase(CHOICE_WORDS.main), label: DRAFT_SAID.chooseButton, run, live: true });
  }

  private async choose(pair: Contradiction): Promise<void> {
    const { file, gate, model } = this.ports;
    const seen = (): Version | null => this.versionAsked(pair);
    if (seen() === null) await model.refresh({ fresh: true });
    const mine = await file.read(this.path);
    if (mine === null) return;
    const { text: chosen } = await this.question.open(() => this.path, clashOnly(pair.baseline, mine, pair.text), "github", this.asking.signal);
    const version = seen();
    if (chosen === null) return;
    const written = version?.sha === pair.github && (await gate.write([this.path], () => file.process(this.path, (now) => (now === mine ? withBomAndEol(toLf(chosen), mine) : null))));
    if (version === null || written !== "written") return this.ports.notify(this.path, DRAFT_SAID.notApplied(noteName(this.path)));
    pair.askedOn = mine;
    this.agreed = pair.text;
    this.learn(version);
    this.told.answered(this.path);
    model.offerChoice(this.path, null);
  }

  private dropBinding(): void {
    const oldCopies = this.binding?.oldCopies() ?? [];
    this.binding?.destroy();
    this.binding = null;
    if (oldCopies.length === 0) return;
    const left = this.lefts.get(this.path);
    if (left) left.agreed = movedAll(left.agreed, oldCopies);
    if (this.shared !== null) this.shared = movedAll(this.shared, oldCopies);
    if (this.agreed !== null) this.keep((this.agreed = movedAll(this.agreed, oldCopies)));
  }

  private askAgain(): void {
    this.dropBinding();
    this.ports.model.offerChoice(this.path, null);
    if (this.room !== null) void this.meet(this.room, this.marks());
  }

  quit(): void {
    this.over = true;
    this.stay();
    this.closeRoom();
  }

  private newRoom(isAfterCut = false): ManagerRoom {
    return new ManagerRoom(this.doc, this.ports.open, this.ports.identity(), async (doc) => {
      const read = (): Promise<MainFile> => this.ports.readGitHub(doc);
      const file = await withItsDraft(this.ports.model, this.path, await read(), read, [0]);
      if (file.kind === "unreadable" || file.kind === "late") throw new Error("unreadable");
      return file.kind === "file" ? file.text : null;
    }, isAfterCut);
  }

  private open(): void {
    const room = this.newRoom();
    this.room = room;
    this.wasOnline = false;
    this.following = false;
    this.lastVersion = this.version()?.sha ?? null;
    this.patience = window.setTimeout(() => this.failed(true), JOIN_PATIENCE_MS);
    this.stopRoom = room.subscribe(() => this.roomChanged());
    this.report();
  }

  private closeRoom(keep = false): void {
    for (const timer of [this.patience, this.offline, this.follow, this.steady]) if (timer !== null) window.clearTimeout(timer);
    this.patience = this.offline = this.follow = this.steady = null;
    this.asking.abort();
    this.asking = new AbortController();
    this.shared = this.binding?.shared ?? this.shared;
    this.dropBinding();
    if (this.choosing) this.ports.model.offerChoice(this.path, null);
    this.choosing = false;
    this.unreadable = false;
    this.stopRoom?.();
    this.stopRoom = null;
    if (this.room !== null && !keep) {
      this.room.destroy();
      this.ports.leave(this.doc);
    }
    this.room = null;
  }

  private roomChanged(): void {
    const room = this.room;
    if (this.over || room === null) return;
    if (room.stopped !== null) return this.end(room.stopped === "deleted" ? "deleted" : "failed");
    if (room.accessRefused || room.problem?.reason === "plugin_outdated") return this.end("blocked");
    if (room.startOver) return this.startOver();
    if (room.leftUnsent) return this.replaceRoom(room);
    if (room.state === "failed" && (this.binding === null || !room.retrying)) return this.failed(room.retrying);
    if (room.state !== "ready" && this.binding !== null) this.waitForLine(false);
    if (room.state === "ready") {
      const first = !this.wasOnline && this.patience !== null;
      if (this.patience !== null) window.clearTimeout(this.patience);
      this.patience = null;
      const isConnected = room.online && !device.away;
      const back = isConnected && !this.wasOnline;
      this.waitForLine(isConnected);
      this.wasOnline = isConnected;
      if (this.replaced && isConnected) this.meetsReplaced(room);
      if (first || back) void this.bring();
      if (!room.online && Date.now() - this.lineBackAt < SOCKET_NOTICES_MS) {
        this.lineBackAt = Number.NEGATIVE_INFINITY;
        this.swapUntil = Date.now() + SOCKET_SWAP_MS;
        window.setTimeout(() => this.report(), SOCKET_SWAP_MS);
      }
    }
    this.report();
  }

  private waitForLine(isConnected: boolean): void {
    if (!isConnected && !device.away) this.offline ??= window.setTimeout(() => this.end("offline"), OFFLINE_GRACE_MS);
    else if (this.offline !== null) {
      window.clearTimeout(this.offline);
      this.offline = null;
    }
  }

  lineChanged(): void {
    if (!device.away) {
      this.lineBackAt = Date.now();
      this.room?.retry();
    }
    if (this.room !== null) this.roomChanged();
    else this.report();
  }

  private startOver(): void {
    const room = this.room!;
    const { following } = room;
    if (!following) this.leftRoom(room);
    this.moved = this.agreed !== null;
    if (!following) this.ports.gate.roomEnded.add(this.path);
    this.leftSteps = room.steps;
    this.live = this.closedHere = false;
    const ends = (this.endings.get(this.key) ?? 0) + 1;
    this.endings.set(this.key, ends);
    const wait = gapAfter(FOLLOW_WAIT_MS, ends);
    if (ends >= ENDS_TO_LET_GO) return this.end("ending", { wait });
    this.closeRoom();
    this.following = following;
    this.report();
    this.follow = window.setTimeout(() => {
      this.follow = null;
      this.open();
    }, wait);
  }

  private leftRoom(room: ManagerRoom): void {
    const [agreed, saved] = [this.binding?.shared ?? this.shared ?? this.agreed, room.baseline()];
    if (agreed === null || saved === null || this.lefts.has(this.path)) return;
    const left = { agreed, saved, room: room.whole() };
    this.keep(agreedWithoutUnsaved(left));
    this.lefts.set(this.path, { ...left, prNumber: this.prNumber, marks: this.marks() });
  }

  private recordUnsent(room: ManagerRoom): void {
    this.leftRoom(room);
    const left = this.lefts.get(this.path);
    if (left) Object.assign(left, { typedBefore: room.typedBefore(), unconfirmed: room.unconfirmed() });
    this.agreed = this.binding?.withoutUnsent(room.confirmedSource()) ?? this.agreed;
    this.keep();
  }

  private leaveUnsent(room: ManagerRoom): void {
    this.recordUnsent(room);
    this.closeRoom();
    this.room = this.newRoom(true);
  }

  private replaceRoom(room: ManagerRoom): void {
    if (this.binding === null) return this.end("offline");
    this.recordUnsent(room);
    this.binding.leaveRoom(room.confirmedSource(), room.unconfirmed());
    this.stopRoom?.();
    room.destroy();
    this.ports.leave(this.doc);
    const next = (this.room = this.newRoom(true));
    this.wasOnline = false;
    this.replaced = true;
    this.binding.enterRoom(next);
    this.stopRoom = next.subscribe(() => this.roomChanged());
    this.roomChanged();
  }

  private meetsReplaced(room: ManagerRoom): void {
    this.replaced = false;
    if (room.knows(this.lefts.get(this.path)?.typedBefore ?? [])) return void this.lefts.delete(this.path);
    this.dropBinding();
  }

  private async fromLeftRoom(room: ManagerRoom): Promise<string | null> {
    const left = this.lefts.get(this.path);
    if (!left) return null;
    const isStale = !this.moved && left.marks !== this.marks();
    if (isStale || room.knows(left.typedBefore ?? [])) {
      this.lefts.delete(this.path);
      const arrived = isStale || !left.unconfirmed ? null : room.arrivedOf(left.unconfirmed);
      const agreed = arrived === null ? null : await this.lastAgreed();
      return arrived === null || typeof agreed !== "string" ? null : (this.agreed = moved(agreed, arrived.before, arrived.now));
    }
    const draft = hasUnsaved(left) || room.carried() !== null ? await this.discardedDraft(left.prNumber) : null;
    if (this.over || this.room !== room) return null;
    this.lefts.delete(this.path);
    this.moved = false;
    if (room.readOnly) return (this.agreed = left.agreed);
    const over = carryOver(left, room.source(), room.carried(), draft);
    room.carry(over.room, over.note);
    return (this.agreed = over.agreed);
  }

  private async discardedDraft(prNumber: number | null): Promise<string | null> {
    return prNumber === null ? null : ((await this.within(this.ports.discardedDraft(this.doc, prNumber))) ?? null);
  }

  private stillAgreed(): string | null {
    const kept = this.kept.read(this.path);
    return kept.status === "found" && kept.base.doc === keptAs(this.ports.place(), this.doc) && kept.base.marks === this.marks() ? kept.base.text : null;
  }

  private async backToMain(prNumber: number | null): Promise<void> {
    const marks = this.marks();
    const draft = await this.discardedDraft(prNumber ?? this.prNumber);
    const main = await this.read();
    const disk = await this.ports.file.read(this.path);
    const over = (): boolean => !this.ports.gate.waiting.has(this.path) || this.version()?.main !== true || this.marks() !== marks;
    if (draft === null || disk === null || main.kind !== "file" || main.sha !== this.mainSha() || !sameBaseText(disk, draft)) return;
    const next = withBomAndEol(toLf(main.text), disk);
    const wrote = await this.ports.gate.write([this.path], () => this.ports.file.process(this.path, (now) => (now !== disk || over() ? null : next)));
    if (wrote !== "written") return;
    this.agreed = main.text;
    this.learn({ sha: main.sha, main: true, to: null });
  }

  private holds(sha: string): boolean {
    return isVersion(this.room?.baseline() ?? null, sha);
  }

  private async bring(): Promise<void> {
    if (this.bringing) {
      this.again = true;
      return;
    }
    this.bringing = true;
    try {
      do {
        this.again = false;
        await this.bringOnce();
      } while (this.again && !this.over);
    } finally {
      this.bringing = false;
    }
  }

  private async bringOnce(): Promise<void> {
    const room = this.room;
    if (room === null || room.state !== "ready") return;
    const gone = (): boolean => this.over || this.room !== room;
    const marks = this.marks();
    let file = await this.read();
    if (gone()) return;
    const isOther = (one: MainFile): boolean => isOtherDraft(one, this.version());
    if (isOther(file) && this.holds(this.version()!.sha)) return this.meet(room, marks);
    if (isOther(file)) {
      const named = await withItsDraft(this.ports.model, this.path, file, () => this.read(), LATE_DRAFT_MS, this.binding === null ? undefined : isOther);
      if (gone()) return;
      if (named.kind === "late") {
        if (this.binding === null && (named.newest === null || !this.holds(named.newest))) return this.notRead("unreadable");
        this.lastVersion = null;
        return this.meet(room, marks);
      }
      file = named;
    }
    if (file.kind !== "file") return this.notRead(file.kind);
    if (isMainBeforeDraft(this.ports.model, this.path, file.sha)) return this.meet(room, marks);
    const decidedOn = this.decided?.sha === file.sha ? this.decided.text : null;
    this.decided = null;
    if (decidedOn === null && !this.holds(file.sha)) {
      await this.baselineMoves(room, file.sha);
      if (gone()) return;
    }
    if (decidedOn === null && !this.holds(file.sha)) {
      file = await this.read();
      if (gone()) return;
      if (file.kind !== "file") return this.notRead(file.kind);
    }
    if (!this.holds(file.sha) && !this.closedOnGitHub()) {
      if (room.readOnly) return this.end("failed");
      const result = room.reconcile(file.text, decidedOn);
      if (result.kind === "conflicts") return this.conflicted({ path: this.path, github: file.sha, text: file.text, baseline: room.baseline()! }, decidedOn !== null);
      if (result.kind === "unseedable") return this.end("failed");
    }
    await this.meet(room, marks);
  }

  private noteClosed(): void {
    this.prNumber = this.ports.model.draftFor(this.path)?.prNumber ?? this.prNumber;
    const version = this.version();
    if (version === null) return;
    const { main, sha } = version;
    if (!main) this.closedHere = false;
    else if (this.mainUnderDraft !== null) this.closedHere = this.mainUnderDraft === sha;
    this.mainUnderDraft = main ? null : this.mainSha();
  }

  private closedOnGitHub(): boolean {
    return this.version()?.main === true && (this.closedHere || this.ports.heldWhy(this.path) === STAY_HELD.closedElsewhere);
  }

  private mainSha(path = this.path): string | null {
    return mainShaOf(this.ports.model, path);
  }

  private async meet(room: ManagerRoom, marks: string): Promise<void> {
    if (this.binding !== null) return void this.binding.sync("room");
    if (this.marks() !== marks) {
      this.again = true;
      return;
    }
    const left = await this.fromLeftRoom(room);
    if (this.over || this.room !== room) return;
    const agreed = this.beforeOwnStep(room) ?? left ?? (await this.lastAgreed());
    if (this.over || this.room !== room) return;
    if (agreed === undefined) return this.failed(true);
    this.shared = null;
    this.binding = new BaseBinding(this.path, agreed, this.bindingPorts(room));
    this.ports.joined(this.path, this.doc);
    this.ports.ownRestarts.settle(this.key, room.steps, true);
    await this.binding.sync("joined");
  }

  private beforeOwnStep(room: ManagerRoom): string | null {
    const { ownRestarts } = this.ports;
    return ownRestarts.pending(this.key) ? ownRestarts.own(this.key, this.leftSteps, room.steps) : null;
  }

  private within<T>(wait: Promise<T>): Promise<T | undefined> {
    return new Promise((resolve) => {
      const done = (value: T | undefined): void => {
        window.clearTimeout(limit);
        resolve(value);
      };
      const limit = window.setTimeout(() => done(undefined), JOIN_PATIENCE_MS);
      wait.then(done, () => done(undefined));
    });
  }

  private async read(): Promise<MainFile> {
    return (await this.within(this.ports.readGitHub(this.doc))) ?? { kind: "unreadable" };
  }

  private async blob(sha: string, again = false): Promise<string | null | undefined> {
    if (!again && Date.now() < (this.unread.get(sha) ?? 0)) return null;
    const text = await this.within(this.ports.gitBlob(this.doc, sha));
    if (typeof text !== "string") this.unread.set(sha, Date.now() + BLOB_AGAIN_MS);
    return text;
  }

  private async conflicted(pair: Omit<Contradiction, "askedOn" | "main">, decided: boolean): Promise<void> {
    const { file, model } = this.ports;
    if (this.version()?.sha !== pair.github) await model.refresh({ fresh: true });
    const mine = decided ? null : await file.read(this.path);
    if (this.over) return;
    if (!decided) {
      const baseline = gitBlobShaOfText(pair.baseline, model.hashAlgorithm());
      this.kept.forget(this.path);
      if (model.sentSha(this.path) !== baseline) {
        model.learnSent(this.path, null);
        model.rebased(this.path, baseline);
      }
    }
    const asks = mine !== null && mergeFile(this.path, pair.baseline, mine, pair.text, new Budget(MERGE_MS)).kind === "conflict";
    this.end("conflict", { pair: { ...pair, main: this.version()?.main === true, askedOn: asks ? mine : null } });
  }

  private baselineMoves(room: ManagerRoom, sha: string): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        window.clearTimeout(limit);
        room.doc.off("update", look);
        resolve();
      };
      const look = (): void => {
        if (this.holds(sha) || this.room !== room) done();
      };
      const limit = window.setTimeout(done, SERVER_BASELINE_WAIT_MS);
      room.doc.on("update", look);
    });
  }

  private bindingPorts(room: ManagerRoom): BindingPorts {
    const { file, gate, panes } = this.ports;
    const path = this.path;
    return {
      file: {
        read: (one) => file.read(one),
        hasUnsavedText: (one) => file.hasUnsavedText(one),
        process: (one, edit) => gate.write([one], () => file.process(one, edit)),
      },
      room,
      writers: panes,
      showView: (from, to) => panes.showView(path, from, to),
      ask: (versions) => this.ask(versions.agreed, versions.mine, versions.theirs),
      now: () => Date.now(),
      setTimeout: (run, ms) => window.setTimeout(run, ms),
      clearTimeout: (id) => window.clearTimeout(id),
      onAgreed: (text) => {
        this.agreed = text;
        this.keep();
        void this.tell();
        void this.checkLeft();
      },
      onState: (state) => {
        if (this.over || state === "gone") return;
        this.choosing = state === "declined";
        this.live = state !== "declined";
        this.unreadable = state === "broken";
        if (this.choosing) this.offer(async () => this.askAgain());
        else this.told.connected(this.path);
        if (!this.choosing) this.failures.delete(this.key);
        this.landed();
        if (this.live) this.steady ??= window.setTimeout(() => this.endings.delete(this.key), STEADY_MS);
        this.report();
      },
    };
  }

  private async ask(agreed: string | null, mine: string, theirs: string): Promise<string | null> {
    const signal = this.asking.signal;
    this.keep((this.agreed = this.binding?.startedFrom ?? this.agreed));
    this.choosing = true;
    this.live = false;
    this.report();
    const { text: chosen, wasPutOff } = await this.question.open(() => this.path, clashOnly(agreed, mine, theirs, this.room?.renamedViews()), "live", signal);
    if (signal.aborted) return null;
    if (chosen === null && !wasPutOff) this.ports.notify(this.path, SAID.declined());
    this.choosing = chosen === null;
    this.report();
    return chosen;
  }

  private report(): void {
    const room = this.room;
    if (this.over) return;
    const following = this.following || room?.following === true;
    const live = this.live && !this.choosing;
    const online = room?.online === true || (room !== null && Date.now() < this.swapUntil);
    const away = !this.choosing && (device.away || (live && !following && !online));
    this.ports.status.set(this.path, {
      phase: live ? "live" : "joining",
      online: !away && online,
      readOnly: room?.readOnly ?? false,
      others: room?.others ?? 0,
      ...(room && room.others > 0 ? { here: room.otherPeople } : {}),
      ...(this.choosing ? { choosing: true } : {}),
      ...(away ? { away: true as const } : following ? { following: true as const } : {}),
      ...(this.unreadable ? { unreadable: true as const } : {}),
    });
  }

  private version(path = this.path): Version | null {
    const draft = this.ports.model.draftFor(path);
    if (draft !== undefined) {
      if (draft.blob === null) return null;
      return { sha: draft.blob, main: false, to: sameLogin(draftWriter(draft), this.ports.login()) ? (draftKey(draft) as ReviewKey | null) : null };
    }
    const sha = this.mainSha(path);
    return sha ? { sha, main: true, to: null } : null;
  }

  private versionAsked(pair: Contradiction): Version | null {
    const here = this.version() ?? this.version(pair.path);
    return here?.main === pair.main ? here : null;
  }

  private lastKnown(): string | null {
    return this.ports.model.sentSha(this.path) ?? this.ports.model.cacheEntry(this.path)?.base ?? null;
  }

  private marks(): string {
    const entry = this.ports.model.cacheEntry(this.path);
    return JSON.stringify([this.ports.model.sentSha(this.path), entry?.sentAt ?? null, entry?.base ?? null]);
  }

  private keep(text: string | null = this.agreed): void {
    if (text !== null) this.kept.write(this.path, { room: null, doc: keptAs(this.ports.place(), this.doc), text, eol: "lf", lineage: [], marks: this.marks() });
  }

  private async lastAgreed(): Promise<string | null | undefined> {
    if (this.moved) {
      this.moved = false;
      this.keep();
      return this.agreed;
    }
    const kept = this.stillAgreed();
    if (kept !== null) return (this.agreed = kept);
    if (this.kept.read(this.path).status === "found") this.kept.forget(this.path);
    const sha = this.agreedSha ?? this.lastKnown();
    this.agreedSha = null;
    const text = sha === null ? null : await this.blob(sha, true);
    this.agreed = text ?? null;
    return text;
  }

  private async tell(): Promise<void> {
    const [version, agreed] = [this.version(), this.agreed];
    if (version === null || agreed === null) return;
    this.basedOnMain(version, agreed);
    const text = await this.blob(version.sha);
    if (this.over || typeof text !== "string" || !sameBaseText(text, agreed) || this.version()?.sha !== version.sha) return;
    this.learn(version);
  }

  private basedOnMain({ sha, main }: Version, agreed: string): void {
    const { model } = this.ports;
    if (!main || model.sentSha(this.path) !== null || model.cacheEntry(this.path)?.base === sha) return;
    if (!this.holds(sha) || !sameBaseText(this.room?.source() ?? "", agreed)) return;
    model.rebased(this.path, sha);
    this.keep();
  }

  private learn({ sha, main, to }: Version): void {
    const { model } = this.ports;
    if (main) {
      this.closedHere = false;
      if (model.sentSha(this.path) !== null) model.learnSent(this.path, null);
      model.rebased(this.path, sha);
    } else if (model.sentSha(this.path) !== sha || model.sentTo(this.path) !== to) {
      model.learnSent(this.path, sha, to, { agreed: sha });
    }
    this.keep();
  }

  private lastSave(): void {
    if (this.leaving === null) return;
    this.leaving.saved = true;
    void this.checkLeft();
  }

  private async checkLeft(): Promise<void> {
    const version = this.version();
    if (this.over || this.leaving?.saved !== true || version === null) return;
    const text = await this.blob(version.sha);
    const disk = await this.ports.file.read(this.path);
    if (this.over || this.leaving === null || typeof text !== "string" || disk === null || this.version()?.sha !== version.sha) return;
    if (!sameBaseText(text, disk) || (this.room?.state === "ready" && !sameBaseText(text, this.room.source()))) return;
    this.agreed = text;
    this.learn(version);
    await this.ports.model.refresh();
    if (this.over || this.leaving === null) return;
    this.end("left");
  }

  private waiting(reason: EndReason, room: ManagerRoom | null, pair: Contradiction | null, wait: number | null): Waiting {
    const { model } = this.ports;
    const doc = this.doc;
    const recheck = (): void => this.recheck();
    const lineChanged = (): void => {
      if (!device.away) room?.retry();
      recheck();
    };
    const stops = [room?.subscribe(recheck), room?.onSource(recheck), device.subscribe(lineChanged), this.recheckIn(wait ?? RETRY_AFTER_MS)];
    let movingUntil = 0;
    const version = (): string | null => {
      if (this.version()?.main === pair?.main) movingUntil = 0;
      return (pair !== null && Date.now() < movingUntil ? this.versionAsked(pair) : this.version())?.sha ?? null;
    };
    const source = (): string => room?.source() ?? "";
    const was = { version: version(), source: source(), away: device.away };
    const at = Date.now() + (wait ?? RETRY_AFTER_MS);
    let asked = false;
    let decided: Decided | null = null;
    let isMoot = false;
    room?.awareness.setLocalState(null);
    const marks = this.marks();
    const roomEnded = (): boolean => reason !== "offline" && room?.startOver === true && !room.following;
    let handed = false;
    const own = (): boolean => model.state().choices.get(this.path)?.live === true;
    return {
      ready: () => {
        this.noteClosed();
        if (reason === "ending") return Date.now() >= at;
        const isAsked = pair === null && model.state().choices.has(this.path);
        if (reason === "offline" && !isAsked && !asked) return room !== null && (room.online || room.startOver || room.stopped !== null || (room.state === "failed" && !room.retrying));
        if (roomEnded()) return true;
        if (isAsked) {
          asked = true;
          this.showQuestion();
          return false;
        }
        if (asked && pair === null) return true;
        const now = version();
        if (pair === null && now === null) was.version = null;
        const hasMoved = pair !== null && ((now !== null && now !== was.version) || room?.baseline() !== pair.baseline);
        if (own() && hasMoved) return true;
        if (isMoot && !hasMoved && pair?.askedOn != null) {
          decided = { text: pair.askedOn, sha: pair.github };
          return true;
        }
        if (model.state().choices.has(this.path)) {
          asked = true;
          this.showQuestion();
          return false;
        }
        if (asked && pair !== null && now !== null && this.lastKnown() === now) {
          decided = pair.askedOn === null ? null : { text: pair.askedOn, sha: now };
          return true;
        }
        if (hasMoved) return true;
        if (was.away) return !device.away;
        if (was.version === null && now !== null) return true;
        if (Date.now() < at) return false;
        if (room?.startOver) return true;
        if (reason === "failed" && this.version()?.main === true && model.sentSha(this.path) !== null) return true;
        if (pair !== null && now === pair.github && room?.baseline() === pair.baseline) return false;
        return wait !== null || now !== was.version || source() !== was.source;
      },
      modified: () => {
        if (pair === null || pair.askedOn === null) return;
        void this.ports.file.read(this.path).then((disk) => {
          isMoot = disk !== null && mergeFile(this.path, pair.baseline, disk, pair.text, new Budget(MERGE_MS)).kind !== "conflict";
          if (isMoot) this.recheck();
        });
      },
      decided: () => decided,
      renamed: (file, to) => {
        if (pair === null || pair.askedOn === null || !model.state().choices.has(this.path)) return false;
        const from = this.path;
        model.offerChoice(from, null);
        this.ports.status.set(from, null);
        Object.assign(this, { path: file.path, handle: file, doc: to });
        movingUntil = Date.now() + MOVE_SEEN_MS;
        stops.push(this.recheckIn(MOVE_SEEN_MS));
        this.told.renamed(from, this.path);
        this.ports.status.set(this.path, asking());
        this.offer(() => this.choose(pair));
        return true;
      },
      handOver: () => {
        this.noteClosed();
        const { mainUnderDraft, closedHere, prNumber } = this;
        const file = { mainUnderDraft, closedHere, prNumber };
        if (room === null || !roomEnded()) return { ...file, room: null, agreed: null, shared: null, agreedSha: null };
        handed = true;
        const same = this.marks() === marks;
        return { ...file, room, agreed: same ? this.agreed : null, shared: same ? this.shared : null, agreedSha: this.lastKnown() };
      },
      drop: () => {
        this.asking.abort();
        if (own()) model.offerChoice(this.path, null);
        stops.forEach((stop) => stop?.());
        if (room === null || handed) return;
        if (room.startOver && !room.following && this.stillAgreed() !== null) this.leftRoom(room);
        room.destroy();
        this.ports.leave(doc);
      },
    };
  }
}
