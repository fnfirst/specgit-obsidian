import type { DocumentRef } from "../mapping";
import { reviewIsOpen, type ReviewStatus, type StepResult } from "../review/review-api";
import type { PrInfo } from "../shared/review-flow";
import { renamedWithDraftWords, renamedWithPeopleWords } from "./words";

const RENAME_RETRY_WAITS_MS: readonly number[] = [5_000, 20_000, 60_000];
const NOTICE_EVERY_MS = 30_000;
const SAVE_WAIT_MS = 250;
const ASK_BOUND_MS = 10_000;
const AWAY_BOUND_MS = 180_000;

interface RenameMovePorts<T> {
  rename(from: DocumentRef, to: string): Promise<StepResult>;
  status(doc: DocumentRef): Promise<ReviewStatus | null>;
  documentFor(path: string): DocumentRef | null;
  fileAt(path: string): object | null;
  isSavingDraft(path: string): boolean;
  othersHere(path: string): number;
  toast(words: string): void;
  scheduleTimer(fn: () => void, ms: number): () => void;
  now(): number;
  learn(path: string, review: ReviewStatus): void;
  run(paths: readonly string[], work: () => Promise<void>): Promise<void>;
  hold(path: string): T;
  settled(from: string, to: string, held: T | null): void;
  fallBack(from: string, to: string): void;
}

interface Away {
  to: string;
  at: number;
}

type Mark = Map<string, number>;

interface Move<T> {
  file: object | null;
  from: string;
  to: string;
  people: number;
  live: boolean;
  held: T;
  done: Promise<boolean>;
}

const isTransient = (result: Extract<StepResult, { ok: false }>): boolean =>
  result.status === 0 || result.status === 429 || result.status >= 500 || (result.status === 409 && result.code === "room_unsaved");

export class RenameMover<T> {
  private readonly moving: Move<T>[] = [];
  private readonly away = new Map<string, Away>();
  private readonly landed = new Map<string, number>();
  private readonly marks = new WeakMap<object, Mark>();
  private tail: Promise<void> = Promise.resolve();
  private toldAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly ports: RenameMovePorts<T>) {}

  isMoving(path: string): boolean {
    return this.moving.some((move) => move.from === path || move.to === path);
  }

  isMovedAway(path: string): boolean {
    this.forgetOld();
    return this.away.has(path) || this.isMoving(path);
  }

  isMovedTo(path: string): boolean {
    this.forgetOld();
    const at = this.landed.get(path);
    if (at !== undefined && this.ports.now() - at >= AWAY_BOUND_MS) this.landed.delete(path);
    return this.moving.some((move) => move.to === path) || this.landed.has(path);
  }

  settled(path: string): Promise<void> | null {
    const pending = this.moving.filter((move) => move.from === path || move.to === path).map((move) => move.done);
    return pending.length === 0 ? null : Promise.all(pending).then(() => this.settled(path) ?? undefined);
  }

  private markOf(path: string): Mark | undefined {
    const file = this.ports.fileAt(path);
    return file ? this.marks.get(file) : undefined;
  }

  cameBack(path: string): boolean {
    const at = this.markOf(path)?.get(path);
    return at !== undefined && (this.isMoving(path) || this.ports.now() - at < AWAY_BOUND_MS);
  }

  joinedNote(path: string): void {
    if (!this.isMoving(path)) this.markOf(path)?.delete(path);
  }

  forgetPassed(listed: ReadonlyMap<string, unknown>): void {
    this.forgetOld();
    const passed = [...this.away.keys()].filter((from) => this.namesAfter(from).some((name) => listed.has(name)));
    for (const from of passed) this.away.delete(from);
  }

  private forgetOld(): void {
    const now = this.ports.now();
    for (const [from, one] of this.away) if (now - one.at >= AWAY_BOUND_MS) this.away.delete(from);
  }

  private namesAfter(from: string): string[] {
    const after: string[] = [];
    const next = (path: string): string | undefined => this.away.get(path)?.to ?? this.moving.find((move) => move.from === path)?.to;
    for (let at = next(from); at !== undefined && at !== from && !after.includes(at); at = next(at)) after.push(at);
    return after;
  }

  currentName(path: string): string {
    this.forgetOld();
    return this.namesAfter(path).at(-1) ?? path;
  }

  outcomeOf(path: string): Promise<boolean> | null {
    return this.moving.find((move) => move.from === path)?.done ?? null;
  }

  queue(from: string, to: string, live = true): void {
    this.away.delete(to);
    this.landed.delete(from);
    const file = this.ports.fileAt(to);
    if (file) this.marks.set(file, new Map(this.marks.get(file)).set(from, this.ports.now()));
    const earlier = this.moving.find((one) => one.to === from);
    const turn = this.tail.then(() => this.runOne(move)).catch(() => false);
    const move: Move<T> = { file, from, to, people: this.ports.othersHere(from), live, held: earlier ? earlier.held : this.ports.hold(from), done: turn };
    this.moving.push(move);
    this.tail = turn.then(() => undefined);
    void this.ports.run([from, to], async () => void (await turn));
  }

  private async runOne(move: Move<T>): Promise<boolean> {
    const moved = await this.attempt(move).catch(() => false);
    this.moving.splice(this.moving.indexOf(move), 1);
    const mark = move.file ? this.marks.get(move.file) : undefined;
    for (const name of [move.from, move.to]) if (mark?.has(name)) mark.set(name, this.ports.now());
    if (!moved) {
      this.ports.fallBack(move.from, move.to);
      return false;
    }
    this.landed.set(move.to, this.ports.now());
    if (!this.moving.some((one) => one.to === move.from)) this.away.set(move.from, { to: move.to, at: this.ports.now() });
    this.ports.settled(move.from, move.to, this.isMoving(move.to) ? null : move.held);
    this.tell(move);
    return true;
  }

  private async attempt(move: Move<T>): Promise<boolean> {
    const from = this.ports.documentFor(move.from);
    const to = this.ports.documentFor(move.to);
    if (!from || !to) return false;
    while (this.ports.isSavingDraft(move.from)) await this.wait(SAVE_WAIT_MS);
    if (!move.live && (await this.isOver(from))) return false;
    for (let tries = 0; ; tries++) {
      const answer = await this.ports.rename(from, to.path);
      if (answer.ok) {
        if (typeof answer.body.branch === "string") this.ports.learn(move.to, { reviewBranch: answer.body.branch, pr: (answer.body.pr as PrInfo | null | undefined) ?? null });
        return true;
      }
      if (!isTransient(answer)) return false;
      const last = tries >= RENAME_RETRY_WAITS_MS.length;
      if (!last) await this.wait(RENAME_RETRY_WAITS_MS[tries]!);
      const [before, after] = await Promise.all([this.ports.status(from), this.ports.status(to)]);
      if (before === null || after === null) return false;
      if (!reviewIsOpen(before) && reviewIsOpen(after)) {
        this.ports.learn(move.to, after);
        return true;
      }
      if (last || !reviewIsOpen(before) || reviewIsOpen(after)) return false;
    }
  }

  private async isOver(doc: DocumentRef): Promise<boolean> {
    const status = await Promise.race([this.ports.status(doc), this.wait(ASK_BOUND_MS).then(() => null)]);
    return status !== null && !reviewIsOpen(status) && (status.pending !== true || status.ended !== undefined);
  }

  private tell(move: Move<T>): void {
    const now = this.ports.now();
    if (now - this.toldAt < NOTICE_EVERY_MS) return;
    this.toldAt = now;
    this.ports.toast(move.people > 0 || this.ports.othersHere(move.to) > 0 ? renamedWithPeopleWords : renamedWithDraftWords);
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => void this.ports.scheduleTimer(resolve, ms));
  }
}
