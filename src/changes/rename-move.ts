import type { DocumentRef } from "../mapping";
import { reviewIsOpen, type ReviewStatus, type StepResult } from "../review/review-api";
import type { PrInfo } from "../shared/review-flow";
import { renamedWithDraftWords, renamedWithPeopleWords } from "./words";

const RENAME_RETRY_WAITS_MS: readonly number[] = [5_000, 20_000, 60_000];
const NOTICE_EVERY_MS = 30_000;
const SAVE_WAIT_MS = 250;
const AWAY_BOUND_MS = 180_000;

interface RenameMovePorts<T> {
  rename(from: DocumentRef, to: string): Promise<StepResult>;
  status(doc: DocumentRef): Promise<ReviewStatus | null>;
  documentFor(path: string): DocumentRef | null;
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

interface Move<T> {
  from: string;
  to: string;
  people: number;
  held: T;
  done: Promise<boolean>;
}

const isTransient = (result: Extract<StepResult, { ok: false }>): boolean =>
  result.status === 0 || result.status === 429 || result.status >= 500 || (result.status === 409 && result.code === "room_unsaved");

export class RenameMover<T> {
  private readonly moving: Move<T>[] = [];
  private readonly away = new Map<string, Away>();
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

  outcomeOf(path: string): Promise<boolean> | null {
    return this.moving.find((move) => move.from === path)?.done ?? null;
  }

  queue(from: string, to: string): void {
    this.away.delete(to);
    const earlier = this.moving.find((one) => one.to === from);
    const turn = this.tail.then(() => this.runOne(move)).catch(() => false);
    const move: Move<T> = { from, to, people: this.ports.othersHere(from), held: earlier ? earlier.held : this.ports.hold(from), done: turn };
    this.moving.push(move);
    this.tail = turn.then(() => undefined);
    void this.ports.run([from, to], async () => void (await turn));
  }

  private async runOne(move: Move<T>): Promise<boolean> {
    const moved = await this.attempt(move).catch(() => false);
    this.moving.splice(this.moving.indexOf(move), 1);
    if (!moved) {
      this.ports.fallBack(move.from, move.to);
      return false;
    }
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
