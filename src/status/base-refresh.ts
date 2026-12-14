import type { ChangesModel } from "../changes/model";
import { type DocumentRef, pathKind } from "../mapping";
import type { StatusView } from "./controller";

export class BaseChangeTracker {
  private last: string | null = null;

  reset(): void {
    this.last = null;
  }

  moved(model: Pick<ChangesModel, "flightAnswer"> & Partial<Pick<ChangesModel, "copyOptions">>): boolean {
    const copyCommit = model.copyOptions?.().commit ?? "";
    const flightBase = model.flightAnswer?.()?.base ?? "";
    const current = copyCommit !== "" || flightBase !== "" ? `${copyCommit}\0${flightBase}` : "";
    if (current === "") return false;
    if (this.last === null) {
      this.last = current;
      return false;
    }
    if (this.last === current) return false;
    this.last = current;
    return true;
  }
}

export function activeFileOf(
  view: StatusView | null,
  activePath: () => string | null,
  documentFor: (path: string) => DocumentRef | null,
): { path: string; liveCapable: boolean } | null {
  if (view) {
    if (view.state.note) return documentFor(view.state.note.path) === null ? null : { path: view.state.note.path, liveCapable: true };
    const file = view.state.file;
    if (file && (file.kind === "board" || file.kind === "base") && documentFor(file.path) !== null) return { path: file.path, liveCapable: false };
    return null;
  }
  const path = activePath();
  if (path === null) return null;
  const kind = pathKind(path);
  if (kind === "other" || documentFor(path) === null) return null;
  return { path, liveCapable: kind === "note" };
}
