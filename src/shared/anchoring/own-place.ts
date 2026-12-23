import type { Anchor, Copy } from "./types";

export interface Occurrence {
  start: number;
  end: number;
}

type Side = "above" | "below";

const SAYS_SOMETHING = /[\p{L}\p{N}]/u;

function stored(anchor: Anchor, side: Side): string {
  const lines = (side === "above" ? anchor.prefix : anchor.suffix).split("\n").map((line) => line.trim()).filter((line) => SAYS_SOMETHING.test(line));
  return (side === "above" ? lines[lines.length - 1] : lines[0]) ?? "";
}

function beyond(lines: readonly string[], occ: Occurrence, side: Side): number {
  const step = side === "above" ? -1 : 1;
  let at = side === "above" ? occ.start - 2 : occ.end;
  while (at >= 0 && at < lines.length && !SAYS_SOMETHING.test(lines[at]!)) at += step;
  return Math.max(-1, Math.min(at, lines.length));
}

function holders(lines: readonly string[], words: string): number[] {
  return lines.flatMap((line, at) => (line.includes(words) ? [at] : []));
}

function sideWorth(lines: readonly string[], occ: Occurrence, anchor: Anchor, side: Side): number {
  const words = stored(anchor, side);
  const at = beyond(lines, occ, side);
  if (words === "") return at < 0 || at >= lines.length ? 1 : 0;
  if (!lines[at]?.includes(words)) return 0;
  return holders(lines, words).length === 1 ? 1 : 0.5;
}

const worth = (lines: readonly string[], occ: Occurrence, anchor: Anchor): number => sideWorth(lines, occ, anchor, "above") + sideWorth(lines, occ, anchor, "below");

export function between(lines: readonly string[], anchor: Anchor): Occurrence | null {
  const bound = (side: Side): number | null => {
    const words = stored(anchor, side);
    if (words === "") return side === "above" ? -1 : lines.length;
    const found = holders(lines, words);
    return found.length === 1 ? found[0]! : null;
  };
  const above = bound("above");
  const below = bound("below");
  return above === null || below === null || below <= above ? null : { start: above + 2, end: below };
}

const SHORT = 12;

function standsAlone(lines: readonly string[], occ: Occurrence, anchor: Anchor, version: (line: string) => boolean): boolean {
  if (occ.start === anchor.lineStart && occ.end === anchor.lineEnd) return true;
  const sides = worth(lines, occ, anchor);
  if (sides === 0 && anchor.quotedText.replace(/\s+/g, " ").trim().length < SHORT) return false;
  const beside = new Set(`${anchor.prefix}\n${anchor.suffix}`.split("\n").map((line) => line.trim()));
  return !lines.some((line, at) => {
    if ((at >= occ.start - 1 && at < occ.end) || line.trim() === "" || beside.has(line.trim()) || !version(line)) return false;
    return worth(lines, { start: at + 1, end: at + 1 }, anchor) > sides;
  });
}

export function ownPlace(lines: readonly string[], found: readonly Occurrence[], anchor: Anchor, version: (line: string) => boolean, copy: Copy | undefined, intact: (occ: Occurrence) => boolean = () => false): Occurrence | null {
  if (!anchor.prefix.trim() && !anchor.suffix.trim()) return found.length === 1 ? found[0]! : null;
  if (!copy && found.length === 1) return standsAlone(lines, found[0]!, anchor, version) ? found[0]! : null;
  const oneIsGone = copy !== undefined && found.length < copy[1];
  const slot = between(lines, anchor);
  if (copy && found.length === copy[1]) {
    const own = found[copy[0]]!;
    const there = slot === null || (own.start >= slot.start && own.end <= slot.end);
    if (there && (worth(lines, own, anchor) > 0 || found.every((occ) => worth(lines, occ, anchor) === 0))) return own;
  }
  const taken = (at: number) => found.some((occ) => at >= occ.start - 1 && at < occ.end);
  const versions = lines.flatMap((line, at) => (!taken(at) && line.trim() !== "" && version(line) ? [at] : []));
  const rival = Math.max(0, ...versions.map((at) => worth(lines, { start: at + 1, end: at + 1 }, anchor)));
  const enclosed = (occ: Occurrence) => slot !== null && occ.start >= slot.start && occ.end <= slot.end && !versions.some((at) => at >= slot.start - 1 && at < slot.end);
  const inPlace = (occ: Occurrence) => occ.start === anchor.lineStart && occ.end === anchor.lineEnd;
  const ranked = found
    .map((occ) => {
      const sides = worth(lines, occ, anchor) + (intact(occ) ? 1 : 0);
      if (oneIsGone && !enclosed(occ) && worth(lines, occ, anchor) < 2) return { occ, score: -1 };
      const belongs = (sides >= 1 && sides > rival) || enclosed(occ) || (inPlace(occ) && found.length === 1 && (versions.length === 0 || (sides > 0 && sides >= rival)));
      return { occ, score: belongs ? sides * 2 + (inPlace(occ) ? 0.5 : 0) + (enclosed(occ) ? 0.25 : 0) : -1 };
    })
    .filter((one) => one.score >= 0)
    .sort((a, b) => b.score - a.score);
  if (ranked.length === 0 || ranked[0]!.score === ranked[1]?.score) return null;
  return ranked[0]!.occ;
}
