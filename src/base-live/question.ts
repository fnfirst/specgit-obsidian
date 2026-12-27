import { asGitHubWrites } from "../changes/base-as-github";
import type { ChangesModel } from "../changes/model";
import { Budget } from "../disk/diff";
import { buildReviewRequest, type FileMerge, mergeFile } from "../disk/structured-merge";
import type { ReviewRequest } from "../editor/services";
import type { clashOnly } from "./carry-over";

export const MERGE_MS = 500;

interface QuestionPorts {
  model: Pick<ChangesModel, "operations">;
  ask(request: ReviewRequest): Promise<string | null>;
}

type Answer = { text: string | null; wasPutOff: boolean };

export class Question {
  private putOff: string | null = null;

  constructor(private readonly ports: QuestionPorts) {}

  askAnyway(): void {
    this.putOff = null;
  }

  async open(pathNow: () => string, { agreed, mine, theirs, isClash }: ReturnType<typeof clashOnly>, other: "live" | "github", signal: AbortSignal): Promise<Answer> {
    const path = pathNow();
    const compared = (base: string | null, own: string): FileMerge => mergeFile(path, base, own, theirs, new Budget(MERGE_MS));
    let merge = compared(agreed, mine);
    if (agreed === null || merge.kind !== "conflict") merge = compared(null, isClash ? mine : asGitHubWrites(path, mine, theirs));
    if (merge.kind !== "conflict") merge = compared(null, mine);
    const { review } = merge;
    const about = JSON.stringify(review.kind === "text" ? review.regions.filter((region) => region.kind === "conflict") : review);
    if (about === this.putOff) return { text: null, wasPutOff: true };
    await this.isFree(signal);
    if (signal.aborted) return { text: null, wasPutOff: false };
    const text = await this.ports.ask(buildReviewRequest(pathNow(), isClash && review.kind === "text" ? { ...review, fromBase: true } : review, { other, signal }));
    if (!signal.aborted) this.putOff = text === null ? about : null;
    return { text, wasPutOff: false };
  }

  private async isFree(signal: AbortSignal): Promise<void> {
    const { operations } = this.ports.model;
    const isBusy = (): boolean => operations.hasAny((op) => op.phase === "confirming" || op.modal);
    while (!signal.aborted && isBusy()) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          stop();
          signal.removeEventListener("abort", done);
          resolve();
        };
        const stop = operations.subscribe(() => {
          if (!isBusy()) done();
        });
        signal.addEventListener("abort", done);
      });
    }
  }
}
