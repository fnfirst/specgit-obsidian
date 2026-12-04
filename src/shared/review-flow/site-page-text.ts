export type SitePageRecord = Readonly<Record<string, unknown>>;

export interface SitePageSource {
  files: readonly string[];
  text(path: string): Promise<string | null>;
  data(path: string): Promise<SitePageRecord | null>;
  frontMatter(path: string): Promise<SitePageRecord | null>;
  fenced(path: string): Promise<boolean | null>;
}

export interface SitePageAsk {
  root: string;
  path: string;
  source: SitePageSource;
}

export interface DateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offset: number | null;
}

const DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ Tt](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/;

function offsetMinutes(zone: string): number {
  if (zone === "Z") return 0;
  const digits = zone.slice(1).replace(":", "");
  const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2));
  return zone.startsWith("-") ? -minutes : minutes;
}

export function dateParts(value: unknown): DateParts | null {
  if (typeof value !== "string") return null;
  const match = DATE.exec(value.trim());
  if (!match) return null;
  const parts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4] ?? 0),
    minute: Number(match[5] ?? 0),
    second: Number(match[6] ?? 0),
    offset: match[7] === undefined ? null : offsetMinutes(match[7]),
  };
  const check = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  if (check.getUTCFullYear() !== parts.year || check.getUTCMonth() !== parts.month - 1 || check.getUTCDate() !== parts.day) return null;
  return parts;
}

export function globMatch(pattern: string, path: string): boolean {
  const anchored = pattern.startsWith("/");
  const clean = trimSlashes(pattern.replace(/^\.\//, ""));
  const source = clean
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  const prefix = anchored || clean.includes("/") ? "^" : "^(?:.*/)?";
  return new RegExp(`${prefix}${source}(?:/.*)?$`).test(path);
}

export function ignoredBy(lines: string, path: string): boolean | null {
  let hit = false;
  for (const raw of lines.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("!")) return null;
    if (globMatch(line, path)) hit = true;
  }
  return hit;
}

export const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

export function within(root: string, path: string): string | null {
  if (root === "") return path;
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
}

export function joinPath(...parts: string[]): string {
  return parts.filter((part) => part !== "").join("/");
}

export function splitName(path: string): { dir: string; name: string; ext: string } {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash);
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  return dot <= 0 ? { dir, name: file, ext: "" } : { dir, name: file.slice(0, dot), ext: file.slice(dot + 1).toLowerCase() };
}

export function textOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function recordOf(value: unknown): SitePageRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as SitePageRecord) : null;
}

export function has(record: SitePageRecord | null, key: string): boolean {
  return record !== null && Object.prototype.hasOwnProperty.call(record, key);
}

export function isTrue(value: unknown): boolean {
  return value === true || value === "true";
}

export function trimSlashes(value: string): string {
  return value.replace(/^\/+/, "").replace(/\/+$/, "");
}

const PRESET_KEY = /(?:^|[\s,{])(?:["'])?KEY(?:["'])?\s*:/;

export function literalOf(text: string, key: string): { found: false } | { found: true; value: string | boolean | null } {
  const finder = new RegExp(PRESET_KEY.source.replace("KEY", key), "g");
  const values: (string | boolean | null)[] = [];
  let match: RegExpExecArray | null;
  while ((match = finder.exec(text)) !== null) {
    const rest = text.slice(match.index + match[0].length);
    const literal = /^\s*(?:"([^"\\\n$]*)"|'([^'\\\n]*)'|`([^`\\$]*)`|(true|false))\s*(?=[,}\n])/.exec(rest);
    if (!literal) values.push(null);
    else if (literal[4] !== undefined) values.push(literal[4] === "true");
    else values.push(literal[1] ?? literal[2] ?? literal[3] ?? null);
  }
  if (values.length === 0) return { found: false };
  const first = values[0] ?? null;
  return { found: true, value: values.every((value) => value === first) ? first : null };
}

export function blockOf(text: string, key: string, open = "{"): string | null | false {
  const close = open === "{" ? "}" : "]";
  const finder = new RegExp(PRESET_KEY.source.replace("KEY", key), "g");
  const found: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = finder.exec(text)) !== null) {
    let at = match.index + match[0].length;
    while (at < text.length && /\s/.test(text[at] ?? "")) at++;
    if (text.startsWith("false", at)) {
      found.push("false");
      continue;
    }
    if (text[at] !== open) return null;
    const end = closingOf(text, at, open, close);
    if (end < 0) return null;
    found.push(text.slice(at, end + 1));
  }
  if (found.length === 0) return false;
  return found.length === 1 ? (found[0] ?? null) : null;
}

function closingOf(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (quote) {
      if (char === "\\") at++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === open || char === "{" || char === "[") depth++;
    else if (char === close || char === "}" || char === "]") {
      depth--;
      if (depth === 0) return char === close ? at : -1;
    }
  }
  return -1;
}

export function stripComments(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let at = 0; at < text.length; at++) {
    const char = text[at] ?? "";
    if (quote) {
      out += char;
      if (char === "\\") out += text[++at] ?? "";
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "/" && text[at + 1] === "/") {
      while (at < text.length && text[at] !== "\n") at++;
      out += "\n";
      continue;
    }
    if (char === "/" && text[at + 1] === "*") {
      const end = text.indexOf("*/", at + 2);
      at = end < 0 ? text.length : end + 1;
      out += " ";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    out += char;
  }
  return out;
}
