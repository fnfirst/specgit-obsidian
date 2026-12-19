import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { leadingTab, obsidianWindowsIn } from "../presence";
import { claimsToDrop, hasMergeEvidence, MERGE_CLAIMS_ROOT, type MergeEvidence, mergeClaimOf, type MergeRange, mergeEvidence, readServerMerge, SERVER_MERGES_ROOT, type ServerMerge, writesLikeTwin } from "../shared/review-flow";

const WITHDRAW_ORIGIN = "merge-claim-withdraw";
const CLAIM_ORIGIN = "merge-claim";
const OPEN_CLAIMS_MOST = 4;

interface Written {
  sha: string;
  client: number;
  from: number;
  to: number;
  known: ReadonlyMap<number, number>;
}

interface Run {
  start: number;
  length: number;
}

interface Served extends ServerMerge {
  client: number;
  doubled: ReadonlyMap<string, number>;
}

interface Spoken extends Run {
  client: number;
}

interface Scan {
  mine: Run[];
  fresh: Spoken[];
}

interface MergeWrite {
  end(): void;
}

interface MergeRoom {
  doc: Y.Doc;
  text: Y.Text;
  awareness: Awareness;
}

function extend(runs: Run[], start: number, length: number): void {
  const last = runs.at(-1);
  if (last !== undefined && last.start + last.length === start) last.length += length;
  else runs.push({ start, length });
}

function extendBy(runs: Spoken[], start: number, length: number, client: number): void {
  const last = runs.at(-1);
  if (last !== undefined && last.client === client && last.start + last.length === start) last.length += length;
  else runs.push({ start, length, client });
}

function standsIn(store: Y.Doc["store"], client: number, range: MergeRange): boolean {
  const end = Math.min(range.to, Y.getState(store, client));
  for (let clock = range.from; clock < end; ) {
    const struct: Y.AbstractStruct = Y.getItem(store, Y.createID(client, clock));
    if (struct instanceof Y.Item && !struct.deleted && struct.countable) return true;
    clock = struct.id.clock + struct.length;
  }
  return false;
}

function twinNextTo(text: string, run: Run, scan: Scan, counts: (author: number) => boolean): boolean {
  const words = text.slice(run.start, run.start + run.length);
  const isTwin = (start: number): boolean =>
    start >= 0 &&
    start + run.length <= text.length &&
    text.slice(start, start + run.length) === words &&
    !scan.mine.some((other) => start < other.start + other.length && other.start < start + run.length) &&
    scan.fresh.some((span) => counts(span.client) && span.start <= start && start + run.length <= span.start + span.length);
  return isTwin(run.start - run.length) || isTwin(run.start + run.length);
}

function doublesIn(text: string, piece: string): number[] {
  const at: number[] = [];
  for (let found = text.indexOf(piece + piece); found >= 0; found = text.indexOf(piece + piece, found + 1)) at.push(found);
  return at;
}

function standsBy(spans: readonly Spoken[], start: number, length: number, counts: (author: number) => boolean): boolean {
  return spans.some((span) => counts(span.client) && span.start <= start && start + length <= span.start + span.length);
}

class MergeLedger {
  private readonly open: Written[] = [];
  private readonly served: Served[] = [];
  private queued = false;
  private watching = false;

  constructor(private readonly room: MergeRoom) {
    room.doc.getMap<unknown>(SERVER_MERGES_ROOT).observe(this.onServerMerge);
  }

  private readonly onServerMerge = (event: Y.YMapEvent<unknown>): void => {
    if (event.transaction.local) return;
    const merges = this.room.doc.getMap<unknown>(SERVER_MERGES_ROOT);
    for (const key of event.keysChanged as Set<string>) {
      const merge = readServerMerge(merges.get(key));
      const client = Number(key);
      if (merge !== null && Number.isInteger(client) && client !== this.room.doc.clientID) this.hear(merge, client);
    }
  };

  private hear(merge: ServerMerge, client: number): void {
    if (this.served.some((heard) => heard.client === client && heard.sha === merge.sha)) return;
    const { doc, text, awareness } = this.room;
    const windows = obsidianWindowsIn(awareness);
    const now = String(text.toJSON());
    const spans = this.authors();
    const doubled = new Map(merge.words.map((piece) => [piece, doublesIn(now, piece).filter((at) => standsBy(spans, at, piece.length, (author) => author !== doc.clientID && !windows.has(author)) && standsBy(spans, at + piece.length, piece.length, (author) => author !== doc.clientID && !windows.has(author))).length]));
    this.served.push({ ...merge, client, doubled });
    if (this.served.length > OPEN_CLAIMS_MOST) this.served.shift();
    this.watch();
    this.queue();
  }

  private serverShas(): Set<string> {
    const shas = new Set<string>();
    for (const [key, value] of this.room.doc.getMap<unknown>(SERVER_MERGES_ROOT).entries()) {
      const merge = readServerMerge(value);
      if (merge !== null && key !== String(this.room.doc.clientID)) shas.add(merge.sha);
    }
    return shas;
  }

  begin(sha: string | null | undefined): MergeWrite {
    const { doc } = this.room;
    const client = doc.clientID;
    const claimed = sha !== null && sha !== undefined && sha !== "" ? sha : null;
    if (claimed !== null) this.claim(claimed);
    const from = Y.getState(doc.store, client);
    const known = Y.decodeStateVector(Y.encodeStateVector(doc));
    return {
      end: () => {
        const to = Y.getState(doc.store, client);
        if (claimed === null || to <= from) return;
        this.open.push({ sha: claimed, client, from, to, known });
        if (this.open.length > OPEN_CLAIMS_MOST) this.open.shift();
        this.watch();
        this.queue();
      },
    };
  }

  private claim(sha: string): void {
    const { doc } = this.room;
    const claims = doc.getMap<unknown>(MERGE_CLAIMS_ROOT);
    const own = String(doc.clientID);
    doc.transact(() => {
      claims.set(own, mergeClaimOf("obsidian", sha));
      for (const stale of claimsToDrop([...claims.keys()], new Map(claims.entries()), own, sha)) claims.delete(stale);
    }, CLAIM_ORIGIN);
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.room.doc.getMap<unknown>(MERGE_CLAIMS_ROOT).observe(this.onChange);
    this.room.doc.getMap<unknown>(SERVER_MERGES_ROOT).observe(this.onChange);
    this.room.text.observe(this.onChange);
    this.room.awareness.on("change", this.onChange);
  }

  private readonly onChange = (): void => {
    if (this.open.length > 0 || this.served.length > 0) this.queue();
  };

  private queue(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.takeBack();
    });
  }

  private takeBack(): void {
    const { doc, text, awareness } = this.room;
    const claims = [...doc.getMap<unknown>(MERGE_CLAIMS_ROOT).entries()];
    const served = this.serverShas();
    const claimed: Array<{ written: Written; evidence: MergeEvidence }> = [];
    for (const written of this.open) {
      const heard = mergeEvidence(claims, written.sha, doc.clientID);
      const evidence = { ...heard, tab: this.tabWordsStand(heard) || served.has(written.sha) };
      if (hasMergeEvidence(evidence)) claimed.push({ written, evidence });
    }
    if (leadingTab(awareness)?.hold === "review") return;
    const windows = obsidianWindowsIn(awareness);
    for (const heard of this.served) {
      const evidence = mergeEvidence(claims, heard.sha, heard.client);
      if (evidence.tab) this.cutDoubled(heard, (author) => author !== doc.clientID && writesLikeTwin(evidence, author, windows));
    }
    for (const { written, evidence } of claimed) {
      const scan = this.scan(written);
      if (scan.mine.length === 0) {
        this.forget(written);
        continue;
      }
      const now = text.toJSON();
      const twinned = scan.mine.filter((run) => twinNextTo(now, run, scan, (author) => writesLikeTwin(evidence, author, windows)));
      if (twinned.length === 0) continue;
      doc.transact(() => {
        for (const run of [...twinned].reverse()) text.delete(run.start, run.length);
      }, WITHDRAW_ORIGIN);
      if (twinned.length === scan.mine.length) this.forget(written);
    }
  }

  private cutDoubled(heard: Served, counts: (author: number) => boolean): void {
    const { doc, text } = this.room;
    const now = String(text.toJSON());
    for (const piece of heard.words) {
      const pairs = doublesIn(now, piece);
      if (pairs.length <= (heard.doubled.get(piece) ?? 0)) continue;
      const spans = this.authors();
      const at = pairs.find((found) => standsBy(spans, found, piece.length, counts) && standsBy(spans, found + piece.length, piece.length, counts));
      if (at === undefined) continue;
      doc.transact(() => text.delete(at + piece.length, piece.length), WITHDRAW_ORIGIN);
      return;
    }
  }

  private authors(): Spoken[] {
    const spans: Spoken[] = [];
    let at = 0;
    for (let item = this.room.text._start; item !== null; item = item.right) {
      if (item.deleted || !item.countable) continue;
      extendBy(spans, at, item.length, item.id.client);
      at += item.length;
    }
    return spans;
  }

  private tabWordsStand(evidence: MergeEvidence): boolean {
    const { store } = this.room.doc;
    return [...evidence.lowerTabs, ...evidence.higherTabs].some(([client, ranges]) => ranges.some((range) => standsIn(store, client, range)));
  }

  private forget(written: Written): void {
    const at = this.open.indexOf(written);
    if (at >= 0) this.open.splice(at, 1);
  }

  private scan(written: Written): Scan {
    const scan: Scan = { mine: [], fresh: [] };
    let at = 0;
    for (let item = this.room.text._start; item !== null; item = item.right) {
      if (item.deleted || !item.countable) continue;
      const { client, clock } = item.id;
      const fresh = Math.max(clock, written.known.get(client) ?? 0);
      if (client !== written.client && fresh < clock + item.length) extendBy(scan.fresh, at + (fresh - clock), clock + item.length - fresh, client);
      if (client === written.client) {
        const from = Math.max(clock, written.from);
        const to = Math.min(clock + item.length, written.to);
        if (from < to) extend(scan.mine, at + (from - clock), to - from);
      }
      at += item.length;
    }
    return scan;
  }
}

const ledgers = new WeakMap<Y.Doc, MergeLedger>();

export function mergeLedgerOf(room: MergeRoom): MergeLedger {
  const known = ledgers.get(room.doc);
  if (known !== undefined) return known;
  const made = new MergeLedger(room);
  ledgers.set(room.doc, made);
  return made;
}
