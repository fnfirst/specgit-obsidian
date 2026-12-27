import { stripBom, toLf } from "../disk/line-endings";
import type { DocumentRef } from "../mapping";
import { device } from "../network/device";
import { ROOM_BEHIND, type StepResult } from "../review/review-api";

const CHOICE_RETRY_DELAY_MS = 5_000;
const MIN_CHOICE_RETRY_MS = 1_000;
const MAX_CHOICE_RETRY_MS = 60_000;

type ChoiceRetryMode = "online" | "backoff";

interface QueuedChoiceRetry {
  readonly path: string;
  readonly doc: DocumentRef;
  readonly text: string;
  readonly expectBranch: string;
  readonly mode: ChoiceRetryMode;
  readonly retryAfterMs?: number;
}

interface ResolvedChoiceRetryHost {
  canRetry(path: string, doc: DocumentRef): boolean;
  readText(path: string): Promise<string | null>;
  save(doc: DocumentRef, text: string, expectBranch: string): Promise<StepResult>;
  onSaved(path: string, doc: DocumentRef, expectedText: string, currentText: string | null, body: unknown): void;
  onFailed(path: string, doc: DocumentRef, code: string | null): void;
}

interface PendingChoiceRetry {
  readonly item: QueuedChoiceRetry;
  readonly timer: number | null;
  readonly token: number;
}

function retryDelayMs(retryAfterMs: number | undefined): number {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(MAX_CHOICE_RETRY_MS, Math.max(MIN_CHOICE_RETRY_MS, Math.ceil(retryAfterMs)));
  }
  return CHOICE_RETRY_DELAY_MS;
}

export class ResolvedChoiceRetryQueue {
  private readonly queued = new Map<string, PendingChoiceRetry>();
  private readonly inFlight = new Map<string, { readonly token: number; readonly doc: DocumentRef }>();
  private nextToken = 0;
  private listeningOnline = false;
  private stopDevice: (() => void) | null = null;
  private readonly onOnline = (): void => this.flushOnline();

  constructor(private readonly host: ResolvedChoiceRetryHost) {}

  has(path: string): boolean {
    return this.queued.has(path) || this.inFlight.has(path);
  }

  isHeld(doc: DocumentRef): boolean {
    for (const entry of this.queued.values()) {
      if (entry.item.doc.repo === doc.repo && entry.item.doc.path === doc.path) return true;
    }
    for (const active of this.inFlight.values()) {
      if (active.doc.repo === doc.repo && active.doc.path === doc.path) return true;
    }
    return false;
  }

  schedule(item: QueuedChoiceRetry): boolean {
    if (item.expectBranch === "") return false;
    this.cancel(item.path);
    const token = ++this.nextToken;
    if (item.mode === "online") {
      this.queued.set(item.path, { item, timer: null, token });
      this.syncOnlineListeners();
      return true;
    }
    const timer = window.setTimeout(() => void this.fire(item.path, token), retryDelayMs(item.retryAfterMs));
    this.queued.set(item.path, { item, timer, token });
    return true;
  }

  cancel(path: string): void {
    const existing = this.queued.get(path);
    if (existing) {
      if (existing.timer !== null) window.clearTimeout(existing.timer);
      this.queued.delete(path);
    }
    this.inFlight.delete(path);
    this.syncOnlineListeners();
  }

  reset(): void {
    for (const existing of this.queued.values()) {
      if (existing.timer !== null) window.clearTimeout(existing.timer);
    }
    this.queued.clear();
    this.inFlight.clear();
    this.syncOnlineListeners();
  }

  private syncOnlineListeners(): void {
    let needsOnline = false;
    for (const entry of this.queued.values()) {
      if (entry.item.mode === "online") {
        needsOnline = true;
        break;
      }
    }
    if (needsOnline && !this.listeningOnline) {
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("online", this.onOnline);
      }
      this.stopDevice = device.subscribe(() => {
        if (!device.away) this.flushOnline();
      });
      this.listeningOnline = true;
    } else if (!needsOnline && this.listeningOnline) {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("online", this.onOnline);
      }
      this.stopDevice?.();
      this.stopDevice = null;
      this.listeningOnline = false;
    }
  }

  private flushOnline(): void {
    const due: Array<[string, number]> = [];
    for (const [path, entry] of this.queued) {
      if (entry.item.mode === "online") due.push([path, entry.token]);
    }
    for (const [path, token] of due) void this.fire(path, token);
  }

  private async fire(path: string, token: number): Promise<void> {
    const entry = this.queued.get(path);
    if (!entry || entry.token !== token) return;
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    this.queued.delete(path);
    this.syncOnlineListeners();
    const { item } = entry;
    if (!this.host.canRetry(path, item.doc)) return;
    this.inFlight.set(path, { token, doc: item.doc });
    const stillActive = (): boolean => this.inFlight.get(path)?.token === token && this.host.canRetry(path, item.doc);
    try {
      const current = await this.host.readText(path);
      if (!stillActive()) return;
      const expectedLf = stripBom(toLf(item.text));
      if (current === null || stripBom(toLf(current)) !== expectedLf) return;
      let result: StepResult;
      try {
        result = await this.host.save(item.doc, item.text, item.expectBranch);
      } catch {
        result = { ok: false, status: 0, code: "network", message: "", body: null };
      }
      if (!stillActive()) return;
      if (result.ok) {
        const after = await this.host.readText(path);
        if (!stillActive()) return;
        this.inFlight.delete(path);
        this.host.onSaved(path, item.doc, expectedLf, after === null ? null : stripBom(toLf(after)), result.body);
        return;
      }
      this.inFlight.delete(path);
      this.host.onFailed(path, item.doc, result.code === ROOM_BEHIND ? ROOM_BEHIND : result.code);
    } finally {
      if (this.inFlight.get(path)?.token === token) this.inFlight.delete(path);
    }
  }
}
