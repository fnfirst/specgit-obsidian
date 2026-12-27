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
  fallbackSecrets?: SecretStore | null;
  useFallback?: () => boolean;
}

export interface PendingSignIn {
  verifier: string;
  state: string;
  startedAt: number;
}

export const PENDING_TTL_MS = 30 * 60_000;

export function secretId(kind: "refresh" | "server" | "pending" | "canary", vaultName: string): string {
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

  private usingFallback(): boolean {
    return this.options.fallbackSecrets != null && (this.options.useFallback?.() ?? false);
  }

  private diskStore(): SecretStore {
    return this.usingFallback() ? this.options.fallbackSecrets! : this.secrets;
  }

  private readTokenFrom(store: SecretStore): string | null {
    const token = store.getSecret(this.refreshId) || null;
    if (token === null) return null;
    return store.getSecret(this.serverId) === this.server ? token : null;
  }

  private writeTokenTo(store: SecretStore, token: string): void {
    store.setSecret(this.serverId, this.server);
    store.setSecret(this.refreshId, token);
  }

  private settle(announce = true, onDisk = this.onDisk()): boolean {
    const fallback = this.options.fallbackSecrets ?? null;
    if (onDisk) {
      this.settledOffDisk = false;
      const target = this.diskStore();
      const other = target === this.secrets ? fallback : this.secrets;
      const volatileToken = this.memory ?? this.readVolatile(this.sessionRefreshKey);
      const migratedToken = volatileToken ?? (this.readTokenFrom(target) === null && other !== null ? this.readTokenFrom(other) : null);
      if (migratedToken !== null) {
        this.writeTokenTo(target, migratedToken);
        this.memory = null;
      }
      this.clearVolatile(this.sessionRefreshKey);
      const volatilePending = this.pendingMemory ?? this.readVolatile(this.sessionPendingKey);
      const migratedPending = volatilePending ?? (!target.getSecret(this.pendingId) && other !== null ? other.getSecret(this.pendingId) || null : null);
      if (migratedPending !== null) {
        target.setSecret(this.pendingId, migratedPending);
        this.pendingMemory = null;
      }
      this.clearVolatile(this.sessionPendingKey);
      if (other !== null) {
        for (const id of [this.refreshId, this.serverId, this.pendingId]) this.removeFrom(other, id);
      }
      return true;
    }
    if (this.settledOffDisk) return false;
    const stored = this.readTokenFrom(this.secrets) ?? (fallback !== null ? this.readTokenFrom(fallback) : null);
    const waiting = this.secrets.getSecret(this.pendingId) || fallback?.getSecret(this.pendingId) || null;
    if (waiting) {
      this.pendingMemory ??= waiting;
      this.writeVolatile(this.sessionPendingKey, this.pendingMemory);
    }
    for (const id of [this.refreshId, this.serverId, this.pendingId]) {
      this.removeFrom(this.secrets, id);
      if (fallback !== null) this.removeFrom(fallback, id);
    }
    this.settledOffDisk = true;
    if (stored === null) return false;
    this.memory ??= stored;
    this.writeVolatile(this.sessionRefreshKey, this.memory);
    if (announce) this.options.moved?.();
    return false;
  }

  refreshToken(): string | null {
    if (this.settle()) return this.readTokenFrom(this.diskStore());
    if (this.memory === null) this.memory = this.readVolatile(this.sessionRefreshKey);
    return this.memory;
  }

  setRefreshToken(token: string): void {
    if (this.settle()) this.writeTokenTo(this.diskStore(), token);
    else {
      this.memory = token;
      this.writeVolatile(this.sessionRefreshKey, token);
    }
  }

  clearRefreshToken(): void {
    this.memory = null;
    this.clearVolatile(this.sessionRefreshKey);
    if (this.usingFallback()) {
      this.removeFrom(this.secrets, this.refreshId);
      this.removeFrom(this.secrets, this.serverId);
    } else {
      this.clearSecret(this.refreshId);
    }
    const fallback = this.options.fallbackSecrets;
    if (fallback) {
      this.removeFrom(fallback, this.refreshId);
      this.removeFrom(fallback, this.serverId);
    }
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
    if (this.settle()) stored = this.diskStore().getSecret(this.pendingId);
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
    if (this.settle()) this.diskStore().setSecret(this.pendingId, raw);
    else {
      this.pendingMemory = raw;
      this.writeVolatile(this.sessionPendingKey, raw);
    }
  }

  clearPending(): void {
    this.pendingMemory = null;
    this.clearVolatile(this.sessionPendingKey);
    if (this.usingFallback()) this.removeFrom(this.secrets, this.pendingId);
    else this.clearSecret(this.pendingId);
    const fallback = this.options.fallbackSecrets;
    if (fallback) this.removeFrom(fallback, this.pendingId);
  }

  private clearSecret(id: string): void {
    if (this.onDisk()) this.secrets.setSecret(id, "");
    else this.removeFrom(this.secrets, id);
  }

  private removeFrom(store: SecretStore, id: string): void {
    const value = store.getSecret(id);
    if (value === null || value === undefined) return;
    if (deleteSecretOf(store, id)) return;
    if (value !== "") store.setSecret(id, "");
  }
}
