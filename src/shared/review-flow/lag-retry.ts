import { groupLagWait } from "./group-words";
import { timeout } from "./timer";

export type LagRefusal = Parameters<typeof groupLagWait>[0];

export function refusalFacts(answer: unknown): { written?: number; retry?: boolean } {
  const facts = (typeof answer === "object" && answer !== null ? answer : {}) as { written?: unknown; retry?: unknown };
  return { ...(typeof facts.written === "number" ? { written: facts.written } : {}), ...(typeof facts.retry === "boolean" ? { retry: facts.retry } : {}) };
}

interface PersonLeft {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

function waitUnlessLeft(ms: number, left: PersonLeft | undefined): Promise<boolean> {
  if (left?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const leave = () => {
      cancel();
      resolve(false);
    };
    const cancel = timeout(() => {
      left?.removeEventListener("abort", leave);
      resolve(true);
    }, ms);
    left?.addEventListener("abort", leave, { once: true });
  });
}

export function withLagRetry<R>(post: () => Promise<R>, refusalOf: (reply: R) => LagRefusal | null): Promise<R>;
export function withLagRetry<R>(post: () => Promise<R>, refusalOf: (reply: R) => LagRefusal | null, left: PersonLeft | undefined): Promise<R | null>;
export async function withLagRetry<R>(post: () => Promise<R>, refusalOf: (reply: R) => LagRefusal | null, left?: PersonLeft): Promise<R | null> {
  let reply = await post();
  for (let tried = 0; ; tried++) {
    const refusal = refusalOf(reply);
    const wait = refusal === null ? null : groupLagWait(refusal, tried);
    if (wait === null) return reply;
    if (!(await waitUnlessLeft(wait, left))) return null;
    reply = await post();
  }
}
