import { groupWrites } from "../changes/burst";
import { agreedOf } from "../changes/cache";
import { missingNotes } from "../changes/missing-notes";
import { type ChangeRow, draftEntry, type Looked } from "../changes/model";
import { CasePathIndex } from "../mapping";
import type { NoticeHandle } from "../notices";
import { GROUP_NOT_ON_WORDS, GROUP_PLAN_WORDS, slowedBy, STATUS_BAR } from "../shared/review-flow";
import type { Activity } from "./activity";
import { preserveCompactCanvasFormat } from "./canvas-rename";
import { type Draft, follows, type StayDrafts } from "./draft-state";
import type { WriteBudget } from "./limits";
import { changeKey, hasOwnOrAgreedDraft, type OutboundPlan } from "./outbound";
import type { StayData, StayState } from "./state";
import type { StayPorts } from "./types";
import { STAY_SAID } from "./words";

export const HEARD_AWAITING_WAITS_MS = [1_500, 3_000, 6_000, 12_000] as const;

export function cancelAndClearMap<K>(map: Map<K, () => void>): void {
  for (const cancel of map.values()) cancel();
  map.clear();
}

export function clearTimerMap<K>(map: Map<K, { cancel: () => void }>): void {
  for (const entry of map.values()) entry.cancel();
  map.clear();
}

export function isUnchangedForFlurry(looked: Looked, path: string, seen: Readonly<Record<string, string>> | null): boolean {
  const entry = looked.files.get(path);
  if (entry === undefined) return false;
  if (entry.sha === looked.repo.get(path) || entry.sha === entry.base || entry.sha === seen?.[path]) return true;
  if (agreedOf(entry) === entry.sha) return true;
  const draft = looked.drafts?.byPath.get(path);
  return draft !== undefined && draft.blob !== null && (entry.sha === draft.blob || entry.same === draft.blob);
}

export function buildSynthesizedUndoRows(
  looked: Looked,
  existingRows: readonly ChangeRow[],
  login: string,
  ports: Pick<StayPorts, "documentFor" | "inGroup">,
  policyFor: (path: string, draft: Pick<Draft, "blob">) => StayDrafts,
): ChangeRow[] {
  const drafts = looked.drafts;
  if (!drafts) return [];
  const present = new Set(existingRows.map((row) => row.change.path));
  const out: ChangeRow[] = [];
  for (const [path, entry] of looked.files) {
    if (present.has(path)) continue;
    const agreed = agreedOf(entry);
    if (entry.sent === undefined || agreed === undefined || entry.sha === agreed) continue;
    const draft = drafts.byPath.get(path);
    if (!draft || draft.blob === null || draft.blob !== entry.sent) continue;
    if (ports.inGroup(path) && draft.inGroup !== true) continue;
    if (!follows(draft, login, entry, policyFor(path, draft))) continue;
    const doc = ports.documentFor(path);
    if (!doc) continue;
    const repoSha = looked.repo.get(path) ?? null;
    const change = {
      kind: "edited" as const,
      path,
      sha: entry.sha,
      repoSha,
      mainMoved: repoSha !== null && entry.base !== null && repoSha !== entry.base,
      baseUnknown: entry.base === null,
      base: entry.base,
    };
    out.push({ change, doc, review: null, entry: null, unit: draftEntry(change) });
  }
  return out;
}

export async function prepareCanvasBeforeCommit(
  path: string,
  baseSha: string | null,
  ports: Pick<StayPorts, "baseText" | "vault" | "lookAgain">,
  activity: Activity,
  isCurrent: () => boolean,
  sentSha?: string | null,
): Promise<"proceed" | "skip-unchanged"> {
  if (!/\.canvas$/i.test(path)) return "proceed";
  const baseText = (baseSha !== null ? ports.baseText(path, baseSha) : null) ?? (sentSha ? ports.baseText(path, sentSha) : null);
  if (baseText === null) return "proceed";
  const currentText = await ports.vault.read(path);
  if (currentText === null || !isCurrent()) return "proceed";
  const preserved = preserveCompactCanvasFormat(baseText, currentText);
  if (preserved === null) return "proceed";
  activity.ownWrite(path);
  const written = await ports.vault.process(path, (cur) => (cur === currentText ? preserved : null));
  if (written !== "written") {
    activity.notWritten(path);
    return "proceed";
  }
  if (preserved === baseText) {
    ports.lookAgain();
    return "skip-unchanged";
  }
  return "proceed";
}

export function syncBurstNoticeHandle(
  looked: Looked | null,
  data: StayData,
  burstPaths: Set<string>,
  notice: NoticeHandle | null,
  removedPath?: string,
): NoticeHandle | null {
  if (burstPaths.size === 0 && notice === null) return null;
  const before = burstPaths.size;
  if (removedPath !== undefined) burstPaths.delete(removedPath);
  if (looked !== null) {
    const heldNewPaths = new Set<string>();
    const burstKeys = new Set(data.burst);
    for (const row of looked.rows) {
      if (row.change.kind !== "new" && row.change.kind !== "renamed") continue;
      const key = changeKey(row.change);
      if (burstKeys.has(key) || data.held.includes(key)) heldNewPaths.add(row.change.path);
    }
    for (const path of [...burstPaths]) {
      const entry = looked.files.get(path);
      const draft = looked.drafts?.byPath.get(path);
      const hasSyncedDraft =
        entry !== undefined &&
        draft !== undefined &&
        draft.blob !== null &&
        (entry.sha === draft.blob || entry.same === draft.blob || agreedOf(entry) === entry.sha);
      const stillHeld =
        !hasSyncedDraft &&
        (heldNewPaths.has(path) || (data.editsHeld?.[path] !== undefined && data.heldWhy?.[path] === "flurry"));
      if (!stillHeld) burstPaths.delete(path);
    }
  }
  if (notice === null) return null;
  if (burstPaths.size === 0) {
    if (notice.shown()) notice.hide();
    return null;
  }
  if (!notice.shown()) return null;
  if (burstPaths.size < before) notice(STAY_SAID.burstRemaining(burstPaths.size));
  return notice;
}

export const groupBurstFiles = async (
  looked: Looked,
  files: readonly ChangeRow[],
  ports: Pick<StayPorts, "groupsOn" | "groupsLocked" | "notify" | "createGroup" | "lookAgain">,
  budget: WriteBudget,
  state: StayState,
  isOn: () => boolean,
): Promise<{ grouped: number; left: number }> => {
  if (!ports.groupsOn()) {
    ports.notify(GROUP_NOT_ON_WORDS);
    return { grouped: 0, left: 0 };
  }
  if (ports.groupsLocked()) {
    ports.notify(GROUP_PLAN_WORDS);
    return { grouped: 0, left: 0 };
  }
  if (files.length < 2) {
    ports.notify(files.length === 1 ? "A group needs two or more files, so this one stays in the Status tab." : "Nothing is waiting to be grouped.");
    return { grouped: 0, left: files.length };
  }
  const cost = groupWrites(files.length, files.reduce((sum, row) => sum + (looked.files.get(row.change.path)?.size ?? 0), 0));
  const blocked = budget.waitFor(cost);
  if (blocked > 0) {
    ports.notify(`${slowedBy(budget.blockedBy())}. Try again in ${Math.ceil(blocked / 60_000)} min.`);
    return { grouped: 0, left: files.length };
  }
  const made = await ports.createGroup([...files]);
  if (made.writes > 0) budget.spend(made.writes);
  if (made.outcome === "limited") budget.limited(made.retryAfterMs, made.by);
  state.save();
  if (made.outcome !== "made" || !isOn()) return { grouped: 0, left: files.length };
  ports.lookAgain();
  return { grouped: files.length, left: 0 };
};

export function reconcileHeardAwaiting(input: {
  looked: Looked;
  now: number;
  heardAwaitingLook: Set<string>;
  heardLater: Set<string>;
  retries: Map<string, { strikes: number; until: number }>;
  stepWait: (map: Map<string, { strikes: number; until: number }>, path: string, now: number, waits: readonly number[]) => number | null;
  onWake: (ms: number) => void;
}): void {
  const { looked, now, heardAwaitingLook, heardLater, retries } = input;
  if (!looked.drafts) return;
  for (const path of [...heardAwaitingLook]) {
    if (looked.drafts.byPath.has(path)) {
      heardAwaitingLook.delete(path);
      retries.delete(path);
      heardLater.add(path);
      continue;
    }
    const until = input.stepWait(retries, path, now, HEARD_AWAITING_WAITS_MS);
    if (until !== null) input.onWake(Math.max(0, until - now));
    else {
      heardAwaitingLook.delete(path);
      retries.delete(path);
    }
  }
}

export function pruneDeletedLocally(looked: Looked, data: StayData): boolean {
  const deleted = data.deletedLocally;
  if (!deleted) return false;
  let changed = false;
  for (const path of Object.keys(deleted)) {
    if (!looked.files.has(path)) continue;
    delete deleted[path];
    changed = true;
  }
  return changed;
}

export { LiveDeletes } from "./live-deletes";

export function syncForeignOriginHolds(looked: Looked, data: StayData, login: string, onHold?: () => void): boolean {
  const known = new Set(data.foreignOrigins ?? []);
  let changed = false;
  if (looked.foreign) {
    for (const path of looked.foreign) {
      if (!known.has(path)) {
        known.add(path);
        changed = true;
      }
    }
  }
  for (const path of [...known]) {
    if (looked.repo.has(path) || hasOwnOrAgreedDraft(looked.files.get(path), looked.drafts?.byPath.get(path), login)) {
      known.delete(path);
      changed = true;
    }
  }
  if (changed) {
    if (known.size === 0) delete data.foreignOrigins;
    else data.foreignOrigins = [...known];
  }
  let addedHold = false;
  if (data.baseline !== null && known.size > 0) {
    const baseline = new Set(data.baseline);
    for (const row of looked.rows) {
      if (row.change.kind !== "new" || !known.has(row.change.path)) continue;
      if (hasOwnOrAgreedDraft(looked.files.get(row.change.path), looked.drafts?.byPath.get(row.change.path), login)) continue;
      const key = changeKey(row.change);
      if (!baseline.has(key) && !data.committed.includes(key) && !data.held.includes(key)) {
        data.baseline.push(key);
        baseline.add(key);
        addedHold = true;
      }
    }
  }
  if (addedHold) onHold?.();
  return addedHold;
}

export async function runFirstLookBaseline(input: {
  looked: Looked;
  generation: number;
  ports: StayPorts;
  state: StayState;
  beginFirstLook: () => void;
  markStartedOutbound: () => void;
  setCopying: (value: { generation: number; paths: Set<string>; lower: Set<string> } | null) => void;
  awaitCopyOutbound: () => Promise<void>;
  clearOwnBlobs: (path: string) => void;
  isCurrent: () => boolean;
}): Promise<boolean> {
  const { looked, generation, ports, state } = input;
  const { data } = state;
  data.baselinePending = true;
  data.seen = Object.fromEntries([...looked.repo].map(([path, sha]) => [path, looked.files.get(path)?.base ?? sha]));
  data.guessed = [...looked.repo.keys()].filter((path) => (looked.files.get(path)?.base ?? null) === null);
  const login = ports.login();
  data.baseline = looked.rows
    .filter((row) => !hasOwnOrAgreedDraft(looked.files.get(row.change.path), looked.drafts?.byPath.get(row.change.path), login))
    .map((row) => changeKey(row.change));
  state.save();
  input.beginFirstLook();
  const deleted = new Set(looked.deleted.map((gone) => gone.path));
  const caseIndex = CasePathIndex.fromPaths(looked.files.keys(), ports.vault.loadedEntries?.());
  let heldCase = false;
  for (const [path, sha] of looked.repo) {
    if (looked.files.has(path) || deleted.has(path) || caseIndex.collision(path) === null) continue;
    delete data.seen[path];
    if (data.caseHeld?.[path] !== sha) {
      (data.caseHeld ??= {})[path] = sha;
      heldCase = true;
    }
  }
  const absent = missingNotes(looked.repo.keys(), looked.files.keys(), deleted);
  const missing = absent.copy.flatMap((path) => {
    const doc = ports.documentFor(path);
    return doc ? [{ path, doc }] : [];
  });
  if (missing.length === 0) {
    if (heldCase) {
      state.save();
      ports.holdsChanged?.();
    }
    return false;
  }
  input.markStartedOutbound();
  const copyPaths = new Set([...missing.map(({ path }) => path), ...absent.skipped]);
  input.setCopying({ generation, paths: copyPaths, lower: new Set([...copyPaths].map((path) => path.toLowerCase())) });
  let copied: Awaited<ReturnType<StayPorts["copyIn"]>>;
  try {
    copied = await ports.copyIn(missing, input.isCurrent, absent.skipped);
  } finally {
    input.setCopying(null);
    await input.awaitCopyOutbound();
  }
  if (!input.isCurrent()) return true;
  for (const { path } of missing) {
    if (ports.vault.exists(path)) continue;
    delete data.seen[path];
    input.clearOwnBlobs(path);
  }
  for (const path of absent.skipped) {
    if (ports.vault.exists(path)) continue;
    delete data.seen[path];
    const sha = looked.repo.get(path);
    if (sha !== undefined && data.caseHeld?.[path] !== sha) {
      (data.caseHeld ??= {})[path] = sha;
      heldCase = true;
    }
  }
  state.save();
  if (heldCase) ports.holdsChanged?.();
  if (copied.created > 0) {
    ports.lookAgain();
    return true;
  }
  return false;
}

export function notifyOutboundRecorded(input: {
  recorded: { pendingDraft: boolean; closedEdits: number; atStartNew: number; arrived: number };
  plan: OutboundPlan;
  groupable: number;
  ports: StayPorts;
  burstPaths: Set<string>;
  burstNotice: NoticeHandle | null;
  groupHeld: () => void;
}): NoticeHandle | null {
  const { recorded, plan, groupable, ports, burstPaths } = input;
  let burstNotice = input.burstNotice;
  if (recorded.pendingDraft) ports.lookAgain();
  if (recorded.closedEdits > 0) ports.notify(STAY_SAID.editsClosed(recorded.closedEdits), { label: "Show them", run: () => ports.openStatus?.() }, { lasting: true });
  if (recorded.atStartNew > 0) ports.notify(STAY_SAID.atStart(recorded.atStartNew));
  if (recorded.arrived > 0) {
    const action = groupable >= 2 && ports.groupsOn() && !ports.groupsLocked() ? { label: STATUS_BAR.group, run: input.groupHeld } : undefined;
    if (plan.burst !== null) {
      for (const item of plan.hold) if (!item.atStart) burstPaths.add(item.path);
      const heldNow = burstPaths.size;
      const changedAtOnce = plan.burst;
      const words = STAY_SAID.burst(Math.max(heldNow, changedAtOnce));
      if (burstNotice?.shown()) burstNotice.hide();
      burstNotice = ports.notify(words, action, { lasting: true, pinned: true }) ?? null;
    } else if (burstNotice?.shown()) {
      for (const item of plan.hold) if (!item.atStart) burstPaths.add(item.path);
      burstNotice(STAY_SAID.burst(burstPaths.size));
    } else {
      ports.notify(STAY_SAID.flurry(recorded.arrived), action);
    }
  }
  return burstNotice;
}
