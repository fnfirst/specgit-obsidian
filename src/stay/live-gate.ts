import type { Activity } from "./activity";

export type Bound = (path: string) => boolean;

export const boundChange = (bound: Bound | undefined, change: { path: string; from?: string }): boolean =>
  bound?.(change.path) === true || (change.from !== undefined && bound?.(change.from) === true);

export class LiveGate {
  private readonly paths = new Set<string>();
  readonly roomEnded = new Set<string>();
  readonly waiting = new Map<string, (prNumber: number | null) => Promise<void>>();

  constructor(
    private readonly freed: (paths: readonly string[]) => void,
    private readonly activity: Activity,
  ) {}

  readonly isBound: Bound = (path) => this.paths.has(path);

  readonly owns: Bound = (path) => this.paths.has(path) || this.waiting.has(path);

  bind(path: string): void {
    this.paths.add(path);
  }

  end(path: string): void {
    this.roomEnded.delete(path);
    if (this.paths.delete(path)) this.freed([path]);
  }

  move(from: string, to: string): void {
    const waits = this.waiting.get(from);
    if (waits !== undefined) {
      this.waiting.delete(from);
      this.waiting.set(to, waits);
    }
    if (!this.paths.delete(from)) return;
    this.paths.add(to);
    if (this.roomEnded.delete(from)) this.roomEnded.add(to);
    this.freed([from]);
  }

  write<T>(paths: string[], run: () => Promise<T>, left?: (result: T) => Readonly<Record<string, string>> | null): Promise<T> {
    return this.activity.during(paths, run, left);
  }
}

export interface Gated {
  readonly live: LiveGate;
}
