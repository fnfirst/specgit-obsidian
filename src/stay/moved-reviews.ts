import type { Draft } from "./draft-state";

const BRANCH_ONLY_MS = 30 * 60_000;
const LIST_CATCHES_UP_MS = 30_000;
const KEPT = 200;

export interface MovedReview {
  from: string;
  at: number;
  prNumber: number | null;
  branch: string | null;
  unsureSince?: number;
}

interface Kept {
  data: { movedReviews?: MovedReview[] };
  flush(markDirty?: boolean): void;
}

const isName = (value: unknown): value is string | null => value === null || typeof value === "string";

export function readMovedReviews(value: unknown): { movedReviews?: MovedReview[] } {
  if (!Array.isArray(value)) return {};
  const isMoved = (one: Partial<MovedReview> | null): boolean =>
    typeof one === "object" &&
    one !== null &&
    typeof one.from === "string" &&
    Number.isFinite(one.at) &&
    (one.prNumber === null || Number.isSafeInteger(one.prNumber)) &&
    isName(one.branch) &&
    (one.unsureSince === undefined || Number.isFinite(one.unsureSince));
  return { movedReviews: (value as MovedReview[]).filter(isMoved).slice(-KEPT) };
}

type MoveKnown = "moved" | "asking" | "unsure" | null;

export class MovedReviews {
  private readonly asked = new Set<MovedReview>();

  constructor(
    private readonly state: Kept,
    private readonly now: () => number,
  ) {}

  add({ from, prNumber, branch }: Pick<MovedReview, "from" | "prNumber" | "branch">, isMoved: () => Promise<boolean> | null): void {
    if (prNumber === null && branch === null) return;
    const one: MovedReview = { from, at: this.now(), prNumber, branch, unsureSince: this.now() };
    this.asked.add(one);
    this.keep([...this.moved(), one].slice(-KEPT));
    void Promise.resolve()
      .then(isMoved)
      .catch(() => false)
      .then((moved) => {
        this.asked.delete(one);
        const others = this.moved().filter((each) => each !== one);
        const { unsureSince: _, ...sure } = one;
        if (moved === true) this.keep([...others, sure].slice(-KEPT));
        else if (this.moved().includes(one)) this.keep([...others, { ...one, unsureSince: this.now() }]);
      });
  }

  listed(drafts: ReadonlyMap<string, Draft>): void {
    const at = new Map([...drafts].flatMap(([path, { prNumber }]) => (prNumber === null ? [] : [[prNumber, path] as const])));
    const stays = (one: MovedReview): boolean => {
      const path = one.prNumber === null ? undefined : at.get(one.prNumber);
      return path !== undefined && (path !== one.from || (one.unsureSince !== undefined && this.now() - one.unsureSince >= LIST_CATCHES_UP_MS));
    };
    const still = this.moved().filter((one) => stays(one)).map((one) => one.prNumber);
    if (still.length > 0) this.keep(this.moved().filter((one) => !still.includes(one.prNumber)));
  }

  known(review: Pick<MovedReview, "prNumber" | "branch">): MoveKnown {
    const those = this.moved().filter((one) => (one.prNumber !== null && review.prNumber !== null ? one.prNumber === review.prNumber : one.branch !== null && one.branch === review.branch && this.now() - one.at < BRANCH_ONLY_MS));
    if (those.length === 0) return null;
    return those.some((one) => one.unsureSince === undefined) ? "moved" : those.some((one) => this.asked.has(one)) ? "asking" : "unsure";
  }

  private moved(): MovedReview[] {
    return this.state.data.movedReviews ?? [];
  }

  private keep(moved: MovedReview[]): void {
    this.state.data.movedReviews = moved;
    this.state.flush(true);
  }
}
