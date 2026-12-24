import { RuntimeExecutionError } from "../runtime/errors.js";
import { StageManualBlockError } from "../agent/stageErrorHandler.js";

const CODE = "bb_skill_not_found";
export const SKILL_NOT_FOUND_PREFIX = "Скилл не найден:";

// The core replaces the text of a runtime error with a generic phrase on its way to the coordinator and keeps
// only the code, so the full reason waits here. It is written into the task as soon as the stage fails.
const reasons = new Map<string, string>();

export function skillNotFoundError(input: {
  taskId: string;
  skill: string;
  providerId: string;
  root: string | null;
}): RuntimeExecutionError {
  const folders = "папки скиллов из .ai-factory.json, .claude/skills, .agents/skills, .codex/skills, .gemini/skills";
  const reason =
    `${SKILL_NOT_FOUND_PREFIX} «${input.skill}». Искали среди скиллов провайдера «${input.providerId}», ` +
    `в рабочей папке ${input.root ? `«${input.root}» ` : ""}(${folders}), в домашней папке и в глобальном пакете ai-factory. ` +
    "Если папка скиллов — ссылка наружу, она должна вести внутрь общей папки из настройки плагина trustedAifDirs.";
  reasons.set(input.taskId, reason);
  // `model_not_found` is a category of the core that is never retried automatically.
  return new RuntimeExecutionError(reason, undefined, "model_not_found", { adapterCode: CODE });
}

function hasCode(err: unknown): boolean {
  if (err instanceof RuntimeExecutionError) return err.adapterCode === CODE;
  return err instanceof Error && err.cause ? hasCode(err.cause) : false;
}

/** The same failure with its own reason, still paused until a manual retry; any other error is returned as is. */
export function withSkillNotFoundReason(taskId: string, err: unknown): unknown {
  const reason = reasons.get(taskId);
  reasons.delete(taskId);
  if (!reason || !hasCode(err)) return err;
  // A step inside a stage (a fix, a repeated check, a commit) runs after the files may have changed.
  const nested = err instanceof StageManualBlockError;
  return new StageManualBlockError(nested ? `${reason} В рабочей папке могут остаться незавершённые правки — проверьте её перед повтором.` : reason);
}
