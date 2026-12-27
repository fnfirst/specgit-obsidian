import type { App, WorkspaceLeaf } from "obsidian";
import { moveToView, paneData, paneFile, paneViewName } from "../base-live/bases-internals";
import { renamedViews, renamesToShow, viewsToLeave } from "../base-live/settings";
import { sameBaseText } from "../changes/same-base";

const LOOKS_MS: readonly number[] = [60, 250, 1_000, 2_000];

export function keepViewShown(app: Pick<App, "workspace">, path: string, before: string, after: string): void {
  const moves = renamesToShow([[...renamedViews(before, after), ...viewsToLeave(before, after)]], after);
  if (moves.length === 0) return;
  const moved = new Set<WorkspaceLeaf>();
  const look = (turn: number): void => {
    const wait = LOOKS_MS[turn];
    if (wait === undefined) return;
    window.setTimeout(() => {
      const shows = app.workspace.getLeavesOfType("bases").filter((leaf) => paneFile(leaf) === path && !moved.has(leaf));
      const lost = shows.flatMap((leaf) => moves.filter(({ from }) => from === paneViewName(leaf)).map(({ to }) => ({ leaf, to })));
      const loaded = lost.filter(({ leaf }) => sameBaseText(paneData(leaf) ?? after, after));
      for (const { leaf, to } of loaded) {
        moved.add(leaf);
        moveToView(leaf, path, to);
      }
      if (loaded.length < lost.length) look(turn + 1);
    }, wait);
  };
  look(0);
}
