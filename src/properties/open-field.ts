import type { Plugin } from "obsidian";
import { Budget, diffTokens } from "../disk/diff";
import { watchWindows } from "../windows";
import { mergeTyped, typedInto, words } from "./merge-words";
import { type DateWidget, type Field, fieldOf, isEditor, isRow, isSidePane, type ListWidget, type NoteView, type OpenEntry, type PropertiesEditor, type PropertyRow } from "./shapes";
import { findRenamedKey, type Values } from "./merge-values";
import { muted, openNoteOf, type RenameTrack, saveKeepingBoth, toldByNote, valuesIn } from "./side-pane";

interface Hook {
  latest: Record<string, unknown> | null;
  base: Values | null;
  renames: Map<string, RenameTrack>;
  ghostRow: PropertyRow | null;
  listWrapped: boolean;
  resetList: (() => void) | null;
  refreshing: boolean;
  leftover: (() => void) | null;
  restore(): void;
}

interface CapturedDraft {
  kind: Field["kind"];
  text: string;
  caret: Caret | null;
  last?: { text: string; at: number };
}

interface Open {
  row: PropertyRow;
  field: Field;
  focused: HTMLElement;
}

interface Caret {
  anchor: number;
  focus: number;
}

const textOf = (value: unknown): string | null => {
  if (value === null || value === undefined) return "";
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : null;
};

const listOf = (value: unknown): string[] => {
  if (value === null || value === undefined || value === "") return [];
  return (Array.isArray(value) ? value : [value]).filter((item) => item !== null && item !== undefined).map(String);
};

function withoutCommits(editor: PropertiesEditor, field: Field, run: () => void): void {
  muted(editor, "save", () => undefined, () => {
    if (field.kind === "text") muted(field.widget, "_saving", true, run);
    else if (field.kind === "date") muted(field.widget, "dirty", false, run);
    else if (field.kind === "list") muted(field.widget.multiselect, "addElement", () => false, run);
    else run();
  });
}

function caretIn(element: HTMLElement): Caret | null {
  const selection = element.ownerDocument.getSelection();
  const { anchorNode, focusNode } = selection ?? {};
  if (!selection || !anchorNode || !focusNode || !element.contains(anchorNode) || !element.contains(focusNode)) return null;
  const offset = (node: Node, at: number): number => {
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    range.setEnd(node, at);
    return range.toString().length;
  };
  return { anchor: offset(anchorNode, selection.anchorOffset), focus: offset(focusNode, selection.focusOffset) };
}

function placeCaret(element: HTMLElement, caret: Caret): void {
  const selection = element.ownerDocument.getSelection();
  const walker = element.ownerDocument.createTreeWalker(element, 4);
  const at = (offset: number): [Node, number] => {
    walker.currentNode = element;
    let left = offset;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.nodeValue?.length ?? 0;
      if (left <= length) return [node, left];
      left -= length;
    }
    return [element, element.childNodes.length];
  };
  selection?.setBaseAndExtent(...at(caret.anchor), ...at(caret.focus));
}

function carried(before: string, after: string, offset: number): number {
  const [from, to] = [words(before), words(after)];
  const lengthOf = (tokens: readonly string[], start: number, end: number): number => tokens.slice(start, end).join("").length;
  let shift = 0;
  for (const hunk of diffTokens(from, to, new Budget(100))) {
    const start = lengthOf(from, 0, hunk.aFrom);
    const end = start + lengthOf(from, hunk.aFrom, hunk.aTo);
    if (offset <= start) break;
    const written = to.slice(hunk.bFrom, hunk.bTo).join("");
    if (offset < end) {
      const old = from.slice(hunk.aFrom, hunk.aTo).join("");
      let same = 0;
      while (same < offset - start && old[same] === written[same]) same++;
      return start + shift + (same === offset - start ? same : written.length);
    }
    shift += written.length - (end - start);
  }
  return offset + shift;
}

function rewrite(input: HTMLElement, text: string, moved?: (at: number) => number): void {
  const before = input.textContent ?? "";
  if (before === text) return;
  const caret = caretIn(input);
  const only = input.childNodes.length === 1 && input.firstChild?.nodeType === 3 ? input.firstChild : null;
  if (only && text !== "") only.nodeValue = text;
  else input.textContent = text;
  const to = moved ?? ((at: number): number => carried(before, text, at));
  if (caret) placeCaret(input, { anchor: to(caret.anchor), focus: to(caret.focus) });
}

const editingEntry = ({ field, focused }: Open): boolean => field.kind === "list" && focused !== field.widget.multiselect.inputEl && focused.classList.contains("multi-select-input");

export function keepOpenPropertiesCurrent(plugin: Plugin, linked: (path: string) => boolean): void {
  const hooks = new Map<PropertiesEditor, Hook>();
  const numbers = new WeakMap<object, string>();
  const lastTyped = new WeakMap<object, { text: string; at: number }>();
  let composing: Node | null = null;
  let refocusing = false;

  const linkedNote = (editor: PropertiesEditor): boolean => {
    const path = editor.owner.getFile()?.path;
    return typeof path === "string" && linked(path);
  };

  const noteOf = (editor: PropertiesEditor): NoteView | null => (linkedNote(editor) ? openNoteOf(plugin.app, editor) : null);

  const copied = (values: Values): Values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Array.isArray(value) ? Array.from<unknown>(value) : value]));

  const valuesOf = (editor: PropertiesEditor): Values => copied(Object.fromEntries(editor.properties.filter(({ key }) => key !== "").map(({ key, value }) => [key, value])));

  const openIn = (editor: PropertiesEditor): Open | null => {
    const focused = editor.containerEl.ownerDocument.activeElement as HTMLElement | null;
    if (!focused) return null;
    const row = editor.rendered.find((one): one is PropertyRow => isRow(one) && one.valueEl.contains(focused));
    const field = row ? fieldOf(row.rendered) : null;
    return row && field ? { row, field, focused } : null;
  };

  const typedIn = ({ field, focused }: Open): boolean => {
    if (field.kind === "text") return field.widget.inputEl.textContent !== field.widget.value;
    if (field.kind === "number") return field.widget.inputEl.validity.badInput || field.widget.inputEl.value !== (numbers.get(field.widget) ?? field.widget.inputEl.value);
    if (field.kind === "date") return field.widget.dirty || field.widget.inputEl.validity.badInput;
    if (field.kind === "list") return (focused.classList.contains("multi-select-input") && (focused.textContent ?? "") !== "") || (field.widget.multiselect.inputEl.textContent ?? "") !== "";
    return false;
  };

  const holds = (field: Field, value: unknown): boolean => {
    if (value === null || value === undefined || field.kind === "list") return true;
    if (field.kind === "number") return typeof value === "number";
    if (field.kind === "checkbox") return typeof value === "boolean";
    return typeof value === "string";
  };

  const showDate = (widget: DateWidget, value: unknown, typed: boolean): void => {
    const text = textOf(value) ?? "";
    widget.parse(text);
    const shown = text === "" ? "" : widget.format(widget.date);
    if (!typed) return widget.setValue(shown);
    widget.value = shown;
    widget.parse(widget.inputEl.value);
  };

  const showList = (editor: PropertiesEditor, hook: Hook, open: Open, widget: ListWidget): void => {
    const { row, focused } = open;
    const list = widget.multiselect;
    const value = row.entry.value;
    const latest = listOf(value);
    if (latest.length === list.values.length && latest.every((item, at) => item === String(list.values[at]))) return;
    if (editingEntry(open)) {
      const at = Array.from(list.rootEl.children).indexOf(focused);
      const old = String(list.values[at]);
      const confirm = hook.listWrapped ? null : list.changeCallback;
      if (!confirm) return;
      hook.listWrapped = true;
      const resetList = () => {
        hook.listWrapped = false;
        hook.resetList = null;
        list.changeCallback = confirm;
        widget.setValue([...listOf(row.entry.value)]);
      };
      hook.resetList = resetList;
      list.changeCallback = (values) => {
        hook.listWrapped = false;
        hook.resetList = null;
        list.changeCallback = confirm;
        if (hook.leftover === resetList) {
          hook.leftover = null;
          hook.ghostRow = null;
        }
        const now = listOf(row.entry.value);
        const written = String(values[at]);
        const merged = now.includes(old) ? now.map((item) => (item === old ? written : item)) : [...now, written];
        const track = hook.renames.get(row.entry.key);
        if (track) track.base = [...now];
        list.values = merged;
        list.renderValues();
        confirm([...merged]);
      };
      if (!hook.leftover) {
        hook.ghostRow = row;
        hook.leftover = resetList;
      }
      return;
    }
    const pill = list.elements.includes(focused) ? (focused.textContent ?? "") : null;
    widget.setValue([...latest]);
    const track = hook.renames.get(row.entry.key);
    if (track) track.base = [...latest];
    row.entry.value = value;
    if (pill !== null) (list.elements.find((one) => one.textContent === pill) ?? list.inputEl).focus();
  };

  const show = (editor: PropertiesEditor, hook: Hook, open: Open, typed: boolean): void => {
    const { row, field } = open;
    const value = row.entry.value;
    if (composing && row.valueEl.contains(composing)) return;
    muted(editor, "save", () => undefined, () => {
      if (!holds(field, value)) {
        if (typed || typeof row.typeInfo?.inferred?.type !== "string") return;
        withoutCommits(editor, field, () => row.renderProperty(row.entry, true));
        const drawn = row.rendered as { onFocus?: () => void };
        drawn.onFocus?.();
      } else if (field.kind === "text") {
        const theirs = textOf(value);
        const { widget } = field;
        if (theirs === null || theirs === widget.value) return;
        const mine = widget.inputEl.textContent ?? "";
        const at = caretIn(widget.inputEl);
        const last = lastTyped.get(widget);
        const typed = typedInto(widget.value, mine, theirs, at?.focus, last?.text === widget.value ? last.at : undefined);
        if (typed) lastTyped.set(widget, { text: theirs, at: typed.went });
        const text = typed?.text ?? mergeTyped(widget.value, mine, theirs);
        widget.value = theirs;
        const track = hook.renames.get(row.entry.key);
        if (track) track.base = theirs;
        rewrite(widget.inputEl, text, typed?.moved);
      } else if (field.kind === "number") {
        const theirs = textOf(value) ?? "";
        const input = field.widget.inputEl;
        if (theirs === numbers.get(field.widget) || input.validity.badInput) return;
        const mine = input.value;
        input.value = theirs;
        input.dispatchEvent(new (input.ownerDocument.defaultView ?? window).FocusEvent("blur"));
        if (typed) input.value = mine;
        numbers.set(field.widget, theirs);
        row.entry.value = value;
      } else if (field.kind === "date") showDate(field.widget, value, typed);
      else if (field.kind === "checkbox") field.widget.setValue(value ?? null);
      else showList(editor, hook, open, field.widget);
    });
  };

  const withKept = (editor: PropertiesEditor, values: Record<string, unknown>, kept: OpenEntry): Record<string, unknown> => {
    const entries = Object.entries(values);
    const at = editor.properties.findIndex((property) => property.key === kept.key);
    entries.splice(at < 0 ? entries.length : at, 0, [kept.key, kept.value]);
    return Object.fromEntries(entries);
  };

  const captureDraft = ({ field, focused }: Open): CapturedDraft | null => {
    const caret = caretIn(focused);
    if (field.kind === "text") return { kind: "text", text: field.widget.inputEl.textContent ?? "", caret, last: lastTyped.get(field.widget) };
    if (field.kind === "number") return { kind: "number", text: field.widget.inputEl.value, caret: null };
    if (field.kind === "date") return { kind: "date", text: field.widget.inputEl.value, caret: null };
    if (field.kind === "list") return { kind: "list", text: field.widget.multiselect.inputEl.textContent ?? "", caret };
    return null;
  };

  const restoreDraft = (field: Field, saved: CapturedDraft): boolean => {
    if (field.kind !== saved.kind) return false;
    let target: HTMLElement | null = null;
    if (field.kind === "text") {
      field.widget.inputEl.textContent = saved.text;
      if (saved.last) lastTyped.set(field.widget, saved.last);
      target = field.widget.inputEl;
    } else if (field.kind === "number") {
      numbers.set(field.widget, field.widget.inputEl.value);
      field.widget.inputEl.value = saved.text;
      target = field.widget.inputEl;
    } else if (field.kind === "date") {
      field.widget.inputEl.value = saved.text;
      field.widget.parse(saved.text);
      field.widget.dirty = true;
      target = field.widget.inputEl;
    } else if (field.kind === "list") {
      field.widget.multiselect.inputEl.textContent = saved.text;
      target = field.widget.multiselect.inputEl;
    }
    if (!target || !target.isConnected) return false;
    refocusing = true;
    target.focus();
    if (saved.caret) placeCaret(target, saved.caret);
    refocusing = false;
    return true;
  };

  const copyValue = (value: unknown): unknown => (Array.isArray(value) ? Array.from<unknown>(value) : value);

  const runLeftover = (editor: PropertiesEditor, hook: Hook): void => {
    const leftover = hook.leftover;
    if (!leftover) return;
    hook.leftover = null;
    hook.ghostRow = null;
    const nowOpen = openIn(editor);
    const caret = nowOpen ? caretIn(nowOpen.focused) : null;
    muted(editor, "save", () => undefined, leftover);
    if (nowOpen && nowOpen.focused.isConnected && nowOpen.focused.ownerDocument.activeElement !== nowOpen.focused) {
      refocusing = true;
      nowOpen.focused.focus();
      if (caret) placeCaret(nowOpen.focused, caret);
      refocusing = false;
    }
  };

  const syncPreservingSavingText = (editor: PropertiesEditor, original: PropertiesEditor["synchronize"], values: Record<string, unknown> | null): void => {
    if (values === null) return original.call(editor, values);
    const saving = new Map<string, unknown>();
    for (const one of editor.rendered) {
      if (!isRow(one)) continue;
      const f = fieldOf(one.rendered);
      if (f?.kind === "text" && f.widget._saving && Object.prototype.hasOwnProperty.call(values, one.entry.key) && typeof values[one.entry.key] === "string") {
        saving.set(one.entry.key, values[one.entry.key]);
      }
    }
    if (saving.size === 0) return original.call(editor, values);
    const shielded: Record<string, unknown> = { ...values };
    for (const one of editor.rendered) {
      if (isRow(one) && saving.has(one.entry.key)) shielded[one.entry.key] = one.entry.value;
    }
    original.call(editor, shielded);
    for (const one of editor.rendered) {
      if (isRow(one) && saving.has(one.entry.key)) one.entry.value = saving.get(one.entry.key);
    }
  };

  const sync = (editor: PropertiesEditor, hook: Hook, original: PropertiesEditor["synchronize"], given: Record<string, unknown> | null): void => {
    const prevBase = hook.base ?? valuesOf(editor);
    const note = noteOf(editor);
    const told = hook.refreshing || toldByNote(editor, note, given);
    const values = told && given !== null && isSidePane(editor.owner) && note?.dirty ? (valuesIn(note) ?? given) : given;
    hook.latest = values;
    if (told) hook.base = values === null ? null : copied(values);
    const open = linkedNote(editor) ? openIn(editor) : null;
    if (!open || (open.field.kind === "text" && open.field.widget._saving)) return syncPreservingSavingText(editor, original, values);
    const { row, field, focused } = open;
    const typed = typedIn(open);
    if (typed && values === null) return;
    const gone = (typed || hook.renames.has(row.entry.key)) && values !== null && !Object.prototype.hasOwnProperty.call(values, row.entry.key);
    const existing = gone ? hook.renames.get(row.entry.key) : undefined;
    let track: RenameTrack | null = null;
    if (gone && values !== null) {
      if (existing) {
        if (Object.prototype.hasOwnProperty.call(values, existing.to)) {
          track = existing;
        } else {
          const { [row.entry.key]: _old, ...baseWithoutOld } = prevBase;
          const chained = findRenamedKey({ ...baseWithoutOld, [existing.to]: existing.base }, values, existing.to);
          track = chained !== null ? { to: chained, base: existing.base } : null;
        }
      } else {
        const renamedTo = findRenamedKey(prevBase, values, row.entry.key);
        if (renamedTo !== null) track = { to: renamedTo, base: copyValue(prevBase[row.entry.key]) };
      }
    }
    const armGhost = (targetRow: PropertyRow, targetField: Field, activeTrack: RenameTrack | null): void => {
      if (activeTrack) hook.renames.set(targetRow.entry.key, activeTrack);
      else hook.renames.delete(targetRow.entry.key);
      hook.ghostRow = targetRow;
      hook.leftover = () => {
        hook.renames.delete(targetRow.entry.key);
        hook.ghostRow = null;
        hook.resetList?.();
        withoutCommits(editor, targetField, () => original.call(editor, hook.latest));
      };
    };
    if (!existing && track !== null && values !== null && !(composing && row.valueEl.contains(composing)) && !editingEntry(open)) {
      const saved = captureDraft(open);
      if (saved) {
        const kept = withKept(editor, values, row.entry);
        withoutCommits(editor, field, () => original.call(editor, values));
        const movedRow = editor.rendered.find((one): one is PropertyRow => isRow(one) && one.entry.key === track.to);
        const movedField = movedRow ? fieldOf(movedRow.rendered) : null;
        if (movedRow && movedField && restoreDraft(movedField, saved)) return;
        withoutCommits(editor, field, () => original.call(editor, kept));
        const keptRow = editor.rendered.find((one): one is PropertyRow => isRow(one) && one.entry.key === row.entry.key);
        const keptField = keptRow ? fieldOf(keptRow.rendered) : null;
        if (keptRow && keptField) {
          restoreDraft(keptField, saved);
          armGhost(keptRow, keptField, track);
        }
        return;
      }
    }
    const next = gone ? withKept(editor, values, row.entry) : values;
    if (gone) armGhost(row, field, track);
    else {
      hook.renames.delete(row.entry.key);
      if (!hook.listWrapped && hook.ghostRow === row) {
        hook.leftover = null;
        hook.ghostRow = null;
      }
    }
    const caret = caretIn(focused);
    withoutCommits(editor, field, () => original.call(editor, next));
    if (!editor.rendered.includes(row) || row.rendered !== field.widget) return;
    if (track && values !== null && Object.prototype.hasOwnProperty.call(values, track.to)) row.entry.value = values[track.to];
    else if (next && Object.prototype.hasOwnProperty.call(next, row.entry.key)) row.entry.value = next[row.entry.key];
    if (focused.isConnected && focused.ownerDocument.activeElement !== focused) {
      refocusing = true;
      focused.focus();
      if (caret) placeCaret(focused, caret);
      refocusing = false;
    }
    if (next) show(editor, hook, open, typed);
  };

  const hookFor = (editor: PropertiesEditor): Hook => {
    const known = hooks.get(editor);
    if (known) return known;
    const own = Object.prototype.hasOwnProperty.call(editor, "synchronize");
    const original: PropertiesEditor["synchronize"] = Reflect.get(editor, "synchronize");
    let stopped = false;
    const wrapped = (values: Record<string, unknown> | null): void => (stopped ? original.call(editor, values) : sync(editor, hook, original, values));
    const renames = new Map<string, RenameTrack>();
    const stillOpen = (key: string): boolean => {
      const active = openIn(editor);
      return active?.row.entry.key === key && !(active.field.kind === "text" && active.field.widget._saving);
    };
    const restoreSave = saveKeepingBoth(
      editor,
      () => noteOf(editor),
      () => hook.base,
      () => hook.renames,
      stillOpen,
      (kept) => {
        hook.refreshing = true;
        try {
          muted(editor, "save", () => undefined, () => editor.synchronize(copied(kept)));
        } finally {
          hook.refreshing = false;
        }
      },
    );
    const hook: Hook = {
      latest: null,
      base: valuesOf(editor),
      renames,
      ghostRow: null,
      listWrapped: false,
      resetList: null,
      refreshing: false,
      leftover: null,
      restore: () => {
        stopped = true;
        restoreSave();
        if (editor.synchronize !== wrapped) return;
        if (own) editor.synchronize = original;
        else delete (editor as Partial<PropertiesEditor>).synchronize;
      },
    };
    editor.synchronize = wrapped;
    hooks.set(editor, hook);
    return hook;
  };

  const editorAt = (target: Node): PropertiesEditor | null => {
    let found: PropertiesEditor | null = null;
    plugin.app.workspace.iterateAllLeaves(({ view }) => {
      const editor = (view as { metadataEditor?: unknown }).metadataEditor;
      if (!found && isEditor(editor) && editor.containerEl.contains(target)) found = editor;
    });
    return found;
  };

  const focusIn = (event: Event): void => {
    const target = event.target as Node | null;
    if (refocusing || !target) return;
    for (const [editor, hook] of [...hooks]) {
      if (editor.containerEl.isConnected) continue;
      hook.restore();
      hooks.delete(editor);
    }
    const editor = editorAt(target);
    if (!editor || !linkedNote(editor)) return;
    const hook = hookFor(editor);
    if (hook.leftover && (!hook.ghostRow || !hook.ghostRow.valueEl.contains(target))) runLeftover(editor, hook);
    if (isSidePane(editor.owner) && noteOf(editor)?.dirty) {
      hook.refreshing = true;
      try {
        editor.synchronize(valuesOf(editor));
      } finally {
        hook.refreshing = false;
      }
    }
    const open = openIn(editor);
    const from = (event as FocusEvent).relatedTarget as Node | null;
    if (open?.field.kind === "number" && !(from && open.row.valueEl.contains(from))) numbers.set(open.field.widget, open.field.widget.inputEl.value);
  };

  const focusOut = (event: Event): void => {
    const target = event.target as Node | null;
    if (refocusing || !target) return;
    for (const [editor, hook] of hooks) {
      if (!hook.leftover || !editor.containerEl.contains(target)) continue;
      queueMicrotask(() => {
        if (!hook.leftover) return;
        const nowOpen = openIn(editor);
        if (nowOpen && hook.ghostRow && nowOpen.row === hook.ghostRow) return;
        runLeftover(editor, hook);
      });
    }
  };

  const composed = (event: Event): void => {
    composing = null;
    const target = event.target as Node | null;
    if (!target) return;
    for (const [editor, hook] of hooks) {
      const open = editor.containerEl.contains(target) && linkedNote(editor) ? openIn(editor) : null;
      if (open) show(editor, hook, open, typedIn(open));
    }
  };

  if (typeof plugin.app.workspace.iterateAllLeaves !== "function") return;
  watchWindows(plugin, (win, on) => {
    on(win.document, "focusin", focusIn, { capture: true });
    on(win.document, "focusout", focusOut, { capture: true });
    on(win.document, "compositionstart", (event) => (composing = event.target as Node | null), { capture: true });
    on(win.document, "compositionend", composed, { capture: true });
  });
  plugin.register(() => {
    for (const hook of hooks.values()) hook.restore();
    hooks.clear();
  });
}
