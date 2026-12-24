import type { RuntimeExecutionError } from "../runtime/errors.js";
import { pauseError } from "./pause-reason.js";

export const SKILL_NOT_FOUND_PREFIX = "Скилл не найден:";

export function skillNotFoundError(input: {
  taskId: string;
  skill: string;
  providerId: string;
  root: string | null;
}): RuntimeExecutionError {
  const folders = "папки скиллов из .ai-factory.json, .claude/skills, .agents/skills, .codex/skills, .gemini/skills";
  return pauseError(
    input.taskId,
    "bb_skill_not_found",
    `${SKILL_NOT_FOUND_PREFIX} «${input.skill}». Искали среди скиллов провайдера «${input.providerId}», ` +
      `в рабочей папке ${input.root ? `«${input.root}» ` : ""}(${folders}), в домашней папке и в глобальном пакете ai-factory. ` +
      "Если папка скиллов — ссылка наружу, она должна вести внутрь общей папки из настройки плагина trustedAifDirs.",
  );
}
