import { TRY_AGAIN } from "../shared/review-flow";
import type { StatusReviewer } from "../shared/status-panel";
import { type ChangesRowLookup, rowAfterLook, rowForChangesView } from "../changes/look-first";
import { CHANGES_VIEW } from "../review/words";
import { isNotLive, phaseOf } from "../status";
import type { StatusEnv } from "./controller-env";
import type { StatusView } from "./controller";
import { isModelReviewOpen } from "./held-rows";
import type { askWithModal } from "./op-wiring";
import type { StatusPorts } from "./panel-actions";
import { isStepDone } from "./controller-state";

interface PortsHost extends Pick<StatusPorts, "units" | "confirmCatchUp" | "editGroup" | "setNotice"> {
  view: StatusView | null;
  activePath: (view: StatusView | null) => string | null;
  modalAsk: ReturnType<typeof askWithModal>;
  subscribe: (listener: () => void) => () => void;
  reviewersAre: () => readonly StatusReviewer[];
  setReviewers: (next: readonly StatusReviewer[]) => void;
  listed: () => readonly string[] | undefined;
}

export function statusPortsOf(env: StatusEnv, host: PortsHost): StatusPorts {
  const { view } = host;
  return {
    flows: env.flows,
    units: host.units,
    active: () => host.activePath(view),
    choice: (path) => env.model.state().choices.get(path),
    holdOf: (path) => env.model.holdOf(path),
    renameHeld: (path) => env.renameHeld?.(path),
    ...(env.stayOn ? { stayOn: env.stayOn } : {}),
    inVault: env.inVault,
    openNote: env.note.open,
    openInSpecgit: env.note.openInSpecgit,
    openNoteInSpecgit: (path) => view?.actions.openInSpecgit(path),
    openUrl: env.note.openUrl,
    join: (path) => env.note.join?.(path),
    connect: (path) => {
      if (view && path === host.activePath(view) && isNotLive(phaseOf(view.state.status))) {
        if (view.state.status?.why === "revoked") return view.actions.signIn();
        if (view.actions.tryNow) return view.actions.tryNow();
      }
      return view ? view.actions.connect(path) : env.note.join?.(path);
    },
    disconnect: (path) => view?.actions.disconnect(path),
    copyLink: (path) => view?.actions.copyLink(path),
    copyIn: () => env.copyIn(host.listed()),
    moveHeldDeletes: () => env.model.state().heldDeletes?.move(),
    addOffered: () => env.addOffered?.(),
    vaultFile: (path) => env.model.vault()?.files.get(path),
    bringInNewer: env.bringInNewer,
    bringInDraft: env.bringInDraft,
    draftHasText: (path) => Boolean(env.model.draftFor(path)?.blob),
    lastTextKept: (path) => {
      const file = env.model.vault()?.files.get(path);
      return file !== undefined && !env.model.editedUnseen(path) && file.sha === (env.model.draftFor(path)?.blob ?? file.repoSha);
    },
    deletesForGood: () => env.deletesForGood?.() === true,
    showSince: async (path, on) => {
      if (!on) return env.since.close();
      const lookup: ChangesRowLookup = env.settleText ? await rowForChangesView(env.model, path, env.settleText) : (env.model.row(path) ? { status: "found", row: env.model.row(path)! } : { status: "none" });
      if (lookup.status === "busy") return;
      if (lookup.status === "none") return env.dialogs.toast(CHANGES_VIEW.none);
      try {
        env.since.expect(path);
        return await env.flows.showRowChanges(lookup.row, lookup.handle);
      } finally {
        lookup.handle?.finish();
      }
    },
    ask: host.modalAsk,
    subscribe: (listener) => {
      const stopModel = env.model.subscribe(listener);
      const stopSelf = host.subscribe(listener);
      return () => (stopModel(), stopSelf());
    },
    isReviewOpen: (path, group) => isModelReviewOpen(env.model, env.documentFor(path)?.path ?? null, path, group),
    confirmCatchUp: host.confirmCatchUp,
    editGroup: host.editGroup,
    setReviewers: (next) => host.setReviewers(next(host.reviewersAre())),
    setNotice: host.setNotice,
    snapshotPublished: () => new Set(env.model.state().published.map((one) => one.change.path)),
    done: (step, id, publishedBefore) => isStepDone(env.model.state(), step, id, publishedBefore),
    refresh: (options) => {
      void env.githubStatus?.refresh();
      return env.model.refresh({ fresh: true, ...(options?.restart ? { restart: true } : {}) });
    },
    busy: () => env.model.state().busy,
    busyFor: (entities) => (env.model.operations ? env.model.operations.conflicts({ kind: "group-settle", scope: "group", entities }) !== null : env.model.state().busy),
    leftOutRow: (path) => env.model.leftOutRow(path),
    localDiscardRow: (path, options) => env.model.localDiscardRow(path, options),
    ...(env.isRemoteDeleted ? { isRemoteDeleted: env.isRemoteDeleted } : {}),
    ...(env.settleText ? { rowAfterLook: (path: string, doing?: { words: string; adopt: false }) => rowAfterLook(env.model, path, env.settleText!, doing, doing?.adopt) } : {}),
    toast: (title, description) => env.dialogs.toast(title, description),
    notBrought: TRY_AGAIN,
    accessLost: () => env.model.accessLost(),
  };
}
