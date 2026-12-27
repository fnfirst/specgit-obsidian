import { useLayoutEffect, useRef, useState } from "react";
import { STATUS_FOLD_STEP, STATUS_FOLDS, STATUS_ROW_MENU, statusFoldMenuLabel, statusFoldProgress, statusFoldRow, STATUS_FOLD_SEARCH, statusShowMore, type OperationKind } from "../review-flow";
import { controlFor } from "./command-state";
import { DRAW_LIMIT } from "./logic";
import { ChevronIcon } from "./icons";
import { useSay } from "./say";
import { ActionBtn, cx, DoBtn, DoingPill, doingFor, MoreButton, noteDoing, StepPill, stepMenu, type Ctx } from "./shared";
import type { StatusFold, StatusFoldItem } from "./types";

const FOLD_KINDS: Record<StatusFold["id"], OperationKind> = { "not-here": "copy-in", newer: "bring-in-newer", deleted: "move-held-deletes", offered: "add-offered" };

const FOLD_WORDS: Record<StatusFold["id"], { label: string; button: string; why: string }> = { "not-here": STATUS_FOLDS.notHere, newer: STATUS_FOLDS.newer, deleted: STATUS_FOLDS.deleted, offered: STATUS_FOLDS.offered };

export const foldOpenId = (fold: StatusFold["id"]): string => `fold:${fold}`;

export function BringInButton({ id, ctx, nameId, name, words, busy, onPress }: { id: string; ctx: Ctx; nameId: string; name?: string; words: string | undefined; busy: boolean; onPress: () => void }) {
  const say = useSay();
  const state = controlFor(ctx.operations, { kind: "bring-in", scope: "note", entities: [id], targets: [`row:${id}`], offline: ctx.offline, readOnly: ctx.readOnly });
  return ctx.readOnly ? null : (
    <>
      {name === undefined ? null : (
        <span id={nameId} hidden>
          {name}
        </span>
      )}
      <DoBtn className="sp-btn sp-row-button sp-bring" doing={words} disabled={busy || state.disabled} aria-describedby={nameId} onPress={onPress}>
        {say(STATUS_FOLDS.newer.button)}
      </DoBtn>
    </>
  );
}

const COMPOSED_JUST_NOW_MS = 50;

interface PressedKey {
  timeStamp: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing: boolean };
}

function endsComposition(event: PressedKey, composedAt: number): boolean {
  return (event.nativeEvent ?? event).isComposing === true || event.timeStamp - composedAt < COMPOSED_JUST_NOW_MS;
}

function MissingItem({ item, ctx, nameId, copying, onBringIn }: { item: StatusFoldItem; ctx: Ctx; nameId: string; copying: boolean; onBringIn: () => void }) {
  return (
    <li className="sp-member">
      <span className="sp-fold-name">
        <ActionBtn id={nameId} className="sp-name-link" title={item.folder ? `${item.folder}/${item.name}` : item.name} onPress={() => ctx.act({ type: "fold-item", fold: "not-here", id: item.id, action: "open" })}>
          {item.name}
        </ActionBtn>
        {item.folder ? <span className="sp-folder">{item.folder}/</span> : null}
      </span>
      <BringInButton id={item.id} ctx={ctx} nameId={nameId} words={noteDoing(ctx, item.id)} busy={copying} onPress={onBringIn} />
    </li>
  );
}

export function FoldRow({ fold, ctx }: { fold: StatusFold; ctx: Ctx }) {
  const words = FOLD_WORDS[fold.id];
  const say = useSay();
  const [open, setOpen] = useState(ctx.openGroups.has(foldOpenId(fold.id)));
  const toggleOpen = () => {
    ctx.setGroupOpen(foldOpenId(fold.id), !open);
    setOpen(!open);
  };
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState("");
  const heading = statusFoldRow(words.label, fold.count);
  const items = fold.items && fold.items.length > 0 ? fold.items : null;
  const searchable = fold.id === "not-here" && items !== null;
  const wanted = searchable ? query.trim().toLowerCase() : "";
  const found = items && wanted ? items.filter((item) => `${item.folder ? `${item.folder}/` : ""}${item.name}`.toLowerCase().includes(wanted)) : items;
  const listId = `sp-fold-${fold.id}-items`;
  const listRef = useRef<HTMLUListElement>(null);
  const composed = useRef(-Infinity);
  const pressed = useRef<{ id: string; at: number; ran?: boolean } | null>(null);
  useLayoutEffect(() => {
    const was = pressed.current;
    const list = listRef.current;
    if (was === null || list === null || !items) return;
    if (items.some((item) => item.id === was.id)) {
      if (noteDoing(ctx, was.id) !== undefined) was.ran = true;
      else if (was.ran) pressed.current = null;
      return;
    }
    pressed.current = null;
    const focused = list.ownerDocument.activeElement;
    if (focused !== null && focused !== list.ownerDocument.body) return;
    list.querySelectorAll<HTMLElement>(".sp-row-button")[Math.min(was.at, items.length - 1)]?.focus();
  });
  const stepLabel = fold.id === "offered" ? STATUS_FOLD_STEP.offered(fold.count) : STATUS_FOLD_STEP[fold.id](fold.count, ctx.noun);
  const foldState = controlFor(ctx.operations, { kind: FOLD_KINDS[fold.id], scope: "repo", entities: [], targets: [foldOpenId(fold.id)], offline: ctx.offline, readOnly: ctx.readOnly });
  const oneCopying = fold.id === "not-here" && items?.some((item) => noteDoing(ctx, item.id) !== undefined) === true;
  const doing = oneCopying ? undefined : (foldState.label ?? doingFor(ctx, foldOpenId(fold.id)));
  const off = foldState.disabled || !!fold.progress;
  const menuId = `${foldOpenId(fold.id)}:step`;
  const step = {
    menuId,
    label: statusFoldMenuLabel(heading),
    items: stepMenu(words.why, {
      key: `fold:${fold.id}`,
      label: stepLabel,
      ...(off ? { disabled: true } : {}),
      run: () => {
        const liveNow = ctx.now();
        if (controlFor(liveNow.operations, { kind: FOLD_KINDS[fold.id], scope: "repo", entities: [], targets: [foldOpenId(fold.id)], offline: liveNow.offline, readOnly: ctx.readOnly }).disabled || fold.progress) return;
        ctx.act({ type: "fold", id: fold.id });
      },
    }),
  };
  return (
    <div>
      <div className="sp-fold-line">
        {items ? (
          <button type="button" className={cx("sp-twisty", open && "sp-twisty-open")} aria-expanded={open} aria-controls={listId} aria-label={say(heading)} onClick={toggleOpen}>
            <ChevronIcon />
          </button>
        ) : null}
        <span className={cx("sp-fold-text", items && "sp-fold-opens")} onClick={items ? toggleOpen : undefined}>
          <span className="sp-name">{say(fold.progress ? statusFoldProgress(fold.progress.done, fold.progress.total) : words.label)}</span>
        </span>
        {ctx.readOnly ? <span className="sp-pill">{fold.count}</span> : doing !== undefined ? <DoingPill words={doing} /> : <StepPill className="sp-pill-fold" text={String(fold.count)} step={step} ctx={ctx} />}
      </div>
      {items && open ? (
        <>
        {searchable ? (
          <input
            type="search"
            className="sp-fold-search"
            aria-label={say(STATUS_FOLD_SEARCH.label)}
            placeholder={say(STATUS_FOLD_SEARCH.placeholder)}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onCompositionEnd={(event) => { composed.current = event.timeStamp; }}
            onKeyDown={(event) => {
              const first = found?.[0];
              if (event.key !== "Enter" || endsComposition(event, composed.current) || !wanted || !first || fold.progress || ctx.readOnly) return;
              event.preventDefault();
              ctx.act({ type: "fold-item", fold: "not-here", id: first.id, action: "bring-in" });
            }}
          />
        ) : null}
        {wanted && found?.length === 0 ? <p className="sp-fold-none" role="status">{say(STATUS_FOLD_SEARCH.none)}</p> : null}
        <ul className="sp-members sp-members-flush" id={listId} ref={listRef} aria-label={say(heading)}>
          {(all ? found! : found!.slice(0, DRAW_LIMIT)).map((item, at) => {
            if (fold.id === "not-here") {
              const bringIn = () => {
                pressed.current = { id: item.id, at };
                ctx.act({ type: "fold-item", fold: "not-here", id: item.id, action: "bring-in" });
              };
              return <MissingItem key={item.id} item={item} ctx={ctx} nameId={`${listId}-${at}`} copying={!!fold.progress} onBringIn={bringIn} />;
            }
            const act = (action: "open" | "see-github") => ctx.act({ type: "fold-item", fold: "newer", id: item.id, action });
            const menuId = `fold-item:${item.id}`;
            return (
              <li key={item.id} className="sp-member" data-newer-id={item.id}>
                <button type="button" className="sp-name-link" title={item.folder ? `${item.folder}/${item.name}` : item.name} onClick={() => act("open")}>
                  {item.name}
                </button>
                <MoreButton
                  id={menuId}
                  name={item.name}
                  ctx={ctx}
                  open={(anchor) =>
                    ctx.openItems(
                      [
                        { key: "open", label: STATUS_ROW_MENU.open, run: () => act("open") },
                        { key: "see-github", label: STATUS_ROW_MENU["see-github"], run: () => act("see-github") },
                      ],
                      anchor,
                      menuId,
                    )
                  }
                />
              </li>
            );
          })}
          {!all && found!.length > DRAW_LIMIT ? (
            <li className="sp-more-row">
              <button type="button" className="sp-link sp-show-more" onClick={() => setAll(true)}>
                {say(statusShowMore(found!.length - DRAW_LIMIT))}
              </button>
            </li>
          ) : null}
        </ul>
        </>
      ) : null}
    </div>
  );
}
