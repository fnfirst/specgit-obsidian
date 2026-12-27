import { baseBelongsToRepo } from "../disk/bases";
import { Budget, diffTokens, withoutFinalBreaks } from "../disk/diff";
import { toLf } from "../disk/line-endings";
import { reconcile, roomIsUnwritten } from "../disk/reconcile";
import { isPublishedCopy, rememberPublished } from "./published-copies";
import type { Region } from "../disk/regions";
import { type DocumentRef, docKey, noteName } from "../mapping";
import { GIT_COPY_PATIENCE_MS, SENT_BASE_PATIENCE_MS, withDeadline } from "../patience";
import { holdsLineage, roomBaseSha, roomMatchesBaseSha } from "../room/lineage";
import type { Room } from "../room/room";
import { reconcileRemoteBranch, remoteBesideRoom, type RemoteBranchState } from "./resume-branch";
import type { EditorServices, ReviewSide } from "./services";
import { STATUS_CARD } from "../shared/review-flow";

const MERGE_MS = 400;
const REREADS_MOST = 3;

export const MAX_NOTE_BYTES = 1024 * 1024;

export const TOO_LARGE_MESSAGE = "This note is too large to edit live. Split it into smaller notes to edit it live.";

const SAID = {
  startedOver: "The live note was reset while you were away. Your changes were added to it.",
  locked: (stayOn = true): string =>
    `Couldn't connect this note safely, so it's read-only. Click ${stayOn ? STATUS_CARD.workOffline : STATUS_CARD.disconnect}, then ${stayOn ? STATUS_CARD.resumeSync : STATUS_CARD.connect}.`,
  emptyRoom: "The live note is empty and you can only read it, so this note isn't live. Your note wasn't changed.",
  apart: "You can only read this note, and yours differs from the live note, so it stays Local.",
};

const encoder = new TextEncoder();

export function tooLargeDoc(doc: { readonly length: number; toString(): string }): boolean {
  return doc.length > MAX_NOTE_BYTES || (doc.length * 3 > MAX_NOTE_BYTES && encoder.encode(doc.toString()).length > MAX_NOTE_BYTES);
}

const tooLarge = (text: string): boolean => tooLargeDoc(text);

function roomDroppedBase(base: string, room: string, budget: Budget): boolean {
  const b = withoutFinalBreaks(base);
  const r = withoutFinalBreaks(room);
  if (b === r) return false;
  const hunks = diffTokens(b.split("\n"), r.split("\n"), budget);
  return budget.over || hunks.some((hunk) => hunk.aTo > hunk.aFrom);
}

interface Apart {
  readonly base: string | null;
  readonly startedOver: boolean;
  readonly fromGit: boolean;
  readonly fromStore?: boolean;
  readonly at?: number;
  readonly typedInRoomJoinedAt?: number;
  readonly droppedBase?: string;
}

const NO_BASE: Apart = { base: null, startedOver: false, fromGit: false };
const NO_BASE_STARTED_OVER: Apart = { base: null, startedOver: true, fromGit: false };

function madeAgain(apart: Apart, room: Room, roomText: string, editor: string): boolean {
  const deletedAt = room.endedByDeleteAt;
  return apart.startedOver && apart.base !== null && apart.typedInRoomJoinedAt !== undefined && deletedAt !== null && deletedAt >= apart.typedInRoomJoinedAt && !roomIsUnwritten(roomText, editor);
}

export interface Snapshot {
  mine: string;
  theirs: string;
}

export type Outcome =
  | { kind: "wait" }
  | { kind: "block"; why: string }
  | { kind: "lock"; why: string }
  | { kind: "apart"; why: string }
  | { kind: "retire" }
  | { kind: "behind" }
  | { kind: "review"; regions: Region[]; fromBase: boolean; snapshot: Snapshot; base: string | null; other?: ReviewSide; withLive?: true }
  | { kind: "bind"; text: string; notice: string | null; kept: boolean; base: string | null; git?: string | null; remoteSynced?: boolean; fromRemote?: boolean; fromGithub?: boolean };

const WAIT: Outcome = { kind: "wait" };

export interface JoinHost {
  path(): string;
  ref(): DocumentRef | null;
  destroyed(): boolean;
  again(): void;
}

export class Join {
  private apart: Apart | null = null;
  private either: { kept: (room: Room) => string | null; theirs: Apart | null } | null = null;
  private git: string | null | undefined = undefined;
  private gitAbsent = false;
  private gitAbort: AbortController | null = null;
  private sent: string | null | undefined = undefined;
  private sentEpoch = 0;
  private sentAbort: AbortController | null = null;
  private settling = false;
  private letOutWith: string | null = null;
  private joiningFrom: string | null = null;
  private checkRemote = false;
  private remote: RemoteBranchState | null | undefined = undefined;
  private rereads = 0;
  private remoteAbort: AbortController | null = null;
  private resolved: { text: string; base: string | null } | null = null;

  constructor(
    private readonly services: EditorServices,
    private readonly host: JoinHost,
  ) {}

  get hasResolved(): boolean {
    return this.resolved !== null;
  }

  resolveWith(text: string, base: string | null): void {
    this.resolved = { text: toLf(text), base: base === null ? null : toLf(base) };
    this.checkRemote = false;
    this.cancelRemote();
  }

  enterJoining(editableText: string | null): void {
    this.joiningFrom = editableText === null ? null : toLf(editableText);
  }

  expectResume(): void {
    this.checkRemote = true;
    this.cancelRemote();
  }

  prepareResume(
    connections: { consumeResuming(doc: DocumentRef): boolean; consumeSettledChoice?(doc: DocumentRef): { text: string; base: string | null } | null },
    ref: DocumentRef,
  ): void {
    const settled = connections.consumeSettledChoice?.(ref) ?? null;
    if (settled !== null) this.resolveWith(settled.text, settled.base);
    else if (connections.consumeResuming(ref)) this.expectResume();
  }

  private cancelRemote(): void {
    this.remote = undefined;
    this.rereads = 0;
    this.remoteAbort?.abort();
    this.remoteAbort = null;
  }

  private cancelSent(): void {
    this.sent = undefined;
    this.sentEpoch++;
    this.sentAbort?.abort();
    this.sentAbort = null;
  }

  private cancelGit(): void {
    this.git = undefined;
    this.gitAbsent = false;
    this.gitAbort?.abort();
    this.gitAbort = null;
  }

  cutOff(base: string, startedOver: boolean, typedInRoomJoinedAt: number | null = null): void {
    this.apart = { base, startedOver, fromGit: false, ...(typedInRoomJoinedAt === null ? {} : { typedInRoomJoinedAt }) };
    this.cancelSent();
  }

  cutOffEither(kept: (room: Room) => string | null, agreed: string | null): void {
    this.either = { kept, theirs: agreed === null ? null : { base: agreed, startedOver: true, fromGit: false } };
    this.cancelSent();
  }

  forget(): void {
    this.apart = null;
    this.either = null;
    this.joiningFrom = null;
    this.checkRemote = false;
    this.resolved = null;
    this.cancelGit();
    this.cancelSent();
    this.cancelRemote();
  }

  letOut(text: string): void {
    this.letOutWith = text;
  }

  leave(): void {
    this.joiningFrom = null;
    this.checkRemote = false;
    this.resolved = null;
    this.cancelGit();
    this.cancelSent();
    this.cancelRemote();
  }

  bound(): void {
    rememberPublished(this.host.path(), null);
    this.apart = null;
    this.either = null;
    this.letOutWith = null;
    this.joiningFrom = null;
    this.checkRemote = false;
    this.resolved = null;
    this.cancelGit();
    this.cancelSent();
    this.cancelRemote();
  }

  meet(editor: string, room: Room): Outcome {
    if (this.settling) return WAIT;
    if (this.resolved !== null) {
      if (room.bridgeBehind) return WAIT;
      const pending = this.resolved;
      if (withoutFinalBreaks(editor) === withoutFinalBreaks(pending.text)) {
        return { kind: "bind", text: pending.text, notice: null, kept: false, base: pending.base };
      }
      this.resolved = null;
      this.apart = { base: pending.text, startedOver: false, fromGit: false };
    }
    const held = this.apartFrom(room);
    if (held === "unreadable") return { kind: "lock", why: SAID.locked(this.services.stayOn?.() !== false) };
    const roomText = toLf(room.text.toJSON());
    const wasMadeAgain = madeAgain(held, room, roomText, editor);
    const apart = wasMadeAgain ? NO_BASE_STARTED_OVER : held;
    if (tooLarge(editor) || tooLarge(roomText)) return { kind: "block", why: TOO_LARGE_MESSAGE };
    if (room.readOnly && editor !== "" && roomIsUnwritten(roomText, editor)) return { kind: "block", why: SAID.emptyRoom };
    const emptied = editor === "" && (!!this.letOutWith || (this.joiningFrom !== null && this.joiningFrom !== ""));
    const differs = !(editor === "" && !emptied) && editor !== roomText && withoutFinalBreaks(editor) !== withoutFinalBreaks(roomText) && !roomIsUnwritten(roomText, editor);
    const joiningMatchedRoom = apart.base === null && this.joiningFrom !== null && withoutFinalBreaks(roomText) === withoutFinalBreaks(this.joiningFrom);
    const unverifiedRestartBase = apart.fromStore === true && apart.startedOver && apart.base !== null && differs;
    if (
      !joiningMatchedRoom &&
      this.sent === undefined &&
      this.services.sentBase !== undefined &&
      differs &&
      (apart.base === null || apart.fromGit || apart.at !== undefined)
    ) {
      const ref = this.host.ref();
      if (!ref) this.sent = null;
      else {
        const since = apart.fromGit || apart.base === null || unverifiedRestartBase ? undefined : apart.at;
        const abort = new AbortController();
        const sync = { asked: false };
        const pending = withDeadline<string | null>(
          (signal) => {
            const read = this.services.sentBase!(this.host.path(), ref, since, signal);
            if (read === null) return Promise.resolve(null);
            sync.asked = true;
            return read;
          },
          SENT_BASE_PATIENCE_MS,
          null,
          abort.signal,
        );
        if (!sync.asked) {
          abort.abort();
          this.sent = null;
        } else {
          this.sentAbort?.abort();
          this.sentAbort = abort;
          void this.askSentBase(ref, pending, abort);
          return WAIT;
        }
      }
    }
    let safeApart: Apart = apart;
    if ((this.sent === null || this.sent === undefined) && unverifiedRestartBase && apart.base !== null) {
      if (this.git === undefined) {
        const recording = this.services.gitBases.underway(this.host.path());
        void (recording ? this.settle(() => recording) : this.askGit());
        return WAIT;
      }
      const rejectRestartBase =
        this.git !== null
          ? withoutFinalBreaks(this.git) !== withoutFinalBreaks(apart.base)
          : withoutFinalBreaks(editor) === withoutFinalBreaks(apart.base) || roomDroppedBase(apart.base, roomText, new Budget(MERGE_MS));
      if (rejectRestartBase) safeApart = { base: null, startedOver: true, fromGit: false, droppedBase: apart.base };
    }
    const hasSent = this.sent !== null && this.sent !== undefined;
    if (joiningMatchedRoom) {
      safeApart = { base: roomText, startedOver: false, fromGit: false };
    } else if (safeApart.base === null && !safeApart.startedOver && !hasSent && differs && this.services.unchangedCopy?.(this.host.path(), editor) === true) {
      safeApart = { base: editor, startedOver: false, fromGit: true };
    } else if (
      safeApart.base === null &&
      (this.sent === null || this.sent === undefined) &&
      this.joiningFrom !== null &&
      roomText !== "" &&
      withoutFinalBreaks(this.joiningFrom).startsWith(withoutFinalBreaks(roomText))
    ) {
      if (this.git === undefined) {
        const recording = this.services.gitBases.underway(this.host.path());
        void (recording ? this.settle(() => recording) : this.askGit());
        return WAIT;
      }
      if (this.git === null) safeApart = { base: roomText, startedOver: false, fromGit: false };
    }
    const sentDiffersFromRoom = hasSent && withoutFinalBreaks(this.sent!) !== withoutFinalBreaks(roomText);
    const staleRoomAgainstSent =
      sentDiffersFromRoom &&
      safeApart.base !== null &&
      !safeApart.startedOver &&
      withoutFinalBreaks(roomText) === withoutFinalBreaks(safeApart.base);
    const baseSha = roomBaseSha(room.doc);
    const roomMatchesBase = baseSha !== null && roomMatchesBaseSha(room.text.toJSON(), roomText, baseSha);
    const verifySentRemote =
      sentDiffersFromRoom &&
      !staleRoomAgainstSent &&
      withoutFinalBreaks(editor) === withoutFinalBreaks(this.sent!) &&
      this.services.remoteBranchState !== undefined &&
      roomMatchesBase;
    const effective: Apart = hasSent && !staleRoomAgainstSent ? { base: this.sent!, startedOver: false, fromGit: false } : safeApart;
    if (
      effective.startedOver &&
      !room.readOnly &&
      roomIsUnwritten(roomText, editor) &&
      effective.base !== null &&
      withoutFinalBreaks(editor) === withoutFinalBreaks(effective.base) &&
      (this.services.isRetiredPublished?.(this.host.path()) === true || this.services.isKnownPublished?.(this.host.path()) === true)
    ) {
      if (this.git === undefined) {
        const recording = this.services.gitBases.underway(this.host.path());
        void (recording ? this.settle(() => recording) : this.askGit());
        return WAIT;
      }
      if (this.git === null && this.gitAbsent) return { kind: "retire" };
    }
    const needsRemote = this.checkRemote || room.bridgeBehind || staleRoomAgainstSent || verifySentRemote;
    if (needsRemote) {
      if (this.services.remoteBranchState !== undefined) {
        if (this.remote === undefined) {
          void this.askRemote();
          return WAIT;
        }
        if (this.remote === null) {
          if (room.bridgeBehind) return { kind: "behind" };
        } else {
          const roomBaseBehindRemote = roomMatchesBase && this.remote.fileSha !== null && baseSha !== this.remote.fileSha;
          const shouldReconcileRemote =
            this.checkRemote || room.bridgeBehind || staleRoomAgainstSent || this.remote.saverBehind || this.remote.rewritten || roomBaseBehindRemote;
          const beside =
            !shouldReconcileRemote || staleRoomAgainstSent || room.bridgeBehind
              ? this.remote
              : remoteBesideRoom({ roomText, base: effective.base, remote: this.remote, roomBaseSha: baseSha, roomSaved: roomMatchesBase });
          if (beside === "read again" && baseSha !== null && this.rereads < REREADS_MOST) {
            this.rereads++;
            this.remote = undefined;
            void this.askRemote(baseSha);
            return WAIT;
          }
          const remote = beside === "read again" ? null : beside;
          if (shouldReconcileRemote && remote !== null) {
            const remoteBase = staleRoomAgainstSent && hasSent ? this.sent! : effective.base;
            const locallyEdited =
              remoteBase !== null
                ? withoutFinalBreaks(editor) !== withoutFinalBreaks(remoteBase)
                : withoutFinalBreaks(editor) !== withoutFinalBreaks(roomText);
            const remoteOutcome = reconcileRemoteBranch({
              editor,
              roomText,
              base: remoteBase,
              remote: room.bridgeBehind ? { ...remote, saverBehind: true } : remote,
              locallyEdited,
              readOnly: room.readOnly,
            });
            switch (remoteOutcome.kind) {
              case "behind":
                return { kind: "behind" };
              case "apart":
                return { kind: "apart", why: SAID.apart };
              case "review":
                return {
                  kind: "review",
                  regions: remoteOutcome.regions,
                  fromBase: remoteOutcome.fromBase,
                  snapshot: remoteOutcome.snapshot,
                  base: remoteOutcome.base,
                  other: remoteOutcome.other,
                  ...(remoteOutcome.withLive ? { withLive: true } : {}),
                };
              case "merged":
                return {
                  kind: "bind",
                  text: remoteOutcome.text,
                  notice: null,
                  kept: true,
                  base: remoteOutcome.base,
                  remoteSynced: true,
                  fromGithub: true,
                  ...(this.git !== undefined ? { git: this.git } : {}),
                };
              case "take-remote": {
                const syncStaleRoom = withoutFinalBreaks(roomText) !== withoutFinalBreaks(remoteOutcome.text) && (staleRoomAgainstSent || roomBaseBehindRemote);
                return {
                  kind: "bind",
                  text: remoteOutcome.text,
                  notice: remoteOutcome.notifyUpdated ? `${noteName(this.host.path())} was updated on GitHub.` : null,
                  kept: false,
                  base: remoteOutcome.text,
                  fromGithub: true,
                  ...(syncStaleRoom ? { remoteSynced: true, fromRemote: true } : {}),
                  ...(this.git !== undefined ? { git: this.git } : {}),
                };
              }
              case "none":
                if (room.bridgeBehind) return { kind: "behind" };
                break;
            }
          }
        }
      } else if (room.bridgeBehind) {
        return { kind: "behind" };
      }
    }
    const allowStrictAppend =
      effective.droppedBase === undefined || withoutFinalBreaks(editor).startsWith(withoutFinalBreaks(effective.droppedBase));
    const meeting = { editor, room: roomText, base: effective.base, emptied, git: this.git, baseIsGit: effective.fromGit, readOnly: room.readOnly, madeAgain: wasMadeAgain, allowStrictAppend, source: "room" as const };
    const joined = reconcile(meeting, new Budget(MERGE_MS));
    switch (joined.kind) {
      case "needs-git": {
        const recording = this.services.gitBases.underway(this.host.path());
        void (recording ? this.settle(() => recording) : this.askGit());
        return WAIT;
      }
      case "apart":
        return { kind: "apart", why: SAID.apart };
      case "review":
        return { kind: "review", regions: joined.regions, fromBase: joined.fromBase, snapshot: { mine: editor, theirs: roomText }, base: joined.fromBase ? effective.base : null };
      case "text": {
        const sameBody = withoutFinalBreaks(editor) === withoutFinalBreaks(roomText);
        const takesBreaks = sameBody && isPublishedCopy(this.host.path(), editor);
        const finalText = takesBreaks ? roomText : !room.readOnly && editor !== "" && sameBody ? editor : joined.text;
        const base =
          (takesBreaks ? roomText : effective.base) ??
          (sameBody
            ? finalText
            : !roomIsUnwritten(roomText, editor) && this.git != null && withoutFinalBreaks(editor) === withoutFinalBreaks(this.git)
              ? this.git
              : null);
        const kept =
          effective.base !== null &&
          withoutFinalBreaks(editor) !== withoutFinalBreaks(effective.base) &&
          withoutFinalBreaks(finalText) !== withoutFinalBreaks(roomText);
        return {
          kind: "bind",
          text: finalText,
          notice: effective.startedOver && kept ? SAID.startedOver : null,
          kept,
          base,
          ...(this.git !== undefined ? { git: this.git } : {}),
        };
      }
    }
  }

  private askSentBase(ref: DocumentRef, pending: Promise<string | null>, abort: AbortController): Promise<void> {
    const epoch = this.sentEpoch;
    return this.settle(async () => {
      try {
        const held = await pending;
        if (!abort.signal.aborted && !this.host.destroyed() && this.host.ref() === ref && epoch === this.sentEpoch) {
          this.sent = held === null ? null : toLf(held);
        }
      } finally {
        if (this.sentAbort === abort) this.sentAbort = null;
      }
    });
  }

  private askRemote(savedSha?: string): Promise<void> {
    const ref = this.host.ref();
    return this.settle(async () => {
      if (!ref || !this.services.remoteBranchState) {
        this.remote = null;
        return;
      }
      const abort = new AbortController();
      this.remoteAbort?.abort();
      this.remoteAbort = abort;
      try {
        const state = await withDeadline((signal) => this.services.remoteBranchState!(this.host.path(), ref, signal, savedSha), GIT_COPY_PATIENCE_MS, null, abort.signal);
        if (!abort.signal.aborted && !this.host.destroyed() && this.host.ref() === ref) this.remote = state;
      } catch {
        if (!abort.signal.aborted && !this.host.destroyed() && this.host.ref() === ref) this.remote = null;
      } finally {
        if (this.remoteAbort === abort) this.remoteAbort = null;
      }
    });
  }

  private askGit(): Promise<void> {
    const ref = this.host.ref();
    return this.settle(async () => {
      if (!ref) return;
      const abort = new AbortController();
      this.gitAbort?.abort();
      this.gitAbort = abort;
      try {
        if (this.services.gitFile) {
          const read = await withDeadline((signal) => this.services.gitFile!(ref, signal), GIT_COPY_PATIENCE_MS, { kind: "unreadable" as const }, abort.signal);
          if (!abort.signal.aborted && !this.host.destroyed() && this.host.ref() === ref) {
            this.git = read.kind === "file" ? toLf(read.text) : null;
            this.gitAbsent = read.kind === "absent";
          }
        } else {
          const held = await withDeadline((signal) => this.services.gitCopy(ref, signal), GIT_COPY_PATIENCE_MS, null, abort.signal);
          if (!abort.signal.aborted && !this.host.destroyed() && this.host.ref() === ref) {
            this.git = held === null ? null : toLf(held);
            this.gitAbsent = held === null;
          }
        }
      } finally {
        if (this.gitAbort === abort) this.gitAbort = null;
      }
    });
  }

  private async settle(step: () => Promise<void>): Promise<void> {
    this.settling = true;
    try {
      await step();
    } finally {
      this.settling = false;
    }
    this.host.again();
  }

  private apartFrom(room: Room): Apart | "unreadable" {
    if (this.either) {
      const { kept, theirs } = this.either;
      this.either = null;
      const base = kept(room);
      if (base !== null) this.apart = { base, startedOver: false, fromGit: false };
      else if (theirs) this.apart = theirs;
    }
    if (this.apart) {
      const rawBase = this.apart.base;
      const carried = rawBase === null ? null : (room.carryBaseFor?.(rawBase) ?? null);
      const base = carried ?? rawBase;
      return base === null ? this.apart : { ...this.apart, base: toLf(base) };
    }
    const read = this.services.bases.read(this.host.path());
    if (read.status === "unreadable") return "unreadable";
    if (read.status === "none") return NO_BASE;
    const { base } = read;
    const ref = this.host.ref();
    if (ref && !baseBelongsToRepo(base, ref.repo)) return NO_BASE;
    if (base.room === null) {
      return ref && base.doc === docKey(ref) ? { base: toLf(base.text), startedOver: false, fromGit: true } : NO_BASE;
    }
    const startedOver = !holdsLineage(room.doc, base.lineage);
    if (base.room !== room.name && (startedOver || base.lineage.length === 0)) return { ...NO_BASE, droppedBase: toLf(base.text) };
    return { base: toLf(base.text), startedOver, fromGit: false, fromStore: true, at: base.at };
  }
}
