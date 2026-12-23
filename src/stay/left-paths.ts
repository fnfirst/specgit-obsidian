import { gitBlobShaOfText, hashAlgorithmOfOid } from "../changes/blob-sha";
import type { CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import type { NotePhase } from "../status";
import { stripBom, toLf } from "../disk/line-endings";
import { matchesDraftIdentity } from "./draft-state";
import type { StayData } from "./state";

type Gone = Pick<CacheEntry, "sha" | "lfSha">;

const SAVE_BY_REPLACING_MS = 2_000;

interface Left {
  gone: Gone | null;
  made: boolean;
  at: number;
  trashed: boolean;
  before: Left | null;
}

interface LeftPathDeps {
  read(path: string): Promise<string | null>;
  wordOfDelete(path: string): boolean;
  remembered(path: string): boolean;
  phase(path: string): NotePhase;
}

const sameText = (text: string, gone: Gone): boolean => {
  const algo = hashAlgorithmOfOid(gone.sha);
  const shas = [gitBlobShaOfText(text, algo), gitBlobShaOfText(stripBom(toLf(text)), algo)];
  return shas.includes(gone.sha) || (gone.lfSha !== undefined && shas.includes(gone.lfSha));
};

export const forgetRemembered = (data: Pick<StayData, "kept" | "seen">, paths: readonly string[]): void => {
  for (const path of paths) delete data.seen?.[path];
  data.kept = data.kept.filter((path) => !paths.includes(path));
};

export const releaseCaughtUp = (looked: Looked, data: Pick<StayData, "kept" | "seen">): boolean => {
  if (!looked.drafts?.level) return false;
  const caughtUp = [...looked.drafts.byPath].filter(([path, draft]) => {
    const file = looked.files.get(path);
    const remembered = data.kept.includes(path) || data.seen?.[path] !== undefined;
    return remembered && draft.added === true && !looked.repo.has(path) && file !== undefined && matchesDraftIdentity(file, draft);
  });
  forgetRemembered(data, caughtUp.map(([path]) => path));
  return caughtUp.length > 0;
};

export class LeftPaths {
  private readonly paths = new Map<string, Left>();

  left(path: string, gone: Gone | null, at: number, trashed = false): void {
    const held = this.paths.get(path);
    this.paths.set(path, { gone: held ? held.gone : gone, made: false, at, trashed, before: held ? { ...held, before: null } : null });
  }

  made(path: string, now: number): void {
    const held = this.paths.get(path);
    if (!held) return;
    if (held.trashed || now - held.at > SAVE_BY_REPLACING_MS) held.made = true;
    else if (held.before) this.paths.set(path, held.before);
    else this.paths.delete(path);
  }

  clear(): void {
    this.paths.clear();
  }

  waiting(looked: Looked): boolean {
    return [...this.paths].some(([path, held]) => held.made && looked.files.has(path));
  }

  async newNotes(looked: Looked, deps: LeftPathDeps): Promise<string[]> {
    const found: string[] = [];
    for (const [path, held] of [...this.paths]) {
      if (!held.made || !looked.files.has(path)) continue;
      if (looked.repo.has(path)) {
        if (!deps.wordOfDelete(path)) this.paths.delete(path);
        continue;
      }
      const text = await deps.read(path);
      if (text === null || this.paths.get(path) !== held || !held.made || deps.phase(path) === "joining") continue;
      this.paths.delete(path);
      if (deps.phase(path) === "live") continue;
      if (deps.remembered(path) && (held.gone === null || !sameText(text, held.gone))) found.push(path);
    }
    return found;
  }
}
