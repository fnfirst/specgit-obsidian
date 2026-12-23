import { type App, SuggestModal } from "obsidian";
import { reportIfNotChosen } from "./closing";
import type { PickedRepo } from "./flow";
import { adminMayApprove, emptyWords, type RepoChoice, type RepoList, type Row, rowsFor } from "./repo-list";
import { CAN_WRITE, NOT_INSTALLED, NOT_LISTED, PRIVATE_WORD, PUBLIC_WORD, READ_ONLY, SEARCH_PLACEHOLDER, TRY_AGAIN, useRepository } from "./words";
import { ADMIN_BRIEF_LABEL, ADMIN_MAY_APPROVE, GIVE_ACCESS_LABEL } from "../changes/words";
import { ONBOARD, PICKER_META } from "../onboard/words";

export interface RepoModalDeps {
  load(): Promise<RepoList>;
  choose(choice: PickedRepo): void;
  giveAccess(repo: RepoChoice): void;
  retry(): void;
  dismissed(): void;
  login(): string;
  openAdminBrief(): void;
  onboard?(): void;
}

const accessWords = (repo: RepoChoice): string => {
  if (repo.access === "writable") return CAN_WRITE;
  if (repo.access === "read_only") return READ_ONLY;
  if (repo.access === "plan_locked") {
    return repo.activeRepo ? `Read & comment on Free (active slot: ${repo.activeRepo})` : "Read & comment on Free";
  }
  return NOT_INSTALLED;
};

export class RepoSuggestModal extends SuggestModal<Row> {
  private list: RepoList | null = null;
  private chosen = false;
  private note: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly deps: RepoModalDeps,
  ) {
    super(app);
    this.setPlaceholder(SEARCH_PLACEHOLDER);
    this.emptyStateText = emptyWords(null, "");
    this.limit = 100;
  }

  override onOpen(): void {
    void super.onOpen();
    this.note = (this.resultContainerEl.parentElement ?? this.resultContainerEl).createDiv({ cls: "specgit-pick-note" });
    this.resultContainerEl.before(this.note);
    this.showNote();
    void this.deps.load().then((list) => {
      this.list = list;
      this.showNote();
      const EventCtor = this.inputEl.ownerDocument?.defaultView?.Event ?? Event;
      this.inputEl.dispatchEvent(new EventCtor("input"));
    });
  }

  override onClose(): void {
    super.onClose();
    this.note?.remove();
    reportIfNotChosen(() => this.chosen, () => this.deps.dismissed());
  }

  private showNote(): void {
    if (!this.note) return;
    const failed = this.list !== null && this.list.kind !== "ok";
    const admin = adminMayApprove(this.list, this.deps.login());
    this.note.setText(failed ? emptyWords(this.list, "") : admin ? ADMIN_MAY_APPROVE : "");
    if (admin) {
      this.note.createEl("button", { text: ADMIN_BRIEF_LABEL, cls: "specgit-button is-link specgit-admin-brief" }, (button) => button.addEventListener("click", () => this.deps.openAdminBrief()));
    }
    this.note.toggleClass("is-shown", failed || admin);
    this.emptyStateText = emptyWords(this.list, this.inputEl.value);
  }

  getSuggestions(query: string): Row[] {
    this.emptyStateText = emptyWords(this.list, query);
    return rowsFor(this.list, query, this.deps.onboard !== undefined);
  }

  renderSuggestion(row: Row, el: HTMLElement): void {
    el.addClass("specgit-pick-row");
    if (row.kind === "onboard") {
      el.createDiv({ text: ONBOARD, cls: "specgit-pick-name" });
      el.createDiv({ text: PICKER_META, cls: "specgit-pick-meta" });
      return;
    }
    if (row.kind === "retry") {
      el.createDiv({ text: TRY_AGAIN, cls: "specgit-pick-name" });
      return;
    }
    if (row.kind === "use") {
      el.createDiv({ text: useRepository(row.name), cls: "specgit-pick-name" });
      el.createDiv({ text: NOT_LISTED, cls: "specgit-pick-meta" });
      return;
    }
    const { repo } = row;
    el.createDiv({ text: repo.fullName, cls: "specgit-pick-name" });
    const meta = el.createDiv({ cls: "specgit-pick-meta" });
    meta.createSpan({ text: repo.private ? PRIVATE_WORD : PUBLIC_WORD });
    meta.createSpan({ text: accessWords(repo), cls: repo.access === "writable" ? "specgit-pick-can" : "specgit-pick-cannot" });
    if (repo.access === "not_installed") {
      el.createEl("button", { text: GIVE_ACCESS_LABEL, cls: "specgit-button specgit-pick-access" }, (button) =>
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          event.preventDefault();
          this.deps.giveAccess(repo);
        }),
      );
    }
  }

  onChooseSuggestion(row: Row): void {
    this.chosen = true;
    if (row.kind === "retry") this.deps.retry();
    else if (row.kind === "onboard") this.deps.onboard?.();
    else if (row.kind === "use") this.deps.choose({ name: row.name, isPrivate: null });
    else this.deps.choose({ name: row.repo.fullName, isPrivate: row.repo.private });
  }
}
