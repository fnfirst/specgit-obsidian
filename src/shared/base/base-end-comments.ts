import { isMap, isNode, isPair, isSeq, parseDocument, type Document } from "yaml";
import { baseView } from "./base";
import { collectCommentLines, restoreTail, yamlComments, type YamlCommentToken } from "./base-patch-filters";
import { analyzePiece, isSubsequence, lcsLen, postShallowValid, type SectionDropZone } from "./base-section-notes";
export { isSubsequence };

const blank = (line: string): boolean => line.trim() === "";
const says = (line: string): boolean => !blank(line) && !line.trimStart().startsWith("#");

function meaningOf(text: string): string | null {
  try {
    const doc = parseDocument(text, { logLevel: "silent" });
    return doc.errors.length > 0 ? null : JSON.stringify(doc.toJS({ maxAliasCount: 100 }) ?? null);
  } catch {
    return null;
  }
}

const timesIn = (lines: readonly string[], words: string): number => lines.filter((line) => line.trim() === words || (says(line) && line.trimEnd().endsWith(` ${words}`))).length;

interface Copy {
  at: number;
  next: number;
  beside: boolean;
}

function copiesIn(lines: readonly string[], block: readonly string[]): Copy[] {
  const found: Copy[] = [];
  for (let at = 0; at < lines.length; at++) {
    const beside = says(lines[at]!) && lines[at]!.trimEnd().endsWith(` ${block[0]!}`);
    let met = beside || lines[at]!.trim() === block[0] ? 1 : 0;
    let next = at + 1;
    while (met > 0 && met < block.length && next < lines.length && (blank(lines[next]!) || lines[next]!.trim() === block[met])) {
      if (!blank(lines[next]!)) met += 1;
      next += 1;
    }
    if (met < block.length) continue;
    found.push({ at, next, beside });
    at = next - 1;
  }
  return found;
}

function withoutCopies(lines: readonly string[], copies: readonly Copy[], first: string, blanksAbove: number): string[] {
  const out: string[] = [];
  let from = 0;
  for (const { at, next, beside } of copies) {
    out.push(...lines.slice(from, at));
    if (beside) out.push(lines[at]!.trimEnd().slice(0, -first.length).trimEnd());
    for (let above = 0; !beside && above < blanksAbove && out.length > 0 && blank(out.at(-1)!); above++) out.pop();
    from = next;
  }
  return [...out, ...lines.slice(from)];
}

export function keepEndComments(before: string, written: string): string {
  if (before === written) return written;
  const lines = before.split("\n");
  let from = lines.length;
  while (from > 0 && !says(lines[from - 1]!)) from -= 1;
  if (from === 0) return written;
  for (let at = from; at < lines.length; at++) if (!blank(lines[at]!) && !lines[at]!.startsWith("#")) from = at + 1;
  const end = lines.slice(from);
  const block = end.filter((line) => !blank(line)).map((line) => line.trimEnd());
  if (block.length === 0) return written;
  const now = written.split("\n");
  const above = lines.slice(0, from);
  const added = copiesIn(now, block).slice(copiesIn(above, block).length);
  const body = withoutCopies(now, added, block[0]!, end.findIndex((line) => !blank(line)));
  while (body.length > 0 && blank(body.at(-1)!)) body.pop();
  if (!body.some(says) || block.some((words) => timesIn(body, words) > timesIn(above, words))) return written;
  const candidate = [...body, ...end].join("\n");
  const wanted = meaningOf(written);
  return wanted !== null && meaningOf(candidate) === wanted ? candidate : written;
}

function missingRevivedNotes(
  baseLists: readonly string[][] | null,
  baseRaw: string,
  sideRaw: string,
  places: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[] | undefined,
  sideKey: "ours" | "theirs",
): Map<string, number> | null {
  if (!baseLists || !places) return null;
  const revivedNotes: string[] = [];
  for (const p of places) {
    if (p.revived && p[sideKey] === undefined && p.base !== undefined) {
      revivedNotes.push(...(baseLists[p.base] ?? []));
    }
  }
  if (revivedNotes.length === 0) return null;
  const dropped = new Map<string, number>();
  for (const c of yamlComments(baseView(baseRaw))) dropped.set(c.text, (dropped.get(c.text) ?? 0) + 1);
  for (const c of yamlComments(baseView(sideRaw))) dropped.set(c.text, (dropped.get(c.text) ?? 0) - 1);
  const allowed = new Map<string, number>();
  for (const note of revivedNotes) {
    const rem = dropped.get(note) ?? 0;
    if (rem > 0) {
      allowed.set(note, (allowed.get(note) ?? 0) + 1);
      dropped.set(note, rem - 1);
    }
  }
  return allowed.size > 0 ? allowed : null;
}

export function revivedDroppedKeepNote(
  baseLists: readonly string[][] | null,
  baseRaw: string,
  sideRaw: string,
  places: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[] | undefined,
  sideKey: "ours" | "theirs",
): ((line: string) => boolean) | undefined {
  const allowed = missingRevivedNotes(baseLists, baseRaw, sideRaw, places, sideKey);
  if (!allowed) return undefined;
  return (line: string): boolean => {
    const key = `#${line}`.trim();
    const left = allowed.get(key) ?? 0;
    if (left > 0) {
      allowed.set(key, left - 1);
      return false;
    }
    return true;
  };
}

function consumeMissingLines(comment: string | null | undefined, missing: Map<string, number>): string | null {
  if (!comment) return null;
  const kept: string[] = [];
  for (const line of comment.split("\n")) {
    if (line === "") {
      if (kept.length > 0 && kept.at(-1) !== "") kept.push("");
      continue;
    }
    const key = `#${line}`.trim();
    const left = missing.get(key) ?? 0;
    if (left > 0) {
      if (left > 1) missing.set(key, left - 1);
      else missing.delete(key);
      kept.push(line);
    }
  }
  while (kept.at(-1) === "") kept.pop();
  return kept.length > 0 ? kept.join("\n") : null;
}

function filterNodeToMissing(node: unknown, missing: Map<string, number>): boolean {
  let kept = false;
  if (isNode(node)) {
    const before = consumeMissingLines(node.commentBefore, missing);
    node.commentBefore = before;
    if (before) kept = true;
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      if (filterNodeToMissing(pair.key, missing)) kept = true;
      if (filterNodeToMissing(pair.value, missing)) kept = true;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      if (filterNodeToMissing(item, missing)) kept = true;
    }
  }
  if (isNode(node)) {
    const after = consumeMissingLines(node.comment, missing);
    node.comment = after;
    if (after) kept = true;
  }
  return kept;
}

export function carryRevivedNotesToAdded(
  doc: Document,
  from: readonly (number | null)[],
  places: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[] | undefined,
  side: "ours" | "theirs",
  other: "ours" | "theirs",
  baseLists: readonly string[][] | null,
  baseRaw: string,
  sideRaw: string,
  otherRaw: string,
  broughtNodes: readonly unknown[],
  sameView: (otherIdx: number, mergedIdx: number) => boolean,
  carriedViews?: Map<unknown, string[]>,
): boolean {
  const missing = missingRevivedNotes(baseLists, baseRaw, sideRaw, places, side);
  if (!missing) return false;
  const brought: string[] = [];
  for (const node of broughtNodes) collectCommentLines(node, brought);
  for (const line of brought) {
    const key = `#${line}`.trim();
    const left = missing.get(key) ?? 0;
    if (left > 1) missing.set(key, left - 1);
    else if (left === 1) missing.delete(key);
  }
  if (missing.size === 0) return false;
  const otherDoc = parseDocument(baseView(otherRaw));
  const otherSeq = otherDoc.get("views", true);
  if (!isSeq(otherSeq)) return false;
  const curSeq = doc.get("views", true);
  let changed = false;
  for (let j = 0; j < from.length && missing.size > 0; j += 1) {
    const place = places?.[j];
    if (!place || place.revived || place.base !== undefined) continue;
    const otherIdx = place[other];
    if (otherIdx === undefined) continue;
    const srcNode = otherSeq.items[otherIdx];
    if (!isMap(srcNode)) continue;
    const nodeLines: string[] = [];
    collectCommentLines(srcNode, nodeLines);
    if (!nodeLines.some((line) => missing.has(`#${line}`.trim()))) continue;
    if (from[j] === null && sameView(otherIdx, j)) {
      const copy = srcNode.clone();
      if (filterNodeToMissing(copy, missing)) {
        doc.setIn(["views", j], copy);
        changed = true;
      }
    } else {
      const target = doc.getIn(["views", j], true);
      if (isMap(target)) {
        const tail = consumeMissingLines(nodeLines.join("\n"), missing);
        if (tail) {
          if (from[j] !== null && target.flow && carriedViews) {
            const extra = tail.split("\n").filter((line) => line !== "");
            carriedViews.set(target, [...(carriedViews.get(target) ?? []), ...extra]);
          } else {
            target.comment = target.comment ? `${target.comment}\n${tail}` : tail;
            if (from[j] !== null && carriedViews && !carriedViews.has(target)) carriedViews.set(target, []);
          }
          changed = true;
        }
      }
    }
  }
  if (missing.size > 0 && otherSeq.comment) {
    const tail = consumeMissingLines(otherSeq.comment, missing);
    if (tail && isSeq(curSeq)) {
      curSeq.comment = curSeq.comment ? `${curSeq.comment}\n${tail}` : tail;
      changed = true;
    }
  }
  if (missing.size > 0 && otherDoc.comment) {
    const tail = consumeMissingLines(otherDoc.comment, missing);
    if (tail) {
      doc.comment = doc.comment ? `${doc.comment}\n${tail}` : tail;
      changed = true;
    }
  }
  return changed;
}

export function appendCarriedNotes(piece: string, notes: readonly string[] | undefined): string {
  if (!notes || notes.length === 0) return piece;
  const ls = piece.replace(/\n$/, "").split("\n");
  const dashLine = ls.find((line) => /^[ \t]*-(?:$|[ \t])/.test(line));
  const pad = " ".repeat((dashLine ? dashLine.indexOf("-") : 0) + 2);
  const head = piece.endsWith("\n") ? piece : `${piece}\n`;
  return `${head}${notes.map((line) => (line === " " ? `${pad}#\n` : `${pad}#${line}\n`)).join("")}`;
}

export function takeClaimedDocComment(doc: Document, shown: string, docEnd: number, viewsEnd: number): string[] {
  if (!doc.comment || viewsEnd <= docEnd) return [];
  const claimed = yamlComments(shown).filter((c) => c.offset >= docEnd && c.offset < viewsEnd);
  if (claimed.length === 0) return [];
  const lines = doc.comment.split("\n");
  let idx = 0;
  let matched = 0;
  const moved: string[] = [];
  while (idx < lines.length && matched < claimed.length) {
    const line = lines[idx]!;
    if (line === "") {
      if (moved.length > 0) moved.push("");
      idx += 1;
      continue;
    }
    if (`#${line}`.trim() !== claimed[matched]!.text) return [];
    moved.push(line);
    matched += 1;
    idx += 1;
  }
  if (matched !== claimed.length) return [];
  while (idx < lines.length && lines[idx] === "") idx += 1;
  const rest = lines.slice(idx).join("\n");
  doc.comment = rest !== "" ? rest : null;
  return [moved.join("\n")];
}

function trailingBlock(text: string, unwrapOneBracket: boolean): { notes: string[]; raw: string } | null {
  const found = yamlComments(text);
  if (found.length === 0) return null;
  const popped: Array<{ token: YamlCommentToken; lineStart: number; lineEnd: number; line: string }> = [];
  let end = text.length;
  let bracketsLeft = unwrapOneBracket ? 1 : 0;
  let allowComma = false;
  for (let i = found.length - 1; i >= 0; i -= 1) {
    const last = found[i]!;
    const trimmed = text.slice(last.end, end).trim();
    if (trimmed !== "") {
      if (allowComma && trimmed === ",") allowComma = false;
      else if (bracketsLeft > 0 && /^,?\s*\]$/.test(trimmed)) {
        bracketsLeft -= 1;
        allowComma = !trimmed.startsWith(",");
      } else break;
    }
    const lineStart = text.lastIndexOf("\n", last.offset - 1) + 1;
    const rawLineEnd = text.indexOf("\n", last.end);
    const lineEnd = rawLineEnd < 0 ? text.length : rawLineEnd;
    const beforeRaw = text.slice(lineStart, last.offset);
    if (beforeRaw.trim() !== "") {
      const m = /^([ \t]*)(,?[ \t]*\])([ \t]*)$/.exec(beforeRaw);
      if (bracketsLeft > 0 && m) {
        bracketsLeft -= 1;
        allowComma = !m[2]!.startsWith(",");
        popped.push({
          token: last,
          lineStart,
          lineEnd,
          line: `${m[1]!}${" ".repeat(m[2]!.length)}${m[3]!}${text.slice(last.offset, lineEnd)}\n`,
        });
        end = lineStart;
        continue;
      }
      break;
    }
    popped.push({ token: last, lineStart, lineEnd, line: `${text.slice(lineStart, lineEnd)}\n` });
    end = lineStart;
  }
  if (popped.length === 0) return null;
  popped.reverse();
  let leadStart = popped[0]!.lineStart;
  while (leadStart > 0) {
    const above = leadStart <= 1 ? 0 : text.lastIndexOf("\n", leadStart - 2) + 1;
    if (text.slice(above, leadStart - 1).trim() !== "") break;
    leadStart = above;
  }
  let raw = text.slice(leadStart, popped[0]!.lineStart) + popped[0]!.line;
  for (let i = 1; i < popped.length; i += 1) {
    const prev = popped[i - 1]!;
    const cur = popped[i]!;
    const gap = text.slice(Math.min(text.length, prev.lineEnd + 1), cur.lineStart);
    if (gap.trim() === "") raw += gap;
    raw += cur.line;
  }
  return { notes: popped.map((entry) => entry.token.raw), raw };
}

export function restoreEndTail(written: string, origBytes: string, comments?: readonly string[], unwrapOneBracket = false): string {
  const block = trailingBlock(origBytes, unwrapOneBracket);
  if (comments && comments.length > 0) {
    const direct = restoreTail(written, origBytes, comments);
    if (direct !== written) return direct;
    if (!block) return written;
    const want = comments.flatMap((c) => c.split("\n")).filter((line) => line !== "").map((line) => line.trim());
    const got = block.notes.map((line) => line.trim());
    return want.length === got.length && want.every((line, idx) => line === got[idx]) ? restoreTail(written, origBytes, comments, block.raw) : written;
  }
  return block ? restoreTail(written, origBytes, block.notes, block.raw) : written;
}

function matchOrderedSlice(note: string, pieceNotes: readonly string[], pool: ReadonlyMap<string, number>): string[] | null {
  for (let start = 0; start < pieceNotes.length; start += 1) {
    if (!note.startsWith(pieceNotes[start]!)) continue;
    const used = new Map<string, number>();
    let pos = 0;
    const picked: string[] = [];
    for (let i = start; i < pieceNotes.length; i += 1) {
      const item = pieceNotes[i]!;
      const avail = pool.get(item) ?? 0;
      const took = used.get(item) ?? 0;
      if (took >= avail) break;
      if (picked.length > 0) {
        const sepStart = pos;
        while (pos < note.length && (note[pos] === " " || note[pos] === "\t")) pos += 1;
        if (pos === sepStart) break;
      }
      if (!note.startsWith(item, pos)) break;
      used.set(item, took + 1);
      picked.push(item);
      pos += item.length;
      if (pos === note.length) return picked;
    }
  }
  return null;
}

function splitJoinedNote(note: string, pool: Map<string, number>, known: ReadonlySet<string>): string[] | null {
  const starts = [0];
  for (const m of note.matchAll(/[ \t]+(?=#)/g)) starts.push(m.index + m[0].length);
  const n = starts.length;
  if (n <= 1) return null;
  const endOf = (idx: number): number => (idx < n ? starts[idx]! : note.length);
  const keyIndex = new Map<string, number>();
  const counts: number[] = [];
  const keySegs: number[] = [];
  const firstPos: number[] = [];
  const lastPos: number[] = [];
  const edges: Array<Array<{ b: number; text: string; kIdx: number }>> = Array.from({ length: n }, (_, a) => {
    const list: Array<{ b: number; text: string; kIdx: number }> = [];
    for (let b = n; b > a; b -= 1) {
      const text = note.slice(starts[a], endOf(b)).trimEnd();
      if (!known.has(text)) continue;
      let kIdx = keyIndex.get(text) ?? -1;
      if (kIdx < 0) {
        const avail = pool.get(text) ?? 0;
        if (avail > 0) {
          kIdx = counts.length;
          keyIndex.set(text, kIdx);
          counts.push(avail);
          keySegs.push(b - a);
          firstPos.push(a);
          lastPos.push(a);
        }
      } else {
        if (a < firstPos[kIdx]!) firstPos[kIdx] = a;
        if (a > lastPos[kIdx]!) lastPos[kIdx] = a;
      }
      list.push({ b, text, kIdx });
    }
    return list;
  });
  if (edges.every((list) => list.length === 0)) return null;
  const maxPoolSegs = new Array<number>(n + 1).fill(0);
  const maxKnownSegs = new Array<number>(n + 1).fill(0);
  for (let a = n - 1; a >= 0; a -= 1) {
    let mp = maxPoolSegs[a + 1]!;
    let mk = maxKnownSegs[a + 1]!;
    for (const { b, kIdx } of edges[a]!) {
      const segs = b - a;
      if (kIdx >= 0) mp = Math.max(mp, segs + maxPoolSegs[b]!);
      mk = Math.max(mk, segs + maxKnownSegs[b]!);
    }
    maxPoolSegs[a] = mp;
    maxKnownSegs[a] = mk;
  }
  for (let a = 0; a < n; a += 1) {
    edges[a]!.sort((x, y) => (y.b - a + maxPoolSegs[y.b]!) - (x.b - a + maxPoolSegs[x.b]!) || y.b - x.b);
  }
  const keyCount = counts.length;
  const futureOcc: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(keyCount).fill(0));
  for (let a = n - 1; a >= 0; a -= 1) {
    const row = futureOcc[a]!;
    const nextRow = futureOcc[a + 1]!;
    for (let k = 0; k < keyCount; k += 1) row[k] = nextRow[k]!;
    for (const { kIdx } of edges[a]!) if (kIdx >= 0) row[kIdx] = row[kIdx]! + 1;
  }
  const liveKeys: number[][] = Array.from({ length: n + 1 }, (_, a) => {
    const keys: number[] = [];
    for (let k = 0; k < keyCount; k += 1) if (lastPos[k]! >= a) keys.push(k);
    return keys;
  });
  const crossingKeys: number[][] = Array.from({ length: n + 1 }, (_, a) => {
    const keys: number[] = [];
    for (let k = 0; k < keyCount; k += 1) if (firstPos[k]! < a && lastPos[k]! >= a) keys.push(k);
    return keys;
  });
  const livePoolBound = (a: number): number => {
    let sum = 0;
    const occ = futureOcc[a]!;
    for (const k of liveKeys[a]!) {
      const c = counts[k]!;
      if (c > 0) sum += Math.min(c, occ[k]!) * keySegs[k]!;
    }
    return Math.min(maxPoolSegs[a]!, sum);
  };
  const targetRemSegs = livePoolBound(0);
  const targetMatchedSegs = maxKnownSegs[0]!;
  let bestRemSegs = 0;
  let bestMatchedSegs = 0;
  let bestSteps: Array<{ a: number; b: number; text: string | null }> | null = null;
  const cur: Array<{ a: number; b: number; text: string | null }> = [];
  const seen = new Map<string, number>();
  let budget = 16384;
  const dfs = (a: number, remSegs: number, matchedSegs: number): void => {
    if (bestRemSegs === targetRemSegs && bestMatchedSegs === targetMatchedSegs && bestSteps !== null) return;
    if (a === n) {
      if (matchedSegs > 0 && (remSegs > bestRemSegs || (remSegs === bestRemSegs && matchedSegs > bestMatchedSegs))) {
        bestRemSegs = remSegs;
        bestMatchedSegs = matchedSegs;
        bestSteps = [...cur];
      }
      return;
    }
    const remPool = livePoolBound(a);
    if (remSegs + remPool < bestRemSegs) return;
    if (remSegs + remPool === bestRemSegs && matchedSegs + maxKnownSegs[a]! <= bestMatchedSegs) return;
    const stateKey = `${a}:${crossingKeys[a]!.map((k) => counts[k]!).join(",")}`;
    const score = remSegs * (n + 1) + matchedSegs;
    const prevScore = seen.get(stateKey);
    if (prevScore !== undefined && prevScore >= score) return;
    seen.set(stateKey, score);
    if (budget <= 0) return;
    budget -= 1;
    const list = edges[a]!;
    for (const pass of [true, false]) {
      for (const { b, text, kIdx } of list) {
        const hasPool = kIdx >= 0 && counts[kIdx]! > 0;
        if (hasPool !== pass) continue;
        if (pass) counts[kIdx]! -= 1;
        cur.push({ a, b, text });
        dfs(b, remSegs + (pass ? b - a : 0), matchedSegs + (b - a));
        cur.pop();
        if (pass) counts[kIdx]! += 1;
        if (bestRemSegs === targetRemSegs && bestMatchedSegs === targetMatchedSegs && bestSteps !== null) return;
      }
    }
    cur.push({ a, b: a + 1, text: null });
    dfs(a + 1, remSegs, matchedSegs);
    cur.pop();
  };
  dfs(0, 0, 0);
  if (!bestSteps) return null;
  const out: string[] = [];
  let missStart = -1;
  for (const step of bestSteps as Array<{ a: number; b: number; text: string | null }>) {
    if (step.text === null) {
      if (missStart < 0) missStart = step.a;
      continue;
    }
    if (missStart >= 0) {
      out.push(note.slice(starts[missStart], endOf(step.a)).trimEnd());
      missStart = -1;
    }
    out.push(step.text);
  }
  if (missStart >= 0) out.push(note.slice(starts[missStart], note.length).trimEnd());
  return out;
}

export function expandWrittenNotes(pieceNotes: readonly string[], writtenNotes: readonly string[]): string[] {
  const pool = new Map<string, number>();
  for (const note of pieceNotes) pool.set(note, (pool.get(note) ?? 0) + 1);
  const known = new Set(pieceNotes);
  const take = (key: string): void => {
    const left = pool.get(key) ?? 0;
    if (left > 1) pool.set(key, left - 1);
    else pool.delete(key);
  };
  const exact = writtenNotes.map((note) => {
    if (!pool.has(note)) return false;
    take(note);
    return true;
  });
  const out: string[] = [];
  for (let i = 0; i < writtenNotes.length; i += 1) {
    const note = writtenNotes[i]!;
    if (exact[i]) {
      out.push(note);
      continue;
    }
    const parts = matchOrderedSlice(note, pieceNotes, pool) ?? splitJoinedNote(note, pool, known);
    if (parts) {
      for (const part of parts) if (pool.has(part)) take(part);
      out.push(...parts);
    } else {
      out.push(note);
    }
  }
  return out;
}

function rightmostDeepAnchor(
  origTail: readonly YamlCommentToken[],
  defaultIdx: number,
  maxIndent: number,
  peerBefore: readonly YamlCommentToken[],
  prevIndent: number,
  keyOf: (c: YamlCommentToken) => string,
  postShallow: readonly (string | null)[],
  origAfter: readonly string[],
  peerAfterShallow: readonly string[],
  afterMinMatch: number,
): { anchorA: number; anchorB: number } {
  const origDeeps = origTail.slice(0, defaultIdx).flatMap((c, idx) => (c.indent > maxIndent ? [{ idx, text: c.text }] : []));
  const peerDeeps = peerBefore.flatMap((c, idx) => (c.indent > prevIndent ? [{ idx, text: c.text }] : []));
  const [m, n] = [origDeeps.length, peerDeeps.length];
  if (m === 0 || n === 0) return { anchorA: -1, anchorB: -1 };
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i < m; i += 1) {
    for (let j = 0; j < n; j += 1) dp[i + 1]![j + 1] = origDeeps[i]!.text === peerDeeps[j]!.text ? dp[i]![j]! + 1 : Math.max(dp[i]![j + 1]!, dp[i + 1]![j]!);
  }
  const maxLen = dp[m]![n]!;
  if (maxLen === 0) return { anchorA: -1, anchorB: -1 };
  const sh = (list: readonly YamlCommentToken[], lim: number) => list.filter((c) => c.indent <= lim).map(keyOf);
  const deficit = new Map<string, number>();
  for (const k of sh(peerBefore, prevIndent)) deficit.set(k, (deficit.get(k) ?? 0) + 1);
  for (const k of sh(origTail.slice(0, defaultIdx), maxIndent)) deficit.set(k, Math.max(0, (deficit.get(k) ?? 0) - 1));
  let [bestA, bestB, bestTot, bestIn] = [-1, -1, -1, -1];
  for (let j = n - 1; j >= 0; j -= 1) {
    for (let i = 0; i < m; i += 1) {
      if (origDeeps[i]!.text !== peerDeeps[j]!.text || dp[i]![j]! + 1 !== maxLen) continue;
      const [a, b] = [origDeeps[i]!.idx, peerDeeps[j]!.idx];
      const [aSh, bSh] = [sh(origTail.slice(a + 1, defaultIdx), maxIndent), sh(peerBefore.slice(b + 1), prevIndent)];
      const inBounds = lcsLen(aSh, bSh);
      const { bestPost } = postShallowValid(aSh, bSh, postShallow, origAfter, peerAfterShallow, defaultIdx, afterMinMatch);
      const post = bestPost.prefix.some((k) => (deficit.get(k) ?? 0) > 0) ? bestPost.lcs : inBounds;
      const tot = lcsLen(sh(origTail.slice(0, a), maxIndent), sh(peerBefore.slice(0, b), prevIndent)) + post;
      if (tot > bestTot || (tot === bestTot && inBounds > bestIn)) [bestA, bestB, bestTot, bestIn] = [a, b, tot, inBounds];
    }
    if (bestA >= 0) break;
  }
  return { anchorA: bestA, anchorB: bestB };
}

export function choosePeerSplit(
  origTail: readonly YamlCommentToken[],
  defaultIdx: number,
  maxIndent: number,
  split: { before: readonly YamlCommentToken[]; after: readonly YamlCommentToken[]; prevIndent: number; lastIndent: number },
  revived: boolean,
): { bestS: number; bestMatch: number } {
  const [origTexts, beforeTexts, afterTexts] = [origTail.map((c) => c.text), split.before.map((c) => c.text), split.after.map((c) => c.text)];
  const [splitBeforeZero, splitAfterZero] = [maxIndent > 0 && split.prevIndent > 0, maxIndent > 0 && split.lastIndent > 0];
  const shallowKey = (c: YamlCommentToken, splitZero: boolean): string => `${splitZero && c.indent === 0 ? 0 : 1}:${c.text}`;
  const postShallow = revived ? origTail.slice(defaultIdx).map((c) => (c.indent <= maxIndent ? shallowKey(c, splitBeforeZero) : null)) : [];
  const peerAfterShallow = revived ? split.after.filter((c) => c.indent <= split.lastIndent).map((c) => shallowKey(c, splitAfterZero)) : [];
  const origAfter = revived ? origTail.map((c) => shallowKey(c, splitAfterZero)) : origTexts;
  const afterMinMatch = revived ? lcsLen(origAfter.slice(defaultIdx), peerAfterShallow) : 0;
  const { anchorA, anchorB } = revived && defaultIdx > 0
    ? rightmostDeepAnchor(origTail, defaultIdx, maxIndent, split.before, split.prevIndent, (c) => shallowKey(c, splitBeforeZero), postShallow, origAfter, peerAfterShallow, afterMinMatch)
    : { anchorA: -1, anchorB: -1 };
  const aShallow = revived && defaultIdx > 0
    ? origTail.slice(anchorA + 1, defaultIdx).filter((c) => c.indent <= maxIndent).map((c) => shallowKey(c, splitBeforeZero))
    : [];
  const bShallow = revived
    ? split.before.slice(anchorB + 1).filter((c) => c.indent <= split.prevIndent).map((c) => shallowKey(c, splitBeforeZero))
    : [];
  const { validPrefixAt } = revived
    ? postShallowValid(aShallow, bShallow, postShallow, origAfter, peerAfterShallow, defaultIdx, afterMinMatch)
    : { validPrefixAt: () => [] as string[] };
  let [bestS, bestMatch, bestDist, bestDef] = [defaultIdx, -1, Infinity, Infinity];
  for (let s = revived ? defaultIdx : 0; s <= origTail.length; s += 1) {
    if (revived && s > defaultIdx && validPrefixAt(s) === null) continue;
    const match = lcsLen(origTexts.slice(0, s), beforeTexts) + (revived ? lcsLen(origAfter.slice(s), peerAfterShallow) : lcsLen(origTexts.slice(s), afterTexts));
    const dist = Math.abs(s - split.before.length) + Math.abs(origTail.length - s - split.after.length);
    const def = Math.abs(s - defaultIdx);
    if (match > bestMatch || (match === bestMatch && (dist < bestDist || (dist === bestDist && def < bestDef)))) {
      [bestS, bestMatch, bestDist, bestDef] = [s, match, dist, def];
    }
  }
  return { bestS, bestMatch };
}

export interface ViewBoundary {
  lead: string[];
  trail: string[];
}

export function viewBoundariesOf(side: { shown: string; starts: readonly number[]; end: number; pieces: readonly string[] }): ViewBoundary[] {
  const found = yamlComments(side.shown);
  return side.starts.map((from, index) => {
    const to = side.starts[index + 1] ?? side.end;
    const { first: firstYaml, last: lastYaml } = analyzePiece(side.pieces[index]!);
    const baseLine = side.shown.slice(0, from).split("\n").length - 1;
    const lead: string[] = [];
    const trail: string[] = [];
    for (const c of found) {
      if (c.offset < from || c.offset >= to) continue;
      const ls = side.shown.lastIndexOf("\n", c.offset - 1) + 1;
      if (side.shown.slice(ls, c.offset).trim() !== "") continue;
      const rel = side.shown.slice(0, c.offset).split("\n").length - 1 - baseLine;
      if (firstYaml >= 0 && rel < firstYaml) lead.push(c.text);
      else if (rel > lastYaml) trail.push(c.text);
    }
    return { lead, trail };
  });
}

interface RevivedGap {
  remover: "ours" | "theirs";
  prevInR: number;
  nextInR: number;
  notes: ReadonlySet<string>;
}

export function revivedGaps(
  places: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[],
  owned: readonly (readonly [readonly string[], readonly string[]])[],
  pieceNotes: readonly (readonly string[])[],
  baseLists: readonly (readonly string[])[] | null,
  baseSuffix: readonly string[],
  toSide: { ours: readonly (number | null)[]; theirs: readonly (number | null)[] },
): RevivedGap[] {
  return places.flatMap((rv, j) => {
    if (!rv.revived || rv.base === undefined) return [];
    const remover: "ours" | "theirs" = rv.ours === undefined ? "ours" : "theirs";
    let prevInR = -1;
    let nextInR = Infinity;
    const sideMap = toSide[remover];
    for (let bi = 0; bi < sideMap.length; bi += 1) {
      const qIdx = sideMap[bi];
      if (qIdx === null || qIdx === undefined) continue;
      if (bi < rv.base && qIdx > prevInR) prevInR = qIdx;
      if (bi > rv.base && qIdx < nextInR) nextInR = qIdx;
    }
    const curNotes = [...pieceNotes[j]!, ...owned[j]![0], ...owned[j]![1]];
    let notes: Set<string>;
    if (baseLists) {
      const baseSet = new Set(baseLists[rv.base] ?? []);
      if (rv.base === baseLists.length - 1) for (const s of baseSuffix) baseSet.add(s);
      notes = new Set(curNotes.filter((n) => baseSet.has(n)));
    } else {
      notes = new Set(curNotes);
    }
    return [{ remover, prevInR, nextInR, notes }];
  });
}

export function suffixAllowance(
  gaps: readonly RevivedGap[],
  suffixOwned: readonly [readonly string[], readonly string[]],
  comment: string,
): number {
  const s0 = suffixOwned[0].filter((one) => one === comment).length;
  const s1 = suffixOwned[1].filter((one) => one === comment).length;
  const relevant = gaps.filter((g) => g.notes.has(comment));
  const tailOurs = relevant.some((g) => g.nextInR === Infinity && g.remover === "ours");
  const tailTheirs = relevant.some((g) => g.nextInR === Infinity && g.remover === "theirs");
  if (tailOurs && tailTheirs) return Math.min(s0, s1);
  if (tailOurs) return s1;
  if (tailTheirs) return s0;
  return Math.max(s0, s1);
}

interface RevivedViewLines {
  j: number;
  lead: Set<number>;
  trail: Set<number>;
}

interface LineEdge {
  k: number;
  side: "lead" | "trail";
}

export function collectViewLines(
  places: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[],
  pieces: readonly string[],
  firstLine: (j: number) => number,
  owned: readonly (readonly [readonly string[], readonly string[]])[],
  pieceNotes: readonly (readonly string[])[],
) {
  const above = (piece: string): string => piece.slice(0, Math.max(0, piece.search(/^[ \t]*-/m)));
  const commentsIn = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("#"));
  const lineEdges = new Map<number, LineEdge>();
  const revived = new Set<number>();
  const revivedViews: RevivedViewLines[] = [];
  const carried = new Set<number>();
  const revivedNotes = new Set<string>();
  places.forEach((place, j) => {
    const piece = pieces[j]!;
    const { lines: pLines, first: firstYaml, last: lastYaml } = analyzePiece(piece);
    const baseLine = firstLine(j);
    for (let at = 0; at < pLines.length; at += 1) {
      if (firstYaml >= 0 && at < firstYaml) lineEdges.set(baseLine + at, { k: j, side: "lead" });
      else if (at > lastYaml) lineEdges.set(baseLine + at, { k: j, side: "trail" });
    }
    if (!place.revived) return;
    for (const note of [...pieceNotes[j]!, ...owned[j]![0], ...owned[j]![1]]) revivedNotes.add(note);
    const [remover, keeper] = place.ours === undefined ? (["ours", "theirs"] as const) : (["theirs", "ours"] as const);
    const replacements = places.flatMap((next, k) => (!next.revived && next[remover] !== undefined && next[keeper] === undefined ? commentsIn(above(pieces[k]!)) : []));
    const lead = new Set<number>();
    const trail = new Set<number>();
    pLines.forEach((line, at) => {
      const lineIdx = baseLine + at;
      revived.add(lineIdx);
      if (firstYaml >= 0 && at < firstYaml) lead.add(lineIdx);
      if (at > lastYaml) trail.add(lineIdx);
      if (at < above(piece).split("\n").length - 1 && replacements.includes(line.trim())) carried.add(lineIdx);
    });
    revivedViews.push({ j, lead, trail });
  });
  return { lineEdges, revived, revivedViews, carried, revivedNotes };
}

export function pickRevivedDrops(
  comment: string,
  at: readonly number[],
  globalDup: number,
  places: readonly { base?: number; ours?: number; theirs?: number; revived?: boolean }[],
  files: readonly [readonly string[], readonly string[], readonly string[]],
  owned: readonly (readonly [readonly string[], readonly string[]])[],
  boundaryOwned: readonly (readonly [ViewBoundary, ViewBoundary])[],
  suffixOwned: readonly [readonly string[], readonly string[]],
  gaps: readonly RevivedGap[],
  pieceNotes: readonly (readonly string[])[],
  lineEdges: ReadonlyMap<number, LineEdge>,
  revived: ReadonlySet<number>,
  insideBody: ReadonlySet<number>,
  revivedViews: readonly RevivedViewLines[],
  sectionZones: readonly SectionDropZone[] = [],
  suffixFloorOverride?: number,
  maxSectionDrop?: number,
): number[] {
  if (globalDup <= 0) return [];
  const times = (list: readonly string[]): number => list.filter((one) => one === comment).length;
  const relevantGaps = gaps.filter((gap) => gap.notes.has(comment));
  const out: number[] = [];
  let left = globalDup;
  for (const rv of revivedViews) {
    if (left <= 0) break;
    const ownExcess = Math.max(0, times(pieceNotes[rv.j]!) - Math.max(times(owned[rv.j]![0]), times(owned[rv.j]![1])));
    if (ownExcess <= 0) continue;
    const edgeAt = [...at.filter((idx) => rv.trail.has(idx)).reverse(), ...at.filter((idx) => rv.lead.has(idx)).reverse()];
    for (const index of edgeAt.slice(0, Math.min(left, ownExcess, edgeAt.length))) {
      out.push(index);
      left -= 1;
    }
  }
  const nonRevived = at.filter((idx) => !revived.has(idx) && !insideBody.has(idx));
  const byView = new Map<number, Array<{ idx: number; side: "lead" | "trail" }>>();
  const suffixAt: number[] = [];
  for (const idx of nonRevived) {
    const edge = lineEdges.get(idx);
    if (!edge) suffixAt.push(idx);
    else {
      const list = byView.get(edge.k);
      if (list) list.push({ idx, side: edge.side });
      else byView.set(edge.k, [{ idx, side: edge.side }]);
    }
  }
  for (const [k, entries] of byView) {
    if (left <= 0) break;
    const place = places[k];
    if (!place) continue;
    let leadEligible = false;
    let trailEligible = false;
    for (const gap of relevantGaps) {
      const idxInR = place[gap.remover];
      if (idxInR === undefined) continue;
      if (place.base !== undefined) {
        if (idxInR === gap.prevInR) trailEligible = true;
        if (idxInR === gap.nextInR) leadEligible = true;
      } else if (place.ours === undefined || place.theirs === undefined) {
        if (idxInR > gap.prevInR && idxInR < gap.nextInR) {
          leadEligible = true;
          trailEligible = true;
        }
      }
    }
    if (place.base !== undefined) {
      const dropEdge = (side: "lead" | "trail", eligibleEdge: boolean): void => {
        if (!eligibleEdge || left <= 0) return;
        const edgeIndices = entries.filter((entry) => entry.side === side).map((entry) => entry.idx);
        if (edgeIndices.length === 0) return;
        const baseEdge = Math.min(times(boundaryOwned[k]![0][side]), times(boundaryOwned[k]![1][side]));
        const cap = Math.max(0, edgeIndices.length - baseEdge);
        for (const index of edgeIndices.slice(0, Math.min(left, cap))) {
          out.push(index);
          left -= 1;
        }
      };
      dropEdge("lead", leadEligible);
      dropEdge("trail", trailEligible);
    } else if (place.ours === undefined || place.theirs === undefined) {
      const eligible = entries
        .filter((entry) => (entry.side === "lead" ? leadEligible : trailEligible))
        .map((entry) => entry.idx);
      const bodyCount = times(pieceNotes[k]!) - entries.length;
      const sideFiles = place.ours !== undefined ? files[1] : files[2];
      if (eligible.length > 0 && bodyCount === 0 && times(sideFiles) <= times(files[0])) {
        for (const index of eligible.slice(0, Math.min(left, eligible.length))) {
          out.push(index);
          left -= 1;
        }
      }
    }
  }
  let budget = maxSectionDrop ?? left;
  const takeZone = (z: SectionDropZone): void => {
    if (left <= 0 || budget <= 0) return;
    const take = Math.min(left, budget, z.cap, z.at.length);
    for (const index of z.at.slice(0, take)) {
      out.push(index);
      left -= 1;
      budget -= 1;
    }
  };
  for (const z of sectionZones) if (z.postEof) takeZone(z);
  const hasTailRevived = relevantGaps.some((gap) => gap.nextInR === Infinity);
  if (hasTailRevived && suffixAt.length > 0 && left > 0 && budget > 0) {
    const suffixFloor = suffixFloorOverride ?? suffixAllowance(relevantGaps, suffixOwned, comment);
    const take = Math.min(left, budget, Math.max(0, suffixAt.length - suffixFloor));
    for (const index of suffixAt.slice(0, take)) {
      out.push(index);
      left -= 1;
      budget -= 1;
    }
  }
  for (const z of sectionZones) if (!z.postEof) takeZone(z);
  return out;
}

function splitDashPrefix(piece: string): { before: string[]; head: string; dashCol: number; valIndent: number; headNotes: string[]; rest: string } | null {
  const ls = piece.replace(/\n$/, "").split("\n");
  const dashLine = ls.findIndex((line) => /^[ \t]*-(?:$|[ \t])/.test(line));
  if (dashLine < 0) return null;
  const dashCol = ls[dashLine]!.indexOf("-");
  const firstAfterDash = ls[dashLine]!.replace(/^[ \t]*-/, "");
  const inlineNote = /(?:^|[ \t])(#.*)$/.exec(firstAfterDash);
  const beforeInline = inlineNote ? firstAfterDash.slice(0, inlineNote.index).trim() : firstAfterDash.trim();
  const isAnchorOrTagOnly = (s: string): boolean => s === "" || /^(?:(?:&|!)\S+[ \t]*)+$/.test(s);
  if (!isAnchorOrTagOnly(beforeInline)) {
    const valCol = dashCol + 1 + (firstAfterDash.length - firstAfterDash.trimStart().length);
    const beforeStr = ls.slice(0, dashLine).map((l) => `${l}\n`).join("");
    const head = ls[dashLine]!.slice(0, valCol);
    return { before: ls.slice(0, dashLine), head, dashCol, valIndent: valCol, headNotes: [], rest: piece.slice(beforeStr.length + head.length) };
  }
  const headNotes: string[] = [];
  if (inlineNote) headNotes.push(inlineNote[1]!.trim());
  let headEndLine = dashLine + 1;
  while (headEndLine < ls.length) {
    const t = ls[headEndLine]!.trim();
    if (t === "") { headEndLine += 1; continue; }
    if (t.startsWith("#")) { headNotes.push(t); headEndLine += 1; continue; }
    if (isAnchorOrTagOnly(t)) { headEndLine += 1; continue; }
    const m = /^(?:(?:&|!)\S+[ \t]+)+(#.*)$/.exec(t);
    if (m) { headNotes.push(m[1]!.trim()); headEndLine += 1; continue; }
    break;
  }
  if (headEndLine >= ls.length) return null;
  const valIndent = ls[headEndLine]!.length - ls[headEndLine]!.trimStart().length;
  const beforeStr = ls.slice(0, dashLine).map((l) => `${l}\n`).join("");
  const head = ls.slice(dashLine, headEndLine).map((l) => `${l}\n`).join("") + ls[headEndLine]!.slice(0, valIndent);
  return { before: ls.slice(0, dashLine), head, dashCol, valIndent, headNotes, rest: piece.slice(beforeStr.length + head.length) };
}

export function restoreDashHead(written: string, origBytes: string): string {
  const orig = splitDashPrefix(origBytes);
  if (!orig || orig.headNotes.length === 0) return written;
  const cur = splitDashPrefix(written);
  if (!cur || cur.headNotes.length > 0 || cur.dashCol >= cur.valIndent) return written;
  const stripHeader = (s: string): string => s.split("\n").map((line) => line.replace(/(?:^|[ \t])#.*$/, "").trim()).filter(Boolean).join(" ");
  if (stripHeader(orig.head) !== stripHeader(cur.head)) return written;
  const want = orig.headNotes;
  const matched: number[] = [];
  for (let i = cur.before.length - 1, w = want.length - 1; i >= 0 && w >= 0; i -= 1) {
    const t = cur.before[i]!.trim();
    if (t === "") continue;
    if (t !== want[w]) return written;
    matched.push(i);
    w -= 1;
  }
  if (matched.length !== want.length) return written;
  const dropSet = new Set(matched);
  const kept = cur.before.filter((_line, idx) => !dropSet.has(idx));
  const origEndsBlank = orig.before.length > 0 && orig.before.at(-1)!.trim() === "";
  if (!origEndsBlank) {
    while (kept.length > 0 && kept.at(-1)!.trim() === "") kept.pop();
  }
  const delta = cur.dashCol - orig.dashCol;
  const headLines = orig.head.slice(0, orig.head.length - orig.valIndent).split("\n");
  const shifted = headLines
    .slice(0, -1)
    .map((line) => {
      if (line.trim() === "") return "\n";
      const ind = line.length - line.trimStart().length;
      return `${" ".repeat(Math.max(0, ind + delta))}${line.trimStart()}\n`;
    })
    .join("");
  return (kept.length > 0 ? `${kept.join("\n")}\n` : "") + shifted + " ".repeat(cur.valIndent) + cur.rest;
}
