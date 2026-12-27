import { sameBaseText } from "../changes/same-base";
import { type BoxSeen, commonBase, distance } from "./settings";

interface PaneNow {
  id: string;
  data: string | null;
}

interface FieldNow {
  id: string;
  pane: string | null;
  openedAt: number;
  lastKeyAt: number;
  unknown?: true;
}

export interface BaseWriters {
  panes(path: string): readonly PaneNow[];
  fields(path: string): { open: readonly FieldNow[]; closedAt: number | null };
  lastInputAt(path: string): number | null;
  onInputAppliedWhileListed(path: string, listener: () => void): () => void;
}

interface FieldSeen {
  pane: string | null;
  fieldBase: string;
  fieldCopy: string;
  wrote: string | null;
  openedAt: number;
  unknown: boolean;
  closedAt: number | null;
  closedClean: boolean;
  box: BoxSeen;
}

interface PaneSeen {
  data: string | null;
  paneBase: string;
  baseAt: number;
  notedBase: string[] | null;
  goneAt: number | null;
}

export interface Sighted {
  panes: Array<{ id: string; pane: PaneSeen; data: string | null; notedBase: string[] | null; paneBase: string }>;
  fields: Array<{ field: FieldSeen; fieldCopy: string; fieldBase: string }>;
  boxes: Array<{ field: FieldSeen; open: boolean }>;
}

const FIELD_GRACE_MS = 500;

const BOX_KEPT_MS = 5_000;

const PANE_GRACE_MS = 1_000;

export class SeenWriters {
  private readonly panes = new Map<string, PaneSeen>();
  private readonly fields = new Map<string, FieldSeen>();

  constructor(
    private readonly path: string,
    private readonly port: BaseWriters,
    private readonly now: () => number,
    private readonly history: { openedOn(openedAt: number): BoxSeen; cameSince(text: string, at: number): boolean },
  ) {}

  look(disk: string, mark: boolean): Sighted {
    const now = this.now();
    const { open, closedAt } = this.port.fields(this.path);
    this.closeGone(open, closedAt, now);
    this.listPanes(disk, now);
    for (const box of open) if (!this.fields.has(box.id)) this.fields.set(box.id, this.opened(box));
    if (mark) {
      for (const pane of this.panes.values()) if (pane.data !== null && sameBaseText(pane.data, disk)) this.holds(pane, disk);
      for (const field of this.fields.values()) {
        if (field.closedAt === null || field.pane === null) continue;
        const pane = this.panes.get(field.pane);
        if (pane?.data != null && sameBaseText(pane.data, disk)) field.closedClean = true;
      }
      for (const [id, pane] of this.panes) this.seeDirty(id, pane, disk, now);
    }
    return {
      panes: [...this.panes].map(([id, pane]) => ({ id, pane, data: pane.data, notedBase: pane.notedBase, paneBase: pane.paneBase })),
      fields: this.recentFields(now).map((field) => ({ field, fieldCopy: field.fieldCopy, fieldBase: field.fieldBase })),
      boxes: [...this.fields.values()].map((field) => ({ field, open: field.closedAt === null })),
    };
  }

  saved(text: string, { panes, fields, boxes }: Sighted): { base: string | null; observed: string | null; boxes: BoxSeen[]; took: (before: string, waiting: readonly Sighted[]) => void } {
    const holding = panes.filter((one) => one.data !== null && sameBaseText(one.data, text) && !sameBaseText(one.data, one.paneBase));
    const edited = holding.find((one) => one.notedBase !== null);
    const writing = edited ? undefined : fields.find((one) => sameBaseText(one.fieldCopy, text));
    const paneFields = holding.length === 0 ? [] : fields.filter((one) => one.field.pane === holding[0]!.id);
    const staleField =
      edited || writing || holding.length === 0
        ? false
        : paneFields.some(
            (one) =>
              (one.field.wrote !== null && sameBaseText(text, one.field.wrote)) ||
              (sameBaseText(text, one.fieldBase) && foreignReplaced(one.field.box, one.fieldBase, holding[0]!.paneBase)),
          );
    const observed = edited
      ? against(text, edited.notedBase!)
      : writing
        ? writing.fieldBase
        : staleField
          ? text
          : holding.length > 0
            ? against(text, noted(text, paneFields[0]?.fieldBase, holding[0]!.paneBase))
            : null;
    const base = boxes.some((one) => one.field.unknown) ? null : observed;
    return {
      base,
      observed,
      boxes: boxes.map((one) => one.field.box),
      took: (before, waiting) => {
        for (const { field, open } of boxes) {
          if (!open) continue;
          field.box.texts.push(text);
          if (observed !== null) field.box.foreign.push([before, text], [observed, text]);
        }
        const moved = new Set([...this.fields.values()].filter((field) => field.closedAt === null && sameBaseText(field.fieldCopy, text)));
        for (const one of fields) if (sameBaseText(one.fieldCopy, text)) moved.add(one.field);
        for (const field of moved) field.fieldBase = field.wrote = text;
        for (const one of holding) {
          if (one.pane.notedBase === one.notedBase) one.pane.notedBase = null;
          this.holds(one.pane, text);
        }
        for (const later of waiting) {
          for (const one of later.fields) if (moved.has(one.field)) one.fieldBase = text;
          for (const one of later.panes) {
            const before = holding.find((held) => held.pane === one.pane);
            if (!before) continue;
            one.paneBase = text;
            if (one.notedBase === before.notedBase) one.notedBase = null;
          }
        }
      },
    };
  }

  changedByOthers(before: string, after: string): void {
    for (const field of this.fields.values()) field.box.foreign.push([before, after]);
  }

  private listPanes(disk: string, now: number): void {
    const open = this.port.panes(this.path);
    for (const { id, data } of open) {
      const pane = this.panes.get(id) ?? { data, paneBase: disk, baseAt: now, notedBase: null, goneAt: null };
      this.panes.set(id, pane);
      pane.data = data;
      pane.goneAt = null;
    }
    for (const [id, pane] of this.panes) {
      if (open.some((one) => one.id === id)) continue;
      pane.goneAt ??= now;
      if (now - pane.goneAt > PANE_GRACE_MS) this.panes.delete(id);
    }
  }

  private closeGone(open: ReturnType<BaseWriters["fields"]>["open"], closedAt: number | null, now: number): void {
    for (const [id, field] of this.fields) {
      if (open.some((one) => one.id === id)) {
        field.closedAt = null;
        field.closedClean = false;
      } else {
        field.closedAt ??= closedAt ?? now;
        if (now - field.closedAt >= BOX_KEPT_MS) this.fields.delete(id);
      }
    }
  }

  private follow(paneId: string, data: string | null): void {
    if (data === null) return;
    for (const field of this.fields.values()) if (field.closedAt === null && field.pane === paneId) field.fieldCopy = data;
  }

  private opened({ pane: paneId, openedAt, unknown }: FieldNow): FieldSeen {
    const pane = paneId === null ? undefined : this.panes.get(paneId);
    const isOldCopy = pane?.notedBase?.length === 1 && pane.notedBase[0] === pane.data;
    const base = (isOldCopy ? pane.data : pane?.paneBase) ?? "";
    return { pane: paneId, fieldBase: base, fieldCopy: pane?.data ?? base, wrote: null, openedAt, unknown: unknown === true, closedAt: null, closedClean: false, box: this.history.openedOn(openedAt) };
  }

  private recentFields(now: number): FieldSeen[] {
    const recent = [...this.fields.values()].filter(
      (field) => field.pane !== null && !field.closedClean && (field.closedAt === null || now - field.closedAt < FIELD_GRACE_MS),
    );
    return recent.sort((a, b) => Number(a.closedAt !== null) - Number(b.closedAt !== null) || b.openedAt - a.openedAt);
  }

  private seeDirty(id: string, pane: PaneSeen, disk: string, now: number): void {
    const data = pane.data;
    if (data === null || sameBaseText(data, disk)) return;
    if (sameBaseText(data, pane.paneBase)) {
      pane.notedBase = null;
      return;
    }
    if (this.history.cameSince(data, pane.baseAt)) return this.holds(pane, data);
    if (this.recentFields(now).some((field) => field.pane === id && [field.wrote, field.fieldBase].some((text) => text !== null && sameBaseText(data, text)))) {
      pane.notedBase = [data];
      return;
    }
    this.follow(id, data);
    pane.notedBase ??= noted(data, this.recentFields(now)[0]?.fieldBase, pane.paneBase);
  }

  private holds(pane: PaneSeen, text: string): void {
    if (pane.data !== null && sameBaseText(pane.data, text)) pane.notedBase = null;
    pane.baseAt = this.now();
    pane.paneBase = text;
  }
}

function foreignReplaced(box: BoxSeen, before: string, after: string): boolean {
  return box.foreign.some(([was, is]) => sameBaseText(was, before) && sameBaseText(is, after));
}

function noted(data: string, fieldBase: string | undefined, paneBase: string): string[] {
  if (fieldBase === undefined) return [paneBase];
  const apart = [fieldBase, paneBase].filter((base) => !sameBaseText(base, data)).map((text) => ({ text, by: distance(text, data) }));
  const least = Math.min(...apart.map((one) => one.by));
  return apart.filter((one) => one.by === least).map((one) => one.text);
}

function against(saved: string, bases: readonly string[]): string {
  if (bases.length === 0) return saved;
  return bases.length === 1 ? bases[0]! : commonBase(saved, bases);
}
