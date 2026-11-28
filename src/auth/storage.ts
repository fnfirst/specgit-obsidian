import { hashText } from "../hash";
import { DEFAULT_SERVER, normalizeServer } from "./config";

export interface SecretStore {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
  deleteSecret?(id: string): void;
}

export interface SignInKeeping {
  kept(): boolean;
  keep(on: boolean): void;
}

export interface VolatileStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AuthStorageOptions {
  canEncrypt?: () => boolean;
  keepChoice?: { read(): boolean; write(on: boolean): void };
  moved?: () => void;
  session?: VolatileStore | null;
}

export interface PendingSignIn {
  verifier: string;
  state: string;
  startedAt: number;
}

export const PENDING_TTL_MS = 30 * 60_000;

export function secretId(kind: "refresh" | "server" | "pending", vaultName: string): string {
  const slug = vaultName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/g, "");
  return `specgit-${kind}-${slug || "vault"}-${hashText(vaultName)}`;
}

function deleteSecretOf(secrets: SecretStore, id: string): boolean {
  const remove = (secrets as { deleteSecret?: unknown }).deleteSecret;
  if (typeof remove !== "function") return false;
  try {
    (remove as (id: string) => unknown).call(secrets, id);
    return true;
  } catch {
    return false;
  }
}

export class AuthStorage {
  private readonly refreshId: string;
  private readonly serverId: string;
  private readonly pendingId: string;
  private readonly server: string;
  private readonly sessionRefreshKey: string;
  private readonly sessionPendingKey: string;
  private memory: string | null = null;
  private pendingMemory: string | null = null;
  private settledOffDisk = false;

  constructor(
    private readonly secrets: SecretStore,
    vaultName: string,
    server: string = DEFAULT_SERVER,
    private readonly options: AuthStorageOptions = {},
  ) {
    this.refreshId = secretId("refresh", vaultName);
    this.serverId = secretId("server", vaultName);
    this.pendingId = secretId("pending", vaultName);
    this.server = normalizeServer(server);
    const serverHash = hashText(this.server);
    this.sessionRefreshKey = `${this.refreshId}:${serverHash}`;
    this.sessionPendingKey = `${this.pendingId}:${serverHash}`;
  }

  private readVolatile(key: string): string | null {
    try {
      const value = this.options.session?.getItem(key);
      return typeof value === "string" && value !== "" ? value : null;
    } catch {
      return null;
    }
  }

  private writeVolatile(key: string, value: string): void {
    try {
      this.options.session?.setItem(key, value);
    } catch {
      void 0;
    }
  }

  private clearVolatile(key: string): void {
    try {
      this.options.session?.removeItem(key);
    } catch {
      void 0;
    }
  }

  keptOnDisk(): boolean {
    return this.onDisk();
  }

  private onDisk(): boolean {
    return (this.options.canEncrypt?.() ?? true) || (this.options.keepChoice?.read() ?? false);
  }

  private storedToken(): string | null {
    const token = this.secrets.getSecret(this.refreshId) || null;
    if (token === null) return null;
    return this.secrets.getSecret(this.serverId) === this.server ? token : null;
  }

  private storeToken(token: string): void {
    this.secrets.setSecret(this.serverId, this.server);
    this.secrets.setSecret(this.refreshId, token);
  }

  private settle(announce = true, onDisk = this.onDisk()): boolean {
    if (onDisk) {
      this.settledOffDisk = false;
      const volatileToken = this.memory ?? this.readVolatile(this.sessionRefreshKey);
      if (volatileToken !== null) {
        this.storeToken(volatileToken);
        this.memory = null;
      }
      this.clearVolatile(this.sessionRefreshKey);
      const volatilePending = this.pendingMemory ?? this.readVolatile(this.sessionPendingKey);
      if (volatilePending !== null) {
        this.secrets.setSecret(this.pendingId, volatilePending);
        this.pendingMemory = null;
      }
      this.clearVolatile(this.sessionPendingKey);
      return true;
    }
    if (this.settledOffDisk) return false;
    const stored = this.storedToken();
    const waiting = this.secrets.getSecret(this.pendingId);
    if (waiting) {
      this.pendingMemory ??= waiting;
      this.writeVolatile(this.sessionPendingKey, this.pendingMemory);
    }
    for (const id of [this.refreshId, this.serverId, this.pendingId]) this.removeSecret(id);
    this.settledOffDisk = true;
    if (stored === null) return false;
    this.memory ??= stored;
    this.writeVolatile(this.sessionRefreshKey, this.memory);
    if (announce) this.options.moved?.();
    return false;
  }

  refreshToken(): string | null {
    if (this.settle()) return this.storedToken();
    if (this.memory === null) this.memory = this.readVolatile(this.sessionRefreshKey);
    return this.memory;
  }

  setRefreshToken(token: string): void {
    if (this.settle()) this.storeToken(token);
    else {
      this.memory = token;
      this.writeVolatile(this.sessionRefreshKey, token);
    }
  }

  clearRefreshToken(): void {
    this.memory = null;
    this.clearVolatile(this.sessionRefreshKey);
    this.clearSecret(this.refreshId);
  }

  keeping(): SignInKeeping | null {
    const choice = this.options.keepChoice;
    if ((this.options.canEncrypt?.() ?? true) || !choice) return null;
    return {
      kept: () => choice.read(),
      keep: (on) => {
        choice.write(on);
        this.settledOffDisk = false;
        this.settle(false);
      },
    };
  }

  pending(now: number): PendingSignIn | null {
    const found = this.stored();
    return found !== null && now - found.startedAt <= PENDING_TTL_MS ? found : null;
  }

  expired(now: number): PendingSignIn | null {
    const found = this.stored();
    return found !== null && now - found.startedAt > PENDING_TTL_MS ? found : null;
  }

  private stored(): PendingSignIn | null {
    let stored: string | null;
    if (this.settle()) stored = this.secrets.getSecret(this.pendingId);
    else {
      if (this.pendingMemory === null) this.pendingMemory = this.readVolatile(this.sessionPendingKey);
      stored = this.pendingMemory;
    }
    if (!stored) return null;
    try {
      const found = JSON.parse(stored) as Partial<PendingSignIn>;
      if (typeof found.verifier !== "string" || typeof found.state !== "string" || typeof found.startedAt !== "number") return null;
      return { verifier: found.verifier, state: found.state, startedAt: found.startedAt };
    } catch {
      return null;
    }
  }

  setPending(pending: PendingSignIn): void {
    const raw = JSON.stringify(pending);
    if (this.settle()) this.secrets.setSecret(this.pendingId, raw);
    else {
      this.pendingMemory = raw;
      this.writeVolatile(this.sessionPendingKey, raw);
    }
  }

  clearPending(): void {
    this.pendingMemory = null;
    this.clearVolatile(this.sessionPendingKey);
    this.clearSecret(this.pendingId);
  }

  private clearSecret(id: string): void {
    if (this.onDisk()) this.secrets.setSecret(id, "");
    else this.removeSecret(id);
  }

  private removeSecret(id: string): void {
    const value = this.secrets.getSecret(id);
    if (value === null || value === undefined) return;
    if (deleteSecretOf(this.secrets, id)) return;
    if (value !== "") this.secrets.setSecret(id, "");
  }
}
