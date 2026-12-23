import { Budget } from "../disk/diff";
import { hasBom, stripBom, toLf } from "../disk/line-endings";
import { buildReviewRequest, mergeFile } from "../disk/structured-merge";
import { noteName } from "../mapping";
import { CATCH_UP, type CatchUpPreview, type OperationHandle, type OperationSource } from "../shared/review-flow";
import { withHandleModalConfirm } from "../status/op-wiring";
import { CATCH_UP_HERE } from "../review/words";
import { chooseBlockedWords } from "../stay/settle-choice";
import type { Dialogs, FlowDeps } from "./flow-deps";
import { gitBlobShaOfText, hashAlgorithmOfOid } from "./blob-sha";
import { failure, UNREADABLE, type Sent } from "./flow-helpers";
import { matchedBase } from "./merge-base";
import { askAboutRemoved, removedOnMain } from "./removed-on-main";
import { lineMergeConflicts, mergedWith } from "./note-merge";
import { inRepoEndings } from "./repo-endings";
import type { SyncedAll } from "./member-sync";
import type { ChangeRow, ChangesModel, Doing } from "./model";
import type { SentMemory } from "./sent-memory";

type Behind = Extract<CatchUpPreview, { kind: "behind" }>;

export interface CatchUpHost {
  readonly deps: FlowDeps;
  readonly model: ChangesModel;
  readonly memory: SentMemory;
  busy<T>(work: (handle: OperationHandle) => Promise<T>, doing: Doing, opts?: { source?: OperationSource; handle?: OperationHandle }): Promise<T>;
  alert(options: Parameters<Dialogs["alert"]>[0]): Promise<void>;
  send(row: ChangeRow, options: { toReview?: boolean; afresh?: boolean }): Promise<Sent>;
  syncMember(row: ChangeRow): Promise<Sent | SyncedAll>;
  inReviewOfSomeoneElse(row: ChangeRow): boolean;
  discard(rows: readonly ChangeRow[]): Promise<void>;
  stayOn?(): boolean;
}

export interface CatchUpAsked {
  asked?: boolean;
  picked?: () => void;
  quiet?: boolean;
  landed?: (took: boolean) => void;
  conflicted?: () => void;
  groupBranch?: string;
  source?: OperationSource;
  handle?: OperationHandle;
}

const UP_TO_DATE_TRIES = 4;
const UP_TO_DATE_EVERY_MS = 2_000;

export const SAVE_FIRST = "Save or disconnect this note first, then try Choose what to keep again.";

const refusedWords = (result: { kind?: string; message?: string } | undefined): string => (result?.kind === "unsupported" && result.message ? result.message : CATCH_UP.failedBody);

export class CatchUpFlows {
  constructor(private readonly host: CatchUpHost) {}

  private get deps(): FlowDeps {
    return this.host.deps;
  }

  preview(doc: Parameters<FlowDeps["review"]["catchUpPreview"]>[0]): Promise<CatchUpPreview | null> {
    return this.deps.review.catchUpPreview(doc);
  }

  async settleFromMain(row: ChangeRow, options: CatchUpAsked = {}): Promise<boolean> {
    const ownedHandle =
      options.handle === undefined
        ? this.host.model.operations.tryStart({
            kind: "catch-up",
            scope: "note",
            entities: [row.change.path],
            label: CATCH_UP_HERE.busy,
            source: options.source ?? "user",
            phase: "executing",
          })
        : null;
    if (options.handle === undefined && ownedHandle === null) return false;
    const handle = options.handle ?? ownedHandle!;
    const nextOptions: CatchUpAsked = { ...options, handle };
    let discarding = false;
    try {
      if (this.deps.phaseOf(row.change.path) === "live" && this.deps.settleText) {
        await this.deps.settleText(row.change.path);
      }
      if (await this.unsavedText(row.change.path)) {
        this.deps.dialogs.toast(chooseBlockedWords(this.host.stayOn?.() === true));
        return false;
      }
      const preview = await this.preview(row.doc);
      if (preview?.kind === "behind") return await this.catchUp(row, preview, nextOptions);
      if (removedOnMain(preview) && this.asksAboutRemoval(row, options)) {
        const answer = await askAboutRemoved(this.host, row, handle);
        discarding = answer === "discard";
        return answer === "kept";
      }
      const refused = preview?.kind === "unsupported" && preview.reason === "other_files" ? preview.message : undefined;
      return options.groupBranch === undefined
        ? await this.catchUpWithMain(row, nextOptions, refused)
        : await this.settleInline(row, options.groupBranch, nextOptions);
    } finally {
      ownedHandle?.finish();
      if (discarding) {
        options.handle?.finish();
        void this.host.discard([row]);
      }
    }
  }

  private asksAboutRemoval(row: ChangeRow, options: CatchUpAsked): boolean {
    return (row.entry !== null || row.theirs != null) && options.groupBranch === undefined && options.quiet !== true && options.source !== "stay" && this.host.model.groupOf(row.change.path) === undefined;
  }

  async unsavedText(path: string): Promise<boolean> {
    return this.deps.phaseOf(path) === "live" && (await this.deps.vault.hasUnsavedText(path));
  }

  async catchUpWithMain(row: ChangeRow, options: CatchUpAsked = {}, refused?: string): Promise<boolean> {
    const doing = { words: CATCH_UP_HERE.busy, paths: [row.change.path] };
    const busyOpts = { ...(options.source ? { source: options.source } : {}), ...(options.handle ? { handle: options.handle } : {}) };
    if (row.entry === null) return this.host.busy((handle) => this.catchUpVault(row, handle), doing, busyOpts);
    return this.host.busy(async () => {
      const sent = await this.host.send(row, { afresh: true });
      if ("held" in sent) return false;
      if (!sent.ok) {
        await this.host.alert({ title: CATCH_UP_HERE.failed, description: sent.message });
        return false;
      }
      this.host.model.resolved(row.change.path, { ...(sent.commit === undefined ? {} : { head: sent.commit }), ...(sent.expectMain === null ? {} : { mainBlob: sent.expectMain }) });
      this.deps.conflictResolved?.(row.change.path, sent.commit, { clear: true });
      if (refused !== undefined) {
        await this.host.alert({ title: CATCH_UP_HERE.failed, description: refused });
        return true;
      }
      const said = sent.inVault === false ? CATCH_UP_HERE.doneInReview : CATCH_UP_HERE.done;
      this.deps.dialogs.toast(said.title, said.description);
      return true;
    }, doing, busyOpts);
  }

  private async catchUpVault(row: ChangeRow, handle?: OperationHandle): Promise<boolean> {
    const mine = await this.deps.readText(row.change.path);
    const main = await this.deps.gitFile(row.doc);
    if (mine === null || main.kind !== "file") {
      await this.host.alert({ title: CATCH_UP_HERE.failed, description: main.kind === "absent" ? `${noteName(row.change.path)} is no longer on GitHub, so there is nothing to catch up with.` : UNREADABLE(noteName(row.change.path)) });
      return false;
    }
    const merged = await mergedWith(this.deps, row, mine, main.text, undefined, "github", handle);
    if (merged === null) return false;
    if (!(await this.host.memory.writeAndRemember(row.change.path, mine, merged, null, main.sha))) {
      this.deps.dialogs.toast(CATCH_UP_HERE.leftAsWas.title, CATCH_UP_HERE.leftAsWas.description);
      return false;
    }
    this.host.model.offerChoice(row.change.path, null);
    this.deps.conflictResolved?.(row.change.path, undefined, { clear: true });
    this.deps.dialogs.toast(CATCH_UP_HERE.done.title, CATCH_UP_HERE.done.description);
    return true;
  }

  async mergeWouldConflict(row: ChangeRow, preview: Behind): Promise<boolean | null> {
    const mine = await this.deps.readText(row.change.path);
    const theirs = await this.deps.gitBlob(row.doc, preview.mainBlob);
    const base = await matchedBase(row.change.base, (sha) => this.deps.gitBlob(row.doc, sha), () => this.deps.baseText(row.change.path));
    if (mine === null || theirs === null || base === null) return null;
    return lineMergeConflicts({ path: row.change.path, mine, theirs, base }, this.deps.budget?.());
  }

  async conflictPlaces(row: ChangeRow, preview: Behind): Promise<number | null> {
    const ours = (await this.deps.review.status(row.doc))?.reviewBranch;
    const seen = ours ? await this.deps.review.mergePreview(row.doc, ours, preview.base) : null;
    const mine = await this.deps.readText(row.change.path);
    if (!seen || !seen.ok || mine === null) return null;
    const body = seen.body as { baseSource: string; theirsSource: string };
    return mergeFile(row.change.path, stripBom(toLf(body.baseSource)), stripBom(toLf(mine)), stripBom(toLf(body.theirsSource)), this.deps.budget?.() ?? new Budget(400)).conflicts;
  }

  async catchUp(row: ChangeRow, preview: Behind, options: CatchUpAsked = {}): Promise<boolean> {
    if (preview.submitted && !options.asked) {
      const confirmed = await withHandleModalConfirm(
        options.handle,
        this.host.model.operations,
        { kind: "catch-up", scope: "note", entities: [row.change.path] },
        () => this.deps.dialogs.confirm({ title: CATCH_UP.confirm.title, description: CATCH_UP.confirm.description, confirmLabel: CATCH_UP.confirm.confirmLabel }),
        false,
      );
      if (!confirmed) return false;
    }
    const busyOpts = { ...(options.source ? { source: options.source } : {}), ...(options.handle ? { handle: options.handle } : {}) };
    return this.host.busy(async (handle) => {
      const sent = await this.host.send(row, { toReview: true, afresh: true });
      if ("held" in sent) return false;
      if (!sent.ok) {
        await this.host.alert({ title: CATCH_UP_HERE.failed, description: sent.message });
        return false;
      }
      const mine = (await this.deps.readText(row.change.path)) ?? "";
      const merged = preview.merge === "clean" ? await this.commitClean(row, preview, mine, options, handle) : await this.commitChosen(row, preview, mine, options.picked, handle);
      if (merged === null) return false;
      return this.land(row, preview.mainBlob, mine, merged, options);
    }, { words: CATCH_UP_HERE.busy, paths: [row.change.path] }, busyOpts);
  }

  private async land(row: ChangeRow, mainBlob: string, mine: string, merged: { text: string; summary: string; commit?: string }, options: CatchUpAsked): Promise<boolean> {
    const live = this.deps.phaseOf(row.change.path) === "live";
    const algo = hashAlgorithmOfOid(mainBlob);
    const resolvedSha = gitBlobShaOfText(merged.text, algo);
    let took: boolean;
    let preSha: string | undefined;
    if (live) {
      const now = await this.deps.readText(row.change.path);
      if (now !== null) preSha = gitBlobShaOfText(stripBom(toLf(now)), algo);
      if (now !== null && stripBom(toLf(now)) === stripBom(toLf(merged.text))) {
        await this.host.memory.remember(row.change.path, merged.text, undefined, now, merged.commit);
      }
      this.host.model.rebased(row.change.path, mainBlob);
      took = true;
    } else {
      took = await this.host.memory.writeAndRemember(row.change.path, mine, merged.text, merged.text, mainBlob, undefined, merged.commit);
      preSha = resolvedSha;
    }
    this.host.model.resolved(row.change.path, { ...(merged.commit === undefined ? {} : { head: merged.commit }), mainBlob });
    if (took) this.deps.conflictResolved?.(row.change.path, merged.commit, { mainBlob, resolvedSha, ...(preSha !== undefined ? { preSha } : {}), resolvedText: merged.text });
    options.landed?.(took);
    if (!options.quiet) {
      const said = took ? CATCH_UP_HERE.done : CATCH_UP_HERE.doneInReview;
      this.deps.dialogs.toast(said.title, [merged.summary, said.description].filter(Boolean).join(" "));
    }
    return true;
  }

  private async settleInline(row: ChangeRow, groupBranch: string, options: CatchUpAsked): Promise<boolean> {
    const doing = { words: CATCH_UP_HERE.busy, paths: [row.change.path] };
    const busyOpts = { ...(options.source ? { source: options.source } : {}), ...(options.handle ? { handle: options.handle } : {}) };
    return this.host.busy(async (handle) => {
      const main = await this.deps.gitFile(row.doc);
      if ((await this.deps.readText(row.change.path)) === null || main.kind !== "file") {
        await this.host.alert({ title: CATCH_UP_HERE.failed, description: main.kind === "absent" ? `${noteName(row.change.path)} is no longer on GitHub, so there is nothing to catch up with.` : UNREADABLE(noteName(row.change.path)) });
        return false;
      }
      type Answer = { kind?: string; message?: string; base?: string; source?: string; commitSha?: string; changes?: { summary: string } };
      const sent = await this.host.syncMember(row);
      if ("held" in sent) return false;
      if (!sent.ok) {
        await this.host.alert({ title: CATCH_UP_HERE.failed, description: sent.message });
        return false;
      }
      const mine = (await this.deps.readText(row.change.path)) ?? "";
      let done = await this.deps.review.catchUp(row.doc, null, groupBranch);
      let result = done.ok ? (done.body.result as Answer | undefined) : undefined;
      for (let again = 1; again < UP_TO_DATE_TRIES && result?.kind === "up_to_date"; again++) {
        await (this.deps.pause?.(UP_TO_DATE_EVERY_MS) ?? new Promise((resume) => window.setTimeout(resume, UP_TO_DATE_EVERY_MS)));
        done = await this.deps.review.catchUp(row.doc, null, groupBranch);
        result = done.ok ? (done.body.result as Answer | undefined) : undefined;
      }
      if (!done.ok || !result) {
        await this.host.alert({ title: CATCH_UP_HERE.failed, description: done.ok ? CATCH_UP.failedBody : failure(done, CATCH_UP.failedBody) });
        return false;
      }
      if (result.kind === "up_to_date") return true;
      if (result.kind === "caught_up" && result.source !== undefined) {
        const commit = typeof result.commitSha === "string" && result.commitSha !== "" ? result.commitSha : undefined;
        return this.land(row, main.sha, mine, { text: result.source, summary: result.changes?.summary ?? "", ...(commit ? { commit } : {}) }, options);
      }
      if (result.kind === "conflicts" && typeof result.base === "string") {
        const merged = await this.commitChosen(row, { base: result.base }, mine, options.picked, handle);
        return merged === null ? false : this.land(row, main.sha, mine, merged, options);
      }
      await this.host.alert({ title: CATCH_UP_HERE.failed, description: refusedWords(result) });
      return false;
    }, doing, busyOpts);
  }

  private async commitClean(row: ChangeRow, preview: Behind, mine: string, options: CatchUpAsked, handle?: OperationHandle): Promise<{ text: string; summary: string; commit?: string } | null> {
    const done = await this.deps.review.catchUp(row.doc, preview.mainBlob);
    const result = done.ok ? (done.body.result as { kind?: string; message?: string; base?: string; source?: string; commitSha?: string; changes?: { summary: string } } | undefined) : undefined;
    if (result?.kind === "conflicts") {
      if (options.conflicted) {
        options.conflicted();
        return null;
      }
      return this.commitChosen(row, { base: typeof result.base === "string" && result.base !== "" ? result.base : preview.base }, mine, options.picked, handle);
    }
    if (!done.ok || !result || result.kind !== "caught_up" || result.source === undefined) {
      await this.host.alert({ title: result?.kind === "main_moved" ? CATCH_UP.toastMoved.title : CATCH_UP_HERE.failed, description: result?.kind === "main_moved" ? CATCH_UP.toastMoved.description : done.ok ? refusedWords(result) : failure(done, CATCH_UP.failedBody) });
      return null;
    }
    const commit = typeof result.commitSha === "string" && result.commitSha !== "" ? result.commitSha : undefined;
    return { text: result.source, summary: result.changes?.summary ?? "", ...(commit ? { commit } : {}) };
  }

  private async commitChosen(row: ChangeRow, preview: Pick<Behind, "base">, mine: string, picked?: () => void, handle?: OperationHandle): Promise<{ text: string; summary: string; commit?: string } | null> {
    const review = await this.deps.review.status(row.doc);
    const ours = review?.reviewBranch;
    const seen = ours ? await this.deps.review.mergePreview(row.doc, ours, preview.base) : null;
    if (!ours || !seen || !seen.ok) {
      await this.host.alert({ title: CATCH_UP_HERE.failed, description: seen && !seen.ok ? failure(seen, CATCH_UP.failedBody) : CATCH_UP.failedBody });
      return null;
    }
    const body = seen.body as { baseSource: string; theirsSource: string; oursTipSha: string; theirsTipSha: string };
    const merged = mergeFile(row.change.path, stripBom(toLf(body.baseSource)), stripBom(toLf(mine)), stripBom(toLf(body.theirsSource)), this.deps.budget?.() ?? new Budget(400));
    const chosen = await withHandleModalConfirm(
      handle,
      this.host.model.operations,
      { kind: "choose", scope: "note", entities: [row.change.path] },
      () => this.deps.chooseWhatToKeep(buildReviewRequest(row.change.path, merged.review, { other: "github", signal: new AbortController().signal })),
      null,
    );
    if (chosen === null) return null;
    picked?.();
    const styled = inRepoEndings(chosen, body.theirsSource);
    const resolvedSource = styled !== "" && hasBom(mine) && !hasBom(styled) ? `\uFEFF${styled}` : styled;
    const forget = this.deps.chose?.(row.doc, mine, resolvedSource);
    let resolved: Awaited<ReturnType<FlowDeps["review"]["resolveMerge"]>> | undefined;
    try {
      resolved = await this.deps.review.resolveMerge(row.doc, { ours, theirs: preview.base, oursTipSha: body.oursTipSha, theirsTipSha: body.theirsTipSha, resolvedSource });
    } finally {
      if (!resolved?.ok) forget?.();
    }
    if (!resolved.ok) {
      await this.host.alert({ title: CATCH_UP_HERE.failed, description: failure(resolved, CATCH_UP.failedBody) });
      return null;
    }
    const rawCommit = (resolved.body as { mergeCommitSha?: unknown } | null)?.mergeCommitSha;
    const commit = typeof rawCommit === "string" && rawCommit !== "" ? rawCommit : undefined;
    return { text: resolvedSource, summary: "", ...(commit ? { commit } : {}) };
  }
}
