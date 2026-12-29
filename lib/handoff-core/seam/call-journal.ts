import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { PluginBbSdk, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import type { RuntimeErrorCategory } from "../runtime/errors.js";
import { endsWithOffload } from "./stage-hold.js";

export type ProviderErrorInfo = NonNullable<PluginTurnFailedEvent["errorInfo"]>;
export type ProviderRateLimitState = NonNullable<PluginTurnFailedEvent["rateLimits"]>;
export type ThreadEventRow = Awaited<ReturnType<PluginBbSdk["threads"]["events"]["list"]>>[number];

export type RuntimeCallState =
  | "prepared"
  | "dispatch_unknown"
  | "running"
  | "stop_pending"
  | "completed"
  | "failed"
  | "cancelled"
  | "uncertain";

export interface HandoffBlockInfo {
  category: RuntimeErrorCategory;
  adapterCode?: string;
  httpStatus?: number | null;
  providerCode?: string | null;
  resetAt?: string | null;
  retryAfterSeconds?: number | null;
  manualHold?: boolean;
  message: string;
  updatedAt: string;
}

export interface BbFailure {
  op:
    | "providers_list"
    | "providers_models"
    | "skill_resolve"
    | "spawn"
    | "send"
    | "turn_rejected"
    | "provider_error"
    | "system_error"
    | "thread_interrupted"
    | "turn_completed"
    | "stop"
    | "events_list"
    | "thread_get"
    | "retry_check";
  requestId?: string | null;
  turnId?: string | null;
  delivery?: "sent" | "queued" | "not_sent" | "unknown" | null;
  providerCategory?: ProviderErrorInfo["category"] | null;
  providerCode?: string | null;
  httpStatus?: number | null;
  interruptedReason?: string | null;
  interruptedCause?: string | null;
  turnStatus?: "failed" | "interrupted" | null;
  willRetry?: boolean | null;
  resetAt?: string | null;
  rateLimits?: ProviderRateLimitState | null;
  message: string;
  detail?: string | null;
  seq?: number | null;
}

export interface RuntimeCallRecord {
  callId: string;
  taskId: string;
  stageAttemptId: string;
  workflowKind: string;
  logicalSlot: string;
  iteration: number;
  bbThreadId: string | null;
  environmentId: string;
  switchedEnvironmentId: string | null;
  providerId: string;
  model: string;
  reasoningLevel: string | null;
  serviceTier: string | null;
  rootRequestId: string | null;
  turnId: string | null;
  pendingEnvSwitchTurnId: string | null;
  confirmedEnvSwitchCount: number;
  providerThreadId: string | null;
  marker: string;
  cursorSeq: number;
  state: RuntimeCallState;
  stopRequested: boolean;
  archivedAt: string | null;
  archiveSkippedAt: string | null;
  resultText: string | null;
  errorJson: string | null;
  blockInfoJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadIntakeRecord {
  id: string;
  parentThreadId: string;
  activation: string;
  rootRequestId: string | null;
  taskId: string | null;
  route: string;
  state: string;
  cursorSeq: number;
  briefJson: string | null;
  errorText: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RuntimeCallDbRow {
  call_id: string;
  task_id: string;
  stage_attempt_id: string;
  workflow_kind: string;
  logical_slot: string;
  iteration: number;
  bb_thread_id: string | null;
  environment_id: string;
  switched_environment_id: string | null;
  provider_id: string;
  model: string;
  reasoning_level: string | null;
  service_tier: string | null;
  root_request_id: string | null;
  turn_id: string | null;
  pending_env_switch_turn_id: string | null;
  confirmed_env_switch_count: number | null;
  provider_thread_id: string | null;
  marker: string;
  cursor_seq: number;
  state: RuntimeCallState;
  stop_requested: number;
  archived_at: string | null;
  archive_skipped_at?: string | null;
  result_text: string | null;
  error_json: string | null;
  block_info_json: string | null;
  created_at: string;
  updated_at: string;
}

interface ThreadIntakeDbRow {
  id: string;
  parent_thread_id: string;
  activation: string;
  root_request_id: string | null;
  task_id: string | null;
  route: string;
  state: string;
  cursor_seq: number;
  brief_json: string | null;
  error_text: string | null;
  created_at: string;
  updated_at: string;
}

function rowToRuntimeCall(row: RuntimeCallDbRow): RuntimeCallRecord {
  return {
    callId: row.call_id,
    taskId: row.task_id,
    stageAttemptId: row.stage_attempt_id,
    workflowKind: row.workflow_kind,
    logicalSlot: row.logical_slot,
    iteration: row.iteration,
    bbThreadId: row.bb_thread_id,
    environmentId: row.environment_id,
    switchedEnvironmentId: row.switched_environment_id ?? null,
    providerId: row.provider_id,
    model: row.model,
    reasoningLevel: row.reasoning_level,
    serviceTier: row.service_tier,
    rootRequestId: row.root_request_id,
    turnId: row.turn_id,
    pendingEnvSwitchTurnId: row.pending_env_switch_turn_id ?? null,
    confirmedEnvSwitchCount: row.confirmed_env_switch_count ?? 0,
    providerThreadId: row.provider_thread_id,
    marker: row.marker,
    cursorSeq: row.cursor_seq,
    state: row.state,
    stopRequested: row.stop_requested === 1,
    archivedAt: row.archived_at,
    archiveSkippedAt: row.archive_skipped_at ?? null,
    resultText: row.result_text,
    errorJson: row.error_json,
    blockInfoJson: row.block_info_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToThreadIntake(row: ThreadIntakeDbRow): ThreadIntakeRecord {
  return {
    id: row.id,
    parentThreadId: row.parent_thread_id,
    activation: row.activation,
    rootRequestId: row.root_request_id,
    taskId: row.task_id,
    route: row.route,
    state: row.state,
    cursorSeq: row.cursor_seq,
    briefJson: row.brief_json,
    errorText: row.error_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function ensureColumn(
  sqlite: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === column)) {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Create durable runtime call journal and parent thread intake tables if absent.
 */
export function ensureRuntimeJournalTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS aifh_runtime_calls (
      call_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      stage_attempt_id TEXT NOT NULL,
      workflow_kind TEXT NOT NULL,
      logical_slot TEXT NOT NULL,
      iteration INTEGER NOT NULL,
      bb_thread_id TEXT,
      environment_id TEXT NOT NULL,
      switched_environment_id TEXT,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      reasoning_level TEXT,
      service_tier TEXT,
      root_request_id TEXT,
      turn_id TEXT,
      pending_env_switch_turn_id TEXT,
      confirmed_env_switch_count INTEGER NOT NULL DEFAULT 0,
      provider_thread_id TEXT,
      marker TEXT NOT NULL,
      cursor_seq INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      stop_requested INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      archive_skipped_at TEXT,
      result_text TEXT,
      error_json TEXT,
      block_info_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(stage_attempt_id, workflow_kind, logical_slot, iteration)
    );
    CREATE INDEX IF NOT EXISTS idx_aifh_runtime_calls_task
      ON aifh_runtime_calls (task_id, state);
    CREATE INDEX IF NOT EXISTS idx_aifh_runtime_calls_thread
      ON aifh_runtime_calls (bb_thread_id);
    CREATE INDEX IF NOT EXISTS idx_aifh_runtime_calls_slot
      ON aifh_runtime_calls (stage_attempt_id, workflow_kind, logical_slot, iteration);

    CREATE TABLE IF NOT EXISTS aifh_thread_intake (
      id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      activation TEXT NOT NULL,
      root_request_id TEXT,
      task_id TEXT,
      route TEXT NOT NULL,
      state TEXT NOT NULL,
      cursor_seq INTEGER NOT NULL DEFAULT 0,
      brief_json TEXT,
      error_text TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aifh_thread_intake_parent
      ON aifh_thread_intake (parent_thread_id, activation);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_aifh_thread_intake_root
      ON aifh_thread_intake (parent_thread_id, activation, root_request_id)
      WHERE root_request_id IS NOT NULL;
  `);

  ensureColumn(sqlite, "aifh_runtime_calls", "switched_environment_id", "TEXT");
  ensureColumn(sqlite, "aifh_runtime_calls", "pending_env_switch_turn_id", "TEXT");
  ensureColumn(sqlite, "aifh_runtime_calls", "confirmed_env_switch_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(sqlite, "aifh_runtime_calls", "archive_skipped_at", "TEXT");
}

export interface CreateRuntimeCallInput {
  callId?: string;
  taskId: string;
  stageAttemptId: string;
  workflowKind: string;
  logicalSlot: string;
  iteration: number;
  bbThreadId?: string | null;
  environmentId: string;
  switchedEnvironmentId?: string | null;
  providerId: string;
  model: string;
  reasoningLevel?: string | null;
  serviceTier?: string | null;
  rootRequestId?: string | null;
  turnId?: string | null;
  pendingEnvSwitchTurnId?: string | null;
  confirmedEnvSwitchCount?: number;
  providerThreadId?: string | null;
  marker: string;
  cursorSeq?: number;
  state: RuntimeCallState;
  stopRequested?: boolean;
  now?: string;
}

export function createRuntimeCall(
  sqlite: Database.Database,
  input: CreateRuntimeCallInput,
): RuntimeCallRecord {
  ensureRuntimeJournalTables(sqlite);
  const callId = input.callId ?? `call_${randomUUID()}`;
  const now = input.now ?? new Date().toISOString();

  sqlite
    .prepare(
      `
      INSERT INTO aifh_runtime_calls (
        call_id, task_id, stage_attempt_id, workflow_kind, logical_slot, iteration,
        bb_thread_id, environment_id, switched_environment_id, provider_id, model,
        reasoning_level, service_tier, root_request_id, turn_id, pending_env_switch_turn_id,
        confirmed_env_switch_count, provider_thread_id, marker, cursor_seq,
        state, stop_requested, archived_at, archive_skipped_at, result_text, error_json, block_info_json,
        created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)
      `,
    )
    .run(
      callId,
      input.taskId,
      input.stageAttemptId,
      input.workflowKind,
      input.logicalSlot,
      input.iteration,
      input.bbThreadId ?? null,
      input.environmentId,
      input.switchedEnvironmentId ?? null,
      input.providerId,
      input.model,
      input.reasoningLevel ?? null,
      input.serviceTier ?? null,
      input.rootRequestId ?? null,
      input.turnId ?? null,
      input.pendingEnvSwitchTurnId ?? null,
      input.confirmedEnvSwitchCount ?? 0,
      input.providerThreadId ?? null,
      input.marker,
      input.cursorSeq ?? 0,
      input.state,
      input.stopRequested ? 1 : 0,
      now,
      now,
    );

  return getRuntimeCallById(sqlite, callId)!;
}

export function getRuntimeCallById(
  sqlite: Database.Database,
  callId: string,
): RuntimeCallRecord | null {
  ensureRuntimeJournalTables(sqlite);
  const row = sqlite
    .prepare("SELECT * FROM aifh_runtime_calls WHERE call_id = ?")
    .get(callId) as RuntimeCallDbRow | undefined;
  return row ? rowToRuntimeCall(row) : null;
}

export function getRuntimeCallBySlot(
  sqlite: Database.Database,
  slot: {
    stageAttemptId: string;
    workflowKind: string;
    logicalSlot: string;
    iteration: number;
  },
): RuntimeCallRecord | null {
  ensureRuntimeJournalTables(sqlite);
  const row = sqlite
    .prepare(
      `
      SELECT * FROM aifh_runtime_calls
      WHERE stage_attempt_id = ? AND workflow_kind = ? AND logical_slot = ? AND iteration = ?
      `,
    )
    .get(slot.stageAttemptId, slot.workflowKind, slot.logicalSlot, slot.iteration) as
    | RuntimeCallDbRow
    | undefined;
  return row ? rowToRuntimeCall(row) : null;
}

export function findInFlightCallBySlot(
  sqlite: Database.Database,
  slot: {
    stageAttemptId: string;
    workflowKind: string;
    logicalSlot: string;
  },
): RuntimeCallRecord | null {
  ensureRuntimeJournalTables(sqlite);
  const row = sqlite
    .prepare(
      `
      SELECT * FROM aifh_runtime_calls
      WHERE stage_attempt_id = ?
        AND workflow_kind = ?
        AND logical_slot = ?
        AND state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending')
      ORDER BY iteration DESC
      LIMIT 1
      `,
    )
    .get(slot.stageAttemptId, slot.workflowKind, slot.logicalSlot) as
    | RuntimeCallDbRow
    | undefined;
  return row ? rowToRuntimeCall(row) : null;
}

export function listCompletedCallsBySlot(
  sqlite: Database.Database,
  slot: {
    stageAttemptId: string;
    workflowKind: string;
    logicalSlot: string;
  },
): RuntimeCallRecord[] {
  ensureRuntimeJournalTables(sqlite);
  const rows = sqlite
    .prepare(
      `
      SELECT * FROM aifh_runtime_calls
      WHERE stage_attempt_id = ?
        AND workflow_kind = ?
        AND logical_slot = ?
        AND state = 'completed'
        AND result_text IS NOT NULL
      ORDER BY iteration ASC
      `,
    )
    .all(slot.stageAttemptId, slot.workflowKind, slot.logicalSlot) as RuntimeCallDbRow[];
  return rows.map(rowToRuntimeCall);
}

export function hasCompletedCallsForAttempt(
  sqlite: Database.Database,
  stageAttemptId: string,
): boolean {
  ensureRuntimeJournalTables(sqlite);
  const row = sqlite
    .prepare(
      `
      SELECT 1 AS found FROM aifh_runtime_calls
      WHERE stage_attempt_id = ?
        AND state = 'completed'
        AND result_text IS NOT NULL
      LIMIT 1
      `,
    )
    .get(stageAttemptId) as { found: number } | undefined;
  return Boolean(row?.found);
}

export function getNextCallIteration(
  sqlite: Database.Database,
  slot: {
    stageAttemptId: string;
    workflowKind: string;
    logicalSlot: string;
  },
): number {
  ensureRuntimeJournalTables(sqlite);
  const row = sqlite
    .prepare(
      `
      SELECT MAX(iteration) AS max_iter FROM aifh_runtime_calls
      WHERE stage_attempt_id = ? AND workflow_kind = ? AND logical_slot = ?
      `,
    )
    .get(slot.stageAttemptId, slot.workflowKind, slot.logicalSlot) as
    | { max_iter: number | null }
    | undefined;
  return (row?.max_iter ?? 0) + 1;
}

export interface UpdateRuntimeCallPatch {
  bbThreadId?: string | null;
  switchedEnvironmentId?: string | null;
  rootRequestId?: string | null;
  turnId?: string | null;
  pendingEnvSwitchTurnId?: string | null;
  confirmedEnvSwitchCount?: number;
  providerThreadId?: string | null;
  cursorSeq?: number;
  state?: RuntimeCallState;
  stopRequested?: boolean;
  archivedAt?: string | null;
  archiveSkippedAt?: string | null;
  resultText?: string | null;
  errorJson?: string | null;
  blockInfoJson?: string | null;
  now?: string;
}

export function updateRuntimeCall(
  sqlite: Database.Database,
  callId: string,
  patch: UpdateRuntimeCallPatch,
): RuntimeCallRecord | null {
  ensureRuntimeJournalTables(sqlite);
  const sets: string[] = [];
  const values: unknown[] = [];

  if (patch.bbThreadId !== undefined) {
    sets.push("bb_thread_id = ?");
    values.push(patch.bbThreadId);
  }
  if (patch.switchedEnvironmentId !== undefined) {
    sets.push("switched_environment_id = ?");
    values.push(patch.switchedEnvironmentId);
  }
  if (patch.rootRequestId !== undefined) {
    sets.push("root_request_id = ?");
    values.push(patch.rootRequestId);
  }
  if (patch.turnId !== undefined) {
    sets.push("turn_id = ?");
    values.push(patch.turnId);
  }
  if (patch.pendingEnvSwitchTurnId !== undefined) {
    sets.push("pending_env_switch_turn_id = ?");
    values.push(patch.pendingEnvSwitchTurnId);
  }
  if (patch.confirmedEnvSwitchCount !== undefined) {
    sets.push("confirmed_env_switch_count = ?");
    values.push(patch.confirmedEnvSwitchCount);
  }
  if (patch.providerThreadId !== undefined) {
    sets.push("provider_thread_id = ?");
    values.push(patch.providerThreadId);
  }
  if (patch.cursorSeq !== undefined) {
    sets.push("cursor_seq = MAX(cursor_seq, ?)");
    values.push(patch.cursorSeq);
  }
  if (patch.state !== undefined) {
    sets.push("state = ?");
    values.push(patch.state);
  }
  if (patch.stopRequested !== undefined) {
    sets.push("stop_requested = ?");
    values.push(patch.stopRequested ? 1 : 0);
  }
  if (patch.archivedAt !== undefined) {
    sets.push("archived_at = ?");
    values.push(patch.archivedAt);
  }
  if (patch.archiveSkippedAt !== undefined) {
    sets.push("archive_skipped_at = ?");
    values.push(patch.archiveSkippedAt);
  }
  if (patch.resultText !== undefined) {
    sets.push("result_text = ?");
    values.push(patch.resultText);
  }
  if (patch.errorJson !== undefined) {
    sets.push("error_json = ?");
    values.push(patch.errorJson);
  }
  if (patch.blockInfoJson !== undefined) {
    sets.push("block_info_json = ?");
    values.push(patch.blockInfoJson);
  }

  sets.push("updated_at = ?");
  values.push(patch.now ?? new Date().toISOString());
  values.push(callId);

  sqlite
    .prepare(`UPDATE aifh_runtime_calls SET ${sets.join(", ")} WHERE call_id = ?`)
    .run(...values);

  return getRuntimeCallById(sqlite, callId);
}

/**
 * Atomically prepare or transition a call to `dispatch_unknown` before calling BB `spawn`/`send`.
 */
export function beginCallDispatch(
  sqlite: Database.Database,
  input: Omit<CreateRuntimeCallInput, "state">,
): RuntimeCallRecord {
  ensureRuntimeJournalTables(sqlite);
  return sqlite.transaction(() => {
    const existing = getRuntimeCallBySlot(sqlite, {
      stageAttemptId: input.stageAttemptId,
      workflowKind: input.workflowKind,
      logicalSlot: input.logicalSlot,
      iteration: input.iteration,
    });
    if (existing) {
      return updateRuntimeCall(sqlite, existing.callId, {
        state: existing.stopRequested ? "stop_pending" : "dispatch_unknown",
        bbThreadId: input.bbThreadId ?? existing.bbThreadId,
        cursorSeq: input.cursorSeq ?? existing.cursorSeq,
        now: input.now,
      })!;
    }
    return createRuntimeCall(sqlite, {
      ...input,
      state: "dispatch_unknown",
    });
  })();
}

/**
 * Persist `bb_thread_id` right after `threads.spawn` returns, preserving `stop_pending` if already requested.
 */
export function bindCallThreadId(
  sqlite: Database.Database,
  callId: string,
  bbThreadId: string,
  now?: string,
): RuntimeCallRecord | null {
  ensureRuntimeJournalTables(sqlite);
  return sqlite.transaction(() => {
    const current = getRuntimeCallById(sqlite, callId);
    if (!current) return null;
    const nextState: RuntimeCallState = current.stopRequested ? "stop_pending" : "running";
    return updateRuntimeCall(sqlite, callId, {
      bbThreadId,
      state: nextState,
      now,
    });
  })();
}

export function listActiveCallsForTask(
  sqlite: Database.Database,
  taskId: string,
): RuntimeCallRecord[] {
  ensureRuntimeJournalTables(sqlite);
  const rows = sqlite
    .prepare(
      `
      SELECT * FROM aifh_runtime_calls
      WHERE task_id = ?
        AND state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending')
      ORDER BY created_at ASC
      `,
    )
    .all(taskId) as RuntimeCallDbRow[];
  return rows.map(rowToRuntimeCall);
}

export function listInFlightCalls(sqlite: Database.Database): RuntimeCallRecord[] {
  ensureRuntimeJournalTables(sqlite);
  const rows = sqlite
    .prepare(
      `
      SELECT * FROM aifh_runtime_calls
      WHERE state IN ('dispatch_unknown', 'running', 'stop_pending')
      ORDER BY created_at ASC
      `,
    )
    .all() as RuntimeCallDbRow[];
  return rows.map(rowToRuntimeCall);
}

export function listCallsForTask(
  sqlite: Database.Database,
  taskId: string,
): RuntimeCallRecord[] {
  ensureRuntimeJournalTables(sqlite);
  const rows = sqlite
    .prepare("SELECT * FROM aifh_runtime_calls WHERE task_id = ? ORDER BY created_at ASC")
    .all(taskId) as RuntimeCallDbRow[];
  return rows.map(rowToRuntimeCall);
}

export function findReusableChildThreadCall(
  sqlite: Database.Database,
  criteria: {
    taskId: string;
    providerId: string;
    model: string;
    environmentId: string;
    reasoningLevel?: string | null;
    serviceTier?: string | null;
    bbThreadId?: string | null;
  },
): RuntimeCallRecord | null {
  ensureRuntimeJournalTables(sqlite);
  const params: unknown[] = [
    criteria.taskId,
    criteria.providerId,
    criteria.model,
    criteria.environmentId,
  ];
  let threadClause = "";
  if (criteria.bbThreadId) {
    threadClause = " AND bb_thread_id = ?";
    params.push(criteria.bbThreadId);
  }
  const rows = sqlite
    .prepare(
      `
      SELECT * FROM aifh_runtime_calls
      WHERE task_id = ?
        AND provider_id = ?
        AND model = ?
        AND environment_id = ?
        AND state = 'completed'
        AND stop_requested = 0
        AND archived_at IS NULL
        AND bb_thread_id IS NOT NULL
        ${threadClause}
      ORDER BY updated_at DESC
      `,
    )
    .all(...params) as RuntimeCallDbRow[];

  for (const row of rows) {
    const call = rowToRuntimeCall(row);
    const activeOnThread = sqlite
      .prepare(
        `
        SELECT 1 FROM aifh_runtime_calls
        WHERE bb_thread_id = ?
          AND state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending', 'uncertain')
        LIMIT 1
        `,
      )
      .get(call.bbThreadId);
    if (activeOnThread) continue;
    if ((call.reasoningLevel ?? null) !== (criteria.reasoningLevel ?? null)) continue;
    if ((call.serviceTier ?? null) !== (criteria.serviceTier ?? null)) continue;
    return call;
  }

  return null;
}

export function listUnarchivedFinishedCalls(sqlite: Database.Database): RuntimeCallRecord[] {
  ensureRuntimeJournalTables(sqlite);
  const rows = sqlite
    .prepare(
      `
      SELECT * FROM aifh_runtime_calls
      WHERE state IN ('completed', 'failed', 'cancelled')
        AND archived_at IS NULL
        AND archive_skipped_at IS NULL
        AND bb_thread_id IS NOT NULL
      ORDER BY updated_at ASC
      `,
    )
    .all() as RuntimeCallDbRow[];
  return rows.map(rowToRuntimeCall);
}

export function markCallArchived(
  sqlite: Database.Database,
  callId: string,
  archivedAt = new Date().toISOString(),
): RuntimeCallRecord | null {
  return updateRuntimeCall(sqlite, callId, { archivedAt, now: archivedAt });
}

export function markCallArchiveSkipped(
  sqlite: Database.Database,
  callId: string,
  skippedAt = new Date().toISOString(),
): RuntimeCallRecord | null {
  return updateRuntimeCall(sqlite, callId, { archiveSkippedAt: skippedAt, now: skippedAt });
}

export interface UpsertThreadIntakeInput {
  id: string;
  parentThreadId: string;
  activation: string;
  rootRequestId?: string | null;
  taskId?: string | null;
  route: string;
  state: string;
  cursorSeq?: number;
  briefJson?: string | null;
  errorText?: string | null;
  now?: string;
}

export function upsertThreadIntake(
  sqlite: Database.Database,
  input: UpsertThreadIntakeInput,
): ThreadIntakeRecord {
  ensureRuntimeJournalTables(sqlite);
  const now = input.now ?? new Date().toISOString();
  sqlite
    .prepare(
      `
      INSERT INTO aifh_thread_intake (
        id, parent_thread_id, activation, root_request_id, task_id,
        route, state, cursor_seq, brief_json, error_text, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        root_request_id = COALESCE(excluded.root_request_id, aifh_thread_intake.root_request_id),
        task_id = COALESCE(excluded.task_id, aifh_thread_intake.task_id),
        route = excluded.route,
        state = excluded.state,
        cursor_seq = MAX(aifh_thread_intake.cursor_seq, excluded.cursor_seq),
        brief_json = COALESCE(excluded.brief_json, aifh_thread_intake.brief_json),
        error_text = excluded.error_text,
        updated_at = excluded.updated_at
      `,
    )
    .run(
      input.id,
      input.parentThreadId,
      input.activation,
      input.rootRequestId ?? null,
      input.taskId ?? null,
      input.route,
      input.state,
      input.cursorSeq ?? 0,
      input.briefJson ?? null,
      input.errorText ?? null,
      now,
      now,
    );

  return getThreadIntakeById(sqlite, input.id)!;
}

export function getThreadIntakeById(
  sqlite: Database.Database,
  id: string,
): ThreadIntakeRecord | null {
  ensureRuntimeJournalTables(sqlite);
  const row = sqlite
    .prepare("SELECT * FROM aifh_thread_intake WHERE id = ?")
    .get(id) as ThreadIntakeDbRow | undefined;
  return row ? rowToThreadIntake(row) : null;
}

export function getThreadIntakeByParentAndRoot(
  sqlite: Database.Database,
  parentThreadId: string,
  activation: string,
  rootRequestId: string,
): ThreadIntakeRecord | null {
  ensureRuntimeJournalTables(sqlite);
  const row = sqlite
    .prepare(
      `
      SELECT * FROM aifh_thread_intake
      WHERE parent_thread_id = ? AND activation = ? AND root_request_id = ?
      `,
    )
    .get(parentThreadId, activation, rootRequestId) as ThreadIntakeDbRow | undefined;
  return row ? rowToThreadIntake(row) : null;
}

export function listThreadIntakesByParent(
  sqlite: Database.Database,
  parentThreadId: string,
): ThreadIntakeRecord[] {
  ensureRuntimeJournalTables(sqlite);
  const rows = sqlite
    .prepare(
      "SELECT * FROM aifh_thread_intake WHERE parent_thread_id = ? ORDER BY created_at ASC",
    )
    .all(parentThreadId) as ThreadIntakeDbRow[];
  return rows.map(rowToThreadIntake);
}

// ---------------------------------------------------------------------------
// Pure Event Reducer
// ---------------------------------------------------------------------------

export interface CallReducerExecutionSnapshot {
  model: string;
  reasoningLevel: string;
  serviceTier: string;
  permissionMode: string;
  source: string;
  requestId: string;
}

export interface CallModelFallbackEvent {
  originalModel: string;
  fallbackModel: string;
  reason: "provider" | "refusal";
  message: string;
  seq: number;
}

export interface CallReducerTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface CallReducerState {
  marker: string;
  minSeq: number;
  cursorSeq: number;
  bbThreadId: string | null;
  rootRequestId: string | null;
  turnId: string | null;
  activeTurnId: string | null;
  providerThreadId: string | null;
  requestGraph: Record<string, string | null>;
  rejectedRequestIds: string[];
  acceptedTurnIds: string[];
  completedTurnIds: string[];
  turnStatuses: Record<string, "completed" | "failed" | "interrupted">;
  agentMessagesByTurn: Record<string, string[]>;
  pendingThreadScopeRequestId: string | null;
  finalResultTurnId: string | null;
  finalResultText: string | null;
  /** When the turn that gave the result ended. */
  finalResultAt: number | null;
  /** The last owned turn ended but the agent said it goes on in the next one: no result yet. */
  openTurn: { turnId: string; endedAt: number } | null;
  /** Turns that began after an earlier turn of this call had ended, whoever caused them. */
  followUpTurnIds: string[];
  competingCompletedTurnIds: string[];
  ambiguousRoot: boolean;
  cycleDetected: boolean;
  foreignActivityDetected: boolean;
  confirmedForeignActivity: boolean;
  foreignTurnCompletedAfterLastOwned: boolean;
  activeForeignTurnId: string | null;
  failures: BbFailure[];
  lastFailureAt: number | null;
  /** A retry of a failed turn that bb has sent but whose turn has not started yet. */
  pendingRetryRequestId: string | null;
  /** Time between failed turns and their retries: waiting, not work. */
  retryWaitedMs: number;
  latestRateLimits: ProviderRateLimitState | null;
  latestRateLimitsAt: number | null;
  latestExecution: CallReducerExecutionSnapshot | null;
  modelFallbacks: CallModelFallbackEvent[];
  latestTokenUsage: CallReducerTokenUsage | null;
  hasProviderActivity: boolean;
  lastActivitySeq: number;
  lastFailureSeq: number;
  lastInterruptedReason: string | null;
  lastInterruptedCause: string | null;
  envSwitchRequestedTurnIds: string[];
  pendingEnvSwitchContinuationTurnId: string | null;
  pendingEnvSwitchRequestIds: string[];
  envSwitchContinuationRequestIds: string[];
  lastEnvSwitchTargetPath: string | null;
}

export type CallEventReducerState = CallReducerState;

export interface CreateInitialCallReducerStateInput {
  marker: string;
  minSeq?: number;
  cursorSeq?: number;
  bbThreadId?: string | null;
  rootRequestId?: string | null;
  turnId?: string | null;
  providerThreadId?: string | null;
  pendingEnvSwitchContinuationTurnId?: string | null;
}

export function createInitialCallReducerState(
  input: CreateInitialCallReducerStateInput,
): CallReducerState {
  const requestGraph: Record<string, string | null> = {};
  if (input.rootRequestId) {
    requestGraph[input.rootRequestId] = null;
  }
  const acceptedTurnIds = input.turnId ? [input.turnId] : [];
  return {
    marker: input.marker,
    minSeq: input.minSeq ?? 0,
    cursorSeq: Math.max(input.cursorSeq ?? 0, input.minSeq ?? 0),
    bbThreadId: input.bbThreadId ?? null,
    rootRequestId: input.rootRequestId ?? null,
    turnId: input.turnId ?? null,
    activeTurnId: null,
    providerThreadId: input.providerThreadId ?? null,
    requestGraph,
    rejectedRequestIds: [],
    acceptedTurnIds,
    completedTurnIds: [],
    turnStatuses: {},
    agentMessagesByTurn: {},
    pendingThreadScopeRequestId: null,
    finalResultTurnId: null,
    finalResultText: null,
    finalResultAt: null,
    openTurn: null,
    followUpTurnIds: [],
    competingCompletedTurnIds: [],
    ambiguousRoot: false,
    cycleDetected: false,
    foreignActivityDetected: false,
    confirmedForeignActivity: false,
    foreignTurnCompletedAfterLastOwned: false,
    activeForeignTurnId: null,
    failures: [],
    lastFailureAt: null,
    pendingRetryRequestId: null,
    retryWaitedMs: 0,
    latestRateLimits: null,
    latestRateLimitsAt: null,
    latestExecution: null,
    modelFallbacks: [],
    latestTokenUsage: null,
    hasProviderActivity: false,
    lastActivitySeq: 0,
    lastFailureSeq: 0,
    lastInterruptedReason: null,
    lastInterruptedCause: null,
    envSwitchRequestedTurnIds: [],
    pendingEnvSwitchContinuationTurnId: input.pendingEnvSwitchContinuationTurnId ?? null,
    pendingEnvSwitchRequestIds: [],
    envSwitchContinuationRequestIds: [],
    lastEnvSwitchTargetPath: null,
  };
}

function cloneReducerState(state: CallReducerState): CallReducerState {
  const agentMessagesByTurn: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(state.agentMessagesByTurn)) {
    agentMessagesByTurn[k] = [...v];
  }
  return {
    ...state,
    requestGraph: { ...state.requestGraph },
    rejectedRequestIds: [...state.rejectedRequestIds],
    acceptedTurnIds: [...state.acceptedTurnIds],
    completedTurnIds: [...state.completedTurnIds],
    turnStatuses: { ...state.turnStatuses },
    agentMessagesByTurn,
    followUpTurnIds: [...state.followUpTurnIds],
    competingCompletedTurnIds: [...state.competingCompletedTurnIds],
    failures: [...state.failures],
    modelFallbacks: [...state.modelFallbacks],
    latestTokenUsage: state.latestTokenUsage ? { ...state.latestTokenUsage } : null,
    envSwitchRequestedTurnIds: [...state.envSwitchRequestedTurnIds],
    pendingEnvSwitchRequestIds: [...state.pendingEnvSwitchRequestIds],
    envSwitchContinuationRequestIds: [...state.envSwitchContinuationRequestIds],
  };
}

/**
 * Return `true` when an `item/completed` payload represents a successful top-level
 * `update_environment_directory` invocation (either direct tool call or Pi `codemode`).
 */
export function isSuccessfulEnvDirectoryUpdateToolCall(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  if (record.type !== "toolCall") return false;
  if (record.parentToolCallId) return false;
  if (record.status !== "completed") return false;
  if (record.error) return false;

  const tool = typeof record.tool === "string" ? record.tool : "";
  if (
    tool === "update_environment_directory" ||
    tool.endsWith("__update_environment_directory") ||
    tool.endsWith(":update_environment_directory")
  ) {
    return true;
  }

  if (tool === "codemode") {
    const args =
      record.arguments && typeof record.arguments === "object"
        ? (record.arguments as Record<string, unknown>)
        : null;
    const code = args && typeof args.code === "string" ? args.code : "";
    if (!code.includes("update_environment_directory")) {
      return false;
    }
    let serializedResult = "";
    if (typeof record.result === "string") {
      serializedResult = record.result;
    } else if (record.result !== undefined && record.result !== null) {
      try {
        serializedResult = JSON.stringify(record.result) ?? "";
      } catch {
        serializedResult = String(record.result);
      }
    }
    return serializedResult.includes("Environment directory updated to ");
  }

  return false;
}

function inputBlocksContainMarker(
  blocks: readonly { type: string; text?: string }[] | undefined,
  marker: string,
): boolean {
  if (!blocks || !marker) return false;
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string" && block.text.includes(marker)) {
      return true;
    }
  }
  return false;
}

function requestHasMarker(
  data: Extract<ThreadEventRow, { type: "client/turn/requested" }>["data"],
  marker: string,
): boolean {
  if (inputBlocksContainMarker(data.input, marker)) return true;
  if (Array.isArray(data.inputGroups)) {
    for (const group of data.inputGroups) {
      if (inputBlocksContainMarker(group, marker)) return true;
    }
  }
  return false;
}

function isRequestInFamily(
  requestGraph: Readonly<Record<string, string | null>>,
  rootRequestId: string | null,
  requestId: string,
): { inFamily: boolean; cycle: boolean } {
  if (!rootRequestId) return { inFamily: false, cycle: false };
  if (requestId === rootRequestId) return { inFamily: true, cycle: false };
  if (!(requestId in requestGraph)) return { inFamily: false, cycle: false };

  const visited = new Set<string>([requestId]);
  let cursor: string | null | undefined = requestGraph[requestId];
  while (cursor) {
    if (cursor === rootRequestId) return { inFamily: true, cycle: false };
    if (visited.has(cursor)) return { inFamily: false, cycle: true };
    visited.add(cursor);
    if (!(cursor in requestGraph)) return { inFamily: false, cycle: false };
    cursor = requestGraph[cursor];
  }
  return { inFamily: false, cycle: false };
}

/** One of our turns has ended and the call is still open, so the thread's next turn belongs to the same call. */
function hasEndedTurn(state: CallReducerState): boolean {
  return state.openTurn !== null || state.finalResultTurnId !== null;
}

/** The next turn goes on with the call, so the result will come from it and not from the turn that ended. */
function adoptFollowUpTurn(state: CallReducerState, turnId: string): void {
  addUnique(state.followUpTurnIds, turnId);
  addUnique(state.acceptedTurnIds, turnId);
  state.openTurn = null;
  state.finalResultTurnId = null;
  state.finalResultText = null;
  state.finalResultAt = null;
  state.foreignActivityDetected = false;
  state.confirmedForeignActivity = false;
  state.foreignTurnCompletedAfterLastOwned = false;
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

/**
 * Pure reducer over ascending `threads.events.list` rows for a single `RuntimeCallRecord`.
 * Links `marker` strictly to the first matching `client/turn/requested`, tracks multi-hop
 * `retryOfRequestId` chains, separates all four IDs, and extracts final output only from
 * top-level `item/completed(agentMessage)` of our own completed turn.
 */
export function reduceCallEvents(
  prevState: CallReducerState,
  events: readonly ThreadEventRow[],
): CallReducerState {
  const state = cloneReducerState(prevState);
  const sorted = [...events].sort((a, b) => a.seq - b.seq);

  for (const event of sorted) {
    if (event.seq <= state.cursorSeq || event.seq <= state.minSeq) {
      continue;
    }
    state.cursorSeq = event.seq;

    if (!state.bbThreadId && event.threadId) {
      state.bbThreadId = event.threadId;
    }

    switch (event.type) {
      case "thread/identity": {
        state.providerThreadId = event.data.providerThreadId;
        break;
      }

      case "client/turn/requested": {
        const { requestId, retryOfRequestId, execution } = event.data;
        const hasMarker = requestHasMarker(event.data, state.marker);

        if (retryOfRequestId) {
          const parentCheck = isRequestInFamily(
            state.requestGraph,
            state.rootRequestId,
            retryOfRequestId,
          );
          if (parentCheck.cycle) {
            state.cycleDetected = true;
            break;
          }
          if (parentCheck.inFamily) {
            if (requestId === retryOfRequestId || requestId in state.requestGraph) {
              // Detect self-loop or cycle if a request points back into already-seen node
              const existingParent = state.requestGraph[requestId];
              if (existingParent !== undefined && existingParent !== retryOfRequestId) {
                state.cycleDetected = true;
              }
            } else {
              state.requestGraph[requestId] = retryOfRequestId;
              state.pendingRetryRequestId = requestId;
              if (state.lastFailureAt !== null) {
                state.retryWaitedMs += Math.max(0, event.createdAt - state.lastFailureAt);
                state.lastFailureAt = null;
              }
            }
            if (state.pendingEnvSwitchRequestIds.includes(retryOfRequestId)) {
              state.pendingEnvSwitchRequestIds = state.pendingEnvSwitchRequestIds.filter(
                (id) => id !== retryOfRequestId,
              );
              addUnique(state.pendingEnvSwitchRequestIds, requestId);
            }
            if (state.envSwitchContinuationRequestIds.includes(retryOfRequestId)) {
              addUnique(state.envSwitchContinuationRequestIds, requestId);
            }
            if (execution) {
              state.latestExecution = {
                model: execution.model,
                reasoningLevel: execution.reasoningLevel,
                serviceTier: execution.serviceTier,
                permissionMode: execution.permissionMode,
                source: execution.source,
                requestId,
              };
            }
            break;
          }
        }

        if (
          state.rootRequestId != null &&
          !retryOfRequestId &&
          !hasMarker &&
          event.data.initiator === "system" &&
          event.data.systemMessageKind === "environment-directory-updated" &&
          !event.data.senderThreadId &&
          (state.pendingEnvSwitchContinuationTurnId != null ||
            state.completedTurnIds.length > 0 ||
            state.turnId != null)
        ) {
          const latestOwnedRequestId = Object.keys(state.requestGraph).pop() ?? state.rootRequestId;
          const parentReqId =
            latestOwnedRequestId && latestOwnedRequestId !== requestId
              ? latestOwnedRequestId
              : state.rootRequestId;
          if (
            !(requestId in state.requestGraph) &&
            parentReqId &&
            requestId !== parentReqId
          ) {
            state.requestGraph[requestId] = parentReqId;
          }
          addUnique(state.envSwitchContinuationRequestIds, requestId);
          addUnique(state.pendingEnvSwitchRequestIds, requestId);
          state.pendingEnvSwitchContinuationTurnId = null;
          state.finalResultTurnId = null;
          state.finalResultText = null;
          if (execution) {
            state.latestExecution = {
              model: execution.model,
              reasoningLevel: execution.reasoningLevel,
              serviceTier: execution.serviceTier,
              permissionMode: execution.permissionMode,
              source: execution.source,
              requestId,
            };
          }
          if (
            event.data.systemMessageSubject &&
            event.data.systemMessageSubject.kind === "directory" &&
            typeof event.data.systemMessageSubject.path === "string"
          ) {
            state.lastEnvSwitchTargetPath = event.data.systemMessageSubject.path;
          }
          break;
        }

        // A cleared context starts over with the text of the first message, marker included.
        if (
          hasMarker &&
          (state.openTurn || state.followUpTurnIds.length > 0) &&
          !(requestId in state.requestGraph)
        ) {
          break;
        }

        if (!state.rootRequestId && hasMarker) {
          state.rootRequestId = requestId;
          state.requestGraph[requestId] = null;
          if (execution) {
            state.latestExecution = {
              model: execution.model,
              reasoningLevel: execution.reasoningLevel,
              serviceTier: execution.serviceTier,
              permissionMode: execution.permissionMode,
              source: execution.source,
              requestId,
            };
          }
        } else if (state.rootRequestId && hasMarker) {
          if (requestId !== state.rootRequestId) {
            state.ambiguousRoot = true;
          }
        } else if (state.rootRequestId) {
          state.foreignActivityDetected = true;
          state.confirmedForeignActivity = true;
        }
        break;
      }

      case "client/turn/rejected": {
        const { requestId, reason, message } = event.data;
        const check = isRequestInFamily(state.requestGraph, state.rootRequestId, requestId);
        if (check.cycle) {
          state.cycleDetected = true;
          break;
        }
        if (check.inFamily) {
          addUnique(state.rejectedRequestIds, requestId);
          state.pendingEnvSwitchRequestIds = state.pendingEnvSwitchRequestIds.filter(
            (id) => id !== requestId,
          );
          state.pendingThreadScopeRequestId = null;
          state.lastFailureSeq = event.seq;
          state.lastFailureAt = event.createdAt;
          state.pendingRetryRequestId = null;
          state.failures.push({
            op: "turn_rejected",
            requestId,
            providerCode: reason,
            message,
            seq: event.seq,
          });
        }
        break;
      }

      case "turn/input/accepted": {
        const { clientRequestId, providerThreadId } = event.data;
        const scope = event.scope;
        if (providerThreadId) {
          state.providerThreadId = providerThreadId;
        }
        if (state.rootRequestId && scope.kind === "turn" && !(clientRequestId in state.requestGraph)) {
          if (hasEndedTurn(state) && !state.acceptedTurnIds.includes(scope.turnId)) {
            adoptFollowUpTurn(state, scope.turnId);
          }
          if (state.followUpTurnIds.includes(scope.turnId)) {
            // Known from here on, so that a retry of this request is recognised as ours.
            state.requestGraph[clientRequestId] = Object.keys(state.requestGraph).pop() ?? state.rootRequestId;
          }
        }
        const check = isRequestInFamily(state.requestGraph, state.rootRequestId, clientRequestId);
        if (check.cycle) {
          state.cycleDetected = true;
          break;
        }
        if (check.inFamily) {
          if (
            state.envSwitchContinuationRequestIds.includes(clientRequestId) ||
            state.pendingEnvSwitchRequestIds.includes(clientRequestId)
          ) {
            state.pendingEnvSwitchRequestIds = state.pendingEnvSwitchRequestIds.filter(
              (id) => id !== clientRequestId,
            );
            state.pendingEnvSwitchContinuationTurnId = null;
            state.finalResultTurnId = null;
            state.finalResultText = null;
          }
          if (scope.kind === "turn") {
            addUnique(state.acceptedTurnIds, scope.turnId);
            state.turnId = scope.turnId;
            state.activeTurnId = scope.turnId;
            state.pendingRetryRequestId = null;
            state.pendingThreadScopeRequestId = null;
            state.hasProviderActivity = true;
            state.lastActivitySeq = event.seq;
            // Real BB providers emit `turn/started` (seq N) immediately before `turn/input/accepted` (seq N+1).
            // Retroactively clear the tentative foreign-turn mark once `turn/input/accepted` proves ownership.
            if (state.activeForeignTurnId === scope.turnId) {
              state.activeForeignTurnId = null;
              if (!state.confirmedForeignActivity) {
                state.foreignActivityDetected = false;
              }
            }
          } else {
            state.pendingThreadScopeRequestId = clientRequestId;
          }
        }
        break;
      }

      case "turn/started": {
        if (event.data.providerThreadId) {
          state.providerThreadId = event.data.providerThreadId;
        }
        if (event.scope.kind === "turn") {
          const turnId = event.scope.turnId;
          // A finished background task starts a turn without any request. A turn of a subagent is not ours to read.
          if (
            state.rootRequestId &&
            hasEndedTurn(state) &&
            !event.data.parentToolCallId &&
            !state.acceptedTurnIds.includes(turnId)
          ) {
            adoptFollowUpTurn(state, turnId);
          }
          if (state.acceptedTurnIds.includes(turnId)) {
            state.turnId = turnId;
            state.activeTurnId = turnId;
            state.pendingRetryRequestId = null;
            state.activeForeignTurnId = null;
            state.hasProviderActivity = true;
            state.lastActivitySeq = event.seq;
          } else if (state.pendingThreadScopeRequestId && !state.foreignActivityDetected) {
            addUnique(state.acceptedTurnIds, turnId);
            state.turnId = turnId;
            state.activeTurnId = turnId;
            state.pendingRetryRequestId = null;
            state.pendingThreadScopeRequestId = null;
            state.hasProviderActivity = true;
            state.lastActivitySeq = event.seq;
          } else if (state.rootRequestId) {
            if (state.activeForeignTurnId && state.activeForeignTurnId !== turnId) {
              state.confirmedForeignActivity = true;
            }
            state.activeForeignTurnId = turnId;
            state.foreignActivityDetected = true;
          }
        }
        break;
      }

      case "item/completed": {
        if (event.data.providerThreadId) {
          state.providerThreadId = event.data.providerThreadId;
        }
        const turnId = event.scope.kind === "turn" ? event.scope.turnId : state.activeTurnId;
        const owned = turnId != null && state.acceptedTurnIds.includes(turnId) && !state.activeForeignTurnId;
        if (owned && turnId) {
          state.hasProviderActivity = true;
          state.lastActivitySeq = event.seq;
          if (event.data.item.type === "agentMessage" && !event.data.item.parentToolCallId) {
            const list = state.agentMessagesByTurn[turnId] ?? [];
            list.push(event.data.item.text);
            state.agentMessagesByTurn[turnId] = list;
          }
          if (isSuccessfulEnvDirectoryUpdateToolCall(event.data.item)) {
            addUnique(state.envSwitchRequestedTurnIds, turnId);
          }
        }
        break;
      }

      case "item/started":
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
      case "item/plan/delta":
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
      case "item/mcpToolCall/progress":
      case "item/toolCall/progress":
      case "item/backgroundTask/progress":
      case "item/backgroundTask/completed":
      case "item/delegation/progress":
      case "item/delegation/completed":
      case "turn/diff/updated":
      case "turn/plan/updated": {
        const turnId = event.scope.kind === "turn" ? event.scope.turnId : state.activeTurnId;
        const owned = turnId != null && state.acceptedTurnIds.includes(turnId) && !state.activeForeignTurnId;
        if (owned) {
          state.hasProviderActivity = true;
          state.lastActivitySeq = event.seq;
        }
        break;
      }

      case "thread/tokenUsage/updated": {
        const owned =
          (event.scope.kind === "turn" && state.acceptedTurnIds.includes(event.scope.turnId)) ||
          (event.scope.kind === "thread" &&
            state.rootRequestId != null &&
            !state.activeForeignTurnId);
        if (owned) {
          const last = event.data.tokenUsage.last;
          const total = event.data.tokenUsage.total;
          const source =
            last && (last.totalTokens > 0 || last.inputTokens > 0 || last.outputTokens > 0)
              ? last
              : total;
          state.latestTokenUsage = {
            inputTokens: source.inputTokens,
            outputTokens: source.outputTokens,
            totalTokens: source.totalTokens,
          };
        }
        break;
      }

      case "provider/rateLimits/updated": {
        state.latestRateLimits = event.data.rateLimits;
        state.latestRateLimitsAt = event.createdAt;
        break;
      }

      case "provider/modelFallback": {
        const owned =
          (event.scope.kind === "turn" && state.acceptedTurnIds.includes(event.scope.turnId)) ||
          (event.scope.kind === "thread" &&
            state.rootRequestId != null &&
            !state.activeForeignTurnId);
        if (owned) {
          state.modelFallbacks.push({
            originalModel: event.data.originalModel,
            fallbackModel: event.data.fallbackModel,
            reason: event.data.reason,
            message: event.data.message,
            seq: event.seq,
          });
        }
        break;
      }

      case "provider/error": {
        const turnId = event.scope.kind === "turn" ? event.scope.turnId : state.activeTurnId;
        const owned =
          (turnId != null && state.acceptedTurnIds.includes(turnId)) ||
          (state.rootRequestId != null && !state.activeForeignTurnId);
        if (owned) {
          state.lastFailureSeq = event.seq;
          state.lastFailureAt = event.createdAt;
          state.pendingRetryRequestId = null;
          state.failures.push({
            op: "provider_error",
            turnId,
            providerCategory: event.data.errorInfo?.category ?? null,
            httpStatus: event.data.errorInfo?.httpStatusCode ?? null,
            providerCode: event.data.errorInfo?.providerCode ?? null,
            willRetry: event.data.willRetry ?? null,
            rateLimits: state.latestRateLimits,
            message: event.data.message,
            detail: event.data.detail ?? null,
            seq: event.seq,
          });
        }
        break;
      }

      case "system/error": {
        const turnId = event.scope.kind === "turn" ? event.scope.turnId : state.activeTurnId;
        const owned =
          (turnId != null && state.acceptedTurnIds.includes(turnId)) ||
          (state.rootRequestId != null && !state.activeForeignTurnId);
        if (owned) {
          state.lastFailureSeq = event.seq;
          state.lastFailureAt = event.createdAt;
          state.pendingRetryRequestId = null;
          state.failures.push({
            op: "system_error",
            turnId,
            providerCode: event.data.code ?? null,
            message: event.data.message,
            seq: event.seq,
          });
        }
        break;
      }

      case "system/thread/interrupted": {
        const owned = state.rootRequestId != null && !state.activeForeignTurnId;
        if (owned) {
          state.lastInterruptedReason = event.data.reason;
          state.lastInterruptedCause = event.data.cause ?? null;
          state.activeTurnId = null;
          state.lastFailureSeq = event.seq;
          state.lastFailureAt = event.createdAt;
          state.pendingRetryRequestId = null;
          state.failures.push({
            op: "thread_interrupted",
            turnId: state.turnId,
            interruptedReason: event.data.reason,
            interruptedCause: event.data.cause ?? null,
            message: event.data.reason,
            seq: event.seq,
          });
        }
        break;
      }

      case "turn/completed": {
        if (event.data.providerThreadId) {
          state.providerThreadId = event.data.providerThreadId;
        }
        const turnId = event.scope.kind === "turn" ? event.scope.turnId : null;
        if (turnId && state.acceptedTurnIds.includes(turnId)) {
          state.turnStatuses[turnId] = event.data.status;
          if (state.activeTurnId === turnId) {
            state.activeTurnId = null;
          }
          if (event.data.status === "completed") {
            addUnique(state.completedTurnIds, turnId);
            if (state.pendingEnvSwitchRequestIds.length > 0) {
              state.pendingEnvSwitchContinuationTurnId = null;
            } else {
              if (state.envSwitchRequestedTurnIds.includes(turnId)) {
                state.pendingEnvSwitchContinuationTurnId = turnId;
              } else if (
                state.pendingEnvSwitchContinuationTurnId != null &&
                turnId !== state.pendingEnvSwitchContinuationTurnId
              ) {
                state.pendingEnvSwitchContinuationTurnId = null;
              }
              const messages = state.agentMessagesByTurn[turnId] ?? [];
              const finalText = messages.length > 0 ? messages[messages.length - 1]! : null;
              if (endsWithOffload(finalText)) {
                state.openTurn = { turnId, endedAt: event.createdAt };
              } else if (state.finalResultTurnId && state.finalResultTurnId !== turnId) {
                addUnique(state.competingCompletedTurnIds, turnId);
              } else {
                state.finalResultTurnId = turnId;
                state.finalResultText = finalText;
                state.finalResultAt = event.createdAt;
              }
            }
          } else {
            const priorTurnError = [...state.failures]
              .reverse()
              .find(
                (f) =>
                  f.turnId === turnId &&
                  (f.op === "provider_error" || f.op === "system_error"),
              );
            state.lastFailureSeq = event.seq;
            state.lastFailureAt = event.createdAt;
            state.pendingRetryRequestId = null;
            state.failures.push({
              op: "turn_completed",
              turnId,
              turnStatus: event.data.status,
              providerCategory: priorTurnError?.providerCategory ?? null,
              httpStatus: priorTurnError?.httpStatus ?? null,
              providerCode: priorTurnError?.providerCode ?? null,
              willRetry: priorTurnError?.willRetry ?? null,
              rateLimits: state.latestRateLimits,
              message:
                event.data.error?.message ??
                priorTurnError?.message ??
                `Turn ${event.data.status}`,
              detail: priorTurnError?.detail ?? null,
              seq: event.seq,
            });
          }
        } else {
          state.confirmedForeignActivity = true;
          if (turnId && state.activeForeignTurnId === turnId) {
            state.activeForeignTurnId = null;
          }
          if (state.finalResultTurnId) {
            state.foreignTurnCompletedAfterLastOwned = true;
          }
        }
        break;
      }

      default:
        break;
    }
  }

  return state;
}
