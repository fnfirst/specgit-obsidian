import { noteName } from "../mapping";
import { CATCH_UP_HERE } from "../review/words";
import { CATCH_UP, DELETED_KEEP, DISCARD_DRAFT, type CatchUpPreview, type CatchUpResult, type OperationHandle } from "../shared/review-flow";
import { withHandleModalConfirm } from "../status/op-wiring";
import type { CatchUpHost } from "./catch-up-flows";
import type { ChangeRow } from "./model";

export const removedOnMain = (preview: CatchUpPreview | null): boolean => preview?.kind === "unsupported" && preview.reason === "removed_on_main";

export async function askAboutRemoved(host: CatchUpHost, row: ChangeRow, handle: OperationHandle): Promise<"kept" | "discard" | "nothing"> {
  const { path } = row.change;
  const name = noteName(path);
  const mayDiscard = row.theirs == null && !host.inReviewOfSomeoneElse(row);
  const picked = await withHandleModalConfirm(
    handle,
    host.model.operations,
    { kind: "catch-up", scope: "note", entities: [path] },
    () =>
      host.deps.dialogs.choices?.({
        title: DELETED_KEEP.title(name),
        body: DELETED_KEEP.body(path, mayDiscard),
        choices: [{ id: "keep", label: DELETED_KEEP.keep, primary: true }, ...(mayDiscard ? [{ id: "discard", label: DISCARD_DRAFT.confirm }] : [])],
      }) ?? Promise.resolve(""),
    "",
  );
  if (picked === "discard") return "discard";
  if (picked !== "keep") return "nothing";
  return (await keepDraft(host, row, handle)) ? "kept" : "nothing";
}

function keepDraft(host: CatchUpHost, row: ChangeRow, handle: OperationHandle): Promise<boolean> {
  const { path } = row.change;
  return host.busy(
    async () => {
      const sent = await host.send(row, { toReview: true, afresh: true });
      if ("held" in sent) return false;
      if (!sent.ok) return failed(host, sent.message);
      const step = await host.deps.review.keepRemoved(row.doc);
      if (!step.ok) return failed(host, step.message);
      const result = (step.body as { result?: CatchUpResult } | null)?.result;
      if (result?.kind !== "kept" && result?.kind !== "up_to_date") return failed(host, result?.kind === "unsupported" ? result.message : CATCH_UP.toastMoved.description);
      const head = result.kind === "kept" ? result.commitSha : undefined;
      host.model.resolved(path, head === undefined ? {} : { head });
      host.deps.restored?.(path);
      host.deps.conflictResolved?.(path, head, { clear: true });
      host.deps.dialogs.toast(DELETED_KEEP.keptTitle, DELETED_KEEP.kept(noteName(path)));
      return true;
    },
    { words: DELETED_KEEP.keeping, paths: [path] },
    { handle },
  );
}

async function failed(host: CatchUpHost, message: string): Promise<false> {
  await host.alert({ title: CATCH_UP_HERE.failed, description: message });
  return false;
}
