import { EMPTY_BLOB_SHA1, gitBlobShaOfText, hashAlgorithmOfOid, isEmptyBlob } from "../changes/blob-sha";
import { agreedOf, clearSent, type CacheEntry } from "../changes/cache";
import { matchedBase } from "../changes/merge-base";
import { lineMergeConflicts } from "../changes/note-merge";
import { unchangedHere } from "../changes/unchanged-here";
import type { Looked } from "../changes/model";
import type { MainFile } from "../auth/git-copy";
import { Budget } from "../disk/diff";
import { follows } from "./draft-state";
import { changesBetween } from "../disk/merge";
import { stripBom, toLf, withBomAndEol } from "../disk/line-endings";
import { buildReviewRequest, mergeFile } from "../disk/structured-merge";
import type { ReviewPayload } from "../editor/services";
import { CasePathIndex, casePathKey, type DocumentRef, fileName, lookedNoticeName, lookedRenamedNames } from "../mapping";
import { ACTION_MS } from "../notices";
import type { Activity } from "./activity";
import { rewriteCanvasFileRefsOnRename } from "./canvas-rename";
import { blocksInboundNow, blocksMoveFromNow, BRANCH_READ_CONCURRENCY, heldDeletesWords, holdsOpenDeletedNote, leftToOpenEditor, NOTE_PHASE_POLICY, type NotePhasePolicy, prefetchBranchDrafts, READS_PER_PASS, trashedWords } from "./draft-batch";
import { notifyChoiceWithDedupe } from "./draft-hydrate";
import { caseCollisionNotice, StayHolds, vaultCaseIndex } from "./holds";
import { BURST_FILES } from "./limits";
import type { StayNoticeDedupe } from "./notice-dedupe";
import { yieldQuiet } from "./outbound-pass";
import type { NewFilePermit } from "./rename-verdicts";
import { pairTrailingNewlineMoves, type PairedMove, trailingNewlineMatch } from "./text-match";
import { CHOOSE_UNREADABLE, runMainSettleNow } from "./settle-choice";
import { KeptDeleted } from "./kept-deleted";
import { CHOICE_WORDS, changedInBothWords, DRAFT_SAID, renamedPhrase } from "./words";
import type { StayState } from "./state";
import type { Said, StayPorts } from "./types";
import { BackoffWaits, WakeClock } from "./wait";

export { BRANCH_READ_CONCURRENCY, heldDeletesWords, NOTE_PHASE_POLICY, type NotePhasePolicy, prefetchBranchDrafts, READS_PER_PASS, trashedWords };
export const TEXTS_PER_PASS = 200;
export const FIRST_WAIT_MS = 20_000;
export const MAX_WAIT_MS = 5 * 60_000;
export const STUCK_MS = 60_000;
export const EMPTY_BLOB = EMPTY_BLOB_SHA1;

const topSegmentKey = (path: string): string => {
  const slash = path.indexOf("/");
  return casePathKey(slash === -1 ? path : path.slice(0, slash));
};

export interface InboundContext {
  ports: StayPorts;
  state: StayState;
  activity: Activity;
  holds?: StayHolds;
  notices?: StayNoticeDedupe;
  isLiveDeleted?(path: string): boolean;
  isRemoteRoom?(path: string, sha: string): boolean;
  isOwnBlob?(path: string, sha: string): boolean;
  onSettled?(path: string, sha: string | null): void;
  onRebasedSent?(path: string, sha: string): void;
  quietWaitMs?: () => number;
  current(): boolean;
  onResolved?: (path: string) => void;
  newFilePermit(path: string): NewFilePermit | null;
}

export interface InboundPass {
  changed: number;
  rescan: boolean;
  more: boolean;
  wake: number | null;
}

type MainText = Extract<MainFile, { kind: "file" }>;

export class Inbound {
  private readonly declined = new Map<string, string>();
  private readonly deciding = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  private readonly waiting: BackoffWaits<string>;
  private readonly holds: StayHolds;
  private readonly kept: KeptDeleted;
  private readonly announced = new Map<string, string>();
  private readonly cues = new Map<string, { sha: string; since: number; told: boolean }>();
  private readonly opening = new Set<string>();
  private readonly settleReason = new Map<string, "matched" | "blocked" | "review">();
  private readonly reviewTold = new Map<string, string>();
  private looked: Looked | null = null;
  private caseIndex = new CasePathIndex();
  private texts = new Map<string, string>();
  private gone: Map<string, boolean> | null = null;
  private reads = 0;
  private cut = false;
  private rescan = false;
  private readonly wake = new WakeClock();
  private readonly releasedDeletes = new Set<string>();
  private announcedDeletes = 0;
  private readonly pendingRenames = new Map<string, { to: string; sha: string }>();
  private readonly deferredUnsaved = new Set<string>();

  constructor(private readonly ctx: InboundContext) {
    this.holds = ctx.holds ?? new StayHolds(ctx.state, ctx.activity, ctx.ports);
    this.kept = new KeptDeleted(ctx, this.holds);
    this.waiting = new BackoffWaits(() => this.ctx.ports.now(), (strikes) => Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** strikes));
  }

  private isPaused(path: string): boolean {
    const doc = this.ctx.ports.documentFor(path);
    return doc !== null && this.ctx.ports.disconnected(doc);
  }

  private isUnchanged(path: string, entry: CacheEntry): boolean {
    return unchangedHere(entry) || this.ctx.isRemoteRoom?.(path, entry.sha) === true;
  }

  private clearPending(path: string): void {
    this.waiting.delete(path);
    this.deferredUnsaved.delete(path);
    this.cues.delete(path);
    this.dropChoice(path);
    this.ctx.state.forgetConflictTold(path);
    this.announced.delete(path);
    this.reviewTold.delete(path);
    this.pendingRenames.delete(path);
  }

  private holdCaseCollision(path: string, sha: string, from?: string): void {
    if (from !== undefined) {
      if (!this.ctx.state.data.kept.includes(from)) this.ctx.state.data.kept.push(from);
      this.settled(from, null);
    }
    this.clearPending(path);
    if (this.holds.holdCaseCollision(path, sha)) this.ctx.ports.notify(caseCollisionNotice(this.looked, path, this.caseIndex.collision(path, from), from !== undefined ? [from] : undefined));
  }

  release(path: string): void {
    this.waiting.delete(path);
    this.deferredUnsaved.delete(path);
  }

  caughtUp(path: string, repoSha?: string, notify = true): void {
    this.declined.delete(path);
    if (repoSha !== undefined) {
      delete this.ctx.state.data.endedOwn?.[path];
      this.settled(path, repoSha);
    } else this.clearPending(path);
    if (notify) this.ctx.onResolved?.(path);
  }

  unsavedPaths(): string[] {
    return [...this.deferredUnsaved];
  }

  stop(): void {
    this.abort.abort();
    this.deferredUnsaved.clear();
    for (const path of [...this.choices]) this.dropChoice(path);
    this.cues.clear();
    this.announced.clear();
    this.reviewTold.clear();
  }

  async run(looked: Looked, silent = false): Promise<InboundPass> {
    const { state } = this.ctx;
    const seen = state.data.seen;
    if (!seen) return { changed: 0, rescan: false, more: false, wake: null };
    this.reads = 0;
    this.cut = false;
    this.rescan = false;
    this.wake.reset();
    this.looked = looked;
    this.caseIndex = vaultCaseIndex(looked, this.ctx.ports.vault);
    this.holds.pruneCaseCollisions(looked, this.caseIndex);
    this.holds.confirmLandedMoves(looked.files);
    const said: Said = { updated: [], merged: [], created: [], moved: [], trashed: [], trashedSpecgit: [], came: [] };
    const rawAdded = [...looked.repo].filter(([path, sha]) => seen[path] !== sha);
    const added: Array<[string, string]> = [];
    for (const [path, sha] of rawAdded) {
      const entry = looked.files.get(path);
      if (entry?.base === sha) {
        this.settleOwnSent(looked, path, entry, sha);
        this.caughtUp(path, sha, !this.holds.isMadeAgain(path));
      } else added.push([path, sha]);
    }
    const removed = Object.entries(seen).filter(([path]) => !looked.repo.has(path));
    const active = new Set<string>([...added.map(([path]) => path), ...removed.map(([path]) => path)]);
    for (const path of [...this.deferredUnsaved]) if (!active.has(path)) this.deferredUnsaved.delete(path);
    const exactMoves: PairedMove[] = this.pairMoves(looked, added, removed);
    const exactInMove = new Set(exactMoves.flatMap((move) => [move.from, move.to]));
    this.texts = await this.fetchTexts(looked, added, exactInMove);
    const nlMoves = await pairTrailingNewlineMoves({
      looked,
      added,
      removed,
      seen,
      inMove: exactInMove,
      texts: this.texts,
      emptyBlob: EMPTY_BLOB,
      isUnchanged: (path, entry) => this.isUnchanged(path, entry),
      readVault: (path) => this.ctx.ports.vault.read(path),
      isCurrent: () => this.ctx.current(),
    });
    const moves: PairedMove[] = [...exactMoves, ...nlMoves];
    const inMove = new Set(moves.flatMap((move) => [move.from, move.to]));
    this.holds.setPendingMoves(moves);
    const quietEnd = this.holds.nextMoveQuietEnd();
    if (quietEnd !== null) this.wake.at(quietEnd);
    const deletes = removed.filter(([path]) => !inMove.has(path));
    const deleteTops = new Set(deletes.filter(([path]) => looked.files.has(path)).map(([path]) => topSegmentKey(path)));
    const deferredCaseAdds: Array<[string, string]> = [];
    this.notePendingRenames(looked, added, removed, inMove);
    this.noteCues(looked, added);
    for (const move of moves) if (this.ready(move.from, move.sha)) await this.guarded(move.from, move.sha, () => this.move(move, said));
    for (const [path, sha] of added) {
      if (inMove.has(path) || !this.ready(path, sha)) continue;
      if (!looked.files.has(path) && this.caseIndex.collision(path) !== null && deleteTops.has(topSegmentKey(path))) {
        deferredCaseAdds.push([path, sha]);
        continue;
      }
      await this.guarded(path, sha, () => this.add(looked, path, sha, said));
    }
    const here = deletes.filter(([path]) => looked.files.has(path) && !this.isPaused(path)).map(([path]) => path);
    const still = new Set(here);
    for (const path of this.releasedDeletes) if (!still.has(path)) this.releasedDeletes.delete(path);
    const asked = here.filter((path) => !this.releasedDeletes.has(path));
    const holdDeletes = asked.length > BURST_FILES;
    if (holdDeletes && this.announcedDeletes !== asked.length) {
      this.announcedDeletes = asked.length;
      const release = (): void => {
        for (const path of asked) this.releasedDeletes.add(path);
        this.ctx.ports.heldDeletes?.(null);
        this.ctx.ports.lookAgain();
      };
      const permanent = this.ctx.ports.deletesForGood?.() === true;
      const words = heldDeletesWords(asked.length, permanent);
      if (this.ctx.ports.aware()) {
        this.ctx.ports.heldDeletes?.({ count: asked.length, move: release });
        this.ctx.ports.notify(words, { label: "Show them", run: () => this.ctx.ports.openStatus?.() }, { lasting: true });
      } else this.ctx.ports.notify(words, { label: permanent ? "Delete them permanently" : "Move them to the trash", run: release });
    }
    if (!holdDeletes) {
      if (this.announcedDeletes !== 0) this.ctx.ports.heldDeletes?.(null);
      this.announcedDeletes = 0;
    }
    this.gone = await this.confirmGone(looked, deletes, holdDeletes);
    for (const [path, sha] of deletes) {
      if (holdDeletes && looked.files.has(path) && !this.releasedDeletes.has(path)) continue;
      if (this.ready(path, sha)) await this.guarded(path, sha, () => this.remove(looked, path, sha, said));
    }
    for (const [path, sha] of deferredCaseAdds) {
      if (!this.ctx.current()) break;
      if (this.isPaused(path)) continue;
      if (this.caseIndex.collision(path) === null) {
        if (this.ready(path, sha)) await this.guarded(path, sha, () => this.add(looked, path, sha, said));
      } else if (!this.cut && !holdDeletes && !deletes.some(([gone]) => looked.files.has(gone) && topSegmentKey(gone) === topSegmentKey(path) && state.data.seen?.[gone] !== undefined)) {
        this.holdCaseCollision(path, sha);
      }
    }
    this.tellStuck();
    state.save();
    this.kept.tell(looked);
    if (!silent) this.tell(said);
    return { changed: said.updated.length + said.merged.length + said.created.length + said.moved.length + said.trashed.length + said.trashedSpecgit.length, rescan: this.rescan, more: this.cut, wake: this.wake.value() };
  }

  async bringIn(looked: Looked, path: string): Promise<boolean> {
    const sha = looked.repo.get(path);
    const entry = looked.files.get(path);
    if (sha === undefined || !entry || entry.sha === sha || !this.isUnchanged(path, entry)) return false;
    this.looked = looked;
    this.caseIndex = vaultCaseIndex(looked, this.ctx.ports.vault);
    this.reads = 0;
    this.waiting.delete(path);
    const said: Said = { updated: [], merged: [], created: [], moved: [], trashed: [], trashedSpecgit: [], came: [] };
    await this.guarded(path, sha, () => this.add(looked, path, sha, said, true));
    this.ctx.state.save();
    return said.updated.length > 0 || said.matched === true;
  }

  private async fetchTexts(looked: Looked, added: Array<[string, string]>, inMove: ReadonlySet<string>): Promise<Map<string, string>> {
    const { ports } = this.ctx;
    if (!ports.blobTexts) return new Map();
    const asked: Array<{ doc: DocumentRef; sha: string }> = [];
    const seen = new Set<string>();
    for (const [path, sha] of added) {
      const doc = ports.documentFor(path);
      const entry = looked.files.get(path);
      const unchanged = entry !== undefined && (entry.sha === this.ctx.state.data.seen?.[path] || this.isUnchanged(path, entry));
      if (!doc || ports.disconnected(doc) || inMove.has(path) || seen.has(sha) || entry?.sha === sha || (!entry && this.caseIndex.collision(path) !== null) || (entry && ((!unchanged && this.isOwnBlob(path, entry, sha)) || this.followsDraft(looked, path, doc, entry))) || !this.ready(path, sha, false)) continue;
      seen.add(sha);
      asked.push({ doc, sha });
      if (asked.length >= TEXTS_PER_PASS) break;
    }
    if (asked.length === 0) return new Map();
    this.reads++;
    return ports.blobTexts(asked);
  }

  textOf(sha: string): string | undefined {
    return this.texts.get(sha);
  }

  private async confirmGone(looked: Looked, deletes: Array<[string, string]>, hold: boolean): Promise<Map<string, boolean> | null> {
    const { ports } = this.ctx;
    if (!ports.confirmGone) return null;
    const asked: DocumentRef[] = [];
    for (const [path, sha] of deletes) {
      const entry = looked.files.get(path);
      const doc = ports.documentFor(path);
      if (!entry || !doc || ports.disconnected(doc) || looked.repo.has(path) || (hold && !this.releasedDeletes.has(path)) || (entry.sha !== sha && !this.isUnchanged(path, entry)) || !this.ready(path, sha, false)) continue;
      asked.push(doc);
    }
    if (asked.length === 0) return new Map();
    this.reads++;
    return ports.confirmGone(asked);
  }

  private async guarded(path: string, sha: string, change: () => Promise<void>): Promise<void> {
    try {
      await change();
    } catch {
      this.ctx.activity.notWritten(path);
      this.ctx.ports.diagnose("a change from main could not be made");
      this.wait(path, sha);
    }
  }

  private ready(path: string, sha: string, spend = true): boolean {
    if (!this.ctx.current()) return false;
    if (this.holds.isCaseHeld(path, sha)) return false;
    if (this.waiting.waiting(path, sha, this.wake)) return false;
    if (this.declined.get(path) === sha || this.announced.get(path) === sha || this.deciding.has(path)) return false;
    if (spend && this.reads >= READS_PER_PASS) {
      this.cut = true;
      return false;
    }
    return true;
  }

  private wait(path: string, sha: string): void {
    this.waiting.defer(path, sha, this.wake);
  }

  private settled(path: string, sha: string | null): void {
    this.clearPending(path);
    const guessed = this.ctx.state.data.guessed;
    if (guessed.includes(path)) this.ctx.state.data.guessed = guessed.filter((one) => one !== path);
    const seen = this.ctx.state.data.seen;
    if (!seen || !this.ctx.current()) return;
    if (sha === null) delete seen[path];
    else seen[path] = sha;
    this.ctx.onSettled?.(path, sha);
  }

  private tell(said: Said): void {
    const parts: string[] = [];
    const list = (paths: string[], verb: string): void => {
      if (paths.length) parts.push(`${verb} ${paths.length === 1 ? lookedNoticeName(this.looked, paths[0]!) : `${paths.length} notes`}`);
    };
    list(said.updated, "Updated");
    list(said.merged, "Merged GitHub's changes into");
    list(said.created, "Added");
    if (said.moved.length === 1) parts.push(renamedPhrase(...lookedRenamedNames(this.looked, said.moved[0]!.from, said.moved[0]!.to)));
    else if (said.moved.length > 1) parts.push(`Renamed ${said.moved.length} notes`);
    const matched = parts.length ? [`${parts.join(". ")} to match GitHub.`] : [];
    const permanent = this.ctx.ports.deletesForGood?.() === true;
    const trashed = [
      ...(said.trashed.length ? [trashedWords(said.trashed, { permanent })] : []),
      ...(said.trashedSpecgit.length ? [trashedWords(said.trashedSpecgit, { permanent: true, source: "specgit" })] : []),
    ];
    if (matched.length + trashed.length === 0) return;
    const message = [...matched, ...trashed].join(" ");
    const { ports } = this.ctx;
    const permanentDeleted = (permanent && said.trashed.length > 0) || said.trashedSpecgit.length > 0;
    const hasTrashed = said.trashed.length > 0 || said.trashedSpecgit.length > 0;
    const noticeOptions = permanentDeleted ? { lasting: true, pinned: true } : hasTrashed ? { durationMs: ACTION_MS } : undefined;
    if (ports.seeChanges && said.came.length) {
      const looked = this.looked;
      ports.notify(
        message,
        { label: "See changes", run: () => ports.seeChanges?.(said.came.flatMap(({ path, shown }) => (said.came.length > 1 ? [{ kind: "heading" as const, text: lookedNoticeName(looked, path) }, ...shown] : shown))) },
        noticeOptions,
      );
    } else ports.notify(message, undefined, noticeOptions);
  }

  private isCleanDraftForMain(looked: Looked, path: string): boolean {
    const row = looked.rows.find((one) => one.change.path === path);
    if (!row || row.light || row.review?.pr?.mergeableState !== "clean") return false;
    const repoSha = looked.repo.get(path);
    return repoSha === undefined || row.change.repoSha === repoSha;
  }

  private noteCues(looked: Looked, added: Array<[string, string]>): void {
    const seen = this.ctx.state.data.seen!;
    const now = this.ctx.ports.now();
    const here = new Set<string>();
    for (const [path, sha] of added) {
      if (this.isPaused(path)) continue;
      const entry = looked.files.get(path);
      if (!entry || entry.sha === sha || entry.sha === seen[path]) continue;
      const doc = this.ctx.ports.documentFor(path);
      if (doc && this.followsDraft(looked, path, doc, entry) && this.isCleanDraftForMain(looked, path)) {
        this.waiting.delete(path);
        this.announced.delete(path);
        this.reviewTold.delete(path);
        this.declined.delete(path);
        continue;
      }
      if (this.isUnchanged(path, entry)) continue;
      here.add(path);
      if (this.cues.get(path)?.sha !== sha) this.cues.set(path, { sha, since: now, told: false });
      const row = looked.rows.find((one) => one.change.path === path);
      if (this.ctx.ports.phaseOf(path) === "live" && row?.review?.pr?.mergeableState === "dirty") {
        this.announceLiveConflict(path, sha);
      }
    }
    for (const path of [...this.cues.keys()]) {
      if (here.has(path)) continue;
      this.cues.delete(path);
      this.ctx.state.forgetConflictTold(path);
    }
    for (const path of [...this.choices]) if (!here.has(path)) this.dropChoice(path);
  }

  private readonly choices = new Set<string>();

  private announceLiveConflict(path: string, sha: string, respectReviewTold = true): void {
    if (this.ctx.ports.bound?.(path) || this.declined.get(path) === sha || this.announced.get(path) === sha || (respectReviewTold && this.reviewTold.get(path) === sha) || this.deciding.has(path)) return;
    this.announced.set(path, sha);
    const cue = this.cues.get(path);
    if (cue) cue.told = true;
    this.askConflict(path, sha, () => this.settleNow(path, sha));
  }

  private askConflict(path: string, sha: string, run: () => void | Promise<unknown>): void {
    const quiet = this.ctx.state.markConflictTold(path, this.looked?.files.get(path)?.sha ?? "", sha);
    this.askChoice(path, CHOICE_WORDS.main, CHOICE_WORDS.choose, run, changedInBothWords(lookedNoticeName(this.looked, path)), undefined, quiet);
  }

  private askChoice(path: string, words: string, label: string, run: () => void | Promise<unknown>, notice: string, plain: string = notice, quiet = false): void {
    this.choices.add(path);
    notifyChoiceWithDedupe({ ports: this.ctx.ports, ...(this.ctx.notices ? { notices: this.ctx.notices } : {}), path, kind: "inbound-choice", words, label, run, notice, plain, quiet });
  }

  private dropChoice(path: string): void {
    this.ctx.notices?.hide(path, "inbound-choice");
    if (this.choices.delete(path)) this.ctx.ports.choice?.(path, null);
  }

  private tellStuck(): void {
    const now = this.ctx.ports.now();
    for (const [path, cue] of this.cues) {
      if (this.ctx.ports.bound?.(path) || cue.told || now - cue.since < STUCK_MS || this.declined.get(path) === cue.sha || this.announced.get(path) === cue.sha || this.reviewTold.get(path) === cue.sha || this.deciding.has(path)) continue;
      cue.told = true;
      this.askConflict(path, cue.sha, () => this.settleNow(path, cue.sha));
    }
  }

  private settleNow(path: string, sha: string): Promise<void> {
    if (!this.ctx.current() || this.ctx.ports.bound?.(path)) return Promise.resolve();
    const looked = this.looked;
    if (!looked) {
      this.ctx.ports.notify(CHOOSE_UNREADABLE);
      this.ctx.ports.lookAgain();
      return Promise.resolve();
    }
    this.waiting.delete(path);
    this.declined.delete(path);
    this.announced.delete(path);
    this.settleReason.delete(path);
    this.opening.add(path);
    const settleDoc = this.ctx.ports.documentFor(path);
    return runMainSettleNow({
      path, sha, looked, ports: this.ctx.ports,
      canDelegateReview: async () =>
        settleDoc !== null &&
        this.ctx.ports.phaseOf(path) === "live" &&
        !(await this.ctx.ports.vault.hasUnsavedText(path)) &&
        (await this.openReview(path, settleDoc)) === "open",
      runAdd: async () => {
        const said: Said = { updated: [], merged: [], created: [], moved: [], trashed: [], trashedSpecgit: [], came: [] };
        this.reads = 0;
        await this.guarded(path, sha, () => this.add(looked, path, sha, said, true));
        this.tell(said);
        this.ctx.state.save();
        this.ctx.ports.lookAgain();
        const why = this.settleReason.get(path);
        this.settleReason.delete(path);
        const didWrite = said.updated.length + said.merged.length + said.created.length + said.moved.length + said.trashed.length + said.trashedSpecgit.length > 0;
        return { didWrite, why };
      },
      isSettled: () => this.ctx.state.data.seen?.[path] === sha,
      isDeciding: () => this.deciding.has(path),
      isDeclined: () => this.declined.has(path),
      queue: () => this.queue,
      markAnnounced: () => void this.announced.set(path, sha),
      clearOpening: () => void this.opening.delete(path),
    });
  }

  private notePendingRenames(looked: Looked, added: Array<[string, string]>, removed: Array<[string, string]>, inMove: ReadonlySet<string>): void {
    const seen = this.ctx.state.data.seen!;
    for (const path of [...this.pendingRenames.keys()]) if (looked.repo.has(path)) this.pendingRenames.delete(path);
    const removedBySha = new Map<string, string[]>();
    for (const [from, sha] of removed) {
      if (inMove.has(from) || sha === "" || isEmptyBlob(sha)) continue;
      const entry = looked.files.get(from);
      if (!entry || entry.sha === sha || this.isUnchanged(from, entry)) continue;
      removedBySha.set(sha, [...(removedBySha.get(sha) ?? []), from]);
    }
    const addedBySha = new Map<string, string[]>();
    for (const [path, sha] of added) {
      if (inMove.has(path) || seen[path] !== undefined || sha === "" || isEmptyBlob(sha)) continue;
      addedBySha.set(sha, [...(addedBySha.get(sha) ?? []), path]);
    }
    for (const [sha, froms] of removedBySha) {
      if (froms.length !== 1) continue;
      const tos = addedBySha.get(sha);
      if (!tos || tos.length !== 1) continue;
      this.pendingRenames.set(froms[0]!, { to: tos[0]!, sha });
    }
  }

  private pairMoves(looked: Looked, added: Array<[string, string]>, removed: Array<[string, string]>): Array<{ from: string; to: string; sha: string; held: string }> {
    const taken = new Set<string>();
    const moves: Array<{ from: string; to: string; sha: string; held: string }> = [];
    const seen = this.ctx.state.data.seen!;
    for (const [from, sha] of removed) {
      const to = added.find(([path, other]) => other === sha && seen[path] === undefined && !taken.has(path) && !looked.files.has(path));
      const entry = looked.files.get(from);
      if (!to || !entry || (entry.sha !== sha && !this.isUnchanged(from, entry))) continue;
      taken.add(to[0]);
      moves.push({ from, to: to[0], sha, held: entry.sha });
    }
    return moves;
  }

  private async openReview(path: string, doc: DocumentRef): ReturnType<StayPorts["reviewOf"]> {
    const drafts = this.looked?.drafts;
    return drafts?.level && !this.ctx.ports.inGroup(path) ? (drafts.byPath.has(path) ? "open" : "none") : this.readReview(doc);
  }

  private async freeForMove(path: string, doc: DocumentRef, sha: string): Promise<boolean> {
    const { ports } = this.ctx;
    const why = ports.bound?.(path) || NOTE_PHASE_POLICY[ports.phaseOf(path)].blocksInboundAllowLive ? "live" : (await ports.vault.hasUnsavedText(path)) ? "typing" : null;
    if (why !== null) {
      if (why === "typing") this.deferredUnsaved.add(path);
      return this.notFree(path, sha);
    }
    this.deferredUnsaved.delete(path);
    return !ports.bound?.(path) && (await this.openReview(path, doc)) === "none" ? true : this.notFree(path, sha);
  }

  private async free(path: string, doc: DocumentRef, sha: string, allowOpenReview = false): Promise<boolean> {
    const { ports } = this.ctx;
    if (ports.bound?.(path)) return this.notFree(path, sha);
    const why = NOTE_PHASE_POLICY[ports.phaseOf(path)].blocksInbound || holdsOpenDeletedNote(ports, path) ? "live" : (await ports.vault.hasUnsavedText(path)) ? "typing" : null;
    if (why !== null) {
      if (this.opening.has(path) && why === "live" && ports.phaseOf(path) === "live") {
        if (await ports.vault.hasUnsavedText(path)) {
          this.settleReason.set(path, "blocked");
          this.deferredUnsaved.add(path);
          return this.notFree(path, sha);
        }
        if ((await this.openReview(path, doc)) === "open" && !ports.bound?.(path)) {
          this.settleReason.set(path, "review");
          await this.ctx.ports.settleReview(path);
          return false;
        }
      }
      if (!this.opening.has(path) && why === "live" && ports.phaseOf(path) === "live" && !ports.bound?.(path)) await this.checkLiveOverlap(path, doc, sha);
      if (this.opening.has(path)) this.settleReason.set(path, "blocked");
      if (why === "typing") this.deferredUnsaved.add(path);
      return this.notFree(path, sha);
    }
    this.deferredUnsaved.delete(path);
    if (allowOpenReview) return ports.bound?.(path) ? this.notFree(path, sha) : true;
    const review = await this.openReview(path, doc);
    if (review === "none" && !ports.bound?.(path)) return true;
    if (review === "open" && !ports.bound?.(path)) {
      if (this.opening.has(path)) {
        this.settleReason.set(path, "review");
        await this.ctx.ports.settleReview(path);
        return false;
      }
      this.tellReview(path, sha);
    }
    return this.notFree(path, sha);
  }

  private async checkLiveOverlap(path: string, doc: DocumentRef, sha: string): Promise<void> {
    const looked = this.looked;
    if (!looked || this.announced.get(path) === sha || this.declined.get(path) === sha || this.reviewTold.get(path) === sha || this.deciding.has(path)) return;
    const entry = looked.files.get(path);
    const seen = this.ctx.state.data.seen?.[path];
    if (!entry || entry.sha === sha || entry.sha === seen || this.isUnchanged(path, entry)) return;
    const row = looked.rows.find((one) => one.change.path === path);
    if (row?.review?.pr?.mergeableState === "clean" || this.isCleanDraftForMain(looked, path)) return;
    if (row?.review?.pr?.mergeableState === "dirty") return this.announceLiveConflict(path, sha);
    const ports = this.ctx.ports;
    const base =
      ports.baseText(path, entry.base) ??
      (row?.review?.pr
        ? await matchedBase(
            entry.base,
            (blob) => {
              this.reads++;
              return ports.blobText(doc, blob);
            },
            () => null,
          )
        : null);
    if (base === null || !this.ctx.current()) return;
    const mine = await this.ctx.ports.vault.read(path);
    if (!this.ctx.current() || mine === null) return;
    const batched = this.texts.get(sha);
    const mainText = batched ?? (await this.readMain(doc).then((m) => (m.kind === "file" ? m.text : null)));
    if (!this.ctx.current() || mainText === null || mainText === undefined) return;
    if (lineMergeConflicts({ path, mine, theirs: mainText, base })) this.announceLiveConflict(path, sha);
  }

  private async readReview(doc: DocumentRef): ReturnType<StayPorts["reviewOf"]> {
    this.reads++;
    return this.ctx.ports.reviewOf(doc);
  }

  private tellReview(path: string, sha: string): void {
    const entry = this.looked?.files.get(path);
    const seen = this.ctx.state.data.seen?.[path];
    if (this.ctx.ports.bound?.(path) || !entry || entry.sha === sha || entry.sha === seen || this.isUnchanged(path, entry) || this.reviewTold.get(path) === sha) return;
    this.reviewTold.set(path, sha);
    const name = lookedNoticeName(this.looked, path);
    this.askChoice(path, CHOICE_WORDS.review, CHOICE_WORDS.catchUp, () => this.ctx.ports.settleReview(path), `${name} is in review and was also changed on GitHub. Catch up adds the GitHub changes, and asks only about places you both changed.`, `${name} changed on GitHub while in review. Click Catch up to bring the changes in.`);
  }

  private unwritten(path: string, sha: string, ...also: string[]): void {
    this.ctx.activity.notWritten(path, ...also);
    this.wait(path, sha);
  }

  private async refusedWrite(path: string, sha: string, written: "written" | "refused" | "gone"): Promise<void> {
    if (written === "refused" && (await this.ctx.ports.vault.hasUnsavedText(path))) this.deferredUnsaved.add(path);
    this.unwritten(path, sha);
  }

  private keepAsBase(path: string, doc: DocumentRef, main: MainText): void {
    if (!this.ctx.current()) return;
    this.ctx.ports.recordBase(path, doc, toLf(main.text), main.text);
    this.ctx.ports.rebase(path, main.sha);
  }

  private notFree(path: string, sha: string): false {
    this.wait(path, sha);
    return false;
  }

  private isOwnBlob(path: string, entry: CacheEntry, sha: string): boolean {
    const endedOwn = this.ctx.state.data.endedOwn;
    return entry.sent === sha || endedOwn?.[path]?.sent === sha || agreedOf(entry) === sha || this.ctx.isOwnBlob?.(path, sha) === true;
  }

  private settleOwnSent(looked: Looked, path: string, entry: CacheEntry, sha: string): void {
    delete this.ctx.state.data.endedOwn?.[path];
    const draft = looked.drafts?.byPath.get(path);
    if (looked.drafts?.level === true && !draft && entry.sent === sha) {
      this.ctx.ports.agreed(path, null);
      clearSent(entry);
      this.rescan = true;
    } else if (entry.sent === sha) {
      this.ctx.onRebasedSent?.(path, sha);
    }
  }

  private rebaseOwn(looked: Looked, path: string, doc: DocumentRef, entry: CacheEntry, sha: string): void {
    if (!this.isOwnBlob(path, entry, sha)) return;
    if (entry.base !== sha) {
      const known = this.texts.get(sha);
      if (known !== undefined) this.ctx.ports.recordBase(path, doc, toLf(known), known);
      this.ctx.ports.rebase(path, sha);
      entry.base = sha;
      this.rescan = true;
    }
    this.settleOwnSent(looked, path, entry, sha);
    this.ctx.onResolved?.(path);
  }

  private async add(looked: Looked, path: string, sha: string, said: Said, explicit = false): Promise<void> {
    const { ports } = this.ctx;
    const doc = ports.documentFor(path);
    if (!doc) return this.settled(path, sha);
    if (ports.bound?.(path)) return this.wait(path, sha);
    if (!explicit && ports.disconnected(doc)) return void (this.opening.has(path) && this.settleReason.set(path, "blocked"));
    const entry = looked.files.get(path);
    if (entry !== undefined && (entry.sha === sha || entry.base === sha || (entry.same === sha && entry.sameBy !== "server"))) {
      if (this.opening.has(path)) this.settleReason.set(path, "matched");
      if (entry.base !== sha) {
        const known = this.texts.get(sha);
        if (known !== undefined) ports.recordBase(path, doc, toLf(known), known);
        ports.rebase(path, sha);
        entry.base = sha;
      }
      this.settleOwnSent(looked, path, entry, sha);
      if (entry.base === sha) this.ctx.onResolved?.(path);
      return this.settled(path, sha);
    }
    if (!entry && (looked.deleted.some((gone) => gone.path === path) || looked.rows.some((row) => row.change.kind === "renamed" && row.change.from === path) || ports.movedAway?.(path) === true)) return this.settled(path, sha);
    if (!entry && this.caseIndex.collision(path) !== null) return this.holdCaseCollision(path, sha);
    const seenBefore = this.ctx.state.data.seen?.[path] ?? null;
    const asked = explicit && !this.opening.has(path);
    const diskUnchanged = entry !== undefined && (entry.sha === seenBefore || this.isUnchanged(path, entry));
    if (entry && !diskUnchanged && this.isOwnBlob(path, entry, sha)) {
      this.rebaseOwn(looked, path, doc, entry, sha);
      return this.settled(path, sha);
    }
    if (entry && !explicit && !this.opening.has(path) && this.followsDraft(looked, path, doc, entry)) {
      return this.settled(path, sha);
    }
    if (!(await this.free(path, doc, sha, entry === undefined || asked || this.mayWriteUnderTheirDraft(looked, path, entry)))) return;
    const batched = this.texts.get(sha);
    const main: MainFile = batched !== undefined ? { kind: "file", text: batched, sha } : await this.readMain(doc);
    if (main.kind !== "file" || !this.ctx.current()) return this.wait(path, sha);
    if (entry?.sha === main.sha) {
      said.matched = true;
      if (this.opening.has(path)) this.settleReason.set(path, "matched");
      if (entry.base !== main.sha) {
        this.keepAsBase(path, doc, main);
        entry.base = main.sha;
        this.rescan = true;
      }
      this.settleOwnSent(looked, path, entry, main.sha);
      return this.settled(path, main.sha);
    }
    if (!entry) return this.create(path, doc, main, said);
    const before = this.ctx.state.data.seen?.[path] ?? null;
    const unchanged = entry.sha === before || this.isUnchanged(path, entry);
    return unchanged ? this.update(path, doc, entry.sha, main, said) : this.merge(path, doc, entry, before, main, said);
  }

  private followsDraft(looked: Looked, path: string, doc: DocumentRef, entry: Pick<CacheEntry, "sent" | "sentTo">): boolean {
    const { ports } = this.ctx;
    const draft = looked.drafts?.byPath.get(path);
    const phase = ports.phaseOf(path);
    if (!draft || (NOTE_PHASE_POLICY[phase].blocksInbound && !(phase === "live" && this.isCleanDraftForMain(looked, path))) || ports.disconnected(doc) || ports.inGroup(path)) return false;
    return follows(draft, ports.login(), entry, ports.policy());
  }

  private mayWriteUnderTheirDraft(looked: Looked, path: string, entry: CacheEntry): boolean {
    const { ports } = this.ctx;
    const draft = looked.drafts?.byPath.get(path);
    const published = entry.sha === this.ctx.state.data.seen?.[path] || unchangedHere(entry);
    return published && draft !== undefined && !this.opening.has(path) && !ports.inGroup(path) && !follows(draft, ports.login(), entry, ports.policy());
  }

  private async readMain(doc: DocumentRef): Promise<MainFile> {
    this.reads++;
    return this.ctx.ports.gitFile(doc);
  }

  private async create(path: string, doc: DocumentRef, main: MainText, said: Said): Promise<void> {
    const { ports, activity } = this.ctx;
    await yieldQuiet(this.ctx);
    if (!this.ctx.current() || blocksInboundNow(ports, path)) return this.wait(path, main.sha);
    const permit = this.ctx.newFilePermit(path);
    if (permit === null) return this.wait(path, main.sha);
    activity.ownWrite(path);
    const made = await ports.vault.create(path, main.text, permit);
    if (made === "exists" && !ports.vault.exists(path)) {
      activity.notWritten(path);
      return this.holdCaseCollision(path, main.sha);
    }
    if (made !== "created") return this.unwritten(path, main.sha);
    this.caseIndex.add(path);
    await this.bring(path, main.text);
    this.keepAsBase(path, doc, main);
    this.settled(path, main.sha);
    said.created.push(path);
    this.came(said, path, "", main.text);
  }

  private async bring(path: string, text: string): Promise<void> {
    try {
      await this.ctx.ports.bringFor?.(path, text);
    } catch {
      this.ctx.ports.diagnose("the files of main's words could not be brought in");
    }
  }

  private came(said: Said, path: string, before: string, after: string): void {
    const shown = changesBetween(toLf(before), toLf(after));
    if (shown) said.came.push({ path, shown });
  }

  private async update(path: string, doc: DocumentRef, expected: string, main: MainText, said: Said): Promise<void> {
    const { ports, activity } = this.ctx;
    await yieldQuiet(this.ctx);
    if (!this.ctx.current() || blocksInboundNow(ports, path)) return this.wait(path, main.sha);
    activity.ownWrite(path);
    let before = "";
    let after = main.text;
    const written = await ports.vault.process(path, (current) => {
      before = current;
      if (blocksInboundNow(ports, path) || gitBlobShaOfText(current, hashAlgorithmOfOid(expected)) !== expected) return null;
      after = withBomAndEol(toLf(main.text), current);
      return after;
    });
    if (written !== "written") return this.refusedWrite(path, main.sha, written);
    await this.bring(path, after);
    this.came(said, path, before, after);
    this.keepAsBase(path, doc, main);
    delete this.ctx.state.data.endedOwn?.[path];
    this.settled(path, main.sha);
    said.updated.push(path);
    ports.landed?.(path);
  }

  private async merge(path: string, doc: DocumentRef, entry: CacheEntry, before: string | null, main: MainText, said: Said): Promise<void> {
    const { ports, activity } = this.ctx;
    const mine = await ports.vault.read(path);
    if (mine === null) return this.wait(path, main.sha);
    const endedOwn = this.ctx.state.data.endedOwn;
    const sentMatchesMain = (entry.sent ?? endedOwn?.[path]?.sent) === main.sha;
    const matched = entry.base ?? (this.ctx.state.data.guessed.includes(path) ? null : before);
    const base = sentMatchesMain
      ? toLf(main.text)
      : await matchedBase(
          matched,
          (sha) => {
            this.reads++;
            return ports.blobText(doc, sha);
          },
          () => ports.baseText(path, matched),
        );
    const result = mergeFile(path, base === null ? null : stripBom(base), stripBom(toLf(mine)), stripBom(toLf(main.text)), new Budget(400));
    if (result.kind === "conflict") return this.askPerson(path, doc, main, mine, result.review);
    const merged = withBomAndEol(result.text, mine);
    if (blocksInboundNow(ports, path)) return this.wait(path, main.sha);
    if (merged !== mine) {
      await yieldQuiet(this.ctx);
      if (!this.ctx.current() || blocksInboundNow(ports, path)) return this.wait(path, main.sha);
      activity.ownWrite(path);
      const written = await ports.vault.process(path, (current) => (current === mine && !blocksInboundNow(ports, path) ? merged : null));
      if (written !== "written") return this.refusedWrite(path, main.sha, written);
      await this.bring(path, merged);
      said.merged.push(path);
      this.came(said, path, mine, merged);
    } else this.rescan = true;
    this.keepAsBase(path, doc, main);
    delete endedOwn?.[path];
    if (sentMatchesMain) {
      ports.agreed(path, null);
      clearSent(entry);
    }
    this.settled(path, main.sha);
  }

  private askPerson(path: string, doc: DocumentRef, main: MainText, mine: string, review: ReviewPayload): void {
    if (this.ctx.ports.bound?.(path)) return this.wait(path, main.sha);
    if (this.declined.get(path) === main.sha || this.deciding.has(path)) return;
    if (!this.opening.has(path)) {
      this.announceLiveConflict(path, main.sha, false);
      return;
    }
    this.opening.delete(path);
    this.deciding.add(path);
    const { ports, activity } = this.ctx;
    this.queue = this.queue.then(async () => {
      try {
        if (!this.ctx.current() || this.abort.signal.aborted) return;
        if (ports.bound?.(path)) return void this.opening.add(path);
        const chosen = await ports.chooseWhatToKeep(buildReviewRequest(path, review, { other: "github", signal: this.abort.signal }));
        if (chosen === null) return void this.declined.set(path, main.sha);
        if (!this.ctx.current() || ports.bound?.(path)) return;
        const text = withBomAndEol(chosen, mine);
        activity.ownWrite(path);
        if ((await ports.vault.process(path, (current) => (current === mine ? text : null), { confirmed: true })) !== "written") {
          ports.notify(DRAFT_SAID.notApplied(lookedNoticeName(this.looked, path)));
          return this.unwritten(path, main.sha);
        }
        await this.bring(path, text);
        this.keepAsBase(path, doc, main);
        delete this.ctx.state.data.endedOwn?.[path];
        this.settled(path, main.sha);
        this.ctx.onResolved?.(path);
        this.ctx.state.save();
        ports.lookAgain();
      } catch {
        this.wait(path, main.sha);
      } finally {
        this.deciding.delete(path);
      }
    });
  }

  isPendingMove(path: string): boolean { return this.holds.isPendingMovePath(path); }
  isMovePair(from: string, to: string): boolean { return this.holds.isPendingMovePair(from, to); }

  private async move(move: PairedMove, said: Said): Promise<void> {
    const { ports, activity } = this.ctx;
    const [from, to] = [ports.documentFor(move.from), ports.documentFor(move.to)];
    if (!from || !to) return this.settled(move.from, null);
    if (ports.disconnected(from) || ports.disconnected(to)) {
      if (ports.disconnected(from)) this.holds.holdPausedRename(move.from, move.to);
      return;
    }
    this.holds.clearPausedRename(move.from);
    if (this.caseIndex.collision(move.to, move.from) !== null) return this.holdCaseCollision(move.to, move.sha, move.from);
    if (ports.bound?.(move.from) || ports.bound?.(move.to) || NOTE_PHASE_POLICY[ports.phaseOf(move.to)].blocksInbound || !(await this.freeForMove(move.from, from, move.sha))) return this.wait(move.from, move.sha);
    await yieldQuiet(this.ctx);
    const mirror = this.looked?.repo;
    if (!mirror || mirror.has(move.from) || mirror.get(move.to) !== move.sha || !this.ctx.current()) return this.wait(move.from, move.sha);
    const current = await ports.vault.read(move.from);
    if (blocksMoveFromNow(ports, move.from) || blocksInboundNow(ports, move.to) || current === null || gitBlobShaOfText(current, hashAlgorithmOfOid(move.held)) !== move.held || ports.vault.exists(move.to)) return this.wait(move.from, move.sha);
    activity.ownWrite(move.from, move.to);
    const moved = await ports.vault.rename(move.from, move.to);
    if (moved === "exists" && !ports.vault.exists(move.to)) {
      activity.notWritten(move.from, move.to);
      return this.holdCaseCollision(move.to, move.sha, move.from);
    }
    if (moved !== "renamed") return this.unwritten(move.from, move.sha, move.to);
    let [baseText, sha] = [current, move.sha];
    if (sha !== move.held) {
      const targetText = move.targetText ?? this.texts.get(move.sha) ?? trailingNewlineMatch(current, move.sha);
      if (targetText !== null) {
        if (targetText === current || !blocksInboundNow(ports, move.to)) baseText = targetText; else sha = move.held;
        if (targetText !== current && sha === move.sha) {
          activity.ownWrite(move.to);
          if ((await ports.vault.process(move.to, (disk) => (disk === current && !blocksInboundNow(ports, move.to) ? targetText : null))) !== "written") {
            activity.notWritten(move.to);
            if (blocksInboundNow(ports, move.to)) [baseText, sha] = [current, move.held];
          }
        }
      }
    }
    this.keepAsBase(move.to, to, { kind: "file", text: baseText, sha });
    await rewriteCanvasFileRefsOnRename(ports.vault, activity, this.ctx.state, ports.now(), move.from, move.to, (canvasPath) => {
      const pending = this.looked?.drafts?.byPath.get(canvasPath);
      if (!pending || pending.blob === null) return false;
      const cur = this.looked?.files.get(canvasPath);
      return cur === undefined || (cur.sha !== pending.blob && cur.same !== pending.blob);
    }, hashAlgorithmOfOid(sha));
    this.caseIndex.removeFile(move.from, (dir) => ports.vault.exists(dir));
    this.caseIndex.add(move.to);
    if (move.from !== move.to) ports.forgetDelete(move.from);
    this.settled(move.from, null);
    this.settled(move.to, sha);
    this.holds.landPendingMove(move.from);
    said.moved.push({ from: move.from, to: move.to });
  }

  private async remove(looked: Looked, path: string, sha: string, said: Said): Promise<void> {
    const { ports, state, activity } = this.ctx;
    const entry = looked.files.get(path);
    const doc = ports.documentFor(path);
    if (!entry) {
      if (doc && !looked.repo.has(path) && looked.deleted.some((gone) => gone.path === path)) ports.forgetDelete(path);
      return this.settled(path, null);
    }
    if (!doc) return this.settled(path, null);
    if (ports.disconnected(doc) || ports.bound?.(path)) return;
    if (entry.sha !== sha && !this.isUnchanged(path, entry)) {
      if (!state.data.kept.includes(path)) state.data.kept.push(path);
      const moved = this.pendingRenames.get(path);
      if (moved !== undefined && moved.sha === sha && state.noteRenameTold(path, moved.to, sha, ports.now())) {
        ports.notify(DRAFT_SAID.renameKept(...lookedRenamedNames(looked, path, moved.to), true));
      }
      this.reads++;
      if (moved === undefined && !(await this.kept.keep(looked, path, doc))) return this.wait(path, sha);
      return this.settled(path, null);
    }
    if (!(await this.free(path, doc, sha))) return;
    const mirror = looked.repo.get(path);
    if (mirror !== undefined) return this.settled(path, mirror);
    const liveDeleted = this.ctx.isLiveDeleted?.(path) === true;
    if (this.gone !== null) {
      const there = this.gone.get(path);
      if (there !== false || !this.ctx.current()) {
        if (liveDeleted) this.wake.at(2_000);
        else this.wait(path, sha);
        return;
      }
    } else {
      this.reads++;
      const main = await ports.gitFile(doc);
      if (main.kind === "file") return this.settled(path, main.sha);
      if (main.kind !== "absent" || !this.ctx.current()) {
        if (liveDeleted) this.wake.at(2_000);
        else this.wait(path, sha);
        return;
      }
    }
    await yieldQuiet(this.ctx);
    if (!this.ctx.current()) return this.wait(path, sha);
    if (await leftToOpenEditor(ports, path, entry.sha)) return this.wait(path, sha);
    activity.ownTrash(path);
    if (!(await ports.vault.trash(path, entry.sha))) return this.unwritten(path, sha);
    this.caseIndex.removeFile(path, (dir) => ports.vault.exists(dir));
    ports.forgetDelete(path);
    this.settled(path, null);
    if (!liveDeleted) said.trashed.push(fileName(path));
    else if (ports.deletesForGood?.() === true) said.trashedSpecgit.push(fileName(path));
  }
}
