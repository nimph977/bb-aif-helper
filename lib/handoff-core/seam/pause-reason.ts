import { RuntimeExecutionError } from "../runtime/errors.js";
import { StageManualBlockError } from "../agent/stageErrorHandler.js";

// The core replaces the text of a runtime error with a generic phrase on its way to the coordinator and keeps
// only the code, so the full reason waits here. It is written into the task as soon as the stage fails.
const reasons = new Map<string, { code: string; reason: string }>();

/** A runtime failure that pauses the task until a manual retry and keeps its own reason, see `withPauseReason`. */
export function pauseError(taskId: string, code: string, reason: string): RuntimeExecutionError {
  reasons.set(taskId, { code, reason });
  // `model_not_found` is a category of the core that is never retried automatically.
  return new RuntimeExecutionError(reason, undefined, "model_not_found", { adapterCode: code });
}

function hasCode(err: unknown, code: string): boolean {
  if (err instanceof RuntimeExecutionError) return err.adapterCode === code;
  return err instanceof Error && err.cause ? hasCode(err.cause, code) : false;
}

/** The same failure with its own reason, still paused until a manual retry; any other error is returned as is. */
export function withPauseReason(taskId: string, err: unknown): unknown {
  const pause = reasons.get(taskId);
  reasons.delete(taskId);
  if (!pause || !hasCode(err, pause.code)) return err;
  // A step inside a stage (a fix, a repeated check, a commit) runs after the files may have changed.
  const nested = err instanceof StageManualBlockError;
  return new StageManualBlockError(
    nested ? `${pause.reason} В рабочей папке могут остаться незавершённые правки — проверьте её перед повтором.` : pause.reason,
  );
}
