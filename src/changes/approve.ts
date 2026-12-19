import { noteName } from "../mapping";
import type { StepResult } from "../review/review-api";
import {
  approveConfirm,
  approved,
  APPROVE_FAILED,
  askChangesPrompt,
  askChangesSent,
  BUSY_WORDS,
  REVIEW_NOT_ACCEPTED,
  ASK_CHANGES_FAILED,
  combineReviewEnforced,
  groupApproveWords,
  type ItemOutcome,
  NOT_EVERYTHING_WENT_THROUGH,
  outcomeLine,
  type PrInfo,
} from "../shared/review-flow";
import { watchActiveNote } from "./active-abort";
import type { Dialogs, FlowDeps } from "./flow-deps";
import { failure } from "./flow-helpers";
import type { ChangeRow, Doing } from "./model";
import { withModalConfirm } from "../status/op-wiring";

export interface ApproveHost {
  readonly deps: FlowDeps;
  readUnits(asked: readonly ChangeRow[]): Promise<ChangeRow[]>;
  filesOf(unit: ChangeRow): ChangeRow[];
  busy<T>(work: () => Promise<T>, doing: Doing): Promise<T>;
  alert(options: Parameters<Dialogs["alert"]>[0]): Promise<void>;
  refusal(result: Extract<StepResult, { ok: false }>, doc: ChangeRow["doc"], fallback: string): string;
}

export class ApproveFlows {
  constructor(private readonly host: ApproveHost) {}

  async approve(asked: readonly ChangeRow[], options: { document?: boolean } = {}): Promise<ItemOutcome[]> {
    const expectedPath = this.host.deps.activePath?.() ?? (asked.length === 1 ? asked[0]!.change.path : null);
    const guard = options.document === true ? watchActiveNote(this.host.deps, expectedPath) : null;
    let rows: ChangeRow[];
    let ok: boolean;
    let paths: string[];
    try {
      rows = await this.host.readUnits(asked);
      if (rows.length === 0 || guard?.stale()) return [];
      const words = this.confirmWords(rows);
      paths = this.pathsOf(rows);
      ok = await withModalConfirm(
        this.host.deps.model.operations,
        { kind: "approve", scope: rows.some((row) => row.group !== undefined) ? "group" : "note", entities: this.entitiesOf(rows, paths) },
        () => this.host.deps.dialogs.confirm({ title: words.title, description: words.description, confirmLabel: words.confirm, ...(guard ? { signal: guard.signal } : {}) }),
        false,
      );
      if (!ok || guard?.stale()) return [];
    } finally {
      guard?.stop();
    }
    return this.host.busy(() => this.each(rows, "approve", undefined, APPROVE_FAILED), { words: BUSY_WORDS.approve, paths, kind: "approve" });
  }

  async askForChanges(asked: readonly ChangeRow[], options: { document?: boolean } = {}): Promise<ItemOutcome[]> {
    const expectedPath = this.host.deps.activePath?.() ?? (asked.length === 1 ? asked[0]!.change.path : null);
    const guard = options.document === true ? watchActiveNote(this.host.deps, expectedPath) : null;
    let rows: ChangeRow[];
    let note: string | null;
    let paths: string[];
    let enforced: boolean | null = null;
    try {
      rows = await this.host.readUnits(asked);
      if (rows.length === 0 || guard?.stale()) return [];
      paths = this.pathsOf(rows);
      enforced = this.enforcedOf(rows);
      const askCopy = askChangesPrompt(enforced);
      note = await withModalConfirm(
        this.host.deps.model.operations,
        { kind: "ask-changes", scope: rows.some((row) => row.group !== undefined) ? "group" : "note", entities: this.entitiesOf(rows, paths) },
        () =>
          this.host.deps.dialogs.askNote({
            title: askCopy.title,
            description: askCopy.description,
            label: askCopy.label,
            placeholder: askCopy.placeholder,
            confirmLabel: askCopy.confirm,
            required: askCopy.required,
            ...(guard ? { signal: guard.signal } : {}),
          }),
        null,
      );
      if (note === null || guard?.stale()) return [];
    } finally {
      guard?.stop();
    }
    return this.host.busy(() => this.each(rows, "request_changes", note, ASK_CHANGES_FAILED, enforced), { words: BUSY_WORDS["ask-changes"], paths });
  }

  private enforcedOf(rows: readonly ChangeRow[]): boolean | null {
    return combineReviewEnforced(rows.map((row) => row.review?.pr));
  }

  private autoMerges(row: ChangeRow): boolean {
    return row.review?.pr?.autoMergeEnabled === true;
  }

  private pathsOf(rows: readonly ChangeRow[]): string[] {
    return rows.flatMap((row) => this.host.filesOf(row).map((file) => file.change.path));
  }

  private entitiesOf(rows: readonly ChangeRow[], paths: readonly string[]): string[] {
    return [...new Set([...rows.flatMap((row) => (row.group ? [`g:${row.group.id}`] : [])), ...paths])];
  }

  private confirmWords(rows: readonly ChangeRow[]): { title: string; description: string; confirm: string } {
    const one = rows[0]!;
    const targetName = rows.length === 1 && !one.group ? noteName(one.change.path) : undefined;
    const asking = approveConfirm(rows.length, "note", rows.length === 1 && this.autoMerges(one), targetName);
    if (rows.length === 1 && one.group) return { ...groupApproveWords({ name: one.group.overview.name, files: one.group.files.length }), confirm: asking.confirm };
    return asking;
  }

  private async each(rows: readonly ChangeRow[], verdict: "approve" | "request_changes", note: string | undefined, failedTitle: string, enforcedFallback: boolean | null = null): Promise<ItemOutcome[]> {
    const outcomes: ItemOutcome[] = [];
    const reviewedPrs: (PrInfo | undefined)[] = [];
    for (const row of rows) {
      const result = await this.host.deps.review.review(row.doc, verdict, note);
      const path = row.change.path;
      if (result.ok) {
        const nextPr = result.body.pr as PrInfo | undefined;
        reviewedPrs.push(nextPr);
        this.learn(row, nextPr);
        outcomes.push({ path, status: "done" });
      } else {
        outcomes.push({ path, status: "failed", reason: this.host.refusal(result, row.doc, REVIEW_NOT_ACCEPTED) || failure(result, REVIEW_NOT_ACCEPTED) });
      }
    }
    const failed = outcomes.filter((one) => one.status !== "done");
    const nameOf = (path: string): string => noteName(path);
    if (failed.length > 0) {
      if (rows.length === 1) await this.host.alert({ title: failedTitle, description: (failed[0] as { reason: string }).reason });
      else await this.host.alert({ title: NOT_EVERYTHING_WENT_THROUGH, description: outcomes.map((one) => outcomeLine(one, nameOf)).join("\n") });
    }
    if (failed.length < outcomes.length) {
      const sentEnforced = combineReviewEnforced(reviewedPrs) ?? enforcedFallback;
      const done = verdict === "request_changes" ? askChangesSent(sentEnforced) : approved(rows.length === 1 && this.autoMerges(rows[0]!));
      this.host.deps.dialogs.toast(done.title, done.description);
    }
    return outcomes;
  }

  private learn(unit: ChangeRow, pr: PrInfo | undefined): void {
    if (!pr) return;
    for (const file of this.host.filesOf(unit)) {
      const was = file.review?.pr;
      this.host.deps.model.learn(file.change.path, { reviewBranch: file.review?.reviewBranch ?? null, pr: { ...was, ...pr, ...(was?.group ? { group: was.group } : {}) } });
    }
  }
}
