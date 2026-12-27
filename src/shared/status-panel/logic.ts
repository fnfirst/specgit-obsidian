import type { Lane, CheckKind, StatusChipKey, StatusDoc, StatusFold, StatusGroup, StatusItem, StatusPanelModel, StatusPerson, StatusPinned } from "./types";

export const DRAW_LIMIT = 20;
export const SHOW_MORE_STEP = 50;
export const ASK_ABOVE = 5;

export const LANES: readonly Exclude<Lane, "none">[] = ["approve", "publish", "drafts", "others"];

const KIND_OF_LANE: Partial<Record<Lane, CheckKind>> = { approve: "approve", publish: "publish", drafts: "submit" };
const LANE_OF_KIND: Record<CheckKind, Lane> = { approve: "approve", publish: "publish", submit: "drafts" };

export const loginsOf = (people: readonly (string | StatusPerson)[] | undefined): string[] =>
  (people ?? []).map((one) => (typeof one === "string" ? one : one.login)).filter((login) => login !== "you");

export const shownName = (one: StatusPerson): string => (one.name !== undefined && one.name.trim() !== "" ? one.name : one.login);

export const shownPeopleOf = (people: readonly (string | StatusPerson)[] | undefined): string[] =>
  (people ?? []).flatMap((one) => {
    if (typeof one === "string") return one === "you" ? [] : [one];
    return one.login === "you" ? [] : [shownName(one)];
  });

export function laneOf(item: { lane?: Lane; check?: CheckKind; state?: StatusDoc["state"]; asksYou?: boolean; teammate?: boolean; draft?: boolean; hasReview?: boolean; here?: readonly unknown[] }): Lane {
  if (item.lane) return item.lane;
  if (item.check) return LANE_OF_KIND[item.check];
  switch (item.state) {
    case "out-of-date":
      return item.teammate ? "others" : item.draft ? "drafts" : "publish";
    case "ready":
      return item.teammate ? "others" : "publish";
    case "held":
      return item.teammate ? "others" : item.hasReview === false ? "none" : "drafts";
    case "offline":
    case "changes-requested":
    case "changed-in-both":
    case "deleted":
    case "edited":
    case "draft":
      return item.teammate ? "others" : "drafts";
    case "in-review":
      return item.asksYou ? "approve" : "others";
    default:
      return "none";
  }
}

export function pinnedCheck(pinned: StatusPinned): CheckKind | undefined {
  if (pinned.check) return pinned.check;
  const reviewable = pinned.state === "in-review" || pinned.state === "changes-requested";
  const canReview = Boolean(pinned.asksYou || (pinned.canApprove && (!pinned.teammate || pinned.viewerRequestedChanges)));
  const queued = reviewable && canReview && !pinned.answered;
  if (pinned.nothingToSend) return queued ? "approve" : undefined;
  const unsent = pinned.state === "draft" || pinned.state === "edited" || (pinned.state === "out-of-date" && pinned.draft === true && !pinned.group);
  if (unsent && pinned.propose) return undefined;
  if (unsent) return "submit";
  if (queued) return "approve";
  if (pinned.state === "ready") return "publish";
  return undefined;
}

export interface Entry {
  item: StatusItem;
  lane: Lane;
  open: boolean;
  live: boolean;
  needs: boolean;
  check?: CheckKind;
}

export interface Checkable {
  id: string;
  name: string;
  kind: CheckKind;
  documents: number;
  isGroup: boolean;
  isDraft: boolean;
  hasChanges: boolean;
  isOpen: boolean;
}

export interface Layout {
  pinned: StatusPinned | null;
  entries: readonly Entry[];
  byLane: Readonly<Record<Lane, readonly Entry[]>>;
  all: readonly Entry[];
  live: readonly Entry[];
  counts: Readonly<Record<Exclude<Lane, "none">, number>>;
  empty: boolean;
}

export function foldsOnScreen(model: Pick<StatusPanelModel, "cardOnly" | "loading" | "loadFailed">, layout: Pick<Layout, "empty">, singleOpen: boolean, chip: StatusChipKey): boolean {
  if (model.cardOnly || model.loading || model.loadFailed) return false;
  return layout.empty || (!singleOpen && chip === "all");
}

export function offeredFoldDrawn(model: Pick<StatusPanelModel, "folds" | "cardOnly" | "loading" | "loadFailed" | "readOnly">, layout: Pick<Layout, "empty">, singleOpen: boolean, chip: StatusChipKey): boolean {
  const offered = model.folds?.some((fold) => fold.id === "offered" && fold.count > 0) === true;
  return offered && !model.readOnly && foldsOnScreen(model, layout, singleOpen, chip);
}

const isHeldDoc = (entry: Entry): boolean => entry.item.kind === "doc" && entry.item.state === "held";
const numberOf = (entry: Entry): number => (entry.item.kind === "group" ? (entry.item.number ?? 0) : 0);
export type GroupPlaces = ReadonlyMap<string, number>;
const byChange = (entries: readonly Entry[], places?: GroupPlaces): Entry[] => {
  const changed = ({ item }: Entry): number => places?.get(item.id) ?? item.changed ?? 0;
  return [...entries].sort(
    (a, b) =>
      Number(b.needs) - Number(a.needs) ||
      Number(isHeldDoc(b)) - Number(isHeldDoc(a)) ||
      changed(b) - changed(a) ||
      numberOf(b) - numberOf(a) ||
      (changed(a) > 0 ? (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0) : 0),
  );
};

export function groupPlaces(items: readonly StatusItem[], before: GroupPlaces): GroupPlaces {
  const fresh = items.flatMap((item): Array<[string, number]> => (item.kind === "group" && item.changed !== undefined && !before.has(item.id) ? [[item.id, item.changed]] : []));
  return fresh.length > 0 ? new Map([...before, ...fresh]) : before;
}

function underItsGroup(entries: readonly Entry[], under: ReadonlyMap<string, string> | undefined): Entry[] {
  const out = [...entries];
  for (const [member, group] of under ?? []) {
    const from = out.findIndex((entry) => entry.item.id === member);
    if (from < 0 || !out.some((entry) => entry.item.id === group)) continue;
    const [moved] = out.splice(from, 1);
    out.splice(out.findIndex((entry) => entry.item.id === group) + 1, 0, moved!);
  }
  return out;
}
const liveFirst = (entries: readonly Entry[]): Entry[] => [...entries].sort((a, b) => Number(b.needs) - Number(a.needs) || Number(b.live) - Number(a.live));

export const isTheirs = (entry: Entry): boolean => entry.item.teammate === true && !entry.open;

export function layoutOf(model: StatusPanelModel, under?: ReadonlyMap<string, string>, places?: GroupPlaces): Layout {
  const pinned = model.pinned ?? null;
  const seen = new Set<string>();
  const needs = new Set(model.notice?.ids ?? []);
  const entries: Entry[] = [];
  const add = (item: StatusItem, open: boolean, ownCheck = false) => {
    const ids = item.kind === "group" ? [item.id, ...item.members.map((member) => member.id)] : [item.id];
    if (ids.some((id) => seen.has(id))) return;
    for (const id of ids) seen.add(id);
    const checkOf = item.kind === "doc" && item.renamedTo ? undefined : open && pinned && !ownCheck ? pinnedCheck(pinned) : item.check;
    entries.push({ item, lane: laneOf({ ...item, check: checkOf }), open, live: loginsOf(item.here).length > 0, needs: needs.has(item.id), check: model.readOnly ? undefined : checkOf });
  };
  const openGroup = pinned?.groupId ? model.items.find((item) => item.kind === "group" && item.id === pinned.groupId) : undefined;
  if (openGroup) add(openGroup, true, true);
  else if (pinned && !pinned.leftOut) {
    const matchingDoc = model.items.find((item): item is StatusDoc => item.kind === "doc" && item.id === pinned.id);
    const matchingButton = matchingDoc?.button && matchingDoc.state === pinned.state ? matchingDoc.button : undefined;
    add(
      {
        kind: "doc",
        id: pinned.id,
        name: pinned.name,
        ...(matchingDoc?.folder ? { folder: matchingDoc.folder } : {}),
        ...(matchingDoc?.renamedFrom ? { renamedFrom: matchingDoc.renamedFrom } : {}),
        ...(matchingDoc?.movedFrom !== undefined ? { movedFrom: matchingDoc.movedFrom } : {}),
        ...(matchingDoc?.renamedTo ? { renamedTo: matchingDoc.renamedTo } : {}),
        state: pinned.state,
        people: pinned.people,
        asksYou: pinned.asksYou,
        ...(pinned.unassignedReview ? { unassignedReview: true } : {}),
        when: pinned.when,
        changed: pinned.changed,
        here: pinned.here,
        tipPeople: pinned.tipPeople,
        lane: pinned.lane,
        hasChanges: pinned.hasChanges,
        hasReview: pinned.hasReview,
        ...(pinned.noDiscard ? { noDiscard: true } : {}),
        ...(matchingDoc?.noStopReview ? { noStopReview: true } : {}),
        ...(matchingDoc?.bringIn ? { bringIn: true } : {}),
        ...(matchingButton ? { button: matchingButton } : {}),
        ...(pinned.draft ? { draft: true } : {}),
        teammate: pinned.teammate,
        openComments: pinned.openComments,
        reason: pinned.reason,
        autoPublish: pinned.autoPublish,
        ...(pinned.approved ? { approved: true } : {}),
        ...(pinned.propose ? { propose: pinned.propose } : {}),
        ...(matchingDoc?.renamedTo ? {} : { check: pinnedCheck(pinned) }),
        views: pinned.views,
      },
      true,
    );
  }
  for (const item of model.items) add(item, false);
  const sorted = underItsGroup(byChange(entries, places), under);
  const byLane: Record<Lane, Entry[]> = { approve: [], publish: [], drafts: [], others: [], none: [] };
  for (const entry of liveFirst(sorted)) byLane[entry.lane].push(entry);
  const isDeleted = (entry: Entry): boolean => entry.item.kind === "doc" && entry.item.state === "deleted";
  byLane.publish.sort((a, b) => Number(b.needs) - Number(a.needs) || Number(isDeleted(b)) - Number(isDeleted(a)));
  const counts = { approve: 0, publish: 0, drafts: 0, others: 0 };
  for (const lane of LANES) counts[lane] = byLane[lane].length;
  const isUnsavedHeld = (item: StatusItem): boolean =>
    item.kind === "doc" && item.state === "held" && item.hasReview === false && !item.teammate && item.lane !== "none";
  const shown = sorted.filter((entry) => entry.lane !== "none" || (!entry.open && entry.live) || isUnsavedHeld(entry.item));
  return {
    pinned,
    entries: sorted,
    byLane,
    all: model.foldsAboveTeammates ? [...shown.filter((entry) => !isTheirs(entry)), ...shown.filter(isTheirs)] : shown,
    live: sorted.filter((entry) => entry.live && !entry.open),
    counts,
    empty: entries.length === 0,
  };
}

export function checkablesOf(layout: Layout, chip: StatusChipKey): Map<string, Checkable> {
  const out = new Map<string, Checkable>();
  const entries = chip === "all" ? layout.all : chip === "live" ? layout.live : layout.byLane[chip];
  const only = chip === "all" || chip === "live" ? undefined : KIND_OF_LANE[chip];
  for (const entry of entries) {
    const kind = entry.check;
    if (!kind || (only && kind !== only)) continue;
    const item = entry.item;
    if (item.kind === "doc" && item.state === "held" && !item.hasReview) continue;
    out.set(item.id, {
      id: item.id,
      name: item.name,
      kind,
      documents: item.kind === "group" ? Math.max(1, item.members.length) : 1,
      isGroup: item.kind === "group",
      isDraft: item.kind === "doc" && (item.state === "draft" || item.state === "edited"),
      hasChanges: !!item.hasChanges && !(item.kind === "doc" && item.noDiscard),
      isOpen: entry.open,
    });
  }
  return out;
}

export interface Selection {
  checked: readonly Checkable[];
  documents: number;
  reviews: number;
  drafts: readonly Checkable[];
  groups: readonly Checkable[];
  discardable: readonly Checkable[];
  discardCount: number;
}

export function selectionOf(checkables: ReadonlyMap<string, Checkable>, checkedIds: ReadonlySet<string>): Selection {
  const raw = [...checkables.values()].filter((one) => checkedIds.has(one.id));
  const primary = raw[0]?.kind ?? null;
  const checked = primary === null ? [] : raw.filter((one) => one.kind === primary);
  const discardable = checked.filter((one) => one.kind !== "approve" && one.hasChanges);
  return {
    checked,
    documents: checked.reduce((sum, one) => sum + one.documents, 0),
    reviews: checked.length,
    drafts: checked.filter((one) => one.kind === "submit" && one.isDraft && !one.isGroup),
    groups: checked.filter((one) => one.kind === "submit" && one.isGroup),
    discardable,
    discardCount: discardable.reduce((sum, one) => sum + one.documents, 0),
  };
}

export const asksBeforeSubmit = (things: readonly Checkable[]): boolean => things.length > ASK_ABOVE;

export function pillRepeatsChip(chip: Lane, state: StatusDoc["state"], asksYou?: boolean): boolean {
  if (chip === "approve") return state === "in-review" && !!asksYou;
  if (chip === "publish") return state === "ready";
  if (chip === "drafts") return state === "draft";
  return false;
}

export function isSoleOpen(layout: Pick<Layout, "pinned" | "all" | "live">, folds?: readonly StatusFold[]): boolean {
  const only = layout.all[0];
  const uncoveredButton =
    only?.item.kind === "doc" &&
    (only.item.button === "resolve" ||
      only.item.button === "save-now" ||
      (only.item.button === "resume-sync" && layout.pinned?.plugin?.action !== "resume-sync"));
  return (
    layout.pinned !== null &&
    layout.all.length === 1 &&
    only?.open === true &&
    only.item.kind === "doc" &&
    !uncoveredButton &&
    layout.live.length === 0 &&
    (!folds || folds.length === 0)
  );
}

export const isDoc = (item: StatusItem): item is StatusDoc => item.kind === "doc";
export const isGroup = (item: StatusItem): item is StatusGroup => item.kind === "group";
