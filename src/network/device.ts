class DeviceNetwork {
  private lost = false;
  private readonly listeners = new Set<() => void>();

  get away(): boolean {
    return this.lost;
  }

  offline(): void {
    this.set(true);
  }

  back(): void {
    this.set(false);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private set(lost: boolean): void {
    if (lost === this.lost) return;
    this.lost = lost;
    for (const listener of [...this.listeners]) if (this.listeners.has(listener)) listener();
  }
}

export const device = new DeviceNetwork();
