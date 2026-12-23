export type MergeKeep = "ours" | "theirs" | "both";

export const CONFLICTS_NAME = "Conflicts" as const;

export const MERGE = {
  conflictsIn: (path: string): string => `${CONFLICTS_NAME} in ${path}`,
  step: { publish: "Publish", catchUp: "Catch up" } as const,
  keep: (kind: MergeKeep, theirs: string): string => (kind === "ours" ? "Keep mine" : kind === "theirs" ? `Keep ${theirs}` : "Keep both"),
  edit: "Edit",
  edited: "Edited",
  editAria: "Edit the resolution for this conflict",
  conflictOf: (number: number, total: number, property?: string): string => `Conflict ${number} of ${total}${property === undefined ? "" : `: ${property}`}`,
  resolved: (chosen: number, total: number): string => `${chosen} of ${total} resolved`,
  keepAll: (kind: "ours" | "theirs", theirs: string): string => (kind === "ours" ? "Keep mine for all" : `Keep ${theirs} for all`),
  intro: (side: string, conflicts: number): string =>
    `You and ${side} changed the ${conflicts === 1 ? "same part" : "same parts"}, so choose which version to keep for each one.`,
  unknown: "This document and GitHub's version differ here. Choose which to keep in each place.",
  clean: {
    title: "No conflicting edits",
    body: (side: string): string => `Your changes and ${side}'s touch different parts, so they merged on their own and are ready to review.`,
  },
  previewResult: "Preview merged result",
  hideResult: "Hide merged result",
  unchanged: (count: number, unit: "block" | "line"): string => `${count} unchanged ${unit}s`,
} as const;
