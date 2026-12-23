import type { Looked } from "../changes/model";

export class LiveDeletes {
  private readonly marks = new Map<string, { at: number; sha?: string; left?: boolean }>();

  told(path: string, at: number, looked: Looked | null): void {
    const file = looked?.files.get(path);
    const old = this.marks.get(path);
    this.marks.set(path, { at, sha: old?.sha ?? file?.sha ?? undefined, left: old?.left === true || (looked !== null && !file) });
  }

  left(path: string): void {
    const mark = this.marks.get(path);
    if (mark) mark.left = true;
  }

  forget(path: string): void {
    this.marks.delete(path);
  }

  has(path: string): boolean {
    return this.marks.has(path);
  }

  clear(): void {
    this.marks.clear();
  }

  prune(looked: Looked, now: number, ttlMs = 5 * 60_000): void {
    for (const [path, mark] of this.marks) {
      const file = looked.files.get(path);
      const another = mark.left && file !== undefined && (mark.sha === undefined || (file.sha !== null && file.sha !== mark.sha));
      if (now - mark.at >= ttlMs || another) this.marks.delete(path);
      else if (!file) mark.left = true;
      else if (!mark.left) mark.sha = file.sha ?? mark.sha;
    }
  }
}
