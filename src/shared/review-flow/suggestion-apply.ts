import { mergeSuggestedLines } from "./suggestion-blend";

export interface SuggestionAnchor {
  quotedText: string;
  lineStart: number;
  lineEnd: number;
  prefix?: string;
  suffix?: string;
}

export type SuggestionApplied = { next: string; property: boolean } | "moved" | "property";

const PROPERTY_LINE = /^("[^"]*"|'[^']*'|[^\s#:"'-][^:]*?):(\s|$)/;
const CONTINUES = /^([ \t]|-(\s|$))/;
const CONTEXT_CHARS = 32;

const splitLines = (text: string): string[] => text.split(/\r?\n/);
const opensFrontMatter = (line: string | undefined): boolean => line === "---" || line === "\uFEFF---";
const propertyName = (line: string | undefined): string | undefined => PROPERTY_LINE.exec(line ?? "")?.[1];

function frontMatterEnd(lines: readonly string[]): number {
  if (!opensFrontMatter(lines[0])) return 0;
  return lines.indexOf("---", 1) + 1;
}

const sameLines = (lines: readonly string[], at: number, wanted: readonly string[]): boolean => wanted.every((line, offset) => lines[at + offset] === line);

interface Around {
  above: boolean;
  below: boolean;
  known: boolean;
}

function contextAround(lines: readonly string[], from: number, count: number, anchor: SuggestionAnchor): Around {
  if (anchor.prefix === undefined || anchor.suffix === undefined) return { above: false, below: false, known: false };
  const prefix = splitLines(anchor.prefix).join("\n");
  const suffix = splitLines(anchor.suffix).join("\n");
  const before = lines.slice(0, from).join("\n");
  const after = lines.slice(from + count).join("\n");
  return {
    above: prefix === "" ? from === 0 : before.endsWith(prefix),
    below: suffix.trim() === "" ? after.trim() === "" : anchor.suffix.length < CONTEXT_CHARS ? after.trimEnd() === suffix.trimEnd() || after.startsWith(suffix) : after.startsWith(suffix),
    known: true,
  };
}

function nearestLine(context: string, side: "above" | "below"): { text: string; cut: boolean } | null {
  const lines = splitLines(context);
  const cutAt = context.length < CONTEXT_CHARS ? -1 : side === "above" ? 0 : lines.length - 1;
  const order = side === "above" ? lines.map((_, index) => lines.length - 1 - index) : lines.map((_, index) => index);
  const at = order.find((index) => lines[index]!.trim() !== "");
  return at === undefined ? null : { text: lines[at]!, cut: at === cutAt };
}

function saysWhere(lines: readonly string[], anchor: SuggestionAnchor, quoted: readonly string[], around: Around): boolean {
  const matched = splitLines((around.above ? anchor.prefix : anchor.suffix) ?? "").join("\n");
  if (matched.length < CONTEXT_CHARS) return true;
  const text = lines.join("\n");
  const once = (part: string): boolean => text.indexOf(part) === text.lastIndexOf(part);
  return once(matched) || once(quoted.join("\n"));
}

function standsByItself(lines: readonly string[], from: number, anchor: SuggestionAnchor, quoted: readonly string[], around: Around): boolean {
  const next = nearestLine(anchor.suffix ?? "", "below");
  const before = nearestLine(anchor.prefix ?? "", "above");
  const passedUp = !around.below && next !== null && (next.text === quoted[0] || lines.slice(0, from).some((line) => (next.cut ? line.startsWith(next.text) : line === next.text)));
  const passedDown = !around.above && before !== null && (before.text === quoted[quoted.length - 1] || lines.slice(from + quoted.length).some((line) => (before.cut ? line.endsWith(before.text) : line === before.text)));
  return !passedUp && !passedDown && ((around.above && around.below) || saysWhere(lines, anchor, quoted, around));
}

interface Above {
  lines: string[];
  cut: boolean;
}

function linesAbove(anchor: SuggestionAnchor): Above | null {
  if (anchor.prefix === undefined || anchor.lineStart === 1) return null;
  return { lines: splitLines(anchor.prefix), cut: anchor.prefix.length >= CONTEXT_CHARS };
}

function reviewedInBody(anchor: SuggestionAnchor, above: Above | null): boolean {
  if (above === null) return anchor.prefix !== undefined;
  return above.lines.some((line, index) => line === "---" && !(above.cut && index === 0) && anchor.lineStart - (above.lines.length - index) > 1);
}

function ownerIn(lines: readonly string[], from: number): string | undefined {
  for (let index = from; index >= 0; index--) {
    const name = propertyName(lines[index]);
    if (name !== undefined) return name;
  }
  return undefined;
}

function sameOwner(lines: readonly string[], from: number, anchor: SuggestionAnchor, above: Above | null): boolean {
  if (above === null) return from + 1 === anchor.lineStart;
  const whole = above.cut ? above.lines.slice(1) : above.lines;
  const owner = ownerIn(whole, whole.length - 1);
  if (owner !== undefined) return ownerIn(lines, from - 1) === owner;
  return from + 1 === anchor.lineStart && (lines[from - 1] ?? "").endsWith(above.lines[above.lines.length - 1]!) && contextAround(lines, from, splitLines(anchor.quotedText).length, anchor).below;
}

function valueGrew(next: string | undefined, anchor: SuggestionAnchor): boolean {
  if (next === undefined || !CONTINUES.test(next)) return false;
  if (!anchor.suffix) return true;
  const [first = "", ...rest] = splitLines(anchor.suffix);
  return rest.length > 0 || anchor.suffix.length < CONTEXT_CHARS ? next !== first : !next.startsWith(first);
}

function placeInFrontMatter(lines: readonly string[], front: number, quoted: readonly string[], anchor: SuggestionAnchor): number | null {
  const name = propertyName(quoted[0]);
  const above = linesAbove(anchor);
  const places: number[] = [];
  for (let from = 1; from + quoted.length < front; from++) {
    if (sameLines(lines, from, quoted) && (name !== undefined || sameOwner(lines, from, anchor, above))) places.push(from);
  }
  const twice = name !== undefined && lines.slice(1, front - 1).filter((line) => propertyName(line) === name).length !== 1;
  const from = places.length === 1 ? places[0]! : places.find((place) => place + 1 === anchor.lineStart);
  if (from === undefined || twice || (name !== undefined && valueGrew(lines[from + quoted.length], anchor))) return null;
  return from;
}

function alreadyThere(lines: readonly string[], from: number, quoted: readonly string[], put: readonly string[]): boolean {
  if (put.join("") === "") return false;
  if (sameLines(lines, from, put) && !sameLines(lines, from, quoted)) return true;
  return put.some((_, offset) => from >= offset && sameLines(put, offset, quoted) && sameLines(lines, from - offset, put));
}

export function applySuggestionToSource(source: string, found: { lineStart: number; lineEnd: number } | null, anchor: SuggestionAnchor, replacement: string): SuggestionApplied {
  if (anchor.quotedText === "") return "moved";
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = splitLines(source);
  const quoted = splitLines(anchor.quotedText);
  const put = replacement === "" ? [] : splitLines(replacement);
  const front = frontMatterEnd(lines);
  const written = (from: number, property: boolean): SuggestionApplied => ({
    next: [...lines.slice(0, from), ...put, ...lines.slice(from + quoted.length)].join(eol),
    property,
  });

  const above = linesAbove(anchor);
  const inBody = reviewedInBody(anchor, above);
  const openedFront = above !== null && !above.cut && opensFrontMatter(above.lines[0]);
  const place = (found?.lineStart ?? anchor.lineStart) - 1;
  if (!inBody && (openedFront || place < front || (above === null && propertyName(quoted[0]) !== undefined))) {
    const from = placeInFrontMatter(lines, front, quoted, anchor);
    if (from !== null) return alreadyThere(lines, from, quoted, put) ? { next: source, property: true } : written(from, true);
    if (front > 0 && anchor.lineStart - 1 < front && alreadyThere(lines, anchor.lineStart - 1, quoted, put)) return { next: source, property: true };
    if (openedFront || place < front) return "property";
  }
  if (place < front) return "moved";
  if (alreadyThere(lines, place, quoted, put)) return { next: source, property: false };
  const around = contextAround(lines, place, quoted.length, anchor);
  const unmoved = place + 1 === anchor.lineStart;
  if (found !== null && sameLines(lines, place, quoted)) {
    if (!around.known) return written(place, false);
    const own = unmoved ? (around.above || around.below) && standsByItself(lines, place, anchor, quoted, around) : around.above && around.below;
    return own ? written(place, false) : "moved";
  }
  const now = lines.slice(anchor.lineStart - 1, anchor.lineStart - 1 + quoted.length);
  const same = contextAround(lines, anchor.lineStart - 1, quoted.length, anchor);
  if (anchor.lineStart - 1 < front || now.length !== quoted.length || !same.above || !same.below) return "moved";
  const blended = mergeSuggestedLines(quoted.join("\n"), now.join("\n"), put.join("\n"));
  if (blended === null) return "moved";
  return { next: [...lines.slice(0, anchor.lineStart - 1), ...splitLines(blended), ...lines.slice(anchor.lineStart - 1 + quoted.length)].join(eol), property: false };
}
