import type { RenamedTarget } from "../auth/git-copy";
import { noteName } from "../mapping";
import { renamedBySomeoneElse, renamedOtherNoteWords, renamedThisNoteWords, sameLogin } from "../shared/review-flow";
import { type Draft, draftWriter } from "./draft-state";
import type { StayPorts } from "./types";
import { DRAFT_SAID } from "./words";

export async function renamedWords(ports: Pick<StayPorts, "login" | "documentFor" | "renamedTo" | "activePath">, known: RenamedTarget | undefined, from: string, to: string, draft: Pick<Draft, "by" | "lastBy">): Promise<string> {
  const plain = DRAFT_SAID.renamed(noteName(from), noteName(to));
  if (sameLogin(draftWriter(draft), ports.login())) return plain;
  let by = known?.by;
  const fromDoc = ports.documentFor(from);
  if (by === undefined && fromDoc && ports.renamedTo) {
    const moved = await ports.renamedTo(fromDoc).catch(() => null);
    if (moved !== null && moved !== "unknown") by = moved.by;
  }
  if (!renamedBySomeoneElse(by, ports.login())) return plain;
  const active = ports.activePath?.() ?? null;
  return active !== null && (from === active || to === active) ? renamedThisNoteWords(by, to) : renamedOtherNoteWords(by, noteName(from), to);
}
