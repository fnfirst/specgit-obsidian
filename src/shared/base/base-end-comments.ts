import { parseDocument } from "yaml";

const blank = (line: string): boolean => line.trim() === "";
const says = (line: string): boolean => !blank(line) && !line.trimStart().startsWith("#");

function meaningOf(text: string): string | null {
  try {
    const doc = parseDocument(text, { logLevel: "silent" });
    return doc.errors.length > 0 ? null : JSON.stringify(doc.toJS({ maxAliasCount: 100 }) ?? null);
  } catch {
    return null;
  }
}

const timesIn = (lines: readonly string[], words: string): number => lines.filter((line) => line.trim() === words || (says(line) && line.trimEnd().endsWith(` ${words}`))).length;

interface Copy {
  at: number;
  next: number;
  beside: boolean;
}

function copiesIn(lines: readonly string[], block: readonly string[]): Copy[] {
  const found: Copy[] = [];
  for (let at = 0; at < lines.length; at++) {
    const beside = says(lines[at]!) && lines[at]!.trimEnd().endsWith(` ${block[0]!}`);
    let met = beside || lines[at]!.trim() === block[0] ? 1 : 0;
    let next = at + 1;
    while (met > 0 && met < block.length && next < lines.length && (blank(lines[next]!) || lines[next]!.trim() === block[met])) {
      if (!blank(lines[next]!)) met += 1;
      next += 1;
    }
    if (met < block.length) continue;
    found.push({ at, next, beside });
    at = next - 1;
  }
  return found;
}

function withoutCopies(lines: readonly string[], copies: readonly Copy[], first: string, blanksAbove: number): string[] {
  const out: string[] = [];
  let from = 0;
  for (const { at, next, beside } of copies) {
    out.push(...lines.slice(from, at));
    if (beside) out.push(lines[at]!.trimEnd().slice(0, -first.length).trimEnd());
    for (let above = 0; !beside && above < blanksAbove && out.length > 0 && blank(out.at(-1)!); above++) out.pop();
    from = next;
  }
  return [...out, ...lines.slice(from)];
}

export function keepEndComments(before: string, written: string): string {
  if (before === written) return written;
  const lines = before.split("\n");
  let from = lines.length;
  while (from > 0 && !says(lines[from - 1]!)) from -= 1;
  if (from === 0) return written;
  for (let at = from; at < lines.length; at++) if (!blank(lines[at]!) && !lines[at]!.startsWith("#")) from = at + 1;
  const end = lines.slice(from);
  const block = end.filter((line) => !blank(line)).map((line) => line.trimEnd());
  if (block.length === 0) return written;
  const now = written.split("\n");
  const above = lines.slice(0, from);
  const added = copiesIn(now, block).slice(copiesIn(above, block).length);
  const body = withoutCopies(now, added, block[0]!, end.findIndex((line) => !blank(line)));
  while (body.length > 0 && blank(body.at(-1)!)) body.pop();
  if (!body.some(says) || block.some((words) => timesIn(body, words) > timesIn(above, words))) return written;
  const candidate = [...body, ...end].join("\n");
  const wanted = meaningOf(written);
  return wanted !== null && meaningOf(candidate) === wanted ? candidate : written;
}
