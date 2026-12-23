import { toLf } from "../disk/line-endings";
import type { Room } from "../room/room";
import type { Outcome, Snapshot } from "./join";
import { type EditorServices, REVIEW_BLOCKED, type Settle } from "./services";

export interface ReviewHost {
  name(): string;
  path?(): string;
  room(): Room | null;
  text(): string;
  meet(text: string, room: Room): Outcome;
}

export type Verdict = { applied: string } | "closed" | "withdrawn" | "blocked";

const NOT_READY = "specgit is catching this note up. Try again in a moment.";

export class Review {
  private asked: AbortController | null = null;
  private snapshot: Snapshot = { mine: "", theirs: "" };
  private githubSide = false;

  constructor(
    private readonly services: EditorServices,
    private readonly host: ReviewHost,
  ) {}

  get open(): boolean {
    return this.asked !== null;
  }

  async ask(outcome: Extract<Outcome, { kind: "review" }>): Promise<Verdict> {
    const asked = new AbortController();
    this.asked = asked;
    this.snapshot = outcome.snapshot;
    this.githubSide = outcome.other === "github";
    try {
      const text = await this.services.review({
        kind: "text",
        name: this.host.name(),
        ...(this.host.path ? { path: this.host.path() } : {}),
        ...(outcome.other && !outcome.withLive ? { other: outcome.other } : {}),
        regions: outcome.regions,
        fromBase: outcome.fromBase,
        settle: () => this.settle(),
        signal: asked.signal,
      });
      return asked.signal.aborted ? "withdrawn" : text === REVIEW_BLOCKED ? "blocked" : text === null ? "closed" : { applied: text };
    } finally {
      if (this.asked === asked) this.asked = null;
    }
  }

  withdraw(): void {
    this.asked?.abort();
    this.asked = null;
    this.githubSide = false;
  }

  private settle(): Settle {
    const room = this.host.room();
    const mine = this.host.text();
    if (this.githubSide) return mine === this.snapshot.mine ? null : { error: NOT_READY };
    if (!room?.bindable) return { error: NOT_READY };
    const theirs = toLf(room.text.toJSON());
    if (mine === this.snapshot.mine && theirs === this.snapshot.theirs) return null;
    const again = this.host.meet(mine, room);
    if (again.kind === "review") {
      this.snapshot = again.snapshot;
      return { regions: again.regions };
    }
    if (again.kind === "bind") {
      this.snapshot = { mine, theirs };
      return { regions: [{ kind: "same", text: again.text }] };
    }
    return { error: again.kind === "wait" || again.kind === "behind" || again.kind === "retire" ? NOT_READY : again.why };
  }
}
