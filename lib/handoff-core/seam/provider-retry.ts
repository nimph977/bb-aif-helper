import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BbFailure, CallReducerState, ThreadEventRow } from "./call-journal.js";
import { readSdkErrorDetails } from "./child-archiver.js";

type ThreadResponse = Awaited<ReturnType<PluginBbSdk["threads"]["get"]>>;
type ThreadQueuedMessage = Awaited<ReturnType<PluginBbSdk["threads"]["queuedMessages"]["list"]>>[number];

/** How long bb may take to decide on a failed turn, and to start a retry that has left the queue. */
export const RETRY_DECISION_WAIT_MS = 60_000;
const RETRY_DECISION_CALL_MS = 5_000;

/** The plugin decides only on failed turns of these providers; for the others no decision ever comes. */
const RETRIED_PROVIDERS = new Set(["claude-code", "codex"]);
const ABSENT_CODES = new Set([
  "not_found",
  "plugin_not_found",
  "method_not_found",
  "plugin_not_installed",
]);

/**
 * - `retry` / `no_retry`: the decision on this failure;
 * - `pending`: bb is expected to decide, but has not yet, or the question got no answer;
 * - `absent`: `provider-retry` is off or not installed;
 * - `unknown`: no decision is expected.
 */
export type ProviderRetryDecision = {
  kind: "retry" | "no_retry" | "pending" | "absent" | "unknown";
  /** The question itself failed. */
  unavailable?: boolean;
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Only a decision that names the failed request counts: any other may be an old one. */
export function parseRetryDecision(raw: unknown, failedRequestId: string | null): "retry" | "no_retry" | null {
  if (!raw || typeof raw !== "object" || !failedRequestId) return null;
  const record = raw as Record<string, unknown>;
  const nested =
    record.decision && typeof record.decision === "object" ? (record.decision as Record<string, unknown>) : null;
  const decision = nested ?? record;
  const requestId = [record, decision]
    .flatMap((source) => [text(source.requestId), text(source.turnRequestId), text(source.retryOfTurnRequestId)])
    .find((id) => id !== null);
  if (requestId !== failedRequestId) return null;
  if (decision.willRetry === true || decision.kind === "retry") return "retry";
  if (decision.willRetry === false || decision.kind === "decline") return "no_retry";
  return null;
}

export async function readProviderRetryDecision(input: {
  callRpc: PluginBbSdk["plugins"]["callRpc"] | undefined;
  threadId: string;
  providerId: string;
  failedRequestId: string | null;
  failure: BbFailure | null;
  timeoutMs?: number;
}): Promise<ProviderRetryDecision> {
  if (!input.callRpc) return { kind: "absent" };
  // An interrupted turn is not a failed one: `provider-retry` never hears of it.
  const interrupted =
    input.failure?.op === "thread_interrupted" || input.failure?.turnStatus === "interrupted";
  const expected = RETRIED_PROVIDERS.has(input.providerId) && !interrupted;
  const limitMs = Math.min(input.timeoutMs ?? RETRY_DECISION_CALL_MS, RETRY_DECISION_CALL_MS);
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A call that never answers must not stop the clock of the wait, nor a stop of the cycle.
    const raw = await Promise.race([
      input.callRpc({
        pluginId: "provider-retry",
        method: "decision.get",
        input: { threadId: input.threadId },
        outputSchema: z.unknown(),
        signal: abort.signal,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("provider-retry did not answer in time"));
          abort.abort();
        }, limitMs);
      }),
    ]);
    return { kind: parseRetryDecision(raw, input.failedRequestId) ?? (expected ? "pending" : "unknown") };
  } catch (err) {
    const { httpStatus, code, message } = readSdkErrorDetails(err);
    if (httpStatus === 404 || (code && ABSENT_CODES.has(code.toLowerCase()))) return { kind: "absent" };
    // Switched off for good, unlike a plugin that is still starting together with bb.
    if (code === "plugin_not_running" && message.includes("disabled")) return { kind: "absent" };
    return { kind: expected ? "pending" : "unknown", unavailable: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The thread has just failed and bb has not decided on a retry yet. `threads.stop` does nothing to a failed thread,
 * so a retry queued after it would wake the agent: a stop is not confirmed until the decision is known.
 */
export async function isRetryUndecided(input: {
  sdk: {
    plugins?: Partial<Pick<PluginBbSdk["plugins"], "callRpc">>;
    threads: Pick<PluginBbSdk["threads"], "get"> & { events: Pick<PluginBbSdk["threads"]["events"], "list"> };
  };
  threadId: string;
  providerId: string;
  nowMs: number;
  timeoutMs?: number;
}): Promise<boolean> {
  const { sdk, threadId } = input;
  if (!sdk.plugins?.callRpc || !RETRIED_PROVIDERS.has(input.providerId)) return false;
  try {
    if ((await sdk.threads.get({ threadId })).status !== "error") return false;
    const latest = async (types: [ThreadEventRow["type"], ...ThreadEventRow["type"][]]) =>
      (await sdk.threads.events.list({ threadId, types, order: "desc", limit: "1" }))[0];
    const [request, failure] = await Promise.all([
      latest(["client/turn/requested"]),
      latest(["turn/completed", "client/turn/rejected", "system/error"]),
    ]);
    if (request?.type !== "client/turn/requested" || !failure) return false;
    if (input.nowMs - failure.createdAt >= RETRY_DECISION_WAIT_MS) return false;
    const decision = await readProviderRetryDecision({
      callRpc: sdk.plugins.callRpc,
      threadId,
      providerId: input.providerId,
      failedRequestId: request.data.requestId,
      failure: null,
      timeoutMs: input.timeoutMs,
    });
    return decision.kind === "pending";
  } catch {
    return false;
  }
}

/** The newest request of the call: the one whose failure is being looked at. */
export function latestRequestId(state: CallReducerState): string | null {
  return Object.keys(state.requestGraph).pop() ?? state.rootRequestId;
}

/** A retry of this call waits in the queue of its thread. */
export function hasQueuedRetry(rows: readonly ThreadQueuedMessage[], state: CallReducerState): boolean {
  return rows.some(
    (row) =>
      row.state !== "failed_exhausted" &&
      row.waitingOn?.kind !== "superseded" &&
      row.payload.kind === "retry" &&
      (row.payload.retryOfTurnRequestId in state.requestGraph ||
        row.payload.retryOfTurnRequestId === state.rootRequestId),
  );
}

/** The thread has not come to rest, whatever it is waiting for. */
export function isThreadUnsettled(thread: ThreadResponse): boolean {
  const settled = (status: string) => status === "idle" || status === "error";
  return !settled(thread.status) || !settled(thread.runtime.displayStatus);
}

// --- Time limit of a stage: the hours until a provider limit resets are not the agent's work. ---

interface StageRetryWait {
  /** The running calls of the stage, and whether each of them waits for its retry. */
  calls: Map<string, boolean>;
  /** Set while every running call waits: an agent that still works keeps the clock going. */
  sinceMs: number | null;
  totalMs: number;
}
const waitsByTask = new Map<string, StageRetryWait>();

/** `waiting`: `null` when the call has ended. */
export function setStageRetryWaiting(taskId: string, callId: string, waiting: boolean | null, nowMs: number): void {
  let wait = waitsByTask.get(taskId);
  if (!wait) {
    if (waiting === null) return;
    wait = { calls: new Map(), sinceMs: null, totalMs: 0 };
    waitsByTask.set(taskId, wait);
  }
  if (waiting === null) wait.calls.delete(callId);
  else wait.calls.set(callId, waiting);
  const allWait = wait.calls.size > 0 && [...wait.calls.values()].every(Boolean);
  if (allWait) {
    wait.sinceMs ??= nowMs;
  } else if (wait.sinceMs !== null) {
    wait.totalMs += Math.max(0, nowMs - wait.sinceMs);
    wait.sinceMs = null;
  }
}

/** How long the running stage has only waited for queued retries so far. */
export function getStageRetryWaitMs(taskId: string, nowMs: number): number {
  const wait = waitsByTask.get(taskId);
  if (!wait) return 0;
  return wait.totalMs + (wait.sinceMs === null ? 0 : Math.max(0, nowMs - wait.sinceMs));
}

/** `withTimeout` for a stage: time spent waiting for queued retries does not count. */
export async function withStageTimeout<T>(
  taskId: string,
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  waitsByTask.delete(taskId);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let grantedMs = 0;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        const arm = (ms: number): void => {
          timer = setTimeout(() => {
            const waitedMs = getStageRetryWaitMs(taskId, Date.now());
            const extraMs = waitedMs - grantedMs;
            if (extraMs <= 0) {
              reject(new Error(message));
              return;
            }
            grantedMs = waitedMs;
            arm(extraMs);
          }, ms);
          timer.unref?.();
        };
        arm(timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    waitsByTask.delete(taskId);
  }
}
