import type { CommentMarks, SuggestionPlacement } from "./marks";
import type { Span } from "./place";
import type { CommentsPort } from "./api";
import type { DocumentRef } from "../mapping";
import type { AgentSuggestion } from "../protocol";
import type { PollSignals, ThreadsStoreDeps } from "../shared/review-flow";
import type { KeptStore } from "./hub";

export interface CommentsHost {
  marks: CommentMarks;
  api: CommentsPort;
  documentFor(path: string): DocumentRef | null;
  signedIn(): boolean;
  stayConnected?(): boolean;
  me: ThreadsStoreDeps["me"];
  isLive(path: string): boolean;
  phone?(): boolean;
  isLocalOnlyNew?(path: string): boolean;
  saveNote(path: string): Promise<void>;
  discardUnsent(quote: string, suggest?: boolean): Promise<boolean>;
  error(title: string, description: string): void;
  stay(title: string, description: string): void;
  alert(title: string, description: string): Promise<void>;
  showPanel(): void | Promise<void>;
  afterJump(): void;
  signals: PollSignals;
  every(run: () => void, ms: number): () => void;
  wait(ms: number): Promise<void>;
  later(run: () => void, ms: number): void;
  now?(): number;
  kept?: KeptStore;
  agentSuggestions?: {
    list(doc: DocumentRef): readonly AgentSuggestion[];
    subscribe(doc: DocumentRef, listener: () => void): () => void;
    resolve?: (doc: DocumentRef, suggestion: AgentSuggestion, docText: string) => Span | SuggestionPlacement | null;
    status?: (doc: DocumentRef, suggestion: AgentSuggestion, docText: string | null) => "current" | "out_of_date";
  };
}
