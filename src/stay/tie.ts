import type { DocumentRef } from "../mapping";
import { gitBlobShaOfText, type HashAlgorithm } from "../changes/blob-sha";
import type { Activity } from "./activity";
import type { SendHooks, StayPorts, StayVault } from "./types";
import { boundChange } from "./live-gate";

export { type Gated, LiveGate } from "./live-gate";

export function tiedTo(ports: StayPorts, identity: string, now: () => string, documentFor: (path: string) => DocumentRef | null, activity: Activity): StayPorts {
  const live = (): boolean => ports.enabled() && now() === identity;
  const free = (path: string): boolean => live() && ports.bound?.(path) !== true;
  const algo = (): HashAlgorithm => ports.hashAlgorithm?.() ?? "sha1";
  const own = <T>(paths: string[], run: () => Promise<T>, left?: (result: T) => Readonly<Record<string, string>> | null): Promise<T> => activity.during(paths, run, left);
  const vault: StayVault = {
    ...ports.vault,
    process: (path, edit, options) => {
      let text: string | null = null;
      return own(
        [path],
        () => ports.vault.process(path, (current) => (text = free(path) ? edit(current) : null), options),
        (result) => (result === "written" && text !== null ? { [path]: gitBlobShaOfText(text, algo()) } : null),
      );
    },
    create: (path, text, permit) =>
      own(
        [path],
        async () => (free(path) && permit.path === path ? ports.vault.create(path, text, permit) : "failed"),
        (result) => (result === "created" ? { [path]: gitBlobShaOfText(text, algo()) } : null),
      ),
    rename: (from, to) => {
      let text: string | null = null;
      return own(
        [from, to],
        async () => {
          const moved = free(to) ? await ports.vault.rename(from, to) : "failed";
          if (moved === "renamed") text = await ports.vault.read(to);
          return moved;
        },
        (result) => (result === "renamed" ? (text === null ? {} : { [to]: gitBlobShaOfText(text, algo()) }) : null),
      );
    },
    trash: (path, expectedSha) => own([path], async () => free(path) && (await ports.vault.trash(path, expectedSha))),
  };
  return {
    ...ports,
    vault,
    documentFor,
    enabled: live,
    copyIn: (files, isCurrent, skipped) => ports.copyIn(files, () => isCurrent() && live(), skipped),
    commit: async (row, isCurrent, hooks) => {
      if (!live()) return { result: "retry", writes: 0 };
      if (boundChange(ports.bound, row.change)) return { result: "bound", writes: 0 };
      const nextHooks: SendHooks | undefined = hooks
        ? { ...hooks, ...(ports.bound ? { bound: ports.bound } : {}) }
        : ports.bound
          ? { bound: ports.bound, notWritten: (path) => activity.notWritten(path), during: own }
          : undefined;
      return ports.commit(row, () => isCurrent() && live(), nextHooks);
    },
    ...(ports.retryAttachments
      ? {
          retryAttachments: (row, isCurrent, hooks) =>
            live() && !boundChange(ports.bound, row.change)
              ? ports.retryAttachments!(row, () => isCurrent() && live(), { ...hooks, ...(ports.bound ? { bound: ports.bound } : {}) })
              : Promise.resolve({ result: "later" as const, writes: 0 }),
        }
      : {}),
  };
}
