import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { popLastCodePoint } from "../changes/title-rescue";
import { toLf } from "../disk/line-endings";
import { ROOM_CHANGE } from "./binding";
import { canRefocusView } from "./note-editor-helpers";

const COMPOSING_MS = 15_000;
const SKIP_BEFORE_INPUT_MS = 16;

type BufferedOp =
  | { kind: "insert"; text: string }
  | { kind: "backspace" }
  | { kind: "delete" };

type SkipBeforeInput = {
  kind: "insertText" | "insertLineBreak" | "deleteContentBackward" | "deleteContentForward";
  data?: string;
  at: number;
} | null;

interface PlannedBufferEdit {
  from: number;
  to: number;
  insert: string;
  anchor: number;
  localAfter: string;
}

function prevCodePointStart(doc: Text, pos: number): number {
  if (pos <= 0) return 0;
  if (pos >= 2) {
    const pair = doc.sliceString(pos - 2, pos);
    const high = pair.charCodeAt(0);
    const low = pair.charCodeAt(1);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return pos - 2;
  }
  return pos - 1;
}

function nextCodePointEnd(doc: Text, pos: number): number {
  if (pos >= doc.length) return doc.length;
  if (pos + 2 <= doc.length) {
    const pair = doc.sliceString(pos, pos + 2);
    const high = pair.charCodeAt(0);
    const low = pair.charCodeAt(1);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return pos + 2;
  }
  return pos + 1;
}

function planBufferedEdit(
  doc: Text,
  from: number,
  to: number,
  ops: readonly BufferedOp[],
): { from: number; to: number; insert: string; anchor: number } | null {
  let editFrom = from;
  let editTo = to;
  let hasSelection = from < to;
  let buf = "";
  for (const op of ops) {
    if (op.kind === "insert") {
      buf += op.text;
      hasSelection = false;
    } else if (op.kind === "backspace") {
      if (buf.length > 0) {
        buf = popLastCodePoint(buf);
      } else if (hasSelection) {
        hasSelection = false;
      } else if (editFrom > 0) {
        editFrom = prevCodePointStart(doc, editFrom);
      }
    } else if (hasSelection) {
      hasSelection = false;
    } else if (editTo < doc.length) {
      editTo = nextCodePointEnd(doc, editTo);
    }
  }
  if (editFrom === editTo && buf === "") return null;
  return { from: editFrom, to: editTo, insert: buf, anchor: editFrom + buf.length };
}

function asElement(target: EventTarget | null): Element | null {
  return target !== null && (target as { nodeType?: number }).nodeType === 1 ? (target as Element) : null;
}

interface JoiningBufferHost {
  hasPressClaim(): boolean;
  holdsPressClaim(element: Element | null): boolean;
  onBufferedEdit(): void;
}

export class JoiningBuffer {
  private readonly ops: BufferedOp[] = [];
  private active = false;
  private armed = false;
  private composing = false;
  private field: HTMLTextAreaElement | null = null;
  private stopField: (() => void) | null = null;
  private pendingViewFlush: (() => void) | null = null;
  private pendingComposed: (() => void) | null = null;
  private composeTimer: number | null = null;
  private skipBeforeInput: SkipBeforeInput = null;
  private stopDoc: (() => void) | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly host: JoiningBufferHost,
  ) {}

  get hasPending(): boolean {
    return this.ops.length > 0 || (this.field !== null && this.field.value !== "");
  }

  get isBuffering(): boolean {
    return this.active && this.armed;
  }

  get isComposing(): boolean {
    return this.composing;
  }

  start(wasFocused: boolean): void {
    this.pendingViewFlush = null;
    if (this.field !== null) this.attachFieldInput(this.field);
    const shouldArm = wasFocused || this.isFieldFocused() || this.isViewFocused() || this.host.hasPressClaim();
    if (this.active) {
      if (shouldArm) this.armed = true;
      return;
    }
    this.active = true;
    if (!this.composing) this.pendingComposed = null;
    this.armed = shouldArm;
    this.attachDocListeners();
  }

  private attachFieldInput(field: HTMLTextAreaElement): void {
    this.detachFieldListeners();
    const onInput = (event: Event): void => {
      if (this.composing || (event as InputEvent).isComposing) return;
      if (this.drainFieldValue()) this.host.onBufferedEdit();
    };
    const onBlur = (): void => {
      if (!this.composing) return;
      this.finishComposition("", false);
    };
    field.addEventListener("input", onInput);
    field.addEventListener("blur", onBlur);
    this.stopField = () => {
      field.removeEventListener("input", onInput);
      field.removeEventListener("blur", onBlur);
    };
  }

  private finishComposition(eventData: string, refocus: boolean): void {
    this.composing = false;
    this.clearComposeTimer();
    const doc = this.view.dom.ownerDocument;
    const fromField = this.field !== null && this.field.value !== "" ? this.field.value : "";
    if (this.field !== null) this.field.value = "";
    const composed = fromField !== "" ? fromField : eventData;
    if (composed !== "") {
      this.appendInsert(toLf(composed));
      this.host.onBufferedEdit();
    }
    const viewFlush = this.pendingViewFlush;
    const onComposed = this.pendingComposed;
    this.pendingViewFlush = null;
    this.pendingComposed = null;
    if (viewFlush || onComposed) {
      const wasInField = this.field !== null && doc.activeElement === this.field;
      this.removeField();
      if (refocus && wasInField && canRefocusView(this.view)) this.view.focus();
      if (viewFlush) viewFlush();
      if (onComposed) onComposed();
    }
  }

  ensureField(): void {
    if (!this.active || !this.armed || this.field !== null) return;
    const doc = this.view.dom.ownerDocument;
    if (!this.view.dom.isConnected || !canRefocusView(this.view)) return;
    if (doc.querySelector(".modal-container, .prompt, .menu") !== null) return;
    const active = doc.activeElement;
    const inBody = (active !== null && this.view.contentDOM.contains(active)) || (this.view.hasFocus && (active === null || active === doc.body));
    if (!inBody) return;
    const field = doc.body.createEl("textarea", {
      cls: "specgit-held-keys",
      attr: { "aria-hidden": "true", autocapitalize: "off", tabindex: "-1" },
    });
    this.attachFieldInput(field);
    this.field = field;
    field.focus({ preventScroll: true });
  }

  isFieldFocused(): boolean {
    return this.field !== null && this.view.dom.ownerDocument.activeElement === this.field;
  }

  releaseFieldForRefocus(): boolean {
    if (this.composing || this.field === null) return false;
    const doc = this.view.dom.ownerDocument;
    const wasInField = doc.activeElement === this.field;
    this.removeField();
    return wasInField;
  }

  planOnCurrentView(): PlannedBufferEdit | null {
    if (!this.composing) this.drainFieldValue();
    if (this.ops.length === 0 || !this.view.dom.isConnected) return null;
    const sel = this.view.state.selection.main;
    const edit = planBufferedEdit(this.view.state.doc, sel.from, sel.to, this.ops);
    if (edit === null) return null;
    const doc = this.view.state.doc;
    return { ...edit, localAfter: doc.sliceString(0, edit.from) + edit.insert + doc.sliceString(edit.to) };
  }

  planComposingProbe(): PlannedBufferEdit | null {
    if (!this.composing || !this.view.dom.isConnected) return null;
    const sel = this.view.state.selection.main;
    const probeOps: BufferedOp[] = [...this.ops, { kind: "insert", text: "\uFFFC" }];
    const edit = planBufferedEdit(this.view.state.doc, sel.from, sel.to, probeOps);
    if (edit === null) return null;
    const doc = this.view.state.doc;
    return { ...edit, localAfter: doc.sliceString(0, edit.from) + edit.insert + doc.sliceString(edit.to) };
  }

  deferUntilComposed(run: () => void): void {
    if (!this.composing) {
      run();
      return;
    }
    this.pendingComposed = run;
    this.armComposeTimer();
  }

  clearOps(): void {
    this.ops.length = 0;
    if (!this.composing && this.field !== null) this.field.value = "";
  }

  flushKeepingCapture(): boolean {
    if (this.composing) return false;
    this.drainFieldValue();
    const ops = this.ops.splice(0);
    if (ops.length === 0 || !this.view.dom.isConnected) return false;
    const sel = this.view.state.selection.main;
    const edit = planBufferedEdit(this.view.state.doc, sel.from, sel.to, ops);
    if (edit === null) return false;
    this.view.dispatch({
      changes: { from: edit.from, to: edit.to, insert: edit.insert },
      selection: { anchor: edit.anchor },
      annotations: ROOM_CHANGE,
    });
    return true;
  }

  stopCapture(): void {
    this.active = false;
    this.armed = false;
    this.skipBeforeInput = null;
    this.detachDocListeners();
    if (!this.composing) {
      this.pendingViewFlush = null;
      this.pendingComposed = null;
      this.clearComposeTimer();
      this.removeField(false);
      return;
    }
    const field = this.field;
    if (field === null) {
      this.composing = false;
      this.pendingViewFlush = null;
      this.pendingComposed = null;
      this.clearComposeTimer();
      return;
    }
    this.detachFieldListeners();
    const cleanup = (): void => {
      this.composing = false;
      this.pendingViewFlush = null;
      this.pendingComposed = null;
      this.clearComposeTimer();
      this.removeField(false);
    };
    field.addEventListener("compositionend", cleanup);
    field.addEventListener("blur", cleanup);
    this.stopField = () => {
      field.removeEventListener("compositionend", cleanup);
      field.removeEventListener("blur", cleanup);
    };
    this.pendingViewFlush = cleanup;
    this.pendingComposed = null;
    this.armComposeTimer();
  }

  flushToView(asRoomChange: boolean, force = false): boolean {
    if (this.composing && !force) {
      this.active = false;
      this.armed = false;
      this.pendingViewFlush = () => void this.flushToView(asRoomChange, true);
      this.armComposeTimer();
      return false;
    }
    const drain = !this.composing;
    this.composing = false;
    this.pendingViewFlush = null;
    this.pendingComposed = null;
    this.clearComposeTimer();
    this.active = false;
    this.armed = false;
    this.skipBeforeInput = null;
    this.detachDocListeners();
    this.removeField(drain);
    const ops = this.ops.splice(0);
    if (ops.length === 0 || !this.view.dom.isConnected) return false;
    const doc = this.view.state.doc;
    const sel = this.view.state.selection.main;
    const edit = planBufferedEdit(doc, sel.from, sel.to, ops);
    if (edit === null) return false;
    this.view.dispatch({
      changes: { from: edit.from, to: edit.to, insert: edit.insert },
      selection: { anchor: edit.anchor },
      ...(asRoomChange ? { annotations: ROOM_CHANGE } : { userEvent: "input.type" }),
    });
    return true;
  }

  discard(): void {
    this.ops.length = 0;
    this.composing = false;
    this.pendingViewFlush = null;
    this.pendingComposed = null;
    this.clearComposeTimer();
    this.active = false;
    this.armed = false;
    this.skipBeforeInput = null;
    this.detachDocListeners();
    this.detachFieldListeners();
    if (this.field !== null) {
      this.field.value = "";
      this.field.remove();
      this.field = null;
    }
  }

  private isViewFocused(): boolean {
    const doc = this.view.dom.ownerDocument;
    const active = doc.activeElement;
    return canRefocusView(this.view) && ((active !== null && this.view.contentDOM.contains(active)) || (this.view.hasFocus && (active === null || active === doc.body)));
  }

  private appendInsert(text: string): void {
    if (text === "") return;
    const last = this.ops[this.ops.length - 1];
    if (last?.kind === "insert") last.text += text;
    else this.ops.push({ kind: "insert", text });
  }

  private pushInsert(text: string): void {
    if (!this.composing) this.drainFieldValue();
    this.appendInsert(text);
  }

  private pushBackspace(): void {
    if (!this.composing) this.drainFieldValue();
    const last = this.ops[this.ops.length - 1];
    if (last?.kind === "insert") {
      last.text = popLastCodePoint(last.text);
      if (last.text === "") this.ops.pop();
    } else {
      this.ops.push({ kind: "backspace" });
    }
  }

  private pushDelete(): void {
    if (!this.composing) this.drainFieldValue();
    this.ops.push({ kind: "delete" });
  }

  private drainFieldValue(): boolean {
    if (this.field === null || this.field.value === "") return false;
    this.appendInsert(toLf(this.field.value));
    this.field.value = "";
    return true;
  }

  private detachFieldListeners(): void {
    this.stopField?.();
    this.stopField = null;
  }

  private removeField(drain = true): void {
    this.detachFieldListeners();
    if (this.field === null) return;
    if (drain) this.drainFieldValue();
    else this.field.value = "";
    this.field.remove();
    this.field = null;
  }

  private clearComposeTimer(): void {
    if (this.composeTimer === null) return;
    const win = this.view.dom.ownerDocument.defaultView ?? window;
    win.clearTimeout(this.composeTimer);
    this.composeTimer = null;
  }

  private armComposeTimer(): void {
    if (this.composeTimer !== null) return;
    const win = this.view.dom.ownerDocument.defaultView ?? window;
    this.composeTimer = win.setTimeout(() => {
      this.composeTimer = null;
      this.composing = false;
      const viewFlush = this.pendingViewFlush;
      const composed = this.pendingComposed;
      this.pendingViewFlush = null;
      this.pendingComposed = null;
      if (viewFlush) viewFlush();
      if (composed) composed();
    }, COMPOSING_MS);
  }

  private canCaptureEvent(event: Event): boolean {
    if (!this.active || !this.armed) return false;
    const doc = this.view.dom.ownerDocument;
    if (!this.view.dom.isConnected || this.view.dom.offsetParent === null) return false;
    if (doc.querySelector(".modal-container, .prompt, .menu") !== null) return false;
    const target = asElement(event.target);
    const active = doc.activeElement;
    if (this.host.holdsPressClaim(active) && (target === null || target === active)) return true;
    if (this.host.hasPressClaim() && (active === null || active === doc.body) && (target === null || target === doc.body || target === doc.documentElement)) return true;
    if (!canRefocusView(this.view)) return false;
    if (this.field !== null && (target === this.field || active === this.field)) return true;
    if (target !== null && this.view.contentDOM.contains(target)) return true;
    if (active !== null && this.view.contentDOM.contains(active)) return true;
    if ((active === null || active === doc.body) && (target === null || target === doc.body || target === doc.documentElement)) return true;
    return false;
  }

  private isCompositionTarget(event: Event): boolean {
    const target = asElement(event.target);
    if (this.field !== null && target === this.field) return true;
    if (target !== null && this.view.contentDOM.contains(target)) return true;
    return this.canCaptureEvent(event);
  }

  private attachDocListeners(): void {
    if (this.stopDoc !== null) return;
    const doc = this.view.dom.ownerDocument;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!this.canCaptureEvent(event)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (this.composing || event.isComposing) return;
      const { key } = event;
      if (key === "Process" || key === "Dead") {
        if (this.field === null) this.ensureField();
        return;
      }
      const now = Date.now();
      if (key === "Backspace") {
        event.preventDefault();
        this.pushBackspace();
        this.skipBeforeInput = { kind: "deleteContentBackward", at: now };
        this.host.onBufferedEdit();
        return;
      }
      if (key === "Delete") {
        event.preventDefault();
        this.pushDelete();
        this.skipBeforeInput = { kind: "deleteContentForward", at: now };
        this.host.onBufferedEdit();
        return;
      }
      if (key === "Enter") {
        event.preventDefault();
        this.pushInsert("\n");
        this.skipBeforeInput = { kind: "insertLineBreak", at: now };
        this.host.onBufferedEdit();
        return;
      }
      if (key === "Tab") {
        if (this.host.holdsPressClaim(doc.activeElement)) return;
        event.preventDefault();
        this.pushInsert("\t");
        this.skipBeforeInput = { kind: "insertText", data: "\t", at: now };
        this.host.onBufferedEdit();
        return;
      }
      if (key.length === 1) {
        event.preventDefault();
        this.pushInsert(key);
        this.skipBeforeInput = { kind: "insertText", data: key, at: now };
        this.host.onBufferedEdit();
      }
    };

    const onBeforeInput = (event: InputEvent): void => {
      if (!this.canCaptureEvent(event)) return;
      if (this.composing || event.isComposing) return;
      const now = Date.now();
      const skip = this.skipBeforeInput;
      if (event.inputType === "insertText" && typeof event.data === "string" && event.data.length > 0) {
        if (event.target === this.field && !event.cancelable) {
          this.skipBeforeInput = null;
          return;
        }
        event.preventDefault();
        const dup = skip?.kind === "insertText" && skip.data === event.data && now - skip.at <= SKIP_BEFORE_INPUT_MS;
        this.skipBeforeInput = null;
        if (!dup) {
          this.pushInsert(toLf(event.data));
          this.host.onBufferedEdit();
        }
        return;
      }
      if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") {
        if (event.target === this.field && !event.cancelable) {
          this.skipBeforeInput = null;
          return;
        }
        event.preventDefault();
        const dup = skip?.kind === "insertLineBreak" && now - skip.at <= SKIP_BEFORE_INPUT_MS;
        this.skipBeforeInput = null;
        if (!dup) {
          this.pushInsert("\n");
          this.host.onBufferedEdit();
        }
        return;
      }
      if (event.inputType === "deleteContentBackward") {
        event.preventDefault();
        const dup = skip?.kind === "deleteContentBackward" && now - skip.at <= SKIP_BEFORE_INPUT_MS;
        this.skipBeforeInput = null;
        if (!dup) {
          this.pushBackspace();
          this.host.onBufferedEdit();
        }
        return;
      }
      if (event.inputType === "deleteContentForward") {
        event.preventDefault();
        const dup = skip?.kind === "deleteContentForward" && now - skip.at <= SKIP_BEFORE_INPUT_MS;
        this.skipBeforeInput = null;
        if (!dup) {
          this.pushDelete();
          this.host.onBufferedEdit();
        }
      }
    };

    const onPaste = (event: ClipboardEvent): void => {
      if (!this.canCaptureEvent(event)) return;
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (text === "") return;
      event.preventDefault();
      this.pushInsert(toLf(text));
      this.host.onBufferedEdit();
    };

    const onCompositionStart = (event: CompositionEvent): void => {
      if (!this.isCompositionTarget(event)) return;
      this.composing = true;
      this.armComposeTimer();
    };

    const onCompositionEnd = (event: CompositionEvent): void => {
      if (!this.composing) return;
      this.finishComposition(event.data ?? "", true);
    };

    const onFocusIn = (event: FocusEvent): void => {
      const target = asElement(event.target);
      if (target === null) return;
      if (target === this.field || this.view.contentDOM.contains(target)) {
        if (this.active) this.armed = true;
        return;
      }
      if (this.host.holdsPressClaim(target)) return;
      this.armed = false;
      if (!this.composing) this.removeField();
    };

    const onPointerDown = (event: Event): void => {
      const target = asElement(event.target);
      if (target !== null && (target === this.field || this.view.contentDOM.contains(target) || this.host.holdsPressClaim(target))) return;
      this.armed = false;
      if (!this.composing) this.removeField();
    };

    doc.addEventListener("keydown", onKeyDown, true);
    doc.addEventListener("beforeinput", onBeforeInput, true);
    doc.addEventListener("paste", onPaste, true);
    doc.addEventListener("compositionstart", onCompositionStart, true);
    doc.addEventListener("compositionend", onCompositionEnd, true);
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("pointerdown", onPointerDown, true);

    this.stopDoc = () => {
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("beforeinput", onBeforeInput, true);
      doc.removeEventListener("paste", onPaste, true);
      doc.removeEventListener("compositionstart", onCompositionStart, true);
      doc.removeEventListener("compositionend", onCompositionEnd, true);
      doc.removeEventListener("focusin", onFocusIn, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
    };
  }

  private detachDocListeners(): void {
    this.stopDoc?.();
    this.stopDoc = null;
  }
}
