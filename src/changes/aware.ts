import { anonymousDisplayName, draftStateWord, groupWriters, type GroupOverview, type InFlightBranch, isGroupBranch, isViewersBranch, joinList, NAMES_SHOWN, openedBy, safeText, sameLogin } from "../shared/review-flow";
import type { PresenceRead } from "../review/review-api";

export interface AwareDraft {
  branch: string;
  state: "Draft" | "In review";
  names: string;
  at: string;
  others: string;
  othersMany?: boolean;
  mine: boolean;
  lastOther?: string | null;
  inNote: boolean | null;
}

export interface AwareRow {
  path: string;
  live: string | null;
  who: { names: string; many: boolean } | null;
  draft: AwareDraft | null;
}

export interface AwareState {
  live: AwareRow[];
  progress: AwareRow[];
  groups: ReadonlyMap<string, { names: string }>;
  settled: ReadonlySet<string>;
  own: ReadonlySet<string>;
  counts: { inProgress: number; live: number };
}

export interface AwareInput {
  viewer: string | null;
  paths: Readonly<Record<string, readonly InFlightBranch[]>>;
  overviews: ReadonlyMap<string, GroupOverview>;
  names?: Readonly<Record<string, string>>;
  presence: PresenceRead | null;
  vaultPath(path: string): string;
  fileAt(vaultPath: string): { holds(blob: string): boolean } | null;
}

export function awarenessOn(paths: Readonly<Record<string, readonly InFlightBranch[]>> | undefined, presence: PresenceRead | null): boolean {
  if (presence?.kind === "docs") return true;
  return Object.values(paths ?? {}).some((entries) => entries.some((entry) => entry.writers !== undefined));
}

function pickDraft(entries: readonly InFlightBranch[], viewer: string | null): InFlightBranch | null {
  let own: InFlightBranch | null = null;
  let newest: InFlightBranch | null = null;
  for (const entry of entries) {
    if (!entry.isReviewBranch || isGroupBranch(entry.branch) || entry.changedStatus === "removed") continue;
    if (own === null && isViewersBranch(entry, viewer)) own = entry;
    if (newest === null || entry.lastCommitAt > newest.lastCommitAt) newest = entry;
  }
  return own ?? newest;
}

export const writersOf = (entry: InFlightBranch): string[] => (entry.writers && entry.writers.length > 0 ? entry.writers : [openedBy(entry) ?? entry.authorLogin ?? ""].filter((login) => login !== ""));

export function displayNamesOf(
  paths: Readonly<Record<string, readonly InFlightBranch[]>>,
  presence: PresenceRead | null,
  extraNames?: Readonly<Record<string, string>>,
): Map<string, string> {
  const names = new Map<string, string>();
  const record = (login: string | null | undefined, name: string | null | undefined): void => {
    if (!login || !name) return;
    const shown = safeText(name, 40);
    if (shown === "") return;
    const key = login.toLowerCase();
    const existing = names.get(key);
    if (!existing || (existing.toLowerCase() === key && shown.toLowerCase() !== key)) names.set(key, shown);
  };
  if (extraNames) {
    for (const [login, name] of Object.entries(extraNames)) record(login, name);
  }
  if (presence?.kind === "docs" && presence.names) {
    for (const [login, name] of Object.entries(presence.names)) record(login, name);
  }
  for (const entries of Object.values(paths)) {
    for (const entry of entries) record(entry.authorLogin, entry.authorName);
  }
  return names;
}

const shownLogin = (login: string, displayNames: ReadonlyMap<string, string>): string => displayNames.get(login.toLowerCase()) ?? login;

export function listedNames(names: readonly string[]): string {
  if (names.length <= NAMES_SHOWN) return joinList(names);
  return `${names.slice(0, NAMES_SHOWN - 1).join(", ")} and ${names.length - (NAMES_SHOWN - 1)} more`;
}

function distinctLogins(logins: readonly string[]): string[] {
  const seen = new Set<string>();
  return logins.filter((login) => {
    const key = login.toLowerCase();
    if (!login || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatWriters(logins: readonly string[], viewer: string | null, displayNames: ReadonlyMap<string, string>): string {
  const unique = distinctLogins(logins);
  const mine = unique.some((login) => sameLogin(login, viewer));
  const others = unique.filter((login) => !sameLogin(login, viewer)).map((login) => shownLogin(login, displayNames));
  return listedNames([...(mine ? ["you"] : []), ...others]);
}

function formatLiveWho(
  people: readonly string[],
  agents: number,
  viewer: string | null,
  displayNames: ReadonlyMap<string, string>,
): { names: string; many: boolean } | null {
  const others = distinctLogins(people)
    .filter((login) => !sameLogin(login, viewer))
    .map((login) => anonymousDisplayName(shownLogin(login, displayNames)));
  const agentWords = agents <= 0 ? [] : [agents === 1 ? "an agent" : `${agents} agents`];
  const names = [...others, ...agentWords];
  if (names.length === 0) return null;
  return { names: listedNames(names), many: others.length + Math.max(agents, 0) !== 1 };
}

export function awareState(input: AwareInput): AwareState | null {
  if (!awarenessOn(input.paths, input.presence)) return null;
  const { viewer } = input;
  const displayNames = displayNamesOf(input.paths, input.presence, input.names);
  const rows = new Map<string, AwareRow>();
  const groups = new Map<string, { names: string }>();
  const inGroups = new Set<string>();
  const inProgress = new Set<string>();
  const settled = new Set<string>();
  const own = new Set<string>();
  const byBranch = new Map<string, Array<(typeof input.paths)[string][number]>>();
  for (const list of Object.values(input.paths)) for (const entry of list) if (isGroupBranch(entry.branch)) byBranch.set(entry.branch, [...(byBranch.get(entry.branch) ?? []), entry]);
  for (const [repoPath, entries] of Object.entries(input.paths)) {
    const path = input.vaultPath(repoPath);
    const file = input.fileAt(path);
    if (!file) continue;
    if (entries.some((entry) => entry.isReviewBranch && entry.docBlobSha !== undefined && file.holds(entry.docBlobSha))) settled.add(path);
    const group = entries.find((entry) => isGroupBranch(entry.branch) && input.overviews.has(entry.branch));
    if (group) {
      inGroups.add(path);
      inProgress.add(path);
      const overview = input.overviews.get(group.branch)!;
      if (!groups.has(overview.id)) groups.set(overview.id, { names: formatWriters(groupWriters(byBranch.get(group.branch) ?? []), viewer, displayNames) });
      continue;
    }
    const picked = pickDraft(entries, viewer);
    if (!picked) continue;
    inProgress.add(path);
    if (isViewersBranch(picked, viewer)) own.add(path);
    const lastOther = picked.authorLogin && !sameLogin(picked.authorLogin, viewer) ? shownLogin(picked.authorLogin, displayNames) : null;
    const otherLogins = distinctLogins(writersOf(picked)).filter((login) => !sameLogin(login, viewer));
    rows.set(path, {
      path,
      live: null,
      who: null,
      draft: { branch: picked.branch, state: draftStateWord(picked.prIsDraft !== false), names: formatWriters(writersOf(picked), viewer, displayNames), others: listedNames(otherLogins.map((login) => shownLogin(login, displayNames))), othersMany: otherLogins.length > 1, at: picked.lastCommitAt, mine: isViewersBranch(picked, viewer), ...(lastOther !== null ? { lastOther } : {}), inNote: picked.docBlobSha === undefined ? null : file.holds(picked.docBlobSha) },
    });
  }
  const live: AwareRow[] = [];
  if (input.presence?.kind === "docs") {
    for (const doc of input.presence.docs) {
      const path = input.vaultPath(doc.path);
      if (!input.fileAt(path)) continue;
      const who = formatLiveWho(doc.people, doc.agents, viewer, displayNames);
      if (who === null) continue;
      const line = `${who.names} ${who.many ? "are" : "is"} in it now`;
      const row = rows.get(path) ?? { path, live: null, who: null, draft: null };
      rows.delete(path);
      live.push({ ...row, live: line, who });
    }
  }
  const byPath = (a: AwareRow, b: AwareRow): number => a.path.localeCompare(b.path);
  return { live: live.sort(byPath), progress: [...rows.values()].sort(byPath), groups, settled, own, counts: { inProgress: inProgress.size, live: live.length } };
}
