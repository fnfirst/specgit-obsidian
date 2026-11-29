import type { NoticeHandle } from "../notices";
import type { StayPorts } from "./types";

export class StayNoticeDedupe {
  private readonly active = new Map<string, NoticeHandle>();

  show(
    ports: Pick<StayPorts, "notify">,
    path: string,
    kind: string,
    message: string,
    action?: { label: string; run: () => void },
    options?: { lasting?: boolean; onDismiss?: () => void },
  ): NoticeHandle | null {
    const key = `${path}\0${kind}`;
    const prev = this.active.get(key);
    if (prev) {
      if (prev.shown()) prev.hide();
      this.active.delete(key);
    }
    const handle = ports.notify(message, action, options) ?? null;
    if (handle && options?.lasting === true) this.active.set(key, handle);
    return handle;
  }

  update(path: string, kind: string, message: string): boolean {
    const key = `${path}\0${kind}`;
    const handle = this.active.get(key);
    if (!handle || !handle.shown()) {
      this.active.delete(key);
      return false;
    }
    handle(message);
    return true;
  }

  hide(path: string, kind?: string): void {
    if (kind !== undefined) {
      const key = `${path}\0${kind}`;
      const handle = this.active.get(key);
      if (handle) {
        if (handle.shown()) handle.hide();
        this.active.delete(key);
      }
      return;
    }
    const prefix = `${path}\0`;
    for (const [key, handle] of [...this.active]) {
      if (!key.startsWith(prefix)) continue;
      if (handle.shown()) handle.hide();
      this.active.delete(key);
    }
  }

  clear(): void {
    for (const handle of this.active.values()) if (handle.shown()) handle.hide();
    this.active.clear();
  }
}
