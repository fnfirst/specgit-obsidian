import { isGroupBranch, isViewersBranch, withViewerSaveEntries, type InFlightBranch, type InFlightResponse, type SaverStatus } from "../shared/review-flow";
import type { ReviewFacts } from "../shared/status-panel";
import type { ChangeRow } from "../changes/model";
import { phaseOf, type NoteStatus } from "../status";
import { isBurstHold } from "./held-rows";

export class SinceView {
  private open: { path: string; close: () => void } | null = null;
  private pending: string | null = null;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  expect(path: string): void {
    this.pending = path;
  }

  opened(close: () => void): void {
    this.open = { path: this.pending ?? "", close };
    this.pending = null;
    this.listeners.forEach((listener) => listener());
  }

  closed(): void {
    this.open = null;
    this.listeners.forEach((listener) => listener());
  }

  isOpenFor(path: string): boolean {
    return this.open !== null && this.open.path === path;
  }

  close(): void {
    this.open?.close();
  }
}

export function saverSignature(saver: SaverStatus | null): string {
  return saver ? `${saver.state}\0${saver.reason ?? ""}` : "";
}

export function statusSignature(status: NoteStatus | null): string {
  const phase = phaseOf(status);
  const why = status?.why ?? "";
  const here = status?.here;
  if (!here || here.length === 0) return why ? `${phase}\0${why}` : phase;
  return `${phase}\0${why}\0${here.map((one) => `${one.login ?? one.name}\u0001${one.picture ?? ""}`).join("\0")}`;
}

export function unchangedSignature(row: ChangeRow | undefined): string {
  if (!row?.entry) return "";
  const { entry, review } = row;
  const pr = review?.pr;
  return [
    row.change.path,
    entry.prNumber,
    entry.prUrl,
    entry.isDraft ? "1" : "0",
    entry.stage,
    entry.openComments,
    entry.requestedReviewers.join(","),
    pr?.state ?? "",
    pr?.mergeableState ?? "",
    pr?.reviewPolicy?.reviewDecision ?? "",
    pr?.autoMergeEnabled ? "1" : "0",
    review?.saver?.state ?? "",
    review?.saver?.reason ?? "",
  ].join("\0");
}

interface SeenDraftHead {
  blob: string | null;
  commitAt: string | null;
  headSha: string | null;
}

export function viewerBranchOf(flight: InFlightResponse | null, path: string, viewer: string): InFlightBranch | null {
  const raw = flight?.paths[path];
  if (!raw || raw.length === 0) return null;
  const entries = withViewerSaveEntries(raw, viewer) ?? raw;
  for (const entry of entries) {
    if (!entry.isReviewBranch || entry.changedStatus === "removed" || isGroupBranch(entry.branch)) continue;
    if (isViewersBranch(entry, viewer)) return entry;
  }
  return null;
}

export class ControllerTrackers {
  private readonly seenDraftHeads = new Map<string, SeenDraftHead>();
  private readonly newerMissingDrafts = new Set<string>();
  private readonly confirmedConflicts = new Map<number, string>();
  private readonly persistedBurstHolds = new Map<string, { hold: string; sha: string }>();
  private readonly previewConflicts = new Map<string, { prNumber: number; draftSig: string }>();
  private lastFlightSig = "";

  clear(): void {
    this.seenDraftHeads.clear();
    this.newerMissingDrafts.clear();
    this.confirmedConflicts.clear();
    this.persistedBurstHolds.clear();
    this.previewConflicts.clear();
    this.lastFlightSig = "";
  }

  flightSignature(): string {
    return this.lastFlightSig;
  }

  trackFlight(
    flight: InFlightResponse | null,
    viewer: string,
    vaultHas: (path: string) => boolean,
    sentSha: ((path: string) => string | null) | undefined,
    draftSigs: ReadonlyMap<number, string>,
    isPaused?: (path: string) => boolean,
  ): void {
    if (!flight) {
      this.lastFlightSig = "";
      return;
    }
    const activePaths = new Set<string>();
    const sigParts: string[] = [];
    for (const path in flight.paths) {
      const entry = viewerBranchOf(flight, path, viewer);
      if (!entry) continue;
      activePaths.add(path);
      if (entry.prNumber !== undefined && entry.prNumber > 0 && entry.prMergeableState === "dirty") {
        this.confirmedConflicts.set(entry.prNumber, draftSigs.get(entry.prNumber) ?? "");
      }
      const blob = entry.docBlobSha ?? null;
      const commitAt = entry.lastCommitAt ?? null;
      const rawHead = "headSha" in entry ? (entry as { headSha?: unknown }).headSha : undefined;
      const headSha = typeof rawHead === "string" ? rawHead : null;
      const inVault = vaultHas(path);
      const paused = isPaused?.(path) === true;
      if (inVault && !paused) {
        this.newerMissingDrafts.delete(path);
        this.seenDraftHeads.set(path, { blob, commitAt, headSha });
      } else {
        const sent = sentSha?.(path) ?? null;
        const seen = this.seenDraftHeads.get(path);
        const blobChanged = sent !== null && blob !== null && blob !== sent;
        const seenChanged =
          seen !== undefined &&
          ((blob !== null && seen.blob !== null && blob !== seen.blob) ||
            (headSha !== null && seen.headSha !== null && headSha !== seen.headSha) ||
            (commitAt !== null && seen.commitAt !== null && commitAt !== seen.commitAt));
        if (blobChanged || seenChanged) {
          this.newerMissingDrafts.add(path);
        } else if (!seen) {
          this.seenDraftHeads.set(path, { blob: sent ?? blob, commitAt, headSha });
        }
      }
      sigParts.push(`${path}\0${blob ?? ""}\0${commitAt ?? ""}\0${headSha ?? ""}\0${entry.prMergeableState ?? ""}\0${this.newerMissingDrafts.has(path) ? "1" : "0"}`);
    }
    for (const path of [...this.newerMissingDrafts]) {
      if (!activePaths.has(path) || (vaultHas(path) && isPaused?.(path) !== true)) this.newerMissingDrafts.delete(path);
    }
    this.lastFlightSig = sigParts.sort().join("\n");
  }

  isDraftNewer(path: string): boolean {
    return this.newerMissingDrafts.has(path);
  }

  reconcileFact(number: number, fresh: ReviewFacts, draftSig: string): ReviewFacts {
    if (fresh.mergeableState === "dirty" || fresh.mergeable === false) {
      this.confirmedConflicts.set(number, draftSig);
      return fresh.mergeableState === "dirty" ? fresh : { ...fresh, mergeableState: "dirty" };
    }
    if (fresh.mergeable === true || fresh.mergeableState === "clean") {
      this.confirmedConflicts.delete(number);
      return fresh;
    }
    const rawState = fresh.mergeableState as string | null;
    const uncomputed =
      fresh.mergeable === null ||
      rawState === "unknown" ||
      rawState === null ||
      (fresh.mergeable === undefined && (rawState === "behind" || rawState === "draft"));
    if (uncomputed) {
      const confirmedSig = this.confirmedConflicts.get(number);
      if (confirmedSig !== undefined) {
        if (confirmedSig === draftSig) return { ...fresh, mergeableState: "dirty" };
        this.confirmedConflicts.delete(number);
      }
    }
    return fresh;
  }

  applyStickyFacts(facts: ReadonlyMap<number, ReviewFacts>, draftSigs: ReadonlyMap<number, string>): Map<number, ReviewFacts> {
    const out = new Map<number, ReviewFacts>();
    for (const [number, fact] of facts) {
      out.set(number, this.reconcileFact(number, fact, draftSigs.get(number) ?? ""));
    }
    return out;
  }

  hasConfirmedConflict(prNumber: number, draftSig: string): boolean {
    const confirmedSig = this.confirmedConflicts.get(prNumber);
    if (confirmedSig === undefined) return false;
    if (confirmedSig === draftSig) return true;
    this.confirmedConflicts.delete(prNumber);
    return false;
  }

  notePreviewConflict(path: string, prNumber: number, draftSig: string): void {
    this.confirmedConflicts.set(prNumber, draftSig);
    this.previewConflicts.set(path, { prNumber, draftSig });
  }

  clearPreviewConflict(path: string, prNumber?: number): void {
    if (prNumber !== undefined) this.confirmedConflicts.delete(prNumber);
    this.previewConflicts.delete(path);
  }

  previewConflictPaths(rowOf: (path: string) => { prNumber?: number } | undefined, draftSigs: ReadonlyMap<number, string>): string[] {
    const out: string[] = [];
    for (const [path, { prNumber, draftSig }] of this.previewConflicts) {
      const row = rowOf(path);
      if (row?.prNumber === prNumber && (draftSigs.get(prNumber) ?? "") === draftSig) out.push(path);
    }
    return out;
  }

  effectiveHold(path: string, liveHold: string | null, stay: boolean, unsentSha: string | null): string | null {
    if (isBurstHold(liveHold)) {
      this.persistedBurstHolds.set(path, { hold: liveHold!, sha: unsentSha ?? "" });
      return liveHold;
    }
    if (liveHold !== null) {
      this.persistedBurstHolds.delete(path);
      return liveHold;
    }
    if (!stay && unsentSha !== null) {
      const saved = this.persistedBurstHolds.get(path);
      if (saved && saved.sha === unsentSha) return saved.hold;
    }
    this.persistedBurstHolds.delete(path);
    return null;
  }
}
