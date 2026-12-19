import { toLf } from "../disk/line-endings";
import { gitBlobSha } from "./blob-sha";
import type { FileCache, ForeignSwitchHint } from "./cache";

interface SwitchCacheInput {
  left: FileCache;
  next: FileCache;
  leftRepo: string;
  nextRepo: string;
  dirtyPaths: ReadonlySet<string>;
  statOf: (path: string) => { mtime?: unknown; size?: unknown } | undefined;
}

export function inheritForeignOnSwitch({ left, next, leftRepo, nextRepo, dirtyPaths, statOf }: SwitchCacheInput): void {
  const keptForeign = new Map([...left.foreignFiles()].filter(([path]) => left.foreignOrigin(path) !== nextRepo));
  next.inherit(keptForeign, (path) => left.foreignOrigin(path) ?? "");
  const inheritedHints = new Map<string, ForeignSwitchHint>();
  const leftPending = left.pendingForeignHints();
  for (const path of keptForeign.keys()) {
    const hint = leftPending.get(path);
    if (hint) inheritedHints.set(path, hint);
  }
  if (leftRepo !== nextRepo) {
    const snapshots = left.matchedOrSentSnapshots();
    next.inherit(new Map([...snapshots].map(([path, entry]) => [path, entry.sha])), () => leftRepo);
    for (const [path, entry] of snapshots) {
      const stat = statOf(path);
      const switchStat =
        stat && typeof stat.mtime === "number" && typeof stat.size === "number"
          ? { switchMtime: stat.mtime, switchSize: stat.size }
          : {};
      inheritedHints.set(path, {
        leftMtime: entry.mtime,
        leftSize: entry.size,
        leftAt: entry.at,
        dirty: dirtyPaths.has(path),
        ...switchStat,
      });
    }
  }
  if (inheritedHints.size > 0) next.markPendingForeign(inheritedHints);
}

interface PrepareSwitchInput<TFile> {
  cache: FileCache;
  dirtyPaths: ReadonlySet<string>;
  openPaths: Iterable<string>;
  liveText: (path: string) => string | null;
  getFile: (path: string) => TFile | null;
  readText: (file: TFile) => Promise<string>;
  readBinary: (file: TFile) => Promise<ArrayBuffer>;
  listFiles: () => ReadonlyArray<{ path: string; mtime: number; size: number }>;
  settleText: (path: string) => Promise<void>;
}

export async function prepareSwitchCache<TFile>(input: PrepareSwitchInput<TFile>): Promise<void> {
  const candidates = new Set(input.dirtyPaths);
  for (const path of input.openPaths) {
    if (path !== "") candidates.add(path);
  }
  const dirtySaves: Array<Promise<void>> = [];
  for (const path of candidates) {
    const entry = input.cache.get(path);
    if (!entry || (entry.base === null && entry.sent === undefined)) continue;
    const live = input.liveText(path);
    const file = input.getFile(path);
    if (live === null || !file) continue;
    const dirty = input.dirtyPaths.has(path);
    dirtySaves.push(
      input
        .readText(file)
        .then(async (disk) => {
          if (dirty ? live !== disk : toLf(live) !== toLf(disk) && (await gitBlobSha(new TextEncoder().encode(disk).buffer, input.cache.hashAlgorithm())) === entry.sha) {
            await input.settleText(path);
          }
        })
        .catch(() => undefined),
    );
  }
  if (dirtySaves.length > 0) await Promise.all(dirtySaves);
  await input.cache.refreshMatchedOrSent(
    input.listFiles(),
    async (path) => {
      const file = input.getFile(path);
      return file ? input.readBinary(file) : null;
    },
    input.dirtyPaths,
  );
}
