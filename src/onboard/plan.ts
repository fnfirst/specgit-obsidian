import { isVaultTarget } from "../mapping";
import { ignoredBy } from "./ignore";
import {
  VAULT_FILE_MAX_BYTES,
  VAULT_PACK_MAX_BYTES,
  VAULT_PACK_MAX_FILES,
  VAULT_PACK_MAX_META_BYTES,
  VAULT_PART_MAX_BYTES,
  VAULT_PART_MAX_FILES,
} from "../shared/review-flow";

export function safeRepoName(typed: string): string | null {
  const name = typed.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 100);
  return name === "" || name === "." || name === ".." ? null : name;
}

export function cleanFolder(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

export function suggestedRepoName(vaultName: string, folder = ""): string {
  const scope = cleanFolder(folder);
  if (scope !== "") {
    const leaf = scope.split("/").pop() ?? "";
    const byLeaf = safeRepoName(leaf);
    if (byLeaf !== null) return byLeaf;
    const byFolder = safeRepoName(scope);
    if (byFolder !== null) return byFolder;
  }
  return safeRepoName(vaultName) ?? "";
}

export function stripFolderPrefix(rawPath: string, folder: string): string | null {
  const normalizedPath = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalizedPath === "") return null;
  const scope = cleanFolder(folder);
  if (scope === "") return normalizedPath;
  if (!isVaultTarget(scope)) return null;
  const prefix = `${scope}/`;
  if (!normalizedPath.startsWith(prefix)) return null;
  const stripped = normalizedPath.slice(prefix.length);
  return stripped === "" ? null : stripped;
}

const NOT_SENT = new Set(["thumbs.db", "desktop.ini", ".ds_store"]);

export const ONBOARD_CONFIG_FILES: ReadonlySet<string> = new Set([
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "core-plugins.json",
  "community-plugins.json",
]);

function planRule(path: string, configDir: string, includeConfig = true): boolean {
  if (includeConfig) {
    const config = `${configDir}/`;
    if (path.startsWith(config)) {
      const rest = path.slice(config.length);
      if (rest.startsWith("themes/") || rest.startsWith("snippets/")) return true;
      return ONBOARD_CONFIG_FILES.has(rest);
    }
  }
  if (path === ".gitignore") return true;
  if (path.startsWith(".")) return false;
  if (!includeConfig && path.includes("/.")) return false;
  return !NOT_SENT.has((path.split("/").pop() ?? "").toLowerCase());
}

export function gitignoreText(configDir: string): string {
  return [
    "# Written by specgit when this vault was put on GitHub.",
    "# Obsidian's window layout, which changes on every device",
    `${configDir}/workspace.json`,
    `${configDir}/workspace-mobile.json`,
    "# Community plugins: Obsidian installs them again from community-plugins.json,",
    "# and their settings can hold passwords and keys",
    `${configDir}/plugins/`,
    "# Obsidian's trash",
    ".trash/",
    "# Files your computer makes",
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
    "",
  ].join("\n");
}

function folderGitignoreText(): string {
  return [
    "# Written by specgit when this folder was put on GitHub.",
    "# Files your computer makes",
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
    "",
  ].join("\n");
}

export function sendAs(path: string, bytes: Uint8Array, configDir: string, includeConfig = true): "text" | "base64" {
  const inConfig = includeConfig && path.startsWith(`${configDir}/`);
  const written = /\.(md|canvas|base)$/.test(path) || (inConfig && /\.(json|css)$/.test(path)) || path === ".gitignore";
  if (!written) return "base64";
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return "text";
  } catch {
    return "base64";
  }
}

const UTF8 = new TextEncoder();
const PACK_META_ENVELOPE_BYTES = 512;
const PACK_META_ENTRY_OVERHEAD_BYTES = 96;

const estimatePackEntryMetaBytes = (path: string): number => UTF8.encode(JSON.stringify(path)).byteLength + PACK_META_ENTRY_OVERHEAD_BYTES;

function chunkParts<T extends { path: string }>(
  files: readonly T[],
  costOf: (file: T) => number,
  maxFiles: number,
  maxBudget: number,
  maxMetaBytes?: number,
): string[][] {
  const parts: string[][] = [];
  let part: string[] = [];
  let budget = 0;
  let metaBytes = PACK_META_ENVELOPE_BYTES;
  for (const file of files) {
    const cost = costOf(file);
    const entryMeta = maxMetaBytes === undefined ? 0 : estimatePackEntryMetaBytes(file.path);
    const overMeta = maxMetaBytes !== undefined && metaBytes + entryMeta > maxMetaBytes;
    if (part.length > 0 && (part.length + 1 > maxFiles || budget + cost > maxBudget || overMeta)) {
      parts.push(part);
      part = [];
      budget = 0;
      metaBytes = PACK_META_ENVELOPE_BYTES;
    }
    part.push(file.path);
    budget += cost;
    metaBytes += entryMeta;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

export function packParts(files: ReadonlyArray<{ path: string; weight: number }>): string[][] {
  return chunkParts(files, (file) => file.weight, VAULT_PART_MAX_FILES, VAULT_PART_MAX_BYTES);
}

export function packBinaryParts(files: ReadonlyArray<{ path: string; size: number }>): string[][] {
  return chunkParts(files, (file) => file.size, VAULT_PACK_MAX_FILES, VAULT_PACK_MAX_BYTES, VAULT_PACK_MAX_META_BYTES);
}

export interface VaultPlan {
  files: Array<{ path: string; size: number }>;
  tooLarge: string[];
  ignored: number;
  notes: number;
  others: number;
  othersAndNotesBytes: number;
  totalBytes: number;
  gitignore: string;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function planVault(
  listed: ReadonlyArray<{ path: string; size: number }>,
  config: ReadonlyArray<{ path: string; size: number }>,
  configDir: string,
  ownGitignore: string | null,
  folder = "",
): VaultPlan {
  const scope = cleanFolder(folder);
  const isFolder = scope !== "";
  const gitignore = ownGitignore ?? (isFolder ? folderGitignoreText() : gitignoreText(configDir));
  const isIgnored = ownGitignore === null ? null : ignoredBy(ownGitignore);
  const files: VaultPlan["files"] = [];
  const tooLarge: string[] = [];
  const seen = new Set<string>();
  let ignored = 0;
  let notes = 0;
  let others = 0;
  let othersAndNotesBytes = 0;
  const keep = (repoPath: string, size: number, counted: boolean): void => {
    if (repoPath === ".gitignore" || !planRule(repoPath, configDir, !isFolder)) return;
    if (seen.has(repoPath)) return;
    if (counted && isIgnored?.(repoPath)) {
      ignored++;
      return;
    }
    if (size > VAULT_FILE_MAX_BYTES) return void tooLarge.push(repoPath);
    seen.add(repoPath);
    files.push({ path: repoPath, size });
    if (!counted) return;
    othersAndNotesBytes += size;
    if (repoPath.endsWith(".md")) notes++;
    else others++;
  };
  for (const file of listed) {
    const repoPath = stripFolderPrefix(file.path, scope);
    if (repoPath === null) continue;
    keep(repoPath, file.size, true);
  }
  if (!isFolder) {
    for (const file of config) {
      const repoPath = stripFolderPrefix(file.path, "");
      if (repoPath === null) continue;
      keep(repoPath, file.size, false);
    }
  }
  files.push({ path: ".gitignore", size: new TextEncoder().encode(gitignore).length });
  files.sort((a, b) => byCodePoint(a.path, b.path));
  tooLarge.sort(byCodePoint);
  return { files, tooLarge, ignored, notes, others, othersAndNotesBytes, totalBytes: files.reduce((sum, file) => sum + file.size, 0), gitignore };
}
