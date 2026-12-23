import type { EditorView } from "@codemirror/view";
import type { DocumentRef } from "../mapping";
import type { CommentsHub } from "./hub";
import { insideCodeFence, type Span } from "./place";

export interface CommentableWorld {
  signedIn(): boolean;
  documentFor(path: string): DocumentRef | null;
}

export function commentableIn(view: EditorView | null, path: string, world: CommentableWorld): boolean {
  const selection = view?.state.selection.main;
  if (!view || !selection || selection.empty || !world.signedIn() || !world.documentFor(path)) return false;
  const { doc } = view.state;
  if (doc.sliceString(selection.from, selection.to).trim() === "") return false;
  return !insideCodeFence(doc.toString(), selection.from);
}

function inked(words: string, span: Span): Span {
  return { from: span.from + words.length - words.trimStart().length, to: span.to - (words.length - words.trimEnd().length) };
}

export async function startCommentOn(hub: CommentsHub, view: EditorView | null, path: string, offered: Span | null = null, lost?: () => void, suggest = false): Promise<void> {
  if (!view) return;
  const { doc } = view.state;
  const current = view.state.selection.main;
  const selection = current.empty ? offered : current;
  if (!selection || selection.from === selection.to) {
    lost?.();
    return;
  }
  const { from, to } = suggest ? inked(doc.sliceString(selection.from, selection.to), selection) : selection;
  const last = doc.lineAt(to);
  const lineEnd = last.from === to ? Math.max(doc.lineAt(from).number, last.number - 1) : last.number;
  const started = await hub.startComment(path, { quote: doc.sliceString(from, to), from, to, lineStart: doc.lineAt(from).number, lineEnd, ...(suggest ? { suggest } : {}) });
  const now = view.state.selection.main;
  if (started && now.from === selection.from && now.to === selection.to) view.dispatch({ selection: { anchor: selection.to } });
}
