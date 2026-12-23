import type { Plugin, TAbstractFile } from "obsidian";
import type { ChangesModel } from "../changes/model";
import type { DocumentRef } from "../mapping";
import { CHOICE_WORDS, DRAFT_SAID } from "../stay/words";
import type { Connections } from "./connections";

export function keepQuestionsShown(deps: {
  plugin: Plugin;
  connections: Connections;
  model: Pick<ChangesModel, "state" | "subscribe" | "offerChoice" | "vaultPathFor">;
  documentAt: (path: string) => DocumentRef | null;
}): void {
  const { plugin, connections, model } = deps;
  let shown = new Set<string>();
  const show = (): void => {
    const waiting = new Map(connections.askedDocs().flatMap((doc) => {
      const path = model.vaultPathFor(doc.path);
      return path !== undefined && deps.documentAt(path)?.repo === doc.repo ? [[path, doc] as const] : [];
    }));
    const gone = [...shown].filter((path) => !waiting.has(path));
    shown = new Set(waiting.keys());
    gone.forEach((path) => model.offerChoice(path, null));
    for (const [path, doc] of waiting) {
      if (!model.state().choices.has(path)) model.offerChoice(path, { words: CHOICE_WORDS.live, label: DRAFT_SAID.chooseButton, run: () => void plugin.app.workspace.openLinkText(path, "").then(() => connections.choose(doc, true)) });
    }
  };
  plugin.register(connections.onChoice(show));
  plugin.register(model.subscribe(show));
  plugin.registerEvent(plugin.app.vault.on("rename", (file: TAbstractFile, old: string) => connections.moveAsked(deps.documentAt(old), deps.documentAt(file.path))));
  plugin.registerEvent(plugin.app.vault.on("delete", (file: TAbstractFile) => connections.moveAsked(deps.documentAt(file.path), null)));
  show();
}
