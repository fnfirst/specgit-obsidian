import type { ReviewSide } from "../editor/services";
import { Budget } from "../disk/diff";
import { hasBom, stripBom, toLf } from "../disk/line-endings";
import { buildReviewRequest, mergeFile } from "../disk/structured-merge";
import type { OperationHandle } from "../shared/review-flow";
import { withHandleModalConfirm, withNestedModal } from "../status/op-wiring";
import type { FlowDeps } from "./flow-deps";
import type { ChangeRow } from "./model";

export type MergeBase = { kind: "known"; text: string } | { kind: "unknown" } | { kind: "absent" };

export function lineMergeConflicts(input: { path: string; mine: string; theirs: string; base: string | null }, budget: Budget = new Budget(400)): boolean {
  const base = input.base === null ? null : stripBom(toLf(input.base));
  return mergeFile(input.path, base, stripBom(toLf(input.mine)), stripBom(toLf(input.theirs)), budget).kind === "conflict";
}

async function baseText(deps: FlowDeps, row: ChangeRow, given: MergeBase | undefined): Promise<string | null | undefined> {
  if (given?.kind === "known") return given.text;
  if (given?.kind === "absent") return null;
  const sha = row.change.base;
  for (let read = 1; sha !== null && read <= 2; read++) {
    const blob = await deps.gitBlob(row.doc, sha);
    if (blob !== null) return toLf(blob);
  }
  const recorded = deps.baseText(row.change.path);
  if (recorded !== null) return recorded;
  return given === undefined && sha === null ? null : undefined;
}

export async function mergedWith(deps: FlowDeps, row: ChangeRow, mine: string, theirs: string, given?: MergeBase, other: ReviewSide = "github", handle?: OperationHandle): Promise<string | null> {
  const base = await baseText(deps, row, given);
  if (base === undefined) return null;
  const merged = mergeFile(row.change.path, base === null ? null : stripBom(toLf(base)), stripBom(toLf(mine)), stripBom(toLf(theirs)), deps.budget?.() ?? new Budget(400));
  const ask = () => deps.chooseWhatToKeep(buildReviewRequest(row.change.path, merged.review, { other, signal: new AbortController().signal }));
  const spec = { kind: "choose" as const, scope: "note" as const, entities: [row.change.path] };
  const resolved =
    merged.kind === "clean"
      ? merged.text
      : handle
        ? await withHandleModalConfirm(handle, deps.model.operations, spec, ask, null)
        : await withNestedModal(deps.model.operations, spec, ask, null);
  if (resolved === null) return null;
  return resolved !== "" && hasBom(mine) && !hasBom(resolved) ? `\uFEFF${resolved}` : resolved;
}
