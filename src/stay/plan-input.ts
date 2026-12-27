import { agreedOf } from "../changes/cache";
import type { Looked } from "../changes/model";
import { unchangedHere } from "../changes/unchanged-here";
import type { Activity } from "./activity";
import type { DraftInbound } from "./draft-inbound";
import type { Draft, StayDrafts } from "./draft-state";
import { allowsOutbound } from "./draft-batch";
import { boundChange } from "./live-gate";
import { type BlockedNew, changeKey, type OutboundInput, type OutboundPlan } from "./outbound";
import { buildSynthesizedUndoRows } from "./outbound-helpers";
import { filterRowsForPartial, isBlankLocalNew, isFreshLocalUntitled } from "./outbound-pass";
import type { RoomWrites } from "./room-writes";
import type { StayData } from "./state";
import type { StayPorts } from "./types";
import { STAY_HELD } from "./words";

type Row = Looked["rows"][number];

export interface PlanUse {
  startHold: "baseline" | "closed" | null;
  atStart: boolean;
  editsAtStart: boolean;
  edits: OutboundInput["edits"] | null;
  committed: Set<string>;
  blockedNew: BlockedNew;
  partial?: { busyPaths: ReadonlySet<string> };
  sentPaths?: Set<string>;
}

export interface PlanEnv {
  ports: StayPorts;
  data: StayData;
  activity: Activity;
  roomWrites: RoomWrites;
  draftIn: DraftInbound | null;
  retryAt: ReadonlyMap<string, number>;
  released: ReadonlySet<string>;
  policyFor: (path: string, draft: Pick<Draft, "blob">) => StayDrafts;
  isLiveDeleted: (path: string) => boolean;
  waitsToGoBack: (path: string) => boolean;
  followed: (row: Row, committed: ReadonlySet<string>, blockedNew: BlockedNew) => boolean;
}

export function buildPlanInput(env: PlanEnv, looked: Looked, use: PlanUse): OutboundInput {
  const { ports, data } = env;
  const { startHold, atStart, editsAtStart, edits, committed, blockedNew, partial, sentPaths } = use;
  const login = ports.login();
  const undoRows = buildSynthesizedUndoRows(looked, looked.rows, login, ports, env.policyFor);
  const allRows = undoRows.length > 0 ? [...looked.rows, ...undoRows] : looked.rows;
  const baseRows = sentPaths && sentPaths.size > 0 ? allRows.filter((row) => !sentPaths.has(row.change.path)) : allRows;
  const rows = partial ? filterRowsForPartial(baseRows, partial.busyPaths) : baseRows;
  const shown = new Set(rows);
  const launchPass = atStart || editsAtStart;
  const counted = launchPass && edits
    ? baseRows.filter((row) => {
        if (row.change.kind !== "edited" || !edits.own(row) || edits.held(row) || edits.typed?.(row) === true || edits.after?.(row) === true) return false;
        return !shown.has(row) || !allowsOutbound(ports, row.change.path);
      })
    : [];
  const launchHeld = new Set(counted.filter((row) => shown.has(row)));
  return {
    atStart: startHold === "closed" && atStart,
    editsAtStart: startHold !== null && editsAtStart,
    ...(launchPass ? { launchCount: counted.length - launchHeld.size, launchHeld } : {}),
    rows,
    looked,
    login,
    baseline: blockedNew.baseline,
    committed,
    held: blockedNew.held,
    kept: blockedNew.kept,
    ...(env.released.size > 0 ? { released: new Set(env.released) } : {}),
    suspect: (path) => env.activity.isSuspect(path),
    allowed: (row) => {
      const entry = looked.files.get(row.change.path);
      return (
        allowsOutbound(ports, row.change.path) &&
        !boundChange(ports.bound, row.change) &&
        !env.waitsToGoBack(row.change.path) &&
        !(row.change.kind === "renamed" && ports.followedFrom?.(row.change.path) === row.change.from && (entry === undefined || agreedOf(entry) === entry.sha || unchangedHere(entry))) &&
        !env.isLiveDeleted(row.change.path) &&
        !ports.disconnected(row.doc) &&
        ports.nameHeld?.(row.change.path) !== true &&
        ports.isMoving?.(row.change.path) !== true &&
        (row.change.from === undefined || ports.isMoving?.(row.change.from) !== true) &&
        ports.isRenameCollided?.(row.change.path) !== true &&
        (row.change.from === undefined || ports.isRenameCollided?.(row.change.from) !== true) &&
        !isBlankLocalNew(row.change.path, entry) &&
        !(isFreshLocalUntitled(row.change.path, entry) && entry !== undefined && ports.isBoilerplateBlob?.(entry.sha) === true) &&
        !(isFreshLocalUntitled(row.change.path, entry) && looked.drafts?.byPath.has(row.change.path) === true) &&
        !(row.change.kind === "new" && !looked.repo.has(row.change.path) && data.seen?.[row.change.path] !== undefined && entry?.sha === data.seen[row.change.path]) &&
        !env.roomWrites.matches(row.change.path, entry?.sha) &&
        !env.draftIn?.holdingRenameSource(row.change.path) &&
        (row.change.from === undefined || !env.draftIn?.holdingRenameSource(row.change.from)) &&
        !env.draftIn?.isPendingTrash(row.change.path) &&
        (row.change.from === undefined || !env.draftIn?.isPendingTrash(row.change.from)) &&
        (env.retryAt.get(changeKey(row.change)) ?? 0) <= ports.now() &&
        env.followed(row, committed, blockedNew)
      );
    },
    newWait: (row) => env.activity.quietInFor(row.change.path, row.change.from),
    ...(edits ? { edits } : {}),
  };
}

export class LaunchBurstWhy {
  private cache: { looked: Looked; paths: ReadonlySet<string> } | null = null;

  why(looked: Looked, path: string, plan: () => OutboundPlan): string | null {
    if (this.cache?.looked !== looked) {
      const preview = plan();
      this.cache = { looked, paths: new Set(preview.burst !== null ? preview.hold.map((item) => item.path) : []) };
    }
    return this.cache.paths.has(path) ? STAY_HELD.flurry : null;
  }
}
