import type { ReviewSide } from "../editor/services";
import { Budget } from "../disk/diff";
import { hasBom, stripBom, toLf } from "../disk/line-endings";
import { buildReviewRequest, mergeFile } from "../disk/structured-merge";
import type { FlowDeps } from "./flow-deps";
import { matchedBase } from "./merge-base";
import type { ChangeRow } from "./model";

export type MergeBase = { kind: "known"; text: string } | { kind: "unknown" } | { kind: "absent" };

export function lineMergeConflicts(input: { path: string; mine: string; theirs: string; base: string | null }, budget: Budget = new Budget(400)): boolean {
  const base = input.base === null ? null : stripBom(toLf(input.base));
  return mergeFile(input.path, base, stripBom(toLf(input.mine)), stripBom(toLf(input.theirs)), budget).kind === "conflict";
}

export async function mergedWith(deps: FlowDeps, row: ChangeRow, mine: string, theirs: string, given?: string | MergeBase | null, other: ReviewSide = "github"): Promise<string | null> {
  const unknown = typeof given === "object" && given !== null && given.kind === "unknown";
  const stated = typeof given === "object" && given !== null ? (given.kind === "known" ? given.text : given.kind === "absent" ? null : undefined) : given;
  const base = stated !== undefined ? stated : await matchedBase(row.change.base, (sha) => deps.gitBlob(row.doc, sha), () => deps.baseText(row.change.path));
  if (unknown && base === null) return null;
  const merged = mergeFile(row.change.path, base === null ? null : stripBom(toLf(base)), stripBom(toLf(mine)), stripBom(toLf(theirs)), deps.budget?.() ?? new Budget(400));
  const resolved =
    merged.kind === "clean"
      ? merged.text
      : await deps.chooseWhatToKeep(buildReviewRequest(row.change.path, merged.review, { other, signal: new AbortController().signal }));
  if (resolved === null) return null;
  return resolved !== "" && hasBom(mine) && !hasBom(resolved) ? `\uFEFF${resolved}` : resolved;
}
