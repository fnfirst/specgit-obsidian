import type { Looked } from "../changes/model";
import { type DocumentRef, lookedNoticeName } from "../mapping";
import { saidOf } from "./said-of";
import type { StayPorts } from "./types";
import { DRAFT_SAID } from "./words";

const TOLD_BY_NAME = 3;
const ASKS = 3;

interface KeptContext {
  ports: StayPorts;
  current(): boolean;
  isLiveDeleted?(path: string): boolean;
}

export class KeptDeleted {
  private readonly unanswered = new Map<string, number>();
  private readonly untold: string[] = [];

  constructor(
    private readonly ctx: KeptContext,
    private readonly holds: { holdDeleted(looked: Looked, path: string, deletedAt: number): boolean },
  ) {}

  async keep(looked: Looked, path: string, doc: DocumentRef): Promise<boolean> {
    const gone = await this.ctx.ports.wasDeleted(doc);
    if (!this.ctx.current()) return false;
    const asks = (this.unanswered.get(path) ?? 0) + 1;
    if (gone === "unknown" && asks < ASKS) {
      this.unanswered.set(path, asks);
      return false;
    }
    this.unanswered.delete(path);
    if (gone !== null && gone !== "unknown" && this.holds.holdDeleted(looked, path, gone.deletedAt) && this.ctx.isLiveDeleted?.(path) !== true) this.untold.push(path);
    return true;
  }

  tell(looked: Looked): void {
    tellDeletedKept(this.ctx.ports, looked, this.untold.splice(0));
  }
}

export function tellDeletedKept(ports: StayPorts, looked: Looked | null, paths: readonly string[]): void {
  if (paths.length > TOLD_BY_NAME) return void ports.notify(DRAFT_SAID.deletedKeptMany(paths.length));
  const extra = paths.length > 1 && looked ? undefined : paths;
  for (const path of paths) ports.notify(saidOf(ports, path, DRAFT_SAID.deletedKept(lookedNoticeName(looked, path, extra))));
}
