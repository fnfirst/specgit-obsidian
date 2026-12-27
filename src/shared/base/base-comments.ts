import { CST, Lexer } from "yaml";
import { baseView } from "./base";

const MARKS: ReadonlySet<string> = new Set([CST.DOCUMENT, CST.FLOW_END, CST.SCALAR]);

const isComment = (token: string, at: number, tokens: readonly string[]): boolean => token.startsWith("#") && tokens[at - 1] !== CST.SCALAR;

const tokensOf = (text: string): string[] => [...new Lexer().lex(baseView(text))];

export function commentsOf(text: string): string[] {
  return tokensOf(text).filter(isComment).map((token) => token.trimEnd());
}

export function withoutComments(text: string): string {
  const marked = tokensOf(text).map((token, at, tokens) => (isComment(token, at, tokens) ? "\0" : MARKS.has(token) ? "" : token));
  return marked.join("").replace(/^[ \t]*\0\n?/gm, "").replace(/[ \t]*\0/g, "");
}

export function holdsCommentsOf(all: string, some: string): boolean {
  const have = commentsOf(all);
  return commentsOf(some).every((comment) => {
    const at = have.indexOf(comment);
    if (at >= 0) have.splice(at, 1);
    return at >= 0;
  });
}
