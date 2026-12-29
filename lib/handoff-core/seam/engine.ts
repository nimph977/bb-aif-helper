import type Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { COORDINATOR_ID, pollAndProcess } from "../agent/coordinator.js";
import { flushAllActivityQueues } from "../agent/hooks.js";
import { startPollScheduler, type PollScheduler } from "../agent/pollScheduler.js";
import { getActiveStageAbortController } from "../agent/stageAbort.js";
import { bootstrapRuntimeRegistry } from "../runtime/bootstrap.js";
import { getDb } from "../shared/db.js";
import { getEnv } from "../shared/env.js";
import { tasks } from "../shared/schema.js";
import {
  mapBbFailureToRuntimeError,
  type BbRuntimeAdapterDeps,
  type BbRuntimeSdk,
} from "./bb-runtime-adapter.js";
import { initHandoffCoreDb } from "./bindings.js";
import { setHandoffBroadcastHandler, type HandoffBroadcastHandler } from "./broadcast.js";
import {
  bindCallThreadId,
  createInitialCallReducerState,
  ensureRuntimeJournalTables,
  getRuntimeCallById,
  hasCompletedCallsForAttempt,
  listActiveCallsForTask,
  listInFlightCalls,
  reduceCallEvents,
  updateRuntimeCall,
  type BbFailure,
} from "./call-journal.js";
import {
  archiveFinishedHandoffChildren,
  readSdkErrorDetails,
  type ChildArchiverSdk,
  type ChildArchiverSummary,
} from "./child-archiver.js";
import { configureHandoffEnv } from "./env-source.js";
import { setHandoffHostClient, type HandoffHostClient } from "./host-client.js";
import {
  hasQueuedRetry,
  isThreadUnsettled,
  latestRequestId,
  readProviderRetryDecision,
  RETRY_DECISION_WAIT_MS,
} from "./provider-retry.js";
import { hasReadyQueue, STAGE_HOLD_CODE, STAGE_HOLD_LIMIT_MS, stageHoldExpiredReason } from "./stage-hold.js";
import { setHandoffLogSink, writeHandoffLog, type HandoffLogSink } from "./log-sink.js";
import { setBbRuntimeAdapterDeps } from "./runtime-bootstrap.js";
import {
  setHandoffRuntimeSettingsResolver,
  type HandoffRuntimeSettingsResolver,
} from "./settings-overlay.js";
import {
  confirmRuntimeCallStop,
  createHandoffThreadBridge,
  ensureThreadBridgeTables,
  isLiveQueuedRow,
  isOwnedQueuedRow,
  locateChildThreadForCall,
  type HandoffThreadBridge,
  type ThreadBridgeDeps,
  type ThreadBridgeSdk,
} from "./thread-bridge.js";
import { closeUnstartedThread } from "./unstarted-thread.js";

const LOG_PREFIX = "[handoff:engine]";
export const DEFAULT_UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";
export const HANDOFF_COORDINATOR_SERVICE_NAME = "aif-handoff-coordinator";

export type HandoffCoreSdk = BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk;

export interface HandoffCoreDeps {
  sqlite?: Database.Database;
  db?: Database.Database;
  sdk?: HandoffCoreSdk;
  bb?: Pick<BbPluginApi, "log" | "background" | "storage" | "sdk">;
  hostClient?: HandoffHostClient | null;
  host?: HandoffHostClient | null;
  logSink?: HandoffLogSink | null;
  broadcastHandler?: HandoffBroadcastHandler | null;
  resolveStageSelection?: BbRuntimeAdapterDeps["resolveStageSelection"];
  resolveSkillFile?: BbRuntimeAdapterDeps["resolveSkillFile"];
  resolveIntakeSettings?: ThreadBridgeDeps["resolveIntakeSettings"];
  mayStartHandoff?: ThreadBridgeDeps["mayStartHandoff"];
  serializeCheckoutMutation?: ThreadBridgeDeps["serializeCheckoutMutation"];
  hasActiveCheckoutRun?: ThreadBridgeDeps["hasActiveCheckoutRun"];
  confirmExtraTaskWorkStopped?: ThreadBridgeDeps["confirmExtraTaskWorkStopped"];
  resolveVerifyMaxFixAttempts?: HandoffRuntimeSettingsResolver["resolveVerifyMaxFixAttempts"];
  resolveVerifyStrategy?: HandoffRuntimeSettingsResolver["resolveVerifyStrategy"];
  resolveReviewSettings?: HandoffRuntimeSettingsResolver["resolveReviewSettings"];
  resolveGitOverride?: HandoffRuntimeSettingsResolver["resolveGitOverride"];
  invalidateThread?: ThreadBridgeDeps["invalidateThread"];
  registerBackgroundService?: (
    name: string,
    service: { start(signal: AbortSignal): void | Promise<void> },
  ) => void;
  upstreamSha?: string;
  pollIntervalMs?: number;
  stopConfirmTimeoutMs?: number;
  retryDecisionWaitMs?: number;
  retryDecisionGraceMs?: number;
  envSwitchContinuationWaitMs?: number;
  stageHoldLimitMs?: number;
  autoStart?: boolean;
  now?: () => number;
}

export interface ReconcileSummary {
  checked: number;
  heldBarriers: number;
  reboundDispatchUnknown: number;
  failedDispatchUnknown: number;
  settledOrphaned: number;
  confirmedStops: number;
  pendingStops: number;
}

export interface HandoffCoreHandle {
  wake(reason: string): Promise<void>;
  notifyThreadSettled(event: { threadId: string; outcome?: string }): void;
  stop(): Promise<void>;
  reconcileNow(): Promise<ReconcileSummary>;
  pollOnce(): Promise<ChildArchiverSummary>;
  threadBridge: HandoffThreadBridge;
  sqlite: Database.Database;
}

function isChildThreadAliveForBarrier(
  thread: Awaited<ReturnType<HandoffCoreSdk["threads"]["get"]>>,
  queuedRows: Awaited<ReturnType<HandoffCoreSdk["threads"]["queuedMessages"]["list"]>>,
  knownRequestIds: ReadonlySet<string>,
  marker: string,
): boolean {
  if (
    // Never started: its message may be on its way out of the queue, where it is not listed any more.
    thread.status === "pending" ||
    thread.status === "active" ||
    thread.status === "starting" ||
    thread.status === "stopping"
  ) {
    return true;
  }
  if (
    thread.runtime.displayStatus === "active" ||
    thread.runtime.displayStatus === "starting" ||
    thread.runtime.displayStatus === "waiting-for-host" ||
    thread.runtime.displayStatus === "provisioning" ||
    thread.runtime.displayStatus === "stopping"
  ) {
    return true;
  }
  if ((thread.activeBackgroundAgentCount ?? 0) > 0) {
    return true;
  }
  return queuedRows.some((row) => {
    if (row.state === "failed_exhausted" || row.waitingOn?.kind === "superseded") {
      return false;
    }
    if (row.payload.kind === "retry") {
      return knownRequestIds.has(row.payload.retryOfTurnRequestId);
    }
    return row.content.some((part) => part.type === "text" && part.text.includes(marker));
  });
}

/**
 * Start the `lee-to/aif-handoff` coordinator engine inside BB with crash-recovery
 * reconciliation, durable runtime call barriers, and unified leaf child archiving.
 */
export function startHandoffCore(deps: HandoffCoreDeps): HandoffCoreHandle {
  const sqlite = deps.sqlite ?? deps.db ?? deps.bb?.storage?.database();
  if (!sqlite) {
    throw new Error("startHandoffCore requires a SQLite Database instance (`sqlite` or `bb.storage`).");
  }
  const sdk = (deps.sdk ?? deps.bb?.sdk) as HandoffCoreSdk | undefined;
  if (!sdk) {
    throw new Error("startHandoffCore requires a BB SDK instance (`sdk` or `bb.sdk`).");
  }

  const nowFn = deps.now ?? Date.now;
  const envSwitchWaitMs = deps.envSwitchContinuationWaitMs ?? 15_000;
  if (deps.pollIntervalMs !== undefined) {
    configureHandoffEnv({ POLL_INTERVAL_MS: deps.pollIntervalMs });
  }
  const env = getEnv();

  if (deps.logSink !== undefined) {
    setHandoffLogSink(deps.logSink);
  } else if (deps.bb?.log) {
    setHandoffLogSink(deps.bb.log);
  }

  initHandoffCoreDb(sqlite, deps.upstreamSha ?? DEFAULT_UPSTREAM_SHA);
  ensureRuntimeJournalTables(sqlite);
  ensureThreadBridgeTables(sqlite);

  if (deps.hostClient !== undefined) {
    setHandoffHostClient(deps.hostClient);
  } else if (deps.host !== undefined) {
    setHandoffHostClient(deps.host);
  }

  if (deps.broadcastHandler !== undefined) {
    setHandoffBroadcastHandler(deps.broadcastHandler);
  }

  if (
    deps.resolveVerifyMaxFixAttempts !== undefined ||
    deps.resolveVerifyStrategy !== undefined ||
    deps.resolveReviewSettings !== undefined ||
    deps.resolveGitOverride !== undefined
  ) {
    setHandoffRuntimeSettingsResolver({
      resolveVerifyMaxFixAttempts: deps.resolveVerifyMaxFixAttempts,
      resolveVerifyStrategy: deps.resolveVerifyStrategy,
      resolveReviewSettings: deps.resolveReviewSettings,
      resolveGitOverride: deps.resolveGitOverride,
    });
  } else {
    setHandoffRuntimeSettingsResolver(null);
  }

  let stopped = false;
  let scheduler: PollScheduler | null = null;
  let tickChain: Promise<unknown> = Promise.resolve();
  const engineShutdownController = new AbortController();
  const settledListeners = new Map<string, Set<(outcome?: string) => void>>();

  const subscribeThreadSettled = (
    threadId: string,
    listener: (outcome?: string) => void,
  ): (() => void) => {
    let bucket = settledListeners.get(threadId);
    if (!bucket) {
      bucket = new Set();
      settledListeners.set(threadId, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = settledListeners.get(threadId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) settledListeners.delete(threadId);
    };
  };

  const enqueueSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tickChain.then(fn, fn);
    tickChain = run.catch(() => undefined);
    return run;
  };

  const hasBackgroundService = Boolean(deps.registerBackgroundService || deps.bb?.background);
  let threadBridge!: HandoffThreadBridge;
  threadBridge = createHandoffThreadBridge({
    sqlite,
    sdk,
    wake: deps.autoStart === false && !hasBackgroundService ? undefined : (reason) => wake(reason),
    invalidateThread: deps.invalidateThread,
    resolveIntakeSettings: deps.resolveIntakeSettings,
    mayStartHandoff: deps.mayStartHandoff,
    serializeCheckoutMutation: deps.serializeCheckoutMutation,
    hasActiveCheckoutRun: deps.hasActiveCheckoutRun,
    confirmExtraTaskWorkStopped: deps.confirmExtraTaskWorkStopped,
    now: nowFn,
  });

  setBbRuntimeAdapterDeps({
    sdk,
    sqlite,
    resolveStageSelection: deps.resolveStageSelection,
    resolveTaskThreadContext: (taskId) => threadBridge.resolveTaskThreadContext(taskId),
    syncTaskEnvironmentId: (parentThreadId, environmentId, options) => {
      threadBridge.syncEnvironmentId(parentThreadId, environmentId, options);
    },
    onCallStateChanged: (parentThreadId) => {
      deps.invalidateThread?.(parentThreadId);
    },
    onManualChildStop: (taskId) => {
      const nowIso = new Date(nowFn()).toISOString();
      getDb()
        .update(tasks)
        .set({ paused: true, updatedAt: nowIso })
        .where(eq(tasks.id, taskId))
        .run();
      const pid = threadBridge.getParentThreadId(taskId);
      if (pid) deps.invalidateThread?.(pid);
    },
    resolveSkillFile: deps.resolveSkillFile,
    pollIntervalMs: deps.pollIntervalMs,
    stopConfirmTimeoutMs: deps.stopConfirmTimeoutMs,
    retryDecisionWaitMs: deps.retryDecisionWaitMs,
    retryDecisionGraceMs: deps.retryDecisionGraceMs,
    envSwitchContinuationWaitMs: deps.envSwitchContinuationWaitMs,
    stageHoldLimitMs: deps.stageHoldLimitMs,
    subscribeThreadSettled,
    engineShutdownSignal: engineShutdownController.signal,
    now: nowFn,
  });

  // Warm up the runtime registry for `subagentQuery.ts` (never call `coordinator.setRuntimeRegistry`,
  // which would trigger server-side `initProject` `node:fs` calls).
  const registryReady = bootstrapRuntimeRegistry().catch((err) => {
    writeHandoffLog("error", LOG_PREFIX, "Failed to bootstrap BB RuntimeRegistry", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  });

  const stageLockDurationMs = Math.max(env.AGENT_STAGE_RUN_TIMEOUT_MS, 60_000) + 5 * 60 * 1000;

  const holdTaskBarrier = (
    taskId: string,
    stageAttemptId: string,
    forcePaused = false,
  ): boolean => {
    if (!taskId || taskId === "standalone") return false;
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const lockedUntil = new Date(nowMs + stageLockDurationMs).toISOString();
    const result = getDb()
      .update(tasks)
      .set({
        lockedBy: COORDINATOR_ID,
        lockedUntil,
        lastHeartbeatAt: nowIso,
        updatedAt: nowIso,
        stageAttemptId,
        ...(forcePaused ? { paused: true } : {}),
      })
      .where(
        and(
          eq(tasks.id, taskId),
          or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, stageAttemptId)),
        ),
      )
      .run();
    return result.changes > 0;
  };

  const releaseOrphanedTaskBarrierIfIdle = (
    taskId: string,
    expectedStageAttemptId: string,
    options?: { preserveStageAttemptId?: string | null },
  ): void => {
    if (!taskId || taskId === "standalone") return;
    if (getActiveStageAbortController(taskId) !== null) return;
    if (listActiveCallsForTask(sqlite, taskId).length > 0) return;

    const patch: { lockedBy: null; lockedUntil: null; stageAttemptId?: string | null } = {
      lockedBy: null,
      lockedUntil: null,
    };
    if (options?.preserveStageAttemptId !== undefined) {
      patch.stageAttemptId = options.preserveStageAttemptId;
    }

    getDb()
      .update(tasks)
      .set(patch)
      .where(
        and(
          eq(tasks.id, taskId),
          or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, expectedStageAttemptId)),
        ),
      )
      .run();
  };

  const isLocalLiveStageActive = (taskId: string): boolean =>
    getActiveStageAbortController(taskId) !== null;

  const isCallStillReconcilable = (
    callId: string,
    expectedStates: ReadonlyArray<string>,
    taskId: string,
    stageAttemptId: string,
  ): ReturnType<typeof getRuntimeCallById> => {
    const freshCall = getRuntimeCallById(sqlite, callId);
    if (!freshCall || !expectedStates.includes(freshCall.state)) {
      return null;
    }
    if (taskId && taskId !== "standalone") {
      const taskRow = getDb()
        .select({ stageAttemptId: tasks.stageAttemptId })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .get();
      if (
        taskRow &&
        taskRow.stageAttemptId !== null &&
        taskRow.stageAttemptId !== stageAttemptId
      ) {
        return null;
      }
    }
    return freshCall;
  };

  // Unfinished calls whose thread is quiet, and tasks unlocked so that the coordinator runs the stage again and
  // the adapter reattaches. Once per wait: a second unlock could hit the coordinator that has just claimed the task.
  const quietCalls = new Set<string>();
  // Since when a failed call whose stage is not running has been waiting for bb to decide on a retry or to start it.
  const retryWaitSince = new Map<string, number>();
  const releasedForPickup = new Set<string>();
  const releaseLockForPickup = (call: { callId: string; taskId: string; stageAttemptId: string }): void => {
    quietCalls.add(call.callId);
    if (releasedForPickup.has(call.taskId)) return;
    if (!listActiveCallsForTask(sqlite, call.taskId).every((active) => quietCalls.has(active.callId))) {
      // A parallel call of the same stage still works and keeps the lock.
      holdTaskBarrier(call.taskId, call.stageAttemptId);
      return;
    }
    releasedForPickup.add(call.taskId);
    getDb()
      .update(tasks)
      .set({ lockedBy: null, lockedUntil: null })
      .where(
        and(
          eq(tasks.id, call.taskId),
          or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, call.stageAttemptId)),
        ),
      )
      .run();
    writeHandoffLog("info", LOG_PREFIX, "Stage was not finished before the restart; waiting for it again", {
      callId: call.callId,
      taskId: call.taskId,
    });
  };

  const reconcileInFlightCalls = async (): Promise<ReconcileSummary> => {
    await registryReady;
    const summary: ReconcileSummary = {
      checked: 0,
      heldBarriers: 0,
      reboundDispatchUnknown: 0,
      failedDispatchUnknown: 0,
      settledOrphaned: 0,
      confirmedStops: 0,
      pendingStops: 0,
    };

    const inFlight = listInFlightCalls(sqlite);
    for (let call of inFlight) {
      summary.checked += 1;
      const nowIso = new Date(nowFn()).toISOString();
      const taskCtx = threadBridge.resolveTaskThreadContext(call.taskId);

      // 1. Resolve `dispatch_unknown`
      if (call.state === "dispatch_unknown") {
        if (!call.bbThreadId && taskCtx) {
          const locatedId = await locateChildThreadForCall(sdk, call, taskCtx).catch(() => null);
          const freshCall = isCallStillReconcilable(
            call.callId,
            ["dispatch_unknown"],
            call.taskId,
            call.stageAttemptId,
          );
          if (!freshCall) {
            continue;
          }
          call = freshCall;
          if (locatedId && !call.bbThreadId) {
            bindCallThreadId(sqlite, call.callId, locatedId, nowIso);
            call = getRuntimeCallById(sqlite, call.callId) ?? call;
            summary.reboundDispatchUnknown += 1;
            if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
            writeHandoffLog("info", LOG_PREFIX, "Rebound dispatch_unknown call to existing child thread", {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId: locatedId,
              state: call.state,
            });
          }
        }

        if (!call.bbThreadId) {
          if (isLocalLiveStageActive(call.taskId)) {
            if (holdTaskBarrier(call.taskId, call.stageAttemptId, call.stopRequested)) {
              summary.heldBarriers += 1;
            }
            continue;
          }

          if (call.stopRequested) {
            updateRuntimeCall(sqlite, call.callId, {
              state: "cancelled",
              stopRequested: true,
              now: nowIso,
            });
            await threadBridge.finalizeStopForTask(call.taskId);
            summary.confirmedStops += 1;
            continue;
          }

          const failure: BbFailure = {
            op: "spawn",
            delivery: "not_sent",
            providerCode: "bb_spawn_lost_on_crash",
            message: `Child thread for dispatch_unknown call "${call.callId}" was not found after restart`,
          };
          const { blockInfo } = mapBbFailureToRuntimeError(failure, {
            providerId: call.providerId,
            nowMs: nowFn(),
          });
          updateRuntimeCall(sqlite, call.callId, {
            state: "failed",
            errorJson: JSON.stringify(failure),
            blockInfoJson: JSON.stringify(blockInfo),
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
            preserveStageAttemptId: hasCompletedCallsForAttempt(sqlite, call.stageAttemptId)
              ? call.stageAttemptId
              : null,
          });
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.failedDispatchUnknown += 1;
          writeHandoffLog("warn", LOG_PREFIX, "Marked unlocated dispatch_unknown call as failed for retry", {
            callId: call.callId,
            taskId: call.taskId,
          });
          continue;
        }
      }

      // 2. Reconcile `stop_pending`
      if (call.state === "stop_pending" || call.stopRequested) {
        holdTaskBarrier(call.taskId, call.stageAttemptId, true);
        if (!call.bbThreadId && taskCtx) {
          const locatedId = await locateChildThreadForCall(sdk, call, taskCtx).catch(() => null);
          const freshCall = getRuntimeCallById(sqlite, call.callId);
          if (
            !freshCall ||
            (freshCall.state !== "dispatch_unknown" &&
              freshCall.state !== "running" &&
              freshCall.state !== "stop_pending")
          ) {
            continue;
          }
          call = freshCall;
          if (locatedId && !call.bbThreadId) {
            bindCallThreadId(sqlite, call.callId, locatedId, nowIso);
            call = getRuntimeCallById(sqlite, call.callId) ?? call;
          }
        }
        const confirmed = await confirmRuntimeCallStop({
          sqlite,
          sdk,
          call,
          now: nowFn,
        });
        if (confirmed) {
          await threadBridge.finalizeStopForTask(call.taskId);
          summary.confirmedStops += 1;
        } else {
          holdTaskBarrier(call.taskId, call.stageAttemptId, true);
          summary.pendingStops += 1;
        }
        continue;
      }

      // 3. Reconcile `running`
      if (call.state === "running" && call.bbThreadId) {
        const bbThreadId = call.bbThreadId;
        let reducerState = createInitialCallReducerState({
          marker: call.marker,
          cursorSeq: call.cursorSeq,
          bbThreadId,
          rootRequestId: call.rootRequestId,
          turnId: call.turnId,
          providerThreadId: call.providerThreadId,
          pendingEnvSwitchContinuationTurnId: call.pendingEnvSwitchTurnId,
        });

        // Drain new events if any
        let eventsPolled = false;
        let hydratedFromZero = call.cursorSeq === 0;
        const replayChildEventsFromZero = async (): Promise<void> => {
          hydratedFromZero = true;
          writeHandoffLog(
            "debug",
            LOG_PREFIX,
            "Replaying child thread events from seq 0 during reconcile",
            {
              callId: call.callId,
              bbThreadId,
              previousCursorSeq: call.cursorSeq,
            },
          );
          let rebuilt = createInitialCallReducerState({
            marker: call.marker,
            bbThreadId,
          });
          // To the end: a cut-off history would look like a turn that never ended.
          while (true) {
            const histPage = await sdk.threads.events.list({
              threadId: bbThreadId,
              afterSeq: String(rebuilt.cursorSeq),
              order: "asc",
              limit: "100",
            });
            if (histPage.length === 0) break;
            const prevReplayCursor = rebuilt.cursorSeq;
            rebuilt = reduceCallEvents(rebuilt, histPage);
            if (histPage.length < 100 || rebuilt.cursorSeq <= prevReplayCursor) break;
          }
          reducerState = rebuilt;
        };

        try {
          let cursor = call.cursorSeq;
          for (let pageIdx = 0; pageIdx < 50; pageIdx += 1) {
            const page = await sdk.threads.events.list({
              threadId: bbThreadId,
              afterSeq: String(cursor),
              order: "asc",
              limit: "100",
            });
            if (page.length === 0) break;

            const needsReplay =
              !hydratedFromZero &&
              page.some((ev) => {
                if (ev.type === "client/turn/requested") {
                  if (
                    ev.data.retryOfRequestId &&
                    !(ev.data.retryOfRequestId in reducerState.requestGraph)
                  ) {
                    return true;
                  }
                  if (
                    ev.data.systemMessageKind === "environment-directory-updated" &&
                    !(ev.data.requestId in reducerState.requestGraph)
                  ) {
                    return true;
                  }
                }
                if (
                  (ev.type === "turn/completed" || ev.type === "item/completed") &&
                  ev.scope.kind === "turn"
                ) {
                  return !reducerState.acceptedTurnIds.includes(ev.scope.turnId);
                }
                return false;
              });

            if (needsReplay) {
              await replayChildEventsFromZero();
              cursor = reducerState.cursorSeq;
              break;
            }

            reducerState = reduceCallEvents(reducerState, page);
            cursor = reducerState.cursorSeq;
            if (page.length < 100) break;
          }
          eventsPolled = true;
        } catch {
          // Keep barrier if event poll transiently fails
        }

        const freshAfterEvents = isCallStillReconcilable(
          call.callId,
          ["running"],
          call.taskId,
          call.stageAttemptId,
        );
        if (!freshAfterEvents) {
          continue;
        }
        call = freshAfterEvents;

        if (
          eventsPolled &&
          (reducerState.cursorSeq > call.cursorSeq ||
            reducerState.rootRequestId !== call.rootRequestId ||
            reducerState.turnId !== call.turnId ||
            reducerState.providerThreadId !== call.providerThreadId ||
            reducerState.pendingEnvSwitchContinuationTurnId !== call.pendingEnvSwitchTurnId)
        ) {
          updateRuntimeCall(sqlite, call.callId, {
            cursorSeq: reducerState.cursorSeq,
            rootRequestId: reducerState.rootRequestId,
            turnId: reducerState.turnId,
            providerThreadId: reducerState.providerThreadId,
            pendingEnvSwitchTurnId: reducerState.pendingEnvSwitchContinuationTurnId,
            now: nowIso,
          });
        }

        const knownRequestIds = new Set(Object.keys(reducerState.requestGraph));
        if (reducerState.rootRequestId) knownRequestIds.add(reducerState.rootRequestId);

        let threadAlive = false;
        let threadProvisioningFailed = false;
        let threadError = false;
        let threadDeleted = false;
        let threadEnvironmentId: string | null = null;
        let queueReady = false;
        let childThread: Awaited<ReturnType<HandoffCoreSdk["threads"]["get"]>> | null = null;
        let childQueue: Awaited<ReturnType<HandoffCoreSdk["threads"]["queuedMessages"]["list"]>> = [];

        try {
          const [thread, queuedRows] = await Promise.all([
            sdk.threads.get({ threadId: bbThreadId }),
            sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
          ]);
          threadEnvironmentId = thread.environmentId ?? null;
          queueReady = hasReadyQueue(queuedRows, nowFn());
          childThread = thread;
          childQueue = queuedRows;
          if (thread.deletedAt != null) {
            threadDeleted = true;
          } else if (
            isChildThreadAliveForBarrier(thread, queuedRows, knownRequestIds, call.marker)
          ) {
            threadAlive = true;
          } else if (thread.runtime.failure === "provisioning") {
            threadProvisioningFailed = true;
          } else if (thread.status === "error") {
            threadError = true;
          }
        } catch (getErr) {
          const details = readSdkErrorDetails(getErr);
          if (details.httpStatus === 404) {
            threadDeleted = true;
          } else {
            // Transient error: conservatively hold the barrier
            threadAlive = true;
          }
        }

        const freshAfterGet = isCallStillReconcilable(
          call.callId,
          ["running"],
          call.taskId,
          call.stageAttemptId,
        );
        if (!freshAfterGet) {
          continue;
        }
        call = freshAfterGet;

        const hasLocalLiveStage = isLocalLiveStageActive(call.taskId);
        if (threadAlive && !hasLocalLiveStage) {
          const createdMs = Date.parse(call.createdAt);
          let ageMs = Number.isFinite(createdMs) ? nowFn() - createdMs : 0;
          if (ageMs >= env.AGENT_STAGE_RUN_TIMEOUT_MS) {
            // The time a retry spent in the queue is not the agent's work, and only the events tell it.
            if (!hydratedFromZero) {
              const beforeReplay = reducerState;
              await replayChildEventsFromZero().catch(() => undefined);
              if (!reducerState.rootRequestId) reducerState = beforeReplay;
            }
            ageMs -= reducerState.retryWaitedMs;
            if (hasQueuedRetry(childQueue, reducerState)) ageMs = 0;
          }
          if (ageMs >= env.AGENT_STAGE_RUN_TIMEOUT_MS) {
            writeHandoffLog("warn", LOG_PREFIX, "Stopping timed-out orphaned runtime call", {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId,
              ageMs,
              timeoutMs: env.AGENT_STAGE_RUN_TIMEOUT_MS,
            });
            let stopConfirmed = false;
            try {
              const stopRes = await sdk.threads.stop({ threadId: bbThreadId });
              if (stopRes?.progress === "complete" && stopRes.status !== "pending") {
                stopConfirmed = true;
              } else {
                const postThread = await sdk.threads.get({ threadId: bbThreadId });
                let postQueued = await sdk.threads.queuedMessages.list({ threadId: bbThreadId });
                if (postThread.status === "pending") {
                  // The stop has done nothing: the message would still start the agent later.
                  for (const row of postQueued) {
                    if (isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, call.marker)) {
                      await sdk.threads.queuedMessages.delete?.({ threadId: bbThreadId, queuedMessageId: row.id });
                    }
                  }
                  postQueued = await sdk.threads.queuedMessages.list({ threadId: bbThreadId });
                }
                stopConfirmed =
                  (await closeUnstartedThread({
                    sdk,
                    threadId: bbThreadId,
                    thread: postThread,
                    queuedRows: postQueued,
                  })) || !isChildThreadAliveForBarrier(postThread, postQueued, knownRequestIds, call.marker);
              }
            } catch {
              stopConfirmed = false;
            }
            const freshAfterStop = isCallStillReconcilable(
              call.callId,
              ["running"],
              call.taskId,
              call.stageAttemptId,
            );
            if (!freshAfterStop) {
              continue;
            }
            call = freshAfterStop;
            if (!stopConfirmed) {
              if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
                summary.heldBarriers += 1;
              }
              continue;
            }
            const failure: BbFailure = {
              op: "turn_completed",
              providerCode: "stage_timeout",
              message: `Orphaned BB child thread "${bbThreadId}" exceeded stage timeout (${env.AGENT_STAGE_RUN_TIMEOUT_MS} ms) and was stopped`,
            };
            const { blockInfo } = mapBbFailureToRuntimeError(failure, {
              providerId: call.providerId,
              nowMs: nowFn(),
            });
            updateRuntimeCall(sqlite, call.callId, {
              state: "failed",
              errorJson: JSON.stringify(failure),
              blockInfoJson: JSON.stringify(blockInfo),
              now: nowIso,
            });
            releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
              preserveStageAttemptId: hasCompletedCallsForAttempt(sqlite, call.stageAttemptId)
                ? call.stageAttemptId
                : null,
            });
            if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
            summary.settledOrphaned += 1;
            continue;
          }
        }

        if (threadAlive || hasLocalLiveStage) {
          retryWaitSince.delete(call.callId);
          if (!hasLocalLiveStage) {
            quietCalls.delete(call.callId);
            releasedForPickup.delete(call.taskId);
          }
          if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
            summary.heldBarriers += 1;
          }
          continue;
        }

        const lastObservedEnvId = call.switchedEnvironmentId ?? call.environmentId;
        const confirmedSwitchCount = Math.max(
          call.confirmedEnvSwitchCount ?? 0,
          call.switchedEnvironmentId ? 1 : 0,
        );
        if (!hydratedFromZero) {
          // Whether the last turn left the stage open is known only from its events.
          const beforeReplay = reducerState;
          try {
            await replayChildEventsFromZero();
          } catch {
            // Keep existing reducer state if replay fails
          }
          if (!reducerState.rootRequestId) reducerState = beforeReplay;
        }

        // The agent has not finished: the stage picks the call up again and waits for it, see `holdStage`.
        const { openTurn } = reducerState;
        const manuallyStopped = reducerState.lastInterruptedReason === "manual-stop";
        if ((openTurn || (reducerState.finalResultTurnId && queueReady)) && !manuallyStopped && !threadDeleted) {
          const observed = (settledListeners.get(bbThreadId)?.size ?? 0) > 0;
          const canPickUp = call.taskId !== "standalone" && call.workflowKind !== "commit";
          if (observed || canPickUp) {
            if (!observed) releaseLockForPickup(call);
            summary.heldBarriers += 1;
            continue;
          }
          // Nobody reattaches to a commit, so its limit is kept here.
          const waitedMs = openTurn ? nowFn() - openTurn.endedAt : 0;
          if (openTurn && waitedMs >= (deps.stageHoldLimitMs ?? STAGE_HOLD_LIMIT_MS)) {
            const message = stageHoldExpiredReason("offload", waitedMs);
            updateRuntimeCall(sqlite, call.callId, {
              state: "failed",
              blockInfoJson: JSON.stringify({
                category: "unknown",
                adapterCode: STAGE_HOLD_CODE,
                manualHold: true,
                message,
                updatedAt: nowIso,
              }),
              now: nowIso,
            });
            releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId);
            if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
            summary.settledOrphaned += 1;
            continue;
          }
        }

        // Orphaned call from crashed process that finished while server was offline
        if (reducerState.finalResultTurnId && reducerState.finalResultText !== null) {
          const pendingByState =
            reducerState.pendingEnvSwitchContinuationTurnId === reducerState.finalResultTurnId;
          const pendingByEnvChange =
            threadEnvironmentId != null &&
            threadEnvironmentId !== lastObservedEnvId &&
            reducerState.envSwitchContinuationRequestIds.length <= confirmedSwitchCount;

          if (pendingByState || pendingByEnvChange) {
            const updatedMs = Date.parse(call.updatedAt);
            const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowFn() - updatedMs) : 0;
            if (ageMs < envSwitchWaitMs) {
              writeHandoffLog(
                "debug",
                LOG_PREFIX,
                "Holding orphaned call barrier during environment-directory continuation gap",
                {
                  callId: call.callId,
                  taskId: call.taskId,
                  bbThreadId,
                  pendingTurnId: reducerState.finalResultTurnId,
                  ageMs,
                  waitMs: envSwitchWaitMs,
                },
              );
              holdTaskBarrier(call.taskId, call.stageAttemptId);
              summary.heldBarriers += 1;
              continue;
            }
            writeHandoffLog(
              "warn",
              LOG_PREFIX,
              "Orphaned call continuation wait expired; completing with settled turn output",
              {
                callId: call.callId,
                taskId: call.taskId,
                bbThreadId,
                turnId: reducerState.finalResultTurnId,
                ageMs,
                waitMs: envSwitchWaitMs,
              },
            );
          }

          const hasNewSwitchContinuation =
            reducerState.envSwitchContinuationRequestIds.length > 0;
          const switchedEnvironmentId =
            hasNewSwitchContinuation && threadEnvironmentId
              ? threadEnvironmentId !== call.environmentId
                ? threadEnvironmentId
                : null
              : call.switchedEnvironmentId;

          updateRuntimeCall(sqlite, call.callId, {
            state: "completed",
            resultText: reducerState.finalResultText,
            turnId: reducerState.finalResultTurnId,
            providerThreadId: reducerState.providerThreadId,
            cursorSeq: reducerState.cursorSeq,
            pendingEnvSwitchTurnId: null,
            switchedEnvironmentId,
            confirmedEnvSwitchCount: Math.max(
              confirmedSwitchCount,
              reducerState.envSwitchContinuationRequestIds.length,
            ),
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
            preserveStageAttemptId: call.stageAttemptId,
          });
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.settledOrphaned += 1;
          writeHandoffLog("info", LOG_PREFIX, "Recovered completed orphaned runtime call", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            turnId: reducerState.finalResultTurnId,
            switchedEnvironmentId: switchedEnvironmentId ?? null,
          });
          continue;
        }

        // Respect manual-stop on an orphaned child thread: cancel the call and pause the task
        // instead of treating the owner's stop as a transient failure and spawning a retry.
        if (reducerState.lastInterruptedReason === "manual-stop") {
          updateRuntimeCall(sqlite, call.callId, {
            state: "cancelled",
            stopRequested: true,
            now: nowIso,
          });
          if (call.taskId && call.taskId !== "standalone") {
            getDb()
              .update(tasks)
              .set({
                paused: true,
                lockedBy: null,
                lockedUntil: null,
                stageAttemptId: null,
                updatedAt: nowIso,
              })
              .where(
                and(
                  eq(tasks.id, call.taskId),
                  or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, call.stageAttemptId)),
                ),
              )
              .run();
          }
          await threadBridge.finalizeStopForTask(call.taskId);
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.confirmedStops += 1;
          writeHandoffLog("info", LOG_PREFIX, "Paused task after manual-stop of orphaned child thread", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
          });
          continue;
        }

        // The failed turn may still be continued by bb: until that is ruled out, its agent keeps the stage.
        if (!threadDeleted && !threadProvisioningFailed && (threadError || reducerState.failures.length > 0)) {
          let mayContinue = hasQueuedRetry(childQueue, reducerState);
          if (!mayContinue && reducerState.pendingRetryRequestId && childThread) {
            mayContinue = isThreadUnsettled(childThread);
          }
          if (!mayContinue) {
            const decision = reducerState.pendingRetryRequestId
              ? "retry"
              : (
                  await readProviderRetryDecision({
                    callRpc: sdk.plugins?.callRpc,
                    threadId: bbThreadId,
                    providerId: call.providerId,
                    failedRequestId: latestRequestId(reducerState),
                    failure: reducerState.failures.at(-1) ?? null,
                    timeoutMs: deps.retryDecisionWaitMs,
                  })
                ).kind;
            if (decision === "retry" || decision === "pending") {
              const since = retryWaitSince.get(call.callId) ?? nowFn();
              retryWaitSince.set(call.callId, since);
              mayContinue = nowFn() - since < (deps.retryDecisionWaitMs ?? RETRY_DECISION_WAIT_MS);
            }
          }
          const freshAfterDecision = isCallStillReconcilable(
            call.callId,
            ["running"],
            call.taskId,
            call.stageAttemptId,
          );
          if (!freshAfterDecision) continue;
          call = freshAfterDecision;
          if (mayContinue) {
            if (holdTaskBarrier(call.taskId, call.stageAttemptId)) summary.heldBarriers += 1;
            continue;
          }
          retryWaitSince.delete(call.callId);
        }

        if (threadDeleted || threadProvisioningFailed || threadError || reducerState.failures.length > 0) {
          const latestFailure = reducerState.failures.at(-1);
          const failure: BbFailure = threadDeleted
            ? {
                op: "thread_get",
                httpStatus: 404,
                providerCode: "thread_not_found",
                message: `BB child thread "${bbThreadId}" was deleted while coordinator was offline`,
              }
            : threadProvisioningFailed
              ? {
                  op: "spawn",
                  providerCode: "environment_provisioning_failed",
                  message:
                    latestFailure?.message ??
                    `BB environment provisioning failed for child thread "${bbThreadId}" while coordinator was offline`,
                }
              : (latestFailure ?? {
                  op: "turn_completed",
                  message: `BB child thread "${bbThreadId}" ended in error while coordinator was offline`,
                });
          const { blockInfo } = mapBbFailureToRuntimeError(failure, {
            providerId: call.providerId,
            nowMs: nowFn(),
          });
          if (threadProvisioningFailed) {
            writeHandoffLog("warn", LOG_PREFIX, "Recovered orphaned runtime call with provisioning failure", {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId,
              adapterCode: blockInfo.adapterCode ?? null,
            });
          }
          updateRuntimeCall(sqlite, call.callId, {
            state: "failed",
            errorJson: JSON.stringify(failure),
            blockInfoJson: JSON.stringify(blockInfo),
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
            preserveStageAttemptId: hasCompletedCallsForAttempt(sqlite, call.stageAttemptId)
              ? call.stageAttemptId
              : null,
          });
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.settledOrphaned += 1;
          continue;
        }

        // Thread is idle without completed turn result yet -> hold barrier conservatively if unresolved
        if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
          summary.heldBarriers += 1;
        }
      }
    }

    // 4. Reconcile orphaned or stale `autoQueueCommitStatus` (`pending`/`running`) on `done` tasks.
    // A `done` task with no live local commit runner and no in-flight `commit` runtime call can be
    // stuck either from a legacy/stale `pending` flag or from a BB server restart mid-commit.
    const remainingInFlight = listInFlightCalls(sqlite);
    const activeCommitTaskIds = new Set(
      remainingInFlight
        .filter((c) => c.workflowKind === "commit")
        .map((c) => c.taskId),
    );
    const stuckCommitTasks = getDb()
      .select({
        id: tasks.id,
        autoQueueCommitStatus: tasks.autoQueueCommitStatus,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.status, "done"),
          inArray(tasks.autoQueueCommitStatus, ["pending", "running"]),
        ),
      )
      .all();

    for (const stuckTask of stuckCommitTasks) {
      if (
        getActiveStageAbortController(stuckTask.id) !== null ||
        activeCommitTaskIds.has(stuckTask.id)
      ) {
        continue;
      }
      const nowIso = new Date(nowFn()).toISOString();
      const taskCtx = threadBridge.resolveTaskThreadContext(stuckTask.id);
      if (stuckTask.autoQueueCommitStatus === "pending") {
        getDb()
          .update(tasks)
          .set({
            autoQueueCommitStatus: null,
            autoQueueCommitError: null,
            updatedAt: nowIso,
          })
          .where(eq(tasks.id, stuckTask.id))
          .run();
        writeHandoffLog(
          "warn",
          LOG_PREFIX,
          "Cleared stale pending commit status on done task without active commit runner",
          {
            taskId: stuckTask.id,
          },
        );
      } else {
        getDb()
          .update(tasks)
          .set({
            autoQueueCommitStatus: "failed",
            autoQueueCommitError:
              "Сервер BB перезапустился во время создания коммита. Проверьте состояние Git и повторите коммит или подтвердите без коммита.",
            updatedAt: nowIso,
          })
          .where(eq(tasks.id, stuckTask.id))
          .run();
        writeHandoffLog(
          "warn",
          LOG_PREFIX,
          "Marked orphaned running commit as failed after server restart",
          {
            taskId: stuckTask.id,
          },
        );
      }
      if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
      summary.settledOrphaned += 1;
    }

    // Reconcile parent threads still in `stopping` or `grilling` state (e.g. missed events or restart)
    for (const parentThreadId of threadBridge.listActiveParentThreadIds()) {
      const v = threadBridge.view(parentThreadId);
      if (v.mode === "stopping") {
        await threadBridge.finalizeStopForThread(parentThreadId);
      } else if (v.mode === "grilling") {
        await threadBridge.ensureIntake(parentThreadId).catch(() => undefined);
      }
    }

    if (summary.checked > 0) {
      writeHandoffLog("info", LOG_PREFIX, "Reconciled in-flight handoff calls", {
        ...summary,
      });
    }
    return summary;
  };

  const archiveFinishedUnserialized = (): Promise<ChildArchiverSummary> =>
    archiveFinishedHandoffChildren({
      sqlite,
      sdk,
      getParentThreadId: (taskId) => threadBridge.getParentThreadId(taskId),
      getTaskEnvironmentId: (taskId) => threadBridge.resolveTaskThreadContext(taskId)?.environmentId,
      now: nowFn,
    });

  const runTickInternal = async (serializeSubsteps: boolean): Promise<ChildArchiverSummary> => {
    if (stopped) {
      return { checked: 0, archived: 0, alreadyArchived: 0, skipped: 0, pending: 0 };
    }
    await (serializeSubsteps ? enqueueSerialized(reconcileInFlightCalls) : reconcileInFlightCalls());
    if (stopped) {
      return { checked: 0, archived: 0, alreadyArchived: 0, skipped: 0, pending: 0 };
    }
    await pollAndProcess();
    return serializeSubsteps
      ? enqueueSerialized(archiveFinishedUnserialized)
      : archiveFinishedUnserialized();
  };

  const pollOnce = (): Promise<ChildArchiverSummary> =>
    getEnv().AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED
      ? runTickInternal(true)
      : enqueueSerialized(() => runTickInternal(false));
  const reconcileNow = (): Promise<ReconcileSummary> => enqueueSerialized(reconcileInFlightCalls);

  const wake = async (reason: string): Promise<void> => {
    if (stopped) return;
    writeHandoffLog("info", LOG_PREFIX, "Waking handoff coordinator", { reason });
    // Trigger an immediate serialized poll tick without blocking callers (RPC / message.dispatch hooks)
    // for the full duration of long-running Handoff stages.
    void pollOnce().catch((err) => {
      writeHandoffLog("warn", LOG_PREFIX, "Background wake poll failed", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };

  const notifyThreadSettled = (event: { threadId: string; outcome?: string }): void => {
    if (stopped || !event.threadId) return;
    const listeners = settledListeners.get(event.threadId);
    const hasActiveObserver = Boolean(listeners && listeners.size > 0);
    const hasStopPending = Boolean(
      sqlite
        .prepare("SELECT 1 FROM aifh_runtime_calls WHERE bb_thread_id = ? AND state = 'stop_pending' LIMIT 1")
        .get(event.threadId) ??
        sqlite
          .prepare("SELECT 1 FROM aifh_thread_intake WHERE parent_thread_id = ? AND state = 'stopping' LIMIT 1")
          .get(event.threadId),
    );
    const hasOrphanedRunning = !hasActiveObserver && Boolean(
      sqlite
        .prepare("SELECT 1 FROM aifh_runtime_calls WHERE bb_thread_id = ? AND state = 'running' LIMIT 1")
        .get(event.threadId),
    );
    if (hasActiveObserver || hasStopPending || hasOrphanedRunning) {
      writeHandoffLog("debug", LOG_PREFIX, "Processed experimental_thread.settled wake", {
        threadId: event.threadId,
        outcome: event.outcome ?? null,
        activeObservers: listeners?.size ?? 0,
        hasStopPending,
        hasOrphanedRunning,
      });
    }
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(event.outcome);
        } catch {
          // Listener handles its own wakeup safety
        }
      }
    }
    if (hasStopPending || hasOrphanedRunning) {
      void wake("experimental_thread.settled");
    }
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    scheduler?.stop();
    scheduler = null;
    if (!engineShutdownController.signal.aborted) {
      engineShutdownController.abort(new Error("handoff_engine_stopped"));
    }
    // Wait briefly for in-flight observers & subagentQuery finally blocks (clearing heartbeat timers)
    // to unwind cleanly before BB closes the plugin's SQLite connection.
    await Promise.race([
      tickChain.catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    settledListeners.clear();
    setBbRuntimeAdapterDeps(null);
    setHandoffRuntimeSettingsResolver(null);
    try {
      flushAllActivityQueues();
    } catch {
      // SQLite may already be closing during plugin dispose
    }
    writeHandoffLog("info", LOG_PREFIX, "Stopped handoff coordinator engine", {
      coordinatorId: COORDINATOR_ID,
    });
  };

  const registerService =
    deps.registerBackgroundService ??
    (deps.bb?.background ? (name, svc) => deps.bb!.background.service(name, svc) : undefined);

  if (registerService) {
    registerService(HANDOFF_COORDINATOR_SERVICE_NAME, {
      async start(signal) {
        const overlapping = getEnv().AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED;
        writeHandoffLog("info", LOG_PREFIX, "Starting handoff coordinator background service", {
          pollIntervalMs: env.POLL_INTERVAL_MS,
          overlapping,
          coordinatorId: COORDINATOR_ID,
        });
        if (overlapping) {
          await reconcileNow();
          void pollOnce().catch(() => {});
        } else {
          await pollOnce();
        }
        if (!signal.aborted && !stopped) {
          scheduler = startPollScheduler(
            async () => {
              await pollOnce();
            },
            env.POLL_INTERVAL_MS,
            { awaitCallback: !overlapping },
          );
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        await stop();
      },
    });
  } else if (deps.autoStart !== false) {
    const overlapping = getEnv().AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED;
    writeHandoffLog("info", LOG_PREFIX, "Starting handoff coordinator poll scheduler", {
      pollIntervalMs: env.POLL_INTERVAL_MS,
      overlapping,
      coordinatorId: COORDINATOR_ID,
    });
    scheduler = startPollScheduler(
      async () => {
        await pollOnce();
      },
      env.POLL_INTERVAL_MS,
      { awaitCallback: !overlapping },
    );
  }

  return {
    wake,
    notifyThreadSettled,
    stop,
    reconcileNow,
    pollOnce,
    threadBridge,
    sqlite,
  };
}
