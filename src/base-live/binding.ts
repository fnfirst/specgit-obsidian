import { isValidBaseYaml, sameBaseText } from "../changes/same-base";
import type { GuardedVault } from "../disk/guarded-vault";
import { stripBom, toLf, withBomAndEol } from "../disk/line-endings";
import { baseProblem } from "../shared/base/base";
import { parseBaseDocument } from "../shared/base/base-schema";
import { mergeMine, moved, type Unconfirmed } from "./carry-over";
import type { LiveBaseRoom } from "./live-base-room";
import { DiskHistory } from "./history";
import { type BoxSeen, followFormulaNames, renamedViews, renamesToShow, type ViewRename, viewsToLeave } from "./settings";
import { type BaseWriters, SeenWriters, type Sighted } from "./writers";

type BindingState = "live" | "waiting" | "broken" | "gone" | "declined";

type SyncReason = "joined" | "disk" | "room" | "retry";

interface BaseVersions {
  agreed: string | null;
  mine: string;
  theirs: string;
}

type BindingRoom = Pick<LiveBaseRoom, "state" | "readOnly" | "stopped" | "startOver" | "acknowledged" | "isCutOff" | "source" | "arrivedOf" | "renamedViews" | "apply" | "subscribe" | "onSource">;

export interface BindingPorts {
  file: Pick<GuardedVault, "read" | "process" | "hasUnsavedText">;
  room: BindingRoom;
  writers: BaseWriters;
  showView(from: string, to: string): void;
  ask(versions: BaseVersions): Promise<string | null>;
  now(): number;
  setTimeout(run: () => void, ms: number): number;
  clearTimeout(id: number): void;
  onAgreed(text: string): void;
  onState(state: BindingState): void;
}

const RETRY_WRITE_MS: readonly number[] = [60, 250, 1_000, 2_000];

const FIELD_HOLD_MS = 10_000;

const INPUT_HOLD_MS = 300;

const SAMPLE_MS = 250;

const SHOW_TRIES = 6;

const LATE_SAVE_MS = 10_000;

interface Save extends Sighted {
  at: number;
  disk: Promise<string | null>;
  text: string | null;
}

interface Own {
  since: string;
  upTo: string;
  text: string;
}

const holdsNothing = (text: string): boolean => sameBaseText(text, "");

const readable = (text: string): boolean => isValidBaseYaml(text) && baseProblem(text) === null && parseBaseDocument(text).ok;

export class BaseBinding {
  shared: string | null = null;
  private readonly history = new DiskHistory();
  private readonly seen: SeenWriters;
  private saves: Save[] = [];
  private onDisk = "";
  private roomSeen = "";
  private sampler: number | null = null;
  private shows: ViewRename[][] = [];
  private showTries = 0;
  private declined = false;
  private own: Own | null = null;
  private unsettled = true;
  private lateSince: number | null = null;
  private roomAtCut: string | null = null;
  private left: Unconfirmed | null = null;
  private isNewHere = false;
  private destroyed = false;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: number | null = null;
  private tries = 0;
  private said: BindingState | null = null;
  private stops: Array<() => void> = [];
  private room: BindingRoom;

  constructor(
    private readonly path: string,
    private readonly agreed: string | null,
    private readonly ports: BindingPorts,
  ) {
    this.seen = new SeenWriters(path, ports.writers, () => ports.now(), {
      openedOn: (openedAt) => this.boxAt(openedAt),
      cameSince: (text, at) => this.history.cameSince(text, at),
    });
    this.room = ports.room;
    this.listen();
  }

  private listen(): void {
    const { room } = this;
    const changed = (): void => void this.sync("room");
    const fromOthers = (): void => {
      this.seeOthers();
      changed();
    };
    this.stops = [room.subscribe(changed), room.onSource(fromOthers), this.ports.writers.onInputAppliedWhileListed(this.path, () => this.look())];
  }

  private seeOthers(): void {
    this.look();
    const source = this.source();
    if (this.roomSeen !== "") {
      this.seen.changedByOthers(this.roomSeen, source);
      this.history.changedByTeammate(this.roomSeen, source, this.ports.now());
    }
    this.roomSeen = source;
  }

  leaveRoom(confirmed: string, left: Unconfirmed): void {
    const text = this.source();
    const since = this.own === null ? confirmed : moved(this.own.since, this.room.source(), confirmed);
    this.own = { since, upTo: confirmed, text };
    this.left = left;
    this.unsettled = true;
    this.lateSince = null;
    this.roomAtCut = confirmed;
    this.stops.forEach((stop) => stop());
  }

  enterRoom(next: BindingRoom): void {
    this.room = next;
    this.isNewHere = true;
    this.listen();
  }

  sync(why: SyncReason): Promise<void> {
    if (why !== "retry") this.tries = 0;
    if (why === "disk" && !this.history.empty && !this.destroyed) this.sight(this.ports.file.read(this.path));
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = this.runs();
    return this.running;
  }

  destroy(): void {
    this.destroyed = true;
    this.stopTimer();
    if (this.sampler !== null) this.ports.clearTimeout(this.sampler);
    this.stops.forEach((stop) => stop());
  }

  private async runs(): Promise<void> {
    try {
      do {
        this.again = false;
        await this.run().catch(() => this.later());
      } while (this.again);
    } finally {
      this.running = null;
    }
  }

  private get sendsNothing(): boolean {
    return this.room.readOnly || this.unsettled || this.room.isCutOff();
  }

  private async settles(): Promise<void> {
    const { room } = this;
    const { file } = this.ports;
    const now = this.ports.now();
    if (room.isCutOff()) {
      this.roomAtCut ??= room.source();
      this.unsettled = true;
      this.lateSince = null;
      return;
    }
    if (!this.unsettled || this.saves.length > 0) return;
    this.lateSince ??= now;
    const before = this.roomAtCut ?? this.agreed;
    const isAsBefore = before !== null && sameBaseText(room.source(), before);
    if (!isAsBefore && now - this.lateSince < LATE_SAVE_MS && (await file.hasUnsavedText(this.path))) return;
    if (this.saves.length > 0 || room.isCutOff()) return;
    this.unsettled = false;
    this.roomAtCut = null;
  }

  private get joined(): boolean {
    const { room } = this;
    return room.state === "ready" && room.stopped === null && !room.startOver;
  }

  private source(): string {
    if (this.own !== null && this.room.state !== "ready") return this.own.text;
    this.countArrived();
    const theirs = this.room.source();
    if (this.own === null) return theirs;
    if (this.own.upTo !== theirs) {
      const merged = mergeMine(this.own.upTo, this.own.text, theirs, { prefer: "ours", theirNames: this.room.renamedViews() });
      if (merged.ok) Object.assign(this.own, { upTo: theirs, text: merged.source });
    }
    if (!sameBaseText(this.own.text, theirs)) return this.own.text;
    this.own = null;
    return theirs;
  }

  private countArrived(): void {
    const arrived = this.left === null ? null : this.room.arrivedOf(this.left);
    this.left = null;
    if (this.own === null || arrived === null) return;
    Object.assign(this.own, { since: moved(this.own.since, arrived.before, arrived.now), upTo: arrived.now });
  }

  get startedFrom(): string | null {
    return this.own?.since ?? null;
  }

  withoutUnsent(confirmed: string): string | null {
    if (this.history.empty) return null;
    const { own } = this;
    const taken = own === null ? this.history.current : moved(this.history.current, own.text, own.upTo);
    return moved(taken, this.room.source(), confirmed);
  }

  private agreedBeside({ since, upTo, text }: Own): string {
    const merged = mergeMine(since, text, upTo, { theirNames: this.room.renamedViews() });
    return merged.ok && merged.conflicts.length === 0 ? upTo : since;
  }

  private keepHere(from: string, disk: string): boolean {
    const now = this.source();
    const merged = mergeMine(from, disk, now, { prefer: "ours" });
    if (!merged.ok) return false;
    const theirs = this.room.source();
    this.own = { since: this.own?.since ?? moved(merged.source, disk, from), upTo: this.own?.upTo ?? theirs, text: merged.source };
    return true;
  }

  private async sendOwn(): Promise<boolean> {
    const mine = this.source();
    const { own } = this;
    if (own === null) return true;
    if (!(await this.send(mine, own.since))) return false;
    if (this.own === own) this.own = null;
    return true;
  }

  private async run(): Promise<void> {
    this.stopTimer();
    if (this.destroyed || this.declined || !this.joined) return;
    await this.settles();
    if (this.destroyed) return;
    if (this.history.empty && !this.room.readOnly && this.unsettled) return this.later();
    if (this.isNewHere && !this.history.empty) {
      this.isNewHere = false;
      this.seeOthers();
    }
    if (this.own !== null && !this.sendsNothing && !(await this.sendOwn())) return;
    const held = this.history.empty || this.saves.length === 0 ? await this.fromDisk() : await this.fromSaves();
    if (held === null || this.destroyed) return;
    this.roomSeen = this.source();
    this.look();
    this.sample();
    await this.writeBack(held);
    await this.showRenames();
    if (this.unsettled && !this.room.isCutOff()) this.later();
  }

  private isReadable(disk: string): boolean {
    if (!readable(disk)) return false;
    return !holdsNothing(disk) || this.history.empty || holdsNothing(this.history.current);
  }

  private async fromDisk(): Promise<string | null> {
    const disk = await this.ports.file.read(this.path);
    if (this.destroyed) return null;
    if (disk === null) {
      this.say("gone");
      return null;
    }
    if (!this.isReadable(disk)) {
      this.say("broken");
      return null;
    }
    if (this.history.empty) return (await this.join(disk)) ? disk : null;
    if (disk === this.history.current) return disk;
    this.sight(Promise.resolve(disk));
    return this.fromSaves();
  }

  private async fromSaves(): Promise<string | null> {
    let unreadable = false;
    while (this.saves.length > 0) {
      const save = this.saves[0]!;
      const disk = await save.disk;
      const isWrittenAgain = this.saves.length > 1 && (await this.saves[1]!.disk) === disk;
      if (this.destroyed) return null;
      if (isWrittenAgain) {
        this.saves.shift();
        continue;
      }
      const taken = disk === null ? "taken" : this.isReadable(disk) ? this.takeIn(disk, save) : "refused";
      if (taken === "wait") return null;
      unreadable = taken === "refused";
      this.saves.shift();
    }
    if (!unreadable) return this.history.current;
    this.say("broken");
    return null;
  }

  private boxAt(openedAt: number): BoxSeen {
    const box = this.history.openedOn(openedAt);
    const source = this.source();
    const disk = box.texts[box.texts.length - 1]!;
    if (this.roomSeen !== "" && !sameBaseText(disk, source)) box.foreign.push([disk, source]);
    return box;
  }

  private sight(disk: Promise<string | null>): void {
    const save: Save = { ...this.seen.look(this.onDisk, false), at: this.ports.now(), disk, text: null };
    const read = (text: string | null): void => {
      save.text = text;
      if (text !== null) this.onDisk = text;
    };
    void disk.then(read, () => undefined);
    this.saves.push(save);
  }

  private sample(): void {
    if (this.sampler !== null || this.destroyed || this.history.empty) return;
    this.sampler = this.ports.setTimeout(() => {
      this.sampler = null;
      this.look();
      this.sample();
    }, SAMPLE_MS);
  }

  private look(): void {
    if (!this.destroyed && !this.history.empty) this.seen.look(this.onDisk, true);
  }

  private async join(disk: string): Promise<boolean> {
    const { room } = this;
    const theirs = room.source();
    const agreed = this.agreed !== null && readable(this.agreed) ? this.agreed : null;
    if (holdsNothing(disk) || sameBaseText(disk, theirs) || (agreed !== null && sameBaseText(disk, agreed))) return this.saw(disk);
    if (room.readOnly) {
      const since = agreed ?? theirs;
      this.own = { since, upTo: since, text: disk };
      return this.saw(disk);
    }
    return (await this.send(disk, agreed)) && this.saw(disk);
  }

  private async send(mine: string, agreed: string | null): Promise<boolean> {
    const { room } = this;
    const theirs = room.source();
    if (agreed !== null) {
      const merged = sameBaseText(theirs, agreed) ? null : mergeMine(agreed, mine, theirs, { theirNames: room.renamedViews() });
      if (merged === null) return room.apply(agreed, mine);
      if (merged.ok && merged.conflicts.length === 0) return room.apply(theirs, merged.source);
    }
    const chosen = await this.ports.ask({ agreed, mine, theirs });
    this.said = null;
    if (this.destroyed) return false;
    if (chosen === null) {
      this.declined = true;
      this.say("declined");
      return false;
    }
    if (!room.isCutOff()) return room.apply(theirs, chosen);
    this.own = { since: theirs, upTo: theirs, text: chosen };
    return true;
  }

  private saw(text: string, at: number = this.ports.now()): true {
    this.history.add(text, at);
    this.onDisk = text;
    return true;
  }

  private takeIn(disk: string, save: Save): "taken" | "wait" | "refused" {
    const current = this.history.current;
    if (disk === current) return "taken";
    const { from, took } = this.startOf(disk, save);
    if (!sameBaseText(from, disk)) {
      const taken = this.sendsNothing ? this.keepHere(from, disk) : this.room.apply(...followFormulaNames([from, disk], this.room.source()));
      if (!taken) return this.joined ? "refused" : "wait";
    }
    took();
    this.roomSeen = this.source();
    return "taken";
  }

  private startOf(disk: string, save: Save): { from: string; took: () => void } {
    const current = this.history.current;
    const writer = this.seen.saved(disk, save);
    const took = (): void => {
      writer.took(current, this.saves.slice(1));
      this.history.changed(current, disk, save.at, writer.observed, writer.observed === null);
      if (sameBaseText(disk, current)) this.history.reformat(disk);
      else this.saw(disk, save.at);
    };
    return { from: writer.base ?? this.history.unobserved(disk, save.at, writer.boxes), took };
  }

  oldCopies(): Array<[current: string, from: string]> {
    const steps: Array<[string, string]> = [];
    if (this.history.empty) return steps;
    if ((this.own !== null || this.joined) && !sameBaseText(this.source(), this.history.current)) steps.push([this.source(), this.history.current]);
    for (; this.saves.length > 0; this.saves.shift()) {
      const save = this.saves[0]!;
      const { current } = this.history;
      if (save.text === null || save.text === current || !this.isReadable(save.text)) continue;
      const { from, took } = this.startOf(save.text, save);
      took();
      if (!sameBaseText(from, current)) steps.push([current, from]);
    }
    return steps;
  }

  private writeWaits(): boolean {
    const now = this.ports.now();
    const input = this.ports.writers.lastInputAt(this.path);
    if (input !== null && now - input < INPUT_HOLD_MS) return true;
    return this.ports.writers.fields(this.path).open.some((field) => field.unknown || (field.pane !== null && now - field.lastKeyAt < FIELD_HOLD_MS));
  }

  private async writeBack(disk: string): Promise<void> {
    const { room } = this;
    const { file } = this.ports;
    if (!this.joined) return;
    const theirs = this.source();
    let held = disk;
    if (!sameBaseText(theirs, disk)) {
      if (this.writeWaits()) return this.hold();
      const next = withBomAndEol(toLf(theirs), disk);
      this.look();
      const outcome = await file.process(this.path, (current) => {
        if (this.destroyed || (current !== disk && current !== stripBom(disk))) return null;
        this.onDisk = next;
        return next;
      });
      if (this.destroyed) return;
      if (outcome === "gone") return this.say("gone");
      if (outcome === "refused") return this.hold();
      this.look();
      this.seen.changedByOthers(disk, next);
      this.history.changed(disk, next, this.ports.now());
      this.saw(next);
      const renames = [...renamedViews(disk, next), ...viewsToLeave(disk, next)];
      if (renames.length > 0) this.shows.push(renames);
      this.showTries = 0;
      held = next;
    }
    this.say("live");
    if (!sameBaseText(held, this.source())) return;
    this.shared = this.own === null ? held : this.agreedBeside(this.own);
    if (room.acknowledged) this.ports.onAgreed(this.shared);
    else this.later();
  }

  private async showRenames(): Promise<void> {
    if (this.shows.length === 0 || this.destroyed) return;
    const unsaved = await this.ports.file.hasUnsavedText(this.path);
    if (this.destroyed) return;
    this.showTries += 1;
    if (unsaved && this.showTries < SHOW_TRIES) return this.later();
    for (const { from, to } of renamesToShow(this.shows.splice(0), this.history.current)) this.ports.showView(from, to);
  }

  private hold(): void {
    this.say("waiting");
    this.later();
  }

  private later(): void {
    if (this.destroyed || this.timer !== null) return;
    const wait = RETRY_WRITE_MS[Math.min(this.tries, RETRY_WRITE_MS.length - 1)]!;
    this.tries += 1;
    this.timer = this.ports.setTimeout(() => {
      this.timer = null;
      void this.sync("retry");
    }, wait);
  }

  private stopTimer(): void {
    if (this.timer !== null) this.ports.clearTimeout(this.timer);
    this.timer = null;
  }

  private say(state: BindingState): void {
    if (this.destroyed || state === this.said) return;
    this.said = state;
    this.ports.onState(state);
  }
}
