import { gitBlobShaOfTextAsync, hashAlgorithmOfOid } from "./blob-sha";
import { cleanFileTexts } from "./same-text";

export const SYNC_CHECK_MAX_CHARS = 16 * 1024;

export const QUIET_MS = 250;

const nextTask = (): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, 0));

export async function matchesCleanFileAsync(text: string, repoSha: string, diskSha: string | null): Promise<boolean> {
  const algo = hashAlgorithmOfOid(repoSha);
  for (const candidate of cleanFileTexts(text)) {
    const sha = await gitBlobShaOfTextAsync(candidate, algo);
    if (sha === repoSha || (diskSha !== null && sha === diskSha)) return true;
    await nextTask();
  }
  return false;
}

export interface Known {
  repoSha: string;
  diskSha: string | null;
}

export interface DirtyCheckHost {
  read(path: string): string | null;
  known(path: string): Known | null;
  edited(path: string): void;
  settled(path: string, clean: boolean): void;
}

export class DirtyCheck {
  private readonly versions = new Map<string, number>();
  private readonly timers = new Map<string, number>();
  private readonly running = new Set<string>();
  private disposed = false;

  constructor(
    private readonly host: DirtyCheckHost,
    private readonly quietMs = QUIET_MS,
  ) {}

  changed(path: string, size: number): boolean {
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
    window.clearTimeout(this.timers.get(path));
    this.timers.delete(path);
    if (size <= SYNC_CHECK_MAX_CHARS) return false;
    this.host.edited(path);
    this.timers.set(path, window.setTimeout(() => this.start(path), this.quietMs));
    return true;
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
  }

  private start(path: string): void {
    this.timers.delete(path);
    if (this.disposed || this.running.has(path)) return;
    this.running.add(path);
    void this.run(path)
      .catch(() => undefined)
      .finally(() => this.running.delete(path));
  }

  private async run(path: string): Promise<void> {
    const seen = this.versions.get(path) ?? 0;
    const known = this.host.known(path);
    const text = this.host.read(path);
    if (known === null || text === null) return;
    const clean = await matchesCleanFileAsync(text, known.repoSha, known.diskSha);
    if (this.disposed) return;
    if ((this.versions.get(path) ?? 0) === seen) this.host.settled(path, clean);
    else if (!this.timers.has(path)) this.timers.set(path, window.setTimeout(() => this.start(path), this.quietMs));
  }
}
