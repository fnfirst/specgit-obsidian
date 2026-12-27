import { useEffect, useRef, useState } from "react";
import { STATUS_SUBMIT_STEP, statusOpenComments } from "../review-flow";
import { controlFor, entityBlocked, expandEntities } from "./command-state";
import { CloseIcon } from "./icons";
import { useSay } from "./say";
import { ActionBtn, DoBtn, doingFor, DoingPill, Face, type Ctx } from "./shared";
import { OVERLAYS } from "./tips";
import type { StatusReviewer } from "./types";

const asElement = (target: EventTarget | null): HTMLElement | null =>
  target !== null && typeof target === "object" && "nodeType" in target && (target as { nodeType: unknown }).nodeType === 1 ? (target as HTMLElement) : null;

export function SubmitStep({
  ids,
  reviewers,
  askAgain = [],
  askAgainPending = false,
  documents,
  groupName,
  openComments,
  ctx,
  onBack,
  onSubmit,
}: {
  ids: readonly string[];
  reviewers: readonly StatusReviewer[];
  askAgain?: readonly string[];
  askAgainPending?: boolean;
  documents: number;
  groupName?: string;
  openComments: number;
  ctx: Ctx;
  onBack: () => void;
  onSubmit: (asked: { reviewers: readonly string[]; notAgain: readonly string[] }) => void;
}) {
  const say = useSay();
  const [dropped, setDropped] = useState<readonly string[]>([]);
  const [atOpen] = useState(askAgain);
  const [reserved] = useState(askAgainPending);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const again = askAgain.filter((login) => !dropped.some((one) => same(one, login)) && !reviewers.some((one) => same(one.login, login)));
  const beforeAdd: readonly StatusReviewer[] = [...again.filter((login) => atOpen.some((one) => same(one, login))).map((login) => ({ login })), ...reviewers];
  const afterAdd: readonly StatusReviewer[] = again.filter((login) => !atOpen.some((one) => same(one, login))).map((login) => ({ login }));
  const notAgain = askAgain.filter((login) => dropped.some((one) => same(one, login)) && !reviewers.some((one) => same(one.login, login)));
  const remove = (login: string) => {
    if (askAgain.some((one) => same(one, login))) setDropped((now) => [...now, login]);
    ctx.act({ type: "remove-reviewer", login });
  };
  const renderChip = (one: StatusReviewer) => (
    <span key={one.login} className="sp-chip">
      <Face login={one.login} url={one.avatarUrl} />
      <span>{one.login}</span>
      <ActionBtn className="sp-icon-button" aria-label={say(STATUS_SUBMIT_STEP.remove(one.login))} off={stepLocked} onPress={() => remove(one.login)}>
        <CloseIcon />
      </ActionBtn>
    </span>
  );
  const warning = statusOpenComments(openComments, documents, ctx.noun);
  const stepEntities = expandEntities(ids, ctx.groupMembers);
  const submitState = controlFor(ctx.operations, { kind: "submit", scope: "note", entities: stepEntities, targets: ["step"], offline: ctx.offline, readOnly: ctx.readOnly });
  const addReviewerState = controlFor(ctx.operations, { kind: "add-reviewer", scope: "note", entities: stepEntities, targets: ["reviewers"], offline: ctx.offline, readOnly: ctx.readOnly });
  const addingReviewer = addReviewerState.label ?? doingFor(ctx, "reviewers");
  const stepLocked = submitState.disabled || entityBlocked(ctx.operations, stepEntities, ctx.offline, ctx.readOnly);
  const backLocked = submitState.busy || addReviewerState.busy || entityBlocked(ctx.operations, stepEntities, false, false);
  const stepRef = useRef<HTMLDivElement | null>(null);
  const backRef = useRef({ backLocked, onBack, stepActive: ctx.stepActive });
  backRef.current = { backLocked, onBack, stepActive: ctx.stepActive };
  useEffect(() => {
    backRef.current.stepActive?.(true);
    const step = stepRef.current;
    if (!step) return () => backRef.current.stepActive?.(false);
    const doc = step.ownerDocument;
    const scope = step.closest<HTMLElement>(".sp-root") ?? step;
    const active = doc.activeElement;
    if (!active || active === doc.body || active === doc.documentElement || (scope.contains(active) && !step.contains(active))) {
      step.focus({ preventScroll: true });
    }
    const panel = step.closest<HTMLElement>("aside, [role='dialog']") ?? scope;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = asElement(event.target);
      if (target && (target.isContentEditable || target.matches("textarea, select, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset])"))) return;
      if (target && target !== doc.body && target !== doc.documentElement && !panel.contains(target)) return;
      if ([...doc.querySelectorAll(OVERLAYS)].some((el) => !el.contains(step))) return;
      event.preventDefault();
      event.stopPropagation();
      if (!backRef.current.backLocked) backRef.current.onBack();
    };
    doc.addEventListener("keydown", onKeyDown, true);
    return () => {
      doc.removeEventListener("keydown", onKeyDown, true);
      backRef.current.stepActive?.(false);
    };
  }, []);
  return (
    <div ref={stepRef} tabIndex={-1} className="sp-footer sp-step" data-testid="sp-footer">
      <div className="sp-step-title">{say(STATUS_SUBMIT_STEP.title(documents, ctx.noun, groupName))}</div>
      {warning ? <p className="sp-step-warning">{say(warning)}</p> : null}
      <div className="sp-label">{say(STATUS_SUBMIT_STEP.reviewers)}</div>
      <div className="sp-chips">
        {beforeAdd.map(renderChip)}
        {addingReviewer ? (
          <DoingPill words={addingReviewer} />
        ) : (
          <ActionBtn className="sp-chip sp-chip-add" off={addReviewerState.disabled} onPress={() => ctx.act({ type: "add-reviewer", ids })}>
            {say(STATUS_SUBMIT_STEP.add)}
          </ActionBtn>
        )}
        {afterAdd.map(renderChip)}
      </div>
      {again.length > 0 ? (
        <p className="sp-step-note">{say(STATUS_SUBMIT_STEP.askedForChanges(again))}</p>
      ) : reserved ? (
        <p className="sp-step-note" aria-hidden="true">
          {"\u00a0"}
        </p>
      ) : null}
      <div className="sp-footer-buttons">
        <ActionBtn className="sp-btn" off={backLocked} onPress={onBack}>
          {say(STATUS_SUBMIT_STEP.back)}
        </ActionBtn>
        <DoBtn className="sp-btn sp-primary" doing={submitState.label ?? doingFor(ctx, "step")} disabled={submitState.disabled} onPress={() => onSubmit({ reviewers: reviewers.map((one) => one.login), notAgain })}>
          {say(STATUS_SUBMIT_STEP.submit)}
        </DoBtn>
      </div>
    </div>
  );
}
