import type { MainFile } from "../auth/git-copy";
import { type DocumentRef, noteName } from "../mapping";
import type { ReviewApi, ReviewStatus } from "../review/review-api";
import { PUBLISHED_HERE } from "../review/words";
import {
  ASK_REVIEW_FAILED,
  lostAnswerKeptWords,
  LOST_ANSWER_RETRY,
  LOST_ANSWER_TITLE,
  lostAnswerUnclearWords,
  LOST_ANSWER_WAITING_DESCRIPTION,
  outcomesDescription,
  PUBLISH_FAILED,
  SUBMIT_FAILED,
  SUBMIT_STEP,
  SUBMITTED_TITLE,
  submittedDescription,
} from "../shared/review-flow";
import type { Dialogs } from "./flow-deps";
import type { ChangeRow } from "./model";
import { alreadyPublishedWords } from "./flow-helpers";
import { askedAll } from "./read-back";

const LOST_NOT_DONE_AFTER_MS = 90_000;
const FIRST_WAITS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000];
const STEADY_WAIT_MS = 15_000;
const LATE_WAIT_MS = 30_000;
const SLOW_WAIT_MS = 5 * 60_000;
const QUICK_LATE_LOOKS = 40;

type LostAction = "submit" | "publish";

export interface Press {
  action: LostAction;
  at: number;
  paths: readonly string[];
  texts: Promise<ReadonlyMap<string, string | null>>;
  reviews: ReadonlyMap<string, number>;
}

interface Call {
  reviewers: readonly string[];
  mainBefore?: string | null;
}

interface Lost extends Call {
  path: string;
  doc: DocumentRef;
}

type Outcome = "done" | "already" | "not" | "unclear" | "waiting" | "stopped";

interface Found {
  one: Lost;
  outcome: Outcome;
}

interface LostPorts {
  review(): Pick<ReviewApi, "status">;
  documentFor(path: string): DocumentRef | null;
  currentName(path: string): string;
  readText(path: string): Promise<string | null>;
  gitFile(doc: DocumentRef): Promise<MainFile>;
  now(): number;
  pause(ms: number): Promise<void>;
  signedIn(): boolean;
  rows(path: string): ChangeRow[];
  dialogs: Dialogs;
  submit(rows: ChangeRow[], reviewers: readonly string[]): Promise<unknown>;
  publish(rows: ChangeRow[]): Promise<unknown>;
  refresh(): void;
}

const keyOf = (doc: DocumentRef): string => `${doc.repo}\n${doc.path}`;
const toLf = (text: string): string => text.replace(/\r\n/g, "\n");

export class LostAnswers {
  private readonly calls = new Map<string, Call>();
  private readonly latest = new Map<string, Press>();
  private readonly publishing = new Map<string, number>();
  private readonly wakers = new Set<() => void>();
  private stopped = false;

  constructor(private readonly ports: LostPorts) {}

  note(doc: DocumentRef, call: Call): void {
    this.calls.set(keyOf(doc), call);
  }

  answered(doc: DocumentRef, by: LostAction): void {
    const key = keyOf(doc);
    if (by === "publish" || this.latest.get(key)?.action === "submit") this.latest.delete(key);
  }

  isLookingAt(path: string): boolean {
    return [...this.publishing.keys()].some((sent) => sent === path || this.ports.currentName(sent) === path);
  }

  forget(doc: DocumentRef): void {
    this.calls.delete(keyOf(doc));
  }

  stop(): void {
    this.stopped = true;
  }

  reconnected(): void {
    for (const wake of this.wakers) wake();
  }

  holds(press: Press): boolean {
    return press.paths.some((path) => {
      const doc = this.ports.documentFor(path);
      return doc !== null && this.calls.has(keyOf(doc));
    });
  }

  press(action: LostAction, paths: readonly string[]): Press {
    this.take(paths);
    const texts = Promise.all(paths.map(async (path) => [path, await this.ports.readText(path).catch(() => null)] as const)).then((read) => new Map(read));
    const reviews = new Map(paths.flatMap((path) => this.ports.rows(path).flatMap((row) => (row.review?.pr ? [[path, row.review.pr.number] as const] : []))));
    return { action, at: this.ports.now(), paths, texts, reviews };
  }

  private take(paths: readonly string[]): Lost[] {
    return paths.flatMap((path) => {
      const doc = this.ports.documentFor(path);
      const call = doc === null ? undefined : this.calls.get(keyOf(doc));
      if (doc === null || call === undefined) return [];
      this.forget(doc);
      return [{ path, doc, ...call }];
    });
  }

  async settle(press: Press): Promise<() => void> {
    const lost = this.take(press.paths);
    for (const one of lost) this.latest.set(keyOf(one.doc), press);
    const held = press.action === "publish" && lost.length > 0 ? press.paths : [];
    for (const path of held) this.publishing.set(path, (this.publishing.get(path) ?? 0) + 1);
    const found = await Promise.all(lost.map(async (one) => ({ one, outcome: await this.look(press, one) }))).finally(() => held.forEach((path) => this.release(path)));
    return () => {
      this.announce(press, found);
      for (const { one, outcome } of found) if (outcome === "waiting") void this.lookLate(press, one);
      if (found.some((each) => each.outcome === "waiting")) this.ports.dialogs.toast(LOST_ANSWER_TITLE, LOST_ANSWER_WAITING_DESCRIPTION);
      if (found.length > 0) this.ports.refresh();
    };
  }

  private release(path: string): void {
    const left = (this.publishing.get(path) ?? 1) - 1;
    if (left > 0) this.publishing.set(path, left);
    else this.publishing.delete(path);
  }

  private gone(one: Lost): boolean {
    return this.stopped || !this.ports.signedIn() || this.ports.documentFor(this.ports.currentName(one.path))?.repo !== one.doc.repo;
  }

  private verdict(action: LostAction, one: Lost, status: ReviewStatus): "done" | "already" | null {
    const pr = status.pr;
    const merged = status.ended === "merged" || pr?.state === "merged";
    if (action === "publish") return merged ? "done" : null;
    if (merged) return "already";
    return pr !== null && !pr.isDraft && pr.state !== "draft" && askedAll(pr, one.reviewers) ? "done" : null;
  }

  private async read(action: LostAction, one: Lost): Promise<ReviewStatus | null> {
    const doc = this.ports.documentFor(this.ports.currentName(one.path));
    if (doc === null) return null;
    const status = await this.ports.review().status(doc);
    if (keyOf(doc) === keyOf(one.doc) || (status !== null && this.verdict(action, one, status) !== null)) return status;
    const sent = await this.ports.review().status(one.doc);
    return sent !== null && this.verdict(action, one, sent) !== null ? sent : status;
  }

  private async outcome(press: Press, one: Lost, last: boolean): Promise<Outcome> {
    const status = await this.read(press.action, one);
    if (status === null) return "waiting";
    const verdict = this.verdict(press.action, one, status);
    if (verdict !== null) return verdict;
    const number = press.reviews.get(one.path);
    const stillOpen = number !== undefined && status.pr?.number === number;
    if (press.action !== "publish" || one.mainBefore === undefined || stillOpen) return "not";
    const main = await this.ports.gitFile(one.doc);
    if (main.kind === "unreadable") return "waiting";
    if (main.kind === "absent" || main.sha === one.mainBefore) return "not";
    const sent = (await press.texts).get(one.path);
    if (typeof sent === "string" && toLf(sent) === toLf(main.text)) return "done";
    return last ? "unclear" : "not";
  }

  private async look(press: Press, one: Lost): Promise<Outcome> {
    let spent = this.ports.now() - press.at;
    for (let turn = 0; ; turn++) {
      const step = FIRST_WAITS_MS[turn] ?? STEADY_WAIT_MS;
      const left = LOST_NOT_DONE_AFTER_MS - spent;
      const wait = left > 0 ? Math.min(step, left) : step;
      await this.ports.pause(wait);
      spent = Math.max(spent + wait, this.ports.now() - press.at);
      if (this.gone(one)) return "stopped";
      const last = spent >= LOST_NOT_DONE_AFTER_MS;
      const outcome = await this.outcome(press, one, last);
      if (this.gone(one)) return "stopped";
      if (last || (outcome !== "waiting" && outcome !== "not")) return outcome;
    }
  }

  private shownElsewhere(press: Press, one: Lost): boolean {
    if (one.reviewers.length > 0) return false;
    const rows = this.ports.rows(this.ports.currentName(one.path));
    return press.action === "publish" ? rows.length === 0 : rows.some((row) => row.entry !== null && !row.entry.isDraft);
  }

  private async lateWait(turn: number): Promise<void> {
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => (wake = resolve));
    this.wakers.add(wake);
    await Promise.race([this.ports.pause(turn < QUICK_LATE_LOOKS ? LATE_WAIT_MS : SLOW_WAIT_MS), woken]);
    this.wakers.delete(wake);
  }

  private async lookLate(press: Press, one: Lost): Promise<void> {
    for (let turn = 0; ; turn++) {
      await this.lateWait(turn);
      if (this.gone(one) || this.latest.get(keyOf(one.doc)) !== press || this.shownElsewhere(press, one)) return;
      const outcome = await this.outcome(press, one, true);
      if (this.gone(one) || this.latest.get(keyOf(one.doc)) !== press) return;
      if (outcome === "waiting") continue;
      this.announce(press, [{ one, outcome }]);
      this.ports.refresh();
      return;
    }
  }

  private announce(press: Press, found: readonly Found[]): void {
    const of = (outcome: Outcome): Lost[] => found.filter((each) => each.outcome === outcome).map((each) => each.one);
    const names = (lost: readonly Lost[]): string[] => lost.map((one) => noteName(this.ports.currentName(one.path)));
    const publish = press.action === "publish";
    const { dialogs } = this.ports;
    const done = of("done");
    if (done.length > 0) {
      if (publish) dialogs.toast(PUBLISHED_HERE.title, done.length === 1 ? PUBLISHED_HERE.description : `${outcomesDescription(0, done.length, "note")}.`);
      else dialogs.toast(SUBMITTED_TITLE, submittedDescription([...new Set(done.flatMap((one) => one.reviewers))]) ?? undefined);
    }
    const already = of("already");
    if (already.length > 0) dialogs.toast(alreadyPublishedWords(names(already)));
    const unclear = of("unclear");
    if (unclear.length > 0) dialogs.toast(LOST_ANSWER_TITLE, lostAnswerUnclearWords(names(unclear)));
    const not = of("not");
    if (not.length === 0) return;
    const title = publish ? PUBLISH_FAILED : not.some((one) => one.reviewers.length > 0) ? ASK_REVIEW_FAILED : SUBMIT_FAILED;
    const description = lostAnswerKeptWords(names(not), press.paths.length > 1);
    let pressed = false;
    const again = (): void => {
      if (pressed) return;
      pressed = true;
      void this.again(press, not);
    };
    if (dialogs.toastWithAction) dialogs.toastWithAction(title, description, LOST_ANSWER_RETRY, again);
    else dialogs.toast(title, description);
  }

  private async changedSince(press: Press): Promise<boolean> {
    const before = await press.texts;
    for (const path of press.paths) {
      const now = await this.ports.readText(this.ports.currentName(path)).catch(() => null);
      if (now === null || now !== before.get(path)) return true;
    }
    return false;
  }

  private async again(press: Press, lost: readonly Lost[]): Promise<void> {
    const rows = lost.filter((one) => !this.gone(one)).flatMap((one) => this.ports.rows(this.ports.currentName(one.path)));
    if (rows.length === 0) return;
    if (press.action === "publish") return void (await this.ports.publish(rows));
    if ((await this.changedSince(press)) && !(await this.ports.dialogs.confirm({ title: SUBMIT_STEP.title, description: SUBMIT_STEP.note, confirmLabel: SUBMIT_STEP.submit }))) return;
    await this.ports.submit(rows, [...new Set(lost.flatMap((one) => one.reviewers))]);
  }
}
