import type { ChangesState } from "../changes/model";
import type { StatusFold, StatusFoldItem, StatusItem } from "../shared/status-panel";

interface VaultLists {
  notHere: readonly string[];
  rows: readonly StatusItem[];
  newer: readonly string[];
  heldDeletes: number;
  offered: number;
}

const isOwn = (item: StatusItem): boolean => item.teammate !== true && item.asksYou !== true;

export function markListedRows(items: readonly StatusItem[], notHere: readonly string[]): StatusItem[] {
  const missing = new Set(notHere);
  if (missing.size === 0) return [...items];
  return items.map((item): StatusItem => {
    if (!isOwn(item)) return item;
    if (item.kind === "doc") return missing.has(item.id) && item.bringIn && !item.button ? { ...item, bringListed: true } : item;
    if (!item.members.some((member) => missing.has(member.id))) return item;
    return { ...item, members: item.members.map((member) => (missing.has(member.id) && member.bringIn && !member.deletedHere ? { ...member, bringListed: true } : member)) };
  });
}

const rowPaths = (rows: readonly StatusItem[]): Set<string> => new Set(rows.filter(isOwn).flatMap((item) => (item.kind === "doc" ? [item.id] : item.members.map((member) => member.id))));

export function vaultFoldsOf(state: Pick<ChangesState, "copying" | "missing">, lists: VaultLists, named: (path: string) => StatusFoldItem): StatusFold[] {
  const copying = state.copying;
  const itemsOf = (paths: readonly string[]): { items?: StatusFoldItem[] } => (paths.length > 0 ? { items: paths.map(named) } : {});
  const whole = copying !== null && copying.total > 1;
  const drawn = rowPaths(lists.rows);
  const listed = lists.notHere.filter((path) => !drawn.has(path));
  const notHere: StatusFold = {
    id: "not-here",
    ...(whole ? { count: copying.total - copying.done, progress: { done: copying.done, total: copying.total } } : { count: state.missing - (lists.notHere.length - listed.length) }),
    ...itemsOf(listed),
  };
  const folds: StatusFold[] = [
    { id: "newer", count: lists.newer.length, ...itemsOf(lists.newer) },
    notHere,
    { id: "deleted", count: lists.heldDeletes },
    { id: "offered", count: lists.offered },
  ];
  return folds.filter((fold) => fold.count > 0 || fold.progress !== undefined);
}
