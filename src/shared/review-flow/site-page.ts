import { docusaurusPage } from "./site-page-docusaurus";
import { astroPage, eleventyPage, mkdocsPage, quartzPage, vitepressPage } from "./site-page-files";
import { hugoPage } from "./site-page-hugo";
import { jekyllPage } from "./site-page-jekyll";
import type { SitePageAsk, SitePageSource } from "./site-page-text";
import { sitePreviewUrl } from "./site-preview";

export type SitePageGenerator = "jekyll" | "hugo" | "astro" | "docusaurus" | "mkdocs" | "eleventy" | "quartz" | "vitepress" | "v0-cms";

export interface SitePage {
  path: string;
  mount: string;
}

const RULES: Readonly<Record<SitePageGenerator, (ask: SitePageAsk) => Promise<string | SitePage | null>>> = {
  jekyll: jekyllPage,
  hugo: hugoPage,
  docusaurus: docusaurusPage,
  mkdocs: mkdocsPage,
  eleventy: eleventyPage,
  astro: astroPage,
  vitepress: vitepressPage,
  quartz: quartzPage,
  "v0-cms": () => Promise.resolve(null),
};

export async function sitePageOf(generator: SitePageGenerator, root: string, path: string, source: SitePageSource): Promise<SitePage | null> {
  const rule = RULES[generator];
  if (!rule || !source.files.includes(path)) return null;
  const found = await rule({ root, path, source });
  if (found === null) return null;
  const page = typeof found === "string" ? { path: found, mount: "/" } : found;
  return page.path.startsWith("/") ? page : null;
}

const SEGMENT_SAFE = /%(?:21|24|26|27|28|29|2A|2B|2C|3B|3D|3A|40)/g;

function encodeSegment(segment: string): string | null {
  if (segment === "." || segment === "..") return null;
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  try {
    return encodeURIComponent(segment).replace(SEGMENT_SAFE, (escaped) => decodeURIComponent(escaped));
  } catch {
    return null;
  }
}

export function sitePageUrl(base: string | null | undefined, page: SitePage | null): string | null {
  const home = sitePreviewUrl(base);
  if (home === null || page === null || page.path === "/") return home;
  const origin = /^https?:\/\/[^/?#]+/i.exec(home)?.[0];
  if (!origin) return home;
  const rest = home.slice(origin.length);
  if (/[?#]/.test(rest)) return home;
  const last = rest.split("/").pop() ?? "";
  if (last.includes(".")) return home;
  const folder = rest.endsWith("/") ? rest : `${rest}/`;
  if (page.mount !== "/" && folder !== "/" && !folder.endsWith(page.mount)) return home;
  if (page.mount !== "/" && folder === "/") return home;
  const segments = page.path.slice(1).split("/");
  const encoded: string[] = [];
  for (const segment of segments) {
    const one = encodeSegment(segment);
    if (one === null) return home;
    encoded.push(one);
  }
  return sitePreviewUrl(`${origin}${folder}${encoded.join("/")}`) ?? home;
}
