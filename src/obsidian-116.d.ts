import "obsidian";

declare module "obsidian" {
  interface Command {
    aliases?: string[];
  }

  interface Workspace {
    on(
      name: "link-menu",
      callback: (menu: Menu, link: string, sourcePath: string, file: TFile | null, source: string) => unknown,
      ctx?: unknown,
    ): EventRef;
  }
}
