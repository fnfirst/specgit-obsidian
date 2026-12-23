import type { App, TAbstractFile, TFile } from "obsidian";
import { stripBom, toLf } from "../disk/line-endings";
import { UNTITLED_NOTE } from "../stay/draft-batch";
import { gitBlobShaOfText } from "./blob-sha";

const MD_EXT = /\.md$/i;
const NEW_FILE_TEMPLATE_KEY = "newFileTemplate";
const isUntitledMd = (path: string): boolean => UNTITLED_NOTE.test(path) && MD_EXT.test(path);

interface CachedTemplate {
  path: string;
  mtime: number;
  size: number;
  text: string;
  shas: ReadonlySet<string>;
}

const templateCache = new WeakMap<object, CachedTemplate>();

type ConfigVault = {
  getConfig?: (key: string) => unknown;
  getFileByPath?: (path: string) => TFile | null;
  getAbstractFileByPath?: (path: string) => TAbstractFile | null;
  read?: (file: TFile) => Promise<string>;
};

const isFileLike = (candidate: unknown): candidate is TFile =>
  candidate !== null && typeof candidate === "object" && "path" in candidate && !("children" in candidate);

function defaultTemplatePath(app: App | undefined): string | null {
  const vault = app?.vault as ConfigVault | undefined;
  const raw = typeof vault?.getConfig === "function" ? vault.getConfig(NEW_FILE_TEMPLATE_KEY) : undefined;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

function defaultTemplateFile(app: App | undefined): TFile | null {
  const raw = defaultTemplatePath(app);
  if (raw === null || !app) return null;
  const vault = app.vault as ConfigVault | undefined;
  const lookup = (target: string): TFile | null => {
    if (typeof vault?.getFileByPath === "function") {
      const hit = vault.getFileByPath(target);
      if (isFileLike(hit)) return hit;
    }
    if (typeof vault?.getAbstractFileByPath === "function") {
      const hit = vault.getAbstractFileByPath(target);
      if (isFileLike(hit)) return hit;
    }
    return null;
  };
  const direct = lookup(raw) ?? (MD_EXT.test(raw) ? null : lookup(`${raw}.md`));
  if (direct) return direct;
  const linkDest = app.metadataCache?.getFirstLinkpathDest?.(raw, "") ?? null;
  return isFileLike(linkDest) ? linkDest : null;
}

function statOf(file: { stat?: { size?: number; mtime?: number } }): { size: number; mtime: number } {
  return {
    size: typeof file.stat?.size === "number" ? file.stat.size : 0,
    mtime: typeof file.stat?.mtime === "number" ? file.stat.mtime : 0,
  };
}

export function matchesDefaultTemplateSize(app: App | undefined, file: TAbstractFile): boolean {
  if (!app || !file || typeof file.path !== "string" || "children" in file) return false;
  if (!isUntitledMd(file.path)) return false;
  const size = statOf(file as { stat?: { size?: number } }).size;
  if (size <= 0) return false;
  const tmpl = defaultTemplateFile(app);
  if (!tmpl) return false;
  const tmplStat = statOf(tmpl);
  return tmplStat.size > 0 && tmplStat.size === size;
}

export async function readDefaultTemplate(app: App | undefined): Promise<CachedTemplate | null> {
  if (!app) return null;
  const tmpl = defaultTemplateFile(app);
  if (!tmpl) {
    templateCache.delete(app);
    return null;
  }
  const { size, mtime } = statOf(tmpl);
  const existing = templateCache.get(app);
  if (existing && existing.path === tmpl.path && existing.size === size && existing.mtime === mtime) {
    return existing;
  }
  const vault = app.vault as ConfigVault | undefined;
  if (typeof vault?.read !== "function") return null;
  let text: string;
  try {
    text = await vault.read(tmpl);
  } catch {
    return null;
  }
  if (typeof text !== "string" || text === "") return null;
  const normalized = stripBom(toLf(text));
  const shas = new Set<string>([
    gitBlobShaOfText(text, "sha1"),
    gitBlobShaOfText(text, "sha256"),
    gitBlobShaOfText(normalized, "sha1"),
    gitBlobShaOfText(normalized, "sha256"),
  ]);
  const entry: CachedTemplate = { path: tmpl.path, mtime, size, text, shas };
  templateCache.set(app, entry);
  return entry;
}

export async function isDefaultTemplateUntitled(
  app: App | undefined,
  path: string,
  size: number,
  sha: string,
): Promise<boolean> {
  if (!app || size <= 0 || !isUntitledMd(path)) return false;
  const tmpl = defaultTemplateFile(app);
  if (!tmpl) return false;
  const tmplStat = statOf(tmpl);
  if (tmplStat.size > 0 && tmplStat.size !== size) return false;
  const entry = await readDefaultTemplate(app);
  return entry !== null && entry.shas.has(sha);
}

function isCachedDefaultTemplateSha(app: App | undefined, sha: string | null | undefined): boolean {
  if (!app || !sha) return false;
  const tmpl = defaultTemplateFile(app);
  if (!tmpl) {
    templateCache.delete(app);
    return false;
  }
  const { size, mtime } = statOf(tmpl);
  const cached = templateCache.get(app);
  if (!cached || cached.path !== tmpl.path || cached.size !== size || cached.mtime !== mtime) {
    void readDefaultTemplate(app);
    return false;
  }
  return cached.shas.has(sha);
}

export function defaultTemplateBoilerplate(app: App | undefined): {
  prepareBoilerplate: () => Promise<void> | undefined;
  isBoilerplateBlob: (sha: string) => boolean;
} {
  return {
    prepareBoilerplate: () => {
      if (!app) return undefined;
      const tmpl = defaultTemplateFile(app);
      if (!tmpl) {
        templateCache.delete(app);
        return undefined;
      }
      const { size, mtime } = statOf(tmpl);
      const cached = templateCache.get(app);
      if (cached && cached.path === tmpl.path && cached.size === size && cached.mtime === mtime) {
        return undefined;
      }
      return readDefaultTemplate(app).then(() => undefined);
    },
    isBoilerplateBlob: (sha) => isCachedDefaultTemplateSha(app, sha),
  };
}
