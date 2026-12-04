import { blockOf, isTrue, joinPath, literalOf, splitName, stripComments, textOf, trimSlashes, within, type SitePageAsk } from "./site-page-text";

export interface MountedPage {
  path: string;
  mount: string;
}

const CONFIG = /^docusaurus\.config\.(?:js|ts|mjs|cjs|mts|cts)$/;
const DOC_EXTS = new Set(["md", "mdx"]);
const PREFIX = /^(\d+)\s*[-_.]+\s*([^-_.\s].*)$/;
const PREFIX_DOUBT = /^\d+[-_.]\d/;

interface PluginOptions {
  path: string;
  route: string;
}

function stripPrefix(name: string): string | null {
  const match = PREFIX.exec(name);
  if (!match) return name;
  if (PREFIX_DOUBT.test(name)) return null;
  return match[2] ?? null;
}

function optionsOf(presets: string, key: string, fallback: string): PluginOptions | null | false {
  const block = blockOf(presets, key);
  if (block === null) return null;
  if (block === "false") return false;
  if (block === false) return { path: fallback, route: fallback };
  for (const unsupported of ["include", "exclude", "numberPrefixParser", "lastVersion", "onlyIncludeVersions", "versions"]) {
    if (literalOf(block, unsupported).found) return null;
  }
  const path = literalOf(block, "path");
  const route = literalOf(block, "routeBasePath");
  const pathValue = path.found ? path.value : fallback;
  const routeValue = route.found ? route.value : fallback;
  if (typeof pathValue !== "string" || typeof routeValue !== "string") return null;
  return { path: trimSlashes(pathValue.replace(/^\.\//, "")), route: trimSlashes(routeValue) };
}

function normalize(parts: readonly string[]): string | null {
  const segments = parts.join("/").split("/");
  const trailing = (parts[parts.length - 1] ?? "").endsWith("/");
  const kept = segments.filter((one) => one !== "");
  if (kept.some((one) => one === "." || one === "..")) return null;
  if (kept.length === 0) return "/";
  return `/${kept.join("/")}${trailing ? "/" : ""}`;
}

function docSlug(inner: string, front: Readonly<Record<string, unknown>>): string | null {
  const { dir, name } = splitName(inner);
  const rawDirs = dir === "" ? [] : dir.split("/");
  const dirs: string[] = [];
  for (const one of rawDirs) {
    const stripped = stripPrefix(one);
    if (stripped === null) return null;
    dirs.push(stripped);
  }
  const frontSlug = front.slug === undefined ? null : textOf(front.slug);
  if (front.slug !== undefined && frontSlug === null) return null;
  if (frontSlug !== null && frontSlug.startsWith("/")) return frontSlug;
  const dirSlug = dirs.length === 0 ? "/" : `/${dirs.join("/")}/`;
  const closest = (rawDirs[rawDirs.length - 1] ?? "").toLowerCase();
  const index = ["index", "readme", closest].includes(name.toLowerCase());
  if (frontSlug === null && index) return dirSlug;
  const id = front.id === undefined ? stripPrefix(name) : textOf(front.id);
  if (id === null || id.includes("/")) return null;
  return `${dirSlug}${frontSlug ?? id}`;
}

const BLOG_DATE = /^(.*?)(\d{4}[-/]\d{1,2}[-/]\d{1,2})[-/]?(.*?)(?:\/index)?\.mdx?$/;

function blogSlug(inner: string, front: Readonly<Record<string, unknown>>): string | null {
  if (front.slug !== undefined) return textOf(front.slug);
  const dated = BLOG_DATE.exec(inner);
  if (dated) return `/${(dated[2] ?? "").replace(/-/g, "/")}/${dated[1] ?? ""}${dated[3] ?? ""}`;
  return `/${inner.replace(/(?:\/index)?\.mdx?$/, "")}`;
}

export async function docusaurusPage({ root, path, source }: SitePageAsk): Promise<MountedPage | null> {
  const configPath = source.files.find((file) => {
    const rel = within(root, file);
    return rel !== null && CONFIG.test(rel);
  });
  if (!configPath) return null;
  const raw = await source.text(configPath);
  if (raw === null) return null;
  const text = stripComments(raw);
  const baseUrl = literalOf(text, "baseUrl");
  if (baseUrl.found && typeof baseUrl.value !== "string") return null;
  const mount = `/${trimSlashes(baseUrl.found && typeof baseUrl.value === "string" ? baseUrl.value : "/")}/`.replace(/\/+/g, "/");
  const trailing = literalOf(text, "trailingSlash");
  if (trailing.found && typeof trailing.value !== "boolean") return null;
  const trailingSlash = trailing.found ? trailing.value : undefined;
  const presets = blockOf(text, "presets", "[");
  if (typeof presets !== "string") return null;

  const rel = within(root, path);
  if (rel === null) return null;
  const { ext } = splitName(rel);
  if (!DOC_EXTS.has(ext)) return null;
  if (rel.split("/").some((segment) => segment.startsWith("_"))) return null;
  const front = await source.frontMatter(path);
  if (front === null || isTrue(front.draft)) return null;

  let page: string | null = null;
  const docs = optionsOf(presets, "docs", "docs");
  const blog = optionsOf(presets, "blog", "blog");
  const docsInner = docs ? within(docs.path, rel) : null;
  const blogInner = blog ? within(blog.path, rel) : null;
  const pagesInner = within("src/pages", rel);
  if (docsInner !== null && docs) {
    if (source.files.includes(joinPath(root, "versions.json"))) return null;
    const slug = docSlug(docsInner, front);
    page = slug === null ? null : normalize([docs.route, slug]);
  } else if (blogInner !== null && blog) {
    const slug = blogSlug(blogInner, front);
    page = slug === null ? null : normalize([blog.route, slug]);
  } else if (pagesInner !== null) {
    const { dir, name } = splitName(pagesInner);
    page = normalize(name === "index" ? [dir, "/"] : [dir, name]);
  } else if (docs === null || blog === null) {
    return null;
  }
  if (page === null) return null;
  if (page !== "/" && trailingSlash === true && !page.endsWith("/")) page = `${page}/`;
  if (page !== "/" && trailingSlash === false) page = page.replace(/\/+$/, "");
  return { path: page, mount };
}
