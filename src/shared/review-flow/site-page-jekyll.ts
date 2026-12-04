import { dateParts, globMatch, has, isTrue, joinPath, pad, recordOf, splitName, textOf, trimSlashes, within, type DateParts, type SitePageAsk, type SitePageRecord } from "./site-page-text";

const STYLES: Readonly<Record<string, string>> = {
  date: "/:categories/:year/:month/:day/:title:output_ext",
  pretty: "/:categories/:year/:month/:day/:title/",
  ordinal: "/:categories/:year/:y_day/:title:output_ext",
  weekdate: "/:categories/:year/W:week/:short_day/:title:output_ext",
  none: "/:categories/:title:output_ext",
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PAGE_EXTS = new Set(["md", "markdown", "mkdown", "mkdn", "mkd", "html"]);
const DEFAULT_EXCLUDES = [".sass-cache", ".jekyll-cache", "gemfiles", "Gemfile", "Gemfile.lock", "node_modules", "vendor/bundle", "vendor/cache", "vendor/gems", "vendor/ruby"];
const POST_NAME = /^(\d{2,4}-\d{1,2}-\d{1,2})-(.*)$/;

type Kind = { type: "posts"; categories: string[]; date: DateParts; slug: string } | { type: "page" } | { type: "collection"; label: string; inner: string };

function slugifyPretty(value: string, cased: boolean): string {
  const slug = value.replace(/[^\p{L}\p{N}._~!$&'()+,;=@]+/gu, "-").replace(/^-+|-+$/g, "");
  return cased ? slug : slug.toLowerCase();
}

function slugifyDefault(value: string): string {
  return value.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").toLowerCase();
}

function styleTemplate(style: string): string {
  return STYLES[style] ?? style;
}

function withSuffix(template: string, style: string): string {
  if (style === "pretty") return `${template}/`;
  if (style === "date" || style === "ordinal" || style === "none") return `${template}:output_ext`;
  let out = template;
  if (style.endsWith("/")) out += "/";
  if (style.endsWith(":output_ext")) out += ":output_ext";
  return out;
}

function words(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return value.split(/\s+/).filter((one) => one !== "");
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const one of value) {
      const text = textOf(one);
      if (text === null) return null;
      out.push(text);
    }
    return out;
  }
  return null;
}

function excluded(config: SitePageRecord, rel: string): boolean | null {
  const listed = config.exclude === undefined ? [] : words(config.exclude);
  if (listed === null) return null;
  const included = config.include === undefined ? [] : words(config.include);
  if (included === null) return null;
  const hits = (patterns: readonly string[]) => patterns.some((pattern) => globMatch(trimSlashes(pattern), rel));
  if (hits(included)) return false;
  return hits(listed) || hits(DEFAULT_EXCLUDES);
}

interface DefaultMatch {
  values: SitePageRecord;
  score: number;
}

function defaultsFor(config: SitePageRecord, rel: string, type: string): SitePageRecord | null {
  if (config.defaults === undefined) return {};
  if (!Array.isArray(config.defaults)) return null;
  const matches: DefaultMatch[] = [];
  for (const [index, entry] of config.defaults.entries()) {
    const record = recordOf(entry);
    const scope = recordOf(record?.scope ?? {});
    const values = recordOf(record?.values);
    if (!record || !scope || !values) return null;
    const scopePath = textOf(scope.path ?? "");
    if (scopePath === null) return null;
    const scopeType = scope.type === undefined ? null : textOf(scope.type);
    const path = trimSlashes(scopePath);
    const pathHit = path === "" || (path.includes("*") ? globMatch(path, rel) : rel === path || rel.startsWith(`${path}/`));
    if (!pathHit || (scopeType !== null && scopeType !== type)) continue;
    matches.push({ values, score: path.split("/").length * 1_000_000 + (scopeType === null ? 0 : 1_000) + index });
  }
  const merged: Record<string, unknown> = {};
  for (const match of matches.sort((a, b) => a.score - b.score)) Object.assign(merged, match.values);
  return merged;
}

function isoWeek(date: Date): number {
  const day = date.getUTCDay() || 7;
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 4 - day));
  const start = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  return Math.ceil(((thursday.getTime() - start) / 86_400_000 + 1) / 7);
}

function builtDate(date: DateParts, zone: string | null): DateParts | null {
  if (date.offset === null) return date;
  if (zone === null) return null;
  const instant = Date.UTC(date.year, date.month - 1, date.day, date.hour, date.minute, date.second) - date.offset * 60_000;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" }).formatToParts(instant);
  } catch {
    return null;
  }
  const part = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((one) => one.type === type)?.value);
  const built = { year: part("year"), month: part("month"), day: part("day"), hour: part("hour") % 24, minute: part("minute"), second: part("second"), offset: null };
  return Object.values(built).every((value) => value === null || Number.isInteger(value)) ? built : null;
}

function dateTokens(date: DateParts): Record<string, string> {
  const utc = new Date(Date.UTC(date.year, date.month - 1, date.day));
  const yday = Math.floor((utc.getTime() - Date.UTC(date.year, 0, 1)) / 86_400_000) + 1;
  const month = MONTHS[date.month - 1] ?? "";
  const day = DAYS[utc.getUTCDay()] ?? "";
  return {
    year: String(date.year),
    month: pad(date.month),
    i_month: String(date.month),
    day: pad(date.day),
    i_day: String(date.day),
    short_year: pad(date.year % 100),
    y_day: pad(yday, 3),
    short_month: month.slice(0, 3),
    long_month: month,
    hour: pad(date.hour),
    minute: pad(date.minute),
    second: pad(date.second),
    week: pad(isoWeek(utc)),
    w_year: String(new Date(utc.getTime() + (4 - (utc.getUTCDay() || 7)) * 86_400_000).getUTCFullYear()),
    short_day: day.slice(0, 3),
    long_day: day,
  };
}

function expand(template: string, tokens: Readonly<Record<string, string>>): string | null {
  let unknown = false;
  const out = template.replace(/:([a-z_]+)/g, (_, key: string) => {
    const value = tokens[key];
    if (value === undefined) unknown = true;
    return value ?? "";
  });
  if (unknown) return null;
  const clean = `/${out}`.replace(/\/+/g, "/");
  return clean.split("/").some((segment) => segment === "." || segment === "..") ? null : clean;
}

function kindOf(rel: string, config: SitePageRecord): Kind | null {
  const collectionsDir = trimSlashes(textOf(config.collections_dir ?? "") ?? "");
  const inDir = collectionsDir === "" ? rel : rel.startsWith(`${collectionsDir}/`) ? rel.slice(collectionsDir.length + 1) : null;
  if (inDir !== null) {
    const post = /^(?:(.*)\/)?_posts\/(.+)$/.exec(inDir);
    if (post) {
      const name = splitName(post[2] ?? "").name;
      const dated = POST_NAME.exec(name);
      const date = dated ? dateParts(dated[1]) : null;
      if (!dated || !date) return null;
      const dirs = (post[1] ?? "").split("/").filter((one) => one !== "");
      return { type: "posts", categories: dirs, date, slug: dated[2] ?? "" };
    }
    const first = inDir.split("/")[0] ?? "";
    if (first.startsWith("_") && first !== "_drafts") return { type: "collection", label: first.slice(1), inner: inDir.slice(first.length + 1) };
  }
  if (rel.split("/").some((segment) => /^[_.#~]/.test(segment))) return null;
  return { type: "page" };
}

function hasIndexBeside(files: readonly string[], root: string, dir: string): boolean {
  return files.some((file) => {
    const rel = within(root, file);
    if (rel === null) return false;
    const parts = splitName(rel);
    return parts.dir === dir && parts.name === "index" && PAGE_EXTS.has(parts.ext);
  });
}

export async function jekyllPage({ root, path, source }: SitePageAsk): Promise<string | null> {
  const rel = within(root, path);
  if (rel === null) return null;
  const { dir, name, ext } = splitName(rel);
  if (!PAGE_EXTS.has(ext)) return null;
  const configPath = joinPath(root, "_config.yml");
  const config = source.files.includes(configPath) ? await source.data(configPath) : {};
  if (config === null) return null;
  const kind = kindOf(rel, config);
  if (kind === null) return null;
  const collections = config.collections === undefined ? {} : config.collections;
  if (Array.isArray(collections) && kind.type === "collection") return null;
  const collectionsRecord = recordOf(collections) ?? {};
  const meta = kind.type === "page" ? null : recordOf(collectionsRecord[kind.type === "posts" ? "posts" : kind.label] ?? {});
  if (kind.type === "collection" && (!has(collectionsRecord, kind.label) || !meta || !isTrue(meta.output))) return null;
  if (meta === null && kind.type !== "page") return null;
  const isExcluded = excluded(config, rel);
  if (isExcluded !== false) return null;

  const front = await source.frontMatter(path);
  if (front === null || (await source.fenced(path)) !== true) return null;
  const type = kind.type === "collection" ? kind.label : kind.type === "posts" ? "posts" : "pages";
  const defaults = defaultsFor(config, rel, type);
  if (defaults === null) return null;
  if (["categories", "category", "slug", "date", "published"].some((key) => has(defaults, key))) return null;
  if (front.published === false) return null;
  const style = textOf(config.permalink ?? "date");
  if (style === null) return null;
  const permalink = has(front, "permalink") ? front.permalink : defaults.permalink;
  if (permalink !== undefined && typeof permalink !== "string") return null;
  const outputExt = ".html";

  if (kind.type === "page") {
    const isIndex = name === "index";
    if (name.toLowerCase() === "readme" && !hasIndexBeside(source.files, root, dir)) return null;
    const template = permalink ?? (isIndex ? "/:path/" : withSuffix("/:path/:basename", style));
    return expand(template, { path: dir, basename: name, output_ext: outputExt });
  }

  const slugValue = has(front, "slug") ? textOf(front.slug) : kind.type === "posts" ? kind.slug : name;
  if (slugValue === null) return null;
  const tokens: Record<string, string> = {
    collection: kind.type === "posts" ? "posts" : kind.label,
    path: kind.type === "posts" ? "" : joinPath(splitName(kind.inner).dir, splitName(kind.inner).name),
    name: slugifyDefault(name),
    title: slugifyPretty(slugValue, true),
    slug: slugifyDefault(slugValue),
    output_ext: outputExt,
  };
  const categories = words(front.categories);
  const category = words(front.category);
  if (categories === null || category === null) return null;
  const all: string[] = [];
  for (const one of [...categories, ...(kind.type === "posts" ? kind.categories : []), ...category]) if (!all.includes(one.toLowerCase())) all.push(one.toLowerCase());
  tokens.categories = all.join("/");
  const zone = config.timezone === undefined || config.timezone === null ? "UTC" : textOf(config.timezone);
  if (kind.type === "posts") {
    const written = has(front, "date") ? dateParts(front.date) : kind.date;
    const date = written ? builtDate(written, zone) : null;
    if (!date) return null;
    Object.assign(tokens, dateTokens(date));
  } else {
    const written = has(front, "date") ? dateParts(front.date) : null;
    const date = written ? builtDate(written, zone) : null;
    if (date) Object.assign(tokens, dateTokens(date));
  }
  const configured = meta ? textOf(meta.permalink ?? null) : null;
  const template = permalink ?? (configured !== null ? styleTemplate(configured) : kind.type === "posts" ? styleTemplate(style) : withSuffix("/:collection/:path", style));
  return expand(template, tokens);
}
