import { Platform, type Plugin, setIcon, type TFile } from "obsidian";
import { type NewerSource, newerOnGitHub } from "./newer-count";
import { PANEL_TYPE } from "../panel/view";
import { BASE_WORDS, newerButton, newerLine } from "./words";

interface BasesInside {
  controller?: { results?: ReadonlyMap<unknown, { file?: TFile }> };
}

function shownPaths(view: unknown): string[] {
  const results = (view as BasesInside).controller?.results;
  if (!results) return [];
  return [...results.values()].flatMap((entry) => (typeof entry?.file?.path === "string" ? [entry.file.path] : []));
}

const rowSelector = (path: string): string => `li[data-row-id="${CSS.escape(path)}"], li[data-newer-id="${CSS.escape(path)}"]`;
const FIND_MS = 10_000;

async function showInStatus(plugin: Plugin, reveal: () => Promise<void> | void, paths: readonly string[]): Promise<void> {
  await reveal();
  const panel = plugin.app.workspace.getLeavesOfType(PANEL_TYPE)[0]?.view.containerEl;
  if (!panel) return;
  const show = (): boolean => {
    const fold = panel.querySelector<HTMLElement>('button[aria-controls="sp-fold-newer-items"][aria-expanded="false"]');
    fold?.click();
    const row = paths.map((path) => panel.querySelector<HTMLElement>(rowSelector(path))).find((found) => found !== null);
    if (!row) return false;
    row.scrollIntoView({ block: "nearest" });
    row.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    return true;
  };
  if (show()) return;
  const observer = new MutationObserver(() => {
    if (show()) stop();
  });
  const timer = window.setTimeout(() => stop(), FIND_MS);
  const stop = (): void => {
    observer.disconnect();
    window.clearTimeout(timer);
  };
  observer.observe(panel, { childList: true, subtree: true });
  plugin.register(stop);
}

const LINE = "specgit-base-newer";
const TAP_PX = 44;
const GAP_PX = 4;

function textRight(element: HTMLElement): number {
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  return Math.min(range.getBoundingClientRect().right, element.getBoundingClientRect().right);
}

function roomBeside(line: HTMLElement): number {
  const header = line.parentElement!;
  const title = header.querySelector<HTMLElement>(".view-header-title");
  const actions = header.querySelector<HTMLElement>(".view-actions");
  if (!title || !actions || !header.classList.contains("view-header")) return Number.POSITIVE_INFINITY;
  return actions.getBoundingClientRect().left - textRight(title) - GAP_PX * 2;
}

function placeOnPhone(container: HTMLElement, line: HTMLElement, button: HTMLButtonElement, label: string): void {
  const header = container.querySelector<HTMLElement>(".view-header")!;
  const toolbar = container.querySelector<HTMLElement>(".bases-toolbar");
  const state = `${label}\n${Math.round(header.getBoundingClientRect().width)}\n${header.querySelector(".view-header-title")?.textContent ?? ""}`;
  if (line.dataset.placed === state) return;
  line.dataset.placed = state;
  button.setText(label);
  button.setAttribute("aria-label", label);
  line.removeClass("is-icon");
  header.appendChild(line);
  const wide = button.getBoundingClientRect().width;
  const room = roomBeside(line);
  if (room >= wide) return void line.style.setProperty("right", `${header.getBoundingClientRect().right - header.querySelector(".view-actions")!.getBoundingClientRect().left + GAP_PX}px`);
  line.addClass("is-icon");
  button.empty();
  setIcon(button, "lucide-arrow-down-to-line");
  if (room >= TAP_PX) return void line.style.setProperty("right", `${header.getBoundingClientRect().right - header.querySelector(".view-actions")!.getBoundingClientRect().left + GAP_PX}px`);
  if (!toolbar) return;
  line.style.removeProperty("right");
  toolbar.appendChild(line);
}

export function watchNewerInBases(plugin: Plugin, model: NewerSource, reveal: () => Promise<void> | void): void {
  const { workspace } = plugin.app;
  const watched = new Map<HTMLElement, MutationObserver>();
  let queued = false;
  let alive = true;

  const draw = (container: HTMLElement, view: unknown): void => {
    const header = container.querySelector<HTMLElement>(".view-header");
    const line = container.querySelector<HTMLElement>(`.${LINE}`);
    const phase = model.state().phase;
    if (phase === "signed-out" || phase === "unmapped") return void line?.remove();
    if (!header || phase !== "ready" || !model.draftsShown()) return;
    const newer = newerOnGitHub(model, shownPaths(view));
    if (newer.length === 0) return void line?.remove();
    const words = newerLine(newer.length);
    const drawn = line ?? header.createDiv({ cls: LINE });
    if (!line) {
      header.insertBefore(drawn, header.querySelector(".view-actions"));
      if (!Platform.isPhone) drawn.createSpan({ cls: "specgit-base-newer-words" });
      const button = drawn.createEl("button", { cls: "specgit-base-show" });
      button.addEventListener("click", () => void showInStatus(plugin, reveal, newerOnGitHub(model, shownPaths(view))));
    }
    const button = drawn.querySelector<HTMLButtonElement>(".specgit-base-show")!;
    if (button.title !== words) button.title = words;
    if (Platform.isPhone) return placeOnPhone(container, drawn, button, newerButton(newer.length));
    const said = drawn.querySelector<HTMLElement>(".specgit-base-newer-words")!;
    if (said.textContent !== words) said.setText(words);
    if (button.textContent !== BASE_WORDS.showThem) button.setText(BASE_WORDS.showThem);
  };

  const update = (): void => {
    queued = false;
    if (!alive) return;
    const leaves = workspace.getLeavesOfType("bases");
    const open = new Set(leaves.map((leaf) => leaf.view.containerEl));
    for (const [container, observer] of watched) {
      if (open.has(container)) continue;
      observer.disconnect();
      watched.delete(container);
    }
    for (const leaf of leaves) {
      const container = leaf.view.containerEl;
      const heads = [...container.querySelectorAll<HTMLElement>(".view-header, .bases-header")];
      if (!watched.has(container) && heads.length > 0) {
        const observer = new MutationObserver(schedule);
        for (const head of heads) observer.observe(head, { childList: true, subtree: true, characterData: true });
        watched.set(container, observer);
      }
      draw(container, leaf.view);
    }
  };
  const schedule = (): void => {
    if (queued || !alive) return;
    queued = true;
    window.requestAnimationFrame(update);
  };

  plugin.register(model.subscribe(schedule));
  plugin.registerEvent(workspace.on("layout-change", schedule));
  plugin.registerEvent(workspace.on("active-leaf-change", schedule));
  plugin.registerEvent(workspace.on("resize", schedule));
  workspace.onLayoutReady(schedule);
  plugin.register(() => {
    alive = false;
    for (const [container, observer] of watched) {
      observer.disconnect();
      container.querySelector(`.${LINE}`)?.remove();
    }
    watched.clear();
  });
}
