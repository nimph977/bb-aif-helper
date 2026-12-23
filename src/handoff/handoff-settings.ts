import { z } from 'zod';
import {
  handoffRoleKeySchema,
  type DelegationChoice,
  type DelegationState,
  type HandoffRoleKey,
  type HandoffUiStatus,
} from '../model.ts';

export const HANDOFF_ROLE_KEYS = handoffRoleKeySchema.options;
export type { HandoffRoleKey };
export type ModelRole = HandoffRoleKey;
export const modelRoles = HANDOFF_ROLE_KEYS;

export const roleNames: Record<HandoffRoleKey, string> = {
  exploreModel: 'Исследователь (Explore)',
  planner: 'Планировщик',
  improveModel: 'Улучшение плана',
  coder: 'Кодер',
  fixerModel: 'Фиксер 1-го уровня (L1)',
  fixerStrongModel: 'Фиксер 2-го уровня (L2)',
  verifier: 'Верификатор (Verify)',
  reviewer: 'Проверяющий (Review)',
  securityModel: 'Аудитор безопасности',
};

export const roleHelp: Record<HandoffRoleKey, string> = {
  exploreModel: 'Предварительное исследование требований и интервью (/aif-explore) перед планированием.',
  planner: 'Составление плана (/aif-plan), проверка структуры и быстрые правки плана (Fast Fix).',
  improveModel: 'Усиление плана и поиск пробелов (/aif-improve) после планирования.',
  coder: 'Основная реализация задач по плану (/aif-implement) и синхронизация чеклиста.',
  fixerModel: 'Фиксер L1: первые попытки автоисправления на Verify (/aif-fix) и первые доработки после ревью.',
  fixerStrongModel: 'Фиксер L2: усиленная модель для эскалации исправлений после превышения порога попыток L1.',
  verifier: 'Верификация реализации против критериев плана (/aif-verify).',
  reviewer: 'Независимое ревью кода и финальный гейт замечаний (Review Gate).',
  securityModel: 'Аудит безопасности реализации (/aif-security-checklist) в параллель с ревью кода.',
};

export const selectionSchema = z.object({
  providerId: z.string().trim().min(1).max(100),
  model: z.string().trim().min(1).max(200),
  // Older stored profiles omitted reasoningLevel / serviceTier when defaults applied.
  reasoningLevel: z.string().min(1).max(100).nullable().default(null),
  serviceTier: z.string().min(1).max(100).nullable().default(null),
}).strict();
export type HandoffSelection = z.infer<typeof selectionSchema>;

const roleSchema = selectionSchema.nullable();

function validBranch(value: string): boolean {
  return !!value && !value.startsWith('-') && !value.includes('..') && !value.includes('@{') && value !== '@' &&
    !/[\x00-\x20\x7f~^:?*[\\]/.test(value) && !value.endsWith('.') &&
    value.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export const settingsSchema = z.object({
  exploreModel: roleSchema,
  planner: roleSchema,
  improveModel: roleSchema,
  coder: roleSchema,
  fixerModel: roleSchema,
  fixerStrongModel: roleSchema,
  verifier: roleSchema,
  reviewer: roleSchema,
  securityModel: roleSchema,
  explore: z.boolean(),
  grilling: z.boolean(),
  planMode: z.enum(['fast', 'full']),
  autoMode: z.boolean(),
  runPlanImprove: z.boolean(),
  runPostVerify: z.boolean(),
  skipReview: z.boolean(),
  reviewStrategy: z.enum(['closure_first', 'search_then_close', 'full_re_review']),
  runSecurityAudit: z.boolean(),
  maxReviewIterations: z.number().int().min(1).max(50),
  verifyStrategy: z.enum(['full', 'closure_after_second']),
  verifyMaxFixAttempts: z.number().int().min(0).max(10),
  fixEscalateAfter: z.number().int().min(0).max(10),
  autoReworkDelayMinutes: z.number().int().min(0).max(60),
  autoReworkMaxRounds: z.number().int().min(1).max(3),
  useSubagents: z.boolean(),
  planTests: z.boolean(),
  planDocs: z.boolean(),
  git: z.boolean(),
  baseBranch: z.string().max(250).refine(validBranch, 'Недопустимая базовая ветка.'),
  branchPrefix: z.string().max(200).refine(s => validBranch(s + 'plan'), 'Недопустимый префикс ветки.'),
  createBranches: z.boolean(),
  commitMode: z.enum(['none', 'commit', 'commit_and_push']),
}).strict();
export type HandoffSettings = z.infer<typeof settingsSchema>;
export type Settings = HandoffSettings;

export const profileSchema = settingsSchema.partial();
export type HandoffProfile = z.infer<typeof profileSchema>;
export type Profile = HandoffProfile;

export const scopeSchema = z.enum(['global', 'project', 'task']);
export type Scope = z.infer<typeof scopeSchema>;

export const researchSchema = settingsSchema.pick({
  explore: true,
  grilling: true,
  exploreModel: true,
});
export type Research = z.infer<typeof researchSchema>;

export const GIT_SETTING_KEYS = ['git', 'baseBranch', 'branchPrefix', 'createBranches', 'commitMode'] as const;
export const projectGitSchema = settingsSchema.pick({
  git: true,
  baseBranch: true,
  branchPrefix: true,
  createBranches: true,
  commitMode: true,
});
export type ProjectGit = z.infer<typeof projectGitSchema>;

export const DEFAULT_PROJECT_GIT: ProjectGit = {
  git: true,
  baseBranch: 'main',
  branchPrefix: 'feature/',
  createBranches: false,
  commitMode: 'none',
};

export const DEFAULT_HANDOFF_SETTINGS: HandoffSettings = {
  exploreModel: null,
  planner: null,
  improveModel: null,
  coder: null,
  fixerModel: null,
  fixerStrongModel: null,
  verifier: null,
  reviewer: null,
  securityModel: null,
  explore: false,
  grilling: true,
  planMode: 'full',
  autoMode: true,
  runPlanImprove: false,
  runPostVerify: false,
  skipReview: false,
  reviewStrategy: 'closure_first',
  runSecurityAudit: true,
  maxReviewIterations: 3,
  verifyStrategy: 'full',
  verifyMaxFixAttempts: 2,
  fixEscalateAfter: 1,
  autoReworkDelayMinutes: 0,
  autoReworkMaxRounds: 1,
  useSubagents: false,
  planTests: false,
  planDocs: false,
  ...DEFAULT_PROJECT_GIT,
};

export const settingsPermissionsSchema = z.object({
  canEditRoles: z.boolean(),
  canEditPlanMode: z.boolean(),
  canEditCycle: z.boolean(),
  lockReason: z.string().nullable(),
});
export type SettingsPermissions = z.infer<typeof settingsPermissionsSchema>;

export const providerDisplaySchema = z.object({
  id: z.string(),
  name: z.string(),
  logoUrl: z.string().nullable().optional(),
  iconGlyph: z.string().optional(),
  iconTint: z.object({ light: z.string(), dark: z.string() }).optional(),
  models: z.record(z.string(), z.string()).optional(),
  reasoningLabels: z.record(z.string(), z.string()).optional(),
  tierLabels: z.record(z.string(), z.string()).optional(),
});
export type ProviderDisplayInfo = z.infer<typeof providerDisplaySchema>;
export type ProviderDisplayCatalog = Readonly<Record<string, ProviderDisplayInfo>>;

export const handoffSettingsViewSchema = z.object({
  effective: settingsSchema,
  overrides: profileSchema,
  inheritedVerify: z.enum(['normal', 'strict', 'lenient']),
  inheritedGit: projectGitSchema,
  gitInherited: z.boolean(),
  issues: z.array(z.string()),
  permissions: settingsPermissionsSchema,
  providerDisplay: z.record(z.string(), providerDisplaySchema).optional(),
});
export type HandoffSettingsView = z.infer<typeof handoffSettingsViewSchema>;

const ROLE_KEY_SET: ReadonlySet<string> = new Set(HANDOFF_ROLE_KEYS);

function sanitizeSelectionCandidate(raw: unknown): unknown {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  return {
    providerId: obj.providerId,
    model: obj.model,
    reasoningLevel: obj.reasoningLevel === undefined ? null : obj.reasoningLevel,
    serviceTier: obj.serviceTier === undefined ? null : obj.serviceTier,
  };
}

/**
 * Field-by-field parser for stored `handoff_profiles` / `aifh_profiles` JSON blobs.
 * Silently ignores legacy keys from the old engine (`peerModel`, `checkModel`, `testsModel`,
 * `coupling`, `check`, `peer`, `tests`, etc.) and skips individual invalid fields without
 * discarding the rest of the valid profile.
 */
export function parseStoredProfile(raw: unknown): HandoffProfile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const shape = settingsSchema.shape;

  const candidateFor = (key: keyof HandoffSettings): unknown => {
    if (Object.hasOwn(record, key) && record[key] !== undefined) {
      if (key === 'planMode' && record[key] === 'ultra') return 'full';
      return record[key];
    }
    // Soft one-way migrations from legacy engine keys when the new key is absent.
    switch (key) {
      case 'autoMode':
        if (record.control === 'automatic') return true;
        if (record.control === 'manual') return false;
        return undefined;
      case 'runPlanImprove':
        return typeof record.improve === 'boolean' ? record.improve : undefined;
      case 'maxReviewIterations':
        return typeof record.reviewLimit === 'number' ? record.reviewLimit : undefined;
      case 'verifyMaxFixAttempts':
        return typeof record.fixLimit === 'number' ? record.fixLimit : undefined;
      case 'createBranches':
        return typeof record.createPlanBranch === 'boolean' ? record.createPlanBranch : undefined;
      default:
        return undefined;
    }
  };

  for (const key of Object.keys(shape) as Array<keyof HandoffSettings>) {
    const rawValue = candidateFor(key);
    if (rawValue === undefined) continue;
    const prepared = ROLE_KEY_SET.has(key) ? sanitizeSelectionCandidate(rawValue) : rawValue;
    const parsed = shape[key].safeParse(prepared);
    if (parsed.success) {
      out[key] = parsed.data;
    }
  }

  return out as HandoffProfile;
}

type BbDelegationChoice = Extract<DelegationChoice, { mode: 'bb' }>;

function toRoleSelection(choice: BbDelegationChoice): HandoffSelection {
  return {
    providerId: choice.providerId,
    model: choice.model,
    reasoningLevel: choice.reasoning ?? null,
    serviceTier: choice.tier ?? null,
  };
}

/** Maps project delegation settings (`choice`, `verify`, `review`) into a Handoff layer without overwriting `self`. */
export function delegationToHandoffLayer(delegation: DelegationState | null | undefined): HandoffProfile {
  if (!delegation) return {};
  const profile: HandoffProfile = {};
  if (delegation.choice.mode === 'bb') {
    profile.coder = toRoleSelection(delegation.choice);
  }
  if (delegation.verify.mode === 'bb') {
    profile.verifier = toRoleSelection(delegation.verify);
  }
  if (delegation.review.mode === 'bb') {
    profile.reviewer = toRoleSelection(delegation.review);
  }
  return profile;
}

/** Returns `true` when `overrides` defines none of the Git keys, so project Git defaults are inherited. */
export function isGitInherited(overrides: HandoffProfile | null | undefined): boolean {
  if (!overrides) return true;
  return GIT_SETTING_KEYS.every(key => !Object.hasOwn(overrides, key) || overrides[key] === undefined);
}

export interface HandoffSettingsLayers {
  seed?: HandoffSelection | null;
  global?: HandoffProfile | null;
  projectConfig?: HandoffProfile | null;
  delegation?: DelegationState | null;
  project?: HandoffProfile | null;
  task?: HandoffProfile | null;
}

/**
 * Resolves effective Handoff settings from the 3 transparent layers:
 * 1) `global`
 * 2) `project` (`.ai-factory/config.yaml` + read-only `delegation` base + `project` profile)
 * 3) `task` (`task.roleOverrides` / explicit per-run overrides)
 *
 * Explicit `null` on a role in a higher layer overrides a pinned model in a lower layer
 * (e.g. returning a role to "Этот агент" / `self`), while `undefined` inherits.
 */
export function resolveEffectiveSettings(layers: HandoffSettingsLayers): HandoffSettings {
  const merged: Record<string, unknown> = { ...DEFAULT_HANDOFF_SETTINGS };
  const orderedLayers: Array<HandoffProfile | null | undefined> = [
    layers.global,
    layers.projectConfig,
    delegationToHandoffLayer(layers.delegation),
    layers.project,
    layers.task,
  ];
  for (const layer of orderedLayers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  return settingsSchema.parse(merged);
}

export type FixSelection = {
  selection: HandoffSelection;
  tier: 'L1' | 'L2';
  escalated: boolean;
};

/**
 * Selects the model for fix attempt `attemptNo` (1-based).
 * Attempts `1..fixEscalateAfter` use Tier L1 (`fixerModel ?? coder ?? seed`);
 * attempts `> fixEscalateAfter` escalate to Tier L2 (`fixerStrongModel ?? fixerModel ?? coder ?? seed`).
 */
export function selectFixModel(
  settings: HandoffSettings,
  attemptNo: number,
  seed: HandoffSelection | null = null,
): FixSelection | null {
  const l1 = settings.fixerModel ?? settings.coder ?? seed;
  const l2 = settings.fixerStrongModel ?? l1;
  const shouldEscalate = attemptNo > settings.fixEscalateAfter;
  const chosen = shouldEscalate ? l2 : l1;
  if (!chosen) return null;
  const isDistinctL2 = shouldEscalate && !!settings.fixerStrongModel;
  return {
    selection: chosen,
    tier: isDistinctL2 ? 'L2' : 'L1',
    escalated: isDistinctL2,
  };
}

/**
 * Computes the 1-based fix attempt index for `implementer` rework and `verify-fix` calls.
 * Accounts for historical finished `implementer` runs so manual `request_review_changes`
 * (which resets `reviewIterationCount` to 0) continues escalating to `fixerStrongModel` (L2)
 * instead of reverting back to attempt 1 (L1).
 */
export function computeFixAttemptIndex(input: {
  workflowKind: string;
  stageIteration: number;
  reworkRequested: boolean;
  reviewIterationCount: number;
  priorFinishedImplementerCalls: number;
  priorFinishedVerifyFixCalls?: number;
}): number {
  const baseIter = Math.max(1, input.stageIteration || 1);
  if (input.workflowKind === 'verify-fix') {
    const priorFixes = Math.max(0, input.priorFinishedVerifyFixCalls ?? 0);
    return Math.max(baseIter, priorFixes + 1);
  }
  if (
    (input.workflowKind === 'implementer' && input.reworkRequested) ||
    input.workflowKind === 'implementer-rework' ||
    input.workflowKind === 'rework'
  ) {
    // 1st completed implementer call is the initial coding pass; any subsequent
    // implementer rework is attempt #1, #2, #3... even after reviewIterationCount resets.
    const priorReworks = Math.max(0, input.priorFinishedImplementerCalls - 1);
    return Math.max(baseIter, input.reviewIterationCount > 0 ? input.reviewIterationCount : 1, priorReworks + 1);
  }
  return baseIter;
}

export interface StageRoleResolution {
  role: HandoffRoleKey;
  selection: HandoffSelection | null;
  tier: 'L1' | 'L2' | null;
  escalated: boolean;
}

export interface ResolveRoleOptions {
  seed?: HandoffSelection | null;
  reworkRequested?: boolean;
}

/**
 * Maps a `lee-to/aif-handoff` stage (`workflowKind`) and attempt number to the configured
 * Handoff role and resolved model selection, walking the documented fallback chain when a role is `null`.
 */
export function resolveRoleForStage(
  effective: HandoffSettings,
  workflowKind: string,
  attemptIndex = 1,
  seedOrOptions: HandoffSelection | null | ResolveRoleOptions = null,
): StageRoleResolution {
  const isOptionsObj = !!seedOrOptions && typeof seedOrOptions === 'object' && !('providerId' in seedOrOptions);
  const seed = isOptionsObj ? (seedOrOptions.seed ?? null) : (seedOrOptions as HandoffSelection | null);
  const reworkRequested = isOptionsObj ? Boolean(seedOrOptions.reworkRequested) : false;

  switch (workflowKind) {
    case 'explore':
    case 'grilling':
      return {
        role: 'exploreModel',
        selection: effective.exploreModel ?? effective.planner ?? seed,
        tier: null,
        escalated: false,
      };
    case 'planner':
    case 'plan-checker':
    case 'fast-fix':
      return {
        role: 'planner',
        selection: effective.planner ?? seed,
        tier: null,
        escalated: false,
      };
    case 'improver':
      return {
        role: 'improveModel',
        selection: effective.improveModel ?? effective.planner ?? seed,
        tier: null,
        escalated: false,
      };
    case 'verifier':
      return {
        role: 'verifier',
        selection: effective.verifier ?? effective.coder ?? seed,
        tier: null,
        escalated: false,
      };
    case 'reviewer':
    case 'review-gate':
      return {
        role: 'reviewer',
        selection: effective.reviewer ?? effective.coder ?? seed,
        tier: null,
        escalated: false,
      };
    case 'review-security':
    case 'security-sidecar':
      return {
        role: 'securityModel',
        selection: effective.securityModel ?? effective.reviewer ?? effective.coder ?? seed,
        tier: null,
        escalated: false,
      };
    case 'verify-fix':
    case 'implementer-rework':
    case 'rework': {
      const fix = selectFixModel(effective, attemptIndex, seed);
      const shouldEscalate = attemptIndex > effective.fixEscalateAfter;
      const role: HandoffRoleKey = shouldEscalate && effective.fixerStrongModel ? 'fixerStrongModel' : 'fixerModel';
      return {
        role,
        selection: fix?.selection ?? null,
        tier: fix?.tier ?? (shouldEscalate ? 'L2' : 'L1'),
        escalated: fix?.escalated ?? false,
      };
    }
    case 'implementer':
      if (reworkRequested) {
        const fix = selectFixModel(effective, attemptIndex, seed);
        const shouldEscalate = attemptIndex > effective.fixEscalateAfter;
        const role: HandoffRoleKey = shouldEscalate && effective.fixerStrongModel ? 'fixerStrongModel' : 'fixerModel';
        return {
          role,
          selection: fix?.selection ?? null,
          tier: fix?.tier ?? (shouldEscalate ? 'L2' : 'L1'),
          escalated: fix?.escalated ?? false,
        };
      }
      return {
        role: 'coder',
        selection: effective.coder ?? seed,
        tier: null,
        escalated: false,
      };
    case 'implementer_checklist_sync':
    case 'commit':
    default:
      return {
        role: 'coder',
        selection: effective.coder ?? seed,
        tier: null,
        escalated: false,
      };
  }
}

/**
 * Server-authoritative permission flags for `HandoffSettingsForm` and `PlannerRow`.
 * Replaces the conflicting `started` / `locked` / `planModeLocked` booleans.
 */
export function computeSettingsPermissions(
  scope: Scope,
  status: HandoffUiStatus | null,
  stopping: boolean,
  manualReviewRequired = false,
): SettingsPermissions {
  if (scope === 'global' || scope === 'project') {
    return {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    };
  }

  if (stopping) {
    return {
      canEditRoles: false,
      canEditPlanMode: false,
      canEditCycle: false,
      lockReason: 'Handoff останавливается.',
    };
  }

  if (status === null) {
    return {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    };
  }

  switch (status) {
    case 'grilling':
    case 'backlog':
    case 'done':
    case 'verified':
    case 'stopped':
      return {
        canEditRoles: true,
        canEditPlanMode: true,
        canEditCycle: true,
        lockReason: null,
      };
    case 'plan_ready':
    case 'blocked_external':
      return {
        canEditRoles: true,
        canEditPlanMode: false,
        canEditCycle: false,
        lockReason: 'Структура цикла и режим плана зафиксированы для текущего Run; модели ролей доступны для смены на паузе.',
      };
    case 'review':
      if (manualReviewRequired) {
        return {
          canEditRoles: true,
          canEditPlanMode: false,
          canEditCycle: false,
          lockReason: 'Структура цикла и режим плана зафиксированы для текущего Run; модели ролей доступны для смены на паузе.',
        };
      }
      return {
        canEditRoles: true,
        canEditPlanMode: false,
        canEditCycle: false,
        lockReason: 'Идёт выполнение этапа в фоне.',
      };
    case 'planning':
    case 'improve':
    case 'implementing':
    case 'verify':
      return {
        canEditRoles: true,
        canEditPlanMode: false,
        canEditCycle: false,
        lockReason: 'Идёт выполнение этапа в фоне.',
      };
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

const KNOWN_PROVIDER_NAMES: Record<string, string> = {
  codex: 'Codex',
  'codex-app': 'Codex',
  'claude-code': 'Claude Code',
  'antigravity-pool': 'Antigravity Pool',
  antigravity: 'Antigravity',
  pi: 'Pi',
  devin: 'Devin',
  opencode: 'OpenCode',
  gemini: 'Gemini',
};

const REASONING_LEVEL_LABELS_RU: Record<string, string> = {
  none: 'Без рассуждений',
  off: 'Выкл',
  minimal: 'Минимальное',
  low: 'Низкое',
  medium: 'Среднее',
  high: 'Высокое',
  xhigh: 'Очень высокое',
  max: 'Максимальное',
};

const SERVICE_TIER_LABELS_RU: Record<string, string> = {
  fast: 'Быстрый',
  flex: 'Гибкий',
  priority: 'Приоритетный',
  standard: 'Стандартный',
};

const MODEL_TOKEN_NAMES: Record<string, string> = {
  gpt: 'GPT',
  swe: 'SWE',
  ai: 'AI',
  llm: 'LLM',
  api: 'API',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  codex: 'Codex',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  llama: 'Llama',
  mistral: 'Mistral',
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
};

function looksLikeRawModelSlug(value: string): boolean {
  if (value.includes(' ')) return false;
  return value.includes('/') || (value === value.toLowerCase() && /[-_]/.test(value));
}

export function humanizeModelId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes(' ')) return trimmed;
  const slashIdx = trimmed.lastIndexOf('/');
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  const parts = base.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return trimmed;

  const merged: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const cur = parts[i];
    const next = parts[i + 1];
    if (merged.length > 0 && /^\d{1,2}$/.test(cur) && next && /^\d{1,2}$/.test(next)) {
      merged.push(`${cur}.${next}`);
      i += 1;
    } else {
      merged.push(cur);
    }
  }

  const formatted = merged.map(token => {
    const lower = token.toLowerCase();
    if (Object.hasOwn(MODEL_TOKEN_NAMES, lower)) return MODEL_TOKEN_NAMES[lower];
    if (/^\d+(?:\.\d+)?[a-z]?$/i.test(token)) return lower;
    return token.charAt(0).toUpperCase() + token.slice(1);
  });

  const out: string[] = [];
  for (let i = 0; i < formatted.length; i += 1) {
    const cur = formatted[i];
    const next = formatted[i + 1];
    if (cur === 'GPT' && next && /^\d/.test(next)) {
      out.push(`GPT-${next}`);
      i += 1;
    } else {
      out.push(cur);
    }
  }
  return out.join(' ');
}

function formatReasoningLevelLabel(
  level: string | null | undefined,
  customLabels?: Record<string, string>,
): string | null {
  const trimmed = level?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(REASONING_LEVEL_LABELS_RU, lower)) return REASONING_LEVEL_LABELS_RU[lower];
  return customLabels?.[trimmed] ?? trimmed;
}

function formatServiceTierLabel(
  tier: string | null | undefined,
  customLabels?: Record<string, string>,
): string | null {
  const trimmed = tier?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'default') return null;
  if (Object.hasOwn(SERVICE_TIER_LABELS_RU, lower)) return SERVICE_TIER_LABELS_RU[lower];
  return customLabels?.[trimmed] ?? trimmed;
}

export interface ModelSelectionDisplay {
  providerId: string;
  providerName: string;
  modelLabel: string;
  reasoningLabel: string | null;
  tierLabel: string | null;
  summaryText: string;
  tooltip: string;
  providerIcon: {
    id: string;
    logoUrl?: string | null;
    icon?: { glyph: string };
    strings?: { iconTint?: { light: string; dark: string } };
  };
}

export function describeModelSelection(
  selection: {
    providerId: string;
    model: string;
    reasoningLevel?: string | null;
    serviceTier?: string | null;
  },
  catalog?: ProviderDisplayCatalog | null,
  fallbackProviderName?: string | null,
): ModelSelectionDisplay {
  const meta = catalog?.[selection.providerId];
  const providerName = meta?.name || fallbackProviderName || KNOWN_PROVIDER_NAMES[selection.providerId] || selection.providerId;
  const stripped = selection.model.includes('/') ? selection.model.slice(selection.model.lastIndexOf('/') + 1) : null;
  const rawCatalogModel = meta?.models?.[selection.model] ?? (stripped ? meta?.models?.[stripped] : undefined);
  const modelLabel = rawCatalogModel && !looksLikeRawModelSlug(rawCatalogModel)
    ? rawCatalogModel.trim()
    : humanizeModelId(rawCatalogModel ?? selection.model);
  const reasoningLabel = formatReasoningLevelLabel(selection.reasoningLevel, meta?.reasoningLabels);
  const tierLabel = formatServiceTierLabel(selection.serviceTier, meta?.tierLabels);
  const summaryText = [modelLabel, reasoningLabel, tierLabel].filter(Boolean).join(' ');
  const tooltipBase = [providerName, modelLabel, reasoningLabel, tierLabel].filter(Boolean).join(' · ');
  const tooltip = modelLabel !== selection.model ? `${tooltipBase} (${selection.model})` : tooltipBase;
  const providerIcon: ModelSelectionDisplay['providerIcon'] = {
    id: selection.providerId,
    ...(meta?.logoUrl !== undefined ? { logoUrl: meta.logoUrl } : {}),
    ...(meta?.iconGlyph ? { icon: { glyph: meta.iconGlyph } } : {}),
    ...(meta?.iconTint ? { strings: { iconTint: meta.iconTint } } : {}),
  };
  return {
    providerId: selection.providerId,
    providerName,
    modelLabel,
    reasoningLabel,
    tierLabel,
    summaryText,
    tooltip,
    providerIcon,
  };
}
