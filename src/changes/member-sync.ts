import { toLf } from "../disk/line-endings";
import { DELETED_WORDS } from "../deleted-words";
import { noteName } from "../mapping";
import { deletedAtOf } from "../review/review-api";
import type { RoomWatch } from "../room/room-seen";
import type { BranchFile } from "../auth/git-copy";
import { COULDNT_FINISH } from "../shared/review-flow";
import { BOUND, BRANCH_MOVED_AGAIN, failure, MOVED_ATTEMPTS, type Sent, transientFailure, UNREADABLE } from "./flow-helpers";
import { asGitHubWrites } from "./base-as-github";
import { behindOf, levelWith, saveRoomGuard, sendThroughBranch } from "./branch-send";
import type { FlowDeps } from "./flow-deps";
import type { ChangeRow } from "./model";
import { type MergeBase, mergedWith } from "./note-merge";
import { inRepoEndings } from "./repo-endings";
import type { ReadBacks } from "./read-back";
import type { SentMemory } from "./sent-memory";

export interface MemberHost {
  readonly deps: FlowDeps;
  readonly backs: ReadBacks;
  readonly memory: SentMemory;
  readonly stopOnBehind?: boolean;
  readonly levelWithMain?: false;
  readonly bound?: () => boolean;
  readonly roomWatch?: RoomWatch;
  send(row: ChangeRow): Promise<Sent>;
}

export interface SyncedAll {
  ok: true;
  expectMain: null;
  same: readonly string[];
  inVault?: false;
}

export class MemberSync {
  constructor(private readonly host: MemberHost) {}

  async syncAll(rows: readonly ChangeRow[], group: string): Promise<Sent | SyncedAll> {
    const same: string[] = [];
    let inVault = true;
    for (const row of rows) {
      if (row.change.kind === "deleted") return { ok: false, message: `${noteName(row.change.path)} was deleted here after it joined ${group}. Take it out of the group first, or restore it.` };
      const sent = await this.syncMember(row);
      if (!sent.ok) return sent;
      if (sent.inVault === false) inVault = false;
      if (sent.unchanged) same.push(row.change.path);
    }
    return inVault ? { ok: true, expectMain: null, same } : { ok: true, expectMain: null, same, inVault: false };
  }

  private async syncMember(row: ChangeRow): Promise<Sent> {
    for (let attempt = 1; ; attempt++) {
      const sent = await this.syncMemberOnce(row);
      if (sent.ok || "held" in sent || !sent.moved) return sent;
      if (attempt >= MOVED_ATTEMPTS) return { ok: false, message: BRANCH_MOVED_AGAIN(noteName(row.change.path)) };
    }
  }

  private async syncMemberOnce(row: ChangeRow): Promise<Sent> {
    const { change, doc } = row;
    const { deps, memory } = this.host;
    const name = noteName(change.path);
    const text = await deps.readText(change.path);
    if (text === null) return { ok: false, message: COULDNT_FINISH };
    const status = row.review ?? (await deps.review.status(doc));
    const there: BranchFile = status === null ? { kind: "unreadable" } : status.reviewBranch === null ? { kind: "absent" } : await deps.branchFile(doc, status.reviewBranch);
    if (there.kind === "unreadable") return { ok: false, unreadable: true, message: UNREADABLE(name) };
    if (there.kind === "absent") return this.host.send(row);
    if (there.text === text) {
      await memory.remember(change.path, text, undefined, text);
      return { ok: true, expectMain: null };
    }
    return sendThroughBranch(this.host, row, text, there, async (body, head, levelledWith, roomWatch) => {
      const written = asGitHubWrites(change.path, body, head!.text);
      const outgoing = inRepoEndings(written, head!.text);
      if (this.host.bound?.()) return BOUND;
      const saved = await this.host.backs.save(row.doc, outgoing, await deps.review.save(doc, outgoing, undefined, { toExistingReview: true, expectBranch: head!.sha }));
      if (saved.ok) {
        const inVault = await memory.accepted(change.path, text, outgoing, levelledWith, saved.body, written === body ? undefined : body, saveRoomGuard(roomWatch, { there: head, levelledWith }));
        return inVault ? { ok: true, expectMain: null } : { ok: true, expectMain: null, inVault: false };
      }
      const gone = deletedAtOf(saved);
      if (gone !== null) {
        deps.deleted?.(change.path, gone);
        return { ok: false, message: DELETED_WORDS.title, deleted: gone };
      }
      const transient = transientFailure(saved, COULDNT_FINISH);
      if (transient !== null) return transient;
      return behindOf(saved, COULDNT_FINISH) ?? { ok: false, message: failure(saved, COULDNT_FINISH) };
    }, { branch: status?.reviewBranch ?? undefined, ...(this.host.roomWatch ? { roomWatch: this.host.roomWatch } : {}), ...(this.host.stopOnBehind ? { stopOnBehind: true } : {}), level: this.host.levelWithMain === false ? "level" : async (mine) => levelWith(deps, row, mine, await deps.gitFile(doc)) });
  }

  async takeBranchText(row: ChangeRow): Promise<void> {
    const { deps, memory } = this.host;
    const branch = row.review?.reviewBranch;
    const there: BranchFile = branch ? await deps.branchFile(row.doc, branch) : { kind: "absent" };
    if (there.kind !== "file") return;
    const mine = await deps.readText(row.change.path);
    if (mine === null) return;
    if (toLf(mine) === toLf(there.text)) return void (await memory.remember(row.change.path, there.text, undefined, mine));
    const sent = await memory.lastSent(row, there, branch ?? undefined);
    const recorded = deps.baseText(row.change.path);
    const given: MergeBase = typeof sent === "object" ? { kind: "known", text: sent.text } : recorded !== null ? { kind: "known", text: recorded } : sent === "never" ? { kind: "absent" } : { kind: "unknown" };
    const merged = await mergedWith(deps, row, mine, there.text, given);
    if (merged === null) return;
    await memory.writeAndRemember(row.change.path, mine, merged, there.text);
  }
}
