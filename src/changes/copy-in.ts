import type { BlobsAnswer, AttachmentFile, MainFile } from "../auth/git-copy";
import type { CommitScope, StreamCreateResult } from "../disk/vault-binary";
import { type DocumentRef, isHiddenPath, noteName } from "../mapping";
import { MAX_ATTACHMENT_BYTES, nameProblemLine, newPathProblem, type PauseCause, slowedBy } from "../shared/review-flow";
import { gitBlobSha, gitBlobShaOfText, type HashAlgorithm, hashAlgorithmOfOid, readStreamBounded } from "./blob-sha";
import { attachmentTarget, fileAttachmentLinks } from "./attachment-links";
import { type LeftOut, leftOutKinds, leftOutTotal } from "./left-out";
import { leftOutWords } from "../pick/words";

export interface CopyInFile {
  path: string;
  doc: DocumentRef;
  sha?: string | null;
}

export interface CopyInOptions {
  commit?: string | null;
  hashAlgorithm?: HashAlgorithm;
  others?: readonly string[];
  attachments?: ReadonlyMap<string, string>;
  top?: string;
}

export interface CopyInPorts {
  gitFile(doc: DocumentRef, at?: string | null): Promise<MainFile>;
  gitBlobs?(repo: string, commit: string, files: ReadonlyArray<{ sha: string; path: string }>): Promise<BlobsAnswer>;
  gitAttachment?(repo: string, at: string | null, path: string): Promise<AttachmentFile>;
  create(path: string, text: string): Promise<"created" | "exists" | "failed">;
  folderAt?(path: string): boolean;
  agreed?(repoPath: string, sha: string): void;
  createBinary?(path: string, bytes: ArrayBuffer): Promise<"created" | "exists" | "failed">;
  createBinaryStream?(path: string, stream: ReadableStream<Uint8Array>, size?: number, commit?: CommitScope): Promise<StreamCreateResult>;
  recordBase?(file: CopyInFile, text: string, sha: string): void;
  checkpoint?(): void;
  vaultPaths(): Iterable<string>;
  notWritten(path: string): void;
  during<T>(paths: string[], run: () => Promise<T>, left?: (result: T) => Readonly<Record<string, string>> | null): Promise<T>;
  blockedFor(): number;
  blockedBy?(): PauseCause;
  quietWaitMs?(): number;
  pause(ms: number): Promise<void>;
  clock(): number;
  current(): boolean;
  progress(done: number, total: number): void;
}

export interface CopyInResult {
  created: number;
  attachments: number;
  existed: number;
  gone: number;
  left: number;
  unreadable: string[];
  skipped: string[];
  refused?: string[];
  folders?: string[];
  unreached?: string[];
  leftOut: LeftOut;
  stopped: "slow" | "unreadable" | "unloaded" | null;
  slowBy?: PauseCause;
}

export const COPY_AT_ONCE = 4;
export const FILES_PER_BATCH = 50;
export const BATCHES_AT_ONCE = 2;
export const COPY_SLICE_MS = 12;
export const PROGRESS_EVERY_MS = 250;
export const CHECKPOINT_EVERY_MS = 5_000;

async function yieldForQuiet(ports: Pick<CopyInPorts, "current" | "quietWaitMs" | "pause">, onPaused?: () => void): Promise<void> {
  for (let spins = 0; spins < 32 && ports.current(); spins++) {
    const waitMs = ports.quietWaitMs?.() ?? 0;
    if (waitMs <= 0) return;
    await ports.pause(waitMs);
    onPaused?.();
  }
}

export async function copyIn(ports: CopyInPorts, files: readonly CopyInFile[], skipped: readonly string[] = [], options: CopyInOptions = {}): Promise<CopyInResult> {
  const result: CopyInResult = { created: 0, attachments: 0, existed: 0, gone: 0, left: 0, unreadable: [], skipped: [...skipped], leftOut: leftOutKinds(options.others ?? []), stopped: null };
  const commit = options.commit ?? null;
  const there = new Set([...ports.vaultPaths()].map((path) => path.toLowerCase()));
  let done = 0;
  let told = Number.NEGATIVE_INFINITY;
  let savedAt = ports.clock();
  const checkpoint = (final = false): void => {
    if (!final && ((ports.quietWaitMs?.() ?? 0) > 0 || ports.clock() - savedAt < CHECKPOINT_EVERY_MS)) return;
    ports.checkpoint?.();
    savedAt = ports.clock();
  };
  let sliceStart = ports.clock();
  const shown: Array<{ note: string; links: string[] }> = [];
  const settled = new Set<CopyInFile>();
  const refused: string[] = [];
  const folders: string[] = [];
  const wantAttachments = (options.attachments?.size ?? 0) > 0 && ports.gitAttachment !== undefined && (ports.createBinary !== undefined || ports.createBinaryStream !== undefined);
  const tell = (final = false): void => {
    if (!final && ports.clock() - told < PROGRESS_EVERY_MS) return;
    told = ports.clock();
    ports.progress(done, files.length);
  };
  const slice = async (): Promise<void> => {
    if (ports.clock() - sliceStart >= COPY_SLICE_MS) {
      await ports.pause(0);
      sliceStart = ports.clock();
    }
  };
  const mayGoOn = (): boolean => {
    if (result.stopped !== null) return false;
    if (!ports.current()) {
      result.stopped = "unloaded";
      return false;
    }
    if (ports.blockedFor() > 0) {
      result.stopped = "slow";
      if (ports.blockedBy?.() === "allowance") result.slowBy = "allowance";
      return false;
    }
    return true;
  };
  const land = async (file: CopyInFile, key: string, main: MainFile): Promise<"done" | "skip" | "unloaded"> => {
    if (main.kind === "unreadable") {
      there.delete(key);
      if (main.outage) result.stopped = "unreadable";
      else {
        result.unreadable.push(file.path);
        settled.add(file);
      }
      return "skip";
    }
    if (main.kind === "absent") {
      settled.add(file);
      there.delete(key);
      result.gone++;
      return "done";
    }
    await yieldForQuiet(ports, () => {
      sliceStart = ports.clock();
    });
    if (!ports.current()) {
      there.delete(key);
      result.stopped = "unloaded";
      return "unloaded";
    }
    const made = await ports.during([file.path], () => ports.create(file.path, main.text), (result) => (result === "created" ? { [file.path]: gitBlobShaOfText(main.text, hashAlgorithmOfOid(main.sha)) } : null));
    settled.add(file);
    if (made === "created") {
      result.created++;
      ports.recordBase?.(file, main.text, main.sha);
      if (wantAttachments) {
        const links = fileAttachmentLinks(file.path, main.text);
        if (links.length > 0) shown.push({ note: file.path, links });
      }
    } else {
      ports.notWritten(file.path);
      const folder = made === "exists" && ports.folderAt?.(file.path) === true;
      if (made === "exists" && !folder) result.existed++;
      else {
        (folder ? folders : refused).push(file.path);
        there.delete(key);
        return "skip";
      }
    }
    return "done";
  };
  const pending: CopyInFile[] = [];
  for (const file of files) {
    if (isHiddenPath(file.path)) {
      done++;
      settled.add(file);
    } else if (there.has(file.path.toLowerCase())) {
      result.existed++;
      done++;
      settled.add(file);
    } else pending.push(file);
  }
  tell();
  const alone: CopyInFile[] = [];
  const batchable = commit !== null && ports.gitBlobs !== undefined ? pending.filter((file) => file.sha) : [];
  const batched = new Set(batchable);
  for (const file of pending) if (!batched.has(file)) alone.push(file);
  if (batchable.length > 0) {
    const batches: CopyInFile[][] = [];
    for (let i = 0; i < batchable.length; i += FILES_PER_BATCH) batches.push(batchable.slice(i, i + FILES_PER_BATCH));
    let nextBatch = 0;
    let routeMissing = false;
    let batchOutages = 0;
    const runBatches = async (): Promise<void> => {
      while (mayGoOn()) {
        const batch = batches[nextBatch++];
        if (!batch) return;
        if (routeMissing) {
          alone.push(...batch);
          continue;
        }
        const taken: Array<{ file: CopyInFile; key: string }> = [];
        for (const file of batch) {
          const key = file.path.toLowerCase();
          if (there.has(key)) {
            result.existed++;
            done++;
            settled.add(file);
          } else {
            there.add(key);
            taken.push({ file, key });
          }
        }
        if (taken.length === 0) continue;
        const answer = await ports.gitBlobs!(taken[0]!.file.doc.repo, commit!, taken.map(({ file }) => ({ sha: file.sha!, path: file.doc.path })));
        if (answer.kind === "outage") {
          for (const { key } of taken) there.delete(key);
          if (++batchOutages > 1) {
            result.stopped = "unreadable";
            return;
          }
          alone.push(...taken.map(({ file }) => file));
          continue;
        }
        if (answer.kind === "missing") {
          routeMissing = true;
          for (const { file, key } of taken) {
            there.delete(key);
            alone.push(file);
          }
          continue;
        }
        for (const { file, key } of taken) {
          const read = answer.files.get(file.sha!);
          if (read?.kind !== "text") {
            there.delete(key);
            alone.push(file);
            continue;
          }
          const landed = await land(file, key, { kind: "file", text: read.text, sha: file.sha! });
          if (landed === "unloaded") return;
          if (landed === "done") done++;
          tell();
          await slice();
        }
        checkpoint();
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCHES_AT_ONCE, batches.length) }, runBatches));
  }
  let next = 0;
  const work = async (): Promise<void> => {
    while (mayGoOn()) {
      const file = alone[next++];
      if (!file) return;
      const key = file.path.toLowerCase();
      if (there.has(key)) {
        result.existed++;
        done++;
        settled.add(file);
      } else {
        there.add(key);
        const landed = await land(file, key, await ports.gitFile(file.doc, commit));
        if (landed === "unloaded") return;
        if (landed === "skip") continue;
        done++;
        checkpoint();
      }
      tell();
      await slice();
    }
  };
  if (result.stopped === null) await Promise.all(Array.from({ length: Math.min(COPY_AT_ONCE, alone.length) }, work));
  const copiedAttachments = new Set<string>();
  if (wantAttachments && result.stopped === null && shown.length > 0) {
    const attachments = options.attachments!;
    const candidates = [...attachments.keys()];
    const wanted = new Map<string, string>();
    for (const { note, links } of shown) {
      for (const link of links) {
        const target = attachmentTarget(link, note, candidates, options.top ?? "");
        const repoPath = target === null ? undefined : attachments.get(target);
        if (target !== null && repoPath !== undefined && !wanted.has(target)) wanted.set(target, repoPath);
      }
    }
    const queue = [...wanted];
    let at = 0;
    const bring = async (): Promise<void> => {
      while (mayGoOn()) {
        const one = queue[at++];
        if (!one) return;
        const [path, repoPath] = one;
        const key = path.toLowerCase();
        if (there.has(key)) continue;
        there.add(key);
        const read = await ports.gitAttachment!(files[0]?.doc.repo ?? "", commit, repoPath);
        const algo = read.kind === "bytes" || read.kind === "stream" ? (read.sha ? hashAlgorithmOfOid(read.sha) : options.hashAlgorithm ?? (commit ? hashAlgorithmOfOid(commit) : "sha1")) : (options.hashAlgorithm ?? "sha1");
        const landed = await landCopiedAttachment(ports, path, read, algo);
        if (landed.status === "created") {
          ports.agreed?.(repoPath, landed.sha);
          result.attachments++;
          copiedAttachments.add(path);
        } else {
          if (landed.status !== "exists") there.delete(key);
          if (landed.status === "outage") result.stopped = "unreadable";
        }
        await slice();
      }
    };
    await Promise.all(Array.from({ length: Math.min(COPY_AT_ONCE, queue.length) }, bring));
  }
  checkpoint(true);
  result.leftOut = leftOutKinds((options.others ?? []).filter((path) => !copiedAttachments.has(path)));
  result.left = files.length - result.created - result.existed - result.gone - files.filter((file) => isHiddenPath(file.path)).length;
  result.refused = refused;
  result.folders = folders;
  result.unreached = files.filter((file) => !settled.has(file)).map((file) => file.path);
  tell(true);
  return result;
}

async function landCopiedAttachment(ports: CopyInPorts, path: string, read: AttachmentFile, algo: HashAlgorithm = "sha1"): Promise<StreamCreateResult> {
  if (read.kind === "unreadable") return { status: read.outage ? "outage" : "failed" };
  if (read.kind !== "stream" && read.kind !== "bytes") return { status: "failed" };
  if (read.kind === "stream" && read.size !== undefined && read.size > MAX_ATTACHMENT_BYTES) {
    await read.stream.cancel().catch(() => undefined);
    return { status: "failed" };
  }
  await yieldForQuiet(ports);
  if (!ports.current()) return { status: "failed" };
  let entered = false;
  const commit: CommitScope = (run) => {
    entered = true;
    return ports.during([path], run);
  };
  const finish = (outcome: StreamCreateResult): StreamCreateResult => {
    if (outcome.status !== "created" && entered) ports.notWritten(path);
    return outcome;
  };
  if (read.kind === "stream" && ports.createBinaryStream) {
    return finish(await ports.createBinaryStream(path, read.stream, read.size, commit));
  }
  let bytes: ArrayBuffer;
  if (read.kind === "stream") {
    const got = await readStreamBounded(read.stream, MAX_ATTACHMENT_BYTES, read.size);
    if (!got.ok) return { status: got.outage ? "outage" : "failed" };
    bytes = got.bytes;
  } else {
    if (read.bytes.byteLength > MAX_ATTACHMENT_BYTES) return { status: "failed" };
    bytes = read.bytes;
  }
  if (ports.createBinary) {
    const made = await commit(() => ports.createBinary!(path, bytes));
    return finish(made === "created" ? { status: "created", sha: await gitBlobSha(bytes, algo) } : { status: made });
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
  return finish(await ports.createBinaryStream!(path, stream, bytes.byteLength, commit));
}

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const named = (paths: readonly string[], nameOf: (path: string) => string = noteName): string => {
  const names = paths.slice(0, 3).map(nameOf);
  return paths.length > 3 ? `${names.join(", ")} and ${paths.length - 3} more` : names.join(", ");
};

const refusedWords = (path: string): string => {
  const problem = newPathProblem(path);
  return `${noteName(path)} wasn't copied. ${problem ? nameProblemLine(problem) : "This computer couldn't make the file."}`;
};

export function copiedWords(result: CopyInResult): string {
  const notes = (count: number): string => (count === 1 ? "1 note" : `${count} notes`);
  const parts: string[] = [];
  const refused = result.refused ?? [];
  const folders = result.folders ?? [];
  if (result.created > 0) parts.push(`Copied ${notes(result.created)}${result.attachments > 0 ? ` and ${result.attachments === 1 ? "1 file" : `${result.attachments} files`}` : ""} into your vault.`);
  else if (result.left === 0 && result.skipped.length === 0) parts.push("Nothing needed copying.");
  if (result.unreadable.length > 0) parts.push(`${named(result.unreadable)} couldn't be read, so ${result.unreadable.length === 1 ? "it was" : "they were"} left out.`);
  if (result.skipped.length > 0) parts.push(`${named(result.skipped)} ${result.skipped.length === 1 ? "was" : "were"} left out: another note has the same name in different capitals.`);
  if (folders.length > 0) parts.push(folders.length === 1 ? `There's already a folder named ${fileName(folders[0]!)} here.` : `There are already folders named ${named(folders, fileName)} here.`);
  if (refused.length === 1) parts.push(refusedWords(refused[0]!));
  else if (refused.length > 1) parts.push(`${named(refused)} weren't copied because this computer refused their names.`);
  const unreached = result.left - result.unreadable.length - refused.length - folders.length;
  if (unreached > 0 && result.stopped !== null) {
    const why = result.stopped === "slow" ? slowedBy(result.slowBy ?? "github") : result.stopped === "unloaded" ? "copying was stopped" : null;
    const one = unreached === 1 ? result.unreached?.[0] : undefined;
    if (one !== undefined) parts.push(why === null ? `Couldn't read ${noteName(one)} just now. Try again.` : `${noteName(one)} wasn't copied because ${why}.`);
    else parts.push(`${notes(unreached)} ${unreached === 1 ? "wasn't" : "weren't"} copied because ${why ?? "specgit couldn't read them just now"}. The Status tab offers them again.`);
  }
  if (leftOutTotal(result.leftOut) > 0) parts.push(leftOutWords(result.leftOut));
  return parts.join(" ");
}
