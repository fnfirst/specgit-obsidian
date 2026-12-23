import type { Looked } from "../changes/model";
import { type DocumentRef, fileName, lookedNoticeName } from "../mapping";
import { ACTION_MS } from "../notices";
import type { DraftContext } from "./draft-inbound";
import { holdsOpenDeletedNote, leftToOpenEditor } from "./draft-batch";
import { heldDeletesWords, trashedWords } from "./inbound";
import { BURST_FILES } from "./limits";
import { changeKey } from "./outbound";
import { DRAFT_SAID } from "./words";

export interface DeleteHost {
  wait(path: string): void;
  settled(path: string): void;
  forgetEnded(path: string): void;
  holdDeleted(looked: Looked, path: string, deletedAt: number): boolean;
  noteRemoved(path: string): void;
  isLiveDeleted?(path: string): boolean;
}

export class DraftDeletes {
  private readonly known = new Map<string, number>();
  private readonly toTrash = new Map<string, { sha: string; name: string }>();
  private readonly released = new Set<string>();
  private announced = 0;
  private readonly keptNow: string[] = [];
  private keptLooked: Looked | null = null;

  constructor(
    private readonly ctx: DraftContext,
    private readonly host: DeleteHost,
  ) {}

  dropGone(looked: Looked): void {
    for (const path of [...this.toTrash.keys()]) if (!looked.files.has(path) || looked.repo.has(path)) this.toTrash.delete(path);
  }

  async absentMain(path: string, doc: DocumentRef, sha: string, looked: Looked, kind: "settle" | "restore" | "end-own", published = false): Promise<void> {
    const { ports } = this.ctx;
    const gone = await this.ask(path, doc);
    if (!this.ctx.current()) return;
    if (gone === "unknown") {
      this.host.wait(path);
      return;
    }
    if (gone !== null) {
      if (kind !== "end-own") this.toTrash.set(path, { sha, name: fileName(path) });
      else this.keep(looked, path, gone.deletedAt);
      return;
    }
    if (published) {
      this.host.wait(path);
      return;
    }
    ports.agreed(path, null);
    this.ctx.clearOwnBlobs?.(path);
    this.host.forgetEnded(path);
    this.host.settled(path);
  }

  async ask(path: string, doc: DocumentRef): Promise<{ deletedAt: number } | null | "unknown"> {
    const known = this.known.get(path);
    if (known !== undefined) return { deletedAt: known };
    const gone = await this.ctx.ports.wasDeleted(doc);
    if (gone !== null && gone !== "unknown") this.known.set(path, gone.deletedAt);
    return gone;
  }

  keep(looked: Looked, path: string, deletedAt: number): void {
    const { ports } = this.ctx;
    ports.agreed(path, null);
    this.ctx.clearOwnBlobs?.(path);
    this.host.forgetEnded(path);
    this.host.settled(path);
    const newlyTold = this.host.holdDeleted(looked, path, deletedAt);
    this.known.set(path, deletedAt);
    if (newlyTold && this.host.isLiveDeleted?.(path) !== true) {
      this.keptLooked = looked;
      this.keptNow.push(path);
    }
  }

  forget(path: string): void {
    this.known.delete(path);
  }

  tellKept(): void {
    const paths = this.keptNow.splice(0);
    const looked = this.keptLooked;
    this.keptLooked = null;
    if (paths.length === 0) return;
    const extra = paths.length > 1 && looked ? undefined : paths;
    for (const path of paths) this.ctx.ports.notify(DRAFT_SAID.deletedKept(lookedNoticeName(looked, path, extra)));
  }

  async flush(looked: Looked): Promise<number> {
    const { ports, state, activity } = this.ctx;
    if (this.toTrash.size === 0) return 0;
    const permanent = ports.deletesForGood?.() === true;
    for (const path of this.released) if (!this.toTrash.has(path)) this.released.delete(path);
    const asked = [...this.toTrash.keys()].filter((path) => !this.released.has(path));
    let allowed = [...this.toTrash.keys()];
    if (asked.length > BURST_FILES) {
      allowed = allowed.filter((path) => this.released.has(path));
      if (this.announced !== asked.length) {
        this.announced = asked.length;
        const release = (): void => {
          for (const path of asked) this.released.add(path);
          ports.heldDeletes?.(null);
          ports.lookAgain();
        };
        const words = heldDeletesWords(asked.length, permanent);
        if (ports.aware()) {
          ports.heldDeletes?.({ count: asked.length, move: release });
          ports.notify(words, { label: "Show them", run: () => ports.openStatus?.() }, { lasting: true });
        } else ports.notify(words, { label: permanent ? "Delete them permanently" : "Move them to the trash", run: release });
      }
    }
    const names: string[] = [];
    let removedCount = 0;
    for (const path of allowed) {
      if (!this.ctx.current()) break;
      const one = this.toTrash.get(path)!;
      if (holdsOpenDeletedNote(ports, path) || (await leftToOpenEditor(ports, path, one.sha))) {
        this.host.wait(path);
        continue;
      }
      activity.ownTrash(path);
      if (!(await ports.vault.trash(path, one.sha))) {
        activity.notWritten(path);
        this.toTrash.delete(path);
        this.host.wait(path);
        continue;
      }
      this.toTrash.delete(path);
      this.released.delete(path);
      this.host.noteRemoved(path);
      if (!looked.repo.has(path)) ports.forgetDelete(path);
      ports.agreed(path, null);
      this.ctx.clearOwnBlobs?.(path);
      this.host.forgetEnded(path);
      this.host.settled(path);
      const { data } = state;
      data.committed = data.committed.filter((key) => key !== changeKey({ kind: "new", path }) && !key.startsWith(`renamed|${path}|`));
      data.kept = data.kept.filter((one) => one !== path);
      if (data.deletedAt) delete data.deletedAt[path];
      removedCount++;
      if (permanent || this.host.isLiveDeleted?.(path) !== true) names.push(one.name);
    }
    if (names.length > 0) {
      ports.notify(
        trashedWords(names, { permanent, ...(permanent ? { source: "specgit" as const } : {}) }),
        undefined,
        permanent ? { lasting: true, pinned: true } : { durationMs: ACTION_MS },
      );
    }
    return removedCount;
  }
}
