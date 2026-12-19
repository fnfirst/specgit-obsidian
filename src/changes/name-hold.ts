import type { DocumentRef, VaultPathEntry } from "../mapping";
import { hasPathCaseCollision, noteName } from "../mapping";
import { type NameNoun, type NameProblem, newPathProblem, renameToLabel, STATUS_ROW_BUTTONS } from "../shared/review-flow";

interface NameHoldFacts {
  documentFor(path: string): DocumentRef | null;
  githubLacks(path: string): boolean;
}

export function nameHoldOf(path: string, facts: NameHoldFacts): NameProblem | null {
  const doc = facts.documentFor(path);
  if (doc === null) return null;
  const problem = newPathProblem(doc.path);
  if (problem === null) return null;
  return facts.githubLacks(path) ? problem : null;
}

export const withoutNameHeld = <T extends { change: { path: string }; group?: unknown }>(rows: readonly T[], held: (path: string) => boolean): readonly T[] =>
  rows.some((row) => row.group === undefined && held(row.change.path)) ? rows.filter((row) => row.group !== undefined || !held(row.change.path)) : rows;

export class RenamedFromGithub {
  private readonly paths = new Set<string>();

  has(path: string): boolean {
    return this.paths.has(path);
  }

  renamed(from: string, to: string, fromMayBeOnGithub: boolean): void {
    const carried = this.paths.delete(from);
    if (carried || fromMayBeOnGithub) this.paths.add(to);
  }

  forget(path: string): void {
    this.paths.delete(path);
  }
}

const modelsByPlugin = new WeakMap<object, { nameHold(path: string): unknown }>();

export const bindNameHold = (plugin: object, model: { nameHold?(path: string): unknown }): void => {
  if (typeof model.nameHold === "function") modelsByPlugin.set(plugin, model as { nameHold(path: string): unknown });
};

export const isNameHeldFor = (plugin: object, path: string): boolean => modelsByPlugin.get(plugin)?.nameHold(path) != null;

export const nameNounOf = (path: string): NameNoun => (/\.canvas$/i.test(path) ? "board" : /\.base$/i.test(path) ? "base" : "note");

export type HoldRename = { kind: "rename"; to: string; label: string } | { kind: "edit"; label: string } | { kind: "folder"; label: string };

export function holdRenameOf(path: string, problem: NameProblem, vaultPathFor: (repoPath: string) => string, entries: Iterable<VaultPathEntry>): HoldRename {
  const label = STATUS_ROW_BUTTONS.rename;
  if (problem.where === "folder") return { kind: "folder", label };
  if (problem.suggestion === null) return { kind: "edit", label };
  const to = vaultPathFor(problem.suggestion);
  if (to === path || hasPathCaseCollision(entries, to, path)) return { kind: "edit", label };
  return { kind: "rename", to, label: renameToLabel(noteName(to)) };
}
