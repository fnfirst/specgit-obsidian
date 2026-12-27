import { type App, type Plugin, PluginSettingTab, requireApiVersion, Setting, type SettingControl, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import { drawLogo, TAGLINE } from "./brand/mark";
import { supportPageUrl } from "./report/report";
import { DEFAULT_SERVER, isDefaultServer, isServerAddress, normalizeServer, serverHost } from "./auth/config";
import { isBranchName } from "./auth/note-branch";
import type { SignInKeeping } from "./auth/storage";
import { safeExternalUrl } from "./links";
import { isRepoName, type KnownRepo, type KnownRepos, type MappingSettings, normalizeFolder, parseRepoFolderEntry, repoFolderKey, withKnownRepo } from "./mapping";
import { CHANGE, CHOOSE_A_REPOSITORY_FIRST, CHOOSE_REPOSITORY, NO_REPOSITORY_YET, outsideStays, WHOLE_VAULT } from "./pick/words";
import type { Identity } from "./presence";
import { SOMEONE } from "./shared/review-flow";
import type { StayDrafts } from "./stay/draft-state";
import { STAY, STAY_DRAFTS_WORDS } from "./stay/words";
import { takenViewsLine } from "./bases/registry";
import { TAKEN_HEADING } from "./bases/words";
import { UPDATE, UPDATE_AVAILABLE, type UpdateNotice, updateWords } from "./update-notice";

export interface Settings extends MappingSettings {
  server: string;
  login: string;
  displayName: string;
  avatarUrl: string;
  color: string;
  stayConnected: boolean;
  stayOffered: boolean;
  stayDrafts: StayDrafts;
}

const DEVICE_KEYS: ReadonlySet<keyof Settings> = new Set<keyof Settings>(["stayConnected", "stayOffered", "login", "displayName", "avatarUrl", "knownRepos"]);

export function withoutDeviceSettings(settings: Settings): Partial<Settings> {
  const entries = Object.entries(settings).filter(([key, value]) => {
    if (DEVICE_KEYS.has(key as never)) return false;
    if (key === "repoFolders") return typeof value === "object" && value !== null && Object.keys(value as Record<string, unknown>).length > 0;
    return true;
  });
  return Object.fromEntries(entries);
}

function readRepoFolders(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, rawFolder] of Object.entries(value as Record<string, unknown>)) {
    if (typeof rawFolder !== "string") continue;
    const parsed = parseRepoFolderEntry(key);
    if (!parsed) continue;
    out[repoFolderKey(parsed.repo, parsed.server)] = normalizeFolder(rawFolder);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

function parseKnownRepos(value: unknown): KnownRepos | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  let out: KnownRepos = {};
  for (const [key, given] of Object.entries(value as Record<string, unknown>)) {
    const parsed = parseRepoFolderEntry(key);
    if (!parsed || typeof given !== "object" || given === null) continue;
    const { branch, turn, id, hadCommits } = given as { branch?: unknown; turn?: unknown; id?: unknown; hadCommits?: unknown };
    const known: KnownRepo = {
      ...(isBranchName(branch) ? { branch } : {}),
      ...(isWhole(turn) ? { turn } : {}),
      ...(isWhole(id) ? { id } : {}),
      ...(hadCommits === true ? { hadCommits } : {}),
    };
    if (Object.keys(known).length > 0) out = withKnownRepo(out, parsed.repo, known, parsed.server);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const DEVICE_KEY = "specgit-device-settings";

export interface StayPlace {
  server: string;
  repo: string;
  folder: string;
}

export function stayPlaceOf(settings: Pick<Settings, "server" | "repo" | "folder">): StayPlace {
  return { server: normalizeServer(settings.server), repo: settings.repo.trim(), folder: normalizeFolder(settings.folder) };
}

export function sameStayPlace(a: StayPlace, b: StayPlace): boolean {
  return a.server === b.server && a.repo === b.repo && a.folder === b.folder;
}

function parseStayPlace(value: unknown): StayPlace | null {
  if (typeof value !== "object" || value === null) return null;
  const given = value as { server?: unknown; repo?: unknown; folder?: unknown };
  if (typeof given.server !== "string" || typeof given.repo !== "string" || typeof given.folder !== "string") return null;
  return { server: normalizeServer(given.server), repo: given.repo.trim(), folder: normalizeFolder(given.folder) };
}

function parseTrustedServers(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim().toLowerCase()))];
}

type DeviceValues = Pick<Settings, "stayConnected" | "stayOffered" | "login" | "displayName" | "avatarUrl" | "knownRepos">;
type DeviceWriteInput = Pick<Settings, "stayConnected" | "stayOffered"> & Partial<Pick<Settings, "login" | "displayName" | "avatarUrl" | "knownRepos">>;

export class DeviceSettings {
  constructor(private readonly state: { load(key: string): unknown; save(key: string, value: unknown): void }) {}

  private raw(): Record<string, unknown> {
    let stored: unknown = null;
    try {
      stored = this.state.load(DEVICE_KEY);
    } catch {
      void 0;
    }
    return (typeof stored === "object" && stored !== null ? stored : {}) as Record<string, unknown>;
  }

  private saveRaw(next: Record<string, unknown>): void {
    try {
      this.state.save(DEVICE_KEY, next);
    } catch {
      void 0;
    }
  }

  private compose(
    given: Record<string, unknown>,
    patch: Partial<DeviceValues & { stayPlace: StayPlace | null; trustedServers: string[] }>,
  ): Record<string, unknown> {
    const stayConnected = patch.stayConnected ?? (given.stayConnected === true);
    const stayOffered = patch.stayOffered ?? (given.stayOffered === true);
    const login = patch.login !== undefined ? patch.login : (typeof given.login === "string" ? given.login : "");
    const displayName = patch.displayName !== undefined ? patch.displayName : (typeof given.displayName === "string" ? given.displayName : "");
    const avatarUrl = patch.avatarUrl !== undefined ? patch.avatarUrl : (typeof given.avatarUrl === "string" ? given.avatarUrl : "");
    const stayPlace = "stayPlace" in patch ? (patch.stayPlace ? stayPlaceOf(patch.stayPlace) : null) : parseStayPlace(given.stayPlace);
    const trustedServers = patch.trustedServers ?? parseTrustedServers(given.trustedServers);
    const knownRepos = patch.knownRepos ?? parseKnownRepos(given.knownRepos);
    return {
      stayConnected,
      stayOffered,
      ...(login !== "" ? { login } : {}),
      ...(displayName !== "" ? { displayName } : {}),
      ...(avatarUrl !== "" ? { avatarUrl } : {}),
      ...(stayPlace ? { stayPlace } : {}),
      ...(trustedServers.length > 0 ? { trustedServers } : {}),
      ...(knownRepos === undefined ? {} : { knownRepos }),
    };
  }

  read(): DeviceValues {
    const given = this.raw();
    const knownRepos = parseKnownRepos(given.knownRepos);
    return {
      stayConnected: given.stayConnected === true,
      stayOffered: given.stayOffered === true,
      login: typeof given.login === "string" ? given.login : "",
      displayName: typeof given.displayName === "string" ? given.displayName : "",
      avatarUrl: typeof given.avatarUrl === "string" ? given.avatarUrl : "",
      ...(knownRepos === undefined ? {} : { knownRepos }),
    };
  }

  write(settings: DeviceWriteInput, options?: { stayPlace?: StayPlace | null }): void {
    const given = this.raw();
    this.saveRaw(
      this.compose(given, {
        stayConnected: settings.stayConnected,
        stayOffered: settings.stayOffered,
        ...(settings.login !== undefined ? { login: settings.login } : {}),
        ...(settings.displayName !== undefined ? { displayName: settings.displayName } : {}),
        ...(settings.avatarUrl !== undefined ? { avatarUrl: settings.avatarUrl } : {}),
        ...(settings.knownRepos !== undefined ? { knownRepos: settings.knownRepos } : {}),
        ...(options && "stayPlace" in options ? { stayPlace: options.stayPlace ?? null } : {}),
      }),
    );
  }

  readStayPlace(): StayPlace | null {
    return parseStayPlace(this.raw().stayPlace);
  }

  writeStayPlace(place: StayPlace | null): void {
    this.saveRaw(this.compose(this.raw(), { stayPlace: place }));
  }

  isTrustedServer(host: string): boolean {
    return parseTrustedServers(this.raw().trustedServers).includes(host.trim().toLowerCase());
  }

  trustServer(host: string): void {
    const clean = host.trim().toLowerCase();
    if (clean === "") return;
    const given = this.raw();
    const trustedServers = [...new Set([...parseTrustedServers(given.trustedServers), clean])];
    this.saveRaw(this.compose(given, { trustedServers }));
  }
}

export const DEFAULT_SETTINGS: Settings = { repo: "", folder: "", server: DEFAULT_SERVER, login: "", displayName: "", avatarUrl: "", color: "", stayConnected: false, stayOffered: false, stayDrafts: "everyone" };

export function readSettings(stored: unknown): Settings {
  const given = (typeof stored === "object" && stored !== null ? stored : {}) as Record<string, unknown>;
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof Settings>) {
    if (DEVICE_KEYS.has(key)) continue;
    const value = given[key];
    if (typeof value === "string" && typeof DEFAULT_SETTINGS[key] === "string") (settings[key] as string) = value;
    else if (typeof value === "boolean" && typeof DEFAULT_SETTINGS[key] === "boolean") (settings[key] as boolean) = value;
  }
  settings.stayDrafts = given.stayDrafts === "mine" ? "mine" : "everyone";
  settings.server = isServerAddress(settings.server) ? normalizeServer(settings.server) : DEFAULT_SERVER;
  const repoFolders = readRepoFolders(given.repoFolders);
  if (repoFolders) settings.repoFolders = repoFolders;
  return settings;
}

export function identityFrom(settings: Settings): Identity {
  const login = settings.login.trim();
  return { name: settings.displayName.trim() || login || SOMEONE, login, color: settings.color.trim(), avatarUrl: settings.avatarUrl.trim() };
}

export interface Account {
  signedIn(): boolean;
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  onChange(listener: () => void): () => void;
  keeping?(): SignInKeeping | null;
}

export interface SettingsHost {
  config: Settings;
  saveConfig(): Promise<void>;
  setStayConnected(on: boolean): Promise<void>;
  recordStayPlace?(): void;
  linked?(): void;
  onSaved?(listener: () => void): () => void;
}

type TypedSetting = Exclude<{ [K in keyof Settings]-?: Settings[K] extends string ? K : never }[keyof Settings], "login" | "displayName" | "avatarUrl" | "stayDrafts">;

function accountText(signedIn: boolean, login: string, server: string): string {
  if (!signedIn) return "Not signed in. Sign in with GitHub to edit notes live.";
  const target = isDefaultServer(server) ? "specgit" : serverHost(server);
  return login ? `Signed in to ${target} as @${login}.` : `Signed in to ${target}.`;
}

export const NOT_KEPT = "This computer can't store your sign-in securely, so you'll sign in each time you open Obsidian.";
export const KEPT_UNSECURED = "Your sign-in is kept on this computer, though it can't be stored securely here.";
export const KEEP_SIGNED_IN = "Keep me signed in on this computer";

export const TYPING_PAUSE_MS = 1_500;

const CURSOR_COLOR_DESC = "The color other people see your cursor in, like #958DF1. Leave it empty and specgit picks one.";
const REPORT_DESC = "Tell the specgit team something went wrong. You choose what is sent.";
const SERVER_DESC = "For specgit's own development. Restart Obsidian after changing it.";

interface SpecgitRow {
  name: string;
  desc?: string;
  aliases?: string[];
  searchable?: boolean;
  visible?: boolean | (() => boolean);
  control?: SettingControl;
  render: (setting: Setting) => void | (() => void);
}

interface SpecgitGroup {
  type: "group";
  heading: string;
  items: SpecgitRow[];
}

type SpecgitItem = SpecgitRow | SpecgitGroup;

function renderRow(containerEl: HTMLElement, row: SpecgitRow): void {
  const visible = typeof row.visible === "function" ? row.visible() : (row.visible ?? true);
  if (!visible) return;
  const setting = new Setting(containerEl).setName(row.name);
  if (row.desc) setting.setDesc(row.desc);
  row.render(setting);
}

export class SpecgitSettingTab extends PluginSettingTab {
  private readonly host: SettingsHost;
  private stopWatching: (() => void) | null = null;
  private stopWatchingSaves: (() => void) | null = null;
  private stopWatchingUpdates: (() => void) | null = null;
  private typing = 0;
  private flushers: Array<() => void> = [];
  private openedWith: string | null = null;
  private declarative = false;
  private mounted = 0;
  private updating = false;
  private togglingKeeping = false;

  constructor(
    app: App,
    plugin: Plugin & SettingsHost,
    private readonly account: Account,
    private readonly reportProblem: () => void = () => undefined,
    private readonly picker: { chooseRepository(): Promise<void>; chooseFolder(): Promise<void> } = { chooseRepository: () => Promise.resolve(), chooseFolder: () => Promise.resolve() },
    private readonly updates: Pick<UpdateNotice, "available" | "onChange" | "update"> | null = null,
  ) {
    super(app, plugin);
    this.host = plugin;
  }

  override getControlValue(key: string): unknown {
    if (key === "keepSignedIn") return this.keeping()?.kept() ?? false;
    if (key === "color") return this.host.config.color;
    if (key === "stayConnected") return this.account.signedIn() && this.host.config.stayConnected;
    if (key === "stayDrafts") return this.host.config.stayDrafts;
    return undefined;
  }

  override setControlValue(key: string, value: unknown): void | Promise<void> {
    if (requireApiVersion("1.13.0")) this.declarative = true;
    if (key === "keepSignedIn") {
      const keeping = this.keeping();
      if (keeping === null) return;
      this.togglingKeeping = true;
      try {
        keeping.keep(Boolean(value));
      } finally {
        this.togglingKeeping = false;
      }
      this.redraw();
      return;
    }
    if (key === "color") {
      this.host.config.color = typeof value === "string" ? value.trim() : "";
      return this.saveTyped();
    }
    if (key === "stayConnected") {
      return this.host.setStayConnected(Boolean(value)).then(() => this.redraw());
    }
    if (key === "stayDrafts") {
      this.host.config.stayDrafts = value === "mine" ? "mine" : "everyone";
      return this.host.saveConfig();
    }
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    if (requireApiVersion("1.13.0")) this.declarative = true;
    const toDef = (row: SpecgitRow): SettingDefinition => {
      const base = {
        name: row.name,
        ...(row.desc !== undefined ? { desc: row.desc } : {}),
        ...(row.aliases !== undefined ? { aliases: row.aliases } : {}),
        ...(row.searchable !== undefined ? { searchable: row.searchable } : {}),
        ...(row.visible !== undefined ? { visible: row.visible } : {}),
      };
      if (row.control) return { ...base, control: row.control };
      return {
        ...base,
        render: (setting) => {
          this.declarative = true;
          this.mounted++;
          this.attach();
          const teardown = row.render(setting);
          let cleaned = false;
          return () => {
            if (cleaned) return;
            cleaned = true;
            teardown?.();
            this.mounted = Math.max(0, this.mounted - 1);
            if (this.mounted === 0 && !this.updating) this.detach();
          };
        },
      };
    };
    const brandRow = toDef({
      name: "",
      searchable: false,
      render: (setting) => {
        setting.settingEl.addClass("specgit-settings-brand-row");
        setting.settingEl.empty();
        this.drawBrand(setting.settingEl);
      },
    });
    const mounted = this.buildSections().map((item): SettingDefinitionItem => ("type" in item ? { type: "group", heading: item.heading, items: item.items.map(toDef) } : toDef(item)));
    return [brandRow, ...mounted];
  }

  override display(): void {
    this.renderLegacy();
  }

  private renderLegacy(): void {
    this.declarative = false;
    this.mounted = 0;
    this.flush();
    this.containerEl.empty();
    this.attach();
    this.drawBrand(this.containerEl);
    for (const item of this.buildSections()) {
      if ("type" in item) {
        new Setting(this.containerEl).setName(item.heading).setHeading();
        for (const row of item.items) renderRow(this.containerEl, row);
      } else {
        renderRow(this.containerEl, item);
      }
    }
  }

  private attach(): void {
    this.openedWith ??= this.host.config.repo;
    this.stopWatching ??= this.account.onChange(() => {
      if (!this.togglingKeeping) this.redraw();
    });
    this.stopWatchingSaves ??= this.host.onSaved?.(() => {
      if (this.typing === 0) this.redraw();
    }) ?? null;
    this.stopWatchingUpdates ??= this.updates?.onChange(() => {
      if (!this.isTextFocused()) this.redraw();
    }) ?? null;
  }

  private isTextFocused(): boolean {
    const focused = this.containerEl.ownerDocument.activeElement;
    return focused?.matches("input[type=text]") === true && this.containerEl.contains(focused);
  }

  private redraw(): void {
    if (requireApiVersion("1.13.0") && this.declarative) {
      this.flush();
      this.updating = true;
      try {
        this.update();
      } finally {
        this.updating = false;
      }
    } else {
      this.renderLegacy();
    }
  }

  private flush(): void {
    for (const commit of this.flushers.splice(0)) commit();
  }

  private keeping(): SignInKeeping | null {
    return this.account.signedIn() ? (this.account.keeping?.() ?? null) : null;
  }

  private accountDesc(): string {
    const signedIn = this.account.signedIn();
    const keeping = this.keeping();
    const text = accountText(signedIn, this.host.config.login, this.host.config.server);
    return keeping === null ? text : `${text} ${keeping.kept() ? KEPT_UNSECURED : NOT_KEPT}`;
  }

  private repoDesc(): string {
    return this.host.config.repo === "" ? NO_REPOSITORY_YET : this.host.config.repo;
  }

  private folderDesc(): string {
    const { repo, folder } = this.host.config;
    return repo === "" ? CHOOSE_A_REPOSITORY_FIRST : folder === "" ? WHOLE_VAULT : `${folder}. ${outsideStays(folder)}`;
  }

  private stayDesc(): string {
    const signedIn = this.account.signedIn();
    const stayReady = signedIn && isRepoName(this.host.config.repo);
    const stay = this.host.config.stayConnected;
    const missing = !signedIn ? " Sign in first." : stay || stayReady ? "" : " Choose a repository first.";
    return `${STAY.what} ${STAY.whileOpen}${missing}`;
  }

  private drawBrand(parent: HTMLElement): void {
    const brand = parent.createDiv({ cls: "specgit-settings-brand" });
    drawLogo(brand.createSpan({ cls: "specgit-settings-mark" }));
    const words = brand.createDiv({ cls: "specgit-settings-brand-words" });
    const wordmark = words.createSpan({ cls: "specgit-wordmark" });
    wordmark.append("spec");
    wordmark.createSpan({ cls: "specgit-wordmark-git" }).append("git");
    words.createEl("p", { text: TAGLINE, cls: "specgit-settings-line" });
    const links = words.createEl("p", { cls: "specgit-settings-links" });
    const helpHref = safeExternalUrl(supportPageUrl(this.host.config.server), this.host.config.server);
    if (helpHref !== null) links.createEl("a", { text: "Help", attr: { href: helpHref, rel: "noopener noreferrer" } });
    const serverHref = safeExternalUrl(this.host.config.server, this.host.config.server);
    if (serverHref !== null) links.createEl("a", { text: isDefaultServer(this.host.config.server) ? "specgit.com" : serverHost(this.host.config.server), attr: { href: serverHref, rel: "noopener noreferrer" } });
  }

  private bindText(
    key: TypedSetting,
    setting: Setting,
    placeholder: string,
    normalize: (value: string) => string = (value) => value.trim(),
    onBlur = false,
    after?: () => void,
  ): (() => void) | void {
    let cleanup: (() => void) | undefined;
    setting.addText((input) => {
      let typed: string | null = null;
      let pause: number | undefined;
      const commit = (): void => {
        window.clearTimeout(pause);
        if (typed === null) return;
        const next = normalize(typed);
        typed = null;
        this.host.config[key] = next;
        if (input.getValue() !== next) input.setValue(next);
        after?.();
        void this.saveTyped();
      };
      input
        .setPlaceholder(placeholder)
        .setValue(this.host.config[key])
        .onChange(async (value) => {
          if (!onBlur) {
            this.host.config[key] = normalize(value);
            after?.();
            return this.saveTyped();
          }
          typed = value;
          window.clearTimeout(pause);
          pause = window.setTimeout(commit, TYPING_PAUSE_MS);
        });
      if (onBlur) {
        input.inputEl.addEventListener("blur", commit);
        this.flushers.push(commit);
        cleanup = () => {
          input.inputEl.removeEventListener("blur", commit);
          commit();
          const at = this.flushers.indexOf(commit);
          if (at !== -1) this.flushers.splice(at, 1);
        };
      }
    });
    return cleanup;
  }

  private buildSections(): SpecgitItem[] {
    const update = this.updates?.available() ?? null;
    const top: SpecgitRow[] = [
      {
        name: UPDATE_AVAILABLE,
        desc: update === null ? "" : updateWords(update),
        visible: () => (this.updates?.available() ?? null) !== null,
        render: (setting) => {
          setting.addButton((button) => button.setButtonText(UPDATE).setCta().onClick(() => this.updates?.update()));
        },
      },
      {
        name: "Account",
        desc: this.accountDesc(),
        aliases: ["github", "sign in", "sign out", "login", "logout"],
        render: (setting) => {
          const signedIn = this.account.signedIn();
          setting.setDesc(this.accountDesc());
          setting.addButton((button) => {
            button.setButtonText(signedIn ? "Sign out" : "Sign in").onClick(() => (signedIn ? this.account.signOut() : this.account.signIn()));
            if (!signedIn) button.setCta();
          });
        },
      },
      {
        name: KEEP_SIGNED_IN,
        aliases: ["remember", "session", "token", "keyring"],
        visible: () => this.keeping() !== null,
        control: { type: "toggle", key: "keepSignedIn", defaultValue: false },
        render: (setting) => {
          const keeping = this.keeping();
          if (keeping === null) return;
          setting.addToggle((toggle) =>
            toggle.setValue(keeping.kept()).onChange((on) => {
              this.togglingKeeping = true;
              try {
                keeping.keep(on);
              } finally {
                this.togglingKeeping = false;
              }
              this.redraw();
            }),
          );
        },
      },
      {
        name: TAKEN_HEADING,
        desc: takenViewsLine(this.app) ?? "",
        visible: () => takenViewsLine(this.app) !== null,
        render: () => undefined,
      },
    ];

    const liveNotes: SpecgitGroup = {
      type: "group",
      heading: "Live notes",
      items: [
        {
          name: "Repository",
          desc: this.repoDesc(),
          aliases: ["github", "repo", "link repository", "remote"],
          render: (setting) => {
            const { repo } = this.host.config;
            setting.setDesc(this.repoDesc());
            setting.addButton((button) => {
              button.setButtonText(repo === "" ? CHOOSE_REPOSITORY : CHANGE).onClick(() => void this.picker.chooseRepository().then(() => this.redraw()));
              if (repo === "") button.setCta();
            });
          },
        },
        {
          name: "Vault folder",
          desc: this.folderDesc(),
          aliases: ["directory", "subfolder", "mapping", "sync folder"],
          render: (setting) => {
            const { repo } = this.host.config;
            setting.setDesc(this.folderDesc());
            setting.addButton((button) => button.setButtonText(CHANGE).setDisabled(repo === "").onClick(() => void this.picker.chooseFolder().then(() => this.redraw())));
          },
        },
        {
          name: "Cursor color",
          desc: CURSOR_COLOR_DESC,
          aliases: ["caret", "presence", "avatar", "hex", "colour"],
          control: { type: "text", key: "color", placeholder: "#958DF1", defaultValue: "" },
          render: (setting) => this.bindText("color", setting, "#958DF1"),
        },
        {
          name: STAY.name,
          desc: this.stayDesc(),
          aliases: ["sync", "auto sync", "live", "collaborate", "multiplayer"],
          control: {
            type: "toggle",
            key: "stayConnected",
            defaultValue: false,
            disabled: () => !this.account.signedIn() || (!this.host.config.stayConnected && !isRepoName(this.host.config.repo)),
          },
          render: (setting) => {
            const signedIn = this.account.signedIn();
            const stayReady = signedIn && isRepoName(this.host.config.repo);
            const stay = this.host.config.stayConnected;
            setting.setDesc(this.stayDesc());
            setting.addToggle((toggle) =>
              toggle
                .setValue(signedIn && stay)
                .setDisabled(!signedIn || (!stay && !stayReady))
                .onChange(async (value) => {
                  await this.host.setStayConnected(value);
                  this.redraw();
                }),
            );
          },
        },
        {
          name: STAY_DRAFTS_WORDS.name,
          desc: STAY_DRAFTS_WORDS.description,
          aliases: ["drafts", "teammates", "review", "sync drafts"],
          visible: () => this.account.signedIn() && this.host.config.stayConnected,
          control: {
            type: "dropdown",
            key: "stayDrafts",
            defaultValue: "everyone",
            options: { everyone: STAY_DRAFTS_WORDS.everyone, mine: STAY_DRAFTS_WORDS.mine },
          },
          render: (setting) => {
            setting.addDropdown((dropdown) =>
              dropdown
                .addOption("everyone", STAY_DRAFTS_WORDS.everyone)
                .addOption("mine", STAY_DRAFTS_WORDS.mine)
                .setValue(this.host.config.stayDrafts)
                .onChange((value) => {
                  this.host.config.stayDrafts = value === "mine" ? "mine" : "everyone";
                  void this.host.saveConfig();
                }),
            );
          },
        },
      ],
    };

    const help: SpecgitGroup = {
      type: "group",
      heading: "Help",
      items: [
        {
          name: "Report a problem",
          desc: REPORT_DESC,
          aliases: ["bug", "feedback", "support", "issue", "diagnostics"],
          render: (setting) => {
            setting.addButton((button) => button.setButtonText("Report a problem").onClick(() => this.reportProblem()));
          },
        },
      ],
    };

    const advanced: SpecgitGroup = {
      type: "group",
      heading: "Advanced",
      items: [
        {
          name: "Server",
          desc: SERVER_DESC,
          aliases: ["host", "url", "endpoint", "self-host", "staging"],
          render: (setting) =>
            this.bindText(
              "server",
              setting,
              DEFAULT_SERVER,
              (value) => (isServerAddress(value) ? normalizeServer(value) : DEFAULT_SERVER),
              true,
              () => this.host.recordStayPlace?.(),
            ),
        },
      ],
    };

    return [...top, liveNotes, help, advanced];
  }

  private async saveTyped(): Promise<void> {
    this.typing++;
    try {
      await this.host.saveConfig();
    } finally {
      this.typing--;
    }
  }

  private detach(): void {
    this.flush();
    this.stopWatching?.();
    this.stopWatching = null;
    this.stopWatchingSaves?.();
    this.stopWatchingSaves = null;
    this.stopWatchingUpdates?.();
    this.stopWatchingUpdates = null;
    const before = this.openedWith;
    this.openedWith = null;
    if (before !== null && before !== this.host.config.repo && this.host.config.repo.trim() !== "") this.host.linked?.();
  }

  override hide(): void {
    this.mounted = 0;
    this.detach();
  }
}
