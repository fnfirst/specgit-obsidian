import type { CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { type Draft, draftKey } from "./draft-state";

export type Verdict = { kind: "new" } | { kind: "move"; from: string } | { kind: "wait" } | { kind: "conflict"; from: string };

declare const permitBrand: unique symbol;

export interface NewFilePermit {
  readonly [permitBrand]: true;
  readonly path: string;
}

const mint = (path: string): NewFilePermit => ({ path }) as NewFilePermit;

export const WAIT_BOUND_MS = 120_000;
const NEWER_LOOKS_TO_BELIEVE_BOTH = 2;

export interface VerdictEnv {
  now(): number;
  inGroup(path: string): boolean;
  hasDocument(path: string): boolean;
  vaultHas(path: string): boolean;
  movedAway(path: string): boolean;
  keptBoth(from: string, to: string): boolean;
  lookAgain(): void;
}

const NEW: Verdict = { kind: "new" };
const WAIT: Verdict = { kind: "wait" };

const tiedTo = (entry: Pick<CacheEntry, "sentTo">, draft: Pick<Draft, "prNumber" | "inGroup" | "branch">): boolean => {
  if (entry.sentTo === undefined) return false;
  const key = draftKey(draft);
  return (key !== null && entry.sentTo === key) || (draft.branch !== "" && entry.sentTo === `branch:${draft.branch}`);
};

const sameDraft = (a: Pick<Draft, "branch" | "prNumber">, b: Pick<Draft, "branch" | "prNumber">): boolean =>
  (a.branch !== "" && b.branch !== "" && a.branch === b.branch) || (a.prNumber !== null && b.prNumber !== null && a.prNumber === b.prNumber);

interface Both {
  firstAsOf: number | null;
  lastLook: Looked | null;
  looks: number;
  newer: number;
  since: number;
}

export class RenameVerdicts {
  private readonly tied = new WeakMap<Looked, Array<[string, CacheEntry]>>();
  private readonly memo = new WeakMap<Looked, Map<string, Verdict>>();
  private readonly both = new Map<string, Both>();
  private readonly waiting = new Map<string, number>();
  private latest: Looked | null = null;

  constructor(private readonly env: VerdictEnv) {}

  private tiedFiles(looked: Looked): Array<[string, CacheEntry]> {
    let list = this.tied.get(looked);
    if (list === undefined) {
      list = [];
      for (const pair of looked.files) if (pair[1].sentTo !== undefined) list.push(pair);
      this.tied.set(looked, list);
    }
    return list;
  }

  verdicts(looked: Looked): ReadonlyMap<string, Verdict> {
    this.latest = looked;
    let known = this.memo.get(looked);
    if (known === undefined) {
      known = new Map();
      this.memo.set(looked, known);
      for (const [to, draft] of looked.drafts?.byPath ?? []) if (!looked.files.has(to)) known.set(to, this.compute(looked, to, draft, true));
    }
    return known;
  }

  private compute(looked: Looked, to: string, draft: Draft, recordLook: boolean, expires = true): Verdict {
    const byPath = looked.drafts?.byPath;
    if (byPath === undefined || looked.repo.has(to)) return NEW;
    const orphans: Array<[string, CacheEntry]> = [];
    const twins: string[] = [];
    for (const [from, entry] of this.tiedFiles(looked)) {
      if (from === to || !tiedTo(entry, draft) || this.env.inGroup(from) || !this.env.hasDocument(from) || !this.env.vaultHas(from)) continue;
      if (draft.renamedFrom !== undefined && draft.renamedFrom !== from) continue;
      const listed = byPath.get(from);
      if (listed !== undefined && !sameDraft(listed, draft)) continue;
      const removed = draft.removes?.has(from) === true || draft.renamedFrom === from;
      if (removed || (listed === undefined && !looked.repo.has(from))) orphans.push([from, entry]);
      else if (listed !== undefined && draft.blob !== null && (entry.sent === draft.blob || entry.sha === draft.blob)) twins.push(from);
    }
    const first = orphans[0];
    if (first !== undefined) {
      this.both.delete(to);
      const [from, entry] = first;
      const found: Verdict =
        orphans.length > 1 || this.rivals(looked, to, draft) > 0
          ? WAIT
          : draft.blob !== null && (entry.sha === draft.blob || entry.base === draft.blob)
            ? { kind: "move", from }
            : draft.blob !== null && entry.sent === draft.blob
              ? WAIT
              : { kind: "conflict", from };
      return this.bounded(to, found, expires);
    }
    this.waiting.delete(to);
    if (twins.length === 0) {
      this.both.delete(to);
      return NEW;
    }
    return this.twinsListed(looked, to, recordLook, expires);
  }

  private rivals(looked: Looked, to: string, draft: Draft): number {
    let others = 0;
    for (const [other, one] of looked.drafts?.byPath ?? []) if (other !== to && !looked.files.has(other) && !looked.repo.has(other) && sameDraft(one, draft)) others++;
    return others;
  }

  private bounded(to: string, verdict: Verdict, expires: boolean): Verdict {
    const now = this.env.now();
    const since = this.waiting.get(to) ?? now;
    this.waiting.set(to, since);
    return expires && now - since > WAIT_BOUND_MS ? NEW : verdict;
  }

  private twinsListed(looked: Looked, to: string, recordLook: boolean, expires: boolean): Verdict {
    const asOf = looked.drafts?.asOf ?? null;
    const now = this.env.now();
    const seen = this.both.get(to) ?? { firstAsOf: asOf, lastLook: null, looks: 0, newer: 0, since: now };
    this.both.set(to, seen);
    if (recordLook && seen.lastLook !== looked) {
      seen.lastLook = looked;
      seen.looks++;
      if (seen.looks > 1 && (asOf === null || seen.firstAsOf === null || asOf > seen.firstAsOf)) seen.newer++;
    }
    return seen.newer >= NEWER_LOOKS_TO_BELIEVE_BOTH || (expires && now - seen.since > WAIT_BOUND_MS) ? NEW : WAIT;
  }

  permitNew(looked: Looked, to: string, draft: Draft, expires = true): NewFilePermit | null {
    this.latest = looked;
    if (this.movedAway(to)) return null;
    const verdict = this.compute(looked, to, draft, false, expires);
    if (verdict.kind === "new" || (verdict.kind === "conflict" && this.env.keptBoth(verdict.from, to))) return mint(to);
    this.env.lookAgain();
    return null;
  }

  isConflictBlocked(looked: Looked, to: string, draft: Draft): boolean {
    const verdict = this.compute(looked, to, draft, false, false);
    return verdict.kind === "conflict" && !this.env.keptBoth(verdict.from, to);
  }

  movedAway(path: string): boolean {
    return this.env.movedAway(path);
  }

  permitUnrelated(path: string): NewFilePermit | null {
    const looked = this.latest;
    const byPath = looked?.drafts?.byPath;
    if (looked === null || byPath === undefined) return mint(path);
    const draft = byPath.get(path);
    return draft === undefined ? mint(path) : this.permitNew(looked, path, draft);
  }
}
