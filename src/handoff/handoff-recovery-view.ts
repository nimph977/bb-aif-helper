import { roleNames } from './handoff-settings.ts';
import type {
  DirtyFileEntry,
  HandoffBlockGateBlocker,
  HandoffBlockInfo,
  HandoffErrorCategory,
  HandoffGrillingStallKind,
  HandoffRecoveryFixKind,
  HandoffWorkerChip,
} from '../model.ts';

export type HandoffRecoveryAction =
  | {
      id: string;
      kind: 'retry_from_blocked';
      label: string;
      primary: boolean;
      destructive: false;
      requiresComment: boolean;
    }
  | {
      id: string;
      kind: 'recovery_fix';
      fixKind: HandoffRecoveryFixKind;
      label: string;
      primary: boolean;
      destructive: boolean;
      targetPaths: string[];
    }
  | {
      id: string;
      kind: 'send_to_rework';
      label: string;
      primary: boolean;
      destructive: false;
      requiresComment: boolean;
    }
  | {
      id: string;
      kind: 'switch_model';
      label: string;
      primary: boolean;
      destructive: false;
    }
  | {
      id: string;
      kind: 'stop_handoff';
      label: string;
      primary: false;
      destructive: false;
    };

export interface HandoffBlockGuidance {
  errorCategory: HandoffErrorCategory;
  title: string;
  summary: string;
  roleLabel: string;
  showCountdown: boolean;
  retryAfter: string | null;
  highlightRolePicker: boolean;
  expandRolePicker: boolean;
  showCommentInput: boolean;
  commentPlaceholder: string | null;
  dirtyFiles: DirtyFileEntry[];
  branch: { expected: string; actual: string | null } | null;
  hungCommand: string | null;
  gateBlockers: HandoffBlockGateBlocker[];
  actions: HandoffRecoveryAction[];
}

export interface HandoffGrillingGuidance {
  kind: HandoffGrillingStallKind;
  title: string;
  summary: string;
  primaryAction: 'finish_grilling';
  primaryLabel: string;
  secondaryLabel: string;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled error category: ${String(value)}`);
}

const STOP_ACTION: HandoffRecoveryAction = {
  id: 'stop_handoff',
  kind: 'stop_handoff',
  label: 'Остановить Handoff',
  primary: false,
  destructive: false,
};

function switchModelAction(label: string, primary = false): HandoffRecoveryAction {
  return {
    id: 'switch_model',
    kind: 'switch_model',
    label,
    primary,
    destructive: false,
  };
}

function retryAction(label: string, primary: boolean, requiresComment = false): HandoffRecoveryAction {
  return {
    id: 'retry_from_blocked',
    kind: 'retry_from_blocked',
    label,
    primary,
    destructive: false,
    requiresComment,
  };
}

function recoveryFixAction(
  fixKind: HandoffRecoveryFixKind,
  label: string,
  primary: boolean,
  destructive: boolean,
  targetPaths: string[],
): HandoffRecoveryAction {
  return {
    id: `fix_${fixKind}`,
    kind: 'recovery_fix',
    fixKind,
    label,
    primary,
    destructive,
    targetPaths,
  };
}

function reworkAction(label: string, primary: boolean): HandoffRecoveryAction {
  return {
    id: 'send_to_rework',
    kind: 'send_to_rework',
    label,
    primary,
    destructive: false,
    requiresComment: false,
  };
}

function localizeBranchIsolationReason(
  trimmed: string,
  category: HandoffErrorCategory,
  block: HandoffBlockInfo,
): string {
  if (
    category === 'dirty_worktree' ||
    trimmed.startsWith('Branch isolation failure (dirty_worktree)')
  ) {
    return 'В рабочем дереве обнаружены незакоммиченные изменения, мешающие изоляции ветки. Сохраните или откатите их перед продолжением.';
  }
  if (
    category === 'branch_drift' ||
    trimmed.startsWith('Branch isolation failure (branch_drift)')
  ) {
    if (block.branch) {
      const actualLabel = block.branch.actual ?? 'detached HEAD';
      return `Ожидалась ветка «${block.branch.expected}», текущая — «${actualLabel}».`;
    }
    return 'Текущая ветка Git не совпадает с рабочей веткой задачи. Восстановите ветку задачи и повторите шаг.';
  }
  if (
    category === 'branch_missing' ||
    trimmed.startsWith('Branch isolation failure (branch_missing)')
  ) {
    if (block.branch) {
      const actualLabel = block.branch.actual ?? 'detached HEAD';
      return `Ожидалась ветка «${block.branch.expected}», текущая — «${actualLabel}».`;
    }
    return 'Ожидаемая рабочая ветка задачи не найдена в репозитории. Восстановите ветку и повторите шаг.';
  }
  if (
    category === 'base_branch_unavailable' ||
    trimmed.startsWith('Branch isolation failure (base_branch_unavailable)')
  ) {
    return 'Базовая ветка недоступна в репозитории. Проверьте наличие базовой ветки и повторите шаг.';
  }
  if (
    category === 'base_update_failed' ||
    trimmed.startsWith('Branch isolation failure (base_update_failed)')
  ) {
    return 'Не удалось обновить базовую ветку перед стартом этапа. Проверьте состояние Git и повторите шаг.';
  }
  if (
    category === 'git_checkout_or_create_failed' ||
    trimmed.startsWith('Branch isolation failure (checkout_failed)') ||
    trimmed.startsWith('Branch isolation failure (git_checkout_or_create_failed)')
  ) {
    return 'Не удалось создать или переключить рабочую ветку Git. Проверьте состояние репозитория и повторите шаг.';
  }
  if (
    category === 'git_repo_invalid' ||
    trimmed.startsWith('Branch isolation failure (git_repo_invalid)')
  ) {
    return 'Рабочая папка не является корректным репозиторием Git или HEAD повреждён. Проверьте состояние Git и повторите шаг.';
  }
  return 'Нарушена изоляция рабочей ветки Git. Проверьте состояние репозитория и повторите шаг.';
}

export function localizeHandoffBlockedReason(
  reason: string,
  category: HandoffErrorCategory,
  block: HandoffBlockInfo,
): string {
  const trimmed = reason.trim();
  if (!trimmed) return reason;

  if (trimmed.startsWith('Verify remediation failed')) {
    return 'Автоисправление не устранило проблему. В рабочей папке могли остаться частичные правки — проверьте их перед повтором.';
  }
  if (trimmed.startsWith('Verification failed after remediation')) {
    return 'Повторная верификация после автоисправления не прошла. Проверьте изменения в рабочей папке перед повтором.';
  }
  if (trimmed.startsWith('Verify stage timed out')) {
    return 'Превышено время ожидания на этапе Verify. В рабочей папке могли остаться частичные правки — проверьте их перед повтором.';
  }
  if (trimmed.startsWith('Verify stage did not return a valid final aif-gate-result')) {
    return 'Верификатор завершился без итогового блока aif-gate-result. Проверьте лог проверки и повторите шаг.';
  }
  if (trimmed.startsWith('Verify stage returned a blocking gate result')) {
    if (trimmed.includes('Remediation limit')) {
      return 'Лимит попыток автоисправления исчерпан. Отправьте задачу на доработку кодеру или перезапустите проверку.';
    }
    return 'Верификация завершилась с блокирующими замечаниями. Отправьте задачу на доработку кодеру или перезапустите проверку.';
  }
  if (trimmed.startsWith('Coordinator pre-start runtime gate:')) {
    return 'Запуск отложен из-за лимита квоты выбранной модели. Дождитесь окна сброса или смените модель роли.';
  }
  if (trimmed.startsWith('Runtime usage limit reached')) {
    return 'Достигнут лимит использования модели. Задача продолжит работу после сброса квоты или смены модели.';
  }
  if (trimmed.startsWith('Runtime authentication failed')) {
    return 'Ошибка авторизации у провайдера модели. Проверьте подключение аккаунта или выберите другую модель.';
  }
  if (trimmed.startsWith('Runtime permissions blocked this task')) {
    return 'Выполнение остановлено ограничением прав доступа провайдера. Проверьте настройки разрешений или смените профиль.';
  }
  if (trimmed.startsWith('Runtime capability check failed')) {
    return 'Выбранный провайдер не поддерживает требуемый режим для этого этапа. Выберите другую модель.';
  }
  if (trimmed.startsWith('Configured model was not found')) {
    return 'Выбранная модель не найдена у провайдера. Укажите доступную модель для этой роли и повторите шаг.';
  }
  if (trimmed.startsWith('Request exceeded the model context limit')) {
    return 'Запрос превысил допустимый размер контекста модели. Смените модель или уточните область задачи.';
  }
  if (trimmed.startsWith('Request blocked by provider content policy')) {
    return 'Ответ заблокирован фильтром безопасности провайдера. Скорректируйте формулировку или смените модель.';
  }
  if (trimmed.startsWith('Runtime request timed out')) {
    return 'Время ожидания ответа от модели истекло. Повторите шаг или выберите другую модель.';
  }
  if (trimmed.startsWith('Runtime stream failed')) {
    return 'Поток ответа модели оборвался до завершения шага. Повторите шаг.';
  }
  if (
    trimmed.startsWith('Provider temporarily unavailable') ||
    trimmed.startsWith('Runtime request failed')
  ) {
    return 'Провайдер модели временно недоступен или вернул ошибку запроса. Повторите шаг.';
  }
  if (trimmed.startsWith('Watchdog: task stale in ')) {
    return 'Этап превысил допустимое время без ответа и исчерпал автоматические перезапуски. Проверьте состояние и повторите шаг.';
  }
  if (trimmed.startsWith('Auto-queue commit changed the task branch')) {
    return 'Во время автокоммита сменилась рабочая ветка. Восстановите ветку задачи и повторите.';
  }
  if (trimmed.startsWith('Auto-queue commit left uncommitted changes')) {
    return 'После автокоммита в рабочей папке остались незаписанные изменения. Проверьте файлы и повторите.';
  }
  if (
    trimmed.startsWith('Auto-queue commit runtime failed') ||
    trimmed.startsWith('Auto-queue commit did not create exactly one commit') ||
    trimmed.startsWith('Auto-queue commit failed:')
  ) {
    return 'Не удалось автоматически создать чистый коммит. Проверьте рабочую папку и повторите попытку.';
  }
  if (trimmed.startsWith('Branch isolation failure (')) {
    return localizeBranchIsolationReason(trimmed, category, block);
  }
  if (
    trimmed.includes('without producing a non-empty plan') ||
    trimmed.includes('No plan was generated')
  ) {
    return 'Планировщик завершился, но файл плана пуст или не был создан. Повторите планирование или смените модель.';
  }

  return reason;
}

function branchSummary(block: HandoffBlockInfo): string {
  if (!block.branch) {
    return localizeHandoffBlockedReason(block.blockedReason, block.errorCategory, block);
  }
  const actualLabel = block.branch.actual ?? 'detached HEAD';
  const head = `Ожидалась ветка «${block.branch.expected}», текущая — «${actualLabel}».`;
  if (block.blockedReason.trim().startsWith('Branch isolation failure (')) {
    return head;
  }
  const localized = localizeHandoffBlockedReason(block.blockedReason, block.errorCategory, block);
  return `${head} ${localized}`.trim();
}

export function handoffBlockGuidance(block: HandoffBlockInfo): HandoffBlockGuidance {
  const roleLabel = roleNames[block.failedRole];
  const localizedReason = localizeHandoffBlockedReason(
    block.blockedReason,
    block.errorCategory,
    block,
  );
  const localizedSummary = block.providerMessage
    ? `${localizedReason} Ответ BB: ${block.providerMessage}`
    : localizedReason;
  const base = {
    errorCategory: block.errorCategory,
    roleLabel,
    retryAfter: block.retryAfter,
    dirtyFiles: block.dirtyFiles,
    branch: block.branch,
    hungCommand: block.hungCommand,
    gateBlockers: block.gateBlockers,
  };

  switch (block.errorCategory) {
    case 'rate_limit':
      return {
        ...base,
        title: 'Достигнут лимит провайдера',
        summary: localizedSummary,
        showCountdown: block.retryAfter !== null,
        highlightRolePicker: true,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          retryAction('Повторить сейчас', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`)] : []),
          STOP_ACTION,
        ],
      };

    case 'timeout':
    case 'stream':
    case 'transport':
      return {
        ...base,
        title:
          block.errorCategory === 'timeout'
            ? 'Превышено время ожидания ответа модели'
            : block.errorCategory === 'stream'
              ? 'Обрыв потока выполнения'
              : 'Сетевой сбой транспорта провайдера',
        summary: localizedSummary,
        showCountdown: block.retryAfter !== null,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          retryAction('Повторить шаг', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'auth':
    case 'model_not_found':
      return {
        ...base,
        title:
          block.errorCategory === 'auth'
            ? 'Ошибка авторизации провайдера'
            : 'Выбранная модель недоступна',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: true,
        expandRolePicker: true,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`, true)] : []),
          retryAction('Повторить с прежней моделью', !block.canSwitchModel),
          STOP_ACTION,
        ],
      };

    case 'skill_not_found':
      return {
        ...base,
        title: 'Скилл не найден',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          retryAction('Повторить шаг', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'spawn_rejected':
      return {
        ...base,
        title: 'Провайдер отклонил запуск фонового треда',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: true,
        expandRolePicker: true,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`, true)] : []),
          retryAction('Повторить запуск', !block.canSwitchModel),
          STOP_ACTION,
        ],
      };

    case 'context_length':
      return {
        ...base,
        title: 'Превышен размер контекста модели',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: true,
        expandRolePicker: true,
        showCommentInput: true,
        commentPlaceholder: 'Уточните область задачи…',
        actions: [
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel}) и повторить`, true)] : []),
          retryAction('Повторить с комментарием', !block.canSwitchModel),
          STOP_ACTION,
        ],
      };

    case 'permission':
    case 'content_filter':
      return {
        ...base,
        title:
          block.errorCategory === 'permission'
            ? 'Операция заблокирована правами доступа'
            : 'Ответ заблокирован фильтром политики провайдера',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Пояснение (необязательно)',
        actions: [
          retryAction('Повторить с комментарием', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'dirty_worktree': {
      const targetPaths = block.dirtyFiles.map(file => file.path);
      return {
        ...base,
        title: 'В рабочем дереве есть незакоммиченные изменения',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          recoveryFixAction('commit_dirty', 'Закоммитить изменения через агента', true, false, targetPaths),
          recoveryFixAction('stash_dirty', 'Убрать в git stash', false, true, targetPaths),
          recoveryFixAction('discard_dirty', 'Откатить грязные файлы', false, true, targetPaths),
          retryAction('Разобрал вручную — продолжить', false),
          STOP_ACTION,
        ],
      };
    }

    case 'branch_drift':
    case 'branch_missing': {
      const restoreLabel = block.branch
        ? `Вернуть ветку «${block.branch.expected}» через агента`
        : 'Восстановить ветку через агента';
      return {
        ...base,
        title:
          block.errorCategory === 'branch_drift'
            ? 'Рабочая ветка сместилась'
            : 'Ожидаемая ветка задачи не найдена',
        summary: branchSummary(block),
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          recoveryFixAction('restore_branch', restoreLabel, true, false, []),
          retryAction('Вернул ветку вручную — продолжить', false),
          STOP_ACTION,
        ],
      };
    }

    case 'base_branch_unavailable':
    case 'base_update_failed':
    case 'git_checkout_or_create_failed':
    case 'git_repo_invalid':
      return {
        ...base,
        title: 'Состояние Git требует восстановления',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          recoveryFixAction('repair_git_head', 'Починить Git через агента', true, false, []),
          retryAction('Исправил вручную — повторить', false),
          STOP_ACTION,
        ],
      };

    case 'worker_stalled':
    case 'worker_deleted':
      return {
        ...base,
        title:
          block.errorCategory === 'worker_stalled'
            ? 'Фоновый воркер не отвечает'
            : 'Фоновый тред воркера был удалён',
        summary: block.hungCommand
          ? `${localizedSummary} Зависшая команда: ${block.hungCommand}`.trim()
          : localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: false,
        commentPlaceholder: null,
        actions: [
          retryAction('Повторить шаг', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'verify_blocking_gate':
      return {
        ...base,
        title: 'Верификация обнаружила блокирующие замечания',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Комментарий кодеру…',
        actions: [
          reworkAction('Отправить в доработку кодеру', true),
          retryAction('Перезапустить Verify', false),
          STOP_ACTION,
        ],
      };

    case 'verify_invalid_gate':
    case 'verify_remediation_failed':
      return {
        ...base,
        title:
          block.errorCategory === 'verify_invalid_gate'
            ? 'Верификатор не вернул валидный отчёт гейта'
            : 'Автоисправление на Verify завершилось с ошибкой',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Пояснение (необязательно)',
        actions: [
          retryAction('Проверить и перезапустить Verify', true),
          ...(block.canSwitchModel ? [switchModelAction('Сменить модель верификатора или фиксера')] : []),
          reworkAction('Отправить на доработку кодеру', false),
          STOP_ACTION,
        ],
      };

    case 'plan_missing_or_invalid':
      return {
        ...base,
        title: 'Файл плана не найден или некорректен',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Уточнение к плану…',
        actions: [
          retryAction('Повторить планирование', true),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`)] : []),
          STOP_ACTION,
        ],
      };

    case 'grilling_interrupted':
      return {
        ...base,
        title: 'Предварительное интервью прервано',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Ответ для интервью…',
        actions: [
          retryAction('Продолжить интервью', true),
          STOP_ACTION,
        ],
      };

    case 'unknown':
      return {
        ...base,
        title: 'Выполнение поставлено на паузу',
        summary: localizedSummary,
        showCountdown: false,
        highlightRolePicker: false,
        expandRolePicker: false,
        showCommentInput: true,
        commentPlaceholder: 'Пояснение (необязательно)',
        actions: [
          ...(block.canRetry ? [retryAction('Повторить шаг', true)] : []),
          ...(block.canSwitchModel ? [switchModelAction(`Сменить модель роли (${roleLabel})`, !block.canRetry)] : []),
          STOP_ACTION,
        ],
      };

    default: {
      const _exhaustive: never = block.errorCategory;
      return assertNever(_exhaustive);
    }
  }
}

export function handoffGrillingGuidance(
  kind: HandoffGrillingStallKind | null,
): HandoffGrillingGuidance | null {
  if (kind === null) return null;

  switch (kind) {
    case 'missing_brief_or_question':
      return {
        kind,
        title: 'Интервью остановилось без вопроса и итога',
        summary: 'Исследователь завершил ход без вопроса пользователю и без итогового блока handoff-brief.',
        primaryAction: 'finish_grilling',
        primaryLabel: 'Завершить интервью и собрать план',
        secondaryLabel: 'Продолжить интервью',
      };
    case 'invalid_brief_json':
      return {
        kind,
        title: 'Итог интервью содержит некорректный JSON',
        summary: 'Блок handoff-brief не прошёл проверку структуры. Завершите интервью, чтобы пересобрать бриф.',
        primaryAction: 'finish_grilling',
        primaryLabel: 'Завершить интервью и собрать план',
        secondaryLabel: 'Продолжить интервью',
      };
    default: {
      const _exhaustive: never = kind;
      return assertNever(_exhaustive);
    }
  }
}

/**
 * Group chronologically ordered worker chips into sequential columns where
 * concurrent sibling sessions (same `parentThreadId` and overlapping time
 * intervals, explicit `parallelGroup`, or simultaneously active) are stacked
 * vertically inside a single column.
 */
export function groupWorkerChipsIntoColumns(
  chips: readonly HandoffWorkerChip[],
): HandoffWorkerChip[][] {
  const columns: {
    parentKey: string;
    groupKey: string | null;
    maxEnd: number;
    items: HandoffWorkerChip[];
  }[] = [];

  for (const chip of chips) {
    const parentKey = chip.parentThreadId ?? '';
    const groupKey = chip.parallelGroup ?? null;
    const isActive = chip.state === 'reserved' || chip.state === 'sent';
    const start = typeof chip.startedAt === 'number' && Number.isFinite(chip.startedAt)
      ? chip.startedAt
      : null;
    const end = typeof chip.endedAt === 'number' && Number.isFinite(chip.endedAt)
      ? chip.endedAt
      : (isActive ? Number.POSITIVE_INFINITY : null);
    const prev = columns.at(-1);

    let joinPrev = false;
    if (prev && prev.parentKey === parentKey) {
      if (groupKey && prev.groupKey === groupKey) {
        joinPrev = true;
      } else if (start !== null && Number.isFinite(prev.maxEnd) && start < prev.maxEnd) {
        joinPrev = true;
      } else if (prev.maxEnd === Number.POSITIVE_INFINITY && isActive) {
        joinPrev = true;
      }
    }

    if (joinPrev && prev) {
      prev.items.push(chip);
      if (end !== null && end > prev.maxEnd) {
        prev.maxEnd = end;
      }
    } else {
      columns.push({
        parentKey,
        groupKey,
        maxEnd: end ?? (start ?? Number.NEGATIVE_INFINITY),
        items: [chip],
      });
    }
  }

  return columns.map(col => col.items);
}
