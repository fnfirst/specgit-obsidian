import type { CatchUpPreview, ItemOutcome } from "../shared/review-flow";
import { conflictingMembers, groupControls, heldWords, HOLD_PICKS, ENDING_STOP, STATUS_RESOLVE, statusNotBroughtIn, STATUS_BRING_BACK, STATUS_ROW_MENU } from "../shared/review-flow";
import type { ActionAnswer, ConfirmQuestion, PanelAction, StatusNotice, StatusReviewer } from "../shared/status-panel";
import type { BroughtDraft, BroughtNewer } from "../changes/bring-in";
import { groupableRows } from "../changes/group-flows";
import type { ChangeRow } from "../changes/model";
import type { ChangesFlows } from "../changes/flows";
import type { NoteChoice } from "../changes/awareness";
import type { Reviewer } from "../review/review-api";
import { ACCESS_LOST_WORDS, BUSY_WORDS, sameLogin } from "../shared/review-flow";
import { comparedOf, type VaultFile } from "../changes/vault-state";
import { noteName } from "../mapping";
import { caseCollisionNotice } from "../stay/holds";
import { staleClosedReviewWords } from "../changes/words";
import { classifyLocalHold, type HeldResolveKind } from "./held-rows";
import type { AskMeta } from "./op-wiring";
import type { Units } from "./panel-model";
import { groupId } from "./panel-model";

export type StatusFlows = Pick<
  ChangesFlows,
  | "showRowChanges"
  | "showVaultView"
  | "moveBackToDraft"
  | "abandon"
  | "abandonGroup"
  | "discard"
  | "bringBack"
  | "submit"
  | "approve"
  | "askForChanges"
  | "addReviewer"
  | "submitPlan"
  | "createGroup"
  | "addToGroup"
  | "takeOut"
  | "ungroup"
  | "stopEnding"
  | "resolveGroup"
  | "renameGroup"
  | "preview"
  | "settleFromMain"
  | "askAndCatchUp"
  | "settleGroup"
> & {
  publish: (...args: Parameters<ChangesFlows["publish"]>) => Promise<unknown>;
  isMovingRename?: (path: string) => boolean;
  theirsToDiscard?: (row: ChangeRow) => boolean;
  closeHeldDraft?: (path: string) => Promise<boolean>;
  startNewDraftAfterClose?: (path: string) => Promise<boolean>;
  saveHeldNow?: (path: string) => Promise<boolean>;
  recoverRemoteDeleted?: (path: string) => Promise<boolean>;
  mergeWouldConflict?: (row: ChangeRow, preview: Extract<CatchUpPreview, { kind: "behind" }>) => Promise<boolean | null>;
};

export interface StatusPorts {
  flows: StatusFlows;
  units: () => Units;
  active: () => string | null;
  choice: (path: string) => NoteChoice | undefined;
  holdOf?: (path: string) => string | null;
  renameHeld?: (path: string) => void | Promise<unknown>;
  stayOn?: () => boolean;
  inVault: (path: string) => boolean;
  openNote: (path: string) => void;
  openInSpecgit: (path: string) => void;
  openNoteInSpecgit: (path: string) => void | Promise<unknown>;
  openUrl: (url: string) => void;
  join: (path: string) => void | Promise<unknown>;
  connect: (path: string) => void | Promise<unknown>;
  disconnect: (path: string) => void | Promise<unknown>;
  copyLink: (path: string) => void | Promise<unknown>;
  copyIn: () => Promise<void>;
  moveHeldDeletes: () => void | Promise<unknown>;
  addOffered: () => void | Promise<unknown>;
  vaultFile: (path: string) => VaultFile | undefined;
  bringInNewer: (only?: string) => Promise<BroughtNewer | undefined>;
  bringInDraft: (path: string) => Promise<BroughtDraft>;
  draftHasText: (path: string) => boolean;
  lastTextKept: (path: string) => boolean;
  deletesForGood: () => boolean;
  showSince: (path: string, on: boolean) => void | Promise<unknown>;
  ask: (question: ConfirmQuestion, signal?: AbortSignal, meta?: AskMeta) => Promise<string>;
  subscribe?: (listener: () => void) => () => void;
  isReviewOpen?: (path: string, group?: string) => boolean;
  confirmCatchUp: (row: ChangeRow, preview: CatchUpPreview | null) => Promise<boolean>;
  editGroup: (id: string | null) => void;
  setReviewers: (next: (was: readonly StatusReviewer[]) => readonly StatusReviewer[]) => void;
  setNotice: (notice: StatusNotice | null) => void;
  snapshotPublished?: () => ReadonlySet<string>;
  done: (step: "submit" | "publish", id: string, publishedBefore?: ReadonlySet<string>) => boolean;
  refresh: (options?: { restart?: boolean }) => Promise<void>;
  busy: () => boolean;
  busyFor?: (entities: readonly string[]) => boolean;
  rowAfterLook?: (path: string, doing?: { words: string; adopt: false }) => Promise<ChangeRow | undefined>;
  leftOutRow?: (path: string) => ChangeRow | undefined;
  localDiscardRow?: (path: string, options?: { remoteDeleted?: boolean }) => ChangeRow | undefined;
  isRemoteDeleted?: (path: string) => boolean;
  toast: (title: string, description?: string) => void;
  notBrought: string;
  accessLost: () => boolean;
}

const asReviewer = (one: Reviewer): StatusReviewer => ({ login: one.login, ...(one.avatarUrl ? { avatarUrl: one.avatarUrl } : {}) });

const rowsOf = (units: Units, ids: readonly string[]): ChangeRow[] => ids.flatMap((id) => units.rows.get(id) ?? []);

function actionRowsOf(ports: StatusPorts, units: Units, ids: readonly string[]): ChangeRow[] {
  const direct = rowsOf(units, ids);
  if (direct.length > 0) return direct;
  if (ids.length === 1 && ids[0] === ports.active()) {
    const pinned = pinnedUnit(ports);
    if (pinned) return [pinned];
  }
  return [];
}

async function rowsAfterLook(ports: StatusPorts, units: Units, ids: readonly string[], doing?: { words: string; adopt: false }): Promise<ChangeRow[]> {
  const rows = actionRowsOf(ports, units, ids);
  if (rows.length > 0 || ids.length !== 1) return rows;
  const left = doing ? ports.leftOutRow?.(ids[0]!) : undefined;
  if (left) return [left];
  if (!ports.rowAfterLook) return rows;
  const looked = await ports.rowAfterLook(ids[0]!, doing);
  return looked ? [looked] : [];
}

async function askWhileOpen(
  ports: StatusPorts,
  question: ConfirmQuestion,
  target: { path: string; group?: string; name?: string },
): Promise<string> {
  const meta: AskMeta = {
    kind: target.group ? "group-take-out" : "resolve",
    scope: target.group ? "group" : "note",
    entities: target.group ? [target.group, target.path] : [target.path],
  };
  if (!ports.subscribe || !ports.isReviewOpen) return ports.ask(question, undefined, meta);
  const label = target.name ?? noteName(target.path);
  if (!ports.isReviewOpen(target.path, target.group)) {
    ports.toast(staleClosedReviewWords(label));
    return "";
  }
  const abort = new AbortController();
  let stale = false;
  const stop = ports.subscribe(() => {
    if (stale || ports.isReviewOpen!(target.path, target.group)) return;
    stale = true;
    stop();
    abort.abort();
  });
  try {
    const picked = await ports.ask(question, abort.signal, meta);
    if (stale) {
      ports.toast(staleClosedReviewWords(label));
      return "";
    }
    return picked;
  } finally {
    stop();
  }
}

async function bringNewer(ports: StatusPorts, only?: string): Promise<void> {
  const skipped = (await ports.bringInNewer(only))?.skipped ?? 0;
  if (skipped > 0) ports.toast(statusNotBroughtIn(skipped));
}

async function resolveHeldRow(ports: StatusPorts, path: string, kind: HeldResolveKind, row: ChangeRow | undefined): Promise<void> {
  const name = noteName(path);
  const { flows } = ports;
  const lost = ports.accessLost();
  if (lost && kind !== "removed-on-github" && kind !== "closed-on-github") {
    ports.toast(ACCESS_LOST_WORDS);
    return;
  }
  if (kind === "missing-draft" || kind === "missing-review") {
    const isReview = kind === "missing-review";
    const closeId = isReview ? "stop-review" : "delete-everywhere";
    const closeLabel = isReview ? STATUS_RESOLVE.missingReview.stopReview : STATUS_RESOLVE.missingDraft.deleteEverywhere;
    const closeConfirm = isReview ? STATUS_RESOLVE.missingReview.stopConfirm : STATUS_RESOLVE.missingDraft.deleteConfirm;
    const picked = await askWhileOpen(
      ports,
      {
        title: (isReview ? STATUS_RESOLVE.missingReview : STATUS_RESOLVE.missingDraft).title(name),
        choices: [
          { id: "bring-back", label: (isReview ? STATUS_RESOLVE.missingReview : STATUS_RESOLVE.missingDraft).bringBack, primary: true },
          { id: closeId, label: closeLabel },
        ],
      },
      { path, name },
    );
    if (picked === "bring-back") {
      const brought = await ports.bringInDraft(path);
      if (brought.kind === "case-collision") ports.toast(caseCollisionNotice(null, path, brought.existingPath ?? null));
      else if (brought.kind !== "brought" && brought.kind !== "exists") ports.toast(ports.notBrought);
    } else if (picked === closeId) {
      const confirmed = await askWhileOpen(
        ports,
        {
          title: closeConfirm,
          choices: [
            { id: closeId, label: closeLabel, primary: true },
            { id: "cancel", label: STATUS_RESOLVE.cancel },
          ],
        },
        { path, name },
      );
      if (confirmed !== closeId) return;
      if (flows.closeHeldDraft) await flows.closeHeldDraft(path);
      else if (row) await flows.abandon([row]);
    }
    return;
  }
  if (kind === "removed-on-github") {
    const picked = await ports.ask(
      {
        title: STATUS_RESOLVE.removedOnGitHub.title(name),
        choices: [
          ...(lost ? [] : [{ id: "keep-copy", label: STATUS_RESOLVE.removedOnGitHub.keepCopy, primary: true }]),
          { id: "move-to-trash", label: STATUS_RESOLVE.removedOnGitHub.moveToTrash, ...(lost ? { primary: true } : {}) },
        ],
      },
      undefined,
      { kind: "resolve", scope: "note", entities: [path] },
    );
    if (picked === "keep-copy") {
      if (flows.saveHeldNow) await flows.saveHeldNow(path);
      else if (flows.startNewDraftAfterClose) await flows.startNewDraftAfterClose(path);
      else await ports.refresh();
    } else if (picked === "move-to-trash") {
      if (row) await flows.discard([row]);
      else await ports.refresh();
    }
    return;
  }
  const picked = await ports.ask(
    {
      title: STATUS_RESOLVE.closedOnGitHub.title(name),
      choices: [
        ...(lost ? [] : [{ id: "start-new-draft", label: STATUS_RESOLVE.closedOnGitHub.startNewDraft, primary: true }]),
        { id: "discard-local", label: STATUS_RESOLVE.closedOnGitHub.discardLocal, ...(lost ? { primary: true } : {}) },
      ],
    },
    undefined,
    { kind: "resolve", scope: "note", entities: [path] },
  );
  if (picked === "start-new-draft") {
    if (flows.startNewDraftAfterClose) await flows.startNewDraftAfterClose(path);
    else if (flows.saveHeldNow) await flows.saveHeldNow(path);
    else await ports.refresh();
  } else if (picked === "discard-local") {
    if (row) await flows.discard([row]);
    else await ports.refresh();
  }
}

function pinnedUnit(ports: StatusPorts): ChangeRow | undefined {
  const path = ports.active();
  if (path === null) return undefined;
  const units = ports.units();
  return units.rows.get(path) ?? [...units.rows.values()].find((row) => row.group?.files.some((file) => file.path === path));
}

function pinnedNote(ports: StatusPorts): ChangeRow | undefined {
  const path = ports.active();
  if (path === null) return undefined;
  const units = ports.units();
  return units.rows.get(path) ?? units.members.get(path);
}

function noticeOf(did: NonNullable<StatusNotice["did"]>, results: ReadonlyArray<{ id: string; ok: boolean }>): StatusNotice {
  const needs = results.filter((one) => !one.ok).map((one) => one.id);
  return { done: results.length - needs.length, did, needs: needs.length, ...(needs.length > 0 ? { ids: needs } : {}) };
}

const keyOf = (row: ChangeRow): string => (row.group ? groupId(row.group.id) : row.change.path);

function isCancelledResult(value: unknown): boolean {
  return value === false || value === "not-now" || (typeof value === "object" && value !== null && (value as { cancelled?: unknown }).cancelled === true);
}

async function bulk(ports: StatusPorts, rows: readonly ChangeRow[], step: "submit" | "publish", run: () => Promise<unknown>): Promise<unknown> {
  const before = step === "publish" ? ports.snapshotPublished?.() : undefined;
  const result = await run();
  if (isCancelledResult(result) || rows.length < 2) return result;
  const did = step === "submit" ? "submitted" : "published";
  ports.setNotice(noticeOf(did, rows.map((row) => ({ id: keyOf(row), ok: ports.done(step, keyOf(row), before) }))));
  return result;
}

function groupEntitiesOf(card: ChangeRow): string[] {
  const group = card.group;
  if (!group) return [card.change.path];
  return [...new Set([groupId(group.id), ...group.overview.paths, ...group.files.map((file) => file.path)])];
}

async function chooseForGroup(ports: StatusPorts, card: ChangeRow): Promise<void> {
  const overview = card.group!.overview;
  const controls = groupControls(overview);
  const blocked = ports.busyFor ? ports.busyFor(groupEntitiesOf(card)) : ports.busy();
  const picks = blocked ? { mine: false, theirs: false } : controls.picks;
  const choices = [
    ...(picks.mine ? [{ id: "mine", label: HOLD_PICKS.mine, primary: true }] : []),
    ...(picks.theirs ? [{ id: "theirs", label: HOLD_PICKS.theirs }] : []),
    ...(controls.stop ? [{ id: "stop", label: ENDING_STOP, ...(picks.mine ? {} : { primary: true }) }] : []),
  ];
  if (choices.length === 0) return;
  const picked = await ports.ask(
    { title: card.group!.held?.words ?? heldWords(overview) ?? card.group!.overview.name, choices },
    undefined,
    { kind: picks.mine || picks.theirs ? "group-resolve" : "group-stop", scope: "group", entities: groupEntitiesOf(card) },
  );
  if (picked === "mine" || picked === "theirs") await ports.flows.resolveGroup(card, picked);
  else if (picked === "stop") await ports.flows.stopEnding(card);
}

function settleGroup(ports: StatusPorts, card: ChangeRow, mode: "settle" | "catch-up"): Promise<void> | undefined {
  const blocked = ports.busyFor ? ports.busyFor(groupEntitiesOf(card)) : ports.busy();
  return blocked ? undefined : ports.flows.settleGroup(card, mode, (path) => ports.openInSpecgit(path));
}

const CHOOSE_MATCHED = "This note already matches GitHub. Nothing to resolve.";

async function chooseForNote(ports: StatusPorts, path: string, row: ChangeRow | undefined): Promise<void> {
  const choice = ports.choice(path);
  if (choice && (choice.live === true || ports.stayOn?.() !== false)) return void (await choice.run());
  if (row) return void (await ports.flows.settleFromMain(row));
  await ports.refresh();
  ports.toast(CHOOSE_MATCHED);
}

async function catchUp(ports: StatusPorts, row: ChangeRow | undefined): Promise<void> {
  if (!row) return;
  await ports.flows.askAndCatchUp(row, async () => ports.confirmCatchUp(row, await ports.flows.preview(row.doc)));
}

async function approve(ports: StatusPorts, rows: readonly ChangeRow[], options?: { document?: boolean }): Promise<void> {
  const outcomes: ItemOutcome[] = await (options ? ports.flows.approve(rows, options) : ports.flows.approve(rows));
  if (rows.length < 2 || outcomes.length === 0) return;
  ports.setNotice(noticeOf("approved", rows.map((row, at) => ({ id: keyOf(row), ok: outcomes[at]?.status === "done" }))));
}

export async function runAction(action: PanelAction, ports: StatusPorts): Promise<ActionAnswer> {
  const { flows } = ports;
  const units = ports.units();
  switch (action.type) {
    case "row": {
      const row = units.rows.get(action.id);
      switch (action.action) {
        case "open":
        case "review":
          return ports.inVault(action.id) ? ports.openNote(action.id) : ports.openInSpecgit(action.id);
        case "open-web":
          return ports.openInSpecgit(action.id);
        case "join":
          return void (await ports.join(action.id));
        case "show-changes": {
          const file = ports.vaultFile(action.id);
          const compared = file ? comparedOf(file.state) : null;
          if (file && compared?.kind === "both" && !compared.baseUnknown) return flows.showVaultView(file, "mine");
          return row ? flows.showRowChanges(row) : undefined;
        }
        case "see-github":
        case "see-difference": {
          const file = ports.vaultFile(action.id);
          return file ? flows.showVaultView(file, action.action === "see-github" ? "github" : "difference") : undefined;
        }
        case "add-reviewer":
          return row ? flows.addReviewer([row]) : undefined;
        case "move-back":
          return row ? flows.moveBackToDraft([row]) : undefined;
        case "stop-review":
          return row ? flows.abandon([row]) : undefined;
        case "discard":
          return row ? flows.discard([row]) : undefined;
        case "view-on-github": {
          const url = units.urls.get(action.id);
          return url ? ports.openUrl(url) : undefined;
        }
        case "bring-in": {
          const brought = await ports.bringInDraft(action.id);
          if (brought.kind === "case-collision") ports.toast(caseCollisionNotice(null, action.id, brought.existingPath ?? null));
          else if (brought.kind !== "brought" && brought.kind !== "exists") ports.toast(ports.notBrought);
          return;
        }
        case "bring-back": {
          const name = noteName(action.id);
          if (!ports.lastTextKept(action.id)) {
            const choices = [{ id: "bring-back", label: STATUS_ROW_MENU["bring-back"], primary: true }, { id: "cancel", label: STATUS_RESOLVE.cancel }];
            const picked = await ports.ask({ title: STATUS_BRING_BACK.title(name), body: STATUS_BRING_BACK.body(ports.deletesForGood()), choices }, undefined, { kind: "discard", scope: "note", entities: [action.id] });
            if (picked !== "bring-back") return;
          }
          const brought = await ports.bringInDraft(action.id);
          if (brought.kind === "brought") return ports.toast(STATUS_BRING_BACK.done(name));
          if (brought.kind === "exists") return;
          if (brought.kind === "case-collision") return ports.toast(caseCollisionNotice(null, action.id, brought.existingPath ?? null));
          if (brought.kind !== "none" && ports.draftHasText(action.id)) return ports.toast(ports.notBrought);
          return row ? flows.bringBack(row) : undefined;
        }
        case "delete-everyone":
          return row ? void (await bulk(ports, [row], "publish", () => flows.publish([row]))) : undefined;
        case "publish":
          return row ? void (await bulk(ports, [row], "publish", () => flows.publish([row]))) : undefined;
        case "choose":
          return chooseForNote(ports, action.id, row);
        case "catch-up":
          return catchUp(ports, row);
        case "resolve": {
          const kind =
            units.resolves?.get(action.id) ??
            (!ports.inVault(action.id) ? "missing-draft" : classifyLocalHold(ports.holdOf?.(action.id) ?? null)?.resolve ?? "closed-on-github");
          const resolvedRow = row ?? units.members.get(action.id);
          return resolveHeldRow(ports, action.id, kind, resolvedRow);
        }
        case "save-now":
          return flows.saveHeldNow ? void (await flows.saveHeldNow(action.id)) : ports.refresh();
        case "resume-sync":
          return void (await ports.connect(action.id));
        case "rename":
          return void (await ports.renameHeld?.(action.id));
        case "submit-only":
        case "publish-only":
        default:
          return;
      }
    }
    case "group": {
      const card = units.rows.get(action.id);
      switch (action.action) {
        case "rename":
          return ports.editGroup(action.id);
        case "ungroup":
          return card ? void (await flows.ungroup(card)) : undefined;
        case "choose":
          if (!card) return undefined;
          return action.settle === true ? settleGroup(ports, card, "settle") : chooseForGroup(ports, card);
        case "catch-up":
          return card ? settleGroup(ports, card, "catch-up") : undefined;
        case "open-web": {
          const away = card && conflictingMembers(card.group!.overview).find((path) => card.group!.overview.notInVault?.includes(path));
          return away ? ports.openInSpecgit(away) : undefined;
        }
        case "stop-review":
          return card ? flows.abandonGroup(card) : undefined;
        case "add-reviewer":
          return card ? flows.addReviewer([card]) : undefined;
        case "move-back":
          return card ? flows.moveBackToDraft([card]) : undefined;
        case "view-on-github": {
          const url = units.urls.get(action.id);
          return url ? ports.openUrl(url) : undefined;
        }
        case "submit-only":
        case "publish-only":
        default:
          return;
      }
    }
    case "pinned": {
      const path = ports.active();
      const row = pinnedUnit(ports);
      const note = pinnedNote(ports);
      switch (action.action) {
        case "add-reviewer":
          return row ? flows.addReviewer([row]) : undefined;
        case "ask-changes":
          return row ? void (await flows.askForChanges([row], { document: true })) : undefined;
        case "choose":
          return path === null ? undefined : chooseForNote(ports, path, note);
        case "bring-in":
          return path === null ? undefined : bringNewer(ports, path);
        case "catch-up":
          return catchUp(ports, note);
        case "connect-live":
          return path === null ? undefined : void (await ports.connect(path));
        case "disconnect":
          return path === null ? undefined : void (await ports.disconnect(path));
        case "open-in-specgit":
          return path === null ? undefined : void (await ports.openNoteInSpecgit(path));
        case "copy-link":
          return path === null ? undefined : void (await ports.copyLink(path));
        case "discard": {
          const target =
            path !== null && ports.isRemoteDeleted?.(path)
              ? (ports.localDiscardRow?.(path, { remoteDeleted: true }) ?? note)
              : note;
          return target ? flows.discard([target]) : undefined;
        }
        case "keep-copy":
          return path === null
            ? undefined
            : flows.recoverRemoteDeleted
              ? void (await flows.recoverRemoteDeleted(path))
              : flows.saveHeldNow
                ? void (await flows.saveHeldNow(path))
                : undefined;
        case "move-to-trash": {
          const left =
            path === null
              ? undefined
              : ports.isRemoteDeleted?.(path)
                ? (ports.localDiscardRow?.(path, { remoteDeleted: true }) ?? note ?? ports.leftOutRow?.(path))
                : ports.leftOutRow?.(path);
          return left ? flows.discard([left]) : undefined;
        }
        case "view-on-github":
        case "propose":
        default:
          return;
      }
    }
    case "fold":
      switch (action.id) {
        case "not-here":
          return ports.copyIn();
        case "newer":
          return bringNewer(ports);
        case "deleted":
          return void (await ports.moveHeldDeletes());
        case "offered":
          return void (await ports.addOffered());
        default:
          return;
      }
    case "fold-item": {
      if (action.action === "open") return ports.inVault(action.id) ? ports.openNote(action.id) : ports.openInSpecgit(action.id);
      const file = ports.vaultFile(action.id);
      return file ? flows.showVaultView(file, "github") : undefined;
    }
    case "remove-reviewer":
      return ports.setReviewers((was) => was.filter((one) => !sameLogin(one.login, action.login)));
    case "show-changes": {
      const path = ports.active();
      return path === null ? undefined : void (await ports.showSince(path, action.on));
    }
    case "submit": {
      const rows = await rowsAfterLook(ports, units, action.ids);
      if (rows.length === 0) return;
      const answer = await bulk(ports, rows, "submit", () => flows.submit(rows, action.reviewers, { asked: true, ...(action.notAgain ? { notAgain: action.notAgain } : {}) }));
      if (answer === "not-now") return { stayed: true };
      ports.setReviewers(() => []);
      return;
    }
    case "approve": {
      const rows = actionRowsOf(ports, units, action.ids);
      const own = rows.length === 1 && action.ids.length === 1 && typeof ports.active === "function" && action.ids[0] === ports.active();
      return approve(ports, rows, own ? { document: true } : undefined);
    }
    case "publish": {
      const rows = actionRowsOf(ports, units, action.ids);
      const own = rows.length === 1 && action.ids.length === 1 && action.ids[0] === ports.active();
      return rows.length === 0 ? undefined : void (await bulk(ports, rows, "publish", () => (own ? flows.publish(rows, { document: true }) : flows.publish(rows))));
    }
    case "discard":
      return action.hasExcludedOpen ? flows.discard(rowsOf(units, action.ids), { excludedOpen: true }) : flows.discard(rowsOf(units, action.ids));
    case "take-out": {
      const card = units.rows.get(action.group);
      if (!card) return undefined;
      if (!ports.inVault(action.id)) {
        const confirmed = await askWhileOpen(
          ports,
          {
            title: STATUS_RESOLVE.groupMember.takeOutConfirm,
            choices: [
              { id: "take-out", label: STATUS_RESOLVE.groupMember.takeOut, primary: true },
              { id: "cancel", label: STATUS_RESOLVE.cancel },
            ],
          },
          { path: action.id, group: action.group },
        );
        if (confirmed !== "take-out") return undefined;
      }
      return void (await flows.takeOut(card, action.id));
    }
    case "group-together": {
      const made = await flows.createGroup(groupableRows(rowsOf(units, action.ids)));
      if (made.ok && made.id !== undefined) {
        ports.editGroup(groupId(made.id));
        return { groupId: groupId(made.id) };
      }
      return;
    }
    case "add-to-group": {
      const rows = groupableRows(rowsOf(units, action.ids));
      if (action.group === null) {
        const made = await flows.createGroup(rows);
        if (made.ok && made.id !== undefined) {
          ports.editGroup(groupId(made.id));
          return { groupId: groupId(made.id) };
        }
        return;
      }
      const card = units.rows.get(action.group);
      return card ? void (await flows.addToGroup(card, rows)) : undefined;
    }
    case "rename-group": {
      const card = units.rows.get(action.id);
      ports.editGroup(null);
      if (!card || card.group?.overview.name === action.name) return;
      return void (await flows.renameGroup(card, action.name));
    }
    case "add-reviewer": {
      const looked = await rowsAfterLook(ports, units, action.ids, { words: BUSY_WORDS["ask-review"], adopt: false });
      const first = looked[0] ?? pinnedUnit(ports);
      if (!first) return;
      const rows = looked.length > 0 ? looked : [first];
      const picked = await flows.submitPlan(rows).pickReviewer();
      if (picked) ports.setReviewers((was) => (was.some((one) => one.login === picked.login) ? was : [...was, asReviewer(picked)]));
      return;
    }
    case "retry":
      return ports.refresh({ restart: true });
  }
}
