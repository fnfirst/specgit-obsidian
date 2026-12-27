import { isMap, isNode, isPair, isSeq, parseDocument, Parser } from "yaml";
import { baseView } from "./base";

const isNote = (line: string): boolean => line.trimStart().startsWith("#");
const notesIn = (text: string): string[] => text.split("\n").flatMap((line) => /(?:^|\s)(#.*)$/.exec(line)?.[1]?.trim() ?? []);
const linesOf = (piece: string): string[] => piece.replace(/\n$/, "").split("\n");

export function collectNotes(node: unknown, out: string[]): void {
  const push = (comment: string | null | undefined) => {
    if (typeof comment === "string" && comment.length > 0) out.push(comment);
  };
  if (!node || typeof node !== "object") return;
  if (isNode(node)) push(node.commentBefore);
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      collectNotes(pair.key, out);
      collectNotes(pair.value, out);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) collectNotes(item, out);
  }
  if (isNode(node)) push(node.comment);
}

export function extractYamlComments(raw: string): string {
  if (!raw.includes("#")) return "[]";
  const doc = parseDocument(baseView(raw));
  const out: string[] = [];
  if (doc.commentBefore) out.push(doc.commentBefore);
  collectNotes(doc.contents, out);
  if (doc.comment) out.push(doc.comment);
  return JSON.stringify(out);
}

export const commentLines = (raw: string): string => (JSON.parse(extractYamlComments(raw)) as string[]).sort().join("\n");

const CST_CHILDREN = ["start", "key", "sep", "value", "items", "end", "props"] as const;

export function yamlComments(text: string): Array<{ offset: number; text: string }> {
  if (!text.includes("#")) return [];
  const out: Array<{ offset: number; text: string }> = [];
  const walk = (token: unknown): void => {
    if (!token || typeof token !== "object") return;
    if (Array.isArray(token)) {
      for (const item of token) walk(item);
      return;
    }
    const node = token as Record<string, unknown>;
    if (node.type === "comment" && typeof node.offset === "number" && typeof node.source === "string") {
      out.push({ offset: node.offset, text: node.source.trimEnd() });
      return;
    }
    for (const key of CST_CHILDREN) {
      if (key in node) walk(node[key]);
    }
  };
  for (const token of new Parser().parse(text)) walk(token);
  return out.sort((a, b) => a.offset - b.offset);
}

export function commentsInRanges(text: string, starts: readonly number[], end: number): string[][] {
  const found = yamlComments(text);
  return starts.map((from, index) => {
    const to = starts[index + 1] ?? end;
    return found.filter((comment) => comment.offset >= from && comment.offset < to).map((comment) => comment.text);
  });
}

function countNotes(notes: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const note of notes) counts.set(note, (counts.get(note) ?? 0) + 1);
  return counts;
}

function lostInScope(
  [had, mine, other, now]: readonly [Map<string, number>, Map<string, number>, Map<string, number>, Map<string, number>],
  [oursBare, theirsBare]: readonly [boolean, boolean],
): boolean {
  for (const note of new Set([...had.keys(), ...mine.keys(), ...other.keys()])) {
    const [b, o, t, s] = [had.get(note) ?? 0, mine.get(note) ?? 0, other.get(note) ?? 0, now.get(note) ?? 0];
    const need = oursBare
      ? Math.max(0, Math.min(b, o) + t - b)
      : theirsBare
        ? Math.max(0, o + Math.min(b, t) - b)
        : o > b && t > b
          ? Math.max(o, t)
          : Math.max(0, o + t - b);
    if (s < need) return true;
  }
  return false;
}

function viewBodyComments(shown: string): string[][] | null {
  const seq = parseDocument(shown).get("views", true);
  if (!isSeq(seq)) return null;
  const found = yamlComments(shown);
  return seq.items.map((item, index) => {
    const range = isNode(item) ? item.range : undefined;
    if (!range) return [];
    let to = range[1];
    while (to > range[0] && (shown[to - 1] === " " || shown[to - 1] === "\t")) to -= 1;
    if (!seq.flow) {
      if (to < shown.length && shown[to - 1] !== "\n") {
        const nl = shown.indexOf("\n", to);
        to = nl < 0 ? shown.length : nl;
      }
      const next = seq.items[index + 1];
      if (isNode(next) && next.range) {
        const nextLine = shown.lastIndexOf("\n", next.range[0] - 1) + 1;
        if (nextLine >= range[0]) to = Math.min(to, nextLine);
      }
    }
    return found.filter((comment) => comment.offset >= range[0] && comment.offset < to).map((comment) => comment.text);
  });
}

export function droppedComment(
  [base, ours, theirs]: readonly [string, string, string],
  source: string,
  bare: readonly [boolean, boolean],
  places?: ReadonlyArray<{ base?: number; ours?: number; theirs?: number }>,
): boolean {
  if (bare[0] && bare[1]) return false;
  const whole = [base, ours, theirs, source].map((raw) => countNotes(yamlComments(raw).map((comment) => comment.text))) as [
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
    Map<string, number>,
  ];
  if (lostInScope(whole, bare)) return true;
  if (!places || places.length === 0) return false;
  const sViews = viewBodyComments(source);
  if (!sViews || sViews.length !== places.length) return false;
  const [bViews, oViews, tViews] = [viewBodyComments(base), viewBodyComments(ours), viewBodyComments(theirs)];
  return places.some((place, index) => {
    if ((place.base !== undefined && !bViews) || (place.ours !== undefined && !oViews) || (place.theirs !== undefined && !tViews)) return false;
    return lostInScope(
      [
        countNotes(place.base !== undefined ? (bViews![place.base] ?? []) : []),
        countNotes(place.ours !== undefined ? (oViews![place.ours] ?? []) : []),
        countNotes(place.theirs !== undefined ? (tViews![place.theirs] ?? []) : []),
        countNotes(sViews[index] ?? []),
      ],
      bare,
    );
  });
}

function edges(lines: readonly string[]): { first: number; last: number } {
  const says = (line: string): boolean => line.trim() !== "" && !isNote(line);
  let last = lines.length - 1;
  while (last >= 0 && !says(lines[last]!)) last--;
  return { first: lines.findIndex(says), last };
}

function newNotes(untouched: string, written: string, before: readonly string[]): { above: string; below: string } {
  const lines = linesOf(written);
  const { first, last } = edges(lines);
  const counts = new Map<string, number>();
  for (const note of [...before, ...notesIn(untouched)]) counts.set(note, (counts.get(note) ?? 0) + 1);
  if (first >= 0) {
    for (const note of notesIn(lines.slice(first, last + 1).join("\n"))) {
      const left = counts.get(note) ?? 0;
      if (left > 0) counts.set(note, left - 1);
    }
  }
  const fresh = (some: readonly string[]): string =>
    some
      .filter((line) => {
        if (!isNote(line)) return false;
        const note = line.trim();
        const left = counts.get(note) ?? 0;
        if (left > 0) {
          counts.set(note, left - 1);
          return false;
        }
        return true;
      })
      .map((line) => `${line}\n`)
      .join("");
  return { above: fresh(lines.slice(0, Math.max(0, first))), below: first < 0 ? "" : fresh(lines.slice(last + 1)) };
}

export function createSaidNotes(before = "") {
  const heading = notesIn(before);
  const said: string[] = [...heading];

  return {
    keep(untouched: string, written: string): string {
      const { above, below } = newNotes(untouched, written, heading);
      const piece = above + (below !== "" && !untouched.endsWith("\n") ? `${untouched}\n` : untouched) + below;
      const lines = linesOf(piece);
      said.push(...lines.slice(edges(lines).last + 1).filter(isNote).map((line) => line.trim()));
      return piece;
    },
    once(piece: string): string {
      const lines = linesOf(piece);
      const { first, last } = edges(lines);
      const kept = lines.filter((line, index) => {
        if (!isNote(line) || (index > first && index < last)) return true;
        const at = said.indexOf(line.trim());
        if (at >= 0) said.splice(at, 1);
        return at < 0;
      });
      return kept.join("\n") + (piece.endsWith("\n") ? "\n" : "");
    },
  };
}
