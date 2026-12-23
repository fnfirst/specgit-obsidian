import { gitBlobShaOfText, hashAlgorithmOfOid } from "../changes/blob-sha";
import type { CacheEntry } from "../changes/cache";
import { toLf } from "../disk/line-endings";
import type { DocumentRef } from "../mapping";
import type { Draft } from "./draft-state";
import type { StayPorts } from "./types";

export interface DraftTaken {
  path: string;
  doc: DocumentRef;
  draft: Pick<Draft, "branch">;
  entry: Pick<CacheEntry, "base"> | undefined;
  samePublished: boolean;
}

const KEEP = (): void => {};

export class DraftStarts {
  private readonly known = new Map<string, { branch: string; base: string }>();

  constructor(private readonly ports: Pick<StayPorts, "draftBase" | "baseText" | "recordBase" | "rebase">) {}

  async baseFor({ path, doc, draft, entry, samePublished }: DraftTaken): Promise<() => void> {
    const { ports } = this;
    const base = entry?.base ?? null;
    if (entry === undefined || base === null || samePublished) return KEEP;
    const known = this.known.get(path);
    if (known?.branch === draft.branch && known.base === base) return KEEP;
    const start = (await ports.draftBase?.(doc, draft.branch).catch(() => null)) ?? null;
    const move = (to: string | null): void => {
      ports.rebase(path, to);
      Object.assign(entry, { base: to });
    };
    if (start === null) return () => move(null);
    const sha = gitBlobShaOfText(start.base, hashAlgorithmOfOid(base));
    const published = ports.baseText(path, base);
    if (sha === base || (published !== null && toLf(published) === toLf(start.base))) {
      this.known.set(path, { branch: draft.branch, base });
      return KEEP;
    }
    return () => {
      ports.recordBase(path, doc, toLf(start.base), start.base);
      move(sha);
      this.known.set(path, { branch: draft.branch, base: sha });
    };
  }
}
