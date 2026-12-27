import { pathKind } from "../mapping";

const MADE_HERE = "";
const MAX_ORIGINS = 500;

export class BaseOrigins {
  private readonly blobs = new Map<string, string>();

  constructor(private readonly changed: () => void) {}

  of(path: string): string | null {
    return this.blobs.get(path) || null;
  }

  made(path: string): void {
    if (pathKind(path) === "base") this.set(path, MADE_HERE);
  }

  moved(from: string, to: string, matched: string | null): void {
    if (from === to) return;
    const blob = this.blobs.get(from) ?? (pathKind(from) === "base" ? matched : null) ?? MADE_HERE;
    this.forget(from);
    if (pathKind(to) === "base") this.set(to, blob);
  }

  forget(path: string): void {
    if (this.blobs.delete(path)) this.changed();
  }

  load(stored: unknown, isBlob: (value: string) => boolean): void {
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return;
    for (const [path, blob] of Object.entries(stored)) if (typeof blob === "string" && (blob === MADE_HERE || isBlob(blob))) this.blobs.set(path, blob);
  }

  stored(): { baseOrigins?: Record<string, string> } {
    return this.blobs.size === 0 ? {} : { baseOrigins: Object.fromEntries(this.blobs) };
  }

  private set(path: string, blob: string): void {
    this.blobs.delete(path);
    this.blobs.set(path, blob);
    for (const oldest of this.blobs.keys()) {
      if (this.blobs.size <= MAX_ORIGINS) break;
      this.blobs.delete(oldest);
    }
    this.changed();
  }
}
