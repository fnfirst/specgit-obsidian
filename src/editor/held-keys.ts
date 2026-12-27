import type { ChangeSet, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export const REDRAW_MS = 1000;

const COMPOSING_MS = 15_000;

const pipes = (text: string): number => text.replace(/\\./g, "").split("|").length;

const DROPPED = /^(?:Enter|Tab|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right))$/;

const TABLE_LINE = /^[ \t>]*\|/;

function lastPipeIn(text: string): number {
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "|") last = i;
  }
  return last;
}

export function redraws(doc: Text, changes: ChangeSet, at: number): boolean {
  let [first, last] = [doc.lineAt(at).number, doc.lineAt(at).number];
  while (first > 1 && TABLE_LINE.test(doc.line(first - 1).text)) first--;
  while (last < doc.lines && TABLE_LINE.test(doc.line(last + 1).text)) last++;
  const [from, to] = [doc.line(first).from, doc.line(last).to];
  let found = false;
  changes.iterChanges((a, b, _fromB, _toB, inserted) => {
    const [gone, come] = [doc.sliceString(a, b), inserted.toString()];
    if (a > to || b < from) return;
    if (gone.includes("\n") || come.includes("\n") || pipes(gone) !== pipes(come)) {
      found = true;
      return;
    }
    const line = doc.lineAt(a);
    const bar = lastPipeIn(line.text);
    if (bar >= 0 && a > line.from + bar) found = true;
  });
  return found;
}

export interface Keys {
  readonly field: HTMLTextAreaElement;
  quiet: boolean;
  readonly composing: boolean;
  retry: (late: boolean) => void;
  extend(): void;
  attempt(settle: () => boolean, own: () => EditorView | null, lead: (editor: EditorView) => string): boolean;
  flush(): void;
  drop(): void;
}

const holding = new WeakMap<EditorView, Keys>();

export const heldKeys = (view: EditorView): Keys | null => holding.get(view) ?? null;

export function holdKeys(view: EditorView, write: (text: string) => void, left: () => void, keepWaiting?: () => boolean): Keys {
  const already = holding.get(view);
  if (already) {
    already.quiet = true;
    return already;
  }
  const doc = view.dom.ownerDocument;
  const win = doc.defaultView ?? window;
  const field = doc.body.createEl("textarea", { cls: "specgit-held-keys", attr: { "aria-hidden": "true", autocapitalize: "off", tabindex: "-1" } });
  let [composing, ended, done] = [false, false, false];

  const opened = (element: Element | null): EditorView | null => {
    const cell = element && view.dom.contains(element) ? element.closest("td, th") : null;
    const dom = cell?.querySelector<HTMLElement>(".cm-editor");
    return dom ? EditorView.findFromDOM(dom) : null;
  };
  const refocus = (): void => field.focus({ preventScroll: true });

  const finish = (): string => {
    if (done) return "";
    done = true;
    holding.delete(view);
    win.clearTimeout(timer);
    doc.removeEventListener("pointerdown", pressed, true);
    const text = field.value;
    field.remove();
    return text;
  };
  const into = (editor: EditorView, lead: string): void => {
    if (done) return;
    editor.focus();
    const caught = finish();
    const text = lead + caught;
    if (text === "") return;
    queueMicrotask(() => {
      if (editor.dom.isConnected) {
        const { from, to } = editor.state.selection.main;
        editor.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.type" });
      } else if (caught !== "") {
        write(caught);
      }
    });
  };
  const until = Date.now() + COMPOSING_MS;
  const extend = (): void => {
    if (done || Date.now() >= until) return;
    win.clearTimeout(timer);
    timer = win.setTimeout(end, REDRAW_MS);
  };
  const keys: Keys = {
    field,
    quiet: true,
    retry: () => {},
    get composing() {
      return composing;
    },
    extend,
    attempt(settle, own, lead) {
      if (done) return settle();
      if (composing) return false;
      const was = keys.quiet;
      keys.quiet = true;
      const held = doc.activeElement === field;
      const settled = settle();
      const editor = settled ? (opened(doc.activeElement) ?? (held && (doc.activeElement === field || doc.activeElement === doc.body) ? own() : null)) : null;
      if (editor) into(editor, lead(editor));
      else if (held && doc.activeElement === doc.body) refocus();
      keys.quiet = was;
      return settled;
    },
    flush() {
      const text = finish();
      if (text !== "") write(text);
    },
    drop() {
      finish();
    },
  };
  const gaveUp = (): void => {
    left();
    keys.flush();
  };
  const pressed = (): void => {
    if (!keys.quiet) gaveUp();
  };

  field.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.isComposing || !DROPPED.test(event.key)) return;
    ended = true;
    event.preventDefault();
    event.stopPropagation();
  });
  field.addEventListener("beforeinput", (event) => {
    const broken = event.inputType === "insertLineBreak" || event.inputType === "insertParagraph" || /[\r\n]/.test(event.data ?? "");
    if (ended || broken) event.preventDefault();
  });
  field.addEventListener("input", () => {
    if (keepWaiting?.()) extend();
  });
  field.addEventListener("paste", (event) => {
    if (ended || /[\r\n]/.test(event.clipboardData?.getData("text/plain") ?? "")) event.preventDefault();
  });
  field.addEventListener("compositionstart", () => {
    composing = true;
  });
  field.addEventListener("compositionend", () => {
    composing = false;
    keys.retry(false);
  });
  field.addEventListener("focusout", (event) => {
    const to = event.relatedTarget as Node | null;
    if (keys.quiet) return;
    if (to && view.dom.contains(to)) keys.retry(false);
    else gaveUp();
  });

  const end = (): void => {
    if (composing && Date.now() < until) return void (timer = win.setTimeout(end, REDRAW_MS));
    composing = false;
    keys.retry(true);
    if (done) return;
    keys.quiet = true;
    field.blur();
    keys.flush();
  };
  let timer = win.setTimeout(end, REDRAW_MS);
  doc.addEventListener("pointerdown", pressed, true);
  holding.set(view, keys);
  field.focus({ preventScroll: true });
  return keys;
}
