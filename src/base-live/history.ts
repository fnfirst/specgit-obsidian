import { sameBaseText } from "../changes/same-base";
import { type BoxSeen, unobservedBase } from "./settings";

interface Held {
  text: string;
  cameAt: number;
  replacedAt: number | null;
}

interface Change {
  at: number;
  before: string;
  base: string | null;
  after: string;
  unobserved: boolean;
}

const HISTORY_MS = 5_000;

const NOT_YET_LOADED_MS = 500;

const sides = ({ before, base, after }: Change): Array<[string, string]> =>
  base === null ? [[before, after]] : [[before, after], [base, after]];

export class DiskHistory {
  private held: Held[] = [];
  private changes: Change[] = [];
  private theirs: Array<{ at: number; change: [before: string, after: string] }> = [];

  get empty(): boolean {
    return this.held.length === 0;
  }

  get current(): string {
    return this.held[this.held.length - 1]!.text;
  }

  add(text: string, at: number): void {
    const last = this.held[this.held.length - 1];
    if (last) last.replacedAt = at;
    this.held = this.held.filter((one) => one.replacedAt === null || at - one.replacedAt <= HISTORY_MS);
    this.held.push({ text, cameAt: at, replacedAt: null });
  }

  cameSince(text: string, at: number): boolean {
    return this.held.some((one) => one.cameAt >= at && sameBaseText(one.text, text));
  }

  changed(before: string, after: string, at: number, base: string | null = null, unobserved = false): void {
    this.changes = [...this.changes.filter((one) => at - one.at <= HISTORY_MS), { at, before, base, after, unobserved }];
  }

  changedByTeammate(before: string, after: string, at: number): void {
    this.theirs = [...this.theirs.filter((one) => at - one.at <= HISTORY_MS), { at, change: [before, after] }];
  }

  reformat(text: string): void {
    this.held[this.held.length - 1]!.text = text;
  }

  openedOn(openedAt: number): BoxSeen {
    const shown = this.held.find((one) => one.replacedAt === null || one.replacedAt > openedAt)!.text;
    const lately = this.changes.filter((one) => one.at <= openedAt && openedAt - one.at < NOT_YET_LOADED_MS);
    return { texts: [...lately.map((one) => one.before), shown], foreign: lately.flatMap(sides) };
  }

  unobserved(saved: string, at: number, boxes: readonly BoxSeen[]): string {
    const lately = this.changes.filter((one) => !one.unobserved && at - one.at <= HISTORY_MS);
    return unobservedBase(saved, this.current, {
      replaced: lately.flatMap(sides),
      teammate: this.theirs.filter((one) => at - one.at <= HISTORY_MS).map((one) => one.change),
      held: this.held.filter((one) => one.replacedAt === null || at - one.replacedAt <= HISTORY_MS).map((one) => one.text),
      boxes,
    });
  }
}
