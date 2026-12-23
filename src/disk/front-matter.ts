const LINE_BREAK_RE = /\r\n|\n|\r/;

export function frontmatterRegion(text: string): string {
  const firstBreak = LINE_BREAK_RE.exec(text);
  if (!firstBreak) return "";
  const fence = text.slice(0, firstBreak.index).trimEnd();
  if (fence !== "---" && fence !== "+++") return "";
  let start = firstBreak.index + firstBreak[0].length;
  while (start <= text.length) {
    const nextBreak = LINE_BREAK_RE.exec(text.slice(start));
    const lineEnd = nextBreak ? start + nextBreak.index : text.length;
    const afterBreak = nextBreak ? lineEnd + nextBreak[0].length : text.length;
    const line = text.slice(start, lineEnd);
    if (line.trimEnd() === fence) return text.slice(0, afterBreak);
    if (!nextBreak) return "";
    start = afterBreak;
  }
  return "";
}

export const bodyOf = (text: string): string => text.slice(frontmatterRegion(text).length);
