import type { ChangeSet, Text, Transaction } from "@codemirror/state";
import { type Budget, splices } from "../disk/diff";
import { frontmatterRegion } from "../disk/front-matter";
import { frontmatterSplices } from "../shared/base/frontmatter-splices";
import type { Splice } from "./splice";

function yamlFrontmatterEnd(doc: Text): number {
  if (doc.lines < 2 || doc.line(1).text.trimEnd() !== "---") return 0;
  for (let n = 2; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (line.text.trimEnd() === "---") return line.to < doc.length ? line.to + 1 : line.to;
  }
  return 0;
}

function isSimpleSourceKeystroke(before: Text, transaction: Transaction, edits: readonly Splice[], fmEnd: number): boolean {
  if (!transaction.isUserEvent("input.type") && !transaction.isUserEvent("delete")) return false;
  let count = 0;
  for (const edit of edits) {
    if (edit.from > fmEnd) continue;
    count++;
    if (count > 1) return false;
    const removed = before.sliceString(edit.from, edit.to);
    if (edit.insert.includes("\n") || removed.includes("\n")) {
      if (!/^[ \t\n]*$/.test(edit.insert) || !/^[ \t\n]*$/.test(removed)) return false;
    }
  }
  return true;
}

function preservedBodyEdits(beforeEnd: number, beforeBody: string, afterBody: string, baseEdits: readonly Splice[]): Splice[] | null {
  const bodyEdits: Splice[] = [];
  for (const edit of baseEdits) {
    if (edit.to <= beforeEnd && !(edit.from === beforeEnd && edit.to === beforeEnd)) continue;
    if (edit.from < beforeEnd) return null;
    bodyEdits.push(edit);
  }
  let out = "";
  let pos = 0;
  for (const edit of bodyEdits) {
    const from = edit.from - beforeEnd;
    const to = edit.to - beforeEnd;
    if (from < pos || to < from || to > beforeBody.length) return null;
    out += beforeBody.slice(pos, from) + edit.insert;
    pos = to;
  }
  return out + beforeBody.slice(pos) === afterBody ? bodyEdits : null;
}

function combineFrontmatterAndBody(
  beforeFm: string,
  afterFm: string,
  beforeBody: string,
  afterBody: string,
  budget: Budget,
  baseEdits?: readonly Splice[],
): Splice[] | null {
  const fmEdits = frontmatterSplices(beforeFm, afterFm);
  if (fmEdits === null) return null;
  if (beforeBody === afterBody) return fmEdits;
  const kept = baseEdits ? preservedBodyEdits(beforeFm.length, beforeBody, afterBody, baseEdits) : null;
  const bodyEdits = kept ?? splices(beforeBody, afterBody, budget).map(({ from, to, insert }) => ({
    from: beforeFm.length + from,
    to: beforeFm.length + to,
    insert,
  }));
  return [...fmEdits, ...bodyEdits];
}

export function narrowFrontmatterEdits(before: Text, changes: ChangeSet, baseEdits: readonly Splice[], budget: Budget, transaction?: Transaction): Splice[] {
  if (baseEdits.length === 0) return [];
  const beforeEnd = yamlFrontmatterEnd(before);
  if (beforeEnd === 0 || !baseEdits.some((edit) => edit.from <= beforeEnd)) return [...baseEdits];
  if (transaction && isSimpleSourceKeystroke(before, transaction, baseEdits, beforeEnd)) return [...baseEdits];
  const after = transaction ? transaction.newDoc : changes.apply(before);
  const afterEnd = yamlFrontmatterEnd(after);
  if (afterEnd === 0) return [...baseEdits];
  const beforeFm = before.sliceString(0, beforeEnd);
  const afterFm = after.sliceString(0, afterEnd);
  if (beforeFm === afterFm) return [...baseEdits];
  const beforeBody = before.sliceString(beforeEnd);
  const afterBody = after.sliceString(afterEnd);
  return combineFrontmatterAndBody(beforeFm, afterFm, beforeBody, afterBody, budget, baseEdits) ?? [...baseEdits];
}

export function splicesWithFrontmatter(before: string, after: string, budget: Budget): Splice[] {
  if (before === after) return [];
  const beforeFm = frontmatterRegion(before);
  const afterFm = frontmatterRegion(after);
  if (beforeFm !== "" && afterFm !== "" && beforeFm !== afterFm) {
    const combined = combineFrontmatterAndBody(beforeFm, afterFm, before.slice(beforeFm.length), after.slice(afterFm.length), budget);
    if (combined !== null) return combined;
  }
  return splices(before, after, budget);
}
