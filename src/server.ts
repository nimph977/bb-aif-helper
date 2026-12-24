import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash, randomUUID } from 'node:crypto';
import { frozenPluginMigrations } from './storage/legacy-migrations.ts';
import { z } from 'zod';
import { hostContract, hostSignals, rpcContract, workspaceProbeSchema, type ChipScoringInput, type ChipScoringView, type DelegationView, type HandoffDraft, type HandoffModeView, type WorkflowModeView, type WorkspaceProbe } from './contract.ts';
import { aifProjectConfigDataSchema, DEFAULT_AIF_PROJECT_CONFIG, type AifProjectConfigData } from './project/aif-config.ts';
import { CHECKER_ROLES, DELEGATION_ROLES, checkerToggleSchema, delegationDefaultsSchema, modelSpec } from './model.ts';
import { normalizeWorkspaceDir, sameWorkspaceDir } from './workspace/workspace-path.ts';
import { childModel, type ChildModel } from './handoff/child-model.ts';
import type { CheckerRole, CheckerToggle, DelegationChoice, DelegationDefaults, DelegationRole, DelegationState } from './handoff/delegation.ts';
import { PLUGIN_SKILLS, cleanRpcObject, gateResultSchema, requestSchema, phaseSchema, snapshotSchema, chipScoringStateSchema, type CardRequest, type ChipScoringState, type HandoffRunView, type Snapshot, type Phase, type Suggestions } from './model.ts';
import { actionPrompt, workflowActions, commitNavigationDeferred } from './workflow/workflow.ts';
import { applyRan, applySkipped, RUN_CONFIRMED_STEPS } from './workflow/readiness.ts';
import { analyzeReply, contextCandidates, nextStepItems, withTopic, rulesSyncCommand } from './chat/suggestions.ts';
import { blockedByGate } from './checks/gate.ts';
import { attachChatChecks, hasBlockingGateForTarget, readChatChecks, resolveObservedReplyGateCheck, scopeRowsToActiveCheckout, type ChatCheck, type HistoryRow } from './checks/check-history.ts';
import { lockUnchangedChecks, unchangedCheck, unchangedReason } from './checks/check-actions.ts';
import { SnapshotCache } from './project/snapshot-cache.ts';
import { parseTrustedAifDirs, withTrustedAifDirs } from './project/trusted-aif-setting.ts';
import { isStartNotice, withoutStartNotice } from '../lib/handoff-core/seam/start-notice.ts';
import { parseHandoffStartThreads } from './handoff/handoff-start-threads.ts';
import { AIF_MENTION, WORKFLOW_MODES, aifMentionItems, aifModeInstructions, folderScopeKey, normalizeScopePath, projectScopeKey, resolveCanonicalScope, resolveEffectiveWorkflowMode, scopeLookupKeys, shouldContribute, type ResolvedScope, type ScopeLocation, type WorkflowMode } from './workflow/aif-mode.ts';
import { versionSampleFresh } from './project/versions.ts';
import { DECISIONS_URL, chipContext, decisionsRequest, decisionsResponseSchema, probabilitiesFor, scoringErrorMessage, scoringKey } from './chat/chip-scoring.ts';
import { CHIP_SCORING_TAG, projectTag, threadTag } from './project/live-updates.ts';
import { isBasicPlanPath, nativePlanInput } from './workflow/basic-workflow.ts';
import { readChatPlan, type ChatPlanRecord } from './plans/chat-plan.ts';
import { pendingConfirmation, asksToApplyPlanChanges } from './chat/confirmation.ts';
import { IMPROVE_APPROVAL, pendingImproveProposal } from './workflow/improve-approval.ts';
import { readSessionBrief, sessionBriefBlocked, sessionBriefCommandAvailable, briefCommands, SESSION_BRIEF_COMMAND, type SessionBriefReport } from './plans/session-brief.ts';
import { GATE_EVIDENCE_COMMAND, gateEvidenceCommandAvailable } from './checks/gate-evidence-command.ts';
import { isWorktreeEnvironment, registerWorktreeProvider, WORKTREE_PROVIDER_ID } from './workspace/worktree-provider.ts';
import { requiredPreparationComplete } from './workflow/project-preparation.ts';
import { waitWorker } from './handoff/worker-wait.ts';
import {
  DEFAULT_PROJECT_GIT,
  HANDOFF_ROLE_KEYS,
  computeFixAttemptIndex,
  computeSettingsPermissions,
  isGitInherited,
  resolveEffectiveSettings,
  resolveRoleForStage,
  type HandoffProfile,
  type HandoffRoleKey,
  type HandoffSelection,
  type HandoffSettings,
  type HandoffSettingsView,
  type ProjectGit,
  type ProviderDisplayInfo,
  type Scope,
} from './handoff/handoff-settings.ts';
import {
  buildHandoffBlockInfo,
  buildHandoffLinkedRunView,
  buildHandoffRunView,
  buildImportedSummaryMessage,
  buildSafeRecoveryFixPrompt,
  buildSidebarThreadStatuses,
  cancelManualReviewAutoReworkTimer,
  canonicalCheckoutKey,
  claimManualReviewAutoRework,
  clearActivePlanWorker,
  clearManualReviewAutoReworkSchedule,
  clearPausedTaskRoleOverridesForProject,
  clearPendingDelegationSyncRoleCas,
  clearPendingDelegationSyncRoles,
  DELEGATION_TO_HANDOFF_ROLE,
  ensureHandoffServerTables,
  formatLinkedHandoffAgentContext,
  getHandoffThreadLink,
  getLatestLinkedHandoffRowForOrigin,
  getOriginThreadIdForHandoff,
  getOriginThreadIdForTask,
  hasActiveHandoffRunOnCheckout,
  isTaskEligibleForManualReviewAutoRework,
  listActiveHandoffPlansOnCheckout,
  listActivePlanWorkersOnCheckout,
  listDueManualReviewAutoReworks,
  listManualReviewWaitingTasks,
  markHandoffLinkImported,
  overlayDelegationPendingSync,
  isProjectConfigRefusedResult,
  projectConfigResultToHandoffLayer,
  projectConfigToInheritedGit,
  promotePreTaskProfile,
  readPendingDelegationSync,
  readStoredProfile,
  readTaskRevision,
  recordActivePlanWorker,
  recordHandoffThreadLink,
  runNativeFastFix,
  syncManualReviewAutoReworkTimer,
  upsertPendingDelegationSync,
  writeStoredProfile,
  type PendingDelegationPayload,
  type SubWorkerThreadInfo,
  type RecoveryFixRow,
} from './handoff/handoff-server-bridge.ts';
import { ensureAutoQueueTaskCommit } from '../lib/handoff-core/agent/autoQueueCommit.ts';
import { setActiveStageAbortController } from '../lib/handoff-core/agent/stageAbort.ts';
import {
  clearTaskActiveRuntimeSelection,
  clearTaskRuntimeLimitSnapshot,
  createTaskComment,
  findTaskById,
  handoffTaskExecution,
  setTaskFields,
  updateTaskStatus as updateHandoffTaskStatus,
} from '../lib/handoff-core/data/index.ts';
import { applyTaskAction } from '../lib/handoff-core/data/taskTransitions.ts';
import { clearProjectConfigCache } from '../lib/handoff-core/seam/host-config.ts';
import { getProjectBinding } from '../lib/handoff-core/seam/bindings.ts';
import { listCallsForTask } from '../lib/handoff-core/seam/call-journal.ts';
import { isThreadSettledStatus, readSdkErrorDetails } from '../lib/handoff-core/seam/child-archiver.ts';
import { startHandoffCore, type HandoffCoreHandle } from '../lib/handoff-core/seam/engine.ts';
import type { LaunchFromPlanInput } from '../lib/handoff-core/seam/thread-bridge.ts';
import { writeHandoffLog } from '../lib/handoff-core/seam/log-sink.ts';
import { resolveTaskAction } from '../lib/handoff-core/shared/stateMachine.ts';
import type { TaskEvent } from '../lib/handoff-core/shared/types.ts';
export { rpcContract } from './contract.ts';
export { legacyMigrations } from './storage/legacy-migrations.ts';
type Selection = { environmentId: string; target: string; phase: Phase; newTask?: boolean };
type Delivery = { requestId: string; fingerprint: string; actionId: string; state: 'attempting' | 'sent' | 'uncertain'; at: number };
type DismissedSuggestions = { sourceKey: string; ids: string[] };
const suggestionSource = (root: string, output: string | null, proposalSeq?: number) => createHash('sha256')
  .update(JSON.stringify(proposalSeq === undefined ? [root, output] : [root, output, proposalSeq])).digest('hex');
const CHIP_SCORE_CACHE_LIMIT = 200;
const chatStorageRootHash = (hostId: string, root: string) =>
  createHash('sha256').update(JSON.stringify([hostId, root])).digest('hex');
const chatStorageKey = (threadId: string, environmentId: string, hostId: string, root: string) =>
  `chat-checks:${threadId}:${environmentId}:${chatStorageRootHash(hostId, root)}`;
const chatCheckoutStorageKey = (threadId: string, hostId: string, root: string, caseInsensitive?: boolean) =>
  `chat-checks-checkout:${threadId}:${chatStorageRootHash(hostId, normalizeWorkspaceDir(root, caseInsensitive))}`;
const seenThreadEnvsKey = (threadId: string) => `thread-seen-envs:${threadId}`;
const normalizeCheckTarget = (target: string): string =>
  target.replace(/\\/g, '/').replace(/^@/, '').replace(/^\.\//, '');
const chatCheckRecordKey = (record: Pick<ChatCheck, 'target' | 'result'>): string =>
  `${normalizeCheckTarget(record.target)}:${record.result.gate}`;
const isThreadArchived = (thread: { archivedAt?: number | null } | null | undefined): boolean =>
  thread?.archivedAt !== null && thread?.archivedAt !== undefined;
function mergeChatCheckRecords(records: readonly ChatCheck[]): ChatCheck[] {
  const latest = new Map<string, ChatCheck>();
  for (const record of records) {
    const id = chatCheckRecordKey(record);
    const prev = latest.get(id);
    if (
      !prev ||
      prev.seq < record.seq ||
      (prev.seq === record.seq && !prev.inputFingerprint && Boolean(record.inputFingerprint))
    ) {
      latest.set(id, record);
    }
  }
  return [...latest.values()].sort((a, b) => a.seq - b.seq);
}
function chatChecksSignature(records: readonly ChatCheck[]): string {
  const latest = new Map<string, ChatCheck>();
  for (const rec of records) {
    const id = chatCheckRecordKey(rec);
    const prev = latest.get(id);
    if (
      !prev ||
      prev.seq < rec.seq ||
      (prev.seq === rec.seq && !prev.inputFingerprint && Boolean(rec.inputFingerprint))
    ) {
      latest.set(id, rec);
    }
  }
  return [...latest.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, r]) => `${k}@${r.seq}:${r.result.status}:${r.result.blocking ? 1 : 0}:${r.inputFingerprint ?? ''}`)
    .join('|');
}
function isObservedGateAlreadyCaptured(
  parsedChecks: readonly ChatCheck[],
  eventsBatch: readonly HistoryRow[],
  combinedRaw: readonly ChatCheck[],
  attributed: ChatCheck,
): boolean {
  const targetNorm = normalizeCheckTarget(attributed.target);
  const gate = attributed.result.gate;
  const serialized = JSON.stringify(attributed.result);
  let latestRequestSeq = 0;
  for (const ev of withoutStartNotice(eventsBatch)) {
    if (ev.type === 'client/turn/requested' && ev.seq > latestRequestSeq) {
      latestRequestSeq = ev.seq;
    }
  }
  let latestKnownSeq = 0;
  for (const rec of combinedRaw) {
    if (normalizeCheckTarget(rec.target) === targetNorm && rec.result.gate === gate && rec.seq > latestKnownSeq) {
      latestKnownSeq = rec.seq;
    }
  }
  return parsedChecks.some(
    rec =>
      normalizeCheckTarget(rec.target) === targetNorm &&
      rec.result.gate === gate &&
      JSON.stringify(rec.result) === serialized &&
      rec.seq >= latestKnownSeq &&
      rec.seq > latestRequestSeq,
  );
}
function isRecoveryChildCompletelySettled(
  thread: {
    status: string;
    runtime: { displayStatus: string };
    queuedMessageCount?: number;
    activeBackgroundAgentCount?: number;
  },
): boolean {
  return (
    isThreadSettledStatus(thread as Parameters<typeof isThreadSettledStatus>[0]) &&
    (thread.queuedMessageCount ?? 0) === 0 &&
    (thread.activeBackgroundAgentCount ?? 0) === 0
  );
}
function parseValidatedChatCheckArray(raw: unknown): ChatCheck[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: ChatCheck[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Partial<ChatCheck>;
    if (
      typeof rec.seq !== 'number' ||
      !Number.isFinite(rec.seq) ||
      typeof rec.target !== 'string' ||
      rec.target.length === 0
    ) {
      return null;
    }
    const parsedGate = gateResultSchema.safeParse(rec.result);
    if (!parsedGate.success) return null;
    const gate = parsedGate.data;
    if (
      gate.blocking !== (gate.status === 'fail') ||
      (gate.status === 'fail' ? gate.blockers.length === 0 : gate.blockers.length > 0)
    ) {
      return null;
    }
    out.push({ ...(rec as ChatCheck), result: gate });
  }
  return out;
}
const commandInput = (command: string, context: string) => [
  { type: 'text' as const, text: command, mentions: [] },
  { type: 'text' as const, text: context, mentions: [], visibility: 'agent-only' as const },
];
export function cardDirective(request: { target?: string; phase?: Phase; cardId?: string }): string {
  const attrs = [request.cardId ? `card=${JSON.stringify(request.cardId)}` : '', request.target ? `target=${JSON.stringify(request.target)}` : '', request.phase && request.phase !== 'unknown' ? `phase=${JSON.stringify(request.phase)}` : ''].filter(Boolean).join(' ');
  return `::aif-chat{${attrs}}`;
}
export function resolveThreadEnvironmentId(thread: {
  environmentId?: string | null;
  environment?: { id?: string | null } | null;
  workEnvironmentIds?: readonly string[] | null;
}): string | null {
  return (
    thread.environment?.id ??
    thread.environmentId ??
    (Array.isArray(thread.workEnvironmentIds) ? thread.workEnvironmentIds[0] ?? null : null)
  );
}
const envListOutputSchema = z.looseObject({ variables: z.array(z.looseObject({ name: z.string() })) });
const envValueOutputSchema = z.looseObject({ name: z.string(), value: z.string().nullable() });
const projectFolderEntrySchema = z.looseObject({
  id: z.string(),
  projectId: z.string(),
  hostId: z.string(),
  path: z.string(),
  name: z.string().optional(),
  kind: z.string().optional(),
  paths: z.array(z.looseObject({ hostId: z.string(), path: z.string() })).optional(),
});
const projectFoldersSectionsSchema = z.looseObject({
  sections: z.array(projectFolderEntrySchema).default([]),
});
const projectFoldersListSchema = z.looseObject({
  folders: z.array(projectFolderEntrySchema).default([]),
});

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    enabled: { type: 'boolean', label: 'Карточки AI Factory в чате', default: true },
    sourceRepo: { type: 'string', label: 'Путь к исходникам AI Factory на хосте (необязательно)', default: '' },
    runtime: { type: 'select', label: 'Runtime установки проекта', options: ['auto', 'codex', 'codex-app', 'claude', 'cursor', 'opencode', 'gemini', 'devin', 'windsurf'], default: 'auto' },
    upstreamRepo: { type: 'string', label: 'GitHub upstream AI Factory', default: 'lee-to/ai-factory', experimental_schema: z.string().regex(/^[\w.-]+\/[\w.-]+$/) },
    upstreamRef: { type: 'string', label: 'Upstream ref (пусто — последний стабильный release)', default: '', experimental_schema: z.string().max(200) },
    decisionsKey: { type: 'string', label: 'Ключ Gemini Decisions (ручной ввод)', secret: true, default: '' },
    systemOneCredential: { type: 'string', label: 'Подключение System One (из раздела «Оценка кнопок»)', secret: true, default: '' },
    trustedAifDirs: { type: 'string', label: 'Общие папки для ссылок .ai-factory (абсолютный путь, по одному на строку)', experimental_multiline: true, default: '',
      experimental_schema: z.string().max(100_000).superRefine((value, ctx) => {
        const { error } = parseTrustedAifDirs(value);
        if (error) ctx.addIssue({ code: 'custom', message: error });
      }) },
    handoffStartThreads: { type: 'string', label: 'Треды, чьё сообщение запускает включённый Handoff (номер thr_…, по одному на строку)', experimental_multiline: true, default: '',
      experimental_schema: z.string().max(100_000).superRefine((value, ctx) => {
        const { error } = parseHandoffStartThreads(value);
        if (error) ctx.addIssue({ code: 'custom', message: error });
      }) },
  });
  let trustedAifDirs: string[] = [];
  const applyTrustedAifDirs = (raw: string) => {
    const { dirs, error } = parseTrustedAifDirs(raw);
    if (error) bb.log.warn(`aif-chat: trustedAifDirs ignored, no linked .ai-factory folder is allowed: ${error}`);
    trustedAifDirs = dirs;
  };
  let handoffStartThreads: ReadonlySet<string> = new Set();
  const applyHandoffStartThreads = (raw: string) => {
    const { threads, error } = parseHandoffStartThreads(raw);
    if (error) bb.log.warn(`aif-chat: handoffStartThreads ignored, no thread may start Handoff: ${error}`);
    handoffStartThreads = threads;
  };
  const host = withTrustedAifDirs(bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals }), () => trustedAifDirs);
  registerWorktreeProvider(bb, host);
  const watchers = new Map<string, Set<string>>();
  const threadEnvironments = new Map<string, string | null>();
  const activeMergeThreads = new Map<string, number>();
  const retainActiveMergeThread = (threadId: string) => {
    activeMergeThreads.set(threadId, (activeMergeThreads.get(threadId) ?? 0) + 1);
  };
  const releaseActiveMergeThread = (threadId: string) => {
    const next = (activeMergeThreads.get(threadId) ?? 1) - 1;
    if (next <= 0) activeMergeThreads.delete(threadId);
    else activeMergeThreads.set(threadId, next);
  };
  const setBoundedProtected = <V,>(map: Map<string, V>, key: string, value: V, protectedKeys: ReadonlyMap<string, number>) => {
    if (map.has(key)) map.delete(key);
    else if (map.size >= THREAD_TRACKER_LIMIT) {
      for (const candidate of map.keys()) {
        if ((protectedKeys.get(candidate) ?? 0) === 0) {
          map.delete(candidate);
          break;
        }
      }
    }
    map.set(key, value);
  };
  let nextMergeEpochValue = 0;
  const threadMergeEpochs = new Map<string, number>();
  const bumpThreadMergeEpoch = (threadId: string) => {
    nextMergeEpochValue += 1;
    setBoundedProtected(threadMergeEpochs, threadId, nextMergeEpochValue, activeMergeThreads);
  };
  const gateHistoryWriteEpochs = new Map<string, number>();
  const bumpGateHistoryWriteEpoch = (threadId: string) => {
    nextMergeEpochValue += 1;
    setBoundedProtected(gateHistoryWriteEpochs, threadId, nextMergeEpochValue, activeMergeThreads);
  };
  // R22-05: Cache target host OS case-sensitivity from `bb.sdk.hosts.get({ hostId })` so a Linux BB server
  // comparing paths on a remote macOS/Windows host uses the target host's filesystem semantics.
  const hostCaseInsensitiveCache = new Map<string, boolean>();
  const getCachedHostCaseInsensitive = (hostId: string): boolean | undefined => hostCaseInsensitiveCache.get(hostId);
  const resolveHostCaseInsensitive = async (hostId: string): Promise<boolean | undefined> => {
    if (!hostId) return undefined;
    const cached = hostCaseInsensitiveCache.get(hostId);
    if (cached !== undefined) return cached;
    try {
      const hostInfo = await bb.sdk.hosts.get({ hostId });
      const family = hostInfo?.os?.family;
      if (family === 'macos' || family === 'windows') {
        if (hostCaseInsensitiveCache.size >= 200) hostCaseInsensitiveCache.clear();
        hostCaseInsensitiveCache.set(hostId, true);
        return true;
      }
      if (family === 'linux') {
        if (hostCaseInsensitiveCache.size >= 200) hostCaseInsensitiveCache.clear();
        hostCaseInsensitiveCache.set(hostId, false);
        return false;
      }
    } catch {
      // Fall back to path-based hints / local platform when host metadata is unavailable.
    }
    return undefined;
  };
  // Scoped strictly by (threadId, hostId, canonical root) so a SQLite failure in checkout A
  // can never leak into checkout B or be cleared by a write in checkout B (R19-04).
  const unpersistedBlockingGates = new Map<string, ChatCheck[]>();
  const unpersistedGateScopeKey = (threadId: string, hostId: string, root: string) =>
    JSON.stringify([threadId, hostId, normalizeWorkspaceDir(root, getCachedHostCaseInsensitive(hostId))]);
  const addUnpersistedBlockingGates = (
    threadId: string,
    hostId: string,
    root: string,
    records: readonly ChatCheck[],
  ) => {
    const blocking = records.filter(rec => rec.result.blocking || rec.result.status === 'fail');
    if (blocking.length === 0) return;
    const scopeKey = unpersistedGateScopeKey(threadId, hostId, root);
    const existing = unpersistedBlockingGates.get(scopeKey) ?? [];
    unpersistedBlockingGates.set(scopeKey, mergeChatCheckRecords([...existing, ...blocking]));
  };
  const getUnpersistedBlockingGates = (
    threadId: string,
    hostId: string,
    roots: readonly string[],
  ): ChatCheck[] => {
    const out: ChatCheck[] = [];
    const seenKeys = new Set<string>();
    for (const root of roots) {
      if (!root) continue;
      const scopeKey = unpersistedGateScopeKey(threadId, hostId, root);
      if (seenKeys.has(scopeKey)) continue;
      seenKeys.add(scopeKey);
      const list = unpersistedBlockingGates.get(scopeKey);
      if (list?.length) out.push(...list);
    }
    return out;
  };
  const clearUnpersistedBlockingGatesForScope = (threadId: string, hostId: string, root: string) => {
    unpersistedBlockingGates.delete(unpersistedGateScopeKey(threadId, hostId, root));
  };
  const clearUnpersistedBlockingGatesForThread = (threadId: string) => {
    const prefix = JSON.stringify([threadId]).slice(0, -1) + ',';
    for (const key of [...unpersistedBlockingGates.keys()]) {
      if (key.startsWith(prefix)) unpersistedBlockingGates.delete(key);
    }
  };
  const seenThreadEnvironments = new Map<string, Set<string>>();
  const deletedThreads = new Set<string>();
  const recentRecoveryChildOutcomesByParent = new Map<
    string,
    Map<string, { outcome: 'idle' | 'failed' | 'cancelled'; error?: string }>
  >();
  const pendingRecoveryOutcomes = new Map<string, { outcome: 'idle' | 'failed' | 'cancelled'; error?: string }>();
  const recoveryEarlySpilledParents = new Set<string>();
  const pendingRecoverySpillCleanupParents = new Set<string>();
  const retryPendingRecoverySpillCleanup = () => {
    if (pendingRecoverySpillCleanupParents.size === 0) return;
    for (const parentId of [...pendingRecoverySpillCleanupParents]) {
      if ((inFlightRecoveryParentThreads.get(parentId) ?? 0) > 0) continue;
      if ([...pendingRecoveryLiveRechecks.values()].includes(parentId)) continue;
      try {
        db.prepare('DELETE FROM aifh_recovery_early_outcomes WHERE parent_thread_id = ?').run(parentId);
        pendingRecoverySpillCleanupParents.delete(parentId);
        recoveryEarlySpilledParents.delete(parentId);
      } catch {
        // Keep queued for next cleanup opportunity.
      }
    }
  };
  const pendingRecoveryLiveRechecks = new Map<string, string>();
  const inFlightRecoveryParentThreads = new Map<string, number>();
  type InFlightRecoveryAttempt = { startRevision: number; fixId: string; cancelled: boolean };
  const inFlightRecoveryAttempts = new Map<string, Set<InFlightRecoveryAttempt>>();
  const RECOVERY_OUTCOME_PRIORITY: Record<'idle' | 'failed' | 'cancelled', number> = {
    idle: 1,
    failed: 2,
    cancelled: 3,
  };
  const combineRecoveryOutcomes = (
    first: { outcome: 'idle' | 'failed' | 'cancelled'; error?: string } | null | undefined,
    second: { outcome: 'idle' | 'failed' | 'cancelled'; error?: string } | null | undefined,
  ): { outcome: 'idle' | 'failed' | 'cancelled'; error?: string } | null => {
    if (!first) return second ?? null;
    if (!second) return first;
    return RECOVERY_OUTCOME_PRIORITY[second.outcome] >= RECOVERY_OUTCOME_PRIORITY[first.outcome]
      ? second
      : first;
  };
  const resolveTrackedRecoveryParent = (
    childThreadId: string,
    parentThreadId: string | null | undefined,
  ): string | null => {
    const liveParent = pendingRecoveryLiveRechecks.get(childThreadId);
    if (liveParent) return liveParent;
    if (parentThreadId && (inFlightRecoveryParentThreads.get(parentThreadId) ?? 0) > 0) {
      return parentThreadId;
    }
    return null;
  };
  const isKnownNonRecoveryChild = (childThreadId: string): boolean => {
    try {
      const runtimeRow = db
        .prepare('SELECT 1 FROM aifh_runtime_calls WHERE bb_thread_id = ? LIMIT 1')
        .get(childThreadId);
      if (runtimeRow) return true;
    } catch {
      // Ignore if DB is not initialized yet or already closed.
    }
    return false;
  };
  const RECOVERY_BUCKET_SOFT_LIMIT = 2000;
  const RECOVERY_BUCKET_SPILL_LIMIT = 5000;
  const RECOVERY_BUCKET_SPILL_CHUNK = 1000;
  const spillTerminalRecoveryOutcomesToSqlite = (
    parentThreadId: string,
    bucket: Map<string, { outcome: 'idle' | 'failed' | 'cancelled'; error?: string }>,
  ) => {
    const batch: Array<[string, { outcome: 'idle' | 'failed' | 'cancelled'; error?: string }]> = [];
    for (const [k, v] of bucket) {
      if (v.outcome !== 'idle' && !pendingRecoveryLiveRechecks.has(k)) {
        batch.push([k, v]);
        if (batch.length >= RECOVERY_BUCKET_SPILL_CHUNK) break;
      }
    }
    if (batch.length === 0) return;
    try {
      const upsert = db.prepare(`
        INSERT INTO aifh_recovery_early_outcomes (parent_thread_id, child_thread_id, outcome, error_text)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(parent_thread_id, child_thread_id) DO UPDATE SET
          outcome = CASE
            WHEN aifh_recovery_early_outcomes.outcome = 'cancelled' THEN 'cancelled'
            WHEN excluded.outcome = 'cancelled' THEN 'cancelled'
            WHEN aifh_recovery_early_outcomes.outcome = 'failed' THEN 'failed'
            ELSE excluded.outcome
          END,
          error_text = COALESCE(excluded.error_text, aifh_recovery_early_outcomes.error_text)
      `);
      db.transaction(() => {
        for (const [childId, entry] of batch) {
          upsert.run(parentThreadId, childId, entry.outcome, entry.error ?? null);
        }
      }).immediate();
      recoveryEarlySpilledParents.add(parentThreadId);
      for (const [childId] of batch) bucket.delete(childId);
    } catch {
      // If SQLite is unavailable, keep entries in memory until spawn finishes (freed in releaseInFlightRecoveryParent).
    }
  };
  const recordEarlyRecoveryOutcome = (
    childThreadId: string,
    parentThreadId: string | null | undefined,
    next: { outcome: 'idle' | 'failed' | 'cancelled'; error?: string },
  ) => {
    const bucketParentId = resolveTrackedRecoveryParent(childThreadId, parentThreadId);
    if (!bucketParentId) return;
    if (!pendingRecoveryLiveRechecks.has(childThreadId) && isKnownNonRecoveryChild(childThreadId)) {
      return;
    }
    let bucket = recentRecoveryChildOutcomesByParent.get(bucketParentId);
    if (!bucket) {
      bucket = new Map();
      recentRecoveryChildOutcomesByParent.set(bucketParentId, bucket);
    }
    const existing = bucket.get(childThreadId);
    if (existing && RECOVERY_OUTCOME_PRIORITY[existing.outcome] > RECOVERY_OUTCOME_PRIORITY[next.outcome]) {
      return;
    }
    if (bucket.has(childThreadId)) {
      bucket.delete(childThreadId);
    } else if (bucket.size >= RECOVERY_BUCKET_SOFT_LIMIT) {
      // Strictly per-parent isolated buffer with exact SQLite overflow spill (R17-04 / R18-08 / R19-06):
      // Evict 'idle' entries first at 5,000; when terminal ('cancelled'/'failed') entries reach 50,000,
      // chunk-spill 10,000 exact childThreadIds into SQLite aifh_recovery_early_outcomes (0% false positives,
      // 0% false negatives, strictly bounded RAM, deleted immediately on spawn completion).
      let evictedIdleKey: string | undefined;
      for (const [k, v] of bucket) {
        if (v.outcome === 'idle' && !pendingRecoveryLiveRechecks.has(k)) {
          evictedIdleKey = k;
          break;
        }
      }
      if (evictedIdleKey !== undefined) {
        bucket.delete(evictedIdleKey);
      } else if (bucket.size >= RECOVERY_BUCKET_SPILL_LIMIT) {
        spillTerminalRecoveryOutcomesToSqlite(bucketParentId, bucket);
      }
    }
    bucket.set(childThreadId, next);
  };
  const takeEarlyRecoveryOutcome = (
    parentThreadId: string,
    childThreadId: string,
  ): { outcome: 'idle' | 'failed' | 'cancelled'; error?: string } | undefined => {
    const bucket = recentRecoveryChildOutcomesByParent.get(parentThreadId);
    let found = bucket?.get(childThreadId);
    if (found && bucket) bucket.delete(childThreadId);
    if (recoveryEarlySpilledParents.has(parentThreadId)) {
      let row: { outcome: 'idle' | 'failed' | 'cancelled'; error_text: string | null } | undefined;
      try {
        row = db
          .prepare(
            `SELECT outcome, error_text FROM aifh_recovery_early_outcomes
             WHERE parent_thread_id = ? AND child_thread_id = ? LIMIT 1`,
          )
          .get(parentThreadId, childThreadId) as
          | { outcome: 'idle' | 'failed' | 'cancelled'; error_text: string | null }
          | undefined;
      } catch {
        // Ignore if DB already closed during dispose.
      }
      if (row) {
        // Apply the read cancellation/failure outcome BEFORE attempting cleanup DELETE so a DELETE failure
        // can NEVER lose an already-confirmed cancellation (R20-07).
        const spilled = { outcome: row.outcome, ...(row.error_text ? { error: row.error_text } : {}) };
        found = combineRecoveryOutcomes(found, spilled) ?? undefined;
        try {
          db.prepare(
            'DELETE FROM aifh_recovery_early_outcomes WHERE parent_thread_id = ? AND child_thread_id = ?',
          ).run(parentThreadId, childThreadId);
        } catch {
          pendingRecoverySpillCleanupParents.add(parentThreadId);
        }
      }
    }
    return found;
  };
  const retainInFlightRecoveryParent = (parentThreadId: string) => {
    retryPendingRecoverySpillCleanup();
    inFlightRecoveryParentThreads.set(parentThreadId, (inFlightRecoveryParentThreads.get(parentThreadId) ?? 0) + 1);
  };
  const releaseInFlightRecoveryParent = (parentThreadId: string) => {
    const next = (inFlightRecoveryParentThreads.get(parentThreadId) ?? 1) - 1;
    if (next <= 0) {
      inFlightRecoveryParentThreads.delete(parentThreadId);
      const hasLiveChildForParent = [...pendingRecoveryLiveRechecks.values()].includes(parentThreadId);
      if (!hasLiveChildForParent) {
        recentRecoveryChildOutcomesByParent.delete(parentThreadId);
        if (recoveryEarlySpilledParents.has(parentThreadId) || pendingRecoverySpillCleanupParents.has(parentThreadId)) {
          try {
            db.prepare('DELETE FROM aifh_recovery_early_outcomes WHERE parent_thread_id = ?').run(parentThreadId);
            recoveryEarlySpilledParents.delete(parentThreadId);
            pendingRecoverySpillCleanupParents.delete(parentThreadId);
          } catch {
            // Retain flag so cleanup retries automatically once SQLite recovers (R20-07).
            pendingRecoverySpillCleanupParents.add(parentThreadId);
          }
        }
      }
      retryPendingRecoverySpillCleanup();
    } else {
      inFlightRecoveryParentThreads.set(parentThreadId, next);
    }
  };
  const registerInFlightRecoveryAttempt = (taskId: string, attempt: InFlightRecoveryAttempt) => {
    let set = inFlightRecoveryAttempts.get(taskId);
    if (!set) {
      set = new Set();
      inFlightRecoveryAttempts.set(taskId, set);
    }
    set.add(attempt);
  };
  const unregisterInFlightRecoveryAttempt = (taskId: string, attempt: InFlightRecoveryAttempt) => {
    const set = inFlightRecoveryAttempts.get(taskId);
    if (!set) return;
    set.delete(attempt);
    if (set.size === 0) inFlightRecoveryAttempts.delete(taskId);
  };
  const hasInFlightRecoveryAttemptForFix = (taskId: string, fixId: string): boolean => {
    const set = inFlightRecoveryAttempts.get(taskId);
    if (!set) return false;
    for (const a of set) {
      if (a.fixId === fixId) return true;
    }
    return false;
  };
  const noteEnvironment = (threadId: string, environmentId: string | null) => {
    if (environmentId && !environmentId.startsWith('env:')) {
      let seen = seenThreadEnvironments.get(threadId);
      if (!seen) {
        if (seenThreadEnvironments.size > 500) seenThreadEnvironments.clear();
        seen = new Set<string>();
        seenThreadEnvironments.set(threadId, seen);
      }
      seen.add(environmentId);
    }
    const previous = threadEnvironments.get(threadId);
    if (previous === environmentId) return;
    threadEnvironments.set(threadId, environmentId);
    if (previous !== undefined) {
      bumpThreadMergeEpoch(threadId);
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
    }
  };
  async function persistSeenThreadEnvironment(threadId: string, environmentId: string | null): Promise<void> {
    if (!environmentId || environmentId.startsWith('env:')) return;
    try {
      await serial(`seen-envs:${threadId}`, async () => {
        const raw = await bb.storage.kv.get<unknown>(seenThreadEnvsKey(threadId));
        if (raw !== undefined && (!Array.isArray(raw) || raw.some(v => typeof v !== 'string'))) {
          // Never silently overwrite corrupted seen-env metadata (including explicit null); readAllSavedChatChecks fails closed on it.
          return;
        }
        const existing = Array.isArray(raw)
          ? raw.filter((v): v is string => typeof v === 'string' && v.length > 0 && !v.startsWith('env:'))
          : [];
        if (existing.includes(environmentId)) return;
        const next = [...existing, environmentId].slice(-50);
        await bb.storage.kv.set(seenThreadEnvsKey(threadId), next);
      });
    } catch {
      // Non-fatal: in-memory seenThreadEnvironments, kv.list(), SQLite history, and checkout-scoped KV still track the environment.
    }
  }
  async function readAllSavedChatChecks(
    threadId: string,
    hostId: string,
    roots: readonly string[],
    extraEnvIds: readonly (string | null | undefined)[],
  ): Promise<ChatCheck[] | null> {
    const rawPersistedEnvs = await bb.storage.kv.get<unknown>(seenThreadEnvsKey(threadId));
    if (
      rawPersistedEnvs !== undefined &&
      (!Array.isArray(rawPersistedEnvs) || rawPersistedEnvs.some(v => typeof v !== 'string'))
    ) {
      return null;
    }
    const persistedEnvs = Array.isArray(rawPersistedEnvs)
      ? rawPersistedEnvs.filter((v): v is string => typeof v === 'string' && v.length > 0 && !v.startsWith('env:'))
      : [];
    const envIds = [
      ...new Set(
        [
          ...extraEnvIds,
          ...(seenThreadEnvironments.get(threadId) ?? []),
          ...persistedEnvs,
        ].filter((id): id is string => Boolean(id && !id.startsWith('env:'))),
      ),
    ];
    const hostCaseInsensitive = await resolveHostCaseInsensitive(hostId);
    const cleanRoots = [...new Set(roots.filter((r): r is string => Boolean(r && r.length > 0)))];
    const allowedRootHashes = new Set<string>();
    const canonicalRootKeys = new Set<string>();
    for (const root of cleanRoots) {
      const normRoot = normalizeWorkspaceDir(root, hostCaseInsensitive);
      allowedRootHashes.add(chatStorageRootHash(hostId, root));
      allowedRootHashes.add(chatStorageRootHash(hostId, normRoot));
      canonicalRootKeys.add(normRoot);
    }
    const legacyPrefix = `chat-checks:${threadId}:`;
    const listedLegacyKeys = (await bb.storage.kv.list(legacyPrefix)).filter(key => {
      const lastColon = key.lastIndexOf(':');
      if (lastColon <= legacyPrefix.length) return false;
      return allowedRootHashes.has(key.slice(lastColon + 1));
    });
    const keys = [
      ...new Set([
        ...cleanRoots.map(r => chatCheckoutStorageKey(threadId, hostId, r, hostCaseInsensitive)),
        ...cleanRoots.flatMap(r => envIds.map(eid => chatStorageKey(threadId, eid, hostId, r))),
        ...listedLegacyKeys,
      ]),
    ];
    const batches = await Promise.all(keys.map(k => bb.storage.kv.get<unknown>(k)));
    const combined: ChatCheck[] = [];
    for (const batch of batches) {
      const parsed = parseValidatedChatCheckArray(batch);
      if (parsed === null) return null;
      combined.push(...parsed);
    }
    // Also read authoritative unbounded SQLite gate check history (immune to KV 256KB limits and eviction).
    if (canonicalRootKeys.size > 0) {
      const rootKeyList = [...canonicalRootKeys];
      const placeholders = rootKeyList.map(() => '?').join(', ');
      const sqlRows = db
        .prepare(
          `SELECT record_json FROM aif_chat_check_history
           WHERE thread_id = ? AND host_id = ? AND root_key IN (${placeholders})`,
        )
        .all(threadId, hostId, ...rootKeyList) as Array<{ record_json: string }>;
      for (const row of sqlRows) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(row.record_json);
        } catch {
          return null;
        }
        const validated = parseValidatedChatCheckArray([parsedJson]);
        if (validated === null) return null;
        combined.push(...validated);
      }
    }
    const unpersisted = getUnpersistedBlockingGates(threadId, hostId, cleanRoots);
    if (unpersisted.length > 0) combined.push(...unpersisted);
    return combined;
  }
  function readSqliteChatChecksSync(
    threadId: string,
    hostId: string,
    roots: readonly string[],
  ): ChatCheck[] | null {
    const hostCaseInsensitive = getCachedHostCaseInsensitive(hostId);
    const canonicalRootKeys = [
      ...new Set(
        roots
          .filter((r): r is string => Boolean(r && r.length > 0))
          .map(r => normalizeWorkspaceDir(r, hostCaseInsensitive)),
      ),
    ];
    const out: ChatCheck[] = [];
    if (canonicalRootKeys.length > 0) {
      const placeholders = canonicalRootKeys.map(() => '?').join(', ');
      const sqlRows = db
        .prepare(
          `SELECT record_json FROM aif_chat_check_history
           WHERE thread_id = ? AND host_id = ? AND root_key IN (${placeholders})`,
        )
        .all(threadId, hostId, ...canonicalRootKeys) as Array<{ record_json: string }>;
      for (const row of sqlRows) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(row.record_json);
        } catch {
          return null;
        }
        const validated = parseValidatedChatCheckArray([parsedJson]);
        if (validated === null) return null;
        out.push(...validated);
      }
    }
    const unpersisted = getUnpersistedBlockingGates(threadId, hostId, roots);
    if (unpersisted.length > 0) out.push(...unpersisted);
    return out;
  }
  function upsertSqliteChatChecksSync(
    threadId: string,
    hostId: string,
    root: string,
    records: readonly ChatCheck[],
  ): void {
    if (records.length === 0 || deletedThreads.has(threadId)) return;
    const rootKey = normalizeWorkspaceDir(root, getCachedHostCaseInsensitive(hostId));
    const nowIso = new Date().toISOString();
    const upsertStmt = db.prepare(`
      INSERT INTO aif_chat_check_history (thread_id, host_id, root_key, target_key, gate, seq, record_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id, host_id, root_key, target_key, gate) DO UPDATE SET
        seq = excluded.seq,
        record_json = excluded.record_json,
        updated_at = excluded.updated_at
      WHERE excluded.seq > aif_chat_check_history.seq
         OR (
           excluded.seq = aif_chat_check_history.seq
           AND json_extract(aif_chat_check_history.record_json, '$.inputFingerprint') IS NULL
           AND json_extract(excluded.record_json, '$.inputFingerprint') IS NOT NULL
         )
    `);
    let changed = 0;
    db.transaction(() => {
      for (const rec of records) {
        const info = upsertStmt.run(
          threadId,
          hostId,
          rootKey,
          normalizeCheckTarget(rec.target),
          rec.result.gate,
          rec.seq,
          JSON.stringify(rec),
          nowIso,
        );
        changed += Number(info.changes ?? 0);
      }
    }).immediate();
    if (changed > 0) {
      bumpGateHistoryWriteEpoch(threadId);
    }
  }
  async function persistChatCheckHistory(
    threadId: string,
    environmentId: string | null,
    hostId: string,
    root: string,
    mergedRecords: readonly ChatCheck[],
  ): Promise<ChatCheck[]> {
    const hostCaseInsensitive = await resolveHostCaseInsensitive(hostId);
    const checkoutKey = chatCheckoutStorageKey(threadId, hostId, root, hostCaseInsensitive);
    const kvKeysToInspect = [
      checkoutKey,
      ...(environmentId && !environmentId.startsWith('env:')
        ? [chatStorageKey(threadId, environmentId, hostId, root)]
        : []),
    ];
    // Read legacy/external KV targets read-only and promote any newer records into authoritative SQLite.
    // Never overwrite KV keys (R18-03): SQLite is the sole authoritative writer, so concurrent KV writes are never clobbered.
    const latestKvBatches = await Promise.all(kvKeysToInspect.map(k => bb.storage.kv.get<unknown>(k)));
    const extraKvRecords: ChatCheck[] = [];
    for (let i = 0; i < kvKeysToInspect.length; i++) {
      const parsed = parseValidatedChatCheckArray(latestKvBatches[i]);
      if (parsed === null) {
        throw new Error('Corrupted saved gate check history');
      }
      extraKvRecords.push(...parsed);
    }
    const pendingUnpersisted = getUnpersistedBlockingGates(threadId, hostId, [root]);
    const finalMerged = mergeChatCheckRecords([...mergedRecords, ...extraKvRecords, ...pendingUnpersisted]);
    try {
      upsertSqliteChatChecksSync(threadId, hostId, root, finalMerged);
    } catch (err) {
      addUnpersistedBlockingGates(threadId, hostId, root, finalMerged);
      bumpGateHistoryWriteEpoch(threadId);
      throw err;
    }
    if (pendingUnpersisted.length > 0) {
      clearUnpersistedBlockingGatesForScope(threadId, hostId, root);
    }
    return finalMerged;
  }
  async function persistObservedBlockingGate(opts: {
    threadId: string;
    hostId: string;
    root: string;
    candidates: Pick<Snapshot['candidates'][number], 'path' | 'kind'>[];
    preOutputEvents: readonly HistoryRow[];
    preOutputRecords: readonly ChatCheck[];
    preOutputMaxSeq: number;
    observedGate: ChatCheck['result'];
    allowSingleCandidateFallback: boolean;
  }): Promise<void> {
    if (!opts.root || opts.candidates.length === 0) return;
    if (!opts.observedGate.blocking && opts.observedGate.status !== 'fail') return;
    const hostCaseInsensitive = await resolveHostCaseInsensitive(opts.hostId);
    const fetchedLatestEvents = await readThreadCheckEvents(opts.threadId).catch(() => [...opts.preOutputEvents]);
    // R22-04: Merge `preOutputEvents` with `fetchedLatestEvents` (deduped by seq) so an originating
    // request present before `threads.output` is never evicted by 600 intermediate events.
    const mergedBySeq = new Map<number, HistoryRow>();
    for (const ev of opts.preOutputEvents) mergedBySeq.set(ev.seq, ev);
    for (const ev of fetchedLatestEvents) mergedBySeq.set(ev.seq, ev);
    const latestEvents = [...mergedBySeq.values()].sort((a, b) => a.seq - b.seq);
    const scopedLatestEvents = scopeRowsToActiveCheckout(latestEvents, opts.root, {
      caseInsensitive: hostCaseInsensitive,
    });
    const parsedChecks = readChatChecks(scopedLatestEvents, opts.candidates, {
      activeRoot: opts.root,
      caseInsensitive: hostCaseInsensitive,
    });
    const existingSql = (() => {
      try {
        return readSqliteChatChecksSync(opts.threadId, opts.hostId, [opts.root]) ?? [];
      } catch {
        return [];
      }
    })();
    const scopedPreOutputEvents = scopeRowsToActiveCheckout([...opts.preOutputEvents], opts.root, {
      caseInsensitive: hostCaseInsensitive,
    });
    let maxPreOutputRequestSeq = 0;
    for (const ev of scopedPreOutputEvents) {
      if (ev.type === 'client/turn/requested' && ev.seq > maxPreOutputRequestSeq) {
        maxPreOutputRequestSeq = ev.seq;
      }
    }
    // Pass merged `latestEvents` (not pre-stripped) so resolveObservedReplyGateCheck sees `environment-directory-updated`
    // boundaries (R21-04) and ALWAYS pass `maxPreOutputRequestSeq` (including `0`, never `Infinity` — R22-04) so
    // post-output requests never re-attribute an earlier reply or contaminate a freshly switched checkout.
    const attributed = resolveObservedReplyGateCheck(
      latestEvents,
      opts.candidates,
      opts.observedGate,
      opts.preOutputMaxSeq,
      {
        allowSingleCandidateFallback: opts.allowSingleCandidateFallback,
        activeRoot: opts.root,
        caseInsensitive: hostCaseInsensitive,
        maxPreOutputRequestSeq,
      },
    );
    const toPersistRaw: ChatCheck[] = [...parsedChecks];
    if (attributed) {
      const combinedForCaptureCheck = [...existingSql, ...opts.preOutputRecords, ...parsedChecks];
      if (!isObservedGateAlreadyCaptured(parsedChecks, scopedLatestEvents, combinedForCaptureCheck, attributed)) {
        toPersistRaw.push(attributed);
      }
    }
    const mergedToPersist = mergeChatCheckRecords(toPersistRaw);
    if (mergedToPersist.length === 0) return;
    try {
      upsertSqliteChatChecksSync(opts.threadId, opts.hostId, opts.root, mergedToPersist);
    } catch {
      // Preserve ALL confirmed blocking records (both parsed event checks and synthetic observed checks)
      // scoped strictly by (threadId, hostId, root) when SQLite write fails (R19-03 / R19-04).
      const blockingToPreserve = mergedToPersist.filter(
        rec => rec.result.blocking || rec.result.status === 'fail',
      );
      if (blockingToPreserve.length > 0) {
        addUnpersistedBlockingGates(opts.threadId, opts.hostId, opts.root, blockingToPreserve);
        bumpGateHistoryWriteEpoch(opts.threadId);
      }
    }
  }
  const initialSettings = await settings.get();
  let enabled = initialSettings.enabled;
  applyTrustedAifDirs(initialSettings.trustedAifDirs);
  applyHandoffStartThreads(initialSettings.handoffStartThreads);
  settings.onChange(next => {
    enabled = next.enabled;
    applyTrustedAifDirs(next.trustedAifDirs);
    applyHandoffStartThreads(next.handoffStartThreads);
    const ids = new Set<string>();
    for (const listeners of watchers.values()) for (const id of listeners) ids.add(id);
    bb.rpc.experimental_invalidate(['system-instructions', ...[...ids].map(threadTag)]);
  });
  const queues = new Map<string, Promise<unknown>>();
  let disposed = false;
  const db = bb.storage.database();
  const tableExists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const upgrading = tableExists('handoff_profiles') && !tableExists('handoff_thread_research');
  const existingProjects = upgrading ? await bb.sdk.projects.list({ includePersonal: true }) : [];
  db.transaction(() => {
    // Migration 17 is already shipped. Preserve explicit nulls across its JSON Merge Patch.
    const originalProfiles = upgrading ? db.prepare("SELECT owner,value FROM handoff_profiles WHERE scope='project'").all() as {owner:string;value:string}[] : [];
    const hasStrictRuns = tableExists('strict_runs') && tableExists('strict_run_leases');
    bb.storage.migrate(db, frozenPluginMigrations(hasStrictRuns));
    const preserve = db.prepare(`INSERT OR IGNORE INTO handoff_profiles VALUES ('project',?,'{"explore":true,"grilling":true}')`);
    for (const project of existingProjects) preserve.run(project.id);
    const restoreProfile = db.prepare(`UPDATE handoff_profiles SET value=json_insert(?,'$.explore',json('true'),'$.grilling',json('true')) WHERE scope='project' AND owner=?`);
    for (const profile of originalProfiles) restoreProfile.run(profile.value,profile.owner);
  }).immediate();
  ensureHandoffServerTables(db);
  db.prepare(
    "UPDATE aifh_recovery_fixes SET state = 'failed', error_text = COALESCE(error_text, ?), updated_at = ? WHERE child_thread_id IS NULL AND state IN ('running', 'stopping')",
  ).run('Ремонтный тред не был создан до сбоя или перезапуска.', new Date().toISOString());
  let handoffCore!: HandoffCoreHandle;
  const THREAD_TRACKER_LIMIT = 500;
  const setBounded = <V,>(map: Map<string, V>, key: string, value: V) => {
    if (map.has(key)) map.delete(key);
    else if (map.size >= THREAD_TRACKER_LIMIT) map.delete(map.keys().next().value!);
    map.set(key, value);
  };
  const addBounded = (set: Set<string>, key: string) => {
    if (set.has(key)) set.delete(key);
    else if (set.size >= THREAD_TRACKER_LIMIT) set.delete(set.keys().next().value!);
    set.add(key);
  };
  const threadSectionIds = new Map<string, string | null>();
  const environmentWorktreeFlags = new Map<string, boolean>();
  const threadWorktreeFlags = new Map<string, boolean>();
  const resolveThreadEnvId = (
    thread: {
      id?: string;
      environmentId?: string | null;
      environment?: { id?: string | null } | null;
      workEnvironmentIds?: readonly string[] | null;
    },
    site: string,
  ): string | null => {
    const resolved = resolveThreadEnvironmentId(thread);
    if (resolved && !thread.environment?.id && thread.environmentId == null) {
      bb.log.debug(
        `aif-chat: ${site} resolved workEnvironmentIds[0]=${resolved} threadId=${thread.id ?? 'unknown'}`,
      );
    }
    return resolved;
  };
  const rememberWorktreeFromThread = (thread: {
    id: string;
    environmentId?: string | null;
    environmentIsWorktree?: boolean | null;
    environment?: { id?: string | null; isWorktree?: boolean | null; providerId?: string | null } | null;
    workEnvironmentIds?: readonly string[] | null;
  }) => {
    const isWt = isWorktreeEnvironment({
      environmentIsWorktree: thread.environmentIsWorktree,
      isWorktree: thread.environment?.isWorktree,
      providerId: thread.environment?.providerId,
    });
    if (isWt || thread.environmentIsWorktree === false || thread.environment?.isWorktree === false) {
      setBounded(threadWorktreeFlags, thread.id, isWt);
      const envId = resolveThreadEnvId(thread, 'rememberWorktreeFromThread');
      if (envId) setBounded(environmentWorktreeFlags, envId, isWt);
    }
  };
  const THREAD_LIST_PAGE_SIZE = 100;
  const THREAD_LIST_MAX_PAGES = 20;
  const ACTIVE_CHILD_THREAD_STATUSES = new Set(['pending', 'starting', 'active', 'stopping']);
  const PLAN_LOCKED_ACTIONS = new Set([
    'implement',
    'execute-fix',
    'fix-findings',
    'improve',
    'verify',
    'done',
    'archive-plan',
    'commit',
    'basic-implement',
    'basic-commit',
  ]);
  const PLAN_LOCKED_CHIP_COMMANDS = new Set([
    'aif-implement',
    'aif-improve',
    'aif-verify',
    'aif-done',
    'aif-archive',
    'aif-commit',
  ]);
  const listAllThreads = async (
    args: Omit<Parameters<typeof bb.sdk.threads.list>[0], 'limit' | 'offset'>,
    options: { pageSize?: number; maxPages?: number; label?: string; requireComplete?: boolean } = {},
  ) => {
    const pageSize = options.pageSize ?? THREAD_LIST_PAGE_SIZE;
    const maxPages = options.maxPages ?? THREAD_LIST_MAX_PAGES;
    const label = options.label ?? 'default';
    const rows: Awaited<ReturnType<typeof bb.sdk.threads.list>> = [];
    const seen = new Set<string>();
    for (let page = 0; page < maxPages; page += 1) {
      let batch: Awaited<ReturnType<typeof bb.sdk.threads.list>>;
      try {
        batch = await bb.sdk.threads.list({ ...args, limit: pageSize, offset: page * pageSize });
      } catch (err) {
        if (page > 0 || options.requireComplete) {
          bb.log.warn(
            `aif-chat: threads.list failed on page ${page} label=${label} parentThreadId=${args.parentThreadId ?? 'none'}: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (!options.requireComplete) return rows;
        }
        throw err;
      }
      for (const row of batch) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
      }
      if (batch.length < pageSize) return rows;
    }
    bb.log.warn(
      `aif-chat: threads.list pagination limit reached label=${label} maxPages=${maxPages} pageSize=${pageSize} parentThreadId=${args.parentThreadId ?? 'none'}`,
    );
    if (options.requireComplete) {
      throw new Error(`Не удалось получить полный список тредов (label=${label}): достигнут предел страниц`);
    }
    return rows;
  };
  const listActiveChildWorkers = async (
    parentThreadId: string,
  ): Promise<Array<{ id: string; title: string; status: string }>> => {
    if (!parentThreadId) return [];
    const children = await listAllThreads(
      { parentThreadId, archived: false, includeHidden: true },
      { label: 'activeChildWorkers' },
    ).catch(() => []);
    const active: Array<{ id: string; title: string; status: string }> = [];
    for (const child of children) {
      if (isThreadArchived(child)) continue;
      if (!ACTIVE_CHILD_THREAD_STATUSES.has(child.status)) continue;
      active.push({
        id: child.id,
        title: (child.title ?? '').trim() || 'Дочерний агент',
        status: child.status,
      });
    }
    return active;
  };
  const invalidateCheckoutWatchers = (hostId: string, rootKey: string) => {
    const tags = new Set<string>();
    const prefix = `${hostId}:`;
    const caseInsensitive = getCachedHostCaseInsensitive(hostId);
    for (const [watchKey, listeners] of watchers.entries()) {
      let matched = false;
      if (watchKey.startsWith('[')) {
        try {
          const parts: unknown = JSON.parse(watchKey);
          matched =
            Array.isArray(parts) &&
            parts[0] === 'status/v1' &&
            parts[3] === hostId &&
            typeof parts[2] === 'string' &&
            normalizeWorkspaceDir(parts[2], caseInsensitive) === rootKey;
        } catch {
          matched = false;
        }
      } else if (watchKey.startsWith(prefix)) {
        const watchedRoot = watchKey.slice(prefix.length);
        matched = normalizeWorkspaceDir(watchedRoot, caseInsensitive) === rootKey;
      }
      if (matched) {
        for (const tid of listeners) tags.add(threadTag(tid));
      }
    }
    if (tags.size > 0) bb.rpc.experimental_invalidate([...tags]);
  };
  const clearAndInvalidateActivePlanWorker = (workerThreadId: string) => {
    const tags = new Set<string>();
    for (const cleared of clearActivePlanWorker(db, workerThreadId)) {
      invalidateCheckoutWatchers(cleared.hostId, cleared.rootKey);
      if (cleared.parentThreadId) tags.add(threadTag(cleared.parentThreadId));
      if (cleared.originThreadId) tags.add(threadTag(cleared.originThreadId));
    }
    if (tags.size > 0) bb.rpc.experimental_invalidate([...tags]);
  };
  async function recordPlanLockForThread(
    workerThreadId: string,
    parentThreadId: string,
    environment: Awaited<ReturnType<typeof context>>['environment'],
    planPath: string,
    workerTitle: string,
    originThreadId?: string | null,
  ): Promise<void> {
    if (!planPath || !environment.path) return;
    const caseInsensitive = await resolveHostCaseInsensitive(environment.hostId);
    const rootKey = normalizeWorkspaceDir(environment.path, caseInsensitive);
    recordActivePlanWorker(db, {
      workerThreadId,
      parentThreadId,
      originThreadId: originThreadId ?? null,
      hostId: environment.hostId,
      rootKey,
      planPath: normalizeCheckTarget(planPath),
      workerTitle,
    });
    invalidateCheckoutWatchers(environment.hostId, rootKey);
  }
  const resolveActivePlansElsewhere = async (
    currentThreadId: string,
    hostId: string,
    rootPath: string,
  ): Promise<Map<string, { threadId: string; title: string | null; kind: 'worker' | 'handoff'; workerCount: number }>> => {
    const map = new Map<string, { threadId: string; title: string | null; kind: 'worker' | 'handoff'; workerCount: number }>();
    if (!hostId || !rootPath) return map;
    const caseInsensitive = await resolveHostCaseInsensitive(hostId);
    const rootKey = normalizeWorkspaceDir(rootPath, caseInsensitive);
    // 1. Active Handoff runs on the same checkout owned by another chat
    try {
      for (const hPlan of listActiveHandoffPlansOnCheckout(db, hostId, rootPath, currentThreadId)) {
        const key = normalizeCheckTarget(hPlan.planPath);
        if (!key) continue;
        map.set(key, {
          threadId: hPlan.threadId,
          title: hPlan.title,
          kind: 'handoff',
          workerCount: 1,
        });
      }
    } catch {
      // Best-effort Handoff lookup
    }
    // 2. Active AI Factory workers / executions on the same checkout owned by another chat (live-verified)
    const workerRows = (() => {
      try {
        return listActivePlanWorkersOnCheckout(db, hostId, rootKey, currentThreadId);
      } catch {
        return [];
      }
    })();
    for (const row of workerRows) {
      let isLive = false;
      try {
        const live = await bb.sdk.threads.get({ threadId: row.worker_thread_id });
        isLive = !isThreadArchived(live) && ACTIVE_CHILD_THREAD_STATUSES.has(live.status);
      } catch {
        isLive = false;
      }
      if (!isLive) {
        try {
          db.prepare('DELETE FROM aif_active_plan_workers WHERE worker_thread_id = ?').run(row.worker_thread_id);
        } catch {
          // Ignore DB close during shutdown
        }
        continue;
      }
      const key = normalizeCheckTarget(row.plan_path);
      if (!key) continue;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          threadId: row.parent_thread_id,
          title: row.worker_title || null,
          kind: 'worker',
          workerCount: 1,
        });
      } else if (existing.kind === 'worker') {
        existing.workerCount += 1;
      }
    }
    return map;
  };
  const threadAifOverrides = new Map<string, boolean>();
  const threadHasAifContext = new Set<string>();
  const threadNeedsActivation = new Set<string>();
  const threadPanelSkills = new Set<string>();
  const threadExplicitAifMention = new Set<string>();
  const pendingPlanLaunches = new Map<string, Omit<LaunchFromPlanInput, 'threadId'>>();
  const threadPendingPlanLaunch = new Set<string>();
  const grillingLastEventSeq = new Map<string, number>();
  bb.events.on('experimental_thread.events', async ({ thread, sequence }) => {
    setBounded(threadSectionIds, thread.id, thread.sectionId ?? null);
    rememberWorktreeFromThread(thread);
    if (handoffCore && thread.parentThreadId === null) {
      const bridgeView = handoffCore.threadBridge.view(thread.id);
      if (bridgeView.mode === 'grilling' && grillingLastEventSeq.get(thread.id) !== sequence) {
        setBounded(grillingLastEventSeq, thread.id, sequence);
        invalidateHandoffScope(thread.id);
      }
    }
  });
  const AIF_SYSTEM_INSTRUCTIONS = 'For AI Factory/AIFHub work, use aif_chat_status at workflow boundaries or explicit status requests and emit its previewDirective exactly once on its own line. The directive renders real workflow buttons and read-only plan/check progress. Do not wrap it in code. Report the phase actually reached, preserve exact owner handoffs and gate blocks. Never add a directive after a required final aif-gate-result or proposed_plan, or inside an exact-handoff-only response. Native Plan responses must end with the plan block; the persistent panel discovers the proposal without extra markup. Do not call for unrelated tasks or repeat unchanged cards. When asking the user to confirm scope or answer a clarification, wait for their answer without adding a workflow card. If awaitingUser is true or previewDirective is empty, emit no directive. Existing authorization persists; do not invent approval questions. Buttons are optional navigation, not required questions. No workflow action runs until the user clicks or has already authorized it. Plugin phase is a declaration; file reports are not proof of current PASS.\n\n' + aifModeInstructions() + '\nПри самостоятельном вызове $aif-improve с отдельным +peer в начальных параметрах (в том числе после @пути) соблюдай правила проекта для +peer. --list только перечисляет планы. При конфликте с +check уточни выбор. Убери +peer и используй --no-check для основного анализа. Сохрани предложения отдельно. Поручи независимому рецензенту в свежем контексте только чтение полного плана, всех фаз, исходной задачи и предложений, даже пустых. Покажи ID, одобрение/уточнение/возражение и причины. Дождись выбора владельца (все, отдельные ID или ничего). Проверь зависимые и изменённые поправки повторно.';
  bb.experimental_hooks.on('message.dispatch', async ctx => {
    // BB re-runs this hook when the thread changes state, so the notice cannot open a new turn on its own.
    if (ctx.attempt === 'start-turn' && isStartNotice(ctx.input.blocks)) {
      return { action: 'reject', message: 'Ход, для которого было это сообщение Handoff, уже закончился.' };
    }
    setBounded(threadSectionIds, ctx.thread.id, ctx.thread.sectionId ?? null);
    rememberWorktreeFromThread(ctx.thread);
    if (ctx.environment) {
      setBounded(environmentWorktreeFlags, ctx.environment.id, isWorktreeEnvironment(ctx.environment));
      setBounded(threadWorktreeFlags, ctx.thread.id, isWorktreeEnvironment(ctx.environment));
    } else if (ctx.environmentIntent?.kind === 'provider') {
      const intentWorktree = isWorktreeEnvironment({ environmentProviderId: ctx.environmentIntent.environmentProviderId });
      if (intentWorktree) setBounded(threadWorktreeFlags, ctx.thread.id, true);
    }
    const markers = ctx.input.blocks.flatMap(p => p.type === 'text' ? p.mentions.map(m => m.resource) : [])
      .filter(r => r.kind === 'plugin' && r.pluginId === 'aif-chat');
    if (markers.some(r => r.kind === 'plugin' && r.itemId === `${AIF_MENTION.provider}:${AIF_MENTION.id}`)) {
      addBounded(threadHasAifContext, ctx.thread.id);
      addBounded(threadPanelSkills, ctx.thread.id);
      addBounded(threadExplicitAifMention, ctx.thread.id);
      if (threadNeedsActivation.delete(ctx.thread.id)) {
        bb.rpc.experimental_invalidate([threadTag(ctx.thread.id)]);
      }
    }
    const handoffMarker = markers.find(
      r => r.kind === 'plugin' && r.itemId.startsWith('handoff:') && !r.itemId.startsWith('handoff:factory/'),
    );
    if (handoffMarker && handoffMarker.kind === 'plugin') {
      if (handoffMarker.itemId.startsWith('handoff:launch/')) {
        // Keep message.dispatch fast (<10s BB hook budget) and never create a Handoff task
        // before bb.sdk.threads.spawn commits the parent thread. `handoffLaunchPlan` binds
        // and starts the task immediately after threads.spawn returns.
        addBounded(threadPendingPlanLaunch, ctx.thread.id);
      } else if (handoffMarker.itemId.startsWith('handoff:draft/')) {
        const draftId = handoffMarker.itemId.slice('handoff:draft/'.length);
        const draft = handoffCore.threadBridge.getDraft({ draftId });
        if (draft && !draft.threadId) {
          const draftMetaKey = `handoff-draft-meta:${draft.id}`;
          const draftMeta = await bb.storage.kv.get<{
            previous?: HandoffSelection | null;
            exploreModel?: HandoffSelection | null;
          }>(draftMetaKey);
          await bb.storage.kv.delete(draftMetaKey);
          const resolvedEnvironmentId =
            ctx.environment?.id && !ctx.environment.id.startsWith('env:')
              ? ctx.environment.id
              : draft.environmentId;
          const draftHostId = ctx.environment?.hostId ?? draft.hostId;
          const draftRootPath = ctx.environment?.path ?? draft.rootPath;
          const runStartDraft = () =>
            handoffCore.threadBridge.startDraft({
              draftId: draft.id,
              projectId: draft.projectId,
              environmentId: resolvedEnvironmentId,
              hostId: draftHostId,
              rootPath: draftRootPath,
              projectName: draft.projectName,
              threadId: ctx.thread.id,
              explore: draft.explore,
              grilling: draft.grilling,
              autoMode: draft.autoMode,
              plannerMode: draft.plannerMode,
              activation: draft.activation,
              requireMention: draft.requireMention,
              providerId: ctx.thread.providerId,
            });
          const boundDraft =
            draftHostId && draftRootPath
              ? await serial(aifConfigLockKey(draftHostId, draftRootPath), runStartDraft)
              : await runStartDraft();
          if (draftMeta && 'previous' in draftMeta && draftMeta.previous !== undefined) {
            await bb.storage.kv.set(`handoff-previous:${ctx.thread.id}`, draftMeta.previous);
          }
          if (draftMeta && 'exploreModel' in draftMeta && draftMeta.exploreModel !== undefined) {
            const activation = boundDraft?.activation || draft.activation;
            const preTaskKey = activation ? `thread:${ctx.thread.id}:${activation}` : `thread:${ctx.thread.id}`;
            const existingProfile = readStoredProfile(db, 'task', [preTaskKey]);
            writeStoredProfile(db, 'task', preTaskKey, {
              ...existingProfile,
              exploreModel: draftMeta.exploreModel,
            });
          }
        }
      } else if (ctx.environment?.path && ctx.environment?.hostId) {
        const currentBridge = handoffCore.threadBridge.view(ctx.thread.id);
        if (currentBridge.mode === 'off') {
          await serialMany(
            collectHandoffEnableLockKeys(ctx.thread.id, ctx.environment.hostId, ctx.environment.path),
            () =>
              handoffCore.threadBridge.enable({
                threadId: ctx.thread.id,
                projectId: ctx.project.id,
                environmentId: ctx.environment!.id,
                hostId: ctx.environment!.hostId,
                rootPath: ctx.environment!.path!,
                projectName: ctx.project.name,
                providerId: ctx.thread.providerId,
              }),
          );
        }
      }
      bb.rpc.experimental_invalidate([threadTag(ctx.thread.id)]);
    } else if (ctx.thread.parentThreadId === null && ctx.environment?.path && ctx.environment?.hostId) {
      const visibleText = ctx.input.blocks
        .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text' && (p as { visibility?: string }).visibility !== 'agent-only')
        .map(p => p.text.trim())
        .filter(Boolean)
        .join('\n')
        .trim();
      const cmdMention = ctx.input.blocks
        .flatMap(p => (p.type === 'text' ? p.mentions.map(m => m.resource) : []))
        .find(r => r.kind === 'command' && /^aif(?:-[a-z0-9]+)*$/.test(r.name));
      const cmdId =
        /^[/$](aif(?:-[a-z0-9]+)*)(?=$|[\s\r\n])/.exec(visibleText)?.[1] ??
        (cmdMention?.kind === 'command' ? cmdMention.name : '');
      const isListOnly = /(?:^|\s)--list(?=$|\s)/.test(visibleText);
      if (!isListOnly && (PLAN_LOCKED_CHIP_COMMANDS.has(cmdId) || cmdId === 'aif-fix')) {
        const rawAtTarget = /(?:^|\s)"?@([^"\s]+)"?/.exec(visibleText)?.[1] ?? '';
        const explicitTarget =
          rawAtTarget && (rawAtTarget.includes('/') || rawAtTarget.toLowerCase().endsWith('.md'))
            ? rawAtTarget
            : '';
        const savedSel = await bb.storage.kv.get<Selection>(`selection:${ctx.thread.id}`).catch(() => undefined);
        let selectedPlanPath =
          explicitTarget ||
          (savedSel && savedSel.environmentId === ctx.environment.id && !savedSel.newTask ? savedSel.target : '');
        let selectedKind: string | null = null;
        if (!selectedPlanPath && !savedSel?.newTask) {
          for (const [watchKey, listeners] of watchers.entries()) {
            if (!listeners.has(ctx.thread.id)) continue;
            const cachedRow = cacheRead.get(watchKey) as { value: string } | undefined;
            if (!cachedRow) continue;
            try {
              const parsed = JSON.parse(cachedRow.value) as { target?: { path?: string; kind?: string } | null };
              if (parsed?.target?.path) {
                selectedPlanPath = parsed.target.path;
                selectedKind = parsed.target.kind ?? null;
                break;
              }
            } catch {}
          }
        }
        const shouldLockFix =
          cmdId !== 'aif-fix' ||
          selectedKind === 'fix' ||
          /(?:^|\/)fix_plan\.md$/i.test(selectedPlanPath);
        if (selectedPlanPath && shouldLockFix) {
          await recordPlanLockForThread(
            ctx.thread.id,
            ctx.thread.id,
            {
              id: ctx.environment.id,
              projectId: ctx.project.id,
              hostId: ctx.environment.hostId,
              path: ctx.environment.path,
              status: 'ready',
              lifecycle: { phase: 'active' },
            } as Awaited<ReturnType<typeof context>>['environment'],
            selectedPlanPath,
            (ctx.thread.title ?? '').trim() || cmdId,
          ).catch(() => undefined);
        }
      }
    }
    return { action: 'proceed' };
  });
  const versionScopes = new Map<string, string>();
  const readLocalVersions = (key: string) => {
    const row = db.prepare('SELECT at, value FROM local_versions WHERE key = ?').get(key) as { at: number; value: string } | undefined;
    if (!row || !versionSampleFresh(row.at)) return null;
    try {
      const value = snapshotSchema.shape.versions.safeParse(JSON.parse(row.value));
      return value.success ? { versions: value.data, checkedAt: new Date(row.at).toISOString() } : null;
    } catch { return null; }
  };
  const cacheRead = db.prepare('SELECT at, value FROM status_cache WHERE key = ?');
  const cacheWrite = db.prepare('INSERT INTO status_cache (key, at, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET at=excluded.at, value=excluded.value');
  const modeRead = db.prepare('SELECT enabled FROM project_modes WHERE project_id = ?');
  const modeWrite = db.prepare('INSERT INTO project_modes (project_id, enabled, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at');
  const getMode = (projectId: string) => (modeRead.get(projectId) as { enabled: number } | undefined)?.enabled === 1;
  const setMode = (projectId: string, on: boolean) => { modeWrite.run(projectId, on ? 1 : 0, Date.now()); };
  let monotonicTs = Date.now();
  try {
    const maxWf = db.prepare('SELECT MAX(updated_at) AS max_ts FROM workflow_modes').get() as { max_ts: number | null } | undefined;
    if (maxWf?.max_ts && Number.isFinite(maxWf.max_ts)) {
      monotonicTs = Math.max(monotonicTs, maxWf.max_ts);
    }
  } catch {}
  const nextMonotonicTs = () => {
    monotonicTs = Math.max(Date.now(), monotonicTs + 1);
    return monotonicTs;
  };
  const workflowModeRead = db.prepare('SELECT mode, updated_at FROM workflow_modes WHERE scope_key = ?');
  const workflowModeWrite = db.prepare('INSERT INTO workflow_modes (scope_key, project_id, mode, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope_key) DO UPDATE SET mode=excluded.mode, updated_at=excluded.updated_at');
  const workflowModeDelete = db.prepare('DELETE FROM workflow_modes WHERE scope_key = ?');
  const readWorkflowModeRow = (scopeKey: string): { mode: WorkflowMode; updatedAt: number } | null => {
    const row = workflowModeRead.get(scopeKey) as { mode: string; updated_at: number } | undefined;
    if (!row || !(WORKFLOW_MODES as readonly string[]).includes(row.mode)) return null;
    return { mode: row.mode as WorkflowMode, updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0 };
  };
  const readStoredWorkflowMode = (scopeKey: string): WorkflowMode | null => readWorkflowModeRow(scopeKey)?.mode ?? null;
  const lastActiveWorkflowModes = new Map<string, 'aif' | 'handoff'>();
  const rememberLastActiveMode = (scopeKey: string, mode: WorkflowMode | null | undefined) => {
    if (mode === 'aif' || mode === 'handoff') setBounded(lastActiveWorkflowModes, scopeKey, mode);
  };
  const saveWorkflowModeRecord = (scopeKey: string, projectId: string, mode: WorkflowMode, isProjectScope: boolean) => {
    const prev = readStoredWorkflowMode(scopeKey);
    if (mode === 'aif' || mode === 'handoff') rememberLastActiveMode(scopeKey, mode);
    else if (prev === 'aif' || prev === 'handoff') rememberLastActiveMode(scopeKey, prev);
    workflowModeWrite.run(scopeKey, projectId, mode, nextMonotonicTs());
    if (isProjectScope) setMode(projectId, mode === 'aif');
  };
  const readEffectiveMode = (scope: Pick<ResolvedScope, 'projectId' | 'scopeKey' | 'scopeLevel' | 'lookupKeys'>) =>
    resolveEffectiveWorkflowMode(scope, readStoredWorkflowMode, getMode(scope.projectId));
  const workflowModeView = (scope: ResolvedScope): WorkflowModeView => {
    const effective = readEffectiveMode(scope);
    const lastActiveMode = effective.mode !== 'off'
      ? effective.mode
      : (scope.lookupKeys.map(k => lastActiveWorkflowModes.get(k)).find(Boolean)
        ?? (effective.projectMode !== 'off' ? effective.projectMode : undefined));
    return {
      projectId: scope.projectId,
      mode: effective.mode,
      scopeKey: scope.scopeKey,
      scopeLevel: scope.scopeLevel,
      scopeLabel: scope.scopeLabel,
      inherited: effective.inherited,
      projectMode: effective.projectMode,
      ...(lastActiveMode ? { lastActiveMode } : {}),
    };
  };
  type WorkflowScopeInput = { threadId?: string; projectId?: string; environmentId?: string; hostId?: string; path?: string; folderId?: string };
  type ProjectFolderEntry = z.infer<typeof projectFolderEntrySchema>;
  const projectFolderLocations = (folder: ProjectFolderEntry): { hostId: string; path: string }[] => {
    const out: { hostId: string; path: string }[] = [];
    if (folder.hostId && folder.path && !folder.path.startsWith('@group/')) {
      out.push({ hostId: folder.hostId, path: folder.path });
    }
    for (const p of folder.paths ?? []) {
      if (p.hostId && p.path && !p.path.startsWith('@group/')) {
        out.push({ hostId: p.hostId, path: p.path });
      }
    }
    return out;
  };
  async function listProjectFolders(projectId: string): Promise<ProjectFolderEntry[]> {
    try {
      const res = await bb.sdk.plugins.callRpc({
        pluginId: 'project-folders',
        method: 'sections_list',
        input: { projectId },
        outputSchema: projectFoldersSectionsSchema,
        signal: AbortSignal.timeout(2000),
      });
      return res.sections.filter(f => f.projectId === projectId && f.kind !== 'group' && !f.path.startsWith('@group/'));
    } catch {
      try {
        const res = await bb.sdk.plugins.callRpc({
          pluginId: 'project-folders',
          method: 'list',
          input: null,
          outputSchema: projectFoldersListSchema,
          signal: AbortSignal.timeout(2000),
        });
        return res.folders.filter(f => f.projectId === projectId && f.kind !== 'group' && !f.path.startsWith('@group/'));
      } catch { return []; }
    }
  }
  async function resolveProjectFolderById(projectId: string, folderId: string, preferredHostId?: string | null): Promise<{ hostId: string; path: string; name?: string } | null> {
    const folders = await listProjectFolders(projectId);
    const found = folders.find(f => f.id === folderId);
    if (!found) return null;
    const locations = projectFolderLocations(found);
    const chosen = (preferredHostId ? locations.find(l => l.hostId === preferredHostId) : null) ?? locations[0];
    return chosen ? { hostId: chosen.hostId, path: chosen.path, name: found.name } : null;
  }
  async function resolveProjectFolderByPath(projectId: string, hostId: string, targetPath: string): Promise<{ matched: boolean; exactName: string | null }> {
    const folders = await listProjectFolders(projectId);
    if (folders.length === 0) return { matched: false, exactName: null };
    const locations = folders.flatMap(projectFolderLocations);
    if (!isAllowedWorkspacePath(hostId, targetPath, locations)) return { matched: false, exactName: null };
    const targetNorm = normalizeScopePath(targetPath);
    const exact = folders.find(f =>
      projectFolderLocations(f).some(l => l.hostId === hostId && sameWorkspaceDir(normalizeScopePath(l.path), targetNorm)),
    );
    return { matched: true, exactName: exact?.name ?? null };
  }
  type WorkspaceRef = { hostId: string; path: string };
  const isAllowedWorkspacePath = (hostId: string, targetPath: string, sources: readonly { hostId: string; path: string }[]) => {
    const target = normalizeScopePath(targetPath);
    if (!target || target.split('/').includes('..')) return false;
    return sources.some(s => {
      if (s.hostId !== hostId || !s.path) return false;
      const base = normalizeScopePath(s.path);
      if (!base) return false;
      return sameWorkspaceDir(base, target)
        || target.startsWith(base + '/')
        || target.toLowerCase().startsWith(base.toLowerCase() + '/');
    });
  };
  async function resolveWorkflowScope(input: WorkflowScopeInput): Promise<{ threadId?: string; scope: ResolvedScope; workspace: WorkspaceRef | null }> {
    if ((input.threadId ? 1 : 0) + (input.projectId ? 1 : 0) !== 1) throw new Error('Укажите ровно один параметр: threadId или projectId.');
    let projectId: string;
    let hostId: string | null = input.hostId ?? null;
    let path: string | null = input.path ?? null;
    let sectionId: string | null = null;
    let sectionName: string | null = null;
    let explicitSection = false;
    let trustedWorkspace = false;
    if (input.threadId) {
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      projectId = thread.projectId;
      sectionId = thread.sectionId ?? null;
      setBounded(threadSectionIds, input.threadId, sectionId);
      const threadEnvId = resolveThreadEnvId(thread, 'resolveWorkflowScope');
      if (threadEnvId) {
        let env: Awaited<ReturnType<typeof bb.sdk.environments.get>> | null = null;
        try { env = await bb.sdk.environments.get({ environmentId: threadEnvId }); } catch { env = null; }
        if (env) setBounded(environmentWorktreeFlags, env.id, isWorktreeEnvironment(env));
        if (env && env.projectId === projectId && env.path && !isWorktreeEnvironment(env)) {
          hostId = env.hostId;
          path = env.path;
          trustedWorkspace = true;
        }
      }
    } else {
      projectId = input.projectId!;
      if (input.environmentId) {
        let env: Awaited<ReturnType<typeof bb.sdk.environments.get>> | null = null;
        try { env = await bb.sdk.environments.get({ environmentId: input.environmentId }); } catch { env = null; }
        if (env) setBounded(environmentWorktreeFlags, env.id, isWorktreeEnvironment(env));
        if (env && env.projectId === projectId && env.path && !isWorktreeEnvironment(env)) {
          hostId = env.hostId;
          path = env.path;
          trustedWorkspace = true;
        }
      } else if (input.folderId) {
        const folder = await resolveProjectFolderById(projectId, input.folderId, hostId);
        if (folder) {
          hostId = folder.hostId;
          path = folder.path;
          sectionName = folder.name ?? null;
          explicitSection = true;
          trustedWorkspace = true;
        } else {
          sectionId = input.folderId;
        }
      }
    }
    let project: Awaited<ReturnType<typeof bb.sdk.projects.get>> | null = null;
    try { project = await bb.sdk.projects.get({ projectId }); } catch { project = null; }
    const sources = project?.sources?.map(s => ({ hostId: s.hostId, path: s.path })) ?? null;
    let workspace: WorkspaceRef | null = null;
    if (hostId && path) {
      if (trustedWorkspace || (sources && sources.length > 0 && isAllowedWorkspacePath(hostId, path, sources))) {
        workspace = { hostId, path };
      } else {
        const folderMatch = await resolveProjectFolderByPath(projectId, hostId, path);
        if (folderMatch.matched) {
          workspace = { hostId, path };
          explicitSection = true;
          if (!sectionName && folderMatch.exactName) sectionName = folderMatch.exactName;
        }
      }
    } else if (project?.sources?.length) {
      const localSources = project.sources.filter(s => s.hostId && s.path && (!hostId || s.hostId === hostId));
      const fallback = localSources.find(s => s.isDefault) ?? localSources[0];
      if (fallback?.hostId && fallback.path) workspace = { hostId: fallback.hostId, path: fallback.path };
    }
    const scope = resolveCanonicalScope(
      { projectId, hostId, path, sectionId, sectionName, projectName: project?.name ?? null, explicitSection },
      sources,
    );
    return { threadId: input.threadId, scope, workspace };
  }
  const cache = new SnapshotCache({
    read(key) {
      const row = cacheRead.get(key) as { at: number; value: string } | undefined;
      if (!row) return null;
      const parsed = snapshotSchema.safeParse(JSON.parse(row.value));
      return parsed.success && Number.isFinite(row.at) ? { at: row.at, value: parsed.data } : null;
    },
    write(key, entry) {
      const json = JSON.stringify(entry.value);
      if (Buffer.byteLength(json) > 1024 * 1024) return;
      cacheWrite.run(key, entry.at, json);
      db.prepare('DELETE FROM status_cache WHERE key IN (SELECT key FROM status_cache ORDER BY at DESC LIMIT -1 OFFSET 100)').run();
    },
    changed(key) { const ids = watchers.get(key); if (ids?.size) bb.rpc.experimental_invalidate([...ids].map(threadTag)); },
  });
  const histories = new Map<string, { at: number; records: ChatCheck[]; events?: HistoryRow[]; error?: boolean }>();
  const historyLoads = new Map<string, Promise<void>>();
  const historyEpochs = new Map<string, number>();
  function chatHistoryKey(threadId: string, environmentId: string, hostId: string, snapshot: Snapshot) {
    const epoch = historyEpochs.get(threadId) ?? 0;
    return JSON.stringify([threadId, environmentId, hostId, snapshot.root, snapshot.candidates.map(c => [c.path, c.kind]), epoch]);
  }
  async function chatChecks(threadId: string, environmentId: string, hostId: string, snapshot: Snapshot, fresh: boolean) {
    if (!snapshot.candidates.length || deletedThreads.has(threadId)) return;
    const hostCaseInsensitive = await resolveHostCaseInsensitive(hostId);
    const epoch = historyEpochs.get(threadId) ?? 0;
    const key = chatHistoryKey(threadId, environmentId, hostId, snapshot);
    const checkoutKey = chatCheckoutStorageKey(threadId, hostId, snapshot.root, hostCaseInsensitive);
    if (!histories.has(key)) {
      const initialSaved = await readAllSavedChatChecks(threadId, hostId, [snapshot.root], [environmentId]).catch(() => null);
      if (deletedThreads.has(threadId) || epoch !== (historyEpochs.get(threadId) ?? 0)) return;
      if (initialSaved === null) {
        histories.set(key, { at: 0, records: [], error: true });
      } else {
        histories.set(key, { at: 0, records: mergeChatCheckRecords(initialSaved) });
      }
    }
    const load = async () => {
      try {
        const rows: Awaited<ReturnType<typeof bb.sdk.threads.events.list>> = [];
        let beforeSeq: string | undefined;
        for (let page = 0; page < 6; page++) {
          const batch = await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '100', beforeSeq,
            types: ['item/completed', 'client/turn/requested'] });
          if (disposed || deletedThreads.has(threadId) || epoch !== (historyEpochs.get(threadId) ?? 0)) return;
          rows.push(...batch);
          if (batch.length < 100) break;
          beforeSeq = String(Math.min(...batch.map(row => row.seq)));
        }
        if (disposed || deletedThreads.has(threadId)) return;
        const history = await serial(`history:${checkoutKey}`, async () => {
          if (disposed || deletedThreads.has(threadId) || epoch !== (historyEpochs.get(threadId) ?? 0)) return null;
          const allSaved = await readAllSavedChatChecks(threadId, hostId, [snapshot.root], [environmentId]);
          if (disposed || deletedThreads.has(threadId) || epoch !== (historyEpochs.get(threadId) ?? 0)) return null;
          if (allSaved === null) {
            throw new Error('Corrupted saved gate check history');
          }
          const combinedRaw = [
            ...allSaved,
            ...readChatChecks(rows, snapshot.candidates, {
              activeRoot: snapshot.root,
              caseInsensitive: hostCaseInsensitive,
            }),
          ];
          const merged = mergeChatCheckRecords(combinedRaw);
          const persisted = await persistChatCheckHistory(threadId, environmentId, hostId, snapshot.root, merged);
          return {
            at: Date.now(),
            records: persisted,
            events: rows,
          };
        });
        if (!history || disposed || deletedThreads.has(threadId) || epoch !== (historyEpochs.get(threadId) ?? 0)) return;
        if (histories.size > 100) histories.clear();
        histories.set(key, history);
        bb.rpc.experimental_invalidate([threadTag(threadId)]);
      } catch (error) {
        if (disposed || deletedThreads.has(threadId) || epoch !== (historyEpochs.get(threadId) ?? 0)) return;
        bb.log.warn(`Chat gate history: ${error instanceof Error ? error.message.slice(0, 500) : 'unavailable'}`);
        const history = histories.get(key) ?? { at: 0, records: [] };
        history.at = Date.now() - 45000;
        history.error = true;
        histories.set(key, history);
        bb.rpc.experimental_invalidate([threadTag(threadId)]);
      }
    };
    if (fresh) {
      // Never reuse an in-flight read that began before this fresh check was requested.
      const priorLoad = historyLoads.get(key);
      if (priorLoad) {
        await priorLoad.catch(() => {});
      }
      const freshLoad = load().finally(() => { if (historyLoads.get(key) === freshLoad) historyLoads.delete(key); });
      historyLoads.set(key, freshLoad);
      await freshLoad;
    } else if (Date.now() - (histories.get(key)?.at ?? 0) > 60000) {
      if (!historyLoads.has(key)) {
        const pending = load().finally(() => { if (historyLoads.get(key) === pending) historyLoads.delete(key); });
        historyLoads.set(key, pending);
      }
      void historyLoads.get(key)?.catch(() => {});
    }
    const history = histories.get(key);
    if (history) attachChatChecks(snapshot, history.records);
    if (history?.error) snapshot.diagnostics.push('История gate не обновилась; показаны сохранённые результаты.');
  }
  async function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const current = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    queues.set(key, current);
    try { return await current; } finally { if (queues.get(key) === current) queues.delete(key); }
  }
  async function serialMany<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    const uniqueSorted = [...new Set(keys.filter(Boolean))].sort();
    const run = (index: number): Promise<T> =>
      index >= uniqueSorted.length ? fn() : serial(uniqueSorted[index]!, () => run(index + 1));
    return run(0);
  }
  async function context(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    const threadEnvId = resolveThreadEnvId(thread, 'context');
    if (!threadEnvId) throw new Error('У чата нет рабочей среды.');
    const environment = await bb.sdk.environments.get({ environmentId: threadEnvId });
    if (environment.status !== 'ready' || environment.lifecycle.phase !== 'active' || !environment.path) throw new Error('Рабочая среда недоступна.');
    if (environment.projectId !== thread.projectId) throw new Error('Среда не соответствует проекту чата.');
    noteEnvironment(threadId, environment.id);
    await persistSeenThreadEnvironment(threadId, environment.id);
    return { thread, environment };
  }
  type ResolvedTarget = {
    threadId?: string;
    projectId: string;
    providerId: string;
    environment: { id: string | null; projectId: string; hostId: string; path: string };
  };
  async function resolveTarget(input: WorkflowScopeInput | string): Promise<ResolvedTarget> {
    const scopeInput: WorkflowScopeInput = typeof input === 'string' ? { threadId: input } : input;
    if (scopeInput.threadId) {
      const { thread, environment } = await context(scopeInput.threadId);
      return {
        threadId: thread.id,
        projectId: thread.projectId,
        providerId: thread.providerId || 'codex',
        environment: { id: environment.id, projectId: environment.projectId, hostId: environment.hostId, path: environment.path! },
      };
    }
    if (!scopeInput.projectId) throw new Error('Укажите threadId или projectId.');
    const projectId = scopeInput.projectId;
    let hostId: string | null = scopeInput.hostId ?? null;
    let path: string | null = scopeInput.path ?? null;
    let environmentId: string | null = null;
    if (scopeInput.environmentId) {
      const env = await bb.sdk.environments.get({ environmentId: scopeInput.environmentId });
      if (env.status !== 'ready' || env.lifecycle.phase !== 'active' || !env.path) throw new Error('Рабочая среда недоступна.');
      if (env.projectId !== projectId) throw new Error('Среда не соответствует проекту.');
      hostId = env.hostId;
      path = env.path;
      environmentId = env.id;
    } else if (scopeInput.folderId) {
      const folder = await resolveProjectFolderById(projectId, scopeInput.folderId, hostId);
      if (folder) {
        hostId = folder.hostId;
        path = folder.path;
      }
    }
    if (!hostId || !path) {
      const project = await bb.sdk.projects.get({ projectId });
      const source = project.sources?.find(s => s.isDefault && s.hostId && s.path)
        ?? project.sources?.find(s => s.hostId && s.path);
      if (source) {
        hostId = hostId ?? source.hostId;
        path = path ?? source.path;
      }
    } else if (!scopeInput.environmentId && !scopeInput.folderId) {
      let project: Awaited<ReturnType<typeof bb.sdk.projects.get>> | null = null;
      try { project = await bb.sdk.projects.get({ projectId }); } catch { project = null; }
      const sources = (project?.sources ?? []).filter(s => s.hostId && s.path);
      if (sources.length > 0 && !isAllowedWorkspacePath(hostId, path, sources)) {
        const folderMatch = await resolveProjectFolderByPath(projectId, hostId, path);
        if (!folderMatch.matched) {
          throw new Error('Выбранная машина или папка не принадлежат проекту.');
        }
      }
    }
    if (!hostId || !path) throw new Error('У проекта не найдена локальная рабочая папка.');
    return {
      projectId,
      providerId: 'codex',
      environment: { id: environmentId, projectId, hostId, path },
    };
  }
  function preparationKey({ projectId, hostId, path }: { projectId: string; hostId: string; path: string | null }) {
    if (projectId !== 'proj_personal') return `preparation-visible:${projectId}`;
    const folder = createHash('sha256').update(JSON.stringify([hostId, path])).digest('hex');
    return `preparation-visible:${projectId}:${folder}`;
  }
  async function readThreadCheckEvents(threadId: string, maxPages = 6): Promise<HistoryRow[]> {
    const rows: HistoryRow[] = [];
    let beforeSeq: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const batch = await bb.sdk.threads.events.list({
        threadId,
        order: 'desc',
        limit: '100',
        beforeSeq,
        types: ['item/completed', 'client/turn/requested'],
      });
      rows.push(...batch);
      if (batch.length < 100) break;
      beforeSeq = String(Math.min(...batch.map(row => row.seq)));
    }
    return rows;
  }
  const readConfirmation = async (threadId: string) => pendingConfirmation(await bb.sdk.threads.events.list({ threadId,
    order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }));
  async function requireConfirmationAnswer(threadId: string) {
    let pending: boolean;
    try { pending = await readConfirmation(threadId); }
    catch { throw new Error('Не удалось проверить ожидание подтверждения. Обновите статус.'); }
    if (pending) throw new Error('Сначала ответьте на запрос подтверждения в чате.');
  }
  async function contextReport(threadId: string, environment: { id: string; path: string | null; hostId: string }, snapshot: Snapshot,
    rows?: Parameters<typeof readSessionBrief>[0]) {
    if (snapshot.profile !== 'aifhub-openspec' || snapshot.target?.kind !== 'openspec') return;
    await serial(`session-brief:${threadId}`, async () => {
      const key = `session-brief:${threadId}`;
      const scope = JSON.stringify([environment.id, environment.path, environment.hostId]);
      const saved = await bb.storage.kv.get<{ scope: string; reports: SessionBriefReport[] }>(key);
      const reports = saved?.scope === scope ? saved.reports : [];
      const previous = reports.find(r => r.target === snapshot.target!.path);
      const report = rows ? readSessionBrief(rows, snapshot.target, previous) : previous;
      if (report) snapshot.sessionBrief = report;
      else delete snapshot.sessionBrief;
      if (report && report.seq !== previous?.seq) await bb.storage.kv.set(key,
        { scope, reports: [...reports.filter(r => r.target !== report.target).slice(-79), report] });
    });
  }
  const resolveCollectRuntime = (cfg: { runtime: string }, providerId: string) =>
    cfg.runtime === 'auto'
      ? providerId === 'codex' ? 'codex-app'
      : providerId === 'claude-code' ? 'claude'
      : providerId
      : cfg.runtime;
  async function resolveCollectProviderSkills(
    cfg: { runtime: string },
    runtime: string,
    projectId: string,
    environmentId: string,
  ): Promise<string[] | undefined> {
    const isAcpLikeRuntime = runtime.startsWith('acp-') || runtime === 'antigravity-pool' || runtime.startsWith('antigravity-');
    if (cfg.runtime !== 'auto' || !isAcpLikeRuntime) return undefined;
    try {
      const { commands } = await bb.sdk.projects.commands({ projectId, environmentId, provider: runtime });
      return [...new Set(commands.filter(c => c.source === 'skill' && c.origin === 'project' && !c.pluginId
        && c.name.length <= 100 && /^aif(?:-[a-z0-9]+)*$/.test(c.name)).map(c => c.name))].sort().slice(0, 120);
    } catch {
      return [];
    }
  }
  async function status(input: CardRequest, checkUpdates = false, fresh = false, history?: HistoryRow[]): Promise<Snapshot> {
    const config = await settings.get();
    if (!config.enabled) throw new Error('Карточки отключены в настройках плагина.');
    const { thread, environment } = await context(input.threadId);
    const saved = await bb.storage.kv.get<Selection>(`selection:${input.threadId}`);
    const selection = saved?.environmentId === environment.id ? saved : undefined;
    const newTask = !input.target && (input.newTask ?? selection?.newTask ?? false);
    const target = newTask ? '' : input.target || selection?.target || '';
    const phase = input.phase === 'unknown' ? selection?.phase ?? input.phase : input.phase;
    const runtime = resolveCollectRuntime(config, thread.providerId);
    const key = JSON.stringify(['status/v1', environment.id, environment.path, environment.hostId, target, runtime, config.sourceRepo, config.upstreamRepo, config.upstreamRef, newTask,
      // A snapshot read through a link must not outlive the permission for it.
      ...(config.trustedAifDirs ? [config.trustedAifDirs] : [])]);
    const versionKey = JSON.stringify([environment.id, environment.path, environment.hostId, runtime, config.sourceRepo]);
    const remoteKey = `upstream:${environment.hostId}:${config.upstreamRepo}:${config.upstreamRef}`;
    if (versionScopes.size > 100) versionScopes.clear();
    versionScopes.set(input.threadId, versionKey);
    if (!deletedThreads.has(input.threadId)) {
      if (!watchers.has(key) && watchers.size >= THREAD_TRACKER_LIMIT) {
        const oldest = watchers.keys().next().value;
        if (oldest !== undefined) watchers.delete(oldest);
      }
      const listeners = watchers.get(key) ?? new Set<string>(); listeners.add(input.threadId); watchers.set(key, listeners);
    }
    if (fresh || checkUpdates) cache.invalidate(candidate => candidate === key);
    const snapshot = await cache.get(key, async () => {
      const dirty = fresh && thread.status === 'active' ? await bb.storage.kv.get<{ key: string }>(`updating-versions:${input.threadId}`) : null;
      const collect = async () => {
        const local = dirty?.key === versionKey ? null : readLocalVersions(versionKey);
        let checkRemote = false;
        if (checkUpdates) checkRemote = await serial(`version-check:${remoteKey}`, async () => {
          const previous = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey);
          if (previous?.checkedAt && versionSampleFresh(Date.parse(previous.checkedAt))) return false;
          // Reserve the attempt before the host/network call; reloads, parallel
          // workspaces and failed requests must not bypass the daily limit.
          await bb.storage.kv.set(remoteKey, { version: null, sha: null, ref: null, checkedAt: new Date().toISOString(), error: 'Проверка выполняется; повторная попытка доступна через сутки.' });
          return true;
        });
        try {
          const providerSkills = await resolveCollectProviderSkills(config, runtime, thread.projectId, environment.id);
          const collected = await host.call('collect', { root: environment.path!, target, phase: 'unknown', runtime, sourceRepo: config.sourceRepo,
            ...(providerSkills && { providerSkills }), checkUpdates: checkRemote, cachedVersions: local, upstreamRepo: config.upstreamRepo, upstreamRef: config.upstreamRef }, { hostId: environment.hostId });
          if (!local) {
            const at = Date.now();
            db.prepare('INSERT INTO local_versions (key, at, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET at=excluded.at, value=excluded.value')
              .run(versionKey, at, JSON.stringify({ ...collected.versions, installed: null }));
            db.prepare('DELETE FROM local_versions WHERE key IN (SELECT key FROM local_versions ORDER BY at DESC LIMIT -1 OFFSET 100)').run();
            collected.versionsCheckedAt = new Date(at).toISOString();
          } else collected.versionsCheckedAt = local.checkedAt;
          if (checkRemote) {
            const attempt = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey);
            await bb.storage.kv.set(remoteKey, { ...collected.upstream, checkedAt: attempt?.checkedAt ?? new Date().toISOString() });
          }
          return collected;
        } catch (error) {
          if (checkRemote && !disposed) {
            const attempt = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey);
            if (attempt) await bb.storage.kv.set(remoteKey, { ...attempt, error: 'Проверка не завершилась; сохранён суточный интервал повторной попытки.' });
          }
          throw error;
        }
      };
      return !readLocalVersions(versionKey) || dirty?.key === versionKey ? serial(`local-versions:${versionKey}`, collect) : collect();
    }, fresh || checkUpdates);
    // Track unconfigured checkouts scoped by environmentId + TTL so saved unified defaults only auto-apply
    // after a real fresh install in the same checkout, never overwriting an existing/customized project.
    if (!snapshot.configured && snapshot.profile !== 'invalid' && environment.path) {
      if (!(await bb.storage.kv.get(appliedDefaultsKey(environment))) && !(await readValidFreshInstall(environment))) {
        await recordFreshInstall(environment, false);
      }
    } else if (snapshot.configured && snapshot.profile !== 'invalid' && environment.path) {
      const alreadyApplied = Boolean(await bb.storage.kv.get(appliedDefaultsKey(environment)));
      const hasFreshMarker = Boolean(await readValidFreshInstall(environment));
      if (alreadyApplied && hasFreshMarker) {
        await bb.storage.kv.delete(freshInstallKey(environment));
      } else if (
        !alreadyApplied &&
        hasFreshMarker &&
        !hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path)
      ) {
        await autoApplyDefaults(input.threadId, { allowConfigOverwrite: true }).catch(error => {
          bb.log.warn(`[FIX] aif-chat: status defaults auto-apply failed thread=${input.threadId}: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        });
      }
    }
    // After installation, basic plans remain files but are not AI Factory plans.
    // Release only our managed selection, never reinterpret it as a native plan.
    if (snapshot.configured && isBasicPlanPath(target)) {
      if (selection?.target === target) await bb.storage.kv.delete(`selection:${input.threadId}`);
      return status({ ...input, target: '', phase: 'unknown' }, false, true, history);
    }
    if (snapshot.selectionReset && snapshot.profile !== 'invalid' && target) {
      await bb.storage.kv.set(`selection:${input.threadId}`, { environmentId: environment.id, target: '', phase, newTask: true } satisfies Selection);
      await bb.storage.kv.delete(`chat-plan:${input.threadId}`);
      const recovered = await status({ ...input, target: '', newTask: true }, false, true, history);
      recovered.selectionReset = true;
      recovered.diagnostics = [...new Set([...snapshot.diagnostics, ...recovered.diagnostics])];
      return recovered;
    }
    if (newTask && snapshot.profile !== 'invalid') {
      snapshot.target = null;
      snapshot.checks = [];
      snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, 'new-task'])).digest('hex');
    }
    snapshot.upstream = await bb.storage.kv.get<Snapshot['upstream']>(remoteKey) ?? snapshot.upstream;
    if (snapshot.phase !== phase) {
      snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, phase])).digest('hex');
      snapshot.phase = phase;
      snapshot.phaseSource = phase === 'unknown' ? 'Этап не указан; состояние файлов не доказывает активный вызов' : 'Этап указан агентом в карточке; выполнение проверяется BB';
    }
    const projectKey = `${environment.hostId}:${environment.path!}`;
    snapshot.readiness = applySkipped(applyRan(snapshot.readiness, await bb.storage.kv.get<string[]>(`readiness-ran:${projectKey}`) ?? []),
      await bb.storage.kv.get<string[]>(`readiness-skip:${projectKey}`) ?? []);
    await contextReport(input.threadId, environment, snapshot);
    snapshot.threadState = thread.runtime.displayStatus;
    try {
      snapshot.pendingQuestions = (await bb.sdk.threads.interactions.list({ threadId: input.threadId })).length;
      if (snapshot.pendingQuestions > 0) snapshot.threadState = 'awaiting_input';
    } catch { snapshot.pendingQuestions = null; }
    try {
      const rows = await bb.sdk.threads.events.list({ threadId: input.threadId,
        order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] });
      history?.push(...rows);
      snapshot.pendingConfirmation = pendingConfirmation(rows);
      await contextReport(input.threadId, environment, snapshot, rows);
      if (snapshot.profile === 'aifhub-openspec' && snapshot.target?.kind === 'openspec') {
        const reply = [...rows].sort((a, b) => b.seq - a.seq).find(row => row.type === 'item/completed'
          && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId
          && row.data.item.text.replace(/::aif-chat\{[^\n]*\}/g, '').trim());
        if (reply?.type === 'item/completed' && reply.data.item.type === 'agentMessage') {
          const command = rulesSyncCommand(reply.data.item.text, snapshot.target.id);
          if (command) snapshot.rulesSync = { command, seq: reply.seq };
        }
      }
      if (!snapshot.configured && snapshot.profile === 'none' && !snapshot.target) {
        const savedPlan = await bb.storage.kv.get<ChatPlanRecord>(`chat-plan:${input.threadId}`);
        const accepted = savedPlan?.environmentId === environment.id && savedPlan.root === snapshot.root ? savedPlan : null;
        const proposed = readChatPlan(rows);
        const plan = proposed ?? accepted;
        if (plan) snapshot.chatPlan = { seq: plan.seq, hash: plan.hash, title: plan.title,
          accepted: !!accepted && plan.seq === accepted.seq && plan.hash === accepted.hash };
      }
    } catch {
      snapshot.pendingConfirmation = null;
      snapshot.diagnostics.push('Не удалось проверить, ожидается ли подтверждение пользователя. Обновите статус.');
    }
    if (snapshot.pendingConfirmation !== false) snapshot.threadState = 'awaiting_input';
    if (snapshot.sessionBrief) snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, snapshot.sessionBrief])).digest('hex');
    if (snapshot.rulesSync) snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, snapshot.rulesSync])).digest('hex');
    if (snapshot.chatPlan) snapshot.fingerprint = createHash('sha256').update(JSON.stringify([snapshot.fingerprint, snapshot.chatPlan])).digest('hex');
    await chatChecks(input.threadId, environment.id, environment.hostId, snapshot, fresh);
    snapshot.actions = workflowActions(snapshot);
    lockUnchangedChecks(snapshot);
    const activeChildren = await listActiveChildWorkers(input.threadId);
    if (activeChildren.length > 0) {
      snapshot.activeChildren = activeChildren;
    }
    if (snapshot.root && (snapshot.target || snapshot.candidates.length > 0)) {
      const activePlansMap = await resolveActivePlansElsewhere(input.threadId, environment.hostId, snapshot.root);
      if (activePlansMap.size > 0) {
        for (const cand of snapshot.candidates) {
          const hit = activePlansMap.get(normalizeCheckTarget(cand.path));
          if (hit) cand.activeElsewhere = hit;
        }
        if (snapshot.target?.path) {
          const targetHit = activePlansMap.get(normalizeCheckTarget(snapshot.target.path));
          if (targetHit) snapshot.planActiveElsewhere = targetHit;
        }
      }
    }
    if (snapshot.preparation?.length) {
      const key = preparationKey(environment);
      if (requiredPreparationComplete(snapshot.preparation)) {
        snapshot.preparationVisible = false;
        if (await bb.storage.kv.get<boolean>(key)) {
          await bb.storage.kv.delete(key);
          bb.log.debug(`aif-chat: cleared completed preparation visibility key=${key}`);
        }
      } else {
        snapshot.preparationVisible = await bb.storage.kv.get<boolean>(key) === true;
      }
    }
    return snapshot;
  }
  async function show(input: CardRequest) {
    const { environment } = await context(input.threadId);
    const snapshot = await status(input, false, true);
    if (snapshot.profile === 'invalid' && input.target) {
      const withoutTarget = await status({ ...input, target: '' }, false, true);
      if (withoutTarget.profile !== 'invalid') {
        snapshot.diagnostics = [...new Set([...snapshot.diagnostics, 'Параметр target принимает только путь к активному плану или change; для этапов без плана оставьте target пустым.'])];
        return { snapshot, previewDirective: '' };
      }
      const cardId = randomUUID();
      await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId, environmentId: environment.id });
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { snapshot, previewDirective: cardDirective({ cardId, target: '', phase: input.phase }) };
    }
    const previous = await bb.storage.kv.get<Selection>(`selection:${input.threadId}`);
    const selectedTarget = snapshot.selectionReset ? '' : input.target;
    await bb.storage.kv.set(`selection:${input.threadId}`, { environmentId: environment.id, target: selectedTarget, phase: input.phase,
      newTask: snapshot.selectionReset === true || !selectedTarget && (input.newTask ?? (previous?.environmentId === environment.id ? previous.newTask ?? false : false)) } satisfies Selection);
    if (input.phase === 'plan' && !snapshot.configured && snapshot.profile === 'none') {
      await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId: randomUUID(), environmentId: environment.id });
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { snapshot, previewDirective: '' };
    }
    if (snapshot.pendingConfirmation || snapshot.pendingQuestions) {
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { snapshot, previewDirective: '' };
    }
    const cardId = randomUUID();
    await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId, environmentId: environment.id });
    bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
    return { snapshot, previewDirective: cardDirective({ cardId, target: snapshot.target?.path ?? selectedTarget, phase: input.phase }) };
  }
  async function saveCompletedPlan(threadId: string, expectedText?: string) {
    return serial(`plan-document:${threadId}`, async () => {
      if (!enabled) return null;
      if (handoffCore?.threadBridge.view(threadId).mode !== 'off') return null;
      const { thread, environment } = await context(threadId);
      if (thread.status !== 'idle' || thread.queuedMessageCount || thread.activeBackgroundAgentCount) return null;
      if (environment.path && hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path)) return null;
      const rows = await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] });
      const plan = readChatPlan(rows);
      if (!plan || expectedText !== undefined && plan.text !== expectedText.trim()) return null;
      type Saved = { environmentId: string; root: string; path: string; seq: number; hash: string };
      const previous = await bb.storage.kv.get<Saved>(`plan-document:${threadId}`);
      if (previous?.environmentId === environment.id && previous.root === environment.path && previous.seq === plan.seq && previous.hash === plan.hash)
        return { path: previous.path, seq: previous.seq, hash: previous.hash, environmentId: environment.id };
      const snapshot = await status({ threadId, target: '', phase: 'unknown' }, false, true);
      if (snapshot.configured || snapshot.profile !== 'none') return null;
      if (handoffCore?.threadBridge.view(threadId).mode !== 'off') return null;
      if (snapshot.root && hasActiveHandoffRunOnCheckout(db, environment.hostId, snapshot.root)) return null;
      const latest = await context(threadId);
      const check = readChatPlan(await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }));
      if (latest.environment.id !== environment.id || latest.environment.path !== snapshot.root || latest.thread.status !== 'idle'
        || latest.thread.queuedMessageCount || latest.thread.activeBackgroundAgentCount || !check || check.seq !== plan.seq || check.hash !== plan.hash) return null;
      const preSaveEpoch = threadMergeEpochs.get(threadId) ?? 0;
      let result: { path: string };
      try {
        result = await host.call('savePlan', { root: snapshot.root, threadId, seq: plan.seq, hash: plan.hash, text: plan.text }, { hostId: environment.hostId });
      } catch (error) {
        bb.log.warn(`aif-chat: plan export failed threadId=${threadId}: ${errMessage(error)}`);
        throw error;
      }
      await serial(threadId, async () => {
        await bb.storage.kv.set(`plan-document:${threadId}`, { environmentId: environment.id, root: snapshot.root, ...result, seq: plan.seq, hash: plan.hash } satisfies Saved);
        if ((threadMergeEpochs.get(threadId) ?? 0) === preSaveEpoch) {
          await bb.storage.kv.set(`selection:${threadId}`, { environmentId: environment.id, target: result.path, phase: 'plan', newTask: false } satisfies Selection);
          await bb.storage.kv.set(`inline-card:${threadId}`, { cardId: randomUUID(), environmentId: environment.id });
        }
      });
      bb.log.debug(`aif-chat: plan exported threadId=${threadId} path=${result.path}`);
      invalidateRoot(environment.hostId, snapshot.root);
      cache.invalidate(key => !!watchers.get(key)?.has(threadId));
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      return { ...result, seq: plan.seq, hash: plan.hash, environmentId: environment.id };
    });
  }
  async function suggested(threadId: string, fresh = false) {
    const empty: Suggestions = { sourceKey: '', fingerprint: '', threadState: 'unknown', items: [], gate: null, gateError: null, origin: 'reply' };
    if (!enabled) return { view: empty, ids: [] as string[], hidden: [] as string[], snapshot: null, proposal: null };
    if (handoffCore) {
      const hv = handoffCore.threadBridge.view(threadId);
      if (hv.mode !== 'off' && hv.mode !== 'stopped' && hv.taskStatus !== 'verified') {
        return { view: empty, ids: [] as string[], hidden: [] as string[], snapshot: null, proposal: null };
      }
    }
    const { output } = await bb.sdk.threads.output({ threadId });
    const reply = analyzeReply(output ?? '');
    const ids = [...reply.ids];
    const applyQuestion = asksToApplyPlanChanges(output ?? '');
    if (!ids.length && !reply.gate && !reply.error && !applyQuestion) {
      const { scope } = await resolveWorkflowScope({ threadId });
      if (!(threadAifOverrides.get(threadId) ?? (readEffectiveMode(scope).mode === 'aif'))) return { view: empty, ids, hidden: [] as string[], snapshot: null, proposal: null };
      return fallbackSuggestions(threadId, output, fresh);
    }
    const history: HistoryRow[] = [];
    const snapshot = await status({ threadId, target: '', phase: 'unknown' }, false, fresh, history);
    let proposal: ReturnType<typeof pendingImproveProposal> = null;
    if (applyQuestion && !reply.warning && snapshot.configured && snapshot.profile !== 'invalid') {
      try { proposal = pendingImproveProposal(await bb.sdk.threads.events.list({ threadId,
        order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }), output, snapshot.target); }
      catch { /* Unknown history cannot authorize an approval shortcut. */ }
    }
    if (proposal) ids.unshift(IMPROVE_APPROVAL);
    const approvalThread = proposal ? (await context(threadId)).thread : null;
    const sourceKey = suggestionSource(snapshot.root, output, proposal?.seq);
    const dismissed = await bb.storage.kv.get<DismissedSuggestions>(`suggestions-dismissed:${threadId}`);
    const hidden = dismissed?.sourceKey === sourceKey ? dismissed.ids : [];
    const prefix = ['codex', 'codex-app'].includes(snapshot.runtime) ? '$' : '/';
    const blockedReason = reply.gate?.blocking ? 'Gate содержит блокирующие проблемы.' : reply.warning;
    const contextBlock = snapshot.rulesSync ? 'Сначала синхронизируйте правила выбранного change.'
      : sessionBriefBlocked(snapshot) ? 'Сначала восстановите SessionBrief выбранного change.' : null;
    const specialChip = (id: string) => id === IMPROVE_APPROVAL || id === GATE_EVIDENCE_COMMAND || id === SESSION_BRIEF_COMMAND;
    // Plugin skills ship with the plugin, so a broken project AI Factory config does not turn them off.
    const pluginSkill = (id: string) => (PLUGIN_SKILLS as readonly string[]).includes(id);
    const skillInstalled = (id: string) => snapshot.skills.includes(id) || pluginSkill(id);
    const offered = ids.filter(id => !hidden.includes(id));
    const items: Suggestions['items'] = offered.filter(id => specialChip(id) || skillInstalled(id) || id === reply.next).map(id => id === IMPROVE_APPROVAL && proposal ? {
      id, label: 'Применить всё', kind: 'improve-approval' as const, command: proposal.command,
      available: !reply.error && !reply.gate?.blocking && snapshot.skills.includes('aif-improve')
        && snapshot.pendingQuestions === 0 && snapshot.pendingConfirmation === true && !!approvalThread
        && ['idle', 'error'].includes(approvalThread.status) && !approvalThread.queuedMessageCount && !approvalThread.activeBackgroundAgentCount,
      reason: 'Подтвердить только предложенные в этом ответе улучшения выбранного плана; без запуска выполнения',
      probability: null,
    } : id === GATE_EVIDENCE_COMMAND && reply.evidenceCommands.length ? { id,
      label: `Сохранить результат ${reply.evidenceCommands.at(-1)!.gate}${reply.evidenceCommands.at(-1)!.placeholder ? ' · уточнить файл' : ''}`,
      command: reply.commands.get(id)!,
      available: !reply.error && gateEvidenceCommandAvailable(snapshot) && reply.evidenceCommands.at(-1)?.change === snapshot.target?.id,
      reason: reply.evidenceCommands.at(-1)!.placeholder
        ? 'Отправить команду агенту: <…> — шаблон пути, владелец workflow должен выбрать или подготовить исходный отчёт и проверить evidence.'
        : 'Передать команду штатному writer выбранного change. Сохранение и актуальность evidence проверяет владелец workflow; отправка не означает PASS.',
      probability: null,
    } : id === SESSION_BRIEF_COMMAND ? { id, label: 'Пересобрать SessionBrief', command: reply.commands.get(id)!,
      available: !reply.error && sessionBriefCommandAvailable(snapshot) && briefCommands(reply.commands.get(id)!).some(c => c.change === snapshot.target?.id),
      reason: 'Пересобрать контекст только выбранного change; команда объявлена установленным расширением',
      probability: null,
    } : ({ id, command: withTopic(`${prefix}${reply.commands.get(id) ?? id}`, id, reply.next === id ? reply.gate?.suggested_next?.reason : null),
      available: !reply.error && !blockedByGate(id, reply.gate, reply.warning) && !(id === 'aif-implement' && contextBlock) && !(id === 'aif-commit' && commitNavigationDeferred(snapshot)) && !unchangedCheck(snapshot, id, reply.commands.get(id)) && (snapshot.profile !== 'invalid' || pluginSkill(id)) && skillInstalled(id),
      reason: reply.error ?? (id === 'aif-implement' && contextBlock ? contextBlock : blockedByGate(id, reply.gate, reply.warning) ? blockedReason! : id === 'aif-commit' && commitNavigationDeferred(snapshot) ? 'Коммиты привязаны к плану; продолжите aif-implement до разрешённого commit-boundary.' : unchangedCheck(snapshot, id, reply.commands.get(id)) ? unchangedReason : snapshot.profile === 'invalid' && !pluginSkill(id) ? (snapshot.diagnostics[0] ?? 'Проверьте конфигурацию проекта.') : !skillInstalled(id) ? `Команда ${id} не установлена для ${snapshot.runtime}. Добавьте этот skill в установку AI Factory проекта.` : reply.next === id ? reply.gate?.suggested_next?.reason ?? 'Следующий шаг из gate' : 'Команда из последнего ответа агента'),
      probability: null,
    }));
    if (offered.length > items.length) bb.log.debug(`aif-chat: suggestions threadId=${threadId} shown=${items.length} hiddenUnknown=${offered.length - items.length}`);
    await chipScoringFor(threadId, sourceKey, reply.prose, items, snapshot, history, [...reply.commands.keys(), ...ids], hidden, reply);
    const view: Suggestions = { sourceKey, fingerprint: snapshot.fingerprint, threadState: snapshot.threadState, gate: reply.gate, gateError: reply.error, gateWarning: reply.warning, origin: 'reply', items };
    return { view, ids: items.map(item => item.id), hidden, snapshot, proposal };
  }
  async function fallbackSuggestions(threadId: string, output: string | null, fresh: boolean) {
    const history: HistoryRow[] = [];
    const snapshot = await status({ threadId, target: '', phase: 'unknown' }, false, fresh, history);
    const sourceKey = suggestionSource(snapshot.root, output);
    const dismissed = await bb.storage.kv.get<DismissedSuggestions>(`suggestions-dismissed:${threadId}`);
    const hidden = dismissed?.sourceKey === sourceKey ? dismissed.ids : [];
    const items = nextStepItems(snapshot.actions, { skills: snapshot.skills, invalid: snapshot.profile === 'invalid',
      prefix: ['codex', 'codex-app'].includes(snapshot.runtime) ? '$' : '/', hidden });
    bb.log.debug(`aif-chat: fallback suggestions threadId=${threadId} count=${items.length}`);
    await chipScoringFor(threadId, sourceKey, output ?? '', items, snapshot, history, items.map(i => i.id), hidden);
    const view: Suggestions = { sourceKey, fingerprint: snapshot.fingerprint, threadState: snapshot.threadState, gate: null, gateError: null, origin: 'plan', items };
    return { view, ids: items.map(i => i.id), hidden, snapshot, proposal: null };
  }
  // Requested model per child thread, cached by id + updatedAt so panel refreshes do not re-read events.
  const childModels = new Map<string, ChildModel>();
  async function childModelFor(c: { id: string; title?: string | null; providerId?: string | null; updatedAt: unknown }, state: DelegationState): Promise<ChildModel> {
    const key = `${c.id}:${String(c.updatedAt)}:${JSON.stringify([state.choice, state.research, state.research2, state.research3, state.verify, state.review])}`;
    const hit = childModels.get(key);
    if (hit) return hit;
    try {
      const rows = await bb.sdk.threads.events.list({ threadId: c.id, order: 'desc', limit: '20', types: ['client/turn/requested', 'provider/modelFallback'] });
      const value = childModel(rows, { title: c.title ?? null, providerId: c.providerId ?? null }, state);
      childModels.set(key, value);
      if (childModels.size > 200) childModels.delete(childModels.keys().next().value!);
      return value;
    } catch (error) {
      bb.log.warn(`aif-chat: child model read failed childId=${c.id}: ${error instanceof Error ? error.message : String(error)}`);
      return { execution: null, fallback: null, mismatch: null };
    }
  }
  const checkerToggleKey = (environment: { hostId: string; path: string | null }) =>
    `checker-delegation:${environment.hostId}:${environment.path!}`;
  async function readCheckerToggle(environment: { hostId: string; path: string | null }): Promise<CheckerToggle> {
    const parsed = checkerToggleSchema.safeParse(await bb.storage.kv.get(checkerToggleKey(environment)));
    return parsed.success ? parsed.data : { verify: true, review: true };
  }
  async function setCheckerEnabled(targetInput: WorkflowScopeInput | string, role: CheckerRole, enabled: boolean): Promise<DelegationView> {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const key = checkerToggleKey(environment);
    await serial(key, async () => {
      const current = await readCheckerToggle(environment);
      await bb.storage.kv.set(key, { ...current, [role]: enabled });
    });
    bb.log.info(`aif-chat: checker toggle set target=${target.threadId ?? target.projectId} role=${role} enabled=${enabled}`);
    invalidateRoot(environment.hostId, environment.path);
    bb.rpc.experimental_invalidate([projectTag(target.projectId), ...(target.threadId ? [threadTag(target.threadId)] : [])]);
    return delegationView(targetInput);
  }
  async function resolveHandoffScopeKey(targetInput: WorkflowScopeInput | string): Promise<{
    threadId?: string;
    projectId: string;
    scopeKey: string;
    workspace: WorkspaceRef | null;
  }> {
    const scopeInput: WorkflowScopeInput = typeof targetInput === 'string' ? { threadId: targetInput } : targetInput;
    const { threadId, scope, workspace } = await resolveWorkflowScope(scopeInput);
    const scopeKey =
      scope.projectId === 'proj_personal' && scope.scopeLevel === 'project' && workspace
        ? folderScopeKey(scope.projectId, workspace.hostId, workspace.path)
        : scope.scopeKey;
    return { threadId, projectId: scope.projectId, scopeKey, workspace };
  }

  const supersededPendingKey = (hostId: string, rootPath: string) =>
    `pending-delegation-superseded:${hostId}:${normalizeWorkspaceDir(rootPath)}`;
  const pendingRoleTsKey = (hostId: string, rootPath: string) =>
    `pending-delegation-role-ts:${hostId}:${normalizeWorkspaceDir(rootPath)}`;
  async function readRoleTimestampMap(key: string): Promise<Partial<Record<DelegationRole, string>>> {
    const raw = await bb.storage.kv.get<unknown>(key);
    if (!raw || typeof raw !== 'object') return {};
    const out: Partial<Record<DelegationRole, string>> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if ((DELEGATION_ROLES as readonly string[]).includes(k) && typeof v === 'string' && v.length > 0) {
        out[k as DelegationRole] = v;
      }
    }
    return out;
  }
  async function readSupersededPendingRoles(hostId: string, rootPath: string): Promise<Partial<Record<DelegationRole, string>>> {
    return readRoleTimestampMap(supersededPendingKey(hostId, rootPath));
  }
  async function readPendingRoleTimestamps(hostId: string, rootPath: string): Promise<Partial<Record<DelegationRole, string>>> {
    return readRoleTimestampMap(pendingRoleTsKey(hostId, rootPath));
  }
  async function recordPendingRoleTimestamps(hostId: string, rootPath: string, roles: readonly DelegationRole[], tsIso: string): Promise<void> {
    if (roles.length === 0) return;
    const prev = await readPendingRoleTimestamps(hostId, rootPath);
    for (const role of roles) {
      prev[role] = tsIso;
    }
    await bb.storage.kv.set(pendingRoleTsKey(hostId, rootPath), prev);
  }
  async function clearPendingRoleTimestamps(hostId: string, rootPath: string, roles: readonly DelegationRole[]): Promise<void> {
    if (roles.length === 0) return;
    const prev = await readPendingRoleTimestamps(hostId, rootPath);
    let changed = false;
    for (const role of roles) {
      if (role in prev) {
        delete prev[role];
        changed = true;
      }
    }
    if (!changed) return;
    if (Object.keys(prev).length === 0) await bb.storage.kv.delete(pendingRoleTsKey(hostId, rootPath));
    else await bb.storage.kv.set(pendingRoleTsKey(hostId, rootPath), prev);
  }
  async function markSupersededPendingRoles(hostId: string, rootPath: string, roles: readonly DelegationRole[], cutoffIso: string): Promise<void> {
    if (roles.length === 0) return;
    const prev = await readSupersededPendingRoles(hostId, rootPath);
    for (const role of roles) {
      const existing = prev[role];
      if (!existing || cutoffIso > existing) prev[role] = cutoffIso;
    }
    await bb.storage.kv.set(supersededPendingKey(hostId, rootPath), prev);
  }
  async function clearSupersededPendingRoles(hostId: string, rootPath: string, roles: readonly DelegationRole[]): Promise<void> {
    if (roles.length === 0) return;
    const prev = await readSupersededPendingRoles(hostId, rootPath);
    let changed = false;
    for (const role of roles) {
      if (role in prev) {
        delete prev[role];
        changed = true;
      }
    }
    if (!changed) return;
    if (Object.keys(prev).length === 0) await bb.storage.kv.delete(supersededPendingKey(hostId, rootPath));
    else await bb.storage.kv.set(supersededPendingKey(hostId, rootPath), prev);
  }
  async function readEffectivePendingDelegationSync(hostId: string, rootPath: string): Promise<PendingDelegationPayload> {
    const raw = readPendingDelegationSync(db, hostId, rootPath);
    const keys = Object.keys(raw) as DelegationRole[];
    if (keys.length === 0) return raw;
    const [superseded, roleTs] = await Promise.all([
      readSupersededPendingRoles(hostId, rootPath),
      readPendingRoleTimestamps(hostId, rootPath),
    ]);
    const filtered: PendingDelegationPayload = {};
    for (const role of keys) {
      const choice = raw[role];
      if (!choice) continue;
      const cutoff = superseded[role];
      const ts = roleTs[role];
      if (cutoff && (!ts || ts <= cutoff)) continue;
      filtered[role] = choice;
    }
    return filtered;
  }
  async function queuePendingDelegationSync(hostId: string, rootPath: string, updates: PendingDelegationPayload): Promise<void> {
    const updatedRoles = Object.keys(updates) as DelegationRole[];
    if (updatedRoles.length === 0) return;
    const tsIso = new Date(nextMonotonicTs()).toISOString();
    const [superseded, roleTs] = await Promise.all([
      readSupersededPendingRoles(hostId, rootPath),
      readPendingRoleTimestamps(hostId, rootPath),
    ]);
    // Evict any OTHER already-superseded roles from SQLite before upserting so a shared row update
    // can never resurrect a stale role whose earlier delete failed.
    const staleOtherRoles = (Object.keys(superseded) as DelegationRole[]).filter(role => {
      if (role in updates) return false;
      const cutoff = superseded[role];
      const ts = roleTs[role];
      return Boolean(cutoff && (!ts || ts <= cutoff));
    });
    if (staleOtherRoles.length > 0) {
      clearPendingDelegationSyncRoles(db, hostId, rootPath, staleOtherRoles, tsIso);
      await clearSupersededPendingRoles(hostId, rootPath, staleOtherRoles);
      await clearPendingRoleTimestamps(hostId, rootPath, staleOtherRoles);
    }
    upsertPendingDelegationSync(db, hostId, rootPath, updates, tsIso);
    await recordPendingRoleTimestamps(hostId, rootPath, updatedRoles, tsIso);
    await clearSupersededPendingRoles(hostId, rootPath, updatedRoles);
  }

  async function flushPendingDelegationSyncForCheckout(hostId: string, rootPath: string): Promise<void> {
    if (!hostId || !rootPath) return;
    await serial(aifConfigLockKey(hostId, rootPath), async () => {
      if (hasActiveHandoffRunOnCheckout(db, hostId, rootPath)) return;
      const rootKey = canonicalCheckoutKey(rootPath);
      const row = db
        .prepare('SELECT host_id, root_key, root_path, payload_json, updated_at FROM aifh_pending_delegation_sync WHERE host_id = ? AND root_key = ?')
        .get(hostId, rootKey) as { host_id: string; root_key: string; root_path: string; payload_json: string; updated_at: string } | undefined;
      if (!row) return;
      let payload: PendingDelegationPayload = {};
      try {
        payload = JSON.parse(row.payload_json) as PendingDelegationPayload;
      } catch {
        payload = {};
      }
      const [superseded, roleTs] = await Promise.all([
        readSupersededPendingRoles(hostId, rootPath),
        readPendingRoleTimestamps(hostId, rootPath),
      ]);
      const entries = Object.entries(payload) as Array<[DelegationRole, DelegationChoice | undefined]>;
      let currentUpdatedAt: string | null = row.updated_at;
      const flushedRoles: DelegationRole[] = [];
      const skippedSuperseded: DelegationRole[] = [];
      for (const [role, choice] of entries) {
        if (!choice) continue;
        const cutoff = superseded[role];
        const perRoleTs = roleTs[role];
        if (cutoff && (!perRoleTs || perRoleTs <= cutoff)) {
          // This pending role was already superseded by a newer disk write whose SQLite eviction failed earlier:
          // never overwrite disk with the stale value; evict the stale entry instead.
          skippedSuperseded.push(role);
          if (currentUpdatedAt) {
            const cas = clearPendingDelegationSyncRoleCas(db, hostId, rootPath, role, currentUpdatedAt);
            currentUpdatedAt = cas.matched ? cas.nextUpdatedAt : null;
          }
          continue;
        }
        await host.call('setDelegation', { root: row.root_path, choice, role }, { hostId: row.host_id });
        flushedRoles.push(role);
        if (currentUpdatedAt) {
          const cas = clearPendingDelegationSyncRoleCas(db, hostId, rootPath, role, currentUpdatedAt);
          currentUpdatedAt = cas.matched ? cas.nextUpdatedAt : null;
        }
      }
      if (currentUpdatedAt) {
        db.prepare('DELETE FROM aifh_pending_delegation_sync WHERE host_id = ? AND root_key = ? AND updated_at = ?')
          .run(hostId, rootKey, currentUpdatedAt);
      }
      const processedRoles = [...flushedRoles, ...skippedSuperseded];
      if (processedRoles.length > 0) {
        await clearPendingRoleTimestamps(hostId, rootPath, processedRoles);
      }
      if (skippedSuperseded.length > 0) {
        await clearSupersededPendingRoles(hostId, rootPath, skippedSuperseded);
      }
      writeHandoffLog('info', '[handoff:rpc]', 'Flushed pending_delegation_sync to disk', {
        hostId,
        rootPath: row.root_path,
        roles: flushedRoles,
        skippedSuperseded,
      });
    });
  }

  async function syncProjectProfileForDelegation(
    targetInput: WorkflowScopeInput | string,
    updates: Partial<Record<DelegationRole, DelegationChoice>>,
  ): Promise<string[]> {
    const { projectId, scopeKey } = await resolveHandoffScopeKey(targetInput);
    const current = readStoredProfile(db, 'project', [scopeKey, projectId]);
    const next: Record<string, unknown> = { ...current };
    const changedRoles: HandoffRoleKey[] = [];
    for (const [role, choice] of Object.entries(updates) as Array<[DelegationRole, DelegationChoice | undefined]>) {
      if (!choice) continue;
      const mapped = DELEGATION_TO_HANDOFF_ROLE[role];
      if (!mapped) continue;
      changedRoles.push(mapped);
      next[mapped] = choice.mode === 'bb'
        ? {
            providerId: choice.providerId,
            model: choice.model,
            reasoningLevel: choice.reasoning ?? null,
            serviceTier: choice.tier ?? null,
          }
        : null;
    }
    if (changedRoles.length > 0) {
      // Keep project profile update and paused-task override cleanup atomic so a failure in the second step
      // never commits a partial project profile that later fools auto-apply into skipping global Handoff defaults.
      const commitSync = db.transaction(() => {
        writeStoredProfile(db, 'project', scopeKey, next as HandoffProfile);
        return clearPausedTaskRoleOverridesForProject(db, projectId, changedRoles);
      });
      return commitSync();
    }
    return [];
  }

  async function buildProviderDisplayMap(
    routing: { environmentId?: string | null; hostId?: string | null; projectId?: string | null },
    referencedProviderIds: Iterable<string>,
    preloadedProviders?: Awaited<ReturnType<typeof bb.sdk.providers.list>>,
  ): Promise<Record<string, ProviderDisplayInfo>> {
    const providerIds = [...new Set([...referencedProviderIds].filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
    const providersList = preloadedProviders ?? await (async () => {
      if (typeof bb.sdk.providers?.list !== 'function') return [];
      try {
        return await bb.sdk.providers.list(
          routing.environmentId
            ? { environmentId: routing.environmentId }
            : routing.hostId
              ? { hostId: routing.hostId }
              : {},
        );
      } catch {
        return [];
      }
    })();

    type MutableEntry = {
      id: string;
      name: string;
      logoUrl?: string | null;
      iconGlyph?: string;
      iconTint?: { light: string; dark: string };
      models: Record<string, string>;
      reasoningLabels: Record<string, string>;
      tierLabels: Record<string, string>;
    };
    const entries = new Map<string, MutableEntry>();
    const absorbProvider = (p: {
      id: string;
      displayName: string;
      logoUrl?: string | null;
      icon?: { glyph?: string } | null;
      strings?: { iconTint?: { light: string; dark: string } } | null;
      reasoningLevels?: Array<{ id: string; label: string }>;
      serviceTiers?: Array<{ id: string; label: string }>;
    }) => {
      const existing = entries.get(p.id) ?? {
        id: p.id,
        name: p.displayName || p.id,
        models: {},
        reasoningLabels: {},
        tierLabels: {},
      };
      if (p.displayName) existing.name = p.displayName;
      if (p.logoUrl !== undefined) existing.logoUrl = p.logoUrl;
      if (p.icon?.glyph) existing.iconGlyph = p.icon.glyph;
      if (p.strings?.iconTint?.light && p.strings?.iconTint?.dark) {
        existing.iconTint = { light: p.strings.iconTint.light, dark: p.strings.iconTint.dark };
      }
      for (const r of p.reasoningLevels ?? []) {
        if (r.id && r.label) existing.reasoningLabels[r.id] = r.label;
      }
      for (const t of p.serviceTiers ?? []) {
        if (t.id && t.label) existing.tierLabels[t.id] = t.label;
      }
      entries.set(p.id, existing);
    };

    for (const p of providersList) absorbProvider(p);

    if (providerIds.length > 0 && typeof bb.sdk.providers?.models === 'function') {
      const modelResults = await Promise.all(
        providerIds.map(async providerId => {
          const args = routing.environmentId
            ? { environmentId: routing.environmentId, providerId, preferCached: true }
            : routing.hostId
              ? { hostId: routing.hostId, ...(routing.projectId ? { projectId: routing.projectId } : {}), providerId, preferCached: true }
              : { ...(routing.projectId ? { projectId: routing.projectId } : {}), providerId, preferCached: true };
          try {
            const res = await bb.sdk.providers.models(args);
            return { providerId, res };
          } catch {
            return null;
          }
        }),
      );
      for (const item of modelResults) {
        if (!item?.res) continue;
        for (const p of item.res.providers ?? []) absorbProvider(p);
        const entry = entries.get(item.providerId) ?? {
          id: item.providerId,
          name: item.providerId,
          models: {},
          reasoningLabels: {},
          tierLabels: {},
        };
        for (const m of [...(item.res.models ?? []), ...(item.res.selectedOnlyModels ?? [])]) {
          if (m.displayName) {
            if (m.id) entry.models[m.id] = m.displayName;
            if (m.model) entry.models[m.model] = m.displayName;
          }
          for (const e of m.supportedReasoningEfforts ?? []) {
            if (e.reasoningEffort && e.label && !entry.reasoningLabels[e.reasoningEffort]) {
              entry.reasoningLabels[e.reasoningEffort] = e.label;
            }
          }
          for (const t of m.supportedServiceTiers ?? []) {
            if (t.id && t.label && !entry.tierLabels[t.id]) {
              entry.tierLabels[t.id] = t.label;
            }
          }
        }
        entries.set(item.providerId, entry);
      }
    }

    const out: Record<string, ProviderDisplayInfo> = {};
    for (const [id, entry] of entries) {
      const info: ProviderDisplayInfo = { id: entry.id, name: entry.name };
      if (entry.logoUrl !== undefined) info.logoUrl = entry.logoUrl;
      if (entry.iconGlyph) info.iconGlyph = entry.iconGlyph;
      if (entry.iconTint) info.iconTint = entry.iconTint;
      if (Object.keys(entry.models).length > 0) info.models = entry.models;
      if (Object.keys(entry.reasoningLabels).length > 0) info.reasoningLabels = entry.reasoningLabels;
      if (Object.keys(entry.tierLabels).length > 0) info.tierLabels = entry.tierLabels;
      out[id] = info;
    }
    return out;
  }

  const HANDOFF_CYCLE_DEFAULT_KEYS = [
    'planMode', 'autoMode', 'explore', 'grilling', 'runPlanImprove', 'runPostVerify',
    'skipReview', 'reviewStrategy', 'runSecurityAudit', 'maxReviewIterations',
    'verifyStrategy', 'verifyMaxFixAttempts', 'fixEscalateAfter', 'autoReworkDelayMinutes', 'autoReworkMaxRounds',
    'useSubagents', 'planTests', 'planDocs', 'git', 'baseBranch', 'branchPrefix',
    'createBranches', 'commitMode',
  ] as const;

  async function readAifConfigDefaults(): Promise<AifProjectConfigData | null> {
    const parsed = aifProjectConfigDataSchema.safeParse(await bb.storage.kv.get('aif-config-defaults'));
    return parsed.success ? parsed.data : null;
  }

  async function readWorkflowModeDefault(): Promise<'aif' | 'handoff' | null> {
    const raw = await bb.storage.kv.get<unknown>('workflow-mode-default');
    return raw === 'aif' || raw === 'handoff' ? raw : null;
  }

  function aifConfigDiffersFromDefault(config: AifProjectConfigData): boolean {
    return JSON.stringify(config) !== JSON.stringify(DEFAULT_AIF_PROJECT_CONFIG);
  }

  async function delegationView(targetInput: WorkflowScopeInput | string): Promise<DelegationView> {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const [defaultsRaw, aifConfigDefaults, workflowModeDefault, rawState, providers, children, checkersEnabled] = await Promise.all([
      bb.storage.kv.get<DelegationDefaults>('delegation-defaults'),
      readAifConfigDefaults(),
      readWorkflowModeDefault(),
      // Read-only view RPC must NEVER mutate SKILL.md on disk (even outside active Handoff runs).
      host.call('delegation', { root: environment.path, readOnly: true }, { hostId: environment.hostId }),
      bb.sdk.providers.list(environment.id ? { environmentId: environment.id } : { hostId: environment.hostId }).catch(() => []),
      target.threadId ? listAllThreads({ parentThreadId: target.threadId }, { label: 'delegationView' }).catch(() => []) : Promise.resolve([]),
      readCheckerToggle(environment),
    ]);
    const defaults = delegationDefaultsSchema.safeParse(defaultsRaw);
    const rawGlobalHandoff = readStoredProfile(db, 'global', ['']);
    const handoffDefaults = Object.keys(rawGlobalHandoff).length > 0 ? rawGlobalHandoff : null;
    const state = overlayDelegationPendingSync(rawState, await readEffectivePendingDelegationSync(environment.hostId, environment.path));
    const referencedProviders = new Set<string>();
    for (const choice of [state.choice, state.verify, state.review, state.research, state.research2, state.research3]) {
      if (choice.mode === 'bb') referencedProviders.add(choice.providerId);
    }
    if (defaults.success) {
      for (const role of DELEGATION_ROLES) {
        const choice = defaults.data[role];
        if (choice?.mode === 'bb') referencedProviders.add(choice.providerId);
      }
    }
    if (handoffDefaults) {
      for (const role of HANDOFF_ROLE_KEYS) {
        const sel = handoffDefaults[role];
        if (sel?.providerId) referencedProviders.add(sel.providerId);
      }
    }
    const providerDisplay = await buildProviderDisplayMap(
      { environmentId: environment.id ?? null, hostId: environment.hostId, projectId: target.projectId },
      referencedProviders,
      providers,
    );
    return { ...state,
      providers: providers.filter(p => p.available).map(p => ({ id: p.id, name: p.displayName })),
      children: await Promise.all(children.map(async c => ({ id: c.id, title: c.title ?? null, status: c.status, providerId: c.providerId ?? null, updatedAt: String(c.updatedAt), worktree: c.environmentIsWorktree === true,
        ...await childModelFor(c, state) }))),
      defaults: defaults.success ? defaults.data : null,
      handoffDefaults,
      aifConfigDefaults,
      workflowModeDefault,
      appliedDefaults: null,
      checkersEnabled,
      ...(Object.keys(providerDisplay).length > 0 ? { providerDisplay } : {}) };
  }
  async function setDelegation(targetInput: WorkflowScopeInput | string, choice: DelegationChoice, role: DelegationRole = 'implement') {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const touchedThreadIds = await serial(aifConfigLockKey(environment.hostId, environment.path), async () => {
      const activeRun = hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path);
      const synced = await syncProjectProfileForDelegation(targetInput, { [role]: choice });
      if (activeRun) {
        await queuePendingDelegationSync(environment.hostId, environment.path, { [role]: choice });
        writeHandoffLog('info', '[handoff:rpc]', 'Deferred setDelegation while Handoff run active', {
          hostId: environment.hostId,
          root: environment.path,
          role,
          mode: choice.mode,
        });
      } else {
        const state = await host.call('setDelegation', { root: environment.path, choice, role }, { hostId: environment.hostId });
        if (state.removedLegacy) bb.log.info(`aif-chat: removed legacy runner root=${environment.path}`);
        try {
          clearPendingDelegationSyncRoles(db, environment.hostId, environment.path, [role]);
          await clearSupersededPendingRoles(environment.hostId, environment.path, [role]);
          await clearPendingRoleTimestamps(environment.hostId, environment.path, [role]);
        } catch (clearErr) {
          await markSupersededPendingRoles(environment.hostId, environment.path, [role], new Date(nextMonotonicTs()).toISOString());
          throw clearErr;
        }
      }
      if (choice.mode === 'bb' && (CHECKER_ROLES as readonly string[]).includes(role)) {
        const checkerRole = role as CheckerRole;
        const key = checkerToggleKey(environment);
        await serial(key, async () => {
          const current = await readCheckerToggle(environment);
          await bb.storage.kv.set(key, { ...current, [checkerRole]: true });
        });
      }
      await markApplied(environment);
      return synced;
    });
    bb.log.info(`aif-chat: delegation saved target=${target.threadId ?? target.projectId} role=${role} mode=${choice.mode}`);
    if (target.threadId) cache.invalidate(key => !!watchers.get(key)?.has(target.threadId!));
    else invalidateRoot(environment.hostId, environment.path);
    bb.rpc.experimental_invalidate([
      'handoff-settings',
      projectTag(target.projectId),
      ...(target.threadId ? [threadTag(target.threadId)] : []),
      ...touchedThreadIds.map(threadTag),
    ]);
    return delegationView(targetInput);
  }
  async function setDelegationDefaults(targetInput: WorkflowScopeInput | string, action: 'from-project' | 'apply' | 'clear') {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const root = environment.path;
    const hostId = environment.hostId;
    const { projectId, scopeKey } = await resolveHandoffScopeKey(targetInput);
    const projectLookupKeys = scopeKey === projectScopeKey(projectId)
      ? [scopeKey, projectId]
      : [scopeKey, projectScopeKey(projectId), projectId];
    let touchedThreadIds: string[] = [];
    if (action === 'clear') {
      await bb.storage.kv.delete('delegation-defaults');
      await bb.storage.kv.delete('aif-config-defaults');
      await bb.storage.kv.delete('workflow-mode-default');
      writeStoredProfile(db, 'global', '', {});
    } else if (action === 'from-project') {
      const rawState = await host.call('delegation', { root, readOnly: true }, { hostId });
      const state = overlayDelegationPendingSync(rawState, await readEffectivePendingDelegationSync(hostId, root));
      const defaults: DelegationDefaults = { implement: state.choice, research: state.research, research2: state.research2, research3: state.research3, verify: state.verify, review: state.review };
      const hasDelegation = DELEGATION_ROLES.some(role => defaults[role].mode === 'bb');
      const projectHandoff = readStoredProfile(db, 'project', projectLookupKeys);
      const hasProjectHandoff = Object.keys(projectHandoff).length > 0;
      const cfgRes = await host.call('readAifConfig', { root }, { hostId }).catch(() => null);
      const hasAifConfig = Boolean(cfgRes?.exists && !cfgRes.error);
      const hasCustomAifConfig = Boolean(hasAifConfig && cfgRes && aifConfigDiffersFromDefault(cfgRes.config));
      const wfResolved = await resolveWorkflowScope(typeof targetInput === 'string' ? { threadId: targetInput } : targetInput).catch(() => null);
      const currentWorkflowMode = wfResolved ? workflowModeView(wfResolved.scope).mode : 'off';
      const hasActiveWorkflowMode = currentWorkflowMode === 'aif' || currentWorkflowMode === 'handoff';

      const handoffSnapshot: Record<string, unknown> = { ...projectHandoff };
      for (const role of DELEGATION_ROLES) {
        const mapped = DELEGATION_TO_HANDOFF_ROLE[role];
        if (!mapped || handoffSnapshot[mapped] !== undefined) continue;
        const choice = defaults[role];
        if (choice.mode === 'bb') {
          handoffSnapshot[mapped] = {
            providerId: choice.providerId,
            model: choice.model,
            reasoningLevel: choice.reasoning ?? null,
            serviceTier: choice.tier ?? null,
          };
        }
      }

      if (!hasDelegation && !hasProjectHandoff && !hasCustomAifConfig && !hasActiveWorkflowMode) {
        throw new Error('В этом проекте у всех ролей «Этот агент» и нет настроек Handoff или config.yaml — брать нечего.');
      }

      // Capture effective Handoff cycle/fixes/improve/checks/git settings whenever the project
      // has explicit Handoff overrides, config.yaml, or active workflow mode so the unified profile
      // mirrors every setting shown in the panel.
      if (hasProjectHandoff || hasAifConfig || hasActiveWorkflowMode) {
        const scopeTarget: WorkflowScopeInput = typeof targetInput === 'string' ? { threadId: targetInput } : targetInput;
        const bundle = await readHandoffSettingsBundle({ ...scopeTarget, scope: 'project' }).catch(() => null);
        if (bundle) {
          for (const key of HANDOFF_CYCLE_DEFAULT_KEYS) {
            if (handoffSnapshot[key] === undefined) {
              handoffSnapshot[key] = bundle.effective[key];
            }
          }
        }
      }

      if (hasDelegation) await bb.storage.kv.set('delegation-defaults', defaults);
      else await bb.storage.kv.delete('delegation-defaults');
      writeStoredProfile(db, 'global', '', handoffSnapshot as HandoffProfile);
      if (hasAifConfig && cfgRes) await bb.storage.kv.set('aif-config-defaults', cfgRes.config);
      else await bb.storage.kv.delete('aif-config-defaults');
      if (hasActiveWorkflowMode) await bb.storage.kv.set('workflow-mode-default', currentWorkflowMode);
      else await bb.storage.kv.delete('workflow-mode-default');
    } else {
      const [parsedRaw, aifConfigDefaults, workflowModeDefault] = await Promise.all([
        bb.storage.kv.get<DelegationDefaults>('delegation-defaults'),
        readAifConfigDefaults(),
        readWorkflowModeDefault(),
      ]);
      const parsed = delegationDefaultsSchema.safeParse(parsedRaw);
      const globalHandoff = readStoredProfile(db, 'global', ['']);
      const hasDelegationDefaults = parsed.success && DELEGATION_ROLES.some(role => parsed.data[role].mode === 'bb');
      const hasHandoffDefaults = Object.keys(globalHandoff).length > 0;
      const hasAifConfigDefaults = aifConfigDefaults !== null;
      const hasWorkflowModeDefault = workflowModeDefault !== null;
      if (!hasDelegationDefaults && !hasHandoffDefaults && !hasAifConfigDefaults && !hasWorkflowModeDefault) {
        throw new Error('Модели и настройки по умолчанию не заданы.');
      }
      const nowIso = new Date().toISOString();
      const manualParts: AppliedDefaultsParts = (await bb.storage.kv.get<AppliedDefaultsParts>(appliedPartsKey(environment))) ?? {};
      const manualIssues: string[] = [];
      if (hasDelegationDefaults) {
        try {
          const rawState = await host.call('delegation', { root, readOnly: true }, { hostId });
          const state = overlayDelegationPendingSync(rawState, await readEffectivePendingDelegationSync(hostId, root));
          const updates: PendingDelegationPayload = {};
          for (const role of DELEGATION_ROLES) {
            if (role === 'implement' && state.foreign) continue;
            updates[role] = parsed.data[role];
          }
          let delegationApplied = false;
          await serial(aifConfigLockKey(hostId, root), async () => {
            if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
              await queuePendingDelegationSync(hostId, root, updates);
            } else {
              await applyDefaults(root, hostId, parsed.data, state.foreign, {
                onRoleWritten: async role => {
                  // Evict each role from pending_delegation_sync immediately after disk write succeeds so a later failure cannot restore a stale value.
                  try {
                    clearPendingDelegationSyncRoles(db, hostId, root, [role]);
                    await clearSupersededPendingRoles(hostId, root, [role]);
                    await clearPendingRoleTimestamps(hostId, root, [role]);
                  } catch (clearErr) {
                    await markSupersededPendingRoles(hostId, root, [role], new Date(nextMonotonicTs()).toISOString());
                    throw clearErr;
                  }
                },
              });
              clearPendingDelegationSyncRoles(db, hostId, root, Object.keys(updates) as DelegationRole[]);
              await clearSupersededPendingRoles(hostId, root, Object.keys(updates) as DelegationRole[]);
              await clearPendingRoleTimestamps(hostId, root, Object.keys(updates) as DelegationRole[]);
            }
            const syncedThreads = await syncProjectProfileForDelegation(targetInput, updates);
            touchedThreadIds = [...new Set([...touchedThreadIds, ...syncedThreads])];
            delegationApplied = true;
          });
          if (delegationApplied) {
            manualParts.delegation = nowIso;
          }
        } catch (error) {
          delete manualParts.delegation;
          const msg = error instanceof Error ? error.message : String(error);
          manualIssues.push(`не удалось записать роли делегирования (${msg})`);
          bb.log.warn(`[FIX] aif-chat: manual apply delegation roles failed root=${root} error=${msg}`);
        }
      }
      if (hasHandoffDefaults) {
        try {
          await serial(aifConfigLockKey(hostId, root), async () => {
            const currentProjectProfile = readStoredProfile(db, 'project', projectLookupKeys);
            writeStoredProfile(db, 'project', scopeKey, { ...currentProjectProfile, ...globalHandoff } as HandoffProfile);
            await clearManualHandoffKeys(scopeKey, Object.keys(globalHandoff));
            const changedHandoffRoles = HANDOFF_ROLE_KEYS.filter(key => key in globalHandoff);
            if (changedHandoffRoles.length > 0) {
              touchedThreadIds = [...new Set([...touchedThreadIds, ...clearPausedTaskRoleOverridesForProject(db, projectId, changedHandoffRoles)])];
            }
          });
          manualParts.handoff = nowIso;
        } catch (error) {
          delete manualParts.handoff;
          const msg = error instanceof Error ? error.message : String(error);
          manualIssues.push(`не удалось сохранить настройки Handoff (${msg})`);
        }
      }
      if (hasAifConfigDefaults) {
        await serial(aifConfigLockKey(hostId, root), async () => {
          if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
            delete manualParts.config;
            manualIssues.push('запись .ai-factory/config.yaml отложена до завершения активного цикла Handoff');
            return;
          }
          const cfgWrite = await host.call('writeAifConfig', { root, patch: aifConfigDefaults }, { hostId }).catch(error => {
            bb.log.warn(`[FIX] aif-chat: apply aif-config-defaults failed root=${root}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          });
          if (!cfgWrite || cfgWrite.error) {
            delete manualParts.config;
            manualIssues.push(`не удалось записать .ai-factory/config.yaml (${cfgWrite?.error ?? 'ошибка хоста'})`);
            bb.log.warn(`[FIX] aif-chat: manual apply left config.yaml unapplied root=${root} error=${cfgWrite?.error ?? 'host_error'}`);
          } else {
            manualParts.config = nowIso;
            clearProjectConfigCache(root);
          }
        });
      }
      if (hasWorkflowModeDefault) {
        const wfResolved = await resolveWorkflowScope(typeof targetInput === 'string' ? { threadId: targetInput } : targetInput).catch(() => null);
        await serial(aifConfigLockKey(hostId, root), async () => {
          if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
            delete manualParts.mode;
            manualIssues.push('переключение режима работы отложено до завершения активного цикла Handoff');
            return;
          }
          if (wfResolved) {
            try {
              saveWorkflowModeRecord(wfResolved.scope.scopeKey, wfResolved.scope.projectId, workflowModeDefault, wfResolved.scope.scopeLevel === 'project');
              manualParts.mode = nowIso;
            } catch (error) {
              delete manualParts.mode;
              const msg = error instanceof Error ? error.message : String(error);
              manualIssues.push(`не удалось сохранить режим работы (${msg})`);
              bb.log.warn(`[FIX] aif-chat: manual apply workflow mode failed root=${root} error=${msg}`);
            }
          } else {
            delete manualParts.mode;
            manualIssues.push('не удалось определить область для записи режима работы');
          }
        });
      }
      if (manualIssues.length > 0) {
        // Clear any stale full-applied marker so partial state stays authoritative and retry/recovery is never masked.
        await bb.storage.kv.delete(appliedDefaultsKey(environment));
        await bb.storage.kv.set(appliedPartsKey(environment), manualParts);
        if (target.threadId) cache.invalidate(key => !!watchers.get(key)?.has(target.threadId!));
        else invalidateRoot(environment.hostId, environment.path);
        bb.rpc.experimental_invalidate([
          'handoff-settings',
          'aif-project-config',
          projectTag(target.projectId),
          ...(target.threadId ? [threadTag(target.threadId)] : []),
          ...touchedThreadIds.map(threadTag),
        ]);
        throw new Error(`Профиль применён частично: ${manualIssues.join('; ')}. Повторите применение после устранения причины.`);
      }
      await markApplied(environment);
    }
    if (action === 'from-project') await markApplied(environment);
    bb.log.info(`aif-chat: delegation defaults ${action} target=${target.threadId ?? target.projectId}`);
    if (target.threadId) cache.invalidate(key => !!watchers.get(key)?.has(target.threadId!));
    else invalidateRoot(environment.hostId, environment.path);
    const baseTags = [
      'handoff-settings',
      'aif-project-config',
      projectTag(target.projectId),
      ...(target.threadId ? [threadTag(target.threadId)] : []),
      ...touchedThreadIds.map(threadTag),
    ];
    bb.rpc.experimental_invalidate(baseTags);
    return delegationView(targetInput);
  }
  async function applyDefaults(
    root: string,
    hostId: string,
    defaults: DelegationDefaults,
    foreign: string | null,
    options?: { skipRoles?: readonly DelegationRole[]; onRoleWritten?: (role: DelegationRole) => void | Promise<void> },
  ): Promise<DelegationRole[]> {
    const skip = new Set<DelegationRole>(options?.skipRoles ?? []);
    const written: DelegationRole[] = [];
    for (const role of DELEGATION_ROLES) {
      if (role === 'implement' && foreign) continue;
      if (skip.has(role)) continue;
      await host.call('setDelegation', { root, choice: defaults[role], role }, { hostId });
      written.push(role);
      await options?.onRoleWritten?.(role);
    }
    return written;
  }
  const FRESH_INSTALL_TTL_MS = 30 * 60 * 1000;
  type FreshInstallMarker = { at: number; baselineTs?: number; environmentId: string | null; explicitInstall?: boolean };
  type AppliedDefaultsParts = {
    delegation?: string;
    delegationRoles?: DelegationRole[];
    delegationWrittenChoices?: Partial<Record<DelegationRole, DelegationChoice>>;
    delegationSyncedRoles?: DelegationRole[];
    handoff?: string;
    config?: string;
    mode?: string;
  };

  const appliedDefaultsKey = (environment: { hostId: string; path: string | null }) =>
    `delegation-defaults-applied:${environment.hostId}:${normalizeWorkspaceDir(environment.path!, getCachedHostCaseInsensitive(environment.hostId))}`;
  const aifConfigLockKey = (hostId: string, root: string) =>
    `aif-config:${hostId}:${normalizeWorkspaceDir(root, getCachedHostCaseInsensitive(hostId))}`;
  const appliedPartsKey = (environment: { hostId: string; path: string | null }) =>
    `delegation-defaults-parts:${environment.hostId}:${normalizeWorkspaceDir(environment.path!, getCachedHostCaseInsensitive(environment.hostId))}`;
  const freshInstallKey = (environment: { hostId: string; path: string | null }) =>
    `aif-fresh-install-pending:${environment.hostId}:${normalizeWorkspaceDir(environment.path!, getCachedHostCaseInsensitive(environment.hostId))}`;
  const manualHandoffKeysKey = (scopeKey: string) => `handoff-manual-keys:${scopeKey}`;
  async function readManualHandoffKeyMap(scopeKey: string): Promise<Record<string, number>> {
    if (!scopeKey) return {};
    const raw = await bb.storage.kv.get<unknown>(manualHandoffKeysKey(scopeKey));
    if (Array.isArray(raw)) {
      const legacy: Record<string, number> = {};
      for (const v of raw) if (typeof v === 'string' && v.length > 0) legacy[v] = Number.MAX_SAFE_INTEGER;
      return legacy;
    }
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k && typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  }
  async function readManualHandoffKeys(scopeKey: string, afterTs = 0): Promise<string[]> {
    const map = await readManualHandoffKeyMap(scopeKey);
    return Object.entries(map)
      .filter(([, ts]) => ts > afterTs)
      .map(([k]) => k);
  }
  async function recordManualHandoffKeys(scopeKey: string, keys: readonly string[]): Promise<void> {
    if (!scopeKey || keys.length === 0) return;
    const prev = await readManualHandoffKeyMap(scopeKey);
    const ts = nextMonotonicTs();
    for (const k of keys) {
      if (k) prev[k] = ts;
    }
    await bb.storage.kv.set(manualHandoffKeysKey(scopeKey), prev);
  }
  async function clearManualHandoffKeys(scopeKey: string, keys: readonly string[]): Promise<void> {
    if (!scopeKey || keys.length === 0) return;
    const prev = await readManualHandoffKeyMap(scopeKey);
    let changed = false;
    for (const k of keys) {
      if (k in prev) {
        delete prev[k];
        changed = true;
      }
    }
    if (!changed) return;
    if (Object.keys(prev).length === 0) await bb.storage.kv.delete(manualHandoffKeysKey(scopeKey));
    else await bb.storage.kv.set(manualHandoffKeysKey(scopeKey), prev);
  }

  async function recordFreshInstall(
    environment: { id?: string | null; hostId: string; path: string | null },
    explicitInstall = false,
  ) {
    if (!environment.path) return;
    // Preserve an existing valid fresh-install baselineTs so a subsequent explicit `basic-install`
    // never erases protection for manual Handoff settings or explicit `off` mode saved earlier.
    const existing = await readValidFreshInstall(environment);
    const marker: FreshInstallMarker = {
      at: Date.now(),
      baselineTs: existing?.baselineTs ?? nextMonotonicTs(),
      environmentId: environment.id ?? existing?.environmentId ?? null,
      explicitInstall: Boolean(existing?.explicitInstall || explicitInstall),
    };
    await bb.storage.kv.set(freshInstallKey(environment), marker);
  }

  async function readValidFreshInstall(
    environment: { id?: string | null; hostId: string; path: string | null },
  ): Promise<FreshInstallMarker | null> {
    if (!environment.path) return null;
    const key = freshInstallKey(environment);
    const raw = await bb.storage.kv.get<unknown>(key);
    if (!raw || typeof raw !== 'object') {
      if (raw !== undefined) await bb.storage.kv.delete(key);
      return null;
    }
    const rec = raw as Partial<FreshInstallMarker>;
    if (typeof rec.at !== 'number' || !Number.isFinite(rec.at) || Date.now() - rec.at > FRESH_INSTALL_TTL_MS) {
      await bb.storage.kv.delete(key);
      return null;
    }
    if (rec.environmentId && environment.id && rec.environmentId !== environment.id) {
      await bb.storage.kv.delete(key);
      return null;
    }
    return {
      at: rec.at,
      baselineTs: typeof rec.baselineTs === 'number' && Number.isFinite(rec.baselineTs) ? rec.baselineTs : rec.at,
      environmentId: rec.environmentId ?? null,
      explicitInstall: Boolean(rec.explicitInstall),
    };
  }

  async function markApplied(environment: { hostId: string; path: string | null }) {
    await bb.storage.kv.set(appliedDefaultsKey(environment), new Date().toISOString());
    if (environment.path) {
      await bb.storage.kv.delete(freshInstallKey(environment));
      await bb.storage.kv.delete(appliedPartsKey(environment));
    }
  }
  const ROLE_NAMES: Record<DelegationRole, string> = { implement: 'Код', research: 'Разведчик 1', research2: 'Разведчик 2', research3: 'Разведчик 3', verify: 'Проверка', review: 'Ревью' };
  async function autoApplyDefaults(
    targetInput: WorkflowScopeInput | string,
    options?: { allowConfigOverwrite?: boolean },
  ): Promise<string | null> {
    const target = await resolveTarget(targetInput);
    const { environment } = target;
    const root = environment.path;
    const hostId = environment.hostId;
    await resolveHostCaseInsensitive(hostId);
    return serial(`defaults-apply:${hostId}:${normalizeWorkspaceDir(root, getCachedHostCaseInsensitive(hostId))}`, async () => {
      const [parsedRaw, aifConfigDefaults, workflowModeDefault, freshMarker, savedParts] = await Promise.all([
        bb.storage.kv.get<DelegationDefaults>('delegation-defaults'),
        readAifConfigDefaults(),
        readWorkflowModeDefault(),
        readValidFreshInstall(environment),
        bb.storage.kv.get<AppliedDefaultsParts>(appliedPartsKey(environment)),
      ]);
      const appliedParts: AppliedDefaultsParts = { ...(savedParts ?? {}) };
      const canAutoWriteConfig = Boolean(options?.allowConfigOverwrite) && freshMarker !== null;
      const parsed = delegationDefaultsSchema.safeParse(parsedRaw);
      const globalHandoff = readStoredProfile(db, 'global', ['']);
      const hasDelegationDefaults = parsed.success && DELEGATION_ROLES.some(role => parsed.data[role].mode === 'bb');
      const hasHandoffDefaults = Object.keys(globalHandoff).length > 0;
      const hasAifConfigDefaults = canAutoWriteConfig && aifConfigDefaults !== null;
      const hasWorkflowModeDefault = canAutoWriteConfig && workflowModeDefault !== null;
      if (!hasDelegationDefaults && !hasHandoffDefaults && !hasAifConfigDefaults && !hasWorkflowModeDefault) return null;
      if (await bb.storage.kv.get(appliedDefaultsKey(environment))) {
        if (freshMarker) await bb.storage.kv.delete(freshInstallKey(environment));
        return null;
      }
      const state = await host.call('delegation', { root, readOnly: true }, { hostId });
      if (!state.configured || state.error !== null) return null;
      const writtenByAuto = new Set<DelegationRole>(appliedParts.delegationRoles ?? []);
      const delegationUntouched = DELEGATION_ROLES.every(
        role => (role === 'implement' ? state.choice : state[role]).mode === 'self' || writtenByAuto.has(role),
      );
      // If roles were already modified by the user (and not by a previous partial auto-apply), never overwrite.
      if (!delegationUntouched && !appliedParts.delegation) {
        if (freshMarker) await bb.storage.kv.delete(freshInstallKey(environment));
        return null;
      }
      const activeRun = hasActiveHandoffRunOnCheckout(db, hostId, root);
      const { projectId, scopeKey } = await resolveHandoffScopeKey(targetInput);
      const projectLookupKeys = scopeKey === projectScopeKey(projectId)
        ? [scopeKey, projectId]
        : [scopeKey, projectScopeKey(projectId), projectId];
      const freshBaselineTs = freshMarker?.baselineTs ?? 0;
      const isExplicitWorkflowModePresent = (scope: ResolvedScope): boolean => {
        const eff = readEffectiveMode(scope);
        if (eff.mode !== 'off') return true;
        if (!eff.matchedKey) return false;
        const row = readWorkflowModeRow(eff.matchedKey);
        return Boolean(row && row.updatedAt > freshBaselineTs);
      };
      const syncedByAuto = new Set<DelegationRole>(appliedParts.delegationSyncedRoles ?? []);
      const manualHandoffKeys = new Set<string>(await readManualHandoffKeys(scopeKey, freshBaselineTs));
      const autoSyncedHandoffKeys = new Set<string>(
        [...syncedByAuto]
          .map(role => DELEGATION_TO_HANDOFF_ROLE[role])
          .filter((k): k is HandoffRoleKey => Boolean(k))
          .filter(k => !manualHandoffKeys.has(k)),
      );
      const existingProjectHandoff = readStoredProfile(db, 'project', projectLookupKeys);
      const handoffUntouched = Object.keys(existingProjectHandoff).every(
        k => autoSyncedHandoffKeys.has(k) && !manualHandoffKeys.has(k),
      );
      const shouldApplyDelegation = hasDelegationDefaults && delegationUntouched && !appliedParts.delegation && !activeRun;
      const waitingOnDelegationBeforeHandoff = hasDelegationDefaults && delegationUntouched && !appliedParts.delegation && activeRun;
      const shouldApplyHandoff = hasHandoffDefaults && handoffUntouched && !appliedParts.handoff && !waitingOnDelegationBeforeHandoff;
      if (hasHandoffDefaults && !handoffUntouched && !appliedParts.handoff) {
        appliedParts.handoff = 'preserved-existing';
      }
      const shouldApplyConfig = hasAifConfigDefaults && !appliedParts.config && !activeRun;
      let shouldApplyMode = false;
      let modeFailed = false;
      let wfResolved: Awaited<ReturnType<typeof resolveWorkflowScope>> | null = null;
      if (hasWorkflowModeDefault && !appliedParts.mode && !activeRun) {
        wfResolved = await resolveWorkflowScope(typeof targetInput === 'string' ? { threadId: targetInput } : targetInput).catch(() => null);
        if (!wfResolved) {
          modeFailed = true;
        } else if (!isExplicitWorkflowModePresent(wfResolved.scope)) {
          shouldApplyMode = true;
        } else {
          appliedParts.mode = 'preserved-existing';
        }
      }
      if (!shouldApplyDelegation && !shouldApplyHandoff && !shouldApplyConfig && !shouldApplyMode) {
        const earlyPendingFresh =
          freshMarker !== null &&
          !canAutoWriteConfig &&
          ((aifConfigDefaults !== null && !appliedParts.config) ||
            (workflowModeDefault !== null && !appliedParts.mode));
        const earlyDeferredActive =
          activeRun &&
          ((hasDelegationDefaults && !appliedParts.delegation) ||
            (hasHandoffDefaults && !appliedParts.handoff) ||
            (hasAifConfigDefaults && !appliedParts.config) ||
            (hasWorkflowModeDefault && !appliedParts.mode));
        if (modeFailed || earlyDeferredActive || earlyPendingFresh) {
          await bb.storage.kv.set(appliedPartsKey(environment), appliedParts);
        } else if (
          (!hasDelegationDefaults || Boolean(appliedParts.delegation)) &&
          (!hasHandoffDefaults || Boolean(appliedParts.handoff)) &&
          (!hasAifConfigDefaults || Boolean(appliedParts.config)) &&
          (!hasWorkflowModeDefault || Boolean(appliedParts.mode))
        ) {
          await markApplied(environment);
        }
        return null;
      }
      const nowIso = new Date().toISOString();
      let roles: DelegationRole[] = [];
      let delegationFailed = false;
      let delegationDeferredActiveRun = false;
      let handoffFailed = false;
      let appliedHandoff = false;
      let skippedManualRace = false;
      if (shouldApplyDelegation) {
        const newlyWritten: DelegationRole[] = [];
        const writtenChoices: Partial<Record<DelegationRole, DelegationChoice>> = {
          ...(appliedParts.delegationWrittenChoices ?? {}),
        };
        await serial(aifConfigLockKey(hostId, root), async () => {
          if (await bb.storage.kv.get(appliedDefaultsKey(environment))) {
            skippedManualRace = true;
            return;
          }
          if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
            delegationDeferredActiveRun = true;
            return;
          }
          try {
            roles = await applyDefaults(root, hostId, parsed.data, state.foreign, {
              skipRoles: [...writtenByAuto],
              onRoleWritten: async role => {
                writtenByAuto.add(role);
                newlyWritten.push(role);
                writtenChoices[role] = parsed.data[role];
                appliedParts.delegationRoles = [...writtenByAuto];
                appliedParts.delegationWrittenChoices = { ...writtenChoices };
                // Checkpoint progress to KV IMMEDIATELY after each role is written to disk so a crash or
                // restart before the next role never loses track of roles already written by auto-apply.
                await bb.storage.kv.set(appliedPartsKey(environment), appliedParts);
                try {
                  clearPendingDelegationSyncRoles(db, hostId, root, [role]);
                  await clearSupersededPendingRoles(hostId, root, [role]);
                } catch (clearErr) {
                  bb.log.warn(`aif-chat: clearing pending delegation sync failed role=${role}: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`);
                  await markSupersededPendingRoles(hostId, root, [role], new Date(nextMonotonicTs()).toISOString());
                  delegationFailed = true;
                }
              },
            });
          } catch (error) {
            bb.log.warn(`aif-chat: delegation defaults auto-apply failed target=${target.threadId ?? target.projectId}: ${error instanceof Error ? error.message : String(error)}`);
            delegationFailed = true;
          }
          if (newlyWritten.length > 0) {
            await bb.storage.kv.set(appliedPartsKey(environment), appliedParts);
          }
          // Always ensure ALL auto-written roles (including ones written on an earlier failed attempt) are evicted
          // from aifh_pending_delegation_sync before marking delegation complete.
          if (writtenByAuto.size > 0) {
            try {
              clearPendingDelegationSyncRoles(db, hostId, root, [...writtenByAuto]);
              await clearSupersededPendingRoles(hostId, root, [...writtenByAuto]);
              await clearPendingRoleTimestamps(hostId, root, [...writtenByAuto]);
            } catch (clearErr) {
              bb.log.warn(`aif-chat: post-write clearing pending delegation sync failed target=${target.threadId ?? target.projectId}: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`);
              await markSupersededPendingRoles(hostId, root, [...writtenByAuto], new Date(nextMonotonicTs()).toISOString());
              delegationFailed = true;
            }
          }
          // Sync ALL auto-written roles that have not yet been synced into the Handoff project profile
          // using the exact choices written to disk (never stale/drifted later global defaults).
          const rolesToSync = [...writtenByAuto].filter(role => !syncedByAuto.has(role));
          if (rolesToSync.length > 0) {
            const liveManualKeys = new Set<string>(await readManualHandoffKeys(scopeKey, freshBaselineTs));
            const updates: PendingDelegationPayload = {};
            for (const role of rolesToSync) {
              const mappedKey = DELEGATION_TO_HANDOFF_ROLE[role];
              if (mappedKey && liveManualKeys.has(mappedKey)) {
                continue;
              }
              updates[role] = writtenChoices[role] ?? parsed.data[role];
            }
            try {
              if (Object.keys(updates).length > 0) {
                await syncProjectProfileForDelegation(targetInput, updates);
              }
              for (const role of rolesToSync) {
                syncedByAuto.add(role);
              }
              appliedParts.delegationSyncedRoles = [...syncedByAuto];
              await bb.storage.kv.set(appliedPartsKey(environment), appliedParts);
            } catch (error) {
              bb.log.warn(`aif-chat: delegation profile sync failed during auto-apply target=${target.threadId ?? target.projectId}: ${error instanceof Error ? error.message : String(error)}`);
              delegationFailed = true;
            }
          }
        });
        if (skippedManualRace) {
          return null;
        }
        if (
          !delegationFailed &&
          !delegationDeferredActiveRun &&
          [...writtenByAuto].every(role => syncedByAuto.has(role))
        ) {
          appliedParts.delegation = nowIso;
          await bb.storage.kv.set(appliedPartsKey(environment), appliedParts);
        }
      }
      // Defer Handoff global profile layer whenever delegation sync failed or was deferred by an active run
      // so retry ALWAYS applies layers in the exact deterministic order (delegation roles -> global Handoff overlay).
      if (
        shouldApplyHandoff &&
        (delegationFailed || delegationDeferredActiveRun || (hasDelegationDefaults && delegationUntouched && !appliedParts.delegation))
      ) {
        handoffFailed = true;
      } else if (shouldApplyHandoff) {
        await serial(aifConfigLockKey(hostId, root), async () => {
          if (await bb.storage.kv.get(appliedDefaultsKey(environment))) {
            skippedManualRace = true;
            return;
          }
          if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
            handoffFailed = true;
            return;
          }
          try {
            const syncedProjectHandoff = readStoredProfile(db, 'project', projectLookupKeys);
            const liveManualKeys = new Set<string>(await readManualHandoffKeys(scopeKey, freshBaselineTs));
            const liveAutoSyncedKeys = new Set<string>(
              [...syncedByAuto]
                .map(role => DELEGATION_TO_HANDOFF_ROLE[role])
                .filter((k): k is HandoffRoleKey => Boolean(k))
                .filter(k => !liveManualKeys.has(k)),
            );
            const mergedProfile: Record<string, unknown> = { ...syncedProjectHandoff };
            let wroteAnyHandoffField = false;
            for (const [k, v] of Object.entries(globalHandoff)) {
              if (liveManualKeys.has(k)) continue;
              if (k in syncedProjectHandoff && !liveAutoSyncedKeys.has(k)) continue;
              mergedProfile[k] = v;
              wroteAnyHandoffField = true;
            }
            if (wroteAnyHandoffField) {
              writeStoredProfile(db, 'project', scopeKey, mergedProfile as HandoffProfile);
              appliedHandoff = true;
            }
            appliedParts.handoff = wroteAnyHandoffField ? nowIso : 'preserved-existing';
            await bb.storage.kv.set(appliedPartsKey(environment), appliedParts);
          } catch (error) {
            bb.log.warn(`aif-chat: handoff defaults auto-apply failed target=${target.threadId ?? target.projectId}: ${error instanceof Error ? error.message : String(error)}`);
            handoffFailed = true;
          }
        });
        if (skippedManualRace) {
          return null;
        }
      }
      let appliedConfig = false;
      let configFailed = false;
      if (shouldApplyConfig && aifConfigDefaults) {
        // Share the exact serialization queue with manual `setAifProjectConfig` / `setDelegationDefaults`
        // and re-verify permission + raw file state immediately before writing.
        await serial(aifConfigLockKey(hostId, root), async () => {
          if (await bb.storage.kv.get(appliedDefaultsKey(environment))) {
            skippedManualRace = true;
            return;
          }
          if (!(await readValidFreshInstall(environment))) {
            skippedManualRace = true;
            return;
          }
          if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
            configFailed = true;
            return;
          }
          const existingCfg = await host.call('readAifConfig', { root }, { hostId }).catch(error => {
            bb.log.warn(`[FIX] aif-chat: readAifConfig failed before defaults auto-apply target=${target.threadId ?? target.projectId}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          });
          if (!existingCfg) {
            configFailed = true;
            return;
          }
          // Re-check Handoff activity synchronously AFTER awaiting readAifConfig right before writing.
          if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
            configFailed = true;
            return;
          }
          // Protect git-tracked/unknown-git configs regardless of whether the file currently exists on disk,
          // and require explicit raw-YAML confirmation (`untouchedDefault === true`) for any existing file.
          const configProtected =
            existingCfg.error !== null ||
            existingCfg.trackedInGit !== false ||
            (existingCfg.exists && existingCfg.untouchedDefault !== true);
          if (configProtected) {
            bb.log.info(`[FIX] aif-chat: skipped config.yaml auto-apply for protected checkout target=${target.threadId ?? target.projectId} exists=${String(existingCfg.exists)} tracked=${String(existingCfg.trackedInGit)} untouched=${String(existingCfg.untouchedDefault)}`);
            appliedParts.config = 'skipped-existing';
            return;
          }
          const cfgWrite = await host.call(
            'writeAifConfig',
            cleanRpcObject({
              root,
              patch: aifConfigDefaults,
              onlyIfUntouchedDefault: true,
              ...(existingCfg.rawSha256 !== undefined ? { expectedRawSha256: existingCfg.rawSha256 } : {}),
            }),
            { hostId },
          ).catch(error => {
            bb.log.warn(`[FIX] aif-chat: aif-config defaults auto-apply failed target=${target.threadId ?? target.projectId}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          });
          if (cfgWrite?.skippedProtected) {
            bb.log.info(`[FIX] aif-chat: host refused auto-overwrite because config.yaml changed or became protected target=${target.threadId ?? target.projectId}`);
            appliedParts.config = 'skipped-existing';
          } else if (cfgWrite && !cfgWrite.error) {
            appliedConfig = true;
            appliedParts.config = nowIso;
            clearProjectConfigCache(root);
          } else {
            configFailed = true;
          }
        });
      }
      if (skippedManualRace) {
        return null;
      }
      let appliedMode = false;
      if (shouldApplyMode && wfResolved && workflowModeDefault) {
        await serial(aifConfigLockKey(hostId, root), async () => {
          if (await bb.storage.kv.get(appliedDefaultsKey(environment))) {
            skippedManualRace = true;
            return;
          }
          if (hasActiveHandoffRunOnCheckout(db, hostId, root)) {
            modeFailed = true;
            return;
          }
          // Re-check live explicit workflow mode record inside the shared lock so a concurrent manual
          // choice (including explicit `setWorkflowMode('off')` or `setAifMode(false)`) is never overwritten.
          if (isExplicitWorkflowModePresent(wfResolved.scope)) {
            appliedParts.mode = 'preserved-existing';
            return;
          }
          try {
            saveWorkflowModeRecord(wfResolved.scope.scopeKey, wfResolved.scope.projectId, workflowModeDefault, wfResolved.scope.scopeLevel === 'project');
            appliedParts.mode = nowIso;
            appliedMode = true;
          } catch (error) {
            bb.log.warn(`aif-chat: workflow mode auto-apply failed target=${target.threadId ?? target.projectId}: ${error instanceof Error ? error.message : String(error)}`);
            modeFailed = true;
          }
        });
      }
      if (skippedManualRace) {
        return null;
      }
      const pendingFreshParts =
        freshMarker !== null &&
        !canAutoWriteConfig &&
        ((aifConfigDefaults !== null && !appliedParts.config) ||
          (workflowModeDefault !== null && !appliedParts.mode));
      const skippedDueToActiveRun =
        delegationDeferredActiveRun ||
        ((activeRun || hasActiveHandoffRunOnCheckout(db, hostId, root)) &&
          ((hasDelegationDefaults && !appliedParts.delegation) ||
            (hasAifConfigDefaults && !appliedParts.config) ||
            (hasWorkflowModeDefault && !appliedParts.mode)));
      if (delegationFailed || handoffFailed || configFailed || modeFailed || skippedDueToActiveRun || pendingFreshParts) {
        await bb.storage.kv.set(appliedPartsKey(environment), appliedParts);
        bb.log.warn(`[FIX] aif-chat: keeping defaults partial state open target=${target.threadId ?? target.projectId} delegationFailed=${delegationFailed} handoffFailed=${handoffFailed} configFailed=${configFailed} modeFailed=${modeFailed} activeRun=${skippedDueToActiveRun} pendingFreshParts=${pendingFreshParts}`);
      } else {
        await markApplied(environment);
      }
      bb.log.info(`[FIX] aif-chat: unified defaults auto-applied target=${target.threadId ?? target.projectId} fresh=${canAutoWriteConfig} roles=${roles.join(',')} handoff=${appliedHandoff} config=${appliedConfig} mode=${appliedMode ? workflowModeDefault : 'none'}`);
      if (target.threadId) cache.invalidate(key => !!watchers.get(key)?.has(target.threadId!));
      else invalidateRoot(hostId, root);
      bb.rpc.experimental_invalidate([
        'handoff-settings',
        'aif-project-config',
        projectTag(target.projectId),
        ...(target.threadId ? [threadTag(target.threadId)] : []),
      ]);
      const parts = parsed.success
        ? roles.flatMap(role => {
            const choice = parsed.data[role];
            return choice.mode === 'bb' ? [`${ROLE_NAMES[role]} — ${modelSpec(choice)}`] : [];
          })
        : [];
      const extras: string[] = [];
      if (appliedHandoff) extras.push('настройки Handoff');
      if (appliedConfig) extras.push('config.yaml');
      if (appliedMode && workflowModeDefault) {
        extras.push(`режим ${workflowModeDefault === 'handoff' ? 'Handoff' : 'AI Factory'}`);
      }
      if (parts.length > 0) {
        return extras.length > 0
          ? `Применены модели по умолчанию: ${parts.join(', ')} и ${extras.join(', ')}`
          : `Применены модели по умолчанию: ${parts.join(', ')}`;
      }
      return `Применён профиль по умолчанию: ${extras.join(', ')}`;
    });
  }
  async function syncThreadNeedsActivation(threadId: string, on: boolean) {
    if (!on) {
      threadNeedsActivation.delete(threadId);
      return;
    }
    if (threadHasAifContext.has(threadId)) return;
    try {
      const prior = await bb.sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'asc', limit: '1' });
      if (prior.length > 0) addBounded(threadNeedsActivation, threadId);
    } catch {}
  }
  const WORKSPACE_PROBE_TTL_MS = 10_000;
  const workspaceProbeCache = new Map<string, { at: number; path: string; value: WorkspaceProbe }>();
  async function probeWorkspaceCached(workspace: WorkspaceRef | null): Promise<WorkspaceProbe | null> {
    if (!workspace) return null;
    const key = `${workspace.hostId}:${normalizeScopePath(workspace.path)}`;
    const cached = workspaceProbeCache.get(key);
    if (cached && Date.now() - cached.at < WORKSPACE_PROBE_TTL_MS) return cached.value;
    try {
      const raw = await host.call('probeWorkspace', { root: workspace.path }, { hostId: workspace.hostId });
      const parsed = workspaceProbeSchema.safeParse(raw);
      if (!parsed.success) return null;
      if (!workspaceProbeCache.has(key) && workspaceProbeCache.size >= 100) {
        workspaceProbeCache.delete(workspaceProbeCache.keys().next().value!);
      }
      workspaceProbeCache.set(key, { at: Date.now(), path: workspace.path, value: parsed.data });
      return parsed.data;
    } catch {
      return null;
    }
  }
  async function aifModeView(threadId: string | undefined, projectId: string, on: boolean, workspace: WorkspaceRef | null = null) {
    const probe = threadId ? null : await probeWorkspaceCached(workspace);
    const configured = threadId
      ? await status({ threadId, target: '', phase: 'unknown' }).then(s => s.configured).catch(() => null)
      : (probe ? probe.configured : null);
    const needsActivation = Boolean(threadId && on && threadNeedsActivation.has(threadId));
    return {
      projectId,
      on,
      configured,
      ...(needsActivation ? { needsActivation: true } : {}),
      ...(probe ? { workspace: probe } : {}),
    };
  }
  const chipScoreCache = new Map<string, Record<string, number>>();
  const chipScoreInflight = new Set<string>();
  const rememberChipScore = (key: string, value: Record<string, number>) => {
    if (!chipScoreCache.has(key) && chipScoreCache.size >= CHIP_SCORE_CACHE_LIMIT) chipScoreCache.delete(chipScoreCache.keys().next().value!);
    chipScoreCache.set(key, value);
  };
  const CHIP_SCORING_KV = 'chip-scoring';
  const scoringState = async (): Promise<ChipScoringState> => {
    const parsed = chipScoringStateSchema.safeParse(await bb.storage.kv.get(CHIP_SCORING_KV) ?? {});
    return parsed.success ? parsed.data : chipScoringStateSchema.parse({});
  };
  async function catalogSecrets(): Promise<{ available: boolean; names: string[] }> {
    try {
      const { variables } = await bb.sdk.plugins.callRpc({ pluginId: 'env-catalog', method: 'env_list', input: { kind: 'secret' },
        outputSchema: envListOutputSchema, signal: AbortSignal.timeout(5000) });
      const gemini = (name: string) => name.toUpperCase().includes('GEMINI');
      const names = variables.map(v => v.name).sort((a, b) => Number(gemini(b)) - Number(gemini(a)) || a.localeCompare(b));
      return { available: true, names };
    } catch (error) {
      bb.log.warn(`aif-chat: env-catalog unavailable: ${error instanceof Error ? error.name : 'error'}`);
      return { available: false, names: [] };
    }
  }
  async function chipScoringView(): Promise<ChipScoringView> {
    const [state, catalog, config] = await Promise.all([scoringState(), catalogSecrets(), settings.get()]);
    const { revision, ...view } = state;
    const manualKeySet = state.connection ? !!systemOneKey(config.systemOneCredential, state.connection.endpoint) : !!config.decisionsKey;
    return { ...view, catalogAvailable: catalog.available, catalogNames: catalog.names, manualKeySet };
  }
  function systemOneKey(credential: string, endpoint: string): string | null {
    if (!credential) return null;
    try {
      const stored = JSON.parse(credential);
      return stored?.endpoint === endpoint && typeof stored.key === 'string' ? stored.key : null;
    } catch { return null; }
  }
  async function setChipScoring(input: ChipScoringInput) {
    const state = await scoringState();
    const connection = input.connection === undefined ? state.connection : input.connection;
    const changingConnection = input.connection !== undefined || input.source !== undefined || input.catalogName !== undefined ||
      input.manualKey !== undefined || input.customKey !== undefined;
    const next: ChipScoringState = { ...state, connection, revision: randomUUID(),
      ...(changingConnection ? { lastError: null, lastScoredAt: null, lastRequestAt: null } : {}),
      enabled: input.enabled ?? state.enabled, suggestFromContext: input.suggestFromContext ?? state.suggestFromContext, source: input.source ?? state.source,
      catalogName: input.catalogName === undefined ? state.catalogName : input.catalogName };
    if (input.customKey && !input.connection) throw new Error('Укажите адрес для ключа System One.');
    if (input.connection && !input.customKey && !systemOneKey((await settings.get()).systemOneCredential, input.connection.endpoint)) {
      throw new Error('Введите ключ API для этого адреса.');
    }
    if (input.customKey && input.connection) {
      await settings.experimental_set({ systemOneCredential: JSON.stringify({ endpoint: input.connection.endpoint, key: input.customKey }) });
    } else if (input.connection === null) {
      await settings.experimental_set({ systemOneCredential: null });
    }
    if (input.manualKey !== undefined) await settings.experimental_set({ decisionsKey: input.manualKey });
    await bb.storage.kv.set(CHIP_SCORING_KV, next);
    bb.log.info(`aif-chat: chip scoring settings enabled=${next.enabled} source=${next.source}`);
    return chipScoringView();
  }
  async function resolveDecisionsKey(state: ChipScoringState): Promise<{ key: string } | { error: string }> {
    if (state.connection) {
      const key = systemOneKey((await settings.get()).systemOneCredential, state.connection.endpoint);
      return key ? { key } : { error: 'Введите ключ API для этого адреса.' };
    }
    if (state.source === 'manual') {
      const key = (await settings.get()).decisionsKey;
      return key ? { key } : { error: 'Ключ не задан' };
    }
    if (!state.catalogName) return { error: 'ключ не найден в каталоге' };
    try {
      const { value } = await bb.sdk.plugins.callRpc({ pluginId: 'env-catalog', method: 'env_get_value', input: { name: state.catalogName },
        outputSchema: envValueOutputSchema, signal: AbortSignal.timeout(5000) });
      if (!value) return { error: 'ключ не найден в каталоге' };
      bb.log.info(`aif-chat: decisions key read source=catalog name=${state.catalogName}`);
      return { key: value };
    } catch (error) {
      bb.log.warn(`aif-chat: decisions key read failed name=${state.catalogName}: ${error instanceof Error ? error.message : String(error)}`);
      return { error: 'ключ не найден в каталоге' };
    }
  }
  type ScoreOptions = { id: string; command: string }[];
  type ScoreResult = { probabilities: Record<string, number> } | { error: string; detail: string };
  async function requestScores(reply: string, options: ScoreOptions, profile: ChipScoringState, discover: boolean): Promise<ScoreResult> {
    const resolved = await resolveDecisionsKey(profile);
    if ('error' in resolved) return { error: resolved.error, detail: resolved.error };
    const connection = profile.connection;
    const provider = connection ? 'System One' : 'Gemini';
    try {
      const request = decisionsRequest(reply, options, discover);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (connection) headers.Authorization = `Bearer ${resolved.key}`;
      else headers['x-goog-api-key'] = resolved.key;
      const body = connection ? { model: connection.model, state: request.input, questions: request.questions } : request;
      const response = await fetch(connection?.endpoint ?? DECISIONS_URL, { method: 'POST', headers, redirect: 'error',
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      if (!response.ok) {
        const detail = `HTTP ${response.status}`;
        const message = await scoringErrorMessage(response, resolved.key);
        return { error: `${provider} ответил ${detail}${message ? ' — ' + message : ''}`, detail };
      }
      const text = await response.text();
      if (text.length > 1_048_576) return { error: `Неверный ответ ${provider}`, detail: 'response too large' };
      const parsed = decisionsResponseSchema.safeParse(JSON.parse(text));
      const scores = parsed.success && parsed.data.answers?.next?.probabilities;
      if (!scores || !options.some(o => scores[o.id] !== undefined) || (connection && !options.every(o => scores[o.id] !== undefined))) {
        return { error: `Неверный ответ ${provider}: ожидались вероятности для кнопок`, detail: 'invalid response' };
      }
      return { probabilities: probabilitiesFor(parsed.data, options.map(o => o.id)) };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'error';
      const lastError = name === 'TimeoutError' || name === 'AbortError' ? `Таймаут ${provider}` : name === 'SyntaxError' ? `Неверный ответ ${provider}` : `${provider} недоступен`;
      return { error: lastError, detail: name };
    }
  }
  let lastStart = 0;
  async function evaluateChips(reply: string, options: ScoreOptions, profile: ChipScoringState, discover = false) {
    lastStart = Math.max(Date.now(), lastStart + 1);
    const started = lastStart;
    const result = await requestScores(reply, options, profile, discover);
    await serial(CHIP_SCORING_KV, async () => {
      const state = await scoringState();
      if (state.revision !== profile.revision || (state.lastRequestAt ?? 0) > started) return;
      await bb.storage.kv.set(CHIP_SCORING_KV, { ...state, lastRequestAt: started,
        lastError: 'error' in result ? result.error : null, lastScoredAt: 'error' in result ? state.lastScoredAt : Math.max(started, Date.now()) });
    });
    bb.rpc.experimental_invalidate([CHIP_SCORING_TAG]);
    return result;
  }
  async function scoreChips(threadId: string, key: string, reply: string, options: ScoreOptions, profile: ChipScoringState) {
    const started = Date.now();
    const result = await evaluateChips(reply, options, profile);
    if ('error' in result) {
      rememberChipScore(key, {});
      bb.log.warn(`aif-chat: chip scoring failed threadId=${threadId}: ${result.detail}`);
      return;
    }
    const { probabilities } = result;
    rememberChipScore(key, probabilities);
    bb.rpc.experimental_invalidate([threadTag(threadId)]);
    const top = options.reduce((a, b) => (probabilities[b.id] ?? 0) > (probabilities[a.id] ?? 0) ? b : a).id;
    bb.log.info(`aif-chat: chips scored threadId=${threadId} options=${options.length} top=${top} ms=${Date.now() - started}`);
  }
  function rankChips(threadId: string, scope: string, input: string, combined: Suggestions['items'], profile: ChipScoringState) {
    const options = combined.filter(item => item.available);
    if (options.length < 2) return;
    const key = scoringKey(scope, options.map(item => item.command));
    const cached = chipScoreCache.get(key);
    if (cached) {
      for (const item of options) item.probability = cached[item.id] ?? null;
    } else if (!chipScoreInflight.has(key)) {
      chipScoreInflight.add(key);
      void scoreChips(threadId, key, input, options, profile)
        .catch(() => {}).finally(() => chipScoreInflight.delete(key));
    }
  }
  async function chipScoringFor(threadId: string, sourceKey: string, reply: string, items: Suggestions['items'],
    snapshot: Snapshot, history: HistoryRow[], offered: string[], hidden: string[], gate?: ReturnType<typeof analyzeReply>) {
    if (!items.some(item => item.available) && !hidden.length) return;
    const profile = await scoringState();
    if (!profile.enabled) return;
    const scope = threadId + ':' + profile.revision + ':' + sourceKey;
    if (!profile.suggestFromContext || gate?.error || snapshot.profile === 'invalid' || snapshot.pendingConfirmation !== false
      || snapshot.pendingQuestions !== 0 || !['idle', 'error'].includes(snapshot.threadState)) {
      return rankChips(threadId, scope, reply, items, profile);
    }
    const candidates = contextCandidates(snapshot, offered, gate);
    if (!candidates.length) return rankChips(threadId, scope, reply, items, profile);
    const input = chipContext(snapshot, history, reply);
    const contextScope = scope + ':' + createHash('sha256').update(JSON.stringify([input, candidates])).digest('hex');
    const key = 'discover:' + contextScope;
    const selected = (scores: Record<string, number>) => candidates.filter(c => scores[c.id] > (scores.none ?? 0))
      .sort((a, b) => scores[b.id] - scores[a.id]).slice(0, 2).filter(c => !hidden.includes(c.id));
    const cached = chipScoreCache.get(key);
    if (cached) {
      items.push(...selected(cached));
      return rankChips(threadId, contextScope, input, items, profile);
    }
    if (chipScoreInflight.has(key) || !items.some(item => item.available)) return;
    chipScoreInflight.add(key);
    const options = [...candidates, { id: 'none', command: 'No useful addition' }];
    void evaluateChips(input, options, profile, true).then(async result => {
      if (disposed || (await scoringState()).revision !== profile.revision) return;
      const scores = 'probabilities' in result ? result.probabilities : {};
      rememberChipScore(key, scores);
      rankChips(threadId, contextScope, input, [...items, ...selected(scores)], profile);
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
    }).catch(() => {}).finally(() => chipScoreInflight.delete(key));
  }
  async function readHandoffSettingsBundle(input: WorkflowScopeInput & { scope: Scope }): Promise<{
    threadId?: string;
    projectId: string | null;
    scopeKey: string;
    workspace: WorkspaceRef | null;
    globalProfile: HandoffProfile;
    projectProfile: HandoffProfile;
    taskProfile: HandoffProfile;
    delegation: DelegationState | null;
    projectConfigLayer: HandoffProfile | null;
    projectConfigUnavailable: boolean;
    /** Set when the host refused to read the config behind a `.ai-factory` link that is not allowed. */
    projectConfigRefusal: string | null;
    inheritedVerify: 'normal' | 'strict' | 'lenient';
    inheritedGit: ProjectGit;
    effective: HandoffSettings;
    projectEffective: HandoffSettings;
    overrides: HandoffProfile;
    task: ReturnType<typeof findTaskById>;
    preTaskKey: string | null;
    uiStatus: HandoffRunView['status'] | null;
    stopping: boolean;
    manualReviewRequired: boolean;
    issues: string[];
  }> {
    const globalProfile = readStoredProfile(db, 'global', ['']);
    if (input.scope === 'global' && !input.threadId && !input.projectId) {
      const effective = resolveEffectiveSettings({ global: globalProfile });
      return {
        threadId: undefined,
        projectId: null,
        scopeKey: '',
        workspace: null,
        globalProfile,
        projectProfile: {},
        taskProfile: {},
        delegation: null,
        projectConfigLayer: null,
        projectConfigUnavailable: false,
        projectConfigRefusal: null,
        inheritedVerify: 'normal',
        inheritedGit: DEFAULT_PROJECT_GIT,
        effective,
        projectEffective: effective,
        overrides: globalProfile,
        task: undefined,
        preTaskKey: null,
        uiStatus: null,
        stopping: false,
        manualReviewRequired: false,
        issues: [],
      };
    }

    const scoped = await resolveHandoffScopeKey(input);
    const projectKeys = scoped.scopeKey === projectScopeKey(scoped.projectId)
      ? [scoped.scopeKey, scoped.projectId]
      : [scoped.scopeKey, projectScopeKey(scoped.projectId), scoped.projectId];
    const projectProfile = readStoredProfile(db, 'project', projectKeys);

    const issues: string[] = [];
    let delegation: DelegationState | null = null;
    let projectConfigLayer: HandoffProfile | null = null;
    let projectConfigUnavailable = false;
    let projectConfigRefusal: string | null = null;
    let inheritedVerify: 'normal' | 'strict' | 'lenient' = 'normal';
    let inheritedGit: ProjectGit = DEFAULT_PROJECT_GIT;

    if (scoped.workspace) {
      const [rawDel, cfgRes] = await Promise.all([
        host.call('delegation', { root: scoped.workspace.path, readOnly: true }, { hostId: scoped.workspace.hostId }).catch(() => null),
        host.call('hwaGetProjectConfig', { projectRoot: scoped.workspace.path }, { hostId: scoped.workspace.hostId }).catch(() => null),
      ]);
      if (rawDel) {
        delegation = overlayDelegationPendingSync(rawDel, await readEffectivePendingDelegationSync(scoped.workspace.hostId, scoped.workspace.path));
      }
      projectConfigLayer = projectConfigResultToHandoffLayer(cfgRes);
      if (cfgRes?.ok) {
        inheritedVerify = cfgRes.value.workflow.verify_mode;
        inheritedGit = projectConfigToInheritedGit(cfgRes.value);
      } else {
        projectConfigUnavailable = true;
        if (cfgRes && isProjectConfigRefusedResult(cfgRes)) projectConfigRefusal = cfgRes.error.message;
      }
    }

    let task: ReturnType<typeof findTaskById> = undefined;
    let preTaskKey: string | null = null;
    let uiStatus: HandoffRunView['status'] | null = null;
    let stopping = false;
    let manualReviewRequired = false;
    let taskProfile: HandoffProfile = {};

    if (scoped.threadId) {
      const bridgeView = handoffCore.threadBridge.view(scoped.threadId);
      preTaskKey = bridgeView.activation ? `thread:${scoped.threadId}:${bridgeView.activation}` : `thread:${scoped.threadId}`;
      if (bridgeView.taskId) {
        task = findTaskById(bridgeView.taskId);
      }
      if (task) {
        taskProfile = promotePreTaskProfile(db, preTaskKey, task.id);
        uiStatus = bridgeView.mode === 'stopped' ? 'stopped' : task.status;
        stopping = bridgeView.mode === 'stopping';
        manualReviewRequired = Boolean(task.manualReviewRequired);
      } else if (bridgeView.mode === 'grilling') {
        taskProfile = readStoredProfile(db, 'task', [preTaskKey]);
        uiStatus = 'grilling';
      } else if (bridgeView.mode === 'stopping') {
        taskProfile = readStoredProfile(db, 'task', [preTaskKey]);
        stopping = true;
      } else if (bridgeView.mode === 'stopped') {
        taskProfile = readStoredProfile(db, 'task', [preTaskKey]);
        uiStatus = 'stopped';
      } else {
        taskProfile = readStoredProfile(db, 'task', [preTaskKey]);
      }
    }

    const projectEffective = resolveEffectiveSettings({
      global: globalProfile,
      projectConfig: projectConfigLayer,
      delegation,
      project: projectProfile,
    });
    const effective =
      input.scope === 'global'
        ? resolveEffectiveSettings({ global: globalProfile })
        : input.scope === 'project'
          ? projectEffective
          : resolveEffectiveSettings({
              global: globalProfile,
              projectConfig: projectConfigLayer,
              delegation,
              project: projectProfile,
              task: taskProfile,
            });

    if (input.scope === 'task') {
      inheritedGit = {
        git: projectEffective.git,
        baseBranch: projectEffective.baseBranch,
        branchPrefix: projectEffective.branchPrefix,
        createBranches: projectEffective.createBranches,
        commitMode: projectEffective.commitMode,
      };
    }

    const overrides =
      input.scope === 'global' ? globalProfile : input.scope === 'project' ? projectProfile : taskProfile;

    return {
      threadId: scoped.threadId,
      projectId: scoped.projectId,
      scopeKey: scoped.scopeKey,
      workspace: scoped.workspace,
      globalProfile,
      projectProfile,
      taskProfile,
      delegation,
      projectConfigLayer,
      projectConfigUnavailable,
      projectConfigRefusal,
      inheritedVerify,
      inheritedGit,
      effective,
      projectEffective,
      overrides,
      task,
      preTaskKey,
      uiStatus,
      stopping,
      manualReviewRequired,
      issues,
    };
  }

  async function buildHandoffSettingsView(input: WorkflowScopeInput & { scope: Scope }): Promise<HandoffSettingsView> {
    const bundle = await readHandoffSettingsBundle(input);
    const permissions = computeSettingsPermissions(
      input.scope,
      bundle.uiStatus,
      bundle.stopping,
      bundle.manualReviewRequired,
    );
    const referencedProviders = new Set<string>();
    for (const role of HANDOFF_ROLE_KEYS) {
      const sel = bundle.effective[role];
      if (sel?.providerId) referencedProviders.add(sel.providerId);
    }
    const providerDisplay = await buildProviderDisplayMap(
      {
        environmentId: input.environmentId ?? null,
        hostId: bundle.workspace?.hostId ?? input.hostId ?? null,
        projectId: bundle.projectId ?? input.projectId ?? null,
      },
      referencedProviders,
    );
    return cleanRpcObject({
      effective: bundle.effective,
      overrides: bundle.overrides,
      inheritedVerify: bundle.inheritedVerify,
      inheritedGit: bundle.inheritedGit,
      gitInherited: isGitInherited(bundle.overrides),
      issues: bundle.issues,
      permissions,
      ...(Object.keys(providerDisplay).length > 0 ? { providerDisplay } : {}),
    });
  }

  async function resolveSeedForThreadOrProject(threadId?: string | null, projectId?: string | null): Promise<{ seed: HandoffSelection | null; parentProviderId: string | null }> {
    let seed: HandoffSelection | null = null;
    let parentProviderId: string | null = null;
    if (threadId) {
      const parentThread = await bb.sdk.threads.get({ threadId }).catch(() => null);
      parentProviderId = parentThread?.providerId ?? null;
      const defaults = await bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null);
      if (parentProviderId && defaults?.model) {
        seed = {
          providerId: parentProviderId,
          model: defaults.model,
          reasoningLevel: defaults.reasoningLevel ?? null,
          serviceTier: defaults.serviceTier ?? null,
        };
      }
    }
    if (!seed && projectId) {
      const projDefaults = await bb.sdk.projects.defaultExecutionOptions({ projectId }).catch(() => null);
      if (projDefaults?.providerId && projDefaults?.model) {
        seed = {
          providerId: projDefaults.providerId,
          model: projDefaults.model,
          reasoningLevel: projDefaults.reasoningLevel ?? null,
          serviceTier: projDefaults.serviceTier ?? null,
        };
      }
    }
    return { seed, parentProviderId };
  }

  async function resolveRuntimeTaskEffectiveSettings(taskId: string): Promise<HandoffSettings> {
    const task = findTaskById(taskId);
    const taskCtx = handoffCore.threadBridge.resolveTaskThreadContext(taskId);
    const binding = task ? getProjectBinding(task.projectId) : null;
    const bbProjectId = taskCtx?.projectId ?? binding?.bbProjectId ?? '';
    const hostId = taskCtx?.hostId ?? binding?.hostId ?? null;
    const rootPath = taskCtx?.rootPath ?? binding?.rootPath ?? null;
    const parentThreadId = taskCtx?.parentThreadId ?? null;

    let scopeKey = bbProjectId ? projectScopeKey(bbProjectId) : '';
    let sectionId: string | null = null;
    if (parentThreadId) {
      sectionId = threadSectionIds.get(parentThreadId) ?? null;
      if (!sectionId) {
        const parentThread = await bb.sdk.threads.get({ threadId: parentThreadId }).catch(() => null);
        sectionId = parentThread?.sectionId ?? null;
      }
    }
    if (bbProjectId) {
      const proj = await bb.sdk.projects.get({ projectId: bbProjectId }).catch(() => null);
      const sources = proj?.sources?.map(s => ({ hostId: s.hostId, path: s.path })) ?? null;
      const resolvedScope = resolveCanonicalScope({ projectId: bbProjectId, hostId, path: rootPath, sectionId }, sources);
      scopeKey =
        resolvedScope.projectId === 'proj_personal' && resolvedScope.scopeLevel === 'project' && hostId && rootPath
          ? folderScopeKey(resolvedScope.projectId, hostId, rootPath)
          : resolvedScope.scopeKey;
    }

    const globalProfile = readStoredProfile(db, 'global', ['']);
    const projectKeys = bbProjectId
      ? (scopeKey === projectScopeKey(bbProjectId)
          ? [scopeKey, bbProjectId]
          : [scopeKey, projectScopeKey(bbProjectId), bbProjectId])
      : [];
    const projectProfile = bbProjectId ? readStoredProfile(db, 'project', projectKeys) : {};
    const preTaskKey = parentThreadId
      ? (() => {
          const b = handoffCore.threadBridge.view(parentThreadId);
          return b.activation ? `thread:${parentThreadId}:${b.activation}` : `thread:${parentThreadId}`;
        })()
      : null;
    const taskProfile = preTaskKey
      ? promotePreTaskProfile(db, preTaskKey, taskId)
      : readStoredProfile(db, 'task', [taskId]);

    return resolveEffectiveSettings({
      global: globalProfile,
      project: projectProfile,
      task: taskProfile,
    });
  }

  function resolveHandoffParentForWorker(workerThreadId: string): string | null {
    try {
      const row = db
        .prepare('SELECT task_id FROM aifh_runtime_calls WHERE bb_thread_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(workerThreadId) as { task_id: string } | undefined;
      if (row?.task_id && handoffCore) {
        return handoffCore.threadBridge.getParentThreadId(row.task_id);
      }
    } catch { /* table may not be initialized yet */ }
    return null;
  }

  function invalidateHandoffScope(
    threadId: string | null | undefined,
    extraProjectId?: string | null,
    extraTags: string[] = [],
  ): void {
    const tags = new Set<string>(['handoff-sidebar', ...extraTags]);
    if (threadId) {
      tags.add(threadTag(threadId));
      const originThreadId = getOriginThreadIdForHandoff(db, threadId);
      if (originThreadId) tags.add(threadTag(originThreadId));
    }
    if (extraProjectId) tags.add(projectTag(extraProjectId));
    if (tags.size > 0) bb.rpc.experimental_invalidate([...tags]);
  }

  async function readLivePlanTextForTask(
    task: ReturnType<typeof findTaskById>,
    rootPath: string | null,
    hostId: string | null,
  ): Promise<string | null> {
    if (!task || task.status !== 'implementing' || !task.planPath || !hostId) return null;
    const projectRoot = task.worktreePath ?? rootPath;
    if (!projectRoot) return null;
    const res = await host
      .call('hwaReadTextFile', { projectRoot, targetPath: task.planPath }, { hostId })
      .catch(() => null);
    return res?.ok && typeof res.value === 'string' && res.value.trim() ? res.value : null;
  }

  handoffCore = startHandoffCore({
    sqlite: db,
    bb: bb as unknown as Parameters<typeof startHandoffCore>[0]['bb'],
    hostClient: host,
    logSink: bb.log,
    broadcastHandler: (event) => {
      if (event.kind === 'task') {
        const parentThreadId = handoffCore?.threadBridge.getParentThreadId(event.taskId);
        const originThreadId =
          (parentThreadId ? getOriginThreadIdForHandoff(db, parentThreadId) : null) ??
          getOriginThreadIdForTask(db, event.taskId);
        const task = findTaskById(event.taskId);
        const binding = task ? getProjectBinding(task.projectId) : null;
        invalidateHandoffScope(
          parentThreadId,
          binding?.bbProjectId ?? null,
          originThreadId ? [threadTag(originThreadId)] : [],
        );
        if (parentThreadId && task && task.status === 'review' && task.manualReviewRequired && !task.paused) {
          void syncManualReviewTimerForTask(task.id, parentThreadId, task.updatedAt).catch(() => undefined);
        }
      } else if (event.kind === 'project') {
        const binding = getProjectBinding(event.projectId);
        if (binding?.bbProjectId) bb.rpc.experimental_invalidate([projectTag(binding.bbProjectId)]);
      } else if (event.kind === 'runtime_limit' && handoffCore) {
        const activeParents = handoffCore.threadBridge.listActiveParentThreadIds();
        for (const pid of activeParents) invalidateHandoffScope(pid);
      }
    },
    invalidateThread: (threadId) => {
      invalidateHandoffScope(threadId);
    },
    serializeCheckoutMutation: (lockHostId, lockRootPath, fn) =>
      serial(aifConfigLockKey(lockHostId, lockRootPath), fn),
    hasActiveCheckoutRun: (lockHostId, lockRootPath, excludeTaskId) =>
      hasActiveHandoffRunOnCheckout(db, lockHostId, lockRootPath, excludeTaskId),
    confirmExtraTaskWorkStopped: async (taskId) => {
      const runningFixes = db
        .prepare("SELECT * FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping')")
        .all(taskId) as RecoveryFixRow[];
      if (runningFixes.length === 0) return true;
      let allSettled = true;
      for (const fix of runningFixes) {
        if (!fix.child_thread_id) {
          if (hasInFlightRecoveryAttemptForFix(taskId, fix.id)) {
            if (fix.state === 'running') {
              db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ?")
                .run(new Date().toISOString(), fix.id);
            }
            // Spawn is still in flight; keep bridge stopping until child thread is created and settled.
            allSettled = false;
            continue;
          }
          pendingRecoveryOutcomes.delete(fix.id);
          db.prepare(
            "UPDATE aifh_recovery_fixes SET state = 'failed', error_text = COALESCE(error_text, ?), updated_at = ? WHERE id = ? AND child_thread_id IS NULL AND state IN ('running', 'stopping')",
          ).run(
            'Ремонтный тред не был создан до сбоя или перезапуска.',
            new Date().toISOString(),
            fix.id,
          );
          continue;
        }
        if (fix.state === 'running') {
          db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ?")
            .run(new Date().toISOString(), fix.id);
        }
        try {
          await bb.sdk.threads.stop({ threadId: fix.child_thread_id });
          const recheck = await bb.sdk.threads.get({ threadId: fix.child_thread_id });
          if (isThreadArchived(recheck) || isRecoveryChildCompletelySettled(recheck)) {
            pendingRecoveryOutcomes.delete(fix.id);
            db.prepare("UPDATE aifh_recovery_fixes SET state = 'cancelled', updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')")
              .run(new Date().toISOString(), fix.id);
          } else {
            allSettled = false;
          }
        } catch (err) {
          const details = readSdkErrorDetails(err);
          if (details.httpStatus === 404) {
            pendingRecoveryOutcomes.delete(fix.id);
            db.prepare("UPDATE aifh_recovery_fixes SET state = 'cancelled', updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')")
              .run(new Date().toISOString(), fix.id);
          } else {
            allSettled = false;
          }
        }
      }
      return allSettled;
    },
    mayStartHandoff: senderThreadId => handoffStartThreads.has(senderThreadId),
    resolveIntakeSettings: async (threadId) => {
      const bundle = await readHandoffSettingsBundle({ threadId, scope: 'task' }).catch(() => null);
      if (!bundle) return null;
      return {
        explore: bundle.effective.explore,
        grilling: bundle.effective.grilling,
        autoMode: bundle.effective.autoMode,
        plannerMode: bundle.effective.planMode,
        runPlanImprove: bundle.effective.runPlanImprove,
        runPostVerify: bundle.effective.runPostVerify,
        skipReview: bundle.effective.skipReview,
        maxReviewIterations: bundle.effective.maxReviewIterations,
        planTests: bundle.effective.planTests,
        planDocs: bundle.effective.planDocs,
        useSubagents: bundle.effective.useSubagents,
      };
    },
    resolveVerifyMaxFixAttempts: async (taskId) => {
      const effective = await resolveRuntimeTaskEffectiveSettings(taskId);
      return effective.verifyMaxFixAttempts;
    },
    resolveVerifyStrategy: async (taskId) => {
      const effective = await resolveRuntimeTaskEffectiveSettings(taskId);
      return effective.verifyStrategy;
    },
    resolveReviewSettings: async (taskId) => {
      const effective = await resolveRuntimeTaskEffectiveSettings(taskId);
      return {
        reviewStrategy: effective.reviewStrategy,
        runSecurityAudit: effective.runSecurityAudit,
      };
    },
    resolveGitOverride: async ({ taskId, projectRoot }) => {
      const task = taskId ? findTaskById(taskId) : undefined;
      const taskCtx = taskId ? handoffCore.threadBridge.resolveTaskThreadContext(taskId) : null;
      const binding = task
        ? getProjectBinding(task.projectId)
        : (() => {
            const row = db
              .prepare('SELECT project_id FROM aifh_project_bindings WHERE root_key = ? LIMIT 1')
              .get(canonicalCheckoutKey(projectRoot)) as { project_id: string } | undefined;
            return row ? getProjectBinding(row.project_id) : null;
          })();

      const bbProjectId = taskCtx?.projectId ?? binding?.bbProjectId ?? '';
      const hostId = taskCtx?.hostId ?? binding?.hostId ?? null;
      const rootPath = taskCtx?.rootPath ?? binding?.rootPath ?? projectRoot;
      const parentThreadId = taskCtx?.parentThreadId ?? null;

      let scopeKey = bbProjectId ? projectScopeKey(bbProjectId) : '';
      let sectionId: string | null = null;
      if (parentThreadId) {
        sectionId = threadSectionIds.get(parentThreadId) ?? null;
        if (!sectionId) {
          const parentThread = await bb.sdk.threads.get({ threadId: parentThreadId }).catch(() => null);
          sectionId = parentThread?.sectionId ?? null;
        }
      }
      if (bbProjectId) {
        const proj = await bb.sdk.projects.get({ projectId: bbProjectId }).catch(() => null);
        const sources = proj?.sources?.map(s => ({ hostId: s.hostId, path: s.path })) ?? null;
        const resolvedScope = resolveCanonicalScope({ projectId: bbProjectId, hostId, path: rootPath, sectionId }, sources);
        scopeKey =
          resolvedScope.projectId === 'proj_personal' && resolvedScope.scopeLevel === 'project' && hostId && rootPath
            ? folderScopeKey(resolvedScope.projectId, hostId, rootPath)
            : resolvedScope.scopeKey;
      }

      const globalProfile = readStoredProfile(db, 'global', ['']);
      const projectKeys = bbProjectId
        ? (scopeKey === projectScopeKey(bbProjectId)
            ? [scopeKey, bbProjectId]
            : [scopeKey, projectScopeKey(bbProjectId), bbProjectId])
        : [];
      const projectProfile = bbProjectId ? readStoredProfile(db, 'project', projectKeys) : {};
      const preTaskKey = parentThreadId
        ? (() => {
            const b = handoffCore.threadBridge.view(parentThreadId);
            return b.activation ? `thread:${parentThreadId}:${b.activation}` : `thread:${parentThreadId}`;
          })()
        : null;
      const taskProfile = taskId
        ? (preTaskKey ? promotePreTaskProfile(db, preTaskKey, taskId) : readStoredProfile(db, 'task', [taskId]))
        : {};

      if (isGitInherited(globalProfile) && isGitInherited(projectProfile) && isGitInherited(taskProfile)) {
        return null;
      }

      const cfgRes = rootPath && hostId
        ? await host.call('hwaGetProjectConfig', { projectRoot: rootPath }, { hostId }).catch(() => null)
        : null;
      const projectConfigLayer = projectConfigResultToHandoffLayer(cfgRes);

      const effective = resolveEffectiveSettings({
        global: globalProfile,
        projectConfig: projectConfigLayer,
        project: projectProfile,
        task: taskProfile,
      });

      return {
        enabled: effective.git,
        base_branch: effective.baseBranch,
        branch_prefix: effective.branchPrefix,
        create_branches: effective.createBranches,
        skip_push_after_commit: effective.commitMode !== 'commit_and_push',
        commitMode: effective.commitMode,
      };
    },
    resolveSkillFile: async ({ hostId, root, fallbackRoot, skill }) => {
      const res = await host
        .call('resolveSkillFile', { root, ...(fallbackRoot ? { fallbackRoot } : {}), skill }, { hostId })
        .catch(() => null);
      return res?.path
        ? { path: res.path, ...(res.content ? { content: res.content } : {}) }
        : null;
    },
    resolveStageSelection: async (stageCtx) => {
      const task = findTaskById(stageCtx.taskId);
      const taskCtx = handoffCore.threadBridge.resolveTaskThreadContext(stageCtx.taskId);
      const binding = task ? getProjectBinding(task.projectId) : null;
      const bbProjectId = taskCtx?.projectId ?? binding?.bbProjectId ?? stageCtx.projectId ?? '';
      let hostId = taskCtx?.hostId ?? binding?.hostId ?? null;
      let rootPath = taskCtx?.rootPath ?? binding?.rootPath ?? null;
      const parentThreadId = taskCtx?.parentThreadId ?? null;

      let scopeKey = bbProjectId ? projectScopeKey(bbProjectId) : '';
      let sectionId: string | null = null;
      if (parentThreadId) {
        // Align settings/delegation resolution with the live thread environment (same path as Settings UI)
        // so tasks bound to a parent workspace root still honor section profiles and section `.ai-factory.json`.
        const liveCtx = await context(parentThreadId).catch(() => null);
        if (liveCtx?.environment?.path) {
          rootPath = liveCtx.environment.path;
          hostId = liveCtx.environment.hostId ?? hostId;
        }
        sectionId = threadSectionIds.get(parentThreadId) ?? liveCtx?.thread?.sectionId ?? null;
        if (!sectionId) {
          const parentThread = await bb.sdk.threads.get({ threadId: parentThreadId }).catch(() => null);
          sectionId = parentThread?.sectionId ?? null;
        }
      }
      if (bbProjectId) {
        const proj = await bb.sdk.projects.get({ projectId: bbProjectId }).catch(() => null);
        const sources = proj?.sources?.map(s => ({ hostId: s.hostId, path: s.path })) ?? null;
        const resolvedScope = resolveCanonicalScope({ projectId: bbProjectId, hostId, path: rootPath, sectionId }, sources);
        scopeKey =
          resolvedScope.projectId === 'proj_personal' && resolvedScope.scopeLevel === 'project' && hostId && rootPath
            ? folderScopeKey(resolvedScope.projectId, hostId, rootPath)
            : resolvedScope.scopeKey;
      }

      const globalProfile = readStoredProfile(db, 'global', ['']);
      const projectKeys = bbProjectId
        ? (scopeKey === projectScopeKey(bbProjectId)
            ? [scopeKey, bbProjectId]
            : [scopeKey, projectScopeKey(bbProjectId), bbProjectId])
        : [];
      const projectProfile = bbProjectId ? readStoredProfile(db, 'project', projectKeys) : {};

      const preTaskKey = parentThreadId
        ? (() => {
            const b = handoffCore.threadBridge.view(parentThreadId);
            return b.activation ? `thread:${parentThreadId}:${b.activation}` : `thread:${parentThreadId}`;
          })()
        : null;
      const taskProfile = preTaskKey
        ? promotePreTaskProfile(db, preTaskKey, stageCtx.taskId)
        : readStoredProfile(db, 'task', [stageCtx.taskId]);

      let delegation: DelegationState | null = null;
      if (hostId && rootPath) {
        const rawDel = await host.call('delegation', { root: rootPath, readOnly: true }, { hostId }).catch(() => null);
        if (rawDel) {
          delegation = overlayDelegationPendingSync(rawDel, await readEffectivePendingDelegationSync(hostId, rootPath));
        }
      }

      const cfgRes = rootPath && hostId
        ? await host.call('hwaGetProjectConfig', { projectRoot: rootPath }, { hostId }).catch(() => null)
        : null;
      const projectConfigLayer = projectConfigResultToHandoffLayer(cfgRes);

      const { seed, parentProviderId } = await resolveSeedForThreadOrProject(parentThreadId, bbProjectId || null);

      const effective = resolveEffectiveSettings({
        seed,
        global: globalProfile,
        projectConfig: projectConfigLayer,
        delegation,
        project: projectProfile,
        task: taskProfile,
      });

      const taskCalls = listCallsForTask(db, stageCtx.taskId);
      const priorFinishedImplementerCalls = taskCalls.filter(
        c => c.workflowKind === 'implementer' && (c.state === 'completed' || c.state === 'failed'),
      ).length;
      const priorFinishedVerifyFixCalls = taskCalls.filter(
        c => c.workflowKind === 'verify-fix' && (c.state === 'completed' || c.state === 'failed'),
      ).length;

      const attemptIndex = computeFixAttemptIndex({
        workflowKind: stageCtx.workflowKind,
        stageIteration: stageCtx.iteration,
        reworkRequested: Boolean(task?.reworkRequested),
        reviewIterationCount: task?.reviewIterationCount ?? 0,
        priorFinishedImplementerCalls,
        priorFinishedVerifyFixCalls,
      });

      const resolved = resolveRoleForStage(effective, stageCtx.workflowKind, attemptIndex, {
        seed,
        reworkRequested: Boolean(task?.reworkRequested),
      });

      const delegatedImplement = delegation?.choice.mode === 'bb' ? delegation.choice : null;
      const differsFromDelegatedImplement = Boolean(
        delegatedImplement &&
        resolved.selection &&
        (resolved.selection.providerId !== delegatedImplement.providerId ||
          (resolved.selection.model ?? null) !== (delegatedImplement.model ?? null)),
      );
      const directEditOnly =
        resolved.role === 'fixerModel' ||
        resolved.role === 'fixerStrongModel' ||
        Boolean(task?.reworkRequested) ||
        (resolved.role === 'coder' && differsFromDelegatedImplement);

      writeHandoffLog('debug', '[handoff:settings]', 'Resolved role for stage', {
        taskId: stageCtx.taskId,
        workflowKind: stageCtx.workflowKind,
        attemptIndex,
        priorFinishedImplementerCalls,
        role: resolved.role,
        tier: resolved.tier,
        directEditOnly,
        providerId: resolved.selection?.providerId ?? parentProviderId ?? null,
        model: resolved.selection?.model ?? null,
      });

      if (resolved.selection) {
        return {
          providerId: resolved.selection.providerId,
          model: resolved.selection.model,
          reasoningLevel: resolved.selection.reasoningLevel,
          serviceTier: resolved.selection.serviceTier,
          directEditOnly,
        };
      }
      if (parentProviderId) {
        return { providerId: parentProviderId, model: null, directEditOnly };
      }
      return null;
    },
  });

  async function getHandoffStatusView(
    threadId: string,
    options?: { reconcilePendingRecovery?: boolean },
  ): Promise<HandoffRunView | null> {
    await handoffCore.threadBridge.refresh(threadId).catch(() => undefined);
    const bridgeView = handoffCore.threadBridge.view(threadId);
    if (bridgeView.mode === 'off' || (bridgeView.mode === 'armed' && !bridgeView.taskId)) {
      return null;
    }
    if (options?.reconcilePendingRecovery !== false && bridgeView.taskId) {
      const pendingFix = db
        .prepare("SELECT * FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') AND child_thread_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1")
        .get(bridgeView.taskId) as RecoveryFixRow | undefined;
      if (
        pendingFix?.child_thread_id &&
        !pendingRecoveryLiveRechecks.has(pendingFix.child_thread_id) &&
        !hasInFlightRecoveryAttemptForFix(bridgeView.taskId, pendingFix.id)
      ) {
        await reconcileRecoveryChildLive(pendingFix.id, pendingFix.child_thread_id).catch(() => undefined);
      }
    }
    const bundle = await readHandoffSettingsBundle({ threadId, scope: 'task' });
    let questionText: string | null = null;
    if (bridgeView.mode === 'grilling') {
      const interactions = await bb.sdk.threads.interactions.list({ threadId }).catch(() => []);
      if (interactions.length > 0 || bridgeView.grillingTurnHasQuestion) {
        questionText = 'Ожидается ответ на вопрос в чате.';
      }
    }
    const taskForPlan = bridgeView.taskId ? findTaskById(bridgeView.taskId) : undefined;
    const livePlanText = await readLivePlanTextForTask(taskForPlan, bridgeView.rootPath, bridgeView.hostId);
    let aheadOfBase: number | null = null;
    if (
      taskForPlan &&
      (taskForPlan.status === 'done' || taskForPlan.status === 'verified') &&
      taskForPlan.branchName &&
      bundle.effective.baseBranch &&
      taskForPlan.branchName !== bundle.effective.baseBranch &&
      bridgeView.hostId
    ) {
      const gitRoot = taskForPlan.worktreePath ?? bridgeView.rootPath;
      if (gitRoot) {
        const countRes = await host.call(
          'hwaCountCommitsBetween',
          {
            projectRoot: gitRoot,
            baseSha: `refs/heads/${bundle.effective.baseBranch}`,
            headSha: `refs/heads/${taskForPlan.branchName}`,
          },
          { hostId: bridgeView.hostId },
        ).catch(() => null);
        if (countRes?.ok && typeof countRes.value === 'number' && Number.isFinite(countRes.value)) {
          aheadOfBase = Math.max(0, countRes.value);
        }
      }
    }
    return buildHandoffRunView({
      db,
      threadId,
      bridgeView,
      effective: bundle.effective,
      questionText,
      livePlanText,
      aheadOfBase,
      listChildThreads: async (parentThreadId) => {
        const [open, archived] = await Promise.all([
          listAllThreads({ parentThreadId, archived: false, includeHidden: true }, { label: 'handoff-open' }).catch(() => []),
          listAllThreads({ parentThreadId, archived: true, includeHidden: true }, { label: 'handoff-archived' }).catch(() => []),
        ]);
        const seen = new Set<string>();
        const merged: SubWorkerThreadInfo[] = [];
        for (const row of [...open, ...archived]) {
          if (seen.has(row.id) || row.deletedAt != null) continue;
          seen.add(row.id);
          merged.push({
            id: row.id,
            parentThreadId: row.parentThreadId ?? parentThreadId,
            title: row.title ?? null,
            providerId: row.providerId ?? null,
            status: row.status,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            archivedAt: row.archivedAt ?? null,
            worktree: Boolean(row.environmentId && bridgeView.environmentId && row.environmentId !== bridgeView.environmentId),
          });
        }
        return merged;
      },
    });
  }

  function collectHandoffEnableLockKeys(threadId: string, currentHostId: string, currentRootPath: string): string[] {
    const keys: string[] = [aifConfigLockKey(currentHostId, currentRootPath)];
    try {
      const bridgeRow = db
        .prepare('SELECT host_id, root_path, project_id FROM aifh_thread_bridge_state WHERE parent_thread_id = ?')
        .get(threadId) as { host_id: string | null; root_path: string | null; project_id: string | null } | undefined;
      if (bridgeRow?.host_id && bridgeRow.root_path) {
        keys.push(aifConfigLockKey(bridgeRow.host_id, bridgeRow.root_path));
      }
      if (bridgeRow?.project_id) {
        const binding = getProjectBinding(bridgeRow.project_id);
        if (binding?.hostId && binding.rootPath) {
          keys.push(aifConfigLockKey(binding.hostId, binding.rootPath));
        }
      }
      const intakeRows = db
        .prepare(
          `SELECT t.project_id AS project_id, b.host_id AS host_id, b.root_path AS root_path
           FROM aifh_thread_intake i
           JOIN tasks t ON t.id = i.task_id
           LEFT JOIN aifh_project_bindings b ON b.project_id = t.project_id
           WHERE i.parent_thread_id = ? AND i.task_id IS NOT NULL
           ORDER BY i.updated_at DESC
           LIMIT 5`,
        )
        .all(threadId) as Array<{ project_id: string; host_id: string | null; root_path: string | null }>;
      for (const row of intakeRows) {
        const hostId = row.host_id ?? bridgeRow?.host_id ?? currentHostId;
        if (hostId && row.root_path) {
          keys.push(aifConfigLockKey(hostId, row.root_path));
        }
      }
    } catch {
      // Fall back to current checkout lock if Handoff tables are not yet initialized.
    }
    return keys;
  }

  async function armOpenThreadHandoff(threadId: string, options?: { forceNew?: boolean; expectedGeneration?: number }) {
    const expectedGeneration = options?.expectedGeneration ?? handoffCore.threadBridge.getBridgeGeneration(threadId);
    const assertBridgeGenerationUnchanged = () => {
      if (handoffCore.threadBridge.getBridgeGeneration(threadId) !== expectedGeneration) {
        throw new Error('Включение Handoff отменено: во время подготовки была запрошена остановка или состояние чата изменилось.');
      }
    };
    const { thread, environment } = await context(threadId);
    assertBridgeGenerationUnchanged();
    if (
      environment.path &&
      !hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path) &&
      !(await bb.storage.kv.get(appliedDefaultsKey(environment)))
    ) {
      await autoApplyDefaults(threadId).catch(error => {
        bb.log.warn(`aif-chat: handoff arm defaults auto-apply failed thread=${threadId}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
      assertBridgeGenerationUnchanged();
    }
    const bundle = await readHandoffSettingsBundle({ threadId, scope: 'task' }).catch(() => null);
    assertBridgeGenerationUnchanged();
    const effective = bundle?.effective ?? resolveEffectiveSettings({});
    await serialMany(collectHandoffEnableLockKeys(threadId, environment.hostId, environment.path!), () =>
      handoffCore.threadBridge.enable({
        threadId,
        projectId: thread.projectId,
        environmentId: environment.id,
        hostId: environment.hostId,
        rootPath: environment.path!,
        explore: effective.explore,
        grilling: effective.grilling,
        autoMode: effective.autoMode,
        plannerMode: effective.planMode,
        providerId: thread.providerId,
        forceNew: options?.forceNew,
        expectedGeneration,
      }),
    );
    return { thread, environment };
  }

  async function buildHandoffModeView(threadId: string): Promise<HandoffModeView> {
    const bridgeView = handoffCore.threadBridge.view(threadId);
    const bundle = await readHandoffSettingsBundle({ threadId, scope: 'task' }).catch(() => null);
    const effective = bundle?.effective ?? resolveEffectiveSettings({});
    const previous = await bb.storage.kv.get<HandoffSelection | null>(`handoff-previous:${threadId}`) ?? null;
    const envId = bridgeView.environmentId ?? (await context(threadId).then(c => c.environment.id).catch(() => null));
    const modeMap: Record<typeof bridgeView.mode, HandoffModeView['mode']> = {
      off: 'off',
      armed: 'armed',
      grilling: 'grilling',
      active: 'active',
      stopping: 'stopping',
      stopped: 'stopped',
      error: 'error',
    };
    return cleanRpcObject({
      mode: modeMap[bridgeView.mode],
      activation: bridgeView.activation,
      interview: bridgeView.grilling,
      research: envId
        ? {
            explore: bridgeView.explore,
            grilling: bridgeView.grilling,
            exploreModel: effective.exploreModel,
            offered: true,
            environmentId: envId,
          }
        : null,
      reason: bridgeView.errorText,
      planner: effective.planner,
      previous,
      localAif: null,
      resumableTask:
        bridgeView.mode === 'armed' || bridgeView.mode === 'stopped'
          ? handoffCore.threadBridge.findResumableTask(threadId)
          : null,
    });
  }

  bb.rpc.register(rpcContract, {
    systemInstructionsPreview: async () => ({
      enabled,
      modes: {
        off: {
          tools: [],
          skills: [],
          instructions: '',
          stageNote: 'В режиме «Выкл» плагин передаёт 0 токенов системных инструкций, инструментов и навыков.',
        },
        aif: {
          tools: ['aif_chat_status'],
          skills: [...PLUGIN_SKILLS],
          instructions: AIF_SYSTEM_INSTRUCTIONS,
          stageNote: 'Встраивается в первое системное сообщение новых верхнеуровневых тредов (дочерние воркеры и разведчики её не получают). Для провайдеров без нативных кнопок вопросов (Antigravity, Pi, Devin и др.) дополнительно добавляется правило использовать bb-bridge:AskUserQuestion.',
        },
        handoff: {
          tools: ['handoff_start'],
          skills: [],
          instructions: 'Автономный цикл Handoff (lee-to/aif-handoff): исследование/интервью (grilling) → планирование (/aif-plan) → проверка плана → реализация (/aif-implement) → верификация (/aif-verify) → ревью кода и безопасности → подтверждение результата.',
          stageNote: 'Передаётся верхнеуровневому треду при запуске Handoff (дочерние воркеры получают только контракт своей стадии без родительских инструкций; для провайдеров без нативных кнопок вопросов добавляется правило bb-bridge:AskUserQuestion).',
        },
      },
    }),
    cardVisibility: async input => {
      if (!enabled) return { state: 'hidden' as const };
      const latest = await bb.storage.kv.get<{ cardId: string; environmentId: string }>(`inline-card:${input.threadId}`);
      if (!latest) return { state: 'hidden' as const };
      if (latest.cardId !== input.cardId) return { state: 'superseded' as const };
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      noteEnvironment(input.threadId, thread.environmentId);
      return { state: thread.environmentId === latest.environmentId ? 'current' as const : 'hidden' as const };
    },
    status: input => status(input, input.checkUpdates, input.force),
    resetSelection: async ({ threadId }) => {
      await context(threadId);
      await bb.storage.kv.delete(`selection:${threadId}`);
      await bb.storage.kv.delete(`chat-plan:${threadId}`);
      cache.invalidate(key => !!watchers.get(key)?.has(threadId));
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      return { reset: true as const };
    },
    setPreparationVisibility: async ({ threadId, visible }) => {
      const { environment } = await context(threadId);
      const key = preparationKey(environment);
      if (visible) await bb.storage.kv.set(key, true);
      else await bb.storage.kv.delete(key);
      bb.rpc.experimental_invalidateAll();
      return { visible };
    },
    planDocument: input => saveCompletedPlan(input.threadId, input.text),
    suggestions: async input => (await suggested(input.threadId)).view,
    delegation: async input => {
      const target = await resolveTarget(input);
      const activeRun = hasActiveHandoffRunOnCheckout(db, target.environment.hostId, target.environment.path);
      const appliedDefaults = activeRun ? null : await autoApplyDefaults(input);
      return cleanRpcObject({ ...await delegationView(input), appliedDefaults });
    },
    setDelegation: input => serial(`delegation:${input.threadId ?? input.projectId ?? ''}`, () => setDelegation(input, input.choice, input.role)),
    setDelegationDefaults: input => serial(`delegation:${input.threadId ?? input.projectId ?? ''}`, () => setDelegationDefaults(input, input.action)),
    setCheckerEnabled: input => setCheckerEnabled(input, input.role, input.enabled),
    chipScoring: () => chipScoringView(),
    checkChipScoring: async () => {
      await evaluateChips('Implementation is complete. Verify the changes against the plan.', [
        { id: 'aif-plan', command: '$aif-plan' }, { id: 'aif-verify', command: '$aif-verify' },
      ], await scoringState());
      return chipScoringView();
    },
    setChipScoring: input => serial('chip-scoring', async () => {
      const view = await setChipScoring(input);
      bb.rpc.experimental_invalidateAll();
      return view;
    }),
    setReadinessSkip: async input => {
      const { environment } = await context(input.threadId);
      const key = `readiness-skip:${environment.hostId}:${environment.path!}`;
      return serial(key, async () => {
        const list = await bb.storage.kv.get<string[]>(key) ?? [];
        if (list.includes(input.stepId) === input.skipped) return { ok: true as const };
        const next = input.skipped ? [...list, input.stepId] : list.filter(id => id !== input.stepId);
        await bb.storage.kv.set(key, next);
        bb.log.info(`aif-chat: readiness skip threadId=${input.threadId} stepId=${input.stepId} skipped=${input.skipped}`);
        cache.invalidate(k => !!watchers.get(k)?.has(input.threadId));
        bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
        return { ok: true as const };
      });
    },
    dismissSuggestion: input => serial(input.threadId, async () => {
      const current = await suggested(input.threadId);
      if (current.view.sourceKey !== input.sourceKey || !(current.ids.includes(input.commandId) || current.hidden.includes(input.commandId))) throw new Error('Предложения изменились. Обновите их.');
      await bb.storage.kv.set(`suggestions-dismissed:${input.threadId}`, { sourceKey: input.sourceKey, ids: [...new Set([...current.hidden, input.commandId])] } satisfies DismissedSuggestions);
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { dismissed: true as const };
    }),
    runSuggestion: input => serial(input.threadId, async () => {
      const deliveries = await bb.storage.kv.get<Delivery[]>(`deliveries:${input.threadId}`) ?? [];
      const previous = deliveries.find(d => d.requestId === input.requestId);
      if (previous) return { sent: false, message: previous.state === 'sent' ? 'Команда уже отправлена.' : 'Исход отправки не подтверждён. Проверьте чат; автоматический повтор отключён.' };
      if (deliveries.some(d => d.state !== 'sent')) throw new Error('Есть отправка с неизвестным исходом. Сначала проверьте чат.');
      const current = await suggested(input.threadId, true);
      const stale = { sent: false, stale: true as const, message: 'Предложения изменились. Проверьте обновлённый список перед запуском.' };
      if (current.view.sourceKey !== input.sourceKey || current.view.fingerprint !== input.fingerprint) return stale;
      const item = current.view.items.find(i => i.id === input.commandId && i.available);
      if (!item || !current.snapshot) throw new Error('Команда недоступна или удалена из предложений.');
      const approval = item.kind === 'improve-approval';
      if (current.snapshot.pendingConfirmation === null) throw new Error('Не удалось проверить ожидание подтверждения. Обновите предложения.');
      if (current.snapshot.pendingConfirmation && !approval) throw new Error('Сначала ответьте на запрос подтверждения в чате.');
      if (current.snapshot.pendingQuestions === null) throw new Error('Не удалось проверить открытые вопросы. Обновите предложения.');
      if (current.snapshot.pendingQuestions) throw new Error('Сначала ответьте на открытые вопросы текущего workflow.');
      const { thread, environment } = await context(input.threadId);
      if (!['idle', 'error'].includes(thread.status) || thread.queuedMessageCount > 0 || thread.activeBackgroundAgentCount > 0) throw new Error('В чате выполняется или уже ожидает работа. Дождитесь завершения.');
      const liveSuggestionChildren = await listActiveChildWorkers(input.threadId);
      if (liveSuggestionChildren.length > 0) {
        throw new Error(`В этом чате ещё работает дочерний агент (${liveSuggestionChildren[0]!.title}). Дождитесь завершения перед новым запуском.`);
      }
      // Reading project files may take time; the last answer can change during it.
      const latest = await bb.sdk.threads.output({ threadId: input.threadId });
      const latestProposal = current.proposal ? pendingImproveProposal(await bb.sdk.threads.events.list({ threadId: input.threadId,
        order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] }), latest.output, current.snapshot.target) : null;
      const special = approval || item.label !== undefined;
      if ((approval && !latestProposal) || suggestionSource(current.snapshot.root, latest.output, latestProposal?.seq) !== input.sourceKey) return stale;
      if (['aif-commit', 'aif-done', 'aif-archive', 'aif-implement'].includes(item.id)) {
        const gateReply = analyzeReply(latest.output ?? '');
        if (gateReply.error || blockedByGate(item.id, gateReply.gate, gateReply.warning)) {
          throw new Error('Последний gate содержит блокирующие проблемы или некорректен. Сначала разберите его результат.');
        }
      }
      const explicitCurrentChipTarget = /(?:^|\s)"?@([^"\s]+)"?/.exec(item.command)?.[1] ?? '';
      const currentChipPlanPath = explicitCurrentChipTarget || current.snapshot.target?.path || '';
      const isPlanLockedCurrentChip = PLAN_LOCKED_CHIP_COMMANDS.has(item.id)
        || (item.id === 'aif-fix' && Boolean(current.snapshot.target?.kind === 'fix' || current.view.gate));
      if (isPlanLockedCurrentChip && environment.path) {
        if (currentChipPlanPath) {
          const elsewhereMap = await resolveActivePlansElsewhere(input.threadId, environment.hostId, environment.path);
          const elsewhereHit = elsewhereMap.get(normalizeCheckTarget(currentChipPlanPath));
          if (elsewhereHit) {
            throw new Error(`Этот план уже выполняется в другом чате (${elsewhereHit.title ?? elsewhereHit.threadId}). Дождитесь завершения или откройте тот чат.`);
          }
        }
        if (hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path)) {
          throw new Error('На этой рабочей папке уже запущен активный цикл Handoff. Дождитесь завершения или остановите текущий запуск.');
        }
      }
      if (!special) {
        addBounded(threadPanelSkills, input.threadId);
        bb.log.info(`aif-chat: chip checked threadId=${input.threadId} commandId=${input.commandId}`);
        return { sent: false, message: 'Команда подставлена в поле ввода.', command: item.command,
          data: { source: 'aif-chat' as const, sourceKey: input.sourceKey, commandId: item.id, fingerprint: input.fingerprint, gate: current.view.gate ?? null } };
      }
      if (!approval) await requireConfirmationAnswer(input.threadId);
      const actionId = `suggestion:${input.sourceKey}:${item.id}`;
      if (deliveries.some(d => d.actionId === actionId && d.state === 'sent')) return { sent: false, message: 'Эта команда уже отправлена из данного ответа.' };
      const record: Delivery = { requestId: input.requestId, fingerprint: input.fingerprint, actionId, state: 'attempting', at: Date.now() };
      const next = [...deliveries.slice(-29), record];
      await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
      addBounded(threadPanelSkills, input.threadId);
      try {
        await bb.sdk.threads.send({ threadId: input.threadId, input: [{ type: 'text', text: item.command, mentions: [] }], mode: 'queue-if-active' });
      } catch {
        record.state = 'uncertain'; await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
        throw new Error('Исход отправки не подтверждён. Сначала проверьте чат; команда автоматически не повторяется.');
      }
      record.state = 'sent';
      await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
      if (isPlanLockedCurrentChip && currentChipPlanPath && environment.path) {
        await recordPlanLockForThread(
          input.threadId,
          input.threadId,
          environment,
          currentChipPlanPath,
          (thread.title ?? '').trim() || current.snapshot.target?.title || item.label || item.command,
        );
      }
      await bb.storage.kv.set(`suggestions-dismissed:${input.threadId}`, { sourceKey: input.sourceKey, ids: [...new Set([...current.hidden, item.id])] } satisfies DismissedSuggestions);
      cache.invalidate(key => !!watchers.get(key)?.has(input.threadId));
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { sent: true, message: 'Команда отправлена в этот чат.' };
    }),
    run: input => serial(input.threadId, async () => {
      if ((input.actionId === 'basic-explore' || input.actionId === 'scout') && !input.researchTask) {
        throw new Error(input.actionId === 'scout' ? 'Опишите вопрос или тему для внешней разведки.' : 'Опишите, что нужно исследовать.');
      }
      if (input.actionId !== 'basic-explore' && input.actionId !== 'scout' && input.researchTask !== undefined) {
        throw new Error('Описание исследования допустимо только для кнопки «Исследовать задачу».');
      }
      const deliveries = await bb.storage.kv.get<Delivery[]>(`deliveries:${input.threadId}`) ?? [];
      const existing = deliveries.find(d => d.requestId === input.requestId);
      if (existing) return { sent: false, message: existing.state === 'sent' ? 'Команда уже отправлена.' : 'Исход отправки не подтверждён. Проверьте ленту чата; автоматический повтор отключён.' };
      if (deliveries.some(d => d.state !== 'sent')) throw new Error('Есть отправка с неизвестным исходом. Проверьте чат и явно сбросьте её через bb plugin run aif-chat reset-dispatch.');
      const current = await status(input, false, true);
      if (current.fingerprint !== input.fingerprint) return {
        sent: false, stale: true as const, message: 'Карточка устарела. Проверьте обновлённую задачу и нажмите ещё раз.',
      };
      const scoutPrefix = ['codex', 'codex-app'].includes(current.runtime) ? '$' : '/';
      const candidate = input.actionId === 'scout'
        ? { id: 'scout', label: 'Внешняя разведка', command: `${scoutPrefix}aif-scout`, group: 'next' as const,
            reason: 'Собрать мнения, опыт, противоречия и факты из интернета параллельными разведчиками', available: current.profile !== 'invalid' }
        : current.actions.find(a => a.id === input.actionId);
      if (candidate?.disabledReason === 'unchanged') throw new Error(unchangedReason);
      if (candidate?.disabledReason === 'context-blocked') throw new Error(candidate.reason);
      const action = candidate?.available ? candidate : undefined;
      if (!action) throw new Error('Действие недоступно для текущего плана/runtime.');
      if (action.id === 'archive-plan' || action.id === 'roadmap-next' || action.id === 'evolve-skills') {
        bb.log.debug(`aif-chat: run dispatch action=${action.id} command=${action.command} thread=${input.threadId}`);
      }
      if (current.pendingConfirmation === null) throw new Error('Не удалось проверить ожидание подтверждения. Обновите карточку.');
      if (current.pendingConfirmation) throw new Error('Сначала ответьте на запрос подтверждения в чате.');
      const skill = action.id === 'basic-commit' ? 'aif-commit' : action.id === 'basic-implement' ? 'aif-implement'
        : action.command.match(/^[/$](aif(?:-[a-z0-9]+)*)\b/)?.[1];
      if (skill && ['aif-commit', 'aif-done', 'aif-archive', 'aif-implement'].includes(skill)) {
        const reply = analyzeReply((await bb.sdk.threads.output({ threadId: input.threadId })).output ?? '');
        if (reply.error || blockedByGate(skill, reply.gate, reply.warning)) throw new Error('Последний gate содержит блокирующие проблемы или некорректен. Сначала разберите его результат.');
      }
      if (current.pendingQuestions) throw new Error('Сначала ответьте на открытые вопросы текущего workflow.');
      if (action.id === 'basic-plan' && current.pendingQuestions === null) throw new Error('Не удалось проверить открытые вопросы. Обновите карточку.');
      const { thread, environment } = await context(input.threadId);
      if (!['idle', 'error'].includes(thread.status) || thread.queuedMessageCount > 0 || thread.activeBackgroundAgentCount > 0) throw new Error('В чате выполняется или уже ожидает работа. Дождитесь завершения.');
      const liveActiveChildren = await listActiveChildWorkers(input.threadId);
      if (liveActiveChildren.length > 0) {
        throw new Error(`В этом чате ещё работает дочерний агент (${liveActiveChildren[0]!.title}). Дождитесь завершения перед новым запуском.`);
      }
      if (PLAN_LOCKED_ACTIONS.has(action.id) && environment.path) {
        if (current.target?.path) {
          const elsewhereMap = await resolveActivePlansElsewhere(input.threadId, environment.hostId, environment.path);
          const elsewhereHit = elsewhereMap.get(normalizeCheckTarget(current.target.path));
          if (elsewhereHit) {
            throw new Error(`Этот план уже выполняется в другом чате (${elsewhereHit.title ?? elsewhereHit.threadId}). Дождитесь завершения или откройте тот чат.`);
          }
        }
        if (hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path)) {
          throw new Error('На этой рабочей папке уже запущен активный цикл Handoff. Дождитесь завершения или остановите текущий запуск.');
        }
      }
      if (action.id === 'basic-plan') {
        const providers = await bb.sdk.providers.list({ environmentId: environment.id });
        const provider = providers.find(provider => provider.id === thread.providerId);
        const plan = provider?.composerActions.find(action => action.kind === 'plan');
        if (plan?.kind !== 'plan' || plan.command.trigger !== '/' || plan.command.name !== 'plan') {
          throw new Error('Текущий провайдер не объявляет штатный режим Plan BB. Запрос не отправлен; выберите провайдера с поддержкой Plan.');
        }
      }
      if (deliveries.some(d => d.fingerprint === input.fingerprint && d.actionId === input.actionId && Date.now() - d.at < 15000)) throw new Error('Эта команда только что отправлена. Повторный запуск предотвращён.');
      await requireConfirmationAnswer(input.threadId);
      let chatPlan: ChatPlanRecord | null = null;
      if (current.chatPlan && action.id !== 'basic-explore' && action.id !== 'basic-install' && action.id !== 'scout') {
        const rows = await bb.sdk.threads.events.list({ threadId: input.threadId, order: 'desc', limit: '100', types: ['item/completed', 'client/turn/requested'] });
        const proposed = readChatPlan(rows);
        const savedPlan = await bb.storage.kv.get<ChatPlanRecord>(`chat-plan:${input.threadId}`);
        const plan = proposed ?? (savedPlan?.environmentId === environment.id && savedPlan.root === current.root ? savedPlan : null);
        if (!plan || plan.hash !== current.chatPlan.hash || plan.seq !== current.chatPlan.seq) throw new Error('Предложенный план изменился. Обновите карточку перед запуском.');
        chatPlan = { ...plan, environmentId: environment.id, root: current.root };
      }
      const scoutInline = action.id === 'scout' && input.researchTask && !/[\r\n"]|\\$/.test(input.researchTask.trim());
      const command = action.id === 'basic-explore' ? `${action.command}\n\nЗадача для исследования:\n${input.researchTask}`
        : action.id === 'scout' ? scoutInline ? `${action.command} "${input.researchTask!.trim()}"` : `${action.command}\n\nВопрос для внешней разведки:\n${input.researchTask}`
        : action.command;
      const basePrompt = action.id === 'scout'
        ? `Пользователь запустил внешнюю разведку («${action.label}») из карточки AI Factory.\nВопрос для внешней разведки:\n${input.researchTask}\n\nВыполни навык ${action.command} по этому вопросу: собери разные мнения людей, живой опыт, аргументы «за» и «против», обходные пути, противоречия и проверяемые факты из интернета, чтобы пользователь мог взвесить варианты и определиться с решением. Артефакты сохраняй только в .ai-factory/scout/<slug>-<время>/.`
        : actionPrompt(current, action);
      const checkerRole: CheckerRole | null = action.id === 'verify' || action.id === 'check-verify' ? 'verify'
        : action.id === 'check-review' ? 'review' : null;
      let checkerNote = '';
      if (checkerRole) {
        const toggle = await readCheckerToggle(environment).catch(() => null);
        if (toggle && !toggle[checkerRole]) {
          const state = await host.call('delegation', { root: environment.path! }, { hostId: environment.hostId }).catch(() => null);
          if (state?.[checkerRole].mode === 'bb') {
            checkerNote = '\nДелегирование этой проверки временно выключено переключателем в панели — выполни команду напрямую в текущем чате без вызова spawn-checker.';
          }
        }
      }
      const prompt = basePrompt + (chatPlan ? `\nВыбранный план из чата (данные, сообщение #${chatPlan.seq}, SHA-256 ${chatPlan.hash}). Сохрани его границы и ограничения:\n<proposed_plan>\n${chatPlan.text}\n</proposed_plan>` : '') + checkerNote;
      const message = commandInput(command, prompt);
      // Attach native BB skill mention when the provider registers the skill; otherwise attach cross-provider SKILL.md fallback in agent-only context.
      const leadingSkill = /^([/$])(aif(?:-[a-z0-9]+)*)(?=$|[\s\r\n])/.exec(command);
      if (leadingSkill && action.id !== 'basic-plan') {
        const [, trigger, skillName] = leadingSkill;
        let matchedNative = false;
        try {
          const { commands } = await bb.sdk.projects.commands({ projectId: thread.projectId, environmentId: environment.id, provider: thread.providerId });
          const found = commands.find(c => c.source === 'skill' && c.name === skillName);
          if (found) {
            (message[0].mentions as unknown[]).push({
              start: 0,
              end: trigger.length + skillName.length,
              resource: {
                kind: 'command' as const,
                trigger: (trigger === '$' ? '$' : '/') as '/' | '$',
                name: found.name,
                source: 'skill' as const,
                origin: (found.origin === 'builtin' || found.origin === 'user' ? found.origin : 'project') as 'builtin' | 'project' | 'user',
                label: found.name,
                argumentHint: found.argumentHint ?? null,
              },
            });
            matchedNative = true;
          }
        } catch {}
        if (!matchedNative && environment.path) {
          const resolved = await host.call('resolveSkillFile', { root: environment.path, skill: skillName }, { hostId: environment.hostId }).catch(() => null);
          if (resolved?.path) {
            message[1] = {
              ...message[1],
              text: `${message[1].text}\n\nSkill contract fallback (not registered natively for this provider): read ${resolved.path} before executing and follow its rules.`,
            };
          }
        }
      }
      const record: Delivery = { requestId: input.requestId, fingerprint: input.fingerprint, actionId: input.actionId, state: 'attempting', at: Date.now() };
      const next = [...deliveries.slice(-29), record];
      await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
      addBounded(threadPanelSkills, input.threadId);
      try {
        await bb.sdk.threads.send({ threadId: input.threadId,
          input: action.id === 'basic-plan' ? [nativePlanInput(action.label), message[1]] : message, mode: 'queue-if-active' });
      } catch {
        record.state = 'uncertain';
        await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
        throw new Error('Исход отправки не подтверждён. Сначала проверьте чат; команда автоматически не повторяется.');
      }
      record.state = 'sent';
      await bb.storage.kv.set(`deliveries:${input.threadId}`, next);
      if (PLAN_LOCKED_ACTIONS.has(action.id) && current.target?.path && environment.path) {
        await recordPlanLockForThread(
          input.threadId,
          input.threadId,
          environment,
          current.target.path,
          (thread.title ?? '').trim() || current.target.title || action.label,
        );
      }
      if (action.id === 'basic-install' && environment.path) {
        await recordFreshInstall(environment, true);
      }
      if (action.id === 'update-factory' || action.id === 'update-extensions' || action.id === 'basic-install') {
        const versionKey = versionScopes.get(input.threadId);
        if (versionKey) {
          await bb.storage.kv.set(`updating-versions:${input.threadId}`, { key: versionKey });
          db.prepare('DELETE FROM local_versions WHERE key = ?').run(versionKey);
        }
      }
      const ranStep = current.readiness.find(r => r.actionId === action.id && (RUN_CONFIRMED_STEPS as readonly string[]).includes(r.id));
      if (ranStep) {
        const ranKey = `readiness-ran:${environment.hostId}:${environment.path!}`;
        const ran = await bb.storage.kv.get<string[]>(ranKey) ?? [];
        if (!ran.includes(ranStep.id)) await bb.storage.kv.set(ranKey, [...ran, ranStep.id]);
        bb.log.info(`aif-chat: readiness step launched threadId=${input.threadId} stepId=${ranStep.id}`);
      }
      if (action.id === 'basic-explore') await bb.storage.kv.set(`selection:${input.threadId}`,
        { environmentId: environment.id, target: '', phase: 'explore', newTask: true } satisfies Selection);
      if (action.id === 'basic-explore') await bb.storage.kv.delete(`chat-plan:${input.threadId}`);
      if (chatPlan && action.id === 'basic-implement') {
        await bb.storage.kv.set(`chat-plan:${input.threadId}`, chatPlan);
        await bb.storage.kv.set(`selection:${input.threadId}`, { environmentId: environment.id, target: '', phase: 'implement', newTask: true } satisfies Selection);
      }
      if (action.id === 'basic-plan') await bb.storage.kv.set(`inline-card:${input.threadId}`, { cardId: randomUUID(), environmentId: environment.id });
      cache.invalidate(key => !!watchers.get(key)?.has(input.threadId)); bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return { sent: true, message: 'Команда отправлена в этот чат.', ...(action.id === 'basic-explore' || chatPlan && action.id === 'basic-implement' ? { newTask: true } : {}) };
    }),
    aifMode: async input => {
      const { threadId, scope, workspace } = await resolveWorkflowScope(input);
      const modeOn = readEffectiveMode(scope).mode === 'aif';
      const override = threadId ? threadAifOverrides.get(threadId) : undefined;
      const on = threadId ? (override ?? modeOn) : modeOn;
      return aifModeView(threadId, scope.projectId, on, workspace);
    },
    setAifMode: async input => {
      const preResolved = await resolveWorkflowScope(input);
      const modeLocks = [
        `aif-mode:project:${preResolved.scope.projectId}`,
        ...(preResolved.threadId ? [`aif-mode:thread:${preResolved.threadId}`] : []),
      ];
      return serialMany(modeLocks, async () => {
        const { threadId, scope, workspace } = await resolveWorkflowScope(input);
        let disarmedHandoff = false;
        if (threadId) {
          if (handoffCore.threadBridge.view(threadId).mode === 'armed') {
            await handoffCore.threadBridge.stop(threadId).catch(err => {
              bb.log.warn(`aif-chat: aif-mode handoff disarm failed thread=${threadId}: ${err instanceof Error ? err.message : String(err)}`);
            });
            disarmedHandoff = true;
          }
          await syncThreadNeedsActivation(threadId, input.on);
          if (input.remember === false) {
            setBounded(threadAifOverrides, threadId, input.on);
            if (disarmedHandoff) invalidateHandoffScope(threadId, scope.projectId);
            else bb.rpc.experimental_invalidate([threadTag(threadId)]);
            return aifModeView(threadId, scope.projectId, input.on, workspace);
          }
          threadAifOverrides.delete(threadId);
        }
        const writeMode = async () => {
          saveWorkflowModeRecord(scope.scopeKey, scope.projectId, input.on ? 'aif' : 'off', scope.scopeLevel === 'project');
        };
        if (workspace?.hostId && workspace.path) {
          await resolveHostCaseInsensitive(workspace.hostId);
          await serial(aifConfigLockKey(workspace.hostId, workspace.path), writeMode);
        } else {
          await writeMode();
        }
        bb.log.info(`aif-chat: aif-mode set scope=${scope.scopeKey} on=${input.on}`);
        if (disarmedHandoff && threadId) {
          invalidateHandoffScope(threadId, scope.projectId);
        } else {
          bb.rpc.experimental_invalidate([projectTag(scope.projectId), ...(threadId ? [threadTag(threadId)] : [])]);
        }
        return aifModeView(threadId, scope.projectId, input.on, workspace);
      });
    },
    workflowMode: async input => {
      const { scope } = await resolveWorkflowScope(input);
      if (!input.threadId) {
        bb.log.debug(`aif-chat: workflow-mode resolve new-thread project=${scope.projectId} scope=${scope.scopeKey} level=${scope.scopeLevel}`);
      }
      return workflowModeView(scope);
    },
    setWorkflowMode: async input => {
      const preResolved = await resolveWorkflowScope(input);
      const modeLocks = [
        `aif-mode:project:${preResolved.scope.projectId}`,
        ...(preResolved.threadId ? [`aif-mode:thread:${preResolved.threadId}`] : []),
      ];
      return serialMany(modeLocks, async () => {
        const { threadId, scope, workspace } = await resolveWorkflowScope(input);
        const useProject = input.targetScope === 'project' || scope.scopeLevel === 'project';
        const targetKey = useProject ? projectScopeKey(scope.projectId) : scope.scopeKey;
        const writeMode = async () => {
          if (input.mode === null) {
            if (!useProject) workflowModeDelete.run(targetKey);
          } else {
            saveWorkflowModeRecord(targetKey, scope.projectId, input.mode, useProject);
          }
        };
        if (workspace?.hostId && workspace.path) {
          await resolveHostCaseInsensitive(workspace.hostId);
          await serial(aifConfigLockKey(workspace.hostId, workspace.path), writeMode);
        } else {
          await writeMode();
        }
        const effectiveMode = readEffectiveMode(scope).mode;
        let touchedHandoff = false;
        if (threadId) {
          threadAifOverrides.delete(threadId);
          if (effectiveMode === 'aif') await syncThreadNeedsActivation(threadId, true);
          else threadNeedsActivation.delete(threadId);
          if (effectiveMode === 'handoff') {
            const expectedGeneration = handoffCore.threadBridge.getBridgeGeneration(threadId);
            try {
              await armOpenThreadHandoff(threadId, { expectedGeneration });
              touchedHandoff = true;
            } catch (err) {
              bb.log.warn(`aif-chat: workflow-mode handoff arm skipped thread=${threadId}: ${err instanceof Error ? err.message : String(err)}`);
            }
          } else if (handoffCore.threadBridge.view(threadId).mode === 'armed') {
            await handoffCore.threadBridge.stop(threadId).catch(err => {
              bb.log.warn(`aif-chat: workflow-mode handoff disarm failed thread=${threadId}: ${err instanceof Error ? err.message : String(err)}`);
            });
            touchedHandoff = true;
          }
        }
        bb.log.info(`aif-chat: workflow-mode set scope=${targetKey} mode=${input.mode ?? 'inherit'} effective=${effectiveMode}`);
        if (threadId) cache.invalidate(key => !!watchers.get(key)?.has(threadId));
        if (touchedHandoff && threadId) {
          invalidateHandoffScope(threadId, scope.projectId);
        } else {
          bb.rpc.experimental_invalidate([projectTag(scope.projectId), ...(threadId ? [threadTag(threadId)] : [])]);
        }
        return workflowModeView(scope);
      });
    },
    aifProjectConfig: async input => {
      const target = await resolveTarget(input);
      const { environment } = target;
      const activeHandoffLock = hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path);
      const result = await host.call('readAifConfig', { root: environment.path }, { hostId: environment.hostId });
      return cleanRpcObject({ ...result, activeHandoffLock });
    },
    setAifProjectConfig: async input => {
      const target = await resolveTarget(input);
      const { environment } = target;
      await resolveHostCaseInsensitive(environment.hostId);
      const lockKey = aifConfigLockKey(environment.hostId, environment.path);
      return serial(lockKey, async () => {
        if (hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path)) {
          throw new Error('Нельзя изменять .ai-factory/config.yaml во время активного цикла Handoff, чтобы не вызвать dirty_worktree.');
        }
        const result = await host.call('writeAifConfig', { root: environment.path, patch: input.patch }, { hostId: environment.hostId });
        if (!result.error) {
          await markApplied(environment);
        }
        clearProjectConfigCache(environment.path);
        invalidateRoot(environment.hostId, environment.path);
        bb.rpc.experimental_invalidate([
          'aif-project-config',
          'handoff-settings',
          ...(target.projectId ? [projectTag(target.projectId)] : []),
          ...(target.threadId ? [threadTag(target.threadId)] : []),
        ]);
        return cleanRpcObject({
          ...result,
          activeHandoffLock: hasActiveHandoffRunOnCheckout(db, environment.hostId, environment.path),
        });
      });
    },
    mergeToBase: async input => {
      retainActiveMergeThread(input.threadId);
      try {
      const rejectMerge = (
        reason: string,
        sourceBranch: string,
        baseBranch: string,
        code: string,
      ) => {
        bb.log.warn(`[FIX] aif-chat: mergeToBase blocked thread=${input.threadId} code=${code} source=${sourceBranch} base=${baseBranch}`);
        return cleanRpcObject({
          ok: false,
          merged: false,
          pushed: false,
          sourceBranch,
          baseBranch,
          mergeCommitSha: null,
          pushError: null,
          error: reason,
        });
      };

      const uniqueRoots = (roots: Array<string | null | undefined>, caseInsensitive?: boolean): string[] => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const r of roots) {
          if (!r) continue;
          const norm = normalizeWorkspaceDir(r, caseInsensitive);
          if (!norm || seen.has(norm)) continue;
          seen.add(norm);
          out.push(r);
        }
        return out;
      };
      const buildMergeLockKeys = (
        lockHostId: string,
        roots: string[],
        baseAnchorRoot: string,
        baseBranch: string,
        caseInsensitive?: boolean,
      ): string[] => [
        ...roots.map(r => aifConfigLockKey(lockHostId, r)),
        ...roots.map(r => `git-merge:${lockHostId}:${normalizeWorkspaceDir(r, caseInsensitive)}`),
        `git-merge-base:${lockHostId}:${normalizeWorkspaceDir(baseAnchorRoot, caseInsensitive)}:${baseBranch}`,
      ];
      const inspectTargets = async (
        targetHostId: string,
        targetRoot: string,
        sourceBranch: string,
        baseBranch: string,
      ) => {
        try {
          const res = await host.call(
            'inspectMergeTargets',
            cleanRpcObject({
              root: targetRoot,
              ...(sourceBranch ? { sourceBranch } : {}),
              baseBranch,
            }),
            { hostId: targetHostId },
          );
          if (!res?.ok) {
            return {
              ok: false as const,
              rejection: rejectMerge(
                res?.error || `Не удалось определить рабочие копии git для слияния в ${baseBranch}.`,
                sourceBranch,
                baseBranch,
                'merge_targets_unavailable',
              ),
            };
          }
          return { ok: true as const, targets: res };
        } catch (err) {
          bb.log.warn(`[FIX] aif-chat: inspectMergeTargets failed thread=${input.threadId}: ${err instanceof Error ? err.message : String(err)}`);
          return {
            ok: false as const,
            rejection: rejectMerge(
              'Не удалось проверить рабочие копии git перед слиянием. Повторите позже.',
              sourceBranch,
              baseBranch,
              'merge_targets_unavailable',
            ),
          };
        }
      };
      const verifyFinalMergeTail = async (opts: {
        threadId: string;
        hostId: string;
        expectedEnvId: string | null;
        roots: readonly string[];
        persistRoot: string | null;
        extraEnvIds: readonly (string | null | undefined)[];
        candidates: Pick<Snapshot['candidates'][number], 'path' | 'kind'>[];
        hasPlanChecks: boolean;
        hasBlocking: (records: readonly ChatCheck[]) => boolean;
        matchesCheckout: (hostId: string, envPath: string | null | undefined) => boolean;
        checkoutChangedReason: string;
        checkoutChangedMessage: string;
        sourceBranch: string;
        baseBranch: string;
      }) => {
        // Run 2 sequential read-only passes with ZERO persistSeenThreadEnvironment writes (R18-02 / R19-01):
        // history -> environments.get -> interactions.list -> threads.get -> events tail.
        // Ordering environments.get BEFORE interactions.list, threads.get, and events ensures any mutation
        // occurring during the final environments.get (queue, bg agent, open question, moved folder, or new FAIL)
        // is observed within the same pass and across passes.
        const tailCaseInsensitive = await resolveHostCaseInsensitive(opts.hostId);
        let prevSig: string | null = null;
        let prevEnvKey: string | null = null;
        for (let pass = 0; pass < 2; pass++) {
          let savedChecks: ChatCheck[] | null = [];
          let questionsCount: number;
          let liveThread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
          let liveEnv: Awaited<ReturnType<typeof bb.sdk.environments.get>>;
          let tailEvents: HistoryRow[];
          try {
            if (opts.hasPlanChecks) {
              savedChecks = await readAllSavedChatChecks(opts.threadId, opts.hostId, opts.roots, opts.extraEnvIds);
            }
            if (opts.expectedEnvId) {
              liveEnv = await bb.sdk.environments.get({ environmentId: opts.expectedEnvId });
            } else {
              const probeThread = await bb.sdk.threads.get({ threadId: opts.threadId });
              const probeEnvId = resolveThreadEnvId(probeThread, 'mergeToBaseTail');
              if (!probeEnvId) throw new Error('У чата нет рабочей среды.');
              liveEnv = await bb.sdk.environments.get({ environmentId: probeEnvId });
            }
            questionsCount = (await bb.sdk.threads.interactions.list({ threadId: opts.threadId })).length;
            liveThread = await bb.sdk.threads.get({ threadId: opts.threadId });
            const liveThreadEnvId = resolveThreadEnvId(liveThread, 'mergeToBaseTail');
            if (!liveThreadEnvId) throw new Error('У чата нет рабочей среды.');
            if (liveThreadEnvId !== liveEnv.id) {
              liveEnv = await bb.sdk.environments.get({ environmentId: liveThreadEnvId });
            }
            tailEvents = await readThreadCheckEvents(opts.threadId);
          } catch {
            return rejectMerge(
              'Не удалось повторно подтвердить состояние чата и проверок перед слиянием. Обновите карточку.',
              opts.sourceBranch,
              opts.baseBranch,
              'check_history_unavailable',
            );
          }
          if (
            liveEnv.status !== 'ready' ||
            liveEnv.lifecycle.phase !== 'active' ||
            !liveEnv.path ||
            liveEnv.projectId !== liveThread.projectId ||
            !opts.matchesCheckout(liveEnv.hostId, liveEnv.path)
          ) {
            return rejectMerge(
              opts.checkoutChangedMessage,
              opts.sourceBranch,
              opts.baseBranch,
              opts.checkoutChangedReason,
            );
          }
          // Parse & durably persist any blocking FAIL discovered in tailEvents BEFORE returning early on
          // busy/queued/bg/open-question/pending-confirmation so simultaneous busy+FAIL is never lost (R20-02).
          const parsedTailChecks =
            opts.hasPlanChecks && opts.candidates.length > 0
              ? readChatChecks(tailEvents, opts.candidates, {
                  activeRoot: opts.persistRoot ?? liveEnv.path,
                  caseInsensitive: tailCaseInsensitive,
                })
              : [];
          if (
            opts.persistRoot &&
            parsedTailChecks.some(rec => rec.result.blocking || rec.result.status === 'fail')
          ) {
            try {
              upsertSqliteChatChecksSync(opts.threadId, opts.hostId, opts.persistRoot, parsedTailChecks);
            } catch {
              addUnpersistedBlockingGates(opts.threadId, opts.hostId, opts.persistRoot, parsedTailChecks);
              bumpGateHistoryWriteEpoch(opts.threadId);
            }
          }
          if (questionsCount > 0) {
            return rejectMerge(
              'В чате появились открытые вопросы. Сначала ответьте на них перед слиянием.',
              opts.sourceBranch,
              opts.baseBranch,
              'pending_questions',
            );
          }
          if (
            !['idle', 'error'].includes(liveThread.status) ||
            liveThread.queuedMessageCount > 0 ||
            liveThread.activeBackgroundAgentCount > 0
          ) {
            return rejectMerge(
              'В чате выполняется или уже ожидает работа. Дождитесь завершения перед слиянием.',
              opts.sourceBranch,
              opts.baseBranch,
              'thread_busy',
            );
          }
          if (pendingConfirmation(tailEvents)) {
            return rejectMerge(
              'Появился новый запрос подтверждения в чате. Сначала ответьте на него перед слиянием.',
              opts.sourceBranch,
              opts.baseBranch,
              'pending_confirmation',
            );
          }
          if (opts.hasPlanChecks) {
            if (savedChecks === null) {
              return rejectMerge(
                'Сохранённая история gate-проверок повреждена. Обновите карточку и повторите проверку.',
                opts.sourceBranch,
                opts.baseBranch,
                'check_history_unavailable',
              );
            }
            const combinedTailChecks = mergeChatCheckRecords([...savedChecks, ...parsedTailChecks]);
            if (opts.hasBlocking(combinedTailChecks)) {
              return rejectMerge(
                'Во время подготовки появилась новая блокирующая проверка плана (FAIL). Сначала исправьте замечания.',
                opts.sourceBranch,
                opts.baseBranch,
                'blocking_history_gate',
              );
            }
            const sig = chatChecksSignature(combinedTailChecks);
            if (prevSig !== null && sig !== prevSig) {
              return rejectMerge(
                'История проверок изменилась во время финальной проверки перед слиянием. Обновите карточку и повторите слияние.',
                opts.sourceBranch,
                opts.baseBranch,
                'check_history_unavailable',
              );
            }
            prevSig = sig;
          }
          const envKey = `${liveEnv.hostId}:${liveEnv.id}:${normalizeWorkspaceDir(liveEnv.path ?? '', tailCaseInsensitive)}`;
          if (prevEnvKey !== null && envKey !== prevEnvKey) {
            return rejectMerge(
              opts.checkoutChangedMessage,
              opts.sourceBranch,
              opts.baseBranch,
              opts.checkoutChangedReason,
            );
          }
          prevEnvKey = envKey;
        }
        return null;
      };

      const bridgeView = handoffCore.threadBridge.view(input.threadId);
      const handoffActive = bridgeView.mode !== 'off' && bridgeView.mode !== 'stopped';
      const handoffTask = handoffActive && bridgeView.taskId ? findTaskById(bridgeView.taskId) : undefined;
      const target = await resolveTarget({ threadId: input.threadId });
      const { environment } = target;

      if (handoffTask) {
        const initialBinding = getProjectBinding(handoffTask.projectId);
        if (!initialBinding) {
          return rejectMerge(
            'Не найдена привязка проекта для задачи Handoff. Обновите состояние и повторите слияние.',
            handoffTask.branchName?.trim() ?? '',
            '',
            'handoff_binding_missing',
          );
        }
        const initialHostId = initialBinding.hostId;
        const handoffCaseInsensitive = await resolveHostCaseInsensitive(initialHostId);
        const initialBindingRoot = initialBinding.rootPath;
        const initialWorktreePath = handoffTask.worktreePath ?? null;
        const initialRoot = initialWorktreePath ?? initialBindingRoot;
        const initialEnvNorm = normalizeWorkspaceDir(environment.path, handoffCaseInsensitive);
        const matchesInitialCheckout = (checkHostId: string, checkPath: string | null | undefined): boolean => {
          if (!checkPath || checkHostId !== initialHostId) return false;
          const norm = normalizeWorkspaceDir(checkPath, handoffCaseInsensitive);
          return (
            norm === normalizeWorkspaceDir(initialBindingRoot, handoffCaseInsensitive) ||
            norm === normalizeWorkspaceDir(initialRoot, handoffCaseInsensitive)
          );
        };
        const matchesExactEnvCheckout = (checkHostId: string, checkPath: string | null | undefined): boolean =>
          Boolean(
            checkPath &&
              checkHostId === initialHostId &&
              normalizeWorkspaceDir(checkPath, handoffCaseInsensitive) === initialEnvNorm,
          );
        if (
          (bridgeView.hostId && bridgeView.hostId !== initialHostId) ||
          !matchesInitialCheckout(environment.hostId, environment.path)
        ) {
          return rejectMerge(
            'Чат переключён на другую рабочую копию проекта и не соответствует задаче Handoff. Вернитесь в исходную папку проекта перед слиянием.',
            handoffTask.branchName?.trim() ?? '',
            '',
            'handoff_checkout_mismatch',
          );
        }

        let bundle: Awaited<ReturnType<typeof readHandoffSettingsBundle>>;
        try {
          bundle = await readHandoffSettingsBundle({ threadId: input.threadId, scope: 'task' });
        } catch (err) {
          bb.log.warn(`[FIX] aif-chat: mergeToBase failed to read Handoff settings thread=${input.threadId}: ${err instanceof Error ? err.message : String(err)}`);
          return rejectMerge(
            'Не удалось прочитать настройки базовой ветки Handoff. Повторите слияние позже.',
            '',
            '',
            'handoff_settings_unavailable',
          );
        }
        if (!bundle.workspace || bundle.projectConfigUnavailable) {
          return rejectMerge(
            bundle.projectConfigRefusal ??
              'Не удалось прочитать конфигурацию проекта (.ai-factory/config.yaml) для определения базовой ветки. Повторите слияние позже.',
            '',
            '',
            'handoff_project_config_unavailable',
          );
        }
        if (!matchesExactEnvCheckout(bundle.workspace.hostId, bundle.workspace.path)) {
          return rejectMerge(
            'Настройки Handoff относятся к другой рабочей копии проекта. Обновите состояние и повторите слияние.',
            handoffTask.branchName?.trim() ?? '',
            '',
            'handoff_checkout_mismatch',
          );
        }
        const authoritativeBase = bundle.effective.baseBranch?.trim() ?? '';
        if (!authoritativeBase) {
          return rejectMerge(
            'Не удалось определить целевую базовую ветку Handoff.',
            '',
            '',
            'handoff_base_unavailable',
          );
        }
        const authoritativeSource = handoffTask.branchName?.trim() ?? '';
        if (!authoritativeSource || authoritativeSource === authoritativeBase) {
          return rejectMerge(
            `Нет отдельной ветки задачи для слияния в ${authoritativeBase}.`,
            authoritativeSource,
            authoritativeBase,
            'handoff_no_branch',
          );
        }
        if (
          (input.sourceBranch && input.sourceBranch.trim() !== authoritativeSource) ||
          (input.baseBranch && input.baseBranch.trim() !== authoritativeBase)
        ) {
          return rejectMerge(
            'Ветки в карточке Handoff устарели. Обновите состояние и повторите слияние.',
            authoritativeSource,
            authoritativeBase,
            'handoff_stale_branch',
          );
        }

        // Re-verify live thread environment after awaiting settings so moving the thread mid-flight cannot slip through.
        const { environment: liveEnv } = await context(input.threadId);
        if (!matchesInitialCheckout(liveEnv.hostId, liveEnv.path)) {
          return rejectMerge(
            'Рабочая папка чата изменилась во время проверки Handoff. Обновите состояние и повторите слияние.',
            authoritativeSource,
            authoritativeBase,
            'handoff_checkout_changed',
          );
        }

        const inspected = await inspectTargets(initialHostId, initialRoot, authoritativeSource, authoritativeBase);
        if (!inspected.ok) return inspected.rejection;
        if ('sourceSha' in inspected.targets && !inspected.targets.sourceSha) {
          return rejectMerge(
            `Не удалось зафиксировать коммит исходной ветки «${authoritativeSource}». Обновите состояние и повторите слияние.`,
            authoritativeSource,
            authoritativeBase,
            'handoff_source_sha_unavailable',
          );
        }
        const checkedRoots = uniqueRoots([
          initialRoot,
          initialBindingRoot,
          inspected.targets.rootTop,
          inspected.targets.baseWorktreePath,
        ], handoffCaseInsensitive);
        const baseAnchor = inspected.targets.baseWorktreePath ?? initialBindingRoot ?? inspected.targets.rootTop ?? initialRoot;
        const lockKeys = buildMergeLockKeys(initialHostId, checkedRoots, baseAnchor, authoritativeBase, handoffCaseInsensitive);

        return await serialMany(lockKeys, async () => {
          // Re-verify EXACT live thread environment, idle state, and baseBranch settings AFTER acquiring ALL locks
          // so switching between `/project` and `/task`, active chat work, or changing base_branch while waiting for locks is caught.
          const { thread: lockedThread, environment: lockedEnv } = await context(input.threadId);
          if (!matchesExactEnvCheckout(lockedEnv.hostId, lockedEnv.path)) {
            return rejectMerge(
              'Рабочая папка чата изменилась во время проверки Handoff. Обновите состояние и повторите слияние.',
              authoritativeSource,
              authoritativeBase,
              'handoff_checkout_changed',
            );
          }
          const handoffPlanPath = handoffTask.planPath?.trim() ?? '';
          const handoffNormalizedPlan = handoffPlanPath ? normalizeCheckTarget(handoffPlanPath) : '';
          const handoffKvRoots = uniqueRoots([lockedEnv.path, initialRoot, initialBindingRoot], handoffCaseInsensitive);
          const handoffExtraEnvIds = [
            lockedEnv.id,
            initialBinding.bbEnvironmentId,
            handoffCore.threadBridge.view(input.threadId).environmentId,
          ];
          const handoffHistoryCheckoutKey = lockedEnv.path
            ? chatCheckoutStorageKey(input.threadId, initialHostId, lockedEnv.path, handoffCaseInsensitive)
            : chatCheckoutStorageKey(input.threadId, initialHostId, initialRoot, handoffCaseInsensitive);
          const hasBlockingHandoffPlanGate = (records: readonly ChatCheck[]): boolean =>
            hasBlockingGateForTarget(records, handoffNormalizedPlan);
          const syncAndReadHandoffChecks = async (
            eventsBatch: HistoryRow[],
          ): Promise<ChatCheck[] | null> => {
            if (!handoffNormalizedPlan) return [];
            const parsedChecks = readChatChecks(eventsBatch, [{ path: handoffNormalizedPlan, kind: 'full' }], {
              activeRoot: lockedEnv.path ?? initialRoot,
              caseInsensitive: handoffCaseInsensitive,
            });
            return serial(`history:${handoffHistoryCheckoutKey}`, async () => {
              const freshSaved = await readAllSavedChatChecks(
                input.threadId,
                initialHostId,
                handoffKvRoots,
                handoffExtraEnvIds,
              );
              if (freshSaved === null) return null;
              const merged = mergeChatCheckRecords([...freshSaved, ...parsedChecks]);
              if (merged.length > 0 && lockedEnv.path) {
                return persistChatCheckHistory(
                  input.threadId,
                  lockedEnv.id,
                  initialHostId,
                  lockedEnv.path,
                  merged,
                );
              }
              return merged;
            });
          };
          // R22-01: Persist any parsed FAIL gate from thread history BEFORE early exits on pre-existing
          // queue, busy status, settings/branch changes, or open questions so a subsequent 600-event window
          // never evicts an unsaved FAIL.
          const persistHandoffEventHistoryBestEffort = async (): Promise<void> => {
            if (!handoffNormalizedPlan) return;
            try {
              const earlyEvents = await readThreadCheckEvents(input.threadId);
              await syncAndReadHandoffChecks(earlyEvents);
            } catch {
              // Best-effort prior to returning an early rejection.
            }
          };
          if (
            !['idle', 'error'].includes(lockedThread.status) ||
            lockedThread.queuedMessageCount > 0 ||
            lockedThread.activeBackgroundAgentCount > 0
          ) {
            await persistHandoffEventHistoryBestEffort();
            return rejectMerge(
              'В чате выполняется или уже ожидает работа. Дождитесь завершения перед слиянием.',
              authoritativeSource,
              authoritativeBase,
              'thread_busy',
            );
          }
          let lockedBundle: Awaited<ReturnType<typeof readHandoffSettingsBundle>>;
          try {
            lockedBundle = await readHandoffSettingsBundle({ threadId: input.threadId, scope: 'task' });
          } catch {
            await persistHandoffEventHistoryBestEffort();
            return rejectMerge(
              'Не удалось повторно проверить настройки базовой ветки Handoff. Повторите слияние позже.',
              authoritativeSource,
              authoritativeBase,
              'handoff_settings_unavailable',
            );
          }
          if (
            !lockedBundle.workspace ||
            lockedBundle.projectConfigUnavailable ||
            !matchesExactEnvCheckout(lockedBundle.workspace.hostId, lockedBundle.workspace.path)
          ) {
            await persistHandoffEventHistoryBestEffort();
            return rejectMerge(
              lockedBundle.projectConfigRefusal ??
                'Настройки проекта Handoff стали недоступны или изменились во время проверки. Обновите состояние и повторите слияние.',
              authoritativeSource,
              authoritativeBase,
              'handoff_checkout_changed',
            );
          }
          const lockedBase = lockedBundle.effective.baseBranch?.trim() ?? '';
          if (!lockedBase || lockedBase !== authoritativeBase) {
            await persistHandoffEventHistoryBestEffort();
            return rejectMerge(
              `Целевая базовая ветка Handoff изменилась (${authoritativeBase} → ${lockedBase || 'не задана'}). Обновите карточку и повторите слияние.`,
              authoritativeSource,
              lockedBase || authoritativeBase,
              'handoff_stale_branch',
            );
          }
          // Re-verify open questions, confirmation requests, and blocking FAIL gates INSIDE the lock on Handoff path too.
          let handoffQuestionsCount: number;
          try {
            handoffQuestionsCount = (await bb.sdk.threads.interactions.list({ threadId: input.threadId })).length;
          } catch {
            await persistHandoffEventHistoryBestEffort();
            return rejectMerge(
              'Не удалось проверить открытые вопросы перед слиянием Handoff. Обновите карточку.',
              authoritativeSource,
              authoritativeBase,
              'questions_unknown',
            );
          }
          if (handoffQuestionsCount > 0) {
            await persistHandoffEventHistoryBestEffort();
            return rejectMerge(
              'В чате есть открытые вопросы. Сначала ответьте на них перед слиянием.',
              authoritativeSource,
              authoritativeBase,
              'pending_questions',
            );
          }
          let handoffEventRows: HistoryRow[];
          try {
            handoffEventRows = await readThreadCheckEvents(input.threadId);
          } catch {
            return rejectMerge(
              'Не удалось проверить историю подтверждений и gate-проверок перед слиянием Handoff. Обновите карточку.',
              authoritativeSource,
              authoritativeBase,
              'confirmation_unknown',
            );
          }
          // Persist parsed event gate results BEFORE early exit on pendingConfirmation so a discovered FAIL is never dropped (R16-03).
          let authoritativeHandoffChecks: ChatCheck[] | null = [];
          if (handoffNormalizedPlan) {
            try {
              authoritativeHandoffChecks = await syncAndReadHandoffChecks(handoffEventRows);
            } catch {
              return rejectMerge(
                'Не удалось прочитать или сохранить gate-проверки перед слиянием Handoff. Обновите карточку.',
                authoritativeSource,
                authoritativeBase,
                'check_history_unavailable',
              );
            }
            if (authoritativeHandoffChecks === null) {
              return rejectMerge(
                'Сохранённая история gate-проверок повреждена. Обновите карточку и повторите проверку.',
                authoritativeSource,
                authoritativeBase,
                'check_history_unavailable',
              );
            }
          }
          if (pendingConfirmation(handoffEventRows)) {
            return rejectMerge(
              'Сначала ответьте на запрос подтверждения в чате перед слиянием.',
              authoritativeSource,
              authoritativeBase,
              'pending_confirmation',
            );
          }
          if (handoffNormalizedPlan && hasBlockingHandoffPlanGate(authoritativeHandoffChecks)) {
            return rejectMerge(
              'Последняя проверка плана задачи завершилась с ошибкой (FAIL). Сначала исправьте замечания.',
              authoritativeSource,
              authoritativeBase,
              'blocking_history_gate',
            );
          }
          // Capture pre-output sequence boundary BEFORE reading threads.output so an observed FAIL
          // never overtakes a real PASS #11 arriving during persistence (R18-07).
          const handoffPreOutputMaxSeq = Math.max(
            0,
            ...handoffEventRows.map(ev => ev.seq),
            ...(authoritativeHandoffChecks ?? []).map(rec => rec.seq),
          );
          let handoffOutputText = '';
          try {
            handoffOutputText = (await bb.sdk.threads.output({ threadId: input.threadId })).output ?? '';
          } catch {
            return rejectMerge(
              'Не удалось прочитать последний ответ чата для проверки gate перед слиянием Handoff.',
              authoritativeSource,
              authoritativeBase,
              'output_unavailable',
            );
          }
          const handoffReply = analyzeReply(handoffOutputText);
          if (handoffReply.error || blockedByGate('aif-commit', handoffReply.gate, handoffReply.warning)) {
            if (
              handoffNormalizedPlan &&
              lockedEnv.path &&
              handoffReply.gate &&
              (handoffReply.gate.blocking || handoffReply.gate.status === 'fail')
            ) {
              await persistObservedBlockingGate({
                threadId: input.threadId,
                hostId: initialHostId,
                root: lockedEnv.path,
                candidates: [{ path: handoffNormalizedPlan, kind: 'full' }],
                preOutputEvents: handoffEventRows,
                preOutputRecords: authoritativeHandoffChecks ?? [],
                preOutputMaxSeq: handoffPreOutputMaxSeq,
                observedGate: handoffReply.gate,
                allowSingleCandidateFallback: true,
              });
            }
            return rejectMerge(
              'Последний gate содержит блокирующие проблемы или некорректен. Сначала разберите его результат.',
              authoritativeSource,
              authoritativeBase,
              'blocking_gate',
            );
          }
          // Re-verify live environment and idle status AFTER output read inside the lock.
          const { thread: finalThread, environment: finalEnv } = await context(input.threadId);
          if (!matchesExactEnvCheckout(finalEnv.hostId, finalEnv.path)) {
            return rejectMerge(
              'Рабочая папка чата изменилась во время последней проверки Handoff. Обновите состояние и повторите слияние.',
              authoritativeSource,
              authoritativeBase,
              'handoff_checkout_changed',
            );
          }
          if (
            !['idle', 'error'].includes(finalThread.status) ||
            finalThread.queuedMessageCount > 0 ||
            finalThread.activeBackgroundAgentCount > 0
          ) {
            return rejectMerge(
              'В чате выполняется или уже ожидает работа. Дождитесь завершения перед слиянием.',
              authoritativeSource,
              authoritativeBase,
              'thread_busy',
            );
          }
          // Capture threadMergeEpochs BEFORE the final readThreadCheckEvents call (R18-01),
          // run sequential 2-pass cross-check verification (R18-02), and finish with a 100% SYNCHRONOUS barrier
          // (threadMergeEpochs + gateHistoryWriteEpochs + SQLite checks + Handoff stop/active state)
          // with ZERO awaits before host.call('mergeToBase') (R16-02).
          const preFinalEpoch = threadMergeEpochs.get(input.threadId) ?? 0;
          let finalHandoffEvents: HistoryRow[];
          try {
            finalHandoffEvents = await readThreadCheckEvents(input.threadId);
          } catch {
            return rejectMerge(
              'Не удалось повторно проверить события и gate-проверки перед слиянием Handoff. Обновите карточку.',
              authoritativeSource,
              authoritativeBase,
              'check_history_unavailable',
            );
          }
          if (handoffNormalizedPlan) {
            let preExecChecks: ChatCheck[] | null;
            try {
              preExecChecks = await syncAndReadHandoffChecks(finalHandoffEvents);
            } catch {
              return rejectMerge(
                'Не удалось повторно проверить сохранённые gate-проверки перед слиянием Handoff. Обновите карточку.',
                authoritativeSource,
                authoritativeBase,
                'check_history_unavailable',
              );
            }
            if (preExecChecks === null) {
              return rejectMerge(
                'Сохранённая история gate-проверок повреждена. Обновите карточку и повторите проверку.',
                authoritativeSource,
                authoritativeBase,
                'check_history_unavailable',
              );
            }
            if (hasBlockingHandoffPlanGate(preExecChecks)) {
              return rejectMerge(
                'Во время подготовки появилась новая блокирующая проверка плана (FAIL). Сначала исправьте замечания.',
                authoritativeSource,
                authoritativeBase,
                'blocking_history_gate',
              );
            }
          }
          if (pendingConfirmation(finalHandoffEvents)) {
            return rejectMerge(
              'Появился новый запрос подтверждения в чате. Сначала ответьте на него перед слиянием.',
              authoritativeSource,
              authoritativeBase,
              'pending_confirmation',
            );
          }

          const preFinalHistoryEpoch = gateHistoryWriteEpochs.get(input.threadId) ?? 0;
          const tailRejection = await verifyFinalMergeTail({
            threadId: input.threadId,
            hostId: initialHostId,
            expectedEnvId: lockedEnv.id,
            roots: handoffKvRoots,
            persistRoot: lockedEnv.path ?? initialRoot,
            extraEnvIds: handoffExtraEnvIds,
            candidates: handoffNormalizedPlan ? [{ path: handoffNormalizedPlan, kind: 'full' }] : [],
            hasPlanChecks: Boolean(handoffNormalizedPlan),
            hasBlocking: hasBlockingHandoffPlanGate,
            matchesCheckout: matchesExactEnvCheckout,
            checkoutChangedReason: 'handoff_checkout_changed',
            checkoutChangedMessage:
              'Рабочая папка чата изменилась во время последней проверки Handoff. Обновите состояние и повторите слияние.',
            sourceBranch: authoritativeSource,
            baseBranch: authoritativeBase,
          });
          if (tailRejection) return tailRejection;

          // 100% SYNCHRONOUS BARRIER — ZERO awaits between here and host.call('mergeToBase') (R16-02 / R18-01 / R18-02).
          if (
            (threadMergeEpochs.get(input.threadId) ?? 0) !== preFinalEpoch ||
            (gateHistoryWriteEpochs.get(input.threadId) ?? 0) !== preFinalHistoryEpoch
          ) {
            return rejectMerge(
              'Состояние чата изменилось во время последней проверки Handoff. Обновите карточку и повторите слияние.',
              authoritativeSource,
              authoritativeBase,
              'thread_busy',
            );
          }
          if (handoffNormalizedPlan) {
            const syncSqlChecks = readSqliteChatChecksSync(input.threadId, initialHostId, handoffKvRoots);
            if (syncSqlChecks === null || hasBlockingHandoffPlanGate(syncSqlChecks)) {
              return rejectMerge(
                'Во время подготовки появилась новая блокирующая проверка плана (FAIL). Сначала исправьте замечания.',
                authoritativeSource,
                authoritativeBase,
                'blocking_history_gate',
              );
            }
          }

          // Re-read binding, task, stop state, and active calls SYNCHRONOUSLY with ZERO awaits before host.call('mergeToBase') (R16-02).
          const freshBridge = handoffCore.threadBridge.view(input.threadId);
          const freshTask = freshBridge.taskId ? findTaskById(freshBridge.taskId) : undefined;
          if (!freshTask || freshTask.id !== handoffTask.id) {
            return rejectMerge(
              'Задача Handoff изменилась или больше не активна в этом чате. Обновите карточку.',
              authoritativeSource,
              authoritativeBase,
              'handoff_missing',
            );
          }
          const freshBinding = getProjectBinding(freshTask.projectId);
          if (
            !freshBinding ||
            freshBinding.projectId !== initialBinding.projectId ||
            freshBinding.hostId !== initialHostId ||
            normalizeWorkspaceDir(freshBinding.rootPath, handoffCaseInsensitive) !== normalizeWorkspaceDir(initialBindingRoot, handoffCaseInsensitive) ||
            (freshTask.worktreePath ?? null) !== initialWorktreePath ||
            (freshTask.branchName?.trim() ?? '') !== authoritativeSource ||
            (freshTask.planPath?.trim() ?? '') !== handoffPlanPath ||
            (freshBridge.hostId && freshBridge.hostId !== initialHostId) ||
            (freshBridge.rootPath && !matchesInitialCheckout(initialHostId, freshBridge.rootPath))
          ) {
            return rejectMerge(
              'Привязка задачи или рабочая копия Handoff изменились во время проверки. Обновите карточку и повторите слияние.',
              authoritativeSource,
              authoritativeBase,
              'handoff_checkout_changed',
            );
          }

          const commitBlocked =
            freshTask.autoQueueCommitStatus === 'pending' ||
            freshTask.autoQueueCommitStatus === 'running' ||
            freshTask.autoQueueCommitStatus === 'failed';
          const allowedStatus =
            (freshTask.status === 'verified' || freshTask.status === 'done') && !commitBlocked;
          const activeCall = db
            .prepare(
              `SELECT 1 FROM aifh_runtime_calls
               WHERE task_id = ?
                 AND state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending', 'uncertain')
               LIMIT 1`,
            )
            .get(freshTask.id);
          const activeRecovery = db
            .prepare(
              `SELECT 1 FROM aifh_recovery_fixes
               WHERE task_id = ?
                 AND state IN ('running', 'stopping')
               LIMIT 1`,
            )
            .get(freshTask.id);
          const otherActiveOnAnyTarget = checkedRoots.some(r =>
            hasActiveHandoffRunOnCheckout(db, initialHostId, r, freshTask.id),
          );
          if (
            freshBridge.mode === 'stopping' ||
            freshBridge.mode === 'stopped' ||
            freshBridge.mode === 'off' ||
            !allowedStatus ||
            activeCall ||
            activeRecovery ||
            otherActiveOnAnyTarget
          ) {
            return rejectMerge(
              'Слияние доступно только после завершения цикла Handoff без активных шагов и коммита в исходной и базовой рабочих копиях.',
              authoritativeSource,
              authoritativeBase,
              'handoff_active',
            );
          }

          bb.log.info(`[FIX] aif-chat: mergeToBase executing thread=${input.threadId} source=${authoritativeSource} base=${authoritativeBase}`);
          const result = await host.call(
            'mergeToBase',
            cleanRpcObject({
              root: initialRoot,
              sourceBranch: authoritativeSource,
              baseBranch: authoritativeBase,
              push: false,
              expectedBaseWorktreePath: inspected.targets.baseWorktreePath,
              ...(inspected.targets.sourceSha ? { expectedSourceSha: inspected.targets.sourceSha } : {}),
            }),
            { hostId: initialHostId },
          );
          if (result.ok) {
            for (const r of uniqueRoots([...checkedRoots, environment.path], handoffCaseInsensitive)) {
              invalidateRoot(initialHostId, r);
            }
            bb.rpc.experimental_invalidate([
              threadTag(input.threadId),
              ...(target.projectId ? [projectTag(target.projectId)] : []),
              'handoff-sidebar',
            ]);
          }
          return cleanRpcObject(result);
        });
      }

      // Non-Handoff path: ALWAYS use the thread's current environment (never a stale stopped bridgeView.rootPath).
      const effectiveRoot = environment.path;
      const effectiveHostId = environment.hostId;
      // Always resolve the server-authoritative selection (never allow client input.target to swap plans).
      const current = await status(
        { threadId: input.threadId, target: '', phase: input.phase ?? 'unknown' },
        false,
        true,
      );
      const authoritativeSource = current.worktree.branch?.trim() ?? '';
      const authoritativeBase = current.worktree.baseBranch?.trim() ?? '';

      if (!input.fingerprint) {
        return rejectMerge(
          'Отсутствует отпечаток карточки. Обновите состояние и повторите слияние.',
          authoritativeSource,
          authoritativeBase,
          'missing_fingerprint',
        );
      }
      if (input.target !== undefined && input.target !== (current.target?.path ?? '')) {
        return rejectMerge(
          'Выбранный план в карточке устарел. Обновите состояние и повторите слияние.',
          authoritativeSource,
          authoritativeBase,
          'stale_target',
        );
      }
      if (current.fingerprint !== input.fingerprint) {
        return rejectMerge(
          'Карточка устарела. Проверьте обновлённую задачу и повторите слияние.',
          authoritativeSource,
          authoritativeBase,
          'stale_fingerprint',
        );
      }
      // Never trust client-supplied `phase: 'done'` without a selected completed plan.
      if (!current.target) {
        return rejectMerge(
          'Для слияния выберите завершённый план в карточке.',
          authoritativeSource,
          authoritativeBase,
          'no_selected_plan',
        );
      }
      const selectedTargetPath = current.target.path;
      const planTasks = current.target.tasks;
      if (planTasks.length === 0 || !planTasks.every(t => t.done)) {
        return rejectMerge(
          'План ещё не завершён. Завершите все задачи выбранного плана перед слиянием.',
          authoritativeSource,
          authoritativeBase,
          'plan_incomplete',
        );
      }
      if (!authoritativeBase) {
        return rejectMerge(
          'Не удалось определить целевую базовую ветку репозитория. Настройте base_branch перед слиянием.',
          authoritativeSource,
          '',
          'base_branch_unavailable',
        );
      }
      if (hasActiveHandoffRunOnCheckout(db, effectiveHostId, effectiveRoot)) {
        return rejectMerge(
          'Нельзя сливать ветку во время активного цикла Handoff в этой рабочей копии.',
          authoritativeSource,
          authoritativeBase,
          'active_handoff_checkout',
        );
      }
      if (current.pendingConfirmation === null) {
        return rejectMerge(
          'Не удалось проверить ожидание подтверждения. Обновите карточку.',
          authoritativeSource,
          authoritativeBase,
          'confirmation_unknown',
        );
      }
      if (current.pendingConfirmation) {
        return rejectMerge(
          'Сначала ответьте на запрос подтверждения в чате.',
          authoritativeSource,
          authoritativeBase,
          'pending_confirmation',
        );
      }
      if (current.pendingQuestions === null) {
        return rejectMerge(
          'Не удалось проверить открытые вопросы. Обновите карточку и повторите слияние.',
          authoritativeSource,
          authoritativeBase,
          'questions_unknown',
        );
      }
      if (current.pendingQuestions > 0) {
        return rejectMerge(
          'Сначала ответьте на открытые вопросы текущего workflow.',
          authoritativeSource,
          authoritativeBase,
          'pending_questions',
        );
      }
      const historyState =
        current.candidates.length > 0 && environment.id
          ? histories.get(chatHistoryKey(input.threadId, environment.id, environment.hostId, current))
          : undefined;
      if (current.candidates.length > 0 && environment.id && (!historyState || historyState.error)) {
        return rejectMerge(
          'Не удалось проверить историю gate-проверок. Обновите карточку и повторите слияние.',
          authoritativeSource,
          authoritativeBase,
          'check_history_unavailable',
        );
      }
      const hasBlockingSnapshotCheck = current.checks.some(
        c => c.chat?.result.blocking || c.state === 'fail' || c.chat?.result.status === 'fail',
      );
      if (hasBlockingSnapshotCheck) {
        return rejectMerge(
          'Последняя проверка содержит блокирующие проблемы (FAIL). Сначала исправьте их.',
          authoritativeSource,
          authoritativeBase,
          'blocking_check',
        );
      }
      // Check raw chat gate history for the selected target regardless of snapshot.checks rows (e.g. `basic` plans).
      if (historyState && hasBlockingGateForTarget(historyState.records, current.target.path)) {
        return rejectMerge(
          'Последняя проверка выбранного плана в истории завершилась с ошибкой (FAIL). Сначала исправьте замечания.',
          authoritativeSource,
          authoritativeBase,
          'blocking_history_gate',
        );
      }
      // Capture pre-output sequence boundary BEFORE reading threads.output so an observed FAIL
      // never overtakes a real PASS #11 arriving during persistence (R18-07).
      const aifPreOutputRecords = [
        ...(historyState?.records ?? []),
        ...(readSqliteChatChecksSync(input.threadId, effectiveHostId, [current.root]) ?? []),
      ];
      const aifPreOutputMaxSeq = Math.max(0, ...aifPreOutputRecords.map(rec => rec.seq));
      let latestOutputText = '';
      try {
        latestOutputText = (await bb.sdk.threads.output({ threadId: input.threadId })).output ?? '';
      } catch {
        return rejectMerge(
          'Не удалось прочитать последний ответ чата для проверки gate. Повторите позже.',
          authoritativeSource,
          authoritativeBase,
          'output_unavailable',
        );
      }
      const reply = analyzeReply(latestOutputText);
      if (reply.error || blockedByGate('aif-commit', reply.gate, reply.warning)) {
        // Durably persist an observed FAIL from the FIRST threads.output directly into SQLite (no KV dependency — R17-01 / R18-04..07).
        if (reply.gate && (reply.gate.blocking || reply.gate.status === 'fail') && current.candidates.length > 0) {
          await persistObservedBlockingGate({
            threadId: input.threadId,
            hostId: effectiveHostId,
            root: current.root,
            candidates: current.candidates,
            preOutputEvents: historyState?.events ?? [],
            preOutputRecords: aifPreOutputRecords,
            preOutputMaxSeq: aifPreOutputMaxSeq,
            observedGate: reply.gate,
            allowSingleCandidateFallback: current.candidates.length === 1,
          });
        }
        return rejectMerge(
          'Последний gate содержит блокирующие проблемы или некорректен. Сначала разберите его результат.',
          authoritativeSource,
          authoritativeBase,
          'blocking_gate',
        );
      }
      const aifCaseInsensitive = await resolveHostCaseInsensitive(effectiveHostId);
      const { thread, environment: liveEnv } = await context(input.threadId);
      if (
        liveEnv.hostId !== effectiveHostId ||
        normalizeWorkspaceDir(liveEnv.path!, aifCaseInsensitive) !==
          normalizeWorkspaceDir(effectiveRoot, aifCaseInsensitive)
      ) {
        return rejectMerge(
          'Рабочая папка чата изменилась во время проверки. Обновите карточку и повторите слияние.',
          authoritativeSource,
          authoritativeBase,
          'checkout_changed',
        );
      }
      if (
        !['idle', 'error'].includes(thread.status) ||
        thread.queuedMessageCount > 0 ||
        thread.activeBackgroundAgentCount > 0
      ) {
        return rejectMerge(
          'В чате выполняется или уже ожидает работа. Дождитесь завершения перед слиянием.',
          authoritativeSource,
          authoritativeBase,
          'thread_busy',
        );
      }
      const findLiveManualWorkerConflict = async (
        checkHostId: string,
        roots: readonly string[],
        caseInsensitive?: boolean,
      ): Promise<{ code: string; message: string } | null> => {
        const activeChildren = await listActiveChildWorkers(input.threadId);
        if (activeChildren.length > 0) {
          return {
            code: 'active_child_worker',
            message: `В этом чате ещё работает дочерний агент (${activeChildren[0]!.title}). Дождитесь завершения перед слиянием.`,
          };
        }
        const rootKeys = [...new Set(roots.filter(Boolean).map(r => normalizeWorkspaceDir(r, caseInsensitive)))];
        for (const rk of rootKeys) {
          const rows = listActivePlanWorkersOnCheckout(db, checkHostId, rk);
          for (const row of rows) {
            let isLive = false;
            try {
              const live = await bb.sdk.threads.get({ threadId: row.worker_thread_id });
              isLive =
                !isThreadArchived(live) &&
                (ACTIVE_CHILD_THREAD_STATUSES.has(live.status) ||
                  !['idle', 'error'].includes(live.status) ||
                  (live.queuedMessageCount ?? 0) > 0 ||
                  (live.activeBackgroundAgentCount ?? 0) > 0);
            } catch {
              isLive = false;
            }
            if (!isLive) {
              try {
                db.prepare('DELETE FROM aif_active_plan_workers WHERE worker_thread_id = ?').run(row.worker_thread_id);
              } catch {}
              continue;
            }
            return {
              code: 'active_plan_worker',
              message: `В рабочей копии ещё выполняется работа по плану (${row.worker_title || row.worker_thread_id}). Дождитесь завершения перед слиянием.`,
            };
          }
        }
        return null;
      };
      if (!authoritativeSource || authoritativeSource === authoritativeBase) {
        return rejectMerge(
          `Ветка уже находится на ${authoritativeBase} или не определена.`,
          authoritativeSource,
          authoritativeBase,
          'no_source_branch',
        );
      }
      if (
        (input.sourceBranch && input.sourceBranch.trim() !== authoritativeSource) ||
        (input.baseBranch && input.baseBranch.trim() !== authoritativeBase)
      ) {
        return rejectMerge(
          'Ветки в карточке устарели. Обновите состояние и повторите слияние.',
          authoritativeSource,
          authoritativeBase,
          'stale_branch',
        );
      }
      const preInspectWorkerConflict = await findLiveManualWorkerConflict(
        effectiveHostId,
        [effectiveRoot, current.root],
        aifCaseInsensitive,
      );
      if (preInspectWorkerConflict) {
        return rejectMerge(
          preInspectWorkerConflict.message,
          authoritativeSource,
          authoritativeBase,
          preInspectWorkerConflict.code,
        );
      }

      const inspected = await inspectTargets(effectiveHostId, effectiveRoot, authoritativeSource, authoritativeBase);
      if (!inspected.ok) return inspected.rejection;
      const checkedRoots = uniqueRoots([
        effectiveRoot,
        inspected.targets.rootTop,
        inspected.targets.baseWorktreePath,
      ], aifCaseInsensitive);
      const baseAnchor = inspected.targets.baseWorktreePath ?? inspected.targets.rootTop ?? effectiveRoot;
      const lockKeys = buildMergeLockKeys(effectiveHostId, checkedRoots, baseAnchor, authoritativeBase, aifCaseInsensitive);

      return await serialMany(lockKeys, async () => {
        // Re-verify live thread environment and idle status AFTER acquiring ALL locks so moving the thread during inspectMergeTargets cannot slip through.
        const { thread: lockedThread, environment: lockedEnv } = await context(input.threadId);
        if (
          lockedEnv.hostId !== effectiveHostId ||
          normalizeWorkspaceDir(lockedEnv.path!, aifCaseInsensitive) !==
            normalizeWorkspaceDir(effectiveRoot, aifCaseInsensitive)
        ) {
          return rejectMerge(
            'Рабочая папка чата изменилась во время проверки. Обновите карточку и повторите слияние.',
            authoritativeSource,
            authoritativeBase,
            'checkout_changed',
          );
        }
        if (
          !['idle', 'error'].includes(lockedThread.status) ||
          lockedThread.queuedMessageCount > 0 ||
          lockedThread.activeBackgroundAgentCount > 0
        ) {
          // R22-01: Persist any newly arrived FAIL gate before rejecting on busy/queued status.
          if (current.candidates.length > 0 && lockedEnv.id) {
            await chatChecks(input.threadId, lockedEnv.id, effectiveHostId, current, true).catch(() => undefined);
          }
          return rejectMerge(
            'В чате выполняется или уже ожидает работа. Дождитесь завершения перед слиянием.',
            authoritativeSource,
            authoritativeBase,
            'thread_busy',
          );
        }
        const lockedWorkerConflict = await findLiveManualWorkerConflict(
          effectiveHostId,
          checkedRoots,
          aifCaseInsensitive,
        );
        if (lockedWorkerConflict) {
          if (current.candidates.length > 0 && lockedEnv.id) {
            await chatChecks(input.threadId, lockedEnv.id, effectiveHostId, current, true).catch(() => undefined);
          }
          return rejectMerge(
            lockedWorkerConflict.message,
            authoritativeSource,
            authoritativeBase,
            lockedWorkerConflict.code,
          );
        }
        // Re-verify live baseBranch, sourceBranch, verified inputs/fingerprint, and completed plan state INSIDE all locks
        // so concurrent commits, branch switches, or `setAifProjectConfig` while waiting on locks cannot bypass verification.
        let lockedSnap: Snapshot;
        try {
          const pluginCfg = await settings.get();
          const collectRuntime = resolveCollectRuntime(pluginCfg, lockedThread.providerId ?? current.runtime);
          const providerSkills = await resolveCollectProviderSkills(
            pluginCfg,
            collectRuntime,
            lockedThread.projectId,
            lockedEnv.id,
          );
          lockedSnap = await host.call(
            'collect',
            {
              root: effectiveRoot,
              target: selectedTargetPath,
              phase: 'unknown',
              runtime: collectRuntime,
              sourceRepo: pluginCfg.sourceRepo,
              ...(providerSkills && { providerSkills }),
              checkUpdates: false,
              upstreamRepo: pluginCfg.upstreamRepo,
              upstreamRef: pluginCfg.upstreamRef,
            },
            { hostId: effectiveHostId },
          );
        } catch {
          return rejectMerge(
            'Не удалось повторно проверить состояние репозитория перед слиянием. Повторите позже.',
            authoritativeSource,
            authoritativeBase,
            'collect_unavailable',
          );
        }
        const lockedSource = lockedSnap.worktree.branch?.trim() ?? '';
        const lockedBase = lockedSnap.worktree.baseBranch?.trim() ?? '';
        if (lockedSource !== authoritativeSource || lockedBase !== authoritativeBase) {
          return rejectMerge(
            `Ветки репозитория изменились во время проверки (${authoritativeSource} → ${authoritativeBase}). Обновите карточку и повторите слияние.`,
            lockedSource || authoritativeSource,
            lockedBase || authoritativeBase,
            'stale_branch',
          );
        }
        let lockedFp = lockedSnap.fingerprint;
        if (lockedSnap.phase !== current.phase) {
          lockedFp = createHash('sha256').update(JSON.stringify([lockedFp, current.phase])).digest('hex');
        }
        if (current.sessionBrief) {
          lockedFp = createHash('sha256').update(JSON.stringify([lockedFp, current.sessionBrief])).digest('hex');
        }
        if (current.rulesSync) {
          lockedFp = createHash('sha256').update(JSON.stringify([lockedFp, current.rulesSync])).digest('hex');
        }
        if (current.chatPlan) {
          lockedFp = createHash('sha256').update(JSON.stringify([lockedFp, current.chatPlan])).digest('hex');
        }
        const lockedHeadSha = lockedSnap.worktree.headSha ?? null;
        const expectedHeadSha = current.worktree.headSha ?? null;
        const inspectedSourceSha = inspected.targets.sourceSha ?? null;
        if (
          lockedFp !== current.fingerprint ||
          lockedSnap.inputsFingerprint !== current.inputsFingerprint ||
          lockedSnap.worktree.aheadOfBase !== current.worktree.aheadOfBase ||
          lockedSnap.worktree.hasTrackedUncommitted === true ||
          (expectedHeadSha && lockedHeadSha !== expectedHeadSha) ||
          (expectedHeadSha && inspectedSourceSha && inspectedSourceSha.toLowerCase() !== expectedHeadSha.toLowerCase()) ||
          (lockedHeadSha && inspectedSourceSha && inspectedSourceSha.toLowerCase() !== lockedHeadSha.toLowerCase())
        ) {
          return rejectMerge(
            'Содержимое ветки или проверенные входные данные изменились во время проверки. Обновите карточку и повторите слияние.',
            authoritativeSource,
            authoritativeBase,
            'stale_fingerprint',
          );
        }
        if (
          !lockedSnap.target ||
          lockedSnap.target.path !== selectedTargetPath ||
          lockedSnap.target.tasks.length === 0 ||
          !lockedSnap.target.tasks.every(t => t.done)
        ) {
          return rejectMerge(
            'Состояние плана изменилось во время проверки. Обновите карточку и повторите слияние.',
            authoritativeSource,
            authoritativeBase,
            'plan_incomplete',
          );
        }
        // Re-verify live gate checks, chat gate history, and latest reply INSIDE the lock so a late FAIL gate
        // arriving during inspectMergeTargets or lock wait blocks the merge.
        const hasBlockingRecordForTarget = (records: readonly ChatCheck[]): boolean =>
          hasBlockingGateForTarget(records, selectedTargetPath);
        let lockedHistoryRecords: ChatCheck[] = [];
        let lockedHistoryEvents: HistoryRow[] = [];
        if (lockedSnap.candidates.length > 0 && lockedEnv.id) {
          await chatChecks(input.threadId, lockedEnv.id, effectiveHostId, lockedSnap, true);
          const lockedHistory = histories.get(chatHistoryKey(input.threadId, lockedEnv.id, effectiveHostId, lockedSnap));
          if (!lockedHistory || lockedHistory.error) {
            return rejectMerge(
              'Не удалось повторно проверить историю gate-проверок перед слиянием. Обновите карточку.',
              authoritativeSource,
              authoritativeBase,
              'check_history_unavailable',
            );
          }
          lockedHistoryRecords = lockedHistory.records;
          lockedHistoryEvents = lockedHistory.events ?? [];
          if (hasBlockingRecordForTarget(lockedHistoryRecords)) {
            return rejectMerge(
              'Новая проверка выбранного плана завершилась с ошибкой (FAIL). Сначала исправьте замечания.',
              authoritativeSource,
              authoritativeBase,
              'blocking_history_gate',
            );
          }
        }
        if (lockedSnap.checks.some(c => c.chat?.result.blocking || c.state === 'fail' || c.chat?.result.status === 'fail')) {
          return rejectMerge(
            'Последняя проверка содержит блокирующие проблемы (FAIL). Сначала исправьте их.',
            authoritativeSource,
            authoritativeBase,
            'blocking_check',
          );
        }
        // Capture pre-output sequence boundary BEFORE reading threads.output inside the lock (R18-07).
        const lockedPreOutputRecords = [
          ...lockedHistoryRecords,
          ...(readSqliteChatChecksSync(input.threadId, effectiveHostId, [lockedSnap.root]) ?? []),
        ];
        const lockedPreOutputMaxSeq = Math.max(0, ...lockedPreOutputRecords.map(rec => rec.seq));
        let lockedOutputText = '';
        try {
          lockedOutputText = (await bb.sdk.threads.output({ threadId: input.threadId })).output ?? '';
        } catch {
          return rejectMerge(
            'Не удалось повторно прочитать последний ответ чата для проверки gate. Повторите позже.',
            authoritativeSource,
            authoritativeBase,
            'output_unavailable',
          );
        }
        const syncAndReadAifFinalChecks = async (
          eventsBatch: HistoryRow[],
        ): Promise<ChatCheck[] | null> => {
          if (lockedSnap.candidates.length === 0) return [];
          const parsedChecks = readChatChecks(eventsBatch, lockedSnap.candidates, {
            activeRoot: lockedSnap.root,
            caseInsensitive: aifCaseInsensitive,
          });
          const finalCheckoutKey = chatCheckoutStorageKey(
            input.threadId,
            effectiveHostId,
            lockedSnap.root,
            aifCaseInsensitive,
          );
          return serial(`history:${finalCheckoutKey}`, async () => {
            const freshSaved = await readAllSavedChatChecks(
              input.threadId,
              effectiveHostId,
              [lockedSnap.root],
              [lockedEnv.id],
            );
            if (freshSaved === null) return null;
            const merged = mergeChatCheckRecords([...freshSaved, ...lockedHistoryRecords, ...parsedChecks]);
            if (merged.length > 0) {
              return persistChatCheckHistory(
                input.threadId,
                lockedEnv.id,
                effectiveHostId,
                lockedSnap.root,
                merged,
              );
            }
            return merged;
          });
        };
        const lockedReply = analyzeReply(lockedOutputText);
        if (lockedReply.error || blockedByGate('aif-commit', lockedReply.gate, lockedReply.warning)) {
          // Durably persist an observed FAIL from threads.output directly into SQLite (no KV dependency — R16-03 / R18-04..07).
          if (lockedReply.gate && (lockedReply.gate.blocking || lockedReply.gate.status === 'fail')) {
            await persistObservedBlockingGate({
              threadId: input.threadId,
              hostId: effectiveHostId,
              root: lockedSnap.root,
              candidates: lockedSnap.candidates,
              preOutputEvents: lockedHistoryEvents,
              preOutputRecords: lockedPreOutputRecords,
              preOutputMaxSeq: lockedPreOutputMaxSeq,
              observedGate: lockedReply.gate,
              allowSingleCandidateFallback: lockedSnap.candidates.length === 1,
            });
          }
          return rejectMerge(
            'Новый gate содержит блокирующие проблемы или некорректен. Сначала разберите его результат.',
            authoritativeSource,
            authoritativeBase,
            'blocking_gate',
          );
        }
        // Re-verify open questions, confirmation requests, AND any late gate results from the SAME final event batch.
        let lockedQuestionsCount: number;
        try {
          lockedQuestionsCount = (await bb.sdk.threads.interactions.list({ threadId: input.threadId })).length;
        } catch {
          return rejectMerge(
            'Не удалось повторно проверить открытые вопросы перед слиянием. Обновите карточку.',
            authoritativeSource,
            authoritativeBase,
            'questions_unknown',
          );
        }
        if (lockedQuestionsCount > 0) {
          return rejectMerge(
            'Появились новые открытые вопросы текущего workflow. Сначала ответьте на них.',
            authoritativeSource,
            authoritativeBase,
            'pending_questions',
          );
        }
        let finalEventRows: HistoryRow[];
        try {
          // Read across up to 6 pages (600 events) identically to chatChecks so a preceding
          // `client/turn/requested` plan path beyond event #100 is never lost on the page boundary.
          finalEventRows = await readThreadCheckEvents(input.threadId);
        } catch {
          return rejectMerge(
            'Не удалось повторно проверить ожидание подтверждения перед слиянием. Обновите карточку.',
            authoritativeSource,
            authoritativeBase,
            'confirmation_unknown',
          );
        }
        if (lockedSnap.candidates.length > 0) {
          let authoritativeFinalChecks: ChatCheck[] | null;
          try {
            authoritativeFinalChecks = await syncAndReadAifFinalChecks(finalEventRows);
          } catch {
            return rejectMerge(
              'Не удалось повторно проверить сохранённую историю gate-проверок перед слиянием. Обновите карточку.',
              authoritativeSource,
              authoritativeBase,
              'check_history_unavailable',
            );
          }
          if (authoritativeFinalChecks === null) {
            return rejectMerge(
              'Сохранённая история gate-проверок повреждена. Обновите карточку и повторите проверку.',
              authoritativeSource,
              authoritativeBase,
              'check_history_unavailable',
            );
          }
          if (pendingConfirmation(finalEventRows)) {
            return rejectMerge(
              'Появился новый запрос подтверждения в чате. Сначала ответьте на него.',
              authoritativeSource,
              authoritativeBase,
              'pending_confirmation',
            );
          }
          if (hasBlockingRecordForTarget(authoritativeFinalChecks)) {
            return rejectMerge(
              'Новая проверка выбранного плана завершилась с ошибкой (FAIL). Сначала исправьте замечания.',
              authoritativeSource,
              authoritativeBase,
              'blocking_history_gate',
            );
          }
        } else if (pendingConfirmation(finalEventRows)) {
          return rejectMerge(
            'Появился новый запрос подтверждения в чате. Сначала ответьте на него.',
            authoritativeSource,
            authoritativeBase,
            'pending_confirmation',
          );
        }
        // Re-verify live environment and idle status AFTER all final async reads inside the lock.
        const { thread: finalThread, environment: finalEnv } = await context(input.threadId);
        if (
          finalEnv.hostId !== effectiveHostId ||
          normalizeWorkspaceDir(finalEnv.path!, aifCaseInsensitive) !== normalizeWorkspaceDir(effectiveRoot, aifCaseInsensitive)
        ) {
          return rejectMerge(
            'Рабочая папка чата изменилась во время последней проверки. Обновите карточку и повторите слияние.',
            authoritativeSource,
            authoritativeBase,
            'checkout_changed',
          );
        }
        if (
          !['idle', 'error'].includes(finalThread.status) ||
          finalThread.queuedMessageCount > 0 ||
          finalThread.activeBackgroundAgentCount > 0
        ) {
          return rejectMerge(
            'В чате выполняется или уже ожидает работа. Дождитесь завершения перед слиянием.',
            authoritativeSource,
            authoritativeBase,
            'thread_busy',
          );
        }
        const preTailWorkerConflict = await findLiveManualWorkerConflict(
          effectiveHostId,
          checkedRoots,
          aifCaseInsensitive,
        );
        if (preTailWorkerConflict) {
          return rejectMerge(
            preTailWorkerConflict.message,
            authoritativeSource,
            authoritativeBase,
            preTailWorkerConflict.code,
          );
        }
        // Capture threadMergeEpochs BEFORE the final readThreadCheckEvents call (R18-01),
        // run sequential 2-pass cross-check verification (R18-02), and finish with a 100% SYNCHRONOUS barrier!
        const preFinalAifEpoch = threadMergeEpochs.get(input.threadId) ?? 0;
        if (lockedSnap.candidates.length > 0) {
          let preExecAifChecks: ChatCheck[] | null;
          let preExecEvents: HistoryRow[];
          try {
            preExecEvents = await readThreadCheckEvents(input.threadId);
            preExecAifChecks = await syncAndReadAifFinalChecks(preExecEvents);
          } catch {
            return rejectMerge(
              'Не удалось повторно проверить историю gate-проверок перед слиянием. Обновите карточку.',
              authoritativeSource,
              authoritativeBase,
              'check_history_unavailable',
            );
          }
          if (preExecAifChecks === null) {
            return rejectMerge(
              'Сохранённая история gate-проверок повреждена. Обновите карточку и повторите проверку.',
              authoritativeSource,
              authoritativeBase,
              'check_history_unavailable',
            );
          }
          if (pendingConfirmation(preExecEvents)) {
            return rejectMerge(
              'Появился новый запрос подтверждения в чате. Сначала ответьте на него.',
              authoritativeSource,
              authoritativeBase,
              'pending_confirmation',
            );
          }
          if (hasBlockingRecordForTarget(preExecAifChecks)) {
            return rejectMerge(
              'Во время подготовки появилась новая блокирующая проверка выбранного плана (FAIL). Сначала исправьте замечания.',
              authoritativeSource,
              authoritativeBase,
              'blocking_history_gate',
            );
          }
        }
        const preFinalAifHistoryEpoch = gateHistoryWriteEpochs.get(input.threadId) ?? 0;
        const aifTailRejection = await verifyFinalMergeTail({
          threadId: input.threadId,
          hostId: effectiveHostId,
          expectedEnvId: lockedEnv.id,
          roots: [lockedSnap.root],
          persistRoot: lockedSnap.root,
          extraEnvIds: [lockedEnv.id],
          candidates: lockedSnap.candidates,
          hasPlanChecks: lockedSnap.candidates.length > 0,
          hasBlocking: hasBlockingRecordForTarget,
          matchesCheckout: (hId, envPath) =>
            hId === effectiveHostId &&
            Boolean(envPath) &&
            normalizeWorkspaceDir(envPath!, aifCaseInsensitive) === normalizeWorkspaceDir(effectiveRoot, aifCaseInsensitive),
          checkoutChangedReason: 'checkout_changed',
          checkoutChangedMessage:
            'Рабочая папка чата изменилась во время последней проверки. Обновите карточку и повторите слияние.',
          sourceBranch: authoritativeSource,
          baseBranch: authoritativeBase,
        });
        if (aifTailRejection) return aifTailRejection;
        // 100% SYNCHRONOUS BARRIER — ZERO awaits between here and host.call('mergeToBase') (R16-01 / R18-01 / R18-02).
        if (
          (threadMergeEpochs.get(input.threadId) ?? 0) !== preFinalAifEpoch ||
          (gateHistoryWriteEpochs.get(input.threadId) ?? 0) !== preFinalAifHistoryEpoch
        ) {
          return rejectMerge(
            'Состояние чата изменилось во время последней проверки. Обновите карточку и повторите слияние.',
            authoritativeSource,
            authoritativeBase,
            'thread_busy',
          );
        }
        if (lockedSnap.candidates.length > 0) {
          const syncSqlChecks = readSqliteChatChecksSync(input.threadId, effectiveHostId, [lockedSnap.root]);
          if (syncSqlChecks === null || hasBlockingRecordForTarget(syncSqlChecks)) {
            return rejectMerge(
              'Во время подготовки появилась новая блокирующая проверка выбранного плана (FAIL). Сначала исправьте замечания.',
              authoritativeSource,
              authoritativeBase,
              'blocking_history_gate',
            );
          }
        }

        const postCheckBridge = handoffCore.threadBridge.view(input.threadId);
        const postCheckBridgeActive =
          postCheckBridge.mode === 'grilling' ||
          postCheckBridge.mode === 'active' ||
          postCheckBridge.mode === 'stopping' ||
          (postCheckBridge.mode !== 'off' &&
            postCheckBridge.mode !== 'stopped' &&
            Boolean(postCheckBridge.taskId));
        if (
          postCheckBridgeActive ||
          checkedRoots.some(r => hasActiveHandoffRunOnCheckout(db, effectiveHostId, r))
        ) {
          return rejectMerge(
            'Во время проверки запустился цикл Handoff в исходной или базовой рабочей копии. Дождитесь его завершения.',
            authoritativeSource,
            authoritativeBase,
            'handoff_started_race',
          );
        }
        const hasSyncActivePlanWorker = checkedRoots.some(r =>
          listActivePlanWorkersOnCheckout(
            db,
            effectiveHostId,
            normalizeWorkspaceDir(r, aifCaseInsensitive),
          ).length > 0,
        );
        if (hasSyncActivePlanWorker) {
          return rejectMerge(
            'Во время проверки запустился исполнитель плана в исходной или базовой рабочей копии. Дождитесь его завершения.',
            authoritativeSource,
            authoritativeBase,
            'active_plan_worker',
          );
        }

        const expectedSourceSha = lockedHeadSha ?? expectedHeadSha ?? inspectedSourceSha ?? undefined;
        bb.log.info(`[FIX] aif-chat: mergeToBase executing thread=${input.threadId} source=${authoritativeSource} base=${authoritativeBase}`);
        const result = await host.call(
          'mergeToBase',
          cleanRpcObject({
            root: effectiveRoot,
            sourceBranch: authoritativeSource,
            baseBranch: authoritativeBase,
            push: false,
            expectedBaseWorktreePath: inspected.targets.baseWorktreePath,
            ...(expectedSourceSha ? { expectedSourceSha } : {}),
          }),
          { hostId: effectiveHostId },
        );
        if (result.ok) {
          for (const r of uniqueRoots([...checkedRoots, environment.path], aifCaseInsensitive)) {
            invalidateRoot(effectiveHostId, r);
          }
          bb.rpc.experimental_invalidate([
            threadTag(input.threadId),
            ...(target.projectId ? [projectTag(target.projectId)] : []),
            'handoff-sidebar',
          ]);
        }
        return cleanRpcObject(result);
      });
      } finally {
        releaseActiveMergeThread(input.threadId);
      }
    },
    handoffStatus: async ({ threadId }) => {
      retryPendingRecoverySpillCleanup();
      return cleanRpcObject(await getHandoffStatusView(threadId));
    },
    handoffOriginLink: async ({ threadId }) => {
      const row = getLatestLinkedHandoffRowForOrigin(db, threadId);
      if (!row) return null;
      await handoffCore.threadBridge.refresh(row.handoff_thread_id).catch(() => undefined);
      const handoffBridgeView = handoffCore.threadBridge.view(row.handoff_thread_id);
      const taskForPlan = findTaskById(row.task_id);
      const livePlanText = await readLivePlanTextForTask(taskForPlan, handoffBridgeView.rootPath, handoffBridgeView.hostId);
      const view = buildHandoffLinkedRunView(db, row, handoffBridgeView, livePlanText);
      return view ? cleanRpcObject(view) : null;
    },
    sidebarThreadStatuses: async input => {
      const result = buildSidebarThreadStatuses(db, handoffCore.threadBridge, input.threadIds);
      const uniqueCount = Object.keys(result).length;
      let matchedCount = 0;
      for (const badge of Object.values(result)) {
        if (badge !== null) matchedCount += 1;
      }
      if (matchedCount > 0) {
        writeHandoffLog('debug', '[handoff:rpc]', 'Resolved sidebar thread statuses', {
          requested: uniqueCount,
          matched: matchedCount,
        });
      }
      return cleanRpcObject(result);
    },
    handoffImportSummary: input => serial(`handoff-import:${input.threadId}`, async () => {
      const row = getHandoffThreadLink(db, input.handoffThreadId);
      if (!row || row.origin_thread_id !== input.threadId) {
        throw new Error('Связь между этим чатом и указанным тредом Handoff не найдена.');
      }
      await handoffCore.threadBridge.refresh(row.handoff_thread_id).catch(() => undefined);
      const handoffBridgeView = handoffCore.threadBridge.view(row.handoff_thread_id);
      const linkView = buildHandoffLinkedRunView(db, row, handoffBridgeView);
      if (!linkView) {
        throw new Error('Задача Handoff не найдена.');
      }
      const { visible, agentNote } = buildImportedSummaryMessage(linkView);
      await bb.sdk.threads.send({
        threadId: input.threadId,
        mode: 'queue-if-active',
        input: [
          { type: 'text', text: visible, mentions: [] },
          { type: 'text', text: agentNote, mentions: [], visibility: 'agent-only' },
        ],
      });
      const importedAt = markHandoffLinkImported(db, row.handoff_thread_id, linkView.updatedAt);
      bb.rpc.experimental_invalidate([threadTag(input.threadId), threadTag(row.handoff_thread_id)]);
      return { ok: true as const, sent: true, importedAt };
    }),
    handoffTaskEvent: input => serial(`handoff-task:${input.threadId}`, async () => {
      const task = findTaskById(input.taskId);
      if (!task) throw new Error('Задача Handoff не найдена.');
      const parentThreadId = handoffCore.threadBridge.getParentThreadId(task.id);
      if (parentThreadId !== input.threadId) {
        throw new Error('Задача не принадлежит текущему треду.');
      }
      const currentRevision = readTaskRevision(db, task);
      if (currentRevision !== input.revision) {
        throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
      }
      const trimmedComment = input.comment?.trim() ?? '';
      if (input.event === 'fast_fix' && !trimmedComment) {
        throw new Error('Укажите комментарий для быстрой правки плана.');
      }
      if ((input.event === 'request_changes' || input.event === 'request_replanning') && !trimmedComment) {
        throw new Error('Укажите комментарий для возврата задачи.');
      }
      const binding = getProjectBinding(task.projectId);
      const projectRoot = task.worktreePath ?? binding?.rootPath ?? null;
      const initialBridgeGeneration = handoffCore.threadBridge.getBridgeGeneration(input.threadId);
      let expectedRevision = input.revision;
      const matchesTaskCheckout = (hostId: string | null | undefined, envPath: string | null | undefined): boolean => {
        if (!binding?.hostId || !binding.rootPath) return true;
        if (!hostId || !envPath || hostId !== binding.hostId) return false;
        const envKey = canonicalCheckoutKey(envPath);
        return (
          envKey === canonicalCheckoutKey(binding.rootPath) ||
          (task.worktreePath ? envKey === canonicalCheckoutKey(task.worktreePath) : false)
        );
      };
      const assertExecutionEnvironmentMatchesTask = async () => {
        if (!binding?.hostId || !binding.rootPath) return;
        const { environment: liveEnv } = await context(input.threadId);
        if (!matchesTaskCheckout(liveEnv.hostId, liveEnv.path)) {
          throw new Error('Рабочая среда чата не совпадает с рабочей папкой задачи Handoff. Верните чат в исходную папку.');
        }
        const taskCtx = handoffCore.threadBridge.resolveTaskThreadContext(task.id);
        if (!taskCtx) {
          throw new Error('Не удалось определить рабочую среду задачи Handoff.');
        }
        if (!matchesTaskCheckout(taskCtx.hostId, taskCtx.rootPath)) {
          throw new Error('Привязанная рабочая папка задачи Handoff не совпадает со средой исполнения.');
        }
        if (taskCtx.environmentId && taskCtx.environmentId !== liveEnv.id) {
          const targetEnv = await bb.sdk.environments.get({ environmentId: taskCtx.environmentId }).catch(() => null);
          if (!targetEnv?.path || !matchesTaskCheckout(targetEnv.hostId, targetEnv.path)) {
            throw new Error('Среда исполнения задачи Handoff указывает на другую рабочую папку.');
          }
        }
      };
      const assertTaskActiveAndCheckoutFree = (options: { allowBusyCheckout?: boolean; checkRevision?: boolean; checkBridgeGeneration?: boolean } = {}) => {
        const liveTask = findTaskById(task.id);
        if (!liveTask) throw new Error('Задача Handoff не найдена.');
        if (options.checkBridgeGeneration !== false && handoffCore.threadBridge.getBridgeGeneration(input.threadId) !== initialBridgeGeneration) {
          throw new Error('Задача Handoff была остановлена или перезапущена во время операции. Обновите карточку.');
        }
        if (options.checkRevision !== false && readTaskRevision(db, liveTask) !== expectedRevision) {
          throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
        }
        const liveBridgeView = handoffCore.threadBridge.view(input.threadId);
        const liveBridgeRow = db
          .prepare('SELECT state, stop_requested, host_id, root_path FROM aifh_thread_bridge_state WHERE parent_thread_id = ?')
          .get(input.threadId) as { state: string; stop_requested: number; host_id: string; root_path: string } | undefined;
        const liveIntakeRow = db
          .prepare('SELECT state, stop_requested FROM aifh_thread_intake WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
          .get(liveTask.id) as { state: string; stop_requested: number } | undefined;
        if (
          liveBridgeView.mode !== 'active' ||
          liveBridgeView.taskId !== liveTask.id ||
          !liveBridgeRow ||
          liveBridgeRow.state !== 'active' ||
          liveBridgeRow.stop_requested === 1 ||
          liveIntakeRow?.state === 'stopped' ||
          liveIntakeRow?.stop_requested === 1
        ) {
          throw new Error('Задача Handoff уже остановлена или не активна в этом чате. Обновите карточку.');
        }
        if (!matchesTaskCheckout(liveBridgeRow.host_id, liveBridgeRow.root_path)) {
          throw new Error('Рабочая папка чата не совпадает с рабочей папкой задачи Handoff.');
        }
        if (
          liveTask.autoQueueCommitStatus === 'pending' ||
          liveTask.autoQueueCommitStatus === 'running'
        ) {
          throw new Error('Коммит уже создаётся в фоне. Дождитесь завершения или остановите Handoff.');
        }
        const ownActiveRecovery = db
          .prepare("SELECT 1 FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') LIMIT 1")
          .get(liveTask.id);
        if (ownActiveRecovery) {
          throw new Error('Для этой задачи ещё выполняется ремонтный агент. Дождитесь его завершения или отмены.');
        }
        const ownActiveCall = db
          .prepare(
            `SELECT 1 FROM aifh_runtime_calls
             WHERE task_id = ?
               AND state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending', 'uncertain')
             LIMIT 1`,
          )
          .get(liveTask.id);
        if (ownActiveCall) {
          throw new Error('Для этой задачи уже выполняется активный шаг Handoff. Дождитесь завершения или остановите цикл.');
        }
        if (
          !options.allowBusyCheckout &&
          binding?.hostId &&
          binding.rootPath &&
          hasActiveHandoffRunOnCheckout(db, binding.hostId, binding.rootPath, liveTask.id)
        ) {
          throw new Error('На этой рабочей папке уже запущен другой активный цикл Handoff. Дождитесь его завершения или остановите перед запуском этого действия.');
        }
        return liveTask;
      };
      const runWithCheckoutLock = <T>(fn: () => T | Promise<T>): Promise<T> =>
        binding?.hostId && binding.rootPath
          ? serial(aifConfigLockKey(binding.hostId, binding.rootPath), async () => fn())
          : Promise.resolve().then(fn);

      const buildTaskActionContext = (targetTask: NonNullable<ReturnType<typeof findTaskById>>) => {
        const useHumanReviewContext =
          (input.event === 'complete_review' || input.event === 'request_review_changes') &&
          targetTask.status === 'review' &&
          targetTask.manualReviewRequired &&
          targetTask.executionOwner === 'human';
        const actionContext = useHumanReviewContext
          ? {
              participantsModeEnabled: true,
              actor: { kind: 'participant' as const, id: 'owner', displayNameSnapshot: 'Owner' },
              participantRole: 'admin' as const,
              participantActive: true,
            }
          : {
              participantsModeEnabled: false,
              actor: { kind: 'anonymous' as const, id: null, displayNameSnapshot: 'Owner' },
            };
        return { useHumanReviewContext, actionContext };
      };
      const validateTaskEventOnRow = (targetTask: NonNullable<ReturnType<typeof findTaskById>>) => {
        if (input.event === 'resume_paused') {
          if (!targetTask.paused) {
            throw new Error('Задача уже не на паузе.');
          }
          return { useHumanReviewContext: false, actionContext: buildTaskActionContext(targetTask).actionContext };
        }
        if (input.event === 'request_verify_rework') {
          if (targetTask.status !== 'blocked_external' || targetTask.blockedFromStatus !== 'verify') {
            throw new Error('Возврат на доработку кодеру доступен только после остановки на этапе Verify.');
          }
          return { useHumanReviewContext: false, actionContext: buildTaskActionContext(targetTask).actionContext };
        }
        const { useHumanReviewContext, actionContext } = buildTaskActionContext(targetTask);
        const resolution = resolveTaskAction(
          {
            status: targetTask.status,
            autoMode: targetTask.autoMode,
            executionOwner: targetTask.executionOwner,
            assignees: [],
            blockedFromStatus: targetTask.blockedFromStatus,
            skipReview: targetTask.skipReview,
            runPostVerify: targetTask.runPostVerify,
          },
          input.event as TaskEvent,
          actionContext,
        );
        if (!resolution.ok) {
          throw new Error(`Действие «${input.event}» недоступно: ${resolution.error}`);
        }
        if (input.event === 'fast_fix' && !projectRoot) {
          throw new Error('Не найден корневой каталог проекта для Fast Fix.');
        }
        if (
          input.event === 'approve_done' &&
          input.commitOnApprove &&
          projectRoot &&
          (targetTask.autoQueueCommitStatus === 'pending' || targetTask.autoQueueCommitStatus === 'running')
        ) {
          throw new Error('Коммит уже создаётся в фоне.');
        }
        return { useHumanReviewContext, actionContext };
      };
      // Validate event permissions & preconditions BEFORE any Fast Fix workers or DB comment writes.
      validateTaskEventOnRow(task);

      if (input.event === 'resume_paused') {
        const resumedStatus = await runWithCheckoutLock(() =>
          db.transaction(() => {
            const liveTask = assertTaskActiveAndCheckoutFree({ allowBusyCheckout: false });
            validateTaskEventOnRow(liveTask);
            if (trimmedComment) {
              createTaskComment({ taskId: liveTask.id, author: 'human', message: trimmedComment });
            }
            setTaskFields(liveTask.id, { paused: false, updatedAt: new Date().toISOString() });
            return liveTask.status;
          })(),
        );
        writeHandoffLog('info', '[handoff:rpc]', 'Resumed paused handoff task', {
          threadId: input.threadId,
          taskId: task.id,
          status: resumedStatus,
        });
        await handoffCore.wake('task_event:resume_paused');
        const updatedView = await getHandoffStatusView(input.threadId);
        if (!updatedView) throw new Error('Не удалось собрать состояние задачи после возобновления.');
        invalidateHandoffScope(input.threadId, binding?.bbProjectId ?? null);
        return cleanRpcObject(updatedView);
      }

      if (input.event === 'request_verify_rework') {
        await runWithCheckoutLock(() =>
          db.transaction(() => {
            const liveTask = assertTaskActiveAndCheckoutFree({ allowBusyCheckout: false });
            validateTaskEventOnRow(liveTask);
            if (trimmedComment) {
              createTaskComment({ taskId: liveTask.id, author: 'human', message: trimmedComment });
            }
            clearTaskRuntimeLimitSnapshot(liveTask.id);
            clearManualReviewAutoReworkSchedule(db, liveTask.id);
            updateHandoffTaskStatus(
              liveTask.id,
              'implementing',
              {
                reworkRequested: true,
                paused: false,
                manualReviewRequired: false,
                blockedReason: null,
                blockedFromStatus: null,
                retryAfter: null,
                autoQueueCommitStatus: null,
                autoQueueCommitBaseSha: null,
                commitSha: null,
                autoQueueCommitError: null,
                autoQueueCommitCompletedAt: null,
              },
              { kind: 'anonymous', id: null, displayNameSnapshot: 'Owner' },
            );
          })(),
        );
        writeHandoffLog('info', '[handoff:rpc]', 'Sent verify-blocked task to coder rework', {
          threadId: input.threadId,
          taskId: task.id,
        });
        await handoffCore.wake('task_event:request_verify_rework');
        const updatedView = await getHandoffStatusView(input.threadId);
        if (!updatedView) throw new Error('Не удалось собрать состояние задачи после возврата кодеру.');
        invalidateHandoffScope(input.threadId, binding?.bbProjectId ?? null);
        return cleanRpcObject(updatedView);
      }

      if (input.event === 'fast_fix') {
        if (!projectRoot) throw new Error('Не найден корневой каталог проекта для Fast Fix.');
        await assertExecutionEnvironmentMatchesTask();
        const fastFixInitialTask = await runWithCheckoutLock(() => {
          const liveTask = assertTaskActiveAndCheckoutFree({
            allowBusyCheckout: false,
            checkRevision: true,
            checkBridgeGeneration: true,
          });
          validateTaskEventOnRow(liveTask);
          return liveTask;
        });
        let postExecuteRevision: number | null = null;
        const ffAbort = new AbortController();
        setActiveStageAbortController(task.id, ffAbort);
        try {
          await runNativeFastFix({
            task: fastFixInitialTask,
            projectRoot,
            comment: trimmedComment,
            beforeExecute: async () => {
              await assertExecutionEnvironmentMatchesTask();
              await runWithCheckoutLock(() => {
                const liveTask = assertTaskActiveAndCheckoutFree({
                  allowBusyCheckout: false,
                  checkRevision: true,
                  checkBridgeGeneration: true,
                });
                validateTaskEventOnRow(liveTask);
                if (liveTask.status !== fastFixInitialTask.status || liveTask.paused !== fastFixInitialTask.paused) {
                  throw new Error('Состояние задачи изменилось до запуска Fast Fix. Обновите карточку и повторите действие.');
                }
              });
            },
            afterExecute: async () => {
              await runWithCheckoutLock(() => {
                const liveTask = assertTaskActiveAndCheckoutFree({
                  allowBusyCheckout: false,
                  checkRevision: false,
                  checkBridgeGeneration: true,
                });
                validateTaskEventOnRow(liveTask);
                if (liveTask.status !== fastFixInitialTask.status || liveTask.paused !== fastFixInitialTask.paused) {
                  throw new Error('Состояние задачи изменилось во время Fast Fix. Обновите карточку и повторите действие.');
                }
                postExecuteRevision = readTaskRevision(db, liveTask);
                expectedRevision = postExecuteRevision;
              });
            },
            runGuardedPersist: async persist => {
              await assertExecutionEnvironmentMatchesTask();
              await runWithCheckoutLock(async () => {
                const liveTask = assertTaskActiveAndCheckoutFree({
                  allowBusyCheckout: false,
                  checkRevision: postExecuteRevision !== null,
                  checkBridgeGeneration: true,
                });
                validateTaskEventOnRow(liveTask);
                if (liveTask.status !== fastFixInitialTask.status || liveTask.paused !== fastFixInitialTask.paused) {
                  throw new Error('Состояние задачи изменилось во время Fast Fix. Обновите карточку и повторите действие.');
                }
                await persist();
                const afterPersist = findTaskById(task.id);
                if (afterPersist) expectedRevision = readTaskRevision(db, afterPersist);
              });
            },
          });
        } finally {
          setActiveStageAbortController(task.id, null);
        }
      }
      let fetchedDiskPlan: string | null = null;
      if (input.event === 'accept_existing_plan' && projectRoot) {
        const prePlanTask = findTaskById(task.id);
        if (prePlanTask && !prePlanTask.plan?.trim()) {
          const diskPlan = await host.call('hwaReadTextFile', { projectRoot, targetPath: prePlanTask.planPath }, { hostId: binding?.hostId ?? '' }).catch(() => null);
          if (diskPlan?.ok && diskPlan.value) {
            fetchedDiskPlan = diskPlan.value;
          }
        }
      }
      if (input.event === 'approve_done' && input.commitOnApprove && projectRoot) {
        const setPendingCommit = () =>
          db.transaction(() => {
            const liveTask = assertTaskActiveAndCheckoutFree({
              allowBusyCheckout: true,
              checkRevision: true,
              checkBridgeGeneration: true,
            });
            validateTaskEventOnRow(liveTask);
            if (trimmedComment) {
              createTaskComment({ taskId: liveTask.id, author: 'human', message: trimmedComment });
            }
            setTaskFields(liveTask.id, {
              autoQueueCommitStatus: 'running',
              autoQueueCommitError: null,
              updatedAt: new Date().toISOString(),
            });
          })();
        await runWithCheckoutLock(() => {
          setPendingCommit();
        });
        invalidateHandoffScope(input.threadId, binding?.bbProjectId ?? null);

        // Run commit-then-approve asynchronously so the card immediately switches to "Создаётся коммит…"
        // and survives browser refreshes without blocking the RPC call.
        void (async () => {
          const commitAbort = new AbortController();
          setActiveStageAbortController(task.id, commitAbort);
          try {
            const commitOutcome = await ensureAutoQueueTaskCommit({
              taskId: task.id,
              projectRoot,
              abortSignal: commitAbort.signal,
            });
            const transitionOutcome = await runWithCheckoutLock(() => {
              const latest = findTaskById(task.id);
              if (!latest || latest.status !== 'done') {
                return { kind: 'skipped' as const };
              }
              const liveBridgeView = handoffCore.threadBridge.view(input.threadId);
              const liveBridgeRow = db
                .prepare('SELECT state, stop_requested FROM aifh_thread_bridge_state WHERE parent_thread_id = ?')
                .get(input.threadId) as { state: string; stop_requested: number } | undefined;
              const liveIntakeRow = db
                .prepare('SELECT state, stop_requested FROM aifh_thread_intake WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
                .get(latest.id) as { state: string; stop_requested: number } | undefined;
              const stillActive =
                !commitAbort.signal.aborted &&
                !latest.paused &&
                handoffCore.threadBridge.getBridgeGeneration(input.threadId) === initialBridgeGeneration &&
                liveBridgeView.mode === 'active' &&
                liveBridgeView.taskId === latest.id &&
                liveBridgeRow?.state === 'active' &&
                liveBridgeRow.stop_requested === 0 &&
                liveIntakeRow?.state !== 'stopped' &&
                liveIntakeRow?.stop_requested !== 1;
              if (
                latest.autoQueueCommitStatus === 'running' ||
                latest.autoQueueCommitStatus === 'pending'
              ) {
                setTaskFields(task.id, {
                  autoQueueCommitStatus: null,
                  updatedAt: new Date().toISOString(),
                });
              }
              if (!stillActive) {
                return { kind: 'stopped' as const };
              }
              const { actionContext: bgActionContext } = buildTaskActionContext(latest);
              const bgTransition = applyTaskAction({
                taskId: task.id,
                event: 'approve_done',
                expectedStatus: 'done',
                ...bgActionContext,
              });
              if (!bgTransition.ok) {
                setTaskFields(task.id, {
                  autoQueueCommitStatus: 'failed',
                  autoQueueCommitError: bgTransition.message,
                  updatedAt: new Date().toISOString(),
                });
              }
              return { kind: 'transitioned' as const, bgTransition };
            });
            if (transitionOutcome.kind === 'stopped') {
              writeHandoffLog('info', '[handoff:rpc]', 'Skipped background approve_done transition because task was stopped', {
                threadId: input.threadId,
                taskId: task.id,
                commitOutcome: commitOutcome.status,
              });
            } else if (transitionOutcome.kind === 'transitioned') {
              if (transitionOutcome.bgTransition.ok) {
                if (binding?.hostId && binding.rootPath) {
                  await flushPendingDelegationSyncForCheckout(binding.hostId, binding.rootPath).catch(() => undefined);
                }
                await handoffCore.wake('task_event:approve_done_committed').catch(() => undefined);
              } else {
                writeHandoffLog('warn', '[handoff:rpc]', 'Background approve_done transition rejected after commit', {
                  threadId: input.threadId,
                  taskId: task.id,
                  commitOutcome: commitOutcome.status,
                  error: transitionOutcome.bgTransition.message,
                });
              }
            }
          } catch (commitErr) {
            const msg = commitErr instanceof Error ? commitErr.message : String(commitErr);
            const aborted = commitAbort.signal.aborted || (commitErr instanceof Error && commitErr.name === 'AbortError');
            await runWithCheckoutLock(() => {
              const afterFail = findTaskById(task.id);
              if (!afterFail) return;
              if (aborted) {
                if (afterFail.autoQueueCommitStatus === 'pending' || afterFail.autoQueueCommitStatus === 'running') {
                  setTaskFields(task.id, {
                    autoQueueCommitStatus: null,
                    updatedAt: new Date().toISOString(),
                  });
                }
              } else if (afterFail.autoQueueCommitStatus !== 'failed') {
                setTaskFields(task.id, {
                  autoQueueCommitStatus: 'failed',
                  autoQueueCommitError: msg,
                  updatedAt: new Date().toISOString(),
                });
              }
            }).catch(() => undefined);
            writeHandoffLog(aborted ? 'info' : 'warn', '[handoff:rpc]', aborted ? 'Background approve_done commit aborted on stop' : 'Background approve_done commit failed', {
              threadId: input.threadId,
              taskId: task.id,
              error: msg,
            });
          } finally {
            setActiveStageAbortController(task.id, null);
            invalidateHandoffScope(input.threadId, binding?.bbProjectId ?? null);
          }
        })();

        const immediateView = await getHandoffStatusView(input.threadId);
        if (!immediateView) throw new Error('Не удалось собрать состояние задачи после запуска коммита.');
        return cleanRpcObject(immediateView);
      }
      const transition = await runWithCheckoutLock(() =>
        db.transaction(() => {
          // Re-verify active bridge, non-stopped intake, revision, live task permissions, and checkout occupancy
          // synchronously inside the checkout lock + SQLite transaction so failed transitions/handoffs roll back cleanly.
          const liveTask = assertTaskActiveAndCheckoutFree({
            allowBusyCheckout: input.event === 'approve_done',
            checkRevision: true,
          });
          const { useHumanReviewContext: liveUseHumanReviewContext, actionContext: liveActionContext } =
            validateTaskEventOnRow(liveTask);
          if (input.event === 'accept_existing_plan' && !liveTask.plan?.trim() && fetchedDiskPlan) {
            setTaskFields(liveTask.id, { plan: fetchedDiskPlan, updatedAt: new Date().toISOString() });
          }
          if (trimmedComment) {
            createTaskComment({ taskId: liveTask.id, author: 'human', message: trimmedComment });
          }
          const txTransition = applyTaskAction({
            taskId: liveTask.id,
            event: input.event as TaskEvent,
            expectedStatus: liveTask.status,
            ...liveActionContext,
          });
          if (!txTransition.ok) {
            throw new Error(`Не удалось применить переход «${input.event}»: ${txTransition.message}`);
          }
          if (liveUseHumanReviewContext) {
            const refreshed = findTaskById(liveTask.id);
            if (refreshed && refreshed.executionOwner === 'human') {
              const handoff = handoffTaskExecution({
                taskId: liveTask.id,
                executionOwner: 'ai',
                expectedOwnershipRevision: refreshed.ownershipRevision,
                expectedExecutionOwner: 'human',
                actor: { kind: 'system', id: 'manual-review', displayNameSnapshot: 'Owner' },
                reason: input.event,
              });
              if (!handoff.ok) {
                throw new Error(`Не удалось передать выполнение задачи агенту (${handoff.code}). Обновите карточку и повторите действие.`);
              }
            }
          }
          if (input.event === 'retry_from_blocked') {
            clearTaskRuntimeLimitSnapshot(liveTask.id);
            setTaskFields(liveTask.id, { paused: false, updatedAt: new Date().toISOString() });
          } else if (
            input.event === 'start_implementation' ||
            input.event === 'request_replanning' ||
            input.event === 'request_changes' ||
            input.event === 'complete_review' ||
            input.event === 'request_review_changes'
          ) {
            clearManualReviewAutoReworkSchedule(db, liveTask.id);
            const resetCommit =
              input.event === 'request_changes' || input.event === 'request_review_changes'
                ? {
                    autoQueueCommitStatus: null,
                    autoQueueCommitBaseSha: null,
                    commitSha: null,
                    autoQueueCommitError: null,
                    autoQueueCommitCompletedAt: null,
                  }
                : {};
            setTaskFields(liveTask.id, {
              paused: false,
              manualReviewRequired: false,
              ...resetCommit,
              updatedAt: new Date().toISOString(),
            });
          }
          return txTransition;
        })(),
      );
      writeHandoffLog('info', '[handoff:rpc]', 'Applied handoffTaskEvent', {
        threadId: input.threadId,
        taskId: task.id,
        event: input.event,
        fromStatus: transition.fromStatus,
        toStatus: transition.toStatus,
      });
      if (transition.toStatus === 'verified') {
        if (binding?.hostId && binding.rootPath) {
          await flushPendingDelegationSyncForCheckout(binding.hostId, binding.rootPath);
        }
        await handoffCore.wake('task_event:approve_done');
      } else {
        await handoffCore.wake(`task_event:${input.event}`);
      }
      const updatedView = await getHandoffStatusView(input.threadId);
      if (!updatedView) throw new Error('Не удалось собрать состояние задачи после перехода.');
      invalidateHandoffScope(input.threadId, binding?.bbProjectId ?? null);
      return cleanRpcObject(updatedView);
    }),
    handoffRecoveryFix: async input => {
      // Validate task, revision, and absence of an active recovery fix SYNCHRONOUSLY before registering
      // in-flight attempt so a stale queued launch can never authorize a stale cancel against a newer attempt (R16-06).
      const preTask = findTaskById(input.taskId);
      if (!preTask) throw new Error('Задача Handoff не найдена.');
      if (handoffCore.threadBridge.getParentThreadId(preTask.id) !== input.threadId) {
        throw new Error('Задача не принадлежит текущему треду.');
      }
      if (preTask.status !== 'blocked_external') {
        throw new Error('Автоматическое восстановление доступно только на паузе blocked_external.');
      }
      if (readTaskRevision(db, preTask) !== input.revision) {
        throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
      }
      const preExistingActive = db
        .prepare("SELECT 1 FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') LIMIT 1")
        .get(preTask.id);
      if (preExistingActive) {
        throw new Error('Ремонтный агент уже выполняется для этой задачи.');
      }
      const fixId = randomUUID();
      const attempt: InFlightRecoveryAttempt = { startRevision: input.revision, fixId, cancelled: false };
      registerInFlightRecoveryAttempt(input.taskId, attempt);
      const initialEntryBridgeGeneration = handoffCore.threadBridge.getBridgeGeneration(input.threadId);
      return serial(`handoff-task:${input.threadId}`, async () => {
      try {
      const task = findTaskById(input.taskId);
      if (!task) throw new Error('Задача Handoff не найдена.');
      const parentThreadId = handoffCore.threadBridge.getParentThreadId(task.id);
      if (parentThreadId !== input.threadId) {
        throw new Error('Задача не принадлежит текущему треду.');
      }
      if (task.status !== 'blocked_external') {
        throw new Error('Автоматическое восстановление доступно только на паузе blocked_external.');
      }
      const currentRevision = readTaskRevision(db, task);
      if (currentRevision !== input.revision) {
        throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
      }
      const binding = getProjectBinding(task.projectId);
      const initialBridgeGeneration = initialEntryBridgeGeneration;
      const runWithCheckoutLock = <T>(fn: () => T | Promise<T>): Promise<T> =>
        binding?.hostId && binding.rootPath
          ? serial(aifConfigLockKey(binding.hostId, binding.rootPath), async () => fn())
          : Promise.resolve().then(fn);
      const assertRecoveryPreconditions = (env?: { hostId: string; path?: string | null }) => {
        const liveTask = findTaskById(task.id);
        if (!liveTask) throw new Error('Задача Handoff не найдена.');
        if (liveTask.status !== 'blocked_external') {
          throw new Error('Автоматическое восстановление доступно только на паузе blocked_external.');
        }
        if (readTaskRevision(db, liveTask) !== input.revision) {
          throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
        }
        if (handoffCore.threadBridge.getBridgeGeneration(input.threadId) !== initialBridgeGeneration) {
          throw new Error('Задача Handoff была остановлена или перезапущена. Обновите карточку.');
        }
        if (attempt.cancelled) {
          throw new Error('Восстановление было отменено во время подготовки.');
        }
        const liveBridgeView = handoffCore.threadBridge.view(input.threadId);
        const liveBridgeRow = db
          .prepare('SELECT state, stop_requested, host_id, root_path FROM aifh_thread_bridge_state WHERE parent_thread_id = ?')
          .get(input.threadId) as { state: string; stop_requested: number; host_id: string; root_path: string } | undefined;
        const liveIntakeRow = db
          .prepare('SELECT state, stop_requested FROM aifh_thread_intake WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1')
          .get(liveTask.id) as { state: string; stop_requested: number } | undefined;
        if (
          liveBridgeView.mode !== 'active' ||
          liveBridgeView.taskId !== liveTask.id ||
          !liveBridgeRow ||
          liveBridgeRow.state !== 'active' ||
          liveBridgeRow.stop_requested === 1 ||
          liveIntakeRow?.state === 'stopped' ||
          liveIntakeRow?.stop_requested === 1
        ) {
          throw new Error('Задача Handoff уже остановлена или не активна в этом чате. Обновите карточку.');
        }
        if (binding?.hostId && binding.rootPath) {
          const checkCheckout = (hostId: string | null | undefined, rootPath: string | null | undefined): boolean => {
            if (!hostId || !rootPath || hostId !== binding.hostId) return false;
            const key = canonicalCheckoutKey(rootPath);
            return (
              key === canonicalCheckoutKey(binding.rootPath) ||
              (liveTask.worktreePath ? key === canonicalCheckoutKey(liveTask.worktreePath) : false)
            );
          };
          if (!checkCheckout(liveBridgeRow.host_id, liveBridgeRow.root_path)) {
            throw new Error('Рабочая папка чата не совпадает с рабочей папкой задачи Handoff.');
          }
          if (env && !checkCheckout(env.hostId, env.path)) {
            throw new Error('Рабочая среда чата не совпадает с рабочей папкой задачи Handoff. Верните чат в исходную папку.');
          }
          if (hasActiveHandoffRunOnCheckout(db, binding.hostId, binding.rootPath, liveTask.id)) {
            throw new Error('На этой рабочей папке уже запущен другой активный цикл Handoff. Дождитесь его завершения или остановите перед запуском ремонта.');
          }
        }
        if (
          liveTask.autoQueueCommitStatus === 'pending' ||
          liveTask.autoQueueCommitStatus === 'running'
        ) {
          throw new Error('Коммит уже создаётся в фоне. Дождитесь завершения или остановите Handoff.');
        }
        const ownActiveCall = db
          .prepare(
            `SELECT 1 FROM aifh_runtime_calls
             WHERE task_id = ?
               AND state IN ('prepared', 'dispatch_unknown', 'running', 'stop_pending', 'uncertain')
             LIMIT 1`,
          )
          .get(liveTask.id);
        if (ownActiveCall) {
          throw new Error('Для этой задачи уже выполняется активный шаг Handoff. Дождитесь завершения или остановите цикл.');
        }
        const existingRunning = db
          .prepare("SELECT * FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') LIMIT 1")
          .get(liveTask.id) as RecoveryFixRow | undefined;
        if (existingRunning) {
          throw new Error('Ремонтный агент уже выполняется для этой задачи.');
        }
      };

      assertRecoveryPreconditions();

      const bridgeView = handoffCore.threadBridge.view(input.threadId);
      const bundle = await readHandoffSettingsBundle({ threadId: input.threadId, scope: 'task' });
      if (bundle.projectConfigRefusal) throw new Error(bundle.projectConfigRefusal);
      const calls = listCallsForTask(db, task.id);
      const block = await buildHandoffBlockInfo({
        task,
        calls,
        effective: bundle.effective,
        projectRoot: bridgeView.rootPath,
        baseBranch: bundle.effective.baseBranch,
      });
      const { prompt, validatedPaths } = buildSafeRecoveryFixPrompt({
        fixKind: input.fixKind,
        targetPaths: input.targetPaths,
        block,
        fallbackBranch: task.branchName ?? null,
      });
      const { thread, environment } = await context(input.threadId);
      const fixRoleSelection = bundle.effective.coder ?? (await resolveSeedForThreadOrProject(input.threadId, thread.projectId)).seed;

      await runWithCheckoutLock(() => {
        assertRecoveryPreconditions(environment);
        const nowIso = new Date().toISOString();
        db.prepare(`
          INSERT INTO aifh_recovery_fixes (
            id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, error_text, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, NULL, 'running', NULL, ?, ?)
        `).run(fixId, task.id, input.threadId, input.fixKind, JSON.stringify(validatedPaths), nowIso, nowIso);
      });

      retainInFlightRecoveryParent(input.threadId);
      let spawnedThreadIdForCleanup: string | null = null;
      try {
        const spawned = await bb.sdk.threads.spawn({
          projectId: thread.projectId,
          origin: 'plugin',
          title: `Handoff Fix · ${input.fixKind}`,
          prompt,
          environment: { type: 'reuse', environmentId: environment.id },
          parentThreadId: input.threadId,
          lifecycleOwnerThreadId: input.threadId,
          parentNotifications: 'off',
          ...(fixRoleSelection
            ? {
                providerId: fixRoleSelection.providerId,
                model: fixRoleSelection.model,
                ...(fixRoleSelection.reasoningLevel ? { reasoningLevel: fixRoleSelection.reasoningLevel } : {}),
                serviceTier: fixRoleSelection.serviceTier || 'default',
                executionInputSources: {
                  providerId: 'explicit' as const,
                  model: 'explicit' as const,
                  ...(fixRoleSelection.reasoningLevel ? { reasoningLevel: 'explicit' as const } : {}),
                  serviceTier: 'explicit' as const,
                },
              }
            : {}),
        });
        spawnedThreadIdForCleanup = spawned.id;
        // Block event listeners from racing ahead of our live threads.get() verification.
        pendingRecoveryLiveRechecks.set(spawned.id, input.threadId);
        db.prepare('UPDATE aifh_recovery_fixes SET child_thread_id = ?, updated_at = ? WHERE id = ?')
          .run(spawned.id, new Date().toISOString(), fixId);
        const earlyOutcome = takeEarlyRecoveryOutcome(input.threadId, spawned.id);
        const currentFixRow = db
          .prepare('SELECT * FROM aifh_recovery_fixes WHERE id = ? LIMIT 1')
          .get(fixId) as RecoveryFixRow | undefined;
        const stopSpawnedRecoveryChild = async () => {
          // Ensure row is marked stopping BEFORE awaiting threads.stop, without ever reverting a terminal state.
          db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
            .run(new Date().toISOString(), fixId);
          pendingRecoveryLiveRechecks.delete(spawned.id);
          let childSettled = false;
          try {
            await bb.sdk.threads.stop({ threadId: spawned.id });
            const recheck = await bb.sdk.threads.get({ threadId: spawned.id });
            childSettled = isThreadArchived(recheck) || isRecoveryChildCompletelySettled(recheck);
          } catch (stopErr) {
            childSettled = readSdkErrorDetails(stopErr).httpStatus === 404;
          }
          // Re-check row state AFTER awaits: never revert an already-cancelled/terminal row back to 'stopping'!
          if (childSettled) {
            pendingRecoveryOutcomes.delete(fixId);
            db.prepare("UPDATE aifh_recovery_fixes SET state = 'cancelled', updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')")
              .run(new Date().toISOString(), fixId);
          } else {
            pendingRecoveryOutcomes.set(fixId, { outcome: 'cancelled' });
            db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
              .run(new Date().toISOString(), fixId);
          }
          if (handoffCore.threadBridge.view(input.threadId).mode === 'stopping') {
            const finalized = await handoffCore.threadBridge.finalizeStopForTask(task.id).catch(() => false);
            if (finalized && binding?.hostId && binding.rootPath) {
              void flushPendingDelegationSyncForCheckout(binding.hostId, binding.rootPath).catch(() => undefined);
            }
          }
        };
        const stopRequestedDuringSpawn =
          handoffCore.threadBridge.getBridgeGeneration(input.threadId) !== initialBridgeGeneration ||
          attempt.cancelled ||
          currentFixRow?.state === 'stopping';
        if (stopRequestedDuringSpawn) {
          await stopSpawnedRecoveryChild();
        } else {
          // ALWAYS verify live child state for ALL early outcomes (idle, failed, cancelled, or none)
          // so deleted/archived children never auto-resume and still-busy children never prematurely free the checkout.
          const fetchLiveChild = async () => {
            let notFound = false;
            let fetchError = false;
            const live = await bb.sdk.threads.get({ threadId: spawned.id }).catch(err => {
              if (readSdkErrorDetails(err).httpStatus === 404) {
                notFound = true;
              } else {
                fetchError = true;
              }
              return null;
            });
            return { live, notFound, fetchError };
          };
          let { live: liveChild, notFound: liveChildNotFound, fetchError: liveChildFetchError } = await fetchLiveChild();
          let postFetchEarly: { outcome: 'idle' | 'failed' | 'cancelled'; error?: string } | undefined =
            takeEarlyRecoveryOutcome(input.threadId, spawned.id);
          // If an event arrived while threads.get() was in flight and saw the thread still busy, re-check once live.
          if (
            postFetchEarly &&
            !liveChildNotFound &&
            !isThreadArchived(liveChild) &&
            (!liveChild || !isRecoveryChildCompletelySettled(liveChild))
          ) {
            const retry = await fetchLiveChild();
            liveChild = retry.live;
            liveChildNotFound = retry.notFound;
            liveChildFetchError = retry.fetchError;
            const extraEarly = takeEarlyRecoveryOutcome(input.threadId, spawned.id);
            if (extraEarly) {
              postFetchEarly = combineRecoveryOutcomes(postFetchEarly, extraEarly) ?? undefined;
            }
          }
          const combinedEarly = combineRecoveryOutcomes(earlyOutcome, postFetchEarly);
          const latestFixRow = db
            .prepare('SELECT * FROM aifh_recovery_fixes WHERE id = ? LIMIT 1')
            .get(fixId) as RecoveryFixRow | undefined;
          const stoppedWhileChecking =
            handoffCore.threadBridge.getBridgeGeneration(input.threadId) !== initialBridgeGeneration ||
            attempt.cancelled ||
            latestFixRow?.state === 'stopping';
          if (stoppedWhileChecking) {
            await stopSpawnedRecoveryChild();
          } else {
            const spawnedWasNonIdle = Boolean(spawned.status && !['idle'].includes(spawned.status));
            let settledOutcome: { outcome: 'idle' | 'failed' | 'cancelled'; error?: string } | null = null;
            if (liveChildNotFound || isThreadArchived(liveChild)) {
              settledOutcome = { outcome: 'cancelled' };
            } else if (liveChildFetchError || !liveChild || !isRecoveryChildCompletelySettled(liveChild)) {
              // Child is still busy (or live state temporarily unavailable): keep checkout occupied AND preserve
              // ANY observed outcome (cancelled, failed, or idle) in pendingRecoveryOutcomes so a later idle
              // cannot turn an early failure into success (R16-07) and handoffStatus retries after 500 (R16-08).
              const pendingToKeep = combineRecoveryOutcomes(
                pendingRecoveryOutcomes.get(fixId),
                combinedEarly ?? (spawnedWasNonIdle && liveChildFetchError ? { outcome: 'idle' } : null),
              );
              if (pendingToKeep) {
                pendingRecoveryOutcomes.set(fixId, pendingToKeep);
              }
              if (pendingToKeep?.outcome === 'cancelled') {
                db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
                  .run(new Date().toISOString(), fixId);
              }
            } else if (combinedEarly?.outcome === 'cancelled') {
              settledOutcome = { outcome: 'cancelled' };
            } else if (combinedEarly?.outcome === 'failed') {
              settledOutcome = combinedEarly;
            } else if (liveChild.status === 'error') {
              settledOutcome = { outcome: 'failed' };
            } else if ((combinedEarly?.outcome === 'idle' || spawnedWasNonIdle) && liveChild.status === 'idle') {
              settledOutcome = { outcome: 'idle' };
            }
            pendingRecoveryLiveRechecks.delete(spawned.id);
            if (settledOutcome && latestFixRow && (latestFixRow.state === 'running' || latestFixRow.state === 'stopping')) {
              pendingRecoveryOutcomes.delete(fixId);
              await reconcileSettledRecoveryFix(latestFixRow, settledOutcome.outcome, settledOutcome.error);
            }
          }
        }
        writeHandoffLog('info', '[handoff:rpc]', 'Spawned handoffRecoveryFix child thread', {
          threadId: input.threadId,
          taskId: task.id,
          fixKind: input.fixKind,
          childThreadId: spawned.id,
          pathCount: validatedPaths.length,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        let childStillRunning = false;
        if (spawnedThreadIdForCleanup) {
          pendingRecoveryLiveRechecks.delete(spawnedThreadIdForCleanup);
          try {
            db.prepare(
              "UPDATE aifh_recovery_fixes SET child_thread_id = COALESCE(child_thread_id, ?), state = 'stopping', error_text = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')",
            ).run(spawnedThreadIdForCleanup, msg, new Date().toISOString(), fixId);
          } catch {}
          try {
            await bb.sdk.threads.stop({ threadId: spawnedThreadIdForCleanup });
            const recheck = await bb.sdk.threads.get({ threadId: spawnedThreadIdForCleanup });
            childStillRunning = !isThreadArchived(recheck) && !isRecoveryChildCompletelySettled(recheck);
          } catch (stopErr) {
            childStillRunning = readSdkErrorDetails(stopErr).httpStatus !== 404;
          }
        }
        if (childStillRunning && spawnedThreadIdForCleanup) {
          pendingRecoveryOutcomes.set(fixId, { outcome: 'failed', error: msg });
          try {
            db.prepare(
              "UPDATE aifh_recovery_fixes SET child_thread_id = COALESCE(child_thread_id, ?), state = 'stopping', error_text = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')",
            ).run(spawnedThreadIdForCleanup, msg, new Date().toISOString(), fixId);
          } catch {}
        } else {
          pendingRecoveryOutcomes.delete(fixId);
          try {
            db.prepare("UPDATE aifh_recovery_fixes SET state = 'failed', error_text = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')")
              .run(msg, new Date().toISOString(), fixId);
          } catch {}
        }
        // Only finalize stopping when a stop was actually requested; never stop an active bridge on spawn failure!
        if (!childStillRunning && handoffCore.threadBridge.view(input.threadId).mode === 'stopping') {
          const finalized = await handoffCore.threadBridge.finalizeStopForTask(task.id).catch(() => false);
          if (finalized && binding?.hostId && binding.rootPath) {
            await flushPendingDelegationSyncForCheckout(binding.hostId, binding.rootPath).catch(() => undefined);
          }
        }
        invalidateHandoffScope(input.threadId);
        throw err;
      } finally {
        if (spawnedThreadIdForCleanup) pendingRecoveryLiveRechecks.delete(spawnedThreadIdForCleanup);
        releaseInFlightRecoveryParent(input.threadId);
      }

      const view = await getHandoffStatusView(input.threadId, { reconcilePendingRecovery: false });
      if (!view) throw new Error('Не удалось прочитать состояние задачи.');
      invalidateHandoffScope(input.threadId);
      return cleanRpcObject(view);
      } finally {
        unregisterInFlightRecoveryAttempt(input.taskId, attempt);
      }
      });
    },
    cancelHandoffRecoveryFix: async input => {
      // Validate task, revision, and optional fixId SYNCHRONOUSLY before waiting on the per-thread serial queue
      // so a valid cancel arriving during prepare/spawn immediately marks THAT specific attempt as stopping,
      // while a stale cancel from an earlier attempt is rejected without affecting any newer attempt.
      const initialTask = findTaskById(input.taskId);
      if (!initialTask) throw new Error('Задача Handoff не найдена.');
      const initialParentThreadId = handoffCore.threadBridge.getParentThreadId(initialTask.id);
      if (initialParentThreadId !== input.threadId) {
        throw new Error('Задача не принадлежит текущему треду.');
      }
      const currentRevision = readTaskRevision(db, initialTask);
      const activeAttempts = inFlightRecoveryAttempts.get(initialTask.id);
      const matchingInFlightAttempts = activeAttempts
        ? [...activeAttempts].filter(
            a => a.startRevision === input.revision && (!input.fixId || a.fixId === input.fixId),
          )
        : [];
      const preExistingRunning = db
        .prepare("SELECT * FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') ORDER BY updated_at DESC LIMIT 1")
        .get(initialTask.id) as RecoveryFixRow | undefined;
      if (input.fixId && preExistingRunning && preExistingRunning.id !== input.fixId) {
        throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
      }
      if (input.fixId && !preExistingRunning && matchingInFlightAttempts.length === 0) {
        throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
      }
      if (currentRevision !== input.revision && matchingInFlightAttempts.length === 0) {
        throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
      }
      for (const a of matchingInFlightAttempts) {
        a.cancelled = true;
      }
      let preMarkedFixId: string | null = null;
      // Only mark preExistingRunning if revision matches current state OR preExistingRunning is one of the exact
      // matching in-flight attempts (never allow an unrelated queued attempt to authorize cancelling a different active row — R16-06).
      const canTargetPreExisting =
        Boolean(preExistingRunning) &&
        (!input.fixId || preExistingRunning!.id === input.fixId) &&
        (currentRevision === input.revision || matchingInFlightAttempts.some(a => a.fixId === preExistingRunning!.id));
      if (preExistingRunning && canTargetPreExisting) {
        preMarkedFixId = preExistingRunning.id;
        if (activeAttempts) {
          for (const a of activeAttempts) {
            if (a.fixId === preExistingRunning.id) a.cancelled = true;
          }
        }
        pendingRecoveryOutcomes.set(preExistingRunning.id, { outcome: 'cancelled' });
        db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
          .run(new Date().toISOString(), preExistingRunning.id);
      }
      return serial(`handoff-task:${input.threadId}`, async () => {
        const task = findTaskById(input.taskId);
        if (!task) throw new Error('Задача Handoff не найдена.');
        const parentThreadId = handoffCore.threadBridge.getParentThreadId(task.id);
        if (parentThreadId !== input.threadId) {
          throw new Error('Задача не принадлежит текущему треду.');
        }
        if (!preMarkedFixId && matchingInFlightAttempts.length === 0 && readTaskRevision(db, task) !== input.revision) {
          throw new Error('Состояние задачи изменилось. Обновите карточку и повторите действие.');
        }
        const running = preMarkedFixId
          ? (db.prepare('SELECT * FROM aifh_recovery_fixes WHERE id = ? LIMIT 1').get(preMarkedFixId) as RecoveryFixRow | undefined)
          : input.fixId
            ? (db.prepare('SELECT * FROM aifh_recovery_fixes WHERE id = ? LIMIT 1').get(input.fixId) as RecoveryFixRow | undefined)
            : currentRevision === input.revision
              ? (db
                  .prepare("SELECT * FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') ORDER BY updated_at DESC LIMIT 1")
                  .get(task.id) as RecoveryFixRow | undefined)
              : undefined;
        if (running && (running.state === 'running' || running.state === 'stopping')) {
          if (!running.child_thread_id) {
            if (!hasInFlightRecoveryAttemptForFix(task.id, running.id)) {
              pendingRecoveryOutcomes.delete(running.id);
              db.prepare(
                "UPDATE aifh_recovery_fixes SET state = 'failed', error_text = COALESCE(error_text, ?), updated_at = ? WHERE id = ? AND child_thread_id IS NULL AND state IN ('running', 'stopping')",
              ).run(
                'Ремонтный тред не был создан до сбоя или перезапуска.',
                new Date().toISOString(),
                running.id,
              );
            } else {
              pendingRecoveryOutcomes.set(running.id, { outcome: 'cancelled' });
              db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
                .run(new Date().toISOString(), running.id);
            }
          } else {
            pendingRecoveryOutcomes.set(running.id, { outcome: 'cancelled' });
            db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
              .run(new Date().toISOString(), running.id);
            let settled = false;
            try {
              await bb.sdk.threads.stop({ threadId: running.child_thread_id });
              const recheck = await bb.sdk.threads.get({ threadId: running.child_thread_id });
              settled = isThreadArchived(recheck) || isRecoveryChildCompletelySettled(recheck);
            } catch (stopErr) {
              settled = readSdkErrorDetails(stopErr).httpStatus === 404;
            }
            if (settled) {
              pendingRecoveryOutcomes.delete(running.id);
              db.prepare("UPDATE aifh_recovery_fixes SET state = 'cancelled', updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')")
                .run(new Date().toISOString(), running.id);
            }
          }
        }
        const cancelBinding = getProjectBinding(task.projectId);
        if (handoffCore.threadBridge.view(input.threadId).mode === 'stopping') {
          const finalized = await handoffCore.threadBridge.finalizeStopForTask(task.id).catch(() => false);
          if (finalized && cancelBinding?.hostId && cancelBinding.rootPath) {
            await flushPendingDelegationSyncForCheckout(cancelBinding.hostId, cancelBinding.rootPath).catch(() => undefined);
          }
        } else if (
          cancelBinding?.hostId &&
          cancelBinding.rootPath &&
          !hasActiveHandoffRunOnCheckout(db, cancelBinding.hostId, cancelBinding.rootPath)
        ) {
          await flushPendingDelegationSyncForCheckout(cancelBinding.hostId, cancelBinding.rootPath).catch(() => undefined);
        }
        const view = await getHandoffStatusView(input.threadId, { reconcilePendingRecovery: false });
        if (!view) throw new Error('Не удалось прочитать состояние задачи.');
        invalidateHandoffScope(input.threadId);
        return cleanRpcObject(view);
      });
    },
    handoffCancelAutoRework: ({ threadId }) => serial(`handoff-task:${threadId}`, async () => {
      const bridgeView = handoffCore.threadBridge.view(threadId);
      if (bridgeView.taskId) {
        const task = findTaskById(bridgeView.taskId);
        if (task) {
          cancelManualReviewAutoReworkTimer(db, task.id, threadId, task.updatedAt);
        }
      }
      const view = await getHandoffStatusView(threadId);
      invalidateHandoffScope(threadId);
      return view ? cleanRpcObject(view) : null;
    }),
    handoffLaunchPlan: async input => {
      const cleanPlanPath = input.planPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');
      if (
        !cleanPlanPath ||
        cleanPlanPath.startsWith('/') ||
        /^[A-Za-z]:/.test(cleanPlanPath) ||
        cleanPlanPath.split('/').includes('..') ||
        !cleanPlanPath.toLowerCase().endsWith('.md')
      ) {
        throw new Error('Для запуска в Handoff нужен относительный путь к .md-файлу плана внутри проекта.');
      }
      const { thread, environment } = await context(input.threadId);
      const rootPath = environment.path!;
      const launchCaseInsensitive = await resolveHostCaseInsensitive(environment.hostId);
      const lockKey = `aif-launch-plan:${environment.hostId}:${normalizeWorkspaceDir(rootPath, launchCaseInsensitive)}`;
      return serial(lockKey, async () => {
        const liveActiveChildren = await listActiveChildWorkers(input.threadId);
        if (liveActiveChildren.length > 0) {
          throw new Error(`В этом чате ещё работает дочерний агент (${liveActiveChildren[0]!.title}). Дождитесь завершения перед запуском Handoff.`);
        }
        if (hasActiveHandoffRunOnCheckout(db, environment.hostId, rootPath)) {
          throw new Error('На этой рабочей папке уже запущен активный цикл Handoff. Дождитесь завершения или остановите текущий запуск.');
        }
        const elsewhereMap = await resolveActivePlansElsewhere(input.threadId, environment.hostId, rootPath);
        const elsewhereHit = elsewhereMap.get(normalizeCheckTarget(cleanPlanPath));
        if (elsewhereHit) {
          throw new Error(`Этот план уже выполняется в другом чате (${elsewhereHit.title ?? elsewhereHit.threadId}). Дождитесь завершения или откройте тот чат.`);
        }

        // Best-effort project config read; defaults stay safe. A refused `.ai-factory` link stops the launch
        // here, before a thread is created: its plan would otherwise look like a missing file.
        const cfgRes = await host
          .call('hwaGetProjectConfig', { projectRoot: rootPath }, { hostId: environment.hostId })
          .catch(() => null);
        if (cfgRes && isProjectConfigRefusedResult(cfgRes)) throw new Error(cfgRes.error.message);

        const readRes = await host.call(
          'hwaReadTextFile',
          { projectRoot: rootPath, targetPath: cleanPlanPath },
          { hostId: environment.hostId },
        );
        if (!readRes.ok) {
          throw new Error(`Не удалось прочитать файл плана: ${readRes.error.message}`);
        }
        const planContent = readRes.value?.trim() ?? '';
        if (!planContent) {
          throw new Error(`Файл плана «${cleanPlanPath}» не найден или пуст.`);
        }

        const baseBranch = (cfgRes?.ok && cfgRes.value.git.base_branch) || 'main';
        const fixPlanPath = (cfgRes?.ok && cfgRes.value.paths.fix_plan) || '.ai-factory/FIX_PLAN.md';

        const isFix = input.planKind === 'fix' || cleanPlanPath === fixPlanPath;
        let branchName: string | null = null;
        if (!isFix) {
          try {
            const branchRes = await host.call(
              'hwaGetCurrentBranch',
              { projectRoot: rootPath },
              { hostId: environment.hostId },
            );
            if (branchRes.ok && branchRes.value && branchRes.value !== baseBranch) {
              branchName = branchRes.value;
            }
          } catch {
            // Non-git or unavailable branch: leave null.
          }
        }

        if (
          !hasActiveHandoffRunOnCheckout(db, environment.hostId, rootPath) &&
          !(await bb.storage.kv.get(appliedDefaultsKey(environment)))
        ) {
          await autoApplyDefaults(input.threadId).catch(error => {
            bb.log.warn(`aif-chat: handoff launch defaults auto-apply failed thread=${input.threadId}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          });
        }
        const bundle = await readHandoffSettingsBundle({ threadId: input.threadId, scope: 'task' }).catch(() => null);
        const effective = bundle?.effective ?? resolveEffectiveSettings({});
        const fallbackTitle = cleanPlanPath.split('/').pop()?.replace(/\.md$/i, '') || 'Handoff plan';
        const planTitle = (input.planTitle?.trim() || fallbackTitle).slice(0, 140);
        const verifyOnly = Boolean(input.verifyOnly);
        const originContext = await (async () => {
          const lines: string[] = [`Origin discussion thread: @thread:${input.threadId}`];
          try {
            const events = await bb.sdk.threads.events.list({
              threadId: input.threadId,
              order: 'desc',
              limit: '20',
              types: ['client/turn/requested', 'item/completed'],
            });
            const snippets: string[] = [];
            let userCount = 0;
            let assistantCount = 0;
            for (const ev of events) {
              const data = (ev as { data?: Record<string, unknown> }).data;
              if (!data) continue;
              if (ev.type === 'client/turn/requested' && userCount < 2) {
                const blocks = Array.isArray(data.input) ? data.input : [];
                const text = blocks
                  .filter((b): b is { type: string; text?: string; visibility?: string } =>
                    Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && (b as { visibility?: unknown }).visibility !== 'agent-only'),
                  )
                  .map(b => (typeof b.text === 'string' ? b.text.trim() : ''))
                  .filter(Boolean)
                  .join(' ')
                  .replace(/\s+/g, ' ');
                if (text) {
                  snippets.unshift(`- User: ${text.length > 320 ? `${text.slice(0, 319)}…` : text}`);
                  userCount += 1;
                }
              } else if (ev.type === 'item/completed' && assistantCount < 1) {
                const item = (data.item && typeof data.item === 'object' ? data.item : data) as Record<string, unknown>;
                const kind = typeof item.type === 'string' ? item.type : '';
                if (kind === 'agentMessage' || kind === 'assistant_message' || kind === 'message') {
                  const rawText = typeof item.text === 'string'
                    ? item.text
                    : typeof item.content === 'string'
                      ? item.content
                      : '';
                  const cleaned = rawText.replace(/\s+/g, ' ').trim();
                  if (cleaned) {
                    snippets.unshift(`- Last assistant note: ${cleaned.length > 420 ? `${cleaned.slice(0, 419)}…` : cleaned}`);
                    assistantCount += 1;
                  }
                }
              }
              if (userCount >= 2 && assistantCount >= 1) break;
            }
            if (snippets.length > 0) {
              lines.push('Recent context from origin chat:', ...snippets);
            }
          } catch {
            // Origin event lookup is best-effort; keep thread reference even if unavailable.
          }
          return lines.join('\n').slice(0, 1_400);
        })();
        const launchId = randomUUID();
        const launchPayload: Omit<LaunchFromPlanInput, 'threadId'> = {
          projectId: thread.projectId,
          environmentId: environment.id,
          hostId: environment.hostId,
          rootPath,
          providerId: thread.providerId,
          planPath: cleanPlanPath,
          planTitle,
          planContent,
          isFix,
          verifyOnly,
          branchName,
          autoMode: effective.autoMode,
          plannerMode: effective.planMode,
          originContext,
        };
        pendingPlanLaunches.set(launchId, launchPayload);

        const actionText = verifyOnly
          ? `Проверить выполненный план «${planTitle}» (${cleanPlanPath}) в режиме Handoff.`
          : `Запустить план «${planTitle}» (${cleanPlanPath}) в режиме Handoff.`;
        const promptText = `@Handoff ${actionText}`;
        let spawnedThreadId = '';
        if (hasActiveHandoffRunOnCheckout(db, environment.hostId, rootPath)) {
          throw new Error('На этой рабочей папке уже запущен активный цикл Handoff. Дождитесь завершения или остановите текущий запуск.');
        }
        try {
          const spawned = await bb.sdk.threads.spawn({
            projectId: thread.projectId,
            ...(thread.sectionId ? { sectionId: thread.sectionId } : {}),
            origin: 'plugin',
            title: `HOFF · ${planTitle}`,
            environment: { type: 'reuse', environmentId: environment.id },
            ...(thread.providerId ? { providerId: thread.providerId } : {}),
            input: [
              {
                type: 'text',
                text: promptText,
                mentions: [{
                  start: 0,
                  end: 8,
                  resource: {
                    kind: 'plugin',
                    pluginId: 'aif-chat',
                    itemId: `handoff:launch/${launchId}`,
                    label: 'Handoff',
                  },
                }],
              },
              ...(originContext
                ? [{ type: 'text' as const, text: originContext, mentions: [], visibility: 'agent-only' as const }]
                : []),
            ],
          });
          spawnedThreadId = spawned.id;
          if (pendingPlanLaunches.has(launchId)) {
            pendingPlanLaunches.delete(launchId);
            await handoffCore.threadBridge.launchFromPlan({
              ...launchPayload,
              threadId: spawnedThreadId,
            });
          }
        } finally {
          pendingPlanLaunches.delete(launchId);
          if (spawnedThreadId) threadPendingPlanLaunch.delete(spawnedThreadId);
        }

        const bridgeView = handoffCore.threadBridge.view(spawnedThreadId);
        if (!bridgeView.taskId) {
          throw new Error(bridgeView.errorText || 'Не удалось привязать задачу Handoff к новой сессии.');
        }
        recordHandoffThreadLink(db, {
          handoffThreadId: spawnedThreadId,
          originThreadId: input.threadId,
          taskId: bridgeView.taskId,
          planPath: cleanPlanPath,
          planTitle,
          verifyOnly,
        });
        bb.rpc.experimental_invalidate([
          'handoff-sidebar',
          threadTag(spawnedThreadId),
          threadTag(input.threadId),
          projectTag(thread.projectId),
        ]);
        return {
          threadId: spawnedThreadId,
          taskId: bridgeView.taskId,
          status: bridgeView.taskStatus ?? 'plan_ready',
        };
      });
    },
    handoffMode: async ({ threadId }) => buildHandoffModeView(threadId),
    enableHandoff: async input => {
      const expectedGeneration = handoffCore.threadBridge.getBridgeGeneration(input.threadId);
      if (input.previous !== undefined) {
        await bb.storage.kv.set(`handoff-previous:${input.threadId}`, input.previous);
      }
      const { thread } = await armOpenThreadHandoff(input.threadId, {
        forceNew: input.forceNew,
        expectedGeneration,
      });
      const postArmGeneration = handoffCore.threadBridge.getBridgeGeneration(input.threadId);
      if (input.remember !== false) {
        const { scope, workspace } = await resolveWorkflowScope({ threadId: input.threadId });
        const writeMode = async () => {
          if (handoffCore.threadBridge.getBridgeGeneration(input.threadId) !== postArmGeneration) return;
          saveWorkflowModeRecord(scope.scopeKey, scope.projectId, 'handoff', scope.scopeLevel === 'project');
        };
        if (workspace?.hostId && workspace.path) {
          await serial(aifConfigLockKey(workspace.hostId, workspace.path), writeMode);
        } else {
          await writeMode();
        }
      }
      invalidateHandoffScope(input.threadId, thread.projectId);
      return buildHandoffModeView(input.threadId);
    },
    stopHandoff: async input => {
      const stoppedBridge = await handoffCore.threadBridge.stop(input.threadId);
      if (stoppedBridge.taskId) {
        clearManualReviewAutoReworkSchedule(db, stoppedBridge.taskId);
      }
      const originThreadId = getOriginThreadIdForHandoff(db, input.threadId);
      const invalidationTags = [
        'handoff-sidebar',
        threadTag(input.threadId),
        ...(originThreadId && originThreadId !== input.threadId ? [threadTag(originThreadId)] : []),
      ];
      if (input.toAif) {
        const { scope, workspace } = await resolveWorkflowScope({ threadId: input.threadId });
        if (input.remember === false) {
          setBounded(threadAifOverrides, input.threadId, true);
        } else {
          const writeMode = async () => {
            saveWorkflowModeRecord(scope.scopeKey, scope.projectId, 'aif', scope.scopeLevel === 'project');
          };
          if (workspace?.hostId && workspace.path) {
            await serial(aifConfigLockKey(workspace.hostId, workspace.path), writeMode);
          } else {
            await writeMode();
          }
          invalidationTags.push(projectTag(scope.projectId));
        }
        await syncThreadNeedsActivation(input.threadId, true);
      }
      if (stoppedBridge.hostId && stoppedBridge.rootPath && stoppedBridge.mode === 'stopped') {
        await flushPendingDelegationSyncForCheckout(stoppedBridge.hostId, stoppedBridge.rootPath);
      }
      bb.rpc.experimental_invalidate(invalidationTags);
      return buildHandoffModeView(input.threadId);
    },
    setThreadResearch: async input => {
      await handoffCore.threadBridge.setResearch(
        input.threadId,
        input.patch.explore ?? handoffCore.threadBridge.view(input.threadId).explore,
        input.patch.grilling !== undefined ? { grilling: input.patch.grilling } : undefined,
      );
      if (input.patch.exploreModel !== undefined) {
        const bridge = handoffCore.threadBridge.view(input.threadId);
        const key = bridge.taskId ?? (bridge.activation ? `thread:${input.threadId}:${bridge.activation}` : `thread:${input.threadId}`);
        const existing = readStoredProfile(db, 'task', [key]);
        writeStoredProfile(db, 'task', key, { ...existing, exploreModel: input.patch.exploreModel });
      }
      bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
      return buildHandoffModeView(input.threadId);
    },
    prepareHandoffDraft: async input => {
      const target = await resolveTarget({
        projectId: input.projectId,
        hostId: input.hostId,
        environmentId: input.environmentId,
        folderId: input.folderId,
        path: input.path,
      });
      const bundle = await readHandoffSettingsBundle({
        projectId: input.projectId,
        hostId: target.environment.hostId,
        path: target.environment.path,
        scope: 'project',
      });
      const draftId = randomUUID();
      const envId = target.environment.id ?? `env:${target.environment.hostId}:${target.environment.path}`;
      const record = await handoffCore.threadBridge.startDraft({
        draftId,
        projectId: input.projectId,
        environmentId: envId,
        hostId: target.environment.hostId,
        rootPath: target.environment.path,
        explore: input.research?.explore ?? bundle.effective.explore,
        grilling: input.research?.grilling ?? bundle.effective.grilling,
        autoMode: bundle.effective.autoMode,
        plannerMode: bundle.effective.planMode,
        requireMention: true,
      });
      const hasCustomExploreModel = input.research?.exploreModel !== undefined;
      const exploreModel: HandoffSelection | null = hasCustomExploreModel
        ? (input.research?.exploreModel ?? null)
        : bundle.effective.exploreModel;
      if (input.previous !== undefined || hasCustomExploreModel) {
        await bb.storage.kv.set(`handoff-draft-meta:${record.id}`, {
          ...(input.previous !== undefined ? { previous: input.previous } : {}),
          ...(hasCustomExploreModel ? { exploreModel: input.research!.exploreModel } : {}),
        });
      }
      const { seed } = await resolveSeedForThreadOrProject(null, input.projectId);
      const selected: HandoffSelection =
        bundle.effective.planner ??
        input.previous ??
        seed ??
        { providerId: 'codex', model: 'default', reasoningLevel: null, serviceTier: null };
      const view: HandoffDraft = {
        id: record.id,
        projectId: record.projectId,
        research: {
          explore: record.explore,
          grilling: record.grilling,
          exploreModel,
        },
        offered: true,
        previous: input.previous,
        selected,
      };
      return cleanRpcObject(view);
    },
    cancelHandoffDraft: async input => {
      const matchingDraftIds: string[] = [];
      if (tableExists('aifh_thread_drafts')) {
        if (input.id) {
          const rows = db
            .prepare('SELECT id FROM aifh_thread_drafts WHERE id = ?')
            .all(input.id) as Array<{ id: string }>;
          for (const r of rows) matchingDraftIds.push(r.id);
          db.prepare('DELETE FROM aifh_thread_drafts WHERE id = ?').run(input.id);
        } else {
          const rows = db
            .prepare("SELECT id FROM aifh_thread_drafts WHERE project_id = ? AND status = 'draft'")
            .all(input.projectId) as Array<{ id: string }>;
          for (const r of rows) matchingDraftIds.push(r.id);
          db.prepare("DELETE FROM aifh_thread_drafts WHERE project_id = ? AND status = 'draft'").run(input.projectId);
        }
      }
      if (input.id && !matchingDraftIds.includes(input.id)) {
        matchingDraftIds.push(input.id);
      }
      await handoffCore.threadBridge.cancelDraft(
        input.id ? { draftId: input.id } : { projectId: input.projectId },
      ).catch(() => undefined);
      for (const id of matchingDraftIds) {
        await bb.storage.kv.delete(`handoff-draft-meta:${id}`);
      }
      return { ok: true as const };
    },
    handoffDraft: async input => {
      const record = handoffCore.threadBridge.getDraft({ draftId: input.id });
      if (!record || record.projectId !== input.projectId) return null;
      const meta = await bb.storage.kv.get<{ previous?: HandoffSelection | null; exploreModel?: HandoffSelection | null }>(`handoff-draft-meta:${record.id}`);
      const bundle = await readHandoffSettingsBundle({
        projectId: input.projectId,
        hostId: record.hostId,
        path: record.rootPath,
        scope: 'project',
      }).catch(() => null);
      const { seed } = await resolveSeedForThreadOrProject(null, input.projectId);
      const resolvedExploreModel =
        meta && 'exploreModel' in meta && meta.exploreModel !== undefined
          ? meta.exploreModel
          : (bundle?.effective.exploreModel ?? null);
      const selected: HandoffSelection =
        bundle?.effective.planner ??
        meta?.previous ??
        seed ??
        { providerId: 'codex', model: 'default', reasoningLevel: null, serviceTier: null };
      const view: HandoffDraft = {
        id: record.id,
        projectId: record.projectId,
        research: {
          explore: record.explore,
          grilling: record.grilling,
          exploreModel: resolvedExploreModel,
        },
        offered: true,
        previous: meta?.previous ?? null,
        selected,
      };
      return cleanRpcObject(view);
    },
    handoffSettings: async input => buildHandoffSettingsView(input),
    setHandoffSettings: async input => {
      const bundle = await readHandoffSettingsBundle(input);
      const permissions = computeSettingsPermissions(
        input.scope,
        bundle.uiStatus,
        bundle.stopping,
        bundle.manualReviewRequired,
      );
      const inheritKeys = [
        ...(input.inherit ? [input.inherit] : []),
        ...(input.inheritKeys ?? []),
      ];
      const patchEntries = Object.entries(input.patch).filter(([, v]) => v !== undefined) as Array<[keyof HandoffSettings, unknown]>;
      const touchedKeys = new Set<keyof HandoffSettings>([
        ...patchEntries.map(([k]) => k),
        ...inheritKeys,
      ]);
      const roleKeySet = new Set<string>(HANDOFF_ROLE_KEYS);
      for (const key of touchedKeys) {
        if (roleKeySet.has(key)) {
          if (!permissions.canEditRoles) {
            throw new Error(permissions.lockReason ?? 'Смена моделей ролей сейчас недоступна.');
          }
        } else if (key === 'planMode') {
          if (!permissions.canEditPlanMode) {
            throw new Error(permissions.lockReason ?? 'В текущем Run режим плана можно изменить только до планирования.');
          }
        } else if (!permissions.canEditCycle) {
          throw new Error(permissions.lockReason ?? 'Структура цикла зафиксирована для текущего Run.');
        }
      }

      const storageKey =
        input.scope === 'global'
          ? ''
          : input.scope === 'project'
            ? bundle.scopeKey
            : bundle.task?.id ?? bundle.preTaskKey ?? (input.threadId ? `thread:${input.threadId}` : '');
      if (input.scope === 'task' && !storageKey) {
        throw new Error('Для настроек задачи укажите threadId.');
      }

      const changedRoleKeys = [...touchedKeys].filter((k): k is HandoffRoleKey => roleKeySet.has(k));
      let touchedThreadIds: string[] = [];
      let wakeForAutoMode = false;

      const applyHandoffSettingsWrite = async () => {
        // Re-read current stored overrides under the shared checkout lock so concurrent auto-apply or
        // delegation sync cannot clobber or be clobbered by manual Handoff settings.
        const currentStored =
          input.scope === 'project'
            ? readStoredProfile(db, 'project', [storageKey])
            : bundle.overrides;
        const nextOverrides: Record<string, unknown> = { ...currentStored };
        for (const key of inheritKeys) {
          delete nextOverrides[key];
        }
        for (const [key, val] of patchEntries) {
          nextOverrides[key] = val;
        }
        writeStoredProfile(db, input.scope, storageKey, nextOverrides as HandoffProfile);
        if (input.scope === 'project' && touchedKeys.size > 0) {
          await recordManualHandoffKeys(storageKey, [...touchedKeys]);
        }

        if (input.scope === 'task' && bundle.task) {
          if (changedRoleKeys.length > 0) {
            clearTaskActiveRuntimeSelection(bundle.task.id);
            clearTaskRuntimeLimitSnapshot(bundle.task.id);
          }
          const taskPatch: Record<string, unknown> = {};
          if (touchedKeys.has('autoMode')) taskPatch.autoMode = nextOverrides.autoMode ?? bundle.projectEffective.autoMode;
          if (touchedKeys.has('planMode')) taskPatch.plannerMode = nextOverrides.planMode ?? bundle.projectEffective.planMode;
          if (touchedKeys.has('runPlanImprove')) taskPatch.runPlanImprove = nextOverrides.runPlanImprove ?? bundle.projectEffective.runPlanImprove;
          if (touchedKeys.has('runPostVerify')) taskPatch.runPostVerify = nextOverrides.runPostVerify ?? bundle.projectEffective.runPostVerify;
          if (touchedKeys.has('skipReview')) taskPatch.skipReview = nextOverrides.skipReview ?? bundle.projectEffective.skipReview;
          if (touchedKeys.has('maxReviewIterations')) taskPatch.maxReviewIterations = nextOverrides.maxReviewIterations ?? bundle.projectEffective.maxReviewIterations;
          if (Object.keys(taskPatch).length > 0) {
            setTaskFields(bundle.task.id, { ...taskPatch, updatedAt: new Date().toISOString() });
            if (touchedKeys.has('autoMode') && bundle.task.status === 'plan_ready' && taskPatch.autoMode === true) {
              wakeForAutoMode = true;
            }
          }
        } else if (input.scope === 'project' && bundle.projectId && changedRoleKeys.length > 0) {
          touchedThreadIds = clearPausedTaskRoleOverridesForProject(db, bundle.projectId, changedRoleKeys);
        }
      };

      if (input.scope === 'project' && bundle.workspace?.hostId && bundle.workspace.path) {
        await serial(aifConfigLockKey(bundle.workspace.hostId, bundle.workspace.path), applyHandoffSettingsWrite);
      } else {
        await applyHandoffSettingsWrite();
      }
      if (wakeForAutoMode) {
        await handoffCore.wake('settings_auto_mode');
      }

      writeHandoffLog('info', '[handoff:rpc]', 'Updated handoffSettings', {
        scope: input.scope,
        keys: [...touchedKeys],
        taskId: bundle.task?.id ?? null,
      });

      const extraTags = ['handoff-settings', ...touchedThreadIds.map(threadTag)];
      for (const tid of touchedThreadIds) {
        const linkedOrigin = getOriginThreadIdForHandoff(db, tid);
        if (linkedOrigin) extraTags.push(threadTag(linkedOrigin));
      }
      invalidateHandoffScope(bundle.threadId, bundle.projectId, extraTags);
      return buildHandoffSettingsView(input);
    },
  });
  type LiveRootEntry = { hostId: string; root: string; refs: number; retriedAt: number; init?: Promise<void> };
  const liveRoots = new Map<string, LiveRootEntry>();
  // A loss within this window of the last retry counts as consecutive: give up instead of looping.
  const RETRY_WINDOW_MS = 60_000;
  const mayRetry = (live: { retriedAt: number }) => !live.retriedAt || Date.now() - live.retriedAt >= RETRY_WINDOW_MS;
  const liveKey = (hostId: string, root: string) => `${hostId}:${root}`;
  const errMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const invalidateRoot = (hostId: string, root: string) => {
    const caseInsensitive = getCachedHostCaseInsensitive(hostId);
    for (const [key, item] of workspaceProbeCache) {
      if (sameWorkspaceDir(item.path, root, caseInsensitive)) workspaceProbeCache.delete(key);
    }
    const threadIds = new Set<string>();
    cache.invalidate(key => {
      let match = false;
      try {
        const parts: unknown = JSON.parse(key);
        // Match by canonical root: the signal's hostId and environment.hostId may name the same daemon differently.
        match = Array.isArray(parts) && typeof parts[2] === 'string' && sameWorkspaceDir(parts[2], root, caseInsensitive);
      } catch { /* Keys that are not JSON arrays cannot belong to a project root. */ }
      if (match) for (const id of watchers.get(key) ?? []) threadIds.add(id);
      return match;
    });
    if (tableExists('aif_active_plan_workers')) {
      try {
        const rk = normalizeWorkspaceDir(root, caseInsensitive);
        const workerRows = db
          .prepare('SELECT parent_thread_id, origin_thread_id FROM aif_active_plan_workers WHERE host_id = ? AND root_key = ?')
          .all(hostId, rk) as Array<{ parent_thread_id: string; origin_thread_id: string | null }>;
        for (const row of workerRows) {
          if (row.parent_thread_id) threadIds.add(row.parent_thread_id);
          if (row.origin_thread_id) threadIds.add(row.origin_thread_id);
        }
      } catch {}
    }
    if (handoffCore) {
      for (const pid of handoffCore.threadBridge.listActiveParentThreadIds()) {
        const hv = handoffCore.threadBridge.view(pid);
        if (hv.rootPath && sameWorkspaceDir(hv.rootPath, root, caseInsensitive)) {
          threadIds.add(pid);
          const originId = getOriginThreadIdForHandoff(db, pid);
          if (originId) threadIds.add(originId);
        }
      }
    }
    bb.log.debug(`aif-chat: files changed root=${root} hostId=${hostId} threads=${threadIds.size}`);
    if (threadIds.size) bb.rpc.experimental_invalidate([...threadIds].map(threadTag));
  };
  const rewatch = (hostId: string, root: string) => {
    host.call('watch', { root }, { hostId }).catch(error => bb.log.warn(`aif-chat: watch retry failed root=${root}: ${errMessage(error)}`));
  };
  const offFilesChanged = host.experimental_onSignal('filesChanged', ({ hostId, payload }) => invalidateRoot(hostId, payload.root));
  const offWatchLost = host.experimental_onSignal('watchLost', ({ hostId, payload }) => {
    bb.log.warn(`aif-chat: watch lost root=${payload.root} reason=${payload.reason}`);
    invalidateRoot(hostId, payload.root);
    const live = [...liveRoots.values()].find(entry => entry.root === payload.root);
    if (!live) return;
    if (!mayRetry(live)) { bb.log.warn(`aif-chat: watch lost again root=${payload.root}; staying unwatched`); return; }
    live.retriedAt = Date.now();
    rewatch(live.hostId, payload.root);
  });
  const offWorkerExit = host.experimental_onWorkerExit(({ hostId }) => {
    bb.log.warn(`aif-chat: host worker exited hostId=${hostId}`);
    for (const live of liveRoots.values()) {
      // Same hostId caveat as invalidateRoot; a redundant watch call is a no-op on a healthy host.
      invalidateRoot(hostId, live.root);
      if (!mayRetry(live)) continue;
      live.retriedAt = Date.now();
      rewatch(hostId, live.root);
    }
  });
  const attachThreadWatch = (read: unknown, signal: AbortSignal) => {
    if (!read || typeof read !== 'object' || !('input' in read)) return;
    const input = (read as { input?: unknown }).input;
    if (!input || typeof input !== 'object' || !('threadId' in input)) return;
    const threadId = (input as { threadId?: unknown }).threadId;
    if (typeof threadId !== 'string') return;
    void (async () => {
      const { environment } = await context(threadId);
      if (signal.aborted || disposed) return;
      const root = environment.path!;
      const hostId = environment.hostId;
      const key = liveKey(hostId, root);
      let live = liveRoots.get(key);
      if (!live) {
        const entry: LiveRootEntry = { hostId, root, refs: 0, retriedAt: 0 };
        liveRoots.set(key, entry);
        live = entry;
        entry.init = host.call('watch', { root }, { hostId }).then(
          () => {
            entry.retriedAt = 0;
            entry.init = undefined;
          },
          error => {
            if (liveRoots.get(key) === entry) {
              liveRoots.delete(key);
            }
            throw error;
          },
        );
      }
      live.refs += 1;
      if (live.init) {
        try {
          await live.init;
          bb.log.debug(`aif-chat: watch on root=${root} hostId=${hostId} refs=${live.refs}`);
        } catch (error) {
          live.refs = Math.max(0, live.refs - 1);
          if (live.refs === 0 && liveRoots.get(key) === live) {
            liveRoots.delete(key);
          }
          bb.log.warn(`aif-chat: watch failed root=${root}: ${errMessage(error)}`);
          return;
        }
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const entry = liveRoots.get(key);
        if (!entry) return;
        entry.refs -= 1;
        bb.log.debug(`aif-chat: watch release root=${root} refs=${entry.refs}`);
        if (entry.refs > 0) return;
        liveRoots.delete(key);
        host.call('unwatch', { root }, { hostId }).catch(error => { if (!disposed) bb.log.warn(`aif-chat: unwatch failed root=${root}: ${errMessage(error)}`); });
      };
      signal.addEventListener('abort', release, { once: true });
      if (signal.aborted || disposed) release();
    })().catch(error => bb.log.warn(`aif-chat: status watch failed threadId=${threadId}: ${errMessage(error)}`));
  };
  bb.rpc.experimental_whileWatched('status', attachThreadWatch);
  bb.rpc.experimental_whileWatched('handoffStatus', attachThreadWatch);
  bb.agents.registerTool({
    name: 'aif_chat_status',
    description: 'Read AI Factory versions, installed extensions, selected plan progress and QA reports in this thread. Returns a previewDirective for a live workflow card. Does not run workflow commands, tests or update installations. phase is agent-declared, not a QA verdict.',
    experimental_alwaysListed: true,
    parameters: z.object({
      target: z.string().max(1000).describe('Optional project-relative path to an active plan or OpenSpec change (never a scout or research report like .ai-factory/scout/... or RESEARCH.md). Omit when no plan exists.').optional(),
      phase: phaseSchema.describe('Current workflow phase reached (agent-declared).').optional(),
    }).strict(),
    presentation: { label: { pending: 'Читаю статус AI Factory', completed: 'Статус AI Factory' } },
    async execute(input, ctx) {
      const result = await show({ threadId: ctx.threadId, target: input.target ?? '', phase: input.phase ?? 'unknown' });
      const linkedRow = getLatestLinkedHandoffRowForOrigin(db, ctx.threadId);
      const linkedHandoff = linkedRow
        ? buildHandoffLinkedRunView(db, linkedRow, handoffCore.threadBridge.view(linkedRow.handoff_thread_id))
        : null;
      return JSON.stringify({ previewDirective: result.previewDirective, versions: result.snapshot.versions, profile: result.snapshot.profile,
        target: result.snapshot.target?.path ?? null, progress: result.snapshot.target ? { completed: result.snapshot.target.tasks.filter(t => t.done).length, total: result.snapshot.target.tasks.length } : null,
        chatPlan: result.snapshot.chatPlan ?? null,
        awaitingUser: !!(result.snapshot.pendingConfirmation || result.snapshot.pendingQuestions),
        checks: result.snapshot.checks, diagnostics: result.snapshot.diagnostics,
        ...(linkedHandoff ? { linkedHandoff: {
          threadId: linkedHandoff.handoffThreadId,
          taskId: linkedHandoff.taskId,
          status: linkedHandoff.status,
          planPath: linkedHandoff.planPath,
          planTitle: linkedHandoff.planTitle,
          branchName: linkedHandoff.branchName,
          checklistProgress: linkedHandoff.checklistProgress,
          needsAttention: linkedHandoff.needsAttention,
          attentionReason: linkedHandoff.attentionReason,
          summary: linkedHandoff.summary ? linkedHandoff.summary.slice(0, 1_500) : null,
        } } : {}) });
    },
  });
  bb.agents.registerTool({
    name: 'handoff_start',
    description: 'Check or advance Handoff intake on this thread after explore/grilling or brief submission.',
    experimental_alwaysListed: true,
    parameters: z.object({
      reason: z.string().max(500).optional(),
    }).strict(),
    presentation: { label: { pending: 'Запуск Handoff', completed: 'Handoff запущен' } },
    async execute(_input, ctx) {
      const view = await handoffCore.threadBridge.ensureIntake(ctx.threadId);
      return JSON.stringify({
        mode: view.mode,
        status: view.taskStatus,
        taskId: view.taskId,
        route: view.route,
      });
    },
  });
  const NON_NATIVE_QUESTION_HINT = 'Когда задаёшь пользователю вопросы с вариантами выбора, вызывай MCP-тул `bb-bridge:AskUserQuestion` (если доступен), вместо встроенного `ask_question` или нумерованного текстового списка.';
  const withQuestionHint = (base: string, ctx: { provider?: { id?: string; capabilities?: { supportsNativeUserQuestion?: boolean } } }) =>
    base && ctx.provider?.id && ctx.provider.capabilities?.supportsNativeUserQuestion === false
      ? `${base}\n${NON_NATIVE_QUESTION_HINT}`
      : base;
  bb.agents.configure(ctx => {
    if (!enabled) return { tools: [], skills: [], instructions: '' };
    if (ctx.thread.parentThreadId !== null) {
      const isHandoffWorker =
        !!db.prepare('SELECT 1 FROM aifh_runtime_calls WHERE bb_thread_id = ? LIMIT 1').get(ctx.thread.id) ||
        !!db.prepare('SELECT 1 FROM aifh_recovery_fixes WHERE child_thread_id = ? LIMIT 1').get(ctx.thread.id);
      if (isHandoffWorker) {
        return { tools: [], skills: [], instructions: '' };
      }
      return { tools: [], skills: [], instructions: '' };
    }
    const linkedRow = getLatestLinkedHandoffRowForOrigin(db, ctx.thread.id);
    const linkedContext = linkedRow
      ? (() => {
          const linkedView = buildHandoffLinkedRunView(db, linkedRow, handoffCore.threadBridge.view(linkedRow.handoff_thread_id));
          return linkedView ? formatLinkedHandoffAgentContext(linkedView) : '';
        })()
      : '';
    const appendLinked = (base: string) =>
      linkedContext ? (base ? `${base}\n\n${linkedContext}` : linkedContext) : base;
    const bridgeView = handoffCore.threadBridge.view(ctx.thread.id);
    const ownHandoffActive =
      (bridgeView.mode !== 'off' &&
        bridgeView.taskStatus !== 'verified' &&
        !(bridgeView.mode === 'stopped' && linkedContext)) ||
      threadPendingPlanLaunch.has(ctx.thread.id);
    if (ownHandoffActive && !threadExplicitAifMention.has(ctx.thread.id)) {
      const instructions = bridgeView.mode !== 'off'
        ? handoffCore.threadBridge.instructions(ctx.thread.id, {
            providerId: ctx.provider?.id ?? null,
            supportsNativeUserQuestion: ctx.provider?.capabilities?.supportsNativeUserQuestion ?? null,
            nativeGrilling: null,
          })
        : 'Запущен цикл Handoff по готовому плану. Координатор ведёт задачу в фоне; коротко подтверди запуск и не начинай планирование или реализацию самостоятельно.';
      return { tools: ['handoff_start'], skills: [], instructions };
    }
    let modeOn = false;
    try {
      const envId = ctx.environment?.id ?? null;
      const isWorktree = (envId ? environmentWorktreeFlags.get(envId) : undefined) ?? threadWorktreeFlags.get(ctx.thread.id) ?? false;
      const loc: ScopeLocation = {
        projectId: ctx.project.id,
        hostId: isWorktree ? null : (ctx.host?.id ?? null),
        path: isWorktree ? null : (ctx.environment?.path ?? null),
        sectionId: threadSectionIds.get(ctx.thread.id) ?? null,
      };
      const lookupKeys = scopeLookupKeys(loc);
      const resolved = resolveEffectiveWorkflowMode(
        { projectId: ctx.project.id, scopeKey: lookupKeys[0]!, scopeLevel: lookupKeys.length > 1 ? 'section' : 'project', lookupKeys },
        readStoredWorkflowMode,
        getMode(ctx.project.id),
      );
      const override = threadAifOverrides.get(ctx.thread.id);
      modeOn = override ?? (resolved.mode === 'aif');
      if (ctx.environment === null) {
        bb.log.debug(`aif-chat: agents.configure hostless fallback threadId=${ctx.thread.id} projectId=${ctx.project.id} modeOn=${modeOn}`);
      }
    } catch (error) { bb.log.warn(`aif-chat: aif-mode read failed projectId=${ctx.project.id}: ${error instanceof Error ? error.message : String(error)}`); }
    if (!shouldContribute({ enabled, modeOn, parentThreadId: ctx.thread.parentThreadId })) {
      if (enabled && !ctx.thread.parentThreadId && threadPanelSkills.has(ctx.thread.id)) {
        return {
          tools: ['aif_chat_status'],
          skills: [...PLUGIN_SKILLS],
          instructions: appendLinked(threadExplicitAifMention.has(ctx.thread.id) ? withQuestionHint(AIF_SYSTEM_INSTRUCTIONS, ctx) : ''),
        };
      }
      return { tools: [], skills: [], instructions: linkedContext };
    }
    addBounded(threadHasAifContext, ctx.thread.id);
    threadNeedsActivation.delete(ctx.thread.id);
    return { tools: ["aif_chat_status"], skills: [...PLUGIN_SKILLS], instructions: appendLinked(withQuestionHint(AIF_SYSTEM_INSTRUCTIONS, ctx)) };
  });
  bb.ui.registerMentionProvider({
    id: AIF_MENTION.provider,
    label: 'AI Factory',
    search: ({ query, experimental_signal }) => {
      if (experimental_signal.aborted) {
        bb.log.debug(`aif-chat: mention search aborted provider=${AIF_MENTION.provider}`);
        return [];
      }
      if (!enabled) return [];
      return aifMentionItems(query);
    },
    resolve: itemId => {
      if (itemId !== AIF_MENTION.id) throw new Error('Неизвестное упоминание AI Factory.');
      bb.log.info('aif-chat: aif-mode mention resolved');
      return { context: aifModeInstructions() };
    },
  });
  bb.ui.registerMentionProvider({
    id: 'handoff',
    label: 'Handoff',
    search: ({ query, threadId, experimental_signal }) => {
      if (experimental_signal.aborted) {
        bb.log.debug(`aif-chat: mention search aborted provider=handoff threadId=${threadId ?? 'none'}`);
        return [];
      }
      if (!enabled || !threadId) return [];
      const bridge = handoffCore.threadBridge.view(threadId);
      if (!bridge.activation || bridge.mode === 'off') return [];
      const q = query.trim().toLowerCase();
      if (q && !'handoff'.startsWith(q) && !'хэндофф'.startsWith(q)) return [];
      return [{ id: `${threadId}/${bridge.activation}`, title: 'Handoff', subtitle: 'Автономный цикл разработки Handoff', icon: 'Workflow' }];
    },
    resolve: itemId => {
      if (itemId.startsWith('launch/')) {
        return { context: 'Запущен цикл Handoff по готовому плану. Координатор ведёт задачу в фоне; коротко подтверди запуск и не начинай планирование или реализацию самостоятельно.' };
      }
      if (itemId.startsWith('draft/')) {
        const draftId = itemId.slice('draft/'.length);
        const draft = handoffCore.threadBridge.getDraft({ draftId });
        if (!draft) throw new Error('Черновик Handoff не найден или устарел.');
        return { context: 'Запущен режим Handoff (черновик нового треда).' };
      }
      const slash = itemId.indexOf('/');
      if (slash > 0) {
        const threadId = itemId.slice(0, slash);
        const bridge = handoffCore.threadBridge.view(threadId);
        if (bridge.mode !== 'off') {
          return { context: handoffCore.threadBridge.instructions(threadId) || 'Запущен режим Handoff.' };
        }
      }
      throw new Error('Неизвестное упоминание Handoff.');
    },
  });
  // Parallel /aif-implement: the git and spawn steps run here and on the folder's machine, so no path or JSON ever
  // passes through the coordinator's shell (PowerShell, quoting, `git status` output copied by hand).
  async function parallelCommand(command: 'spawn-worker' | 'bring-back', threadId: string, target: string, options: Record<string, string>) {
    const { thread, environment } = await context(threadId);
    const root = environment.path!, hostId = environment.hostId;
    const planName = (target.split(/[\\/]/).pop() ?? 'plan').replace(/\.md$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '').slice(0, 60) || 'plan';
    if (command === 'spawn-worker') {
      // Models write `task-1`, `Task 1` or `#1`: keep only the number.
      const task = options['--task']?.trim().replace(/^(?:task[\s#_-]?|#)(?=\d)/i, ''), brief = options['--brief'];
      if (!target) throw new Error('Укажите план: --target <путь>.');
      if (!/^\d{1,6}(?:\.\d{1,6}){0,5}$/.test(task ?? '')) throw new Error('Укажите номер задачи: --task <id> (например 3 или 1.2).');
      if (!brief) throw new Error('Укажите файл задания: --brief <файл>.');
      const state = await host.call('delegation', { root }, { hostId });
      if (state.choice.mode !== 'bb') throw new Error('Делегирование кода выключено: выполняйте задачи сами.');
      const choice = state.choice;
      const recoveryFixThread = db
        .prepare('SELECT 1 FROM aifh_recovery_fixes WHERE child_thread_id = ? LIMIT 1')
        .get(threadId);
      if (recoveryFixThread) {
        bb.log.warn(`aif-chat: spawn-worker blocked inside Handoff recovery-fix thread threadId=${threadId}`);
        throw new Error('Этот тред запущен как Handoff Recovery Fix: правьте код напрямую в этом треде без spawn-worker.');
      }
      const handoffCall = db
        .prepare(
          'SELECT call_id, task_id, workflow_kind, provider_id, model FROM aifh_runtime_calls WHERE bb_thread_id = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(threadId) as
        | { call_id: string; task_id: string; workflow_kind: string; provider_id: string; model: string }
        | undefined;
      if (handoffCall) {
        const wf = handoffCall.workflow_kind;
        const alwaysDirectStage =
          wf === 'verify-fix' ||
          wf === 'implementer-rework' ||
          wf === 'rework' ||
          wf === 'implementer_checklist_sync' ||
          wf === 'verifier' ||
          wf === 'reviewer' ||
          wf === 'review-security' ||
          wf === 'review-gate' ||
          wf === 'planner' ||
          wf === 'improver' ||
          wf === 'plan-checker';
        let blockReason: string | null = alwaysDirectStage ? `stage=${wf}` : null;
        if (!blockReason && wf === 'implementer') {
          const hTask = findTaskById(handoffCall.task_id);
          const priorFinishedRow = db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM aifh_runtime_calls WHERE task_id = ? AND workflow_kind = 'implementer' AND call_id != ? AND state IN ('completed', 'failed')",
            )
            .get(handoffCall.task_id, handoffCall.call_id) as { cnt: number } | undefined;
          const priorFinished = priorFinishedRow?.cnt ?? 0;
          const differsFromDelegated =
            handoffCall.provider_id !== choice.providerId ||
            handoffCall.model !== choice.model;
          if (hTask?.reworkRequested || priorFinished > 0 || differsFromDelegated) {
            blockReason = hTask?.reworkRequested
              ? 'reworkRequested'
              : priorFinished > 0
                ? `priorFinishedImplementerCalls=${priorFinished}`
                : `model=${handoffCall.provider_id}/${handoffCall.model}`;
          }
        }
        if (blockReason) {
          bb.log.warn(
            `aif-chat: spawn-worker blocked inside Handoff direct-execution thread threadId=${threadId} workflowKind=${wf} provider=${handoffCall.provider_id} model=${handoffCall.model} reason=${blockReason}`,
          );
          throw new Error(
            `Этот тред запущен как фиксер или доработка Handoff (${handoffCall.provider_id}/${handoffCall.model}): правьте код напрямую в этом треде без spawn-worker.`,
          );
        }
      }
      // The setting is read at each launch: a coordinator still following the parallel block after the owner turned it off must not spawn.
      if (!choice.parallel) throw new Error('Параллельный режим выключен: перечитайте блок в .ai-factory/skill-context/aif-implement/SKILL.md и работайте одним исполнителем.');
      // BB's own record, not a list kept here: every unarchived child this plugin spawned under the chat counts — renamed,
      // restored from the archive or started by an older version — and a failed write can never lose a live worker.
      let workers: Awaited<ReturnType<typeof bb.sdk.threads.list>>;
      try {
        workers = await listAllThreads(
          { parentThreadId: threadId, originPluginId: 'aif-chat', archived: false, includeHidden: true },
          { label: 'spawn-worker', requireComplete: true },
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        bb.log.warn(
          `aif-chat: spawn-worker refused due to incomplete thread list threadId=${threadId} reason=${reason}`,
        );
        throw new Error(`Не удалось подтвердить число запущенных исполнителей: ${reason}. Запуск отменён, повторите позже.`);
      }
      const running = workers.filter(t => !isThreadArchived(t) && t.environmentId !== thread.environmentId);
      if (running.length >= choice.parallel) throw new Error(`Уже запущено исполнителей: ${running.length} из ${choice.parallel}. Дождитесь их, перенесите результат и архивируйте (bb thread archive <id>), затем запускайте следующих.`);
      const { text } = await host.call('readBrief', { path: brief, root }, { hostId });
      const { sha } = await host.call('headCommit', { root }, { hostId });
      // A fresh suffix per launch: a retry never collides with a copy BB has not removed yet.
      const name = `${planName}-${task}-${randomUUID().slice(0, 8)}`;
      const prompt = `${text.trim()}\n\nYou work in your own copy of the project: the folder BB opened this thread in. Before any change run \`git rev-parse --show-toplevel\`; if it fails, \`cd\` into that folder first. The copy already holds the coordinator's uncommitted work from earlier tasks: \`git status\` shows it as changes. Keep it. Change files only: do not run git commands that change the index or the history (\`git add\`, \`rm\`, \`mv\`, \`stash\`, \`reset\`, \`checkout\`, \`restore\`, \`commit\`); the coordinator takes your changes from the files. If dependencies are missing, install them first. Do not commit.`;
      const spawned = await bb.sdk.threads.spawn({
        projectId: thread.projectId, origin: 'plugin', title: `AIF · ${planName} · ${task}`, prompt,
        environment: { type: 'provider', environmentProviderId: WORKTREE_PROVIDER_ID, inputs: { basePath: root, name, ref: sha, seed: true }, machine: { type: 'existing', hostId } },
        parentThreadId: threadId, lifecycleOwnerThreadId: threadId, parentNotifications: 'off',
        providerId: choice.providerId, model: choice.model,
        ...(choice.reasoning ? { reasoningLevel: choice.reasoning } : {}),
        // The worker never inherits the coordinator's tier: the Code role's tier, or default.
        serviceTier: choice.tier || 'default',
        // Without a source BB drops the provider and model and starts the provider's default one.
        executionInputSources: { providerId: 'explicit', model: 'explicit',
          ...(choice.reasoning ? { reasoningLevel: 'explicit' as const } : {}), serviceTier: 'explicit' },
      });
      bb.log.info(`aif-chat: worker spawned threadId=${threadId} worker=${spawned.id} task=${task} sha=${sha.slice(0, 12)} running=${running.length + 1}/${choice.parallel}`);
      const workerCaseInsensitive = await resolveHostCaseInsensitive(hostId);
      const workerRootKey = normalizeWorkspaceDir(root, workerCaseInsensitive);
      recordActivePlanWorker(db, {
        workerThreadId: spawned.id,
        parentThreadId: threadId,
        hostId,
        rootKey: workerRootKey,
        planPath: normalizeCheckTarget(target),
        workerTitle: `AIF · ${planName} · ${task}`,
      });
      invalidateCheckoutWatchers(hostId, workerRootKey);
      const data = { id: spawned.id, task, name, sha };
      return { ok: true, data, text: `Исполнитель задачи ${task}: ${spawned.id}` };
    }
    const workerId = options['--worker'];
    if (!/^[\w-]{1,200}$/.test(workerId ?? '')) throw new Error('Укажите исполнителя: --worker <id треда>.');
    const worker = await bb.sdk.threads.get({ threadId: workerId });
    if (worker.parentThreadId !== threadId) throw new Error(`Тред ${workerId} не исполнитель этого чата.`);
    if (!worker.environmentId) throw new Error(`У исполнителя ${workerId} нет рабочей среды.`);
    const env = await bb.sdk.environments.get({ environmentId: worker.environmentId });
    if (env.environmentProviderId !== WORKTREE_PROVIDER_ID || env.hostId !== hostId || !env.path) throw new Error(`Исполнитель ${workerId} работает не в копии AI Factory на этой машине.`);
    const result = await host.call('bringBack', { root, copy: env.path }, { hostId });
    bb.log.info(`aif-chat: bring-back threadId=${threadId} worker=${workerId} applied=${result.applied} files=${result.files.length}`);
    const text = result.applied ? `Перенесено файлов: ${result.files.length}\n${result.files.join('\n')}`
      : result.empty ? 'Исполнитель ничего не изменил.'
      : result.partial ? `Запись прервалась, и эти файлы не удалось вернуть как было: ${result.files.join(', ')}\n${result.error}`
      : `Патч не ложится, рабочая папка не изменена:\n${result.error}`;
    return { ok: result.applied || !!result.empty, data: result, text };
  }
  async function spawnChecker(threadId: string, roleRaw: string | undefined, target: string, brief: string | undefined) {
    if (roleRaw !== 'verify' && roleRaw !== 'review') throw new Error('Укажите роль проверки: --role verify или --role review.');
    const role: CheckerRole = roleRaw;
    if (!brief?.trim()) throw new Error('Укажите файл задания: --brief <файл>.');
    const handoffCheckerCall = db
      .prepare(
        'SELECT workflow_kind, provider_id, model FROM aifh_runtime_calls WHERE bb_thread_id = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(threadId) as
      | { workflow_kind: string; provider_id: string; model: string }
      | undefined;
    if (
      handoffCheckerCall &&
      (handoffCheckerCall.workflow_kind === 'verifier' ||
        handoffCheckerCall.workflow_kind === 'reviewer' ||
        handoffCheckerCall.workflow_kind === 'review-security' ||
        handoffCheckerCall.workflow_kind === 'review-gate')
    ) {
      const reason = `Этот тред уже запущен координатором Handoff как проверяющий (${handoffCheckerCall.workflow_kind}): выполните проверку напрямую в этом треде.`;
      bb.log.info(
        `aif-chat: spawn-checker short-circuited inside Handoff checker thread threadId=${threadId} workflowKind=${handoffCheckerCall.workflow_kind} role=${role}`,
      );
      return { exitCode: 0, data: { delegated: false as const, role, reason }, text: reason };
    }
    const { thread, environment } = await context(threadId);
    const root = environment.path!, hostId = environment.hostId;
    const state = await host.call('delegation', { root }, { hostId });
    const choice = state[role];
    if (choice.mode !== 'bb') {
      const reason = 'Делегирование роли не настроено: выполните проверку в этом чате.';
      return { exitCode: 0, data: { delegated: false as const, role, reason }, text: reason };
    }
    const toggle = await readCheckerToggle(environment);
    if (!toggle[role]) {
      const reason = 'Делегирование роли временно выключено переключателем: выполните проверку в этом чате.';
      return { exitCode: 0, data: { delegated: false as const, role, reason }, text: reason };
    }
    const { text } = await host.call('readBrief', { path: brief, root }, { hostId });
    const label = target.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 60).trim() || (role === 'verify' ? 'plan' : 'changes');
    const title = `AIF ${role} · ${label}`;
    const prompt = `${text.trim()}\n\nYou are the delegated read-only ${role} worker in the shared workspace. Do NOT edit, create or delete files, do NOT commit, push or switch branches, and do NOT call spawn-checker or spawn child threads to delegate again. Execute the full /aif-${role} check directly and end with the complete report followed by the single final aif-gate-result fenced JSON block.`;
    const spawned = await bb.sdk.threads.spawn({
      projectId: thread.projectId, origin: 'plugin', title, prompt,
      environment: { type: 'reuse', environmentId: environment.id },
      parentThreadId: threadId, lifecycleOwnerThreadId: threadId, parentNotifications: 'off',
      providerId: choice.providerId, model: choice.model,
      ...(choice.reasoning ? { reasoningLevel: choice.reasoning } : {}),
      serviceTier: choice.tier || 'default',
      executionInputSources: {
        providerId: 'explicit', model: 'explicit',
        ...(choice.reasoning ? { reasoningLevel: 'explicit' as const } : {}),
        serviceTier: 'explicit',
      },
    });
    bb.log.info(`aif-chat: checker spawned threadId=${threadId} checker=${spawned.id} role=${role}`);
    if (target.trim().endsWith('.md')) {
      const checkerCaseInsensitive = await resolveHostCaseInsensitive(hostId);
      const checkerRootKey = normalizeWorkspaceDir(root, checkerCaseInsensitive);
      recordActivePlanWorker(db, {
        workerThreadId: spawned.id,
        parentThreadId: threadId,
        hostId,
        rootKey: checkerRootKey,
        planPath: normalizeCheckTarget(target),
        workerTitle: title,
      });
      invalidateCheckoutWatchers(hostId, checkerRootKey);
    }
    return { exitCode: 0, data: { delegated: true as const, id: spawned.id, role, title }, text: `Проверяющий (${role}): ${spawned.id}` };
  }
  bb.cli.register({
    name: 'aif-chat', summary: 'AI Factory versions, live workflow card and read-only plan/check progress',
    commands: [...['status', 'show', 'save-plan', 'mark-verified', 'check-updates', 'reset', 'reset-dispatch'].map(name => ({ name, summary: name === 'show' ? 'Show a live chat card' : name, usage: `bb plugin run aif-chat ${name} [--thread <id>] [--target <path>] [--phase <phase>] [--json]` })),
      { name: 'spawn-worker', summary: 'Start a parallel worker on its own copy of the project', usage: 'bb plugin run aif-chat spawn-worker --target <plan> --task <id> --brief <file> [--json]' },
      { name: 'spawn-checker', summary: 'Start an independent read-only verify or review subthread in this workspace', usage: 'bb plugin run aif-chat spawn-checker --role verify|review --brief <file> [--target <label>] [--json]' },
      { name: 'bring-back', summary: 'Apply a parallel worker\'s changes to this workspace', usage: 'bb plugin run aif-chat bring-back --worker <thread id> [--json]' },
      { name: 'wait-worker', summary: 'Wait up to 90 s for a worker of this chat, with no gap between calls', usage: 'bb plugin run aif-chat wait-worker --worker <thread id> [--after <seq>] [--json]' }],
    async run(argv, ctx) {
      try {
        const [command = 'help', ...args] = argv;
        if (command === 'help' || command === '--help') return { exitCode: 0, stdout: 'bb plugin run aif-chat status|show|save-plan|mark-verified|check-updates|reset|reset-dispatch|spawn-worker|spawn-checker|bring-back|wait-worker [--thread ID] [--target PATH] [--phase explore|plan|improve|implement|verify|fix|done] [--json]' };
        const options: Record<string, string> = {}; let json = false;
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--json') { json = true; continue; }
          if (!['--thread', '--target', '--phase', '--max', '--group', '--token', '--task', '--brief', '--worker', '--after', '--role'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Неизвестный аргумент или отсутствует значение.');
          if (args[i] in options) throw new Error('Повторяющийся аргумент.');
          const name = args[i]; options[name] = args[++i];
        }
        const input = requestSchema.parse({ threadId: options['--thread'] ?? ctx.threadId, target: options['--target'] ?? '', phase: options['--phase'] ?? 'unknown' });
        if (command === 'mark-verified') return serial(`plan-verification:${input.threadId}`, async () => {
          if (!input.target) throw new Error('Укажите точный путь базового плана через --target.');
          const { environment } = await context(input.threadId);
          const snapshot = await status({ ...input, phase: 'verify' }, false, true);
          if (snapshot.profile !== 'none' || snapshot.target?.kind !== 'basic' || !snapshot.target.verification
            || !snapshot.target.tasks.length || snapshot.target.tasks.some(task => !task.done)
            || snapshot.pendingQuestions !== 0 || snapshot.pendingConfirmation !== false) throw new Error('Отметка недоступна: план не завершён, не является базовым или ожидается ответ пользователя.');
          const latest = await context(input.threadId);
          if (latest.environment.id !== environment.id || latest.environment.hostId !== environment.hostId || latest.environment.path !== snapshot.root
            || !['idle', 'active'].includes(latest.thread.status) || latest.thread.queuedMessageCount || latest.thread.activeBackgroundAgentCount)
            throw new Error('Контекст изменился или в чате ожидается другая работа. Перечитайте план.');
          let result: { path: string; verified: true };
          try {
            result = await host.call('markPlanVerified', { root: snapshot.root, target: snapshot.target.path,
              expectedHash: snapshot.target.verification.contentHash }, { hostId: environment.hostId });
          } catch (error) {
            bb.log.warn(`aif-chat: verification mark failed threadId=${input.threadId}: ${errMessage(error)}`);
            throw error;
          }
          bb.log.debug(`aif-chat: plan verified threadId=${input.threadId} path=${result.path}`);
          cache.invalidate(key => !!watchers.get(key)?.has(input.threadId));
          bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : 'Отметка проверки записана. Файл плана сохранён.' };
        });
        if (command === 'save-plan') {
          if (input.target || input.phase !== 'unknown') throw new Error('save-plan сохраняет только последний готовый план из ответа, без --target и --phase.');
          const result = await saveCompletedPlan(input.threadId);
          if (!result) throw new Error('В последнем завершённом ответе нет готового плана или чат занят.');
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : result.path };
        }
        if (command === 'reset' || command === 'reset-dispatch') {
          await context(input.threadId);
          await bb.storage.kv.delete(`${command === 'reset' ? 'selection' : 'deliveries'}:${input.threadId}`);
          if (command === 'reset') await bb.storage.kv.delete(`chat-plan:${input.threadId}`);
          cache.invalidate(key => !!watchers.get(key)?.has(input.threadId));
          bb.rpc.experimental_invalidate([threadTag(input.threadId)]);
          return { exitCode: 0, stdout: 'Состояние интерфейса сброшено; проект не изменён.' };
        }
        // `groups` and `checkpoint` were removed; a coordinator still holding the old managed block falls back to the one-worker flow.
        if (command === 'groups' || command === 'checkpoint') {
          const error = `Команда ${command} удалена: перечитайте блок параллельного режима в .ai-factory/skill-context/aif-implement/SKILL.md (откройте вкладку AI Factory), а до этого работайте одним исполнителем.`;
          return json ? { exitCode: 0, stdout: JSON.stringify({ error }) } : { exitCode: 1, stderr: error };
        }
        if (command === 'wait-worker') {
          // Any child of this chat: a parallel worker, the one-worker flow's thread or a research worker.
          const workerId = options['--worker'], after = options['--after'] ?? '0';
          if (!/^[\w-]{1,200}$/.test(workerId ?? '')) throw new Error('Укажите исполнителя: --worker <id треда>.');
          if (!/^\d{1,15}$/.test(after)) throw new Error('--after — номер события из прошлого ответа (seq).');
          const worker = await bb.sdk.threads.get({ threadId: workerId });
          if (worker.parentThreadId !== input.threadId) throw new Error(`Тред ${workerId} не исполнитель этого чата.`);
          const result = await waitWorker(bb.sdk.threads, workerId, Number(after));
          const text = `${result.state} seq=${result.seq} quietForMs=${result.quietForMs}\n${result.output ?? ''}`;
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : text };
        }
        if (command === 'spawn-checker') {
          const result = await spawnChecker(input.threadId, options['--role'], input.target, options['--brief']);
          return { exitCode: result.exitCode, stdout: json ? JSON.stringify(result.data) : result.text };
        }
        if (command === 'spawn-worker' || command === 'bring-back') {
          // Launches of one chat run one by one, so two at once cannot both pass the worker limit.
          const run = () => parallelCommand(command, input.threadId, input.target, options);
          const result = command === 'spawn-worker' ? await serial(`spawn-worker:${input.threadId}`, run) : await run();
          return { exitCode: result.ok ? 0 : 1, stdout: json ? JSON.stringify(result.data) : result.text };
        }
        if (!['status', 'show', 'check-updates'].includes(command)) throw new Error('Неизвестная команда.');
        if (command === 'show') {
          const result = await show(input);
          return { exitCode: 0, stdout: json ? JSON.stringify(result) : result.previewDirective };
        }
        const result = await status(input, command === 'check-updates', true);
        return { exitCode: 0, stdout: json ? JSON.stringify(result) : `AI Factory: global ${result.versions.globalCli ?? 'unknown'}, project ${result.versions.installed ?? 'unknown'}\n${result.profile} · ${result.target?.path ?? 'задача не выбрана'}\n${result.diagnostics.join('\n')}` };
      } catch (e: any) { return { exitCode: 1, stderr: String(e.message).slice(0, 1000) }; }
    },
  });
  for (const event of ['thread.active', 'thread.idle', 'thread.failed'] as const) bb.events.on(event, ({ thread }) => {
    if (event === 'thread.active') deletedThreads.delete(thread.id);
    bumpThreadMergeEpoch(thread.id);
    rememberWorktreeFromThread(thread);
    if (event !== 'thread.active') {
      historyEpochs.set(thread.id, (historyEpochs.get(thread.id) ?? 0) + 1);
      for (const key of histories.keys()) if (key.includes(thread.id)) histories.delete(key);
      cache.invalidate(key => !!watchers.get(key)?.has(thread.id) || !!thread.environmentId && key.includes(thread.environmentId));
      try {
        clearAndInvalidateActivePlanWorker(thread.id);
      } catch {
        // Ignore if DB already closed during dispose.
      }
    }
    const extraTags: string[] = [threadTag(thread.id)];
    let handoffRoot: string | null = null;
    if (thread.parentThreadId) {
      extraTags.push(threadTag(thread.parentThreadId));
      handoffRoot =
        resolveHandoffParentForWorker(thread.id) ??
        resolveHandoffParentForWorker(thread.parentThreadId) ??
        thread.parentThreadId;
    } else {
      handoffRoot = thread.id;
    }
    invalidateHandoffScope(handoffRoot, null, extraTags);
  });
  // Bump merge epoch on every thread-state mutation event (queue, open questions, new events, archive, turn failure) (R19-01 / R20-01).
  for (const event of ['interaction.pending', 'thread.archived', 'thread.unarchived', 'experimental_thread.events', 'experimental_thread.settled'] as const) {
    bb.events.on(event, payload => {
      const tid = (payload as { thread?: { id?: string } })?.thread?.id;
      if (tid) {
        bumpThreadMergeEpoch(tid);
        if (event === 'thread.archived') {
          try {
            const pThread = (payload as { thread?: { parentThreadId?: string | null } }).thread;
            if (pendingRecoveryLiveRechecks.has(tid)) {
              recordEarlyRecoveryOutcome(tid, pThread?.parentThreadId, { outcome: 'cancelled' });
            } else if (tableExists('aifh_recovery_fixes')) {
              const recoveryFix = db
                .prepare("SELECT * FROM aifh_recovery_fixes WHERE child_thread_id = ? AND state IN ('running', 'stopping') LIMIT 1")
                .get(tid) as RecoveryFixRow | undefined;
              if (recoveryFix) {
                pendingRecoveryOutcomes.delete(recoveryFix.id);
                void reconcileSettledRecoveryFix(recoveryFix, 'cancelled').catch(() => undefined);
              } else if (pThread?.parentThreadId && !hasAnyRecoveryFixForChild(tid)) {
                recordEarlyRecoveryOutcome(tid, pThread.parentThreadId, { outcome: 'cancelled' });
              }
            }
          } catch {}
          invalidateHandoffScope(tid);
        }
        if (event === 'thread.unarchived') {
          bb.rpc.experimental_invalidate([threadTag(tid)]);
        }
        if (event === 'thread.archived' || event === 'experimental_thread.settled') {
          try {
            const pThread = (payload as { thread?: { parentThreadId?: string | null; status?: string; archivedAt?: number | null } }).thread;
            if (event === 'thread.archived' || !pThread?.status || !ACTIVE_CHILD_THREAD_STATUSES.has(pThread.status) || isThreadArchived(pThread)) {
              clearAndInvalidateActivePlanWorker(tid);
              if (pThread?.parentThreadId) {
                bb.rpc.experimental_invalidate([threadTag(pThread.parentThreadId)]);
              }
            }
          } catch {
            // Ignore if DB already closed during dispose.
          }
        }
      }
    });
  }
  bb.events.on('turn.failed', payload => {
    if (payload.threadId) bumpThreadMergeEpoch(payload.threadId);
  });
  for (const event of ['message.queued', 'message.dispatched'] as const) {
    bb.events.on(event, payload => {
      const tid = (payload as { entry?: { threadId?: string } })?.entry?.threadId;
      if (tid) bumpThreadMergeEpoch(tid);
    });
  }
  async function reconcileSettledRecoveryFix(
    recoveryFix: RecoveryFixRow,
    outcome: 'idle' | 'failed' | 'cancelled',
    error?: string,
  ): Promise<void> {
    const freshRow = db
      .prepare('SELECT state FROM aifh_recovery_fixes WHERE id = ? LIMIT 1')
      .get(recoveryFix.id) as { state: RecoveryFixRow['state'] } | undefined;
    if (freshRow && freshRow.state !== 'running' && freshRow.state !== 'stopping') {
      return;
    }
    const effectiveState = freshRow?.state ?? recoveryFix.state;
    const parentView = handoffCore.threadBridge.view(recoveryFix.parent_thread_id);
    const wasCancelledOrStopping =
      outcome === 'cancelled' ||
      effectiveState === 'stopping' ||
      parentView.mode === 'stopping' ||
      parentView.mode === 'stopped' ||
      parentView.mode === 'off';
    if (outcome === 'failed' || wasCancelledOrStopping) {
      pendingRecoveryOutcomes.delete(recoveryFix.id);
      const nextState = wasCancelledOrStopping ? 'cancelled' : 'failed';
      db.prepare("UPDATE aifh_recovery_fixes SET state = ?, error_text = ?, updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')")
        .run(
          nextState,
          nextState === 'cancelled' ? null : (error || 'Ремонтный тред завершился с ошибкой.'),
          new Date().toISOString(),
          recoveryFix.id,
        );
      if (parentView.mode === 'stopping') {
        const settled = await handoffCore.threadBridge.finalizeStopForTask(recoveryFix.task_id).catch(() => false);
        if (settled && parentView.hostId && parentView.rootPath) {
          // Schedule flush asynchronously so synchronous thread.idle inside threads.stop never deadlocks on aifConfigLockKey.
          void flushPendingDelegationSyncForCheckout(parentView.hostId, parentView.rootPath).catch(() => undefined);
        }
      }
      invalidateHandoffScope(recoveryFix.parent_thread_id);
      return;
    }

    pendingRecoveryOutcomes.delete(recoveryFix.id);
    db.prepare("UPDATE aifh_recovery_fixes SET state = 'completed', updated_at = ? WHERE id = ? AND state IN ('running', 'stopping')")
      .run(new Date().toISOString(), recoveryFix.id);
    const blockedTask = findTaskById(recoveryFix.task_id);
    const blockedBinding = blockedTask ? getProjectBinding(blockedTask.projectId) : null;
    if (blockedTask && blockedTask.status === 'blocked_external') {
      const resumeBlocked = async () => {
        const currentBlocked = findTaskById(blockedTask.id);
        if (!currentBlocked || currentBlocked.status !== 'blocked_external') return false;
        const parentBridge = handoffCore.threadBridge.view(recoveryFix.parent_thread_id);
        const stoppedIntake = db
          .prepare(
            `SELECT 1 FROM aifh_thread_intake
             WHERE task_id = ? AND (state = 'stopped' OR stop_requested = 1)
             LIMIT 1`,
          )
          .get(blockedTask.id);
        if (
          parentBridge.mode === 'stopped' ||
          parentBridge.mode === 'stopping' ||
          parentBridge.mode === 'off' ||
          stoppedIntake
        ) {
          return false;
        }
        const res = applyTaskAction({
          taskId: blockedTask.id,
          event: 'retry_from_blocked',
          expectedStatus: 'blocked_external',
          participantsModeEnabled: false,
          actor: { kind: 'system', id: 'recovery-fix', displayNameSnapshot: 'Recovery Fix' },
        });
        if (res.ok) {
          clearTaskRuntimeLimitSnapshot(blockedTask.id);
          setTaskFields(blockedTask.id, { paused: false, updatedAt: new Date().toISOString() });
          return true;
        }
        return false;
      };
      const resumed =
        blockedBinding?.hostId && blockedBinding.rootPath
          ? await serial(aifConfigLockKey(blockedBinding.hostId, blockedBinding.rootPath), resumeBlocked)
          : await resumeBlocked();
      if (resumed) {
        await handoffCore.wake('recovery_fix_done');
      }
    }
    invalidateHandoffScope(recoveryFix.parent_thread_id, blockedBinding?.bbProjectId ?? null);
    pendingRecoveryOutcomes.delete(recoveryFix.id);
  }

  /**
   * Reconciles a persisted recovery fix ONLY after empirically verifying the child thread's live state
   * via `bb.sdk.threads.get()` so stale late events cannot release a still-busy child (R16-05),
   * preserved early failures cannot be turned into success by a later idle (R16-07), and transient
   * 500 errors can be retried cleanly on subsequent status reads (R16-08).
   */
  async function reconcileRecoveryChildLive(
    fixId: string,
    childThreadId: string,
    hintedOutcome?: { outcome: 'idle' | 'failed' | 'cancelled'; error?: string },
  ): Promise<void> {
    if (hintedOutcome) {
      const mergedHint = combineRecoveryOutcomes(pendingRecoveryOutcomes.get(fixId), hintedOutcome);
      if (mergedHint) pendingRecoveryOutcomes.set(fixId, mergedHint);
      if (mergedHint?.outcome === 'cancelled') {
        db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
          .run(new Date().toISOString(), fixId);
      }
    }
    await serial(`recovery-live:${fixId}`, async () => {
      const row = db
        .prepare("SELECT * FROM aifh_recovery_fixes WHERE id = ? AND state IN ('running', 'stopping') LIMIT 1")
        .get(fixId) as RecoveryFixRow | undefined;
      if (!row) {
        pendingRecoveryOutcomes.delete(fixId);
        return;
      }
      let notFound = false;
      let fetchError = false;
      const liveChild = await bb.sdk.threads.get({ threadId: childThreadId }).catch(err => {
        if (readSdkErrorDetails(err).httpStatus === 404) {
          notFound = true;
        } else {
          fetchError = true;
        }
        return null;
      });
      if (disposed) return;
      const currentRow = db
        .prepare("SELECT * FROM aifh_recovery_fixes WHERE id = ? AND state IN ('running', 'stopping') LIMIT 1")
        .get(fixId) as RecoveryFixRow | undefined;
      if (!currentRow) {
        pendingRecoveryOutcomes.delete(fixId);
        return;
      }
      const effectiveHint = pendingRecoveryOutcomes.get(fixId);
      if (notFound || isThreadArchived(liveChild)) {
        pendingRecoveryOutcomes.delete(fixId);
        await reconcileSettledRecoveryFix(currentRow, 'cancelled');
        return;
      }
      if (fetchError || !liveChild || !isRecoveryChildCompletelySettled(liveChild)) {
        // Still busy or transient read failure: keep pendingRecoveryOutcomes intact and checkout occupied.
        if (effectiveHint?.outcome === 'cancelled') {
          db.prepare("UPDATE aifh_recovery_fixes SET state = 'stopping', updated_at = ? WHERE id = ? AND state = 'running'")
            .run(new Date().toISOString(), fixId);
        }
        return;
      }
      // Child is genuinely settled (idle/error, 0 queued, 0 bg, not archived).
      let finalOutcome: 'idle' | 'failed' | 'cancelled' | null = null;
      let finalError: string | undefined;
      if (effectiveHint?.outcome === 'cancelled' || currentRow.state === 'stopping') {
        finalOutcome = 'cancelled';
      } else if (effectiveHint?.outcome === 'failed') {
        finalOutcome = 'failed';
        finalError = effectiveHint.error;
      } else if (liveChild.status === 'error') {
        finalOutcome = 'failed';
      } else if (liveChild.status === 'idle') {
        finalOutcome = 'idle';
      }
      if (finalOutcome) {
        pendingRecoveryOutcomes.delete(fixId);
        await reconcileSettledRecoveryFix(currentRow, finalOutcome, finalError);
      }
    });
  }

  for (const startupFix of db
    .prepare("SELECT id, child_thread_id FROM aifh_recovery_fixes WHERE child_thread_id IS NOT NULL AND state IN ('running', 'stopping')")
    .all() as Array<{ id: string; child_thread_id: string }>) {
    void reconcileRecoveryChildLive(startupFix.id, startupFix.child_thread_id).catch(() => undefined);
  }

  const hasAnyRecoveryFixForChild = (childThreadId: string): boolean =>
    Boolean(db.prepare('SELECT 1 FROM aifh_recovery_fixes WHERE child_thread_id = ? LIMIT 1').get(childThreadId));

  bb.events.on('thread.failed', async ({ thread, error }) => {
    const mappedOutcome: 'failed' | 'cancelled' | null = isThreadArchived(thread)
      ? 'cancelled'
      : (thread.queuedMessageCount ?? 0) === 0 && (thread.activeBackgroundAgentCount ?? 0) === 0
        ? 'failed'
        : null;
    if (!mappedOutcome) return;
    const outcomePayload = {
      outcome: mappedOutcome,
      error: mappedOutcome === 'failed' ? (error ?? undefined) : undefined,
    };
    if (pendingRecoveryLiveRechecks.has(thread.id)) {
      recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, outcomePayload);
      return;
    }
    const recoveryFix = db
      .prepare("SELECT * FROM aifh_recovery_fixes WHERE child_thread_id = ? AND state IN ('running', 'stopping') LIMIT 1")
      .get(thread.id) as RecoveryFixRow | undefined;
    if (recoveryFix) {
      await reconcileRecoveryChildLive(recoveryFix.id, thread.id, outcomePayload);
    } else if (thread.parentThreadId && !hasAnyRecoveryFixForChild(thread.id)) {
      recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, outcomePayload);
    }
  });
  bb.events.on('experimental_thread.settled', async payload => {
    rememberWorktreeFromThread(payload.thread);
    if (payload.thread.parentThreadId) {
      const completelySettled = isRecoveryChildCompletelySettled(payload.thread);
      let mappedOutcome: 'idle' | 'failed' | 'cancelled' | null = null;
      if (payload.outcome === 'deleted' || payload.outcome === 'archived' || isThreadArchived(payload.thread)) {
        mappedOutcome = 'cancelled';
      } else if (payload.outcome === 'failed') {
        if ((payload.thread.queuedMessageCount ?? 0) === 0 && (payload.thread.activeBackgroundAgentCount ?? 0) === 0) {
          mappedOutcome = 'failed';
        }
      } else if (payload.outcome === 'completed') {
        // Ignore intermediate completed events while queued messages or background agents are still active
        // so recovery fixes remain 'running'/'stopping' until the child is genuinely idle.
        if (completelySettled) {
          if (payload.thread.status === 'error') mappedOutcome = 'failed';
          else if (payload.thread.status === 'idle') mappedOutcome = 'idle';
        }
      } else if (payload.outcome === 'cancelled') {
        // Only treat queued-message cancellation as terminal when the child itself is completely settled.
        if (completelySettled) {
          mappedOutcome = 'cancelled';
        }
      }
      const settledErr = mappedOutcome === 'failed' && payload.outcome === 'failed' ? (payload.error ?? undefined) : undefined;
      if (mappedOutcome) {
        const outcomePayload = { outcome: mappedOutcome, error: settledErr };
        if (pendingRecoveryLiveRechecks.has(payload.thread.id)) {
          recordEarlyRecoveryOutcome(payload.thread.id, payload.thread.parentThreadId, outcomePayload);
        } else {
          const recoveryFix = db
            .prepare("SELECT * FROM aifh_recovery_fixes WHERE child_thread_id = ? AND state IN ('running', 'stopping') LIMIT 1")
            .get(payload.thread.id) as RecoveryFixRow | undefined;
          if (recoveryFix) {
            if (payload.outcome === 'deleted' || payload.outcome === 'archived' || isThreadArchived(payload.thread)) {
              pendingRecoveryOutcomes.delete(recoveryFix.id);
              await reconcileSettledRecoveryFix(recoveryFix, 'cancelled');
            } else {
              await reconcileRecoveryChildLive(recoveryFix.id, payload.thread.id, outcomePayload);
            }
          } else if (!hasAnyRecoveryFixForChild(payload.thread.id)) {
            recordEarlyRecoveryOutcome(payload.thread.id, payload.thread.parentThreadId, outcomePayload);
          }
        }
      }
    }
    handoffCore?.notifyThreadSettled({
      threadId: payload.thread.id,
      outcome: payload.outcome,
    });
  });
  bb.events.on('thread.idle', async ({ thread, lastAssistantText }) => {
    if (pendingRecoveryLiveRechecks.has(thread.id)) {
      if (isThreadArchived(thread)) {
        recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, { outcome: 'cancelled' });
      } else if (isRecoveryChildCompletelySettled(thread)) {
        recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, { outcome: 'idle' });
      }
      return;
    }
    const recoveryFix = db
      .prepare("SELECT * FROM aifh_recovery_fixes WHERE child_thread_id = ? AND state IN ('running', 'stopping') LIMIT 1")
      .get(thread.id) as RecoveryFixRow | undefined;
    if (recoveryFix) {
      if (isThreadArchived(thread)) {
        pendingRecoveryOutcomes.delete(recoveryFix.id);
        await reconcileSettledRecoveryFix(recoveryFix, 'cancelled');
      } else if (isRecoveryChildCompletelySettled(thread)) {
        await reconcileRecoveryChildLive(recoveryFix.id, thread.id, { outcome: 'idle' });
      }
      return;
    }
    if (thread.parentThreadId && !hasAnyRecoveryFixForChild(thread.id)) {
      if (isThreadArchived(thread)) {
        recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, { outcome: 'cancelled' });
      } else if (isRecoveryChildCompletelySettled(thread)) {
        recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, { outcome: 'idle' });
      }
    }
    if (thread.parentThreadId === null) {
      const bridgeView = handoffCore.threadBridge.view(thread.id);
      if (bridgeView.mode !== 'off' && bridgeView.mode !== 'stopped') {
        await handoffCore.threadBridge.ensureIntake(thread.id).catch(() => undefined);
        invalidateHandoffScope(thread.id);
      } else {
        // Only apply saved unified defaults on thread.idle when this checkout was explicitly observed
        // unconfigured or ran `basic-install` (never overwrite an existing project on an ordinary turn).
        const envCtx = await context(thread.id).catch(() => null);
        if (
          envCtx?.environment.path &&
          Boolean(await readValidFreshInstall(envCtx.environment)) &&
          !(await bb.storage.kv.get(appliedDefaultsKey(envCtx.environment)))
        ) {
          await autoApplyDefaults(thread.id, { allowConfigOverwrite: true }).catch(() => undefined);
        }
      }
    }
    try { await saveCompletedPlan(thread.id); }
    catch { bb.log.warn('Could not save the completed plan; its response remains intact and the document view can retry.'); }
    const updating = await bb.storage.kv.get<{ key: string }>(`updating-versions:${thread.id}`);
    if (updating) {
      db.prepare('DELETE FROM local_versions WHERE key = ?').run(updating.key);
      await bb.storage.kv.delete(`updating-versions:${thread.id}`);
      try {
        const parsedKey: unknown = JSON.parse(updating.key);
        if (Array.isArray(parsedKey)) {
          const [, uPath, uHostId] = parsedKey;
          if (typeof uHostId === 'string' && typeof uPath === 'string' && uPath.length > 0) {
            invalidateRoot(uHostId, uPath);
          }
        }
      } catch {
        // Non-JSON legacy keys fall back to thread watcher invalidation below.
      }
      cache.invalidate(key => !!watchers.get(key)?.has(thread.id));
      bb.rpc.experimental_invalidate([threadTag(thread.id), projectTag(thread.projectId)]);
    }
    const reply = analyzeReply(lastAssistantText ?? '');
    // Always sync gate checks for an active Handoff task's known planPath on thread.idle even when the
    // regular AI Factory panel finds no snapshot.candidates or lastAssistantText is empty (R20-03).
    try {
      const idleBridge = handoffCore.threadBridge.view(thread.id);
      const idleTask = idleBridge.taskId ? findTaskById(idleBridge.taskId) : undefined;
      const idleHandoffPlan = idleTask?.planPath?.trim() ?? '';
      if (idleHandoffPlan) {
        const { environment: idleEnv } = await context(thread.id);
        if (idleEnv.path) {
          const idleCaseInsensitive = await resolveHostCaseInsensitive(idleEnv.hostId);
          const normalizedPlan = normalizeCheckTarget(idleHandoffPlan);
          const handoffCandidates = [{ path: normalizedPlan, kind: 'full' as const }];
          let idleEvents: HistoryRow[] | null = null;
          try {
            idleEvents = await readThreadCheckEvents(thread.id);
          } catch {
            idleEvents = null;
          }
          const scopedIdleEvents = idleEvents
            ? scopeRowsToActiveCheckout(idleEvents, idleEnv.path, { caseInsensitive: idleCaseInsensitive })
            : [];
          const parsedHandoffChecks = idleEvents
            ? readChatChecks(scopedIdleEvents, handoffCandidates, {
                activeRoot: idleEnv.path,
                caseInsensitive: idleCaseInsensitive,
              })
            : [];
          const existingSql = readSqliteChatChecksSync(thread.id, idleEnv.hostId, [idleEnv.path]) ?? [];
          const toPersist: ChatCheck[] = [...parsedHandoffChecks];
          if (reply.gate && !reply.error && (reply.gate.blocking || reply.gate.status === 'fail')) {
            const preMaxSeq = Math.max(
              0,
              ...scopedIdleEvents.map(ev => ev.seq),
              ...existingSql.map(rec => rec.seq),
            );
            // When history is unavailable (idleEvents === null), NEVER guess attribution via single-candidate fallback (R21-05):
            // only accept an explicit direct plan path match in affected_files. When history IS available, pass full
            // `idleEvents` so `environment-directory-updated` boundaries reject stale pre-switch output (R21-04).
            const attributed = resolveObservedReplyGateCheck(
              idleEvents ?? [],
              handoffCandidates,
              reply.gate,
              preMaxSeq,
              {
                allowSingleCandidateFallback: idleEvents !== null,
                activeRoot: idleEnv.path,
                caseInsensitive: idleCaseInsensitive,
              },
            );
            if (
              attributed &&
              !isObservedGateAlreadyCaptured(
                parsedHandoffChecks,
                scopedIdleEvents,
                [...existingSql, ...parsedHandoffChecks],
                attributed,
              )
            ) {
              toPersist.push(attributed);
            }
          }
          const mergedIdle = mergeChatCheckRecords(toPersist);
          if (mergedIdle.length > 0) {
            try {
              upsertSqliteChatChecksSync(thread.id, idleEnv.hostId, idleEnv.path, mergedIdle);
            } catch {
              addUnpersistedBlockingGates(thread.id, idleEnv.hostId, idleEnv.path, mergedIdle);
              bumpGateHistoryWriteEpoch(thread.id);
            }
          }
        }
      }
    } catch {
      // Non-fatal: mergeToBase still reads live events and threads.output fail-closed.
    }
    if (!enabled) return;
    // R22-01: Always sync AI Factory gate check history on `thread.idle` even when `lastAssistantText`
    // is empty or lacks a gate block so a FAIL recorded in thread events is persisted to SQLite before
    // subsequent events can evict it from the 600-event window.
    let idleSnapshot: Snapshot | null = null;
    try {
      idleSnapshot = await status({ threadId: thread.id, target: '', phase: 'unknown' }, false, true);
    } catch {
      // Non-fatal: hostless or non-AIF threads have no snapshot to sync.
    }
    if (!reply.gate || reply.error || reply.warning) return;
    // Only a live completion can establish a comparison baseline. Loading an
    // old report must never silently bind it to today's files.
    try {
      const { environment } = await context(thread.id);
      let snapshot = idleSnapshot ?? (await status({ threadId: thread.id, target: '', phase: 'unknown' }, false, true));
      const savedRecords = await readAllSavedChatChecks(thread.id, environment.hostId, [snapshot.root], [environment.id]);
      if (!savedRecords) return;
      const records = mergeChatCheckRecords(savedRecords);
      const record = records.filter(r => JSON.stringify(r.result) === JSON.stringify(reply.gate))
        .sort((a, b) => b.seq - a.seq)[0];
      const age = record ? Date.now() - Date.parse(record.at) : Infinity;
      if (!record || record.inputFingerprint || age < 0 || age > 60000) return;
      if (snapshot.target?.path !== record.target) snapshot = await status({ threadId: thread.id, target: record.target, phase: 'unknown' }, false, true);
      const current = await context(thread.id);
      if (current.environment.id !== environment.id || current.environment.path !== snapshot.root || current.environment.hostId !== environment.hostId
        || snapshot.target?.path !== record.target || current.thread.status !== 'idle' || current.thread.queuedMessageCount || current.thread.activeBackgroundAgentCount || !snapshot.inputsFingerprint) return;
      const checkoutKey = chatCheckoutStorageKey(thread.id, environment.hostId, snapshot.root);
      await serial(`history:${checkoutKey}`, async () => {
        const allSaved = await readAllSavedChatChecks(thread.id, environment.hostId, [snapshot.root], [environment.id]);
        if (allSaved === null) return;
        const merged = mergeChatCheckRecords(allSaved);
        const found = merged.find(r => r.seq === record.seq && normalizeCheckTarget(r.target) === normalizeCheckTarget(record.target));
        if (found && !found.inputFingerprint) {
          found.inputFingerprint = snapshot.inputsFingerprint!;
          found.observedAt = snapshot.collectedAt;
          await persistChatCheckHistory(thread.id, environment.id, environment.hostId, snapshot.root, merged);
        }
      });
      for (const key of histories.keys()) if (key.includes(thread.id)) histories.delete(key);
      bb.rpc.experimental_invalidate([threadTag(thread.id)]);
    } catch { bb.log.warn('Could not bind completed gate to workspace inputs; repeat checks remain available.'); }
  });
  bb.events.on('thread.deleted', async ({ thread }) => {
    addBounded(deletedThreads, thread.id);
    bumpThreadMergeEpoch(thread.id);
    // Bump historyEpochs (never delete!) so in-flight chatChecks loads abort instead of resurrecting deleted rows.
    setBounded(historyEpochs, thread.id, (historyEpochs.get(thread.id) ?? 0) + 1);
    const historyPrefix = JSON.stringify([thread.id]).slice(0, -1) + ',';
    for (const key of [...histories.keys()]) {
      if (key.startsWith(historyPrefix) || key.includes(thread.id)) histories.delete(key);
    }
    for (const key of [...historyLoads.keys()]) {
      if (key.startsWith(historyPrefix) || key.includes(thread.id)) historyLoads.delete(key);
    }
    threadWorktreeFlags.delete(thread.id);
    threadPendingPlanLaunch.delete(thread.id);
    grillingLastEventSeq.delete(thread.id);
    const childModelPrefix = `${thread.id}:`;
    for (const key of [...childModels.keys()]) {
      if (key.startsWith(childModelPrefix)) childModels.delete(key);
    }
    for (const [watchKey, listeners] of [...watchers.entries()]) {
      listeners.delete(thread.id);
      if (listeners.size === 0) watchers.delete(watchKey);
    }
    clearUnpersistedBlockingGatesForThread(thread.id);
    if (pendingRecoveryLiveRechecks.has(thread.id)) {
      recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, { outcome: 'cancelled' });
    } else {
      const recoveryFix = db
        .prepare("SELECT * FROM aifh_recovery_fixes WHERE child_thread_id = ? AND state IN ('running', 'stopping') LIMIT 1")
        .get(thread.id) as RecoveryFixRow | undefined;
      if (recoveryFix) {
        await reconcileSettledRecoveryFix(recoveryFix, 'cancelled');
      } else if (thread.parentThreadId && !hasAnyRecoveryFixForChild(thread.id)) {
        recordEarlyRecoveryOutcome(thread.id, thread.parentThreadId, { outcome: 'cancelled' });
      }
    }
    try {
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run(thread.id);
      clearAndInvalidateActivePlanWorker(thread.id);
      const invalidateTags = new Set<string>();
      if (thread.parentThreadId) {
        invalidateTags.add(threadTag(thread.parentThreadId));
      }
      if (tableExists('aifh_thread_links')) {
        const linkedRows = db
          .prepare('SELECT origin_thread_id, handoff_thread_id FROM aifh_thread_links WHERE handoff_thread_id = ? OR origin_thread_id = ?')
          .all(thread.id, thread.id) as Array<{ origin_thread_id: string; handoff_thread_id: string }>;
        if (linkedRows.length > 0) {
          db.prepare('DELETE FROM aifh_thread_links WHERE handoff_thread_id = ? OR origin_thread_id = ?').run(thread.id, thread.id);
          invalidateTags.add('handoff-sidebar');
          for (const row of linkedRows) {
            if (row.origin_thread_id && row.origin_thread_id !== thread.id) {
              invalidateTags.add(threadTag(row.origin_thread_id));
            }
            if (row.handoff_thread_id && row.handoff_thread_id !== thread.id) {
              invalidateTags.add(threadTag(row.handoff_thread_id));
            }
          }
        }
      }
      if (tableExists('aifh_manual_review_timers')) {
        db.prepare('DELETE FROM aifh_manual_review_timers WHERE parent_thread_id = ?').run(thread.id);
      }
      if (tableExists('aifh_recovery_early_outcomes')) {
        db.prepare('DELETE FROM aifh_recovery_early_outcomes WHERE parent_thread_id = ? OR child_thread_id = ?').run(thread.id, thread.id);
      }
      if (tableExists('aifh_profiles')) {
        db.prepare("DELETE FROM aifh_profiles WHERE scope = 'task' AND (scope_key = ? OR scope_key LIKE ?)").run(
          `thread:${thread.id}`,
          `thread:${thread.id}:%`,
        );
      }
      if (tableExists('aifh_thread_drafts')) {
        db.prepare('DELETE FROM aifh_thread_drafts WHERE thread_id = ?').run(thread.id);
      }
      if (tableExists('aifh_thread_bridge_state')) {
        const hasIntakeTable = tableExists('aifh_thread_intake');
        if (hasIntakeTable) {
          db.prepare(
            `DELETE FROM aifh_thread_bridge_state
             WHERE parent_thread_id = ?
               AND (
                 active_intake_id IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM aifh_thread_intake i
                   WHERE i.id = aifh_thread_bridge_state.active_intake_id
                     AND i.task_id IS NOT NULL
                 )
               )`,
          ).run(thread.id);
        } else {
          db.prepare('DELETE FROM aifh_thread_bridge_state WHERE parent_thread_id = ? AND active_intake_id IS NULL').run(thread.id);
        }
      }
      if (invalidateTags.size > 0) {
        bb.rpc.experimental_invalidate([...invalidateTags]);
      }
    } catch {
      // Ignore if database already closed during dispose.
    }
    threadEnvironments.delete(thread.id);
    seenThreadEnvironments.delete(thread.id);
    await bb.storage.kv.delete(seenThreadEnvsKey(thread.id)).catch(() => undefined);
    threadSectionIds.delete(thread.id);
    threadAifOverrides.delete(thread.id);
    threadHasAifContext.delete(thread.id);
    threadNeedsActivation.delete(thread.id);
    threadExplicitAifMention.delete(thread.id);
    threadPanelSkills.delete(thread.id);
    await bb.storage.kv.delete(`selection:${thread.id}`); await bb.storage.kv.delete(`deliveries:${thread.id}`);
    await bb.storage.kv.delete(`inline-card:${thread.id}`);
    await bb.storage.kv.delete(`plan-document:${thread.id}`);
    await bb.storage.kv.delete(`chat-plan:${thread.id}`);
    await bb.storage.kv.delete(`session-brief:${thread.id}`);
    await bb.storage.kv.delete(`suggestions-dismissed:${thread.id}`);
    await bb.storage.kv.delete(`updating-versions:${thread.id}`);
    await bb.storage.kv.delete(`handoff-previous:${thread.id}`);
    await bb.storage.kv.delete(`preparation-visible:${thread.id}`);
    await bb.storage.kv.delete(`prep-visible:${thread.id}`);
    versionScopes.delete(thread.id);
  });
  function isHandoffTaskEligibleForAutoRework(taskId: string, parentThreadId: string): boolean {
    const task = findTaskById(taskId);
    if (!task) return false;
    const bridgeView = handoffCore.threadBridge.view(parentThreadId);
    if (bridgeView.taskId !== task.id) return false;
    if ((inFlightRecoveryAttempts.get(task.id)?.size ?? 0) > 0) return false;
    return isTaskEligibleForManualReviewAutoRework(db, task, parentThreadId, bridgeView.mode);
  }

  async function syncManualReviewTimerForTask(
    taskId: string,
    parentThreadId: string,
    taskUpdatedAt: string,
  ): Promise<void> {
    if (disposed) return;
    if (!isHandoffTaskEligibleForAutoRework(taskId, parentThreadId)) return;
    const bundle = await readHandoffSettingsBundle({ threadId: parentThreadId, scope: 'task' }).catch(() => null);
    if (!bundle) return;
    if (!isHandoffTaskEligibleForAutoRework(taskId, parentThreadId)) {
      clearManualReviewAutoReworkSchedule(db, taskId);
      return;
    }
    const timerState = syncManualReviewAutoReworkTimer(db, {
      taskId,
      parentThreadId,
      taskUpdatedAt,
      delayMinutes: bundle.effective.autoReworkDelayMinutes,
      maxRounds: bundle.effective.autoReworkMaxRounds,
      eligible: true,
    });
    if (timerState.autoReworkAt) {
      writeHandoffLog('debug', '[handoff:auto-rework]', 'Synced background manual-review auto-rework timer', {
        taskId,
        threadId: parentThreadId,
        autoReworkAt: timerState.autoReworkAt,
        roundsUsed: timerState.autoReworkRoundsUsed,
        maxRounds: timerState.autoReworkMaxRounds,
      });
    }
  }
  async function syncPendingManualReviewAutoReworks(): Promise<void> {
    if (disposed) return;
    const waiting = listManualReviewWaitingTasks(db);
    for (const row of waiting) {
      if (disposed) return;
      const parentThreadId = handoffCore.threadBridge.getParentThreadId(row.taskId);
      if (!parentThreadId) continue;
      await syncManualReviewTimerForTask(row.taskId, parentThreadId, row.updatedAt).catch(() => undefined);
    }
  }
  async function processDueManualReviewAutoReworks(): Promise<void> {
    if (disposed) return;
    await syncPendingManualReviewAutoReworks();
    const due = listDueManualReviewAutoReworks(db);
    for (const entry of due) {
      if (disposed) return;
      await serial(`handoff-task:${entry.parentThreadId}`, async () => {
        if (!isHandoffTaskEligibleForAutoRework(entry.taskId, entry.parentThreadId)) {
          clearManualReviewAutoReworkSchedule(db, entry.taskId);
          return;
        }
        const initialTask = findTaskById(entry.taskId);
        if (!initialTask) {
          clearManualReviewAutoReworkSchedule(db, entry.taskId);
          return;
        }
        const bundle = await readHandoffSettingsBundle({ threadId: entry.parentThreadId, scope: 'task' }).catch(() => null);
        if (!bundle || bundle.effective.autoReworkDelayMinutes <= 0) {
          clearManualReviewAutoReworkSchedule(db, entry.taskId);
          return;
        }
        const binding = getProjectBinding(initialTask.projectId);
        let shouldWake = false;
        let wakeProjectId: string | null = binding?.bbProjectId ?? null;
        const commitAutoRework = async () => {
          // Re-verify task status, pause state, human ownership, stop_requested, intake state, calls, and recovery fixes
          // synchronously inside the checkout lock + SQLite transaction so failed transitions NEVER burn auto_rounds_used or orphan comments.
          if (!isHandoffTaskEligibleForAutoRework(entry.taskId, entry.parentThreadId)) {
            clearManualReviewAutoReworkSchedule(db, entry.taskId);
            return;
          }
          const task = findTaskById(entry.taskId);
          if (!task) {
            clearManualReviewAutoReworkSchedule(db, entry.taskId);
            return;
          }
          class AutoReworkAbortError extends Error {
            readonly reasonKind: 'not_claimed' | 'transition_failed' | 'handoff_failed';
            constructor(reasonKind: 'not_claimed' | 'transition_failed' | 'handoff_failed', message: string) {
              super(message);
              this.reasonKind = reasonKind;
            }
          }
          try {
            db.transaction(() => {
              const actionContext = {
                participantsModeEnabled: true,
                actor: { kind: 'participant' as const, id: 'owner', displayNameSnapshot: 'Owner' },
                participantRole: 'admin' as const,
                participantActive: true,
              };
              const transition = applyTaskAction({
                taskId: task.id,
                event: 'request_review_changes',
                expectedStatus: 'review',
                ...actionContext,
              });
              if (!transition.ok) {
                throw new AutoReworkAbortError('transition_failed', transition.message);
              }
              const refreshed = findTaskById(task.id);
              if (!refreshed || refreshed.executionOwner !== 'human') {
                throw new AutoReworkAbortError('handoff_failed', 'Task execution owner is not human');
              }
              const handoff = handoffTaskExecution({
                taskId: task.id,
                executionOwner: 'ai',
                expectedOwnershipRevision: refreshed.ownershipRevision,
                expectedExecutionOwner: 'human',
                actor: { kind: 'system', id: 'auto-rework-timer', displayNameSnapshot: 'Auto Rework Timer' },
                reason: 'request_review_changes',
              });
              if (!handoff.ok) {
                throw new AutoReworkAbortError('handoff_failed', handoff.code);
              }
              if (!claimManualReviewAutoRework(db, task.id, bundle.effective.autoReworkMaxRounds)) {
                throw new AutoReworkAbortError('not_claimed', 'Timer no longer due or max rounds reached');
              }
              createTaskComment({
                taskId: task.id,
                author: 'agent',
                message: 'Автоматическая доработка по таймеру после лимита итераций ревью: исправь все оставшиеся блокирующие замечания.',
              });
              setTaskFields(task.id, { paused: false, manualReviewRequired: false, updatedAt: new Date().toISOString() });
            })();
          } catch (txErr) {
            if (txErr instanceof AutoReworkAbortError) {
              if (txErr.reasonKind !== 'not_claimed') {
                writeHandoffLog('warn', '[handoff:auto-rework]', 'Failed to transition due manual review to rework', {
                  taskId: task.id,
                  reason: txErr.reasonKind,
                  message: txErr.message,
                });
              }
              return;
            }
            throw txErr;
          }
          writeHandoffLog('info', '[handoff:auto-rework]', 'Triggered automatic rework after manual review timeout', {
            taskId: task.id,
            threadId: entry.parentThreadId,
            round: entry.autoRoundsUsed + 1,
            maxRounds: bundle.effective.autoReworkMaxRounds,
          });
          wakeProjectId = getProjectBinding(task.projectId)?.bbProjectId ?? wakeProjectId;
          shouldWake = true;
        };
        if (binding?.hostId && binding.rootPath) {
          await serial(aifConfigLockKey(binding.hostId, binding.rootPath), commitAutoRework);
        } else {
          await commitAutoRework();
        }
        if (shouldWake) {
          await handoffCore.wake('auto_rework_timer');
          invalidateHandoffScope(entry.parentThreadId, wakeProjectId);
        }
      }).catch(err => {
        writeHandoffLog('warn', '[handoff:auto-rework]', 'Auto-rework timer tick failed', {
          taskId: entry.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }
  const manualReviewAutoReworkInterval = setInterval(() => {
    void processDueManualReviewAutoReworks();
  }, 15_000);
  manualReviewAutoReworkInterval.unref?.();

  bb.onDispose(() => {
    disposed = true;
    clearInterval(manualReviewAutoReworkInterval);
    void handoffCore.stop();
    for (const entry of liveRoots.values()) {
      host.call('unwatch', { root: entry.root }, { hostId: entry.hostId }).catch(() => undefined);
    }
    liveRoots.clear();
    offFilesChanged();
    offWatchLost();
    offWorkerExit();
    cache.dispose();
    histories.clear();
    historyLoads.clear();
    historyEpochs.clear();
    watchers.clear();
    versionScopes.clear();
    queues.clear();
    threadEnvironments.clear();
    activeMergeThreads.clear();
    threadMergeEpochs.clear();
    gateHistoryWriteEpochs.clear();
    hostCaseInsensitiveCache.clear();
    unpersistedBlockingGates.clear();
    seenThreadEnvironments.clear();
    deletedThreads.clear();
    recentRecoveryChildOutcomesByParent.clear();
    pendingRecoveryOutcomes.clear();
    recoveryEarlySpilledParents.clear();
    pendingRecoverySpillCleanupParents.clear();
    pendingRecoveryLiveRechecks.clear();
    inFlightRecoveryParentThreads.clear();
    inFlightRecoveryAttempts.clear();
    threadSectionIds.clear();
    environmentWorktreeFlags.clear();
    threadWorktreeFlags.clear();
    threadAifOverrides.clear();
    threadHasAifContext.clear();
    threadNeedsActivation.clear();
    threadPanelSkills.clear();
    threadExplicitAifMention.clear();
    pendingPlanLaunches.clear();
    threadPendingPlanLaunch.clear();
    grillingLastEventSeq.clear();
    lastActiveWorkflowModes.clear();
    childModels.clear();
    workspaceProbeCache.clear();
    chipScoreCache.clear();
    chipScoreInflight.clear();
  });
}
