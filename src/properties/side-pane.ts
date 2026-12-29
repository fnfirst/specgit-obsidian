import { type App, getFrontMatterInfo, parseYaml } from "obsidian";
import { findRenamedKey, mergeValues, sameValue, type Values } from "./merge-values";
import { fieldOf, isNoteView, isRow, isSidePane, type NoteView, type PropertiesEditor, type PropertyRow } from "./shapes";

const writable = (note: NoteView): boolean => note.editor?.cm?.state?.readOnly !== true;

export function openNoteOf(app: App, { owner }: PropertiesEditor): NoteView | null {
  if (isNoteView(owner)) return writable(owner) ? owner : null;
  const path = isSidePane(owner) ? owner.file?.path : undefined;
  if (path === undefined) return null;
  const open: NoteView[] = [];
  app.workspace.iterateAllLeaves(({ view }) => {
    if (isNoteView(view) && view.file.path === path && writable(view)) open.push(view);
  });
  return open.find((note) => note.dirty) ?? open[0] ?? null;
}

export function valuesIn(note: NoteView): Values | null {
  try {
    const { exists, frontmatter } = getFrontMatterInfo(note.getViewData());
    const parsed: unknown = exists ? (parseYaml(frontmatter) ?? {}) : {};
    return typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Values) : null;
  } catch {
    return null;
  }
}

export function toldByNote({ owner }: PropertiesEditor, note: NoteView | null, values: Values | null): boolean {
  if (isSidePane(owner)) return values === owner.frontmatter;
  return note === null || values === null || sameValue(values, valuesIn(note));
}

let merged = false;

export interface RenameTrack {
  to: string;
  base: unknown;
}

export function muted<Target extends object, Key extends keyof Target>(target: Target, key: Key, value: Target[Key], run: () => void): void {
  const own = Object.prototype.hasOwnProperty.call(target, key);
  const before = Reflect.get(target, key) as Target[Key];
  target[key] = value;
  try {
    run();
  } finally {
    if (own) target[key] = before;
    else delete target[key];
  }
}

const copyValue = (value: unknown): unknown => (Array.isArray(value) ? Array.from<unknown>(value) : value);

function redirectSavingText(editor: PropertiesEditor, given: Values, kept: Values): Set<string> {
  const redirected = new Set<string>();
  for (const one of editor.rendered) {
    if (!isRow(one)) continue;
    const field = fieldOf(one.rendered);
    if (!field || field.kind !== "text" || !field.widget._saving) continue;
    const key = one.entry.key;
    if (!Object.prototype.hasOwnProperty.call(kept, key)) continue;
    const target = kept[key];
    if (typeof target !== "string" || sameValue(target, given[key])) continue;
    const { widget } = field;
    const ownSet = Object.prototype.hasOwnProperty.call(widget, "setValue");
    const origSet: typeof widget.setValue = Reflect.get(widget, "setValue");
    let used = false;
    const wrappedSet = function (this: typeof widget, value: string): void {
      if (!used) {
        used = true;
        if (ownSet) widget.setValue = origSet;
        else delete (widget as Partial<typeof widget>).setValue;
        origSet.call(this, target);
        return;
      }
      origSet.call(this, value);
    };
    widget.setValue = wrappedSet;
    redirected.add(key);
  }
  return redirected;
}

export function saveKeepingBoth(
  editor: PropertiesEditor,
  noteOf: () => NoteView | null,
  base: () => Values | null,
  renames?: () => Map<string, RenameTrack>,
  stillOpen?: (key: string) => boolean,
  afterSave?: (kept: Values) => void,
): () => void {
  const { owner } = editor;
  if (!isSidePane(owner) && !isNoteView(owner)) return () => undefined;
  const own = Object.prototype.hasOwnProperty.call(owner, "saveFrontmatter");
  const original = owner.saveFrontmatter;
  let stopped = false;
  const answered = new Map<string, { mine: unknown; kept: unknown }>();

  const show = (key: string, mine: unknown, kept: unknown): void => {
    const row = editor.rendered.find((one): one is PropertyRow => isRow(one) && one.entry.key === key);
    const field = row ? fieldOf(row.rendered) : null;
    if (!row || !field || row.valueEl.contains(row.valueEl.ownerDocument.activeElement)) return;
    if (!sameValue(row.entry.value, mine) && !sameValue(row.entry.value, kept)) return;
    muted(editor, "save", () => undefined, () => {
      if (field.kind === "text" && typeof kept === "string") field.widget.setValue(kept);
      else if (field.kind === "list" && Array.isArray(kept)) field.widget.setValue([...(kept as unknown[])]);
    });
  };

  const wrapped = (given: Values): void => {
    const note = stopped || merged || (isSidePane(owner) && (owner.file === null || owner.modifyingFile !== owner.file)) ? null : noteOf();
    if (!note) return original.call(owner, given);
    const mine: Values = Object.fromEntries(
      Object.entries(given).map(([key, value]) => [
        key,
        answered.has(key) && sameValue(value, answered.get(key)!.mine) ? answered.get(key)!.kept : value,
      ]),
    );
    let was = base();
    const activeRenames = renames?.();
    const retained: Array<[string, RenameTrack]> = [];
    if (activeRenames && activeRenames.size > 0) {
      for (const [oldKey, track] of [...activeRenames]) {
        if (Object.prototype.hasOwnProperty.call(mine, oldKey)) {
          mine[track.to] = mine[oldKey];
          delete mine[oldKey];
          if (was !== null) {
            const { [oldKey]: _old, ...rest } = was;
            was = { ...rest, [track.to]: track.base };
          }
          if (stillOpen?.(oldKey)) retained.push([oldKey, track]);
          else activeRenames.delete(oldKey);
        }
      }
    }
    const theirs = valuesIn(note);
    const kept = was === null || theirs === null ? mine : mergeValues(was, mine, theirs);
    for (const [, track] of retained) {
      if (was !== null && theirs !== null && !Object.prototype.hasOwnProperty.call(theirs, track.to)) {
        const chained = findRenamedKey(was, theirs, track.to);
        if (chained !== null && Object.prototype.hasOwnProperty.call(kept, chained)) {
          track.to = chained;
          track.base = copyValue(kept[chained]);
          continue;
        }
      }
      if (Object.prototype.hasOwnProperty.call(mine, track.to)) {
        track.base = copyValue(kept[track.to] ?? mine[track.to]);
      }
    }
    if (activeRenames && was !== null && theirs !== null) {
      for (const key of Object.keys(was)) {
        if (
          Object.prototype.hasOwnProperty.call(mine, key) &&
          !Object.prototype.hasOwnProperty.call(theirs, key) &&
          !activeRenames.has(key) &&
          stillOpen?.(key)
        ) {
          const to = findRenamedKey(was, theirs, key);
          if (to !== null && Object.prototype.hasOwnProperty.call(kept, to)) {
            activeRenames.set(key, { to, base: copyValue(kept[to]) });
          }
        }
      }
    }
    const redirected = redirectSavingText(editor, given, kept);
    const settled = new Map(
      Object.keys(given)
        .filter((key) => !redirected.has(key) && key in kept && !sameValue(kept[key], given[key]))
        .map((key) => [key, { mine: given[key], kept: kept[key] }]),
    );
    for (const key of redirected) answered.delete(key);
    for (const [key, entry] of settled) answered.set(key, entry);
    if (settled.size > 0) {
      queueMicrotask(() => {
        for (const [key, one] of settled) {
          if (answered.get(key) !== one) continue;
          answered.delete(key);
          show(key, one.mine, one.kept);
        }
      });
    }
    merged = true;
    try {
      if (note === owner) original.call(owner, kept);
      else note.saveFrontmatter(kept);
    } finally {
      merged = false;
    }
    if (note !== owner) afterSave?.(kept);
  };
  owner.saveFrontmatter = wrapped;
  return () => {
    stopped = true;
    if (owner.saveFrontmatter !== wrapped) return;
    if (own) owner.saveFrontmatter = original;
    else delete (owner as Partial<typeof owner>).saveFrontmatter;
  };
}
