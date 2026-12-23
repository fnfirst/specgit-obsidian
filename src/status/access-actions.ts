import { adminBriefUrl, giveAccessUrl, openExternalUrl } from "../links";
import { isOwnAccount } from "../pick/repo-list";
import type { ChangesActions } from "./not-installed";

export function accessActions(deps: { server: () => string; viewerLogin: () => string }, repo: () => string): Pick<ChangesActions, "giveAccess" | "ownAccount" | "openAdminBrief"> {
  return {
    giveAccess: () => void openExternalUrl(giveAccessUrl(deps.server(), repo()), deps.server()),
    ownAccount: () => isOwnAccount(repo().split("/")[0] ?? "", deps.viewerLogin()),
    openAdminBrief: () => void openExternalUrl(adminBriefUrl(deps.server()), deps.server()),
  };
}
