export type Copy = readonly [nth: number, of: number];

export interface Repeats {
  line?: Copy;
  exact?: Copy;
  words?: Copy;
}

export interface Anchor {
  path: string;
  lineStart: number;
  lineEnd: number;
  quotedText: string;
  prefix: string;
  suffix: string;
  commitSha: string;
  exactText?: string;
  exactCopy?: number;
  repeats?: Repeats;
  outdated?: boolean;
}

export type ReanchorStatus = "exact" | "fuzzy" | "outdated";

export interface ReanchorResult {
  status: ReanchorStatus;
  lineStart: number;
  lineEnd: number;
  confidence: number;
}

export type CommentStrategy = "line" | "file" | "issue";
