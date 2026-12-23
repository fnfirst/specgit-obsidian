export const shortHere = (names: string[]): string => {
  const first = names[0]!.split(" ")[0]!;
  return names.length === 1 ? first : `${first} +${names.length - 1}`;
};

export function fitHere(names: string[], fits: (text: string) => boolean): string {
  for (let shown = names.length; shown > 0; shown--) {
    const rest = names.length - shown;
    const text = `Editing with ${names.slice(0, shown).join(", ")}${rest ? ` +${rest}` : ""}`;
    if (fits(text)) return text;
  }
  return shortHere(names);
}
