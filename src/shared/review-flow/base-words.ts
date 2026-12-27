export const BASE_UNREADABLE = "This Base can't be read, so changes stay on this device until its YAML is fixed.";
export const BASE_NOT_ON_GITHUB = "This Base goes live once it's on GitHub.";

export const forBase = (words: string, base = true): string =>
  base ? words.replace(/\b(this|the live|your) note\b/gi, (_note, which: string) => `${which} Base`) : words;
