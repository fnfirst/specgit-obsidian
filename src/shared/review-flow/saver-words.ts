export type SaverReason =
  | "no_writer"
  | "no_credential"
  | "no_access"
  | "plan_limit"
  | "behind"
  | "no_lineage"
  | "uncompared"
  | "ended"
  | "unavailable"
  | "unsupported"
  | "bad_name";

export interface SaverWaiting {
  state: "waiting";
  reason: SaverReason | null;
  at: number;
  retryAt: number | null;
}

export interface SaverStatus {
  state: "saved" | "waiting";
  reason: SaverReason | null;
  at: number;
  retryAt: number | null;
}

export const SAVER_PAUSED_LABEL = "Saving paused";

export function saverWaitingLine(reason: string | null | undefined, noun: "document" | "note" | "board" | "base" = "document"): string {
  switch (reason) {
    case "no_credential":
      return "Your GitHub connection expired. Reconnect GitHub so specgit can save again.";
    case "no_access":
      return "Your GitHub account doesn't have permission to edit here anymore, so specgit can't save your changes.";
    case "plan_limit":
      return "This account reached its plan limit.";
    case "behind":
      return "Newer changes landed on GitHub first. Catch up before saving again.";
    case "no_lineage":
    case "uncompared":
      return `specgit needs a fresh copy from GitHub before saving. Reload this ${noun} to reconnect.`;
    case "bad_name":
      return `Some devices can't open a file with this name. Rename this ${noun} to save it to GitHub.`;
    case "ended":
      return noun === "note"
        ? "This review was closed on GitHub. Your changes stay in this vault."
        : "This review was closed on GitHub. Your changes stay here until you close this tab.";
    default:
      return "specgit couldn't save to GitHub just now. Your changes are safe here, and it will try again in a moment.";
  }
}
