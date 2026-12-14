import { anonymousDisplayName } from "./dog-names";
import { joinList, sameLogin } from "./people";
import type { StatusNoun } from "./status-panel-words";

export const renamedFromWords = (name: string): string => `Renamed from ${name}.`;
export const renamedToWords = (name: string): string => `Renamed to ${name}.`;
export const openRenamedWords = (name: string): string => `Open ${name}`;
export const publishRenamedWords = (noun: StatusNoun, name: string): string => `This ${noun} was renamed, so publish ${name} instead.`;

export const renamedThisDocumentWords = (login: string, path: string): string => `${anonymousDisplayName(login)} renamed this document. You're now in ${path}.`;
export const renamingThisDocumentWords = (names: readonly string[]): string | null =>
  names.length === 0 ? null : `${joinList(names)} ${names.length === 1 ? "is" : "are"} renaming this document.`;

export const renamedThisNoteWords = (login: string, path: string): string => `${anonymousDisplayName(login)} renamed this note. It's now at ${path}.`;

const RENAME_TOAST_MAX = 140;

function clipRenamePart(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return "…";
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export function renamedOtherNoteWords(login: string, fromName: string, toPath: string): string {
  const who = anonymousDisplayName(typeof login === "string" ? login : "");
  const from = typeof fromName === "string" ? fromName : "";
  const to = typeof toPath === "string" ? toPath : "";
  const full = `${who} renamed ${from} to ${to}.`;
  if (full.length <= RENAME_TOAST_MAX) return full;
  const budget = Math.max(8, RENAME_TOAST_MAX - `${who} renamed  to .`.length);
  const fromBudget = Math.min(from.length, Math.max(4, Math.floor(budget / 2)));
  const toBudget = Math.max(4, budget - fromBudget);
  return `${who} renamed ${clipRenamePart(from, fromBudget)} to ${clipRenamePart(to, toBudget)}.`;
}

export const renamedBySomeoneElse = (by: string | null | undefined, viewer: string | null | undefined): by is string => typeof by === "string" && by !== "" && !sameLogin(by, viewer);
