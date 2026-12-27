import { retryAfterFromError } from "../api/retry-after";
import { AuthError } from "../auth/errors";
import type { BridgeReason } from "../auth/token-source";

export function isTerminalBridgeError(error: unknown): boolean {
  if (error instanceof AuthError) {
    if (
      error.code === "signed_out" ||
      error.code === "document_deleted" ||
      error.code === "plugin_outdated" ||
      error.code === "room_ended" ||
      error.status === 403
    ) {
      return true;
    }
  }
  if (typeof error === "object" && error !== null) {
    const detail = error as { code?: unknown; reason?: unknown; status?: unknown };
    if (detail.reason === "forbidden" || detail.code === "forbidden" || detail.status === 403) return true;
  }
  return false;
}

export const BRIDGE_ASK_WAITS_MS: readonly number[] = [8_000, 2_000, 5_000, 10_000, 10_000, 10_000, 10_000, 10_000, 60_000];

export const LEAVE_WAIT_MIN_MS = 500;
export const LEAVE_WAIT_MAX_MS = 5_000;

const MOST_TOLD_S = 600;

export const positiveSeconds = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);

export interface BridgeHint {
  waitSeconds?: number;
  reason?: BridgeReason;
  startingSeconds?: number;
}

function startingFrom(answer: unknown): number {
  if (typeof answer !== "object" || answer === null) return 0;
  const raw = answer as { bridgeStartingSeconds?: unknown; bridge?: { startingSeconds?: unknown } | null };
  const seconds = positiveSeconds(raw.bridgeStartingSeconds ?? raw.bridge?.startingSeconds);
  return seconds === undefined ? 0 : Math.min(seconds, MOST_TOLD_S) * 1000;
}

function waitFrom(answer: unknown): number {
  if (typeof answer !== "object" || answer === null) return 0;
  const raw = answer as { bridgeWaitSeconds?: unknown; bridge?: { waitSeconds?: unknown } | null };
  const seconds = raw.bridgeWaitSeconds ?? raw.bridge?.waitSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MOST_TOLD_S) * 1000 : 0;
}

function reasonFrom(answer: unknown): BridgeReason | null {
  if (typeof answer !== "object" || answer === null) return null;
  const raw = answer as { bridgeReason?: unknown; bridge?: { reason?: unknown } | null };
  const reason = raw.bridgeReason ?? raw.bridge?.reason;
  return reason === "full" ? "full" : null;
}

const JITTER = 0.25;

export class BridgeRequests {
  private timer: number | null = null;
  private asking = false;
  private wanted = false;
  private tries = 0;
  private stopped = false;
  private told = 0;
  private holdUntil: number | null = null;
  private latestReason: BridgeReason | null = null;
  private startingUntilMs: number | null = null;
  private generation = 0;

  constructor(
    private readonly ask: () => Promise<unknown>,
    private readonly random: () => number = () => Math.random(),
    private readonly onChange?: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  get isStopped(): boolean {
    return this.stopped;
  }

  get retryAt(): number | null {
    return this.holdUntil !== null && this.holdUntil > this.now() ? this.holdUntil : null;
  }

  get reason(): BridgeReason | null {
    return this.latestReason;
  }

  get startingUntil(): number | null {
    return this.startingUntilMs !== null && this.startingUntilMs > this.now() ? this.startingUntilMs : null;
  }

  seed(hint: BridgeHint | null | undefined): void {
    if (this.stopped || !hint) return;
    let changed = false;
    const wait = typeof hint.waitSeconds === "number" && Number.isFinite(hint.waitSeconds) && hint.waitSeconds > 0 ? Math.min(hint.waitSeconds, MOST_TOLD_S) * 1000 : 0;
    if (wait > 0) {
      this.told = wait;
      this.holdUntil = this.now() + wait;
      changed = true;
    }
    const starting = positiveSeconds(hint.startingSeconds);
    if (starting !== undefined) {
      this.startingUntilMs = this.now() + Math.min(starting, MOST_TOLD_S) * 1000;
      changed = true;
    }
    if (hint.reason === "full" && this.latestReason !== "full") {
      this.latestReason = "full";
      changed = true;
    }
    if (changed) {
      if (this.wanted && !this.asking) {
        this.clear();
        this.wait();
      }
      this.onChange?.();
    }
  }

  missing(missing: boolean, clearHint = true): void {
    if (this.stopped) return;
    this.wanted = missing;
    if (!missing) {
      this.clear();
      this.tries = 0;
      if (!clearHint) return;
      const had = this.told > 0 || this.holdUntil !== null || this.latestReason !== null || this.startingUntilMs !== null;
      this.told = 0;
      this.holdUntil = null;
      this.latestReason = null;
      this.startingUntilMs = null;
      if (had) this.onChange?.();
    } else this.wait();
  }

  leftOnPurpose(): void {
    if (this.stopped || !this.wanted || this.asking) return;
    this.clear();
    this.timer = window.setTimeout(() => void this.run(), LEAVE_WAIT_MIN_MS + (LEAVE_WAIT_MAX_MS - LEAVE_WAIT_MIN_MS) * this.random());
  }

  askNow(force = false): void {
    if (this.holdUntil !== null && this.now() >= this.holdUntil) {
      this.told = 0;
      this.holdUntil = null;
    }
    if (this.stopped || !this.wanted || this.asking || (!force && this.told > 0)) return;
    this.clear();
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
    this.told = 0;
    this.holdUntil = null;
    this.startingUntilMs = null;
  }

  reset(): void {
    this.generation += 1;
    this.stopped = false;
    this.asking = false;
    this.wanted = false;
    this.tries = 0;
    this.clear();
    this.told = 0;
    this.holdUntil = null;
    this.latestReason = null;
    this.startingUntilMs = null;
  }

  private clear(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  private wait(): void {
    if (this.stopped || !this.wanted || this.timer !== null || this.asking) return;
    const base = BRIDGE_ASK_WAITS_MS[Math.min(this.tries, BRIDGE_ASK_WAITS_MS.length - 1)] ?? 0;
    this.timer = window.setTimeout(() => void this.run(), Math.max(base * (1 - JITTER + 2 * JITTER * this.random()), this.told));
  }

  private async run(): Promise<void> {
    const gen = this.generation;
    this.timer = null;
    this.asking = true;
    this.tries++;
    this.told = 0;
    const prevHold = this.holdUntil;
    this.holdUntil = null;
    if (prevHold !== null) this.onChange?.();
    try {
      const answer = await this.ask();
      if (gen !== this.generation) return;
      this.told = waitFrom(answer);
      this.latestReason = reasonFrom(answer);
      const starting = startingFrom(answer);
      this.startingUntilMs = starting > 0 ? this.now() + starting : null;
      this.holdUntil = this.told > 0 ? this.now() + this.told : null;
    } catch (error) {
      if (gen !== this.generation) return;
      this.startingUntilMs = null;
      if (isTerminalBridgeError(error)) {
        this.stop();
        this.latestReason = null;
      } else {
        this.told = retryAfterFromError(error, MOST_TOLD_S * 1000) ?? 0;
        this.latestReason = null;
        this.holdUntil = this.told > 0 ? this.now() + this.told : null;
      }
    } finally {
      if (gen === this.generation) this.asking = false;
    }
    if (gen !== this.generation) return;
    this.onChange?.();
    this.wait();
  }
}
