import { isBranchName, keptBranch } from "./auth/note-branch";
import type { BaseStore } from "./disk/bases";
import { asRepo, type GithubRepo, isRepoName, knownRepoOf, normalizeFolder, onBranch, withKnownRepo, withRepoFolder } from "./mapping";
import { sameStayPlace, type DeviceSettings, type Settings, type StayPlace, stayPlaceOf } from "./settings";

export interface Mapping {
  repo: string;
  folder: string;
  branch?: string;
  github?: GithubRepo;
}

const newBranch = (config: Settings, mapping: Mapping): string | null =>
  isBranchName(mapping.branch) && keptBranch(mapping.branch) !== knownRepoOf(config, mapping.repo)?.branch ? mapping.branch : null;

function learnedMapping(config: Settings, repo: string, branch: string): Mapping | null {
  const mapping = { repo, folder: config.folder, branch };
  return repo === config.repo && newBranch(config, mapping) !== null ? mapping : null;
}

const newRepo = (config: Settings, { repo, github }: Mapping): ReturnType<typeof asRepo> => (github === undefined ? null : asRepo(knownRepoOf(config, repo), github));

export interface Learners {
  learnBranch(repo: string, branch: string): Promise<void>;
  learnRepo(repo: string, github: GithubRepo): Promise<void>;
}

export function learners(config: () => Settings, remember: () => void, apply: (mapping: () => Mapping | null) => Promise<void>): Learners {
  const move = (mapping: () => Mapping | null): Promise<void> => (mapping() === null ? Promise.resolve() : apply(mapping).catch(() => undefined));
  return {
    learnBranch: (repo, branch) => move(() => learnedMapping(config(), repo, branch)),
    learnRepo: async (repo, github) => {
      const mapping = (): Mapping => ({ repo, folder: config().folder, github });
      const learned = (): ReturnType<typeof asRepo> => (repo === config().repo ? newRepo(config(), mapping()) : null);
      const first = learned();
      if (first === null) return;
      if (first.moved) return move(() => (learned() === null ? null : mapping()));
      config().knownRepos = withKnownRepo(config().knownRepos, repo, first.known, config().server);
      remember();
    },
  };
}

export function leaveRepo(repo: string, startedOver: boolean, { deferredNew, bases }: { deferredNew: Map<string, unknown>; bases: Pick<BaseStore, "forgetRepo"> }): void {
  for (const key of [...deferredNew.keys()]) if (key.startsWith(`${repo}\0`)) deferredNew.delete(key);
  if (startedOver) bases.forgetRepo(repo);
}

export class RepoSwitchGate {
  private loading = false;
  private pendingEmit = false;
  private gen = 0;
  private applyQueue: Promise<void> = Promise.resolve();

  enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.applyQueue.then(step, step);
    this.applyQueue = next.catch(() => undefined);
    return next;
  }

  isLoading(): boolean {
    return this.loading;
  }

  begin(placeChanged: boolean, mappedToRepo: boolean): number {
    if (placeChanged && mappedToRepo) {
      this.loading = true;
      this.pendingEmit = true;
      return ++this.gen;
    }
    if (!mappedToRepo) {
      this.loading = false;
      this.pendingEmit = false;
    }
    return 0;
  }

  markEmitting(token: number): void {
    if (token !== 0 && token === this.gen) this.pendingEmit = false;
  }

  settleIfReady(phase: string): boolean {
    if (this.pendingEmit || !this.loading || phase === "loading") return false;
    this.loading = false;
    return true;
  }
}

export function applyMappingUpdate(
  config: Settings,
  device: DeviceSettings,
  mapping: Mapping,
  options?: { fromLink?: boolean },
): {
  before: string;
  changedPlace: boolean;
  pausedFromLink: boolean;
  pausedReplaced: boolean;
  startedOver: boolean;
  deviceOptions?: { stayPlace?: StayPlace | null };
} {
  const before = config.repo;
  const folderBefore = config.folder;
  const branch = newBranch(config, mapping);
  if (branch !== null) config.knownRepos = withKnownRepo(config.knownRepos, mapping.repo, onBranch(knownRepoOf(config, mapping.repo), branch), config.server);
  const learned = newRepo(config, mapping);
  if (learned !== null) config.knownRepos = withKnownRepo(config.knownRepos, mapping.repo, learned.known, config.server);
  const pausedReplaced = learned?.replaced === true && config.stayConnected;
  if (pausedReplaced) config.stayConnected = false;
  if (isRepoName(before) && before !== mapping.repo) {
    config.repoFolders = withRepoFolder(config.repoFolders, before, folderBefore, config.server);
  }
  config.repo = mapping.repo;
  config.folder = mapping.folder;
  if (isRepoName(mapping.repo)) {
    config.repoFolders = withRepoFolder(config.repoFolders, mapping.repo, mapping.folder, config.server);
  }
  const changedPlace = mapping.repo !== before || normalizeFolder(mapping.folder) !== normalizeFolder(folderBefore) || branch !== null || learned?.moved === true;
  const nextPlace = stayPlaceOf(config);
  let pausedFromLink = false;
  let deviceOptions: { stayPlace?: StayPlace | null } | undefined;
  if (options?.fromLink) {
    if (config.stayConnected) {
      const placed = device.readStayPlace();
      if (placed === null || !sameStayPlace(placed, nextPlace)) {
        config.stayConnected = false;
        pausedFromLink = true;
      }
    }
  } else if (config.stayConnected && isRepoName(config.repo)) {
    deviceOptions = { stayPlace: nextPlace };
  }
  return {
    before,
    changedPlace,
    pausedFromLink,
    pausedReplaced,
    startedOver: learned?.moved === true,
    ...(deviceOptions ? { deviceOptions } : {}),
  };
}

export function shouldPreparePlaceSwitch(config: Settings, mapping: Mapping): boolean {
  return isRepoName(config.repo) && (mapping.repo !== config.repo || normalizeFolder(mapping.folder) !== normalizeFolder(config.folder) || newBranch(config, mapping) !== null || newRepo(config, mapping)?.moved === true);
}
