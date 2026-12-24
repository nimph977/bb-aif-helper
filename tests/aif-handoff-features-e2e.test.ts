import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeThreadResponse,
} from '@get-bb/plugin-sdk/testing';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import hostEntry from '../src/host.ts';
import plugin from '../src/server.ts';
import { cleanRpcObject } from '../src/model.ts';
import { handoffBlockGuidance } from '../src/handoff/handoff-recovery-view.ts';
import { threadRuntime } from './fixtures.ts';
import { unbindDb } from '../lib/handoff-core/shared/db.ts';
import { resetHandoffEnv } from '../lib/handoff-core/seam/env-source.ts';
import { pollAndProcess } from '../lib/handoff-core/agent/coordinator.ts';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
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

interface TempGitRepoOptions {
  configYaml?: string;
  extraFiles?: Record<string, string>;
}

async function createTempGitRepo(opts: TempGitRepoOptions = {}): Promise<{
  tmpRoot: string;
  repoDir: string;
  cleanup: () => Promise<void>;
}> {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aifh-e2e-'));
  const repoDir = path.join(tmpRoot, 'repo');
  await fs.mkdir(path.join(repoDir, '.ai-factory', 'plans'), { recursive: true });

  const skills = [
    'aif-plan',
    'aif-improve',
    'aif-implement',
    'aif-verify',
    'aif-fix',
    'aif-review',
    'aif-security-checklist',
    'aif-explore',
  ];
  for (const skill of skills) {
    const dir = path.join(repoDir, '.codex', 'skills', skill);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), `# ${skill}\n\nSkill instructions for ${skill}.\n`, 'utf8');
  }

  await fs.writeFile(
    path.join(repoDir, '.ai-factory.json'),
    JSON.stringify(
      {
        version: '2.23.0',
        agents: [
          { id: 'codex', skillsDir: '.codex/skills', installedSkills: [] },
          { id: 'claude', skillsDir: '.claude/skills', installedSkills: [] },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  const defaultConfigYaml = [
    'paths:',
    '  plan: .ai-factory/PLAN.md',
    '  fix_plan: .ai-factory/FIX_PLAN.md',
    '  plans: .ai-factory/plans',
    'language:',
    '  ui: ru',
    '  artifacts: ru',
    '  technical_terms: keep',
    'git:',
    '  enabled: true',
    '  base_branch: main',
    '  create_branches: true',
    '  branch_prefix: feature/',
    '  skip_push_after_commit: true',
    'workflow:',
    '  verify_mode: strict',
    '',
  ].join('\n');

  await fs.writeFile(
    path.join(repoDir, '.ai-factory', 'config.yaml'),
    opts.configYaml ?? defaultConfigYaml,
    'utf8',
  );

  await fs.writeFile(path.join(repoDir, 'README.md'), '# E2E Repo\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'tracked.txt'), 'initial\n', 'utf8');

  if (opts.extraFiles) {
    for (const [relPath, content] of Object.entries(opts.extraFiles)) {
      const absPath = path.join(repoDir, relPath);
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, content, 'utf8');
    }
  }

  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'Test User']);
  runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['commit', '-m', 'initial commit']);

  return {
    tmpRoot,
    repoDir,
    cleanup: () => fs.rm(tmpRoot, { recursive: true, force: true }),
  };
}

export interface SpawnedCallRecord {
  id: string;
  title: string;
  prompt: string;
  agentOnlyText: string;
  input: Array<{ type: string; text?: string; visibility?: string }>;
  providerId: string;
  model: string | null;
  workflowKind: string | null;
  taskId: string | null;
  iteration: number | null;
  parentThreadId: string;
  parentNotifications: string | null;
}

export type SpawnOutcome =
  | { kind: 'complete'; text: string }
  | { kind: 'rate_limit_429'; message?: string }
  | { kind: 'provider_error'; detail: string; errorInfo: { category: string; httpStatusCode: number | null; providerCode: string | null } }
  | { kind: 'stay_active' };

export interface E2EHarnessOptions {
  t: test.TestContext;
  repoDir: string;
  tmpRootCleanup: () => Promise<void>;
  onSpawn?: (call: SpawnedCallRecord) => Promise<SpawnOutcome> | SpawnOutcome;
  onStop?: (info: { threadId: string; attempt: number }) => Promise<{ progress?: 'complete' | 'in-progress'; status?: 'idle' | 'error' | 'stopping' } | void> | { progress?: 'complete' | 'in-progress'; status?: 'idle' | 'error' | 'stopping' } | void;
  onGet?: (info: { threadId: string }) => void;
  onHostCall?: (method: string, input: unknown) => unknown;
}

async function createE2EHarness(opts: E2EHarnessOptions) {
  resetHandoffEnv();
  const projectId = 'proj_e2e';
  const environmentId = 'env_e2e';
  const hostId = 'host_e2e';
  const defaultThreadId = 'thr_parent_1';

  const parentModel = {
    providerId: 'codex',
    model: 'parent-default',
    reasoningLevel: 'medium',
    serviceTier: 'default',
    permissionMode: 'full' as const,
    source: 'client/thread/start' as const,
  };

  const providersList = [
    {
      id: 'codex',
      pluginId: 'codex',
      displayName: 'Codex',
      available: true,
      capabilities: {
        modelCatalogScope: 'workspace' as const,
        permissionModes: ['accept-edits' as const, 'auto' as const, 'full' as const],
        supportsFork: false,
        supportsNativeUserQuestion: false,
        supportsServiceTier: true,
        supportsSessionRewind: false,
        supportsThreadArchive: true,
        supportsThreadRename: true,
      },
      completedTurnDisplay: 'collapse' as const,
      composerActions: [{ kind: 'skills' as const, trigger: '$' as const }],
      logoUrl: null,
      maintenance: { health: false, installation: false, usage: false },
    },
    {
      id: 'anthropic',
      pluginId: 'anthropic',
      displayName: 'Anthropic',
      available: true,
      capabilities: {
        modelCatalogScope: 'workspace' as const,
        permissionModes: ['accept-edits' as const, 'auto' as const, 'full' as const],
        supportsFork: false,
        supportsNativeUserQuestion: true,
        supportsServiceTier: false,
        supportsSessionRewind: false,
        supportsThreadArchive: true,
        supportsThreadRename: true,
      },
      completedTurnDisplay: 'collapse' as const,
      composerActions: [{ kind: 'skills' as const, trigger: '/' as const }],
      logoUrl: null,
      maintenance: { health: false, installation: false, usage: false },
    },
  ];

  const modelsCatalog: Record<string, string[]> = {
    codex: ['parent-default', 'gpt-planner', 'gpt-coder', 'gpt-verifier', 'gpt-reviewer'],
    anthropic: ['claude-sonnet', 'claude-coder', 'claude-planner'],
  };

  const hostHarness = experimental_createHostEntryHarness(hostEntry, {
    experimental_watch: () => ({ dispose: async () => {} }),
  });

  const parentThreads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const threadEvents = new Map<string, any[]>();
  const childThreads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const childMetadata = new Map<string, Record<string, unknown>>();
  const spawnedCalls: SpawnedCallRecord[] = [];
  const sentCalls: Array<{ threadId: string; input: unknown; model?: string }> = [];
  const stopCalls: Array<{ threadId: string; attempt: number; ok: boolean }> = [];
  const archivedThreadIds: string[] = [];
  let childSeq = 0;
  let turnSeq = 0;
  let stopSeq = 0;

  const ensureParentThread = (id: string) => {
    let t = parentThreads.get(id);
    if (!t) {
      t = makeThreadResponse({
        id,
        projectId,
        environmentId,
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
      parentThreads.set(id, t);
    }
    return t;
  };
  ensureParentThread(defaultThreadId);

  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input }) => {
      const override = opts.onHostCall?.(method, input);
      if (override !== undefined) return override as never;
      return await hostHarness.experimental_call(method as never, input as never);
    },
  });

  h.harness.sdk.stub('projects.get', async () => ({
    id: projectId,
    kind: 'standard',
    name: 'E2E Project',
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [
      {
        id: 'src_1',
        projectId,
        hostId,
        path: opts.repoDir,
        type: 'local_path',
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }));

  h.harness.sdk.stub('environments.get', async () => ({
    id: environmentId,
    projectId,
    hostId,
    path: opts.repoDir,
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
        supportedReasoningEfforts: [
          { reasoningEffort: 'medium', description: 'medium' },
          { reasoningEffort: 'high', description: 'high' },
        ],
      })),
    };
  });

  h.harness.sdk.stub('projects.commands', async () => ({ commands: [] }));
  h.harness.sdk.stub('projects.defaultExecutionOptions', async () => parentModel);
  h.harness.sdk.stub('threads.defaultExecutionOptions', async () => parentModel);
  h.harness.sdk.stub('plugins.callRpc', async () => {
    throw Object.assign(new Error('Plugin not found'), { status: 404, code: 'plugin_not_found' });
  });

  h.harness.sdk.stub('threads.get', async ({ threadId }: { threadId: string }) => {
    opts.onGet?.({ threadId });
    const child = childThreads.get(threadId);
    if (child) return child;
    const parent = parentThreads.get(threadId);
    if (parent) return parent;
    throw Object.assign(new Error(`Thread not found: ${threadId}`), { status: 404 });
  });

  h.harness.sdk.stub('threads.list', async (args: { parentThreadId?: string; archived?: boolean }) => {
    const all = [...childThreads.values()];
    return all.filter((t) => {
      if (args?.parentThreadId && t.parentThreadId !== args.parentThreadId) return false;
      if (args?.archived === true && !t.archivedAt) return false;
      if (args?.archived === false && t.archivedAt) return false;
      return true;
    });
  });

  h.harness.sdk.stub('threads.getPluginMetadata', async ({ threadId }: { threadId: string }) => {
    return childMetadata.get(threadId) ?? null;
  });

  h.harness.sdk.stub('threads.interactions.list', async () => []);
  h.harness.sdk.stub('threads.queuedMessages.list', async () => []);

  h.harness.sdk.stub(
    'threads.events.list',
    async (args: {
      threadId: string;
      order?: string;
      limit?: string | number;
      afterSeq?: string | number;
      types?: string[];
    }) => {
      const source = threadEvents.get(args.threadId) ?? [];
      const afterSeq = args.afterSeq !== undefined ? Number(args.afterSeq) : -Infinity;
      let filtered = Number.isFinite(afterSeq) ? source.filter((ev) => ev.seq > afterSeq) : [...source];
      if (Array.isArray(args.types) && args.types.length > 0) {
        const typeSet = new Set(args.types);
        filtered = filtered.filter((ev) => typeSet.has(ev.type));
      }
      const ordered = args.order === 'desc' ? [...filtered].reverse() : filtered;
      const limit = args.limit !== undefined ? Number(args.limit) : ordered.length;
      return ordered.slice(0, Number.isFinite(limit) && limit > 0 ? limit : ordered.length);
    },
  );

  h.harness.sdk.stub(
    'threads.events.wait',
    async (args: { threadId: string; afterSeq?: string | number; waitMs?: string | number }) => {
      const afterSeq = args.afterSeq !== undefined ? Number(args.afterSeq) : -Infinity;
      const existing = threadEvents.get(args.threadId) ?? [];
      if (existing.some((ev) => ev.seq > afterSeq)) {
        return { matched: true };
      }
      const waitMs = Math.min(Number(args.waitMs ?? 25), 25);
      await new Promise((r) => setTimeout(r, Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 10));
      return { matched: false };
    },
  );

  h.harness.sdk.stub('threads.output', async ({ threadId }: { threadId: string }) => {
    const events = threadEvents.get(threadId) ?? [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev.type === 'item/completed' && ev.data?.item?.type === 'agentMessage') {
        return { output: ev.data.item.text ?? '' };
      }
    }
    return { output: '' };
  });

  h.harness.sdk.stub('threads.spawn', async (args: any) => {
    childSeq += 1;
    const childId = `thr_child_${childSeq}`;
    const inputBlocks: Array<{ type: string; text?: string; visibility?: string }> = Array.isArray(args.input)
      ? args.input
      : typeof args.prompt === 'string'
        ? [{ type: 'text', text: args.prompt }]
        : [];
    const prompt = inputBlocks.find((b) => b.visibility !== 'agent-only')?.text ?? args.prompt ?? '';
    const agentOnlyText = inputBlocks.find((b) => b.visibility === 'agent-only')?.text ?? '';
    const meta = (args.pluginMetadata ?? {}) as Record<string, unknown>;

    const record: SpawnedCallRecord = {
      id: childId,
      title: args.title ?? '',
      prompt,
      agentOnlyText,
      input: structuredClone(inputBlocks),
      providerId: args.providerId ?? 'codex',
      model: args.model ?? null,
      workflowKind: typeof meta.workflowKind === 'string' ? meta.workflowKind : null,
      taskId: typeof meta.taskId === 'string' ? meta.taskId : null,
      iteration: typeof meta.iteration === 'number' ? meta.iteration : null,
      parentThreadId: args.parentThreadId ?? defaultThreadId,
      parentNotifications: args.parentNotifications ?? null,
    };
    spawnedCalls.push(record);
    if (args.pluginMetadata) {
      childMetadata.set(childId, structuredClone(args.pluginMetadata));
    }

    const outcome: SpawnOutcome = opts.onSpawn
      ? await opts.onSpawn(record)
      : { kind: 'complete', text: 'Done' };

    const reqId = `req_c_${childSeq}`;
    const tId = `turn_c_${childSeq}`;
    const events: any[] = [
      {
        seq: 1,
        threadId: childId,
        type: 'client/turn/requested',
        scope: { kind: 'thread' },
        data: {
          requestId: reqId,
          initiator: 'user',
          input: inputBlocks,
          execution: { model: args.model ?? 'parent-default' },
        },
      },
      {
        seq: 2,
        threadId: childId,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: tId },
        data: { clientRequestId: reqId },
      },
    ];

    let childStatus: 'idle' | 'active' | 'error' = 'idle';
    let displayStatus: 'idle' | 'active' | 'error' = 'idle';

    if (outcome.kind === 'complete') {
      events.push(
        {
          seq: 3,
          threadId: childId,
          type: 'item/completed',
          scope: { kind: 'turn', turnId: tId },
          data: { item: { type: 'agentMessage', text: outcome.text } },
        },
        {
          seq: 4,
          threadId: childId,
          type: 'turn/completed',
          scope: { kind: 'turn', turnId: tId },
          data: { status: 'completed' },
        },
      );
    } else if (outcome.kind === 'rate_limit_429') {
      childStatus = 'error';
      displayStatus = 'error';
      events.push(
        {
          seq: 3,
          threadId: childId,
          type: 'provider/error',
          scope: { kind: 'turn', turnId: tId },
          data: {
            message: outcome.message ?? 'HTTP 429 Too Many Requests',
            willRetry: false,
            errorInfo: {
              category: 'rate-limit',
              httpStatusCode: 429,
              providerCode: 'rate_limit_exceeded',
            },
          },
        },
        {
          seq: 4,
          threadId: childId,
          type: 'turn/completed',
          scope: { kind: 'turn', turnId: tId },
          data: {
            status: 'failed',
            error: { message: outcome.message ?? 'HTTP 429 Too Many Requests' },
          },
        },
      );
    } else if (outcome.kind === 'provider_error') {
      childStatus = 'error';
      displayStatus = 'error';
      events.push(
        {
          seq: 3,
          threadId: childId,
          type: 'provider/error',
          scope: { kind: 'turn', turnId: tId },
          data: { message: 'Provider error', detail: outcome.detail, errorInfo: outcome.errorInfo },
        },
        {
          seq: 4,
          threadId: childId,
          type: 'turn/completed',
          scope: { kind: 'turn', turnId: tId },
          data: { status: 'failed' },
        },
      );
    } else {
      childStatus = 'active';
      displayStatus = 'active';
      events.push({
        seq: 3,
        threadId: childId,
        type: 'turn/started',
        scope: { kind: 'turn', turnId: tId },
        data: {},
      });
    }

    const child = makeThreadResponse({
      id: childId,
      projectId,
      environmentId: args.environment?.environmentId ?? environmentId,
      parentThreadId: args.parentThreadId ?? defaultThreadId,
      providerId: args.providerId ?? 'codex',
      status: childStatus,
      runtime: threadRuntime(displayStatus),
      archivedAt: null,
      deletedAt: null,
      queuedMessageCount: 0,
      activeBackgroundAgentCount: 0,
    });
    childThreads.set(childId, child);
    threadEvents.set(childId, events);
    return child;
  });

  h.harness.sdk.stub('threads.send', async (args: any) => {
    sentCalls.push({
      threadId: args.threadId,
      input: structuredClone(args.input),
      model: args.model,
    });
    return { delivery: 'started' };
  });

  h.harness.sdk.stub('threads.stop', async ({ threadId }: { threadId: string }) => {
    stopSeq += 1;
    const attempt = stopSeq;
    try {
      const stopOverride = opts.onStop ? await opts.onStop({ threadId, attempt }) : undefined;
      stopCalls.push({ threadId, attempt, ok: true });
      const child = childThreads.get(threadId);
      if (child && stopOverride?.progress !== 'in-progress') {
        childThreads.set(threadId, {
          ...child,
          status: 'idle',
          runtime: { ...child.runtime, displayStatus: 'idle' },
        });
      }
      return {
        ok: true as const,
        ...(stopOverride?.progress ? { progress: stopOverride.progress } : {}),
        ...(stopOverride?.status ? { status: stopOverride.status } : {}),
      };
    } catch (err) {
      stopCalls.push({ threadId, attempt, ok: false });
      throw err;
    }
  });

  h.harness.sdk.stub('threads.archive', async ({ threadId }: { threadId: string }) => {
    archivedThreadIds.push(threadId);
    const child = childThreads.get(threadId);
    if (child) {
      childThreads.set(threadId, {
        ...child,
        archivedAt: Date.now(),
      });
    }
    return { ok: true };
  });

  const logMessages: string[] = [];
  for (const level of ['info', 'warn', 'error'] as const) {
    const orig = h.bb.log[level].bind(h.bb.log);
    h.bb.log[level] = (msg: string) => {
      logMessages.push(`[${level}] ${msg}`);
      orig(msg);
    };
  }

  await plugin(h.bb);

  opts.t.after(async () => {
    await h.harness.lifecycle.dispose();
    await hostHarness.experimental_dispose();
    unbindDb();
    resetHandoffEnv();
    await opts.tmpRootCleanup();
  });

  const rpc = async <T = any>(method: string, input: unknown): Promise<T> => {
    const result = await h.harness.behavior.callRpc(method, input);
    assertStrictJsonNoUndefined(result, method);
    return result as T;
  };

  const pushUserTurn = async (
    text: string,
    options?: { threadId?: string; mentions?: any[]; emitIdle?: boolean },
  ) => {
    const tid = options?.threadId ?? defaultThreadId;
    ensureParentThread(tid);
    turnSeq += 1;
    const existing = threadEvents.get(tid) ?? [];
    const baseSeq = existing.length > 0 ? existing[existing.length - 1]!.seq : 0;
    const reqId = `req_u_${turnSeq}`;
    const tId = `turn_u_${turnSeq}`;
    existing.push(
      {
        seq: baseSeq + 1,
        threadId: tid,
        type: 'client/turn/requested',
        scope: { kind: 'thread' },
        data: {
          requestId: reqId,
          initiator: 'user',
          input: [{ type: 'text', text, mentions: options?.mentions ?? [] }],
        },
      },
      {
        seq: baseSeq + 2,
        threadId: tid,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: tId },
        data: { clientRequestId: reqId },
      },
    );
    threadEvents.set(tid, existing);
    if (options?.emitIdle) {
      await h.harness.behavior.emitThreadEvent('thread.idle', {
        thread: ensureParentThread(tid),
        lastAssistantText: '',
      });
    }
  };

  const completeActiveChild = (childId: string, text: string) => {
    const child = childThreads.get(childId);
    assert.ok(child, `Child thread ${childId} must exist`);
    const events = threadEvents.get(childId) ?? [];
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
    const turnId = `turn_c_${childId}`;
    const existingAccepted = events.find((e) => e.type === 'turn/input/accepted');
    const actualTurnId = existingAccepted?.scope?.turnId ?? turnId;
    events.push(
      {
        seq: lastSeq + 1,
        threadId: childId,
        type: 'item/completed',
        scope: { kind: 'turn', turnId: actualTurnId },
        data: { item: { type: 'agentMessage', text } },
      },
      {
        seq: lastSeq + 2,
        threadId: childId,
        type: 'turn/completed',
        scope: { kind: 'turn', turnId: actualTurnId },
        data: { status: 'completed' },
      },
    );
    threadEvents.set(childId, events);
    childThreads.set(childId, {
      ...child,
      status: 'idle',
      runtime: { ...child.runtime, displayStatus: 'idle' },
    });
  };

  const waitForStatus = async (
    predicate: (view: any) => boolean,
    options?: { threadId?: string; timeoutMs?: number },
  ): Promise<any> => {
    const tid = options?.threadId ?? defaultThreadId;
    const deadline = Date.now() + (options?.timeoutMs ?? 20_000);
    let last: any = null;
    while (Date.now() < deadline) {
      last = await rpc('handoffStatus', { threadId: tid });
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 15));
    }
    return last;
  };

  return {
    h,
    rpc,
    waitForStatus,
    db: h.bb.storage.database(),
    projectId,
    environmentId,
    hostId,
    defaultThreadId,
    ensureParentThread,
    pushUserTurn,
    completeActiveChild,
    spawnedCalls,
    sentCalls,
    stopCalls,
    archivedThreadIds,
    childThreads,
    logMessages,
  };
}

function extractPlanPathFromPrompt(prompt: string): string | null {
  const m = /@(\.ai-factory\/[^\s\r\n]+)/.exec(prompt);
  return m ? m[1]! : null;
}

// ---------------------------------------------------------------------------
// Scenario 1: autoMode=true full pipeline with ru language policy & archiving
// ---------------------------------------------------------------------------

test('E2E Scenario 1: autoMode=true full pipeline (planning -> improve -> plan_ready/plan-checker -> implementing -> verify/fix -> review -> done -> approve_done -> verified)', async (t) => {
  const { repoDir, cleanup } = await createTempGitRepo();
  let verifyAttempt = 0;

  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    onSpawn: async (call) => {
      if (call.workflowKind === 'planner') {
        return {
          kind: 'complete',
          text: [
            '# Auth Feature Plan',
            '',
            '- Implement login endpoint',
            '- Add session validation',
            '',
          ].join('\n'),
        };
      }
      if (call.workflowKind === 'improver') {
        const relPlan = extractPlanPathFromPrompt(call.prompt);
        assert.ok(relPlan, 'improver prompt must reference plan path');
        const absPlan = path.join(repoDir, relPlan);
        const current = await fs.readFile(absPlan, 'utf8');
        await fs.writeFile(
          absPlan,
          `${current.trim()}\n- Add rate-limit protection\n`,
          'utf8',
        );
        return { kind: 'complete', text: 'Plan improved with rate-limit protection.' };
      }
      if (call.workflowKind === 'plan-checker') {
        return {
          kind: 'complete',
          text: [
            '# Auth Feature Plan',
            '',
            '- [ ] Implement login endpoint',
            '- [ ] Add session validation',
            '- [ ] Add rate-limit protection',
            '',
          ].join('\n'),
        };
      }
      if (call.workflowKind === 'implementer') {
        const relPlan = extractPlanPathFromPrompt(call.prompt);
        assert.ok(relPlan, 'implementer prompt must reference plan path');
        const absPlan = path.join(repoDir, relPlan);
        const content = await fs.readFile(absPlan, 'utf8');
        await fs.writeFile(absPlan, content.replaceAll('- [ ] ', '- [x] '), 'utf8');
        await fs.writeFile(path.join(repoDir, 'auth.ts'), 'export const auth = true;\n', 'utf8');
        return { kind: 'complete', text: 'Implemented all 3 plan items in auth.ts.' };
      }
      if (call.workflowKind === 'verifier') {
        verifyAttempt += 1;
        if (verifyAttempt === 1) {
          return {
            kind: 'complete',
            text: [
              'Verification found a blocking issue.',
              '```aif-gate-result',
              JSON.stringify({
                status: 'fail',
                blocking: true,
                blockers: [{ id: 'V-1', severity: 'error', file: 'auth.ts', summary: 'Missing export' }],
                suggested_next: { command: '/aif-fix', reason: 'Fix V-1 in auth.ts' },
              }),
              '```',
            ].join('\n'),
          };
        }
        return {
          kind: 'complete',
          text: [
            'All verification checks passed.',
            '```aif-gate-result',
            JSON.stringify({
              status: 'pass',
              blocking: false,
              blockers: [],
              summary: 'All criteria verified',
            }),
            '```',
          ].join('\n'),
        };
      }
      if (call.workflowKind === 'verify-fix') {
        await fs.writeFile(path.join(repoDir, 'auth.ts'), 'export const auth = true;\nexport const check = () => true;\n', 'utf8');
        return { kind: 'complete', text: 'Fixed V-1 in auth.ts.' };
      }
      if (call.workflowKind === 'reviewer' || call.workflowKind === 'review-security') {
        return {
          kind: 'complete',
          text: [
            '## Blocking Findings',
            '- none',
            '',
            '## Advisories',
            '- none',
            '',
            '## Previous Findings',
            '- none',
          ].join('\n'),
        };
      }
      if (call.workflowKind === 'review-gate') {
        return { kind: 'complete', text: 'SUCCESS' };
      }
      throw new Error(`Unexpected workflowKind in Scenario 1: ${call.workflowKind}`);
    },
  });

  // Configure project settings for full autoMode cycle with improve + post-verify + review
  await env.rpc('setHandoffSettings', {
    projectId: env.projectId,
    scope: 'project',
    patch: {
      autoMode: true,
      planMode: 'full',
      runPlanImprove: true,
      runPostVerify: true,
      skipReview: false,
      explore: false,
    },
  });

  // Activate Handoff via @Handoff mention in message.dispatch hook (plus enableHandoff check)
  const dispatchHook = env.h.harness.inspection.registrations.hooks['message.dispatch'];
  assert.ok(dispatchHook, 'message.dispatch hook must be registered');
  const hookCtx = makeMessageDispatchHookContext({
    thread: { id: env.defaultThreadId, projectId: env.projectId, providerId: 'codex' },
    project: { id: env.projectId, name: 'E2E Project' },
    environment: { id: env.environmentId, hostId: env.hostId, path: repoDir },
    input: {
      blocks: [
        {
          type: 'text',
          text: '@Handoff Implement auth flow',
          mentions: [
            {
              start: 0,
              end: 8,
              resource: {
                kind: 'plugin',
                pluginId: 'aif-chat',
                itemId: `handoff:${env.defaultThreadId}/init`,
                label: 'Handoff',
              },
            },
          ],
        },
      ],
    },
  });
  await dispatchHook(hookCtx);

  const modeAfterEnable = await env.rpc('handoffMode', { threadId: env.defaultThreadId });
  assert.equal(modeAfterEnable.mode, 'armed');

  await env.pushUserTurn('@Handoff Implement auth flow', {
    mentions: [
      {
        start: 0,
        end: 8,
        resource: {
          kind: 'plugin',
          pluginId: 'aif-chat',
          itemId: `handoff:${env.defaultThreadId}/init`,
          label: 'Handoff',
        },
      },
    ],
  });

  const doneView = await env.waitForStatus((v) => v?.status === 'done');
  assert.equal(
    doneView.status,
    'done',
    `Expected done after full autoMode pipeline, got ${doneView.status} (block=${JSON.stringify(doneView.block)}, spawns=${JSON.stringify(env.spawnedCalls.map((c) => c.workflowKind))}, completedSources=${JSON.stringify(doneView.completedSources)}, activeWorkers=${JSON.stringify(doneView.activeWorkers)}, logs=${JSON.stringify(env.logMessages.slice(-20))})`,
  );
  assert.ok(doneView.branchName?.startsWith('feature/'), `Expected feature/ branch, got ${doneView.branchName}`);
  assert.equal(runGit(repoDir, ['branch', '--show-current']), doneView.branchName);

  // Verify exact sequence of coordinator stages including improve, plan-checker, verify remediation, and structured review (no fallback review-gate call)
  const kinds = env.spawnedCalls.map((c) => c.workflowKind);
  assert.deepEqual(kinds, [
    'planner',
    'improver',
    'plan-checker',
    'implementer',
    'verifier',
    'verify-fix',
    'verifier',
    'reviewer',
    'review-security',
  ]);

  // Verify `.ai-factory/config.yaml` language.artifacts: ru + technical_terms: keep reached every worker prompt 1:1
  for (const call of env.spawnedCalls) {
    assert.match(call.agentOnlyText, /Language policy for all produced artifacts:/);
    assert.match(call.agentOnlyText, /Russian \(русском языке\)/);
    assert.match(call.agentOnlyText, /Keep technical tokens in English/);
  }

  // Verify every leaf child thread was archived by child-archiver
  assert.equal(env.archivedThreadIds.length, env.spawnedCalls.length);
  for (const call of env.spawnedCalls) {
    assert.ok(env.archivedThreadIds.includes(call.id), `Child ${call.id} (${call.workflowKind}) must be archived`);
  }

  // Approve done -> verified
  const verifiedView = await env.rpc('handoffTaskEvent', {
    threadId: env.defaultThreadId,
    taskId: doneView.id,
    revision: doneView.revision,
    event: 'approve_done',
    comment: null,
    commitOnApprove: false,
  });
  assert.equal(verifiedView.status, 'verified');
  assertStrictJsonNoUndefined(cleanRpcObject(verifiedView));
});

// ---------------------------------------------------------------------------
// Scenario 2: accept_existing_plan (positive & missing file negative)
// ---------------------------------------------------------------------------

test('E2E Scenario 2: accept_existing_plan adopts existing file without planner, and rejects missing file cleanly', async (t) => {
  const existingPlan = [
    '# Existing Feature Plan',
    '',
    '- [ ] Step 1: Wire existing endpoint',
    '- [ ] Step 2: Add integration test',
    '',
  ].join('\n');

  const { repoDir, cleanup } = await createTempGitRepo({
    extraFiles: {
      '.ai-factory/plans/existing-feature.md': existingPlan,
    },
  });

  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    onSpawn: async (call) => {
      if (call.workflowKind === 'implementer') {
        const abs = path.join(repoDir, '.ai-factory/plans/existing-feature.md');
        const txt = await fs.readFile(abs, 'utf8');
        await fs.writeFile(abs, txt.replaceAll('- [ ] ', '- [x] '), 'utf8');
        return { kind: 'complete', text: 'Implemented existing-feature.md.' };
      }
      if (call.workflowKind === 'reviewer' || call.workflowKind === 'review-security') {
        return {
          kind: 'complete',
          text: '## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none',
        };
      }
      throw new Error(`Unexpected stage spawn in Scenario 2: ${call.workflowKind}`);
    },
  });

  await env.rpc('setHandoffSettings', {
    projectId: env.projectId,
    scope: 'project',
    patch: {
      autoMode: false,
      explore: false,
      runPlanImprove: false,
      runPostVerify: false,
      skipReview: false,
    },
  });

  // Positive: adopt existing-feature.md -> plan_ready with 0 planner spawns
  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('/aif-implement .ai-factory/plans/existing-feature.md');

  const readyView = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(readyView.status, 'plan_ready');
  assert.equal(readyView.autoMode, false);
  assert.equal(readyView.planPath, '.ai-factory/plans/existing-feature.md');
  assert.equal(env.spawnedCalls.filter((c) => c.workflowKind === 'planner').length, 0);
  assert.equal(env.spawnedCalls.length, 0);
  assert.ok(readyView.permittedActions.includes('start_implementation'));

  // Explicit start_implementation -> returns immediately as implementing, background coordinator runs to done
  const immediateStart = await env.rpc('handoffTaskEvent', {
    threadId: env.defaultThreadId,
    taskId: readyView.id,
    revision: readyView.revision,
    event: 'start_implementation',
    comment: null,
    commitOnApprove: false,
  });
  assert.ok(immediateStart.status === 'implementing' || immediateStart.status === 'done');
  const afterStart = await env.waitForStatus((v) => v?.status === 'done');
  assert.equal(afterStart.status, 'done');
  assert.equal(env.spawnedCalls.filter((c) => c.workflowKind === 'planner').length, 0);
  assert.ok(env.spawnedCalls.some((c) => c.workflowKind === 'implementer'));

  // Negative: missing plan file in a new thread -> explicit error, 0 new tasks, 0 plan duplicates, 0 planner spawns
  const tasksBefore = (env.db.prepare('SELECT COUNT(*) AS cnt FROM tasks').get() as { cnt: number }).cnt;
  const plansBefore = await fs.readdir(path.join(repoDir, '.ai-factory', 'plans'));
  const spawnsBefore = env.spawnedCalls.length;

  const missingThreadId = 'thr_missing_plan';
  env.ensureParentThread(missingThreadId);
  await env.rpc('enableHandoff', { threadId: missingThreadId, previous: null });
  await env.pushUserTurn('/aif-implement .ai-factory/plans/missing.md', { threadId: missingThreadId });

  const errorView = await env.rpc('handoffStatus', { threadId: missingThreadId });
  assert.equal(errorView.status, 'blocked_external');
  assert.equal(errorView.block?.errorCategory, 'plan_missing_or_invalid');
  assert.match(errorView.block?.blockedReason ?? '', /missing\.md/);

  const tasksAfter = (env.db.prepare('SELECT COUNT(*) AS cnt FROM tasks').get() as { cnt: number }).cnt;
  const plansAfter = await fs.readdir(path.join(repoDir, '.ai-factory', 'plans'));
  assert.equal(tasksAfter, tasksBefore, 'Missing plan must create 0 tasks');
  assert.deepEqual(plansAfter, plansBefore, 'Missing plan must create 0 duplicate plan files');
  assert.equal(env.spawnedCalls.length, spawnsBefore, 'Missing plan must trigger 0 planner spawns');
});

// ---------------------------------------------------------------------------
// Scenario 3: manual plan_ready (fast_fix, request_replanning, start_implementation)
// ---------------------------------------------------------------------------

test('E2E Scenario 3: manual plan_ready supports fast_fix without planner restart, request_replanning with comment, and start_implementation', async (t) => {
  const { repoDir, cleanup } = await createTempGitRepo();
  let holdImplementer = false;
  let implementerChildId: string | null = null;
  let plannerRun = 0;

  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    onSpawn: async (call) => {
      if (call.workflowKind === 'planner') {
        plannerRun += 1;
        return {
          kind: 'complete',
          text:
            plannerRun === 1
              ? '# Manual Plan\n\n- [ ] Task A: Core API\n- [ ] Task B: Tests\n'
              : '# Manual Plan v2\n\n- [ ] Task A1: Schema\n- [ ] Task A2: Handler\n- [ ] Task B: Tests\n',
        };
      }
      if (call.workflowKind === 'fast-fix') {
        return {
          kind: 'complete',
          text: [
            '```markdown',
            '# Manual Plan',
            '',
            '- [ ] Task A: Core API',
            '- [ ] Task B: Tests',
            '- [ ] Task C: Edge-case guard',
            '```',
          ].join('\n'),
        };
      }
      if (call.workflowKind === 'implementer') {
        if (holdImplementer) {
          implementerChildId = call.id;
          return { kind: 'stay_active' };
        }
        return { kind: 'complete', text: 'Implemented manual plan.' };
      }
      if (call.workflowKind === 'reviewer' || call.workflowKind === 'review-security') {
        return {
          kind: 'complete',
          text: '## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none',
        };
      }
      throw new Error(`Unexpected stage spawn in Scenario 3: ${call.workflowKind}`);
    },
  });

  await env.rpc('setHandoffSettings', {
    projectId: env.projectId,
    scope: 'project',
    patch: {
      autoMode: false,
      explore: false,
      planMode: 'full',
      runPlanImprove: false,
      runPostVerify: false,
      skipReview: false,
    },
  });

  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('Build manual workflow feature');

  let view = await env.waitForStatus((v) => v?.status === 'plan_ready');
  assert.equal(view.status, 'plan_ready');
  assert.equal(env.spawnedCalls.filter((c) => c.workflowKind === 'planner').length, 1);

  // 1. fast_fix updates plan without restarting planner
  view = await env.rpc('handoffTaskEvent', {
    threadId: env.defaultThreadId,
    taskId: view.id,
    revision: view.revision,
    event: 'fast_fix',
    comment: 'Добавь Task C: Edge-case guard',
    commitOnApprove: false,
  });
  assert.equal(view.status, 'plan_ready');
  assert.equal(view.checklistProgress?.total, 3);
  assert.equal(env.spawnedCalls.filter((c) => c.workflowKind === 'planner').length, 1);
  assert.equal(env.spawnedCalls.filter((c) => c.workflowKind === 'fast-fix').length, 1);
  const fastFixDisk = await fs.readFile(path.join(repoDir, view.planPath), 'utf8');
  assert.match(fastFixDisk, /Task C: Edge-case guard/);

  // 2. request_replanning returns to planning with owner comment and restarts planner in background
  await env.rpc('handoffTaskEvent', {
    threadId: env.defaultThreadId,
    taskId: view.id,
    revision: view.revision,
    event: 'request_replanning',
    comment: 'Разбей Task A на два отдельных шага',
    commitOnApprove: false,
  });
  view = await env.waitForStatus(
    (v) => v?.status === 'plan_ready' && env.spawnedCalls.filter((c) => c.workflowKind === 'planner').length === 2,
  );
  assert.equal(view.status, 'plan_ready');
  const plannerSpawns = env.spawnedCalls.filter((c) => c.workflowKind === 'planner');
  assert.equal(plannerSpawns.length, 2);
  assert.match(plannerSpawns[1]!.prompt, /Разбей Task A на два отдельных шага/);

  // 3. start_implementation transitions to implementing and returns without blocking on implementer
  holdImplementer = true;
  const startedView = await env.rpc('handoffTaskEvent', {
    threadId: env.defaultThreadId,
    taskId: view.id,
    revision: view.revision,
    event: 'start_implementation',
    comment: null,
    commitOnApprove: false,
  });
  assert.equal(startedView.status, 'implementing');

  // Wait until implementer child is spawned while still active
  for (let i = 0; i < 60 && !implementerChildId; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(implementerChildId, 'implementer child must be spawned');

  const implStatus = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(implStatus.status, 'implementing');

  // Complete implementer child and let background pipeline finish
  const absPlan = path.join(repoDir, view.planPath);
  const planTxt = await fs.readFile(absPlan, 'utf8');
  await fs.writeFile(absPlan, planTxt.replaceAll('- [ ] ', '- [x] '), 'utf8');
  env.completeActiveChild(implementerChildId, 'Implemented v2 plan.');

  const finishedView = await env.waitForStatus((v) => v?.status === 'done');
  assert.equal(
    finishedView.status,
    'done',
    `Expected done in Scenario 3, got ${finishedView.status} (spawns=${JSON.stringify(env.spawnedCalls.map((c) => c.workflowKind))}, completedSources=${JSON.stringify(finishedView.completedSources)}, activeWorkers=${JSON.stringify(finishedView.activeWorkers)}, logs=${JSON.stringify(env.logMessages.slice(-20))})`,
  );
});

// ---------------------------------------------------------------------------
// Scenario 4: blocked_external (dirty_worktree -> recoveryFix -> 429 -> switch model -> retry)
// ---------------------------------------------------------------------------

test('E2E Scenario 4: dirty_worktree -> handoffRecoveryFix -> auto retry, then HTTP 429 -> switch role model -> retry_from_blocked', async (t) => {
  const { repoDir, cleanup } = await createTempGitRepo();
  let implAttempts = 0;

  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    onSpawn: async (call) => {
      if (call.workflowKind === 'planner') {
        return {
          kind: 'complete',
          text: '# Recovery Plan\n\n- [ ] Step 1: Implement\n',
        };
      }
      if (call.workflowKind === 'implementer') {
        implAttempts += 1;
        if (implAttempts === 1) {
          return { kind: 'rate_limit_429', message: 'HTTP 429 rate limit exceeded' };
        }
        const relPlan = extractPlanPathFromPrompt(call.prompt) ?? '.ai-factory/PLAN.md';
        const absPlan = path.join(repoDir, relPlan);
        const content = await fs.readFile(absPlan, 'utf8');
        await fs.writeFile(absPlan, content.replaceAll('- [ ] ', '- [x] '), 'utf8');
        return { kind: 'complete', text: 'Implemented after model switch.' };
      }
      if (call.workflowKind === 'reviewer' || call.workflowKind === 'review-security') {
        return {
          kind: 'complete',
          text: '## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none',
        };
      }
      if (call.workflowKind === 'review-gate') {
        return { kind: 'complete', text: 'SUCCESS' };
      }
      // Recovery fix child thread (no pluginMetadata.workflowKind)
      if (call.title.includes('commit_dirty')) {
        return { kind: 'stay_active' };
      }
      throw new Error(`Unexpected spawn in Scenario 4: title=${call.title} kind=${call.workflowKind}`);
    },
  });

  await env.rpc('setHandoffSettings', {
    projectId: env.projectId,
    scope: 'project',
    patch: {
      autoMode: true,
      explore: false,
      planMode: 'full',
      runPlanImprove: false,
      runPostVerify: false,
      skipReview: false,
    },
  });

  // Create real dirty untracked file before starting task
  await fs.writeFile(path.join(repoDir, 'dirty-wip.ts'), 'export const wip = 1;\n', 'utf8');

  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('Implement feature with dirty repo');

  // 1. Real Git dirty_worktree block
  const dirtyBlockView = await env.waitForStatus((v) => v?.status === 'blocked_external');
  assert.equal(dirtyBlockView.status, 'blocked_external');
  assert.equal(dirtyBlockView.block?.errorCategory, 'dirty_worktree');
  assert.equal(dirtyBlockView.block?.canSwitchModel, false);
  assert.ok(
    dirtyBlockView.block?.dirtyFiles.some((f: { path: string }) => f.path === 'dirty-wip.ts'),
    `Expected dirty-wip.ts in block.dirtyFiles: ${JSON.stringify(dirtyBlockView.block?.dirtyFiles)}`,
  );

  // 2. Call handoffRecoveryFix('commit_dirty')
  const fixingView = await env.rpc('handoffRecoveryFix', {
    threadId: env.defaultThreadId,
    taskId: dirtyBlockView.id,
    revision: dirtyBlockView.revision,
    fixKind: 'commit_dirty',
    targetPaths: ['dirty-wip.ts'],
  });
  assert.equal(fixingView.recoveryFix?.state, 'running');
  assert.equal(fixingView.recoveryFix?.fixKind, 'commit_dirty');
  const fixChildId = fixingView.recoveryFix?.threadId;
  assert.ok(fixChildId);

  // Worker commits dirty-wip.ts in real Git and goes idle -> auto retry_from_blocked!
  runGit(repoDir, ['add', 'dirty-wip.ts']);
  runGit(repoDir, ['commit', '-m', 'chore: commit dirty wip']);
  env.completeActiveChild(fixChildId, 'Committed dirty-wip.ts.');

  await env.h.harness.behavior.emitThreadEvent('thread.idle', {
    thread: makeThreadResponse({
      id: fixChildId,
      projectId: env.projectId,
      environmentId: env.environmentId,
      parentThreadId: env.defaultThreadId,
      status: 'idle',
      runtime: threadRuntime('idle'),
    }),
    lastAssistantText: 'Committed dirty-wip.ts.',
  });

  // 3. Planner succeeded cleanly, then implementer #1 hit HTTP 429 rate_limit
  const rateLimitView = await env.waitForStatus(
    (v) => v?.status === 'blocked_external' && v?.block?.errorCategory === 'rate_limit',
  );
  assert.equal(
    rateLimitView.status,
    'blocked_external',
    `Expected rate_limit block after recovery, got ${rateLimitView.status} (${JSON.stringify(rateLimitView.block)}, spawns=${JSON.stringify(env.spawnedCalls.map((c) => c.workflowKind))}, completedSources=${JSON.stringify(rateLimitView.completedSources)}, activeWorkers=${JSON.stringify(rateLimitView.activeWorkers)}, logs=${JSON.stringify(env.logMessages.slice(-20))})`,
  );
  assert.equal(rateLimitView.block?.errorCategory, 'rate_limit');
  assert.equal(rateLimitView.block?.canSwitchModel, true);
  assert.equal(rateLimitView.block?.failedRole, 'coder');

  // 4. Switch coder role model while paused on blocked_external via setDelegation
  await env.rpc('setDelegation', {
    projectId: env.projectId,
    role: 'implement',
    choice: { mode: 'bb', providerId: 'anthropic', model: 'claude-coder' },
  });

  // 5. Retry from blocked -> next implementer threads.spawn gets anthropic / claude-coder and finishes!
  await env.rpc('handoffTaskEvent', {
    threadId: env.defaultThreadId,
    taskId: rateLimitView.id,
    revision: rateLimitView.revision,
    event: 'retry_from_blocked',
    comment: null,
    commitOnApprove: false,
  });
  const resumedView = await env.waitForStatus((v) => v?.status === 'done');
  assert.equal(resumedView.status, 'done');

  const implSpawns = env.spawnedCalls.filter((c) => c.workflowKind === 'implementer');
  assert.equal(implSpawns.length, 2);
  assert.equal(implSpawns[1]!.providerId, 'anthropic');
  assert.equal(implSpawns[1]!.model, 'claude-coder');
});

// ---------------------------------------------------------------------------
// Unlisted model: BB decides, a refusal stops the task without a retry loop
// ---------------------------------------------------------------------------

for (const refusal of [
  {
    name: 'the provider does not know the model',
    errorInfo: { category: 'bad-request', httpStatusCode: 404, providerCode: null },
    errorCategory: 'model_not_found',
    spawns: 1,
  },
  {
    name: 'the provider fails without saying why',
    errorInfo: { category: 'unknown', httpStatusCode: null, providerCode: 'other' },
    errorCategory: 'unknown',
    spawns: 2,
  },
]) {
  test(`E2E unlisted model: ${refusal.name} -> blocked_external with the BB reason, ${refusal.spawns} spawn(s), no auto retry`, async (t) => {
    const { repoDir, cleanup } = await createTempGitRepo();
    const detail = "There's an issue with the selected model (claude-unlisted-9). It may not exist.";
    const env = await createE2EHarness({
      t,
      repoDir,
      tmpRootCleanup: cleanup,
      onSpawn: () => ({ kind: 'provider_error', detail, errorInfo: refusal.errorInfo }),
    });
    const planner = { providerId: 'anthropic', model: 'claude-unlisted-9', reasoningLevel: null, serviceTier: null };
    const saved = await env.rpc('setHandoffSettings', {
      projectId: env.projectId,
      scope: 'project',
      patch: { autoMode: true, explore: false, planMode: 'full', planner },
    });
    assert.equal(saved.effective.planner.model, 'claude-unlisted-9');

    await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
    await env.pushUserTurn('Implement feature');
    if (refusal.spawns > 1) {
      // The repeat is taken by the coordinator's poll, which the harness does not run by itself.
      await env.waitForStatus((v) => v?.completedSources?.some((s: any) => s.state === 'failed'));
      const service = env.h.harness.behavior.runService('aif-handoff-coordinator');
      t.after(async () => {
        service.controller.abort();
        await service.done;
      });
    }
    const blocked = await env.waitForStatus((v) => v?.status === 'blocked_external');
    assert.equal(blocked.status, 'blocked_external', JSON.stringify(env.logMessages.slice(-20)));
    assert.equal(blocked.block.errorCategory, refusal.errorCategory);
    assert.equal(blocked.block.retryAfter, null);
    assert.equal(blocked.block.canSwitchModel, true);
    assert.equal(blocked.block.providerMessage, `Provider error: ${detail}`);

    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await env.rpc('handoffStatus', { threadId: env.defaultThreadId })).status, 'blocked_external');
    assert.deepEqual(env.spawnedCalls.map((c) => c.model), Array(refusal.spawns).fill('claude-unlisted-9'));

    // The refusal belongs to that model: once the role is switched, it is no longer the reason to show.
    await env.rpc('setHandoffSettings', {
      projectId: env.projectId,
      scope: 'project',
      patch: { planner: { ...planner, model: 'claude-unlisted-10' } },
    });
    const switched = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
    assert.equal(switched.status, 'blocked_external');
    assert.equal(switched.block.providerMessage, undefined);
  });
}

test('E2E skill not found: the cycle stops with the skill and the place, without retries, and goes on after a manual retry', async (t) => {
  const { repoDir, cleanup } = await createTempGitRepo();
  let missing = true;
  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    // The machine that runs the tests may have the skill in its home folder.
    onHostCall: (method) => (method === 'resolveSkillFile' && missing ? { path: null } : undefined),
    onSpawn: () => ({ kind: 'stay_active' }),
  });
  await env.rpc('setHandoffSettings', { projectId: env.projectId, scope: 'project', patch: { autoMode: true, explore: false, planMode: 'full' } });
  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('Implement feature');
  const blocked = await env.waitForStatus((v) => v?.status === 'blocked_external');
  assert.equal(blocked.status, 'blocked_external', JSON.stringify(env.logMessages.slice(-20)));
  assert.equal(blocked.block.errorCategory, 'skill_not_found');
  assert.equal(blocked.block.retryAfter, null);
  const guidance = handoffBlockGuidance(blocked.block);
  assert.equal(guidance.title, 'Скилл не найден');
  assert.match(guidance.summary, /«aif-plan»/);
  assert.ok(guidance.summary.includes(repoDir), guidance.summary);

  const service = env.h.harness.behavior.runService('aif-handoff-coordinator');
  t.after(async () => {
    service.controller.abort();
    await service.done;
  });
  await new Promise((r) => setTimeout(r, 500));
  const still = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(still.status, 'blocked_external');
  assert.equal(env.spawnedCalls.length, 0);

  missing = false;
  await env.rpc('handoffTaskEvent', { threadId: env.defaultThreadId, taskId: still.id, revision: still.revision, event: 'retry_from_blocked' });
  await env.waitForStatus(() => env.spawnedCalls.length > 0);
  assert.equal(env.spawnedCalls.length, 1);
  assert.match(env.spawnedCalls[0]!.agentOnlyText, /read \.codex\/skills\/aif-plan\/SKILL\.md/);
});

test('E2E linked skills: the planner gets the text of a skill behind a link into the shared folder', async (t) => {
  const { tmpRoot, repoDir, cleanup } = await createTempGitRepo();
  const shared = path.join(tmpRoot, 'shared');
  await fs.mkdir(path.join(shared, 'app'), { recursive: true });
  await fs.rename(path.join(repoDir, '.codex'), path.join(shared, 'app', '.codex'));
  await fs.symlink(path.join(shared, 'app', '.codex'), path.join(repoDir, '.codex'), 'junction');
  runGit(repoDir, ['add', '-A']);
  runGit(repoDir, ['commit', '-qm', 'link skills']);
  const env = await createE2EHarness({ t, repoDir, tmpRootCleanup: cleanup, onSpawn: () => ({ kind: 'stay_active' }) });
  await env.h.harness.behavior.setSettings({ trustedAifDirs: shared });
  await env.rpc('setHandoffSettings', { projectId: env.projectId, scope: 'project', patch: { autoMode: true, explore: false, planMode: 'full' } });
  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('Implement feature');
  await env.waitForStatus(() => env.spawnedCalls.length > 0);
  assert.equal(env.spawnedCalls.length, 1, JSON.stringify(env.logMessages.slice(-20)));
  assert.match(env.spawnedCalls[0]!.agentOnlyText, /Skill instructions for aif-plan/);
});

// ---------------------------------------------------------------------------
// Scenario 5: rework in new session + confirmed Stop with 500 -> idle/idle
// ---------------------------------------------------------------------------

test('E2E Scenario 5: done -> request_changes spawns rework in new child thread; stopHandoff handles 500 -> stopping -> idle/idle -> stopped', async (t) => {
  const { repoDir, cleanup } = await createTempGitRepo();
  let holdReworkImplementer = false;
  let reworkChildId: string | null = null;
  let stopAllowed = false;

  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    onStop: async () => {
      if (!stopAllowed) {
        throw Object.assign(new Error('Simulated 500 from threads.stop'), { status: 500 });
      }
    },
    onSpawn: async (call) => {
      if (call.workflowKind === 'planner') {
        return {
          kind: 'complete',
          text: '# Stop & Rework Plan\n\n- [ ] Step 1: Build module\n',
        };
      }
      if (call.workflowKind === 'implementer') {
        if (holdReworkImplementer) {
          reworkChildId = call.id;
          return { kind: 'stay_active' };
        }
        await fs.writeFile(path.join(repoDir, '.ai-factory/PLAN.md'), '# Stop & Rework Plan\n\n- [x] Step 1: Build module\n', 'utf8');
        return { kind: 'complete', text: 'Initial implementation complete.' };
      }
      throw new Error(`Unexpected stage spawn in Scenario 5: ${call.workflowKind}`);
    },
  });

  await env.rpc('setHandoffSettings', {
    projectId: env.projectId,
    scope: 'project',
    patch: {
      autoMode: true,
      explore: false,
      planMode: 'fast',
      runPlanImprove: false,
      runPostVerify: false,
      skipReview: true,
    },
  });

  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('Build module');

  const doneView = await env.waitForStatus((v) => v?.status === 'done');
  assert.equal(doneView.status, 'done');
  const firstImplSpawn = env.spawnedCalls.find((c) => c.workflowKind === 'implementer');
  assert.ok(firstImplSpawn, 'First implementer must have spawned');

  // Request changes from done -> rework in NEW child session (never threads.send into old child)
  holdReworkImplementer = true;
  const sentBefore = env.sentCalls.length;
  await env.rpc('handoffTaskEvent', {
    threadId: env.defaultThreadId,
    taskId: doneView.id,
    revision: doneView.revision,
    event: 'request_changes',
    comment: 'Исправь edge-case',
    commitOnApprove: false,
  });

  for (let i = 0; i < 60 && !reworkChildId; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(reworkChildId, 'Rework implementer must spawn a child thread');
  assert.notEqual(reworkChildId, firstImplSpawn.id, 'Rework must create a NEW child thread, not reuse old');
  assert.equal(env.sentCalls.length, sentBefore, 'Rework must NOT call threads.send into previous child');

  const reworkSpawn = env.spawnedCalls.find((c) => c.id === reworkChildId);
  assert.ok(reworkSpawn);
  assert.match(reworkSpawn.prompt, /REWORK REQUEST/);
  assert.match(reworkSpawn.prompt, /Исправь edge-case/);

  const implementingView = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(implementingView.status, 'implementing');
  assert.equal(implementingView.reworkRequested, true);

  // Stop while active worker is running; threads.stop fails with HTTP 500 first
  const stoppingMode = await env.rpc('stopHandoff', { threadId: env.defaultThreadId, toAif: false });
  assert.equal(stoppingMode.mode, 'stopping');

  const stoppingView = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(stoppingView.stopping, true, 'handoffStatus must report stopping: true when threads.stop returned 500');
  assert.notEqual(stoppingView.status, 'stopped', 'handoffStatus must NOT report stopped before confirmation');
  assert.ok(env.stopCalls.some((c) => c.threadId === reworkChildId && !c.ok));

  // Now allow threads.stop to succeed and transition child to status: idle + runtime.displayStatus: idle
  stopAllowed = true;
  const stoppedView = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(stoppedView.stopping, false);
  assert.equal(stoppedView.status, 'stopped');
  assert.ok(env.stopCalls.some((c) => c.threadId === reworkChildId && c.ok));

  const stoppedMode = await env.rpc('handoffMode', { threadId: env.defaultThreadId });
  assert.equal(stoppedMode.mode, 'stopped');
});

// ---------------------------------------------------------------------------
// Scenario 6: runPostVerify=true preserves reviewIterationCount across Verify
// ---------------------------------------------------------------------------

test('E2E Scenario 6: runPostVerify=true with maxReviewIterations=2 preserves reviewIterationCount and stops at manual review', async (t) => {
  const { repoDir, cleanup } = await createTempGitRepo();
  let implAttempts = 0;

  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    onSpawn: async (call) => {
      if (call.workflowKind === 'planner') {
        return {
          kind: 'complete',
          text: '# Verify Review Counter Plan\n\n- [ ] Step 1: Build module\n',
        };
      }
      if (call.workflowKind === 'plan-checker') {
        return { kind: 'complete', text: 'Plan looks complete and accurate.' };
      }
      if (call.workflowKind === 'implementer') {
        implAttempts += 1;
        assert.ok(implAttempts <= 3, `Expected loop to stop after maxReviewIterations=2, got implementer attempt ${implAttempts}`);
        const relPlan = extractPlanPathFromPrompt(call.prompt) ?? '.ai-factory/PLAN.md';
        const absPlan = path.join(repoDir, relPlan);
        await fs.mkdir(path.dirname(absPlan), { recursive: true });
        await fs.writeFile(absPlan, '# Verify Review Counter Plan\n\n- [x] Step 1: Build module\n', 'utf8');
        await fs.writeFile(path.join(repoDir, 'mod.ts'), `export const attempt = ${implAttempts};\n`, 'utf8');
        return { kind: 'complete', text: `Implementation attempt ${implAttempts} complete.` };
      }
      if (call.workflowKind === 'verifier') {
        return {
          kind: 'complete',
          text: [
            'Verification passed.',
            '```aif-gate-result',
            JSON.stringify({ status: 'pass', blocking: false, blockers: [], summary: 'OK' }),
            '```',
          ].join('\n'),
        };
      }
      if (call.workflowKind === 'reviewer' || call.workflowKind === 'review-security') {
        return {
          kind: 'complete',
          text: `## Blocking Findings\n- [B-${implAttempts}] Missing guard in mod.ts (round ${implAttempts})\n\n## Advisories\n- none\n\n## Previous Findings\n- none`,
        };
      }
      if (call.workflowKind === 'review-gate') {
        return { kind: 'complete', text: `- Resolve B-${implAttempts} missing guard in mod.ts (round ${implAttempts})` };
      }
      throw new Error(`Unexpected stage spawn in Scenario 6: ${call.workflowKind}`);
    },
  });

  await env.rpc('setHandoffSettings', {
    projectId: env.projectId,
    scope: 'project',
    patch: {
      autoMode: true,
      explore: false,
      planMode: 'full',
      runPlanImprove: false,
      runPostVerify: true,
      skipReview: false,
      maxReviewIterations: 2,
    },
  });

  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('Build module');

  // First pass: planner -> implementer (1) -> verifier (1) -> review (1, negative) -> implementing
  const midView = await env.waitForStatus((v) => v?.status === 'implementing' && v?.reviewIterationCount === 1);
  assert.equal(midView.status, 'implementing');
  assert.equal(midView.reviewIterationCount, 1);

  // Second pass: implementer (2) -> verifier (2) -> review (2, negative) -> manual review pause
  await pollAndProcess();
  // Third poll must be a no-op because task is now handed off to human review
  await pollAndProcess();

  const finalView = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(
    finalView.status,
    'review',
    `Expected manual review pause, got ${finalView.status} (spawns=${JSON.stringify(env.spawnedCalls.map((c) => c.workflowKind))})`,
  );
  assert.equal(finalView.reviewIterationCount, 2);
  assert.ok(finalView.manualReview, 'manualReview block must be present after maxReviewIterations');

  const taskRow = env.db
    .prepare('SELECT status, execution_owner, manual_review_required, review_iteration_count FROM tasks WHERE id = ?')
    .get(finalView.id) as {
      status: string;
      execution_owner: string;
      manual_review_required: number;
      review_iteration_count: number;
    };
  assert.equal(taskRow.status, 'review');
  assert.equal(taskRow.execution_owner, 'human');
  assert.equal(taskRow.manual_review_required, 1);
  assert.equal(taskRow.review_iteration_count, 2);

  const count = (kind: string) => env.spawnedCalls.filter((c) => c.workflowKind === kind).length;
  assert.equal(count('implementer'), 2, 'implementer should run exactly twice');
  assert.equal(count('verifier'), 2, 'verifier should run exactly twice');
  // Round 1 parses structured sidecar output directly (reviewContract stops before Raw Code Review);
  // Round 2 omits Previous Findings IDs ("- none" while autoReviewState is preserved), triggering 1 fallback review-gate call.
  assert.equal(count('review-gate'), 1, 'review-gate fallback should run once on round 2');
});

test('Scenario 7: BB 0.51 stop().progress=complete fast-settles stopHandoff and experimental_thread.settled wakes server.ts listener', async (t) => {
  const { repoDir, cleanup } = await createTempGitRepo({
    configYaml: ['language:', '  artifacts: ru', ''].join('\n'),
  });
  let heldChildId: string | null = null;

  const env = await createE2EHarness({
    t,
    repoDir,
    tmpRootCleanup: cleanup,
    onStop: async () => ({ progress: 'complete', status: 'idle' }),
    onSpawn: async (call) => {
      if (call.workflowKind === 'planner') {
        return { kind: 'complete', text: '# Plan\n\n- [ ] Step 1\n' };
      }
      if (call.workflowKind === 'implementer') {
        heldChildId = call.id;
        return { kind: 'stay_active' };
      }
      throw new Error(`Unexpected stage: ${call.workflowKind}`);
    },
  });

  await env.rpc('setHandoffSettings', {
    projectId: env.projectId,
    scope: 'project',
    patch: { autoMode: true, explore: false, planMode: 'fast', runPlanImprove: false, runPostVerify: false, skipReview: true },
  });
  await env.rpc('enableHandoff', { threadId: env.defaultThreadId, previous: null });
  await env.pushUserTurn('Implement scenario 7');

  const implView = await env.waitForStatus((v) => v?.status === 'implementing' && Boolean(heldChildId));
  assert.equal(implView.status, 'implementing');
  assert.ok(heldChildId);

  // Deliver experimental_thread.settled event through host harness while child is active
  await env.h.harness.behavior.emitThreadEvent('experimental_thread.settled', {
    outcome: 'completed',
    thread: makeThreadResponse({
      id: heldChildId,
      projectId: env.projectId,
      environmentId: env.environmentId,
      parentThreadId: env.defaultThreadId,
      status: 'active',
      runtime: threadRuntime('active'),
    }),
    lastAssistantText: null,
  } as any);
  assert.ok(env.h.harness.inspection.logEntries.some(
    (e) => e.level === 'debug' && e.message.includes('Woke child observer via experimental_thread.settled'),
  ));

  // Call stopHandoff -> stop().progress='complete' settles immediately without polling "Child thread not yet settled after stop"
  const stoppedMode = await env.rpc('stopHandoff', { threadId: env.defaultThreadId, toAif: false });
  assert.equal(stoppedMode.mode, 'stopped');
  const stoppedView = await env.rpc('handoffStatus', { threadId: env.defaultThreadId });
  assert.equal(stoppedView.status, 'stopped');
  assert.ok(env.stopCalls.some((c) => c.threadId === heldChildId && c.ok));
  assert.ok(env.h.harness.inspection.logEntries.some(
    (e) => e.level === 'info' && e.message.includes('Fast-confirmed child stop via stop().progress'),
  ));
  assert.ok(!env.h.harness.inspection.logEntries.some(
    (e) => e.message.includes('Child thread not yet settled after stop'),
  ));
});
