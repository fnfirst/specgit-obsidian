import { BUSY_WORDS, type OperationHandle } from "../shared/review-flow";
import { specFromDoing } from "../status/op-wiring";
import type { ChangesModel, Doing } from "./model";
import type { ChangeRow } from "./model-types";

type SettleText = (path: string) => Promise<void>;

async function look(model: ChangesModel, path: string, settleText: SettleText, doing: Omit<Doing, "paths">): Promise<ChangeRow | undefined> {
  const handle = model.operations.registerExternal(specFromDoing({ ...doing, paths: [path] }));
  try {
    await settleText(path);
    await model.refresh({ fresh: true });
    if (!model.row(path)) await model.refresh({ fresh: true });
  } finally {
    handle.finish();
  }
  return model.row(path);
}

export async function rowAfterLook(model: ChangesModel, path: string, settleText: SettleText, doing: Omit<Doing, "paths"> = { words: BUSY_WORDS.submit, kind: "submit" }, adopt = true): Promise<ChangeRow | undefined> {
  if (model.row(path)) return undefined;
  const foreign = model.isForeign(path);
  if (!foreign && !model.hasUnsentChange(path)) return undefined;
  if (foreign && !adopt) return undefined;
  if (foreign) model.adoptForeign(path);
  return look(model, path, settleText, doing);
}

export type ChangesRowLookup = { status: "found"; row: ChangeRow; handle?: OperationHandle } | { status: "busy" } | { status: "none" };

export async function rowForChangesView(model: ChangesModel, path: string, settleText: SettleText): Promise<ChangesRowLookup> {
  const handle = model.operations?.tryStart({ kind: "show-changes", scope: "action", entities: [`show-changes:${path}`], source: "user", phase: "preflight" });
  if (model.operations && handle === null) return { status: "busy" };
  let handedOff = false;
  try {
    await settleText(path);
    if (!model.row(path)) {
      await model.refresh({ fresh: true });
      if (!model.row(path)) await model.refresh({ fresh: true });
    }
    const row = model.row(path);
    if (!row) return { status: "none" };
    handedOff = true;
    return { status: "found", row, ...(handle ? { handle } : {}) };
  } finally {
    if (!handedOff) handle?.finish();
  }
}

export async function lookBeforeDiscard(model: ChangesModel, settleText: SettleText, words: string): Promise<void> {
  for (const path of model.unsentPaths()) if (!model.row(path)) await look(model, path, settleText, { words });
}
