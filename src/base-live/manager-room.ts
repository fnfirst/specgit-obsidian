import { AuthError } from "../auth/errors";
import * as Y from "yjs";
import type { DocumentRef } from "../mapping";
import type { Identity } from "../presence";
import type { OpenTransport } from "../room/transport";
import { type BaseMergeConflict, mergeBase } from "../shared/base/base-merge";
import { BASE_META, type BaseReconcileResult, baseRoomBaseline } from "../shared/base/base-room";
import { electedSaver } from "../shared/review-flow";
import { CARRIED_KEY, noteIn } from "./carry-over";
import { LiveBaseRoom } from "./live-base-room";
import { reconcileFromGitHub } from "./room-fill";

const NOT_ELECTED_WAIT_MS = 3_000;

export class ManagerRoom extends LiveBaseRoom {
  private readonly brought = new Set<() => void>();
  private readonly access: { refused: boolean };

  constructor(ref: DocumentRef, open: OpenTransport, identity: Identity, readGit: (ref: DocumentRef) => Promise<string | null>, isAfterCut = false) {
    const access = { refused: false };
    const made: { room?: ManagerRoom } = {};
    super(
      ref,
      async (...args) => {
        try {
          return await open(...args);
        } catch (error) {
          access.refused ||= error instanceof AuthError && error.status === 403;
          throw error;
        }
      },
      identity,
      async (one) => ((await made.room!.filledByAnother()) ? null : readGit(one)),
      isAfterCut,
    );
    made.room = this;
    this.access = access;
  }

  get accessRefused(): boolean {
    return this.access.refused;
  }

  baseline(): string | null {
    return baseRoomBaseline(this.doc);
  }

  carried(): Uint8Array | null {
    return noteIn(this.doc);
  }

  whole(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  carry(next: string, note: Uint8Array | null): void {
    this.doc.transact(() => {
      if (this.apply(this.source(), next) && note !== null) this.doc.getMap<unknown>(BASE_META).set(CARRIED_KEY, note);
    });
  }

  reconcile(gitSource: string, decidedOn: string | null): BaseReconcileResult {
    const held = reconcileFromGitHub(this.doc, gitSource);
    const settled = held.kind === "conflicts" && decidedOn !== null && this.wasAsked(held.conflicts, decidedOn, gitSource);
    const result = settled ? reconcileFromGitHub(this.doc, gitSource, "theirs") : held;
    if (result.kind === "merged") [...this.brought].forEach((listener) => listener());
    return result;
  }

  private wasAsked(conflicts: readonly BaseMergeConflict[], decidedOn: string, gitSource: string): boolean {
    const baseline = this.baseline()!;
    const asked = mergeBase(baseline, decidedOn, gitSource);
    const since = mergeBase(baseline, this.source(), decidedOn);
    if (!asked.ok || !since.ok) return false;
    const names = (at: string, among: readonly BaseMergeConflict[]): boolean => among.some((one) => one.path === at);
    return conflicts.every(({ path }) => names(path, asked.conflicts) && !names(path, since.conflicts));
  }

  override onSource(listener: () => void): () => void {
    this.brought.add(listener);
    const stop = super.onSource(listener);
    return () => {
      this.brought.delete(listener);
      stop();
    };
  }

  private async filledByAnother(): Promise<boolean> {
    const elected = electedSaver([...this.awareness.getStates()]);
    if (elected === null || elected === this.doc.clientID) return false;
    await new Promise<void>((resolve) => window.setTimeout(resolve, NOT_ELECTED_WAIT_MS));
    return this.baseline() !== null;
  }
}
