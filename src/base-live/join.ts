import type { Plugin } from "obsidian";
import type { SpecgitGitCopy } from "../auth/git-copy";
import { noteBranch } from "../auth/note-branch";
import type { SpecgitTokenSource } from "../auth/token-source";
import type { ChangesFlows } from "../changes/flows";
import type { ChangesModel } from "../changes/model";
import type { Connections } from "../connect/connections";
import { ensureOpen } from "../connect/setup";
import { guardedVault } from "../disk/guarded-vault";
import { noteLive } from "../editor/follow-rename";
import { type DocumentRef, fileFor, isBasePath, type MappingSettings, noteName, placeKeyOf } from "../mapping";
import type { SocketPool } from "../network/sockets";
import type { OwnRestarts } from "../room/own-restarts";
import { chooseWhatToKeep } from "../review/modals";
import { type ReviewApi, reviewIsOpen } from "../review/review-api";
import { hocuspocusTransport } from "../room/transport";
import { identityFrom, type Settings } from "../settings";
import { readDiscardedDraft } from "../stay/ends";
import type { StayHandle } from "../stay/setup";
import type { StatusBoard } from "../status";
import { withNestedModal } from "../status/op-wiring";
import { changedInBothWords, CHOICE_WORDS } from "../stay/words";
import { showNotice, showNoticeWithAction } from "../notices";
import { setUpLiveBases } from "./manage";
import { ObsidianBaseWriters } from "./obsidian-writers";

interface LiveBasesHost {
  config(): MappingSettings & Settings;
  onSaved(listener: () => void): () => void;
  auth: { onChange(listener: () => void): () => void };
  signedIn(): boolean;
  connections: Connections;
  stay: StayHandle;
  changes: { model: ChangesModel; flows: ChangesFlows; review: Pick<ReviewApi, "status" | "details"> };
  status: StatusBoard;
  sockets: SocketPool;
  tokens: SpecgitTokenSource;
  gitCopy: SpecgitGitCopy;
  openStatus(): void;
  ownRestarts: OwnRestarts;
  baseWriters?: ObsidianBaseWriters;
}

export function startLiveBases(plugin: Plugin, host: LiveBasesHost): void {
  const { app } = plugin;
  const { changes, gitCopy, tokens, stay } = host;
  setUpLiveBases(plugin, {
    panes: host.baseWriters ?? new ObsidianBaseWriters(plugin),
    file: guardedVault(app),
    gate: stay.live,
    model: changes.model,
    connections: host.connections,
    status: host.status,
    documentFor: (path) => (isBasePath(path) ? fileFor(host.config(), path) : null),
    place: () => placeKeyOf(host.config()),
    signedIn: () => host.signedIn(),
    login: () => host.config().login,
    identity: () => identityFrom(host.config()),
    open: hocuspocusTransport(host.sockets, tokens),
    leave: (doc) => tokens.leave(doc),
    readGitHub: async (doc) => {
      const status = await changes.review.status(doc);
      if (status === null) return { kind: "unreadable" };
      const drafting = reviewIsOpen(status) || (status.pending === true && status.prClosed !== true);
      const branch = drafting ? status.reviewBranch : null;
      const drafted = branch === null || branch === noteBranch(doc.repo) ? null : await gitCopy.readBranchFile(doc, branch);
      return drafted === null || drafted.kind === "absent" ? gitCopy.readFile(doc) : drafted;
    },
    gitBlob: (doc: DocumentRef, sha) => gitCopy.readBlob(doc, sha),
    ask: (request) => withNestedModal(changes.model.operations, { kind: "choose", scope: "note", entities: request.path ? [request.path] : [] }, () => chooseWhatToKeep(app, request), null),
    discardedDraft: (doc, prNumber) => readDiscardedDraft(doc, prNumber, changes.review, (one, commit) => gitCopy.readFile(one, commit)),
    heldWhy: (path) => stay.heldWhy(path),
    ownRestarts: host.ownRestarts,
    renameOutcome: (from) => changes.flows.renameOutcome(from) ?? stay.renameOutcome(from),
    joined: (path, doc) => {
      const file = app.vault.getFileByPath(path);
      if (file) noteLive(file, doc);
    },
    notify: (path, words) => void showNotice(words, false, `note:${path}:${words}`),
    tellChoice: (path) => showNoticeWithAction(changedInBothWords(noteName(path)), CHOICE_WORDS.show, () => void ensureOpen(plugin, path, { focus: true }).then(() => host.openStatus()), true),
    storage: { load: (key) => app.loadLocalStorage(key) as unknown, save: (key, value) => app.saveLocalStorage(key, value) },
    onSettings: (listener) => {
      const stops = [host.onSaved(listener), host.auth.onChange(listener)];
      return () => stops.forEach((stop) => stop());
    },
  });
}
