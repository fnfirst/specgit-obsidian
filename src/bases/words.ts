export const BASE_VIEW_NAMES = { calendar: "Calendar", timeline: "Timeline", chart: "Chart" } as const;
export type BaseViewKind = keyof typeof BASE_VIEW_NAMES;

export const BASE_WORDS = {
  open: "Open in specgit",
  empty: "No notes in this view.",
  noDate: "No date",
  noDateProperty: "Choose a date property for this view in specgit.",
  overdue: "Overdue",
  dueBeforeStart: "Due before it starts",
  endsBeforeStart: "Ends before it starts",
  count: "Number of notes",
  noValue: "No value",
  showThem: "Show them",
} as const;

export const newerLine = (count: number): string => (count === 1 ? "1 note here has newer changes" : `${count} notes here have newer changes`);
export const newerButton = (count: number): string => `Show ${count} newer`;
export const TAKEN_HEADING = "Base views";

export function takenLine(names: readonly string[]): string {
  const list = names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return names.length === 1 ? `Another plugin provides the ${list} view, so specgit leaves it alone.` : `Another plugin provides the ${list} views, so specgit leaves them alone.`;
}
