import { anonymousDisplayName } from "./dog-names";
import { joinList, sameLogin } from "./people";
import type { NewFileNoun } from "./review-state";
import type { StatusNoun } from "./status-panel-words";

export const renamedFromWords = (name: string): string => `Renamed from ${name}.`;
const fromFolderWords = (folder: string): string => (folder === "" ? "the top folder" : `${folder}/`);
const movedFromWords = (folder: string): string => `Moved from ${fromFolderWords(folder)}.`;
const movedAndRenamedFromWords = (folder: string, name: string): string => `Moved from ${fromFolderWords(folder)} and renamed from ${name}.`;
export const cameFromWords = ({ name, folder }: { name?: string; folder?: string }): string | null =>
  folder === undefined ? (name === undefined ? null : renamedFromWords(name)) : name === undefined ? movedFromWords(folder) : movedAndRenamedFromWords(folder, name);
export const renamedToWords = (name: string): string => `Renamed to ${name}.`;
export const openRenamedWords = (name: string): string => `Open ${name}`;
export const publishRenamedWords = (noun: StatusNoun, name: string): string => `This ${noun} was renamed, so publish ${name} instead.`;

export const renamedThisDocumentWords = (login: string, path: string, noun: NewFileNoun | StatusNoun = "document"): string =>
  `${anonymousDisplayName(login)} renamed this ${noun}. You're now in ${path}.`;
export const renamingThisDocumentWords = (names: readonly string[], noun: NewFileNoun | StatusNoun = "document"): string | null =>
  names.length === 0 ? null : `${joinList(names)} ${names.length === 1 ? "is" : "are"} renaming this ${noun}.`;

export const renamedThisNoteWords = (login: string, path: string): string => `${anonymousDisplayName(login)} renamed this note. It's now at ${path}.`;

const RENAME_TOAST_MAX = 140;

function clipRenamePart(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return "…";
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

const splitFolderAndFile = (rawPath: string): { folder: string; file: string } => {
  const normalized = rawPath.replace(/^\/+|\/+$/g, "");
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? { folder: "", file: normalized } : { folder: normalized.slice(0, slash), file: normalized.slice(slash + 1) };
};

const formatRenameLeaf = (file: string): string => (file.length > 3 && file.toLowerCase().endsWith(".md") ? file.slice(0, -3) : file);

export function renamedOtherNoteWords(login: string, fromName: string, toPath: string): string {
  const who = anonymousDisplayName(typeof login === "string" ? login : "");
  const fromPart = splitFolderAndFile(typeof fromName === "string" ? fromName : "");
  const toPart = splitFolderAndFile(typeof toPath === "string" ? toPath : "");
  const from = formatRenameLeaf(fromPart.file);
  const toLeaf = formatRenameLeaf(toPart.file);
  const to = fromPart.folder === toPart.folder || toPart.folder === "" ? toLeaf : `${toPart.folder}/${toLeaf}`;
  const full = `${who} renamed ${from} to ${to}.`;
  if (full.length <= RENAME_TOAST_MAX) return full;
  const budget = Math.max(8, RENAME_TOAST_MAX - `${who} renamed  to .`.length);
  const fromBudget = Math.min(from.length, Math.max(4, Math.floor(budget / 2)));
  const toBudget = Math.max(4, budget - fromBudget);
  return `${who} renamed ${clipRenamePart(from, fromBudget)} to ${clipRenamePart(to, toBudget)}.`;
}

export const renamedBySomeoneElse = (by: string | null | undefined, viewer: string | null | undefined): by is string => typeof by === "string" && by !== "" && !sameLogin(by, viewer);
