import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { stopOk, threadRuntime } from "./fixtures.ts";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import {
  createProject,
  createTask,
  createTaskComment,
  findTaskById,
  handoffTaskExecution,
  listTaskComments,
  setTaskFields,
  updateTaskStatus,
} from "../lib/handoff-core/data/index.ts";
import { pollAndProcess } from "../lib/handoff-core/agent/coordinator.ts";
import { computePermittedActionsForTask } from "../src/handoff/handoff-server-bridge.ts";
import { handleAutoReviewGate } from "../lib/handoff-core/agent/autoReviewHandler.ts";
import {
  computePendingPlanLayers,
  computePlanLayers,
  formatLayerSummary,
} from "../lib/handoff-core/agent/planLayers.ts";
import {
  convertBulletsToCheckboxes,
  countConvertibleBullets,
  hasChecklistItems,
  isPlanAlreadyChecklist,
  normalizeMarkdownFence,
  runPlanChecker,
} from "../lib/handoff-core/agent/subagents/planChecker.ts";
import { runImplementer } from "../lib/handoff-core/agent/subagents/implementer.ts";
import { runVerifier } from "../lib/handoff-core/agent/subagents/verifier.ts";
import { runReviewer } from "../lib/handoff-core/agent/subagents/reviewer.ts";
import {
  createAutoReviewFindingId,
  parseStructuredReviewComments,
} from "../lib/handoff-core/agent/reviewContract.ts";
import { isBranchIsolationError } from "../lib/handoff-core/agent/gitBranch.ts";
import {
  classifyStageError,
  StageManualBlockError,
} from "../lib/handoff-core/agent/stageErrorHandler.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import type { BbRuntimeSdk } from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import type { ThreadEventRow } from "../lib/handoff-core/seam/call-journal.ts";
import {
  configureHandoffEnv,
  handoffEnvSource,
  resetHandoffEnv,
} from "../lib/handoff-core/seam/env-source.ts";
import { setHandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { setHandoffRuntimeSettingsResolver } from "../lib/handoff-core/seam/settings-overlay.ts";
import { setBbRuntimeAdapterDeps } from "../lib/handoff-core/seam/runtime-bootstrap.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";
import { resolveTaskAction } from "../lib/handoff-core/shared/stateMachine.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

type ProviderInfo = Awaited<ReturnType<PluginBbSdk["providers"]["list"]>>[number];
type ProviderModelsResponse = Awaited<ReturnType<PluginBbSdk["providers"]["models"]>>;

type MockReply =
  | { type: "ok"; text: string; onTurn?: (ctx: { kind: "spawn" | "send"; promptText: string }) => void }
  | { type: "error"; httpStatus?: number; code?: string; message: string };

function makeProvider(id: string): ProviderInfo {
  return {
    id,
    pluginId: id,
    displayName: id,
    available: true,
    capabilities: {
      modelCatalogScope: "workspace",
      permissionModes: ["accept-edits", "auto", "full"],
      supportsFork: false,
      supportsNativeUserQuestion: false,
      supportsServiceTier: false,
      supportsSessionRewind: false,
      supportsThreadArchive: true,
      supportsThreadRename: true,
    },
    completedTurnDisplay: "collapse",
    composerActions: [{ kind: "skills", trigger: "/" }],
    logoUrl: null,
    maintenance: { health: false, installation: false, usage: false },
  };
}

function makeModelsResponse(modelId: string): ProviderModelsResponse {
  return {
    modelLoadError: null,
    permissionCeiling: "full",
    providers: [],
    selectedOnlyModels: [],
    models: [
      {
        id: modelId,
        model: modelId,
        displayName: modelId,
        description: `${modelId} model`,
        isDefault: true,
        defaultReasoningEffort: "medium",
        reasoningDiscovery: "known",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "medium" }],
      },
    ],
  };
}

function extractMarker(
  input: Array<{ type: string; text?: string; visibility?: string }>,
): string | undefined {
  for (const block of input) {
    if (block.visibility === "agent-only" && typeof block.text === "string") {
      const m = /\[aifh-call:(aifh_[a-z0-9]+)\]/.exec(block.text);
      if (m) return m[1];
    }
  }
  return undefined;
}

function extractVisibleText(
  input: Array<{ type: string; text?: string; visibility?: string }>,
): string {
  return input
    .filter((block) => block.visibility !== "agent-only" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function extractAgentOnlyText(
  input: Array<{ type: string; text?: string; visibility?: string }>,
): string {
  return input
    .filter((block) => block.visibility === "agent-only" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Test User"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  runGit(repoDir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".ai-factory/\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  runGit(repoDir, ["add", ".gitignore", "README.md"]);
  runGit(repoDir, ["commit", "-m", "initial commit", "--no-verify"]);
  return repoDir;
}

function setupStageEnv(
  t: test.TestContext,
  replies: MockReply[],
  opts?: { gitRepo?: boolean },
) {
  const sqlite = new Database(":memory:");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-stages-"));
  const projectRoot = opts?.gitRepo ? createTempGitRepo(tmpRoot) : tmpRoot;
  const spawnedCalls: Array<{
    threadId: string;
    promptText: string;
    agentOnlyText: string;
    args: Record<string, unknown>;
  }> = [];
  const sendCalls: Array<{
    threadId: string;
    promptText: string;
    agentOnlyText: string;
    args: Record<string, unknown>;
  }> = [];
  const childEvents = new Map<string, ThreadEventRow[]>();
  let seqCounter = 0;

  setHandoffLogSink({ debug() {}, info() {}, warn() {}, error() {} });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  bindProject({
    projectId: "proj-stages",
    hostId: "host-local",
    rootPath: projectRoot,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
    bbProjectId: "bb_proj_stages",
    bbEnvironmentId: "env_stages",
  });

  setHandoffHostClient({
    call: async (method, input) => {
      const handler = hwaHandlers[method] as (arg: typeof input) => unknown;
      return handler(input) as never;
    },
  });

  const project = createProject({
    name: "Stages Test",
    rootPath: projectRoot,
    planCheckerMaxBudgetUsd: 1,
    implementerMaxBudgetUsd: 5,
    reviewSidecarMaxBudgetUsd: 3,
  });
  assert.ok(project);

  const pushTurnEvents = (
    threadId: string,
    kind: "spawn" | "send",
    inputBlocks: Array<{ type: string; text?: string; visibility?: string }>,
    requestId: string,
  ) => {
    const promptText = extractVisibleText(inputBlocks);
    const agentOnlyText = extractAgentOnlyText(inputBlocks);
    const marker = extractMarker(inputBlocks);
    const reply = replies.shift() ?? { type: "ok", text: "Done" };
    if (reply.type === "error") {
      const err = Object.assign(new Error(reply.message), {
        status: reply.httpStatus ?? 500,
        code: reply.code ?? "runtime_error",
      });
      throw err;
    }
    reply.onTurn?.({ kind, promptText });

    const existing = childEvents.get(threadId) ?? [];
    const baseSeq = existing.length;
    const turnId = `turn_${threadId}_${baseSeq + 1}`;
    const newEvents: ThreadEventRow[] = [
      {
        id: `ev_${threadId}_${baseSeq + 1}`,
        threadId,
        seq: baseSeq + 1,
        createdAt: 10000 + baseSeq + 1,
        scope: { kind: "thread" },
        type: "client/turn/requested",
        data: {
          direction: "outbound",
          requestId,
          initiator: "agent",
          senderThreadId: "thr_parent_stages",
          source: "spawn",
          target: { kind: kind === "spawn" ? "thread-start" : "new-turn" },
          request: { method: kind === "spawn" ? "thread/start" : "turn/start", params: {} },
          execution: {
            model: "gpt-5.4",
            reasoningLevel: "medium",
            serviceTier: "default",
            permissionMode: "auto",
            source: kind === "spawn" ? "client/thread/start" : "client/turn/start",
          },
          input: marker
            ? [{ type: "text", text: `[aifh-call:${marker}]`, mentions: [], visibility: "agent-only" }]
            : [],
        },
      },
      {
        id: `ev_${threadId}_${baseSeq + 2}`,
        threadId,
        seq: baseSeq + 2,
        createdAt: 10000 + baseSeq + 2,
        scope: { kind: "turn", turnId },
        type: "turn/input/accepted",
        data: { clientRequestId: requestId, providerThreadId: "prov_stages_1" },
      },
      {
        id: `ev_${threadId}_${baseSeq + 3}`,
        threadId,
        seq: baseSeq + 3,
        createdAt: 10000 + baseSeq + 3,
        scope: { kind: "turn", turnId },
        type: "item/completed",
        data: {
          providerThreadId: "prov_stages_1",
          item: { type: "agentMessage", id: `item_${threadId}_${baseSeq + 3}`, text: reply.text },
        },
      },
      {
        id: `ev_${threadId}_${baseSeq + 4}`,
        threadId,
        seq: baseSeq + 4,
        createdAt: 10000 + baseSeq + 4,
        scope: { kind: "turn", turnId },
        type: "turn/completed",
        data: { status: "completed", providerThreadId: "prov_stages_1" },
      },
    ];
    childEvents.set(threadId, [...existing, ...newEvents]);
    return { promptText, agentOnlyText };
  };

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("claude-code")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: {
      commands: async () => ({
        commands: [
          { name: "aif-implement", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-verify", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-fix", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-review", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-security-checklist", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
        ],
      }),
    },
    threads: {
      spawn: async (args) => {
        const idx = ++seqCounter;
        const threadId = `thr_stage_${idx}`;
        const inputBlocks = (args.input ?? []) as Array<{
          type: string;
          text?: string;
          visibility?: string;
        }>;
        const { promptText, agentOnlyText } = pushTurnEvents(
          threadId,
          "spawn",
          inputBlocks,
          `req_spawn_${idx}`,
        );
        spawnedCalls.push({
          threadId,
          promptText,
          agentOnlyText,
          args: args as unknown as Record<string, unknown>,
        });
        return makeThreadResponse({
          id: threadId,
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: args.environment?.type === "reuse" ? args.environment.environmentId : null,
          providerId: args.providerId,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async (args) => {
        const inputBlocks = (args.input ?? []) as Array<{
          type: string;
          text?: string;
          visibility?: string;
        }>;
        const { promptText, agentOnlyText } = pushTurnEvents(
          args.threadId,
          "send",
          inputBlocks,
          `req_send_${sendCalls.length + 1}`,
        );
        sendCalls.push({
          threadId: args.threadId,
          promptText,
          agentOnlyText,
          args: args as unknown as Record<string, unknown>,
        });
        return { accepted: true, turnId: `turn_send_${sendCalls.length}` } as never;
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_stages",
          parentThreadId: "thr_parent_stages",
          environmentId: "env_stages",
          providerId: "claude-code",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          const after = Number(afterSeq ?? "0");
          return (childEvents.get(threadId) ?? []).filter((e) => e.seq > after);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  setBbRuntimeAdapterDeps({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_stages",
      parentThreadId: "thr_parent_stages",
      environmentId: "env_stages",
      hostId: "host-local",
      rootPath: projectRoot,
    }),
    resolveStageSelection: () => ({
      providerId: "claude-code",
      model: "gpt-5.4",
    }),
  });

  t.after(() => {
    resetHandoffEnv();
    setBbRuntimeAdapterDeps(null);
    setHandoffHostClient(null);
    setHandoffLogSink(null);
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  return { sqlite, tmpRoot, projectRoot, project, spawnedCalls, sendCalls };
}

// ---------------------------------------------------------------------------
// planLayers.ts
// ---------------------------------------------------------------------------

test("planLayers computes dependency fan-out, implicit phase layers, and pending tasks", () => {
  const fanOutPlan = `
### Phase 1: Setup
- [ ] **Task 1: Scaffold package**

### Phase 2: Build
- [ ] **Task 2: Build component** (depends on 1)
- [ ] **Task 3: Add styles** (depends on 1)

### Phase 3: Verify
- [ ] **Task 4: Verify** (depends on 2, 3)
`;
  assert.deepEqual(computePlanLayers(fanOutPlan).layers, [[1], [2, 3], [4]]);

  const implicitPhasePlan = `
### Phase 1
- [ ] **Task 1: one**
- [ ] **Task 2: two**

### Phase 2
- [ ] **Task 3: three**
`;
  assert.deepEqual(computePlanLayers(implicitPhasePlan).layers, [[1, 2], [3]]);

  assert.ok(
    formatLayerSummary([[1], [2, 3], [4]]).includes("Layer 2 (parallel): tasks 2, 3"),
  );

  // Ignores non-checkbox headings and numbered checklists without Task keyword
  assert.deepEqual(
    computePlanLayers("### Task 1: Init\n**Depends on:** nothing\n### Task 2: UI").layers,
    [],
  );
  assert.deepEqual(
    computePendingPlanLayers("## Fix Steps\n1. [ ] Remove html\n2. [x] Remove css").layers,
    [],
  );

  // Heading-prefixed checkbox Task rows & [~] in-progress tasks
  const pendingMixed = `
### Phase 1
#### - [x] Task 1: Done base setup
#### - [~] Task 2: In progress (depends on 1)
#### - [ ] Task 3: Follow-up (depends on 2)
`;
  assert.deepEqual(computePendingPlanLayers(pendingMixed).layers, [[2], [3]]);
});

// ---------------------------------------------------------------------------
// planChecker.ts
// ---------------------------------------------------------------------------

test("planChecker helpers normalize fences and convert plain bullets locally", () => {
  assert.equal(normalizeMarkdownFence("```markdown\n## Plan\n- [ ] A\n```"), "## Plan\n- [ ] A");
  assert.equal(normalizeMarkdownFence("  ## Plan\n- [ ] A  "), "## Plan\n- [ ] A");
  assert.equal(hasChecklistItems("- [ ] Do thing"), true);
  assert.equal(hasChecklistItems("- [x] Done"), true);
  assert.equal(hasChecklistItems("- plain bullet"), false);

  assert.equal(
    countConvertibleBullets("- [ ] Already checkbox\n- Plain bullet item\n- Another plain item\n- ab"),
    2,
  );
  assert.equal(convertBulletsToCheckboxes("  - Indented"), "  - [ ] Indented");
  assert.equal(convertBulletsToCheckboxes("* Another"), "* [ ] Another");
  assert.equal(isPlanAlreadyChecklist("## Plan\n- [ ] A\n- [x] B"), true);
  assert.equal(isPlanAlreadyChecklist("- [ ] A\n- Plain bullet"), false);
  assert.equal(isPlanAlreadyChecklist("## Just a heading"), false);

  // Structured AI Factory plan: Settings, Requirements Reconciliation, indented task sub-bullets,
  // and Commit Plan must NOT be treated as convertible task bullets.
  const structuredPlan = [
    "# Implementation Plan: Demo",
    "",
    "## Settings",
    "- Testing: yes",
    "- Commit strategy: incremental",
    "- Development methodology: implementation-first",
    "",
    "## Tasks",
    "### Phase 1",
    "- [ ] Task 1: Implement core",
    "  - detail bullet one",
    "  - detail bullet two",
    "- [ ] Task 2: Add tests",
    "",
    "## Commit Plan",
    "- **Commit 1** (after tasks 1-2): `feat: demo`",
  ].join("\n");
  assert.equal(countConvertibleBullets(structuredPlan), 0);
  assert.equal(isPlanAlreadyChecklist(structuredPlan), true);
  assert.equal(convertBulletsToCheckboxes(structuredPlan), structuredPlan);

  // Structured AI Factory plan with top-level plain bullets in ## Tasks: only top-level task
  // bullets inside ## Tasks are converted; Settings, sub-bullets, and Commit Plan stay untouched.
  const structuredPlainTasks = structuredPlan.replace("- [ ] Task 1:", "- Task 1:");
  assert.equal(countConvertibleBullets(structuredPlainTasks), 1);
  assert.equal(isPlanAlreadyChecklist(structuredPlainTasks), false);
  const convertedStructured = convertBulletsToCheckboxes(structuredPlainTasks);
  assert.equal(convertedStructured, structuredPlan);
});

test("runPlanChecker normalizes mixed bullets locally without LLM and handles LLM fallback/fenced plans", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    { type: "ok", text: "I cannot help with that request." },
    { type: "ok", text: "```markdown\n## Custom\n- [ ] Step 1\n- [x] Step 2\n```" },
    { type: "ok", text: "## Fix\n- [ ] Patch bug\n- [x] Verify fix" },
  ]);

  // 1. Already checklist -> skips LLM
  const skipTask = await createTask({ projectId: project.id, title: "Skip", description: "D" });
  assert.ok(skipTask);
  setTaskFields(skipTask.id, { plan: "## Plan\n- [ ] Step 1\n- [x] Step 2" });
  await runPlanChecker(skipTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 0);

  // 2. Mixed bullets -> local normalization without LLM
  const localTask = await createTask({ projectId: project.id, title: "Local", description: "D" });
  assert.ok(localTask);
  setTaskFields(localTask.id, { plan: "## Plan\n- [ ] Checkbox item\n- Plain bullet item" });
  await runPlanChecker(localTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 0);
  assert.ok(findTaskById(localTask.id)?.plan?.includes("- [ ] Plain bullet item"));

  // 3. LLM returns non-plan -> local fallback converts bullets
  const fallbackTask = await createTask({ projectId: project.id, title: "Fallback", description: "D" });
  assert.ok(fallbackTask);
  setTaskFields(fallbackTask.id, { plan: "- Implement feature A\n- Write tests for A" });
  await runPlanChecker(fallbackTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 1);
  assert.ok(findTaskById(fallbackTask.id)?.plan?.includes("- [ ] Implement feature A"));

  // 4. Fenced markdown + custom planPath
  const customTask = await createTask({
    projectId: project.id,
    title: "CustomPath",
    description: "D",
    planPath: "docs/MY_PLAN.md",
  });
  assert.ok(customTask);
  setTaskFields(customTask.id, { plan: "## Custom\nStep 1 prose.\nStep 2 prose." });
  await runPlanChecker(customTask.id, projectRoot);
  assert.equal(fs.existsSync(path.join(projectRoot, "docs/MY_PLAN.md")), true);

  // 5. Fix task writes FIX_PLAN.md
  const fixTask = await createTask({
    projectId: project.id,
    title: "FixTask",
    description: "D",
    isFix: true,
  });
  assert.ok(fixTask);
  setTaskFields(fixTask.id, { plan: "## Fix\nPatch bug prose.\nVerify fix prose." });
  await runPlanChecker(fixTask.id, projectRoot);
  assert.equal(fs.existsSync(path.join(projectRoot, ".ai-factory/FIX_PLAN.md")), true);
});

// ---------------------------------------------------------------------------
// implementer.ts
// ---------------------------------------------------------------------------

test("runImplementer skips when all tasks are [x], syncs incomplete checklist, and runs REWORK REQUEST in a fresh session", async (t) => {
  const { project, projectRoot, spawnedCalls, sendCalls } = setupStageEnv(t, [
    // Sync task: implementation + checklist sync
    { type: "ok", text: "Implementation done" },
    { type: "ok", text: "## Fix Steps\n- [x] Task 1: Pending step\n- [x] Task 2: Done step" },
    // Standard session resume flow: run 1 (spawn) -> run 2 (send/resume) -> run 3 rework (spawn fresh!)
    { type: "ok", text: "First pass done" },
    { type: "ok", text: "Resumed pass done" },
    { type: "ok", text: "Rework done" },
  ]);

  // 1. All [x] and reworkRequested=false -> no-op
  const noopTask = await createTask({
    projectId: project.id,
    title: "Noop",
    description: "D",
    planPath: ".ai-factory/NOOP_PLAN.md",
  });
  assert.ok(noopTask);
  setTaskFields(noopTask.id, {
    plan: "## Plan\n- [x] Task 1: Done",
    reworkRequested: false,
  });
  await runImplementer(noopTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 0);
  assert.ok(findTaskById(noopTask.id)?.implementationLog?.includes("No pending tasks detected in plan"));

  // 2. Pending [ ] Task -> runs implementation + runChecklistSyncQuery
  const syncTask = await createTask({
    projectId: project.id,
    title: "Sync",
    description: "D",
    planPath: ".ai-factory/SYNC_PLAN.md",
  });
  assert.ok(syncTask);
  setTaskFields(syncTask.id, {
    plan: "## Fix Steps\n- [ ] Task 1: Pending step\n- [x] Task 2: Done step",
    reworkRequested: false,
  });
  await runImplementer(syncTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[1]!.promptText.includes("Update only checkbox states"));
  const syncedRow = findTaskById(syncTask.id);
  assert.ok(syncedRow?.implementationLog?.includes("Implementation done"));
  assert.ok(syncedRow?.implementationLog?.includes("Plan checklist auto-synced"));
  assert.ok(syncedRow?.plan?.includes("- [x] Task 1: Pending step"));

  // 3. Session resume vs REWORK REQUEST sessionReusePolicy: 'never'
  const reworkTask = await createTask({
    projectId: project.id,
    title: "Session & Rework",
    description: "D",
    useSubagents: false,
    planPath: ".ai-factory/REWORK_PLAN.md",
  });
  assert.ok(reworkTask);
  // Plain bullet plan (not parsed as Task nodes) so non-rework runs proceed
  setTaskFields(reworkTask.id, {
    plan: "Plan:\n- remove old code\n- update docs",
    reworkRequested: false,
  });

  // First standard run -> spawns thr_stage_3 and persists sessionId
  await runImplementer(reworkTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 3);
  assert.equal(sendCalls.length, 0);
  const storedSessionId = findTaskById(reworkTask.id)?.sessionId;
  assert.equal(storedSessionId, spawnedCalls[2]!.threadId);

  // Second standard run -> resumes existing child thread via threads.send
  await runImplementer(reworkTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 3);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0]!.threadId, storedSessionId);

  // Rework run -> must NOT resume stored session (sessionReusePolicy: 'never') -> spawns fresh thread!
  createTaskComment({
    taskId: reworkTask.id,
    author: "agent",
    message: "agent-msg",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  createTaskComment({
    taskId: reworkTask.id,
    author: "human",
    message: "first-human",
    createdAt: "2026-01-01T00:00:01.000Z",
  });
  createTaskComment({
    taskId: reworkTask.id,
    author: "human",
    message: "latest-human-rework",
    createdAt: "2026-01-01T00:00:02.000Z",
  });
  setTaskFields(reworkTask.id, {
    plan: "## Plan\n- [x] Task 1: Done",
    reworkRequested: true,
    useSubagents: true,
    reviewComments: "## Blocking Findings\n- [finding-1] code_review | Fix the retry path",
    autoReviewState: {
      strategy: "closure_first",
      iteration: 2,
      findings: [{ id: "finding-1", source: "code_review", text: "Fix the retry path" }],
    },
  });

  await runImplementer(reworkTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 4);
  assert.equal(sendCalls.length, 1, "REWORK REQUEST must NOT call threads.send/resume");
  const reworkCall = spawnedCalls[3]!;
  assert.ok(reworkCall.promptText.includes("REWORK REQUEST — THIS IS THE PRIMARY TASK"));
  assert.ok(reworkCall.promptText.includes("<<<REWORK_COMMENT"));
  assert.ok(reworkCall.promptText.includes("<<<FULL_REVIEW_COMMENTS"));
  assert.ok(reworkCall.promptText.includes("<<<BLOCKING_FINDINGS_SNAPSHOT"));
  assert.ok(reworkCall.promptText.includes("- [finding-1] code_review | Fix the retry path"));
  assert.ok(reworkCall.promptText.includes("message: latest-human-rework"));
  assert.equal(reworkCall.promptText.includes("message: first-human"), false);
  assert.equal(reworkCall.promptText.includes("message: agent-msg"), false);
  assert.ok(reworkCall.agentOnlyText.includes("REWORK MODE: A previously-completed task has been reopened."));
  assert.equal(findTaskById(reworkTask.id)?.reworkRequested, false);
});

test("runImplementer restores feature branch and detects missing branch or mid-run drift", async (t) => {
  let repoRef = "";
  const { project, projectRoot, spawnedCalls } = setupStageEnv(
    t,
    [
      { type: "ok", text: "Implementation done" },
      {
        type: "ok",
        text: "Drifted",
        onTurn: () => {
          runGit(repoRef, ["checkout", "main"]);
        },
      },
    ],
    { gitRepo: true },
  );
  repoRef = projectRoot;

  runGit(projectRoot, ["checkout", "-b", "feature/my-task"]);
  runGit(projectRoot, ["checkout", "main"]);

  // 1. Switches HEAD to task.branchName before running
  const branchTask = await createTask({ projectId: project.id, title: "Branch", description: "D" });
  assert.ok(branchTask);
  setTaskFields(branchTask.id, {
    plan: "## Plan\n- [ ] Do work",
    branchName: "feature/my-task",
  });
  await runImplementer(branchTask.id, projectRoot);
  assert.equal(runGit(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]), "feature/my-task");

  // 2. Throws BranchIsolationError(branch_missing) before spawning LLM
  runGit(projectRoot, ["checkout", "main"]);
  const missingTask = await createTask({ projectId: project.id, title: "MissingBranch", description: "D" });
  assert.ok(missingTask);
  setTaskFields(missingTask.id, {
    plan: "## Plan\n- [ ] Do work",
    branchName: "feature/never-existed",
  });
  const countBeforeMissing = spawnedCalls.length;
  await assert.rejects(
    () => runImplementer(missingTask.id, projectRoot),
    (err) => isBranchIsolationError(err) && err.kind === "branch_missing",
  );
  assert.equal(spawnedCalls.length, countBeforeMissing);

  // 3. Throws BranchIsolationError(branch_drift) if subagent switches HEAD mid-run
  const driftTask = await createTask({ projectId: project.id, title: "DriftBranch", description: "D" });
  assert.ok(driftTask);
  setTaskFields(driftTask.id, {
    plan: "## Plan\n- [ ] Do work",
    branchName: "feature/my-task",
  });
  await assert.rejects(
    () => runImplementer(driftTask.id, projectRoot),
    (err) => isBranchIsolationError(err) && err.kind === "branch_drift",
  );
});

test("runImplementer checklist sync refuses to mark tasks requiring a new test as [x] when only existing tests were run", async (t) => {
  let repoRef = "";
  const { project, projectRoot } = setupStageEnv(
    t,
    [
      // Case 1 (RU): implementer only ran existing tests (empty diff), sync agent tries to check [x]
      { type: "ok", text: "Запустил существующие smoke-тесты — все прошли успешно." },
      {
        type: "ok",
        text: "## План\n- [x] Task 1: Добавить smoke-тест для экспорта и запустить существующие",
      },
      // Case 2 (EN, requirement only in task.description): empty diff + sync agent tries to check [x]
      { type: "ok", text: "Existing smoke tests passed (4/4)." },
      { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
      // Case 3 (Partial plan): Task 1 edits src/export.ts, Task 2 requires new smoke test -> only Task 1 may flip to [x]
      {
        type: "ok",
        text: "Updated src/export.ts and ran existing smoke tests (all passed).",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRef, "src"), { recursive: true });
          fs.writeFileSync(path.join(repoRef, "src", "export.ts"), "export const ok = true;\n", "utf8");
        },
      },
      {
        type: "ok",
        text: "## Plan\n- [x] Task 1: Fix export header in src/export.ts\n- [x] Task 2: Add smoke test for export and run existing smoke tests",
      },
      // Case 4 (Positive control — untracked new smoke test created on disk): [x] allowed
      {
        type: "ok",
        text: "Created tests/export.smoke.test.ts and ran smoke tests.",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRef, "tests"), { recursive: true });
          fs.writeFileSync(
            path.join(repoRef, "tests", "export.smoke.test.ts"),
            "export const smoke = true;\n",
            "utf8",
          );
        },
      },
      { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
      // Case 5 (Positive control — committed new test file so working tree is clean): [x] allowed
      {
        type: "ok",
        text: "Committed tests/export-committed.smoke.test.ts and ran smoke tests.",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRef, "tests"), { recursive: true });
          fs.writeFileSync(
            path.join(repoRef, "tests", "export-committed.smoke.test.ts"),
            "export const committedSmoke = true;\n",
            "utf8",
          );
          runGit(repoRef, ["add", "tests/export-committed.smoke.test.ts"]);
          runGit(repoRef, ["commit", "-m", "test: add export smoke test", "--no-verify"]);
        },
      },
      { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
      // Case 6 (Positive control — read-only verification task with empty diff): [x] allowed
      { type: "ok", text: "Existing smoke tests passed (4/4)." },
      { type: "ok", text: "## Plan\n- [x] Task 1: Run existing smoke tests for the export endpoint" },
    ],
    { gitRepo: true },
  );
  repoRef = projectRoot;

  // Case 1 (RU)
  const ruTask = await createTask({
    projectId: project.id,
    title: "Smoke-тест для экспорта",
    description: "Добавить smoke-тест для экспорта и запустить существующие",
    planPath: ".ai-factory/PLAN_RU_SMOKE.md",
  });
  assert.ok(ruTask);
  setTaskFields(ruTask.id, {
    plan: "## План\n- [ ] Task 1: Добавить smoke-тест для экспорта и запустить существующие",
  });
  await runImplementer(ruTask.id, projectRoot);
  const ruRow = findTaskById(ruTask.id);
  assert.ok(
    ruRow?.plan?.includes("- [ ] Task 1: Добавить smoke-тест для экспорта и запустить существующие"),
    `Expected Russian test-creation item to remain unchecked, got:\n${ruRow?.plan}`,
  );
  assert.equal(ruRow?.plan?.includes("- [x] Task 1:"), false);
  assert.ok(
    ruRow?.implementationLog?.includes("kept item(s) unchecked without required new test changes"),
  );
  const ruPlanOnDisk = fs.readFileSync(path.join(projectRoot, ".ai-factory/PLAN_RU_SMOKE.md"), "utf8");
  assert.ok(ruPlanOnDisk.includes("- [ ] Task 1:"));

  // Case 2 (EN, requirement only in task.description)
  const enDescTask = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_EN_DESC.md",
  });
  assert.ok(enDescTask);
  setTaskFields(enDescTask.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(enDescTask.id, projectRoot);
  const enDescRow = findTaskById(enDescTask.id);
  assert.ok(enDescRow?.plan?.includes("- [ ] Task 1: Export endpoint coverage"));
  assert.equal(enDescRow?.plan?.includes("- [x] Task 1:"), false);

  // Case 3 (Partial plan: code change without test file keeps test task unchecked)
  const partialTask = await createTask({
    projectId: project.id,
    title: "Export fix and smoke test",
    description: "Fix export header and add smoke test for export",
    planPath: ".ai-factory/PLAN_PARTIAL.md",
  });
  assert.ok(partialTask);
  setTaskFields(partialTask.id, {
    plan: "## Plan\n- [ ] Task 1: Fix export header in src/export.ts\n- [ ] Task 2: Add smoke test for export and run existing smoke tests",
  });
  await runImplementer(partialTask.id, projectRoot);
  const partialRow = findTaskById(partialTask.id);
  assert.ok(partialRow?.plan?.includes("- [x] Task 1: Fix export header in src/export.ts"));
  assert.ok(
    partialRow?.plan?.includes(
      "- [ ] Task 2: Add smoke test for export and run existing smoke tests",
    ),
  );

  // Case 4 (Positive control: new untracked smoke test created)
  const createdTask = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_CREATED.md",
  });
  assert.ok(createdTask);
  setTaskFields(createdTask.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(createdTask.id, projectRoot);
  const createdRow = findTaskById(createdTask.id);
  assert.ok(createdRow?.plan?.includes("- [x] Task 1: Export endpoint coverage"));

  // Clean untracked files before Case 5
  runGit(projectRoot, ["clean", "-fd", "src", "tests"]);

  // Case 5 (Positive control: committed smoke test, clean worktree)
  const committedTask = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_COMMITTED.md",
  });
  assert.ok(committedTask);
  setTaskFields(committedTask.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(committedTask.id, projectRoot);
  const committedRow = findTaskById(committedTask.id);
  assert.ok(committedRow?.plan?.includes("- [x] Task 1: Export endpoint coverage"));

  // Case 6 (Positive control: pure verification task with empty diff)
  const verifyOnlyTask = await createTask({
    projectId: project.id,
    title: "Export verification",
    description: "Run existing smoke tests for the export endpoint",
    planPath: ".ai-factory/PLAN_VERIFY_ONLY.md",
  });
  assert.ok(verifyOnlyTask);
  setTaskFields(verifyOnlyTask.id, {
    plan: "## Plan\n- [ ] Task 1: Run existing smoke tests for the export endpoint",
  });
  await runImplementer(verifyOnlyTask.id, projectRoot);
  const verifyOnlyRow = findTaskById(verifyOnlyTask.id);
  assert.ok(
    verifyOnlyRow?.plan?.includes("- [x] Task 1: Run existing smoke tests for the export endpoint"),
  );
});

test("runImplementer checklist sync also guards test-creation tasks in non-git workspaces", async (t) => {
  const { project, projectRoot } = setupStageEnv(t, [
    { type: "ok", text: "Ran existing smoke tests: all passed." },
    { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
  ]);

  const task = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_NONGIT.md",
  });
  assert.ok(task);
  setTaskFields(task.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(task.id, projectRoot);
  const row = findTaskById(task.id);
  assert.ok(row?.plan?.includes("- [ ] Task 1: Export endpoint coverage"));
  assert.equal(row?.plan?.includes("- [x] Task 1:"), false);
});

// ---------------------------------------------------------------------------
// verifier.ts
// ---------------------------------------------------------------------------

function gateResult(gate: unknown): string {
  return `\n\n\`\`\`aif-gate-result\n${JSON.stringify(gate)}\n\`\`\``;
}

const PASSING_VERIFY = `Verification passed${gateResult({ status: "pass", blocking: false })}`;
const BLOCKING_VERIFY = `Verification failed${gateResult({
  status: "fail",
  blocking: true,
  blockers: ["missing regression test"],
  suggested_next: { command: "/aif-fix", reason: "fix the missing test" },
})}`;

test("runVerifier runs /aif-verify FAIL -> /aif-fix -> /aif-verify PASS remediation loop and blocks on fix failure or limit", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Loop 1: FAIL -> /aif-fix -> PASS
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "ok", text: "Added regression test" },
    { type: "ok", text: PASSING_VERIFY },
    // Loop 2: FAIL -> /aif-fix times out -> StageManualBlockError (never auto-retried)
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "error", httpStatus: 504, code: "timeout", message: "Fixer timed out" },
    // Loop 3: Exceeds maxFixAttempts=1 -> StageManualBlockError
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "ok", text: "Attempted fix 1" },
    { type: "ok", text: BLOCKING_VERIFY },
  ]);

  // 1. Remediation cycle succeeds
  const loopTask = await createTask({
    projectId: project.id,
    title: "Verify Loop",
    description: "D",
    useSubagents: false,
  });
  assert.ok(loopTask);
  setTaskFields(loopTask.id, { reviewComments: "Existing review" });

  await runVerifier(loopTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 3);
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-verify"));
  assert.ok(spawnedCalls[1]!.promptText.startsWith("/aif-fix"));
  assert.ok(spawnedCalls[1]!.promptText.includes("missing regression test"));
  assert.ok(spawnedCalls[2]!.promptText.startsWith("/aif-verify"));
  const loopReview = findTaskById(loopTask.id)?.reviewComments;
  assert.equal(
    loopReview,
    `Existing review\n\n## Verification\n\n${BLOCKING_VERIFY}\n\n## Verify remediation 1\n\nAdded regression test\n\n## Verification\n\n${PASSING_VERIFY}`,
  );

  // 2. Fixer timeout/failure -> StageManualBlockError -> blocked_external with retryAfter=null
  const fixFailTask = await createTask({
    projectId: project.id,
    title: "Fix Timeout",
    description: "D",
    useSubagents: false,
  });
  assert.ok(fixFailTask);
  const fixErr = await runVerifier(fixFailTask.id, projectRoot).catch((e: unknown) => e);
  assert.ok(fixErr instanceof StageManualBlockError);
  assert.ok(fixErr.blockedReason.includes("Automatic retry is disabled"));
  const recovery = classifyStageError({
    taskId: fixFailTask.id,
    stageLabel: "verify",
    sourceStatus: "verify",
    retryCount: 0,
    err: fixErr,
  });
  assert.equal(recovery.kind, "blocked_external");
  if (recovery.kind === "blocked_external") {
    assert.equal(recovery.retryAfter, null);
  }

  // 3. Remediation limit reached -> StageManualBlockError
  configureHandoffEnv({ AGENT_VERIFY_MAX_FIX_ATTEMPTS: "1" });
  const limitTask = await createTask({
    projectId: project.id,
    title: "Verify Limit",
    description: "D",
    useSubagents: false,
  });
  assert.ok(limitTask);
  await assert.rejects(
    () => runVerifier(limitTask.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("Remediation limit (1) reached"),
  );
});

test("runVerifier honors per-task verifyMaxFixAttempts override from Handoff UI settings (including 0 = no auto-fix)", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    { type: "ok", text: BLOCKING_VERIFY },
  ]);
  t.after(() => setHandoffRuntimeSettingsResolver(null));
  setHandoffRuntimeSettingsResolver({
    resolveVerifyMaxFixAttempts: () => 0,
  });

  const task = await createTask({
    projectId: project.id,
    title: "Zero Fix Limit",
    description: "D",
    useSubagents: false,
  });
  assert.ok(task);

  await assert.rejects(
    () => runVerifier(task.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("Remediation limit (0) reached"),
  );
  assert.equal(spawnedCalls.length, 1, "must not spawn /aif-fix when verifyMaxFixAttempts=0");
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-verify"));
});

// ---------------------------------------------------------------------------
// verifyStrategy: closure_after_second
// ---------------------------------------------------------------------------

function verifyReport(text: string, gate: Record<string, unknown>): MockReply {
  return { type: "ok", text: `${text}${gateResult(gate)}` };
}

function verifyFail(blockers: unknown[], extra: Record<string, unknown> = {}): MockReply {
  return verifyReport("Verification failed", {
    status: "fail",
    blocking: true,
    blockers,
    suggested_next: { command: "/aif-fix", reason: "fix" },
    ...extra,
  });
}

const FIXED: MockReply = { type: "ok", text: "Fixed" };

function blocker(id: string, summary: string) {
  return { id, severity: "error", file: "src/export.ts", summary };
}

/** Real pause and retry: the coordinator blocks the task, the owner's transition resumes it. */
async function setupClosureTask(
  t: test.TestContext,
  replies: MockReply[],
  maxFixAttempts = 1,
  strategy: "full" | "closure_after_second" | "unset" = "closure_after_second",
) {
  const env = setupStageEnv(t, replies);
  t.after(() => setHandoffRuntimeSettingsResolver(null));
  setHandoffRuntimeSettingsResolver({
    resolveVerifyMaxFixAttempts: () => maxFixAttempts,
    ...(strategy !== "unset" ? { resolveVerifyStrategy: () => strategy } : {}),
  });
  const task = await createTask({
    projectId: env.project.id,
    title: "Closure",
    description: "D",
    autoMode: true,
    skipReview: true,
    runPostVerify: true,
    useSubagents: false,
  });
  assert.ok(task);
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "verify", { plan: "# Plan\n- [x] Export endpoint" });
  const retry = () => {
    const blocked = findTaskById(task.id)!;
    assert.equal(blocked.status, "blocked_external");
    const resolved = resolveTaskAction(
      { ...blocked, assignees: [] },
      "retry_from_blocked",
      { participantId: null, actorKind: "anonymous" } as never,
    );
    assert.ok(resolved.ok, JSON.stringify(resolved));
    const { status, ...patch } = resolved.patch;
    updateTaskStatus(task.id, status, patch as never);
    assert.equal(findTaskById(task.id)?.status, "verify");
  };
  return { ...env, task, retry, prompts: () => env.spawnedCalls.map((c) => c.promptText) };
}

const CLOSURE_MARK = "CLOSURE-ONLY VERIFICATION";

test("closure_after_second: checks 1-2 are full, check 3 and later fixes get only what check 2 left open, across pause and retry_from_blocked", async (t) => {
  const first = blocker("task-1", "FIRST-CHECK finding");
  const alpha = blocker("task-2", "ALPHA finding");
  const beta = blocker("task-3", "BETA finding");
  const { task, retry, prompts } = await setupClosureTask(t, [
    verifyFail([first]), // check 1
    FIXED,
    verifyFail([alpha, beta]), // check 2 -> fix limit -> pause
    verifyFail([beta, blocker("new", "BRAND-NEW finding")], {
      closure: [
        { id: "V1", status: "closed", evidence: "src/export.ts:10" },
        { id: "V2", status: "open", evidence: "test fails" },
      ],
    }), // check 3
    FIXED,
    verifyFail([beta], { closure: [{ id: "V2", status: "open", evidence: "still fails" }] }), // check 4 -> pause
    verifyReport("Closed", {
      status: "pass",
      blocking: false,
      blockers: [],
      closure: [{ id: "V2", status: "closed", evidence: "npm test: 10 passed" }],
    }), // check 5
  ]);

  await pollAndProcess();
  assert.equal(prompts().length, 3);
  assert.ok(!prompts()[0]!.includes(CLOSURE_MARK));
  assert.ok(!prompts()[2]!.includes(CLOSURE_MARK), "check 2 must stay a full verification");

  retry();
  await pollAndProcess();
  const afterPause = prompts();
  assert.equal(afterPause.length, 6);

  const third = afterPause[3]!;
  assert.ok(third.startsWith("/aif-verify"));
  assert.ok(third.includes(`${CLOSURE_MARK} (check 3)`));
  assert.ok(third.includes("ALPHA finding") && third.includes("BETA finding"));
  assert.ok(!third.includes("FIRST-CHECK"), "findings of check 1 are not carried over");

  const fix = afterPause[4]!;
  assert.ok(fix.startsWith("/aif-fix"));
  assert.ok(fix.includes("BETA finding"));
  assert.ok(!fix.includes("ALPHA finding"), "the fixer must not get a closed finding");
  assert.ok(!fix.includes("BRAND-NEW"), "a new finding of a closure check is not a blocker");

  const fourth = afterPause[5]!;
  assert.ok(fourth.includes(`${CLOSURE_MARK} (check 4)`));
  assert.ok(fourth.includes("BETA finding") && !fourth.includes("ALPHA finding"));

  retry();
  await pollAndProcess();
  assert.equal(prompts().length, 7);
  assert.ok(prompts()[6]!.includes(`${CLOSURE_MARK} (check 5)`));
  const done = findTaskById(task.id)!;
  assert.equal(done.status, "done");
  assert.ok(done.reviewComments?.includes("BRAND-NEW finding"), "a new finding stays in the report");
  assert.ok(done.reviewComments?.includes("- V1: closed\n- V2: open"));
});

test("closure_after_second survives a return to the coder and starts over after re-planning", async (t) => {
  const { task, project, projectRoot, prompts } = await setupClosureTask(
    t,
    [
      verifyFail([blocker("a", "ALPHA finding")]),
      verifyFail([blocker("a", "ALPHA finding")]),
      verifyFail([], { closure: [] }),
      verifyFail([blocker("b", "BETA finding")]),
    ],
    0,
  );
  assert.ok(project);
  const verify = () => assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);

  await verify();
  updateTaskStatus(task.id, "implementing", { reworkRequested: true });
  updateTaskStatus(task.id, "verify", {});
  await verify();
  updateTaskStatus(task.id, "implementing", { reworkRequested: true });
  updateTaskStatus(task.id, "verify", {});
  await verify();
  assert.ok(!prompts()[1]!.includes(CLOSURE_MARK));
  assert.ok(prompts()[2]!.includes(`${CLOSURE_MARK} (check 3)`));

  updateTaskStatus(task.id, "planning", {});
  updateTaskStatus(task.id, "verify", {});
  await verify();
  assert.ok(!prompts()[3]!.includes(CLOSURE_MARK), "a new plan gets full verifications again");
});

test("closure_after_second never passes on an unanswered, contradictory or unproven item", async (t) => {
  const listed = [blocker("a", "ALPHA"), blocker("b", "BETA"), blocker("c", "GAMMA"), blocker("d", "DELTA")];
  const { task, projectRoot, prompts } = await setupClosureTask(
    t,
    [
      verifyFail(listed),
      verifyFail(listed),
      verifyReport("Looks fine", {
        status: "pass",
        blocking: false,
        blockers: [],
        closure: [
          { id: "V1", status: "closed", evidence: "src/a.ts:1" },
          { id: "V2", status: "closed", evidence: " " },
          { id: "V3", status: "closed", evidence: "src/c.ts:1" },
          { id: "V3", status: "open", evidence: "test fails" },
          { id: "V9", status: "closed", evidence: "unknown id" },
        ],
      }),
      { type: "ok", text: "No gate at all" },
      verifyReport("Looks fine", { status: "pass", blocking: false }),
    ],
    0,
  );
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);
  }
  for (const prompt of prompts().slice(3)) {
    assert.ok(prompt.includes(`${CLOSURE_MARK} (check 4)`), "a check without a gate is not counted");
    assert.ok(!prompt.includes("ALPHA"));
    for (const open of ["BETA", "GAMMA", "DELTA"]) assert.ok(prompt.includes(open), open);
  }
});

test("closure_after_second: blockers win over a contradicting closure answer", async (t) => {
  const closure = [
    { id: "V1", status: "closed", evidence: "tried, the test still fails" },
    { id: "V2", status: "closed", evidence: "src/b.ts:1" },
  ];
  const listed = [blocker("task-1", "ALPHA"), blocker("task-2", "BETA")];
  const { task, projectRoot, prompts } = await setupClosureTask(
    t,
    [
      verifyFail(listed),
      verifyFail(listed),
      verifyFail([], { closure }),
      verifyFail(["something is broken"], { closure }),
      verifyFail([blocker("V1", "ALPHA")], { closure }),
      verifyFail([blocker("task-1", "ALPHA")], { closure: closure.slice(0, 1) }),
      verifyFail([blocker("new", "NEW finding")], { closure }),
    ],
    0,
  );
  for (let i = 0; i < 6; i += 1) {
    await assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);
  }
  for (const prompt of prompts().slice(2, 5)) assert.ok(prompt.includes("ALPHA") && prompt.includes("BETA"));
  assert.ok(prompts()[5]!.includes("ALPHA") && !prompts()[5]!.includes("BETA"));
  await runVerifier(task.id, projectRoot);
  assert.ok(prompts()[6]!.includes("ALPHA"), "only a genuinely new finding does not block");
});

test("closure_after_second fixes the open items after a pass that did not answer them", async (t) => {
  const { task, projectRoot, prompts } = await setupClosureTask(
    t,
    [
      verifyFail([blocker("a", "ALPHA")]),
      FIXED,
      verifyFail([blocker("a", "ALPHA")]),
      FIXED,
      { type: "ok", text: PASSING_VERIFY },
      FIXED,
      verifyReport("Closed", {
        status: "pass",
        blocking: false,
        closure: [{ id: "V1", status: "closed", evidence: "src/a.ts:1" }],
      }),
    ],
    5,
  );
  await runVerifier(task.id, projectRoot);
  assert.equal(prompts().length, 7);
  assert.ok(prompts()[5]!.startsWith("/aif-fix") && prompts()[5]!.includes("ALPHA"));
});

test("closure_after_second: a coder rework from Verify gets only the open items", async (t) => {
  const { task, projectRoot, prompts } = await setupClosureTask(
    t,
    [
      verifyFail([blocker("a", "ALPHA"), blocker("b", "BETA")]),
      verifyFail([blocker("a", "ALPHA"), blocker("b", "BETA")]),
      verifyFail([blocker("V2", "BETA"), blocker("n", "BRAND-NEW")], {
        closure: [{ id: "V1", status: "closed", evidence: "src/a.ts:1" }],
      }),
      { type: "ok", text: "Reworked" },
    ],
    0,
  );
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);
  }
  updateTaskStatus(task.id, "implementing", { reworkRequested: true });
  await runImplementer(task.id, projectRoot);
  const rework = prompts()[3]!;
  assert.ok(rework.includes("REWORK REQUEST") && rework.includes("BETA"));
  assert.ok(!rework.includes("ALPHA") && !rework.includes("BRAND-NEW"));
});

for (const via of ["full strategy", "review"] as const) {
  test(`closure_after_second: the coder gets the usual comments, not the frozen list, after ${via}`, async (t) => {
    const { task, projectRoot, prompts } = await setupClosureTask(
      t,
      [verifyFail([blocker("a", "ALPHA")]), verifyFail([blocker("a", "ALPHA")]), { type: "ok", text: "Reworked" }],
      0,
    );
    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);
    }
    if (via === "review") updateTaskStatus(task.id, "review");
    else setHandoffRuntimeSettingsResolver({ resolveVerifyMaxFixAttempts: () => 0, resolveVerifyStrategy: () => "full" });
    updateTaskStatus(task.id, "implementing", { reworkRequested: true, reviewComments: "USUAL-COMMENTS" });
    await runImplementer(task.id, projectRoot);
    const rework = prompts()[2]!;
    assert.ok(rework.includes("USUAL-COMMENTS"));
    assert.ok(!rework.includes("Only the findings Verify still has open"));
  });
}

test("a full verification in between drops the frozen list", async (t) => {
  const { task, projectRoot, prompts } = await setupClosureTask(
    t,
    [verifyFail([blocker("a", "ALPHA")]), verifyFail([blocker("a", "ALPHA")]), verifyFail([blocker("b", "BETA")]), verifyFail([blocker("b", "BETA")])],
    0,
  );
  const verify = () => assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);
  const use = (strategy: "full" | "closure_after_second") =>
    setHandoffRuntimeSettingsResolver({ resolveVerifyMaxFixAttempts: () => 0, resolveVerifyStrategy: () => strategy });
  await verify();
  await verify();
  use("full");
  await verify();
  use("closure_after_second");
  await verify();
  assert.ok(prompts().every((p) => !p.includes(CLOSURE_MARK)));
});

test("closure_after_second keeps verifying in full until a blocking check names its findings", async (t) => {
  const { task, projectRoot, prompts } = await setupClosureTask(
    t,
    [verifyFail([]), verifyFail([]), verifyFail([blocker("a", "ALPHA")]), verifyFail([])],
    0,
  );
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);
  }
  assert.deepEqual(prompts().map((p) => p.includes(CLOSURE_MARK)), [false, false, false, true]);
});

test("closure_after_second starts a new count after Verify passes", async (t) => {
  const { task, projectRoot, prompts } = await setupClosureTask(t, [
    verifyFail([blocker("a", "ALPHA")]),
    FIXED,
    { type: "ok", text: PASSING_VERIFY },
    verifyFail([blocker("b", "BETA")]),
    FIXED,
    { type: "ok", text: PASSING_VERIFY },
  ]);
  await runVerifier(task.id, projectRoot);
  await runVerifier(task.id, projectRoot);
  assert.equal(prompts().length, 6);
  assert.ok(prompts().every((p) => !p.includes(CLOSURE_MARK)));
});

for (const strategy of ["full", "unset"] as const) {
  test(`verifyStrategy ${strategy} keeps every verification full and stores nothing`, async (t) => {
    const fail = verifyFail([blocker("a", "ALPHA finding")]);
    const { task, projectRoot, prompts, sqlite } = await setupClosureTask(
      t,
      [fail, fail, fail, fail],
      0,
      strategy,
    );
    for (let i = 0; i < 4; i += 1) {
      await assert.rejects(() => runVerifier(task.id, projectRoot), StageManualBlockError);
      assert.deepEqual(sqlite.prepare("SELECT * FROM aifh_verify_closure").all(), []);
    }
    assert.equal(new Set(prompts()).size, 1, "all prompts are identical");
    assert.ok(!prompts()[0]!.includes(CLOSURE_MARK));
  });
}

// ---------------------------------------------------------------------------
// reviewer.ts
// ---------------------------------------------------------------------------

test("runReviewer preserves existing Verification history and formats structured or legacy review comments", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Task 1: structured review + structured security with existing Verification history
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- verify advisory remains visible\n\n## Previous Findings\n- none",
    },
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none",
    },
    // Task 1b: rework iteration 2 responses
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none",
    },
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none",
    },
    // Task 2: unstructured fallback
    { type: "ok", text: "Review OK" },
    { type: "ok", text: "Security OK" },
  ]);

  const verificationHistory = [
    '## Verification\n\nBlocking report\n\n```aif-gate-result\n{"status":"fail","blocking":true}\n```',
    "## Verify remediation 1\n\nAdded missing test",
    '## Verification\n\nVerification passed with advisory\n\n```aif-gate-result\n{"status":"warn","blocking":false}\n```',
  ].join("\n\n");

  const structuredTask = await createTask({
    projectId: project.id,
    title: "Structured Reviewer",
    description: "D",
    useSubagents: false,
  });
  assert.ok(structuredTask);
  setTaskFields(structuredTask.id, {
    implementationLog: "Implemented",
    reviewComments: verificationHistory,
  });

  await runReviewer(structuredTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-review"));
  assert.ok(spawnedCalls[1]!.promptText.startsWith("/aif-security-checklist"));

  const updatedStructured = findTaskById(structuredTask.id);
  assert.ok(updatedStructured?.reviewComments?.includes("## Auto Review Metadata"));
  assert.ok(updatedStructured?.reviewComments?.includes("## Verification"));
  assert.ok(updatedStructured?.reviewComments?.includes("Verification passed with advisory"));
  assert.ok(updatedStructured?.reviewComments?.includes(verificationHistory));
  const parsedStructured = parseStructuredReviewComments(updatedStructured?.reviewComments ?? null);
  assert.ok(parsedStructured, "runReviewer structured output with Verification tail must parse cleanly");
  assert.equal(parsedStructured.strategy, "closure_first");
  assert.equal(parsedStructured.blockingFindings.length, 0);
  assert.equal(parsedStructured.advisories.length, 1);

  // Rework iteration (iteration 2) passes Previous Findings IDs and closure-first rework guidance
  const prevId = createAutoReviewFindingId("code_review", "Fix null dereference");
  const reworkTask = await createTask({
    projectId: project.id,
    title: "Rework Reviewer",
    description: "D",
    useSubagents: false,
  });
  assert.ok(reworkTask);
  setTaskFields(reworkTask.id, {
    implementationLog: "Fixed null dereference",
    reviewIterationCount: 1,
    autoReviewState: {
      strategy: "closure_first",
      iteration: 1,
      findings: [{ id: prevId, source: "code_review", text: "Fix null dereference" }],
    },
  });
  await runReviewer(reworkTask.id, projectRoot);
  assert.ok(spawnedCalls[2]!.promptText.includes(`[${prevId}] Fix null dereference`));
  assert.ok(spawnedCalls[2]!.promptText.includes("Closure-first rework check (iteration 2)"));

  // Unstructured sidecars fall back to legacy headings while still running both sidecars
  const legacyTask = await createTask({
    projectId: project.id,
    title: "Legacy Reviewer",
    description: "D",
    useSubagents: true,
  });
  assert.ok(legacyTask);
  handoffTaskExecution({
    taskId: legacyTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: legacyTask.ownershipRevision,
    expectedExecutionOwner: "ai",
    expectedStatus: legacyTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  setTaskFields(legacyTask.id, { implementationLog: "Implemented" });

  await runReviewer(legacyTask.id, projectRoot);
  const updatedLegacy = findTaskById(legacyTask.id);
  assert.ok(updatedLegacy?.reviewComments?.includes("## Code Review\n\nReview OK"));
  assert.ok(updatedLegacy?.reviewComments?.includes("## Security Audit\n\nSecurity OK"));
});

test("coordinator preserves autoReviewState across implementing -> review rework and converges via structured closure_first gate", async (t) => {
  assert.equal(handoffEnvSource().AGENT_AUTO_REVIEW_STRATEGY, "closure_first");

  const prevBlocker = {
    id: createAutoReviewFindingId("code_review", "Fix strict CSV raw check"),
    source: "code_review" as const,
    text: "Fix strict CSV raw check",
  };

  const { project, spawnedCalls } = setupStageEnv(t, [
    // 1. implementer rework completes
    { type: "ok", text: "Fixed strict CSV raw check and added regression tests." },
    // 2. code reviewer marks previous blocker resolved and reports no new blockers
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        `- [${prevBlocker.id}] resolved | Verified raw category and tags before trim`,
      ].join("\n"),
    },
    // 3. security auditor reports no findings
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        "- none",
      ].join("\n"),
    },
  ]);

  const task = await createTask({
    projectId: project.id,
    title: "Rework Preserves AutoReviewState",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
    runPostVerify: false,
  });
  assert.ok(task);
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "implementing", {
    plan: "# Plan\n- [x] Fix strict CSV raw check",
    reworkRequested: true,
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    autoReviewState: {
      strategy: "closure_first",
      iteration: 1,
      findings: [prevBlocker],
    },
  });

  await pollAndProcess();
  const afterPoll = findTaskById(task.id);
  assert.ok(afterPoll);
  assert.equal(afterPoll.status, "done");
  assert.equal(afterPoll.autoReviewState, null);
  assert.equal(spawnedCalls.length, 3, "implementer + reviewer + security only (0 fallback review-gate)");
  assert.ok(
    spawnedCalls[1]!.promptText.includes(`[${prevBlocker.id}] ${prevBlocker.text}`),
    "reviewer must receive persisted Previous Findings ID after implementer finishes",
  );
  assert.ok(
    spawnedCalls[1]!.promptText.includes("Closure-first rework check (iteration 2)"),
    "reviewer must receive closure-first rework instruction on iteration 2",
  );
  const comments = listTaskComments(task.id);
  assert.ok(comments.some((c) => c.message.includes("Parser mode: structured")));
  assert.ok(comments.some((c) => c.message.includes("Outcome: success")));
});

test("runReviewer and handleAutoReviewGate honor per-task runSecurityAudit=false and reviewStrategy=full_re_review overrides", async (t) => {
  const prevId = createAutoReviewFindingId("code_review", "Fix edge case A");
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Task 1: runSecurityAudit=false -> only code review sidecar spawns
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        "- none",
      ].join("\n"),
    },
    // Task 2: reviewStrategy=full_re_review override -> new blocker after resolving old one still triggers rework_requested
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- New blocker discovered on full re-review",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        `- [${prevId}] resolved | Fixed edge case A`,
      ].join("\n"),
    },
  ]);

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });

  // 1. Security audit disabled -> only 1 sidecar call, structured gate still passes cleanly
  const noSecTask = await createTask({
    projectId: project.id,
    title: "Review Without Security Audit",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
  });
  assert.ok(noSecTask);
  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "closure_first", runSecurityAudit: false }),
  });

  await runReviewer(noSecTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 1, "security audit sidecar must be skipped when runSecurityAudit=false");
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-review"));
  const noSecAfter = findTaskById(noSecTask.id);
  const parsedNoSec = parseStructuredReviewComments(noSecAfter?.reviewComments ?? null);
  assert.ok(parsedNoSec);
  assert.equal(parsedNoSec.strategy, "closure_first");
  assert.equal(parsedNoSec.blockingFindings.length, 0);
  const noSecGate = await handleAutoReviewGate({ taskId: noSecTask.id, projectRoot });
  assert.ok(noSecGate);
  assert.equal(noSecGate.status, "accepted");
  assert.equal(noSecGate.metrics.parserMode, "structured");

  // 2. Per-task reviewStrategy='full_re_review' overrides default closure_first
  const fullReviewTask = await createTask({
    projectId: project.id,
    title: "Full Re-Review Override",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
  });
  assert.ok(fullReviewTask);
  setTaskFields(fullReviewTask.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    autoReviewState: {
      strategy: "full_re_review",
      iteration: 1,
      findings: [{ id: prevId, source: "code_review", text: "Fix edge case A" }],
    },
  });
  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "full_re_review", runSecurityAudit: false }),
  });

  await runReviewer(fullReviewTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[1]!.promptText.includes("Auto-review strategy: full_re_review"));
  assert.equal(
    spawnedCalls[1]!.promptText.includes("Closure-first rework check"),
    false,
    "full_re_review must not inject closure_first rework note",
  );
  const fullReviewGate = await handleAutoReviewGate({ taskId: fullReviewTask.id, projectRoot });
  assert.ok(fullReviewGate);
  assert.equal(fullReviewGate.status, "rework_requested");
  assert.equal(fullReviewGate.metrics.strategy, "full_re_review");
  assert.equal(fullReviewGate.metrics.parserMode, "structured");
});

test("search_then_close runs full_re_review on rounds 1..N-1 and switches to closure_first on final round N", async (t) => {
  const prev1 = createAutoReviewFindingId("code_review", "Bug from round 1");
  const prev2 = createAutoReviewFindingId("code_review", "Bug from round 2");
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Round 2 of 3 (2 < 3 -> full_re_review): old bug resolved, new bug discovered -> triggers rework_requested
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- Bug from round 2",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        `- [${prev1}] resolved | Fixed round 1 bug`,
      ].join("\n"),
    },
    // Round 3 of 3 (3 >= 3 -> closure_first): round 2 bug resolved, no new blockers -> accepted -> done
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- Minor edge-case hardening",
        "",
        "## Previous Findings",
        `- [${prev2}] resolved | Fixed round 2 bug`,
      ].join("\n"),
    },
  ]);

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });

  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "search_then_close", runSecurityAudit: false }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "Search Then Close Task",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
  });
  assert.ok(task);

  // Round 2 of 3: full_re_review active
  setTaskFields(task.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    autoReviewState: {
      strategy: "full_re_review",
      iteration: 1,
      findings: [{ id: prev1, source: "code_review", text: "Bug from round 1" }],
    },
  });
  await runReviewer(task.id, projectRoot);
  assert.ok(spawnedCalls[0]!.promptText.includes("Auto-review strategy: full_re_review"));
  const round2Gate = await handleAutoReviewGate({ taskId: task.id, projectRoot });
  assert.ok(round2Gate);
  assert.equal(round2Gate.status, "rework_requested");
  assert.equal(round2Gate.metrics.strategy, "full_re_review");
  assert.equal(round2Gate.metrics.parserMode, "structured");

  // Round 3 of 3: automatically switches to closure_first
  setTaskFields(task.id, {
    reviewIterationCount: 2,
    maxReviewIterations: 3,
    autoReviewState: round2Gate.autoReviewState,
  });
  await runReviewer(task.id, projectRoot);
  assert.ok(spawnedCalls[1]!.promptText.includes("Auto-review strategy: closure_first"));
  assert.ok(spawnedCalls[1]!.promptText.includes("Closure-first rework check (iteration 3)"));
  const round3Gate = await handleAutoReviewGate({ taskId: task.id, projectRoot });
  assert.ok(round3Gate);
  assert.equal(round3Gate.status, "accepted");
  assert.equal(round3Gate.metrics.strategy, "closure_first");
  assert.equal(round3Gate.metrics.parserMode, "structured");
});

test("coordinator rework_requested with auto-queue commit gate disabled keeps autoQueueCommitStatus null through done", async (t) => {
  const findingId = createAutoReviewFindingId("code_review", "Fix missing validation in handler.ts");
  const { project } = setupStageEnv(
    t,
    [
      // 1. Round 1 code review finds a blocking bug -> rework_requested
      {
        type: "ok",
        text: [
          "## Blocking Findings",
          "- Fix missing validation in handler.ts",
          "",
          "## Advisories",
          "- none",
          "",
          "## Previous Findings",
          "- none",
        ].join("\n"),
      },
      // 2. Round 2 implementer rework
      {
        type: "ok",
        text: "Fixed validation in handler.ts",
      },
      // 3. Round 2 code review resolves finding -> accepted -> done
      {
        type: "ok",
        text: [
          "## Blocking Findings",
          "- none",
          "",
          "## Advisories",
          "- none",
          "",
          "## Previous Findings",
          `- [${findingId}] resolved | Verified validation fix`,
        ].join("\n"),
      },
    ],
  );

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });
  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "closure_first", runSecurityAudit: false }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "Rework must not leave stale pending commit",
    description: "Verify coordinator rework_requested -> done commit status",
    autoMode: true,
    useSubagents: false,
    runPostVerify: false,
    maxReviewIterations: 3,
  });
  assert.ok(task);
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "review", {
    plan: "# Plan\n- [x] Implement handler",
  });

  // First poll: review finds blocker -> rework_requested -> implementing (and auto-runs round 2 -> done or stops at implementing)
  await pollAndProcess();
  let current = findTaskById(task.id)!;
  if (current.status === "implementing") {
    assert.equal(current.autoQueueCommitStatus, null, "rework_requested must not set pending when commit gate is disabled");
    await pollAndProcess();
    current = findTaskById(task.id)!;
  }
  assert.equal(current.status, "done");
  assert.equal(current.autoQueueCommitStatus, null, "done task after rework must not carry stale pending commit status");
  const actions = computePermittedActionsForTask(current);
  assert.ok(actions.includes("approve_done"), `expected approve_done in ${actions.join(",")}`);
  assert.ok(actions.includes("request_changes"));
});
