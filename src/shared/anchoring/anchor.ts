import type { Anchor, CommentStrategy, ReanchorResult } from "./types";

const CONTEXT = 32;

export function computeAnchor(
  source: string,
  path: string,
  lineStart: number,
  lineEnd: number,
  commitSha: string,
  exactText?: string,
  exactCopy?: number,
  options: { html?: boolean } = {},
): Anchor {
  const lines = source.split("\n");
  const start = clamp(lineStart, 1, lines.length);
  const end = clamp(lineEnd, start, lines.length);
  const quotedText = lines.slice(start - 1, end).join("\n");

  const before = lines.slice(0, start - 1).join("\n");
  const after = lines.slice(end).join("\n");
  const trimmedExact = exactText?.trim();
  const keepExact = trimmedExact && trimmedExact.length > 0 && trimmedExact.length < quotedText.trim().length;
  const keepCopy =
    keepExact && exactCopy !== undefined && Number.isInteger(exactCopy) && exactCopy >= 0 && (exactCopy > 0 || repeatsIn(quotedText, trimmedExact ?? "", options.html === true));
  return {
    path,
    lineStart: start,
    lineEnd: end,
    quotedText,
    prefix: before.slice(Math.max(0, before.length - CONTEXT)),
    suffix: after.slice(0, CONTEXT),
    commitSha,
    ...(keepExact ? { exactText: trimmedExact } : {}),
    ...(keepCopy ? { exactCopy } : {}),
  };
}

function repeatsIn(lines: string, words: string, asHtml: boolean): boolean {
  return asHtml ? htmlCopies(lines, words).length > 1 : copyOffset(lines, words, 1) >= 0;
}

export function copyOffset(haystack: string, needle: string, copy: number): number {
  if (needle === "" || !Number.isInteger(copy) || copy < 0) return -1;
  let at = haystack.indexOf(needle);
  for (let seen = 0; at !== -1; seen++) {
    if (seen === copy) return at;
    at = haystack.indexOf(needle, at + 1);
  }
  return -1;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export interface LineRange {
  lineStart: number;
  lineEnd: number;
}

const MARKDOWN_MARKS = /[*_`~]/g;

export function looseText(text: string): string {
  return text.replace(MARKDOWN_MARKS, "").replace(/\s+/g, " ").trim();
}

export function locateQuote(source: string, quote: string, near: LineRange): LineRange | null {
  return locateBy(source, quote, near, looseText);
}

export function locateWords(source: string, quote: string, near: LineRange): LineRange | null {
  return locateBy(source, quote, near, wordsOf);
}

function locateBy(
  source: string,
  quote: string,
  near: LineRange,
  normalize: (text: string) => string,
): LineRange | null {
  const needle = normalize(quote);
  if (needle === "") return null;

  let text = "";
  const pieces: { offset: number; line: number }[] = [];
  source.split("\n").forEach((line, index) => {
    const piece = normalize(line);
    if (piece === "") return;
    if (text !== "") text += " ";
    pieces.push({ offset: text.length, line: index + 1 });
    text += piece;
  });
  if (pieces.length === 0) return null;
  const lineAt = (offset: number): number => {
    let lo = 0;
    let hi = pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pieces[mid]!.offset <= offset) lo = mid;
      else hi = mid - 1;
    }
    return pieces[lo]!.line;
  };

  return nearestMatch(text, needle, near, lineAt);
}

export interface QuotedLines extends LineRange {
  exactText: string;
}

function placeRange(
  source: string,
  input: { lineStart?: number | null; lineEnd?: number | null },
  exactText: string,
  lineContains: (quotedText: string) => boolean,
  locate: (near: LineRange) => LineRange | null,
): QuotedLines | null {
  if (exactText === "") return null;
  if (input.lineStart != null || input.lineEnd != null) {
    const named = computeAnchor(source, "", input.lineStart ?? input.lineEnd!, input.lineEnd ?? input.lineStart!, "");
    if (lineContains(named.quotedText)) return { lineStart: named.lineStart, lineEnd: named.lineEnd, exactText };
    const found = locate(named);
    return found && { ...found, exactText };
  }
  const found = locate({ lineStart: 1, lineEnd: 1 });
  return found && { ...found, exactText };
}

function placeBy(
  source: string,
  input: { lineStart?: number | null; lineEnd?: number | null; exactText: string },
  normalize: (text: string) => string,
): QuotedLines | null {
  const quote = normalize(input.exactText);
  return placeRange(
    source,
    input,
    quote,
    (quoted) => normalize(quoted).includes(quote),
    (near) => locateBy(source, quote, near, normalize),
  );
}

export function placeQuote(source: string, input: LineRange & { exactText: string }): QuotedLines | null {
  return placeBy(source, input, looseText);
}

export function placeWords(
  source: string,
  input: { lineStart?: number | null; lineEnd?: number | null; exactText: string },
): QuotedLines | null {
  return placeBy(source, input, wordsOf);
}

const HTML_ENTITY_AT = /&(#x[0-9a-f]+|#\d+|[a-z]+);/iy;
const HTML_IGNORED_AT = /<(?:(script|style|title)\b[^>]*>[\s\S]*?<\/\1\s*>|head(?=[\s>])[^>]*>[\s\S]*?<\/head\s*>|!--[\s\S]*?-->)/iy;
const HTML_FRONTMATTER_OPEN = /^\ufeff?(---|\+\+\+)[ \t]*(?:\r\n|\n)/;
const HTML_BLANK_LINE_AT = /[ \t]*(?:\r\n|\n)/y;
const HTML_TAG_AT = /<(?:\/[a-z][a-z0-9:-]*\s*|![a-z][^>]*|[a-z][a-z0-9:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?\/?)>/iy;
const HTML_BLOCK_BREAK = /^<(?:\/(?:p|div|li|td|th|tr|h[1-6]|blockquote|section|article|header|footer|aside|main|nav|pre)|(?:br|hr)\b)/i;

function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function htmlAttr(tag: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? "") : "";
}

function htmlFrontmatterEnd(source: string): number {
  const open = HTML_FRONTMATTER_OPEN.exec(source);
  if (!open) return 0;
  const fence = open[1]!;
  let at = open[0].length;
  while (at < source.length) {
    const newline = source.indexOf("\n", at);
    const lineEnd = newline === -1 ? source.length : source[newline - 1] === "\r" && newline - 1 >= at ? newline - 1 : newline;
    const next = newline === -1 ? source.length : newline + 1;
    if (source.slice(at, lineEnd).replace(/[ \t]+$/, "") === fence) {
      let end = next;
      for (;;) {
        HTML_BLANK_LINE_AT.lastIndex = end;
        const blank = HTML_BLANK_LINE_AT.exec(source);
        if (!blank) return end;
        end += blank[0].length;
      }
    }
    at = next;
  }
  return 0;
}

interface HtmlVisible {
  text: string;
  lineOf: number[];
  rawOf: number[];
}

let lastHtmlVisible: { source: string; value: HtmlVisible } | null = null;

function extractHtmlVisible(source: string): HtmlVisible {
  if (lastHtmlVisible && lastHtmlVisible.source === source) return lastHtmlVisible.value;
  const value = readHtmlVisible(source);
  lastHtmlVisible = { source, value };
  return value;
}

function readHtmlVisible(source: string): HtmlVisible {
  let text = "";
  const lineOf: number[] = [];
  const rawOf: number[] = [];
  let line = 1;
  let pendingSpace = false;
  const frontmatterEnd = htmlFrontmatterEnd(source);

  const push = (chunk: string, charLine: number, rawAt: number): void => {
    const add = (shown: string): void => {
      text += shown;
      for (let unit = 0; unit < shown.length; unit++) {
        lineOf.push(charLine);
        rawOf.push(rawAt);
      }
    };
    for (const ch of chunk) {
      if (/\s/.test(ch)) {
        if (text.length > 0) pendingSpace = true;
      } else {
        if (pendingSpace) {
          add(" ");
          pendingSpace = false;
        }
        add(ch);
      }
    }
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (i < frontmatterEnd) {
      if (ch === "\n") line++;
      continue;
    }
    if (ch === "\n") {
      if (text.length > 0) pendingSpace = true;
      line++;
      continue;
    }
    if (ch === "<") {
      HTML_IGNORED_AT.lastIndex = i;
      const ignored = HTML_IGNORED_AT.exec(source);
      if (ignored) {
        if (text.length > 0) pendingSpace = true;
        line += countNewlines(ignored[0]);
        i += ignored[0].length - 1;
        continue;
      }
      HTML_TAG_AT.lastIndex = i;
      const tagMatch = HTML_TAG_AT.exec(source);
      if (tagMatch) {
        const tag = tagMatch[0];
        if (/^<img\b/i.test(tag)) push(htmlAttr(tag, "alt").trim() || htmlAttr(tag, "src"), line, i);
        else if (HTML_BLOCK_BREAK.test(tag) && text.length > 0) pendingSpace = true;
        line += countNewlines(tag);
        i += tag.length - 1;
        continue;
      }
    }
    if (ch === "&") {
      HTML_ENTITY_AT.lastIndex = i;
      const entMatch = HTML_ENTITY_AT.exec(source);
      const decoded = entMatch ? decodeHtmlEntity(entMatch[1]!) : "";
      if (entMatch && decoded) {
        push(decoded, line, i);
        i += entMatch[0].length - 1;
        continue;
      }
    }
    push(ch, line, i);
  }
  return { text, lineOf, rawOf };
}

export interface HtmlCopy {
  lineStart: number;
  lineEnd: number;
  raw: number;
}

export function htmlCopies(source: string, words: string): HtmlCopy[] {
  const needle = words.trim().replace(/\s+/g, " ");
  if (needle === "") return [];
  const { text, lineOf, rawOf } = extractHtmlVisible(source);
  const copies: HtmlCopy[] = [];
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
    const lineStart = lineOf[at] ?? 1;
    copies.push({ lineStart, lineEnd: lineOf[at + needle.length - 1] ?? lineStart, raw: rawOf[at] ?? -1 });
  }
  return copies;
}

export function htmlCopyOffsets(source: string, words: string): number[] {
  const written = words.trim();
  return htmlCopies(source, words).map((copy) => (copy.raw >= 0 && source.startsWith(written, copy.raw) ? copy.raw : -1));
}

function nearestMatch(text: string, needle: string, near: LineRange, lineAt: (offset: number) => number): LineRange | null {
  if (needle === "" || text === "") return null;
  let best: (LineRange & { gap: number }) | null = null;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const lineStart = lineAt(at);
    const lineEnd = lineAt(at + needle.length - 1);
    const gap = Math.max(0, lineStart - near.lineEnd, near.lineStart - lineEnd);
    if (best === null || gap < best.gap) best = { lineStart, lineEnd, gap };
    if (gap === 0) break;
  }
  return best && { lineStart: best.lineStart, lineEnd: best.lineEnd };
}

export function locateHtml(source: string, quote: string, near: LineRange): LineRange | null {
  const needle = quote.replace(/\s+/g, " ").trim();
  if (needle === "") return null;
  const { text, lineOf } = extractHtmlVisible(source);
  return nearestMatch(text, needle, near, (offset) => lineOf[offset] ?? 1);
}

export function placeHtml(
  source: string,
  input: { lineStart?: number | null; lineEnd?: number | null; exactText: string },
): QuotedLines | null {
  const exactText = input.exactText.replace(/\s+/g, " ").trim();
  return placeRange(
    source,
    input,
    exactText,
    (quoted) => extractHtmlVisible(quoted).text.includes(exactText),
    (near) => locateHtml(source, exactText, near),
  );
}

export function isWholeFileAnchor(
  anchor: Pick<Anchor, "quotedText" | "prefix" | "suffix" | "exactText" | "outdated">,
): boolean {
  return !anchor.outdated && anchor.quotedText === "" && anchor.prefix === "" && anchor.suffix === "" && !anchor.exactText?.trim();
}

export function reanchor(
  anchor: Anchor,
  newSource: string,
  options: { allowExactTextFallback?: boolean } = {},
): ReanchorResult {
  if (isWholeFileAnchor(anchor)) {
    return { status: "exact", lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, confidence: 1 };
  }

  const lines = newSource.split("\n");

  const exactAtRange = lines.slice(anchor.lineStart - 1, anchor.lineEnd).join("\n");
  if (exactAtRange === anchor.quotedText && anchor.quotedText.length > 0) {
    return { status: "exact", lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, confidence: 1 };
  }

  const occurrences = findOccurrences(lines, anchor.quotedText);
  if (occurrences.length === 1) {
    const occ = occurrences[0]!;
    if (
      (occ.start !== anchor.lineStart || occ.end !== anchor.lineEnd) &&
      looseText(anchor.quotedText).length < SHORT_SINGLE_QUOTE_MIN &&
      (anchor.prefix.trim().length > 0 || anchor.suffix.trim().length > 0) &&
      !shortContextMatches(lines, occ, anchor)
    ) {
      return { status: "outdated", lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, confidence: 0 };
    }
    return { status: "fuzzy", lineStart: occ.start, lineEnd: occ.end, confidence: 0.9 };
  }
  if (occurrences.length > 1) {
    const best = disambiguate(lines, occurrences, anchor);
    if (best) return { status: "fuzzy", lineStart: best.start, lineEnd: best.end, confidence: 0.7 };
    return { status: "outdated", lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, confidence: 0 };
  }

  const exact = options.allowExactTextFallback === false ? undefined : anchor.exactText?.trim();
  if (exact) {
    const exactMatch = reanchorByExactText(lines, exact, anchor);
    if (exactMatch) return exactMatch;
  }

  return { status: "outdated", lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, confidence: 0 };
}

interface Occurrence {
  start: number;
  end: number;
}

function findExactOccurrences(lines: string[], exact: string): Occurrence[] {
  if (!exact) return [];
  const span = exact.split("\n").length;
  const out: Occurrence[] = [];
  for (let i = 0; i <= lines.length - span; i++) {
    const slice = span === 1 ? lines[i]! : lines.slice(i, i + span).join("\n");
    if (slice.includes(exact)) out.push({ start: i + 1, end: i + span });
  }
  return out;
}

function shortExactAllowed(lines: string[], occ: Occurrence, exact: string, anchor: Anchor): boolean {
  if (occ.start === anchor.lineStart && occ.end === anchor.lineEnd) return true;
  if (looseText(exact).length >= SHORT_SINGLE_QUOTE_MIN) return true;
  if (anchor.prefix.trim().length === 0 && anchor.suffix.trim().length === 0) return true;
  return shortContextMatches(lines, occ, anchor);
}

function nearestOccurrence(occurrences: Occurrence[], anchor: Anchor): Occurrence | null {
  const ranked = occurrences
    .map((occ) => ({ occ, distance: Math.abs(occ.start - anchor.lineStart) }))
    .sort((a, b) => a.distance - b.distance);
  const best = ranked[0]!;
  const runnerUp = ranked[1];
  if (runnerUp && best.distance === runnerUp.distance) return null;
  return best.occ;
}

function contextScore(lines: string[], occ: Occurrence, anchor: Anchor): number {
  const before = lines.slice(0, occ.start - 1).join("\n");
  const after = lines.slice(occ.end).join("\n");
  const prefixActual = before.slice(Math.max(0, before.length - anchor.prefix.length));
  const suffixActual = after.slice(0, anchor.suffix.length);
  return similarity(prefixActual, anchor.prefix) + similarity(suffixActual, anchor.suffix);
}

function reanchorByExactText(lines: string[], exact: string, anchor: Anchor): ReanchorResult | null {
  const occurrences = findExactOccurrences(lines, exact);
  if (occurrences.length === 0) return null;
  if (occurrences.length === 1) {
    const occ = occurrences[0]!;
    if (!shortExactAllowed(lines, occ, exact, anchor)) return null;
    return { status: "fuzzy", lineStart: occ.start, lineEnd: occ.end, confidence: 0.8 };
  }
  const byContext = disambiguate(lines, occurrences, anchor);
  if (byContext) {
    if (!shortExactAllowed(lines, byContext, exact, anchor)) return null;
    return { status: "fuzzy", lineStart: byContext.start, lineEnd: byContext.end, confidence: 0.7 };
  }
  const sameLine = occurrences.filter((occ) => occ.start === anchor.lineStart && occ.end === anchor.lineEnd);
  if (sameLine.length === 1) {
    return { status: "fuzzy", lineStart: sameLine[0]!.start, lineEnd: sameLine[0]!.end, confidence: 0.7 };
  }
  const hasContext = anchor.prefix.trim().length > 0 || anchor.suffix.trim().length > 0;
  const eligible = hasContext ? occurrences.filter((occ) => contextScore(lines, occ, anchor) >= MIN_FUZZY_SCORE) : occurrences;
  if (eligible.length === 0) return null;
  const nearest = nearestOccurrence(eligible, anchor);
  if (!nearest || !shortExactAllowed(lines, nearest, exact, anchor)) return null;
  return { status: "fuzzy", lineStart: nearest.start, lineEnd: nearest.end, confidence: 0.65 };
}

function findOccurrences(lines: string[], quoted: string): Occurrence[] {
  if (!quoted) return [];
  const needle = quoted.split("\n");
  const out: Occurrence[] = [];
  for (let i = 0; i <= lines.length - needle.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (lines[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) out.push({ start: i + 1, end: i + needle.length });
  }
  return out;
}

const SHORT_SINGLE_QUOTE_MIN = 24;
const MIN_SHORT_CONTEXT_SIMILARITY = 0.7;
const MIN_TOKEN_LCS_RATIO = 0.8;
const MIN_FUZZY_TOKEN_LEN = 4;
const MIN_FUZZY_SCORE = 1.2;
const MIN_FUZZY_MARGIN = 0.3;

function shortContextMatches(lines: string[], occ: Occurrence, anchor: Anchor): boolean {
  const before = lines.slice(0, occ.start - 1).join("\n");
  const after = lines.slice(occ.end).join("\n");
  const scores: number[] = [];
  if (anchor.prefix.trim().length > 0) scores.push(contextSideSimilarity(anchor.prefix, before, "prefix"));
  if (anchor.suffix.trim().length > 0) scores.push(contextSideSimilarity(anchor.suffix, after, "suffix"));
  return scores.length > 0 && Math.max(...scores) >= MIN_SHORT_CONTEXT_SIMILARITY;
}

function contextSideSimilarity(stored: string, actual: string, side: "prefix" | "suffix"): number {
  if (!actual) return 0;
  const clipped = side === "prefix" ? stored.slice(Math.max(0, stored.length - CONTEXT)) : stored.slice(0, CONTEXT);
  const window = side === "prefix" ? actual.slice(Math.max(0, actual.length - clipped.length)) : actual.slice(0, clipped.length);
  let best = tokenOverlap(contextTokens(clipped), contextTokens(window));
  if (clipped.includes("\n") || clipped.length < CONTEXT) {
    const storedLine = immediateContextLine(clipped, side);
    const actualLine = immediateContextLine(actual, side);
    if (storedLine && actualLine) {
      best = Math.max(best, tokenOverlap(contextTokens(storedLine), contextTokens(actualLine)));
    }
  }
  return best;
}

function immediateContextLine(text: string, side: "prefix" | "suffix"): string {
  const parts = text.split("\n");
  if (side === "prefix") {
    for (let i = parts.length - 1; i >= 0; i--) {
      const trimmed = parts[i]!.trim();
      if (trimmed) return trimmed;
    }
    return "";
  }
  for (let i = 0; i < parts.length; i++) {
    const trimmed = parts[i]!.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function contextTokens(text: string): string[] {
  const normalized = wordsOf(text) || text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  return normalized
    .split(" ")
    .map((part) => part.replace(/^[^\p{L}\p{N}_-]+|[^\p{L}\p{N}_-]+$/gu, "") || part)
    .filter((part) => part.length > 0);
}

function lcsLength(a: string, b: string): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  let curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = 0;
    for (let j = 1; j <= b.length; j++) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[b.length]!;
}

function tokenMatch(a: string, b: string): number {
  if (a === b) return 1;
  if (Math.min(a.length, b.length) < MIN_FUZZY_TOKEN_LEN) return 0;
  const ratio = lcsLength(a, b) / Math.max(a.length, b.length);
  return ratio >= MIN_TOKEN_LCS_RATIO ? ratio : 0;
}

function tokenOverlap(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  let curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = 0;
    for (let j = 1; j <= b.length; j++) {
      const match = prev[j - 1]! + tokenMatch(a[i - 1]!, b[j - 1]!);
      curr[j] = Math.max(match, prev[j]!, curr[j - 1]!);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[b.length]! / Math.max(a.length, b.length);
}

function disambiguate(lines: string[], occurrences: Occurrence[], anchor: Anchor): Occurrence | null {
  if (!anchor.prefix && !anchor.suffix) return null;

  const scored = occurrences
    .map((occ) => {
      const before = lines.slice(0, occ.start - 1).join("\n");
      const after = lines.slice(occ.end).join("\n");
      const prefixActual = before.slice(Math.max(0, before.length - anchor.prefix.length));
      const suffixActual = after.slice(0, anchor.suffix.length);
      const score = similarity(prefixActual, anchor.prefix) + similarity(suffixActual, anchor.suffix);
      return { occ, score };
    })
    .sort((a, b) => b.score - a.score);

  const best = scored[0]!;
  const runnerUp = scored[1];
  if (best.score < MIN_FUZZY_SCORE) return null;
  if (runnerUp && best.score - runnerUp.score < MIN_FUZZY_MARGIN) return null;
  return best.occ;
}

function similarity(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const max = Math.max(a.length, b.length);
  let same = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] === b[i]) same++;
  return same / max;
}

export function chooseCommentStrategy(
  anchor: Pick<Anchor, "lineStart" | "lineEnd">,
  diffLines: Set<number>,
  fileInDiff: boolean,
): CommentStrategy {
  if (!fileInDiff) return "issue";
  for (let line = anchor.lineStart; line <= anchor.lineEnd; line++) {
    if (diffLines.has(line)) return "line";
  }
  return "file";
}

export const BLOCK_ANCHOR_MIN = 48;

export const isBlockAnchor = (length: number): boolean => length > BLOCK_ANCHOR_MIN;

export function quoteNeedles(quote: string): string[] {
  return [quote, quote.slice(0, Math.max(8, Math.floor(quote.length * 0.6))), quote.split("\n").map((line) => line.trim()).find(Boolean) ?? ""];
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", bull: "•", copy: "©", reg: "®",
  trade: "™", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", deg: "°",
};

function decodeEntity(name: string): string {
  return decodeHtmlEntity(name);
}

export function decodeHtmlEntity(name: string): string {
  if (name[0] === "#") {
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  }
  return ENTITIES[name.toLowerCase()] ?? "";
}

const TABLE_SEP = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*(?::?-{3,}:?\s*\|?)?\s*$/gm;

export function plainQuote(markdown: string): string {
  return markdown
    .replace(
      /\\.|!\[((?:\\.|[^\]\\])*)\]\((?:\\.|[^)\\])*\)|\[((?:\\.|[^\]\\])*)\]\((?:\\.|[^)\\])*\)|\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g,
      (m, img?: string, link?: string, wiki?: string) => (m[0] === "\\" ? m : img ?? link ?? wiki ?? ""),
    )
    .replace(/\\.|`+|~~|\*\*+|(^|\W)\*+(?=[^\s*])|([^\s\\*])\*+(?=\W|$)/g, (m, open?: string, close?: string) =>
      m[0] === "\\" ? m : open ?? close ?? "",
    )
    .replace(/\\.|(^|\W)_+|_+(?=\W|$)/g, (m, pre?: string) => (m[0] === "\\" ? m : pre ?? ""))
    .split("\n")
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, ""))
    .join("\n")
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, esc?: string, ent?: string) =>
      esc !== undefined ? esc : decodeEntity(ent!) || m,
    )
    .trim();
}

export function wordsOf(text: string): string {
  return looseText(plainQuote(text).replace(TABLE_SEP, "").replace(/\|/g, " "));
}

export const QUOTE_CONTEXT_CHARS = 96;
const IMMEDIATE_CONTEXT_CHARS = 16;

interface QuoteContext {
  prefix?: string;
  suffix?: string;
  occur?: number;
  minOffset?: number;
}

export interface QuoteCandidate {
  from: number;
  to: number;
  occur: number;
}

export function captureQuoteContext(
  haystack: string,
  from: number,
  to: number,
): { prefix: string; suffix: string; occur: number } {
  const quote = haystack.slice(from, to);
  const prefix = haystack.slice(Math.max(0, from - QUOTE_CONTEXT_CHARS), from);
  const suffix = haystack.slice(to, Math.min(haystack.length, to + QUOTE_CONTEXT_CHARS));
  let occur = 1;
  if (quote.length > 0) {
    let seen = 0;
    let at = haystack.indexOf(quote);
    while (at !== -1) {
      seen += 1;
      if (at === from) {
        occur = seen;
        break;
      }
      at = haystack.indexOf(quote, at + 1);
    }
  }
  return { prefix, suffix, occur };
}

function sideContextScore(stored: string, actual: string, side: "prefix" | "suffix"): number {
  if (stored.length === 0) return actual.length === 0 ? 1 : 0.4;
  if (actual.length === 0) return 0;
  const actualWin =
    stored.length < QUOTE_CONTEXT_CHARS
      ? actual
      : side === "prefix"
        ? actual.slice(Math.max(0, actual.length - QUOTE_CONTEXT_CHARS))
        : actual.slice(0, QUOTE_CONTEXT_CHARS);
  const full = lcsLength(stored, actualWin) / Math.max(stored.length, actualWin.length);
  const immStored = side === "prefix" ? stored.slice(-IMMEDIATE_CONTEXT_CHARS) : stored.slice(0, IMMEDIATE_CONTEXT_CHARS);
  const immActual = side === "prefix" ? actual.slice(-IMMEDIATE_CONTEXT_CHARS) : actual.slice(0, IMMEDIATE_CONTEXT_CHARS);
  const imm = lcsLength(immStored, immActual) / Math.max(immStored.length, immActual.length);
  return 0.65 * full + 0.35 * imm;
}

interface LandmarkSpec {
  linesNeeded: number;
  landmark: string | null;
  partialLandmark: boolean;
  bounded: boolean;
}

function parseLeftLandmark(storedPre: string, quote: string): LandmarkSpec | null {
  if (!quote || !storedPre.includes("\n") || !storedPre.includes(quote)) return null;
  const lines = storedPre.split("\n");
  let linesNeeded = 0;
  for (let i = lines.length - 2; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (lines[i]!.includes(quote)) {
      linesNeeded += 1;
      continue;
    }
    return {
      linesNeeded,
      landmark: trimmed,
      partialLandmark: i === 0 && storedPre.length >= QUOTE_CONTEXT_CHARS,
      bounded: true,
    };
  }
  if (linesNeeded === 0) return null;
  return {
    linesNeeded,
    landmark: null,
    partialLandmark: false,
    bounded: storedPre.length < QUOTE_CONTEXT_CHARS,
  };
}

function parseRightLandmark(storedSuf: string, quote: string): LandmarkSpec | null {
  if (!quote || !storedSuf.includes("\n") || !storedSuf.includes(quote)) return null;
  const lines = storedSuf.split("\n");
  let linesNeeded = 0;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (lines[i]!.includes(quote)) {
      linesNeeded += 1;
      continue;
    }
    return {
      linesNeeded,
      landmark: trimmed,
      partialLandmark: i === lines.length - 1 && storedSuf.length >= QUOTE_CONTEXT_CHARS,
      bounded: true,
    };
  }
  if (linesNeeded === 0) return null;
  return {
    linesNeeded,
    landmark: null,
    partialLandmark: false,
    bounded: storedSuf.length < QUOTE_CONTEXT_CHARS,
  };
}

function leftLandmarkLinesOk(haystack: string, from: number, spec: LandmarkSpec | null): boolean {
  if (!spec || !spec.bounded) return true;
  const lines = haystack.slice(0, from).split("\n");
  let nonEmpty = 0;
  if (spec.landmark === null) {
    for (let i = lines.length - 2; i >= 0; i--) {
      if (lines[i]!.trim().length > 0) nonEmpty += 1;
    }
    return nonEmpty >= spec.linesNeeded;
  }
  for (let i = lines.length - 2; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const hit = spec.partialLandmark ? trimmed.endsWith(spec.landmark) : trimmed === spec.landmark;
    if (hit) return nonEmpty >= spec.linesNeeded;
    nonEmpty += 1;
  }
  return true;
}

function rightLandmarkLinesOk(haystack: string, to: number, spec: LandmarkSpec | null): boolean {
  if (!spec || !spec.bounded) return true;
  const lines = haystack.slice(to).split("\n");
  let nonEmpty = 0;
  if (spec.landmark === null) {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]!.trim().length > 0) nonEmpty += 1;
    }
    return nonEmpty >= spec.linesNeeded;
  }
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const hit = spec.partialLandmark ? trimmed.startsWith(spec.landmark) : trimmed === spec.landmark;
    if (hit) return nonEmpty >= spec.linesNeeded;
    nonEmpty += 1;
  }
  return true;
}

export function pickQuoteCandidate<T extends QuoteCandidate>(
  candidates: readonly T[],
  haystack: string,
  context: QuoteContext,
): T | null {
  if (candidates.length === 0) return null;
  const { prefix, suffix, occur: expectedOccur, minOffset } = context;
  if (prefix === undefined && suffix === undefined) {
    const eligible = minOffset !== undefined ? candidates.filter((c) => c.from >= minOffset) : candidates;
    if (eligible.length === 0) return null;
    if (expectedOccur === undefined) return eligible.length === 1 ? eligible[0]! : null;
    return eligible.find((c) => c.occur === expectedOccur) ?? null;
  }

  const quote = haystack.slice(candidates[0]!.from, candidates[0]!.to);
  const storedPre = prefix ?? "";
  const storedSuf = suffix ?? "";
  const leftLandmark = parseLeftLandmark(storedPre, quote);
  const rightLandmark = parseRightLandmark(storedSuf, quote);
  const fewerThanExpected = expectedOccur !== undefined && candidates.length < expectedOccur;

  const scored: Array<{ candidate: T; score: number }> = [];
  for (const candidate of candidates) {
    if (minOffset !== undefined && candidate.from < minOffset) continue;
    const actualPre = haystack.slice(Math.max(0, candidate.from - QUOTE_CONTEXT_CHARS), candidate.from);
    const actualSuf = haystack.slice(candidate.to, Math.min(haystack.length, candidate.to + QUOTE_CONTEXT_CHARS));
    const prefixScore = prefix !== undefined ? sideContextScore(storedPre, actualPre, "prefix") : 0.5;
    const suffixScore = suffix !== undefined ? sideContextScore(storedSuf, actualSuf, "suffix") : 0.5;

    if (!leftLandmarkLinesOk(haystack, candidate.from, leftLandmark)) continue;
    if (!rightLandmarkLinesOk(haystack, candidate.to, rightLandmark)) continue;
    if (storedPre.length > 0 && actualPre.length === 0 && (storedSuf.length === 0 || suffixScore < 0.75)) continue;
    if (storedSuf.length > 0 && actualSuf.length === 0 && (storedPre.length === 0 || prefixScore < 0.75)) continue;
    if (storedPre.length > 0 && storedSuf.length > 0 && prefixScore < 0.25 && suffixScore < 0.25) continue;
    if (fewerThanExpected && storedPre.length > 0 && storedSuf.length > 0 && Math.min(prefixScore, suffixScore) < 0.45) continue;
    if (storedPre.length > 0 && storedSuf.length > 0 && Math.max(prefixScore, suffixScore) < 0.5) continue;

    scored.push({ candidate, score: prefixScore + suffixScore });
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 0.04) return diff;
    if (expectedOccur !== undefined) {
      const occDiff = Math.abs(a.candidate.occur - expectedOccur) - Math.abs(b.candidate.occur - expectedOccur);
      if (occDiff !== 0) return occDiff;
    }
    return diff;
  });

  const best = scored[0]!;
  const second = scored[1];
  if (second && Math.abs(best.score - second.score) <= 1e-6) {
    if (expectedOccur === undefined) return null;
    if (Math.abs(best.candidate.occur - expectedOccur) === Math.abs(second.candidate.occur - expectedOccur)) return null;
  }
  return best.candidate;
}
