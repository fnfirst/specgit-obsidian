import { Annotation, ChangeSet, type ChangeSpec, type EditorState, Text, Transaction } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { editorInfoField, Platform } from "obsidian";
import * as Y from "yjs";
import { fileAttachmentLinks } from "../changes/attachment-links";
import { Budget, splices, WorkBudget } from "../disk/diff";
import { type Eol, eolOf, LineEndingMap, toLf } from "../disk/line-endings";
import { narrowed } from "./narrow";
import { differsByPaddingAndAdditions, lineByLine, onlyMadeByObsidian, samePadded, type Removed, removedBy, retypedNumbers, touchedBy } from "./refused";
import { heldKeys, holdKeys, redraws } from "./held-keys";
import { carriedOver, type RoomChange } from "./row-changes";
import type { Splice } from "./splice";
import { type CellFocus, cellFocus, endLeave, escaped, inCellText, mapCellFocus, redrawing, restoreCellFocus, rowsKept, stopWaiting, stuckToRow, waitingFocus, writeIntoCell } from "./table-focus";
import type { RoomUndo } from "./undo";

export interface LocalLinkSink {
  readonly path: string;
  added(links: readonly string[]): void;
}

export function addedAttachmentLinks(path: string, transaction: Transaction): string[] {
  let check = false;
  const after = transaction.state.doc;
  transaction.changes.iterChanges((_fromA, _toA, fromB, toB, inserted) => {
    if (check) return;
    if (inserted.length > 1) {
      check = true;
      return;
    }
    const text = inserted.sliceString(0);
    if (text.includes("]") || text.includes(")")) {
      check = true;
      return;
    }
    const startLine = after.lineAt(fromB).number;
    const endLine = after.lineAt(toB).number;
    for (let n = startLine; n <= endLine; n++) {
      const line = after.line(n).text;
      if (line.includes("[[") || line.includes("](")) {
        check = true;
        return;
      }
    }
  });
  if (!check) return [];
  const beforeLinks = new Set(fileAttachmentLinks(path, transaction.startState.doc.toString()));
  return fileAttachmentLinks(path, after.toString()).filter((link) => !beforeLinks.has(link));
}

export const fromRoom = Annotation.define<true>();

export const ROOM_CHANGE = [fromRoom.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)];

const JOINING = {};

export interface BoundRoom {
  readonly text: Y.Text;
  readonly origin: object;
  readonly undo: RoomUndo;
  readonly readOnly: boolean;
  markLocalEdit?(): void;
}

const NARROW_ROUNDS = 2_000;

const REPAIRS = 2;

const COMPOSITION_WAIT_MS = 5000;

const JOIN_MS = 250;

const GAP_MS = 10_000;

const STRAY_MS = 5_000;

const KEY_RECENT_MS = 1_500;

const KEY_WAIT_MS = 1_200;

const INDENT = /^[ \t>]*/;

const ROW = /^[ \t>]*\|/;

const PADDED_ROW = /^( +)\|/;

function write(text: Y.Text, changes: readonly Splice[]): void {
  for (const { from, to, insert } of [...changes].reverse()) {
    if (to > from) text.delete(from, to - from);
    if (insert !== "") text.insert(from, insert);
  }
}

class Lens {
  private map = new LineEndingMap("");
  private eol: Eol;

  constructor(
    private readonly text: Y.Text,
    preferredEol: Eol = "lf",
  ) {
    this.eol = preferredEol;
    this.read();
  }

  get projected(): string {
    return toLf(this.text.toJSON());
  }

  get length(): number {
    return this.text.length - this.map.pairs;
  }

  toEditor(offset: number): number {
    return this.map.toLf(offset);
  }

  toRoom(change: Splice): Splice {
    return this.map.toTextSplice(change, this.eol);
  }

  changed(inserted: string): void {
    if (this.map.crlf || inserted.includes("\r")) this.read();
  }

  private read(): void {
    const room = this.text.toJSON();
    this.map = new LineEndingMap(room);
    if (room !== "" && room.includes("\n")) this.eol = eolOf(room);
  }
}

const spliced = (changes: ChangeSet): Splice[] => {
  const edits: Splice[] = [];
  changes.iterChanges((from, to, _fromB, _toB, inserted) => edits.push({ from, to, insert: inserted.toString() }));
  return edits;
};

function writtenBeforeBlank(doc: Y.Doc, room: string, { item: id }: Y.RelativePosition): boolean {
  const item = id === null ? null : Y.getItem(doc.store, id);
  if (!(item instanceof Y.Item)) return false;
  if (item.rightOrigin === null) return true;
  const next = Y.createAbsolutePositionFromRelativePosition(new Y.RelativePosition(null, null, item.rightOrigin), doc);
  return next !== null && /^(?:[ |\r\n]|$)/.test(room.slice(next.index, next.index + 1));
}

function otherRowTouched(text: string, at: number, touched: readonly number[]): boolean {
  const lines = text.split("\n");
  let start = 0;
  let row = 0;
  while (start + lines[row]!.length < at) start += lines[row++]!.length + 1;
  const isRow = (line: number): boolean => ROW.test(lines[line] ?? "");
  if (!isRow(row)) return false;
  let [from, to] = [start, start + lines[row]!.length];
  for (let above = row - 1; isRow(above); above--) from -= lines[above]!.length + 1;
  for (let below = row + 1; isRow(below); below++) to += lines[below]!.length + 1;
  return touched.some((place) => place >= from && place <= to && (place < start || place > start + lines[row]!.length));
}

function cellAround(text: string, at: number): { from: number; to: number } | null {
  const start = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
  if (!ROW.test(text.slice(start, end))) return null;
  const bars = [...text.slice(start, end).matchAll(/\\.|\|/g)].filter((found) => found[0] === "|").map((found) => start + found.index);
  const from = bars.filter((bar) => bar < at).at(-1);
  return from === undefined ? null : { from: from + 1, to: bars.find((bar) => bar >= at) ?? end };
}

interface Repair {
  own: ChangeSet;
  coming: ChangeSet;
  target: string;
  budget: Budget;
  touched: () => { retyped: number[]; removed: Removed[] };
}

function strayed(text: Y.Text, from: number, to: number): boolean {
  let at = 0;
  for (let item = text._start; item !== null && at < to; item = item.right) {
    if (item.deleted || !item.countable) continue;
    if (at + item.length > from && !(item.rightOrigin !== null && Y.getItem(text.doc!.store, item.rightOrigin).deleted)) return false;
    at += item.length;
  }
  return true;
}

const sameChanges = (a: ChangeSet, b: ChangeSet): boolean => JSON.stringify(a.toJSON()) === JSON.stringify(b.toJSON());

export class Binding {
  private bound = true;
  private gaps: Array<{ at: Y.RelativePosition; indent: string; until: number }> = [];
  private landing: ChangeSet[] | null = null;
  private typed: Array<{ at: number; clock: number }> = [];
  private mates: ReadonlyArray<{ head: number }> = [];
  private padding: Y.RelativePosition[] = [];
  private awaitingKey: { longest: number; after: number | null } | null = null;
  private stale: { before: Text; landed: ChangeSet; theirs: ChangeSet; mine: ChangeSet; adopt: boolean; replay: ChangeSet | null; focus: CellFocus | null; aimed: Text } | null = null;

  private constructor(
    private readonly view: EditorView,
    private readonly room: BoundRoom,
    private readonly lost: (base?: string) => void,
    private readonly lens: Lens,
    private boundFile: object | null,
    private boundPath: string | null,
    private readonly links?: LocalLinkSink,
  ) {
    room.text.observe(this.onRoomChange);
  }

  static bind(view: EditorView, room: BoundRoom, lost: (base?: string) => void, note: string, links?: LocalLinkSink, expectedPath?: string, preferredEol?: Eol): Binding {
    const { text } = room;
    const active = view.state.field(editorInfoField, false)?.file ?? null;
    const boundPath = expectedPath ?? active?.path ?? null;
    const eol: Eol = preferredEol ?? (note.includes("\r\n") ? "crlf" : "lf");
    const lens = new Lens(text, eol);
    const [inRoom, editor] = [lens.projected, view.state.doc.toString()];
    const budget = new Budget(JOIN_MS);
    const target = room.readOnly ? inRoom : note;
    const toRoom = splices(inRoom, target, budget);
    if (toRoom.length > 0) {
      const changes = toRoom.map((change) => lens.toRoom(change));
      text.doc?.transact(() => write(text, changes), JOINING);
      lens.changed(changes.map((change) => change.insert).join(""));
    }
    const toEditor = splices(editor, target, budget);
    const started = view.state.doc;
    if (toEditor.length > 0) view.dispatch({ changes: toEditor.map(({ from, to, insert }): ChangeSpec => ({ from, to, insert })), annotations: ROOM_CHANGE });
    let afterEditor = toLf(view.state.doc.toString());
    for (let attempt = 0; attempt < REPAIRS && !room.readOnly && afterEditor !== target; attempt++) {
      const again = splices(afterEditor, target, budget);
      if (again.length === 0) break;
      view.dispatch({ changes: again.map(({ from, to, insert }): ChangeSpec => ({ from, to, insert })), annotations: ROOM_CHANGE });
      afterEditor = toLf(view.state.doc.toString());
    }
    let refused = false;
    if (!room.readOnly && afterEditor !== target) {
      const joining = ChangeSet.of(toEditor, started.length);
      if (onlyMadeByObsidian(target, afterEditor, retypedNumbers(started, joining), removedBy(started, joining), budget)) {
        const changes = splices(lens.projected, afterEditor, budget).map((change) => lens.toRoom(change));
        if (changes.length > 0) {
          text.doc?.transact(() => write(text, changes), JOINING);
          lens.changed(changes.map((change) => change.insert).join(""));
        }
      } else refused = true;
    }
    const binding = new Binding(view, room, lost, lens, active, boundPath, links);
    if (refused) binding.fail(afterEditor);
    return binding;
  }

  static follow(view: EditorView, room: BoundRoom, lost: (base?: string) => void, links?: LocalLinkSink, expectedPath?: string, preferredEol?: Eol): Binding {
    return Binding.bind(view, room, lost, toLf(room.text.toJSON()), links, expectedPath, preferredEol);
  }

  retarget(file: object | null, path: string | null): void {
    this.boundFile = file;
    this.boundPath = path;
  }

  update(update: ViewUpdate, teammates: ReadonlyArray<{ head: number }> = []): void {
    this.mates = teammates;
    if (this.landing !== null) {
      for (const transaction of update.transactions) this.landing.push(transaction.changes);
      return;
    }
    if (!this.bound || !update.docChanged) return;
    if (!this.matchesView(update.state)) {
      this.stop();
      return;
    }
    for (const transaction of update.transactions) {
      if (!transaction.docChanged || transaction.annotation(fromRoom) !== undefined) continue;
      if (this.room.readOnly) return this.fail();
      if (this.stale === null) this.writeLocal(transaction, teammates.map((caret) => caret.head));
      else {
        this.hold(transaction);
        this.keyArrived(transaction);
      }
    }
    if (this.stale === null) this.checkLength();
  }

  private hold(transaction: Transaction): void {
    const stale = this.stale!;
    if (stale.replay !== null && samePadded(stale.replay.map(stale.mine).apply(transaction.startState.doc).toString(), transaction.newDoc.toString())) {
      const was = stale.replay.apply(stale.before);
      const budget = new WorkBudget(NARROW_ROUNDS);
      const upTo = (to: Text): ChangeSet => ChangeSet.of(splices(was.toString(), to.toString(), budget), was.length);
      const now = upTo(transaction.newDoc);
      stale.theirs = upTo(stale.theirs.apply(stale.before));
      stale.landed = stale.mine.empty ? now : ChangeSet.empty(was.length);
      stale.mine = stale.mine.empty ? ChangeSet.empty(now.newLength) : now;
      stale.before = was;
      stale.replay = null;
      return;
    }
    stale.mine = stale.mine.compose(transaction.changes);
  }

  stop(): void {
    if (!this.bound) return;
    if (this.awaitingKey !== null) {
      this.endKeyWait();
      if (!this.room.readOnly && this.matchesView() && !cellFocus(this.view)?.composing) this.mend();
      if (!this.bound) return;
    }
    const { stale } = this;
    this.stale = null;
    if (stale !== null && !stale.mine.empty && !this.room.readOnly) this.send(spliced(this.planned(stale).own), true);
    this.room.text.unobserve(this.onRoomChange);
    heldKeys(this.view)?.flush();
    this.bound = false;
    endLeave(this.view);
  }

  private matchesView(state: EditorState = this.view.state): boolean {
    const info = state.field(editorInfoField, false);
    if (info === undefined) return true;
    const active = info.file ?? null;
    if (this.boundPath !== null && active?.path !== this.boundPath) return false;
    if (this.boundFile !== null && active !== this.boundFile) return false;
    return true;
  }

  private writeLocal(transaction: Transaction, carets: readonly number[]): void {
    const before = transaction.startState.doc;
    const edits = narrowed(before, transaction.changes, new WorkBudget(NARROW_ROUNDS), carets);
    if (edits.length === 0) return;
    this.room.markLocalEdit?.();
    this.room.undo.remember(transaction.startState.selection);
    const changes = edits.map((edit) => this.lens.toRoom(edit));
    this.noteTyping();
    this.room.text.doc?.transact((written) => {
      written.meta.set(this, true);
      write(this.room.text, changes);
    }, this.room.origin);
    this.lens.changed(changes.map((change) => change.insert).join(""));
    this.watchRemovedRows(transaction, edits);
    if (this.links) {
      const added = addedAttachmentLinks(this.links.path, transaction);
      if (added.length > 0) this.links.added(added);
    }
  }

  private watchRemovedRows(transaction: Transaction, edits: readonly Splice[]): void {
    let shift = 0;
    for (const { from, to, insert } of edits) {
      const gone = transaction.startState.doc.sliceString(from, to);
      const line = transaction.state.doc.lineAt(from + shift);
      if (insert === "" && gone.endsWith("\n") && gone.slice(0, -1).split("\n").every((row) => ROW.test(row)) && line.from === from + shift && ROW.test(line.text)) {
        const offset = this.lens.toRoom({ from: line.from, to: line.from, insert: "" }).from;
        this.gaps.push({ at: Y.createRelativePositionFromTypeIndex(this.room.text, offset, -1), indent: INDENT.exec(line.text)![0], until: Date.now() + GAP_MS });
      }
      shift += insert.length - (to - from);
    }
  }

  private closeGaps(): void {
    this.gaps = this.gaps.filter((gap) => gap.until > Date.now());
    const doc = this.room.text.doc;
    if (!this.bound || this.room.readOnly || !doc) return;
    for (const gap of this.gaps) {
      const at = Y.createAbsolutePositionFromRelativePosition(gap.at, doc)?.index;
      if (at === undefined) continue;
      const rest = this.room.text.toJSON().slice(at);
      const found = INDENT.exec(rest)![0];
      const extra = found.length - gap.indent.length;
      if (extra <= 0 || !found.endsWith(gap.indent) || found.slice(0, extra).trim() !== "" || rest[found.length] !== "|" || !strayed(this.room.text, at, at + extra)) continue;
      this.room.markLocalEdit?.();
      doc.transact(() => this.room.text.delete(at, extra), JOINING);
    }
  }

  private readonly onRoomChange = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    this.receive(event, transaction);
    this.dropMisplaced();
  };

  private receive(event: Y.YTextEvent, transaction: Y.Transaction): void {
    if (transaction.meta.get(this)) return;
    if (this.gaps.length > 0) queueMicrotask(() => this.closeGaps());
    if (!this.matchesView()) {
      this.stop();
      return;
    }
    const changes: RoomChange[] = [];
    let at = 0;
    let now = 0;
    let inserted = "";
    const touched: number[] = [];
    const spaces: number[] = [];
    for (const op of event.delta) {
      if (typeof op.insert === "string") {
        changes.push({ from: this.lens.toEditor(at), insert: toLf(op.insert) });
        inserted += op.insert;
        touched.push(now);
        if (/^ +$/.test(op.insert)) for (let i = 0; i < op.insert.length; i++) spaces.push(now + i);
        now += op.insert.length;
      } else if (op.insert !== undefined) {
        this.fail(this.shown());
        return;
      } else if (op.delete !== undefined) {
        changes.push({ from: this.lens.toEditor(at), to: this.lens.toEditor(at + op.delete) });
        touched.push(now);
        at += op.delete;
      } else if (op.retain !== undefined) {
        at += op.retain;
        now += op.retain;
      }
    }
    if (changes.length === 0) return;
    this.lens.changed(inserted);
    this.expectPadding(spaces, touched);
    if (this.stale !== null) {
      const further = ChangeSet.of(rowsKept(this.stale.focus, this.stale.aimed, changes), this.stale.theirs.newLength);
      if (this.stale.focus !== null) this.stale.focus = mapCellFocus(this.stale.focus, further, this.stale.aimed);
      this.stale.aimed = further.apply(this.stale.aimed);
      this.stale.theirs = this.stale.theirs.compose(further);
      return;
    }
    const inCell = cellFocus(this.view);
    try {
      const before = this.view.state.doc;
      const held = inCell ?? waitingFocus(this.view);
      const shaped = redrawing(before, rowsKept(held, before, changes));
      const wanted = ChangeSet.of(shaped, before.length);
      const focus = held === null ? null : mapCellFocus(held, wanted, before);
      if (inCell?.composing) {
        this.holdFor(before, wanted);
        this.mendOnceComposed(inCell.element);
        return;
      }
      const keys = heldKeys(this.view);
      if (keys === null && Platform.isMobile && this.typedLately() && this.redrawsAround(inCell, focus, wanted)) {
        this.holdFor(before, wanted);
        this.awaitingKey = { longest: window.setTimeout(() => this.landAfterKey(), KEY_WAIT_MS), after: null };
        return;
      }
      if (keys) keys.quiet = true;
      else if (this.redrawsAround(inCell, focus, wanted)) this.catchKeys(focus!);
      const through = inCell !== null && inCellText(inCell, wanted) ? this.writeCell(inCell, wanted, before.length) : null;
      const landed = through ?? this.land(shaped, before.length);
      if (!sameChanges(landed, wanted)) {
        const redrawn = through === null && inCell !== null && landed.empty;
        this.stale = { before, landed, theirs: wanted, mine: ChangeSet.empty(this.view.state.doc.length), adopt: through !== null || redrawn, replay: redrawn ? wanted : null, focus, aimed: wanted.apply(before) };
        if (redrawn) window.setTimeout(() => this.mend(), 0);
        else queueMicrotask(() => this.mend());
        this.dropCarried(before, wanted, held);
        return;
      }
      if (focus && !restoreCellFocus(this.view, focus)) this.dropStray(focus);
      this.dropPadding(before, wanted);
      this.dropCarried(before, wanted, held);
    } catch {
      this.fail(this.shown());
      return;
    }
    this.checkLength();
  }

  private catchKeys(focus: CellFocus): void {
    const { text } = this.room;
    const at = (offset: number): Y.RelativePosition => Y.createRelativePositionFromTypeIndex(text, this.lens.toRoom({ from: offset, to: offset, insert: "" }).from, -1);
    const [anchor, head] = [focus.anchor, focus.head].map((offset) => Math.min(focus.start + offset, this.lens.length)) as [number, number];
    const [from, to] = [at(Math.min(anchor, head)), at(Math.max(anchor, head))];
    holdKeys(
      this.view,
      (typed) => this.writeCaught(typed, from, to),
      () => stopWaiting(this.view),
    );
  }

  private writeCaught(typed: string, from: Y.RelativePosition, to: Y.RelativePosition): void {
    const { text } = this.room;
    const { doc } = text;
    if (!this.bound || this.room.readOnly || !doc) return;
    const [start, end] = [from, to].map((position) => Y.createAbsolutePositionFromRelativePosition(position, doc)?.index);
    if (start === undefined || end === undefined) return;
    this.room.markLocalEdit?.();
    this.room.undo.remember(this.view.state.selection);
    this.noteTyping();
    doc.transact(() => {
      if (end > start) text.delete(start, end - start);
      text.insert(start, escaped(typed.replace(/[\r\n]+/g, " ")));
    }, this.room.origin);
  }

  private typedByUs(): ((at: number) => boolean) | null {
    const { text } = this.room;
    const { doc } = text;
    const since = this.typed.find((one) => one.at > Date.now() - STRAY_MS)?.clock;
    if (!this.bound || this.room.readOnly || !doc || since === undefined) return null;
    return (at) => {
      const { item } = Y.createRelativePositionFromTypeIndex(text, at);
      return item?.client === doc.clientID && item.clock >= since;
    };
  }

  private remove(places: readonly number[]): void {
    if (places.length === 0) return;
    this.room.markLocalEdit?.();
    this.room.text.doc?.transact(() => [...new Set(places)].sort((a, b) => b - a).forEach((at) => this.room.text.delete(at, 1)), JOINING);
  }

  private dropCarried(before: Text, changes: ChangeSet, focus: CellFocus | null): void {
    if (focus === null || focus.gone !== null || focus.line === null) return;
    const { from } = focus.line;
    queueMicrotask(() => {
      const own = this.typedByUs();
      if (own === null) return;
      const inRoom = (at: number): number => this.lens.toRoom({ from: at, to: at, insert: "" }).from;
      this.remove(carriedOver(before, Text.of(this.lens.projected.split("\n")), changes, from, (at) => own(inRoom(at))).map(inRoom));
    });
  }

  private expectPadding(spaces: readonly number[], touched: readonly number[]): void {
    const { text } = this.room;
    const { doc } = text;
    if (spaces.length === 0 || this.typed.length === 0 || !doc) return;
    const room = text.toJSON();
    for (const at of spaces) {
      const space = Y.createRelativePositionFromTypeIndex(text, at);
      if (writtenBeforeBlank(doc, room, space) && otherRowTouched(room, at, touched)) this.padding.push(space);
    }
  }

  private dropMisplaced(): void {
    if (this.padding.length === 0 || this.stale !== null) return;
    queueMicrotask(() => {
      const { text } = this.room;
      const { doc } = text;
      if (this.stale !== null || !doc) return;
      const padding = this.padding.splice(0);
      const own = this.typedByUs();
      if (own === null) return;
      const room = text.toJSON();
      const mates = this.mates.map(({ head }) => this.lens.toRoom({ from: head, to: head, insert: "" }).from);
      this.remove(
        padding.flatMap((space) => {
          const at = Y.createAbsolutePositionFromRelativePosition(space, doc)?.index ?? room.length;
          const cell = cellAround(room, at);
          const there = Y.compareRelativePositions(Y.createRelativePositionFromTypeIndex(text, at), space);
          if (!there || cell === null || at === cell.from || mates.some((head) => head >= cell.from && head <= cell.to)) return [];
          const letter = room.slice(at, cell.to).search(/\S/);
          return letter > 0 && own(at + letter) ? [at] : [];
        }),
      );
    });
  }

  private dropPadding(before: Text, changes: ChangeSet): void {
    const { doc: now } = this.view.state;
    const rows: number[] = [];
    changes.iterChanges((from, to, fromB) => {
      const line = now.lineAt(Math.min(now.length, fromB));
      const spaces = PADDED_ROW.exec(line.text)?.[1]?.length ?? 0;
      if (spaces === 0 || !before.sliceString(from, to).includes("\n")) return;
      const row = before.lineAt(changes.invertedDesc.mapPos(line.from + spaces, 1));
      if (!PADDED_ROW.test(row.text)) rows.push(line.from);
    });
    if (rows.length === 0) return;
    queueMicrotask(() => {
      const own = this.typedByUs();
      if (own === null) return;
      const room = this.room.text.toJSON();
      this.remove(
        rows.flatMap((row) => {
          const { from } = this.lens.toRoom({ from: row, to: row, insert: "" });
          const spaces = PADDED_ROW.exec(room.slice(from))?.[1]?.length ?? 0;
          return Array.from({ length: spaces }, (_, i) => from + i).filter(own);
        }),
      );
    });
  }

  private dropStray({ start, gone }: CellFocus): void {
    const left = gone?.cut === true && gone.to < 0 ? gone.left : "";
    if (left.trim() === "") return;
    queueMicrotask(() => {
      const { doc } = this.room.text;
      const since = this.typed.find((one) => one.at > Date.now() - STRAY_MS)?.clock;
      if (!this.bound || this.room.readOnly || !doc || since === undefined) return;
      const { from } = this.lens.toRoom({ from: start, to: start, insert: "" });
      const text = this.room.text.toJSON();
      if (text.slice(from, from + left.length) !== left || !stuckToRow(text, from, from + left.length)) return;
      for (let at = from; at < from + left.length; at++) {
        const { item } = Y.createRelativePositionFromTypeIndex(this.room.text, at);
        if (item?.client !== doc.clientID || item.clock < since) return;
      }
      this.room.markLocalEdit?.();
      doc.transact(() => this.room.text.delete(from, left.length), JOINING);
    });
  }

  private noteTyping(): void {
    const { doc } = this.room.text;
    const now = Date.now();
    this.typed = this.typed.filter((one) => one.at > now - STRAY_MS);
    if (doc) this.typed.push({ at: now, clock: Y.getState(doc.store, doc.clientID) });
  }

  private typedLately(): boolean {
    return this.typed.some((one) => one.at > Date.now() - KEY_RECENT_MS);
  }

  private redrawsAround(inCell: CellFocus | null, focus: CellFocus | null, changes: ChangeSet): boolean {
    return inCell !== null && focus?.gone === null && inCell.start >= 0 && !this.room.readOnly && !inCellText(inCell, changes) && redraws(this.view.state.doc, changes, inCell.start);
  }

  private keyArrived(transaction: Transaction): void {
    const waiting = this.awaitingKey;
    if (waiting === null || waiting.after !== null) return;
    this.room.undo.remember(transaction.startState.selection);
    waiting.after = window.setTimeout(() => this.landAfterKey(), 0);
  }

  private endKeyWait(): void {
    const waiting = this.awaitingKey;
    if (waiting === null) return;
    this.awaitingKey = null;
    window.clearTimeout(waiting.longest);
    if (waiting.after !== null) window.clearTimeout(waiting.after);
  }

  private landAfterKey(): void {
    this.endKeyWait();
    const inCell = cellFocus(this.view);
    if (inCell?.composing) this.mendOnceComposed(inCell.element, true);
    else this.mend(true);
  }

  private holdFor(before: Text, theirs: ChangeSet): void {
    this.stale = { before, landed: ChangeSet.empty(before.length), theirs, mine: ChangeSet.empty(before.length), adopt: false, replay: null, focus: null, aimed: theirs.apply(before) };
  }

  private mendOnceComposed(target: Element, catching = false): void {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      target.removeEventListener("compositionend", finish);
      window.clearTimeout(timer);
      this.mend(catching);
    };
    const timer = window.setTimeout(finish, COMPOSITION_WAIT_MS);
    target.addEventListener("compositionend", finish);
  }

  private mend(catching = false): void {
    const { stale } = this;
    if (!this.bound || stale === null) return;
    if (!this.matchesView()) return this.stop();
    this.stale = null;
    let sent = false;
    try {
      const repair = this.planned(stale);
      const was = this.view.state.doc;
      const here = stale.focus === null ? (cellFocus(this.view) ?? waitingFocus(this.view)) : null;
      const focus = here === null ? stale.focus : mapCellFocus(here, repair.coming, this.view.state.doc);
      this.send(spliced(repair.own), true);
      sent = !this.room.readOnly || stale.mine.empty;
      if (catching && here !== null && heldKeys(this.view) === null && this.redrawsAround(here, focus, repair.coming) && redraws(this.view.state.doc, this.changesTo(repair), here.start)) this.catchKeys(focus!);
      if (!(stale.adopt && this.adopted(stale.before)) && !this.repaired(repair)) return this.fail(sent ? this.shown() : undefined);
      const at = focus !== null && here === null ? this.followed(focus, stale.aimed) : focus;
      if (at && !restoreCellFocus(this.view, at)) this.dropStray(at);
      this.dropPadding(was, repair.coming);
      this.dropCarried(was, repair.coming, here);
      this.dropMisplaced();
    } catch {
      return this.fail(sent ? this.shown() : undefined);
    }
    if (toLf(this.view.state.doc.toString()) !== this.lens.projected) this.fail(this.shown());
  }

  private followed(focus: CellFocus, from: Text): CellFocus {
    if (focus.start < 0) return focus;
    const drift = ChangeSet.of(splices(from.toString(), this.view.state.doc.toString(), new WorkBudget(NARROW_ROUNDS)), from.length);
    const gone = focus.gone && { ...focus.gone, to: focus.gone.to < 0 ? -1 : drift.mapPos(focus.gone.to, 1) };
    return { ...focus, gone, start: drift.mapPos(focus.start, 1) };
  }

  private capture(dispatch: () => void, length: number): ChangeSet {
    const landing: ChangeSet[] = [];
    this.landing = landing;
    try {
      dispatch();
    } finally {
      this.landing = null;
    }
    return landing.reduce((all, one) => all.compose(one), ChangeSet.empty(length));
  }

  private land(changes: ChangeSpec[], length: number): ChangeSet {
    return this.capture(() => this.view.dispatch({ changes, annotations: ROOM_CHANGE }), length);
  }

  private writeCell(focus: CellFocus, wanted: ChangeSet, length: number): ChangeSet | null {
    let wrote = false;
    const landed = this.capture(() => (wrote = writeIntoCell(focus, wanted)), length);
    return wrote ? landed : null;
  }

  private bring(changes: RoomChange[]): void {
    const length = this.view.state.doc.length;
    const shaped = redrawing(this.view.state.doc, changes);
    const set = ChangeSet.of(shaped, length);
    const here = cellFocus(this.view);
    if (!here || !inCellText(here, set) || this.writeCell(here, set, length) === null) this.land(shaped, length);
  }

  private adopted(before: Text): boolean {
    const budget = new WorkBudget(NARROW_ROUNDS);
    const [room, now] = [this.lens.projected, this.shown()];
    if (this.room.readOnly || !differsByPaddingAndAdditions(before.toString(), room, now, budget)) return false;
    this.send(lineByLine(room, now, budget), false);
    return true;
  }

  private planned(stale: { before: Text; landed: ChangeSet; theirs: ChangeSet; mine: ChangeSet }): Repair {
    const budget = new WorkBudget(NARROW_ROUNDS);
    const room = this.lens.projected;
    const shown = stale.landed.apply(stale.before);
    const mine = ChangeSet.of(narrowed(shown, stale.mine, budget), shown.length);
    const theirs = stale.landed.invert(stale.before).compose(stale.theirs);
    const own = this.room.readOnly ? ChangeSet.empty(room.length) : mine.map(theirs);
    const target = own.apply(Text.of(room.split("\n"))).toString();
    const coming = theirs.map(mine, true);
    return { own, coming, target, budget, touched: () => touchedBy(stale.before, stale.theirs, shown, mine, own, coming) };
  }

  private changesTo({ target, budget }: Repair): ChangeSet {
    const now = this.shown();
    return ChangeSet.of(splices(now, target, budget), now.length);
  }

  private repaired({ target, budget, touched }: Repair): boolean {
    let now = this.shown();
    for (let attempt = 0; attempt < REPAIRS && now !== target; attempt++) {
      this.bring(splices(now, target, budget).map(({ from, to, insert }) => ({ from, to, insert })));
      now = this.shown();
    }
    if (now === target) return true;
    const { retyped, removed } = touched();
    if (this.room.readOnly || !onlyMadeByObsidian(target, now, retyped, removed, budget)) return false;
    this.send(lineByLine(target, now, budget), false);
    return true;
  }

  private send(edits: readonly Splice[], own: boolean): void {
    if (edits.length === 0 || this.room.readOnly) return;
    const changes = edits.map((edit) => this.lens.toRoom(edit));
    if (own) this.room.markLocalEdit?.();
    if (own) this.noteTyping();
    this.room.text.doc?.transact(
      (written) => {
        written.meta.set(this, true);
        write(this.room.text, changes);
      },
      own ? this.room.origin : JOINING,
    );
    this.lens.changed(changes.map((change) => change.insert).join(""));
  }

  private checkLength(): void {
    if (this.view.state.doc.length !== this.lens.length) this.fail(this.shown());
  }

  private shown(): string {
    return toLf(this.view.state.doc.toString());
  }

  private fail(base?: string): void {
    if (!this.bound) return;
    this.stop();
    this.lost(base);
  }
}
