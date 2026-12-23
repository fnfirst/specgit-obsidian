import { comparedOf, type VaultStates } from "../changes/vault-state";
import { viewsOf } from "../changes/vault-since";
import { CATCH_UP, type CatchUpPreview, isGroupBranch, isIncompleteInFlight, isViewersBranch, sameLogin, withViewerSaveEntries, type InFlightBranch, type InFlightResponse, type SaverStatus } from "../shared/review-flow";
import type { ReviewFacts } from "../shared/status-panel";
import type { Dialogs } from "../changes/flow-deps";
import type { ChangeRow, ChangesModel, ChangesState, Looked } from "../changes/model";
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

export function draftsReadOf(model: Partial<Pick<ChangesModel, "draftsKnown" | "draftsShown" | "groupsUnreadable">>): { known: boolean; shown: boolean; unreachable: boolean } {
  const known = typeof model.draftsKnown === "function" ? model.draftsKnown() : true;
  const shown = typeof model.draftsShown === "function" ? model.draftsShown() : known;
  return { known, shown, unreachable: typeof model.groupsUnreadable === "function" && model.groupsUnreadable() };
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
    const unsettled = row.change.repoSha === null && row.review?.pr?.mergeableState === "unknown" && flight?.paths[row.doc.path]?.some((one) => one.prNumber === n && one.changedStatus === "modified") === true;
    if (!row.entry!.isDraft || row.entry!.stage === "conflicts" || diverged || unsettled || choices.has(row.change.path) || shouldRead(n)) {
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

  opened(close: () => void): () => void {
    this.open = { path: this.pending ?? "", close };
    this.pending = null;
    this.listeners.forEach((listener) => listener());
    return close;
  }

  closed(token?: () => void): void {
    if (token !== undefined && this.open?.close !== token) return;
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
  return `${phase}\0${why}\0${here.map((one) => `${one.login ?? one.name}\u0001${one.name}\u0001${one.picture ?? ""}\u0001${one.agent ? "1" : ""}\u0001${one.onBehalfOfAvatar ?? ""}`).join("\0")}`;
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

export function reviewNumbersAt(model: Pick<ChangesModel, "row" | "unchangedRow" | "flightAnswer">, path: string): Array<number | undefined> {
  return [model.row(path)?.entry?.prNumber ?? model.unchangedRow(path)?.entry?.prNumber, ...(model.flightAnswer?.()?.paths[path] ?? []).map((one) => one.prNumber)];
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

const SEEN_HEADS = 20;

interface Landing {
  head: string;
  main: string | undefined;
  before: ReadonlySet<string>;
}

class ConflictGate {
  private readonly landed = new Map<number, Landing>();
  private readonly seen = new Map<number, string[]>();

  clear(): void {
    this.landed.clear();
    this.seen.clear();
  }

  landedAny(): boolean {
    return this.landed.size > 0;
  }

  signature(): string {
    return [...this.landed].map(([number, one]) => `${number}:${one.head}:${one.main ?? ""}`).join(",");
  }

  see(number: number, ...heads: ReadonlyArray<string | null | undefined>): void {
    let list = this.seen.get(number);
    for (const head of heads) {
      if (typeof head !== "string" || head === "") continue;
      if (list === undefined) {
        list = [];
        this.seen.set(number, list);
      }
      if (!list.includes(head)) list.push(head);
    }
    if (list !== undefined && list.length > SEEN_HEADS) list.splice(0, list.length - SEEN_HEADS);
  }

  land(number: number, head: string, main: string | undefined): void {
    const before = new Set(this.seen.get(number) ?? []);
    const again = this.landed.get(number);
    if (again !== undefined && again.head === head) {
      this.landed.set(number, { head, main: main ?? again.main, before: again.before });
      return;
    }
    this.landed.set(number, { head, main, before });
  }

  admits(number: number, head: string | null | undefined, mainBlob?: string): boolean {
    const landing = this.landed.get(number);
    if (landing === undefined) return true;
    if (typeof head === "string" && head !== "") {
      if (head === landing.head && mainBlob !== undefined && mainBlob === landing.main) return false;
      if (head === landing.head || !landing.before.has(head)) return true;
    }
    return mainBlob !== undefined && landing.main !== undefined && mainBlob !== landing.main;
  }
}

export function draftSigsOf(flight: InFlightResponse | null | undefined): Map<number, string> | null {
  const paths = flight?.paths;
  if (!paths) return null;
  const grouped = new Map<number, string[]>();
  for (const path in paths) {
    for (const one of paths[path]!) {
      if (one.prNumber === undefined || one.prNumber <= 0) continue;
      const list = grouped.get(one.prNumber);
      const item = `${path}\0${one.docBlobSha ?? ""}\0${one.lastCommitAt ?? ""}`;
      if (list) list.push(item);
      else grouped.set(one.prNumber, [item]);
    }
  }
  const sigs = new Map<number, string>();
  for (const [number, list] of grouped) sigs.set(number, list.sort().join("\n"));
  return sigs;
}

export function vaultConflictViews(
  vault: VaultStates | null,
  rowOf: (path: string) => ChangeRow | undefined,
  trackers: ControllerTrackers,
): { both: Set<string>; views: Map<string, readonly ("github" | "difference")[]> } {
  const both = new Set<string>();
  const views = new Map<string, readonly ("github" | "difference")[]>();
  if (vault) {
    for (const file of vault.files.values()) {
      const compared = comparedOf(file.state);
      if (compared?.kind !== "both") continue;
      const row = rowOf(file.path);
      if (!compared.baseUnknown && !row?.entry && (compared.github !== "deleted" || row?.theirs)) both.add(file.path);
      views.set(file.path, viewsOf(compared).flatMap((one) => (one === "github" || one === "difference" ? [one] : [])));
    }
  }
  for (const conflictPath of trackers.previewConflictPaths((one) => {
    const prNumber = rowOf(one)?.entry?.prNumber;
    return prNumber === undefined ? undefined : { prNumber };
  })) {
    both.add(conflictPath);
  }
  return { both, views };
}

export function isStepDone(state: ChangesState, step: "submit" | "publish", id: string, publishedBefore?: ReadonlySet<string>): boolean {
  const row = id.startsWith("g:") ? state.groups.find((card) => `g:${card.group?.id}` === id) : state.rows.find((one) => one.change.path === id);
  if (step === "publish") {
    if (row === undefined) return true;
    if (publishedBefore?.has(id)) return false;
    return state.published.some((one) => one.change.path === id);
  }
  return row?.entry !== null && row?.entry !== undefined && !row.entry.isDraft;
}

export class ControllerTrackers {
  private readonly seenDraftHeads = new Map<string, SeenDraftHead>();
  private readonly newerMissingDrafts = new Set<string>();
  private readonly confirmedConflicts = new Map<number, string>();
  private readonly persistedBurstHolds = new Map<string, { hold: string; sha: string }>();
  private restating: Set<string> | null = null;
  private lastStay: boolean | null = null;
  private looksSinceToggle = 0;
  private readonly previewConflicts = new Map<string, { prNumber: number; draftSig: string }>();
  private readonly gate = new ConflictGate();
  private readonly pendingConflictClear = new Map<string, number>();
  private readonly lastFlightMergeable = new Map<number, string | null | undefined>();
  private lastFlightSig = "";

  clear(): void {
    this.gate.clear();
    this.seenDraftHeads.clear();
    this.newerMissingDrafts.clear();
    this.confirmedConflicts.clear();
    this.persistedBurstHolds.clear();
    this.restating = null;
    this.previewConflicts.clear();
    this.pendingConflictClear.clear();
    this.lastFlightMergeable.clear();
    this.lastFlightSig = "";
  }

  flightSignature(): string {
    return this.lastFlightSig;
  }

  noteLanded(numbers: ReadonlyArray<number | undefined>, head: string, main: string | undefined, then: () => void): void {
    for (const number of new Set(numbers)) {
      if (number === undefined || number <= 0) continue;
      this.gate.land(number, head, main);
      this.confirmedConflicts.delete(number);
      for (const [path, one] of this.previewConflicts) if (one.prNumber === number) this.previewConflicts.delete(path);
      for (const [path, pending] of this.pendingConflictClear) if (pending === number) this.pendingConflictClear.delete(path);
    }
    then();
  }

  gateSignature(): string {
    return this.gate.signature();
  }

  gated(flight: InFlightResponse | null): InFlightResponse | null {
    if (!flight || !this.gate.landedAny()) return flight;
    let paths: Record<string, InFlightBranch[]> | null = null;
    for (const path in flight.paths) {
      const entries = flight.paths[path]!;
      if (!entries.some((one) => this.droppedDirty(one))) continue;
      if (paths === null) paths = { ...flight.paths };
      paths[path] = entries.map((one) => (this.droppedDirty(one) ? { ...one, prMergeableState: null } : one));
    }
    return paths === null ? flight : { ...flight, paths };
  }

  private droppedDirty(one: InFlightBranch): boolean {
    return one.prNumber !== undefined && one.prMergeableState === "dirty" && !this.gate.admits(one.prNumber, one.prMergeableHeadSha);
  }

  trackFlight(
    flight: InFlightResponse | null,
    viewer: string,
    vaultHas: (path: string) => boolean,
    sentSha: ((path: string) => string | null) | undefined,
    draftSigs: ReadonlyMap<number, string>,
    isPaused?: (path: string) => boolean,
    keepPath?: (prNumber: number) => string | null,
  ): { cleared: boolean; deferred: string[] } {
    if (!flight) {
      this.lastFlightSig = "";
      this.lastFlightMergeable.clear();
      return { cleared: false, deferred: [] };
    }
    const activePaths = new Set<string>();
    const activePrs = new Set<number>();
    const sigParts: string[] = [];
    let cleared = false;
    const deferred: string[] = [];
    for (const path in flight.paths) {
      const entry = viewerBranchOf(flight, path, viewer);
      if (!entry) continue;
      activePaths.add(path);
      if (entry.prNumber !== undefined && entry.prNumber > 0) {
        activePrs.add(entry.prNumber);
        this.gate.see(entry.prNumber, entry.prHeadSha, entry.prMergeableHeadSha);
        const prevMergeable = this.lastFlightMergeable.get(entry.prNumber);
        this.lastFlightMergeable.set(entry.prNumber, entry.prMergeableState);
        if (entry.prMergeableState === "dirty") {
          if (this.gate.admits(entry.prNumber, entry.prMergeableHeadSha)) this.confirmedConflicts.set(entry.prNumber, draftSigs.get(entry.prNumber) ?? "");
        } else if (entry.prMergeableState === "clean" && prevMergeable !== "clean") {
          if (this.clearConflictForPr(entry.prNumber, keepPath?.(entry.prNumber), (one) => deferred.push(one))) {
            cleared = true;
          }
        }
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
      sigParts.push(`${path}\0${blob ?? ""}\0${commitAt ?? ""}\0${headSha ?? ""}\0${entry.prMergeableState ?? ""}\0${entry.prHeadSha ?? ""}\0${entry.prMergeableHeadSha ?? ""}\0${this.newerMissingDrafts.has(path) ? "1" : "0"}`);
    }
    for (const path of [...this.newerMissingDrafts]) {
      if (!activePaths.has(path) || (vaultHas(path) && isPaused?.(path) !== true)) this.newerMissingDrafts.delete(path);
    }
    for (const prNumber of [...this.lastFlightMergeable.keys()]) {
      if (!activePrs.has(prNumber)) this.lastFlightMergeable.delete(prNumber);
    }
    this.lastFlightSig = `${sigParts.sort().join("\n")}${isIncompleteInFlight(flight) ? "\nincomplete" : ""}`;
    return { cleared, deferred };
  }

  clearConflictForPr(prNumber: number, keepPath?: string | null, onDefer?: (path: string) => void): boolean {
    let cleared = this.confirmedConflicts.delete(prNumber);
    for (const [path, entry] of this.previewConflicts) {
      if (entry.prNumber !== prNumber) continue;
      if (keepPath !== undefined && keepPath !== null && path === keepPath) {
        this.pendingConflictClear.set(path, prNumber);
        onDefer?.(path);
        continue;
      }
      this.previewConflicts.delete(path);
      cleared = true;
    }
    return cleared;
  }

  takePendingConflictClear(path: string, prNumber: number): boolean {
    const stored = this.pendingConflictClear.get(path);
    if (stored === undefined) return false;
    this.pendingConflictClear.delete(path);
    if (stored === prNumber) return true;
    if (this.previewConflicts.get(path)?.prNumber === stored) this.previewConflicts.delete(path);
    return false;
  }

  clearPendingConflict(path: string): boolean {
    const prNumber = this.pendingConflictClear.get(path);
    if (prNumber === undefined) return false;
    this.pendingConflictClear.delete(path);
    this.clearPreviewConflict(path, prNumber);
    return true;
  }

  flushPendingConflictClear(keepPath: string | null): boolean {
    let flushed = false;
    for (const [path, prNumber] of [...this.pendingConflictClear]) {
      if (path === keepPath) continue;
      this.pendingConflictClear.delete(path);
      this.clearPreviewConflict(path, prNumber);
      flushed = true;
    }
    return flushed;
  }

  isDraftNewer(path: string): boolean {
    return this.newerMissingDrafts.has(path);
  }

  reconcileFact(
    number: number,
    fresh: ReviewFacts,
    draftSig: string,
    onClear?: (deferredPath: string | null) => void,
    keepPath?: string | null,
  ): ReviewFacts {
    this.gate.see(number, fresh.headSha);
    if ((fresh.mergeableState === "dirty" || fresh.mergeable === false) && !this.gate.admits(number, fresh.headSha)) {
      return { ...fresh, mergeable: null, mergeableState: "unknown" };
    }
    if (fresh.mergeableState === "dirty" || fresh.mergeable === false) {
      this.confirmedConflicts.set(number, draftSig);
      return fresh.mergeableState === "dirty" ? fresh : { ...fresh, mergeableState: "dirty" };
    }
    if (fresh.mergeable === true || fresh.mergeableState === "clean") {
      let deferred: string | null = null;
      const cleared = this.clearConflictForPr(number, keepPath, (one) => { deferred = one; });
      if (cleared || deferred !== null) onClear?.(deferred);
      return fresh;
    }
    return fresh;
  }

  private stickyFact(number: number, fact: ReviewFacts): ReviewFacts {
    if ((fact.mergeableState === "dirty" || fact.mergeable === false) && !this.gate.admits(number, fact.headSha)) {
      return { ...fact, mergeable: null, mergeableState: "unknown" };
    }
    if (fact.mergeableState === "dirty" || fact.mergeable === false) {
      return fact.mergeableState === "dirty" ? fact : { ...fact, mergeableState: "dirty" };
    }
    if (fact.mergeable === true || fact.mergeableState === "clean") return fact;
    const rawState = fact.mergeableState as string | null;
    const uncomputed =
      fact.mergeable === null ||
      rawState === "unknown" ||
      rawState === null ||
      (fact.mergeable === undefined && (rawState === "behind" || rawState === "draft"));
    if (uncomputed && this.hasConfirmedConflict(number)) {
      return { ...fact, mergeableState: "dirty" };
    }
    return fact;
  }

  applyStickyFacts(facts: ReadonlyMap<number, ReviewFacts>): Map<number, ReviewFacts> {
    const out = new Map<number, ReviewFacts>();
    for (const [number, fact] of facts) {
      out.set(number, this.stickyFact(number, fact));
    }
    return out;
  }

  hasConfirmedConflict(prNumber: number): boolean {
    return this.confirmedConflicts.has(prNumber);
  }

  hasMovedConflictSig(path: string, prNumber: number, draftSig: string): boolean {
    const confirmed = this.confirmedConflicts.get(prNumber);
    if (confirmed !== undefined) return confirmed !== draftSig;
    const preview = this.previewConflicts.get(path);
    return preview !== undefined && preview.prNumber === prNumber && preview.draftSig !== draftSig;
  }

  hasAnyConflict(prNumber: number): boolean {
    if (this.confirmedConflicts.has(prNumber)) return true;
    for (const entry of this.previewConflicts.values()) {
      if (entry.prNumber === prNumber) return true;
    }
    return false;
  }

  notePreviewConflict(path: string, prNumber: number, draftSig: string, stamp: { reviewTip?: string; mainBlob?: string } = {}): boolean {
    this.pendingConflictClear.delete(path);
    this.gate.see(prNumber, stamp.reviewTip);
    if (!this.gate.admits(prNumber, stamp.reviewTip, stamp.mainBlob)) {
      this.confirmedConflicts.delete(prNumber);
      this.previewConflicts.delete(path);
      return false;
    }
    this.confirmedConflicts.set(prNumber, draftSig);
    this.previewConflicts.set(path, { prNumber, draftSig });
    return true;
  }

  clearPreviewConflict(path: string, prNumber?: number): void {
    this.pendingConflictClear.delete(path);
    if (prNumber !== undefined) this.confirmedConflicts.delete(prNumber);
    this.previewConflicts.delete(path);
  }

  previewConflictPaths(rowOf: (path: string) => { prNumber?: number } | undefined): string[] {
    const out: string[] = [];
    for (const [path, { prNumber }] of this.previewConflicts) {
      const row = rowOf(path);
      if (row?.prNumber === prNumber) out.push(path);
    }
    return out;
  }

  stayState(stay: boolean): void {
    if (this.lastStay === stay) return;
    const turnedOn = this.lastStay === false && stay;
    this.lastStay = stay;
    this.looksSinceToggle = 0;
    this.restating = turnedOn ? new Set(this.persistedBurstHolds.keys()) : null;
  }

  lookedOnce(): void {
    if (this.restating === null) return;
    this.looksSinceToggle += 1;
    if (this.looksSinceToggle >= 2) this.restating = null;
  }

  effectiveHold(path: string, liveHold: string | null, stay: boolean, unsentSha: string | null): string | null {
    if (isBurstHold(liveHold)) {
      this.persistedBurstHolds.set(path, { hold: liveHold!, sha: unsentSha ?? "" });
      this.restating?.delete(path);
      return liveHold;
    }
    if (liveHold !== null) {
      this.persistedBurstHolds.delete(path);
      this.restating?.delete(path);
      return liveHold;
    }
    if (unsentSha !== null && (!stay || this.restating?.has(path) === true)) {
      const saved = this.persistedBurstHolds.get(path);
      if (saved && saved.sha === unsentSha) return saved.hold;
    }
    this.persistedBurstHolds.delete(path);
    this.restating?.delete(path);
    return null;
  }
}
