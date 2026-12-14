import type { PluginHint } from "../shared/status-panel";
import { phaseOf } from "../status";
import type { PanelState } from "./model";

export const NOTE_HINT_KEY = "specgit-note-hint-retired";

interface NoteHintWorld {
  loadLocalStorage(key: string): unknown;
  saveLocalStorage(key: string, value: unknown): void;
}

export type NoteHintState = PluginHint["state"];

export interface NoteHint {
  view(panel: PanelState): NoteHintState | null;
  observe(panel: PanelState): void;
  close: () => void;
  subscribe: (listener: () => void) => () => void;
}

const shown = (panel: PanelState): boolean => panel.note !== null && panel.signedIn && panel.mapped && panel.remoteDeleted !== true && panel.status?.choosing !== true;

const healthyLive = (panel: PanelState): boolean => shown(panel) && phaseOf(panel.status) === "live" && panel.status?.online === true && panel.status.readOnly !== true;

export function noteHint(world: NoteHintWorld): NoteHint {
  const listeners = new Set<() => void>();
  let retired: boolean | null = null;
  let lingering: string | null = null;
  const isRetired = (): boolean => {
    if (retired === null) {
      try {
        retired = world.loadLocalStorage(NOTE_HINT_KEY) === true;
      } catch {
        retired = false;
      }
    }
    return retired;
  };
  const retire = (): boolean => {
    if (isRetired()) return false;
    retired = true;
    try {
      world.saveLocalStorage(NOTE_HINT_KEY, true);
    } catch {
      return true;
    }
    return true;
  };
  const notify = (): void => listeners.forEach((listener) => listener());
  const close = (): void => {
    const changed = retire() || lingering !== null;
    lingering = null;
    if (changed) notify();
  };
  return {
    view(panel) {
      if (!shown(panel) || panel.stay) return null;
      switch (phaseOf(panel.status)) {
        case "local":
          return panel.status?.paused === true || isRetired() ? null : "local";
        case "joining":
          return isRetired() ? null : "connecting";
        case "live":
          return healthyLive(panel) && (!isRetired() || lingering === panel.note?.path) ? "live" : null;
        default:
          return null;
      }
    },
    observe(panel) {
      let changed = false;
      if (lingering !== null && (panel.stay || !healthyLive(panel) || panel.note?.path !== lingering)) {
        lingering = null;
        changed = true;
      }
      if (panel.stay) changed = retire() || changed;
      else if (healthyLive(panel) && retire()) {
        lingering = panel.note?.path ?? null;
        changed = true;
      }
      if (changed) notify();
    },
    close,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
