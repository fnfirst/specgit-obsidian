import { type App, Setting, setIcon, setTooltip, type TextComponent } from "obsidian";
import { bringForward, buttonRow, SpecgitModal } from "../brand/modal";
import { PublicRepoConfirmModal } from "../brand/public-repo-modal";
import { FolderSuggestModal } from "../pick/folder-modals";
import type { OnboardEvents, OnboardScope, OnboardUi, OnboardView } from "./flow";
import { VAULT_MAX_FILES, VAULT_MAX_TOTAL_BYTES } from "../shared/review-flow";
import { safeRepoName } from "./plan";
import {
  CANCEL,
  CHANGE_FOLDER,
  CHOOSE_FOLDER,
  CONNECT_GITHUB,
  CONTINUE_ON_GITHUB,
  CREATE,
  creating,
  DONE,
  DONE_DRAFT_LINE,
  DONE_FOLDER_TITLE,
  DONE_TITLE,
  doneFolderScope,
  FOLDER,
  FOLDER_EMPTY_REASSURANCE,
  FOLDER_LEAD,
  FOLDER_TITLE,
  folderOnlyLine,
  FORM_ACCESS,
  FORM_CREATE,
  FORM_FOLDER_LEAD,
  FORM_LEAD,
  filesLine,
  FREE_IN_USE,
  GIVE_ACCESS,
  HIDE,
  ignoredLine,
  KEEP_OPEN,
  LEAD,
  LOOK_AGAIN,
  LOOKING,
  LOOKING_FOLDER,
  moreSkippedFiles,
  NAME,
  NO_FOLDER_CHOSEN,
  NO_FOLDERS,
  NOT_HEARD,
  notSeen,
  OFFLINE,
  onGitHub,
  OPEN_AGAIN,
  OPEN_GITHUB,
  OPEN_ON_GITHUB,
  PRIVATE,
  PRIVATE_TIP,
  progressLine,
  reading,
  SCOPE,
  SCOPE_FOLDER,
  SCOPE_FOLDER_SUB,
  SCOPE_VAULT,
  SCOPE_VAULT_SUB,
  SETTINGS_LINE,
  slowDown,
  START_AGAIN,
  STOP,
  TITLE,
  tooBig,
  tooLargeLine,
  tooMany,
  TRY_AGAIN,
  UPLOADING_FOLDER_TITLE,
  UPLOADING_TITLE,
  WAIT_ACCEPT,
  WAIT_INSTALL,
  WAITING_GITHUB,
  waitingFor,
} from "./words";

type NameView = Extract<OnboardView, { step: "name" }>;

export const MAX_SHOWN_TOO_LARGE = 5;
const BACKDROP_GUARD_MS = 600;

function isModalBackdrop(target: EventTarget | null): boolean {
  if (typeof Element !== "undefined" && target instanceof Element) return target.classList.contains("modal-bg");
  const classList = (target as { classList?: { contains?: (name: string) => boolean } } | null)?.classList;
  return typeof classList?.contains === "function" && classList.contains("modal-bg");
}

export function mainLabel(view: Pick<NameView, "signedIn" | "account" | "unread">): string {
  if (view.unread) return TRY_AGAIN;
  if (!view.signedIn) return CONNECT_GITHUB;
  switch (view.account?.next) {
    case "install":
    case "accept":
      return CONNECT_GITHUB;
    case "form":
      return CONTINUE_ON_GITHUB;
    default:
      return CREATE;
  }
}

function limitLine(plan: NameView["plan"], folder = ""): string | null {
  if (plan === null) return null;
  if (plan.totalBytes > VAULT_MAX_TOTAL_BYTES) return tooBig(plan.totalBytes, folder);
  return plan.files.length > VAULT_MAX_FILES ? tooMany(plan.files.length, folder) : null;
}

const activeFolder = (view: NameView): string => (view.scope === "folder" ? view.folder : "");

const isBlocked = (view: NameView): boolean =>
  (view.scope === "folder" && view.folder === "") || (view.plan === null && !view.unread) || limitLine(view.plan, activeFolder(view)) !== null;

interface NameStep {
  lead: HTMLElement;
  setScope(next: OnboardScope): void;
  folderRow: HTMLElement;
  value(): string;
  setValue(next: string): void;
  lastViewTyped: string;
  isPrivate(): boolean;
  showHint(): void;
  points: HTMLElement;
  problems: HTMLElement;
  buttons: HTMLElement;
}

export class OnboardModal extends SpecgitModal {
  private view: OnboardView = { step: "creating", name: "" };
  private on: OnboardEvents | null = null;
  private quiet = false;
  private opened = false;
  private nameStep: NameStep | null = null;
  private pressedAt = 0;
  private stopBackdropGuard: (() => void) | null = null;

  constructor(
    app: App,
    private readonly gone: () => void,
  ) {
    super(app);
  }

  present(view: OnboardView, on: OnboardEvents): void {
    const { nameStep } = this;
    this.view = view;
    this.on = on;
    if (this.opened && nameStep !== null && view.step === "name") this.fillName(nameStep, view);
    else if (this.opened) this.draw();
    else {
      this.opened = true;
      this.open();
    }
  }

  closeQuietly(): void {
    this.quiet = true;
    this.close();
  }

  override onOpen(): void {
    this.stopBackdropGuard?.();
    this.stopBackdropGuard = null;
    const container = this.containerEl;
    if (typeof container?.addEventListener === "function") {
      const guard = (event: Event): void => {
        if (this.view.step !== "creating") return;
        if (Date.now() - this.pressedAt >= BACKDROP_GUARD_MS) return;
        if (!isModalBackdrop(event.target)) return;
        event.stopImmediatePropagation();
        event.preventDefault();
      };
      const types = ["pointerdown", "mousedown", "click"] as const;
      for (const type of types) container.addEventListener(type, guard, true);
      this.stopBackdropGuard = () => {
        for (const type of types) container.removeEventListener(type, guard, true);
      };
    }
    this.draw();
  }

  override onClose(): void {
    this.stopBackdropGuard?.();
    this.stopBackdropGuard = null;
    this.contentEl.empty();
    this.opened = false;
    this.gone();
    if (!this.quiet) this.on?.closed();
  }

  private triggerPress(typed: string, isPrivate: boolean): void {
    this.pressedAt = Date.now();
    this.on?.press(typed, isPrivate);
  }

  private titleFor(view: OnboardView): string {
    switch (view.step) {
      case "name":
        return view.scope === "folder" ? FOLDER_TITLE : TITLE;
      case "form":
        return view.folder ? FOLDER_TITLE : TITLE;
      case "upload":
        return view.folder ? UPLOADING_FOLDER_TITLE : UPLOADING_TITLE;
      case "done":
        return view.folder ? DONE_FOLDER_TITLE : DONE_TITLE;
      default:
        return TITLE;
    }
  }

  private draw(): void {
    const { view, contentEl } = this;
    this.nameStep = null;
    contentEl.empty();
    this.setTitle(this.titleFor(view));
    switch (view.step) {
      case "name":
        return this.drawName(view);
      case "creating":
        contentEl.createEl("p", { text: creating(view.name), cls: "specgit-dialog-text" });
        return;
      case "waiting":
        return this.drawWaiting(view);
      case "form":
        return this.drawForm(view);
      case "upload":
        return this.drawUpload(view);
      case "done":
        return this.drawDone(view);
      case "problem":
        contentEl.createEl("p", { text: view.line, cls: "specgit-dialog-text" });
        return this.drawButtons([view.action === "start_again" ? { label: START_AGAIN, run: () => this.on?.startAgain(), main: true } : view.action === "try_again" ? { label: TRY_AGAIN, run: () => this.on?.tryAgain(), main: true } : { label: CANCEL, run: () => this.close(), cancel: true }]);
    }
  }

  private drawButtons(buttons: Array<{ label: string; run: () => void; main?: boolean; cancel?: boolean; disabled?: boolean }>, parent: HTMLElement = this.contentEl): void {
    const row = buttonRow(parent);
    for (const { label, run, main, cancel, disabled } of buttons)
      row.addButton((button) => {
        button.setButtonText(label).onClick(run);
        if (main) button.setCta();
        if (cancel) button.buttonEl.addClass("mod-cancel");
        if (disabled) button.setDisabled(true);
      });
  }

  private drawName(view: NameView): void {
    const { contentEl } = this;
    let isPrivate = view.private;
    let field: TextComponent;
    const lead = contentEl.createEl("p", { text: view.scope === "folder" ? FOLDER_LEAD : LEAD, cls: "specgit-dialog-text" });
    const scopeGroup = contentEl.createDiv({
      cls: "specgit-onboard-scope",
      attr: { role: "radiogroup", "aria-label": SCOPE },
    });
    const scopeOptions: ReadonlyArray<{ scope: OnboardScope; icon: string; title: string; sub: string }> = [
      { scope: "vault", icon: "folder-git-2", title: SCOPE_VAULT, sub: SCOPE_VAULT_SUB },
      { scope: "folder", icon: "folder", title: SCOPE_FOLDER, sub: SCOPE_FOLDER_SUB },
    ];
    const scopeCards = new Map<OnboardScope, HTMLButtonElement>();
    for (const option of scopeOptions) {
      const selected = view.scope === option.scope;
      const card = scopeGroup.createEl("button", {
        cls: "specgit-onboard-scope-card",
        attr: {
          type: "button",
          role: "radio",
          "aria-checked": selected ? "true" : "false",
          tabindex: selected ? "0" : "-1",
          "data-scope": option.scope,
        },
      });
      const head = card.createSpan({ cls: "specgit-onboard-scope-head" });
      setIcon(head.createSpan({ cls: "specgit-onboard-scope-icon" }), option.icon);
      head.createSpan({ text: option.title, cls: "specgit-onboard-scope-title" });
      card.createSpan({ text: option.sub, cls: "specgit-onboard-scope-sub" });
      card.addEventListener("click", () => this.on?.chooseScope(option.scope));
      card.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const other: OnboardScope = option.scope === "vault" ? "folder" : "vault";
        scopeCards.get(other)?.focus();
        this.on?.chooseScope(other);
      });
      scopeCards.set(option.scope, card);
    }
    const folderRow = contentEl.createDiv();
    const showHint = (): void => {
      const typed = field.getValue();
      const safe = safeRepoName(typed);
      const words = safe !== null && safe !== typed ? onGitHub(safe) : "";
      hint.setText(words);
      hint.hidden = words === "";
    };
    new Setting(contentEl).setName(NAME).addText((text) => {
      field = text;
      text.setValue(view.typed).onChange((value) => {
        showHint();
        this.on?.edit(value, isPrivate);
      });
      text.inputEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && this.view.step === "name" && !isBlocked(this.view)) this.triggerPress(text.getValue(), isPrivate);
      });
    });
    const hint = contentEl.createEl("p", { cls: "specgit-hint" });
    showHint();
    new Setting(contentEl).setName(PRIVATE).addToggle((toggle) => {
      toggle.setValue(isPrivate).onChange((value) => {
        isPrivate = value;
        this.on?.edit(field.getValue(), isPrivate);
      });
      setTooltip(toggle.toggleEl, PRIVATE_TIP);
    });
    this.nameStep = {
      lead,
      setScope: (next) => {
        for (const [scope, card] of scopeCards) {
          const selected = scope === next;
          card.setAttribute("aria-checked", selected ? "true" : "false");
          card.setAttribute("tabindex", selected ? "0" : "-1");
        }
      },
      folderRow,
      value: () => field.getValue(),
      setValue: (next: string) => void field.setValue(next),
      lastViewTyped: view.typed,
      isPrivate: () => isPrivate,
      showHint,
      points: contentEl.createDiv(),
      problems: contentEl.createDiv(),
      buttons: contentEl.createDiv(),
    };
    this.fillName(this.nameStep, view);
  }

  private fillName(step: NameStep, view: NameView): void {
    this.setTitle(this.titleFor(view));
    step.lead.setText(view.scope === "folder" ? FOLDER_LEAD : LEAD);
    step.setScope(view.scope);
    if (view.typed !== step.lastViewTyped) {
      if (step.value() !== view.typed) step.setValue(view.typed);
      step.lastViewTyped = view.typed;
    }
    step.folderRow.empty();
    if (view.scope === "folder") {
      const desc = !view.hasFolders ? NO_FOLDERS : view.folder !== "" ? view.folder : NO_FOLDER_CHOSEN;
      const label = view.folder !== "" ? CHANGE_FOLDER : CHOOSE_FOLDER;
      new Setting(step.folderRow)
        .setName(FOLDER)
        .setDesc(desc)
        .addButton((button) => {
          button.setButtonText(label).onClick(() => this.on?.pickFolder());
          if (!view.hasFolders) button.setDisabled(true);
        });
    }
    step.points.empty();
    step.problems.empty();
    step.buttons.empty();
    step.showHint();
    const folder = activeFolder(view);
    const limit = limitLine(view.plan, folder);
    if (view.scope === "folder" && view.folder === "") {
      const list = step.points.createEl("ul", { cls: "specgit-dialog-points" });
      const line = list.createEl("li");
      setIcon(line.createSpan({ cls: "specgit-dialog-point-icon" }), "folder");
      line.createSpan({ text: FOLDER_EMPTY_REASSURANCE });
    } else if (view.plan === null) {
      if (!view.unread) step.points.createEl("p", { text: view.scope === "folder" ? LOOKING_FOLDER : LOOKING, cls: "specgit-hint" });
    } else {
      const { plan } = view;
      const points: Array<{ icon: string; text: string; skipped?: readonly string[] }> = [
        { icon: "file-text", text: filesLine(plan.notes, plan.others, plan.othersAndNotesBytes, folder) },
        folder === "" ? { icon: "settings", text: SETTINGS_LINE } : { icon: "folder", text: folderOnlyLine(folder) },
        ...(plan.ignored > 0 ? [{ icon: "eye-off", text: ignoredLine(plan.ignored) }] : []),
        ...(plan.tooLarge.length > 0 ? [{ icon: "alert-triangle", text: tooLargeLine(plan.tooLarge.length), skipped: plan.tooLarge }] : []),
        ...(view.account?.freeInUse ? [{ icon: "info", text: FREE_IN_USE }] : []),
      ];
      const list = step.points.createEl("ul", { cls: "specgit-dialog-points" });
      for (const point of points) {
        const line = list.createEl("li");
        setIcon(line.createSpan({ cls: "specgit-dialog-point-icon" }), point.icon);
        line.createSpan({ text: point.text });
        if (point.skipped) {
          const skipped = line.createEl("ul", { cls: "specgit-onboard-skipped" });
          for (const path of point.skipped.slice(0, MAX_SHOWN_TOO_LARGE)) {
            skipped.createEl("li", { text: path });
          }
          const extra = point.skipped.length - MAX_SHOWN_TOO_LARGE;
          if (extra > 0) {
            skipped.createEl("li", { text: moreSkippedFiles(extra), cls: "specgit-onboard-skipped-more" });
          }
        }
      }
    }
    for (const line of [view.problem, limit]) if (line) step.problems.createEl("p", { text: line, cls: "specgit-dialog-error" });
    this.drawButtons(
      [
        { label: CANCEL, run: () => this.close(), cancel: true },
        { label: mainLabel(view), run: () => this.triggerPress(step.value(), step.isPrivate()), main: true, disabled: isBlocked(view) },
      ],
      step.buttons,
    );
  }

  private drawWaiting(view: Extract<OnboardView, { step: "waiting" }>): void {
    const { contentEl } = this;
    contentEl.createEl("p", { text: view.why === "install" ? WAIT_INSTALL : WAIT_ACCEPT, cls: "specgit-dialog-text" });
    contentEl.createEl("p", { text: view.notSeen ? NOT_HEARD : WAITING_GITHUB, cls: "specgit-hint" });
    this.drawButtons([
      { label: CANCEL, run: () => this.close(), cancel: true },
      ...(view.notSeen ? [{ label: LOOK_AGAIN, run: () => this.on?.lookAgain() }] : []),
      { label: OPEN_AGAIN, run: () => this.on?.openAgain(), main: true },
    ]);
  }

  private drawForm(view: Extract<OnboardView, { step: "form" }>): void {
    const { contentEl } = this;
    contentEl.createEl("p", { text: view.folder ? FORM_FOLDER_LEAD : FORM_LEAD, cls: "specgit-dialog-text" });
    const rows = [{ words: FORM_CREATE, label: OPEN_GITHUB, run: () => this.on?.openGithub() }, ...(view.canGiveAccess ? [{ words: FORM_ACCESS, label: GIVE_ACCESS, run: () => this.on?.giveAccess() }] : [])];
    for (const { words, label, run } of rows) new Setting(contentEl).setName(words).addButton((button) => button.setButtonText(label).onClick(run));
    contentEl.createEl("p", { text: view.notSeen ? notSeen(view.name) : waitingFor(view.name), cls: "specgit-hint" });
    this.drawButtons([{ label: CANCEL, run: () => this.close(), cancel: true }, ...(view.notSeen ? [{ label: LOOK_AGAIN, run: () => this.on?.lookAgain(), main: true }] : [])]);
  }

  private drawUpload(view: Extract<OnboardView, { step: "upload" }>): void {
    const { contentEl } = this;
    const { kind, done, total, waiting, slowBy } = view.progress;
    contentEl.createEl("progress", { cls: "specgit-onboard-progress", attr: { max: String(total), value: String(done) } });
    contentEl.createEl("p", { text: kind === "reading" ? reading(done, total, view.folder ?? "") : progressLine(done, total), cls: "specgit-dialog-text" });
    contentEl.createEl("p", { text: KEEP_OPEN, cls: "specgit-hint" });
    if (waiting !== null) contentEl.createEl("p", { text: waiting === "slow" ? slowDown(slowBy ?? "github") : OFFLINE, cls: "specgit-hint" });
    this.drawButtons([
      { label: STOP, run: () => this.on?.stop() },
      { label: HIDE, run: () => this.close(), main: true },
    ]);
  }

  private drawDone(view: Extract<OnboardView, { step: "done" }>): void {
    const { contentEl } = this;
    if (view.folder) contentEl.createEl("p", { text: doneFolderScope(view.folder), cls: "specgit-dialog-text" });
    contentEl.createEl("p", { text: DONE_DRAFT_LINE, cls: "specgit-dialog-text" });
    this.drawButtons([{ label: OPEN_ON_GITHUB, run: () => this.on?.openOnGitHub() }, { label: DONE, run: () => this.close(), main: true }]);
  }
}

export class OnboardWindow implements OnboardUi {
  private modal: OnboardModal | null = null;
  private confirming: PublicRepoConfirmModal | null = null;
  private picking: FolderSuggestModal | null = null;

  constructor(private readonly app: App) {}

  show(view: OnboardView, on: OnboardEvents): void {
    this.modal ??= new OnboardModal(this.app, () => void (this.modal = null));
    this.modal.present(view, on);
  }

  confirmPublic(repo: string): Promise<boolean> {
    return new Promise((resolve) => {
      const modal = new PublicRepoConfirmModal(this.app, repo, (confirmed) => {
        if (this.confirming === modal) this.confirming = null;
        resolve(confirmed);
      });
      this.confirming = modal;
      modal.open();
    });
  }

  pickFolder(folders: readonly string[]): Promise<string | null> {
    return new Promise((resolve) => {
      const modal = new FolderSuggestModal(this.app, folders, (chosen) => {
        if (this.picking === modal) this.picking = null;
        resolve(chosen);
      });
      this.picking = modal;
      modal.open();
    });
  }

  close(): void {
    const picking = this.picking;
    this.picking = null;
    picking?.close();
    const confirming = this.confirming;
    this.confirming = null;
    confirming?.close();
    const modal = this.modal;
    this.modal = null;
    modal?.closeQuietly();
  }

  bringForward(): boolean {
    if (this.picking !== null && bringForward(this.picking)) return true;
    if (this.confirming !== null && bringForward(this.confirming)) return true;
    return this.modal !== null && bringForward(this.modal);
  }
}
