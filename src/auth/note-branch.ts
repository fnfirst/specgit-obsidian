const UNLEARNED = "main";
const REVIEW_BRANCHES = "specgit/review/";
const LONGEST = 255;

let learnedFor: (repo: string) => string | undefined = () => undefined;

export function readNoteBranchesFrom(read: (repo: string) => string | undefined): void {
  learnedFor = read;
}

export const noteBranch = (repo: string): string => learnedFor(repo) ?? UNLEARNED;

export const keptBranch = (branch: string): string | undefined => (branch === UNLEARNED ? undefined : branch);

export const isBranchName = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value.length <= LONGEST && !/[\s\p{Cc}]|\.\./u.test(value) && !value.startsWith(REVIEW_BRANCHES);
