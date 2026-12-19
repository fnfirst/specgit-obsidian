import type { StayDrafts } from "./draft-state";
import type { StayConnected } from "./engine";

export function createStaySwitchGate(deps: {
  settleMs: number;
  settings: () => { stayConnected: boolean; stayDrafts: StayDrafts };
  switchFenced?: () => boolean;
  identity: () => string;
  currentIdentity: () => string;
  getEngine: () => StayConnected | null;
  setEngine: (next: StayConnected | null) => void;
  createEngine: () => StayConnected;
  stopOneShots: () => void;
  defaultsChanged: () => void;
  registerCleanup: (cleanup: () => void) => void;
}): { sync: () => void; settingsChanged: () => void; switchChanged: () => void } {
  let moving = false;
  let settling: number | undefined;
  deps.registerCleanup(() => window.clearTimeout(settling));

  const fenceActiveEngine = (wanted: boolean, clearTimer: boolean): boolean => {
    if (deps.switchFenced?.() !== true) return false;
    if (clearTimer) {
      window.clearTimeout(settling);
      settling = undefined;
    }
    if (wanted) moving = true;
    const engine = deps.getEngine();
    if (engine !== null) {
      if (wanted) engine.stop();
      else engine.disable();
      deps.setEngine(null);
    }
    deps.defaultsChanged();
    return true;
  };

  const sync = (): void => {
    window.clearTimeout(settling);
    settling = undefined;
    const wanted = deps.settings().stayConnected;
    if (fenceActiveEngine(wanted, false)) return;
    moving = false;
    let engine = deps.getEngine();
    if (engine && deps.currentIdentity() !== deps.identity()) {
      engine.stop();
      engine = null;
      deps.setEngine(null);
    }
    if (wanted && !engine) {
      deps.stopOneShots();
      engine = deps.createEngine();
      deps.setEngine(engine);
    }
    if (wanted) engine?.enable();
    else if (engine) {
      engine.stop();
      deps.setEngine(null);
    }
    deps.defaultsChanged();
  };

  let lastWanted = deps.settings().stayConnected;
  let lastDrafts = deps.settings().stayDrafts;
  const settingsChanged = (): void => {
    window.clearTimeout(settling);
    settling = undefined;
    const { stayConnected: wanted, stayDrafts: drafts } = deps.settings();
    const flipped = wanted !== lastWanted;
    const draftsChanged = drafts !== lastDrafts;
    lastWanted = wanted;
    lastDrafts = drafts;
    if (fenceActiveEngine(wanted, false)) return;
    let engine = deps.getEngine();
    if (engine !== null && deps.currentIdentity() !== deps.identity()) {
      moving = true;
      if (wanted) engine.stop();
      else engine.disable();
      engine = null;
      deps.setEngine(null);
    }
    if (!flipped && (wanted === (engine !== null) || (moving && wanted))) {
      if (draftsChanged && wanted) deps.defaultsChanged();
      if (!draftsChanged || moving) settling = window.setTimeout(sync, deps.settleMs);
    } else sync();
  };

  const switchChanged = (): void => {
    const wanted = deps.settings().stayConnected;
    if (fenceActiveEngine(wanted, true)) return;
    const engine = deps.getEngine();
    if (wanted && engine === null) {
      if (settling !== undefined) return;
      if (moving) settling = window.setTimeout(sync, deps.settleMs);
      else sync();
    } else if (!wanted && engine !== null) {
      sync();
    }
  };

  return { sync, settingsChanged, switchChanged };
}
