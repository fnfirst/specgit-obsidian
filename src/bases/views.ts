import { type App, type BasesEntry, BasesView, Keymap, type Plugin, type QueryController } from "obsidian";
import { holdBaseViews } from "./registry";
import { type BaseRow, chartBars, datedView, dayLabel, localDay, monthLabel } from "./model";
import { drawInPieces, type Section } from "./pieces";
import { inSlices, type Steps } from "./slices";
import { BASE_VIEW_NAMES, BASE_WORDS, type BaseViewKind } from "./words";

const ICONS: Record<BaseViewKind, string> = { calendar: "lucide-calendar", timeline: "lucide-gantt-chart", chart: "lucide-bar-chart-3" };

interface BaseViewsDeps {
  openInSpecgit: (path: string) => void;
}

function baseFileOf(app: App, el: HTMLElement): string | null {
  const leaf = app.workspace.getLeavesOfType("bases").find((one) => one.view.containerEl.contains(el));
  return (leaf?.view as { file?: { path: string } } | undefined)?.file?.path ?? null;
}

const textOf = (entry: BasesEntry, property: string): string | null => {
  const value = entry.getValue(property as Parameters<BasesEntry["getValue"]>[0]);
  const text = value === null ? "" : value.toString();
  return text === "" || text === "null" ? null : text;
};

function rowOf(app: App, entry: BasesEntry): BaseRow {
  return {
    path: entry.file.path,
    name: entry.file.basename,
    read: (property) => textOf(entry, property),
    properties: app.metadataCache.getFileCache(entry.file)?.frontmatter ?? {},
  };
}

interface Drawing {
  signature: unknown;
  draw(body: HTMLElement, top: number, focused: string | undefined): Steps<void> | undefined;
}

function baseViewClass() {
  class SpecgitBaseView extends BasesView {
    private readonly root: HTMLElement;
    private readonly head: HTMLElement;
    private readonly body: HTMLElement;
    private drawn = "";
    private stop: (() => void) | null = null;
    private stopPieces: (() => void) | null = null;

    constructor(
      controller: QueryController,
      parent: HTMLElement,
      private readonly kind: BaseViewKind,
      private readonly deps: BaseViewsDeps,
    ) {
      super(controller);
      this.root = parent.createDiv({ cls: "specgit-base-view" });
      this.head = this.root.createDiv({ cls: "specgit-base-head" });
      this.body = this.root.createDiv({ cls: "specgit-base-body" });
    }

    get type(): string {
      return this.kind;
    }

    override onunload(): void {
      this.stop?.();
      this.stopPieces?.();
      this.root.remove();
    }

    override onDataUpdated(): void {
      this.drawHead();
      this.stop?.();
      this.stop = inSlices(this.draw());
    }

    private *draw(): Steps<void> {
      const next = this.kind === "chart" ? this.chart() : yield* this.dated(this.kind);
      const signature = JSON.stringify(next.signature);
      if (signature === this.drawn) return;
      yield;
      const top = this.body.scrollTop;
      const active = this.body.ownerDocument.activeElement;
      const focused = active && this.body.contains(active) ? (active.getAttribute("data-path") ?? undefined) : undefined;
      this.drawn = signature;
      this.stopPieces?.();
      this.stopPieces = null;
      const rest = next.draw(this.body, top, focused);
      if (!rest) return;
      this.drawn = "";
      yield* rest;
      this.drawn = signature;
    }

    private drawHead(): void {
      const file = baseFileOf(this.app, this.root);
      const link = this.head.querySelector<HTMLElement>(".specgit-base-open");
      if (file === null) return void link?.remove();
      if (link) return;
      const button = this.head.createEl("button", { cls: "specgit-base-open", text: BASE_WORDS.open });
      button.addEventListener("click", () => {
        const now = baseFileOf(this.app, this.root);
        if (now !== null) this.deps.openInSpecgit(now);
      });
    }

    private note(parent: HTMLElement, path: string, name: string): HTMLButtonElement {
      const button = parent.createEl("button", { cls: "specgit-base-note" });
      button.dataset.path = path;
      button.createSpan({ cls: "specgit-base-name", text: name });
      button.title = name;
      button.addEventListener("click", (event) => void this.app.workspace.openLinkText(path, "", Keymap.isModEvent(event)));
      return button;
    }

    private *dated(kind: "calendar" | "timeline"): Steps<Drawing> {
      const rows = this.data.data.map((entry) => rowOf(this.app, entry));
      const view = yield* datedView(kind, { date: this.config.get("dateProperty"), end: this.config.get("endDateProperty") }, rows, localDay(new Date()));
      type Row = { path: string; name: string; start?: string; end?: string | null; late?: boolean; warning?: string };
      const row = (parent: HTMLElement, item: Row): void => {
        const button = this.note(parent, item.path, item.name);
        if (item.start === undefined) return;
        button.createSpan({ cls: "specgit-base-when", text: item.end ? `${dayLabel(item.start)} to ${dayLabel(item.end)}` : dayLabel(item.start) });
        if (item.warning) button.createSpan({ cls: "specgit-base-warning", text: item.warning });
        if (item.late) {
          button.addClass("is-late");
          button.createSpan({ cls: "specgit-base-late", text: BASE_WORDS.overdue });
        }
      };
      const sections: Section<Row>[] = view.months.map((month) => ({ title: monthLabel(month.month), items: month.items }));
      if (view.undated.length > 0) sections.push({ title: BASE_WORDS.noDate, items: view.undated });
      const keep = (stop: () => void): void => {
        this.stopPieces = stop;
      };
      return {
        signature: view,
        draw(body, top, focused) {
          if (rows.length === 0) {
            body.replaceChildren(createDiv({ cls: "specgit-base-empty", text: BASE_WORDS.empty }));
            return undefined;
          }
          keep(drawInPieces(body, sections, row, top, focused));
          if (view.property === null) body.prepend(createDiv({ cls: "specgit-base-empty", text: BASE_WORDS.noDateProperty }));
          return undefined;
        },
      };
    }

    private chart(): Drawing {
      const grouped = this.data.groupedData;
      const isGrouped = grouped.some((group) => group.hasKey()) || grouped.length > 1;
      const bars = chartBars(grouped.map((group) => ({ label: group.hasKey() ? String(group.key) : "", count: group.entries.length })), BASE_WORDS.noValue);
      const total = this.data.data.length;
      return {
        signature: [isGrouped, bars, total],
        *draw(body) {
          body.replaceChildren();
          if (total === 0) return void body.createDiv({ cls: "specgit-base-empty", text: BASE_WORDS.empty });
          body.createDiv({ cls: "specgit-base-caption", text: BASE_WORDS.count });
          if (!isGrouped) return void body.createDiv({ cls: "specgit-base-total", text: String(total) });
          for (const bar of bars) {
            const row = body.createDiv({ cls: "specgit-base-bar" });
            row.createSpan({ cls: "specgit-base-label", text: bar.label });
            row.createDiv({ cls: "specgit-base-track" }).createDiv({ cls: "specgit-base-fill" }).style.width = `${Math.round(bar.share * 100)}%`;
            row.createSpan({ cls: "specgit-base-count", text: String(bar.count) });
            yield;
          }
        },
      };
    }
  }

  return SpecgitBaseView;
}

export function registerBaseViews(plugin: Plugin, deps: BaseViewsDeps): void {
  if (typeof BasesView !== "function") return;
  const View = baseViewClass();
  const views = holdBaseViews(
    plugin.app,
    (kind) => ({ name: BASE_VIEW_NAMES[kind], icon: ICONS[kind], factory: (controller, el) => new View(controller, el, kind, deps) }),
    (view) => view instanceof View,
  );
  views.claim();
  const changed = views.on(() => views.claim());
  if (changed) plugin.registerEvent(changed);
  plugin.registerEvent(plugin.app.workspace.on("layout-change", () => views.claim()));
  plugin.app.workspace.onLayoutReady(() => views.claim());
  plugin.register(() => views.release());
}
