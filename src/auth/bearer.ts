import { GITHUB_RECONNECT_CODE } from "./errors";
import { abortError } from "./transport";

export interface Bearer {
  accessToken(): Promise<string>;
  renew(): Promise<string>;
}

function isGithubReconnectResponse(answer: { status: number; reason?: unknown; text?: unknown }): boolean {
  if (answer.reason === GITHUB_RECONNECT_CODE) return true;
  if (typeof answer.text === "string" && answer.text.includes(GITHUB_RECONNECT_CODE)) {
    try {
      const parsed = JSON.parse(answer.text) as { error?: { code?: unknown }; code?: unknown } | null;
      return parsed?.error?.code === GITHUB_RECONNECT_CODE || parsed?.code === GITHUB_RECONNECT_CODE;
    } catch {
      return false;
    }
  }
  return false;
}

export async function withBearer<Answer extends { status: number }>(
  auth: Bearer,
  send: (token: string) => Promise<Answer>,
  signal?: AbortSignal,
): Promise<Answer> {
  if (signal?.aborted) throw abortError();
  const token = await auth.accessToken();
  if (signal?.aborted) throw abortError();
  const first = await send(token);
  if (first.status !== 401 || isGithubReconnectResponse(first)) return first;
  if (signal?.aborted) throw abortError();
  const renewed = await auth.renew();
  if (signal?.aborted) throw abortError();
  return send(renewed);
}
