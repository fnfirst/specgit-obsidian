import type { ActiveOperation, ChangeSet, ChangeSetEntry, GroupHeld, GroupOverview, OperationKind, OperationSource, PauseCause, PrInfo, ReviewSectionId, Selection, StatusUnits } from "../shared/review-flow";
import type { DocumentRef, GithubRepo } from "../mapping";
import type { GroupsRead, PresenceRead, ReviewApi, ReviewStatus } from "../review/review-api";
import type { AwareState } from "./aware";
import type { AwareLine, HeldDeletes, NoteChoice } from "./awareness";
import type { Draft } from "../stay/draft-state";
import type { HashAlgorithm } from "./blob-sha";
import type { CacheEntry, FileCache, Gone, Listed } from "./cache";
import type { MirrorClient } from "./mirror";
import type { LocalChange } from "./plan";
import type { Sameness } from "./same-text";
import type { StatusRunning } from "../shared/status-panel";
import type { LeftOut } from "./left-out";
import type { TheirReview } from "./vault-state";

export interface ChangeRow {
  change: LocalChange;
  doc: DocumentRef;
  review: ReviewStatus | null;
  entry: ChangeSetEntry | null;
  unit: ChangeSetEntry;
  theirs?: TheirReview;
  unchecked?: boolean;
  unread?: boolean;
  light?: true;
  group?: GroupInfo;
  unchanged?: true;
  hasLocalViewerEdit?: boolean;
}

export interface GroupInfo {
  id: string;
  overview: GroupOverview;
  held: GroupHeld | null;
  files: Array<{ path: string; row: ChangeRow | null }>;
  members: ChangeRow[];
}

export interface Looked {
  files: ReadonlyMap<string, CacheEntry>;
  repo: ReadonlyMap<string, string>;
  deleted: readonly Gone[];
  rows: readonly ChangeRow[];
  foreign?: ReadonlySet<string>;
  hashAlgorithm?: HashAlgorithm;
  drafts?: { byPath: ReadonlyMap<string, Draft>; level: boolean; asOf?: number };
  followed?: ReadonlyMap<string, string>;
  scanGen?: number;
}

export type ChangesPhase = "signed-out" | "loading" | "ready" | "offline" | "rate-limited" | "not-installed" | "unmapped";

export type ChangesSectionId = "changed" | ReviewSectionId;

export interface Doing {
  words: string;
  paths: readonly string[];
  kind?: StatusRunning;
  opKind?: OperationKind;
  groupId?: string;
  source?: OperationSource;
}

export interface ChangesState {
  phase: ChangesPhase;
  notSeen?: boolean;
  rows: ChangeRow[];
  set: ChangeSet;
  sections: Array<{ section: ChangesSectionId; rows: ChangeRow[] }>;
  groupsOn: boolean;
  groupsLocked: boolean;
  groups: ChangeRow[];
  loose: ChangeRow[];
  units: StatusUnits;
  selection: Selection;
  selected: ChangeRow[];
  published: ChangeRow[];
  busy: boolean;
  doing: Doing | null;
  operations: readonly ActiveOperation[];
  missing: number;
  hidden: number;
  leftOut: LeftOut;
  copying: { done: number; total: number } | null;
  aware: AwareState | null;
  changedHere: ChangeRow[];
  progressRows: ReadonlyMap<string, ChangeRow>;
  line: AwareLine | null;
  choices: ReadonlyMap<string, NoteChoice>;
  heldDeletes: HeldDeletes | null;
  retryAfterMs?: number | null;
  rateLimitedUntil?: number | null;
  limitedBy?: PauseCause | null;
  limitedCheckedAt?: number | null;
}

export interface ChangesDeps {
  listFiles(): Listed[];
  vaultHas?(path: string): boolean;
  readBytes(path: string): Promise<ArrayBuffer>;
  sliceClock?: () => number;
  cache: FileCache;
  mirror: MirrorClient;
  review: Pick<ReviewApi, "status"> & {
    details?: (
      repo: string,
      numbers: readonly number[],
      options?: { fresh?: boolean },
    ) => Promise<Map<number, PrInfo> | null | "failed" | { limited: true; retryAfterMs?: number; by?: PauseCause } | { unavailable: true; retryAfterMs?: number; fastFail?: boolean }>;
    invalidateDetails?: (repo?: string, numbers?: readonly number[]) => void;
  };
  groups?(options?: { fresh?: boolean; signal?: AbortSignal }): Promise<GroupsRead>;
  learnBranch?(repo: string, branch: string): Promise<void>;
  learnRepo?(repo: string, github: GithubRepo): Promise<void>;
  presence?(): Promise<PresenceRead>;
  vaultPath?(path: string): string;
  documentFor(path: string): DocumentRef | null;
  signedIn(): boolean;
  viewerLogin?(): string;
  openComments?(path: string): number;
  deletedOnMain?(path: string): boolean;
  heldWhy?(path: string): string | null;
  isLive?(path: string): boolean;
  editedHere?(): ReadonlySet<string>;
  activePath?(): string | null;
  place?(): string;
  now?(): number;
  random?(): number;
  sameAsRepo?: (path: string, doc: DocumentRef, sha: string, repoSha: string, mayRead: boolean) => Promise<Sameness>;
  prefetchBlobs?: (reads: ReadonlyArray<{ doc: DocumentRef; sha: string }>) => Promise<void>;
  refreshIgnore?: () => Promise<void>;
  isIgnored?: (path: string) => boolean;
  isOwnWrite?: (path: string) => boolean;
  isDefaultTemplateUntitled?: (path: string, size: number, sha: string) => Promise<boolean>;
  onHashAlgorithm?: (algo: HashAlgorithm) => void;
}
