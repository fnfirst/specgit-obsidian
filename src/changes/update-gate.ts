import type { StepResult } from "../review/review-api";
import { withNestedModal } from "../status/op-wiring";
import type { FlowDeps } from "./flow-deps";
import type { ChangeRow } from "./model";

const UPDATE_FIRST_CODE = "update_first";
const ASKED_STEPS: ReadonlySet<string> = new Set(["share", "requestReview", "publish", "moves", "remove"]);

export class UpdateGate {
  private message: string | null = null;

  constructor(private readonly deps: () => Pick<FlowDeps, "dialogs" | "model">) {}

  asks(rows: readonly ChangeRow[]): boolean {
    return this.deps().dialogs.update?.due() === true && !rows.every((row) => !row.group && row.change.kind === "deleted");
  }

  goesOn(step: "submit" | "publish", rows: readonly ChangeRow[], entities: readonly string[]): Promise<boolean> {
    const { dialogs, model } = this.deps();
    return withNestedModal(model.operations, { kind: step, scope: rows.some((row) => row.group) ? "group" : "note", entities }, async () => (await dialogs.update?.ask(step)) !== false, false);
  }

  answered(step: string, result: StepResult): void {
    if (!result.ok && result.code === UPDATE_FIRST_CODE && ASKED_STEPS.has(step)) this.message = result.message;
  }

  get insists(): boolean {
    return this.message !== null;
  }

  insist(): Promise<void> | null {
    const { message } = this;
    this.message = null;
    return message === null ? null : (this.deps().dialogs.update?.insist(message) ?? null);
  }

  startOver(): void {
    this.message = null;
  }
}
