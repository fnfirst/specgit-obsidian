export interface LinkSpan {
  readonly start: number;
  readonly end: number;
  readonly labelStart: number;
  readonly labelEnd: number;
  readonly destStart: number;
  readonly destEnd: number;
}

export function isEscaped(text: string, idx: number): boolean {
  let slashes = 0;
  for (let k = idx - 1; k >= 0 && text[k] === "\\"; k--) slashes++;
  return slashes % 2 === 1;
}

function scanInlineDestEnd(text: string, openParen: number): number {
  let j = openParen + 1;
  while (j < text.length && /\s/.test(text[j]!)) j++;
  if (j < text.length && text[j] === "<") {
    j++;
    while (j < text.length && text[j] !== ">") {
      if (text[j] === "\\") j++;
      j++;
    }
    if (j >= text.length) return -1;
    j++;
  } else {
    let pDepth = 0;
    while (j < text.length && !/\s/.test(text[j]!)) {
      const ch = text[j]!;
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "(") {
        pDepth++;
      } else if (ch === ")") {
        if (pDepth === 0) break;
        pDepth--;
      }
      j++;
    }
    if (pDepth !== 0) return -1;
  }
  const afterDest = j;
  while (j < text.length && /\s/.test(text[j]!)) j++;
  if (j > afterDest && j < text.length && (text[j] === '"' || text[j] === "'" || text[j] === "(")) {
    const closeTitle = text[j] === "(" ? ")" : text[j]!;
    j++;
    while (j < text.length && text[j] !== closeTitle) {
      if (text[j] === "\\") j++;
      j++;
    }
    if (j >= text.length) return -1;
    j++;
    while (j < text.length && /\s/.test(text[j]!)) j++;
  }
  return j < text.length && text[j] === ")" ? j + 1 : -1;
}

export function findLinkSpans(text: string): LinkSpan[] {
  const spans: LinkSpan[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "[" || isEscaped(text, i)) {
      i++;
      continue;
    }
    const spanStart = i > 0 && text[i - 1] === "!" && !isEscaped(text, i - 1) ? i - 1 : i;
    if (text[i + 1] === "[") {
      const close = text.indexOf("]]", i + 2);
      if (close > i + 2 && !/[[\]]/.test(text.slice(i + 2, close))) {
        const inner = text.slice(i + 2, close);
        const aliasAt = inner.indexOf("\\|");
        if (aliasAt >= 0) {
          const aliasStart = i + 2 + aliasAt + 2;
          spans.push({
            start: spanStart,
            end: close + 2,
            labelStart: aliasStart,
            labelEnd: close,
            destStart: spanStart,
            destEnd: aliasStart,
          });
        } else {
          const hashAt = inner.indexOf("#");
          if (hashAt > 0) {
            spans.push({
              start: spanStart,
              end: close + 2,
              labelStart: i + 2,
              labelEnd: i + 2 + hashAt,
              destStart: i + 2 + hashAt,
              destEnd: close + 2,
            });
          } else {
            spans.push({
              start: spanStart,
              end: close + 2,
              labelStart: i + 2,
              labelEnd: close,
              destStart: close,
              destEnd: close,
            });
          }
        }
        i = close + 2;
        continue;
      }
    }
    let closeBracket = -1;
    let bDepth = 1;
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === "\\") {
        j++;
        continue;
      }
      if (text[j] === "[") bDepth++;
      else if (text[j] === "]") {
        bDepth--;
        if (bDepth === 0) {
          closeBracket = j;
          break;
        }
      }
    }
    if (closeBracket < i + 1 || closeBracket + 1 >= text.length) {
      i++;
      continue;
    }
    const nextCh = text[closeBracket + 1];
    if (nextCh === "(") {
      const destEnd = scanInlineDestEnd(text, closeBracket + 1);
      if (destEnd > closeBracket + 1) {
        spans.push({
          start: spanStart,
          end: destEnd,
          labelStart: i + 1,
          labelEnd: closeBracket,
          destStart: closeBracket + 1,
          destEnd,
        });
        i = destEnd;
        continue;
      }
    } else if (nextCh === "[") {
      let closeRef = -1;
      for (let j = closeBracket + 2; j < text.length; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === "[") break;
        if (text[j] === "]") {
          closeRef = j;
          break;
        }
      }
      if (closeRef >= closeBracket + 2) {
        spans.push({
          start: spanStart,
          end: closeRef + 1,
          labelStart: i + 1,
          labelEnd: closeBracket,
          destStart: closeBracket + 1,
          destEnd: closeRef + 1,
        });
        i = closeRef + 1;
        continue;
      }
    }
    i++;
  }
  return spans;
}

export function collectLinkSpansPostOrder(text: string, offset: number, out: LinkSpan[]): void {
  for (const span of findLinkSpans(text)) {
    const abs: LinkSpan = {
      start: span.start + offset,
      end: span.end + offset,
      labelStart: span.labelStart + offset,
      labelEnd: span.labelEnd + offset,
      destStart: span.destStart + offset,
      destEnd: span.destEnd + offset,
    };
    if (span.labelEnd > span.labelStart) {
      collectLinkSpansPostOrder(text.slice(span.labelStart, span.labelEnd), abs.labelStart, out);
    }
    out.push(abs);
  }
}

export function linkKind(text: string, s: LinkSpan): number {
  if (s.destStart === s.labelEnd + 1) return text[s.destStart] === "(" ? 1 : 2;
  if (s.destStart === s.start) return 3;
  if (s.destStart === s.labelEnd && s.destEnd > s.destStart) return 4;
  return 0;
}

export function linkMidIndex(s: LinkSpan): number {
  if (s.destStart === s.labelEnd + 1) return s.labelEnd;
  if (s.destStart === s.start) return s.labelStart - 2;
  if (s.destStart === s.labelEnd && s.destEnd > s.destStart) return s.destStart;
  return -1;
}
