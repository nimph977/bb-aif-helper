import type Database from 'better-sqlite3';
import type { DelegationChoice, DelegationRole, DelegationState } from './delegation.ts';
import {
  DEFAULT_PROJECT_GIT,
  parseStoredProfile,
  resolveRoleForStage,
  type HandoffProfile,
  type HandoffRoleKey,
  type HandoffSettings,
  type ProjectGit,
} from './handoff-settings.ts';
import {
  cleanRpcObject,
  type AifHandoffCoreStatus,
  type DirtyFileEntry,
  type HandoffBlockGateBlocker,
  type HandoffBlockInfo,
  type HandoffErrorCategory,
  type HandoffFailedStage,
  type HandoffLinkedRunView,
  type HandoffManualReviewInfo,
  type HandoffPermittedAction,
  type HandoffRecoveryFixKind,
  type HandoffRecoveryFixView,
  type HandoffRunView,
  type HandoffUiStatus,
  type HandoffWorkerChip,
  type SidebarThreadStatusBadge,
} from '../model.ts';
import { executeSubagentQuery } from '../../lib/handoff-core/agent/subagentQuery.ts';
import { normalizeMarkdownFence } from '../../lib/handoff-core/agent/subagents/planChecker.ts';
import {
  clearTaskActiveRuntimeSelection,
  clearTaskRuntimeLimitSnapshot,
  findTaskById,
  persistTaskPlanForTask,
  type HydratedTaskRow,
} from '../../lib/handoff-core/data/index.ts';
import { createRuntimeWorkflowSpec } from '../../lib/handoff-core/runtime/workflowSpec.ts';
import { normalizeBindingRootKey, type PathFlavor } from '../../lib/handoff-core/seam/bindings.ts';
import { listCallsForTask, type HandoffBlockInfo as RuntimeCallBlockInfo, type RuntimeCallRecord } from '../../lib/handoff-core/seam/call-journal.ts';
import { assertCurrentBranch, getGitStatus } from '../../lib/handoff-core/seam/host-git.ts';
import { getProjectConfigRefusal } from '../../lib/handoff-core/seam/host-config.ts';
import type { HwaProjectConfig, HwaResult } from '../../lib/handoff-core/seam/host-contract.ts';
import { SKILL_NOT_FOUND_PREFIX } from '../../lib/handoff-core/seam/skill-not-found.ts';
import { AIF_CONFIG_REFUSED } from '../../lib/handoff-core/seam/trusted-aif-dir.ts';
import type { HandoffThreadBridgeView } from '../../lib/handoff-core/seam/thread-bridge.ts';
import { looksLikeFullPlanUpdate } from '../../lib/handoff-core/shared/attachments.ts';
import { redactProviderText } from '../../lib/handoff-core/shared/runtimeLimitUtils.ts';
import { resolveTaskPermissions } from '../../lib/handoff-core/shared/stateMachine.ts';

export const ACTIVE_PIPELINE_STATUSES = [
  'backlog',
  'planning',
  'improve',
  'plan_ready',
  'implementing',
  'verify',
  'review',
  'blocked_external',
  'done',
] as const;

export const DELEGATION_TO_HANDOFF_ROLE: Partial<Record<DelegationRole, HandoffRoleKey>> = {
  implement: 'coder',
  verify: 'verifier',
  review: 'reviewer',
  research: 'exploreModel',
};

export interface RecoveryFixRow {
  id: string;
  task_id: string;
  parent_thread_id: string;
  fix_kind: HandoffRecoveryFixKind;
  target_paths_json: string;
  child_thread_id: string | null;
  state: 'running' | 'stopping' | 'completed' | 'failed' | 'cancelled';
  error_text: string | null;
  created_at: string;
  updated_at: string;
}

export type PendingDelegationPayload = Partial<Record<DelegationRole, DelegationChoice>>;

function detectFlavor(rawPath: string): PathFlavor {
  return /^[A-Za-z]:([\\/]|$)/.test(rawPath) || /^(\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/.test(rawPath)
    ? 'win32'
    : 'posix';
}

export function canonicalCheckoutKey(rawPath: string): string {
  return normalizeBindingRootKey(rawPath, detectFlavor(rawPath));
}

function ensureColumnExists(
  db: Database.Database,
  tableName: string,
  columnName: string,
  columnDefinition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  if (!columns.some(col => col.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
  }
}

/** Create server-side Handoff profile, sync, recovery-fix, and revision tables if absent. */
export function ensureHandoffServerTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aifh_profiles (
      scope TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      profile_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope, scope_key)
    );
    CREATE TABLE IF NOT EXISTS aifh_pending_delegation_sync (
      host_id TEXT NOT NULL,
      root_key TEXT NOT NULL,
      root_path TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (host_id, root_key)
    );
    CREATE TABLE IF NOT EXISTS aif_chat_check_history (
      thread_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      root_key TEXT NOT NULL,
      target_key TEXT NOT NULL,
      gate TEXT NOT NULL,
      seq INTEGER NOT NULL,
      record_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, host_id, root_key, target_key, gate)
    );
    CREATE INDEX IF NOT EXISTS idx_aif_chat_check_history_lookup
      ON aif_chat_check_history (thread_id, host_id, root_key);
    CREATE TABLE IF NOT EXISTS aifh_recovery_early_outcomes (
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      error_text TEXT,
      PRIMARY KEY (parent_thread_id, child_thread_id)
    );
    CREATE TABLE IF NOT EXISTS aifh_recovery_fixes (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      parent_thread_id TEXT NOT NULL,
      fix_kind TEXT NOT NULL,
      target_paths_json TEXT NOT NULL,
      child_thread_id TEXT,
      state TEXT NOT NULL,
      error_text TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aifh_recovery_fixes_task
      ON aifh_recovery_fixes (task_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_aifh_recovery_fixes_child
      ON aifh_recovery_fixes (child_thread_id, state);
    CREATE TABLE IF NOT EXISTS aifh_task_revisions (
      task_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0,
      state_sig TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS aifh_manual_review_timers (
      task_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      auto_rounds_used INTEGER NOT NULL DEFAULT 0,
      scheduled_for TEXT,
      cancelled_for_updated_at TEXT,
      review_entered_at TEXT,
      delay_minutes INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS aif_active_plan_workers (
      worker_thread_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      origin_thread_id TEXT,
      host_id TEXT NOT NULL,
      root_key TEXT NOT NULL,
      plan_path TEXT NOT NULL,
      worker_title TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aif_active_plan_workers_scope
      ON aif_active_plan_workers (host_id, root_key, plan_path);
    CREATE INDEX IF NOT EXISTS idx_aif_active_plan_workers_parent
      ON aif_active_plan_workers (parent_thread_id);
    CREATE INDEX IF NOT EXISTS idx_aifh_manual_review_timers_due
      ON aifh_manual_review_timers (scheduled_for);
    CREATE TABLE IF NOT EXISTS aifh_thread_links (
      handoff_thread_id TEXT PRIMARY KEY,
      origin_thread_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      plan_path TEXT NOT NULL,
      plan_title TEXT NOT NULL,
      verify_only INTEGER NOT NULL DEFAULT 0,
      imported_at TEXT,
      imported_task_updated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aifh_thread_links_origin
      ON aifh_thread_links (origin_thread_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_aifh_thread_links_task
      ON aifh_thread_links (task_id);
  `);
  ensureColumnExists(db, 'aif_active_plan_workers', 'origin_thread_id', 'TEXT');
  ensureColumnExists(db, 'aifh_manual_review_timers', 'review_entered_at', 'TEXT');
  ensureColumnExists(db, 'aifh_manual_review_timers', 'delay_minutes', 'INTEGER');
}

export interface HandoffThreadLinkRow {
  handoff_thread_id: string;
  origin_thread_id: string;
  task_id: string;
  plan_path: string;
  plan_title: string;
  verify_only: number;
  imported_at: string | null;
  imported_task_updated_at: string | null;
  created_at: string;
  updated_at: string;
}

export function recordHandoffThreadLink(
  db: Database.Database,
  input: {
    handoffThreadId: string;
    originThreadId: string;
    taskId: string;
    planPath: string;
    planTitle: string;
    verifyOnly?: boolean;
  },
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO aifh_thread_links (
       handoff_thread_id, origin_thread_id, task_id, plan_path, plan_title, verify_only,
       imported_at, imported_task_updated_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
     ON CONFLICT(handoff_thread_id) DO UPDATE SET
       origin_thread_id = excluded.origin_thread_id,
       task_id = excluded.task_id,
       plan_path = excluded.plan_path,
       plan_title = excluded.plan_title,
       verify_only = excluded.verify_only,
       updated_at = excluded.updated_at`,
  ).run(
    input.handoffThreadId,
    input.originThreadId,
    input.taskId,
    input.planPath,
    input.planTitle,
    input.verifyOnly ? 1 : 0,
    now,
    now,
  );
}

export function getOriginThreadIdForHandoff(db: Database.Database, handoffThreadId: string): string | null {
  try {
    const row = db
      .prepare('SELECT origin_thread_id FROM aifh_thread_links WHERE handoff_thread_id = ? LIMIT 1')
      .get(handoffThreadId) as { origin_thread_id: string } | undefined;
    return row?.origin_thread_id ?? null;
  } catch {
    return null;
  }
}

export function getOriginThreadIdForTask(db: Database.Database, taskId: string): string | null {
  try {
    const row = db
      .prepare('SELECT origin_thread_id FROM aifh_thread_links WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(taskId) as { origin_thread_id: string } | undefined;
    return row?.origin_thread_id ?? null;
  } catch {
    return null;
  }
}

export function getLatestLinkedHandoffRowForOrigin(
  db: Database.Database,
  originThreadId: string,
): HandoffThreadLinkRow | null {
  try {
    const row = db
      .prepare('SELECT * FROM aifh_thread_links WHERE origin_thread_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(originThreadId) as HandoffThreadLinkRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export function getHandoffThreadLink(
  db: Database.Database,
  handoffThreadId: string,
): HandoffThreadLinkRow | null {
  try {
    const row = db
      .prepare('SELECT * FROM aifh_thread_links WHERE handoff_thread_id = ? LIMIT 1')
      .get(handoffThreadId) as HandoffThreadLinkRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

export function markHandoffLinkImported(
  db: Database.Database,
  handoffThreadId: string,
  taskUpdatedAt: string | null,
): string {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE aifh_thread_links
     SET imported_at = ?, imported_task_updated_at = ?, updated_at = ?
     WHERE handoff_thread_id = ?`,
  ).run(now, taskUpdatedAt, now, handoffThreadId);
  return now;
}

const LINKED_STATUS_RU: Record<HandoffUiStatus, string> = {
  grilling: 'Исследование',
  backlog: 'Запуск',
  planning: 'Планирование',
  improve: 'Улучшение плана',
  plan_ready: 'План готов',
  implementing: 'Код',
  verify: 'Проверка',
  review: 'Ревью',
  done: 'Готово',
  verified: 'Подтверждено',
  blocked_external: 'Пауза',
  stopped: 'Остановлен',
};

export function buildHandoffLinkedRunView(
  _db: Database.Database,
  linkRow: HandoffThreadLinkRow,
  handoffBridgeView?: Pick<HandoffThreadBridgeView, 'mode' | 'errorText'> | null,
  livePlanText?: string | null,
): HandoffLinkedRunView | null {
  const task = findTaskById(linkRow.task_id);
  if (!task) return null;
  const stopping = handoffBridgeView?.mode === 'stopping';
  const uiStatus: HandoffUiStatus = handoffBridgeView?.mode === 'stopped' ? 'stopped' : task.status;
  const checklistProgress = countPlanChecklist(livePlanText ?? task.plan);
  const manualReviewRequired = uiStatus === 'review' && Boolean(task.manualReviewRequired);
  const blockingCount = task.autoReviewState?.findings?.length ?? 0;
  const commitStatus = task.autoQueueCommitStatus ?? null;
  const commitInProgress =
    uiStatus === 'done' && (commitStatus === 'pending' || commitStatus === 'running');
  const commitFailed = uiStatus === 'done' && commitStatus === 'failed';
  const paused = Boolean(task.paused) && uiStatus !== 'verified' && uiStatus !== 'stopped';
  const modeError = handoffBridgeView?.mode === 'error' ? (handoffBridgeView.errorText ?? 'Ошибка Handoff') : null;
  const needsAttention =
    uiStatus === 'blocked_external' ||
    manualReviewRequired ||
    (uiStatus === 'plan_ready' && !task.autoMode) ||
    (uiStatus === 'done' && !commitInProgress) ||
    commitFailed ||
    paused ||
    Boolean(modeError);

  let attentionReason: string | null = null;
  if (modeError) {
    attentionReason = 'Ошибка запуска · нужно решение';
  } else if (commitFailed) {
    attentionReason = 'Ошибка коммита · нужно решение';
  } else if (uiStatus === 'blocked_external') {
    attentionReason = 'Пауза · нужно решение';
  } else if (paused) {
    attentionReason = 'Цикл на паузе';
  } else if (manualReviewRequired) {
    attentionReason = blockingCount > 0
      ? `Ручное ревью · ${blockingCount} замеч.`
      : 'Ручное ревью · нужно решение';
  } else if (uiStatus === 'plan_ready' && !task.autoMode) {
    attentionReason = 'План готов к подтверждению';
  } else if (uiStatus === 'done' && !commitInProgress) {
    attentionReason = 'Ожидает подтверждения результата';
  }

  const canImportSummary =
    uiStatus === 'done' ||
    uiStatus === 'verified' ||
    manualReviewRequired ||
    uiStatus === 'blocked_external';

  const importedAt =
    linkRow.imported_at && linkRow.imported_task_updated_at === task.updatedAt
      ? linkRow.imported_at
      : null;

  return cleanRpcObject({
    originThreadId: linkRow.origin_thread_id,
    handoffThreadId: linkRow.handoff_thread_id,
    taskId: task.id,
    planPath: linkRow.plan_path,
    planTitle: linkRow.plan_title,
    verifyOnly: linkRow.verify_only === 1,
    status: uiStatus,
    stopping,
    branchName: task.branchName ?? null,
    checklistProgress,
    reviewIterationCount: task.reviewIterationCount ?? 0,
    maxReviewIterations: Math.max(1, task.maxReviewIterations ?? 3),
    needsAttention,
    attentionReason,
    blockingCount,
    summary: task.implementationLog ?? null,
    importedAt,
    canImportSummary,
    updatedAt: task.updatedAt,
    paused,
    commitStatus,
    modeError,
  });
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function formatLinkedHandoffAgentContext(link: HandoffLinkedRunView): string {
  const stageLabel = LINKED_STATUS_RU[link.status] ?? link.status;
  const progress = link.checklistProgress
    ? `${link.checklistProgress.completed}/${link.checklistProgress.total}`
    : null;
  const lines = [
    '<aif-linked-handoff>',
    `From this chat, a Handoff cycle was launched in @thread:${link.handoffThreadId} for plan "${link.planTitle}" (${link.planPath}).`,
    `Current Handoff status: ${stageLabel} (${link.status})${progress ? `, checklist ${progress}` : ''}${link.branchName ? `, branch \`${link.branchName}\`` : ''}.`,
  ];
  if (link.attentionReason) {
    lines.push(`Attention required: ${link.attentionReason}.`);
  }
  if ((link.status === 'done' || link.status === 'verified') && link.summary) {
    lines.push('Latest Handoff summary:');
    lines.push(truncateText(link.summary, 1_200));
  }
  lines.push(
    'Treat this as current background state: do not re-implement already completed plan tasks unless the user asks for changes. If the user asks for fresh details, you can read the plan file or call `aif_chat_status`.',
    '</aif-linked-handoff>',
  );
  return lines.join('\n');
}

export function buildImportedSummaryMessage(link: HandoffLinkedRunView): { visible: string; agentNote: string } {
  const stageLabel = LINKED_STATUS_RU[link.status] ?? link.status;
  const headerBits = [
    `Статус: **${stageLabel}**`,
    link.checklistProgress ? `План: \`${link.checklistProgress.completed}/${link.checklistProgress.total}\`` : null,
    link.branchName ? `Ветка: \`${link.branchName}\`` : null,
  ].filter(Boolean);

  const bodyLines = [
    `Итог Handoff по плану **«${link.planTitle}»** (\`${link.planPath}\`) из @thread:${link.handoffThreadId}:`,
    '',
    headerBits.join(' · '),
  ];

  if (link.attentionReason) {
    bodyLines.push('', `Требует внимания: ${link.attentionReason}.`);
  }

  if (link.summary?.trim()) {
    bodyLines.push('', truncateText(link.summary, 6_000));
  }

  const agentNote = [
    `Пользователь перенёс итог Handoff из @thread:${link.handoffThreadId} по плану ${link.planPath} (статус: ${link.status}).`,
    'Прими этот результат как актуальное состояние проекта в этом чате, коротко подтверди, что всё учёл, и предложи логичный следующий шаг без повторного выполнения уже сделанных задач.',
  ].join(' ');

  return {
    visible: bodyLines.join('\n'),
    agentNote,
  };
}

interface ManualReviewTimerRow {
  task_id: string;
  parent_thread_id: string;
  auto_rounds_used: number;
  scheduled_for: string | null;
  cancelled_for_updated_at: string | null;
  review_entered_at: string | null;
  delay_minutes: number | null;
  updated_at: string;
}

export interface ManualReviewTimerState {
  autoReworkAt: string | null;
  autoReworkRoundsUsed: number;
  autoReworkMaxRounds: number;
  autoReworkCancelled: boolean;
}

const LIVE_CHECKOUT_CALL_STATES = "'prepared', 'dispatch_unknown', 'running', 'stop_pending', 'uncertain'";

function hasLiveCallForTask(db: Database.Database, taskId: string, hasCalls: boolean): boolean {
  if (!hasCalls) return false;
  const hit = db
    .prepare(
      'SELECT 1 AS hit FROM aifh_runtime_calls WHERE task_id = ? AND state IN ('
        + LIVE_CHECKOUT_CALL_STATES
        + ') LIMIT 1',
    )
    .get(taskId) as { hit: number } | undefined;
  return Boolean(hit);
}

function hasLiveRecoveryForTask(db: Database.Database, taskId: string, hasRecovery: boolean): boolean {
  if (!hasRecovery) return false;
  const hit = db
    .prepare("SELECT 1 AS hit FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') LIMIT 1")
    .get(taskId) as { hit: number } | undefined;
  return Boolean(hit);
}

export function isTaskEligibleForManualReviewAutoRework(
  db: Database.Database,
  task: HydratedTaskRow | null | undefined,
  parentThreadId: string,
  bridgeMode: string,
): boolean {
  if (
    !task ||
    task.status !== 'review' ||
    !task.manualReviewRequired ||
    task.paused ||
    task.executionOwner !== 'human' ||
    bridgeMode !== 'active'
  ) {
    return false;
  }
  if (!tableExists(db, 'aifh_thread_bridge_state')) return false;
  const bridgeRow = db
    .prepare('SELECT state, stop_requested FROM aifh_thread_bridge_state WHERE parent_thread_id = ?')
    .get(parentThreadId) as { state: string; stop_requested: number } | undefined;
  if (!bridgeRow || bridgeRow.state !== 'active' || bridgeRow.stop_requested === 1) {
    return false;
  }
  if (tableExists(db, 'aifh_thread_intake')) {
    const intakeRow = db
      .prepare('SELECT state, stop_requested FROM aifh_thread_intake WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(task.id) as { state: string; stop_requested: number } | undefined;
    if (intakeRow && (intakeRow.state === 'stopped' || intakeRow.stop_requested === 1)) {
      return false;
    }
  }
  if (hasLiveCallForTask(db, task.id, tableExists(db, 'aifh_runtime_calls'))) {
    return false;
  }
  if (hasLiveRecoveryForTask(db, task.id, tableExists(db, 'aifh_recovery_fixes'))) {
    return false;
  }
  return true;
}

export function syncManualReviewAutoReworkTimer(
  db: Database.Database,
  input: {
    taskId: string;
    parentThreadId: string;
    taskUpdatedAt: string;
    delayMinutes: number;
    maxRounds: number;
    eligible: boolean;
    nowMs?: number;
  },
): ManualReviewTimerState {
  ensureHandoffServerTables(db);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const existing = db
    .prepare('SELECT * FROM aifh_manual_review_timers WHERE task_id = ?')
    .get(input.taskId) as ManualReviewTimerRow | undefined;

  const roundsUsed = existing?.auto_rounds_used ?? 0;
  const maxRounds = Math.max(1, input.maxRounds);
  const cancelledForCurrent = Boolean(
    existing?.cancelled_for_updated_at && existing.cancelled_for_updated_at === input.taskUpdatedAt,
  );

  if (!input.eligible || input.delayMinutes <= 0 || roundsUsed >= maxRounds || cancelledForCurrent) {
    if (existing?.scheduled_for || existing?.review_entered_at || existing?.delay_minutes !== null) {
      db.prepare(
        'UPDATE aifh_manual_review_timers SET scheduled_for = NULL, review_entered_at = NULL, delay_minutes = NULL, updated_at = ? WHERE task_id = ?',
      ).run(nowIso, input.taskId);
    }
    return {
      autoReworkAt: null,
      autoReworkRoundsUsed: roundsUsed,
      autoReworkMaxRounds: maxRounds,
      autoReworkCancelled: cancelledForCurrent,
    };
  }

  let scheduledFor = existing?.scheduled_for ?? null;
  const isNewReviewCycle = !scheduledFor || existing?.review_entered_at !== input.taskUpdatedAt;
  const delayChanged = existing?.delay_minutes !== input.delayMinutes;

  if (isNewReviewCycle || delayChanged) {
    let baseMs = nowMs;
    if (
      !isNewReviewCycle &&
      delayChanged &&
      scheduledFor &&
      typeof existing?.delay_minutes === 'number' &&
      existing.delay_minutes > 0
    ) {
      const derivedStartMs = Date.parse(scheduledFor) - existing.delay_minutes * 60_000;
      if (Number.isFinite(derivedStartMs)) {
        baseMs = derivedStartMs;
      }
    }
    scheduledFor = new Date(baseMs + input.delayMinutes * 60_000).toISOString();
    db.prepare(`
      INSERT INTO aifh_manual_review_timers (
        task_id, parent_thread_id, auto_rounds_used, scheduled_for, cancelled_for_updated_at, review_entered_at, delay_minutes, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        parent_thread_id = excluded.parent_thread_id,
        scheduled_for = excluded.scheduled_for,
        review_entered_at = excluded.review_entered_at,
        delay_minutes = excluded.delay_minutes,
        updated_at = excluded.updated_at
    `).run(
      input.taskId,
      input.parentThreadId,
      roundsUsed,
      scheduledFor,
      existing?.cancelled_for_updated_at ?? null,
      input.taskUpdatedAt,
      input.delayMinutes,
      nowIso,
    );
  }

  return {
    autoReworkAt: scheduledFor,
    autoReworkRoundsUsed: roundsUsed,
    autoReworkMaxRounds: maxRounds,
    autoReworkCancelled: false,
  };
}

export function cancelManualReviewAutoReworkTimer(
  db: Database.Database,
  taskId: string,
  parentThreadId: string,
  taskUpdatedAt: string,
  nowIso = new Date().toISOString(),
): void {
  ensureHandoffServerTables(db);
  db.prepare(`
    INSERT INTO aifh_manual_review_timers (
      task_id, parent_thread_id, auto_rounds_used, scheduled_for, cancelled_for_updated_at, review_entered_at, delay_minutes, updated_at
    )
    VALUES (?, ?, 0, NULL, ?, NULL, NULL, ?)
    ON CONFLICT(task_id) DO UPDATE SET
      scheduled_for = NULL,
      cancelled_for_updated_at = excluded.cancelled_for_updated_at,
      review_entered_at = NULL,
      delay_minutes = NULL,
      updated_at = excluded.updated_at
  `).run(taskId, parentThreadId, taskUpdatedAt, nowIso);
}

export function clearManualReviewAutoReworkSchedule(
  db: Database.Database,
  taskId: string,
  nowIso = new Date().toISOString(),
): void {
  ensureHandoffServerTables(db);
  db.prepare(
    'UPDATE aifh_manual_review_timers SET scheduled_for = NULL, review_entered_at = NULL, delay_minutes = NULL, updated_at = ? WHERE task_id = ?',
  ).run(nowIso, taskId);
}

export function listManualReviewWaitingTasks(
  db: Database.Database,
): Array<{ taskId: string; updatedAt: string }> {
  if (!tableExists(db, 'tasks')) return [];
  const rows = db
    .prepare(
      "SELECT id, updated_at FROM tasks WHERE status = 'review' AND manual_review_required = 1 AND paused = 0 ORDER BY updated_at ASC LIMIT 50",
    )
    .all() as Array<{ id: string; updated_at: string }>;
  return rows.map(r => ({ taskId: r.id, updatedAt: r.updated_at }));
}

export function listDueManualReviewAutoReworks(
  db: Database.Database,
  nowIso = new Date().toISOString(),
): Array<{ taskId: string; parentThreadId: string; autoRoundsUsed: number }> {
  ensureHandoffServerTables(db);
  const rows = db
    .prepare(
      'SELECT task_id, parent_thread_id, auto_rounds_used FROM aifh_manual_review_timers WHERE scheduled_for IS NOT NULL AND scheduled_for <= ? ORDER BY scheduled_for ASC LIMIT 20',
    )
    .all(nowIso) as Array<{ task_id: string; parent_thread_id: string; auto_rounds_used: number }>;
  return rows.map(r => ({
    taskId: r.task_id,
    parentThreadId: r.parent_thread_id,
    autoRoundsUsed: r.auto_rounds_used,
  }));
}

export function claimManualReviewAutoRework(
  db: Database.Database,
  taskId: string,
  maxRounds: number,
  nowIso = new Date().toISOString(),
): boolean {
  ensureHandoffServerTables(db);
  const res = db
    .prepare(
      'UPDATE aifh_manual_review_timers SET scheduled_for = NULL, auto_rounds_used = auto_rounds_used + 1, updated_at = ? WHERE task_id = ? AND scheduled_for IS NOT NULL AND scheduled_for <= ? AND auto_rounds_used < ?',
    )
    .run(nowIso, taskId, nowIso, Math.max(1, maxRounds));
  return res.changes > 0;
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/**
 * Read a stored Handoff profile from `aifh_profiles`, falling back to legacy `handoff_profiles`
 * when no row exists in `aifh_profiles` yet.
 */
export function readStoredProfile(
  db: Database.Database,
  scope: 'global' | 'project' | 'task',
  scopeKeys: readonly string[],
): HandoffProfile {
  ensureHandoffServerTables(db);
  for (const key of scopeKeys) {
    const row = db
      .prepare('SELECT profile_json FROM aifh_profiles WHERE scope = ? AND scope_key = ?')
      .get(scope, key) as { profile_json: string } | undefined;
    if (row) {
      try {
        return parseStoredProfile(JSON.parse(row.profile_json));
      } catch {
        return {};
      }
    }
  }

  if (scope !== 'task' && tableExists(db, 'handoff_profiles')) {
    for (const key of scopeKeys) {
      const legacy = db
        .prepare('SELECT value FROM handoff_profiles WHERE scope = ? AND owner = ?')
        .get(scope, key) as { value: string } | undefined;
      if (legacy) {
        try {
          return parseStoredProfile(JSON.parse(legacy.value));
        } catch {
          return {};
        }
      }
    }
  }

  return {};
}

export function writeStoredProfile(
  db: Database.Database,
  scope: 'global' | 'project' | 'task',
  scopeKey: string,
  profile: HandoffProfile,
  nowIso = new Date().toISOString(),
): void {
  ensureHandoffServerTables(db);
  const cleaned = cleanRpcObject(profile);
  db.prepare(`
    INSERT INTO aifh_profiles (scope, scope_key, profile_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(scope, scope_key) DO UPDATE SET
      profile_json = excluded.profile_json,
      updated_at = excluded.updated_at
  `).run(scope, scopeKey, JSON.stringify(cleaned), nowIso);
}

/** Delete a pre-task profile once promoted to a concrete task id. */
export function promotePreTaskProfile(
  db: Database.Database,
  preTaskKey: string,
  taskId: string,
): HandoffProfile {
  const existingTask = db
    .prepare('SELECT profile_json FROM aifh_profiles WHERE scope = ? AND scope_key = ?')
    .get('task', taskId) as { profile_json: string } | undefined;
  if (existingTask) {
    try {
      return parseStoredProfile(JSON.parse(existingTask.profile_json));
    } catch {
      return {};
    }
  }
  const preTaskRow = db
    .prepare('SELECT profile_json FROM aifh_profiles WHERE scope = ? AND scope_key = ?')
    .get('task', preTaskKey) as { profile_json: string } | undefined;
  if (!preTaskRow) return {};
  const parsed = (() => {
    try {
      return parseStoredProfile(JSON.parse(preTaskRow.profile_json));
    } catch {
      return {};
    }
  })();
  writeStoredProfile(db, 'task', taskId, parsed);
  db.prepare('DELETE FROM aifh_profiles WHERE scope = ? AND scope_key = ?').run('task', preTaskKey);
  return parsed;
}

/**
 * Strip modified role keys from `task.roleOverrides` on paused tasks (and pre-task grilling threads)
 * of the given BB project so a project-level / delegation role update immediately takes effect on resume.
 */
export function clearPausedTaskRoleOverridesForProject(
  db: Database.Database,
  bbProjectId: string,
  roleKeys: readonly HandoffRoleKey[],
): string[] {
  if (roleKeys.length === 0) return [];
  ensureHandoffServerTables(db);
  const touchedThreadIds = new Set<string>();

  const taskRows = db.prepare(`
    SELECT t.id AS task_id, i.parent_thread_id AS parent_thread_id
    FROM tasks t
    JOIN aifh_project_bindings b ON b.project_id = t.project_id
    LEFT JOIN aifh_thread_intake i ON i.task_id = t.id
    WHERE (b.bb_project_id = ? OR b.project_id = ?)
      AND (
        t.status IN ('blocked_external', 'plan_ready')
        OR (t.status = 'review' AND t.manual_review_required = 1)
      )
  `).all(bbProjectId, bbProjectId) as Array<{ task_id: string; parent_thread_id: string | null }>;

  for (const row of taskRows) {
    const profile = readStoredProfile(db, 'task', [row.task_id]);
    let changed = false;
    const next: Record<string, unknown> = { ...profile };
    for (const key of roleKeys) {
      if (Object.hasOwn(next, key)) {
        delete next[key];
        changed = true;
      }
    }
    if (changed) {
      writeStoredProfile(db, 'task', row.task_id, next as HandoffProfile);
    }
    clearTaskActiveRuntimeSelection(row.task_id);
    clearTaskRuntimeLimitSnapshot(row.task_id);
    if (row.parent_thread_id) touchedThreadIds.add(row.parent_thread_id);
  }

  const bridgeRows = db.prepare(`
    SELECT parent_thread_id, activation
    FROM aifh_thread_bridge_state
    WHERE (bb_project_id = ? OR project_id = ?)
      AND state IN ('armed', 'grilling')
  `).all(bbProjectId, bbProjectId) as Array<{ parent_thread_id: string; activation: string }>;

  for (const bridge of bridgeRows) {
    const preKey = `thread:${bridge.parent_thread_id}:${bridge.activation}`;
    const profile = readStoredProfile(db, 'task', [preKey]);
    let changed = false;
    const next: Record<string, unknown> = { ...profile };
    for (const key of roleKeys) {
      if (Object.hasOwn(next, key)) {
        delete next[key];
        changed = true;
      }
    }
    if (changed) {
      writeStoredProfile(db, 'task', preKey, next as HandoffProfile);
    }
    touchedThreadIds.add(bridge.parent_thread_id);
  }

  return [...touchedThreadIds];
}

/**
 * Returns `true` when any non-terminal, non-stopped Handoff Run is currently active
 * on the given `(hostId, rootPath)` checkout or a task worktree under it.
 */
export function hasActiveHandoffRunOnCheckout(
  db: Database.Database,
  hostId: string,
  rootPath: string,
  excludeTaskId?: string,
): boolean {
  if (!hostId || !rootPath) return false;
  if (!tableExists(db, 'tasks') || !tableExists(db, 'aifh_project_bindings')) return false;

  const targetKey = canonicalCheckoutKey(rootPath);
  const placeholders = ACTIVE_PIPELINE_STATUSES.map(() => '?').join(', ');
  const hasRuntimeCallsTable = tableExists(db, 'aifh_runtime_calls');
  const activeCallClause = hasRuntimeCallsTable
    ? `OR EXISTS (
        SELECT 1 FROM aifh_runtime_calls c
        WHERE c.task_id = t.id
          AND c.state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending', 'uncertain')
      )`
    : '';
  const hasRecoveryFixesTable = tableExists(db, 'aifh_recovery_fixes');
  const activeRecoveryClause = hasRecoveryFixesTable
    ? `OR EXISTS (
        SELECT 1 FROM aifh_recovery_fixes rf
        WHERE rf.task_id = t.id
          AND rf.state IN ('running', 'stopping')
      )`
    : '';
  const rows = db.prepare(`
    SELECT t.id AS task_id, t.worktree_path AS worktree_path, b.root_path AS root_path
    FROM tasks t
    JOIN aifh_project_bindings b ON b.project_id = t.project_id
    WHERE b.host_id = ?
      AND (
        (
          t.status IN (${placeholders})
          AND NOT EXISTS (
            SELECT 1 FROM aifh_thread_intake i
            WHERE i.task_id = t.id AND i.state = 'stopped'
          )
          AND NOT EXISTS (
            SELECT 1 FROM aifh_thread_bridge_state s
            JOIN aifh_thread_intake i2 ON i2.id = s.active_intake_id
            WHERE i2.task_id = t.id AND s.state = 'stopped'
          )
        )
        OR t.auto_queue_commit_status IN ('pending', 'running')
        ${activeCallClause}
        ${activeRecoveryClause}
      )
  `).all(hostId, ...ACTIVE_PIPELINE_STATUSES) as Array<{
    task_id: string;
    worktree_path: string | null;
    root_path: string;
  }>;

  return rows.some(row =>
    row.task_id !== excludeTaskId
    && (
      canonicalCheckoutKey(row.root_path) === targetKey
      || (row.worktree_path ? canonicalCheckoutKey(row.worktree_path) === targetKey : false)
    ),
  );
}

export interface ActivePlanWorkerRow {
  worker_thread_id: string;
  parent_thread_id: string;
  origin_thread_id: string | null;
  host_id: string;
  root_key: string;
  plan_path: string;
  worker_title: string;
  created_at: string;
}

export function recordActivePlanWorker(
  db: Database.Database,
  entry: {
    workerThreadId: string;
    parentThreadId: string;
    originThreadId?: string | null;
    hostId: string;
    rootKey: string;
    planPath: string;
    workerTitle: string;
  },
): void {
  if (!entry.workerThreadId || !entry.parentThreadId || !entry.hostId || !entry.rootKey || !entry.planPath) return;
  ensureHandoffServerTables(db);
  db.prepare(`
    INSERT INTO aif_active_plan_workers (
      worker_thread_id, parent_thread_id, origin_thread_id, host_id, root_key, plan_path, worker_title, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(worker_thread_id) DO UPDATE SET
      parent_thread_id = excluded.parent_thread_id,
      origin_thread_id = excluded.origin_thread_id,
      host_id = excluded.host_id,
      root_key = excluded.root_key,
      plan_path = excluded.plan_path,
      worker_title = excluded.worker_title,
      created_at = excluded.created_at
  `).run(
    entry.workerThreadId,
    entry.parentThreadId,
    entry.originThreadId ?? null,
    entry.hostId,
    entry.rootKey,
    entry.planPath,
    entry.workerTitle,
    new Date().toISOString(),
  );
}

export function clearActivePlanWorker(
  db: Database.Database,
  workerThreadId: string,
): Array<{ hostId: string; rootKey: string; parentThreadId: string; originThreadId: string | null }> {
  if (!workerThreadId || !tableExists(db, 'aif_active_plan_workers')) return [];
  ensureHandoffServerTables(db);
  const rows = db
    .prepare(
      'SELECT host_id, root_key, parent_thread_id, origin_thread_id FROM aif_active_plan_workers WHERE worker_thread_id = ? OR parent_thread_id = ?',
    )
    .all(workerThreadId, workerThreadId) as Array<{
      host_id: string;
      root_key: string;
      parent_thread_id: string;
      origin_thread_id: string | null;
    }>;
  if (rows.length > 0) {
    db.prepare('DELETE FROM aif_active_plan_workers WHERE worker_thread_id = ?').run(workerThreadId);
  }
  return rows.map(r => ({
    hostId: r.host_id,
    rootKey: r.root_key,
    parentThreadId: r.parent_thread_id,
    originThreadId: r.origin_thread_id ?? null,
  }));
}

export function listActivePlanWorkersOnCheckout(
  db: Database.Database,
  hostId: string,
  rootKey: string,
  excludeParentThreadId?: string,
): ActivePlanWorkerRow[] {
  if (!hostId || !rootKey || !tableExists(db, 'aif_active_plan_workers')) return [];
  if (excludeParentThreadId) {
    return db
      .prepare(
        'SELECT * FROM aif_active_plan_workers WHERE host_id = ? AND root_key = ? AND parent_thread_id != ? ORDER BY created_at DESC',
      )
      .all(hostId, rootKey, excludeParentThreadId) as ActivePlanWorkerRow[];
  }
  return db
    .prepare(
      'SELECT * FROM aif_active_plan_workers WHERE host_id = ? AND root_key = ? ORDER BY created_at DESC',
    )
    .all(hostId, rootKey) as ActivePlanWorkerRow[];
}

export function listActiveHandoffPlansOnCheckout(
  db: Database.Database,
  hostId: string,
  rootPath: string,
  excludeParentThreadId?: string,
): Array<{ planPath: string; threadId: string; title: string | null }> {
  if (!hostId || !rootPath) return [];
  if (!tableExists(db, 'tasks') || !tableExists(db, 'aifh_project_bindings') || !tableExists(db, 'aifh_thread_intake')) {
    return [];
  }
  const targetKey = canonicalCheckoutKey(rootPath);
  const placeholders = ACTIVE_PIPELINE_STATUSES.map(() => '?').join(', ');
  const hasRuntimeCallsTable = tableExists(db, 'aifh_runtime_calls');
  const activeCallClause = hasRuntimeCallsTable
    ? `OR EXISTS (
        SELECT 1 FROM aifh_runtime_calls c
        WHERE c.task_id = t.id
          AND c.state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending', 'uncertain')
      )`
    : '';
  const hasRecoveryFixesTable = tableExists(db, 'aifh_recovery_fixes');
  const activeRecoveryClause = hasRecoveryFixesTable
    ? `OR EXISTS (
        SELECT 1 FROM aifh_recovery_fixes rf
        WHERE rf.task_id = t.id
          AND rf.state IN ('running', 'stopping')
      )`
    : '';
  const rows = db.prepare(`
    SELECT
      t.plan_path AS plan_path,
      t.title AS task_title,
      t.worktree_path AS worktree_path,
      b.root_path AS root_path,
      (
        SELECT i.parent_thread_id FROM aifh_thread_intake i
        WHERE i.task_id = t.id AND i.state != 'stopped'
        ORDER BY i.updated_at DESC LIMIT 1
      ) AS parent_thread_id
    FROM tasks t
    JOIN aifh_project_bindings b ON b.project_id = t.project_id
    WHERE b.host_id = ?
      AND t.plan_path IS NOT NULL
      AND TRIM(t.plan_path) != ''
      AND (
        (
          t.status IN (${placeholders})
          AND NOT EXISTS (
            SELECT 1 FROM aifh_thread_intake i
            WHERE i.task_id = t.id AND i.state = 'stopped'
          )
          AND NOT EXISTS (
            SELECT 1 FROM aifh_thread_bridge_state s
            JOIN aifh_thread_intake i2 ON i2.id = s.active_intake_id
            WHERE i2.task_id = t.id AND s.state = 'stopped'
          )
        )
        OR t.auto_queue_commit_status IN ('pending', 'running')
        ${activeCallClause}
        ${activeRecoveryClause}
      )
  `).all(hostId, ...ACTIVE_PIPELINE_STATUSES) as Array<{
    plan_path: string;
    task_title: string | null;
    worktree_path: string | null;
    root_path: string;
    parent_thread_id: string | null;
  }>;
  const out: Array<{ planPath: string; threadId: string; title: string | null }> = [];
  for (const row of rows) {
    if (!row.parent_thread_id || row.parent_thread_id === excludeParentThreadId) continue;
    if (
      canonicalCheckoutKey(row.root_path) === targetKey ||
      (row.worktree_path ? canonicalCheckoutKey(row.worktree_path) === targetKey : false)
    ) {
      out.push({
        planPath: row.plan_path,
        threadId: row.parent_thread_id,
        title: row.task_title,
      });
    }
  }
  return out;
}

export function readPendingDelegationSync(
  db: Database.Database,
  hostId: string,
  rootPath: string,
): PendingDelegationPayload {
  ensureHandoffServerTables(db);
  const rootKey = canonicalCheckoutKey(rootPath);
  const row = db
    .prepare('SELECT payload_json FROM aifh_pending_delegation_sync WHERE host_id = ? AND root_key = ?')
    .get(hostId, rootKey) as { payload_json: string } | undefined;
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as PendingDelegationPayload)
      : {};
  } catch {
    return {};
  }
}

export function upsertPendingDelegationSync(
  db: Database.Database,
  hostId: string,
  rootPath: string,
  updates: PendingDelegationPayload,
  nowIso = new Date().toISOString(),
): void {
  ensureHandoffServerTables(db);
  const rootKey = canonicalCheckoutKey(rootPath);
  const existing = readPendingDelegationSync(db, hostId, rootPath);
  const merged: PendingDelegationPayload = { ...existing, ...updates };
  db.prepare(`
    INSERT INTO aifh_pending_delegation_sync (host_id, root_key, root_path, payload_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(host_id, root_key) DO UPDATE SET
      root_path = excluded.root_path,
      payload_json = excluded.payload_json,
      updated_at = excluded.updated_at
  `).run(hostId, rootKey, rootPath, JSON.stringify(merged), nowIso);
}

export function clearPendingDelegationSyncRoles(
  db: Database.Database,
  hostId: string,
  rootPath: string,
  roles: readonly DelegationRole[],
  nowIso = new Date().toISOString(),
): void {
  if (roles.length === 0) return;
  ensureHandoffServerTables(db);
  const rootKey = canonicalCheckoutKey(rootPath);
  const existing = readPendingDelegationSync(db, hostId, rootPath);
  let changed = false;
  const next: PendingDelegationPayload = { ...existing };
  for (const role of roles) {
    if (role in next) {
      delete next[role];
      changed = true;
    }
  }
  if (!changed) return;
  if (Object.keys(next).length === 0) {
    db.prepare('DELETE FROM aifh_pending_delegation_sync WHERE host_id = ? AND root_key = ?')
      .run(hostId, rootKey);
  } else {
    db.prepare('UPDATE aifh_pending_delegation_sync SET payload_json = ?, updated_at = ? WHERE host_id = ? AND root_key = ?')
      .run(JSON.stringify(next), nowIso, hostId, rootKey);
  }
}

export function clearPendingDelegationSyncRoleCas(
  db: Database.Database,
  hostId: string,
  rootPath: string,
  role: DelegationRole,
  expectedUpdatedAt: string,
): { matched: boolean; nextUpdatedAt: string | null } {
  ensureHandoffServerTables(db);
  const rootKey = canonicalCheckoutKey(rootPath);
  const row = db
    .prepare('SELECT payload_json, updated_at FROM aifh_pending_delegation_sync WHERE host_id = ? AND root_key = ?')
    .get(hostId, rootKey) as { payload_json: string; updated_at: string } | undefined;
  if (!row || row.updated_at !== expectedUpdatedAt) {
    return { matched: false, nextUpdatedAt: null };
  }
  let payload: PendingDelegationPayload = {};
  try {
    payload = JSON.parse(row.payload_json) as PendingDelegationPayload;
  } catch {
    payload = {};
  }
  if (role in payload) {
    delete payload[role];
  }
  if (Object.keys(payload).length === 0) {
    const res = db
      .prepare('DELETE FROM aifh_pending_delegation_sync WHERE host_id = ? AND root_key = ? AND updated_at = ?')
      .run(hostId, rootKey, expectedUpdatedAt);
    return { matched: res.changes > 0, nextUpdatedAt: null };
  }
  const nowIso = new Date().toISOString();
  const nextUpdatedAt = nowIso === expectedUpdatedAt ? `${nowIso}:${role}` : nowIso;
  const res = db
    .prepare('UPDATE aifh_pending_delegation_sync SET payload_json = ?, updated_at = ? WHERE host_id = ? AND root_key = ? AND updated_at = ?')
    .run(JSON.stringify(payload), nextUpdatedAt, hostId, rootKey, expectedUpdatedAt);
  return { matched: res.changes > 0, nextUpdatedAt: res.changes > 0 ? nextUpdatedAt : null };
}

export function overlayDelegationPendingSync(
  state: DelegationState,
  pending: PendingDelegationPayload,
): DelegationState {
  if (!pending || Object.keys(pending).length === 0) return state;
  return {
    ...state,
    ...(pending.implement ? { choice: pending.implement } : {}),
    ...(pending.research ? { research: pending.research } : {}),
    ...(pending.research2 ? { research2: pending.research2 } : {}),
    ...(pending.research3 ? { research3: pending.research3 } : {}),
    ...(pending.verify ? { verify: pending.verify } : {}),
    ...(pending.review ? { review: pending.review } : {}),
  };
}

export function readTaskRevision(db: Database.Database, task: HydratedTaskRow): number {
  ensureHandoffServerTables(db);
  const intakeRow = tableExists(db, 'aifh_thread_intake')
    ? (db
        .prepare('SELECT state, stop_requested FROM aifh_thread_intake WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
        .get(task.id) as { state: string; stop_requested: number } | undefined)
    : undefined;
  const bridgeRow =
    tableExists(db, 'aifh_thread_bridge_state') && tableExists(db, 'aifh_thread_intake')
      ? (db
          .prepare(
            `SELECT s.state, s.stop_requested
             FROM aifh_thread_bridge_state s
             JOIN aifh_thread_intake i ON i.parent_thread_id = s.parent_thread_id
             WHERE i.task_id = ?
             ORDER BY i.updated_at DESC
             LIMIT 1`,
          )
          .get(task.id) as { state: string; stop_requested: number } | undefined)
      : undefined;
  const recoveryRow = tableExists(db, 'aifh_recovery_fixes')
    ? (db
        .prepare('SELECT id, state FROM aifh_recovery_fixes WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
        .get(task.id) as { id: string; state: string } | undefined)
    : undefined;
  const stateSig = `${task.status}:${task.updatedAt}:${task.paused ? 1 : 0}:${task.manualReviewRequired ? 1 : 0}:${intakeRow?.state ?? ''}:${intakeRow?.stop_requested ?? 0}:${bridgeRow?.state ?? ''}:${bridgeRow?.stop_requested ?? 0}:${recoveryRow?.id ?? ''}:${recoveryRow?.state ?? ''}`;
  const existing = db
    .prepare('SELECT revision, state_sig FROM aifh_task_revisions WHERE task_id = ?')
    .get(task.id) as { revision: number; state_sig: string } | undefined;
  if (!existing) {
    db.prepare('INSERT INTO aifh_task_revisions (task_id, revision, state_sig) VALUES (?, 0, ?)').run(task.id, stateSig);
    return 0;
  }
  if (existing.state_sig !== stateSig) {
    const next = existing.revision + 1;
    db.prepare('UPDATE aifh_task_revisions SET revision = ?, state_sig = ? WHERE task_id = ?').run(next, stateSig, task.id);
    return next;
  }
  return existing.revision;
}

export function projectConfigToHandoffLayer(cfg: HwaProjectConfig | null | undefined): HandoffProfile {
  if (!cfg) return {};
  const out: HandoffProfile = {
    git: cfg.git.enabled,
    baseBranch: cfg.git.base_branch,
    branchPrefix: cfg.git.branch_prefix,
    createBranches: cfg.git.create_branches,
    commitMode: cfg.git.skip_push_after_commit ? 'commit' : 'none',
  };
  if (cfg.task_defaults.autoMode !== null) out.autoMode = cfg.task_defaults.autoMode;
  if (cfg.task_defaults.plannerMode !== null) out.planMode = cfg.task_defaults.plannerMode;
  if (cfg.task_defaults.skipReview !== null) out.skipReview = cfg.task_defaults.skipReview;
  if (cfg.task_defaults.useSubagents !== null) out.useSubagents = cfg.task_defaults.useSubagents;
  if (cfg.task_defaults.planTests !== null) out.planTests = cfg.task_defaults.planTests;
  if (cfg.task_defaults.maxReviewIterations !== null) {
    out.maxReviewIterations = cfg.task_defaults.maxReviewIterations;
  }
  return out;
}

export function isProjectConfigRefusedResult(res: HwaResult<HwaProjectConfig>): res is Extract<HwaResult<HwaProjectConfig>, { ok: false }> {
  return !res.ok && res.error.type === 'error' && res.error.name === AIF_CONFIG_REFUSED;
}

/**
 * The project layer from a host answer. A config the host refused to read may forbid git, so git is off
 * unless the owner's own settings turn it on; after any other failure the defaults apply as before.
 */
export function projectConfigResultToHandoffLayer(res: HwaResult<HwaProjectConfig> | null | undefined): HandoffProfile | null {
  if (res?.ok) return projectConfigToHandoffLayer(res.value);
  return res && isProjectConfigRefusedResult(res) ? { git: false } : null;
}

export function projectConfigToInheritedGit(cfg: HwaProjectConfig | null | undefined): ProjectGit {
  if (!cfg) return DEFAULT_PROJECT_GIT;
  return {
    git: cfg.git.enabled,
    baseBranch: cfg.git.base_branch,
    branchPrefix: cfg.git.branch_prefix,
    createBranches: cfg.git.create_branches,
    commitMode: cfg.git.skip_push_after_commit ? 'commit' : 'none',
  };
}

export function countPlanChecklist(planText: string | null | undefined): { completed: number; total: number } | null {
  if (!planText) return null;
  let total = 0;
  let completed = 0;
  let fence: string | null = null;
  for (const line of planText.split('\n')) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) {
        fence = marker[0]!;
        continue;
      }
      if (marker[0] === fence) {
        fence = null;
        continue;
      }
    }
    if (fence) continue;
    const match = /^\s*[-*]\s+\[([ xX~!])\]\s+/.exec(line);
    if (!match) continue;
    total += 1;
    if (match[1]?.toLowerCase() === 'x') completed += 1;
  }
  return total > 0 ? { completed, total } : null;
}

function stageForBlockedStatus(
  blockedFromStatus: AifHandoffCoreStatus,
  latestCall: RuntimeCallRecord | undefined,
): HandoffFailedStage {
  if (latestCall) {
    switch (latestCall.workflowKind) {
      case 'planner': return 'planner';
      case 'improver': return 'improver';
      case 'plan-checker': return 'plan-checker';
      case 'implementer':
      case 'implementer_checklist_sync':
        return 'implementer';
      case 'verifier': return 'verifier';
      case 'verify-fix': return 'verify-fix';
      case 'reviewer': return 'reviewer';
      case 'review-security':
      case 'security-sidecar':
        return 'security-sidecar';
      case 'review-gate': return 'review-gate';
      case 'fast-fix': return 'fast-fix';
      case 'commit': return 'commit';
      default: break;
    }
  }
  switch (blockedFromStatus) {
    case 'planning': return 'planner';
    case 'improve': return 'improver';
    case 'plan_ready': return 'plan-checker';
    case 'implementing': return 'implementer';
    case 'verify': return 'verifier';
    case 'review': return 'reviewer';
    case 'done': return 'commit';
    default: return 'implementer';
  }
}

function workflowKindForFailedStage(stage: HandoffFailedStage): string {
  if (stage === 'security-sidecar') return 'review-security';
  if (stage === 'commit') return 'implementer';
  return stage;
}

function callMatchesBlockedStatus(
  blockedFromStatus: AifHandoffCoreStatus,
  call: RuntimeCallRecord,
): boolean {
  const kind = call.workflowKind;
  switch (blockedFromStatus) {
    case 'planning': return kind === 'planner';
    case 'improve': return kind === 'improver';
    case 'plan_ready': return kind === 'plan-checker' || kind === 'fast-fix';
    case 'implementing': return kind === 'implementer' || kind === 'implementer_checklist_sync';
    case 'verify': return kind === 'verifier' || kind === 'verify-fix';
    case 'review': return kind === 'reviewer' || kind === 'review-security' || kind === 'security-sidecar' || kind === 'review-gate' || kind === 'commit';
    case 'done': return kind === 'commit';
    default: return true;
  }
}

function parseBranchIsolationKind(reason: string): HandoffErrorCategory | null {
  const match = /^Branch isolation failure \(([^)]+)\):/.exec(reason);
  if (!match) return null;
  const kind = match[1];
  switch (kind) {
    case 'dirty_worktree': return 'dirty_worktree';
    case 'branch_drift': return 'branch_drift';
    case 'branch_missing': return 'branch_missing';
    case 'base_branch_unavailable': return 'base_branch_unavailable';
    case 'base_update_failed': return 'base_update_failed';
    case 'checkout_failed':
    case 'create_failed':
    case 'invalid_branch_name':
    case 'worktree_create_failed':
    case 'worktree_path_collision':
      return 'git_checkout_or_create_failed';
    case 'git_disabled_with_persisted_branch':
    case 'not_a_repo_with_persisted_branch':
      return 'git_repo_invalid';
    default:
      return 'git_checkout_or_create_failed';
  }
}

function mapCallBlockCategory(block: RuntimeCallBlockInfo): HandoffErrorCategory {
  const code = block.adapterCode ?? '';
  if (
    code === 'bb_spawn_rejected' ||
    code === 'bb_environment_not_found' ||
    code === 'bb_turn_rejected_environment_provider_rejected'
  ) {
    return 'spawn_rejected';
  }
  if (code === 'bb_thread_deleted') return 'worker_deleted';
  if (code.includes('stall') || code === 'first_activity_timeout') return 'worker_stalled';
  switch (block.category) {
    case 'rate_limit':
    case 'auth':
    case 'permission':
    case 'timeout':
    case 'stream':
    case 'transport':
    case 'model_not_found':
    case 'context_length':
    case 'content_filter':
      return block.category;
    default:
      return 'unknown';
  }
}

const GIT_BLOCK_CATEGORIES = new Set<HandoffErrorCategory>([
  'dirty_worktree',
  'branch_drift',
  'branch_missing',
  'base_branch_unavailable',
  'base_update_failed',
  'git_checkout_or_create_failed',
  'git_repo_invalid',
]);

export async function buildHandoffBlockInfo(input: {
  task: HydratedTaskRow;
  calls: RuntimeCallRecord[];
  effective: HandoffSettings;
  projectRoot: string | null;
  baseBranch: string;
}): Promise<HandoffBlockInfo> {
  const { task, calls, effective, projectRoot, baseBranch } = input;
  const blockedFromStatus: AifHandoffCoreStatus = task.blockedFromStatus ?? 'implementing';
  const failedCalls = calls.filter(c => c.state === 'failed' || c.state === 'uncertain');
  const attemptFailed = task.stageAttemptId
    ? failedCalls.filter(c => c.stageAttemptId === task.stageAttemptId)
    : [];
  const statusMatchedFailed = failedCalls.filter(c => callMatchesBlockedStatus(blockedFromStatus, c));
  const latestCall =
    attemptFailed.at(-1) ??
    statusMatchedFailed.at(-1) ??
    calls.filter(c => callMatchesBlockedStatus(blockedFromStatus, c)).at(-1);
  const failedStage: HandoffFailedStage =
    task.autoQueueCommitStatus === 'failed'
      ? 'commit'
      : stageForBlockedStatus(blockedFromStatus, latestCall);
  const stageResolution = resolveRoleForStage(
    effective,
    workflowKindForFailedStage(failedStage),
    Math.max(1, latestCall?.iteration ?? 1),
    { reworkRequested: Boolean(task.reworkRequested) },
  );
  const blockedReason = task.blockedReason ?? 'Выполнение поставлено на паузу.';

  let errorCategory: HandoffErrorCategory = 'unknown';
  let parsedCallBlock: RuntimeCallBlockInfo | null = null;
  if (latestCall?.blockInfoJson) {
    try {
      parsedCallBlock = JSON.parse(latestCall.blockInfoJson) as RuntimeCallBlockInfo;
    } catch {
      parsedCallBlock = null;
    }
  }

  const branchKind = parseBranchIsolationKind(blockedReason);
  const mappedCallBlock = parsedCallBlock ? mapCallBlockCategory(parsedCallBlock) : 'unknown';
  if (branchKind) {
    errorCategory = branchKind;
  } else if (blockedReason.startsWith(SKILL_NOT_FOUND_PREFIX)) {
    errorCategory = 'skill_not_found';
  } else if (blockedReason.startsWith('Verify stage returned a blocking gate result')) {
    errorCategory = 'verify_blocking_gate';
  } else if (blockedReason.startsWith('Verify stage did not return a valid final aif-gate-result')) {
    errorCategory = 'verify_invalid_gate';
  } else if (
    blockedReason.startsWith('Verify remediation failed') ||
    blockedReason.startsWith('Verification failed after remediation') ||
    blockedReason.startsWith('Verify stage timed out')
  ) {
    errorCategory = 'verify_remediation_failed';
  } else if (blockedReason.startsWith('Auto-queue commit left uncommitted changes')) {
    errorCategory = 'dirty_worktree';
  } else if (blockedReason.startsWith('Auto-queue commit changed the task branch')) {
    errorCategory = 'branch_drift';
  } else if (
    blockedReason.includes('without producing a non-empty plan') ||
    blockedReason.includes('No plan was generated')
  ) {
    errorCategory = 'plan_missing_or_invalid';
  } else if (blockedReason.startsWith('Coordinator pre-start runtime gate:')) {
    errorCategory = 'rate_limit';
  } else if (blockedReason.startsWith('Watchdog: task stale in ')) {
    errorCategory = 'timeout';
  } else if (mappedCallBlock !== 'unknown') {
    errorCategory = mappedCallBlock;
  } else if (blockedReason.startsWith('Configured model was not found')) {
    errorCategory = 'model_not_found';
  } else if (blockedReason.startsWith('Runtime authentication failed')) {
    errorCategory = 'auth';
  } else if (blockedReason.startsWith('Runtime usage limit reached')) {
    errorCategory = 'rate_limit';
  } else if (blockedReason.startsWith('Runtime request timed out')) {
    errorCategory = 'timeout';
  } else if (blockedReason.startsWith('Request exceeded the model context limit')) {
    errorCategory = 'context_length';
  } else if (blockedReason.startsWith('Request blocked by provider content policy')) {
    errorCategory = 'content_filter';
  } else if (blockedReason.startsWith('Runtime permissions blocked this task')) {
    errorCategory = 'permission';
  } else if (blockedReason.startsWith('Runtime stream failed')) {
    errorCategory = 'stream';
  } else if (
    blockedReason.startsWith('Provider temporarily unavailable') ||
    blockedReason.startsWith('Runtime request failed')
  ) {
    errorCategory = 'transport';
  }

  // The attempt id is cleared by the time a task is blocked. The reason is shown only while the newest call
  // of the task is the failed one and the role still has the same model: an older refusal would mislead.
  const providerMessage =
    latestCall &&
    latestCall === calls.at(-1) &&
    latestCall.model === stageResolution.selection?.model &&
    mappedCallBlock === errorCategory &&
    (errorCategory === 'model_not_found' ||
      (errorCategory === 'unknown' && blockedReason.startsWith('Этап «'))) &&
    parsedCallBlock?.message
      ? redactProviderText(parsedCallBlock.message)
      : undefined;

  let dirtyFiles: DirtyFileEntry[] = [];
  let branch: { expected: string; actual: string | null } | null = null;
  const gitRoot = task.worktreePath ?? projectRoot;
  if (GIT_BLOCK_CATEGORIES.has(errorCategory) && gitRoot) {
    try {
      const gitStatus = await getGitStatus(gitRoot);
      dirtyFiles = gitStatus.dirtyFiles;
      branch = {
        expected: task.branchName ?? baseBranch,
        actual: gitStatus.branch,
      };
    } catch {
      branch = task.branchName ? { expected: task.branchName, actual: null } : null;
    }
  } else if (GIT_BLOCK_CATEGORIES.has(errorCategory) && task.branchName) {
    branch = { expected: task.branchName, actual: null };
  }

  const gateBlockers: HandoffBlockGateBlocker[] = [];
  if (errorCategory === 'verify_blocking_gate' && task.reviewComments) {
    const gateFence = /```aif-gate-result\s*\n([\s\S]*?)```/.exec(task.reviewComments);
    if (gateFence) {
      try {
        const parsedGate = JSON.parse(gateFence[1]!.trim()) as { blockers?: unknown[] };
        if (Array.isArray(parsedGate.blockers)) {
          for (const item of parsedGate.blockers) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            if (typeof rec.id === 'string' && typeof rec.summary === 'string') {
              gateBlockers.push({
                id: rec.id,
                severity: rec.severity === 'warning' ? 'warning' : 'error',
                file: typeof rec.file === 'string' ? rec.file : null,
                summary: rec.summary,
              });
            }
          }
        }
      } catch {
        // Ignore malformed gate fence in comments
      }
    }
  }

  return cleanRpcObject({
    errorCategory,
    blockedFromStatus,
    failedStage,
    failedRole: stageResolution.role,
    blockedReason,
    retryAfter: task.retryAfter ?? null,
    retryCount: task.retryCount ?? 0,
    canRetry: Boolean(task.blockedFromStatus),
    canSwitchModel: !GIT_BLOCK_CATEGORIES.has(errorCategory),
    dirtyFiles,
    branch,
    hungCommand: null,
    gateBlockers,
    ...(providerMessage ? { providerMessage } : {}),
  });
}

export interface SubWorkerThreadInfo {
  id: string;
  parentThreadId: string | null;
  title: string | null;
  providerId: string | null;
  status: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  worktree?: boolean;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function parseSubWorkerMeta(
  title: string | null,
  parentWorkflowKind: string,
  parentRole: string,
): { stage: string; role: string; taskLabel: string | null } {
  const trimmed = title?.trim() ?? '';
  const researchMatch = /^AIF\s+research\s*·\s*([^·]+?)\s*·\s*(.+)$/i.exec(trimmed);
  if (researchMatch) {
    return { stage: 'research-worker', role: 'research', taskLabel: researchMatch[2].trim() || null };
  }
  const verifyMatch = /^AIF\s+verify\s*·\s*(.+)$/i.exec(trimmed);
  if (verifyMatch) {
    return { stage: 'verify-worker', role: 'verifier', taskLabel: verifyMatch[1].trim() || null };
  }
  const reviewMatch = /^AIF\s+review\s*·\s*(.+)$/i.exec(trimmed);
  if (reviewMatch) {
    return { stage: 'review-worker', role: 'reviewer', taskLabel: reviewMatch[1].trim() || null };
  }
  const coderMatch = /^AIF\s*·\s*.+?\s*·\s*(.+)$/i.exec(trimmed);
  if (coderMatch) {
    return { stage: 'coder-worker', role: 'coder', taskLabel: coderMatch[1].trim() || null };
  }
  if (parentWorkflowKind === 'implementer' || parentWorkflowKind === 'implementer-rework' || parentWorkflowKind === 'rework') {
    return { stage: 'coder-worker', role: 'coder', taskLabel: trimmed || null };
  }
  return { stage: 'sub-worker', role: parentRole, taskLabel: trimmed || null };
}

function mapCallsToWorkerChips(
  calls: RuntimeCallRecord[],
  effective: HandoffSettings,
  reworkRequested: boolean,
  subWorkersByParent: ReadonlyMap<string, readonly SubWorkerThreadInfo[]> = new Map(),
): { activeWorkers: HandoffWorkerChip[]; completedSources: HandoffWorkerChip[] } {
  const activeWorkers: HandoffWorkerChip[] = [];
  const completedSources: HandoffWorkerChip[] = [];

  for (const call of calls) {
    const role = resolveRoleForStage(effective, call.workflowKind, call.iteration, {
      reworkRequested,
    }).role;
    let state: HandoffWorkerChip['state'];
    if (call.state === 'prepared' || call.state === 'dispatch_unknown') state = 'reserved';
    else if (call.state === 'running' || call.state === 'stop_pending') state = 'sent';
    else if (call.state === 'completed') state = 'completed';
    else if (call.state === 'cancelled') state = 'cancelled';
    else state = 'failed';

    let reason: string | null = null;
    if ((call.state === 'failed' || call.state === 'uncertain') && call.blockInfoJson) {
      try {
        const parsed = JSON.parse(call.blockInfoJson) as { message?: unknown };
        if (typeof parsed.message === 'string') reason = parsed.message;
      } catch {
        reason = null;
      }
    }

    const startedAt = parseIsoMs(call.createdAt);
    // Batch archival overwrites `updatedAt` with `archivedAt` on every completed call,
    // so only treat `updatedAt` as an accurate finish timestamp when not batch-archived.
    const endedAt = state === 'reserved' || state === 'sent'
      ? null
      : (call.archivedAt && call.archivedAt === call.updatedAt ? null : parseIsoMs(call.updatedAt));

    const chip: HandoffWorkerChip = cleanRpcObject({
      attemptId: call.callId,
      stage: call.workflowKind,
      role,
      threadId: call.bbThreadId ?? null,
      parentThreadId: null,
      state,
      modelLabel: call.model ? `${call.providerId} · ${call.model}` : call.providerId,
      providerId: call.providerId ?? null,
      modelId: call.model ?? null,
      taskLabel: call.logicalSlot || null,
      round: call.iteration ?? null,
      reason,
      startedAt,
      endedAt,
    });

    const isParentActive = state === 'reserved' || state === 'sent';
    if (isParentActive) {
      activeWorkers.push(chip);
    } else {
      completedSources.push(chip);
    }

    if (call.bbThreadId) {
      const children = [...(subWorkersByParent.get(call.bbThreadId) ?? [])]
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      for (const child of children) {
        const meta = parseSubWorkerMeta(child.title, call.workflowKind, role);
        const childFinished =
          !isParentActive ||
          child.archivedAt !== null ||
          child.status === 'error' ||
          child.status === 'idle';
        const childState: HandoffWorkerChip['state'] = childFinished
          ? (child.status === 'error' ? 'failed' : 'completed')
          : 'sent';
        const childEndedAt = childFinished
          ? (child.archivedAt ?? child.updatedAt)
          : null;
        const childChip: HandoffWorkerChip = cleanRpcObject({
          attemptId: `sub:${child.id}`,
          stage: meta.stage,
          role: meta.role,
          threadId: child.id,
          parentThreadId: call.bbThreadId,
          state: childState,
          modelLabel: child.providerId ?? null,
          providerId: child.providerId ?? null,
          modelId: null,
          ...(child.worktree ? { worktree: true } : {}),
          taskLabel: meta.taskLabel,
          round: null,
          reason: null,
          startedAt: child.createdAt,
          endedAt: childEndedAt,
        });
        if (childState === 'sent') {
          activeWorkers.push(childChip);
        } else {
          completedSources.push(childChip);
        }
      }
    }
  }

  return { activeWorkers, completedSources };
}

export function getActiveRecoveryFixForTask(
  db: Database.Database,
  taskId: string,
): HandoffRecoveryFixView | null {
  ensureHandoffServerTables(db);
  const row = db
    .prepare(
      "SELECT * FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping', 'failed') ORDER BY updated_at DESC LIMIT 1",
    )
    .get(taskId) as RecoveryFixRow | undefined;
  if (!row) return null;
  const labelMap: Record<HandoffRecoveryFixKind, string> = {
    commit_dirty: 'Фиксация изменений',
    stash_dirty: 'Перенос в git stash',
    discard_dirty: 'Откат изменений',
    restore_branch: 'Восстановление ветки',
    repair_git_head: 'Восстановление Git',
  };
  return cleanRpcObject({
    id: row.id,
    threadId: row.child_thread_id ?? '',
    fixKind: row.fix_kind,
    label: labelMap[row.fix_kind] ?? row.fix_kind,
    state: row.state === 'failed' ? 'failed' : 'running',
    error: row.error_text ?? null,
  });
}

export function computePermittedActionsForTask(task: HydratedTaskRow): HandoffPermittedAction[] {
  const commitInProgress =
    task.status === 'done' &&
    (task.autoQueueCommitStatus === 'pending' || task.autoQueueCommitStatus === 'running');
  if (commitInProgress) {
    return [];
  }
  const useHumanContext =
    task.status === 'review' && task.manualReviewRequired && task.executionOwner === 'human';
  const perms = resolveTaskPermissions(
    {
      status: task.status,
      autoMode: task.autoMode,
      executionOwner: task.executionOwner,
      assignees: [],
      blockedFromStatus: task.blockedFromStatus,
      skipReview: task.skipReview,
      runPostVerify: task.runPostVerify,
    },
    useHumanContext
      ? {
          participantsModeEnabled: true,
          actor: { kind: 'participant', id: 'owner', displayNameSnapshot: 'Owner' },
          participantRole: 'admin',
          participantActive: true,
        }
      : {
          participantsModeEnabled: false,
          actor: { kind: 'anonymous', id: null, displayNameSnapshot: 'Owner' },
        },
  );
  const allowed = new Set<string>([
    'start_ai',
    'accept_existing_plan',
    'start_implementation',
    'request_replanning',
    'fast_fix',
    'complete_review',
    'request_review_changes',
    'approve_done',
    'request_changes',
    'retry_from_blocked',
  ]);
  const actions: HandoffPermittedAction[] = [];
  for (const action of perms.permittedActions) {
    if (allowed.has(action)) actions.push(action as HandoffPermittedAction);
  }
  if (task.paused && task.status !== 'verified' && task.status !== 'blocked_external') {
    actions.push('resume_paused');
  }
  if (task.status === 'blocked_external' && task.blockedFromStatus === 'verify') {
    actions.push('request_verify_rework');
  }
  return actions;
}

export function localizeCommitError(rawError: string | null | undefined): string | null {
  if (!rawError) return null;
  const trimmed = rawError.trim();
  if (!trimmed) return null;
  if (trimmed === 'Task status changed before the transition could be applied') {
    return 'Статус задачи изменился до применения перехода. Обновите карточку и повторите.';
  }
  if (trimmed === 'Task not found' || /^Auto-queue commit failed:\s*task\s+\S+\s+not found\.?$/i.test(trimmed)) {
    return 'Задача не найдена.';
  }
  if (trimmed.startsWith('Auto-queue commit runtime failed')) {
    return 'Агент автоматического коммита завершился с ошибкой до подтверждения чистого коммита. Проверьте логи и повторите.';
  }
  if (trimmed.startsWith('Auto-queue commit left uncommitted changes')) {
    return 'После автоматического коммита остались незакоммиченные изменения. Проверьте рабочее дерево и повторите.';
  }
  if (trimmed.startsWith('Auto-queue commit did not create exactly one commit')) {
    return 'Автоматический коммит не создал ровно один коммит. Проверьте состояние Git и повторите.';
  }
  if (trimmed.startsWith('Auto-queue commit changed the task branch')) {
    return 'Во время автоматического коммита изменилась ветка задачи. Восстановите ветку задачи и повторите.';
  }
  if (trimmed.startsWith('Auto-queue commit aborted')) {
    return 'Автоматический коммит прерван, так как задача была остановлена.';
  }
  if (trimmed.startsWith('Auto-queue commit')) {
    return 'Ошибка автоматического коммита. Проверьте состояние Git и повторите.';
  }
  return rawError;
}

export async function buildHandoffRunView(input: {
  db: Database.Database;
  threadId: string;
  bridgeView: HandoffThreadBridgeView;
  effective: HandoffSettings;
  questionText: string | null;
  livePlanText?: string | null;
  aheadOfBase?: number | null;
  listChildThreads?: (parentThreadId: string) => Promise<SubWorkerThreadInfo[]>;
}): Promise<HandoffRunView | null> {
  const { db, threadId, bridgeView, effective, questionText, livePlanText, aheadOfBase, listChildThreads } = input;

  if (bridgeView.mode === 'off') return null;

  if (!bridgeView.taskId) {
    if (bridgeView.mode === 'armed') return null;

    if (bridgeView.mode === 'error') {
      const status: HandoffUiStatus = 'blocked_external';
      return cleanRpcObject({
        id: bridgeView.intakeId ?? `intake:${threadId}`,
        threadId,
        projectId: bridgeView.bbProjectId ?? '',
        environmentId: bridgeView.environmentId ?? '',
        hostId: bridgeView.hostId ?? '',
        status,
        revision: 0,
        stopping: false,
        autoMode: bridgeView.autoMode,
        isFix: false,
        plannerMode: bridgeView.plannerMode,
        planPath: '.ai-factory/PLAN.md',
        branchName: null,
        reworkRequested: false,
        runPlanImprove: effective.runPlanImprove,
        runPostVerify: effective.runPostVerify,
        skipReview: effective.skipReview,
        exploreEnabled: bridgeView.explore,
        checklistProgress: null,
        reviewIterationCount: 0,
        maxReviewIterations: effective.maxReviewIterations,
        verifyFixAttempt: 0,
        verifyMaxFixAttempts: effective.verifyMaxFixAttempts,
        question: questionText,
        grillingStallKind: bridgeView.grillingStallKind,
        summary: null,
        permittedActions: [],
        block: {
          errorCategory: bridgeView.route === 'invalid_explicit' || bridgeView.route === 'adopt'
            ? 'plan_missing_or_invalid'
            : 'grilling_interrupted',
          blockedFromStatus: 'planning',
          failedStage: bridgeView.explore ? 'grilling' : 'planner',
          failedRole: bridgeView.explore ? 'exploreModel' : 'planner',
          blockedReason: bridgeView.errorText ?? 'Ошибка запуска Handoff.',
          retryAfter: null,
          retryCount: 0,
          canRetry: false,
          canSwitchModel: false,
          dirtyFiles: [],
          branch: null,
          hungCommand: null,
          gateBlockers: [],
        },
        manualReview: null,
        recoveryFix: null,
        activeWorkers: [],
        completedSources: [],
      });
    }

    const uiStatus: HandoffUiStatus =
      bridgeView.mode === 'stopped' ? 'stopped' : 'grilling';
    return cleanRpcObject({
      id: bridgeView.intakeId ?? `grilling:${threadId}`,
      threadId,
      projectId: bridgeView.bbProjectId ?? '',
      environmentId: bridgeView.environmentId ?? '',
      hostId: bridgeView.hostId ?? '',
      status: uiStatus,
      revision: 0,
      stopping: bridgeView.mode === 'stopping',
      autoMode: bridgeView.autoMode,
      isFix: false,
      plannerMode: bridgeView.plannerMode,
      planPath: '.ai-factory/PLAN.md',
      branchName: null,
      reworkRequested: false,
      runPlanImprove: effective.runPlanImprove,
      runPostVerify: effective.runPostVerify,
      skipReview: effective.skipReview,
      exploreEnabled: bridgeView.explore,
      checklistProgress: null,
      reviewIterationCount: 0,
      maxReviewIterations: effective.maxReviewIterations,
      verifyFixAttempt: 0,
      verifyMaxFixAttempts: effective.verifyMaxFixAttempts,
      question: questionText,
      grillingStallKind: bridgeView.grillingStallKind,
      summary: null,
      permittedActions: [],
      block: null,
      manualReview: null,
      recoveryFix: null,
      activeWorkers: [],
      completedSources: [],
      paused: false,
      verifyOnly: false,
      planChecking: false,
      grillingAwaitingReply: Boolean(questionText || bridgeView.grillingTurnHasQuestion),
      commit: null,
      recentError: bridgeView.errorText ?? null,
    });
  }

  const task = findTaskById(bridgeView.taskId);
  if (!task) return null;

  const revision = readTaskRevision(db, task);
  const calls = listCallsForTask(db, task.id);
  const subWorkersByParent = new Map<string, SubWorkerThreadInfo[]>();
  if (listChildThreads) {
    const parentIds = [...new Set(
      calls
        .filter(c => c.bbThreadId && c.state !== 'cancelled')
        .map(c => c.bbThreadId as string),
    )].slice(-20);
    if (parentIds.length > 0) {
      const entries = await Promise.all(
        parentIds.map(async (parentId) => {
          const rows = await listChildThreads(parentId).catch(() => []);
          return [parentId, rows] as const;
        }),
      );
      for (const [parentId, rows] of entries) {
        if (rows.length > 0) subWorkersByParent.set(parentId, rows);
      }
    }
  }
  const { activeWorkers, completedSources } = mapCallsToWorkerChips(
    calls,
    effective,
    Boolean(task.reworkRequested),
    subWorkersByParent,
  );
  let lastImplIndex = -1;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i]?.workflowKind === 'implementer') {
      lastImplIndex = i;
      break;
    }
  }
  const verifyFixAttempt = calls
    .slice(lastImplIndex + 1)
    .filter(c => c.workflowKind === 'verify-fix').length;
  const uiStatus: HandoffUiStatus =
    bridgeView.mode === 'stopped' ? 'stopped' : task.status;

  const block =
    uiStatus === 'blocked_external'
      ? await buildHandoffBlockInfo({
          task,
          calls,
          effective,
          projectRoot: bridgeView.rootPath,
          baseBranch: effective.baseBranch,
        })
      : null;

  let manualReview: HandoffManualReviewInfo | null = null;
  if (uiStatus === 'review' && task.manualReviewRequired) {
    const autoState = task.autoReviewState;
    const maxReviewIters = Math.max(1, task.maxReviewIterations ?? 3);
    const findingsCount = autoState?.findings.length ?? 0;
    const handoffReason =
      autoState?.iteration && autoState.iteration >= maxReviewIters
        ? 'max_iterations'
        : task.reviewIterationCount > 0 && findingsCount > 0
          ? 'new_blockers_after_rework'
          : findingsCount === 0
            ? 'malformed_review_output_fallback'
            : null;
    // Re-read live DB state AFTER async child-thread listing so a delayed handoffStatus never re-arms
    // an auto-rework timer on a task that was stopped, paused, AI-owned, or running calls/recovery in the meantime.
    const liveTask = findTaskById(task.id);
    const liveTimerEligible = isTaskEligibleForManualReviewAutoRework(
      db,
      liveTask,
      threadId,
      bridgeView.mode,
    );
    const timerState = syncManualReviewAutoReworkTimer(db, {
      taskId: task.id,
      parentThreadId: threadId,
      taskUpdatedAt: liveTask?.updatedAt ?? task.updatedAt,
      delayMinutes: effective.autoReworkDelayMinutes,
      maxRounds: effective.autoReworkMaxRounds,
      eligible: liveTimerEligible,
    });
    manualReview = {
      required: true,
      handoffReason,
      iteration: task.reviewIterationCount ?? 0,
      maxIterations: Math.max(1, task.maxReviewIterations ?? 3),
      blockingFindings: (autoState?.findings ?? []).map(f => ({
        id: f.id,
        source: f.source,
        text: f.text,
      })),
      autoReworkAt: timerState.autoReworkAt,
      autoReworkRoundsUsed: timerState.autoReworkRoundsUsed,
      autoReworkMaxRounds: timerState.autoReworkMaxRounds,
      autoReworkCancelled: timerState.autoReworkCancelled,
    };
  } else {
    clearManualReviewAutoReworkSchedule(db, task.id);
  }

  const originThreadId = getOriginThreadIdForHandoff(db, threadId);
  const verifyOnlyRow = db
    .prepare('SELECT verify_only FROM aifh_thread_links WHERE handoff_thread_id = ? LIMIT 1')
    .get(threadId) as { verify_only: number } | undefined;
  const planChecking =
    uiStatus === 'plan_ready' &&
    activeWorkers.some(w => w.stage === 'plan-checker');
  const commit = {
    status: (task.autoQueueCommitStatus ?? 'idle') as HandoffRunView['commit'] extends infer C
      ? C extends { status: infer S }
        ? S
        : never
      : never,
    sha: task.commitSha ?? null,
    error: localizeCommitError(task.autoQueueCommitError),
    defaultOnApprove: effective.git && effective.commitMode !== 'none',
  };

  const taskCreatedAtMs = parseIsoMs(task.createdAt);
  const firstCallMs = calls.reduce<number | null>((min, c) => {
    const ms = parseIsoMs(c.createdAt);
    if (ms === null) return min;
    return min === null ? ms : Math.min(min, ms);
  }, null);
  const startedAt =
    taskCreatedAtMs !== null && firstCallMs !== null
      ? Math.min(taskCreatedAtMs, firstCallMs)
      : (taskCreatedAtMs ?? firstCallMs);

  return cleanRpcObject({
    id: task.id,
    threadId,
    projectId: bridgeView.bbProjectId ?? task.projectId,
    environmentId: bridgeView.environmentId ?? '',
    hostId: bridgeView.hostId ?? '',
    status: uiStatus,
    revision,
    stopping: bridgeView.mode === 'stopping',
    autoMode: Boolean(task.autoMode),
    isFix: Boolean(task.isFix),
    plannerMode: task.plannerMode === 'full' ? 'full' : 'fast',
    planPath: task.planPath,
    branchName: task.branchName ?? null,
    baseBranch: effective.baseBranch ?? null,
    ...(aheadOfBase !== undefined ? { aheadOfBase } : {}),
    ...(startedAt !== null ? { startedAt } : {}),
    reworkRequested: Boolean(task.reworkRequested),
    runPlanImprove: Boolean(task.runPlanImprove),
    runPostVerify: Boolean(task.runPostVerify),
    skipReview: Boolean(task.skipReview),
    exploreEnabled: bridgeView.explore,
    checklistProgress: countPlanChecklist(livePlanText ?? task.plan),
    reviewIterationCount: task.reviewIterationCount ?? 0,
    maxReviewIterations: Math.max(1, task.maxReviewIterations ?? 3),
    verifyFixAttempt,
    verifyMaxFixAttempts: effective.verifyMaxFixAttempts,
    question: questionText,
    grillingStallKind: null,
    summary: task.implementationLog ?? null,
    permittedActions:
      uiStatus === 'stopped'
        ? []
        : computePermittedActionsForTask(task).filter(action => {
            if (
              action === 'resume_paused' &&
              bridgeView.hostId &&
              bridgeView.rootPath &&
              hasActiveHandoffRunOnCheckout(db, bridgeView.hostId, bridgeView.rootPath, task.id)
            ) {
              return false;
            }
            return true;
          }),
    block,
    manualReview,
    recoveryFix: getActiveRecoveryFixForTask(db, task.id),
    activeWorkers,
    completedSources,
    ...(originThreadId ? { originThreadId } : {}),
    paused: Boolean(task.paused),
    verifyOnly: verifyOnlyRow?.verify_only === 1,
    planChecking,
    grillingAwaitingReply: false,
    commit,
    recentError: bridgeView.mode === 'error' ? (bridgeView.errorText ?? null) : null,
  });
}

function validateRelativeTargetPaths(
  requested: readonly string[],
  dirtyFiles: readonly DirtyFileEntry[],
): string[] {
  const dirtySet = new Set(dirtyFiles.map(f => f.path));
  const rawList = requested.length > 0 ? requested : dirtyFiles.map(f => f.path);
  const validated: string[] = [];

  for (const item of rawList) {
    const trimmed = item.trim();
    if (
      !trimmed ||
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\') ||
      /^[A-Za-z]:/.test(trimmed) ||
      trimmed.split(/[\\/]+/).includes('..')
    ) {
      throw new Error(`Недопустимый относительный путь для восстановления: «${item}».`);
    }
    if (dirtySet.size > 0 && !dirtySet.has(trimmed)) {
      throw new Error(`Файл «${trimmed}» отсутствует в списке незакоммиченных изменений задачи.`);
    }
    validated.push(trimmed);
  }
  return validated;
}

/**
 * Construct a server-authoritative recovery prompt strictly from `fixKind` and
 * server-verified `HandoffBlockInfo` (`dirtyFiles` / `branch.expected`), never from client text.
 */
export function buildSafeRecoveryFixPrompt(input: {
  fixKind: HandoffRecoveryFixKind;
  targetPaths: readonly string[];
  block: HandoffBlockInfo;
  fallbackBranch: string | null;
}): { prompt: string; validatedPaths: string[] } {
  const { fixKind, block, fallbackBranch } = input;
  switch (fixKind) {
    case 'commit_dirty': {
      const validatedPaths = validateRelativeTargetPaths(input.targetPaths, block.dirtyFiles);
      if (validatedPaths.length === 0) {
        throw new Error('Нет незакоммиченных файлов для коммита.');
      }
      const list = validatedPaths.map(p => `- ${p}`).join('\n');
      return {
        validatedPaths,
        prompt: [
          'Выполни безопасную фиксацию незакоммиченных изменений в текущей рабочей копии.',
          'Правила:',
          '1) Не переключай ветку и не выполняй git push.',
          '2) Добавь в индекс и закоммить ТОЛЬКО перечисленные файлы:',
          list,
          '3) Проверь `git status --short` и заверши работу.',
        ].join('\n'),
      };
    }
    case 'stash_dirty': {
      const validatedPaths = validateRelativeTargetPaths(input.targetPaths, block.dirtyFiles);
      if (validatedPaths.length === 0) {
        throw new Error('Нет незакоммиченных файлов для переноса в git stash.');
      }
      const list = validatedPaths.map(p => `- ${p}`).join('\n');
      return {
        validatedPaths,
        prompt: [
          'Убери указанные незакоммиченные изменения в `git stash` без переключения ветки.',
          'Файлы для stash:',
          list,
          'Используй `git stash push -u -m "aif-handoff recovery" -- <paths>` только для этих файлов и проверь `git status --short`.',
        ].join('\n'),
      };
    }
    case 'discard_dirty': {
      const validatedPaths = validateRelativeTargetPaths(input.targetPaths, block.dirtyFiles);
      if (validatedPaths.length === 0) {
        throw new Error('Нет грязных файлов для отката.');
      }
      const list = validatedPaths.map(p => `- ${p}`).join('\n');
      return {
        validatedPaths,
        prompt: [
          'Откати незакоммиченные изменения ТОЛЬКО в перечисленных файлах без переключения ветки:',
          list,
          'Для отслеживаемых файлов используй `git restore --staged --worktree -- <path>`, для неотслеживаемых — удали только указанный файл. Не трогай другие файлы.',
        ].join('\n'),
      };
    }
    case 'restore_branch': {
      const expectedBranch = block.branch?.expected ?? fallbackBranch;
      if (!expectedBranch) {
        throw new Error('Не известна ожидаемая ветка задачи для восстановления.');
      }
      return {
        validatedPaths: [],
        prompt: [
          `Восстанови рабочее дерево на ожидаемую ветку задачи \`${expectedBranch}\`.`,
          'Если локальная ветка существует — переключись на неё (`git checkout`). Если существует только на remote `origin` — создай локальную с трекингом.',
          'Не теряй незакоммиченные изменения (при необходимости перенеси через `git stash` и примени обратно).',
          `В конце проверь \`git branch --show-current\` — должна быть ветка \`${expectedBranch}\`.`,
        ].join('\n'),
      };
    }
    case 'repair_git_head':
      return {
        validatedPaths: [],
        prompt: [
          'Проверь состояние Git (`git status`, `git branch -a`, `git rev-parse --verify HEAD`).',
          'Устрани проблему с detached HEAD / отсутствующей базовой веткой или незавершённой Git-операцией без потери пользовательских данных.',
          'Убедись, что репозиторий находится на корректной ветке с валидным HEAD.',
        ].join('\n'),
      };
    default: {
      const _exhaustive: never = fixKind;
      throw new Error(`Unsupported fixKind: ${String(_exhaustive)}`);
    }
  }
}

/** Native Fast Fix execution on a `plan_ready` task (`hwaAssertCurrentBranch` + `looksLikeFullPlanUpdate`). */
export async function runNativeFastFix(input: {
  task: HydratedTaskRow;
  projectRoot: string;
  comment: string;
  beforeExecute?: () => Promise<void> | void;
  afterExecute?: () => Promise<void> | void;
  runGuardedPersist?: (persist: () => Promise<void>) => Promise<void>;
}): Promise<void> {
  const { task, projectRoot, comment, beforeExecute, afterExecute, runGuardedPersist } = input;
  const executionRoot = task.worktreePath ?? projectRoot;
  const configRefusal = await getProjectConfigRefusal(executionRoot);
  if (configRefusal) throw new Error(configRefusal);
  if (task.branchName && !task.isFix) {
    await assertCurrentBranch(executionRoot, task.branchName);
  }

  if (beforeExecute) {
    await beforeExecute();
  }

  const currentPlan = task.plan ?? '';
  const prompt = [
    'Update the implementation plan below based on the owner feedback.',
    'Return ONLY the FULL updated plan markdown (do not return partial diffs or explanations).',
    'Keep existing checklist structure (`- [ ]` / `- [x]`) intact.',
    '',
    `Task title: ${task.title}`,
    `Owner feedback: ${comment}`,
    '',
    'Current plan markdown:',
    currentPlan,
  ].join('\n');

  const { resultText } = await executeSubagentQuery({
    taskId: task.id,
    projectRoot: executionRoot,
    agentName: 'fast-fix',
    prompt,
    profileMode: 'plan',
    workflowKind: 'fast-fix',
    workflowSpec: createRuntimeWorkflowSpec({
      workflowKind: 'fast-fix',
      prompt,
      sessionReusePolicy: 'new_session',
    }),
  });

  if (afterExecute) {
    await afterExecute();
  }

  if (task.branchName && !task.isFix) {
    await assertCurrentBranch(executionRoot, task.branchName);
  }

  const normalized = normalizeMarkdownFence(resultText);
  if (!normalized || !looksLikeFullPlanUpdate(currentPlan, normalized)) {
    throw new Error('Fast Fix вернул неполный или некорректный план; текущий план сохранён.');
  }

  const doPersist = async () => {
    await persistTaskPlanForTask({
      taskId: task.id,
      planText: normalized,
      projectRoot: executionRoot,
      isFix: task.isFix,
      planPath: task.planPath ?? undefined,
      updatedAt: new Date().toISOString(),
    });
  };
  if (runGuardedPersist) {
    await runGuardedPersist(doPersist);
  } else {
    await doPersist();
  }
}

interface SidebarTaskMetaRow {
  id: string;
  status: HandoffUiStatus;
  auto_mode: number;
  paused: number;
  manual_review_required: number;
  auto_queue_commit_status: string | null;
}

function querySidebarTaskMeta(
  db: Database.Database,
  taskIds: readonly string[],
): Map<string, SidebarTaskMetaRow> {
  const result = new Map<string, SidebarTaskMetaRow>();
  if (taskIds.length === 0) return result;
  try {
    const placeholders = taskIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, status, auto_mode, paused, manual_review_required, auto_queue_commit_status
         FROM tasks
         WHERE id IN (${placeholders})`,
      )
      .all(...taskIds) as SidebarTaskMetaRow[];
    for (const row of rows) {
      result.set(row.id, row);
    }
  } catch {
    // tasks table may not be initialized yet
  }
  return result;
}

function queryLatestThreadLinksByOrigin(
  db: Database.Database,
  originThreadIds: readonly string[],
): Map<string, HandoffThreadLinkRow> {
  const result = new Map<string, HandoffThreadLinkRow>();
  if (originThreadIds.length === 0) return result;
  try {
    const placeholders = originThreadIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT * FROM aifh_thread_links
         WHERE origin_thread_id IN (${placeholders})
         ORDER BY origin_thread_id ASC, updated_at DESC`,
      )
      .all(...originThreadIds) as HandoffThreadLinkRow[];
    for (const row of rows) {
      if (!result.has(row.origin_thread_id)) {
        result.set(row.origin_thread_id, row);
      }
    }
  } catch {
    // aifh_thread_links may not be initialized yet
  }
  return result;
}

function resolveOwnHandoffSidebarBadge(
  bridgeView: HandoffThreadBridgeView,
  taskRow: SidebarTaskMetaRow | undefined,
): SidebarThreadStatusBadge | null {
  if (bridgeView.mode === 'off' || bridgeView.mode === 'stopped') return null;
  if (bridgeView.mode === 'armed' && !bridgeView.taskId) return null;

  const uiStatus: HandoffUiStatus =
    taskRow?.status ??
    bridgeView.taskStatus ??
    (bridgeView.mode === 'error' ? 'blocked_external' : 'grilling');
  if (uiStatus === 'verified' || uiStatus === 'stopped') return null;

  if (bridgeView.mode === 'stopping') {
    return { kind: 'handoff', tone: 'muted', label: 'Handoff · Стоп…', needsAttention: false };
  }

  const commitStatus = taskRow?.auto_queue_commit_status ?? null;
  if (uiStatus === 'done' && (commitStatus === 'pending' || commitStatus === 'running')) {
    return { kind: 'handoff', tone: 'live', label: 'Handoff · Коммит…', needsAttention: false };
  }
  if (uiStatus === 'done' && commitStatus === 'failed') {
    return { kind: 'handoff', tone: 'warning', label: 'Handoff · Ошибка коммита', needsAttention: true };
  }

  const paused = Boolean(taskRow?.paused);
  if (uiStatus === 'blocked_external' || paused) {
    return {
      kind: 'handoff',
      tone: 'warning',
      label: paused ? 'Handoff · Пауза' : 'Handoff · Блок',
      needsAttention: true,
    };
  }

  const autoMode = taskRow ? Boolean(taskRow.auto_mode) : bridgeView.autoMode;
  const manualReviewRequired = uiStatus === 'review' && Boolean(taskRow?.manual_review_required);
  const grillingAwaitingReply =
    uiStatus === 'grilling' &&
    (Boolean(bridgeView.grillingTurnHasQuestion) || bridgeView.grillingStallKind !== null);
  const needsAttention =
    (uiStatus === 'plan_ready' && !autoMode) ||
    grillingAwaitingReply ||
    manualReviewRequired ||
    uiStatus === 'done' ||
    bridgeView.mode === 'error';
  if (needsAttention) {
    return { kind: 'handoff', tone: 'accent', label: 'Handoff · Решение', needsAttention: true };
  }

  return { kind: 'handoff', tone: 'live', label: 'Handoff', needsAttention: false };
}

function resolveLinkedOriginSidebarBadge(
  db: Database.Database,
  linkRow: HandoffThreadLinkRow,
  handoffBridgeView: HandoffThreadBridgeView,
): SidebarThreadStatusBadge | null {
  const linked = buildHandoffLinkedRunView(db, linkRow, handoffBridgeView);
  if (!linked || linked.status === 'verified' || linked.status === 'stopped') {
    return null;
  }
  const commitFailed = linked.status === 'done' && linked.commitStatus === 'failed';
  if (linked.needsAttention || linked.status === 'blocked_external' || commitFailed) {
    return { kind: 'linked', tone: 'warning', label: 'Handoff · Решение', needsAttention: true };
  }
  return { kind: 'linked', tone: 'live', label: 'Handoff', needsAttention: false };
}

/** Resolve lightweight Handoff sidebar badges for up to 200 unique thread IDs without SDK or host RPC calls. */
export function buildSidebarThreadStatuses(
  db: Database.Database,
  threadBridge: { view(threadId: string): HandoffThreadBridgeView },
  threadIds: readonly string[],
): Record<string, SidebarThreadStatusBadge | null> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of threadIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
    if (uniqueIds.length >= 200) break;
  }
  if (uniqueIds.length === 0) return {};

  const bridgeViews = new Map<string, HandoffThreadBridgeView>();
  const ownTaskIds: string[] = [];
  const originCandidateIds: string[] = [];

  for (const id of uniqueIds) {
    const view = threadBridge.view(id);
    bridgeViews.set(id, view);
    const isOwnCandidate = view.mode !== 'off' && !(view.mode === 'armed' && !view.taskId);
    if (isOwnCandidate) {
      if (view.taskId) ownTaskIds.push(view.taskId);
    } else {
      originCandidateIds.push(id);
    }
  }

  const taskMetaById = querySidebarTaskMeta(db, [...new Set(ownTaskIds)]);
  const linksByOrigin = queryLatestThreadLinksByOrigin(db, originCandidateIds);

  const statuses: Record<string, SidebarThreadStatusBadge | null> = {};
  for (const id of uniqueIds) {
    const bridgeView = bridgeViews.get(id)!;
    const isOwnCandidate = bridgeView.mode !== 'off' && !(bridgeView.mode === 'armed' && !bridgeView.taskId);
    if (isOwnCandidate) {
      const taskRow = bridgeView.taskId ? taskMetaById.get(bridgeView.taskId) : undefined;
      statuses[id] = resolveOwnHandoffSidebarBadge(bridgeView, taskRow);
      continue;
    }

    const linkRow = linksByOrigin.get(id);
    if (linkRow) {
      statuses[id] = resolveLinkedOriginSidebarBadge(
        db,
        linkRow,
        threadBridge.view(linkRow.handoff_thread_id),
      );
      continue;
    }

    statuses[id] = null;
  }
  return statuses;
}
