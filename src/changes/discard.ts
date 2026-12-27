import { STATUS_BRING_BACK } from "../shared/review-flow";
import { FILES_PER_BATCH } from "./copy-in";
import { isOwnDraft, teammateReview } from "./batch-reviews";
import { gitBlobShaOfText, hashAlgorithmOfOid } from "./blob-sha";
import { stripBom, toLf } from "../disk/line-endings";
import { CasePathIndex, type DocumentRef, noteName } from "../mapping";
import { isLostAnswerResult, reviewIsOpen, type StepResult } from "../review/review-api";
import { discardAsk, type DiscardCounts, type DiscardResult, type DiscardWorld, discardedWords, DISCARD, discardTitle, type LeftAlone, nothingToDiscard, type SkipReason } from "./discard-words";
import type { Dialogs, FlowDeps } from "./flow-deps";
import type { ChangeRow, ChangesModel, Doing as BusyDoing } from "./model";
import { isRoomed } from "./roomed";
import { inTheirReview, isAnotherAuthor } from "./review-owner";
import type { ReviewKey } from "./review-key";
import type { SentMemory } from "./sent-memory";
import { withModalConfirm } from "../status/op-wiring";

interface DiscardAbandonOptions {
  expectHeadSha?: string;
  onlyIfLastCommitMine?: boolean;
}

export interface DiscardHost {
  readonly deps: FlowDeps;
  readonly model: ChangesModel;
  readonly memory: SentMemory;
  busy<T>(work: () => Promise<T>, doing: BusyDoing): Promise<T>;
  alert(options: Parameters<Dialogs["alert"]>[0]): Promise<void>;
  readReviews(files: readonly ChangeRow[]): Promise<ChangeRow[]>;
  readReviewsFromMap(files: readonly ChangeRow[]): Promise<ChangeRow[]>;
  closeReviews(rows: readonly ChangeRow[], step?: string, expectPr?: number | null, options?: DiscardAbandonOptions): Promise<{ closed: ChangeRow[]; failed: { row: ChangeRow; result: Extract<StepResult, { ok: false }> } | null }>;
  suppressLocalDelete?<T>(path: string, run: () => Promise<T>, trashed: (result: T) => boolean): Promise<T>;
  stayOn?(): boolean;
}

interface DiscardExpect {
  prNumber: number | null;
  headSha: string | null;
  warnedOthers: readonly string[];
  otherNames: readonly string[];
}

type Plan = Doing | { kind: "skip"; row: ChangeRow; why: SkipReason };
type StillOpen = { why: "review" | "reviewChanged" | "reviewUnsure"; pr: number; elsewhere: boolean; grouped: boolean; keptLocal?: true };
type Doing =
  | { kind: "restore"; row: ChangeRow; original: DocumentRef; mine: string; roomed: boolean; expect: DiscardExpect }
  | { kind: "recreate"; row: ChangeRow; original: DocumentRef; roomed: boolean; expect: DiscardExpect }
  | { kind: "trash"; row: ChangeRow; original: DocumentRef; mine: string; roomed: boolean; expect: DiscardExpect }
  | { kind: "rename"; row: ChangeRow; original: DocumentRef; mine: string; roomed: boolean; expect: DiscardExpect };

export function discardFiles(asked: readonly ChangeRow[]): ChangeRow[] {
  const seen = new Set<string>();
  const out: ChangeRow[] = [];
  for (const row of asked) {
    for (const file of row.group ? row.group.members : [row]) {
      if (seen.has(file.change.path)) continue;
      seen.add(file.change.path);
      out.push(file);
    }
  }
  return out;
}

const reviewed = (row: ChangeRow): boolean => row.entry !== null || row.review?.reviewBranch != null;
const withName = (plan: Plan): string => noteName(plan.row.change.path);
const CLOSE_RETRY_WAITS_MS: readonly number[] = [5_000, 15_000, 60_000, 120_000, 300_000];
const BUSY_DEFER_MS = 2_000;

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const id = window.setTimeout(fn, ms);
  return () => window.clearTimeout(id);
};

const isTransientCloseFailure = (result: Extract<StepResult, { ok: false }>): boolean =>
  result.code !== "review_changed" && (result.status === 0 || result.status === 429 || result.status >= 500);

const prHeadShaOf = (headSha: string | undefined): string | null =>
  typeof headSha === "string" && headSha !== "" ? headSha : null;

interface CloseRetryTask {
  row: ChangeRow;
  own: number;
  kind: Doing["kind"];
  expectedSha: string | null;
  abandonOptions?: DiscardAbandonOptions;
  place: string;
  attempt: number;
  retryAfterMs?: number | undefined;
}

export class Discard {
  private readonly closeRetries = new Map<string, { cancel: () => void; token: number }>();
  private retryToken = 0;

  constructor(private readonly host: DiscardHost) {}

  async run(asked: readonly ChangeRow[], options?: { excludedOpen?: boolean; bringBack?: boolean }): Promise<void> {
    const { deps, model } = this.host;
    const files = discardFiles(asked);
    const paths = files.map((file) => file.change.path);
    if (model.operations.conflicts({ kind: "discard", scope: paths.length > 0 ? "note" : "repo", entities: paths }) !== null) return;
    if (files.length === 0) {
      const said = nothingToDiscard(model.state().phase, model.state().limitedBy ?? "github");
      return deps.dialogs.toast(said.title, said.description);
    }
    const rows = await this.host.readReviewsFromMap(files);
    const plans = await Promise.all(rows.map((row) => this.plan(row)));
    const left: LeftAlone[] = plans.flatMap((plan) => (plan.kind === "skip" ? [{ name: withName(plan), why: plan.why }] : []));
    const todo = plans.filter((plan): plan is Doing => plan.kind !== "skip");
    const world: DiscardWorld = { deletesForGood: deps.deletesForGood(), stayConnected: this.host.stayOn?.() !== false };
    if (todo.length === 0) return this.say(this.result(left), world);
    const place = model.placeNow();
    const todoPaths = todo.map((plan) => plan.row.change.path);
    const ok = (options?.bringBack === true && todo.every((plan) => plan.kind === "recreate")) || (await withModalConfirm(
      model.operations,
      { kind: "discard", scope: "note", entities: todoPaths },
      () =>
        deps.dialogs.confirm({
          title: discardTitle(todo.length, noteName(todo[0]!.row.change.path)),
          ...discardAsk(this.count(todo), world, left, options?.excludedOpen),
          confirmLabel: DISCARD.confirm,
          destructive: true,
        }),
      false,
    ));
    if (!ok) return;
    const result = await this.host.busy(() => this.carryOut(plans, place), { words: DISCARD.busy, paths: todoPaths });
    if (options?.bringBack !== true) return this.say(result, world);
    const name = noteName(todoPaths[0]!);
    if (result.broughtBack === 0) return this.host.alert({ ...discardedWords(result, world), title: STATUS_BRING_BACK.failed(name) });
    if (result.skipped.length > 0) return this.host.alert({ ...discardedWords(result, world), title: STATUS_BRING_BACK.done(name) });
    deps.dialogs.toast(STATUS_BRING_BACK.done(name));
  }

  private async say(result: DiscardResult, world: DiscardWorld): Promise<void> {
    const said = discardedWords(result, world);
    if (result.skipped.length > 0) await this.host.alert(said);
    else this.host.deps.dialogs.toast(said.title, said.description);
  }

  private result(skipped: readonly LeftAlone[]): DiscardResult {
    return { restored: 0, trashed: 0, broughtBack: 0, reviewsClosed: 0, skipped: [...skipped] };
  }

  private isLockedDeleted(path: string): boolean {
    const { deps } = this.host;
    return deps.isRemoteDeleted?.(path) === true || (deps.phaseOf(path) === "locked" && deps.statusOf?.(path)?.why === "deleted");
  }

  private async allowed(path: string): Promise<SkipReason | null> {
    const { deps } = this.host;
    const phase = deps.phaseOf(path);
    if (phase === "joining") return "connecting";
    const lockedDeleted = this.isLockedDeleted(path);
    if (phase === "blocked" || (phase === "locked" && !lockedDeleted)) return "stuck";
    return !lockedDeleted && (await deps.vault.hasUnsavedText(path)) ? "held" : null;
  }

  private collidesCase(target: string, excludeFrom?: string): boolean {
    const { deps, model } = this.host;
    if (deps.vault.collidesCase) return deps.vault.collidesCase(target, excludeFrom);
    const files = model.vault()?.files.keys();
    return files !== undefined && CasePathIndex.fromPaths(files, deps.vault.loadedEntries?.()).collision(target, excludeFrom) !== null;
  }

  private inTheirs(row: ChangeRow): boolean {
    return inTheirReview(this.host.model.groupOf(row.change.path) ?? row, this.host.deps.viewerLogin());
  }

  theirs(row: ChangeRow): boolean {
    const { deps, model } = this.host;
    const { path } = row.change;
    if (!this.inTheirs(row)) return false;
    return row.unchanged === true || model.groupOf(path) !== undefined || (!this.isLockedDeleted(path) && isRoomed(deps, path));
  }

  private snapshotFor(row: ChangeRow): DiscardExpect {
    const grouped = this.host.model.groupOf(row.change.path) !== undefined;
    if (grouped || !reviewed(row)) return { prNumber: null, headSha: null, warnedOthers: [], otherNames: [] };
    const prNumber = row.entry?.prNumber ?? (row.review?.pr && row.review.pr.number > 0 ? row.review.pr.number : null);
    const branch = row.review?.reviewBranch ?? null;
    const snap = this.host.model.draftReviewSnapshot(row.change.path, prNumber, branch);
    const rowHeadSha = typeof row.review?.pr?.headSha === "string" && row.review.pr.headSha !== "" ? row.review.pr.headSha : null;
    return { prNumber: prNumber !== null && prNumber > 0 ? prNumber : null, headSha: rowHeadSha ?? snap.headSha, warnedOthers: snap.otherLogins, otherNames: snap.otherNames };
  }

  private async plan(asked: ChangeRow): Promise<Plan> {
    const { deps } = this.host;
    const row = this.inTheirs(asked) ? { ...asked, entry: null, review: null } : asked;
    const { change } = row;
    const original = change.kind === "renamed" && change.from ? deps.documentFor(change.from) : row.doc;
    if (!original) return { kind: "skip", row, why: "unmapped" };
    if (row.unread) return { kind: "skip", row, why: "unchecked" };
    if (this.theirs(asked)) return { kind: "skip", row, why: "theirs" };
    const lockedDeleted = this.isLockedDeleted(change.path);
    const roomed = lockedDeleted ? false : isRoomed(deps, change.path);
    if (roomed && this.host.model.offline()) return { kind: "skip", row, why: "unreachable" };
    const expect = lockedDeleted ? { prNumber: null, headSha: null, warnedOthers: [], otherNames: [] } : this.snapshotFor(row);
    if (change.kind === "deleted") {
      if (deps.vault.exists(change.path) || this.collidesCase(change.path)) return { kind: "skip", row, why: "exists" };
      return { kind: "recreate", row, original, roomed, expect };
    }
    const why = await this.allowed(change.path);
    if (why !== null) return { kind: "skip", row, why };
    const mine = await deps.readText(change.path);
    if (mine === null) return { kind: "skip", row, why: "gone" };
    if (lockedDeleted) {
      return { kind: "trash", row, original, mine, roomed: false, expect };
    }
    switch (change.kind) {
      case "new":
        return { kind: "trash", row, original, mine, roomed, expect };
      case "renamed": {
        const back = change.from!;
        if (deps.vault.exists(back) || this.collidesCase(back, change.path)) return { kind: "skip", row, why: "exists" };
        return { kind: "rename", row, original, mine, roomed, expect };
      }
      default:
        return { kind: "restore", row, original, mine, roomed, expect };
    }
  }

  private count(plans: readonly Doing[]): DiscardCounts {
    const rows = plans.map((plan) => plan.row);
    const roomedPlans = plans.filter((plan) => plan.roomed);
    const of = (kind: ChangeRow["change"]["kind"]): number => rows.filter((row) => row.change.kind === kind).length;
    const indexByKey = new Map<string, number>();
    const teammateNames: string[] = [];
    let teammateNotes = 0;
    for (const plan of plans) {
      if (plan.expect.otherNames.length === 0) continue;
      teammateNotes += 1;
      for (let i = 0; i < plan.expect.otherNames.length; i += 1) {
        const shown = plan.expect.otherNames[i]!;
        const key = (plan.expect.warnedOthers[i] ?? shown).toLowerCase();
        const at = indexByKey.get(key);
        if (at === undefined) {
          indexByKey.set(key, teammateNames.length);
          teammateNames.push(shown);
        } else if (teammateNames[at]!.toLowerCase() === key && shown.toLowerCase() !== key) {
          teammateNames[at] = shown;
        }
      }
    }
    return {
      edited: of("edited"),
      renamed: of("renamed"),
      added: of("new"),
      addedReviewed: rows.filter((row) => row.change.kind === "new" && reviewed(row)).length,
      deleted: of("deleted"),
      reviews: rows.filter(reviewed).length,
      roomed: roomedPlans.length,
      roomedNew: roomedPlans.filter((plan) => plan.row.change.kind === "new").length,
      others: roomedPlans.reduce((sum, plan) => sum + this.host.deps.othersHere(plan.row.change.path), 0),
      grouped: rows.filter((row) => this.host.model.groupOf(row.change.path) !== undefined).length,
      ...(teammateNames.length > 0 ? { teammateNames, teammateNotes } : {}),
    };
  }

  private async prefetch(plans: readonly Plan[]): Promise<Map<string, { text: string; sha: string }>> {
    const { deps, model } = this.host;
    const found = new Map<string, { text: string; sha: string }>();
    const commit = model.copyOptions().commit;
    if (!deps.gitBlobs || commit === null || commit === undefined) return found;
    const states = model.vault();
    const wanted = plans.flatMap((plan) => {
      if (plan.kind === "skip" || plan.kind === "trash" || plan.kind === "recreate") return [];
      const sha = plan.row.change.kind === "renamed" ? states?.files.get(plan.row.change.from ?? "")?.repoSha : plan.row.change.repoSha;
      return sha ? [{ sha, path: plan.original.path, repo: plan.original.repo }] : [];
    });
    for (let at = 0; at < wanted.length; at += FILES_PER_BATCH) {
      const run = wanted.slice(at, at + FILES_PER_BATCH);
      const answer = await deps.gitBlobs(run[0]!.repo, commit, run.map(({ sha, path }) => ({ sha, path })));
      if (answer.kind !== "answered") break;
      for (const { sha, path } of run) {
        const read = answer.files.get(sha);
        if (read?.kind === "text") found.set(path, { text: read.text, sha });
      }
    }
    return found;
  }

  private async carryOut(plans: readonly Plan[], place: string): Promise<DiscardResult> {
    this.prefetched = await this.prefetch(plans);
    const result = this.result(plans.flatMap((plan) => (plan.kind === "skip" ? [{ name: withName(plan), why: plan.why }] : [])));
    for (const plan of plans) {
      if (plan.kind === "skip") continue;
      const why = this.host.model.placeNow() !== place ? "place" : await this.one(plan, result, place);
      if (why !== null) result.skipped.push(typeof why === "string" ? { name: withName(plan), why } : { name: withName(plan), ...why });
    }
    return result;
  }

  private prefetched = new Map<string, { text: string; sha: string }>();

  private cancelCloseRetry(path: string): void {
    const existing = this.closeRetries.get(path);
    if (!existing) return;
    existing.cancel();
    this.closeRetries.delete(path);
  }

  private scheduleCloseRetry(task: CloseRetryTask): void {
    const path = task.row.change.path;
    this.cancelCloseRetry(path);
    const baseWait = CLOSE_RETRY_WAITS_MS[Math.min(task.attempt, CLOSE_RETRY_WAITS_MS.length - 1)]!;
    const retryAfter = typeof task.retryAfterMs === "number" && Number.isFinite(task.retryAfterMs) && task.retryAfterMs > 0 ? task.retryAfterMs : 0;
    const delayMs = Math.max(baseWait, retryAfter);
    const token = ++this.retryToken;
    const schedule = this.host.deps.scheduleTimer ?? defaultSchedule;
    const cancel = schedule(() => {
      void this.runCloseRetry(task, token);
    }, delayMs);
    this.closeRetries.set(path, { cancel, token });
  }

  private async runCloseRetry(task: CloseRetryTask, token: number): Promise<void> {
    const path = task.row.change.path;
    if (this.closeRetries.get(path)?.token !== token) return;
    this.closeRetries.delete(path);
    const { deps, model } = this.host;
    if (model.placeNow() !== task.place || model.state().phase === "signed-out") return;
    if (model.operations.conflicts({ kind: "stop-review", scope: "note", entities: [path] }) !== null) {
      this.scheduleCloseRetry({ ...task, retryAfterMs: BUSY_DEFER_MS });
      return;
    }
    try {
      if (task.kind === "restore") {
        const current = await deps.readText(path);
        if (current === null || (task.expectedSha !== null && gitBlobShaOfText(current, hashAlgorithmOfOid(task.expectedSha)) !== task.expectedSha)) return;
      } else if (task.kind === "trash" || task.kind === "rename") {
        if (deps.vault.exists(path)) return;
      }
      if (model.placeNow() !== task.place) return;
      const { failed } = await this.host.closeReviews([task.row], undefined, task.own, task.abandonOptions);
      if (!failed || failed.result.status === 404) {
        if (failed?.result.status === 404) {
          model.learn(path, { reviewBranch: null, pr: null });
          model.clearInFlightPath(path, task.row.review?.reviewBranch ?? null, task.own);
          model.change({ kind: "gone", prNumbers: [task.own], paths: [task.row.doc.path], groupIds: [] });
        }
        if (task.kind === "trash" || task.kind === "rename") {
          model.settledDelete(path);
          model.clearLocallyDeleted(path);
          this.host.deps.clearRemoteDeleted?.(path);
        }
        this.forget(path);
        void model.refresh({ fresh: true });
        return;
      }
      if (isTransientCloseFailure(failed.result) && task.attempt + 1 < CLOSE_RETRY_WAITS_MS.length) {
        this.scheduleCloseRetry({ ...task, attempt: task.attempt + 1, retryAfterMs: failed.result.retryAfterMs });
      }
    } catch {
      if (task.attempt + 1 < CLOSE_RETRY_WAITS_MS.length) {
        this.scheduleCloseRetry({ ...task, attempt: task.attempt + 1, retryAfterMs: undefined });
      }
    }
  }

  private async mainText(doc: DocumentRef): Promise<{ text: string; sha: string } | SkipReason> {
    const given = this.prefetched.get(doc.path);
    if (given) return given;
    const main = await this.host.deps.gitFile(doc);
    if (main.kind === "unreadable") return "unreadable";
    if (main.kind === "absent") return "absent";
    return { text: main.text, sha: main.sha };
  }

  private async one(plan: Doing, result: DiscardResult, place: string): Promise<SkipReason | StillOpen | null> {
    const { deps } = this.host;
    const { row, original } = plan;
    const { change } = row;
    this.cancelCloseRetry(change.path);
    let github: { text: string; sha: string } | null = null;
    if (plan.kind !== "trash") {
      const main = await this.mainText(original);
      if (typeof main === "string") return main;
      github = main;
    }
    const now = await deps.readText(change.path);
    if (plan.kind === "recreate" ? now !== null : now === null) return plan.kind === "recreate" ? "exists" : "gone";
    if (plan.kind === "recreate" && this.collidesCase(change.path)) return "exists";
    if (plan.kind === "rename" && (deps.vault.exists(change.from!) || this.collidesCase(change.from!, change.path))) return "exists";
    if (plan.kind !== "recreate") {
      if (toLf(now ?? "") !== toLf(plan.mine)) return "changed";
      const why = await this.allowed(change.path);
      if (why !== null) return why;
    }
    const lockedDeleted = this.isLockedDeleted(change.path);
    const roomed = lockedDeleted ? false : plan.roomed || isRoomed(deps, change.path);
    let own: number | null = lockedDeleted ? null : (row.entry?.prNumber ?? null);
    let headSha: string | null = plan.expect.headSha;
    if (own !== null && own > 0) {
      const checked = await this.checkOwn(row, plan.expect);
      if (typeof checked === "string" || "why" in checked) return checked;
      own = checked.pr;
      headSha = headSha ?? checked.headSha;
    }
    const grouped = this.host.model.groupOf(change.path) !== undefined;
    const makeAbandonOptions = (sha: string | null): DiscardAbandonOptions | undefined => {
      if (grouped) return undefined;
      const opts: DiscardAbandonOptions = {
        ...(sha !== null ? { expectHeadSha: sha } : {}),
        ...(plan.expect.warnedOthers.length === 0 ? { onlyIfLastCommitMine: true } : {}),
      };
      return opts.expectHeadSha !== undefined || opts.onlyIfLastCommitMine === true ? opts : undefined;
    };
    if (roomed && own === null) {
      const whose = await this.whose(row, plan.expect);
      if (typeof whose === "object") {
        if ("why" in whose) return whose;
        own = whose.pr;
        headSha = headSha ?? whose.headSha;
      } else if (whose !== "none" && whose !== "draft") return whose;
      else {
        const live = deps.phaseOf(change.path) === "live";
        const { failed } = await this.host.closeReviews([row], undefined, null, makeAbandonOptions(headSha));
        if (failed) {
          if (failed.result.code === "review_changed") return { why: "reviewChanged", pr: 0, elsewhere: false, grouped: false, keptLocal: true };
          return "notReset";
        }
        const refused = (await this.write(plan, github, result, false)).skip;
        if ((refused === "changed" || refused === "held") && plan.kind === "restore" && live) {
          result.restored++;
          return "keptTyping";
        }
        return refused;
      }
    }
    const abandonOptions = makeAbandonOptions(headSha);
    const preCache = own !== null ? this.host.model.cacheEntry(change.path) : null;
    const preDraft = own !== null ? this.host.model.draftFor(change.path) : null;
    const closingDiscard = own !== null && (plan.kind === "trash" || plan.kind === "rename");
    if (closingDiscard) this.host.model.noteDiscarding(change.path, true);
    try {
      const done = await this.write(plan, github, result, own !== null);
      if (done.skip !== null) return done.skip;
      if (own !== null) {
        const { failed } = await this.host.closeReviews([row], undefined, own > 0 ? own : undefined, abandonOptions);
        if (!failed) {
          if (plan.kind === "trash" || plan.kind === "rename") {
            this.host.model.settledDelete(change.path);
            this.host.deps.clearRemoteDeleted?.(change.path);
          }
          this.forget(change.path);
          result.reviewsClosed++;
          return null;
        }
        const changed = failed.result.code === "review_changed";
        if (plan.kind === "restore") {
          const diskSha = done.diskSha ?? github!.sha;
          const draftSha = preDraft?.blob ?? preCache?.sent ?? gitBlobShaOfText(toLf(plan.mine), this.host.model.hashAlgorithm?.() ?? "sha1");
          const sentTo = (preCache?.sentTo ?? (own > 0 ? (grouped ? `group:${own}` : `pr:${own}`) : null)) as ReviewKey | null;
          this.host.model.learnSent(change.path, draftSha, sentTo, { agreed: diskSha });
          this.host.deps.restored?.(change.path);
        } else if (plan.kind === "trash" || plan.kind === "rename") {
          this.host.model.noteOfflineOrStayOffDelete(change.path);
        }
        if (!grouped && own > 0 && isTransientCloseFailure(failed.result)) {
          this.scheduleCloseRetry({
            row,
            own,
            kind: plan.kind,
            expectedSha: plan.kind === "restore" ? (done.diskSha ?? github!.sha) : null,
            ...(abandonOptions ? { abandonOptions } : {}),
            place,
            attempt: 0,
            retryAfterMs: failed.result.retryAfterMs,
          });
        }
        return {
          why: isLostAnswerResult(failed.result) ? "reviewUnsure" : changed ? "reviewChanged" : "review",
          pr: own,
          elsewhere: plan.kind === "trash" || plan.kind === "rename",
          grouped,
        };
      }
      return null;
    } finally {
      if (closingDiscard) this.host.model.noteDiscarding(change.path, false);
    }
  }

  private checkExpected(expect: DiscardExpect, prNum: number | null, prHeadSha: string | null): StillOpen | null {
    if (expect.prNumber !== null && expect.prNumber > 0 && prNum !== null && prNum !== expect.prNumber) {
      return { why: "reviewChanged", pr: prNum, elsewhere: false, grouped: false, keptLocal: true };
    }
    if (expect.headSha !== null && prHeadSha !== null && prHeadSha.toLowerCase() !== expect.headSha.toLowerCase()) {
      return { why: "reviewChanged", pr: prNum ?? expect.prNumber ?? 0, elsewhere: false, grouped: false, keptLocal: true };
    }
    return null;
  }

  private async checkOwn(row: ChangeRow, expect: DiscardExpect): Promise<{ pr: number | null; headSha: string | null } | SkipReason | StillOpen> {
    const { deps } = this.host;
    const status = await deps.review.status(row.doc);
    if (status === null) return "unchecked";
    if (!reviewIsOpen(status)) return { pr: null, headSha: null };
    const author = status.pr?.authorLogin;
    if (status.pr && author != null && isAnotherAuthor(author, deps.viewerLogin())) return "theirs";
    const prNum = status.pr && status.pr.number > 0 ? status.pr.number : null;
    const prHeadSha = prHeadShaOf(status.pr?.headSha);
    const changed = this.checkExpected(expect, prNum, prHeadSha);
    if (changed !== null) return changed;
    return { pr: prNum, headSha: prHeadSha };
  }

  private async whose(row: ChangeRow, expect: DiscardExpect): Promise<{ pr: number; headSha: string | null } | "draft" | "none" | SkipReason | StillOpen> {
    const { deps } = this.host;
    if (row.theirs) return "theirs";
    const status = await deps.review.status(row.doc);
    if (status === null) return "unchecked";
    if (!reviewIsOpen(status)) return "none";
    const author = status.pr?.authorLogin;
    if (status.pr && author != null) {
      if (isAnotherAuthor(author, deps.viewerLogin())) return "theirs";
      const prNum = status.pr.number > 0 ? status.pr.number : null;
      const prHeadSha = prHeadShaOf(status.pr.headSha);
      const changed = this.checkExpected(expect, prNum, prHeadSha);
      if (changed !== null) return changed;
      return { pr: status.pr.number, headSha: prHeadSha };
    }
    if (deps.phaseOf(row.change.path) === "live") return "draft";
    return status.reviewBranch === null ? "unsure" : this.draftBy(row.doc, status.reviewBranch);
  }

  private async draftBy(doc: DocumentRef, branch: string): Promise<"draft" | "theirs" | "unsure"> {
    const { deps } = this.host;
    const read = await deps.review.groups(doc.repo);
    if (read.kind === "unknown" || !read.paths || read.stale) return "unsure";
    const entries = read.paths[doc.path];
    const login = deps.viewerLogin();
    const groups = new Map(read.kind === "groups" ? Object.entries(read.overviews) : []);
    if (isOwnDraft(entries, branch, login, groups, read.saves)) return "draft";
    return teammateReview(entries, login, groups, read.saves) ? "theirs" : "unsure";
  }

  private async write(plan: Doing, github: { text: string; sha: string } | null, result: DiscardResult, keepUntilClosed = false): Promise<{ skip: SkipReason | null; diskSha?: string }> {
    const { deps } = this.host;
    const { change } = plan.row;
    switch (plan.kind) {
      case "restore": {
        const rewritten = await this.rewrite(change.path, plan.mine, github!.text);
        if (rewritten.skip !== null) return { skip: rewritten.skip };
        result.restored++;
        this.settled(change.path, plan.original, github!, keepUntilClosed);
        return { skip: null, diskSha: rewritten.diskSha };
      }
      case "trash": {
        const trash = (): Promise<boolean> => deps.vault.trash(change.path, gitBlobShaOfText(plan.mine, this.host.model.hashAlgorithm?.() ?? "sha1"));
        const ok = this.host.suppressLocalDelete
          ? await this.host.suppressLocalDelete(change.path, trash, (done) => done)
          : await trash();
        if (!ok) return { skip: (await deps.readText(change.path)) === plan.mine ? "held" : "changed" };
        result.trashed++;
        if (!keepUntilClosed) {
          this.host.model.settledDelete(change.path);
          this.host.deps.clearRemoteDeleted?.(change.path);
          this.forget(change.path);
        }
        return { skip: null };
      }
      case "recreate": {
        const made = await deps.vault.create(change.path, github!.text);
        if (made !== "created") return { skip: made === "exists" ? "exists" : "failed" };
        result.broughtBack++;
        this.settled(change.path, plan.original, github!, keepUntilClosed);
        return { skip: null };
      }
      case "rename": {
        const back = change.from!;
        const moved = await deps.vault.rename(change.path, back);
        if (moved !== "renamed") return { skip: moved === "exists" ? "exists" : moved === "gone" ? "gone" : "failed" };
        if (!keepUntilClosed) {
          this.host.model.settledDelete(change.path);
          this.host.deps.clearRemoteDeleted?.(change.path);
          this.forget(change.path);
        }
        const rewritten = await this.rewrite(back, plan.mine, github!.text);
        if (rewritten.skip !== null) return { skip: rewritten.skip };
        result.restored++;
        this.settled(back, plan.original, github!, false);
        return { skip: null };
      }
    }
  }

  private async rewrite(path: string, mine: string, text: string): Promise<{ skip: SkipReason | null; diskSha: string }> {
    const algo = this.host.model.hashAlgorithm?.() ?? "sha1";
    let differs = false;
    let already = false;
    let diskSha = gitBlobShaOfText(text, algo);
    const wrote = await this.host.deps.vault.process(path, (current) => {
      already = toLf(current) === toLf(text);
      differs = stripBom(toLf(current)) !== stripBom(toLf(mine));
      if (already) diskSha = gitBlobShaOfText(current, algo);
      return already || differs ? null : text;
    });
    if (wrote === "gone") return { skip: "gone", diskSha };
    if (wrote === "written" || already) return { skip: null, diskSha };
    return { skip: differs ? "changed" : "held", diskSha };
  }

  private settled(path: string, doc: DocumentRef, github: { text: string; sha: string }, keepUntilClosed = false): void {
    this.host.model.rebased(path, github.sha);
    this.host.deps.keepBase(path, doc, github.text);
    if (!keepUntilClosed) this.forget(path);
  }

  private forget(path: string): void {
    this.host.memory.forget(path);
    this.host.model.learnSent(path, null);
    this.host.deps.restored?.(path);
  }
}
