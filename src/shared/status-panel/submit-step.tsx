import { useEffect, useRef } from "react";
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
  documents,
  groupName,
  openComments,
  ctx,
  onBack,
  onSubmit,
}: {
  ids: readonly string[];
  reviewers: readonly StatusReviewer[];
  documents: number;
  groupName?: string;
  openComments: number;
  ctx: Ctx;
  onBack: () => void;
  onSubmit: () => void;
}) {
  const say = useSay();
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
        {reviewers.map((one) => (
          <span key={one.login} className="sp-chip">
            <Face login={one.login} url={one.avatarUrl} />
            <span>{one.login}</span>
            <ActionBtn className="sp-icon-button" aria-label={say(STATUS_SUBMIT_STEP.remove(one.login))} off={stepLocked} onPress={() => ctx.act({ type: "remove-reviewer", login: one.login })}>
              <CloseIcon />
            </ActionBtn>
          </span>
        ))}
        {addingReviewer ? (
          <DoingPill words={addingReviewer} />
        ) : (
          <ActionBtn className="sp-chip sp-chip-add" off={addReviewerState.disabled} onPress={() => ctx.act({ type: "add-reviewer", ids })}>
            {say(STATUS_SUBMIT_STEP.add)}
          </ActionBtn>
        )}
      </div>
      <div className="sp-footer-buttons">
        <ActionBtn className="sp-btn" off={backLocked} onPress={onBack}>
          {say(STATUS_SUBMIT_STEP.back)}
        </ActionBtn>
        <DoBtn className="sp-btn sp-primary" doing={submitState.label ?? doingFor(ctx, "step")} disabled={submitState.disabled} onPress={onSubmit}>
          {say(STATUS_SUBMIT_STEP.submit)}
        </DoBtn>
      </div>
    </div>
  );
}
