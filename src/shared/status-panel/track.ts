import { doingOf, notesOf, targetOf, wordsAfterDialog } from "./doing";
import type { PanelAction } from "./types";

export interface Acting {
  target: string;
  words?: string;
  later?: string;
  ids?: readonly string[];
}

export class ActionTrack {
  current: Acting | null = null;
  failed = false;

  constructor(private readonly changed: () => void) {}

  get signature(): readonly unknown[] {
    return [this.current?.target, this.current?.words, this.failed];
  }

  private begin(action: PanelAction): (failed: boolean) => void {
    const started = doingOf(action);
    const later = wordsAfterDialog(action);
    const ids = notesOf(action);
    const mine: Acting = { target: targetOf(action), ...(started ? { words: started.words } : {}), ...(later ? { later } : {}), ...(ids ? { ids } : {}) };
    this.current = mine;
    this.failed = false;
    if (started || later) this.changed();
    return (failed) => {
      if (failed) this.failed = true;
      if (this.current === mine) this.current = null;
      this.changed();
    };
  }

  follow<T>(action: PanelAction, running: Promise<T>): Promise<T> {
    return this.watch(this.begin(action), running);
  }

  run<T>(action: PanelAction, work: () => Promise<T>): Promise<T> {
    const end = this.begin(action);
    try {
      return this.watch(end, work());
    } catch (error) {
      end(true);
      throw error;
    }
  }

  private watch<T>(end: (failed: boolean) => void, running: Promise<T>): Promise<T> {
    return running.then(
      (value) => {
        end(false);
        return value;
      },
      (error: unknown) => {
        end(true);
        throw error;
      },
    );
  }
}
