import { BasesView, Keymap, type Plugin, type QueryController, requireApiVersion, setIcon } from "obsidian";
import { MARK_ICON } from "../brand/mark";
import type { ChangeRow } from "../changes/model";
import { isRepoFile, type Place } from "../mapping";
import { stageLabel, STATUS_PILL_WORDS } from "../shared/review-flow";
import type { NotePhase } from "../status";

const SPECGIT_BASES_VIEW_ID = "specgit-review-queue";

type ReviewQueueFilter = "all" | "active" | "attention";

interface BasesReviewDeps {
  repo(): string;
  signedIn?(): boolean;
  statusReady?(): boolean;
  placeOf(path: string): Place;
  phaseOf(path: string): NotePhase;
  rowFor(path: string): ChangeRow | undefined;
  subscribe(listener: () => void): () => void;
  openInSpecgit(path: string): void | Promise<unknown>;
  openStatus(): void | Promise<unknown>;
}

interface ReviewBadge {
  label: string;
  tone: "draft" | "review" | "ready" | "conflicts" | "local" | "clean";
  attention: boolean;
  active: boolean;
}

function reviewBadgeFor(row: ChangeRow | undefined, inRepo: boolean, statusReady: boolean): ReviewBadge | null {
  if (!inRepo) return null;
  if (!row) return statusReady ? { label: "Up to date", tone: "clean", attention: false, active: false } : null;
  const entry = row.entry;
  if (!entry) return { label: "Unsent change", tone: "local", attention: true, active: true };
  if (entry.stage === "conflicts") return { label: stageLabel(entry.stage), tone: "conflicts", attention: true, active: true };
  if (entry.isDraft || entry.stage === "in_progress") {
    return { label: STATUS_PILL_WORDS.draft, tone: "draft", attention: entry.openComments > 0, active: true };
  }
  if (entry.stage === "waiting" || entry.stage === "auto_publish") {
    return { label: stageLabel(entry.stage), tone: "review", attention: entry.openComments > 0, active: true };
  }
  if (entry.next === "publish") {
    return { label: STATUS_PILL_WORDS.ready, tone: "ready", attention: true, active: true };
  }
  return {
    label: stageLabel(entry.stage),
    tone: "review",
    attention: entry.openComments > 0,
    active: true,
  };
}

function matchesReviewFilter(filter: ReviewQueueFilter, badge: ReviewBadge | null, livePhase: NotePhase): boolean {
  if (filter === "all") return true;
  if (filter === "active") return badge?.active === true || livePhase === "live";
  return badge?.attention === true;
}

class SpecgitReviewBasesView extends BasesView {
  readonly type = SPECGIT_BASES_VIEW_ID;
  private readonly rootEl: HTMLElement;

  constructor(
    controller: QueryController,
    containerEl: HTMLElement,
    private readonly deps: BasesReviewDeps,
  ) {
    super(controller);
    this.rootEl = containerEl.createDiv({ cls: "specgit-bases-view" });
  }

  override onload(): void {
    super.onload();
    this.register(this.deps.subscribe(() => this.render()));
    this.render();
  }

  override onDataUpdated(): void {
    this.render();
  }

  render(): void {
    this.rootEl.empty();
    const rawFilter = this.config?.get("filter");
    const filter: ReviewQueueFilter = rawFilter === "active" || rawFilter === "attention" ? rawFilter : "all";
    const showProps = this.config?.get("showProperties") !== false;
    const order = showProps ? (this.config?.getOrder() ?? []) : [];
    const groups = this.data?.groupedData ?? [];
    const repo = this.deps.repo();
    const signedIn = this.deps.signedIn ? this.deps.signedIn() : true;
    const statusReady = signedIn && (this.deps.statusReady ? this.deps.statusReady() : true);

    const header = this.rootEl.createDiv({ cls: "specgit-bases-header" });
    const titleWrap = header.createDiv({ cls: "specgit-bases-title" });
    setIcon(titleWrap.createSpan({ cls: "specgit-bases-mark" }), MARK_ICON);
    titleWrap.createSpan({ text: repo ? `specgit review queue · ${repo}` : "specgit review queue" });
    header.createEl("button", { text: "Open specgit", cls: "specgit-bases-status-btn", attr: { type: "button" } }, (button) =>
      button.addEventListener("click", () => void this.deps.openStatus()),
    );

    if (!repo) {
      this.rootEl.createDiv({ cls: "specgit-bases-empty", text: "Link a GitHub repository in specgit to see review status here." });
      return;
    }

    if (!signedIn) {
      this.rootEl.createDiv({ cls: "specgit-bases-empty", text: "Sign in to specgit to see review status here." });
    }

    let renderedCount = 0;
    for (const group of groups) {
      const items = group.entries.flatMap((entry) => {
        const path = entry.file.path;
        const inRepo = isRepoFile(this.deps.placeOf(path));
        const row = this.deps.rowFor(path);
        const livePhase = this.deps.phaseOf(path);
        const badge = reviewBadgeFor(row, inRepo, statusReady);
        if (!matchesReviewFilter(filter, badge, livePhase)) return [];
        return [{ entry, path, inRepo, row, livePhase, badge }];
      });
      if (items.length === 0) continue;

      const section = this.rootEl.createDiv({ cls: "specgit-bases-group" });
      if (group.hasKey() && group.key) {
        const keyText = group.key.toString();
        if (keyText && keyText !== "null") section.createDiv({ cls: "specgit-bases-group-title", text: keyText });
      }
      const list = section.createDiv({ cls: "specgit-bases-list" });
      for (const item of items) {
        renderedCount++;
        const card = list.createDiv({ cls: "specgit-bases-row" });
        const main = card.createDiv({ cls: "specgit-bases-row-main" });
        main.createEl("a", { text: item.entry.file.basename, cls: "specgit-bases-link", attr: { href: "#" } }, (link) =>
          link.addEventListener("click", (event) => {
            event.preventDefault();
            void this.app.workspace.openLinkText(item.path, "", Keymap.isModEvent(event));
          }),
        );

        const badges = main.createDiv({ cls: "specgit-bases-badges" });
        if (item.livePhase === "live") {
          badges.createSpan({ cls: "specgit-bases-badge is-live", text: "Live" });
        }
        if (item.badge) {
          badges.createSpan({ cls: `specgit-bases-badge is-${item.badge.tone}`, text: item.badge.label });
        }
        const comments = item.row?.entry?.openComments ?? 0;
        if (comments > 0) {
          badges.createSpan({ cls: "specgit-bases-badge is-comments", text: `${comments} ${comments === 1 ? "comment" : "comments"}` });
        }

        if (order.length > 0) {
          const propsEl = card.createDiv({ cls: "specgit-bases-props" });
          for (const propId of order) {
            if (propId === "file.name") continue;
            const value = item.entry.getValue(propId);
            const text = value?.toString().trim() ?? "";
            if (!text || text === "null") continue;
            const chip = propsEl.createSpan({ cls: "specgit-bases-prop" });
            chip.createSpan({ cls: "specgit-bases-prop-name", text: `${this.config.getDisplayName(propId)}: ` });
            chip.createSpan({ cls: "specgit-bases-prop-val", text });
          }
        }

        if (item.inRepo) {
          const actions = card.createDiv({ cls: "specgit-bases-actions" });
          actions.createEl("button", { text: "Open in specgit", cls: "specgit-bases-action", attr: { type: "button" } }, (button) =>
            button.addEventListener("click", () => void this.deps.openInSpecgit(item.path)),
          );
        }
      }
    }

    if (renderedCount === 0) {
      const emptyWords =
        filter === "attention"
          ? "Nothing here needs attention right now."
          : filter === "active"
            ? "No notes here have active reviews or live editing."
            : "No matching notes.";
      this.rootEl.createDiv({ cls: "specgit-bases-empty", text: emptyWords });
    }
  }
}

export function registerSpecgitBasesView(plugin: Plugin, deps: BasesReviewDeps): boolean {
  if (!requireApiVersion("1.10.0") || typeof plugin.registerBasesView !== "function") return false;
  return plugin.registerBasesView(SPECGIT_BASES_VIEW_ID, {
    name: "specgit review queue",
    icon: MARK_ICON,
    factory: (controller, containerEl) => new SpecgitReviewBasesView(controller, containerEl, deps),
    options: () => [
      {
        type: "dropdown",
        key: "filter",
        displayName: "Show",
        default: "all",
        options: {
          all: "All notes",
          active: "With active review or changes",
          attention: STATUS_PILL_WORDS.held,
        },
      },
      {
        type: "toggle",
        key: "showProperties",
        displayName: "Show properties",
        default: true,
      },
    ],
  });
}
