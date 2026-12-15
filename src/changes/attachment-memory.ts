import type { LocalState } from "../disk/bases";
import { hashText } from "../hash";
import { ATTACHMENT_WORDS } from "../shared/review-flow";
import { type HashAlgorithm, hashAlgorithmOfOid, isGitOid, isOidForAlgorithm } from "./blob-sha";

const isMismatchedOid = (sha: string, algo: HashAlgorithm): boolean => isGitOid(sha) && !isOidForAlgorithm(sha, algo);

export type Attachment =
  | {
      repoPath: string;
      base64: string | (() => Promise<string>);
      binary?: () => Promise<Blob | Uint8Array>;
      sha?: string;
      size?: number;
      expectSha?: string | null;
    }
  | { repoPath: string; skipped: "tooLarge" | "outsideFolder" | "notMine" };

export const ATTACHMENT_LATER = "it could not be sent just now, and specgit will try again shortly";
export const ATTACHMENT_NOT_SENT = "It could not be sent.";
export const ATTACHMENT_HELD = "it could not be sent after a few tries, and will be tried again when this note is next saved";

export const attachmentName = (repoPath: string): string => repoPath.split("/").pop() ?? repoPath;

export const ATTACHMENTS_KEPT = 500;

export class AttachmentMemory {
  private readonly key: string;
  private readonly sourceKey: string;
  private base: Record<string, string>;
  private sources: Record<string, string>;
  private readonly hashes = new Map<string, { mtime: number; size: number; sha: string }>();
  private algo: HashAlgorithm;

  constructor(
    place: string,
    private readonly state: LocalState,
    hashAlgorithm?: HashAlgorithm,
  ) {
    const id = hashText(place);
    this.key = `specgit-attachments-${id}`;
    this.sourceKey = `specgit-attachment-sources-${id}`;
    const stored = this.loadRecord(this.key);
    let resolvedAlgo: HashAlgorithm = hashAlgorithm ?? "sha1";
    if (hashAlgorithm === undefined) {
      for (const sha of Object.values(stored)) {
        if (isGitOid(sha)) {
          resolvedAlgo = hashAlgorithmOfOid(sha);
          break;
        }
      }
    }
    this.algo = resolvedAlgo;
    this.base = {};
    for (const [path, sha] of Object.entries(stored)) {
      if (!isMismatchedOid(sha, this.algo)) this.base[path] = sha;
    }
    const storedSources = this.loadRecord(this.sourceKey);
    this.sources = {};
    for (const [path, branch] of Object.entries(storedSources)) {
      if (path in this.base) this.sources[path] = branch;
    }
  }

  hashAlgorithm(): HashAlgorithm {
    return this.algo;
  }

  setHashAlgorithm(next: HashAlgorithm): void {
    if (this.algo === next) return;
    this.algo = next;
    let baseChanged = false;
    let sourcesChanged = false;
    for (const [path, sha] of Object.entries(this.base)) {
      if (!isOidForAlgorithm(sha, next)) {
        delete this.base[path];
        baseChanged = true;
        if (path in this.sources) {
          delete this.sources[path];
          sourcesChanged = true;
        }
      }
    }
    for (const [path, entry] of [...this.hashes]) {
      if (!isOidForAlgorithm(entry.sha, next)) this.hashes.delete(path);
    }
    if (baseChanged) {
      try {
        this.state.save(this.key, this.base);
      } catch {
        void 0;
      }
    }
    if (sourcesChanged) {
      try {
        this.state.save(this.sourceKey, this.sources);
      } catch {
        void 0;
      }
    }
  }

  private loadRecord(key: string): Record<string, string> {
    const stored = (() => {
      try {
        return this.state.load(key);
      } catch {
        return null;
      }
    })();
    return typeof stored === "object" && stored !== null && !Array.isArray(stored) && Object.values(stored).every((value) => typeof value === "string") ? { ...(stored as Record<string, string>) } : {};
  }

  agreedOf(repoPath: string): string | undefined {
    const sha = this.base[repoPath];
    if (sha !== undefined) {
      if (isMismatchedOid(sha, this.algo)) return undefined;
      delete this.base[repoPath];
      this.base[repoPath] = sha;
    }
    return sha;
  }

  sourceOf(repoPath: string): string | undefined {
    return this.sources[repoPath];
  }

  agree(repoPath: string, sha: string, source?: string): void {
    const shaChanged = this.base[repoPath] !== sha;
    delete this.base[repoPath];
    this.base[repoPath] = sha;
    let sourcesChanged = false;
    if (source !== undefined) {
      if (this.sources[repoPath] !== source) {
        this.sources[repoPath] = source;
        sourcesChanged = true;
      }
    } else if (repoPath in this.sources) {
      delete this.sources[repoPath];
      sourcesChanged = true;
    }
    if (shaChanged) {
      const keys = Object.keys(this.base);
      if (keys.length > ATTACHMENTS_KEPT) {
        for (const old of keys.slice(0, keys.length - ATTACHMENTS_KEPT)) {
          delete this.base[old];
          if (old in this.sources) {
            delete this.sources[old];
            sourcesChanged = true;
          }
        }
      }
      try {
        this.state.save(this.key, this.base);
      } catch {
        void 0;
      }
    }
    if (sourcesChanged) {
      try {
        this.state.save(this.sourceKey, this.sources);
      } catch {
        void 0;
      }
    }
  }

  async hash(path: string, stat: { mtime: number; size: number }, read: () => Promise<string>): Promise<string> {
    const known = this.hashes.get(path);
    if (known && known.mtime === stat.mtime && known.size === stat.size && !isMismatchedOid(known.sha, this.algo)) return known.sha;
    const sha = await read();
    this.hashes.set(path, { ...stat, sha });
    return sha;
  }
}

export type AttachmentMove = "same" | "take" | "both";

export function attachmentMove(vault: string, agreed: string, draft: string): AttachmentMove {
  if (draft === agreed || vault === draft) return "same";
  return vault === agreed ? "take" : "both";
}

export const ATTACHMENT_RETRY_MS = 15 * 60_000;

export const ATTACHMENT_RECHECK_MS = 5 * 60_000;

export function toldOf(attachments: readonly Attachment[]): string[] {
  const kinds = new Set(attachments.flatMap((one) => ("skipped" in one ? [one.skipped] : [])));
  return (["tooLarge", "outsideFolder", "notMine"] as const).filter((kind) => kinds.has(kind)).map((kind) => ATTACHMENT_WORDS[kind]);
}

export async function withBytes(attachments: readonly Attachment[]): Promise<{ attachments: Array<{ repoPath: string; base64: string }>; told: string[] }> {
  const read: Array<{ repoPath: string; base64: string }> = [];
  for (const attachment of attachments) if (!("skipped" in attachment)) read.push({ repoPath: attachment.repoPath, base64: typeof attachment.base64 === "string" ? attachment.base64 : await attachment.base64() });
  return { attachments: read, told: toldOf(attachments) };
}

export const ATTACHMENTS_SAID = (problems: ReadonlyArray<{ name: string; why: string; server?: true }>): string => {
  const sentence = (why: string): string => (/[.!?]$/.test(why) ? why : `${why}.`);
  const one = (problem: { name: string; why: string; server?: true }): string => (problem.server === true ? `${problem.name}. ${sentence(problem.why)}` : `${problem.name}: ${sentence(problem.why)}`);
  return problems.length === 1 ? `specgit saved this note, but not its file ${one(problems[0]!)}` : `specgit saved this note, but not its files. ${problems.map(one).join(" ")}`;
};
