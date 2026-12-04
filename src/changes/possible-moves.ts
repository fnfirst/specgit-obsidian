export const POSSIBLE_MOVE_MS = 2_000;

export class PossibleMoves {
  private readonly since = new Map<string, number>();

  update(
    before: ReadonlyMap<string, string> | null,
    after: ReadonlyMap<string, string>,
    files: ReadonlyMap<string, { base: string | null }>,
    now: number,
  ): boolean {
    for (const path of [...this.since.keys()]) if (!files.has(path) || after.has(path)) this.since.delete(path);
    if (before === null || ![...after.keys()].some((path) => !before.has(path) && !files.has(path))) return false;
    let fresh = false;
    for (const [path, entry] of files) {
      if (entry.base === null || !before.has(path) || after.has(path) || this.since.has(path)) continue;
      this.since.set(path, now);
      fresh = true;
    }
    return fresh;
  }

  has(path: string, now: number): boolean {
    const at = this.since.get(path);
    return at !== undefined && now - at < POSSIBLE_MOVE_MS;
  }

  signature(now: number): string {
    return [...this.since].filter(([, at]) => now - at < POSSIBLE_MOVE_MS).map(([path]) => path).sort().join("|");
  }
}
