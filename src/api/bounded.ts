import { abortError, withinDeadline } from "../auth/transport";

export async function bounded<T>(ms: number, outer: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (outer?.aborted) throw abortError();
  const request = new AbortController();
  try {
    return await withinDeadline(run(request.signal), ms, outer);
  } catch (error) {
    request.abort();
    throw error;
  }
}
