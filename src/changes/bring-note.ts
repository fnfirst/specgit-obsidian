import { type App, FuzzySuggestModal, type Plugin } from "obsidian";

const BRING_NOTE = { command: "Bring in a note from GitHub…", placeholder: "Search notes not in this vault" } as const;

class BringNoteModal extends FuzzySuggestModal<string> {
  constructor(
    app: App,
    private readonly paths: readonly string[],
    private readonly bring: (path: string) => void,
  ) {
    super(app);
    this.setPlaceholder(BRING_NOTE.placeholder);
  }

  getItems(): string[] {
    return [...this.paths];
  }

  getItemText(path: string): string {
    return path.replace(/\.md$/i, "");
  }

  override selectSuggestion(value: Parameters<FuzzySuggestModal<string>["selectSuggestion"]>[0], evt: MouseEvent | KeyboardEvent): void {
    if (evt instanceof KeyboardEvent && evt.isComposing) return;
    super.selectSuggestion(value, evt);
  }

  onChooseItem(path: string): void {
    this.bring(path);
  }
}

export function addBringNoteCommand(plugin: Plugin, missing: () => readonly string[], bring: (path: string) => void): void {
  plugin.addCommand({
    id: "bring-note",
    name: BRING_NOTE.command,
    checkCallback: (checking) => {
      const paths = missing();
      if (paths.length === 0) return false;
      if (!checking) new BringNoteModal(plugin.app, paths, bring).open();
      return true;
    },
  });
}
