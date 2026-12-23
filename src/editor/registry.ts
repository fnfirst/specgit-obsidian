export class NoteRegistry<Editor extends object> {
  private readonly editors = new Map<string, Editor[]>();

  add(path: string, editor: Editor): boolean {
    const open = this.editors.get(path) ?? [];
    if (!open.includes(editor)) open.push(editor);
    this.editors.set(path, open);
    return open[0] === editor;
  }

  remove(path: string, editor: Editor): Editor | null {
    const open = this.editors.get(path);
    if (!open) return null;
    const index = open.indexOf(editor);
    if (index < 0) return null;
    open.splice(index, 1);
    if (open.length === 0) this.editors.delete(path);
    return index === 0 ? (open[0] ?? null) : null;
  }

  move(from: string, to: string): void {
    const open = this.editors.get(from);
    if (!open) return;
    this.editors.delete(from);
    this.editors.set(to, open);
  }

  editorsOf(path: string): readonly Editor[] {
    return this.editors.get(path) ?? [];
  }

  allEditors(): readonly Editor[] {
    const out: Editor[] = [];
    for (const open of this.editors.values()) out.push(...open);
    return out;
  }
}

export class OpenDeletedMarks {
  private readonly listeners = new Set<(path: string) => boolean>();

  subscribe = (listener: (path: string) => boolean): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  mark = (path: string): boolean => [...this.listeners].filter((listener) => listener(path)).length > 0;
}
