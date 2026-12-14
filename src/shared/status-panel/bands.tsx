import { Fragment, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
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

const surfaceOf = (host: PanelHost) => (host.noun === "note" ? "obsidian" : "editor");

export const githubStatusShows = (status: GithubStatusSnapshot | null | undefined, host: PanelHost): status is GithubStatusSnapshot =>
  !!status && !!githubStatusHeadline(status, surfaceOf(host)) && githubStatusTone(status) !== "none";

export interface Band<K extends string = string> {
  key: K;
  shown: boolean;
  draw: (last: boolean) => ReactNode;
}

export function bandsInOrder<K extends string>(list: ReadonlyArray<Band<K>>, followed: boolean): { any: boolean; nodes: ReactNode[] } {
  const shown = list.filter((band) => band.shown);
  const last = followed ? null : (shown.at(-1)?.key ?? null);
  return { any: shown.length > 0, nodes: shown.map((band) => <Fragment key={band.key}>{band.draw(band.key === last)}</Fragment>) };
}

function GithubStatusBand({ status, host, last = false }: { status: GithubStatusSnapshot; host: PanelHost; last?: boolean }) {
  const headline = githubStatusHeadline(status, surfaceOf(host));
  const tone = githubStatusTone(status);
  const href = safeTipHref(status.statusUrl) ?? GITHUB_STATUS_PAGE_URL;
  return (
    <div className={cx("sp-band", "sp-github-status", `sp-github-status-${tone}`, last && "sp-band-last")} role="status" aria-live="polite" data-testid="sp-github-status" data-tone={tone}>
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

export const githubBand = (model: StatusPanelModel, host: PanelHost): Band<"github"> => {
  const status = githubStatusShows(model.githubStatus, host) ? model.githubStatus : null;
  return { key: "github", shown: status !== null, draw: (last) => (status ? <GithubStatusBand status={status} host={host} last={last} /> : null) };
};

export const copyingBand = (model: StatusPanelModel, host: PanelHost): Band<"copying"> => {
  const copying = model.copying ?? null;
  return {
    key: "copying",
    shown: copying !== null,
    draw: (last) =>
      copying ? (
        <div className={cx("sp-band sp-hydrating", last && "sp-band-last")} role="status" aria-live="polite" data-testid="sp-hydrating">
          {statusCopying(copying.done, copying.total, host.noun)}
        </div>
      ) : null,
  };
};

export function Skeleton({ model, host }: { model: StatusPanelModel; host: PanelHost }) {
  const bands = bandsInOrder<"github" | "copying">([githubBand(model, host), copyingBand(model, host)], false);
  return (
    <div className="sp-root" aria-busy="true" data-testid="sp-panel">
      <div className={cx("sp-list", bands.any && "sp-list-before-band")}>
        <SkeletonRows />
      </div>
      {bands.nodes}
    </div>
  );
}
