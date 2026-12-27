import { between, ownPlace, type Occurrence } from "./own-place";
import type { Anchor, CommentStrategy, Copy, ReanchorResult, Repeats } from "./types";

const CONTEXT = 32;
const LINE_BREAK_RE = /\r\n|\n|\r/;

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
  const lines = source.split(LINE_BREAK_RE);
  const start = clamp(lineStart, 1, lines.length);
  const end = clamp(lineEnd, start, lines.length);
  const quotedText = lines.slice(start - 1, end).join("\n");

  const before = lines.slice(0, start - 1).join("\n");
  const after = lines.slice(end).join("\n");
  const trimmedExact = exactText?.trim();
  const keepExact = trimmedExact && trimmedExact.length > 0 && trimmedExact.length < quotedText.trim().length;
  const keepCopy =
    keepExact && exactCopy !== undefined && Number.isInteger(exactCopy) && exactCopy >= 0 && (exactCopy > 0 || repeatsIn(quotedText, trimmedExact ?? "", options.html === true));
  const repeats = repeatsOf(source, lines, quotedText, start, keepExact ? trimmedExact : undefined);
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
    ...(repeats ? { repeats } : {}),
  };
}

function repeatsOf(source: string, lines: string[], quotedText: string, start: number, exactText: string | undefined): Repeats | undefined {
  if (quotedText.trim() === "") return undefined;
  const nth = (found: readonly Occurrence[]): Copy | undefined => {
    const exact = found.findIndex((occ) => occ.start === start);
    const at = exact >= 0 ? exact : found.findIndex((occ) => occ.end >= start);
    return found.length > 1 && at >= 0 ? [at, found.length] : undefined;
  };
  const html = HTML_MARKUP.test(quotedText);
  const words = html ? extractHtmlVisible(exactText ?? quotedText).text : readsAs(exactText ?? quotedText);
  const line = nth(findOccurrences(lines, quotedText));
  const exactFound = exactText ? findExactOccurrences(lines, exactText) : [];
  const said = words === "" ? undefined : nth(findWordOccurrences(source, lines, words, html));
  const exact = exactText ? (nth(exactFound) ?? (said && exactFound.length === 1 ? ([0, 1] as const) : undefined)) : undefined;
  return line || exact || said ? { ...(line ? { line } : {}), ...(exact ? { exact } : {}), ...(said ? { words: said } : {}) } : undefined;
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
  source.split(LINE_BREAK_RE).forEach((line, index) => {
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
const HTML_FRONTMATTER_OPEN = /^\ufeff?(---|\+\+\+)[ \t]*(?:\r\n|\n|\r)/;
const HTML_BLANK_LINE_AT = /[ \t]*(?:\r\n|\n|\r)/y;
const HTML_TAG_AT = /<(?:\/[a-z][a-z0-9:-]*\s*|![a-z][^>]*|[a-z][a-z0-9:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?\/?)>/iy;
const HTML_BLOCK_BREAK = /^<(?:\/(?:p|div|li|td|th|tr|h[1-6]|blockquote|section|article|header|footer|aside|main|nav|pre)|(?:br|hr)\b)/i;

function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) n++;
    else if (code === 13) {
      n++;
      if (text.charCodeAt(i + 1) === 10) i++;
    }
  }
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
    const m = LINE_BREAK_RE.exec(source.slice(at));
    const lineEnd = m ? at + m.index : source.length;
    const next = m ? lineEnd + m[0].length : source.length;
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
      else if (ch === "\r") {
        line++;
        if (source[i + 1] === "\n") i++;
      }
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (text.length > 0) pendingSpace = true;
      line++;
      if (ch === "\r" && source[i + 1] === "\n") i++;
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

function normalizeQuotedLines(text: string): string {
  return text.replace(/\r$/, "").replace(/\r\n|\r/g, "\n");
}

export function reanchor(
  anchor: Anchor,
  newSource: string,
  options: { allowExactTextFallback?: boolean } = {},
): ReanchorResult {
  if (isWholeFileAnchor(anchor)) {
    return { status: "exact", lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, confidence: 1 };
  }

  const lines = newSource.split(LINE_BREAK_RE);
  const quoted = normalizeQuotedLines(anchor.quotedText);
  const normalizedAnchor: Anchor = {
    ...anchor,
    quotedText: quoted,
    prefix: normalizeQuotedLines(anchor.prefix),
    suffix: normalizeQuotedLines(anchor.suffix),
  };

  const validRange =
    Number.isInteger(anchor.lineStart) &&
    Number.isInteger(anchor.lineEnd) &&
    anchor.lineStart >= 1 &&
    anchor.lineEnd >= anchor.lineStart &&
    anchor.lineEnd <= lines.length;
  const outdated: ReanchorResult = { status: "outdated", lineStart: anchor.lineStart, lineEnd: anchor.lineEnd, confidence: 0 };
  const version = sameWordsAs(normalizedAnchor);
  const placed = (occ: Occurrence | null, confidence: number): ReanchorResult | null => {
    if (!occ) return null;
    const untouched = validRange && occ.start === anchor.lineStart && occ.end === anchor.lineEnd && lines.slice(occ.start - 1, occ.end).join("\n") === quoted;
    return { status: untouched ? "exact" : "fuzzy", lineStart: occ.start, lineEnd: occ.end, confidence: untouched ? 1 : confidence };
  };

  const whole = findOccurrences(lines, quoted);
  if (whole.length > 0) {
    const own = placed(ownPlace(lines, whole, normalizedAnchor, version, anchor.repeats?.line), 0.9);
    return own ?? outdated;
  }
  if (options.allowExactTextFallback === false) return outdated;

  const exact = anchor.exactText?.trim();
  const holding = exact ? findExactOccurrences(lines, exact) : [];
  const { words, html } = quotedWords(normalizedAnchor);
  if (holding.length > 0) {
    const exactCopy =
      anchor.repeats?.exact !== undefined
        ? anchor.repeats.exact[1] > 1
          ? anchor.repeats.exact
          : undefined
        : anchor.repeats?.words !== undefined &&
            holding.length === 1 &&
            words !== "" &&
            findWordOccurrences(newSource, lines, words, html).length >= anchor.repeats.words[1]
          ? undefined
          : anchor.repeats?.words;
    return placed(ownPlace(lines, holding, normalizedAnchor, version, exactCopy, holdsWholeLine(lines, normalizedAnchor)), 0.8) ?? outdated;
  }
  const said = words === "" ? [] : findWordOccurrences(newSource, lines, words, html);
  return placed(ownPlace(lines, said, normalizedAnchor, version, anchor.repeats?.words, holdsWholeLine(lines, normalizedAnchor)), 0.8) ?? outdated;
}

function findExactOccurrences(lines: string[], exact: string): Occurrence[] {
  if (!exact) return [];
  const normalizedExact = normalizeQuotedLines(exact);
  if (!normalizedExact) return [];
  const span = normalizedExact.split("\n").length;
  const out: Occurrence[] = [];
  for (let i = 0; i <= lines.length - span; i++) {
    const slice = span === 1 ? lines[i]! : lines.slice(i, i + span).join("\n");
    if (slice.includes(normalizedExact)) out.push({ start: i + 1, end: i + span });
  }
  return out;
}

const HTML_MARKUP = /<\/?[a-z][^>]*>/i;

function readsAs(text: string): string {
  return plainQuote(text).replace(/\s+/g, " ").trim();
}

function quotedWords(anchor: Anchor): { words: string; html: boolean } {
  const quoted = anchor.exactText?.trim() || anchor.quotedText;
  const html = HTML_MARKUP.test(anchor.quotedText);
  return { words: html ? extractHtmlVisible(quoted).text : readsAs(quoted), html };
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

function wholeWords(text: string, needle: string, at: number): boolean {
  const cuts = (inside: string, outside: string): boolean => WORD_CHAR.test(inside) && WORD_CHAR.test(outside);
  return !cuts(needle[0]!, text[at - 1] ?? "") && !cuts(needle[needle.length - 1]!, text[at + needle.length] ?? "");
}

function findWordOccurrences(source: string, lines: string[], words: string, html: boolean): Occurrence[] {
  let text = "";
  const lineOf: number[] = [];
  if (html) {
    const visible = extractHtmlVisible(source);
    text = visible.text;
    lineOf.push(...visible.lineOf);
  } else {
    lines.forEach((line, index) => {
      const piece = readsAs(line);
      if (piece === "") return;
      const joined = text === "" ? piece : ` ${piece}`;
      text += joined;
      for (let unit = 0; unit < joined.length; unit++) lineOf.push(index + 1);
    });
  }
  const out: Occurrence[] = [];
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) {
    if (!wholeWords(text, words, at)) continue;
    const start = lineOf[at === 0 || text[at] !== " " ? at : at + 1] ?? 1;
    out.push({ start, end: lineOf[at + words.length - 1] ?? start });
  }
  return out;
}

function sentencesOf(text: string): string[] {
  return [text, ...(text.match(/[^.!?]+[.!?]*/g) ?? []).map((sentence) => sentence.trim())];
}

function closest(wanted: readonly string[], text: string): { text: string; score: number } {
  return sentencesOf(text)
    .map((one) => ({ text: one, score: tokenOverlap(wanted, contextTokens(one)) }))
    .reduce((best, one) => (one.score > best.score ? one : best), { text: "", score: 0 });
}

const shown = (line: string, html: boolean): string => (html ? extractHtmlVisible(line).text : readsAs(line));

function sameWordsAs(anchor: Anchor): (line: string) => boolean {
  const { words, html } = quotedWords(anchor);
  const wanted = contextTokens(words);
  return (line) => closest(wanted, shown(line, html)).score >= SAME_WORDS_SHARE;
}

function holdsWholeLine(lines: string[], anchor: Anchor): (occ: Occurrence) => boolean {
  const html = HTML_MARKUP.test(anchor.quotedText);
  const said = (text: string) => text.split("\n").map((line) => shown(line, html)).join(" ").trim();
  const whole = said(anchor.quotedText);
  const more = whole !== "" && whole !== quotedWords(anchor).words;
  return (occ) => more && said(lines.slice(occ.start - 1, occ.end).join("\n")).includes(whole);
}

export function wordsNow(anchor: Anchor, newSource: string): string | null {
  const lines = newSource.split(LINE_BREAK_RE);
  const slot = between(lines, { ...anchor, prefix: normalizeQuotedLines(anchor.prefix), suffix: normalizeQuotedLines(anchor.suffix) });
  if (!slot) return "";
  const { words, html } = quotedWords(anchor);
  const said = (text: string[]) => text.map((line) => shown(line, html)).filter(Boolean);
  const now = said(lines.slice(slot.start - 1, slot.end));
  if (now.length === 0) return null;
  const then = said(normalizeQuotedLines(anchor.quotedText).split("\n"));
  if (anchor.exactText?.trim() && then.length === 1) {
    const found = now.map((line) => closest(contextTokens(words), line)).filter((one) => one.score >= SURE_SHARE);
    if (found.length === 1) return found[0]!.text;
    const before = new Set(sentencesOf(then[0]!));
    return found.length === 0 && now.every((line) => sentencesOf(line).slice(1).every((sentence) => before.has(sentence))) ? null : "";
  }
  const sure = now.length === then.length && now.every((line, index) => tokenOverlap(contextTokens(then[index]!), contextTokens(line)) >= SURE_SHARE);
  return sure ? now.join(" ") : "";
}

function findOccurrences(lines: string[], quoted: string): Occurrence[] {
  const normalized = normalizeQuotedLines(quoted);
  if (!normalized) return [];
  const needle = normalized.split("\n");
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

const MIN_TOKEN_LCS_RATIO = 0.8;
const MIN_FUZZY_TOKEN_LEN = 4;
const SAME_WORDS_SHARE = 0.5;
const SURE_SHARE = 0.6;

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
  return [quote, quote.slice(0, Math.max(8, Math.floor(quote.length * 0.6))), quote.split(LINE_BREAK_RE).map((line) => line.trim()).find(Boolean) ?? ""];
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
    .split(LINE_BREAK_RE)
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
  if (!quote || !LINE_BREAK_RE.test(storedPre) || !storedPre.includes(quote)) return null;
  const lines = storedPre.split(LINE_BREAK_RE);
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
  if (!quote || !LINE_BREAK_RE.test(storedSuf) || !storedSuf.includes(quote)) return null;
  const lines = storedSuf.split(LINE_BREAK_RE);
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
  const lines = haystack.slice(0, from).split(LINE_BREAK_RE);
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
  const lines = haystack.slice(to).split(LINE_BREAK_RE);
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
