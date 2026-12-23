import { useEffect, useState } from "react";
import { STATUS_GITHUB_LOST, STATUS_OFFLINE, STATUS_OFFLINE_READ_ONLY, STATUS_RECONNECT, STATUS_RETRY, STATUS_UNREACHABLE } from "../review-flow";
import { SLOW_LOOK_MS, type Band, type Retry } from "./bands";
import { useSay } from "./say";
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

function OfflineBand({ model, retry, last }: { model: StatusPanelModel; retry: Retry; last: boolean }) {
  const say = useSay();
  return model.githubLost ? (
    <div className={cx("sp-band sp-offline sp-unreachable", last && "sp-band-last")} role="status" data-testid="sp-github-lost">
      <span className="sp-unreachable-text">{say(STATUS_GITHUB_LOST)}</span>
      <ActionBtn className="sp-link" off={false} onPress={() => model.githubLost?.reconnect()}>
        {say(STATUS_RECONNECT)}
      </ActionBtn>
    </div>
  ) : model.unreachable && !model.accessLost ? (
    <div className={cx("sp-band sp-offline sp-unreachable", last && "sp-band-last")} role="status" data-testid="sp-unreachable">
      <span className="sp-unreachable-text">{say(STATUS_UNREACHABLE)}</span>
      {model.loadFailed ? null : (
        <ActionBtn className="sp-link" off={retry.off} onPress={() => retry.press()}>
          {say(STATUS_RETRY)}
        </ActionBtn>
      )}
    </div>
  ) : (
    <div className={cx("sp-band sp-offline", last && "sp-band-last")} role="status" data-testid={model.accessLost ? "sp-access-lost" : undefined}>
      {say(model.accessLost ?? (model.offlineReadOnly ? STATUS_OFFLINE_READ_ONLY : STATUS_OFFLINE))}
    </div>
  );
}

const onlyOffline = (model: StatusPanelModel): boolean => !(model.offlineReadOnly || model.accessLost || model.githubLost || model.unreachable);

export const offlineBand = (model: StatusPanelModel, retry: Retry): Band<"offline"> => ({
  key: "offline",
  shown: !!(model.offline || model.accessLost || model.unreachable) && !(model.offlineSaidAbove && onlyOffline(model)),
  draw: (last) => <OfflineBand model={model} retry={retry} last={last} />,
});
