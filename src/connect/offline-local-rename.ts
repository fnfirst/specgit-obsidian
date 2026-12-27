import type { App } from "obsidian";
import type { ChangesFlows } from "../changes/flows";
import type { ChangesModel } from "../changes/model";
import type { RenameMoveOutcome } from "../changes/rename-move";
import type { ReviewKey } from "../changes/review-key";
import type { Connections } from "./connections";
import { resolvePendingOfflineRename, type PendingOfflineRenameResult } from "./offline-rename";
import { baseBelongsToRepo, type BaseStore, type LocalState } from "../disk/bases";
import { type DocumentRef, fileFor, lookedRenamedNames, type MappingSettings, noteName, repoOfPlaceKey, uniqueNoteName } from "../mapping";
import type { GroupsRead } from "../review/review-api";
import { isGroupBranch } from "../shared/review-flow";
import type { Draft, StayDrafts } from "../stay/draft-state";

const STORAGE_KEY = "specgit-offline-local-renames";
const MAX_PLACES = 20;
const MAX_ENTRIES_PER_PLACE = 500;
const MAX_NOTICE_LEN = 140;

export interface OfflineLocalRenameMeta {
  sent?: string | null;
  sentTo?: ReviewKey | null;
  agreed?: string | undefined;
}

interface OfflineLocalRename {
  from: string;
  sent?: string;
  sentTo?: ReviewKey;
  agreed?: string;
  through?: string[];
}

export interface OfflineLocalRenamePort {
  record(from: string, to: string, meta?: OfflineLocalRenameMeta): void;
  hasSource(from: string): boolean;
  hasTarget(to: string): boolean;
}

export type OfflineLocalRenameFlush =
  | { kind: "none" }
  | { kind: "moved"; from: string; to: string }
  | { kind: "gone"; from: string; to: string }
  | { kind: "retry"; from: string; to: string }
  | { kind: "conflict"; from: string; remotePath: string };

function isReviewKey(value: unknown): value is ReviewKey {
  return typeof value === "string" && (value.startsWith("pr:") || value.startsWith("group:"));
}

function readEntry(raw: unknown): OfflineLocalRename | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as { from?: unknown; sent?: unknown; sentTo?: unknown; agreed?: unknown; through?: unknown };
  if (typeof rec.from !== "string" || rec.from === "") return null;
  const through = Array.isArray(rec.through)
    ? rec.through.filter((item): item is string => typeof item === "string" && item !== "")
    : undefined;
  return {
    from: rec.from,
    ...(typeof rec.sent === "string" && rec.sent !== "" ? { sent: rec.sent } : {}),
    ...(isReviewKey(rec.sentTo) ? { sentTo: rec.sentTo } : {}),
    ...(typeof rec.agreed === "string" && rec.agreed !== "" ? { agreed: rec.agreed } : {}),
    ...(through && through.length > 0 ? { through } : {}),
  };
}

function readAllPlaces(raw: unknown): Record<string, Record<string, OfflineLocalRename>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, OfflineLocalRename>> = {};
  for (const [place, table] of Object.entries(raw as Record<string, unknown>)) {
    if (place === "" || typeof table !== "object" || table === null || Array.isArray(table)) continue;
    const entries: Record<string, OfflineLocalRename> = {};
    for (const [path, value] of Object.entries(table as Record<string, unknown>)) {
      if (path === "") continue;
      const parsed = readEntry(value);
      if (parsed && parsed.from !== path) entries[path] = parsed;
    }
    if (Object.keys(entries).length > 0) out[place] = entries;
  }
  return out;
}

function offlineBothRenamedWords(oldPath: string, remotePath: string): string {
  let [oldName, remoteName] = lookedRenamedNames(null, oldPath, remotePath);
  const format = (a: string, b: string): string =>
    `${a} was also renamed to ${b} on GitHub while you were offline. Both are kept in Status.`;
  let text = format(oldName, remoteName);
  if (text.length > MAX_NOTICE_LEN) {
    const budget = Math.max(8, Math.floor((MAX_NOTICE_LEN - format("", "").length) / 2));
    oldName = uniqueNoteName(oldPath, budget);
    remoteName = uniqueNoteName(remotePath, budget);
    text = format(oldName, remoteName);
  }
  return text;
}

function offlineMoveRetryWords(path: string): string {
  const format = (name: string): string =>
    `Couldn't reach GitHub to move ${name}, so your rename is kept here. Try Resume sync again in a moment.`;
  const text = format(noteName(path));
  if (text.length <= MAX_NOTICE_LEN) return text;
  const budget = Math.max(8, MAX_NOTICE_LEN - format("").length);
  return format(uniqueNoteName(path, budget));
}

class OfflineLocalRenameStore {
  private loaded: Record<string, Record<string, OfflineLocalRename>> | null = null;
  private readonly suppressed = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<OfflineLocalRenameFlush>>();

  constructor(private readonly storage: LocalState) {}

  private data(): Record<string, Record<string, OfflineLocalRename>> {
    if (this.loaded === null) {
      try {
        this.loaded = readAllPlaces(this.storage.load(STORAGE_KEY));
      } catch {
        this.loaded = {};
      }
    }
    return this.loaded;
  }

  private persist(): void {
    const all = this.data();
    const placeKeys = Object.keys(all);
    for (const key of placeKeys) {
      const entries = all[key]!;
      const paths = Object.keys(entries);
      if (paths.length === 0) {
        delete all[key];
      } else if (paths.length > MAX_ENTRIES_PER_PLACE) {
        for (const old of paths.slice(0, paths.length - MAX_ENTRIES_PER_PLACE)) delete entries[old];
      }
    }
    const remaining = Object.keys(all);
    if (remaining.length > MAX_PLACES) {
      for (const old of remaining.slice(0, remaining.length - MAX_PLACES)) delete all[old];
    }
    try {
      this.storage.save(STORAGE_KEY, all);
    } catch {
      void 0;
    }
  }

  private suppressKey(from: string, to: string): string {
    return `${from}\0${to}`;
  }

  async duringOwnRename<T>(from: string, to: string, run: () => Promise<T>): Promise<T> {
    const key = this.suppressKey(from, to);
    this.suppressed.set(key, (this.suppressed.get(key) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = (this.suppressed.get(key) ?? 1) - 1;
      if (left > 0) this.suppressed.set(key, left);
      else this.suppressed.delete(key);
    }
  }

  isSuppressed(from: string, to: string): boolean {
    return (this.suppressed.get(this.suppressKey(from, to)) ?? 0) > 0;
  }

  record(place: string, from: string, to: string, meta?: OfflineLocalRenameMeta): void {
    if (place === "" || from === "" || to === "" || from === to) return;
    if (this.isSuppressed(from, to)) return;
    const all = this.data();
    const entries = all[place] ?? (all[place] = {});
    const prev = entries[from];
    if (prev !== undefined) {
      delete entries[from];
      if (prev.from === to) {
        delete entries[to];
        this.persist();
        return;
      }
      const through = [...new Set([...(prev.through ?? []), from])].filter((p) => p !== prev.from && p !== to);
      const sent = prev.sent ?? (typeof meta?.sent === "string" && meta.sent !== "" ? meta.sent : undefined);
      const sentTo = prev.sentTo ?? (meta?.sentTo ?? undefined);
      const agreed = prev.agreed ?? (typeof meta?.agreed === "string" && meta.agreed !== "" ? meta.agreed : undefined);
      entries[to] = {
        from: prev.from,
        ...(sent !== undefined ? { sent } : {}),
        ...(sentTo !== undefined ? { sentTo } : {}),
        ...(agreed !== undefined ? { agreed } : {}),
        ...(through.length > 0 ? { through } : {}),
      };
      this.persist();
      return;
    }
    if (Object.values(entries).some((one) => one.from === from)) return;
    const sent = typeof meta?.sent === "string" && meta.sent !== "" ? meta.sent : undefined;
    const sentTo = meta?.sentTo ?? undefined;
    const agreed = typeof meta?.agreed === "string" && meta.agreed !== "" ? meta.agreed : undefined;
    entries[to] = {
      from,
      ...(sent !== undefined ? { sent } : {}),
      ...(sentTo !== undefined ? { sentTo } : {}),
      ...(agreed !== undefined ? { agreed } : {}),
    };
    this.persist();
  }

  get(place: string, path: string): OfflineLocalRename | null {
    if (place === "" || path === "") return null;
    const found = this.data()[place]?.[path];
    return found ? { ...found, ...(found.through ? { through: [...found.through] } : {}) } : null;
  }

  hasSource(place: string, from: string): boolean {
    if (place === "" || from === "") return false;
    const entries = this.data()[place];
    if (!entries) return false;
    return Object.values(entries).some((one) => one.from === from);
  }

  forget(place: string, path: string): boolean {
    if (place === "" || path === "") return false;
    const entries = this.data()[place];
    if (!entries || entries[path] === undefined) return false;
    delete entries[path];
    this.persist();
    return true;
  }

  pruneDeleted(path: string, isFolder = false): boolean {
    if (path === "") return false;
    const all = this.data();
    const prefix = `${path}/`;
    let changed = false;
    for (const entries of Object.values(all)) {
      if (entries[path] !== undefined) {
        delete entries[path];
        changed = true;
      }
      if (isFolder) {
        for (const key of Object.keys(entries)) {
          if (key.startsWith(prefix)) {
            delete entries[key];
            changed = true;
          }
        }
      }
    }
    if (changed) this.persist();
    return changed;
  }

  clearRepo(repo: string): void {
    if (repo === "") return;
    const all = this.data();
    let changed = false;
    for (const place of Object.keys(all)) {
      if (repoOfPlaceKey(place) === repo) {
        delete all[place];
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  singleFlight(place: string, path: string, work: () => Promise<OfflineLocalRenameFlush>): Promise<OfflineLocalRenameFlush> {
    const key = `${place}\0${path}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const run = work().finally(() => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    });
    this.inFlight.set(key, run);
    return run;
  }
}

interface FlushOfflineLocalRenameDeps {
  path: string;
  place: string;
  config: MappingSettings & { stayConnected: boolean };
  store: OfflineLocalRenameStore;
  vaultExists: (path: string) => boolean;
  readOnly: () => boolean;
  isGrouped: (path: string) => boolean;
  renamedTo: (doc: DocumentRef) => Promise<{ path: string } | null | "unknown">;
  vaultPathFor: (repoPath: string) => string;
  lastDrafts?: ReadonlyMap<string, Draft> | null;
  queueMove: (from: string, to: string, meta?: Pick<OfflineLocalRename, "sent" | "sentTo" | "agreed">) => void;
  renameResult: (from: string) => Promise<RenameMoveOutcome> | null;
  settled: (path: string) => Promise<void> | null;
  forgetIntermediate?: (to: string, sources: readonly string[]) => void;
  noteSameTargetMoved?: (from: string, to: string) => void;
  notify: (message: string) => void;
}

function findRemoteDraftRename(
  firstOldPath: string,
  config: MappingSettings,
  lastDrafts: ReadonlyMap<string, Draft> | null | undefined,
): string | null {
  if (!lastDrafts) return null;
  for (const [candidate, draft] of lastDrafts) {
    if (candidate === firstOldPath || fileFor(config, candidate) === null) continue;
    if (draft.renamedFrom === firstOldPath || draft.removes?.get(firstOldPath) === candidate) return candidate;
  }
  return null;
}

function flushOfflineLocalRename(deps: FlushOfflineLocalRenameDeps): Promise<OfflineLocalRenameFlush> {
  return deps.store.singleFlight(deps.place, deps.path, async () => {
    const entry = deps.store.get(deps.place, deps.path);
    if (entry === null) return { kind: "none" };
    const firstOldPath = entry.from;
    const fromDoc = fileFor(deps.config, firstOldPath);
    const toDoc = fileFor(deps.config, deps.path);
    if (!fromDoc || !toDoc || fromDoc.repo !== toDoc.repo || firstOldPath === deps.path || !deps.vaultExists(deps.path)) {
      deps.store.forget(deps.place, deps.path);
      return { kind: "none" };
    }
    if (deps.readOnly() || deps.isGrouped(firstOldPath) || entry.sentTo?.startsWith("group:") === true) {
      deps.store.forget(deps.place, deps.path);
      return { kind: "none" };
    }
    const remote = await deps.renamedTo(fromDoc).catch(() => "unknown" as const);
    const remoteVaultPath =
      remote !== null && remote !== "unknown"
        ? deps.vaultPathFor(remote.path)
        : findRemoteDraftRename(firstOldPath, deps.config, deps.lastDrafts);
    if (remoteVaultPath !== null && remoteVaultPath !== firstOldPath) {
      if (remoteVaultPath === deps.path) {
        deps.noteSameTargetMoved?.(firstOldPath, deps.path);
        if (entry.through && entry.through.length > 0) deps.forgetIntermediate?.(deps.path, entry.through);
        deps.store.forget(deps.place, deps.path);
        return { kind: "moved", from: firstOldPath, to: deps.path };
      }
      deps.forgetIntermediate?.(deps.path, [firstOldPath, ...(entry.through ?? [])]);
      deps.store.forget(deps.place, deps.path);
      deps.notify(offlineBothRenamedWords(firstOldPath, remoteVaultPath));
      return { kind: "conflict", from: firstOldPath, remotePath: remoteVaultPath };
    }
    let outcome = deps.renameResult(firstOldPath);
    if (outcome === null) {
      deps.queueMove(firstOldPath, deps.path, {
        ...(entry.sent !== undefined ? { sent: entry.sent } : {}),
        ...(entry.sentTo !== undefined ? { sentTo: entry.sentTo } : {}),
        ...(entry.agreed !== undefined ? { agreed: entry.agreed } : {}),
      });
      outcome = deps.renameResult(firstOldPath);
    }
    const result: RenameMoveOutcome = outcome !== null ? await outcome.catch((): RenameMoveOutcome => "retry") : "gone";
    const waiting = deps.settled(deps.path);
    if (waiting !== null) await waiting.catch(() => undefined);
    if (result === "retry") {
      deps.notify(offlineMoveRetryWords(deps.path));
      return { kind: "retry", from: firstOldPath, to: deps.path };
    }
    if (result === "gone" || result === "collision") {
      deps.forgetIntermediate?.(deps.path, [firstOldPath, ...(entry.through ?? [])]);
      deps.store.forget(deps.place, deps.path);
      return { kind: "gone", from: firstOldPath, to: deps.path };
    }
    if (entry.through && entry.through.length > 0) deps.forgetIntermediate?.(deps.path, entry.through);
    deps.store.forget(deps.place, deps.path);
    return { kind: "moved", from: firstOldPath, to: deps.path };
  });
}

export function createOfflineLocalRenames(deps: {
  app: App;
  config: () => MappingSettings & { login: string; stayConnected: boolean; stayDrafts: StayDrafts };
  place: () => string;
  connections: Connections;
  bases: BaseStore;
  notify: (message: string) => void;
}) {
  const store = new OfflineLocalRenameStore({
    load: (key) => deps.app.loadLocalStorage(key) as unknown,
    save: (key, value) => deps.app.saveLocalStorage(key, value),
  });
  const port: OfflineLocalRenamePort = {
    record: (from, to, meta) => store.record(deps.place(), from, to, meta),
    hasSource: (from) => store.hasSource(deps.place(), from),
    hasTarget: (to) => store.get(deps.place(), to) !== null,
  };
  return {
    port,
    onDelete: (file: { path: string; children?: unknown }): void => {
      store.pruneDeleted(file.path, "children" in file);
    },
    onRename: (file: { path: string }, oldPath: string): void => {
      if (store.isSuppressed(oldPath, file.path)) return;
      const cfg = deps.config();
      const oldDoc = fileFor(cfg, oldPath);
      const newDoc = fileFor(cfg, file.path);
      if (oldDoc && deps.connections.isDisconnected(oldDoc)) {
        const sameRepo = newDoc !== null && newDoc.repo === oldDoc.repo;
        deps.connections.move(oldDoc, sameRepo ? newDoc : null);
        if (sameRepo && !deps.bases.has(file.path)) {
          const saved = deps.bases.read(oldPath);
          if (saved.status === "found" && baseBelongsToRepo(saved.base, oldDoc.repo)) deps.bases.move(oldPath, file.path);
        }
      }
      if (newDoc === null || (oldDoc !== null && oldDoc.repo !== newDoc.repo)) store.forget(deps.place(), oldPath);
    },
    leaveRepo: (repo: string, startedOver: boolean): void => {
      if (startedOver) store.clearRepo(repo);
    },
    resolveOnResume: (
      path: string,
      runtime: {
        stayPolicy?: (candidate: string, draft: Draft) => StayDrafts;
        lastDrafts: ReadonlyMap<string, Draft> | null;
        flows: Pick<ChangesFlows, "queueOfflineRename" | "renameResult" | "moves">;
        model: Pick<
          ChangesModel,
          "vaultPathFor" | "groupOf" | "row" | "unchangedRow" | "draftFor" | "readOnly" | "forgetDraftRenameSource" | "noteInboundDraftRename" | "retireDraftSource" | "doomedDraftFor"
        >;
        readGroups: (repo: string) => Promise<GroupsRead>;
        sentBase: (target: string, doc: DocumentRef) => Promise<string | null> | null;
        renamedTo: (doc: DocumentRef) => Promise<{ path: string } | null | "unknown">;
        gitCopyRead: (doc: DocumentRef) => Promise<string | null>;
      },
    ): Promise<PendingOfflineRenameResult> => {
      const cfg = deps.config();
      return resolvePendingOfflineRename({
        app: deps.app,
        path,
        config: cfg,
        connections: deps.connections,
        ...(runtime.stayPolicy ? { stayPolicy: runtime.stayPolicy } : {}),
        renamedTo: runtime.renamedTo,
        readGroups: runtime.readGroups,
        vaultPathFor: (repoPath) => runtime.model.vaultPathFor(repoPath),
        lastDrafts: runtime.lastDrafts,
        bases: deps.bases,
        sentBase: runtime.sentBase,
        gitCopyRead: runtime.gitCopyRead,
        duringOwnRename: (from, to, run) => store.duringOwnRename(from, to, run),
        flushLocal: (target) =>
          flushOfflineLocalRename({
            path: target,
            place: deps.place(),
            config: cfg,
            store,
            vaultExists: (p) => deps.app.vault.getAbstractFileByPath(p) !== null,
            readOnly: () => runtime.model.readOnly(),
            isGrouped: (p) => {
              if (runtime.model.groupOf(p) !== undefined) return true;
              const review = (runtime.model.row(p) ?? runtime.model.unchangedRow(p))?.review;
              if (Boolean(review?.pr?.group) || (review?.reviewBranch != null && isGroupBranch(review.reviewBranch))) return true;
              const draft = runtime.model.draftFor(p) ?? runtime.lastDrafts?.get(p);
              return draft !== undefined && isGroupBranch(draft.branch);
            },
            renamedTo: runtime.renamedTo,
            vaultPathFor: (repoPath) => runtime.model.vaultPathFor(repoPath),
            lastDrafts: runtime.lastDrafts,
            queueMove: (from, to, meta) => runtime.flows.queueOfflineRename(from, to, meta),
            renameResult: (from) => runtime.flows.renameResult(from),
            settled: (p) => runtime.flows.moves.settled(p),
            forgetIntermediate: (to, sources) => {
              for (const src of sources) runtime.model.forgetDraftRenameSource(to, src);
            },
            noteSameTargetMoved: (from, to) => {
              const doomed = runtime.model.doomedDraftFor(from)?.doomed ?? null;
              runtime.model.noteInboundDraftRename(from, to);
              runtime.model.retireDraftSource(from, doomed);
            },
            notify: deps.notify,
          }),
      });
    },
  };
}
