import type { EditorView, ViewUpdate } from "@codemirror/view";
import { stripBom, toLf } from "../disk/line-endings";
import type { VaultPort } from "../disk/vault";
import { fromRoom } from "./binding";

interface LeafLoadReady {
  readonly sawLocalEdit: boolean;
  readonly docChanged: boolean;
  readonly initialDoc: string | null;
}

interface PendingLeafLoad {
  readonly seq: number;
  readonly file: object;
  readonly path: string;
  readonly initialDoc: string;
  sawLocalEdit: boolean;
  sawDocChange: boolean;
  diskDoc: string | null | undefined;
  readonly onReady: (ready: LeafLoadReady) => void;
}

const normalizeDoc = (text: string): string => stripBom(toLf(text));

function hasLocalDocEdit(update: ViewUpdate): boolean {
  return update.transactions.some(
    (tr) => tr.docChanged && tr.annotation(fromRoom) === undefined && !tr.isUserEvent("set"),
  );
}

export function isLoadedLeafUpdate(update: ViewUpdate): boolean {
  if (update.transactions.some((tr) => tr.annotation(fromRoom) !== undefined)) return false;
  return update.transactions.some((tr) => tr.isUserEvent("set") && (tr.docChanged || update.state.doc.length === 0));
}

export class LeafLoadGuard {
  private seq = 0;
  private pending: PendingLeafLoad | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly vault: VaultPort,
    private readonly isDestroyed: () => boolean,
  ) {}

  get active(): boolean {
    return this.pending !== null;
  }

  cancel(): void {
    this.seq += 1;
    this.pending = null;
  }

  fence(file: object, path: string, onReady: (ready: LeafLoadReady) => void, update?: ViewUpdate): void {
    const seq = ++this.seq;
    const sawLocalEdit = update !== undefined && hasLocalDocEdit(update);
    const sawDocChange = update?.docChanged === true;
    const baseDoc = sawLocalEdit ? update.startState.doc : this.view.state.doc;
    const pending: PendingLeafLoad = {
      seq,
      file,
      path,
      initialDoc: normalizeDoc(baseDoc.toString()),
      sawLocalEdit,
      sawDocChange,
      diskDoc: undefined,
      onReady,
    };
    this.pending = pending;
    this.verifyDisk(pending);
  }

  retarget(file: object | null, path: string): void {
    const current = this.pending;
    if (!current || file === null || current.file !== file) return;
    const seq = ++this.seq;
    const next: PendingLeafLoad = {
      seq,
      file: current.file,
      path,
      initialDoc: current.sawLocalEdit ? current.initialDoc : normalizeDoc(this.view.state.doc.toString()),
      sawLocalEdit: current.sawLocalEdit,
      sawDocChange: current.sawDocChange,
      diskDoc: undefined,
      onReady: current.onReady,
    };
    this.pending = next;
    this.verifyDisk(next);
  }

  onUpdate(update: ViewUpdate): boolean {
    const pending = this.pending;
    if (!pending) return false;
    if (update.docChanged) pending.sawDocChange = true;
    if (isLoadedLeafUpdate(update)) {
      this.release(pending, hasLocalDocEdit(update), null);
      return true;
    }
    if (update.docChanged) {
      if (typeof pending.diskDoc === "string" && normalizeDoc(update.state.doc.toString()) === pending.diskDoc) {
        this.release(pending, false, null);
        return true;
      }
      if (hasLocalDocEdit(update)) pending.sawLocalEdit = true;
    }
    return false;
  }

  private verifyDisk(pending: PendingLeafLoad): void {
    let read: Promise<string | null>;
    try {
      read = Promise.resolve(this.vault.read(pending.path));
    } catch {
      read = Promise.resolve(null);
    }
    void read
      .catch(() => null)
      .then((disk) => {
        if (this.isDestroyed() || this.pending !== pending || this.seq !== pending.seq) return;
        const diskLf = disk === null ? null : normalizeDoc(disk);
        pending.diskDoc = diskLf;
        if (diskLf === null) return;
        const currentDoc = normalizeDoc(this.view.state.doc.toString());
        if (currentDoc === diskLf) this.release(pending, false, null);
        else if (pending.sawLocalEdit && pending.initialDoc === diskLf) this.release(pending, true, pending.initialDoc);
      });
  }

  private release(pending: PendingLeafLoad, sawLocalEdit: boolean, initialDoc: string | null): void {
    if (this.pending !== pending || this.seq !== pending.seq) return;
    this.seq += 1;
    this.pending = null;
    if (!this.isDestroyed()) pending.onReady({ sawLocalEdit, docChanged: pending.sawDocChange, initialDoc });
  }
}
