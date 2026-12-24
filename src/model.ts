import { z } from 'zod';
import { dirtyFileEntrySchema, trustedAifDirsSchema, type DirtyFileEntry } from '../lib/handoff-core/seam/host-contract.ts';
import { TASK_STATUSES } from '../lib/handoff-core/shared/types.ts';

export { dirtyFileEntrySchema, type DirtyFileEntry };

export const phaseSchema = z.enum(['unknown', 'explore', 'plan', 'improve', 'implement', 'verify', 'fix', 'done']);

export const requestSchema = z.object({
  threadId: z.string().min(1).max(200),
  target: z.string().max(1000).default(''),
  phase: phaseSchema.default('unknown'),
  newTask: z.boolean().optional(),
}).strict();
export const actionSchema = z.object({
  id: z.string(), label: z.string(), command: z.string(), group: z.enum(['next', 'check', 'setup', 'maintenance']),
  reason: z.string(), available: z.boolean(), disabledReason: z.enum(['unchanged', 'requires-cli222', 'context-blocked']).optional(),
});
export const readinessStepSchema = z.object({
  id: z.string(), label: z.string(), actionId: z.string(),
  state: z.enum(['done', 'todo', 'skipped']), skippable: z.boolean(), anyOf: z.boolean(),
  missing: z.array(z.string()),
});
export const snapshotSchema = z.object({
  schemaVersion: z.literal('aif-chat/v1'), collectedAt: z.string(), fingerprint: z.string(),
  inputsFingerprint: z.string().length(64).nullable().default(null),
  versionsCheckedAt: z.string().optional(),
  cache: z.object({ source: z.enum(['live', 'memory', 'saved']), refreshing: z.boolean(), refreshError: z.boolean() }).optional(),
  root: z.string(), runtime: z.string(), configured: z.boolean(),
  worktree: z.object({
    hasUncommitted: z.boolean().nullable(),
    hasTrackedUncommitted: z.boolean().nullable().optional(),
    branch: z.string().nullable().optional(),
    baseBranch: z.string().nullable().optional(),
    aheadOfBase: z.number().int().nonnegative().nullable().optional(),
    headSha: z.string().nullable().optional(),
  }).default({ hasUncommitted: null }),
  profile: z.enum(['none', 'upstream', 'aifhub-classic', 'aifhub-openspec', 'aifhub-ultra', 'invalid']),
  selectionReset: z.boolean().optional(),
  threadState: z.string(),
  pendingQuestions: z.number().int().nonnegative().nullable(),
  pendingConfirmation: z.boolean().nullable().default(false),
  chatPlan: z.object({ seq: z.number().int(), hash: z.string().length(64), title: z.string(), accepted: z.boolean() }).optional(),
  sessionBrief: z.object({ target: z.string(), status: z.enum(['stale', 'missing', 'research', 'invalid', 'blocked', 'valid', 'fresh']), seq: z.number() }).optional(),
  rulesSync: z.object({ command: z.string(), seq: z.number() }).optional(),
  fixDefaults: z.object({ mode: z.enum(['ask', 'now', 'plan']), patch: z.boolean() }).optional(),
  phase: phaseSchema, phaseSource: z.string(),
  versions: z.object({ globalCli: z.string().nullable(), globalSource: z.string().nullable(), installed: z.string().nullable(),
    sourceVersion: z.string().nullable(), sourceWorktreeVersion: z.string().nullable(), sourceSha: z.string().nullable(), sourceDirty: z.boolean().nullable() }),
  upstream: z.object({ version: z.string().nullable(), sha: z.string().nullable(), ref: z.string().nullable(), checkedAt: z.string().nullable(), error: z.string().nullable() }),
  extensions: z.array(z.object({ name: z.string(), recordedVersion: z.string().nullable(), installedVersion: z.string().nullable(),
    source: z.string(), state: z.enum(['present', 'missing', 'invalid', 'version_mismatch']), contributions: z.array(z.string()), commands: z.array(z.string()).optional() })),
  preparation: z.array(z.object({
    id: z.string(), label: z.string(), optional: z.boolean(), paths: z.array(z.string()),
    state: z.enum(['found', 'missing', 'unknown']),
  })).optional(),
  preparationVisible: z.boolean().optional(),
  skills: z.array(z.string()), candidates: z.array(z.object({ path: z.string(), title: z.string(), kind: z.string(), closed: z.boolean().optional(),
    progress: z.object({ completed: z.number().int().nonnegative(), total: z.number().int().nonnegative(), verified: z.boolean() }).optional(),
    activeElsewhere: z.object({
      threadId: z.string(),
      title: z.string().nullable(),
      kind: z.enum(['worker', 'handoff']),
      workerCount: z.number().int().positive(),
    }).optional() })),
  target: z.object({ path: z.string(), title: z.string(), id: z.string(), kind: z.enum(['fast', 'full', 'fix', 'ultra', 'classic', 'openspec', 'basic']),
    verification: z.object({ contentHash: z.string().length(64), verified: z.boolean() }).optional(),
    settings: z.object({ commitStrategy: z.enum(['incremental', 'incremental-at-end', 'single-commit']).nullable(),
      methodology: z.enum(['implementation-first', 'tdd']).nullable(), tddGranularity: z.enum(['task-based', 'feature-based']).nullable() }).optional(),
    tasks: z.array(z.object({ id: z.string(), title: z.string(), done: z.boolean(), kind: z.literal('commit').optional(), outcome: z.literal('skipped').optional() })) }).nullable(),
  checks: z.array(z.object({ id: z.string(), label: z.string(), state: z.enum(['notrun', 'reported-pass', 'warn', 'fail', 'unknown']),
    detail: z.string(), path: z.string().nullable(), required: z.boolean(),
    chat: z.object({ seq: z.number(), at: z.string(), target: z.string(),
      result: z.lazy(() => gateResultSchema), freshness: z.enum(['unknown', 'unchanged', 'changed']),
      inputFingerprint: z.string().length(64).optional(), observedAt: z.string().optional() }).optional() })),
  actions: z.array(actionSchema), readiness: z.array(readinessStepSchema).default([]), diagnostics: z.array(z.string()),
  maintenance: z.object({
    unprocessedPatches: z.number().int().nonnegative(),
    totalPatches: z.number().int().nonnegative(),
    openRoadmapMilestones: z.number().int().nonnegative(),
  }).optional(),
  activeChildren: z.array(z.object({
    id: z.string(),
    title: z.string(),
    status: z.string(),
  })).optional(),
  planActiveElsewhere: z.object({
    threadId: z.string(),
    title: z.string().nullable(),
    kind: z.enum(['worker', 'handoff']),
    workerCount: z.number().int().positive(),
  }).nullable().optional(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export type Action = z.infer<typeof actionSchema>;
export type ReadinessStep = z.infer<typeof readinessStepSchema>;
export type Phase = z.infer<typeof phaseSchema>;
export type CardRequest = z.infer<typeof requestSchema>;
export const RESEARCH_TASK_MAX_LENGTH = 4000;
export const runSchema = requestSchema.extend({ fingerprint: z.string().length(64), actionId: z.string().min(1).max(100), requestId: z.string().uuid(),
  researchTask: z.string().trim().min(1).max(RESEARCH_TASK_MAX_LENGTH).optional(),
}).strict();
export const hostInputSchema = z.object({ root: z.string().min(1).max(4096), target: z.string().max(1000), phase: phaseSchema,
  runtime: z.string().max(100), sourceRepo: z.string().max(4096), checkUpdates: z.boolean(),
  providerSkills: z.array(z.string().max(100).regex(/^aif(?:-[a-z0-9]+)*$/)).max(120).optional(),
  upstreamRepo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), upstreamRef: z.string().max(200),
  cachedVersions: z.object({ versions: snapshotSchema.shape.versions, checkedAt: z.string() }).nullable().default(null),
  trustedAifDirs: trustedAifDirsSchema.optional(),
}).strict();
export type HostInput = z.input<typeof hostInputSchema>;
export const suggestionRequestSchema = z.object({ threadId: z.string().min(1).max(200) }).strict();
export const cardIdSchema = z.string().uuid();
export const cardVisibilitySchema = suggestionRequestSchema.extend({ cardId: cardIdSchema }).strict();
export const suggestionActionSchema = suggestionRequestSchema.extend({
  sourceKey: z.string().length(64), commandId: z.union([z.string().max(100).regex(/^aif(?:-[a-z0-9]+)*$/), z.literal('apply-improvements')]),
}).strict();
export const gateResultSchema = z.object({
  schema_version: z.literal(1), gate: z.enum(['verify', 'review', 'security', 'rules']),
  status: z.enum(['pass', 'warn', 'fail']), blocking: z.boolean(),
  blockers: z.array(z.object({ id: z.string().min(1).max(200), severity: z.enum(['error', 'warning']),
    file: z.string().max(1000).nullable().optional(), summary: z.string().min(1).max(2000) })).max(100),
  affected_files: z.array(z.string().max(1000)).max(200),
  suggested_next: z.object({ command: z.string().max(150).nullable(), reason: z.string().max(2000).nullable().default(null) }).nullable().default(null),
});
export type GateResult = z.infer<typeof gateResultSchema>;
export const suggestionsSchema = z.object({
  sourceKey: z.string(), fingerprint: z.string(), threadState: z.string(),
  gate: gateResultSchema.nullable().default(null), gateError: z.string().nullable().default(null), gateWarning: z.string().nullable().optional(),
  // 'plan' when the reply had no commands and chips come from the plan's next steps.
  origin: z.enum(['reply', 'plan']).default('reply'),
  items: z.array(z.object({ id: z.string(), command: z.string(), available: z.boolean(), reason: z.string(), probability: z.number().min(0).max(1).nullable().default(null),
    fromContext: z.boolean().optional(), label: z.string().optional(), kind: z.literal('improve-approval').optional() })),
});
export type Suggestions = z.infer<typeof suggestionsSchema>;
export const systemOneConnectionSchema = z.object({
  endpoint: z.string().trim().max(4096).refine(value => {
    try {
      const url = new URL(value);
      return /^https?:\/\//i.test(value) && url.pathname !== '/' && !url.username && !url.password && !url.hash;
    } catch { return false; }
  }, 'Укажите полный HTTP(S) URL с путём к API.'),
  model: z.string().trim().min(1).max(300),
}).strict();
export const chipScoringStateSchema = z.object({
  enabled: z.boolean().default(false),
  suggestFromContext: z.boolean().default(false),
  connection: systemOneConnectionSchema.nullable().default(null),
  revision: z.string().default(''),
  source: z.enum(['catalog', 'manual']).default('catalog'),
  catalogName: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
  lastScoredAt: z.number().nullable().default(null),
  lastRequestAt: z.number().nullable().default(null),
});
export type ChipScoringState = z.infer<typeof chipScoringStateSchema>;
export const RESEARCH_ROLES = ['research', 'research2', 'research3'] as const;
export type ResearchRole = typeof RESEARCH_ROLES[number];
export const CHECKER_ROLES = ['verify', 'review'] as const;
export type CheckerRole = typeof CHECKER_ROLES[number];
export const DELEGATION_ROLES = ['implement', ...RESEARCH_ROLES, ...CHECKER_ROLES] as const;
export const delegationRoleSchema = z.enum(DELEGATION_ROLES);
export type DelegationRole = z.infer<typeof delegationRoleSchema>;
export const checkerToggleSchema = z.object({ verify: z.boolean(), review: z.boolean() }).strict();
export type CheckerToggle = z.infer<typeof checkerToggleSchema>;

const id = z.string().regex(/^[\w.-]{1,100}$/);
export const delegationChoiceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('self') }).strict(),
  z.object({ mode: z.literal('bb'), providerId: id, model: z.string().regex(/^[^\s?&#]{1,200}$/), reasoning: id.optional(), tier: id.optional(), parallel: z.number().int().min(2).max(4).optional() }).strict(),
]);
export type DelegationChoice = z.infer<typeof delegationChoiceSchema>;
export const delegationDefaultsSchema = z.object({
  implement: delegationChoiceSchema,
  research: delegationChoiceSchema,
  research2: delegationChoiceSchema,
  research3: delegationChoiceSchema,
  verify: delegationChoiceSchema.default({ mode: 'self' }),
  review: delegationChoiceSchema.default({ mode: 'self' }),
}).strict();
export type DelegationDefaults = z.infer<typeof delegationDefaultsSchema>;
export const delegationStateSchema = z.object({
  choice: delegationChoiceSchema,
  /** Model for research worker 1 (Explore) of every AI Factory skill; self = the agent's own subagent. */
  research: delegationChoiceSchema,
  /** Research workers 2 and 3; self = same as worker 1. */
  research2: delegationChoiceSchema,
  research3: delegationChoiceSchema,
  verify: delegationChoiceSchema.default({ mode: 'self' }),
  review: delegationChoiceSchema.default({ mode: 'self' }),
  configured: z.boolean(),
  // phases.implement points at an agent this plugin does not manage.
  foreign: z.string().nullable(),
  error: z.string().nullable(),
  // Set only on the setDelegation response when legacy runner files were removed.
  removedLegacy: z.boolean().optional(),
});
export type DelegationState = z.infer<typeof delegationStateSchema>;
export function modelSpec(c: Extract<DelegationChoice, { mode: 'bb' }>) {
  const query = [c.reasoning && `reasoning=${c.reasoning}`, c.tier && `tier=${c.tier}`, c.parallel && `parallel=${c.parallel}`].filter(Boolean).join('&');
  return `${c.providerId}/${c.model}${query ? `?${query}` : ''}`;
}

// Skills this plugin ships to agents (package.json bb.skills); their chips need no AI Factory install.
export const PLUGIN_SKILLS = ['aif-chat', 'aif-scout'] as const;

// ── lee-to/aif-handoff UI & RPC contract schemas (strict JSON, no undefined output fields) ──

export const aifHandoffCoreStatusSchema = z.enum(TASK_STATUSES);
export type AifHandoffCoreStatus = z.infer<typeof aifHandoffCoreStatusSchema>;

export const handoffUiStatusSchema = z.enum([
  'grilling',
  ...TASK_STATUSES,
  'stopped',
]);
export type HandoffUiStatus = z.infer<typeof handoffUiStatusSchema>;

export const handoffErrorCategorySchema = z.enum([
  // 1) RuntimeExecutionError.category (lib/handoff-core/runtime/errors.ts)
  'rate_limit',
  'auth',
  'permission',
  'timeout',
  'stream',
  'transport',
  'model_not_found',
  'context_length',
  'content_filter',
  // 2) BranchIsolationError.kind (lib/handoff-core/shared/gitIsolation.ts)
  'dirty_worktree',
  'branch_drift',
  'branch_missing',
  'base_branch_unavailable',
  'base_update_failed',
  'git_checkout_or_create_failed',
  'git_repo_invalid',
  // 3) StageManualBlockError & BB Thread lifecycle & verify gate
  'spawn_rejected',
  'skill_not_found',
  'worker_stalled',
  'worker_deleted',
  'verify_blocking_gate',
  'verify_invalid_gate',
  'verify_remediation_failed',
  'plan_missing_or_invalid',
  'grilling_interrupted',
  'unknown',
]);
export type HandoffErrorCategory = z.infer<typeof handoffErrorCategorySchema>;

export const handoffRecoveryFixKindSchema = z.enum([
  'commit_dirty',
  'stash_dirty',
  'discard_dirty',
  'restore_branch',
  'repair_git_head',
]);
export type HandoffRecoveryFixKind = z.infer<typeof handoffRecoveryFixKindSchema>;

export const handoffFailedStageSchema = z.enum([
  'grilling',
  'planner',
  'improver',
  'plan-checker',
  'implementer',
  'verifier',
  'verify-fix',
  'reviewer',
  'security-sidecar',
  'review-gate',
  'fast-fix',
  'commit',
]);
export type HandoffFailedStage = z.infer<typeof handoffFailedStageSchema>;

export const handoffRoleKeySchema = z.enum([
  'exploreModel',
  'planner',
  'improveModel',
  'coder',
  'fixerModel',
  'fixerStrongModel',
  'verifier',
  'reviewer',
  'securityModel',
]);
export type HandoffRoleKey = z.infer<typeof handoffRoleKeySchema>;

export const handoffBlockGateBlockerSchema = z.object({
  id: z.string(),
  severity: z.enum(['error', 'warning']),
  file: z.string().nullable(),
  summary: z.string(),
});
export type HandoffBlockGateBlocker = z.infer<typeof handoffBlockGateBlockerSchema>;

export const handoffBlockInfoSchema = z.object({
  errorCategory: handoffErrorCategorySchema,
  blockedFromStatus: aifHandoffCoreStatusSchema,
  failedStage: handoffFailedStageSchema,
  failedRole: handoffRoleKeySchema,
  blockedReason: z.string(),
  retryAfter: z.string().nullable(),
  retryCount: z.number().int().nonnegative(),
  canRetry: z.boolean(),
  canSwitchModel: z.boolean(),
  dirtyFiles: z.array(dirtyFileEntrySchema),
  branch: z.object({
    expected: z.string(),
    actual: z.string().nullable(),
  }).nullable(),
  hungCommand: z.string().nullable(),
  gateBlockers: z.array(handoffBlockGateBlockerSchema),
  /** What BB or the provider answered, redacted: `blockedReason` names only the kind of failure. */
  providerMessage: z.string().optional(),
});
export type HandoffBlockInfo = z.infer<typeof handoffBlockInfoSchema>;

export const mergeToBaseResultSchema = z.object({
  ok: z.boolean(),
  merged: z.boolean(),
  pushed: z.boolean(),
  alreadyUpToDate: z.boolean().optional(),
  checkedOutBaseBranch: z.boolean().optional(),
  sourceBranch: z.string(),
  baseBranch: z.string(),
  mergeCommitSha: z.string().nullable(),
  pushError: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export type MergeToBaseResult = z.infer<typeof mergeToBaseResultSchema>;

export const handoffWorkerChipSchema = z.object({
  attemptId: z.string(),
  stage: z.string(),
  role: z.string(),
  threadId: z.string().nullable(),
  parentThreadId: z.string().nullable().optional(),
  state: z.enum(['reserved', 'sent', 'completed', 'failed', 'cancelled']),
  modelLabel: z.string().nullable(),
  providerId: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  worktree: z.boolean().optional(),
  taskLabel: z.string().nullable(),
  round: z.number().int().nullable(),
  reason: z.string().nullable(),
  startedAt: z.number().int().nullable().optional(),
  endedAt: z.number().int().nullable().optional(),
  parallelGroup: z.string().nullable().optional(),
});
export type HandoffWorkerChip = z.infer<typeof handoffWorkerChipSchema>;

export const handoffManualReviewInfoSchema = z.object({
  required: z.boolean(),
  handoffReason: z.enum([
    'new_blockers_after_rework',
    'malformed_review_output_fallback',
    'max_iterations',
  ]).nullable(),
  iteration: z.number().int().nonnegative(),
  maxIterations: z.number().int().positive(),
  blockingFindings: z.array(z.object({
    id: z.string(),
    source: z.enum(['code_review', 'security_audit', 'review_gate']),
    text: z.string(),
  })),
  autoReworkAt: z.string().nullable().optional(),
  autoReworkRoundsUsed: z.number().int().nonnegative().optional(),
  autoReworkMaxRounds: z.number().int().positive().optional(),
  autoReworkCancelled: z.boolean().optional(),
});
export type HandoffManualReviewInfo = z.infer<typeof handoffManualReviewInfoSchema>;

export const handoffRecoveryFixViewSchema = z.object({
  id: z.string().optional(),
  threadId: z.string(),
  fixKind: handoffRecoveryFixKindSchema,
  label: z.string(),
  state: z.enum(['running', 'failed']),
  error: z.string().nullable(),
});
export type HandoffRecoveryFixView = z.infer<typeof handoffRecoveryFixViewSchema>;

export const handoffGrillingStallKindSchema = z.enum([
  'missing_brief_or_question',
  'invalid_brief_json',
]);
export type HandoffGrillingStallKind = z.infer<typeof handoffGrillingStallKindSchema>;

export const handoffCommitStatusSchema = z.enum([
  'idle',
  'pending',
  'running',
  'committed',
  'no_changes',
  'not_applicable',
  'failed',
]);
export type HandoffCommitStatus = z.infer<typeof handoffCommitStatusSchema>;

export const handoffCommitInfoSchema = z.object({
  status: handoffCommitStatusSchema,
  sha: z.string().nullable(),
  error: z.string().nullable(),
  defaultOnApprove: z.boolean(),
});
export type HandoffCommitInfo = z.infer<typeof handoffCommitInfoSchema>;

export const handoffPermittedActionSchema = z.enum([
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
  'resume_paused',
  'request_verify_rework',
]);
export type HandoffPermittedAction = z.infer<typeof handoffPermittedActionSchema>;

export const handoffRunViewSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  hostId: z.string(),
  status: handoffUiStatusSchema,
  revision: z.number().int().nonnegative(),
  stopping: z.boolean(),
  autoMode: z.boolean(),
  isFix: z.boolean(),
  plannerMode: z.enum(['fast', 'full']),
  planPath: z.string(),
  branchName: z.string().nullable(),
  baseBranch: z.string().nullable().optional(),
  aheadOfBase: z.number().int().nonnegative().nullable().optional(),
  startedAt: z.number().int().nullable().optional(),
  reworkRequested: z.boolean(),
  runPlanImprove: z.boolean(),
  runPostVerify: z.boolean(),
  skipReview: z.boolean(),
  exploreEnabled: z.boolean(),
  checklistProgress: z.object({
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }).nullable(),
  reviewIterationCount: z.number().int().nonnegative(),
  maxReviewIterations: z.number().int().positive(),
  verifyFixAttempt: z.number().int().nonnegative(),
  verifyMaxFixAttempts: z.number().int().nonnegative(),
  question: z.string().nullable(),
  grillingStallKind: handoffGrillingStallKindSchema.nullable(),
  summary: z.string().nullable(),
  permittedActions: z.array(handoffPermittedActionSchema),
  block: handoffBlockInfoSchema.nullable(),
  manualReview: handoffManualReviewInfoSchema.nullable(),
  recoveryFix: handoffRecoveryFixViewSchema.nullable(),
  activeWorkers: z.array(handoffWorkerChipSchema),
  completedSources: z.array(handoffWorkerChipSchema),
  originThreadId: z.string().nullable().optional(),
  paused: z.boolean().optional(),
  verifyOnly: z.boolean().optional(),
  planChecking: z.boolean().optional(),
  grillingAwaitingReply: z.boolean().optional(),
  commit: handoffCommitInfoSchema.nullable().optional(),
  recentError: z.string().nullable().optional(),
});
export type HandoffRunView = z.infer<typeof handoffRunViewSchema>;

export const handoffLinkedRunViewSchema = z.object({
  originThreadId: z.string(),
  handoffThreadId: z.string(),
  taskId: z.string(),
  planPath: z.string(),
  planTitle: z.string(),
  verifyOnly: z.boolean(),
  status: handoffUiStatusSchema,
  stopping: z.boolean(),
  branchName: z.string().nullable(),
  checklistProgress: z.object({
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }).nullable(),
  reviewIterationCount: z.number().int().nonnegative(),
  maxReviewIterations: z.number().int().positive(),
  needsAttention: z.boolean(),
  attentionReason: z.string().nullable(),
  blockingCount: z.number().int().nonnegative(),
  summary: z.string().nullable(),
  importedAt: z.string().nullable(),
  canImportSummary: z.boolean(),
  updatedAt: z.string(),
  paused: z.boolean().optional(),
  commitStatus: handoffCommitStatusSchema.nullable().optional(),
  modeError: z.string().nullable().optional(),
});
export type HandoffLinkedRunView = z.infer<typeof handoffLinkedRunViewSchema>;

export const sidebarThreadStatusBadgeSchema = z.object({
  kind: z.enum(['handoff', 'linked']),
  tone: z.enum(['live', 'warning', 'accent', 'muted']),
  label: z.string().min(1),
  needsAttention: z.boolean(),
});
export type SidebarThreadStatusBadge = z.infer<typeof sidebarThreadStatusBadgeSchema>;

/** Recursively strips keys whose value is `undefined` from plain objects so RPC outputs pass `normalizeRpcJsonResult`. */
export function cleanRpcObject<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cleanRpcObject) as unknown as T;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = cleanRpcObject(v);
  }
  return out as T;
}
