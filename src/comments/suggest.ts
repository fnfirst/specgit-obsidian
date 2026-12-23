import { placeQuote } from "../shared/anchoring/anchor";
import { replaceSpan, SUGGEST_WORDS, suggestionBlock } from "../shared/review-flow";
import type { Draft } from "./hub";
import { lineBlock, type Span } from "./place";

const AROUND = 32;

export function aroundOf(text: string, span: Span): NonNullable<Draft["around"]> {
  return { before: text.slice(Math.max(0, span.from - AROUND), span.from), after: text.slice(span.to, span.to + AROUND) };
}

export function findByAround(text: string, draft: Draft): Span | null {
  const { before, after } = draft.around ?? { before: "", after: "" };
  const found: Span[] = [];
  for (let from = text.indexOf(draft.quote); from !== -1; from = text.indexOf(draft.quote, from + 1)) {
    const to = from + draft.quote.length;
    if (text.slice(0, from).endsWith(before) && text.startsWith(after, to)) found.push({ from, to });
  }
  return found.length === 1 ? found[0]! : null;
}

export function typedIn(draft: Draft, body: string): boolean {
  return draft.suggest ? body !== draft.quote : body.trim() !== "";
}

interface MadeSuggestion {
  draft: Draft;
  body: string;
  span: Span;
  copy: number | undefined;
}

export function suggestionFor(text: string | null, draft: Draft, rewrite: string, find: () => Span | null): MadeSuggestion | string {
  const holds = (span: Span | null): span is Span => span !== null && text !== null && text.slice(span.from, span.to) === draft.quote;
  const span = find();
  if (text === null || !holds(span)) return SUGGEST_WORDS.changed;
  if (!/[\p{L}\p{N}]/u.test(draft.quote)) return SUGGEST_WORDS.noWords;
  const block = lineBlock(text, span);
  const lines = block.lines.replace(/\r/g, "");
  const offset = block.lines.slice(0, block.offset).replace(/\r/g, "").length;
  const quote = draft.quote.replace(/\r/g, "");
  const content = replaceSpan(lines, offset, quote.length, rewrite.replace(/\r/g, ""));
  if (lines.includes("```") || content.includes("```")) return SUGGEST_WORDS.fenced;
  let copies = 0;
  let before = 0;
  for (let at = lines.indexOf(quote); at !== -1; at = lines.indexOf(quote, at + 1)) {
    copies++;
    if (at < offset) before++;
  }
  return { draft: { ...draft, from: span.from, to: span.to, lineStart: block.lineStart, lineEnd: block.lineEnd, block: lines, around: aroundOf(text, span) }, body: suggestionBlock(content), span, copy: copies > 1 ? before : undefined };
}

export function whyNoSuggestion(source: string, draft: Draft, live: boolean): string {
  if (source === "") return SUGGEST_WORDS.unpublished;
  if (live) return SUGGEST_WORDS.notSaved;
  return placeQuote(source, { lineStart: draft.lineStart, lineEnd: draft.lineEnd, exactText: draft.quote }) ? SUGGEST_WORDS.differs : SUGGEST_WORDS.onlyInVault;
}
