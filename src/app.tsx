import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import * as sdkAppNamespace from '@get-bb/plugin-sdk/app';
import { definePluginApp, useRpc, experimental_useRpcQuery, experimental_useEnvironment, experimental_InfoSection as InfoSection, Markdown, experimental_FileLink as FileLink, useComposer, useBbNavigate, experimental_useAppPanel, experimental_ProviderIcon as ProviderIcon, experimental_ProviderModelPicker as ProviderModelPicker, type ExperimentalProviderModelPickerValue as PickerValue, type PluginMessageDirectiveProps, type ExperimentalThreadContextCardProps, type ExperimentalThreadContextSegmentInput, type ExperimentalThreadContextSegmentProps, type ExperimentalThreadRowMetadataProps, type ExperimentalThreadTabProps, type ExperimentalCodeFenceRendererProps, type PluginComposerApi, type PluginNewThreadPanelProps } from '@get-bb/plugin-sdk/app';
import { rpcContract, type ChipScoringInput, type ChipScoringView, type DelegationView, type HandoffDraft, type WorkflowModeView } from './contract.ts';
import type { AifProjectConfigData, AifProjectConfigPatch, AifProjectConfigView } from './project/aif-config.ts';
import { CHECKER_ROLES, cleanRpcObject, phaseSchema, cardIdSchema, RESEARCH_TASK_MAX_LENGTH, type CheckerRole, type DelegationChoice, type DelegationRole, type HandoffBlockInfo, type HandoffLinkedRunView, type HandoffRunView, type HandoffUiStatus, type HandoffWorkerChip, type SidebarThreadStatusBadge, type Snapshot, type Phase, type Action, type ReadinessStep, type Suggestions } from './model.ts';
import { canRegisterThreadRowMetadata, extractEnvironmentStatusMeta, hasThreadRowMetadataRuntime, resolveWideBlockComponent, selectSidebarThreadIds, type WideBlockComponent } from '../lib/bb-sdk-compat.ts';
import {
  buildCompactCompletedPreview,
  buildHandoffTimelineRows,
  buildReviewGatePills,
  formatElapsedDuration,
  parseFindingPresentation,
  pluralRu,
  resolveWorkerModelDisplay,
} from '../lib/handoff-timeline.ts';
import { GIT_SETTING_KEYS, HANDOFF_ROLE_KEYS, describeModelSelection, profileSchema, roleHelp, roleNames, type HandoffProfile, type HandoffRoleKey, type HandoffSelection, type HandoffSettings, type ProviderDisplayCatalog, type Research, type Scope } from './handoff/handoff-settings.ts';
import { handoffBlockGuidance, handoffGrillingGuidance, type HandoffRecoveryAction } from './handoff/handoff-recovery-view.ts';
import { readinessComplete, readinessCoreComplete, nextReadinessStep, readinessHelp, type SkippableStepId } from './workflow/readiness.ts';
import { parseReplyGate } from './checks/gate.ts';
import { checkHelp, rowActions, toolHelp } from './checks/check-actions.ts';
import { updateInVersionDetails, VERSION_TTL } from './project/versions.ts';
import { contextSetupInDetails, EVOLVE_PATCH_THRESHOLD } from './workflow/workflow.ts';
import { STANDALONE_CHIP_COMMANDS, chipDraft, compactSuggestionLabel, isCommandDraft, suggestionTooltip } from './chat/suggestions.ts';
import { AIF_MENTION, nextWorkflowModeCycle, type WorkflowMode } from './workflow/aif-mode.ts';
import { isBasicPlanPath, usesBasicWorkflow, isCompletedPlan, preThreadInstallPrompt, preThreadBootstrapPlanPrompt } from './workflow/basic-workflow.ts';
import { mountPlanPresentation } from './ui/plan-presentation.ts';
import { sessionBriefBlocked } from './plans/session-brief.ts';
import { preparationCommands, preparationHelp, requiredPreparationComplete } from './workflow/project-preparation.ts';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Icon } from '@/components/ui/icon';
import { useIsCompactViewport } from '@/components/ui/hooks/use-compact-viewport';
import { cn } from '@/lib/utils';
import { Callout, Disclosure, DisclosureRow, FlagToggleRow, Hint, NumberStepper, RowHint, Section, SegmentedControl, SettingGuideRow, StatusDot, SurfaceProvider, useSurface, type SettingGuideContent, type Tone } from '@/components/aif/layout';
import './ui/aif-chat.css';

const phaseNames: Record<Phase, string> = { unknown: 'Контекст задачи', explore: 'Исследование', plan: 'Планирование', improve: 'Уточнение плана', implement: 'Выполнение плана', verify: 'Проверка', fix: 'Исправление замечаний', done: 'Финализация' };
const profileNames: Record<Snapshot['profile'], string> = { none: 'Нет установки', upstream: 'AI Factory', 'aifhub-classic': 'AIFHub · classic', 'aifhub-openspec': 'AIFHub · OpenSpec', 'aifhub-ultra': 'AIFHub · legacy ultra', invalid: 'Проверьте конфигурацию' };
const checkLabels = { notrun: 'Нет отчёта', 'reported-pass': 'PASS в отчёте', warn: 'С замечаниями', fail: 'Ошибка', unknown: 'Не подтверждено' };

const actionIcons: Record<string, string> = {
  commit: 'GitBranch', fix: 'ToolCase', 'fix-new': 'ToolCase', 'fix-findings': 'ToolCase', 'execute-fix': 'ToolCase',
  verify: 'CircleCheck', 'check-verify': 'ListTodo', implement: 'Play', 'implement-proposed': 'Play',
  explore: 'Search', scout: 'Search', plan: 'ListTodo', improve: 'Edit', 'apply-improvements': 'Check',
  done: 'Archive', 'ultra-receipt': 'FileText', sync: 'FolderSync', 'context-sync': 'FolderSync', 'rules-sync': 'FolderSync',
  'context-compile': 'FileText', 'setup-context': 'Settings', analyze: 'Search', init: 'Download',
  install: 'Download', 'install-factory': 'Download', 'update-factory': 'PackageReceive', 'update-extensions': 'Puzzle',
  'check-rules': 'FileText', 'rules-check': 'FileText', 'check-security': 'SecurityCheck', 'security-checklist': 'SecurityCheck',
  'check-review': 'GitPullRequest', review: 'GitPullRequest', 'check-mode': 'Settings', mode: 'Settings',
  'check-worktree': 'FolderGit', 'check-coupling': 'Workflow', 'qa-prepare': 'ListView', qa: 'ListView',
  'qa-run': 'ListTodo', 'qa-check': 'ListTodo', quality: 'CircleCheck', 'quality-setup': 'Settings',
  ci: 'Workflow', 'ci-setup': 'Settings',
  'archive-plan': 'Archive', 'roadmap-next': 'Map', 'evolve-skills': 'Sparkles',
};
function ActionIcon({ id, command = '' }: { id: string; command?: string }) {
  const skill = command.match(/(?:^|[\s$/])aif-([a-z][a-z0-9-]*)\b/)?.[1];
  if (id.startsWith('prep-')) return <Icon name={preparationCommands[id.slice(5)]?.icon ?? 'Settings'} className="aif-button-icon" aria-hidden="true" />;
  return <Icon name={actionIcons[id.replace(/^basic-/, '')] ?? actionIcons[skill ?? ''] ?? 'ArrowRight'} className="aif-button-icon" aria-hidden="true" />;
}

function ExplainedLabel({ label, help, prefix, detail }: { label: string; help?: string; prefix?: ReactNode; detail?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="aif-explained-label">
    <span className="aif-help-heading">
      {prefix}<strong>{label}</strong>
      {help && <button type="button" className="aif-help-toggle" aria-label={`Подробнее: ${label}`}
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        <span aria-hidden="true">?</span>
      </button>}
    </span>
    {help && <div className="aif-help-text" id={id} hidden={!open}>{help}{detail}</div>}
  </div>;
}

const checkCategoryIcons: Record<string, string> = {
  verify: 'CircleCheck',
  rules: 'FileText',
  security: 'SecurityCheck',
  review: 'GitPullRequest',
  'qa-prepare': 'ListView',
  'qa-run': 'ListTodo',
  quality: 'CircleCheck',
  ci: 'Workflow',
  mode: 'Settings',
};

function formatCheckTime(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
}

function CheckPanel({
  checks,
  actions,
  renderAction,
  openReport,
  completedSummary,
  completedExpandedContent,
  embedded = false,
}: {
  checks: Snapshot['checks'];
  actions: Action[];
  renderAction: (action: Action) => ReactNode;
  openReport?: (path: string) => void;
  completedSummary?: ReactNode;
  completedExpandedContent?: ReactNode;
  embedded?: boolean;
}) {
  const [optionalOpen, setOptionalOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [openDetailsIds, setOpenDetailsIds] = useState<Record<string, boolean>>({});
  const setup = actions.filter(action => action.group === 'setup' && !action.id.startsWith('prep-'));

  const isBlockingCheck = (check: Snapshot['checks'][number]) =>
    Boolean(check.chat?.result.blocking || check.state === 'fail' || check.chat?.result.status === 'fail');

  const blockingChecks = checks.filter(isBlockingCheck);
  const otherChecks = checks.filter(check => !isBlockingCheck(check));
  const ciCheck = otherChecks.find(check => check.id === 'ci') ?? null;
  const gridChecks = otherChecks.filter(check => check.id !== 'ci');
  const optionalCount = otherChecks.length;
  const optionalPassed = otherChecks.filter(c => (c.chat ? c.chat.result.status === 'pass' : c.state === 'reported-pass')).length;
  const optionalWarned = otherChecks.filter(c => (c.chat ? c.chat.result.status === 'warn' : c.state === 'warn' || c.state === 'unknown')).length;

  const toggleDetails = (id: string) =>
    setOpenDetailsIds(prev => ({ ...prev, [id]: !prev[id] }));

  const renderCompactCheckTrigger = (action: Action, compactLabel = 'Запустить') => {
    const rendered = renderAction({ ...action, label: compactLabel });
    return rendered;
  };

  return (
    <div className={cn('min-w-0', !embedded && 'aif-checks-wrapper')}>
      {blockingChecks.map(check => {
        const { chat } = check;
        const reportPath = check.path;
        const detailsOpen = Boolean(openDetailsIds[check.id]);
        const timeStr = formatCheckTime(chat?.at);
        const blockers = chat?.result.blockers ?? [];
        const hasDetails = Boolean(chat || reportPath || check.detail);
        const rowAction = actions.find(item => item.id === rowActions[check.id]);

        return (
          <section
            key={check.id}
            aria-label={`Блокер: ${check.label}`}
            data-blocking="true"
            className={cn(
              'flex min-w-0 flex-col gap-2',
              embedded
                ? 'border-t border-border px-3 py-2.5 @md/aif:px-3.5'
                : 'rounded-xl border border-border bg-card p-3',
            )}
          >
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <strong className="text-[13px] font-semibold text-foreground">{check.label}</strong>
                <span className="inline-flex items-center gap-1 rounded-full border border-destructive/35 bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">
                  <Icon name="CircleX" className="size-3 shrink-0" aria-hidden="true" />
                  <span>{chat?.result.blocking ? 'FAIL · блокирует' : 'FAIL'}</span>
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {reportPath && openReport && (
                  <button
                    type="button"
                    onClick={() => openReport(reportPath)}
                    className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                  >
                    <Icon name="FileText" className="size-3" aria-hidden="true" />
                    <span>Отчёт</span>
                  </button>
                )}
                {hasDetails && (
                  <button
                    type="button"
                    aria-expanded={detailsOpen}
                    aria-label={`Детали проверки «${check.label}»`}
                    onClick={() => toggleDetails(check.id)}
                    className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <Icon
                      name="ChevronRight"
                      className={cn('size-3 shrink-0 transition-transform duration-200', detailsOpen && 'rotate-90')}
                      aria-hidden="true"
                    />
                    <span>Детали{timeStr ? ` · ${timeStr}` : ''}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2 rounded-lg border border-destructive/25 border-l-[3px] border-l-destructive bg-destructive/5 px-3 py-2.5 text-xs">
              {blockers.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {blockers.map(item => {
                    const parsed = parseFindingPresentation(item.summary, item.file);
                    return (
                      <li key={item.id} className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
                            <span className="inline-block size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
                            <span className="min-w-0 break-words">{parsed.title}</span>
                          </span>
                          {parsed.fileChip && (
                            <code className="shrink-0 rounded border border-border/80 bg-background/90 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                              {parsed.fileChip}
                            </code>
                          )}
                        </div>
                        {parsed.body && (
                          <p className="m-0 pl-3 text-xs leading-relaxed text-muted-foreground">
                            {parsed.body}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="m-0 text-xs leading-relaxed text-foreground/90">
                  {check.detail || 'Проверка завершилась с ошибкой.'}
                </p>
              )}
            </div>

            {detailsOpen && (
              <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                {chat && (
                  <>
                    <p className="m-0">
                      <time dateTime={chat.at}>{new Date(chat.at).toLocaleString('ru')}</time> · сообщение #{chat.seq}
                    </p>
                    <p className="m-0">
                      {chat.freshness === 'unchanged'
                        ? 'Файлы не изменились. Повторная проверка заблокирована.'
                        : chat.freshness === 'changed'
                          ? 'Файлы изменились после фиксации результата. Можно проверить повторно.'
                          : 'Актуальность для текущих файлов не подтверждена.'}
                    </p>
                    {chat.result.suggested_next?.reason && <p className="m-0 text-foreground/85">{chat.result.suggested_next.reason}</p>}
                  </>
                )}
                <p className="m-0">
                  {chat
                    ? `Файловый отчёт: ${reportPath ? `${checkLabels[check.state]}. ${check.detail}` : 'не найден.'}`
                    : check.detail}
                </p>
                {rowAction && <div className="pt-1">{renderAction(rowAction)}</div>}
              </div>
            )}
          </section>
        );
      })}

      {(otherChecks.length > 0 || completedSummary) && (
        <div
          className={cn(
            'min-w-0',
            embedded
              ? 'border-t border-border bg-muted/15 px-3 py-2 @md/aif:px-3.5'
              : 'mt-2 rounded-xl border border-border bg-card px-3 py-2',
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            {otherChecks.length > 0 ? (
              <button
                type="button"
                aria-expanded={optionalOpen}
                onClick={() => setOptionalOpen(v => !v)}
                className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Icon
                  name="ChevronRight"
                  className={cn('size-3.5 shrink-0 transition-transform duration-200', optionalOpen && 'rotate-90')}
                  aria-hidden="true"
                />
                <span className={cn(optionalOpen && 'font-semibold text-foreground')}>
                  Дополнительные проверки
                </span>
                <span className="rounded-full border border-border/80 bg-background/80 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                  {optionalCount} по выбору
                </span>
                {optionalPassed > 0 && (
                  <span className="rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    PASS · {optionalPassed}
                  </span>
                )}
                {optionalWarned > 0 && !optionalOpen && (
                  <span className="rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                    {optionalWarned}
                  </span>
                )}
              </button>
            ) : <span />}
            {completedSummary && <div className="ml-auto shrink-0">{completedSummary}</div>}
          </div>

          {completedExpandedContent}

          {optionalOpen && otherChecks.length > 0 && (
            <div className="mt-2.5 flex flex-col gap-2.5">
              {gridChecks.length > 0 && (
                <div
                  role="list"
                  aria-label="Дополнительные проверки"
                  className="grid grid-cols-1 gap-2 @md/aif:grid-cols-2"
                >
                  {gridChecks.map(check => {
                    const { chat } = check;
                    const state = chat ? (chat.result.status === 'pass' ? 'reported-pass' : chat.result.status) : check.state;
                    const statusLabel = chat ? `${chat.result.status.toUpperCase()} · из чата` : checkLabels[state];
                    const action = actions.find(item => item.id === rowActions[check.id]);
                    const reportPath = check.path;
                    const iconName = state === 'unknown' || state === 'warn'
                      ? 'AlertTriangle'
                      : state === 'reported-pass'
                        ? 'CircleCheck'
                        : (checkCategoryIcons[check.id] ?? 'FileText');
                    const iconColor = state === 'reported-pass'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : state === 'warn' || state === 'unknown'
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-muted-foreground';
                    const statusColor = state === 'reported-pass'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : state === 'warn' || state === 'unknown'
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-muted-foreground';

                    const hasCardDetails = Boolean(chat || reportPath || (check.state !== 'notrun' && check.detail));
                    const cardDetailsOpen = Boolean(openDetailsIds[check.id]);

                    return (
                      <div
                        key={check.id}
                        role="listitem"
                        className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 py-2"
                      >
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Icon name={iconName} className={cn('size-4 shrink-0', iconColor)} aria-hidden="true" />
                            <div className="flex min-w-0 flex-col">
                              <span className="flex min-w-0 items-center gap-1">
                                <span className="truncate text-xs font-medium text-foreground" title={checkHelp[check.id] ?? check.label}>
                                  {check.label}
                                </span>
                                {check.required && (
                                  <span className="shrink-0 rounded bg-muted px-1 py-0 text-[10px] text-muted-foreground" title="Нужно для завершения">
                                    Обязательно
                                  </span>
                                )}
                              </span>
                              <span className={cn('truncate text-[11px]', statusColor)} title={check.detail || statusLabel}>
                                {statusLabel}
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {hasCardDetails && (
                              <button
                                type="button"
                                aria-expanded={cardDetailsOpen}
                                aria-label={`Детали проверки «${check.label}»`}
                                onClick={() => toggleDetails(check.id)}
                                className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                              >
                                <Icon
                                  name="ChevronRight"
                                  className={cn('size-3 transition-transform duration-200', cardDetailsOpen && 'rotate-90')}
                                  aria-hidden="true"
                                />
                              </button>
                            )}
                            {reportPath && openReport && (
                              <Hint text="Открыть отчёт">
                                <Button
                                  type="button"
                                  size="icon"
                                  variant="ghost"
                                  className="size-7 text-muted-foreground"
                                  aria-label={`Отчёт: ${check.label}`}
                                  onClick={() => openReport(reportPath)}
                                >
                                  <Icon name="FileText" className="size-3.5" aria-hidden="true" />
                                </Button>
                              </Hint>
                            )}
                            {action && renderCompactCheckTrigger(action, 'Запустить')}
                          </div>
                        </div>
                        {cardDetailsOpen && hasCardDetails && (
                          <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">
                            {chat && (
                              <>
                                <p className="m-0">
                                  <time dateTime={chat.at}>{new Date(chat.at).toLocaleString('ru')}</time> · сообщение #{chat.seq}
                                </p>
                                <p className="m-0">
                                  {chat.freshness === 'unchanged'
                                    ? 'Файлы не изменились. Повторная проверка заблокирована.'
                                    : chat.freshness === 'changed'
                                      ? 'Файлы изменились после фиксации результата. Можно проверить повторно.'
                                      : 'Актуальность для текущих файлов не подтверждена.'}
                                </p>
                              </>
                            )}
                            <p className="m-0">
                              {chat
                                ? `Файловый отчёт: ${reportPath ? `${checkLabels[check.state]}. ${check.detail}` : 'не найден.'}`
                                : check.detail}
                            </p>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {(ciCheck || setup.length > 0) && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
                  {ciCheck ? (() => {
                    const ciAction = actions.find(item => item.id === rowActions[ciCheck.id]);
                    const ciState = ciCheck.chat
                      ? (ciCheck.chat.result.status === 'pass' ? 'reported-pass' : ciCheck.chat.result.status)
                      : ciCheck.state;
                    const ciLabel = ciCheck.chat
                      ? `${ciCheck.chat.result.status.toUpperCase()} · из чата`
                      : checkLabels[ciState];
                    return (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5">
                          <Icon name="Workflow" className="size-3.5 text-muted-foreground" aria-hidden="true" />
                          <span>CI · {ciLabel}</span>
                        </span>
                        {ciAction && renderCompactCheckTrigger(ciAction, 'Запустить')}
                      </div>
                    );
                  })() : <span />}

                  {setup.length > 0 && (
                    <button
                      type="button"
                      aria-expanded={setupOpen}
                      onClick={() => setSetupOpen(v => !v)}
                      className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <Icon name="Settings" className="size-3.5" aria-hidden="true" />
                      <span>Настройка инструментов</span>
                    </button>
                  )}
                </div>
              )}

              {setupOpen && setup.length > 0 && (
                <div className="flex flex-wrap gap-1.5 rounded-lg border border-border/70 bg-background/70 p-2">
                  {setup.map(renderAction)}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const unavailableSuffix = (a: Action) => a.disabledReason === 'unchanged' ? ' · без изменений' : a.disabledReason === 'requires-cli222' ? ' · нужен CLI 2.22+'
  : a.disabledReason === 'context-blocked' ? ' · контекст неактуален' : ' · не установлен';
const chipPercent = (p: number) => p > 0 && Math.round(p * 100) === 0 ? '<1%' : `${Math.round(p * 100)}%`;

/** Info mark: "?" in a circle, drawn inline so it never falls back to a host glyph. */
const InfoIcon = () => <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
  <circle cx="8" cy="8" r="6.75" /><path d="M6.2 6.1a1.9 1.9 0 0 1 3.7.6c0 1.3-1.9 1.6-1.9 2.8" /><circle cx="8" cy="11.6" r="0.4" fill="currentColor" />
</svg>;

/** Superscript «?» that toggles a plain-language description below its row. */
const HelpMark = ({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) =>
  <button type="button" className="ml-0.5 inline-flex -translate-y-1.5 cursor-pointer rounded-full border-0 bg-transparent p-0.5 align-top text-muted-foreground hover:text-foreground"
    aria-label={label} aria-expanded={open} onClick={onToggle}><InfoIcon /></button>;

function GateData({ code, status, Original }: ExperimentalCodeFenceRendererProps) {
  const parsed = status === 'closed' ? parseReplyGate(`\`\`\`aif-gate-result\n${code}\n\`\`\``) : null;
  const error = status === 'unclosed' ? 'Блок aif-gate-result не закрыт; результат не подтверждён.' : parsed?.error;
  const gate = parsed && !error ? parsed.gate : null;
  return <div className="aif-gate-data">
    {error && <p className="aif-error" role="alert">Некорректный gate: {error}</p>}
    <details><summary>Данные gate{gate ? ` · ${gate.gate} · ${gate.status.toUpperCase()}` : status === 'streaming' ? ' · формируются…' : ' · проверить JSON'}</summary>
      <Original />
    </details>
  </div>;
}

export function PlanDocument({
  code,
  status,
  message,
  wideBlockComponent,
}: ExperimentalCodeFenceRendererProps & { wideBlockComponent?: WideBlockComponent | null }) {
  const rpc = useRpc<typeof rpcContract>();
  const [saved, setSaved] = useState<{ path: string; seq: number; hash: string; environmentId: string } | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  // A finished plan is saved once per text; a failed save is retried only by the button.
  const save = useCallback(async () => {
    const id = ++generation.current;
    if (status !== 'closed' || !code.trim()) { setSaved(null); return; }
    try {
      const value = await rpc.call('planDocument', { threadId: message.threadId, text: code.trim() });
      if (generation.current === id) { setSaved(value); setError(''); }
    } catch (e) { if (generation.current === id) { setSaved(null); setError(e instanceof Error ? e.message : String(e)); } }
  }, [rpc, message.threadId, code, status]);
  useEffect(() => { void save(); return () => { generation.current++; }; }, [save]);
  const state = status === 'streaming' ? 'Генерируется' : status === 'unclosed' ? 'Не завершён' : saved ? 'Сохранён' : 'Ожидает сохранения';
  const WideBlock = wideBlockComponent !== undefined ? wideBlockComponent : resolveWideBlockComponent();
  const section = (
    <section aria-label="Документ плана" data-aif-plan-document="true" className="aif-plan-document my-3 flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 text-sm text-foreground [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center gap-2"><strong className="text-base font-semibold tracking-tight">План реализации</strong>
        <Badge variant={saved ? 'default' : 'secondary'} className="ml-auto">{state}</Badge></header>
      <Markdown content={code} className="aif-plan-markdown" />
      {saved && <p className="m-0 flex flex-wrap items-baseline gap-2 text-xs"><FileLink target={{ kind: 'workspace', environmentId: saved.environmentId, path: saved.path }}>Открыть файл плана</FileLink>
        <span className="text-muted-foreground">{saved.path}</span></p>}
      {status === 'unclosed' && <Callout tone="error">Генерация прервана. Неполный план не сохранён и не запускается.</Callout>}
      {error && <div className="flex flex-col gap-2"><Callout tone="error" role="alert">Не удалось сохранить план: {error}</Callout>
        <Button type="button" size="sm" variant="outline" className="w-fit" onClick={() => void save()}><ActionIcon id="verify" />Повторить сохранение</Button></div>}
    </section>
  );
  return WideBlock ? <WideBlock fit="content">{section}</WideBlock> : section;
}

const PLAN_LOCKED_ACTION_IDS = new Set([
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

function WorkflowCard({ threadId, initialTarget = '', phase = 'unknown', openFile, compact = false, onOpenDetails, delegation = false, environmentId = null, inline = false, listenBannerForm = false, headerBanner = null }: {
  threadId: string; initialTarget?: string; phase?: Phase; openFile?: ((path: string) => boolean) | null; compact?: boolean; onOpenDetails?: () => void; delegation?: boolean; environmentId?: string | null; inline?: boolean; listenBannerForm?: boolean; headerBanner?: ReactNode;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [target, setTarget] = useState(initialTarget);
  const [newTask, setNewTask] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [researchOpen, setResearchOpen] = useState(false);
  const [researchTask, setResearchTask] = useState('');
  const [researchError, setResearchError] = useState('');
  const [scoutOpen, setScoutOpen] = useState(false);
  const [scoutTask, setScoutTask] = useState('');
  const [scoutError, setScoutError] = useState('');
  const [actionError, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const [launchingHandoff, setLaunchingHandoff] = useState(false);
  const [mergingToBase, setMergingToBase] = useState(false);
  const [inlineOverflowOpen, setInlineOverflowOpen] = useState(false);
  const navigate = useBbNavigate();
  const [resettingSelection, setResettingSelection] = useState(false);
  const [savingPreparation, setSavingPreparation] = useState(false);
  const [localPreparationVisible, setLocalPreparationVisible] = useState<boolean | null>(null);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [inlineTasksOpen, setInlineTasksOpen] = useState(false);
  const [readinessOpen, setReadinessOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const preparationId = useId();
  const updatesId = useId();
  const updatesDetails = useRef<HTMLDetailsElement>(null);
  const [network, setNetwork] = useState(false);
  const [showSettingHints, setShowSettingHints] = useState(false);
  const readStoredView = useCallback((tid: string): 'nav' | 'settings' => {
    if (!delegation) return 'nav';
    try { return window.sessionStorage.getItem(`aif-view:${tid}`) === 'settings' ? 'settings' : 'nav'; } catch { return 'nav'; }
  }, [delegation]);
  const [view, setViewState] = useState<'nav' | 'settings'>(() => readStoredView(threadId));
  const setView = (v: 'nav' | 'settings') => {
    setViewState(v);
    try { window.sessionStorage.setItem(`aif-view:${threadId}`, v); } catch {}
  };
  const mounted = useRef(true);
  const sendingRef = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setTarget(initialTarget); setNewTask(false); setShowCompleted(false); setInlineTasksOpen(false); setInlineOverflowOpen(false); setResearchOpen(false); setResearchTask(''); setResearchError(''); setScoutOpen(false); setScoutTask(''); setScoutError(''); setLocalPreparationVisible(null); setError(''); setNotice(''); }, [initialTarget, threadId]);
  useEffect(() => { setViewState(readStoredView(threadId)); }, [readStoredView, threadId]);
  useEffect(() => {
    if (!listenBannerForm) return;
    return subscribeBannerForm(threadId, kind => {
      if (kind === 'basic-explore') { setResearchOpen(true); setScoutOpen(false); }
      else { setScoutOpen(true); setResearchOpen(false); }
      setError('');
      setNotice('');
    });
  }, [listenBannerForm, threadId]);
  // BB's shared query cache: cards with the same input share one read; tag invalidation refreshes it, nothing polls.
  // A new task reads without the finished plan and phase; the server answers selectionReset for a plan that is gone.
  const statusInput = newTask ? { threadId, target: '', phase: 'unknown' as Phase, newTask: true } : { threadId, target, phase };
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'status', input: statusInput });
  const workflowModeQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'workflowMode',
    input: { threadId },
    enabled: delegation && view === 'settings' && !!threadId,
  });
  const activeMode: WorkflowMode = workflowModeQuery.data?.mode ?? 'off';
  // A failed read must not leave stale, still-clickable actions on screen.
  const [readFailed, setReadFailed] = useState('');
  useEffect(() => { setReadFailed(''); }, [query.data]);
  const failure = readFailed || (query.error ? query.error.message : '');
  const snapshot = failure ? null : query.data ?? null;
  const loading = query.isLoading;
  const error = actionError || failure;
  useEffect(() => {
    if (snapshot?.selectionReset) { setTarget(''); setNewTask(true); }
    else if (snapshot?.configured && isBasicPlanPath(target)) setTarget('');
  }, [snapshot, target]);
  // Explicit re-read past the server cache; the shared query then picks the fresh snapshot up.
  const refresh = useCallback(async (checkUpdates = false, force = false, keepActionError = false) => {
    try {
      if (checkUpdates || force) await rpc.call('status', { ...statusInput, checkUpdates, force });
      await query.refetch();
      if (mounted.current) { if (!keepActionError) setError(''); setReadFailed(''); }
    } catch (e) { if (mounted.current) setReadFailed(e instanceof Error ? e.message : String(e)); }
  }, [rpc, query, threadId, target, phase, newTask]);
  const preparationComplete = requiredPreparationComplete(snapshot?.preparation);
  async function togglePreparation(visible: boolean) {
    if (preparationComplete) {
      setLocalPreparationVisible(visible);
      return;
    }
    setSavingPreparation(true);
    setError('');
    try {
      await rpc.call('setPreparationVisibility', { threadId, visible });
      if (mounted.current) await refresh();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setSavingPreparation(false);
    }
  }
  async function resetSelection() {
    setResettingSelection(true);
    setError('');
    setNotice('');
    try {
      await rpc.call('resetSelection', { threadId });
      if (mounted.current) {
        setTarget('');
        setNewTask(true);
        await rpc.call('status', { threadId, target: '', phase: 'unknown', newTask: true, force: true });
        await query.refetch();
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setResettingSelection(false);
    }
  }
  async function run(action: Action, task?: string) {
    if (!snapshot || sendingRef.current) return;
    sendingRef.current = true; setSending(true); setError(''); setNotice('');
    if (action.id === 'basic-explore') setResearchError('');
    if (action.id === 'scout') setScoutError('');
    let stale = false;
    let hadRunError = false;
    try {
      const result = await rpc.call('run', { threadId, target: snapshot.target?.path ?? target, phase: snapshot.phase,
        fingerprint: snapshot.fingerprint, actionId: action.id, requestId: crypto.randomUUID(),
        ...(newTask ? { newTask: true } : {}), ...(task === undefined ? {} : { researchTask: task }) });
      stale = result.stale === true;
      if (mounted.current) {
        setNotice(result.message);
        if (result.sent && action.id === 'basic-explore') { setResearchOpen(false); setResearchTask(''); }
        if (result.sent && action.id === 'scout') { setScoutOpen(false); setScoutTask(''); }
        if (result.sent && result.newTask) { setTarget(''); setNewTask(true); }
      }
    } catch (e) {
      hadRunError = true;
      if (mounted.current) {
        const message = e instanceof Error ? e.message : String(e);
        // A failed research dispatch keeps the form and its draft; the error stays next to it.
        if (action.id === 'basic-explore') setResearchError(message);
        else if (action.id === 'scout') setScoutError(message);
        else setError(message);
      }
    }
    finally {
      if (stale && mounted.current) await refresh(false, true, hadRunError);
      sendingRef.current = false;
      if (mounted.current) { setSending(false); if (!stale) void refresh(false, false, hadRunError); }
    }
  }
  const setReadinessSkip = async (stepId: SkippableStepId, skipped: boolean) => {
    try { await rpc.call('setReadinessSkip', { threadId, stepId, skipped }); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); return; }
    await refresh();
  };
  const busy = isSnapshotBusy(snapshot);
  const threadExecuting = Boolean(
    snapshot && (!['idle', 'error'].includes(snapshot.threadState) || (snapshot.activeChildren?.length ?? 0) > 0),
  );
  const tasks = snapshot?.target?.tasks ?? [];
  const completed = tasks.filter(t => t.done).length;
  const canLaunchPlanInHandoff = Boolean(
    snapshot?.configured
    && snapshot.target
    && ['fast', 'full', 'fix', 'classic'].includes(snapshot.target.kind)
    && snapshot.target.path.toLowerCase().endsWith('.md')
    && !usesBasicWorkflow(snapshot)
    && !sessionBriefBlocked(snapshot),
  );
  const allPlanTasksDone = Boolean(tasks.length > 0 && completed >= tasks.length);
  const hasBlockingCheck = Boolean(snapshot?.checks.some(c => c.chat?.result.blocking || c.state === 'fail' || c.chat?.result.status === 'fail'));
  const mergeBranch = snapshot?.worktree.branch ?? null;
  const mergeBaseBranch = snapshot?.worktree.baseBranch ?? null;
  const mergeAheadCount = snapshot?.worktree.aheadOfBase ?? null;
  const canMergeToBase = Boolean(
    snapshot &&
    !hasBlockingCheck &&
    mergeBranch &&
    mergeBaseBranch &&
    mergeBranch !== mergeBaseBranch &&
    (mergeAheadCount ?? 0) > 0 &&
    allPlanTasksDone,
  );
  const mergeIsPrimary = Boolean(
    canMergeToBase &&
    snapshot?.worktree.hasTrackedUncommitted !== true,
  );
  async function mergeCurrentBranchToBase() {
    if (!canMergeToBase || !mergeBranch || !mergeBaseBranch || mergingToBase || sending || busy) return;
    setMergingToBase(true);
    setError('');
    setNotice('');
    try {
      const res = await rpc.call('mergeToBase', cleanRpcObject({
        threadId,
        sourceBranch: mergeBranch,
        baseBranch: mergeBaseBranch,
        target: snapshot?.target?.path ?? '',
        phase: snapshot?.phase ?? 'unknown',
        fingerprint: snapshot?.fingerprint,
        push: true,
      }));
      if (!mounted.current) return;
      let hadMergeError = false;
      if (!res.ok) {
        hadMergeError = true;
        setError(res.error || `Не удалось слить ${mergeBranch} в ${mergeBaseBranch}.`);
      } else if (res.alreadyUpToDate) {
        if (res.pushError) {
          hadMergeError = true;
          const msg = `Ветка ${mergeBranch} уже слита в ${mergeBaseBranch} локально, но push не удался: ${res.pushError}`;
          setError(msg);
          toast.error(msg);
        } else {
          const msg = res.pushed
            ? `Ветка ${mergeBaseBranch} уже актуальна и отправлена на origin.`
            : `Ветка ${mergeBranch} уже слита в ${mergeBaseBranch}.`;
          setNotice(msg);
          toast.success(msg);
        }
      } else if (res.pushed) {
        const shaPart = res.mergeCommitSha ? ` (${res.mergeCommitSha.slice(0, 7)})` : '';
        const checkoutPart = res.checkedOutBaseBranch ? ` · текущая ветка теперь ${mergeBaseBranch}` : '';
        const msg = `Ветка ${mergeBranch} слита в ${mergeBaseBranch}${shaPart} и отправлена на origin${checkoutPart}.`;
        setNotice(msg);
        toast.success(msg);
      } else {
        hadMergeError = true;
        const checkoutPart = res.checkedOutBaseBranch ? ` (текущая ветка теперь ${mergeBaseBranch})` : '';
        const msg = `Слито локально в ${mergeBaseBranch}${checkoutPart}, но push не удался: ${res.pushError || 'проверьте доступ к origin'}`;
        setError(msg);
        toast.error(msg);
      }
      await refresh(false, true, hadMergeError);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setMergingToBase(false);
    }
  }
  async function launchPlanInHandoff() {
    if (
      !snapshot?.target ||
      !canLaunchPlanInHandoff ||
      launchingHandoff ||
      sending ||
      threadExecuting ||
      Boolean(snapshot.planActiveElsewhere)
    ) {
      return;
    }
    const targetPlan = snapshot.target;
    setLaunchingHandoff(true);
    setError('');
    setNotice('');
    try {
      const res = await rpc.call('handoffLaunchPlan', cleanRpcObject({
        threadId,
        planPath: targetPlan.path,
        planTitle: targetPlan.title,
        planKind: targetPlan.kind as 'fast' | 'full' | 'fix' | 'classic',
        verifyOnly: allPlanTasksDone,
      }));
      navigate.toThread(res.threadId);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setLaunchingHandoff(false);
    }
  }
  const hiddenPlans = snapshot?.candidates.filter(isCompletedPlan) ?? [];
  const visiblePlans = snapshot?.candidates.filter(c => showCompleted || !isCompletedPlan(c)) ?? [];
  const researchAction = snapshot?.actions.find(a => a.id === 'basic-explore');
  const scoutPrefix = snapshot && ['codex', 'codex-app'].includes(snapshot.runtime) ? '$' : '/';
  const scoutAction: Action | null = snapshot && snapshot.profile !== 'invalid' ? {
    id: 'scout', label: 'Внешняя разведка', command: `${scoutPrefix}aif-scout`, group: 'next',
    reason: 'Собрать мнения, опыт, противоречия и факты из интернета параллельными разведчиками', available: true,
  } : null;
  // After a finished plan the research button stands apart: it starts a new task instead of continuing this one.
  const newResearch = !!researchAction && (snapshot?.target?.kind === 'basic' && tasks.length > 0 && completed === tasks.length
    || !!snapshot?.chatPlan?.accepted && snapshot.phase === 'done');
  const nextVersionCheck = snapshot?.upstream.checkedAt ? Date.parse(snapshot.upstream.checkedAt) + VERSION_TTL : 0;
  // One primary action per card: the first "next" step. Everything else is outline.
  // In the tab the readiness block owns its steps' actions, so they never take primary styling there.
  const readinessActionIds = new Set(snapshot?.readiness.map(s => s.actionId) ?? []);
  const primaryId = mergeIsPrimary
    ? null
    : snapshot && (snapshot.actions.find(a => a.group === 'next' && a.available)
      ?? snapshot.actions.find(a => a.group === 'maintenance' && a.available && a.id !== 'update-factory' && a.id !== 'update-extensions' && !contextSetupInDetails(snapshot, a.id) && !(delegation && readinessActionIds.has(a.id))))?.id;
  const activeChildren = snapshot?.activeChildren ?? [];
  const activeChildBusy = activeChildren.length > 0 && ['idle', 'error'].includes(snapshot?.threadState ?? '');
  const planActiveElsewhere = snapshot?.planActiveElsewhere ?? null;
  const stateText = snapshot
    ? snapshot.pendingQuestions
      ? `ожидаю ответы: ${snapshot.pendingQuestions}`
      : snapshot.pendingConfirmation
        ? 'ожидается подтверждение пользователя'
        : snapshot.pendingConfirmation === null
          ? 'ожидание подтверждения не проверено'
          : activeChildBusy
            ? activeChildren.length === 1
              ? `работает агент: ${activeChildren[0]!.title}`
              : `работают агенты: ${activeChildren.length}`
            : busy
              ? 'агент занят'
              : snapshot.threadState === 'error'
                ? 'ошибка выполнения BB'
                : 'агент свободен'
    : '';
  const handoffLaunchLabel = allPlanTasksDone ? 'Проверить в Handoff' : 'Запустить в Handoff';
  const handoffLaunchDisabled =
    launchingHandoff || sending || threadExecuting || Boolean(planActiveElsewhere);
  const handoffLaunchHint = [
    allPlanTasksDone
      ? 'Открыть новую сессию Handoff и прогнать верификацию и ревью для выполненного плана'
      : 'Открыть новую сессию Handoff и выполнить выбранный план без повторного планирования',
    planActiveElsewhere
      ? 'План уже выполняется в другом чате'
      : threadExecuting && stateText
        ? `Сейчас: ${stateText}`
        : '',
  ].filter(Boolean).join('\n');
  const planElsewhereBanner = planActiveElsewhere ? (
    <div
      aria-label="План занят в другом чате"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/8 px-2.5 py-2 text-xs text-foreground"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <StatusDot tone="live" />
        <span className="min-w-0 break-words">
          План уже в работе в другом чате
          {planActiveElsewhere.title ? ` · ${planActiveElsewhere.title}` : ''}
        </span>
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 shrink-0 px-2 text-xs"
        onClick={() => navigate.toThread(planActiveElsewhere.threadId, { split: true })}
      >
        <Icon name="ExternalLink" className="size-3 shrink-0" aria-hidden="true" />
        Открыть чат
      </Button>
    </div>
  ) : null;
  const mergeToBaseButton = canMergeToBase && mergeBaseBranch ? (
    <Hint
      key="merge-to-base"
      text={[
        `Слить ветку ${mergeBranch} в ${mergeBaseBranch} (${mergeAheadCount} ${pluralRu(mergeAheadCount ?? 1, 'коммит', 'коммита', 'коммитов')}), переключиться на ${mergeBaseBranch} (если не открыта в другом worktree) и выполнить git push`,
        planActiveElsewhere ? 'План уже выполняется в другом чате' : busy && stateText ? `Сейчас: ${stateText}` : '',
      ].filter(Boolean).join('\n')}
    >
      <Button
        type="button"
        size="sm"
        variant={mergeIsPrimary ? 'default' : 'outline'}
        disabled={mergingToBase || sending || busy || Boolean(planActiveElsewhere)}
        onClick={() => void mergeCurrentBranchToBase()}
        className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left"
      >
        <Icon name="GitBranch" className="size-3.5 shrink-0" aria-hidden="true" />
        {mergingToBase ? `Сливаю в ${mergeBaseBranch}…` : `Слить в ${mergeBaseBranch}`}
      </Button>
    </Hint>
  ) : null;
  const handoffLaunchButton = canLaunchPlanInHandoff ? (
    <Hint key="handoff-launch-plan" text={handoffLaunchHint}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={handoffLaunchDisabled}
        onClick={() => void launchPlanInHandoff()}
        className="h-auto min-h-8 max-w-full whitespace-normal border-[#8B2D8B]/35 py-1.5 text-left text-[#8B2D8B] hover:border-[#8B2D8B]/60 hover:bg-[#8B2D8B]/8"
      >
        <HandoffIcon className="size-3.5 shrink-0 text-[#8B2D8B]" />
        {launchingHandoff ? 'Запускаю Handoff…' : handoffLaunchLabel}
      </Button>
    </Hint>
  ) : null;
  const renderAction = (a: Action) => {
    const lockedByOtherChat = Boolean(planActiveElsewhere && PLAN_LOCKED_ACTION_IDS.has(a.id));
    const disabled = sending || busy || lockedByOtherChat || !a.available;
    const waitReason = sending
      ? 'Команда отправляется'
      : lockedByOtherChat
        ? 'План уже выполняется в другом чате'
        : busy
          ? stateText
          : '';
    const hint = [onOpenDetails && a.label, a.reason, waitReason && `Сейчас: ${waitReason}`, a.command].filter(Boolean).join('\n');
    return <Hint key={a.id} text={hint} direct={!!onOpenDetails}><Button type="button" size={onOpenDetails ? 'icon' : 'sm'} variant={a.id === primaryId ? 'default' : 'outline'}
      aria-label={onOpenDetails ? a.label : undefined}
      className={onOpenDetails ? 'size-7 aria-disabled:cursor-default aria-disabled:opacity-50' : 'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left'}
      disabled={!onOpenDetails && disabled} aria-disabled={onOpenDetails && disabled ? true : undefined} onClick={() => {
        if (disabled) return;
        if (a.id === 'basic-explore') { setResearchOpen(true); setScoutOpen(false); setError(''); setNotice(''); }
        else if (a.id === 'scout') { setScoutOpen(true); setResearchOpen(false); setError(''); setNotice(''); }
        else void run(a);
      }}>
      <ActionIcon id={a.id} command={a.command} />{!onOpenDetails && <>{a.label}{!a.available && unavailableSuffix(a)}</>}</Button></Hint>;
  };
  const renderActions = (actions: Action[], extra?: React.ReactNode) => (actions.length || extra) ? <div className="flex flex-wrap gap-2">{actions.map(renderAction)}{extra}</div> : null;
  const stageLine = snapshot && <p className="m-0 flex flex-wrap items-center gap-2" title={snapshot.phaseSource}>
    <StatusDot tone={busy ? 'live' : snapshot.threadState === 'error' ? 'error' : 'idle'} />
    <span className="font-medium">{phaseNames[snapshot.phase]} <span className="font-normal text-muted-foreground">· {stateText}</span></span>
  </p>;
  const researchForm = researchOpen && researchAction && <form aria-label="Описание исследования" className="flex flex-col gap-2" onSubmit={event => {
    event.preventDefault();
    if (!researchTask.trim() || busy || sending || !researchAction.available) return;
    void run(researchAction, researchTask.trim());
  }}>
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">Что исследовать?
      <textarea autoFocus required maxLength={RESEARCH_TASK_MAX_LENGTH} rows={4} value={researchTask} disabled={sending || busy}
        placeholder="Опишите вопрос, проблему или укажите ссылку на задачу" onChange={event => setResearchTask(event.target.value)}
        className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50" />
    </label>
    <p className="m-0 text-xs text-muted-foreground">До {RESEARCH_TASK_MAX_LENGTH} символов. Исследование изучает задачу и код, не меняя файлы.</p>
    {researchError && <Callout tone="error" role="alert">{researchError}</Callout>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={!researchTask.trim() || sending || busy || !researchAction.available}><ActionIcon id="explore" />Начать исследование</Button>
      <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => { setResearchOpen(false); setResearchTask(''); setResearchError(''); }}>Отмена</Button>
    </div>
  </form>;
  if (onOpenDetails) {
    const plan = snapshot?.target;
    const title = plan?.kind === 'openspec' ? plan.id : plan?.title ?? snapshot?.chatPlan?.title;
    const steps = snapshot?.actions.filter(action => action.group === 'next') ?? [];
    const shortcuts = [...steps.filter(a => a.available), ...steps.filter(a => !a.available)].slice(0, 3);
    return <section aria-label="AI Factory workflow" className="flex w-full min-w-0 flex-col items-start gap-1.5 text-xs">
      {snapshot && <>
        {stageLine}
        {title && <div className="flex w-full min-w-0 items-baseline justify-between gap-2 text-xs">
          <span className="truncate" title={title}>{title}</span>
          {tasks.length > 0 && <span className="shrink-0 text-muted-foreground tabular-nums">{completed}/{tasks.length} задач</span>}
        </div>}
        {!title && snapshot.profile !== 'invalid' && snapshot.candidates.length > 1 &&
          <p className="m-0 text-xs text-muted-foreground">Выберите план во вкладке AI Factory.</p>}
        {snapshot.profile === 'invalid' && <p className="m-0 text-xs text-destructive">Проверьте конфигурацию во вкладке AI Factory.</p>}
        {sessionBriefBlocked(snapshot) && <p className="m-0 text-xs text-destructive">Выполнение заблокировано · SessionBrief {snapshot.sessionBrief!.status}</p>}
        {!researchOpen && <div role="group" aria-label="Действия AI Factory" className="flex max-w-full flex-wrap items-center gap-1 pt-0.5">
          {shortcuts.map(renderAction)}
          <Hint direct text="Подробнее — выбор плана, проверки и настройки AI Factory"><Button type="button" size="icon" variant="ghost" className="size-7" aria-label="Подробнее" onClick={onOpenDetails}>
            <Icon name="ExternalLink" className="size-3.5" aria-hidden="true" />
          </Button></Hint>
        </div>}
        {researchForm}
      </>}
      {loading && !snapshot && <span role="status">Читаю статус…</span>}
      {error && <Callout tone="error" role="alert">{error}</Callout>}
      {failure && <Button size="sm" variant="outline" onClick={() => void refresh(false, true)}>Повторить</Button>}
      {notice && <span role="status" className="text-xs">{notice}</span>}
    </section>;
  }
  const preparation = snapshot?.preparation;
  const hasPreparation = !!preparation?.length;
  const preparationVisible = localPreparationVisible ?? snapshot?.preparationVisible === true;
  const updates = snapshot?.actions.filter(a => a.id === 'update-factory' || a.id === 'update-extensions') ?? [];
  const showUpdateIndicator = snapshot && updates.some(a => a.available && !updateInVersionDetails(snapshot, a.id));
  const required = preparation?.filter(step => !step.optional) ?? [];
  const optional = preparation?.filter(step => step.optional) ?? [];
  const nextSetupStep = required.find(step => step.state === 'missing')?.id;
  const renderSetupStep = (step: NonNullable<Snapshot['preparation']>[number], number?: number) => {
    const installed = step.id === 'install' && step.state === 'found';
    const actionId = step.id === 'install' ? installed ? 'update-factory' : 'basic-install'
      : step.id === 'describe' ? 'setup-context' : `prep-${step.id}`;
    const action = snapshot?.actions.find(item => item.id === actionId);
    const current = step.id === nextSetupStep;
    const showAction = !!action && (installed || step.optional || current || step.id === 'describe' && step.state === 'found');
    return <li key={step.id} className="aif-prep-step" data-state={step.state} aria-current={current ? 'step' : undefined}>
      <span className="aif-prep-mark" role="img" aria-label={step.state === 'found' ? 'Файлы найдены' : step.state === 'unknown' ? 'Не удалось проверить файлы' : 'Файлы не найдены'}>
        <Icon name={step.state === 'found' ? 'CircleCheck' : step.state === 'unknown' ? 'CircleQuestion' : 'Circle'} className="aif-button-icon" aria-hidden="true" />
      </span>
      <div>
        <ExplainedLabel label={installed ? 'AI Factory установлен' : step.label} help={preparationHelp[installed ? 'update' : step.id]}
          prefix={number !== undefined && <span className="aif-muted" aria-hidden="true">{number}.</span>}
          detail={<div className="aif-prep-paths">{step.paths.map(file => <code key={file}>{file}</code>)}</div>} />
        {showAction && <div className={current ? 'aif-prep-action aif-prep-current' : 'aif-prep-action'}>{renderAction(action)}</div>}
      </div>
    </li>;
  };
  const setupContent = preparation && <>
    <ol className="aif-prep-list">{required.map((step, index) => renderSetupStep(step, index + 1))}</ol>
    <details className="aif-prep-optional"><summary>Дополнительно</summary>
      <ul className="aif-prep-list">{optional.map(step => renderSetupStep(step))}</ul>
    </details>
  </>;
  const coreReady = !snapshot || !snapshot.readiness.length || readinessCoreComplete(snapshot.readiness);
  const openReadiness = () => {
    setView('settings');
    setReadinessOpen(true);
    // Wait for the settings view to render, then bring the highlighted block into view.
    requestAnimationFrame(() => document.getElementById('aif-readiness')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
  };
  const setupActions = snapshot?.actions.filter(a => a.group === 'setup' && (a.id === 'quality-setup' || a.id === 'ci-setup')) ?? [];
  const toolActions = snapshot?.actions.filter(a => a.group === 'setup' && toolHelp[a.id]) ?? [];
  const readinessDoneCount = snapshot?.readiness.filter(s => s.state === 'done').length ?? 0;
  const readinessTotalCount = snapshot?.readiness.length ?? 0;
  const versionLabel = snapshot ? (snapshot.versions.installed ?? snapshot.versions.globalCli) : null;
  const versionHint = snapshot ? [
    `CLI: ${snapshot.versions.globalCli ?? 'не найден'}`,
    `Проект: ${snapshot.versions.installed ?? 'не указан'}`,
    snapshot.extensions.length ? `Расширения: ${snapshot.extensions.map(e => `${e.name} ${e.installedVersion ?? e.recordedVersion ?? '?'}`).join(', ')}` : null,
    showUpdateIndicator ? 'Доступно обновление' : null,
  ].filter(Boolean).join(' · ') : '';
  const inlineStateText = snapshot
    ? snapshot.pendingQuestions
      ? `ожидаю ответы: ${snapshot.pendingQuestions}`
      : snapshot.pendingConfirmation
        ? 'ожидается подтверждение пользователя'
        : snapshot.pendingConfirmation === null
          ? 'ожидание подтверждения не проверено'
          : activeChildBusy
            ? `В работе · ${activeChildren.length} ${pluralRu(activeChildren.length, 'агент', 'агента', 'агентов')}`
            : busy
              ? 'В работе'
              : snapshot.threadState === 'error'
                ? 'Ошибка'
                : 'Свободен'
    : '';
  const toggleUpdatesDetails = () => {
    setUpdatesOpen(prev => {
      const next = !prev;
      const details = updatesDetails.current;
      if (details) details.open = next;
      return next;
    });
  };
  const nextActions = snapshot ? [...snapshot.actions.filter(a => a.group === 'next' && !(newResearch && a.id === 'basic-explore')).slice(0, 3), ...(scoutAction ? [scoutAction] : [])] : [];
  const maintenanceItems = snapshot ? snapshot.actions.filter(a => a.group === 'maintenance' && !updates.includes(a) && !contextSetupInDetails(snapshot, a.id) && !(hasPreparation && (a.id === 'setup-context' || a.id === 'basic-install')) && !(delegation && a.id === 'setup-context')) : [];
  const unprocessedPatches = snapshot?.maintenance?.unprocessedPatches ?? 0;
  const evolveAction = snapshot?.actions.find(a => a.id === 'evolve-skills' && a.available) ?? null;
  const showEvolveBanner = !!snapshot && !!evolveAction && unprocessedPatches >= EVOLVE_PATCH_THRESHOLD;
  const evolveBanner = showEvolveBanner && evolveAction ? (
    <Hint key="aif-evolve-banner" text={evolveAction.reason}>
      <Button type="button" size="sm" variant="outline" data-aif-evolve-banner="true" disabled={busy || sending} onClick={() => void run(evolveAction)} className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left">
        <ActionIcon id="evolve-skills" command={evolveAction.command} />{`Обучить навыки \u00b7 ${unprocessedPatches} ${pluralRu(unprocessedPatches, 'патч', 'патча', 'патчей')}`}
      </Button>
    </Hint>
  ) : null;
  const toolsSummary = snapshot
    ? showUpdateIndicator
      ? 'Есть обновление'
      : [versionLabel, snapshot.extensions.length ? `${snapshot.extensions.length} расш.` : `${setupActions.length + toolActions.length} ком.`].filter(Boolean).join(' · ')
    : '';
  const settingsAttention = !!snapshot && (snapshot.profile === 'invalid' || !coreReady ||
    snapshot.actions.some(a => a.group === 'maintenance' && a.available && updateInVersionDetails(snapshot, a.id)));
  const versionsLine = snapshot && <dl className="aif-versions" aria-label="Версии AI Factory">
        <div><dt>CLI</dt><dd>{snapshot.versions.globalCli ?? 'не найден'}</dd></div>
        <div><dt>Проект</dt><dd>{snapshot.versions.installed ?? 'не указан'}</dd></div>
        {snapshot.versions.sourceVersion && <div><dt>Git</dt><dd>{snapshot.versions.sourceVersion}
          {snapshot.versions.sourceSha && <small>@{snapshot.versions.sourceSha.slice(0, 7)}</small>}
          {snapshot.versions.sourceDirty && <small>изменён</small>}</dd></div>}
        {snapshot.extensions.map(e => <div key={e.name} title={e.installedVersion ? 'Установленная версия расширения' : 'Записанная версия; установленные файлы не подтверждены'}>
          <dt>{e.name}</dt><dd>{e.installedVersion ?? e.recordedVersion ?? 'неизвестна'}{!e.installedVersion && <small>не подтверждена</small>}</dd>
        </div>)}
      </dl>;
  // The transcript card hides while the agent waits for the user; the tab and context card keep their state visible.
  if (inline && (loading && !snapshot || snapshot && (snapshot.pendingConfirmation || snapshot.pendingQuestions))) return null;
  const taskChecklist = tasks.length
    ? <ul className="m-0 flex list-none flex-col gap-1.5 p-0">{tasks.map((t, i) => <li key={`${t.id}-${i}`} className="grid grid-cols-[16px_minmax(0,1fr)] gap-2 text-xs">
        <span role="img" aria-label={t.outcome === 'skipped' ? 'Пропущена по плану' : t.done ? 'Выполнена по плану' : 'Не выполнена'} className="mt-px">
          <Icon name={t.outcome === 'skipped' ? 'Minus' : t.done ? 'CircleCheck' : 'Circle'} aria-hidden="true" className={cn('size-4', t.done ? 'text-primary' : 'text-muted-foreground')} /></span>
        <span className={t.done ? 'text-muted-foreground' : ''}>{t.title}{t.kind === 'commit' && <span className="text-muted-foreground"> · коммит</span>}{t.outcome === 'skipped' && <span className="text-muted-foreground"> · пропущено по плану</span>}</span></li>)}</ul>
    : <p className="m-0 text-xs text-muted-foreground">Чекбоксы задач не найдены; прогресс неизвестен.</p>;
  const scoutForm = scoutOpen && scoutAction && <form aria-label="Вопрос для внешней разведки" className="flex flex-col gap-2" onSubmit={event => {
    event.preventDefault();
    if (!scoutTask.trim() || busy || sending || !scoutAction.available) return;
    void run(scoutAction, scoutTask.trim());
  }}>
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">Что выяснить в интернете?
      <textarea autoFocus required maxLength={RESEARCH_TASK_MAX_LENGTH} rows={4} value={scoutTask} disabled={sending || busy}
        placeholder="Опишите вопрос, спорный выбор или тему, по которой нужно собрать мнения, опыт и факты" onChange={event => setScoutTask(event.target.value)}
        className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50" />
    </label>
    <p className="m-0 text-xs text-muted-foreground">До {RESEARCH_TASK_MAX_LENGTH} символов. Разведчики соберут мнения, опыт, противоречия и критерии выбора в .ai-factory/scout/.</p>
    {scoutError && <Callout tone="error" role="alert">{scoutError}</Callout>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={!scoutTask.trim() || sending || busy || !scoutAction.available}><ActionIcon id="scout" />Запустить разведку</Button>
      <Button type="button" size="sm" variant="outline" disabled={sending} onClick={() => { setScoutOpen(false); setScoutTask(''); setScoutError(''); }}>Отмена</Button>
    </div>
  </form>;
  const invalidCallout = snapshot?.profile === 'invalid' && <Callout tone="error" role="alert">
    <span className="flex flex-wrap items-center justify-between gap-2">
      <span>{snapshot.diagnostics[0] ?? 'Проверьте конфигурацию проекта.'}</span>
      {(!!target || snapshot.diagnostics.some(d => /выбранный план|несколько планов|target|артефакт/i.test(d))) && <Button type="button" size="sm" variant="outline" disabled={resettingSelection} onClick={() => void resetSelection()}>
        {resettingSelection ? 'Сбрасываю…' : 'Сбросить выбор'}
      </Button>}
    </span>
  </Callout>;
  const preparationSection = hasPreparation && <section id={preparationId} className="aif-preparation" aria-label="Подготовка проекта" hidden={!preparationVisible}>
    {preparationVisible && <><h3>Подготовка проекта</h3>{setupContent}</>}
  </section>;
  return <section aria-label="AI Factory workflow" className={cn(
    'aif-card @container/aif flex min-w-0 flex-col text-sm text-foreground break-words',
    !delegation && 'aif-card-inline',
    compact ? (delegation ? 'gap-3' : 'overflow-hidden') : !delegation ? 'my-2 overflow-hidden rounded-xl border border-border bg-card' : 'my-3 gap-4 rounded-xl border border-border bg-card p-4',
  )}>
    {delegation ? (
      <header className="sticky -top-2 z-10 -mx-1.5 -mt-2 flex min-h-8 flex-wrap items-center gap-2 border-b border-border bg-background/90 px-2.5 py-2.5 backdrop-blur sm:-top-3 sm:-mx-3 sm:-mt-3 sm:px-3 sm:py-3">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground"><FactoryIcon className="size-3.5" /></span>
        <strong className="text-base font-semibold tracking-tight whitespace-nowrap">AI Factory</strong>
        {snapshot && snapshot.profile !== 'upstream' && <Badge variant="secondary" className="min-w-0 truncate font-medium">{profileNames[snapshot.profile]}</Badge>}
        <div role="tablist" aria-label="Раздел панели" className="gap-0.5 rounded-lg bg-muted p-0.5 @max-md/aif:order-last @max-md/aif:basis-full @max-md/aif:grid @max-md/aif:grid-cols-2 @md/aif:ml-auto @md/aif:flex">
          {(['nav', 'settings'] as const).map(v => <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)}
            className={cn('h-8 cursor-pointer whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
              view === v ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')}>
            {v === 'nav' ? 'Навигация' : 'Настройки'}{v === 'settings' && settingsAttention && <><span aria-hidden="true" className="ml-1 inline-block size-1.5 rounded-full bg-primary" /><span className="sr-only">, есть что проверить</span></>}
          </button>)}
        </div>
        <span className="flex items-center gap-2 @max-md/aif:ml-auto">
          {view === 'settings' && <Hint text={showSettingHints ? 'Скрыть подсказки' : 'Показать пояснения ко всем пунктам'}>
            <button type="button" aria-pressed={showSettingHints} aria-label="Показать подсказки к настройкам"
              onClick={() => setShowSettingHints(v => !v)}
              className={cn(
                'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                showSettingHints
                  ? 'h-7 border border-primary/30 bg-primary/10 px-2 text-xs font-medium text-primary'
                  : 'size-8 text-muted-foreground hover:bg-state-hover hover:text-foreground',
              )}>
              <InfoIcon />
              {showSettingHints && <span>Подсказки</span>}
            </button>
          </Hint>}
          {(hasPreparation || (snapshot?.readiness.length ?? 0) > 0) && <Hint text={snapshot?.readiness.length ? 'Перейти к шагам подготовки проекта' : preparationVisible ? 'Скрыть шаги подготовки проекта' : 'Показать шаги подготовки проекта'}><Button type="button" variant="ghost" size="icon" className="size-8 text-muted-foreground"
            disabled={savingPreparation} aria-label={snapshot?.readiness.length ? 'Подготовка проекта' : preparationVisible ? 'Скрыть подготовку проекта' : 'Показать подготовку проекта'}
            aria-expanded={snapshot?.readiness.length ? (view === 'settings' && (!coreReady || readinessOpen)) : preparationVisible} aria-controls={snapshot?.readiness.length ? 'aif-readiness' : preparationId}
            onClick={() => {
              if (snapshot?.readiness.length) {
                if (view === 'settings' && coreReady && readinessOpen) { setReadinessOpen(false); return; }
                openReadiness();
              } else {
                void togglePreparation(!preparationVisible);
              }
            }}>
            <Icon name="ListTodo" className="size-4" aria-hidden="true" />
          </Button></Hint>}
          {snapshot && <Hint text={showUpdateIndicator ? 'Версии и расширения · доступно обновление' : 'Показать версии AI Factory и установленные расширения'}><Button type="button" variant="ghost" size="icon" className="size-8 text-muted-foreground data-[update=true]:text-primary"
            aria-label="Версии и обновления" aria-expanded={toolsOpen} aria-controls={updatesId} data-update={showUpdateIndicator || undefined}
            onClick={() => {
              if (view !== 'settings') {
                setView('settings');
                setToolsOpen(true);
                requestAnimationFrame(() => document.getElementById(updatesId)?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }));
              } else {
                setToolsOpen(v => !v);
              }
            }}><Icon name="PackageReceive" className="size-4" aria-hidden="true" /></Button></Hint>}
          <Hint text="Перечитать задачи и проверки; версии CLI/Git и GitHub кэшируются на сутки"><Button type="button" variant="ghost" size="icon" className="size-8 text-muted-foreground" onClick={() => void refresh(false, true)}
            aria-label="Обновить статус AI Factory"><Icon name="RotateCcw" className="size-4" /></Button></Hint>
        </span>
      </header>
    ) : (
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 @md/aif:px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-[22px] shrink-0 place-items-center rounded-md bg-primary text-primary-foreground"><FactoryIcon className="size-3.5" /></span>
          <strong className="text-sm font-semibold tracking-tight whitespace-nowrap">AI Factory</strong>
          {snapshot && versionLabel && (
            <Hint text={versionHint}>
              <button
                type="button"
                aria-expanded={updatesOpen}
                aria-controls={updatesId}
                onClick={toggleUpdatesDetails}
                className={cn(
                  'cursor-pointer rounded-md border px-1.5 py-0.5 text-[11px] font-medium tabular-nums whitespace-nowrap transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  showUpdateIndicator
                    ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                    : 'border-border bg-muted/50 text-muted-foreground hover:text-foreground',
                )}
              >
                {versionLabel}
              </button>
            </Hint>
          )}
          {snapshot && snapshot.profile !== 'upstream' && (
            <Badge variant="secondary" className="min-w-0 truncate px-1.5 py-0 text-[11px] font-medium">
              {profileNames[snapshot.profile]}
            </Badge>
          )}
        </div>
        <div className="flex min-w-0 items-center gap-1 @md/aif:gap-1.5">
          {snapshot && (
            <span
              title={stateText}
              className={cn(
                'inline-flex min-w-0 max-w-[8.5rem] shrink items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap @md/aif:max-w-[14rem]',
                busy
                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
                  : snapshot.threadState === 'error'
                    ? 'bg-destructive/10 text-destructive'
                    : 'bg-muted text-muted-foreground',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'inline-block size-1.5 shrink-0 rounded-full',
                  busy
                    ? 'animate-pulse bg-emerald-500 motion-reduce:animate-none'
                    : snapshot.threadState === 'error'
                      ? 'bg-destructive'
                      : 'bg-muted-foreground/60',
                )}
              />
              <span className="min-w-0 truncate">{inlineStateText}</span>
            </span>
          )}
          <Hint text="Перечитать задачи и проверки; версии CLI/Git и GitHub кэшируются на сутки"><Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 text-muted-foreground" onClick={() => void refresh(false, true)}
            aria-label="Обновить статус AI Factory"><Icon name="RotateCcw" className="size-3.5" /></Button></Hint>
        </div>
      </header>
    )}
    {headerBanner ?? null}
    {loading && (delegation
      ? <div role="status" aria-label="Читаю локальный статус…" className="h-24 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />
      : <div className="px-3 py-2.5 @md/aif:px-3.5"><div role="status" aria-label="Читаю локальный статус…" className="h-20 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" /></div>)}
    {error && (delegation
      ? <Callout tone="error" role="alert">{error}</Callout>
      : <div className="px-3 pt-2.5 @md/aif:px-3.5"><Callout tone="error" role="alert">{error}</Callout></div>)}
    {notice && (delegation
      ? <Callout role="status">{notice}</Callout>
      : <div className="px-3 pt-2.5 @md/aif:px-3.5"><Callout role="status">{notice}</Callout></div>)}
    {snapshot && <>
      {delegation && view === 'nav' && <>
        {invalidCallout}
        {preparationSection}
        {!coreReady && !preparationVisible && <Section label="Подготовка проекта" highlight>
          <div className="flex min-w-0 items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="m-0 text-sm font-medium">Проект не подготовлен к AI Factory</p>
              <p className="m-0 text-xs text-muted-foreground">Основных шагов осталось: {snapshot.readiness.filter(s => !s.skippable && s.state !== 'done').length} из {snapshot.readiness.filter(s => !s.skippable).length}</p>
            </div>
            <Button type="button" size="sm" onClick={openReadiness}>Подготовить</Button>
          </div>
        </Section>}
        <Section
          label="Текущий этап"
          title="Сейчас"
          aside={snapshot.fixDefaults ? (
            <Hint text={`Fix: ${snapshot.fixDefaults.mode} · learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'} · настройки применяет aif-fix`}>
              <span
                aria-label={`Fix: ${snapshot.fixDefaults.mode}, learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'}`}
                className="inline-flex items-center rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground whitespace-nowrap"
              >
                Fix · {snapshot.fixDefaults.mode}{snapshot.fixDefaults.patch ? ' · patch' : ''}
                <span className="sr-only"> · learning patch: {snapshot.fixDefaults.patch ? 'включён' : 'выключен'}</span>
              </span>
            </Hint>
          ) : undefined}
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <p className="m-0 flex min-w-0 flex-wrap items-center gap-2" title={snapshot.phaseSource}>
              <StatusDot tone={busy ? 'live' : snapshot.threadState === 'error' ? 'error' : 'idle'} />
              <span className="font-medium">{phaseNames[snapshot.phase]} <span className="font-normal text-muted-foreground">· {stateText}</span></span>
            </p>
            {snapshot.target && (
              <span className="shrink-0 text-xs font-semibold tabular-nums text-primary">
                {completed}/{tasks.length}
              </span>
            )}
          </div>
          {usesBasicWorkflow(snapshot) && <p aria-label="Базовый workflow" className="m-0 text-xs text-muted-foreground">Без AI Factory доступен встроенный flow: исследование → Plan BB → выполнение → проверка → коммит. «Составить план» включает штатный режим Plan. Установка — отдельная кнопка.</p>}
          {sessionBriefBlocked(snapshot) && <div aria-label="Блокировка SessionBrief"><Callout tone="error" role="status">SessionBrief: {snapshot.sessionBrief!.status.toUpperCase()} · из чата. Выполнение остановлено. Синхронизируйте выбранный change, затем пересоберите SessionBrief. Актуальность контекста проверяет владелец workflow.</Callout></div>}
          {snapshot.candidates.length > 0 && (
            <select
              aria-label="Выбранный план или change"
              value={snapshot.target?.path ?? target}
              onChange={e => { setTarget(e.target.value); setNewTask(false); setError(''); setNotice(''); }}
              className="h-8 w-full min-w-0 max-w-full cursor-pointer rounded-md border border-input bg-muted/30 px-2.5 text-xs font-medium text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {!snapshot.target && <option value="">Выберите задачу</option>}
              {!showCompleted && snapshot.target && hiddenPlans.some(t => t.path === snapshot.target!.path) && <option value={snapshot.target.path} hidden>{snapshot.target.title} · завершён</option>}
              {visiblePlans.map(t => <option key={t.path} value={t.path} title={t.path}>{t.title}{t.progress ? ` · ${t.progress.completed}/${t.progress.total}` : ''}{t.closed ? ' · закрыт' : ''}{t.activeElsewhere ? ' · в работе (другой чат)' : ''} · {t.kind}</option>)}
            </select>
          )}
          {hiddenPlans.length > 0 && <label htmlFor={`aif-show-completed-${threadId}`} className="flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox id={`aif-show-completed-${threadId}`} checked={showCompleted} onCheckedChange={v => setShowCompleted(v === true)} />Показать завершённые ({hiddenPlans.length})</label>}
          {snapshot.target && <div className="flex flex-col gap-1.5">
            {snapshot.candidates.length === 0 && <strong className="text-xs font-medium text-foreground">{snapshot.target.title}</strong>}
            {snapshot.target.verification?.verified && <p className="m-0 text-xs text-muted-foreground" title="Отметка владельца проверки в файле плана">План отмечен проверенным</p>}
            <Progress aria-label="Выполнение задач плана" value={tasks.length ? completed / tasks.length * 100 : 0} className="h-1 bg-muted" />
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <button
                type="button"
                aria-expanded={inlineTasksOpen}
                onClick={() => setInlineTasksOpen(v => !v)}
                className="inline-flex cursor-pointer items-center gap-1 rounded text-xs font-medium text-foreground outline-none hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Icon name="ChevronRight" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-200', inlineTasksOpen && 'rotate-90')} aria-hidden="true" />
                <span>Задачи плана · <span className="tabular-nums">{completed}/{tasks.length}</span></span>
              </button>
              {snapshot.target.settings && Object.values(snapshot.target.settings).some(Boolean) && (
                <span aria-label="Настройки плана" className="text-[11px] text-muted-foreground">
                  {[
                    snapshot.target.settings.commitStrategy,
                    snapshot.target.settings.methodology,
                    snapshot.target.settings.tddGranularity ? `TDD: ${snapshot.target.settings.tddGranularity}` : null,
                  ].filter(Boolean).join(' · ')}
                </span>
              )}
            </div>
            {inlineTasksOpen && (
              <div className="-mx-2.5 mt-1 border-t border-border bg-muted/30 px-2.5 py-2.5 @md/aif:-mx-4 @md/aif:px-4">
                {taskChecklist}
              </div>
            )}
          </div>}
          {snapshot.chatPlan && !snapshot.target && <div aria-label="План из чата" className="flex flex-col gap-1">
            <strong className="font-medium">{snapshot.chatPlan.title}</strong>
            <p className="m-0 text-xs text-muted-foreground">{snapshot.chatPlan.accepted ? 'Выполнение плана запрошено' : 'План предложен · ожидает запуска'} · сообщение #{snapshot.chatPlan.seq}. Прогресс задач и результаты проверок не подтверждены.</p>
          </div>}
          {planElsewhereBanner}
          {renderActions(nextActions, <>{mergeToBaseButton}{handoffLaunchButton}</>)}
          {evolveBanner && <div role="group" aria-label="Обучение навыков">{evolveBanner}</div>}
          {newResearch && <div role="group" aria-label="Новая задача">{renderActions([researchAction!])}</div>}
          {researchForm}
          {scoutForm}
          {maintenanceItems.length > 0 && <div className="aif-maintenance" role="group" aria-label="Обновление и настройка AI Factory">{renderActions(maintenanceItems)}</div>}
        </Section>
      </>}

      {!delegation && (() => {
        const showExpandedActions = !snapshot.configured || snapshot.profile === 'invalid' || sessionBriefBlocked(snapshot) || !snapshot.target;
        const inlinePrimaryAction = mergeIsPrimary
          ? null
          : (nextActions.find(a => a.id === primaryId) ?? nextActions.find(a => a.available) ?? nextActions[0] ?? null);
        const archiveInlineAction = !showExpandedActions
          ? (nextActions.find(a => a.id === 'archive-plan' && a.available) ?? null)
          : null;
        const inlineVisibleNext = showExpandedActions
          ? nextActions
          : (inlinePrimaryAction
            ? [inlinePrimaryAction, ...(archiveInlineAction && inlinePrimaryAction.id !== 'archive-plan' ? [archiveInlineAction] : [])]
            : (archiveInlineAction ? [archiveInlineAction] : []));
        const inlineOverflowActions = [
          ...nextActions.filter(a => !inlineVisibleNext.includes(a)),
          ...(showExpandedActions ? [] : maintenanceItems),
        ];
        const hasOverflowItems = inlineOverflowActions.length > 0 || hasPreparation || updates.length > 0 || Boolean(versionLabel);
        return (
          <div className="flex min-w-0 flex-col gap-2.5 px-3 py-2.5 @md/aif:px-3.5 @md/aif:py-3">
            {invalidCallout}
            {preparationSection}
            <div className="flex flex-col gap-2 @md/aif:flex-row @md/aif:items-center @md/aif:justify-between @md/aif:gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-[15px] font-semibold leading-snug text-foreground" title={snapshot.phaseSource}>
                  {phaseNames[snapshot.phase]}
                </span>
                {snapshot.fixDefaults && (
                  <Hint text={`Fix: ${snapshot.fixDefaults.mode} · learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'} · настройки применяет aif-fix`}>
                    <span
                      aria-label={`Fix: ${snapshot.fixDefaults.mode}, learning patch: ${snapshot.fixDefaults.patch ? 'включён' : 'выключен'}`}
                      className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground whitespace-nowrap"
                    >
                      Fix · {snapshot.fixDefaults.mode}{snapshot.fixDefaults.patch ? ' · patch' : ''}
                      <span className="sr-only"> · learning patch: {snapshot.fixDefaults.patch ? 'включён' : 'выключен'}</span>
                    </span>
                  </Hint>
                )}
              </div>
              {snapshot.candidates.length > 0 && (
                <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-input bg-muted/25 pl-2 pr-1">
                  <Icon name="FileText" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <select
                    aria-label="Выбранный план или change"
                    value={snapshot.target?.path ?? target}
                    onChange={e => { setTarget(e.target.value); setNewTask(false); setError(''); setNotice(''); }}
                    className="h-7 w-full min-w-0 max-w-full @md/aif:w-auto @md/aif:max-w-[240px] cursor-pointer bg-transparent pr-1 text-xs font-medium text-foreground outline-none"
                  >
                    {!snapshot.target && <option value="">Выберите задачу</option>}
                    {!showCompleted && snapshot.target && hiddenPlans.some(t => t.path === snapshot.target!.path) && (
                      <option value={snapshot.target.path} hidden>{snapshot.target.title} · завершён</option>
                    )}
                    {visiblePlans.map(t => (
                      <option key={t.path} value={t.path} title={t.path}>
                        {t.title}{t.progress ? ` · ${t.progress.completed}/${t.progress.total}` : ''}{t.closed ? ' · закрыт' : ''}{t.activeElsewhere ? ' · в работе (другой чат)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
            {hiddenPlans.length > 0 && (
              <label htmlFor={`aif-show-completed-${threadId}`} className="flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Checkbox id={`aif-show-completed-${threadId}`} checked={showCompleted} onCheckedChange={v => setShowCompleted(v === true)} />
                Показать завершённые ({hiddenPlans.length})
              </label>
            )}
            {usesBasicWorkflow(snapshot) && <p aria-label="Базовый workflow" className="m-0 text-xs text-muted-foreground">Без AI Factory доступен встроенный flow: исследование → Plan BB → выполнение → проверка → коммит. «Составить план» включает штатный режим Plan. Установка — отдельная кнопка.</p>}
            {sessionBriefBlocked(snapshot) && <div aria-label="Блокировка SessionBrief"><Callout tone="error" role="status">SessionBrief: {snapshot.sessionBrief!.status.toUpperCase()} · из чата. Выполнение остановлено. Синхронизируйте выбранный change, затем пересоберите SessionBrief. Актуальность контекста проверяет владелец workflow.</Callout></div>}
            {snapshot.chatPlan && !snapshot.target && <div aria-label="План из чата" className="flex flex-col gap-1">
              <strong className="text-xs font-medium">{snapshot.chatPlan.title}</strong>
              <p className="m-0 text-xs text-muted-foreground">{snapshot.chatPlan.accepted ? 'Выполнение плана запрошено' : 'План предложен · ожидает запуска'} · сообщение #{snapshot.chatPlan.seq}. Прогресс задач и результаты проверок не подтверждены.</p>
            </div>}
            {snapshot.target && (
              <div className="flex flex-col gap-1">
                {snapshot.candidates.length === 0 && <strong className="text-xs font-medium text-foreground">{snapshot.target.title}</strong>}
                <Progress aria-label="Выполнение задач плана" value={tasks.length ? completed / tasks.length * 100 : 0} className="h-1 bg-muted" />
              </div>
            )}
            {planElsewhereBanner}
            {(snapshot.target || inlineVisibleNext.length > 0 || mergeToBaseButton || handoffLaunchButton || hasOverflowItems) && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {mergeIsPrimary && mergeToBaseButton}
                  {inlineVisibleNext.map(renderAction)}
                  {handoffLaunchButton}
                  {!mergeIsPrimary && mergeToBaseButton}
                  {hasOverflowItems && (
                    <Hint text="Другие действия и настройки">
                      <Button
                        type="button"
                        size="icon"
                        variant={inlineOverflowOpen ? 'secondary' : 'ghost'}
                        aria-label="Другие действия AI Factory"
                        aria-expanded={inlineOverflowOpen}
                        onClick={() => setInlineOverflowOpen(v => !v)}
                        className="size-8 text-muted-foreground hover:text-foreground"
                      >
                        <span aria-hidden="true" className="text-base leading-none tracking-widest">···</span>
                      </Button>
                    </Hint>
                  )}
                </div>
                {snapshot.target && (
                  <button
                    type="button"
                    aria-expanded={inlineTasksOpen}
                    onClick={() => setInlineTasksOpen(v => !v)}
                    className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <Icon name="ChevronRight" className={cn('size-3.5 shrink-0 transition-transform duration-200', inlineTasksOpen && 'rotate-90')} aria-hidden="true" />
                    <span>Задачи плана · <span className="tabular-nums">{completed}/{tasks.length}</span></span>
                  </button>
                )}
              </div>
            )}
            {evolveBanner && <div role="group" aria-label="Обучение навыков" className="flex flex-wrap items-center gap-2">{evolveBanner}</div>}
            {showExpandedActions && maintenanceItems.length > 0 && (
              <div className="aif-maintenance" role="group" aria-label="Обновление и настройка AI Factory">
                {renderActions(maintenanceItems)}
              </div>
            )}
            {inlineOverflowOpen && hasOverflowItems && (
              <div role="group" aria-label="Дополнительные действия" className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 p-2">
                {inlineOverflowActions.map(renderAction)}
                {hasPreparation && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={savingPreparation}
                    aria-expanded={preparationVisible}
                    aria-controls={preparationId}
                    onClick={() => void togglePreparation(!preparationVisible)}
                  >
                    <Icon name="ListTodo" className="size-3.5" aria-hidden="true" />
                    {preparationVisible ? 'Скрыть подготовку проекта' : 'Подготовка проекта'}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-expanded={updatesOpen}
                  aria-controls={updatesId}
                  onClick={toggleUpdatesDetails}
                >
                  <Icon name="PackageReceive" className="size-3.5" aria-hidden="true" />
                  Версии и обновления
                </Button>
              </div>
            )}
            {snapshot.target && inlineTasksOpen && (
              <div className="-mx-3 mt-0.5 flex flex-col gap-2 border-t border-border bg-muted/30 px-3 py-2.5 @md/aif:-mx-3.5 @md/aif:px-3.5">
                {(snapshot.target.verification?.verified || (snapshot.target.settings && Object.values(snapshot.target.settings).some(Boolean))) && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                    {snapshot.target.verification?.verified && <span title="Отметка владельца проверки в файле плана">План отмечен проверенным</span>}
                    {snapshot.target.settings && Object.values(snapshot.target.settings).some(Boolean) && (
                      <span aria-label="Настройки плана">
                        Коммиты: <code>{snapshot.target.settings.commitStrategy ?? 'не указано'}</code> · Метод: <code>{snapshot.target.settings.methodology ?? 'не указан'}</code>
                        {snapshot.target.settings.tddGranularity && <> · TDD: <code>{snapshot.target.settings.tddGranularity}</code></>}
                      </span>
                    )}
                  </div>
                )}
                {taskChecklist}
              </div>
            )}
            {newResearch && <div role="group" aria-label="Новая задача">{renderActions([researchAction!])}</div>}
            {researchForm}
            {scoutForm}
            {!hasPreparation && snapshot.actions.some(a => contextSetupInDetails(snapshot, a.id)) && <Disclosure className="aif-context-setup" summary="Настройка контекста проекта">
              <p className="m-0 text-xs text-muted-foreground">Выполнение плана уже начато. Настройка контекста запускается отдельно и не продолжает выбранный план.</p>
              {renderActions(snapshot.actions.filter(a => contextSetupInDetails(snapshot, a.id)))}
            </Disclosure>}
          </div>
        );
      })()}

      {(!delegation || view === 'nav') && snapshot.configured && <WorkingSection threadId={threadId} compactInline={!delegation} />}

      {delegation && view === 'nav' && snapshot.configured && <CheckerToggleSection threadId={threadId} />}

      {(!delegation || view === 'nav') && (
        !delegation && snapshot.configured ? (
          <InlineChecksWithCompleted
            key={snapshot.target?.path ?? 'none'}
            threadId={threadId}
            checks={snapshot.checks}
            actions={snapshot.actions}
            renderAction={renderAction}
            openReport={openFile ? path => { if (!openFile(path)) setError('Просмотр файла недоступен в этой поверхности.'); } : undefined}
          />
        ) : snapshot.checks.length > 0 ? (
          <CheckPanel
            key={snapshot.target?.path ?? 'none'}
            checks={snapshot.checks}
            actions={snapshot.actions}
            renderAction={renderAction}
            embedded={!delegation}
            openReport={openFile ? path => { if (!openFile(path)) setError('Просмотр файла недоступен в этой поверхности.'); } : undefined}
          />
        ) : null
      )}

      {(() => {
        const versionsDetailsBody = <>
          {versionsLine}
          {renderActions(updates)}
          {snapshot.versionsCheckedAt && <p className="m-0 text-xs text-muted-foreground">Версии CLI/Git: снимок от {new Date(snapshot.versionsCheckedAt).toLocaleString('ru')}. Плановая проверка — раз в сутки.</p>}
          <dl className="m-0 grid grid-cols-[minmax(96px,1fr)_minmax(0,2fr)] gap-x-3 gap-y-2 text-xs [&_dd]:m-0 [&_dt]:text-muted-foreground [&_small]:block [&_small]:text-muted-foreground">
            <dt>Глобальный CLI</dt><dd>{snapshot.versions.globalCli ?? 'Не найден'}{snapshot.versions.globalSource && <small>{snapshot.versions.globalSource}</small>}</dd>
            <dt>Установка проекта</dt><dd>{snapshot.versions.installed ?? 'Не указана'} · {snapshot.runtime}</dd>
            <dt>Исходники Git</dt><dd>{snapshot.versions.sourceVersion ?? 'Checkout не задан'}{snapshot.versions.sourceSha && <small>{snapshot.versions.sourceSha}</small>}
              {snapshot.versions.sourceWorktreeVersion && snapshot.versions.sourceWorktreeVersion !== snapshot.versions.sourceVersion && <small>Рабочее дерево: {snapshot.versions.sourceWorktreeVersion}</small>}</dd>
            <dt>Git upstream</dt><dd>{snapshot.upstream.version ?? 'Не проверен'}{snapshot.upstream.ref && ` · ${snapshot.upstream.ref} @${snapshot.upstream.sha?.slice(0, 7)}`}
              {snapshot.upstream.checkedAt && <small>Проверено {new Date(snapshot.upstream.checkedAt).toLocaleString()}</small>}{snapshot.upstream.error && <small>{snapshot.upstream.error}</small>}</dd>
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            <Hint text={nextVersionCheck > Date.now() ? `Следующая проверка доступна ${new Date(nextVersionCheck).toLocaleString('ru')}` : 'Проверить upstream; результат сохраняется на сутки'}><Button type="button" variant="outline" size="sm" disabled={network || nextVersionCheck > Date.now()}
              onClick={async () => { setNetwork(true); try { await refresh(true); } finally { if (mounted.current) setNetwork(false); } }}><Icon name="RotateCcw" className="size-3.5" aria-hidden="true" />{network ? 'Проверяю GitHub…' : 'Проверить версию в GitHub'}</Button></Hint>
            {nextVersionCheck > Date.now() && <span className="text-xs text-muted-foreground">Следующая проверка GitHub — {new Date(nextVersionCheck).toLocaleString('ru')}.</span>}
          </div>
          {snapshot.extensions.length ? <ul className="m-0 flex list-none flex-col gap-3 p-0 text-xs">{snapshot.extensions.map(e => <li key={e.name}><strong className="font-medium">{e.name}</strong> {e.installedVersion ?? 'файлы отсутствуют'} <span className="text-muted-foreground">· {e.state}</span>
            <small className="block text-muted-foreground">Записано: {e.recordedVersion ?? 'не указано'} · {e.source}</small>{e.contributions.length > 0 && <small className="block text-muted-foreground">Настроенные injections: {e.contributions.join(', ')}. Это не подтверждение загрузки в текущую сессию.</small>}</li>)}</ul>
            : <p className="m-0 text-xs text-muted-foreground">Расширения не зарегистрированы в этом проекте.</p>}
        </>;
        return <>
          {delegation && view === 'settings' && <>
            {snapshot.readiness.length > 0 && !coreReady && (
              <ReadinessSection snapshot={snapshot} run={run} busy={busy} sending={sending} setReadinessSkip={setReadinessSkip} />
            )}
            <WorkflowModeSection threadId={threadId} showHints={showSettingHints} />
            <UnifiedDefaultsSection threadId={threadId} configured={snapshot.configured} busy={busy} showHints={showSettingHints} />
            {snapshot.configured && <DelegationSection threadId={threadId} environmentId={environmentId} busy={busy} showPlanner={activeMode === 'handoff'} showHints={showSettingHints} />}
            {snapshot.configured && <HandoffSettings threadId={threadId} environmentId={environmentId} activeMode={activeMode} showHints={showSettingHints} />}
            {snapshot.configured && <AifProjectConfigSection threadId={threadId} showHints={showSettingHints} />}
            <Section label="Дополнительно" title="Дополнительно">
              <div className="flex min-w-0 flex-col divide-y divide-border">
                {snapshot.readiness.length > 0 && coreReady && (
                  <div id="aif-readiness" className="scroll-mt-4">
                    <DisclosureRow
                      title="Подготовка проекта"
                      summary={readinessComplete(snapshot.readiness) ? 'Готово' : `${readinessDoneCount} из ${readinessTotalCount}`}
                      summaryAccent={!readinessComplete(snapshot.readiness)}
                      hint="Шаги настройки AI Factory и окружения проекта"
                      showHint={showSettingHints}
                      open={readinessOpen}
                      onToggle={() => setReadinessOpen(v => !v)}
                    >
                      <ReadinessSection snapshot={snapshot} run={run} busy={busy} sending={sending} setReadinessSkip={setReadinessSkip} embedded />
                    </DisclosureRow>
                  </div>
                )}
                <ChipScoringRow showHints={showSettingHints} />
                <div id={updatesId} className="scroll-mt-4">
                  <DisclosureRow
                    title="Инструменты и версии"
                    summary={toolsSummary}
                    summaryAccent={Boolean(showUpdateIndicator)}
                    hint="Настройка проверок, редкие команды и версии CLI"
                    showHint={showSettingHints}
                    open={toolsOpen}
                    onToggle={() => setToolsOpen(v => !v)}
                  >
                    <div role="region" aria-label="Инструменты и версии" className="flex flex-col gap-3">
                      {setupActions.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <span className="text-xs font-medium text-muted-foreground">Настройка инструментов</span>
                          {renderActions(setupActions)}
                        </div>
                      )}
                      <ToolsSection actions={toolActions} renderAction={renderAction} embedded />
                      {versionsDetailsBody}
                    </div>
                  </DisclosureRow>
                </div>
              </div>
            </Section>
          </>}

          {!delegation && updatesOpen && (
            <section id={updatesId} aria-label="Версии и расширения" className="border-t border-border bg-muted/20 px-3 py-2.5 text-xs @md/aif:px-3.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <strong className="text-xs font-semibold text-foreground">
                  Версии и расширения{snapshot.extensions.length ? ` · ${snapshot.extensions.length}` : ''}
                </strong>
                <button
                  type="button"
                  aria-label="Скрыть версии и расширения"
                  onClick={() => setUpdatesOpen(false)}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Icon name="X" className="size-3.5" aria-hidden="true" />
                </button>
              </div>
              <div className="flex flex-col gap-3">
                {versionsDetailsBody}
              </div>
            </section>
          )}
        </>;
      })()}
      {snapshot.diagnostics.length > 0 && (delegation
        ? <Disclosure className="aif-disclosure" summary={`Примечания · ${snapshot.diagnostics.length}`}>
            <ul className="m-0 flex list-none flex-col gap-2 p-0 text-xs text-muted-foreground">{snapshot.diagnostics.map((d, i) => <li key={i}>{d}</li>)}</ul>
          </Disclosure>
        : <Disclosure compact className="border-t border-border px-3 py-2 text-xs @md/aif:px-3.5" summary={`Примечания · ${snapshot.diagnostics.length}`}>
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed text-muted-foreground">{snapshot.diagnostics.map((d, i) => <li key={i}>{d}</li>)}</ul>
          </Disclosure>)}
      {(delegation || snapshot.cache?.refreshing || snapshot.cache?.refreshError || busy) && (
        <footer className="aif-footer">
          <div className="aif-footer-meta">
            <span className="aif-footer-source">
              <Icon name="Clock" className="aif-button-icon" aria-hidden="true" />
              <span>{snapshot.cache?.source === 'saved' ? 'Сохранённые данные' : snapshot.cache?.source === 'memory' ? 'Данные из кэша' : 'Локальный статус'}</span>
              <time dateTime={snapshot.collectedAt}>{new Date(snapshot.collectedAt).toLocaleTimeString()}</time>
            </span>
            {snapshot.cache?.refreshing && (
              <>
                <span className="aif-footer-sep" aria-hidden="true">·</span>
                <span className="aif-footer-status">Обновляются в фоне…</span>
              </>
            )}
            {snapshot.cache?.refreshError && (
              <>
                <span className="aif-footer-sep" aria-hidden="true">·</span>
                <span className="aif-footer-status">Обновление не удалось. Нажмите ↻ для повторного чтения.</span>
              </>
            )}
          </div>
          {busy && (
            <span className="aif-footer-hint">
              {snapshot.pendingConfirmation || snapshot.pendingQuestions ? 'Действия доступны после ответа пользователя' : 'Действия доступны после завершения работы'}
            </span>
          )}
        </footer>
      )}
    </>}
  </section>;
}

const childStatus: Record<string, { label: string; tone: Tone }> = {
  pending: { label: 'в очереди', tone: 'idle' }, starting: { label: 'запускается', tone: 'live' }, active: { label: 'работает', tone: 'live' },
  stopping: { label: 'останавливается', tone: 'live' }, idle: { label: 'готово', tone: 'done' }, error: { label: 'ошибка', tone: 'error' },
};
const toPicker = (c: Extract<DelegationChoice, { mode: 'bb' }>): PickerValue =>
  ({ providerId: c.providerId, model: c.model, reasoningLevel: (c.reasoning ?? 'medium') as PickerValue['reasoningLevel'], ...(c.tier ? { serviceTier: c.tier as PickerValue['serviceTier'] } : {}) });
const fromPicker = (v: PickerValue): DelegationChoice =>
  ({ mode: 'bb', providerId: v.providerId, model: v.model, ...(v.reasoningLevel ? { reasoning: v.reasoningLevel } : {}), ...(v.serviceTier && v.serviceTier !== 'default' ? { tier: v.serviceTier } : {}) });
// Starting point for the picker; it immediately reconciles to a real model from the live catalog.
const pickerSeed: PickerValue = { providerId: 'codex', model: '', reasoningLevel: 'high' as PickerValue['reasoningLevel'] };

const roleText = {
  implement: { title: 'Код', group: 'Кто пишет код',
    saved: '/aif-implement будет передавать задачи выбранной модели.', self: 'Код снова пишет агент этого чата.',
    shortHint: 'Модель для выполнения задач плана (/aif-implement)',
    note: 'Хранится в .ai-factory.json → phases.implement. /aif-implement отдаёт каждую задачу дочернему треду на этой модели, затем сам проверяет diff и отмечает задачу в плане.' },
  research: { title: 'Разведчик 1', group: 'Кто исследует код',
    saved: 'Разведчики AI Factory будут запускаться дочерними тредами на выбранной модели.', self: 'Разведку снова делают встроенные помощники агента.',
    shortHint: 'Архитектура и затронутые модули',
    note: 'Работает в /aif-plan, /aif-fix, /aif-qa. Разведчик 1 — архитектура и затронутые модули; если навык просит одного разведчика, это он. Хранится в .ai-factory/skill-context/global-skill-context.md. Разведчики идут дочерними тредами параллельно, агент собирает их отчёты.' },
  research2: { title: 'Разведчик 2', group: 'Кто ищет шаблоны',
    saved: 'Разведчик 2 будет работать на выбранной модели.', self: 'Разведчик 2 снова работает как разведчик 1.',
    selfLabel: 'Как разведчик 1', selfBadge: 'как разведчик 1',
    shortHint: 'Шаблоны и соглашения в коде',
    note: 'Ищет шаблоны и соглашения в коде.' },
  research3: { title: 'Разведчик 3', group: 'Кто ищет связи',
    saved: 'Разведчик 3 будет работать на выбранной модели.', self: 'Разведчик 3 снова работает как разведчик 1.',
    selfLabel: 'Как разведчик 1', selfBadge: 'как разведчик 1',
    shortHint: 'Зависимости, связи и дополнительные углы поиска',
    note: 'Ищет зависимости и связи. Разведчик 3 берёт и всех следующих, если навык просит больше трёх.' },
  verify: { title: 'Проверка', group: 'Кто проверяет реализацию',
    saved: '/aif-verify будет запускаться в чистом субтреде на выбранной модели.', self: 'Проверку /aif-verify снова делает агент этого чата.',
    shortHint: 'Независимая проверка полноты по плану (/aif-verify)',
    note: 'Независимая проверка полноты реализации по плану (/aif-verify). Запускается в чистом субтреде в той же рабочей папке (без отдельной копии), затем отчёт и aif-gate-result возвращаются в этот чат. Хранится в .ai-factory/skill-context/aif-verify/SKILL.md.' },
  review: { title: 'Ревью', group: 'Кто делает code review',
    saved: '/aif-review будет запускаться в чистом субтреде на выбранной модели.', self: 'Code review (/aif-review) снова делает агент этого чата.',
    shortHint: 'Независимое code review изменений (/aif-review)',
    note: 'Независимое ревью коммита, ветки, PR или текущих изменений (/aif-review). Работает из кнопок панели и при ручном вводе команды в чате. Запускается в чистом субтреде в той же рабочей папке, затем отчёт и aif-gate-result возвращаются в этот чат. Хранится в .ai-factory/skill-context/aif-review/SKILL.md.' },
} as const satisfies Record<DelegationRole, { title: string; group: string; saved: string; self: string; shortHint: string; note: string; selfLabel?: string; selfBadge?: string }>;

const PARALLEL_HINT = 'Независимые задачи плана идут одновременно в отдельных копиях проекта';

function useActionLock() {
  const inFlightRef = useRef(false);
  const [activeActionId, setActiveActionId] = useState<string | null>(null);

  const runLocked = useCallback(async <T,>(actionId: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (inFlightRef.current) return undefined;
    inFlightRef.current = true;
    setActiveActionId(actionId);
    try {
      return await fn();
    } finally {
      inFlightRef.current = false;
      setActiveActionId(null);
    }
  }, []);

  return { busy: activeActionId !== null, activeActionId, runLocked };
}

const PLANNER_HINT = 'Составляет план и выбирает задачи при запуске Handoff';

type SettingsTarget = { threadId?: string; projectId?: string; environmentId?: string; hostId?: string; path?: string; folderId?: string };
const resolveSettingsInput = (threadId?: string, target?: SettingsTarget): SettingsTarget =>
  cleanRpcObject(target ?? (threadId ? { threadId } : {}));
const pickerRouting = (environmentId: string | null, hostId?: string | null) =>
  environmentId ? { kind: 'environment' as const, environmentId } : hostId ? { kind: 'host' as const, hostId } : undefined;
const toPlannerPicker = (p: NonNullable<HandoffSettings['planner']>): PickerValue => ({
  providerId: p.providerId,
  model: p.model,
  reasoningLevel: (p.reasoningLevel ?? 'medium') as PickerValue['reasoningLevel'],
  ...(p.serviceTier ? { serviceTier: p.serviceTier as PickerValue['serviceTier'] } : {}),
});

function ModelSelectionBadge({
  selection,
  catalog,
  fallbackProviderName,
  emptyLabel = 'Выбрать модель',
  className,
}: {
  selection: {
    providerId: string;
    model: string;
    reasoningLevel?: string | null;
    serviceTier?: string | null;
  } | null;
  catalog?: ProviderDisplayCatalog | null;
  fallbackProviderName?: string | null;
  emptyLabel?: string;
  className?: string;
}) {
  if (!selection) {
    return (
      <span className={cn('block truncate text-xs text-muted-foreground', className)} title={emptyLabel}>
        {emptyLabel}
      </span>
    );
  }
  const display = describeModelSelection(selection, catalog, fallbackProviderName);
  return (
    <span
      className={cn('inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs', className)}
      title={display.tooltip}
    >
      <ProviderIcon
        providerKind="agent"
        provider={display.providerIcon}
        className="size-4 shrink-0"
        aria-hidden
      />
      <span className="truncate font-medium text-foreground/85">{display.modelLabel}</span>
      {display.reasoningLabel && (
        <span className="shrink-0 text-muted-foreground">{' '}{display.reasoningLabel}</span>
      )}
      {display.tierLabel && (
        <span className="shrink-0 text-muted-foreground">{' '}{display.tierLabel}</span>
      )}
    </span>
  );
}

function PlannerRow({ threadId, target, environmentId, hostId = null, busy, providerName, providerDisplay, showHints = false }: {
  threadId?: string;
  target?: SettingsTarget;
  environmentId: string | null;
  hostId?: string | null;
  busy: boolean;
  providerName: (id: string | null) => string | null;
  providerDisplay?: ProviderDisplayCatalog | null;
  showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const lock = useActionLock();
  const scopeInput = resolveSettingsInput(threadId, target);
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffSettings',
    input: cleanRpcObject({ ...scopeInput, scope: 'project' as const }),
    enabled: !!(scopeInput.threadId || scopeInput.projectId),
  });
  const saved = query.data?.effective.planner ?? null;
  const savedKey = JSON.stringify(saved);
  const [editing, setEditing] = useState(false);
  const [pick, setPick] = useState<PickerValue | null>(saved ? toPlannerPicker(saved) : null);
  const [saveError, setSaveError] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setPick(saved ? toPlannerPicker(saved) : null); }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const nextPlanner: HandoffSettings['planner'] = pick?.model ? {
    providerId: pick.providerId,
    model: pick.model,
    reasoningLevel: pick.reasoningLevel ?? null,
    serviceTier: pick.serviceTier ?? null,
  } : null;
  const dirty = !!nextPlanner && JSON.stringify(nextPlanner) !== savedKey;
  const canEditRoles = query.data ? query.data.permissions.canEditRoles : true;
  const locked = lock.busy || !canEditRoles;
  const mergedCatalog: ProviderDisplayCatalog | undefined = (providerDisplay || query.data?.providerDisplay)
    ? { ...providerDisplay, ...query.data?.providerDisplay }
    : undefined;
  const statusText = query.isLoading && !query.data
    ? 'Загрузка…'
    : query.error
      ? 'Не удалось загрузить'
      : null;

  async function save(targetValue: HandoffSettings['planner']) {
    await lock.runLocked('save-planner', async () => {
      setSaveError('');
      try {
        await rpc.call('setHandoffSettings', cleanRpcObject({ ...scopeInput, scope: 'project' as const, patch: { planner: targetValue } }));
        await query.refetch();
        if (mounted.current) {
          toast.success(targetValue ? 'Модель планировщика сохранена.' : 'Модель планировщика сброшена.');
          setEditing(false);
        }
      } catch (e) {
        if (mounted.current) setSaveError(e instanceof Error ? e.message : String(e));
      }
    });
  }

  function cancel() {
    setPick(saved ? toPlannerPicker(saved) : null);
    setSaveError('');
    setEditing(false);
  }

  return <div className="flex min-w-0 flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
    <button type="button" aria-label="Изменить: Планировщик" aria-expanded={editing} disabled={locked || !query.data}
      onClick={() => {
        if (editing) { cancel(); return; }
        if (!pick) setPick(saved ? toPlannerPicker(saved) : pickerSeed);
        setEditing(true);
      }}
      className={cn('flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60')}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <RowHint hint={PLANNER_HINT} showHint={showHints}>
          <span className="w-fit text-sm font-medium leading-snug">Планировщик</span>
        </RowHint>
        {statusText
          ? <span className="block truncate text-xs text-muted-foreground" title={statusText}>{statusText}</span>
          : <ModelSelectionBadge
              selection={saved}
              catalog={mergedCatalog}
              fallbackProviderName={saved ? providerName(saved.providerId) : null}
              emptyLabel="Выбрать модель"
            />}
        {showHints && <span className="text-[11px] leading-snug text-primary/80">{PLANNER_HINT}</span>}
      </span>
      <Icon name="ChevronRight" className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-200', editing && 'rotate-90')} />
    </button>
    {editing && <>
      {pick && <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">Провайдер и модель</span>
          {saved && (
            <button
              type="button"
              disabled={locked}
              onClick={() => void save(null)}
              className="cursor-pointer text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:pointer-events-none disabled:opacity-50"
            >
              Сбросить
            </button>
          )}
        </div>
        <div className="aif-model-picker">
          <ProviderModelPicker value={pick} onChange={setPick} disabled={locked} align="start"
            routing={pickerRouting(environmentId, hostId)} className="max-w-full" />
        </div>
      </div>}
      {query.error && <Callout tone="error" role="alert">{query.error.message}</Callout>}
      {saveError && <Callout tone="error" role="alert">{saveError}</Callout>}
      <div className="flex flex-wrap gap-2">
        <Hint text={busy ? 'Дождитесь, пока агент закончит текущую работу' : 'Сохранить выбор в проекте'}><Button type="button" size="sm" disabled={locked || busy || !dirty} onClick={() => void save(nextPlanner)}>{lock.busy ? 'Сохраняю…' : 'Сохранить'}</Button></Hint>
        <Button type="button" size="sm" variant="outline" disabled={lock.busy} onClick={cancel}>Отменить</Button>
      </div>
    </>}
  </div>;
}

/** One-line role row; the «Этот агент / Другая модель» editor opens on click and saves through setDelegation. */
function ModelChoice({ role, saved, providerName, providerDisplay, environmentId, hostId = null, busy, locked: lockedOuter, showHints = false, onSave }: {
  role: DelegationRole; saved: DelegationChoice; providerName: (id: string | null) => string | null; providerDisplay?: ProviderDisplayCatalog | null; environmentId: string | null; hostId?: string | null; busy: boolean; locked: boolean; showHints?: boolean;
  onSave: (choice: DelegationChoice) => Promise<void>;
}) {
  const text: { title: string; group: string; saved: string; self: string; shortHint: string; note: string; selfLabel?: string; selfBadge?: string } = roleText[role];
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<'self' | 'bb'>(saved.mode);
  const [pick, setPick] = useState<PickerValue | null>(saved.mode === 'bb' ? toPicker(saved) : null);
  const [saving, setSaving] = useState(false);
  const savedKey = JSON.stringify(saved);
  useEffect(() => { setMode(saved.mode); setPick(saved.mode === 'bb' ? toPicker(saved) : null); }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const picked: DelegationChoice | null = mode === 'self' ? { mode: 'self' } : pick?.model ? fromPicker(pick) : null;
  const choice: DelegationChoice | null = picked?.mode === 'bb' && role === 'implement' && saved.mode === 'bb' && saved.parallel ? { ...picked, parallel: saved.parallel } : picked;
  const dirty = !!choice && JSON.stringify(choice) !== savedKey;
  const locked = saving || lockedOuter;
  const savedSelection = saved.mode === 'bb'
    ? { providerId: saved.providerId, model: saved.model, reasoningLevel: saved.reasoning ?? null, serviceTier: saved.tier ?? null }
    : null;
  const selfEmptyLabel = text.selfBadge ?? 'агент этого чата';
  const parallel = saved.mode === 'bb' ? saved.parallel ?? null : null;
  async function save() {
    if (!choice) return;
    setSaving(true);
    try { await onSave(choice); toast.success(choice.mode === 'bb' ? text.saved : text.self); setEditing(false); }
    finally { setSaving(false); }
  }
  function cancel() {
    setMode(saved.mode); setPick(saved.mode === 'bb' ? toPicker(saved) : null); setEditing(false);
  }
  function setParallel(n: number | null) {
    if (saved.mode !== 'bb' || role !== 'implement' || locked || busy || (saved.parallel ?? null) === n) return;
    if (n === null) { const { parallel: _p, ...rest } = saved; void onSave(rest); return; }
    void onSave({ ...saved, parallel: n });
  }
  return <div className="flex min-w-0 flex-col gap-2 py-2.5 first:pt-0 last:pb-0">
    <button type="button" aria-label={`Изменить: ${text.title}`} aria-expanded={editing} disabled={locked}
      onClick={() => (editing ? cancel() : setEditing(true))}
      className={cn('flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60')}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <RowHint hint={text.shortHint} showHint={showHints}>
          <span className="w-fit text-sm font-medium leading-snug">{text.title}</span>
        </RowHint>
        <ModelSelectionBadge
          selection={savedSelection}
          catalog={providerDisplay}
          fallbackProviderName={savedSelection ? providerName(savedSelection.providerId) : null}
          emptyLabel={selfEmptyLabel}
        />
        {showHints && text.shortHint && <span className="text-[11px] leading-snug text-primary/80">{text.shortHint}</span>}
      </span>
      <Icon name="ChevronRight" className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-200', editing && 'rotate-90')} />
    </button>
    {role === 'implement' && saved.mode === 'bb' && !editing && <div className="flex min-h-10 flex-col justify-center gap-1 pt-1">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <RowHint hint={PARALLEL_HINT} showHint={showHints}>
          <span className="shrink-0 whitespace-nowrap text-sm leading-snug">Параллельно</span>
        </RowHint>
        <SegmentedControl compact value={parallel ?? 1}
          options={[{ value: 1, label: 'Выкл' }, { value: 2, label: '2' }, { value: 3, label: '3' }, { value: 4, label: '4' }]}
          onChange={v => setParallel(v === 1 ? null : v)} ariaLabel="Параллельность" disabled={locked || busy} />
      </div>
      {showHints && <span className="text-[11px] leading-snug text-primary/80">{PARALLEL_HINT}</span>}
    </div>}
    {editing && <>
      <div role="radiogroup" aria-label={text.group} className="grid grid-cols-2 gap-0.5 rounded-lg bg-muted p-0.5">
        {(['self', 'bb'] as const).map(m => <button key={m} type="button" role="radio" aria-checked={mode === m} disabled={locked}
          onClick={() => { setMode(m); if (m === 'bb' && !pick) setPick(pickerSeed); }}
          className={cn('h-8 cursor-pointer rounded-md px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50',
            mode === m ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground')}>{m === 'self' ? text.selfLabel ?? 'Этот агент' : 'Другая модель'}</button>)}
      </div>
      {mode === 'bb' && pick && <div className="flex min-w-0 flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">Провайдер и модель</span>
        <div className="aif-model-picker">
          <ProviderModelPicker value={pick} onChange={setPick} disabled={locked} align="start"
            routing={pickerRouting(environmentId, hostId)} className="max-w-full" />
        </div>
      </div>}
      <div className="flex flex-wrap gap-2">
        <Hint text={busy ? 'Дождитесь, пока агент закончит текущую работу' : 'Сохранить выбор в проекте'}><Button type="button" size="sm" disabled={locked || busy || !dirty} onClick={() => void save()}>{saving ? 'Сохраняю…' : 'Сохранить'}</Button></Hint>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={cancel}>Отменить</Button>
      </div>
    </>}
  </div>;
}

const handoffSettingRow = 'flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2 text-sm';

const HANDOFF_ROLE_KEY_SET: ReadonlySet<string> = new Set(HANDOFF_ROLE_KEYS);

const HANDOFF_CYCLE_KEYS = [
  ...HANDOFF_ROLE_KEYS,
  'explore', 'grilling',
  'planMode', 'autoMode',
  'runPlanImprove', 'runPostVerify', 'skipReview',
  'reviewStrategy', 'runSecurityAudit',
  'maxReviewIterations', 'verifyStrategy', 'verifyMaxFixAttempts', 'fixEscalateAfter',
  'autoReworkDelayMinutes', 'autoReworkMaxRounds',
  'useSubagents', 'planTests', 'planDocs',
  ...GIT_SETTING_KEYS,
] as const satisfies readonly (keyof HandoffSettings)[];

const HANDOFF_SETTING_GUIDES: Record<string, SettingGuideContent> = {
  planMode: {
    summary: 'Lite создаёт короткий временный план (.ai-factory/PLAN.md) и быстрее переходит к коду. Full делает подробный план по фазам в .ai-factory/plans/ с отдельными проверками.',
    whenToEnable: 'Lite — для быстрых правок в 1–3 файлах; Full — для новых фич, крупных переделок и задач с несколькими шагами.',
    whenToSkip: 'Full будет лишней нагрузкой для мелких правок текста, стилей или одного понятного бага.',
  },
  autoMode: {
    summary: 'В режиме «Авто» Handoff сам ведёт задачу от плана через код, проверки и ревью до «Готово». В режиме «По шагам» останавливается после плана и ждёт вашего подтверждения.',
    whenToEnable: '«Авто» — для понятных задач, которые можно оставить работать в фоне; «По шагам» — когда хочется проверить план до правок кода.',
    whenToSkip: '«По шагам» замедляет работу на типовых и хорошо описанных задачах.',
  },
  explore: {
    summary: 'Перед планированием агент в текущем чате читает проект, собирает контекст и фиксирует ограничения задачи.',
    whenToEnable: 'Для больших задач в незнакомом коде или когда задача затрагивает сразу несколько модулей.',
    whenToSkip: 'Если вы уже сами объяснили задачу, запускаете готовый план или делаете мелкий фикс — сэкономит время и токены.',
  },
  grilling: {
    summary: 'Уточняющее интервью: исследователь задаёт вопросы по спорным деталям и крайним случаям до составления плана.',
    whenToEnable: 'Когда идея описана общими словами и важно заранее договориться о деталях.',
    whenToSkip: 'Если требования уже точно расписаны или вы запускаете задачу без участия человека.',
  },
  runPlanImprove: {
    summary: 'После планирования отдельный агент перечитывает план и ищет пробелы, забытые крайние случаи и риски ещё до написания кода.',
    whenToEnable: 'Для крупных планов (5+ задач) и сложных архитектурных изменений, где ошибка в плане стоит дорого.',
    whenToSkip: 'Для небольших задач на 1–3 шага — только добавит лишний круг и расход токенов.',
  },
  useSubagents: {
    summary: 'Включает нативных субагентов провайдера внутри планирования, кода и параллельного ревью, но отключает отдельные стадии Improve, Post-Verify и авто-фикс Verify.',
    whenToEnable: 'Только если вы сознательно хотите нативный режим провайдера и параллельный запуск ревью и аудита.',
    whenToSkip: 'В большинстве случаев держите выключенным — без него работают все стадии Handoff, пост-верификация и лестница фиксеров L1 → L2.',
  },
  planTests: {
    summary: 'Просит планировщика обязательно заложить в план написание и прогон автотестов.',
    whenToEnable: 'Для бизнес-логики, серверных API, парсеров и модулей, где важно не сломать существующее поведение.',
    whenToSkip: 'Для разовых скриптов, прототипов и косметических правок текста/вёрстки.',
  },
  planDocs: {
    summary: 'Просит планировщика включить шаг обновления README и документации проекта.',
    whenToEnable: 'Для публичных инструментов, новых команд, настроек и изменений интерфейса для пользователей.',
    whenToSkip: 'Для внутренних рефакторингов и мелких багфиксов, где документация не меняется.',
  },
  verifyStrategy: {
    summary: 'Определяет, что проверяет Verify на повторных проверках после исправлений.',
    whenToEnable: '«Две полные → остаток» — когда каждая новая полная проверка находит что-то новое и Verify не сходится: с 3-й проверки проверяются только незакрытые замечания последней полной проверки и все тесты проекта. Упавший тест останавливает этап всегда.',
    whenToSkip: '«Всегда полная» — для критичных задач: новые находки после 2-й проверки в режиме остатка, кроме упавших тестов, попадают в отчёт, но не останавливают задачу.',
    note: 'Пауза, повтор и возврат кодеру из Verify не сбрасывают счёт проверок и список замечаний. Их сбрасывает успешный Verify или новое планирование.',
  },
  verifyMaxFixAttempts: {
    summary: 'Общий потолок попыток автоисправления на этапе Verify (проверки соответствия плану). При 0 задача при ошибке сразу встаёт на паузу.',
    whenToEnable: '2–3 попытки — хороший баланс для средних и крупных планов.',
    whenToSkip: 'Больше 3 попыток редко помогает без смены модели: лучше подключить Фиксер L2 раньше.',
    note: 'Важно: попытки L1 и L2 не складываются, а делят этот общий потолок.',
  },
  fixEscalateAfter: {
    summary: 'Показывает, после какой попытки внутри общего лимита работа переходит с Фиксера L1 на более сильного Фиксера L2 (работает и на Verify, и на доработках Review).',
    whenToEnable: 'Ставьте 1 или 2 (при общем лимите 3) — тогда первую ошибку быстро чинит L1, а если не справился, задачу добивает сильный L2. При 0 все исправления идут сразу на L2.',
    whenToSkip: 'Если поставить порог ≥ лимита Verify (или ≥ «Круги Review − 1»), Фиксер L2 в основном цикле вообще не успеет включиться.',
  },
  runPostVerify: {
    summary: 'После написания кода отдельный агент (/aif-verify) проверяет, выполнены ли все пункты плана и тесты, и при провале сам запускает фиксера до лимита Verify.',
    whenToEnable: 'Для средних и крупных планов, когда нужно гарантировать выполнение каждого пункта плана ещё до ревью кода.',
    whenToSkip: 'Для мелких правок в 1–2 файлах — там достаточно одного этапа Review.',
  },
  skipReview: {
    summary: 'Полностью отключает независимую проверку кода и аудит безопасности — задача уходит в «Готово» сразу после кода или Verify.',
    whenToEnable: 'Для черновиков, одноразовых скриптов, экспериментов и правок текстов.',
    whenToSkip: 'Для рабочего и боевого кода лучше держать выключенным — ревью ловит реальные баги и регрессии.',
  },
  maxReviewIterations: {
    summary: 'Общее число кругов ревью. При значении 3 бывает максимум 2 автоматических доработки (после 1-го и 2-го ревью); если на 3-м круге остались блокеры, задача ждёт вашего решения.',
    whenToEnable: '2–3 круга — оптимальный стандарт; 4–5 — только для сложных критичных модулей.',
    whenToSkip: 'Больше 3 кругов в повседневных задачах часто тратит время на второстепенные придирки.',
  },
  reviewStrategy: {
    summary: 'Определяет, как проверяющий ведёт себя на повторных кругах ревью после работы фиксера.',
    whenToEnable: '«Сначала закрытие» — лучший выбор по умолчанию (1-й круг ищет ошибки, со 2-го проверяет только закрытие старых). «Поиск → закрытие» — для крупных планов (круги 1..N−1 ищут ошибки, последний круг N только закрывает найденное и выпускает в «Готово»). «Полный пересмотр» — только для критичных задач (оплата, авторизация, миграции).',
    whenToSkip: '«Полный пересмотр» на обычных задачах часто доводит цикл до ручной паузы на мелких крайних случаях.',
  },
  runSecurityAudit: {
    summary: 'Запускает второй проход ревью по чеклисту безопасности (/aif-security-checklist): проверяет инъекции, утечки секретов, права доступа, работу с файлами и сетью.',
    whenToEnable: 'Для публичных сайтов, серверов, API, ботов, вебхуков, авторизации и работы с данными пользователей.',
    whenToSkip: 'Для внутренних скриптов, локальной вёрстки и мелких правок интерфейса — отключение ускоряет ревью почти вдвое и убирает лишние придирки.',
  },
  autoReworkDelayMinutes: {
    summary: 'Если после лимита кругов ревью задача остановилась и ждёт вас, через указанное число минут Handoff сам отправит её на дополнительную доработку (на Фиксере L2, если задан).',
    whenToEnable: 'Для ночных и фоновых запусков (5–10 мин, 1 раунд), когда вы не можете быстро заглянуть в чат.',
    whenToSkip: 'Днём за компьютером лучше держать «Выкл» — быстрее самому нажать «Принять», чем тратить токены на спорные мелочи.',
  },
  autoReworkMaxRounds: {
    summary: 'Сколько дополнительных автодоработок может запустить таймер после остановки на ручном ревью (от 1 до 3).',
    whenToEnable: '1 раунд — обычно достаточно, чтобы сильный Фиксер L2 добил остаток замечаний.',
    whenToSkip: '2–3 раунда могут заметно увеличить расход токенов, если проверяющий продолжает находить редкие придирки.',
  },
  gitMode: {
    summary: 'Управляет тем, создаёт ли Handoff отдельную ветку для задачи и делает ли автокоммит при завершении. По умолчанию наследует настройки проекта из .ai-factory/config.yaml.',
    whenToEnable: 'Отдельная ветка защищает основную ветку от незавершённых правок; режим коммита «Вручную» безопаснее всего, «Коммит» удобен для потока задач.',
    whenToSkip: '«Коммит и push» включайте осторожно — он сразу отправляет изменения в удалённый репозиторий без вашей финальной проверки.',
  },
};

function StageModelRow({
  label,
  value,
  providerDisplay,
  emptyLabel,
  clearable = false,
  hint,
  showHints = false,
  open,
  disabled,
  environmentId,
  hostId = null,
  onToggle,
  onChange,
}: {
  label: string;
  value: HandoffSelection | null;
  providerDisplay?: ProviderDisplayCatalog | null;
  emptyLabel?: string;
  clearable?: boolean;
  hint?: string;
  showHints?: boolean;
  open: boolean;
  disabled: boolean;
  environmentId: string | null;
  hostId?: string | null;
  onToggle: () => void;
  onChange: (next: HandoffSelection | null) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2 py-2">
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        disabled={disabled}
        onClick={onToggle}
        className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <RowHint hint={hint} showHint={showHints}>
            <span className="w-fit text-sm font-medium leading-snug">{label}</span>
          </RowHint>
          <ModelSelectionBadge
            selection={value}
            catalog={providerDisplay}
            emptyLabel={emptyLabel}
          />
          {showHints && hint && <span className="text-[11px] leading-snug text-primary/80">{hint}</span>}
        </span>
        <Icon name="ChevronRight" className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-200', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="flex min-w-0 flex-col gap-1.5 pb-1">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="whitespace-nowrap text-xs text-muted-foreground">Провайдер и модель</span>
            {clearable && value && (
              <button
                type="button"
                disabled={disabled}
                title={emptyLabel ? `Сбросить: ${emptyLabel}` : 'Сбросить по умолчанию'}
                onClick={() => onChange(null)}
                className="shrink-0 whitespace-nowrap cursor-pointer text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:pointer-events-none disabled:opacity-50"
              >
                Сбросить
              </button>
            )}
          </div>
          <div className="aif-model-picker">
            <ProviderModelPicker
              className="max-w-full"
              align="start"
              disabled={disabled}
              value={value ? {
                providerId: value.providerId,
                model: value.model,
                reasoningLevel: value.reasoningLevel as PickerValue['reasoningLevel'],
                ...(value.serviceTier ? { serviceTier: value.serviceTier as PickerValue['serviceTier'] } : {}),
              } : pickerSeed}
              routing={pickerRouting(environmentId, hostId)}
              onChange={pick => onChange({
                providerId: pick.providerId,
                model: pick.model,
                reasoningLevel: pick.reasoningLevel ?? null,
                serviceTier: pick.serviceTier ?? null,
              })}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function ResearchControls({ value, thread = false, disabled = false, change }: {
  value: Research; environmentId?: string | null; hostId?: string | null; thread?: boolean; disabled?: boolean; change: (patch: Partial<Research>) => void;
}) {
  const [help, setHelp] = useState(false);
  const exploreId = useId();
  const grillingId = useId();
  return <div className="mt-1.5 flex min-w-0 flex-col divide-y divide-border/70 border-t border-border/70 pt-1">
    <div className="flex min-h-8 min-w-0 items-center justify-between gap-3 py-1">
      <label htmlFor={exploreId} className="cursor-pointer text-xs font-medium text-foreground">
        {thread ? 'Исследование для этого треда' : 'Включить Explore'}
      </label>
      <input
        id={exploreId}
        type="checkbox"
        disabled={disabled}
        className="size-4 shrink-0 cursor-pointer rounded accent-primary disabled:cursor-not-allowed disabled:opacity-50"
        checked={value.explore}
        onChange={e => change({ explore: e.target.checked })}
      />
    </div>
    {value.explore && <>
      <div className="flex min-w-0 flex-col py-1">
        <div className="flex min-h-7 min-w-0 items-center justify-between gap-3">
          <span className="inline-flex min-w-0 items-center gap-1">
            <label htmlFor={grillingId} className="cursor-pointer text-xs font-medium text-foreground">
              Прожарка (Grilling)
            </label>
            <button
              type="button"
              aria-label="Что такое Grilling?"
              aria-expanded={help}
              onClick={() => setHelp(v => !v)}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <InfoIcon />
            </button>
          </span>
          <input
            id={grillingId}
            type="checkbox"
            disabled={disabled}
            className="size-4 shrink-0 cursor-pointer rounded accent-primary disabled:cursor-not-allowed disabled:opacity-50"
            checked={value.grilling}
            onChange={e => change({ grilling: e.target.checked })}
          />
        </div>
        {help && (
          <p className="m-0 mt-1 rounded-md bg-muted/60 px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground">
            Исследователь задаёт уточняющие вопросы, разбирает спорные решения и фиксирует ответы для планировщика.
          </p>
        )}
      </div>
    </>}
  </div>;
}

function HandoffSettings({
  threadId,
  target,
  environmentId,
  hostId = null,
  activeMode = 'handoff',
  showHints = false,
}: {
  threadId?: string;
  target?: SettingsTarget;
  environmentId: string | null;
  hostId?: string | null;
  activeMode?: WorkflowMode;
  showHints?: boolean;
}) {
  const [scope, setScope] = useState<Scope>('project');
  const scopeKey = JSON.stringify(resolveSettingsInput(threadId, target));
  return <HandoffSettingsForm key={`${scope}:${scopeKey}`} {...{ threadId, target, environmentId, hostId, scope, activeMode, showHints }} setScope={setScope} />;
}

function HandoffSettingsForm({
  threadId,
  target,
  environmentId,
  hostId = null,
  scope,
  setScope,
  activeMode = 'handoff',
  showHints = false,
}: {
  threadId?: string;
  target?: SettingsTarget;
  environmentId: string | null;
  hostId?: string | null;
  scope: Scope;
  setScope: (scope: Scope) => void;
  activeMode?: WorkflowMode;
  showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const lock = useActionLock();
  const scopeInput = resolveSettingsInput(threadId, target);
  const hasThread = Boolean(scopeInput.threadId);
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffSettings',
    input: cleanRpcObject({ ...scopeInput, scope }),
  });
  const [patch, setPatch] = useState<HandoffProfile>({});
  const formId = useId();
  const [error, setError] = useState('');
  const [editRole, setEditRole] = useState<HandoffRoleKey | null>(null);
  const [cycleExpanded, setCycleExpanded] = useState(false);
  const [stagesOpen, setStagesOpen] = useState({ explore: false, improve: false, fix: false, checks: false, git: false });
  const data = query.data;
  const gitInherited = data?.gitInherited ?? true;
  const [gitCustom, setGitCustom] = useState(!gitInherited);
  useEffect(() => {
    setGitCustom(!gitInherited);
  }, [gitInherited]);

  const showCycleBody = activeMode === 'handoff' || cycleExpanded;
  const scopeSelect = showCycleBody ? (
    <select
      aria-label="Уровень настроек"
      className="h-7 min-w-0 max-w-full cursor-pointer rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      value={scope}
      disabled={lock.busy}
      onChange={e => setScope(e.target.value as Scope)}
    >
      <option value="global">Общие</option>
      <option value="project">Проект</option>
      {hasThread && <option value="task">Текущий Run</option>}
    </select>
  ) : undefined;

  if (!data) {
    const loadingBody = query.error
      ? <Callout tone="error" role="alert">{query.error.message}</Callout>
      : <p role="status" className="m-0 text-xs text-muted-foreground">Загрузка настроек…</p>;
    return (
      <Section label="Цикл Handoff" title="Цикл Handoff" aside={scopeSelect}>
        {activeMode !== 'handoff' ? (
          <DisclosureRow
            title="Параметры цикла"
            summary={query.error ? 'Не загружено' : 'Загрузка…'}
            hint="Настройки автоматического цикла Handoff"
            showHint={showHints}
            open={cycleExpanded}
            onToggle={() => setCycleExpanded(v => !v)}
          >
            {loadingBody}
          </DisclosureRow>
        ) : loadingBody}
      </Section>
    );
  }

  const s: HandoffSettings = { ...data.effective, ...patch };
  const permissions = data.permissions;
  const roleDisabled = lock.busy || !permissions.canEditRoles;
  const planModeDisabled = lock.busy || !permissions.canEditPlanMode;
  const cycleDisabled = lock.busy || !permissions.canEditCycle;

  const canEditKey = (key: keyof HandoffSettings): boolean => {
    if (HANDOFF_ROLE_KEY_SET.has(key)) return permissions.canEditRoles;
    if (key === 'planMode') return permissions.canEditPlanMode;
    return permissions.canEditCycle;
  };

  const change = <K extends keyof HandoffSettings>(key: K, value: HandoffSettings[K]) =>
    setPatch(current => ({ ...current, [key]: value }));
  const clear = (keys: readonly (keyof HandoffSettings)[]) => {
    setPatch(current => Object.fromEntries(Object.entries(current).filter(([key]) => !keys.includes(key as keyof HandoffSettings))));
  };
  const dirtyKeys = HANDOFF_CYCLE_KEYS.filter(
    key => key in patch && JSON.stringify(patch[key]) !== JSON.stringify(data.effective[key]),
  );
  const canSaveDirty = dirtyKeys.length > 0 && dirtyKeys.every(canEditKey);

  async function save(keys: readonly (keyof HandoffSettings)[]) {
    if (!keys.length) return;
    await lock.runLocked('save-handoff-settings', async () => {
      setError('');
      try {
        const nextPatch = profileSchema.parse(Object.fromEntries(keys.map(key => [key, patch[key]])));
        await rpc.call('setHandoffSettings', cleanRpcObject({
          ...scopeInput,
          scope,
          patch: nextPatch,
        }));
        await query.refetch();
        clear(keys);
        toast.success('Настройки Handoff сохранены.');
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });
  }

  async function switchGitToProject() {
    setGitCustom(false);
    clear(GIT_SETTING_KEYS);
    if (!gitInherited) {
      await lock.runLocked('inherit-handoff-git', async () => {
        setError('');
        try {
          await rpc.call('setHandoffSettings', cleanRpcObject({
            ...scopeInput,
            scope,
            patch: {},
            inheritKeys: [...GIT_SETTING_KEYS],
          }));
          await query.refetch();
        } catch (e) {
          setGitCustom(!gitInherited);
          setError(e instanceof Error ? e.message : String(e));
        }
      });
    }
  }

  const toggleStage = (stage: keyof typeof stagesOpen) => {
    setStagesOpen(prev => ({ ...prev, [stage]: !prev[stage] }));
  };

  const modelRow = (role: HandoffRoleKey, customLabel?: string, opts?: { emptyLabel?: string; clearable?: boolean }) => (
    <StageModelRow
      label={customLabel ?? roleNames[role]}
      value={s[role]}
      providerDisplay={data.providerDisplay}
      emptyLabel={opts?.emptyLabel}
      clearable={opts?.clearable ?? true}
      hint={roleHelp[role]}
      showHints={showHints}
      open={editRole === role}
      disabled={roleDisabled}
      environmentId={environmentId}
      hostId={hostId}
      onToggle={() => setEditRole(prev => (prev === role ? null : role))}
      onChange={next => {
        setError('');
        change(role, next);
      }}
    />
  );

  const stepperRow = (
    key: 'maxReviewIterations' | 'verifyMaxFixAttempts' | 'fixEscalateAfter' | 'autoReworkMaxRounds',
    label: string,
    min = 1,
    max = 50,
  ) => (
    <SettingGuideRow label={label} guide={HANDOFF_SETTING_GUIDES[key]}>
      <NumberStepper label={label} value={s[key]} min={min} max={max} onChange={v => change(key, v)} disabled={cycleDisabled} />
    </SettingGuideRow>
  );

  const l2VerifyUnreachable = Boolean(s.fixerStrongModel) && s.verifyMaxFixAttempts > 0 && s.fixEscalateAfter >= s.verifyMaxFixAttempts;
  const reviewAutoReworks = Math.max(0, s.maxReviewIterations - 1);
  const l2ReviewUnreachable = Boolean(s.fixerStrongModel) && !s.skipReview && reviewAutoReworks > 0 && s.fixEscalateAfter >= reviewAutoReworks;
  const l2ThresholdWarning = l2VerifyUnreachable || l2ReviewUnreachable
    ? (() => {
        const parts: string[] = [];
        if (l2VerifyUnreachable) parts.push(`Verify (всего ${s.verifyMaxFixAttempts} попыт.)`);
        if (l2ReviewUnreachable) parts.push(`Review (до ${reviewAutoReworks} автодоработок при ${s.maxReviewIterations} кругах)`);
        const suggested = Math.max(1, Math.min(
          s.verifyMaxFixAttempts > 1 ? s.verifyMaxFixAttempts - 1 : 1,
          reviewAutoReworks > 1 ? reviewAutoReworks - 1 : 1,
        ));
        return `Фиксер L2 не успеет включиться в основном цикле на ${parts.join(' и ')}: попытки L1 и L2 не складываются, а делят общий лимит. Снизьте «Попыток L1 до L2» до ${suggested} (или 0 для старта сразу с L2).`;
      })()
    : null;

  const planModeLabel = s.planMode === 'fast' ? 'Lite' : 'Full';
  const controlLabel = s.autoMode ? 'Авто' : 'По шагам';
  const gitModeInherited = !gitCustom;
  const gitSourceLabel = scope === 'global' ? 'По умолчанию' : 'Из проекта';
  const gitSourceDetail = scope === 'global'
    ? 'значения по умолчанию'
    : scope === 'task'
      ? 'наследуется от проекта'
      : 'из проекта / .ai-factory/config.yaml';
  const gitSummary = gitModeInherited
    ? (s.git ? `${gitSourceLabel} · ${s.baseBranch}` : `${gitSourceLabel} · выкл`)
    : (s.git ? `Свои · ${s.baseBranch}` : 'Свои · выкл');

  const cycleFormContent = (
    <form
      aria-label="Цикл Handoff"
      onSubmit={event => {
        event.preventDefault();
        if (canSaveDirty) void save(dirtyKeys);
      }}
      className="flex min-w-0 flex-col gap-3"
    >
      {permissions.lockReason && (
        <Callout tone="info" role="status">{permissions.lockReason}</Callout>
      )}
      <div className="min-w-0 divide-y divide-border">
        <SettingGuideRow
          label="Уровень"
          guide={HANDOFF_SETTING_GUIDES.planMode}
          className="first:pt-0"
          footer={showHints ? <span className="mt-1 block text-[11px] leading-snug text-primary/80">Lite — быстрый план без веток, Full — полный цикл</span> : undefined}
        >
          <SegmentedControl
            compact
            translate="no"
            value={s.planMode}
            options={[{ value: 'fast', label: 'Lite' }, { value: 'full', label: 'Full' }]}
            onChange={v => change('planMode', v)}
            ariaLabel="Уровень плана"
            disabled={planModeDisabled}
          />
        </SettingGuideRow>

        <SettingGuideRow
          label="Управление"
          guide={HANDOFF_SETTING_GUIDES.autoMode}
          footer={showHints ? <span className="mt-1 block text-[11px] leading-snug text-primary/80">Авто — ведёт цикл сам, По шагам — ждёт подтверждения</span> : undefined}
        >
          <SegmentedControl
            compact
            value={s.autoMode ? 'auto' : 'manual'}
            options={[{ value: 'auto', label: 'Авто' }, { value: 'manual', label: 'По шагам' }]}
            onChange={v => change('autoMode', v === 'auto')}
            ariaLabel="Управление"
            disabled={cycleDisabled}
          />
        </SettingGuideRow>

        <DisclosureRow
          title="Explore"
          summary={s.explore ? (s.grilling ? 'Вкл · Прожарка' : 'Вкл') : 'Выкл'}
          summaryAccent={s.explore}
          hint="Изучает код и уточняет требования до плана"
          showHint={showHints}
          open={stagesOpen.explore}
          onToggle={() => toggleStage('explore')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            <FlagToggleRow
              id={formId + 'explore'}
              label="Включить этап исследования"
              guide={HANDOFF_SETTING_GUIDES.explore}
              checked={s.explore}
              disabled={cycleDisabled}
              onChange={v => change('explore', v)}
            />
            {s.explore && (
              <FlagToggleRow
                id={formId + 'grilling'}
                label="Прожарка требований (Grilling)"
                description="Исследователь задаёт уточняющие вопросы до составления плана"
                guide={HANDOFF_SETTING_GUIDES.grilling}
                checked={s.grilling}
                disabled={cycleDisabled}
                onChange={v => change('grilling', v)}
              />
            )}
            <p className="m-0 py-2 text-xs text-muted-foreground">
              Исследование (Explore) и прожарка (Grilling) выполняются прямо в текущем чате на выбранной в нём модели.
            </p>
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Improve"
          summary={s.runPlanImprove ? 'Вкл' : 'Выкл'}
          summaryAccent={s.runPlanImprove}
          hint="Планирование, Improve и флаги составления плана"
          showHint={showHints}
          open={stagesOpen.improve}
          onToggle={() => toggleStage('improve')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            {modelRow('planner', undefined, { emptyLabel: 'Агент этого чата', clearable: true })}
            <FlagToggleRow
              id={formId + 'runPlanImprove'}
              label="Включить Improve"
              description="После планирования агент ищет пробелы и усиливает план"
              guide={HANDOFF_SETTING_GUIDES.runPlanImprove}
              checked={s.runPlanImprove}
              disabled={cycleDisabled}
              onChange={v => change('runPlanImprove', v)}
            />
            {modelRow('improveModel', undefined, { emptyLabel: 'Как Планировщик', clearable: true })}
            <FlagToggleRow
              id={formId + 'useSubagents'}
              label="Субагенты на этапах цикла"
              description="Включает нативных субагентов на планировании, реализации и параллельном ревью + аудите безопасности; отключает отдельные стадии Improve, Post-Verify и авто-фикс Verify."
              guide={HANDOFF_SETTING_GUIDES.useSubagents}
              checked={s.useSubagents}
              disabled={cycleDisabled}
              onChange={v => change('useSubagents', v)}
            />
            <FlagToggleRow
              id={formId + 'planTests'}
              label="Включать тесты в план"
              guide={HANDOFF_SETTING_GUIDES.planTests}
              checked={s.planTests}
              disabled={cycleDisabled}
              onChange={v => change('planTests', v)}
            />
            <FlagToggleRow
              id={formId + 'planDocs'}
              label="Включать документацию в план"
              guide={HANDOFF_SETTING_GUIDES.planDocs}
              checked={s.planDocs}
              disabled={cycleDisabled}
              onChange={v => change('planDocs', v)}
            />
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Исправления"
          summary={s.verifyMaxFixAttempts === 0
            ? 'Без авто-фикса'
            : s.fixerStrongModel
              ? `до ${s.verifyMaxFixAttempts} · L1→L2 (${s.fixEscalateAfter})`
              : `до ${s.verifyMaxFixAttempts} · L1`}
          hint="Модель кодера и лестница автоисправлений (L1 → L2)"
          showHint={showHints}
          open={stagesOpen.fix}
          onToggle={() => toggleStage('fix')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            {modelRow('coder', undefined, { emptyLabel: 'Агент этого чата', clearable: true })}
            <SettingGuideRow
              label="Повторные проверки Verify"
              guide={HANDOFF_SETTING_GUIDES.verifyStrategy}
              stacked
            >
              <SegmentedControl
                compact
                ariaLabel="Повторные проверки Verify"
                className="flex flex-wrap"
                disabled={cycleDisabled}
                value={s.verifyStrategy}
                options={[
                  { value: 'full', label: 'Всегда полная' },
                  { value: 'closure_after_second', label: 'Две полные → остаток' },
                ]}
                onChange={v => change('verifyStrategy', v)}
              />
            </SettingGuideRow>
            {stepperRow('verifyMaxFixAttempts', 'Повторы исправлений Verify', 0, 10)}
            {stepperRow('fixEscalateAfter', 'Попыток L1 до L2', 0, 10)}
            <div className="flex flex-col gap-2 py-2">
              <p className="m-0 text-xs text-muted-foreground">
                {s.verifyMaxFixAttempts === 0
                  ? 'Авто-фикс на Verify отключён (сразу пауза). Лестница L1 → L2 применяется при доработках Review.'
                  : s.fixEscalateAfter === 0
                    ? `Все ${s.verifyMaxFixAttempts} авто-исправлений Verify идут сразу на Фиксер L2 (если выбран).`
                    : s.fixEscalateAfter >= s.verifyMaxFixAttempts
                      ? `Все ${s.verifyMaxFixAttempts} авто-исправлений Verify идут на Фиксер L1; в Review эскалация на L2 после ${s.fixEscalateAfter}-го раунда.`
                      : `Попытки 1–${s.fixEscalateAfter} → Фиксер L1, попытки ${s.fixEscalateAfter + 1}–${s.verifyMaxFixAttempts} → Фиксер L2.`}
              </p>
              {l2ThresholdWarning && (
                <p role="note" className="m-0 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:text-amber-300">
                  {l2ThresholdWarning}
                </p>
              )}
            </div>
            {modelRow('fixerModel', undefined, { emptyLabel: 'Как Кодер', clearable: true })}
            {modelRow('fixerStrongModel', undefined, { emptyLabel: 'Не задан (использует L1 / Кодер)', clearable: true })}
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Проверки"
          summary={`${s.runPostVerify ? 'Verify' : 'Без Verify'} · ${s.skipReview ? 'без Review' : `Review ×${s.maxReviewIterations}${s.runSecurityAudit ? '' : ' · без Sec'}`} · ${data.inheritedVerify}`}
          hint="Пост-верификация, круги Review и аудит безопасности"
          showHint={showHints}
          open={stagesOpen.checks}
          onToggle={() => toggleStage('checks')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            <FlagToggleRow
              id={formId + 'runPostVerify'}
              label="Пост-верификация (/aif-verify)"
              description="Проверяет реализацию против критериев плана после кода/ревью"
              guide={HANDOFF_SETTING_GUIDES.runPostVerify}
              checked={s.runPostVerify}
              disabled={cycleDisabled}
              onChange={v => change('runPostVerify', v)}
            />
            {modelRow('verifier', undefined, { emptyLabel: 'Как Кодер', clearable: true })}
            <FlagToggleRow
              id={formId + 'skipReview'}
              label="Пропускать ревью кода"
              description="Пропустить этап code review и аудит безопасности"
              guide={HANDOFF_SETTING_GUIDES.skipReview}
              checked={s.skipReview}
              disabled={cycleDisabled}
              onChange={v => change('skipReview', v)}
            />
            {!s.skipReview && (
              <>
                {stepperRow('maxReviewIterations', 'Круги Review', 1, 50)}
                <SettingGuideRow
                  label="Режим повторного ревью"
                  guide={HANDOFF_SETTING_GUIDES.reviewStrategy}
                  stacked
                  footer={
                    <p className="m-0 pt-1.5 text-xs text-muted-foreground">
                      {s.reviewStrategy === 'closure_first'
                        ? 'Повторные круги проверяют закрытие прошлых замечаний и останавливаются, если появились новые.'
                        : s.reviewStrategy === 'search_then_close'
                          ? `Круги 1–${Math.max(1, s.maxReviewIterations - 1)} ищут ошибки и чинят их, а последний круг (${s.maxReviewIterations}) проверяет только закрытие найденного и ведёт к «Готово».`
                          : 'На каждом круге проверяющий заново анализирует весь код до исчерпания лимита кругов.'}
                    </p>
                  }
                >
                  <SegmentedControl
                    compact
                    ariaLabel="Режим повторного ревью"
                    className="flex flex-wrap"
                    disabled={cycleDisabled}
                    value={s.reviewStrategy}
                    options={[
                      { value: 'closure_first', label: 'Сначала закрытие' },
                      { value: 'search_then_close', label: 'Поиск → закрытие' },
                      { value: 'full_re_review', label: 'Полный пересмотр' },
                    ]}
                    onChange={v => change('reviewStrategy', v)}
                  />
                </SettingGuideRow>
                {modelRow('reviewer', undefined, { emptyLabel: 'Как Кодер', clearable: true })}
                <FlagToggleRow
                  id={formId + 'runSecurityAudit'}
                  label="Аудит безопасности (/aif-security-checklist)"
                  description="Запускать второй проход ревью по чеклисту безопасности"
                  guide={HANDOFF_SETTING_GUIDES.runSecurityAudit}
                  checked={s.runSecurityAudit}
                  disabled={cycleDisabled}
                  onChange={v => change('runSecurityAudit', v)}
                />
                {s.runSecurityAudit && modelRow('securityModel', undefined, { emptyLabel: 'Как Проверяющий (Review)', clearable: true })}
                <SettingGuideRow
                  label="Автодоработка при ручном ревью"
                  htmlFor={formId + 'autoReworkDelayMinutes'}
                  guide={HANDOFF_SETTING_GUIDES.autoReworkDelayMinutes}
                >
                  <select
                    id={formId + 'autoReworkDelayMinutes'}
                    aria-label="Автодоработка при ручном ревью"
                    disabled={cycleDisabled}
                    value={String(s.autoReworkDelayMinutes)}
                    onChange={e => change('autoReworkDelayMinutes', Number(e.target.value))}
                    className="h-8 min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  >
                    <option value="0">Выкл (ждать решения)</option>
                    <option value="3">Через 3 мин</option>
                    <option value="5">Через 5 мин</option>
                    <option value="10">Через 10 мин</option>
                    <option value="15">Через 15 мин</option>
                  </select>
                </SettingGuideRow>
                {s.autoReworkDelayMinutes > 0 && (
                  <>
                    {stepperRow('autoReworkMaxRounds', 'Макс. авто-доработок после лимита', 1, 3)}
                    <p className="m-0 py-1.5 text-xs text-muted-foreground">
                      Если после {s.maxReviewIterations} кругов ревью останутся блокеры и вы не ответите за {s.autoReworkDelayMinutes} мин, Handoff автоматически отправит задачу на доработку (на Фиксере L2, если задан).
                    </p>
                  </>
                )}
              </>
            )}
            <p className="m-0 py-2 text-xs text-muted-foreground">
              Режим Verify наследуется из проекта · {data.inheritedVerify}
            </p>
          </div>
        </DisclosureRow>

        <DisclosureRow
          title="Git"
          summary={gitSummary}
          hint="Ветка и правила коммитов (по умолчанию из config.yaml)"
          showHint={showHints}
          open={stagesOpen.git}
          onToggle={() => toggleStage('git')}
        >
          <div className="flex min-w-0 flex-col divide-y divide-border">
            <SettingGuideRow label="Параметры Git" guide={HANDOFF_SETTING_GUIDES.gitMode}>
              <SegmentedControl
                compact
                value={gitCustom ? 'custom' : 'project'}
                options={[{ value: 'project', label: gitSourceLabel }, { value: 'custom', label: 'Свои' }]}
                onChange={v => {
                  if (v === 'custom') setGitCustom(true);
                  else void switchGitToProject();
                }}
                ariaLabel="Источник настроек Git"
                disabled={cycleDisabled}
              />
            </SettingGuideRow>
            {gitModeInherited ? (
              <p className="m-0 py-2 text-xs text-muted-foreground">
                {s.git
                  ? `Базовая ветка ${s.baseBranch} · ${s.createBranches ? 'отдельная ветка задачи' : 'текущая ветка'} · ${s.commitMode === 'commit_and_push' ? 'коммит и push' : s.commitMode === 'commit' ? 'автокоммит' : 'без автокоммита'} (${gitSourceDetail})`
                  : `Git отключён (${gitSourceDetail})`}
              </p>
            ) : (
              <>
                <FlagToggleRow
                  id={formId + 'git'}
                  label="Включить Git"
                  description="Использовать Git для веток и сравнения изменений"
                  checked={s.git}
                  disabled={cycleDisabled}
                  onChange={v => change('git', v)}
                />
                {s.git && (
                  <>
                    <label className={handoffSettingRow}>
                      <span>Базовая ветка</span>
                      <Input
                        className="h-8 w-32 max-w-full"
                        required
                        disabled={cycleDisabled}
                        value={s.baseBranch}
                        onChange={e => change('baseBranch', e.target.value)}
                      />
                    </label>
                    <FlagToggleRow
                      id={formId + 'createBranches'}
                      label="Создавать ветку для задачи"
                      description="Создавать отдельную ветку в режиме Full"
                      checked={s.createBranches}
                      disabled={cycleDisabled}
                      onChange={v => change('createBranches', v)}
                    />
                    <label className={handoffSettingRow}>
                      <span>Префикс ветки</span>
                      <Input
                        className="h-8 w-32 max-w-full"
                        disabled={cycleDisabled}
                        value={s.branchPrefix}
                        onChange={e => change('branchPrefix', e.target.value)}
                      />
                    </label>
                    <label className={handoffSettingRow}>
                      <span>Коммит при завершении</span>
                      <select
                        aria-label="Коммит при завершении"
                        disabled={cycleDisabled}
                        value={s.commitMode}
                        onChange={e => change('commitMode', e.target.value as HandoffSettings['commitMode'])}
                        className="h-8 min-w-0 max-w-full cursor-pointer rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="none">Вручную</option>
                        <option value="commit">Коммит</option>
                        <option value="commit_and_push">Коммит и push</option>
                      </select>
                    </label>
                  </>
                )}
              </>
            )}
          </div>
        </DisclosureRow>
      </div>

      {dirtyKeys.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="submit" disabled={!canSaveDirty || lock.busy}>{lock.busy ? 'Сохраняю…' : 'Сохранить'}</Button>
          <Button
            size="sm"
            type="button"
            variant="outline"
            disabled={lock.busy}
            onClick={() => {
              setPatch({});
              setGitCustom(!gitInherited);
              setError('');
            }}
          >
            Отменить
          </Button>
        </div>
      )}

      {data.issues.map(issue => <Callout role="status" key={issue}>{issue}</Callout>)}
      {error && <Callout role="alert" tone="error">{error}</Callout>}
    </form>
  );

  return (
    <Section label="Цикл Handoff" title="Цикл Handoff" aside={scopeSelect}>
      {activeMode !== 'handoff' ? (
        <DisclosureRow
          title="Параметры цикла"
          summary={`${planModeLabel} · ${controlLabel} · ${s.git ? s.baseBranch : 'без Git'}`}
          hint="Настройки автоматического цикла Handoff"
          showHint={showHints}
          open={cycleExpanded}
          onToggle={() => setCycleExpanded(v => !v)}
        >
          {cycleFormContent}
        </DisclosureRow>
      ) : cycleFormContent}
    </Section>
  );
}

const AIF_LANG_OPTIONS = [
  { value: 'ru', label: 'Русский (ru)' },
  { value: 'en', label: 'English (en)' },
  { value: 'uk', label: 'Українська (uk)' },
  { value: 'de', label: 'Deutsch (de)' },
  { value: 'fr', label: 'Français (fr)' },
  { value: 'es', label: 'Español (es)' },
  { value: 'zh', label: '中文 (zh)' },
  { value: 'ja', label: '日本語 (ja)' },
  { value: 'ko', label: '한국어 (ko)' },
  { value: 'pt', label: 'Português (pt)' },
  { value: 'it', label: 'Italiano (it)' },
];

function AifProjectConfigSection({
  threadId,
  target,
  showHints = false,
}: {
  threadId?: string;
  target?: SettingsTarget;
  showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const formId = useId();
  const scopeInput = resolveSettingsInput(threadId, target);
  const queryInput = cleanRpcObject(scopeInput);
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'aifProjectConfig',
    input: queryInput,
    enabled: !!(queryInput.threadId || queryInput.projectId),
  });
  const [written, setWritten] = useState<AifProjectConfigView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [openGroups, setOpenGroups] = useState<{ workflow: boolean; language: boolean; git: boolean }>({
    workflow: false,
    language: false,
    git: false,
  });
  const [baseBranchDraft, setBaseBranchDraft] = useState<string | null>(null);
  const [branchPrefixDraft, setBranchPrefixDraft] = useState<string | null>(null);

  useEffect(() => {
    setWritten(null);
    setBaseBranchDraft(null);
    setBranchPrefixDraft(null);
  }, [query.data]);

  const data = written ?? query.data ?? null;
  if (!data || (!data.configured && !data.exists)) return null;

  const disabled = saving || data.activeHandoffLock || Boolean(data.error);
  const wf = data.config.workflow;
  const lang = data.config.language;
  const git = data.config.git;

  async function applyPatch(patch: AifProjectConfigPatch) {
    setSaving(true);
    setError('');
    try {
      const updated = await rpc.call('setAifProjectConfig', cleanRpcObject({ ...queryInput, patch }));
      setWritten(updated);
      setBaseBranchDraft(null);
      setBranchPrefixDraft(null);
      toast.success('Сохранено в .ai-factory/config.yaml.');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  const gitStatusBadge = data.activeHandoffLock
    ? 'Заблокировано на время Handoff'
    : !data.exists
      ? 'Будет создан при изменении'
      : data.gitIgnored
        ? 'в .gitignore'
        : data.trackedInGit === true
          ? 'отслеживается Git'
          : data.trackedInGit === false
            ? 'не отслеживается Git'
            : 'без Git';

  const workflowSummary = `plan: ${wf.plan_mode} · fix: ${wf.fix_mode} · verify: ${wf.verify_mode}`;
  const languageSummary = `ui: ${lang.ui} · artifacts: ${lang.artifacts} · terms: ${lang.technical_terms}`;
  const gitSummary = git.enabled
    ? `${git.base_branch} · ${git.create_branches ? 'ветки вкл' : 'текущая ветка'}${git.skip_push_after_commit ? ' · без push' : ''}`
    : 'отключён';

  const selectClass = 'h-8 min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-xs text-foreground';
  const langOptions = (current: string) => (
    AIF_LANG_OPTIONS.some(o => o.value === current)
      ? AIF_LANG_OPTIONS
      : [{ value: current, label: current }, ...AIF_LANG_OPTIONS]
  );

  return (
    <Section
      label="Настройки AI Factory (config.yaml)"
      title="Настройки AI Factory"
      aside={<span className="text-[11px] text-muted-foreground">{gitStatusBadge}</span>}
    >
      <div className="flex min-w-0 flex-col gap-2">
        {showHints && (
          <p className="m-0 text-xs text-muted-foreground">
            Прямое редактирование `.ai-factory/config.yaml` с сохранением комментариев (влияет на ручной режим и Handoff).
          </p>
        )}
        {data.activeHandoffLock && (
          <Callout tone="info" role="status">
            Пока идёт цикл Handoff, правка `.ai-factory/config.yaml` заблокирована, чтобы не создавать незакоммиченные изменения.
          </Callout>
        )}
        {data.error && <Callout tone="error" role="alert">{data.error}</Callout>}
        {error && <Callout tone="error" role="alert">{error}</Callout>}

        <div className="min-w-0 divide-y divide-border">
          <DisclosureRow
            title="Автодействия и режимы"
            summary={workflowSummary}
            hint="Поведение команд /aif-plan, /aif-explore, /aif-fix, /aif-improve и /aif-verify в ручном режиме"
            showHint={showHints}
            open={openGroups.workflow}
            onToggle={() => setOpenGroups(prev => ({ ...prev, workflow: !prev.workflow }))}
          >
            <div className="flex min-w-0 flex-col divide-y divide-border">
              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Режим /aif-plan</span>
                <select
                  aria-label="Режим /aif-plan"
                  disabled={disabled}
                  value={wf.plan_mode}
                  onChange={e => void applyPatch({ workflow: { plan_mode: e.target.value as typeof wf.plan_mode } })}
                  className={selectClass}
                >
                  <option value="ask">Спрашивать (ask)</option>
                  <option value="fast">Быстрый (fast)</option>
                  <option value="full">Полный (full)</option>
                  <option value="ultra">Ultra-бандл (ultra)</option>
                </select>
              </label>

              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Режим /aif-explore</span>
                <select
                  aria-label="Режим /aif-explore"
                  disabled={disabled}
                  value={wf.explore_mode}
                  onChange={e => void applyPatch({ workflow: { explore_mode: e.target.value as typeof wf.explore_mode } })}
                  className={selectClass}
                >
                  <option value="regular">Обычный (regular)</option>
                  <option value="ultra">Авто-бандл без вопроса (ultra)</option>
                </select>
              </label>

              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Режим /aif-fix</span>
                <select
                  aria-label="Режим /aif-fix"
                  disabled={disabled}
                  value={wf.fix_mode}
                  onChange={e => void applyPatch({ workflow: { fix_mode: e.target.value as typeof wf.fix_mode } })}
                  className={selectClass}
                >
                  <option value="ask">Спрашивать (ask)</option>
                  <option value="now">Чинить сразу (now)</option>
                  <option value="plan">Сначала fix-план (plan)</option>
                </select>
              </label>

              <FlagToggleRow
                id={formId + 'fix_patch'}
                label="Автопатч после /aif-fix"
                description="Сохранять обучающий патч в .ai-factory/patches/ после исправления"
                checked={wf.fix_patch}
                disabled={disabled}
                onChange={v => void applyPatch({ workflow: { fix_patch: v } })}
              />

              <FlagToggleRow
                id={formId + 'improve_check'}
                label="Валидация +check в /aif-improve"
                description="Запускать дополнительную проверку плана по умолчанию"
                checked={wf.improve_check}
                disabled={disabled}
                onChange={v => void applyPatch({ workflow: { improve_check: v } })}
              />

              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Строгость /aif-verify</span>
                <select
                  aria-label="Строгость /aif-verify"
                  disabled={disabled}
                  value={wf.verify_mode}
                  onChange={e => void applyPatch({ workflow: { verify_mode: e.target.value as typeof wf.verify_mode } })}
                  className={selectClass}
                >
                  <option value="normal">Стандартная (normal)</option>
                  <option value="strict">Строгая (strict)</option>
                  <option value="lenient">Мягкая (lenient)</option>
                </select>
              </label>

              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Структура коммитов плана</span>
                <select
                  aria-label="Структура коммитов плана"
                  disabled={disabled}
                  value={wf.plan_structure}
                  onChange={e => void applyPatch({ workflow: { plan_structure: e.target.value as typeof wf.plan_structure } })}
                  className={selectClass}
                >
                  <option value="classic">Секция Commit Plan (classic)</option>
                  <option value="task-based">Задачи коммита (task-based)</option>
                </select>
              </label>

              <label className={handoffSettingRow}>
                <span className="min-w-0">
                  <span className="block font-medium leading-snug">Формат имён планов</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                    Для /aif-plan в обычном режиме; в автоматическом цикле Handoff всегда используется slug.
                  </span>
                </span>
                <select
                  aria-label="Формат имён планов"
                  disabled={disabled}
                  value={wf.plan_id_format}
                  onChange={e => void applyPatch({ workflow: { plan_id_format: e.target.value as typeof wf.plan_id_format } })}
                  className={selectClass}
                >
                  <option value="slug">По ветке/теме (slug)</option>
                  <option value="sequential">С номером 0001_… (sequential)</option>
                </select>
              </label>

              <FlagToggleRow
                id={formId + 'analyze_updates_architecture'}
                label="Обновлять ARCHITECTURE.md из /aif"
                description="Разрешить /aif и /aif-analyze автоматически обновлять ARCHITECTURE.md"
                checked={wf.analyze_updates_architecture}
                disabled={disabled}
                onChange={v => void applyPatch({ workflow: { analyze_updates_architecture: v } })}
              />

              <FlagToggleRow
                id={formId + 'architecture_updates_roadmap'}
                label="Обновлять ROADMAP.md из /aif-architecture"
                description="Разрешить /aif-architecture автоматически обновлять ROADMAP.md"
                checked={wf.architecture_updates_roadmap}
                disabled={disabled}
                onChange={v => void applyPatch({ workflow: { architecture_updates_roadmap: v } })}
              />

              <FlagToggleRow
                id={formId + 'auto_create_dirs'}
                label="Автосоздание папок .ai-factory/*"
                description="Создавать отсутствующие служебные каталоги автоматически"
                checked={wf.auto_create_dirs}
                disabled={disabled}
                onChange={v => void applyPatch({ workflow: { auto_create_dirs: v } })}
              />
            </div>
          </DisclosureRow>

          <DisclosureRow
            title="Языки"
            summary={languageSummary}
            hint="Язык диалога, артефактов (планов/доков) и правило для технических терминов"
            showHint={showHints}
            open={openGroups.language}
            onToggle={() => setOpenGroups(prev => ({ ...prev, language: !prev.language }))}
          >
            <div className="flex min-w-0 flex-col divide-y divide-border">
              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Язык диалога (ui)</span>
                <select
                  aria-label="Язык диалога (ui)"
                  disabled={disabled}
                  value={lang.ui}
                  onChange={e => void applyPatch({ language: { ui: e.target.value } })}
                  className={selectClass}
                >
                  {langOptions(lang.ui).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>

              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Язык артефактов (artifacts)</span>
                <select
                  aria-label="Язык артефактов (artifacts)"
                  disabled={disabled}
                  value={lang.artifacts}
                  onChange={e => void applyPatch({ language: { artifacts: e.target.value } })}
                  className={selectClass}
                >
                  {langOptions(lang.artifacts).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>

              <label className={handoffSettingRow}>
                <span className="font-medium leading-snug">Технические термины</span>
                <select
                  aria-label="Технические термины"
                  disabled={disabled}
                  value={lang.technical_terms}
                  onChange={e => void applyPatch({ language: { technical_terms: e.target.value as typeof lang.technical_terms } })}
                  className={selectClass}
                >
                  <option value="keep">Оставлять на английском (keep)</option>
                  <option value="mixed">Смешанный (mixed)</option>
                  <option value="translate">Переводить (translate)</option>
                </select>
              </label>
            </div>
          </DisclosureRow>

          <DisclosureRow
            title="Git проекта (config.yaml)"
            summary={gitSummary}
            hint="Базовые Git-правила проекта в .ai-factory/config.yaml для ручного АиФ и Handoff"
            showHint={showHints}
            open={openGroups.git}
            onToggle={() => setOpenGroups(prev => ({ ...prev, git: !prev.git }))}
          >
            <div className="flex min-w-0 flex-col divide-y divide-border">
              <FlagToggleRow
                id={formId + 'git_enabled'}
                label="Git-workflow включён"
                description="Использовать ветки, диффы и проверку изменений через Git"
                checked={git.enabled}
                disabled={disabled}
                onChange={v => void applyPatch({ git: { enabled: v } })}
              />

              {git.enabled && (
                <>
                  <label className={handoffSettingRow}>
                    <span className="font-medium leading-snug">Базовая ветка</span>
                    <Input
                      aria-label="Базовая ветка config.yaml"
                      className="h-8 w-32 max-w-full"
                      disabled={disabled}
                      value={baseBranchDraft ?? git.base_branch}
                      onChange={e => setBaseBranchDraft(e.target.value)}
                      onBlur={() => {
                        const next = (baseBranchDraft ?? git.base_branch).trim();
                        if (next && next !== git.base_branch) void applyPatch({ git: { base_branch: next } });
                        else setBaseBranchDraft(null);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          (e.currentTarget as HTMLInputElement).blur();
                        }
                      }}
                    />
                  </label>

                  <FlagToggleRow
                    id={formId + 'git_create_branches'}
                    label="Автосоздание веток для планов"
                    description="Создавать новую feature-ветку при /aif-plan full и ultra"
                    checked={git.create_branches}
                    disabled={disabled}
                    onChange={v => void applyPatch({ git: { create_branches: v } })}
                  />

                  <label className={handoffSettingRow}>
                    <span className="font-medium leading-snug">Префикс веток</span>
                    <Input
                      aria-label="Префикс веток config.yaml"
                      className="h-8 w-32 max-w-full"
                      disabled={disabled}
                      value={branchPrefixDraft ?? git.branch_prefix}
                      onChange={e => setBranchPrefixDraft(e.target.value)}
                      onBlur={() => {
                        const next = (branchPrefixDraft ?? git.branch_prefix).trim();
                        if (next !== git.branch_prefix) void applyPatch({ git: { branch_prefix: next } });
                        else setBranchPrefixDraft(null);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          (e.currentTarget as HTMLInputElement).blur();
                        }
                      }}
                    />
                  </label>

                  <FlagToggleRow
                    id={formId + 'git_skip_push'}
                    label="Не предлагать push после /aif-commit"
                    description="Локальный коммит без вопроса «Push to remote?»"
                    checked={git.skip_push_after_commit}
                    disabled={disabled}
                    onChange={v => void applyPatch({ git: { skip_push_after_commit: v } })}
                  />

                  <FlagToggleRow
                    id={formId + 'git_strict_base'}
                    label="Строгое обновление базовой ветки"
                    description="Требовать успешный git pull --ff-only от origin перед созданием ветки в Handoff"
                    checked={git.strict_base_update}
                    disabled={disabled}
                    onChange={v => void applyPatch({ git: { strict_base_update: v } })}
                  />
                </>
              )}
            </div>
          </DisclosureRow>
        </div>

        {data.trackedInGit === true && (
          <p className="m-0 text-[11px] text-muted-foreground">
            Файл `.ai-factory/config.yaml` отслеживается Git — изменения появятся в `git diff`.
          </p>
        )}
      </div>
    </Section>
  );
}

function useDelegationView(target: string | SettingsTarget, notifyToast = false) {
  const rawInput: SettingsTarget = typeof target === 'string' ? { threadId: target } : target;
  const input = cleanRpcObject(rawInput);
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'delegation', input, enabled: !!(input.threadId || input.projectId) });
  // A write answers with the new view at once; the tagged read replaces it when it lands.
  const [written, setView] = useState<DelegationView | null>(null);
  const [actionError, setError] = useState('');
  const [applied, setApplied] = useState<string | null>(null);
  const appliedRef = useRef<string | null>(null);
  useEffect(() => { setView(null); }, [query.data]);
  useEffect(() => {
    if (!notifyToast) return;
    const next = query.data?.appliedDefaults;
    if (!next || appliedRef.current === next) return;
    appliedRef.current = next;
    setApplied(next);
    toast.success(next);
  }, [notifyToast, query.data?.appliedDefaults]);
  const view = written ?? query.data ?? null;
  const error = actionError || (query.error ? query.error.message : '');
  return { view, setView, error, setError, load: query.refetch, applied };
}

function DelegationSection({ threadId, target, environmentId, hostId = null, busy, showPlanner = false, showHints = false }: {
  threadId?: string; target?: SettingsTarget; environmentId: string | null; hostId?: string | null; busy: boolean; showPlanner?: boolean; showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const scopeInput = resolveSettingsInput(threadId, target);
  const { view, setView, error, setError, applied } = useDelegationView(scopeInput, true);
  const [scoutsOpen, setScoutsOpen] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  if (!view) return <Section label="Исполнители" title="Исполнители">
    {error ? <p className="m-0 text-xs text-muted-foreground">Настройка недоступна: {error}</p> : <div className="h-20 animate-pulse rounded-md bg-muted motion-reduce:animate-none" aria-hidden="true" />}
  </Section>;
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  const save = (role: DelegationRole) => async (choice: DelegationChoice) => {
    setError('');
    try {
      const next = await rpc.call('setDelegation', cleanRpcObject({ ...scopeInput, choice, role }));
      if (mounted.current) setView(next);
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); throw e; }
  };
  const scoutBbCount = [view.research, view.research2, view.research3].filter(c => c.mode === 'bb').length;
  const scoutSummary = scoutBbCount === 0
    ? 'агент этого чата'
    : scoutBbCount === 1
      ? '1 модель'
      : `${scoutBbCount} модели`;
  return <Section label="Исполнители" title="Исполнители">
    {applied && <Callout role="status">{applied}</Callout>}
    {view.foreign && <Callout>phases.implement в .ai-factory.json настроен на агента «{view.foreign}». Панель его не меняет.</Callout>}
    {view.error && <Callout tone="error">{view.error}</Callout>}
    <div className="flex min-w-0 flex-col divide-y divide-border">
      {showPlanner && <PlannerRow target={scopeInput} environmentId={environmentId} hostId={hostId} busy={busy} providerName={providerName} providerDisplay={view.providerDisplay} showHints={showHints} />}
      <ModelChoice role="implement" saved={view.choice} providerName={providerName} providerDisplay={view.providerDisplay} environmentId={environmentId} hostId={hostId} busy={busy} locked={!!view.foreign} showHints={showHints} onSave={save('implement')} />
      <DisclosureRow title="Разведчики" summary={scoutSummary} hint="Модели для веб- и код-разведки (/aif-plan, /aif-scout)" showHint={showHints} open={scoutsOpen} onToggle={() => setScoutsOpen(v => !v)}>
        <div className="flex min-w-0 flex-col divide-y divide-border">
          <ModelChoice role="research" saved={view.research} providerName={providerName} providerDisplay={view.providerDisplay} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('research')} />
          <ModelChoice role="research2" saved={view.research2} providerName={providerName} providerDisplay={view.providerDisplay} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('research2')} />
          <ModelChoice role="research3" saved={view.research3} providerName={providerName} providerDisplay={view.providerDisplay} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('research3')} />
        </div>
      </DisclosureRow>
      <ModelChoice role="verify" saved={view.verify} providerName={providerName} providerDisplay={view.providerDisplay} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('verify')} />
      <ModelChoice role="review" saved={view.review} providerName={providerName} providerDisplay={view.providerDisplay} environmentId={environmentId} hostId={hostId} busy={busy} locked={false} showHints={showHints} onSave={save('review')} />
    </div>
    {error && <Callout tone="error" role="status">{error}</Callout>}
  </Section>;
}

function UnifiedDefaultsSection({ threadId, target, configured, busy, showHints = false }: {
  threadId?: string;
  target?: SettingsTarget;
  configured?: boolean;
  busy: boolean;
  showHints?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const scopeInput: SettingsTarget = target ?? { threadId };
  const { view, setView, error, setError } = useDelegationView(scopeInput);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  if (!view) return null;
  const isConfigured = configured ?? view.configured;
  const changeDefaults = async (action: DefaultsAction) => {
    setError('');
    try {
      const next = await rpc.call('setDelegationDefaults', cleanRpcObject({ ...scopeInput, action }));
      if (mounted.current) setView(next);
      toast.success(
        action === 'from-project'
          ? 'Единый профиль по умолчанию сохранён из этого проекта'
          : action === 'apply'
            ? 'Единый профиль по умолчанию применён к этому проекту'
            : 'Профиль по умолчанию очищен',
      );
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Section label="Профиль по умолчанию" title="Профиль по умолчанию">
      <DefaultsSection view={view} configured={isConfigured} busy={busy} showHints={showHints} onChange={changeDefaults} />
      {error && <Callout tone="error" role="status">{error}</Callout>}
    </Section>
  );
}

type DefaultsAction = 'from-project' | 'apply' | 'clear';

const HANDOFF_TO_DELEGATION_ROLE: Partial<Record<HandoffRoleKey, DelegationRole>> = {
  coder: 'implement',
  verifier: 'verify',
  reviewer: 'review',
};

function selectionMatchesDelegationChoice(selection: HandoffSelection | null, choice: DelegationChoice | undefined): boolean {
  if (!choice) return false;
  if (selection === null) return choice.mode === 'self';
  if (choice.mode !== 'bb') return false;
  return (
    selection.providerId === choice.providerId &&
    selection.model === choice.model &&
    (selection.reasoningLevel ?? null) === (choice.reasoning ?? null) &&
    (selection.serviceTier ?? null) === (choice.tier ?? null)
  );
}

function summarizeHandoffCycleDefaults(profile: HandoffProfile): string[] {
  const items: string[] = [];
  if (profile.planMode !== undefined) items.push(`Уровень: ${profile.planMode === 'fast' ? 'Lite' : 'Full'}`);
  if (profile.autoMode !== undefined) items.push(`Управление: ${profile.autoMode ? 'Авто' : 'По шагам'}`);
  if (profile.explore !== undefined) items.push(`Исследование: ${profile.explore ? 'вкл' : 'выкл'}`);
  if (profile.grilling !== undefined) items.push(`Уточнения: ${profile.grilling ? 'вкл' : 'выкл'}`);
  if (profile.runPlanImprove !== undefined) items.push(`Улучшение плана: ${profile.runPlanImprove ? 'вкл' : 'выкл'}`);
  if (profile.runPostVerify !== undefined) items.push(`Пост-верификация: ${profile.runPostVerify ? 'вкл' : 'выкл'}`);
  if (profile.skipReview !== undefined) items.push(`Ревью: ${profile.skipReview ? 'выкл' : 'вкл'}`);
  if (profile.reviewStrategy !== undefined) {
    items.push(
      `Режим ревью: ${
        profile.reviewStrategy === 'closure_first'
          ? 'сначала закрытие'
          : profile.reviewStrategy === 'search_then_close'
            ? 'поиск → закрытие'
            : 'полный пересмотр'
      }`,
    );
  }
  if (profile.runSecurityAudit !== undefined) items.push(`Аудит безопасности: ${profile.runSecurityAudit ? 'вкл' : 'выкл'}`);
  if (profile.maxReviewIterations !== undefined) items.push(`Ревью до ${profile.maxReviewIterations}`);
  if (profile.verifyStrategy !== undefined) {
    items.push(`Проверки Verify: ${profile.verifyStrategy === 'full' ? 'всегда полная' : 'две полные → остаток'}`);
  }
  if (profile.verifyMaxFixAttempts !== undefined) items.push(`Verify-фиксы до ${profile.verifyMaxFixAttempts}`);
  if (profile.fixEscalateAfter !== undefined) items.push(`L1→L2 после ${profile.fixEscalateAfter}`);
  if (profile.autoReworkDelayMinutes !== undefined) {
    items.push(`Автодоработка: ${profile.autoReworkDelayMinutes > 0 ? `${profile.autoReworkDelayMinutes} мин` : 'выкл'}`);
  }
  if (profile.autoReworkMaxRounds !== undefined) items.push(`Кругов автодоработки: ${profile.autoReworkMaxRounds}`);
  if (profile.useSubagents !== undefined) items.push(`Подагенты: ${profile.useSubagents ? 'вкл' : 'выкл'}`);
  if (profile.planTests !== undefined) items.push(`Тесты в плане: ${profile.planTests ? 'вкл' : 'выкл'}`);
  if (profile.planDocs !== undefined) items.push(`Документация в плане: ${profile.planDocs ? 'вкл' : 'выкл'}`);
  if (profile.git !== undefined) items.push(`Git: ${profile.git ? 'вкл' : 'выкл'}`);
  if (profile.baseBranch !== undefined) items.push(`Ветка: ${profile.baseBranch}`);
  if (profile.branchPrefix !== undefined) items.push(`Префикс: ${profile.branchPrefix}`);
  if (profile.createBranches !== undefined) items.push(`Ветки плана: ${profile.createBranches ? 'вкл' : 'выкл'}`);
  if (profile.commitMode !== undefined) {
    items.push(`Коммиты: ${profile.commitMode === 'none' ? 'выкл' : profile.commitMode === 'commit' ? 'коммит' : 'коммит и push'}`);
  }
  return items;
}

function summarizeAifConfigDefaults(config: AifProjectConfigData): {
  language: string;
  workflow: string;
  git: string;
} {
  const termsLabel =
    config.language.technical_terms === 'keep'
      ? 'оригинал'
      : config.language.technical_terms === 'mixed'
        ? 'смешанно'
        : 'перевод';
  const exploreLabel = config.workflow.explore_mode === 'ultra' ? 'ультра' : 'обычная';
  const planLabel =
    config.workflow.plan_mode === 'ask'
      ? 'спрашивать'
      : config.workflow.plan_mode === 'fast'
        ? 'быстрый'
        : config.workflow.plan_mode === 'ultra'
          ? 'ультра'
          : 'полный';
  const fixLabel =
    config.workflow.fix_mode === 'now'
      ? 'сразу'
      : config.workflow.fix_mode === 'plan'
        ? 'через план'
        : 'спрашивать';
  const verifyLabel =
    config.workflow.verify_mode === 'strict'
      ? 'строгая'
      : config.workflow.verify_mode === 'lenient'
        ? 'мягкая'
        : 'обычная';

  const language = `Язык: UI ${config.language.ui} · артефакты ${config.language.artifacts} · термины: ${termsLabel}`;
  const workflow = [
    `Разведка: ${exploreLabel}`,
    `План: ${planLabel}`,
    `Improve-check: ${config.workflow.improve_check ? 'вкл' : 'выкл'}`,
    `Фикс: ${fixLabel}`,
    `Патчи: ${config.workflow.fix_patch ? 'вкл' : 'выкл'}`,
    `Проверка: ${verifyLabel}`,
    `Структура: ${config.workflow.plan_structure}`,
    `ID: ${config.workflow.plan_id_format}`,
    `Автопапки: ${config.workflow.auto_create_dirs ? 'вкл' : 'выкл'}`,
  ].join(' · ');
  const git = [
    `Git: ${config.git.enabled ? 'вкл' : 'выкл'}`,
    `База: ${config.git.base_branch}`,
    `Ветки: ${config.git.create_branches ? 'вкл' : 'выкл'}`,
    ...(config.git.branch_prefix ? [`Префикс: ${config.git.branch_prefix}`] : []),
    `Без авто-push: ${config.git.skip_push_after_commit ? 'да' : 'нет'}`,
    `Строгая база: ${config.git.strict_base_update ? 'вкл' : 'выкл'}`,
  ].join(' · ');
  return { language, workflow, git };
}

/** Plugin-wide unified default profile (workflow mode, executor models, Handoff cycle, and config.yaml) for new AI Factory projects. */
function DefaultsSection({ view, configured = true, busy, showHints = false, onChange }: {
  view: DelegationView;
  configured?: boolean;
  busy: boolean;
  showHints?: boolean;
  onChange: (action: DefaultsAction) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  const handoffDefaults = view.handoffDefaults && Object.keys(view.handoffDefaults).length > 0 ? view.handoffDefaults : null;
  const aifConfigDefaults = view.aifConfigDefaults ?? null;
  const workflowModeDefault = view.workflowModeDefault === 'aif' || view.workflowModeDefault === 'handoff' ? view.workflowModeDefault : null;
  const hasAnyDefaults = Boolean(view.defaults || handoffDefaults || aifConfigDefaults || workflowModeDefault);
  const visibleHandoffRoles = handoffDefaults
    ? HANDOFF_ROLE_KEYS.filter(role => {
        if (handoffDefaults[role] === undefined) return false;
        const mappedDelegation = HANDOFF_TO_DELEGATION_ROLE[role];
        if (mappedDelegation && view.defaults && selectionMatchesDelegationChoice(handoffDefaults[role] ?? null, view.defaults[mappedDelegation])) {
          return false;
        }
        return true;
      })
    : [];
  const handoffCycleItems = handoffDefaults ? summarizeHandoffCycleDefaults(handoffDefaults) : [];
  const aifConfigSummary = aifConfigDefaults ? summarizeAifConfigDefaults(aifConfigDefaults) : null;
  async function act(action: DefaultsAction) {
    if (pending || busy) return;
    setPending(true);
    try { await onChange(action); } finally { setPending(false); }
  }
  return <DisclosureRow title="По умолчанию" summary={hasAnyDefaults ? 'Заданы' : 'Не заданы'} summaryAccent={hasAnyDefaults}
    hint="Единый профиль: режим, исполнители, Handoff и config.yaml" showHint={showHints} open={open} onToggle={() => setOpen(v => !v)}>
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs text-muted-foreground">
        Единый профиль всех настроек панели: режим работы, исполнители, цикл Handoff и <code className="text-foreground/80">config.yaml</code>.
        {' '}Подгружается автоматически один раз сразу после установки AI Factory в новой папке — дальше проект живёт своей настройкой.
      </p>
      {!configured && hasAnyDefaults && (
        <Callout>AI Factory ещё не установлен в этой папке — сразу после установки сохранённый профиль применится сам.</Callout>
      )}
      {workflowModeDefault && (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
          <span className="font-medium text-muted-foreground">Режим работы —</span>
          <span className="text-foreground">{workflowModeDefault === 'handoff' ? 'Handoff' : 'AI Factory'}</span>
        </div>
      )}
      {view.defaults && (
        <div className={cn('flex flex-col gap-1.5 text-xs', workflowModeDefault && 'border-t border-border pt-2')}>
          <span className="font-medium text-muted-foreground">Исполнители</span>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs">
            {(Object.keys(roleText) as DelegationRole[]).map(role => {
              const choice = view.defaults?.[role];
              const sel = choice?.mode === 'bb'
                ? { providerId: choice.providerId, model: choice.model, reasoningLevel: choice.reasoning ?? null, serviceTier: choice.tier ?? null }
                : null;
              const parallel = choice?.mode === 'bb' && typeof choice.parallel === 'number' && choice.parallel > 1 ? choice.parallel : null;
              return (
                <li key={role} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span className="text-muted-foreground">{roleText[role].title} —</span>
                  <ModelSelectionBadge
                    selection={sel}
                    catalog={view.providerDisplay}
                    fallbackProviderName={sel ? providerName(sel.providerId) : null}
                    emptyLabel={(roleText[role] as { selfBadge?: string }).selfBadge ?? 'агент этого чата'}
                  />
                  {parallel && <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">×{parallel}</Badge>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {handoffDefaults && (visibleHandoffRoles.length > 0 || handoffCycleItems.length > 0) && (
        <div className={cn('flex flex-col gap-1.5 text-xs', (view.defaults || workflowModeDefault) && 'border-t border-border pt-2')}>
          <span className="font-medium text-muted-foreground">Handoff</span>
          {visibleHandoffRoles.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs">
              {visibleHandoffRoles.map(role => {
                const sel = handoffDefaults[role] ?? null;
                return (
                  <li key={role} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span className="text-muted-foreground">{roleNames[role]} —</span>
                    <ModelSelectionBadge
                      selection={sel}
                      catalog={view.providerDisplay}
                      fallbackProviderName={sel ? providerName(sel.providerId) : null}
                      emptyLabel="агент этого чата"
                    />
                  </li>
                );
              })}
            </ul>
          )}
          {handoffCycleItems.length > 0 && (
            <p className="m-0 text-xs leading-relaxed text-muted-foreground">{handoffCycleItems.join(' · ')}</p>
          )}
        </div>
      )}
      {aifConfigSummary && (
        <div className={cn('flex flex-col gap-1 text-xs', (view.defaults || handoffDefaults || workflowModeDefault) && 'border-t border-border pt-2')}>
          <span className="font-medium text-muted-foreground">AI Factory (config.yaml)</span>
          <p className="m-0 text-xs leading-relaxed text-muted-foreground">{aifConfigSummary.language}</p>
          <p className="m-0 text-xs leading-relaxed text-muted-foreground">{aifConfigSummary.workflow}</p>
          <p className="m-0 text-xs leading-relaxed text-muted-foreground">{aifConfigSummary.git}</p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={pending || busy || !configured} onClick={() => void act('from-project')}>Взять из этого проекта</Button>
        <Button type="button" size="sm" variant="outline" disabled={pending || busy || !configured || !hasAnyDefaults} onClick={() => void act('apply')}>Применить к этому проекту</Button>
        <Button type="button" size="sm" variant="outline" disabled={pending || busy || !hasAnyDefaults} onClick={() => void act('clear')}>Очистить</Button>
      </div>
    </div>
  </DisclosureRow>;
}

function useChipScoringView() {
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'chipScoring', input: {} });
  const [written, setView] = useState<ChipScoringView | null>(null);
  const [actionError, setError] = useState('');
  useEffect(() => { setView(null); }, [query.data]);
  const view = written ?? query.data ?? null;
  const error = actionError || (query.error ? query.error.message : '');
  return { view, setView, error, setError };
}

const CHIP_SCORING_HELP = 'Для расчёта процентов плагин отправляет выбранному сервису ответ агента и доступные команды. При подборе дополнительных кнопок сервис также получает недавнюю переписку и сведения о плане. Сообщения могут содержать пути и код проекта.';
const scoringField = 'h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring';

/** Plugin-wide scoring configuration. Saved credentials are never returned to the tab. */
function ChipScoringRow({ showHints = false }: { showHints?: boolean }) {
  const [open, setOpen] = useState(false);
  const scoring = useChipScoringView();
  const summary = scoring.view ? (scoring.view.enabled ? 'Вкл' : 'Выкл') : (scoring.error ? 'Ошибка' : '…');
  return (
    <DisclosureRow
      title="Оценка кнопок"
      summary={summary}
      summaryAccent={Boolean(scoring.view?.enabled)}
      hint="Проценты вероятности на кнопках-подсказках"
      showHint={showHints}
      open={open}
      onToggle={() => setOpen(v => !v)}
    >
      <div role="region" aria-label="Оценка кнопок">
        <ChipScoringContent state={scoring} />
      </div>
    </DisclosureRow>
  );
}

function ChipScoringContent({ state }: { state: ReturnType<typeof useChipScoringView> }) {
  const rpc = useRpc<typeof rpcContract>();
  const { view, setView, error, setError } = state;
  const [help, setHelp] = useState(false);
  const [writing, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const saving = writing || checking;
  const [manualKey, setManualKey] = useState('');
  const [draft, setDraft] = useState<{ endpoint: string; model: string; key: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  if (!view) return error
    ? <p className="m-0 text-xs text-muted-foreground">Настройка недоступна: {error}</p>
    : <div className="h-20 animate-pulse rounded-md bg-muted motion-reduce:animate-none" aria-hidden="true" />;
  const source = view.catalogAvailable ? view.source : 'manual';
  const lastRequestAt = view.lastRequestAt ?? (view.lastError ? null : view.lastScoredAt);
  const check = async () => {
    setChecking(true); setError('');
    try {
      const next = await rpc.call('checkChipScoring', {});
      if (mounted.current) setView(next);
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (mounted.current) setChecking(false); }
  };
  const save = async (input: ChipScoringInput) => {
    if (saving) return false;
    setSaving(true); setError('');
    try {
      const next = await rpc.call('setChipScoring', input);
      if (mounted.current) setView(next);
      return true;
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); return false; }
    finally { if (mounted.current) setSaving(false); }
  };
  const radioClass = (on: boolean) => cn('h-8 cursor-pointer rounded-md px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50',
    on ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground');
  return <>
    <div className="flex min-w-0 flex-col divide-y divide-border">
      <div className="flex min-h-11 flex-col justify-center gap-1 py-2.5 first:pt-0">
        <div className="flex items-center gap-2">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-sm font-medium">{view.connection ? 'System One' : 'Gemini Decisions'}<HelpMark label="Что отправляется для оценки" open={help} onToggle={() => setHelp(!help)} /></span>
            <span className="text-xs text-muted-foreground">Проценты вероятности на кнопках-подсказках</span>
          </span>
          <Button type="button" size="sm" variant={view.enabled ? 'default' : 'outline'} aria-pressed={view.enabled} disabled={saving || !!draft}
            onClick={() => void save({ enabled: !view.enabled })}>{view.enabled ? 'Вкл' : 'Выкл'}</Button>
        </div>
        {help && <p className="m-0 text-xs text-muted-foreground">{CHIP_SCORING_HELP}</p>}
      </div>
      {view.enabled && <label className="flex items-start gap-2 py-2.5 text-sm">
        <input type="checkbox" className="mt-1" checked={view.suggestFromContext} disabled={saving || !!draft}
          onChange={e => void save({ suggestFromContext: e.target.checked })} />
        <span>Предлагать кнопки из контекста
          <span className="block text-xs text-muted-foreground">Сервис получает недавние сообщения, сведения о плане и варианты установленных команд. Подбирает до двух дополнительных кнопок, затем оценивает весь список.</span>
        </span>
      </label>}
      <div className="flex flex-col items-start gap-2 py-2.5">
        {view.connection && <div className="break-all text-xs text-muted-foreground">{view.connection.model}<br />{view.connection.endpoint}</div>}
        {draft ? <form className="grid w-full gap-2 text-xs" onSubmit={async e => {
          e.preventDefault();
          const connection = { endpoint: draft.endpoint.trim(), model: draft.model.trim() };
          if (await save({ connection, enabled: true, ...(draft.key.trim() ? { customKey: draft.key.trim() } : {}) })) setDraft(null);
        }}>
          <label>Полный URL System One<input type="url" required placeholder="https://example.org/v1/systemone" value={draft.endpoint}
            className={scoringField} disabled={saving} onChange={e => setDraft({ ...draft, endpoint: e.target.value })} /></label>
          <label>ID модели<input required value={draft.model} className={scoringField} disabled={saving} onChange={e => setDraft({ ...draft, model: e.target.value })} /></label>
          <label>Ключ API System One<input type="password" autoComplete="off" value={draft.key} className={scoringField} disabled={saving}
            placeholder={view.connection?.endpoint === draft.endpoint.trim() && view.manualKeySet ? 'Ключ сохранён' : ''}
            required={view.connection?.endpoint !== draft.endpoint.trim() || !view.manualKeySet}
            onChange={e => setDraft({ ...draft, key: e.target.value })} /></label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={saving}>{view.enabled ? 'Сохранить подключение' : 'Сохранить и включить'}</Button>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setDraft(null)}>Отмена</Button>
          </div>
        </form> : <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={saving || (!view.connection && view.enabled && source === 'manual' && !!manualKey.trim())} onClick={() => void check()}>
            {checking ? 'Проверяю…' : 'Проверить'}</Button>
          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() =>
            setDraft({ endpoint: view.connection?.endpoint ?? '', model: view.connection?.model ?? '', key: '' })}>
            {view.connection ? 'Изменить подключение' : 'Свой API (System One)'}</Button>
          {view.connection && <Button type="button" size="sm" variant="outline" disabled={saving}
            onClick={() => void save({ connection: null, enabled: false })}>Отключить свой API</Button>}
        </div>}
      </div>
      {view.enabled && !view.connection && !draft && <>
        {view.catalogAvailable && <div className="py-2.5">
          <div role="radiogroup" aria-label="Источник ключа" className="grid grid-cols-2 gap-0.5 rounded-lg bg-muted p-0.5">
            {(['catalog', 'manual'] as const).map(s => <button key={s} type="button" role="radio" aria-checked={source === s} disabled={saving}
              onClick={() => void save({ source: s })} className={radioClass(source === s)}>{s === 'catalog' ? 'Из Env Catalog' : 'Ввести вручную'}</button>)}
          </div>
        </div>}
        {source === 'catalog' ? <div className="py-2.5">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Ключ из Env Catalog
            <select aria-label="Ключ из Env Catalog" value={view.catalogName ?? ''} disabled={saving}
              onChange={e => void save({ catalogName: e.target.value || null })}
              className="h-9 w-full cursor-pointer rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring">
              <option value="">Выберите ключ</option>
              {view.catalogNames.map(n => <option key={n} value={n}>{n}</option>)}
            </select></label>
        </div> : <div className="flex flex-col gap-2 py-2.5">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Ключ Gemini API
            <input type="password" autoComplete="off" value={manualKey} disabled={saving}
              onChange={e => setManualKey(e.target.value)}
              className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring" /></label>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={saving || !manualKey.trim()}
              onClick={async () => { if (await save({ manualKey, ...(view.source !== source ? { source } : {}) })) setManualKey(''); }}>Сохранить</Button>
            {view.manualKeySet && <Button type="button" size="sm" variant="outline" disabled={saving}
              onClick={() => void save({ manualKey: null })}>Удалить ключ</Button>}
          </div>
        </div>}
      </>}
      {!draft && <div className="flex flex-col gap-1 py-2 text-xs text-muted-foreground" role="status" aria-live="polite">
        {view.enabled && (view.connection || source === 'manual') && view.manualKeySet && <span>Ключ задан</span>}
        {typeof lastRequestAt === 'number' && <span>Последний запрос · {new Date(lastRequestAt).toLocaleString('ru-RU')}</span>}
        {view.lastError ? <Callout tone="error">{view.lastError}</Callout>
          : lastRequestAt ? <span>Оценки кнопок получены</span> : <span>Запросов ещё не было</span>}
      </div>}
    </div>
    {error && <Callout tone="error" role="status">{error}</Callout>}
  </>;
}

const RECENT_DONE_WORKERS = 5;
const RUNNING_CHILD_STATUSES = new Set(['pending', 'starting', 'active', 'stopping']);

function activeWorkersLabel(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} активна`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} активны`;
  return `${n} активных`;
}

function WorkingSection({ threadId, compactInline = false }: { threadId: string; compactInline?: boolean }) {
  const navigate = useBbNavigate();
  const { view } = useDelegationView(threadId);
  const surface = useSurface();
  const [doneOpen, setDoneOpen] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);
  if (!view || view.children.length === 0) return null;
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  const activeChildren = view.children.filter(c => c.status !== 'idle');
  const runningCount = activeChildren.filter(c => RUNNING_CHILD_STATUSES.has(c.status)).length;
  const errorCount = activeChildren.filter(c => c.status === 'error').length;
  const doneChildren = view.children
    .filter(c => c.status === 'idle')
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  const visibleDone = showAllDone ? doneChildren : doneChildren.slice(0, RECENT_DONE_WORKERS);
  const remainingDone = doneChildren.length - visibleDone.length;

  const renderRow = (c: DelegationView['children'][number], muted = false) => {
    const st = childStatus[c.status] ?? { label: c.status, tone: 'idle' as const };
    const meta = [providerName(c.providerId), c.execution && [c.execution.model, c.execution.reasoning].filter(Boolean).join(' · '), st.label].filter(Boolean).join(' · ');
    return <li key={c.id} className={cn('grid min-h-10 grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-2.5 py-2 first:pt-0.5 last:pb-0.5', !compactInline && surface === 'card' && 'px-3')}>
      <StatusDot tone={st.tone} />
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn('truncate text-[13px] leading-snug', muted ? 'font-normal text-foreground/80' : 'font-medium text-foreground')}>{c.title || 'Без названия'}</span>
          {c.worktree && <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px] font-normal whitespace-nowrap">отдельная копия</Badge>}
        </span>
        <span className="block truncate text-[11px] text-muted-foreground" title="Модель, с которой BB запустил ход. Подмену провайдером BB видит только у Claude Code">
          {meta}
        </span>
        {c.fallback && <span className="block text-xs text-amber-600 dark:text-amber-400">⚠ Подмена: {c.fallback.from} → {c.fallback.to} ({c.fallback.reason === 'refusal' ? 'отказ модели' : 'провайдер'})</span>}
        {c.mismatch && <span className="block text-xs text-amber-600 dark:text-amber-400">⚠ {c.mismatch}</span>}
      </span>
      <Hint text="Открыть тред" direct>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Открыть: ${c.title || 'Без названия'}`}
          className="size-7 shrink-0 p-0 text-muted-foreground hover:text-foreground"
          onClick={() => navigate.toThread(c.id, { split: true })}
        >
          <Icon name="ExternalLink" className="size-3.5" aria-hidden="true" />
        </Button>
      </Hint>
    </li>;
  };

  const content = (
    <div className="flex min-w-0 flex-col gap-1.5">
      {activeChildren.length > 0 && (
        <ul className={cn('m-0 flex list-none flex-col divide-y divide-border p-0', !compactInline && surface === 'card' && 'rounded-md border border-border')}>
          {activeChildren.map(c => renderRow(c, false))}
        </ul>
      )}
      {doneChildren.length > 0 && (
        <div className={cn('min-w-0', activeChildren.length > 0 && 'border-t border-border pt-1.5')}>
          <button
            type="button"
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen(v => !v)}
            className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md py-1 text-left text-xs outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          >
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
              <Icon name="ChevronRight" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-200', doneOpen && 'rotate-90')} aria-hidden="true" />
              <span className="truncate">Завершённые задачи</span>
            </span>
            <span className="shrink-0 whitespace-nowrap font-medium text-primary tabular-nums">
              {doneChildren.length > RECENT_DONE_WORKERS
                ? (doneOpen ? (showAllDone ? `все ${doneChildren.length}` : `последние ${RECENT_DONE_WORKERS} из ${doneChildren.length}`) : `${doneChildren.length} · последние ${RECENT_DONE_WORKERS}`)
                : `${doneChildren.length}`}
            </span>
          </button>
          {doneOpen && (
            <div className="mt-1 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-1">
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                {visibleDone.map(c => renderRow(c, true))}
              </ul>
              {doneChildren.length > RECENT_DONE_WORKERS && (
                <div className="mt-1 border-t border-border pt-1.5 pb-0.5 text-center">
                  <button
                    type="button"
                    onClick={() => setShowAllDone(v => !v)}
                    className="cursor-pointer text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {remainingDone > 0 ? `Показать ещё ${remainingDone}` : `Свернуть до последних ${RECENT_DONE_WORKERS}`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const aside = runningCount > 0
    ? <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary tabular-nums">{activeWorkersLabel(runningCount)}</span>
    : errorCount > 0
      ? <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-semibold text-destructive tabular-nums">{`${errorCount} с ошибкой`}</span>
      : <span className="text-[11px] text-muted-foreground">активных нет</span>;

  if (compactInline) {
    if (activeChildren.length === 0) return null;
    return <section aria-label="В работе" className="border-t border-border px-3 py-2.5 @md/aif:px-3.5">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="m-0 text-xs font-medium text-muted-foreground">В работе</h3>
        {aside}
      </div>
      <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
        {activeChildren.map(c => renderRow(c, false))}
      </ul>
    </section>;
  }
  return <Section label="В работе" title="В работе" aside={aside}>{content}</Section>;
}

/** Inline card bottom bar uniting CheckPanel (blockers + 2x3 optional checks) with completed sub-worker tasks. */
function InlineChecksWithCompleted({
  threadId,
  checks,
  actions,
  renderAction,
  openReport,
}: {
  threadId: string;
  checks: Snapshot['checks'];
  actions: Action[];
  renderAction: (action: Action) => ReactNode;
  openReport?: (path: string) => void;
}) {
  const navigate = useBbNavigate();
  const { view } = useDelegationView(threadId);
  const [doneOpen, setDoneOpen] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);

  const doneChildren = (view?.children ?? [])
    .filter(c => c.status === 'idle')
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));

  if (checks.length === 0 && doneChildren.length === 0) return null;

  const providerName = (id: string | null) => view?.providers.find(p => p.id === id)?.name ?? id;
  const visibleDone = showAllDone ? doneChildren : doneChildren.slice(0, RECENT_DONE_WORKERS);
  const remainingDone = doneChildren.length - visibleDone.length;

  const completedSummary = doneChildren.length > 0 ? (
    <button
      type="button"
      aria-expanded={doneOpen}
      onClick={() => setDoneOpen(v => !v)}
      className="inline-flex cursor-pointer items-center gap-1 rounded text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
    >
      <Icon name="Clock" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span>Завершённые задачи · <span className="tabular-nums">{doneChildren.length}</span></span>
      <Icon
        name="ChevronRight"
        className={cn('size-3 shrink-0 transition-transform duration-200', doneOpen && 'rotate-90')}
        aria-hidden="true"
      />
    </button>
  ) : undefined;

  const completedExpandedContent = doneOpen && doneChildren.length > 0 ? (
    <div className="mt-2 rounded-lg border border-border/70 bg-card px-2.5 py-1">
      <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
        {visibleDone.map(c => {
          const st = childStatus[c.status] ?? { label: c.status, tone: 'idle' as const };
          const meta = [providerName(c.providerId), c.execution?.model, st.label].filter(Boolean).join(' · ');
          return (
            <li key={c.id} className="grid min-h-9 grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-2 py-1.5">
              <StatusDot tone={st.tone} />
              <span className="min-w-0">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-xs text-foreground/85">{c.title || 'Без названия'}</span>
                  {c.worktree && <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px] font-normal">ветка</Badge>}
                </span>
                <span className="block truncate text-[11px] text-muted-foreground">{meta}</span>
              </span>
              <Hint text="Открыть тред" direct>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Открыть: ${c.title || 'Без названия'}`}
                  className="size-7 shrink-0 p-0 text-muted-foreground hover:text-foreground"
                  onClick={() => navigate.toThread(c.id, { split: true })}
                >
                  <Icon name="ExternalLink" className="size-3.5" aria-hidden="true" />
                </Button>
              </Hint>
            </li>
          );
        })}
      </ul>
      {doneChildren.length > RECENT_DONE_WORKERS && (
        <div className="mt-1 border-t border-border pt-1.5 pb-0.5 text-center">
          <button
            type="button"
            onClick={() => setShowAllDone(v => !v)}
            className="cursor-pointer text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {remainingDone > 0 ? `Показать ещё ${remainingDone}` : `Свернуть до последних ${RECENT_DONE_WORKERS}`}
          </button>
        </div>
      )}
    </div>
  ) : undefined;

  return (
    <CheckPanel
      checks={checks}
      actions={actions}
      renderAction={renderAction}
      openReport={openReport}
      completedSummary={completedSummary}
      completedExpandedContent={completedExpandedContent}
      embedded
    />
  );
}

/** Quick toggle on Navigation for configured independent checker roles (/aif-verify, /aif-review); flips only the server flag without clearing the saved model. */
function CheckerToggleSection({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const { view, setView, error, setError } = useDelegationView(threadId);
  const [savingRole, setSavingRole] = useState<CheckerRole | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  if (!view) return null;
  const activeRoles = CHECKER_ROLES.filter(role => view[role].mode === 'bb');
  if (activeRoles.length === 0) return null;
  const providerName = (id: string | null) => view.providers.find(p => p.id === id)?.name ?? id;
  async function toggle(role: CheckerRole, enabled: boolean) {
    if (savingRole) return;
    setSavingRole(role);
    setError('');
    try {
      const next = await rpc.call('setCheckerEnabled', { threadId, role, enabled });
      if (mounted.current) setView(next);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setSavingRole(null);
    }
  }
  return <Section label="Независимые проверки" title="Независимые проверки">
    <div className="flex min-w-0 flex-col divide-y divide-border">
      {activeRoles.map(role => {
        const c = view[role];
        if (c.mode !== 'bb') return null;
        const on = view.checkersEnabled[role];
        return <div key={role} className="flex min-h-11 items-center gap-2 py-2 first:pt-0 last:pb-0">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium">{roleText[role].title}</span>
            <ModelSelectionBadge
              selection={{ providerId: c.providerId, model: c.model, reasoningLevel: c.reasoning ?? null, serviceTier: c.tier ?? null }}
              catalog={view.providerDisplay}
              fallbackProviderName={providerName(c.providerId)}
              className={cn(!on && 'opacity-60')}
            />
          </span>
          <button
            type="button"
            aria-pressed={on}
            aria-label={`Делегирование: ${roleText[role].title}`}
            disabled={savingRole !== null}
            onClick={() => void toggle(role, !on)}
            className={cn(
              'relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
              on ? 'bg-primary' : 'bg-muted-foreground/30',
            )}
          >
            <span className="sr-only">{on ? 'Вкл' : 'Выкл'}</span>
            <span
              aria-hidden="true"
              className={cn(
                'block size-[18px] rounded-full bg-background shadow-xs transition-transform',
                on ? 'translate-x-4' : 'translate-x-0',
              )}
            />
          </button>
        </div>;
      })}
    </div>
    {error && <Callout tone="error" role="status">{error}</Callout>}
  </Section>;
}

/** Optional AI Factory commands that are not part of readiness: docs, roadmap, rules, build, docker, archive. */
function ToolsSection({ actions, renderAction, embedded = false }: { actions: Action[]; renderAction: (action: Action) => ReactNode; embedded?: boolean }) {
  const [help, setHelp] = useState<string | null>(null);
  if (!actions.length) return null;
  const body = <>
    <p className="m-0 text-xs text-muted-foreground">По необходимости, в любом порядке. Кнопка отправляет команду в этот чат.</p>
    <ul className="m-0 flex list-none flex-col gap-2 p-0">{actions.map(a => <li key={a.id} className="flex flex-col gap-1">
      <span className="flex items-center">{renderAction(a)}<HelpMark label={`Что делает «${a.label}»`} open={help === a.id} onToggle={() => setHelp(help === a.id ? null : a.id)} /></span>
      {help === a.id && <p className="m-0 rounded-md bg-muted px-3 py-2 text-xs">{toolHelp[a.id]}</p>}
    </li>)}</ul>
  </>;
  if (embedded) {
    return (
      <div className="aif-tools flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">Другие команды</span>
        {body}
      </div>
    );
  }
  return <Disclosure className="aif-tools" summary="Другие команды">{body}</Disclosure>;
}

function ReadinessSection({ snapshot, run, busy, sending, setReadinessSkip, embedded = false }: {
  snapshot: Snapshot; run: (action: Action) => void; busy: boolean; sending: boolean;
  setReadinessSkip: (stepId: SkippableStepId, skipped: boolean) => Promise<void>;
  embedded?: boolean;
}) {
  const [pendingSkip, setPendingSkip] = useState<string | null>(null);
  const [help, setHelp] = useState<string | null>(null);
  const steps = snapshot.readiness;
  const next = nextReadinessStep(steps);
  const actionFor = (s: ReadinessStep) => snapshot.actions.find(a => a.id === s.actionId);
  const iconFor = (s: ReadinessStep) => s.state === 'done' ? 'CircleCheck' : s.state === 'skipped' ? 'CircleDashed' : 'Circle';
  const stateLabel = (s: ReadinessStep) => s.state === 'done' ? 'Выполнен' : s.state === 'skipped' ? 'Пропущен' : 'Ожидает очереди';
  async function toggleSkip(s: ReadinessStep, skipped: boolean) {
    if (pendingSkip) return;
    setPendingSkip(s.id);
    try { await setReadinessSkip(s.id as SkippableStepId, skipped); }
    finally { setPendingSkip(null); }
  }
  function stepRow(s: ReadinessStep, n: number, isNext: boolean) {
    const action = s.state === 'todo' ? actionFor(s) : undefined;
    const small = 'h-7 px-2.5 text-xs';
    const toggleHelp = () => setHelp(help === s.id ? null : s.id);
    const skip = s.state === 'skipped'
      ? <Button type="button" size="sm" variant="ghost" className={cn(small, 'shrink-0 text-muted-foreground')} aria-label={`Вернуть: ${s.label}`} disabled={pendingSkip !== null} onClick={() => void toggleSkip(s, false)}>Вернуть</Button>
      : s.skippable && s.state === 'todo'
        ? <Button type="button" size="sm" variant="ghost" className={cn(small, 'shrink-0 text-muted-foreground')} aria-label={`Пропустить: ${s.label}`} disabled={pendingSkip !== null} onClick={() => void toggleSkip(s, true)}>Пропустить</Button>
        : null;
    return <li key={s.id} className="flex min-h-11 flex-col justify-center py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Icon name={iconFor(s)} aria-label={stateLabel(s)} className={cn('size-4 shrink-0', s.state === 'done' ? 'text-primary' : 'text-muted-foreground')} />
        <span className="min-w-[9rem] flex-1 text-sm">
          <button type="button" aria-expanded={help === s.id} onClick={toggleHelp}
            className={cn('cursor-pointer text-left [overflow-wrap:normal] break-words', s.state === 'todo' ? 'font-medium' : 'text-muted-foreground')}>
            <span className="mr-1.5 text-xs tabular-nums text-muted-foreground">{n}.</span>{s.label}
          </button>
          {readinessHelp[s.id] && <HelpMark label={`Что делает шаг «${s.label}»`} open={help === s.id} onToggle={toggleHelp} />}
        </span>
        {(skip || action) && <span className="ml-auto flex shrink-0 items-center gap-1">{skip}
        {action && <Hint text={`${action.reason}\n${action.command}`}><Button type="button" size="sm" variant={isNext ? 'default' : 'outline'} className={cn(small, 'shrink-0')}
          aria-label={`Запустить: ${s.label}`} disabled={sending || busy || !action.available} onClick={() => void run(action)}>Запустить</Button></Hint>}</span>}
      </div>
      {help === s.id && <div className="ml-6 rounded-md bg-muted px-3 py-2 text-xs">
        <p className="m-0">{readinessHelp[s.id]}</p>
        {s.state === 'todo' && s.missing.length > 0 && !s.anyOf && <p className="m-0 mt-1 break-words text-muted-foreground">Не найдено: {s.missing.join(', ')}</p>}
      </div>}
    </li>;
  }
  const numbered = steps.map((s, i) => ({ s, n: i + 1 }));
  const rows = (items: typeof numbered) => <ol className="m-0 flex list-none flex-col divide-y divide-border p-0">{items.map(({ s, n }) => stepRow(s, n, next?.id === s.id))}</ol>;
  if (readinessComplete(steps)) {
    if (embedded) return <div role="region" aria-label="Подготовка проекта">{rows(numbered)}</div>;
    return <div id="aif-readiness"><Disclosure summary="Проект готов к работе через AI Factory">{rows(numbered)}</Disclosure></div>;
  }
  const core = readinessCoreComplete(steps);
  const finished = numbered.filter(({ s }) => s.state !== 'todo');
  const doneCount = finished.filter(({ s }) => s.state === 'done').length, skippedCount = finished.length - doneCount;
  const content = <>
    <p className="m-0 text-xs text-muted-foreground">{core ? 'Основное готово. Остальные шаги — по желанию, их можно пропустить' : 'Первые три шага нужны, чтобы AI Factory заработал. Выполните их по порядку'}</p>
    {finished.length > 0 && <Disclosure className="aif-readiness-finished" summary={<span className="text-sm font-normal text-muted-foreground">
      Выполнено · {doneCount}{skippedCount ? ` · пропущено · ${skippedCount}` : ''}</span>}>{rows(finished)}</Disclosure>}
    {rows(numbered.filter(({ s }) => s.state === 'todo'))}
  </>;
  if (embedded) return <div role="region" aria-label="Подготовка проекта" className="flex flex-col gap-3">{content}</div>;
  return <Section id="aif-readiness" label="Подготовка проекта" title="Подготовка проекта" highlight={!core}>{content}</Section>;
}

function Directive(props: PluginMessageDirectiveProps) {
  // Legacy directives have no identity; hide their historical output as well.
  const cardId = cardIdSchema.safeParse(props.attributes.card);
  if (!cardId.success) return null;
  const parsed = phaseSchema.safeParse(props.attributes.phase ?? 'unknown');
  if (!parsed.success || (props.attributes.target?.length ?? 0) > 1000) return <p className="aif-error">Некорректная карточка AI Factory.</p>;
  return <InlineCard key={`${props.message.threadId}:${cardId.data}`} cardId={cardId.data} threadId={props.message.threadId}
    initialTarget={props.attributes.target ?? ''} phase={parsed.data} openFile={props.openWorkspaceFile} />;
}
type InlineCardProps = { cardId: string; threadId: string; initialTarget: string; phase: Phase; openFile: PluginMessageDirectiveProps['openWorkspaceFile'] };
function InlineCard(props: InlineCardProps) {
  // Once superseded, the visibility query unmounts for good: an old card makes no further reads.
  const [superseded, setSuperseded] = useState(false);
  const retire = useCallback(() => setSuperseded(true), []);
  return superseded ? null : <CardVisibility {...props} onSuperseded={retire} />;
}
function CardVisibility({ cardId, threadId, initialTarget, phase, openFile, onSuperseded }: InlineCardProps & { onSuperseded: () => void }) {
  // A failed answer hides the card but keeps the query, so a later tag invalidation brings it back.
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'cardVisibility', input: { threadId, cardId } });
  const state = query.error ? null : query.data?.state;
  useEffect(() => { if (state === 'superseded') onSuperseded(); }, [state, onSuperseded]);
  return state === 'current' ? <WorkflowCard threadId={threadId} initialTarget={initialTarget} phase={phase} openFile={openFile} inline /> : null;
}
function isSnapshotBusy(snapshot: Snapshot | null | undefined): boolean {
  return (
    !!snapshot &&
    (
      !['idle', 'error'].includes(snapshot.threadState) ||
      (snapshot.activeChildren?.length ?? 0) > 0 ||
      !!snapshot.pendingQuestions ||
      snapshot.pendingConfirmation !== false
    )
  );
}
function useContextBannerStatus(threadId: string) {
  return experimental_useRpcQuery({
    contract: rpcContract,
    method: 'status',
    input: { threadId, target: '', phase: 'unknown' },
  });
}
function hasActiveContextBanner(snapshot: Snapshot): boolean {
  return Boolean(
    snapshot.target
    || snapshot.chatPlan
    || snapshot.candidates.length > 0
    || snapshot.preparation?.some(step => step.state !== 'found')
    || snapshot.actions.some(a => a.group === 'next')
    || snapshot.profile === 'invalid'
    || snapshot.diagnostics.length > 0,
  );
}
function useContextBannerVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const query = useContextBannerStatus(threadId);
  if (query.error) return true;
  if (!query.data) return false;
  return hasActiveContextBanner(query.data);
}
function ContextBannerSummary({ threadId, isExpanded, onToggle, toggleRef }: ExperimentalThreadContextSegmentProps) {
  const query = useContextBannerStatus(threadId);
  const handoffQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffStatus',
    input: cleanRpcObject({ threadId }),
    enabled: !!threadId,
  });
  const handoffRun = handoffQuery.data ?? null;
  if (handoffRun && handoffRun.status !== 'verified' && handoffRun.status !== 'stopped') {
    const commitRunning = handoffRun.commit?.status === 'pending' || handoffRun.commit?.status === 'running';
    const isWarn = handoffRun.status === 'blocked_external' || Boolean(handoffRun.paused) || handoffRun.commit?.status === 'failed';
    const isLive = !isWarn && !handoffRun.stopping && (
      commitRunning || ['grilling', 'backlog', 'planning', 'improve', 'implementing', 'verify', 'review'].includes(handoffRun.status)
    );
    const tone: Tone = isWarn ? 'error' : isLive ? 'live' : 'idle';
    const stageText = commitRunning
      ? 'Коммит…'
      : handoffRun.paused
        ? 'Пауза'
        : handoffStageLabels[handoffRun.status] ?? handoffRun.status;
    const progress = handoffRun.checklistProgress
      ? `${handoffRun.checklistProgress.completed}/${handoffRun.checklistProgress.total}`
      : '';
    const summaryText = ['Handoff', stageText, progress].filter(Boolean).join(' · ');
    return (
      <button
        ref={toggleRef}
        type="button"
        className="aif-context-banner-toggle"
        aria-expanded={isExpanded}
        aria-label={summaryText}
        title={summaryText}
        onClick={onToggle}
      >
        <StatusDot tone={tone} />
        <span className="aif-context-banner-label">Handoff · {stageText}</span>
        {progress && <span className="aif-context-banner-count">· {progress}</span>}
      </button>
    );
  }
  const snapshot = query.data;
  if (query.error) {
    return (
      <button ref={toggleRef} type="button" className="aif-context-banner-toggle" aria-expanded={isExpanded} onClick={onToggle}>
        <StatusDot tone="error" />
        <span className="aif-context-banner-label">AI Factory · ошибка</span>
      </button>
    );
  }
  if (!snapshot) {
    return (
      <button ref={toggleRef} type="button" className="aif-context-banner-toggle" aria-expanded={isExpanded} onClick={onToggle}>
        <StatusDot tone="idle" />
        <span className="aif-context-banner-label">AI Factory…</span>
      </button>
    );
  }
  const busy = isSnapshotBusy(snapshot);
  const tone: Tone = busy
    ? 'live'
    : snapshot.threadState === 'error' || snapshot.profile === 'invalid' || sessionBriefBlocked(snapshot)
      ? 'error'
      : 'idle';
  const plan = snapshot.target;
  const title = plan?.kind === 'openspec' ? plan.id : plan?.title ?? snapshot.chatPlan?.title;
  const tasks = plan?.tasks ?? [];
  const completed = tasks.filter(task => task.done).length;
  const setupTodo = !snapshot.configured && (snapshot.preparation?.filter(step => !step.optional && step.state === 'missing').length ?? 0) > 0;
  const fullSummary = [
    phaseNames[snapshot.phase],
    title || (setupTodo ? 'подготовка' : ''),
    tasks.length > 0 ? `${completed}/${tasks.length}` : '',
  ].filter(Boolean).join(' · ');
  return (
    <button
      ref={toggleRef}
      type="button"
      className="aif-context-banner-toggle"
      aria-expanded={isExpanded}
      aria-label={fullSummary}
      title={fullSummary}
      onClick={onToggle}
    >
      <StatusDot tone={tone} />
      <span className="aif-context-banner-label">{phaseNames[snapshot.phase]}</span>
      {tasks.length > 0 && <span className="aif-context-banner-count">· {completed}/{tasks.length}</span>}
      {!tasks.length && !title && setupTodo && <span className="aif-context-banner-meta">· подготовка</span>}
    </button>
  );
}
type BannerFormKind = 'basic-explore' | 'scout';
const pendingBannerForms = new Map<string, BannerFormKind>();
const bannerFormListeners = new Map<string, Set<(kind: BannerFormKind) => void>>();
function requestBannerForm(threadId: string, kind: BannerFormKind) {
  const listeners = bannerFormListeners.get(threadId);
  if (listeners && listeners.size > 0) {
    pendingBannerForms.delete(threadId);
    for (const listener of listeners) listener(kind);
  } else {
    pendingBannerForms.set(threadId, kind);
  }
}
function subscribeBannerForm(threadId: string, listener: (kind: BannerFormKind) => void): () => void {
  const pending = pendingBannerForms.get(threadId);
  if (pending) {
    pendingBannerForms.delete(threadId);
    listener(pending);
  }
  let listeners = bannerFormListeners.get(threadId);
  if (!listeners) {
    listeners = new Set();
    bannerFormListeners.set(threadId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners!.delete(listener);
    if (listeners!.size === 0) bannerFormListeners.delete(threadId);
  };
}

function ContextBannerAction({ threadId, isExpanded, onToggle }: ExperimentalThreadContextSegmentProps) {
  const query = useContextBannerStatus(threadId);
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const activeThreadRef = useRef(threadId);
  useEffect(() => {
    activeThreadRef.current = threadId;
    setSending(false);
    setError('');
  }, [threadId]);
  const snapshot = query.data;
  if (query.error) {
    return (
      <Button type="button" size="sm" variant="outline" className="aif-context-banner-action" onClick={() => void query.refetch()}>
        Повторить
      </Button>
    );
  }
  if (!snapshot) return null;
  const busy = isSnapshotBusy(snapshot);
  const steps = snapshot.actions.filter(action => action.group === 'next');
  const primary = steps.find(action => action.available) ?? steps[0];
  const openPanel = () => panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } });

  async function runPrimary(action: Action) {
    if (!snapshot || sending || busy || !action.available) return;
    if (action.id === 'basic-explore' || action.id === 'scout') {
      requestBannerForm(threadId, action.id);
      if (!isExpanded) onToggle();
      return;
    }
    const startedThreadId = threadId;
    setSending(true);
    setError('');
    try {
      const res = await rpc.call('run', {
        threadId,
        target: snapshot.target?.path ?? '',
        phase: snapshot.phase,
        fingerprint: snapshot.fingerprint,
        actionId: action.id,
        requestId: crypto.randomUUID(),
      });
      if (activeThreadRef.current !== startedThreadId) return;
      if (!res.sent) {
        setError(res.message);
        if (res.stale) await query.refetch();
      }
    } catch {
      if (activeThreadRef.current === startedThreadId) {
        setError('Не удалось выполнить действие. Откройте панель AI Factory и попробуйте ещё раз.');
      }
    } finally {
      if (activeThreadRef.current === startedThreadId) {
        setSending(false);
      }
    }
  }

  return (
    <div className="aif-context-banner-actions">
      {primary ? (
        <Hint text={primary.label} direct>
          <Button
            type="button"
            size="icon"
            variant="default"
            className="aif-context-banner-action-icon"
            aria-label={primary.label}
            disabled={sending || busy || !primary.available}
            onClick={() => void runPrimary(primary)}
          >
            <ActionIcon id={primary.id} command={primary.command} />
          </Button>
        </Hint>
      ) : (
        <Hint text="Подробнее — выбор плана, проверки и настройки AI Factory" direct>
          <Button
            type="button"
            size="icon"
            variant="outline"
            className="aif-context-banner-action-icon"
            aria-label="Подробнее"
            onClick={openPanel}
          >
            <Icon name="ExternalLink" className="size-3.5" aria-hidden="true" />
          </Button>
        </Hint>
      )}
      {error && <span role="alert" title={error} className="aif-context-banner-error">{error}</span>}
    </div>
  );
}
function ContextBannerDetails({ threadId, isExpanded, onToggle, collapseRef }: ExperimentalThreadContextSegmentProps) {
  const panel = experimental_useAppPanel();
  const openDetails = useCallback(
    () => panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } }),
    [panel],
  );
  if (!isExpanded) return null;
  return (
    <div className="aif-context-banner-details">
      <div className="aif-context-banner-details-header">
        <span className="aif-context-banner-details-title">AI Factory</span>
        <Button ref={collapseRef} type="button" size="sm" variant="ghost" aria-label="Свернуть AI Factory" onClick={onToggle}>
          Свернуть
        </Button>
      </div>
      <WorkflowCard key={threadId} threadId={threadId} onOpenDetails={openDetails} listenBannerForm />
    </div>
  );
}
function ContextCard({ threadId }: ExperimentalThreadContextCardProps) {
  const panel = experimental_useAppPanel();
  const openDetails = useCallback(
    () => panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } }),
    [panel],
  );
  return (
    <InfoSection label="AI Factory">
      <div className="px-2 pb-1.5">
        <WorkflowCard key={threadId} threadId={threadId} onOpenDetails={openDetails} />
      </div>
    </InfoSection>
  );
}
function EnvironmentStatusBanner({ environmentId }: { environmentId: string }) {
  const envState = experimental_useEnvironment(environmentId);
  const { workspaceTag, unavailableLabel } = extractEnvironmentStatusMeta(
    envState.status === 'ready' ? envState.environment : null,
  );
  if (unavailableLabel) {
    return (
      <div
        role="status"
        data-aif-env-status="unavailable"
        className="mb-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-300"
      >
        <Icon name="AlertTriangle" className="size-3.5 shrink-0" aria-hidden="true" />
        {workspaceTag && (
          <span data-aif-env-tag="true" className="font-mono text-[11px] font-medium">
            {workspaceTag}
          </span>
        )}
        <span>{unavailableLabel}</span>
      </div>
    );
  }
  return null;
}

function WorkflowPanel({ threadId, environment }: ExperimentalThreadTabProps) {
  const envId = typeof environment?.id === 'string' && environment.id.trim().length > 0 ? environment.id.trim() : null;
  const hasUseEnvironment = typeof Reflect.get(sdkAppNamespace, 'experimental_useEnvironment') === 'function';
  return (
    <SurfaceProvider value="panel">
      <div className="aif-panel h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain bg-muted/40 @container/aif px-1.5 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-3 sm:pt-3">
        <WorkflowCard key={threadId} threadId={threadId} environmentId={environment?.id ?? null} compact delegation headerBanner={envId && hasUseEnvironment ? <EnvironmentStatusBanner environmentId={envId} /> : null} />
      </div>
    </SurfaceProvider>
  );
}
function SuggestedCommands() {
  const composer = useComposer();
  return composer.scope.kind === 'thread' ? <SuggestionBar key={composer.scope.threadId} threadId={composer.scope.threadId} composer={composer} composerBusy={composer.isRunning || composer.isSubmitting} /> : null;
}
function SuggestionBar({ threadId, composer, composerBusy }: { threadId: string; composer: PluginComposerApi; composerBusy: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'suggestions', input: { threadId } });
  const data: Suggestions | null = query.data ?? null;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState(false);
  const mounted = useRef(true);
  const operation = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function act(id: string, dismiss: boolean) {
    if (!data || operation.current) return;
    operation.current = true; setWorking(true); setError(''); setNotice('');
    try {
      const input = { threadId, sourceKey: data.sourceKey, commandId: id };
      if (dismiss) await rpc.call('dismissSuggestion', input);
      else {
        const result = await rpc.call('runSuggestion', { ...input, fingerprint: data.fingerprint, requestId: crypto.randomUUID() });
        if (result.stale || !result.command) { if (mounted.current) setNotice(result.message); return; }
        const standalone = STANDALONE_CHIP_COMMANDS.has(id);
        const savedDraft = standalone && (composer.draft.text || composer.draft.mentions.length)
          ? { text: composer.draft.text, mentions: [...composer.draft.mentions] }
          : null;
        const next = chipDraft(composer.draft, result.command, id);
        const draft = { text: next.text, mentions: next.mentions };
        if (next.submit) {
          // BB's submit guard reads the rendered composer state as well as the current draft.
          flushSync(() => composer.replace(draft));
          try {
            await composer.submit({ experimental_mode: 'queue-if-active', experimental_data: result.data ?? null });
          } finally {
            if (savedDraft) composer.replace(savedDraft);
          }
        } else {
          composer.replace(draft);
          composer.focus();
        }
        await rpc.call('dismissSuggestion', input);
        if (mounted.current && !next.submit) setNotice(result.message);
      }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { await query.refetch(); operation.current = false; if (mounted.current) setWorking(false); }
  }
  const threadExecuting = composerBusy || Boolean(data && !['idle', 'error'].includes(data.threadState));
  const busy = threadExecuting;
  if (!data?.items.length && !data?.gate && !data?.gateError && !error && !notice) return null;
  return <section className="aif-suggestions" aria-label="Предложенные команды AI Factory">
    {(data?.gate || data?.gateError) && <details className={`group/gate aif-message-gate${data.gate?.blocking || data.gateError ? ' aif-message-gate-blocking' : ''}`} role="group" aria-label="Gate из последнего ответа">
      <summary className="aif-message-gate-summary">
        <span className="aif-message-gate-title">
          <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open/gate:rotate-90" aria-hidden="true" />
          {data.gate ? (
            <>
              <strong>{data.gate.gate} · {data.gate.status.toUpperCase()} в ответе</strong>
              {data.gate.blockers.length > 0 && <span className="aif-muted">· {data.gate.blockers.length} бл.</span>}
              {data.gate.affected_files.length > 0 && <span className="aif-muted">· {data.gate.affected_files.length} ф.</span>}
            </>
          ) : (
            <strong>Некорректный gate</strong>
          )}
        </span>
        <span className="aif-message-gate-status">
          {data.gate
            ? (!data.gateError && data.gate.blocking ? 'Блокирует следующий этап' : data.gateError || data.gateWarning ? 'Переход не подтверждён' : 'Не блокирует')
            : 'Ошибка формата'}
        </span>
      </summary>
      <div className="aif-message-gate-body">
      {data.gate && <>
        <p className="aif-muted aif-small">Заявленный результат из чата. Актуальность отчёта для текущих файлов проверяет владелец workflow.</p>
        {data.gate.blockers.length ? <details className="group min-w-0" open>
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-xs font-medium text-foreground outline-none hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90" aria-hidden="true" />
            <span>{data.gate.blocking ? 'Блокирующие проблемы' : 'Замечания из блока blockers'} · {data.gate.blockers.length}</span>
          </summary>
          <ul>{data.gate.blockers.map((b, i) => <li key={`${b.id}-${i}`}><strong>{b.id}</strong> <span className="aif-muted">· {b.severity}</span><p>{b.summary}</p>{b.file && <code>{b.file}</code>}</li>)}</ul>
        </details> : !data.gateError && <p className="aif-small">Блокирующих проблем нет.</p>}
        {data.gate.suggested_next?.reason && <p className="aif-small"><strong>{data.gate.suggested_next.command ? 'Следующий шаг: ' : 'Пояснение: '}</strong>{data.gate.suggested_next.reason}</p>}
        {!!data.gate.affected_files.length && <details className="group min-w-0">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md py-0.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90" aria-hidden="true" />
            <span>Затронутые файлы · {data.gate.affected_files.length}</span>
          </summary>
          <ul>{data.gate.affected_files.map((file, i) => <li key={i}><code>{file}</code></li>)}</ul>
        </details>}
      </>}
      {data.gateError && <p className="aif-error" role="alert">Некорректный gate: {data.gateError}</p>}
      {data.gateWarning && <p className="aif-muted aif-small" role="note">Формат ответа: {data.gateWarning}</p>}
      </div>
    </details>}
    {!!data?.items.length && (() => {
      const scored = data.items.some(i => typeof i.probability === 'number');
      const items = scored ? [...data.items].sort((a, b) => (b.probability ?? -1) - (a.probability ?? -1)) : data.items;
      const topId = scored ? items[0].id : null;
      return <><span className="aif-suggestions-label">{items.some(i => i.fromContext) ? 'Предложенные команды' : data.origin === 'plan' ? 'Следующий шаг по плану' : 'Из ответа агента'}</span><div className="aif-suggestion-list">{items.map(item => {
        const pct = typeof item.probability === 'number' ? chipPercent(item.probability) : null;
        const text = item.label ?? compactSuggestionLabel(item.command);
        const label = `${pct ? `${pct} ` : ''}${text}`;
        // "Применить всё" answers the agent's own question: it may run while the thread waits for input, and the server sends it.
        const approval = item.kind === 'improve-approval';
        const enabled = !working && item.available && (approval ? !composerBusy && data.threadState === 'awaiting_input' : !busy);
        // Only a chip that can run takes the draft along; standalone chips (/aif-commit, /aif-archive, /aif-done)
        // and server-sent approvals never absorb the user's draft text.
        const takesDraft = enabled && !approval && !STANDALONE_CHIP_COMMANDS.has(item.id) && !composer.isEmpty;
        const tooltipText = suggestionTooltip(item, { busy, takesDraft });
        return <div className="aif-suggestion-entry" key={item.id}><div className={cn('aif-suggestion', item.id === topId && 'aif-suggestion-top')}>
          <Hint text={tooltipText} side="top" align="start" className="min-w-0">
            <button type="button" className="aif-suggestion-run" disabled={!enabled}
              aria-label={takesDraft ? `${label} + ваш текст из поля` : pct ? label : undefined}
              onClick={() => void act(item.id, false)}><ActionIcon id={approval ? 'apply-improvements' : item.id} command={item.command} />{pct && <span className="aif-suggestion-score">{pct}</span>}<span className="aif-suggestion-command">{text}</span></button>
          </Hint>
          <Hint text="Убрать из предложений этого ответа" side="top">
            <button type="button" className="aif-suggestion-dismiss" disabled={working} aria-label={`Удалить предложение ${text}`} onClick={() => void act(item.id, true)}>×</button>
          </Hint>
        </div>{!item.available && <p className="aif-suggestion-reason" role="note">{item.reason}</p>}</div>;
      })}</div></>;
    })()}
    {error && <p className="aif-error" role="alert">{error}</p>}
    {notice && <p className="aif-muted aif-small" role="status">{notice}</p>}
  </section>;
}
type DraftMention = PluginComposerApi['draft']['mentions'][number];
const isLocalFactoryPill = (m: DraftMention) =>
  m.kind === 'plugin' && m.pluginId === 'aif-chat' && m.provider === 'handoff' && m.id.startsWith('factory/');
const isAifPill = (m: DraftMention) =>
  isLocalFactoryPill(m) || (m.kind === 'plugin' && m.provider === AIF_MENTION.provider && m.id === AIF_MENTION.id);
const isPreparingHandoff = (m: DraftMention) =>
  m.kind === 'plugin' && m.pluginId === 'aif-chat' && m.provider === 'handoff' && m.id.startsWith('preparing/');
const isHandoffPill = (m: DraftMention) =>
  m.kind === 'plugin' && m.pluginId === 'aif-chat' && m.provider === 'handoff' && !isLocalFactoryPill(m) && !isPreparingHandoff(m);

/** Return a copy of a composer draft with matching pills removed and later mention spans shifted left. */
function stripDraftPills(current: Pick<PluginComposerApi['draft'], 'text' | 'mentions'>, matches = isAifPill) {
  const pills = current.mentions.filter(matches).sort((a, b) => a.from - b.from);
  if (!pills.length) return { text: current.text, mentions: current.mentions, changed: false };
  let text = '';
  let pos = 0;
  for (const m of pills) { text += current.text.slice(pos, m.from); pos = Math.max(pos, m.to); }
  text += current.text.slice(pos);
  const shift = (at: number) => pills.reduce((n, m) => n + (m.to <= at ? m.to - m.from : m.from < at ? at - m.from : 0), 0);
  return {
    text,
    mentions: current.mentions.filter(m => !matches(m)).map(m => ({ ...m, from: m.from - shift(m.from), to: m.to - shift(m.to) })),
    changed: true,
  };
}

/** Drop our mode pill(s) from the draft, shifting later mentions left. */
function removeModePills(composer: PluginComposerApi, matches = isAifPill) {
  composer.replace(current => {
    const stripped = stripDraftPills(current, matches);
    return stripped.changed ? { text: stripped.text, mentions: stripped.mentions } : current;
  });
}

function researchStage(research?: Pick<Research, 'explore' | 'grilling'>) {
  return research?.explore ? (research.grilling ? 'Explore + Grilling' : 'Explore') : 'Планирование';
}

type ScopeEnvHint = { environmentId?: string; hostId?: string; path?: string; folderId?: string };

function composerEnvHint(env: NonNullable<PluginComposerApi['selection']>['environment'] | undefined): ScopeEnvHint {
  if (!env) return {};
  if (env.type === 'reuse') return cleanRpcObject({ environmentId: env.environmentId });
  if (env.type === 'host') {
    const path = env.workspace.type === 'unmanaged' && env.workspace.path ? env.workspace.path : undefined;
    return cleanRpcObject({ hostId: env.hostId, path });
  }
  if (env.type === 'provider') {
    const hostId = env.machine?.type === 'existing' ? env.machine.hostId : undefined;
    const inputs = env.inputs && typeof env.inputs === 'object' && !Array.isArray(env.inputs) ? env.inputs as Record<string, unknown> : null;
    const path = env.environmentProviderId === 'project-checkout' && typeof inputs?.path === 'string' && inputs.path ? inputs.path : undefined;
    const folderId = env.environmentProviderId === 'section' && typeof inputs?.folderId === 'string' && inputs.folderId ? inputs.folderId : undefined;
    return cleanRpcObject({ hostId, path, folderId });
  }
  return {};
}

const aifModeInput = (threadId: string | null, projectId: string | null, hint: ScopeEnvHint = {}) =>
  cleanRpcObject(threadId ? { threadId } : projectId ? { projectId, ...hint } : {});

const newThreadEnvHints = new Map<string, ScopeEnvHint>();
const newThreadEnvListeners = new Set<() => void>();
function setNewThreadEnvHint(projectId: string, hint: ScopeEnvHint) {
  const cleaned = cleanRpcObject(hint);
  const prev = newThreadEnvHints.get(projectId);
  if (JSON.stringify(prev ?? {}) === JSON.stringify(cleaned)) return;
  newThreadEnvHints.set(projectId, cleaned);
  for (const listener of newThreadEnvListeners) listener();
}

function WorkflowModeSection({ threadId, target, showHints = false }: { threadId?: string; target?: SettingsTarget; showHints?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const lock = useActionLock();
  const scopeInput = resolveSettingsInput(threadId, target);
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'workflowMode', input: scopeInput, enabled: !!(scopeInput.threadId || scopeInput.projectId) });
  const handoffQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffMode',
    input: cleanRpcObject({ threadId: threadId ?? '' }),
    enabled: !!threadId,
  });
  const [error, setError] = useState('');
  const [confirmMode, setConfirmMode] = useState<WorkflowMode | null | undefined>(undefined);
  const data = query.data;
  if (!data) return null;
  const liveHandoffMode = threadId ? handoffQuery.data?.mode : undefined;
  const handoffRunning = liveHandoffMode === 'active' || liveHandoffMode === 'grilling';
  const scopeTitle = data.scopeLevel === 'section'
    ? (data.scopeLabel ? `Раздел «${data.scopeLabel}»` : 'Текущий раздел')
    : (data.scopeLabel ? `Проект «${data.scopeLabel}»` : 'Текущий проект');
  const modes: { value: WorkflowMode; label: string; hint: string }[] = [
    { value: 'off', label: 'Выкл', hint: 'обычный чат без автовыбора' },
    { value: 'aif', label: 'AI Factory', hint: 'ручное ведение задач (/aif-plan → /aif-implement)' },
    { value: 'handoff', label: 'Handoff', hint: threadId ? 'активен в этом треде; новые треды стартуют в Handoff' : 'новые треды стартуют в Handoff' },
  ];
  async function applyMode(mode: WorkflowMode | null, stopActiveHandoff = false) {
    await lock.runLocked(`workflow-mode:${mode ?? 'inherit'}`, async () => {
      setError('');
      try {
        if (stopActiveHandoff && threadId) {
          await rpc.call('stopHandoff', cleanRpcObject({
            threadId,
            toAif: mode === 'aif',
            remember: true,
          }));
          if (mode !== 'aif') {
            await rpc.call('setWorkflowMode', cleanRpcObject({ ...scopeInput, mode }));
          }
        } else {
          await rpc.call('setWorkflowMode', cleanRpcObject({ ...scopeInput, mode }));
        }
        setConfirmMode(undefined);
        await query.refetch();
        if (threadId) await handoffQuery.refetch();
      } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    });
  }
  function choose(mode: WorkflowMode | null) {
    const nextEffective = mode === null ? data!.projectMode : mode;
    if (threadId && handoffRunning && nextEffective !== 'handoff') {
      setConfirmMode(mode);
      return;
    }
    void applyMode(mode, false);
  }
  const activeShortHint = modes.find(m => m.value === data.mode)?.hint ?? '';
  const scopeLine = data.scopeLevel === 'section' && data.inherited
    ? `${scopeTitle} · наследуется от проекта (${modes.find(m => m.value === data.projectMode)?.label ?? data.projectMode})`
    : `${scopeTitle} · ${activeShortHint}`;
  const resetAction = data.scopeLevel === 'section' && !data.inherited
    ? <button type="button" disabled={lock.busy} onClick={() => choose(null)}
        className="cursor-pointer text-xs font-medium text-primary hover:underline disabled:pointer-events-none disabled:opacity-50">Как в проекте</button>
    : undefined;
  return <Section label="Режим работы" title="Режим работы" aside={resetAction}>
    <SegmentedControl value={data.mode} translate="no"
      options={[{ value: 'off', label: 'Выкл' }, { value: 'aif', label: 'AI Factory' }, { value: 'handoff', label: 'Handoff' }]}
      onChange={m => choose(m)} ariaLabel="Режим работы по умолчанию" disabled={lock.busy || liveHandoffMode === 'stopping'} />
    <p className="m-0 text-xs text-muted-foreground">{scopeLine}</p>
    {showHints && <p className="m-0 text-[11px] leading-snug text-primary/80">Режим запоминается для проекта или раздела и подставляется в новые треды.</p>}
    {error && <Callout tone="error" role="alert">{error}</Callout>}
    {confirmMode !== undefined && <Dialog open onOpenChange={open => { if (!open) setConfirmMode(undefined); }}><DialogContent>
      <DialogTitle>Остановить активный Handoff?</DialogTitle>
      <p className="m-0 text-xs text-muted-foreground">В этом треде сейчас выполняется цикл Handoff. Остановить его и переключить режим?</p>
      <DialogFooter>
        <Button variant="outline" disabled={lock.busy} onClick={() => setConfirmMode(undefined)}>Продолжить Handoff</Button>
        <Button disabled={lock.busy} onClick={() => void applyMode(confirmMode, true)}>Остановить и переключить</Button>
      </DialogFooter>
    </DialogContent></Dialog>}
  </Section>;
}

/** Composer action: toggles the project-wide AI Factory mode; opens the tab when the project has no AI Factory. */
function FactoryIcon({ className = 'size-4' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" aria-hidden="true">
    <path d="M3 21V11l5 3V11l5 3V11l5 3V4h3v17z" /><path d="M7 18h2M12 18h2" />
  </svg>;
}

function HandoffIcon({ className = 'size-4' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    <path d="M5 20.8v-2.5c-1.3-1.6-2-3.1-2-5.3V7.5a1 1 0 0 1 2 0V5a1 1 0 0 1 2 0v.8a1 1 0 0 1 2 0v7.4l.7-1.7c.5-1.3 2.1-.7 1.8.6l-1 4.3c-.2 1-.7 1.9-1.4 2.6v1.8Z" />
    <path transform="translate(24 0) scale(-1 1)" d="M5 20.8v-2.5c-1.3-1.6-2-3.1-2-5.3V7.5a1 1 0 0 1 2 0V5a1 1 0 0 1 2 0v.8a1 1 0 0 1 2 0v7.4l.7-1.7c.5-1.3 2.1-.7 1.8.6l-1 4.3c-.2 1-.7 1.9-1.4 2.6v1.8Z" />
  </svg>;
}

function newHandoffId(composer: PluginComposerApi) {
  const marker = composer.draft.mentions.find(isHandoffPill);
  return marker?.kind === 'plugin' && marker.id.startsWith('draft/') ? marker.id.slice(6) : '';
}

// The banner and toolbar are separate slots of the same draft.
const newHandoffChanges = new Map<string, { operation?: string; draft?: HandoffDraft; selection?: Promise<void>; wake?: () => void; autoScope?: string; autoArmedScope?: string }>();
const newHandoffListeners = new Set<() => void>();
function emitNewHandoff() {
  for (const listener of newHandoffListeners) listener();
}

function useNewHandoff(composer: PluginComposerApi) {
  const rpc = useRpc<typeof rpcContract>();
  const lock = useActionLock();
  const projectId = composer.scope.kind === 'new-thread' ? composer.scope.projectId : null;
  const mentionId = newHandoffId(composer);
  const key = composer.key;
  const snapshot = composer.draft;
  const submitting = composer.isSubmitting;
  const ownOperation = useRef<string | undefined>(undefined);
  const [, setVersion] = useState(0);
  useEffect(() => {
    const onChange = () => setVersion(v => v + 1);
    newHandoffListeners.add(onChange);
    return () => { newHandoffListeners.delete(onChange); };
  }, []);
  const cached = newHandoffChanges.get(key)?.draft;
  const activeOp = newHandoffChanges.get(key)?.operation;
  const id = cached?.projectId === projectId ? cached.id : mentionId;
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffDraft',
    input: cleanRpcObject({ projectId: projectId ?? '', id: mentionId }),
    enabled: !!projectId && !!mentionId && cached?.id !== mentionId,
  });
  const draft = cached?.projectId === projectId
    ? cached
    : query.data?.projectId === projectId && query.data?.id === mentionId
      ? query.data
      : null;
  const envHintForReset = projectId ? composerEnvHint(composer.selection?.environment) : {};
  const envHintResetKey = JSON.stringify(envHintForReset);
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
  }, [projectId, envHintResetKey]);

  useEffect(() => {
    if (!projectId) return;
    const unsubscribe = composer.onSubmitted(() => {
      const changes = newHandoffChanges.get(key);
      newHandoffChanges.delete(key);
      changes?.wake?.();
      composer.setInputLock?.(false);
      emitNewHandoff();
    });
    return () => {
      unsubscribe();
      const changes = newHandoffChanges.get(key);
      if (!changes?.operation || changes.operation !== ownOperation.current) return;
      const operation = changes.operation;
      delete changes.operation;
      changes.wake?.();
      composer.setInputLock?.(false);
      removeModePills(composer, m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id === operation);
    };
  }, [composer, key, projectId]);

  useEffect(() => {
    if (!projectId || submitting) return;
    const changes = newHandoffChanges.get(key);
    changes?.wake?.();
    if (snapshot.mentions.some(m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id !== activeOp)) {
      removeModePills(composer, m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id !== activeOp);
    }
    const stripped = stripDraftPills(snapshot, m => isHandoffPill(m) || isPreparingHandoff(m));
    const hasContent = !!stripped.text.trim() || !!snapshot.attachments.length;
    if (activeOp) {
      const prepMarker = snapshot.mentions.find(isPreparingHandoff);
      if (hasContent && (!prepMarker || prepMarker.kind !== 'plugin' || prepMarker.id !== activeOp)) {
        const label = 'Подготовка Handoff';
        const head = '@' + label;
        composer.replace(current => {
          if (current.mentions.some(m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id === activeOp)
            && !current.mentions.some(isHandoffPill)) return current;
          const clean = stripDraftPills(current, m => isHandoffPill(m) || isPreparingHandoff(m));
          return {
            text: head + clean.text,
            mentions: [
              { kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: activeOp, label, from: 0, to: head.length },
              ...clean.mentions.map(m => ({ ...m, from: m.from + head.length, to: m.to + head.length })),
            ],
          };
        });
      } else if (!hasContent && (prepMarker || snapshot.mentions.some(isHandoffPill))) {
        removeModePills(composer, m => isHandoffPill(m) || isPreparingHandoff(m));
      }
      return;
    }
    const expectedId = draft ? 'draft/' + draft.id : '';
    const needed = !!expectedId && hasContent;
    const marker = snapshot.mentions.find(isHandoffPill);
    if (marker && (!needed || marker.kind !== 'plugin' || marker.id !== expectedId)) {
      // Keep a restored mention while its draft query is still loading.
      if (!mentionId || cached?.projectId === projectId || !query.isLoading) {
        if (needed) {
          composer.replace(current => {
            if (current.mentions.some(m => isHandoffPill(m) && m.kind === 'plugin' && m.id === expectedId)) return current;
            const clean = stripDraftPills(current, isHandoffPill);
            return {
              text: '@Handoff' + clean.text,
              mentions: [
                { kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: expectedId, label: 'Handoff', from: 0, to: 8 },
                ...clean.mentions.map(m => ({ ...m, from: m.from + 8, to: m.to + 8 })),
              ],
            };
          });
        } else {
          removeModePills(composer, isHandoffPill);
        }
      }
    } else if (needed && !marker) {
      composer.replace(current => {
        if (current.mentions.some(m => isHandoffPill(m) && m.kind === 'plugin' && m.id === expectedId)) return current;
        return {
          text: '@Handoff' + current.text,
          mentions: [
            { kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: expectedId, label: 'Handoff', from: 0, to: 8 },
            ...current.mentions.map(m => ({ ...m, from: m.from + 8, to: m.to + 8 })),
          ],
        };
      });
    }
  }, [activeOp, cached?.projectId, composer, draft, key, mentionId, projectId, query.isLoading, snapshot, submitting]);

  async function change(on: boolean, research?: Partial<Research>, toAif = false): Promise<boolean> {
    if (!projectId || composer.isSubmitting) return false;
    const result = await lock.runLocked(`new-handoff:${on ? 'on' : 'off'}`, async () => {
      const changes = newHandoffChanges.get(key) ?? {};
      if (draft && !changes.draft) changes.draft = draft;
      const prevDraftId = id;
      const operation = 'preparing/' + crypto.randomUUID();
      changes.wake?.();
      changes.operation = operation;
      ownOperation.current = operation;
      newHandoffChanges.set(key, changes);
      emitNewHandoff();
      const isOwner = () => newHandoffChanges.get(key)?.operation === operation &&
        composer.scope.kind === 'new-thread' && composer.scope.projectId === projectId;
      async function isCurrent() {
        while (isOwner() && composer.isSubmitting) await new Promise<void>(resolve => { changes.wake = resolve; });
        const currentCached = newHandoffChanges.get(key)?.draft;
        const currentId = currentCached?.projectId === projectId ? currentCached.id : newHandoffId(composer);
        return isOwner() && currentId === prevDraftId;
      }
      setError('');
      composer.setInputLock?.(true);
      try {
        if (!on) {
          if (!prevDraftId) return false;
          await rpc.call('cancelHandoffDraft', cleanRpcObject({ projectId, id: prevDraftId })).catch(() => {});
          if (!await isCurrent()) return false;
          removeModePills(composer, m => isHandoffPill(m) || isPreparingHandoff(m));
          if (toAif) removeModePills(composer, isAifPill);
          delete changes.draft;
          return true;
        }
        const selected = composer.selection;
        if (!selected?.providerId) throw new Error('Выберите провайдера и модель для Handoff.');
        const previous: HandoffSelection | null = draft?.previous ?? (selected.model ? {
          providerId: selected.providerId,
          model: selected.model,
          reasoningLevel: selected.reasoningLevel ?? null,
          serviceTier: selected.serviceTier ?? null,
        } : null);
        const envHint = composerEnvHint(selected.environment);
        const next = await rpc.call('prepareHandoffDraft', cleanRpcObject({
          projectId,
          previous,
          environmentId: envHint.environmentId,
          hostId: envHint.environmentId ? undefined : envHint.hostId,
          folderId: envHint.environmentId ? undefined : envHint.folderId,
          path: envHint.environmentId ? undefined : envHint.path,
          research: research ? { ...draft?.research, ...research } : undefined,
        }));
        if (!await isCurrent()) return false;
        changes.draft = next;
        removeModePills(composer, isAifPill);
        return true;
      } catch (e) {
        if (isOwner()) setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        if (changes.operation === operation) {
          delete changes.operation;
          delete changes.wake;
          composer.setInputLock?.(false);
        }
        if (ownOperation.current === operation) ownOperation.current = undefined;
        removeModePills(composer, m => isPreparingHandoff(m) && m.kind === 'plugin' && m.id === operation);
        emitNewHandoff();
      }
    });
    return result === true;
  }

  return { on: !!projectId && !!id, draft, busy: lock.busy, error, change };
}

function NewHandoffCard() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const lock = useActionLock();
  const compact = useIsCompactViewport();
  const { on, draft, busy, error, change } = useNewHandoff(composer);
  const [planError, setPlanError] = useState('');
  const projectId = composer.scope.kind === 'new-thread' ? composer.scope.projectId : null;
  const envHint = projectId ? composerEnvHint(composer.selection?.environment) : {};
  const envHintKey = JSON.stringify(envHint);
  useEffect(() => {
    setPlanError('');
  }, [projectId, envHintKey]);
  const settingsInput = cleanRpcObject({ projectId: projectId ?? '', ...envHint, scope: 'project' as const });
  const settingsQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffSettings',
    input: settingsInput,
    enabled: on && !!projectId,
  });
  if (!on) return null;
  const environment = composer.selection?.environment;
  const environmentId = environment?.type === 'reuse' ? environment.environmentId : null;
  const hostId = envHint.hostId ?? null;
  const planMode = settingsQuery.data?.effective.planMode ?? null;
  const cardBusy = busy || lock.busy;
  return (
    <section
      aria-label="Run Handoff"
      className={cn('flex min-w-0 flex-col gap-1.5 rounded-xl border border-primary/25 bg-card text-sm shadow-xs', compact ? 'px-2.5 py-1.5' : 'px-3 py-2.5')}
      aria-live="polite"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-5 shrink-0 place-items-center rounded-md text-white" style={{ background: '#8B2D8B' }}>
            <HandoffIcon className="size-3" />
          </span>
          <strong
            className="truncate text-[13px] font-semibold leading-snug text-foreground"
            title={draft ? `Handoff · ${researchStage(draft.research)}` : 'Handoff'}
          >
            {draft ? 'Handoff · ' + researchStage(draft.research) : 'Handoff'}
          </strong>
        </div>
        <button
          type="button"
          aria-label="Отменить черновик Handoff"
          disabled={cardBusy}
          onClick={() => void lock.runLocked('cancel-draft', () => change(false))}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {draft?.offered && (
        <fieldset className="m-0 min-w-0 border-0 p-0" disabled={cardBusy}>
          <ResearchControls
            thread
            value={draft.research}
            environmentId={environmentId}
            hostId={hostId}
            disabled={cardBusy}
            change={patch => void change(true, patch)}
          />
        </fieldset>
      )}
      {planMode && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-1.5">
          <span className="text-xs text-muted-foreground">Уровень плана</span>
          <SegmentedControl
            compact
            translate="no"
            value={planMode}
            options={[{ value: 'fast', label: 'Lite' }, { value: 'full', label: 'Full' }]}
            ariaLabel="Уровень плана Handoff"
            disabled={cardBusy || !settingsQuery.data?.permissions.canEditPlanMode}
            onChange={nextMode => void lock.runLocked('draft-plan-mode', async () => {
              if (!projectId) return;
              setPlanError('');
              try {
                await rpc.call('setHandoffSettings', cleanRpcObject({
                  projectId,
                  ...envHint,
                  scope: 'project' as const,
                  patch: { planMode: nextMode },
                }));
                await settingsQuery.refetch();
              } catch (e) {
                setPlanError(e instanceof Error ? e.message : String(e));
              }
            })}
          />
        </div>
      )}
      {(error || planError) && <Callout tone="error" role="alert">{error || planError}</Callout>}
    </section>
  );
}

type HandoffPipelineStepId = 'explore' | 'plan' | 'implement' | 'verify' | 'review' | 'done';

function buildHandoffPipelineSteps(run: HandoffRunView): Array<{ id: HandoffPipelineStepId; label: string }> {
  const showExplore = run.exploreEnabled || run.status === 'grilling';
  const showVerify = run.runPostVerify || Boolean(run.verifyOnly) || run.status === 'verify' || run.block?.blockedFromStatus === 'verify';
  const showReview = !run.skipReview || run.status === 'review' || run.block?.blockedFromStatus === 'review';
  if (run.verifyOnly) {
    return [
      ...(showVerify ? [{ id: 'verify' as const, label: 'Проверка' }] : []),
      ...(showReview ? [{ id: 'review' as const, label: 'Ревью' }] : []),
      { id: 'done' as const, label: 'Готово' },
    ];
  }
  return [
    ...(showExplore ? [{ id: 'explore' as const, label: 'Исследование' }] : []),
    { id: 'plan' as const, label: 'План' },
    { id: 'implement' as const, label: 'Код' },
    ...(showVerify ? [{ id: 'verify' as const, label: 'Проверка' }] : []),
    ...(showReview ? [{ id: 'review' as const, label: 'Ревью' }] : []),
    { id: 'done' as const, label: 'Готово' },
  ];
}

function workerStageToPipelineStepId(stage: string): HandoffPipelineStepId {
  switch (stage) {
    case 'explore':
    case 'grilling':
      return 'explore';
    case 'planner':
    case 'plan-checker':
    case 'improver':
    case 'fast-fix':
      return 'plan';
    case 'verifier':
    case 'verify-fix':
      return 'verify';
    case 'reviewer':
    case 'review-security':
    case 'security-sidecar':
    case 'review-gate':
      return 'review';
    case 'implementer':
    case 'implementer-rework':
    case 'rework':
    case 'implementer_checklist_sync':
    case 'commit':
    default:
      return 'implement';
  }
}

function statusToPipelineStepId(
  status: HandoffUiStatus,
  block: HandoffBlockInfo | null,
  run: HandoffRunView,
): HandoffPipelineStepId {
  if (status === 'blocked_external') {
    return statusToPipelineStepId(block?.blockedFromStatus ?? 'planning', null, run);
  }
  switch (status) {
    case 'grilling':
      return 'explore';
    case 'backlog':
    case 'planning':
    case 'improve':
    case 'plan_ready':
      return 'plan';
    case 'implementing':
      return 'implement';
    case 'verify':
      return 'verify';
    case 'review':
      return 'review';
    case 'done':
    case 'verified':
      return 'done';
    case 'stopped': {
      if (run.block?.blockedFromStatus) {
        return statusToPipelineStepId(run.block.blockedFromStatus, null, run);
      }
      const lastStage = run.activeWorkers.at(-1)?.stage ?? run.completedSources.at(-1)?.stage ?? null;
      if (lastStage) return workerStageToPipelineStepId(lastStage);
      if (run.checklistProgress && run.checklistProgress.completed > 0) return 'implement';
      if (run.exploreEnabled) return 'explore';
      return 'plan';
    }
  }
}

export function handoffPipelinePosition(run: HandoffRunView): {
  steps: Array<{ id: HandoffPipelineStepId; label: string }>;
  activeIndex: number;
  allDone: boolean;
} {
  const steps = buildHandoffPipelineSteps(run);
  if (run.status === 'verified') {
    return { steps, activeIndex: Math.max(0, steps.length - 1), allDone: true };
  }
  const targetStepId = statusToPipelineStepId(run.status, run.block, run);
  const idx = steps.findIndex(s => s.id === targetStepId);
  return {
    steps,
    activeIndex: idx >= 0 ? idx : 0,
    allDone: false,
  };
}

const handoffStageLabels: Record<HandoffUiStatus, string> = {
  grilling: 'Исследование',
  backlog: 'Подготовка',
  planning: phaseNames.plan,
  improve: 'Улучшение плана',
  plan_ready: 'План готов',
  implementing: 'Реализация',
  verify: 'Проверка',
  review: 'Ревью',
  blocked_external: 'Пауза',
  done: 'Готово',
  verified: 'Подтверждено',
  stopped: 'Остановлен',
};

const handoffChipStageLabels: Record<string, string> = {
  explore: 'Исследование',
  grilling: 'Исследование',
  planner: 'Планировщик',
  'plan-checker': 'Проверка плана',
  'fast-fix': 'Правка плана',
  improver: 'Улучшение плана',
  implementer: 'Код',
  'coder-worker': 'Кодер',
  'research-worker': 'Разведчик',
  'verify-worker': 'Верификация',
  'review-worker': 'Ревью',
  'sub-worker': 'Воркер',
  'implementer-rework': 'Код (доработка)',
  rework: 'Код (доработка)',
  implementer_checklist_sync: 'Синхронизация плана',
  verifier: 'Верификация',
  'verify-fix': 'Фикс верификации',
  reviewer: 'Ревью',
  'review-security': 'Безопасность',
  'security-sidecar': 'Безопасность',
  'review-gate': 'Review Gate',
  commit: 'Коммит',
};

const manualReviewReasonLabels: Record<'new_blockers_after_rework' | 'malformed_review_output_fallback' | 'max_iterations', string> = {
  new_blockers_after_rework: 'После доработки появились новые блокирующие замечания.',
  malformed_review_output_fallback: 'Ревьюер вернул неструктурированный отчёт — требуется ручная проверка.',
  max_iterations: 'Достигнут лимит итераций автоматического ревью.',
};

function formatWorkerChipPresentation(
  chip: HandoffWorkerChip,
  index: number,
  all: readonly HandoffWorkerChip[],
): { label: string; title: string } {
  const baseStage =
    handoffChipStageLabels[chip.stage]
    ?? (chip.role in roleNames ? roleNames[chip.role as HandoffRoleKey] : chip.stage || chip.role);

  let label: string;
  if (chip.stage === 'coder-worker') {
    const rawTask = chip.taskLabel?.trim() ?? '';
    const numMatch = /^(?:Task\s+#?|#)?(\d+(?:\.\d+)*)\b/i.exec(rawTask);
    if (numMatch) {
      label = `${baseStage} #${numMatch[1]}`;
    } else if (rawTask) {
      label = `${baseStage} · ${rawTask}`;
    } else {
      const sameIdx = all.slice(0, index + 1).filter(c => c.stage === chip.stage && c.parentThreadId === chip.parentThreadId).length;
      label = `${baseStage} #${sameIdx}`;
    }
  } else if (chip.stage === 'research-worker') {
    const siblings = all.filter(c => c.stage === chip.stage && c.parentThreadId === chip.parentThreadId);
    const sameIdx = all.slice(0, index + 1).filter(c => c.stage === chip.stage && c.parentThreadId === chip.parentThreadId).length;
    label = siblings.length > 1 ? `${baseStage} #${sameIdx}` : baseStage;
  } else {
    const sameStage = all.filter(
      c => c.stage === chip.stage && (c.parentThreadId ?? null) === (chip.parentThreadId ?? null),
    );
    const occurrence = all
      .slice(0, index + 1)
      .filter(c => c.stage === chip.stage && (c.parentThreadId ?? null) === (chip.parentThreadId ?? null)).length;
    const taskPart = chip.taskLabel && chip.taskLabel !== chip.stage && chip.taskLabel !== chip.role
      ? chip.taskLabel
      : null;
    if (sameStage.length > 1) {
      label = `${baseStage} #${occurrence}`;
    } else if (taskPart) {
      label = `${baseStage} · ${taskPart}`;
    } else {
      label = baseStage;
    }
  }

  const fullSummary = [
    label,
    chip.stage === 'research-worker' && chip.taskLabel ? chip.taskLabel : null,
    chip.modelLabel,
  ].filter(Boolean).join(' · ');
  const title = [
    chip.threadId ? `Открыть фоновый тред ${chip.threadId}` : 'Фоновый воркер',
    fullSummary,
    chip.state === 'cancelled' ? 'отменён' : chip.state === 'failed' ? 'ошибка' : null,
    chip.reason ? `(${chip.reason})` : null,
  ].filter(Boolean).join(' · ');
  return { label, title };
}

function handoffActivityHint(run: HandoffRunView): string | null {
  if (run.paused && run.status !== 'blocked_external' && run.status !== 'verified' && run.status !== 'stopped') {
    return 'Цикл Handoff поставлен на паузу — нажмите «Возобновить», чтобы продолжить.';
  }
  if (run.status === 'done' && (run.commit?.status === 'pending' || run.commit?.status === 'running')) {
    return 'Создаётся коммит изменений в фоновом треде. После завершения результат подтвердится автоматически.';
  }
  switch (run.status) {
    case 'grilling':
      return run.grillingAwaitingReply || run.question || run.grillingStallKind
        ? null
        : 'Исследователь уточняет требования перед планированием.';
    case 'backlog':
      return 'Координатор подготавливает рабочую ветку и запускает планировщик.';
    case 'planning':
      return 'Планировщик составляет план в фоновом треде.';
    case 'improve':
      return 'Этап Improve проверяет пробелы и усиливает план в фоне.';
    case 'plan_ready':
      if (run.planChecking) return 'Проверка плана (plan-checker) выполняется в фоновом треде…';
      return run.autoMode ? 'План проверен (plan-checker) — передаю в реализацию.' : null;
    case 'implementing':
      if (run.checklistProgress) {
        return `Выполняется реализация по плану (${run.checklistProgress.completed}/${run.checklistProgress.total} задач)…`;
      }
      if (run.activeWorkers.length > 1) {
        return `Выполняются задачи параллельно (${run.activeWorkers.length}) в фоне.`;
      }
      return 'Выполняется реализация по плану в фоновом треде…';
    case 'verify':
      return run.verifyFixAttempt > 0
        ? 'Фиксер устраняет замечания верификации в фоне…'
        : 'Верификатор проверяет реализацию (/aif-verify)…';
    case 'review':
      return run.manualReview?.required ? null : 'Независимое ревью кода выполняется в фоне…';
    default:
      return null;
  }
}

function formatRetryCountdown(retryAfter: string | null, nowMs: number): string | null {
  if (!retryAfter) return null;
  const targetMs = Date.parse(retryAfter);
  if (!Number.isFinite(targetMs)) return `Следующий автоповтор: ${retryAfter}`;
  const timeStr = new Date(targetMs).toLocaleTimeString('ru');
  const diffSec = Math.ceil((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return `Автоповтор готов (${timeStr})`;
  return `Автоповтор через ${diffSec} с (${timeStr})`;
}

function HandoffOriginBeaconCard({
  link,
  threadId,
  onImported,
}: {
  link: HandoffLinkedRunView;
  threadId: string;
  onImported: () => void;
}) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const lock = useActionLock();
  const [importError, setImportError] = useState('');
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const linkKey = `${link.handoffThreadId}:${link.updatedAt}`;
  useEffect(() => {
    setImportError('');
  }, [threadId, link.handoffThreadId, link.updatedAt]);

  const commitInProgress = link.commitStatus === 'pending' || link.commitStatus === 'running';
  const isVerified = link.status === 'verified';
  const isFinished = isVerified || (link.status === 'done' && !link.needsAttention && !commitInProgress);
  const isStopped = link.status === 'stopped';
  const canDismiss = isVerified || isStopped;
  if (canDismiss && dismissedKey === linkKey) return null;

  const isRunning = !isFinished && !isStopped && !link.needsAttention && !link.stopping;
  const stageLabel = handoffStageLabels[link.status] ?? link.status;
  const progressText = link.checklistProgress ? ` (${link.checklistProgress.completed}/${link.checklistProgress.total})` : '';

  const headline = link.stopping
    ? 'Handoff останавливается…'
    : commitInProgress
      ? 'Handoff создаёт коммит…'
      : link.needsAttention
        ? (() => {
            const baseReason = link.attentionReason ?? stageLabel;
            const countSuffix =
              link.blockingCount > 0 && !/\(\d+/.test(baseReason) && !/\d+\s+замечан/i.test(baseReason)
                ? ` (${link.blockingCount} ${pluralRu(link.blockingCount, 'замечание', 'замечания', 'замечаний')})`
                : '';
            return `Handoff ждёт решения · ${baseReason}${countSuffix}`;
          })()
        : isFinished
          ? (link.verifyOnly ? `Handoff проверил план · ${stageLabel}` : `Handoff завершил план · ${stageLabel}`)
          : isStopped
            ? 'Handoff остановлен'
            : link.verifyOnly
              ? `Проверка плана в Handoff · ${stageLabel}`
              : `Handoff в работе · ${stageLabel}${progressText}`;

  const openLabel = link.needsAttention
    ? 'Перейти к решению'
    : isFinished
      ? 'Открыть отчёт'
      : 'Открыть рядом';

  const cardSurfaceClass = link.needsAttention
    ? 'border-amber-500/45 bg-amber-500/5'
    : isFinished
      ? 'border-emerald-500/40 bg-card'
      : isStopped || link.stopping
        ? 'border-border bg-card'
        : 'border-primary/25 bg-card';

  const iconBg = link.needsAttention
    ? '#D97706'
    : isFinished
      ? '#10B981'
      : isStopped || link.stopping
        ? '#6B7280'
        : '#8B2D8B';

  const showImport = link.canImportSummary && (!link.needsAttention || Boolean(link.summary?.trim()));
  const importIsPrimary = showImport && !link.needsAttention && !link.importedAt;
  const wrapBtn = 'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left';
  const metaSummary = [
    link.planTitle,
    link.checklistProgress ? `${link.checklistProgress.completed}/${link.checklistProgress.total}` : null,
    link.branchName ? `ветка ${link.branchName}` : null,
  ].filter(Boolean).join(' · ');

  async function importSummary() {
    await lock.runLocked('handoff-import-summary', async () => {
      setImportError('');
      try {
        await rpc.call('handoffImportSummary', {
          threadId,
          handoffThreadId: link.handoffThreadId,
        });
        toast.success('Итог Handoff перенесён в этот чат.');
        onImported();
      } catch (e) {
        setImportError(e instanceof Error ? e.message : String(e));
      }
    });
  }

  return (
    <section
      aria-label="Связанный запуск Handoff"
      aria-live="polite"
      className={cn('flex min-w-0 flex-col gap-1.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-xs', cardSurfaceClass)}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            className="grid size-8 shrink-0 place-items-center rounded-lg text-white"
            style={{ background: iconBg }}
          >
            <HandoffIcon className="size-4" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              {(isRunning || commitInProgress) && (
                <span className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" aria-hidden="true" />
              )}
              <strong className="truncate text-[13px] font-semibold leading-snug text-foreground" title={headline}>
                {headline}
              </strong>
            </span>
            <span className="truncate text-[11px] text-muted-foreground" title={link.planPath}>
              {metaSummary}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {showImport && link.importedAt && (
            <span className="inline-flex items-center rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
              ✓ В чате
            </span>
          )}
          {showImport && (
            <Button
              type="button"
              size="sm"
              className={wrapBtn}
              variant={importIsPrimary ? 'default' : 'outline'}
              disabled={lock.busy}
              onClick={() => void importSummary()}
            >
              {lock.busy ? 'Переношу…' : link.importedAt ? 'Обновить итог' : 'Забрать итог в этот чат'}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className={wrapBtn}
            variant={link.needsAttention ? 'default' : 'outline'}
            onClick={() => navigate.toThread(link.handoffThreadId, { split: true })}
          >
            {openLabel}
            <Icon
              name="ExternalLink"
              className={cn('ml-1 size-3 shrink-0', link.needsAttention ? 'opacity-85' : 'text-muted-foreground')}
              aria-hidden="true"
            />
          </Button>
          {canDismiss && (
            <button
              type="button"
              aria-label="Скрыть карточку связанного Handoff"
              onClick={() => setDismissedKey(linkKey)}
              className="aif-icon-touch inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Icon name="X" className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {importError && <Callout tone="error" role="alert">{importError}</Callout>}
    </section>
  );
}

function HandoffRunCard() {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const lock = useActionLock();
  const compact = useIsCompactViewport();
  const composer = useComposer();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : '';

  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const [readyComment, setReadyComment] = useState('');
  const [outcomeComment, setOutcomeComment] = useState('');
  const [commitOnApprove, setCommitOnApprove] = useState(false);
  const [reviewComment, setReviewComment] = useState('');
  const [recoveryComment, setRecoveryComment] = useState('');
  const [confirmDestructiveId, setConfirmDestructiveId] = useState<string | null>(null);
  const [rolePickerOpen, setRolePickerOpen] = useState(false);
  const [pendingRoleSelection, setPendingRoleSelection] = useState<HandoffSelection | null | undefined>(undefined);
  const [retryNowMs, setRetryNowMs] = useState(() => Date.now());
  const [dismissedRunKey, setDismissedRunKey] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [runMetaOpen, setRunMetaOpen] = useState(false);
  const [expandedCoderGroups, setExpandedCoderGroups] = useState<Record<string, boolean>>({});
  const [mergeNotice, setMergeNotice] = useState('');
  const [error, setError] = useState('');
  const prevNeedsDecisionRef = useRef(false);
  const countdownRefetchedRef = useRef<string | null>(null);

  const modeInput = cleanRpcObject({ threadId });
  const modeQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffMode', input: modeInput, enabled: !!threadId });
  const statusQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffStatus', input: modeInput, enabled: !!threadId });
  const mode = modeQuery.data;
  const run = statusQuery.data ?? null;
  const originLinkQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffOriginLink',
    input: modeInput,
    enabled: !!threadId && (!run || run.status === 'stopped') && mode?.mode !== 'armed',
  });
  const originLink = originLinkQuery.data ?? null;
  const aifModeQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'aifMode',
    input: modeInput,
    enabled: !!threadId && (mode?.mode === 'stopped' || run?.status === 'stopped' || run?.status === 'verified'),
  });

  const blockSettingsQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffSettings',
    input: cleanRpcObject({ threadId, scope: 'task' as const }),
    enabled: !!threadId && run?.status === 'blocked_external' && Boolean(run.block?.canSwitchModel),
  });

  const prevRunIdRef = useRef<string | undefined>(run?.id);

  useEffect(() => {
    setExpandedOverride(null);
    setReadyComment('');
    setOutcomeComment('');
    setCommitOnApprove(false);
    setReviewComment('');
    setRecoveryComment('');
    setConfirmDestructiveId(null);
    setRolePickerOpen(false);
    setPendingRoleSelection(undefined);
    setDismissedRunKey(null);
    setTimelineOpen(false);
    setRunMetaOpen(false);
    setExpandedCoderGroups({});
    setMergeNotice('');
    setError('');
    prevNeedsDecisionRef.current = false;
    countdownRefetchedRef.current = null;
  }, [threadId]);

  useEffect(() => {
    if (prevRunIdRef.current === run?.id) return;
    prevRunIdRef.current = run?.id;
    setReadyComment('');
    setReviewComment('');
    setOutcomeComment('');
    setRecoveryComment('');
    setMergeNotice('');
    setExpandedCoderGroups({});
    setExpandedOverride(null);
    prevNeedsDecisionRef.current = false;
  }, [run?.id]);

  useEffect(() => {
    setConfirmDestructiveId(null);
    setRolePickerOpen(false);
    setPendingRoleSelection(undefined);
    setError('');
  }, [run?.status, run?.revision, run?.block?.errorCategory, run?.block?.failedRole]);

  useEffect(() => {
    if (run?.status === 'done' && run.commit && !run.commit.sha) {
      setCommitOnApprove(Boolean(run.commit.defaultOnApprove));
    }
  }, [run?.id, run?.status, run?.commit?.defaultOnApprove, run?.commit?.sha]);

  const retryAfterValue = run?.block?.retryAfter ?? null;
  const autoReworkAtValue = run?.status === 'review' && run.manualReview?.required ? (run.manualReview.autoReworkAt ?? null) : null;
  const countdownTarget = retryAfterValue ?? autoReworkAtValue;
  useEffect(() => {
    if (!countdownTarget) {
      countdownRefetchedRef.current = null;
      return;
    }
    const targetMs = Date.parse(countdownTarget);
    const tick = () => {
      const now = Date.now();
      setRetryNowMs(now);
      if (Number.isFinite(targetMs) && now >= targetMs && countdownRefetchedRef.current !== countdownTarget) {
        countdownRefetchedRef.current = countdownTarget;
        void Promise.all([statusQuery.refetch(), modeQuery.refetch()]);
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [countdownTarget]); // eslint-disable-line react-hooks/exhaustive-deps

  const commitInProgress = Boolean(
    (run?.status === 'done' || run?.status === 'verified') &&
      (run.commit?.status === 'pending' || run.commit?.status === 'running'),
  );
  const commitFailed = Boolean(
    (run?.status === 'done' || run?.status === 'verified') && run.commit?.status === 'failed',
  );
  const isPausedStage = Boolean(
    run?.paused && !run.stopping && run.status !== 'blocked_external' && run.status !== 'verified' && run.status !== 'stopped',
  );
  const recoveryFixRunning = run?.recoveryFix?.state === 'running';
  const grillingWaiting = Boolean(
    run?.status === 'grilling' && (run.grillingAwaitingReply || Boolean(run.question) || run.grillingStallKind !== null),
  );
  const needsDecision = !!(run && !run.stopping && (
    run.status === 'blocked_external'
    || isPausedStage
    || (run.status === 'done' && !commitInProgress)
    || (run.status === 'plan_ready' && !run.autoMode && !run.planChecking)
    || (run.status === 'review' && run.manualReview?.required)
    || grillingWaiting
  ));
  const isRunningInBg = !!(run && !run.stopping && !isPausedStage && (
    recoveryFixRunning
    || commitInProgress
    || (!needsDecision && ['grilling', 'backlog', 'planning', 'improve', 'plan_ready', 'implementing', 'verify', 'review'].includes(run.status))
  ));

  // Auto-expand the card (including on compact mobile screens) whenever user attention becomes required.
  useEffect(() => {
    if (needsDecision && !prevNeedsDecisionRef.current) {
      setExpandedOverride(true);
    }
    prevNeedsDecisionRef.current = needsDecision;
  }, [needsDecision]);

  // Safety-net periodic refresh while background work / stopping / commit is active.
  useEffect(() => {
    if (!threadId || (!isRunningInBg && !run?.stopping && !commitInProgress)) return;
    const id = window.setInterval(() => {
      void Promise.all([statusQuery.refetch(), modeQuery.refetch()]);
    }, 10_000);
    return () => window.clearInterval(id);
  }, [threadId, isRunningInBg, run?.stopping, commitInProgress]); // eslint-disable-line react-hooks/exhaustive-deps

  const draft = composer.draft;
  useEffect(() => {
    if (!mode || !threadId) return;
    const id = threadId + '/' + mode.activation;
    const marker = draft.mentions.find(isHandoffPill);
    const content = marker ? draft.text.slice(0, marker.from) + draft.text.slice(marker.to) : draft.text;
    const needed = mode.mode === 'armed' && (!!content.trim() || !!draft.attachments.length);
    if (marker && (!needed || marker.kind !== 'plugin' || marker.id !== id)) {
      removeModePills(composer, isHandoffPill);
    } else if (needed && !marker) {
      composer.replace(current => ({
        text: '@Handoff' + current.text,
        mentions: [
          { kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id, label: 'Handoff', from: 0, to: 8 },
          ...current.mentions.map(m => ({ ...m, from: m.from + 8, to: m.to + 8 })),
        ],
      }));
    }
  }, [composer, draft, mode, threadId]);

  if (!threadId) return null;
  const queryError = modeQuery.error?.message || statusQuery.error?.message || '';
  if (originLink && (!run || run.status === 'stopped') && mode?.mode !== 'armed') {
    return (
      <HandoffOriginBeaconCard
        link={originLink}
        threadId={threadId}
        onImported={() => void originLinkQuery.refetch()}
      />
    );
  }
  if (mode?.mode === 'off' && mode.reason && !run) {
    return <Callout tone="error" role="alert">{mode.reason}</Callout>;
  }
  if (!run && (!mode || mode.mode === 'off' || mode.mode === 'stopped')) {
    return queryError ? (
      <Callout tone="error" role="alert">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{queryError}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void Promise.all([statusQuery.refetch(), modeQuery.refetch()])}>
            Повторить
          </Button>
        </div>
      </Callout>
    ) : null;
  }
  if (run && mode?.mode === 'off' && (run.status === 'verified' || run.status === 'stopped')) {
    return null;
  }
  if (aifModeQuery.data?.on && (!run || run.status === 'stopped' || run.status === 'verified')) {
    return null;
  }
  const terminalDismissKey = run && (run.status === 'verified' || run.status === 'stopped') ? `${run.id}:${run.status}:${run.revision}` : null;
  if (terminalDismissKey && dismissedRunKey === terminalDismissKey) {
    return null;
  }

  const stageLabel = run
    ? (run.status === 'grilling' && mode?.research ? researchStage(mode.research) : handoffStageLabels[run.status])
    : mode?.research && mode.mode === 'armed'
      ? researchStage(mode.research)
      : undefined;

  const expanded = expandedOverride !== null ? expandedOverride : (needsDecision || !compact);
  const wrapBtn = 'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left';

  type PillTone = 'live' | 'accent' | 'warning' | 'muted';
  const statusPill: { label: string; tone: PillTone; pulse: boolean } | null = (() => {
    if (!run) return mode?.mode === 'armed' ? { label: 'Готов к запуску', tone: 'accent', pulse: false } : null;
    if (run.stopping) return { label: 'Останавливается…', tone: 'muted', pulse: false };
    if (recoveryFixRunning) return { label: 'Исправляет в фоне', tone: 'live', pulse: true };
    if (isPausedStage) return { label: 'На паузе', tone: 'warning', pulse: false };
    switch (run.status) {
      case 'blocked_external':
        return { label: 'Пауза · нужно решение', tone: 'warning', pulse: false };
      case 'done':
        if (commitInProgress) return { label: 'Создаётся коммит…', tone: 'live', pulse: true };
        if (commitFailed) return { label: 'Ошибка коммита', tone: 'warning', pulse: false };
        return { label: 'Готово', tone: 'accent', pulse: false };
      case 'verified':
        if (commitInProgress) return { label: 'Создаётся коммит…', tone: 'live', pulse: true };
        if (commitFailed) return { label: 'Ошибка коммита', tone: 'warning', pulse: false };
        return { label: 'Подтверждено', tone: 'muted', pulse: false };
      case 'stopped':
        return { label: 'Остановлен', tone: 'muted', pulse: false };
      case 'plan_ready':
        if (run.planChecking) return { label: 'Проверка плана…', tone: 'live', pulse: true };
        return run.autoMode
          ? { label: 'Работает в фоне', tone: 'live', pulse: true }
          : { label: 'План готов · ждёт решения', tone: 'accent', pulse: false };
      case 'review':
        return run.manualReview?.required
          ? { label: 'Ждёт решения', tone: 'warning', pulse: false }
          : { label: `Работает в фоне · Review ${run.reviewIterationCount}/${run.maxReviewIterations}`, tone: 'live', pulse: true };
      case 'verify':
        return run.verifyFixAttempt > 0
          ? { label: `Работает в фоне · Fix ${run.verifyFixAttempt}/${Math.max(1, run.verifyMaxFixAttempts)}`, tone: 'live', pulse: true }
          : { label: 'Работает в фоне', tone: 'live', pulse: true };
      case 'grilling':
        return grillingWaiting
          ? { label: 'Ждёт ответа', tone: 'muted', pulse: false }
          : { label: 'Работает в фоне', tone: 'live', pulse: true };
      case 'backlog':
        return { label: 'Запуск…', tone: 'live', pulse: true };
      default:
        return {
          label: run.activeWorkers.length > 1 ? `В фоне: ${run.activeWorkers.length}` : 'Работает в фоне',
          tone: 'live',
          pulse: true,
        };
    }
  })();

  const pipeline = run ? handoffPipelinePosition(run) : null;
  const activityHint = run && !run.stopping && !recoveryFixRunning ? handoffActivityHint(run) : null;
  const grillingGuidance = run?.status === 'grilling' ? handoffGrillingGuidance(run.grillingStallKind) : null;
  const blockGuidance = run?.status === 'blocked_external' && run.block ? handoffBlockGuidance(run.block) : null;

  async function submitTaskEvent(
    actionId: string,
    event: 'start_implementation' | 'fast_fix' | 'request_replanning' | 'approve_done' | 'request_changes' | 'complete_review' | 'request_review_changes' | 'retry_from_blocked' | 'resume_paused' | 'request_verify_rework',
    comment: string | null,
    commitFlag = false,
    onSuccess?: () => void,
  ) {
    if (!run) return;
    await lock.runLocked(actionId, async () => {
      setError('');
      try {
        await rpc.call('handoffTaskEvent', cleanRpcObject({
          threadId,
          taskId: run.id,
          revision: run.revision,
          event,
          comment,
          commitOnApprove: commitFlag,
        }));
        onSuccess?.();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        await Promise.all([statusQuery.refetch(), modeQuery.refetch()]);
      }
    });
  }

  async function startFreshHandoffCycle() {
    await lock.runLocked('restart-handoff-cycle', async () => {
      const selected = composer.selection;
      if (!selected?.providerId) {
        setError('Для нового цикла Handoff выберите провайдера и модель в поле ввода.');
        return;
      }
      setError('');
      try {
        await rpc.call('enableHandoff', cleanRpcObject({
          threadId,
          forceNew: true,
          previous: selected.model ? {
            providerId: selected.providerId,
            model: selected.model,
            reasoningLevel: selected.reasoningLevel ?? null,
            serviceTier: selected.serviceTier ?? null,
          } : null,
        }));
        setDismissedRunKey(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        await Promise.all([modeQuery.refetch(), statusQuery.refetch()]);
      }
    });
  }

  async function reattachStoppedHandoffTask() {
    await lock.runLocked('reattach-handoff-task', async () => {
      const selected = composer.selection;
      setError('');
      try {
        await rpc.call('enableHandoff', cleanRpcObject({
          threadId,
          forceNew: false,
          previous: selected?.providerId && selected.model ? {
            providerId: selected.providerId,
            model: selected.model,
            reasoningLevel: selected.reasoningLevel ?? null,
            serviceTier: selected.serviceTier ?? null,
          } : null,
        }));
        setDismissedRunKey(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        await Promise.all([modeQuery.refetch(), statusQuery.refetch()]);
      }
    });
  }

  async function triggerStopHandoff() {
    await lock.runLocked('stop_handoff', async () => {
      setError('');
      try {
        await rpc.call('stopHandoff', cleanRpcObject({ threadId, toAif: false }));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        await Promise.all([modeQuery.refetch(), statusQuery.refetch()]);
      }
    });
  }

  async function submitGrillingReply(actionId: string, promptText: string) {
    await lock.runLocked(actionId, async () => {
      setError('');
      const savedDraft = composer.draft.text || composer.draft.mentions.length
        ? { text: composer.draft.text, mentions: composer.draft.mentions }
        : null;
      try {
        flushSync(() => composer.replace({ text: promptText, mentions: [] }));
        await composer.submit({ experimental_mode: 'queue-if-active' });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (savedDraft) composer.replace(savedDraft);
      }
    });
  }

  const isReviewAttention = Boolean(
    run && run.status === 'review' && run.manualReview?.required && !run.stopping && !isPausedStage,
  );
  const isAmberCard = Boolean(
    isReviewAttention || (run && (run.status === 'blocked_external' || isPausedStage || commitFailed)),
  );
  const canStopRun = Boolean(
    run &&
    !run.stopping &&
    run.status !== 'verified' &&
    run.status !== 'stopped' &&
    (run.status !== 'done' || commitInProgress),
  );
  const showHeaderStop = canStopRun && isRunningInBg;
  const showFooterStop = canStopRun && !showHeaderStop && !isReviewAttention && (run?.status !== 'blocked_external' || recoveryFixRunning || !blockGuidance);

  const canHandoffMerge = Boolean(
    run &&
    !run.stopping &&
    (run.status === 'verified' || run.status === 'done') &&
    !commitInProgress &&
    !commitFailed &&
    !recoveryFixRunning &&
    run.branchName &&
    run.baseBranch &&
    run.branchName !== run.baseBranch &&
    (run.aheadOfBase ?? 0) > 0,
  );

  const composerBusyForMerge = Boolean(composer.isRunning || composer.isSubmitting);

  async function triggerHandoffMerge() {
    if (!canHandoffMerge || composerBusyForMerge || !run || !run.branchName || !run.baseBranch) return;
    await lock.runLocked('handoff_merge_to_base', async () => {
      setError('');
      setMergeNotice('');
      try {
        const res = await rpc.call('mergeToBase', cleanRpcObject({
          threadId,
          sourceBranch: run.branchName!,
          baseBranch: run.baseBranch!,
          push: true,
        }));
        if (!res.ok) {
          setError(res.error || `Не удалось слить ${run.branchName} в ${run.baseBranch}.`);
        } else if (res.alreadyUpToDate) {
          if (res.pushError) {
            const msg = `Ветка ${run.branchName} уже слита в ${run.baseBranch} локально, но push не удался: ${res.pushError}`;
            setError(msg);
            toast.error(msg);
          } else {
            const msg = res.pushed
              ? `Ветка ${run.baseBranch} уже актуальна и отправлена на origin.`
              : `Ветка ${run.branchName} уже слита в ${run.baseBranch}.`;
            setMergeNotice(msg);
            toast.success(msg);
          }
        } else if (res.pushed) {
          const shaPart = res.mergeCommitSha ? ` (${res.mergeCommitSha.slice(0, 7)})` : '';
          const checkoutPart = res.checkedOutBaseBranch ? ` · текущая ветка теперь ${run.baseBranch}` : '';
          const msg = `Ветка ${run.branchName} слита в ${run.baseBranch}${shaPart} и отправлена на origin${checkoutPart}.`;
          setMergeNotice(msg);
          toast.success(msg);
        } else {
          const checkoutPart = res.checkedOutBaseBranch ? ` (текущая ветка теперь ${run.baseBranch})` : '';
          const msg = `Слито локально в ${run.baseBranch}${checkoutPart}, но push не удался: ${res.pushError || 'проверьте доступ к origin'}`;
          setError(msg);
          toast.error(msg);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        await Promise.all([statusQuery.refetch(), modeQuery.refetch()]);
      }
    });
  }

  const totalStepsCount = run ? run.completedSources.length + run.activeWorkers.length : 0;
  const elapsedLabel = (() => {
    if (!run) return null;
    const earliest = run.startedAt
      ?? [...run.completedSources, ...run.activeWorkers].reduce<number | null>((min, w) => {
        if (w.startedAt == null) return min;
        return min === null ? w.startedAt : Math.min(min, w.startedAt);
      }, null);
    if (earliest == null) return null;
    const isTerminal = run.status === 'verified' || run.status === 'stopped';
    const endMs = isTerminal
      ? [...run.completedSources].reduce<number | null>((max, w) => {
          if (w.endedAt == null) return max;
          return max === null ? w.endedAt : Math.max(max, w.endedAt);
        }, null) ?? retryNowMs
      : retryNowMs;
    return formatElapsedDuration(earliest, endMs);
  })();

  const progressPct = (() => {
    if (!run) return null;
    if (run.checklistProgress && run.checklistProgress.total > 0 && run.status === 'implementing') {
      return Math.min(100, Math.max(0, (run.checklistProgress.completed / run.checklistProgress.total) * 100));
    }
    if (isRunningInBg && pipeline && pipeline.steps.length > 1) {
      return Math.min(100, Math.max(8, ((pipeline.activeIndex + 0.5) / pipeline.steps.length) * 100));
    }
    return null;
  })();

  return (
    <section
      aria-label="Run Handoff"
      className={cn(
        'flex min-w-0 flex-col rounded-xl border bg-card text-sm shadow-xs',
        isAmberCard ? 'border-amber-500/45' : 'border-primary/25',
        compact ? 'gap-1.5 px-2.5 py-2' : 'gap-2 px-3.5 py-2.5',
      )}
      aria-live="polite"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-[5.5rem] items-center gap-1.5 sm:gap-2">
          <span
            className="grid size-6 shrink-0 place-items-center rounded-md text-white"
            style={{ background: isAmberCard ? '#D97706' : '#8B2D8B' }}
          >
            <HandoffIcon className="size-3.5" />
          </span>
          <strong
            className="truncate text-[13px] font-semibold leading-snug text-foreground"
            title={stageLabel ? 'Handoff · ' + stageLabel : 'Handoff'}
          >
            {stageLabel ? 'Handoff · ' + stageLabel : 'Handoff'}
          </strong>
          {!compact && run && (
            run.status === 'review' ? (
              <span className="shrink-0 rounded-full border border-border/80 bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                Раунд {Math.max(1, run.reviewIterationCount)}/{run.maxReviewIterations}
              </span>
            ) : (
              <span className="shrink-0 rounded-full border border-border/80 bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {run.plannerMode === 'fast' ? 'Lite' : 'Full'} · {run.autoMode ? 'Авто' : 'По шагам'}
              </span>
            )
          )}
        </div>
        <div className="flex min-w-0 items-center gap-1 sm:gap-1.5">
          {statusPill && (
            <span
              title={statusPill.label}
              className={cn(
                'inline-flex min-w-0 max-w-[9rem] shrink items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums sm:max-w-none sm:px-2.5',
                statusPill.tone === 'live'
                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
                  : statusPill.tone === 'warning'
                    ? 'border border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-400'
                    : statusPill.tone === 'accent'
                      ? 'bg-primary/15 text-primary'
                      : 'bg-muted text-muted-foreground',
              )}
            >
              {statusPill.pulse && <span className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" aria-hidden="true" />}
              {isReviewAttention && <Icon name="AlertTriangle" className="size-3 shrink-0" aria-hidden="true" />}
              <span className="truncate">{statusPill.label}</span>
            </span>
          )}
          {showHeaderStop && (
            <button
              type="button"
              aria-label="Остановить Handoff"
              title="Остановить Handoff"
              disabled={lock.busy || run?.stopping}
              onClick={() => void triggerStopHandoff()}
              className={cn(
                'inline-flex shrink-0 cursor-pointer items-center rounded-md border border-border bg-background text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50',
                compact ? 'aif-icon-touch size-6 justify-center px-0' : 'h-6 gap-1 px-2',
              )}
            >
              <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-[2px] border border-current" />
              {!compact && <span>Стоп</span>}
            </button>
          )}
          <button
            type="button"
            aria-label="Обновить статус Handoff"
            title="Обновить статус Handoff"
            disabled={statusQuery.isFetching || modeQuery.isFetching}
            onClick={() => void Promise.all([statusQuery.refetch(), modeQuery.refetch()])}
            className="aif-icon-touch inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          >
            <span
              className={cn(
                'inline-flex',
                (statusQuery.isFetching || modeQuery.isFetching) && 'animate-spin motion-reduce:animate-none',
              )}
              aria-hidden="true"
            >
              <Icon name="RotateCcw" className="size-3" />
            </span>
          </button>
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? 'Свернуть панель Handoff' : 'Развернуть панель Handoff'}
            onClick={() => setExpandedOverride(prev => !(prev !== null ? prev : (needsDecision || !compact)))}
            className="aif-icon-touch inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {expanded && (
        <>
          {run && pipeline && pipeline.steps.length > 0 && (
            <ol
              aria-label="Этапы Handoff"
              className={cn(
                'm-0 flex shrink-0 list-none items-center gap-1 p-0 text-[11px]',
                compact ? 'flex-nowrap overflow-x-auto overflow-y-hidden pb-0.5' : 'flex-wrap',
              )}
            >
              {pipeline.steps.map((step, i) => {
                const done = pipeline.allDone || i < pipeline.activeIndex;
                const activeStep = !pipeline.allDone && i === pipeline.activeIndex;
                const stepSuffix =
                  step.id === 'implement' && run.checklistProgress && run.checklistProgress.total > 0 && (activeStep || done)
                    ? ` · ${run.checklistProgress.completed}/${run.checklistProgress.total}`
                    : step.id === 'review' && activeStep && isReviewAttention && (run.manualReview?.blockingFindings.length ?? 0) > 0
                      ? ` · ${run.manualReview!.blockingFindings.length}`
                      : '';
                const isAmberStep = activeStep && (isReviewAttention || run.status === 'blocked_external' || isPausedStage || commitFailed);
                return (
                  <li
                    key={step.id}
                    aria-current={activeStep ? 'step' : undefined}
                    className="inline-flex shrink-0 items-center gap-1"
                  >
                    {i > 0 && <span className="text-muted-foreground/45 select-none" aria-hidden="true">›</span>}
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 leading-tight tabular-nums',
                        activeStep
                          ? isAmberStep
                            ? 'border border-amber-500/40 bg-amber-500/12 font-semibold text-amber-700 dark:text-amber-400'
                            : run.status === 'stopped'
                              ? 'bg-muted font-medium text-muted-foreground'
                              : 'border border-primary/25 bg-primary/12 font-semibold text-primary'
                          : done
                            ? 'text-muted-foreground'
                            : 'text-muted-foreground/50',
                      )}
                    >
                      {done && <span className="text-emerald-600 dark:text-emerald-400" aria-hidden="true">✓</span>}
                      {activeStep && isAmberStep && <Icon name="AlertTriangle" className="size-3 shrink-0" aria-hidden="true" />}
                      {activeStep && !isAmberStep && isRunningInBg && (
                        <span className="inline-block size-1.5 animate-pulse rounded-full bg-primary motion-reduce:animate-none" aria-hidden="true" />
                      )}
                      <span>{step.label}{stepSuffix}</span>
                    </span>
                  </li>
                );
              })}
            </ol>
          )}

          {run && progressPct !== null && (
            <Progress aria-label="Прогресс Handoff" value={progressPct} className="h-1 shrink-0 bg-muted" />
          )}

          <div className={cn('flex min-w-0 flex-col gap-1.5 [&>*]:shrink-0', compact ? 'max-h-[42dvh] overflow-y-auto overscroll-contain pt-0.5' : 'max-h-[45dvh] overflow-y-auto overscroll-contain')}>
          {mode?.reason && !grillingGuidance && !blockGuidance && (
            <span className="break-words text-xs text-muted-foreground">{mode.reason}</span>
          )}
          {run?.recentError && !grillingGuidance && !blockGuidance && run.recentError !== mode?.reason && (
            <Callout tone="error" role="alert">{run.recentError}</Callout>
          )}

          {mode?.mode === 'armed' && mode.research?.offered && (
            <fieldset className="m-0 grid min-w-0 border-0 p-0" disabled={lock.busy}>
              <ResearchControls
                thread
                value={mode.research}
                environmentId={mode.research.environmentId}
                disabled={lock.busy}
                change={patch => {
                  if (!mode.activation) return;
                  void lock.runLocked('set-thread-research', async () => {
                    setError('');
                    try {
                      await rpc.call('setThreadResearch', cleanRpcObject({ threadId, activation: mode.activation!, patch }));
                      await modeQuery.refetch();
                    } catch (e) {
                      setError(e instanceof Error ? e.message : String(e));
                    }
                  });
                }}
              />
            </fieldset>
          )}
          {mode?.mode === 'armed' && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                {mode.resumableTask
                  ? 'В этом треде есть остановленная задача — можно вернуть её или отправить новую.'
                  : mode.research?.explore === false
                    ? 'Отправьте задачу для планирования.'
                    : 'Отправьте задачу для исследования.'}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {mode.resumableTask && (
                  <Button
                    type="button"
                    size="sm"
                    className={wrapBtn}
                    disabled={lock.busy}
                    onClick={() => void reattachStoppedHandoffTask()}
                  >
                    {lock.activeActionId === 'reattach-handoff-task'
                      ? 'Возвращаю…'
                      : `Вернуть задачу · ${handoffStageLabels[mode.resumableTask.status as HandoffUiStatus] ?? mode.resumableTask.status}`}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={wrapBtn}
                  disabled={lock.busy}
                  onClick={() => void triggerStopHandoff()}
                >
                  Выключить Handoff
                </Button>
              </div>
            </div>
          )}

          {run && (
            <>
              {run.stopping && (
                <p className="m-0 text-xs text-muted-foreground">Останавливаю активных исполнителей…</p>
              )}

              {activityHint && <p className="m-0 text-xs text-muted-foreground">{activityHint}</p>}

              {isPausedStage && run.permittedActions.includes('resume_paused') && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    className={wrapBtn}
                    disabled={lock.busy}
                    onClick={() => void submitTaskEvent('resume_paused', 'resume_paused', null)}
                  >
                    {lock.activeActionId === 'resume_paused' ? 'Возобновляю…' : 'Возобновить'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={wrapBtn}
                    disabled={lock.busy}
                    onClick={() => void startFreshHandoffCycle()}
                  >
                    {lock.activeActionId === 'restart-handoff-cycle' ? 'Запускаю…' : 'Новый цикл Handoff'}
                  </Button>
                </div>
              )}

              {run.status === 'grilling' && !run.stopping && (run.grillingAwaitingReply || run.question) && (
                <span className="text-xs text-muted-foreground">Ответьте на вопросы исследования выше, чтобы перейти к планированию.</span>
              )}

              {grillingGuidance && (
                <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/35 p-2">
                  <strong className="text-xs font-medium text-foreground">{grillingGuidance.title}</strong>
                  <p className="m-0 text-xs leading-snug text-muted-foreground">{grillingGuidance.summary}</p>
                  <div role="group" aria-label="Быстрые ответы для интервью" className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      disabled={lock.busy || composer.isSubmitting}
                      onClick={() => void submitGrillingReply(
                        'grilling-finish',
                        grillingGuidance.kind === 'invalid_brief_json'
                          ? 'Исправь ошибку в блоке handoff-brief и выведи корректный итоговый блок handoff-brief с JSON.'
                          : 'Заверши интервью и выведи итоговый блок handoff-brief с JSON, чтобы перейти к планированию.',
                      )}
                    >
                      {grillingGuidance.primaryLabel}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={lock.busy || composer.isSubmitting}
                      onClick={() => void submitGrillingReply('grilling-continue', 'Продолжи интервью')}
                    >
                      {grillingGuidance.secondaryLabel}
                    </Button>
                  </div>
                </div>
              )}

              {run.activeWorkers.length > 0 && (
                <ol
                  aria-label="Активные исполнители"
                  className="m-0 flex shrink-0 list-none flex-col divide-y divide-border/70 overflow-hidden rounded-lg border border-border/80 bg-background/60 p-0"
                >
                  {run.activeWorkers.map((w, flatIndex) => {
                    const { label, title } = formatWorkerChipPresentation(w, flatIndex, run.activeWorkers);
                    const modelDisplay = resolveWorkerModelDisplay(w);
                    const hasBranch = Boolean(w.worktree || w.stage === 'coder-worker');
                    const dotClass = w.reason
                      ? 'bg-amber-500'
                      : 'animate-pulse bg-emerald-500 motion-reduce:animate-none';
                    const rowInner = (
                      <>
                        <span className={cn('mt-1.5 inline-block size-2 shrink-0 self-start rounded-full', dotClass)} aria-hidden="true" />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-foreground" title={label}>{label}</span>
                            {hasBranch && (
                              <span className="shrink-0 rounded border border-border/80 bg-muted/50 px-1.5 py-0 text-[10px] font-normal text-muted-foreground">
                                ветка
                              </span>
                            )}
                            {w.reason && (
                              <span className="truncate text-[11px] font-normal text-muted-foreground" title={w.reason}>· {w.reason}</span>
                            )}
                          </span>
                          {modelDisplay && (
                            <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                              <ProviderIcon
                                providerKind="agent"
                                provider={modelDisplay.providerIcon}
                                className="size-3.5 shrink-0"
                                aria-hidden
                              />
                              <span className="truncate font-medium text-foreground/80">{modelDisplay.modelLabel}</span>
                            </span>
                          )}
                        </span>
                        {w.threadId && (
                          <Icon name="ExternalLink" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        )}
                      </>
                    );
                    return (
                      <li key={w.attemptId} className="min-w-0">
                        {w.threadId ? (
                          <button
                            type="button"
                            title={title}
                            onClick={() => navigate.toThread(w.threadId!, { split: true })}
                            className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-muted/50 outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          >
                            {rowInner}
                          </button>
                        ) : (
                          <div title={title} className="flex w-full items-center gap-2.5 px-3 py-2">
                            {rowInner}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>
              )}

              {run.status === 'plan_ready' && !run.autoMode && !run.planChecking && !run.stopping && !isPausedStage && (
                <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/25 p-2">
                  <Input
                    aria-label="Комментарий к плану"
                    placeholder="Уточнение к плану…"
                    disabled={lock.busy}
                    value={readyComment}
                    onChange={e => setReadyComment(e.target.value)}
                  />
                  <div className="flex flex-wrap items-center gap-1.5">
                    {run.permittedActions.includes('start_implementation') && (
                      <Button
                        type="button"
                        size="sm"
                        className={wrapBtn}
                        disabled={lock.busy}
                        onClick={() => void submitTaskEvent('start_implementation', 'start_implementation', null, false, () => setReadyComment(''))}
                      >
                        {lock.activeActionId === 'start_implementation' ? 'Запускаю…' : 'Начать реализацию'}
                      </Button>
                    )}
                    {run.permittedActions.includes('fast_fix') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={wrapBtn}
                        disabled={lock.busy || !readyComment.trim()}
                        onClick={() => void submitTaskEvent('fast_fix', 'fast_fix', readyComment.trim(), false, () => setReadyComment(''))}
                      >
                        {lock.activeActionId === 'fast_fix' ? 'Исправляю план…' : 'Исправить план (Fast Fix)'}
                      </Button>
                    )}
                    {run.permittedActions.includes('request_replanning') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={wrapBtn}
                        disabled={lock.busy || !readyComment.trim()}
                        onClick={() => void submitTaskEvent('request_replanning', 'request_replanning', readyComment.trim(), false, () => setReadyComment(''))}
                      >
                        {lock.activeActionId === 'request_replanning' ? 'Перепланирую…' : 'Вернуть на планирование'}
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {isReviewAttention && run.manualReview && (() => {
                const gatePills = buildReviewGatePills(run);
                return (
                  <div className="flex flex-col gap-2">
                    {gatePills.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Результаты проверок">
                        {gatePills.map(pill => {
                          const pillIcon = pill.id === 'verify'
                            ? 'CircleCheck'
                            : pill.id === 'security'
                              ? 'SecurityCheck'
                              : 'GitPullRequest';
                          const pillClass = cn(
                            'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors',
                            pill.tone === 'pass'
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                              : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
                            pill.threadId && 'cursor-pointer hover:opacity-85',
                          );
                          return pill.threadId ? (
                            <button
                              key={pill.id}
                              type="button"
                              onClick={() => navigate.toThread(pill.threadId!, { split: true })}
                              className={pillClass}
                            >
                              <Icon name={pillIcon} className="size-3 shrink-0" aria-hidden="true" />
                              <span>{pill.label}</span>
                              <Icon name="ExternalLink" className="size-2.5 shrink-0 opacity-75" aria-hidden="true" />
                            </button>
                          ) : (
                            <span key={pill.id} className={pillClass}>
                              <Icon name={pillIcon} className="size-3 shrink-0" aria-hidden="true" />
                              <span>{pill.label}</span>
                            </span>
                          );
                        })}
                      </div>
                    )}

                    {run.manualReview.blockingFindings.length > 0 ? (
                      <div className="flex flex-col gap-2 rounded-lg border border-amber-500/35 border-l-[3px] border-l-amber-500 bg-amber-500/6 px-3 py-2.5 text-xs">
                        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
                          {run.manualReview.blockingFindings.map(finding => {
                            const parsed = parseFindingPresentation(finding.text);
                            return (
                              <li key={finding.id} className="flex min-w-0 flex-col gap-0.5">
                                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    <span className="shrink-0 rounded border border-amber-500/40 bg-amber-500/12 px-1.5 py-0 font-mono text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                                      {finding.id}
                                    </span>
                                    <strong className="min-w-0 break-words font-semibold text-foreground">{parsed.title}</strong>
                                  </span>
                                  {parsed.fileChip && (
                                    <code className="shrink-0 rounded border border-border/80 bg-background/90 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                                      {parsed.fileChip}
                                    </code>
                                  )}
                                </div>
                                {parsed.body && (
                                  <Markdown content={parsed.body} className="aif-handoff-markdown text-muted-foreground" />
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ) : (
                      <p className="m-0 text-xs font-medium text-foreground">
                        {run.manualReview.handoffReason
                          ? manualReviewReasonLabels[run.manualReview.handoffReason]
                          : 'Требуется решение по замечаниям ревью.'}
                      </p>
                    )}

                    {run.manualReview.autoReworkAt && (() => {
                      const targetMs = Date.parse(run.manualReview.autoReworkAt);
                      const remainingSec = Number.isFinite(targetMs) ? Math.max(0, Math.ceil((targetMs - retryNowMs) / 1000)) : 0;
                      const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
                      const ss = String(remainingSec % 60).padStart(2, '0');
                      const nextRound = (run.manualReview.autoReworkRoundsUsed ?? 0) + 1;
                      const maxRounds = run.manualReview.autoReworkMaxRounds ?? 1;
                      return (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-background px-3 py-1.5 text-xs text-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            <Icon name="Clock" className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                            <span>
                              Автоотправка на доработку через <strong className="tabular-nums">{mm}:{ss}</strong> · раунд {nextRound}/{maxRounds}
                            </span>
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            disabled={lock.busy}
                            onClick={() => void lock.runLocked('cancel-auto-rework', async () => {
                              setError('');
                              try {
                                await rpc.call('handoffCancelAutoRework', { threadId });
                              } catch (e) {
                                setError(e instanceof Error ? e.message : String(e));
                              } finally {
                                await statusQuery.refetch();
                              }
                            })}
                          >
                            Отменить
                          </Button>
                        </div>
                      );
                    })()}
                    {!run.manualReview.autoReworkAt && run.manualReview.autoReworkCancelled && (
                      <p className="m-0 text-xs text-muted-foreground">Автодоработка отменена — ожидается ваше решение.</p>
                    )}

                    <Input
                      aria-label="Комментарий к ревью"
                      placeholder="Комментарий кодеру…"
                      disabled={lock.busy}
                      value={reviewComment}
                      onChange={e => setReviewComment(e.target.value)}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      {run.permittedActions.includes('request_review_changes') && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={lock.busy}
                          onClick={() => void submitTaskEvent('request_review_changes', 'request_review_changes', reviewComment.trim() || null, false, () => setReviewComment(''))}
                        >
                          <Icon name="ToolCase" className="size-3.5 shrink-0" aria-hidden="true" />
                          Отправить на доработку
                        </Button>
                      )}
                      {run.permittedActions.includes('complete_review') && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={lock.busy}
                          onClick={() => void submitTaskEvent('complete_review', 'complete_review', reviewComment.trim() || null, false, () => setReviewComment(''))}
                        >
                          <Icon name="Check" className="size-3.5 shrink-0" aria-hidden="true" />
                          Принять без доработки
                        </Button>
                      )}
                      {canStopRun && (
                        <button
                          type="button"
                          disabled={lock.busy || run.stopping}
                          onClick={() => void triggerStopHandoff()}
                          className="ml-auto cursor-pointer px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                        >
                          Остановить
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}

              {run.status === 'done' && !run.stopping && (
                <div className="flex flex-col gap-2">
                  {run.summary && (
                    <div className="max-h-72 overflow-y-auto rounded-lg border border-border/60 bg-background/70 px-3 py-2">
                      <Markdown content={run.summary} className="aif-handoff-markdown" />
                    </div>
                  )}
                  {run.commit?.sha && (
                    <span className="inline-flex w-fit items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-700 dark:text-emerald-400">
                      Коммит создан · <code className="font-mono">{run.commit.sha.slice(0, 7)}</code>
                    </span>
                  )}
                  {commitFailed && (
                    <Callout tone="error" role="alert">
                      {run.commit?.error || 'Не удалось создать коммит при подтверждении.'}
                    </Callout>
                  )}
                  {!commitInProgress && (
                    <>
                      <Input
                        aria-label="Комментарий к результату"
                        placeholder="Что нужно доработать…"
                        disabled={lock.busy}
                        value={outcomeComment}
                        onChange={e => setOutcomeComment(e.target.value)}
                      />
                      {!run.commit?.sha && !commitFailed && (
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                          <Checkbox
                            checked={commitOnApprove}
                            onCheckedChange={checked => setCommitOnApprove(checked === true)}
                            disabled={lock.busy}
                            aria-label="Создать коммит при подтверждении"
                          />
                          <span>Создать коммит при подтверждении</span>
                        </label>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5">
                        {commitFailed && run.permittedActions.includes('approve_done') && (
                          <Button
                            type="button"
                            size="sm"
                            className={wrapBtn}
                            disabled={lock.busy}
                            onClick={() => void submitTaskEvent('retry_commit', 'approve_done', outcomeComment.trim() || null, true, () => setOutcomeComment(''))}
                          >
                            {lock.activeActionId === 'retry_commit' ? 'Запускаю коммит…' : 'Повторить коммит'}
                          </Button>
                        )}
                        {run.permittedActions.includes('approve_done') && (
                          <Button
                            type="button"
                            size="sm"
                            variant={commitFailed ? 'outline' : 'default'}
                            className={wrapBtn}
                            disabled={lock.busy}
                            onClick={() => void submitTaskEvent('approve_done', 'approve_done', outcomeComment.trim() || null, commitFailed ? false : commitOnApprove, () => setOutcomeComment(''))}
                          >
                            {lock.activeActionId === 'approve_done'
                              ? (commitOnApprove && !commitFailed ? 'Запускаю коммит…' : 'Подтверждаю…')
                              : commitFailed
                                ? 'Подтвердить без коммита'
                                : 'Подтвердить результат'}
                          </Button>
                        )}
                        {canHandoffMerge && run.baseBranch && (
                          <Hint text={`Слить ветку ${run.branchName} в ${run.baseBranch} и выполнить git push`}>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={wrapBtn}
                              disabled={lock.busy || composerBusyForMerge}
                              onClick={() => void triggerHandoffMerge()}
                            >
                              <Icon name="GitBranch" className="size-3.5 shrink-0" aria-hidden="true" />
                              {lock.activeActionId === 'handoff_merge_to_base'
                                ? `Сливаю в ${run.baseBranch}…`
                                : `Слить в ${run.baseBranch}`}
                            </Button>
                          </Hint>
                        )}
                        {run.permittedActions.includes('request_changes') && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={wrapBtn}
                            disabled={lock.busy || !outcomeComment.trim()}
                            onClick={() => void submitTaskEvent('request_changes', 'request_changes', outcomeComment.trim(), false, () => setOutcomeComment(''))}
                          >
                            {lock.activeActionId === 'request_changes' ? 'Отправляю…' : 'Запросить изменения'}
                          </Button>
                        )}
                        {!commitFailed && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={wrapBtn}
                            disabled={lock.busy || !run.permittedActions.includes('approve_done')}
                            onClick={() => void lock.runLocked('repeat-handoff', async () => {
                              const selected = composer.selection;
                              if (!selected?.providerId) {
                                setError('Для повтора цикла Handoff выберите провайдера и модель в поле ввода.');
                                return;
                              }
                              setError('');
                              try {
                                await rpc.call('handoffTaskEvent', cleanRpcObject({
                                  threadId,
                                  taskId: run.id,
                                  revision: run.revision,
                                  event: 'approve_done' as const,
                                  comment: null,
                                  commitOnApprove: false,
                                }));
                                try {
                                  await rpc.call('enableHandoff', cleanRpcObject({
                                    threadId,
                                    forceNew: true,
                                    previous: selected.model ? {
                                      providerId: selected.providerId,
                                      model: selected.model,
                                      reasoningLevel: selected.reasoningLevel ?? null,
                                      serviceTier: selected.serviceTier ?? null,
                                    } : null,
                                  }));
                                } catch (e) {
                                  const msg = e instanceof Error ? e.message : String(e);
                                  toast.error(`Результат подтверждён, но не удалось запустить новый цикл Handoff: ${msg}`);
                                }
                                setOutcomeComment('');
                              } catch (e) {
                                setError(e instanceof Error ? e.message : String(e));
                              } finally {
                                await Promise.all([modeQuery.refetch(), statusQuery.refetch()]);
                              }
                            })}
                          >
                            {lock.activeActionId === 'repeat-handoff' ? 'Запускаю…' : 'Повторить цикл Handoff'}
                          </Button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {run.status === 'verified' && (
                <div className="flex flex-col gap-2">
                  {run.commit?.sha && (
                    <span className="inline-flex w-fit items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-700 dark:text-emerald-400">
                      Коммит · <code className="font-mono">{run.commit.sha.slice(0, 7)}</code>
                    </span>
                  )}
                  {run.summary && (
                    <div className="max-h-72 overflow-y-auto rounded-lg border border-border/60 bg-background/70 px-3 py-2">
                      <Markdown content={run.summary} className="aif-handoff-markdown" />
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {canHandoffMerge && run.baseBranch && (
                      <Hint text={`Слить ветку ${run.branchName} в ${run.baseBranch} и выполнить git push`}>
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          className={wrapBtn}
                          disabled={lock.busy || composerBusyForMerge}
                          onClick={() => void triggerHandoffMerge()}
                        >
                          <Icon name="GitBranch" className="size-3.5 shrink-0" aria-hidden="true" />
                          {lock.activeActionId === 'handoff_merge_to_base'
                            ? `Сливаю в ${run.baseBranch}…`
                            : `Слить в ${run.baseBranch}`}
                        </Button>
                      </Hint>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={wrapBtn}
                      disabled={lock.busy}
                      onClick={() => void startFreshHandoffCycle()}
                    >
                      {lock.activeActionId === 'restart-handoff-cycle' ? 'Запускаю…' : 'Новый цикл Handoff'}
                    </Button>
                    {run.originThreadId && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={wrapBtn}
                        onClick={() => navigate.toThread(run.originThreadId!, { split: true })}
                      >
                        Вернуться в исходный чат
                        <Icon name="ExternalLink" className="ml-1 size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                      </Button>
                    )}
                    {terminalDismissKey && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setDismissedRunKey(terminalDismissKey)}
                      >
                        Скрыть
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {run.status === 'stopped' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {mode?.resumableTask && (
                    <Button
                      type="button"
                      size="sm"
                      className={wrapBtn}
                      disabled={lock.busy}
                      onClick={() => void reattachStoppedHandoffTask()}
                    >
                      {lock.activeActionId === 'reattach-handoff-task' ? 'Возвращаю…' : 'Продолжить задачу'}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={wrapBtn}
                    disabled={lock.busy}
                    onClick={() => void startFreshHandoffCycle()}
                  >
                    {lock.activeActionId === 'restart-handoff-cycle' ? 'Запускаю…' : 'Новый цикл Handoff'}
                  </Button>
                  {run.originThreadId && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={wrapBtn}
                      onClick={() => navigate.toThread(run.originThreadId!, { split: true })}
                    >
                      Вернуться в исходный чат
                      <Icon name="ExternalLink" className="ml-1 size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                    </Button>
                  )}
                  {terminalDismissKey && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setDismissedRunKey(terminalDismissKey)}
                    >
                      Скрыть
                    </Button>
                  )}
                </div>
              )}

              {run.status === 'blocked_external' && (
                <div className="flex flex-col gap-2">
                  {run.recoveryFix?.state === 'running' ? (
                    <div className="flex flex-col gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/8 p-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                          <span className="inline-block size-1.5 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" aria-hidden="true" />
                          Агент выполняет: {run.recoveryFix.label}
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {run.recoveryFix.threadId && (
                            <Hint text={`Открыть ремонтный тред ${run.recoveryFix.threadId}`} direct>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => navigate.toThread(run.recoveryFix!.threadId, { split: true })}
                              >
                                Открыть тред
                                <Icon name="ExternalLink" className="ml-1 size-3 text-muted-foreground" aria-hidden="true" />
                              </Button>
                            </Hint>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={lock.busy}
                            onClick={() => void lock.runLocked('cancel_recovery_fix', async () => {
                              setError('');
                              try {
                                await rpc.call('cancelHandoffRecoveryFix', cleanRpcObject({
                                  threadId,
                                  taskId: run.id,
                                  revision: run.revision,
                                  ...(run.recoveryFix?.id ? { fixId: run.recoveryFix.id } : {}),
                                }));
                                await Promise.all([statusQuery.refetch(), modeQuery.refetch()]);
                              } catch (e) {
                                setError(e instanceof Error ? e.message : String(e));
                              }
                            })}
                          >
                            Отменить
                          </Button>
                        </div>
                      </div>
                      <p className="m-0 text-xs text-muted-foreground">
                        После завершения Handoff автоматически продолжит работу с текущего этапа.
                      </p>
                    </div>
                  ) : (
                    <>
                      {run.recoveryFix?.state === 'failed' && (
                        <Callout tone="error" role="alert">
                          {run.recoveryFix.error ?? 'Агент не смог завершить исправление.'}
                          {run.recoveryFix.threadId && (
                            <button
                              type="button"
                              onClick={() => navigate.toThread(run.recoveryFix!.threadId, { split: true })}
                              className="ml-2 inline-flex cursor-pointer items-center underline"
                            >
                              Открыть тред
                            </button>
                          )}
                        </Callout>
                      )}
                      {blockGuidance && (() => {
                        const failedRole = run.block?.failedRole ?? 'coder';
                        const currentRoleSelection = blockSettingsQuery.data?.effective[failedRole] ?? null;
                        const effectiveRoleDraft = pendingRoleSelection !== undefined ? pendingRoleSelection : currentRoleSelection;
                        const invalidRoleDraft = effectiveRoleDraft !== null && !effectiveRoleDraft.model.trim();
                        const showRolePicker = Boolean(run.block?.canSwitchModel && (blockGuidance.highlightRolePicker || blockGuidance.expandRolePicker || rolePickerOpen));
                        const roleRowOpen = blockGuidance.expandRolePicker || rolePickerOpen;
                        const countdownText = formatRetryCountdown(blockGuidance.retryAfter, retryNowMs);
                        const canRetryBlock = Boolean(run.block?.canRetry) && run.permittedActions.includes('retry_from_blocked');

                        const handleRecoveryAction = async (action: HandoffRecoveryAction) => {
                          if (action.kind === 'switch_model') {
                            setRolePickerOpen(true);
                            return;
                          }
                          if (action.kind === 'stop_handoff') {
                            await triggerStopHandoff();
                            return;
                          }
                          if (action.kind === 'recovery_fix') {
                            if (action.destructive && confirmDestructiveId !== action.id) {
                              setConfirmDestructiveId(action.id);
                              setError('');
                              return;
                            }
                            setConfirmDestructiveId(null);
                            await lock.runLocked(action.id, async () => {
                              setError('');
                              try {
                                await rpc.call('handoffRecoveryFix', cleanRpcObject({
                                  threadId,
                                  taskId: run.id,
                                  revision: run.revision,
                                  fixKind: action.fixKind,
                                  targetPaths: action.targetPaths,
                                }));
                              } catch (e) {
                                setError(e instanceof Error ? e.message : String(e));
                              } finally {
                                await Promise.all([statusQuery.refetch(), modeQuery.refetch()]);
                              }
                            });
                            return;
                          }
                          if (action.kind === 'retry_from_blocked') {
                            setConfirmDestructiveId(null);
                            await submitTaskEvent(
                              'retry_from_blocked',
                              'retry_from_blocked',
                              recoveryComment.trim() || null,
                              false,
                              () => setRecoveryComment(''),
                            );
                            return;
                          }
                          if (action.kind === 'send_to_rework') {
                            setConfirmDestructiveId(null);
                            const reworkEvent = run.permittedActions.includes('request_verify_rework')
                              ? 'request_verify_rework'
                              : 'retry_from_blocked';
                            await submitTaskEvent(
                              'send_to_rework',
                              reworkEvent,
                              recoveryComment.trim() || 'Доработай замечания Verify и повтори проверку.',
                              false,
                              () => setRecoveryComment(''),
                            );
                          }
                        };

                        return (
                          <div className="flex flex-col gap-2 rounded-lg border border-amber-500/35 bg-amber-500/8 p-2">
                            <div className="flex flex-wrap items-baseline justify-between gap-2">
                              <strong className="text-xs font-semibold text-foreground">{blockGuidance.title}</strong>
                              <span className="text-[11px] text-muted-foreground">Роль: {blockGuidance.roleLabel}</span>
                            </div>
                            <p className="m-0 break-words text-xs leading-snug text-muted-foreground">{blockGuidance.summary}</p>
                            {countdownText && (
                              <p className="m-0 text-xs font-medium text-foreground">{countdownText}</p>
                            )}
                            {blockGuidance.hungCommand && (
                              <div className="rounded border border-border/70 bg-background/80 px-2 py-1 text-xs">
                                <span className="text-muted-foreground">Зависшая команда: </span>
                                <code className="break-all font-mono text-[11px] text-foreground">{blockGuidance.hungCommand}</code>
                              </div>
                            )}
                            {blockGuidance.dirtyFiles.length > 0 && (
                              <div className="flex flex-wrap gap-1" aria-label="Изменённые файлы">
                                {blockGuidance.dirtyFiles.map(file => {
                                  const flags = [file.staged && 'staged', file.unstaged && 'modified', file.untracked && 'untracked'].filter(Boolean).join(', ');
                                  const fileTitle = flags ? `${file.path} (${flags})` : file.path;
                                  return (
                                    <span
                                      key={file.path}
                                      title={fileTitle}
                                      className="inline-flex max-w-full items-center rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                                    >
                                      <span className="truncate" title={file.path}>{file.path}</span>
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                            {blockGuidance.gateBlockers.length > 0 && (
                              <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs">
                                {blockGuidance.gateBlockers.map(blocker => (
                                  <li key={blocker.id} className="flex flex-col gap-0.5 rounded border border-border/70 bg-background px-2.5 py-1.5">
                                    <div>
                                      <strong>[{blocker.id}]</strong> <span className="text-muted-foreground">({blocker.severity})</span>
                                      {blocker.file && <> <code className="text-[11px]">{blocker.file}</code></>}
                                    </div>
                                    <Markdown content={blocker.summary} className="aif-handoff-markdown" />
                                  </li>
                                ))}
                              </ul>
                            )}
                            {showRolePicker && (
                              <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-background/80 px-2 py-1">
                                <StageModelRow
                                  label={`Модель роли: ${roleNames[failedRole]}`}
                                  value={effectiveRoleDraft}
                                  providerDisplay={blockSettingsQuery.data?.providerDisplay}
                                  emptyLabel="По умолчанию"
                                  clearable
                                  hint={roleHelp[failedRole]}
                                  open={roleRowOpen}
                                  disabled={lock.busy}
                                  environmentId={run.environmentId || null}
                                  hostId={run.hostId || null}
                                  onToggle={() => setRolePickerOpen(v => !v)}
                                  onChange={next => setPendingRoleSelection(next)}
                                />
                                {roleRowOpen && (
                                  <div className="flex flex-wrap items-center gap-1.5 pb-1">
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant={blockGuidance.expandRolePicker ? 'default' : 'outline'}
                                      disabled={lock.busy || !canRetryBlock || invalidRoleDraft}
                                      onClick={() => {
                                        if (invalidRoleDraft) return;
                                        void lock.runLocked('save_model_and_retry', async () => {
                                          setError('');
                                          try {
                                            await rpc.call('setHandoffSettings', cleanRpcObject({
                                              threadId,
                                              scope: 'task' as const,
                                              patch: { [failedRole]: effectiveRoleDraft },
                                            }));
                                            await rpc.call('handoffTaskEvent', cleanRpcObject({
                                              threadId,
                                              taskId: run.id,
                                              revision: run.revision,
                                              event: 'retry_from_blocked' as const,
                                              comment: recoveryComment.trim() || null,
                                              commitOnApprove: false,
                                            }));
                                            setPendingRoleSelection(undefined);
                                            setRolePickerOpen(false);
                                            setRecoveryComment('');
                                          } catch (e) {
                                            setError(e instanceof Error ? e.message : String(e));
                                          } finally {
                                            await Promise.all([statusQuery.refetch(), modeQuery.refetch(), blockSettingsQuery.refetch()]);
                                          }
                                        });
                                      }}
                                    >
                                      Сохранить модель и повторить
                                    </Button>
                                  </div>
                                )}
                              </div>
                            )}
                            {blockGuidance.showCommentInput && canRetryBlock && (
                              <Input
                                aria-label="Комментарий к восстановлению"
                                placeholder={blockGuidance.commentPlaceholder ?? 'Пояснение (необязательно)'}
                                disabled={lock.busy}
                                value={recoveryComment}
                                onChange={e => setRecoveryComment(e.target.value)}
                              />
                            )}
                            <div role="group" aria-label="Варианты восстановления" className="flex flex-wrap items-center gap-1.5">
                              {blockGuidance.actions
                                .filter(action => {
                                  if (action.kind === 'switch_model' && roleRowOpen) return false;
                                  if (
                                    action.kind === 'recovery_fix' &&
                                    (action.fixKind === 'commit_dirty' || action.fixKind === 'stash_dirty' || action.fixKind === 'discard_dirty') &&
                                    blockGuidance.dirtyFiles.length === 0
                                  ) {
                                    return false;
                                  }
                                  if ((action.kind === 'retry_from_blocked' || action.kind === 'send_to_rework') && !canRetryBlock && run.revision === 0) {
                                    return false;
                                  }
                                  return true;
                                })
                                .map(action => {
                                  const awaitingConfirm = action.destructive && confirmDestructiveId === action.id;
                                  const isRetryBlocked = (action.kind === 'retry_from_blocked' || action.kind === 'send_to_rework') && !canRetryBlock;
                                  const isStopping = action.kind === 'stop_handoff' && run.stopping;
                                  const disabled = lock.busy || isRetryBlocked || isStopping;
                                  return (
                                    <Button
                                      key={action.id}
                                      type="button"
                                      size="sm"
                                      className={wrapBtn}
                                      variant={awaitingConfirm ? 'destructive' : action.primary ? 'default' : 'outline'}
                                      disabled={disabled}
                                      onClick={() => void handleRecoveryAction(action)}
                                    >
                                      {awaitingConfirm ? `Подтвердить: ${action.label}` : action.label}
                                    </Button>
                                  );
                                })}
                              {confirmDestructiveId && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={lock.busy}
                                  onClick={() => setConfirmDestructiveId(null)}
                                >
                                  Отмена
                                </Button>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                    </>
                  )}
                </div>
              )}

              {showFooterStop && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={lock.busy || run.stopping}
                    onClick={() => void triggerStopHandoff()}
                  >
                    {run.stopping ? 'Останавливается…' : 'Остановить Handoff'}
                  </Button>
                </div>
              )}

              {mergeNotice && <Callout role="status">{mergeNotice}</Callout>}

              <div className="flex flex-col gap-1.5 border-t border-border/60 pt-1.5 text-xs text-muted-foreground">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                    {totalStepsCount > 0 && (
                      <button
                        type="button"
                        aria-expanded={timelineOpen}
                        onClick={() => setTimelineOpen(v => !v)}
                        className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded py-0.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <Icon
                          name="ChevronRight"
                          className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-200', timelineOpen && 'rotate-90')}
                          aria-hidden="true"
                        />
                        <span className="shrink-0">
                          {isReviewAttention || run.status === 'done' || run.status === 'verified'
                            ? `Все шаги · ${totalStepsCount}`
                            : `Пройденные шаги · ${run.completedSources.length}`}
                        </span>
                        {!timelineOpen && !isReviewAttention && run.completedSources.length > 0 && (() => {
                          const preview = buildCompactCompletedPreview(run.completedSources);
                          return preview ? (
                            <span className="truncate font-normal text-muted-foreground/75">· {preview}</span>
                          ) : null;
                        })()}
                      </button>
                    )}
                    {run.originThreadId && (
                      <button
                        type="button"
                        aria-expanded={runMetaOpen}
                        onClick={() => setRunMetaOpen(v => !v)}
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded py-0.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <Icon
                          name="ChevronRight"
                          className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-200', runMetaOpen && 'rotate-90')}
                          aria-hidden="true"
                        />
                        <span>Данные запуска</span>
                      </button>
                    )}
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-2">
                    {run.originThreadId ? (
                      <button
                        type="button"
                        onClick={() => navigate.toThread(run.originThreadId!, { split: true })}
                        className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-primary hover:underline"
                      >
                        <span>Исходный чат</span>
                        <Icon name="ExternalLink" className="size-3 shrink-0" aria-hidden="true" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        aria-expanded={runMetaOpen}
                        onClick={() => setRunMetaOpen(v => !v)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded py-0.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <span>Данные запуска</span>
                        <Icon
                          name="ChevronRight"
                          className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform duration-200', runMetaOpen && 'rotate-90')}
                          aria-hidden="true"
                        />
                      </button>
                    )}
                  </div>
                </div>

                {timelineOpen && totalStepsCount > 0 && (() => {
                  const timelineRows = buildHandoffTimelineRows(run);
                  return (
                    <div className="shrink-0 overflow-hidden rounded-lg border border-border/80 bg-background/70">
                      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/25 px-3 py-1.5">
                        <strong className="text-xs font-semibold text-foreground">Хронология шагов Handoff</strong>
                        {elapsedLabel && (
                          <span className="text-[11px] font-medium text-muted-foreground tabular-nums">
                            Общее время · {elapsedLabel}
                          </span>
                        )}
                      </div>
                      <ol aria-label="Хронология исполнителей" className="m-0 flex list-none flex-col divide-y divide-border/70 p-0">
                        {timelineRows.map(row => {
                          if (row.kind === 'upcoming') {
                            return (
                              <li key={row.key} className="flex items-center justify-between gap-2 px-3 py-2 text-muted-foreground/70">
                                <span className="flex min-w-0 items-center gap-2.5">
                                  <Icon name="Circle" className="size-3.5 shrink-0 opacity-50" aria-hidden="true" />
                                  <span className="flex min-w-0 flex-col">
                                    <span className="truncate text-xs font-medium">{row.title}</span>
                                    <span className="truncate text-[11px]">{row.subtitle}</span>
                                  </span>
                                </span>
                                <span className="shrink-0 text-[11px]">{row.aside}</span>
                              </li>
                            );
                          }
                          if (row.kind === 'active-group') {
                            const targetThread = row.workers.find(w => w.threadId)?.threadId ?? null;
                            const extraModels = Math.max(0, row.models.length - 2);
                            return (
                              <li key={row.key} className="flex items-center justify-between gap-2 bg-primary/5 px-3 py-2">
                                <span className="flex min-w-0 flex-1 items-center gap-2.5">
                                  <span className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-primary motion-reduce:animate-none" aria-hidden="true" />
                                  <span className="flex min-w-0 flex-col">
                                    <span className="truncate text-xs font-semibold text-foreground">{row.title}</span>
                                    <span className="truncate text-[11px] text-primary">{row.subtitle}</span>
                                  </span>
                                </span>
                                <span className="flex min-w-0 max-w-[45%] shrink items-center justify-end gap-1.5">
                                  {row.models.slice(0, 2).map(m => (
                                    <span key={`${m.providerId}:${m.modelLabel}`} className="inline-flex min-w-0 items-center gap-1 text-[11px] font-medium text-foreground/85">
                                      <ProviderIcon providerKind="agent" provider={m.providerIcon} className="size-3.5 shrink-0" aria-hidden />
                                      <span className="truncate">{m.modelLabel}</span>
                                    </span>
                                  ))}
                                  {extraModels > 0 && (
                                    <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                                      +{extraModels}
                                    </span>
                                  )}
                                  {targetThread && (
                                    <button
                                      type="button"
                                      aria-label={`Открыть: ${row.title}`}
                                      onClick={() => navigate.toThread(targetThread, { split: true })}
                                      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                                    >
                                      <Icon name="ExternalLink" className="size-3.5" aria-hidden="true" />
                                    </button>
                                  )}
                                </span>
                              </li>
                            );
                          }
                          if (row.kind === 'coder-group') {
                            const groupOpen = Boolean(expandedCoderGroups[row.key]);
                            const branchCount = row.branches.length;
                            const extraModels = Math.max(0, row.models.length - 2);
                            return (
                              <li key={row.key} className="flex flex-col">
                                <div className="flex items-center justify-between gap-2 px-3 py-2">
                                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                                    <Icon
                                      name={row.status === 'failed' ? 'CircleX' : 'CircleCheck'}
                                      className={cn('size-4 shrink-0', row.status === 'failed' ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400')}
                                      aria-hidden="true"
                                    />
                                    <span className="flex min-w-0 flex-col">
                                      <span className="truncate text-xs font-semibold text-foreground">{row.title}</span>
                                      <span className="truncate text-[11px] text-muted-foreground">{row.subtitle}</span>
                                    </span>
                                  </span>
                                  <span className="flex min-w-0 max-w-[45%] shrink items-center justify-end gap-1.5">
                                    {row.models.slice(0, 2).map(m => (
                                      <span key={`${m.providerId}:${m.modelLabel}`} className="inline-flex min-w-0 items-center gap-1 text-[11px] font-medium text-foreground/85">
                                        <ProviderIcon providerKind="agent" provider={m.providerIcon} className="size-3.5 shrink-0" aria-hidden />
                                        <span className="truncate">{m.modelLabel}</span>
                                      </span>
                                    ))}
                                    {extraModels > 0 && (
                                      <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                                        +{extraModels}
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      aria-expanded={groupOpen}
                                      onClick={() => setExpandedCoderGroups(prev => ({ ...prev, [row.key]: !prev[row.key] }))}
                                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                                    >
                                      <span>{branchCount} {pluralRu(branchCount, 'ветка', 'ветки', 'веток')}</span>
                                      <Icon
                                        name="ChevronRight"
                                        className={cn('size-3 shrink-0 transition-transform duration-200', groupOpen && 'rotate-90')}
                                        aria-hidden="true"
                                      />
                                    </button>
                                  </span>
                                </div>
                                {groupOpen && (
                                  <div className="flex flex-wrap gap-1.5 border-t border-border/50 bg-muted/20 px-3 py-2 pl-9">
                                    {row.branches.map(branch => {
                                      const idx = run.completedSources.indexOf(branch);
                                      const { label, title } = formatWorkerChipPresentation(branch, idx, run.completedSources);
                                      return branch.threadId ? (
                                        <button
                                          key={branch.attemptId}
                                          type="button"
                                          title={title}
                                          onClick={() => navigate.toThread(branch.threadId!, { split: true })}
                                          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
                                        >
                                          <span className="truncate">{label}</span>
                                          <Icon name="ExternalLink" className="size-2.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                        </button>
                                      ) : (
                                        <span key={branch.attemptId} title={title} className="rounded-md border border-border/60 bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                                          {label}
                                        </span>
                                      );
                                    })}
                                  </div>
                                )}
                              </li>
                            );
                          }
                          const statusIcon = row.status === 'failed'
                            ? 'CircleX'
                            : row.status === 'cancelled'
                              ? 'Minus'
                              : 'CircleCheck';
                          const statusColor = row.status === 'failed'
                            ? 'text-destructive'
                            : row.status === 'cancelled'
                              ? 'text-muted-foreground/60'
                              : 'text-emerald-600 dark:text-emerald-400';
                          const extraModels = Math.max(0, row.models.length - 2);
                          return (
                            <li key={row.key} className="flex items-center justify-between gap-2 px-3 py-2">
                              <span className="flex min-w-0 flex-1 items-center gap-2.5">
                                <Icon name={statusIcon} className={cn('size-4 shrink-0', statusColor)} aria-hidden="true" />
                                <span className="flex min-w-0 flex-col">
                                  <span className="truncate text-xs font-semibold text-foreground">{row.title}</span>
                                  {row.subtitle && <span className="truncate text-[11px] text-muted-foreground">{row.subtitle}</span>}
                                </span>
                              </span>
                              <span className="flex min-w-0 max-w-[45%] shrink items-center justify-end gap-1.5">
                                {row.models.slice(0, 2).map(m => (
                                  <span key={`${m.providerId}:${m.modelLabel}`} className="inline-flex min-w-0 items-center gap-1 text-[11px] font-medium text-foreground/85">
                                    <ProviderIcon providerKind="agent" provider={m.providerIcon} className="size-3.5 shrink-0" aria-hidden />
                                    <span className="truncate">{m.modelLabel}</span>
                                  </span>
                                ))}
                                {extraModels > 0 && (
                                  <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                                    +{extraModels}
                                  </span>
                                )}
                                {row.threadId && (
                                  <button
                                    type="button"
                                    aria-label={row.title}
                                    title={row.chips[0] ? formatWorkerChipPresentation(row.chips[0], 0, run.completedSources).title : row.title}
                                    onClick={() => navigate.toThread(row.threadId!, { split: true })}
                                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                                  >
                                    <Icon name="ExternalLink" className="size-3.5" aria-hidden="true" />
                                  </button>
                                )}
                              </span>
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  );
                })()}

                {runMetaOpen && (
                  <div className="grid gap-1 break-all rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-[11px] text-muted-foreground">
                    <span>ID запуска · <code className="text-foreground/80">{run.id}</code></span>
                    <span>Режим · <code className="text-foreground/80">{run.plannerMode === 'fast' ? 'Lite' : 'Full'} · {run.autoMode ? 'Авто' : 'По шагам'}</code></span>
                    <span className="flex items-center gap-1 min-w-0">План · <code className="truncate text-foreground/80" title={run.planPath}>{run.planPath}</code></span>
                    {run.branchName && (
                      <span>
                        Ветка · <code className="text-foreground/80">{run.branchName}</code>
                        {run.baseBranch && run.baseBranch !== run.branchName && <> → <code className="text-foreground/80">{run.baseBranch}</code></>}
                      </span>
                    )}
                    {run.originThreadId && (
                      <span className="flex items-center gap-1.5">
                        <span>Запущено из чата ·</span>
                        <button
                          type="button"
                          onClick={() => navigate.toThread(run.originThreadId!, { split: true })}
                          className="inline-flex cursor-pointer items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
                        >
                          Открыть исходный чат
                          <Icon name="ExternalLink" className="size-2.5 text-muted-foreground" aria-hidden="true" />
                        </button>
                      </span>
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {(error || queryError) && <Callout tone="error" role="alert">{error || queryError}</Callout>}
          </div>
        </>
      )}
    </section>
  );
}

function AifActivationCard() {
  const composer = useComposer();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : '';
  const aifQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'aifMode', input: cleanRpcObject({ threadId }), enabled: !!threadId });
  const handoffQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffMode', input: cleanRpcObject({ threadId }), enabled: !!threadId });
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const view = aifQuery.data;
  const handoffOn = !!handoffQuery.data && handoffQuery.data.mode !== 'off' && handoffQuery.data.mode !== 'stopped';
  useEffect(() => {
    if (!view?.needsActivation) { setDismissed(false); setError(''); }
  }, [view?.needsActivation, threadId]);
  if (!threadId || !view?.on || !view.needsActivation || handoffOn || dismissed) return null;

  const mentionPill = { kind: 'plugin' as const, pluginId: 'aif-chat', provider: AIF_MENTION.provider, id: AIF_MENTION.id, label: AIF_MENTION.label };
  const prefix = '@' + AIF_MENTION.label;

  async function startPlan() {
    if (busy || composer.isRunning || composer.isSubmitting) return;
    setBusy(true);
    setError('');
    try {
      const raw = composer.draft.text;
      const leadTrim = raw.length - raw.trimStart().length;
      const existing = raw.trim();
      const base = `${prefix} Подгрузи контекст проекта (DESCRIPTION.md, ARCHITECTURE.md) и составь план (/aif-plan) по текущему разговору.`;
      const head = existing ? `${base}\n\n` : base;
      const prompt = existing ? `${head}${existing}` : base;
      const rebased = existing
        ? composer.draft.mentions
            .filter(m => !isAifPill(m))
            .map(m => ({ ...m, from: m.from - leadTrim + head.length, to: m.to - leadTrim + head.length }))
            .filter(m => m.from >= head.length && m.to <= prompt.length && m.from < m.to)
        : [];
      flushSync(() => composer.replace({
        text: prompt,
        mentions: [{ ...mentionPill, from: 0, to: prefix.length }, ...rebased],
      }));
      await composer.submit({ experimental_mode: 'queue-if-active' });
      setDismissed(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function attachForNextMessage() {
    composer.replace(current => {
      if (current.mentions.some(isAifPill)) return current;
      const spacer = current.text && !current.text.startsWith(' ') ? ' ' : '';
      const head = prefix + (spacer || ' ');
      return {
        text: head + current.text,
        mentions: [
          { ...mentionPill, from: 0, to: prefix.length },
          ...current.mentions.map(m => ({ ...m, from: m.from + head.length, to: m.to + head.length })),
        ],
      };
    });
    setDismissed(true);
    composer.focus();
  }

  return (
    <section
      aria-label="Активация AI Factory"
      className="flex flex-col gap-2 rounded-xl border border-orange-500/40 bg-orange-500/10 p-3 text-sm"
      aria-live="polite"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md text-white" style={{ background: '#EA580C' }}>
            <FactoryIcon className="size-3.5" />
          </span>
          <strong className="text-sm font-semibold leading-snug text-foreground">AI Factory подключён к треду</strong>
        </div>
        <button
          type="button"
          aria-label="Скрыть карточку активации"
          onClick={() => setDismissed(true)}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">
        Подгрузит контекст проекта (DESCRIPTION.md, ARCHITECTURE.md) и переведёт текущий разговор в рабочий процесс.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || composer.isRunning || composer.isSubmitting}
          onClick={() => void startPlan()}
          style={{ background: '#EA580C', color: '#fff' }}
          className="hover:brightness-110"
        >
          Сделать план (/aif-plan)
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={attachForNextMessage}>
          С текстом
        </Button>
      </div>
      {error && <Callout tone="error" role="alert">{error}</Callout>}
    </section>
  );
}

function NewThreadSetupCard() {
  const composer = useComposer();
  const lock = useActionLock();
  const projectId = composer.scope.kind === 'new-thread' ? composer.scope.projectId : null;
  const envHint = projectId ? composerEnvHint(composer.selection?.environment) : {};
  const envHintKey = JSON.stringify(envHint);
  const modeInput = aifModeInput(null, projectId, envHint);
  const aifQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'aifMode', input: modeInput, enabled: !!projectId });
  const workflowQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'workflowMode', input: modeInput, enabled: !!projectId });
  const fresh = useNewHandoff(composer);
  const [dismissed, setDismissed] = useState(false);
  const [error, setError] = useState('');

  const handoffOn = fresh.on;
  const aifOn = !!aifQuery.data?.on && !handoffOn;
  const active = aifOn || handoffOn;
  const workspace = aifQuery.data?.workspace ?? null;
  const configured = aifQuery.data?.configured ?? workspace?.configured ?? null;
  const missingAif = configured === false;
  const missingGitForHandoff = handoffOn && !!workspace && !workspace.hasGitHead;
  const needsSetup = active && (missingAif || missingGitForHandoff);

  useEffect(() => {
    setDismissed(false);
    setError('');
  }, [projectId, envHintKey, needsSetup]);

  if (!projectId || !needsSetup || dismissed) return null;

  const isEmpty = workspace?.isEmpty === true;
  const scopeNoun = workflowQuery.data?.scopeLevel === 'section' ? 'этом разделе' : 'этом проекте';
  const onlyMissingGit = !missingAif && missingGitForHandoff;
  const disabledAll = lock.busy || fresh.busy || composer.isRunning || composer.isSubmitting;

  async function submitPrompt(actionId: string, prompt: string) {
    if (fresh.busy || composer.isRunning || composer.isSubmitting) return;
    await lock.runLocked(actionId, async () => {
      setError('');
      try {
        if (fresh.on) await fresh.change(false);
        const mentionPill = { kind: 'plugin' as const, pluginId: 'aif-chat', provider: AIF_MENTION.provider, id: AIF_MENTION.id, label: AIF_MENTION.label };
        const prefix = '@' + AIF_MENTION.label;
        flushSync(() => composer.replace({
          text: `${prefix} ${prompt}`,
          mentions: [{ ...mentionPill, from: 0, to: prefix.length }],
        }));
        await composer.submit({ experimental_mode: 'queue-if-active' });
        setDismissed(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });
  }

  async function installOnly() {
    const prompt = onlyMissingGit
      ? 'Пользователь хочет подготовить Git-репозиторий для работы Handoff в текущем разделе: если Git ещё не инициализирован — выполни `git init` и добавь базовый `.gitignore`; затем проверь файлы и сделай базовый начальный коммит (`chore: init repository`), чтобы появился валидный `HEAD`. Не удаляй и не перезаписывай пользовательские файлы.'
      : preThreadInstallPrompt({
        providerId: composer.selection?.providerId,
        isEmpty,
        hasGit: workspace?.hasGit,
        hasGitHead: workspace?.hasGitHead,
      });
    await submitPrompt('setup-install', prompt);
  }

  async function bootstrapAndPlan() {
    const clean = stripDraftPills(composer.draft, m => isHandoffPill(m) || isPreparingHandoff(m) || isAifPill(m));
    const idea = clean.text.trim();
    if (!idea) {
      setError('Опишите идею нового проекта в поле ввода ниже или нажмите «Только установить AI Factory».');
      composer.focus();
      return;
    }
    await submitPrompt('setup-bootstrap', preThreadBootstrapPlanPrompt({
      idea,
      providerId: composer.selection?.providerId,
      hasGit: workspace?.hasGit,
      hasGitHead: workspace?.hasGitHead,
    }));
  }

  const heading = onlyMissingGit
    ? 'Для Handoff нужен первый коммит Git'
    : isEmpty
      ? 'Новый пустой раздел · AI Factory не настроен'
      : `AI Factory не установлен в ${scopeNoun}`;

  const description = onlyMissingGit
    ? `В ${scopeNoun} уже есть AI Factory, но ещё нет коммита Git (HEAD) — без него Handoff не сможет создавать ветки и worktree.`
    : isEmpty
      ? `В папке ещё нет файлов проекта${workspace?.hasGitHead === false ? ' и первого коммита Git' : ''}. Опишите идею в поле ввода — агент инициализирует Git и AI Factory, создаст DESCRIPTION.md / ARCHITECTURE.md по задаче и подготовит первый план.`
      : `В папке нет .ai-factory.json — команды /aif-plan, /aif-implement и Handoff заработают после установки.${missingGitForHandoff ? ' Также потребуется первый коммит Git для Handoff.' : ''}`;

  return (
    <section
      aria-label="Установка AI Factory"
      className="flex flex-col gap-2 rounded-xl border border-orange-500/40 bg-orange-500/10 p-3 text-sm"
      aria-live="polite"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md text-white" style={{ background: handoffOn ? '#8B2D8B' : '#EA580C' }}>
            {handoffOn ? <HandoffIcon className="size-3.5" /> : <FactoryIcon className="size-3.5" />}
          </span>
          <strong className="text-sm font-semibold leading-snug text-foreground">{heading}</strong>
        </div>
        <button
          type="button"
          aria-label="Скрыть карточку установки"
          onClick={() => setDismissed(true)}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">{description}</p>
      <div className="flex flex-wrap items-center gap-2">
        {isEmpty && !onlyMissingGit ? (
          <>
            <Button
              type="button"
              size="sm"
              disabled={disabledAll}
              onClick={() => void bootstrapAndPlan()}
              style={{ background: '#EA580C', color: '#fff' }}
              className="hover:brightness-110"
            >
              Инициализировать и спланировать
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabledAll}
              onClick={() => void installOnly()}
            >
              Только установить AI Factory
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              disabled={disabledAll}
              onClick={() => void installOnly()}
              style={{ background: onlyMissingGit ? '#8B2D8B' : '#EA580C', color: '#fff' }}
              className="hover:brightness-110"
            >
              {onlyMissingGit ? 'Подготовить Git-коммит' : 'Установить AI Factory'}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={lock.busy || fresh.busy} onClick={() => setDismissed(true)}>
              Без установки
            </Button>
          </>
        )}
      </div>
      {error && <Callout tone="error" role="alert">{error}</Callout>}
    </section>
  );
}

function composerScopeKey(scope: PluginComposerApi['scope']): string {
  return scope.kind === 'thread' ? `t:${scope.threadId}` : `p:${scope.projectId ?? ''}`;
}

function ComposerRunCard() {
  const scope = useComposer().scope;
  const scopeKey = composerScopeKey(scope);
  return scope.kind === 'new-thread'
    ? <Fragment key={scopeKey}><NewHandoffCard /><NewThreadSetupCard /></Fragment>
    : <Fragment key={scopeKey}><HandoffRunCard /><AifActivationCard /></Fragment>;
}

function InlineModeButtons() {
  const scopeKey = composerScopeKey(useComposer().scope);
  return <AifModeAction key={scopeKey} />;
}

function AifModeAction() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const lock = useActionLock();
  const threadId = composer.scope.kind === 'thread' ? composer.scope.threadId : null;
  const projectId = composer.scope.kind === 'new-thread' ? composer.scope.projectId : null;
  const envHint = projectId ? composerEnvHint(composer.selection?.environment) : {};
  const envHintKey = JSON.stringify(envHint);
  useEffect(() => {
    if (projectId) setNewThreadEnvHint(projectId, envHint);
  }, [projectId, envHintKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const modeInput = aifModeInput(threadId, projectId, envHint);
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'aifMode', input: modeInput, enabled: !!threadId || !!projectId });
  const workflowQuery = experimental_useRpcQuery({ contract: rpcContract, method: 'workflowMode', input: modeInput, enabled: !!threadId || !!projectId });
  const workflowView: WorkflowModeView | null = threadId || projectId ? workflowQuery.data ?? null : null;
  const [written, setView] = useState<{ on: boolean; configured: boolean | null; projectId: string; needsActivation?: boolean } | null>(null);
  const [actionError, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setView(null); }, [query.data, workflowView?.mode]);
  const view = threadId || projectId ? written ?? query.data ?? null : null;
  const error = actionError || (query.error ? query.error.message : '');
  const handoff = experimental_useRpcQuery({ contract: rpcContract, method: 'handoffMode', input: cleanRpcObject({ threadId: threadId ?? '' }), enabled: !!threadId });
  const fresh = useNewHandoff(composer);
  const localFactory = !!projectId && composer.draft.mentions.some(isLocalFactoryPill);
  const mode = handoff.data;
  const [confirm, setConfirm] = useState(false);
  const hasProvider = !!composer.selection?.providerId;
  const hasConcreteEnvHint = Boolean(envHint.environmentId || envHint.folderId || envHint.path);
  const canAutoArmHandoff = hasConcreteEnvHint && !query.isFetching && view?.configured === true;

  useEffect(() => {
    if (!projectId || threadId || !workflowView || workflowQuery.isFetching || workflowView.projectId !== projectId) return;
    if (composer.isSubmitting || fresh.busy) return;
    const key = composer.key;
    const changes = newHandoffChanges.get(key) ?? {};
    const autoKey = `${workflowView.scopeKey}:${workflowView.mode}:${envHintKey}:${canAutoArmHandoff ? '1' : '0'}`;
    if (changes.autoScope === autoKey) return;
    if (workflowView.mode === 'handoff') {
      if (query.isFetching) return;
      if (!hasConcreteEnvHint || view?.configured === false) {
        const hadAuto = !!changes.autoArmedScope;
        changes.autoScope = autoKey;
        delete changes.autoArmedScope;
        newHandoffChanges.set(key, changes);
        if (hadAuto && fresh.on) void fresh.change(false);
        return;
      }
      if (!hasProvider || localFactory || !canAutoArmHandoff) return;
      changes.autoScope = autoKey;
      newHandoffChanges.set(key, changes);
      if (fresh.on && fresh.draft?.projectId === projectId) return;
      changes.autoArmedScope = autoKey;
      void fresh.change(true).then(ok => {
        if (!ok) {
          const cur = newHandoffChanges.get(key);
          if (cur?.autoArmedScope === autoKey) delete cur.autoArmedScope;
        }
      });
      return;
    }
    const hadAuto = !!changes.autoArmedScope && changes.autoArmedScope !== autoKey;
    changes.autoScope = autoKey;
    delete changes.autoArmedScope;
    newHandoffChanges.set(key, changes);
    if (hadAuto && fresh.on) void fresh.change(false);
  }, [canAutoArmHandoff, composer.isSubmitting, composer.key, envHintKey, fresh, hasConcreteEnvHint, hasProvider, localFactory, projectId, query.isFetching, threadId, view?.configured, workflowQuery.isFetching, workflowView]);

  const rememberMode = (nextMode: WorkflowMode) =>
    rpc.call('setWorkflowMode', cleanRpcObject({ ...modeInput, mode: nextMode })).catch(() => {});

  const markManualDraftScope = () => {
    if (!projectId) return;
    const changes = newHandoffChanges.get(composer.key) ?? {};
    if (workflowView?.scopeKey) changes.autoScope = `${workflowView.scopeKey}:${workflowView.mode}`;
    delete changes.autoArmedScope;
    newHandoffChanges.set(composer.key, changes);
  };

  useEffect(() => {
    if (threadId && mode && mode.mode !== 'off' && mode.mode !== 'stopped') removeModePills(composer);
  }, [composer, mode, threadId]);

  async function enableHandoffInner() {
    if (!threadId) {
      markManualDraftScope();
      const ok = await fresh.change(true);
      if (ok) {
        setView(null);
        await rememberMode('handoff');
        await query.refetch();
        await workflowQuery.refetch();
      }
      return;
    }
    const selected = composer.selection;
    if (!selected?.providerId) { setError('Для Handoff нужен открытый тред с выбранным провайдером.'); return; }
    setError('');
    try {
      await rpc.call('enableHandoff', cleanRpcObject({
        threadId,
        previous: selected.model ? {
          providerId: selected.providerId,
          model: selected.model,
          reasoningLevel: selected.reasoningLevel ?? null,
          serviceTier: selected.serviceTier ?? null,
        } : null,
      }));
      setView(null);
      await handoff.refetch();
      await query.refetch();
      await workflowQuery.refetch();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }

  async function stopHandoffInner(toAif: boolean) {
    if (!threadId) {
      markManualDraftScope();
      if (fresh.on && await fresh.change(false, undefined, toAif)) {
        setConfirm(false);
        setView(null);
        await rememberMode(toAif ? 'aif' : 'off');
        await query.refetch();
        await workflowQuery.refetch();
      }
      return;
    }
    setError('');
    try {
      await rpc.call('stopHandoff', cleanRpcObject({
        threadId,
        toAif,
        armedActivation: mode?.mode === 'armed' && mode.activation ? mode.activation : undefined,
        remember: true,
      }));
      if (toAif) await rememberMode('aif');
      setConfirm(false);
      setView(null);
      await handoff.refetch();
      await query.refetch();
      await workflowQuery.refetch();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }

  async function setAifEnabledInner(on: boolean) {
    if (!view) return;
    if (!on && localFactory) { removeModePills(composer, isLocalFactoryPill); return; }
    if (on && threadId && view.configured === false) {
      panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } });
      return;
    }
    const input = threadId
      ? cleanRpcObject({ threadId, on })
      : projectId
        ? cleanRpcObject({ projectId, ...envHint, on })
        : null;
    if (!input) return;
    markManualDraftScope();
    setError('');
    try {
      const next = await rpc.call('setAifMode', input);
      if (!mounted.current) return;
      setView(next);
      if (threadId && !next.on) removeModePills(composer);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (mounted.current) setError(message);
    }
  }

  const handoffStatusForToggle = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'handoffStatus',
    input: cleanRpcObject({ threadId: threadId ?? '' }),
    enabled: !!threadId && mode?.mode === 'active',
  });
  const handoffTaskVerified = handoffStatusForToggle.data?.status === 'verified';
  const handoffOn = threadId ? !!mode && mode.mode !== 'off' && mode.mode !== 'stopped' && !handoffTaskVerified : fresh.on;
  const factoryOn = (localFactory || !!view?.on) && !handoffOn;
  const currentMode: WorkflowMode = handoffOn ? 'handoff' : factoryOn ? 'aif' : 'off';
  const isOn = currentMode !== 'off';
  const canCycleToHandoff = threadId ? hasProvider : true;

  async function toggleMode() {
    await lock.runLocked('aif-mode-toggle', async () => {
      const nextMode = nextWorkflowModeCycle(currentMode, { canHandoff: canCycleToHandoff });
      if (nextMode === 'aif') {
        await setAifEnabledInner(true);
        return;
      }
      if (nextMode === 'handoff') {
        if (localFactory) removeModePills(composer, isLocalFactoryPill);
        await enableHandoffInner();
        return;
      }
      if (currentMode === 'handoff') {
        if (threadId && !handoffTaskVerified && (mode?.mode === 'active' || mode?.mode === 'grilling')) {
          setConfirm(true);
          return;
        }
        await stopHandoffInner(false);
        return;
      }
      if (currentMode === 'aif') {
        await setAifEnabledInner(false);
      }
    });
  }

  // On touch, losing editor focus can collapse BB's toolbar before the native click.
  const keepComposerFocus = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'touch') event.preventDefault();
  };
  const scopeNoun = workflowView?.scopeLevel === 'section' ? 'этого раздела' : 'проекта';
  const needsAifView = currentMode === 'off';
  const triggerDisabled = lock.busy || fresh.busy || (!threadId && !projectId)
    || (needsAifView && !!(threadId || projectId) && !view)
    || (!!threadId && mode?.mode === 'stopping');
  const buttonStyle = currentMode === 'aif'
    ? { background: '#EA580C', color: '#fff' }
    : currentMode === 'handoff'
      ? { background: '#8B2D8B', color: '#fff' }
      : undefined;
  const showHandoffIcon = currentMode === 'handoff';
  const triggerTitle = error
    || mode?.reason
    || (!threadId && !projectId ? 'Сначала выберите проект' : '')
    || (currentMode === 'off' && threadId && view?.configured === false ? 'В проекте нет AI Factory — откройте вкладку, чтобы установить' : '')
    || (currentMode === 'aif'
      ? `AI Factory включён (${scopeNoun}) — нажмите, чтобы ${canCycleToHandoff ? 'переключить на Handoff' : 'выключить'}`
      : currentMode === 'handoff'
        ? `Handoff включён (${scopeNoun}) — нажмите, чтобы выключить`
        : `Режим выключен (${scopeNoun}) — нажмите, чтобы включить AI Factory (далее Handoff)`);

  return <>
    <button
      type="button"
      aria-label="Режим работы AI Factory"
      aria-pressed={isOn}
      data-mode={currentMode}
      title={triggerTitle}
      disabled={triggerDisabled}
      onPointerDown={keepComposerFocus}
      onContextMenu={event => event.preventDefault()}
      onClick={() => void toggleMode()}
      style={buttonStyle}
      className={cn(
        'aif-mode-button grid size-7 cursor-pointer place-items-center rounded-md outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50',
        isOn ? 'hover:brightness-110' : 'text-muted-foreground hover:bg-state-hover hover:text-foreground',
      )}
    >
      {showHandoffIcon ? <HandoffIcon className="size-4" /> : <FactoryIcon className="size-4" />}
    </button>
    {(actionError || fresh.error) && <span role="alert" title={actionError || fresh.error} className="max-w-[10rem] truncate text-xs text-destructive">{actionError || fresh.error}</span>}
    {confirm && <Dialog open={confirm} onOpenChange={setConfirm}><DialogContent>
      <DialogTitle>Остановить активный Handoff?</DialogTitle>
      <DialogFooter>
        <Button variant="outline" disabled={lock.busy} onClick={() => setConfirm(false)}>Продолжить Handoff</Button>
        <Button disabled={lock.busy || fresh.busy} onClick={() => void lock.runLocked('aif-mode-stop-confirm', () => stopHandoffInner(false))}>Остановить Handoff</Button>
      </DialogFooter>
    </DialogContent></Dialog>}
  </>;
}

/** Composer banner (invisible): a typed `@AI Factory` never stays in a `/aif-…` command, where its text would become arguments. */
function AifPillStripper() {
  const composer = useComposer();
  const strip = isCommandDraft(composer.draft) && composer.draft.mentions.some(isAifPill);
  useEffect(() => { if (strip) removeModePills(composer); }, [composer, strip]);
  return null;
}

/** Pre-thread settings panel registered in the New thread right side panel Actions list. */
function NewThreadWorkflowPanel({ projectId }: PluginNewThreadPanelProps) {
  const [showHints, setShowHints] = useState(false);
  const [, setHintVersion] = useState(0);
  useEffect(() => {
    const onHint = () => setHintVersion(v => v + 1);
    newThreadEnvListeners.add(onHint);
    return () => { newThreadEnvListeners.delete(onHint); };
  }, []);
  const hint: ScopeEnvHint = projectId ? (newThreadEnvHints.get(projectId) ?? {}) : {};
  const target: SettingsTarget = cleanRpcObject(projectId ? { projectId, ...hint } : {});
  const workflowQuery = experimental_useRpcQuery({
    contract: rpcContract,
    method: 'workflowMode',
    input: target,
    enabled: !!projectId,
  });
  const activeMode: WorkflowMode = workflowQuery.data?.mode ?? 'off';
  return (
    <SurfaceProvider value="panel">
      <div className="aif-panel h-full min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain bg-muted/40 @container/aif px-1.5 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-3 sm:pt-3">
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex min-w-0 items-center gap-2">
              <FactoryIcon className="size-4 shrink-0 text-primary" />
              <strong className="truncate text-sm font-semibold text-foreground">AI Factory · Настройки</strong>
            </div>
            <button
              type="button"
              aria-label="Показать подсказки к настройкам"
              aria-pressed={showHints}
              onClick={() => setShowHints(v => !v)}
              className={cn(
                'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-xs font-semibold transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
                showHints ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
              )}
            >
              ?
            </button>
          </div>
          {!projectId ? (
            <Section label="AI Factory" title="Выберите проект">
              <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                Выберите проект в окне нового треда, чтобы посмотреть и настроить режим работы, исполнителей и цикл Handoff до старта чата.
              </p>
            </Section>
          ) : (
            <>
              <WorkflowModeSection target={target} showHints={showHints} />
              <UnifiedDefaultsSection target={target} busy={false} showHints={showHints} />
              <DelegationSection
                target={target}
                environmentId={hint.environmentId ?? null}
                hostId={hint.hostId ?? null}
                busy={false}
                showPlanner={activeMode === 'handoff'}
                showHints={showHints}
              />
              <HandoffSettings
                target={target}
                environmentId={hint.environmentId ?? null}
                hostId={hint.hostId ?? null}
                activeMode={activeMode}
                showHints={showHints}
              />
              <AifProjectConfigSection target={target} showHints={showHints} />
              <Section label="Дополнительно" title="Дополнительно">
                <ChipScoringRow showHints={showHints} />
              </Section>
            </>
          )}
        </div>
      </div>
    </SurfaceProvider>
  );
}

/** Plugin settings page section: previews exact tools, skills and system instructions injected per mode. */
function SystemInstructionsSection() {
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'systemInstructionsPreview', input: {} });
  const [mode, setMode] = useState<WorkflowMode>('aif');
  const data = query.data;
  if (query.error) {
    return <Callout tone="error" role="alert">{query.error.message}</Callout>;
  }
  if (!data) {
    return <p className="m-0 text-xs text-muted-foreground">Загружаю системные инструкции…</p>;
  }
  const selected = data.modes[mode];
  const hasInstructions = selected.instructions.trim().length > 0;
  return <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
    {!data.enabled && (
      <Callout tone="info">
        Переключатель «Карточки AI Factory в чате» выключен — плагин сейчас передаёт 0 токенов системных инструкций, инструментов и навыков во всех режимах.
      </Callout>
    )}
    <SegmentedControl
      value={mode}
      translate="no"
      options={[
        { value: 'aif', label: 'AI Factory' },
        { value: 'handoff', label: 'Handoff' },
        { value: 'off', label: 'Выкл' },
      ]}
      onChange={setMode}
      ariaLabel="Режим системной инструкции"
    />
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Badge variant="outline" className="font-normal">
        Инструменты: {selected.tools.length ? selected.tools.join(', ') : 'нет'}
      </Badge>
      <Badge variant="outline" className="font-normal">
        Навыки: {selected.skills.length ? selected.skills.join(', ') : 'нет'}
      </Badge>
      <Badge variant={hasInstructions ? 'secondary' : 'outline'} className="font-normal">
        {hasInstructions ? `${selected.instructions.length} симв.` : '0 токенов'}
      </Badge>
    </div>
    {selected.stageNote && (
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">{selected.stageNote}</p>
    )}
    {hasInstructions ? (
      <pre className="m-0 max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground">
        {selected.instructions}
      </pre>
    ) : (
      <p className="m-0 rounded-lg border border-dashed border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
        Пусто — ничего не добавляется в системное сообщение (0 токенов).
      </p>
    )}
  </div>;
}

function SidebarThreadStatusBadgeView({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<Record<string, SidebarThreadStatusBadge | null> | null>) {
  const badge = data?.[thread.id] ?? null;
  if (!badge) return null;
  const toneClass =
    badge.tone === 'live'
      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400'
      : badge.tone === 'warning'
        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
        : badge.tone === 'accent'
          ? 'bg-primary/15 text-primary'
          : 'bg-muted text-muted-foreground';
  return (
    <span
      data-aif-sidebar-badge={badge.kind}
      data-tone={badge.tone}
      title={badge.label}
      className={cn(
        'pointer-events-none inline-flex max-w-full min-w-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] leading-tight font-medium tabular-nums select-none',
        toneClass,
      )}
    >
      {badge.tone === 'live' && (
        <span
          aria-hidden="true"
          className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none"
        />
      )}
      {badge.tone === 'warning' && badge.needsAttention && (
        <span
          aria-hidden="true"
          className="inline-block size-1.5 shrink-0 rounded-full bg-amber-500"
        />
      )}
      <span className="truncate">{badge.label}</span>
    </span>
  );
}

export default definePluginApp(app => {
  if (canRegisterThreadRowMetadata(app.slots) && hasThreadRowMetadataRuntime()) {
    app.slots.experimental_threadRowMetadata({
      id: 'handoff-status',
      order: 40,
      useData: ({ threads }) => {
        const threadIds = useMemo(() => selectSidebarThreadIds(threads, 200), [threads]);
        const query = experimental_useRpcQuery({
          contract: rpcContract,
          method: 'sidebarThreadStatuses',
          input: { threadIds },
          enabled: threadIds.length > 0,
        });
        return query.data ?? null;
      },
      component: SidebarThreadStatusBadgeView,
    });
  }
  app.slots.experimental_codeFenceRenderer({ id: 'gate-data', languages: ['aif-gate-result'], component: GateData });
  app.slots.experimental_codeFenceRenderer({ id: 'plan-document', languages: ['aif-plan'], component: PlanDocument });
  app.contentScripts.register({ id: 'plan-presentation', mount: mountPlanPresentation });
  app.composer.customize({ id: 'suggested-commands', scopes: ['thread'], banners: [{ id: 'commands', chrome: 'bare', component: SuggestedCommands }] });
  app.composer.customize({ id: 'aif-mode', scopes: ['new-thread', 'thread'], actions: [{ id: 'aif-mode', component: InlineModeButtons }], banners: [{ id: 'handoff-run', chrome: 'bare', component: ComposerRunCard }] });
  app.composer.customize({ id: 'aif-mode-pill', scopes: ['new-thread', 'thread'], banners: [{ id: 'aif-pill', chrome: 'bare', component: AifPillStripper }] });
  app.slots.messageDirective({ id: 'aif-chat', component: Directive });
  app.slots.settingsSection({
    id: 'system-instructions',
    title: 'Системные инструкции при старте сессии',
    description: 'Что плагин встраивает в первое системное сообщение агента в зависимости от выбранного режима.',
    component: SystemInstructionsSection,
  });
  app.slots.experimental_threadContextItem({
    id: 'workflow',
    title: 'AI Factory',
    group: '9_aif',
    order: 10,
    banner: {
      summary: ContextBannerSummary,
      action: ContextBannerAction,
      details: ContextBannerDetails,
      useVisible: useContextBannerVisible,
    },
    card: { section: ContextCard },
  });
  app.experimental_icons.register({ name: 'aif-factory', component: FactoryIcon });
  app.slots.experimental_tab({ id: 'workflow', context: { kind: 'thread' }, availability: 'fixed', title: 'AI Factory', icon: 'aif-factory', layout: 'flush', component: WorkflowPanel });
  app.slots.experimental_newThreadPanelAction({
    id: 'workflow',
    title: 'AI Factory',
    icon: 'aif-factory',
    layout: 'flush',
    component: NewThreadWorkflowPanel,
  });
  app.slots.experimental_threadAction({
    id: 'open-workflow', title: 'AI Factory', icon: 'aif-factory', group: '0_aif', placement: 'header',
    item: ({ panel }) => ({
      label: 'AI Factory', icon: 'aif-factory', detail: 'Версии, workflow и прогресс проверок',
      run: () => { panel.openTab({ tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } }); },
    }),
  });
});
