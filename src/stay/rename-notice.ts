import type { RenamedTarget } from "../auth/git-copy";
import type { Looked } from "../changes/model";
import { lookedRenamedNames } from "../mapping";
import { renamedBySomeoneElse, renamedOtherNoteWords, renamedThisNoteWords, sameLogin } from "../shared/review-flow";
import { type Draft, draftWriter } from "./draft-state";
import { saidOf } from "./said-of";
import type { StayPorts } from "./types";
import { DRAFT_SAID } from "./words";

export async function renamedWords(
  ports: Pick<StayPorts, "login" | "documentFor" | "renamedTo" | "activePath" | "liveBases">,
  known: RenamedTarget | undefined,
  from: string,
  to: string,
  draft: Pick<Draft, "by" | "lastBy">,
  looked?: Looked | null,
): Promise<string> {
  const plain = DRAFT_SAID.renamed(...lookedRenamedNames(looked, from, to));
  if (sameLogin(draftWriter(draft), ports.login())) return plain;
  let by = known?.by;
  const fromDoc = ports.documentFor(from);
  if (by === undefined && fromDoc && ports.renamedTo) {
    const moved = await ports.renamedTo(fromDoc).catch(() => null);
    if (moved !== null && moved !== "unknown") by = moved.by;
  }
  if (!renamedBySomeoneElse(by, ports.login())) return plain;
  const active = ports.activePath?.() ?? null;
  return active !== null && (from === active || to === active) ? saidOf(ports, to, renamedThisNoteWords(by, to)) : renamedOtherNoteWords(by, from, to);
}
