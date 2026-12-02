import { CATCH_UP, type CatchUpPreview, isGroupBranch, isIncompleteInFlight, isViewersBranch, sameLogin, withViewerSaveEntries, type InFlightBranch, type InFlightResponse, type SaverStatus } from "../shared/review-flow";
import type { ReviewFacts } from "../shared/status-panel";
import type { Dialogs } from "../changes/flow-deps";
import type { ChangeRow, ChangesState, Looked } from "../changes/model";
import { type DocumentRef, noteName } from "../mapping";
import { CATCH_UP_HERE } from "../review/words";
import { phaseOf, type NoteStatus } from "../status";
import { isBurstHold } from "./held-rows";
import { groupId, type Units } from "./panel-model";

export function catchUpQuestion(row: ChangeRow, preview: CatchUpPreview | null): Parameters<Dialogs["confirm"]>[0] {
  const changes = preview?.kind === "behind" ? preview.changes : null;
  const submitted = row.entry !== null && !row.entry.isDraft;
  return {
    title: CATCH_UP_HERE.title,
    confirmLabel: CATCH_UP_HERE.button,
    description: [CATCH_UP_HERE.body(noteName(row.change.path)), submitted ? CATCH_UP_HERE.lookAgain : ""].filter(Boolean).join(" "),
    ...(changes
      ? {
          points: changes.lines.map((line) => ({ icon: "file-diff", text: CATCH_UP.line(line) })),
          note: [changes.summary, changes.more > 0 ? CATCH_UP.moreLines(changes.more) : ""].filter(Boolean).join(" "),
        }
      : {}),
  };
}

export function collectReviewNumbers(
  state: ChangesState,
  flight: InFlightResponse | null,
  viewer: string,
  shouldRead: (prNumber: number) => boolean,
): { all: number[]; ordered: number[]; known: Set<number> } {
  const { rows, groups, choices } = state;
  const known = new Set<number>();
  const found = new Set<number>();
  const own = new Set<number>();
  for (const row of rows) {
    const n = row.entry?.prNumber ?? 0;
    if (n <= 0) continue;
    known.add(n);
    const diverged = row.change.mainMoved || (row.change.repoSha !== null && row.change.baseUnknown);
    if (!row.entry!.isDraft || row.entry!.stage === "conflicts" || diverged || choices.has(row.change.path) || shouldRead(n)) {
      found.add(n);
      own.add(n);
    }
  }
  for (const card of groups) {
    const overview = card.group?.overview;
    if (!overview || overview.prNumber <= 0) continue;
    const n = overview.prNumber;
    known.add(n);
    if (!overview.isDraft || shouldRead(n)) {
      found.add(n);
      own.add(n);
    }
  }
  const paths = flight?.paths;
  if (paths) {
    for (const key in paths) {
      for (const one of paths[key]!) {
        if (!one.isReviewBranch || one.changedStatus === "removed") continue;
        if (one.prNumber === undefined || one.prNumber <= 0) continue;
        const n = one.prNumber;
        known.add(n);
        if (one.prIsDraft === false || choices.has(key) || shouldRead(n)) {
          found.add(n);
          if (isViewersBranch(one, viewer)) own.add(n);
        }
      }
    }
  }
  const flightGroups = flight?.groups;
  if (flightGroups) {
    for (const key in flightGroups) {
      const overview = flightGroups[key]!;
      if (overview.prNumber <= 0) continue;
      const n = overview.prNumber;
      known.add(n);
      if (!overview.isDraft || shouldRead(n)) {
        found.add(n);
        if (sameLogin(overview.authorLogin, viewer)) own.add(n);
      }
    }
  }
  const all = [...found].sort((a, b) => a - b);
  return { all, ordered: [...all.filter((number) => own.has(number)), ...all.filter((number) => !own.has(number))], known };
}

export class OptimisticRenames {
  private readonly toTarget = new Map<string, string>();
  private readonly toOrig = new Map<string, string>();

  record(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    const orig = this.toOrig.get(oldPath) ?? oldPath;
    this.toOrig.delete(oldPath);
    if (orig === newPath) {
      this.toTarget.delete(orig);
      return;
    }
    const priorForNew = this.toOrig.get(newPath);
    if (priorForNew !== undefined && priorForNew !== orig) {
      this.toTarget.delete(priorForNew);
    }
    this.toTarget.set(orig, newPath);
    this.toOrig.set(newPath, orig);
  }

  prune(looked: Looked | null): boolean {
    if (this.toTarget.size === 0) return false;
    if (looked === null) {
      this.clear();
      return true;
    }
    let changed = false;
    for (const [orig, target] of [...this.toTarget]) {
      if (!looked.files.has(orig) || looked.files.has(target)) {
        this.toTarget.delete(orig);
        this.toOrig.delete(target);
        changed = true;
      }
    }
    return changed;
  }

  clear(): void {
    this.toTarget.clear();
    this.toOrig.clear();
  }

  activeMap(vaultHas: (path: string) => boolean, docFor: (path: string) => DocumentRef | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const [orig, target] of this.toTarget) {
      if (!vaultHas(orig) && vaultHas(target) && docFor(target) !== null) out.set(orig, target);
    }
    return out;
  }

  signature(active: ReadonlyMap<string, string>): string {
    if (active.size === 0) return "";
    return [...active.entries()].map(([orig, target]) => `${orig}\0${target}`).sort().join("\n");
  }

  sourceOf(active: ReadonlyMap<string, string>, path: string): string | null {
    const orig = this.toOrig.get(path);
    return orig !== undefined && active.get(orig) === path ? orig : null;
  }

  remapRow(row: ChangeRow, target: string, docFor: (path: string) => DocumentRef | null): ChangeRow {
    if (row.change.path === target) return row;
    const nextDoc = docFor(target) ?? row.doc;
    const nextEntry = row.entry ? { ...row.entry, path: target } : null;
    const nextUnit = { ...row.unit, path: target };
    return { ...row, change: { ...row.change, path: target }, doc: nextDoc, entry: nextEntry, unit: nextUnit };
  }

  remapState(state: ChangesState, active: ReadonlyMap<string, string>, docFor: (path: string) => DocumentRef | null): ChangesState {
    if (active.size === 0) return state;
    const mapRow = (row: ChangeRow): ChangeRow => {
      const target = active.get(row.change.path);
      return target === undefined ? row : this.remapRow(row, target, docFor);
    };
    const rows = state.rows.map(mapRow);
    const loose = state.loose.map(mapRow);
    const groups = state.groups.map((card) => {
      if (!card.group) return card;
      const { overview } = card.group;
      const changedPath = overview.paths.some((p) => active.has(p)) || card.group.files.some((f) => active.has(f.path));
      if (!changedPath) return card;
      return {
        ...card,
        group: {
          ...card.group,
          overview: { ...overview, paths: overview.paths.map((p) => active.get(p) ?? p) },
          members: card.group.members.map(mapRow),
          files: card.group.files.map((f) => {
            const target = active.get(f.path);
            if (target === undefined) return f;
            return { path: target, row: f.row ? this.remapRow(f.row, target, docFor) : null };
          }),
        },
      };
    });
    let nextChoices: Map<string, ChangesState["choices"] extends ReadonlyMap<string, infer V> ? V : never> | null = null;
    for (const [orig, target] of active) {
      if (state.choices.has(orig) && !state.choices.has(target)) {
        if (nextChoices === null) nextChoices = new Map(state.choices);
        const entry = nextChoices.get(orig)!;
        nextChoices.delete(orig);
        nextChoices.set(target, entry);
      }
    }
    return { ...state, rows, loose, groups, ...(nextChoices !== null ? { choices: nextChoices } : {}) };
  }

  remapFlight(flight: InFlightResponse | null, active: ReadonlyMap<string, string>): InFlightResponse | null {
    if (!flight || active.size === 0) return flight;
    let nextPaths: Record<string, InFlightBranch[]> | null = null;
    for (const [orig, target] of active) {
      if (orig in flight.paths && !(target in flight.paths)) {
        if (nextPaths === null) nextPaths = { ...flight.paths };
        nextPaths[target] = nextPaths[orig]!;
        delete nextPaths[orig];
      }
    }
    let nextGroups: NonNullable<InFlightResponse["groups"]> | null = null;
    if (flight.groups) {
      for (const [key, overview] of Object.entries(flight.groups)) {
        if (overview.paths.some((p) => active.has(p))) {
          if (nextGroups === null) nextGroups = { ...flight.groups };
          nextGroups[key] = { ...overview, paths: overview.paths.map((p) => active.get(p) ?? p) };
        }
      }
    }
    if (nextPaths === null && nextGroups === null) return flight;
    return { ...flight, ...(nextPaths !== null ? { paths: nextPaths } : {}), ...(nextGroups !== null ? { groups: nextGroups } : {}) };
  }

  stripSyntheticUnits(units: Units, rawState: ChangesState, active: ReadonlyMap<string, string>, hasRealRow: (path: string) => boolean): Units {
    if (active.size === 0) return units;
    const targets = new Set(active.values());
    let rows: Map<string, ChangeRow> | null = null;
    let members: Map<string, ChangeRow> | null = null;
    for (const target of targets) {
      if (hasRealRow(target)) continue;
      if (units.rows.has(target)) {
        if (rows === null) rows = new Map(units.rows);
        rows.delete(target);
      }
      if (units.members.has(target)) {
        if (members === null) members = new Map(units.members);
        members.delete(target);
      }
    }
    for (const card of rawState.groups) {
      const id = card.group?.overview.id;
      if (!id) continue;
      const key = groupId(id);
      if (units.rows.has(key) && units.rows.get(key) !== card) {
        if (rows === null) rows = new Map(units.rows);
        rows.set(key, card);
      }
    }
    if (rows === null && members === null) return units;
    return { ...units, ...(rows !== null ? { rows } : {}), ...(members !== null ? { members } : {}) };
  }
}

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
  return `${phase}\0${why}\0${here.map((one) => `${one.login ?? one.name}\u0001${one.name}\u0001${one.picture ?? ""}`).join("\0")}`;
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
            (commitAt !== null && seen.commitAt !== null && Date.parse(commitAt) > Date.parse(seen.commitAt)));
        const blobKnown = sent !== null && blob !== null;
        if (blobKnown ? blobChanged : seenChanged) {
          this.newerMissingDrafts.add(path);
        } else if (blobKnown) {
          this.newerMissingDrafts.delete(path);
        } else if (!seen) {
          this.seenDraftHeads.set(path, { blob: sent ?? blob, commitAt, headSha });
        }
      }
      sigParts.push(`${path}\0${blob ?? ""}\0${commitAt ?? ""}\0${headSha ?? ""}\0${entry.prMergeableState ?? ""}\0${this.newerMissingDrafts.has(path) ? "1" : "0"}`);
    }
    for (const path of [...this.newerMissingDrafts]) {
      if (!activePaths.has(path) || (vaultHas(path) && isPaused?.(path) !== true)) this.newerMissingDrafts.delete(path);
    }
    this.lastFlightSig = `${sigParts.sort().join("\n")}${isIncompleteInFlight(flight) ? "\nincomplete" : ""}`;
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
