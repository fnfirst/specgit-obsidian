import type { ChangesPhase } from "../changes/model-types";

interface LaunchHeldDeps {
  stayHolds(path: string): boolean;
  isLocallyCreated(path: string): boolean;
  phase(): ChangesPhase;
  hasContent(path: string): boolean;
  hasActiveRoom(path: string): boolean;
}

export function launchHeldFor(deps: LaunchHeldDeps): (path: string, parked?: boolean) => boolean {
  return (path, parked = false) => {
    if (parked || !deps.stayHolds(path) || deps.isLocallyCreated(path) || deps.hasActiveRoom(path)) return false;
    const phase = deps.phase();
    if (phase === "offline" || phase === "rate-limited" || phase === "not-installed") return false;
    return deps.hasContent(path);
  };
}
