import type { App, Plugin } from "obsidian";
import { vaultLoadedEntries } from "../disk/guarded-vault";
import { DRAFT_SAID } from "../stay/words";
import { type NameProblem, nameHoldsLine, renameToSaveLine } from "../shared/review-flow";
import { type HoldRename, holdRenameOf, nameNounOf } from "./name-hold";

declare module "obsidian" {
  interface App {
    commands: { executeCommandById(id: string): boolean };
  }
}

const SETTLE_MS = 1_000;

export const holdLineOf = (problem: NameProblem | null, path: string): string | null => (problem === null ? null : renameToSaveLine(problem, nameNounOf(path)));

interface HoldModel {
  nameProblem(path: string): NameProblem | null;
  vaultPathFor(path: string): string;
}

export const holdRenameFor = (app: App, model: HoldModel, path: string): HoldRename | null => {
  const problem = model.nameProblem(path);
  return problem === null ? null : holdRenameOf(path, problem, (repoPath) => model.vaultPathFor(repoPath), vaultLoadedEntries(app.vault));
};

export async function renameHeldNote(app: App, model: HoldModel, path: string): Promise<void> {
  const how = holdRenameFor(app, model, path);
  const file = app.vault.getFileByPath(path);
  if (how === null || file === null) return;
  if (how.kind === "rename") {
    await app.fileManager.renameFile(file, how.to);
    return;
  }
  await app.workspace.getLeaf("tab").openFile(file);
  app.commands.executeCommandById(how.kind === "edit" ? "workspace:edit-file-title" : "file-explorer:reveal-active-file");
}

export interface NoticeHandle {
  shown(): boolean;
  hide(): void;
}

interface NameHoldNoticePorts {
  nameHold(path: string): NameProblem | null;
  active(): boolean;
  show(message: string, actions: ReadonlyArray<{ label: string; run: () => void }>): NoticeHandle | void;
  rename(path: string): void;
  labelFor(path: string): string;
  openStatus(): void;
  later(run: () => void, ms: number): () => void;
}

class NameHoldNotices {
  private readonly told = new Set<string>();
  private readonly waiting = new Set<string>();
  private readonly covered = new Set<string>();
  private handle: NoticeHandle | null = null;
  private cancel: (() => void) | null = null;

  constructor(private readonly ports: NameHoldNoticePorts) {}

  created(path: string): void {
    this.waiting.add(path);
    this.cancel?.();
    this.cancel = this.ports.later(() => this.settle(), SETTLE_MS);
  }

  gone(path: string): void {
    this.waiting.delete(path);
    if (!this.covered.delete(path)) return;
    if (this.covered.size === 0) this.close();
  }

  looked(): void {
    if (this.waiting.size > 0) this.settle();
  }

  private close(): void {
    this.handle?.hide();
    this.handle = null;
  }

  private settle(): void {
    this.cancel = null;
    if (!this.ports.active()) {
      this.waiting.clear();
      return;
    }
    const fresh = [...this.waiting].filter((path) => !this.told.has(path) && this.ports.nameHold(path) !== null);
    if (fresh.length === 0) return;
    if (this.handle?.shown() !== true) {
      this.handle = null;
      this.covered.clear();
    }
    for (const path of fresh) {
      this.told.add(path);
      this.waiting.delete(path);
      this.covered.add(path);
    }
    this.close();
    const only = this.covered.size === 1 ? [...this.covered][0]! : null;
    const problem = only === null ? null : this.ports.nameHold(only);
    if (only !== null && problem !== null) {
      this.handle = this.ports.show(holdLineOf(problem, only)!, [{ label: this.ports.labelFor(only), run: () => this.ports.rename(only) }]) ?? null;
      return;
    }
    this.handle = this.ports.show(nameHoldsLine(this.covered.size), [{ label: DRAFT_SAID.offerTogetherButton, run: () => this.ports.openStatus() }]) ?? null;
  }
}

export function setUpNameHoldNotices(plugin: Plugin, app: App, ports: NameHoldNoticePorts & { tracked(path: string): boolean; subscribe(listener: () => void): () => void }): void {
  const notices = new NameHoldNotices(ports);
  const file = (entry: { path: string; children?: unknown }): boolean => !("children" in entry) && ports.tracked(entry.path);
  app.workspace.onLayoutReady(() => {
    plugin.registerEvent(app.vault.on("create", (entry) => (file(entry) ? notices.created(entry.path) : undefined)));
    plugin.registerEvent(app.vault.on("delete", (entry) => notices.gone(entry.path)));
    plugin.registerEvent(
      app.vault.on("rename", (entry, from) => {
        notices.gone(from);
        if (file(entry)) notices.created(entry.path);
      }),
    );
  });
  plugin.register(ports.subscribe(() => notices.looked()));
}
