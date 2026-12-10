import { STATUS_SUBMIT_STEP, statusOpenComments } from "../review-flow";
import { controlFor, entityBlocked, expandEntities } from "./command-state";
import { CloseIcon } from "./icons";
import { ActionBtn, DoBtn, doingFor, DoingPill, Face, type Ctx } from "./shared";
import type { StatusReviewer } from "./types";

export function SubmitStep({
  ids,
  reviewers,
  documents,
  openComments,
  ctx,
  onBack,
  onSubmit,
}: {
  ids: readonly string[];
  reviewers: readonly StatusReviewer[];
  documents: number;
  openComments: number;
  ctx: Ctx;
  onBack: () => void;
  onSubmit: () => void;
}) {
  const warning = statusOpenComments(openComments, documents, ctx.noun);
  const stepEntities = expandEntities(ids, ctx.groupMembers);
  const submitState = controlFor(ctx.operations, { kind: "submit", scope: "note", entities: stepEntities, targets: ["step"], offline: ctx.offline, readOnly: ctx.readOnly });
  const addReviewerState = controlFor(ctx.operations, { kind: "add-reviewer", scope: "note", entities: stepEntities, targets: ["reviewers"], offline: ctx.offline, readOnly: ctx.readOnly });
  const addingReviewer = addReviewerState.label ?? doingFor(ctx, "reviewers");
  const stepLocked = submitState.disabled || entityBlocked(ctx.operations, stepEntities, ctx.offline, ctx.readOnly);
  const backLocked = submitState.busy || addReviewerState.busy || entityBlocked(ctx.operations, stepEntities, false, false);
  return (
    <div className="sp-footer sp-step" data-testid="sp-footer">
      <div className="sp-step-title">{STATUS_SUBMIT_STEP.title(documents, ctx.noun)}</div>
      {warning ? <p className="sp-step-warning">{warning}</p> : null}
      <div className="sp-label">{STATUS_SUBMIT_STEP.reviewers}</div>
      <div className="sp-chips">
        {reviewers.map((one) => (
          <span key={one.login} className="sp-chip">
            <Face login={one.login} url={one.avatarUrl} />
            <span>{one.login}</span>
            <ActionBtn className="sp-icon-button" aria-label={STATUS_SUBMIT_STEP.remove(one.login)} off={stepLocked} onPress={() => ctx.act({ type: "remove-reviewer", login: one.login })}>
              <CloseIcon />
            </ActionBtn>
          </span>
        ))}
        {addingReviewer ? (
          <DoingPill words={addingReviewer} />
        ) : (
          <ActionBtn className="sp-chip sp-chip-add" off={addReviewerState.disabled} onPress={() => ctx.act({ type: "add-reviewer", ids })}>
            {STATUS_SUBMIT_STEP.add}
          </ActionBtn>
        )}
      </div>
      <div className="sp-footer-buttons">
        <ActionBtn className="sp-btn" off={backLocked} onPress={onBack}>
          {STATUS_SUBMIT_STEP.back}
        </ActionBtn>
        <DoBtn className="sp-btn sp-primary" doing={submitState.label ?? doingFor(ctx, "step")} disabled={submitState.disabled} onPress={onSubmit}>
          {STATUS_SUBMIT_STEP.submit}
        </DoBtn>
      </div>
    </div>
  );
}
