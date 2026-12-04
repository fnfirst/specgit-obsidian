export class JoinsWatch {
  private timer: unknown = null;

  constructor(
    private readonly set: (run: () => void, ms: number) => unknown,
    private readonly clear: (handle: unknown) => void,
  ) {}

  check(joins: boolean, again: () => void): boolean {
    if (joins && this.timer === null) {
      this.timer = this.set(() => {
        this.timer = null;
        again();
      }, 1_000);
    }
    return joins;
  }

  stop(): void {
    if (this.timer !== null) this.clear(this.timer);
    this.timer = null;
  }
}
