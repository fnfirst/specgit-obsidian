import {
  dateParts,
  isTrue,
  joinPath,
  pad,
  recordOf,
  splitName,
  textOf,
  within,
  type SitePageAsk,
  type SitePageRecord,
} from "./site-page-text";

const CONFIG_NAMES = [
  "hugo.toml",
  "hugo.yaml",
  "hugo.yml",
  "hugo.json",
  "config.toml",
  "config.yaml",
  "config.yml",
  "config.json",
];
const PAGE_EXTS = new Set(["md", "markdown", "mdown", "html", "htm"]);
const DATE_KEYS = [
  "date",
  "publishdate",
  "pubdate",
  "published",
  "lastmod",
  "modified",
];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function get(record: SitePageRecord | null, key: string): unknown {
  if (record === null) return undefined;
  const wanted = key.toLowerCase();
  for (const name of Object.keys(record))
    if (name.toLowerCase() === wanted) return record[name];
  return undefined;
}

function sanitize(value: string): string {
  const source = Array.from(value);
  let out = "";
  let prependHyphen = false;
  let wasHyphen = false;
  for (const [index, char] of source.entries()) {
    const allowed =
      /^[./\\_#+~\-@]$/.test(char) ||
      /^[\p{L}\p{N}\p{M}]$/u.test(char) ||
      (char === "%" &&
        /^[0-9a-fA-F]$/.test(source[index + 1] ?? "") &&
        /^[0-9a-fA-F]$/.test(source[index + 2] ?? ""));
    if (allowed) {
      wasHyphen = char === "-";
      if (prependHyphen) {
        if (!wasHyphen) out += "-";
        prependHyphen = false;
      }
      out += char;
    } else if (out.length > 0 && !wasHyphen && /^\s$/u.test(char)) {
      prependHyphen = true;
    }
  }
  return out;
}

function urlizer(lower: boolean): (value: string) => string | null {
  return (value) => {
    const clean = sanitize(value);
    if (clean === "" || /[%#\\]/.test(clean)) return null;
    return lower ? clean.toLowerCase() : clean;
  };
}

function permalinkFor(
  config: SitePageRecord,
  section: string,
): string | null | undefined {
  const permalinks = recordOf(get(config, "permalinks"));
  if (!permalinks) return undefined;
  const page = recordOf(get(permalinks, "page"));
  const value = page ? get(page, section) : get(permalinks, section);
  if (value === undefined) return undefined;
  return textOf(value);
}

function sectionPermalink(config: SitePageRecord, section: string): boolean {
  const permalinks = recordOf(get(config, "permalinks"));
  if (!permalinks) return false;
  const sections = recordOf(get(permalinks, "section"));
  if (sections) return get(sections, section) !== undefined;
  return (
    recordOf(get(permalinks, "page")) === null &&
    get(permalinks, section) !== undefined
  );
}

function uglyFor(config: SitePageRecord, section: string): boolean {
  const ugly = get(config, "uglyURLs");
  const perSection = recordOf(ugly);
  return perSection ? isTrue(get(perSection, section)) : isTrue(ugly);
}

const DAY_MS = 86_400_000;
const PUBLISH_KEYS = ["publishdate", "pubdate", "published", "date"];

function whenOf(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  const parts = dateParts(value);
  return parts
    ? Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second,
      )
    : null;
}

function outOfWindow(
  front: SitePageRecord,
  config: SitePageRecord,
  now: number,
): boolean {
  const publishKey = PUBLISH_KEYS.find((key) => get(front, key) !== undefined);
  const publish = publishKey ? whenOf(get(front, publishKey)) : undefined;
  const expiry = whenOf(
    get(front, "expirydate") ?? get(front, "unpublishdate"),
  );
  if (publish === null || expiry === null) return true;
  if (
    publish !== undefined &&
    !isTrue(get(config, "buildFuture")) &&
    publish > now - DAY_MS
  )
    return true;
  return (
    expiry !== undefined &&
    !isTrue(get(config, "buildExpired")) &&
    expiry < now + DAY_MS
  );
}

function insideLeafBundle(
  files: readonly string[],
  contentRoot: string,
  segments: readonly string[],
  ownDir: boolean,
): boolean {
  const last = ownDir ? segments.length : segments.length - 1;
  for (let depth = last; depth > 0; depth--) {
    const folder = joinPath(contentRoot, segments.slice(0, depth).join("/"));
    if (
      files.some((file) => {
        const parts = splitName(file);
        return (
          parts.dir === folder &&
          parts.name === "index" &&
          PAGE_EXTS.has(parts.ext)
        );
      })
    )
      return true;
  }
  return false;
}

function unbuilt(front: SitePageRecord): boolean {
  if (isTrue(get(front, "draft")) || isTrue(get(front, "headless")))
    return true;
  const build = recordOf(get(front, "build") ?? get(front, "_build"));
  if (!build) return false;
  const render = get(build, "render");
  return render === false || render === "never" || render === "false";
}

interface Parts {
  dirs: string[];
  fileName: string;
  front: SitePageRecord;
  config: SitePageRecord;
  urlize: (value: string) => string | null;
}

function expandPattern(
  pattern: string,
  { dirs, fileName, front, config, urlize }: Parts,
): string | null {
  if (
    pattern.includes("[") ||
    !(pattern.endsWith("/") || pattern.endsWith(".html"))
  )
    return null;
  const title = textOf(get(front, "title"));
  const slug = textOf(get(front, "slug"));
  const dateKey = DATE_KEYS.find((key) => get(front, key) !== undefined);
  const date = dateKey ? dateParts(get(front, dateKey)) : null;
  const dateAllowed = get(config, "frontmatter") === undefined;
  const utc = date
    ? new Date(Date.UTC(date.year, date.month - 1, date.day))
    : null;
  const yearDay =
    date && utc
      ? String(
          Math.floor((utc.getTime() - Date.UTC(date.year, 0, 1)) / 86_400_000) +
            1,
        )
      : null;
  const pick = (value: string | null): string | null =>
    value === null ? null : urlize(value);
  const tokens: Record<string, () => string | null> = {
    year: () => (date && dateAllowed ? String(date.year) : null),
    month: () => (date && dateAllowed ? pad(date.month) : null),
    monthname: () =>
      date && dateAllowed ? (MONTHS[date.month - 1] ?? null) : null,
    day: () => (date && dateAllowed ? pad(date.day) : null),
    weekday: () => (utc && dateAllowed ? String(utc.getUTCDay()) : null),
    weekdayname: () =>
      utc && dateAllowed ? (DAYS[utc.getUTCDay()] ?? null) : null,
    yearday: () => (dateAllowed ? yearDay : null),
    section: () => pick(dirs[0] ?? null),
    sections: () => {
      const all = dirs.map(urlize);
      return all.some((one) => one === null) || all.length === 0
        ? null
        : all.join("/");
    },
    title: () => pick(title),
    slug: () => pick(slug ?? title),
    slugorfilename: () => pick(slug ?? fileName),
    filename: () => pick(fileName),
    contentbasename: () => pick(fileName),
    slugorcontentbasename: () => pick(slug ?? fileName),
  };
  let failed = false;
  const out = pattern.replace(/:([a-z]+)/g, (whole, key: string) => {
    const make = tokens[key];
    const value = make ? make() : null;
    if (value === null) failed = true;
    return value ?? whole;
  });
  if (failed) return null;
  const clean = `/${out}`.replace(/\/+/g, "/");
  return clean.split("/").some((segment) => segment === "." || segment === "..")
    ? null
    : clean;
}

export async function hugoPage({
  root,
  path,
  source,
}: SitePageAsk): Promise<string | null> {
  if (
    source.files.some((file) =>
      file.startsWith(joinPath(root, "config/_default/")),
    )
  )
    return null;
  const configPath = CONFIG_NAMES.map((name) => joinPath(root, name)).find(
    (name) => source.files.includes(name),
  );
  if (!configPath) return null;
  const config = await source.data(configPath);
  if (config === null) return null;
  const languages = recordOf(get(config, "languages"));
  if (
    (languages && Object.keys(languages).length > 1) ||
    isTrue(get(config, "defaultContentLanguageInSubdir"))
  )
    return null;
  const contentDir = textOf(get(config, "contentDir") ?? "content");
  if (contentDir === null) return null;
  const contentRoot = joinPath(root, contentDir.replace(/^\.?\/+|\/+$/g, ""));
  const rel = within(contentRoot, path);
  if (rel === null) return null;
  const { dir, name, ext } = splitName(rel);
  if (!PAGE_EXTS.has(ext)) return null;
  const front = await source.frontMatter(path);
  if (
    front === null ||
    unbuilt(front) ||
    outOfWindow(front, config, Date.now())
  )
    return null;
  const urlize = urlizer(!isTrue(get(config, "disablePathToLower")));
  const segments = dir.split("/").filter((one) => one !== "");
  const section = segments[0] ?? "";
  if (
    name !== "_index" &&
    insideLeafBundle(source.files, contentRoot, segments, name !== "index")
  )
    return null;

  const url = get(front, "url");
  if (url !== undefined) {
    const text = textOf(url);
    if (
      text === null ||
      text.includes("://") ||
      text.startsWith("//") ||
      /[?#]/.test(text)
    )
      return null;
    return `/${text.replace(/^\/+/, "")}`;
  }

  if (name === "_index") {
    if (sectionPermalink(config, section)) return null;
    const all = segments.map(urlize);
    if (all.some((one) => one === null)) return null;
    return all.length === 0 ? "/" : `/${all.join("/")}/`;
  }

  const bundle = name === "index";
  if (bundle && segments.length === 0) return null;
  const dirs = bundle ? segments.slice(0, -1) : segments;
  const fileName = bundle ? (segments[segments.length - 1] ?? "") : name;
  const pattern = permalinkFor(config, section);
  if (pattern === null) return null;
  if (pattern !== undefined)
    return expandPattern(pattern, { dirs, fileName, front, config, urlize });

  const slug = get(front, "slug");
  const last = slug === undefined ? fileName : textOf(slug);
  if (last === null) return null;
  const all = [...dirs, last].map(urlize);
  if (all.some((one) => one === null)) return null;
  return uglyFor(config, section)
    ? `/${all.join("/")}.html`
    : `/${all.join("/")}/`;
}
