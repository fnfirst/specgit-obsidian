export type PreviewInputState = "pending" | "success" | "failure";

export interface PreviewCommitInput {
  sha: string;
  deployments: readonly {
    environment: string;
    state: PreviewInputState | "inactive";
    url: string | null;
    logUrl: string | null;
    createdAt: string;
  }[];
  statuses: readonly { context: string; state: PreviewInputState; url: string | null }[];
  checks: readonly { name: string; state: PreviewInputState; url: string | null }[];
}

export interface PreviewPrInput {
  number: number;
  state: "open" | "closed" | "merged";
  head: PreviewCommitInput;
  merge: PreviewCommitInput | null;
}

export type SitePreviewState = "building" | "ready" | "failed";

export interface SitePreview {
  phase: "preview" | "live";
  state: SitePreviewState;
  url: string | null;
}

const MATCH = /deploy|preview/i;

const WEB_ADDRESS = /^https?:\/\/[^\s/?#\\@]+(?:[/?#]\S*)?$/i;

export function sitePreviewUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  return WEB_ADDRESS.test(raw) ? raw : null;
}

interface Candidate {
  state: PreviewInputState;
  url: string | null;
  logUrl: string | null;
}

export function pickCommitPreview(
  commit: PreviewCommitInput,
): { state: SitePreviewState; url: string | null } | null {
  const deployments: Candidate[] = commit.deployments
    .filter((d): d is typeof d & { state: PreviewInputState } => d.state !== "inactive")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((d) => ({ state: d.state, url: sitePreviewUrl(d.url), logUrl: sitePreviewUrl(d.logUrl) }));
  const statuses: Candidate[] = commit.statuses
    .filter((s) => MATCH.test(s.context))
    .map((s) => ({ state: s.state, url: sitePreviewUrl(s.url), logUrl: sitePreviewUrl(s.url) }));
  const checks: Candidate[] = commit.checks
    .filter((c) => MATCH.test(c.name))
    .map((c) => ({ state: c.state, url: null, logUrl: sitePreviewUrl(c.url) }));
  const all = [...deployments, ...statuses, ...checks];
  if (all.length === 0) return null;

  const readyDeployment = deployments.find((d) => d.state === "success" && d.url);
  if (readyDeployment) return { state: "ready", url: readyDeployment.url };
  const readyStatus = statuses.find((s) => s.state === "success" && s.url);
  if (readyStatus) return { state: "ready", url: readyStatus.url };
  if (all.some((c) => c.state === "pending")) return { state: "building", url: null };
  const failed = all.find((c) => c.state === "failure");
  if (failed) return { state: "failed", url: failed.logUrl };
  return null;
}

export function sitePreviewOf(pr: PreviewPrInput): SitePreview | null {
  if (pr.state === "closed") return null;
  const picked =
    pr.state === "open" ? pickCommitPreview(pr.head) : pr.merge ? pickCommitPreview(pr.merge) : null;
  if (!picked) return null;
  return { phase: pr.state === "open" ? "preview" : "live", state: picked.state, url: picked.url };
}

export function pickBranchLive(commits: readonly PreviewCommitInput[]): SitePreview | null {
  const newest = commits[0] ? pickCommitPreview(commits[0]) : null;
  if (newest?.state === "building") return { phase: "live", state: "building", url: null };
  if (newest?.state === "failed") return { phase: "live", state: "failed", url: newest.url };
  for (const commit of commits) {
    const picked = pickCommitPreview(commit);
    if (picked?.state === "ready") return { phase: "live", state: "ready", url: picked.url };
  }
  return null;
}

export const SITE_PREVIEW_WORDS = {
  building: "Building preview",
  ready: "Preview ready",
  failed: "Preview failed",
  open: "Open preview",
  why: "See why",
  liveBuilding: "Updating your site",
  liveReady: "Live on your site",
  liveFailed: "Site update failed",
  viewOnSite: "View on site",
  tipBuilding: "Your site's host is building a preview of this review.",
  tipReady: "Opens the preview your site's host built for this review, in a new tab.",
  tipFailed: "Your site's host could not build a preview of this review.",
  tipLiveBuilding: "Your site's host is publishing this change.",
  tipLiveReady: "Opens your published site in a new tab.",
  tipLiveFailed: "Your site's host could not publish this change.",
} as const;

export function sitePreviewLine(preview: SitePreview): { label: string; link: string | null; tip: string } {
  const W = SITE_PREVIEW_WORDS;
  const why = preview.url ? W.why : null;
  if (preview.phase === "preview") {
    if (preview.state === "building") return { label: W.building, link: null, tip: W.tipBuilding };
    if (preview.state === "ready") return { label: W.ready, link: W.open, tip: W.tipReady };
    return { label: W.failed, link: why, tip: W.tipFailed };
  }
  if (preview.state === "building") return { label: W.liveBuilding, link: null, tip: W.tipLiveBuilding };
  if (preview.state === "ready") return { label: W.liveReady, link: W.viewOnSite, tip: W.tipLiveReady };
  return { label: W.liveFailed, link: why, tip: W.tipLiveFailed };
}

export const BUILDING_POLL_MS = 15_000;
export const SETTLED_POLL_MS = 60_000;

export function sitePreviewDelay(held: SitePreview | null, merged: boolean): number | null {
  if (!held) return BUILDING_POLL_MS;
  if (held.phase === "live" && held.state === "ready") return null;
  if (held.state === "building") return BUILDING_POLL_MS;
  return merged && held.phase === "preview" ? BUILDING_POLL_MS : SETTLED_POLL_MS;
}

export function sitePreviewSite(preview: SitePreview): {
  state: SitePreviewState;
  label: string;
  link: string | null;
  url: string | null;
  tip: string;
} {
  return { state: preview.state, ...sitePreviewLine(preview), url: preview.url };
}
