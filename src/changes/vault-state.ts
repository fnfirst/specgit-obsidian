import { underFolder } from "../mapping";
import { byName } from "./plan";
import type { CacheEntry, Gone } from "./cache";
import { type MissingNotes, missingNotes } from "./missing-notes";
import { unchangedHere } from "./unchanged-here";

export interface TheirReview {
  by: string;
  branch: string;
  prNumber: number | null;
  prUrl: string | null;
  draft: boolean;
}

export type Compared =
  | { kind: "same" }
  | { kind: "layout" }
  | { kind: "here"; change: "edited" | "new" | "deleted"; mainMoved?: true }
  | { kind: "here"; change: "renamed"; from: string }
  | { kind: "github"; change: "updated" | "new" | "deleted" }
  | { kind: "github"; change: "moved"; to: string }
  | { kind: "both"; here: "edited"; github: "edited" | "deleted"; baseUnknown: boolean }
  | { kind: "both"; here: "deleted"; github: "edited"; baseUnknown: boolean };

export type LeftOut = { kind: "leftOut"; why: "foreign" | "sameName" | "chosen" };

export type VaultState = Compared | { kind: "live"; file: Compared } | { kind: "theirs"; review: TheirReview; file: Compared } | LeftOut;

type Held = Pick<CacheEntry, "sha" | "base" | "same">;

interface OnBoth {
  vault: Held;
  repoSha: string;
  foreign?: string;
  overlapping?: boolean;
}

interface OnlyHere {
  vault: Held;
  repoSha: null;
  foreign?: string;
  renamedFrom?: string;
  movedTo?: string;
  keptFromMain?: boolean;
}

interface OnlyOnGitHub {
  vault?: undefined;
  repoSha: string;
  gone?: Gone;
  nameTaken?: boolean;
}

export type FileFacts = (OnBoth | OnlyHere | OnlyOnGitHub) & {
  theirs?: TheirReview;
  live?: boolean;
  leftOut?: boolean;
};

function onBoth({ vault, repoSha, foreign, overlapping }: OnBoth): Compared | LeftOut {
  if (vault.sha === repoSha) return { kind: "same" };
  if (vault.base === null && foreign === vault.sha) return { kind: "leftOut", why: "foreign" };
  if (vault.same === repoSha) return { kind: "layout" };
  if (vault.base === null) return { kind: "both", here: "edited", github: "edited", baseUnknown: true };
  if (unchangedHere(vault)) return { kind: "github", change: "updated" };
  if (vault.base === repoSha) return { kind: "here", change: "edited" };
  if (overlapping === false) return { kind: "here", change: "edited", mainMoved: true };
  return { kind: "both", here: "edited", github: "edited", baseUnknown: false };
}

function onlyHere({ vault, foreign, renamedFrom, movedTo, keptFromMain }: OnlyHere): Compared | LeftOut {
  if (foreign === vault.sha) return { kind: "leftOut", why: "foreign" };
  if (renamedFrom !== undefined) return { kind: "here", change: "renamed", from: renamedFrom };
  if (vault.base === null) return keptFromMain ? { kind: "both", here: "edited", github: "deleted", baseUnknown: true } : { kind: "here", change: "new" };
  if (!unchangedHere(vault)) return { kind: "both", here: "edited", github: "deleted", baseUnknown: false };
  return movedTo !== undefined ? { kind: "github", change: "moved", to: movedTo } : { kind: "github", change: "deleted" };
}

function onlyOnGitHub({ repoSha, gone, nameTaken }: OnlyOnGitHub): Compared | LeftOut {
  if (!gone) return nameTaken ? { kind: "leftOut", why: "sameName" } : { kind: "github", change: "new" };
  if (gone.base === null ? gone.sha === repoSha : gone.base === repoSha) return { kind: "here", change: "deleted" };
  return { kind: "both", here: "deleted", github: "edited", baseUnknown: gone.base === null };
}

function compare(facts: OnBoth | OnlyHere | OnlyOnGitHub): Compared | LeftOut {
  if (!facts.vault) return onlyOnGitHub(facts);
  return facts.repoSha === null ? onlyHere(facts) : onBoth(facts);
}

export function fileState(facts: FileFacts): VaultState {
  if (facts.leftOut) return { kind: "leftOut", why: "chosen" };
  const file = compare(facts);
  if (file.kind === "leftOut") return file;
  if (facts.live) return { kind: "live", file };
  return facts.theirs ? { kind: "theirs", review: facts.theirs, file } : file;
}

export function comparedOf(state: VaultState): Compared | null {
  if (state.kind === "leftOut") return null;
  return state.kind === "live" || state.kind === "theirs" ? state.file : state;
}

export interface VaultFile {
  path: string;
  state: VaultState;
  sha: string | null;
  repoSha: string | null;
  base: string | null;
  added?: boolean;
}

export function canBringIn(file: VaultFile | undefined): file is VaultFile & { sha: string } {
  const compared = file && comparedOf(file.state);
  return compared?.kind === "github" && compared.change === "updated" && file?.sha !== null;
}

export function broughtIn(file: VaultFile): VaultFile {
  if (file.state.kind === "leftOut" || file.repoSha === null) return file;
  const same: Compared = { kind: "same" };
  return { ...file, sha: file.repoSha, base: file.repoSha, state: file.state.kind === "live" || file.state.kind === "theirs" ? { ...file.state, file: same } : same };
}

export interface Landed {
  over: string | null;
  sha: string | null;
}

export function withLanded(states: VaultStates, landed: ReadonlyMap<string, Landed>): VaultStates {
  if (landed.size === 0) return states;
  const files = new Map(states.files);
  for (const [path, { over, sha }] of landed) {
    const file = files.get(path);
    if (file && file.sha === over && file.repoSha === sha) files.set(path, broughtIn(file));
  }
  return { ...states, files };
}

export function rebasedOnto(file: VaultFile, sha: string): VaultFile {
  const under = comparedOf(file.state);
  const onBothSides = under?.kind === "both" && under.here === "edited" && under.github === "edited";
  const hereAlready = under?.kind === "here" && under.change === "edited";
  if (!onBothSides && !(hereAlready && file.base !== sha)) return file;
  const edited: Compared = { kind: "here", change: "edited" };
  return { ...file, base: sha, state: file.state.kind === "live" || file.state.kind === "theirs" ? { ...file.state, file: edited } : edited };
}

export interface LookFacts {
  files: ReadonlyMap<string, CacheEntry>;
  repo: ReadonlyMap<string, string>;
  deleted: readonly Gone[];
  renamed?: ReadonlyMap<string, string>;
  localRenamed?: ReadonlySet<string>;
  foreign?: ReadonlyMap<string, string>;
  keptFromMain?: (path: string) => boolean;
  added?: ReadonlySet<string>;
  theirs?: ReadonlyMap<string, TheirReview>;
  live?: (path: string) => boolean;
  leftOut?: (path: string) => boolean;
  overlapping?: (path: string) => boolean | undefined;
}

export interface VaultStates {
  files: ReadonlyMap<string, VaultFile>;
  missing: MissingNotes;
}

class Unpaired<T> {
  private readonly bySha = new Map<string, { items: T[]; next: number }>();

  add(sha: string, item: T): void {
    const held = this.bySha.get(sha);
    if (held) held.items.push(item);
    else this.bySha.set(sha, { items: [item], next: 0 });
  }

  peek(sha: string): T | undefined {
    const held = this.bySha.get(sha);
    return held?.items[held.next];
  }

  take(sha: string): void {
    const held = this.bySha.get(sha);
    if (held) held.next++;
  }
}

export function vaultStates(looked: LookFacts): VaultStates {
  const { files, repo, deleted } = looked;
  const found = new Map<string, VaultFile>();
  const stateOf = (path: string, facts: OnBoth | OnlyHere | OnlyOnGitHub): VaultState => fileState({ ...facts, theirs: looked.theirs?.get(path), live: looked.live?.(path), leftOut: looked.leftOut?.(path) });
  const lost = new Map<string, Gone>();
  for (const gone of deleted) {
    if (files.has(gone.path) || !repo.has(gone.path) || lost.has(gone.path)) continue;
    lost.set(gone.path, gone);
  }
  const explicitFrom = new Map<string, string>();
  const reservedFrom = new Set<string>();
  for (const [to, from] of looked.renamed ?? []) {
    const target = files.get(to);
    const local = looked.localRenamed?.has(to) === true;
    const fromReady = local ? repo.has(from) && !files.has(from) : lost.has(from) && repo.get(from) === lost.get(from)!.sha;
    if (
      to !== from &&
      target !== undefined &&
      !repo.has(to) &&
      looked.foreign?.get(to) !== target.sha &&
      !looked.leftOut?.(to) &&
      fromReady &&
      !reservedFrom.has(from)
    ) {
      explicitFrom.set(to, from);
      reservedFrom.add(from);
    }
  }
  const sources = new Unpaired<string>();
  for (const gone of lost.values()) {
    if (!reservedFrom.has(gone.path) && repo.get(gone.path) === gone.sha) sources.add(gone.sha, gone.path);
  }
  const arrivals = new Unpaired<string>();
  for (const [path, sha] of repo) if (!files.has(path) && !lost.has(path) && !reservedFrom.has(path)) arrivals.add(sha, path);
  const renamedFrom = new Set<string>();
  const movedTo = new Set<string>();
  for (const [path, vault] of files) {
    const repoSha = repo.get(path);
    const foreign = looked.foreign?.get(path);
    const explicit = explicitFrom.get(path);
    const overlapping = repoSha !== undefined ? looked.overlapping?.(path) : undefined;
    const state = stateOf(path, repoSha !== undefined ? { vault, repoSha, foreign, ...(overlapping === undefined ? {} : { overlapping }) } : { vault, repoSha: null, foreign, renamedFrom: explicit ?? sources.peek(vault.sha), movedTo: arrivals.peek(vault.sha), keptFromMain: looked.keptFromMain?.(path) });
    const file = comparedOf(state);
    if (file?.kind === "here" && file.change === "renamed") {
      if (explicit === undefined) sources.take(vault.sha);
      renamedFrom.add(file.from);
    } else if (file?.kind === "github" && file.change === "moved") {
      arrivals.take(vault.sha);
      movedTo.add(file.to);
    }
    found.set(path, { path, state, sha: vault.sha, repoSha: repoSha ?? null, base: vault.base });
  }
  for (const gone of lost.values()) {
    if (renamedFrom.has(gone.path)) continue;
    const repoSha = repo.get(gone.path)!;
    found.set(gone.path, { path: gone.path, state: stateOf(gone.path, { gone, repoSha }), sha: gone.sha, repoSha, base: gone.base });
  }
  const missing = missingNotes(
    repo.keys(),
    files.keys(),
    renamedFrom.size > 0 ? [...deleted.map((gone) => gone.path), ...renamedFrom] : deleted.map((gone) => gone.path),
  );
  const onGitHub = (path: string, nameTaken: boolean): void => {
    if (movedTo.has(path)) return;
    const repoSha = repo.get(path)!;
    found.set(path, { path, state: stateOf(path, { repoSha, nameTaken }), sha: null, repoSha, base: null, added: looked.added?.has(path) === true });
  };
  for (const path of missing.copy) onGitHub(path, false);
  for (const path of missing.skipped) onGitHub(path, true);
  return { files: found, missing };
}

export function placeUnder(linked: string, path: string): { path: string; folder: string; top: string } {
  const under = underFolder(linked, path) ?? path;
  const slash = under.lastIndexOf("/");
  const folder = slash === -1 ? "" : under.slice(0, slash);
  const firstSlash = folder.indexOf("/");
  return { path: under, folder, top: firstSlash === -1 ? folder : folder.slice(0, firstSlash) };
}

export function onGitHubFiles(states: VaultStates): string[] {
  const found: string[] = [];
  for (const file of states.files.values()) {
    const compared = comparedOf(file.state);
    if (compared === null || compared.kind !== "github" || onlyGitHubHas(file, compared)) continue;
    found.push(file.path);
  }
  return found.sort(byName);
}

const onlyGitHubHas = (file: VaultFile, compared: Compared): boolean => file.sha === null && compared.kind === "github" && compared.change === "new";
