import type { LocalState } from "../disk/bases";
import { type HashAlgorithm, isGitOid, isOidForAlgorithm, parseHashAlgorithm } from "../changes/blob-sha";
import type { Looked } from "../changes/model-types";
import { hashText } from "../hash";
import { type MovedReview, readMovedReviews } from "./moved-reviews";

const HOLD_REASONS = ["closed", "stopped", "ended", "closedElsewhere", "removedOnBranch", "reopenedAfterDelete", "flurry", "github", "tries", "deleted", "baseline", "caseCollision"] as const;

export type StayHoldReason = (typeof HOLD_REASONS)[number];

export interface StayGitMark {
  head: string | null;
  count: number;
  lastTo: string | null;
  stash: number | null;
}

export interface StayData {
  v: 1;
  hashAlgorithm?: HashAlgorithm;
  baseline: string[] | null;
  baselinePending?: true;
  seen: Record<string, string> | null;
  guessed: string[];
  committed: string[];
  held: string[];
  kept: string[];
  burst: string[];
  heldShas?: Record<string, string>;
  editsHeld?: Record<string, string>;
  endedOwn?: Record<string, { sent: string; ended: "published" | "discarded"; base?: string | null; closedByMe?: boolean }>;
  typed?: Record<string, { sha: string; at: number }>;
  roomWrote?: Record<string, string[]>;
  ownBlobs?: Record<string, string[]>;
  heldWhy?: Record<string, StayHoldReason>;
  flurryUntil?: Record<string, number>;
  deletedAt?: Record<string, number>;
  deletedLocally?: Record<string, number>;
  offerTold?: number;
  offerDismissed?: string[];
  closedElsewhereMeta?: Record<string, { at: number; pr?: string; blob?: string }>;
  caseHeld?: Record<string, string>;
  attachments?: Record<string, { problems: Array<{ name: string; why: string; server?: true }>; tries: number }>;
  gitMark?: StayGitMark;
  renameTold?: Record<string, number>;
  conflictTold?: Record<string, string>;
  foreignOrigins?: string[];
  movedReviews?: MovedReview[];
}

export const ATTACHMENTS_KEPT = 100;
export const ATTACHMENTS_PER_NOTE = 50;
const WORDS_MAX = 300;

export const TYPED_KEPT = 200;
export const RENAME_TOLD_KEPT = 200;
export const CONFLICT_TOLD_KEPT = 200;
export const STAY_SAVE_DEBOUNCE_MS = 30_000;
export const MAX_SEEN = 50_000;
export const ENDED_OWN_KEPT = 500;
export const MAX_DELETED_AT = 5_000;

export type StaySaveScheduler = (run: () => void, ms: number) => () => void;

const defaultSchedule: StaySaveScheduler = (run, ms) => {
  const timer = window.setTimeout(run, ms);
  return () => window.clearTimeout(timer);
};

function capRecord<T>(record: Record<string, T> | undefined | null, max: number): void {
  if (!record) return;
  const keys = Object.keys(record);
  if (keys.length <= max) return;
  for (const old of keys.slice(0, keys.length - max)) delete record[old];
}

function capByTimestamp<T>(record: Record<string, T> | undefined, max: number, at: (value: T) => number): void {
  if (!record) return;
  const keys = Object.keys(record);
  if (keys.length <= max) return;
  for (const old of keys.sort((a, b) => at(record[a]!) - at(record[b]!)).slice(0, keys.length - max)) delete record[old];
}

const empty = (): StayData => ({ v: 1, baseline: null, seen: null, guessed: [], committed: [], held: [], kept: [], burst: [] });

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function readGitMark(one: unknown): StayGitMark | undefined {
  if (typeof one !== "object" || one === null || Array.isArray(one)) return undefined;
  const mark = one as { head?: unknown; count?: unknown; lastTo?: unknown; stash?: unknown };
  if (mark.head !== null && typeof mark.head !== "string") return undefined;
  if (!Number.isInteger(mark.count) || (mark.count as number) < 0) return undefined;
  if (mark.lastTo !== null && typeof mark.lastTo !== "string") return undefined;
  if (mark.stash !== null && (typeof mark.stash !== "number" || !Number.isFinite(mark.stash))) return undefined;
  return { head: mark.head, count: mark.count as number, lastTo: mark.lastTo, stash: mark.stash };
}

function read(stored: unknown): StayData {
  if (typeof stored !== "object" || stored === null) return empty();
  const record = stored as Record<string, unknown>;
  if (record.v !== 1) return empty();
  const seen = typeof record.seen === "object" && record.seen !== null && !Array.isArray(record.seen) && Object.values(record.seen).every((sha) => typeof sha === "string") ? (record.seen as Record<string, string>) : null;
  const shas = record.heldShas;
  const heldShas = typeof shas === "object" && shas !== null && !Array.isArray(shas) && Object.values(shas).every((sha) => typeof sha === "string") ? { heldShas: shas as Record<string, string> } : {};
  const held = record.editsHeld;
  const editsHeld = typeof held === "object" && held !== null && !Array.isArray(held) && Object.values(held).every((sha) => typeof sha === "string") ? { editsHeld: held as Record<string, string> } : {};
  const ended = record.endedOwn;
  const endedOwn =
    typeof ended === "object" &&
    ended !== null &&
    !Array.isArray(ended) &&
    Object.values(ended).every(
      (one) =>
        typeof one === "object" &&
        one !== null &&
        typeof (one as { sent?: unknown }).sent === "string" &&
        ((one as { ended?: unknown }).ended === "published" || (one as { ended?: unknown }).ended === "discarded") &&
        ((one as { base?: unknown }).base === undefined || (one as { base?: unknown }).base === null || typeof (one as { base?: unknown }).base === "string") &&
        ((one as { closedByMe?: unknown }).closedByMe === undefined || typeof (one as { closedByMe?: unknown }).closedByMe === "boolean"),
    )
      ? { endedOwn: ended as Record<string, { sent: string; ended: "published" | "discarded"; base?: string | null; closedByMe?: boolean }> }
      : {};
  const typedAt = record.typed;
  const typed =
    typeof typedAt === "object" && typedAt !== null && !Array.isArray(typedAt) && Object.values(typedAt).every((one) => typeof one === "object" && one !== null && typeof (one as { sha?: unknown }).sha === "string" && typeof (one as { at?: unknown }).at === "number")
      ? { typed: typedAt as Record<string, { sha: string; at: number }> }
      : {};
  const remote = record.roomWrote;
  const roomWrote = typeof remote === "object" && remote !== null && !Array.isArray(remote) && Object.values(remote).every(isStrings) ? { roomWrote: remote as Record<string, string[]> } : {};
  const own = record.ownBlobs;
  const ownBlobs = typeof own === "object" && own !== null && !Array.isArray(own) && Object.values(own).every(isStrings) ? { ownBlobs: own as Record<string, string[]> } : {};
  const why = record.heldWhy;
  const heldWhy = typeof why === "object" && why !== null && !Array.isArray(why) && Object.values(why).every((one) => typeof one === "string" && (HOLD_REASONS as readonly string[]).includes(one)) ? { heldWhy: why as NonNullable<StayData["heldWhy"]> } : {};
  const flurry = record.flurryUntil;
  const flurryUntil = typeof flurry === "object" && flurry !== null && !Array.isArray(flurry) && Object.values(flurry).every((at) => typeof at === "number" && Number.isFinite(at)) ? { flurryUntil: flurry as Record<string, number> } : {};
  const gone = record.deletedAt;
  const deletedAt = typeof gone === "object" && gone !== null && !Array.isArray(gone) && Object.values(gone).every((at) => typeof at === "number" && Number.isFinite(at)) ? { deletedAt: gone as Record<string, number> } : {};
  const goneLocally = record.deletedLocally;
  const deletedLocally = typeof goneLocally === "object" && goneLocally !== null && !Array.isArray(goneLocally) && Object.values(goneLocally).every((at) => typeof at === "number" && Number.isFinite(at)) ? { deletedLocally: goneLocally as Record<string, number> } : {};
  const toldCount = record.offerTold;
  const offerTold = typeof toldCount === "number" && Number.isInteger(toldCount) && toldCount >= 0 ? { offerTold: toldCount } : {};
  const offerDismissed = isStrings(record.offerDismissed) ? { offerDismissed: record.offerDismissed } : {};
  const closedRaw = record.closedElsewhereMeta;
  const isClosedMeta = (one: unknown): boolean =>
    typeof one === "object" &&
    one !== null &&
    typeof (one as { at?: unknown }).at === "number" &&
    Number.isFinite((one as { at: number }).at) &&
    ((one as { pr?: unknown }).pr === undefined || typeof (one as { pr?: unknown }).pr === "string") &&
    ((one as { blob?: unknown }).blob === undefined || typeof (one as { blob?: unknown }).blob === "string");
  const closedElsewhereMeta =
    typeof closedRaw === "object" && closedRaw !== null && !Array.isArray(closedRaw) && Object.values(closedRaw).every(isClosedMeta)
      ? { closedElsewhereMeta: closedRaw as NonNullable<StayData["closedElsewhereMeta"]> }
      : {};
  const caseMap = record.caseHeld;
  const caseHeld = typeof caseMap === "object" && caseMap !== null && !Array.isArray(caseMap) && Object.values(caseMap).every((sha) => typeof sha === "string") ? { caseHeld: caseMap as Record<string, string> } : {};
  const left = record.attachments;
  const isProblem = (one: unknown): boolean => typeof one === "object" && one !== null && typeof (one as { name?: unknown }).name === "string" && (one as { name: string }).name.length <= WORDS_MAX && typeof (one as { why?: unknown }).why === "string" && (one as { why: string }).why.length <= WORDS_MAX && ((one as { server?: unknown }).server === undefined || (one as { server?: unknown }).server === true);
  const isKept = (one: unknown): boolean => typeof one === "object" && one !== null && Array.isArray((one as { problems?: unknown }).problems) && (one as { problems: unknown[] }).problems.length > 0 && (one as { problems: unknown[] }).problems.length <= ATTACHMENTS_PER_NOTE && (one as { problems: unknown[] }).problems.every(isProblem) && Number.isInteger((one as { tries?: unknown }).tries) && (one as { tries: number }).tries >= 0 && (one as { tries: number }).tries <= 20;
  const attachments = typeof left === "object" && left !== null && !Array.isArray(left) && Object.keys(left).length <= ATTACHMENTS_KEPT && Object.values(left).every(isKept) ? { attachments: left as NonNullable<StayData["attachments"]> } : {};
  const parsedMark = readGitMark(record.gitMark);
  const gitMark = parsedMark !== undefined ? { gitMark: parsedMark } : {};
  const renamed = record.renameTold;
  const renameTold = typeof renamed === "object" && renamed !== null && !Array.isArray(renamed) && Object.values(renamed).every((at) => typeof at === "number" && Number.isFinite(at)) ? { renameTold: renamed as Record<string, number> } : {};
  const told = record.conflictTold;
  const conflictTold = typeof told === "object" && told !== null && !Array.isArray(told) && Object.values(told).every((pair) => typeof pair === "string") ? { conflictTold: told as Record<string, string> } : {};
  const foreignOrigins = isStrings(record.foreignOrigins) ? { foreignOrigins: record.foreignOrigins } : {};
  const baselinePending = record.baselinePending === true ? { baselinePending: true as const } : {};
  const parsedAlgo = parseHashAlgorithm(record.hashAlgorithm);
  const hashAlgorithm = parsedAlgo !== undefined ? { hashAlgorithm: parsedAlgo } : {};
  const out: StayData = { v: 1, baseline: isStrings(record.baseline) ? record.baseline : null, seen, guessed: isStrings(record.guessed) ? record.guessed : [], committed: isStrings(record.committed) ? record.committed : [], held: isStrings(record.held) ? record.held : [], kept: isStrings(record.kept) ? record.kept : [], burst: isStrings(record.burst) ? record.burst : [] };
  Object.assign(out, hashAlgorithm, baselinePending, heldShas, editsHeld, endedOwn, typed, roomWrote, ownBlobs, heldWhy, flurryUntil, deletedAt, deletedLocally, offerTold, offerDismissed, closedElsewhereMeta, caseHeld, attachments, gitMark, renameTold, conflictTold, foreignOrigins, readMovedReviews(record.movedReviews));
  return out;
}

export class StayState {
  data: StayData;
  private readonly key: string;
  private dead = false;
  private dirty = false;
  private pendingSave: (() => void) | null = null;
  private written: string;
  private toldChecked = false;

  constructor(
    place: string,
    private readonly state: LocalState,
    private readonly schedule: StaySaveScheduler = defaultSchedule,
    private readonly debounceMs: number = STAY_SAVE_DEBOUNCE_MS,
    private readonly quietWaitMs: () => number = () => 0,
  ) {
    this.key = `specgit-stay-${hashText(place)}`;
    try {
      this.data = read(this.state.load(this.key));
    } catch {
      this.data = empty();
    }
    this.prune();
    this.written = JSON.stringify(this.data);
  }

  isDirty(): boolean {
    return this.dirty;
  }

  reconcileHashAlgorithm(algo: HashAlgorithm): boolean {
    if (this.data.hashAlgorithm === algo) return false;
    const mismatch = (value: string): boolean => isGitOid(value) && !isOidForAlgorithm(value, algo);
    const pruneMap = (record: Record<string, string> | undefined | null): void => {
      if (!record) return;
      for (const [path, sha] of Object.entries(record)) {
        if (mismatch(sha)) delete record[path];
      }
    };
    const pruneLists = (record: Record<string, string[]> | undefined): void => {
      if (!record) return;
      for (const [path, shas] of Object.entries(record)) {
        const kept = shas.filter((sha) => !mismatch(sha));
        if (kept.length === 0) delete record[path];
        else if (kept.length !== shas.length) record[path] = kept;
      }
    };
    pruneMap(this.data.seen);
    pruneMap(this.data.heldShas);
    pruneMap(this.data.editsHeld);
    pruneMap(this.data.caseHeld);
    if (this.data.endedOwn) {
      for (const [path, one] of Object.entries(this.data.endedOwn)) {
        if (mismatch(one.sent) || (typeof one.base === "string" && mismatch(one.base))) delete this.data.endedOwn[path];
      }
    }
    if (this.data.typed) {
      for (const [path, one] of Object.entries(this.data.typed)) {
        if (mismatch(one.sha)) delete this.data.typed[path];
      }
    }
    pruneLists(this.data.roomWrote);
    if (this.data.ownBlobs) {
      for (const [path, list] of Object.entries(this.data.ownBlobs)) {
        const kept = list.filter((item) => {
          const bare = item.startsWith("!") ? item.slice(1) : item;
          return !bare.split("|").some(mismatch);
        });
        if (kept.length === 0) delete this.data.ownBlobs[path];
        else if (kept.length !== list.length) this.data.ownBlobs[path] = kept;
      }
    }
    if (this.data.closedElsewhereMeta) {
      for (const one of Object.values(this.data.closedElsewhereMeta)) {
        if (one.blob !== undefined && mismatch(one.blob)) delete one.blob;
      }
    }
    if (this.data.conflictTold) {
      for (const [path, pair] of Object.entries(this.data.conflictTold)) {
        const cut = pair.indexOf("|");
        const local = cut === -1 ? pair : pair.slice(0, cut);
        const other = cut === -1 ? "" : pair.slice(cut + 1);
        const endedSha = other.startsWith("ended|") ? other.slice(6) : "";
        if (mismatch(local) || mismatch(other) || (endedSha !== "" && mismatch(endedSha))) delete this.data.conflictTold[path];
      }
    }
    if (this.data.gitMark?.head && mismatch(this.data.gitMark.head)) {
      this.data.gitMark = { ...this.data.gitMark, head: null };
    }
    this.data.hashAlgorithm = algo;
    this.save();
    return true;
  }

  noteRenameTold(from: string, to: string, token: string, at: number): boolean {
    const key = `${from}|${to}|${token}`;
    if (this.data.renameTold?.[key] !== undefined) return false;
    (this.data.renameTold ??= {})[key] = at;
    return true;
  }

  markConflictTold(path: string, local: string, other: string): boolean {
    const told = (this.data.conflictTold ??= {});
    const [was = "", before = ""] = (told[path] ?? "").split(/\|(.*)/s);
    const unknown = (tag: string): boolean => tag.startsWith("branch|");
    if (was === local && (before === other || unknown(before) || unknown(other))) return true;
    delete told[path];
    told[path] = `${local}|${other}`;
    this.flush(true);
    return false;
  }

  dropStaleConflictTold(looked: Looked): void {
    const told = this.data.conflictTold;
    if (this.toldChecked || told === undefined || looked.drafts === undefined) return;
    this.toldChecked = true;
    for (const [path, pair] of Object.entries(told)) {
      const cut = pair.indexOf("|");
      const main = looked.repo.get(path);
      const draft = looked.drafts.byPath.get(path);
      const others = [main, draft?.blob, draft && `branch|${draft.branch}`, main && `ended|${main}`];
      if (looked.files.get(path)?.sha === pair.slice(0, cut) && (others.includes(pair.slice(cut + 1)) || (draft && !draft.blob))) continue;
      this.forgetConflictTold(path);
    }
  }

  forgetConflictTold(path: string): void {
    if (this.data.conflictTold?.[path] === undefined) return;
    delete this.data.conflictTold[path];
    this.save();
  }

  private prune(): void {
    capRecord(this.data.seen, MAX_SEEN);
    capByTimestamp(this.data.typed, TYPED_KEPT, (one) => one.at);
    capRecord(this.data.roomWrote, TYPED_KEPT);
    capRecord(this.data.ownBlobs, TYPED_KEPT);
    capRecord(this.data.endedOwn, ENDED_OWN_KEPT);
    capByTimestamp(this.data.deletedAt, MAX_DELETED_AT, (at) => at);
    capByTimestamp(this.data.deletedLocally, MAX_DELETED_AT, (at) => at);
    capByTimestamp(this.data.renameTold, RENAME_TOLD_KEPT, (at) => at);
    capRecord(this.data.conflictTold, CONFLICT_TOLD_KEPT);
  }

  save(): void {
    if (this.dead) return;
    this.dirty = true;
    if (this.pendingSave !== null) return;
    const fire = (): void => {
      this.pendingSave = null;
      if (this.dead || !this.dirty) return;
      const wait = this.quietWaitMs();
      if (wait > 0) {
        this.pendingSave = this.schedule(fire, wait + 50);
        return;
      }
      this.flush();
    };
    this.pendingSave = this.schedule(fire, this.debounceMs);
  }

  flush(markDirty = false): void {
    if (this.pendingSave !== null) {
      this.pendingSave();
      this.pendingSave = null;
    }
    if (this.dead) return;
    if (markDirty) this.dirty = true;
    if (!this.dirty) return;
    this.prune();
    const json = JSON.stringify(this.data);
    if (json === this.written) {
      this.dirty = false;
      return;
    }
    try {
      this.state.save(this.key, this.data);
      this.written = json;
      this.dirty = false;
    } catch {
      void 0;
    }
  }

  clear(): void {
    if (this.pendingSave !== null) {
      this.pendingSave();
      this.pendingSave = null;
    }
    this.dead = true;
    this.dirty = false;
    this.data = empty();
    try {
      this.state.save(this.key, null);
    } catch {
      void 0;
    }
  }
}
