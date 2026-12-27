import type { BranchFile } from "../auth/git-copy";
import { stripBom, toLf, withBomAndEol } from "../disk/line-endings";
import { reviewIsOpen, type ReviewStatus } from "../review/review-api";
import { RoomPool } from "../room/pool";
import type { RoomWatch } from "../room/room-seen";
import { isGroupBranch, type PauseCause } from "../shared/review-flow";
import { draftWriter, follows } from "../stay/draft-state";
import { boundChange } from "../stay/live-gate";
import type { SendHooks } from "../stay/types";
import { gitBlobShaOfText } from "./blob-sha";
import type { FlowDeps } from "./flow-deps";
import { type AutoCommitOutcome, autoOutcome, type AutoStepOutcome, type Carried, limitOf, MOVED_ATTEMPTS, type Sent } from "./flow-helpers";
import { MemberSync } from "./member-sync";
import type { ChangeRow, ChangesModel } from "./model";
import type { ReadBacks } from "./read-back";
import type { SentMemory } from "./sent-memory";

export type FileRow = Pick<ChangeRow, "doc" | "review"> & { change: { path: string } };

export interface SendOptions {
  toReview?: boolean;
  quiet?: boolean;
  afresh?: boolean;
  createOver?: number;
  carried?: Carried;
  auto?: { deps: FlowDeps; memory: SentMemory };
  renameAuto?: { deps: FlowDeps; memory: SentMemory };
  edit?: boolean;
  branch?: string;
  found?: BranchFile;
  viaGroup?: true;
  stopOnBehind?: boolean;
  bound?: () => boolean;
  roomWatch?: RoomWatch;
}

export interface AutoCommitHost {
  readonly deps: FlowDeps;
  readonly model: ChangesModel;
  readonly backs: ReadBacks;
  readonly memory: SentMemory;
  readonly meter: { writes: number };
  readonly goneAt: Map<string, number>;
  isClosingDeletedDraft(path: string): boolean;
  hasApprovedCreateOver(path: string): boolean;
  sendOnce(row: ChangeRow, options: SendOptions): Promise<Sent>;
  sendAttachmentsAlone(row: FileRow, deps: FlowDeps): Promise<Sent | null>;
}

const boundTo = (row: ChangeRow, hooks: SendHooks | undefined): { bound?: () => boolean } => (hooks?.bound ? { bound: () => boundChange(hooks.bound, row.change) } : {});

export class AutoCommitFlows {
  constructor(private readonly host: AutoCommitHost) {}

  async autoCommit(row: ChangeRow, isCurrent: () => boolean, hooks?: SendHooks): Promise<AutoCommitOutcome> {
    if (boundChange(hooks?.bound, row.change)) return { result: "bound", writes: 0 };
    if (hooks !== undefined && row.change.kind !== "deleted" && !this.host.model.hasRepoFile(row.change.path) && this.host.isClosingDeletedDraft(row.change.path)) {
      return { result: "later", writes: 0 };
    }
    const before = this.host.meter.writes;
    this.host.goneAt.delete(row.change.path);
    const roomWatch = (this.host.deps.watchRoom ?? RoomPool.watchFor)(row.doc);
    let outcome: AutoStepOutcome;
    try {
      outcome = hooks?.edit ? (this.host.model.groupOf(row.change.path) ? await this.autoMember(row, isCurrent, hooks, roomWatch) : await this.autoEdited(row, isCurrent, hooks, roomWatch)) : await this.autoCommitted(row, isCurrent, hooks, roomWatch);
    } finally {
      roomWatch.stop();
    }
    if (outcome.result !== "committed" && outcome.result !== "limited" && boundChange(hooks?.bound, row.change)) return { result: "bound", writes: this.host.meter.writes - before };
    return {
      result: outcome.result,
      writes: this.host.meter.writes - before,
      ...(outcome.inVault === false ? { inVault: false as const } : {}),
      ...(outcome.renamedFrom !== undefined ? { renamedFrom: outcome.renamedFrom } : {}),
      ...(outcome.result === "deleted" && this.host.goneAt.has(row.change.path) ? { deletedAt: this.host.goneAt.get(row.change.path)! } : {}),
      ...limitOf(outcome),
    };
  }

  async autoAttachments(row: ChangeRow, isCurrent: () => boolean, hooks: SendHooks): Promise<{ result: "done" | "later" | "limited"; writes: number; retryAfterMs?: number; by?: PauseCause }> {
    if (boundChange(hooks.bound, row.change)) return { result: "later", writes: 0 };
    const { deps } = this.quiet(hooks);
    const before = this.host.meter.writes;
    const outcome = await this.sendLeftBehind(row, isCurrent, deps, hooks.bound);
    return { result: outcome.result, writes: this.host.meter.writes - before, ...limitOf(outcome) };
  }

  private async sendLeftBehind(row: ChangeRow, isCurrent: () => boolean, deps: FlowDeps, bound?: SendHooks["bound"]): Promise<{ result: "done" | "later" | "limited"; retryAfterMs?: number; by?: PauseCause }> {
    if (!isCurrent() || boundChange(bound, row.change)) return { result: "later" };
    const status = await this.host.deps.review.status(row.doc);
    if (status === null || !isCurrent() || boundChange(bound, row.change)) return { result: "later" };
    if (!reviewIsOpen(status)) return { result: "done" };
    const sent = await this.host.sendAttachmentsAlone({ ...row, review: status }, deps);
    if (sent === null) return { result: "done" };
    return "limited" in sent && sent.limited ? { result: "limited", ...limitOf(sent) } : { result: "later" };
  }

  private async autoCommitted(row: ChangeRow, isCurrent: () => boolean, hooks?: SendHooks, roomWatch?: RoomWatch): Promise<AutoStepOutcome> {
    const localFrom = this.host.model.localRenameOf(row.change.path)?.from;
    const renameBound = hooks?.bound
      ? (path: string): boolean => hooks.bound!(path) || boundChange(hooks.bound, row.change) || (localFrom !== undefined && hooks.bound!(localFrom))
      : undefined;
    const renameQuiet =
      hooks !== undefined && (row.change.kind === "renamed" || localFrom !== undefined)
        ? this.quiet(hooks, renameBound)
        : null;
    for (let attempt = 1; attempt <= MOVED_ATTEMPTS; attempt++) {
      if (!isCurrent()) return { result: "retry" };
      if (boundChange(hooks?.bound, row.change) || (localFrom !== undefined && hooks?.bound?.(localFrom) === true)) return { result: "bound" };
      const outcome = autoOutcome(
        await this.host.sendOnce(row, {
          quiet: true,
          ...(renameBound ? { bound: () => renameBound(row.change.path) } : boundTo(row, hooks)),
          ...(renameQuiet ? { renameAuto: { deps: renameQuiet.deps, memory: renameQuiet.memory } } : {}),
          ...(roomWatch ? { roomWatch } : {}),
        }),
        { conflicted: renameQuiet?.conflicted() === true, retryMoved: true },
      );
      if (outcome !== null) return outcome;
    }
    return { result: "retry" };
  }

  private quiet(hooks: SendHooks, bound: ((path: string) => boolean) | undefined = hooks.bound): { deps: FlowDeps; memory: SentMemory; conflicted: () => boolean } {
    let conflicted = false;
    const deps: FlowDeps = {
      ...this.host.deps,
      chooseWhatToKeep: async () => {
        conflicted = true;
        return null;
      },
    };
    const memory = this.host.memory.writingWith(async (path, text, expected) => {
      let finalText = text;
      const written =
        (await hooks.during(
          [path],
          () =>
            this.host.deps.vault.process(path, (current) => {
              if (bound?.(path)) return null;
              if (current !== expected && stripBom(current) !== expected) return null;
              finalText = withBomAndEol(toLf(text), current);
              return finalText;
            }),
          (result) => (result === "written" ? { [path]: gitBlobShaOfText(finalText, this.host.model.hashAlgorithm?.() ?? "sha1") } : null),
        )) === "written";
      if (!written) hooks.notWritten(path);
      return written ? finalText : false;
    }, true, bound);
    return { deps, memory, conflicted: () => conflicted };
  }

  private canAutoSaveToHead(path: string, headSha: string, status: ReviewStatus, policy: SendHooks["policy"], inGroup = false): boolean {
    if (policy !== "mine") return true;
    const sentSha = this.host.model.sentSha(path);
    const sentTo = this.host.model.sentTo(path);
    const known = this.host.model.draftFor(path);
    const prNumber = status.pr?.number ?? known?.prNumber ?? null;
    const matched = known !== undefined && known.blob === headSha;
    const draft = {
      by: matched ? known.by : null,
      lastBy: matched ? draftWriter(known) : null,
      blob: headSha,
      prNumber,
      ...(inGroup || status.pr?.group ? { inGroup: true as const } : {}),
    };
    return follows(draft, this.host.deps.viewerLogin(), { ...(sentSha !== null ? { sent: sentSha } : {}), ...(sentTo !== null ? { sentTo } : {}) }, "mine");
  }

  private async autoMember(row: ChangeRow, isCurrent: () => boolean, hooks: SendHooks, roomWatch?: RoomWatch): Promise<AutoStepOutcome> {
    const { deps, memory, conflicted } = this.quiet(hooks);
    if (!isCurrent()) return { result: "retry" };
    if (boundChange(hooks.bound, row.change)) return { result: "bound" };
    if (!hooks.memberBranch) return { result: "held" };
    if (isGroupBranch(hooks.memberBranch)) return this.autoViaGroup(row, isCurrent, hooks, hooks.memberBranch, roomWatch);
    const status = await this.host.deps.review.status(row.doc);
    if (status === null) return { result: "later" };
    if (boundChange(hooks.bound, row.change)) return { result: "bound" };
    if (status.reviewBranch !== hooks.memberBranch || !reviewIsOpen(status)) return { result: "held" };
    if (hooks.policy === "mine") {
      const found = await this.host.deps.branchFile(row.doc, status.reviewBranch);
      if (found.kind === "unreadable") return { result: "later" };
      if (found.kind === "absent") return { result: "held" };
      if (!this.canAutoSaveToHead(row.change.path, found.sha, status, hooks.policy, true)) return { result: "later" };
    }
    if (boundChange(hooks.bound, row.change)) return { result: "bound" };
    const attachments = await this.host.sendAttachmentsAlone({ ...row, review: status }, deps);
    if (attachments !== null) return autoOutcome(attachments) ?? { result: "retry" };
    const members = new MemberSync({ deps, backs: this.host.backs, memory, ...boundTo(row, hooks), ...(roomWatch ? { roomWatch } : {}), ...(hooks.policy === "mine" ? { stopOnBehind: true } : {}), send: async () => ({ ok: false, held: true }) });
    const sent = await members.syncAll([{ ...row, review: status }], "its group");
    return autoOutcome(sent, { conflicted: conflicted() }) ?? { result: "retry" };
  }

  private async autoViaGroup(row: ChangeRow, isCurrent: () => boolean, hooks: SendHooks, groupBranch: string, roomWatch?: RoomWatch): Promise<AutoStepOutcome> {
    const { deps, memory, conflicted } = this.quiet(hooks);
    for (let attempt = 1; attempt <= MOVED_ATTEMPTS; attempt++) {
      if (!isCurrent()) return { result: "retry" };
      if (boundChange(hooks.bound, row.change)) return { result: "bound" };
      const status = await this.host.deps.review.status(row.doc);
      if (status === null) return { result: "later" };
      if (boundChange(hooks.bound, row.change)) return { result: "bound" };
      if (!reviewIsOpen(status)) return { result: "held" };
      const found = await this.host.deps.branchFile(row.doc, groupBranch);
      if (found.kind === "unreadable") return { result: "later" };
      if (found.kind === "absent") return { result: "held" };
      if (boundChange(hooks.bound, row.change)) return { result: "bound" };
      if (!this.canAutoSaveToHead(row.change.path, found.sha, status, hooks.policy, true)) return { result: "later" };
      const sent = await this.host.sendOnce({ ...row, review: status }, { quiet: true, auto: { deps, memory }, ...boundTo(row, hooks), ...(roomWatch ? { roomWatch } : {}), ...(hooks.policy === "mine" ? { stopOnBehind: true } : {}), toReview: true, branch: groupBranch, found, viaGroup: true });
      const outcome = autoOutcome(sent, { conflicted: conflicted(), retryMoved: true });
      if (outcome !== null) return outcome;
    }
    return { result: "retry" };
  }

  private async autoEdited(row: ChangeRow, isCurrent: () => boolean, hooks: SendHooks, roomWatch?: RoomWatch): Promise<AutoStepOutcome> {
    const { deps, memory, conflicted } = this.quiet(hooks);
    for (let attempt = 1; attempt <= MOVED_ATTEMPTS; attempt++) {
      if (!isCurrent()) return { result: "retry" };
      if (boundChange(hooks.bound, row.change)) return { result: "bound" };
      const status = await this.host.deps.review.status(row.doc);
      if (status === null) return { result: "later" };
      if (boundChange(hooks.bound, row.change)) return { result: "bound" };
      const draft = reviewIsOpen(status) ? status.reviewBranch : null;
      if (draft === null) {
        if (hooks.ended === true) return { result: "later" };
        if (this.host.model.sentSha(row.change.path) !== null) {
          if (!this.host.model.wasRecentlyClosedDraft(row.change.path) && !this.host.hasApprovedCreateOver(row.change.path)) return { result: "held" };
          this.host.model.learnSent(row.change.path, null);
        }
      }
      let found: BranchFile | undefined;
      if (draft !== null) {
        found = await this.host.deps.branchFile(row.doc, draft);
        if (found.kind === "unreadable") return { result: "later" };
        if (found.kind === "absent") return { result: "held" };
        if (boundChange(hooks.bound, row.change)) return { result: "bound" };
        if (!this.canAutoSaveToHead(row.change.path, found.sha, status, hooks.policy, false)) return { result: "later" };
      }
      const sent = await this.host.sendOnce(row, { quiet: true, auto: { deps, memory }, ...boundTo(row, hooks), ...(roomWatch ? { roomWatch } : {}), ...(hooks.policy === "mine" ? { stopOnBehind: true } : {}), ...(draft !== null ? { toReview: true, branch: draft, found: found! } : { edit: row.change.kind === "edited" }) });
      const outcome = autoOutcome(sent, { conflicted: conflicted(), retryMoved: true });
      if (outcome !== null) return outcome;
    }
    return { result: "retry" };
  }
}
