import { noteName } from "../mapping";
import { MAIN_MOVED, type StepResult } from "../review/review-api";
import { AUTO_PUBLISH_HERE, PUBLISHED_HERE } from "../review/words";
import {
  ALREADY_PUBLISHED,
  AUTO_PUBLISH_DECLINED,
  AUTO_PUBLISH_FAILED,
  type BlockedPublish,
  COULD_NOT_PUBLISH,
  decideBlocked,
  type ItemOutcome,
  parsePlanLimitUpgrade,
  parsePublishLimitUpgrade,
  planLimitModalCopy,
  type OperationHandle,
  PUBLISH_FAILED,
  type PlanLimitDetail,
  type PrInfo,
  type PublishLimitDetail,
  publishLimitModalCopy,
  publishReason,
  STILL_CANT_PUBLISH,
  VIEW_ON_GITHUB,
} from "../shared/review-flow";
import { withHandleModalConfirm } from "../status/op-wiring";
import type { Dialogs, FlowDeps } from "./flow-deps";
import { failure, MOVED_AGAIN, MOVED_ATTEMPTS, type Sent } from "./flow-helpers";
import type { ChangeRow } from "./model";
import { inTheirReview } from "./review-owner";

const GITHUB_DID_NOT_ACCEPT = "GitHub didn't accept it.";

type Refused = Extract<StepResult, { ok: false }>;

const notSubmitted = (row: ChangeRow): Refused => ({
  ok: false,
  status: 409,
  code: null,
  message: "",
  body: {
    blocked: true,
    reason: publishReason({ state: "draft", isDraft: true, mergeable: null, mergeableState: null, autoMergeEnabled: false }),
    prUrl: row.entry?.prUrl || row.theirs?.prUrl || null,
  },
});

type Went =
  | { kind: "held" }
  | { kind: "unchanged"; published?: true }
  | { kind: "done"; body: Record<string, unknown> }
  | { kind: "stopped" }
  | { kind: "failed"; message: string }
  | { kind: "plan-limit"; detail: PlanLimitDetail }
  | { kind: "refused"; result: Refused };

type SetPublishResult =
  | ItemOutcome
  | "held"
  | "unchanged"
  | "published"
  | { kind: "publish-limit"; detail: PublishLimitDetail }
  | { kind: "plan-limit"; detail: PlanLimitDetail };

export interface PublishHost {
  readonly deps: FlowDeps;
  sendUnit(row: ChangeRow): Promise<Sent>;
  alert(options: Parameters<Dialogs["alert"]>[0], handle?: OperationHandle | null): Promise<void>;
  refusal(result: Refused, doc: ChangeRow["doc"], fallback: string): string;
  publishLimit?(detail: PublishLimitDetail, handle?: OperationHandle): Promise<void>;
  planLimit?(detail: PlanLimitDetail, handle?: OperationHandle): Promise<void>;
  quotaChanged?(): void;
  movedBack?(row: ChangeRow): void;
}

export class PublishFlows {
  constructor(private readonly host: PublishHost) {}

  private get deps(): FlowDeps {
    return this.host.deps;
  }

  private async publishFile(
    row: ChangeRow,
    fallback: string,
    onRefused?: (result: Refused, expectMain: string | null) => Promise<Went | "moved">,
    inSet = false,
    publishedInPass?: ReadonlySet<string>,
  ): Promise<Went> {
    const isDraft = row.entry?.isDraft ?? row.theirs?.draft ?? true;
    if (isDraft && inTheirReview(row, this.deps.viewerLogin())) {
      this.host.movedBack?.(row);
      const refused = { kind: "refused", result: notSubmitted(row) } as const;
      const went = onRefused ? await onRefused(refused.result, null) : refused;
      return went === "moved" ? refused : went;
    }
    for (let attempt = 1; attempt <= MOVED_ATTEMPTS; attempt++) {
      const sent = await this.host.sendUnit(row);
      if ("held" in sent) return { kind: "held" };
      if (!sent.ok) return sent.planLimit ? { kind: "plan-limit", detail: sent.planLimit } : { kind: "failed", message: sent.message };
      if (sent.unchanged && !row.group) return sent.published ? { kind: "unchanged", published: true } : { kind: "unchanged" };
      if (sent.attachments) return { kind: "failed", message: `${sent.attachments} ${inSet ? "This note was not published." : "Nothing was published."}` };
      if (isDraft) {
        const ready = await this.deps.review.share(row.doc);
        if (!ready.ok) return { kind: "failed", message: this.host.refusal(ready, row.doc, fallback) };
      }
      let result = await this.deps.review.publish(row.doc, false, sent.expectMain);
      for (let depTry = 1; !result.ok && result.code === "missing_dependencies" && publishedInPass && publishedInPass.size > 0 && depTry < MOVED_ATTEMPTS; depTry++) {
        const missing = Array.isArray(result.body?.dependencies)
          ? (result.body.dependencies as unknown[]).filter((one): one is string => typeof one === "string")
          : [];
        if (missing.length === 0 || !missing.every((dep) => publishedInPass.has(dep))) break;
        await (this.deps.pause?.(400) ?? new Promise((resolve) => window.setTimeout(resolve, 400)));
        result = await this.deps.review.publish(row.doc, false, sent.expectMain);
      }
      if (result.ok) return { kind: "done", body: result.body };
      if (result.code === MAIN_MOVED) continue;
      const went = onRefused ? await onRefused(result, sent.expectMain) : ({ kind: "refused", result } as const);
      if (went !== "moved") return went;
    }
    return { kind: "failed", message: MOVED_AGAIN(noteName(row.change.path)) };
  }

  async single(row: ChangeRow, handle?: OperationHandle): Promise<boolean | "unchanged" | "published"> {
    const went = await this.publishFile(row, COULD_NOT_PUBLISH, (result, expectMain) => this.decide(row, result, expectMain, handle));
    switch (went.kind) {
      case "unchanged":
        return went.published ? "published" : "unchanged";
      case "done":
        return this.published(went.body);
      case "plan-limit":
        await this.showPlanLimit(went.detail);
        return false;
      case "failed":
        await this.host.alert({ title: PUBLISH_FAILED, description: went.message });
        return false;
      default:
        return false;
    }
  }

  async forSet(row: ChangeRow, publishedInPass?: ReadonlySet<string>): Promise<SetPublishResult> {
    const path = row.change.path;
    const went = await this.publishFile(row, GITHUB_DID_NOT_ACCEPT, undefined, true, publishedInPass);
    switch (went.kind) {
      case "held":
        return "held";
      case "unchanged":
        return went.published ? "published" : "unchanged";
      case "done":
        return { path, status: "done" };
      case "plan-limit":
        return { kind: "plan-limit", detail: went.detail };
      case "refused": {
        const upgrade = parsePublishLimitUpgrade(went.result.body, 1);
        if (upgrade) return { kind: "publish-limit", detail: upgrade };
        const planLimit = parsePlanLimitUpgrade(went.result.body);
        if (planLimit) return { kind: "plan-limit", detail: planLimit };
        const body = (went.result.body ?? {}) as BlockedPublish & { blocked?: boolean };
        const reason = body.reason ?? this.host.refusal(went.result, row.doc, GITHUB_DID_NOT_ACCEPT);
        return { path, status: body.blocked ? "waiting" : "failed", reason };
      }
      default:
        return { path, status: "failed", reason: went.kind === "failed" ? went.message : GITHUB_DID_NOT_ACCEPT };
    }
  }

  private async showPlanLimit(detail: PlanLimitDetail, handle?: OperationHandle): Promise<void> {
    if (this.host.planLimit) {
      await this.host.planLimit(detail, handle);
    } else {
      const copy = planLimitModalCopy(detail);
      await this.host.alert({ title: copy.title, description: copy.lead }, handle);
    }
  }

  private async notifyPublishLimit(result: Refused, needed = 1, handle?: OperationHandle): Promise<boolean> {
    const upgrade = parsePublishLimitUpgrade(result.body, needed);
    if (upgrade) {
      if (this.host.publishLimit) {
        await this.host.publishLimit(upgrade, handle);
      } else {
        const copy = publishLimitModalCopy(upgrade, { noun: "note" });
        await this.host.alert({ title: copy.title, description: copy.lead }, handle);
      }
      return true;
    }
    const planLimit = parsePlanLimitUpgrade(result.body);
    if (!planLimit) return false;
    await this.showPlanLimit(planLimit, handle);
    return true;
  }

  private published(body: Record<string, unknown>): true {
    const words = body.alreadyMerged === true ? ALREADY_PUBLISHED : PUBLISHED_HERE;
    this.deps.dialogs.toast(words.title, words.description);
    return true;
  }

  private async decide(row: ChangeRow, result: Refused, expectMain: string | null, handle?: OperationHandle): Promise<Went | "moved"> {
    if (await this.notifyPublishLimit(result, 1, handle)) return { kind: "stopped" };
    const body = (result.body ?? {}) as BlockedPublish & { blocked?: boolean };
    if (!body.blocked) {
      await this.host.alert({ title: PUBLISH_FAILED, description: this.host.refusal(result, row.doc, COULD_NOT_PUBLISH) });
      return { kind: "stopped" };
    }
    const decision = decideBlocked(body, false);
    const modalSpec = {
      kind: "publish" as const,
      scope: row.group ? ("group" as const) : ("note" as const),
      entities: row.group ? [`g:${row.group.id}`, ...row.group.files.map((file) => file.path)] : [row.change.path],
    };
    if (decision.kind === "merge") {
      if (
        !(await withHandleModalConfirm(
          handle,
          this.deps.model.operations,
          modalSpec,
          () => this.deps.dialogs.confirm({ title: decision.title, description: decision.description, confirmLabel: decision.confirm }),
          false,
        ))
      ) {
        return { kind: "stopped" };
      }
      const retry = await this.deps.review.publish(row.doc, false, expectMain);
      if (retry.ok) return { kind: "done", body: retry.body };
      if (retry.code === MAIN_MOVED) return "moved";
      if (await this.notifyPublishLimit(retry, 1, handle)) return { kind: "stopped" };
      const again = (retry.body ?? {}) as BlockedPublish;
      await this.host.alert({ title: STILL_CANT_PUBLISH, description: again.reason ?? failure(retry, COULD_NOT_PUBLISH), href: again.prUrl ?? null, hrefLabel: VIEW_ON_GITHUB });
      return { kind: "stopped" };
    }
    if (decision.kind === "arm") {
      const arm = await withHandleModalConfirm(
        handle,
        this.deps.model.operations,
        modalSpec,
        () => this.deps.dialogs.confirm({ title: decision.title, description: decision.description, confirmLabel: decision.confirm, cancelLabel: decision.cancel }),
        false,
      );
      if (arm) await this.armPublish(row, body.pr ?? null, expectMain, handle);
      return { kind: "stopped" };
    }
    if (decision.kind === "alert") await this.host.alert({ title: decision.title, description: decision.description ?? undefined, href: decision.href, hrefLabel: decision.hrefLabel });
    return { kind: "stopped" };
  }

  private async armPublish(row: ChangeRow, pr: PrInfo | null, expectMain: string | null, handle?: OperationHandle): Promise<void> {
    const result = await this.deps.review.publish(row.doc, true, expectMain);
    if (result.ok && result.body.autoPublish) {
      this.host.quotaChanged?.();
      return this.deps.dialogs.toast(AUTO_PUBLISH_HERE.title, AUTO_PUBLISH_HERE.description);
    }
    if (result.ok) {
      this.host.quotaChanged?.();
      return this.deps.dialogs.toast(PUBLISHED_HERE.title, PUBLISHED_HERE.description);
    }
    if (await this.notifyPublishLimit(result, 1, handle)) return;
    await this.host.alert({ title: AUTO_PUBLISH_FAILED, description: result.message || AUTO_PUBLISH_DECLINED, href: pr?.url ?? null, hrefLabel: VIEW_ON_GITHUB });
  }
}
