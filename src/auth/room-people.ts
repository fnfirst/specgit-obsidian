import type { DocumentRef } from "../mapping";
import { type Bearer, withBearer } from "./bearer";
import { GIT_PROVIDER, HASH_ALGORITHMS_HEADER, normalizeServer, PLUGIN_OUTDATED_CODE, SUPPORTED_HASH_ALGORITHMS, VERSION_HEADER } from "./config";
import { noteBranch } from "./note-branch";
import { jsonObject, parseApiAnswer, type Transport } from "./transport";
import { PLUGIN_OUTDATED_BANNER } from "../room/outdated";

export interface RoomPeopleOptions {
  server: string;
  version: string;
  auth: Bearer;
  transport: Transport;
  onOutdated?: (message: string) => void;
}

export class SpecgitRoomPeople {
  private readonly server: string;

  constructor(private readonly options: RoomPeopleOptions) {
    this.server = normalizeServer(options.server);
  }

  async read(doc: DocumentRef): Promise<number | null> {
    const [owner, repo, ...rest] = doc.repo.split("/");
    if (!owner || !repo || rest.length > 0) return null;
    const query = new URLSearchParams({ provider: GIT_PROVIDER, owner, repo, branch: noteBranch(doc.repo), path: doc.path });
    try {
      const response = await withBearer(this.options.auth, (token) =>
        this.options.transport({
          url: `${this.server}/api/realtime/people?${query.toString()}`,
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            [VERSION_HEADER]: this.options.version,
            [HASH_ALGORITHMS_HEADER]: SUPPORTED_HASH_ALGORITHMS,
          },
        }),
      );
      if (response.status !== 200) {
        if (response.status === 426 || (response.status >= 400 && response.status < 500)) {
          const parsed = parseApiAnswer(response.status, response.text);
          if (response.status === 426 || parsed.code === PLUGIN_OUTDATED_CODE) {
            this.options.onOutdated?.(parsed.message ?? PLUGIN_OUTDATED_BANNER);
          }
        }
        return null;
      }
      const people = jsonObject(response.text)?.people;
      return typeof people === "number" && Number.isInteger(people) && people >= 0 ? people : null;
    } catch {
      return null;
    }
  }
}
