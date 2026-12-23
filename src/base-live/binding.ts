import { isValidBaseYaml, sameBaseText } from "../changes/same-base";
import type { GuardedVault } from "../disk/guarded-vault";
import { stripBom, toLf, withBomAndEol } from "../disk/line-endings";
import { baseProblem } from "../shared/base/base";
import { parseBaseDocument } from "../shared/base/base-schema";
import { mergeBase } from "../shared/base/base-merge";
import type { LiveBaseRoom } from "./live-base-room";
import { DiskHistory } from "./history";
import { type BoxSeen, renamedViews, renamesToShow, type ViewRename } from "./settings";
import { type BaseWriters, SeenWriters, type Sighted } from "./writers";

type BindingState = "live" | "waiting" | "broken" | "gone" | "declined" | "blocked";

type SyncReason = "joined" | "disk" | "room" | "retry";

interface BaseVersions {
  agreed: string | null;
  mine: string;
  theirs: string;
}

type BindingRoom = Pick<LiveBaseRoom, "state" | "readOnly" | "stopped" | "startOver" | "acknowledged" | "source" | "apply" | "subscribe" | "onSource">;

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

interface Save extends Sighted {
  at: number;
  disk: Promise<string | null>;
}

const readable = (text: string): boolean => isValidBaseYaml(text) && baseProblem(text) === null && parseBaseDocument(text).ok;

export class BaseBinding {
  private readonly history = new DiskHistory();
  private readonly seen: SeenWriters;
  private saves: Save[] = [];
  private onDisk = "";
  private roomSeen = "";
  private sampler: number | null = null;
  private shows: ViewRename[][] = [];
  private showTries = 0;
  private declined = false;
  private destroyed = false;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: number | null = null;
  private tries = 0;
  private said: BindingState | null = null;
  private readonly stops: Array<() => void>;

  constructor(
    private readonly path: string,
    private readonly agreed: string | null,
    private readonly ports: BindingPorts,
  ) {
    this.seen = new SeenWriters(path, ports.writers, () => ports.now(), {
      openedOn: (openedAt) => this.boxAt(openedAt),
      cameSince: (text, at) => this.history.cameSince(text, at),
    });
    const changed = (): void => void this.sync("room");
    const fromOthers = (): void => {
      this.look();
      const source = ports.room.source();
      if (this.roomSeen !== "") {
        this.seen.changedByOthers(this.roomSeen, source);
        this.history.changedByTeammate(this.roomSeen, source, ports.now());
      }
      this.roomSeen = source;
      changed();
    };
    this.stops = [ports.room.subscribe(changed), ports.room.onSource(fromOthers), ports.writers.onInputAppliedWhileListed(path, () => this.look())];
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

  private get joined(): boolean {
    const { room } = this.ports;
    return room.state === "ready" && room.stopped === null && !room.startOver;
  }

  private async run(): Promise<void> {
    this.stopTimer();
    if (this.destroyed || this.declined || !this.joined) return;
    const held = this.history.empty || this.saves.length === 0 ? await this.fromDisk() : await this.fromSaves();
    if (held === null || this.destroyed) return;
    this.roomSeen = this.ports.room.source();
    this.look();
    this.sample();
    await this.writeBack(held);
    await this.showRenames();
  }

  private async fromDisk(): Promise<string | null> {
    const disk = await this.ports.file.read(this.path);
    if (this.destroyed) return null;
    if (disk === null) {
      this.say("gone");
      return null;
    }
    if (!readable(disk)) {
      this.say("broken");
      return null;
    }
    if (this.history.empty) return (await this.join(disk)) ? disk : null;
    if (disk === this.history.current) return disk;
    this.sight(Promise.resolve(disk));
    return this.fromSaves();
  }

  private async newestOfOneText(): Promise<void> {
    while (this.saves.length > 1 && (await this.saves[0]!.disk) === (await this.saves[1]!.disk)) this.saves.shift();
  }

  private async fromSaves(): Promise<string | null> {
    let unreadable = false;
    await this.dropBlocked();
    while (this.saves.length > 0) {
      await this.newestOfOneText();
      const save = this.saves[0]!;
      const disk = await save.disk;
      if (this.destroyed) return null;
      const taken = disk === null ? "taken" : readable(disk) ? this.takeIn(disk, save) : "refused";
      if (taken === "wait") return null;
      unreadable = taken === "refused";
      this.saves.shift();
    }
    if (!unreadable) return this.history.current;
    this.say("broken");
    return null;
  }

  private async dropBlocked(): Promise<void> {
    const last = this.saves[this.saves.length - 1];
    if (!last || !this.ports.room.readOnly) return;
    const disk = await last.disk;
    if (disk === null || !sameBaseText(disk, this.ports.room.source())) return;
    this.saves = [];
    this.saw(disk);
  }

  private boxAt(openedAt: number): BoxSeen {
    const box = this.history.openedOn(openedAt);
    const source = this.ports.room.source();
    const disk = box.texts[box.texts.length - 1]!;
    if (this.roomSeen !== "" && !sameBaseText(disk, source)) box.foreign.push([disk, source]);
    return box;
  }

  private sight(disk: Promise<string | null>): void {
    const read = (text: string | null): void => {
      if (text !== null) this.onDisk = text;
    };
    void disk.then(read, () => undefined);
    this.saves.push({ ...this.seen.look(this.onDisk, false), at: this.ports.now(), disk });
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
    const { room } = this.ports;
    const theirs = room.source();
    const agreed = this.agreed !== null && readable(this.agreed) ? this.agreed : null;
    if (sameBaseText(disk, theirs) || (agreed !== null && sameBaseText(disk, agreed))) return this.saw(disk);
    if (room.readOnly) {
      this.say("blocked");
      return false;
    }
    if (agreed !== null) {
      const merged = sameBaseText(theirs, agreed) ? null : mergeBase(agreed, disk, theirs);
      if (merged === null || (merged.ok && merged.conflicts.length === 0)) return room.apply(agreed, disk) && this.saw(disk);
    }
    const chosen = await this.ports.ask({ agreed, mine: disk, theirs });
    if (this.destroyed) return false;
    if (chosen === null) {
      this.declined = true;
      this.say("declined");
      return false;
    }
    return room.apply(theirs, chosen) && this.saw(disk);
  }

  private saw(text: string, at: number = this.ports.now()): true {
    this.history.add(text, at);
    this.onDisk = text;
    return true;
  }

  private takeIn(disk: string, save: Save): "taken" | "wait" | "refused" {
    const current = this.history.current;
    if (disk === current) return "taken";
    const same = sameBaseText(disk, current);
    const writer = this.seen.saved(disk, save);
    const from = writer.base ?? this.history.unobserved(disk, save.at, writer.boxes);
    if (!sameBaseText(from, disk)) {
      if (!this.ports.room.readOnly) {
        if (!this.ports.room.apply(from, disk)) return this.joined && !this.ports.room.readOnly ? "refused" : "wait";
      } else if (!sameBaseText(disk, this.ports.room.source())) {
        this.say("blocked");
        return "wait";
      }
    }
    writer.took(current, this.saves.slice(1));
    this.history.changed(current, disk, save.at, writer.observed, writer.observed === null);
    this.roomSeen = this.ports.room.source();
    if (same) this.history.reformat(disk);
    else this.saw(disk, save.at);
    return "taken";
  }

  private writeWaits(): boolean {
    const now = this.ports.now();
    const input = this.ports.writers.lastInputAt(this.path);
    if (input !== null && now - input < INPUT_HOLD_MS) return true;
    return this.ports.writers.fields(this.path).open.some((field) => field.unknown || (field.pane !== null && now - field.lastKeyAt < FIELD_HOLD_MS));
  }

  private async writeBack(disk: string): Promise<void> {
    const { room, file } = this.ports;
    if (!this.joined) return;
    const theirs = room.source();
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
      const renames = renamedViews(disk, next);
      if (renames.length > 0) this.shows.push(renames);
      this.showTries = 0;
      held = next;
    }
    this.say("live");
    if (!sameBaseText(held, room.source())) return;
    if (room.acknowledged) this.ports.onAgreed(held);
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
