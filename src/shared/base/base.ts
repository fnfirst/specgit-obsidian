import { isMap, isScalar, isSeq, parseDocument, visit, type Document, type Pair } from "yaml";

const BOM = "﻿";

type LineBreak = "\n" | "\r\n" | "\r";

export function baseView(raw: string): string {
  return (raw.startsWith(BOM) ? raw.slice(1) : raw).replace(/\r\n?/g, "\n");
}

function dominantBreak(raw: string): LineBreak {
  const counts = new Map<LineBreak, number>();
  for (const match of raw.matchAll(/\r\n|\r|\n/g)) counts.set(match[0] as LineBreak, (counts.get(match[0] as LineBreak) ?? 0) + 1);
  let best: LineBreak = "\n";
  let most = 0;
  for (const [kind, count] of counts) {
    if (count > most) {
      best = kind;
      most = count;
    }
  }
  return best;
}

function rawIndexOf(raw: string, offset: number): number {
  let index = raw.startsWith(BOM) ? 1 : 0;
  for (let shown = 0; shown < offset; shown++) index += raw[index] === "\r" && raw[index + 1] === "\n" ? 2 : 1;
  return index;
}

export function keepOnKeyLine(shown: string, pair: Pair): void {
  const { key, value } = pair;
  if (!isScalar(key) || !key.range || key.comment || !(isMap(value) || isSeq(value)) || value.flow || !value.commentBefore) return;
  const [first, ...rest] = value.commentBefore.split("\n");
  if (/^[ \t]*:[ \t]+#([^\r\n]*)/.exec(shown.slice(key.range[1]))?.[1] !== first) return;
  key.comment = first;
  if (rest[0] === "") {
    rest.shift();
    value.spaceBefore = true;
  }
  value.commentBefore = rest.join("\n") || null;
}

export function writtenLike(shown: string, doc: Document): string {
  let [tight, wide] = [0, 0];
  visit(doc, {
    Pair: (_key, pair) => keepOnKeyLine(shown, pair),
    Collection(_key, node) {
      if (!node.flow || node.items.length === 0 || !node.range) return;
      const open = shown.indexOf(isMap(node) ? "{" : "[", node.range[0]);
      if (/\s/.test(shown[open + 1] ?? "")) wide += 1;
      else tight += 1;
    },
  });
  return doc.toString({ lineWidth: 0, flowCollectionPadding: tight <= wide });
}

export function applyBaseEdit(raw: string, edited: string): string {
  const shown = baseView(raw);
  if (edited === shown) return raw;
  const limit = Math.min(shown.length, edited.length);
  let head = 0;
  while (head < limit && shown.charCodeAt(head) === edited.charCodeAt(head)) head++;
  let tail = 0;
  while (tail < limit - head && shown.charCodeAt(shown.length - 1 - tail) === edited.charCodeAt(edited.length - 1 - tail)) tail++;
  const lineBreak = dominantBreak(raw);
  const typed = edited.slice(head, edited.length - tail).replace(/\n/g, lineBreak);
  const result = raw.slice(0, rawIndexOf(raw, head)) + typed + raw.slice(rawIndexOf(raw, shown.length - tail));
  if (baseView(result) === edited) return result;
  return (raw.startsWith(BOM) ? BOM : "") + edited.replace(/\n/g, lineBreak);
}

export function baseProblem(raw: string): string | null {
  const text = baseView(raw);
  if (text.trim() === "") return null;
  const document = parseDocument(text);
  const error = document.errors[0];
  if (error) {
    const line = error.linePos?.[0]?.line;
    const reason = error.message.split(" at line ")[0]!.trim();
    return line === undefined ? `This is not valid YAML: ${reason}.` : `This is not valid YAML. Line ${line}: ${reason}.`;
  }
  if (document.contents !== null && !isMap(document.contents)) return "A base is a YAML mapping of filters, formulas and views. This file holds something else.";
  return null;
}
