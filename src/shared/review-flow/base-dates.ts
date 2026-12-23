export const BASE_START_DATE_KEYS: readonly string[] = ["due", "dueDate", "due_date", "date", "start", "startDate", "start_date", "publishDate", "publish_date", "publishAt", "publish_at", "scheduled", "deadline"];
export const BASE_END_DATE_KEYS: readonly string[] = ["end", "endDate", "end_date", "until"];
export const BASE_PAIR_START_KEYS: readonly string[] = ["start", "start_date", "startDate"];
export const BASE_PAIR_END_KEYS: readonly string[] = ["end", "end_date", "due"];
export const BASE_DUE_KEYS: ReadonlySet<string> = new Set(["due", "due_date", "duedate", "deadline", "target", "target_date"]);
const FINISHED: ReadonlySet<string> = new Set(["done", "complete", "completed", "shipped", "released", "published", "closed", "cancelled", "canceled"]);

const LINK = /^\s*\[\[([^\]]+)\]\]\s*$/;

function statusWord(value: unknown): string {
  if (Array.isArray(value)) return value.length === 1 ? statusWord(value[0]) : "";
  if (typeof value !== "string") return "";
  const linked = LINK.exec(value)?.[1];
  const word = linked === undefined ? value : linked.split("|")[0]!.split("#")[0]!.replace(/^.*\//, "");
  return word.trim().toLowerCase();
}

export function isFinishedNote(properties: Readonly<Record<string, unknown>> | undefined): boolean {
  return Object.entries(properties ?? {}).some(([name, value]) => {
    const key = name.toLowerCase();
    if (key === "done" || key === "completed") return value === true;
    return key === "status" && FINISHED.has(statusWord(value));
  });
}
