import type { ReviewFacts } from "../shared/status-panel";

export const UNCOMPUTED_RECHECK_MS = [2_500, 6_000, 12_000, 20_000, 30_000, 45_000, 60_000] as const;

interface FlightPaths {
  [path: string]: ReadonlyArray<{ prNumber?: number; prMergeableState?: string | null }>;
}

export interface UncomputedHost {
  fact: (prNumber: number) => ReviewFacts | undefined;
  flightPaths: () => FlightPaths | undefined;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  read: (prNumber: number) => void;
  disposed: () => boolean;
}

export class UncomputedRechecks {
  private readonly timers = new Map<number, unknown>();
  private readonly tries = new Map<number, number>();

  constructor(private readonly host: UncomputedHost) {}

  leansOnFlightDirty(prNumber: number): boolean {
    const fact = this.host.fact(prNumber);
    if (fact === undefined) return false;
    const uncomputed = fact.mergeable === null || fact.mergeableState === "unknown" || fact.mergeableState === null;
    if (!uncomputed) return false;
    const paths = this.host.flightPaths();
    if (!paths) return false;
    return Object.values(paths).some((entries) => entries.some((one) => one.prNumber === prNumber && one.prMergeableState === "dirty"));
  }

  needsRecheck(prNumber: number): boolean {
    if (this.leansOnFlightDirty(prNumber)) return true;
    const fact = this.host.fact(prNumber);
    return fact !== undefined && fact.state === "open" && (fact.mergeable === null || fact.mergeableState === "unknown");
  }

  private cancelOne(prNumber: number): void {
    const pending = this.timers.get(prNumber);
    if (pending !== undefined) {
      this.host.clearTimer(pending);
      this.timers.delete(prNumber);
    }
    this.tries.delete(prNumber);
  }

  watch(numbers: readonly number[]): void {
    const active = new Set(numbers);
    for (const number of [...this.timers.keys()]) {
      if (!active.has(number)) this.cancelOne(number);
    }
    for (const number of numbers) {
      if (!this.needsRecheck(number)) {
        this.cancelOne(number);
        continue;
      }
      if (this.timers.has(number)) continue;
      const tries = this.tries.get(number) ?? 0;
      const wait = UNCOMPUTED_RECHECK_MS[tries];
      if (wait === undefined) continue;
      this.tries.set(number, tries + 1);
      this.timers.set(
        number,
        this.host.setTimer(() => {
          this.timers.delete(number);
          if (!this.host.disposed()) this.host.read(number);
        }, wait),
      );
    }
  }

  clear(): void {
    for (const handle of this.timers.values()) this.host.clearTimer(handle);
    this.timers.clear();
    this.tries.clear();
  }
}
