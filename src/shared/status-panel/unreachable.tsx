import { useEffect, useState } from "react";
import { STATUS_OFFLINE, STATUS_OFFLINE_READ_ONLY, STATUS_RETRY, STATUS_UNREACHABLE } from "../review-flow";
import { SLOW_LOOK_MS, type Band, type Retry } from "./bands";
import { ActionBtn, cx } from "./shared";
import type { StatusPanelModel } from "./types";

function useSlowClock(running: boolean): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!running) {
      setLate(false);
      return;
    }
    const timer = window.setTimeout(() => setLate(true), SLOW_LOOK_MS);
    return () => window.clearTimeout(timer);
  }, [running]);
  return running && late;
}

export function useUnreachable(model: StatusPanelModel): { model: StatusPanelModel; slow: boolean } {
  const loading = model.loading === true;
  const slow = useSlowClock(loading);
  const heldSlow = useSlowClock(model.unreachable === true && !loading);
  if (model.unreachable !== true) return { model, slow };
  if (!loading) {
    const { unreachable: _unreachable, ...rest } = model;
    return { model: heldSlow ? model : rest, slow };
  }
  if (!slow || model.pinned) return { model, slow };
  const { loading: _loading, ...rest } = model;
  return { model: { ...rest, offline: true, ...(model.items.length === 0 ? { loadFailed: true } : {}) }, slow: false };
}

export const offlineBand = (model: StatusPanelModel, retry: Retry): Band<"offline"> => ({
  key: "offline",
  shown: !!(model.offline || model.accessLost || model.unreachable),
  draw: (last) =>
    model.unreachable && !model.accessLost ? (
      <div className={cx("sp-band sp-offline sp-unreachable", last && "sp-band-last")} role="status" data-testid="sp-unreachable">
        <span className="sp-unreachable-text">{STATUS_UNREACHABLE}</span>
        {model.loadFailed ? null : (
          <ActionBtn className="sp-link" off={retry.off} onPress={() => retry.press()}>
            {STATUS_RETRY}
          </ActionBtn>
        )}
      </div>
    ) : (
      <div className={cx("sp-band sp-offline", last && "sp-band-last")} role="status" data-testid={model.accessLost ? "sp-access-lost" : undefined}>
        {model.accessLost ?? (model.offlineReadOnly ? STATUS_OFFLINE_READ_ONLY : STATUS_OFFLINE)}
      </div>
    ),
});
