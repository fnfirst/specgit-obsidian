import { DEFAULT_SERVER, normalizeServer } from "./auth/config";
import { keptBranch } from "./auth/note-branch";

export interface DocumentRef {
  repo: string;
  path: string;
}

export const docKey = (doc: DocumentRef): string => `${doc.repo}\0${doc.path}`;

export interface MappingSettings {
  repo: string;
  folder: string;
  server?: string;
  repoFolders?: Readonly<Record<string, string>>;
  knownRepos?: KnownRepos;
}

export interface KnownRepo {
  branch?: string;
  turn?: number;
  id?: number;
  hadCommits?: true;
}

export interface GithubRepo {
  id: number;
  noCommits: boolean;
}

export type KnownRepos = Readonly<Record<string, KnownRepo>>;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const isRepoName = (value: string): boolean => REPO.test(value);

export const normalizeFolder = (folder: string): string => folder.trim().replace(/^\/+|\/+$/g, "");

export const noteName = (path: string): string => (path.split("/").pop() ?? path).replace(/\.md$/i, "");

export const fileName = (path: string): string => path.split("/").pop() ?? path;

const MAX_UNIQUE_NOTE_NAME = 60;

export function uniqueNoteName(path: string, maxLength = MAX_UNIQUE_NOTE_NAME): string {
  const name = noteName(path);
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return name;
  const folder = path.slice(0, slash);
  const full = `${folder}/${name}`;
  if (full.length <= maxLength) return full;
  const tailBudget = maxLength - name.length - 3;
  if (tailBudget >= 1) {
    let split = folder.indexOf("/");
    while (split !== -1) {
      const tail = folder.slice(split + 1);
      if (tail.length <= tailBudget) return `…/${tail}/${name}`;
      split = folder.indexOf("/", split + 1);
    }
    return `…${folder.slice(-tailBudget)}/${name}`;
  }
  if (name.length + 2 <= maxLength) return `…/${name}`;
  return name.length > maxLength ? `${name.slice(0, Math.max(1, maxLength - 1))}…` : name;
}

function noticeNoteName(path: string, peers: Iterable<string>): string {
  const base = noteName(path).toLowerCase();
  for (const other of peers) {
    if (other !== path && noteName(other).toLowerCase() === base) {
      return uniqueNoteName(path);
    }
  }
  return noteName(path);
}

interface KnownNoticeLook {
  files: ReadonlyMap<string, unknown>;
  repo: ReadonlyMap<string, unknown>;
  drafts?: { byPath: ReadonlyMap<string, unknown> };
}

interface CachedBasenameIndex {
  filesSize: number;
  repoSize: number;
  draftsSize: number;
  index: Map<string, string | null>;
}

const NOTICE_BASENAME_INDEX = new WeakMap<KnownNoticeLook, CachedBasenameIndex>();

function basenameIndexFor(looked: KnownNoticeLook): Map<string, string | null> {
  const filesSize = looked.files.size;
  const repoSize = looked.repo.size;
  const draftsSize = looked.drafts?.byPath.size ?? -1;
  const cached = NOTICE_BASENAME_INDEX.get(looked);
  if (cached && cached.filesSize === filesSize && cached.repoSize === repoSize && cached.draftsSize === draftsSize) {
    return cached.index;
  }
  const index = new Map<string, string | null>();
  const add = (path: string): void => {
    const base = noteName(path).toLowerCase();
    const prev = index.get(base);
    if (prev === undefined) index.set(base, path);
    else if (prev !== path) index.set(base, null);
  };
  for (const path of looked.files.keys()) add(path);
  for (const path of looked.repo.keys()) add(path);
  if (looked.drafts) for (const path of looked.drafts.byPath.keys()) add(path);
  NOTICE_BASENAME_INDEX.set(looked, { filesSize, repoSize, draftsSize, index });
  return index;
}

export const lookedNoticeName = (
  looked: KnownNoticeLook | null | undefined,
  path: string,
  extra?: Iterable<string>,
): string => {
  const base = noteName(path).toLowerCase();
  if (looked) {
    const hit = basenameIndexFor(looked).get(base);
    if (hit === null || (hit !== undefined && hit !== path)) return uniqueNoteName(path);
  }
  if (extra) return noticeNoteName(path, extra);
  return noteName(path);
};

export const lookedRenamedNames = (
  looked: KnownNoticeLook | null | undefined,
  from: string,
  to: string,
): [string, string] => {
  const extra = [from, to];
  return [lookedNoticeName(looked, from, extra), lookedNoticeName(looked, to, extra)];
};

export const LISTED_FILE = /\.(md|canvas|base)$/i;

const KIND_OF: Record<string, "note" | "board" | "base"> = { md: "note", canvas: "board", base: "base" };

type RepoFile = NoteFile | { kind: "board" | "base"; doc: DocumentRef; live?: true };

export type NoteFile = { kind: "note"; doc: DocumentRef };

export type FileKind = "board" | "base" | "other";

export type PathKind = "note" | FileKind;

export type Place = RepoFile | { kind: "other" | "unlinked" } | { kind: "outside"; file: PathKind; owner?: { repo: string; folder: string } };

export const isRepoFile = (place: Place): place is RepoFile => "doc" in place;

export type LivePlace = NoteFile | { kind: "base"; doc: DocumentRef; live: true };

export const goesLive = (place: Place): place is LivePlace => place.kind === "note" || (isRepoFile(place) && place.live === true);

export const isBasePath = (path: string | null | undefined): boolean => typeof path === "string" && pathKind(path) === "base";

export const pathKind = (vaultPath: string): PathKind => KIND_OF[LISTED_FILE.exec(vaultPath)?.[1]?.toLowerCase() ?? ""] ?? "other";

export const repoFolderKey = (repo: string, server = DEFAULT_SERVER): string => `${normalizeServer(server)}\n${repo.trim()}`;

export function parseRepoFolderEntry(key: string): { server: string; repo: string } | null {
  const split = key.indexOf("\n");
  if (split === -1) {
    const repo = key.trim();
    return isRepoName(repo) ? { server: normalizeServer(DEFAULT_SERVER), repo } : null;
  }
  const server = key.slice(0, split).trim();
  const repo = key.slice(split + 1).trim();
  return server !== "" && isRepoName(repo) ? { server: normalizeServer(server), repo } : null;
}

export function withRepoFolder(
  current: Readonly<Record<string, string>> | undefined,
  repo: string,
  folder: string,
  server = DEFAULT_SERVER,
): Record<string, string> {
  const next: Record<string, string> = {};
  const targetServer = normalizeServer(server);
  const targetRepoLower = repo.trim().toLowerCase();
  for (const [key, value] of Object.entries(current ?? {})) {
    const parsed = parseRepoFolderEntry(key);
    if (!parsed || typeof value !== "string") continue;
    if (parsed.server === targetServer && parsed.repo.toLowerCase() === targetRepoLower) continue;
    next[repoFolderKey(parsed.repo, parsed.server)] = normalizeFolder(value);
  }
  if (isRepoName(repo.trim())) next[repoFolderKey(repo, targetServer)] = normalizeFolder(folder);
  return next;
}

const isKeyOf = (key: string, repo: string, server: string): boolean => {
  const parsed = parseRepoFolderEntry(key);
  return parsed !== null && parsed.server === normalizeServer(server) && parsed.repo.toLowerCase() === repo.trim().toLowerCase();
};

export function withKnownRepo(current: KnownRepos | undefined, repo: string, known: KnownRepo, server = DEFAULT_SERVER): KnownRepos {
  const others = Object.entries(current ?? {}).filter(([key]) => !isKeyOf(key, repo, server));
  return Object.fromEntries(isRepoName(repo.trim()) ? [...others, [repoFolderKey(repo, server), known]] : others);
}

export const knownRepoOf = (settings: Pick<MappingSettings, "knownRepos" | "server">, repo: string): KnownRepo | undefined =>
  Object.entries(settings.knownRepos ?? {}).find(([key]) => isKeyOf(key, repo, settings.server ?? DEFAULT_SERVER))?.[1];

const nextTurn = (known: KnownRepo | undefined): { turn: number } => ({ turn: (known?.turn ?? 0) + 1 });

export function onBranch(known: KnownRepo | undefined, branch: string): KnownRepo {
  const { branch: _left, ...rest } = known ?? {};
  const kept = keptBranch(branch);
  return { ...rest, ...(kept === undefined ? {} : { branch: kept }), ...(known === undefined ? {} : nextTurn(known)) };
}

export function asRepo(known: KnownRepo | undefined, { id, noCommits }: GithubRepo): { known: KnownRepo; moved: boolean; replaced: boolean } | null {
  const hadCommits = noCommits ? {} : { hadCommits: true as const };
  if (known?.id === id) return noCommits || known.hadCommits === true ? null : { known: { ...known, ...hadCommits }, moved: false, replaced: false };
  const { hadCommits: _old, ...rest } = known ?? {};
  const replaced = known?.id !== undefined;
  const moved = replaced || noCommits;
  return { known: { ...rest, id, ...hadCommits, ...(moved ? nextTurn(known) : {}) }, moved, replaced };
}

export function hadCommits(settings: MappingSettings, id: number | undefined): boolean {
  const known = knownRepoOf(settings, settings.repo);
  return known?.id !== undefined && known.id === id && known.hadCommits === true;
}

export function otherRepoFolderOwner(settings: MappingSettings, vaultPath: string): { repo: string; folder: string } | null {
  if (!isRepoName(settings.repo) || !settings.repoFolders) return null;
  const activeServer = normalizeServer(settings.server ?? DEFAULT_SERVER);
  const activeRepoLower = settings.repo.trim().toLowerCase();
  const activeFolder = normalizeFolder(settings.folder);
  let best: { repo: string; folder: string } | null = null;
  for (const [key, rawFolder] of Object.entries(settings.repoFolders)) {
    if (typeof rawFolder !== "string") continue;
    const parsed = parseRepoFolderEntry(key);
    if (!parsed) continue;
    if (parsed.server === activeServer && parsed.repo.toLowerCase() === activeRepoLower) continue;
    const otherFolder = normalizeFolder(rawFolder);
    if (otherFolder === "") continue;
    if (activeFolder !== "" && !otherFolder.startsWith(`${activeFolder}/`)) continue;
    if (underFolder(otherFolder, vaultPath) === null) continue;
    if (best === null || otherFolder.length > best.folder.length) {
      best = { repo: parsed.repo, folder: otherFolder };
    }
  }
  return best;
}

export function underFolder(folder: string, vaultPath: string): string | null {
  if (folder === "") return vaultPath;
  return vaultPath.startsWith(`${folder}/`) ? vaultPath.slice(folder.length + 1) : null;
}

export function underMappingFolder(settings: MappingSettings, vaultPath: string): string | null {
  if (!isRepoName(settings.repo)) return null;
  if (otherRepoFolderOwner(settings, vaultPath) !== null) return null;
  return underFolder(normalizeFolder(settings.folder), vaultPath);
}

export function placeOf(settings: MappingSettings, vaultPath: string, liveBases = false): Place {
  if (!isRepoName(settings.repo)) return { kind: "unlinked" };
  const folder = normalizeFolder(settings.folder);
  const kind = pathKind(vaultPath);
  const path = underFolder(folder, vaultPath);
  if (path === null) return { kind: "outside", file: kind };
  const owner = otherRepoFolderOwner(settings, vaultPath);
  if (owner !== null) return { kind: "outside", file: kind, owner };
  if (kind === "other") return { kind: "other" };
  return { kind, doc: { repo: settings.repo, path }, ...(kind === "base" && liveBases ? { live: true as const } : {}) };
}

export function placeKeyOf(settings: MappingSettings): string {
  const { branch, turn } = knownRepoOf(settings, settings.repo) ?? {};
  const parts = [settings.repo, normalizeFolder(settings.folder), ...(branch === undefined && turn === undefined ? [] : [branch ?? ""]), ...(turn === undefined ? [] : [String(turn)])];
  return parts.join("\n");
}

export const repoOfPlaceKey = (key: string): string => key.split("\n")[0] ?? "";

export const isHiddenPath = (path: string): boolean => path.startsWith(".") || path.includes("/.");

const UNSAFE_VAULT_CHARS = /[\\:\p{Cc}]/u;

export function normalizeConfigDir(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

export function isVaultTarget(path: string, configDir = ""): boolean {
  if (!path || path.startsWith("/") || UNSAFE_VAULT_CHARS.test(path)) return false;
  if (path.split("/").some((part) => part === "")) return false;
  if (isHiddenPath(path)) return false;
  const config = typeof configDir === "string" ? normalizeConfigDir(configDir) : "";
  if (config !== "") {
    const lowerPath = path.normalize("NFC").toLowerCase();
    const lowerConfig = config.toLowerCase();
    if (lowerPath === lowerConfig || lowerPath.startsWith(`${lowerConfig}/`)) return false;
  }
  return true;
}

export interface VaultPathEntry {
  path: string;
  folder?: boolean;
}

const caseSegKey = (segment: string): string => segment.normalize("NFC").toLowerCase();

export const casePathKey = (path: string): string => path.normalize("NFC").toLowerCase();

const isInPathChain = (candidate: string, target: string): boolean => candidate === target || target.startsWith(`${candidate}/`);

export function hasPathCaseCollision(entries: Iterable<VaultPathEntry>, target: string, excludeFrom?: string): boolean {
  if (!target || target === "/") return false;
  const tRaw = target.split("/");
  const tKey = tRaw.map(caseSegKey);
  const caseOnlySameFile = excludeFrom !== undefined && casePathKey(excludeFrom) === casePathKey(target);
  for (const entry of entries) {
    const p = entry.path;
    if (!p || p === "/") continue;
    const slash = p.indexOf("/");
    const first = slash === -1 ? p : p.slice(0, slash);
    if (caseSegKey(first) !== tKey[0]) continue;
    const pRaw = p.split("/");
    const limit = Math.min(pRaw.length, tRaw.length);
    for (let i = 0; i < limit; i++) {
      if (i > 0 && caseSegKey(pRaw[i]!) !== tKey[i]) break;
      if (i < tRaw.length - 1) {
        if (i === pRaw.length - 1 && entry.folder !== true) return true;
        if (pRaw[i] !== tRaw[i] && !(caseOnlySameFile && isInPathChain(p, excludeFrom))) return true;
      } else {
        if (pRaw.length > tRaw.length || entry.folder === true) return true;
        if (p !== target && p !== excludeFrom) return true;
      }
    }
  }
  return false;
}

export class CasePathIndex {
  private readonly files = new Map<string, Set<string>>();
  private readonly folders = new Map<string, Set<string>>();
  private readonly explicitFolders = new Set<string>();
  private readonly directChildren = new Map<string, Set<string>>();

  static from(entries: Iterable<VaultPathEntry>): CasePathIndex {
    const index = new CasePathIndex();
    for (const entry of entries) index.add(entry.path, entry.folder === true);
    return index;
  }

  static fromPaths(paths: Iterable<string>, extra?: Iterable<VaultPathEntry>): CasePathIndex {
    const index = new CasePathIndex();
    for (const path of paths) index.add(path, false);
    if (extra) for (const entry of extra) index.add(entry.path, entry.folder === true);
    return index;
  }

  add(path: string, folder = false): void {
    if (!path || path === "/") return;
    if (folder) this.explicitFolders.add(path);
    const bucket = folder ? this.folders : this.files;
    const key = casePathKey(path);
    let set = bucket.get(key);
    if (!set) {
      set = new Set();
      bucket.set(key, set);
    }
    set.add(path);
    let child = path;
    for (let slash = child.lastIndexOf("/"); slash > 0; slash = child.lastIndexOf("/")) {
      const parent = child.slice(0, slash);
      const parentKey = casePathKey(parent);
      let parents = this.folders.get(parentKey);
      if (!parents) {
        parents = new Set();
        this.folders.set(parentKey, parents);
      }
      parents.add(parent);
      let kids = this.directChildren.get(parent);
      if (!kids) {
        kids = new Set();
        this.directChildren.set(parent, kids);
      }
      kids.add(child);
      child = parent;
    }
  }

  removeFile(path: string, keepFolder?: (folder: string) => boolean): void {
    if (!path || path === "/") return;
    const key = casePathKey(path);
    const files = this.files.get(key);
    if (!files || !files.delete(path)) return;
    if (files.size === 0) this.files.delete(key);
    let child = path;
    for (let slash = child.lastIndexOf("/"); slash > 0; slash = child.lastIndexOf("/")) {
      const parent = child.slice(0, slash);
      const kids = this.directChildren.get(parent);
      if (kids) {
        kids.delete(child);
        if (kids.size === 0) this.directChildren.delete(parent);
      }
      if (this.directChildren.has(parent)) break;
      if (keepFolder ? keepFolder(parent) : this.explicitFolders.has(parent)) break;
      this.explicitFolders.delete(parent);
      const parentKey = casePathKey(parent);
      const parents = this.folders.get(parentKey);
      if (parents) {
        parents.delete(parent);
        if (parents.size === 0) this.folders.delete(parentKey);
      }
      child = parent;
    }
  }

  private onlyInChain(folder: string, from: string): boolean {
    let cur = folder;
    for (;;) {
      const kids = this.directChildren.get(cur);
      if (!kids) return true;
      let next: string | null = null;
      for (const child of kids) {
        if (!isInPathChain(child, from)) return false;
        if (child !== from) next = child;
      }
      if (next === null) return true;
      cur = next;
    }
  }

  collision(target: string, excludeFrom?: string): string | null {
    if (!target || target === "/") return null;
    const caseOnlySameFile = excludeFrom !== undefined && casePathKey(excludeFrom) === casePathKey(target);
    for (let slash = target.indexOf("/"); slash !== -1; slash = target.indexOf("/", slash + 1)) {
      const prefix = target.slice(0, slash);
      const key = casePathKey(prefix);
      const existingFiles = this.files.get(key);
      if (existingFiles && existingFiles.size > 0) return existingFiles.values().next().value!;
      const existingFolders = this.folders.get(key);
      if (existingFolders) {
        for (const existing of existingFolders) {
          if (existing === prefix) continue;
          if (caseOnlySameFile && excludeFrom.startsWith(`${existing}/`) && this.onlyInChain(existing, excludeFrom)) continue;
          return existing;
        }
      }
    }
    const key = casePathKey(target);
    const existingFolders = this.folders.get(key);
    if (existingFolders && existingFolders.size > 0) return existingFolders.values().next().value!;
    const existingFiles = this.files.get(key);
    if (existingFiles) {
      for (const existing of existingFiles) {
        if (existing === target || existing === excludeFrom) continue;
        return existing;
      }
    }
    return null;
  }
}

export function documentFor(settings: MappingSettings, vaultPath: string, liveBases = false): DocumentRef | null {
  const place = placeOf(settings, vaultPath, liveBases);
  return goesLive(place) ? place.doc : null;
}

export function fileFor(settings: MappingSettings, vaultPath: string): DocumentRef | null {
  const place = placeOf(settings, vaultPath);
  return isRepoFile(place) ? place.doc : null;
}
