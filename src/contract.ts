import type { defineRpcContract as DefineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  aifProjectConfigDataSchema,
  aifProjectConfigHostResultSchema,
  aifProjectConfigPatchSchema,
  aifProjectConfigViewSchema,
} from './project/aif-config.ts';
import {
  handoffSettingsViewSchema,
  profileSchema,
  providerDisplaySchema,
  researchSchema,
  scopeSchema,
  selectionSchema,
  settingsSchema,
} from './handoff/handoff-settings.ts';
import {
  CHECKER_ROLES,
  checkerToggleSchema,
  delegationChoiceSchema,
  delegationDefaultsSchema,
  delegationRoleSchema,
  delegationStateSchema,
  handoffLinkedRunViewSchema,
  handoffRecoveryFixKindSchema,
  handoffRunViewSchema,
  mergeToBaseResultSchema,
  sidebarThreadStatusBadgeSchema,
  systemOneConnectionSchema,
} from './model.ts';
import { phaseSchema, requestSchema, runSchema, snapshotSchema, hostInputSchema, suggestionRequestSchema, suggestionActionSchema, suggestionsSchema, gateResultSchema, cardVisibilitySchema } from './model.ts';
import { SKIPPABLE_STEPS } from './workflow/readiness.ts';
import { WORKFLOW_MODES } from './workflow/aif-mode.ts';
import { CHIP_SCORING_TAG, projectTag, threadTag } from './project/live-updates.ts';
import { hwaHostContract, trustedAifDirsSchema } from '../lib/handoff-core/seam/host-contract.ts';
import { TASK_EVENTS } from '../lib/handoff-core/shared/types.ts';
// The app bundle cannot import the server SDK at runtime; defineRpcContract is an identity helper.
const defineRpcContract: typeof DefineRpcContract = contract => contract;
export const delegationViewSchema = delegationStateSchema.extend({
  providers: z.array(z.object({ id: z.string(), name: z.string() })),
  children: z.array(z.object({ id: z.string(), title: z.string().nullable(), status: z.string(), providerId: z.string().nullable(), updatedAt: z.string(), worktree: z.boolean(),
    execution: z.object({ model: z.string(), reasoning: z.string().nullable() }).nullable(),
    fallback: z.object({ from: z.string(), to: z.string(), reason: z.string() }).nullable(),
    mismatch: z.string().nullable() })),
  defaults: delegationDefaultsSchema.nullable(),
  handoffDefaults: profileSchema.nullable().optional(),
  aifConfigDefaults: aifProjectConfigDataSchema.nullable().optional(),
  workflowModeDefault: z.enum(WORKFLOW_MODES).nullable().optional(),
  appliedDefaults: z.string().nullable(),
  checkersEnabled: checkerToggleSchema,
  providerDisplay: z.record(z.string(), providerDisplaySchema).optional(),
});
export const workspaceProbeSchema = z.object({
  exists: z.boolean(),
  configured: z.boolean(),
  isEmpty: z.boolean(),
  hasGit: z.boolean(),
  hasGitHead: z.boolean(),
});
export type WorkspaceProbe = z.infer<typeof workspaceProbeSchema>;
export const aifModeViewSchema = z.object({
  projectId: z.string(),
  on: z.boolean(),
  configured: z.boolean().nullable(),
  needsActivation: z.boolean().optional(),
  workspace: workspaceProbeSchema.nullable().optional(),
});
export const workflowModeSchema = z.enum(WORKFLOW_MODES);
export const workflowModeScopeInput = z.object({
  threadId: z.string().min(1).max(200).optional(),
  projectId: z.string().min(1).max(200).optional(),
  environmentId: z.string().min(1).max(200).optional(),
  hostId: z.string().min(1).max(200).optional(),
  path: z.string().min(1).max(4096).optional(),
  folderId: z.string().min(1).max(200).optional(),
}).strict();
export const workflowModeViewSchema = z.object({
  projectId: z.string(),
  mode: workflowModeSchema,
  scopeKey: z.string(),
  scopeLevel: z.enum(['project', 'section']),
  scopeLabel: z.string().nullable(),
  inherited: z.boolean(),
  projectMode: workflowModeSchema,
  lastActiveMode: z.enum(['aif', 'handoff']).optional(),
});
export type WorkflowModeView = z.infer<typeof workflowModeViewSchema>;
export type DelegationView = z.infer<typeof delegationViewSchema>;
export const chipScoringViewSchema = z.object({
  connection: systemOneConnectionSchema.nullable(),
  enabled: z.boolean(), suggestFromContext: z.boolean().default(false), source: z.enum(['catalog', 'manual']), catalogName: z.string().nullable(),
  catalogAvailable: z.boolean(), catalogNames: z.array(z.string()), manualKeySet: z.boolean(),
  lastError: z.string().nullable(), lastScoredAt: z.number().nullable(), lastRequestAt: z.number().nullable().default(null),
});
export type ChipScoringView = z.infer<typeof chipScoringViewSchema>;
const chipScoringInput = z.object({
  enabled: z.boolean().optional(), suggestFromContext: z.boolean().optional(), source: z.enum(['catalog', 'manual']).optional(),
  catalogName: z.string().max(200).nullable().optional(), manualKey: z.string().max(500).nullable().optional(),
  connection: systemOneConnectionSchema.nullable().optional(), customKey: z.string().trim().min(1).max(4096).optional(),
}).strict();
export type ChipScoringInput = z.infer<typeof chipScoringInput>;
const rootInput = z.object({ root: z.string().min(1).max(4096) }).strict();
export const hostContract = defineRpcContract({
  resolveSkillFile: {
    input: z.object({
      root: z.string().min(1).max(4096),
      fallbackRoot: z.string().min(1).max(4096).optional(),
      skill: z.string().regex(/^aif(?:-[a-z0-9]+)*$/),
      trustedAifDirs: trustedAifDirsSchema.optional(),
    }).strict(),
    output: z.object({ path: z.string().nullable(), content: z.string().nullable().optional() }),
    experimental_retryable: true,
  },
  collect: { input: hostInputSchema, output: snapshotSchema, experimental_retryable: true },
  probeWorkspace: { input: rootInput, output: workspaceProbeSchema, experimental_retryable: true },
  delegation: { input: z.object({ root: z.string().min(1).max(4096), readOnly: z.boolean().optional(), trustedAifDirs: trustedAifDirsSchema.optional() }).strict(), output: delegationStateSchema, experimental_retryable: true },
  setDelegation: { input: z.object({ root: z.string().min(1).max(4096), choice: delegationChoiceSchema, role: delegationRoleSchema.optional(), trustedAifDirs: trustedAifDirsSchema.optional() }).strict(), output: delegationStateSchema },
  readAifConfig: { input: rootInput.extend({ trustedAifDirs: trustedAifDirsSchema.optional() }), output: aifProjectConfigHostResultSchema, experimental_retryable: true },
  writeAifConfig: {
    input: z.object({
      root: z.string().min(1).max(4096),
      patch: aifProjectConfigPatchSchema,
      onlyIfUntouchedDefault: z.boolean().optional(),
      expectedRawSha256: z.string().nullable().optional(),
      trustedAifDirs: trustedAifDirsSchema.optional(),
    }).strict(),
    output: aifProjectConfigHostResultSchema,
  },
  watch: { input: z.object({ root: z.string().min(1).max(4096), trustedAifDirs: trustedAifDirsSchema.optional() }).strict(), output: z.object({ ok: z.literal(true) }) },
  unwatch: { input: z.object({ root: z.string().min(1).max(4096) }).strict(), output: z.object({ ok: z.literal(true) }) },
  savePlan: { input: z.object({ root: z.string().min(1).max(4096), threadId: z.string().regex(/^[\w-]{1,200}$/),
    seq: z.number().int().nonnegative(), hash: z.string().regex(/^[a-f0-9]{64}$/), text: z.string().min(1).max(96000) }).strict(),
    output: z.object({ path: z.string() }), experimental_retryable: true },
  markPlanVerified: { input: z.object({ root: z.string().min(1).max(4096), target: z.string().min(1).max(1000), expectedHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    output: z.object({ path: z.string(), verified: z.literal(true) }), experimental_retryable: false },
  createWorktree: {
    input: z.object({
      basePath: z.string().min(1).max(4096),
      name: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
      ref: z.string().max(200).optional(),
      seed: z.boolean().optional(),
      pathKey: z.string().trim().min(1).max(500).optional(),
    }).strict(),
    output: z.object({
      root: z.string(),
      path: z.string(),
      sha: z.string(),
      reused: z.boolean().optional(),
    }),
    experimental_retryable: false,
  },
  removeWorktree: {
    input: z.object({
      basePath: z.string().trim().min(1).max(4096).optional(),
      root: z.string().trim().min(1).max(4096).optional(),
      pathKey: z.string().trim().min(1).max(500).optional(),
    }).strict().refine(
      value => Boolean(value.pathKey || (value.basePath && value.root)),
      'Either pathKey or both basePath and root are required',
    ),
    output: z.object({ removed: z.literal(true) }),
    experimental_retryable: true,
  },
  headCommit: { input: rootInput, output: z.object({ sha: z.string() }), experimental_retryable: true },
  bringBack: { input: z.object({ root: z.string().min(1).max(4096), copy: z.string().min(1).max(4096) }).strict(),
    output: z.object({ applied: z.boolean(), empty: z.boolean().optional(), partial: z.boolean().optional(), files: z.array(z.string()), error: z.string().optional() }), experimental_retryable: false },
  inspectMergeTargets: {
    input: z.object({
      root: z.string().min(1).max(4096),
      sourceBranch: z.string().min(1).max(250).optional(),
      baseBranch: z.string().min(1).max(250),
    }).strict(),
    output: z.object({
      ok: z.boolean(),
      rootTop: z.string().nullable(),
      baseWorktreePath: z.string().nullable(),
      sourceSha: z.string().nullable().optional(),
      error: z.string().nullable(),
    }),
    experimental_retryable: true,
  },
  mergeToBase: {
    input: z.object({
      root: z.string().min(1).max(4096),
      sourceBranch: z.string().min(1).max(250).optional(),
      baseBranch: z.string().min(1).max(250),
      push: z.boolean().default(false),
      expectedBaseWorktreePath: z.string().min(1).max(4096).nullable().optional(),
      expectedSourceSha: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
    }).strict(),
    output: mergeToBaseResultSchema,
    experimental_retryable: false,
  },
  readBrief: { input: z.object({ path: z.string().min(1).max(4096), root: z.string().min(1).max(4096).optional() }).strict(), output: z.object({ text: z.string() }), experimental_retryable: true },
  ...hwaHostContract,
});
const dispatchResult = z.object({ sent: z.boolean(), message: z.string(), stale: z.literal(true).optional() });

export const hostSignals = {
  filesChanged: { payload: z.object({ root: z.string() }) },
  watchLost: { payload: z.object({ root: z.string(), reason: z.string().max(500) }) },
};
export const systemInstructionModePreviewSchema = z.object({
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  instructions: z.string(),
  stageNote: z.string().optional(),
});
export const systemInstructionsPreviewSchema = z.object({
  enabled: z.boolean(),
  modes: z.object({
    off: systemInstructionModePreviewSchema,
    aif: systemInstructionModePreviewSchema,
    handoff: systemInstructionModePreviewSchema,
  }),
});

export const handoffModeViewSchema = z.object({
  mode: z.enum(['off', 'pending_if_busy', 'arming', 'armed', 'grilling', 'active', 'stopping', 'stopped', 'error']),
  activation: z.string().nullable(),
  interview: z.boolean(),
  research: researchSchema.extend({
    offered: z.boolean(),
    environmentId: z.string(),
  }).nullable(),
  reason: z.string().nullable(),
  planner: selectionSchema.nullable(),
  previous: selectionSchema.nullable(),
  localAif: z.boolean().nullable(),
  resumableTask: z.object({
    id: z.string(),
    status: z.string(),
    title: z.string(),
  }).nullable().optional(),
});
export const handoffModeView = handoffModeViewSchema;
export type HandoffModeView = z.infer<typeof handoffModeViewSchema>;

export const handoffDraftViewSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string(),
  research: researchSchema,
  offered: z.boolean(),
  previous: selectionSchema.nullable(),
  selected: selectionSchema,
});
export const draftView = handoffDraftViewSchema;
export type HandoffDraft = z.infer<typeof handoffDraftViewSchema>;

// Exported separately so server.ts can wire all 13 handlers in Task 14 alongside `...handoffRpcContract` in `rpcContract`.
export const handoffRpcContract = defineRpcContract({
  handoffStatus: {
    input: suggestionRequestSchema,
    output: handoffRunViewSchema.nullable(),
    tags: input => [threadTag(input.threadId)],
  },
  handoffOriginLink: {
    input: suggestionRequestSchema,
    output: handoffLinkedRunViewSchema.nullable(),
    tags: input => [threadTag(input.threadId)],
  },
  sidebarThreadStatuses: {
    input: z.object({ threadIds: z.array(z.string().min(1)).max(200) }),
    output: z.record(z.string(), sidebarThreadStatusBadgeSchema.nullable()),
    tags: () => ['handoff-sidebar'],
  },
  handoffImportSummary: {
    input: z.object({
      threadId: z.string().min(1).max(200),
      handoffThreadId: z.string().min(1).max(200),
    }).strict(),
    output: z.object({
      ok: z.literal(true),
      sent: z.boolean(),
      importedAt: z.string(),
    }),
  },
  handoffTaskEvent: {
    input: z.object({
      threadId: z.string().min(1).max(200),
      taskId: z.string().min(1).max(200),
      revision: z.number().int().nonnegative(),
      event: z.enum([...TASK_EVENTS, 'resume_paused', 'request_verify_rework'] as const),
      comment: z.string().max(16000).nullable().default(null),
      commitOnApprove: z.boolean().default(false),
    }).strict(),
    output: handoffRunViewSchema,
  },
  handoffRecoveryFix: {
    input: z.object({
      threadId: z.string().min(1).max(200),
      taskId: z.string().min(1).max(200),
      revision: z.number().int().nonnegative(),
      fixKind: handoffRecoveryFixKindSchema,
      targetPaths: z.array(z.string().min(1).max(1000)).max(200).default([]),
    }).strict(),
    output: handoffRunViewSchema,
  },
  cancelHandoffRecoveryFix: {
    input: z.object({
      threadId: z.string().min(1).max(200),
      taskId: z.string().min(1).max(200),
      revision: z.number().int().nonnegative(),
      fixId: z.string().min(1).max(200).optional(),
    }).strict(),
    output: handoffRunViewSchema,
  },
  handoffCancelAutoRework: {
    input: suggestionRequestSchema,
    output: handoffRunViewSchema.nullable(),
  },
  handoffLaunchPlan: {
    input: z.object({
      threadId: z.string().min(1).max(200),
      planPath: z.string().min(1).max(1000),
      planTitle: z.string().max(300).optional(),
      planKind: z.enum(['fast', 'full', 'fix', 'classic']).optional(),
      verifyOnly: z.boolean().optional(),
    }).strict(),
    output: z.object({
      threadId: z.string(),
      taskId: z.string(),
      status: z.string(),
    }),
  },
  handoffMode: {
    input: suggestionRequestSchema,
    output: handoffModeViewSchema,
    tags: input => [threadTag(input.threadId)],
  },
  enableHandoff: {
    input: suggestionRequestSchema.extend({
      previous: selectionSchema.nullable(),
      remember: z.boolean().optional(),
      forceNew: z.boolean().optional(),
    }).strict(),
    output: handoffModeViewSchema,
  },
  stopHandoff: {
    input: suggestionRequestSchema.extend({
      toAif: z.boolean(),
      armedActivation: z.string().optional(),
      remember: z.boolean().optional(),
    }).strict(),
    output: handoffModeViewSchema,
  },
  setThreadResearch: {
    input: suggestionRequestSchema.extend({
      activation: z.string().min(1).max(200),
      patch: researchSchema.partial(),
    }).strict(),
    output: handoffModeViewSchema,
  },
  prepareHandoffDraft: {
    input: z.object({
      projectId: z.string().min(1).max(200),
      hostId: z.string().min(1).max(200).optional(),
      environmentId: z.string().min(1).max(200).optional(),
      folderId: z.string().min(1).max(200).optional(),
      path: z.string().min(1).max(4096).optional(),
      previous: selectionSchema.nullable(),
      research: researchSchema.partial().optional(),
      system: z.boolean().optional(),
    }).strict(),
    output: handoffDraftViewSchema,
  },
  cancelHandoffDraft: {
    input: z.object({
      projectId: z.string().min(1).max(200),
      id: z.string().min(1).max(200).optional(),
    }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  handoffDraft: {
    input: z.object({
      projectId: z.string().min(1).max(200),
      id: z.string().min(1).max(200),
    }).strict(),
    output: handoffDraftViewSchema.nullable(),
  },
  handoffSettings: {
    input: workflowModeScopeInput.extend({ scope: scopeSchema }).strict(),
    output: handoffSettingsViewSchema,
    tags: input => [
      'handoff-settings',
      ...(input.threadId ? [threadTag(input.threadId)] : input.projectId ? [projectTag(input.projectId)] : []),
    ],
  },
  setHandoffSettings: {
    input: workflowModeScopeInput.extend({
      scope: scopeSchema,
      patch: profileSchema,
      inherit: settingsSchema.keyof().optional(),
      inheritKeys: z.array(settingsSchema.keyof()).optional(),
    }).strict(),
    output: handoffSettingsViewSchema,
  },
});

export const rpcContract = defineRpcContract({
  systemInstructionsPreview: { input: z.object({}).strict(), output: systemInstructionsPreviewSchema, experimental_retryable: true,
    tags: () => ['system-instructions'] },
  planDocument: { input: z.object({ threadId: z.string().min(1).max(200), text: z.string().min(1).max(96000) }).strict(),
    output: z.object({ path: z.string(), seq: z.number(), hash: z.string(), environmentId: z.string() }).nullable() },
  status: { input: requestSchema.extend({ checkUpdates: z.boolean().default(false), force: z.boolean().default(false) }), output: snapshotSchema,
    tags: input => [threadTag(input.threadId)] },
  resetSelection: { input: z.object({ threadId: z.string().min(1).max(200) }).strict(), output: z.object({ reset: z.literal(true) }) },
  setPreparationVisibility: { input: requestSchema.pick({ threadId: true }).extend({ visible: z.boolean() }),
    output: z.object({ visible: z.boolean() }) },
  cardVisibility: { input: cardVisibilitySchema, output: z.object({ state: z.enum(['current', 'superseded', 'hidden']) }),
    tags: input => [threadTag(input.threadId)] },
  run: { input: runSchema, output: dispatchResult.extend({ newTask: z.boolean().optional() }) },
  suggestions: { input: suggestionRequestSchema, output: suggestionsSchema,
    tags: input => [threadTag(input.threadId)] },
  dismissSuggestion: { input: suggestionActionSchema, output: z.object({ dismissed: z.literal(true) }) },
  delegation: { input: workflowModeScopeInput, output: delegationViewSchema,
    tags: input => [...(input.threadId ? [threadTag(input.threadId)] : input.projectId ? [projectTag(input.projectId)] : [])] },
  setDelegation: { input: workflowModeScopeInput.extend({ choice: delegationChoiceSchema, role: delegationRoleSchema.optional() }).strict(), output: delegationViewSchema },
  setDelegationDefaults: { input: workflowModeScopeInput.extend({ action: z.enum(['from-project', 'apply', 'clear']) }).strict(), output: delegationViewSchema },
  setCheckerEnabled: {
    input: workflowModeScopeInput.extend({ role: z.enum(CHECKER_ROLES), enabled: z.boolean() }).strict(),
    output: delegationViewSchema,
  },
  chipScoring: { input: z.object({}).strict(), output: chipScoringViewSchema,
    tags: () => [CHIP_SCORING_TAG] },
  setChipScoring: { input: chipScoringInput, output: chipScoringViewSchema },
  checkChipScoring: { input: z.object({}).strict(), output: chipScoringViewSchema, experimental_retryable: false },
  setReadinessSkip: { input: z.object({ threadId: z.string().min(1).max(200), stepId: z.enum(SKIPPABLE_STEPS), skipped: z.boolean() }).strict(), output: z.object({ ok: z.literal(true) }) },
  runSuggestion: { input: suggestionActionSchema.extend({ fingerprint: z.string().length(64), requestId: z.string().uuid() }), output: dispatchResult.extend({
    command: z.string().optional(),
    data: z.object({ source: z.literal('aif-chat'), sourceKey: z.string(), commandId: z.string(), fingerprint: z.string(), gate: gateResultSchema.nullable() }).optional() }) },
  aifMode: { input: workflowModeScopeInput, output: aifModeViewSchema, experimental_retryable: true,
    tags: (input, output) => [projectTag(output.projectId), ...(input.threadId ? [threadTag(input.threadId)] : [])] },
  setAifMode: { input: workflowModeScopeInput.extend({ on: z.boolean(), remember: z.boolean().optional() }).strict(), output: aifModeViewSchema },
  workflowMode: { input: workflowModeScopeInput, output: workflowModeViewSchema, experimental_retryable: true,
    tags: (input, output) => [projectTag(output.projectId), ...(input.threadId ? [threadTag(input.threadId)] : [])] },
  setWorkflowMode: { input: workflowModeScopeInput.extend({ mode: workflowModeSchema.nullable(), targetScope: z.enum(['auto', 'project', 'section']).optional() }).strict(), output: workflowModeViewSchema },
  aifProjectConfig: { input: workflowModeScopeInput, output: aifProjectConfigViewSchema, experimental_retryable: true,
    tags: input => ['aif-project-config', ...(input.threadId ? [threadTag(input.threadId)] : input.projectId ? [projectTag(input.projectId)] : [])] },
  setAifProjectConfig: { input: workflowModeScopeInput.extend({ patch: aifProjectConfigPatchSchema }).strict(), output: aifProjectConfigViewSchema },
  mergeToBase: {
    input: z.object({
      threadId: z.string().min(1).max(200),
      sourceBranch: z.string().min(1).max(250).optional(),
      baseBranch: z.string().min(1).max(250).optional(),
      target: z.string().max(1000).optional(),
      phase: phaseSchema.optional(),
      fingerprint: z.string().min(1).max(200).optional(),
      /** Accepted from already open older cards but ignored: the merge buttons never push. */
      push: z.boolean().optional(),
    }).strict(),
    output: mergeToBaseResultSchema,
    experimental_retryable: false,
  },
  ...handoffRpcContract,
});
