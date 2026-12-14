import { useEffect, useRef, useState } from "preact/hooks";
import { SAID } from "../editor/note-words";

export interface LiveSeen {
  id: string;
  joining: boolean;
  live: boolean;
}

function liveSaid(before: LiveSeen | null, now: LiveSeen | null): string | null {
  if (now === null || !now.live) return "";
  if (before === null || before.id !== now.id) return "";
  return before.joining ? SAID.liveNow : null;
}

export function LiveSaid({ seen }: { seen: LiveSeen | null }) {
  const [said, setSaid] = useState("");
  const last = useRef<LiveSeen | null>(null);
  useEffect(() => {
    const next = liveSaid(last.current, seen);
    last.current = seen;
    if (next !== null) setSaid(next);
  }, [seen?.id, seen?.joining, seen?.live]);
  return (
    <span class="sp-sr-only" role="status" aria-live="polite" data-testid="live-said">
      {said}
    </span>
  );
}
