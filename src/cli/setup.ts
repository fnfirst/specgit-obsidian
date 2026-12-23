import { type CliData, type Plugin, requireApiVersion } from "obsidian";
import type { ChangeRow, ChangesState } from "../changes/model";
import { noteUrl, openExternalUrl } from "../links";
import { isRepoFile, type Place } from "../mapping";
import type { NotePhase, StatusBoard } from "../status";
import { STAY } from "../stay/words";
import type { NoteFlows } from "../connect/flow";

interface CliModelView {
  state(): ChangesState;
  row(path: string): ChangeRow | undefined;
  unchangedRow?(path: string): ChangeRow | undefined;
  refresh(options?: { fresh?: boolean }): Promise<void>;
}

interface CliDeps {
  openNote(): string | null;
  placeOf(path: string): Place;
  server(): string;
  repo(): string;
  folder(): string;
  signedIn(): boolean;
  stayConnected(): boolean;
  status: StatusBoard;
  flows: Pick<NoteFlows, "connect" | "disconnect">;
  model?: CliModelView;
}

const wantsJson = (params: CliData): boolean => String(params.format ?? "").toLowerCase() === "json";

const resolveFile = (deps: CliDeps, params: CliData): string | null => {
  const given = typeof params.file === "string" ? params.file.trim() : "";
  return given !== "" ? given : deps.openNote();
};

function describeRow(row: ChangeRow | undefined): {
  change: string | null;
  stage: string | null;
  reviewNumber: number | null;
  reviewUrl: string | null;
  openComments: number;
} {
  if (!row) return { change: null, stage: null, reviewNumber: null, reviewUrl: null, openComments: 0 };
  const entry = row.entry;
  return {
    change: row.unchanged ? "unchanged" : row.change.kind,
    stage: entry?.stage ?? null,
    reviewNumber: entry && entry.prNumber > 0 ? entry.prNumber : null,
    reviewUrl: entry?.prUrl || null,
    openComments: entry?.openComments ?? 0,
  };
}

function statusPayload(deps: CliDeps, filePath: string | null) {
  const state = deps.model?.state() ?? null;
  const rows = state?.rows ?? [];
  const counts = {
    total: rows.length,
    drafts: rows.filter((row) => row.entry?.isDraft === true).length,
    inReview: rows.filter((row) => row.entry !== null && !row.entry.isDraft).length,
    conflicts: rows.filter((row) => row.entry?.stage === "conflicts").length,
    localOnly: rows.filter((row) => row.entry === null).length,
    missing: state?.missing ?? 0,
  };
  let fileInfo: {
    path: string;
    inRepo: boolean;
    livePhase: NotePhase;
    url: string | null;
    change: string | null;
    stage: string | null;
    reviewNumber: number | null;
    reviewUrl: string | null;
    openComments: number;
  } | null = null;
  if (filePath !== null) {
    const place = deps.placeOf(filePath);
    const inRepo = isRepoFile(place);
    const row = deps.model?.row(filePath) ?? deps.model?.unchangedRow?.(filePath);
    fileInfo = {
      path: filePath,
      inRepo,
      livePhase: deps.status.phaseOf(filePath),
      url: inRepo ? noteUrl(deps.server(), place.doc) : null,
      ...describeRow(row),
    };
  }
  return {
    signedIn: deps.signedIn(),
    repo: deps.repo() || null,
    folder: deps.folder() || null,
    stayConnected: deps.stayConnected(),
    phase: state?.phase ?? "unmapped",
    counts,
    file: fileInfo,
  };
}

function formatStatusText(payload: ReturnType<typeof statusPayload>): string {
  const lines: string[] = [
    `Repository: ${payload.repo ?? "(not linked)"}${payload.folder ? ` (${payload.folder})` : ""}`,
    `Signed in: ${payload.signedIn ? "yes" : "no"}`,
    `${STAY.name}: ${payload.stayConnected ? "on" : "off"}`,
    `Status: ${payload.phase} (${payload.counts.total} tracked, ${payload.counts.drafts} drafts, ${payload.counts.inReview} in review, ${payload.counts.conflicts} conflicts, ${payload.counts.localOnly} unsent)`,
  ];
  if (payload.file) {
    const f = payload.file;
    lines.push(`File: ${f.path} (${f.inRepo ? f.livePhase : "outside linked repository"})`);
    if (f.stage) lines.push(`Review: ${f.stage}${f.reviewNumber ? ` #${f.reviewNumber}` : ""}${f.openComments > 0 ? ` (${f.openComments} open comments)` : ""}`);
    if (f.url) lines.push(`URL: ${f.url}`);
  }
  return lines.join("\n");
}

export function registerSpecgitCli(plugin: Plugin, deps: CliDeps): void {
  const canRegister = requireApiVersion("1.12.2") && typeof plugin.registerCliHandler === "function";
  if (!canRegister) return;
  const register = (
    command: string,
    description: string,
    flags: Parameters<Plugin["registerCliHandler"]>[2],
    handler: Parameters<Plugin["registerCliHandler"]>[3],
  ): void => {
    try {
      if (requireApiVersion("1.12.2")) plugin.registerCliHandler(command, description, flags, handler);
    } catch {
      return;
    }
  };

  const statusFlags = {
    file: { value: "<path>", description: "Vault path to inspect (defaults to active file)" },
    format: { value: "json|text", description: "Output format (default: text)" },
  };
  const runStatus = (params: CliData): string => {
    const payload = statusPayload(deps, resolveFile(deps, params));
    return wantsJson(params) ? JSON.stringify(payload, null, 2) : formatStatusText(payload);
  };

  register("specgit", "Show specgit status for the linked repository and active note", statusFlags, runStatus);
  register("specgit:status", "Show specgit review and live status", statusFlags, runStatus);

  register(
    "specgit:link",
    "Print or open the specgit web URL for a file in the linked repository",
    {
      file: { value: "<path>", description: "Vault path (defaults to active file)" },
      open: { description: "Open the specgit URL in the browser" },
      format: { value: "json|text", description: "Output format (default: text)" },
    },
    (params) => {
      const target = resolveFile(deps, params);
      if (!target) return wantsJson(params) ? JSON.stringify({ error: "No active file. Pass file=<path>." }) : "No active file. Pass file=<path>.";
      const place = deps.placeOf(target);
      if (!isRepoFile(place)) {
        const error = `${target} is outside the linked specgit repository.`;
        return wantsJson(params) ? JSON.stringify({ error, path: target }) : error;
      }
      const url = noteUrl(deps.server(), place.doc);
      if (params.open === "true") openExternalUrl(url, deps.server());
      return wantsJson(params)
        ? JSON.stringify({ path: target, repo: place.doc.repo, repoPath: place.doc.path, url }, null, 2)
        : url;
    },
  );

  register(
    "specgit:connect",
    "Connect a note live in specgit",
    { file: { value: "<path>", description: "Vault path to connect live (defaults to active file)" } },
    async (params) => {
      const target = resolveFile(deps, params);
      if (!target) return "No active file. Pass file=<path>.";
      const place = deps.placeOf(target);
      if (place.kind !== "note") return `${target} is not a live-editable note in the linked repository.`;
      const outcome = await deps.flows.connect(target);
      return `${target}: ${outcome}`;
    },
  );

  register(
    "specgit:disconnect",
    "Switch a live note back to local/offline mode",
    { file: { value: "<path>", description: "Vault path to disconnect (defaults to active file)" } },
    (params) => {
      const target = resolveFile(deps, params);
      if (!target) return "No active file. Pass file=<path>.";
      const place = deps.placeOf(target);
      if (place.kind !== "note") return `${target} is not a live-editable note in the linked repository.`;
      deps.flows.disconnect(target);
      return `${target}: disconnected`;
    },
  );

  register(
    "specgit:sync",
    "Refresh specgit status from GitHub",
    { format: { value: "json|text", description: "Output format (default: text)" } },
    async (params) => {
      if (deps.model) await deps.model.refresh({ fresh: true });
      const payload = statusPayload(deps, resolveFile(deps, params));
      return wantsJson(params) ? JSON.stringify(payload, null, 2) : formatStatusText(payload);
    },
  );
}
