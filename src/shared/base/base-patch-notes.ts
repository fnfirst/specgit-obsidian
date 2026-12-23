const isNote = (line: string): boolean => line.trimStart().startsWith("#");
const notesIn = (text: string): string[] => text.split("\n").flatMap((line) => /(?:^|\s)(#.*)$/.exec(line)?.[1]?.trim() ?? []);
const linesOf = (piece: string): string[] => piece.replace(/\n$/, "").split("\n");

function edges(lines: readonly string[]): { first: number; last: number } {
  const says = (line: string): boolean => line.trim() !== "" && !isNote(line);
  let last = lines.length - 1;
  while (last >= 0 && !says(lines[last]!)) last--;
  return { first: lines.findIndex(says), last };
}

function newNotes(untouched: string, written: string, before: readonly string[]): { above: string; below: string } {
  const own = new Set([...before, ...notesIn(untouched)]);
  const lines = linesOf(written);
  const { first, last } = edges(lines);
  const fresh = (some: readonly string[]): string =>
    some
      .filter((line) => isNote(line) && !own.has(line.trim()))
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
