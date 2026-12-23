import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import type { PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import type { WideBlockComponent } from '../lib/bb-sdk-compat.ts';
import { rpcContract, type HandoffModeView } from '../src/contract.ts';
import {
  DEFAULT_HANDOFF_SETTINGS,
  DEFAULT_PROJECT_GIT,
  describeModelSelection,
  handoffSettingsViewSchema,
  humanizeModelId,
  type HandoffSettingsView,
} from '../src/handoff/handoff-settings.ts';
import {
  handoffBlockInfoSchema,
  handoffRunViewSchema,
  type HandoffBlockInfo,
  type HandoffRunView,
  type HandoffUiStatus,
  type HandoffWorkerChip,
} from '../src/model.ts';
import { groupWorkerChipsIntoColumns } from '../src/handoff/handoff-recovery-view.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { snapshot, threadScope } from './fixtures.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of [
  'window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node',
  'MutationObserver', 'getComputedStyle', 'CustomEvent', 'Event', 'NodeFilter', 'HTMLInputElement',
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
Object.defineProperty(globalThis, 'requestAnimationFrame', {
  configurable: true,
  value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
});
Object.defineProperty(globalThis, 'cancelAnimationFrame', {
  configurable: true,
  value: (id: number) => clearTimeout(id),
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});

const { loadPluginApp, renderSlot: baseRenderSlot } = await import('@get-bb/plugin-sdk/testing/app');
const { fireEvent, waitFor, within } = await import('@testing-library/react');
const { createElement } = await import('react');
const app = await loadPluginApp(() => import('../src/app.tsx'));
const { PlanDocument } = await import('../src/app.tsx');

const runBanner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
const workflowTab = app.tabs.find(t => t.id === 'workflow')!;
const threadRowMeta = app.threadRowMetadata.find(r => r.id === 'handoff-status')!;

function assertNoUndefinedDeep(value: unknown, pathLabel = 'input'): void {
  assert.notEqual(value, undefined, `${pathLabel} must not be undefined`);
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoUndefinedDeep(item, `${pathLabel}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    assert.notEqual(child, undefined, `${pathLabel}.${key} must not be undefined`);
    assertNoUndefinedDeep(child, `${pathLabel}.${key}`);
  }
}

function renderPanelSlot(
  registration: any,
  props: any,
  options: Parameters<typeof baseRenderSlot>[2] = {},
) {
  const checkedInputs: Array<{ method: string; input: unknown }> = [];
  const wrappedRpc: Record<string, (...args: any[]) => any> = {};
  for (const [method, handler] of Object.entries(options.rpc ?? {})) {
    if (typeof handler !== 'function') continue;
    wrappedRpc[method] = (input: unknown, ...rest: unknown[]) => {
      assertNoUndefinedDeep(input, `rpc.${method}.input`);
      checkedInputs.push({ method, input });
      return (handler as (...args: any[]) => any)(input, ...rest);
    };
  }
  const slot = baseRenderSlot(registration, props, {
    ...options,
    experimental_rpcContract: rpcContract,
    rpc: wrappedRpc,
  });
  return Object.assign(slot, { checkedInputs });
}

function assertAllRpcCallsClean(slot: ReturnType<typeof renderPanelSlot>) {
  for (const call of slot.inspection.rpcCalls) {
    assertNoUndefinedDeep(call.input, `rpcCalls.${call.method}.input`);
  }
}

function makeMode(patch: Partial<HandoffModeView> = {}): HandoffModeView {
  return {
    mode: 'active',
    activation: 'act_1',
    interview: false,
    research: null,
    reason: null,
    planner: null,
    previous: null,
    localAif: null,
    ...patch,
  };
}

function makeBlock(patch: Partial<HandoffBlockInfo> = {}): HandoffBlockInfo {
  return handoffBlockInfoSchema.parse({
    errorCategory: 'unknown',
    blockedFromStatus: 'implementing',
    failedStage: 'implementer',
    failedRole: 'coder',
    blockedReason: 'Выполнение остановлено для вмешательства пользователя.',
    retryAfter: null,
    retryCount: 1,
    canRetry: true,
    canSwitchModel: true,
    dirtyFiles: [],
    branch: null,
    hungCommand: null,
    gateBlockers: [],
    ...patch,
  });
}

function makeWorker(patch: Partial<HandoffWorkerChip> = {}): HandoffWorkerChip {
  return {
    attemptId: 'att_1',
    stage: 'implementer',
    role: 'coder',
    threadId: 'thr_worker_1',
    state: 'sent',
    modelLabel: 'gpt-5.4',
    taskLabel: null,
    round: 1,
    reason: null,
    ...patch,
  };
}

function makeRun(patch: Partial<HandoffRunView> = {}): HandoffRunView {
  return handoffRunViewSchema.parse({
    id: 'task_handoff_1',
    threadId: 'thr_run',
    projectId: 'proj_test',
    environmentId: 'env_test',
    hostId: 'host_test',
    status: 'implementing',
    revision: 3,
    stopping: false,
    autoMode: true,
    isFix: false,
    plannerMode: 'full',
    planPath: '.ai-factory/plans/feature.md',
    branchName: 'feature/task-1',
    reworkRequested: false,
    runPlanImprove: true,
    runPostVerify: true,
    skipReview: false,
    exploreEnabled: true,
    checklistProgress: { completed: 1, total: 3 },
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    verifyFixAttempt: 0,
    verifyMaxFixAttempts: 2,
    question: null,
    grillingStallKind: null,
    summary: null,
    permittedActions: [],
    block: null,
    manualReview: null,
    recoveryFix: null,
    activeWorkers: [],
    completedSources: [],
    ...patch,
  });
}

function makeSettingsView(patch: Partial<HandoffSettingsView> = {}): HandoffSettingsView {
  return handoffSettingsViewSchema.parse({
    effective: { ...DEFAULT_HANDOFF_SETTINGS },
    overrides: {},
    inheritedVerify: 'normal',
    inheritedGit: { ...DEFAULT_PROJECT_GIT },
    gitInherited: true,
    issues: [],
    permissions: {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    },
    ...patch,
  });
}

function baseComposerRpc(
  getRun: () => HandoffRunView | null,
  getMode: () => HandoffModeView = () => makeMode(),
  extra: Record<string, (...args: any[]) => any> = {},
) {
  return {
    aifMode: () => ({ projectId: 'proj_test', on: false, configured: true }),
    handoffMode: () => getMode(),
    handoffStatus: () => getRun(),
    handoffOriginLink: () => null,
    ...extra,
  };
}

test('HandoffRunCard stepper renders all 12 HandoffUiStatus states accurately and never marks Done on blocked_external', async () => {
  const cases: Array<{
    status: HandoffUiStatus;
    mode?: HandoffModeView;
    runPatch?: Partial<HandoffRunView>;
    expectedActiveLabel: string | null;
    expectedBadge: RegExp;
    doneChecked: boolean;
  }> = [
    {
      status: 'grilling',
      runPatch: { question: 'Какую базу данных использовать?' },
      expectedActiveLabel: 'Исследование',
      expectedBadge: /^Ждёт ответа$/,
      doneChecked: false,
    },
    { status: 'backlog', expectedActiveLabel: 'План', expectedBadge: /Запуск…/, doneChecked: false },
    { status: 'planning', expectedActiveLabel: 'План', expectedBadge: /Работает в фоне/, doneChecked: false },
    { status: 'improve', expectedActiveLabel: 'План', expectedBadge: /Работает в фоне/, doneChecked: false },
    {
      status: 'plan_ready',
      runPatch: { autoMode: true },
      expectedActiveLabel: 'План',
      expectedBadge: /Работает в фоне/,
      doneChecked: false,
    },
    {
      status: 'plan_ready',
      runPatch: { autoMode: false, permittedActions: ['start_implementation'] },
      expectedActiveLabel: 'План',
      expectedBadge: /План готов · ждёт решения/,
      doneChecked: false,
    },
    { status: 'implementing', expectedActiveLabel: 'Код', expectedBadge: /Работает в фоне/, doneChecked: false },
    { status: 'verify', expectedActiveLabel: 'Проверка', expectedBadge: /Работает в фоне/, doneChecked: false },
    {
      status: 'review',
      runPatch: { reviewIterationCount: 2, manualReview: { required: false, handoffReason: null, iteration: 2, maxIterations: 3, blockingFindings: [] } },
      expectedActiveLabel: 'Ревью',
      expectedBadge: /^Работает в фоне · Review 2\/3$/,
      doneChecked: false,
    },
    {
      status: 'done',
      runPatch: { permittedActions: ['approve_done', 'request_changes'], summary: 'Все задачи выполнены.' },
      expectedActiveLabel: 'Готово',
      expectedBadge: /^Готово$/,
      doneChecked: false,
    },
    {
      status: 'verified',
      mode: makeMode({ mode: 'active' }),
      runPatch: { summary: 'Подтверждено пользователем.' },
      expectedActiveLabel: null,
      expectedBadge: /^Подтверждено$/,
      doneChecked: true,
    },
    {
      status: 'blocked_external',
      runPatch: {
        permittedActions: ['retry_from_blocked'],
        block: makeBlock({ errorCategory: 'timeout', blockedFromStatus: 'implementing', failedStage: 'implementer' }),
      },
      expectedActiveLabel: 'Код',
      expectedBadge: /Пауза · нужно решение/,
      doneChecked: false,
    },
    {
      status: 'stopped',
      mode: makeMode({ mode: 'stopped' }),
      runPatch: { activeWorkers: [], completedSources: [makeWorker({ state: 'completed', stage: 'implementer' })] },
      expectedActiveLabel: 'Код',
      expectedBadge: /^Остановлен$/,
      doneChecked: false,
    },
  ];

  for (const tc of cases) {
    const run = makeRun({ status: tc.status, ...(tc.runPatch ?? {}) });
    const mode = tc.mode ?? makeMode();
    const slot = renderPanelSlot(runBanner, {}, {
      pluginId: 'aif-chat',
      composer: { scope: threadScope('thr_run') },
      rpc: baseComposerRpc(() => run, () => mode),
    });
    try {
      const card = within(await slot.findByRole('region', { name: 'Run Handoff' }));
      const badges = await card.findAllByText(tc.expectedBadge);
      assert.ok(badges.length >= 1, `expected badge for ${tc.status}`);
      const stepper = await card.findByRole('list', { name: 'Этапы Handoff' });
      const steps = within(stepper).getAllByRole('listitem');
      const activeSteps = steps.filter(li => li.getAttribute('aria-current') === 'step');

      if (tc.expectedActiveLabel === null) {
        assert.equal(activeSteps.length, 0, `${tc.status} must not highlight a single active step`);
        assert.ok(steps.every(li => li.textContent?.includes('✓')), `${tc.status} marks all steps complete`);
      } else {
        assert.equal(activeSteps.length, 1, `${tc.status} must have 1 active step`);
        assert.ok(activeSteps[0].textContent?.includes(tc.expectedActiveLabel), `${tc.status} active step`);
        assert.equal(activeSteps[0].textContent?.includes('✓'), false, `${tc.status} active step must not have checkmark`);
      }

      const doneStep = steps.find(li => li.textContent?.includes('Готово'))!;
      assert.ok(doneStep, `Готово step present for ${tc.status}`);
      assert.equal(doneStep.textContent?.includes('✓'), tc.doneChecked, `${tc.status} Готово checkmark`);

      if (tc.status === 'blocked_external') {
        const planStep = steps.find(li => li.textContent?.includes('План'))!;
        assert.ok(planStep.textContent?.includes('✓'), 'steps before blockedFromStatus keep checkmark');
      }
      assertAllRpcCallsClean(slot);
    } finally {
      slot.lifecycle.unmount();
    }
  }
});

test('worker chips hide raw threadId in label, keep full title on button and truncate span, and navigate split', async () => {
  const run = makeRun({
    status: 'implementing',
    activeWorkers: [
      makeWorker({
        attemptId: 'att_active',
        stage: 'implementer',
        role: 'coder',
        threadId: 'thr_worker_impl_999',
        modelLabel: 'gpt-5.4',
        taskLabel: 'Task 2',
        reason: 'выполняет правку',
      }),
    ],
    completedSources: [
      makeWorker({
        attemptId: 'att_done',
        stage: 'planner',
        role: 'planner',
        threadId: 'thr_worker_plan_888',
        state: 'completed',
        modelLabel: 'claude-opus-4-6',
        taskLabel: null,
        reason: null,
      }),
    ],
  });

  const slot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => run),
  });
  try {
    const activeBtn = await slot.findByRole('button', { name: /Код · Task 2/ });
    assert.equal(activeBtn.textContent?.includes('thr_'), false, 'visible chip label must not show raw thr_');
    assert.equal(activeBtn.textContent?.includes('GPT-5.4'), true, 'visible worker row renders clean humanized model name');
    assert.match(activeBtn.title, /thr_worker_impl_999/);
    assert.match(activeBtn.title, /Код · Task 2/);
    assert.match(activeBtn.title, /gpt-5\.4/);
    assert.match(activeBtn.title, /выполняет правку/);

    const truncates = [...activeBtn.querySelectorAll('span.truncate')] as HTMLElement[];
    assert.equal(truncates.length, 3);
    assert.equal(truncates[0].title, 'Код · Task 2');
    assert.equal(truncates[1].title, 'выполняет правку');
    assert.equal(truncates[2].textContent, 'GPT-5.4');

    fireEvent.click(activeBtn);
    assert.deepEqual(slot.inspection.navigateCalls[0], {
      method: 'toThread',
      threadId: 'thr_worker_impl_999',
      options: { split: true },
    });

    fireEvent.click(slot.getByText('Пройденные шаги · 1'));
    const historyList = await slot.findByRole('list', { name: 'Хронология исполнителей' });
    const doneBtn = within(historyList).getByRole('button', { name: /^Планировщик$/ });
    assert.equal(doneBtn.textContent?.includes('thr_'), false, 'history row must not show raw thr_');
    assert.match(doneBtn.title, /thr_worker_plan_888/);
    assert.match(doneBtn.title, /Планировщик/);
    assert.match(doneBtn.title, /claude-opus-4-6/);
    assert.equal(historyList.textContent?.includes('Claude Opus 4.6'), true);

    fireEvent.click(doneBtn);
    assert.deepEqual(slot.inspection.navigateCalls[1], {
      method: 'toThread',
      threadId: 'thr_worker_plan_888',
      options: { split: true },
    });
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
  }
});

test('coding sub-workers render compact labels and stack parallel layers vertically in columns', async () => {
  const chips: HandoffWorkerChip[] = [
    makeWorker({
      attemptId: 'att_plan_1',
      stage: 'planner',
      role: 'planner',
      threadId: 'thr_plan_1',
      parentThreadId: null,
      state: 'cancelled',
      modelLabel: 'antigravity-pool · gemini-4-neon',
      startedAt: 1000,
      endedAt: null,
    }),
    makeWorker({
      attemptId: 'att_plan_2',
      stage: 'planner',
      role: 'planner',
      threadId: 'thr_plan_2',
      parentThreadId: null,
      state: 'completed',
      modelLabel: 'antigravity-pool · gemini-4-neon',
      startedAt: 2000,
      endedAt: null,
    }),
    makeWorker({
      attemptId: 'att_impl_1',
      stage: 'implementer',
      role: 'coder',
      threadId: 'thr_impl_1',
      parentThreadId: null,
      state: 'completed',
      modelLabel: 'antigravity-pool · gemini-4-hydrogen',
      startedAt: 3000,
      endedAt: null,
    }),
    makeWorker({
      attemptId: 'sub:thr_task_1',
      stage: 'coder-worker',
      role: 'coder',
      threadId: 'thr_task_1',
      parentThreadId: 'thr_impl_1',
      state: 'completed',
      modelLabel: 'antigravity-pool',
      taskLabel: '1',
      startedAt: 3100,
      endedAt: 3500,
    }),
    makeWorker({
      attemptId: 'sub:thr_task_2',
      stage: 'coder-worker',
      role: 'coder',
      threadId: 'thr_task_2',
      parentThreadId: 'thr_impl_1',
      state: 'completed',
      modelLabel: 'antigravity-pool',
      taskLabel: '2',
      startedAt: 4000,
      endedAt: 5000,
    }),
    makeWorker({
      attemptId: 'sub:thr_task_3',
      stage: 'coder-worker',
      role: 'coder',
      threadId: 'thr_task_3',
      parentThreadId: 'thr_impl_1',
      state: 'completed',
      modelLabel: 'antigravity-pool',
      taskLabel: '3',
      startedAt: 4100,
      endedAt: 4900,
    }),
    makeWorker({
      attemptId: 'sub:thr_task_4',
      stage: 'coder-worker',
      role: 'coder',
      threadId: 'thr_task_4',
      parentThreadId: 'thr_impl_1',
      state: 'completed',
      modelLabel: 'antigravity-pool',
      taskLabel: '4',
      startedAt: 5200,
      endedAt: 5800,
    }),
  ];

  const grouped = groupWorkerChipsIntoColumns(chips);
  assert.deepEqual(
    grouped.map(col => col.map(c => c.attemptId)),
    [
      ['att_plan_1'],
      ['att_plan_2'],
      ['att_impl_1'],
      ['sub:thr_task_1'],
      ['sub:thr_task_2', 'sub:thr_task_3'],
      ['sub:thr_task_4'],
    ],
  );

  const run = makeRun({
    status: 'review',
    activeWorkers: [],
    completedSources: chips,
  });

  const slot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => run),
  });
  try {
    fireEvent.click(await slot.findByText('Пройденные шаги · 7'));
    await slot.findByText('Хронология шагов Handoff');
    const historyList = await slot.findByRole('list', { name: 'Хронология исполнителей' });
    assert.ok(within(historyList).getByText('Кодер · задачи #1–4'));
    const branchesBtn = within(historyList).getByRole('button', { name: '4 ветки' });
    fireEvent.click(branchesBtn);
    for (const label of ['Кодер #1', 'Кодер #2', 'Кодер #3', 'Кодер #4']) {
      assert.ok(within(historyList).getByRole('button', { name: label }));
    }
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
  }
});

test('Typed Recovery dirty_worktree lists files with titles, runs commit_dirty immediately, and gates stash/discard behind 2-step confirmation', async () => {
  const fixCalls: any[] = [];
  const run = makeRun({
    status: 'blocked_external',
    permittedActions: ['retry_from_blocked'],
    block: makeBlock({
      errorCategory: 'dirty_worktree',
      blockedFromStatus: 'implementing',
      canSwitchModel: false,
      dirtyFiles: [
        { path: 'src/nested/deep/component.tsx', staged: false, unstaged: true, untracked: false },
        { path: 'scratch.log', staged: false, unstaged: false, untracked: true },
      ],
    }),
  });

  const slot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => run, () => makeMode(), {
      handoffRecoveryFix: (input: any) => {
        fixCalls.push(input);
        return { ...run, recoveryFix: { threadId: 'thr_fix_1', fixKind: input.fixKind, label: 'Fix', state: 'running', error: null } };
      },
    }),
  });
  try {
    const filesBox = await slot.findByLabelText('Изменённые файлы');
    const fileSpans = [...filesBox.querySelectorAll('span.truncate')] as HTMLElement[];
    assert.deepEqual(fileSpans.map(s => s.title), ['src/nested/deep/component.tsx', 'scratch.log']);
    assert.equal((fileSpans[0].parentElement as HTMLElement).title, 'src/nested/deep/component.tsx (modified)');
    assert.equal((fileSpans[1].parentElement as HTMLElement).title, 'scratch.log (untracked)');

    const stashBtn = slot.getByRole('button', { name: 'Убрать в git stash' });
    fireEvent.click(stashBtn);
    assert.equal(fixCalls.length, 0, 'destructive stash requires confirmation');
    await slot.findByRole('button', { name: 'Подтвердить: Убрать в git stash' });
    fireEvent.click(slot.getByRole('button', { name: 'Отмена' }));
    assert.equal(slot.queryByRole('button', { name: 'Подтвердить: Убрать в git stash' }), null);

    fireEvent.click(slot.getByRole('button', { name: 'Убрать в git stash' }));
    fireEvent.click(await slot.findByRole('button', { name: 'Подтвердить: Убрать в git stash' }));
    await waitFor(() => assert.equal(fixCalls.length, 1));
    assert.deepEqual(fixCalls[0], {
      threadId: 'thr_run',
      taskId: run.id,
      revision: run.revision,
      fixKind: 'stash_dirty',
      targetPaths: ['src/nested/deep/component.tsx', 'scratch.log'],
    });

    fireEvent.click(slot.getByRole('button', { name: 'Откатить грязные файлы' }));
    assert.equal(fixCalls.length, 1, 'destructive discard requires confirmation');
    fireEvent.click(await slot.findByRole('button', { name: 'Подтвердить: Откатить грязные файлы' }));
    await waitFor(() => assert.equal(fixCalls.length, 2));
    assert.equal(fixCalls[1].fixKind, 'discard_dirty');

    fireEvent.click(slot.getByRole('button', { name: 'Закоммитить изменения через агента' }));
    await waitFor(() => assert.equal(fixCalls.length, 3));
    assert.equal(fixCalls[2].fixKind, 'commit_dirty');
    assert.deepEqual(fixCalls[2].targetPaths, ['src/nested/deep/component.tsx', 'scratch.log']);
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
  }
});

test('Typed Recovery rate_limit and model_not_found expose inline failedRole picker and save+retry flow', async () => {
  const futureIso = new Date(Date.now() + 45_000).toISOString();
  const rateLimitRun = makeRun({
    status: 'blocked_external',
    permittedActions: ['retry_from_blocked'],
    block: makeBlock({
      errorCategory: 'rate_limit',
      blockedFromStatus: 'implementing',
      failedStage: 'implementer',
      failedRole: 'coder',
      retryAfter: futureIso,
      canSwitchModel: true,
    }),
  });
  const taskEvents: any[] = [];
  const rateSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => rateLimitRun, () => makeMode(), {
      handoffSettings: () => makeSettingsView(),
      handoffTaskEvent: (input: any) => {
        taskEvents.push(input);
        return { ...rateLimitRun, status: 'implementing', block: null };
      },
    }),
  });
  try {
    await rateSlot.findByText(/Автоповтор через \d+ с/);
    const roleBtn = await rateSlot.findByRole('button', { name: 'Модель роли: Кодер' });
    assert.equal(roleBtn.getAttribute('aria-expanded'), 'false');
    fireEvent.click(rateSlot.getByRole('button', { name: 'Сменить модель роли (Кодер) и повторить' }));
    assert.equal(roleBtn.getAttribute('aria-expanded'), 'true');
    await rateSlot.findByTestId('bb-provider-model-picker');

    fireEvent.click(rateSlot.getByRole('button', { name: 'Повторить сейчас' }));
    await waitFor(() => assert.equal(taskEvents.length, 1));
    assert.equal(taskEvents[0].event, 'retry_from_blocked');
    assertAllRpcCallsClean(rateSlot);
  } finally {
    rateSlot.lifecycle.unmount();
  }

  const savedSettings: any[] = [];
  const retryEvents: any[] = [];
  const notFoundRun = makeRun({
    status: 'blocked_external',
    permittedActions: ['retry_from_blocked'],
    block: makeBlock({
      errorCategory: 'model_not_found',
      blockedFromStatus: 'review',
      failedStage: 'reviewer',
      failedRole: 'reviewer',
      retryAfter: null,
      canSwitchModel: true,
    }),
  });
  const notFoundSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => notFoundRun, () => makeMode(), {
      handoffSettings: () => makeSettingsView(),
      setHandoffSettings: (input: any) => {
        savedSettings.push(input);
        return makeSettingsView();
      },
      handoffTaskEvent: (input: any) => {
        retryEvents.push(input);
        return { ...notFoundRun, status: 'review', block: null };
      },
    }),
  });
  try {
    const reviewerBtn = await notFoundSlot.findByRole('button', { name: 'Модель роли: Проверяющий (Review)' });
    assert.equal(reviewerBtn.getAttribute('aria-expanded'), 'true');
    const picker = within(await notFoundSlot.findByTestId('bb-provider-model-picker'));
    fireEvent.change(picker.getByLabelText('Provider ID'), { target: { value: 'codex' } });
    fireEvent.change(picker.getByLabelText('Model'), { target: { value: 'gpt-5.4' } });
    fireEvent.change(picker.getByLabelText('Reasoning level'), { target: { value: 'high' } });
    fireEvent.click(picker.getByRole('button', { name: 'Apply execution selection' }));

    fireEvent.click(notFoundSlot.getByRole('button', { name: 'Сохранить модель и повторить' }));
    await waitFor(() => assert.equal(retryEvents.length, 1));
    assert.deepEqual(savedSettings[0], {
      threadId: 'thr_run',
      scope: 'task',
      patch: {
        reviewer: {
          providerId: 'codex',
          model: 'gpt-5.4',
          reasoningLevel: 'high',
          serviceTier: null,
        },
      },
    });
    assert.equal(retryEvents[0].event, 'retry_from_blocked');
    assertAllRpcCallsClean(notFoundSlot);
  } finally {
    notFoundSlot.lifecycle.unmount();
  }
});

test('Typed Recovery renders branch_drift, worker_stalled hungCommand, and verify_blocking_gate blockers', async () => {
  const fixCalls: any[] = [];
  const branchRun = makeRun({
    status: 'blocked_external',
    permittedActions: ['retry_from_blocked'],
    block: makeBlock({
      errorCategory: 'branch_drift',
      blockedFromStatus: 'implementing',
      canSwitchModel: false,
      branch: { expected: 'feature/task-1', actual: 'main' },
      blockedReason: 'Текущая ветка не совпадает.',
    }),
  });
  const branchSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => branchRun, () => makeMode(), {
      handoffRecoveryFix: (input: any) => {
        fixCalls.push(input);
        return branchRun;
      },
    }),
  });
  try {
    await branchSlot.findByText(/Ожидалась ветка «feature\/task-1», текущая — «main»/);
    fireEvent.click(branchSlot.getByRole('button', { name: 'Вернуть ветку «feature/task-1» через агента' }));
    await waitFor(() => assert.equal(fixCalls.length, 1));
    assert.equal(fixCalls[0].fixKind, 'restore_branch');
    assert.deepEqual(fixCalls[0].targetPaths, []);
    assertAllRpcCallsClean(branchSlot);
  } finally {
    branchSlot.lifecycle.unmount();
  }

  const stalledRun = makeRun({
    status: 'blocked_external',
    permittedActions: ['retry_from_blocked'],
    block: makeBlock({
      errorCategory: 'worker_stalled',
      blockedFromStatus: 'implementing',
      hungCommand: 'npm test -- --watch',
      blockedReason: 'Тред не отвечает 10 минут.',
    }),
  });
  const stalledSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => stalledRun, () => makeMode(), {
      handoffSettings: () => makeSettingsView(),
    }),
  });
  try {
    await stalledSlot.findByText('npm test -- --watch', { selector: 'code' });
    assert.ok(stalledSlot.getAllByText(/Зависшая команда:/).length >= 1);
    assertAllRpcCallsClean(stalledSlot);
  } finally {
    stalledSlot.lifecycle.unmount();
  }

  const gateEvents: any[] = [];
  const gateRun = makeRun({
    status: 'blocked_external',
    permittedActions: ['retry_from_blocked'],
    block: makeBlock({
      errorCategory: 'verify_blocking_gate',
      blockedFromStatus: 'verify',
      failedStage: 'verifier',
      failedRole: 'verifier',
      gateBlockers: [
        { id: 'B1', severity: 'error', file: 'server.ts', summary: 'Missing input validation' },
      ],
    }),
  });
  const gateSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => gateRun, () => makeMode(), {
      handoffSettings: () => makeSettingsView(),
      handoffTaskEvent: (input: any) => {
        gateEvents.push(input);
        return gateRun;
      },
    }),
  });
  try {
    await gateSlot.findByText('[B1]');
    await gateSlot.findByText('server.ts');
    await gateSlot.findByText(/Missing input validation/);
    assert.ok(gateSlot.container.querySelector('.aif-handoff-markdown'), 'expected gate blocker summary to render via BB Markdown');
    fireEvent.change(gateSlot.getByLabelText('Комментарий к восстановлению'), { target: { value: 'Исправь валидацию' } });
    fireEvent.click(gateSlot.getByRole('button', { name: 'Отправить в доработку кодеру' }));
    await waitFor(() => assert.equal(gateEvents.length, 1));
    assert.equal(gateEvents[0].event, 'retry_from_blocked');
    assert.equal(gateEvents[0].comment, 'Исправь валидацию');

    fireEvent.click(gateSlot.getByRole('button', { name: 'Перезапустить Verify' }));
    await waitFor(() => assert.equal(gateEvents.length, 2));
    assert.equal(gateEvents[1].event, 'retry_from_blocked');
    assertAllRpcCallsClean(gateSlot);
  } finally {
    gateSlot.lifecycle.unmount();
  }
});

test('plan_ready, done, review manual gate, and grilling stall quick actions dispatch expected RPCs and preserve draft', async () => {
  const events: any[] = [];
  const enabledCalls: any[] = [];

  const readyRun = makeRun({
    status: 'plan_ready',
    autoMode: false,
    permittedActions: ['start_implementation', 'fast_fix', 'request_replanning'],
  });
  const readySlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => readyRun, () => makeMode(), {
      handoffTaskEvent: (input: any) => {
        events.push(input);
        return readyRun;
      },
    }),
  });
  try {
    const fastFixBtn = await readySlot.findByRole('button', { name: 'Исправить план (Fast Fix)' }) as HTMLButtonElement;
    const replanBtn = readySlot.getByRole('button', { name: 'Вернуть на планирование' }) as HTMLButtonElement;
    assert.equal(fastFixBtn.disabled, true);
    assert.equal(replanBtn.disabled, true);

    fireEvent.change(readySlot.getByLabelText('Комментарий к плану'), { target: { value: 'Добавь тест на 404' } });
    assert.equal(fastFixBtn.disabled, false);
    fireEvent.click(fastFixBtn);
    await waitFor(() => assert.equal(events.length, 1));
    assert.equal(events[0].event, 'fast_fix');
    assert.equal(events[0].comment, 'Добавь тест на 404');

    fireEvent.change(readySlot.getByLabelText('Комментарий к плану'), { target: { value: 'Нужен другой подход' } });
    fireEvent.click(replanBtn);
    await waitFor(() => assert.equal(events.length, 2));
    assert.equal(events[1].event, 'request_replanning');
    assert.equal(events[1].comment, 'Нужен другой подход');

    fireEvent.click(readySlot.getByRole('button', { name: 'Начать реализацию' }));
    await waitFor(() => assert.equal(events.length, 3));
    assert.equal(events[2].event, 'start_implementation');
    assert.equal(events[2].comment, null);
    assertAllRpcCallsClean(readySlot);
  } finally {
    readySlot.lifecycle.unmount();
  }

  events.length = 0;
  const doneRun = makeRun({
    status: 'done',
    permittedActions: ['approve_done', 'request_changes'],
    summary: '**Готово** к проверке.\n\n| Пункт | Статус |\n|---|---|\n| Тесты | OK |',
  });
  const doneSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_run'),
      selection: { providerId: 'codex', model: 'gpt-5.4', reasoningLevel: 'high' },
    },
    rpc: baseComposerRpc(() => doneRun, () => makeMode(), {
      handoffTaskEvent: (input: any) => {
        events.push(input);
        return doneRun;
      },
      enableHandoff: (input: any) => {
        enabledCalls.push(input);
        return makeMode({ mode: 'armed' });
      },
    }),
  });
  try {
    const commitCheckbox = await doneSlot.findByRole('checkbox', { name: 'Создать коммит при подтверждении' });
    const doneMd = doneSlot.container.querySelector('.aif-handoff-markdown');
    assert.ok(doneMd, 'expected done summary to render via BB Markdown');
    assert.match(doneMd.textContent ?? '', /\*\*Готово\*\* к проверке\./);
    fireEvent.click(commitCheckbox);
    fireEvent.click(doneSlot.getByRole('button', { name: 'Подтвердить результат' }));
    await waitFor(() => assert.equal(events.length, 1));
    assert.equal(events[0].event, 'approve_done');
    assert.equal(events[0].commitOnApprove, true);

    fireEvent.change(doneSlot.getByLabelText('Комментарий к результату'), { target: { value: 'Поправь типы' } });
    fireEvent.click(doneSlot.getByRole('button', { name: 'Запросить изменения' }));
    await waitFor(() => assert.equal(events.length, 2));
    assert.equal(events[1].event, 'request_changes');
    assert.equal(events[1].comment, 'Поправь типы');

    fireEvent.click(doneSlot.getByRole('button', { name: 'Повторить цикл Handoff' }));
    await waitFor(() => assert.equal(enabledCalls.length, 1));
    assert.equal(events[2].event, 'approve_done');
    assert.equal(enabledCalls[0].threadId, 'thr_run');
    assert.equal(enabledCalls[0].previous.model, 'gpt-5.4');
    assertAllRpcCallsClean(doneSlot);
  } finally {
    doneSlot.lifecycle.unmount();
  }

  events.length = 0;
  const reviewRun = makeRun({
    status: 'review',
    permittedActions: ['request_review_changes', 'complete_review'],
    manualReview: {
      required: true,
      handoffReason: 'max_iterations',
      iteration: 3,
      maxIterations: 3,
      blockingFindings: [{ id: 'R1', source: 'code_review', text: '**Null deref in handler**\nCheck guard in `api/leads/route.ts`' }],
    },
  });
  const reviewSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run') },
    rpc: baseComposerRpc(() => reviewRun, () => makeMode(), {
      handoffTaskEvent: (input: any) => {
        events.push(input);
        return reviewRun;
      },
    }),
  });
  try {
    await reviewSlot.findByText('Ждёт решения');
    await reviewSlot.findByText('R1');
    await reviewSlot.findByText('Null deref in handler');
    await reviewSlot.findByText('api/leads/route.ts');
    assert.ok(reviewSlot.container.querySelector('.aif-handoff-markdown'), 'expected review finding body to render via BB Markdown');
    fireEvent.click(reviewSlot.getByRole('button', { name: 'Отправить на доработку' }));
    await waitFor(() => assert.equal(events.length, 1));
    assert.equal(events[0].event, 'request_review_changes');
    fireEvent.click(reviewSlot.getByRole('button', { name: 'Принять без доработки' }));
    await waitFor(() => assert.equal(events.length, 2));
    assert.equal(events[1].event, 'complete_review');
    assertAllRpcCallsClean(reviewSlot);
  } finally {
    reviewSlot.lifecycle.unmount();
  }

  const grillingRun = makeRun({
    status: 'grilling',
    grillingStallKind: 'missing_brief_or_question',
  });
  const grillingSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run'), text: 'Черновик следующей задачи' },
    rpc: baseComposerRpc(() => grillingRun, () => makeMode({ mode: 'grilling' })),
  });
  try {
    fireEvent.click(await grillingSlot.findByRole('button', { name: 'Завершить интервью и собрать план' }));
    await waitFor(() => assert.equal(grillingSlot.inspection.composer.submits.length, 1));
    assert.equal(grillingSlot.inspection.composer.text, 'Черновик следующей задачи');
    assertAllRpcCallsClean(grillingSlot);
  } finally {
    grillingSlot.lifecycle.unmount();
  }
});

test('useActionLock prevents double synchronous clicks, displays RPC errors in alert, and unlocks in finally', async () => {
  for (const scenario of [
    {
      status: 'plan_ready' as const,
      autoMode: false,
      permittedActions: ['start_implementation'] as const,
      buttonName: 'Начать реализацию',
      expectedEvent: 'start_implementation',
    },
    {
      status: 'done' as const,
      autoMode: true,
      permittedActions: ['approve_done'] as const,
      buttonName: 'Подтвердить результат',
      expectedEvent: 'approve_done',
    },
  ]) {
    let calls = 0;
    let rejectFirst!: (err: Error) => void;
    const run = makeRun({
      status: scenario.status,
      autoMode: scenario.autoMode,
      permittedActions: [...scenario.permittedActions],
    });
    const slot = renderPanelSlot(runBanner, {}, {
      pluginId: 'aif-chat',
      composer: { scope: threadScope('thr_run') },
      rpc: baseComposerRpc(() => run, () => makeMode(), {
        handoffTaskEvent: (input: any) => {
          calls++;
          assert.equal(input.event, scenario.expectedEvent);
          if (calls === 1) {
            return new Promise((_resolve, reject) => {
              rejectFirst = reject;
            });
          }
          return run;
        },
      }),
    });
    try {
      const btn = await slot.findByRole('button', { name: scenario.buttonName }) as HTMLButtonElement;
      fireEvent.click(btn);
      fireEvent.click(btn);
      assert.equal(
        slot.inspection.rpcCalls.filter(c => c.method === 'handoffTaskEvent').length,
        1,
        `${scenario.expectedEvent}: two synchronous clicks must send only 1 RPC call`,
      );
      await waitFor(() => assert.equal(calls, 1));
      await waitFor(() => assert.equal(btn.disabled, true));

      rejectFirst(new Error('Revision conflict on server'));
      const alert = await slot.findByRole('alert');
      assert.match(alert.textContent!, /Revision conflict on server/);
      await waitFor(() => assert.equal(btn.disabled, false));

      fireEvent.click(btn);
      await waitFor(() => assert.equal(calls, 2));
      assertAllRpcCallsClean(slot);
    } finally {
      slot.lifecycle.unmount();
    }
  }
});

test('HandoffSettingsForm respects granular permissions flags, shows lockReason, and saves role changes', async () => {
  const s = snapshot();
  s.actions = workflowActions(s);
  const lockReason = 'Структура цикла и режим плана зафиксированы для текущего Run; модели ролей доступны для смены на паузе.';
  const settingsCalls: any[] = [];
  let currentSettings = makeSettingsView({
    permissions: {
      canEditRoles: true,
      canEditPlanMode: false,
      canEditCycle: false,
      lockReason,
    },
  });

  const slot = renderPanelSlot(workflowTab as any, { threadId: 'thr_run', environment: { id: 'env_test' } }, {
    rpc: {
      status: () => s,
      delegation: () => ({
        choice: { mode: 'self' },
        research: { mode: 'self' },
        research2: { mode: 'self' },
        research3: { mode: 'self' },
        verify: { mode: 'self' },
        review: { mode: 'self' },
        checkersEnabled: { verify: true, review: true },
        configured: true,
        foreign: null,
        error: null,
        providers: [{ id: 'codex', name: 'Codex' }],
        defaults: null,
        appliedDefaults: null,
        children: [],
      }),
      workflowMode: () => ({
        projectId: 'proj_test',
        mode: 'handoff',
        scopeKey: 'project:proj_test',
        scopeLevel: 'project',
        scopeLabel: 'demo',
        inherited: false,
        projectMode: 'handoff',
      }),
      handoffSettings: () => currentSettings,
      setHandoffSettings: (input: any) => {
        settingsCalls.push(input);
        currentSettings = makeSettingsView({
          ...currentSettings,
          effective: { ...currentSettings.effective, ...input.patch },
        });
        return currentSettings;
      },
      chipScoring: () => ({
        connection: null,
        enabled: false,
        suggestFromContext: false,
        source: 'manual',
        catalogName: null,
        catalogAvailable: false,
        catalogNames: [],
        manualKeySet: false,
        lastError: null,
        lastScoredAt: null,
        lastRequestAt: null,
      }),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const cycle = within(await slot.findByRole('region', { name: 'Цикл Handoff' }));
    const statusCallout = await cycle.findByRole('status');
    assert.equal(statusCallout.textContent, lockReason);

    const planGroup = within(cycle.getByRole('group', { name: 'Уровень плана' }));
    for (const btn of planGroup.getAllByRole('button') as HTMLButtonElement[]) {
      assert.equal(btn.disabled, true);
    }
    const controlGroup = within(cycle.getByRole('group', { name: 'Управление' }));
    for (const btn of controlGroup.getAllByRole('button') as HTMLButtonElement[]) {
      assert.equal(btn.disabled, true);
    }

    fireEvent.click(cycle.getByRole('button', { name: /^Explore/ }));
    assert.equal(cycle.queryByRole('button', { name: 'Модель исследования' }), null, 'Explore must not render a dead model picker');
    assert.ok(
      cycle.getByText(/выполняются прямо в текущем чате на выбранной в нём модели/),
      'Explore must explain that it runs in the current chat on its selected model',
    );

    fireEvent.click(cycle.getByRole('button', { name: /^Improve/ }));
    const improveToggle = cycle.getByRole('checkbox', { name: /Включить Improve/ }) as HTMLInputElement;
    assert.equal(improveToggle.disabled, true);
    assert.ok(
      cycle.getByRole('checkbox', { name: /Субагенты на этапах цикла/ }),
      'useSubagents toggle must accurately describe full-cycle subagents',
    );

    fireEvent.click(cycle.getByRole('button', { name: /^Git/ }));
    const gitGroup = within(cycle.getByRole('group', { name: 'Источник настроек Git' }));
    for (const btn of gitGroup.getAllByRole('button') as HTMLButtonElement[]) {
      assert.equal(btn.disabled, true);
    }

    const plannerBtn = cycle.getByRole('button', { name: 'Планировщик' }) as HTMLButtonElement;
    assert.equal(plannerBtn.disabled, false);
    fireEvent.click(plannerBtn);
    const picker = within(await cycle.findByTestId('bb-provider-model-picker'));
    fireEvent.change(picker.getByLabelText('Provider ID'), { target: { value: 'codex' } });
    fireEvent.change(picker.getByLabelText('Model'), { target: { value: 'gpt-5.4' } });
    fireEvent.click(picker.getByRole('button', { name: 'Apply execution selection' }));

    fireEvent.click(cycle.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.equal(settingsCalls.length, 1));
    assert.deepEqual(settingsCalls[0], {
      threadId: 'thr_run',
      scope: 'project',
      patch: {
        planner: {
          providerId: 'codex',
          model: 'gpt-5.4',
          reasoningLevel: 'high',
          serviceTier: null,
        },
      },
    });
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
    window.sessionStorage.clear();
  }
});

test('Handoff settings Checks section edits reviewStrategy and runSecurityAudit and hides securityModel when audit is off', async () => {
  const s = snapshot();
  s.actions = workflowActions(s);
  const settingsCalls: any[] = [];
  let currentSettings = makeSettingsView({
    effective: {
      ...DEFAULT_HANDOFF_SETTINGS,
      reviewStrategy: 'closure_first',
      runSecurityAudit: true,
      fixerStrongModel: { providerId: 'pi', model: 'openai-codex/gpt-6.2-astra', reasoningLevel: 'high', serviceTier: null },
      verifyMaxFixAttempts: 3,
      fixEscalateAfter: 3,
      maxReviewIterations: 3,
    },
  });

  const slot = renderPanelSlot(workflowTab as any, { threadId: 'thr_checks', environment: { id: 'env_test' } }, {
    rpc: {
      status: () => s,
      delegation: () => ({
        choice: { mode: 'self' },
        research: { mode: 'self' },
        research2: { mode: 'self' },
        research3: { mode: 'self' },
        verify: { mode: 'self' },
        review: { mode: 'self' },
        foreign: null,
        error: null,
        providers: [],
        defaults: null,
        handoffDefaults: null,
      }),
      workflowMode: () => ({
        mode: 'handoff',
        scopeKey: 'project:proj_test',
        scopeLevel: 'project',
        scopeLabel: 'demo',
        inherited: false,
        projectMode: 'handoff',
      }),
      handoffSettings: () => currentSettings,
      setHandoffSettings: (input: any) => {
        settingsCalls.push(input);
        currentSettings = makeSettingsView({
          ...currentSettings,
          effective: { ...currentSettings.effective, ...input.patch },
        });
        return currentSettings;
      },
      chipScoring: () => ({
        connection: null,
        enabled: false,
        suggestFromContext: false,
        source: 'manual',
        catalogName: null,
        catalogAvailable: false,
        catalogNames: [],
        manualKeySet: false,
        lastError: null,
        lastScoredAt: null,
        lastRequestAt: null,
      }),
    },
  });

  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const cycle = within(await slot.findByRole('region', { name: 'Цикл Handoff' }));

    fireEvent.click(await cycle.findByRole('button', { name: /^Параметры цикла/ }));

    // L1->L2 threshold warning appears when fixerStrongModel is set and fixEscalateAfter >= verify/review caps
    fireEvent.click(await cycle.findByRole('button', { name: /^Исправления/ }));
    assert.ok(cycle.getByText(/Фиксер L2 не успеет включиться в основном цикле/));
    const escalateGuideBtn = cycle.getByRole('button', { name: 'Справка: Попыток L1 до L2' });
    assert.equal(escalateGuideBtn.getAttribute('aria-expanded'), 'false');
    fireEvent.click(escalateGuideBtn);
    assert.equal(escalateGuideBtn.getAttribute('aria-expanded'), 'true');
    const verifyGroup = within(cycle.getByRole('group', { name: 'Повторные проверки Verify' }));
    assert.equal(verifyGroup.getByRole('button', { name: 'Всегда полная' }).getAttribute('aria-pressed'), 'true');
    fireEvent.click(verifyGroup.getByRole('button', { name: 'Две полные → остаток' }));
    assert.ok(cycle.getByText(/Показывает, после какой попытки внутри общего лимита/));

    fireEvent.click(await cycle.findByRole('button', { name: /^Проверки/ }));
    const strategyGroup = within(cycle.getByRole('group', { name: 'Режим повторного ревью' }));
    assert.ok(strategyGroup.getByRole('button', { name: 'Сначала закрытие' }));
    assert.ok(strategyGroup.getByRole('button', { name: 'Поиск → закрытие' }));
    fireEvent.click(strategyGroup.getByRole('button', { name: 'Поиск → закрытие' }));
    assert.ok(cycle.getByText(/Круги 1–2 ищут ошибки и чинят их/));

    // Expandable guide on security audit explains when to enable vs skip
    const secGuideBtn = cycle.getByRole('button', { name: 'Справка: Аудит безопасности (/aif-security-checklist)' });
    fireEvent.click(secGuideBtn);
    assert.ok(cycle.getByText(/Для публичных сайтов, серверов, API/));

    // Security model picker is visible while audit is enabled
    assert.ok(cycle.getByRole('button', { name: 'Аудитор безопасности' }));
    const secToggle = cycle.getByRole('checkbox', { name: /Аудит безопасности/ }) as HTMLInputElement;
    assert.equal(secToggle.checked, true);
    fireEvent.click(secToggle);
    assert.equal(cycle.queryByRole('button', { name: 'Аудитор безопасности' }), null);

    fireEvent.click(cycle.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.equal(settingsCalls.length, 1));
    assert.deepEqual(settingsCalls[0].patch, {
      reviewStrategy: 'search_then_close',
      runSecurityAudit: false,
      verifyStrategy: 'closure_after_second',
    });
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
    window.sessionStorage.clear();
  }
});

test('describeModelSelection and StageModelRow render native ProviderIcon, human-readable model names, and Russian reasoning labels', async () => {
  assert.equal(humanizeModelId('gemini-4-neon'), 'Gemini 4 Neon');
  assert.equal(humanizeModelId('openai-codex/gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(humanizeModelId('claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(humanizeModelId('swe-2-1-medium'), 'SWE 2.1 Medium');

  const catalog = {
    pi: {
      id: 'pi',
      name: 'Pi',
      logoUrl: 'https://bb.test/pi.svg',
      models: { 'openai-codex/gpt-6.2-sol': 'openai-codex/gpt-6.2-sol' },
    },
    'antigravity-pool': {
      id: 'antigravity-pool',
      name: 'Antigravity Pool',
      iconGlyph: 'sparkles',
      iconTint: { light: '#4f46e5', dark: '#818cf8' },
      models: { 'gemini-4-neon': 'Gemini 4 Neon' },
    },
  };

  const piDisplay = describeModelSelection(
    { providerId: 'pi', model: 'openai-codex/gpt-6.2-sol', reasoningLevel: 'high', serviceTier: null },
    catalog,
  );
  assert.equal(piDisplay.modelLabel, 'GPT-6.2 Sol');
  assert.equal(piDisplay.reasoningLabel, 'Высокое');
  assert.equal(piDisplay.tooltip, 'Pi · GPT-6.2 Sol · Высокое (openai-codex/gpt-6.2-sol)');

  const s = snapshot();
  s.actions = workflowActions(s);
  const settingsView = makeSettingsView({
    effective: {
      ...DEFAULT_HANDOFF_SETTINGS,
      reviewer: { providerId: 'pi', model: 'openai-codex/gpt-6.2-sol', reasoningLevel: 'high', serviceTier: null },
      securityModel: { providerId: 'antigravity-pool', model: 'gemini-4-neon', reasoningLevel: 'high', serviceTier: null },
    },
    providerDisplay: catalog,
  });

  const slot = renderPanelSlot(workflowTab as any, { threadId: 'thr_model_display', environment: { id: 'env_display' } }, {
    rpc: {
      status: () => s,
      delegation: () => ({
        choice: { mode: 'self' },
        research: { mode: 'self' },
        research2: { mode: 'self' },
        research3: { mode: 'self' },
        verify: { mode: 'self' },
        review: { mode: 'self' },
        checkersEnabled: { verify: true, review: true },
        configured: true,
        foreign: null,
        error: null,
        providers: [],
        children: [],
        defaults: null,
        handoffDefaults: null,
        appliedDefaults: null,
      }),
      workflowMode: () => ({
        projectId: 'proj_test',
        mode: 'handoff',
        scopeKey: 'project:proj_test',
        scopeLevel: 'project',
        scopeLabel: 'demo',
        inherited: false,
        projectMode: 'handoff',
      }),
      handoffSettings: () => settingsView,
      chipScoring: () => ({
        connection: null,
        enabled: false,
        suggestFromContext: false,
        source: 'manual',
        catalogName: null,
        catalogAvailable: false,
        catalogNames: [],
        manualKeySet: false,
        lastError: null,
        lastScoredAt: null,
        lastRequestAt: null,
      }),
    },
  });

  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const cycle = within(await slot.findByRole('region', { name: 'Цикл Handoff' }));
    fireEvent.click(await cycle.findByRole('button', { name: /^Параметры цикла/ }));
    fireEvent.click(await cycle.findByRole('button', { name: /^Проверки/ }));

    const reviewerBtn = cycle.getByRole('button', { name: 'Проверяющий (Review)' });
    assert.match(reviewerBtn.textContent!, /GPT-6\.2 Sol Высокое/);
    assert.doesNotMatch(reviewerBtn.textContent!, /openai-codex/);
    const piIcon = reviewerBtn.querySelector('[data-provider-kind="agent"][data-provider-id="pi"]');
    assert.ok(piIcon, 'expected ProviderIcon for pi');
    assert.equal(piIcon.getAttribute('data-provider-logo'), 'https://bb.test/pi.svg');

    const secBtn = cycle.getByRole('button', { name: 'Аудитор безопасности' });
    assert.match(secBtn.textContent!, /Gemini 4 Neon Высокое/);
    assert.doesNotMatch(secBtn.textContent!, /antigravity-pool/);
    const agIcon = secBtn.querySelector('[data-provider-kind="agent"][data-provider-id="antigravity-pool"]');
    assert.ok(agIcon, 'expected ProviderIcon for antigravity-pool');
    assert.equal(agIcon.getAttribute('data-provider-glyph'), 'sparkles');
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
    window.sessionStorage.clear();
  }
});

test('HandoffOriginBeaconCard replaces stale stopped Handoff card, imports summary, and HandoffRunCard shows back-link to origin thread', async () => {
  // 1) Origin thread with stale stopped local Handoff shows compact live beacon instead of «Handoff · Остановлен»
  let importedAt: string | null = null;
  const importCalls: any[] = [];
  const makeLink = (patch: Record<string, unknown> = {}) => ({
    originThreadId: 'thr_origin',
    handoffThreadId: 'thr_hoff_live',
    taskId: 'task_live',
    planPath: '.ai-factory/plans/webhooks.md',
    planTitle: 'Webhooks & Telegram',
    verifyOnly: false,
    status: 'implementing',
    stopping: false,
    branchName: 'feature/webhooks',
    checklistProgress: { completed: 4, total: 11 },
    reviewIterationCount: 0,
    maxReviewIterations: 3,
    needsAttention: false,
    attentionReason: null,
    blockingCount: 0,
    summary: null,
    importedAt,
    canImportSummary: false,
    updatedAt: '2026-12-11T01:00:00.000Z',
    ...patch,
  });

  const runningSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_origin') },
    rpc: baseComposerRpc(
      () => makeRun({ status: 'stopped' }),
      () => makeMode({ mode: 'stopped' }),
      { handoffOriginLink: () => makeLink() },
    ),
  });
  try {
    await runningSlot.findByText('Handoff в работе · Реализация (4/11)');
    assert.equal(runningSlot.queryByText('Handoff · Остановлен'), null);
    fireEvent.click(runningSlot.getByRole('button', { name: 'Открыть рядом' }));
    assert.deepEqual(runningSlot.inspection.navigateCalls, [
      { method: 'toThread', threadId: 'thr_hoff_live', options: { split: true } },
    ]);
    assertAllRpcCallsClean(runningSlot);
  } finally {
    runningSlot.lifecycle.unmount();
  }

  // 2) Finished Handoff shows «Открыть отчёт» and «Забрать итог в этот чат», updating to «✓ В чате» after import
  const doneSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_origin') },
    rpc: baseComposerRpc(
      () => null,
      () => makeMode({ mode: 'off' }),
      {
        handoffOriginLink: () => makeLink({
          status: 'done',
          checklistProgress: { completed: 11, total: 11 },
          summary: '**Готово**',
          canImportSummary: true,
          importedAt,
        }),
        handoffImportSummary: (input: any) => {
          importCalls.push(input);
          importedAt = '2026-12-11T01:05:00.000Z';
          return { ok: true, sent: true, importedAt };
        },
      },
    ),
  });
  try {
    await doneSlot.findByText('Handoff завершил план · Готово');
    assert.ok(doneSlot.getByRole('button', { name: 'Открыть отчёт' }));
    fireEvent.click(doneSlot.getByRole('button', { name: 'Забрать итог в этот чат' }));
    await waitFor(() => assert.equal(importCalls.length, 1));
    assert.deepEqual(importCalls[0], { threadId: 'thr_origin', handoffThreadId: 'thr_hoff_live' });
    await doneSlot.findByText('✓ В чате');
    assert.ok(doneSlot.getByRole('button', { name: 'Обновить итог' }));
    assertAllRpcCallsClean(doneSlot);
  } finally {
    doneSlot.lifecycle.unmount();
  }

  // 3) Handoff thread itself exposes «Исходный чат» back-link in footer
  const hoffSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_hoff_live') },
    rpc: baseComposerRpc(
      () => makeRun({ status: 'implementing', originThreadId: 'thr_origin' }),
      () => makeMode({ mode: 'active' }),
    ),
  });
  try {
    const backBtn = await hoffSlot.findByRole('button', { name: 'Исходный чат' });
    fireEvent.click(backBtn);
    assert.deepEqual(hoffSlot.inspection.navigateCalls, [
      { method: 'toThread', threadId: 'thr_origin', options: { split: true } },
    ]);
    assertAllRpcCallsClean(hoffSlot);
  } finally {
    hoffSlot.lifecycle.unmount();
  }
});

test('HandoffRunCard renders commit running/failed states, paused resume button, and verify rework action accurately', async () => {
  // 1) done + commit running -> pill «Создаётся коммит…», approval buttons hidden/locked server-side
  const committingSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_commit_run') },
    rpc: baseComposerRpc(
      () => makeRun({
        status: 'done',
        permittedActions: [],
        commit: { status: 'running', sha: null, error: null, defaultOnApprove: true },
        activeWorkers: [{
          attemptId: 'call_commit_1',
          stage: 'commit',
          role: 'coder',
          threadId: 'thr_commit_child',
          state: 'sent',
          modelLabel: 'codex · gpt-5.4',
          taskLabel: 'commit',
          round: 1,
          reason: null,
        }],
      }),
      () => makeMode({ mode: 'active' }),
    ),
  });
  try {
    await committingSlot.findByText('Создаётся коммит…');
    assert.equal(committingSlot.queryByRole('button', { name: 'Подтвердить результат' }), null);
    assert.equal(committingSlot.queryByRole('button', { name: 'Запросить изменения' }), null);
    assertAllRpcCallsClean(committingSlot);
  } finally {
    committingSlot.lifecycle.unmount();
  }

  // 2) done + commit failed -> pill «Ошибка коммита» + Повторить коммит / Подтвердить без коммита
  const commitEvents: any[] = [];
  const failedCommitSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_commit_fail') },
    rpc: baseComposerRpc(
      () => makeRun({
        status: 'done',
        permittedActions: ['approve_done', 'request_changes'],
        commit: { status: 'failed', sha: null, error: 'pre-commit hook rejected', defaultOnApprove: true },
      }),
      () => makeMode({ mode: 'active' }),
      {
        handoffTaskEvent: async (input: any) => {
          commitEvents.push(input);
          return makeRun({ status: 'verified' });
        },
      },
    ),
  });
  try {
    await failedCommitSlot.findByText('Ошибка коммита');
    await failedCommitSlot.findByText('pre-commit hook rejected');
    fireEvent.click(failedCommitSlot.getByRole('button', { name: 'Повторить коммит' }));
    await waitFor(() => assert.equal(commitEvents.length, 1));
    assert.equal(commitEvents[0].event, 'approve_done');
    assert.equal(commitEvents[0].commitOnApprove, true);

    fireEvent.click(failedCommitSlot.getByRole('button', { name: 'Подтвердить без коммита' }));
    await waitFor(() => assert.equal(commitEvents.length, 2));
    assert.equal(commitEvents[1].event, 'approve_done');
    assert.equal(commitEvents[1].commitOnApprove, false);
    assertAllRpcCallsClean(failedCommitSlot);
  } finally {
    failedCommitSlot.lifecycle.unmount();
  }

  // 3) paused active stage -> amber «На паузе» + «Возобновить» dispatching resume_paused
  const pauseEvents: any[] = [];
  const pausedSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_paused_stage') },
    rpc: baseComposerRpc(
      () => makeRun({
        status: 'implementing',
        paused: true,
        permittedActions: ['resume_paused'],
      }),
      () => makeMode({ mode: 'active' }),
      {
        handoffTaskEvent: async (input: any) => {
          pauseEvents.push(input);
          return makeRun({ status: 'implementing', paused: false });
        },
      },
    ),
  });
  try {
    await pausedSlot.findByText('На паузе');
    fireEvent.click(pausedSlot.getByRole('button', { name: 'Возобновить' }));
    await waitFor(() => assert.equal(pauseEvents.length, 1));
    assert.equal(pauseEvents[0].event, 'resume_paused');
    assertAllRpcCallsClean(pausedSlot);
  } finally {
    pausedSlot.lifecycle.unmount();
  }

  // 4) verify_blocking_gate with request_verify_rework dispatches real rework transition to implementing
  const reworkEvents: any[] = [];
  const verifyReworkSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_verify_rework') },
    rpc: baseComposerRpc(
      () => makeRun({
        status: 'blocked_external',
        permittedActions: ['retry_from_blocked', 'request_verify_rework'],
        block: makeBlock({
          errorCategory: 'verify_blocking_gate',
          blockedFromStatus: 'verify',
          failedStage: 'verifier',
          failedRole: 'verifier',
          blockedReason: 'Verify stage returned a blocking gate result.',
        }),
      }),
      () => makeMode({ mode: 'active' }),
      {
        handoffTaskEvent: async (input: any) => {
          reworkEvents.push(input);
          return makeRun({ status: 'implementing' });
        },
      },
    ),
  });
  try {
    const reworkBtn = await verifyReworkSlot.findByRole('button', { name: 'Отправить в доработку кодеру' });
    fireEvent.click(reworkBtn);
    await waitFor(() => assert.equal(reworkEvents.length, 1));
    assert.equal(reworkEvents[0].event, 'request_verify_rework');
    assertAllRpcCallsClean(verifyReworkSlot);
  } finally {
    verifyReworkSlot.lifecycle.unmount();
  }
});

test('ComposerRunCard hides stopped Handoff card when user switched to AI Factory mode (no duplicate banners) and uses RotateCcw icon', async () => {
  // 1) Stopped Handoff + AI Factory ON with needsActivation -> only orange AI Factory banner renders
  const switchedSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_switched_to_aif') },
    rpc: baseComposerRpc(
      () => makeRun({ status: 'stopped', permittedActions: [] }),
      () => makeMode({ mode: 'stopped' }),
      {
        aifMode: () => ({ projectId: 'proj_test', on: true, configured: true, needsActivation: true }),
      },
    ),
  });
  try {
    await switchedSlot.findByText('AI Factory подключён к треду');
    assert.equal(switchedSlot.queryByText('Handoff · Остановлен'), null);
    assertAllRpcCallsClean(switchedSlot);
  } finally {
    switchedSlot.lifecycle.unmount();
  }

  // 2) Stopped Handoff with AI Factory OFF -> stopped card remains visible and refresh button uses RotateCcw
  const stoppedOnlySlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_stopped_only') },
    rpc: baseComposerRpc(
      () => makeRun({ status: 'stopped', permittedActions: [] }),
      () => makeMode({ mode: 'stopped' }),
      {
        aifMode: () => ({ projectId: 'proj_test', on: false, configured: true, needsActivation: false }),
      },
    ),
  });
  try {
    await stoppedOnlySlot.findByText('Handoff · Остановлен');
    const refreshBtn = stoppedOnlySlot.getByRole('button', { name: 'Обновить статус Handoff' });
    assert.ok(refreshBtn);
    assert.equal(refreshBtn.querySelector('[data-icon="RefreshCw"]'), null);
    assertAllRpcCallsClean(stoppedOnlySlot);
  } finally {
    stoppedOnlySlot.lifecycle.unmount();
  }
});

test('HandoffRunCard offers Вернуть задачу on armed when resumableTask exists and Новый цикл Handoff on paused stage', async () => {
  const enableCalls: any[] = [];
  const armedSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_armed_resumable'),
      selection: { providerId: 'antigravity-pool', model: 'gemini-4-neon', reasoningLevel: 'high' },
    },
    rpc: baseComposerRpc(
      () => null,
      () => makeMode({
        mode: 'armed',
        resumableTask: { id: 'task_prev_1', status: 'implementing', title: 'Modernize project-folders' },
      }),
      {
        enableHandoff: async (input: any) => {
          enableCalls.push(input);
          return makeMode({ mode: 'active', resumableTask: null });
        },
      },
    ),
  });
  try {
    const restoreBtn = await armedSlot.findByRole('button', { name: 'Вернуть задачу · Реализация' });
    fireEvent.click(restoreBtn);
    await waitFor(() => assert.equal(enableCalls.length, 1));
    assert.equal(enableCalls[0].forceNew, false);
    assertAllRpcCallsClean(armedSlot);
  } finally {
    armedSlot.lifecycle.unmount();
  }

  const pausedFreshCalls: any[] = [];
  const pausedSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_paused_fresh'),
      selection: { providerId: 'antigravity-pool', model: 'gemini-4-neon', reasoningLevel: 'high' },
    },
    rpc: baseComposerRpc(
      () => makeRun({ status: 'implementing', paused: true, permittedActions: ['resume_paused'] }),
      () => makeMode({ mode: 'active' }),
      {
        enableHandoff: async (input: any) => {
          pausedFreshCalls.push(input);
          return makeMode({ mode: 'armed' });
        },
      },
    ),
  });
  try {
    await pausedSlot.findByRole('button', { name: 'Возобновить' });
    fireEvent.click(pausedSlot.getByRole('button', { name: 'Новый цикл Handoff' }));
    await waitFor(() => assert.equal(pausedFreshCalls.length, 1));
    assert.equal(pausedFreshCalls[0].forceNew, true);
    assertAllRpcCallsClean(pausedSlot);
  } finally {
    pausedSlot.lifecycle.unmount();
  }
});

test('PlanDocument wraps in wideBlockComponent when available and falls back to plain section when null (BB 0.51)', async () => {
  const MockWideBlock: WideBlockComponent = ({ fit, children }) =>
    createElement('div', { 'data-mock-wide-block': fit }, children);

  const baseProps = {
    code: '# Demo Plan\n\n- [ ] Step 1',
    language: 'aif-plan',
    status: 'closed' as const,
    index: 0,
    message: { id: 'msg_pd_1', threadId: 'thr_pd_1', turnId: 'turn_pd_1', projectId: 'proj_test' },
    Original: () => '# Demo Plan\n\n- [ ] Step 1',
  };

  // BB 0.52 path: rendered inside WideBlock with fit="content", retry works after failure
  let wideAttempts = 0;
  const wideSlot = renderPanelSlot(
    { component: PlanDocument },
    { ...baseProps, wideBlockComponent: MockWideBlock },
    {
      rpc: {
        planDocument: () => {
          wideAttempts += 1;
          if (wideAttempts === 1) throw new Error('disk full');
          return { path: '.ai-factory/plans/demo.md', seq: 10, hash: 'a'.repeat(64), environmentId: 'env_test' };
        },
      },
    },
  );
  try {
    const retryBtn = await wideSlot.findByRole('button', { name: 'Повторить сохранение' });
    assert.ok(wideSlot.getByRole('alert').textContent!.includes('disk full'));
    const wrapper = wideSlot.container.querySelector('[data-mock-wide-block="content"]');
    assert.ok(wrapper, 'PlanDocument must wrap section inside wideBlockComponent(fit="content")');
    const section = wrapper.querySelector('section[data-aif-plan-document="true"]');
    assert.ok(section, 'section[data-aif-plan-document="true"] must sit inside wideBlockComponent');

    fireEvent.click(retryBtn);
    await wideSlot.findByText('Открыть файл плана');
    assert.equal(wideAttempts, 2);
    assertAllRpcCallsClean(wideSlot);
  } finally {
    wideSlot.lifecycle.unmount();
  }

  // BB 0.51 fallback path: wideBlockComponent={null} renders plain <section> with identical save/retry markup
  let plainAttempts = 0;
  const plainSlot = renderPanelSlot(
    { component: PlanDocument },
    { ...baseProps, wideBlockComponent: null },
    {
      rpc: {
        planDocument: () => {
          plainAttempts += 1;
          if (plainAttempts === 1) throw new Error('disk full');
          return { path: '.ai-factory/plans/demo.md', seq: 10, hash: 'a'.repeat(64), environmentId: 'env_test' };
        },
      },
    },
  );
  try {
    const retryBtn = await plainSlot.findByRole('button', { name: 'Повторить сохранение' });
    assert.ok(plainSlot.getByRole('alert').textContent!.includes('disk full'));
    assert.equal(plainSlot.container.querySelector('[data-mock-wide-block]'), null);
    assert.equal(plainSlot.container.querySelector('[data-wide-block]'), null);
    assert.equal(plainSlot.container.firstElementChild?.tagName, 'SECTION');
    assert.equal(plainSlot.container.firstElementChild?.getAttribute('data-aif-plan-document'), 'true');

    fireEvent.click(retryBtn);
    await plainSlot.findByText('Открыть файл плана');
    assert.equal(plainAttempts, 2);
    assertAllRpcCallsClean(plainSlot);
  } finally {
    plainSlot.lifecycle.unmount();
  }
});

test('WorkflowPanel renders EnvironmentStatusBanner for BB 0.52 metadata while keeping WorkflowCard visible and omits banner on BB 0.51', async () => {
  const s = snapshot();
  s.actions = workflowActions(s);
  const settingsView = makeSettingsView();
  const baseRpc = {
    status: () => s,
    delegation: () => ({
      choice: { mode: 'self' },
      research: { mode: 'self' },
      research2: { mode: 'self' },
      research3: { mode: 'self' },
      verify: { mode: 'self' },
      review: { mode: 'self' },
      checkersEnabled: { verify: true, review: true },
      configured: true,
      foreign: null,
      error: null,
      providers: [],
      children: [],
      defaults: null,
      handoffDefaults: null,
      appliedDefaults: null,
    }),
    workflowMode: () => ({
      projectId: 'proj_test',
      mode: 'aif',
      scopeKey: 'project:proj_test',
      scopeLevel: 'project',
      scopeLabel: 'demo',
      inherited: false,
      projectMode: 'aif',
    }),
    handoffSettings: () => settingsView,
    chipScoring: () => ({
      connection: null,
      enabled: false,
      suggestFromContext: false,
      source: 'manual',
      catalogName: null,
      catalogAvailable: false,
      catalogNames: [],
      manualKeySet: false,
      lastError: null,
      lastScoredAt: null,
      lastRequestAt: null,
    }),
  };

  const makeEnvState = (workspaceTag: string | undefined, unavailableLabel: string | null | undefined) => ({
    status: 'ready' as const,
    environment: {
      id: 'env_banner_1',
      projectId: 'proj_test',
      hostId: 'host_1',
      kind: 'local' as const,
      lifecycle: { phase: 'active' as const, retireAt: null, teardown: null },
      managed: false,
      mergeBaseBranch: null,
      name: 'demo',
      path: '/tmp/demo',
      status: 'ready' as const,
      statusMessage: null,
      updatedAt: 1,
      workspaceProvisionType: null,
      label: 'Working locally',
      host: null,
      ...(workspaceTag !== undefined ? { workspaceTag } : {}),
      ...(unavailableLabel !== undefined ? { unavailableLabel } : {}),
    } as any,
  });

  // 1) BB 0.52 with unavailableLabel + workspaceTag: renders banner and preserves cached WorkflowCard
  const unavailableSlot = renderPanelSlot(
    workflowTab as any,
    { threadId: 'thr_env_unavailable', environment: { id: 'env_banner_1' } },
    {
      environments: { env_banner_1: makeEnvState('repo/feature-x', 'Offline') },
      rpc: baseRpc,
    },
  );
  try {
    const banner = await unavailableSlot.findByRole('status');
    assert.equal(banner.getAttribute('data-aif-env-status'), 'unavailable');
    assert.ok(banner.textContent!.includes('Offline'));
    assert.ok(banner.textContent!.includes('repo/feature-x'));
    assert.ok(unavailableSlot.container.querySelector('[data-aif-env-tag="true"]'));
    // WorkflowCard remains visible alongside the banner
    await unavailableSlot.findByRole('region', { name: 'AI Factory workflow' });
    await unavailableSlot.findByRole('tab', { name: /Навигация/ });
    await unavailableSlot.findByRole('tab', { name: /Настройки/ });
    assertAllRpcCallsClean(unavailableSlot);
  } finally {
    unavailableSlot.lifecycle.unmount();
    window.sessionStorage.clear();
  }

  // 2) BB 0.51 fallback: workspaceTag & unavailableLabel omitted -> zero extra banner, WorkflowCard visible
  const legacySlot = renderPanelSlot(
    workflowTab as any,
    { threadId: 'thr_env_legacy', environment: { id: 'env_banner_1' } },
    {
      environments: { env_banner_1: makeEnvState(undefined, undefined) },
      rpc: baseRpc,
    },
  );
  try {
    await legacySlot.findByRole('region', { name: 'AI Factory workflow' });
    await legacySlot.findByRole('tab', { name: /Навигация/ });
    assert.equal(legacySlot.container.querySelector('[data-aif-env-status]'), null);
    assert.equal(legacySlot.container.querySelector('[data-aif-env-tag]'), null);
    assertAllRpcCallsClean(legacySlot);
  } finally {
    legacySlot.lifecycle.unmount();
    window.sessionStorage.clear();
  }
});

test('EnvironmentStatusBanner stays hidden when healthy and renders inside the workflow section below the header', async () => {
  const s = snapshot();
  s.actions = workflowActions(s);
  const baseRpc = {
    status: () => s,
    delegation: () => ({
      choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
      verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
      configured: true, foreign: null, error: null, providers: [], children: [],
      defaults: null, handoffDefaults: null, appliedDefaults: null,
    }),
    workflowMode: () => ({
      projectId: 'proj_test', mode: 'aif', scopeKey: 'project:proj_test',
      scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'aif',
    }),
    handoffSettings: () => makeSettingsView(),
    chipScoring: () => ({
      connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null,
      catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null,
    }),
  };
  const makeEnvState = (workspaceTag: string | undefined, unavailableLabel: string | null | undefined) => ({
    status: 'ready' as const,
    environment: {
      id: 'env_banner_pos', projectId: 'proj_test', hostId: 'host_1', kind: 'local' as const,
      lifecycle: { phase: 'active' as const, retireAt: null, teardown: null },
      managed: false, mergeBaseBranch: null, name: 'demo', path: '/tmp/demo', status: 'ready' as const,
      statusMessage: null, updatedAt: 1, workspaceProvisionType: null, label: 'Working locally', host: null,
      ...(workspaceTag !== undefined ? { workspaceTag } : {}),
      ...(unavailableLabel !== undefined ? { unavailableLabel } : {}),
    } as any,
  });

  // Healthy panel (workspaceTag present, no unavailableLabel): no extra strip, card stays visible.
  const healthySlot = renderPanelSlot(
    workflowTab as any,
    { threadId: 'thr_env_healthy', environment: { id: 'env_banner_pos' } },
    { environments: { env_banner_pos: makeEnvState('repo/feature-x', null) }, rpc: baseRpc },
  );
  try {
    await healthySlot.findByRole('region', { name: 'AI Factory workflow' });
    await healthySlot.findByRole('tab', { name: /Навигация/ });
    assert.equal(healthySlot.container.querySelector('[data-aif-env-status]'), null);
    assert.equal(healthySlot.container.querySelector('[data-aif-env-tag]'), null);
    assertAllRpcCallsClean(healthySlot);
  } finally {
    healthySlot.lifecycle.unmount();
    window.sessionStorage.clear();
  }

  // Unavailable panel: strip renders INSIDE the workflow section AFTER the header,
  // so the sticky header (-mt-2 sm:-mt-3) can never overlap or clip it.
  const downSlot = renderPanelSlot(
    workflowTab as any,
    { threadId: 'thr_env_down', environment: { id: 'env_banner_pos' } },
    { environments: { env_banner_pos: makeEnvState('repo/feature-x', 'Offline') }, rpc: baseRpc },
  );
  try {
    const banner = await downSlot.findByRole('status');
    assert.equal(banner.getAttribute('data-aif-env-status'), 'unavailable');
    const section = banner.closest('section[aria-label="AI Factory workflow"]');
    assert.ok(section, 'banner must live inside the AI Factory workflow section');
    const header = section!.querySelector(':scope > header');
    assert.ok(header, 'workflow section must keep its header');
    assert.equal(
      Boolean(header!.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING),
      true,
      'banner must come after <header> in document order (never above it where -mt would clip it)',
    );
    assert.ok(downSlot.container.querySelector('[data-aif-env-tag="true"]'));
    assertAllRpcCallsClean(downSlot);
  } finally {
    downSlot.lifecycle.unmount();
    window.sessionStorage.clear();
  }
});

test('SidebarThreadStatusBadgeView renders pure non-interactive span badges and HandoffRunCard puts animate-spin on span wrapper', async () => {
  assert.ok(threadRowMeta, 'handoff-status threadRowMetadata registration must exist');
  assert.equal(typeof threadRowMeta.useData, 'function');

  const makeSidebarThread = (id: string): PluginSidebarThread => ({
    id,
    projectId: 'proj_test',
    title: id,
    titleFallback: null,
    displayTitle: id,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: 'auto',
    sourceThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: 'codex',
    status: 'idle',
    runtimeStatus: 'idle',
    queuedWork: 'none',
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: 'none',
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    pinnedAt: null,
    pinSortKey: null,
    isArchived: false,
    archivedAt: null,
    href: `/projects/proj_test/threads/${id}`,
    isHidden: false,
    environment: null,
    experimental_workEnvironmentIds: [],
    host: null,
    createdAt: 1,
    updatedAt: 1,
    lastReadAt: null,
    latestAttentionAt: 1,
    experimental_statusChangedAt: 1,
  });

  const badgeData = {
    thr_live: { kind: 'handoff' as const, tone: 'live' as const, label: 'Handoff', needsAttention: false },
    thr_attn: { kind: 'handoff' as const, tone: 'warning' as const, label: 'Handoff · Блок', needsAttention: true },
    thr_ordinary: null,
  };

  // Active live Handoff badge
  const liveSlot = renderPanelSlot(threadRowMeta as any, {
    thread: makeSidebarThread('thr_live'),
    data: badgeData,
  });
  try {
    const badge = liveSlot.container.querySelector('[data-aif-sidebar-badge="handoff"]');
    assert.ok(badge, 'expected live sidebar badge');
    assert.equal(badge.tagName, 'SPAN');
    assert.equal(badge.getAttribute('data-tone'), 'live');
    assert.ok(badge.className.includes('pointer-events-none'));
    assert.equal(liveSlot.container.querySelector('button, a'), null);
    assert.equal(badge.textContent, 'Handoff');
  } finally {
    liveSlot.lifecycle.unmount();
  }

  // Attention warning Handoff badge
  const attnSlot = renderPanelSlot(threadRowMeta as any, {
    thread: makeSidebarThread('thr_attn'),
    data: badgeData,
  });
  try {
    const badge = attnSlot.container.querySelector('[data-aif-sidebar-badge="handoff"]');
    assert.ok(badge, 'expected warning sidebar badge');
    assert.equal(badge.tagName, 'SPAN');
    assert.equal(badge.getAttribute('data-tone'), 'warning');
    assert.ok(badge.className.includes('pointer-events-none'));
    assert.equal(attnSlot.container.querySelector('button, a'), null);
    assert.equal(badge.textContent, 'Handoff · Блок');
  } finally {
    attnSlot.lifecycle.unmount();
  }

  // Ordinary thread renders null
  const ordinarySlot = renderPanelSlot(threadRowMeta as any, {
    thread: makeSidebarThread('thr_ordinary'),
    data: badgeData,
  });
  try {
    assert.equal(ordinarySlot.container.innerHTML, '');
  } finally {
    ordinarySlot.lifecycle.unmount();
  }

  // Batched useData query deduplicates and sorts thread IDs into a single sidebarThreadStatuses call
  const batchedCalls: unknown[] = [];
  function MetadataDataProbe() {
    const data = threadRowMeta.useData!({
      threads: [makeSidebarThread('thr_b'), makeSidebarThread('thr_a'), makeSidebarThread('thr_b')],
    });
    return createElement('div', { 'data-probe-ready': data ? 'yes' : 'no' });
  }
  const batchSlot = renderPanelSlot(
    { component: MetadataDataProbe },
    {},
    {
      rpc: {
        sidebarThreadStatuses: (input: unknown) => {
          batchedCalls.push(input);
          return { thr_a: badgeData.thr_live, thr_b: null };
        },
      },
    },
  );
  try {
    await waitFor(() => {
      assert.equal(batchSlot.container.querySelector('[data-probe-ready="yes"]') !== null, true);
    });
    assert.deepEqual(batchedCalls, [{ threadIds: ['thr_a', 'thr_b'] }]);
  } finally {
    batchSlot.lifecycle.unmount();
  }

  // HandoffRunCard refresh button places animate-spin + motion-reduce:animate-none on <span> wrapper, not on icon/<svg>
  let statusFetchCount = 0;
  let resolveSecondFetch!: (value: HandoffRunView) => void;
  const secondFetchPromise = new Promise<HandoffRunView>((resolve) => {
    resolveSecondFetch = resolve;
  });

  const spinSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_spin_check'),
      selection: { providerId: 'antigravity-pool', model: 'gemini-4-neon', reasoningLevel: 'high' },
    },
    rpc: baseComposerRpc(
      () => {
        statusFetchCount += 1;
        return statusFetchCount === 1 ? makeRun() : (secondFetchPromise as any);
      },
      () => makeMode({ mode: 'active' }),
    ),
  });
  try {
    const refreshBtn = (await spinSlot.findByRole('button', { name: 'Обновить статус Handoff' })) as HTMLButtonElement;
    await waitFor(() => assert.equal(refreshBtn.disabled, false));
    assert.equal(refreshBtn.querySelector('.animate-spin'), null);

    fireEvent.click(refreshBtn);
    await waitFor(() => assert.equal(refreshBtn.disabled, true));

    const spinnerWrapper = refreshBtn.querySelector('span.animate-spin');
    assert.ok(spinnerWrapper, 'expected animate-spin on <span> wrapper inside refresh button');
    assert.equal(spinnerWrapper.tagName, 'SPAN');
    assert.ok(spinnerWrapper.classList.contains('motion-reduce:animate-none'));
    const iconEl = spinnerWrapper.querySelector('[data-icon="RotateCcw"], svg');
    assert.ok(iconEl, 'expected RotateCcw icon inside spinning <span> wrapper');
    assert.equal(iconEl.classList.contains('animate-spin'), false);

    resolveSecondFetch(makeRun());
    await waitFor(() => assert.equal(refreshBtn.disabled, false));
  } finally {
    spinSlot.lifecycle.unmount();
  }
});

test('HandoffRunCard offers 1-click local Merge to baseBranch without push on done and verified runs', async () => {
  const mergeCalls: any[] = [];
  const run = makeRun({
    status: 'verified',
    branchName: 'feature/redesign',
    baseBranch: 'main',
    aheadOfBase: 3,
    summary: 'Готово к слиянию.',
  });
  const slot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_merge_hoff') },
    rpc: baseComposerRpc(() => run, () => makeMode({ mode: 'active' }), {
      mergeToBase: (input: any) => {
        mergeCalls.push(input);
        return {
          ok: true,
          merged: true,
          pushed: false,
          checkedOutBaseBranch: true,
          sourceBranch: 'feature/redesign',
          baseBranch: 'main',
          mergeCommitSha: 'abcdef1234567890',
          pushError: null,
          error: null,
        };
      },
    }),
  });
  try {
    const mergeBtn = await slot.findByRole('button', { name: 'Слить в main' });
    fireEvent.click(mergeBtn);
    await waitFor(() => assert.equal(mergeCalls.length, 1));
    assert.deepEqual(mergeCalls[0], {
      threadId: 'thr_merge_hoff',
      sourceBranch: 'feature/redesign',
      baseBranch: 'main',
    });
    await slot.findByText(/слита в main \(abcdef1\) локально · текущая ветка теперь main\. На GitHub не отправляется: git push — отдельно, вручную/i);
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
  }

  // When aheadOfBase is unknown (null) or 0, HandoffRunCard does not render the merge button
  for (const aheadOfBase of [0, null]) {
    const noAheadRun = makeRun({
      status: 'verified',
      branchName: 'feature/redesign',
      baseBranch: 'main',
      aheadOfBase,
      summary: 'Нет новых коммитов.',
    });
    const noAheadSlot = renderPanelSlot(runBanner, {}, {
      pluginId: 'aif-chat',
      composer: { scope: threadScope('thr_merge_hoff_none') },
      rpc: baseComposerRpc(() => noAheadRun, () => makeMode({ mode: 'active' })),
    });
    try {
      await noAheadSlot.findByText(/Нет новых коммитов/);
      assert.equal(noAheadSlot.queryByRole('button', { name: 'Слить в main' }), null);
      assertAllRpcCallsClean(noAheadSlot);
    } finally {
      noAheadSlot.lifecycle.unmount();
    }
  }

  // Verified runs with commit in progress (`pending` or `running`) must hide the merge button and never invoke mergeToBase
  for (const commitStatus of ['pending', 'running'] as const) {
    const verifiedMergeCalls: any[] = [];
    const committingRun = makeRun({
      status: 'verified',
      branchName: 'feature/redesign',
      baseBranch: 'main',
      aheadOfBase: 2,
      summary: 'Идёт сохранение коммита.',
      commit: { status: commitStatus, sha: null, error: null, defaultOnApprove: true },
    });
    const committingSlot = renderPanelSlot(runBanner, {}, {
      pluginId: 'aif-chat',
      composer: { scope: threadScope(`thr_merge_hoff_${commitStatus}`) },
      rpc: baseComposerRpc(() => committingRun, () => makeMode({ mode: 'active' }), {
        mergeToBase: (input: any) => {
          verifiedMergeCalls.push(input);
          return {
            ok: true,
            merged: true,
            pushed: true,
            sourceBranch: 'feature/redesign',
            baseBranch: 'main',
            mergeCommitSha: 'abcdef1',
            pushError: null,
            error: null,
          };
        },
      }),
    });
    try {
      await committingSlot.findByText(/Создаётся коммит…/);
      assert.equal(
        committingSlot.queryByRole('button', { name: 'Слить в main' }),
        null,
        `merge button must be hidden for verified + ${commitStatus}`,
      );
      assert.equal(verifiedMergeCalls.length, 0);
      assertAllRpcCallsClean(committingSlot);
    } finally {
      committingSlot.lifecycle.unmount();
    }
  }

  // When alreadyUpToDate=true, HandoffRunCard reports the branch as merged locally only
  const alreadyMergedRun = makeRun({
    status: 'verified',
    branchName: 'feature/already-merged',
    baseBranch: 'main',
    aheadOfBase: 1,
    summary: 'Готово к слиянию.',
  });
  const alreadyMergedSlot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_merge_hoff_already_merged') },
    rpc: baseComposerRpc(() => alreadyMergedRun, () => makeMode({ mode: 'active' }), {
      mergeToBase: () => ({
        ok: true,
        merged: false,
        pushed: false,
        alreadyUpToDate: true,
        sourceBranch: 'feature/already-merged',
        baseBranch: 'main',
        mergeCommitSha: 'abcdef1',
        pushError: null,
        error: null,
      }),
    }),
  });
  try {
    const mergeBtn = await alreadyMergedSlot.findByRole('button', { name: 'Слить в main' });
    fireEvent.click(mergeBtn);
    await alreadyMergedSlot.findByText(/уже слита в main локально\. На GitHub не отправляется/i);
    assertAllRpcCallsClean(alreadyMergedSlot);
  } finally {
    alreadyMergedSlot.lifecycle.unmount();
  }
});

test('HandoffRunCard on compact mobile viewport keeps stepper pinned outside overflow-y-auto body with shrink-0 so tall recovery blocks never squash stage labels', async () => {
  const prevMatchMedia = window.matchMedia;
  (window as any).matchMedia = (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
  const blockedVerifyRun = makeRun({
    status: 'blocked_external',
    checklistProgress: { completed: 1, total: 18 },
    permittedActions: ['retry_from_blocked', 'request_verify_rework'],
    block: makeBlock({
      errorCategory: 'verify_remediation_failed',
      blockedFromStatus: 'verify',
      failedStage: 'verify-fix',
      failedRole: 'fixerModel',
      blockedReason: 'Verify remediation failed. The working tree may contain partial changes; inspect it before retrying. Automatic retry is disabled.',
    }),
  });
  const slot = renderPanelSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_run_mobile_stepper') },
    rpc: baseComposerRpc(() => blockedVerifyRun, () => makeMode({ mode: 'active' })),
  });
  try {
    const region = await slot.findByRole('region', { name: 'Run Handoff' });
    const stepper = await within(region).findByRole('list', { name: 'Этапы Handoff' });
    await within(region).findByText('Автоисправление на Verify завершилось с ошибкой');
    assert.ok(stepper.className.includes('shrink-0'), 'stepper list must carry shrink-0');
    assert.ok(stepper.className.includes('overflow-y-hidden'), 'compact horizontal stepper must hide vertical overflow');
    const scrollBody = region.querySelector('.overflow-y-auto') as HTMLElement | null;
    assert.ok(scrollBody, 'expanded HandoffRunCard must render an overflow-y-auto scroll body');
    assert.equal(scrollBody!.contains(stepper), false, 'stepper must render outside overflow-y-auto so scroll/flex-shrink never clips stage text');
    assert.ok(scrollBody!.className.includes('[&>*]:shrink-0'), 'scroll body must prevent flex-shrinking direct children');
    assertAllRpcCallsClean(slot);
  } finally {
    slot.lifecycle.unmount();
    (window as any).matchMedia = prevMatchMedia;
  }
});
