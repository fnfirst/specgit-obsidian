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
  const shown = new Map<string, ReturnType<typeof model.state>["choices"] extends ReadonlyMap<string, infer C> ? C : never>();
  const show = (): void => {
    const waiting = new Map(connections.askedDocs().flatMap((doc) => {
      const path = model.vaultPathFor(doc.path);
      return path !== undefined && deps.documentAt(path)?.repo === doc.repo ? [[path, doc] as const] : [];
    }));
    for (const [path, prev] of [...shown]) {
      if (waiting.has(path)) continue;
      shown.delete(path);
      if (model.state().choices.get(path) === prev) model.offerChoice(path, null);
    }
    for (const [path, doc] of waiting) {
      if (!model.state().choices.has(path)) {
        const choice = {
          words: CHOICE_WORDS.live,
          label: DRAFT_SAID.chooseButton,
          live: true as const,
          run: () => plugin.app.workspace.openLinkText(path, "").then(() => connections.choose(doc, true)),
        };
        shown.set(path, choice);
        model.offerChoice(path, choice);
      }
    }
  };
  plugin.register(connections.onChoice(show));
  plugin.register(model.subscribe(show));
  plugin.registerEvent(plugin.app.vault.on("rename", (file: TAbstractFile, old: string) => connections.moveAsked(deps.documentAt(old), deps.documentAt(file.path))));
  plugin.registerEvent(plugin.app.vault.on("delete", (file: TAbstractFile) => connections.moveAsked(deps.documentAt(file.path), null)));
  show();
}
