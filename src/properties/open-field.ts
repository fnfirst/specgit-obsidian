import type { Plugin } from "obsidian";
import { Budget, diffTokens } from "../disk/diff";
import { watchWindows } from "../windows";
import { mergeTyped, typedInto, words } from "./merge-words";
import { type DateWidget, type Field, fieldOf, isEditor, isRow, isSidePane, type ListWidget, type NoteView, type OpenEntry, type PropertiesEditor, type PropertyRow } from "./shapes";
import type { Values } from "./merge-values";
import { openNoteOf, saveKeepingBoth, toldByNote, valuesIn } from "./side-pane";

interface Hook {
  latest: Record<string, unknown> | null;
  base: Values | null;
  refreshing: boolean;
  leftover: (() => void) | null;
  restore(): void;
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

function muted<Target extends object, Key extends keyof Target>(target: Target, key: Key, value: Target[Key], run: () => void): void {
  const own = Object.prototype.hasOwnProperty.call(target, key);
  const before = target[key];
  target[key] = value;
  try {
    run();
  } finally {
    if (own) target[key] = before;
    else delete target[key];
  }
}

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
      const confirm = hook.leftover ? null : list.changeCallback;
      if (!confirm) return;
      list.changeCallback = (values) => {
        list.changeCallback = confirm;
        hook.leftover = null;
        const now = listOf(row.entry.value);
        const written = String(values[at]);
        const merged = now.includes(old) ? now.map((item) => (item === old ? written : item)) : [...now, written];
        list.values = merged;
        list.renderValues();
        confirm([...merged]);
      };
      hook.leftover = () => {
        list.changeCallback = confirm;
        widget.setValue([...listOf(row.entry.value)]);
      };
      return;
    }
    const pill = list.elements.includes(focused) ? (focused.textContent ?? "") : null;
    widget.setValue([...latest]);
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

  const sync = (editor: PropertiesEditor, hook: Hook, original: PropertiesEditor["synchronize"], given: Record<string, unknown> | null): void => {
    const note = noteOf(editor);
    const told = hook.refreshing || toldByNote(editor, note, given);
    const values = told && given !== null && isSidePane(editor.owner) && note?.dirty ? (valuesIn(note) ?? given) : given;
    hook.latest = values;
    if (told) hook.base = values === null ? null : copied(values);
    const open = linkedNote(editor) ? openIn(editor) : null;
    if (!open || (open.field.kind === "text" && open.field.widget._saving)) return original.call(editor, values);
    const { row, field, focused } = open;
    const typed = typedIn(open);
    if (typed && values === null) return;
    const gone = typed && values !== null && !Object.prototype.hasOwnProperty.call(values, row.entry.key);
    const next = gone ? withKept(editor, values, row.entry) : values;
    if (gone) hook.leftover = () => withoutCommits(editor, field, () => original.call(editor, hook.latest));
    const caret = caretIn(focused);
    withoutCommits(editor, field, () => original.call(editor, next));
    if (!editor.rendered.includes(row) || row.rendered !== field.widget) return;
    if (next && Object.prototype.hasOwnProperty.call(next, row.entry.key)) row.entry.value = next[row.entry.key];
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
    const restoreSave = saveKeepingBoth(editor, () => noteOf(editor), () => hook.base);
    const hook: Hook = {
      latest: null,
      base: valuesOf(editor),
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
        const leftover = hook.leftover;
        if (!leftover || openIn(editor)) return;
        hook.leftover = null;
        muted(editor, "save", () => undefined, leftover);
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
