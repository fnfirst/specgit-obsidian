import { blockOf, globMatch, has, ignoredBy, isTrue, joinPath, literalOf, recordOf, splitName, stripComments, textOf, trimSlashes, within, type SitePageAsk, type SitePageRecord, type SitePageSource } from "./site-page-text";

const MARKDOWN = new Set(["md", "markdown", "mdown", "mkdn", "mkd"]);
const MKDOCS_SAFE_PLUGINS = new Set([
  "search",
  "tags",
  "awesome-pages",
  "literate-nav",
  "git-revision-date",
  "git-revision-date-localized",
  "git-authors",
  "git-committers",
  "minify",
  "social",
  "offline",
  "privacy",
  "optimize",
  "glightbox",
  "mermaid2",
  "macros",
  "include-markdown",
  "redirects",
  "meta",
  "typeset",
  "rss",
  "autorefs",
  "mkdocstrings",
  "table-reader",
  "print-site",
  "gen-files",
]);

async function configText(source: SitePageSource, root: string, pattern: RegExp): Promise<string | null | undefined> {
  const found = source.files.filter((file) => {
    const rel = within(root, file);
    return rel !== null && pattern.test(rel);
  });
  if (found.length === 0) return undefined;
  if (found.length > 1) return null;
  const text = await source.text(found[0] ?? "");
  return text === null ? null : stripComments(text);
}

function stringLiteral(text: string, key: string, fallback: string): string | null {
  const found = literalOf(text, key);
  if (!found.found) return fallback;
  return typeof found.value === "string" ? found.value : null;
}

function plainDir(value: string): string {
  return trimSlashes(value.replace(/^\.\/?/, "").replace(/^\.$/, ""));
}

function mkdocsPluginsSafe(plugins: unknown): boolean {
  if (plugins === undefined || plugins === null) return true;
  const list = Array.isArray(plugins) ? plugins : recordOf(plugins) ? Object.keys(plugins) : null;
  if (list === null) return false;
  return list.every((entry) => {
    const name = typeof entry === "string" ? entry : Object.keys(recordOf(entry) ?? { "": 0 })[0];
    return name !== undefined && MKDOCS_SAFE_PLUGINS.has(name.replace(/^material\//, ""));
  });
}

export async function mkdocsPage({ root, path, source }: SitePageAsk): Promise<string | null> {
  const config = await source.data(joinPath(root, "mkdocs.yml"));
  if (config === null) return null;
  if (!mkdocsPluginsSafe(config.plugins) || has(config, "exclude_docs") || has(config, "draft_docs")) return null;
  const docsDir = textOf(config.docs_dir ?? "docs");
  if (docsDir === null) return null;
  const rel = within(joinPath(root, plainDir(docsDir)), path);
  if (rel === null) return null;
  const { dir, name, ext } = splitName(rel);
  if (!MARKDOWN.has(ext)) return null;
  const segments = rel.split("/");
  if (segments.some((one) => one.startsWith(".")) || segments[0] === "templates") return null;
  const directory = config.use_directory_urls === undefined ? true : config.use_directory_urls;
  if (typeof directory !== "boolean") return null;
  let stem = name;
  if (name === "README") {
    const siblings = source.files.filter((file) => {
      const other = within(joinPath(root, plainDir(docsDir)), file);
      return other !== null && splitName(other).dir === dir && splitName(other).name === "index" && MARKDOWN.has(splitName(other).ext);
    });
    if (siblings.length > 0) return null;
    stem = "index";
  }
  const base = dir === "" ? "/" : `/${dir}/`;
  if (stem === "index") return directory ? base : `${base}index.html`;
  return directory ? `${base}${stem}/` : `${base}${stem}.html`;
}

interface EleventyDirs {
  input: string;
  includes: string;
  data: string;
  layouts: string | null;
}

async function eleventyDirs(source: SitePageSource, root: string, text: string): Promise<EleventyDirs | null> {
  let input = stringLiteral(text, "input", ".");
  const setter = [...text.matchAll(/setInputDirectory\(\s*(?:"([^"$]*)"|'([^']*)'|`([^`$]*)`|([^)]*))\s*\)/g)];
  for (const call of setter) {
    const value = call[1] ?? call[2] ?? call[3] ?? null;
    if (value === null) return null;
    input = value;
  }
  const packagePath = joinPath(root, "package.json");
  if (source.files.includes(packagePath)) {
    const pkg = await source.text(packagePath);
    if (pkg === null) return null;
    if (!formatsSafe(pkg)) return null;
    const flags = [...new Set([...pkg.matchAll(/--input[= ]["']?([^\s"'&|;]+)/g)].map((one) => one[1] ?? ""))];
    if (flags.length > 1) return null;
    if (flags.length === 1) input = flags[0] ?? null;
  }
  const includes = stringLiteral(text, "includes", "_includes");
  const data = stringLiteral(text, "data", "_data");
  const layouts = literalOf(text, "layouts");
  if (input === null || includes === null || data === null || (layouts.found && typeof layouts.value !== "string")) return null;
  return { input: plainDir(input), includes: plainDir(includes), data: plainDir(data), layouts: layouts.found && typeof layouts.value === "string" ? plainDir(layouts.value) : null };
}

function globalDataSafe(config: string): boolean {
  for (const call of config.matchAll(/addGlobalData\(\s*(?:"([^"$]*)"|'([^']*)'|`([^`$]*)`)?/g)) {
    const key = call[1] ?? call[2] ?? call[3];
    if (key === undefined || ["permalink", "eleventyComputed", "layout"].includes(key)) return false;
  }
  return true;
}

function formatsSafe(text: string): boolean {
  for (const found of text.matchAll(/(?:templateFormats\s*[:=]|setTemplateFormats\(|--formats[= ])\s*([^)\]\n]*)/g)) {
    if (!/(?:^|[\s"'`,[=])md(?:$|[\s"'`,\]])/.test(found[1] ?? "")) return false;
  }
  return true;
}

async function ignoredIn(source: SitePageSource, folder: string, path: string): Promise<boolean> {
  for (const name of [".eleventyignore", ".gitignore"]) {
    const file = joinPath(folder, name);
    if (!source.files.includes(file)) continue;
    const rel = within(folder, path);
    const lines = await source.text(file);
    if (rel === null || lines === null) return true;
    if (ignoredBy(lines, rel) !== false) return true;
  }
  return false;
}

interface Layer {
  record: SitePageRecord;
}

function computedPermalink(record: SitePageRecord): boolean {
  const computed = recordOf(record.eleventyComputed);
  return has(record, "eleventyComputed") && (computed === null || has(computed, "permalink") || has(computed, "layout"));
}

async function layoutLayers(source: SitePageSource, base: string, name: unknown, depth: number): Promise<Layer[] | null> {
  if (name === undefined) return [];
  const layout = textOf(name);
  if (layout === null || depth > 5) return null;
  const prefix = joinPath(base, layout);
  const found = source.files.filter((file) => file === prefix || (file.startsWith(`${prefix}.`) && !file.slice(prefix.length + 1).includes("/")));
  if (found.length !== 1) return null;
  const record = await source.frontMatter(found[0] ?? "");
  if (record === null || computedPermalink(record)) return null;
  const rest = await layoutLayers(source, base, record.layout, depth + 1);
  return rest === null ? null : [{ record }, ...rest];
}

export async function eleventyPage({ root, path, source }: SitePageAsk): Promise<string | null> {
  const text = await configText(source, root, /^(?:\.eleventy\.js|eleventy\.config\.(?:js|mjs|cjs|ts|mts|cts))$/);
  if (text === null) return null;
  const config = text ?? "";
  if (/addLayoutAlias|eleventyComputed|\bignores\.|setUseGitIgnore/.test(config) || !globalDataSafe(config) || !formatsSafe(config)) return null;
  const dirs = await eleventyDirs(source, root, config);
  if (dirs === null) return null;
  const inputRoot = joinPath(root, dirs.input);
  const rel = within(inputRoot, path);
  if (rel === null) return null;
  const { dir, name, ext } = splitName(rel);
  if (!MARKDOWN.has(ext)) return null;
  const segments = rel.split("/");
  const reserved = [dirs.includes, dirs.data, dirs.layouts ?? dirs.includes, "node_modules", "_site"];
  if (reserved.some((one) => one !== "" && (rel === one || rel.startsWith(`${one}/`))) || segments.some((one) => one.startsWith("."))) return null;
  if ((await ignoredIn(source, root, path)) || (dirs.input !== "" && (await ignoredIn(source, inputRoot, path)))) return null;
  const globals = source.files.filter((file) => {
    const inside = within(joinPath(inputRoot, dirs.data), file);
    return inside !== null && /^(?:permalink|eleventyComputed|layout)\./.test(inside);
  });
  if (globals.length > 0) return null;

  const dataLayers: Layer[] = [];
  const candidates: string[] = [joinPath(inputRoot, dir, name)];
  const parts = dir === "" ? [] : dir.split("/");
  for (let depth = parts.length; depth > 0; depth--) {
    const folder = parts.slice(0, depth).join("/");
    candidates.push(joinPath(inputRoot, folder, parts[depth - 1] ?? ""));
  }
  for (const stem of candidates) {
    for (const file of source.files.filter((one) => one.startsWith(`${stem}.`))) {
      const suffix = file.slice(stem.length);
      if (/^\.11tydata\.(?:js|cjs|mjs|ts)$/.test(suffix)) return null;
      if (suffix !== ".11tydata.json" && suffix !== ".json") continue;
      const record = await source.data(file);
      if (record === null || computedPermalink(record)) return null;
      dataLayers.push({ record });
    }
  }
  const front = await source.frontMatter(path);
  if (front === null || computedPermalink(front)) return null;
  const layoutName = front.layout ?? dataLayers.find((layer) => has(layer.record, "layout"))?.record.layout;
  const layouts = await layoutLayers(source, joinPath(inputRoot, dirs.layouts ?? dirs.includes), layoutName, 0);
  if (layouts === null) return null;
  const owner = [{ record: front }, ...layouts, ...dataLayers].find((layer) => has(layer.record, "permalink"));
  if (!owner) return name === "index" ? (dir === "" ? "/" : `/${dir}/`) : `/${joinPath(dir, name)}/`;
  const permalink = owner.record.permalink;
  if (typeof permalink !== "string" || /\{\{|\{%|\$\{/.test(permalink)) return null;
  const clean = trimSlashes(permalink.trim());
  if (clean === "" || clean === "index.html") return "/";
  if (clean.endsWith("/index.html")) return `/${clean.slice(0, -"index.html".length)}`;
  return permalink.trim().endsWith("/") ? `/${clean}/` : `/${clean}`;
}

export async function astroPage({ root, path, source }: SitePageAsk): Promise<string | null> {
  const text = await configText(source, root, /^astro\.config\.(?:mjs|js|ts|mts|cjs|cts)$/);
  if (text === null || text === undefined) return null;
  const rel = within(joinPath(root, "src/pages"), path);
  if (rel === null) return null;
  const { dir, name, ext } = splitName(rel);
  if (ext !== "md" && ext !== "mdx") return null;
  if (rel.split("/").some((one) => one.startsWith("_") || one.startsWith(".") || one.includes("["))) return null;
  const build = blockOf(text, "build");
  if (build === null) return null;
  const format = typeof build === "string" && build !== "false" ? stringLiteral(build, "format", "directory") : "directory";
  const trailing = stringLiteral(text, "trailingSlash", "ignore");
  if (format === null || trailing === null || !["directory", "file", "preserve"].includes(format)) return null;
  const dirPath = dir === "" ? "/" : `/${dir}/`;
  let page: string;
  if (name === "index") page = format === "file" && dir !== "" ? `/${dir}.html` : dirPath;
  else page = format === "directory" ? `${dirPath}${name}/` : `${dirPath}${name}.html`;
  if (page.endsWith("/") && page !== "/" && trailing === "never") page = page.slice(0, -1);
  return page;
}

export async function vitepressPage({ root, path, source }: SitePageAsk): Promise<string | null> {
  const text = await configText(source, root, /^\.vitepress\/config\.(?:js|ts|mjs|mts|cjs|cts)$/);
  if (text === null || text === undefined) return null;
  if (literalOf(text, "rewrites").found || literalOf(text, "srcExclude").found) return null;
  const srcDir = stringLiteral(text, "srcDir", ".");
  const clean = literalOf(text, "cleanUrls");
  if (srcDir === null || (clean.found && typeof clean.value !== "boolean")) return null;
  const rel = within(joinPath(root, plainDir(srcDir)), path);
  if (rel === null) return null;
  const { dir, name, ext } = splitName(rel);
  if (ext !== "md") return null;
  const segments = rel.split("/");
  if (segments.some((one) => one.startsWith(".") || one.includes("[") || one === "node_modules") || segments[0] === "public") return null;
  const base = dir === "" ? "/" : `/${dir}/`;
  if (name === "index") return base;
  return clean.found && clean.value === true ? `${base}${name}` : `${base}${name}.html`;
}

function quartzSegment(segment: string): string {
  return segment.replace(/\s/g, "-").replace(/&/g, "-and-").replace(/%/g, "-percent").replace(/\?/g, "").replace(/#/g, "");
}

function quartzIgnores(text: string): string[] | null {
  const block = blockOf(text, "ignorePatterns", "[");
  if (block === null || block === "false") return null;
  if (block === false) return ["private", "templates"];
  const inner = block.slice(1, -1);
  const patterns = [...inner.matchAll(/"([^"\\]*)"|'([^'\\]*)'|`([^`\\$]*)`/g)].map((one) => one[1] ?? one[2] ?? one[3] ?? "");
  const rest = inner.replace(/"[^"\\]*"|'[^'\\]*'|`[^`\\$]*`/g, "").replace(/[\s,]/g, "");
  return rest === "" ? patterns : null;
}

export async function quartzPage({ root, path, source }: SitePageAsk): Promise<string | null> {
  const rel = within(joinPath(root, "content"), path);
  if (rel === null) return null;
  const { dir, name, ext } = splitName(rel);
  if (ext !== "md") return null;
  const text = await configText(source, root, /^quartz\.config\.ts$/);
  if (text === null || text === undefined) return null;
  const ignores = quartzIgnores(text);
  if (ignores === null || ignores.some((pattern) => globMatch(pattern, rel))) return null;
  if (rel.split("/").some((one) => one.startsWith("."))) return null;
  const front = await source.frontMatter(path);
  if (front === null || isTrue(front.draft)) return null;
  if (/ExplicitPublish/.test(text) && !isTrue(front.publish)) return null;
  if (has(front, "permalink")) {
    const permalink = textOf(front.permalink);
    if (permalink === null || permalink.trim() === "") return null;
    return `/${permalink.trim().replace(/^\/+/, "")}`;
  }
  const folder = dir === "" ? [] : dir.split("/").map(quartzSegment);
  if (name === "index" || name === "_index") return folder.length === 0 ? "/" : `/${folder.join("/")}/`;
  return `/${[...folder, quartzSegment(name)].join("/")}`;
}
