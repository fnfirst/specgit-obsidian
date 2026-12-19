import type { App } from "obsidian";
import type { Looked } from "../changes/model";
import type { Connections } from "../connect/connections";
import { type DocumentRef, lookedNoticeName } from "../mapping";
import type { StayPorts } from "./types";

export const CHOOSE_MATCHED = "This note already matches GitHub. Nothing to resolve.";
const CHOOSE_BLOCKED_STAY = "Finish saving this note first, then try Choose what to keep again.";
const CHOOSE_BLOCKED_LOCAL = "Save or disconnect this note first, then try Choose what to keep again.";
export const CHOOSE_UNREADABLE = "specgit couldn't read GitHub's version just now. Try again in a moment.";

export const chooseBlockedWords = (stayOn: boolean): string => (stayOn ? CHOOSE_BLOCKED_STAY : CHOOSE_BLOCKED_LOCAL);

export interface ResolvedChoice {
  text: string;
  base: string | null;
}

export interface LivePauseGuard {
  resume(resolved?: ResolvedChoice): void;
}

export async function pauseLiveForSettle(
  ports: Pick<StayPorts, "phaseOf" | "pauseLiveForChoice">,
  path: string,
  doc: DocumentRef,
): Promise<LivePauseGuard | null | "blocked"> {
  const phase = ports.phaseOf(path);
  if (phase === "local" || phase === "offline") return null;
  if (phase !== "live" && phase !== "joining") return "blocked";
  if (!ports.pauseLiveForChoice) return "blocked";
  return (await ports.pauseLiveForChoice(path, doc)) ?? "blocked";
}

export async function pauseLiveInApp(
  app: App,
  connections: Connections,
  stayOn: () => boolean,
  path: string,
  doc: DocumentRef,
): Promise<LivePauseGuard> {
  const wasDisconnected = connections.isDisconnected(doc);
  connections.choose(doc, false, false);
  const saves: Array<Promise<unknown>> = [];
  app.workspace.iterateAllLeaves((leaf) => {
    const view = leaf.view as { file?: { path: string } | null; save?: () => unknown };
    if (view?.file?.path === path && typeof view.save === "function") {
      saves.push(Promise.resolve(view.save()).catch(() => undefined));
    }
  });
  await Promise.all(saves);
  await Promise.resolve();
  return {
    resume: (resolved?: ResolvedChoice) => {
      if (!wasDisconnected && stayOn() && connections.isDisconnected(doc)) {
        connections.resumeFromChoice(doc, resolved);
      }
    },
  };
}

export async function runMainSettleNow(input: {
  path: string;
  sha: string;
  looked: Looked | null;
  ports: StayPorts;
  canDelegateReview?: () => Promise<boolean>;
  runAdd: () => Promise<{ didWrite: boolean; why: "blocked" | "matched" | "review" | undefined }>;
  isSettled: () => boolean;
  isDeciding: () => boolean;
  isDeclined: () => boolean;
  queue: () => Promise<void>;
  markAnnounced: () => void;
  clearOpening: () => void;
}): Promise<void> {
  const { path, ports } = input;
  const doc = ports.documentFor(path);
  const delegate = doc !== null && input.canDelegateReview !== undefined && (await input.canDelegateReview());
  const pause = !delegate && doc ? await pauseLiveForSettle(ports, path, doc) : null;
  if (pause === "blocked") {
    input.markAnnounced();
    ports.notify(chooseBlockedWords(ports.enabled()));
    input.clearOpening();
    return;
  }
  try {
    const { didWrite, why } = await input.runAdd();
    if (why === "blocked") {
      input.markAnnounced();
      ports.notify(chooseBlockedWords(ports.enabled()));
    } else if (why === "matched") {
      ports.notify(CHOOSE_MATCHED);
    } else if (why !== "review") {
      if (!input.isSettled() && !input.isDeciding() && !input.isDeclined()) {
        const name = lookedNoticeName(input.looked, path);
        ports.notify(`specgit couldn't merge ${name} with the changes on GitHub just now. It stays in the Status tab, where you can catch it up.`);
      } else if (!didWrite && !input.isDeciding() && !input.isDeclined()) {
        ports.notify(CHOOSE_MATCHED);
      }
    }
  } finally {
    input.clearOpening();
    if (pause !== null) {
      const resume = async (): Promise<void> => {
        if (!input.isSettled()) return pause.resume();
        const text = await ports.vault.read(path);
        if (text === null) return pause.resume();
        const base = ports.baseText(path, input.sha) ?? text;
        pause.resume({ text, base });
      };
      if (input.isDeciding()) void input.queue().finally(() => void resume());
      else void resume();
    }
  }
}
