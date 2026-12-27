import { type App, Notice, type Plugin } from "obsidian";
import { hashText } from "../hash";
import { openExternalUrl } from "../links";
import { showNoticeWithAction } from "../notices";
import { randomToken } from "./pkce";
import type { DocumentRef } from "../mapping";
import type { AskedStep } from "../token-source";
import { AUTH_ACTION, DEFAULT_SERVER, isDefaultServer, normalizeServer, serverHost } from "./config";
import { SpecgitBinaryFetch } from "./binary-fetch";
import { SIGNED_OUT_MESSAGE } from "./errors";
import { SpecgitGitCopy } from "./git-copy";
import { obsidianTransport } from "./obsidian-transport";
import { PasteCodeModal } from "./paste-modal";
import { SpecgitRoomPeople } from "./room-people";
import { SpecgitAuth, type AuthEvent } from "./session";
import { AuthStorage, secretId, type SecretStore, type VolatileStore } from "./storage";
import { SpecgitTokenSource } from "./token-source";

export interface AuthSetup {
  auth: SpecgitAuth;
  tokens: SpecgitTokenSource;
  gitCopy: SpecgitGitCopy;
  roomPeople: SpecgitRoomPeople;
  binary: SpecgitBinaryFetch;
  signIn: (options?: { install?: boolean }) => Promise<void>;
  unkeptSessionEnded: () => boolean;
}

export interface AuthSetupOptions {
  server?: string;
  notify?: (message: string) => void;
  notifyUntilDismissed?: (message: string) => void;
  pendingSteps?: (doc: DocumentRef) => readonly AskedStep[];
  confirmServer?: (host: string) => Promise<boolean>;
  onOutdated?: (message: string) => void;
  visibleOf?: (doc: DocumentRef) => boolean;
  heldOf?: () => ReadonlyArray<{ room: string; visible: boolean }>;
  onEvicted?: (rooms: readonly string[]) => void;
}

export const SIGN_IN_NOT_KEPT_NOTICE =
  "You'll sign in each time Obsidian opens. To stay signed in, turn on Keep me signed in on this computer in settings.";

export const UNKEPT_SESSION_ENDED_KEY = "specgit-unkept-session-ended";

const SECRET_STORAGE_EXPECTED_KEY = "specgit-secret-storage-expected";
const SECRET_STORAGE_LOST_KEY = "specgit-secret-storage-lost";
const CANARY_VALUE = "1";
const INSTALL_ID_KEY = "specgit-install-id";

export function installationId(app: Pick<App, "loadLocalStorage" | "saveLocalStorage">): string {
  const kept: unknown = app.loadLocalStorage(INSTALL_ID_KEY);
  if (typeof kept === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(kept)) return kept;
  const made = randomToken(24);
  app.saveLocalStorage(INSTALL_ID_KEY, made);
  return made;
}

const KEEP_SIGNED_IN_KEY = "specgit-keep-signed-in";

function hasEncryptionCheck(secrets: unknown): boolean {
  return typeof (secrets as { isEncryptionAvailable?: unknown } | null)?.isEncryptionAvailable === "function";
}

export function canEncryptSecrets(secrets: unknown): boolean {
  const check = (secrets as { isEncryptionAvailable?: unknown } | null)?.isEncryptionAvailable;
  if (typeof check !== "function") return true;
  try {
    return (check as () => unknown).call(secrets) !== false;
  } catch {
    return true;
  }
}

function localSecretStore(app: Pick<App, "loadLocalStorage" | "saveLocalStorage">): SecretStore {
  const keyOf = (id: string): string => `specgit-kept:${id}`;
  return {
    getSecret: (id) => {
      const value: unknown = app.loadLocalStorage(keyOf(id));
      return typeof value === "string" && value !== "" ? value : null;
    },
    setSecret: (id, secret) => {
      app.saveLocalStorage(keyOf(id), secret !== "" ? secret : null);
    },
    deleteSecret: (id) => {
      app.saveLocalStorage(keyOf(id), null);
    },
  };
}

function volatileSessionStorage(): VolatileStore | null {
  try {
    if (typeof window === "undefined") return null;
    const store = (window as { sessionStorage?: unknown }).sessionStorage as Partial<VolatileStore> | undefined;
    if (!store || typeof store.getItem !== "function" || typeof store.setItem !== "function" || typeof store.removeItem !== "function") return null;
    return store as VolatileStore;
  } catch {
    return null;
  }
}

export function setUpAuth(plugin: Plugin, options: AuthSetupOptions = {}): AuthSetup {
  const server = options.server ?? DEFAULT_SERVER;
  const notify = options.notify ?? ((message) => void new Notice(message));
  const notifyUntilDismissed = options.notifyUntilDismissed ?? ((message) => void new Notice(message, 0));
  const { app, manifest } = plugin;
  const vaultName = app.vault.getName();
  const sessionStore = volatileSessionStorage();
  const notKeptKey = `specgit-not-kept-notified:${hashText(`${vaultName}\0${normalizeServer(server)}`)}`;
  let notKeptNotified = false;
  const wasNotKeptNotified = (): boolean => {
    if (notKeptNotified) return true;
    try {
      return sessionStore?.getItem(notKeptKey) === "1";
    } catch {
      return false;
    }
  };
  const markNotKeptNotified = (): void => {
    notKeptNotified = true;
    try {
      sessionStore?.setItem(notKeptKey, "1");
    } catch {
      void 0;
    }
  };
  const clearNotKeptNotified = (): void => {
    notKeptNotified = false;
    try {
      sessionStore?.removeItem(notKeptKey);
    } catch {
      void 0;
    }
  };
  const markUnkeptSession = (ended: boolean): void => {
    app.saveLocalStorage(UNKEPT_SESSION_ENDED_KEY, ended ? "1" : null);
  };
  const canaryId = secretId("canary", vaultName);
  const refreshId = secretId("refresh", vaultName);
  const readCanary = (): boolean => {
    try {
      return app.secretStorage.getSecret(canaryId) === CANARY_VALUE;
    } catch {
      return false;
    }
  };
  const writeCanary = (): boolean => {
    try {
      app.secretStorage.setSecret(canaryId, CANARY_VALUE);
      return true;
    } catch {
      return false;
    }
  };
  const clearCanary = (): void => {
    try {
      const value = app.secretStorage.getSecret(canaryId);
      if (value === null || value === undefined) return;
      const remove = (app.secretStorage as { deleteSecret?: unknown }).deleteSecret;
      if (typeof remove === "function") {
        (remove as (id: string) => unknown).call(app.secretStorage, canaryId);
      } else if (value !== "") {
        app.secretStorage.setSecret(canaryId, "");
      }
    } catch {
      void 0;
    }
  };
  const hasAnySecretToken = (): boolean => {
    try {
      return Boolean(app.secretStorage.getSecret(refreshId));
    } catch {
      return false;
    }
  };

  let secretStorageLost = false;
  let lostDetectedNow = false;
  if (hasEncryptionCheck(app.secretStorage)) {
    if (app.loadLocalStorage(SECRET_STORAGE_EXPECTED_KEY) !== null) app.saveLocalStorage(SECRET_STORAGE_EXPECTED_KEY, null);
    if (app.loadLocalStorage(SECRET_STORAGE_LOST_KEY) !== null) app.saveLocalStorage(SECRET_STORAGE_LOST_KEY, null);
    clearCanary();
  } else {
    const canaryPresent = readCanary();
    const tokenPresent = hasAnySecretToken();
    const expected = app.loadLocalStorage(SECRET_STORAGE_EXPECTED_KEY) === "1";
    const wasLost = app.loadLocalStorage(SECRET_STORAGE_LOST_KEY) === "1";
    if (canaryPresent || tokenPresent) {
      secretStorageLost = false;
      if (wasLost) app.saveLocalStorage(SECRET_STORAGE_LOST_KEY, null);
    } else if (expected) {
      secretStorageLost = true;
      lostDetectedNow = true;
      app.saveLocalStorage(SECRET_STORAGE_LOST_KEY, "1");
      app.saveLocalStorage(SECRET_STORAGE_EXPECTED_KEY, null);
    } else {
      secretStorageLost = wasLost;
    }
  }

  let notifyNotKept = (): void => undefined;

  const auth = new SpecgitAuth({
    server,
    version: manifest.version,
    vaultName,
    installId: installationId(app),
    storage: new AuthStorage(app.secretStorage, vaultName, server, {
      canEncrypt: () => (hasEncryptionCheck(app.secretStorage) ? canEncryptSecrets(app.secretStorage) : !secretStorageLost),
      fallbackSecrets: localSecretStore(app),
      useFallback: () => !hasEncryptionCheck(app.secretStorage) && secretStorageLost,
      session: sessionStore,
      moved: () => {
        markUnkeptSession(true);
        notifyNotKept();
      },
      keepChoice: {
        read: () => app.loadLocalStorage(KEEP_SIGNED_IN_KEY) === "1",
        write: (on) => {
          app.saveLocalStorage(KEEP_SIGNED_IN_KEY, on ? "1" : null);
          if (on) {
            markUnkeptSession(false);
            clearNotKeptNotified();
          } else if (auth.isSignedIn()) {
            markUnkeptSession(true);
          }
        },
      },
    }),
    transport: obsidianTransport,
    openBrowser: (url) => void openExternalUrl(url, server),
  });
  notifyNotKept = (): void => {
    if (wasNotKeptNotified()) return;
    markNotKeptNotified();
    const keeping = auth.keeping();
    if (options.notifyUntilDismissed) {
      notifyUntilDismissed(SIGN_IN_NOT_KEPT_NOTICE);
    } else if (keeping !== null && typeof createFragment === "function") {
      showNoticeWithAction(
        SIGN_IN_NOT_KEPT_NOTICE,
        "Keep me signed in",
        () => {
          keeping.keep(true);
          notify("You'll stay signed in on this computer.");
        },
        true,
        { pinned: true },
      );
    } else {
      notifyUntilDismissed(SIGN_IN_NOT_KEPT_NOTICE);
    }
  };
  if (lostDetectedNow && !auth.isSignedIn()) {
    const keeping = auth.keeping();
    if (keeping !== null && !keeping.kept()) {
      markUnkeptSession(true);
      notifyNotKept();
    }
  }
  const tokens = new SpecgitTokenSource({
    server,
    version: manifest.version,
    auth,
    transport: obsidianTransport,
    ...(options.pendingSteps ? { pendingSteps: options.pendingSteps } : {}),
    ...(options.onOutdated ? { onOutdated: options.onOutdated } : {}),
    ...(options.visibleOf ? { visibleOf: options.visibleOf } : {}),
    ...(options.heldOf ? { heldOf: options.heldOf } : {}),
    ...(options.onEvicted ? { onEvicted: options.onEvicted } : {}),
  });
  const binary = new SpecgitBinaryFetch({
    server,
    version: manifest.version,
    auth,
    ...(options.onOutdated ? { onOutdated: options.onOutdated } : {}),
  });
  const gitCopy = new SpecgitGitCopy({
    server,
    version: manifest.version,
    auth,
    transport: obsidianTransport,
    binaryFetch: binary,
    ...(options.onOutdated ? { onOutdated: options.onOutdated } : {}),
  });
  const roomPeople = new SpecgitRoomPeople({
    server,
    version: manifest.version,
    auth,
    transport: obsidianTransport,
    ...(options.onOutdated ? { onOutdated: options.onOutdated } : {}),
  });

  let modal: PasteCodeModal | null = null;
  const closeModal = () => {
    modal?.close();
    modal = null;
  };

  const target = isDefaultServer(server) ? "specgit" : serverHost(server);

  const heard = (event: AuthEvent): void => {
    switch (event.kind) {
      case "signed_in": {
        closeModal();
        notify(`Signed in to ${target}.`);
        const keeping = auth.keeping();
        if (keeping !== null && !keeping.kept()) {
          markUnkeptSession(true);
          notifyNotKept();
        } else {
          markUnkeptSession(false);
        }
        if (!hasEncryptionCheck(app.secretStorage) && !secretStorageLost && writeCanary()) {
          app.saveLocalStorage(SECRET_STORAGE_EXPECTED_KEY, "1");
        }
        break;
      }
      case "declined":
        closeModal();
        notify("Sign-in cancelled. Choose Sign in to try again.");
        break;
      case "failed":
        if (!auth.isWaiting()) modal?.didntFinish();
        notify(event.error.message);
        break;
      case "signed_out":
        clearNotKeptNotified();
        app.saveLocalStorage(SECRET_STORAGE_EXPECTED_KEY, null);
        clearCanary();
        if (event.reason === "chosen") markUnkeptSession(false);
        notify(event.reason === "chosen" ? `Signed out of ${target}.` : SIGNED_OUT_MESSAGE);
        break;
      case "started":
      case "keeping_changed":
        break;
    }
  };
  plugin.register(auth.onChange(heard));
  const endOnWindowClose = (): void => {
    clearNotKeptNotified();
    void auth.endUnkept();
  };
  const canWatchWindow = typeof window !== "undefined" && typeof window.addEventListener === "function" && typeof window.removeEventListener === "function";
  if (canWatchWindow) {
    window.addEventListener("beforeunload", endOnWindowClose);
    window.addEventListener("pagehide", endOnWindowClose);
  }
  plugin.register(() => {
    if (canWatchWindow) {
      window.removeEventListener("beforeunload", endOnWindowClose);
      window.removeEventListener("pagehide", endOnWindowClose);
    }
  });

  plugin.registerObsidianProtocolHandler(AUTH_ACTION, (params) => auth.handleLink(params));

  const signIn = async (signInOptions: { install?: boolean } = {}): Promise<void> => {
    if (!isDefaultServer(server) && options.confirmServer && !(await options.confirmServer(serverHost(server)))) return;
    closeModal();
    await auth.signIn(signInOptions);
    const confirmPhrase = auth.confirmPhrase();
    modal = new PasteCodeModal(app, (code) => auth.completeWithCode(code), () => void auth.reopenBrowser(), {
      signInAgain: () => void signIn(),
      ...(confirmPhrase ? { confirmPhrase } : {}),
    });
    modal.open();
  };

  const unkeptSessionEnded = (): boolean => !auth.isSignedIn() && app.loadLocalStorage(UNKEPT_SESSION_ENDED_KEY) === "1";

  return { auth, tokens, gitCopy, roomPeople, binary, signIn, unkeptSessionEnded };
}

export function addAuthCommands(plugin: Plugin, setup: Pick<AuthSetup, "auth" | "signIn">): void {
  plugin.addCommand({
    id: "sign-in",
    name: "Sign in",
    icon: "log-in",
    aliases: ["login", "connect github", "authenticate"],
    checkCallback: (checking) => {
      if (setup.auth.isSignedIn()) return false;
      if (!checking) void setup.signIn();
      return true;
    },
  });
  plugin.addCommand({
    id: "sign-out",
    name: "Sign out",
    icon: "log-out",
    aliases: ["logout", "disconnect account"],
    checkCallback: (checking) => {
      if (!setup.auth.isSignedIn()) return false;
      if (!checking) void setup.auth.signOut();
      return true;
    },
  });
}
