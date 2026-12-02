import { gitBlobShaOfText } from "../changes/blob-sha";

export function mayTrash(current: string | null, expectedSha: string, heldInPane: () => boolean): boolean {
  return current !== null && gitBlobShaOfText(current) === expectedSha && !heldInPane();
}
