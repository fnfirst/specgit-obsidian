import type { Awareness } from "y-protocols/awareness";
import { ACTOR_FIELD, BRIDGE_FIELD, LINGERING_FIELD, LOGIN_FIELD, OBSIDIAN_ACTOR } from "./protocol";
import { actorInObsidian, agentPresenceOf, drawableAvatar, electedSaver, faceInitials, type LeaderHold, leaderHoldOf, nameInObsidian, type OwnPlaces, ownPlaces, type RoomPerson, roomPerson } from "./shared/review-flow";

export interface Identity {
  name: string;
  login: string;
  color: string;
  avatarUrl: string;
}

const HEX = /^#[0-9a-f]{6}$/i;
const PALETTE = ["#7C3AED", "#2563EB", "#0891B2", "#059669", "#D97706", "#DC2626", "#DB2777", "#4F46E5"];

export function colorFor(identity: Identity): string {
  if (HEX.test(identity.color)) return identity.color;
  let hash = 0;
  for (const unit of identity.login) hash = (hash * 31 + unit.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length] ?? "#7C3AED";
}

export function publishIdentity(awareness: Awareness, identity: Identity): void {
  const color = colorFor(identity);
  const avatarUrl = drawableAvatar(identity.avatarUrl);
  awareness.setLocalState({
    ...(awareness.getLocalState() ?? {}),
    user: { name: identity.name, color, colorLight: `${color}33`, ...(avatarUrl === null ? {} : { avatarUrl }) },
    [ACTOR_FIELD]: OBSIDIAN_ACTOR,
    [LOGIN_FIELD]: identity.login,
  });
}

const fieldOf = (state: unknown, field: string): unknown => (typeof state === "object" && state !== null ? Reflect.get(state, field) : undefined);

export const isAgentState = (state: unknown): boolean => fieldOf(fieldOf(state, ACTOR_FIELD), "kind") === "agent";

export const isOpenObsidianWindow = (state: unknown): boolean =>
  fieldOf(state, BRIDGE_FIELD) === undefined &&
  actorInObsidian(fieldOf(state, ACTOR_FIELD)) &&
  fieldOf(state, LINGERING_FIELD) !== true;

export function leadingTab(awareness: Awareness): { hold: LeaderHold | null } | null {
  const elected = electedSaver([...awareness.getStates()].filter(([client, state]) => client !== awareness.clientID && fieldOf(state, BRIDGE_FIELD) === undefined));
  return elected === null ? null : { hold: leaderHoldOf(awareness.getStates().get(elected)) };
}

export function obsidianWindowsIn(awareness: Awareness): Set<number> {
  const windows = new Set<number>();
  for (const [client, state] of awareness.getStates()) {
    if (client !== awareness.clientID && fieldOf(state, BRIDGE_FIELD) === undefined && actorInObsidian(fieldOf(state, ACTOR_FIELD))) windows.add(client);
  }
  return windows;
}

export function openObsidianWindowsIn(awareness: Awareness): Set<number> {
  const windows = new Set<number>();
  for (const [client, state] of awareness.getStates()) {
    if (client !== awareness.clientID && isOpenObsidianWindow(state)) windows.add(client);
  }
  return windows;
}

export function othersIn(awareness: Awareness): number {
  return othersOf(awareness).size;
}

export function otherPeople(awareness: Awareness): Here[] {
  const people: Here[] = [...othersOf(awareness).values()]
    .filter((person) => person.gaveName || person.login !== null)
    .map((person) => {
      if (person.gaveName) return { name: person.label, login: person.login, initials: person.initials, picture: person.picture };
      const fallback = person.login!;
      return {
        name: person.inObsidian ? nameInObsidian(fallback) : fallback,
        login: person.login,
        initials: faceInitials(fallback),
        picture: person.picture,
      };
    });
  const agents = new Map<string, Here>();
  for (const [client, state] of awareness.getStates()) {
    if (client === awareness.clientID || fieldOf(state, BRIDGE_FIELD) !== undefined || !isAgentState(state)) continue;
    const agent = agentPresenceOf(state);
    if (agent === null) continue;
    const key = `agent:${agent.label.toLowerCase()}`;
    if (agents.has(key)) continue;
    agents.set(key, {
      name: agent.label,
      login: key,
      initials: faceInitials(agent.workstream ?? agent.agentName ?? agent.label),
      picture: null,
      agent: true,
      ...(agent.onBehalfOfAvatar ? { onBehalfOfAvatar: agent.onBehalfOfAvatar } : {}),
    });
  }
  return [...people, ...agents.values()];
}

export const whoIsThere = (awareness: Awareness): string => JSON.stringify(otherPeople(awareness).map((one) => [one.login, one.name, one.picture]));

const OBSIDIAN_SUFFIX = " in Obsidian";

export const shownIn = (one: { name: string }): string => (one.name.endsWith(OBSIDIAN_SUFFIX) ? one.name.slice(0, -OBSIDIAN_SUFFIX.length) : one.name);

export interface Here {
  name: string;
  login: string | null;
  initials: string;
  picture: string | null;
  agent?: boolean;
  onBehalfOfAvatar?: string | null;
}

export function ownPlacesIn(awareness: Awareness): OwnPlaces {
  const states: unknown[] = [];
  for (const [client, state] of awareness.getStates()) {
    if (client === awareness.clientID || fieldOf(state, BRIDGE_FIELD) !== undefined || isAgentState(state)) continue;
    states.push(state);
  }
  return ownPlaces(states, roomPerson(awareness.getLocalState()).login);
}

function othersOf(awareness: Awareness): Map<string, RoomPerson> {
  const mine = roomPerson(awareness.getLocalState()).login;
  const people = new Map<string, RoomPerson>();
  for (const [client, state] of awareness.getStates()) {
    if (client === awareness.clientID || fieldOf(state, BRIDGE_FIELD) !== undefined) continue;
    const kind = fieldOf(fieldOf(state, ACTOR_FIELD), "kind");
    if (kind !== undefined && kind !== "person") continue;
    const person = roomPerson(state);
    if (person.login !== null && person.login === mine) continue;
    people.set(person.login !== null ? `login:${person.login}` : `client:${client}`, person);
  }
  return people;
}
