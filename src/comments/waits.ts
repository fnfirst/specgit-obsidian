export class SaveTimedOut extends Error {}

export class SuggestRefused extends Error {}

export class SaveCancelled extends Error {}

export class SaveWait {
  cancelled = false;
  private end: () => void = () => undefined;
  readonly ended = new Promise<void>((resolve) => (this.end = resolve));

  cancel(): void {
    this.cancelled = true;
    this.end();
  }

  check(): void {
    if (this.cancelled) throw new SaveCancelled();
  }
}
