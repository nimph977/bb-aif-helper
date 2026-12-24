import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createFakePluginHost, makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin, { resolveThreadEnvironmentId } from '../src/server.ts';
import { hasActiveHandoffRunOnCheckout, readTaskRevision, recordHandoffThreadLink } from '../src/handoff/handoff-server-bridge.ts';
import { readDelegation, writeDelegation } from '../src/handoff/delegation.ts';
import { parseHandoffStartThreads } from '../src/handoff/handoff-start-threads.ts';
import { DEFAULT_AIF_PROJECT_CONFIG } from '../src/project/aif-config.ts';
import { cleanRpcObject } from '../src/model.ts';
import { threadRuntime } from './fixtures.ts';
import { findTaskById, handoffTaskExecution, setTaskFields, transitionTaskStatus } from '../lib/handoff-core/data/index.ts';
import { START_NOTICE } from '../lib/handoff-core/seam/start-notice.ts';
import type { TaskStatus } from '../lib/handoff-core/shared/types.ts';
import { executeSubagentQuery } from '../lib/handoff-core/agent/subagentQuery.ts';
import { getBbRuntimeAdapterDeps } from '../lib/handoff-core/seam/runtime-bootstrap.ts';
import { hwaHandlers } from '../lib/handoff-core/seam/host-handlers.ts';
import { resetHandoffEnv } from '../lib/handoff-core/seam/env-source.ts';
import { unbindDb } from '../lib/handoff-core/shared/db.ts';
import type { DirtyFileEntry } from '../lib/handoff-core/seam/host-contract.ts';

function forceTaskState(
  taskId: string,
  patch: Partial<Parameters<typeof setTaskFields>[1]> & {
    status?: TaskStatus;
    executionOwner?: 'human' | 'ai';
  },
): void {
  const { status, executionOwner, ...fields } = patch;
  const current = findTaskById(taskId);
  if (!current) throw new Error(`Task ${taskId} not found`);
  if (Object.keys(fields).length > 0 || status) {
    setTaskFields(taskId, { ...fields, ...(status ? { stageAttemptId: null } : {}) });
  }
  if (status && status !== current.status) {
    const res = transitionTaskStatus({
      taskId,
      status,
      actor: { kind: 'system', id: 'test', displayNameSnapshot: 'Test' },
      reason: 'test setup',
    });
    if (!res.ok) throw new Error(`transitionTaskStatus(${taskId} -> ${status}) failed: ${res.message}`);
  }
  if (executionOwner) {
    const latest = findTaskById(taskId);
    if (!latest) throw new Error(`Task ${taskId} disappeared`);
    if (latest.executionOwner !== executionOwner) {
      const ho = handoffTaskExecution({
        taskId,
        executionOwner,
        expectedOwnershipRevision: latest.ownershipRevision,
        actor: { kind: 'system', id: 'test', displayNameSnapshot: 'Test' },
        reason: 'test setup',
      });
      if (!ho.ok) throw new Error(`handoffTaskExecution(${taskId} -> ${executionOwner}) failed: ${ho.code}`);
    }
  }
}

function assertStrictJsonNoUndefined(value: unknown, pathLabel = '$result'): void {
  assert.notEqual(value, undefined, `${pathLabel} must not be undefined`);
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertStrictJsonNoUndefined(item, `${pathLabel}[${idx}]`));
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    assert.notEqual(child, undefined, `${pathLabel}.${key} must not be undefined`);
    assertStrictJsonNoUndefined(child, `${pathLabel}.${key}`);
  }
}

async function createTempWorkspace(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aifh-settings-pause-'));
  await fs.mkdir(path.join(root, '.ai-factory', 'plans'), { recursive: true });
  for (const skill of ['aif-plan', 'aif-implement', 'aif-verify', 'aif-review', 'aif-security-checklist', 'aif-explore']) {
    const dir = path.join(root, '.ai-factory', 'skill-context', skill);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), `# ${skill}\n\nStub skill context for test.\n`);
  }
  await fs.writeFile(path.join(root, '.ai-factory.json'), JSON.stringify({
    version: '2.23.0',
    agents: [
      { id: 'codex', skillsDir: '.codex/skills', installedSkills: [] },
      { id: 'claude', skillsDir: '.claude/skills', installedSkills: [] },
    ],
  }, null, 2));
  await fs.writeFile(
    path.join(root, '.ai-factory', 'config.yaml'),
    [
      'workflow:',
      '  verify_mode: strict',
      'git:',
      '  enabled: true',
      '  base_branch: main',
      '  create_branches: true',
      '  branch_prefix: feature/',
      '  skip_push_after_commit: true',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(root, '.ai-factory', 'plans', 'demo.md'),
    '# Demo Plan\n\n- [ ] Task 1: Implement feature\n',
  );
  return {
    root,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

interface HarnessOptions {
  root: string;
  dirtyFiles?: DirtyFileEntry[];
  actualBranch?: string;
  useRealDelegation?: boolean;
  extraThreads?: string[];
  onHwaGetProjectConfig?: (input: { projectRoot: string }) => unknown;
  onHwaCall?: (method: string, input: any) => Promise<unknown> | unknown;
  onInspectMergeTargets?: (input: { root: string; baseBranch: string }) => unknown;
  onMergeToBase?: (input: any) => unknown;
  onWriteAifConfig?: (input: any) => unknown;
  onCollect?: (input: unknown) => unknown;
}

async function createSettingsHarness(opts: HarnessOptions) {
  resetHandoffEnv();
  const threadId = 'thr_parent';
  const projectId = 'proj_1';
  const environmentId = 'env_1';
  const hostId = 'host_1';
  const parentModel = {
    providerId: 'codex',
    model: 'parent-default',
    reasoningLevel: 'medium',
    serviceTier: 'default',
    permissionMode: 'full' as const,
    source: 'client/thread/start' as const,
  };

  let parentEvents: any[] = [];
  let parentTurnSeq = 0;
  let childSeq = 0;
  const spawnedCalls: Array<{
    id: string;
    title?: string;
    prompt: string;
    providerId?: string;
    model?: string;
    parentNotifications?: string;
  }> = [];
  const childThreads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const childEvents = new Map<string, any[]>();
  const hostCalls: Array<{ method: string; input: unknown }> = [];
  const logErrors: string[] = [];
  let dirtyFiles = opts.dirtyFiles ?? [];
  let actualBranch = opts.actualBranch ?? 'main';
  let inMemoryDelegation = {
    choice: { mode: 'self' as const },
    research: { mode: 'self' as const },
    research2: { mode: 'self' as const },
    research3: { mode: 'self' as const },
    verify: { mode: 'self' as const },
    review: { mode: 'self' as const },
    configured: true,
    foreign: null,
    error: null,
  };

  const providersList = [
    {
      id: 'codex',
      pluginId: 'codex',
      displayName: 'Codex',
      available: true,
      capabilities: {
        modelCatalogScope: 'workspace',
        permissionModes: ['accept-edits', 'auto', 'full'],
        supportsFork: false,
        supportsNativeUserQuestion: false,
        supportsServiceTier: true,
        supportsSessionRewind: false,
        supportsThreadArchive: true,
        supportsThreadRename: true,
      },
      completedTurnDisplay: 'collapse',
      composerActions: [{ kind: 'skills', trigger: '$' }],
      logoUrl: null,
      maintenance: { health: false, installation: false, usage: false },
    },
    {
      id: 'anthropic',
      pluginId: 'anthropic',
      displayName: 'Anthropic',
      available: true,
      capabilities: {
        modelCatalogScope: 'workspace',
        permissionModes: ['accept-edits', 'auto', 'full'],
        supportsFork: false,
        supportsNativeUserQuestion: true,
        supportsServiceTier: false,
        supportsSessionRewind: false,
        supportsThreadArchive: true,
        supportsThreadRename: true,
      },
      completedTurnDisplay: 'collapse',
      composerActions: [{ kind: 'skills', trigger: '/' }],
      logoUrl: null,
      maintenance: { health: false, installation: false, usage: false },
    },
  ];

  const modelsCatalog: Record<string, string[]> = {
    codex: ['parent-default', 'gpt-coder-1', 'gpt-coder-2', 'gpt-fixer-l1', 'gpt-fixer-l2', 'gpt-planner-2', 'gpt-verifier-2', 'gpt-reviewer-2'],
    anthropic: ['claude-coder', 'claude-planner', 'claude-verifier', 'claude-reviewer', 'claude-fixer-l1', 'claude-fixer-l2'],
  };

  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input }: { method: string; input: any }) => {
      hostCalls.push({ method, input: structuredClone(input) });
      if (method in hwaHandlers) {
        if (opts.onHwaCall) {
          const override = await opts.onHwaCall(method, input);
          if (override !== undefined) return override;
        }
        if (method === 'hwaGitStatus') {
          return {
            ok: true,
            value: {
              isRepo: true,
              branch: actualBranch,
              headSha: 'abc1234',
              dirtyFiles,
            },
          };
        }
        if (method === 'hwaAssertWorkingTreeClean') {
          if (dirtyFiles.length > 0) {
            return {
              ok: false,
              error: {
                type: 'branch_isolation',
                kind: 'dirty_worktree',
                message: 'dirty_worktree: uncommitted changes present',
                branchName: input.branchName ?? null,
                actualBranch,
                projectRoot: input.projectRoot,
                dirtyFiles,
              },
            };
          }
          return { ok: true, value: null };
        }
        if (method === 'hwaAssertCurrentBranch') {
          if (actualBranch !== input.expected) {
            return {
              ok: false,
              error: {
                type: 'branch_isolation',
                kind: 'branch_drift',
                message: `branch_drift: expected ${input.expected}, got ${actualBranch}`,
                branchName: input.expected,
                actualBranch,
                projectRoot: input.projectRoot,
                dirtyFiles,
              },
            };
          }
          return { ok: true, value: null };
        }
        if (method === 'hwaEnsureFeatureBranch') {
          actualBranch = input.explicitBranchName ?? 'feature/demo';
          return { ok: true, value: { action: 'created', branchName: actualBranch, reason: null } };
        }
        if (method === 'hwaRestorePersistedBranch') {
          actualBranch = input.persistedBranchName ?? actualBranch;
          return { ok: true, value: null };
        }
        if (method === 'hwaProjectSupportsTaskWorktrees') {
          return { ok: true, value: false };
        }
        if (method === 'hwaProjectUsesSharedBranchIsolation') {
          return { ok: true, value: true };
        }
        if (method === 'hwaGetProjectConfig' && opts.onHwaGetProjectConfig) {
          const override = await opts.onHwaGetProjectConfig(input);
          if (override !== undefined) return override;
        }
        return await (hwaHandlers as unknown as Record<string, (i: any, ctx: unknown) => Promise<unknown>>)[method]!(input, {});
      }
      if (method === 'delegation') {
        if (opts.useRealDelegation) {
          return await readDelegation(input.root, { readOnly: input.readOnly });
        }
        return structuredClone(inMemoryDelegation);
      }
      if (method === 'setDelegation') {
        if (opts.useRealDelegation) {
          return await writeDelegation(input.root, input.choice, input.role);
        }
        const role = input.role ?? 'implement';
        const key = role === 'implement' ? 'choice' : role;
        (inMemoryDelegation as Record<string, unknown>)[key] = structuredClone(input.choice);
        return structuredClone(inMemoryDelegation);
      }
      if (method === 'resolveSkillFile') {
        const skillPath = path.join(opts.root, '.ai-factory', 'skill-context', String(input.skill), 'SKILL.md');
        const exists = await fs.access(skillPath).then(() => true).catch(() => false);
        return { path: exists ? skillPath : null };
      }
      if (method === 'watch' || method === 'unwatch') return { ok: true as const };
      if (method === 'collect' && opts.onCollect) {
        return await opts.onCollect(input);
      }
      if (method === 'inspectMergeTargets') {
        if (opts.onInspectMergeTargets) {
          const override = await opts.onInspectMergeTargets(input);
          if (override !== undefined) return override;
        }
        return { ok: true, rootTop: input.root, baseWorktreePath: null, error: null };
      }
      if (method === 'mergeToBase') {
        if (opts.onMergeToBase) {
          const override = await opts.onMergeToBase(input);
          if (override !== undefined) return override;
        }
        return {
          ok: true,
          merged: true,
          pushed: true,
          checkedOutBaseBranch: true,
          sourceBranch: input.sourceBranch ?? 'feature/demo',
          baseBranch: input.baseBranch ?? 'main',
          mergeCommitSha: 'abcdef1234567',
          pushError: null,
          error: null,
        };
      }
      if (method === 'writeAifConfig') {
        if (opts.onWriteAifConfig) {
          const override = await opts.onWriteAifConfig(input);
          if (override !== undefined) return override;
        }
        return {
          exists: true,
          configured: true,
          trackedInGit: false,
          gitIgnored: false,
          untouchedDefault: false,
          config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
          error: null,
        };
      }
      throw new Error(`Unexpected host call: ${method}`);
    },
  });

  h.harness.sdk.stub('projects.get', async () => ({
    id: projectId,
    kind: 'standard',
    name: 'Test Project',
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [{ id: 'src_1', projectId, hostId, path: opts.root, type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
  }));
  let currentEnvPath = opts.root;
  h.harness.sdk.stub('environments.get', async () => ({
    id: environmentId,
    projectId,
    hostId,
    path: currentEnvPath,
    status: 'ready',
    lifecycle: { phase: 'active' },
  }));
  h.harness.sdk.stub('providers.list', async () => providersList);
  h.harness.sdk.stub('providers.models', async ({ providerId }: { providerId: string }) => {
    const ids = modelsCatalog[providerId] ?? ['default'];
    return {
      modelLoadError: null,
      permissionCeiling: 'full',
      providers: [],
      selectedOnlyModels: [],
      models: ids.map((id, idx) => ({
        id,
        model: id,
        displayName: id,
        description: id,
        isDefault: idx === 0,
        defaultReasoningEffort: 'medium',
        reasoningDiscovery: 'known',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'medium' }, { reasoningEffort: 'high', description: 'high' }],
      })),
    };
  });
  h.harness.sdk.stub('projects.commands', async () => ({ commands: [] }));
  h.harness.sdk.stub('projects.defaultExecutionOptions', async () => parentModel);
  h.harness.sdk.stub('threads.defaultExecutionOptions', async () => parentModel);
  const extraThreadSet = new Set(opts.extraThreads ?? []);
  const extraEvents = new Map<string, any[]>();
  h.harness.sdk.stub('threads.get', async ({ threadId: id }: { threadId: string }) => {
    if (id === threadId || extraThreadSet.has(id)) {
      return makeThreadResponse({
        id,
        projectId,
        environmentId,
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    }
    const existing = childThreads.get(id);
    if (existing) return existing;
    throw Object.assign(new Error('Thread not found'), { status: 404 });
  });
  h.harness.sdk.stub('threads.list', async () => []);
  h.harness.sdk.stub('threads.interactions.list', async () => []);
  h.harness.sdk.stub('threads.queuedMessages.list', async () => []);
  h.harness.sdk.stub('threads.events.list', async (args: { threadId: string; order?: string; limit?: string | number; afterSeq?: string | number }) => {
    const source =
      args.threadId === threadId
        ? parentEvents
        : extraThreadSet.has(args.threadId)
          ? (extraEvents.get(args.threadId) ?? [])
          : (childEvents.get(args.threadId) ?? []);
    const afterSeq = args.afterSeq !== undefined ? Number(args.afterSeq) : -Infinity;
    const filtered = Number.isFinite(afterSeq) ? source.filter(ev => ev.seq > afterSeq) : [...source];
    const ordered = args.order === 'desc' ? [...filtered].reverse() : filtered;
    const limit = args.limit !== undefined ? Number(args.limit) : ordered.length;
    return ordered.slice(0, Number.isFinite(limit) && limit > 0 ? limit : ordered.length);
  });
  h.harness.sdk.stub('threads.output', async () => ({ output: 'Done' }));
  h.harness.sdk.stub('threads.spawn', async (args: any) => {
    childSeq += 1;
    const childId = `thr_child_${childSeq}`;
    const child = makeThreadResponse({
      id: childId,
      projectId,
      environmentId,
      parentThreadId: args.parentThreadId ?? threadId,
      providerId: args.providerId ?? 'codex',
      status: 'idle',
      runtime: threadRuntime('idle'),
    });
    childThreads.set(childId, child);
    childEvents.set(childId, [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_1', initiator: 'user', input: args.input ?? [] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_1' },
      },
      {
        seq: 3,
        type: 'item/completed',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { item: { type: 'agentMessage', text: 'Done' } },
      },
      {
        seq: 4,
        type: 'turn/completed',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { status: 'completed' },
      },
    ]);
    spawnedCalls.push({
      id: childId,
      title: args.title,
      prompt: args.prompt,
      providerId: args.providerId,
      model: args.model,
      parentNotifications: args.parentNotifications,
    });
    return child;
  });
  h.harness.sdk.stub('threads.stop', async () => ({ ok: true }));
  h.harness.sdk.stub('threads.archive', async () => ({ ok: true }));

  const origError = h.bb.log.error.bind(h.bb.log);
  h.bb.log.error = (msg: string) => {
    logErrors.push(msg);
    origError(msg);
  };
  await plugin(h.bb);
  const rpc = async <T = any>(method: string, input: unknown): Promise<T> => {
    const result = await h.harness.behavior.callRpc(method, input);
    assertStrictJsonNoUndefined(result, method);
    return result as T;
  };

  return {
    ...h,
    rpc,
    threadId,
    projectId,
    environmentId,
    hostId,
    hostCalls,
    spawnedCalls,
    logErrors,
    setEnvironmentPath(nextPath: string) {
      currentEnvPath = nextPath;
    },
    nextTurnSeq() {
      parentTurnSeq += 1;
      return parentTurnSeq;
    },
    setParentEvents(events: any[]) {
      parentEvents = events;
    },
    setThreadEvents(targetThreadId: string, events: any[]) {
      if (targetThreadId === threadId) {
        parentEvents = events;
      } else {
        extraEvents.set(targetThreadId, events);
      }
    },
    setDirtyFiles(files: DirtyFileEntry[]) {
      dirtyFiles = files;
    },
    setActualBranch(branch: string) {
      actualBranch = branch;
    },
    async cleanup() {
      await h.harness.lifecycle.dispose();
      unbindDb();
      resetHandoffEnv();
    },
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function startTaskInBridge(h: Awaited<ReturnType<typeof createSettingsHarness>>, text = 'Implement demo feature') {
  const mode = await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
  assertStrictJsonNoUndefined(mode, 'enableHandoff');
  const n = h.nextTurnSeq();
  const baseSeq = (n - 1) * 10;
  h.setParentEvents([
    {
      seq: baseSeq + 1,
      type: 'client/turn/requested',
      scope: { kind: 'turn', turnId: `turn_init_${n}` },
      data: {
        requestId: `req_init_${n}`,
        initiator: 'user',
        input: [{ type: 'text', text, mentions: [] }],
      },
    },
    {
      seq: baseSeq + 2,
      type: 'turn/input/accepted',
      scope: { kind: 'turn', turnId: `turn_init_${n}` },
      data: { clientRequestId: `req_init_${n}` },
    },
  ]);
  let view = await h.rpc('handoffStatus', { threadId: h.threadId });
  assert.ok(view, 'handoffStatus should return active Run view');
  // Wait for the background wake() pollOnce tick to settle at a pause/terminal state before tests mutate DB or count hostCalls
  await waitUntil(async () => {
    view = await h.rpc('handoffStatus', { threadId: h.threadId });
    const st = view?.status;
    return (
      st === 'blocked_external' ||
      st === 'done' ||
      st === 'backlog' ||
      (st === 'plan_ready' && !view?.autoMode) ||
      (st === 'review' && Boolean(view?.manualReview?.required))
    );
  });
  return view;
}

test('switching role models on pause (blocked_external, plan_ready, grilling, manualReview) via setDelegation (including self) and setHandoffSettings updates resolveStageSelection and threads.spawn', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // 1. Grilling phase (pre-task)
    await h.rpc('setHandoffSettings', {
      projectId: h.projectId,
      scope: 'project',
      patch: { explore: true, grilling: true, autoMode: false, fixEscalateAfter: 1 },
    });
    await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
    h.setParentEvents([
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { requestId: 'req_g1', initiator: 'user', input: [{ type: 'text', text: 'Build auth', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { clientRequestId: 'req_g1' },
      },
    ]);
    let status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'grilling');

    // Switch planner and coder while paused in grilling via setHandoffSettings(scope='task')
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        planner: { providerId: 'anthropic', model: 'claude-planner', reasoningLevel: null, serviceTier: null },
        coder: { providerId: 'anthropic', model: 'claude-coder', reasoningLevel: null, serviceTier: null },
      },
    });

    // Complete grilling with handoff-brief -> creates task in planning
    h.setParentEvents([
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { requestId: 'req_g1', initiator: 'user', input: [{ type: 'text', text: 'Build auth', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { clientRequestId: 'req_g1' },
      },
      {
        seq: 3,
        type: 'item/completed',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: {
          item: {
            type: 'agentMessage',
            text: '```handoff-brief\n{"slug":"auth","goal":"Build auth","constraints":[],"criteria":["Auth works"],"outOfScope":[],"decisions":[],"references":[],"facts":[],"proposals":[],"unknowns":[],"research":null,"reconciliation":false}\n```',
          },
        },
      },
      {
        seq: 4,
        type: 'turn/completed',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { status: 'completed' },
      },
    ]);
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.ok(
      status.status === 'planning' || status.status === 'plan_ready',
      `Expected planning/plan_ready, got ${status.status} (block=${JSON.stringify(status.block)}, spawns=${JSON.stringify(h.spawnedCalls)}, logErrors=${JSON.stringify(h.logErrors)})`,
    );
    const taskId = status.id;
    // Wait for background wake() pollOnce to spawn planner and finish its tick
    await waitUntil(async () => {
      status = await h.rpc('handoffStatus', { threadId: h.threadId });
      return h.spawnedCalls.some(c => c.model === 'claude-planner') && status?.status !== 'planning';
    });

    // Verify pre-task grilling overrides carried over into task (and planner spawn used claude-planner)!
    const resolveSelection = getBbRuntimeAdapterDeps()!.resolveStageSelection!;
    assert.equal((await resolveSelection({ taskId, workflowKind: 'planner', agentName: 'aif-plan', iteration: 1 }))?.model, 'claude-planner');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 }))?.model, 'claude-coder');
    assert.ok(
      h.spawnedCalls.some(c => c.model === 'claude-planner'),
      'planner child spawned right after grilling must use pre-task grilling override claude-planner',
    );

    // 2. Pause in plan_ready (autoMode=false)
    forceTaskState(taskId, {
      status: 'plan_ready',
      autoMode: false,
      plan: '# Demo Plan\n\n- [ ] Task 1: Implement\n',
      updatedAt: new Date(Date.now() + 100).toISOString(),
    });
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'plan_ready');

    // Change planner on plan_ready pause via setHandoffSettings(scope='task')
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        planner: { providerId: 'codex', model: 'gpt-planner-2', reasoningLevel: null, serviceTier: null },
      },
    });
    // Change coder via setDelegation (from «Исполнители») -> overrides stale task.roleOverrides.coder!
    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'bb', providerId: 'codex', model: 'gpt-coder-2' },
    });

    assert.equal((await resolveSelection({ taskId, workflowKind: 'planner', agentName: 'aif-plan', iteration: 1 }))?.model, 'gpt-planner-2');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 }))?.model, 'gpt-coder-2');

    // 3. Pause in blocked_external (from implementing)
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Runtime request failed',
      updatedAt: new Date(Date.now() + 200).toISOString(),
    });
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'blocked_external');

    // Switch verifier, fixerModel (L1), fixerStrongModel (L2) on blocked_external
    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'verify',
      choice: { mode: 'bb', providerId: 'anthropic', model: 'claude-verifier' },
    });
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        fixerModel: { providerId: 'codex', model: 'gpt-fixer-l1', reasoningLevel: null, serviceTier: null },
        fixerStrongModel: { providerId: 'anthropic', model: 'claude-fixer-l2', reasoningLevel: null, serviceTier: null },
      },
    });
    assert.equal((await resolveSelection({ taskId, workflowKind: 'verifier', agentName: 'aif-verify', iteration: 1 }))?.model, 'claude-verifier');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'verify-fix', agentName: 'aif-fix', iteration: 1 }))?.model, 'gpt-fixer-l1');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'verify-fix', agentName: 'aif-fix', iteration: 2 }))?.model, 'claude-fixer-l2');

    // Also test returning coder to mode: 'self' via setDelegation while paused!
    // First set a task override for coder, then return implement to self via setDelegation
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        coder: { providerId: 'anthropic', model: 'claude-coder', reasoningLevel: null, serviceTier: null },
      },
    });
    assert.equal((await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 }))?.model, 'claude-coder');

    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'self' },
    });
    // Must fall back to parent thread's default model (`parent-default`) instead of stale `claude-coder`!
    const afterSelf = await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 });
    assert.equal(afterSelf?.model, 'parent-default');

    // 4. Pause in review with manualReviewRequired = true
    forceTaskState(taskId, {
      status: 'review',
      manualReviewRequired: true,
      executionOwner: 'human',
      reviewIterationCount: 1,
      updatedAt: new Date(Date.now() + 300).toISOString(),
    });
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'review');
    assert.equal(status.manualReview?.required, true);
    assert.deepEqual(status.permittedActions, ['complete_review', 'request_review_changes']);

    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'review',
      choice: { mode: 'bb', providerId: 'codex', model: 'gpt-reviewer-2' },
    });
    assert.equal((await resolveSelection({ taskId, workflowKind: 'reviewer', agentName: 'aif-review', iteration: 1 }))?.model, 'gpt-reviewer-2');

    // Verify real `executeSubagentQuery` spawns a child thread with the newly switched model!
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        coder: { providerId: 'codex', model: 'gpt-coder-1', reasoningLevel: null, serviceTier: null },
      },
    });
    forceTaskState(taskId, {
      status: 'implementing',
      executionOwner: 'ai',
      manualReviewRequired: false,
      reworkRequested: false,
      updatedAt: new Date(Date.now() + 400).toISOString(),
    });
    await executeSubagentQuery({
      taskId,
      projectRoot: ws.root,
      agentName: 'aif-implement',
      prompt: '/aif-implement',
      profileMode: 'task',
      workflowKind: 'implementer',
    });
    const lastSpawn = h.spawnedCalls.at(-1);
    assert.ok(lastSpawn, 'executeSubagentQuery must spawn a BB child thread');
    assert.equal(lastSpawn.providerId, 'codex');
    assert.equal(lastSpawn.model, 'gpt-coder-1');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('permissions.{canEditRoles,canEditPlanMode,canEditCycle} match server rules across all scopes and statuses', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // Global & project scopes are always editable even when a Run is active
    const taskView = await startTaskInBridge(h);
    const taskId = taskView.id;
    forceTaskState(taskId, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });

    const globalView = await h.rpc('handoffSettings', { scope: 'global' });
    assert.deepEqual(globalView.permissions, {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    });

    const projectView = await h.rpc('handoffSettings', { projectId: h.projectId, scope: 'project' });
    assert.deepEqual(projectView.permissions, {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    });

    // Task scope: active background stage -> roles editable, planMode & cycle locked
    const runningTaskView = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
    assert.equal(runningTaskView.permissions.canEditRoles, true);
    assert.equal(runningTaskView.permissions.canEditPlanMode, false);
    assert.equal(runningTaskView.permissions.canEditCycle, false);

    // Server rejects changing planMode or cycle while locked
    await assert.rejects(
      h.rpc('setHandoffSettings', { threadId: h.threadId, scope: 'task', patch: { planMode: 'full' } }),
      /зафиксирован|Идёт выполнение/,
    );
    await assert.rejects(
      h.rpc('setHandoffSettings', { threadId: h.threadId, scope: 'task', patch: { skipReview: true } }),
      /зафиксирован|Идёт выполнение/,
    );

    // Pause states: blocked_external, plan_ready, manualReview -> roles editable, planMode & cycle false
    for (const patch of [
      { status: 'blocked_external' as const, blockedFromStatus: 'implementing' as const, manualReviewRequired: false },
      { status: 'plan_ready' as const, blockedFromStatus: null, autoMode: false, manualReviewRequired: false },
      { status: 'review' as const, blockedFromStatus: null, manualReviewRequired: true },
    ]) {
      forceTaskState(taskId, { ...patch, updatedAt: new Date(Date.now() + 200).toISOString() });
      const v = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
      assert.equal(v.permissions.canEditRoles, true);
      assert.equal(v.permissions.canEditPlanMode, false);
      assert.equal(v.permissions.canEditCycle, false);
    }

    // Done / verified / stopped -> all editable again
    for (const finalStatus of ['done', 'verified'] as const) {
      forceTaskState(taskId, { status: finalStatus, manualReviewRequired: false, updatedAt: new Date(Date.now() + 300).toISOString() });
      const v = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
      assert.deepEqual(v.permissions, {
        canEditRoles: true,
        canEditPlanMode: true,
        canEditCycle: true,
        lockReason: null,
      });
    }
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('zero writes to .ai-factory.json during active Run and automatic flush of pending_delegation_sync on verified and stopped', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root, useRealDelegation: true });
  try {
    const aifJsonPath = path.join(ws.root, '.ai-factory.json');
    const beforeJson = await fs.readFile(aifJsonPath, 'utf8');

    // Start Run 1 -> move to implementing
    let view = await startTaskInBridge(h);
    const taskId = view.id;
    forceTaskState(taskId, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });

    // Call delegation & setDelegation from NewThreadWorkflowPanel (`projectId` only) during active Run
    const delCallsStart = h.hostCalls.filter(c => c.method === 'delegation').length;
    const delRead = await h.rpc('delegation', { projectId: h.projectId });
    assert.equal(delRead.choice.mode, 'self');
    const delCallsAfter = h.hostCalls.filter(c => c.method === 'delegation');
    assert.equal(delCallsAfter.length - delCallsStart, 1);
    for (const call of delCallsAfter) {
      assert.equal((call.input as { readOnly?: boolean }).readOnly, true);
    }

    const setRes = await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'bb', providerId: 'codex', model: 'gpt-coder-1' },
    });
    // UI immediately sees pending model overlay
    assert.deepEqual(setRes.choice, { mode: 'bb', providerId: 'codex', model: 'gpt-coder-1' });
    // ZERO host.setDelegation calls and ZERO bytes changed in .ai-factory.json!
    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 0);
    assert.equal(await fs.readFile(aifJsonPath, 'utf8'), beforeJson);

    // Move task to done -> approve_done -> verified => triggers pending_delegation_sync flush!
    forceTaskState(taskId, { status: 'done', updatedAt: new Date(Date.now() + 200).toISOString() });
    view = await h.rpc('handoffStatus', { threadId: h.threadId });
    await h.rpc('handoffTaskEvent', {
      threadId: h.threadId,
      taskId: view.id,
      revision: view.revision,
      event: 'approve_done',
      comment: null,
      commitOnApprove: false,
    });

    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 1);
    const flushedDisk = await readDelegation(ws.root, { readOnly: true });
    assert.deepEqual(flushedDisk.choice, { mode: 'bb', providerId: 'codex', model: 'gpt-coder-1' });

    // Start Run 2 -> active in implementing -> setDelegation back to self -> stopHandoff flushes!
    const view2 = await startTaskInBridge(h, 'Second run');
    forceTaskState(view2.id, { status: 'implementing', updatedAt: new Date(Date.now() + 300).toISOString() });
    const afterStopSet = await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'self' },
    });
    assert.deepEqual(afterStopSet.choice, { mode: 'self' });
    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 1);

    await h.rpc('stopHandoff', { threadId: h.threadId, toAif: false });
    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 2);
    const flushedAfterStop = await readDelegation(ws.root, { readOnly: true });
    assert.deepEqual(flushedAfterStop.choice, { mode: 'self' });
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('soft fallback reading of legacy handoff_profiles with deprecated keys (peerModel, checkModel, coupling)', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    const db = h.bb.storage.database();
    db.prepare('INSERT OR REPLACE INTO handoff_profiles (scope, owner, value) VALUES (?, ?, ?)').run(
      'project',
      h.projectId,
      JSON.stringify({
        planner: { providerId: 'anthropic', model: 'claude-planner' },
        peerModel: { providerId: 'codex', model: 'legacy-peer' },
        checkModel: { providerId: 'codex', model: 'legacy-check' },
        testsModel: { providerId: 'codex', model: 'legacy-tests' },
        coupling: 'strict',
        check: true,
        peer: true,
        control: 'manual',
        improve: true,
        reviewLimit: 7,
        fixLimit: 4,
        createPlanBranch: true,
      }),
    );

    const view = await h.rpc('handoffSettings', { projectId: h.projectId, scope: 'project' });
    assert.deepEqual(view.effective.planner, {
      providerId: 'anthropic',
      model: 'claude-planner',
      reasoningLevel: null,
      serviceTier: null,
    });
    assert.equal(view.effective.autoMode, false);
    assert.equal(view.effective.runPlanImprove, true);
    assert.equal(view.effective.maxReviewIterations, 7);
    assert.equal(view.effective.verifyMaxFixAttempts, 4);
    assert.equal(view.effective.createBranches, true);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('handoffRecoveryFix builds safe prompts strictly from fixKind and server-verified dirtyFiles/branch and resumes on idle', async () => {
  const ws = await createTempWorkspace();
  const dirty: DirtyFileEntry[] = [
    { path: 'src/app.ts', staged: false, unstaged: true, untracked: false },
  ];
  const h = await createSettingsHarness({ root: ws.root, dirtyFiles: dirty, actualBranch: 'other-branch' });
  try {
    let view = await startTaskInBridge(h);
    const taskId = view.id;

    // Simulate dirty_worktree block
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Branch isolation failure (dirty_worktree): uncommitted changes present',
      branchName: 'feature/demo',
      updatedAt: new Date(Date.now() + 100).toISOString(),
    });

    view = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(view.block?.errorCategory, 'dirty_worktree');
    assert.deepEqual(view.block?.dirtyFiles, dirty);

    // Reject traversal or non-dirty paths
    await assert.rejects(
      h.rpc('handoffRecoveryFix', {
        threadId: h.threadId,
        taskId,
        revision: view.revision,
        fixKind: 'commit_dirty',
        targetPaths: ['../outside.ts'],
      }),
      /Недопустимый относительный путь/,
    );
    await assert.rejects(
      h.rpc('handoffRecoveryFix', {
        threadId: h.threadId,
        taskId,
        revision: view.revision,
        fixKind: 'commit_dirty',
        targetPaths: ['not-in-dirty-list.ts'],
      }),
      /отсутствует в списке/,
    );

    // Valid commit_dirty spawns child thread with server-built prompt & parentNotifications='off'
    const fixingView = await h.rpc('handoffRecoveryFix', {
      threadId: h.threadId,
      taskId,
      revision: view.revision,
      fixKind: 'commit_dirty',
      targetPaths: ['src/app.ts'],
    });
    assert.equal(fixingView.recoveryFix?.state, 'running');
    assert.equal(fixingView.recoveryFix?.fixKind, 'commit_dirty');
    const fixSpawn = h.spawnedCalls.at(-1)!;
    assert.equal(fixSpawn.parentNotifications, 'off');
    assert.match(fixSpawn.prompt, /src\/app\.ts/);
    assert.match(fixSpawn.prompt, /Не переключай ветку/i);

    // Recovery child succeeded and cleaned dirty worktree + ensured branch -> clear simulated dirt/branch drift
    // before child emits idle so wake() resumes cleanly instead of re-blocking on simulated host state.
    h.setDirtyFiles([]);
    h.setActualBranch('feature/demo');
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: fixSpawn.id, parentThreadId: h.threadId, status: 'idle' }),
      lastAssistantText: 'Committed',
    });

    const resumedView = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.notEqual(
      resumedView.status,
      'blocked_external',
      `Expected recovery resume, still blocked: ${JSON.stringify(resumedView.block)} logErrors=${JSON.stringify(h.logErrors)}`,
    );
    assert.equal(resumedView.recoveryFix, null);
    assert.equal(resumedView.block, null);
    assert.equal(findTaskById(taskId)?.blockedFromStatus, null);

    // Test restore_branch + cancelHandoffRecoveryFix
    h.setActualBranch('other-branch');
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'verify',
      blockedReason: 'Branch isolation failure (branch_drift): switched branch',
      branchName: 'feature/demo',
      updatedAt: new Date(Date.now() + 200).toISOString(),
    });
    const driftView = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(driftView.block?.errorCategory, 'branch_drift');
    assert.deepEqual(driftView.block?.branch, { expected: 'feature/demo', actual: 'other-branch' });

    const restoringView = await h.rpc('handoffRecoveryFix', {
      threadId: h.threadId,
      taskId,
      revision: driftView.revision,
      fixKind: 'restore_branch',
      targetPaths: [],
    });
    assert.equal(restoringView.recoveryFix?.fixKind, 'restore_branch');
    assert.match(h.spawnedCalls.at(-1)!.prompt, /feature\/demo/);

    const cancelledView = await h.rpc('cancelHandoffRecoveryFix', {
      threadId: h.threadId,
      taskId,
      revision: restoringView.revision,
    });
    assert.equal(cancelledView.recoveryFix, null);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('all 13 Handoff RPCs return strict JSON without undefined keys (cleanRpcObject / normalizeRpcJsonResult)', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // 1. prepareHandoffDraft, handoffDraft, cancelHandoffDraft
    const draft = await h.rpc('prepareHandoffDraft', { projectId: h.projectId, previous: null });
    assert.ok(draft.id);
    const fetchedDraft = await h.rpc('handoffDraft', { projectId: h.projectId, id: draft.id });
    assert.equal(fetchedDraft?.id, draft.id);
    const cancelledDraft = await h.rpc('cancelHandoffDraft', { projectId: h.projectId, id: draft.id });
    assert.deepEqual(cancelledDraft, { ok: true });

    // 2. handoffMode, enableHandoff, setThreadResearch, handoffStatus (null before start)
    assert.equal(await h.rpc('handoffStatus', { threadId: h.threadId }), null);
    await h.rpc('handoffMode', { threadId: h.threadId });
    await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
    const armedMode = await h.rpc<any>('handoffMode', { threadId: h.threadId });
    await h.rpc('setThreadResearch', {
      threadId: h.threadId,
      activation: armedMode.activation,
      patch: { explore: true, grilling: false },
    });
    await h.rpc('setThreadResearch', {
      threadId: h.threadId,
      activation: armedMode.activation,
      patch: { explore: false, grilling: false },
    });

    // 3. Start task -> handoffSettings / setHandoffSettings / handoffTaskEvent / stopHandoff
    await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        planner: { providerId: 'codex', model: 'gpt-planner-2', reasoningLevel: null, serviceTier: null },
      },
    });
    h.setParentEvents([
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_1', initiator: 'user', input: [{ type: 'text', text: 'Ship feature', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_1' },
      },
    ]);
    let view = await h.rpc('handoffStatus', { threadId: h.threadId });
    await waitUntil(async () => {
      view = await h.rpc('handoffStatus', { threadId: h.threadId });
      return view?.status !== 'planning';
    });
    forceTaskState(view.id, { status: 'plan_ready', autoMode: false, updatedAt: new Date(Date.now() + 100).toISOString() });
    const readyView = await h.rpc('handoffStatus', { threadId: h.threadId });
    await h.rpc('handoffTaskEvent', {
      threadId: h.threadId,
      taskId: readyView.id,
      revision: readyView.revision,
      event: 'start_implementation',
      comment: null,
      commitOnApprove: false,
    });
    await h.rpc('stopHandoff', { threadId: h.threadId, toAif: false });
    // Verify cleanRpcObject strips nested undefined keys as expected
    assertStrictJsonNoUndefined(cleanRpcObject({ a: 1, b: undefined, c: [{ x: undefined, y: 2 }] }));
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('handoffSettings and delegation RPC enrich providerDisplay from BB provider and cached model catalog', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'project',
      patch: {
        reviewer: { providerId: 'codex', model: 'gpt-reviewer-2', reasoningLevel: 'high', serviceTier: null },
      },
    });
    const settings = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'project' });
    assertStrictJsonNoUndefined(settings);
    assert.equal(settings.providerDisplay?.codex?.name, 'Codex');
    assert.equal(settings.providerDisplay?.codex?.models?.['gpt-reviewer-2'], 'gpt-reviewer-2');

    const del = await h.rpc('delegation', { threadId: h.threadId });
    assertStrictJsonNoUndefined(del);
    assert.equal(del.providerDisplay?.codex?.name, 'Codex');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('resolveStageSelection resolves section profile from live thread environment even when task binding points to parent workspace root', async () => {
  const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aif-section-parent-'));
  const sectionRoot = path.join(parentRoot, 'sub-plugin');
  await fs.mkdir(path.join(sectionRoot, '.ai-factory', 'plans'), { recursive: true });
  await fs.writeFile(
    path.join(sectionRoot, '.ai-factory', 'config.yaml'),
    'git:\n  enabled: false\n  base_branch: main\n  create_branches: false\n',
    'utf8',
  );
  const h = await createSettingsHarness({ root: sectionRoot });
  try {
    // Override projects.get so parentRoot is the project root and sectionRoot is a nested section checkout
    h.harness.sdk.stub('projects.get', async () => ({
      id: h.projectId,
      kind: 'standard',
      name: 'Parent Workspace',
      gitRemoteUrl: null,
      createdAt: 1,
      updatedAt: 1,
      sources: [{ id: 'src_1', projectId: h.projectId, hostId: h.hostId, path: parentRoot, type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
    }));

    // Save section-level coder setting via Settings UI RPC (scoped to sectionRoot)
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'project',
      patch: {
        coder: { providerId: 'anthropic', model: 'claude-coder', reasoningLevel: 'high', serviceTier: null },
      },
    });

    const view = await startTaskInBridge(h);
    const taskId = view.id;

    // Simulate legacy pre-fix binding where task's bridge/project binding recorded parentRoot instead of sectionRoot
    const db = h.bb.storage.database();
    db.prepare('UPDATE aifh_thread_bridge_state SET root_path = ? WHERE parent_thread_id = ?').run(parentRoot, h.threadId);
    db.prepare('UPDATE aifh_project_bindings SET root_path = ?, root_key = ? WHERE bb_project_id = ?').run(parentRoot, parentRoot, h.projectId);

    const deps = getBbRuntimeAdapterDeps();
    assert.ok(deps?.resolveStageSelection, 'expected resolveStageSelection wired into BbRuntimeAdapterDeps');
    const selected = await deps.resolveStageSelection!({
      taskId,
      projectId: h.projectId,
      workflowKind: 'implementer',
      agentName: 'implementer',
      iteration: 1,
      modelOverride: null,
      runtimeId: 'codex',
      providerId: 'codex',
    });
    assert.equal(selected?.providerId, 'anthropic');
    assert.equal(selected?.model, 'claude-coder');
  } finally {
    await h.cleanup();
    await fs.rm(parentRoot, { recursive: true, force: true });
  }
});

test('handoffTaskEvent approve_done with commitOnApprove clears running state on human-owned task and surfaces failed state on commit error', async () => {
  // Case 1: human-owned task in done -> ensureAutoQueueTaskCommit clears running at ownership boundary -> done transitions to verified
  {
    const ws = await createTempWorkspace();
    const h = await createSettingsHarness({ root: ws.root });
    try {
      const started = await startTaskInBridge(h);
      const taskId = started.id;
      forceTaskState(taskId, {
        status: 'done',
        executionOwner: 'human',
        autoQueueCommitStatus: null,
        updatedAt: new Date(Date.now() + 200).toISOString(),
      });
      const before = await h.rpc('handoffStatus', { threadId: h.threadId });
      assert.ok(before);

      const immediate = await h.rpc('handoffTaskEvent', {
        threadId: h.threadId,
        taskId: before.id,
        revision: before.revision,
        event: 'approve_done',
        comment: null,
        commitOnApprove: true,
      });
      assert.ok(immediate.commit?.status === 'running' || immediate.commit?.status === 'idle');

      await waitUntil(() => {
        const task = findTaskById(taskId);
        return Boolean(task && task.autoQueueCommitStatus !== 'running' && task.autoQueueCommitStatus !== 'pending');
      }, 2000);
      const settled = findTaskById(taskId)!;
      assert.equal(settled.status, 'verified');
      assert.equal(settled.autoQueueCommitStatus, null);
    } finally {
      await h.cleanup();
      await ws.cleanup();
    }
  }

  // Case 2: commit throws (branch mismatch on dirty git repo) -> background approve_done marks failed instead of staying stuck in running
  {
    const ws = await createTempWorkspace();
    execFileSync('git', ['init', '-b', 'other-branch'], { cwd: ws.root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws.root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws.root, stdio: 'ignore' });
    await fs.writeFile(path.join(ws.root, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: ws.root, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '--allow-empty', '-m', 'init'], { cwd: ws.root, stdio: 'ignore' });
    await fs.writeFile(path.join(ws.root, 'dirty.txt'), 'uncommitted change\n');
    const dirty: DirtyFileEntry[] = [
      { path: 'dirty.txt', staged: false, unstaged: false, untracked: true },
    ];
    const h = await createSettingsHarness({ root: ws.root, dirtyFiles: dirty, actualBranch: 'other-branch' });
    try {
      const started = await startTaskInBridge(h);
      const taskId = started.id;
      await h.rpc('setHandoffSettings', {
        threadId: h.threadId,
        scope: 'task',
        patch: { git: true, commitMode: 'commit' },
      });
      forceTaskState(taskId, {
        status: 'done',
        branchName: 'feature/expected-branch',
        autoQueueCommitStatus: null,
        updatedAt: new Date(Date.now() + 200).toISOString(),
      });
      const before = await h.rpc('handoffStatus', { threadId: h.threadId });
      assert.ok(before);

      const immediate = await h.rpc('handoffTaskEvent', {
        threadId: h.threadId,
        taskId: before.id,
        revision: before.revision,
        event: 'approve_done',
        comment: null,
        commitOnApprove: true,
      });
      assert.ok(
        immediate.commit?.status === 'running' || immediate.commit?.status === 'failed',
        `expected running or failed immediately, got ${immediate.commit?.status}`,
      );

      await waitUntil(() => {
        const task = findTaskById(taskId);
        return Boolean(task && task.autoQueueCommitStatus !== 'running' && task.autoQueueCommitStatus !== 'pending');
      }, 2000);
      const settled = findTaskById(taskId)!;
      assert.equal(settled.status, 'done');
      assert.equal(settled.autoQueueCommitStatus, 'failed');
      assert.ok(settled.autoQueueCommitError && settled.autoQueueCommitError.length > 0);
    } finally {
      await h.cleanup();
      await ws.cleanup();
    }
  }
});

const LINK_REFUSED = /config\.yaml по ней не прочитан.*trustedAifDirs/;

/** Moves `.ai-factory` outside the checkout and leaves a link that nobody allowed. */
async function replaceAifDirWithLink(root: string): Promise<void> {
  const outside = `${root}-shared`;
  await fs.rename(path.join(root, '.ai-factory'), outside);
  await fs.symlink(outside, path.join(root, '.ai-factory'), process.platform === 'win32' ? 'junction' : 'dir');
}

async function withLinkedWorkspace(
  run: (h: Awaited<ReturnType<typeof createSettingsHarness>>, root: string) => Promise<void>,
  options: { linkFirst: boolean },
): Promise<void> {
  const ws = await createTempWorkspace();
  try {
    await fs.writeFile(path.join(ws.root, '.gitignore'), '.ai-factory\n');
    await fs.writeFile(path.join(ws.root, '.ai-factory', 'config.yaml'), 'git:\n  enabled: false\n');
    await fs.mkdir(path.join(ws.root, 'docs'));
    await fs.writeFile(path.join(ws.root, 'docs', 'plan.md'), '# Docs plan\n\n- [ ] Task 1\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.org', 'commit', '-qm', 'init', '--no-verify', '--no-gpg-sign']]) {
      execFileSync('git', args, { cwd: ws.root, stdio: 'ignore' });
    }
    if (options.linkFirst) await replaceAifDirWithLink(ws.root);
    const h = await createSettingsHarness({ root: ws.root });
    try { await run(h, ws.root); } finally { await h.cleanup(); }
  } finally {
    await ws.cleanup();
    await fs.rm(`${ws.root}-shared`, { recursive: true, force: true });
  }
}

test('approve_done with a commit is refused when .ai-factory became a link that is not allowed', async () => {
  await withLinkedWorkspace(async (h, root) => {
    await h.rpc('setHandoffSettings', { projectId: h.projectId, scope: 'project', patch: { commitMode: 'commit_and_push' } });
    const { id: taskId } = await startTaskInBridge(h);
    forceTaskState(taskId, { status: 'done', branchName: null, autoQueueCommitStatus: null, updatedAt: new Date(Date.now() + 200).toISOString() });
    await fs.writeFile(path.join(root, 'dirty.txt'), 'uncommitted\n');
    await replaceAifDirWithLink(root);
    const spawnedBefore = h.spawnedCalls.length;
    const before = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(before.commit.defaultOnApprove, false, 'the config may forbid git, so a commit is not offered by default');

    await h.rpc('handoffTaskEvent', { threadId: h.threadId, taskId, revision: before.revision, event: 'approve_done', comment: null, commitOnApprove: true });
    await waitUntil(() => findTaskById(taskId)?.autoQueueCommitStatus === 'failed');
    const settled = findTaskById(taskId)!;
    assert.equal(settled.status, 'done');
    assert.equal(settled.autoQueueCommitStatus, 'failed');
    const after = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.match(after.commit.error, LINK_REFUSED);
    assert.equal(h.spawnedCalls.length, spawnedBefore, 'no commit agent');
    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root }).toString().trim(), '1');

    // Approving without a commit needs no git settings and stays possible.
    await h.rpc('handoffTaskEvent', { threadId: h.threadId, taskId, revision: after.revision, event: 'approve_done', comment: null, commitOnApprove: false });
    assert.equal(findTaskById(taskId)?.status, 'verified');
  }, { linkFirst: false });
});

test('a direct Handoff request behind a .ai-factory link that is not allowed shows the reason and creates no task', async () => {
  await withLinkedWorkspace(async (h, root) => {
    const view = await startTaskInBridge(h);
    assert.equal(view.status, 'blocked_external');
    assert.match(view.block.blockedReason, LINK_REFUSED);
    assert.equal(h.spawnedCalls.length, 0);
    const tasks = () => (h.bb.storage.database().prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
    assert.equal(tasks(), 0);

    // An adopted plan names the link too instead of a missing plan file.
    const adopted = await startTaskInBridge(h, '@.ai-factory/plans/demo.md');
    assert.match(adopted.block.blockedReason, LINK_REFUSED);
    assert.equal(tasks(), 0);

    // The next request works once the link is gone.
    await fs.rm(path.join(root, '.ai-factory'));
    await fs.rename(`${root}-shared`, path.join(root, '.ai-factory'));
    const started = await startTaskInBridge(h, 'Implement demo feature again');
    assert.ok(findTaskById(started.id));
  }, { linkFirst: true });
});

test('launching an existing plan is refused before a thread is created when the .ai-factory link is not allowed', async () => {
  await withLinkedWorkspace(async h => {
    for (const planPath of ['docs/plan.md', '.ai-factory/plans/demo.md']) {
      await assert.rejects(h.rpc('handoffLaunchPlan', { threadId: h.threadId, planPath, planKind: 'full' }), LINK_REFUSED, planPath);
    }
    assert.equal(h.spawnedCalls.length, 0);
  }, { linkFirst: true });
});

test('Fast Fix is refused before its agent starts when the .ai-factory link is not allowed', async () => {
  await withLinkedWorkspace(async (h, root) => {
    const { id: taskId } = await startTaskInBridge(h);
    forceTaskState(taskId, { status: 'plan_ready', autoMode: false, branchName: null, plan: '# Plan\n\n- [ ] Do it\n', updatedAt: new Date(Date.now() + 200).toISOString() });
    await replaceAifDirWithLink(root);
    const spawnedBefore = h.spawnedCalls.length;
    const before = await h.rpc('handoffStatus', { threadId: h.threadId });
    await assert.rejects(
      h.rpc('handoffTaskEvent', { threadId: h.threadId, taskId, revision: before.revision, event: 'fast_fix', comment: 'Shorter', commitOnApprove: false }),
      LINK_REFUSED,
    );
    assert.equal(h.spawnedCalls.length, spawnedBefore);
  }, { linkFirst: false });
});

test('an explore interview behind a .ai-factory link that is not allowed ends with the reason instead of repeating silently', async () => {
  await withLinkedWorkspace(async (h, root) => {
    await h.rpc('setHandoffSettings', { projectId: h.projectId, scope: 'project', patch: { explore: true, grilling: true } });
    await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
    const scope = { kind: 'turn', turnId: 'turn_g1' };
    const request = [
      { seq: 1, type: 'client/turn/requested', scope, data: { requestId: 'req_g1', initiator: 'user', input: [{ type: 'text', text: 'Build auth', mentions: [] }] } },
      { seq: 2, type: 'turn/input/accepted', scope, data: { clientRequestId: 'req_g1' } },
    ];
    h.setParentEvents(request);
    assert.equal((await h.rpc('handoffStatus', { threadId: h.threadId })).status, 'grilling');
    await replaceAifDirWithLink(root);
    const brief = '```handoff-brief\n{"slug":"auth","goal":"Build auth","constraints":[],"criteria":["Auth works"],"outOfScope":[],"decisions":[],"references":[],"facts":[],"proposals":[],"unknowns":[],"research":null,"reconciliation":false}\n```';
    h.setParentEvents([
      ...request,
      { seq: 3, type: 'item/completed', scope, data: { item: { type: 'agentMessage', text: brief } } },
      { seq: 4, type: 'turn/completed', scope, data: { status: 'completed' } },
    ]);
    for (let i = 0; i < 2; i += 1) {
      const status = await h.rpc('handoffStatus', { threadId: h.threadId });
      assert.equal(status.status, 'blocked_external');
      assert.match(status.block.blockedReason, LINK_REFUSED);
    }
    const db = h.bb.storage.database();
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM aifh_thread_intake').get() as { n: number }).n, 1);
    assert.equal(h.spawnedCalls.length, 0);
  }, { linkFirst: false });
});

test('the recovery agent and the merge are refused with the reason when the .ai-factory link is not allowed', async () => {
  await withLinkedWorkspace(async (h, root) => {
    const { id: taskId } = await startTaskInBridge(h);
    h.setDirtyFiles([{ path: 'src/app.ts', staged: false, unstaged: true, untracked: false }]);
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Branch isolation failure (dirty_worktree): uncommitted changes present',
      branchName: 'main',
      updatedAt: new Date(Date.now() + 100).toISOString(),
    });
    await replaceAifDirWithLink(root);
    const spawnedBefore = h.spawnedCalls.length;
    const view = await h.rpc('handoffStatus', { threadId: h.threadId });
    await assert.rejects(
      h.rpc('handoffRecoveryFix', { threadId: h.threadId, taskId, revision: view.revision, fixKind: 'commit_dirty', targetPaths: ['src/app.ts'] }),
      LINK_REFUSED,
    );
    assert.equal(h.spawnedCalls.length, spawnedBefore);

    h.setDirtyFiles([]);
    forceTaskState(taskId, { status: 'done', branchName: 'feature/task-x', autoQueueCommitStatus: null, paused: true });
    const merge = await h.rpc('mergeToBase', { threadId: h.threadId, sourceBranch: 'feature/task-x', baseBranch: 'main', push: false });
    assert.equal(merge.ok, false);
    assert.match(merge.error, LINK_REFUSED);
    assert.equal(h.hostCalls.some(call => call.method === 'mergeToBase'), false);
  }, { linkFirst: false });
});

test('resolveThreadEnvironmentId prefers environment.id, falls back to environmentId and workEnvironmentIds[0], or returns null', () => {
  assert.equal(
    resolveThreadEnvironmentId({
      environment: { id: 'env_nested' },
      environmentId: 'env_flat',
      workEnvironmentIds: ['env_work_0'],
    }),
    'env_nested',
  );
  assert.equal(
    resolveThreadEnvironmentId({
      environment: null,
      environmentId: 'env_flat',
      workEnvironmentIds: ['env_work_0'],
    }),
    'env_flat',
  );
  assert.equal(
    resolveThreadEnvironmentId({
      environment: null,
      environmentId: null,
      workEnvironmentIds: ['env_harness_0', 'env_harness_1'],
    }),
    'env_harness_0',
  );
  assert.equal(
    resolveThreadEnvironmentId({
      environment: null,
      environmentId: null,
      workEnvironmentIds: [],
    }),
    null,
  );
  assert.equal(resolveThreadEnvironmentId({}), null);
});

test('bb.agents.configure resolves project-level AIF mode on BB 0.52 hostless threads and registers alwaysListed tools', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // Both tools must declare experimental_alwaysListed: true
    const statusTool = h.harness.registrations.agentTools.find((t) => t.name === 'aif_chat_status');
    const handoffTool = h.harness.registrations.agentTools.find((t) => t.name === 'handoff_start');
    assert.ok(statusTool, 'aif_chat_status tool must be registered');
    assert.ok(handoffTool, 'handoff_start tool must be registered');
    assert.equal((statusTool as { alwaysListed?: boolean }).alwaysListed, true);
    assert.equal((handoffTool as { alwaysListed?: boolean }).alwaysListed, true);

    // Enable project-level AI Factory mode
    await h.rpc('setWorkflowMode', { projectId: h.projectId, mode: 'aif' });

    const hostlessCtx = {
      ...makePluginAgentConfigurationContext({
        thread: { id: 'thr_hostless_on', parentThreadId: null },
        project: { id: h.projectId, kind: 'standard', name: 'Hostless Project', gitRemoteUrl: null },
        provider: { id: 'codex', model: 'parent-default', capabilities: { supportsNativeUserQuestion: false } },
      }),
      environment: null,
      host: null,
    };
    const configuredOn = await h.harness.behavior.resolveAgentConfiguration(hostlessCtx);
    assert.equal(
      configuredOn.tools.some((t) => t.name === 'aif_chat_status' && (t as { alwaysListed?: boolean }).alwaysListed === true),
      true,
    );
    assert.equal(configuredOn.skills.includes('aif-chat'), true);
    assert.ok(configuredOn.instructions && configuredOn.instructions.length > 0);

    // When project-level mode is off, hostless configure returns empty tools without throwing
    await h.rpc('setWorkflowMode', { projectId: h.projectId, mode: 'off' });
    const configuredOff = await h.harness.behavior.resolveAgentConfiguration({
      ...hostlessCtx,
      thread: { ...hostlessCtx.thread, id: 'thr_hostless_off' },
    });
    assert.deepEqual(configuredOff.tools, []);
    assert.deepEqual(configuredOff.skills, []);

    const modeReadFailures = h.harness.inspection.logEntries.filter(
      (entry) => (entry.level === 'warn' || entry.level === 'error') && entry.message.includes('aif-mode read failed'),
    );
    assert.deepEqual(modeReadFailures, []);

    // Armed Handoff thread receives alwaysListed handoff_start
    await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
    const configuredHandoff = await h.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: h.threadId, parentThreadId: null },
        project: { id: h.projectId },
        environment: { id: h.environmentId, path: ws.root },
        host: { id: h.hostId, name: 'Test host' },
      }),
    );
    assert.equal(
      configuredHandoff.tools.some((t) => t.name === 'handoff_start' && (t as { alwaysListed?: boolean }).alwaysListed === true),
      true,
    );
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('sidebarThreadStatuses returns exact Handoff/linked badges and nulls with zero host RPC calls', async () => {
  const ws = await createTempWorkspace();
  const extraThreads = ['thr_active', 'thr_attention', 'thr_verified', 'thr_stopped', 'thr_linked_live_child', 'thr_linked_attn_child', 'thr_linked_done_child'];
  const h = await createSettingsHarness({ root: ws.root, extraThreads });
  try {
    const startThreadTask = async (targetThreadId: string, text: string) => {
      await h.rpc('enableHandoff', { threadId: targetThreadId, previous: null });
      const n = h.nextTurnSeq();
      const baseSeq = (n - 1) * 10;
      h.setThreadEvents(targetThreadId, [
        {
          seq: baseSeq + 1,
          type: 'client/turn/requested',
          scope: { kind: 'turn', turnId: `turn_${targetThreadId}_${n}` },
          data: { requestId: `req_${targetThreadId}_${n}`, initiator: 'user', input: [{ type: 'text', text, mentions: [] }] },
        },
        {
          seq: baseSeq + 2,
          type: 'turn/input/accepted',
          scope: { kind: 'turn', turnId: `turn_${targetThreadId}_${n}` },
          data: { clientRequestId: `req_${targetThreadId}_${n}` },
        },
      ]);
      let view = await h.rpc('handoffStatus', { threadId: targetThreadId });
      await waitUntil(async () => {
        view = await h.rpc('handoffStatus', { threadId: targetThreadId });
        const st = view?.status;
        return st === 'blocked_external' || st === 'done' || st === 'backlog' || st === 'plan_ready' || st === 'review';
      });
      return view;
    };

    const activeTask = await startThreadTask('thr_active', 'Active task');
    forceTaskState(activeTask.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    const attentionTask = await startThreadTask('thr_attention', 'Blocked task');
    forceTaskState(attentionTask.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    const verifiedTask = await startThreadTask('thr_verified', 'Verified task');
    forceTaskState(verifiedTask.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    const stoppedTask = await startThreadTask('thr_stopped', 'Stopped task');
    forceTaskState(stoppedTask.id, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });
    await h.rpc('stopHandoff', { threadId: 'thr_stopped', toAif: false });

    const linkedLiveChild = await startThreadTask('thr_linked_live_child', 'Linked live');
    forceTaskState(linkedLiveChild.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    const linkedAttnChild = await startThreadTask('thr_linked_attn_child', 'Linked attention');
    forceTaskState(linkedAttnChild.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    const linkedDoneChild = await startThreadTask('thr_linked_done_child', 'Linked verified');
    forceTaskState(linkedDoneChild.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    // Now set the desired concurrent badge states for sidebarThreadStatuses inspection.
    forceTaskState(activeTask.id, { status: 'implementing', updatedAt: new Date(Date.now() + 200).toISOString() });
    forceTaskState(attentionTask.id, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      updatedAt: new Date(Date.now() + 200).toISOString(),
    });
    forceTaskState(linkedLiveChild.id, { status: 'implementing', updatedAt: new Date(Date.now() + 200).toISOString() });
    forceTaskState(linkedAttnChild.id, {
      status: 'blocked_external',
      blockedFromStatus: 'verify',
      updatedAt: new Date(Date.now() + 200).toISOString(),
    });

    const db = h.bb.storage.database();
    recordHandoffThreadLink(db, {
      handoffThreadId: 'thr_linked_live_child',
      originThreadId: 'thr_origin_live',
      taskId: linkedLiveChild.id,
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo Plan',
    });
    recordHandoffThreadLink(db, {
      handoffThreadId: 'thr_linked_attn_child',
      originThreadId: 'thr_origin_attn',
      taskId: linkedAttnChild.id,
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo Plan',
    });
    recordHandoffThreadLink(db, {
      handoffThreadId: 'thr_linked_done_child',
      originThreadId: 'thr_origin_verified',
      taskId: linkedDoneChild.id,
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo Plan',
    });

    const hostCallsBefore = h.hostCalls.length;
    const sdkCallsBefore = h.harness.inspection.sdk.calls.length;

    const statuses = await h.rpc<Record<string, unknown>>('sidebarThreadStatuses', {
      threadIds: [
        'thr_active',
        'thr_attention',
        'thr_verified',
        'thr_stopped',
        'thr_origin_live',
        'thr_origin_attn',
        'thr_origin_verified',
        'thr_ordinary',
      ],
    });

    assert.deepEqual(statuses, {
      thr_active: { kind: 'handoff', tone: 'live', label: 'Handoff', needsAttention: false },
      thr_attention: { kind: 'handoff', tone: 'warning', label: 'Handoff · Блок', needsAttention: true },
      thr_verified: null,
      thr_stopped: null,
      thr_origin_live: { kind: 'linked', tone: 'live', label: 'Handoff', needsAttention: false },
      thr_origin_attn: { kind: 'linked', tone: 'warning', label: 'Handoff · Решение', needsAttention: true },
      thr_origin_verified: null,
      thr_ordinary: null,
    });

    assert.deepEqual(await h.rpc('sidebarThreadStatuses', { threadIds: [] }), {});
    assert.equal(h.hostCalls.length, hostCallsBefore, 'sidebarThreadStatuses must make zero host RPC calls');
    assert.equal(h.harness.inspection.sdk.calls.length, sdkCallsBefore, 'sidebarThreadStatuses must make zero SDK calls');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('mergeToBase blocks Handoff verified task with pending/running commit (same and cross thread), config failure, and mid-await state race', async () => {
  const ws = await createTempWorkspace();
  let configHook: (() => unknown) | null = null;
  const h = await createSettingsHarness({
    root: ws.root,
    onHwaGetProjectConfig: () => configHook?.(),
  });
  try {
    await h.rpc('enableHandoff', { threadId: 'thr_parent', previous: null });
    h.setThreadEvents('thr_parent', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_1', initiator: 'user', input: [{ type: 'text', text: 'Add feature X', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_1' },
      },
    ]);
    let view = await h.rpc('handoffStatus', { threadId: 'thr_parent' });
    // Wait until initial background intake settles so no background stage races our controlled transitions.
    await waitUntil(async () => {
      view = await h.rpc('handoffStatus', { threadId: 'thr_parent' });
      const st = view?.status;
      return Boolean(view?.id) && (st === 'blocked_external' || st === 'done' || st === 'backlog' || st === 'plan_ready' || st === 'review');
    });
    const taskId = view.id as string;
    const db = h.bb.storage.database();
    const mergeCalls = () => h.hostCalls.filter(c => c.method === 'mergeToBase');

    // 1. Verified task with pending/running commit must block both same-thread merge AND cross-thread checkout lock
    for (const commitStatus of ['pending', 'running'] as const) {
      forceTaskState(taskId, {
        status: 'verified',
        branchName: 'feature/task-x',
        autoQueueCommitStatus: commitStatus,
        paused: true,
      });
      assert.equal(
        hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root),
        true,
        `hasActiveHandoffRunOnCheckout must block other threads during verified + ${commitStatus} commit`,
      );
      const verifiedRes = await h.rpc<any>('mergeToBase', {
        threadId: 'thr_parent',
        sourceBranch: 'feature/task-x',
        baseBranch: 'main',
        push: true,
      });
      assert.equal(verifiedRes.ok, false);
      assert.equal(mergeCalls().length, 0);
    }

    // 2. When project config cannot be read (hwaGetProjectConfig fails), mergeToBase must fail closed instead of defaulting to main
    forceTaskState(taskId, {
      status: 'done',
      branchName: 'feature/task-x',
      autoQueueCommitStatus: null,
      paused: true,
    });
    configHook = () => ({ ok: false, error: { type: 'internal', message: 'host config read failed' } });
    const cfgFailRes = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/task-x',
      baseBranch: 'main',
      push: true,
    });
    configHook = null;
    assert.equal(cfgFailRes.ok, false);
    assert.match(cfgFailRes.error ?? '', /конфигурацию проекта/i);
    assert.equal(mergeCalls().length, 0);

    // 3. Task starts as `done`, but deterministically flips to `implementing` while readHandoffSettingsBundle awaits hwaGetProjectConfig
    let racedOnce = false;
    configHook = () => {
      if (!racedOnce) {
        racedOnce = true;
        forceTaskState(taskId, { status: 'implementing', branchName: 'feature/task-x', paused: true });
      }
      return undefined;
    };
    const racedRes = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/task-x',
      baseBranch: 'main',
      push: true,
    });
    configHook = null;
    assert.equal(racedOnce, true, 'expected race transition to fire during async bundle load');
    assert.equal(racedRes.ok, false);
    assert.equal(mergeCalls().length, 0);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('mergeToBase blocks active base worktree, rejects checkout/worktree identity drift, and allows non-Handoff merge after stopHandoff with taskId', async () => {
  const ws = await createTempWorkspace();
  let configHook: ((input: { projectRoot: string }) => unknown) | null = null;
  let inspectHook: ((input: { root: string; baseBranch: string }) => unknown) | null = null;
  let collectSnapshotValue: any = null;
  const h = await createSettingsHarness({
    root: ws.root,
    onHwaGetProjectConfig: input => configHook?.(input),
    onInspectMergeTargets: input => inspectHook?.(input),
    onCollect: () => structuredClone(collectSnapshotValue),
  });
  try {
    await h.rpc('enableHandoff', { threadId: 'thr_parent', previous: null });
    h.setThreadEvents('thr_parent', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_1', initiator: 'user', input: [{ type: 'text', text: 'Add feature Y', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_1' },
      },
    ]);
    let view = await h.rpc('handoffStatus', { threadId: 'thr_parent' });
    await waitUntil(async () => {
      view = await h.rpc('handoffStatus', { threadId: 'thr_parent' });
      const st = view?.status;
      return Boolean(view?.id) && (st === 'blocked_external' || st === 'done' || st === 'backlog' || st === 'plan_ready' || st === 'review');
    });
    const taskId = view.id as string;
    const db = h.bb.storage.database();
    const taskRow = db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(taskId) as { project_id: string };
    const mergeCalls = () => h.hostCalls.filter(c => c.method === 'mergeToBase');
    const wtPath = path.join(ws.root, '..', 'wt-task-1');

    // 1. Blocker #1: Task 1 is `done` in worktree `wtPath`, while Task 2 is `implementing` in base checkout `ws.root`.
    //    `inspectMergeTargets` reports `baseWorktreePath = ws.root` -> mergeToBase MUST block and never call host.mergeToBase.
    forceTaskState(taskId, {
      status: 'done',
      branchName: 'feature/task-1',
      worktreePath: wtPath,
      autoQueueCommitStatus: null,
      paused: true,
    });
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO tasks (id, project_id, title, description, status, priority, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('task_active_on_base', taskRow.project_id, 'Active Base Task', 'desc', 'implementing', 1, nowIso, nowIso);

    inspectHook = () => ({ ok: true, rootTop: wtPath, baseWorktreePath: ws.root, error: null });
    const activeBaseRes = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/task-1',
      baseBranch: 'main',
      push: true,
    });
    assert.equal(activeBaseRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // Clean up second task for next assertions
    db.prepare('DELETE FROM tasks WHERE id = ?').run('task_active_on_base');

    // 2a. Blocker #2: Thread moved to `/other-project` whose config sets `base_branch: release`.
    //     mergeToBase MUST reject checkout mismatch instead of reading config from `/other-project` and merging in `ws.root`.
    h.setEnvironmentPath('/other-project');
    configHook = input => {
      if (input.projectRoot === '/other-project') {
        return {
          ok: true,
          value: {
            workflow: { verify_mode: 'normal', plan_id_format: 'slug' },
            git: { base_branch: 'release', create_branches: true, branch_prefix: 'feature/' },
            paths: { plans: '.ai-factory/plans', fix_plan: '.ai-factory/FIX_PLAN.md' },
            language: { ui: 'ru', artifacts: 'en', technical_terms: 'keep' },
          },
        };
      }
      return undefined;
    };
    const wrongCheckoutRes = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/task-1',
      baseBranch: 'release',
      push: true,
    });
    assert.equal(wrongCheckoutRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 2b. Blocker #2: Task worktreePath drifts mid-flight while reading settings -> MUST reject before host.mergeToBase.
    h.setEnvironmentPath(ws.root);
    let drifted = false;
    configHook = () => {
      if (!drifted) {
        drifted = true;
        forceTaskState(taskId, {
          status: 'done',
          branchName: 'feature/task-1',
          worktreePath: '/changed-copy',
          autoQueueCommitStatus: null,
          paused: true,
        });
      }
      return undefined;
    };
    const driftedRes = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/task-1',
      baseBranch: 'main',
      push: true,
    });
    configHook = null;
    inspectHook = null;
    assert.equal(drifted, true);
    assert.equal(driftedRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 3. Blocker #3: Real `stopHandoff` with existing `taskId` (both toAif=true and toAif=false) must NOT block normal AI Factory mergeToBase.
    forceTaskState(taskId, {
      status: 'done',
      branchName: 'feature/task-1',
      worktreePath: null,
      autoQueueCommitStatus: null,
      paused: true,
    });
    const { snapshot: makeSnap } = await import('./fixtures.ts');
    const { workflowActions: makeActions } = await import('../src/workflow/workflow.ts');
    collectSnapshotValue = makeSnap({ root: ws.root, phase: 'done' });
    collectSnapshotValue.target!.tasks = collectSnapshotValue.target!.tasks.map((t: any) => ({ ...t, done: true }));
    collectSnapshotValue.worktree = {
      ...collectSnapshotValue.worktree,
      branch: 'feature/normal-after-stop',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    collectSnapshotValue.checks = [];
    collectSnapshotValue.actions = makeActions(collectSnapshotValue);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }));
    h.harness.sdk.stub('threads.interactions.list', async () => []);

    for (const toAif of [false, true]) {
      await h.rpc('stopHandoff', { threadId: 'thr_parent', toAif });
      const freshStatus = await h.rpc<any>('status', { threadId: 'thr_parent', force: true });
      const beforeCount = mergeCalls().length;
      const normalRes = await h.rpc<any>('mergeToBase', {
        threadId: 'thr_parent',
        sourceBranch: 'feature/normal-after-stop',
        baseBranch: 'main',
        fingerprint: freshStatus.fingerprint,
        push: true,
      });
      assert.equal(normalRes.ok, true, `normal mergeToBase must succeed after stopHandoff(toAif=${toAif}): ${normalRes.error}`);
      assert.equal(mergeCalls().length, beforeCount + 1);
    }
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-5 regressions: mergeToBase and writeAifConfig serialize with Handoff intake, and late checkout move during inspectMergeTargets aborts merge', async () => {
  const ws = await createTempWorkspace();
  let inspectHook: ((input: { root: string; baseBranch: string }) => unknown) | null = null;
  let mergeHook: ((input: any) => unknown) | null = null;
  let writeCfgHook: ((input: any) => unknown) | null = null;
  let collectSnapshotValue: any = null;
  const h = await createSettingsHarness({
    root: ws.root,
    onInspectMergeTargets: input => inspectHook?.(input),
    onMergeToBase: input => mergeHook?.(input),
    onWriteAifConfig: input => writeCfgHook?.(input),
    onCollect: () => structuredClone(collectSnapshotValue),
  });
  try {
    const { snapshot: makeSnap } = await import('./fixtures.ts');
    const { workflowActions: makeActions } = await import('../src/workflow/workflow.ts');
    collectSnapshotValue = makeSnap({ root: ws.root, phase: 'done' });
    collectSnapshotValue.target!.tasks = collectSnapshotValue.target!.tasks.map((t: any) => ({ ...t, done: true }));
    collectSnapshotValue.worktree = {
      ...collectSnapshotValue.worktree,
      branch: 'feature/lock-check',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    collectSnapshotValue.checks = [];
    collectSnapshotValue.actions = makeActions(collectSnapshotValue);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }));
    h.harness.sdk.stub('threads.interactions.list', async () => []);

    const mergeCalls = () => h.hostCalls.filter(c => c.method === 'mergeToBase');

    // 1. Late thread move to `/other-project` INSIDE inspectMergeTargets (non-Handoff) -> MUST reject with 0 merge calls
    const s1 = await h.rpc<any>('status', { threadId: 'thr_parent', force: true });
    inspectHook = () => {
      h.setEnvironmentPath('/other-project');
      return { ok: true, rootTop: ws.root, baseWorktreePath: null, error: null };
    };
    const lateNormalMove = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/lock-check',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    });
    inspectHook = null;
    h.setEnvironmentPath(ws.root);
    assert.equal(lateNormalMove.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 2. While host.mergeToBase is pending, Handoff intake on the same checkout MUST wait until merge finishes
    let mergeEntered!: () => void;
    const mergeEnteredPromise = new Promise<void>(r => { mergeEntered = r; });
    let releaseMerge!: () => void;
    const mergeHold = new Promise<void>(r => { releaseMerge = r; });
    mergeHook = async () => {
      mergeEntered();
      await mergeHold;
      return undefined;
    };

    const s2 = await h.rpc<any>('status', { threadId: 'thr_parent', force: true });
    const pendingMerge = h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/lock-check',
      baseBranch: 'main',
      fingerprint: s2.fingerprint,
      push: true,
    });
    await mergeEnteredPromise;

    const db = h.bb.storage.database();
    const enablePromise = h.rpc('enableHandoff', { threadId: 'thr_parent', previous: null });
    h.setThreadEvents('thr_parent', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_lock_1', initiator: 'user', input: [{ type: 'text', text: 'Task during merge', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_lock_1' },
      },
    ]);
    // Give microtasks a chance; while mergeToBase holds the shared checkout lock, NO task may be created yet
    await new Promise(r => setTimeout(r, 40));
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, 0, 'Handoff must not create a task while mergeToBase is still running');
    releaseMerge();
    mergeHook = null;
    const mergeResult = await pendingMerge;
    assert.equal(mergeResult.ok, true);
    await enablePromise;

    // 3. While setAifProjectConfig (writeAifConfig) is pending, handoffStatus -> refresh -> ensureIntake MUST wait before creating a task
    h.setThreadEvents('thr_parent', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_lock_1', initiator: 'user', input: [{ type: 'text', text: 'Task during merge', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_lock_1' },
      },
      {
        seq: 3,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_2' },
        data: { requestId: 'req_lock_2', initiator: 'user', input: [{ type: 'text', text: 'Task during config write', mentions: [] }] },
      },
      {
        seq: 4,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_2' },
        data: { clientRequestId: 'req_lock_2' },
      },
    ]);
    let writeEntered!: () => void;
    const writeEnteredPromise = new Promise<void>(r => { writeEntered = r; });
    let releaseWrite!: () => void;
    const writeHold = new Promise<void>(r => { releaseWrite = r; });
    writeCfgHook = async () => {
      writeEntered();
      await writeHold;
      return undefined;
    };

    const pendingWrite = h.rpc<any>('setAifProjectConfig', {
      threadId: 'thr_parent',
      patch: { git: { base_branch: 'develop' } },
    });
    await writeEnteredPromise;

    const statusDuringWrite = h.rpc<any>('handoffStatus', { threadId: 'thr_parent' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n,
      0,
      'handoffStatus/refresh must not create a planning task while writeAifConfig holds the checkout lock',
    );
    releaseWrite();
    writeCfgHook = null;
    await pendingWrite;
    const afterWriteView = await statusDuringWrite;
    assert.ok(afterWriteView?.id, 'Handoff intake should proceed cleanly once writeAifConfig finishes');

    // 4. Late thread move INSIDE inspectMergeTargets for Handoff path -> MUST reject with 0 extra merge calls
    const taskId = afterWriteView.id as string;
    await waitUntil(async () => {
      const v = await h.rpc('handoffStatus', { threadId: 'thr_parent' });
      return Boolean(v?.id) && ['blocked_external', 'done', 'backlog', 'plan_ready', 'review'].includes(v?.status);
    });
    forceTaskState(taskId, {
      status: 'done',
      branchName: 'feature/hoff-late-move',
      worktreePath: null,
      autoQueueCommitStatus: null,
      paused: true,
    });
    const beforeHandoffMoveCount = mergeCalls().length;
    inspectHook = () => {
      h.setEnvironmentPath('/other-project');
      return { ok: true, rootTop: ws.root, baseWorktreePath: null, error: null };
    };
    const lateHandoffMove = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/hoff-late-move',
      baseBranch: 'main',
      push: true,
    });
    inspectHook = null;
    assert.equal(lateHandoffMove.ok, false);
    assert.equal(mergeCalls().length, beforeHandoffMoveCount);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-6 regressions: mergeToBase re-verifies exact checkout and baseBranch inside locks, and stopHandoff blocks both in-flight intake creation and recovery-fix resume', async () => {
  const ws = await createTempWorkspace();
  let configHook: ((input: { projectRoot: string }) => unknown) | null = null;
  let inspectHook: ((input: { root: string; baseBranch: string }) => unknown) | null = null;
  let collectSnapshotValue: any = null;
  const h = await createSettingsHarness({
    root: ws.root,
    onHwaGetProjectConfig: input => configHook?.(input),
    onInspectMergeTargets: input => inspectHook?.(input),
    onCollect: () => structuredClone(collectSnapshotValue),
  });
  try {
    const db = h.bb.storage.database();
    const mergeCalls = () => h.hostCalls.filter(c => c.method === 'mergeToBase');

    // 1. Stop during in-flight createAndTransitionTask (awaiting hwaGetProjectConfig inside resolveIntakeSettings) -> MUST NOT create a task
    await h.rpc('enableHandoff', { threadId: 'thr_parent', previous: null });
    h.setThreadEvents('thr_parent', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_stop_race', initiator: 'user', input: [{ type: 'text', text: 'Race stop intake', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_stop_race' },
      },
    ]);
    let settingsEntered!: () => void;
    const settingsEnteredPromise = new Promise<void>(r => { settingsEntered = r; });
    let releaseSettings!: () => void;
    const settingsHold = new Promise<void>(r => { releaseSettings = r; });
    let heldOnce = false;
    configHook = async () => {
      if (!heldOnce) {
        heldOnce = true;
        settingsEntered();
        await settingsHold;
      }
      return undefined;
    };

    const intakePromise = h.rpc<any>('handoffStatus', { threadId: 'thr_parent' });
    await settingsEnteredPromise;
    const stopPromise = h.rpc<any>('stopHandoff', { threadId: 'thr_parent', toAif: false });
    await new Promise(r => setTimeout(r, 30));
    releaseSettings();
    configHook = null;
    await Promise.all([intakePromise, stopPromise]);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, 0, 'stopHandoff during settings read must prevent task creation');
    const modeAfterStop = await h.rpc<any>('handoffMode', { threadId: 'thr_parent' });
    assert.equal(modeAfterStop.mode, 'stopped');

    // 2. Non-Handoff mergeToBase re-verifies baseBranch inside serialMany -> changing base_branch from main to release during inspectMergeTargets MUST reject
    const { snapshot: makeSnap } = await import('./fixtures.ts');
    const { workflowActions: makeActions } = await import('../src/workflow/workflow.ts');
    collectSnapshotValue = makeSnap({ root: ws.root, phase: 'done' });
    collectSnapshotValue.target!.tasks = collectSnapshotValue.target!.tasks.map((t: any) => ({ ...t, done: true }));
    collectSnapshotValue.worktree = {
      ...collectSnapshotValue.worktree,
      branch: 'feature/stale-base-race',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    collectSnapshotValue.checks = [];
    collectSnapshotValue.actions = makeActions(collectSnapshotValue);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }));
    h.harness.sdk.stub('threads.interactions.list', async () => []);

    const snapBefore = await h.rpc<any>('status', { threadId: 'thr_parent', force: true });
    inspectHook = () => {
      // Simulate concurrent base_branch change to `release` right before lock acquisition
      collectSnapshotValue.worktree.baseBranch = 'release';
      return { ok: true, rootTop: ws.root, baseWorktreePath: null, error: null };
    };
    const staleBaseNormal = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/stale-base-race',
      baseBranch: 'main',
      fingerprint: snapBefore.fingerprint,
      push: true,
    });
    inspectHook = null;
    assert.equal(staleBaseNormal.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 3. Re-enable Handoff with a task, move from ws.root to wtPath (task's own worktree with base_branch=release) during inspect -> MUST reject
    await h.rpc('enableHandoff', { threadId: 'thr_parent', previous: null, forceNew: true });
    h.setThreadEvents('thr_parent', [
      {
        seq: 3,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_2' },
        data: { requestId: 'req_r6_task', initiator: 'user', input: [{ type: 'text', text: 'Create task r6', mentions: [] }] },
      },
      {
        seq: 4,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_2' },
        data: { clientRequestId: 'req_r6_task' },
      },
    ]);
    let view: any = null;
    await waitUntil(async () => {
      view = await h.rpc('handoffStatus', { threadId: 'thr_parent' });
      return Boolean(view?.id) && ['blocked_external', 'done', 'backlog', 'plan_ready', 'review'].includes(view?.status);
    });
    const taskId = view.id as string;
    const wtPath = path.join(ws.root, '..', 'wt-r6');
    forceTaskState(taskId, {
      status: 'done',
      branchName: 'feature/r6-task',
      worktreePath: wtPath,
      autoQueueCommitStatus: null,
      paused: true,
    });
    inspectHook = () => {
      h.setEnvironmentPath(wtPath);
      return { ok: true, rootTop: wtPath, baseWorktreePath: ws.root, error: null };
    };
    const switchedToWtRes = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_parent',
      sourceBranch: 'feature/r6-task',
      baseBranch: 'main',
      push: true,
    });
    inspectHook = null;
    h.setEnvironmentPath(ws.root);
    assert.equal(switchedToWtRes.ok, false, 'switching from project root to task worktree during merge must abort');
    assert.equal(mergeCalls().length, 0);

    // 4. Stopping a blocked_external task with a running recovery-fix, then firing thread.idle on the recovery-fix child -> MUST NOT resume task
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      branchName: 'feature/r6-task',
      worktreePath: null,
      paused: true,
    });
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO aifh_recovery_fixes (id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, created_at, updated_at)
       VALUES (?, ?, ?, 'dirty_worktree', '[]', ?, 'running', ?, ?)`,
    ).run('rfix_r6', taskId, 'thr_parent', 'thr_recovery_child_r6', nowIso, nowIso);

    await h.rpc('stopHandoff', { threadId: 'thr_parent', toAif: false });
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({
        id: 'thr_recovery_child_r6',
        projectId: h.projectId,
        environmentId: h.environmentId,
        parentThreadId: 'thr_parent',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }),
      lastAssistantText: 'Done',
    });
    const taskAfterRecovery = findTaskById(taskId);
    assert.equal(taskAfterRecovery?.status, 'blocked_external', 'stopped task must not be resumed by late recovery-fix completion');
    assert.equal(taskAfterRecovery?.paused, true);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-7 regressions: stop during nested createTask getProjectConfig leaves 0 tasks, and pending delegation sync flush never overwrites newer manual role', async () => {
  const ws = await createTempWorkspace();
  let configHook: ((input: { projectRoot: string }) => unknown) | null = null;
  const h = await createSettingsHarness({
    root: ws.root,
    onHwaGetProjectConfig: input => configHook?.(input),
  });
  try {
    const db = h.bb.storage.database();

    // B5: Hold the SECOND hwaGetProjectConfig call (the one inside `createTask`, after `resolveIntakeSettings` finishes) and stop Handoff
    await h.rpc('enableHandoff', { threadId: 'thr_parent', previous: null });
    h.setThreadEvents('thr_parent', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_b5', initiator: 'user', input: [{ type: 'text', text: 'Race nested createTask', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_b5' },
      },
    ]);
    let cfgCalls = 0;
    let secondEntered!: () => void;
    const secondEnteredPromise = new Promise<void>(r => { secondEntered = r; });
    let releaseSecond!: () => void;
    const secondHold = new Promise<void>(r => { releaseSecond = r; });
    configHook = async () => {
      cfgCalls += 1;
      if (cfgCalls === 2) {
        secondEntered();
        await secondHold;
      }
      return undefined;
    };

    const intakePromise = h.rpc<any>('handoffStatus', { threadId: 'thr_parent' });
    await secondEnteredPromise;
    const stopPromise = h.rpc<any>('stopHandoff', { threadId: 'thr_parent', toAif: false });
    await new Promise(r => setTimeout(r, 30));
    releaseSecond();
    configHook = null;
    await Promise.all([intakePromise, stopPromise]);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n, 0, 'stop during nested createTask getProjectConfig must delete orphan task');
    const modeAfter = await h.rpc<any>('handoffMode', { threadId: 'thr_parent' });
    assert.equal(modeAfter.mode, 'stopped');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-8 regressions: concurrent handoffLaunchPlan vs intake creates at most one active task per checkout, and stopHandoff clears scheduled auto-rework timer', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({
    root: ws.root,
    extraThreads: ['thr_origin', 'thr_other'],
  });
  try {
    const db = h.bb.storage.database();

    // 1. Blocker 9: During handoffLaunchPlan's threads.spawn, another thread runs normal Handoff intake on the same checkout -> must NOT create 2 active tasks
    await fs.writeFile(path.join(ws.root, '.ai-factory', 'PLAN.md'), '# Plan\n- [ ] Task 1\n', 'utf8');
    await h.rpc('enableHandoff', { threadId: 'thr_other', previous: null });
    h.setThreadEvents('thr_other', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_other_1' },
        data: { requestId: 'req_other_1', initiator: 'user', input: [{ type: 'text', text: 'Concurrent intake task', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_other_1' },
        data: { clientRequestId: 'req_other_1' },
      },
    ]);

    let racedOnce = false;
    h.harness.sdk.stub('threads.spawn', async (args: any) => {
      if (!racedOnce && String(args?.title ?? '').startsWith('HOFF ·')) {
        racedOnce = true;
        await h.rpc('handoffStatus', { threadId: 'thr_other' });
      }
      return makeThreadResponse({
        id: 'thr_raced_spawned',
        projectId: 'proj_1',
        environmentId: 'env_1',
        parentThreadId: null,
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });

    await assert.rejects(
      () =>
        h.rpc('handoffLaunchPlan', {
          threadId: 'thr_origin',
          planPath: '.ai-factory/PLAN.md',
          planTitle: 'Raced Plan',
          verifyOnly: false,
        }),
      /активный цикл Handoff|привязать задачу/i,
    );
    const activeCount = (db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE paused = 0`).get() as { n: number }).n;
    assert.equal(activeCount, 1, 'checkout must have at most 1 unpaused active Handoff task');

    // 2. Blocker 8: stopHandoff clears any scheduled manual-review auto-rework timer so stopped task stays stopped
    const runningTask = db.prepare(`SELECT id FROM tasks LIMIT 1`).get() as { id: string };
    forceTaskState(runningTask.id, { status: 'review', manualReviewRequired: true, paused: false });
    db.prepare(`
      INSERT OR REPLACE INTO aifh_manual_review_timers (task_id, parent_thread_id, auto_rounds_used, scheduled_for, cancelled_for_updated_at, updated_at)
      VALUES (?, 'thr_other', 0, ?, NULL, ?)
    `).run(runningTask.id, new Date(Date.now() - 60_000).toISOString(), new Date().toISOString());

    await h.rpc('stopHandoff', { threadId: 'thr_other', toAif: false });
    const timerRow = db.prepare(`SELECT scheduled_for FROM aifh_manual_review_timers WHERE task_id = ?`).get(runningTask.id) as { scheduled_for: string | null } | undefined;
    assert.equal(timerRow?.scheduled_for ?? null, null, 'stopHandoff must clear due manual-review auto-rework timer');
    const stoppedTask = findTaskById(runningTask.id);
    assert.equal(stoppedTask?.paused, true);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-9 regressions: duplicate parallel handoffStatus stays active, resume cannot create two active tasks on one checkout, and Handoff merge blocks on pending questions/confirmation', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({
    root: ws.root,
    extraThreads: ['thr_dup', 'thr_a', 'thr_b'],
  });
  try {
    const db = h.bb.storage.database();

    // 1. Blocker 7: Two concurrent handoffStatus calls on the same accepted message create 1 task and keep state === 'active'
    await h.rpc('enableHandoff', { threadId: 'thr_dup', previous: null });
    h.setThreadEvents('thr_dup', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_dup_1' },
        data: { requestId: 'req_dup_1', initiator: 'user', input: [{ type: 'text', text: 'Duplicate status check', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_dup_1' },
        data: { clientRequestId: 'req_dup_1' },
      },
    ]);
    await Promise.all([
      h.rpc('handoffStatus', { threadId: 'thr_dup' }),
      h.rpc('handoffStatus', { threadId: 'thr_dup' }),
    ]);
    const dupMode = await h.rpc<any>('handoffMode', { threadId: 'thr_dup' });
    assert.equal(dupMode.mode, 'active', 'parallel handoffStatus for same message must stay active, never error');
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM tasks`).get() as { n: number }).n, 1);

    // 2. Blocker 2: Handoff mergeToBase blocks when pendingQuestions = 1 or pendingConfirmation = true
    const dupTask = db.prepare(`SELECT id FROM tasks LIMIT 1`).get() as { id: string };
    forceTaskState(dupTask.id, { status: 'verified', paused: false, branchName: 'feat/r9-merge' });
    h.harness.sdk.stub('threads.interactions.list', async () => [{ id: 'q_handoff' }] as any);
    const qMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_dup',
      sourceBranch: 'feat/r9-merge',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(qMerge.ok, false);
    assert.match(qMerge.error ?? '', /вопросы/i);

    h.harness.sdk.stub('threads.interactions.list', async () => []);
    h.setThreadEvents('thr_dup', [{
      seq: 50,
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: 'Подтвердите запуск? Ответьте «да» или «нет».' } },
    }]);
    const cMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_dup',
      sourceBranch: 'feat/r9-merge',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(cMerge.ok, false);
    assert.match(cMerge.error ?? '', /подтверждения/i);

    // 3. Blocker 6: Start A -> stop A -> start B on same checkout -> re-enabling A must be rejected while B is active
    await h.rpc('enableHandoff', { threadId: 'thr_a', previous: null });
    h.setThreadEvents('thr_a', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_a_1' },
        data: { requestId: 'req_a_1', initiator: 'user', input: [{ type: 'text', text: 'Task A', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_a_1' },
        data: { clientRequestId: 'req_a_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_a' });
    await h.rpc('stopHandoff', { threadId: 'thr_a', toAif: false });

    await h.rpc('enableHandoff', { threadId: 'thr_b', previous: null });
    h.setThreadEvents('thr_b', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_b_1' },
        data: { requestId: 'req_b_1', initiator: 'user', input: [{ type: 'text', text: 'Task B', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_b_1' },
        data: { clientRequestId: 'req_b_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_b' });

    await assert.rejects(
      () => h.rpc('enableHandoff', { threadId: 'thr_a', previous: null }),
      /активный цикл Handoff/i,
    );

    // 4. Round-10 Blockers 2, 3, 4: Handoff mergeToBase blocks on busy thread and blocking FAIL gate for its plan,
    // and stale revision after stopHandoff cannot resume a stopped task
    const taskA = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%Task A%' LIMIT 1`).get() as { id: string } | undefined;
    if (taskA) {
      await assert.rejects(
        () => h.rpc('handoffTaskEvent', { threadId: 'thr_a', taskId: taskA.id, event: 'resume_paused', revision: 0 }),
        /изменилось|остановлена|не активна/i,
      );
    }

    h.setThreadEvents('thr_dup', [{
      seq: 70,
      createdAt: Date.now(),
      type: 'item/completed',
      data: {
        item: {
          type: 'agentMessage',
          text: `\`\`\`aif-gate-result\n{"schema_version":1,"gate":"review","status":"fail","blocking":true,"blockers":[{"id":"hf1","severity":"error","summary":"handoff fail"}],"affected_files":[${JSON.stringify(findTaskById(dupTask.id)?.planPath ?? '.ai-factory/PLAN.md')}],"suggested_next":{"command":"/aif-fix","reason":"fix"}}\n\`\`\``,
        },
      },
    }]);
    const failPlanMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_dup',
      sourceBranch: 'feat/r9-merge',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(failPlanMerge.ok, false, 'Handoff mergeToBase must reject blocking FAIL gate for its plan');
    assert.match(failPlanMerge.error ?? '', /FAIL|ошибкой/i);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('Round-11 security regressions: Handoff KV FAIL, cross-checkout reattach, done orphan, recovery guard, stop-vs-approve & Fast Fix races', async () => {
  const wsA = await createTempWorkspace();
  const wsB = await createTempWorkspace();
  let hostMergeCalls = 0;
  let restoreBranchCalls = 0;
  let syncPlanCalls = 0;
  let onHwaHandler: ((method: string, input: any) => Promise<unknown> | unknown) | null = null;
  const h = await createSettingsHarness({
    root: wsA.root,
    dirtyFiles: [{ path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r11_main', 'thr_r11_other'],
    onHwaCall: (method, input) => onHwaHandler?.(method, input),
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: wsA.root,
      baseWorktreePath: wsA.root,
      sourceSha: 'abc123',
      baseSha: 'def456',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feat/r11-a',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();

    // Register Folder B environment on the same host
    let mainThreadEnvId = 'env_1';
    let recoveryChildActive = true;
    h.harness.sdk.stub('threads.get', async ({ threadId }: { threadId: string }) => {
      if (threadId === 'thr_rec_child') {
        return makeThreadResponse({
          id: 'thr_rec_child',
          projectId: 'proj_1',
          environmentId: 'env_1',
          providerId: 'codex',
          status: recoveryChildActive ? 'active' : 'idle',
          parentThreadId: 'thr_r11_main',
          runtime: threadRuntime(recoveryChildActive ? 'active' : 'idle'),
        });
      }
      if (threadId === 'thr_ff_b7') {
        return makeThreadResponse({
          id: 'thr_ff_b7',
          projectId: 'proj_1',
          environmentId: 'env_1',
          providerId: 'codex',
          status: 'idle',
          parentThreadId: 'thr_r11_main',
          runtime: threadRuntime('idle'),
        });
      }
      return makeThreadResponse({
        id: threadId,
        projectId: 'proj_1',
        providerId: 'codex',
        environmentId: threadId === 'thr_r11_main' ? mainThreadEnvId : 'env_1',
        status: 'idle',
        parentThreadId: null,
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async ({ environmentId }: { environmentId: string }) => {
      if (environmentId === 'env_2') {
        return { id: 'env_2', projectId: 'proj_1', hostId: 'host_1', path: wsB.root, status: 'ready', lifecycle: { phase: 'active' } } as any;
      }
      return { id: environmentId, projectId: 'proj_1', hostId: 'host_1', path: wsA.root, status: 'ready', lifecycle: { phase: 'active' } } as any;
    });

    // Enable Handoff & create Task A on Folder A
    await h.rpc('enableHandoff', { threadId: 'thr_r11_main', previous: null });
    h.setThreadEvents('thr_r11_main', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_r11_1' },
        data: { requestId: 'req_r11_1', initiator: 'user', input: [{ type: 'text', text: 'R11 Task A', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_r11_1' },
        data: { clientRequestId: 'req_r11_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r11_main' });
    const taskA = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R11 Task A%' LIMIT 1`).get() as { id: string };
    assert.ok(taskA);

    // R11-B5: Re-enabling Handoff while task is `done` must preserve active link (never orphan checkout)
    forceTaskState(taskA.id, { status: 'done', paused: false, branchName: 'feat/r11-a', planPath: '.ai-factory/plans/r11.md' });
    await h.rpc('enableHandoff', { threadId: 'thr_r11_main', previous: null });
    const bridgeAfterDoneEnable = db
      .prepare('SELECT state, active_intake_id FROM aifh_thread_bridge_state WHERE parent_thread_id = ?')
      .get('thr_r11_main') as { state: string; active_intake_id: string | null };
    assert.equal(bridgeAfterDoneEnable.state, 'active', 're-enabling Handoff on done task must stay active');
    assert.ok(bridgeAfterDoneEnable.active_intake_id, 're-enabling Handoff on done task must keep active_intake_id');

    // R11-B1: Handoff mergeToBase must honor saved KV FAIL check even after 605 neutral events push seq=1 out of 6-page window
    const { createHash } = await import('node:crypto');
    const kvKey = `chat-checks:thr_r11_main:env_1:${createHash('sha256').update(JSON.stringify(['host_1', wsA.root])).digest('hex')}`;
    await h.bb.storage.kv.set(kvKey, [{
      seq: 1,
      target: '.ai-factory/plans/r11.md',
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'kv1', severity: 'error', summary: 'saved fail' }],
        affected_files: ['.ai-factory/plans/r11.md'],
      },
    }]);
    const neutralEvents = Array.from({ length: 605 }, (_, i) => ({
      seq: i + 10,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    }));
    h.setThreadEvents('thr_r11_main', neutralEvents);
    const kvFailMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r11_main',
      sourceBranch: 'feat/r11-a',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(kvFailMerge.ok, false, 'Handoff mergeToBase must block on saved KV FAIL beyond 600 events');
    assert.equal(hostMergeCalls, 0);

    // R11-B3: Background approve_done commitOnApprove aborted by stopHandoff must NOT call restorePersistedBranch or transition to verified
    let releaseIsGitRepo!: () => void;
    const isGitRepoGate = new Promise<void>(r => { releaseIsGitRepo = r; });
    let isGitRepoEntered!: () => void;
    const isGitRepoEnteredP = new Promise<void>(r => { isGitRepoEntered = r; });
    onHwaHandler = async (method) => {
      if (method === 'hwaIsGitRepo') {
        isGitRepoEntered();
        await isGitRepoGate;
        return { ok: true, value: true };
      }
      if (method === 'hwaRestorePersistedBranch') {
        restoreBranchCalls += 1;
        return { ok: true, value: null };
      }
      return undefined;
    };
    const doneRev = readTaskRevision(db, findTaskById(taskA.id)!);
    await h.rpc('handoffTaskEvent', {
      threadId: 'thr_r11_main',
      taskId: taskA.id,
      event: 'approve_done',
      commitOnApprove: true,
      revision: doneRev,
    });
    await isGitRepoEnteredP;
    await h.rpc('stopHandoff', { threadId: 'thr_r11_main', toAif: false });
    releaseIsGitRepo();
    await new Promise(r => setTimeout(r, 40));
    onHwaHandler = null;
    assert.equal(restoreBranchCalls, 0, 'aborted approve_done must not call hwaRestorePersistedBranch after stopHandoff');
    assert.equal(findTaskById(taskA.id)?.status, 'done', 'stopped task must remain done, never transition to verified');
    assert.equal(findTaskById(taskA.id)?.autoQueueCommitStatus, null, 'aborted commit status must clear');

    // R11-B2: Moving thread to Folder B and calling enableHandoff (without forceNew) must NOT re-attach Task A with env_2
    mainThreadEnvId = 'env_2';
    await assert.rejects(
      () => h.rpc('enableHandoff', { threadId: 'thr_r11_main', previous: null }),
      /не совпадает|исходной папкой/i,
    );
    mainThreadEnvId = 'env_1';

    // Re-attach Task A on Folder A and verify R11-B4 (recovery fix holds checkout & stopped task cannot start recovery fix)
    await h.rpc('enableHandoff', { threadId: 'thr_r11_main', previous: null });
    forceTaskState(taskA.id, { status: 'blocked_external', paused: false, blockedReason: 'dirty_worktree: uncommitted changes present', blockedFromStatus: 'implementing' });
    const blockedRev = readTaskRevision(db, findTaskById(taskA.id)!);
    h.harness.sdk.stub('threads.spawn', async () => ({ id: 'thr_rec_child' }) as any);
    h.harness.sdk.stub('threads.stop', async ({ threadId }: { threadId: string }) => {
      if (threadId === 'thr_rec_child' && recoveryChildActive) {
        return { status: 'running', progress: 'requested' } as any;
      }
      return { status: 'idle', progress: 'complete' } as any;
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r11_main',
      taskId: taskA.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: blockedRev,
    });
    await h.rpc('stopHandoff', { threadId: 'thr_r11_main', toAif: false });
    assert.equal(
      hasActiveHandoffRunOnCheckout(db, 'host_1', wsA.root),
      true,
      'running recovery fix must keep checkout occupied after stopHandoff until settled',
    );
    // Once recovery child settles, stopHandoff completes cleanly and checkout is freed
    recoveryChildActive = false;
    await h.rpc('stopHandoff', { threadId: 'thr_r11_main', toAif: false });
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', wsA.root), false);
    // Starting recovery fix on stopped task must be rejected
    await assert.rejects(
      () => h.rpc('handoffRecoveryFix', {
        threadId: 'thr_r11_main',
        taskId: taskA.id,
        fixKind: 'commit_dirty',
        revision: readTaskRevision(db, findTaskById(taskA.id)!),
      }),
      /остановлена|не активна/i,
    );

    // R11-B6: Fast Fix stopped during 1st hwaAssertCurrentBranch must NOT spawn Fast Fix worker
    await h.rpc('enableHandoff', { threadId: 'thr_r11_main', previous: null });
    forceTaskState(taskA.id, { status: 'plan_ready', paused: false, plan: '# Plan\n- [ ] Step 1\n', branchName: 'feat/r11-a', isFix: false });
    let fastFixSpawns = 0;
    h.harness.sdk.stub('threads.spawn', async () => {
      fastFixSpawns += 1;
      return { id: `thr_ff_${fastFixSpawns}` } as any;
    });
    let assertBranchEntered!: () => void;
    const assertBranchEnteredP = new Promise<void>(r => { assertBranchEntered = r; });
    let releaseAssertBranch!: () => void;
    const assertBranchGate = new Promise<void>(r => { releaseAssertBranch = r; });
    onHwaHandler = async (method) => {
      if (method === 'hwaAssertCurrentBranch') {
        assertBranchEntered();
        await assertBranchGate;
        return { ok: true, value: null };
      }
      return undefined;
    };
    const ffRev = readTaskRevision(db, findTaskById(taskA.id)!);
    const ffPromise = h.rpc('handoffTaskEvent', {
      threadId: 'thr_r11_main',
      taskId: taskA.id,
      event: 'fast_fix',
      comment: 'Adjust step 1',
      revision: ffRev,
    });
    await assertBranchEnteredP;
    await h.rpc('stopHandoff', { threadId: 'thr_r11_main', toAif: false });
    releaseAssertBranch();
    await assert.rejects(() => ffPromise, /остановлена|перезапущена|не активна/i);
    assert.equal(fastFixSpawns, 0, 'Fast Fix stopped during 1st branch check must never spawn a worker');

    // R11-B7: Stale Fast Fix delayed at 2nd hwaAssertCurrentBranch across stopHandoff + enableHandoff re-attach must NOT overwrite plan
    await h.rpc('enableHandoff', { threadId: 'thr_r11_main', previous: null });
    forceTaskState(taskA.id, { status: 'plan_ready', paused: false, plan: '# Original Plan\n- [ ] Step 1\n', branchName: 'feat/r11-a', isFix: false });
    let branchChecks = 0;
    let secondBranchEntered!: () => void;
    const secondBranchEnteredP = new Promise<void>(r => { secondBranchEntered = r; });
    let releaseSecondBranch!: () => void;
    const secondBranchGate = new Promise<void>(r => { releaseSecondBranch = r; });
    onHwaHandler = async (method) => {
      if (method === 'hwaAssertCurrentBranch') {
        branchChecks += 1;
        if (branchChecks === 2) {
          secondBranchEntered();
          await secondBranchGate;
        }
        return { ok: true, value: null };
      }
      if (method === 'hwaSyncPlanText') {
        syncPlanCalls += 1;
        return { ok: true, value: null };
      }
      return undefined;
    };
    let b7SpawnInput: unknown[] = [];
    h.harness.sdk.stub('threads.spawn', async (args: any) => {
      b7SpawnInput = args?.input ?? [];
      return makeThreadResponse({
        id: 'thr_ff_b7',
        projectId: 'proj_1',
        environmentId: 'env_1',
        parentThreadId: 'thr_r11_main',
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('threads.events.list', async (args: { threadId: string; afterSeq?: string | number; order?: string; limit?: string | number }) => {
      if (args.threadId === 'thr_ff_b7') {
        const all = [
          {
            seq: 1,
            threadId: 'thr_ff_b7',
            type: 'client/turn/requested',
            scope: { kind: 'thread' },
            data: { requestId: 'req_ff_1', initiator: 'user', input: b7SpawnInput },
          },
          {
            seq: 2,
            threadId: 'thr_ff_b7',
            type: 'turn/input/accepted',
            scope: { kind: 'turn', turnId: 'turn_ff_1' },
            data: { clientRequestId: 'req_ff_1' },
          },
          {
            seq: 3,
            threadId: 'thr_ff_b7',
            type: 'item/completed',
            scope: { kind: 'turn', turnId: 'turn_ff_1' },
            data: { item: { type: 'agentMessage', text: '# Stale Overwrite Plan\n- [ ] Step 1 updated\n- [ ] Step 2\n' } },
          },
          {
            seq: 4,
            threadId: 'thr_ff_b7',
            type: 'turn/completed',
            scope: { kind: 'turn', turnId: 'turn_ff_1' },
            data: { status: 'completed' },
          },
        ] as any[];
        const afterSeq = args.afterSeq !== undefined ? Number(args.afterSeq) : -Infinity;
        const filtered = Number.isFinite(afterSeq) ? all.filter(ev => ev.seq > afterSeq) : all;
        const ordered = args.order === 'desc' ? [...filtered].reverse() : filtered;
        const limit = args.limit !== undefined ? Number(args.limit) : ordered.length;
        return ordered.slice(0, Number.isFinite(limit) && limit > 0 ? limit : ordered.length) as any;
      }
      return [];
    });
    const b7Rev = readTaskRevision(db, findTaskById(taskA.id)!);
    const b7Promise = h.rpc('handoffTaskEvent', {
      threadId: 'thr_r11_main',
      taskId: taskA.id,
      event: 'fast_fix',
      comment: 'Refine plan',
      revision: b7Rev,
    });
    await secondBranchEnteredP;
    // Stop and re-attach + unpause the SAME task while 2nd hwaAssertCurrentBranch is awaiting
    await h.rpc('stopHandoff', { threadId: 'thr_r11_main', toAif: false });
    await h.rpc('enableHandoff', { threadId: 'thr_r11_main', previous: null });
    setTaskFields(taskA.id, { paused: false, updatedAt: new Date().toISOString() });
    releaseSecondBranch();
    await assert.rejects(() => b7Promise, /остановлена|перезапущена|изменилось/i);
    assert.equal(syncPlanCalls, 0, 'stale Fast Fix must NOT overwrite plan after stop + re-attach');
    assert.equal(findTaskById(taskA.id)?.plan, '# Original Plan\n- [ ] Step 1\n');
  } finally {
    await h.cleanup();
    await wsA.cleanup();
    await wsB.cleanup();
  }
});

test('Round-12 security regressions: env-rotation & corrupted KV FAIL, Fast Fix stop during providers.list, recovery cancel/spawn-fail/early-idle, forceNew commit & duplicate approve_done', async () => {
  const ws = await createTempWorkspace();
  let hostMergeCalls = 0;
  let restoreBranchCalls = 0;
  let onHwaHandler: ((method: string, input: any) => Promise<unknown> | unknown) | null = null;
  const h = await createSettingsHarness({
    root: ws.root,
    dirtyFiles: [{ path: 'src/r12.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r12_main'],
    onHwaCall: (method, input) => onHwaHandler?.(method, input),
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: ws.root,
      baseWorktreePath: ws.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feat/r12',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    let mainEnvId = 'env_1';
    let recoveryChildActive = true;
    h.harness.sdk.stub('threads.get', async ({ threadId }: { threadId: string }) => {
      if (threadId === 'thr_r12_rec') {
        return makeThreadResponse({
          id: 'thr_r12_rec',
          projectId: 'proj_1',
          environmentId: mainEnvId,
          providerId: 'codex',
          status: recoveryChildActive ? 'active' : 'idle',
          parentThreadId: 'thr_r12_main',
          runtime: threadRuntime(recoveryChildActive ? 'active' : 'idle'),
        });
      }
      if (threadId === 'thr_r12_early') {
        return makeThreadResponse({
          id: 'thr_r12_early',
          projectId: 'proj_1',
          environmentId: mainEnvId,
          providerId: 'codex',
          status: 'idle',
          parentThreadId: 'thr_r12_main',
          runtime: threadRuntime('idle'),
        });
      }
      return makeThreadResponse({
        id: threadId,
        projectId: 'proj_1',
        providerId: 'codex',
        environmentId: mainEnvId,
        status: 'idle',
        parentThreadId: null,
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async ({ environmentId }: { environmentId: string }) => ({
      id: environmentId,
      projectId: 'proj_1',
      hostId: 'host_1',
      path: ws.root,
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);

    await h.rpc('enableHandoff', { threadId: 'thr_r12_main', previous: null });
    h.setThreadEvents('thr_r12_main', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_r12_1' },
        data: { requestId: 'req_r12_1', initiator: 'user', input: [{ type: 'text', text: 'R12 Task', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_r12_1' },
        data: { clientRequestId: 'req_r12_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r12_main' });
    const task = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R12 Task%' LIMIT 1`).get() as { id: string };
    assert.ok(task);

    // R12-B2: Rotating environmentId (env_1 -> env_3, same folder) still honors saved FAIL beyond 605 events; corrupted KV also fails closed
    forceTaskState(task.id, { status: 'done', paused: false, branchName: 'feat/r12', planPath: '.ai-factory/plans/r12.md' });
    const { createHash } = await import('node:crypto');
    const env1Key = `chat-checks:thr_r12_main:env_1:${createHash('sha256').update(JSON.stringify(['host_1', ws.root])).digest('hex')}`;
    await h.bb.storage.kv.set(env1Key, [{
      seq: 1,
      target: '.ai-factory/plans/r12.md',
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'rot1', severity: 'error', summary: 'rotated fail' }],
        affected_files: ['.ai-factory/plans/r12.md'],
      },
    }]);
    h.setThreadEvents(
      'thr_r12_main',
      Array.from({ length: 605 }, (_, i) => ({
        seq: i + 10,
        createdAt: Date.now(),
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: `msg ${i}` } },
      })),
    );
    mainEnvId = 'env_3';
    const rotatedMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r12_main',
      sourceBranch: 'feat/r12',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(rotatedMerge.ok, false, 'env_1 -> env_3 rotation on same checkout must still honor saved FAIL');
    assert.equal(hostMergeCalls, 0);

    // Corrupted non-array KV value must fail closed
    await h.bb.storage.kv.set(env1Key, { corrupted: true });
    const corruptedMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r12_main',
      sourceBranch: 'feat/r12',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(corruptedMerge.ok, false, 'corrupted KV gate history must fail closed');
    assert.equal(hostMergeCalls, 0);
    await h.bb.storage.kv.delete(env1Key);
    mainEnvId = 'env_1';

    // R12-B7 & R12-B8: While approve_done commitOnApprove is running, forceNew AND duplicate approve_done(commitOnApprove=false) must be rejected; failed commit blocks merge
    let isGitRepoEntered!: () => void;
    const isGitRepoEnteredP = new Promise<void>(r => { isGitRepoEntered = r; });
    let releaseIsGitRepo!: () => void;
    const isGitRepoGate = new Promise<void>(r => { releaseIsGitRepo = r; });
    onHwaHandler = async (method) => {
      if (method === 'hwaIsGitRepo') {
        isGitRepoEntered();
        await isGitRepoGate;
        return { ok: true, value: true };
      }
      if (method === 'hwaRestorePersistedBranch') {
        restoreBranchCalls += 1;
        return { ok: false, error: { type: 'branch_isolation', kind: 'branch_drift', message: 'restore failed', branchName: 'feat/r12', actualBranch: 'main', projectRoot: ws.root, dirtyFiles: [] } };
      }
      return undefined;
    };
    const revBeforeCommit = readTaskRevision(db, findTaskById(task.id)!);
    await h.rpc('handoffTaskEvent', {
      threadId: 'thr_r12_main',
      taskId: task.id,
      event: 'approve_done',
      commitOnApprove: true,
      revision: revBeforeCommit,
    });
    await isGitRepoEnteredP;
    // Duplicate approve_done without commitOnApprove must be rejected while commit is running
    await assert.rejects(
      () => h.rpc('handoffTaskEvent', {
        threadId: 'thr_r12_main',
        taskId: task.id,
        event: 'approve_done',
        commitOnApprove: false,
        revision: readTaskRevision(db, findTaskById(task.id)!),
      }),
      /Коммит уже создаётся/i,
    );
    // forceNew while commit is running must refuse and abort the running commit (0 restoreBranchCalls!)
    await assert.rejects(
      () => h.rpc('enableHandoff', { threadId: 'thr_r12_main', previous: null, forceNew: true }),
      /фоновый коммит/i,
    );
    releaseIsGitRepo();
    await new Promise(r => setTimeout(r, 40));
    onHwaHandler = null;
    assert.equal(restoreBranchCalls, 0, 'aborted commit after forceNew refusal must not call hwaRestorePersistedBranch');
    assert.equal(findTaskById(task.id)?.status, 'done');

    // Failed autoQueueCommitStatus must block Handoff mergeToBase even if status is done/verified
    forceTaskState(task.id, { status: 'verified', paused: false, autoQueueCommitStatus: 'failed' });
    const failedCommitMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r12_main',
      sourceBranch: 'feat/r12',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(failedCommitMerge.ok, false, 'failed autoQueueCommitStatus must block mergeToBase');
    assert.equal(hostMergeCalls, 0);

    // R12-B5: Recovery spawn failure on active bridge must NOT stop Handoff
    forceTaskState(task.id, {
      status: 'blocked_external',
      paused: false,
      autoQueueCommitStatus: null,
      blockedReason: 'dirty_worktree: uncommitted changes present',
      blockedFromStatus: 'implementing',
    });
    h.harness.sdk.stub('threads.spawn', async () => {
      throw new Error('simulated spawn failure');
    });
    await assert.rejects(
      () => h.rpc('handoffRecoveryFix', {
        threadId: 'thr_r12_main',
        taskId: task.id,
        fixKind: 'commit_dirty',
        targetPaths: ['src/r12.ts'],
        revision: readTaskRevision(db, findTaskById(task.id)!),
      }),
      /simulated spawn failure/,
    );
    const modeAfterSpawnFail = await h.rpc<any>('handoffMode', { threadId: 'thr_r12_main' });
    assert.equal(modeAfterSpawnFail.mode, 'active', 'recovery spawn failure without stop request must keep Handoff active');

    // R12-B4: cancelHandoffRecoveryFix while child still active keeps checkout locked & blocks second recovery + retry_from_blocked
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r12_rec',
      projectId: 'proj_1',
      environmentId: 'env_1',
      parentThreadId: 'thr_r12_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    h.harness.sdk.stub('threads.stop', async () => ({ status: 'active', progress: 'requested' }) as any);
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r12_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/r12.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    await h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_r12_main',
      taskId: task.id,
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'unsettled cancelled recovery fix must keep checkout occupied');
    await assert.rejects(
      () => h.rpc('handoffRecoveryFix', {
        threadId: 'thr_r12_main',
        taskId: task.id,
        fixKind: 'commit_dirty',
        targetPaths: ['src/r12.ts'],
        revision: readTaskRevision(db, findTaskById(task.id)!),
      }),
      /Ремонтный агент уже выполняется/i,
    );
    await assert.rejects(
      () => h.rpc('handoffTaskEvent', {
        threadId: 'thr_r12_main',
        taskId: task.id,
        event: 'retry_from_blocked',
        revision: readTaskRevision(db, findTaskById(task.id)!),
      }),
      /ремонтный агент/i,
    );
    // Once thread.idle arrives for the stopping recovery child, it transitions to cancelled (not auto-resuming!)
    recoveryChildActive = false;
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r12_rec', parentThreadId: 'thr_r12_main', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: '',
    });
    const recRowAfterIdle = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r12_rec'`).get() as { state: string };
    assert.equal(recRowAfterIdle.state, 'cancelled');

    // R12-B6: Early thread.failed emitted BEFORE threads.spawn resolves must NOT stay stuck in 'running'
    h.harness.sdk.stub('threads.spawn', async () => {
      await h.harness.behavior.emitThreadEvent('thread.failed', {
        thread: makeThreadResponse({ id: 'thr_r12_early', parentThreadId: 'thr_r12_main', status: 'error', runtime: threadRuntime('error') }),
        error: 'early crash',
      });
      return makeThreadResponse({
        id: 'thr_r12_early',
        projectId: 'proj_1',
        environmentId: 'env_1',
        parentThreadId: 'thr_r12_main',
        providerId: 'codex',
        status: 'error',
        runtime: threadRuntime('error'),
      });
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r12_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/r12.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    const earlyRow = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r12_early'`).get() as { state: string };
    assert.equal(earlyRow.state, 'failed', 'early thread.failed before child_thread_id persist must reconcile to failed');

    // R12-B3: Fast Fix stopped while awaiting providers.list AFTER beforeExecute must NOT call threads.spawn
    forceTaskState(task.id, { status: 'plan_ready', paused: false, plan: '# Plan\n- [ ] Step 1\n', branchName: 'feat/r12', isFix: false });
    let providersEntered!: () => void;
    const providersEnteredP = new Promise<void>(r => { providersEntered = r; });
    let releaseProviders!: () => void;
    const providersGate = new Promise<void>(r => { releaseProviders = r; });
    let ffSpawnedAfterStop = 0;
    onHwaHandler = async (method) => {
      if (method === 'hwaAssertCurrentBranch') return { ok: true, value: null };
      return undefined;
    };
    h.harness.sdk.stub('providers.list', async () => {
      providersEntered();
      await providersGate;
      return [{
        id: 'codex',
        pluginId: 'codex',
        displayName: 'Codex',
        available: true,
        capabilities: {
          modelCatalogScope: 'workspace',
          permissionModes: ['accept-edits', 'auto', 'full'],
          supportsFork: false,
          supportsNativeUserQuestion: false,
          supportsServiceTier: true,
        },
        completedTurnDisplay: 'collapse',
        composerActions: [{ kind: 'skills', trigger: '/' }],
        logoUrl: null,
        maintenance: { health: false, installation: false, usage: false },
      }] as any;
    });
    h.harness.sdk.stub('threads.spawn', async () => {
      ffSpawnedAfterStop += 1;
      return makeThreadResponse({ id: 'thr_should_not_spawn', projectId: 'proj_1', environmentId: 'env_1', parentThreadId: 'thr_r12_main', status: 'idle', runtime: threadRuntime('idle') });
    });
    const ffP = h.rpc('handoffTaskEvent', {
      threadId: 'thr_r12_main',
      taskId: task.id,
      event: 'fast_fix',
      comment: 'Stop during providers.list',
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    await providersEnteredP;
    await h.rpc('stopHandoff', { threadId: 'thr_r12_main', toAif: false });
    releaseProviders();
    await assert.rejects(() => ffP);
    assert.equal(ffSpawnedAfterStop, 0, 'Fast Fix stopped during providers.list must never spawn a worker');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('Round-13 security regressions: persistent env-rotation KV, strict gateResultSchema validation, mid-stop cancel/queued-msg guard, settled deleted/cancelled/archived, verified+running forceNew, and concurrent forceNew-vs-stop', async () => {
  const ws = await createTempWorkspace();
  let hostMergeCalls = 0;
  let restoreBranchCalls = 0;
  let onHwaHandler: ((method: string, input: any) => Promise<unknown> | unknown) | null = null;
  const h = await createSettingsHarness({
    root: ws.root,
    dirtyFiles: [{ path: 'src/r13.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r13_main'],
    onHwaCall: (method, input) => onHwaHandler?.(method, input),
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: ws.root,
      baseWorktreePath: ws.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feat/r13',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    let mainEnvId = 'env_1';
    let recCancelStatus: 'active' | 'idle' = 'active';
    let recQueuedCount = 0;
    let recBgAgents = 0;
    h.harness.sdk.stub('threads.get', async ({ threadId }: { threadId: string }) => {
      if (threadId === 'thr_r13_cancel') {
        return makeThreadResponse({
          id: 'thr_r13_cancel',
          projectId: 'proj_1',
          environmentId: mainEnvId,
          providerId: 'codex',
          status: recCancelStatus,
          parentThreadId: 'thr_r13_main',
          queuedMessageCount: recQueuedCount,
          activeBackgroundAgentCount: recBgAgents,
          runtime: threadRuntime(recCancelStatus),
        });
      }
      if (threadId === 'thr_r13_del_later') {
        return makeThreadResponse({
          id: 'thr_r13_del_later',
          projectId: 'proj_1',
          environmentId: mainEnvId,
          providerId: 'codex',
          status: 'active',
          parentThreadId: 'thr_r13_main',
          runtime: threadRuntime('active'),
        });
      }
      if (threadId.startsWith('thr_r13_settled_')) {
        return makeThreadResponse({
          id: threadId,
          projectId: 'proj_1',
          environmentId: mainEnvId,
          providerId: 'codex',
          status: 'idle',
          parentThreadId: 'thr_r13_main',
          runtime: threadRuntime('idle'),
        });
      }
      return makeThreadResponse({
        id: threadId,
        projectId: 'proj_1',
        providerId: 'codex',
        environmentId: mainEnvId,
        status: 'idle',
        parentThreadId: null,
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async ({ environmentId }: { environmentId: string }) => ({
      id: environmentId,
      projectId: 'proj_1',
      hostId: 'host_1',
      path: ws.root,
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);

    await h.rpc('enableHandoff', { threadId: 'thr_r13_main', previous: null });
    h.setThreadEvents('thr_r13_main', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_r13_1' },
        data: { requestId: 'req_r13_1', initiator: 'user', input: [{ type: 'text', text: 'R13 Task', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_r13_1' },
        data: { clientRequestId: 'req_r13_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r13_main' });
    const task = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R13 Task%' LIMIT 1`).get() as { id: string };
    assert.ok(task);

    // R13-B1 & R13-B2: Persistent env-seen KV survives 505 other threads AND strict gateResultSchema blocks uppercase/bogus/bad-blockers
    forceTaskState(task.id, { status: 'done', paused: false, branchName: 'feat/r13', planPath: '.ai-factory/plans/r13.md' });
    const { createHash } = await import('node:crypto');
    const env1Key = `chat-checks:thr_r13_main:env_1:${createHash('sha256').update(JSON.stringify(['host_1', ws.root])).digest('hex')}`;
    await h.bb.storage.kv.set(env1Key, [{
      seq: 1,
      target: '.ai-factory/plans/r13.md',
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'p1', severity: 'error', summary: 'persisted fail' }],
        affected_files: ['.ai-factory/plans/r13.md'],
      },
    }]);
    h.setThreadEvents(
      'thr_r13_main',
      Array.from({ length: 605 }, (_, i) => ({
        seq: i + 10,
        createdAt: Date.now(),
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
      })),
    );
    // Flood >500 other threads via cardVisibility/noteEnvironment to trigger in-memory seenThreadEnvironments eviction
    for (let i = 0; i < 505; i += 1) {
      await h.bb.storage.kv.set(`inline-card:thr_flood_${i}`, { cardId: '00000000-0000-4000-8000-000000000001', environmentId: `env_f_${i}` });
      await h.rpc('cardVisibility', { threadId: `thr_flood_${i}`, cardId: '00000000-0000-4000-8000-000000000001' });
    }
    mainEnvId = 'env_3';
    const afterFloodMerge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r13_main',
      sourceBranch: 'feat/r13',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(afterFloodMerge.ok, false, 'saved FAIL must still block after env_1 -> env_3 rotation AND 505-thread eviction');
    assert.equal(hostMergeCalls, 0);

    // Malformed gate records (status: "FAIL", bogus status, bad blockers) must ALL fail closed
    const badPayloads = [
      [{ seq: 2, target: '.ai-factory/plans/r13.md', result: { schema_version: 1, gate: 'verify', status: 'FAIL', blocking: true, blockers: [{ id: 'b', severity: 'error', summary: 'x' }], affected_files: [] } }],
      [
        { seq: 1, target: '.ai-factory/plans/r13.md', result: { schema_version: 1, gate: 'verify', status: 'fail', blocking: true, blockers: [{ id: 'b', severity: 'error', summary: 'x' }], affected_files: [] } },
        { seq: 2, target: '.ai-factory/plans/r13.md', result: { schema_version: 1, gate: 'verify', status: 'bogus', blocking: false, blockers: [], affected_files: [] } },
      ],
      [{ seq: 2, target: '.ai-factory/plans/r13.md', result: { schema_version: 1, gate: 'verify', status: 'pass', blocking: false, blockers: 'bad', affected_files: [] } }],
    ];
    for (const payload of badPayloads) {
      await h.bb.storage.kv.set(env1Key, payload);
      const badMerge = await h.rpc<any>('mergeToBase', {
        threadId: 'thr_r13_main',
        sourceBranch: 'feat/r13',
        baseBranch: 'main',
        push: false,
      });
      assert.equal(badMerge.ok, false, `malformed KV gate payload must fail closed: ${JSON.stringify(payload)}`);
      assert.equal(hostMergeCalls, 0);
    }
    await h.bb.storage.kv.delete(env1Key);
    mainEnvId = 'env_1';

    // R13-B3: thread.idle arriving DURING cancelHandoffRecoveryFix's threads.stop must NOT auto-resume task; queuedMessageCount/activeBackgroundAgentCount keeps stopping
    forceTaskState(task.id, {
      status: 'blocked_external',
      paused: false,
      blockedReason: 'dirty_worktree: uncommitted changes present',
      blockedFromStatus: 'implementing',
    });
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r13_cancel',
      projectId: 'proj_1',
      environmentId: 'env_1',
      parentThreadId: 'thr_r13_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    recCancelStatus = 'active';
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r13_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/r13.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    recCancelStatus = 'idle';
    recQueuedCount = 1;
    let stopEntered!: () => void;
    const stopEnteredP = new Promise<void>(r => { stopEntered = r; });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>(r => { releaseStop = r; });
    h.harness.sdk.stub('threads.stop', async () => {
      stopEntered();
      await stopGate;
      return { status: 'idle', progress: 'complete' } as any;
    });
    const cancelP = h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_r13_main',
      taskId: task.id,
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    await stopEnteredP;
    // Emit thread.idle mid-stop: must NOT resume task to implementing!
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r13_cancel', parentThreadId: 'thr_r13_main', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done',
    });
    assert.equal(findTaskById(task.id)?.status, 'blocked_external', 'thread.idle during cancelHandoffRecoveryFix must NOT resume task');
    releaseStop();
    await cancelP;
    // Because live threads.get still reports recQueuedCount = 1, R16-05 live recheck MUST keep recovery in 'stopping'!
    const cancelRow = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r13_cancel'`).get() as { state: string };
    assert.equal(cancelRow.state, 'stopping');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external');
    // Once live queuedMessageCount drops to 0 and idle arrives, it cleanly transitions to 'cancelled'
    recQueuedCount = 0;
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r13_cancel', parentThreadId: 'thr_r13_main', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done',
    });
    const cancelRowSettled = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r13_cancel'`).get() as { state: string };
    assert.equal(cancelRowSettled.state, 'cancelled');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external');

    // Now test queuedMessageCount=1 prevents premature cancellation when no idle event arrived
    recCancelStatus = 'active';
    recQueuedCount = 1;
    recBgAgents = 1;
    h.harness.sdk.stub('threads.stop', async () => {
      recCancelStatus = 'idle';
      return { status: 'idle', progress: 'complete' } as any;
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r13_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/r13.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    await h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_r13_main',
      taskId: task.id,
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'non-zero queuedMessageCount/activeBackgroundAgentCount must keep recovery stopping');
    recQueuedCount = 0;
    recBgAgents = 0;
    await h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_r13_main',
      taskId: task.id,
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });

    // R13-B4: Early settled cancelled/deleted AND post-persist thread.deleted must mark cancelled and NEVER resume task
    for (const outcome of ['cancelled', 'deleted'] as const) {
      const childId = `thr_r13_settled_${outcome}`;
      h.harness.sdk.stub('threads.spawn', async () => {
        await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
          outcome,
          thread: makeThreadResponse({ id: childId, parentThreadId: 'thr_r13_main', status: 'idle', runtime: threadRuntime('idle') }),
          ...(outcome === 'cancelled' ? { entry: { id: 'q1' } } : {}),
        } as any);
        return makeThreadResponse({ id: childId, projectId: 'proj_1', environmentId: 'env_1', parentThreadId: 'thr_r13_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      });
      await h.rpc('handoffRecoveryFix', {
        threadId: 'thr_r13_main',
        taskId: task.id,
        fixKind: 'commit_dirty',
        targetPaths: ['src/r13.ts'],
        revision: readTaskRevision(db, findTaskById(task.id)!),
      });
      const row = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = ?`).get(childId) as { state: string };
      assert.equal(row.state, 'cancelled', `early settled:${outcome} must reconcile to cancelled, never completed`);
      assert.equal(findTaskById(task.id)?.status, 'blocked_external', `early settled:${outcome} must NOT resume task`);
    }
    // Post-persist thread.deleted must transition running -> cancelled
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r13_del_later',
      projectId: 'proj_1',
      environmentId: 'env_1',
      parentThreadId: 'thr_r13_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r13_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/r13.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    await h.harness.behavior.emitThreadEvent('thread.deleted', {
      thread: makeThreadResponse({ id: 'thr_r13_del_later', parentThreadId: 'thr_r13_main', status: 'idle', runtime: threadRuntime('idle') }),
    });
    const delRow = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r13_del_later'`).get() as { state: string };
    assert.equal(delRow.state, 'cancelled', 'post-persist thread.deleted must mark recovery fix cancelled');

    // R13-B5: verified + running background commit must STILL be aborted and refused by forceNew (0 restoreBranchCalls)
    forceTaskState(task.id, { status: 'done', paused: false, branchName: 'feat/r13', autoQueueCommitStatus: null });
    let gitRepoEntered!: () => void;
    const gitRepoEnteredP = new Promise<void>(r => { gitRepoEntered = r; });
    let releaseGitRepo!: () => void;
    const gitRepoGate = new Promise<void>(r => { releaseGitRepo = r; });
    onHwaHandler = async (method) => {
      if (method === 'hwaIsGitRepo') {
        gitRepoEntered();
        await gitRepoGate;
        return { ok: true, value: true };
      }
      if (method === 'hwaRestorePersistedBranch') {
        restoreBranchCalls += 1;
        return { ok: true, value: null };
      }
      return undefined;
    };
    await h.rpc('handoffTaskEvent', {
      threadId: 'thr_r13_main',
      taskId: task.id,
      event: 'approve_done',
      commitOnApprove: true,
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    await gitRepoEnteredP;
    // Simulate verified status while background commit is still running
    forceTaskState(task.id, { status: 'verified', autoQueueCommitStatus: 'running' });
    await assert.rejects(
      () => h.rpc('enableHandoff', { threadId: 'thr_r13_main', previous: null, forceNew: true }),
      /фоновый коммит/i,
    );
    releaseGitRepo();
    await new Promise(r => setTimeout(r, 40));
    onHwaHandler = null;
    assert.equal(restoreBranchCalls, 0, 'forceNew on verified+running must abort background commit before restorePersistedBranch');

    // R13-B6: Concurrent stopHandoff arriving while forceNew awaits threads.events.list must NOT be overwritten with armed
    forceTaskState(task.id, { status: 'done', paused: true, autoQueueCommitStatus: null });
    let evListEntered!: () => void;
    const evListEnteredP = new Promise<void>(r => { evListEntered = r; });
    let releaseEvList!: () => void;
    const evListGate = new Promise<void>(r => { releaseEvList = r; });
    h.harness.sdk.stub('threads.events.list', async () => {
      evListEntered();
      await evListGate;
      return [];
    });
    const forceNewP = h.rpc('enableHandoff', { threadId: 'thr_r13_main', previous: null, forceNew: true });
    await evListEnteredP;
    const stopP = h.rpc('stopHandoff', { threadId: 'thr_r13_main', toAif: false });
    releaseEvList();
    await assert.rejects(() => forceNewP, /отменено|остановка/i);
    await stopP;
    const finalMode = await h.rpc<any>('handoffMode', { threadId: 'thr_r13_main' });
    assert.equal(finalMode.mode, 'stopped', 'concurrent stopHandoff must win over in-flight forceNew');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-14 regressions: legacy KV discovery, Handoff parsed-gate persistence, busy-child settled guard, early-outcome priority/live-check, early forceNew stop race, and cancel during spawn', async () => {
  const ws = await createTempWorkspace();
  let hostMergeCalls = 0;
  const h = await createSettingsHarness({
    root: ws.root,
    dirtyFiles: [{ path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r14_main'],
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: ws.root,
      baseWorktreePath: ws.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feat/r14',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    const { createHash } = await import('node:crypto');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    let mainEnvId = 'env_3';
    let stopChildCalls = 0;
    let recStatus: 'active' | 'idle' | 'error' = 'active';
    let recQueued = 0;
    let recBg = 0;
    let recArchivedAt: number | null = null;
    let recNotFound = false;
    let threadsGetHook: ((threadId: string) => Promise<void> | void) | null = null;

    h.harness.sdk.stub('threads.get', async (args: any) => {
      if (threadsGetHook) await threadsGetHook(args.threadId);
      if (args.threadId !== 'thr_r14_main') {
        if (recNotFound) {
          const err: any = new Error('thread not found');
          err.status = 404;
          throw err;
        }
        return makeThreadResponse({
          id: args.threadId,
          projectId: 'proj_1',
          environmentId: mainEnvId,
          parentThreadId: 'thr_r14_main',
          providerId: 'codex',
          status: recStatus,
          runtime: threadRuntime(recStatus),
          queuedMessageCount: recQueued,
          activeBackgroundAgentCount: recBg,
          archivedAt: recArchivedAt,
        });
      }
      return makeThreadResponse({
        id: 'thr_r14_main',
        projectId: 'proj_1',
        environmentId: mainEnvId,
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async (args: any) => ({
      id: args.environmentId,
      projectId: 'proj_1',
      path: ws.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);

    // Set up active Handoff task on thr_r14_main directly on env_3 (never saw env_1!)
    await h.rpc('enableHandoff', { threadId: 'thr_r14_main', previous: null });
    h.setThreadEvents('thr_r14_main', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_r14_1' },
        data: { requestId: 'req_r14_1', initiator: 'user', input: [{ type: 'text', text: 'R14 Task', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_r14_1' },
        data: { clientRequestId: 'req_r14_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r14_main' });
    const task = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R14 Task%' LIMIT 1`).get() as { id: string };
    assert.ok(task);
    forceTaskState(task.id, {
      status: 'done',
      paused: false,
      branchName: 'feat/r14',
      planPath: '.ai-factory/plans/r14.md',
      plan: '# Plan\n- [x] Done\n',
      autoQueueCommitStatus: null,
    });
    const nowIso = new Date().toISOString();

    let eventRows: any[] = [];
    h.harness.sdk.stub('threads.events.list', async (args: any) => {
      const beforeSeq = args?.beforeSeq !== undefined ? Number(args.beforeSeq) : Number.POSITIVE_INFINITY;
      const limit = Number(args?.limit ?? 100);
      return eventRows
        .filter(ev => ev.seq < beforeSeq)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit);
    });

    // R14-B1: Legacy KV FAIL under env_1 (never in thread-seen-envs!) MUST block Handoff mergeToBase even after 505 other threads evict in-memory map
    const env1Hash = createHash('sha256').update(JSON.stringify(['host_1', ws.root])).digest('hex');
    const env1Key = `chat-checks:thr_r14_main:env_1:${env1Hash}`;
    await h.bb.storage.kv.set(env1Key, [{
      seq: 1,
      at: nowIso,
      target: '.ai-factory/plans/r14.md',
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'b1', severity: 'error', summary: 'legacy env_1 fail' }],
        affected_files: ['.ai-factory/plans/r14.md'],
        suggested_next: { command: '/aif-fix', reason: 'fix' },
      },
    }]);
    const r14B1Merge = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r14_main',
      sourceBranch: 'feat/r14',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(r14B1Merge.ok, false, 'R14-B1: legacy env_1 FAIL must be found via kv.list() even without seen-envs index');
    assert.equal(hostMergeCalls, 0);
    await h.bb.storage.kv.delete(env1Key);
    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_1', normalizeWorkspaceDir(ws.root)])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_r14_main:${checkoutHash}`;
    const env3Key = `chat-checks:thr_r14_main:env_3:${env1Hash}`;
    await h.bb.storage.kv.delete(checkoutKey);
    await h.bb.storage.kv.delete(env3Key);

    // R14-B2: Handoff must persist freshly parsed FAIL (and later superseding PASS) across >600 subsequent neutral events
    eventRows = [{
      seq: 10,
      createdAt: Date.now(),
      type: 'item/completed',
      data: {
        item: {
          type: 'agentMessage',
          text: '```aif-gate-result\n{"schema_version":1,"gate":"verify","status":"fail","blocking":true,"blockers":[{"id":"b2","severity":"error","summary":"parsed handoff FAIL"}],"affected_files":[".ai-factory/plans/r14.md"],"suggested_next":{"command":"/aif-fix","reason":"fix"}}\n```',
        },
      },
    }];
    const r14B2First = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r14_main',
      sourceBranch: 'feat/r14',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(r14B2First.ok, false, 'R14-B2: first merge after parsed FAIL must block');
    assert.equal(hostMergeCalls, 0);
    // Push FAIL beyond the 600-event window with 605 neutral events
    eventRows = [
      ...eventRows,
      ...Array.from({ length: 605 }, (_, i) => ({
        seq: 11 + i,
        createdAt: Date.now(),
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
      })),
    ];
    const r14B2Second = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r14_main',
      sourceBranch: 'feat/r14',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(r14B2Second.ok, false, 'R14-B2: persisted parsed FAIL must still block after 605 neutral events');
    assert.equal(hostMergeCalls, 0);
    // Reverse R14-B2: fresh PASS supersedes FAIL and persists across 605 more neutral events (never reverting to old FAIL)
    eventRows = [
      ...eventRows,
      {
        seq: 700,
        createdAt: Date.now(),
        type: 'item/completed',
        data: {
          item: {
            type: 'agentMessage',
            text: '```aif-gate-result\n{"schema_version":1,"gate":"verify","status":"pass","blocking":false,"blockers":[],"affected_files":[".ai-factory/plans/r14.md"],"suggested_next":{"command":"/aif-commit","reason":"ok"}}\n```',
          },
        },
      },
    ];
    const r14B2Pass1 = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r14_main',
      sourceBranch: 'feat/r14',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(r14B2Pass1.ok, true, 'R14-B2: superseding PASS must allow merge');
    assert.equal(hostMergeCalls, 1);
    eventRows = [
      ...eventRows,
      ...Array.from({ length: 605 }, (_, i) => ({
        seq: 701 + i,
        createdAt: Date.now(),
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: `post-pass ${i}` } },
      })),
    ];
    const r14B2Pass2 = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r14_main',
      sourceBranch: 'feat/r14',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(r14B2Pass2.ok, true, 'R14-B2: persisted superseding PASS must survive 605 more neutral events');
    assert.equal(hostMergeCalls, 2);

    // R14-B4: experimental_thread.settled(completed) with queuedMessageCount=1 or activeBackgroundAgentCount=1 must NOT mark recovery cancelled
    forceTaskState(task.id, {
      status: 'blocked_external',
      paused: false,
      blockedReason: 'dirty_worktree: uncommitted changes',
      blockedFromStatus: 'implementing',
    });
    recStatus = 'active';
    recQueued = 1;
    recBg = 0;
    recArchivedAt = null;
    recNotFound = false;
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r14_busy',
      projectId: 'proj_1',
      environmentId: mainEnvId,
      parentThreadId: 'thr_r14_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
      queuedMessageCount: 1,
    }));
    h.harness.sdk.stub('threads.stop', async () => {
      stopChildCalls += 1;
      recStatus = 'idle';
      return { status: 'idle', progress: 'complete' } as any;
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r14_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    await h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_r14_main',
      taskId: task.id,
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    // Emit settled:completed while queuedMessageCount=1, then again with activeBackgroundAgentCount=1
    await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
      outcome: 'completed',
      thread: makeThreadResponse({
        id: 'thr_r14_busy',
        parentThreadId: 'thr_r14_main',
        status: 'idle',
        runtime: threadRuntime('idle'),
        queuedMessageCount: 1,
        activeBackgroundAgentCount: 0,
      }),
      lastAssistantText: '',
    } as any);
    await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
      outcome: 'completed',
      thread: makeThreadResponse({
        id: 'thr_r14_busy',
        parentThreadId: 'thr_r14_main',
        status: 'idle',
        runtime: threadRuntime('idle'),
        queuedMessageCount: 0,
        activeBackgroundAgentCount: 1,
      }),
      lastAssistantText: '',
    } as any);
    const busyRow = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r14_busy'`).get() as { state: string };
    assert.equal(busyRow.state, 'stopping', 'R14-B4: settled:completed with queuedMessageCount or activeBackgroundAgentCount must stay stopping');
    await assert.rejects(
      () => h.rpc('handoffRecoveryFix', {
        threadId: 'thr_r14_main',
        taskId: task.id,
        fixKind: 'commit_dirty',
        targetPaths: ['src/a.ts'],
        revision: readTaskRevision(db, findTaskById(task.id)!),
      }),
      /Ремонтный агент уже выполняется/i,
    );
    // Once genuinely idle with 0 queued and 0 bg, it cleanly settles to cancelled
    recQueued = 0;
    recBg = 0;
    await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
      outcome: 'completed',
      thread: makeThreadResponse({
        id: 'thr_r14_busy',
        parentThreadId: 'thr_r14_main',
        status: 'idle',
        runtime: threadRuntime('idle'),
        queuedMessageCount: 0,
        activeBackgroundAgentCount: 0,
      }),
      lastAssistantText: '',
    } as any);
    const settledBusyRow = db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r14_busy'`).get() as { state: string };
    assert.equal(settledBusyRow.state, 'cancelled');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external');

    // R14-B5a: Early cancelled -> thread.idle before child_thread_id persist must keep cancelled and NOT resume task
    h.harness.sdk.stub('threads.spawn', async () => {
      await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
        outcome: 'cancelled',
        thread: makeThreadResponse({ id: 'thr_r14_b5a', parentThreadId: 'thr_r14_main', status: 'idle', runtime: threadRuntime('idle') }),
        entry: { id: 'q_b5a' },
      } as any);
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: makeThreadResponse({ id: 'thr_r14_b5a', parentThreadId: 'thr_r14_main', status: 'idle', runtime: threadRuntime('idle') }),
        lastAssistantText: 'Done',
      });
      return makeThreadResponse({ id: 'thr_r14_b5a', projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r14_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r14_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r14_b5a'`).get() as { state: string }).state, 'cancelled');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external', 'R14-B5a: thread.idle must not overwrite early cancelled');

    // R14-B5b: Early thread.idle followed by deletion (404) AND archive (archivedAt) must NOT resume task
    for (const mode of ['deleted', 'archived'] as const) {
      const cid = `thr_r14_b5b_${mode}`;
      recNotFound = mode === 'deleted';
      recArchivedAt = mode === 'archived' ? Date.now() : null;
      recStatus = 'idle';
      h.harness.sdk.stub('threads.spawn', async () => {
        await h.harness.behavior.emitThreadEvent('thread.idle', {
          thread: makeThreadResponse({ id: cid, parentThreadId: 'thr_r14_main', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: 'Done',
        });
        return makeThreadResponse({ id: cid, projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r14_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      });
      await h.rpc('handoffRecoveryFix', {
        threadId: 'thr_r14_main',
        taskId: task.id,
        fixKind: 'commit_dirty',
        targetPaths: ['src/a.ts'],
        revision: readTaskRevision(db, findTaskById(task.id)!),
      });
      assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = ?`).get(cid) as { state: string }).state, 'cancelled');
      assert.equal(findTaskById(task.id)?.status, 'blocked_external', `R14-B5b: live ${mode} check after early idle must NOT resume task`);
    }
    recNotFound = false;
    recArchivedAt = null;

    // R14-B7: cancelHandoffRecoveryFix arriving while threads.spawn is in flight (with early thread.idle) must intercept, call threads.stop, NOT resume, and succeed
    let spawnEntered!: () => void;
    const spawnEnteredP = new Promise<void>(r => { spawnEntered = r; });
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>(r => { releaseSpawn = r; });
    const stopsBeforeB7 = stopChildCalls;
    recStatus = 'idle';
    recQueued = 0;
    recBg = 0;
    h.harness.sdk.stub('threads.spawn', async () => {
      spawnEntered();
      await spawnGate;
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: makeThreadResponse({ id: 'thr_r14_b7', parentThreadId: 'thr_r14_main', status: 'idle', runtime: threadRuntime('idle') }),
        lastAssistantText: 'Done',
      });
      return makeThreadResponse({ id: 'thr_r14_b7', projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r14_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    const revB7 = readTaskRevision(db, findTaskById(task.id)!);
    const fixB7P = h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r14_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: revB7,
    });
    await spawnEnteredP;
    const cancelB7P = h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_r14_main',
      taskId: task.id,
      revision: revB7,
    });
    releaseSpawn();
    await fixB7P;
    await cancelB7P;
    assert.equal(stopChildCalls > stopsBeforeB7, true, 'R14-B7: threads.stop must be called when cancel arrives during spawn');
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r14_b7'`).get() as { state: string }).state, 'cancelled');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external', 'R14-B7: task must NOT resume to implementing when cancelled during spawn');

    // R14-B6: Concurrent stopHandoff completing while forceNew is stalled on its FIRST threads.get (before enable() runs) must NOT be overwritten with armed
    forceTaskState(task.id, { status: 'done', paused: true, autoQueueCommitStatus: null });
    let firstGetEntered!: () => void;
    const firstGetEnteredP = new Promise<void>(r => { firstGetEntered = r; });
    let releaseFirstGet!: () => void;
    const firstGetGate = new Promise<void>(r => { releaseFirstGet = r; });
    let interceptedFirstGet = false;
    threadsGetHook = async (tid) => {
      if (tid === 'thr_r14_main' && !interceptedFirstGet) {
        interceptedFirstGet = true;
        firstGetEntered();
        await firstGetGate;
      }
    };
    const forceNewEarlyP = h.rpc('enableHandoff', { threadId: 'thr_r14_main', previous: null, forceNew: true });
    await firstGetEnteredP;
    await h.rpc('stopHandoff', { threadId: 'thr_r14_main', toAif: false });
    const midBridge = db.prepare(`SELECT state, stop_requested FROM aifh_thread_bridge_state WHERE parent_thread_id = 'thr_r14_main'`).get() as { state: string; stop_requested: number };
    assert.equal(midBridge.state, 'stopped');
    assert.equal(midBridge.stop_requested, 1);
    releaseFirstGet();
    await assert.rejects(() => forceNewEarlyP, /отменено|остановка/i);
    threadsGetHook = null;
    const postBridge = db.prepare(`SELECT state, stop_requested FROM aifh_thread_bridge_state WHERE parent_thread_id = 'thr_r14_main'`).get() as { state: string; stop_requested: number };
    assert.equal(postBridge.state, 'stopped', 'R14-B6: forceNew stalled before enable() must NOT overwrite stopped with armed');
    assert.equal(postBridge.stop_requested, 1);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-15 regressions: Handoff concurrent FAIL decision, >256KB KV overflow, null KV corruption, superseding PASS preservation, pending live-recheck event race, early terminal busy check, stop recheck terminal guard, 550 unrelated events eviction guard, archivedAt=0, and stale cancel attempt isolation', async () => {
  const ws = await createTempWorkspace();
  let hostMergeCalls = 0;
  const h = await createSettingsHarness({
    root: ws.root,
    dirtyFiles: [{ path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r15_main'],
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: ws.root,
      baseWorktreePath: ws.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feat/r15',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    const { createHash } = await import('node:crypto');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    const mainEnvId = 'env_3';
    let recStatus: 'active' | 'idle' | 'error' = 'active';
    let recQueued = 0;
    let recBg = 0;
    let recArchivedAt: number | null = null;
    let recGetError: Error | null = null;
    let recGetHook: ((threadId: string) => Promise<void> | void) | null = null;
    let outputHook: (() => Promise<void> | void) | null = null;

    h.harness.sdk.stub('threads.get', async (args: any) => {
      if (recGetHook) await recGetHook(args.threadId);
      if (args.threadId !== 'thr_r15_main') {
        if (recGetError) throw recGetError;
        return makeThreadResponse({
          id: args.threadId,
          projectId: 'proj_1',
          environmentId: mainEnvId,
          parentThreadId: 'thr_r15_main',
          providerId: 'codex',
          status: recStatus,
          runtime: threadRuntime(recStatus),
          queuedMessageCount: recQueued,
          activeBackgroundAgentCount: recBg,
          archivedAt: recArchivedAt,
        });
      }
      return makeThreadResponse({
        id: 'thr_r15_main',
        projectId: 'proj_1',
        environmentId: mainEnvId,
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async (args: any) => ({
      id: args.environmentId,
      projectId: 'proj_1',
      path: ws.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.output', async () => {
      if (outputHook) await outputHook();
      return { output: 'Готово.' } as any;
    });

    await h.rpc('enableHandoff', { threadId: 'thr_r15_main', previous: null });
    h.setThreadEvents('thr_r15_main', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_r15_1' },
        data: { requestId: 'req_r15_1', initiator: 'user', input: [{ type: 'text', text: 'R15 Task', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_r15_1' },
        data: { clientRequestId: 'req_r15_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r15_main' });
    const task = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R15 Task%' LIMIT 1`).get() as { id: string };
    assert.ok(task);
    forceTaskState(task.id, {
      status: 'done',
      paused: false,
      branchName: 'feat/r15',
      planPath: '.ai-factory/plans/r15.md',
      plan: '# Plan\n- [x] Done\n',
      autoQueueCommitStatus: null,
    });
    const nowIso = new Date().toISOString();
    let eventRows: any[] = [];
    h.harness.sdk.stub('threads.events.list', async (args: any) => {
      const beforeSeq = args?.beforeSeq !== undefined ? Number(args.beforeSeq) : Number.POSITIVE_INFINITY;
      const limit = Number(args?.limit ?? 100);
      return eventRows
        .filter(ev => ev.seq < beforeSeq)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit);
    });

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_1', normalizeWorkspaceDir(ws.root)])).digest('hex');
    const envHash = createHash('sha256').update(JSON.stringify(['host_1', ws.root])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_r15_main:${checkoutHash}`;
    const env3Key = `chat-checks:thr_r15_main:env_3:${envHash}`;
    const env1Key = `chat-checks:thr_r15_main:env_1:${envHash}`;

    // R15-01: Concurrent FAIL #11 saved while Handoff mergeToBase awaits threads.output MUST block mergeToBase
    await h.bb.storage.kv.set(checkoutKey, [{
      seq: 10,
      at: nowIso,
      target: '.ai-factory/plans/r15.md',
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: ['.ai-factory/plans/r15.md'],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }]);
    let injectedFail11 = false;
    outputHook = async () => {
      if (!injectedFail11) {
        injectedFail11 = true;
        await h.bb.storage.kv.set(checkoutKey, [{
          seq: 11,
          at: nowIso,
          target: '.ai-factory/plans/r15.md',
          result: {
            schema_version: 1,
            gate: 'verify',
            status: 'fail',
            blocking: true,
            blockers: [{ id: 'b11', severity: 'error', summary: 'concurrent FAIL #11' }],
            affected_files: ['.ai-factory/plans/r15.md'],
            suggested_next: { command: '/aif-fix', reason: 'fix' },
          },
        }]);
      }
    };
    const r1501 = await h.rpc<any>('mergeToBase', {
      threadId: 'thr_r15_main',
      sourceBranch: 'feat/r15',
      baseBranch: 'main',
      push: false,
    });
    outputHook = null;
    assert.equal(injectedFail11, true);
    assert.equal(r1501.ok, false, 'R15-01: concurrent FAIL #11 saved mid-merge must block Handoff mergeToBase');
    assert.equal(hostMergeCalls, 0);

    // R15-03: Null thread-seen-envs & null checkout history fail closed in Handoff
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r15_main');
    await h.bb.storage.kv.delete(checkoutKey);
    await h.bb.storage.kv.delete(env3Key);
    await h.bb.storage.kv.set('thread-seen-envs:thr_r15_main', null);
    const r1503a = await h.rpc<any>('mergeToBase', { threadId: 'thr_r15_main', sourceBranch: 'feat/r15', baseBranch: 'main', push: false });
    assert.equal(r1503a.ok, false, 'R15-03: null thread-seen-envs must fail closed in Handoff');
    assert.equal(await h.bb.storage.kv.get<unknown>('thread-seen-envs:thr_r15_main'), null, 'R15-03: null thread-seen-envs must not be overwritten');
    await h.bb.storage.kv.delete('thread-seen-envs:thr_r15_main');
    await h.bb.storage.kv.set(checkoutKey, null);
    const r1503b = await h.rpc<any>('mergeToBase', { threadId: 'thr_r15_main', sourceBranch: 'feat/r15', baseBranch: 'main', push: false });
    assert.equal(r1503b.ok, false, 'R15-03: null history key must fail closed in Handoff');
    await h.bb.storage.kv.delete(checkoutKey);
    assert.equal(hostMergeCalls, 0);

    // R15-02 (W16-01 schema-valid >256KB overflow): >256KB KV overflow still persists schema-valid new FAIL in SQLite + KV mirror and survives 605 neutral events in Handoff
    const validFilePad = 'z'.repeat(600);
    const nearCapRecords = Array.from({ length: 95 }, (_, i) => ({
      seq: 10 + i,
      at: nowIso,
      target: `.ai-factory/plans/big-${i}.md`,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [
          `src/big-${i}-a-${validFilePad}.ts`,
          `src/big-${i}-b-${validFilePad}.ts`,
          `src/big-${i}-c-${validFilePad}.ts`,
          `src/big-${i}-d-${validFilePad}.ts`,
        ],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }));
    const nearCapBytes = Buffer.byteLength(JSON.stringify(nearCapRecords), 'utf8');
    assert.equal(nearCapBytes > 245_000 && nearCapBytes < 262_144, true, `expected ~258KB fixture, got ${nearCapBytes}`);
    await h.bb.storage.kv.set(checkoutKey, nearCapRecords);
    const validFailBlockers = Array.from({ length: 10 }, (_, j) => ({
      id: `b_over_${j}`,
      severity: 'error',
      summary: `FAIL over 256KB #${j} ${'q'.repeat(1200)}`,
    }));
    eventRows = [{
      seq: 500,
      createdAt: Date.now(),
      type: 'item/completed',
      data: {
        item: {
          type: 'agentMessage',
          text: `\`\`\`aif-gate-result\n${JSON.stringify({
            schema_version: 1,
            gate: 'verify',
            status: 'fail',
            blocking: true,
            blockers: validFailBlockers,
            affected_files: ['.ai-factory/plans/r15.md'],
            suggested_next: { command: '/aif-fix', reason: 'fix' },
          })}\n\`\`\``,
        },
      },
    }];
    const r1502First = await h.rpc<any>('mergeToBase', { threadId: 'thr_r15_main', sourceBranch: 'feat/r15', baseBranch: 'main', push: false });
    assert.equal(r1502First.ok, false);
    assert.match(r1502First.error ?? '', /FAIL/i, 'R15-02: must block due to real FAIL, not corrupted schema');
    const sqlCountHandoff = (db.prepare('SELECT COUNT(*) AS c FROM aif_chat_check_history WHERE thread_id = ?').get('thr_r15_main') as { c: number }).c;
    assert.equal(sqlCountHandoff >= 96, true, `R15-02: SQLite must persist all 96 schema-valid records, got ${sqlCountHandoff}`);
    eventRows = Array.from({ length: 605 }, (_, i) => ({
      seq: 501 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    }));
    const r1502Second = await h.rpc<any>('mergeToBase', { threadId: 'thr_r15_main', sourceBranch: 'feat/r15', baseBranch: 'main', push: false });
    assert.equal(r1502Second.ok, false, 'R15-02: FAIL over 256KB KV cap must survive 605 neutral events in Handoff');
    assert.match(r1502Second.error ?? '', /FAIL/i);
    assert.equal(hostMergeCalls, 0);

    // R15-04: Legacy env_1 FAIL #1 superseded by PASS #2 + 205 newer checks + 605 neutral events must NOT resurrect FAIL #1
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r15_main');
    await h.bb.storage.kv.delete(checkoutKey);
    await h.bb.storage.kv.delete(env3Key);
    await h.bb.storage.kv.set(env1Key, [{
      seq: 1,
      at: nowIso,
      target: '.ai-factory/plans/r15.md',
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'b_old', severity: 'error', summary: 'legacy FAIL #1' }],
        affected_files: ['.ai-factory/plans/r15.md'],
        suggested_next: { command: '/aif-fix', reason: 'fix' },
      },
    }]);
    await h.bb.storage.kv.set(checkoutKey, [
      {
        seq: 2,
        at: nowIso,
        target: '.ai-factory/plans/r15.md',
        result: {
          schema_version: 1,
          gate: 'verify',
          status: 'pass',
          blocking: false,
          blockers: [],
          affected_files: ['.ai-factory/plans/r15.md'],
          suggested_next: { command: '/aif-commit', reason: 'ok' },
        },
      },
      ...Array.from({ length: 205 }, (_, i) => ({
        seq: 10 + i,
        at: nowIso,
        target: `.ai-factory/plans/other-${i}.md`,
        result: {
          schema_version: 1,
          gate: 'verify',
          status: 'pass',
          blocking: false,
          blockers: [],
          affected_files: [`.ai-factory/plans/other-${i}.md`],
          suggested_next: { command: '/aif-commit', reason: 'ok' },
        },
      })),
    ]);
    const r1504a = await h.rpc<any>('mergeToBase', { threadId: 'thr_r15_main', sourceBranch: 'feat/r15', baseBranch: 'main', push: false });
    const r1504b = await h.rpc<any>('mergeToBase', { threadId: 'thr_r15_main', sourceBranch: 'feat/r15', baseBranch: 'main', push: false });
    assert.equal(r1504a.ok, true);
    assert.equal(r1504b.ok, true, 'R15-04: superseding PASS #2 must not be evicted on subsequent Handoff merge');
    assert.equal(hostMergeCalls, 2);

    // R15-05: Late settled(completed) arriving WHILE live threads.get() recheck is pending must NOT resume a 404 deleted child
    forceTaskState(task.id, {
      status: 'blocked_external',
      paused: false,
      blockedReason: 'dirty_worktree: uncommitted changes',
      blockedFromStatus: 'implementing',
    });
    const notFoundErr: any = new Error('thread not found');
    notFoundErr.status = 404;
    recGetError = notFoundErr;
    recGetHook = async (tid) => {
      if (tid === 'thr_r15_05') {
        await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
          outcome: 'completed',
          thread: makeThreadResponse({ id: 'thr_r15_05', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: 'Done',
        } as any);
      }
    };
    h.harness.sdk.stub('threads.spawn', async () => {
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: makeThreadResponse({ id: 'thr_r15_05', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
        lastAssistantText: 'Done',
      });
      return makeThreadResponse({ id: 'thr_r15_05', projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r15_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    recGetHook = null;
    recGetError = null;
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_05'`).get() as { state: string }).state, 'cancelled');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external', 'R15-05: completed event during live recheck must NOT resume 404 child');

    // R15-09: archivedAt === 0 must be treated as archived (cancelled), never live
    recStatus = 'idle';
    recQueued = 0;
    recBg = 0;
    recArchivedAt = 0;
    h.harness.sdk.stub('threads.spawn', async () => {
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: makeThreadResponse({ id: 'thr_r15_09', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle'), archivedAt: 0 }),
        lastAssistantText: 'Done',
      });
      return makeThreadResponse({ id: 'thr_r15_09', projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r15_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle'), archivedAt: 0 });
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    recArchivedAt = null;
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_09'`).get() as { state: string }).state, 'cancelled');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external', 'R15-09: archivedAt=0 must cancel recovery, never resume');

    // R15-08: 550 unrelated child thread events must NOT evict early cancelled outcome
    recStatus = 'idle';
    recQueued = 0;
    recBg = 0;
    h.harness.sdk.stub('threads.spawn', async () => {
      await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
        outcome: 'cancelled',
        thread: makeThreadResponse({ id: 'thr_r15_08', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
        entry: { id: 'q_08' },
      } as any);
      for (let i = 0; i < 550; i++) {
        await h.harness.behavior.emitThreadEvent('thread.idle', {
          thread: makeThreadResponse({ id: `thr_other_${i}`, parentThreadId: i % 2 === 0 ? 'thr_other_parent' : 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: '',
        });
      }
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: makeThreadResponse({ id: 'thr_r15_08', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
        lastAssistantText: 'Done',
      });
      return makeThreadResponse({ id: 'thr_r15_08', projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r15_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_08'`).get() as { state: string }).state, 'cancelled');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external', 'R15-08: 550 unrelated child events must not evict early cancelled');

    // R15-06: Early cancelled while live child is still active + queuedMessageCount=1 must keep state stopping & block second recovery
    recStatus = 'active';
    recQueued = 1;
    recBg = 0;
    h.harness.sdk.stub('threads.spawn', async () => {
      await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
        outcome: 'cancelled',
        thread: makeThreadResponse({ id: 'thr_r15_06', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
        entry: { id: 'q_06' },
      } as any);
      return makeThreadResponse({ id: 'thr_r15_06', projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r15_main', providerId: 'codex', status: 'active', runtime: threadRuntime('active'), queuedMessageCount: 1 });
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_06'`).get() as { state: string }).state, 'stopping');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'R15-06: busy child after early cancelled must keep checkout occupied');
    await assert.rejects(
      () => h.rpc('handoffRecoveryFix', {
        threadId: 'thr_r15_main',
        taskId: task.id,
        fixKind: 'commit_dirty',
        targetPaths: ['src/a.ts'],
        revision: readTaskRevision(db, findTaskById(task.id)!),
      }),
      /Ремонтный агент уже выполняется/i,
    );
    // Settle thr_r15_06 cleanly
    recStatus = 'idle';
    recQueued = 0;
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r15_06', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: '',
    });
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_06'`).get() as { state: string }).state, 'cancelled');

    // R15-10: Stale cancel from attempt #1 MUST NOT cancel attempt #2
    recStatus = 'active';
    recQueued = 0;
    h.harness.sdk.stub('threads.stop', async () => {
      recStatus = 'idle';
      return { status: 'idle', progress: 'complete' } as any;
    });
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r15_10_a1',
      projectId: 'proj_1',
      environmentId: mainEnvId,
      parentThreadId: 'thr_r15_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    const revBeforeA1 = readTaskRevision(db, findTaskById(task.id)!);
    const viewA1 = await h.rpc<any>('handoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: revBeforeA1,
    });
    const fixIdA1 = viewA1.recoveryFix?.id as string;
    const revA1 = viewA1.revision as number;
    assert.ok(fixIdA1);
    await h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      revision: revA1,
      fixId: fixIdA1,
    });
    // Start attempt #2
    recStatus = 'active';
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r15_10_a2',
      projectId: 'proj_1',
      environmentId: mainEnvId,
      parentThreadId: 'thr_r15_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    const revBeforeA2 = readTaskRevision(db, findTaskById(task.id)!);
    const viewA2 = await h.rpc<any>('handoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: revBeforeA2,
    });
    assert.notEqual(viewA2.recoveryFix?.id, fixIdA1);
    // Replaying stale cancel for attempt #1 (by old rev or old fixId) must be rejected and leave attempt #2 running
    await assert.rejects(
      () => h.rpc('cancelHandoffRecoveryFix', { threadId: 'thr_r15_main', taskId: task.id, revision: revA1 }),
      /Состояние задачи изменилось/i,
    );
    await assert.rejects(
      () => h.rpc('cancelHandoffRecoveryFix', { threadId: 'thr_r15_main', taskId: task.id, revision: viewA2.revision, fixId: fixIdA1 }),
      /Состояние задачи изменилось/i,
    );
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_10_a2'`).get() as { state: string }).state, 'running', 'R15-10: attempt #2 must remain running after stale cancel replay');
    // Cleanly cancel attempt #2
    await h.rpc('cancelHandoffRecoveryFix', { threadId: 'thr_r15_main', taskId: task.id, revision: viewA2.revision, fixId: viewA2.recoveryFix.id });
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_10_a2'`).get() as { state: string }).state, 'cancelled');

    // R15-07: Stop during threads.spawn where threads.stop synchronously emits thread.idle (marking cancelled + stopped)
    // and subsequent threads.get throws 500 MUST NOT revert cancelled back to stopping!
    let spawnR07Entered!: () => void;
    const spawnR07EnteredP = new Promise<void>(r => { spawnR07Entered = r; });
    let releaseSpawnR07!: () => void;
    const spawnR07Gate = new Promise<void>(r => { releaseSpawnR07 = r; });
    h.harness.sdk.stub('threads.spawn', async () => {
      spawnR07Entered();
      await spawnR07Gate;
      return makeThreadResponse({
        id: 'thr_r15_07',
        projectId: 'proj_1',
        environmentId: mainEnvId,
        parentThreadId: 'thr_r15_main',
        providerId: 'codex',
        status: 'active',
        runtime: threadRuntime('active'),
      });
    });
    h.harness.sdk.stub('threads.stop', async (args: any) => {
      if (args.threadId === 'thr_r15_07') {
        await h.harness.behavior.emitThreadEvent('thread.idle', {
          thread: makeThreadResponse({ id: 'thr_r15_07', parentThreadId: 'thr_r15_main', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: '',
        });
        recGetError = new Error('transient 500 on recheck');
      }
      return { status: 'idle', progress: 'complete' } as any;
    });
    const revR07 = readTaskRevision(db, findTaskById(task.id)!);
    const fixR07P = h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r15_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: revR07,
    });
    await spawnR07EnteredP;
    const stopR07P = h.rpc('stopHandoff', { threadId: 'thr_r15_main', toAif: false });
    releaseSpawnR07();
    await fixR07P;
    await stopR07P;
    recGetError = null;
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r15_07'`).get() as { state: string }).state, 'cancelled', 'R15-07: transient threads.get error after synchronous idle must NOT revert cancelled to stopping');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), false, 'R15-07: checkout must not be re-locked after stop settled');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-16 regressions (Handoff): stopHandoff during final history read, observed output/confirmation FAIL durability, late busy-child live recheck, stale queued launch isolation, preserved early failed, and transient 500 status retry', async () => {
  const ws = await createTempWorkspace();
  let hostMergeCalls = 0;
  const h = await createSettingsHarness({
    root: ws.root,
    dirtyFiles: [{ path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r16_main'],
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: ws.root,
      baseWorktreePath: ws.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feat/r16',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    const { createHash } = await import('node:crypto');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    const mainEnvId = 'env_3';
    let recStatus: 'active' | 'idle' | 'error' = 'active';
    let recQueued = 0;
    let recBg = 0;
    let recGetError: Error | null = null;
    let recGetCount = 0;
    let recGetHook: ((threadId: string) => Promise<void> | void) | null = null;
    let outputText = 'Готово.';
    let eventsHook: (() => Promise<void> | void) | null = null;

    h.harness.sdk.stub('threads.get', async (args: any) => {
      if (recGetHook) await recGetHook(args.threadId);
      if (args.threadId !== 'thr_r16_main') {
        recGetCount += 1;
        if (recGetError) throw recGetError;
        return makeThreadResponse({
          id: args.threadId,
          projectId: 'proj_1',
          environmentId: mainEnvId,
          parentThreadId: 'thr_r16_main',
          providerId: 'codex',
          status: recStatus,
          runtime: threadRuntime(recStatus),
          queuedMessageCount: recQueued,
          activeBackgroundAgentCount: recBg,
        });
      }
      return makeThreadResponse({
        id: 'thr_r16_main',
        projectId: 'proj_1',
        environmentId: mainEnvId,
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async (args: any) => ({
      id: args.environmentId,
      projectId: 'proj_1',
      path: ws.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.output', async () => ({ output: outputText }) as any);

    await h.rpc('enableHandoff', { threadId: 'thr_r16_main', previous: null });
    h.setThreadEvents('thr_r16_main', [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_r16_1' },
        data: { requestId: 'req_r16_1', initiator: 'user', input: [{ type: 'text', text: 'R16 Task', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_r16_1' },
        data: { clientRequestId: 'req_r16_1' },
      },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r16_main' });
    const task = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R16 Task%' LIMIT 1`).get() as { id: string };
    assert.ok(task);
    forceTaskState(task.id, {
      status: 'done',
      paused: false,
      branchName: 'feat/r16',
      planPath: '.ai-factory/plans/r16.md',
      plan: '# Plan\n- [x] Done\n',
      autoQueueCommitStatus: null,
    });
    const nowIso = new Date().toISOString();
    let eventRows: any[] = [];
    h.harness.sdk.stub('threads.events.list', async (args: any) => {
      if (eventsHook) await eventsHook();
      const beforeSeq = args?.beforeSeq !== undefined ? Number(args.beforeSeq) : Number.POSITIVE_INFINITY;
      const limit = Number(args?.limit ?? 100);
      return eventRows
        .filter(ev => ev.seq < beforeSeq)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit);
    });
    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_1', normalizeWorkspaceDir(ws.root)])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_r16_main:${checkoutHash}`;
    const envHash = createHash('sha256').update(JSON.stringify(['host_1', ws.root])).digest('hex');
    const env3Key = `chat-checks:thr_r16_main:env_3:${envHash}`;

    // R16-03 (Handoff): FAIL in threads.output is durably persisted before early reject and survives 605 neutral events
    await h.bb.storage.kv.set(checkoutKey, [{
      seq: 10,
      at: nowIso,
      target: '.ai-factory/plans/r16.md',
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: ['.ai-factory/plans/r16.md'],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }]);
    outputText = `\`\`\`aif-gate-result\n${JSON.stringify({
      schema_version: 1,
      gate: 'verify',
      status: 'fail',
      blocking: true,
      blockers: [{ id: 'b_hout', severity: 'error', summary: 'Handoff FAIL from threads.output' }],
      affected_files: ['.ai-factory/plans/r16.md'],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    })}\n\`\`\``;
    const r1603First = await h.rpc<any>('mergeToBase', { threadId: 'thr_r16_main', sourceBranch: 'feat/r16', baseBranch: 'main', push: false });
    assert.equal(r1603First.ok, false);
    outputText = 'Готово.';
    eventRows = Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    }));
    const r1603Second = await h.rpc<any>('mergeToBase', { threadId: 'thr_r16_main', sourceBranch: 'feat/r16', baseBranch: 'main', push: false });
    assert.equal(r1603Second.ok, false, 'R16-03: Handoff FAIL observed in threads.output must persist across 605 neutral events');
    assert.equal(hostMergeCalls, 0);

    // R16-02: stopHandoff arriving during the final history/events read MUST block mergeToBase (0 hostMergeCalls!)
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r16_main');
    await h.bb.storage.kv.delete(checkoutKey);
    await h.bb.storage.kv.delete(env3Key);
    eventRows = [];
    let eventsReadCount = 0;
    let triggeredStop = false;
    let concurrentStopP: Promise<unknown> | null = null;
    eventsHook = async () => {
      eventsReadCount += 1;
      if (!triggeredStop && eventsReadCount >= 2) {
        triggeredStop = true;
        // Fire concurrent stopHandoff without awaiting it inside mergeToBase's checkout lock;
        // stop() synchronously sets state='stopping', stop_requested=1 before queuing on checkout mutation.
        concurrentStopP = h.rpc('stopHandoff', { threadId: 'thr_r16_main', toAif: false });
        await Promise.resolve();
      }
    };
    const r1602 = await h.rpc<any>('mergeToBase', { threadId: 'thr_r16_main', sourceBranch: 'feat/r16', baseBranch: 'main', push: false });
    eventsHook = null;
    if (concurrentStopP) await concurrentStopP;
    assert.equal(triggeredStop, true);
    assert.equal(r1602.ok, false, 'R16-02: stopHandoff during final history read must block mergeToBase');
    assert.equal(hostMergeCalls, 0);

    // Re-attach Handoff task for recovery tests
    await h.rpc('enableHandoff', { threadId: 'thr_r16_main', previous: null });
    forceTaskState(task.id, {
      status: 'blocked_external',
      paused: false,
      blockedReason: 'dirty_worktree: uncommitted changes',
      blockedFromStatus: 'implementing',
    });

    // R16-05: After initial check, late idle/completed/failed/cancelled events MUST NOT release a still-active child
    recStatus = 'active';
    recQueued = 0;
    recBg = 0;
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r16_05',
      projectId: 'proj_1',
      environmentId: mainEnvId,
      parentThreadId: 'thr_r16_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r16_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    const getsBeforeLate = recGetCount;
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r16_05', parentThreadId: 'thr_r16_main', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'stale idle',
    });
    await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
      outcome: 'completed',
      thread: makeThreadResponse({ id: 'thr_r16_05', parentThreadId: 'thr_r16_main', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'stale completed',
    } as any);
    await h.harness.behavior.emitThreadEvent('thread.failed', {
      thread: makeThreadResponse({ id: 'thr_r16_05', parentThreadId: 'thr_r16_main', status: 'error', runtime: threadRuntime('error') }),
      error: 'stale error',
    });
    assert.equal(recGetCount > getsBeforeLate, true, 'R16-05: late events must re-verify live child via threads.get');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external', 'R16-05: stale late events must NOT resume active child');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'R16-05: checkout must remain occupied while live child is active');
    // Now settle child cleanly (because stale failed was recorded above, settling idle must end in 'failed', NOT 'completed' — R16-07!)
    recStatus = 'idle';
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r16_05', parentThreadId: 'thr_r16_main', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done',
    });
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r16_05'`).get() as { state: string }).state, 'failed', 'R16-07: preserved failed outcome must not turn into completed on subsequent idle');
    assert.equal(findTaskById(task.id)?.status, 'blocked_external');

    // R16-06: Stale queued handoffRecoveryFix + stale cancelHandoffRecoveryFix (without fixId) must NOT cancel active Attempt #2
    const staleRev = readTaskRevision(db, findTaskById(task.id)!);
    // Attempt #1 start & cancel -> advances revision
    recStatus = 'active';
    h.harness.sdk.stub('threads.stop', async () => {
      recStatus = 'idle';
      return { status: 'idle', progress: 'complete' } as any;
    });
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r16_06_a1',
      projectId: 'proj_1',
      environmentId: mainEnvId,
      parentThreadId: 'thr_r16_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    const vA1 = await h.rpc<any>('handoffRecoveryFix', { threadId: 'thr_r16_main', taskId: task.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: staleRev });
    await h.rpc('cancelHandoffRecoveryFix', { threadId: 'thr_r16_main', taskId: task.id, revision: vA1.revision });
    // Attempt #2 holds threads.get while stale launch + stale cancel arrive with staleRev
    recStatus = 'active';
    let a2GetEntered!: () => void;
    const a2GetEnteredP = new Promise<void>(r => { a2GetEntered = r; });
    let releaseA2Get!: () => void;
    const a2GetGate = new Promise<void>(r => { releaseA2Get = r; });
    recGetHook = async (tid) => {
      if (tid === 'thr_r16_06_a2') {
        a2GetEntered();
        await a2GetGate;
      }
    };
    h.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({
      id: 'thr_r16_06_a2',
      projectId: 'proj_1',
      environmentId: mainEnvId,
      parentThreadId: 'thr_r16_main',
      providerId: 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    }));
    const revA2 = readTaskRevision(db, findTaskById(task.id)!);
    const a2P = h.rpc<any>('handoffRecoveryFix', { threadId: 'thr_r16_main', taskId: task.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: revA2 });
    await a2GetEnteredP;
    // Send stale launch + stale cancel with old revision (without fixId)
    await assert.rejects(
      () => h.rpc('handoffRecoveryFix', { threadId: 'thr_r16_main', taskId: task.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: staleRev }),
      /Состояние задачи изменилось/i,
    );
    await assert.rejects(
      () => h.rpc('cancelHandoffRecoveryFix', { threadId: 'thr_r16_main', taskId: task.id, revision: staleRev }),
      /Состояние задачи изменилось/i,
    );
    releaseA2Get();
    const vA2 = await a2P;
    recGetHook = null;
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r16_06_a2'`).get() as { state: string }).state, 'running', 'R16-06: Attempt #2 must remain running after stale queued launch + cancel');
    await h.rpc('cancelHandoffRecoveryFix', { threadId: 'thr_r16_main', taskId: task.id, revision: vA2.revision, fixId: vA2.recoveryFix.id });

    // R16-08: Early idle + transient 500 on threads.get keeps running, then subsequent handoffStatus retries threads.get and completes cleanly!
    recGetError = new Error('transient 500');
    h.harness.sdk.stub('threads.spawn', async () => {
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: makeThreadResponse({ id: 'thr_r16_08', parentThreadId: 'thr_r16_main', status: 'idle', runtime: threadRuntime('idle') }),
        lastAssistantText: 'Done',
      });
      return makeThreadResponse({ id: 'thr_r16_08', projectId: 'proj_1', environmentId: mainEnvId, parentThreadId: 'thr_r16_main', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_r16_main',
      taskId: task.id,
      fixKind: 'commit_dirty',
      targetPaths: ['src/a.ts'],
      revision: readTaskRevision(db, findTaskById(task.id)!),
    });
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r16_08'`).get() as { state: string }).state, 'running', 'R16-08: must remain running while live check fails with 500');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'R16-08: checkout stays occupied while unconfirmed');
    // Now child recovers as idle -> calling handoffStatus must retry live check and reconcile!
    recGetError = null;
    recStatus = 'idle';
    recQueued = 0;
    recBg = 0;
    const getsBeforeStatus = recGetCount;
    await h.rpc('handoffStatus', { threadId: 'thr_r16_main' });
    assert.equal(recGetCount > getsBeforeStatus, true, 'R16-08: handoffStatus must retry live threads.get for pending recovery outcome');
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_r16_08'`).get() as { state: string }).state, 'completed', 'R16-08: recovery must reconcile to completed once threads.get succeeds');
    assert.equal(findTaskById(task.id)?.status, 'implementing');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-17 regressions (Handoff): no-op KV write preserves concurrent FAIL #11, post-history checkout move & open question blocked, and two-parent 5001-event overflow protects evicted parent only', async () => {
  const wsA = await createTempWorkspace();
  const wsB = await createTempWorkspace();
  let hostMergeCalls = 0;
  const h = await createSettingsHarness({
    root: wsA.root,
    dirtyFiles: [{ path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r17_a', 'thr_r17_b'],
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: wsA.root,
      baseWorktreePath: wsA.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feat/r17',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    const { createHash } = await import('node:crypto');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    let envAPath = wsA.root;
    let questionsA: any[] = [];
    let eventsHookA: (() => Promise<void> | void) | null = null;

    h.harness.sdk.stub('threads.get', async (args: any) => {
      if (args.threadId === 'thr_r17_a') {
        return makeThreadResponse({ id: 'thr_r17_a', projectId: 'proj_1', environmentId: 'env_a', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      }
      if (args.threadId === 'thr_r17_b') {
        return makeThreadResponse({ id: 'thr_r17_b', projectId: 'proj_1', environmentId: 'env_b', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      }
      return makeThreadResponse({
        id: args.threadId,
        projectId: 'proj_1',
        environmentId: args.threadId.includes('_b') ? 'env_b' : 'env_a',
        parentThreadId: args.threadId.includes('_b') ? 'thr_r17_b' : 'thr_r17_a',
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async (args: any) => ({
      id: args.environmentId,
      projectId: 'proj_1',
      path: args.environmentId === 'env_b' ? wsB.root : envAPath,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.interactions.list', async (args: any) =>
      args.threadId === 'thr_r17_a' ? questionsA : [],
    );
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);

    await h.rpc('enableHandoff', { threadId: 'thr_r17_a', previous: null });
    await h.rpc('enableHandoff', { threadId: 'thr_r17_b', previous: null });
    h.setThreadEvents('thr_r17_a', [
      { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_a1' }, data: { requestId: 'req_a1', initiator: 'user', input: [{ type: 'text', text: 'R17 Task A', mentions: [] }] } },
      { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_a1' }, data: { clientRequestId: 'req_a1' } },
    ]);
    h.setThreadEvents('thr_r17_b', [
      { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_b1' }, data: { requestId: 'req_b1', initiator: 'user', input: [{ type: 'text', text: 'R17 Task B', mentions: [] }] } },
      { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_b1' }, data: { clientRequestId: 'req_b1' } },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r17_a' });
    await h.rpc('handoffStatus', { threadId: 'thr_r17_b' });
    const taskA = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R17 Task A%' LIMIT 1`).get() as { id: string };
    const taskB = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R17 Task B%' LIMIT 1`).get() as { id: string };
    assert.ok(taskA && taskB);

    // 1. R17-02 & R17-03 (Handoff): Direct concurrent KV write of FAIL #11 during final history read MUST NOT be overwritten, and checkout move/question during final history read blocks merge
    forceTaskState(taskA.id, { status: 'done', paused: false, branchName: 'feat/r17', planPath: '.ai-factory/plans/r17.md', plan: '# Plan\n- [x] Done\n', autoQueueCommitStatus: null });
    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_1', normalizeWorkspaceDir(wsA.root)])).digest('hex');
    const envHash = createHash('sha256').update(JSON.stringify(['host_1', wsA.root])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_r17_a:${checkoutHash}`;
    const envKey = `chat-checks:thr_r17_a:env_a:${envHash}`;
    const pass10 = {
      seq: 10,
      at: new Date().toISOString(),
      target: '.ai-factory/plans/r17.md',
      result: { schema_version: 1, gate: 'verify', status: 'pass', blocking: false, blockers: [], affected_files: ['.ai-factory/plans/r17.md'], suggested_next: { command: '/aif-commit', reason: 'ok' } },
    };
    const fail11 = {
      seq: 11,
      at: new Date().toISOString(),
      target: '.ai-factory/plans/r17.md',
      result: { schema_version: 1, gate: 'verify', status: 'fail', blocking: true, blockers: [{ id: 'b11', severity: 'error', summary: 'concurrent KV FAIL #11' }], affected_files: ['.ai-factory/plans/r17.md'], suggested_next: { command: '/aif-fix', reason: 'fix' } },
    };
    await h.bb.storage.kv.set(checkoutKey, [pass10]);
    await h.bb.storage.kv.set(envKey, [pass10]);
    h.harness.sdk.stub('threads.events.list', async () => {
      if (eventsHookA) await eventsHookA();
      return [];
    });
    let evCalls = 0;
    eventsHookA = async () => {
      evCalls += 1;
      if (evCalls === 2) {
        await h.bb.storage.kv.set(checkoutKey, [fail11]);
        await h.bb.storage.kv.set(envKey, [fail11]);
      }
    };
    const mR1702 = await h.rpc<any>('mergeToBase', { threadId: 'thr_r17_a', sourceBranch: 'feat/r17', baseBranch: 'main', push: false });
    eventsHookA = null;
    assert.equal(mR1702.ok, false, 'R17-02: concurrent KV FAIL #11 must survive and block Handoff mergeToBase');
    assert.equal(hostMergeCalls, 0);

    // R17-03: Checkout move & open question appearing during final history read block Handoff mergeToBase
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r17_a');
    await h.bb.storage.kv.set(checkoutKey, [pass10]);
    await h.bb.storage.kv.set(envKey, [pass10]);
    evCalls = 0;
    eventsHookA = async () => {
      evCalls += 1;
      if (evCalls === 2) envAPath = `${wsA.root}-moved`;
    };
    const mR1703Move = await h.rpc<any>('mergeToBase', { threadId: 'thr_r17_a', sourceBranch: 'feat/r17', baseBranch: 'main', push: false });
    eventsHookA = null;
    envAPath = wsA.root;
    assert.equal(mR1703Move.ok, false, 'R17-03: checkout move during final history read must block Handoff mergeToBase');
    evCalls = 0;
    eventsHookA = async () => {
      evCalls += 1;
      if (evCalls === 2) questionsA = [{ id: 'q_late' }];
    };
    const mR1703Q = await h.rpc<any>('mergeToBase', { threadId: 'thr_r17_a', sourceBranch: 'feat/r17', baseBranch: 'main', push: false });
    eventsHookA = null;
    questionsA = [];
    assert.equal(mR1703Q.ok, false, 'R17-03: open question during final history read must block Handoff mergeToBase');
    assert.equal(hostMergeCalls, 0);

    // 2. R17-04: Two concurrent parent recovery spawns with 5,001 early events -> evicted cancellation protects Parent A ONLY; Parent B completes normally!
    forceTaskState(taskA.id, { status: 'blocked_external', paused: false, blockedReason: 'dirty_worktree: a', blockedFromStatus: 'implementing' });
    forceTaskState(taskB.id, { status: 'blocked_external', paused: false, blockedReason: 'dirty_worktree: b', blockedFromStatus: 'implementing' });
    let spawnAEntered!: () => void;
    const spawnAEnteredP = new Promise<void>(r => { spawnAEntered = r; });
    let releaseSpawnA!: () => void;
    const spawnAGate = new Promise<void>(r => { releaseSpawnA = r; });
    let spawnBEntered!: () => void;
    const spawnBEnteredP = new Promise<void>(r => { spawnBEntered = r; });
    let releaseSpawnB!: () => void;
    const spawnBGate = new Promise<void>(r => { releaseSpawnB = r; });
    h.harness.sdk.stub('threads.spawn', async (args: any) => {
      if (args.parentThreadId === 'thr_r17_a') {
        spawnAEntered();
        await spawnAGate;
        return makeThreadResponse({ id: 'thr_rec_a', projectId: 'proj_1', environmentId: 'env_a', parentThreadId: 'thr_r17_a', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      }
      spawnBEntered();
      await spawnBGate;
      return makeThreadResponse({ id: 'thr_rec_b', projectId: 'proj_1', environmentId: 'env_b', parentThreadId: 'thr_r17_b', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    const fixAP = h.rpc('handoffRecoveryFix', { threadId: 'thr_r17_a', taskId: taskA.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: readTaskRevision(db, findTaskById(taskA.id)!) });
    const fixBP = h.rpc('handoffRecoveryFix', { threadId: 'thr_r17_b', taskId: taskB.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: readTaskRevision(db, findTaskById(taskB.id)!) });
    await Promise.all([spawnAEnteredP, spawnBEnteredP]);
    // Parent A gets early cancelled
    await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
      outcome: 'cancelled',
      thread: makeThreadResponse({ id: 'thr_rec_a', parentThreadId: 'thr_r17_a', status: 'idle', runtime: threadRuntime('idle') }),
      entry: { id: 'q_a' },
    } as any);
    // Parent B floods 5,010 cancelled + 10 idle events (>5,000 terminal events!) on unrelated children;
    // R17-04 + R18-08: per-parent isolation + 100k terminal cap / per-child Bloom filter ensures Parent A stays
    // cancelled AND Parent B's real recovery fix (thr_rec_b) completes cleanly!
    for (let i = 0; i < 5010; i++) {
      await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
        outcome: 'cancelled',
        thread: makeThreadResponse({ id: `thr_flood_b_${i}`, parentThreadId: 'thr_r17_b', status: 'idle', runtime: threadRuntime('idle') }),
        entry: { id: `q_b_${i}` },
      } as any);
    }
    for (let i = 0; i < 10; i++) {
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: makeThreadResponse({ id: `thr_flood_b_idle_${i}`, parentThreadId: 'thr_r17_b', status: 'idle', runtime: threadRuntime('idle') }),
        lastAssistantText: '',
      });
    }
    // Both thr_rec_a and thr_rec_b emit idle
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_rec_a', parentThreadId: 'thr_r17_a', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done A',
    });
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_rec_b', parentThreadId: 'thr_r17_b', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done B',
    });
    releaseSpawnA();
    releaseSpawnB();
    await Promise.all([fixAP, fixBP]);
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_rec_a'`).get() as { state: string }).state, 'cancelled', 'R17-04: evicted cancellation must protect Parent A');
    assert.equal(findTaskById(taskA.id)?.status, 'blocked_external', 'R17-04: Parent A must stay blocked_external');
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_rec_b'`).get() as { state: string }).state, 'completed', 'R17-04: Parent B must NOT be falsely cancelled by Parent A eviction');
    assert.equal(findTaskById(taskB.id)?.status, 'implementing', 'R17-04: Parent B must resume to implementing');
  } finally {
    await h.cleanup();
    await wsA.cleanup();
    await wsB.cleanup();
  }
});

test('round-18 regressions (Handoff): R18-01 active->idle during final events, R18-02 delayed kv.list & interactions tail, R18-03 non-noop persist preserves checkoutKey FAIL, R18-04 identical FAIL, R18-05 kv.list error, R18-06 FIX_PLAN.md isolation, R18-07 concurrent PASS #11', async () => {
  const ws = await createTempWorkspace();
  let hostMergeCalls = 0;
  const h = await createSettingsHarness({
    root: ws.root,
    extraThreads: ['thr_r18_h'],
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: ws.root,
      baseWorktreePath: ws.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feature/r18-h',
        baseBranch: 'main',
        mergeCommitSha: 'def5678',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    const { createHash } = await import('node:crypto');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    const planPath = '.ai-factory/plans/demo.md';

    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
      id: 'thr_r18_h',
      projectId: 'proj_1',
      environmentId: 'env_r18',
      providerId: 'codex',
      status: 'idle',
      runtime: threadRuntime('idle'),
    }));
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_r18',
      projectId: 'proj_1',
      path: ws.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);

    await h.rpc('enableHandoff', { threadId: 'thr_r18_h', previous: null });
    h.setThreadEvents('thr_r18_h', [
      { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_r18' }, data: { requestId: 'req_r18', initiator: 'user', input: [{ type: 'text', text: 'R18 Handoff Task', mentions: [] }] } },
      { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_r18' }, data: { clientRequestId: 'req_r18' } },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r18_h' });
    const taskRow = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R18 Handoff Task%' LIMIT 1`).get() as { id: string };
    assert.ok(taskRow);
    forceTaskState(taskRow.id, {
      status: 'done',
      paused: false,
      branchName: 'feature/r18-h',
      planPath,
      plan: '# Plan\n- [x] Done\n',
      autoQueueCommitStatus: null,
    });

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_1', normalizeWorkspaceDir(ws.root)])).digest('hex');
    const envHash = createHash('sha256').update(JSON.stringify(['host_1', ws.root])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_r18_h:${checkoutHash}`;
    const envKey = `chat-checks:thr_r18_h:env_r18:${envHash}`;
    const mkGate = (gate: 'verify' | 'review', status: 'pass' | 'fail', files = [planPath], summary = 'fail') => ({
      schema_version: 1 as const,
      gate,
      status,
      blocking: status === 'fail',
      blockers: status === 'fail' ? [{ id: `bh_${gate}_${summary}`, severity: 'error' as const, summary }] : [],
      affected_files: files,
      suggested_next: { command: status === 'fail' ? '/aif-fix' : '/aif-commit', reason: summary },
    });
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });

    const resetHandoff = async () => {
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r18_h');
      await h.bb.storage.kv.delete(checkoutKey);
      await h.bb.storage.kv.delete(envKey);
      h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
        id: 'thr_r18_h',
        projectId: 'proj_1',
        environmentId: 'env_r18',
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }));
      h.harness.sdk.stub('environments.get', async () => ({
        id: 'env_r18',
        projectId: 'proj_1',
        path: ws.root,
        hostId: 'host_1',
        status: 'ready',
        lifecycle: { phase: 'active' },
      }) as any);
      h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
      h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
      h.harness.sdk.stub('threads.events.list', async () => [] as any);
    };

    // R18-01 (Handoff): thread.active -> thread.idle during final readThreadCheckEvents blocks merge
    await resetHandoff();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    let hEvReads = 0;
    h.harness.sdk.stub('threads.events.list', async () => {
      hEvReads += 1;
      if (hEvReads === 2) {
        await h.harness.behavior.emitThreadEvent('thread.active', {
          thread: makeThreadResponse({ id: 'thr_r18_h', projectId: 'proj_1', environmentId: 'env_r18', status: 'active', runtime: threadRuntime('active') }),
        });
        await h.harness.behavior.emitThreadEvent('thread.idle', {
          thread: makeThreadResponse({ id: 'thr_r18_h', projectId: 'proj_1', environmentId: 'env_r18', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: '',
        });
      }
      return [] as any;
    });
    const mH1 = await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false }) as any;
    assert.equal(mH1.ok, false, 'R18-01 (Handoff): active->idle during final events.list must block merge');
    assert.equal(hostMergeCalls, 0);

    // R18-02 (Handoff): delayed kv.list with open question mutation blocks merge
    await resetHandoff();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    let openQs: any[] = [];
    h.harness.sdk.stub('threads.interactions.list', async () => openQs);
    const origKvList = h.bb.storage.kv.list.bind(h.bb.storage.kv);
    let hKvLists = 0;
    (h.bb.storage.kv as any).list = async (prefix: string) => {
      hKvLists += 1;
      const res = await origKvList(prefix);
      if (hKvLists >= 4) {
        await new Promise(resolve => setImmediate(resolve));
        openQs = [{ id: 'q_late' }];
      }
      return res;
    };
    const mH2 = await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false }) as any;
    (h.bb.storage.kv as any).list = origKvList;
    assert.equal(mH2.ok, false, 'R18-02 (Handoff): open question appearing during final kv.list must block merge');
    assert.equal(hostMergeCalls, 0);

    // R18-03 (Handoff): non-noop persist (review PASS #9 + verify PASS #10) must NOT clobber concurrent checkoutKey FAIL #11
    await resetHandoff();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    h.harness.sdk.stub('threads.events.list', async () => [mkEvent(9, mkGate('review', 'pass'))] as any);
    const origKvGet = h.bb.storage.kv.get.bind(h.bb.storage.kv);
    let injectedHR1803 = false;
    (h.bb.storage.kv as any).get = async (key: string) => {
      const val = await origKvGet(key);
      if (!injectedHR1803 && key === checkoutKey) {
        injectedHR1803 = true;
        await h.bb.storage.kv.set(checkoutKey, [{ seq: 11, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'fail', [planPath], 'h-r18-03') }]);
      }
      return val;
    };
    const mH3 = await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false }) as any;
    (h.bb.storage.kv as any).get = origKvGet;
    assert.equal(injectedHR1803, true);
    assert.equal(mH3.ok, false, 'R18-03 (Handoff): concurrent checkoutKey FAIL #11 must survive non-noop persist');
    assert.equal(hostMergeCalls, 0);

    // R18-04 + R18-05 (Handoff): identical FAIL + transient kv.list error persists into SQLite across 605 neutral events
    await resetHandoff();
    const identicalHFail = mkGate('verify', 'fail', [planPath], 'h-identical');
    h.harness.sdk.stub('threads.events.list', async () => [
      mkEvent(9, identicalHFail),
      mkEvent(10, mkGate('verify', 'pass')),
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-verify "@${planPath}"` }] } },
    ] as any);
    let hOutCalledForR1805 = false;
    h.harness.sdk.stub('threads.output', async () => {
      hOutCalledForR1805 = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(identicalHFail)}\n\`\`\`` } as any;
    });
    let hFailKvListOnce = true;
    (h.bb.storage.kv as any).list = async (prefix: string) => {
      if (hOutCalledForR1805 && hFailKvListOnce && prefix.startsWith('chat-checks:')) {
        hFailKvListOnce = false;
        throw new Error('transient kv.list failure after threads.output FAIL');
      }
      return origKvList(prefix);
    };
    const mH4First = await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false }) as any;
    (h.bb.storage.kv as any).list = origKvList;
    assert.equal(mH4First.ok, false);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Обычный текст.' }) as any);
    h.harness.sdk.stub('threads.events.list', async () => Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })) as any);
    const mH4Second = await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false }) as any;
    assert.equal(mH4Second.ok, false, 'R18-04/R18-05 (Handoff): identical FAIL must persist in SQLite across 605 neutral events');
    assert.equal(hostMergeCalls, 0);

    // R18-06 (Handoff): .ai-factory/FIX_PLAN.md FAIL must NOT poison demo.md
    await resetHandoff();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    h.harness.sdk.stub('threads.output', async () => ({ output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('verify', 'fail', ['.ai-factory/FIX_PLAN.md'], 'fix-plan-fail'))}\n\`\`\`` }) as any);
    await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false });
    const hRow6 = db.prepare(`SELECT seq, record_json FROM aif_chat_check_history WHERE thread_id = 'thr_r18_h' AND target_key = ?`).get(planPath) as { seq: number; record_json: string };
    assert.equal(hRow6.seq, 10, 'R18-06 (Handoff): FIX_PLAN.md FAIL must NOT poison demo.md');
    assert.equal(JSON.parse(hRow6.record_json).result.status, 'pass');

    // R18-07 (Handoff): concurrent real PASS #11 during observed FAIL persistence must NOT be overtaken by 11.5
    await resetHandoff();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    let hOutSeen = false;
    h.harness.sdk.stub('threads.output', async () => {
      hOutSeen = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('verify', 'fail', [planPath], 'h-stale-fail'))}\n\`\`\`` } as any;
    });
    h.harness.sdk.stub('threads.events.list', async () => (hOutSeen ? [mkEvent(11, mkGate('verify', 'pass'))] : []) as any);
    const mH7First = await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false }) as any;
    assert.equal(mH7First.ok, false);
    const hRow7 = db.prepare(`SELECT seq, record_json FROM aif_chat_check_history WHERE thread_id = 'thr_r18_h' AND target_key = ?`).get(planPath) as { seq: number; record_json: string };
    assert.equal(hRow7.seq, 11, 'R18-07 (Handoff): concurrent PASS #11 must stay at seq 11 (never 11.5)');
    assert.equal(JSON.parse(hRow7.record_json).result.status, 'pass');
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
    const mH7Pass11 = await h.rpc('mergeToBase', { threadId: 'thr_r18_h', sourceBranch: 'feature/r18-h', baseBranch: 'main', push: false }) as any;
    assert.equal(mH7Pass11.ok, true, 'R18-07 (Handoff): retry with PASS #11 must succeed without requiring PASS #12');
    assert.equal(hostMergeCalls, 1);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('round-19 regressions (Handoff): R19-01 final environments.get mutations, R19-02 505-thread epoch protection, R19-03 SQLite error preserves parsed FAIL #11, WARN-1 plan_path change, and R19-06 60000+ unrelated cancellations exact SQLite spill with zero false positives', async () => {
  const wsA = await createTempWorkspace();
  const wsB = await createTempWorkspace();
  let hostMergeCalls = 0;
  const h = await createSettingsHarness({
    root: wsA.root,
    dirtyFiles: [{ path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r19_a', 'thr_r19_b'],
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: wsA.root,
      baseWorktreePath: wsA.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feature/r19-h',
        baseBranch: 'main',
        mergeCommitSha: 'def5678',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    const { createHash } = await import('node:crypto');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    const planPath = '.ai-factory/plans/demo.md';

    h.harness.sdk.stub('threads.get', async (args: any) => {
      if (args.threadId === 'thr_r19_a') {
        return makeThreadResponse({ id: 'thr_r19_a', projectId: 'proj_1', environmentId: 'env_r19_a', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      }
      if (args.threadId === 'thr_r19_b') {
        return makeThreadResponse({ id: 'thr_r19_b', projectId: 'proj_1', environmentId: 'env_r19_b', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      }
      return makeThreadResponse({
        id: args.threadId,
        projectId: 'proj_1',
        environmentId: args.threadId.includes('_b') ? 'env_r19_b' : 'env_r19_a',
        parentThreadId: args.threadId.includes('_b') ? 'thr_r19_b' : 'thr_r19_a',
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });
    h.harness.sdk.stub('environments.get', async (args: any) => ({
      id: args.environmentId,
      projectId: 'proj_1',
      path: args.environmentId === 'env_r19_b' ? wsB.root : wsA.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);

    await h.rpc('enableHandoff', { threadId: 'thr_r19_a', previous: null });
    await h.rpc('enableHandoff', { threadId: 'thr_r19_b', previous: null });
    h.setThreadEvents('thr_r19_a', [
      { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_a1' }, data: { requestId: 'req_a1', initiator: 'user', input: [{ type: 'text', text: 'R19 Task A', mentions: [] }] } },
      { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_a1' }, data: { clientRequestId: 'req_a1' } },
    ]);
    h.setThreadEvents('thr_r19_b', [
      { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_b1' }, data: { requestId: 'req_b1', initiator: 'user', input: [{ type: 'text', text: 'R19 Task B', mentions: [] }] } },
      { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_b1' }, data: { clientRequestId: 'req_b1' } },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r19_a' });
    await h.rpc('handoffStatus', { threadId: 'thr_r19_b' });
    const taskA = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R19 Task A%' LIMIT 1`).get() as { id: string };
    const taskB = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R19 Task B%' LIMIT 1`).get() as { id: string };
    assert.ok(taskA && taskB);

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_1', normalizeWorkspaceDir(wsA.root)])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_r19_a:${checkoutHash}`;
    const mkGate = (status: 'pass' | 'fail', files = [planPath], summary = 'fail') => ({
      schema_version: 1 as const,
      gate: 'verify' as const,
      status,
      blocking: status === 'fail',
      blockers: status === 'fail' ? [{ id: `bh19_${summary}`, severity: 'error' as const, summary }] : [],
      affected_files: files,
      suggested_next: { command: status === 'fail' ? '/aif-fix' : '/aif-commit', reason: summary },
    });
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });

    // 1. R19-01 (Handoff): new FAIL #11 event & queuedMessageCount injected during final environments.get blocks merge
    forceTaskState(taskA.id, { status: 'done', paused: false, branchName: 'feature/r19-h', planPath, plan: '# Plan\n- [x] Done\n', autoQueueCommitStatus: null });
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
    let hEvents: any[] = [];
    let hEnvCalls = 0;
    h.harness.sdk.stub('threads.events.list', async () => hEvents as any);
    h.harness.sdk.stub('environments.get', async (args: any) => {
      hEnvCalls += 1;
      if (args.environmentId === 'env_r19_a' && hEnvCalls === 5) {
        hEvents = [mkEvent(11, mkGate('fail', [planPath], 'h-late-event'))];
      }
      return {
        id: args.environmentId,
        projectId: 'proj_1',
        path: args.environmentId === 'env_r19_b' ? wsB.root : wsA.root,
        hostId: 'host_1',
        status: 'ready',
        lifecycle: { phase: 'active' },
      } as any;
    });
    const mH1 = await h.rpc<any>('mergeToBase', { threadId: 'thr_r19_a', sourceBranch: 'feature/r19-h', baseBranch: 'main', push: false });
    assert.equal(mH1.ok, false, 'R19-01 (Handoff): FAIL #11 injected during final environments.get must block merge');
    assert.equal(hostMergeCalls, 0);

    // 2. R19-02 (Handoff): 505 other-thread events after active->idle must NOT evict active merge epoch
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r19_a');
    hEvents = [];
    hEnvCalls = 0;
    h.harness.sdk.stub('environments.get', async (args: any) => ({
      id: args.environmentId,
      projectId: 'proj_1',
      path: args.environmentId === 'env_r19_b' ? wsB.root : wsA.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    let hEvReads2 = 0;
    h.harness.sdk.stub('threads.events.list', async () => {
      hEvReads2 += 1;
      if (hEvReads2 === 2) {
        await h.harness.behavior.emitThreadEvent('thread.active', {
          thread: makeThreadResponse({ id: 'thr_r19_a', projectId: 'proj_1', environmentId: 'env_r19_a', status: 'active', runtime: threadRuntime('active') }),
        });
        await h.harness.behavior.emitThreadEvent('thread.idle', {
          thread: makeThreadResponse({ id: 'thr_r19_a', projectId: 'proj_1', environmentId: 'env_r19_a', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: '',
        });
        for (let i = 0; i < 505; i++) {
          await h.harness.behavior.emitThreadEvent('thread.active', {
            thread: makeThreadResponse({ id: `thr_h_other_${i}`, projectId: 'proj_1', environmentId: 'env_r19_a', status: 'active', runtime: threadRuntime('active') }),
          });
        }
      }
      return [] as any;
    });
    const mH2 = await h.rpc<any>('mergeToBase', { threadId: 'thr_r19_a', sourceBranch: 'feature/r19-h', baseBranch: 'main', push: false });
    assert.equal(mH2.ok, false, 'R19-02 (Handoff): 505 other-thread events must NOT evict merge epoch');
    assert.equal(hostMergeCalls, 0);

    // 3. WARN-1 (Handoff): Direct DB plan_path mutation during final tail must be rejected synchronously
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r19_a');
    let hEvReadsWarn = 0;
    h.harness.sdk.stub('threads.events.list', async () => {
      hEvReadsWarn += 1;
      if (hEvReadsWarn === 4) {
        db.prepare(`UPDATE tasks SET plan_path = '.ai-factory/plans/mutated.md' WHERE id = ?`).run(taskA.id);
      }
      return [] as any;
    });
    const mHWarn = await h.rpc<any>('mergeToBase', { threadId: 'thr_r19_a', sourceBranch: 'feature/r19-h', baseBranch: 'main', push: false });
    assert.equal(mHWarn.ok, false, 'WARN-1 (Handoff): mutated tasks.plan_path must block merge at sync barrier');
    assert.equal(hostMergeCalls, 0);
    db.prepare(`UPDATE tasks SET plan_path = ? WHERE id = ?`).run(planPath, taskA.id);

    // 4. R19-06: 6,500 unrelated cancelled children on Parent B triggers exact SQLite chunk spill (>5,000)
    // with ZERO false positives on thr_rec_b and ZERO leftover rows in aifh_recovery_early_outcomes after cleanup!
    forceTaskState(taskA.id, { status: 'blocked_external', paused: false, blockedReason: 'dirty_worktree: a', blockedFromStatus: 'implementing', branchName: 'feat/r19a', planPath, plan: '# Plan\n- [ ] Task\n', autoQueueCommitStatus: null });
    forceTaskState(taskB.id, { status: 'blocked_external', paused: false, blockedReason: 'dirty_worktree: b', blockedFromStatus: 'implementing', branchName: 'feat/r19b', planPath, plan: '# Plan\n- [ ] Task\n', autoQueueCommitStatus: null });
    let releaseSpawnA!: () => void;
    let releaseSpawnB!: () => void;
    const spawnAGate = new Promise<void>(resolve => { releaseSpawnA = resolve; });
    const spawnBGate = new Promise<void>(resolve => { releaseSpawnB = resolve; });
    let markAEntered!: () => void;
    let markBEntered!: () => void;
    const spawnAEnteredP = new Promise<void>(resolve => { markAEntered = resolve; });
    const spawnBEnteredP = new Promise<void>(resolve => { markBEntered = resolve; });
    h.harness.sdk.stub('threads.spawn', async (args: any) => {
      if (args.parentThreadId === 'thr_r19_a') {
        markAEntered();
        await spawnAGate;
        return makeThreadResponse({ id: 'thr_rec_r19_a', projectId: 'proj_1', environmentId: 'env_r19_a', parentThreadId: 'thr_r19_a', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      }
      markBEntered();
      await spawnBGate;
      return makeThreadResponse({ id: 'thr_rec_r19_b', projectId: 'proj_1', environmentId: 'env_r19_b', parentThreadId: 'thr_r19_b', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    const fixAP = h.rpc('handoffRecoveryFix', { threadId: 'thr_r19_a', taskId: taskA.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: readTaskRevision(db, findTaskById(taskA.id)!) });
    const fixBP = h.rpc('handoffRecoveryFix', { threadId: 'thr_r19_b', taskId: taskB.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: readTaskRevision(db, findTaskById(taskB.id)!) });
    await Promise.all([spawnAEnteredP, spawnBEnteredP]);
    await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
      outcome: 'cancelled',
      thread: makeThreadResponse({ id: 'thr_rec_r19_a', parentThreadId: 'thr_r19_a', status: 'idle', runtime: threadRuntime('idle') }),
      entry: { id: 'q_r19_a' },
    } as any);
    // Flood 6,500 unrelated cancelled children on Parent B (exceeds 5,000 spill threshold -> exact SQLite spill!)
    for (let i = 0; i < 6500; i++) {
      await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
        outcome: 'cancelled',
        thread: makeThreadResponse({ id: `thr_r19_flood_b_${i}`, parentThreadId: 'thr_r19_b', status: 'idle', runtime: threadRuntime('idle') }),
        entry: { id: `q_r19_b_${i}` },
      } as any);
    }
    const spilledNow = db.prepare(`SELECT COUNT(*) AS cnt FROM aifh_recovery_early_outcomes`).get() as { cnt: number };
    assert.ok(spilledNow.cnt > 0, 'R19-06: 6,500 events must trigger exact SQLite spill (>5,000)');
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_rec_r19_a', parentThreadId: 'thr_r19_a', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done A',
    });
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_rec_r19_b', parentThreadId: 'thr_r19_b', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done B',
    });
    releaseSpawnA();
    releaseSpawnB();
    await Promise.all([fixAP, fixBP]);
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_rec_r19_a'`).get() as { state: string }).state, 'cancelled', 'R19-06: Parent A must stay cancelled');
    assert.equal(findTaskById(taskA.id)?.status, 'blocked_external');
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_rec_r19_b'`).get() as { state: string }).state, 'completed', 'R19-06: Parent B must NOT suffer false cancellation after 6,500 unrelated cancellations');
    assert.equal(findTaskById(taskB.id)?.status, 'implementing');
    const leftoverSpill = db.prepare(`SELECT COUNT(*) AS cnt FROM aifh_recovery_early_outcomes`).get() as { cnt: number };
    assert.equal(leftoverSpill.cnt, 0, 'R19-06: spilled early outcomes must be cleaned up when spawn completes');
    // Pause taskB before cleanup so no background implementer heartbeat timer fires after unbindDb().
    forceTaskState(taskB.id, { status: 'done', paused: true });
    await h.rpc('stopHandoff', { threadId: 'thr_r19_b' }).catch(() => undefined);
  } finally {
    await h.cleanup();
    await wsA.cleanup();
    await wsB.cleanup();
  }
});

test('round-20 regressions (Handoff): R20-01 turn.failed payload.threadId, R20-02 busy+FAIL persistence, R20-03 idle FAIL without snapshot.candidates, and R20-07 spill DELETE error preserves cancellation & retries cleanup', async () => {
  const ws = await createTempWorkspace();
  let hostMergeCalls = 0;
  const h = await createSettingsHarness({
    root: ws.root,
    dirtyFiles: [{ path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
    extraThreads: ['thr_r20_h'],
    onInspectMergeTargets: async () => ({
      ok: true,
      rootTop: ws.root,
      baseWorktreePath: ws.root,
      sourceSha: 'abc1234',
      baseSha: 'def4567',
      aheadOfBase: 1,
      error: null,
    }),
    onMergeToBase: async () => {
      hostMergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feature/r20-h',
        baseBranch: 'main',
        mergeCommitSha: 'def5678',
        pushError: null,
        error: null,
      };
    },
  });
  try {
    const db = h.bb.storage.database();
    const { createHash } = await import('node:crypto');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    const planPath = '.ai-factory/plans/demo.md';

    h.harness.sdk.stub('threads.get', async (args: any) => makeThreadResponse({
      id: args.threadId,
      projectId: 'proj_1',
      environmentId: 'env_r20',
      parentThreadId: args.threadId === 'thr_r20_h' ? null : 'thr_r20_h',
      providerId: 'codex',
      status: 'idle',
      runtime: threadRuntime('idle'),
    }));
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_r20',
      projectId: 'proj_1',
      path: ws.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);

    await h.rpc('enableHandoff', { threadId: 'thr_r20_h', previous: null });
    h.setThreadEvents('thr_r20_h', [
      { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_20' }, data: { requestId: 'req_20', initiator: 'user', input: [{ type: 'text', text: 'R20 Handoff Task', mentions: [] }] } },
      { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_20' }, data: { clientRequestId: 'req_20' } },
    ]);
    await h.rpc('handoffStatus', { threadId: 'thr_r20_h' });
    const taskRow = db.prepare(`SELECT id FROM tasks WHERE title LIKE '%R20 Handoff Task%' LIMIT 1`).get() as { id: string };
    assert.ok(taskRow);
    forceTaskState(taskRow.id, { status: 'done', paused: false, branchName: 'feature/r20-h', planPath, plan: '# Plan\n- [x] Done\n', autoQueueCommitStatus: null });

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_1', normalizeWorkspaceDir(ws.root)])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_r20_h:${checkoutHash}`;
    const mkGate = (status: 'pass' | 'fail', summary = 'fail') => ({
      schema_version: 1 as const,
      gate: 'verify' as const,
      status,
      blocking: status === 'fail',
      blockers: status === 'fail' ? [{ id: `bh20_${summary}`, severity: 'error' as const, summary }] : [],
      affected_files: [planPath],
      suggested_next: { command: status === 'fail' ? '/aif-fix' : '/aif-commit', reason: summary },
    });
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });

    // 1. R20-01 (Handoff): standalone turn.failed ({ threadId }) during final tail environments.get blocks merge
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
    h.harness.sdk.stub('threads.events.list', async () => [] as any);
    let hEnv1 = 0;
    let firedTurnFailedH = false;
    h.harness.sdk.stub('environments.get', async () => {
      hEnv1 += 1;
      if (hEnv1 === 7) {
        firedTurnFailedH = true;
        await h.harness.behavior.emitThreadEvent('turn.failed', {
          threadId: 'thr_r20_h',
          requestId: 'req_h20',
          turnId: 'turn_h20',
          error: { message: 'boom', code: 'unknown' },
        } as any);
      }
      return { id: 'env_r20', projectId: 'proj_1', path: ws.root, hostId: 'host_1', status: 'ready', lifecycle: { phase: 'active' } } as any;
    });
    const mH1 = await h.rpc<any>('mergeToBase', { threadId: 'thr_r20_h', sourceBranch: 'feature/r20-h', baseBranch: 'main', push: false });
    assert.equal(firedTurnFailedH, true, 'R20-01 (Handoff): final environments.get hook must fire');
    assert.equal(mH1.ok, false, 'R20-01 (Handoff): standalone turn.failed (payload.threadId) must block merge');
    assert.equal(hostMergeCalls, 0);

    // 2. R20-03 (Handoff): thread.idle persists FAIL #11 for task.planPath even when snapshot.candidates is empty
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r20_h');
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_r20',
      projectId: 'proj_1',
      path: ws.root,
      hostId: 'host_1',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    const fail11Text = `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('fail', 'r20-03-idle-fail'))}\n\`\`\``;
    h.harness.sdk.stub('threads.events.list', async () => [mkEvent(11, mkGate('fail', 'r20-03-idle-fail'))] as any);
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r20_h', projectId: 'proj_1', environmentId: 'env_r20', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: fail11Text,
    });
    // Now push 605 neutral events so #11 is evicted from the 600-event window
    h.harness.sdk.stub('threads.events.list', async () => Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })) as any);
    const mH3 = await h.rpc<any>('mergeToBase', { threadId: 'thr_r20_h', sourceBranch: 'feature/r20-h', baseBranch: 'main', push: false });
    assert.equal(mH3.ok, false, 'R20-03 (Handoff): thread.idle FAIL for task.planPath must survive 605 neutral events even without snapshot.candidates');
    assert.equal(hostMergeCalls, 0);

    // 3. R20-07: SQLite DELETE trigger failure on aifh_recovery_early_outcomes must STILL preserve thr_rec_r20 cancellation AND clean up once trigger clears
    forceTaskState(taskRow.id, { status: 'blocked_external', paused: false, blockedReason: 'dirty_worktree: x', blockedFromStatus: 'implementing', branchName: 'feat/r20', planPath, plan: '# Plan\n- [ ] Task\n', autoQueueCommitStatus: null });
    let markSpawnEntered!: () => void;
    let releaseSpawn!: () => void;
    const spawnEnteredP = new Promise<void>(r => { markSpawnEntered = r; });
    const spawnGate = new Promise<void>(r => { releaseSpawn = r; });
    h.harness.sdk.stub('threads.spawn', async () => {
      markSpawnEntered();
      await spawnGate;
      return makeThreadResponse({ id: 'thr_rec_r20', projectId: 'proj_1', environmentId: 'env_r20', parentThreadId: 'thr_r20_h', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    const fixP = h.rpc('handoffRecoveryFix', { threadId: 'thr_r20_h', taskId: taskRow.id, fixKind: 'commit_dirty', targetPaths: ['src/a.ts'], revision: readTaskRevision(db, findTaskById(taskRow.id)!) });
    await spawnEnteredP;
    // Cancel thr_rec_r20 FIRST, then flood 6,500 unrelated cancellations so thr_rec_r20 spills into SQLite (>5,000)!
    await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
      outcome: 'cancelled',
      thread: makeThreadResponse({ id: 'thr_rec_r20', parentThreadId: 'thr_r20_h', status: 'idle', runtime: threadRuntime('idle') }),
      entry: { id: 'q_rec_r20' },
    } as any);
    for (let i = 0; i < 6500; i++) {
      await h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
        outcome: 'cancelled',
        thread: makeThreadResponse({ id: `thr_r20_flood_${i}`, parentThreadId: 'thr_r20_h', status: 'idle', runtime: threadRuntime('idle') }),
        entry: { id: `q_f20_${i}` },
      } as any);
    }
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_rec_r20', parentThreadId: 'thr_r20_h', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Done',
    });
    // Block DELETE on aifh_recovery_early_outcomes right before spawn returns
    db.exec(`
      CREATE TRIGGER block_r20_spill_delete BEFORE DELETE ON aifh_recovery_early_outcomes
      BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;
    `);
    releaseSpawn();
    await fixP;
    assert.equal((db.prepare(`SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = 'thr_rec_r20'`).get() as { state: string }).state, 'cancelled', 'R20-07: DELETE error must NOT lose spilled cancellation');
    assert.equal(findTaskById(taskRow.id)?.status, 'blocked_external', 'R20-07: task must remain blocked_external');
    // Drop trigger and trigger opportunistic cleanup via handoffStatus -> 0 temporary rows left!
    db.exec('DROP TRIGGER IF EXISTS block_r20_spill_delete');
    await h.rpc('handoffStatus', { threadId: 'thr_r20_h' });
    const remaining = db.prepare(`SELECT COUNT(*) AS cnt FROM aifh_recovery_early_outcomes`).get() as { cnt: number };
    assert.equal(remaining.cnt, 0, 'R20-07: deferred spill cleanup must delete all temporary rows once SQLite recovers');

    // 4. R21-05 (Handoff): Transient events.list error during thread.idle must NOT guess attribution for foreign FAIL with server.ts
    forceTaskState(taskRow.id, { status: 'done', paused: false, branchName: 'feature/r20-h', planPath, plan: '# Plan\n- [x] Done\n', autoQueueCommitStatus: null });
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r20_h');
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
    h.harness.sdk.stub('threads.events.list', async () => {
      throw new Error('transient events.list failure during idle');
    });
    const foreignFailText = `\`\`\`aif-gate-result\n${JSON.stringify({
      schema_version: 1,
      gate: 'verify',
      status: 'fail',
      blocking: true,
      blockers: [{ id: 'b21_foreign', severity: 'error', summary: 'foreign another.md fail' }],
      affected_files: ['server.ts'],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    })}\n\`\`\``;
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_r20_h', projectId: 'proj_1', environmentId: 'env_r20', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: foreignFailText,
    });
    const r21SqlRow = db.prepare(`SELECT record_json FROM aif_chat_check_history WHERE thread_id = 'thr_r20_h' AND target_key = ?`).get(planPath);
    assert.equal(r21SqlRow, undefined, 'R21-05 (Handoff): unavailable events.list during thread.idle must NOT persist unattributed FAIL for demo.md');

    // 5. R22-01 (Handoff): pre-existing queuedMessageCount > 0 must STILL persist FAIL #12 before returning thread_busy
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r20_h');
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
    const r22Fail12 = {
      schema_version: 1 as const,
      gate: 'review' as const,
      status: 'fail' as const,
      blocking: true,
      blockers: [{ id: 'b22_q', severity: 'error' as const, summary: 'pre-existing queue fail' }],
      affected_files: ['server.ts'],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    };
    let r22Queued = 1;
    let r22Events: any[] = [
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review +check' }] } },
      { seq: 12, createdAt: Date.now(), type: 'item/completed', data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(r22Fail12)}\n\`\`\`` } } },
    ];
    h.harness.sdk.stub('threads.get', async () =>
      makeThreadResponse({
        id: 'thr_r20_h',
        projectId: 'proj_1',
        environmentId: 'env_r20',
        status: 'idle',
        queuedMessageCount: r22Queued,
        activeBackgroundAgentCount: 0,
        runtime: threadRuntime('idle'),
      }),
    );
    h.harness.sdk.stub('threads.events.list', async (args: any) => {
      const sortedDesc = [...r22Events].sort((a, b) => b.seq - a.seq);
      const before = args?.beforeSeq ? Number(args.beforeSeq) : Infinity;
      return sortedDesc.filter(r => r.seq < before).slice(0, Number(args?.limit ?? 100)) as any;
    });
    h.harness.sdk.stub('threads.output', async () => ({ output: 'ready' }) as any);
    const mR22Busy = await h.rpc<any>('mergeToBase', { threadId: 'thr_r20_h', sourceBranch: 'feature/r20-h', baseBranch: 'main', push: false });
    assert.equal(mR22Busy.ok, false, 'R22-01 (Handoff): pre-existing queue rejects as thread_busy');
    r22Queued = 0;
    r22Events = Array.from({ length: 605 }, (_, i) => ({
      seq: 100 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    }));
    const mR22After = await h.rpc<any>('mergeToBase', { threadId: 'thr_r20_h', sourceBranch: 'feature/r20-h', baseBranch: 'main', push: false });
    assert.equal(mR22After.ok, false, 'R22-01 (Handoff): FAIL #12 persisted before pre-existing queue early exit must survive 605 neutral events');
    assert.equal(hostMergeCalls, 0);

    // 6. R22-05 (Handoff): simulated Linux server with macOS case-aliased directory switch still catches FAIL #15
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_r20_h');
      await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
      h.harness.sdk.stub('hosts.get', async () => ({
        id: 'host_1',
        os: { family: 'macos', id: null, idLike: [], name: 'macOS', version: null },
      }) as any);
      const upperRoot = ws.root.replace(/^\/private/, '').replace(/\/([^/]+)$/, (_, tail: string) => `/${tail.toUpperCase()}`);
      r22Events = [
        {
          seq: 13,
          createdAt: Date.now(),
          type: 'client/turn/requested',
          data: {
            initiator: 'system',
            systemMessageKind: 'environment-directory-updated',
            systemMessageSubject: { kind: 'directory', path: upperRoot },
            input: [{ type: 'text', text: 'Directory updated' }],
          },
        },
        { seq: 14, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review +check' }] } },
        { seq: 15, createdAt: Date.now(), type: 'item/completed', data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(r22Fail12)}\n\`\`\`` } } },
      ];
      const mR22Mac = await h.rpc<any>('mergeToBase', { threadId: 'thr_r20_h', sourceBranch: 'feature/r20-h', baseBranch: 'main', push: false });
      assert.equal(mR22Mac.ok, false, 'R22-05 (Handoff): Linux server with macOS host.os must block FAIL #15 despite case-aliased switch path');
      assert.equal(hostMergeCalls, 0);
    } finally {
      if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    }
  } finally {
    try { h.bb.storage.database().exec('DROP TRIGGER IF EXISTS block_r20_spill_delete'); } catch { /* ignore */ }
    await h.cleanup();
    await ws.cleanup();
  }
});

for (const card of ['AI Factory', 'Handoff'] as const) {
  test(`mergeToBase from the ${card} card merges a real repository locally and never runs git push`, async () => {
    const ws = await createTempWorkspace();
    const origin = await fs.mkdtemp(path.join(os.tmpdir(), 'aifh-merge-origin-'));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    const { hostContract } = await import('../src/contract.ts');
    const { inspectMergeTargets, mergeBranchToBase } = await import('../src/workspace/git-merge.ts');
    const { collectSnapshot } = await import('../src/project/reader.ts');
    const h = await createSettingsHarness({
      root: ws.root,
      onInspectMergeTargets: input => inspectMergeTargets(input),
      onMergeToBase: input => mergeBranchToBase(hostContract.mergeToBase.input.parse(input)),
      onCollect: input => collectSnapshot(input as Parameters<typeof collectSnapshot>[0]),
    });
    try {
      const planPath = '.ai-factory/plans/demo.md';
      const branch = 'feature/demo';
      await fs.writeFile(path.join(ws.root, planPath), '# Demo Plan\n\n- [x] Task 1: Implement feature\n');
      execFileSync('git', ['init', '--bare', '-b', 'main', origin], { stdio: 'ignore' });
      execFileSync('git', ['init', '-b', 'main', ws.root], { stdio: 'ignore' });
      for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
        git(ws.root, 'config', key!, value!);
      }
      git(ws.root, 'add', '.');
      git(ws.root, 'commit', '--no-verify', '-m', 'init');
      git(ws.root, 'remote', 'add', 'origin', origin);
      git(ws.root, 'push', '-u', 'origin', 'main');
      const originBefore = git(origin, 'rev-parse', 'refs/heads/main');
      // git runs pre-push for every push attempt, even one the remote would reject.
      const pushMarker = path.join(ws.root, '.git', 'push-attempted');
      const hook = path.join(ws.root, '.git', 'hooks', 'pre-push');
      await fs.mkdir(path.dirname(hook), { recursive: true });
      await fs.writeFile(hook, '#!/bin/sh\n: > "$(git rev-parse --git-dir)/push-attempted"\n', { mode: 0o755 });
      git(ws.root, 'config', 'core.hooksPath', path.dirname(hook));
      git(ws.root, 'push', '--dry-run', 'origin', 'main');
      await fs.access(pushMarker);
      await fs.rm(pushMarker);

      const commitFeature = async (name: string) => {
        await fs.writeFile(path.join(ws.root, name), `${name}\n`);
        git(ws.root, 'add', name);
        git(ws.root, 'commit', '--no-verify', '-m', name);
      };
      git(ws.root, 'switch', '-c', branch);
      await commitFeature('one.txt');

      if (card === 'Handoff') {
        await h.rpc('enableHandoff', { threadId: 'thr_parent', previous: null });
        h.setThreadEvents('thr_parent', [
          { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_1' }, data: { requestId: 'req_1', initiator: 'user', input: [{ type: 'text', text: 'Local merge', mentions: [] }] } },
          { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_1' }, data: { clientRequestId: 'req_1' } },
        ]);
        let view: any;
        await waitUntil(async () => {
          view = await h.rpc('handoffStatus', { threadId: 'thr_parent' });
          return Boolean(view?.id) && ['blocked_external', 'done', 'backlog', 'plan_ready', 'review'].includes(view.status);
        });
        forceTaskState(view.id, { status: 'done', branchName: branch, worktreePath: null, planPath, autoQueueCommitStatus: null, paused: true });
      }

      const press = async (extra: { push?: boolean } = {}) => {
        const snap = card === 'AI Factory' ? await h.rpc('status', { threadId: 'thr_parent', force: true }) : null;
        return h.rpc('mergeToBase', {
          threadId: 'thr_parent',
          sourceBranch: branch,
          baseBranch: 'main',
          ...(snap ? { target: snap.target?.path ?? '', phase: snap.phase, fingerprint: snap.fingerprint } : {}),
          ...extra,
        });
      };
      const ahead = async () => card === 'Handoff'
        ? (await h.rpc('handoffStatus', { threadId: 'thr_parent' })).aheadOfBase
        : (await h.rpc('status', { threadId: 'thr_parent', force: true })).worktree.aheadOfBase;
      const assertMerged = async (res: any) => {
        assert.equal(res.ok, true, res.error ?? undefined);
        assert.equal(res.merged, true);
        assert.equal(res.pushed, false);
        assert.equal(res.pushError, null);
        assert.equal(git(ws.root, 'rev-parse', 'refs/heads/main'), git(ws.root, 'rev-parse', `refs/heads/${branch}`));
        assert.equal(await ahead(), 0, 'card must see the branch as merged');
      };

      assert.equal(await ahead(), 1);
      await assertMerged(await press());

      // An older open card may still send push: true; the server must ignore it.
      git(ws.root, 'switch', branch);
      await commitFeature('two.txt');
      await assertMerged(await press({ push: true }));

      // Repeat click: main is ahead of origin/main, nothing left to merge, still no push.
      const mainSha = git(ws.root, 'rev-parse', 'refs/heads/main');
      const again = await press({ push: true });
      assert.equal(again.pushed, false);
      assert.equal(again.merged, false);
      assert.equal(again.ok, card === 'Handoff', 'AI Factory card is already on main and refuses the stale branch');
      assert.equal(git(ws.root, 'rev-parse', 'refs/heads/main'), mainSha);

      assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), originBefore);
      await assert.rejects(fs.access(pushMarker), 'git push must never be attempted');
    } finally {
      await h.cleanup();
      await ws.cleanup();
      await fs.rm(origin, { recursive: true, force: true });
    }
  });
}

test('parseHandoffStartThreads: one thread ID per line, one wrong line allows nothing', () => {
  assert.deepEqual([...parseHandoffStartThreads('').threads], []);
  assert.deepEqual([...parseHandoffStartThreads(' thr_a1 \r\n\nthr_b2\nthr_a1').threads], ['thr_a1', 'thr_b2']);
  for (const line of ['a1', 'thr_', '"thr_a1"', '@thread:thr_a1', 'thr_a1,thr_b2', 'thr_a1 thr_b2', '*', 'thr_*']) {
    const { threads, error } = parseHandoffStartThreads(`thr_ok\n${line}`);
    assert.equal(threads.size, 0, line);
    assert.match(error ?? '', /^Строка 2: нужен номер треда/, line);
  }
  assert.equal(parseHandoffStartThreads(Array(100).fill('thr_a1').join('\n')).error, null);
  assert.match(parseHandoffStartThreads(Array(101).fill('thr_a1').join('\n')).error ?? '', /больше 100/);
});

test('Start notice: the plugin refuses its own note once the turn it was meant for is over', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    const hook = h.harness.inspection.registrations.hooks['message.dispatch']!;
    const context = (attempt: 'join-turn' | 'start-turn', text: string, visibility?: 'agent-only') => ({
      ...makeMessageDispatchHookContext({
        thread: { id: h.threadId, projectId: h.projectId, providerId: 'codex' },
        project: { id: h.projectId, name: 'Test Project' },
        environment: { id: h.environmentId, hostId: h.hostId, path: ws.root },
        input: { blocks: [{ type: 'text', text, mentions: [], ...(visibility ? { visibility } : {}) }] },
      }),
      attempt,
    });
    const action = async (...args: Parameters<typeof context>) => ((await hook(context(...args) as never)) as { action?: string } | undefined)?.action;
    assert.equal(await action('start-turn', START_NOTICE, 'agent-only'), 'reject');
    assert.notEqual(await action('join-turn', START_NOTICE, 'agent-only'), 'reject');
    assert.notEqual(await action('start-turn', START_NOTICE), 'reject', 'the same words typed by a person');
    assert.notEqual(await action('start-turn', 'Build auth'), 'reject');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('handoffStartThreads: a listed thread starts the cycle and drives it by RPC, others do not', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  const id = h.threadId;
  let seq = 0;
  const events: any[] = [];
  const tell = (from: string, text: string) => {
    const n = ++seq;
    const scope = { kind: 'turn', turnId: `turn_${n}` };
    events.push(
      { seq: n * 2 - 1, type: 'client/turn/requested', scope, data: { requestId: `req_${n}`, initiator: 'agent', senderThreadId: from, source: 'tell',
        input: [{ type: 'text', text: `[bb message from thread:${from}]\n\n${text}`, mentions: [] }] } },
      { seq: n * 2, type: 'turn/input/accepted', scope, data: { clientRequestId: `req_${n}` } });
    h.setParentEvents([...events]);
  };
  const start = () => h.harness.behavior.callAgentTool('handoff_start', {}, { threadId: id, projectId: h.projectId } as any).then(() => h.rpc('handoffMode', { threadId: id }));
  const status = () => h.rpc('handoffStatus', { threadId: id });
  const event = async (name: string) => {
    const view = await status();
    return h.rpc('handoffTaskEvent', { threadId: id, taskId: view.id, revision: view.revision, event: name });
  };
  try {
    await h.rpc('enableHandoff', { threadId: id, previous: null, remember: false });
    // Only this task waits for the approval of its plan; the project keeps the automatic mode.
    await h.rpc('setHandoffSettings', { threadId: id, scope: 'task', patch: { autoMode: false } });
    assert.equal((await h.rpc('handoffSettings', { threadId: id, scope: 'project' })).effective.autoMode, true);

    tell('thr_chief', 'Empty list');
    assert.equal((await start()).mode, 'armed');

    await h.harness.behavior.setSettings({ handoffStartThreads: 'thr_other\nthr_chief' });
    assert.equal((await start()).mode, 'armed', 'a message refused earlier does not start the cycle later');
    tell('thr_stranger', 'Not in the list');
    assert.equal((await start()).mode, 'armed');

    await assert.rejects(h.harness.behavior.setSettings({ handoffStartThreads: 'thr_chief\nchief' }), /Строка 2/);

    tell('thr_chief', 'Ship feature');
    assert.equal((await start()).mode, 'active');
    let view = await status();
    await waitUntil(async () => (view = await status()).status !== 'planning');
    assert.equal(view.autoMode, false);
    assert.equal(findTaskById(view.id)?.title, 'Ship feature');

    forceTaskState(view.id, { status: 'plan_ready', updatedAt: new Date(Date.now() + 100).toISOString() });
    assert.ok((await status()).permittedActions.includes('start_implementation'));
    assert.notEqual((await event('start_implementation')).status, 'plan_ready');
    await waitUntil(async () => (await status()).activeWorkers.length === 0);

    forceTaskState(view.id, { status: 'blocked_external', blockedFromStatus: 'implementing', updatedAt: new Date(Date.now() + 150).toISOString() });
    assert.notEqual((await event('retry_from_blocked')).status, 'blocked_external');
    await waitUntil(async () => (await status()).activeWorkers.length === 0);

    const calls = h.hostCalls.length;
    const spawned = h.spawnedCalls.length;
    forceTaskState(view.id, { status: 'done', paused: false, updatedAt: new Date(Date.now() + 200).toISOString() });
    assert.equal((await event('approve_done')).status, 'verified');
    // Approval only changes the status: no merge, no branch change, and no agent that could commit or push.
    assert.deepEqual(h.hostCalls.slice(calls).map(call => call.method).filter(method => /merge|EnsureFeatureBranch|RestorePersistedBranch/i.test(method)), []);
    assert.equal(h.spawnedCalls.length, spawned);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});
