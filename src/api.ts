import { type Bearer, withBearer } from "./auth/bearer";
import { GIT_PROVIDER, HASH_ALGORITHMS_HEADER, normalizeServer, PLUGIN_LATEST_HEADER, PLUGIN_OUTDATED_CODE, SUPPORTED_HASH_ALGORITHMS, VERSION_HEADER } from "./auth/config";
import { noteBranch } from "./auth/note-branch";
import { headerOf, parseApiAnswer, type Transport } from "./auth/transport";
import { bounded } from "./api/bounded";
import { isFastFailResponse, retryAfterFromResponse } from "./api/retry-after";
import type { DocumentRef } from "./mapping";
import { PLUGIN_OUTDATED_BANNER } from "./room/outdated";
import { GITHUB_UNAVAILABLE_CODE } from "./shared/review-flow";

const NON_GITHUB_PATHS = /^\/api\/(?:status\/github|support\/report)$|\/(?:events|presence)$/;

export interface ApiAnswer {
  status: number;
  body: Record<string, unknown> | null;
  message: string | null;
  code: string | null;
  retryAfterMs?: number;
  fastFail?: boolean;
  etag?: string;
  notModified?: boolean;
}

export interface ApiOptions {
  server: string;
  version: string;
  auth: Bearer;
  transport: Transport;
  onGithubFastFail?: (retryAfterMs: number | undefined) => void;
  onGithubHealthy?: () => void;
  onOutdated?: (message: string) => void;
  onWriteRefused?: () => void;
  onUpdateAvailable?: (version: string) => void;
}

export function splitRepo(repo: string): { owner: string; repo: string } | null {
  const [owner, name, ...rest] = repo.split("/");
  return owner && name && rest.length === 0 ? { owner, repo: name } : null;
}

export function docParams(doc: DocumentRef): Record<string, string> | null {
  const named = splitRepo(doc.repo);
  return named ? { provider: GIT_PROVIDER, ...named, branch: noteBranch(doc.repo), path: doc.path } : null;
}

export class SpecgitApi {
  private readonly server: string;
  onGithubFastFail?: (retryAfterMs: number | undefined) => void;
  onGithubHealthy?: () => void;
  onOutdated?: (message: string) => void;
  onWriteRefused?: () => void;

  constructor(private readonly options: ApiOptions) {
    this.server = normalizeServer(options.server);
    this.onGithubFastFail = options.onGithubFastFail;
    this.onGithubHealthy = options.onGithubHealthy;
    this.onOutdated = options.onOutdated;
    this.onWriteRefused = options.onWriteRefused;
  }

  async call(method: "GET" | "POST", path: string, input: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal; maxRetryAfterMs?: number; etag?: string; timeoutMs?: number } = {}): Promise<ApiAnswer> {
    const query = input.query ? `?${new URLSearchParams(input.query).toString()}` : "";
    const send = (signal: AbortSignal | undefined) =>
      withBearer(
        this.options.auth,
        (token) =>
          this.options.transport({
            url: `${this.server}${path}${query}`,
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              [VERSION_HEADER]: this.options.version,
              [HASH_ALGORITHMS_HEADER]: SUPPORTED_HASH_ALGORITHMS,
              ...(input.etag !== undefined && input.etag !== "" ? { "If-None-Match": input.etag } : {}),
            },
            ...(input.body === undefined ? {} : { contentType: "application/json", body: JSON.stringify(input.body) }),
            ...(signal === undefined ? {} : { signal }),
          }),
        signal,
      );
    const response = input.timeoutMs === undefined ? await send(input.signal) : await bounded(input.timeoutMs, input.signal, send);
    const answer = parseApiAnswer(response.status, response.text);
    if (answer.status === 426 || answer.code === PLUGIN_OUTDATED_CODE) {
      this.onOutdated?.(answer.message ?? PLUGIN_OUTDATED_BANNER);
    } else {
      const latest = headerOf(response, PLUGIN_LATEST_HEADER);
      if (latest !== undefined) this.options.onUpdateAvailable?.(latest);
    }
    if (method === "POST" && (answer.code === "forbidden" || answer.code === "read_only" || answer.code === "not_found")) this.onWriteRefused?.();
    const fastFail = isFastFailResponse(response.headers, answer.body);
    const githubUnavailable = answer.status === 503 || answer.code === GITHUB_UNAVAILABLE_CODE || fastFail;
    const retryAfterMs =
      answer.status === 429 || answer.code === "rate_limited" || githubUnavailable
        ? retryAfterFromResponse(response.headers, answer.body, Date.now(), input.maxRetryAfterMs)
        : undefined;
    if (fastFail || (answer.status === 503 && answer.code === GITHUB_UNAVAILABLE_CODE)) {
      this.onGithubFastFail?.(retryAfterMs);
    } else if (answer.status >= 200 && answer.status < 300 && !NON_GITHUB_PATHS.test(path) && answer.body?.stale !== true) {
      this.onGithubHealthy?.();
    }
    const etag = headerOf(response, "etag");
    const notModified = response.status === 304;
    return {
      ...answer,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(fastFail ? { fastFail: true } : {}),
      ...(etag === undefined ? {} : { etag }),
      notModified,
    };
  }
}
