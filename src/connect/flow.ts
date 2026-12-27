import type { Dialogs } from "../changes/flow-deps";
import { ACCESS_LOST_WORDS, forBase, type OperationLedger, STATUS_CARD } from "../shared/review-flow";
import { type DocumentRef, goesLive, isBasePath, isRepoFile, noteName, type Place } from "../mapping";
import { placeWords } from "../pick/words";
import { NOT_LIVE } from "../review/words";
import { isNotLive, NOT_CONNECTED, type StatusBoard } from "../status";
import type { Connections } from "./connections";
import type { PendingOfflineRenameResult } from "./offline-rename";
import { pressedControl } from "./press";

export interface FlowDeps {
  placeOf(path: string): Place;
  linked(): { repo: string; folder: string };
  connections: Connections;
  status: StatusBoard;
  signedIn(): boolean;
  stayConnected?: () => boolean;
  ensureOpen(path: string): Promise<void>;
  notify(message: string): void;
  noteUrl(doc: DocumentRef): string;
  openUrl(url: string): void;
  copyText(text: string): Promise<void>;
  disconnected?(): void;
  applyPendingOfflineRename?: (path: string) => Promise<PendingOfflineRenameResult>;
  resolvePendingDraft?: (path: string) => Promise<"none" | "handled" | "continue">;
  operations?: OperationLedger;
  choose: Dialogs["choose"];
  hasUnsentEdits(path: string): boolean;
  accessLost(): boolean;
}

export const NOT_STARTED_MS = 15_000;

export const OPEN_ASKS = {
  title: (name: string): string => `Open ${name} in specgit?`,
  description: (stayConnected = true): string =>
    `specgit.com shows the GitHub version. ${stayConnected ? STATUS_CARD.resumeSync : STATUS_CARD.connect} first to see your latest changes there.`,
  connect: "Connect and open",
  github: "Open GitHub's version",
} as const;

const SAID = {
  signedOut: "Sign in to specgit to connect this note.",
  copied: "Link copied.",
  notCopied: "Couldn't copy the link. Try again, or open the note in specgit and copy its address from there.",
};

type Ended = "live" | "refused" | "withdrawn" | "failed";

export class NoteFlows {
  constructor(private readonly deps: FlowDeps) {}

  async connect(path: string, trackOp = false): Promise<Ended> {
    if (this.deps.accessLost()) return this.refuse(ACCESS_LOST_WORDS);
    let target = path;
    const initial = this.deps.placeOf(target);
    if (!goesLive(initial)) return this.refuse(placeWords(initial, this.deps.linked()));
    if (!this.deps.signedIn()) return this.refuse(forBase(SAID.signedOut, isBasePath(target)));
    if (this.deps.status.phaseOf(target) === "live") return "live";
    if (this.deps.resolvePendingDraft && (await this.deps.resolvePendingDraft(target)) === "handled") return "withdrawn";
    const op = trackOp
      ? this.deps.operations?.registerExternal({
          kind: "connect-live",
          scope: "note",
          entities: [target],
          label: STATUS_CARD.connecting,
          source: "user",
          phase: "executing",
        })
      : undefined;
    try {
      if (this.deps.applyPendingOfflineRename) {
        const movedTo = await this.deps.applyPendingOfflineRename(target);
        if (typeof movedTo === "object" && movedTo !== null) return "withdrawn";
        if (movedTo !== null && movedTo !== target) {
          const movedPlace = this.deps.placeOf(movedTo);
          if (!goesLive(movedPlace)) return this.refuse(placeWords(movedPlace, this.deps.linked()));
          this.deps.connections.move(initial.doc, movedPlace.doc);
          target = movedTo;
        }
      }
      const place = this.deps.placeOf(target);
      if (!goesLive(place)) return this.refuse(placeWords(place, this.deps.linked()));
      const { doc } = place;
      const currentStatus = this.deps.status.get(target);
      if (currentStatus?.phase === "live") return "live";
      if (currentStatus && isNotLive(currentStatus.phase) && currentStatus.why === "full") {
        this.deps.notify(NOT_LIVE.full);
        return "failed";
      }
      await this.deps.ensureOpen(target);
      return await new Promise<Ended>((resolve) => {
        let sawJoining = this.deps.status.phaseOf(target) === "joining";
        const end = (ended: Ended): void => {
          stopStatus();
          stopChoice();
          window.clearTimeout(timer);
          resolve(ended);
        };
        const settle = (): void => {
          const current = this.deps.status.get(target);
          const phase = current?.phase ?? "local";
          if (phase === "joining") sawJoining = true;
          if (phase === "live") end("live");
          else if (!this.deps.connections.wants(doc)) end("withdrawn");
          else if (sawJoining && phase === "local") end("withdrawn");
          else if (place.kind === "base" && current?.choosing === true) end("withdrawn");
          else if (isNotLive(phase)) {
            if (current?.why === "full") this.deps.notify(NOT_LIVE.full);
            end("failed");
          }
        };
        const stopStatus = this.deps.status.subscribe(settle);
        const stopChoice = this.deps.connections.subscribe(settle);
        const timer = window.setTimeout(() => {
          if (this.deps.status.phaseOf(target) === "local") end("failed");
        }, NOT_STARTED_MS);
        this.deps.connections.choose(doc, true, true, pressedControl());
      });
    } finally {
      op?.finish();
    }
  }

  disconnect(path: string): void {
    const place = this.deps.placeOf(path);
    if (!goesLive(place)) return;
    this.deps.connections.choose(place.doc, false, this.deps.stayConnected ? this.deps.stayConnected() : true);
    this.deps.disconnected?.();
  }

  async openInSpecgit(path: string): Promise<void> {
    const place = this.deps.placeOf(path);
    if (!isRepoFile(place)) {
      this.refuse(placeWords(place, this.deps.linked()));
      return;
    }
    if (goesLive(place) && this.deps.status.phaseOf(path) === "local" && this.deps.hasUnsentEdits(path)) {
      const connect = await this.deps.choose({ title: OPEN_ASKS.title(noteName(path)), description: OPEN_ASKS.description(this.deps.stayConnected ? this.deps.stayConnected() : true), confirmLabel: OPEN_ASKS.connect, cancelLabel: OPEN_ASKS.github });
      if (connect === null) return;
      if (connect) {
        const ended = await this.connect(path);
        if (ended === "failed" && !this.deps.status.wasTold(path)) this.deps.notify(forBase(NOT_CONNECTED, isBasePath(path)));
        if (ended !== "live") return;
      }
    }
    this.deps.openUrl(this.deps.noteUrl(place.doc));
  }

  async copyLink(path: string): Promise<void> {
    const place = this.deps.placeOf(path);
    if (!isRepoFile(place)) {
      this.refuse(placeWords(place, this.deps.linked()));
      return;
    }
    try {
      await this.deps.copyText(this.deps.noteUrl(place.doc));
      this.deps.notify(SAID.copied);
    } catch {
      this.deps.notify(SAID.notCopied);
    }
  }

  private refuse(why: string): Ended {
    this.deps.notify(why);
    return "refused";
  }
}
