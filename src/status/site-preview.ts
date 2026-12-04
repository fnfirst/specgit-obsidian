import { sitePreviewDelay, type SitePreview } from "../shared/review-flow";

export interface SitePreviewTarget {
  number: number;
  merged: boolean;
}

export interface SitePreviewReader {
  snapshot: () => SitePreview | null;
  subscribe: (listener: () => void) => () => void;
}

export interface SitePreviewPorts {
  ask: (repo: string, prs: readonly SitePreviewTarget[], page: string | null) => Promise<{ previews: Map<number, SitePreview>; siteMode: boolean } | null>;
  repo: () => string;
  active: () => string | null;
  page?: (path: string) => string | null;
  review: (path: string) => { number: number; state: string } | null;
  published: (path: string) => boolean;
  visible: () => boolean;
  timers?: { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
}

export class SitePreviewStore implements SitePreviewReader {
  private readonly listeners = new Set<() => void>();
  private tracked: SitePreviewTarget | null = null;
  private trackedRepo = "";
  private trackedPage: string | null = null;
  private held: SitePreview | null = null;
  private timer: unknown = null;
  private asking: SitePreviewTarget | null = null;
  private disposed = false;
  private off = false;
  private last: { path: string; number: number } | null = null;

  constructor(private readonly ports: SitePreviewPorts) {}

  snapshot = (): SitePreview | null => this.held;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  sync(): void {
    if (this.disposed || this.off) return;
    const next = this.targetNow();
    const repo = this.ports.repo();
    const page = this.pageNow();
    const current = this.tracked;
    const samePlace = repo === this.trackedRepo && page === this.trackedPage;
    if (next !== null && current !== null && next.number === current.number && next.merged === current.merged && samePlace) return;
    const sameReview = next !== null && current !== null && next.number === current.number && samePlace;
    this.cancel();
    this.tracked = next;
    this.trackedRepo = repo;
    this.trackedPage = page;
    if (!sameReview && this.held !== null) {
      this.held = null;
      this.listeners.forEach((listener) => listener());
    }
    if (next !== null) void this.ask();
  }

  private pageNow(): string | null {
    const path = this.ports.active();
    return path === null ? null : (this.ports.page?.(path) ?? null);
  }

  private targetNow(): SitePreviewTarget | null {
    const path = this.ports.active();
    if (path === null) {
      this.last = null;
      return null;
    }
    if (this.last && this.last.path === path && this.ports.published(path)) return { number: this.last.number, merged: true };
    const pull = this.ports.review(path);
    if (pull && pull.number > 0 && pull.state !== "closed") {
      this.last = { path, number: pull.number };
      return { number: pull.number, merged: pull.state === "merged" };
    }
    this.last = null;
    return null;
  }

  wake(): void {
    if (this.disposed || this.off) return;
    this.sync();
    if (this.tracked !== null) void this.ask();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    this.listeners.clear();
  }

  private cancel(): void {
    if (this.timer !== null) (this.ports.timers?.clear ?? ((handle) => window.clearTimeout(handle as number)))(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    this.cancel();
    if (this.disposed || this.tracked === null) return;
    const delay = sitePreviewDelay(this.held, this.tracked.merged);
    if (delay === null) return;
    this.timer = (this.ports.timers?.set ?? ((run, ms) => window.setTimeout(run, ms)))(() => {
      this.timer = null;
      void this.ask();
    }, delay);
  }

  private async ask(): Promise<void> {
    const target = this.tracked;
    if (this.disposed || this.off || target === null || this.asking === target) return;
    if (!this.ports.visible()) return;
    this.cancel();
    this.asking = target;
    const repo = this.trackedRepo;
    const page = this.trackedPage;
    const answer = await this.ports.ask(repo, [target], page).catch(() => null);
    if (this.asking === target) this.asking = null;
    if (this.disposed || this.tracked !== target || this.trackedRepo !== repo || this.trackedPage !== page) return;
    if (answer && !answer.siteMode) {
      this.off = true;
      this.tracked = null;
      this.last = null;
      if (this.held !== null) {
        this.held = null;
        this.listeners.forEach((listener) => listener());
      }
      return;
    }
    if (answer) {
      const next = answer.previews.get(target.number) ?? null;
      const changed = JSON.stringify(next) !== JSON.stringify(this.held);
      this.held = next;
      if (changed) this.listeners.forEach((listener) => listener());
    }
    this.schedule();
  }
}
