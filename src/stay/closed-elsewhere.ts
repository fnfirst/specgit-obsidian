import type { Looked } from "../changes/model";
import { type DocumentRef, lookedNoticeName } from "../mapping";
import type { End } from "./ends";
import type { StayHolds } from "./holds";
import type { StayNoticeDedupe } from "./notice-dedupe";
import { saidOf } from "./said-of";
import type { StayPorts } from "./types";
import { DRAFT_SAID } from "./words";

const KIND = "closed-elsewhere";

export function tellClosedElsewhere(paths: readonly string[], looked: Looked | null, ports: Pick<StayPorts, "notify" | "openStatus" | "liveBases">, notices: StayNoticeDedupe | undefined): void {
  if (paths.length === 0) return;
  const message = saidOf(ports, paths[0]!, DRAFT_SAID.closedElsewhere(paths.length === 1 ? [lookedNoticeName(looked, paths[0]!)] : paths));
  const action = { label: DRAFT_SAID.closedElsewhereButton, run: () => ports.openStatus?.() };
  if (notices) notices.show(ports, paths.length === 1 ? paths[0]! : "*", KIND, message, action, { lasting: true });
  else ports.notify(message, action, { lasting: true });
}

export function takeBackClosedElsewhere(path: string, holds: StayHolds, notices: StayNoticeDedupe | undefined): void {
  if (holds.editHoldReason(path) === "closedElsewhere") holds.clearEditHold(path);
  notices?.hide(path, KIND);
}

const OVER: ReadonlySet<End> = new Set(["closed", "closedUnnamed", "discarded", "none"]);

export async function leftToTheLiveFile(input: {
  path: string;
  doc: DocumentRef;
  end: End | "unknown";
  prNumber: number | null;
  onMain: boolean;
  ports: Pick<StayPorts, "live" | "discardedInSpecgit">;
  isCurrent: () => boolean;
  forgetSeen: () => void;
  waitEnd: () => void;
}): Promise<boolean> {
  const { path, ports } = input;
  if (input.end === "unknown" || !OVER.has(input.end) || !input.onMain || ports.live?.owns(path) !== true) return false;
  const discarded = await ports.discardedInSpecgit?.(input.doc, input.prNumber);
  if (!input.isCurrent()) return true;
  if (discarded === false || discarded === undefined) return false;
  input.waitEnd();
  if (discarded === null) return true;
  input.forgetSeen();
  await ports.live.waiting.get(path)?.(input.prNumber);
  return true;
}
