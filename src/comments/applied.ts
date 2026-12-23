import { countOccurrences, isSuggestionStillApplied, type SuggestionSnapshot } from "../shared/review-flow";

export interface AppliedSuggestion {
  snapshot: SuggestionSnapshot;
  saved: boolean;
  savedText: string | null;
}

export function isAppliedPresent(entry: AppliedSuggestion, text: string | null): boolean {
  if (text === null) return false;
  return isSuggestionStillApplied(entry.snapshot, {
    replaceCount: (needle) => countOccurrences(text, needle),
    findCount: (needle) => countOccurrences(text, needle),
    sourceCount: (needle) => countOccurrences(text, needle),
  });
}
