import { CATCH_UP_HERE } from "../review/words";
import { CATCH_UP, conflictingMembers, heldWords, GROUP_BRANCH_PREFIX, GROUP_BUSY_WORDS, GROUP_CAUGHT_UP_WORDS, GROUP_SAVED_TITLE, GROUP_SAVED_WORDS, GROUP_SETTLE_DONE_TITLE, groupNotInVaultWords, groupSettleDoneWords, groupSettleOpenWords, STATUS_ROW_BUTTONS, type OperationHandle } from "../shared/review-flow";
import { withHandleModalConfirm } from "../status/op-wiring";
import { SAVE_FIRST, type CatchUpFlows } from "./catch-up-flows";
import type { FlowDeps } from "./flow-deps";
import type { ChangeRow, ChangesModel, Doing } from "./model";

export type SettleMode = "settle" | "catch-up";

export interface GroupSettleHost {
  readonly deps: FlowDeps;
  readonly model: ChangesModel;
  readonly catchUps: Pick<CatchUpFlows, "settleFromMain" | "unsavedText">;
  busy<T>(work: () => Promise<T>, doing: Doing, opts?: { groupId?: string; handle?: OperationHandle }): Promise<T>;
}

const AGREE_EVERY_MS = 2_000;
const AGREE_TRIES = 45;

type GitHubSays = "clean" | "conflict" | "unknown";

interface SettleOutcome {
  picked: readonly string[];
  unlanded: readonly string[];
  wrote: number;
  settled: readonly string[];
  gitHub: GitHubSays;
}

const unique = (paths: readonly string[]): string[] => [...new Set(paths)];

export class GroupSettle {
  constructor(private readonly host: GroupSettleHost) {}

  async settle(card: ChangeRow, mode: SettleMode, open?: (path: string) => void): Promise<void> {
    const group = card.group;
    if (!group) return;
    const groupKey = `g:${group.id}`;
    const allPaths = unique([...group.overview.paths, ...group.files.map((file) => file.path)]);
    if (this.host.model.operations.conflicts({ kind: "group-settle", scope: "group", entities: [groupKey, ...allPaths] }) !== null) return;
    const overview = group.overview;
    const conflicting = mode === "settle" ? conflictingMembers(overview) : [];
    const behind = overview.hold === "behind" ? overview.holdPaths : [];
    const rows = unique([...conflicting, ...behind]).flatMap((path) => (this.host.model.vaultHas(path) ? (this.host.model.row(path) ?? []) : []));
    if (rows.length === 0) return this.report(overview.id, { picked: [], unlanded: [], wrote: 0, settled: [], gitHub: "unknown" }, open);
    const doing = { words: GROUP_BUSY_WORDS.resolve, paths: rows.map((row) => row.change.path), groupId: groupKey };
    const handle = this.host.model.operations.tryStart({
      kind: "group-settle",
      scope: "group",
      entities: [groupKey, ...allPaths, ...doing.paths],
      label: GROUP_BUSY_WORDS.resolve,
      source: "user",
      phase: "executing",
    });
    if (handle === null) return;
    const picked: string[] = [];
    const unlanded: string[] = [];
    let wrote = 0;
    let gitHub: GitHubSays = "unknown";
    let finished = false;
    try {
      for (const row of rows) {
        if (await this.host.catchUps.unsavedText(row.change.path)) return void this.host.deps.dialogs.toast(SAVE_FIRST);
      }
      if (!overview.isDraft) {
        const confirmed = await withHandleModalConfirm(
          handle,
          this.host.model.operations,
          { kind: "group-settle", scope: "group", entities: [groupKey, ...allPaths, ...doing.paths] },
          () => this.host.deps.dialogs.confirm({ title: CATCH_UP.confirm.title, description: CATCH_UP.confirm.description, confirmLabel: CATCH_UP.confirm.confirmLabel }),
          false,
        );
        if (!confirmed) return;
      }
      finished = await this.host.busy(async () => {
        for (const row of rows) {
          let chose = false;
          let conflicted = false;
          const settled = await this.host.catchUps.settleFromMain(row, { asked: true, quiet: true, groupBranch: `${GROUP_BRANCH_PREFIX}${overview.id}`, handle, picked: () => void (chose = true), conflicted: () => void (conflicted = true), landed: (took) => void (wrote++, took || unlanded.push(row.change.path)) });
          if (!settled && !conflicted) return false;
          if (chose) picked.push(row.change.path);
          handle.setLabel(GROUP_BUSY_WORDS.resolve);
        }
        handle.setLabel(GROUP_BUSY_WORDS.check);
        gitHub = await this.untilGitHubAgrees(card.doc.repo, overview.prNumber);
        return true;
      }, doing, { groupId: groupKey, handle });
    } finally {
      handle.finish();
    }
    if (finished) await this.report(overview.id, { picked, unlanded, wrote, settled: doing.paths, gitHub }, open);
  }

  private async untilGitHubAgrees(repo: string, prNumber: number): Promise<GitHubSays> {
    const { review } = this.host.deps;
    const wait = (): Promise<void> => this.host.deps.pause?.(AGREE_EVERY_MS) ?? new Promise((resume) => window.setTimeout(resume, AGREE_EVERY_MS));
    let said: GitHubSays = "unknown";
    for (let tries = 0; tries < AGREE_TRIES; tries++) {
      review.invalidateDetails?.(repo, [prNumber]);
      const asked = await review.details(repo, [prNumber]);
      const detail = asked instanceof Map ? asked.get(prNumber) : undefined;
      said = detail === undefined || detail.mergeableState === "unknown" ? "unknown" : detail.mergeableState === "dirty" || detail.behind === true ? "conflict" : "clean";
      if (said === "clean") return said;
      await wait();
    }
    return said;
  }

  private async report(id: string, outcome: SettleOutcome, open?: (path: string) => void): Promise<void> {
    await this.host.model.refresh({ fresh: true });
    const now = this.host.model.state().groups.find((card) => card.group?.id === id)?.group?.overview;
    if (!now) return;
    const { dialogs } = this.host.deps;
    const unsure = outcome.gitHub === "unknown" && outcome.wrote > 0;
    const pickedBeforeGitHubLooked = (path: string): boolean => unsure && outcome.settled.includes(path);
    const away = conflictingMembers(now).filter((path) => now.notInVault?.includes(path));
    const waiting = unique([...conflictingMembers(now), ...(now.hold === "behind" ? now.holdPaths : [])]).filter((path) => !now.notInVault?.includes(path) && !pickedBeforeGitHubLooked(path));
    if (waiting.length > 0) return dialogs.toast(groupSettleOpenWords(waiting.length));
    if (away.length > 0) return this.outside(away, open);
    const words = unsure && now.hold === null && !now.ending ? null : heldWords(now);
    if (words !== null) return dialogs.toast(words);
    if (outcome.unlanded.length > 0) return dialogs.toast(CATCH_UP_HERE.doneInReview.title, CATCH_UP_HERE.doneInReview.description);
    if (outcome.gitHub !== "clean") return outcome.wrote > 0 ? dialogs.toast(GROUP_SAVED_TITLE, GROUP_SAVED_WORDS) : undefined;
    dialogs.toast(GROUP_SETTLE_DONE_TITLE, outcome.picked.length > 0 ? groupSettleDoneWords(outcome.picked) : GROUP_CAUGHT_UP_WORDS);
  }

  private outside(away: readonly string[], open?: (path: string) => void): void {
    const { dialogs } = this.host.deps;
    const words = groupNotInVaultWords(away);
    const first = away[0];
    if (open && first !== undefined && dialogs.toastWithAction) dialogs.toastWithAction(words, undefined, STATUS_ROW_BUTTONS["open-web"], () => open(first));
    else dialogs.toast(words);
  }
}
