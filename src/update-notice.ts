import type { Plugin } from "obsidian";
import { askWithFirst } from "./changes/dialogs";
import type { UpdatePort } from "./changes/flow-deps";
import { onceAtATime, openPluginPage } from "./links";
import { dismissNotice, showNoticeWithAction } from "./notices";
import { PUBLISH_ANYWAY, STATUS_RESOLVE } from "./shared/review-flow";
import { Signal } from "./signal";

export const UPDATE_AVAILABLE = "Update available";
export const updateWords = (version: string): string => `specgit ${version} is available. Update it in Community plugins.`;
export const UPDATE = "Update";
const ASK = {
  title: "A newer specgit is out",
  description: (version: string): string => `specgit ${version} is available. You can update now, or go on with this version.`,
  submit: "Submit anyway",
  publish: PUBLISH_ANYWAY,
};
const INSIST_TITLE = "Update specgit first";

const KEY = "specgit-update-notice";
const QUIET_MS = 7 * 24 * 60 * 60 * 1_000;
const PLAIN_VERSION = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;

function isNewer(version: string, than: string): boolean {
  const [a, b] = [PLAIN_VERSION.exec(version), PLAIN_VERSION.exec(than)];
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
  return false;
}

interface Closed {
  version: string;
  saidAt: number;
}

export class UpdateNotice implements UpdatePort {
  private version: string | null = null;
  private closed: Closed | null = null;
  private stopped = false;
  private readonly changed = new Signal();
  private readonly openPage = onceAtATime(openPluginPage);

  constructor(private readonly plugin: Pick<Plugin, "app" | "manifest">) {}

  available(): string | null {
    return this.version;
  }

  onChange(listener: () => void): () => void {
    return this.changed.subscribe(listener);
  }

  stop(): void {
    this.stopped = true;
  }

  heard = (version: string): void => {
    if (this.stopped || !isNewer(version, this.version ?? this.plugin.manifest.version)) return;
    this.version = version;
    if (!this.wasClosedLately(version)) showNoticeWithAction(updateWords(version), UPDATE, this.update, true, { key: KEY, pinned: true, onDismiss: () => this.keepClosed(version) });
    this.changed.emit();
  };

  update = (): void => {
    dismissNotice(KEY);
    this.openPage(this.plugin.manifest.id);
  };

  due(): boolean {
    return this.version !== null && !this.wasClosedLately(this.version);
  }

  async ask(step: "submit" | "publish"): Promise<boolean> {
    const { version } = this;
    if (version === null) return true;
    const answer = await askWithFirst(this.plugin.app, { title: ASK.title, description: ASK.description(version), confirmLabel: UPDATE, cancelLabel: ASK[step], onConfirm: this.update });
    if (answer !== "cancel") return false;
    this.keepClosed(version);
    dismissNotice(KEY);
    return true;
  }

  async insist(message: string): Promise<void> {
    await askWithFirst(this.plugin.app, { title: INSIST_TITLE, description: message, confirmLabel: UPDATE, cancelLabel: STATUS_RESOLVE.cancel, onConfirm: this.update });
  }

  private wasClosedLately(version: string): boolean {
    const stored = this.closed ?? this.readClosed();
    if (typeof stored?.version !== "string" || !PLAIN_VERSION.test(stored.version) || typeof stored.saidAt !== "number") return false;
    const age = Date.now() - stored.saidAt;
    return !isNewer(version, stored.version) && age >= 0 && age < QUIET_MS;
  }

  private readClosed(): { [K in keyof Closed]?: unknown } | null {
    try {
      return this.plugin.app.loadLocalStorage(KEY) as { [K in keyof Closed]?: unknown } | null;
    } catch {
      return null;
    }
  }

  private keepClosed(version: string): void {
    this.closed = { version, saidAt: Date.now() };
    try {
      this.plugin.app.saveLocalStorage(KEY, this.closed);
    } catch {
      void 0;
    }
  }
}
