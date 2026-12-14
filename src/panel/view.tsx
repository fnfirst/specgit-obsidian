import { ItemView, Scope, type WorkspaceLeaf } from "obsidian";
import { render } from "preact";
import { MARK_ICON } from "../brand/mark";
import { sendFrom } from "../comments/send-key";
import { isDomVisible } from "../editor/visibility";
import type { PanelModel } from "./model";
import { noteHint } from "./note-hint";
import { Panel, type PanelActions, type PanelComments } from "./panel";

export const PANEL_TYPE = "specgit-panel";

const PEOPLE_POLL_MS = 30_000;

export class PanelView extends ItemView {
  private readonly actions: PanelActions;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly model: PanelModel,
    actions: PanelActions,
    private readonly comments: PanelComments,
  ) {
    super(leaf);
    this.actions = actions.noteHint ? actions : { ...actions, noteHint: noteHint(this.app) };
    this.scope = new Scope(this.app.scope);
    this.scope.register(["Mod"], "Enter", () => (sendFrom(this.contentEl.doc.activeElement) ? false : undefined));
  }

  getViewType(): string {
    return PANEL_TYPE;
  }

  getDisplayText(): string {
    return "specgit";
  }

  override getIcon(): string {
    return MARK_ICON;
  }

  private isVisible(): boolean {
    if (!isDomVisible(this.contentEl)) return false;
    const root = (this.leaf as { getRoot?: () => { collapsed?: boolean } | null }).getRoot?.();
    if (root?.collapsed === true) return false;
    const parent = (this.leaf as { parent?: { children?: unknown[]; currentTab?: unknown } }).parent;
    if (parent && Array.isArray(parent.children) && typeof parent.currentTab === "number") {
      return parent.children[parent.currentTab] === this.leaf;
    }
    return true;
  }

  override onOpen(): Promise<void> {
    this.register(this.model.attach(() => this.isVisible()));
    this.registerInterval(window.setInterval(() => this.model.askPeople(), PEOPLE_POLL_MS));
    render(<Panel model={this.model} actions={this.actions} comments={this.comments} />, this.contentEl);
    return Promise.resolve();
  }

  override onClose(): Promise<void> {
    render(null, this.contentEl);
    return Promise.resolve();
  }
}
