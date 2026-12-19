import { useState } from "react";
import { STATUS_FOLD_STEP, STATUS_FOLDS, STATUS_ROW_MENU, statusFoldMenuLabel, statusFoldProgress, statusFoldRow, statusShowMore, type OperationKind } from "../review-flow";
import { controlFor } from "./command-state";
import { DRAW_LIMIT } from "./logic";
import { ChevronIcon } from "./icons";
import { cx, DoingPill, doingFor, MoreButton, StepPill, stepMenu, type Ctx } from "./shared";
import type { StatusFold } from "./types";

const FOLD_KINDS: Record<StatusFold["id"], OperationKind> = { "not-here": "copy-in", newer: "bring-in-newer", deleted: "move-held-deletes", offered: "add-offered" };

const FOLD_WORDS: Record<StatusFold["id"], { label: string; button: string; why: string }> = { "not-here": STATUS_FOLDS.notHere, newer: STATUS_FOLDS.newer, deleted: STATUS_FOLDS.deleted, offered: STATUS_FOLDS.offered };

export const foldOpenId = (fold: StatusFold["id"]): string => `fold:${fold}`;

export function FoldRow({ fold, ctx }: { fold: StatusFold; ctx: Ctx }) {
  const words = FOLD_WORDS[fold.id];
  const [open, setOpen] = useState(ctx.openGroups.has(foldOpenId(fold.id)));
  const toggleOpen = () => {
    ctx.setGroupOpen(foldOpenId(fold.id), !open);
    setOpen(!open);
  };
  const [all, setAll] = useState(false);
  const heading = statusFoldRow(words.label, fold.count);
  const items = fold.items && fold.items.length > 0 ? fold.items : null;
  const listId = `sp-fold-${fold.id}-items`;
  const stepLabel = fold.id === "offered" ? STATUS_FOLD_STEP.offered(fold.count) : STATUS_FOLD_STEP[fold.id](fold.count, ctx.noun);
  const foldState = controlFor(ctx.operations, { kind: FOLD_KINDS[fold.id], scope: "repo", entities: [], targets: [foldOpenId(fold.id)], offline: ctx.offline, readOnly: ctx.readOnly });
  const doing = foldState.label ?? doingFor(ctx, foldOpenId(fold.id));
  const off = foldState.disabled || !!fold.progress;
  const menuId = `${foldOpenId(fold.id)}:step`;
  const step = {
    menuId,
    label: statusFoldMenuLabel(heading),
    items: stepMenu(words.why, {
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
          <button type="button" className={cx("sp-twisty", open && "sp-twisty-open")} aria-expanded={open} aria-controls={listId} aria-label={heading} onClick={toggleOpen}>
            <ChevronIcon />
          </button>
        ) : null}
        <span className="sp-fold-text">
          <span className="sp-name">{fold.progress ? statusFoldProgress(fold.progress.done, fold.progress.total) : words.label}</span>
        </span>
        {ctx.readOnly ? <span className="sp-pill">{fold.count}</span> : doing !== undefined ? <DoingPill words={doing} /> : <StepPill className="sp-pill-fold" text={String(fold.count)} step={step} ctx={ctx} />}
      </div>
      {items && open ? (
        <ul className="sp-members sp-members-flush" id={listId} aria-label={heading}>
          {(all ? items : items.slice(0, DRAW_LIMIT)).map((item) => {
            const act = (action: "open" | "see-github") => ctx.act({ type: "fold-item", fold: "newer", id: item.id, action });
            const menuId = `fold-item:${item.id}`;
            return (
              <li key={item.id} className="sp-member">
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
                        { label: STATUS_ROW_MENU.open, run: () => act("open") },
                        { label: STATUS_ROW_MENU["see-github"], run: () => act("see-github") },
                      ],
                      anchor,
                      menuId,
                    )
                  }
                />
              </li>
            );
          })}
          {!all && items.length > DRAW_LIMIT ? (
            <li className="sp-more-row">
              <button type="button" className="sp-link sp-show-more" onClick={() => setAll(true)}>
                {statusShowMore(items.length - DRAW_LIMIT)}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
