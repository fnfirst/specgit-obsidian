import type { RenamedTarget } from "../auth/git-copy";
import { gitBlobShaOfText, hashAlgorithmOfOid, isEmptyBlob } from "../changes/blob-sha";
import { agreedOf, clearSent, RACY_MS, type CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { unchangedHere } from "../changes/unchanged-here";
import { type DocumentRef, lookedRenamedNames } from "../mapping";
import { sameLogin } from "../shared/review-flow";
import type { NotePhase } from "../status";
import { isBoilerplateBlob } from "./boilerplate-blobs";
import { blocksInboundNow } from "./draft-batch";
import type { DraftContext } from "./draft-inbound";
import { type Draft, draftKey, draftWriter, follows, isClean, type LeftAlone, matchesDraftIdentity } from "./draft-state";
import { EMPTY_BLOB, READS_PER_PASS } from "./inbound";
import { changeKey } from "./outbound";
import { rewriteCanvasFileRefsOnRename } from "./canvas-rename";
import { renamedWords } from "./rename-notice";
import { type NewFilePermit, RenameVerdicts, type Verdict } from "./rename-verdicts";
import { baseHeldByDraft } from "./same-base-draft";
import { runTellSiblingRename } from "./sibling-rename";
import { sameIgnoringTrailingNewlines, trailingNewlineMatch, trailingNewlineVariants } from "./text-match";
import { DRAFT_SAID } from "./words";

export const RENAME_HOLD_MS = 120_000;
export const RENAME_MISS_TTL_MS = 5 * 60_000;

const isOwnDraftAuthor = (draft: Pick<Draft, "by" | "lastBy">, login: string): boolean =>
  sameLogin(draft.by, login) && (draft.lastBy == null || sameLogin(draft.lastBy, login));

export interface RetiredInboundSource {
  readonly at: number;
  readonly blobs: ReadonlySet<string>;
  readonly prNumber: number | null;
  readonly branch: string | null;
  readonly author: string | null;
}

const prNumberFromSentTo = (sentTo: string | undefined): number | null => {
  const match = /^(?:pr|group):(\d+)$/.exec(sentTo ?? "");
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const branchFromSentTo = (sentTo: string | undefined): string | null => {
  if (!sentTo?.startsWith("branch:")) return null;
  const branch = sentTo.slice(7);
  return branch !== "" ? branch : null;
};

export const sentReview = (sentTo: string | undefined): Pick<RetiredInboundSource, "prNumber" | "branch"> => ({ prNumber: prNumberFromSentTo(sentTo), branch: branchFromSentTo(sentTo) });

export const captureRetiredInboundSource = (
  looked: Looked | null,
  path: string,
  now: number,
  renamedDraft?: Pick<Draft, "by" | "lastBy">,
): RetiredInboundSource => {
  const entry = looked?.files.get(path);
  const oldDraft = looked?.drafts?.byPath.get(path);
  const blobs = new Set<string>();
  for (const sha of [entry?.sha, entry?.sent, entry ? agreedOf(entry) : undefined, oldDraft?.blob]) {
    if (typeof sha === "string" && sha !== "") blobs.add(sha);
  }
  const sourceDraft = oldDraft ?? renamedDraft;
  return {
    at: now,
    blobs,
    prNumber: oldDraft?.prNumber ?? sentReview(entry?.sentTo).prNumber,
    branch: oldDraft?.branch ?? sentReview(entry?.sentTo).branch,
    author: sourceDraft ? (draftWriter(sourceDraft) ?? sourceDraft.by) : null,
  };
};

export const isFreshDraftAtRetired = (retired: RetiredInboundSource, draft: Draft | undefined): boolean => {
  if (!draft) return false;
  if (retired.prNumber !== null && draft.prNumber !== null && draft.prNumber !== retired.prNumber) return true;
  if (retired.branch !== null && draft.branch !== "" && draft.branch !== retired.branch) return true;
  const nextWriters = [draftWriter(draft), draft.by].filter((one): one is string => typeof one === "string" && one !== "");
  const retiredAuthor = retired.author;
  if (retiredAuthor !== null && nextWriters.some((one) => !sameLogin(one, retiredAuthor))) return true;
  if (draft.blob !== null && draft.blob !== "" && retired.blobs.size > 0 && !retired.blobs.has(draft.blob)) return true;
  return false;
};

const fileStateOf = (entry: Pick<CacheEntry, "sha" | "sent" | "sentTo">): string => `${entry.sha}\0${entry.sent ?? ""}\0${entry.sentTo ?? ""}`;
const targetKeyOf = (to: string, draft: Pick<Draft, "branch">): string => `${to}\0${draft.branch}`;

const isPublishedBytes = (entry: Pick<CacheEntry, "base">, blob: string | null): boolean => blob !== null && !isEmptyBlob(blob) && entry.base === blob;

const isRenamedFrom = (draft: Draft, from: string, to: string): boolean => draft.renamedFrom === from || draft.removes?.get(from) === to;
const isRemovedBy = (draft: Draft, from: string): boolean => draft.removes?.get(from) === null;

const isSameDraftIdentity = (a: Pick<Draft, "branch" | "prNumber">, b: Pick<Draft, "branch" | "prNumber">): boolean =>
  (a.branch !== "" && b.branch !== "" && a.branch === b.branch) || (a.prNumber !== null && b.prNumber !== null && a.prNumber === b.prNumber);

const listedAsOtherDraft = (byPath: ReadonlyMap<string, Draft>, from: string, draft: Pick<Draft, "branch" | "prNumber">): boolean => {
  const there = byPath.get(from);
  return there !== undefined && !isSameDraftIdentity(there, draft);
};

const hasConcurrentDraft = (looked: Looked, byPath: ReadonlyMap<string, Draft>, from: string, draft: Pick<Draft, "branch" | "prNumber">): boolean => {
  if (!looked.repo.has(from)) return false;
  const fromDraft = byPath.get(from);
  return fromDraft !== undefined && !isSameDraftIdentity(fromDraft, draft);
};

export const isRenameSourceOfOtherDraft = (
  looked: Pick<Looked, "files">,
  byPath: ReadonlyMap<string, Draft> | undefined,
  path: string,
  draft: Pick<Draft, "branch" | "prNumber">,
): { matched: boolean; targetAgreed: boolean } => {
  if (!byPath) return { matched: false, targetAgreed: false };
  let matched = false;
  for (const [to, other] of byPath) {
    if (to === path || isSameDraftIdentity(other, draft)) continue;
    if (isRenamedFrom(other, path, to) || isRemovedBy(other, path)) {
      matched = true;
      const target = looked.files.get(to);
      if (target !== undefined && (target.sent !== undefined || agreedOf(target) !== undefined)) {
        return { matched: true, targetAgreed: true };
      }
    }
  }
  return { matched, targetAgreed: false };
};

const isDraftOnly = (looked: Looked, byPath: ReadonlyMap<string, Draft>, from: string, entry: Pick<CacheEntry, "sent">, phase: NotePhase): boolean =>
  !looked.repo.has(from) && !byPath.has(from) && (entry.sent !== undefined || phase === "live");

const isSafeByteOnlyDraftRename = (
  looked: Looked,
  byPath: ReadonlyMap<string, Draft>,
  from: string,
  entry: Pick<CacheEntry, "sent" | "sentTo">,
  draft: Pick<Draft, "blob" | "by" | "lastBy" | "prNumber" | "inGroup" | "branch" | "removes">,
  login: string,
  phase: NotePhase,
  extraBoilerplate?: (sha: string) => boolean,
): boolean => {
  if (isBoilerplateBlob(draft.blob, extraBoilerplate) || listedAsOtherDraft(byPath, from, draft) || looked.repo.has(from)) return false;
  if (draft.removes !== undefined && draft.removes.has(from) && draft.removes.get(from) !== null) return false;
  if (matchesDraftIdentity(entry, draft)) return true;
  if (!looked.drafts?.level || !isOwnDraftAuthor(draft, login)) return false;
  return isDraftOnly(looked, byPath, from, entry, phase);
};

const bytesMatch = (entry: Pick<CacheEntry, "sha" | "sent" | "base">, blob: string | null): boolean =>
  blob !== null && !isEmptyBlob(blob) && (entry.sha === blob || entry.sent === blob || isPublishedBytes(entry, blob));

const isCleanRenameSource = (looked: Looked, byPath: ReadonlyMap<string, Draft>, from: string, to: string, entry: CacheEntry, draft: Draft): { exactBlob: boolean; clean: boolean } => {
  if (hasConcurrentDraft(looked, byPath, from, draft)) return { exactBlob: false, clean: false };
  const exactBlob = draft.blob !== null && !isEmptyBlob(draft.blob) && entry.sha === draft.blob;
  if (exactBlob) return { exactBlob: true, clean: true };
  const agreed = agreedOf(entry);
  const sameDraft =
    entry.sent !== undefined &&
    ((!looked.repo.has(from) &&
      (isRenamedFrom(draft, from, to) || (draft.blob !== null && !isEmptyBlob(draft.blob) && entry.sent === draft.blob))) ||
      (!byPath.has(from) && (entry.sentTo === undefined || entry.sentTo === draftKey(draft))));
  const clean = sameDraft
    ? isClean({ sha: entry.sha, ...(agreed !== undefined ? { agreed } : {}), unchanged: unchangedHere(entry) })
    : unchangedHere(entry);
  return { exactBlob: false, clean };
};

const indexByBytes = (files: Looked["files"]): Map<string, Array<[string, CacheEntry]>> => {
  const byBytes = new Map<string, Array<[string, CacheEntry]>>();
  const add = (key: string, pair: [string, CacheEntry]): void => {
    const list = byBytes.get(key);
    if (list) list.push(pair);
    else byBytes.set(key, [pair]);
  };
  for (const [path, entry] of files) {
    if (!isEmptyBlob(entry.sha)) add(entry.sha, [path, entry]);
    if (unchangedHere(entry) && isPublishedBytes(entry, entry.base) && entry.base !== entry.sha) add(entry.base!, [path, entry]);
  }
  return byBytes;
};

export interface RenameHost {
  ready(path: string, spend: boolean, pairing: boolean): boolean;
  wait(path: string): void;
  settled(path: string): void;
  leftAlone(looked: Looked, path: string, options?: { allowLive?: boolean; transientOnly?: boolean }): Promise<LeftAlone | null>;
  deferUnsaved(path: string): void;
  reads(): number;
  spendRead(): void;
  cutPass(): void;
  caseCollision(to: string, from: string): boolean;
  holdCaseCollision(path: string, key: string): void;
  holdRenamedKept(looked: Looked, path: string): void;
  holdPausedRename?(from: string, to: string): void;
  clearPausedRename?(from: string): void;
  pausedRenameTarget?(from: string): string | undefined;
  setPendingRenameTargets?(targets: ReadonlyMap<string, { from: string; paused: boolean }>): void;
  setVerdictMoves?(moves: ReadonlyArray<{ from: string | null; to: string }>): void;
  offerPausedRenameConflict?(from: string, to: string, draft: Draft): void;
  clearPausedRenameConflict?(from: string): void;
  forgetEnded(path: string): void;
  noteRenamed(from: string, to: string): void;
  noteRemoved(path: string): void;
  readonly awaiting: Map<string, { sent: string; to: string | null; agreed?: string; preSha?: string }>;
}

export class DraftRenames {
  private readonly since = new Map<string, number>();
  private readonly knownRenames = new Map<string, RenamedTarget>();
  private readonly noRenames = new Map<string, { state: string; targets: Set<string>; at: number }>();
  private readonly nlVariantCache = new Map<string, { sha: string; mtime: number; size: number; variants: Map<string, string> }>();

  private readonly rules: RenameVerdicts;

  constructor(
    private readonly ctx: DraftContext,
    private readonly host: RenameHost,
  ) {
    const { ports, state } = ctx;
    this.rules = new RenameVerdicts({
      now: () => ports.now(),
      lookAgain: () => ports.lookAgain(),
      inGroup: (path) => ports.inGroup(path),
      hasDocument: (path) => ports.documentFor(path) !== null,
      vaultHas: (path) => ports.vault.exists(path),
      movedAway: (path) => ports.movedAway?.(path) === true,
      keptBoth: (from, to) => Object.keys(state.data.renameTold ?? {}).some((key) => key.startsWith(`${from}|${to}|`)),
    });
  }

  verdicts(looked: Looked): ReadonlyMap<string, Verdict> {
    return this.rules.verdicts(looked);
  }

  permitNew(looked: Looked, to: string, draft: Draft, expires = true): NewFilePermit | null {
    return this.rules.permitNew(looked, to, draft, expires);
  }

  isConflictBlocked(looked: Looked, to: string, draft: Draft): boolean {
    return this.rules.isConflictBlocked(looked, to, draft);
  }

  permitUnrelated(path: string): NewFilePermit | null {
    return this.rules.permitUnrelated(path);
  }

  movedAway(path: string): boolean {
    return this.rules.movedAway(path);
  }

  dropSettled(looked: Looked, byPath: ReadonlyMap<string, Draft>): void {
    const now = this.ctx.ports.now();
    for (const path of this.since.keys()) if (!byPath.has(path) || looked.files.has(path)) this.since.delete(path);
    for (const [path, moved] of this.knownRenames) {
      if (!looked.files.has(path) || (byPath.has(path) && looked.repo.has(path))) {
        this.knownRenames.delete(path);
        continue;
      }
      let pending = false;
      for (const to of byPath.keys()) {
        if (!looked.files.has(to) && this.ctx.ports.documentFor(to)?.path === moved.path) {
          pending = true;
          break;
        }
      }
      if (!pending) this.knownRenames.delete(path);
    }
    for (const [path, missed] of this.noRenames) {
      const entry = looked.files.get(path);
      if (!entry || (byPath.has(path) && looked.repo.has(path)) || fileStateOf(entry) !== missed.state || now - missed.at >= RENAME_MISS_TTL_MS) {
        this.noRenames.delete(path);
      }
    }
    for (const [path, cached] of this.nlVariantCache) {
      const entry = looked.files.get(path);
      if (!entry || entry.sha !== cached.sha || entry.mtime !== cached.mtime || entry.size !== cached.size) {
        this.nlVariantCache.delete(path);
      }
    }
  }

  private async probeAbsent(from: string, fromDoc: DocumentRef, branch: string): Promise<"absent" | "present" | "wait"> {
    if (!this.host.ready(from, false, true) || this.host.reads() >= READS_PER_PASS) {
      if (this.host.reads() >= READS_PER_PASS) this.host.cutPass();
      return "wait";
    }
    this.host.spendRead();
    const old = await this.ctx.ports.draftFile(fromDoc, branch);
    if (!this.ctx.current()) return "present";
    if (old.kind === "absent") return "absent";
    if (old.kind === "file") return "present";
    this.host.wait(from);
    return "wait";
  }

  private cachedRename(
    from: string,
    state: string,
    targetKey: string,
    asked: Map<string, RenamedTarget | null | "unknown">,
  ): { hit: true; value: RenamedTarget | null | "wait" } | { hit: false } {
    const known = this.knownRenames.get(from);
    if (known !== undefined) return { hit: true, value: known };
    if (asked.has(from)) {
      const seen = asked.get(from);
      return { hit: true, value: seen === "unknown" ? "wait" : (seen ?? null) };
    }
    const missed = this.noRenames.get(from);
    if (missed !== undefined && missed.state === state && this.ctx.ports.now() - missed.at < RENAME_MISS_TTL_MS && missed.targets.has(targetKey)) {
      return { hit: true, value: null };
    }
    return { hit: false };
  }

  private async probeRenamedTo(
    from: string,
    entry: Pick<CacheEntry, "sha" | "sent" | "sentTo">,
    fromDoc: DocumentRef,
    targetKey: string,
    allTargets: ReadonlyArray<string>,
    asked: Map<string, RenamedTarget | null | "unknown">,
  ): Promise<RenamedTarget | null | "wait"> {
    const state = fileStateOf(entry);
    const cached = this.cachedRename(from, state, targetKey, asked);
    if (cached.hit) return cached.value;
    if (!this.ctx.ports.renamedTo) return null;
    if (!this.host.ready(from, false, true) || this.host.reads() >= READS_PER_PASS) {
      if (this.host.reads() >= READS_PER_PASS) this.host.cutPass();
      return "wait";
    }
    const now = this.ctx.ports.now();
    this.host.spendRead();
    const moved = await this.ctx.ports.renamedTo(fromDoc);
    if (!this.ctx.current()) return null;
    asked.set(from, moved);
    if (moved === "unknown") {
      this.host.wait(from);
      return "wait";
    }
    if (moved !== null) {
      this.noRenames.delete(from);
      this.knownRenames.set(from, moved);
    } else {
      this.noRenames.set(from, { state, targets: new Set(allTargets), at: now });
    }
    return moved;
  }

  private async findByRenamedToAsync(
    candidates: ReadonlyArray<{ from: string; entry: CacheEntry; fromDoc: DocumentRef; state: string }>,
    startAt: number,
    to: string,
    toDoc: DocumentRef,
    targetKey: string,
    allTargets: ReadonlyArray<string>,
    outPaths: ReadonlySet<string>,
    asked: Map<string, RenamedTarget | null | "unknown">,
    waitedBefore: boolean,
  ): Promise<[string, CacheEntry] | "wait" | null> {
    const { ports } = this.ctx;
    let waited = waitedBefore;
    for (let i = startAt; i < candidates.length; i++) {
      const { from, entry, fromDoc } = candidates[i]!;
      if (from === to || outPaths.has(from) || fromDoc.repo !== toDoc.repo) continue;
      if (entry.sent === undefined && ports.phaseOf(from) !== "live") continue;
      const moved = await this.probeRenamedTo(from, entry, fromDoc, targetKey, allTargets, asked);
      if (!this.ctx.current()) return null;
      if (moved === "wait") {
        waited = true;
        continue;
      }
      if (moved !== null && moved.path === toDoc.path) return [from, entry];
    }
    return waited ? "wait" : null;
  }

  private findByRenamedTo(
    looked: Looked,
    candidates: ReadonlyArray<{ from: string; entry: CacheEntry; fromDoc: DocumentRef; state: string }>,
    to: string,
    toDoc: DocumentRef,
    draft: Draft,
    allTargets: () => ReadonlyArray<string>,
    outPaths: ReadonlySet<string>,
    asked: Map<string, RenamedTarget | null | "unknown">,
  ): [string, CacheEntry] | "wait" | null | Promise<[string, CacheEntry] | "wait" | null> {
    const { ports } = this.ctx;
    if (!ports.renamedTo || !looked.drafts?.level || !follows(draft, ports.login(), undefined, ports.policy())) return null;
    const targetKey = targetKeyOf(to, draft);
    let waited = false;
    for (let i = 0; i < candidates.length; i++) {
      const { from, entry, fromDoc, state } = candidates[i]!;
      if (from === to || outPaths.has(from) || fromDoc.repo !== toDoc.repo) continue;
      if (entry.sent === undefined && ports.phaseOf(from) !== "live") continue;
      const cached = this.cachedRename(from, state, targetKey, asked);
      if (cached.hit) {
        if (cached.value === "wait") {
          waited = true;
          continue;
        }
        if (cached.value !== null && cached.value.path === toDoc.path) return [from, entry];
        continue;
      }
      return this.findByRenamedToAsync(candidates, i, to, toDoc, targetKey, allTargets(), outPaths, asked, waited);
    }
    return waited ? "wait" : null;
  }

  private isRenameCandidateFollows(looked: Looked, byPath: ReadonlyMap<string, Draft>, to: string, draft: Draft, from: string, entry: CacheEntry): boolean {
    const { ports } = this.ctx;
    if (from === to || ports.inGroup(from) || ports.documentFor(from) === null || this.host.caseCollision(to, from)) return false;
    const known = this.knownRenames.get(from);
    if (known !== undefined) return ports.documentFor(to)?.path === known.path;
    if (isRenamedFrom(draft, from, to)) return true;
    if (draft.renamedFrom !== undefined) return false;
    if (isRemovedBy(draft, from)) return draft.blob === null || bytesMatch(entry, draft.blob);
    if (matchesDraftIdentity(entry, draft) && !listedAsOtherDraft(byPath, from, draft)) return true;
    if (draft.blob === null) return looked.drafts?.level === true && isOwnDraftAuthor(draft, ports.login()) && entry.sent !== undefined && !byPath.has(from);
    if (isBoilerplateBlob(draft.blob, ports.isBoilerplateBlob)) return false;
    if (bytesMatch(entry, draft.blob)) {
      if (isSafeByteOnlyDraftRename(looked, byPath, from, entry, draft, ports.login(), ports.phaseOf(from), ports.isBoilerplateBlob)) return true;
      if (draft.removes === undefined && looked.drafts?.level === true && looked.repo.has(from) && !byPath.has(from)) return true;
    }
    return false;
  }

  private isRenameCandidate(looked: Looked, byPath: ReadonlyMap<string, Draft>, to: string, draft: Draft, from: string, entry: CacheEntry): boolean {
    const { ports } = this.ctx;
    if (!follows(draft, ports.login(), undefined, ports.policy())) return false;
    return this.isRenameCandidateFollows(looked, byPath, to, draft, from, entry);
  }

  private keepBothOnRename(
    looked: Looked,
    byPath: ReadonlyMap<string, Draft>,
    from: string,
    to: string,
    entry: CacheEntry,
    draft: Draft,
    out: { paths: Set<string> },
    editedLocally = true,
    noticeLooked: Looked = looked,
  ): void {
    const { ports, state } = this.ctx;
    const token = looked.repo.get(from) ?? state.data.seen?.[from] ?? draft.branch;
    if (state.noteRenameTold(from, to, token, ports.now())) {
      ports.notify(DRAFT_SAID.renameKept(...lookedRenamedNames(noticeLooked, from, to), editedLocally));
    }
    if (!byPath.has(from)) {
      if (entry.sent !== undefined) {
        ports.agreed(from, null);
        clearSent(entry);
      }
      this.ctx.clearOwnBlobs?.(from);
      this.host.forgetEnded(from);
      this.host.holdRenamedKept(looked, from);
      this.host.settled(from);
      out.paths.add(from);
    }
  }

  tellSiblingRename(looked: Looked, to: string, draft: Draft): Promise<void> {
    const env = { ports: this.ctx.ports, state: this.ctx.state, emptyBlob: EMPTY_BLOB, matchesDraftIdentity, listedAsOtherDraft, isRenamedFrom, isRemovedBy, isCleanRenameSource, hasConcurrentDraft, trailingNewlineMatch };
    return runTellSiblingRename(env, looked, to, draft);
  }

  async pair(looked: Looked, byPath: ReadonlyMap<string, Draft>, noticeLooked: Looked = looked): Promise<{ changed: number; paths: Set<string>; heldFrom: Set<string> }> {
    const { ports, activity, state } = this.ctx;
    const out = { changed: 0, paths: new Set<string>(), heldFrom: new Set<string>() };
    let byBytes: Map<string, Array<[string, CacheEntry]>> | null = null;
    let files: ReadonlyArray<[string, CacheEntry]> | null = null;
    let filesByBlob: Map<string, Array<[string, CacheEntry]>> | null = null;
    type ProbeCandidate = { from: string; entry: CacheEntry; fromDoc: DocumentRef; state: string };
    let probeIndex: {
      unlisted: ProbeCandidate[];
      laggedByBlob: Map<string, ProbeCandidate[]>;
      laggedByBranch: Map<string, ProbeCandidate[]>;
      laggedByPr: Map<number, ProbeCandidate[]>;
    } | null = null;
    let unlistedHoldCandidates: ReadonlyArray<[string, CacheEntry]> | null = null;
    const deletedPaths = looked.deleted.length > 0 ? new Set(looked.deleted.map((gone) => gone.path)) : null;
    const allFiles = (): ReadonlyArray<[string, CacheEntry]> => (files ??= [...looked.files]);
    const indexMatches = (): Map<string, Array<[string, CacheEntry]>> => {
      if (filesByBlob !== null) return filesByBlob;
      filesByBlob = new Map();
      const add = (key: string | null | undefined, pair: [string, CacheEntry]): void => {
        if (!key || isEmptyBlob(key)) return;
        const list = filesByBlob!.get(key);
        if (!list) filesByBlob!.set(key, [pair]);
        else if (list[list.length - 1] !== pair) list.push(pair);
      };
      for (const pair of allFiles()) {
        const entry = pair[1];
        add(entry.sha, pair);
        add(entry.sent, pair);
        add(entry.base, pair);
      }
      return filesByBlob;
    };
    const getUnlistedHoldCandidates = (): ReadonlyArray<[string, CacheEntry]> => {
      if (unlistedHoldCandidates !== null) return unlistedHoldCandidates;
      const list: Array<[string, CacheEntry]> = [];
      for (const pair of allFiles()) {
        const [from, entry] = pair;
        if (ports.inGroup(from) || ports.documentFor(from) === null) continue;
        if ((entry.sent !== undefined && !byPath.has(from)) || isDraftOnly(looked, byPath, from, entry, ports.phaseOf(from))) {
          list.push(pair);
        }
      }
      unlistedHoldCandidates = list;
      return list;
    };
    const getProbeIndex = () => {
      if (probeIndex !== null) return probeIndex;
      const unlisted: ProbeCandidate[] = [];
      const laggedByBlob = new Map<string, ProbeCandidate[]>();
      const laggedByBranch = new Map<string, ProbeCandidate[]>();
      const laggedByPr = new Map<number, ProbeCandidate[]>();
      const pushMap = <K,>(map: Map<K, ProbeCandidate[]>, key: K, item: ProbeCandidate): void => {
        const list = map.get(key);
        if (!list) map.set(key, [item]);
        else if (list[list.length - 1] !== item) list.push(item);
      };
      for (const [from, entry] of allFiles()) {
        if (ports.inGroup(from)) continue;
        const existingDraft = byPath.get(from);
        if (existingDraft !== undefined) {
          if (looked.repo.has(from) || entry.sent === undefined || (entry.sha !== entry.sent && agreedOf(entry) !== entry.sha)) continue;
          const fromDoc = ports.documentFor(from);
          if (!fromDoc) continue;
          const item: ProbeCandidate = { from, entry, fromDoc, state: fileStateOf(entry) };
          if (!isEmptyBlob(entry.sha)) pushMap(laggedByBlob, entry.sha, item);
          if (!isEmptyBlob(entry.sent)) pushMap(laggedByBlob, entry.sent, item);
          if (existingDraft.branch !== "") pushMap(laggedByBranch, existingDraft.branch, item);
          if (existingDraft.prNumber !== null) pushMap(laggedByPr, existingDraft.prNumber, item);
          continue;
        }
        if (entry.sent === undefined && looked.repo.has(from)) continue;
        const fromDoc = ports.documentFor(from);
        if (!fromDoc) continue;
        unlisted.push({ from, entry, fromDoc, state: fileStateOf(entry) });
      }
      probeIndex = { unlisted, laggedByBlob, laggedByBranch, laggedByPr };
      return probeIndex;
    };
    const getProbeCandidatesFor = (draft: Draft): ReadonlyArray<ProbeCandidate> => {
      const idx = getProbeIndex();
      const byBlob = draft.blob !== null && !isEmptyBlob(draft.blob) ? idx.laggedByBlob.get(draft.blob) : undefined;
      const byBranch = draft.branch !== "" ? idx.laggedByBranch.get(draft.branch) : undefined;
      const byPr = draft.prNumber !== null ? idx.laggedByPr.get(draft.prNumber) : undefined;
      if (!byBlob && !byBranch && !byPr) return idx.unlisted;
      const combined: ProbeCandidate[] = [...idx.unlisted];
      const added = new Set<string>(idx.unlisted.map((c) => c.from));
      for (const group of [byBlob, byBranch, byPr]) {
        if (!group) continue;
        for (const item of group) {
          if (added.has(item.from)) continue;
          added.add(item.from);
          combined.push(item);
        }
      }
      return combined;
    };
    let allTargets: ReadonlyArray<string> | null = null;
    const unmatchedTargets = (): ReadonlyArray<string> =>
      (allTargets ??= [...byPath]
        .filter(([path]) => !looked.files.has(path) && !looked.repo.has(path) && !(deletedPaths?.has(path) ?? false) && !ports.inGroup(path))
        .map(([path, one]) => targetKeyOf(path, one)));
    const askedRenames = new Map<string, RenamedTarget | null | "unknown">();
    const pendingTargets = new Map<string, { from: string; paused: boolean }>();
    const nlVariantsByPath = new Map<string, Map<string, string> | null>();
    if (byPath.size > 0 && ports.prepareBoilerplate) {
      const preparing = ports.prepareBoilerplate();
      if (preparing) {
        await preparing;
        if (!this.ctx.current()) return out;
      }
    }
    for (const [to, draft] of byPath) {
      if (!this.ctx.current()) break;
      if (looked.files.has(to)) {
        byBytes ??= indexByBytes(looked.files);
        out.changed += await this.repairPair(looked, byPath, byBytes, to, draft, out.paths, noticeLooked);
        continue;
      }
      if (ports.movedAway?.(to) === true) { out.paths.add(to); continue; }
      if (looked.repo.has(to) || (deletedPaths?.has(to) ?? false) || ports.wasDeletedLocally?.(to) === true || ports.isMoving?.(to) === true || ports.inGroup(to)) continue;
      const hold = (): void => {
        const since = this.since.get(to);
        if (since !== undefined && ports.now() - since > RENAME_HOLD_MS) return;
        if (!follows(draft, ports.login(), undefined, ports.policy())) return;
        let hasCandidate = false;
        let held = false;
        const checked = new Set<string>();
        const checkCandidate = (candidate: string, candidateEntry: CacheEntry): boolean => {
          if (checked.has(candidate)) return true;
          checked.add(candidate);
          if (!this.isRenameCandidateFollows(looked, byPath, to, draft, candidate, candidateEntry)) return true;
          if (!hasCandidate) {
            hasCandidate = true;
            if (!this.holding(to)) return false;
            held = true;
            out.paths.add(to);
            pendingTargets.set(to, { from: candidate, paused: false });
          }
          if (!byPath.has(candidate)) out.heldFrom.add(candidate);
          return true;
        };
        if (draft.renamedFrom !== undefined) {
          const e = looked.files.get(draft.renamedFrom);
          if (e && !checkCandidate(draft.renamedFrom, e)) return;
        }
        if (draft.removes) {
          for (const removedFrom of draft.removes.keys()) {
            const e = looked.files.get(removedFrom);
            if (e && !checkCandidate(removedFrom, e)) return;
          }
        }
        if (draft.blob !== null && !isEmptyBlob(draft.blob)) {
          for (const [candidate, candidateEntry] of indexMatches().get(draft.blob) ?? []) {
            if (!checkCandidate(candidate, candidateEntry)) return;
          }
        }
        for (const [candidate, candidateEntry] of getUnlistedHoldCandidates()) {
          if (!checkCandidate(candidate, candidateEntry)) return;
        }
        if (!held) return;
      };
      if (draft.blob === null) {
        hold();
        continue;
      }
      const eligible = ([from]: [string, CacheEntry]): boolean => from !== to && !out.paths.has(from) && ports.documentFor(from) !== null && !ports.inGroup(from);
      let nlMatchedText: string | null = null;
      let found =
        (draft.renamedFrom !== undefined || (draft.removes && draft.removes.size > 0)
          ? allFiles().find((pair) => eligible(pair) && isRenamedFrom(draft, pair[0], to))
          : undefined) ??
        (!isEmptyBlob(draft.blob)
          ? indexMatches()
              .get(draft.blob)
              ?.find(
                ([from, entry]) =>
                  eligible([from, entry]) &&
                  (isRemovedBy(draft, from) || isSafeByteOnlyDraftRename(looked, byPath, from, entry, draft, ports.login(), ports.phaseOf(from), ports.isBoilerplateBlob)),
              )
          : undefined);
      if (!found && !isEmptyBlob(draft.blob) && !isBoilerplateBlob(draft.blob, ports.isBoilerplateBlob) && follows(draft, ports.login(), undefined, ports.policy())) {
        const nlCandidates: Array<[string, CacheEntry]> = [];
        const nlSeen = new Set<string>();
        const pushNl = (pair: [string, CacheEntry]): void => {
          if (nlSeen.has(pair[0]) || !eligible(pair)) return;
          nlSeen.add(pair[0]);
          nlCandidates.push(pair);
        };
        if (draft.removes) {
          for (const [removedFrom, mappedTo] of draft.removes) {
            if (mappedTo !== null) continue;
            const e = looked.files.get(removedFrom);
            if (e) pushNl([removedFrom, e]);
          }
        }
        for (const pair of getUnlistedHoldCandidates()) {
          if (isSafeByteOnlyDraftRename(looked, byPath, pair[0], pair[1], draft, ports.login(), ports.phaseOf(pair[0]), ports.isBoilerplateBlob)) {
            pushNl(pair);
          }
        }
        for (const [candFrom, candEntry] of nlCandidates) {
          let variants = nlVariantsByPath.get(candFrom);
          let fromCache = variants !== undefined;
          if (variants === undefined) {
            const cached = this.nlVariantCache.get(candFrom);
            if (cached !== undefined && cached.sha === candEntry.sha && cached.mtime === candEntry.mtime && cached.size === candEntry.size && candEntry.at - candEntry.mtime > RACY_MS) {
              variants = cached.variants;
              nlVariantsByPath.set(candFrom, variants);
              fromCache = true;
            } else {
              const text = await ports.vault.read(candFrom);
              if (!this.ctx.current()) break;
              variants = text === null ? null : trailingNewlineVariants(text, hashAlgorithmOfOid(draft.blob));
              nlVariantsByPath.set(candFrom, variants);
              if (text !== null && variants !== null && variants.get(candEntry.sha) === text) {
                if (this.nlVariantCache.size >= 256) this.nlVariantCache.clear();
                this.nlVariantCache.set(candFrom, { sha: candEntry.sha, mtime: candEntry.mtime, size: candEntry.size, variants });
              }
            }
          }
          let variant = variants?.get(draft.blob) ?? null;
          if (variant !== null && fromCache) {
            const current = await ports.vault.read(candFrom);
            if (!this.ctx.current()) break;
            variants = current === null ? null : trailingNewlineVariants(current, hashAlgorithmOfOid(draft.blob));
            nlVariantsByPath.set(candFrom, variants);
            if (current === null || variants === null || variants.get(candEntry.sha) !== current) this.nlVariantCache.delete(candFrom);
            variant = variants?.get(draft.blob) ?? null;
          }
          if (variant !== null) {
            found = [candFrom, candEntry];
            nlMatchedText = variant;
            break;
          }
        }
      }
      let probeWaited = false;
      if (!found && ports.renamedTo && looked.drafts?.level) {
        const toDoc = ports.documentFor(to);
        if (toDoc) {
          const candidates = getProbeCandidatesFor(draft);
          if (candidates.length > 0) {
            const resolved = this.findByRenamedTo(looked, candidates, to, toDoc, draft, unmatchedTargets, out.paths, askedRenames);
            const matched = resolved instanceof Promise ? await resolved : resolved;
            if (!this.ctx.current()) break;
            if (matched === "wait") probeWaited = true;
            else if (matched !== null) found = matched;
          }
        }
      }
      if (!found) {
        if (probeWaited && this.holding(to)) {
          out.paths.add(to);
          let firstFrom = "";
          for (const [cand, res] of askedRenames) {
            if (res === "unknown") {
              if (firstFrom === "") firstFrom = cand;
              if (!byPath.has(cand)) out.heldFrom.add(cand);
            }
          }
          pendingTargets.set(to, { from: firstFrom, paused: false });
        } else {
          hold();
        }
        continue;
      }
      const [from, entry] = found;
      const [fromDoc, toDoc] = [ports.documentFor(from), ports.documentFor(to)];
      if (!fromDoc || !toDoc || !follows(draft, ports.login(), undefined, ports.policy())) continue;
      if (this.host.caseCollision(to, from)) {
        this.host.holdCaseCollision(to, draft.blob ?? draft.branch);
        out.paths.add(from);
        out.paths.add(to);
        continue;
      }
      if (ports.bound?.(from) && this.holding(to)) {
        pendingTargets.set(to, { from, paused: false });
        out.paths.add(to);
        if (!byPath.has(from)) out.heldFrom.add(from);
        continue;
      }
      const probed = await this.probeAbsent(from, fromDoc, draft.branch);
      if (!this.ctx.current()) break;
      if (ports.movedAway?.(to) === true || ports.isMoving?.(to) === true) { out.paths.add(to); continue; }
      if (probed !== "absent") {
        if (probed === "wait") {
          pendingTargets.set(to, { from, paused: false });
          out.paths.add(to);
          if (!byPath.has(from)) out.heldFrom.add(from);
        }
        continue;
      }
      if (ports.disconnected(fromDoc)) {
        this.host.holdPausedRename?.(from, to);
        pendingTargets.set(to, { from, paused: true });
        out.paths.add(to);
        if (!byPath.has(from)) out.heldFrom.add(from);
        continue;
      }
      const concurrentAtSource = hasConcurrentDraft(looked, byPath, from, draft);
      let { exactBlob, clean } = isCleanRenameSource(looked, byPath, from, to, entry, draft);
      if (!concurrentAtSource && !exactBlob && draft.blob !== null && !isEmptyBlob(draft.blob)) {
        if (nlMatchedText === null) {
          const localText = await ports.vault.read(from);
          if (!this.ctx.current()) break;
          if (localText !== null) nlMatchedText = trailingNewlineMatch(localText, draft.blob);
        }
        if (nlMatchedText !== null) {
          exactBlob = true;
          clean = true;
        }
      }
      if (!clean && !concurrentAtSource) {
        const held = await baseHeldByDraft(ports, this.host, from, entry, toDoc, draft);
        if (!this.ctx.current()) break;
        if (held === "wait" && this.holding(to)) {
          this.host.wait(from);
          pendingTargets.set(to, { from, paused: false });
          out.paths.add(to);
          if (!byPath.has(from)) out.heldFrom.add(from);
          continue;
        }
        if (held === true) exactBlob = clean = true;
      }
      const wasPaused = this.host.pausedRenameTarget?.(from) === to;
      if (!clean) {
        if (concurrentAtSource && entry.sent === undefined && unchangedHere(entry)) continue;
        if (wasPaused) {
          this.host.offerPausedRenameConflict?.(from, to, draft);
          pendingTargets.set(to, { from, paused: false });
          out.paths.add(to);
          if (!byPath.has(from)) out.heldFrom.add(from);
          continue;
        }
        const left = await this.host.leftAlone(looked, from, { transientOnly: true });
        if (!this.ctx.current()) break;
        if (left !== null && this.holding(to)) {
          if (left === "unsaved") this.host.deferUnsaved(from);
          pendingTargets.set(to, { from, paused: false });
          out.paths.add(to);
          if (!byPath.has(from)) out.heldFrom.add(from);
          continue;
        }
        this.keepBothOnRename(looked, byPath, from, to, entry, draft, out, !unchangedHere(entry), noticeLooked);
        continue;
      }
      if (wasPaused) {
        this.host.clearPausedRename?.(from);
        this.host.clearPausedRenameConflict?.(from);
      }
      const left = await this.host.leftAlone(looked, from, { allowLive: true });
      if (!this.ctx.current()) break;
      if (left !== null) {
        if (this.holding(to)) {
          if (left === "unsaved") this.host.deferUnsaved(from);
          pendingTargets.set(to, { from, paused: false });
          out.paths.add(to);
          if (!byPath.has(from)) out.heldFrom.add(from);
          continue;
        }
        this.keepBothOnRename(looked, byPath, from, to, entry, draft, out, left === "unsaved", noticeLooked);
        continue;
      }
      if (ports.movedAway?.(to) === true || ports.isMoving?.(to) === true) { out.paths.add(to); continue; }
      activity.ownWrite(from, to);
      const moved = await ports.vault.rename(from, to);
      if (moved !== "renamed") {
        activity.notWritten(from, to);
        if (moved === "exists" && !ports.vault.exists(to)) {
          this.host.holdCaseCollision(to, draft.blob ?? draft.branch);
          out.paths.add(from);
          out.paths.add(to);
          continue;
        }
        this.host.wait(from);
        pendingTargets.set(to, { from, paused: false });
        out.paths.add(to);
        if (!byPath.has(from)) out.heldFrom.add(from);
        continue;
      }
      let finalSha = entry.sha;
      if (nlMatchedText !== null) {
        const targetText = nlMatchedText;
        const afterMove = await ports.vault.read(to);
        if (!blocksInboundNow(ports, to) && afterMove !== null && afterMove !== targetText && trailingNewlineMatch(afterMove, draft.blob) === targetText) {
          activity.ownWrite(to);
          if ((await ports.vault.process(to, (cur) => (cur === afterMove && !blocksInboundNow(ports, to) ? targetText : null))) === "written") {
            finalSha = gitBlobShaOfText(targetText, hashAlgorithmOfOid(draft.blob));
          } else {
            activity.notWritten(to);
          }
        }
      }
      this.nlVariantCache.delete(from);
      if (from !== to && !looked.repo.has(from)) ports.forgetDelete(from);
      this.host.noteRenamed(from, to);
      this.ctx.renameOwnBlobs?.(from, to);
      state.data.committed.push(changeKey({ kind: "new", path: to }), changeKey({ kind: "renamed", path: to, from }));
      ports.agreed(from, null);
      this.host.forgetEnded(from);
      this.host.settled(from);
      const awaitingSent = exactBlob ? draft.blob : (entry.sent ?? entry.base ?? entry.sha);
      const agreement = { sent: awaitingSent, to: draftKey(draft), agreed: finalSha };
      ports.agreed(to, agreement);
      this.host.awaiting.set(to, { ...agreement, ...(finalSha !== entry.sha ? { preSha: entry.sha } : {}) });
      const updatedCanvases = await rewriteCanvasFileRefsOnRename(ports.vault, activity, state, ports.now(), from, to, (canvasPath) => {
        const pending = looked.drafts?.byPath.get(canvasPath);
        if (!pending || pending.blob === null) return false;
        const cur = looked.files.get(canvasPath);
        return cur === undefined || (cur.sha !== pending.blob && cur.same !== pending.blob);
      }, hashAlgorithmOfOid(draft.blob));
      if (from !== to) ports.notify(await renamedWords(ports, this.knownRenames.get(from), from, to, draft, noticeLooked));
      out.paths.add(from);
      out.paths.add(to);
      out.changed += 1 + updatedCanvases;
    }
    this.host.setPendingRenameTargets?.(pendingTargets);
    return out;
  }

  publishMoving(looked: Looked): void {
    const byPath = looked.drafts?.byPath;
    const moving: Array<{ from: string | null; to: string }> = [];
    for (const [to, verdict] of this.rules.verdicts(looked)) {
      if (this.ctx.ports.vault.exists(to)) continue;
      if (verdict.kind === "move") moving.push({ from: verdict.from, to });
      else if (verdict.kind === "wait") moving.push({ from: byPath?.get(to)?.renamedFrom ?? null, to });
    }
    this.host.setVerdictMoves?.(moving);
  }

  mayBeRename(looked: Looked, byPath: ReadonlyMap<string, Draft>, to: string, draft: Draft): boolean {
    const { ports } = this.ctx;
    if (!follows(draft, ports.login(), undefined, ports.policy())) return false;
    for (const [from, entry] of looked.files) {
      if (this.isRenameCandidateFollows(looked, byPath, to, draft, from, entry)) return true;
    }
    return false;
  }

  moving(looked: Looked, path: string, entry: Pick<CacheEntry, "sha" | "sent" | "sentTo" | "base">): boolean {
    const { ports } = this.ctx;
    const now = ports.now();
    const byPath = looked.drafts?.byPath;
    if (!byPath) return false;
    const fromDoc = ports.documentFor(path);
    const knownTarget = this.knownRenames.get(path)?.path;
    for (const [to, draft] of byPath) {
      if (to === path || looked.files.has(to) || hasConcurrentDraft(looked, byPath, path, draft)) continue;
      if (!follows(draft, ports.login(), undefined, ports.policy())) continue;
      if (isRenamedFrom(draft, path, to)) return true;
      const toDoc = ports.documentFor(to);
      if (fromDoc && toDoc && knownTarget !== undefined && knownTarget === toDoc.path) return true;
      if ((isRemovedBy(draft, path) || isSafeByteOnlyDraftRename(looked, byPath, path, entry, draft, ports.login(), ports.phaseOf(path))) && bytesMatch(entry, draft.blob)) return true;
      if ((draft.blob === null || (!looked.repo.has(to) && isSafeByteOnlyDraftRename(looked, byPath, path, entry, draft, ports.login(), ports.phaseOf(path)))) && (this.since.get(to) ?? now) + RENAME_HOLD_MS >= now) return true;
    }
    return false;
  }

  holding(to: string): boolean {
    const now = this.ctx.ports.now();
    const since = this.since.get(to) ?? now;
    this.since.set(to, since);
    return now - since <= RENAME_HOLD_MS;
  }

  private async repairPair(looked: Looked, byPath: ReadonlyMap<string, Draft>, byBytes: ReadonlyMap<string, Array<[string, CacheEntry]>>, to: string, draft: Draft, paths: Set<string>, noticeLooked: Looked = looked): Promise<number> {
    const { ports, activity } = this.ctx;
    const at = looked.files.get(to);
    if (!at || ports.inGroup(to) || looked.repo.has(to)) return 0;
    const toDoc = ports.documentFor(to);
    const candidates: Array<[string, CacheEntry]> = [...(byBytes.get(at.sha) ?? [])];
    const seenCand = new Set(candidates.map(([p]) => p));
    if (draft.removes) {
      for (const removedFrom of draft.removes.keys()) {
        if (seenCand.has(removedFrom)) continue;
        const e = looked.files.get(removedFrom);
        if (e) {
          seenCand.add(removedFrom);
          candidates.push([removedFrom, e]);
        }
      }
    }
    let toText: string | null | undefined;
    for (const [from, entry] of candidates) {
      const sameReview = entry.sha === at.sha && matchesDraftIdentity(entry, draft);
      const removed = isRenamedFrom(draft, from, to) || isRemovedBy(draft, from) || sameReview;
      const provenDraftRename = !looked.repo.has(from) && toDoc !== null && this.knownRenames.get(from)?.path === toDoc.path;
      if (from === to || (!removed && !provenDraftRename) || paths.has(from) || ports.inGroup(from) || hasConcurrentDraft(looked, byPath, from, draft)) continue;
      if (entry.sha !== at.sha) {
        toText = toText === undefined ? await ports.vault.read(to) : toText;
        const fromText = toText !== null ? await ports.vault.read(from) : null;
        if (!this.ctx.current()) return 0;
        if (toText === null || fromText === null || !sameIgnoringTrailingNewlines(fromText, toText)) continue;
      } else if (entry.sent === undefined && at.sha !== draft.blob) continue;
      const fromDoc = ports.documentFor(from);
      let { clean } = isCleanRenameSource(looked, byPath, from, to, entry, draft);
      if (!clean && entry.sha !== at.sha) clean = true;
      if (!fromDoc || !follows(draft, ports.login(), undefined, ports.policy()) || !clean) continue;
      const probed = await this.probeAbsent(from, fromDoc, draft.branch);
      if (!this.ctx.current()) return 0;
      if (probed !== "absent") continue;
      const left = await this.host.leftAlone(looked, from, { allowLive: true });
      if (!this.ctx.current()) return 0;
      if (left !== null) {
        if (left === "unsaved") this.host.deferUnsaved(from);
        continue;
      }
      activity.ownTrash(from);
      if (!(await ports.vault.trash(from, entry.sha))) {
        activity.notWritten(from);
        this.host.wait(from);
        continue;
      }
      if (!looked.repo.has(from)) ports.forgetDelete(from);
      this.host.noteRemoved(from);
      const updatedCanvases = await rewriteCanvasFileRefsOnRename(ports.vault, activity, this.ctx.state, ports.now(), from, to, (canvasPath) => looked.drafts?.byPath.has(canvasPath) === true, hashAlgorithmOfOid(entry.sha));
      ports.agreed(from, null);
      this.ctx.clearOwnBlobs?.(from);
      this.host.forgetEnded(from);
      this.host.settled(from);
      if (sameReview && !isRenamedFrom(draft, from, to) && !isRemovedBy(draft, from)) ports.notify(await renamedWords(ports, this.knownRenames.get(from), from, to, draft, noticeLooked));
      paths.add(from);
      return 1 + updatedCanvases;
    }
    return 0;
  }
}
