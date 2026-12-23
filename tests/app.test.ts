import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { snapshot, threadScope } from './fixtures.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { lockUnchangedChecks } from '../src/checks/check-actions.ts';
import { parseReplyGate } from '../src/checks/gate.ts';
import { rpcContract } from '../src/contract.ts';
import { DEFAULT_HANDOFF_SETTINGS, DEFAULT_PROJECT_GIT } from '../src/handoff/handoff-settings.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'CustomEvent']) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) });
Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: (id: number) => clearTimeout(id) });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
const { loadPluginApp, renderSlot: baseRenderSlot } = await import('@get-bb/plugin-sdk/testing/app');
const renderSlot: typeof baseRenderSlot = (registration, props, options) => baseRenderSlot(registration, props, {
  ...options, experimental_rpcContract: rpcContract, rpc: { cardVisibility: () => ({ state: 'current' }), ...options?.rpc },
});
const { experimental_makeActionContext, experimental_makePanelController } = await import('@get-bb/plugin-sdk/testing');
const { fireEvent, waitFor, act, within } = await import('@testing-library/react');
const { createElement, useLayoutEffect, useState } = await import('react');
const { useComposer } = await import('@get-bb/plugin-sdk/app');
const app = await loadPluginApp(() => import('../src/app.tsx'));
const cardId = '11111111-1111-4111-8111-111111111111';
const props = { attributes: { phase: 'plan', card: cardId }, source: `::aif-chat{phase="plan" card="${cardId}"}`, message: { id: 'msg_1', threadId: 'thr_test', turnId: 'turn_1', projectId: 'proj_test' }, openWorkspaceFile: null };
function data() { const s = snapshot(); s.actions = workflowActions(s); return s; }

test('a stale action refreshes the card and requires a new click', async () => {
  const initial = data();
  const updated = { ...initial, fingerprint: 'b'.repeat(64) };
  const calls: string[] = [];
  let refreshed = false;
  const message = 'Карточка устарела. Проверьте обновлённую задачу и нажмите ещё раз.';
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: {
    status: input => { if ((input as { force?: boolean }).force) refreshed = true; return refreshed ? updated : initial; },
    run: input => {
      calls.push((input as { fingerprint: string }).fingerprint);
      return calls.length === 1 ? { sent: false, stale: true, message } : { sent: true, message: 'Отправлено' };
    },
  } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Выполнить план' }));
    await slot.findByText(message);
    const action = slot.getByRole('button', { name: 'Выполнить план' }) as HTMLButtonElement;
    await waitFor(() => assert(!action.disabled && refreshed));
    assert.equal(slot.queryByRole('alert'), null);
    assert.deepEqual(calls, [initial.fingerprint]);
    fireEvent.click(action);
    await slot.findByText('Отправлено');
    assert.deepEqual(calls, [initial.fingerprint, updated.fingerprint]);
  } finally { slot.lifecycle.unmount(); }
});

test('preparation is hidden until requested and its help and visibility never dispatch workflow actions', async () => {
  const status = snapshot({ target: null, candidates: [] });
  status.preparation = [
    { id: 'describe', label: 'Описать проект', optional: false, state: 'missing', paths: ['.ai-factory/DESCRIPTION.md'] },
    { id: 'docker', label: 'Настроить Docker', optional: true, state: 'missing', paths: ['Dockerfile'] },
  ];
  status.checks = [{ id: 'verify', label: 'Соответствие плану', state: 'notrun', detail: 'Отчёт не найден', path: null, required: false }];
  status.actions = workflowActions(status);
  let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: {
    status: () => status,
    setPreparationVisibility: (input: any) => {
      assert.equal(input.threadId, 'thr_test');
      status.preparationVisible = input.visible;
      return { visible: input.visible };
    },
    run: () => { runs++; return { sent: true, message: 'Отправлено' }; },
  } });
  try {
    const refreshStatus = await slot.findByRole('button', { name: 'Обновить статус AI Factory' });
    assert.equal(refreshStatus.querySelector('[data-icon]')?.getAttribute('data-icon'), 'RotateCcw');
    fireEvent.click(await slot.findByRole('button', { name: 'Другие действия AI Factory' }));
    const show = await slot.findByRole('button', { name: 'Подготовка проекта' });
    assert.equal(show.getAttribute('aria-expanded'), 'false');
    assert.equal(slot.queryByRole('region', { name: 'Подготовка проекта' }), null);
    fireEvent.click(show);
    const preparation = await slot.findByRole('region', { name: 'Подготовка проекта' });
    assert.equal(preparation.hidden, false);
    fireEvent.click(slot.getByText('Дополнительно'));
    const help = slot.getByRole('button', { name: 'Подробнее: Настроить Docker' });
    const description = document.getElementById(help.getAttribute('aria-controls')!)!;
    assert.equal(description.hidden, true);
    fireEvent.click(help);
    assert.equal(help.getAttribute('aria-expanded'), 'true');
    assert.equal(description.hidden, false);
    assert.match(description.textContent!, /Dockerfile/);
    fireEvent.click(slot.getByRole('button', { name: /Дополнительные проверки/ }));
    assert.ok(slot.getByText('Соответствие плану'));
    fireEvent.click(slot.getByRole('button', { name: 'Скрыть подготовку проекта' }));
    await waitFor(() => assert.equal(Boolean(slot.queryByRole('region', { name: 'Подготовка проекта' })), false));
    assert.equal(runs, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('completed required preparation toggles locally without calling setPreparationVisibility', async () => {
  const s = snapshot({
    preparationVisible: false,
    preparation: [
      { id: 'install', label: 'Установить AI Factory', optional: false, state: 'found', paths: ['.ai-factory.json'] },
      { id: 'describe', label: 'Описать проект', optional: false, state: 'found', paths: ['.ai-factory/DESCRIPTION.md'] },
      { id: 'architecture', label: 'Описать архитектуру', optional: false, state: 'found', paths: ['.ai-factory/ARCHITECTURE.md'] },
      { id: 'ci', label: 'Настроить CI', optional: true, state: 'missing', paths: ['.github/workflows/ci.yml'] },
    ],
  });
  s.actions = workflowActions(s);
  let visibilityCalls = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: {
    status: () => s,
    setPreparationVisibility: () => { visibilityCalls++; return { visible: true }; },
  } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Другие действия AI Factory' }));
    const show = await slot.findByRole('button', { name: 'Подготовка проекта' });
    assert.equal(slot.queryByRole('region', { name: 'Подготовка проекта' }), null);
    fireEvent.click(show);
    const preparation = await slot.findByRole('region', { name: 'Подготовка проекта' });
    assert.equal(preparation.hidden, false);
    const hide = slot.getByRole('button', { name: 'Скрыть подготовку проекта' });
    assert.equal(hide.getAttribute('aria-expanded'), 'true');
    fireEvent.click(hide);
    await waitFor(() => assert.equal(slot.queryByRole('region', { name: 'Подготовка проекта' }), null));
    assert.equal(visibilityCalls, 0);
    assert.equal(slot.inspection.rpcCalls.some(c => c.method === 'setPreparationVisibility'), false);
  } finally { slot.lifecycle.unmount(); }
});

test('2.22 plan controls, skipped tasks and version-gated diagnostics remain explicit in the panel', async () => {
  const s = snapshot({ fixDefaults: { mode: 'plan', patch: false } });
  s.versions.installed = '2.22.0'; s.versions.globalCli = '2.21.0';
  s.target!.settings = { commitStrategy: 'incremental-at-end', methodology: 'tdd', tddGranularity: 'feature-based' };
  s.target!.tasks = [{ id: '1', title: 'Docs', done: true, outcome: 'skipped' }];
  s.checks = [{ id: 'worktree', label: 'Ресурсы worktree', state: 'unknown', detail: 'Статическая диагностика', path: null, required: false }];
  s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    const tasksToggle = await slot.findByRole('button', { name: /Задачи плана · 1\/1/ });
    assert.equal(tasksToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(slot.queryByLabelText('Пропущена по плану'), null);
    fireEvent.click(tasksToggle);
    assert.equal(tasksToggle.getAttribute('aria-expanded'), 'true');
    assert.match(slot.getByLabelText('Настройки плана').textContent!, /incremental-at-end.*tdd.*feature-based/);
    assert(slot.getByLabelText('Пропущена по плану'));
    fireEvent.click(slot.getByRole('button', { name: /Дополнительные проверки/ }));
    assert.equal((slot.getByRole('button', { name: 'Запустить · нужен CLI 2.22+' }) as HTMLButtonElement).disabled, true);
    const fixBadge = slot.getByLabelText('Fix: plan, learning patch: выключен');
    assert.match(fixBadge.textContent!, /Fix · plan/);
    assert.match(slot.getByText(/learning patch/).textContent!, /выключен/);
  } finally { slot.lifecycle.unmount(); }
});

test('only the latest inline card stays mounted; superseded cards stop reading workflow status', async () => {
  const nextId = '22222222-2222-4222-8222-222222222222';
  let latest = cardId; let oldReads = 0;
  let reveal!: () => void;
  const Directive = app.messageDirectives[0].component;
  function History() {
    const [fresh, setFresh] = useState(false); reveal = () => setFresh(true);
    return createElement('div', null,
      createElement('div', { 'data-testid': 'old' }, createElement(Directive, props)),
      fresh && createElement('div', { 'data-testid': 'fresh' }, createElement(Directive, { ...props,
        attributes: { ...props.attributes, card: nextId, phase: 'explore' }, message: { ...props.message, id: 'msg_2' } })));
  }
  const slot = renderSlot({ ...app.messageDirectives[0], component: History }, props, { rpc: {
    cardVisibility: (input: any) => ({ state: input.cardId === latest ? 'current' : 'superseded' }),
    status: (input: any) => { if (input.phase === 'plan') oldReads++; return data(); },
  } });
  try {
    const old = within(slot.getByTestId('old'));
    await old.findByRole('button', { name: 'Выполнить план' });
    await act(async () => { latest = nextId; reveal(); });
    const fresh = within(slot.getByTestId('fresh'));
    await fresh.findByRole('button', { name: 'Выполнить план' });
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await waitFor(() => assert.ok(old.queryByLabelText('AI Factory workflow') === null, 'element should be absent'));
    const readsAfterHide = oldReads;
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    assert.equal(oldReads, readsAfterHide);
    assert(fresh.getByRole('button', { name: 'Выполнить план' }));
  } finally { slot.lifecycle.unmount(); }
});

test('threadContextItem registers InfoSection card and compact banner without duplicate status RPC calls', async () => {
  const item = app.threadContextItems.find(entry => entry.id === 'workflow')!;
  assert(item, 'workflow threadContextItem registered');
  assert.equal(item.group, '9_aif');
  assert.equal(item.order, 10);
  assert(item.card && item.card.kind === 'section');
  assert(item.banner);

  const opened: unknown[] = [];
  const card = renderSlot({ component: item.card.component }, { threadId: 'thr_test', projectId: 'proj_test', environment: null }, {
    experimental_panel: { openTab: options => { opened.push(options); return true; } },
    rpc: { status: () => data(), run: () => ({ sent: true, message: 'Отправлено' }) },
  });
  try {
    const section = await card.findByTestId('bb-info-section');
    assert.equal(section.getAttribute('aria-label'), 'AI Factory');
    assert.equal(within(section).getByRole('heading', { name: 'AI Factory' }).textContent, 'AI Factory');
    const next = await card.findByRole('button', { name: 'Выполнить план' });
    assert(card.getByText('Demo'));
    assert(card.getByText('0/1 задач'));
    assert.equal(card.inspection.rpcCalls.filter(call => call.method === 'status').length, 1, 'ContextCard performs one status read');
    const improve = card.getByRole('button', { name: 'Улучшить план' });
    for (const button of within(card.getByRole('group', { name: 'Действия AI Factory' })).getAllByRole('button')) {
      assert.equal(button.textContent, '');
      assert(button.getAttribute('aria-label'));
      assert(button.querySelector('[data-icon]'));
    }
    fireEvent.pointerMove(improve, { pointerType: 'mouse' });
    const tooltip = await within(document.body).findByRole('tooltip');
    assert.match(tooltip.textContent!, /^Улучшить план/);
    assert.match(tooltip.textContent!, /уточнение выбранного плана/i);
    assert.equal(improve.getAttribute('aria-describedby'), tooltip.id);
    fireEvent.keyDown(improve, { key: 'Escape' });
    fireEvent.click(card.getByRole('button', { name: 'Подробнее' }));
    assert.deepEqual(opened, [{ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } }]);
    assert.equal(card.inspection.rpcCalls.some(call => call.method === 'run'), false);
    assert.equal(card.queryByLabelText('Версии AI Factory'), null);
    assert.equal(card.queryByRole('combobox'), null);
    assert.equal(card.inspection.rpcCalls.some(call => call.method === 'delegation'), false);
    fireEvent.click(next);
    await card.findByText('Отправлено');
    assert.equal(card.inspection.rpcCalls.filter(call => call.method === 'run').length, 1);
  } finally { card.lifecycle.unmount(); }

  const visibleValues: boolean[] = [];
  function VisibleProbe(input: { threadId: string; projectId: string; environment: null }) {
    visibleValues.push(item.banner!.useVisible!(input));
    return createElement('div');
  }
  const visSlot = renderSlot({ component: VisibleProbe }, { threadId: 'thr_banner', projectId: 'proj_test', environment: null }, {
    rpc: { status: () => data() },
  });
  try {
    await waitFor(() => assert.equal(visibleValues.at(-1), true));
  } finally { visSlot.lifecycle.unmount(); }

  const bannerProps = {
    threadId: 'thr_banner',
    projectId: 'proj_test',
    environment: null,
    segments: [{ key: 'aif-chat/workflow', pluginId: 'aif-chat' }],
    isExpanded: false,
    onToggle: () => {},
    toggleRef: () => {},
    collapseRef: () => {},
  };
  const summarySlot = renderSlot({ component: item.banner.summary }, bannerProps, { rpc: { status: () => data() } });
  try {
    const toggle = await summarySlot.findByRole('button', { name: /Планирование.*Demo.*0\/1/ });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    // Compact single-line chip keeps only phase + progress visible so long plan titles do not squish sibling segments
    assert.doesNotMatch(toggle.textContent!, /Demo/);
    assert.match(toggle.textContent!, /Планирование/);
    assert.match(toggle.textContent!, /0\/1/);
  } finally { summarySlot.lifecycle.unmount(); }

  let runs = 0;
  const actionSlot = renderSlot({ component: item.banner.action! }, bannerProps, {
    rpc: { status: () => data(), run: () => { runs++; return { sent: true, message: 'Отправлено' }; } },
  });
  try {
    const btn = await actionSlot.findByRole('button', { name: 'Выполнить план' });
    assert.equal(btn.textContent, '', 'banner action renders compact icon-only button without overflowing narrow rows');
    assert.ok(btn.querySelector('[data-icon]'));
    fireEvent.click(btn);
    await waitFor(() => assert.equal(runs, 1));
  } finally { actionSlot.lifecycle.unmount(); }

  const collapsedDetails = renderSlot({ component: item.banner.details! }, bannerProps, { rpc: { status: () => data() } });
  try {
    assert.equal(collapsedDetails.container.textContent, '');
    assert.equal(collapsedDetails.inspection.rpcCalls.length, 0);
  } finally { collapsedDetails.lifecycle.unmount(); }

  let toggled = 0;
  const expandedDetails = renderSlot({ component: item.banner.details! }, { ...bannerProps, isExpanded: true, onToggle: () => { toggled++; } }, {
    rpc: { status: () => data() },
  });
  try {
    const collapseBtn = await expandedDetails.findByRole('button', { name: 'Свернуть AI Factory' });
    await expandedDetails.findByRole('button', { name: 'Выполнить план' });
    fireEvent.click(collapseBtn);
    assert.equal(toggled, 1);
  } finally { expandedDetails.lifecycle.unmount(); }
});

test('threadContextItem banner respects all busy states and hides raw run exception details', async () => {
  const item = app.threadContextItems.find(entry => entry.id === 'workflow')!;
  const bannerProps = {
    threadId: 'thr_banner_busy',
    projectId: 'proj_test',
    environment: null,
    segments: [{ key: 'aif-chat/workflow', pluginId: 'aif-chat' }],
    isExpanded: false,
    onToggle: () => {},
    toggleRef: () => {},
    collapseRef: () => {},
  };

  const busyCases = [
    { threadState: 'provisioning' as const },
    { threadState: 'waiting-for-host' as const },
    { threadState: 'awaiting_input' as const },
    { threadState: 'idle' as const, pendingConfirmation: true },
  ];
  for (const overrides of busyCases) {
    let blockedRuns = 0;
    const busySnapshot = { ...data(), ...overrides };
    const slot: ReturnType<typeof renderSlot> = renderSlot({ component: item.banner!.action! }, bannerProps, {
      rpc: {
        status: () => busySnapshot,
        run: () => { blockedRuns++; return { sent: true, message: 'Отправлено' }; },
      },
    });
    try {
      const btn = await slot.findByRole('button', { name: 'Выполнить план' });
      assert.equal((btn as HTMLButtonElement).disabled, true);
      fireEvent.click(btn);
      assert.equal(blockedRuns, 0);
    } finally { slot.lifecycle.unmount(); }
  }

  const errorSlot = renderSlot({ component: item.banner!.action! }, bannerProps, {
    rpc: {
      status: () => data(),
      run: () => { throw new Error('EACCES /secret/internal/server/path HTTP 500'); },
    },
  });
  try {
    const btn = await errorSlot.findByRole('button', { name: 'Выполнить план' });
    fireEvent.click(btn);
    const alert = await errorSlot.findByRole('alert');
    assert.doesNotMatch(alert.textContent!, /EACCES|\/secret\/internal|HTTP 500/);
    assert.match(alert.textContent!, /Не удалось выполнить действие/);
  } finally { errorSlot.lifecycle.unmount(); }

  let shouldFailRefetch = false;
  const staleBannerSummary = renderSlot({ component: item.banner!.summary }, bannerProps, {
    rpc: {
      status: () => {
        if (shouldFailRefetch) throw new Error('refresh failed');
        return data();
      },
    },
  });
  try {
    await staleBannerSummary.findByRole('button', { name: /Планирование/ });
    shouldFailRefetch = true;
    await staleBannerSummary.behavior.experimental_invalidateRpc(['thread:thr_banner_busy']);
    await staleBannerSummary.findByText('AI Factory · ошибка');
  } finally { staleBannerSummary.lifecycle.unmount(); }

  shouldFailRefetch = false;
  const staleBannerAction = renderSlot({ component: item.banner!.action! }, bannerProps, {
    rpc: {
      status: () => {
        if (shouldFailRefetch) throw new Error('refresh failed');
        return data();
      },
    },
  });
  try {
    await staleBannerAction.findByRole('button', { name: 'Выполнить план' });
    shouldFailRefetch = true;
    await staleBannerAction.behavior.experimental_invalidateRpc(['thread:thr_banner_busy']);
    await staleBannerAction.findByRole('button', { name: 'Повторить' });
    assert.equal(staleBannerAction.queryByRole('button', { name: 'Выполнить план' }), null);
  } finally { staleBannerAction.lifecycle.unmount(); }
});

test('legacy cards without an identity render nothing and perform no workflow reads', async () => {
  let reads = 0;
  const legacy = renderSlot(app.messageDirectives[0], { ...props, attributes: { phase: 'plan' } }, { rpc: {
    status: () => { reads++; return data(); }, cardVisibility: () => { reads++; return { state: 'current' }; },
  } });
  try { assert.ok(legacy.queryByLabelText('AI Factory workflow') === null, 'element should be absent'); assert.equal(reads, 0); }
  finally { legacy.lifecycle.unmount(); }
});

test('unavailable visibility never exposes an old card and recovers on a later update', async () => {
  let failed = true; let reads = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: {
    cardVisibility: () => { if (failed) throw new Error('unavailable'); return { state: 'current' }; },
    status: () => { reads++; return data(); },
  } });
  try {
    await waitFor(() => assert(slot.inspection.rpcCalls.some(c => c.method === 'cardVisibility')));
    assert.ok(slot.queryByLabelText('AI Factory workflow') === null, 'element should be absent'); assert.equal(reads, 0);
    failed = false; await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await slot.findByRole('button', { name: 'Выполнить план' });
  } finally { slot.lifecycle.unmount(); }
});

test('matching updater buttons are inside version details, with extension versions in the short line', async () => {
  const s = snapshot({ skills: ['aif', 'aif-analyze'], extensions: [{ name: 'aifhub-extension', recordedVersion: '1.8.1', installedVersion: '1.8.1', source: 'local', state: 'present', contributions: [] }] });
  s.versions.globalCli = s.versions.installed = s.versions.sourceVersion = s.versions.sourceWorktreeVersion = '2.21.0';
  s.upstream = { ...s.upstream, version: '2.21.0', checkedAt: new Date().toISOString() };
  s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    const versionBtn = await slot.findByRole('button', { name: '2.21.0' });
    fireEvent.click(versionBtn);
    const versionsRegion = await slot.findByRole('region', { name: 'Версии и расширения' });
    assert.match(versionsRegion.querySelector('.aif-versions')!.textContent!, /aifhub-extension.*1.8.1/);
    assert(within(versionsRegion).getByRole('button', { name: 'Обновить AI Factory' }));
    assert(within(versionsRegion).getByRole('button', { name: 'Обновить расширения' }));
    const check = within(versionsRegion).getByRole('button', { name: 'Проверить версию в GitHub' }) as HTMLButtonElement;
    assert.equal(check.disabled, true); assert.ok(within(versionsRegion).getByText(/Следующая проверка GitHub/, { selector: 'span' }));
    fireEvent.click(slot.getByRole('button', { name: 'Другие действия AI Factory' }));
    assert(slot.getByRole('button', { name: 'Запустить aif-analyze' }));
  } finally { slot.lifecycle.unmount(); }
});

test('configuration errors show the diagnostic, offer selection reset and do not hide the update button', async () => {
  const s = snapshot({ profile: 'invalid', target: null, diagnostics: ['Выбранный план/change не найден в допустимых артефактах.'] }); s.actions = workflowActions(s);
  let resets = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: {
    status: () => s,
    resetSelection: () => { resets++; return { reset: true }; },
  } });
  try {
    const alert = await slot.findByRole('alert');
    assert(alert.textContent?.includes('Выбранный план/change не найден в допустимых артефактах.'));
    fireEvent.click(await slot.findByRole('button', { name: 'Сбросить выбор' }));
    await waitFor(() => assert.equal(resets, 1));
    fireEvent.click(await slot.findByRole('button', { name: '2.12.0' }));
    assert.equal((await slot.findByRole('button', { name: 'Обновить AI Factory' }) as HTMLButtonElement).disabled, false);
    assert.ok(slot.queryByRole('button', { name: 'Выполнить план' }) === null, 'element should be absent');
    assert.ok(slot.queryByRole('button', { name: 'Запустить aif' }) === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('without AI Factory the installer appears only in preparation and the bundled flow remains available', async () => {
  const s = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [], phase: 'unknown' });
  s.preparation = [{ id: 'install', label: 'Установить AI Factory', optional: false, state: 'missing', paths: ['.ai-factory.json'] }];
  s.actions = workflowActions(s); let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: {
    status: () => s,
    setPreparationVisibility: (input: any) => {
      s.preparationVisible = input.visible;
      return { visible: input.visible };
    },
    run: (input: any) => {
      assert.equal(input.actionId, 'basic-explore'); assert.equal(input.researchTask, 'Почему форма не принимает завтрашнюю дату?'); runs++; return { sent: true, message: 'Отправлено' };
    },
  } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Другие действия AI Factory' }));
    const showPreparation = await slot.findByRole('button', { name: 'Подготовка проекта' });
    assert.equal(Boolean(slot.queryByRole('button', { name: 'Установить AI Factory' })), false);
    fireEvent.click(showPreparation);
    const preparation = await slot.findByRole('region', { name: 'Подготовка проекта' });
    const install = within(preparation).getByRole('button', { name: 'Установить AI Factory' }) as HTMLButtonElement;
    assert.equal(install.disabled, false);
    assert.equal(slot.getAllByRole('button', { name: 'Установить AI Factory' }).length, 1);
    assert.match(slot.getByLabelText('Базовый workflow').textContent!, /исследование → Plan BB → выполнение → проверка → коммит/);
    const explore = slot.getByRole('button', { name: 'Исследовать задачу' }) as HTMLButtonElement;
    assert.equal(explore.disabled, false); assert.equal(runs, 0);
    assert.ok(slot.queryByRole('button', { name: /Запустить aif/ }) === null, 'element should be absent');
    fireEvent.click(explore);
    const field = await slot.findByRole('textbox', { name: 'Что исследовать?' });
    assert.equal(runs, 0);
    const start = slot.getByRole('button', { name: 'Начать исследование' }) as HTMLButtonElement;
    assert.equal(start.disabled, true);
    fireEvent.change(field, { target: { value: '  Почему форма не принимает завтрашнюю дату?  ' } });
    fireEvent.click(start); fireEvent.click(start); await waitFor(() => assert.equal(runs, 1));
    await waitFor(() => assert.ok(slot.queryByRole('form', { name: 'Описание исследования' }) === null, 'element should be absent'));
  } finally { slot.lifecycle.unmount(); }
});

test('preparation offers an update for a project with AI Factory installed', async () => {
  const s = snapshot({ preparationVisible: true, preparation: [
    { id: 'install', label: 'Установить AI Factory', optional: false, state: 'found', paths: ['.ai-factory.json'] },
  ] });
  s.actions = workflowActions(s);
  const dispatched: string[] = [];
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: {
    status: () => s,
    run: (input: any) => { dispatched.push(input.actionId); return { sent: true, message: 'Отправлено' }; },
  } });
  try {
    const preparation = within(await slot.findByRole('region', { name: 'Подготовка проекта' }));
    assert(preparation.getByText('AI Factory установлен'));
    assert.equal(Boolean(preparation.queryByRole('button', { name: 'Установить AI Factory' })), false);
    const update = preparation.getByRole('button', { name: 'Обновить AI Factory' });
    assert.deepEqual(dispatched, []);
    fireEvent.click(update);
    await waitFor(() => assert.deepEqual(dispatched, ['update-factory']));
  } finally { slot.lifecycle.unmount(); }
});

test('PlanDocument renders Markdown, saves closed plans once, and emits no status RPC or nested WorkflowCard', async () => {
  const renderer = app.codeFenceRenderers.find(r => r.id === 'plan-document')!;
  const code = '# Ready\n\n## Tasks\n- [ ] 1. Work';
  const s = snapshot({ configured: false, profile: 'none', skills: [], target: {
    path: '.bb/aif-helper/plans/saved.md', id: 'saved', title: 'Ready', kind: 'basic', tasks: [{ id: '1', title: 'Work', done: false }],
  } }); s.actions = workflowActions(s);
  let saves = 0;
  const base = { code, language: 'aif-plan', status: 'streaming' as const, index: 0, message: props.message, Original: () => code };
  const slot = renderSlot(renderer, base, { rpc: {
    planDocument: () => { saves++; return { path: s.target!.path, seq: 20, hash: 'a'.repeat(64), environmentId: 'env_test' }; },
  } });
  try {
    assert(slot.getByLabelText('Документ плана'));
    assert.equal(slot.queryByLabelText('Действия после плана'), null);
    assert.equal(saves, 0);
    slot.rerender(createElement(renderer.component, { ...base, status: 'closed' }));
    await slot.findByText('Открыть файл плана');
    assert.equal(saves, 1);
    assert.equal(slot.queryByLabelText('AI Factory workflow'), null);
    assert.deepEqual(slot.inspection.rpcCalls.map(call => call.method), ['planDocument']);
  } finally { slot.lifecycle.unmount(); }
  const interrupted = renderSlot(renderer, { ...base, status: 'unclosed' }, { rpc: { planDocument: () => { throw Error('must not save'); } } });
  try { assert.ok(interrupted.queryByLabelText('Действия после плана') === null, 'element should be absent'); assert(interrupted.getByText(/Неполный план/)); }
  finally { interrupted.lifecycle.unmount(); }
});

test('a stale plan reference is released and research/planning buttons remain usable without AI Factory', async () => {
  const base = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [], phase: 'explore' });
  base.actions = workflowActions(base);
  const requests: any[] = [];
  const deleted = '.bb/aif-helper/plans/deleted.md';
  const slot = renderSlot(app.messageDirectives[0], { ...props, attributes: { ...props.attributes, target: deleted, phase: 'explore' } }, { rpc: {
    status: (input: any) => { requests.push(input); return input.target ? { ...base, selectionReset: true } : base; },
  } });
  try {
    await slot.findByRole('button', { name: 'Составить план' });
    const research = slot.getByRole('button', { name: 'Исследовать задачу' }) as HTMLButtonElement;
    assert.equal(research.disabled, false);
    await waitFor(() => assert(requests.some(input => input.target === '' && input.newTask === true)));
    fireEvent.click(research); await slot.findByRole('textbox', { name: 'Что исследовать?' });
  } finally { slot.lifecycle.unmount(); }
});

test('the selector hides completed plans without requiring verification and restores them with a view-only toggle', async () => {
  const s = snapshot({ configured: false, profile: 'none', skills: [], candidates: [
    { path: '.bb/aif-helper/plans/active.md', title: 'Active task', kind: 'basic', progress: { completed: 1, total: 3, verified: false } },
    { path: '.bb/aif-helper/plans/done.md', title: 'Finished task', kind: 'basic', progress: { completed: 2, total: 2, verified: false } },
  ], target: null }); s.actions = workflowActions(s); let sends = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { sends++; throw Error('must not dispatch'); } } });
  try {
    const select = await slot.findByRole('combobox', { name: 'Выбранный план или change' });
    assert.match(select.textContent!, /Active task · 1\/3/); assert(!select.textContent!.includes('Finished task'));
    const toggle = slot.getByRole('checkbox', { name: 'Показать завершённые (1)' });
    fireEvent.click(toggle);
    assert.match(select.textContent!, /Finished task · 2\/2/);
    fireEvent.click(toggle); assert(!select.textContent!.includes('Finished task'));
    assert.equal(sends, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('closed classic plans are hidden, restorable and distinct from checkbox-complete active plans', async () => {
  const s = snapshot({ profile: 'aifhub-classic', target: null, candidates: [
    { path: '.ai-factory/plans/closed.md', title: 'Closed classic', kind: 'classic', closed: true, progress: { completed: 12, total: 12, verified: false } },
    { path: '.ai-factory/plans/open.md', title: 'Still open classic', kind: 'classic', progress: { completed: 12, total: 12, verified: false } },
  ] }); s.actions = workflowActions(s); let sends = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { sends++; throw Error('must not dispatch'); } } });
  try {
    const select = await slot.findByRole('combobox', { name: 'Выбранный план или change' });
    assert(select.textContent!.includes('Still open classic')); assert(!select.textContent!.includes('Closed classic'));
    const toggle = slot.getByRole('checkbox', { name: 'Показать завершённые (1)' });
    fireEvent.click(toggle); assert.match(select.textContent!, /Closed classic · 12\/12 · закрыт/);
    fireEvent.click(toggle); assert(!select.textContent!.includes('Closed classic')); assert.equal(sends, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('a proposed native plan shows an explicit execution button instead of asking to create another plan', async () => {
  const s = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [], phase: 'plan',
    chatPlan: { seq: 20, hash: 'a'.repeat(64), title: 'Native proposal', accepted: false } });
  s.actions = workflowActions(s); let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: (input: any) => {
    assert.equal(input.actionId, 'basic-implement'); runs++; return { sent: true, message: 'Отправлено' };
  } } });
  try {
    const execute = await slot.findByRole('button', { name: 'Выполнить предложенный план' });
    assert(slot.getByLabelText('План из чата')); assert.ok(slot.queryByRole('progressbar') === null, 'element should be absent');
    assert(slot.getByRole('button', { name: 'Уточнить план' })); assert.ok(slot.queryByRole('button', { name: 'Составить план' }) === null, 'element should be absent');
    assert.equal(runs, 0); fireEvent.click(execute); fireEvent.click(execute); await waitFor(() => assert.equal(runs, 1));
  } finally { slot.lifecycle.unmount(); }
});

test('a completed plan keeps its actions and opens a separate new-task research form before resetting selection', async () => {
  const target = { path: '.bb/aif-helper/plans/finished.md', id: 'finished', title: 'Finished task', kind: 'basic' as const,
    tasks: [{ id: '1', title: 'Done', done: true }] };
  const s = snapshot({ configured: false, profile: 'none', target, candidates: [{ ...target }], skills: [], phase: 'done', worktree: { hasUncommitted: true } });
  s.actions = workflowActions(s);
  const next = snapshot({ ...s, target: null, phase: 'explore' }); next.actions = workflowActions(next);
  let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: (input: any) => input.newTask ? next : s,
    run: (input: any) => { assert.equal(input.actionId, 'basic-explore'); assert.equal(input.researchTask, 'Исследовать #16'); runs++;
      return { sent: true, message: 'Отправлено', newTask: true }; } } });
  try {
    await slot.findByRole('button', { name: 'Исследовать новую задачу' });
    assert(slot.getByRole('button', { name: 'Подготовить коммит' })); assert(slot.getByRole('button', { name: 'Проверить реализацию' }));
    fireEvent.click(slot.getByRole('button', { name: 'Исследовать новую задачу' }));
    await slot.findByRole('textbox', { name: 'Что исследовать?' }); assert.equal(runs, 0);
    fireEvent.click(slot.getByRole('button', { name: 'Отмена' })); assert(slot.getByText('Finished task')); assert.equal(runs, 0);
    fireEvent.click(slot.getByRole('button', { name: 'Исследовать новую задачу' }));
    fireEvent.change(await slot.findByRole('textbox', { name: 'Что исследовать?' }), { target: { value: 'Исследовать #16' } });
    fireEvent.click(slot.getByRole('button', { name: 'Начать исследование' }));
    await waitFor(() => assert.equal(runs, 1));
    await slot.findByRole('button', { name: 'Составить план' });
    assert.ok(slot.queryByRole('progressbar') === null, 'element should be absent'); assert.ok(slot.queryByRole('form', { name: 'Описание исследования' }) === null, 'element should be absent');
    assert.equal((slot.getByRole('combobox', { name: 'Выбранный план или change' }) as HTMLSelectElement).value, '');
  } finally { slot.lifecycle.unmount(); }
});

test('research description can be cancelled and survives refresh and failed dispatch without sending an empty task', async () => {
  const s = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [] });
  s.actions = workflowActions(s); let attempts = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { attempts++; throw new Error('Контекст изменился'); } } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Исследовать задачу' }));
    const field = await slot.findByRole('textbox', { name: 'Что исследовать?' }) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '   \n  ' } });
    assert.equal((slot.getByRole('button', { name: 'Начать исследование' }) as HTMLButtonElement).disabled, true);
    fireEvent.click(slot.getByRole('button', { name: 'Отмена' }));
    assert.ok(slot.queryByRole('textbox') === null, 'element should be absent'); assert.equal(attempts, 0);
    fireEvent.click(slot.getByRole('button', { name: 'Исследовать задачу' }));
    const draft = 'Исследовать #213\nПроверить ограничения дат.';
    fireEvent.change(slot.getByRole('textbox'), { target: { value: draft } });
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    assert.equal((slot.getByRole('textbox') as HTMLTextAreaElement).value, draft);
    s.threadState = 'active'; await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    assert.equal((slot.getByRole('button', { name: 'Начать исследование' }) as HTMLButtonElement).disabled, true);
    s.threadState = 'idle'; await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await waitFor(() => assert.equal((slot.getByRole('button', { name: 'Начать исследование' }) as HTMLButtonElement).disabled, false));
    fireEvent.click(slot.getByRole('button', { name: 'Начать исследование' }));
    await waitFor(() => assert.equal(attempts, 1));
    await slot.findByRole('alert');
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    assert.match(slot.getByRole('alert').textContent!, /Контекст изменился/);
    await waitFor(() => assert.equal((slot.getByRole('textbox') as HTMLTextAreaElement).value, draft));
  } finally { slot.lifecycle.unmount(); }
});

test('a stale SessionBrief displays recovery next to a disabled execution button without dispatch on render', async () => {
  const s = snapshot({ profile: 'aifhub-openspec', phase: 'implement' }); s.target!.kind = 'openspec';
  s.extensions = [{ name: 'aifhub-extension', installedVersion: '1.8.1', recordedVersion: '1.8.1', source: 'local', state: 'present', contributions: [], commands: ['aifhub-session-brief'] }];
  s.sessionBrief = { target: s.target!.path, seq: 2, status: 'stale' }; s.actions = workflowActions(s);
  let sends = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { sends++; return { sent: true, message: 'Отправлено' }; } } });
  try {
    assert.match((await slot.findByLabelText('Блокировка SessionBrief')).textContent!, /STALE.*из чата/);
    assert.equal((slot.getByRole('button', { name: 'Продолжить выполнение · контекст неактуален' }) as HTMLButtonElement).disabled, true);
    assert.equal((slot.getByRole('button', { name: 'Синхронизировать change' }) as HTMLButtonElement).disabled, false);
    assert.equal((slot.getByRole('button', { name: 'Пересобрать SessionBrief' }) as HTMLButtonElement).disabled, false);
    assert.equal(sends, 0);
    s.sessionBrief = { ...s.sessionBrief!, seq: 4, status: 'valid' }; s.actions = workflowActions(s);
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await waitFor(() => assert.ok(slot.queryByLabelText('Блокировка SessionBrief') === null, 'element should be absent'));
    assert.equal((slot.getByRole('button', { name: 'Продолжить выполнение' }) as HTMLButtonElement).disabled, false);
    assert.ok(slot.queryByRole('button', { name: 'Пересобрать SessionBrief' }) === null, 'element should be absent');
    assert.equal(sends, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('an OpenSpec plan with no checked tasks keeps execution and repeatable improvement side by side', async () => {
  const s = snapshot({ profile: 'aifhub-openspec', phase: 'unknown', worktree: { hasUncommitted: true } });
  s.target!.kind = 'openspec'; s.target!.id = '213-future-work-log-dates';
  s.actions = workflowActions(s);
  const requests: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s,
    run: input => { requests.push(input); return { sent: true, message: 'Отправлено' }; } } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Другие действия AI Factory' }));
    const execute = await slot.findByRole('button', { name: 'Выполнить план' });
    assert.equal((execute as HTMLButtonElement).disabled, false);
    const improveBtn = await slot.findByRole('button', { name: 'Улучшить план' });
    assert.equal(requests.length, 0);
    fireEvent.click(improveBtn);
    await waitFor(() => assert.equal(requests.length, 1));
    s.phase = 'improve'; s.actions = workflowActions(s);
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await waitFor(() => assert.equal((slot.getByRole('button', { name: 'Улучшить план' }) as HTMLButtonElement).disabled, false));
    fireEvent.click(slot.getByRole('button', { name: 'Выполнить план' }));
    await waitFor(() => assert.equal(requests.length, 2));
    assert.deepEqual(requests.map(r => r.actionId), ['improve', 'implement']);
    assert(requests.every(r => r.target === s.target!.path));
  } finally { slot.lifecycle.unmount(); }
});

test('a started plan shows resume while context setup is available only under its spoiler', async () => {
  const s = snapshot({ profile: 'aifhub-openspec', phase: 'unknown', skills: ['aif-analyze', 'aif-implement', 'aif-improve'],
    extensions: [{ name: 'aifhub-extension', recordedVersion: '1.8.1', installedVersion: '1.8.1', source: 'local', state: 'present', contributions: [] }] });
  s.target!.tasks = [{ id: '1', title: 'Done', done: true }, { id: '2', title: 'Remaining', done: false }];
  s.actions = workflowActions(s);
  let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { runs++; return { sent: true, message: 'Отправлено' }; } } });
  try {
    await slot.findByRole('button', { name: 'Продолжить выполнение' });
    const setup = slot.getByRole('button', { name: 'Запустить aif-analyze', hidden: true });
    const details = setup.closest('details')!;
    assert(details.classList.contains('aif-context-setup')); assert.equal(details.open, false);
    assert(!setup.closest('.aif-maintenance'));
    assert.equal(slot.queryByRole('region', { name: 'Текущий этап' }), null);
    assert(slot.getByText('Контекст задачи'));
    assert(slot.getByText('Свободен'));
    assert(slot.getByTitle('агент свободен'));
    assert.equal(runs, 0);
    fireEvent.click(slot.getByText('Настройка контекста проекта'));
    assert.equal(details.open, true);
    assert.equal((slot.getByRole('button', { name: 'Запустить aif-analyze' }) as HTMLButtonElement).disabled, false);
    assert.equal(runs, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('registered extensions have a separate update button even with an invalid selected plan', async () => {
  const s = snapshot({ profile: 'invalid', extensions: [{ name: 'aifhub-extension', recordedVersion: '1.7.1', installedVersion: '1.7.1', source: 'local', state: 'present', contributions: [] }] }); s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: '2.12.0' }));
    assert.equal((await slot.findByRole('button', { name: 'Обновить расширения' }) as HTMLButtonElement).disabled, false);
    assert.ok(slot.queryByRole('button', { name: 'Выполнить план' }) === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('saved-data state is visible and the refresh button explicitly bypasses the cache', async () => {
  const s = data(); s.cache = { source: 'saved', refreshing: true, refreshError: false };
  const requests: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: (input: any) => { requests.push(input); return s; } } });
  try {
    const footer = (await slot.findByText('Сохранённые данные')).closest('footer')!;
    assert.equal(footer.querySelector('time')?.dateTime, s.collectedAt);
    assert(within(footer).getByText('Обновляются в фоне…'));
    fireEvent.click(slot.getByRole('button', { name: 'Обновить статус AI Factory' }));
    await waitFor(() => assert(requests.some(input => input.force === true)));
    assert.notEqual(requests[0].force, true, 'the shared read never forces');
  } finally { slot.lifecycle.unmount(); }
});

test('the card reads status once and re-reads only when its thread tag is invalidated', async () => {
  let reads = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => { reads++; return data(); } } });
  try {
    await slot.findByRole('button', { name: 'Выполнить план' });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(reads, 1, 'no polling');
    await slot.behavior.experimental_invalidateRpc(['thread:other']);
    assert.equal(reads, 1, 'another thread does not refresh this card');
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    assert.equal(reads, 2);
  } finally { slot.lifecycle.unmount(); }
});

test('check buttons belong to their rows and unchanged checks show an accurate disabled reason', async () => {
  const s = data(); s.checks = ['verify', 'security'].map(id => ({ id, label: id === 'verify' ? 'Соответствие плану' : 'Безопасность', state: 'notrun', detail: '', path: null, required: false }));
  s.checks[0].chat = { seq: 1, at: s.collectedAt, target: s.target!.path, freshness: 'unchanged', inputFingerprint: 'a'.repeat(64),
    result: { schema_version: 1, gate: 'verify', status: 'warn', blocking: false, blockers: [], affected_files: [], suggested_next: null } };
  lockUnchangedChecks(s);
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: /Дополнительные проверки/ }));
    const verify = await slot.findByRole('button', { name: 'Запустить · без изменений' });
    const security = slot.getByRole('button', { name: 'Запустить' });
    assert(verify.closest('[role="listitem"]')?.textContent?.includes('Соответствие плану'));
    assert(security.closest('[role="listitem"]')?.textContent?.includes('Безопасность'));
    assert.equal((verify as HTMLButtonElement).disabled, true);
    assert.equal((security as HTMLButtonElement).disabled, false);
    assert(!verify.textContent?.includes('не установлен'));
    assert.equal(slot.queryAllByRole('button', { name: 'Запустить · без изменений' }).length, 1);
  } finally { slot.lifecycle.unmount(); }
});

test('only gate JSON gets a collapsed renderer; original code remains available unchanged', () => {
  const renderer = app.codeFenceRenderers.find(r => r.id === 'gate-data')!;
  assert.deepEqual(renderer.languages, ['aif-gate-result']);
  const code = JSON.stringify({ schema_version: 1, gate: 'verify', status: 'warn', blocking: false, blockers: [], affected_files: [], suggested_next: null }, null, 2);
  const slot = renderSlot(renderer, { code, language: 'aif-gate-result', status: 'closed', index: 0, message: props.message, Original: () => code });
  try {
    const summary = slot.getByText('Данные gate · verify · WARN');
    const details = summary.closest('details')!;
    assert.equal(details.open, false); assert(details.textContent?.includes(code));
    fireEvent.click(summary); assert.equal(details.open, true);
    assert.ok(slot.queryByRole('alert') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('supplementary rows are optional without downgrading known required gates or launching checks', async () => {
  const s = snapshot({ profile: 'aifhub-openspec' }); s.target!.kind = 'openspec';
  s.checks = ['rules', 'security', 'review', 'qa-plan', 'qa', 'quality', 'ci', 'mode'].map(id => ({
    id, label: id, state: 'notrun', detail: '', path: null, required: id === 'rules',
  }));
  s.actions = workflowActions(s); let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { runs++; return { sent: true, message: 'Отправлено' }; } } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: /Дополнительные проверки/ }));
    const required = slot.getByText('rules').closest('[role="listitem"]')!;
    assert.match(required.textContent!, /Обязательно/);
    for (const label of ['security', 'review', 'qa-plan', 'qa', 'quality', 'mode']) {
      assert.ok(slot.getByText(label).closest('[role="listitem"]'));
    }
    assert.ok(slot.getByText(/CI ·/));
    assert.equal(runs, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('malformed and interrupted gate failures remain visible outside collapsed JSON', () => {
  const renderer = app.codeFenceRenderers.find(r => r.id === 'gate-data')!;
  for (const [code, status, expected] of [['{bad', 'closed', /некорректный JSON/], ['{', 'unclosed', /не закрыт/]] as const) {
    const slot = renderSlot(renderer, { code, status, language: 'aif-gate-result', index: 0, message: props.message, Original: () => code });
    try {
      const alert = slot.getByRole('alert'); assert.match(alert.textContent!, expected); assert(!alert.closest('details'));
      assert.equal(slot.getByText('Данные gate · проверить JSON').closest('details')!.open, false);
    } finally { slot.lifecycle.unmount(); }
  }
});

test('streaming partial gate stays collapsed without a premature JSON error', () => {
  const slot = renderSlot(app.codeFenceRenderers[0], { code: '{', status: 'streaming', language: 'aif-gate-result', index: 0, message: props.message, Original: () => '{' });
  try {
    assert.equal(slot.getByText('Данные gate · формируются…').closest('details')!.open, false);
    assert.ok(slot.queryByRole('alert') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('checks distinguish completed chat WARN from missing file evidence', async () => {
  const s = data(); s.checks = [{ id: 'verify', label: 'Соответствие плану', state: 'notrun', detail: 'Unknown launch', path: null, required: false,
    chat: { seq: 12, at: '2026-11-02T12:00:00Z', target: s.target!.path, freshness: 'unknown',
      result: { schema_version: 1, gate: 'verify', status: 'warn', blocking: false, blockers: [], affected_files: [], suggested_next: null } } }];
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: /Дополнительные проверки/ }));
    await slot.findByText('WARN · из чата');
    const details = slot.getByRole('button', { name: 'Детали проверки «Соответствие плану»' });
    assert.equal(details.getAttribute('aria-expanded'), 'false');
    fireEvent.click(details);
    assert.equal(details.getAttribute('aria-expanded'), 'true');
    assert(slot.getByText('Актуальность для текущих файлов не подтверждена.'));
    assert(slot.getByText('Файловый отчёт: не найден.'));
    assert(!slot.queryByText('Unknown launch'));
  } finally { slot.lifecycle.unmount(); }
});

test('a blocking check opens the section and shows findings before unconfirmed checks', async () => {
  const s = data();
  s.checks = [
    { id: 'verify', label: 'Соответствие плану', state: 'notrun', detail: 'Артефакт не найден', path: null, required: true },
    { id: 'review', label: 'Code review', state: 'notrun', detail: '', path: null, required: false, chat: {
      seq: 12, at: s.collectedAt, target: s.target!.path, freshness: 'unknown',
      result: { schema_version: 1, gate: 'review', status: 'fail', blocking: true,
        blockers: [{ id: 'regression', summary: 'Нужно исправить регрессию', severity: 'error' }],
        affected_files: [], suggested_next: null },
    } },
  ];
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    const blockerSection = await slot.findByRole('region', { name: 'Блокер: Code review' });
    assert.equal(blockerSection.getAttribute('data-blocking'), 'true');
    assert(within(blockerSection).getByText('FAIL · блокирует'));
    assert(within(blockerSection).getByText(/Нужно исправить регрессию/));
    const detailsBtn = within(blockerSection).getByRole('button', { name: 'Детали проверки «Code review»' });
    assert.equal(detailsBtn.getAttribute('aria-expanded'), 'false');
    // Unconfirmed checks stay collapsed in bottom optional checks bar
    const optionalBtn = slot.getByRole('button', { name: /Дополнительные проверки/ });
    assert.equal(optionalBtn.getAttribute('aria-expanded'), 'false');
  } finally { slot.lifecycle.unmount(); }
});

test('registers chat renderer and thread context item without replacing composer or sidebar', () => {
  assert.equal(app.messageDirectives[0].id, 'aif-chat');
  assert.equal(app.threadContextItems.length, 1);
  assert.equal(app.threadContextItems[0].id, 'workflow');
  assert.equal(app.threadContextCardSections.length, 0);
  assert.equal(app.navPanels.length, 0);
});
test('persistent header control opens the registered workflow tab without dispatching a command', async () => {
  const header = app.threadActions.find(a => a.id === 'open-workflow')!;
  assert.equal(header.placement, 'header');
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  assert.equal(tab.availability, 'fixed'); assert.deepEqual(tab.context, { kind: 'thread' });
  const opened: unknown[] = [];
  const actionThread = {
    id: 'thr_test',
    projectId: 'proj_test',
    parentThreadId: null,
    parentNotifications: 'off' as const,
    archivedAt: null,
    pinnedAt: null,
    sectionId: null,
    isUnread: false,
    isHidden: false,
    status: 'idle' as const,
    environment: null,
  };
  const action = header.item({
    ...experimental_makeActionContext({ panel: experimental_makePanelController({ openTab: options => { opened.push(options); return true; } }) }),
    thread: actionThread,
    data: undefined,
  })!;
  assert.equal(action.label, 'AI Factory'); assert.equal(action.disabled, undefined);
  assert.equal(opened.length, 0);
  await action.run({ requestRename() {} });
  assert.deepEqual(opened, [{ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } }]);
});
test('workflow panel reads its owning thread and exposes maintenance without a transcript card', async () => {
  const readThreads: string[] = []; let runs = 0;
  const s = data();
  s.readiness = [
    { id: 'install', label: 'Установить AI Factory', actionId: 'update-factory', state: 'done', skippable: false, anyOf: false, missing: [] },
    { id: 'context', label: 'Описать проект (/aif или aif-analyze)', actionId: 'setup-context', state: 'todo', skippable: false, anyOf: false, missing: [] },
  ];
  const tab = app.tabs.find((t): t is Extract<(typeof app.tabs)[number], { availability: 'fixed'; context: { kind: 'thread' } }> => t.id === 'workflow' && t.availability === 'fixed' && t.context.kind === 'thread')!;
  const slot = renderSlot(tab, { threadId: 'thr_panel', environment: { id: 'env_panel' } }, {
    rpc: { status: (input: any) => { readThreads.push(input.threadId); return s; }, run: () => { runs++; return { sent: true, message: 'Отправлено' }; } },
  });
  try {
    await slot.findByText('Проект не подготовлен к AI Factory');
    await slot.findByText('Основных шагов осталось: 1 из 2');
    assert.equal(slot.queryByRole('button', { name: 'Запустить: Описать проект (/aif или aif-analyze)' }), null, 'navigation shows a prompt, not the step list');
    fireEvent.click(slot.getByRole('button', { name: 'Версии и обновления' }));
    await slot.findByRole('button', { name: 'Обновить AI Factory' });
    fireEvent.click(slot.getByRole('tab', { name: 'Навигация' }));
    fireEvent.click(slot.getByRole('button', { name: 'Подготовить' }));
    assert.equal(slot.getByRole('tab', { name: /Настройки/ }).getAttribute('aria-selected'), 'true');
    await slot.findByRole('button', { name: 'Запустить: Описать проект (/aif или aif-analyze)' });
    assert.deepEqual(readThreads, ['thr_panel']); assert.equal(runs, 0);
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});
test('panel uses the BB provider/model picker and saves exactly its selection', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const saved: unknown[] = [];
  const view = (choice: unknown, research: unknown = { mode: 'self' }) => ({ choice, research, research2: { mode: 'self' }, research3: { mode: 'self' },
    verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
    configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }],
    defaults: null, appliedDefaults: null,
    children: [{ id: 'thr_child', title: 'Задача 1', status: 'active', providerId: 'codex', updatedAt: '2026-11-17T00:00:00Z', worktree: false, execution: null, fallback: null, mismatch: null }] });
  const slot = renderSlot(tab as any, { threadId: 'thr_panel', environment: { id: 'env_panel' } }, { rpc: {
    status: () => data(),
    delegation: () => view({ mode: 'self' }),
    setDelegation: (input: any) => { saved.push(input); return input.role === 'research' ? view({ mode: 'self' }, input.choice) : view(input.choice); },
  } });
  try {
    await slot.findByText('Задача 1');
    assert.ok(slot.getByText(/Codex · работает/));
    assert.ok(slot.queryByRole('button', { name: 'Сохранить' }) === null, 'element should be absent');
    fireEvent.click(slot.getByRole('tab', { name: /Настройки/ }));
    await slot.findByRole('button', { name: 'Изменить: Код' });
    const scoutsRow = slot.getByRole('button', { name: /Разведчики/ });
    assert.equal(scoutsRow.getAttribute('aria-expanded'), 'false');
    assert.equal(slot.queryByRole('button', { name: 'Изменить: Разведчик 1' }), null);
    fireEvent.click(scoutsRow);
    assert.equal(scoutsRow.getAttribute('aria-expanded'), 'true');
    for (const title of ['Код', 'Разведчик 1', 'Разведчик 2', 'Разведчик 3'])
      assert.ok(slot.getByRole('button', { name: `Изменить: ${title}` }), `edit button for ${title}`);
    assert.equal(slot.queryAllByRole('radiogroup').length, 0, 'role editors open only on «Изменить»');
    const openEditor = async (title: string) => {
      fireEvent.click(slot.getByRole('button', { name: `Изменить: ${title}` }));
      return slot.findByRole('radiogroup');
    };
    const closeEditor = (group: HTMLElement) => fireEvent.click(within(group.parentElement!).getByRole('button', { name: 'Отменить' }));
    let group = await openEditor('Разведчик 2');
    assert.equal(group.getAttribute('aria-label'), 'Кто ищет шаблоны');
    assert.ok(within(group).getByRole('radio', { name: 'Как разведчик 1' }), 'worker 2 has its own choice');
    closeEditor(group);
    group = await openEditor('Разведчик 3');
    assert.equal(group.getAttribute('aria-label'), 'Кто ищет связи');
    assert.ok(within(group).getByRole('radio', { name: 'Как разведчик 1' }));
    closeEditor(group);
    group = await openEditor('Код');
    assert.equal(group.getAttribute('aria-label'), 'Кто пишет код');
    fireEvent.click(within(group).getByRole('radio', { name: 'Другая модель' }));
    const picker = await slot.findByTestId('bb-provider-model-picker');
    assert.equal(picker.dataset.routingKind, 'environment'); assert.equal(picker.dataset.routingId, 'env_panel');
    fireEvent.change(slot.getByLabelText('Provider ID'), { target: { value: 'codex' } });
    fireEvent.change(slot.getByLabelText('Model'), { target: { value: 'gpt-6.2-sol' } });
    fireEvent.change(slot.getByLabelText('Reasoning level'), { target: { value: 'high' } });
    fireEvent.change(slot.getByLabelText('Service tier'), { target: { value: 'fast' } });
    fireEvent.click(slot.getByRole('button', { name: 'Apply execution selection' }));
    fireEvent.click(await slot.findByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.equal(saved.length, 1));
    assert.deepEqual(saved, [{ threadId: 'thr_panel', role: 'implement', choice: { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high', tier: 'fast' } }]);
    const codeRow = await slot.findByRole('button', { name: 'Изменить: Код' });
    await waitFor(() => assert.match(codeRow.textContent!, /GPT-6\.2 Sol Высокое Быстрый/));
    assert.ok(codeRow.querySelector('[data-provider-kind="agent"][data-provider-id="codex"]'));
    group = await openEditor('Разведчик 1');
    assert.equal(group.getAttribute('aria-label'), 'Кто исследует код');
    fireEvent.click(within(group).getByRole('radio', { name: 'Другая модель' }));
    await waitFor(() => assert.equal(slot.getAllByTestId('bb-provider-model-picker').length, 1));
    const research = within(slot.getAllByTestId('bb-provider-model-picker')[0]);
    fireEvent.change(research.getByLabelText('Provider ID'), { target: { value: 'codex' } });
    fireEvent.change(research.getByLabelText('Model'), { target: { value: 'gpt-6.2-luna' } });
    fireEvent.click(research.getByRole('button', { name: 'Apply execution selection' }));
    fireEvent.click(await slot.findByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.equal(saved.length, 2));
    assert.equal((saved[1] as any).role, 'research'); assert.equal((saved[1] as any).choice.model, 'gpt-6.2-luna');
    const researchRow = await slot.findByRole('button', { name: 'Изменить: Разведчик 1' });
    await waitFor(() => assert.match(researchRow.textContent!, /GPT-6\.2 Luna/));
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});
test('card renders real buttons, read-only progress and sends selected action once', async () => {
  let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => data(), run: () => { runs++; return { sent: true, message: 'Команда отправлена' }; } } });
  try {
    const button = await slot.findByRole('button', { name: 'Выполнить план' });
    const tasksToggle = await slot.findByRole('button', { name: /Задачи плана · 0\/1/ });
    assert.equal(tasksToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(slot.queryByText('1. Implement'), null);
    fireEvent.click(tasksToggle);
    assert.equal(tasksToggle.getAttribute('aria-expanded'), 'true');
    await slot.findByText('1. Implement');
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => assert.equal(runs, 1));
    assert.equal(slot.queryAllByRole('checkbox').length, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('dirty files show commit without an active plan and busy state disables it without sending', async () => {
  for (const busy of [false, true]) {
    const s = snapshot({ profile: 'aifhub-openspec', phase: 'done', target: null, candidates: [],
      worktree: { hasUncommitted: true }, threadState: busy ? 'active' : 'idle' });
    s.actions = workflowActions(s); let runs = 0;
    const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { runs++; return { sent: true, message: 'Отправлено' }; } } });
    try {
      const commit = await slot.findByRole('button', { name: 'Подготовить коммит' }) as HTMLButtonElement;
      assert.equal(commit.disabled, busy); assert.equal(runs, 0);
      assert.equal(slot.queryAllByRole('button', { name: 'Подготовить коммит' }).length, 1);
    } finally { slot.lifecycle.unmount(); }
  }
});
test('compact card explains blocked actions on keyboard focus while waiting for answers', async () => {
  const s = data(); s.threadState = 'awaiting_input'; s.pendingQuestions = 2;
  const slot = renderSlot({ component: app.threadContextItems[0].card!.component }, { threadId: 'thr_test', projectId: 'proj_test', environment: null }, { rpc: { status: () => s } });
  try {
    await slot.findByText(/ожидаю ответы: 2/);
    const button = slot.getByRole('button', { name: 'Выполнить план' });
    assert.equal(button.getAttribute('aria-disabled'), 'true');
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(button);
    const tooltip = await within(document.body).findByRole('tooltip');
    assert.match(tooltip.textContent!, /ожидаю ответы: 2/);
    assert.match(tooltip.textContent!, /aif-implement/);
    assert.equal(button.getAttribute('aria-describedby'), tooltip.id);
    fireEvent.click(button);
    assert.equal(slot.inspection.rpcCalls.some(call => call.method === 'run'), false);
  } finally { slot.lifecycle.unmount(); }
});

test('transcript cards hide while confirmation or native answers are pending and return after a reply', async () => {
  let s = data();
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    await slot.findByRole('button', { name: 'Выполнить план' });
    s.pendingConfirmation = true; await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await waitFor(() => assert.ok(slot.queryByLabelText('AI Factory workflow') === null, 'element should be absent'));
    s = data(); await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await slot.findByRole('button', { name: 'Выполнить план' });
    s.pendingQuestions = 1; await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    await waitFor(() => assert.ok(slot.queryByLabelText('AI Factory workflow') === null, 'element should be absent'));
    assert.equal(slot.inspection.rpcCalls.filter(c => c.method === 'run').length, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('compact card names a prose confirmation and prevents navigation without hiding progress', async () => {
  const s = data(); s.pendingConfirmation = true;
  const slot = renderSlot({ component: app.threadContextItems[0].card!.component }, { threadId: 'thr_test', projectId: 'proj_test', environment: null }, { rpc: { status: () => s } });
  try {
    await slot.findByText(/ожидается подтверждение пользователя/);
    await slot.findByText('0/1 задач');
    assert.equal(slot.getByRole('button', { name: 'Улучшить план' }).getAttribute('aria-disabled'), 'true');
    assert.equal(slot.getByRole('button', { name: 'Подробнее' }).hasAttribute('aria-disabled'), false);
  } finally { slot.lifecycle.unmount(); }
});
test('metadata failure removes stale actions instead of keeping executable old snapshot', async () => {
  let fails = false;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => { if (fails) throw new Error('metadata unavailable'); return data(); } } });
  try {
    await slot.findByRole('button', { name: 'Выполнить план' }); fails = true;
    fireEvent.click(slot.getByRole('button', { name: 'Обновить статус AI Factory' }));
    await slot.findByText('metadata unavailable');
    assert.ok(slot.queryByRole('button', { name: 'Выполнить план' }) === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});
test('the updates shortcut opens version controls and dispatch requires an explicit update click', async () => {
  const s = snapshot({ target: null, candidates: [] }); s.actions = workflowActions(s);
  let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: (v: any) => { assert.equal(v.actionId, 'update-factory'); runs++; return { sent: true, message: 'Отправлено' }; } } });
  try {
    const updates = await slot.findByRole('button', { name: '2.12.0' });
    assert.equal(updates.getAttribute('aria-expanded'), 'false');
    fireEvent.click(updates);
    const update = await slot.findByRole('button', { name: 'Обновить AI Factory' });
    await waitFor(() => assert.equal(updates.getAttribute('aria-expanded'), 'true'));
    await slot.findByRole('button', { name: 'Запустить aif' }); assert.equal(runs, 0);
    fireEvent.click(update); await waitFor(() => assert.equal(runs, 1));
  } finally { slot.lifecycle.unmount(); }
});
test('AIFHub context button is analyze and obeys busy-state disabling', async () => {
  const s = snapshot({ skills: ['aif-analyze'], threadState: 'active', extensions: [{ name: 'aifhub-extension', recordedVersion: '1.8.1', installedVersion: '1.8.1', state: 'present', source: 'local', contributions: [] }] }); s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Другие действия AI Factory' }));
    assert.equal((await slot.findByRole('button', { name: 'Запустить aif-analyze' }) as HTMLButtonElement).disabled, true);
  } finally { slot.lifecycle.unmount(); }
});

function suggestedData() { return { sourceKey: 'c'.repeat(64), fingerprint: 'a'.repeat(64), threadState: 'idle', items: ['aif-architecture', 'aif-roadmap'].map(id => ({ id, command: `$${id}`, available: true, reason: 'Из последнего ответа' })) }; }
const banner = app.composerCustomizations.find(c => c.id === 'suggested-commands')!.banners![0];

test('apply-all can answer an improve confirmation while ordinary navigation stays disabled and draft remains intact', async () => {
  let dismissed = false; let sends = 0;
  const proposal = { id: 'apply-improvements', label: 'Применить всё', kind: 'improve-approval', command: 'Применить предложенные улучшения плана demo.', available: true, reason: 'Только предложенный diff' };
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), text: 'Мой черновик' }, rpc: {
    suggestions: () => ({ ...suggestedData(), threadState: 'awaiting_input', items: [...(dismissed ? [] : [proposal]), suggestedData().items[0]] }),
    runSuggestion: (input: any) => { assert.equal(input.commandId, 'apply-improvements'); sends++; dismissed = true; return { sent: true, message: 'Подтверждение отправлено' }; },
  } });
  try {
    const apply = await slot.findByRole('button', { name: 'Применить всё' });
    assert.equal((apply as HTMLButtonElement).disabled, false);
    assert.equal((slot.getByRole('button', { name: '$aif-architecture' }) as HTMLButtonElement).disabled, true);
    assert.equal(sends, 0); fireEvent.click(apply); fireEvent.click(apply);
    await waitFor(() => assert.equal(sends, 1));
    await waitFor(() => assert.ok(slot.queryByRole('button', { name: 'Применить всё' }) === null, 'element should be absent'));
    assert.equal(slot.inspection.composer.text, 'Мой черновик');
  } finally { slot.lifecycle.unmount(); }
});

test('PASS with a null command renders without an error and labels its reason as explanation', async () => {
  const gate = { schema_version: 1, gate: 'rules', status: 'pass', blocking: false, blockers: [], affected_files: [],
    suggested_next: { command: null, reason: 'No explicit rule violations or rule updates required.' } };
  const fence = renderSlot(app.codeFenceRenderers[0], { code: JSON.stringify(gate), language: 'aif-gate-result', status: 'closed', index: 0, message: props.message, Original: () => JSON.stringify(gate) });
  try { fence.getByText('Данные gate · rules · PASS'); assert.ok(fence.queryByRole('alert') === null, 'element should be absent'); }
  finally { fence.lifecycle.unmount(); }
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') },
    rpc: { suggestions: () => ({ ...suggestedData(), items: [], gateError: null, gate }) } });
  try {
    await slot.findByText('rules · PASS в ответе'); slot.getByText('Пояснение:');
    assert.ok(slot.queryByText('Следующий шаг:') === null, 'element should be absent'); assert.ok(slot.queryByRole('alert') === null, 'element should be absent');
    assert.ok(slot.queryByText('Из ответа агента') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});
test('composer suggestions have a separate dismiss control and never dispatch during discovery or removal', async () => {
  assert.deepEqual(app.composerCustomizations.find(c => c.id === 'suggested-commands')!.scopes, ['thread']);
  let current = suggestedData(); let sends = 0;
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), text: 'Мой черновик' }, rpc: {
    suggestions: () => current,
    dismissSuggestion: (input: any) => { current = { ...current, items: current.items.filter(i => i.id !== input.commandId) }; return { dismissed: true }; },
    runSuggestion: () => { sends++; return { sent: false, stale: true, message: 'Не должно вызываться' }; },
  } });
  try {
    await slot.findByRole('button', { name: '$aif-architecture + ваш текст из поля' });
    await slot.findByRole('button', { name: '$aif-roadmap + ваш текст из поля' });
    fireEvent.click(slot.getByRole('button', { name: 'Удалить предложение $aif-architecture' }));
    await waitFor(() => assert(!slot.queryByRole('button', { name: '$aif-architecture + ваш текст из поля' })));
    assert(slot.getByRole('button', { name: '$aif-roadmap + ваш текст из поля' })); assert.equal(sends, 0);
    await slot.behavior.experimental_invalidateRpc(['thread:thr_test']);
    assert.ok(slot.queryByRole('button', { name: '$aif-architecture + ваш текст из поля' }) === null, 'element should be absent');
    assert.equal(slot.inspection.composer.text, 'Мой черновик');
  } finally { slot.lifecycle.unmount(); }
});
test('suggested command submits the composer draft once and a double click cannot send twice', async () => {
  let calls = 0; let dismissals = 0;
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), text: 'Keep draft' }, rpc: {
    suggestions: () => suggestedData(),
    runSuggestion: (input: any) => { assert.equal(input.commandId, 'aif-roadmap'); assert.equal(input.threadId, 'thr_test'); calls++;
      return { sent: false, message: 'Команда подставлена в поле ввода.', command: '$aif-roadmap',
        data: { source: 'aif-chat', sourceKey: 'c'.repeat(64), commandId: 'aif-roadmap', fingerprint: 'a'.repeat(64), gate: null } }; },
    dismissSuggestion: () => { dismissals++; return { dismissed: true }; },
  } });
  try {
    const button = await slot.findByRole('button', { name: '$aif-roadmap + ваш текст из поля' }); assert.equal(calls, 0);
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => assert.equal(calls, 1));
    await waitFor(() => assert.equal(slot.inspection.composer.submits.length, 1));
    const submit = slot.inspection.composer.submits[0];
    assert.equal(submit.experimental_mode, 'queue-if-active');
    assert.equal((submit.experimental_data as any).source, 'aif-chat');
    assert.equal((submit.experimental_data as any).commandId, 'aif-roadmap');
    await waitFor(() => assert.equal(dismissals, 1));
    assert.equal(slot.inspection.composer.text, '');
  } finally { slot.lifecycle.unmount(); }
});
test('a fix suggestion submits after BB sees the inserted command in the initially empty composer', async () => {
  const command = '$aif-fix Исправить ошибки наблюдателя';
  let renderedText = '';
  function ComposerWithSuggestion() {
    const { text } = useComposer();
    useLayoutEffect(() => { renderedText = text; }, [text]);
    return createElement(banner.component, {});
  }
  const slot = renderSlot({ component: ComposerWithSuggestion }, {}, {
    composer: {
      scope: threadScope('thr_test'),
      get submittingBlockedReason() { return renderedText ? null : 'Type a message first.'; },
    },
    rpc: {
      suggestions: () => ({ ...suggestedData(), items: [{ id: 'aif-fix', command, available: true, reason: 'Исправить замечания' }] }),
      runSuggestion: () => ({ sent: false, message: 'Команда подставлена в поле ввода.', command }),
      dismissSuggestion: () => ({ dismissed: true }),
    },
  });
  try {
    assert.equal(slot.inspection.composer.text, '');
    fireEvent.click(await slot.findByRole('button', { name: command }));
    await waitFor(() => {
      assert.equal(slot.queryByRole('alert')?.textContent, undefined);
      assert.equal(slot.inspection.composer.submits.length, 1);
    });
    assert.equal(slot.inspection.composer.text, '');
  } finally { slot.lifecycle.unmount(); }
});
test('empty composer plus a topic chip fills the draft and focuses without submitting', async () => {
  let dismissals = 0;
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => ({ ...suggestedData(), items: [{ id: 'aif-plan', command: '/aif-plan', available: true, reason: 'Из последнего ответа' }] }),
    runSuggestion: () => ({ sent: false, message: 'Команда подставлена в поле ввода.', command: '/aif-plan',
      data: { source: 'aif-chat', sourceKey: 'c'.repeat(64), commandId: 'aif-plan', fingerprint: 'a'.repeat(64), gate: null } }),
    dismissSuggestion: () => { dismissals++; return { dismissed: true }; },
  } });
  try {
    const button = await slot.findByRole('button', { name: '/aif-plan' });
    const focusBefore = slot.inspection.composer.focusCount;
    fireEvent.click(button);
    await waitFor(() => assert.equal(slot.inspection.composer.text, '/aif-plan '));
    await waitFor(() => assert.equal(dismissals, 1));
    assert.equal(slot.inspection.composer.focusCount, focusBefore + 1);
    assert.equal(slot.inspection.composer.submits.length, 0);
    await slot.findByText('Команда подставлена в поле ввода.');
  } finally { slot.lifecycle.unmount(); }
});
test('composer with text plus a chip submits the command with the draft as the topic', async () => {
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), text: 'добавь логин' }, rpc: {
    suggestions: () => ({ ...suggestedData(), items: [{ id: 'aif-verify', command: '/aif-verify', available: true, reason: 'Из последнего ответа' }] }),
    runSuggestion: () => ({ sent: false, message: 'Отправлено', command: '/aif-verify',
      data: { source: 'aif-chat', sourceKey: 'c'.repeat(64), commandId: 'aif-verify', fingerprint: 'a'.repeat(64), gate: null } }),
    dismissSuggestion: () => ({ dismissed: true }),
  } });
  try {
    const button = await slot.findByRole('button', { name: '/aif-verify + ваш текст из поля' });
    fireEvent.click(button);
    await waitFor(() => assert.equal(slot.inspection.composer.submits.length, 1));
    const submit = slot.inspection.composer.submits[0];
    assert.equal(submit.experimental_mode, 'queue-if-active');
    assert.equal((submit.experimental_data as any).source, 'aif-chat');
    assert.equal((submit.experimental_data as any).commandId, 'aif-verify');
    assert.equal(slot.inspection.composer.text, '');
  } finally { slot.lifecycle.unmount(); }
});
test('standalone /aif-commit chip submits without composer draft text and preserves the user draft', async () => {
  const { createElement, useLayoutEffect } = await import('react');
  const { useComposer } = await import('@get-bb/plugin-sdk/app');
  let submittedText = '';
  function Wrapper() {
    const c = useComposer();
    useLayoutEffect(() => { if (c.text === '/aif-commit') submittedText = c.text; }, [c.text]);
    return createElement(banner.component, {});
  }
  const slot = renderSlot({ component: Wrapper }, {}, {
    composer: { scope: threadScope('thr_test'), text: 'Сделай архитектурный рефакторинг' },
    rpc: {
      suggestions: () => ({ ...suggestedData(), items: [{ id: 'aif-commit', command: '/aif-commit', available: true, reason: 'Следующий шаг' }] }),
      runSuggestion: () => ({ sent: false, message: 'Отправлено', command: '/aif-commit',
        data: { source: 'aif-chat', sourceKey: 'c'.repeat(64), commandId: 'aif-commit', fingerprint: 'a'.repeat(64), gate: null } }),
      dismissSuggestion: () => ({ dismissed: true }),
    },
  });
  try {
    const button = await slot.findByRole('button', { name: '/aif-commit' });
    fireEvent.click(button);
    await waitFor(() => assert.equal(slot.inspection.composer.submits.length, 1));
    assert.equal(submittedText, '/aif-commit');
    await waitFor(() => assert.equal(slot.inspection.composer.text, 'Сделай архитектурный рефакторинг'));
  } finally { slot.lifecycle.unmount(); }
});
test('stale chip result shows a notice without touching the composer or dismissing', async () => {
  let dismissals = 0;
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), text: 'Keep draft' }, rpc: {
    suggestions: () => suggestedData(),
    runSuggestion: () => ({ sent: false, stale: true, message: 'Карточка обновилась. Проверьте задачу и нажмите ещё раз.' }),
    dismissSuggestion: () => { dismissals++; return { dismissed: true }; },
  } });
  try {
    const button = await slot.findByRole('button', { name: '$aif-roadmap + ваш текст из поля' });
    fireEvent.click(button);
    await slot.findByText('Карточка обновилась. Проверьте задачу и нажмите ещё раз.');
    assert.equal(slot.inspection.composer.text, 'Keep draft');
    assert.equal(slot.inspection.composer.submits.length, 0);
    assert.equal(slot.inspection.composer.focusCount, 0);
    assert.equal(dismissals, 0);
  } finally { slot.lifecycle.unmount(); }
});
test('busy composer disables command launch but allows removing a suggestion', async () => {
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), isRunning: true }, rpc: { suggestions: () => suggestedData() } });
  try {
    assert.equal((await slot.findByRole('button', { name: '$aif-roadmap' }) as HTMLButtonElement).disabled, true);
    assert.equal((slot.getByRole('button', { name: 'Удалить предложение $aif-roadmap' }) as HTMLButtonElement).disabled, false);
  } finally { slot.lifecycle.unmount(); }
});
test('suggestion banner follows composer scope and rejects an old thread response arriving late', async () => {
  let finishOld!: (value: ReturnType<typeof suggestedData>) => void;
  const old = new Promise<ReturnType<typeof suggestedData>>(resolve => { finishOld = resolve; });
  const fresh = { ...suggestedData(), items: [{ id: 'aif-plan', command: '$aif-plan', available: true, reason: 'New thread' }] };
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_old') }, rpc: { suggestions: (input: any) => input.threadId === 'thr_old' ? old : fresh } });
  try {
    await slot.behavior.setComposerScope(threadScope('thr_new'));
    await slot.findByRole('button', { name: '$aif-plan' });
    finishOld(suggestedData());
    await waitFor(() => assert(!slot.queryByRole('button', { name: '$aif-roadmap' })));
    await slot.behavior.setComposerScope({ kind: 'new-thread', projectId: 'proj_test' });
    assert.ok(slot.queryByRole('button', { name: '$aif-plan' }) === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('string blocker gates render valid collapsed JSON and show both blocking findings above the composer', async () => {
  const code = JSON.stringify({ schema_version: 1, gate: 'review', status: 'fail', blocking: true,
    blockers: ['R1: Worker drops read_only restrictions.', 'R2: Deleted review target is accepted.'],
    affected_files: ['worker/src/api/OrkoraApiClient.ts'], suggested_next: { command: '$aif-fix', reason: 'Fix R1 and R2.' } });
  const renderer = app.codeFenceRenderers.find(item => item.id === 'gate-data')!;
  const document = renderSlot(renderer, { code, language: 'aif-gate-result', status: 'closed', index: 0, message: props.message, Original: () => code });
  try {
    assert(document.getByText('Данные gate · review · FAIL'));
    assert.ok(document.queryByRole('alert') === null, 'element should be absent');
  } finally { document.lifecycle.unmount(); }
  const parsed = parseReplyGate('```aif-gate-result\n' + code + '\n```');
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => ({ ...suggestedData(), gate: parsed.gate, gateError: parsed.error,
      items: [{ id: 'aif-fix', command: '$aif-fix', available: true, reason: 'Fix R1 and R2.' }] }),
  } });
  try {
    await slot.findByText('review · FAIL в ответе');
    assert(slot.getByText('Worker drops read_only restrictions.')); assert(slot.getByText('Deleted review target is accepted.'));
    assert(slot.getByText('Блокирующие проблемы · 2')); assert(slot.getByText('Блокирует следующий этап'));
    assert.equal((slot.getByRole('button', { name: '$aif-fix' }) as HTMLButtonElement).disabled, false);
    assert.ok(slot.queryByRole('alert') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('disabled suggestions show the missing skill visibly on mobile while sync remains clickable', async () => {
  const reason = 'Команда aif-commit не установлена для codex. Добавьте этот skill в установку AI Factory проекта.';
  let sends = 0;
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => ({ ...suggestedData(), items: [
      { id: 'aif-mode', command: '$aif-mode sync', available: true, reason: 'Из ответа агента' },
      { id: 'aif-commit', command: '$aif-commit', available: false, reason },
    ] }),
    runSuggestion: (input: any) => { assert.equal(input.commandId, 'aif-mode'); sends++; return { sent: true, message: 'Отправлено' }; },
  } });
  try {
    const sync = await slot.findByRole('button', { name: '$aif-mode sync' });
    assert.equal((sync as HTMLButtonElement).disabled, false);
    assert.equal((slot.getByRole('button', { name: '$aif-commit' }) as HTMLButtonElement).disabled, true);
    assert.equal(slot.getByRole('note').textContent, reason); assert.equal(sends, 0);
    fireEvent.click(sync); await waitFor(() => assert.equal(sends, 1));
  } finally { slot.lifecycle.unmount(); }
});

test('a valid FAIL with trailing summary shows a format note, both blockers and fix without an invalid-gate alert', async () => {
  const gate = { schema_version: 1, gate: 'review', status: 'fail', blocking: true,
    blockers: [{ id: 'windows-project-path-prefix', severity: 'error', summary: 'Windows paths do not match.' },
      { id: 'worker-failure-aborts-run-burns-attempts', severity: 'error', summary: 'Sibling attempts are consumed.' }],
    affected_files: ['src/core/swarm/runtime.ts'], suggested_next: { command: '$aif-fix', reason: 'Fix findings.' } };
  const parsed = parseReplyGate('```aif-gate-result\n' + JSON.stringify(gate) + '\n```\nИтог: обе находки блокирующие.');
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => ({ ...suggestedData(), gate: parsed.gate, gateError: parsed.error, gateWarning: parsed.warning,
      items: [{ id: 'aif-fix', command: '$aif-fix', available: true, reason: 'Fix findings.' }] }),
  } });
  try {
    await slot.findByText('review · FAIL в ответе');
    assert(slot.getByText('Windows paths do not match.')); assert(slot.getByText('Sibling attempts are consumed.'));
    assert.match(slot.getByRole('note').textContent!, /^Формат ответа: После gate/);
    assert.ok(slot.queryByRole('alert') === null, 'element should be absent');
    assert.equal((slot.getByRole('button', { name: '$aif-fix' }) as HTMLButtonElement).disabled, false);
  } finally { slot.lifecycle.unmount(); }
  const pass = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => ({ ...suggestedData(), gate: { ...gate, status: 'pass', blocking: false, blockers: [], suggested_next: null },
      gateError: null, gateWarning: parsed.warning, items: [] }),
  } });
  try { await pass.findByText('Переход не подтверждён'); assert.ok(pass.queryByText('Не блокирует') === null, 'element should be absent'); }
  finally { pass.lifecycle.unmount(); }
});

test('gate problems remain visible even with no suggested command', async () => {
  const data = { ...suggestedData(), items: [], gateError: null, gate: { schema_version: 1, gate: 'verify', status: 'fail', blocking: true, blockers: [{ id: 'verify-1', severity: 'error', file: 'src/demo.ts', summary: 'Required behavior is missing.' }], affected_files: ['src/demo.ts'], suggested_next: null } };
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: { suggestions: () => data } });
  try {
    await slot.findByText('verify · FAIL в ответе');
    await slot.findByText('Required behavior is missing.');
    assert(slot.getByText('Блокирует следующий этап')); assert(slot.getByText('Блокирующие проблемы · 1'));
    assert.ok(slot.queryByText('Из ответа агента') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('non-blocking WARN with entries in blockers explains the format without labelling them blocking', async () => {
  const code = JSON.stringify({ schema_version: 1, gate: 'verify', status: 'warn', blocking: false,
    blockers: [{ id: 'rules-gate-evidence-missing', severity: 'warning', summary: 'Нет сохранённого результата проверки правил.' },
      { id: 'coverage-partial-requirements', severity: 'warning', summary: 'Отчёт показывает частичное покрытие.' }],
    affected_files: [], suggested_next: null });
  const parsed = parseReplyGate('```aif-gate-result\n' + code + '\n```');
  const renderer = app.codeFenceRenderers.find(item => item.id === 'gate-data')!;
  const document = renderSlot(renderer, { code, language: 'aif-gate-result', status: 'closed', index: 0, message: props.message, Original: () => code });
  try {
    assert.match(document.getByRole('alert').textContent!, /"blockers": \[\].*в текст перед JSON/);
  } finally { document.lifecycle.unmount(); }

  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => ({ ...suggestedData(), gate: parsed.gate, gateError: parsed.error, items: [] }),
  } });
  try {
    await slot.findByText('verify · WARN в ответе');
    assert(slot.getByText('Переход не подтверждён'));
    assert(slot.getByText('Замечания из блока blockers · 2'));
    assert(slot.getByText('Нет сохранённого результата проверки правил.'));
    assert.match(slot.getByRole('alert').textContent!, /"blockers": \[\]/);
    assert.equal(slot.queryByText(/^Блокирующие проблемы|^Не блокирует$/), null);
  } finally { slot.lifecycle.unmount(); }
});

test('non-blocking gate reason and command render independently; dismiss does not hide the report', async () => {
  let data = { ...suggestedData(), items: [{ id: 'aif-commit', command: '$aif-commit', available: true, reason: 'Only non-blocking warnings remain.' }], gateError: null, gate: { schema_version: 1, gate: 'verify', status: 'warn', blocking: false, blockers: [], affected_files: ['src/demo.ts'], suggested_next: { command: '/aif-commit', reason: 'Only non-blocking warnings remain.' } } };
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => data, dismissSuggestion: () => { data = { ...data, items: [] }; return { dismissed: true }; },
  } });
  try {
    await slot.findByText('verify · WARN в ответе');
    assert(slot.getByText(/Only non-blocking warnings remain/));
    fireEvent.click(slot.getByRole('button', { name: 'Удалить предложение $aif-commit' }));
    await waitFor(() => assert(!slot.queryByRole('button', { name: '$aif-commit' })));
    assert(slot.getByText('verify · WARN в ответе')); assert(slot.getByText('Блокирующих проблем нет.'));
  } finally { slot.lifecycle.unmount(); }
});

test('readiness block in the tab: one run button on the first todo step, skip RPC, collapsed when ready, absent from chat cards', async () => {
  const { applyRan, readinessSteps } = await import('../src/workflow/readiness.ts');
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data(); s.readiness = readinessSteps({ configured: true, contextSkill: true, files: {}, paths: {} });
  let runs: string[] = []; const skips: unknown[] = [];
  const rpc = { status: () => s, run: (input: any) => { runs.push(input.actionId); return { sent: true, message: 'Отправлено' }; },
    setReadinessSkip: (input: any) => { skips.push(input); return { ok: true }; } };
  let slot = renderSlot(tab as any, { threadId: 'thr_panel', environment: { id: 'env_panel' } }, { rpc });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Подготовить' }));
    const prepRegion = within(await slot.findByRole('region', { name: 'Подготовка проекта' }));
    await prepRegion.findByText('Выполнено · 1', { exact: false });
    const run = await prepRegion.findByRole('button', { name: /^Запустить: Описать проект/ });
    assert.equal(prepRegion.getAllByRole('button', { name: /^Запустить: / }).length, s.readiness.filter(step => step.state === 'todo').length, 'every unfinished step can be run');
    await prepRegion.findByRole('button', { name: 'Запустить: Настроить CI' });
    assert.ok(prepRegion.queryByText('Настройка контекста проекта') === null, 'element should be absent');
    assert.ok(prepRegion.queryByText('Дополнительно') === null, 'element should be absent');
    assert.equal(prepRegion.queryByText(/^Не найдено:/), null, 'missing files stay behind «?» to keep rows one line high');
    fireEvent.click(await prepRegion.findByRole('button', { name: 'Что делает шаг «Описать проект (/aif или aif-analyze)»' }));
    await prepRegion.findByText('Не найдено: .ai-factory/DESCRIPTION.md, .ai-factory/config.yaml, .ai-factory/rules/base.md, AGENTS.md');
    assert.equal(prepRegion.queryByText(/^любой из:/), null, "any-of file lists live behind «?» to keep phone rows short");
    fireEvent.click(run);
    await waitFor(() => assert.deepEqual(runs, ['setup-context']));
    fireEvent.click(prepRegion.getByRole('button', { name: 'Пропустить: Настроить CI' }));
    await waitFor(() => assert.deepEqual(skips, [{ threadId: 'thr_panel', stepId: 'ci', skipped: true }]));
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
  const files = Object.fromEntries(['.ai-factory/DESCRIPTION.md', '.ai-factory/config.yaml', '.ai-factory/rules/base.md', 'AGENTS.md', '.ai-factory/ARCHITECTURE.md', 'lefthook.yml', 'Jenkinsfile', 'docs/index.md', '.ai-factory/RULES.md', 'Makefile', 'Dockerfile'].map(f => [f, true]));
  s.readiness = applyRan(readinessSteps({ configured: true, contextSkill: true, files, paths: {} }), ['docs']);
  slot = renderSlot(tab as any, { threadId: 'thr_panel', environment: { id: 'env_panel' } }, { rpc });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const prepDisclosure = await slot.findByRole('button', { name: /Подготовка проекта.*Готово/ });
    assert.equal(prepDisclosure.getAttribute('aria-expanded'), 'false');
    fireEvent.click(prepDisclosure);
    assert.equal(prepDisclosure.getAttribute('aria-expanded'), 'true');
    await slot.findByRole('region', { name: 'Подготовка проекта' });
    assert.ok(slot.queryByText('Выполните шаги по порядку, чтобы AI Factory работал полностью') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
  const card = renderSlot(app.messageDirectives[0] as any, props as any, { rpc });
  try {
    await card.findByRole('button', { name: 'Выполнить план' });
    assert.ok(card.queryByText('Подготовка проекта') === null, 'element should be absent');
    assert.ok(card.queryByText('Проект готов к работе через AI Factory') === null, 'element should be absent');
  } finally { card.lifecycle.unmount(); }
});

test('each check row has a plain help title and expands in the 2x3 optional checks grid without launching', async () => {
  const { checkHelp } = await import('../src/checks/check-actions.ts');
  const s = data();
  s.checks = [{ id: 'verify', label: 'Соответствие плану', state: 'notrun', detail: 'Отчёт проверки не найден', path: null, required: false }];
  s.actions = workflowActions(s); let runs = 0;
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s, run: () => { runs++; return { sent: true, message: 'Отправлено' }; } } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: /Дополнительные проверки/ }));
    const labelEl = slot.getByText('Соответствие плану');
    assert.equal(labelEl.getAttribute('title'), checkHelp.verify);
    assert.equal(runs, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('each readiness step has a «?» button that explains the step without running it', async () => {
  const { readinessSteps, readinessHelp } = await import('../src/workflow/readiness.ts');
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data(); s.readiness = readinessSteps({ configured: true, contextSkill: true, files: {}, paths: {} });
  let runs = 0;
  const slot = renderSlot(tab as any, { threadId: 'thr_panel', environment: { id: 'env_panel' } }, { rpc: { status: () => s, run: () => { runs++; return { sent: true, message: 'Отправлено' }; } } });
  try {
    for (const step of s.readiness) assert.ok(readinessHelp[step.id], `help for ${step.id}`);
    fireEvent.click(await slot.findByRole('button', { name: 'Подготовить' }));
    const button = await slot.findByRole('button', { name: 'Что делает шаг «Настроить CI»' });
    assert.ok(slot.queryByText(readinessHelp.ci) === null, 'element should be absent');
    fireEvent.click(button);
    await slot.findByText(readinessHelp.ci);
    fireEvent.click(button);
    await waitFor(() => assert.ok(slot.queryByText(readinessHelp.ci) === null, 'element should be absent'));
    assert.equal(runs, 0);
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('«Другие команды» in the tab offers roadmap and archive with a «?» each', async () => {
  const { toolHelp } = await import('../src/checks/check-actions.ts');
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data(); s.skills = [...s.skills, 'aif-docs', 'aif-roadmap', 'aif-rules', 'aif-build-automation', 'aif-dockerize', 'aif-archive'];
  s.actions = workflowActions(s);
  const tools = s.actions.filter(a => toolHelp[a.id]);
  assert.deepEqual(tools.map(a => a.id), Object.keys(toolHelp));
  assert.ok(tools.every(a => a.available && a.group === 'setup'));
  assert.match(tools.find(a => a.id === 'roadmap-setup')!.command, /^[/$]aif-roadmap$/);
  const runs: string[] = [];
  const slot = renderSlot(tab as any, { threadId: 'thr_panel', environment: { id: 'env_panel' } }, { rpc: { status: () => s, run: (input: any) => { runs.push(input.actionId); return { sent: true, message: 'Отправлено' }; } } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    fireEvent.click(await slot.findByRole('button', { name: /Инструменты и версии/ }));
    await slot.findByText('Другие команды', { selector: '*' });
    const help = await slot.findByRole('button', { name: 'Что делает «Roadmap»' });
    fireEvent.click(help);
    await slot.findByText(toolHelp['roadmap-setup']);
    assert.deepEqual(runs, []);
    fireEvent.click(await slot.findByRole('button', { name: 'Roadmap' }));
    await waitFor(() => assert.deepEqual(runs, ['roadmap-setup']));
  } finally { slot.lifecycle.unmount(); }
});

function delegView(patch: {
  configured?: boolean;
  children?: any[]; defaults?: any; handoffDefaults?: any; aifConfigDefaults?: any; workflowModeDefault?: any; appliedDefaults?: string | null;
  providers?: any[]; verify?: any; review?: any; checkersEnabled?: { verify: boolean; review: boolean };
} = {}) {
  return { choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
    verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
    configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }],
    children: [], defaults: null, handoffDefaults: null, aifConfigDefaults: null, workflowModeDefault: null, appliedDefaults: null, ...patch };
}

test('the panel tab splits navigation and settings between current work and one-time configuration', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const slot = renderSlot(tab as any, { threadId: 'thr_split', environment: { id: 'env_split' } }, { rpc: { status: () => s, delegation: () => delegView() } });
  try {
    slot.getByRole('tablist', { name: 'Раздел панели' });
    await slot.findByText('Сейчас');
    assert.ok(slot.queryByText('Исполнители') === null, 'element should be absent');
    fireEvent.click(slot.getByRole('tab', { name: /Настройки/ }));
    await slot.findByRole('button', { name: 'Изменить: Код' });
    slot.getByRole('button', { name: /Разведчики/ });
    slot.getByRole('button', { name: /По умолчанию.*Не заданы/ });
    const extra = within(slot.getByRole('region', { name: 'Дополнительно' }));
    extra.getByRole('button', { name: /Оценка кнопок/ });
    extra.getByRole('button', { name: /Инструменты и версии/ });
    assert.ok(slot.queryByText('Сейчас') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('a message card has no navigation/settings switcher', async () => {
  const s = data();
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    await slot.findByRole('button', { name: 'Выполнить план' });
    assert.ok(slot.queryByRole('tablist') === null, 'element should be absent');
    assert.ok(slot.queryByRole('tab') === null, 'element should be absent');
  } finally { slot.lifecycle.unmount(); }
});

test('«В работе» lists child threads on navigation and hides when there are none', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const child = { id: 'thr_child', title: 'Задача 1', status: 'active', providerId: 'codex', updatedAt: '2026-11-17T00:00:00Z', worktree: false, execution: null, fallback: null, mismatch: null };
  const busy = renderSlot(tab as any, { threadId: 'thr_working', environment: { id: 'env_working' } }, { rpc: { status: () => s, delegation: () => delegView({ children: [child] }) } });
  try {
    await busy.findByText('Задача 1');
    busy.getByText('В работе');
  } finally { busy.lifecycle.unmount(); }
  const idle = renderSlot(tab as any, { threadId: 'thr_idle', environment: { id: 'env_idle' } }, { rpc: { status: () => s, delegation: () => delegView({ children: [] }) } });
  try {
    await idle.findByRole('tab', { name: /Навигация/ });
    await waitFor(() => assert(idle.inspection.rpcCalls.some(c => c.method === 'delegation')));
    assert.ok(idle.queryByText('В работе') === null, 'element should be absent');
    assert.ok(idle.queryByText('Задача 1') === null, 'element should be absent');
  } finally { idle.lifecycle.unmount(); }
});

test('«В работе» shows active threads immediately, collapses completed ones, and caps expanded history at 5 with show-more', async () => {
  const s = data();
  const children = [
    { id: 'thr_active', title: 'Активная задача', status: 'active', providerId: 'codex', updatedAt: '2026-11-17T00:00:00Z', worktree: false, execution: null, fallback: null, mismatch: null },
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `thr_done_${i + 1}`,
      title: `Завершённая задача ${i + 1}`,
      status: 'idle',
      providerId: 'codex',
      updatedAt: `2026-11-17T00:00:0${i + 1}Z`,
      worktree: false,
      execution: null,
      fallback: null,
      mismatch: null,
    })),
  ];
  const rpc = { status: () => s, delegation: () => delegView({ children }) };
  const inlineCard = renderSlot(app.messageDirectives[0], props, { rpc });
  try {
    const section = within(await inlineCard.findByRole('region', { name: 'В работе' }));
    assert(section.getByText('Активная задача'));
    assert(section.getByText(/работает/));
    assert(section.getByText('1 активна'));
    assert.equal(inlineCard.queryByText('Завершённая задача 7'), null);
    // Completed tasks live in the compact bottom bar of the redesigned inline card
    fireEvent.click(inlineCard.getByRole('button', { name: /Завершённые задачи · 7/ }));
    assert(inlineCard.getByText('Завершённая задача 7'));
    assert(inlineCard.getByText('Завершённая задача 3'));
    assert.equal(inlineCard.queryByText('Завершённая задача 2'), null);
    fireEvent.click(inlineCard.getByRole('button', { name: 'Показать ещё 2' }));
    assert(inlineCard.getByText('Завершённая задача 2'));
    assert(inlineCard.getByText('Завершённая задача 1'));
  } finally { inlineCard.lifecycle.unmount(); }

  const panel = renderSlot(app.tabs.find(tab => tab.id === 'workflow')!, { threadId: 'thr_ctx_working', environment: null } as any, { rpc });
  try {
    const section = within(await panel.findByRole('region', { name: 'В работе' }));
    assert(section.getByText('Активная задача'));
    assert.equal(section.queryByText('Завершённая задача 7'), null);
    fireEvent.click(section.getByRole('button', { name: /Завершённые задачи/ }));
    assert(section.getByText('Завершённая задача 7'));
  } finally { panel.lifecycle.unmount(); }

  const erroredRpc = {
    status: () => s,
    delegation: () => delegView({
      children: [{ id: 'thr_err', title: 'Упавшая задача', status: 'error', providerId: 'codex', updatedAt: '2026-11-17T00:00:00Z', worktree: false, execution: null, fallback: null, mismatch: null }],
    }),
  };
  const erroredPanel = renderSlot(app.tabs.find(tab => tab.id === 'workflow')!, { threadId: 'thr_err_working', environment: null } as any, { rpc: erroredRpc });
  try {
    const section = within(await erroredPanel.findByRole('region', { name: 'В работе' }));
    assert(section.getByText('Упавшая задача'));
    assert(section.getByText('1 с ошибкой'));
    assert.equal(section.queryByText(/активна/), null);
  } finally { erroredPanel.lifecycle.unmount(); }
});

test('defaults block disables apply without defaults and takes roles from this project', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const calls: any[] = [];
  const slot = renderSlot(tab as any, { threadId: 'thr_defaults', environment: { id: 'env_defaults' } }, { rpc: {
    status: () => s, delegation: () => delegView(),
    setDelegationDefaults: (input: any) => { calls.push(input); return delegView(); },
  } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    await slot.findByRole('button', { name: 'Изменить: Код' });
    fireEvent.click(await slot.findByRole('button', { name: /По умолчанию.*Не заданы/ }));
    assert.equal((await slot.findByRole('button', { name: 'Применить к этому проекту' }) as HTMLButtonElement).disabled, true);
    fireEvent.click(slot.getByRole('button', { name: 'Взять из этого проекта' }));
    await waitFor(() => assert.deepEqual(calls, [{ threadId: 'thr_defaults', action: 'from-project' }]));
  } finally { slot.lifecycle.unmount(); }
});

test('auto-applied defaults appear as a status callout inside settings', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const applied = 'Применены модели по умолчанию: Код — devin/swe-2-flash';
  const slot = renderSlot(tab as any, { threadId: 'thr_applied', environment: { id: 'env_applied' } }, { rpc: {
    status: () => s, delegation: () => delegView({ appliedDefaults: applied }),
  } });
  try {
    await slot.findByText('Сейчас');
    assert.ok(slot.queryByText(/Применены модели по умолчанию/) === null, 'element should be absent');
    fireEvent.click(slot.getByRole('tab', { name: /Настройки/ }));
    const found = await slot.findAllByText(applied);
    assert(found.some(el => el.closest('[role="status"]')));
  } finally { slot.lifecycle.unmount(); }
});

function scoringView(patch: Record<string, unknown> = {}) {
  return { enabled: false, source: 'catalog', catalogName: null, catalogAvailable: true, connection: null,
    catalogNames: ['GEMINI_API_KEY_AISTUDIO'], manualKeySet: false, lastError: null, lastScoredAt: null, ...patch };
}

test('readiness rows show «Пропустить» and «Запустить» as buttons right in the row', async () => {
  const { readinessSteps } = await import('../src/workflow/readiness.ts');
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data(); s.readiness = readinessSteps({ configured: true, contextSkill: true, files: {}, paths: {} });
  const runs: string[] = []; const skips: unknown[] = [];
  const slot = renderSlot(tab as any, { threadId: 'thr_expand', environment: { id: 'env_expand' } }, { rpc: {
    status: () => s, run: (input: any) => { runs.push(input.actionId); return { sent: true, message: 'Отправлено' }; },
    setReadinessSkip: (input: any) => { skips.push(input); return { ok: true }; },
  } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Подготовить' }));
    await slot.findByRole('region', { name: 'Подготовка проекта' });
    const skip = await slot.findByRole('button', { name: 'Пропустить: Настроить CI' });
    assert.equal(skip.textContent, 'Пропустить');
    assert.equal(slot.queryByRole('button', { name: /^Пропустить: Описать проект/ }), null, 'core steps cannot be skipped');
    fireEvent.click(skip);
    await waitFor(() => assert.deepEqual(skips, [{ threadId: 'thr_expand', stepId: 'ci', skipped: true }]));
    assert.equal(runs.length, 0);
    const run = slot.getByRole('button', { name: 'Запустить: Настроить CI' });
    assert.equal(run.textContent, 'Запустить');
    fireEvent.click(run);
    await waitFor(() => assert.deepEqual(runs, ['ci-setup']));
  } finally { slot.lifecycle.unmount(); }
});

test('an executor row is a single button that toggles aria-expanded and reveals the model picker', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const view = { ...delegView(), choice: { mode: 'bb' as const, providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high' } };
  const slot = renderSlot(tab as any, { threadId: 'thr_roles', environment: { id: 'env_roles' } }, { rpc: { status: () => s, delegation: () => view } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const row = await slot.findByRole('button', { name: 'Изменить: Код' });
    assert.equal(row.getAttribute('aria-expanded'), 'false');
    assert.match(row.parentElement!.textContent!, /Код/);
    assert.match(row.parentElement!.textContent!, /GPT-6\.2 Sol Высокое/);
    assert.ok(row.querySelector('[data-provider-kind="agent"][data-provider-id="codex"]'));
    fireEvent.click(row);
    assert.equal(row.getAttribute('aria-expanded'), 'true');
    await slot.findByRole('radiogroup', { name: 'Кто пишет код' });
    await slot.findByTestId('bb-provider-model-picker');
    fireEvent.click(row);
    assert.equal(row.getAttribute('aria-expanded'), 'false');
    await waitFor(() => assert.ok(slot.queryByRole('radiogroup') === null, 'element should be absent'));
  } finally { slot.lifecycle.unmount(); }
});

test('scored chips sort by probability with percent badges; the top chip is highlighted and unscored ones have no badge', async () => {
  const items = [
    { id: 'aif-commit', command: '/aif-commit', available: true, reason: 'Ответ', probability: null },
    { id: 'aif-plan', command: '/aif-plan full #1', available: true, reason: 'Ответ', probability: 0.03 },
    { id: 'aif-verify', command: '/aif-verify @plan.md', available: true, reason: 'Ответ', probability: 0.96 },
    { id: 'aif-fix', command: '/aif-fix refresh x so y', available: true, reason: 'Ответ', probability: 0.004 },
  ];
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: { suggestions: () => ({ ...suggestedData(), items }) } });
  try {
    await slot.findByRole('button', { name: '96% /aif-verify @plan.md' });
    const chips = [...slot.container.querySelectorAll('.aif-suggestion')];
    assert.equal(chips.length, 4);
    assert(chips[0].classList.contains('aif-suggestion-top'));
    assert(!chips[1].classList.contains('aif-suggestion-top'));
    assert(!chips[2].classList.contains('aif-suggestion-top'));
    assert(!chips[3].classList.contains('aif-suggestion-top'));
    assert.deepEqual([...slot.container.querySelectorAll('.aif-suggestion-score')].map(el => el.textContent), ['96%', '3%', '<1%']);
    assert.match(chips[0].textContent!, /\/aif-verify/);
    assert.match(chips[1].textContent!, /\/aif-plan/);
    assert.match(chips[2].textContent!, /\/aif-fix/);
    assert.match(chips[3].textContent!, /\/aif-commit/);
    assert.equal(chips[3].querySelector('.aif-suggestion-score'), null);
    assert.ok(slot.getByRole('button', { name: '/aif-commit' }));
  } finally { slot.lifecycle.unmount(); }
});

test('«Оценка кнопок» toggles scoring, hides the catalog without env-catalog and clears the manual key input', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const saved: any[] = [];
  let view = scoringView({ catalogAvailable: false, source: 'manual', catalogNames: [] });
  const slot = renderSlot(tab as any, { threadId: 'thr_score1', environment: { id: 'env_score1' } }, { rpc: {
    status: () => s, delegation: () => delegView(),
    chipScoring: () => view,
    setChipScoring: (input: any) => {
      saved.push(input);
      view = { ...view, ...input,
        manualKeySet: input.manualKey === null ? false : input.manualKey ? true : view.manualKeySet,
        lastError: input.manualKey ? 'Gemini ответил HTTP 403' : view.lastError };
      return view;
    },
  } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const extra = within(await slot.findByRole('region', { name: 'Дополнительно' }));
    const row = await extra.findByRole('button', { name: /Оценка кнопок/ });
    assert.equal(row.getAttribute('aria-expanded'), 'false');
    fireEvent.click(row);
    assert.equal(row.getAttribute('aria-expanded'), 'true');
    await extra.findByRole('region', { name: 'Оценка кнопок' });
    assert.equal(slot.queryByRole('checkbox', { name: /Предлагать кнопки из контекста/ }), null);
    fireEvent.click(await slot.findByRole('button', { name: 'Выкл' }));
    await waitFor(() => assert.deepEqual(saved, [{ enabled: true }]));
    const toggle = await slot.findByRole('button', { name: 'Вкл' });
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    await slot.findByLabelText('Ключ Gemini API');
    assert.ok(slot.queryByRole('radiogroup', { name: 'Источник ключа' }) === null, 'element should be absent');
    fireEvent.change(slot.getByLabelText('Ключ Gemini API'), { target: { value: 'decisions-test-key' } });
    fireEvent.click(slot.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.deepEqual(saved[1], { manualKey: 'decisions-test-key' }));
    await waitFor(() => assert.equal((slot.getByLabelText('Ключ Gemini API') as HTMLInputElement).value, ''));
    await slot.findByText('Ключ задан');
    await slot.findByText('Gemini ответил HTTP 403');
    fireEvent.click(slot.getByRole('button', { name: 'Удалить ключ' }));
    await waitFor(() => assert.deepEqual(saved[2], { manualKey: null }));
    const contextual = await slot.findByRole('checkbox', { name: /Предлагать кнопки из контекста/ });
    fireEvent.click(contextual);
    await waitFor(() => assert.deepEqual(saved[3], { suggestFromContext: true }));
  } finally { slot.lifecycle.unmount(); }
});

test('settings check shows the pending state, last provider error and a successful retry', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const view = scoringView({ enabled: true, source: 'manual', manualKeySet: true });
  const denied = 'System One ответил HTTP 403 — Model is not allowed for this API key';
  let finish!: (value: unknown) => void;
  const slot = renderSlot(tab as any, { threadId: 'thr_check_score', environment: { id: 'env_score' } }, { rpc: {
    status: () => data(), delegation: () => delegView(), chipScoring: () => view,
    checkChipScoring: () => new Promise(resolve => { finish = resolve; }),
  } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    fireEvent.click(await slot.findByRole('button', { name: /Оценка кнопок/ }));
    const section = within(await slot.findByRole('region', { name: 'Оценка кнопок' }));
    fireEvent.click(await section.findByRole('button', { name: 'Проверить' }));
    assert((await section.findByRole('button', { name: 'Проверяю…' }) as HTMLButtonElement).disabled);
    finish({ ...view, lastError: denied, lastRequestAt: Date.now() });
    await section.findByText(denied);
    await section.findByText(/Последний запрос/);
    fireEvent.click(section.getByRole('button', { name: 'Проверить' }));
    await section.findByRole('button', { name: 'Проверяю…' });
    finish({ ...view, lastError: null, lastRequestAt: Date.now(), lastScoredAt: Date.now() });
    await section.findByText('Оценки кнопок получены');
    assert.equal(section.queryByText(denied), null);
  } finally { slot.lifecycle.unmount(); }
});

test('custom scoring can be configured from off with a full URL, model and secret in one save', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const connection = { endpoint: 'https://gateway.example/v1/systemone', model: 'some/model:free' };
  const saved: any[] = [];
  const slot = renderSlot(tab as any, { threadId: 'thr_custom_score', environment: { id: 'env_score' } }, { rpc: {
    status: () => data(), delegation: () => delegView(), chipScoring: () => scoringView(),
    setChipScoring: (input: any) => { saved.push(input); return scoringView({ enabled: true, connection, manualKeySet: true }); },
  } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    fireEvent.click(await slot.findByRole('button', { name: /Оценка кнопок/ }));
    fireEvent.click(await slot.findByRole('button', { name: 'Свой API (System One)' }));
    fireEvent.change(slot.getByLabelText('Полный URL System One'), { target: { value: connection.endpoint } });
    fireEvent.change(slot.getByLabelText('ID модели'), { target: { value: connection.model } });
    fireEvent.change(slot.getByLabelText('Ключ API System One'), { target: { value: 'test-key' } });
    fireEvent.click(slot.getByRole('button', { name: 'Сохранить и включить' }));
    await waitFor(() => assert.deepEqual(saved, [{ enabled: true, connection, customKey: 'test-key' }]));
    fireEvent.click(await slot.findByRole('button', { name: 'Изменить подключение' }));
    assert.equal((slot.getByLabelText('Полный URL System One') as HTMLInputElement).value, connection.endpoint);
    assert.equal((slot.getByLabelText('Ключ API System One') as HTMLInputElement).value, '');
  } finally { slot.lifecycle.unmount(); }
});

test('«Оценка кнопок» with env-catalog offers the key source radio and the name select', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const saved: any[] = [];
  let view = scoringView({ enabled: true, source: 'catalog', catalogName: 'GEMINI_API_KEY_AISTUDIO', catalogNames: ['GEMINI_API_KEY_AISTUDIO', 'OTHER_KEY'] });
  const slot = renderSlot(tab as any, { threadId: 'thr_score2', environment: { id: 'env_score2' } }, { rpc: {
    status: () => s, delegation: () => delegView(),
    chipScoring: () => view,
    setChipScoring: (input: any) => { saved.push(input); view = { ...view, ...input }; return view; },
  } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    fireEvent.click(await slot.findByRole('button', { name: /Оценка кнопок/ }));
    const group = await slot.findByRole('radiogroup', { name: 'Источник ключа' });
    assert.equal(within(group).getByRole('radio', { name: 'Из Env Catalog' }).getAttribute('aria-checked'), 'true');
    assert.equal((slot.getByLabelText('Ключ из Env Catalog') as HTMLSelectElement).value, 'GEMINI_API_KEY_AISTUDIO');
    fireEvent.change(slot.getByLabelText('Ключ из Env Catalog'), { target: { value: 'OTHER_KEY' } });
    await waitFor(() => assert.deepEqual(saved.at(-1), { catalogName: 'OTHER_KEY' }));
    fireEvent.click(within(group).getByRole('radio', { name: 'Ввести вручную' }));
    await waitFor(() => assert.deepEqual(saved.at(-1), { source: 'manual' }));
    await slot.findByLabelText('Ключ Gemini API');
  } finally { slot.lifecycle.unmount(); }
});

test('the message card uses a flat bordered inline card while the panel groups sections without borders', async () => {
  const s = data();
  const card = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => s } });
  try {
    await card.findByRole('button', { name: 'Выполнить план' });
    const inlineCard = card.getByRole('region', { name: 'AI Factory workflow' });
    assert(inlineCard.classList.contains('aif-card-inline'));
    assert(inlineCard.classList.contains('border'));
    assert(inlineCard.classList.contains('rounded-xl'));
    assert.equal(card.container.querySelector('section[aria-label="Текущий этап"]'), null);
  } finally { card.lifecycle.unmount(); }
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const panel = renderSlot(tab as any, { threadId: 'thr_surface', environment: { id: 'env_surface' } }, { rpc: { status: () => s, delegation: () => delegView() } });
  try {
    await panel.findByText('Сейчас');
    const panelSection = panel.container.querySelector('section[aria-label="Текущий этап"]') as HTMLElement;
    assert(panelSection && !panelSection.classList.contains('border'));
    const panelBlock = [...panelSection.children].find(el => el.classList.contains('rounded-xl')) as HTMLElement;
    assert(panelBlock?.classList.contains('bg-card'));
    assert(!panelBlock.classList.contains('border'));
  } finally { panel.lifecycle.unmount(); }
});

test('«Внешняя разведка» button opens the question form, dispatches scout with researchTask, and hides on invalid profile', async () => {
  const s = data();
  const calls: any[] = [];
  const card = renderSlot(app.messageDirectives[0], props, { rpc: {
    status: () => s,
    run: (input: any) => { calls.push(input); return { sent: true, message: 'Команда отправлена в этот чат.' }; },
  } });
  try {
    fireEvent.click(await card.findByRole('button', { name: 'Другие действия AI Factory' }));
    const btn = await card.findByRole('button', { name: 'Внешняя разведка' });
    fireEvent.click(btn);
    const input = await card.findByLabelText('Что выяснить в интернете?');
    fireEvent.change(input, { target: { value: '  Что люди говорят про Bun vs Node в продакшене?  ' } });
    fireEvent.click(card.getByRole('button', { name: 'Запустить разведку' }));
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].actionId, 'scout');
    assert.equal(calls[0].researchTask, 'Что люди говорят про Bun vs Node в продакшене?');
    await waitFor(() => assert.equal(card.queryByLabelText('Что выяснить в интернете?'), null));
  } finally { card.lifecycle.unmount(); }

  const invalid = snapshot({ profile: 'invalid', target: null });
  invalid.actions = workflowActions(invalid);
  const brokenCard = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => invalid } });
  try {
    await brokenCard.findByRole('button', { name: '2.12.0' });
    assert.equal(brokenCard.queryByRole('button', { name: 'Внешняя разведка' }), null);
  } finally { brokenCard.lifecycle.unmount(); }
});

test('«Проверка» and «Ревью» rows render in «Настройки → Исполнители» and save via setDelegation', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const saved: any[] = [];
  let current = delegView();
  const slot = renderSlot(tab as any, { threadId: 'thr_checkers_cfg', environment: { id: 'env_checkers_cfg' } }, { rpc: {
    status: () => data(),
    delegation: () => current,
    setDelegation: (input: any) => {
      saved.push(input);
      current = { ...current, [input.role]: input.choice };
      return current;
    },
  } });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    await slot.findByRole('button', { name: 'Изменить: Проверка' });
    await slot.findByRole('button', { name: 'Изменить: Ревью' });

    fireEvent.click(slot.getByRole('button', { name: 'Изменить: Проверка' }));
    const verifyGroup = await slot.findByRole('radiogroup', { name: 'Кто проверяет реализацию' });
    fireEvent.click(within(verifyGroup).getByRole('radio', { name: 'Другая модель' }));
    const verifyPicker = within(await slot.findByTestId('bb-provider-model-picker'));
    fireEvent.change(verifyPicker.getByLabelText('Provider ID'), { target: { value: 'codex' } });
    fireEvent.change(verifyPicker.getByLabelText('Model'), { target: { value: 'gpt-6.2-sol' } });
    fireEvent.change(verifyPicker.getByLabelText('Reasoning level'), { target: { value: 'high' } });
    fireEvent.click(verifyPicker.getByRole('button', { name: 'Apply execution selection' }));
    fireEvent.click(await slot.findByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.equal(saved.length, 1));
    assert.deepEqual(saved[0], { threadId: 'thr_checkers_cfg', role: 'verify', choice: { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high' } });
    const verifyRow = await slot.findByRole('button', { name: 'Изменить: Проверка' });
    await waitFor(() => assert.match(verifyRow.textContent!, /GPT-6\.2 Sol Высокое/));

    fireEvent.click(slot.getByRole('button', { name: 'Изменить: Ревью' }));
    const reviewGroup = await slot.findByRole('radiogroup', { name: 'Кто делает code review' });
    fireEvent.click(within(reviewGroup).getByRole('radio', { name: 'Другая модель' }));
    const reviewPicker = within(await slot.findByTestId('bb-provider-model-picker'));
    fireEvent.change(reviewPicker.getByLabelText('Provider ID'), { target: { value: 'codex' } });
    fireEvent.change(reviewPicker.getByLabelText('Model'), { target: { value: 'gpt-6.2-luna' } });
    fireEvent.click(reviewPicker.getByRole('button', { name: 'Apply execution selection' }));
    fireEvent.click(await slot.findByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.equal(saved.length, 2));
    assert.deepEqual(saved[1], { threadId: 'thr_checkers_cfg', role: 'review', choice: { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-luna', reasoning: 'high' } });
    const reviewRow = await slot.findByRole('button', { name: 'Изменить: Ревью' });
    await waitFor(() => assert.match(reviewRow.textContent!, /GPT-6\.2 Luna Высокое/));
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('«Независимые проверки» hides when both checkers use self and appears when at least one uses a BB model, even without an active plan', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const selfSlot = renderSlot(tab as any, { threadId: 'thr_chk_self', environment: { id: 'env_chk_self' } }, { rpc: {
    status: () => data(),
    delegation: () => delegView(),
  } });
  try {
    await selfSlot.findByText('Сейчас');
    await waitFor(() => assert(selfSlot.inspection.rpcCalls.some(c => c.method === 'delegation')));
    assert.equal(selfSlot.queryByRole('region', { name: 'Независимые проверки' }), null);
  } finally { selfSlot.lifecycle.unmount(); }

  const noPlan = snapshot({ target: null, checks: [], phase: 'unknown' });
  noPlan.actions = workflowActions(noPlan);
  const reviewSlot = renderSlot(tab as any, { threadId: 'thr_chk_noplan', environment: { id: 'env_chk_noplan' } }, { rpc: {
    status: () => noPlan,
    delegation: () => delegView({ review: { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-luna' } }),
  } });
  try {
    const section = within(await reviewSlot.findByRole('region', { name: 'Независимые проверки' }));
    section.getByText('Ревью');
    section.getByText('GPT-6.2 Luna');
    assert.equal(section.queryByText('Проверка'), null);
    fireEvent.click(reviewSlot.getByRole('tab', { name: /Настройки/ }));
    await reviewSlot.findByRole('button', { name: 'Изменить: Код' });
    assert.equal(reviewSlot.queryByRole('region', { name: 'Независимые проверки' }), null);
  } finally { reviewSlot.lifecycle.unmount(); }
});

test('quick checker toggle switches via setCheckerEnabled, updates aria-pressed, preserves model text, and works while busy', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const busySnap = snapshot({ threadState: 'active' });
  busySnap.actions = workflowActions(busySnap);
  const calls: any[] = [];
  let failNext = false;
  let current = delegView({
    verify: { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high' },
    review: { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-luna' },
    checkersEnabled: { verify: true, review: false },
  });
  const slot = renderSlot(tab as any, { threadId: 'thr_toggle', environment: { id: 'env_toggle' } }, { rpc: {
    status: () => busySnap,
    delegation: () => current,
    setCheckerEnabled: (input: any) => {
      calls.push(input);
      if (failNext) throw new Error('Не удалось переключить');
      current = { ...current, checkersEnabled: { ...current.checkersEnabled, [input.role]: input.enabled } };
      return current;
    },
  } });
  try {
    const section = within(await slot.findByRole('region', { name: 'Независимые проверки' }));
    const verifyBtn = section.getByRole('button', { name: 'Делегирование: Проверка' }) as HTMLButtonElement;
    const reviewBtn = section.getByRole('button', { name: 'Делегирование: Ревью' }) as HTMLButtonElement;
    assert.equal(verifyBtn.disabled, false);
    assert.equal(reviewBtn.disabled, false);
    assert.equal(verifyBtn.textContent, 'Вкл');
    assert.equal(verifyBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(reviewBtn.textContent, 'Выкл');
    assert.equal(reviewBtn.getAttribute('aria-pressed'), 'false');

    fireEvent.click(verifyBtn);
    await waitFor(() => assert.deepEqual(calls[0], { threadId: 'thr_toggle', role: 'verify', enabled: false }));
    await waitFor(() => assert.equal(verifyBtn.getAttribute('aria-pressed'), 'false'));
    assert.equal(verifyBtn.textContent, 'Выкл');
    section.getByText('GPT-6.2 Sol');
    section.getByText('Высокое');

    fireEvent.click(reviewBtn);
    await waitFor(() => assert.deepEqual(calls[1], { threadId: 'thr_toggle', role: 'review', enabled: true }));
    await waitFor(() => assert.equal(reviewBtn.getAttribute('aria-pressed'), 'true'));
    assert.equal(reviewBtn.textContent, 'Вкл');
    section.getByText('GPT-6.2 Luna');

    failNext = true;
    fireEvent.click(verifyBtn);
    await section.findByText('Не удалось переключить');
  } finally { slot.lifecycle.unmount(); }
});

test('inline chat card shows header version chip, status pill, and expands full versions on click', async () => {
  const idle = data();
  const slot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => idle } });
  try {
    const chip = await slot.findByRole('button', { name: '2.12.0' });
    assert.equal(chip.getAttribute('aria-expanded'), 'false');
    slot.getByText('Свободен');
    assert.equal(slot.queryByRole('region', { name: 'Версии и расширения' }), null);
    fireEvent.click(chip);
    await waitFor(() => assert.equal(chip.getAttribute('aria-expanded'), 'true'));
    const region = await slot.findByRole('region', { name: 'Версии и расширения' });
    assert(region.querySelector('.aif-versions'));
  } finally { slot.lifecycle.unmount(); }

  const active = snapshot({ threadState: 'active' });
  active.actions = workflowActions(active);
  const busySlot = renderSlot(app.messageDirectives[0], props, { rpc: { status: () => active } });
  try {
    await busySlot.findByText('В работе');
  } finally { busySlot.lifecycle.unmount(); }
});

test('Settings tab shows «Заданы» on populated «По умолчанию», auto-opens «Инструменты и версии», and toggles inline hints via (? Подсказки)', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const defaults = {
    implement: { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high' },
    research: { mode: 'self' },
    research2: { mode: 'self' },
    research3: { mode: 'self' },
    verify: { mode: 'self' },
    review: { mode: 'self' },
  };
  const slot = renderSlot(tab as any, { threadId: 'thr_hints', environment: { id: 'env_hints' } }, {
    rpc: {
      status: () => s,
      delegation: () => delegView({ defaults }),
      workflowMode: () => ({
        projectId: 'proj_test', mode: 'aif', scopeKey: 'project:proj_test',
        scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'aif',
      }),
      handoffSettings: () => ({
        effective: { ...DEFAULT_HANDOFF_SETTINGS },
        overrides: {},
        inheritedVerify: 'normal',
        inheritedGit: { ...DEFAULT_PROJECT_GIT },
        gitInherited: true,
        issues: [],
        permissions: { canEditRoles: true, canEditPlanMode: true, canEditCycle: true, lockReason: null },
      }),
      chipScoring: () => scoringView(),
    },
  });
  try {
    // PackageReceive header button from Navigation switches to Settings and expands «Инструменты и версии».
    fireEvent.click(await slot.findByRole('button', { name: 'Версии и обновления' }));
    assert.equal(slot.getByRole('tab', { name: /Настройки/ }).getAttribute('aria-selected'), 'true');
    const toolsRow = await slot.findByRole('button', { name: /Инструменты и версии/ });
    assert.equal(toolsRow.getAttribute('aria-expanded'), 'true');
    await slot.findByRole('region', { name: 'Инструменты и версии' });

    const defaultsRow = await slot.findByRole('button', { name: /По умолчанию.*Заданы/ });
    assert.equal(defaultsRow.getAttribute('aria-expanded'), 'false');

    const hintsBtn = slot.getByRole('button', { name: 'Показать подсказки к настройкам' });
    assert.equal(hintsBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(slot.queryByText('Модель для выполнения задач плана (/aif-implement)'), null);
    assert.equal(slot.queryByText('Проценты вероятности на кнопках-подсказках'), null);

    fireEvent.click(hintsBtn);
    assert.equal(hintsBtn.getAttribute('aria-pressed'), 'true');
    await slot.findByText('Режим запоминается для проекта или раздела и подставляется в новые треды.');
    slot.getByText('Модель для выполнения задач плана (/aif-implement)');
    slot.getByText('Модели для веб- и код-разведки (/aif-plan, /aif-scout)');
    slot.getByText('Единый профиль: режим, исполнители, Handoff и config.yaml');
    slot.getByText('Проценты вероятности на кнопках-подсказках');

    fireEvent.click(hintsBtn);
    assert.equal(hintsBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(slot.queryByText('Модель для выполнения задач плана (/aif-implement)'), null);
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('DefaultsSection displays saved Handoff defaults and enables Apply/Clear even without AI Factory role defaults', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const s = data();
  const slot = renderSlot(tab as any, { threadId: 'thr_hoff_defaults', environment: { id: 'env_hoff_defaults' } }, {
    rpc: {
      status: () => s,
      delegation: () => delegView({
        defaults: null,
        handoffDefaults: {
          planner: { providerId: 'codex', model: 'gpt-6.2-pro', reasoningLevel: 'high', serviceTier: null },
          fixerModel: { providerId: 'devin', model: 'swe-2-1-medium', reasoningLevel: 'max', serviceTier: null },
          explore: true,
          autoReworkDelayMinutes: 5,
        },
        providers: [
          { id: 'codex', name: 'Codex' },
          { id: 'devin', name: 'Devin' },
        ],
      }),
      workflowMode: () => ({
        projectId: 'proj_test', mode: 'aif', scopeKey: 'project:proj_test',
        scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'aif',
      }),
      handoffSettings: () => ({
        effective: { ...DEFAULT_HANDOFF_SETTINGS },
        overrides: {},
        inheritedVerify: 'normal',
        inheritedGit: { ...DEFAULT_PROJECT_GIT },
        gitInherited: true,
        issues: [],
        permissions: { canEditRoles: true, canEditPlanMode: true, canEditCycle: true, lockReason: null },
      }),
      chipScoring: () => scoringView(),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const defaultsRow = await slot.findByRole('button', { name: /По умолчанию.*Заданы/ });
    fireEvent.click(defaultsRow);
    const items = await slot.findAllByRole('listitem');
    const itemTexts = items.map(el => el.textContent ?? '');
    assert.ok(itemTexts.some(t => /Планировщик —.*GPT-6\.2 Pro Высокое/.test(t)), `unexpected defaults list: ${itemTexts.join(' | ')}`);
    assert.ok(itemTexts.some(t => /Фиксер 1-го уровня \(L1\) —.*SWE 2\.1 Medium Максимальное/.test(t)), `unexpected defaults list: ${itemTexts.join(' | ')}`);
    slot.getByText(/Исследование: вкл · Автодоработка: 5 мин/);
    const applyBtn = slot.getByRole('button', { name: 'Применить к этому проекту' }) as HTMLButtonElement;
    const clearBtn = slot.getByRole('button', { name: 'Очистить' }) as HTMLButtonElement;
    assert.equal(applyBtn.disabled, false);
    assert.equal(clearBtn.disabled, false);
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('threadContextItem banner research button opens «Что исследовать?» both when collapsed and when already expanded', async () => {
  const item = app.threadContextItems.find(entry => entry.id === 'workflow')!;
  const exploreSnap = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [] });
  exploreSnap.actions = workflowActions(exploreSnap);

  let toggled = 0;
  const baseProps = {
    threadId: 'thr_banner_explore',
    projectId: 'proj_test',
    environment: null,
    segments: [{ key: 'aif-chat/workflow', pluginId: 'aif-chat' }],
    isExpanded: false,
    onToggle: () => { toggled += 1; },
    toggleRef: () => {},
    collapseRef: () => {},
  };

  // 1. Collapsed banner: clicking «Исследовать задачу» toggles expansion AND opens the form when details mount
  const actionCollapsed = renderSlot({ component: item.banner!.action! }, baseProps, {
    rpc: { status: () => exploreSnap },
  });
  try {
    fireEvent.click(await actionCollapsed.findByRole('button', { name: 'Исследовать задачу' }));
    assert.equal(toggled, 1);
  } finally { actionCollapsed.lifecycle.unmount(); }

  const detailsAfterExpand = renderSlot({ component: item.banner!.details! }, { ...baseProps, isExpanded: true }, {
    rpc: { status: () => exploreSnap },
  });
  try {
    await detailsAfterExpand.findByRole('textbox', { name: 'Что исследовать?' });
      fireEvent.click(detailsAfterExpand.getByRole('button', { name: 'Отмена' }));
      assert.equal(detailsAfterExpand.queryByRole('textbox', { name: 'Что исследовать?' }), null);

      const actionExpanded = renderSlot({ component: item.banner!.action! }, { ...baseProps, isExpanded: true }, {
        rpc: { status: () => exploreSnap },
      });
      try {
        fireEvent.click(await actionExpanded.findByRole('button', { name: 'Исследовать задачу' }));
        assert.equal(toggled, 1, 'already-expanded banner does not collapse when clicking research');
        await detailsAfterExpand.findByRole('textbox', { name: 'Что исследовать?' });
      } finally { actionExpanded.lifecycle.unmount(); }
    } finally { detailsAfterExpand.lifecycle.unmount(); }
});

test('UnifiedDefaultsSection renders workflow mode, parallel badge, Handoff cycle, config.yaml summary, and pre-install notice', async () => {
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const unconfigured = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [] });
  unconfigured.actions = workflowActions(unconfigured);
  const slot = renderSlot(tab as any, { threadId: 'thr_unified_def', environment: { id: 'env_unified_def' } }, {
    rpc: {
      status: () => unconfigured,
      delegation: () => delegView({
        configured: false,
        workflowModeDefault: 'handoff',
        defaults: {
          implement: { mode: 'bb', providerId: 'antigravity-pool', model: 'gemini-4-hydrogen', reasoning: 'high', parallel: 4 },
          research: { mode: 'self' },
          research2: { mode: 'self' },
          research3: { mode: 'self' },
          verify: { mode: 'self' },
          review: { mode: 'self' },
        },
        handoffDefaults: {
          runPlanImprove: true,
          reviewStrategy: 'search_then_close',
          verifyMaxFixAttempts: 3,
        },
        aifConfigDefaults: {
          language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
          workflow: {
            explore_mode: 'regular', plan_mode: 'full', improve_check: true, fix_mode: 'ask', fix_patch: true,
            auto_create_dirs: true, plan_id_format: 'slug', plan_structure: 'classic',
            analyze_updates_architecture: true, architecture_updates_roadmap: true, verify_mode: 'strict',
          },
          git: { enabled: true, base_branch: 'main', create_branches: true, branch_prefix: 'feature/', skip_push_after_commit: true, strict_base_update: false },
        },
        providers: [{ id: 'antigravity-pool', name: 'Antigravity' }],
      }),
      workflowMode: () => ({
        projectId: 'proj_test', mode: 'off', scopeKey: 'project:proj_test',
        scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'off',
      }),
      chipScoring: () => scoringView(),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const defaultsRow = await slot.findByRole('button', { name: /По умолчанию.*Заданы/ });
    fireEvent.click(defaultsRow);
    await slot.findByText(/AI Factory ещё не установлен в этой папке/);
    slot.getByText('Режим работы —');
    slot.getByText('×4');
    slot.getByText(/Улучшение плана: вкл · Режим ревью: поиск → закрытие · Verify-фиксы до 3/);
    slot.getByText(/AI Factory \(config\.yaml\)/);
    slot.getByText(/Язык: UI ru · артефакты ru · термины: оригинал/);
    slot.getByText(/Проверка: строгая/);
    slot.getByText(/Без авто-push: да/);
    assert.equal((slot.getByRole('button', { name: 'Взять из этого проекта' }) as HTMLButtonElement).disabled, true);
    assert.equal((slot.getByRole('button', { name: 'Применить к этому проекту' }) as HTMLButtonElement).disabled, true);
    assert.equal((slot.getByRole('button', { name: 'Очистить' }) as HTMLButtonElement).disabled, false);
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('inline AI Factory card offers 1-click local Merge to baseBranch without push on finalization and hides empty «В работе»', async () => {
  const s = snapshot({
    phase: 'done',
    worktree: {
      hasUncommitted: true,
      hasTrackedUncommitted: false,
      branch: 'feature/redesign',
      baseBranch: 'main',
      aheadOfBase: 4,
    },
  });
  s.target!.tasks = [{ id: '1', title: 'Done', done: true }];
  s.actions = workflowActions(s);
  const mergeCalls: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: {
      status: () => s,
      delegation: () => delegView({
        children: [{ id: 'thr_done_1', title: 'Завершённый шаг', status: 'idle', providerId: 'codex', updatedAt: '2026-12-11T10:00:00Z', worktree: false, execution: null, fallback: null, mismatch: null }],
      }),
      mergeToBase: (input: any) => {
        mergeCalls.push(input);
        return {
          ok: true,
          merged: true,
          pushed: false,
          checkedOutBaseBranch: true,
          sourceBranch: 'feature/redesign',
          baseBranch: 'main',
          mergeCommitSha: '1234567abcdef',
          pushError: null,
          error: null,
        };
      },
    },
  });
  try {
    const mergeBtn = await slot.findByRole('button', { name: 'Слить в main' });
    // Empty active workers section is hidden in inline card, while completed tasks live in bottom bar
    assert.equal(slot.queryByRole('region', { name: 'В работе' }), null);
    await slot.findByRole('button', { name: /Завершённые задачи · 1/ });
    fireEvent.click(mergeBtn);
    await waitFor(() => assert.equal(mergeCalls.length, 1));
    assert.deepEqual(mergeCalls[0], {
      threadId: 'thr_test',
      sourceBranch: 'feature/redesign',
      baseBranch: 'main',
      target: s.target!.path,
      phase: s.phase,
      fingerprint: s.fingerprint,
    });
    await slot.findByText(/слита в main \(1234567\) локально · текущая ветка теперь main\. На GitHub не отправляется: git push — отдельно, вручную/i);
  } finally { slot.lifecycle.unmount(); }
});

test('inline AI Factory card reports an already merged branch as local when alreadyUpToDate=true', async () => {
  const s = snapshot({
    phase: 'done',
    worktree: {
      hasUncommitted: false,
      hasTrackedUncommitted: false,
      branch: 'feature/already-merged',
      baseBranch: 'main',
      aheadOfBase: 1,
    },
    checks: [],
  });
  s.target!.tasks = [{ id: '1', title: 'Done', done: true }];
  s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: {
      status: () => s,
      delegation: () => delegView(),
      mergeToBase: () => ({
        ok: true,
        merged: false,
        pushed: false,
        alreadyUpToDate: true,
        sourceBranch: 'feature/already-merged',
        baseBranch: 'main',
        mergeCommitSha: 'abcdef1234567',
        pushError: null,
        error: null,
      }),
    },
  });
  try {
    const mergeBtn = await slot.findByRole('button', { name: 'Слить в main' });
    fireEvent.click(mergeBtn);
    await slot.findByText(/уже слита в main локально\. На GitHub не отправляется/i);
  } finally { slot.lifecycle.unmount(); }
});

test('inline AI Factory card hides 1-click Merge button when a blocking FAIL check is active', async () => {
  const s = snapshot({
    phase: 'done',
    worktree: {
      hasUncommitted: false,
      hasTrackedUncommitted: false,
      branch: 'feature/blocked',
      baseBranch: 'main',
      aheadOfBase: 2,
    },
    checks: [
      {
        id: 'verify',
        label: 'Соответствие плану',
        state: 'fail',
        detail: 'Typecheck failed in app.tsx',
        path: null,
        required: true,
      },
    ],
  });
  s.target!.tasks = [{ id: '1', title: 'Done', done: true }];
  s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: {
      status: () => s,
      delegation: () => delegView(),
    },
  });
  try {
    await slot.findByText(/Typecheck failed in app\.tsx/);
    assert.equal(slot.queryByRole('button', { name: 'Слить в main' }), null);
  } finally { slot.lifecycle.unmount(); }
});

test('inline Finalization offers «Архивировать план» for a complete full plan with clean tracked changes', async () => {
  const s = snapshot({
    phase: 'done',
    worktree: { hasUncommitted: false, hasTrackedUncommitted: false, branch: 'feature/demo', baseBranch: 'main', aheadOfBase: 0 },
    checks: [{ id: 'verify', label: 'Соответствие плану', state: 'reported-pass', detail: 'ok', path: null, required: true }],
  });
  s.skills = [...s.skills, 'aif-archive'];
  s.target!.tasks = [{ id: '1', title: 'Done', done: true }];
  s.actions = workflowActions(s);
  assert.ok(s.actions.some(a => a.id === 'archive-plan' && a.available));
  const runs: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: { status: () => s, delegation: () => delegView(), run: (input: any) => { runs.push(input); return { sent: true, message: 'Отправлено' }; } },
  });
  try {
    const archiveBtn = await slot.findByRole('button', { name: 'Архивировать план' });
    fireEvent.click(archiveBtn);
    await waitFor(() => assert.equal(runs.length, 1));
    assert.equal(runs[0].actionId, 'archive-plan');
  } finally { slot.lifecycle.unmount(); }
});

test('inline card offers «Следующая веха» when no plan is selected and roadmap milestones are open', async () => {
  const s = snapshot({ target: null, candidates: [], maintenance: { unprocessedPatches: 0, totalPatches: 0, openRoadmapMilestones: 2 } });
  s.skills = [...s.skills, 'aif-roadmap-next'];
  s.actions = workflowActions(s);
  assert.ok(s.actions.some(a => a.id === 'roadmap-next' && a.available));
  const runs: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: { status: () => s, delegation: () => delegView(), run: (input: any) => { runs.push(input); return { sent: true, message: 'Отправлено' }; } },
  });
  try {
    const nextBtn = await slot.findByRole('button', { name: 'Следующая веха' });
    fireEvent.click(nextBtn);
    await waitFor(() => assert.equal(runs.length, 1));
    assert.equal(runs[0].actionId, 'roadmap-next');
  } finally { slot.lifecycle.unmount(); }
});

test('evolve banner renders «Обучить навыки · N патчей» at 5+ unprocessed patches and hides below the threshold', async () => {
  const s = snapshot({ maintenance: { unprocessedPatches: 7, totalPatches: 9, openRoadmapMilestones: 0 } });
  s.skills = [...s.skills, 'aif-evolve'];
  s.actions = workflowActions(s);
  assert.ok(s.actions.some(a => a.id === 'evolve-skills' && a.available));
  const runs: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: { status: () => s, delegation: () => delegView(), run: (input: any) => { runs.push(input); return { sent: true, message: 'Отправлено' }; } },
  });
  try {
    const evolveBtn = await slot.findByRole('button', { name: /Обучить навыки · 7 патчей/ });
    assert.equal(evolveBtn.getAttribute('data-aif-evolve-banner'), 'true');
    fireEvent.click(evolveBtn);
    await waitFor(() => assert.equal(runs.length, 1));
    assert.equal(runs[0].actionId, 'evolve-skills');
  } finally { slot.lifecycle.unmount(); }

  const quiet = snapshot({ maintenance: { unprocessedPatches: 4, totalPatches: 9, openRoadmapMilestones: 0 } });
  quiet.skills = [...quiet.skills, 'aif-evolve'];
  quiet.actions = workflowActions(quiet);
  const quietSlot = renderSlot(app.messageDirectives[0], props, {
    rpc: { status: () => quiet, delegation: () => delegView(), run: () => ({ sent: true, message: 'Отправлено' }) },
  });
  try {
    await quietSlot.findByRole('button', { name: 'Выполнить план' });
    assert.equal(quietSlot.container.querySelector('[data-aif-evolve-banner="true"]'), null);
    assert.equal(quietSlot.queryByRole('button', { name: /Обучить навыки/ }), null);
  } finally { quietSlot.lifecycle.unmount(); }
});

test('active child workers switch status pill from «Свободен» to «В работе · N агент» and disable launch buttons', async () => {
  const s = snapshot({
    threadState: 'idle',
    phase: 'implement',
    activeChildren: [{ id: 'thr_child_5', title: 'AIF · services-site · 5', status: 'active' }],
  });
  s.target!.tasks = [
    { id: '1', title: 'Task 1', done: true },
    { id: '2', title: 'Task 2', done: false },
  ];
  s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: { status: () => s, delegation: () => delegView() },
  });
  try {
    await slot.findByText('В работе · 1 агент');
    assert.equal(slot.queryByText('Свободен'), null);
    const continueBtn = slot.getByRole('button', { name: 'Продолжить выполнение' }) as HTMLButtonElement;
    assert.equal(continueBtn.disabled, true);
    const handoffBtn = slot.getByRole('button', { name: 'Запустить в Handoff' }) as HTMLButtonElement;
    assert.equal(handoffBtn.disabled, true);
  } finally { slot.lifecycle.unmount(); }
});

test('planActiveElsewhere marks plan in dropdown, renders «Открыть чат» banner, and locks plan launch buttons', async () => {
  const elsewhere = { threadId: 'thr_other_chat', title: 'AIF · services-site · 5', kind: 'worker' as const, workerCount: 1 };
  const s = snapshot({
    threadState: 'idle',
    phase: 'implement',
    planActiveElsewhere: elsewhere,
  });
  s.candidates = [{ ...s.candidates[0]!, activeElsewhere: elsewhere }];
  s.actions = workflowActions(s);
  const slot = renderSlot(app.messageDirectives[0], props, {
    rpc: { status: () => s, delegation: () => delegView() },
  });
  try {
    await slot.findByText(/План уже в работе в другом чате · AIF · services-site · 5/);
    assert.ok(slot.getByRole('button', { name: 'Открыть чат' }));
    const option = slot.container.querySelector('select option');
    assert.match(option?.textContent ?? '', /в работе \(другой чат\)/);
    const runBtn = slot.getByRole('button', { name: 'Продолжить выполнение' }) as HTMLButtonElement;
    assert.equal(runBtn.disabled, true);
    const handoffBtn = slot.getByRole('button', { name: 'Запустить в Handoff' }) as HTMLButtonElement;
    assert.equal(handoffBtn.disabled, true);
  } finally { slot.lifecycle.unmount(); }
});
