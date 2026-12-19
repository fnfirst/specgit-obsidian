import type { Plugin } from "obsidian";
import type { SpecgitAccount } from "../account";
import type { SpecgitAuth } from "../auth";
import { resetLocallyCreated } from "../changes/local-new";
import type { GitBases } from "../disk/git-bases";
import type { ConnectionLifecycle } from "../network/lifecycle";
import type { RoomPool } from "../room/pool";
import { appHidden, watchWindows } from "../windows";
import type { Connections } from "./connections";

export function followSignIn(deps: {
  plugin: Plugin;
  auth: SpecgitAuth;
  account: SpecgitAccount;
  rooms: RoomPool;
  connections: Connections;
  gitBases: GitBases;
  stayConnected: () => boolean;
}): void {
  const { plugin, auth, account, rooms, connections, gitBases, stayConnected } = deps;
  account.onWho(() => rooms.identityChanged());
  plugin.register(
    auth.onChange((event) => {
      if (event.kind === "signed_in") {
        void account.beginSignIn().catch(() => undefined);
        if (event.over) {
          resetLocallyCreated(plugin);
          connections.reset();
          rooms.reset();
        } else if (stayConnected()) {
          connections.defaultsChanged();
        }
        rooms.retryFailed(0);
        gitBases.resume();
      } else if (event.kind === "signed_out") {
        resetLocallyCreated(plugin);
        connections.reset();
        rooms.reset();
        void account.forgetLogin().catch(() => undefined);
      }
    }),
  );
  void account.learnWhoIfOwed();
}

export function watchConnection(deps: {
  plugin: Plugin;
  lifecycle: ConnectionLifecycle;
  account: SpecgitAccount;
  onResume?: () => void;
}): void {
  const { plugin, lifecycle, account, onResume } = deps;
  const askIfOwed = (): void => void account.learnWhoIfOwed();
  watchWindows(plugin, (win, on) => {
    on(win.document, "visibilitychange", () => {
      if (!appHidden()) {
        onResume?.();
        lifecycle.resumed();
        askIfOwed();
      } else lifecycle.hidden();
    });
    on(win, "focus", () => {
      onResume?.();
      lifecycle.resumed();
      askIfOwed();
    });
  });
  plugin.registerDomEvent(window, "online", () => {
    lifecycle.online();
    askIfOwed();
  });
  plugin.addCommand({ id: "reconnect", name: "Reconnect live notes", callback: () => lifecycle.online() });
}
