export interface CopyProgress {
  done: number;
  total: number;
}

export class CopyTally {
  private total = 0;
  private done = 0;
  private mainTotal = 0;
  private mainDone = 0;
  private mainActive = false;
  private pending: ReadonlySet<string> = new Set();

  main(done: number, total: number): void {
    this.mainActive = true;
    if (total > this.mainTotal) {
      this.total += total - this.mainTotal;
      this.mainTotal = total;
    }
    const reached = Math.min(done, this.mainTotal);
    if (reached > this.mainDone) {
      this.done += reached - this.mainDone;
      this.mainDone = reached;
    }
  }

  mainEnded(): void {
    this.done += this.mainTotal - this.mainDone;
    this.mainTotal = 0;
    this.mainDone = 0;
    this.mainActive = false;
    if (this.pending.size === 0) this.total = this.done = 0;
  }

  drafts(paths: ReadonlySet<string>, notCopied?: ReadonlySet<string>): void {
    for (const path of paths) if (!this.pending.has(path)) this.total += 1;
    for (const path of this.pending) {
      if (paths.has(path)) continue;
      if (notCopied?.has(path)) this.total -= 1;
      else this.done += 1;
    }
    this.pending = new Set(paths);
  }

  progress(): CopyProgress | null {
    if (!this.mainActive && this.pending.size === 0) {
      this.total = this.done = this.mainTotal = this.mainDone = 0;
      return null;
    }
    return { done: this.done, total: this.total };
  }
}
