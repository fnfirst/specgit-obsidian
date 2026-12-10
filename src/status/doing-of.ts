import type { ChangesState } from "../changes/model";
import type { Acting, StatusDoing, StatusItem } from "../shared/status-panel";
import { doingFromLedger } from "./op-wiring";

export function doingOf(state: ChangesState, acting: Acting | null | undefined, items: readonly StatusItem[], activePath: string | null): StatusDoing | undefined {
  return doingFromLedger(state, acting, items, activePath);
}
