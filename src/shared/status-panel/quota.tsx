import { useEffect, useId, useRef, useState } from "react";
import {
  STATUS_CARD,
  publishQuotaExhaustedCopy,
  publishQuotaStripCopy,
  publishQuotaTone,
  type PublishQuotaExhaustedCopy,
  type PublishQuotaStripCopy,
  type PublishQuotaTone,
} from "../review-flow";
import type { Band } from "./bands";
import { ChevronIcon } from "./icons";
import { useSay } from "./say";
import { cx } from "./shared";
import { safeTipHref, type TipContent, type Tips } from "./tips";
import type { PanelHost, StatusPublishQuota } from "./types";

const COPY_RESET_MS = 2_000;
const FALLBACK_ORIGIN = "https://specgit.com";
const FALLBACK_UPGRADE_HREF = "/subscribe?tier=pro&interval=monthly&from=publish_limit";

function QuotaLink({
  href,
  label,
  className,
  host,
  onClick,
}: {
  href: string;
  label: string;
  className: string;
  host: PanelHost;
  onClick?: () => void;
}) {
  const say = useSay();
  const safe = safeTipHref(href);
  if (!safe) return null;
  const external = !safe.startsWith("/");
  return (
    <a
      className={className}
      href={safe}
      {...(external && !host.openUrl ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      onClick={(event) => {
        onClick?.();
        if (host.openUrl) {
          event.preventDefault();
          host.openUrl(safe);
        }
      }}
    >
      {say(label)}
    </a>
  );
}

function fullCopyHref(quota: StatusPublishQuota): string {
  const safe = safeTipHref(quota.copyHref ?? quota.upgradeHref) ?? FALLBACK_UPGRADE_HREF;
  if (safe.startsWith("/")) {
    const origin =
      typeof window !== "undefined" &&
      window.location?.origin &&
      /^https?:\/\/[^/\s]+/i.test(window.location.origin)
        ? window.location.origin.replace(/\/+$/, "")
        : FALLBACK_ORIGIN;
    return `${origin}${safe}`;
  }
  return safe;
}

export const publishQuotaBandShows = (quota: StatusPublishQuota | null | undefined, waitingReviews: number, now: number): boolean =>
  !!quota && publishQuotaTone(quota) === "exhausted" && publishQuotaExhaustedCopy(quota, waitingReviews, now) !== null;

export const publishQuotaBand = (quota: StatusPublishQuota | null | undefined, waitingReviews: number, now: number, host: PanelHost): Band<"quota"> => ({
  key: "quota",
  shown: publishQuotaBandShows(quota, waitingReviews, now),
  draw: (last) => <PublishQuotaBand quota={quota} waitingReviews={waitingReviews} now={now} host={host} last={last} />,
});

export const publishQuotaStripShows = (quota: StatusPublishQuota | null | undefined, now: number): boolean => !!quota && quota.limit !== null && publishQuotaStripCopy(quota, now) !== null;

export function PublishQuotaBand({
  quota,
  waitingReviews,
  now,
  host,
  last = false,
}: {
  quota: StatusPublishQuota | null | undefined;
  waitingReviews: number;
  now: number;
  host: PanelHost;
  last?: boolean;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [expanded, setExpanded] = useState(false);
  const [failures, setFailures] = useState(0);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const shownRef = useRef(false);
  const failedId = useId();
  const say = useSay();

  const tone: PublishQuotaTone | null = quota ? publishQuotaTone(quota) : null;
  const exhausted = tone === "exhausted";
  const onShown = quota?.onExhaustedShown;

  useEffect(() => {
    if (!exhausted) {
      shownRef.current = false;
      return;
    }
    if (shownRef.current) return;
    shownRef.current = true;
    onShown?.();
  }, [exhausted, onShown]);

  useEffect(() => {
    if (copyState !== "failed") return;
    const el = fieldRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(0, el.value.length, "backward");
    el.scrollLeft = 0;
  }, [copyState, failures]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  if (!exhausted || !quota) return null;
  const copy: PublishQuotaExhaustedCopy | null = publishQuotaExhaustedCopy(quota, waitingReviews, now);
  if (!copy) return null;
  const copyUrl = fullCopyHref(quota);

  const copyLink = async () => {
    quota.onUpgradeClick?.("publish_limit_band", "copy_link");
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(copyUrl);
      setCopyState("copied");
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopyState((current) => (current === "copied" ? "idle" : current));
      }, COPY_RESET_MS);
    } catch {
      setCopyState("failed");
      setFailures((n) => n + 1);
    }
  };

  const showFull = expanded || copyState === "failed";
  const compactCount = `${quota.used}/${quota.limit} free publishes used`;
  const renderCta = (collaboratorLabel: string, ownerLabel: string, className: string) =>
    copy.collaborator ? (
      <button type="button" className={cx("sp-btn", className)} onClick={() => void copyLink()}>
        {say(copyState === "copied" ? copy.copiedLabel : collaboratorLabel)}
      </button>
    ) : (
      <QuotaLink
        href={quota.upgradeHref}
        label={ownerLabel}
        className={cx("sp-btn sp-primary", className)}
        host={host}
        onClick={() => quota.onUpgradeClick?.("publish_limit_band", "subscribe")}
      />
    );

  return (
    <div
      className={cx("sp-band sp-quota-band", showFull && "sp-quota-band-expanded", last && "sp-band-last")}
      role="status"
      data-testid="sp-publish-quota-band"
      data-role={copy.collaborator ? "collaborator" : "owner"}
      data-expanded={showFull ? "true" : "false"}
    >
      <div className="sp-quota-band-compact">
        <button type="button" className="sp-quota-band-toggle" aria-expanded={showFull} onClick={() => setExpanded((v) => !v)}>
          <span className="sp-quota-band-compact-label">{say(compactCount)}</span>
          <ChevronIcon />
        </button>
        {renderCta(STATUS_CARD.copyLink, "Upgrade", "sp-quota-band-compact-cta")}
      </div>
      <div className="sp-quota-band-details">
        <div className="sp-quota-band-title">{say(copy.title)}</div>
        <p className="sp-quota-band-body">{say(copy.body)}</p>
        <div className="sp-quota-band-actions">{renderCta(copy.ctaLabel, copy.ctaLabel, "sp-quota-band-cta")}</div>
        {copy.collaborator && copyState === "failed" ? (
          <>
            <p id={failedId} role="status" className="sp-quota-copy-error">
              {say(copy.copyFailedLabel)}
            </p>
            <input ref={fieldRef} readOnly value={copyUrl} aria-labelledby={failedId} className="sp-quota-copy-input" />
          </>
        ) : null}
      </div>
    </div>
  );
}

export function PublishQuotaStrip({
  quota,
  now,
  tips,
  host,
}: {
  quota: StatusPublishQuota | null | undefined;
  now: number;
  tips: Tips;
  host: PanelHost;
}) {
  const say = useSay();
  if (!quota || quota.limit === null) return null;
  const copy: PublishQuotaStripCopy | null = publishQuotaStripCopy(quota, now);
  if (!copy) return null;

  const plansHref = quota.plansHref ?? "/pricing";
  const targetHref = copy.collaborator ? plansHref : quota.upgradeHref;
  const targetAction = copy.collaborator ? "pricing" : "subscribe";
  const safeTarget = safeTipHref(targetHref);
  const tip: TipContent = {
    name: copy.tip.name,
    line: copy.tip.line,
    ...(copy.tip.reason ? { reason: copy.tip.reason } : {}),
    ...(safeTarget
      ? {
          link: {
            label: copy.tip.linkLabel,
            href: safeTarget,
            sameTab: !copy.collaborator,
            onClick: () => quota.onUpgradeClick?.("publish_quota_meter", targetAction),
          },
        }
      : {}),
  };

  return (
    <div
      className={cx("sp-quota-strip", copy.tone === "low" && "sp-quota-strip-low")}
      data-testid="sp-publish-quota-strip"
      data-tone={copy.tone}
    >
      <button
        type="button"
        className="sp-quota-trigger"
        aria-describedby={tips.open?.key === "quota:publish" ? tips.id : undefined}
        {...tips.bind("quota:publish", tip)}
        onClick={(event) => tips.toggle(event.currentTarget, "quota:publish", tip)}
      >
        <span className="sp-quota-count">{say(copy.countLabel)}</span>
        <span className="sp-quota-sep" aria-hidden="true">
          ·
        </span>
        <span className="sp-quota-reset">{say(copy.resetLabel)}</span>
      </button>
      <QuotaLink
        href={targetHref}
        label={copy.linkLabel}
        className="sp-link sp-quota-link"
        host={host}
        onClick={() => quota.onUpgradeClick?.("publish_quota_meter", targetAction)}
      />
    </div>
  );
}
