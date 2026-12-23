import { type App, getFrontMatterInfo, parseYaml } from "obsidian";
import { mergeValues, sameValue, type Values } from "./merge-values";
import { fieldOf, isNoteView, isSidePane, type NoteView, type PropertiesEditor } from "./shapes";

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

export function saveKeepingBoth(editor: PropertiesEditor, noteOf: () => NoteView | null, base: () => Values | null): () => void {
  const { owner } = editor;
  if (!isSidePane(owner) && !isNoteView(owner)) return () => undefined;
  const own = Object.prototype.hasOwnProperty.call(owner, "saveFrontmatter");
  const original = owner.saveFrontmatter;
  let stopped = false;
  let answered = new Map<string, { mine: unknown; kept: unknown }>();

  const show = (key: string, kept: unknown): void => {
    const row = editor.rendered.find((one) => (one as { entry?: { key?: unknown } }).entry?.key === key) as { valueEl: HTMLElement; rendered: unknown } | undefined;
    const field = row ? fieldOf(row.rendered) : null;
    if (!row || !field || row.valueEl.contains(row.valueEl.ownerDocument.activeElement)) return;
    if (field.kind === "text" && typeof kept === "string") field.widget.setValue(kept);
    else if (field.kind === "list" && Array.isArray(kept)) field.widget.setValue([...(kept as unknown[])]);
  };

  const wrapped = (given: Values): void => {
    const note = stopped || merged || (isSidePane(owner) && (owner.file === null || owner.modifyingFile !== owner.file)) ? null : noteOf();
    if (!note) return original.call(owner, given);
    const mine = Object.fromEntries(Object.entries(given).map(([key, value]) => [key, answered.has(key) && sameValue(value, answered.get(key)!.mine) ? answered.get(key)!.kept : value]));
    const [was, theirs] = [base(), valuesIn(note)];
    const kept = was === null || theirs === null ? mine : mergeValues(was, mine, theirs);
    const settled = new Map(Object.keys(given).filter((key) => key in kept && !sameValue(kept[key], given[key])).map((key) => [key, { mine: given[key], kept: kept[key] }]));
    answered = settled;
    if (settled.size > 0)
      queueMicrotask(() => {
        if (answered !== settled) return;
        answered = new Map();
        for (const [key, one] of settled) show(key, one.kept);
      });
    merged = true;
    try {
      if (note === owner) original.call(owner, kept);
      else note.saveFrontmatter(kept);
    } finally {
      merged = false;
    }
  };
  owner.saveFrontmatter = wrapped;
  return () => {
    stopped = true;
    if (owner.saveFrontmatter !== wrapped) return;
    if (own) owner.saveFrontmatter = original;
    else delete (owner as Partial<typeof owner>).saveFrontmatter;
  };
}
