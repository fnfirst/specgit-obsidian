import { publishQuotaRemaining, type PublishQuota } from "../shared/review-flow";
import type { StatusPublishQuota } from "../shared/status-panel";
import { plansPageUrl, publishCopyUrl, publishUpgradeUrl, serverBaseFromUrl } from "../links";

export function publishQuotaSignature(quota: PublishQuota | null | undefined): string {
  if (!quota) return "";
  return [
    quota.limit === null ? "null" : String(quota.limit),
    String(quota.used),
    quota.period ?? "",
    quota.resetAt === undefined ? "" : String(quota.resetAt),
    quota.ownerLogin ?? "",
    quota.ownerKind ?? "",
    quota.canManageBilling === undefined ? "" : quota.canManageBilling ? "1" : "0",
  ].join("\0");
}

export function statusPublishQuotaOf(input: {
  readOnly: boolean;
  publishQuota?: PublishQuota | null;
  serverUrl?: string;
  plansUrl: string;
  onUpgradeOpened?: () => void;
}): StatusPublishQuota | undefined {
  if (input.readOnly || !input.publishQuota || publishQuotaRemaining(input.publishQuota) === null) return undefined;
  const base = input.serverUrl?.trim() ? input.serverUrl : serverBaseFromUrl(input.plansUrl);
  return {
    ...input.publishQuota,
    upgradeHref: publishUpgradeUrl(base, input.publishQuota.ownerLogin),
    copyHref: publishCopyUrl(base, input.publishQuota.ownerLogin),
    plansHref: plansPageUrl(base),
    ...(input.onUpgradeOpened
      ? {
          onUpgradeClick: (_placement, action) => {
            if (action === "subscribe") input.onUpgradeOpened?.();
          },
        }
      : {}),
  };
}
