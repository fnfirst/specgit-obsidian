import { isRepoName, normalizeFolder, withRepoFolder } from "./mapping";
import { sameStayPlace, type DeviceSettings, type Settings, type StayPlace, stayPlaceOf } from "./settings";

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
  mapping: { repo: string; folder: string },
  options?: { fromLink?: boolean },
): {
  before: string;
  changedPlace: boolean;
  pausedFromLink: boolean;
  deviceOptions?: { stayPlace?: StayPlace | null };
} {
  const before = config.repo;
  const folderBefore = config.folder;
  if (isRepoName(before) && before !== mapping.repo) {
    config.repoFolders = withRepoFolder(config.repoFolders, before, folderBefore, config.server);
  }
  config.repo = mapping.repo;
  config.folder = mapping.folder;
  if (isRepoName(mapping.repo)) {
    config.repoFolders = withRepoFolder(config.repoFolders, mapping.repo, mapping.folder, config.server);
  }
  const changedPlace = mapping.repo !== before || normalizeFolder(mapping.folder) !== normalizeFolder(folderBefore);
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
    ...(deviceOptions ? { deviceOptions } : {}),
  };
}

export function shouldPreparePlaceSwitch(config: Settings, mapping: { repo: string; folder: string }): boolean {
  return isRepoName(config.repo) && (mapping.repo !== config.repo || normalizeFolder(mapping.folder) !== normalizeFolder(config.folder));
}
