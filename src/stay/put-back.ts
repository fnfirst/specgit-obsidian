import type { RenamedTarget } from "../auth/git-copy";
import { hashAlgorithmOfOid } from "../changes/blob-sha";
import { agreedOf, type CacheEntry } from "../changes/cache";
import type { Looked } from "../changes/model";
import { unchangedHere } from "../changes/unchanged-here";
import { type DocumentRef, lookedRenamedNames } from "../mapping";
import type { Activity } from "./activity";
import { rewriteCanvasFileRefsOnRename } from "./canvas-rename";
import { NOTE_PHASE_POLICY, READS_PER_PASS } from "./draft-batch";
import { draftKey } from "./draft-state";
import type { StayHolds } from "./holds";
import { renamedWords } from "./rename-notice";
import type { StayState } from "./state";
import type { StayPorts } from "./types";
import { DRAFT_SAID, renamedNotesWords } from "./words";

const LET_GO_MS = 3 * 60_000;
const LET_GO_TRIES = 3;
const RENAME_HOPS = 5;

interface PutBackEnv {
  ports: StayPorts;
  activity: Activity;
  state: StayState;
  holds: StayHolds;
}

interface Followed {
  here: string;
  there: string;
  entry: CacheEntry;
  left: RenamedTarget | "ended";
}

interface Wait {
  since: number;
  tries: number;
  told: boolean;
  letGo: boolean;
  blocked?: boolean;
}

type Tried = "back" | "exists" | "failed" | "copy" | "elsewhere" | "unknown";

async function whereNow(ports: StayPorts, looked: Looked, there: string, from: DocumentRef, to: DocumentRef): Promise<Followed["left"] | "elsewhere" | "unknown"> {
  let last = from;
  for (let hop = 0; hop < RENAME_HOPS; hop++) {
    const moved = (await ports.renamedTo?.(last)) ?? null;
    if (moved === "unknown") return "unknown";
    if (moved === null) break;
    if (moved.path === to.path) return moved;
    last = { ...from, path: moved.path };
  }
  const stands = last === from ? "unknown" : "elsewhere";
  if (looked.drafts?.level !== true) return stands;
  const review = await ports.reviewOf(last);
  if (review !== "none") return review === "open" ? stands : "unknown";
  const main = await ports.gitFile(last);
  if (main.kind !== "absent") return main.kind === "file" ? stands : "unknown";
  return looked.drafts.byPath.has(there) || (await ports.gitFile(to)).kind === "file" ? "ended" : "unknown";
}

const isOnlyRenamed = (looked: Looked, { there, entry, left }: Followed): boolean => left !== "ended" || entry.sent === undefined || entry.sent === looked.repo.get(there) || entry.sent === looked.drafts?.byPath.get(there)?.blob;
const isCopy = (entry: CacheEntry): boolean => agreedOf(entry) === entry.sha || unchangedHere(entry);

export class PutBack {
  private readonly waits = new Map<string, Wait>();
  private back: Followed[] = [];

  constructor(private readonly env: PutBackEnv) {}

  holds(path: string): boolean {
    return this.waits.get(path)?.letGo !== true;
  }

  isLetGo(path: string): boolean {
    const held = this.waits.get(path);
    return held?.letGo === true && held.blocked === true;
  }

  async run(looked: Looked, current: () => boolean): Promise<{ back: number; waiting: ReadonlySet<string> }> {
    const { ports } = this.env;
    const followed = looked.followed ?? new Map<string, string>();
    for (const path of [...this.waits.keys()]) if (!followed.has(path)) this.waits.delete(path);
    const waiting = new Set<string>();
    const before = this.back.length;
    let asked = 0;
    for (const [here, there] of [...followed].sort(([a], [b]) => this.triesOf(a) - this.triesOf(b))) {
      const entry = looked.files.get(here);
      if (!entry || (!looked.files.has(there) && !looked.repo.has(there)) || ports.bound?.(here) === true || NOTE_PHASE_POLICY[ports.phaseOf(here)].blocksInbound) continue;
      if (this.holds(here)) waiting.add(here);
      if (++asked > READS_PER_PASS) continue;
      const tried = await this.one(looked, here, there, entry, current);
      if (!current()) return { back: 0, waiting };
      if (tried === "elsewhere") waiting.delete(here);
      if (tried !== "back") this.wait(looked, here, there, entry, tried);
    }
    const back = this.back.length - before;
    if (asked <= READS_PER_PASS || back === 0) await this.tell(looked);
    return { back, waiting };
  }

  private triesOf(path: string): number {
    return this.waits.get(path)?.tries ?? 0;
  }

  private wait(looked: Looked, here: string, there: string, entry: CacheEntry, why: Tried): void {
    const { ports } = this.env;
    const held = this.waits.get(here) ?? { since: ports.now(), tries: 0, told: false, letGo: false };
    held.tries++;
    if (why === "exists" || why === "failed") held.blocked = true;
    else if (why === "elsewhere") held.blocked = false;
    this.waits.set(here, held);
    if (why === "copy" || held.tries < LET_GO_TRIES || ports.now() - held.since < LET_GO_MS) return;
    held.letGo ||= !isCopy(entry);
    if (held.told) return;
    held.told = true;
    const names = lookedRenamedNames(looked, here, there);
    if (why === "exists") ports.notify(DRAFT_SAID.renameTaken(...names));
    else if (why === "failed") ports.notify(DRAFT_SAID.renameFailed(...names));
  }

  private async one(looked: Looked, here: string, there: string, entry: CacheEntry, current: () => boolean): Promise<Tried> {
    const { ports } = this.env;
    const [from, to] = [ports.documentFor(here), ports.documentFor(there)];
    if (from === null || to === null || ports.disconnected(from) || ports.disconnected(to)) return "unknown";
    const left = await whereNow(ports, looked, there, from, to);
    if (!current() || left === "unknown") return "unknown";
    if (left === "elsewhere") return "elsewhere";
    const one = { here, there, entry, left };
    const isThere = looked.files.has(there);
    if (isThere && !(isCopy(entry) && isOnlyRenamed(looked, one))) return "elsewhere";
    const tried = await (isThere ? this.dropCopy(one) : this.rename(looked, one));
    if (tried !== "back") return tried;
    ports.agreed(here, null);
    ports.forgetDelete(here);
    this.back.push(one);
    return "back";
  }

  private async rename(looked: Looked, one: Followed): Promise<Tried> {
    const { ports, activity, state } = this.env;
    const { here, there, entry } = one;
    activity.ownWrite(here, there);
    const moved = await ports.vault.rename(here, there);
    if (moved !== "renamed") {
      activity.notWritten(here, there);
      return moved === "exists" ? "exists" : "failed";
    }
    const draft = looked.drafts?.byPath.get(there);
    if (draft && entry.sent !== undefined) ports.agreed(there, { sent: entry.sent, to: draftKey(draft), ...(entry.agreed === undefined ? {} : { agreed: entry.agreed }) });
    else if (isOnlyRenamed(looked, one)) ports.agreed(there, null);
    await rewriteCanvasFileRefsOnRename(ports.vault, activity, state, ports.now(), here, there, (canvas) => looked.drafts?.byPath.has(canvas) === true, hashAlgorithmOfOid(entry.sha));
    return "back";
  }

  private async dropCopy({ here, there, entry }: Followed): Promise<Tried> {
    const { ports, activity, state, holds } = this.env;
    activity.ownWrite(here);
    if (!(await ports.vault.trash(here, entry.sha))) {
      activity.notWritten(here);
      return "copy";
    }
    if (state.data.heldWhy?.[there] === "ended") holds.clearHoldFor(there);
    return "back";
  }

  private async tell(looked: Looked): Promise<void> {
    const { ports } = this.env;
    const back = this.back.splice(0);
    const [one] = back;
    if (back.length > 1) ports.notify(renamedNotesWords(back.length));
    else if (one) ports.notify(one.left === "ended" ? DRAFT_SAID.renamed(...lookedRenamedNames(looked, one.here, one.there)) : await renamedWords(ports, one.left, one.here, one.there, { by: null }, looked));
  }
}
