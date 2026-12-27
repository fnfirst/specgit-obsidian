import { type DocumentRef, isBasePath, lookedRenamedNames } from "../mapping";
import { reviewIsOpen, type ReviewStatus, type StepResult } from "../review/review-api";
import { forBase, type PrInfo } from "../shared/review-flow";
import { answerBranchOf } from "./sent-memory";
import { renameCollisionWords, renamedWithDraftWords, renamedWithPeopleWords } from "./words";

const RENAME_RETRY_WAITS_MS: readonly number[] = [5_000, 20_000, 60_000];
const NOTICE_EVERY_MS = 30_000;
const SAVE_WAIT_MS = 250;
const ASK_BOUND_MS = 10_000;
const AWAY_BOUND_MS = 180_000;

interface RenameMoveLook {
  files: ReadonlyMap<string, { sha?: string }>;
  repo: ReadonlyMap<string, string>;
  drafts?: { byPath: ReadonlyMap<string, unknown> };
  scanGen?: number;
}

interface RenameMovePorts<T> {
  rename(from: DocumentRef, to: string): Promise<StepResult>;
  status(doc: DocumentRef): Promise<ReviewStatus | null>;
  documentFor(path: string): DocumentRef | null;
  fileAt(path: string): object | null;
  exists(path: string): boolean;
  scanGen?(): number;
  isSavingDraft(path: string): boolean;
  othersHere(path: string): number;
  toast(words: string): void;
  scheduleTimer(fn: () => void, ms: number): () => void;
  now(): number;
  learn(path: string, review: ReviewStatus): void;
  run(paths: readonly string[], work: () => Promise<void>): Promise<void>;
  hold(path: string): T;
  baseText?(from: string, held: T): Promise<string | null>;
  settled(from: string, to: string, held: T | null, review: ReviewStatus | null, baseText: string | null): void;
  collided(from: string, to: string): void;
  fallBack(from: string, to: string): void;
}

interface Away {
  to: string;
  at: number;
}

type Mark = Map<string, number>;

export type RenameMoveOutcome = "moved" | "gone" | "collision" | "retry";

interface Move<T> {
  file: object | null;
  from: string;
  to: string;
  people: number;
  live: boolean;
  held: T;
  after: Move<T> | null;
  review?: ReviewStatus;
  baseText?: string | null;
  result?: RenameMoveOutcome;
  outcome: Promise<RenameMoveOutcome>;
  done: Promise<boolean>;
}

const isTransient = (result: Extract<StepResult, { ok: false }>): boolean =>
  result.status === 0 || result.status === 429 || result.status >= 500 || (result.status === 409 && result.code === "room_unsaved");

const isCollision = (result: Extract<StepResult, { ok: false }>): boolean =>
  result.status === 409 && result.body?.reason === "target_exists";

export class RenameMover<T> {
  private readonly moving: Move<T>[] = [];
  private readonly away = new Map<string, Away>();
  private readonly landed = new Map<string, number>();
  private readonly collided = new Map<string, number>();
  private readonly marks = new WeakMap<object, Mark>();
  private lastLooked: RenameMoveLook | null = null;
  private tail: Promise<void> = Promise.resolve();
  private toldAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly ports: RenameMovePorts<T>) {}

  isMoving(path: string): boolean {
    return this.moving.some((move) => move.from === path || move.to === path);
  }

  isCollisionHeld(path: string): boolean {
    return this.collided.has(path);
  }

  clearCollision(path: string): boolean {
    return this.collided.delete(path);
  }

  noteMovedAway(from: string, to: string): void {
    if (from === to) return;
    const now = this.ports.now();
    this.away.delete(to);
    this.landed.set(to, now);
    if (!this.moving.some((one) => one.to === from)) this.away.set(from, { to, at: now });
  }

  isMovedAway(path: string): boolean {
    this.forgetOld();
    return this.away.has(path) || this.isMoving(path);
  }

  isMovedTo(path: string): boolean {
    this.forgetOld();
    const at = this.landed.get(path);
    if (at !== undefined && this.ports.now() - at >= AWAY_BOUND_MS) this.landed.delete(path);
    return this.landed.has(path);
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

  onLooked(looked: RenameMoveLook): void {
    this.lastLooked = looked;
    if (looked.drafts) {
      this.forgetPassed(looked.drafts.byPath);
      for (const path of [...this.landed.keys()]) {
        if (looked.repo.has(path) && !looked.drafts.byPath.has(path)) this.landed.delete(path);
      }
    }
    for (const [path, collidedGen] of this.collided) {
      if (!this.ports.exists(path)) {
        this.collided.delete(path);
        continue;
      }
      if (looked.scanGen === undefined || looked.scanGen <= collidedGen) continue;
      const entry = looked.files.get(path);
      const repoSha = looked.repo.get(path);
      if (entry !== undefined && repoSha !== undefined && entry.sha === repoSha) this.collided.delete(path);
    }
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
    return this.moving.filter((move) => move.from === path).at(-1)?.done ?? null;
  }

  resultOf(path: string): Promise<RenameMoveOutcome> | null {
    return this.moving.filter((move) => move.from === path).at(-1)?.outcome ?? null;
  }

  queue(from: string, to: string, live = true): void {
    this.away.delete(to);
    this.landed.delete(from);
    this.collided.delete(from);
    this.collided.delete(to);
    const file = this.ports.fileAt(to);
    if (file) this.marks.set(file, new Map(this.marks.get(file)).set(from, this.ports.now()));
    let earlier: Move<T> | null = null;
    for (let i = this.moving.length - 1; i >= 0; i--) {
      if (this.moving[i]!.to === from) {
        earlier = this.moving[i]!;
        break;
      }
    }
    const outcome = this.tail.then(() => this.runOne(move)).catch((): RenameMoveOutcome => "retry");
    const done = outcome.then((result) => result === "moved");
    const move: Move<T> = {
      file,
      from,
      to,
      people: this.ports.othersHere(from),
      live,
      held: earlier ? earlier.held : this.ports.hold(from),
      after: earlier,
      outcome,
      done,
    };
    this.moving.push(move);
    this.tail = done.then(() => undefined);
    void this.ports.run([from, to], async () => void (await done));
  }

  private async runOne(move: Move<T>): Promise<RenameMoveOutcome> {
    const result = await this.attempt(move).catch((): RenameMoveOutcome => "retry");
    move.result = result;
    this.moving.splice(this.moving.indexOf(move), 1);
    const mark = move.file ? this.marks.get(move.file) : undefined;
    for (const name of [move.from, move.to]) if (mark?.has(name)) mark.set(name, this.ports.now());
    if (result === "collision") {
      if (this.ports.exists(move.to) && !this.moving.some((one) => one.from === move.to)) this.collided.set(move.to, this.ports.scanGen?.() ?? 0);
      this.ports.collided(move.from, move.to);
      this.ports.toast(renameCollisionWords(...lookedRenamedNames(this.lastLooked, move.from, move.to)));
      return result;
    }
    if (result !== "moved") {
      if (result === "gone") this.ports.fallBack(move.from, move.to);
      return result;
    }
    this.landed.set(move.to, this.ports.now());
    if (!this.moving.some((one) => one.to === move.from)) this.away.set(move.from, { to: move.to, at: this.ports.now() });
    if (move.baseText !== undefined && move.baseText !== null) {
      for (const one of this.moving) if (one.after === move && one.baseText === undefined) one.baseText = move.baseText;
    }
    this.ports.settled(move.from, move.to, this.isMoving(move.to) ? null : move.held, move.review ?? null, move.baseText ?? null);
    this.tell(move);
    return "moved";
  }

  private async attempt(move: Move<T>): Promise<RenameMoveOutcome> {
    if (move.after !== null && move.after.result !== "moved") return move.after.result === "collision" ? "gone" : (move.after.result ?? "gone");
    const from = this.ports.documentFor(move.from);
    const to = this.ports.documentFor(move.to);
    if (!from || !to) return "gone";
    while (this.ports.isSavingDraft(move.from)) await this.wait(SAVE_WAIT_MS);
    if (!move.live && move.people === 0 && this.ports.othersHere(move.from) === 0 && move.after === null && (await this.isOver(from))) return "gone";
    for (let tries = 0; ; tries++) {
      const answer = await this.ports.rename(from, to.path);
      if (answer.ok) {
        const branch = answerBranchOf(answer.body);
        const pr = (answer.body.pr as PrInfo | null | undefined) ?? null;
        if (branch !== null || pr !== null) {
          move.review = { reviewBranch: branch, pr };
          this.ports.learn(move.to, move.review);
        }
        if (move.baseText === undefined && this.ports.baseText) move.baseText = await this.ports.baseText(move.from, move.held);
        return "moved";
      }
      if (isCollision(answer)) return "collision";
      if (!isTransient(answer)) return "gone";
      const last = tries >= RENAME_RETRY_WAITS_MS.length;
      if (!last) await this.wait(RENAME_RETRY_WAITS_MS[tries]!);
      const [before, after] = await Promise.all([this.ports.status(from), this.ports.status(to)]);
      if (before === null || after === null) return "retry";
      if (!reviewIsOpen(before) && reviewIsOpen(after)) {
        move.review = after;
        this.ports.learn(move.to, after);
        if (move.baseText === undefined && this.ports.baseText) move.baseText = await this.ports.baseText(move.from, move.held);
        return "moved";
      }
      if (!reviewIsOpen(before)) return before.pending === true && before.ended === undefined ? "retry" : "gone";
      if (reviewIsOpen(after)) return "gone";
      if (last) return "retry";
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
    this.ports.toast(forBase(move.people > 0 || this.ports.othersHere(move.to) > 0 ? renamedWithPeopleWords : renamedWithDraftWords, isBasePath(move.to)));
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => void this.ports.scheduleTimer(resolve, ms));
  }
}
