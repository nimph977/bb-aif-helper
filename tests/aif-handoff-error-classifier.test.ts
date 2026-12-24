import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  classifyByHttpStatus,
  RuntimeExecutionError,
  type RuntimeErrorCategory,
  type RuntimeLimitSnapshot,
} from "../lib/handoff-core/runtime/index.ts";
import {
  isExternalFailure,
  isFastRetryableFailure,
  truncateReason,
} from "../lib/handoff-core/agent/errorClassifier.ts";
import { BranchIsolationError } from "../lib/handoff-core/agent/gitBranch.ts";
import {
  classifyStageError,
  StageManualBlockError,
} from "../lib/handoff-core/agent/stageErrorHandler.ts";
import {
  createProject,
  createTask,
  findTaskById,
} from "../lib/handoff-core/data/index.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import { configureHandoffEnv, resetHandoffEnv } from "../lib/handoff-core/seam/env-source.ts";
import { setHandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";
import { handoffBlockGuidance } from "../src/handoff/handoff-recovery-view.ts";
import {
  handoffErrorCategorySchema,
  type HandoffBlockInfo,
  type HandoffErrorCategory,
} from "../src/model.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

async function setupDbForErrorTests(t: test.TestContext) {
  const sqlite = new Database(":memory:");
  const logs: Array<{ level: string; line: string }> = [];

  configureHandoffEnv({ AIF_USAGE_LIMITS_ENABLED: "true" });
  setHandoffLogSink({
    debug: (line) => logs.push({ level: "debug", line }),
    info: (line) => logs.push({ level: "info", line }),
    warn: (line) => logs.push({ level: "warn", line }),
    error: (line) => logs.push({ level: "error", line }),
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const testRootPath = path.join(os.tmpdir(), "err-test");
  bindProject({
    projectId: "proj-err-test",
    hostId: "host-local",
    rootPath: testRootPath,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
  });
  setHandoffHostClient({
    call: async (method, input) => {
      const handler = hwaHandlers[method] as (arg: typeof input) => unknown;
      return handler(input) as never;
    },
  });
  const project = createProject({ name: "Error Test", rootPath: testRootPath });
  assert.ok(project);
  const task = await createTask({ projectId: project.id, title: "Err Task", description: "Desc" });
  assert.ok(task);

  t.after(() => {
    resetHandoffEnv();
    setHandoffHostClient(null);
    setHandoffLogSink(null);
    unbindDb();
    sqlite.close();
  });

  return { sqlite, project, task, logs };
}

function makeBlockInfo(
  errorCategory: HandoffErrorCategory,
  overrides: Partial<HandoffBlockInfo> = {},
): HandoffBlockInfo {
  return {
    errorCategory,
    blockedFromStatus: "implementing",
    failedStage: "implementer",
    failedRole: "coder",
    blockedReason: `Reason for ${errorCategory}`,
    retryAfter: null,
    retryCount: 0,
    canRetry: true,
    canSwitchModel: true,
    dirtyFiles: [],
    branch: null,
    hungCommand: null,
    gateBlockers: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// errorClassifier.ts + classifyByHttpStatus
// ---------------------------------------------------------------------------

test("isExternalFailure classifies RuntimeExecutionError by structured category and HTTP status", () => {
  const categoryCases: Array<[RuntimeErrorCategory, boolean]> = [
    ["rate_limit", true],
    ["auth", true],
    ["timeout", true],
    ["permission", true],
    ["stream", true],
    ["transport", true],
    ["unknown", false],
    ["model_not_found", false],
    ["context_length", false],
    ["content_filter", false],
  ];

  for (const [category, expected] of categoryCases) {
    const err = new RuntimeExecutionError("test error", undefined, category);
    assert.equal(isExternalFailure(err), expected, `category=${category}`);
  }

  const httpStatusCases: Array<[number, RuntimeErrorCategory | null, boolean]> = [
    [401, "auth", true],
    [403, "auth", true],
    [429, "rate_limit", true],
    [408, "timeout", true],
    [504, "timeout", true],
    [500, "transport", true],
    [502, "transport", true],
    [503, "transport", true],
    [413, "context_length", false],
    [451, "content_filter", false],
    [404, null, false],
    [400, null, false],
  ];

  for (const [status, expectedCategory, expectedExternal] of httpStatusCases) {
    const mapped = classifyByHttpStatus(status);
    assert.equal(mapped, expectedCategory, `HTTP ${status}`);
    if (mapped) {
      const err = new RuntimeExecutionError(`HTTP ${status}`, undefined, mapped, {
        httpStatus: status,
      });
      assert.equal(isExternalFailure(err), expectedExternal);
    }
  }
});

test("isExternalFailure handles capability messages, cause unwrapping, plain errors, and primitives", () => {
  for (const message of [
    "runtime capability check failed",
    "required capabilities not met",
    "unsupported capabilities for this adapter",
  ]) {
    assert.equal(isExternalFailure(new Error(message)), true);
  }

  // Plain Error without structured category must NOT match rate limit strings
  assert.equal(isExternalFailure(new Error("rate limit hit")), false);
  assert.equal(isExternalFailure(new Error("Cannot read property 'foo' of undefined")), false);
  assert.equal(isExternalFailure(42), false);
  assert.equal(isExternalFailure(null), false);

  const wrapped = new Error("wrapped", {
    cause: new RuntimeExecutionError("rate limited", undefined, "rate_limit"),
  });
  assert.equal(isExternalFailure(wrapped), true);
});

test("isFastRetryableFailure and truncateReason behave identically to upstream", () => {
  assert.equal(
    isFastRetryableFailure(new Error("stream interrupted before implement-worker dispatch")),
    true,
  );
  assert.equal(
    isFastRetryableFailure(new Error("Error in hook callback: stream closed unexpectedly")),
    true,
  );
  assert.equal(isFastRetryableFailure(new Error("stream closed")), false);
  assert.equal(isFastRetryableFailure(new Error("file not found")), false);

  assert.equal(truncateReason("short"), "short");
  const long = "x".repeat(300);
  const truncated = truncateReason(long);
  assert.equal(truncated.length, 240);
  assert.equal(truncated.endsWith("..."), true);
  assert.equal(truncateReason("a".repeat(50), 20).length, 20);
  const exact = "x".repeat(240);
  assert.equal(truncateReason(exact), exact);
});

// ---------------------------------------------------------------------------
// stageErrorHandler.ts
// ---------------------------------------------------------------------------

test("classifyStageError handles fast_retry and prioritizes it over external patterns", async (t) => {
  const { task, logs } = await setupDbForErrorTests(t);

  const r1 = classifyStageError({
    taskId: task.id,
    stageLabel: "planner",
    sourceStatus: "planning",
    retryCount: 0,
    err: new Error("stream interrupted before implement-worker dispatch"),
  });
  assert.deepEqual(r1, { kind: "fast_retry" });

  // Matches both hook callback stream closed and generic stream phrasing -> fast_retry wins
  const r2 = classifyStageError({
    taskId: task.id,
    stageLabel: "implementer",
    sourceStatus: "implementing",
    retryCount: 0,
    err: new Error("Error in hook callback: stream closed"),
  });
  assert.deepEqual(r2, { kind: "fast_retry" });
  assert.ok(logs.some((entry) => entry.level === "warn" && entry.line.includes("transient stream interruption")));
});

test("classifyStageError maps BranchIsolationError to blocked_external with retryAfter=null (never revert)", async (t) => {
  const { task } = await setupDbForErrorTests(t);

  for (const kind of [
    "dirty_worktree",
    "branch_drift",
    "branch_missing",
    "base_branch_unavailable",
    "base_update_failed",
    "checkout_failed",
  ] as const) {
    const err = new BranchIsolationError(kind, `Failed: ${kind}`, "/tmp/p", "feature/x");
    const result = classifyStageError({
      taskId: task.id,
      stageLabel: "implementer",
      sourceStatus: "implementing",
      retryCount: 5,
      err,
    });

    assert.equal(result.kind, "blocked_external", `${kind} must never revert`);
    if (result.kind === "blocked_external") {
      assert.equal(result.retryAfter, null);
      assert.equal(result.retryAfterSource, "none");
      assert.equal(result.retryCount, 5);
      assert.equal(result.limitSnapshot, null);
      assert.ok(result.blockedReason.includes(`Branch isolation failure (${kind})`));
    }
  }

  // Wrapped in Error.cause chain
  const wrapped = new Error("wrapper", {
    cause: new BranchIsolationError("dirty_worktree", "inner dirty", "/tmp/p", "feature/w"),
  });
  const wrappedResult = classifyStageError({
    taskId: task.id,
    stageLabel: "verifier",
    sourceStatus: "verify",
    retryCount: 1,
    err: wrapped,
  });
  assert.equal(wrappedResult.kind, "blocked_external");
  if (wrappedResult.kind === "blocked_external") {
    assert.equal(wrappedResult.retryAfter, null);
    assert.equal(wrappedResult.retryAfterSource, "none");
  }
});

test("classifyStageError handles StageManualBlockError and non-retryable runtime categories", async (t) => {
  const { task } = await setupDbForErrorTests(t);

  const manualResult = classifyStageError({
    taskId: task.id,
    stageLabel: "verifier",
    sourceStatus: "verify",
    retryCount: 2,
    err: new StageManualBlockError("Verify gate blocked this task."),
  });
  assert.deepEqual(manualResult, {
    kind: "blocked_external",
    blockedReason: "Verify gate blocked this task.",
    retryAfter: null,
    retryAfterSource: "none",
    retryCount: 2,
    limitSnapshot: null,
  });

  for (const category of ["model_not_found", "context_length", "content_filter"] as const) {
    const res = classifyStageError({
      taskId: task.id,
      stageLabel: "implementer",
      sourceStatus: "implementing",
      retryCount: 1,
      err: new RuntimeExecutionError(`non-retryable ${category}`, undefined, category),
    });
    assert.equal(res.kind, "blocked_external");
    if (res.kind === "blocked_external") {
      assert.equal(res.retryAfter, null);
      assert.equal(res.retryAfterSource, "none");
      assert.equal(res.retryCount, 1);
      assert.ok(res.blockedReason.includes("Manual action required before retry."));
    }
  }
});

test("classifyStageError calculates retryAfter priority: resetAt -> retryAfterSeconds -> random backoff", async (t) => {
  const { task } = await setupDbForErrorTests(t);

  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-04-17T00:00:00.000Z") });
  t.after(() => {
    t.mock.timers.reset();
  });

  const resetAt = "2026-04-17T01:00:00.000Z";
  const limitSnapshot: RuntimeLimitSnapshot = {
    source: "sdk_event",
    status: "blocked",
    precision: "heuristic",
    checkedAt: "2026-04-17T00:00:00.000Z",
    providerId: "anthropic",
    runtimeId: "claude",
    profileId: "profile-1",
    primaryScope: "time",
    resetAt,
    retryAfterSeconds: null,
    warningThreshold: null,
    windows: [{ scope: "time", resetAt }],
    providerMeta: null,
  };

  // 1. resetAt takes precedence even if retryAfterSeconds is also present
  const byResetAt = classifyStageError({
    taskId: task.id,
    stageLabel: "implementer",
    sourceStatus: "implementing",
    retryCount: 0,
    err: new RuntimeExecutionError("Usage limit exceeded", undefined, "rate_limit", {
      resetAt,
      retryAfterSeconds: 45,
      limitSnapshot,
    }),
  });
  assert.equal(byResetAt.kind, "blocked_external");
  if (byResetAt.kind === "blocked_external") {
    assert.equal(byResetAt.retryAfter, resetAt);
    assert.equal(byResetAt.retryAfterSource, "resetAt");
    assert.equal(byResetAt.retryCount, 1);
    assert.deepEqual(byResetAt.limitSnapshot, limitSnapshot);
  }

  // 2. retryAfterSeconds when resetAt is missing
  const bySeconds = classifyStageError({
    taskId: task.id,
    stageLabel: "implementer",
    sourceStatus: "implementing",
    retryCount: 1,
    err: new RuntimeExecutionError("Usage limit exceeded", undefined, "rate_limit", {
      retryAfterSeconds: 90,
    }),
  });
  assert.equal(bySeconds.kind, "blocked_external");
  if (bySeconds.kind === "blocked_external") {
    assert.equal(bySeconds.retryAfter, "2026-04-17T00:01:30.000Z");
    assert.equal(bySeconds.retryAfterSource, "retryAfterSeconds");
    assert.equal(bySeconds.retryCount, 2);
  }

  // 3. random_backoff fallback (5-15 minutes per taskWatchdog.ts)
  const byBackoff = classifyStageError({
    taskId: task.id,
    stageLabel: "implementer",
    sourceStatus: "implementing",
    retryCount: 2,
    err: new RuntimeExecutionError("timeout", undefined, "timeout"),
  });
  assert.equal(byBackoff.kind, "blocked_external");
  if (byBackoff.kind === "blocked_external") {
    assert.equal(byBackoff.retryAfterSource, "random_backoff");
    assert.equal(byBackoff.retryCount, 3);
    assert.ok(byBackoff.retryAfter);
    const deltaMin = (Date.parse(byBackoff.retryAfter) - Date.now()) / 60_000;
    assert.ok(deltaMin >= 5 && deltaMin <= 15, `expected 5..15 min backoff, got ${deltaMin}`);
  }
});

test("classifyStageError redacts leaked secrets from blockedReason/activity log and reverts unknown errors", async (t) => {
  const { task, logs } = await setupDbForErrorTests(t);

  const secretErr = new RuntimeExecutionError(
    "provider leaked secret_token=abc sk-SECRET bearer abc@example.com <script>alert(1)</script>",
    undefined,
    "transport",
  );
  const blocked = classifyStageError({
    taskId: task.id,
    stageLabel: "planner",
    sourceStatus: "planning",
    retryCount: 0,
    err: secretErr,
  });
  assert.equal(blocked.kind, "blocked_external");
  if (blocked.kind === "blocked_external") {
    assert.equal(blocked.blockedReason, "Runtime request failed. Task will retry automatically.");
    assert.equal(blocked.blockedReason.includes("sk-SECRET"), false);
    assert.equal(blocked.blockedReason.includes("<script>"), false);
  }

  const savedTask = findTaskById(task.id);
  assert.ok(savedTask?.agentActivityLog?.includes("blocked_external"));
  assert.equal(savedTask?.agentActivityLog?.includes("sk-SECRET"), false);
  assert.ok(logs.some((entry) => entry.level === "error" && entry.line.includes("[REDACTED]")));

  // Revert for plain internal errors / primitives
  assert.deepEqual(
    classifyStageError({
      taskId: task.id,
      stageLabel: "planner",
      sourceStatus: "planning",
      retryCount: 0,
      err: new Error("Cannot read property 'foo' of undefined"),
    }),
    { kind: "revert" },
  );
  assert.deepEqual(
    classifyStageError({
      taskId: task.id,
      stageLabel: "planner",
      sourceStatus: "planning",
      retryCount: 0,
      err: 42,
    }),
    { kind: "revert" },
  );
});

// ---------------------------------------------------------------------------
// handoffBlockGuidance (handoff-recovery-view.ts) — all 25 categories, 0 regex
// ---------------------------------------------------------------------------

test("handoffBlockGuidance covers all 26 HandoffErrorCategory values cleanly without regex parsing", () => {
  const allCategories = handoffErrorCategorySchema.options;
  assert.equal(allCategories.length, 26);

  for (const category of allCategories) {
    const guidance = handoffBlockGuidance(makeBlockInfo(category));
    assert.equal(guidance.errorCategory, category);
    assert.ok(guidance.title.length > 0, `empty title for ${category}`);
    assert.ok(guidance.summary.length > 0, `empty summary for ${category}`);
    assert.ok(guidance.actions.length >= 2, `expected actions for ${category}`);
    assert.equal(
      guidance.actions.at(-1)?.kind,
      "stop_handoff",
      `last action must be stop_handoff for ${category}`,
    );
  }

  const dirty = handoffBlockGuidance(
    makeBlockInfo("dirty_worktree", {
      dirtyFiles: [{ path: "src/app.ts", staged: false, unstaged: true, untracked: false }],
    }),
  );
  assert.deepEqual(
    dirty.actions.map((a) => (a.kind === "recovery_fix" ? a.fixKind : a.kind)),
    ["commit_dirty", "stash_dirty", "discard_dirty", "retry_from_blocked", "stop_handoff"],
  );
  assert.equal(dirty.actions[0]?.kind, "recovery_fix");
  if (dirty.actions[0]?.kind === "recovery_fix") {
    assert.deepEqual(dirty.actions[0].targetPaths, ["src/app.ts"]);
    assert.equal(dirty.actions[0].primary, true);
    assert.equal(dirty.actions[0].destructive, false);
  }

  const drift = handoffBlockGuidance(
    makeBlockInfo("branch_drift", {
      branch: { expected: "feat/task-1", actual: "main" },
    }),
  );
  assert.ok(drift.summary.includes("feat/task-1"));
  assert.ok(drift.summary.includes("main"));
  assert.equal(drift.actions[0]?.kind, "recovery_fix");
  if (drift.actions[0]?.kind === "recovery_fix") {
    assert.equal(drift.actions[0].fixKind, "restore_branch");
  }

  const rateLimit = handoffBlockGuidance(
    makeBlockInfo("rate_limit", {
      failedRole: "coder",
      retryAfter: "2026-04-17T01:00:00.000Z",
    }),
  );
  assert.equal(rateLimit.showCountdown, true);
  assert.equal(rateLimit.highlightRolePicker, true);
  assert.equal(rateLimit.actions[0]?.kind, "retry_from_blocked");
  assert.equal(rateLimit.actions[1]?.kind, "switch_model");

  for (const cat of ["auth", "model_not_found"] as const) {
    const g = handoffBlockGuidance(makeBlockInfo(cat, { canSwitchModel: true }));
    assert.equal(g.highlightRolePicker, true);
    assert.equal(g.expandRolePicker, true);
    assert.equal(g.showCountdown, false);
    assert.equal(g.actions[0]?.kind, "switch_model");
    assert.equal(g.actions[0]?.primary, true);
  }

  const stalled = handoffBlockGuidance(
    makeBlockInfo("worker_stalled", { hungCommand: "npm test" }),
  );
  assert.ok(stalled.summary.includes("npm test"));
  assert.equal(stalled.actions[0]?.kind, "retry_from_blocked");

  const verifyGate = handoffBlockGuidance(
    makeBlockInfo("verify_blocking_gate", {
      failedStage: "verifier",
      failedRole: "verifier",
      gateBlockers: [{ id: "b1", severity: "error", file: "a.ts", summary: "Test failed" }],
    }),
  );
  assert.equal(verifyGate.showCommentInput, true);
  assert.equal(verifyGate.gateBlockers.length, 1);
  assert.equal(verifyGate.actions[0]?.kind, "send_to_rework");
  assert.equal(verifyGate.actions[0]?.primary, true);
});
