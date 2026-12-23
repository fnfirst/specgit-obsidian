import { matchesCleanFileAsync, QUIET_MS, SYNC_CHECK_MAX_CHARS } from "./clean-check";

export type GitHubText = "same" | "differs" | "unknown";

interface GitHubBasis {
  known: string;
  disk: string | null;
  stamp: string;
}

interface GitHubTextHost {
  cached(path: string): { sha: string; lfSha?: string; same?: string; base: string | null } | undefined;
  repoSha(path: string): string | null | undefined;
  stat(path: string): { mtime: number; size: number } | undefined;
  text(path: string): string | null;
  matches(text: string, known: string, disk: string | null): boolean;
  offline(): boolean;
  answered(): void;
}

const keyOf = (basis: GitHubBasis): string => `${basis.known}|${basis.disk}|${basis.stamp}`;

export class GitHubTextCheck {
  private readonly answers = new Map<string, { key: string; answer: "same" | "differs" }>();
  private readonly versions = new Map<string, number>();
  private readonly timers = new Map<string, number>();
  private readonly running = new Set<string>();
  private disposed = false;

  constructor(private readonly host: GitHubTextHost) {}

  private basis(path: string): GitHubBasis | null {
    const cached = this.host.cached(path);
    const known = this.host.repoSha(path) ?? cached?.base ?? null;
    if (known === null) return null;
    const disk = cached && (cached.sha === known || cached.lfSha === known || cached.same === known) ? cached.sha : null;
    const stat = this.host.stat(path);
    return { known, disk, stamp: `${cached?.sha}|${stat?.mtime}|${stat?.size}` };
  }

  read(path: string): GitHubText {
    const basis = this.basis(path);
    if (basis === null) return "unknown";
    if (!/\.md$/i.test(path)) return basis.disk === null ? "differs" : "same";
    const hit = this.answers.get(path);
    if (hit?.key !== keyOf(basis) && !this.timers.has(path) && !this.running.has(path)) this.schedule(path, 0);
    return hit?.answer ?? "unknown";
  }

  changed(path: string): void {
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
    window.clearTimeout(this.timers.get(path));
    this.timers.delete(path);
    const basis = this.host.offline() && /\.md$/i.test(path) ? this.basis(path) : null;
    const text = basis === null ? null : this.host.text(path);
    if (basis === null || text === null) {
      this.answers.delete(path);
      return;
    }
    if (text.length <= SYNC_CHECK_MAX_CHARS) return this.set(path, basis, this.host.matches(text, basis.known, basis.disk));
    this.set(path, basis, false);
    this.schedule(path, QUIET_MS);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
  }

  private set(path: string, basis: GitHubBasis, same: boolean): void {
    this.answers.set(path, { key: keyOf(basis), answer: same ? "same" : "differs" });
  }

  private schedule(path: string, wait: number): void {
    this.timers.set(
      path,
      window.setTimeout(() => {
        this.timers.delete(path);
        if (this.disposed || this.running.has(path)) return;
        this.running.add(path);
        void this.run(path)
          .catch(() => undefined)
          .finally(() => this.running.delete(path));
      }, wait),
    );
  }

  private async run(path: string): Promise<void> {
    const seen = this.versions.get(path) ?? 0;
    const basis = this.basis(path);
    if (basis === null) return;
    const text = this.host.text(path);
    const same = text === null ? basis.disk !== null : await matchesCleanFileAsync(text, basis.known, basis.disk);
    if (this.disposed) return;
    if ((this.versions.get(path) ?? 0) !== seen) {
      if (!this.timers.has(path)) this.schedule(path, QUIET_MS);
      return;
    }
    this.set(path, basis, same);
    this.host.answered();
  }
}
