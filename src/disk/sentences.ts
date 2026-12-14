const STOPS = ".!?…";
const CLOSERS = `"'”’)]*_~`;
const FULL_STOPS = "。！？．";
const FULL_CLOSERS = "」』）”’";
const OPENERS = `"'“‘([*_\`<#`;
const LIST_NUMBER = /^[ \t]*\d+\.$/;

const isBlank = (ch: string | undefined): boolean => ch === " " || ch === "\t";

const opensSentence = (ch: string | undefined): boolean => ch !== undefined && (/[\p{Lu}\p{Lo}\p{Nd}]/u.test(ch) || OPENERS.includes(ch));

export function sentenceTokens(text: string): string[] {
  const tokens: string[] = [];
  let sentence = "";
  const close = (): void => {
    if (sentence !== "") tokens.push(sentence);
    sentence = "";
  };
  const takeWhile = (from: number, set: string): number => {
    let at = from;
    while (at < text.length && set.includes(text[at]!)) at++;
    return at;
  };
  let at = 0;
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === "\n") {
      close();
      tokens.push("\n");
      at++;
      continue;
    }
    if (FULL_STOPS.includes(ch)) {
      const end = takeWhile(at + 1, FULL_CLOSERS);
      sentence += text.slice(at, end);
      at = end;
      close();
      continue;
    }
    if (!STOPS.includes(ch)) {
      sentence += ch;
      at++;
      continue;
    }
    const end = takeWhile(takeWhile(at, STOPS), CLOSERS);
    sentence += text.slice(at, end);
    at = end;
    if (LIST_NUMBER.test(sentence)) continue;
    let next = at;
    while (isBlank(text[next])) next++;
    if (next > at && opensSentence(text[next])) {
      close();
      tokens.push(text.slice(at, next));
      at = next;
    }
  }
  close();
  return tokens;
}

const sentencesOf = (text: string): string[] => sentenceTokens(text).filter((token) => token.trim() !== "");

export function writesNewSentence(merged: string, mine: string, theirs: string): boolean {
  const written = new Set([...sentencesOf(mine), ...sentencesOf(theirs)]);
  return sentencesOf(merged).some((sentence) => !written.has(sentence));
}
