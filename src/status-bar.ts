import { Platform, type Plugin, setIcon, setTooltip } from "obsidian";
import { MARK_ICON } from "./brand/mark";
import { deferDuringUntitled } from "./changes/local-new";
import { isBasePath } from "./mapping";
import { forBase } from "./shared/review-flow";
import { type NotePhase, phaseOf, shownPhaseOf, type StatusBoard, statusText, statusTip, wordFor } from "./status";

export interface StatusBarPorts {
  board: StatusBoard;
  openPanel: () => void;
  isRemoteDeleted: (path: string) => boolean;
  onRemoteDeleted: (fn: () => void) => () => void;
  joinsByItself: (path: string, phase: NotePhase) => boolean;
}

export function showStatusBar(plugin: Plugin, ports: StatusBarPorts): void {
  const { board, openPanel, isRemoteDeleted, onRemoteDeleted, joinsByItself } = ports;
  if (Platform.isMobile) return;
  const item = plugin.addStatusBarItem();
  item.addClass("specgit-status-item", "mod-clickable");
  plugin.registerDomEvent(item, "click", openPanel);
  let rendered = "\n\n0";
  let wordsEl: HTMLElement | null = null;
  let expiry: number | null = null;
  const read = (): { words: string; tip: string; live: boolean } => {
    const active = plugin.app.workspace.getActiveFile()?.path ?? "";
    const status = active && isRemoteDeleted(active) ? { phase: "locked" as const, online: false, readOnly: false, others: 0, why: "deleted" as const } : board.get(active);
    const asks = isBasePath(active) && status?.choosing === true;
    const joins = active !== "" && !asks && joinsByItself(active, phaseOf(status));
    const words = statusText(status, joins);
    const tip = words === "" ? "" : forBase(statusTip(joins && shownPhaseOf(status) === "local" ? { phase: "joining" } : (status ?? { phase: "local" })), isBasePath(active));
    const live = !joins && status !== undefined && wordFor(status) === "Live" && !status.readOnly;
    if (joins && expiry === null) expiry = window.setTimeout(() => ((expiry = null), show()), 1_000);
    return { words, tip, live };
  };
  const show = (): void => {
    const { words, tip, live } = read();
    const signature = `${words}\n${tip}\n${live ? "1" : "0"}`;
    if (signature === rendered) return;
    rendered = signature;
    item.empty();
    wordsEl = null;
    if (words === "") return;
    setIcon(item.createSpan({ cls: "specgit-status-mark" }), MARK_ICON);
    wordsEl = item.createSpan({ text: words, cls: "specgit-status-words" }) ?? null;
    setTooltip(item, tip, { placement: "top" });
    item.toggleClass("is-live", live);
  };
  const patch = (): void => {
    if (!wordsEl) return;
    const now = read();
    if (now.words === "" || wordsEl.textContent === now.words) return;
    wordsEl.textContent = now.words;
    setTooltip(item, now.tip, { placement: "top" });
    item.toggleClass("is-live", now.live);
  };
  plugin.register(() => (expiry === null ? undefined : window.clearTimeout(expiry)));
  const deferredShow = deferDuringUntitled(plugin, show);
  const scheduleShow = (): void => {
    patch();
    deferredShow();
  };
  plugin.register(board.subscribe(scheduleShow));
  plugin.register(onRemoteDeleted(scheduleShow));
  plugin.registerEvent(plugin.app.workspace.on("file-open", scheduleShow));
  plugin.registerEvent(plugin.app.workspace.on("active-leaf-change", scheduleShow));
}
