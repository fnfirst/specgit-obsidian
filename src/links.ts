import { DEFAULT_SERVER, GIT_PROVIDER, isLoopbackHost, normalizeServer } from "./auth/config";
import { noteBranch } from "./auth/note-branch";
import type { DocumentRef } from "./mapping";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseLoopbackHttpServer(server: string | undefined): URL | null {
  if (typeof server !== "string" || hasControlChars(server)) return null;
  const trimmed = server.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname) && parsed.username === "" && parsed.password === "") return parsed;
    return null;
  } catch {
    return null;
  }
}

export function safeExternalUrl(raw: string, server?: string): string | null {
  if (typeof raw !== "string" || hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol === "https:") return url.hostname !== "" ? url.href : null;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) {
    const configured = parseLoopbackHttpServer(server);
    if (configured !== null && url.origin === configured.origin) return url.href;
  }
  return null;
}

export function reconnectUrl(server: string): string {
  return `${server.replace(/\/+$/, "")}/settings/account#obsidian`;
}

export function openExternalUrl(raw: string, server?: string): boolean {
  const safe = safeExternalUrl(raw, server);
  if (safe === null) return false;
  window.open(safe);
  return true;
}

export function openPluginPage(id: string): void {
  window.open(`obsidian://show-plugin?id=${encodeURIComponent(id)}`);
}

export function safeRealtimeUrl(raw: string, server: string): string | null {
  if (typeof raw !== "string" || hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol === "wss:") return url.hostname !== "" ? url.href : null;
  if (url.protocol === "ws:" && isLoopbackHost(url.hostname) && parseLoopbackHttpServer(server) !== null) return url.href;
  return null;
}

export function noteUrl(server: string, doc: DocumentRef): string {
  const [owner = "", repo = ""] = doc.repo.split("/");
  const query = new URLSearchParams({ provider: GIT_PROVIDER, owner, repo, branch: noteBranch(doc.repo), path: doc.path });
  return `${normalizeServer(server)}/doc?${query.toString()}`;
}

export function giveAccessUrl(server: string, repo: string, ownerInstallationId: number | null = null): string {
  if (ownerInstallationId !== null) return `https://github.com/settings/installations/${ownerInstallationId}`;
  return `${normalizeServer(server)}/api/auth/app/install?returnTo=${encodeURIComponent(`/repos/${GIT_PROVIDER}/${repo}`)}`;
}

export function adminBriefUrl(server: string): string {
  return `${normalizeServer(server)}/for-your-admin`;
}

export function serverBaseFromUrl(raw?: string): string {
  if (typeof raw !== "string" || hasControlChars(raw)) return DEFAULT_SERVER;
  const trimmed = raw.trim();
  if (trimmed === "") return DEFAULT_SERVER;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username !== "" || parsed.password !== "") return DEFAULT_SERVER;
    if (parsed.protocol === "https:") return parsed.hostname !== "" ? normalizeServer(parsed.origin) : DEFAULT_SERVER;
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return normalizeServer(parsed.origin);
  } catch {
    return DEFAULT_SERVER;
  }
  return DEFAULT_SERVER;
}

function resolveServerBase(server?: string): string {
  return serverBaseFromUrl(server);
}

function subscribeQuery(ownerLogin?: string, includeObsidianSource = false): string {
  const query = new URLSearchParams({ tier: "pro", interval: "monthly" });
  if (ownerLogin && ownerLogin.trim() !== "") query.set("account", ownerLogin.trim());
  query.set("from", "publish_limit");
  if (includeObsidianSource) query.set("source", "obsidian");
  return query.toString();
}

function safeRelativeSubscribePath(raw: string | undefined, base: string): URL | null {
  if (typeof raw !== "string" || hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\\") || !/^\/subscribe(?:$|\?|#)/.test(trimmed)) return null;
  try {
    const baseUrl = new URL(base);
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.origin !== baseUrl.origin || parsed.pathname !== "/subscribe") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function publishUpgradeUrl(server: string | undefined, ownerLogin?: string, upgradePath?: string): string {
  const base = resolveServerBase(server);
  const parsed = safeRelativeSubscribePath(upgradePath, base);
  if (parsed) {
    parsed.hash = "";
    const owner = ownerLogin?.trim();
    const query = new URLSearchParams();
    query.set("tier", parsed.searchParams.get("tier") || "pro");
    query.set("interval", parsed.searchParams.get("interval") || "monthly");
    const account = parsed.searchParams.get("account") || owner;
    if (account) query.set("account", account);
    query.set("from", parsed.searchParams.get("from") || "publish_limit");
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key === "tier" || key === "interval" || key === "account" || key === "from" || key === "source") continue;
      query.append(key, value);
    }
    query.set("source", "obsidian");
    return `${base}/subscribe?${query.toString()}`;
  }
  return `${base}/subscribe?${subscribeQuery(ownerLogin, true)}`;
}

export function publishCopyUrl(server: string | undefined, ownerLogin?: string): string {
  const base = resolveServerBase(server);
  return `${base}/subscribe?${subscribeQuery(ownerLogin, false)}`;
}

export function plansPageUrl(server: string | undefined): string {
  return `${resolveServerBase(server)}/pricing`;
}

const BILLING_HASHES = new Set(["", "#seats", "#free-repo"]);

export function safeRelativeBillingPath(raw: string | undefined): string | null {
  if (typeof raw !== "string" || hasControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\\") || !/^\/settings\/billing(?:$|\?|#)/.test(trimmed)) return null;
  try {
    const baseUrl = new URL(DEFAULT_SERVER);
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.origin !== baseUrl.origin || parsed.pathname !== "/settings/billing") return null;
    if (!BILLING_HASHES.has(parsed.hash)) return null;
    const account = parsed.searchParams.get("account")?.trim();
    const query = account && !hasControlChars(account) ? `?account=${encodeURIComponent(account)}` : "";
    return `/settings/billing${query}${parsed.hash}`;
  } catch {
    return null;
  }
}

const ONE_PRESS_MS = 1_000;

export function onceAtATime(open: (url: string) => void, now: () => number = Date.now): (url: string) => void {
  let last = Number.NEGATIVE_INFINITY;
  return (url) => {
    if (now() - last < ONE_PRESS_MS) return;
    last = now();
    open(url);
  };
}
