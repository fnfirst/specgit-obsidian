import { useEffect, useRef, useState } from "preact/hooks";
import { onUntitledQuietEnd, untitledCreateRemainingMs } from "../changes/local-new";
import { saysReconnecting } from "../panel/model";
import type { NoteHintState } from "../panel/note-hint";
import { NEVER, useWatch } from "../panel/use-watch";
import { StatusPanel, type StatusPanelModel } from "../shared/status-panel";
import { LiveSaid, type LiveSeen } from "./live-said";
import { type ChangesActions, NotInstalled } from "./not-installed";
import type { StatusController, StatusView } from "./controller";

export function StatusPanelTab({ controller, view, actions }: { controller: StatusController; view: StatusView | null; actions: ChangesActions }) {
  const [, tick] = useState(0);
  const lastBuilt = useRef<{ controller: StatusController; model: StatusPanelModel; holdPill: boolean } | null>(null);
  const scheduleRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: number | null = null;
    const clear = (): void => {
      if (timer === null) return;
      window.clearTimeout(timer);
      timer = null;
    };
    const fire = (): void => {
      timer = null;
      if (!alive) return;
      const left = untitledCreateRemainingMs();
      if (left > 0) {
        timer = window.setTimeout(fire, left);
        return;
      }
      tick((n) => n + 1);
    };
    const schedule = (): void => {
      if (!alive) return;
      const wait = untitledCreateRemainingMs();
      if (wait === 0) {
        clear();
        tick((n) => n + 1);
        return;
      }
      if (timer === null) timer = window.setTimeout(fire, wait);
    };
    scheduleRef.current = schedule;
    const stop = controller.subscribe(schedule);
    const stopQuiet = onUntitledQuietEnd(() => {
      if (!alive || timer === null || untitledCreateRemainingMs() > 0) return;
      clear();
      tick((n) => n + 1);
    });
    return () => {
      alive = false;
      scheduleRef.current = null;
      clear();
      stop();
      stopQuiet();
    };
  }, [controller]);
  const wait = untitledCreateRemainingMs();
  const viewPath = view?.state.note?.path ?? view?.state.file?.path ?? null;
  const samePinnedPath = lastBuilt.current !== null && (lastBuilt.current.model.pinned?.id ?? null) === viewPath;
  const deferBuild = wait > 0 && lastBuilt.current?.controller === controller && (view === null || samePinnedPath);
  useEffect(() => {
    if (deferBuild) scheduleRef.current?.();
  }, [deferBuild, view]);
  const watched = deferBuild ? null : controller.unchangedPath(view);
  const phase = controller.phase();
  useEffect(() => (watched === null ? undefined : controller.watchUnchanged(watched)), [controller, watched, phase]);
  const unread = deferBuild ? null : controller.unreadPath(view);
  useEffect(() => {
    if (unread !== null) controller.readRow(unread);
  }, [controller, unread]);
  const hint = view?.actions.noteHint;
  const hintState = useWatch(hint?.subscribe ?? NEVER, () => (hint && view ? hint.view(view.state) : null));
  const hinted = useRef<{ from: StatusPanelModel; state: NoteHintState; close: () => void; model: StatusPanelModel } | null>(null);
  const unseen = controller.notSeen();
  if (phase === "not-installed" || unseen) return <NotInstalled actions={actions} unseen={unseen} />;
  let model: StatusPanelModel;
  let holdPill: boolean;
  if (deferBuild) {
    ({ model, holdPill } = lastBuilt.current!);
  } else {
    const built = controller.build(view);
    model = built.model;
    holdPill = built.holdPill === true;
    lastBuilt.current = { controller, model, holdPill };
  }
  const quiet = phase === "rate-limited" || (view?.state.note != null && view.state.cameIn !== null);
  const pinned = model.pinned ?? null;
  if (hint && hintState !== null && !quiet && pinned?.plugin) {
    const kept = hinted.current;
    if (kept && kept.from === model && kept.state === hintState && kept.close === hint.close) {
      model = kept.model;
    } else {
      const from = model;
      model = { ...from, pinned: { ...pinned, plugin: { ...pinned.plugin, hint: { state: hintState, onClose: hint.close } } } };
      hinted.current = { from, state: hintState, close: hint.close, model };
    }
  }
  if (view && saysReconnecting(view.state)) model = { ...model, offlineSaidAbove: true };
  const plugin = pinned?.plugin ?? null;
  const seen: LiveSeen | null = pinned !== null && plugin !== null ? { id: pinned.id, joining: plugin.joining === true, live: plugin.connected && plugin.joining !== true && model.readOnly !== true } : null;
  return (
    <div class="sp-theme-obsidian specgit-status-panel" data-testid="status-panel" data-pill={holdPill ? "held" : undefined}>
      <StatusPanel model={model} host={controller.host} />
      <LiveSaid seen={seen} />
    </div>
  );
}
