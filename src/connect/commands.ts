import type { Menu, Plugin } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import { goesLive, isRepoFile, type Place } from "../mapping";
import { STATUS_CARD, STATUS_ROW_BUTTONS } from "../shared/review-flow";
import { isNotLive, type NotePhase, shownPhaseOf, type StatusBoard } from "../status";
import type { NoteFlows } from "./flow";

const OPEN_ITEM = "Open in specgit";
const COPY_LINK_ITEM = "Copy specgit link";
const OPEN_COMMENTS_ITEM = "Open comments in specgit";

export interface CommandHost {
  openNote(): string | null;
  placeOf(path: string): Place;
  status: StatusBoard;
  flows: NoteFlows;
  stayConnected?: () => boolean;
  signedIn?: () => boolean;
  openComments?: (path: string) => void;
}

export function addNoteCommands(plugin: Plugin, host: CommandHost): void {
  const { flows, status } = host;
  const canGoLive = (path: string): boolean => goesLive(host.placeOf(path));
  const hasAddress = (path: string): boolean => isRepoFile(host.placeOf(path));
  const stayOn = (): boolean => host.stayConnected?.() === true;
  const canConnect = (phase: NotePhase, path: string): boolean => phase === "local" || (isNotLive(phase) && status.get(path)?.why === "full");
  const forActiveFile = (
    id: string,
    name: string,
    aliases: string[],
    is: (path: string) => boolean,
    applies: (phase: NotePhase, path: string, checking: boolean) => boolean,
    run: (path: string) => void,
  ): void => {
    plugin.addCommand({
      id,
      name,
      aliases,
      icon: MARK_ICON,
      checkCallback: (checking) => {
        const path = host.openNote();
        if (path === null || !is(path) || !applies(shownPhaseOf(status.get(path)), path, checking)) return false;
        if (!checking) run(path);
        return true;
      },
    });
  };
  forActiveFile("connect-live", STATUS_CARD.connect, ["collaborate", "multiplayer", "co-edit", "share", "live"], canGoLive, (phase, path, checking) => (!checking || !stayOn()) && canConnect(phase, path), (path) => void flows.connect(path));
  forActiveFile("disconnect", STATUS_CARD.disconnect, ["stop live", "leave room", "local"], canGoLive, (phase, _path, checking) => (!checking || !stayOn()) && phase !== "local", (path) => flows.disconnect(path));
  forActiveFile("resume-sync", STATUS_CARD.resumeSync, ["collaborate", "multiplayer", "co-edit", "live", "sync"], canGoLive, (phase, path, checking) => (!checking || stayOn()) && canConnect(phase, path), (path) => void flows.connect(path));
  forActiveFile("work-offline", STATUS_CARD.workOffline, ["pause", "local", "stop live", "offline"], canGoLive, (phase, _path, checking) => (!checking || stayOn()) && phase !== "local", (path) => flows.disconnect(path));
  forActiveFile("open-in-specgit", STATUS_ROW_BUTTONS["open-web"], ["browser", "web", "github"], hasAddress, () => true, (path) => void flows.openInSpecgit(path));
  forActiveFile("copy-link", STATUS_CARD.copyLink, ["share", "url", "copy url", "web link"], hasAddress, () => true, (path) => void flows.copyLink(path));

  const decorated = new WeakSet<Menu>();
  const addMenuItems = (menu: Menu, path: string): void => {
    if (decorated.has(menu) || !hasAddress(path)) return;
    decorated.add(menu);
    const add = (title: string, run: () => void): void => {
      menu.addItem((item) => {
        if (typeof item.setSection === "function") item.setSection("specgit");
        return item.setTitle(title).setIcon(MARK_ICON).onClick(run);
      });
    };
    add(OPEN_ITEM, () => void flows.openInSpecgit(path));
    add(COPY_LINK_ITEM, () => void flows.copyLink(path));
    if (host.signedIn?.() === true) {
      const place = host.placeOf(path);
      if (goesLive(place)) {
        const phase = shownPhaseOf(status.get(path));
        if (canConnect(phase, path)) add(stayOn() ? STATUS_CARD.resumeSync : STATUS_CARD.connect, () => void flows.connect(path));
        else if (phase !== "local") add(stayOn() ? STATUS_CARD.workOffline : STATUS_CARD.disconnect, () => flows.disconnect(path));
      }
      if (host.openComments && (place.kind === "note" || place.kind === "board")) {
        const openComments = host.openComments;
        add(OPEN_COMMENTS_ITEM, () => openComments(path));
      }
    }
  };

  plugin.registerEvent(plugin.app.workspace.on("file-menu", (menu, file) => addMenuItems(menu, file.path)));
  plugin.registerEvent(
    plugin.app.workspace.on("link-menu", (menu, link, sourcePath, file) => {
      const hash = link.indexOf("#");
      const linkpath = hash === -1 ? link : link.slice(0, hash);
      const target = file ?? plugin.app.metadataCache?.getFirstLinkpathDest?.(linkpath, sourcePath) ?? null;
      if (target) addMenuItems(menu, target.path);
    }),
  );
}
