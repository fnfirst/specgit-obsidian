import { useEffect, useId, useRef, useState } from "react";
import {
  publishQuotaExhaustedCopy,
  publishQuotaStripCopy,
  publishQuotaTone,
  type PublishQuotaExhaustedCopy,
  type PublishQuotaStripCopy,
  type PublishQuotaTone,
} from "../review-flow";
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
      {label}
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

export function PublishQuotaBand({
  quota,
  waitingReviews,
  now,
  host,
}: {
  quota: StatusPublishQuota | null | undefined;
  waitingReviews: number;
  now: number;
  host: PanelHost;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [failures, setFailures] = useState(0);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const shownRef = useRef(false);
  const failedId = useId();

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

  return (
    <div
      className="sp-band sp-quota-band"
      role="status"
      data-testid="sp-publish-quota-band"
      data-role={copy.collaborator ? "collaborator" : "owner"}
    >
      <div className="sp-quota-band-title">{copy.title}</div>
      <p className="sp-quota-band-body">{copy.body}</p>
      <div className="sp-quota-band-actions">
        {copy.collaborator ? (
          <button type="button" className="sp-btn sp-quota-band-cta" onClick={() => void copyLink()}>
            {copyState === "copied" ? copy.copiedLabel : copy.ctaLabel}
          </button>
        ) : (
          <QuotaLink
            href={quota.upgradeHref}
            label={copy.ctaLabel}
            className="sp-btn sp-primary sp-quota-band-cta"
            host={host}
            onClick={() => quota.onUpgradeClick?.("publish_limit_band", "subscribe")}
          />
        )}
      </div>
      {copy.collaborator && copyState === "failed" ? (
        <>
          <p id={failedId} role="status" className="sp-quota-copy-error">
            {copy.copyFailedLabel}
          </p>
          <input ref={fieldRef} readOnly value={copyUrl} aria-labelledby={failedId} className="sp-quota-copy-input" />
        </>
      ) : null}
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
        <span className="sp-quota-count">{copy.countLabel}</span>
        <span className="sp-quota-sep" aria-hidden="true">
          ·
        </span>
        <span className="sp-quota-reset">{copy.resetLabel}</span>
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
