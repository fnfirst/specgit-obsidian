import { type ChangeDesc, type EditorState, type Extension, StateEffect, StateField, Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, type PluginValue, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { AGENT_SUGGESTION_TIP, MARK_TIP } from "./words";
import { type AnchorWords, findWords, isBlockAnchor, linesNow, placeMark, type Span } from "./place";
import { applySuggestionToSource } from "../shared/review-flow";

export interface MarkThread {
  id: string;
  anchor: AnchorWords | null;
}

export type SuggestionPlacement =
  | { status: "current"; span: Span }
  | { status: "out_of_date"; span: Span | null };

interface MarkSuggestion {
  id: string;
  before: string;
  resolve?: (docText: string) => Span | SuggestionPlacement | null;
}

const setMarks = StateEffect.define<MarkThread[]>();
const setSuggestions = StateEffect.define<MarkSuggestion[]>();
const setActive = StateEffect.define<string | null>();
const addMark = StateEffect.define<{ id: string; span: Span }>();
const track = StateEffect.define<{ key: string; span: Span }>();
const untrack = StateEffect.define<string>();
const OFFER = "menu-offer";

interface MarkState {
  ranges: ReadonlyMap<string, Span>;
  suggestions: ReadonlyMap<string, Span>;
  resolvedSuggestions: ReadonlySet<string>;
  outOfDateSuggestions: ReadonlySet<string>;
  suggestionItems: readonly MarkSuggestion[];
  tracked: ReadonlyMap<string, Span>;
  active: string | null;
  decorations: DecorationSet;
}

function isPlacementResult(result: Span | SuggestionPlacement | null): result is SuggestionPlacement {
  return result !== null && typeof result === "object" && "status" in result;
}

function placeSuggestions(
  docText: string,
  items: readonly MarkSuggestion[],
  existing?: ReadonlyMap<string, Span>,
  existingResolved?: ReadonlySet<string>,
): { spans: Map<string, Span>; resolved: Set<string>; outOfDate: Set<string> } {
  const spans = new Map<string, Span>();
  const resolved = new Set<string>();
  const outOfDate = new Set<string>();
  for (const item of items) {
    const kept = existing?.get(item.id);
    if (item.resolve) {
      const result = item.resolve(docText);
      if (isPlacementResult(result)) {
        if (result.status === "out_of_date") {
          outOfDate.add(item.id);
          if (result.span && result.span.from >= 0 && result.span.to <= docText.length && result.span.to > result.span.from) {
            spans.set(item.id, result.span);
          }
          continue;
        }
        const span = result.span;
        if (span.from >= 0 && span.to <= docText.length && span.to > span.from) {
          spans.set(item.id, span);
          resolved.add(item.id);
        }
        continue;
      }
      if (result && result.from >= 0 && result.to <= docText.length && result.to > result.from) {
        spans.set(item.id, result);
        resolved.add(item.id);
        continue;
      }
      if (item.before.trim() === "") continue;
      const fallback = kept ?? findWords(docText, item.before);
      if (fallback) spans.set(item.id, fallback);
      continue;
    }
    if (kept && existingResolved?.has(item.id)) {
      spans.set(item.id, kept);
      resolved.add(item.id);
      continue;
    }
    if (kept) {
      spans.set(item.id, kept);
      continue;
    }
    if (item.before.trim() === "") continue;
    const span = findWords(docText, item.before);
    if (span) spans.set(item.id, span);
  }
  return { spans, resolved, outOfDate };
}

function sameSpans(a: ReadonlyMap<string, Span>, b: ReadonlyMap<string, Span>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, span] of a) {
    const other = b.get(id);
    if (!other || other.from !== span.from || other.to !== span.to) return false;
  }
  return true;
}

function mapped(ranges: ReadonlyMap<string, Span>, changes: ChangeDesc): Map<string, Span> {
  const next = new Map<string, Span>();
  for (const [id, span] of ranges) {
    const from = changes.mapPos(span.from, 1);
    const to = changes.mapPos(span.to, -1);
    if (to > from) next.set(id, { from, to });
  }
  return next;
}

function decorate(
  ranges: ReadonlyMap<string, Span>,
  suggestions: ReadonlyMap<string, Span>,
  active: string | null,
  outOfDate: ReadonlySet<string>,
): DecorationSet {
  return Decoration.set(
    [
      ...[...ranges].map(([id, span]) =>
        Decoration.mark({
          class: `${isBlockAnchor(span) ? "specgit-comment-block" : "specgit-comment"}${id === active ? " is-active" : ""}`,
          attributes: { "data-comment-thread": id, title: MARK_TIP },
        }).range(span.from, span.to),
      ),
      ...[...suggestions].map(([id, span]) =>
        Decoration.mark({
          class: `specgit-agent-suggestion${outOfDate.has(id) ? " is-outdated" : ""}`,
          attributes: { "data-agent-suggestion": id, title: AGENT_SUGGESTION_TIP },
        }).range(span.from, span.to),
      ),
    ],
    true,
  );
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((id) => b.has(id));

const marks = StateField.define<MarkState>({
  create: () => ({ ranges: new Map(), suggestions: new Map(), resolvedSuggestions: new Set(), outOfDateSuggestions: new Set(), suggestionItems: [], tracked: new Map(), active: null, decorations: Decoration.none }),
  update(value, transaction) {
    let { ranges, suggestions, resolvedSuggestions, outOfDateSuggestions, suggestionItems, tracked, active } = value;
    let changed = false;
    if (transaction.docChanged) {
      if (ranges.size > 0) {
        ranges = mapped(ranges, transaction.changes);
        changed = true;
      }
      if (suggestions.size > 0) {
        const nextSuggestions = mapped(suggestions, transaction.changes);
        const touched = new Set<string>();
        transaction.changes.iterChangedRanges((fromA, toA) => {
          for (const [id, span] of suggestions) {
            if (fromA < span.to && toA > span.from) touched.add(id);
          }
        });
        suggestions = nextSuggestions;
        if (resolvedSuggestions.size > 0) {
          resolvedSuggestions = new Set([...resolvedSuggestions].filter((id) => suggestions.has(id) && !touched.has(id)));
        }
        changed = true;
      }
      if (suggestionItems.some((item) => !suggestions.has(item.id) || (item.resolve && !resolvedSuggestions.has(item.id)))) {
        const placed = placeSuggestions(transaction.state.doc.toString(), suggestionItems, suggestions, resolvedSuggestions);
        if (!sameSpans(placed.spans, suggestions) || !sameSet(placed.outOfDate, outOfDateSuggestions)) {
          suggestions = placed.spans;
          changed = true;
        }
        resolvedSuggestions = placed.resolved;
        outOfDateSuggestions = placed.outOfDate;
      }
      if (tracked.size > 0) tracked = mapped(tracked, transaction.changes);
    }
    for (const effect of transaction.effects) {
      if (effect.is(setMarks)) {
        if (effect.value.length === 0 && ranges.size === 0) continue;
        let text: string | null = null;
        const next = new Map<string, Span>();
        for (const thread of effect.value) {
          const existing = ranges.get(thread.id);
          if (existing) next.set(thread.id, existing);
          else if (thread.anchor) {
            text ??= transaction.state.doc.toString();
            const span = placeMark(text, thread.anchor);
            if (span) next.set(thread.id, span);
          }
        }
        ranges = next;
        changed = true;
      } else if (effect.is(setSuggestions)) {
        suggestionItems = effect.value;
        if (effect.value.length === 0 && suggestions.size === 0) {
          if (resolvedSuggestions.size > 0) resolvedSuggestions = new Set();
          if (outOfDateSuggestions.size > 0) outOfDateSuggestions = new Set();
          continue;
        }
        const placed = placeSuggestions(transaction.state.doc.toString(), effect.value, suggestions, resolvedSuggestions);
        resolvedSuggestions = placed.resolved;
        const outChanged = !sameSet(placed.outOfDate, outOfDateSuggestions);
        outOfDateSuggestions = placed.outOfDate;
        if (!sameSpans(placed.spans, suggestions) || outChanged) {
          suggestions = placed.spans;
          changed = true;
        }
      } else if (effect.is(setActive)) {
        if (effect.value === active) continue;
        active = effect.value;
        changed = true;
      } else if (effect.is(addMark)) {
        ranges = new Map(ranges).set(effect.value.id, effect.value.span);
        changed = true;
      } else if (effect.is(track)) {
        tracked = new Map(tracked).set(effect.value.key, effect.value.span);
      } else if (effect.is(untrack)) {
        const next = new Map(tracked);
        next.delete(effect.value);
        tracked = next;
      }
    }
    if (
      !changed &&
      active === value.active &&
      tracked === value.tracked &&
      suggestionItems === value.suggestionItems &&
      resolvedSuggestions === value.resolvedSuggestions &&
      sameSet(outOfDateSuggestions, value.outOfDateSuggestions)
    ) {
      return value;
    }
    return {
      ranges,
      suggestions,
      resolvedSuggestions,
      outOfDateSuggestions,
      suggestionItems,
      tracked,
      active,
      decorations: changed ? decorate(ranges, suggestions, active, outOfDateSuggestions) : value.decorations,
    };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

export function markedRanges(state: EditorState): Array<{ from: number; to: number; active: boolean }> {
  const value = state.field(marks, false);
  return value ? [...value.ranges].map(([id, span]) => ({ ...span, active: id === value.active })) : [];
}

export function marksChanged(update: ViewUpdate): boolean {
  const [before, after] = [update.startState.field(marks, false), update.state.field(marks, false)];
  return before?.ranges !== after?.ranges || before?.active !== after?.active;
}

export interface MarkEvents {
  clicked(path: string, threadId: string | null): void;
  selected?(read: boolean): void;
  docChanged?(path: string): void;
}

export type ApplyStatus = "applied" | "not_found" | "property" | "failed";

const pathOf = (view: EditorView): string | null => view.state.field(editorInfoField, false)?.file?.path ?? null;

export class CommentMarks {
  private readonly views = new Set<EditorView>();
  private readonly lists = new Map<string, { threads: MarkThread[]; active: string | null }>();
  private readonly suggestionLists = new Map<string, MarkSuggestion[]>();

  extension(events: MarkEvents): Extension {
    return [
      marks,
      EditorView.updateListener.of((update) => {
        if (update.selectionSet) events.selected?.(update.transactions.every((tr) => !tr.selection || tr.annotation(Transaction.userEvent) === "select"));
        if (update.docChanged && events.docChanged) {
          const path = pathOf(update.view);
          if (path === null) return;
          const prevOut = update.startState.field(marks, false)?.outOfDateSuggestions;
          const nextOut = update.state.field(marks, false)?.outOfDateSuggestions;
          if (prevOut && nextOut && !sameSet(prevOut, nextOut)) events.docChanged(path);
        }
      }),
      ViewPlugin.define(
        (view): PluginValue => {
          this.views.add(view);
          queueMicrotask(() => this.catchUp(view));
          return { destroy: () => void this.views.delete(view) };
        },
        {
          eventHandlers: {
            click: (event, view) => {
              const path = pathOf(view);
              if (path === null) return false;
              const marked = (event.target as HTMLElement | null)?.closest?.("[data-comment-thread]");
              events.clicked(path, marked?.getAttribute("data-comment-thread") ?? null);
              return false;
            },
          },
        },
      ),
    ];
  }

  private catchUp(view: EditorView): void {
    const path = pathOf(view);
    if (path === null || !this.views.has(view)) return;
    const list = this.lists.get(path);
    const suggestions = this.suggestionLists.get(path);
    const effects = [];
    if (list) {
      if (list.threads.length > 0 || list.active !== null) {
        effects.push(setMarks.of(list.threads), setActive.of(list.active));
      } else {
        const field = view.state.field(marks, false);
        if (field && (field.ranges.size > 0 || field.active !== null)) effects.push(setMarks.of([]), setActive.of(null));
      }
    }
    if (suggestions && suggestions.length > 0) effects.push(setSuggestions.of(suggestions));
    if (effects.length > 0) view.dispatch({ effects });
  }

  private viewsOf(path: string): EditorView[] {
    return [...this.views].filter((view) => pathOf(view) === path);
  }

  editorOf(path: string): EditorView | null {
    const all = this.viewsOf(path);
    return all.find((view) => view.dom.isConnected && view.dom.offsetParent !== null) ?? all[0] ?? null;
  }

  editorFor(editor: unknown): EditorView | null {
    for (const view of this.views) if (view.state.field(editorInfoField, false)?.editor === editor) return view;
    return null;
  }

  show(path: string, threads: MarkThread[], active: string | null): void {
    if (threads.length === 0 && active === null) {
      this.lists.delete(path);
      for (const view of this.viewsOf(path)) {
        const field = view.state.field(marks, false);
        if (field && (field.ranges.size > 0 || field.active !== null)) {
          view.dispatch({ effects: [setMarks.of([]), setActive.of(null)] });
        }
      }
      return;
    }
    this.lists.set(path, { threads, active });
    for (const view of this.viewsOf(path)) view.dispatch({ effects: [setMarks.of(threads), setActive.of(active)] });
  }

  forget(path: string): void {
    this.lists.delete(path);
    this.suggestionLists.delete(path);
    for (const view of this.viewsOf(path)) {
      const field = view.state.field(marks, false);
      if (field && field.ranges.size === 0 && field.suggestions.size === 0 && field.suggestionItems.length === 0 && field.active === null) continue;
      view.dispatch({ effects: [setMarks.of([]), setSuggestions.of([])] });
    }
  }

  showSuggestions(path: string, suggestions: MarkSuggestion[]): void {
    if (suggestions.length === 0) {
      this.suggestionLists.delete(path);
      for (const view of this.viewsOf(path)) {
        const field = view.state.field(marks, false);
        if (field && (field.suggestions.size > 0 || field.suggestionItems.length > 0)) view.dispatch({ effects: setSuggestions.of([]) });
      }
      return;
    }
    this.suggestionLists.set(path, suggestions);
    for (const view of this.viewsOf(path)) view.dispatch({ effects: setSuggestions.of(suggestions) });
  }

  revealSuggestion(path: string, id: string): boolean {
    const view = this.editorOf(path);
    const span = view?.state.field(marks, false)?.suggestions.get(id);
    if (!view || !span) return false;
    view.dispatch({ effects: EditorView.scrollIntoView(span.from, { y: "center" }) });
    return true;
  }

  setActive(path: string, id: string | null): void {
    const list = this.lists.get(path);
    if (list) list.active = id;
    for (const view of this.viewsOf(path)) {
      const field = view.state.field(marks, false);
      if (field && field.active === id) continue;
      view.dispatch({ effects: setActive.of(id) });
    }
  }

  has(path: string, id: string): boolean {
    const view = this.editorOf(path);
    return !!view && view.state.field(marks).ranges.has(id);
  }

  reveal(path: string, id: string): boolean {
    const view = this.editorOf(path);
    const span = view?.state.field(marks).ranges.get(id);
    if (!view || !span) return false;
    view.dispatch({ effects: EditorView.scrollIntoView(span.from, { y: "center" }) });
    return true;
  }

  follow(path: string, key: string, span: Span): void {
    const view = this.editorOf(path);
    if (view) view.dispatch({ effects: track.of({ key, span }) });
  }

  tracked(path: string, key: string): Span | null {
    return this.editorOf(path)?.state.field(marks).tracked.get(key) ?? null;
  }

  release(path: string, key: string): Span | null {
    const view = this.editorOf(path);
    if (!view) return null;
    const span = view.state.field(marks).tracked.get(key) ?? null;
    view.dispatch({ effects: untrack.of(key) });
    return span;
  }

  offer(view: EditorView, span: Span): void {
    view.dispatch({ effects: track.of({ key: OFFER, span }) });
  }

  offeredNow(view: EditorView): Span | null {
    return view.state.field(marks).tracked.get(OFFER) ?? null;
  }

  place(path: string, id: string, span: Span): void {
    for (const view of this.viewsOf(path)) view.dispatch({ effects: addMark.of({ id, span }) });
  }

  text(path: string): string | null {
    return this.editorOf(path)?.state.doc.toString() ?? null;
  }

  applyEdit(path: string, anchor: AnchorWords, replacement: string): ApplyStatus {
    const view = this.editorOf(path);
    if (!view || view.state.readOnly) return "failed";
    const source = view.state.doc.toString();
    const result = applySuggestionToSource(source, linesNow(source, anchor), anchor, replacement);
    if (result === "moved") return "not_found";
    if (result === "property") return "property";
    let from = 0;
    while (from < source.length && source[from] === result.next[from]) from++;
    let kept = 0;
    while (kept < Math.min(source.length, result.next.length) - from && source[source.length - 1 - kept] === result.next[result.next.length - 1 - kept]) kept++;
    view.dispatch({ changes: { from, to: source.length - kept, insert: result.next.slice(from, result.next.length - kept) } });
    return "applied";
  }
}
