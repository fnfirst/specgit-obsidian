import * as Y from "yjs";

export const MARKDOWN_ROOT = "markdown";

export const MARKDOWN_META_ROOT = "markdown:meta";

export const AGENT_ROOT = "agent";

const AGENT_CHANGE_PREFIX = "change/";

export interface AgentSuggestion {
  id: string;
  agentName: string;
  workstream?: string;
  onBehalfOf: string;
  at: number;
  start?: string;
  end?: string;
  before: string;
  after: string;
  prefix?: string;
  suffix?: string;
  occur?: number;
  sectionLevel?: number;
  summary?: string;
}

interface AgentTextRecord extends AgentSuggestion {
  kind: "suggest" | "edit";
  state: "suggested" | "applied" | "accepted" | "rejected" | "undone";
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_ANCHOR_CHARS = 512;

export function decodeAnchor(anchor: string | undefined): Y.RelativePosition | null {
  if (!anchor || anchor.length > MAX_ANCHOR_CHARS || !BASE64.test(anchor)) return null;
  try {
    const binary = atob(anchor);
    return Y.decodeRelativePosition(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

function parseAgentTextRecord(raw: unknown): AgentTextRecord | null {
  const value = raw instanceof Y.Map ? raw.toJSON() : raw;
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (record.kind !== "suggest" && record.kind !== "edit") return null;
  if (
    record.state !== "suggested" &&
    record.state !== "applied" &&
    record.state !== "accepted" &&
    record.state !== "rejected" &&
    record.state !== "undone"
  ) return null;
  if (typeof record.id !== "string" || record.id.trim() === "") return null;
  const target = record.target as Record<string, unknown> | null | undefined;
  if (!target || target.type !== "text" || typeof target.before !== "string" || typeof target.after !== "string") return null;
  const agent = record.agent as Record<string, unknown> | null | undefined;
  const agentName = typeof agent?.clientName === "string" && agent.clientName.trim() !== "" ? agent.clientName.trim() : "Agent";
  const workstream = typeof agent?.workstream === "string" && agent.workstream.trim() !== "" ? agent.workstream.trim() : undefined;
  const actor = record.onBehalfOf as Record<string, unknown> | null | undefined;
  const onBehalfOf =
    typeof actor?.name === "string" && actor.name.trim() !== ""
      ? actor.name.trim()
      : typeof actor?.login === "string" && actor.login.trim() !== ""
        ? actor.login.trim()
        : "";
  const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0;
  const start = typeof target.start === "string" && target.start.trim() !== "" ? target.start.trim() : undefined;
  const end = typeof target.end === "string" && target.end.trim() !== "" ? target.end.trim() : undefined;
  const prefix = typeof target.prefix === "string" ? target.prefix : undefined;
  const suffix = typeof target.suffix === "string" ? target.suffix : undefined;
  const occur = typeof target.occur === "number" && Number.isInteger(target.occur) && target.occur >= 1 ? target.occur : undefined;
  const sectionLevel =
    typeof target.sectionLevel === "number" && Number.isInteger(target.sectionLevel) && target.sectionLevel >= 1 && target.sectionLevel <= 6
      ? target.sectionLevel
      : undefined;
  const summary = typeof record.summary === "string" && record.summary.trim() !== "" ? record.summary.trim() : undefined;
  return {
    id: record.id,
    kind: record.kind,
    state: record.state,
    agentName,
    ...(workstream ? { workstream } : {}),
    onBehalfOf,
    at,
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    before: target.before,
    after: target.after,
    ...(prefix !== undefined ? { prefix } : {}),
    ...(suffix !== undefined ? { suffix } : {}),
    ...(occur !== undefined ? { occur } : {}),
    ...(sectionLevel !== undefined ? { sectionLevel } : {}),
    ...(summary ? { summary } : {}),
  };
}

function parsePendingAgentSuggestion(raw: unknown): AgentSuggestion | null {
  const parsed = parseAgentTextRecord(raw);
  return parsed && parsed.kind === "suggest" && parsed.state === "suggested" ? parsed : null;
}

export function readAgentRecord(doc: Y.Doc, changeId: string): AgentTextRecord | null {
  if (!changeId) return null;
  const agent = doc.getMap(AGENT_ROOT);
  const direct = agent.get(`${AGENT_CHANGE_PREFIX}${changeId}`);
  if (direct !== undefined) {
    const parsed = parseAgentTextRecord(direct);
    if (parsed && parsed.id === changeId) return parsed;
  }
  for (const [, value] of agent.entries()) {
    const parsed = parseAgentTextRecord(value);
    if (parsed && parsed.id === changeId) return parsed;
  }
  return null;
}

export function readPendingAgentSuggestions(doc: Y.Doc): AgentSuggestion[] {
  const agent = doc.getMap(AGENT_ROOT);
  const out: AgentSuggestion[] = [];
  for (const [key, value] of agent.entries()) {
    if (!key.startsWith(AGENT_CHANGE_PREFIX)) continue;
    const suggestion = parsePendingAgentSuggestion(value);
    if (suggestion && `${AGENT_CHANGE_PREFIX}${suggestion.id}` === key) out.push(suggestion);
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

export const CAUGHT_UP_KEY = "caughtUp";

export const SEED_CLAIM_KEY = "seedClaim";

export function sessionSeedClaim(doc: { getMap(name: string): { get(key: string): unknown } }): string | null {
  const claim = doc.getMap(MARKDOWN_META_ROOT).get(SEED_CLAIM_KEY);
  return typeof claim === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(claim) ? claim : null;
}

export const BRIDGE_FIELD = "bridge";

export const TREE_ROOT = "default";

export const CURSOR_FIELD = "cursor";

export const LINGERING_FIELD = "lingering";

export { ACTOR_FIELD, LOGIN_FIELD, OBSIDIAN_ACTOR } from "./shared/review-flow";

export const ROOM_DIVERGED_MESSAGE = "room_diverged";

export const ROOM_TOO_LARGE = "room_too_large";

export const ROOM_OVER_BUDGET = "over_budget";

export const ROOM_RENAMED_MOVED_MESSAGE = "room_renamed:moved";
export const ROOM_DELETED_MESSAGE = "room_deleted";
export const ROOM_DISCARDED_MESSAGE = "room_discarded";

export const ROOM_ENDED_REASON = "room_ended";
