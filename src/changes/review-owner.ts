import type { ChangeRow } from "./model-types";

export function isAnotherAuthor(author: string | null | undefined, viewer: string): boolean {
  return author == null || author.toLowerCase() !== viewer.toLowerCase();
}

export function inTheirReview(row: ChangeRow, viewer: string): boolean {
  if (row.group) {
    const { overview, members } = row.group;
    const author = overview.authorLogin ?? members.find((one) => one.entry?.authorLogin != null)?.entry?.authorLogin;
    return author != null && isAnotherAuthor(author, viewer);
  }
  return row.theirs !== undefined || (row.entry !== null && isAnotherAuthor(row.entry.authorLogin, viewer));
}
