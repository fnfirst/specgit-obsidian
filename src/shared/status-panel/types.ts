import type { ActiveOperation, GithubStatusSnapshot, PublishQuota, StatusChipKey, StatusDraftEnd, StatusGroupMenuItem, StatusListScope, StatusNoun, StatusPillState, StatusRowButton, StatusRowMenuItem, StatusRunning } from "../review-flow";

export type { ActiveOperation, GithubStatusSnapshot, PublishQuota, StatusChipKey, StatusDraftEnd, StatusGroupMenuItem, StatusListScope, StatusNoun, StatusPillState, StatusRowButton, StatusRowMenuItem, StatusRunning };

export type Lane = "approve" | "publish" | "drafts" | "others" | "none";

export type CheckKind = "submit" | "approve" | "publish";

export interface StatusPerson {
  login: string;
  name?: string;
  avatarUrl?: string;
  agent?: boolean;
  onBehalfOfAvatar?: string | null;
}

export interface StatusReviewNote {
  login: string;
  body: string;
}

export interface StatusPeople {
  people: readonly (string | StatusPerson)[];
  askAgain?: readonly string[];
  askAgainPending?: true;
  asksYou?: boolean;
  unassignedReview?: boolean;
}

export interface StatusDoc extends StatusPeople {
  deletedHere?: boolean;
  kind: "doc";
  id: string;
  name: string;
  renamedFrom?: string;
  movedFrom?: string;
  renamedTo?: { id: string; name: string };
  state?: StatusPillState;
  when?: string;
  here?: readonly (string | StatusPerson)[];
  lane?: Lane;
  changed?: number;
  reason?: string;
  teammate?: boolean;
  check?: CheckKind;
  hasChanges?: boolean;
  button?: StatusRowButton;
  hasReview?: boolean;
  noStopReview?: boolean;
  noDiscard?: boolean;
  draft?: boolean;
  bringIn?: boolean;
  bringListed?: boolean;
  propose?: string;
  tipPeople?: readonly string[];
  folder?: string;
  views?: readonly ("github" | "difference")[];
  openComments?: number;
  autoPublish?: boolean;
  approved?: boolean;
}

export interface StatusGroupMember {
  id: string;
  name: string;
  deletedHere?: boolean;
  bringIn?: boolean;
  bringListed?: boolean;
  noTakeOut?: boolean;
  notInVault?: boolean;
  reason?: string;
}

export interface StatusGroup extends StatusPeople {
  kind: "group";
  id: string;
  number?: number;
  name: string;
  members: readonly StatusGroupMember[];
  state: StatusPillState;
  when?: string;
  reason?: string;
  teammate?: boolean;
  check?: CheckKind;
  hasChanges?: boolean;
  button?: StatusRowButton;
  settle?: true;
  checking?: true;
  tipPeople?: readonly string[];
  editing?: boolean;
  here?: readonly (string | StatusPerson)[];
  lane?: Lane;
  changed?: number;
  hasReview?: boolean;
  draft?: boolean;
  openComments?: number;
  autoPublish?: boolean;
  approved?: boolean;
  ending?: boolean;
}

export type StatusItem = StatusDoc | StatusGroup;

export interface StatusReviewer {
  login: string;
  avatarUrl?: string;
  mark?: "approved" | "changes";
}

export type PluginLiveAction = "connect" | "disconnect" | "work-offline" | "resume-sync";

export interface PluginHint {
  state: "local" | "connecting" | "live";
  onClose: () => void;
}

export interface StatusPinned extends StatusPeople {
  noun?: StatusNoun;
  hereSaidAbove?: boolean;
  id: string;
  name: string;
  state: StatusPillState;
  when?: string;
  changed?: number;
  here?: readonly (string | StatusPerson)[];
  check?: CheckKind;
  lane?: Lane;
  hasChanges?: boolean;
  showChanges: boolean;
  showHistory?: boolean;
  reviewers?: readonly StatusReviewer[];
  step?: "choose" | "resolve" | "save-now" | "resume-sync" | "rename" | "bring-in";
  tipPeople?: readonly string[];
  note?: string;
  warning?: string;
  checksLine?: string;
  site?: { state: "building" | "ready" | "failed"; label: string; link: string | null; url: string | null; tip: string };
  groupId?: string;
  group?: { name: string; files: number };
  hasReview?: boolean;
  draft?: boolean;
  reviewMenu?: boolean;
  teammate?: boolean;
  nothingToSend?: boolean;
  offerDiscard?: boolean;
  noDiscard?: boolean;
  publishable?: boolean;
  needsApproval?: "publish" | "arm" | "wait";
  approvalNote?: "admin" | "room";
  canApprove?: boolean;
  viewerRequestedChanges?: boolean;
  answered?: boolean;
  changesRequestedNotes?: readonly StatusReviewNote[];
  propose?: string;
  menu?: readonly PinnedMenuItem[];
  reason?: string;
  views?: readonly ("github" | "difference")[];
  hideChanges?: boolean;
  approveInSpecgit?: boolean;
  local?: boolean;
  fixBelow?: boolean;
  openComments?: number;
  autoPublish?: boolean;
  approved?: boolean;
  leftOut?: { pill: string; line: string; add: string; trash: string };
  remoteDeleted?: { line: string; keepCopy: string; moveToTrash: string; offlineAllowed?: boolean };
  plugin?: { connected: boolean; joining?: boolean; people?: number; action?: PluginLiveAction; hint?: PluginHint };
}

export type StatusTarget = string;

export interface StatusDoing {
  target: StatusTarget;
  words: string;
}

export type PinnedMenuItem = "open-in-specgit" | "copy-link" | "discard" | "view-on-github";

export interface StatusFold {
  id: "not-here" | "newer" | "deleted" | "offered";
  count: number;
  progress?: { done: number; total: number };
  items?: readonly StatusFoldItem[];
}

export interface StatusFoldItem {
  id: string;
  name: string;
  folder?: string;
}

export type RowAction = StatusRowMenuItem | StatusRowButton;
export type GroupAction = StatusGroupMenuItem | "choose" | "catch-up" | "open-web";
export type PinnedAction = "add-reviewer" | "catch-up" | "ask-changes" | "choose" | "connect-live" | "disconnect" | "open-in-specgit" | "copy-link" | "discard" | "view-on-github" | "propose" | "move-to-trash" | "keep-copy" | "bring-in";

export type PanelAction =
  | { type: "row"; id: string; action: RowAction }
  | { type: "group"; id: string; action: GroupAction; settle?: true }
  | { type: "pinned"; action: PinnedAction }
  | { type: "fold"; id: StatusFold["id"] }
  | { type: "show-changes"; on: boolean }
  | { type: "submit"; ids: readonly string[]; reviewers: readonly string[]; notAgain?: readonly string[] }
  | { type: "approve"; ids: readonly string[] }
  | { type: "publish"; ids: readonly string[] }
  | { type: "discard"; ids: readonly string[]; hasExcludedOpen?: boolean }
  | { type: "take-out"; group: string; id: string }
  | { type: "group-together"; ids: readonly string[] }
  | { type: "add-to-group"; ids: readonly string[]; group: string | null }
  | { type: "rename-group"; id: string; name: string }
  | { type: "add-reviewer"; ids: readonly string[] }
  | { type: "remove-reviewer"; login: string }
  | { type: "fold-item"; fold: "newer" | "not-here"; id: string; action: "open" | "see-github" | "bring-in" }
  | { type: "retry" };

export type ActionAnswer = { groupId?: string; stayed?: true } | void;

export interface StatusNotice {
  done: number;
  did: "published" | "submitted" | "approved";
  needs: number;
  ids?: readonly string[];
}

export interface PanelStart {
  menu?: string;
  chip?: StatusChipKey;
  tip?: string;
  askSeparate?: boolean;
  step?: "submit";
  holdNotice?: boolean;
  openGroups?: readonly string[];
  scroll?: number;
  flash?: readonly string[];
}

export interface StatusPublishQuota extends PublishQuota {
  upgradeHref: string;
  plansHref?: string;
  copyHref?: string;
  waitingReviews?: number;
  onUpgradeClick?: (placement: "publish_quota_meter" | "publish_limit_band", action: "subscribe" | "pricing" | "copy_link") => void;
  onExhaustedShown?: () => void;
}

export interface StatusPanelModel {
  loading?: boolean;
  loadFailed?: boolean;
  unreachable?: boolean;
  offline?: boolean;
  offlineReadOnly?: boolean;
  offlineSaidAbove?: boolean;
  accessLost?: string;
  githubLost?: { reconnect: () => void };
  rateLimited?: string | null;
  busy?: boolean;
  doing?: StatusDoing;
  operations?: readonly ActiveOperation[];
  failed?: boolean;
  copying?: { done: number; total: number };
  countsIncomplete?: boolean;
  discardDrafts?: boolean;
  groupsOff?: boolean;
  cardOnly?: boolean;
  grouping?: {
    reason: string;
    retry?: boolean;
    link?: { label: string; href: string };
  };
  readOnly?: boolean;
  chip?: StatusChipKey;
  hideChips?: boolean;
  scope?: StatusListScope | null;
  pinned?: StatusPinned | null;
  items: readonly StatusItem[];
  folds?: readonly StatusFold[];
  foldsAboveTeammates?: boolean;
  checked: readonly string[];
  reviewers?: readonly StatusReviewer[];
  notice?: StatusNotice | null;
  githubStatus?: GithubStatusSnapshot | null;
  publishQuota?: StatusPublishQuota | null;
  start?: PanelStart;
  onChecked?: (ids: readonly string[]) => void;
  onAction: (action: PanelAction) => ActionAnswer | Promise<ActionAnswer>;
}

export interface PanelMenuItem {
  key?: string;
  label: string;
  verbatim?: string;
  reason?: true;
  danger?: boolean;
  caution?: boolean;
  disabled?: boolean;
  run: () => void;
}

export interface PanelMenuHandle {
  update: (items: readonly PanelMenuItem[]) => void;
  close: () => void;
}

export interface ConfirmQuestion {
  title: string;
  body?: string;
  choices: readonly { id: string; label: string; primary?: boolean }[];
}

export interface PanelHost {
  noun: StatusNoun;
  touch?: boolean;
  changesAsModal?: boolean;
  draftEnd?: StatusDraftEnd;
  openMenu?: (items: readonly PanelMenuItem[], anchor: HTMLElement, onClose?: () => void) => PanelMenuHandle | void;
  confirm?: (question: ConfirmQuestion, signal?: AbortSignal) => Promise<string>;
  openUrl?: (url: string) => void;
  offeredFold?: (drawn: boolean) => void;
  stepActive?: (active: boolean) => void;
  openHistory?: () => void;
  prefetchHistory?: () => void;
}
