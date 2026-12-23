import { inSlices, type Steps } from "./slices";

export interface Section<T> {
  title: string;
  items: readonly T[];
}

const PIECE = 50;
const CHUNK = "specgit-base-chunk";

function rowsInView(body: HTMLElement): Array<{ path: string; at: number }> {
  if (body.scrollTop === 0) return [];
  const { top, bottom } = body.getBoundingClientRect();
  const inView = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    return box.bottom > top && box.top < bottom;
  };
  return [...body.querySelectorAll(`.${CHUNK}`)]
    .filter(inView)
    .flatMap((chunk) => [...chunk.querySelectorAll<HTMLElement>("[data-path]")])
    .filter(inView)
    .map((row) => ({ path: row.dataset.path!, at: row.getBoundingClientRect().top - top }));
}

function mostCommon(shifts: readonly number[]): number {
  const votes = new Map<number, number>();
  for (const shift of shifts) votes.set(Math.round(shift), (votes.get(Math.round(shift)) ?? 0) + 1);
  const [winner] = [...votes].reduce<[number, number]>((best, one) => (one[1] > best[1] ? one : best), [0, 0]);
  return shifts.find((shift) => Math.round(shift) === winner) ?? 0;
}

export function drawInPieces<T extends { path: string }>(body: HTMLElement, sections: ReadonlyArray<Section<T>>, row: (parent: HTMLElement, item: T) => void, scrolled: number, focused?: string): () => void {
  const waiting = new Map<HTMLElement, readonly T[]>();
  const chunkOf = new Map<string, HTMLElement>();
  const chunks: HTMLElement[] = [];
  const drawn = createFragment();
  for (const section of sections) {
    const heading = drawn.appendChild(createEl("h4", { cls: "specgit-base-month" }));
    heading.createSpan({ cls: "specgit-base-month-name", text: section.title });
    heading.createSpan({ cls: "specgit-base-month-count", text: String(section.items.length) });
    for (let from = 0; from < section.items.length; from += PIECE) {
      const items = section.items.slice(from, from + PIECE);
      const chunk = drawn.appendChild(createDiv({ cls: CHUNK }));
      chunk.style.setProperty("--specgit-rows", String(items.length));
      chunks.push(chunk);
      waiting.set(chunk, items);
      for (const item of items) chunkOf.set(item.path, chunk);
    }
  }

  const fill = (chunk: HTMLElement | undefined): void => {
    const items = chunk && waiting.get(chunk);
    if (!items) return;
    waiting.delete(chunk);
    for (const item of items) row(chunk, item);
  };

  const rowOf = (path: string): HTMLElement | null => {
    const chunk = chunkOf.get(path);
    fill(chunk);
    return chunk?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`) ?? null;
  };

  const seen = rowsInView(body);
  body.replaceChildren(drawn);
  body.scrollTop = scrolled;
  const edge = body.getBoundingClientRect().top;
  const shifts = seen.flatMap(({ path, at }) => {
    const row = rowOf(path);
    return row ? [row.getBoundingClientRect().top - edge - at] : [];
  });
  body.scrollTop += mostCommon(shifts);
  const top = body.scrollTop;
  const height = body.clientHeight;
  if (height > 0) {
    for (const chunk of chunks) {
      if (chunk.offsetTop + chunk.offsetHeight >= top - height && chunk.offsetTop <= top + height * 2) fill(chunk);
    }
  }

  const near = new Set<HTMLElement>();
  let running: (() => void) | null = null;
  function* fillNear(): Steps<void> {
    for (const chunk of near) {
      near.delete(chunk);
      fill(chunk);
      yield;
    }
    running = null;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const chunk = entry.target as HTMLElement;
        if (entry.isIntersecting && waiting.has(chunk)) near.add(chunk);
        else near.delete(chunk);
      }
      if (near.size > 0 && !running) {
        let done = false;
        const stop = inSlices((function* () {
          yield* fillNear();
          done = true;
        })());
        running = done ? null : stop;
      }
    },
    { root: body, rootMargin: "100% 0px" },
  );
  for (const chunk of waiting.keys()) observer.observe(chunk);

  const beside = (event: FocusEvent): void => {
    const at = chunks.findIndex((chunk) => chunk.contains(event.target as Node));
    if (at < 0) return;
    fill(chunks[at - 1]);
    fill(chunks[at + 1]);
  };
  body.addEventListener("focusin", beside);

  if (focused !== undefined) rowOf(focused)?.focus({ preventScroll: true });

  return () => {
    observer.disconnect();
    running?.();
    body.removeEventListener("focusin", beside);
  };
}
