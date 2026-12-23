export const SUGGEST_WORDS = {
  suggest: "Suggest",
  commandName: "Suggest with specgit",
  placeholder: "Rewrite these words, or clear them to suggest deleting. ⌘/Ctrl+Enter posts.",
  commentInstead: "Comment instead",
  failedTitle: "Couldn't post the suggestion",
  cancelledTitle: "Suggestion not sent",
  cancelledBody: "Your rewrite is kept and comes back once you post or cancel the one you're writing.",
  keptForLater: "Your rewrite is kept and comes back once you post or cancel this one.",
  unpublished: "This note isn't published yet, so it can't take a suggestion.",
  onlyInVault: "That text is only in your vault so far, so it can't take a suggestion.",
  differs: "The reviewed version reads differently here, so it can't take a suggestion.",
  notSaved: "This note hasn't saved these words yet, so press Suggest again in a minute.",
  fenced: "Text with three backticks in it can't take a suggestion.",
  noWords: "A suggestion needs at least one letter or number selected.",
  changed: "Those words changed, so select them again to suggest a rewrite.",
  propertyChanged: "That property has changed since, so this can't be applied.",
  unsentTitle: "Keep your unsent suggestion?",
  unsentBody: (quote: string): string => `You started a suggestion on “${quote.length > 60 ? `${quote.slice(0, 59).trimEnd()}…` : quote}” and haven't sent it.`,
  menuWordsChanged: "Those words changed while the menu was open. Select them again to suggest.",
} as const;

export function suggestionBlock(content: string): string {
  return `\`\`\`suggestion\n${content}\n\`\`\``;
}

export function replaceSpan(lines: string, offset: number, length: number, rewrite: string): string {
  return lines.slice(0, offset) + rewrite + lines.slice(offset + length);
}

export function wordsFromLines(replacement: string, before: string, after: string): string | null {
  if (before === "" && after === "") return null;
  if (!replacement.startsWith(before) || !replacement.endsWith(after) || replacement.length < before.length + after.length) return null;
  return replacement.slice(before.length, replacement.length - after.length);
}

export function wordsOfSuggestion(anchor: { quotedText: string; exactText?: string; exactCopy?: number } | null | undefined, replacement: string): string | null {
  const words = anchor?.exactText?.trim();
  if (!anchor || !words) return null;
  const quoted = anchor.quotedText.replace(/\r/g, "");
  let at = quoted.indexOf(words);
  if (at !== -1 && quoted.indexOf(words, at + 1) !== -1) {
    for (let copy = anchor.exactCopy ?? 0; copy > 0 && at !== -1; copy--) at = quoted.indexOf(words, at + 1);
  }
  return at === -1 ? null : wordsFromLines(replacement, quoted.slice(0, at), quoted.slice(at + words.length));
}
