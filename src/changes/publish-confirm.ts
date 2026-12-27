import { noteName } from "../mapping";
import {
  canOverrideChangesRequested,
  changesRequestedPublishConfirm,
  changesRequestedReviewersOf,
  documentsIn,
  groupPublishWords,
  hasUnacknowledgedChangesNotes,
  publishConfirm,
  publishQuotaSentence,
  setPublishConfirm,
  unitLabel,
  type ChangesNoteIdentity,
  type PrInfo,
  type PublishQuota,
} from "../shared/review-flow";
import type { FlowDeps } from "./flow-deps";
import { mapLimit } from "./flow-helpers";
import type { ChangeRow } from "./model";
import { CHECKING_WORDS } from "./words";

const DETAILS_BATCH = 50;

interface PublishConfirmInput {
  deps: FlowDeps;
  rows: readonly ChangeRow[];
  others: readonly ChangeRow[];
  toDelete: readonly ChangeRow[];
  costing: number;
  document?: boolean;
  entities: readonly string[];
  singleGroupId: string | undefined;
  guard?: { readonly signal: AbortSignal; stale(): boolean } | null;
  fallbackPrOf: (row: ChangeRow) => PrInfo | null;
}

interface PublishConfirmContext {
  group: ChangeRow["unit"]["group"];
  quota: PublishQuota | null;
  costing: number;
  repoLabel: string | undefined;
  withBoard: boolean;
  totalCount: number;
  shownNotes: ChangesNoteIdentity[];
}

async function readUnprotectedChangesNotes(
  others: readonly ChangeRow[],
  deps: FlowDeps,
  fallbackPrOf: (row: ChangeRow) => PrInfo | null,
  fresh: boolean,
): Promise<ChangesNoteIdentity[]> {
  const fetchByRepo = new Map<string, Set<number>>();
  const prOfRow = new Map<ChangeRow, PrInfo>();
  for (const row of others) {
    const liveRow = fresh
      ? (row.group ? deps.model.group(row.group.id) : deps.model.row(row.change.path)) ?? row
      : row;
    const pr = liveRow.review?.pr ?? row.review?.pr ?? fallbackPrOf(liveRow) ?? fallbackPrOf(row);
    if (!pr || pr.number <= 0) continue;
    if (!fresh && (pr.isDraft || pr.state === "draft")) continue;
    prOfRow.set(row, pr);
    if ((fresh || row.review?.pr?.reviewers === undefined) && row.doc.repo) {
      let set = fetchByRepo.get(row.doc.repo);
      if (!set) fetchByRepo.set(row.doc.repo, (set = new Set()));
      set.add(pr.number);
    }
  }

  const fetchedByRepo = new Map<string, Map<number, PrInfo>>();
  const needsStatusFallback = new Set<string>();
  if (fetchByRepo.size > 0) {
    if (typeof deps.review.details === "function") {
      for (const [repo, set] of fetchByRepo) {
        const numbers = [...set];
        if (fresh) deps.review.invalidateDetails?.(repo, numbers);
        const merged = new Map<number, PrInfo>();
        let gotAny = false;
        let rateLimited = false;
        let fallback = false;
        for (let at = 0; at < numbers.length; at += DETAILS_BATCH) {
          const chunk = numbers.slice(at, at + DETAILS_BATCH);
          const result = await deps.review
            .details(repo, chunk, fresh ? { fresh: true } : undefined)
            .catch(() => "failed" as const);
          if (result instanceof Map) {
            gotAny = true;
            for (const [num, detail] of result) merged.set(num, detail);
            continue;
          }
          if (result !== null && typeof result === "object" && "limited" in result) {
            rateLimited = true;
          } else {
            fallback = true;
          }
          break;
        }
        if (gotAny) fetchedByRepo.set(repo, merged);
        if (fallback && !rateLimited) needsStatusFallback.add(repo);
      }
    } else if (fresh) {
      for (const repo of fetchByRepo.keys()) needsStatusFallback.add(repo);
    }
  }

  const fetchedStatusByRow = new Map<ChangeRow, PrInfo>();
  if (fresh) {
    const statusTargets: ChangeRow[] = [];
    for (const [row, base] of prOfRow) {
      const repo = row.doc.repo;
      const fromDetails = repo ? fetchedByRepo.get(repo)?.get(base.number) : undefined;
      if (fromDetails !== undefined) continue;
      if (needsStatusFallback.has(repo) || fetchedByRepo.has(repo)) statusTargets.push(row);
    }
    if (statusTargets.length > 0) {
      await mapLimit(statusTargets, 4, async (row) => {
        const read = await deps.review.status(row.doc).catch(() => null);
        if (read?.pr) fetchedStatusByRow.set(row, read.pr);
      });
    }
  }

  const displayNameCounts = new Map<string, number>();
  for (const row of others) {
    const label = row.group ? row.group.overview.name : noteName(row.change.path);
    displayNameCounts.set(label, (displayNameCounts.get(label) ?? 0) + 1);
  }
  const notes: ChangesNoteIdentity[] = [];
  for (const row of others) {
    const base = prOfRow.get(row);
    if (!base) continue;
    const pr =
      (row.doc.repo ? fetchedByRepo.get(row.doc.repo)?.get(base.number) : undefined) ??
      fetchedStatusByRow.get(row) ??
      base;
    if (!canOverrideChangesRequested(pr)) continue;
    const label = row.group ? row.group.overview.name : noteName(row.change.path);
    const file = !row.group && (displayNameCounts.get(label) ?? 0) > 1 ? row.change.path : label;
    const target = base.number > 0 ? `#${base.number}` : row.group ? `g:${row.group.id}` : row.change.path;
    for (const one of changesRequestedReviewersOf(pr)) {
      notes.push({ login: one.login, ...(one.body ? { body: one.body } : {}), file, target });
    }
  }
  return notes;
}

export async function reconfirmUnprotectedChanges(
  input: Pick<PublishConfirmInput, "deps" | "others" | "entities" | "singleGroupId" | "guard" | "fallbackPrOf">,
  context: PublishConfirmContext,
): Promise<boolean> {
  const { deps, entities, singleGroupId } = input;
  const handle = deps.model.operations.tryStart({
    kind: "publish",
    scope: singleGroupId ? "group" : "note",
    entities,
    label: CHECKING_WORDS,
    source: "user",
    phase: "executing",
    modal: true,
  });
  if (handle === null) return false;
  try {
    return await recheckChangesLoop(input, context, handle);
  } finally {
    handle.finish();
  }
}

async function recheckChangesLoop(
  input: Pick<PublishConfirmInput, "deps" | "others" | "guard" | "fallbackPrOf">,
  context: PublishConfirmContext,
  handle: NonNullable<ReturnType<FlowDeps["model"]["operations"]["tryStart"]>>,
): Promise<boolean> {
  const { deps, others, guard, fallbackPrOf } = input;
  while (true) {
    handle.setPhase("executing", { modal: true, label: CHECKING_WORDS });
    const freshNotes = await readUnprotectedChangesNotes(others, deps, fallbackPrOf, true);
    if (guard?.stale()) return false;
    if (!hasUnacknowledgedChangesNotes(context.shownNotes, freshNotes)) return true;
    context.shownNotes = freshNotes;
    const overrideWords = changesRequestedPublishConfirm(freshNotes, {
      quota: context.group ? null : context.quota,
      needed: context.group ? 0 : context.costing,
      repoLabel: context.repoLabel,
      withBoard: context.withBoard,
      noun: "note",
      count: context.totalCount,
    });
    handle.setPhase("confirming", { modal: true, label: undefined });
    const ok = await deps.dialogs.confirm({
      title: overrideWords.title,
      description: overrideWords.description,
      confirmLabel: overrideWords.confirm,
      ...(guard ? { signal: guard.signal } : {}),
    });
    if (!ok || guard?.stale()) return false;
  }
}

export async function confirmPublishDialog(
  input: PublishConfirmInput,
): Promise<{ confirmed: true; context: PublishConfirmContext } | { confirmed: false }> {
  const { deps, rows, others, toDelete, costing, document: isDocument, entities, singleGroupId, guard, fallbackPrOf } = input;
  const group = rows.length === 1 ? rows[0]!.unit.group : undefined;
  const hasBoard = others.some((row) =>
    row.group ? row.group.files.some((file) => /\.canvas$/i.test(file.path)) : /\.canvas$/i.test(row.change.path),
  );
  const hasNote = others.some((row) =>
    row.group ? row.group.files.some((file) => !/\.canvas$/i.test(file.path)) : !/\.canvas$/i.test(row.change.path),
  );
  const withBoard = hasBoard && hasNote;
  const allNames = rows.map((row) => unitLabel(row.unit, () => noteName(row.change.path)));
  const totalCount = rows.reduce((n, row) => n + documentsIn(row.unit), 0);
  const targetRepos = new Set((others.length > 0 ? others : rows).map((row) => row.doc.repo).filter(Boolean));
  const repoLabel = targetRepos.size === 1 ? [...targetRepos][0] : undefined;
  const single = publishConfirm("note", others.length === 1 ? { name: noteName(others[0]!.change.path) } : undefined);
  const quota = costing > 0 ? deps.model.publishQuota() : null;
  const singleQuota = publishQuotaSentence(1, quota, undefined, repoLabel);
  const crNotes = await readUnprotectedChangesNotes(others, deps, fallbackPrOf, false);
  const context: PublishConfirmContext = {
    group,
    quota,
    costing,
    repoLabel,
    withBoard,
    totalCount,
    shownNotes: crNotes,
  };
  if (others.length === 0) return { confirmed: true, context };

  const words =
    crNotes.length > 0
      ? changesRequestedPublishConfirm(crNotes, {
          quota: group ? null : quota,
          needed: group ? 0 : costing,
          repoLabel,
          withBoard,
          noun: "note",
          count: totalCount,
        })
      : group
        ? { ...groupPublishWords(group, "note"), confirm: "Publish" }
        : isDocument
          ? { ...single, description: singleQuota ? `${single.description} ${singleQuota}` : single.description }
          : setPublishConfirm(
              allNames,
              totalCount,
              withBoard,
              quota,
              0,
              costing,
              toDelete.length,
              "note",
              repoLabel,
            );

  const handle = deps.model.operations.tryStart({
    kind: "publish",
    scope: singleGroupId ? "group" : "note",
    entities,
    source: "user",
    phase: "confirming",
    modal: true,
  });
  if (handle === null) return { confirmed: false };
  try {
    const ok = await deps.dialogs.confirm({
      title: words.title,
      description: words.description,
      confirmLabel: words.confirm,
      ...(guard ? { signal: guard.signal } : {}),
    });
    if (!ok || guard?.stale()) return { confirmed: false };
    const clear = await recheckChangesLoop(input, context, handle);
    return clear ? { confirmed: true, context } : { confirmed: false };
  } finally {
    handle.finish();
  }
}
