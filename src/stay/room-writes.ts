import { gitBlobShaOfText, type HashAlgorithm, hashAlgorithmOfOid } from "../changes/blob-sha";
import { agreedOf } from "../changes/cache";
import type { Looked } from "../changes/model";
import { unchangedHere } from "../changes/unchanged-here";
import { toLf } from "../disk/line-endings";
import type { NotePhase } from "../status";
import type { StayState } from "./state";

export const roomShas = (text: string, algo: HashAlgorithm = "sha1"): string[] => {
  const lf = toLf(text);
  const trimmed = lf.replace(/\n+$/, "");
  const variants = new Set<string>([lf, lf.replace(/\n/g, "\r\n")]);
  if (trimmed !== "") {
    for (const one of [trimmed, `${trimmed}\n`, `${trimmed}\n\n`]) {
      variants.add(one);
      variants.add(one.replace(/\n/g, "\r\n"));
    }
  }
  const shas = new Set<string>();
  for (const variant of variants) shas.add(gitBlobShaOfText(variant, algo));
  return [...shas];
};

export class RoomWrites {
  constructor(
    private readonly state: StayState,
    private readonly onChange: () => void,
    private readonly hashAlgorithm: () => HashAlgorithm = () => state.data.hashAlgorithm ?? "sha1",
  ) {}

  record(path: string, text: string | null): void {
    if (text === null) {
      if (this.state.data.roomWrote?.[path] !== undefined) {
        delete this.state.data.roomWrote[path];
        this.onChange();
      }
      return;
    }
    (this.state.data.roomWrote ??= {})[path] = roomShas(text, this.hashAlgorithm());
    delete this.state.data.typed?.[path];
    this.onChange();
  }

  has(path: string): boolean {
    return (this.state.data.roomWrote?.[path]?.length ?? 0) > 0;
  }

  matches(path: string, sha: string | undefined): boolean {
    return sha !== undefined && this.state.data.roomWrote?.[path]?.includes(sha) === true;
  }

  matchesPair(path: string, diskSha: string, draftBlob: string): boolean {
    const shas = this.state.data.roomWrote?.[path];
    return shas !== undefined && shas.includes(diskSha) && shas.includes(draftBlob);
  }

  hasLocalEdit(looked: Looked | null, path: string, text: string): boolean {
    const entry = looked?.files.get(path);
    if (!entry || entry.base === null) return false;
    const shas = roomShas(text, hashAlgorithmOfOid(entry.base));
    if (shas.includes(entry.base)) return false;
    if (unchangedHere(entry) && shas.includes(entry.sha)) return false;
    const agreed = agreedOf(entry);
    if (agreed !== undefined && shas.includes(agreed)) return false;
    if (shas.some((sha) => this.matches(path, sha))) return false;
    return true;
  }

  renamed(from: string, to: string): void {
    const wrote = this.state.data.roomWrote;
    if (!wrote || from === to || wrote[from] === undefined) return;
    wrote[to] = wrote[from];
    delete wrote[from];
    this.onChange();
  }

  prune(looked: Looked, phaseOf: (path: string) => NotePhase): void {
    const wrote = this.state.data.roomWrote;
    if (!wrote) return;
    let changed = false;
    for (const [path, shas] of Object.entries(wrote)) {
      if (phaseOf(path) !== "local") continue;
      const entry = looked.files.get(path);
      const repoSha = looked.repo.get(path);
      const matchesRemote = entry !== undefined && (shas.includes(entry.sha) || (entry.same !== undefined && shas.includes(entry.same)));
      const clear =
        !entry ||
        agreedOf(entry) === entry.sha ||
        (matchesRemote && entry.sha === repoSha && entry.base === repoSha) ||
        (!matchesRemote && entry.sha !== entry.base && entry.sha !== repoSha);
      if (!clear) continue;
      delete wrote[path];
      changed = true;
    }
    if (changed) this.onChange();
  }
}
