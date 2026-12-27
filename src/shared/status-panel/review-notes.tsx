import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { anonymousDisplayName } from "../review-flow";
import { panelInUse, usePanelLeave } from "./checks-line";
import { useSay } from "./say";
import { ActionBtn, cx } from "./shared";
import type { StatusReviewNote } from "./types";

type DrawnNotes = { notes: readonly StatusReviewNote[]; room: number | undefined; gone: boolean };

const drawnNow = (notes: readonly StatusReviewNote[]): DrawnNotes => ({ notes, room: undefined, gone: false });

const notesKey = (notes: readonly StatusReviewNote[]): string => notes.map((note) => `${note.login}\0${note.body}`).join("\x01");

function notesHeightWith(
  box: HTMLElement,
  panel: HTMLElement,
  id: string,
  notes: readonly StatusReviewNote[],
  expandedNoteKey: string | null,
  say: (text: string) => string,
): number {
  const template = box.firstElementChild as HTMLElement | null;
  if (!template) return Number.POSITIVE_INFINITY;
  const probe = box.cloneNode(false) as HTMLElement;
  probe.removeAttribute("aria-hidden");
  Object.assign(probe.style, { position: "absolute", visibility: "hidden", minHeight: "0", width: `${box.offsetWidth}px` });
  for (const note of notes) {
    const expanded = expandedNoteKey === `${id}\0${note.login}\0${note.body}`;
    const item = template.cloneNode(true) as HTMLElement;
    item.className = cx("sp-review-note", expanded && "sp-review-note-expanded");
    item.removeAttribute("data-testid");
    item.removeAttribute("title");
    const text = item.querySelector<HTMLElement>(".sp-review-note-text")!;
    const who = text.firstElementChild!.cloneNode(false) as HTMLElement;
    who.textContent = `${note.login === "you" ? say("You") : anonymousDisplayName(note.login)}:`;
    text.replaceChildren(who, ` ${note.body}`);
    const toggle = item.querySelector(".sp-review-note-toggle");
    if (note.body.length > 140) {
      const label = say(expanded ? "Show less" : "Show more");
      if (toggle) toggle.textContent = label;
      else {
        const btn = (panel.querySelector("button")?.cloneNode(false) ?? text.cloneNode(false)) as HTMLElement;
        for (const attr of [...btn.attributes]) btn.removeAttribute(attr.name);
        btn.className = "sp-link sp-review-note-toggle";
        btn.textContent = label;
        item.append(btn);
      }
    } else {
      toggle?.remove();
    }
    probe.append(item);
  }
  box.after(probe);
  const height = probe.offsetHeight;
  probe.remove();
  return height;
}

export function ReviewNotes({ id, notes, touch, root }: { id: string; notes: readonly StatusReviewNote[]; touch: boolean; root: RefObject<HTMLElement | null> }) {
  const say = useSay();
  const [expandedNoteKey, setExpandedNoteKey] = useState<string | null>(null);
  const [drawn, setDrawn] = useState<DrawnNotes>(() => drawnNow(notes));
  const box = useRef<HTMLDivElement>(null);
  const newest = useRef(notes);
  newest.current = notes;
  const drawnRef = useRef(drawn);
  drawnRef.current = drawn;
  const expandedRef = useRef(expandedNoteKey);
  expandedRef.current = expandedNoteKey;
  const sayRef = useRef(say);
  sayRef.current = say;
  const key = notesKey(notes);

  useLayoutEffect(() => {
    const panel = root.current;
    const was = drawnRef.current;
    const next = newest.current;
    if (!panel || !panelInUse(panel, touch)) {
      if (!was.gone && was.room === undefined && notesKey(was.notes) === key) return;
      return setDrawn(drawnNow(next));
    }
    if (!was.gone && notesKey(was.notes) === key) return;
    const shown = box.current;
    if (!shown) return;
    const room = Math.max(was.room ?? 0, shown.offsetHeight);
    if (next.length === 0) {
      if (was.gone && was.room === room) return;
      return setDrawn({ notes: [], room, gone: true });
    }
    if (notesHeightWith(shown, panel, id, next, expandedRef.current, sayRef.current) <= room) setDrawn({ notes: next, room, gone: false });
  }, [id, key, touch, root]);

  usePanelLeave(root, touch, () =>
    setDrawn((was) => {
      const next = newest.current;
      return !was.gone && was.room === undefined && notesKey(was.notes) === notesKey(next) ? was : drawnNow(next);
    }),
  );

  if (!drawn.gone && drawn.notes.length === 0) return null;
  if (drawn.gone) {
    return <div ref={box} className="sp-review-notes" aria-hidden={true} style={{ minHeight: drawn.room, visibility: "hidden" }} />;
  }
  return (
    <div ref={box} className="sp-review-notes" style={{ minHeight: drawn.room }}>
      {drawn.notes.map((note) => {
        const noteKey = `${id}\0${note.login}\0${note.body}`;
        const noteExpanded = expandedNoteKey === noteKey;
        const noteWho = note.login === "you" ? say("You") : anonymousDisplayName(note.login);
        return (
          <div key={noteKey} className={cx("sp-review-note", noteExpanded && "sp-review-note-expanded")} data-testid="sp-review-note" title={`${noteWho}: ${note.body}`}>
            <p className="sp-review-note-text">
              <strong className="sp-review-note-who">{noteWho}:</strong> {note.body}
            </p>
            {note.body.length > 140 ? (
              <ActionBtn className="sp-link sp-review-note-toggle" onPress={() => setExpandedNoteKey(noteExpanded ? null : noteKey)}>
                {say(noteExpanded ? "Show less" : "Show more")}
              </ActionBtn>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
