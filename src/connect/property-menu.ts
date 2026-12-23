import { type Plugin, requireApiVersion } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import { isRepoFile, type Place } from "../mapping";

interface PropertyMenuDeps {
  openNote(): string | null;
  placeOf(path: string): Place;
  openInSpecgit(path: string): void | Promise<unknown>;
  openStatus(): void | Promise<unknown>;
  openComments(): void | Promise<unknown>;
  hasUnsentOrReview?(path: string): boolean;
}

export function registerPropertyMenu(plugin: Plugin, deps: PropertyMenuDeps): void {
  if (!requireApiVersion("1.16.0")) return;
  plugin.registerEvent(
    plugin.app.workspace.on("property-menu", (menu, properties, source) => {
      if (!properties || properties.length === 0) return;
      const path = deps.openNote();
      if (!path) return;
      const place = deps.placeOf(path);
      if (!isRepoFile(place)) return;
      const add = (title: string, run: () => void): void => {
        menu.addItem((item) => {
          if (typeof item.setSection === "function") item.setSection("specgit");
          return item.setTitle(title).setIcon(MARK_ICON).onClick(run);
        });
      };
      add("Open in specgit", () => void deps.openInSpecgit(path));
      if (source === "property-editor" && place.kind === "note") {
        add("Open comments in specgit", () => void deps.openComments());
      }
      if (deps.hasUnsentOrReview?.(path) === true) {
        add("Show changes in specgit", () => void deps.openStatus());
      }
    }),
  );
}
