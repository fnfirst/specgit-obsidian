import type { CopyInFile } from "../changes/copy-in";
import { missingNotes } from "../changes/missing-notes";
import { leftOutKinds } from "../changes/left-out";
import { isHiddenPath, isRepoName, LISTED_FILE, normalizeFolder } from "../mapping";
import type { Mapping } from "../mapping-switch";
import { proposeFolder } from "./folder";
import type { CopyInQuestion, FolderAnswer, FolderQuestion, SwitchQuestion } from "./folder-modals";
import { CHOOSE_A_REPOSITORY_FIRST, linked, SETUP_BAD_LINK, SETUP_SIGN_IN, SIGN_IN, STILL_WORKING } from "./words";

export interface PickedRepo {
  name: string;
  isPrivate: boolean | null;
}

export interface RepoInfo {
  files: string[] | null;
  isPrivate: boolean | null;
  branch: string | null;
}

export interface PickerUi {
  pickRepository(): Promise<PickedRepo | null>;
  confirmPublic(repo: string): Promise<boolean>;
  confirmFolder(question: FolderQuestion | Promise<FolderQuestion>): Promise<FolderAnswer | null>;
  pickFolder(): Promise<string | null>;
  confirmSetup(repo: string): Promise<boolean>;
  confirmCopyIn(question: CopyInQuestion): Promise<boolean>;
  confirmSwitch(question: SwitchQuestion): Promise<boolean>;
  bringForward(): boolean;
}

export interface CopyInProgressState {
  repo: string;
  done: number;
  total: number;
}

export interface PickerDeps {
  ui: PickerUi;
  settings(): { repo: string; folder: string };
  apply(mapping: Mapping, options?: { fromLink?: boolean }): Promise<void>;
  repoInfo(repo: string): Promise<RepoInfo>;
  listing?(repo: string): Promise<{ commit: string | null; files: ReadonlyMap<string, string> } | null>;
  vaultPaths(): string[];
  unsent(): Promise<number | null>;
  copyIn(files: readonly CopyInFile[], skipped?: readonly string[]): Promise<void>;
  onCopyProgress?(progress: CopyInProgressState | null): void;
  switchFence?(active: boolean, applied?: boolean): void;
  onLinked?(): void;
  isPathOwnedElsewhere?(repo: string, folder: string, vaultPath: string): boolean;
  signedIn(): boolean;
  signIn(): Promise<void>;
  notify(message: string): void;
  notifyWithAction(message: string, label: string, run: () => void): void;
}

const mappingOf = (repo: string, { folder, branch }: { folder: string; branch: string | null }): Mapping => ({ repo, folder, ...(branch === null ? {} : { branch }) });

export class RepoPicker {
  private busy = false;

  constructor(private readonly deps: PickerDeps) {}

  async chooseRepository(): Promise<void> {
    await this.alone(async () => {
      const picked = await this.deps.ui.pickRepository();
      if (picked !== null) await this.link(picked.name, { isPrivate: picked.isPrivate });
    });
  }

  async chooseFolder(): Promise<void> {
    await this.alone(async () => {
      const { repo } = this.deps.settings();
      if (!isRepoName(repo)) return this.deps.notify(CHOOSE_A_REPOSITORY_FIRST);
      let applied = false;
      this.deps.switchFence?.(true);
      try {
        const settled = await this.folderFor(repo, this.deps.repoInfo(repo));
        if (settled === null) return;
        await this.deps.apply(mappingOf(repo, settled));
        applied = true;
        await this.offerCopy(repo, settled);
      } finally {
        this.deps.onCopyProgress?.(null);
        this.deps.switchFence?.(false, applied);
      }
    });
  }

  async setUp(repo: string | undefined): Promise<void> {
    await this.alone(async () => {
      if (repo === undefined || !isRepoName(repo)) return this.deps.notify(SETUP_BAD_LINK);
      if (!this.deps.signedIn()) return this.deps.notifyWithAction(SETUP_SIGN_IN, SIGN_IN, () => void this.deps.signIn());
      if (await this.deps.ui.confirmSetup(repo)) await this.link(repo, { fromLink: true, isPrivate: null });
    });
  }

  private async alone(step: () => Promise<void>): Promise<void> {
    if (this.busy) {
      if (!this.deps.ui.bringForward()) this.deps.notify(STILL_WORKING);
      return;
    }
    this.busy = true;
    try {
      await step();
    } finally {
      this.busy = false;
    }
  }

  private async link(repo: string, options?: { fromLink?: boolean; isPrivate?: boolean | null }): Promise<void> {
    let confirmedPublic = false;
    let prefetched: Promise<RepoInfo> | null = null;
    if (options?.isPrivate === false) {
      if (!(await this.deps.ui.confirmPublic(repo))) return;
      confirmedPublic = true;
    } else if (options?.isPrivate !== true) {
      const info = await this.deps.repoInfo(repo);
      if (info.isPrivate === false) {
        if (!(await this.deps.ui.confirmPublic(repo))) return;
        confirmedPublic = true;
      }
      prefetched = Promise.resolve(info);
    }
    const from = this.deps.settings().repo;
    const unsent = from !== repo && isRepoName(from) ? await this.deps.unsent() : 0;
    if ((unsent === null || unsent > 0) && !(await this.deps.ui.confirmSwitch({ from, to: repo, unsent }))) return;
    let applied = false;
    this.deps.switchFence?.(true);
    try {
      const settled = await this.folderFor(repo, prefetched ?? this.deps.repoInfo(repo));
      if (settled === null) return;
      if (!confirmedPublic && settled.isPrivate === false && !(await this.deps.ui.confirmPublic(repo))) return;
      if (options?.fromLink) await this.deps.apply(mappingOf(repo, settled), { fromLink: true });
      else await this.deps.apply(mappingOf(repo, settled));
      applied = true;
      await this.offerCopy(repo, settled);
    } finally {
      this.deps.onCopyProgress?.(null);
      this.deps.switchFence?.(false, applied);
    }
    if (!applied) return;
    this.deps.onLinked?.();
    this.deps.notify(linked(repo));
  }

  private async folderFor(repo: string, source: Promise<RepoInfo>): Promise<(RepoInfo & { folder: string }) | null> {
    const read = source.then(({ files, isPrivate, branch }) => {
      const hidden = files?.filter((path) => LISTED_FILE.test(path) && isHiddenPath(path)).length ?? 0;
      const documents = files?.filter((path) => LISTED_FILE.test(path) && !isHiddenPath(path)) ?? null;
      const proposal = files === null ? null : proposeFolder(files, this.deps.vaultPaths());
      const question: FolderQuestion = { repo, proposal, unread: files === null, total: documents?.length ?? 0, hidden };
      return { files, isPrivate, branch, proposal, question };
    });
    let known: Promise<FolderQuestion> = read.then(({ question }) => question);
    for (;;) {
      const answer = await this.deps.ui.confirmFolder(known);
      if (answer === null) return null;
      const { files, isPrivate, branch, proposal, question } = await read;
      known = Promise.resolve(question);
      if (answer === "whole") return { folder: "", files, isPrivate, branch };
      if (answer === "use") return { folder: proposal === null ? "" : normalizeFolder(proposal.folder), files, isPrivate, branch };
      const chosen = await this.deps.ui.pickFolder();
      if (chosen !== null) return { folder: normalizeFolder(chosen), files, isPrivate, branch };
    }
  }

  private async offerCopy(repo: string, settled: { folder: string; files: string[] | null }): Promise<void> {
    if (settled.files === null) return;
    const targetPath = (path: string): string => (settled.folder === "" ? path : `${settled.folder}/${path}`);
    const ownedElsewhere = (path: string): boolean => this.deps.isPathOwnedElsewhere?.(repo, settled.folder, targetPath(path)) === true;
    const eligibleFiles = settled.files.filter((path) => !ownedElsewhere(path));
    const { copy: missing, skipped } = missingNotes(eligibleFiles, this.deps.vaultPaths(), [], settled.folder);
    const hidden = eligibleFiles.filter((path) => LISTED_FILE.test(path) && isHiddenPath(path)).length;
    const held = new Set(this.deps.vaultPaths().map((path) => path.toLowerCase()));
    const every = (await this.deps.listing?.(repo).catch(() => null))?.files.keys() ?? eligibleFiles;
    const leftOut = leftOutKinds([...every].filter((path) => !ownedElsewhere(path) && !held.has(targetPath(path).toLowerCase())));
    if (missing.length === 0 || !(await this.deps.ui.confirmCopyIn({ repo, count: missing.length, hidden, leftOut }))) return;
    this.deps.onCopyProgress?.({ repo, done: 0, total: missing.length });
    await this.deps.copyIn(missing.map((path) => ({ path: targetPath(path), doc: { repo, path } })), skipped);
    this.deps.onCopyProgress?.({ repo, done: missing.length, total: missing.length });
  }
}
