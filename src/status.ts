import { GITHUB_RECONNECT_MESSAGE } from "./auth/errors";
import { Board } from "./board";
import type { Here } from "./presence";
import { PLUGIN_OUTDATED_BANNER } from "./room/outdated";
import { BASE_UNREADABLE, STATUS_PILL_WORDS } from "./shared/review-flow";
import { NEW_NOTE_JOIN_WINDOW_MS, SAID } from "./editor/note-words";
import { NOT_LIVE } from "./review/words";

export type NotePhase = "local" | "joining" | "live" | "offline" | "blocked" | "locked";

export interface NoteStatus {
  phase: NotePhase;
  online: boolean;
  readOnly: boolean;
  others: number;
  here?: Here[];
  alsoIn?: string;
  paused?: boolean;
  choosing?: boolean;
  away?: true;
  following?: true;
  shut?: true;
  updateWaiting?: true;
  unreadable?: true;
  idle?: true;
  why?: "read-only" | "revoked" | "github-reconnect" | "unreachable" | "deleted" | "full" | "timeout" | "behind" | "too-large" | "not-on-github";
  retryAt?: number;
  bridgeRetryAt?: number;
}

export const isNotLive = (phase: NotePhase): boolean => phase === "offline" || phase === "blocked" || phase === "locked";

export const phaseOf = (status: NoteStatus | null | undefined): NotePhase => status?.phase ?? "local";

export const shownPhaseOf = (status: NoteStatus | null | undefined): NotePhase => (status?.away === true && status.phase === "local" ? "live" : phaseOf(status));

export const CHANGED_IN_BOTH_WORD = STATUS_PILL_WORDS["changed-in-both"];

export type NoteWord = "Local" | "Offline" | "Connecting…" | typeof CHANGED_IN_BOTH_WORD | "Live" | "Reconnecting…" | "Not live";

export function wordFor({ phase, online, paused, choosing, away, following }: NoteStatus): NoteWord {
  if (choosing === true) return CHANGED_IN_BOTH_WORD;
  if (away === true) return "Reconnecting…";
  switch (phase) {
    case "local":
      return paused === true ? "Offline" : "Local";
    case "joining":
      return "Connecting…";
    case "live":
      if (online) return "Live";
      return following === true ? "Connecting…" : "Reconnecting…";
    case "offline":
    case "blocked":
    case "locked":
      return "Not live";
  }
}

export const UPDATE_WAITING = "GitHub has newer changes. They come in when someone finishes choosing what to keep on specgit.com.";

export const NOT_CONNECTED = "Couldn't connect this note just now. Try again in a moment.";

export function joinFailedWords(problem: string): string {
  const reason = problem.trim().replace(/\.$/, "");
  if (/out of date/i.test(reason)) return PLUGIN_OUTDATED_BANNER;
  if (problem === GITHUB_RECONNECT_MESSAGE) return problem;
  return /try again/i.test(reason) ? `Couldn't connect this note live: ${reason}.` : `Couldn't connect this note live: ${reason}. Try again in a moment.`;
}

export function statusText(status: NoteStatus | undefined, joinsByItself = false): string {
  if (joinsByItself && shownPhaseOf(status) === "local" && status?.paused !== true) return "Connecting…";
  if (!status) return "";
  const word = wordFor(status);
  return word === "Live" && status.readOnly ? "Live, read-only" : word;
}

export function statusTip(status: { phase: NotePhase; online?: boolean; readOnly?: boolean; paused?: boolean; choosing?: boolean; updateWaiting?: boolean; unreadable?: boolean; away?: boolean; following?: boolean; shut?: boolean; why?: NoteStatus["why"] }): string {
  if (status.choosing === true) return "specgit: this note changed here and on GitHub. Choose what to keep before reconnecting.";
  if (status.away === true) return `specgit: ${status.readOnly === true || status.shut === true ? NOT_LIVE.reconnecting : SAID.stillPaused}`;
  switch (status.following === true && status.phase === "live" ? "joining" : status.phase) {
    case "local":
      return status.paused === true
        ? "specgit: you're working offline on this note. Your edits stay in this vault until you resume sync."
        : "specgit: this note is Local. Your edits stay in this vault until you connect it.";
    case "joining":
      return "specgit: connecting this note for live editing. Your edits stay safe in this vault while it connects.";
    case "live":
      if (status.online === false) return "specgit: connection lost. Your edits stay safe here and will sync once you're back online.";
      if (status.unreadable === true) return `specgit: ${BASE_UNREADABLE}`;
      if (status.updateWaiting === true && status.readOnly !== true) return `specgit: this note is live. ${UPDATE_WAITING}`;
      return status.readOnly === true ? "specgit: this note is live. You can read it as others edit, but you can't change it." : "specgit: this note is live. Everyone editing it sees your changes as you type.";
    case "offline":
    case "blocked":
      if (status.why === "too-large") return `specgit: ${NOT_LIVE.tooLarge.charAt(0).toLowerCase()}${NOT_LIVE.tooLarge.slice(1)}`;
      return "specgit: this note isn't live right now. Your edits stay in this vault.";
    case "locked":
      if (status.why === "deleted") return "specgit: this note was deleted, so you can't edit it here.";
      return "specgit: this note is read-only and isn't live. Reconnect it from the specgit panel to edit again.";
  }
}

export const isRetiredOnGitHub = (onGitHub: "deleted" | "moved" | undefined): boolean => onGitHub === "moved" || onGitHub === "deleted";

export class StatusBoard extends Board<NoteStatus> {
  private readonly told = new Set<string>();

  markTold(path: string): void {
    this.told.add(path);
  }

  wasTold(path: string): boolean {
    return this.told.delete(path);
  }

  phaseOf(path: string): NotePhase {
    return phaseOf(this.get(path));
  }

  private readonly joiningSince = new Map<string, number>();
  private readonly gaveUp = new Set<string>();
  basesLive = false;
  stayOn: () => boolean = () => true;
  nameHeld?: (path: string) => boolean;

  renamed(from: string, to: string): void {
    const since = this.joiningSince.get(from);
    if (since !== undefined) {
      this.joiningSince.delete(from);
      this.joiningSince.set(to, since);
    }
    if (this.gaveUp.delete(from)) this.gaveUp.add(to);
    this.set(to, this.get(to) ?? null);
  }

  forget(path: string): void {
    this.joiningSince.delete(path);
    this.gaveUp.delete(path);
  }

  joinsByItself(path: string, input: { fresh: boolean; phase: NotePhase; now: number }): boolean {
    const stay = this.stayOn();
    if (this.nameHeld?.(path) === true) return (this.forget(path), false);
    if (this.get(path)?.paused === true) return (this.forget(path), false);
    if (input.phase === "joining" && stay) return false;
    if (input.phase !== "local" || !stay) return (this.forget(path), false);
    if (this.gaveUp.has(path)) return false;
    if (input.fresh && !this.joiningSince.has(path)) this.joiningSince.set(path, input.now);
    const since = this.joiningSince.get(path);
    if (since === undefined) return false;
    if (input.now - since >= NEW_NOTE_JOIN_WINDOW_MS) return (this.joiningSince.delete(path), this.gaveUp.add(path), false);
    return true;
  }
}
