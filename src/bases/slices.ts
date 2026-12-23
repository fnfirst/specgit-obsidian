export type Steps<T> = Generator<void, T, void>;

const SLICE_MS = 8;

export function inSlices(steps: Steps<void>): () => void {
  let timer: number | null = null;
  const run = (): void => {
    timer = null;
    const until = performance.now() + SLICE_MS;
    while (performance.now() < until) {
      if (steps.next().done) return;
    }
    timer = window.setTimeout(run, 0);
  };
  run();
  return () => {
    if (timer !== null) window.clearTimeout(timer);
  };
}
