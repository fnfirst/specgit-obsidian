import type { Board } from "../board";
import { cameInWords, changesIn, type Shown } from "../disk/regions";
import { type DocumentRef, docKey, type FileKind, goesLive, type LivePlace, noteName, type PathKind, type Place } from "../mapping";
import type { CopyInProgressState } from "../pick/flow";
import { IDLE_AFTER_MS, IDLE_FOCUSED_AFTER_MS, type PollSignals } from "../shared/review-flow";
import type { ChangesContext } from "../review/words";
import { type NotePhase, type NoteStatus, phaseOf, type StatusBoard, wordFor } from "../status";

export type TabId = "status" | "comments";

export const PEOPLE_FRESH_MS = 25_000;

export const REMOTE_DELETED_STATUS: NoteStatus = { phase: "locked", online: false, readOnly: false, others: 0, why: "deleted" };

export function effectiveStatusOf(state: PanelState): PanelState["status"] {
  if (!state.remoteDeleted) return state.status;
  return state.status?.phase === "locked" && state.status.why === "deleted" ? state.status : REMOTE_DELETED_STATUS;
}

export function saysReconnecting(state: PanelState): boolean {
  const status = effectiveStatusOf(state);
  return state.note !== null && status !== null && wordFor(status) === "Reconnecting…";
}

const saidAbout = new WeakMap<Shown[], { words: string; draftBy: string | null }>();

export const cameInContext = (shown: Shown[]): ChangesContext => {
  const draftBy = saidAbout.get(shown)?.draftBy ?? null;
  return draftBy === null ? { kind: "came-in" } : { kind: "came-in", draftBy };
};

export interface PanelState {
  note: { path: string; name: string; base?: true } | null;
  file: { path: string; name: string; kind: FileKind } | null;
  elsewhere: PathKind | null;
  elsewhereOwner?: { repo: string; folder: string };
  starting?: boolean;
  signedIn: boolean;
  mapped: boolean;
  unkeptSessionEnded?: boolean;
  copyingIn?: CopyInProgressState | null;
  repo: string;
  folder: string;
  stay: boolean;
  status: NoteStatus | null;
  remoteDeleted?: boolean;
  people: number | null;
  cameIn: number | null;
  cameInSaid?: string;
}

export interface PanelDeps {
  activeNote(): string | null;
  placeOf(path: string): Place;
  status: StatusBoard;
  cameIn: Board<Shown[]>;
  signedIn(): boolean;
  mapped(): boolean;
  unkeptSessionEnded?(): boolean;
  copyingIn?(): CopyInProgressState | null;
  repo?(): string;
  folder?(): string;
  stayConnected(): boolean;
  peopleIn(doc: DocumentRef): Promise<number | null>;
  isLocalOnlyNew?: (path: string) => boolean;
  joinsByItself?: (path: string, phase: NotePhase) => boolean;
  isRemoteDeleted?: (path: string) => boolean;
  layoutReady?: () => boolean;
  now?: () => number;
  signals?: PollSignals;
}

function samePanelState(a: PanelState, b: PanelState): boolean {
  return (
    a.signedIn === b.signedIn &&
    a.mapped === b.mapped &&
    a.unkeptSessionEnded === b.unkeptSessionEnded &&
    (a.copyingIn === b.copyingIn ||
      (a.copyingIn != null &&
        b.copyingIn != null &&
        a.copyingIn.repo === b.copyingIn.repo &&
        a.copyingIn.done === b.copyingIn.done &&
        a.copyingIn.total === b.copyingIn.total)) &&
    a.repo === b.repo &&
    a.folder === b.folder &&
    a.stay === b.stay &&
    a.elsewhere === b.elsewhere &&
    a.starting === b.starting &&
    a.status === b.status &&
    a.remoteDeleted === b.remoteDeleted &&
    a.people === b.people &&
    a.cameIn === b.cameIn &&
    a.cameInSaid === b.cameInSaid &&
    (a.note === b.note || (a.note !== null && b.note !== null && a.note.path === b.note.path && a.note.name === b.note.name)) &&
    (a.file === b.file || (a.file !== null && b.file !== null && a.file.path === b.file.path && a.file.name === b.file.name && a.file.kind === b.file.kind))
  );
}

export class PanelModel {
  private current: PanelState;
  private boardRevision: number;
  private readonly listeners = new Set<() => void>();
  private readonly asked = new Map<string, { people: number | null; at: number }>();
  private readonly asking = new Set<string>();
  private readonly attached = new Set<() => boolean>();
  private stopShown: (() => void) | null = null;
  private tabId: TabId = "status";
  private seenCameIn: { path: string; shown: Shown[] } | null = null;
  private readonly now: () => number;

  private get open(): number {
    return this.attached.size;
  }

  constructor(private readonly deps: PanelDeps) {
    this.now = deps.now ?? Date.now;
    this.boardRevision = this.readBoardRevision();
    this.current = this.read();
  }

  private readBoardRevision(): number {
    return typeof this.deps.status.revision === "function" ? this.deps.status.revision() : -1;
  }

  private noteSeenCameIn(): void {
    const path = this.current.note?.path ?? null;
    if (this.open > 0 && this.tabId === "status" && this.current.signedIn && this.current.mapped && path !== null && this.current.cameIn !== null) {
      const shown = this.deps.cameIn.get(path);
      if (shown !== undefined) {
        this.seenCameIn = { path, shown };
        return;
      }
    }
    if (this.seenCameIn !== null && path === this.seenCameIn.path && this.deps.cameIn.get(path) !== this.seenCameIn.shown) {
      this.seenCameIn = null;
    }
  }

  state(): PanelState {
    return this.current;
  }

  isStatusTabVisible(path: string): boolean {
    if (this.tabId !== "status" || !this.current.signedIn || !this.current.mapped || this.current.note?.path !== path) return false;
    for (const visible of this.attached) if (visible()) return true;
    return false;
  }

  tab = (): TabId => this.tabId;

  selectTab = (tab: TabId): void => {
    if (tab === this.tabId) return;
    this.tabId = tab;
    this.noteSeenCameIn();
    this.listeners.forEach((listener) => listener());
  };

  dismissCameIn = (path: string): void => {
    if (this.seenCameIn?.path === path) this.seenCameIn = null;
    this.deps.cameIn.set(path, null);
    this.update();
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  attach(isVisible: () => boolean = () => true): () => void {
    const wasClosed = this.open === 0;
    const check = (): boolean => isVisible();
    this.attached.add(check);
    if (wasClosed && this.deps.signals) {
      this.stopShown = this.deps.signals.onShown(() => this.askPeople());
    }
    this.update();
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.attached.delete(check);
      if (this.open === 0) {
        this.stopShown?.();
        this.stopShown = null;
      }
    };
  }

  update(): void {
    const next = this.read();
    const nextPath = next.note?.path ?? null;
    if (this.seenCameIn !== null && nextPath !== this.seenCameIn.path) {
      const { path: stalePath, shown: staleShown } = this.seenCameIn;
      this.seenCameIn = null;
      if (this.deps.cameIn.get(stalePath) === staleShown) {
        this.deps.cameIn.set(stalePath, null);
      }
    }
    const boardRevision = this.readBoardRevision();
    if (boardRevision !== this.boardRevision || !samePanelState(this.current, next)) {
      this.boardRevision = boardRevision;
      this.current = next;
      this.noteSeenCameIn();
      this.listeners.forEach((listener) => listener());
    } else {
      this.noteSeenCameIn();
    }
    this.askPeople();
  }

  askPeople(): void {
    const { note, status, remoteDeleted } = this.current;
    if (this.open === 0 || !note || !this.current.signedIn || remoteDeleted || (status && status.phase !== "local")) return;
    if (this.deps.isLocalOnlyNew?.(note.path) === true) return;
    const { signals } = this.deps;
    if (signals) {
      if (signals.hidden()) return;
      const limit = signals.focused?.() ? IDLE_FOCUSED_AFTER_MS : IDLE_AFTER_MS;
      if (signals.now() - signals.lastActivityAt() >= limit) return;
    }
    const place = this.deps.placeOf(note.path);
    if (!goesLive(place)) return;
    const key = docKey(place.doc);
    const last = this.asked.get(key);
    if (this.asking.has(key) || (last && this.now() - last.at < PEOPLE_FRESH_MS)) return;
    this.asking.add(key);
    void this.deps.peopleIn(place.doc).then((people) => {
      this.asking.delete(key);
      this.asked.set(key, { people, at: this.now() });
      this.update();
    });
  }

  private read(): PanelState {
    const path = this.deps.activeNote();
    const vault: PanelState = {
      note: null,
      file: null,
      elsewhere: null,
      signedIn: this.deps.signedIn(),
      mapped: this.deps.mapped(),
      ...(this.deps.unkeptSessionEnded ? { unkeptSessionEnded: this.deps.unkeptSessionEnded() } : {}),
      ...(this.deps.copyingIn ? { copyingIn: this.deps.copyingIn() } : {}),
      repo: this.deps.repo?.() ?? "",
      folder: this.deps.folder?.() ?? "",
      stay: this.deps.stayConnected(),
      status: null,
      people: null,
      cameIn: null,
    };
    if (path === null) return this.deps.layoutReady?.() === false ? { ...vault, starting: true } : vault;
    const place = this.deps.placeOf(path);
    if (goesLive(place)) return this.readLive(vault, path, place);
    switch (place.kind) {
      case "unlinked":
        return vault;
      case "outside":
        return { ...vault, elsewhere: place.file, ...(place.owner ? { elsewhereOwner: place.owner } : {}) };
      case "board":
      case "base":
      case "other":
        return { ...vault, file: { path, name: noteName(path), kind: place.kind } };
      default:
        return vault;
    }
  }

  private readLive(vault: PanelState, path: string, place: LivePlace): PanelState {
    const rawStatus = this.deps.status.get(path) ?? null;
    const remoteDeleted = (rawStatus?.phase === "locked" && rawStatus.why === "deleted") || this.deps.isRemoteDeleted?.(path) === true;
    const joining = !remoteDeleted && this.deps.joinsByItself?.(path, phaseOf(rawStatus)) === true;
    const status = remoteDeleted ? (rawStatus?.phase === "locked" && rawStatus.why === "deleted" ? rawStatus : REMOTE_DELETED_STATUS) : joining ? { online: false, readOnly: false, others: 0, here: [], ...rawStatus, phase: "joining" as const } : rawStatus;
    const shown = this.deps.cameIn.get(path);
    const people = status && status.phase !== "local" ? status.others : (this.asked.get(docKey(place.doc))?.people ?? null);
    const said = shown ? saidAbout.get(shown)?.words : undefined;
    return { ...vault, note: { path, name: noteName(path), ...(place.kind === "base" ? { base: true as const } : {}) }, status, people, cameIn: shown ? changesIn(shown) : null, ...(said !== undefined ? { cameInSaid: said } : {}), ...(remoteDeleted ? { remoteDeleted: true } : {}) };
  }
}

export function reportCameIn(
  host: {
    board: Board<Shown[]>;
    isStatusVisible: (path: string) => boolean;
    notify: (words: string, onSee: () => void) => ((words: string) => void) | void;
    showChanges: (shown: Shown[], context: ChangesContext) => void;
  },
  path: string,
  shown: Shown[] | null,
  words?: string,
  naming = false,
): ((words: string, draftBy?: string | null) => void) | void {
  if (shown === null) {
    host.board.set(path, null);
    return;
  }
  const first = words ?? cameInWords(changesIn(shown));
  saidAbout.set(shown, { words: first, draftBy: null });
  host.board.set(path, shown);
  const unseen = !host.isStatusVisible(path);
  const raise = (said: string) =>
    host.notify(said, () => {
      if (host.board.get(path) === shown) host.board.set(path, null);
      host.showChanges(shown, cameInContext(shown));
    });
  let notice = unseen && !naming ? raise(first) : undefined;
  let held = unseen && naming;
  return (later, draftBy = null) => {
    saidAbout.set(shown, { words: later, draftBy });
    const current = host.board.get(path) === shown;
    if (current) host.board.set(path, shown);
    if (notice) notice(later);
    else if (held) notice = raise(later);
    held = false;
  };
}
