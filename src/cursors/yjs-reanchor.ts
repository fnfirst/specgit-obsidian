import * as Y from "yjs";
import { decodeAnchor, TREE_ROOT, type AgentSuggestion } from "../protocol";
import { pickQuoteCandidate, plainQuote, type QuoteCandidate } from "../shared/anchoring/anchor";

type FragmentResolution =
  | { status: "current" | "out_of_date"; kind: "inline"; text: Y.XmlText; from: number; to: number }
  | { status: "current" | "out_of_date"; kind: "blocks"; from: number; to: number }
  | { status: "out_of_date"; kind: "none" };

interface FlatTextEntry {
  text: Y.XmlText;
  flatStart: number;
}

interface InlineCandidate extends QuoteCandidate {
  text: Y.XmlText;
  yFrom: number;
  yTo: number;
}

type DeltaPiece = { insert: string; attributes?: Record<string, unknown> };

const TEXTBLOCKS = new Set(["paragraph", "heading", "codeBlock"]);
const MARKDOWN_ESCAPE = /\\([\\`*_{}[\]()#+\-.!~|])/g;

function searchNeedles(expect: string): string[] {
  const plain = plainQuote(expect).replace(MARKDOWN_ESCAPE, "$1");
  const needles: string[] = [];
  if (expect) needles.push(expect);
  if (plain && plain !== expect) needles.push(plain);
  const unescaped = expect.replace(MARKDOWN_ESCAPE, "$1");
  if (unescaped && unescaped !== expect && unescaped !== plain) needles.push(unescaped);
  return needles;
}

function deltaPieces(text: Y.XmlText): DeltaPiece[] {
  return (text.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>).flatMap((piece) =>
    typeof piece.insert === "string" ? [{ insert: piece.insert, ...(piece.attributes ? { attributes: piece.attributes } : {}) }] : [],
  );
}

function deltaPiecesPlain(pieces: readonly DeltaPiece[]): string {
  return pieces.map((piece) => piece.insert).join("");
}

function sliceDelta(pieces: readonly DeltaPiece[], from: number, to: number): DeltaPiece[] {
  const out: DeltaPiece[] = [];
  let at = 0;
  for (const piece of pieces) {
    const start = Math.max(from, at);
    const end = Math.min(to, at + piece.insert.length);
    if (start < end) out.push({ ...piece, insert: piece.insert.slice(start - at, end - at) });
    at += piece.insert.length;
  }
  return out;
}

function wrapMarks(text: string, attributes?: Record<string, unknown>): string {
  if (!attributes) return text;
  let out = text;
  if (attributes.code !== undefined) out = `\`${out}\``;
  if (attributes.italic !== undefined) out = `*${out}*`;
  if (attributes.bold !== undefined) out = `**${out}**`;
  if (attributes.strike !== undefined) out = `~~${out}~~`;
  const link = attributes.link as { href?: unknown } | undefined;
  if (link && typeof link.href === "string") out = `[${out}](${link.href})`;
  return out;
}

function deltaMarkdown(pieces: readonly DeltaPiece[]): string {
  return pieces.map((piece) => wrapMarks(piece.insert, piece.attributes)).join("");
}

function flattenTree(fragment: Y.XmlFragment): { text: string; nodes: FlatTextEntry[] } {
  let text = "";
  const nodes: FlatTextEntry[] = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement): void => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (TEXTBLOCKS.has(child.nodeName)) {
        if (text.length > 0) text += "\n";
        for (const inner of child.toArray()) {
          if (!(inner instanceof Y.XmlText)) continue;
          nodes.push({ text: inner, flatStart: text.length });
          text += deltaPiecesPlain(deltaPieces(inner));
        }
      } else {
        visit(child);
      }
    }
  };
  visit(fragment);
  return { text, nodes };
}

function inlineMatches(text: Y.XmlText, from: number, to: number, expect: string): boolean {
  const pieces = deltaPieces(text);
  const plain = deltaPiecesPlain(pieces).slice(from, to);
  if (plain === expect) return true;
  const md = deltaMarkdown(sliceDelta(pieces, from, to));
  return md === expect;
}

function findInlineCandidates(fragment: Y.XmlFragment, expect: string): { flatText: string; nodes: FlatTextEntry[]; candidates: InlineCandidate[] } {
  const { text: flatText, nodes } = flattenTree(fragment);
  if (!expect) return { flatText, nodes, candidates: [] };
  const needles = searchNeedles(expect);
  const candidates: InlineCandidate[] = [];

  for (const { text, flatStart } of nodes) {
    const pieces = deltaPieces(text);
    const raw = deltaPiecesPlain(pieces);
    if (!needles.some((needle) => raw.includes(needle))) continue;
    const seen = new Set<string>();
    const hits: Array<{ yFrom: number; yTo: number }> = [];
    for (const needle of needles) {
      let at = raw.indexOf(needle);
      while (at !== -1) {
        const key = `${at}:${at + needle.length}`;
        if (!seen.has(key)) {
          seen.add(key);
          const slicePlain = raw.slice(at, at + needle.length);
          if (slicePlain === expect || deltaMarkdown(sliceDelta(pieces, at, at + needle.length)) === expect) {
            hits.push({ yFrom: at, yTo: at + needle.length });
          }
        }
        at = raw.indexOf(needle, at + 1);
      }
    }
    hits.sort((a, b) => a.yFrom - b.yFrom || a.yTo - b.yTo);
    for (const hit of hits) {
      candidates.push({
        text,
        yFrom: hit.yFrom,
        yTo: hit.yTo,
        from: flatStart + hit.yFrom,
        to: flatStart + hit.yTo,
        occur: candidates.length + 1,
      });
    }
  }
  return { flatText, nodes, candidates };
}

function isAttachedInFragment(type: Y.AbstractType<unknown>, fragment: Y.XmlFragment): boolean {
  if (type === fragment) return true;
  let cur: Y.AbstractType<unknown> | null = type;
  while (cur && cur.parent !== fragment) cur = cur.parent;
  return cur !== null && fragment.toArray().includes(cur as Y.XmlElement | Y.XmlText);
}

function headingLevel(el: Y.XmlElement): number {
  const level = Number(el.getAttribute("level"));
  return Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1;
}

function sectionBoundary(level: number): number {
  return level === 1 ? 6 : level;
}

function wikiLinkMarkdown(node: Y.XmlElement): string {
  const target = String(node.getAttribute("target") ?? "");
  const alias = typeof node.getAttribute("alias") === "string" ? node.getAttribute("alias") : "";
  const embed = Boolean(node.getAttribute("embed"));
  return `${embed ? "!" : ""}[[${target}${alias ? `|${alias}` : ""}]]`;
}

function innerInlineResult(parent: Y.XmlElement): { md: string; exact: boolean } {
  let md = "";
  let exact = true;
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) {
      const pieces = deltaPieces(child);
      if (pieces.length !== (child.toDelta() as unknown[]).length) exact = false;
      md += deltaMarkdown(pieces);
    } else if (child instanceof Y.XmlElement) {
      if (child.nodeName === "wikiLink") {
        md += wikiLinkMarkdown(child);
      } else {
        const inner = innerInlineResult(child);
        md += inner.md;
        exact = false;
      }
    }
  }
  return { md, exact };
}

function serializeBlockResult(node: Y.XmlElement): { md: string; exact: boolean } {
  if (node.nodeName === "paragraph") return innerInlineResult(node);
  if (node.nodeName === "heading") {
    const inner = innerInlineResult(node);
    return { md: `${"#".repeat(headingLevel(node))} ${inner.md}`, exact: inner.exact };
  }
  if (node.nodeName === "horizontalRule") return { md: "---", exact: true };
  if (node.nodeName === "codeBlock") {
    const lang = typeof node.getAttribute("language") === "string" ? String(node.getAttribute("language")) : "";
    const inner = innerInlineResult(node);
    return { md: `\`\`\`${lang}\n${inner.md}\n\`\`\``, exact: inner.exact };
  }
  if (node.nodeName === "blockquote") {
    const children = node.toArray().flatMap((child) => (child instanceof Y.XmlElement ? [serializeBlockResult(child)] : []));
    const md = children
      .map((c) => c.md)
      .join("\n\n")
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");
    return { md, exact: children.every((c) => c.exact) };
  }
  if (node.nodeName === "bulletList") {
    let exact = true;
    const items = node.toArray().flatMap((item) => {
      if (!(item instanceof Y.XmlElement)) return [];
      const parts = item.toArray().flatMap((c) => (c instanceof Y.XmlElement ? [serializeBlockResult(c)] : []));
      if (parts.some((p) => !p.exact)) exact = false;
      return [`- ${parts.map((p) => p.md).join("\n  ")}`];
    });
    return { md: items.join("\n"), exact };
  }
  if (node.nodeName === "orderedList") {
    const start = Number(node.getAttribute("start"));
    let n = Number.isInteger(start) && start > 0 ? start : 1;
    let exact = true;
    const items = node.toArray().flatMap((item) => {
      if (!(item instanceof Y.XmlElement)) return [];
      const parts = item.toArray().flatMap((c) => (c instanceof Y.XmlElement ? [serializeBlockResult(c)] : []));
      if (parts.some((p) => !p.exact)) exact = false;
      return [`${n++}. ${parts.map((p) => p.md).join("\n   ")}`];
    });
    return { md: items.join("\n"), exact };
  }
  if (node.nodeName === "taskList") {
    const start = node.getAttribute("start");
    const ordered = typeof start === "number";
    let n = ordered && Number.isInteger(start) && start > 0 ? start : 1;
    let exact = true;
    const items = node.toArray().flatMap((item) => {
      if (!(item instanceof Y.XmlElement)) return [];
      const checked = Boolean(item.getAttribute("checked"));
      const status = item.getAttribute("status");
      const marker = typeof status === "string" && status.length > 0 ? `[${status}]` : status === "" && !checked ? null : checked ? "[x]" : "[ ]";
      const prefix = ordered ? `${n++}. ` : "- ";
      const indent = ordered ? "   " : "  ";
      const parts = item.toArray().flatMap((c) => (c instanceof Y.XmlElement ? [serializeBlockResult(c)] : []));
      if (parts.some((p) => !p.exact)) exact = false;
      return [`${prefix}${marker ? `${marker} ` : ""}${parts.map((p) => p.md).join(`\n${indent}`)}`];
    });
    return { md: items.join("\n"), exact };
  }
  return { md: innerInlineResult(node).md, exact: false };
}

function serializeBlock(node: Y.XmlElement): string {
  return serializeBlockResult(node).md;
}

function matchesBlocksWithParagraphSplits(blocks: readonly Y.XmlElement[], expect: string): boolean {
  if (blocks.length === 0) return expect === "";
  const parts = blocks.map((node) => ({ kind: node.nodeName, md: serializeBlock(node) }));
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) {
      if (expect.startsWith("\n\n", pos)) pos += 2;
      else if (parts[i - 1]!.kind === "paragraph" && parts[i]!.kind === "paragraph" && expect.startsWith("\n", pos)) pos += 1;
      else return false;
    }
    const md = parts[i]!.md;
    if (!expect.startsWith(md, pos)) return false;
    pos += md.length;
  }
  return pos === expect.length;
}

type ResolvableAgentTarget = Pick<
  AgentSuggestion,
  "start" | "end" | "before" | "after" | "prefix" | "suffix" | "occur" | "sectionLevel"
> & {
  kind?: "suggest" | "edit";
  state?: "suggested" | "applied" | "accepted";
};

export function resolveInFragment(doc: Y.Doc, record: ResolvableAgentTarget): FragmentResolution | null {
  const fragment = doc.getXmlFragment(TREE_ROOT);
  const startRel = decodeAnchor(record.start);
  const endRel = decodeAnchor(record.end);
  const hasRichContext = record.prefix !== undefined || record.suffix !== undefined || record.occur !== undefined;

  if (fragment.length === 0 || ((!startRel || !endRel) && !hasRichContext)) {
    return null;
  }

  const kind = record.kind ?? "suggest";
  const state = record.state ?? "suggested";
  const expect = state === "applied" || state === "accepted" ? record.after : record.before;
  const useOccur = (kind === "edit" && state === "applied") || (kind === "suggest" && state === "suggested");

  let start: Y.AbsolutePosition | null = null;
  let end: Y.AbsolutePosition | null = null;
  if (startRel && endRel) {
    try {
      start = Y.createAbsolutePositionFromRelativePosition(startRel, doc);
      end = Y.createAbsolutePositionFromRelativePosition(endRel, doc);
    } catch {
      start = end = null;
    }
  }

  if (start && end && start.type === end.type && end.index >= start.index && isAttachedInFragment(start.type, fragment)) {
    if (start.type instanceof Y.XmlText) {
      if (end.index > start.index) {
        return {
          status: inlineMatches(start.type, start.index, end.index, expect) ? "current" : "out_of_date",
          kind: "inline",
          text: start.type,
          from: start.index,
          to: end.index,
        };
      }
      if (expect === "") {
        return { status: "current", kind: "inline", text: start.type, from: start.index, to: end.index };
      }
      if (!hasRichContext) {
        return { status: "out_of_date", kind: "none" };
      }
      const { flatText, nodes, candidates } = findInlineCandidates(fragment, expect);
      const collapsedNode = nodes.find((node) => node.text === start.type);
      const minOffset = collapsedNode ? collapsedNode.flatStart + start.index : undefined;
      const picked = pickQuoteCandidate(candidates, flatText, {
        prefix: record.prefix,
        suffix: record.suffix,
        occur: useOccur ? record.occur : undefined,
        minOffset,
      });
      if (picked && !(picked.text === start.type && picked.yFrom === start.index)) {
        return { status: "current", kind: "inline", text: picked.text, from: picked.yFrom, to: picked.yTo };
      }
      return { status: "out_of_date", kind: "none" };
    }

    if (start.type === fragment) {
      let to = end.index;
      const children = fragment.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement);
      if (record.sectionLevel !== undefined && endRel?.item === null && endRel?.assoc === 0) {
        const boundary = sectionBoundary(record.sectionLevel);
        const atStart = children[start.index];
        const searchFrom = atStart?.nodeName === "heading" && headingLevel(atStart) === record.sectionLevel ? start.index + 1 : start.index;
        for (let i = searchFrom; i < children.length; i++) {
          if (children[i]!.nodeName === "heading" && headingLevel(children[i]!) <= boundary) {
            to = Math.min(to, i);
            break;
          }
        }
      }
      const inside = children.slice(start.index, to);
      if (inside.length === 0) {
        return { status: expect === "" ? "current" : "out_of_date", kind: "blocks", from: start.index, to };
      }
      const serialized = inside.map((el) => serializeBlockResult(el));
      if (!serialized.every((item) => item.exact)) {
        let scan = 0;
        let current = true;
        for (const item of serialized) {
          if (!item.exact || !item.md) continue;
          const hit = expect.indexOf(item.md, scan);
          if (hit === -1) {
            current = false;
            break;
          }
          scan = hit + item.md.length;
        }
        return { status: current ? "current" : "out_of_date", kind: "blocks", from: start.index, to };
      }
      const md = serialized.map((item) => item.md).join("\n\n");
      const current = md === expect || (record.sectionLevel !== undefined && matchesBlocksWithParagraphSplits(inside, expect));
      return { status: current ? "current" : "out_of_date", kind: "blocks", from: start.index, to };
    }
  }

  if (!hasRichContext) return { status: "out_of_date", kind: "none" };
  const { flatText, candidates } = findInlineCandidates(fragment, expect);
  const picked = pickQuoteCandidate(candidates, flatText, {
    prefix: record.prefix,
    suffix: record.suffix,
    occur: useOccur ? record.occur : undefined,
  });
  if (picked) return { status: "current", kind: "inline", text: picked.text, from: picked.yFrom, to: picked.yTo };
  return { status: "out_of_date", kind: "none" };
}
