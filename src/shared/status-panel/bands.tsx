import { useEffect, useLayoutEffect, useState } from "react";
import { GITHUB_STATUS_COPY, GITHUB_STATUS_PAGE_URL, STATUS_SLOW, githubStatusHeadline, statusCopying, githubStatusTone, type GithubStatusSnapshot } from "../review-flow";
import { cx } from "./shared";
import { safeTipHref } from "./tips";
import type { PanelHost, StatusPanelModel } from "./types";

export function useCoarse(): boolean {
  const [coarse, setCoarse] = useState(false);
  useLayoutEffect(() => {
    const query = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(pointer: coarse)") : null;
    if (!query) return;
    const update = () => setCoarse(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return coarse;
}

export const SLOW_LOOK_MS = 8_000;

export function SkeletonRows() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_LOOK_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <>
      {[0, 1, 2, 3].map((n) => (
        <div key={n} className="sp-skeleton" />
      ))}
      {slow ? (
        <p className="sp-state" role="status" data-testid="sp-slow">
          {STATUS_SLOW}
        </p>
      ) : null}
    </>
  );
}

export function GithubStatusBand({ status, host }: { status: GithubStatusSnapshot | null | undefined; host: PanelHost }) {
  const surface = host.noun === "note" ? "obsidian" : "editor";
  const headline = githubStatusHeadline(status, surface);
  const tone = githubStatusTone(status);
  if (!status || !headline || tone === "none") return null;
  const href = safeTipHref(status.statusUrl) ?? GITHUB_STATUS_PAGE_URL;
  return (
    <div className={cx("sp-band", "sp-github-status", `sp-github-status-${tone}`)} role="status" aria-live="polite" data-testid="sp-github-status" data-tone={tone}>
      <span className="sp-github-status-text">{headline}</span>
      <a
        className="sp-github-status-link"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={
          host.openUrl
            ? (event) => {
                event.preventDefault();
                host.openUrl?.(href);
              }
            : undefined
        }
      >
        {GITHUB_STATUS_COPY.statusLinkLabel}
      </a>
    </div>
  );
}

export function Skeleton({ model, host }: { model: StatusPanelModel; host: PanelHost }) {
  return (
    <div className="sp-root" aria-busy="true" data-testid="sp-panel">
      <GithubStatusBand status={model.githubStatus} host={host} />
      {model.copying ? (
        <div className="sp-band sp-hydrating" role="status" aria-live="polite" data-testid="sp-hydrating">
          {statusCopying(model.copying.done, model.copying.total, host.noun)}
        </div>
      ) : null}
      <div className="sp-list">
        <SkeletonRows />
      </div>
    </div>
  );
}
