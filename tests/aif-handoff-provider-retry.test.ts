import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { stopOk, threadRuntime } from "./fixtures.ts";
import { createProject, findTaskById } from "../lib/handoff-core/data/index.ts";
import { RuntimeExecutionError } from "../lib/handoff-core/runtime/errors.ts";
import { RuntimeTransport, UsageSource } from "../lib/handoff-core/runtime/types.ts";
import { createBbRuntimeAdapter, type BbRuntimeSdk } from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import { initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import { createRuntimeCall, getRuntimeCallById, type ThreadEventRow } from "../lib/handoff-core/seam/call-journal.ts";
import type { ChildArchiverSdk } from "../lib/handoff-core/seam/child-archiver.ts";
import { startHandoffCore } from "../lib/handoff-core/seam/engine.ts";
import { configureHandoffEnv, resetHandoffEnv } from "../lib/handoff-core/seam/env-source.ts";
import {
  getStageRetryWaitMs,
  parseRetryDecision,
  setStageRetryWaiting,
  withStageTimeout,
} from "../lib/handoff-core/seam/provider-retry.ts";
import type { ThreadBridgeSdk } from "../lib/handoff-core/seam/thread-bridge.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";

const CHILD = "thr_child";
const MINUTE = 60_000;
type Status = "idle" | "active" | "starting" | "error";
type QueueRow = ReturnType<typeof makeQueueEntry>;

function ev(seq: number, type: string, turnId: string | null, data: Record<string, unknown>, at = 10_000 + seq): ThreadEventRow {
  return {
    id: `ev_${seq}`, threadId: CHILD, seq, createdAt: at, type, data: { providerThreadId: "prov", ...data },
    scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
  } as unknown as ThreadEventRow;
}

function requested(seq: number, requestId: string, input: { marker?: string; retryOf?: string }, at?: number): ThreadEventRow {
  return ev(seq, "client/turn/requested", null, {
    requestId, direction: "outbound", source: "tell", initiator: "system", senderThreadId: null,
    ...(input.retryOf ? { retryOfRequestId: input.retryOf, retryAttempt: 2 } : {}),
    input: [{ type: "text", text: input.marker ? `Plan\n[aifh-call:${input.marker}]` : "Please continue.", mentions: [] }],
    execution: { model: "claude-opus-5-5", permissionMode: "full", reasoningLevel: "medium", serviceTier: "default", source: "client/turn/requested" },
  }, at);
}

const started = (seq: number, requestId: string, turnId: string): ThreadEventRow[] => [
  ev(seq, "turn/started", turnId, {}),
  ev(seq + 1, "turn/input/accepted", turnId, { clientRequestId: requestId }),
];

/** The events of the real failure: no `willRetry`, the reset time is only in the text and the rate limits. */
const limited = (seq: number, turnId: string, at?: number): ThreadEventRow[] => [
  ev(seq, "provider/error", turnId, {
    message: "Provider error", detail: "You've hit your 5-hour limit",
    errorInfo: { category: "rate-limit", providerCode: "rate_limit_event", httpStatusCode: 429 },
  }, at),
  ev(seq + 1, "turn/completed", turnId, { status: "failed" }, at),
];

const finished = (seq: number, turnId: string, text: string): ThreadEventRow[] => [
  ev(seq, "item/completed", turnId, { item: { type: "agentMessage", id: `m_${seq}`, text } }),
  ev(seq + 1, "turn/completed", turnId, { status: "completed" }),
];

const firstTurn = (marker: string, at?: number): ThreadEventRow[] => [
  requested(1, "req_A", { marker }, at), ...started(2, "req_A", "turn_1"), ...limited(4, "turn_1", at),
];

const retryRow = (of: string): QueueRow =>
  makeQueueEntry({ id: `q_${of}`, threadId: CHILD, state: "waiting", payload: { kind: "retry", attempt: 1, reason: "Rate limited", retryOfTurnRequestId: of } });

/** The answer of `decision.get` in bb 0.52. */
const decision = (requestId: string, kind: "retry" | "decline") => ({
  requestId, observedAt: 1, availability: { kind: "not-routed" },
  decision: kind === "retry" ? { kind, reason: "Rate limited", sendAt: 2 } : { kind, reason: "beyond-maximum-wait" },
});

type EventArgs = { afterSeq?: string; limit?: string; order?: string; types?: string[] };

function events(all: readonly ThreadEventRow[], args: EventArgs): ThreadEventRow[] {
  const rows = all.filter((e) => e.seq > Number(args.afterSeq ?? 0) && (!args.types || args.types.includes(e.type)));
  if (args.order === "desc") rows.reverse();
  return rows.slice(0, Number(args.limit ?? 100));
}

function setup(t: test.TestContext) {
  const sqlite = new Database(":memory:");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-retry-"));
  configureHandoffEnv({});
  initHandoffCoreDb(sqlite, "ef2170dc22ed2b1714ea92132094e80b81b8d0a4");
  t.after(() => {
    unbindDb();
    sqlite.close();
    setHandoffLogSink(null);
    resetHandoffEnv();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { sqlite, root };
}

/** `decision.get` that never answers. */
const HANG = "hang";

type Step = { events?: ThreadEventRow[]; status: Status; queue?: QueueRow[]; decision?: unknown };

/** One planner call. Every look at the events moves the thread to its next step and the clock by `stepMs`. */
async function runStage(
  t: test.TestContext,
  steps: (marker: string) => Step[],
  opts: { stepMs?: number; providerId?: string; abortAt?: number; cancelAt?: number; retryWaitMs?: number } = {},
) {
  const { sqlite, root } = setup(t);
  const providerId = opts.providerId ?? "claude-code";
  const abort = new AbortController();
  const deleted: string[] = [];
  let nowMs = 20_000;
  let polls = 0;
  let spawns = 0;
  let stops = 0;
  let script: Step[] = [];
  const step = (): Step => script[Math.min(polls, script.length) - 1] ?? { status: "active" };
  const status = (): Status => (stops > 0 ? "idle" : step().status);
  const thread = () =>
    makeThreadResponse({ id: CHILD, projectId: "p", parentThreadId: "thr_parent", environmentId: "env_1", providerId, status: status(), runtime: threadRuntime(status()) });
  const sdk = {
    providers: {
      list: async () => [{
        id: providerId, pluginId: providerId, displayName: providerId, available: true, completedTurnDisplay: "collapse", logoUrl: null,
        composerActions: [{ kind: "skills", trigger: "/" }], maintenance: { health: false, installation: false, usage: false },
        capabilities: { modelCatalogScope: "workspace", permissionModes: ["accept-edits", "auto", "full"], supportsServiceTier: false },
      }],
      models: async () => ({
        modelLoadError: null, permissionCeiling: "full", providers: [], selectedOnlyModels: [],
        models: [{
          id: "claude-opus-5-5", model: "claude-opus-5-5", displayName: "Opus", description: "", isDefault: true, defaultReasoningEffort: "medium",
          reasoningDiscovery: "unknown", supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "medium" }],
        }],
      }),
    },
    projects: { commands: async () => ({ commands: [] }) },
    plugins: {
      callRpc: async () => {
        const answer = step().decision ?? null;
        if (answer instanceof Error) throw answer;
        return answer === HANG ? new Promise(() => undefined) : answer;
      },
    },
    threads: {
      spawn: async (args: { input: Array<{ text?: string }> }) => {
        spawns += 1;
        const marker = /\[aifh-call:([^\]]+)\]/.exec(args.input.map((part) => part.text ?? "").join("\n"))![1]!;
        script = steps(marker);
        return thread();
      },
      send: async () => { throw new Error("unexpected send"); },
      get: async () => thread(),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => { stops += 1; return stopOk(); },
      events: {
        list: async (args: EventArgs) => {
          polls += 1;
          nowMs += opts.stepMs ?? 5_000;
          if (polls === opts.cancelAt) sqlite.prepare("UPDATE aifh_runtime_calls SET state = 'cancelled', stop_requested = 1").run();
          if (polls === opts.abortAt) abort.abort(new Error("owner_stop"));
          return events(script.slice(0, polls).flatMap((s) => s.events ?? []), args);
        },
      },
      queuedMessages: {
        list: async () => (step().queue ?? []).filter((row) => !deleted.includes(row.id)),
        delete: async ({ queuedMessageId }: { queuedMessageId: string }) => { deleted.push(queuedMessageId); },
      },
    },
  } as unknown as BbRuntimeSdk;
  const adapter = createBbRuntimeAdapter({
    sdk, sqlite, pollIntervalMs: 1, now: () => nowMs, retryDecisionWaitMs: opts.retryWaitMs,
    resolveTaskThreadContext: () => ({ projectId: "p", parentThreadId: "thr_parent", environmentId: "env_1", hostId: "h", rootPath: root }),
    resolveStageSelection: () => ({ providerId, model: "claude-opus-5-5" }),
  });
  const activity: string[] = [];
  const outcome = await adapter
    .run({
      runtimeId: providerId, providerId, transport: RuntimeTransport.SDK, projectRoot: root, workflowKind: "planner", prompt: "Plan",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_retry" },
      execution: { abortController: abort, onEvent: (event) => { activity.push(event.message ?? ""); } },
    })
    .then((result) => ({ text: result.outputText, error: null }), (error: RuntimeExecutionError) => ({ text: null, error }));
  if (outcome.error && spawns === 0) throw outcome.error;
  const call = sqlite.prepare("SELECT state FROM aifh_runtime_calls").get() as { state: string };
  return { ...outcome, state: call.state, polls, spawns, stops, deleted, activity, waitedMs: getStageRetryWaitMs("task_retry", nowMs) };
}

const retried = (): Step[] => [
  { status: "starting", events: [requested(10, "req_B", { retryOf: "req_A" })], decision: decision("req_A", "retry") },
  { status: "starting", decision: decision("req_A", "retry") },
  { status: "active", events: started(11, "req_B", "turn_2"), decision: decision("req_A", "retry") },
  { status: "idle", events: finished(13, "turn_2", "The plan") },
];
const disabled = Object.assign(new Error('HTTP 503: plugin "provider-retry" is not running (status: disabled)'), { status: 503, code: "plugin_not_running" });

test("Provider retry: the real answer of decision.get is understood, and only for the failed request", () => {
  assert.equal(parseRetryDecision(decision("req_A", "retry"), "req_A"), "retry");
  assert.equal(parseRetryDecision(decision("req_A", "decline"), "req_A"), "no_retry");
  assert.equal(parseRetryDecision(decision("req_A", "retry"), "req_B"), null);
  assert.equal(parseRetryDecision(null, "req_A"), null);
  assert.equal(parseRetryDecision(decision("req_A", "decline"), null), null, "the failed request is not known");
  assert.equal(parseRetryDecision({ decision: { kind: "decline" } }, "req_A"), null, "the decision names no request");
});

test("Provider retry: the stage waits for the queued retry and takes its result, also between the queue and the turn", async (t) => {
  for (const stepMs of [500, 5_000, 10 * MINUTE]) {
    await t.test(`${stepMs} ms between looks`, async (t) => {
      const queued: Step = { status: "error", queue: [retryRow("req_A")], decision: decision("req_A", "retry") };
      const res = await runStage(t, (marker) => [{ ...queued, events: firstTurn(marker) }, queued, queued, ...retried()], { stepMs });
      assert.equal(res.error, null);
      assert.equal(res.text, "The plan");
      assert.equal(res.state, "completed");
      assert.equal(res.spawns, 1);
      assert.equal(res.stops, 0);
      assert.ok(res.activity.includes("BB child thread waits for a retry of its failed turn"));
      assert.ok(res.waitedMs >= stepMs * 2, "the wait is reported to the time limit of the stage");
    });
  }
});

test("Provider retry: a decision or a queue row that comes late is waited for", async (t) => {
  const quiet: Step = { status: "error" };
  const res = await runStage(t, (marker) => [
    { ...quiet, events: firstTurn(marker) }, quiet, quiet,
    { status: "error", decision: new Error("socket closed") },
    { status: "error", decision: decision("req_A", "retry") },
    ...retried(),
  ]);
  assert.equal(res.text, "The plan");
});

test("Provider retry: without a retry the stage fails as before", async (t) => {
  const cases: Array<[string, Step, { providerId?: string }, "at once" | "in a minute"]> = [
    ["declined", { status: "error", decision: decision("req_A", "decline") }, {}, "at once"],
    ["switched off", { status: "error", decision: disabled }, {}, "at once"],
    ["not installed", { status: "error", decision: Object.assign(new Error("no"), { status: 404 }) }, {}, "at once"],
    ["a provider it does not serve", { status: "error" }, { providerId: "devin" }, "at once"],
    ["no decision", { status: "error" }, {}, "in a minute"],
    ["no answer", { status: "error", decision: new Error("socket closed") }, {}, "in a minute"],
    ["the queued retry was cancelled", { status: "error", decision: decision("req_A", "retry") }, {}, "in a minute"],
  ];
  for (const [name, step, opts, when] of cases) {
    await t.test(name, async (t) => {
      const res = await runStage(t, (marker) => [{ ...step, events: firstTurn(marker) }, step], opts);
      assert.equal(res.error?.category, "rate_limit");
      assert.equal(res.state, "failed");
      // Two looks at the events per pass, five seconds each.
      if (when === "at once") assert.ok(res.polls <= 4, String(res.polls));
      else assert.ok(res.polls >= 12 && res.polls <= 18, String(res.polls));
    });
  }
});

test("Provider retry: a sent retry that never starts does not hold the stage for ever", async (t) => {
  const lost: Step = { status: "error", decision: decision("req_A", "retry") };
  const res = await runStage(t, (marker) => [
    { ...lost, events: firstTurn(marker) }, { ...lost, events: [requested(10, "req_B", { retryOf: "req_A" })] }, lost,
  ]);
  assert.equal(res.error?.category, "rate_limit");
  assert.ok(res.polls >= 12 && res.polls <= 20, String(res.polls));
});

test("Provider retry: a failed retry is judged by its own decision", async (t) => {
  const failedAgain: Step[] = [
    ...retried().slice(0, 3),
    { status: "error", events: limited(13, "turn_2"), decision: decision("req_A", "retry") },
    { status: "error", decision: decision("req_A", "retry") },
  ];
  await t.test("declined", async (t) => {
    const res = await runStage(t, (marker) => [
      { status: "error", events: firstTurn(marker), queue: [retryRow("req_A")] }, ...failedAgain,
      { status: "error", decision: decision("req_B", "decline") },
    ]);
    assert.equal(res.error?.category, "rate_limit");
    assert.ok(res.polls <= 12, String(res.polls));
  });
  await t.test("retried again", async (t) => {
    const res = await runStage(t, (marker) => [
      { status: "error", events: firstTurn(marker), queue: [retryRow("req_A")] }, ...failedAgain,
      { status: "error", queue: [retryRow("req_B")], decision: decision("req_B", "retry") },
      { status: "starting", events: [requested(20, "req_C", { retryOf: "req_B" })] },
      { status: "active", events: started(21, "req_C", "turn_3") },
      { status: "idle", events: finished(23, "turn_3", "The plan") },
    ]);
    assert.equal(res.text, "The plan");
    assert.equal(res.spawns, 1);
  });
});

test("Provider retry: a stop ends the wait and takes the retry out of the queue", async (t) => {
  const queued: Step = { status: "error", queue: [retryRow("req_A")], decision: decision("req_A", "retry") };
  const res = await runStage(t, (marker) => [{ ...queued, events: firstTurn(marker) }, queued], { abortAt: 4 });
  assert.equal(res.state, "cancelled");
  assert.deepEqual(res.deleted, ["q_req_A"]);
  assert.equal(res.stops, 1);
});

test("Provider retry: a stop that only the journal knows ends the wait for a decision", async (t) => {
  const res = await runStage(t, (marker) => [{ status: "error", events: firstTurn(marker) }, { status: "error" }], { cancelAt: 4 });
  // Not confirmed while bb may still queue a retry: the engine goes on with it.
  assert.equal(res.error?.adapterCode, "bb_stop_pending");
  assert.equal(res.state, "stop_pending");
  assert.equal(res.stops, 1);
  assert.ok(res.polls <= 10, String(res.polls));
});

test("Provider retry: a decision that names no request does not end the stage", async (t) => {
  const unnamed: Step = { status: "error", decision: { decision: { kind: "decline" } } };
  const res = await runStage(t, (marker) => [{ ...unnamed, events: firstTurn(marker) }, unnamed, unnamed, ...retried()]);
  assert.equal(res.text, "The plan");
});

test("Provider retry: a decision.get that never answers holds neither the stage nor a stop", async (t) => {
  const hung: Step = { status: "error", decision: HANG };
  await t.test("stage", async (t) => {
    const res = await runStage(t, (marker) => [{ ...hung, events: firstTurn(marker) }, hung], { stepMs: 5, retryWaitMs: 40 });
    assert.equal(res.error?.category, "rate_limit");
    assert.equal(res.state, "failed");
  });
  await t.test("stop", async (t) => {
    const res = await runStage(t, (marker) => [{ ...hung, events: firstTurn(marker) }, hung], { stepMs: 500, retryWaitMs: 40, abortAt: 2 });
    assert.equal(res.state, "stop_pending");
    assert.equal(res.stops, 1);
  });
});

test("Provider retry: a retry queued after the stop does not wake the agent", async (t) => {
  for (const outcome of ["retried", "declined", "never decided"] as const) {
    await t.test(outcome, async (t) => {
      const { sqlite, root } = setup(t);
      const project = createProject({ name: "Stop", rootPath: root })!;
      const failedAt = Date.parse("2026-12-10T02:00:00.000Z");
      const iso = new Date(failedAt).toISOString();
      sqlite.prepare(
        `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, stage_attempt_id, created_at, updated_at)
         VALUES ('task_s', ?, 'Stop', 'planning', 'ai', 1, 'attempt_s', ?, ?)`,
      ).run(project.id, iso, iso);
      const call = createRuntimeCall(sqlite, {
        taskId: "task_s", stageAttemptId: "attempt_s", workflowKind: "planner", logicalSlot: "planner", iteration: 1, bbThreadId: CHILD,
        environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", marker: "m", rootRequestId: "req_A", turnId: "turn_1",
        cursorSeq: 5, state: "stop_pending", now: iso,
      });
      let nowMs = failedAt + 1_000;
      let answer: unknown = null;
      let queue: QueueRow[] = [];
      const sdk = {
        providers: { list: async () => [], models: async () => ({ models: [], selectedOnlyModels: [] }) },
        projects: { commands: async () => ({ commands: [] }) },
        plugins: { callRpc: async () => answer },
        threads: {
          spawn: async () => { throw new Error("unexpected spawn"); },
          send: async () => { throw new Error("unexpected send"); },
          // As in bb: a stop leaves a failed thread failed.
          get: async () => makeThreadResponse({ id: CHILD, projectId: "p", environmentId: "env_1", status: "error", runtime: threadRuntime("error") }),
          stop: async () => stopOk("error"),
          archive: async () => ({ archivedCount: 0, threadIds: [] }),
          list: async () => [],
          output: async () => ({ output: null }),
          events: { list: async (args: EventArgs) => events(firstTurn("m", failedAt), args) },
          queuedMessages: { list: async () => queue, delete: async ({ queuedMessageId }: { queuedMessageId: string }) => { queue = queue.filter((row) => row.id !== queuedMessageId); } },
        },
      } as unknown as BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk;
      const engine = startHandoffCore({ sqlite, sdk, autoStart: false, pollIntervalMs: MINUTE, now: () => nowMs });
      t.after(() => engine.stop());
      const state = () => getRuntimeCallById(sqlite, call.callId)!.state;
      await engine.reconcileNow();
      assert.equal(state(), "stop_pending", "bb may still queue a retry");
      if (outcome === "never decided") {
        nowMs += MINUTE;
      } else {
        if (outcome === "retried") queue = [retryRow("req_A")];
        answer = decision("req_A", outcome === "retried" ? "retry" : "decline");
      }
      await engine.reconcileNow();
      assert.equal(state(), "cancelled");
      assert.deepEqual(queue, []);
    });
  }
});

test("Provider retry: after a restart the lock of a waiting task never runs out", async (t) => {
  const { sqlite, root } = setup(t);
  const project = createProject({ name: "Lock", rootPath: root })!;
  const failedAt = Date.now() - 3 * 60 * MINUTE;
  const iso = new Date(failedAt).toISOString();
  // bb itself was down for longer than the lock lasts: the lock and the heartbeat are both dead.
  sqlite.prepare(
    `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, stage_started_at, last_heartbeat_at, created_at, updated_at)
     VALUES ('task_l', ?, 'Lock', 'planning', 'ai', 0, 'old', ?, 'attempt_l', ?, ?, ?, ?)`,
  ).run(project.id, iso, iso, iso, iso, iso);
  const call = createRuntimeCall(sqlite, {
    taskId: "task_l", stageAttemptId: "attempt_l", workflowKind: "planner", logicalSlot: "planner", iteration: 1, bbThreadId: CHILD,
    environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", marker: "m", rootRequestId: "req_A", turnId: "turn_1",
    cursorSeq: 5, state: "running", now: iso,
  });
  let ahead = 0;
  let spawns = 0;
  const sdk = {
    providers: { list: async () => [], models: async () => ({ models: [], selectedOnlyModels: [] }) },
    projects: { commands: async () => ({ commands: [] }) },
    plugins: { callRpc: async () => decision("req_A", "retry") },
    threads: {
      spawn: async () => { spawns += 1; throw new Error("unexpected spawn"); },
      send: async () => { throw new Error("unexpected send"); },
      get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "p", environmentId: "env_1", status: "error", runtime: threadRuntime("error") }),
      stop: async () => { throw new Error("unexpected stop"); },
      archive: async () => ({ archivedCount: 0, threadIds: [] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async (args: EventArgs) => events(firstTurn("m", failedAt), args) },
      queuedMessages: { list: async () => [retryRow("req_A")] },
    },
  } as unknown as BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk;
  const engine = startHandoffCore({ sqlite, sdk, autoStart: false, pollIntervalMs: MINUTE, now: () => Date.now() + ahead });
  t.after(() => engine.stop());
  for (let hour = 0; hour < 4; hour += 1) {
    ahead = hour * 60 * MINUTE;
    // The whole tick, with the coordinator that looks for unlocked and stale tasks.
    await engine.pollOnce();
    const task = findTaskById("task_l")!;
    assert.equal(spawns, 0);
    assert.equal(task.status, "planning");
    assert.equal(getRuntimeCallById(sqlite, call.callId)!.state, "running");
    assert.ok(Date.parse(task.lockedUntil!) >= Date.now() + ahead + 64 * MINUTE, "each look renews the lock");
  }
});

test("Provider retry: only the time when every running call waits is taken out of the limit", () => {
  const id = "task_parallel";
  setStageRetryWaiting(id, "review", false, 0);
  setStageRetryWaiting(id, "security", false, 0);
  setStageRetryWaiting(id, "review", true, 100);
  assert.equal(getStageRetryWaitMs(id, 1_000), 0, "security still works");
  setStageRetryWaiting(id, "security", null, 1_000);
  assert.equal(getStageRetryWaitMs(id, 1_500), 500, "only the waiting call is left");
  setStageRetryWaiting(id, "review", false, 2_000);
  assert.equal(getStageRetryWaitMs(id, 9_000), 1_000);
});

test("Provider retry: the time limit of a stage does not count the wait, but still ends the stage", async () => {
  const hang = new Promise<never>(() => undefined);
  const keepAlive = setInterval(() => undefined, 1_000);
  const limit = async (waits: () => void) => {
    const startedAt = Date.now();
    const stage = withStageTimeout("task_limit", hang, 100, "timed out");
    waits();
    await assert.rejects(stage, /timed out/);
    assert.equal(getStageRetryWaitMs("task_limit", Date.now()), 0, "the next stage starts from zero");
    return Date.now() - startedAt;
  };
  try {
    assert.ok((await limit(() => undefined)) >= 95);
    // Two parallel calls wait at the same time: the time is counted once.
    const tookMs = await limit(() => {
      setStageRetryWaiting("task_limit", "a", true, Date.now());
      setStageRetryWaiting("task_limit", "b", true, Date.now());
      setTimeout(() => setStageRetryWaiting("task_limit", "a", null, Date.now()), 200);
      setTimeout(() => setStageRetryWaiting("task_limit", "b", null, Date.now()), 300);
    });
    assert.ok(tookMs >= 390, String(tookMs));
    // One waits, the other works: the clock goes on.
    const mixedMs = await limit(() => {
      setStageRetryWaiting("task_limit", "a", true, Date.now());
      setStageRetryWaiting("task_limit", "b", false, Date.now());
      setTimeout(() => setStageRetryWaiting("task_limit", "a", null, Date.now()), 300);
    });
    assert.ok(mixedMs < 200, String(mixedMs));
  } finally {
    clearInterval(keepAlive);
  }
});

test("Provider retry: after a restart of the plugin the same agent keeps the stage", async (t) => {
  const failedAt = Date.parse("2026-12-10T02:00:00.000Z");
  const hours = (n: number) => failedAt + n * 60 * MINUTE;
  const second = [...firstTurn("m", failedAt), requested(10, "req_B", { retryOf: "req_A" }, hours(3)), ...started(11, "req_B", "turn_2")];
  const secondFailed = [...second, ...limited(13, "turn_2", hours(3))];
  const cases: Array<{
    name: string; events: ThreadEventRow[]; status: Status; queue?: QueueRow[]; decision?: unknown; nowMs: number;
    expect: "waits" | "waits a minute" | "failed" | "completed" | "timed out";
  }> = [
    { name: "queued longer than the limit of a stage", events: firstTurn("m", failedAt), status: "error", queue: [retryRow("req_A")], nowMs: hours(2), expect: "waits" },
    { name: "a retry of the retry is queued", events: secondFailed, status: "error", queue: [retryRow("req_B")], decision: decision("req_B", "retry"), nowMs: hours(4), expect: "waits" },
    { name: "sent, not started", events: second.slice(0, -2), status: "starting", nowMs: hours(3) + 1_000, expect: "waits" },
    { name: "sent, the thread shows the old error", events: second.slice(0, -2), status: "error", nowMs: hours(3) + 1_000, expect: "waits a minute" },
    { name: "running after a long wait", events: second, status: "active", nowMs: hours(3) + 30 * MINUTE, expect: "waits" },
    { name: "running over the limit without the wait", events: second, status: "active", nowMs: hours(3) + 61 * MINUTE, expect: "timed out" },
    { name: "finished meanwhile", events: [...second, ...finished(13, "turn_2", "The plan")], status: "idle", nowMs: hours(4), expect: "completed" },
    { name: "not decided", events: firstTurn("m", failedAt), status: "error", nowMs: failedAt + 1_000, expect: "waits a minute" },
    { name: "queued retry gone", events: firstTurn("m", failedAt), status: "error", decision: decision("req_A", "retry"), nowMs: hours(1), expect: "waits a minute" },
    { name: "declined", events: firstTurn("m", failedAt), status: "error", decision: decision("req_A", "decline"), nowMs: hours(1), expect: "failed" },
    { name: "switched off", events: firstTurn("m", failedAt), status: "error", decision: disabled, nowMs: hours(1), expect: "failed" },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const { sqlite, root } = setup(t);
      const project = createProject({ name: "Retry", rootPath: root })!;
      const iso = new Date(failedAt).toISOString();
      sqlite.prepare(
        `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
         VALUES ('task_r', ?, 'Retry', 'planning', 'ai', 0, 'old', ?, 'attempt_r', ?, ?)`,
      ).run(project.id, new Date(scenario.nowMs + MINUTE).toISOString(), iso, iso);
      const call = createRuntimeCall(sqlite, {
        taskId: "task_r", stageAttemptId: "attempt_r", workflowKind: "planner", logicalSlot: "planner", iteration: 1, bbThreadId: CHILD,
        environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", marker: "m", rootRequestId: "req_A", turnId: "turn_1",
        // The journal had read everything: the state is known only from the history.
        cursorSeq: scenario.events.at(-1)!.seq, state: "running", now: iso,
      });
      let nowMs = scenario.nowMs;
      let stops = 0;
      const sdk = {
        providers: { list: async () => [], models: async () => ({ models: [], selectedOnlyModels: [] }) },
        projects: { commands: async () => ({ commands: [] }) },
        plugins: { callRpc: async () => { if (scenario.decision instanceof Error) throw scenario.decision; return scenario.decision ?? null; } },
        threads: {
          spawn: async () => { throw new Error("unexpected spawn"); },
          send: async () => { throw new Error("unexpected send"); },
          get: async () => {
            const status = stops > 0 ? "idle" : scenario.status;
            return makeThreadResponse({ id: CHILD, projectId: "p", parentThreadId: "thr_parent", environmentId: "env_1", status, runtime: threadRuntime(status) });
          },
          stop: async () => { stops += 1; return stopOk(); },
          archive: async () => ({ archivedCount: 0, threadIds: [] }),
          list: async () => [],
          output: async () => ({ output: null }),
          events: { list: async (args: EventArgs) => events(scenario.events, args) },
          queuedMessages: { list: async () => scenario.queue ?? [] },
        },
      } as unknown as BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk;
      const engine = startHandoffCore({ sqlite, sdk, autoStart: false, pollIntervalMs: MINUTE, now: () => nowMs });
      t.after(() => engine.stop());
      const state = () => getRuntimeCallById(sqlite, call.callId)!.state;

      await engine.reconcileNow();
      if (scenario.expect === "waits" || scenario.expect === "waits a minute") {
        assert.equal(state(), "running");
        assert.ok(findTaskById("task_r")!.lockedBy, "nobody else can start the stage");
        nowMs += 30_000;
        await engine.reconcileNow();
        assert.equal(state(), "running");
        nowMs += 31_000;
        await engine.reconcileNow();
        assert.equal(state(), scenario.expect === "waits" ? "running" : "failed");
        assert.equal(stops, 0);
        if (scenario.expect === "waits a minute") assert.equal(findTaskById("task_r")!.lockedBy, null);
        return;
      }
      assert.equal(state(), scenario.expect === "completed" ? "completed" : "failed");
      assert.equal(stops, scenario.expect === "timed out" ? 1 : 0);
      assert.equal(findTaskById("task_r")!.lockedBy, null);
    });
  }
});
