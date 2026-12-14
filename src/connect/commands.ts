import type { Plugin } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import { isRepoFile, type Place } from "../mapping";
import { STATUS_CARD, STATUS_ROW_BUTTONS } from "../shared/review-flow";
import { isNotLive, type NotePhase, type StatusBoard } from "../status";
import type { NoteFlows } from "./flow";

const OPEN_ITEM = "Open in specgit";
const COPY_LINK_ITEM = "Copy specgit link";

export interface CommandHost {
  openNote(): string | null;
  placeOf(path: string): Place;
  status: StatusBoard;
  flows: NoteFlows;
  stayConnected?: () => boolean;
}

export function addNoteCommands(plugin: Plugin, host: CommandHost): void {
  const { flows, status } = host;
  const isNote = (path: string): boolean => host.placeOf(path).kind === "note";
  const hasAddress = (path: string): boolean => isRepoFile(host.placeOf(path));
  const stayOn = (): boolean => host.stayConnected?.() === true;
  const canConnect = (phase: NotePhase, path: string): boolean => phase === "local" || (isNotLive(phase) && status.get(path)?.why === "full");
  const forActiveFile = (
    id: string,
    name: string,
    is: (path: string) => boolean,
    applies: (phase: NotePhase, path: string, checking: boolean) => boolean,
    run: (path: string) => void,
  ): void => {
    plugin.addCommand({
      id,
      name,
      icon: MARK_ICON,
      checkCallback: (checking) => {
        const path = host.openNote();
        if (path === null || !is(path) || !applies(status.phaseOf(path), path, checking)) return false;
        if (!checking) run(path);
        return true;
      },
    });
  };
  forActiveFile("connect-live", STATUS_CARD.connect, isNote, (phase, path, checking) => (!checking || !stayOn()) && canConnect(phase, path), (path) => void flows.connect(path));
  forActiveFile("disconnect", STATUS_CARD.disconnect, isNote, (phase, _path, checking) => (!checking || !stayOn()) && phase !== "local", (path) => flows.disconnect(path));
  forActiveFile("resume-sync", STATUS_CARD.resumeSync, isNote, (phase, path, checking) => (!checking || stayOn()) && canConnect(phase, path), (path) => void flows.connect(path));
  forActiveFile("work-offline", STATUS_CARD.workOffline, isNote, (phase, _path, checking) => (!checking || stayOn()) && phase !== "local", (path) => flows.disconnect(path));
  forActiveFile("open-in-specgit", STATUS_ROW_BUTTONS["open-web"], hasAddress, () => true, (path) => void flows.openInSpecgit(path));
  forActiveFile("copy-link", STATUS_CARD.copyLink, hasAddress, () => true, (path) => void flows.copyLink(path));

  plugin.registerEvent(
    plugin.app.workspace.on("file-menu", (menu, file) => {
      if (!hasAddress(file.path)) return;
      menu.addItem((item) =>
        item
          .setTitle(OPEN_ITEM)
          .setIcon(MARK_ICON)
          .onClick(() => void flows.openInSpecgit(file.path)),
      );
      menu.addItem((item) =>
        item
          .setTitle(COPY_LINK_ITEM)
          .setIcon(MARK_ICON)
          .onClick(() => void flows.copyLink(file.path)),
      );
    }),
  );
}
