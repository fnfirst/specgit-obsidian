import { BUSY_WORDS } from "../shared/review-flow";
import type { ChangesModel, Doing } from "./model";
import type { ChangeRow } from "./model-types";

type SettleText = (path: string) => Promise<void>;

async function look(model: ChangesModel, path: string, settleText: SettleText, doing: Omit<Doing, "paths">): Promise<ChangeRow | undefined> {
  model.setBusy(true, { ...doing, paths: [path] });
  try {
    await settleText(path);
    await model.refresh({ fresh: true });
    if (!model.row(path)) await model.refresh({ fresh: true });
  } finally {
    model.setBusy(false);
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

export async function lookBeforeDiscard(model: ChangesModel, settleText: SettleText, words: string): Promise<void> {
  for (const path of model.unsentPaths()) if (!model.row(path)) await look(model, path, settleText, { words });
}
