import { anonymousDisplayName } from "./dog-names";

export function formatStatusWho(people: readonly string[], asksYou = false): string {
  const shown = people.map(anonymousDisplayName);
  const list = shown.length <= 1 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return asksYou ? `${list} asked you` : list;
}

export function formatChangesRequestedTip(logins: readonly string[]): string {
  const named = logins.filter((login) => login.trim() !== "");
  if (named.length === 0) return "Changes were requested.";
  const list = formatStatusWho(named);
  const who = list === "you" || list.startsWith("you ") || list.startsWith("you,") ? `You${list.slice(3)}` : list;
  return `${who} asked for changes.`;
}
