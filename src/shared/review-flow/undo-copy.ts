export const undoReopenedWords = (name: string): string => `Brought ${name} back, and its draft review is open again.`;

export const undoNewReviewWords = (name: string): string => `Brought ${name} back in a new draft review, and the old one stays closed.`;

export const undoFailedWords = (name: string): string => `Couldn't bring ${name} back, but you can restore it from the closed review on GitHub.`;

export const undoReopenedFailedWords = (name: string): string => `Couldn't bring ${name} back, but its draft review is open again on GitHub, so you can restore it from there.`;
