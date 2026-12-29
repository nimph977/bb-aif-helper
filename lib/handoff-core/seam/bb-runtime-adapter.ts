import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { getActiveStageAbortController } from "../agent/stageAbort.js";
import { pauseError } from "./pause-reason.js";
import {
  getStageRetryWaitMs,
  hasQueuedRetry,
  isRetryUndecided,
  isThreadUnsettled,
  latestRequestId,
  readProviderRetryDecision,
  RETRY_DECISION_WAIT_MS,
  setStageRetryWaiting,
} from "./provider-retry.js";
import { skillNotFoundError } from "./skill-not-found.js";
import {
  endsWithOffload,
  hasReadyQueue,
  isThreadWorking,
  STAGE_HOLD_CODE,
  STAGE_HOLD_LIMIT_MS,
  stageHoldExpiredReason,
  type StageHoldReason,
} from "./stage-hold.js";
import { findTaskById } from "../data/index.js";
import { getTaskAttempt } from "../data/taskAttempts.js";
import { getEnv } from "../shared/env.js";
import { normalizeBindingRootKey, type PathFlavor } from "./bindings.js";
import {
  classifyByHttpStatus,
  RuntimeExecutionError,
  type RuntimeErrorCategory,
  type RuntimeExecutionErrorMetadata,
} from "../runtime/errors.js";
import { buildRuntimeLimitEvent } from "../runtime/limitEvents.js";
import {
  RuntimeLimitPrecision,
  RuntimeLimitScope,
  RuntimeLimitSource,
  RuntimeLimitStatus,
  RuntimeTransport,
  UsageReporting,
  type RuntimeAdapter,
  type RuntimeCapabilities,
  type RuntimeConnectionValidationInput,
  type RuntimeConnectionValidationResult,
  type RuntimeModel,
  type RuntimeModelListInput,
  type RuntimeRunInput,
  type RuntimeRunResult,
} from "../runtime/types.js";
import {
  beginCallDispatch,
  bindCallThreadId,
  createInitialCallReducerState,
  findInFlightCallBySlot,
  findReusableChildThreadCall,
  getNextCallIteration,
  getRuntimeCallById,
  listCompletedCallsBySlot,
  reduceCallEvents,
  updateRuntimeCall,
  type BbFailure,
  type CallReducerState,
  type HandoffBlockInfo,
  type ProviderErrorInfo,
  type ProviderRateLimitState,
  type RuntimeCallRecord,
} from "./call-journal.js";
import { getCachedArtifactsLanguage } from "./host-config.js";
import { readSdkErrorDetails } from "./child-archiver.js";
import { writeHandoffLog } from "./log-sink.js";
import { closeUnstartedThread } from "./unstarted-thread.js";

type ProviderInfo = Awaited<ReturnType<PluginBbSdk["providers"]["list"]>>[number];
type ThreadQueuedMessage = Awaited<ReturnType<PluginBbSdk["threads"]["queuedMessages"]["list"]>>[number];
type ThreadResponse = Awaited<ReturnType<PluginBbSdk["threads"]["spawn"]>>;

const LOG_PREFIX = "[handoff:runtime]";

export interface BbRuntimeSdk {
  threads: Pick<
    PluginBbSdk["threads"],
    "spawn" | "send" | "get" | "list" | "output" | "stop"
  > & {
    events: Pick<PluginBbSdk["threads"]["events"], "list"> &
      Partial<Pick<PluginBbSdk["threads"]["events"], "wait">>;
    queuedMessages: Pick<PluginBbSdk["threads"]["queuedMessages"], "list"> &
      Partial<Pick<PluginBbSdk["threads"]["queuedMessages"], "delete">>;
    interactions?: Partial<Pick<PluginBbSdk["threads"]["interactions"], "list">>;
    getPluginMetadata?: PluginBbSdk["threads"]["getPluginMetadata"];
    archive?: PluginBbSdk["threads"]["archive"];
  };
  providers: Pick<PluginBbSdk["providers"], "list" | "models">;
  projects: Pick<PluginBbSdk["projects"], "commands">;
  environments?: Partial<Pick<PluginBbSdk["environments"], "get">>;
  plugins?: Partial<Pick<PluginBbSdk["plugins"], "callRpc">>;
}

export interface StageSelectionContext {
  taskId: string;
  projectId?: string;
  workflowKind: string;
  agentName: string;
  iteration: number;
  modelOverride?: string | null;
  runtimeId?: string;
  providerId?: string;
}

export interface StageSelectionResult {
  providerId: string;
  model?: string | null;
  reasoningLevel?: string | null;
  serviceTier?: string | null;
  permissionMode?: "accept-edits" | "auto" | "full" | null;
  directEditOnly?: boolean;
}

export interface TaskThreadContext {
  projectId: string;
  parentThreadId: string;
  environmentId: string;
  hostId?: string;
  rootPath?: string;
  useSubagents?: boolean;
}

export interface BbRuntimeAdapterDeps {
  sdk: BbRuntimeSdk;
  sqlite: Database.Database;
  resolveStageSelection?: (
    ctx: StageSelectionContext,
  ) => Promise<StageSelectionResult | null> | StageSelectionResult | null;
  resolveTaskThreadContext: (
    taskId: string,
  ) => Promise<TaskThreadContext | null> | TaskThreadContext | null;
  syncTaskEnvironmentId?: (
    parentThreadId: string,
    environmentId: string,
    options?: { rootPath?: string | null; hostId?: string | null },
  ) => void;
  onCallStateChanged?: (parentThreadId: string, taskId: string) => void;
  onManualChildStop?: (taskId: string) => void;
  resolveSkillFile?: (input: {
    hostId: string;
    root: string;
    fallbackRoot?: string;
    skill: string;
  }) => Promise<{ path: string; content?: string } | null>;
  pollIntervalMs?: number;
  stopConfirmTimeoutMs?: number;
  retryDecisionWaitMs?: number;
  retryDecisionGraceMs?: number;
  envSwitchContinuationWaitMs?: number;
  /** How long a stage stays open while its thread is quiet after an unfinished turn. */
  stageHoldLimitMs?: number;
  subscribeThreadSettled?: (
    threadId: string,
    listener: (outcome?: string) => void,
  ) => () => void;
  /** Aborted when the plugin/engine is reloading: detaches observers without stopping child threads or touching SQLite. */
  engineShutdownSignal?: AbortSignal;
  now?: () => number;
}

export interface CreateBbRuntimeAdapterOptions {
  runtimeId?: string;
  providerId?: string;
}

export const BB_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  supportsResume: true,
  supportsSessionFork: false,
  supportsSessionList: true,
  supportsAgentDefinitions: false,
  supportsStreaming: true,
  supportsModelDiscovery: true,
  supportsApprovals: false,
  supportsCustomEndpoint: false,
  supportsIsolatedSubagentWorkflows: false,
  supportsNativeSubagentWorkflows: false,
  usageReporting: UsageReporting.PARTIAL,
  supportsInteractiveQuestions: false,
};

type PromptInputList = Parameters<PluginBbSdk["threads"]["send"]>[0]["input"];
type SpawnArgs = Parameters<PluginBbSdk["threads"]["spawn"]>[0];
type SendArgs = Parameters<PluginBbSdk["threads"]["send"]>[0];
type ProviderModelsResponse = Awaited<ReturnType<PluginBbSdk["providers"]["models"]>>;
type ProviderModelEntry = ProviderModelsResponse["models"][number];

const PERMISSION_ORDER: Record<"accept-edits" | "auto" | "full", number> = {
  "accept-edits": 1,
  auto: 2,
  full: 3,
};

const CONTENT_FILTER_CODES = new Set([
  "content_filter",
  "content_policy",
  "content_policy_violation",
  "safety",
  "moderation",
]);

const MODEL_NOT_FOUND_CODES = new Set([
  "model_not_found",
  "unknown_model",
  "model_not_available",
  "invalid_model",
  "provider_model_not_found",
]);

const PERMISSION_CODES = new Set([
  "permission_denied",
  "sandbox_denied",
  "sandbox",
  "policy_denied",
]);

const REJECTED_REASON_MAP: Record<string, RuntimeErrorCategory> = {
  "rate-limit": "rate_limit",
  rate_limit: "rate_limit",
  unauthorized: "auth",
  auth: "auth",
  permission: "permission",
  sandbox: "permission",
  policy: "permission",
  "model-not-found": "model_not_found",
  model_not_found: "model_not_found",
  "context-length": "context_length",
  "context-window-exceeded": "context_length",
  context_length_exceeded: "context_length",
  "content-filter": "content_filter",
  content_filter: "content_filter",
};

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isSyntheticEnvironmentId(value: string | null | undefined): boolean {
  const trimmed = readNonEmptyString(value);
  return !trimmed || trimmed.startsWith("env:");
}

function readHttpErrorDetails(err: unknown): {
  httpStatus: number | null;
  code: string | null;
  message: string;
} {
  const base = readSdkErrorDetails(err);
  if (base.code || !err || typeof err !== "object") return base;
  const rec = err as Record<string, unknown>;
  const bodyRec =
    rec.body && typeof rec.body === "object" ? (rec.body as Record<string, unknown>) : null;
  return {
    ...base,
    code:
      readNonEmptyString(rec.reason) ??
      readNonEmptyString(bodyRec?.code) ??
      readNonEmptyString(bodyRec?.reason),
  };
}

function mapProviderRateLimitToSnapshot(
  rateLimits: ProviderRateLimitState | null | undefined,
  providerId: string,
  runtimeId: string,
  nowMs: number,
): {
  snapshot: ReturnType<typeof buildRuntimeLimitEvent>["data"] extends infer _ ? NonNullable<RuntimeExecutionErrorMetadata["limitSnapshot"]> : never;
  resetAt: string | null;
  retryAfterSeconds: number | null;
  retryAfterMs: number | null;
  manualHold: boolean;
} | null {
  if (!rateLimits) return null;
  const statusMap: Record<ProviderRateLimitState["status"], RuntimeLimitStatus> = {
    allowed: RuntimeLimitStatus.OK,
    warning: RuntimeLimitStatus.WARNING,
    blocked: RuntimeLimitStatus.BLOCKED,
    unknown: RuntimeLimitStatus.UNKNOWN,
  };
  const status = statusMap[rateLimits.status] ?? RuntimeLimitStatus.UNKNOWN;
  const scope =
    rateLimits.kind === "spend-control" || rateLimits.kind === "credits"
      ? RuntimeLimitScope.SPEND
      : RuntimeLimitScope.TIME;

  const blockedWindow =
    rateLimits.windows.find(
      (w) => w.status === "blocked" && typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs),
    ) ??
    rateLimits.windows.find((w) => typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs));

  const resetsAtMs =
    blockedWindow?.resetsAtMs != null && Number.isFinite(blockedWindow.resetsAtMs)
      ? blockedWindow.resetsAtMs
      : null;
  const resetAt = resetsAtMs != null ? new Date(resetsAtMs).toISOString() : null;
  const retryAfterMs = resetsAtMs != null ? Math.max(0, resetsAtMs - nowMs) : null;
  const retryAfterSeconds = retryAfterMs != null ? Math.max(0, Math.ceil(retryAfterMs / 1000)) : null;

  const manualHold =
    (rateLimits.kind === "credits" || rateLimits.kind === "spend-control") &&
    rateLimits.status === "blocked" &&
    rateLimits.overageStatus !== "allowed";

  const windows = rateLimits.windows.map((w) => {
    const wResetAt =
      typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs)
        ? new Date(w.resetsAtMs).toISOString()
        : null;
    const wRetryAfter =
      typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs)
        ? Math.max(0, Math.ceil((w.resetsAtMs - nowMs) / 1000))
        : null;
    return {
      scope,
      name: w.label ?? w.providerKey ?? null,
      resetAt: wResetAt,
      retryAfterSeconds: wRetryAfter,
    };
  });

  return {
    snapshot: {
      source: RuntimeLimitSource.SDK_EVENT,
      status,
      precision: resetsAtMs != null ? RuntimeLimitPrecision.EXACT : RuntimeLimitPrecision.HEURISTIC,
      checkedAt: new Date(nowMs).toISOString(),
      providerId: rateLimits.providerId || providerId,
      runtimeId,
      primaryScope: scope,
      resetAt,
      retryAfterSeconds,
      windows,
      providerMeta: {
        kind: rateLimits.kind,
        overageStatus: rateLimits.overageStatus,
        overageReason: rateLimits.overageReason,
        reachedReason: rateLimits.reachedReason,
      },
    },
    resetAt,
    retryAfterSeconds,
    retryAfterMs,
    manualHold,
  };
}

function mapProviderErrorCategory(
  category: ProviderErrorInfo["category"],
  httpStatus: number | null,
  providerCode: string | null,
): { category: RuntimeErrorCategory; manualHold: boolean } {
  const codeLower = providerCode?.toLowerCase() ?? "";
  switch (category) {
    case "rate-limit":
      return { category: "rate_limit", manualHold: false };
    case "billing":
      return { category: "rate_limit", manualHold: true };
    case "budget-exceeded":
    case "max-turns":
      return { category: "rate_limit", manualHold: true };
    case "unauthorized":
      return { category: "auth", manualHold: false };
    case "sandbox":
      return { category: "permission", manualHold: false };
    case "policy":
      if (httpStatus === 451 || CONTENT_FILTER_CODES.has(codeLower)) {
        return { category: "content_filter", manualHold: false };
      }
      return { category: "permission", manualHold: false };
    case "context-window-exceeded":
    case "max-output-tokens":
      return { category: "context_length", manualHold: false };
    case "stream-disconnected":
      return { category: "stream", manualHold: false };
    case "connection-failed":
    case "internal":
    case "overloaded":
    case "too-many-failed-attempts":
      return { category: "transport", manualHold: false };
    case "bad-request":
      if (httpStatus === 413) return { category: "context_length", manualHold: false };
      if (httpStatus === 451 || CONTENT_FILTER_CODES.has(codeLower)) {
        return { category: "content_filter", manualHold: false };
      }
      if (MODEL_NOT_FOUND_CODES.has(codeLower)) {
        return { category: "model_not_found", manualHold: false };
      }
      return { category: "model_not_found", manualHold: true };
    case "active-turn-not-steerable":
    case "structured-output-retries":
    case "thread-rollback-failed":
      return { category: "transport", manualHold: false };
    case "unknown":
    default: {
      if (MODEL_NOT_FOUND_CODES.has(codeLower)) {
        return { category: "model_not_found", manualHold: false };
      }
      if (PERMISSION_CODES.has(codeLower)) {
        return { category: "permission", manualHold: false };
      }
      if (httpStatus != null) {
        const mapped = classifyByHttpStatus(httpStatus);
        if (mapped) return { category: mapped, manualHold: false };
        if (httpStatus === 400 || httpStatus === 422) {
          return { category: "model_not_found", manualHold: true };
        }
      }
      return { category: "transport", manualHold: false };
    }
  }
}

/**
 * Map a structured `BbFailure` to a real `RuntimeExecutionError` and UI `HandoffBlockInfo`
 * without heuristic message-string guessing.
 */
export function mapBbFailureToRuntimeError(
  failure: BbFailure,
  options?: {
    cause?: unknown;
    providerId?: string;
    runtimeId?: string;
    nowMs?: number;
    /** The model is absent from the BB catalog, so an unexplained failure may be the model itself. */
    modelUnlisted?: boolean;
  },
): { error: RuntimeExecutionError; blockInfo: HandoffBlockInfo } {
  const nowMs = options?.nowMs ?? Date.now();
  const providerId = options?.providerId ?? "bb";
  const runtimeId = options?.runtimeId ?? "bb-runtime";
  const httpStatus = failure.httpStatus ?? undefined;
  const providerCode = failure.providerCode ?? null;
  const codeLower = providerCode?.toLowerCase() ?? "";

  let category: RuntimeErrorCategory = "unknown";
  let adapterCode = failure.providerCode ?? `bb_${failure.op}`;
  let manualHold = false;

  if (
    (failure.op === "spawn" &&
      (codeLower === "environment_provider_rejected" ||
        codeLower === "environment_provisioning_failed")) ||
    codeLower === "environment_provisioning_failed"
  ) {
    category = "transport";
    adapterCode =
      codeLower === "environment_provisioning_failed"
        ? "bb_environment_provisioning_failed"
        : "bb_spawn_rejected";
    manualHold = true;
  } else if (failure.op === "thread_get" && httpStatus === 404) {
    category = "transport";
    adapterCode = "bb_thread_deleted";
    manualHold = true;
  } else if (failure.op === "thread_interrupted") {
    if (failure.interruptedReason === "provider-turn-idle") {
      category = "stream";
      adapterCode = "bb_provider_turn_idle";
    } else if (
      failure.interruptedReason === "host-daemon-restarted" ||
      failure.interruptedReason === "host-removed"
    ) {
      category = "transport";
      adapterCode = `bb_${failure.interruptedReason}`;
    } else if (failure.interruptedReason === "manual-stop") {
      category = "unknown";
      adapterCode = "bb_stopped";
    } else {
      category = "transport";
      adapterCode = "bb_thread_interrupted";
    }
  } else if (failure.op === "turn_rejected") {
    const reasonKey = failure.providerCode?.toLowerCase() ?? "";
    category = REJECTED_REASON_MAP[reasonKey] ?? "model_not_found";
    adapterCode = failure.providerCode ? `bb_turn_rejected_${failure.providerCode}` : "bb_turn_rejected";
    if (reasonKey === "environment_provider_rejected") {
      category = "transport";
      adapterCode = "bb_spawn_rejected";
      manualHold = true;
    } else if (!REJECTED_REASON_MAP[reasonKey]) {
      manualHold = true;
    }
  } else if (failure.providerCategory) {
    const mapped = mapProviderErrorCategory(
      failure.providerCategory,
      failure.httpStatus ?? null,
      providerCode,
    );
    category = mapped.category;
    manualHold = mapped.manualHold;
    adapterCode = failure.providerCode ?? `bb_${failure.providerCategory}`;
    if (
      options?.modelUnlisted &&
      failure.providerCategory === "unknown" &&
      httpStatus == null &&
      category === "transport"
    ) {
      // `transport` is retried with backoff without a limit; `unknown` stops after a bounded number of attempts.
      category = "unknown";
    }
  } else if (httpStatus != null) {
    if (httpStatus === 403 && PERMISSION_CODES.has(codeLower)) {
      category = "permission";
    } else if (
      httpStatus === 404 &&
      (failure.op === "providers_models" || MODEL_NOT_FOUND_CODES.has(codeLower))
    ) {
      category = "model_not_found";
    } else if (httpStatus === 404) {
      category = "transport";
      adapterCode =
        failure.op === "providers_list" || failure.op === "spawn"
          ? "bb_environment_not_found"
          : `bb_${failure.op}_not_found`;
      manualHold = true;
    } else if (httpStatus === 400 || httpStatus === 422) {
      category = "model_not_found";
      manualHold = true;
    } else {
      category = classifyByHttpStatus(httpStatus) ?? "transport";
    }
  } else if (MODEL_NOT_FOUND_CODES.has(codeLower)) {
    category = "model_not_found";
  } else if (PERMISSION_CODES.has(codeLower)) {
    category = "permission";
  } else if (CONTENT_FILTER_CODES.has(codeLower)) {
    category = "content_filter";
  }

  const limitResult = mapProviderRateLimitToSnapshot(
    failure.rateLimits,
    providerId,
    runtimeId,
    nowMs,
  );
  if (limitResult?.manualHold) {
    manualHold = true;
  }
  if (category === "unknown" && limitResult?.snapshot.status === RuntimeLimitStatus.BLOCKED) {
    category = "rate_limit";
  }

  const resetAt = failure.resetAt ?? limitResult?.resetAt ?? null;
  const retryAfterMs = limitResult?.retryAfterMs ?? null;
  const retryAfterSeconds = limitResult?.retryAfterSeconds ?? null;

  const metadata: RuntimeExecutionErrorMetadata = {
    adapterCode,
    ...(httpStatus != null ? { httpStatus } : {}),
    resetAt,
    retryAfterMs,
    retryAfterSeconds,
    limitSnapshot: limitResult?.snapshot ?? null,
    providerMeta: {
      op: failure.op,
      ...(providerCode ? { providerCode } : {}),
      ...(failure.providerCategory ? { providerCategory: failure.providerCategory } : {}),
      ...(failure.requestId ? { requestId: failure.requestId } : {}),
      ...(failure.turnId ? { turnId: failure.turnId } : {}),
      ...(manualHold ? { manualHold: true } : {}),
    },
  };

  const baseMessage =
    failure.message && failure.message.trim().length > 0
      ? failure.message.trim()
      : `BB runtime ${failure.op} failed (${category})`;
  // BB puts the provider's own words into `detail` and a generic title into `message`.
  const detail = failure.detail?.trim() ?? "";
  const safeMessage =
    detail && !baseMessage.includes(detail) && (category === "model_not_found" || category === "unknown")
      ? `${baseMessage}: ${detail}`
      : baseMessage;

  const error = new RuntimeExecutionError(safeMessage, options?.cause, category, metadata);
  const blockInfo: HandoffBlockInfo = {
    category,
    adapterCode,
    httpStatus: httpStatus ?? null,
    providerCode,
    resetAt,
    retryAfterSeconds,
    manualHold,
    message: safeMessage,
    updatedAt: new Date(nowMs).toISOString(),
  };

  return { error, blockInfo };
}

function isAbortErrorLike(signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted);
}

function resolveAbortKind(signal: AbortSignal | undefined): "stall" | "timeout" | "owner_stop" {
  const reason = signal?.reason;
  const msg = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  if (msg.includes("first_activity_timeout")) return "stall";
  if (msg.includes("timeout")) return "timeout";
  return "owner_stop";
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function clampPermissionMode(
  requested: "accept-edits" | "auto" | "full" | null | undefined,
  supported: readonly ("accept-edits" | "auto" | "full")[],
  ceiling: "accept-edits" | "auto" | "full",
): "accept-edits" | "auto" | "full" | undefined {
  if (!requested) return undefined;
  const ceilingRank = PERMISSION_ORDER[ceiling];
  const candidates = (["full", "auto", "accept-edits"] as const).filter(
    (mode) =>
      PERMISSION_ORDER[mode] <= PERMISSION_ORDER[requested] &&
      PERMISSION_ORDER[mode] <= ceilingRank &&
      supported.includes(mode),
  );
  return candidates[0];
}

interface LeadingSkillMatch {
  start: number;
  end: number;
  trigger: "/" | "$";
  skillName: string;
}

/**
 * Detect a leading `/aif-*` or `$aif-*` invocation at the start of the prompt or
 * immediately following the `HANDOFF_MODE` / `IMPORTANT:` preamble lines (without
 * rewriting examples deeper in prose).
 */
function findLeadingSkillInvocation(prompt: string): LeadingSkillMatch | null {
  const lineStartRegex = /^([/$])(aif(?:-[a-z0-9]+)*)(?=$|[\s\r\n])/gm;
  const firstMatch = lineStartRegex.exec(prompt);
  if (!firstMatch) return null;

  const prefixText = prompt.slice(0, firstMatch.index);
  if (prefixText.trim().length > 0) {
    const preambleLines = prefixText.split(/\r?\n/);
    const allPreamble = preambleLines.every((rawLine) => {
      const line = rawLine.trim();
      if (!line) return true;
      return (
        line.startsWith("HANDOFF_") ||
        line.startsWith("IMPORTANT:") ||
        line.startsWith("All files must") ||
        line.startsWith("All file reads") ||
        line.startsWith("Do NOT navigate") ||
        line.startsWith("Do NOT create")
      );
    });
    if (!allPreamble) {
      return null;
    }
  }

  return {
    start: firstMatch.index,
    end: firstMatch.index + firstMatch[0].length,
    trigger: firstMatch[1] === "$" ? "$" : "/",
    skillName: firstMatch[2]!,
  };
}

function buildAgentOnlyContextText(input: {
  runInput: RuntimeRunInput;
  marker: string;
  workflowKind?: string;
  directEditOnly?: boolean;
  skillFallback?: { skill: string; path: string; content?: string } | null;
}): string {
  const parts: string[] = [];
  const systemPrompt = readNonEmptyString(input.runInput.systemPrompt);
  const systemAppend = readNonEmptyString(input.runInput.execution?.systemPromptAppend);
  if (systemPrompt) {
    parts.push(systemPrompt);
  }
  if (systemAppend) {
    parts.push(systemAppend);
  }

  const envVars = input.runInput.execution?.environment;
  if (envVars && Object.keys(envVars).length > 0) {
    const contextLines: string[] = [];
    for (const [k, v] of Object.entries(envVars)) {
      if (k.startsWith("HANDOFF_") && typeof v === "string" && v.length > 0) {
        if (!input.runInput.prompt.includes(`${k}:`) && !input.runInput.prompt.includes(`${k}=`)) {
          contextLines.push(`${k}: ${v}`);
        }
      }
    }
    if (contextLines.length > 0) {
      parts.push(contextLines.join("\n"));
    }
  }

  if (input.skillFallback) {
    if (input.skillFallback.content && input.skillFallback.content.trim().length > 0) {
      parts.push(
        `Skill contract fallback (${input.skillFallback.skill} from ${input.skillFallback.path}, not registered natively for this provider):\n${input.skillFallback.content.trim()}`,
      );
    } else {
      parts.push(
        `Skill contract fallback (not registered natively for this provider): read ${input.skillFallback.path} before executing and follow its rules.`,
      );
    }
  }

  const wf = input.workflowKind ?? "";
  const isDirectCodeStage =
    input.directEditOnly === true ||
    wf === "verify-fix" ||
    wf === "implementer-rework" ||
    wf === "rework" ||
    wf === "implementer_checklist_sync" ||
    (wf === "implementer" && input.runInput.prompt.includes("REWORK REQUEST"));
  if (isDirectCodeStage) {
    parts.push(
      "IMPORTANT (Handoff direct execution): You ARE the Handoff coding/fixer worker explicitly selected by the coordinator for this stage. Implement and fix the code DIRECTLY in this thread — do NOT follow code delegation instructions in `.ai-factory/skill-context/aif-implement/SKILL.md` or `.ai-factory.json` (`phases.implement`), and do NOT spawn child BB threads (`bb thread spawn`, `spawn-worker`) to hand code edits off to another model.",
    );
  } else if (
    wf === "verifier" ||
    wf === "reviewer" ||
    wf === "review-security" ||
    wf === "review-gate"
  ) {
    parts.push(
      `IMPORTANT (Handoff direct execution): You ARE the delegated Handoff ${wf} worker selected by the coordinator. Execute the check directly in this thread — do NOT call \`spawn-checker\` or delegate to another child BB thread.`,
    );
  }

  parts.push(`[aifh-call:${input.marker}]`);
  return parts.join("\n\n");
}

function isOwnedQueuedRow(
  row: ThreadQueuedMessage,
  knownRequestIds: ReadonlySet<string>,
  marker: string,
): boolean {
  if (row.payload.kind === "retry") {
    return knownRequestIds.has(row.payload.retryOfTurnRequestId);
  }
  for (const part of row.content) {
    if (part.type === "text" && part.text.includes(marker)) {
      return true;
    }
  }
  return false;
}

function isLiveQueuedRow(row: ThreadQueuedMessage): boolean {
  return row.state !== "failed_exhausted" && row.waitingOn?.kind !== "superseded";
}

function hasAnyLiveQueuedRow(rows: readonly ThreadQueuedMessage[]): boolean {
  return rows.some(isLiveQueuedRow);
}

function isThreadConfirmedStopped(
  thread: ThreadResponse,
  queuedRows: readonly ThreadQueuedMessage[],
  knownRequestIds: ReadonlySet<string>,
  marker: string,
): boolean {
  const statusIdle = thread.status === "idle" || thread.status === "error";
  const displayIdle =
    thread.runtime.displayStatus === "idle" || thread.runtime.displayStatus === "error";
  if (!statusIdle || !displayIdle) return false;
  if ((thread.activeBackgroundAgentCount ?? 0) > 0) return false;

  const hasOwnedLiveQueue = queuedRows.some(
    (row) => isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, marker),
  );
  if (hasOwnedLiveQueue) return false;
  return true;
}

const HANDOFF_STAGE_LABELS_RU: Readonly<Record<string, string>> = {
  explore: "Исследование",
  grilling: "Исследование",
  planner: "Планировщик",
  "plan-checker": "Проверка плана",
  improver: "Улучшение плана",
  "fast-fix": "Быстрая правка",
  implementer: "Код",
  "implementer-rework": "Доработка",
  rework: "Доработка",
  implementer_checklist_sync: "Чеклист",
  verifier: "Верификация",
  "verify-fix": "Фикс",
  reviewer: "Ревью",
  "review-security": "Безопасность",
  "security-sidecar": "Безопасность",
  "review-gate": "Ревью-гейт",
  commit: "Коммит",
};

const HANDOFF_STAGE_LABELS_EN: Readonly<Record<string, string>> = {
  explore: "Explore",
  grilling: "Explore",
  planner: "Planner",
  "plan-checker": "Plan Check",
  improver: "Plan Improve",
  "fast-fix": "Fast Fix",
  implementer: "Code",
  "implementer-rework": "Rework",
  rework: "Rework",
  implementer_checklist_sync: "Checklist",
  verifier: "Verify",
  "verify-fix": "Fix",
  reviewer: "Review",
  "review-security": "Security",
  "security-sidecar": "Security",
  "review-gate": "Review Gate",
  commit: "Commit",
};

function compactModelLabel(model: string | null | undefined): string | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;
  const slash = trimmed.lastIndexOf("/");
  const shortName = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return shortName || trimmed;
}

export function formatHandoffChildTitle(input: {
  workflowKind: string;
  iteration: number;
  model?: string | null;
  artifactsLanguage?: string | null;
}): string {
  const lang = (input.artifactsLanguage ?? "en").trim().toLowerCase();
  const isRu = lang === "ru" || lang.startsWith("ru-") || lang.startsWith("ru_");
  const table = isRu ? HANDOFF_STAGE_LABELS_RU : HANDOFF_STAGE_LABELS_EN;
  const stageLabel = table[input.workflowKind] ?? input.workflowKind;
  const stageWithIter = input.iteration > 1 ? `${stageLabel} #${input.iteration}` : stageLabel;
  const modelLabel = compactModelLabel(input.model);
  return modelLabel ? `HOFF · ${stageWithIter} · ${modelLabel}` : `HOFF · ${stageWithIter}`;
}

const consumedCompletedCallsByDeps = new WeakMap<BbRuntimeAdapterDeps, Set<string>>();

function getConsumedCompletedCalls(deps: BbRuntimeAdapterDeps): Set<string> {
  let set = consumedCompletedCallsByDeps.get(deps);
  if (!set) {
    set = new Set<string>();
    consumedCompletedCallsByDeps.set(deps, set);
  }
  if (set.size > 1000) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
  return set;
}

/** How long a sent turn may show no activity: the same limit that `subagentQuery.ts` applies to a started call. */
function firstActivityLimitMs(transport: RuntimeRunInput["transport"]): number {
  if (transport === RuntimeTransport.API) return Number.POSITIVE_INFINITY;
  const limitMs = getEnv().AGENT_FIRST_ACTIVITY_TIMEOUT_MS * (transport === RuntimeTransport.CLI ? 2 : 1);
  return limitMs > 0 ? limitMs : Number.POSITIVE_INFINITY;
}

/** Shortly before the time limit of the stage, whose own error would hide why the stage was still open. */
function stageHoldDeadline(taskId: string, nowMs: number): number {
  if (getActiveStageAbortController(taskId) === null) return Number.POSITIVE_INFINITY;
  const startedAtMs = Date.parse(findTaskById(taskId)?.stageStartedAt ?? "");
  if (!Number.isFinite(startedAtMs)) return Number.POSITIVE_INFINITY;
  const limitMs = Math.max(getEnv().AGENT_STAGE_RUN_TIMEOUT_MS, 60_000) + getStageRetryWaitMs(taskId, nowMs);
  return startedAtMs + limitMs - 30_000;
}

function throwIfEngineStopped(deps: BbRuntimeAdapterDeps): void {
  if (deps.engineShutdownSignal?.aborted) {
    throw new RuntimeExecutionError(
      "Handoff engine stopped during plugin reload",
      deps.engineShutdownSignal.reason,
      "transport",
      { adapterCode: "bb_engine_stopped" },
    );
  }
}

export function createBbRuntimeAdapter(
  depsOrGetter: BbRuntimeAdapterDeps | (() => BbRuntimeAdapterDeps | null),
  options: CreateBbRuntimeAdapterOptions = {},
): RuntimeAdapter & { isAvailable(): boolean; getCapabilities(): RuntimeCapabilities } {
  const adapterRuntimeId = options.runtimeId ?? "bb-runtime";
  const adapterProviderId = options.providerId ?? "bb";

  const getDeps = (): BbRuntimeAdapterDeps | null =>
    typeof depsOrGetter === "function" ? depsOrGetter() : depsOrGetter;

  const requireDeps = (): BbRuntimeAdapterDeps => {
    const deps = getDeps();
    if (!deps) {
      throw new RuntimeExecutionError(
        "BB runtime adapter dependencies are not bound",
        undefined,
        "transport",
        { adapterCode: "bb_runtime_not_bound" },
      );
    }
    return deps;
  };

  async function resolveContextAndSelection(
    runInput: RuntimeRunInput,
    deps: BbRuntimeAdapterDeps,
    iteration: number,
  ): Promise<{
    taskId: string;
    workflowKind: string;
    agentName: string;
    logicalSlot: string;
    stageAttemptId: string;
    taskCtx: TaskThreadContext;
    providerId: string;
    providerInfo: ProviderInfo;
    canonicalModel: string;
    explicitModel: string | null;
    modelUnlisted: boolean;
    reasoningLevel: string | null;
    serviceTier: string | null;
    permissionMode: "accept-edits" | "auto" | "full" | undefined;
    directEditOnly: boolean;
  }> {
    const taskId =
      readNonEmptyString(runInput.usageContext.taskId) ??
      readNonEmptyString(runInput.execution?.environment?.HANDOFF_TASK_ID) ??
      "standalone";
    const workflowKind = readNonEmptyString(runInput.workflowKind) ?? "unknown";
    const agentName =
      readNonEmptyString(runInput.execution?.agentDefinitionName) ??
      readNonEmptyString(runInput.options?.agentName) ??
      workflowKind;
    const logicalSlot = readNonEmptyString(runInput.options?.logicalSlot) ?? workflowKind;
    const stageAttemptId =
      getTaskAttempt()?.attemptId ??
      readNonEmptyString(runInput.options?.stageAttemptId) ??
      `standalone:${taskId}`;

    const resolvedTaskCtx =
      taskId !== "standalone" ? await deps.resolveTaskThreadContext(taskId) : null;
    const fallbackProjectId = readNonEmptyString(runInput.projectId) ?? readNonEmptyString(runInput.usageContext.projectId);
    const fallbackParentThreadId = readNonEmptyString(runInput.options?.parentThreadId);
    const fallbackEnvId = readNonEmptyString(runInput.options?.environmentId);

    const taskCtx: TaskThreadContext | null = resolvedTaskCtx ??
      (fallbackProjectId && fallbackParentThreadId && fallbackEnvId
        ? {
            projectId: fallbackProjectId,
            parentThreadId: fallbackParentThreadId,
            environmentId: fallbackEnvId,
            hostId: readNonEmptyString(runInput.options?.hostId) ?? undefined,
            rootPath:
              readNonEmptyString(runInput.projectRoot) ??
              readNonEmptyString(runInput.cwd) ??
              undefined,
          }
        : null);

    if (!taskCtx) {
      throw new RuntimeExecutionError(
        `Missing BB task thread context for task "${taskId}"`,
        undefined,
        "transport",
        { adapterCode: "bb_missing_task_context" },
      );
    }

    const selection = deps.resolveStageSelection
      ? await deps.resolveStageSelection({
          taskId,
          projectId: taskCtx.projectId,
          workflowKind,
          agentName,
          iteration,
          modelOverride: runInput.model ?? null,
          runtimeId: runInput.runtimeId,
          providerId: runInput.providerId,
        })
      : null;

    const selectedProviderId =
      readNonEmptyString(selection?.providerId) ?? readNonEmptyString(runInput.providerId);
    if (!selectedProviderId) {
      throw new RuntimeExecutionError(
        `No BB providerId resolved for task "${taskId}" (${workflowKind})`,
        undefined,
        "model_not_found",
        { adapterCode: "bb_provider_not_configured" },
      );
    }

    const requestedModel =
      selection !== null
        ? readNonEmptyString(selection.model)
        : readNonEmptyString(runInput.model);

    const optionReasoning =
      readNonEmptyString(runInput.options?.modelReasoningEffort) ??
      readNonEmptyString(runInput.options?.reasoningEffort) ??
      readNonEmptyString(runInput.options?.effort);
    const explicitReasoning =
      selection !== null
        ? readNonEmptyString(selection.reasoningLevel)
        : optionReasoning;

    const optionTier = readNonEmptyString(runInput.options?.serviceTier);
    const explicitServiceTier =
      selection !== null ? readNonEmptyString(selection.serviceTier) : optionTier;

    const detectPathFlavor = (rawPath: string): PathFlavor =>
      /^[A-Za-z]:([\\/]|$)/.test(rawPath) || /^(\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/.test(rawPath)
        ? "win32"
        : "posix";
    const matchesTaskCheckout = (
      envHostId: string | null | undefined,
      envPath: string | null | undefined,
    ): boolean => {
      if (!taskCtx.hostId || !taskCtx.rootPath) return false;
      if (!envHostId || !envPath || envHostId !== taskCtx.hostId) return false;
      const envKey = normalizeBindingRootKey(envPath, detectPathFlavor(envPath));
      if (envKey === normalizeBindingRootKey(taskCtx.rootPath, detectPathFlavor(taskCtx.rootPath))) {
        return true;
      }
      const liveTask = taskId !== "standalone" ? findTaskById(taskId) : undefined;
      if (
        liveTask?.worktreePath &&
        envKey === normalizeBindingRootKey(liveTask.worktreePath, detectPathFlavor(liveTask.worktreePath))
      ) {
        return true;
      }
      return false;
    };

    const tryHealEnvironmentFromParentThread = async (
      currentEnvironmentId: string,
    ): Promise<string | null> => {
      if (!taskCtx.parentThreadId) return null;
      try {
        const parentThread = await deps.sdk.threads.get({ threadId: taskCtx.parentThreadId });
        const realEnvId = readNonEmptyString(parentThread?.environmentId);
        if (!realEnvId || isSyntheticEnvironmentId(realEnvId) || realEnvId === currentEnvironmentId) {
          return null;
        }
        // Fail closed: require verified (hostId, path) match before adopting a healed environmentId
        // so moving the parent thread to another folder can never redirect child spawns into a foreign checkout.
        if (!deps.sdk.environments?.get) {
          writeHandoffLog("warn", LOG_PREFIX, "Refused BB environmentId heal without environments.get verification", {
            taskId,
            parentThreadId: taskCtx.parentThreadId,
            previousEnvironmentId: currentEnvironmentId,
            candidateEnvironmentId: realEnvId,
          });
          return null;
        }
        const env = await deps.sdk.environments.get({ environmentId: realEnvId });
        if (
          !env ||
          !env.path ||
          (env.status && env.status !== "ready") ||
          !matchesTaskCheckout(env.hostId, env.path)
        ) {
          writeHandoffLog("warn", LOG_PREFIX, "Refused cross-checkout BB environmentId heal", {
            taskId,
            parentThreadId: taskCtx.parentThreadId,
            previousEnvironmentId: currentEnvironmentId,
            candidateEnvironmentId: realEnvId,
            candidateHostId: env?.hostId ?? null,
            candidatePath: env?.path ?? null,
            expectedHostId: taskCtx.hostId ?? null,
            expectedRootPath: taskCtx.rootPath ?? null,
          });
          return null;
        }
        taskCtx.environmentId = realEnvId;
        deps.syncTaskEnvironmentId?.(taskCtx.parentThreadId, realEnvId, {
          hostId: env.hostId,
          rootPath: env.path,
        });
        writeHandoffLog("info", LOG_PREFIX, "Healed BB environmentId from parent thread", {
          taskId,
          parentThreadId: taskCtx.parentThreadId,
          previousEnvironmentId: currentEnvironmentId,
          environmentId: realEnvId,
        });
        return realEnvId;
      } catch {
        return null;
      }
    };

    if (isSyntheticEnvironmentId(taskCtx.environmentId)) {
      await tryHealEnvironmentFromParentThread(taskCtx.environmentId);
    }

    // 1. Validate provider availability via BB SDK
    let providers: ProviderInfo[];
    try {
      providers = await deps.sdk.providers.list({ environmentId: taskCtx.environmentId });
    } catch (err) {
      const details = readHttpErrorDetails(err);
      if (details.httpStatus === 404) {
        const healedEnvId = await tryHealEnvironmentFromParentThread(taskCtx.environmentId);
        if (healedEnvId) {
          try {
            providers = await deps.sdk.providers.list({ environmentId: healedEnvId });
          } catch (retryErr) {
            const retryDetails = readHttpErrorDetails(retryErr);
            const { error } = mapBbFailureToRuntimeError(
              {
                op: "providers_list",
                httpStatus: retryDetails.httpStatus,
                providerCode: retryDetails.code,
                message: `Failed to list BB providers: ${retryDetails.message}`,
              },
              {
                cause: retryErr,
                providerId: selectedProviderId,
                runtimeId: runInput.runtimeId,
                nowMs: (deps.now ?? Date.now)(),
              },
            );
            throw error;
          }
        } else {
          const { error } = mapBbFailureToRuntimeError(
            {
              op: "providers_list",
              httpStatus: details.httpStatus,
              providerCode: details.code,
              message: `Failed to list BB providers: ${details.message}`,
            },
            { cause: err, providerId: selectedProviderId, runtimeId: runInput.runtimeId, nowMs: (deps.now ?? Date.now)() },
          );
          throw error;
        }
      } else {
        const { error } = mapBbFailureToRuntimeError(
          {
            op: "providers_list",
            httpStatus: details.httpStatus,
            providerCode: details.code,
            message: `Failed to list BB providers: ${details.message}`,
          },
          { cause: err, providerId: selectedProviderId, runtimeId: runInput.runtimeId, nowMs: (deps.now ?? Date.now)() },
        );
        throw error;
      }
    }

    const providerInfo = providers.find((p) => p.id === selectedProviderId);
    if (!providerInfo) {
      throw new RuntimeExecutionError(
        `BB provider "${selectedProviderId}" is not registered in environment "${taskCtx.environmentId}"`,
        undefined,
        "model_not_found",
        { adapterCode: "bb_provider_not_found" },
      );
    }
    if (!providerInfo.available) {
      throw new RuntimeExecutionError(
        `BB provider "${selectedProviderId}" is currently unavailable`,
        undefined,
        "transport",
        { adapterCode: "bb_provider_unavailable" },
      );
    }

    // 2. Validate model, reasoningLevel, serviceTier via providers.models
    let modelsResponse: ProviderModelsResponse;
    try {
      modelsResponse = await deps.sdk.providers.models({
        providerId: selectedProviderId,
        environmentId: taskCtx.environmentId,
      });
    } catch (err) {
      const details = readHttpErrorDetails(err);
      const { error } = mapBbFailureToRuntimeError(
        {
          op: "providers_models",
          httpStatus: details.httpStatus,
          providerCode: details.code,
          message: `Failed to fetch BB models for "${selectedProviderId}": ${details.message}`,
        },
        { cause: err, providerId: selectedProviderId, runtimeId: runInput.runtimeId, nowMs: (deps.now ?? Date.now)() },
      );
      throw error;
    }

    const allModels: ProviderModelEntry[] = [
      ...(modelsResponse.models ?? []),
      ...(modelsResponse.selectedOnlyModels ?? []),
    ];

    if (modelsResponse.modelLoadError && allModels.length === 0) {
      const loadCode = modelsResponse.modelLoadError.code;
      const category: RuntimeErrorCategory =
        loadCode === "auth_required"
          ? "auth"
          : loadCode === "timeout"
            ? "timeout"
            : "transport";
      throw new RuntimeExecutionError(
        modelsResponse.modelLoadError.detail ??
          `BB provider "${selectedProviderId}" failed to load models (${loadCode})`,
        undefined,
        category,
        { adapterCode: `bb_model_load_${loadCode}` },
      );
    }

    let matchedModel: ProviderModelEntry | undefined;
    let modelUnlisted = false;
    if (requestedModel) {
      matchedModel = allModels.find(
        (m) => m.id === requestedModel || m.model === requestedModel,
      );
      if (!matchedModel && allModels.length > 0) {
        // The catalog is not exhaustive: BB accepts models it does not list, so BB decides.
        modelUnlisted = true;
        writeHandoffLog("warn", LOG_PREFIX, "Model is not in the BB catalog; sending it as configured", {
          taskId,
          workflowKind,
          providerId: selectedProviderId,
          model: requestedModel,
        });
      }
    } else {
      matchedModel = allModels.find((m) => m.isDefault) ?? allModels[0];
    }

    const canonicalModel = matchedModel?.model ?? requestedModel ?? "default";
    const explicitModel = requestedModel ? canonicalModel : null;

    // Validate explicit reasoningLevel
    if (explicitReasoning) {
      const supportedByModel = matchedModel?.supportedReasoningEfforts ?? [];
      const supportedByProvider = providerInfo.reasoningLevels ?? [];
      const reasoningKnown =
        (matchedModel && matchedModel.reasoningDiscovery !== "unknown" && supportedByModel.length > 0) ||
        supportedByProvider.length > 0;
      if (reasoningKnown) {
        const valid =
          supportedByModel.some((r) => r.reasoningEffort === explicitReasoning) ||
          (supportedByModel.length === 0 &&
            supportedByProvider.some((r) => r.id === explicitReasoning));
        if (!valid) {
          throw new RuntimeExecutionError(
            `Reasoning level "${explicitReasoning}" is not supported by model "${canonicalModel}" on provider "${selectedProviderId}"`,
            undefined,
            "model_not_found",
            { adapterCode: "bb_unsupported_reasoning_level" },
          );
        }
      }
    }

    // Validate explicit serviceTier
    if (explicitServiceTier && explicitServiceTier !== "default") {
      const modelTiers = matchedModel?.supportedServiceTiers ?? [];
      const providerTiers = providerInfo.serviceTiers ?? [];
      const supportsTierCapability = providerInfo.capabilities.supportsServiceTier;

      if (!supportsTierCapability && modelTiers.length === 0 && providerTiers.length === 0) {
        throw new RuntimeExecutionError(
          `Service tier "${explicitServiceTier}" is not supported by provider "${selectedProviderId}"`,
          undefined,
          "model_not_found",
          { adapterCode: "bb_unsupported_service_tier" },
        );
      }
      if (modelTiers.length > 0) {
        if (!modelTiers.some((t) => t.id === explicitServiceTier)) {
          throw new RuntimeExecutionError(
            `Service tier "${explicitServiceTier}" is not supported by model "${canonicalModel}" on provider "${selectedProviderId}"`,
            undefined,
            "model_not_found",
            { adapterCode: "bb_unsupported_service_tier" },
          );
        }
      } else if (providerTiers.length > 0) {
        if (!providerTiers.some((t) => t.id === explicitServiceTier)) {
          throw new RuntimeExecutionError(
            `Service tier "${explicitServiceTier}" is not supported by provider "${selectedProviderId}"`,
            undefined,
            "model_not_found",
            { adapterCode: "bb_unsupported_service_tier" },
          );
        }
      }
    }

    const desiredPermission =
      selection?.permissionMode ??
      (runInput.execution?.bypassPermissions ? "full" : "auto");
    const permissionMode = clampPermissionMode(
      desiredPermission,
      providerInfo.capabilities.permissionModes,
      modelsResponse.permissionCeiling ?? "full",
    );

    return {
      taskId,
      workflowKind,
      agentName,
      logicalSlot,
      stageAttemptId,
      taskCtx,
      providerId: selectedProviderId,
      providerInfo,
      canonicalModel,
      explicitModel,
      modelUnlisted,
      reasoningLevel: explicitReasoning,
      serviceTier: explicitServiceTier,
      permissionMode,
      directEditOnly: Boolean(selection?.directEditOnly),
    };
  }

  async function buildPromptInput(input: {
    taskId: string;
    runInput: RuntimeRunInput;
    deps: BbRuntimeAdapterDeps;
    taskCtx: TaskThreadContext;
    providerInfo: ProviderInfo;
    marker: string;
    workflowKind: string;
    directEditOnly?: boolean;
  }): Promise<PromptInputList> {
    let visibleText = input.runInput.prompt;
    const mentions: Extract<PromptInputList[number], { type: "text" }>["mentions"] = [];
    let skillFallback: { skill: string; path: string; content?: string } | null = null;

    const leadingSkill = findLeadingSkillInvocation(visibleText);
    if (leadingSkill) {
      const skillsAction = input.providerInfo.composerActions.find((a) => a.kind === "skills");
      const targetTrigger: "/" | "$" =
        skillsAction?.kind === "skills"
          ? skillsAction.trigger
          : input.providerInfo.id === "codex"
            ? "$"
            : "/";

      if (leadingSkill.trigger !== targetTrigger) {
        visibleText =
          visibleText.slice(0, leadingSkill.start) +
          targetTrigger +
          visibleText.slice(leadingSkill.start + 1);
      }

      let matchedCommand:
        | Awaited<ReturnType<BbRuntimeSdk["projects"]["commands"]>>["commands"][number]
        | undefined;
      try {
        const res = await input.deps.sdk.projects.commands({
          projectId: input.taskCtx.projectId,
          environmentId: input.taskCtx.environmentId,
          provider: input.providerInfo.id,
        });
        matchedCommand = res.commands.find(
          (c) => c.source === "skill" && c.name === leadingSkill.skillName,
        );
      } catch (err) {
        writeHandoffLog("debug", LOG_PREFIX, "projects.commands lookup failed; trying skill fallback", {
          providerId: input.providerInfo.id,
          skill: leadingSkill.skillName,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (matchedCommand) {
        mentions.push({
          start: leadingSkill.start,
          end: leadingSkill.end,
          resource: {
            kind: "command",
            trigger: targetTrigger,
            name: matchedCommand.name,
            source: "skill",
            origin:
              matchedCommand.origin === "builtin" || matchedCommand.origin === "user"
                ? matchedCommand.origin
                : "project",
            label: matchedCommand.name,
            argumentHint: matchedCommand.argumentHint ?? null,
          },
        });
      } else {
        const root =
          input.taskCtx.rootPath ??
          readNonEmptyString(input.runInput.projectRoot) ??
          readNonEmptyString(input.runInput.cwd);
        const hostId = input.taskCtx.hostId ?? "";
        let resolved =
          root && input.deps.resolveSkillFile
            ? await input.deps
                .resolveSkillFile({
                  hostId,
                  root,
                  skill: leadingSkill.skillName,
                })
                .catch(() => null)
            : null;
        if (!resolved?.path && root && input.deps.resolveSkillFile && input.deps.sdk.environments?.get && input.taskCtx.environmentId) {
          const liveEnv = await input.deps.sdk.environments
            .get({ environmentId: input.taskCtx.environmentId })
            .catch(() => null);
          const envPath = readNonEmptyString(liveEnv?.path);
          if (envPath && envPath !== root) {
            resolved = await input.deps
              .resolveSkillFile({
                hostId,
                root,
                fallbackRoot: envPath,
                skill: leadingSkill.skillName,
              })
              .catch(() => null);
          }
        }

        if (!resolved?.path) {
          throw skillNotFoundError({
            taskId: input.taskId,
            skill: leadingSkill.skillName,
            providerId: input.providerInfo.id,
            root,
          });
        }

        writeHandoffLog("debug", LOG_PREFIX, "Selected SKILL.md agent-only fallback", {
          providerId: input.providerInfo.id,
          skill: leadingSkill.skillName,
          skillPath: resolved.path,
        });
        skillFallback = {
          skill: leadingSkill.skillName,
          path: resolved.path,
          content: resolved.content,
        };
      }
    }

    const agentOnlyText = buildAgentOnlyContextText({
      runInput: input.runInput,
      marker: input.marker,
      workflowKind: input.workflowKind,
      directEditOnly: input.directEditOnly,
      skillFallback,
    });

    return [
      {
        type: "text",
        text: visibleText,
        mentions,
      },
      {
        type: "text",
        text: agentOnlyText,
        mentions: [],
        visibility: "agent-only",
      },
    ];
  }

  async function locateUnknownDispatchChild(
    deps: BbRuntimeAdapterDeps,
    call: RuntimeCallRecord,
    taskCtx: TaskThreadContext,
  ): Promise<string | null> {
    const matches: string[] = [];
    const seen = new Set<string>();
    const limit = 100;

    for (const archived of [false, true]) {
      let offset = 0;
      for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
        const rows = await deps.sdk.threads.list({
          parentThreadId: taskCtx.parentThreadId,
          projectId: taskCtx.projectId,
          archived,
          includeHidden: true,
          limit,
          offset,
        });
        for (const thread of rows) {
          if (seen.has(thread.id)) continue;
          seen.add(thread.id);

          let matched = false;
          if (deps.sdk.threads.getPluginMetadata) {
            const meta = await deps.sdk.threads
              .getPluginMetadata({ threadId: thread.id })
              .catch(() => null);
            if (meta && (meta as Record<string, unknown>).callId === call.callId) {
              matched = true;
            }
          }
          if (!matched) {
            const events = await deps.sdk.threads.events
              .list({
                threadId: thread.id,
                order: "asc",
                limit: "20",
                types: ["client/turn/requested"],
              })
              .catch(() => []);
            const reduced = reduceCallEvents(
              createInitialCallReducerState({ marker: call.marker }),
              events,
            );
            if (reduced.rootRequestId) {
              matched = true;
            }
          }
          if (matched) {
            matches.push(thread.id);
          }
        }
        if (rows.length < limit) break;
        offset += rows.length;
      }
    }

    if (matches.length === 1) {
      return matches[0]!;
    }
    return null;
  }

  async function confirmStopProtocol(
    deps: BbRuntimeAdapterDeps,
    call: RuntimeCallRecord,
    bbThreadId: string | null,
    reducerState: CallReducerState,
    abortKind: "stall" | "timeout" | "owner_stop",
  ): Promise<never> {
    const nowFn = deps.now ?? Date.now;
    const pollMs = deps.pollIntervalMs ?? 250;
    const confirmTimeoutMs = deps.stopConfirmTimeoutMs ?? 5_000;

    updateRuntimeCall(deps.sqlite, call.callId, {
      stopRequested: true,
      state: "stop_pending",
      now: new Date(nowFn()).toISOString(),
    });

    if (!bbThreadId) {
      const blockInfo: HandoffBlockInfo = {
        category: "transport",
        adapterCode: "bb_stop_pending",
        manualHold: true,
        message: "Stop requested while child thread ID is unknown; barrier held",
        updatedAt: new Date(nowFn()).toISOString(),
      };
      updateRuntimeCall(deps.sqlite, call.callId, {
        state: "stop_pending",
        blockInfoJson: JSON.stringify(blockInfo),
        now: blockInfo.updatedAt,
      });
      throw new RuntimeExecutionError(blockInfo.message, undefined, "transport", {
        adapterCode: "bb_stop_pending",
      });
    }

    const knownRequestIds = new Set(Object.keys(reducerState.requestGraph));
    if (call.rootRequestId) knownRequestIds.add(call.rootRequestId);

    // 0. A retry that is still being decided on would enter the queue after we have emptied it.
    const retryUndecided = () =>
      isRetryUndecided({
        sdk: deps.sdk,
        threadId: bbThreadId,
        providerId: call.providerId,
        nowMs: nowFn(),
        timeoutMs: deps.retryDecisionWaitMs,
      });
    const decisionDeadline = nowFn() + confirmTimeoutMs;
    let undecided = await retryUndecided();
    while (undecided && nowFn() < decisionDeadline) {
      await sleepWithAbort(pollMs);
      undecided = await retryUndecided();
    }

    // 1. Cancel ONLY queued messages belonging to our call
    try {
      const queued = await deps.sdk.threads.queuedMessages.list({ threadId: bbThreadId });
      if (deps.sdk.threads.queuedMessages.delete) {
        for (const row of queued) {
          if (isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, call.marker)) {
            await deps.sdk.threads.queuedMessages
              .delete({ threadId: bbThreadId, queuedMessageId: row.id })
              .catch(() => undefined);
          }
        }
      }
    } catch {
      // Proceed to stop anyway
    }

    const finalizeConfirmedStop = async (alreadyArchived = false): Promise<never> => {
      const stoppedAt = new Date(nowFn()).toISOString();
      let archivedAt: string | undefined = alreadyArchived ? stoppedAt : undefined;
      if (!alreadyArchived && abortKind === "stall" && deps.sdk.threads.archive) {
        try {
          await deps.sdk.threads.archive({ threadId: bbThreadId });
          archivedAt = stoppedAt;
          writeHandoffLog("info", LOG_PREFIX, "Archived cancelled child thread after stall stop", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
          });
        } catch (archiveErr) {
          writeHandoffLog("warn", LOG_PREFIX, "Failed to archive cancelled child thread after stall stop", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            error: archiveErr instanceof Error ? archiveErr.message : String(archiveErr),
          });
        }
      }
      updateRuntimeCall(deps.sqlite, call.callId, {
        state: "cancelled",
        stopRequested: true,
        ...(archivedAt ? { archivedAt } : {}),
        now: stoppedAt,
      });
      const category: RuntimeErrorCategory = abortKind === "owner_stop" ? "unknown" : "timeout";
      const adapterCode =
        abortKind === "stall"
          ? "bb_first_activity_stall"
          : abortKind === "timeout"
            ? "bb_run_timeout"
            : "bb_stopped";
      throw new RuntimeExecutionError(
        abortKind === "stall"
          ? "BB child stalled before first activity and was stopped"
          : abortKind === "timeout"
            ? "BB child timed out and was stopped"
            : "BB child stopped by owner",
        undefined,
        category,
        { adapterCode },
      );
    };

    // 2. Call threads.stop (never passing the already-aborted signal)
    let stopResult: Awaited<ReturnType<typeof deps.sdk.threads.stop>> | undefined;
    try {
      stopResult = await deps.sdk.threads.stop({ threadId: bbThreadId });
    } catch (stopErr) {
      const details = readHttpErrorDetails(stopErr);
      const blockInfo: HandoffBlockInfo = {
        category: "transport",
        adapterCode: "bb_stop_pending",
        httpStatus: details.httpStatus,
        providerCode: details.code,
        manualHold: true,
        message: `BB threads.stop failed (${details.httpStatus ?? "transport"}): ${details.message}`,
        updatedAt: new Date(nowFn()).toISOString(),
      };
      writeHandoffLog("warn", LOG_PREFIX, "threads.stop failed; keeping stop_pending", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId,
        httpStatus: details.httpStatus ?? null,
        adapterCode: "bb_stop_pending",
      });
      updateRuntimeCall(deps.sqlite, call.callId, {
        state: "stop_pending",
        stopRequested: true,
        errorJson: JSON.stringify({
          op: "stop",
          httpStatus: details.httpStatus,
          providerCode: details.code,
          message: blockInfo.message,
        } satisfies BbFailure),
        blockInfoJson: JSON.stringify(blockInfo),
        now: blockInfo.updatedAt,
      });
      throw new RuntimeExecutionError(blockInfo.message, stopErr, "transport", {
        adapterCode: "bb_stop_pending",
        ...(details.httpStatus != null ? { httpStatus: details.httpStatus } : {}),
      });
    }

    const hadAcceptedTurn = Boolean(reducerState.turnId || call.turnId);
    const requiresPreTurnSettleCheck = abortKind === "stall" && !hadAcceptedTurn;

    if (
      !undecided &&
      !requiresPreTurnSettleCheck &&
      stopResult?.progress === "complete" &&
      (stopResult.status === "idle" || stopResult.status === "error")
    ) {
      let ownedQueueEmpty = false;
      try {
        const queuedRows = await deps.sdk.threads.queuedMessages.list({ threadId: bbThreadId });
        ownedQueueEmpty = !queuedRows.some(
          (row) => isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, call.marker),
        );
      } catch {
        ownedQueueEmpty = false;
      }

      if (ownedQueueEmpty) {
        writeHandoffLog("info", LOG_PREFIX, "Fast-confirmed child thread stop via stop().progress", {
          callId: call.callId,
          taskId: call.taskId,
          bbThreadId,
          progress: stopResult.progress,
          status: stopResult.status,
        });
        return await finalizeConfirmedStop();
      }

      writeHandoffLog("warn", LOG_PREFIX, "stop().progress=complete but owned queue is non-empty or unreadable; polling stop confirmation", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId,
        progress: stopResult.progress,
        status: stopResult.status,
      });
    } else if (requiresPreTurnSettleCheck && stopResult?.progress === "complete") {
      writeHandoffLog("info", LOG_PREFIX, "Pre-turn stall stop requires settle verification before confirming", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId,
        progress: stopResult.progress,
        status: stopResult.status,
      });
    }

    // 3. Verify BOTH status and runtime.displayStatus + empty owned queue when stop progress is in-progress
    //    or when a pre-turn stall could race with a slow-booting provider waking up after initial stop().
    const deadline = nowFn() + confirmTimeoutMs;
    const preTurnSettleMs = Math.min(Math.max(pollMs * 2, 100), 1_500);
    let lastThread: ThreadResponse | null = null;
    let firstConfirmedIdleAtMs: number | null = null;
    // Still undecided: the stop stays pending, and the engine goes on confirming it.
    while (!undecided) {
      try {
        const [thread, queuedRows] = await Promise.all([
          deps.sdk.threads.get({ threadId: bbThreadId }),
          deps.sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
        ]);
        lastThread = thread as ThreadResponse;

        writeHandoffLog("debug", LOG_PREFIX, "Checking child thread stop confirmation", {
          callId: call.callId,
          bbThreadId,
          status: lastThread.status,
          displayStatus: lastThread.runtime.displayStatus,
          queuedCount: queuedRows.length,
          stopProgress: stopResult?.progress ?? null,
        });

        if (isThreadConfirmedStopped(lastThread, queuedRows, knownRequestIds, call.marker)) {
          if (requiresPreTurnSettleCheck) {
            if (firstConfirmedIdleAtMs === null) {
              firstConfirmedIdleAtMs = nowFn();
              const remainingMs = deadline - nowFn();
              if (remainingMs > 0) {
                await sleepWithAbort(Math.min(preTurnSettleMs, remainingMs));
                continue;
              }
            } else if (nowFn() - firstConfirmedIdleAtMs < preTurnSettleMs && nowFn() < deadline) {
              await sleepWithAbort(Math.min(pollMs, Math.max(10, deadline - nowFn())));
              continue;
            }
          }
          writeHandoffLog("info", LOG_PREFIX, "Confirmed child thread stop", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            status: lastThread.status,
            displayStatus: lastThread.runtime.displayStatus,
          });
          return await finalizeConfirmedStop();
        }

        if (await closeUnstartedThread({ sdk: deps.sdk, threadId: bbThreadId, thread: lastThread, queuedRows })) {
          return await finalizeConfirmedStop(true);
        }

        // Thread woke up or remained active/starting after a prior stop(): re-issue stop().
        firstConfirmedIdleAtMs = null;
        const stillLive =
          lastThread.status === "active" ||
          lastThread.status === "starting" ||
          lastThread.runtime.displayStatus === "active" ||
          lastThread.runtime.displayStatus === "starting";
        if (stillLive && stopResult?.progress === "complete") {
          writeHandoffLog("warn", LOG_PREFIX, "Child thread stayed live after stop().progress=complete; re-issuing stop()", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            status: lastThread.status,
            displayStatus: lastThread.runtime.displayStatus,
          });
          stopResult = await deps.sdk.threads.stop({ threadId: bbThreadId }).catch(() => stopResult);
        }
      } catch (err) {
        if (err instanceof RuntimeExecutionError) throw err;
        // Transient get failure: keep polling until deadline, then stay stop_pending
      }

      if (nowFn() >= deadline) break;
      await sleepWithAbort(Math.min(pollMs, Math.max(10, deadline - nowFn())));
    }

    const displayStatus = lastThread?.runtime.displayStatus ?? "unknown";
    const threadStatus = lastThread?.status ?? "unknown";
    const blockInfo: HandoffBlockInfo = {
      category: "transport",
      adapterCode: "bb_stop_pending",
      manualHold: true,
      message: `Stop not yet confirmed for child ${bbThreadId} (status=${threadStatus}, displayStatus=${displayStatus})`,
      updatedAt: new Date(nowFn()).toISOString(),
    };
    writeHandoffLog("warn", LOG_PREFIX, "Child stop remained unconfirmed; keeping stop_pending", {
      callId: call.callId,
      taskId: call.taskId,
      bbThreadId,
      status: threadStatus,
      displayStatus,
      adapterCode: "bb_stop_pending",
    });
    updateRuntimeCall(deps.sqlite, call.callId, {
      state: "stop_pending",
      stopRequested: true,
      blockInfoJson: JSON.stringify(blockInfo),
      now: blockInfo.updatedAt,
    });
    throw new RuntimeExecutionError(blockInfo.message, undefined, "transport", {
      adapterCode: "bb_stop_pending",
    });
  }

  function projectActivityCallbacks(
    runInput: RuntimeRunInput,
    prev: CallReducerState,
    next: CallReducerState,
    providerId: string,
    nowMs: number,
  ): void {
    const onEvent = runInput.execution?.onEvent;
    if (!onEvent) return;

    if (next.lastActivitySeq > prev.lastActivitySeq) {
      onEvent({
        type: "bb:activity",
        timestamp: new Date(nowMs).toISOString(),
        level: "debug",
        message: "BB child thread reported activity",
        data: {
          bbThreadId: next.bbThreadId,
          turnId: next.turnId,
          cursorSeq: next.cursorSeq,
        },
      });
    }

    if (next.latestRateLimits && next.latestRateLimits !== prev.latestRateLimits) {
      const limit = mapProviderRateLimitToSnapshot(
        next.latestRateLimits,
        providerId,
        runInput.runtimeId,
        nowMs,
      );
      if (limit) {
        onEvent(buildRuntimeLimitEvent(limit.snapshot, "provider/rateLimits/updated"));
      }
    }
  }

  async function observeUntilDone(input: {
    deps: BbRuntimeAdapterDeps;
    runInput: RuntimeRunInput;
    call: RuntimeCallRecord;
    bbThreadId: string;
    initialState: CallReducerState;
    explicitModel: string | null;
    canonicalModel: string;
    modelUnlisted?: boolean;
    explicitServiceTier: string | null;
    providerId: string;
    startedAtMs: number;
  }): Promise<RuntimeRunResult> {
    const { deps, runInput, call, bbThreadId } = input;
    const nowFn = deps.now ?? Date.now;
    const pollMs = deps.pollIntervalMs ?? 250;
    const retryWaitMs = deps.retryDecisionWaitMs ?? RETRY_DECISION_WAIT_MS;
    const retryGraceMs = deps.retryDecisionGraceMs ?? 1_500;
    const envSwitchWaitMs = deps.envSwitchContinuationWaitMs ?? 15_000;
    const abortSignal = runInput.execution?.abortController?.signal;

    let state = input.initialState;
    let hydratedFromZero = state.cursorSeq === 0;
    let lastFailureHandledSeq = 0;
    let retryWaitStartedAtMs: number | null = null;
    let retryGraceStartedAtMs: number | null = null;
    let retryWaitReported = false;
    // The first message still waited in the queue of bb at this time: the agent has not been given its turn yet.
    let queuedAtMs: number | null = null;
    let lastEmittedCursorSeq = state.cursorSeq;
    let lastPersistedPendingEnvSwitchTurnId: string | null = call.pendingEnvSwitchTurnId;
    let lastObservedEnvironmentId: string = call.switchedEnvironmentId ?? call.environmentId;
    let persistedSwitchedEnvironmentId: string | null = call.switchedEnvironmentId;
    let envSwitchWaitStartedAtMs: number | null = null;
    let confirmedEnvSwitchCount = Math.max(
      call.confirmedEnvSwitchCount ?? 0,
      call.switchedEnvironmentId ? 1 : 0,
    );

    const holdLimitMs = deps.stageHoldLimitMs ?? STAGE_HOLD_LIMIT_MS;
    let lastWorkingAtMs = nowFn();

    // Steps outside the time limit of a stage have no abort signal: a stop of the cycle is seen only in the journal.
    const stopIfCancelled = async (): Promise<void> => {
      const journalled = getRuntimeCallById(deps.sqlite, call.callId);
      if (journalled && (journalled.stopRequested || journalled.state === "cancelled")) {
        await confirmStopProtocol(deps, call, bbThreadId, state, "owner_stop");
      }
    };

    // The turn has ended but the stage has not: wait, and pause the task with the reason when nothing happens.
    // A working thread is limited only by the time limit of the stage itself.
    const holdStage = async (
      reason: StageHoldReason,
      turnEndedAtMs: number,
      working: boolean,
    ): Promise<void> => {
      if (state.lastInterruptedReason === "manual-stop") {
        if (call.taskId && call.taskId !== "standalone") {
          deps.onManualChildStop?.(call.taskId);
        }
        await confirmStopProtocol(deps, call, bbThreadId, state, "owner_stop");
      }
      await stopIfCancelled();
      const nowMs = nowFn();
      if (working) lastWorkingAtMs = nowMs;
      const waitedMs = nowMs - Math.max(turnEndedAtMs, lastWorkingAtMs);
      if (working || (waitedMs < holdLimitMs && nowMs < stageHoldDeadline(call.taskId, nowMs))) {
        await waitNextPoll("client/turn/requested");
        return;
      }
      const message = stageHoldExpiredReason(reason, waitedMs);
      writeHandoffLog("warn", LOG_PREFIX, "Stage was not finished by its agent; pausing the task", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId,
        reason,
        waitedMs,
      });
      const blockInfo: HandoffBlockInfo = {
        category: "unknown",
        adapterCode: STAGE_HOLD_CODE,
        manualHold: true,
        message,
        updatedAt: new Date(nowMs).toISOString(),
      };
      updateRuntimeCall(deps.sqlite, call.callId, {
        state: "failed",
        blockInfoJson: JSON.stringify(blockInfo),
        now: blockInfo.updatedAt,
      });
      const parentThreadId =
        readNonEmptyString(runInput.options?.parentThreadId) ??
        (call.taskId !== "standalone"
          ? (await deps.resolveTaskThreadContext(call.taskId))?.parentThreadId ?? null
          : null);
      if (parentThreadId) deps.onCallStateChanged?.(parentThreadId, call.taskId);
      throw pauseError(call.taskId, STAGE_HOLD_CODE, message);
    };

    const replayHistory = async (): Promise<CallReducerState> => {
      let rebuilt = createInitialCallReducerState({
        marker: call.marker,
        minSeq: input.initialState.minSeq,
        bbThreadId,
      });
      while (true) {
        const histPage = await deps.sdk.threads.events.list({
          threadId: bbThreadId,
          order: "asc",
          afterSeq: String(rebuilt.cursorSeq),
          limit: "100",
        });
        if (histPage.length === 0) break;
        rebuilt = reduceCallEvents(rebuilt, histPage);
        if (histPage.length < 100) break;
      }
      return rebuilt;
    };

    const hydrateHistoryFromZeroIfNeeded = async (
      page: Awaited<ReturnType<BbRuntimeSdk["threads"]["events"]["list"]>>,
    ): Promise<boolean> => {
      if (hydratedFromZero || !state.rootRequestId) return false;
      const needsHydration = page.some((ev) => {
        if (ev.type === "client/turn/requested" && ev.data.retryOfRequestId) {
          return !(ev.data.retryOfRequestId in state.requestGraph);
        }
        if (
          ev.type === "client/turn/requested" &&
          ev.data.systemMessageKind === "environment-directory-updated"
        ) {
          return !(ev.data.requestId in state.requestGraph);
        }
        if (
          (ev.type === "turn/completed" || ev.type === "item/completed") &&
          ev.scope.kind === "turn"
        ) {
          return !state.acceptedTurnIds.includes(ev.scope.turnId);
        }
        return false;
      });
      if (!needsHydration) return false;

      hydratedFromZero = true;
      state = await replayHistory();
      return true;
    };

    const drainEvents = async (): Promise<void> => {
      if (!hydratedFromZero && state.rootRequestId) {
        // Picked up after a restart: whether the last turn left the stage open is known only from its events.
        const rebuilt = await replayHistory();
        hydratedFromZero = true;
        if (rebuilt.rootRequestId) {
          // Without a sign of life the stage would be taken for one that never started, and started again.
          projectActivityCallbacks(runInput, state, rebuilt, input.providerId, nowFn());
          // The journal does not tell a pinned model from the default one, so past turns are not checked again.
          state = { ...rebuilt, latestExecution: state.latestExecution, modelFallbacks: state.modelFallbacks };
        }
      }
      while (true) {
        const page = await deps.sdk.threads.events.list({
          threadId: bbThreadId,
          order: "asc",
          afterSeq: String(state.cursorSeq),
          limit: "100",
        });
        if (page.length === 0) break;

        const prev = state;
        const rehydrated = await hydrateHistoryFromZeroIfNeeded(page);
        if (!rehydrated) {
          state = reduceCallEvents(state, page);
        }

        if (Object.keys(state.requestGraph).length > Object.keys(prev.requestGraph).length) {
          for (const [reqId, parentReqId] of Object.entries(state.requestGraph)) {
            if (!(reqId in prev.requestGraph) && parentReqId) {
              writeHandoffLog("debug", LOG_PREFIX, "Observed BB retry request in call family", {
                callId: call.callId,
                bbThreadId,
                requestId: reqId,
                retryOfRequestId: parentReqId,
              });
            }
          }
        }

        if (
          state.envSwitchContinuationRequestIds.length >
          prev.envSwitchContinuationRequestIds.length
        ) {
          envSwitchWaitStartedAtMs = null;
          for (const requestId of state.envSwitchContinuationRequestIds) {
            if (!prev.envSwitchContinuationRequestIds.includes(requestId)) {
              writeHandoffLog(
                "debug",
                LOG_PREFIX,
                "Linked BB environment-directory-updated continuation request",
                {
                  callId: call.callId,
                  bbThreadId,
                  requestId,
                  targetPath: state.lastEnvSwitchTargetPath,
                  continuationCount: state.envSwitchContinuationRequestIds.length,
                },
              );
            }
          }
        }

        if (state.cursorSeq > lastEmittedCursorSeq) {
          lastEmittedCursorSeq = state.cursorSeq;
          writeHandoffLog("debug", LOG_PREFIX, "Advanced call event cursor", {
            callId: call.callId,
            bbThreadId,
            cursorSeq: state.cursorSeq,
            rootRequestId: state.rootRequestId,
            turnId: state.turnId,
          });
        }

        const pendingEnvSwitchChanged =
          state.pendingEnvSwitchContinuationTurnId !== lastPersistedPendingEnvSwitchTurnId;
        updateRuntimeCall(deps.sqlite, call.callId, {
          cursorSeq: state.cursorSeq,
          rootRequestId: state.rootRequestId,
          turnId: state.turnId,
          providerThreadId: state.providerThreadId,
          ...(pendingEnvSwitchChanged
            ? { pendingEnvSwitchTurnId: state.pendingEnvSwitchContinuationTurnId }
            : {}),
          now: new Date(nowFn()).toISOString(),
        });
        if (pendingEnvSwitchChanged) {
          lastPersistedPendingEnvSwitchTurnId = state.pendingEnvSwitchContinuationTurnId;
        }

        projectActivityCallbacks(runInput, prev, state, input.providerId, nowFn());

        if (page.length < 100) break;
      }
    };

    const failWithBbFailure = (failure: BbFailure, cause?: unknown): never => {
      const { error, blockInfo } = mapBbFailureToRuntimeError(failure, {
        cause,
        providerId: input.providerId,
        runtimeId: runInput.runtimeId,
        nowMs: nowFn(),
        modelUnlisted: input.modelUnlisted,
      });
      writeHandoffLog("warn", LOG_PREFIX, "BB child execution failed", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId,
        category: error.category,
        httpStatus: error.httpStatus ?? null,
        adapterCode: error.adapterCode ?? null,
      });
      updateRuntimeCall(deps.sqlite, call.callId, {
        state: "failed",
        errorJson: JSON.stringify(failure),
        blockInfoJson: JSON.stringify(blockInfo),
        now: blockInfo.updatedAt,
      });
      const directParentId = readNonEmptyString(runInput.options?.parentThreadId);
      if (directParentId) {
        deps.onCallStateChanged?.(directParentId, call.taskId);
      } else if (call.taskId !== "standalone") {
        void Promise.resolve(deps.resolveTaskThreadContext(call.taskId))
          .then((resolved) => {
            if (resolved?.parentThreadId) deps.onCallStateChanged?.(resolved.parentThreadId, call.taskId);
          })
          .catch(() => undefined);
      }
      throw error;
    };

    let pendingSettledOutcome: string | null = null;
    let wakeSettledWaiter: ((outcome: string) => void) | null = null;
    const unsubscribeSettled = deps.subscribeThreadSettled?.(bbThreadId, (outcome) => {
      pendingSettledOutcome = outcome ?? "settled";
      wakeSettledWaiter?.(pendingSettledOutcome);
    });

    const waitNextPoll = async (
      waitForEventType: "turn/completed" | "client/turn/requested" = "turn/completed",
    ): Promise<void> => {
      throwIfEngineStopped(deps);
      if (pendingSettledOutcome !== null) {
        const outcome = pendingSettledOutcome;
        pendingSettledOutcome = null;
        writeHandoffLog("debug", LOG_PREFIX, "Woke child observer via experimental_thread.settled", {
          callId: call.callId,
          bbThreadId,
          outcome,
        });
        return;
      }
      if (isAbortErrorLike(abortSignal)) return;

      const settledPromise = deps.subscribeThreadSettled
        ? new Promise<string>((resolve) => {
            wakeSettledWaiter = resolve;
          })
        : null;

      const shutdownSignal = deps.engineShutdownSignal;
      let onShutdown: (() => void) | null = null;
      const shutdownPromise = shutdownSignal
        ? new Promise<"shutdown">((resolve) => {
            if (shutdownSignal.aborted) {
              resolve("shutdown");
              return;
            }
            onShutdown = () => resolve("shutdown");
            shutdownSignal.addEventListener("abort", onShutdown, { once: true });
          })
        : null;

      try {
        const waitBase =
          deps.sdk.threads.events.wait && !isAbortErrorLike(abortSignal)
            ? deps.sdk.threads.events
                .wait({
                  threadId: bbThreadId,
                  afterSeq: String(state.cursorSeq),
                  type: waitForEventType,
                  waitMs: String(pollMs),
                })
                .then(() => "poll" as const)
                .catch(() => "poll" as const)
            : sleepWithAbort(pollMs, abortSignal).then(() => "poll" as const);

        const racers: Promise<string>[] = [waitBase];
        if (settledPromise) racers.push(settledPromise);
        if (shutdownPromise) racers.push(shutdownPromise);
        const winner = await Promise.race(racers);

        if (winner === "shutdown" || shutdownSignal?.aborted) {
          throwIfEngineStopped(deps);
        }

        if (winner !== "poll") {
          pendingSettledOutcome = null;
          writeHandoffLog("debug", LOG_PREFIX, "Woke child observer via experimental_thread.settled", {
            callId: call.callId,
            bbThreadId,
            outcome: winner,
          });
        }
      } finally {
        wakeSettledWaiter = null;
        if (shutdownSignal && onShutdown) {
          shutdownSignal.removeEventListener("abort", onShutdown);
        }
      }
    };

    setStageRetryWaiting(call.taskId, call.callId, false, nowFn());
    try {
    while (true) {
      throwIfEngineStopped(deps);
      if (isAbortErrorLike(abortSignal)) {
        await confirmStopProtocol(deps, call, bbThreadId, state, resolveAbortKind(abortSignal));
      }

      try {
        await drainEvents();
      } catch (eventsErr) {
        throwIfEngineStopped(deps);
        const details = readHttpErrorDetails(eventsErr);
        if (details.httpStatus === 404) {
          return failWithBbFailure(
            {
              op: "thread_get",
              httpStatus: 404,
              providerCode: details.code,
              message: `BB child thread "${bbThreadId}" was not found during event poll`,
            },
            eventsErr,
          );
        }
        // Transient poll error: sleep and retry unless aborted
        if (isAbortErrorLike(abortSignal)) {
          await confirmStopProtocol(deps, call, bbThreadId, state, resolveAbortKind(abortSignal));
        }
        await waitNextPoll();
        continue;
      }

      if (
        state.activeTurnId !== null ||
        state.envSwitchContinuationRequestIds.length > confirmedEnvSwitchCount
      ) {
        envSwitchWaitStartedAtMs = null;
      }

      // 1. Check structural conflicts (ambiguous roots, retry cycles, competing completions)
      if (state.cycleDetected || state.ambiguousRoot || state.competingCompletedTurnIds.length > 0) {
        const message = state.cycleDetected
          ? "Detected cycle in BB retryOfRequestId chain"
          : state.ambiguousRoot
            ? "Detected duplicate independent root request matching call marker"
            : "Detected competing completed turns for a single call";
        const blockInfo: HandoffBlockInfo = {
          category: "model_not_found",
          adapterCode: "bb_ambiguous_turn_outcome",
          manualHold: true,
          message,
          updatedAt: new Date(nowFn()).toISOString(),
        };
        updateRuntimeCall(deps.sqlite, call.callId, {
          state: "uncertain",
          blockInfoJson: JSON.stringify(blockInfo),
          now: blockInfo.updatedAt,
        });
        const parentForAmbiguous =
          readNonEmptyString(runInput.options?.parentThreadId) ??
          (call.taskId !== "standalone"
            ? (await deps.resolveTaskThreadContext(call.taskId))?.parentThreadId ?? null
            : null);
        if (parentForAmbiguous) deps.onCallStateChanged?.(parentForAmbiguous, call.taskId);
        throw new RuntimeExecutionError(message, undefined, "model_not_found", {
          adapterCode: "bb_ambiguous_turn_outcome",
        });
      }

      // 2. The agent said that it goes on in its next turn
      if (state.openTurn) {
        let deleted = false;
        let working = false;
        try {
          const thread = (await deps.sdk.threads.get({ threadId: bbThreadId })) as ThreadResponse;
          deleted = thread.deletedAt != null;
          working = isThreadWorking(thread);
        } catch (getErr) {
          deleted = readHttpErrorDetails(getErr).httpStatus === 404;
        }
        throwIfEngineStopped(deps);
        if (deleted) {
          return failWithBbFailure({
            op: "thread_get",
            httpStatus: 404,
            providerCode: "thread_not_found",
            message: `BB child thread "${bbThreadId}" was deleted or not found`,
          });
        }
        await holdStage("offload", state.openTurn.endedAt, working);
        continue;
      }

      // 2a. Check completion of an owned turn
      if (state.finalResultTurnId) {
        // Verify pinned model/tier did not silently drift or fall back
        const reportedModel = state.latestExecution?.model;
        if (
          input.explicitModel &&
          reportedModel &&
          reportedModel.length > 0 &&
          reportedModel !== input.canonicalModel &&
          reportedModel !== input.explicitModel
        ) {
          return failWithBbFailure({
            op: "turn_completed",
            turnId: state.finalResultTurnId,
            providerCode: "model_not_found",
            message: `Pinned model "${input.canonicalModel}" mismatched reported model "${reportedModel}"`,
          });
        }
        const mismatchedFallback = state.modelFallbacks.find(
          (fb) =>
            input.explicitModel &&
            fb.fallbackModel !== input.canonicalModel &&
            fb.fallbackModel !== input.explicitModel,
        );
        if (mismatchedFallback) {
          return failWithBbFailure({
            op: "turn_completed",
            turnId: state.finalResultTurnId,
            providerCode: "model_not_found",
            message: `Provider fell back from "${mismatchedFallback.originalModel}" to "${mismatchedFallback.fallbackModel}" (${mismatchedFallback.reason})`,
          });
        }

        // Check whether an environment-directory-updated continuation turn is pending or completed
        let liveThread: ThreadResponse | null = null;
        let threadGetError: unknown = null;
        // The queue is read first: a message that leaves it in between shows up as a working thread.
        const queued = await deps.sdk.threads.queuedMessages
          .list({ threadId: bbThreadId })
          .catch(() => null);
        try {
          liveThread = (await deps.sdk.threads.get({ threadId: bbThreadId })) as ThreadResponse;
        } catch (getErr) {
          threadGetError = getErr;
        }

        const pendingByTool =
          state.pendingEnvSwitchContinuationTurnId === state.finalResultTurnId;
        const hasUnconfirmedEnvSwitch =
          state.envSwitchContinuationRequestIds.length > confirmedEnvSwitchCount;
        if (threadGetError !== null && (pendingByTool || hasUnconfirmedEnvSwitch)) {
          throwIfEngineStopped(deps);
          const details = readHttpErrorDetails(threadGetError);
          if (details.httpStatus === 404) {
            return failWithBbFailure(
              {
                op: "thread_get",
                httpStatus: 404,
                providerCode: details.code ?? "thread_not_found",
                message: `BB child thread "${bbThreadId}" was deleted or not found`,
              },
              threadGetError,
            );
          }
          await waitNextPoll();
          continue;
        }

        if (
          state.envSwitchContinuationRequestIds.length > 0 &&
          liveThread?.environmentId &&
          liveThread.environmentId !== call.environmentId &&
          persistedSwitchedEnvironmentId !== liveThread.environmentId
        ) {
          updateRuntimeCall(deps.sqlite, call.callId, {
            switchedEnvironmentId: liveThread.environmentId,
            confirmedEnvSwitchCount: state.envSwitchContinuationRequestIds.length,
            now: new Date(nowFn()).toISOString(),
          });
          persistedSwitchedEnvironmentId = liveThread.environmentId;
          lastObservedEnvironmentId = liveThread.environmentId;
          confirmedEnvSwitchCount = state.envSwitchContinuationRequestIds.length;
          writeHandoffLog("info", LOG_PREFIX, "Recorded switched child thread environment", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            originalEnvironmentId: call.environmentId,
            switchedEnvironmentId: liveThread.environmentId,
          });
        } else if (
          liveThread &&
          state.envSwitchContinuationRequestIds.length > confirmedEnvSwitchCount
        ) {
          const nextConfirmedCount = state.envSwitchContinuationRequestIds.length;
          if (liveThread.environmentId) {
            if (
              liveThread.environmentId === call.environmentId &&
              persistedSwitchedEnvironmentId !== null
            ) {
              updateRuntimeCall(deps.sqlite, call.callId, {
                switchedEnvironmentId: null,
                confirmedEnvSwitchCount: nextConfirmedCount,
                now: new Date(nowFn()).toISOString(),
              });
              persistedSwitchedEnvironmentId = null;
            } else {
              updateRuntimeCall(deps.sqlite, call.callId, {
                confirmedEnvSwitchCount: nextConfirmedCount,
                now: new Date(nowFn()).toISOString(),
              });
            }
            lastObservedEnvironmentId = liveThread.environmentId;
          } else {
            updateRuntimeCall(deps.sqlite, call.callId, {
              confirmedEnvSwitchCount: nextConfirmedCount,
              now: new Date(nowFn()).toISOString(),
            });
          }
          confirmedEnvSwitchCount = nextConfirmedCount;
        }

        const pendingByEnvChange =
          liveThread?.environmentId != null &&
          liveThread.environmentId !== lastObservedEnvironmentId &&
          state.envSwitchContinuationRequestIds.length <= confirmedEnvSwitchCount;

        if (pendingByTool || pendingByEnvChange) {
          if (envSwitchWaitStartedAtMs === null) {
            envSwitchWaitStartedAtMs = nowFn();
            writeHandoffLog("debug", LOG_PREFIX, "Armed environment-directory continuation wait", {
              callId: call.callId,
              bbThreadId,
              turnId: state.finalResultTurnId,
              reason: pendingByTool ? "tool_call" : "environment_id_changed",
              expectedEnvironmentId: lastObservedEnvironmentId,
              observedEnvironmentId: liveThread?.environmentId ?? null,
              waitMs: envSwitchWaitMs,
            });
          }

          const waitedMs = Math.max(0, nowFn() - envSwitchWaitStartedAtMs);
          if (waitedMs < envSwitchWaitMs) {
            await waitNextPoll("client/turn/requested");
            continue;
          }

          const threadStillActive =
            liveThread != null &&
            (liveThread.status !== "idle" ||
              liveThread.runtime.displayStatus !== "idle" ||
              (liveThread.activeBackgroundAgentCount ?? 0) > 0);
          let hasLiveQueue = false;
          if (!threadStillActive) {
            try {
              const queuedNow = await deps.sdk.threads.queuedMessages.list({ threadId: bbThreadId });
              hasLiveQueue = hasAnyLiveQueuedRow(queuedNow);
            } catch {
              // Transient queue lookup failure: treat as potentially live until settled
              hasLiveQueue = true;
            }
          }
          if (threadStillActive || hasLiveQueue) {
            await waitNextPoll("client/turn/requested");
            continue;
          }

          // Guard against TOCTOU race where a queued continuation flushed into events.list
          // between this iteration's initial drain and the queue/status checks above.
          try {
            const trailingEvents = await deps.sdk.threads.events.list({
              threadId: bbThreadId,
              afterSeq: String(state.cursorSeq),
              limit: "10",
            });
            if (trailingEvents.length > 0) {
              continue;
            }
          } catch {
            // Transient check failure: fall through to settled turn output
          }

          writeHandoffLog(
            "warn",
            LOG_PREFIX,
            "Environment-directory continuation wait timed out; completing with settled turn output",
            {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId,
              turnId: state.finalResultTurnId,
              waitedMs,
            },
          );
        }

        const threadGone =
          threadGetError !== null && readHttpErrorDetails(threadGetError).httpStatus === 404;
        if (!threadGone && liveThread?.deletedAt == null) {
          throwIfEngineStopped(deps);
          const working = liveThread !== null && isThreadWorking(liveThread);
          const unreadable = liveThread === null || queued === null;
          if (working || unreadable || hasReadyQueue(queued, nowFn())) {
            await holdStage(unreadable ? "unreadable" : "queue", state.finalResultAt ?? 0, working);
            continue;
          }
        }

        let resultText = state.finalResultText;

        // Guarded `threads.output` fallback ONLY when proven unchanged before & after reading
        if (
          resultText === null &&
          !state.foreignActivityDetected &&
          !state.foreignTurnCompletedAfterLastOwned
        ) {
          try {
            const [threadBefore, queueBefore] = await Promise.all([
              deps.sdk.threads.get({ threadId: bbThreadId }),
              deps.sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
            ]);
            if (
              !threadBefore.deletedAt &&
              threadBefore.status === "idle" &&
              threadBefore.runtime.displayStatus === "idle" &&
              (threadBefore.activeBackgroundAgentCount ?? 0) === 0 &&
              !hasAnyLiveQueuedRow(queueBefore)
            ) {
              const out = await deps.sdk.threads.output({ threadId: bbThreadId });
              const cursorBeforeOut = state.cursorSeq;
              await drainEvents();
              const [threadAfter, queueAfter] = await Promise.all([
                deps.sdk.threads.get({ threadId: bbThreadId }),
                deps.sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
              ]);
              if (
                state.cursorSeq === cursorBeforeOut &&
                !state.foreignActivityDetected &&
                !state.foreignTurnCompletedAfterLastOwned &&
                !threadAfter.deletedAt &&
                threadAfter.status === "idle" &&
                threadAfter.runtime.displayStatus === "idle" &&
                (threadAfter.activeBackgroundAgentCount ?? 0) === 0 &&
                !hasAnyLiveQueuedRow(queueAfter) &&
                typeof out.output === "string" &&
                !endsWithOffload(out.output)
              ) {
                resultText = out.output;
              }
            }
          } catch {
            // Fall through to missing-output check
          }
        }

        if (resultText === null) {
          return failWithBbFailure({
            op: "turn_completed",
            turnId: state.finalResultTurnId,
            providerCategory: "stream-disconnected",
            message: `BB turn "${state.finalResultTurnId}" completed without an owned assistant output item`,
          });
        }

        throwIfEngineStopped(deps);
        const completedAt = new Date(nowFn()).toISOString();
        updateRuntimeCall(deps.sqlite, call.callId, {
          state: "completed",
          resultText,
          turnId: state.finalResultTurnId,
          providerThreadId: state.providerThreadId,
          cursorSeq: state.cursorSeq,
          pendingEnvSwitchTurnId: null,
          now: completedAt,
        });
        const parentForComplete =
          readNonEmptyString(runInput.options?.parentThreadId) ??
          (call.taskId !== "standalone"
            ? (await deps.resolveTaskThreadContext(call.taskId))?.parentThreadId ?? null
            : null);
        if (parentForComplete) deps.onCallStateChanged?.(parentForComplete, call.taskId);

        writeHandoffLog("info", LOG_PREFIX, "Completed BB runtime call", {
          callId: call.callId,
          taskId: call.taskId,
          bbThreadId,
          turnId: state.finalResultTurnId,
          status: "completed",
          durationMs: Math.max(0, nowFn() - input.startedAtMs),
        });

        return {
          outputText: resultText,
          sessionId: bbThreadId,
          usage: state.latestTokenUsage
            ? {
                inputTokens: state.latestTokenUsage.inputTokens,
                outputTokens: state.latestTokenUsage.outputTokens,
                totalTokens: state.latestTokenUsage.totalTokens,
              }
            : null,
        };
      }

      // 3. Inspect thread status + queuedMessages for errors / manual-stop / provider-retry
      let thread: ThreadResponse;
      let queuedRows: ThreadQueuedMessage[];
      try {
        const [t, q] = await Promise.all([
          deps.sdk.threads.get({ threadId: bbThreadId }),
          deps.sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
        ]);
        thread = t as ThreadResponse;
        queuedRows = q;
      } catch (getErr) {
        throwIfEngineStopped(deps);
        const details = readHttpErrorDetails(getErr);
        if (details.httpStatus === 404) {
          return failWithBbFailure(
            {
              op: "thread_get",
              httpStatus: 404,
              providerCode: details.code ?? "thread_not_found",
              message: `BB child thread "${bbThreadId}" was deleted or not found`,
            },
            getErr,
          );
        }
        await waitNextPoll();
        continue;
      }

      if (thread.deletedAt != null) {
        return failWithBbFailure({
          op: "thread_get",
          httpStatus: 404,
          providerCode: "thread_not_found",
          message: `BB child thread "${bbThreadId}" was deleted`,
        });
      }

      if (state.lastInterruptedReason === "manual-stop") {
        if (call.taskId && call.taskId !== "standalone") {
          deps.onManualChildStop?.(call.taskId);
        }
        await confirmStopProtocol(deps, call, bbThreadId, state, "owner_stop");
      }

      const knownRequestIds = new Set(Object.keys(state.requestGraph));
      if (state.rootRequestId) knownRequestIds.add(state.rootRequestId);

      const liveOwnedQueue = queuedRows.filter(
        (row) => isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, call.marker),
      );
      const exhaustedOwnedQueue = queuedRows.some(
        (row) => row.state === "failed_exhausted" && isOwnedQueuedRow(row, knownRequestIds, call.marker),
      );

      const retryQueued = hasQueuedRetry(queuedRows, state);
      setStageRetryWaiting(call.taskId, call.callId, retryQueued, nowFn());
      if (retryQueued && !retryWaitReported) {
        // The first turn may have failed before any activity: without a sign of life the stage would be started again.
        retryWaitReported = true;
        runInput.execution?.onEvent?.({
          type: "bb:activity",
          timestamp: new Date(nowFn()).toISOString(),
          level: "debug",
          message: "BB child thread waits for a retry of its failed turn",
          data: { bbThreadId, turnId: state.turnId, cursorSeq: state.cursorSeq },
        });
      }

      // Waiting for a free slot is not a hung agent. A sign of life ends the watch of `subagentQuery.ts`, which counts
      // from the start of the call; from the moment the turn is sent the same limit is applied here.
      if (!state.rootRequestId && liveOwnedQueue.length > 0) {
        if (queuedAtMs === null) {
          runInput.execution?.onEvent?.({
            type: "bb:activity",
            timestamp: new Date(nowFn()).toISOString(),
            level: "debug",
            message: "BB child thread waits in the queue for its first turn",
            data: { bbThreadId, turnId: null, cursorSeq: state.cursorSeq },
          });
        }
        queuedAtMs = nowFn();
      } else if (queuedAtMs !== null) {
        if (state.hasProviderActivity || state.failures.length > 0) {
          queuedAtMs = null;
        } else if (nowFn() - queuedAtMs >= firstActivityLimitMs(runInput.transport)) {
          writeHandoffLog("warn", LOG_PREFIX, "No activity of the agent since its first message left the queue", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            waitedMs: nowFn() - queuedAtMs,
          });
          return await confirmStopProtocol(deps, call, bbThreadId, state, "stall");
        }
      }

      // Find the newest failure that is NOT superseded by an active or newer request
      const latestFailure =
        state.failures.length > 0 ? state.failures[state.failures.length - 1]! : null;
      const hasNewFailure =
        latestFailure != null &&
        (latestFailure.seq ?? 0) > lastFailureHandledSeq &&
        !state.activeTurnId;

      const latestReqId = latestRequestId(state);
      const latestReqRejected =
        latestReqId != null && state.rejectedRequestIds.includes(latestReqId);

      const isProvisioningFailure = thread.runtime.failure === "provisioning";
      const isFailureSignal =
        !state.activeTurnId &&
        liveOwnedQueue.length === 0 &&
        (isProvisioningFailure ||
          thread.status === "error" ||
          hasNewFailure ||
          latestReqRejected ||
          exhaustedOwnedQueue);

      if (isFailureSignal) {
        // Re-drain events once to make sure a retry wasn't already dispatched concurrently
        await drainEvents();
        if (state.finalResultTurnId || state.activeTurnId) {
          continue;
        }

        if (isProvisioningFailure) {
          writeHandoffLog("warn", LOG_PREFIX, "Child thread failed environment provisioning", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            status: thread.status,
            displayStatus: thread.runtime.displayStatus,
            runtimeFailure: thread.runtime.failure,
          });
          return failWithBbFailure({
            op: "spawn",
            providerCode: "environment_provisioning_failed",
            message:
              latestFailure?.message ??
              `BB environment provisioning failed for child thread "${bbThreadId}"`,
          });
        }

        await stopIfCancelled();

        // bb has already sent the retry and its turn is about to start: the same agent goes on.
        if (state.pendingRetryRequestId) {
          if (isThreadUnsettled(thread)) {
            retryWaitStartedAtMs = null;
            await waitNextPoll();
            continue;
          }
          retryWaitStartedAtMs ??= nowFn();
          if (nowFn() - retryWaitStartedAtMs <= retryWaitMs) {
            await sleepWithAbort(pollMs, abortSignal);
            continue;
          }
        }

        if (exhaustedOwnedQueue) {
          return failWithBbFailure(
            latestFailure ?? {
              op: "turn_completed",
              message: "BB queued retry exhausted",
            },
          );
        }

        const decisionResult = await readProviderRetryDecision({
          callRpc: deps.sdk.plugins?.callRpc,
          threadId: bbThreadId,
          providerId: input.providerId,
          failedRequestId: latestRequestId(state),
          failure: latestFailure,
          timeoutMs: retryWaitMs,
        });
        const pluginAbsent = decisionResult.kind === "absent";

        if (decisionResult.kind === "no_retry") {
          return failWithBbFailure(
            latestFailure ?? {
              op: "turn_completed",
              message: `BB thread "${bbThreadId}" ended in error and provider-retry declined retry`,
            },
          );
        }

        // Not decided yet, or decided but on its way between the queue and the thread.
        if (decisionResult.kind === "retry" || decisionResult.kind === "pending") {
          retryWaitStartedAtMs ??= nowFn();
          if (nowFn() - retryWaitStartedAtMs <= retryWaitMs) {
            writeHandoffLog("debug", LOG_PREFIX, "Waiting for provider-retry", {
              callId: call.callId,
              bbThreadId,
              decision: decisionResult.kind,
            });
            await sleepWithAbort(pollMs, abortSignal);
            continue;
          }
        }

        if (decisionResult.unavailable && latestFailure?.willRetry === true) {
          retryGraceStartedAtMs ??= nowFn();
          if (nowFn() - retryGraceStartedAtMs <= retryGraceMs) {
            await sleepWithAbort(pollMs, abortSignal);
            continue;
          }
          const uncertainMsg =
            "BB provider-retry decision verification unavailable while provider reported willRetry=true";
          const blockInfo: HandoffBlockInfo = {
            category: "transport",
            adapterCode: "bb_retry_verification_unavailable",
            manualHold: true,
            message: uncertainMsg,
            updatedAt: new Date(nowFn()).toISOString(),
          };
          updateRuntimeCall(deps.sqlite, call.callId, {
            state: "uncertain",
            blockInfoJson: JSON.stringify(blockInfo),
            now: blockInfo.updatedAt,
          });
          throw new RuntimeExecutionError(uncertainMsg, undefined, "transport", {
            adapterCode: "bb_retry_verification_unavailable",
          });
        }

        // If `provider-retry` wasn't queried or returned unknown, give a bounded grace window when
        // `willRetry === true` (or first check on thread error) so BB can enqueue its retry row.
        const shouldWaitGrace =
          (latestFailure?.willRetry === true || (!pluginAbsent && decisionResult.kind === "unknown")) &&
          retryGraceMs > 0;
        if (shouldWaitGrace) {
          retryGraceStartedAtMs ??= nowFn();
          if (nowFn() - retryGraceStartedAtMs <= retryGraceMs) {
            await sleepWithAbort(Math.min(pollMs, retryGraceMs), abortSignal);
            continue;
          }
        }

        // No live retry in queue and no active/pending retry decision -> surface the failure
        if (latestFailure?.seq) {
          lastFailureHandledSeq = latestFailure.seq;
        }
        return failWithBbFailure(
          latestFailure ?? {
            op: "turn_completed",
            message: `BB child thread "${bbThreadId}" entered error status`,
          },
        );
      }

      // Reset retry wait timers while a live retry or active turn is progressing
      if (liveOwnedQueue.length > 0 || state.activeTurnId) {
        retryWaitStartedAtMs = null;
        retryGraceStartedAtMs = null;
      }

      // Use `events.wait` if provided and idle/waiting (accelerated by `experimental_thread.settled`), otherwise sleep `pollMs`
      await waitNextPoll();
    }
    } finally {
      unsubscribeSettled?.();
      setStageRetryWaiting(call.taskId, call.callId, null, nowFn());
    }
  }

  async function executeCall(
    runInput: RuntimeRunInput,
    mode: "run" | "resume",
  ): Promise<RuntimeRunResult> {
    const deps = requireDeps();
    const nowFn = deps.now ?? Date.now;
    const startedAtMs = nowFn();
    const abortSignal = runInput.execution?.abortController?.signal;

    // 1. Check for existing in-flight call on this stageAttempt/slot BEFORE checking abort or spawning
    // (crash recovery reattach must never spawn a duplicate child!)
    const prelimTaskId =
      readNonEmptyString(runInput.usageContext.taskId) ??
      readNonEmptyString(runInput.execution?.environment?.HANDOFF_TASK_ID) ??
      "standalone";
    const prelimWorkflowKind = readNonEmptyString(runInput.workflowKind) ?? "unknown";
    const prelimLogicalSlot =
      readNonEmptyString(runInput.options?.logicalSlot) ?? prelimWorkflowKind;
    const prelimStageAttemptId =
      getTaskAttempt()?.attemptId ??
      readNonEmptyString(runInput.options?.stageAttemptId) ??
      `standalone:${prelimTaskId}`;

    const existingInFlight = findInFlightCallBySlot(deps.sqlite, {
      stageAttemptId: prelimStageAttemptId,
      workflowKind: prelimWorkflowKind,
      logicalSlot: prelimLogicalSlot,
    });

    if (existingInFlight) {
      getConsumedCompletedCalls(deps).add(existingInFlight.callId);
      writeHandoffLog("info", LOG_PREFIX, "Reattaching to existing in-flight BB runtime call", {
        callId: existingInFlight.callId,
        taskId: existingInFlight.taskId,
        workflowKind: existingInFlight.workflowKind,
        providerId: existingInFlight.providerId,
        model: existingInFlight.model,
        bbThreadId: existingInFlight.bbThreadId,
        state: existingInFlight.state,
      });

      let bbThreadId = existingInFlight.bbThreadId;
      if (!bbThreadId && existingInFlight.state === "dispatch_unknown") {
        const taskCtx =
          existingInFlight.taskId !== "standalone"
            ? await deps.resolveTaskThreadContext(existingInFlight.taskId)
            : null;
        if (taskCtx) {
          bbThreadId = await locateUnknownDispatchChild(deps, existingInFlight, taskCtx);
          if (bbThreadId) {
            bindCallThreadId(deps.sqlite, existingInFlight.callId, bbThreadId, new Date(nowFn()).toISOString());
          }
        }
        if (!bbThreadId) {
          const msg = `In-flight call "${existingInFlight.callId}" is in dispatch_unknown without a uniquely located child thread`;
          const blockInfo: HandoffBlockInfo = {
            category: "transport",
            adapterCode: "bb_dispatch_unknown_unlocated",
            manualHold: true,
            message: msg,
            updatedAt: new Date(nowFn()).toISOString(),
          };
          updateRuntimeCall(deps.sqlite, existingInFlight.callId, {
            state: "uncertain",
            blockInfoJson: JSON.stringify(blockInfo),
            now: blockInfo.updatedAt,
          });
          throw new RuntimeExecutionError(msg, undefined, "transport", {
            adapterCode: "bb_dispatch_unknown_unlocated",
          });
        }
      }

      const reducerInit = createInitialCallReducerState({
        marker: existingInFlight.marker,
        cursorSeq: existingInFlight.cursorSeq,
        bbThreadId,
        rootRequestId: existingInFlight.rootRequestId,
        turnId: existingInFlight.turnId,
        providerThreadId: existingInFlight.providerThreadId,
        pendingEnvSwitchContinuationTurnId: existingInFlight.pendingEnvSwitchTurnId,
      });

      if (existingInFlight.stopRequested || existingInFlight.state === "stop_pending" || isAbortErrorLike(abortSignal)) {
        return confirmStopProtocol(
          deps,
          existingInFlight,
          bbThreadId,
          reducerInit,
          isAbortErrorLike(abortSignal) ? resolveAbortKind(abortSignal) : "owner_stop",
        );
      }

      if (!bbThreadId) {
        throw new RuntimeExecutionError(
          `Call "${existingInFlight.callId}" has no BB thread ID`,
          undefined,
          "transport",
          { adapterCode: "bb_missing_thread_id" },
        );
      }

      return observeUntilDone({
        deps,
        runInput,
        call: existingInFlight,
        bbThreadId,
        initialState: reducerInit,
        explicitModel: existingInFlight.model === "default" ? null : existingInFlight.model,
        canonicalModel: existingInFlight.model,
        explicitServiceTier: existingInFlight.serviceTier,
        providerId: existingInFlight.providerId,
        startedAtMs,
      });
    }

    throwIfEngineStopped(deps);

    if (!prelimStageAttemptId.startsWith("standalone:")) {
      const consumed = getConsumedCompletedCalls(deps);
      const completedCalls = listCompletedCallsBySlot(deps.sqlite, {
        stageAttemptId: prelimStageAttemptId,
        workflowKind: prelimWorkflowKind,
        logicalSlot: prelimLogicalSlot,
      });
      const recoveredCompleted = completedCalls.find(
        (candidate) => candidate.resultText !== null && !consumed.has(candidate.callId),
      );
      if (recoveredCompleted) {
        consumed.add(recoveredCompleted.callId);
        writeHandoffLog("info", LOG_PREFIX, "Replaying recovered completed BB runtime call without respawning child thread", {
          callId: recoveredCompleted.callId,
          taskId: recoveredCompleted.taskId,
          stageAttemptId: recoveredCompleted.stageAttemptId,
          workflowKind: recoveredCompleted.workflowKind,
          logicalSlot: recoveredCompleted.logicalSlot,
          bbThreadId: recoveredCompleted.bbThreadId,
          turnId: recoveredCompleted.turnId,
        });
        return {
          outputText: recoveredCompleted.resultText ?? "",
          sessionId: recoveredCompleted.bbThreadId ?? undefined,
          usage: null,
        };
      }
    }

    if (isAbortErrorLike(abortSignal) || getActiveStageAbortController(prelimTaskId)?.signal.aborted) {
      const effectiveSignal = isAbortErrorLike(abortSignal)
        ? abortSignal
        : getActiveStageAbortController(prelimTaskId)?.signal;
      throw new RuntimeExecutionError(
        "Stage aborted before BB dispatch",
        effectiveSignal?.reason ?? new Error("owner_stop"),
        effectiveSignal ? (resolveAbortKind(effectiveSignal) === "owner_stop" ? "unknown" : "timeout") : "unknown",
        { adapterCode: "bb_aborted_before_dispatch" },
      );
    }

    const iteration = getNextCallIteration(deps.sqlite, {
      stageAttemptId: prelimStageAttemptId,
      workflowKind: prelimWorkflowKind,
      logicalSlot: prelimLogicalSlot,
    });

    const ctx = await resolveContextAndSelection(runInput, deps, iteration);
    const marker = `aifh_${randomUUID().replaceAll("-", "")}`;
    const promptInput = await buildPromptInput({
      taskId: ctx.taskId,
      runInput,
      deps,
      taskCtx: ctx.taskCtx,
      providerInfo: ctx.providerInfo,
      marker,
      workflowKind: ctx.workflowKind,
      directEditOnly: ctx.directEditOnly,
    });

    // 2. Determine whether `resume_if_available` can safely reuse an existing child thread
    let reusableThreadId: string | null = null;
    let resumeMinSeq = 0;

    if (mode === "resume" && runInput.sessionId) {
      const candidateCall = findReusableChildThreadCall(deps.sqlite, {
        taskId: ctx.taskId,
        providerId: ctx.providerId,
        model: ctx.canonicalModel,
        environmentId: ctx.taskCtx.environmentId,
        reasoningLevel: ctx.reasoningLevel,
        serviceTier: ctx.serviceTier,
        bbThreadId: runInput.sessionId,
      });

      if (candidateCall?.bbThreadId) {
        try {
          const [thread, queuedRows] = await Promise.all([
            deps.sdk.threads.get({ threadId: candidateCall.bbThreadId }),
            deps.sdk.threads.queuedMessages.list({ threadId: candidateCall.bbThreadId }),
          ]);
          const interactions = deps.sdk.threads.interactions?.list
            ? await deps.sdk.threads.interactions
                .list({ threadId: candidateCall.bbThreadId })
                .catch(() => [])
            : [];

          const isCleanIdle =
            thread.deletedAt === null &&
            thread.archivedAt === null &&
            thread.parentThreadId === ctx.taskCtx.parentThreadId &&
            thread.projectId === ctx.taskCtx.projectId &&
            thread.environmentId === ctx.taskCtx.environmentId &&
            thread.providerId === ctx.providerId &&
            thread.status === "idle" &&
            thread.runtime.displayStatus === "idle" &&
            thread.queuedMessageCount === 0 &&
            (thread.activeBackgroundAgentCount ?? 0) === 0 &&
            !hasAnyLiveQueuedRow(queuedRows) &&
            interactions.length === 0;

          if (isCleanIdle) {
            const tailEvents = await deps.sdk.threads.events.list({
              threadId: candidateCall.bbThreadId,
              order: "desc",
              limit: "1",
            });
            resumeMinSeq = tailEvents[0]?.seq ?? candidateCall.cursorSeq;
            reusableThreadId = candidateCall.bbThreadId;
            writeHandoffLog("debug", LOG_PREFIX, "Reusing verified idle BB child thread", {
              taskId: ctx.taskId,
              bbThreadId: reusableThreadId,
              resumeMinSeq,
              providerId: ctx.providerId,
              model: ctx.canonicalModel,
            });
          } else {
            writeHandoffLog("debug", LOG_PREFIX, "Candidate child thread not eligible for resume; spawning fresh child", {
              taskId: ctx.taskId,
              candidateThreadId: candidateCall.bbThreadId,
              status: thread.status,
              displayStatus: thread.runtime.displayStatus,
            });
          }
        } catch {
          reusableThreadId = null;
        }
      }
    }

    const isTaskBridgeStoppedNow = (): boolean => {
      if (ctx.taskId === "standalone") return false;
      const stageAbort = getActiveStageAbortController(ctx.taskId);
      if (stageAbort?.signal.aborted) return true;
      try {
        const bridgeRow = deps.sqlite
          .prepare("SELECT state, stop_requested FROM aifh_thread_bridge_state WHERE parent_thread_id = ?")
          .get(ctx.taskCtx.parentThreadId) as { state: string; stop_requested: number } | undefined;
        if (
          bridgeRow &&
          (bridgeRow.stop_requested === 1 ||
            bridgeRow.state === "stopping" ||
            bridgeRow.state === "stopped" ||
            bridgeRow.state === "off")
        ) {
          return true;
        }
        const intakeRow = deps.sqlite
          .prepare("SELECT state, stop_requested FROM aifh_thread_intake WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1")
          .get(ctx.taskId) as { state: string; stop_requested: number } | undefined;
        if (intakeRow && (intakeRow.stop_requested === 1 || intakeRow.state === "stopped")) {
          return true;
        }
      } catch {
        // Tables may not exist in standalone BbRuntimeAdapter unit tests.
      }
      return false;
    };

    if (isAbortErrorLike(abortSignal) || isTaskBridgeStoppedNow()) {
      const activeAbort = getActiveStageAbortController(ctx.taskId);
      const effectiveSignal = isAbortErrorLike(abortSignal) ? abortSignal : activeAbort?.signal;
      throw new RuntimeExecutionError(
        "Stage aborted before BB dispatch",
        effectiveSignal?.reason ?? new Error("owner_stop"),
        effectiveSignal ? (resolveAbortKind(effectiveSignal) === "owner_stop" ? "unknown" : "timeout") : "unknown",
        { adapterCode: "bb_aborted_before_dispatch" },
      );
    }

    // 3. Transactionally write `dispatch_unknown` BEFORE calling `spawn` / `send`
    const call = beginCallDispatch(deps.sqlite, {
      taskId: ctx.taskId,
      stageAttemptId: ctx.stageAttemptId,
      workflowKind: ctx.workflowKind,
      logicalSlot: ctx.logicalSlot,
      iteration,
      bbThreadId: reusableThreadId,
      environmentId: ctx.taskCtx.environmentId,
      providerId: ctx.providerId,
      model: ctx.canonicalModel,
      reasoningLevel: ctx.reasoningLevel,
      serviceTier: ctx.serviceTier,
      marker,
      cursorSeq: resumeMinSeq,
      now: new Date(nowFn()).toISOString(),
    });
    getConsumedCompletedCalls(deps).add(call.callId);
    deps.onCallStateChanged?.(ctx.taskCtx.parentThreadId, ctx.taskId);

    writeHandoffLog("info", LOG_PREFIX, "Starting BB runtime call", {
      callId: call.callId,
      taskId: call.taskId,
      workflowKind: call.workflowKind,
      providerId: call.providerId,
      model: call.model,
      bbThreadId: reusableThreadId ?? "pending_spawn",
      mode: reusableThreadId ? "resume" : "new_session",
    });

    let bbThreadId = reusableThreadId;

    if (bbThreadId) {
      // Send a new turn on the verified reusable child thread
      const sendExecutionSources: NonNullable<SendArgs["executionInputSources"]> = {
        ...(ctx.explicitModel ? { model: "explicit" } : {}),
        ...(ctx.reasoningLevel ? { reasoningLevel: "explicit" } : {}),
        ...(ctx.serviceTier ? { serviceTier: "explicit" } : {}),
        ...(ctx.permissionMode ? { permissionMode: "explicit" } : {}),
      };
      try {
        const sendResult = await deps.sdk.threads.send({
          threadId: bbThreadId,
          mode: "start",
          input: promptInput,
          ...(ctx.explicitModel ? { model: ctx.explicitModel } : {}),
          ...(ctx.reasoningLevel ? { reasoningLevel: ctx.reasoningLevel } : {}),
          ...(ctx.serviceTier ? { serviceTier: ctx.serviceTier } : {}),
          ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
          ...(Object.keys(sendExecutionSources).length > 0
            ? { executionInputSources: sendExecutionSources }
            : {}),
        });
        if (sendResult.delivery === "queued") {
          writeHandoffLog("debug", LOG_PREFIX, "BB send queued on child thread", {
            callId: call.callId,
            bbThreadId,
            queuedMessageId: sendResult.queuedMessage.id,
          });
        }
        bindCallThreadId(deps.sqlite, call.callId, bbThreadId, new Date(nowFn()).toISOString());
        deps.onCallStateChanged?.(ctx.taskCtx.parentThreadId, ctx.taskId);
      } catch (sendErr) {
        const details = readHttpErrorDetails(sendErr);
        const failure: BbFailure = {
          op: "send",
          httpStatus: details.httpStatus,
          providerCode: details.code,
          delivery: "unknown",
          message: `BB threads.send failed: ${details.message}`,
        };
        const { error, blockInfo } = mapBbFailureToRuntimeError(failure, {
          cause: sendErr,
          providerId: ctx.providerId,
          runtimeId: runInput.runtimeId,
          nowMs: nowFn(),
        });
        const isPreDispatchReject =
          details.httpStatus === 400 || details.httpStatus === 422;
        updateRuntimeCall(deps.sqlite, call.callId, {
          state: isPreDispatchReject ? "failed" : "uncertain",
          errorJson: JSON.stringify(failure),
          blockInfoJson: JSON.stringify(blockInfo),
          now: blockInfo.updatedAt,
        });
        throw error;
      }
    } else {
      // Spawn a new child thread (note: `threads.spawn` ALREADY sends the first input!)
      const spawnExecutionSources: NonNullable<SpawnArgs["executionInputSources"]> = {
        providerId: "explicit",
        ...(ctx.explicitModel ? { model: "explicit" } : {}),
        ...(ctx.reasoningLevel ? { reasoningLevel: "explicit" } : {}),
        ...(ctx.serviceTier ? { serviceTier: "explicit" } : {}),
        ...(ctx.permissionMode ? { permissionMode: "explicit" } : {}),
      };
      const projectRootForTitle = ctx.taskCtx.rootPath ?? runInput.projectRoot ?? runInput.cwd;
      const title = formatHandoffChildTitle({
        workflowKind: ctx.workflowKind,
        iteration: call.iteration,
        model: ctx.explicitModel ?? ctx.canonicalModel,
        artifactsLanguage: getCachedArtifactsLanguage(projectRootForTitle),
      });

      let spawned: ThreadResponse;
      try {
        spawned = await deps.sdk.threads.spawn({
          projectId: ctx.taskCtx.projectId,
          parentThreadId: ctx.taskCtx.parentThreadId,
          lifecycleOwnerThreadId: ctx.taskCtx.parentThreadId,
          parentNotifications: "off",
          origin: "plugin",
          title,
          environment: {
            type: "reuse",
            environmentId: ctx.taskCtx.environmentId,
          },
          providerId: ctx.providerId,
          ...(ctx.explicitModel ? { model: ctx.explicitModel } : {}),
          ...(ctx.reasoningLevel ? { reasoningLevel: ctx.reasoningLevel } : {}),
          ...(ctx.serviceTier ? { serviceTier: ctx.serviceTier } : {}),
          ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
          executionInputSources: spawnExecutionSources,
          input: promptInput,
          pluginMetadata: {
            handoffCore: true,
            callId: call.callId,
            taskId: ctx.taskId,
            stageAttemptId: ctx.stageAttemptId,
            workflowKind: ctx.workflowKind,
            logicalSlot: ctx.logicalSlot,
            iteration: call.iteration,
            marker,
          },
        });
      } catch (spawnErr) {
        const details = readHttpErrorDetails(spawnErr);
        const isProvenPreDispatch =
          details.code === "environment_provider_rejected" ||
          details.httpStatus === 400 ||
          details.httpStatus === 422;

        // If outcome is uncertain (e.g. 500/timeout), check whether the child actually got created
        if (!isProvenPreDispatch) {
          const locatedId = await locateUnknownDispatchChild(deps, call, ctx.taskCtx).catch(
            () => null,
          );
          if (locatedId) {
            bindCallThreadId(
              deps.sqlite,
              call.callId,
              locatedId,
              new Date(nowFn()).toISOString(),
            );
            const reducerInit = createInitialCallReducerState({
              marker,
              minSeq: 0,
              bbThreadId: locatedId,
            });
            if (isAbortErrorLike(abortSignal)) {
              return confirmStopProtocol(
                deps,
                getRuntimeCallById(deps.sqlite, call.callId)!,
                locatedId,
                reducerInit,
                resolveAbortKind(abortSignal),
              );
            }
            return observeUntilDone({
              deps,
              runInput,
              call: getRuntimeCallById(deps.sqlite, call.callId)!,
              bbThreadId: locatedId,
              initialState: reducerInit,
              explicitModel: ctx.explicitModel,
              canonicalModel: ctx.canonicalModel,
              modelUnlisted: ctx.modelUnlisted,
              explicitServiceTier: ctx.serviceTier,
              providerId: ctx.providerId,
              startedAtMs,
            });
          }
        }

        const failure: BbFailure = {
          op: "spawn",
          httpStatus: details.httpStatus,
          providerCode:
            details.code ?? (isProvenPreDispatch ? "bb_spawn_rejected" : "bb_spawn_uncertain"),
          delivery: isProvenPreDispatch ? "not_sent" : "unknown",
          message: `BB threads.spawn failed: ${details.message}`,
        };
        const { error, blockInfo } = mapBbFailureToRuntimeError(failure, {
          cause: spawnErr,
          providerId: ctx.providerId,
          runtimeId: runInput.runtimeId,
          nowMs: nowFn(),
        });
        updateRuntimeCall(deps.sqlite, call.callId, {
          state: isProvenPreDispatch ? "failed" : "uncertain",
          errorJson: JSON.stringify(failure),
          blockInfoJson: JSON.stringify(blockInfo),
          now: blockInfo.updatedAt,
        });
        throw error;
      }

      const spawnedThreadId = spawned.id;
      bbThreadId = spawnedThreadId;
      bindCallThreadId(deps.sqlite, call.callId, spawnedThreadId, new Date(nowFn()).toISOString());
      deps.onCallStateChanged?.(ctx.taskCtx.parentThreadId, ctx.taskId);

      // Verify spawned child matches parent/project/environment
      const envMismatch =
        spawned.environmentId !== null && spawned.environmentId !== ctx.taskCtx.environmentId;
      if (
        spawned.parentThreadId !== ctx.taskCtx.parentThreadId ||
        spawned.projectId !== ctx.taskCtx.projectId ||
        envMismatch
      ) {
        const mismatchMsg = `Spawned child "${spawnedThreadId}" failed identity verification (parent=${spawned.parentThreadId}, project=${spawned.projectId}, env=${spawned.environmentId})`;
        const blockInfo: HandoffBlockInfo = {
          category: "transport",
          adapterCode: "bb_thread_identity_mismatch",
          manualHold: true,
          message: mismatchMsg,
          updatedAt: new Date(nowFn()).toISOString(),
        };
        updateRuntimeCall(deps.sqlite, call.callId, {
          state: "failed",
          blockInfoJson: JSON.stringify(blockInfo),
          now: blockInfo.updatedAt,
        });
        await deps.sdk.threads.stop({ threadId: spawnedThreadId }).catch(() => undefined);
        throw new RuntimeExecutionError(mismatchMsg, undefined, "transport", {
          adapterCode: "bb_thread_identity_mismatch",
        });
      }
    }

    const activeThreadId = bbThreadId;
    const boundCall = getRuntimeCallById(deps.sqlite, call.callId)!;
    const reducerInit = createInitialCallReducerState({
      marker,
      minSeq: resumeMinSeq,
      cursorSeq: resumeMinSeq,
      bbThreadId: activeThreadId,
    });

    // If abort arrived in the window between `dispatch_unknown` and binding `bbThreadId`, stop immediately
    if (isAbortErrorLike(abortSignal) || boundCall.stopRequested) {
      return confirmStopProtocol(
        deps,
        boundCall,
        activeThreadId,
        reducerInit,
        isAbortErrorLike(abortSignal) ? resolveAbortKind(abortSignal) : "owner_stop",
      );
    }

    return observeUntilDone({
      deps,
      runInput,
      call: boundCall,
      bbThreadId: activeThreadId,
      initialState: reducerInit,
      explicitModel: ctx.explicitModel,
      canonicalModel: ctx.canonicalModel,
      modelUnlisted: ctx.modelUnlisted,
      explicitServiceTier: ctx.serviceTier,
      providerId: ctx.providerId,
      startedAtMs,
    });
  }

  return {
    descriptor: {
      id: adapterRuntimeId,
      providerId: adapterProviderId,
      displayName: "BB Native Runtime",
      description:
        "Executes AI Factory stages natively across all enrolled BB providers via bb.sdk.threads.",
      defaultTransport: RuntimeTransport.SDK,
      supportedTransports: [
        RuntimeTransport.SDK,
        RuntimeTransport.CLI,
        RuntimeTransport.API,
        RuntimeTransport.APP_SERVER,
      ],
      capabilities: BB_RUNTIME_CAPABILITIES,
    },

    isAvailable(): boolean {
      return getDeps() !== null;
    },

    getCapabilities(): RuntimeCapabilities {
      return BB_RUNTIME_CAPABILITIES;
    },

    getEffectiveCapabilities(_transport: RuntimeTransport): RuntimeCapabilities {
      return BB_RUNTIME_CAPABILITIES;
    },

    async run(input: RuntimeRunInput): Promise<RuntimeRunResult> {
      return executeCall(input, input.resume && input.sessionId ? "resume" : "run");
    },

    async resume(input: RuntimeRunInput & { sessionId: string }): Promise<RuntimeRunResult> {
      return executeCall(input, "resume");
    },

    async validateConnection(
      input: RuntimeConnectionValidationInput,
    ): Promise<RuntimeConnectionValidationResult> {
      const deps = getDeps();
      if (!deps) {
        return { ok: false, message: "BB runtime adapter dependencies are not bound" };
      }
      try {
        const environmentId = readNonEmptyString(input.options?.environmentId);
        const providers = await deps.sdk.providers.list(
          environmentId ? { environmentId } : undefined,
        );
        const targetProvider = readNonEmptyString(input.providerId);
        if (targetProvider) {
          const found = providers.find((p) => p.id === targetProvider);
          if (!found) {
            return { ok: false, message: `BB provider "${targetProvider}" not found` };
          }
          return {
            ok: found.available,
            message: found.available
              ? `BB provider "${targetProvider}" is available`
              : `BB provider "${targetProvider}" is unavailable`,
          };
        }
        return {
          ok: providers.some((p) => p.available),
          message: `Found ${providers.filter((p) => p.available).length} available BB provider(s)`,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async listModels(input: RuntimeModelListInput): Promise<RuntimeModel[]> {
      const deps = getDeps();
      if (!deps) return [];
      const environmentId = readNonEmptyString(input.options?.environmentId);
      const providerId = readNonEmptyString(input.providerId);
      const res = await deps.sdk.providers.models(
        environmentId
          ? { environmentId, ...(providerId ? { providerId } : {}) }
          : providerId
            ? { providerId }
            : undefined,
      );
      const all = [...(res.models ?? []), ...(res.selectedOnlyModels ?? [])];
      return all.map((m) => ({
        id: m.id,
        label: m.displayName,
        supportsStreaming: true,
        metadata: {
          model: m.model,
          isDefault: m.isDefault,
          supportsEffort:
            m.reasoningDiscovery !== "unknown" && m.supportedReasoningEfforts.length > 0,
          supportedEffortLevels: m.supportedReasoningEfforts.map((r) => r.reasoningEffort),
          defaultEffort: m.defaultReasoningEffort,
          supportedServiceTiers: m.supportedServiceTiers ?? [],
        },
      }));
    },
  };
}
