const MAX_COORDINATE_LENGTH = 512;
const UNSAFE_NEW_PATH_CHARS = /[?*"<>|]/;
const UNSAFE_UNICODE_CONTROL = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;
const WINDOWS_RESERVED_STEM = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

const MAX_PERCENT_DECODE_PASSES = 5;
const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g;
const HAS_PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/;
const UNSAFE_SEGMENT_CHARS = /[/\\:\p{Cc}]/u;
const CONTROL_CHAR = /\p{Cc}/u;
const REFUSED_CHARACTERS = new Set(["?", "*", ":", '"', "<", ">", "|", "\\"]);

export { MAX_COORDINATE_LENGTH, UNSAFE_NEW_PATH_CHARS, UNSAFE_UNICODE_CONTROL, WINDOWS_RESERVED_STEM };

export const isReservedGitSegment = (segment: string): boolean => segment.toLowerCase() === ".git";

function decodeSegmentForms(segment: string): string[] | null {
  const forms = [segment];
  let current = segment;
  for (let pass = 0; pass < MAX_PERCENT_DECODE_PASSES; pass++) {
    let next: string;
    try {
      next = current.replace(PERCENT_RUN, (run) => decodeURIComponent(run));
    } catch {
      return null;
    }
    if (next === current) return forms;
    forms.push(next);
    current = next;
  }
  return HAS_PERCENT_ESCAPE.test(current) ? null : forms;
}

function isSafeDocSegment(segment: string): boolean {
  if (segment === "" || segment === "." || segment === ".." || isReservedGitSegment(segment)) return false;
  return !UNSAFE_SEGMENT_CHARS.test(segment) && !UNSAFE_UNICODE_CONTROL.test(segment);
}

function isSafeNewSegment(part: string, isLast: boolean): boolean {
  if (UNSAFE_NEW_PATH_CHARS.test(part)) return false;
  if (part.endsWith(" ") || part.endsWith(".")) return false;
  const dot = part.indexOf(".");
  const stem = (dot === -1 ? part : part.slice(0, dot)).replace(/ +$/, "");
  if (WINDOWS_RESERVED_STEM.test(stem)) return false;
  if (isLast) {
    const lastDot = part.lastIndexOf(".");
    const fileStem = lastDot === -1 ? part : part.slice(0, lastDot);
    if (fileStem.trim() === "") return false;
  }
  return true;
}

export function isSafeDocPath(path: string): boolean {
  if (!path || path.length > MAX_COORDINATE_LENGTH) return false;
  if (path.startsWith("/") || path.includes("\\") || /[:\p{Cc}]/u.test(path) || UNSAFE_UNICODE_CONTROL.test(path)) return false;
  return path.split("/").every((part) => {
    const forms = decodeSegmentForms(part);
    return forms !== null && forms.every(isSafeDocSegment);
  });
}

export function isSafeNewFilePath(path: string): boolean {
  if (!isSafeDocPath(path)) return false;
  const parts = path.split("/");
  return parts.every((part, index) => {
    const isLast = index === parts.length - 1;
    const forms = decodeSegmentForms(part);
    return forms !== null && forms.every((form) => isSafeNewSegment(form, isLast));
  });
}

export type NameProblemKind = "character" | "ending" | "reserved" | "percent" | "hidden" | "long" | "shape";

export type NameProblem = {
  kind: NameProblemKind;
  found: string | null;
  where: "file" | "folder";
  suggestion: string | null;
};

type SegmentFlags = { shape: boolean; ending: boolean; reserved: string | null };

function literalFlags(part: string, isLast: boolean): SegmentFlags {
  if (part === "" || part === "." || part === ".." || isReservedGitSegment(part)) return { shape: true, ending: false, reserved: null };
  const dot = part.indexOf(".");
  const stem = (dot === -1 ? part : part.slice(0, dot)).replace(/ +$/, "");
  let blank = false;
  if (isLast) {
    const lastDot = part.lastIndexOf(".");
    blank = (lastDot === -1 ? part : part.slice(0, lastDot)).trim() === "";
  }
  return {
    shape: blank,
    ending: part.endsWith(" ") || part.endsWith("."),
    reserved: WINDOWS_RESERVED_STEM.test(stem) ? stem : null,
  };
}

function isRefusedSegment(form: string, isLast: boolean): boolean {
  return !isSafeDocSegment(form) || !isSafeNewSegment(form, isLast);
}

function probeRefused(segment: string, isLast: boolean): boolean {
  const forms = decodeSegmentForms(segment);
  return forms === null || forms.some((form) => isRefusedSegment(form, isLast));
}

function percentRuns(segment: string): string[] {
  return segment.match(PERCENT_RUN) ?? [];
}

function culpritRuns(segment: string, isLast: boolean): string[] {
  const runs = percentRuns(segment);
  if (runs.length === 0) return [];
  const baseline = segment.replace(PERCENT_RUN, "x");
  if (probeRefused(baseline, isLast)) return [];
  const culprits: string[] = [];
  runs.forEach((run, index) => {
    let seen = -1;
    const probe = segment.replace(PERCENT_RUN, (match) => {
      seen += 1;
      return seen === index ? match : "x";
    });
    if (probeRefused(probe, isLast)) culprits.push(run);
  });
  return culprits;
}

function hasPercentProblem(part: string, isLast: boolean): boolean {
  if (!HAS_PERCENT_ESCAPE.test(part)) return false;
  const forms = decodeSegmentForms(part);
  if (forms === null) return true;
  if (isRefusedSegment(part, isLast)) return false;
  return forms.slice(1).some((form) => isRefusedSegment(form, isLast));
}

function isRefusedCharacter(char: string): boolean {
  return REFUSED_CHARACTERS.has(char);
}

function segmentIndexAt(path: string, position: number): number {
  let index = 0;
  for (let at = 0; at < position; at++) if (path[at] === "/") index += 1;
  return index;
}

function whereOf(index: number, count: number): "file" | "folder" {
  return index < count - 1 ? "folder" : "file";
}

function cleanSegment(part: string, isLast: boolean): string | null {
  const culprits = new Set(culpritRuns(part, isLast));
  let replaced = "";
  let cursor = 0;
  for (const match of part.matchAll(PERCENT_RUN)) {
    const at = match.index ?? 0;
    replaced += part.slice(cursor, at);
    if (culprits.has(match[0])) {
      try {
        decodeURIComponent(match[0]);
        return null;
      } catch {
        replaced += match[0].replace(/%/g, " ");
      }
    } else {
      replaced += match[0];
    }
    cursor = at + match[0].length;
  }
  replaced += part.slice(cursor);
  let swapped = "";
  for (const char of replaced) swapped += isRefusedCharacter(char) ? " " : char;
  if (swapped === part && !/[. ]$/.test(part)) return part;
  const tidy = (text: string) => text.replace(/\s+/g, " ").trim();
  const trimmed = swapped.replace(/[. ]+$/, "");
  if (!isLast) return tidy(trimmed).replace(/[. ]+$/, "");
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot === -1) return tidy(trimmed).replace(/[. ]+$/, "");
  const stem = tidy(trimmed.slice(0, lastDot)).replace(/[. ]+$/, "");
  return stem === "" ? "" : `${stem}${trimmed.slice(lastDot)}`;
}

function extensionOf(path: string): string {
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  return dot === -1 ? "" : last.slice(dot).toLowerCase();
}

function suggestionFor(path: string): string | null {
  if (path.length > MAX_COORDINATE_LENGTH) return null;
  const parts = path.split("/");
  const cleaned: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = cleanSegment(parts[index] ?? "", index === parts.length - 1);
    if (part === null || part === "") return null;
    cleaned.push(part);
  }
  const candidate = cleaned.join("/");
  if (candidate === path || !isSafeNewFilePath(candidate)) return null;
  return extensionOf(candidate) === extensionOf(path) ? candidate : null;
}

export function newPathProblem(path: string, options?: { typing?: boolean }): NameProblem | null {
  const typing = options?.typing === true;
  if (!typing && isSafeNewFilePath(path)) return null;
  const parts = path.split("/");
  const count = parts.length;

  if (!typing && path.length > MAX_COORDINATE_LENGTH) return { kind: "long", found: null, where: "file", suggestion: null };

  if (CONTROL_CHAR.test(path) || UNSAFE_UNICODE_CONTROL.test(path)) {
    return { kind: "hidden", found: null, where: "file", suggestion: null };
  }

  for (let at = path.length - 1; at >= 0; at--) {
    const char = path.charAt(at);
    if (!isRefusedCharacter(char)) continue;
    return {
      kind: "character",
      found: char,
      where: whereOf(segmentIndexAt(path, at), count),
      suggestion: suggestionFor(path),
    };
  }
  if (typing) return null;

  const percentIndex = parts.findIndex((part, index) => hasPercentProblem(part, index === count - 1));
  if (percentIndex !== -1) {
    const part = parts[percentIndex] ?? "";
    const found = culpritRuns(part, percentIndex === count - 1)[0] ?? percentRuns(part)[0] ?? "%";
    return { kind: "percent", found, where: "file", suggestion: suggestionFor(path) };
  }

  const flags = parts.map((part, index) => literalFlags(part, index === count - 1));
  const reservedIndex = flags.findIndex((flag) => flag.reserved !== null);
  if (reservedIndex !== -1) {
    return { kind: "reserved", found: flags[reservedIndex]?.reserved ?? null, where: whereOf(reservedIndex, count), suggestion: null };
  }
  const endingIndex = flags.findIndex((flag) => flag.ending);
  if (endingIndex !== -1) {
    return { kind: "ending", found: null, where: whereOf(endingIndex, count), suggestion: suggestionFor(path) };
  }
  return { kind: "shape", found: null, where: "file", suggestion: null };
}

const FIXED_LINES = {
  ending: (files: string) => `Some devices can't open ${files} whose name ends in a dot or a space.`,
  hidden: () => "This name has a hidden character that some devices can't read.",
  long: () => "This name is too long for some devices.",
  shape: () => "specgit can't save a file at this path.",
};

export function nameProblemLine(problem: NameProblem): string {
  const files = problem.where === "folder" ? "folders" : "files";
  switch (problem.kind) {
    case "character":
      return problem.found === '"'
        ? `Some devices can't open ${files} with a quote mark in the name.`
        : `Some devices can't open ${files} with "${problem.found ?? "?"}" in the name.`;
    case "ending":
      return FIXED_LINES.ending(files);
    case "reserved":
      return `Some devices can't open ${files} named ${problem.found ?? "this"}.`;
    case "hidden":
      return FIXED_LINES.hidden();
    case "percent":
      return `specgit can't read the "${problem.found ?? "%"}" in this name.`;
    case "long":
      return FIXED_LINES.long();
    case "shape":
      return FIXED_LINES.shape();
  }
}

const HINT_TAILS: Record<NameProblemKind, string> = {
  character: "Leave it out to keep your files safe everywhere.",
  ending: "Leave it out to keep your files safe everywhere.",
  reserved: "Pick another name to keep your files safe everywhere.",
  hidden: "Type it again to keep your files safe everywhere.",
  percent: "Leave it out to save this file.",
  long: "Shorten it to keep your files safe everywhere.",
  shape: "Check the folders and the file name.",
};

export function nameHint(problem: NameProblem): string {
  return `${nameProblemLine(problem)} ${HINT_TAILS[problem.kind]}`;
}

export type NameNoun = "note" | "board" | "base" | "document";

export function renameToSaveLine(problem: NameProblem, noun: NameNoun): string {
  return `Rename this ${noun} to save it to GitHub. ${nameProblemLine(problem)}`;
}

export const NAME_GUIDE_WORKS = "Works: letters, numbers, spaces, emoji, - _ ( ) , & '";
export const NAME_GUIDE_FAILS = `Doesn't work: ? * : " < > | \\ /`;
export const PATH_GUIDE_FAILS = `Doesn't work: ? * : " < > | \\`;

export const useNameLabel = (name: string): string => `Use "${name}"`;
export const renameToLabel = (name: string): string => `Rename to ${name}`;
