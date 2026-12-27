import type { Looked } from "../changes/model";
import { type DocumentRef, fileName } from "../mapping";
import { ACTION_MS } from "../notices";
import type { DraftContext } from "./draft-inbound";
import { holdsOpenDeletedNote, leftToOpenEditor } from "./draft-batch";
import { heldDeletesWords, trashedWords } from "./inbound";
import { BURST_FILES } from "./limits";
import { tellDeletedKept } from "./kept-deleted";
import { changeKey } from "./outbound";

export interface DeleteHost {
  wait(path: string): void;
  settled(path: string): void;
  forgetEnded(path: string): void;
  forgetSeen?(path: string): void;
  holdDeleted(looked: Looked, path: string, deletedAt: number): boolean;
  holdClosedElsewhere?(looked: Looked, path: string, closedMeta?: { pr?: string; blob?: string }): boolean;
  noteRemoved(path: string): void;
  isLiveDeleted?(path: string): boolean;
}

interface TrashItem {
  sha: string;
  name: string;
  reason: "deleted" | "discarded";
  closedMeta?: { pr?: string; blob?: string };
}

const discardedTrashedWords = (names: readonly string[]): string =>
  names.length === 1
    ? `Moved ${names[0]!} to the trash. That draft was discarded.`
    : `Moved ${names.length} notes to the trash. Those drafts were discarded.`;

const heldDiscardedDeletesWords = (count: number): string =>
  `${count} drafts were discarded at once, so none was moved to the trash.`;

export class DraftDeletes {
  private readonly known = new Map<string, number>();
  private readonly toTrash = new Map<string, TrashItem>();
  private readonly released = new Set<string>();
  private announced = 0;
  private readonly keptNow: string[] = [];
  private keptLooked: Looked | null = null;

  constructor(
    private readonly ctx: DraftContext,
    private readonly host: DeleteHost,
  ) {}

  isPendingTrash(path: string): boolean {
    return this.toTrash.has(path);
  }

  private dropTrash(path: string): void {
    this.toTrash.delete(path);
    this.released.delete(path);
  }

  private holdDiscarded(looked: Looked, path: string, closedMeta?: { pr?: string; blob?: string }): void {
    const { ports } = this.ctx;
    if (this.host.holdClosedElsewhere) this.host.holdClosedElsewhere(looked, path, closedMeta);
    else this.ctx.holds?.holdClosedElsewhere(looked, path, closedMeta);
    ports.agreed(path, null);
    this.ctx.clearOwnBlobs?.(path);
    this.host.forgetEnded(path);
    this.host.settled(path);
  }

  dropGone(looked: Looked): void {
    for (const path of [...this.known.keys()]) if (looked.repo.has(path)) this.known.delete(path);
    for (const [path, one] of [...this.toTrash]) {
      if (!looked.files.has(path) || looked.repo.has(path)) {
        this.dropTrash(path);
        this.host.settled(path);
        continue;
      }
      if (one.reason === "discarded") {
        if (looked.drafts?.byPath.has(path)) {
          this.dropTrash(path);
          this.host.settled(path);
        } else if (looked.files.get(path)?.sha !== one.sha) {
          this.dropTrash(path);
          this.holdDiscarded(looked, path, one.closedMeta);
        }
      }
    }
  }

  async absentMain(
    path: string,
    doc: DocumentRef,
    sha: string,
    looked: Looked,
    kind: "settle" | "restore" | "end-own",
    published = false,
    options?: { closedByMe?: boolean; level?: boolean; closedMeta?: { pr?: string; blob?: string } },
  ): Promise<void> {
    const existing = this.toTrash.get(path);
    if (existing !== undefined && existing.sha === sha) return;
    const { ports } = this.ctx;
    const gone = await this.ask(path, doc);
    if (!this.ctx.current()) return;
    if (gone === "unknown") {
      this.host.wait(path);
      return;
    }
    if (gone !== null) {
      if (kind !== "end-own") {
        this.toTrash.set(path, { sha, name: fileName(path), reason: "deleted" });
        this.host.forgetSeen?.(path);
      } else this.keep(looked, path, gone.deletedAt);
      return;
    }
    if (published) {
      this.host.wait(path);
      return;
    }
    const canTrashDiscarded =
      kind === "restore" &&
      options?.closedByMe !== true &&
      options?.level === true &&
      ports.deletesForGood?.() !== true;
    if (canTrashDiscarded) {
      this.toTrash.set(path, {
        sha,
        name: fileName(path),
        reason: "discarded",
        ...(options?.closedMeta ? { closedMeta: options.closedMeta } : {}),
      });
      this.host.forgetSeen?.(path);
      return;
    }
    if (kind === "end-own" && this.ctx.isFollowedEditLetGo?.(path) === true) {
      ports.agreed(path, null);
      this.ctx.clearOwnBlobs?.(path);
      this.host.forgetEnded(path);
      this.host.settled(path);
      return;
    }
    this.holdDiscarded(looked, path, options?.closedMeta);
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
    tellDeletedKept(this.ctx.ports, looked, paths);
  }

  async flush(looked: Looked): Promise<number> {
    const { ports, state, activity } = this.ctx;
    const permanent = ports.deletesForGood?.() === true;
    for (const [path, one] of [...this.toTrash]) {
      if (!looked.files.has(path)) {
        this.dropTrash(path);
        this.host.settled(path);
        continue;
      }
      if (one.reason !== "discarded") continue;
      if (looked.repo.has(path) || looked.drafts?.byPath.has(path)) {
        this.dropTrash(path);
        this.host.settled(path);
      } else if (permanent || looked.files.get(path)?.sha !== one.sha) {
        this.dropTrash(path);
        this.holdDiscarded(looked, path, one.closedMeta);
      }
    }
    if (this.toTrash.size === 0) {
      if (this.announced !== 0) {
        this.announced = 0;
        ports.heldDeletes?.(null);
      }
      return 0;
    }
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
        const allDiscarded = asked.every((path) => this.toTrash.get(path)?.reason === "discarded");
        const words = allDiscarded && !permanent ? heldDiscardedDeletesWords(asked.length) : heldDeletesWords(asked.length, permanent);
        if (ports.aware()) {
          ports.heldDeletes?.({ count: asked.length, move: release });
          ports.notify(words, { label: "Show them", run: () => ports.openStatus?.() }, { lasting: true });
        } else ports.notify(words, { label: permanent ? "Delete them permanently" : "Move them to the trash", run: release });
      }
    } else if (this.announced !== 0) {
      this.announced = 0;
      ports.heldDeletes?.(null);
    }
    const level = looked.drafts?.level === true;
    const deletedNames: string[] = [];
    const discardedNames: string[] = [];
    let removedCount = 0;
    for (const path of allowed) {
      if (!this.ctx.current()) break;
      const one = this.toTrash.get(path)!;
      if (one.reason === "discarded" && !level) {
        this.host.wait(path);
        continue;
      }
      if (holdsOpenDeletedNote(ports, path) || (await leftToOpenEditor(ports, path, one.sha))) {
        this.host.wait(path);
        continue;
      }
      activity.ownTrash(path);
      if (!(await ports.vault.trash(path, one.sha))) {
        activity.notWritten(path);
        this.dropTrash(path);
        if (one.reason === "discarded") this.holdDiscarded(looked, path, one.closedMeta);
        else this.host.wait(path);
        continue;
      }
      this.dropTrash(path);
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
      if (one.reason === "discarded") {
        if (this.host.isLiveDeleted?.(path) !== true) discardedNames.push(one.name);
      } else if (permanent || this.host.isLiveDeleted?.(path) !== true) {
        deletedNames.push(one.name);
      }
    }
    if (deletedNames.length > 0) {
      ports.notify(
        trashedWords(deletedNames, { permanent, ...(permanent ? { source: "specgit" as const } : {}) }),
        undefined,
        permanent ? { lasting: true, pinned: true } : { durationMs: ACTION_MS },
      );
    }
    if (discardedNames.length > 0) {
      ports.notify(discardedTrashedWords(discardedNames), undefined, { durationMs: ACTION_MS });
    }
    return removedCount;
  }
}
