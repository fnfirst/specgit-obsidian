import { type App, Setting, setIcon } from "obsidian";
import { h, render } from "preact";
import { type ButtonRow, buttonRow, SpecgitModal } from "../brand/modal";
import { openExternalUrl, plansPageUrl, publishCopyUrl, publishUpgradeUrl, safeExternalUrl, safeRelativeBillingPath, serverBaseFromUrl } from "../links";
import { Face } from "../people/face";
import { keepAboveKeyboard } from "../phone/above-keyboard";
import type { Reviewer } from "../review/review-api";
import { showNotice, showNoticeWithAction } from "../notices";
import { noticeText } from "../review/words";
import { planLimitModalCopy, publishLimitModalCopy, type PlanLimitDetail, type PublishLimitDetail, STATUS_RESOLVE } from "../shared/review-flow";
import { PANEL_ARRIVE_MS } from "../shared/status-panel";
import type { ConfirmQuestion } from "../shared/status-panel";
import { type DialogWords, dialogText, type Dialogs } from "./flow-deps";

const LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const NOT_A_LOGIN = "That doesn't look like a GitHub username.";
const PUBLISH_LIMIT_TICK_MS = 60_000;
const COPY_RESET_MS = 2_000;
const PRO_BULLET_ICONS = ["infinity", "layers", "users"] as const;

function ignoreEarlyBackdropPresses(containerEl: HTMLElement): void {
  const openedAt = Date.now();
  const early = (event: Event): void => {
    const { target } = event;
    const onBackdrop =
      target === containerEl ||
      (target !== null && typeof target === "object" && "classList" in target && (target as { classList?: DOMTokenList }).classList?.contains("modal-bg") === true);
    if (!onBackdrop || Date.now() - openedAt >= PANEL_ARRIVE_MS) return;
    event.stopImmediatePropagation();
    event.preventDefault();
  };
  for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) containerEl.addEventListener(type, early, true);
}

type Answer = "confirm" | "cancel" | "closed";

class AskModal extends SpecgitModal {
  private answered: Answer | null = null;

  constructor(
    app: App,
    private readonly options: { title: string; confirmLabel: string; cancelLabel?: string; destructive?: boolean; href?: string | null; hrefLabel?: string; server?: string; alertOnly?: boolean; confirmFirst?: boolean; onConfirm?: () => void; reportThis?: () => void } & DialogWords,
    private readonly done: (answer: Answer) => void,
  ) {
    super(app);
    this.setTitle(options.title);
    this.modalEl.addClass("has-sticky-footer");
    this.modalEl.setAttribute("role", options.alertOnly ? "alertdialog" : "dialog");
  }

  override onOpen(): void {
    const { options } = this;
    ignoreEarlyBackdropPresses(this.containerEl);
    const body = this.contentEl.createDiv({ cls: "specgit-modal-body" });
    if (options.description) body.createEl("p", { text: options.description, cls: "specgit-dialog-text" });
    if (options.points?.length) {
      const list = body.createEl("ul", { cls: "specgit-dialog-points" });
      for (const point of options.points) {
        const line = list.createEl("li");
        setIcon(line.createSpan({ cls: "specgit-dialog-point-icon" }), point.icon);
        if (point.details?.length) {
          const details = line.createEl("details", { cls: "specgit-dialog-details" });
          details.createEl("summary", { text: point.text });
          const nested = details.createEl("ul", { cls: "specgit-dialog-details-list" });
          for (const item of point.details) nested.createEl("li", { text: item });
        } else {
          line.createSpan({ text: point.text });
        }
      }
    }
    if (options.note) body.createEl("p", { text: options.note, cls: "specgit-dialog-note" });
    const safeHref = options.href ? safeExternalUrl(options.href, options.server) : null;
    if (safeHref !== null) body.createEl("a", { text: options.hrefLabel ?? "Open", cls: "specgit-dialog-link", attr: { href: safeHref, rel: "noopener noreferrer" } });
    const footer = this.contentEl.createDiv({ cls: "specgit-modal-footer" });
    const row = buttonRow(footer);
    const { reportThis } = options;
    if (reportThis) {
      row.addButton((button) => {
        button.setButtonText("Report this").onClick(() => {
          this.close();
          reportThis();
        });
        button.buttonEl.addClass("mod-secondary");
      });
    }
    if (options.confirmFirst) this.addConfirm(row);
    if (!options.alertOnly) {
      row.addButton((button) => {
        button.setButtonText(options.cancelLabel ?? "Cancel").onClick(() => {
          this.answered = "cancel";
          this.close();
        });
        button.buttonEl.addClass("mod-cancel");
      });
    }
    if (!options.confirmFirst) this.addConfirm(row);
  }

  private addConfirm(row: ButtonRow): void {
    const { options } = this;
    row.addButton((button) => {
      button.setButtonText(options.confirmLabel).onClick(() => {
        this.answered = "confirm";
        this.close();
        options.onConfirm?.();
      });
      if (options.destructive) button.buttonEl.addClass("mod-warning");
      else button.setCta();
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    this.done(this.answered ?? "closed");
  }
}

class PublishLimitModal extends SpecgitModal {
  private tickTimer: number | null = null;
  private copyTimer: number | null = null;
  private closed = false;

  constructor(
    app: App,
    private readonly options: { detail: PublishLimitDetail; waitingReviews?: number },
    private readonly server: string | undefined,
    private readonly onUpgradeOpened: (() => void) | undefined,
    private readonly done: () => void,
  ) {
    super(app);
    this.setTitle(this.copyNow().title);
    this.modalEl.setAttribute("role", "dialog");
    this.modalEl.setAttribute("data-testid", "publish-limit-dialog");
  }

  private copyNow() {
    return publishLimitModalCopy(this.options.detail, {
      noun: "note",
      waitingReviews: this.options.waitingReviews,
      now: Date.now(),
    });
  }

  override onOpen(): void {
    ignoreEarlyBackdropPresses(this.containerEl);
    const copy = this.copyNow();
    const lead = this.contentEl.createEl("p", { text: copy.lead, cls: "specgit-dialog-text" });
    this.tickTimer = window.setInterval(() => {
      if (!this.closed) lead.setText(this.copyNow().lead);
    }, PUBLISH_LIMIT_TICK_MS);

    if (!copy.collaborator && copy.bullets.length > 0) {
      const list = this.contentEl.createEl("ul", { cls: "specgit-dialog-points" });
      copy.bullets.forEach((text, index) => {
        const line = list.createEl("li");
        setIcon(line.createSpan({ cls: "specgit-dialog-point-icon" }), PRO_BULLET_ICONS[index] ?? "infinity");
        line.createSpan({ text });
      });
    }
    if (!copy.collaborator && copy.partialNote) {
      this.contentEl.createEl("p", { text: copy.partialNote, cls: "specgit-dialog-note" });
    }

    const plansUrl = plansPageUrl(this.server);
    const safePlansHref = safeExternalUrl(plansUrl, this.server);
    if (safePlansHref !== null) {
      const link = this.contentEl.createEl("a", {
        text: copy.secondaryLabel,
        cls: "specgit-dialog-link",
        attr: { href: safePlansHref, rel: "noopener noreferrer" },
      });
      link.addEventListener("click", (event) => {
        if (typeof event.preventDefault === "function") event.preventDefault();
        openExternalUrl(safePlansHref, this.server);
      });
    }

    const fallbackHost = copy.collaborator ? this.contentEl.createDiv({ cls: "specgit-dialog-copy-fallback" }) : null;

    const row = buttonRow(this.contentEl);
    row.addButton((button) => {
      button.setButtonText(copy.dismissLabel).onClick(() => this.close());
      button.buttonEl.addClass("mod-cancel");
    });

    if (copy.collaborator) {
      const copyUrl = publishCopyUrl(this.server, this.options.detail.ownerLogin);
      let fallbackError: HTMLElement | null = null;
      let fallbackInput: HTMLInputElement | null = null;
      const showCopyFallback = (): void => {
        const host = fallbackHost ?? this.contentEl;
        if (!fallbackError) {
          fallbackError = host.createEl("p", {
            text: copy.copyFailedLabel,
            cls: "specgit-dialog-error",
            attr: { role: "status" },
          });
        }
        if (!fallbackInput) {
          fallbackInput = host.createEl("input", {
            cls: "specgit-dialog-copy-input",
            attr: { type: "text", readonly: "", value: copyUrl, "aria-label": copy.copyFailedLabel },
          });
        }
        fallbackInput.readOnly = true;
        fallbackInput.value = copyUrl;
        fallbackInput.focus();
        if (typeof fallbackInput.setSelectionRange === "function") {
          fallbackInput.setSelectionRange(0, copyUrl.length, "backward");
        } else if (typeof fallbackInput.select === "function") {
          fallbackInput.select();
        }
        if ("scrollLeft" in fallbackInput) fallbackInput.scrollLeft = 0;
      };
      row.addButton((button) => {
        button.setButtonText(copy.primaryLabel).setCta().onClick(() => {
          void (async () => {
            try {
              if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
                throw new Error("clipboard_unavailable");
              }
              await navigator.clipboard.writeText(copyUrl);
              if (this.closed) return;
              button.setButtonText(copy.copiedLabel);
              if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
              this.copyTimer = window.setTimeout(() => {
                this.copyTimer = null;
                if (!this.closed) button.setButtonText(copy.primaryLabel);
              }, COPY_RESET_MS);
            } catch {
              if (this.closed) return;
              showCopyFallback();
            }
          })();
        });
      });
      return;
    }

    const upgradeUrl = publishUpgradeUrl(this.server, this.options.detail.ownerLogin, this.options.detail.upgradePath);
    row.addButton((button) => {
      button.setButtonText(copy.primaryLabel).setCta().onClick(() => {
        if (openExternalUrl(upgradeUrl, this.server)) this.onUpgradeOpened?.();
        this.close();
      });
    });
  }

  override onClose(): void {
    this.closed = true;
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.contentEl.empty();
    this.done();
  }
}

class PlanLimitModal extends SpecgitModal {
  private copyTimer: number | null = null;
  private closed = false;

  constructor(
    app: App,
    private readonly options: { detail: PlanLimitDetail },
    private readonly server: string | undefined,
    private readonly onUpgradeOpened: (() => void) | undefined,
    private readonly done: () => void,
  ) {
    super(app);
    this.setTitle(planLimitModalCopy(this.options.detail).title);
    this.modalEl.setAttribute("role", "dialog");
    this.modalEl.setAttribute("data-testid", "plan-limit-dialog");
  }

  private resolveUrl(rawPath: string, fallbackPath: string): string {
    const base = serverBaseFromUrl(this.server);
    const safeFallback = safeRelativeBillingPath(fallbackPath);
    const fallbackUrl = safeFallback ? `${base}${safeFallback}` : `${base}${fallbackPath}`;
    const safeBilling = safeRelativeBillingPath(rawPath);
    if (safeBilling) return `${base}${safeBilling}`;
    const trimmed = rawPath.trim();
    if (trimmed === "/pricing") return plansPageUrl(this.server);
    if (/^\/subscribe(?:$|\?)/.test(trimmed) && !trimmed.includes("\\")) {
      try {
        const baseUrl = new URL(base);
        const parsed = new URL(trimmed, baseUrl);
        if (parsed.origin === baseUrl.origin && parsed.pathname === "/subscribe") {
          return `${base}/subscribe${parsed.search}`;
        }
      } catch {
        return fallbackUrl;
      }
    }
    return fallbackUrl;
  }

  override onOpen(): void {
    ignoreEarlyBackdropPresses(this.containerEl);
    const { detail } = this.options;
    const copy = planLimitModalCopy(detail);
    const encodedOwner = detail.ownerLogin?.trim() ? encodeURIComponent(detail.ownerLogin.trim()) : null;
    const fallbackPrimary =
      detail.reason === "seat_limit"
        ? encodedOwner
          ? `/settings/billing?account=${encodedOwner}#seats`
          : "/settings/billing#seats"
        : copy.actionKind === "copy"
          ? encodedOwner
            ? `/subscribe?tier=pro&account=${encodedOwner}`
            : "/subscribe?tier=pro"
          : encodedOwner
            ? `/settings/billing?account=${encodedOwner}#free-repo`
            : "/settings/billing#free-repo";
    const primaryUrl = this.resolveUrl(copy.primaryPath, fallbackPrimary);

    this.contentEl.createEl("p", { text: copy.lead, cls: "specgit-dialog-text" });

    if (copy.secondaryLabel && copy.secondaryPath) {
      const secondaryFallback =
        copy.secondaryPath === "/pricing"
          ? "/pricing"
          : encodedOwner
            ? `/subscribe?tier=pro&account=${encodedOwner}`
            : "/subscribe?tier=pro";
      const secondaryUrl = this.resolveUrl(copy.secondaryPath, secondaryFallback);
      const safeSecondaryHref = safeExternalUrl(secondaryUrl, this.server);
      if (safeSecondaryHref !== null) {
        const link = this.contentEl.createEl("a", {
          text: copy.secondaryLabel,
          cls: "specgit-dialog-link",
          attr: { href: safeSecondaryHref, rel: "noopener noreferrer" },
        });
        link.addEventListener("click", (event) => {
          if (typeof event.preventDefault === "function") event.preventDefault();
          openExternalUrl(safeSecondaryHref, this.server);
        });
      }
    }

    const fallbackHost = copy.actionKind === "copy" ? this.contentEl.createDiv({ cls: "specgit-dialog-copy-fallback" }) : null;

    const row = buttonRow(this.contentEl);
    row.addButton((button) => {
      button.setButtonText(copy.dismissLabel).onClick(() => this.close());
      button.buttonEl.addClass("mod-cancel");
    });

    if (copy.actionKind === "copy") {
      let fallbackError: HTMLElement | null = null;
      let fallbackInput: HTMLInputElement | null = null;
      const showCopyFallback = (): void => {
        const host = fallbackHost ?? this.contentEl;
        if (!fallbackError) {
          fallbackError = host.createEl("p", {
            text: copy.copyFailedLabel,
            cls: "specgit-dialog-error",
            attr: { role: "status" },
          });
        }
        if (!fallbackInput) {
          fallbackInput = host.createEl("input", {
            cls: "specgit-dialog-copy-input",
            attr: { type: "text", readonly: "", value: primaryUrl, "aria-label": copy.copyFailedLabel },
          });
        }
        fallbackInput.readOnly = true;
        fallbackInput.value = primaryUrl;
        fallbackInput.focus();
        if (typeof fallbackInput.setSelectionRange === "function") {
          fallbackInput.setSelectionRange(0, primaryUrl.length, "backward");
        } else if (typeof fallbackInput.select === "function") {
          fallbackInput.select();
        }
        if ("scrollLeft" in fallbackInput) fallbackInput.scrollLeft = 0;
      };
      row.addButton((button) => {
        button.setButtonText(copy.primaryLabel).setCta().onClick(() => {
          void (async () => {
            try {
              if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
                throw new Error("clipboard_unavailable");
              }
              await navigator.clipboard.writeText(primaryUrl);
              if (this.closed) return;
              button.setButtonText(copy.copiedLabel);
              if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
              this.copyTimer = window.setTimeout(() => {
                this.copyTimer = null;
                if (!this.closed) button.setButtonText(copy.primaryLabel);
              }, COPY_RESET_MS);
            } catch {
              if (this.closed) return;
              showCopyFallback();
            }
          })();
        });
      });
      return;
    }

    row.addButton((button) => {
      button.setButtonText(copy.primaryLabel).setCta().onClick(() => {
        if (openExternalUrl(primaryUrl, this.server)) this.onUpgradeOpened?.();
        this.close();
      });
    });
  }

  override onClose(): void {
    this.closed = true;
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.contentEl.empty();
    this.done();
  }
}

class NoteModal extends SpecgitModal {
  private note: string | null = null;

  constructor(
    app: App,
    private readonly options: { title: string; description: string; label: string; placeholder: string; confirmLabel: string; required: string },
    private readonly done: (note: string | null) => void,
  ) {
    super(app);
    this.setTitle(options.title);
  }

  override onOpen(): void {
    const { contentEl, options } = this;
    contentEl.createEl("p", { text: options.description, cls: "specgit-dialog-text" });
    let typed = "";
    const error = contentEl.createEl("p", { cls: "specgit-dialog-error" });
    new Setting(contentEl).setName(options.label).addTextArea((area) => {
      area.setPlaceholder(options.placeholder).onChange((value) => (typed = value));
      area.inputEl.rows = 4;
    });
    const row = buttonRow(contentEl);
    row.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
    row.addButton((button) =>
      button.setButtonText(options.confirmLabel).setCta().onClick(() => {
        if (typed.trim() === "") return void error.setText(options.required);
        this.note = typed.trim();
        this.close();
      }),
    );
  }

  override onClose(): void {
    this.contentEl.empty();
    this.done(this.note);
  }
}

class ChoicesModal extends SpecgitModal {
  private answered = "";

  constructor(
    app: App,
    private readonly question: ConfirmQuestion,
    private readonly done: (id: string) => void,
  ) {
    super(app);
    this.setTitle(question.title);
    this.modalEl.setAttribute("role", "dialog");
  }

  override onOpen(): void {
    if (this.question.body) this.contentEl.createEl("p", { text: this.question.body, cls: "specgit-dialog-text" });
    const row = buttonRow(this.contentEl);
    const hasCancel = this.question.choices.some((choice) => choice.id === "" || choice.id === "cancel" || choice.label === STATUS_RESOLVE.cancel);
    if (!hasCancel) {
      row.addButton((button) => {
        button.setButtonText(STATUS_RESOLVE.cancel).onClick(() => {
          this.answered = "";
          this.close();
        });
        button.buttonEl.addClass("mod-cancel");
      });
    }
    for (const choice of this.question.choices) {
      row.addButton((button) => {
        button.setButtonText(choice.label).onClick(() => {
          this.answered = choice.id;
          this.close();
        });
        if (choice.primary) button.setCta();
        else if (choice.id === "" || choice.id === "cancel") button.buttonEl.addClass("mod-cancel");
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
    this.done(this.answered);
  }
}

export const askChoices = (app: App, question: ConfirmQuestion, signal?: AbortSignal): Promise<string> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve("");
      return;
    }
    const modal = new ChoicesModal(app, question, (id) => {
      signal?.removeEventListener("abort", onAbort);
      resolve(id);
    });
    const onAbort = (): void => modal.close();
    signal?.addEventListener("abort", onAbort, { once: true });
    modal.open();
  });

class ReviewerModal extends SpecgitModal {
  private picked: Reviewer | null = null;

  constructor(
    app: App,
    private readonly candidates: readonly Reviewer[],
    private readonly description: string,
    private readonly done: (reviewer: Reviewer | null) => void,
    private readonly options?: { title?: string; actionLabel?: string },
  ) {
    super(app);
    this.setTitle(options?.title ?? "Ask for review");
    this.modalEl.addClass("has-sticky-footer");
  }

  override onOpen(): void {
    const { contentEl } = this;
    const actionLabel = this.options?.actionLabel ?? "Ask";
    const body = contentEl.createDiv({ cls: "specgit-modal-body" });
    body.createEl("p", { text: this.description });
    for (const reviewer of this.candidates) {
      const displayName = reviewer.name?.trim() || "";
      const hasDisplay = displayName !== "" && displayName.toLowerCase() !== reviewer.login.toLowerCase();
      const row = new Setting(body)
        .setName(hasDisplay ? displayName : reviewer.login)
        .addButton((button) => button.setButtonText(actionLabel).onClick(() => this.choose(reviewer)));
      if (hasDisplay) row.setDesc(`@${reviewer.login}`);
      row.settingEl.addClass("specgit-reviewer-row");
      row.nameEl.classList.add("specgit-reviewer-name");
      const face = row.nameEl.createSpan();
      row.nameEl.prepend(face);
      render(h(Face, { src: reviewer.avatarUrl, name: hasDisplay ? displayName : reviewer.login }), face);
    }
    const error = body.createEl("p", { cls: "specgit-dialog-error" });
    let typed = "";
    new Setting(body)
      .setName(this.candidates.length ? "Or type a GitHub username" : "Their GitHub username")
      .addText((text) => {
        text.setPlaceholder("Username").onChange((value) => (typed = value.trim()));
        text.inputEl.setAttribute("autocapitalize", "none");
        text.inputEl.setAttribute("autocorrect", "off");
        text.inputEl.setAttribute("spellcheck", "false");
        text.inputEl.addEventListener("focus", () => keepAboveKeyboard(text.inputEl, { reach: text.inputEl.closest(".setting-item") }));
      })
      .addButton((button) =>
        button.setButtonText("OK").setCta().onClick(() => {
          if (!LOGIN.test(typed)) error.setText(NOT_A_LOGIN);
          else this.choose({ login: typed, avatarUrl: null });
        }),
      );
    const footer = contentEl.createDiv({ cls: "specgit-modal-footer" });
    buttonRow(footer).addButton((button) => {
      button.setButtonText("Cancel").onClick(() => this.close());
      button.buttonEl.addClass("mod-cancel");
    });
  }

  private choose(reviewer: Reviewer): void {
    this.picked = reviewer;
    this.close();
  }

  override onClose(): void {
    this.contentEl.empty();
    this.done(this.picked);
  }
}

export const askWithFirst = (app: App, options: { title: string; description: string; confirmLabel: string; cancelLabel: string; onConfirm: () => void }): Promise<Answer> =>
  new Promise((resolve) => new AskModal(app, { ...options, confirmFirst: true }, resolve).open());

export function obsidianDialogs(
  app: App,
  reportThis: (title: string, description?: string) => void,
  server?: () => string,
  onUpgradeOpened?: () => void,
): Dialogs {
  const currentServer = (): string | undefined => server?.();
  return {
    confirm: (options) =>
      new Promise((resolve) => {
        const { signal, ...rest } = options;
        if (signal?.aborted) {
          resolve(false);
          return;
        }
        const modal = new AskModal(app, { ...rest, server: currentServer() }, (answer) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(answer === "confirm");
        });
        const onAbort = (): void => modal.close();
        signal?.addEventListener("abort", onAbort, { once: true });
        modal.open();
      }),
    choose: (options) => new Promise((resolve) => new AskModal(app, { ...options, server: currentServer() }, (answer) => resolve(answer === "closed" ? null : answer === "confirm")).open()),
    alert: (options) =>
      new Promise((resolve) => {
        new AskModal(app, { ...options, server: currentServer(), confirmLabel: "OK", alertOnly: true, reportThis: () => reportThis(options.title, dialogText(options) || undefined) }, () => resolve()).open();
      }),
    publishLimit: (options) => new Promise((resolve) => new PublishLimitModal(app, options, currentServer(), onUpgradeOpened, resolve).open()),
    planLimit: (options) => new Promise((resolve) => new PlanLimitModal(app, options, currentServer(), onUpgradeOpened, resolve).open()),
    choices: (question) => askChoices(app, question),
    toast: (title, description) => showNotice(noticeText(title, description)),
    toastWithAction: (title, description, label, run) => void showNoticeWithAction(noticeText(title, description), label, run, true),
    askNote: (options) =>
      new Promise((resolve) => {
        const { signal, ...rest } = options;
        if (signal?.aborted) {
          resolve(null);
          return;
        }
        const modal = new NoteModal(app, rest, (note) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(note);
        });
        const onAbort = (): void => modal.close();
        signal?.addEventListener("abort", onAbort, { once: true });
        modal.open();
      }),
    pickReviewer: (candidates, description, options) => new Promise((resolve) => new ReviewerModal(app, candidates, description, resolve, options).open()),
  };
}
