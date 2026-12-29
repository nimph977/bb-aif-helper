import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { stopOk, threadRuntime } from "./fixtures.ts";
import { executeSubagentQuery } from "../lib/handoff-core/agent/subagentQuery.ts";
import { createProject, findTaskById, setTaskFields } from "../lib/handoff-core/data/index.ts";
import { applyTaskAction } from "../lib/handoff-core/data/taskTransitions.ts";
import type { RuntimeExecutionError } from "../lib/handoff-core/runtime/errors.ts";
import { RuntimeTransport, UsageSource } from "../lib/handoff-core/runtime/types.ts";
import { createBbRuntimeAdapter, type BbRuntimeSdk } from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import { createRuntimeCall, getRuntimeCallById, updateRuntimeCall, type ThreadEventRow } from "../lib/handoff-core/seam/call-journal.ts";
import type { ChildArchiverSdk } from "../lib/handoff-core/seam/child-archiver.ts";
import { startHandoffCore } from "../lib/handoff-core/seam/engine.ts";
import { configureHandoffEnv, resetHandoffEnv } from "../lib/handoff-core/seam/env-source.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { setBbRuntimeAdapterDeps } from "../lib/handoff-core/seam/runtime-bootstrap.ts";
import type { ThreadBridgeSdk } from "../lib/handoff-core/seam/thread-bridge.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";

const MINUTE = 60_000;
type Status = "pending" | "starting" | "active" | "idle";
type QueueRow = ReturnType<typeof makeQueueEntry>;
interface FakeThread {
  status: Status;
  archivedAt: number | null;
  queue: QueueRow[];
  /** Taken by bb for sending: not in the list of the queue, although the thread is still `pending`. */
  claimed: QueueRow[];
  marker: string;
  events: ThreadEventRow[];
}

/** The first message of a thread in bb 0.52: admission, stop and archiving as in its `start-server.js`. */
class FakeBb {
  threads = new Map<string, FakeThread>();
  calls: string[] = [];
  onArchive: ((id: string) => void) | null = null;
  onSpawn: ((id: string) => void) | null = null;
  onEvents: ((id: string) => void) | null = null;

  add(id: string, marker: string, queued = true): FakeThread {
    const row = makeQueueEntry({
      id: `q_${id}`, threadId: id, state: "waiting", payload: { kind: "inline" },
      waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "6 of 6 running" },
      content: [{ type: "text", text: `Plan\n[aifh-call:${marker}]`, mentions: [] }],
    });
    const thread: FakeThread = { status: "pending", archivedAt: null, queue: queued ? [row] : [], claimed: [], marker, events: [] };
    this.threads.set(id, thread);
    return thread;
  }

  claim(id: string): void {
    const thread = this.threads.get(id)!;
    thread.claimed = thread.queue;
    thread.queue = [];
  }

  /** One transaction: the claimed message is used up and the thread leaves `pending`, or the message goes back. */
  admit(id: string): void {
    const thread = this.threads.get(id)!;
    const claimed = thread.claimed;
    thread.claimed = [];
    if (claimed.length === 0) return;
    if (thread.status !== "pending" || thread.archivedAt !== null) {
      thread.queue = claimed;
      return;
    }
    thread.status = "starting";
    this.push(id, "client/turn/requested", null, {
      requestId: `req_${id}`, direction: "outbound", source: "spawn", initiator: "agent", senderThreadId: null,
      input: [{ type: "text", text: `[aifh-call:${thread.marker}]`, mentions: [] }],
      execution: { model: "claude-opus-5-5", permissionMode: "full", reasoningLevel: "medium", serviceTier: "default", source: "client/thread/start" },
    });
  }

  send(id: string): void {
    this.claim(id);
    this.admit(id);
  }

  finish(id: string, text: string): void {
    const thread = this.threads.get(id)!;
    this.push(id, "turn/started", "turn_1", {});
    this.push(id, "turn/input/accepted", "turn_1", { clientRequestId: `req_${id}` });
    this.push(id, "item/completed", "turn_1", { item: { type: "agentMessage", id: "m_1", text } });
    this.push(id, "turn/completed", "turn_1", { status: "completed" });
    thread.status = "idle";
  }

  private push(id: string, type: string, turnId: string | null, data: Record<string, unknown>): void {
    const { events } = this.threads.get(id)!;
    const seq = events.length + 1;
    events.push({
      id: `ev_${id}_${seq}`, threadId: id, seq, createdAt: 10_000 + seq, type, data: { providerThreadId: "prov", ...data },
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
    } as unknown as ThreadEventRow);
  }

  response(id: string) {
    const { status, archivedAt } = this.threads.get(id) ?? { status: "idle" as const, archivedAt: null };
    return makeThreadResponse({
      id, projectId: "p", parentThreadId: "thr_parent", environmentId: "env_1", providerId: "claude-code", status, archivedAt, runtime: threadRuntime(status),
    });
  }

  sdk = {
    providers: {
      list: async () => [{
        id: "claude-code", pluginId: "claude-code", displayName: "Claude", available: true, completedTurnDisplay: "collapse", logoUrl: null,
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
    threads: {
      spawn: async (args: { input: Array<{ text?: string }> }) => {
        const id = `thr_child_${this.threads.size + 1}`;
        this.add(id, /\[aifh-call:([^\]]+)\]/.exec(args.input.map((part) => part.text ?? "").join("\n"))![1]!);
        this.calls.push(`spawn ${id}`);
        this.onSpawn?.(id);
        return this.response(id);
      },
      send: async ({ threadId }: { threadId: string }) => { this.calls.push(`send ${threadId}`); throw new Error("unexpected send"); },
      get: async ({ threadId }: { threadId: string }) => this.response(threadId),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async ({ threadId }: { threadId: string }) => {
        this.calls.push(`stop ${threadId}`);
        const thread = this.threads.get(threadId)!;
        // `pending` has no way out by a stop, and the answer is "complete" all the same.
        if (thread.status !== "pending") thread.status = "idle";
        return stopOk(thread.status);
      },
      archive: async ({ threadId }: { threadId: string }) => {
        this.calls.push(`archive ${threadId}`);
        this.onArchive?.(threadId);
        this.threads.get(threadId)!.archivedAt ??= 1;
        return { ok: true, archivedThreadIds: [threadId] };
      },
      events: {
        list: async (args: { threadId: string; afterSeq?: string; types?: string[]; order?: string; limit?: string }) => {
          this.onEvents?.(args.threadId);
          const rows = (this.threads.get(args.threadId)?.events ?? []).filter(
            (e) => e.seq > Number(args.afterSeq ?? 0) && (!args.types || args.types.includes(e.type)),
          );
          if (args.order === "desc") rows.reverse();
          return rows.slice(0, Number(args.limit ?? 100));
        },
      },
      queuedMessages: {
        list: async ({ threadId }: { threadId: string }) => [...(this.threads.get(threadId)?.queue ?? [])],
        delete: async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
          this.calls.push(`unqueue ${queuedMessageId}`);
          const thread = this.threads.get(threadId)!;
          thread.queue = thread.queue.filter((row) => row.id !== queuedMessageId);
        },
      },
    },
  } as unknown as BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk;
}

function setup(t: test.TestContext) {
  const sqlite = new Database(":memory:");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-unstarted-"));
  configureHandoffEnv({});
  initHandoffCoreDb(sqlite, "ef2170dc22ed2b1714ea92132094e80b81b8d0a4");
  t.after(() => {
    setBbRuntimeAdapterDeps(null);
    unbindDb();
    sqlite.close();
    setHandoffLogSink(null);
    resetHandoffEnv();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { sqlite, root, bb: new FakeBb() };
}

/** One planner call with its own clock: every look at the events moves it by five seconds. */
async function runCall(
  t: test.TestContext,
  onLook: (bb: FakeBb, look: number, abort: AbortController) => void,
  opts: { transport?: RuntimeTransport; prepare?: (bb: FakeBb) => void; stopConfirmTimeoutMs?: number } = {},
) {
  const { sqlite, root, bb } = setup(t);
  const abort = new AbortController();
  let nowMs = 20_000;
  let look = 0;
  bb.onEvents = () => {
    nowMs += 5_000;
    look += 1;
    onLook(bb, look, abort);
  };
  opts.prepare?.(bb);
  const adapter = createBbRuntimeAdapter({
    sdk: bb.sdk, sqlite, pollIntervalMs: 1, now: () => (nowMs += 1), stopConfirmTimeoutMs: opts.stopConfirmTimeoutMs ?? 100,
    resolveTaskThreadContext: () => ({ projectId: "p", parentThreadId: "thr_parent", environmentId: "env_1", hostId: "h", rootPath: root }),
    resolveStageSelection: () => ({ providerId: "claude-code", model: "claude-opus-5-5" }),
  });
  const activity: string[] = [];
  const outcome = await adapter
    .run({
      runtimeId: "claude-code", providerId: "claude-code", transport: opts.transport ?? RuntimeTransport.SDK, projectRoot: root, workflowKind: "planner", prompt: "Plan",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_unstarted" },
      execution: { abortController: abort, onEvent: (event) => { activity.push(event.message ?? ""); } },
    })
    .then((result) => ({ text: result.outputText, code: null }), (error: RuntimeExecutionError) => ({ text: null, code: error.adapterCode ?? error.message }));
  const call = sqlite.prepare("SELECT state, archived_at FROM aifh_runtime_calls").get() as { state: string; archived_at: string | null };
  return { ...outcome, bb, state: call.state, archivedAt: call.archived_at, looks: look, activity, thread: bb.threads.get("thr_child_1")! };
}

test("Unstarted thread: the wait for a free slot is not taken for a hung agent", async (t) => {
  const { sqlite, root, bb } = setup(t);
  configureHandoffEnv({ AGENT_FIRST_ACTIVITY_TIMEOUT_MS: 150 });
  const project = createProject({ name: "Queue", rootPath: root })!;
  sqlite.prepare(
    `INSERT INTO tasks (id, project_id, title, status, execution_owner, stage_attempt_id, created_at, updated_at)
     VALUES ('task_q', ?, 'Queue', 'planning', 'ai', 'attempt_q', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`,
  ).run(project.id);
  setBbRuntimeAdapterDeps({
    sdk: bb.sdk, sqlite, pollIntervalMs: 5,
    resolveTaskThreadContext: () => ({ projectId: "p", parentThreadId: "thr_parent", environmentId: "env_1", hostId: "h", rootPath: root }),
    resolveStageSelection: () => ({ providerId: "claude-code", model: "claude-opus-5-5" }),
  });
  // The slot is free only after four times the limit; the agent then works at once.
  bb.onSpawn = (id) => { setTimeout(() => { bb.send(id); bb.finish(id, "The plan"); }, 600); };
  const result = await executeSubagentQuery({ taskId: "task_q", projectRoot: root, agentName: "aif-plan", prompt: "Plan", workflowKind: "planner", profileMode: "plan" });
  assert.equal(result.resultText, "The plan");
  assert.deepEqual(bb.calls, ["spawn thr_child_1"], "no stop and no second agent");
});

test("Unstarted thread: the first minutes are counted from the moment the turn is sent", async (t) => {
  const limits = [
    { transport: RuntimeTransport.SDK, limitMs: 3 * MINUTE },
    { transport: RuntimeTransport.CLI, limitMs: 6 * MINUTE },
  ];
  for (const { transport, limitMs } of limits) {
    await t.test(`silent agent, ${transport}`, async (t) => {
      const queuedLooks = 100;
      const res = await runCall(t, (bb, look) => { if (look === queuedLooks) bb.send("thr_child_1"); }, { transport });
      assert.equal(res.code, "bb_first_activity_stall");
      assert.equal(res.state, "cancelled");
      const countedMs = (res.looks - queuedLooks) * 5_000;
      assert.ok(countedMs >= limitMs - 10_000 && countedMs <= limitMs + 10_000, String(countedMs));
      assert.ok(res.activity.includes("BB child thread waits in the queue for its first turn"));
      assert.notEqual(res.thread.archivedAt, null);
    });
  }
  await t.test("an agent that started works on", async (t) => {
    const res = await runCall(t, (bb, look) => {
      if (look === 100) bb.send("thr_child_1");
      if (look === 120) bb.finish("thr_child_1", "The plan");
    });
    assert.equal(res.text, "The plan");
  });
  await t.test("back in the queue: the count starts again", async (t) => {
    const res = await runCall(t, (bb, look) => {
      const thread = bb.threads.get("thr_child_1")!;
      // bb takes the message to send it, finds no slot after all, and puts it back.
      if (look % 30 === 0) bb.claim("thr_child_1");
      if (look % 30 === 20) { thread.queue = [...thread.queue, ...thread.claimed]; thread.claimed = []; }
      if (look === 200) { thread.queue = [...thread.queue, ...thread.claimed]; bb.send("thr_child_1"); bb.finish("thr_child_1", "The plan"); }
    });
    assert.equal(res.text, "The plan");
  });
});

test("Unstarted thread: a stop is confirmed although the thread stays pending", async (t) => {
  for (const reason of ["owner_stop", "first_activity_timeout", "Stage timeout"]) {
    await t.test(reason, async (t) => {
      const res = await runCall(t, (_bb, look, abort) => { if (look === 3) abort.abort(new Error(reason)); });
      assert.equal(res.state, "cancelled");
      assert.deepEqual(res.bb.calls, ["spawn thr_child_1", "unqueue q_thr_child_1", "stop thr_child_1", "archive thr_child_1"]);
      assert.equal(res.thread.status, "pending");
      assert.ok(res.archivedAt, "not archived a second time");
      // Nothing can start it any more.
      res.bb.send("thr_child_1");
      assert.equal(res.thread.status, "pending");
    });
  }
});

test("Unstarted thread: a message that is being sent during the stop does not slip through", async (t) => {
  await t.test("sent before the archiving: the started agent is stopped", async (t) => {
    const res = await runCall(t, (bb, look, abort) => {
      if (look !== 3) return;
      bb.claim("thr_child_1");
      abort.abort(new Error("owner_stop"));
    }, { prepare: (bb) => { bb.onArchive = (id) => bb.admit(id); } });
    assert.equal(res.state, "cancelled");
    assert.deepEqual(res.bb.calls, ["spawn thr_child_1", "stop thr_child_1", "archive thr_child_1", "stop thr_child_1"]);
    assert.equal(res.thread.status, "idle");
  });
  await t.test("refused after the archiving: not confirmed while the message is back in the queue", async (t) => {
    const { sqlite, bb } = setup(t);
    const call = createRuntimeCall(sqlite, {
      taskId: "standalone", stageAttemptId: "attempt_u", workflowKind: "planner", logicalSlot: "planner", iteration: 1, bbThreadId: "thr_u",
      environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", marker: "m", cursorSeq: 0, state: "stop_pending", now: new Date().toISOString(),
    });
    const thread = bb.add("thr_u", "m");
    bb.claim("thr_u");
    const archive = bb.sdk.threads.archive!;
    bb.sdk.threads.archive = async (args) => { const res = await archive(args); bb.admit("thr_u"); return res; };
    const engine = startHandoffCore({ sqlite, sdk: bb.sdk, autoStart: false, pollIntervalMs: MINUTE });
    t.after(() => engine.stop());
    await engine.reconcileNow();
    assert.equal(getRuntimeCallById(sqlite, call.callId)!.state, "stop_pending");
    assert.equal(thread.queue.length, 1);
    await engine.reconcileNow();
    assert.equal(getRuntimeCallById(sqlite, call.callId)!.state, "cancelled");
    assert.equal(thread.queue.length, 0);
    assert.equal(thread.status, "pending");
  });
  await t.test("the archiving fails: the stop stays open", async (t) => {
    const res = await runCall(t, (_bb, look, abort) => { if (look === 3) abort.abort(new Error("owner_stop")); }, {
      prepare: (bb) => { bb.sdk.threads.archive = async () => { throw new Error("socket closed"); }; },
    });
    assert.equal(res.code, "bb_stop_pending");
    assert.equal(res.state, "stop_pending");
  });
});

/** The task and the call as the plugin left them in its database: the planner is stopped, its thread never started. */
function seedStuckTask(sqlite: Database.Database, root: string) {
  const project = createProject({ name: "Stuck", rootPath: root })!;
  bindProject({ projectId: project.id, hostId: "h", rootPath: root, pathFlavor: "posix", bbProjectId: "p", bbEnvironmentId: "env_1" });
  const createdAt = "2026-12-29T00:21:04.157Z";
  const heldAt = "2026-12-29T00:46:34.093Z";
  sqlite.prepare(
    `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, blocked_reason, blocked_from_status, retry_after, retry_count,
       locked_by, locked_until, stage_attempt_id, last_heartbeat_at, created_at, updated_at)
     VALUES ('task_stuck', ?, 'Stuck', 'blocked_external', 'ai', 1, 'Runtime request failed. Task will retry automatically.', 'planning',
       '2026-12-29T00:39:13.595Z', 2, 'old', '2026-12-29T01:51:34.093Z', 'attempt_stuck', ?, ?, ?)`,
  ).run(project.id, heldAt, createdAt, heldAt);
  const call = createRuntimeCall(sqlite, {
    taskId: "task_stuck", stageAttemptId: "attempt_stuck", workflowKind: "planner", logicalSlot: "planner", iteration: 1, bbThreadId: "thr_stuck",
    environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "xhigh", marker: "aifh_stuck", cursorSeq: 0,
    state: "stop_pending", now: createdAt,
  });
  updateRuntimeCall(sqlite, call.callId, {
    stopRequested: true,
    blockInfoJson: JSON.stringify({
      category: "transport", adapterCode: "bb_stop_pending", manualHold: true,
      message: "Stop not yet confirmed for child thr_stuck (status=pending, displayStatus=pending)", updatedAt: "2026-12-29T00:24:13.589Z",
    }),
    now: heldAt,
  });
  return call;
}

test("Unstarted thread: a call that was stuck before the update comes free, and a retry takes a new thread", async (t) => {
  const { sqlite, root, bb } = setup(t);
  const call = seedStuckTask(sqlite, root);
  bb.add("thr_stuck", "aifh_stuck", false);
  const engine = startHandoffCore({ sqlite, sdk: bb.sdk, autoStart: false, pollIntervalMs: 5, resolveStageSelection: () => ({ providerId: "claude-code", model: "claude-opus-5-5" }) });
  t.after(() => engine.stop());

  const summary = await engine.reconcileNow();
  assert.equal(summary.confirmedStops, 1);
  const freed = getRuntimeCallById(sqlite, call.callId)!;
  assert.equal(freed.state, "cancelled");
  assert.ok(freed.archivedAt);
  assert.deepEqual(bb.calls, ["stop thr_stuck", "archive thr_stuck"]);
  assert.equal((await engine.reconcileNow()).checked, 0, "nothing is left to reconcile");
  const held = findTaskById("task_stuck")!;
  assert.equal(held.status, "blocked_external");
  assert.equal(held.paused, true, "the task itself goes on only when it is told to");

  // What the button and `handoffTaskEvent` do for `retry_from_blocked`.
  const retry = applyTaskAction({
    taskId: "task_stuck", event: "retry_from_blocked", expectedStatus: "blocked_external", participantsModeEnabled: false,
    actor: { kind: "anonymous", id: null, displayNameSnapshot: "Owner" },
  });
  assert.equal(retry.ok, true);
  setTaskFields("task_stuck", { paused: false });
  const task = findTaskById("task_stuck")!;
  assert.deepEqual(
    [task.status, task.paused, task.retryAfter, task.retryCount, task.lockedBy, task.stageAttemptId, task.sessionId, task.blockedReason],
    ["planning", false, null, 0, null, null, null, null],
  );
  bb.onSpawn = (id) => { bb.send(id); bb.finish(id, "The plan"); };
  setBbRuntimeAdapterDeps({
    sdk: bb.sdk, sqlite, pollIntervalMs: 5,
    resolveTaskThreadContext: () => ({ projectId: "p", parentThreadId: "thr_parent", environmentId: "env_1", hostId: "h", rootPath: root }),
    resolveStageSelection: () => ({ providerId: "claude-code", model: "claude-opus-5-5" }),
  });
  const result = await executeSubagentQuery({ taskId: "task_stuck", projectRoot: root, agentName: "aif-plan", prompt: "Plan", workflowKind: "planner", profileMode: "plan" });
  assert.equal(result.resultText, "The plan");
  assert.deepEqual(bb.calls.slice(2), ["spawn thr_child_2"], "the old thread is neither used nor stopped again");
});

test("Unstarted thread: after a restart of the plugin the call keeps its place, and the time limit leaves no message behind", async (t) => {
  const { sqlite, root, bb } = setup(t);
  const project = createProject({ name: "Restart", rootPath: root })!;
  const startedAt = Date.parse("2026-12-29T00:00:00.000Z");
  const iso = new Date(startedAt).toISOString();
  sqlite.prepare(
    `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
     VALUES ('task_o', ?, 'Restart', 'planning', 'ai', 0, 'old', ?, 'attempt_o', ?, ?)`,
  ).run(project.id, iso, iso, iso);
  const call = createRuntimeCall(sqlite, {
    taskId: "task_o", stageAttemptId: "attempt_o", workflowKind: "planner", logicalSlot: "planner", iteration: 1, bbThreadId: "thr_o",
    environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", marker: "m", cursorSeq: 0, state: "running", now: iso,
  });
  const thread = bb.add("thr_o", "m");
  let nowMs = startedAt + 10 * MINUTE;
  const engine = startHandoffCore({ sqlite, sdk: bb.sdk, autoStart: false, pollIntervalMs: MINUTE, now: () => nowMs });
  t.after(() => engine.stop());
  const state = () => getRuntimeCallById(sqlite, call.callId)!.state;

  await engine.reconcileNow();
  assert.equal(state(), "running");
  // Being sent at this moment: not in the list, but the agent is about to start.
  bb.claim("thr_o");
  await engine.reconcileNow();
  assert.equal(state(), "running");
  assert.ok(findTaskById("task_o")!.lockedBy, "nobody else can start the stage");
  thread.queue = thread.claimed;
  thread.claimed = [];

  nowMs = startedAt + 61 * MINUTE;
  // Still being sent when the limit is over, and started before the archiving: not yet stopped.
  bb.claim("thr_o");
  bb.onArchive = (id) => bb.admit(id);
  await engine.reconcileNow();
  assert.equal(state(), "running");
  assert.equal(thread.status, "starting");
  await engine.reconcileNow();
  assert.equal(state(), "failed");
  assert.equal(thread.status, "idle");
});

test("Unstarted thread: over the time limit after a restart its message is taken out of the queue", async (t) => {
  const { sqlite, bb } = setup(t);
  const startedAt = Date.parse("2026-12-29T00:00:00.000Z");
  const call = createRuntimeCall(sqlite, {
    taskId: "standalone", stageAttemptId: "attempt_l", workflowKind: "planner", logicalSlot: "planner", iteration: 1, bbThreadId: "thr_l",
    environmentId: "env_1", providerId: "claude-code", model: "claude-opus-5-5", marker: "m", cursorSeq: 0, state: "running", now: new Date(startedAt).toISOString(),
  });
  const thread = bb.add("thr_l", "m");
  const engine = startHandoffCore({ sqlite, sdk: bb.sdk, autoStart: false, pollIntervalMs: MINUTE, now: () => startedAt + 61 * MINUTE });
  t.after(() => engine.stop());
  await engine.reconcileNow();
  assert.equal(getRuntimeCallById(sqlite, call.callId)!.state, "failed");
  assert.deepEqual(bb.calls, ["stop thr_l", "unqueue q_thr_l", "archive thr_l"]);
  bb.send("thr_l");
  assert.equal(thread.status, "pending", "the old agent never starts next to a new one");
});
