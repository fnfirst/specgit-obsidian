export const DISCARD_CLAIM = "discard-all-and-each";

export class Claims {
  private readonly held = new Set<string>();

  constructor(private readonly changed: () => void) {}

  has(key: string): boolean {
    return this.held.has(key);
  }

  async hold<T>(key: string, taken: T, run: () => Promise<T>): Promise<T> {
    if (this.held.has(key)) return taken;
    this.held.add(key);
    this.changed();
    try {
      return await run();
    } finally {
      this.held.delete(key);
      this.changed();
    }
  }
}
