import { appendTaskActivityLog, findTaskById, getAutoQueueMode, setTaskFields } from "@aif/data";
import { createRuntimeWorkflowSpec, UsageSource } from "@aif/runtime";
import {
  assertCurrentBranch,
  buildCommitPrompt,
  countCommitsBetween,
  describeDirtyWorkingTree,
  getHeadCommitSha,
  isGitRepo,
  logger,
  restorePersistedBranch,
} from "@aif/shared";
import { executeSubagentQuery } from "./subagentQuery.js";
import { StageManualBlockError } from "./stageErrorHandler.js";
import { notifyTaskBroadcast } from "./notifier.js";
import { getProjectConfigRefusal } from "../seam/host-config.js";
import { resolveGitOverride } from "../seam/settings-overlay.js";

const log = logger("auto-queue-commit");
const PROJECT_SCOPE_APPEND =
  "Project scope rule: work strictly inside the current working directory. " +
  "Do not inspect or modify parent or sibling directories.";

export type AutoQueueCommitOutcome =
  | { status: "not_required" | "not_applicable" | "no_changes"; commitSha: null }
  | { status: "committed"; commitSha: string };

function recordCommitOutcome(
  taskId: string,
  outcome:
    | { status: "committed"; commitSha: string }
    | { status: "no_changes" | "not_applicable"; commitSha: null },
): void {
  const completedAt = new Date().toISOString();
  setTaskFields(taskId, {
    autoQueueCommitStatus: outcome.status,
    commitSha: outcome.commitSha,
    autoQueueCommitError: null,
    autoQueueCommitCompletedAt: completedAt,
    updatedAt: completedAt,
  });
  appendTaskActivityLog(
    taskId,
    outcome.status === "committed"
      ? `[${completedAt}] [auto-queue-commit] Commit verified: ${outcome.commitSha}`
      : `[${completedAt}] [auto-queue-commit] ${outcome.status}`,
  );
  void notifyTaskBroadcast(taskId, "task:updated", {});
  log.info(
    { taskId, status: outcome.status, commitSha: outcome.commitSha },
    "Auto-queue commit gate completed",
  );
}

function blockForCommitFailure(taskId: string, reason: string, err?: unknown): never {
  const failedAt = new Date().toISOString();
  setTaskFields(taskId, {
    autoQueueCommitStatus: "failed",
    commitSha: null,
    autoQueueCommitError: reason,
    autoQueueCommitCompletedAt: null,
    updatedAt: failedAt,
  });
  appendTaskActivityLog(taskId, `[${failedAt}] [auto-queue-commit] Failed: ${reason}`);
  void notifyTaskBroadcast(taskId, "task:updated", {});
  log.error({ taskId, err, reason }, "Auto-queue commit gate failed");
  throw Object.assign(new StageManualBlockError(reason), { cause: err });
}

async function isVerifiedSingleCommit(
  projectRoot: string,
  beforeSha: string | null,
  afterSha: string | null,
): Promise<boolean> {
  if (!afterSha || afterSha === beforeSha) return false;
  if (!beforeSha) return true;
  return (await countCommitsBetween(projectRoot, beforeSha, afterSha)) === 1;
}

function reconcileCleanTree(input: {
  taskId: string;
  projectRoot: string;
  baseSha: string | null;
  currentSha: string | null;
}): AutoQueueCommitOutcome {
  const { taskId, projectRoot, baseSha, currentSha } = input;
  if (currentSha && currentSha !== baseSha) {
    recordCommitOutcome(taskId, { status: "committed", commitSha: currentSha });
    return { status: "committed", commitSha: currentSha };
  }
  recordCommitOutcome(taskId, { status: "no_changes", commitSha: null });
  log.debug({ taskId, projectRoot }, "Auto-queue commit skipped because work tree is clean");
  return { status: "no_changes", commitSha: null };
}

export async function ensureAutoQueueTaskCommit(input: {
  taskId: string;
  projectRoot: string;
  abortSignal?: AbortSignal;
}): Promise<AutoQueueCommitOutcome> {
  const throwIfAborted = () => {
    if (input.abortSignal?.aborted) {
      const err = new Error("Auto-queue commit aborted because task was stopped.");
      err.name = "AbortError";
      throw err;
    }
  };
  throwIfAborted();
  const task = findTaskById(input.taskId);
  if (!task) {
    throw new StageManualBlockError(`Auto-queue commit failed: task ${input.taskId} not found.`);
  }
  if (task.executionOwner !== "ai") {
    if (task.autoQueueCommitStatus === "pending" || task.autoQueueCommitStatus === "running") {
      setTaskFields(task.id, { autoQueueCommitStatus: null, updatedAt: new Date().toISOString() });
      void notifyTaskBroadcast(task.id, "task:updated", {});
    }
    log.debug(
      { taskId: task.id, executionOwner: task.executionOwner },
      "Auto-queue commit skipped for human-owned task",
    );
    return { status: "not_required", commitSha: null };
  }

  if (task.autoQueueCommitStatus === "committed" && task.commitSha) {
    return { status: "committed", commitSha: task.commitSha };
  }
  if (
    task.autoQueueCommitStatus === "no_changes" ||
    task.autoQueueCommitStatus === "not_applicable"
  ) {
    return { status: task.autoQueueCommitStatus, commitSha: null };
  }

  // Without the config the git settings are unknown: it may forbid commits, so do not guess.
  const configRefusal = await getProjectConfigRefusal(input.projectRoot);
  throwIfAborted();
  if (configRefusal) throw new StageManualBlockError(configRefusal);

  const gitOverride = await resolveGitOverride({
    taskId: task.id,
    projectRoot: input.projectRoot,
  });
  throwIfAborted();
  if (gitOverride && !gitOverride.enabled) {
    if (task.autoQueueCommitStatus === "pending" || task.autoQueueCommitStatus === "running") {
      recordCommitOutcome(task.id, { status: "not_applicable", commitSha: null });
    }
    return { status: "not_applicable", commitSha: null };
  }
  const uiAutoCommit = Boolean(gitOverride && gitOverride.enabled && gitOverride.commitMode !== "none");
  const autoQueueEnabled = getAutoQueueMode(task.projectId);
  if (!autoQueueEnabled && !uiAutoCommit && task.autoQueueCommitStatus == null) {
    return { status: "not_required", commitSha: null };
  }

  const executionRoot = task.worktreePath ?? input.projectRoot;
  if (!(await isGitRepo(executionRoot))) {
    throwIfAborted();
    recordCommitOutcome(task.id, { status: "not_applicable", commitSha: null });
    return { status: "not_applicable", commitSha: null };
  }
  throwIfAborted();

  if (task.branchName && !task.isFix) {
    await restorePersistedBranch({
      projectRoot: executionRoot,
      taskId: task.id,
      persistedBranchName: task.branchName,
    });
    throwIfAborted();
  }

  const currentSha = await getHeadCommitSha(executionRoot);
  throwIfAborted();
  const baseSha = task.autoQueueCommitBaseSha ?? currentSha;
  if (task.autoQueueCommitStatus == null || task.autoQueueCommitBaseSha == null) {
    setTaskFields(task.id, {
      autoQueueCommitStatus: task.autoQueueCommitStatus ?? "pending",
      autoQueueCommitBaseSha: baseSha,
      commitSha: null,
      autoQueueCommitError: null,
      autoQueueCommitCompletedAt: null,
      updatedAt: new Date().toISOString(),
    });
    void notifyTaskBroadcast(task.id, "task:updated", {});
  }

  const dirtyBefore = await describeDirtyWorkingTree(executionRoot);
  throwIfAborted();
  log.info(
    {
      taskId: task.id,
      projectId: task.projectId,
      executionRoot,
      baseSha,
      currentSha,
      dirty: Boolean(dirtyBefore),
    },
    "Evaluating auto-queue commit gate",
  );

  if (!dirtyBefore) {
    return reconcileCleanTree({
      taskId: task.id,
      projectRoot: executionRoot,
      baseSha,
      currentSha,
    });
  }

  setTaskFields(task.id, {
    autoQueueCommitStatus: "running",
    autoQueueCommitError: null,
    updatedAt: new Date().toISOString(),
  });
  void notifyTaskBroadcast(task.id, "task:updated", {});

  const shouldPush = gitOverride?.commitMode === "commit_and_push";
  const prompt = buildCommitPrompt(shouldPush);
  const workflowSpec = createRuntimeWorkflowSpec({
    workflowKind: "commit",
    prompt,
    fallbackSlashCommand: "/aif-commit",
    sessionReusePolicy: "never",
    systemPromptAppend: PROJECT_SCOPE_APPEND,
  });

  let runtimeError: unknown;
  try {
    const executionBoundaryTask = findTaskById(task.id);
    if (!executionBoundaryTask || executionBoundaryTask.executionOwner !== "ai") {
      if (
        executionBoundaryTask &&
        (executionBoundaryTask.autoQueueCommitStatus === "pending" ||
          executionBoundaryTask.autoQueueCommitStatus === "running")
      ) {
        setTaskFields(task.id, { autoQueueCommitStatus: null, updatedAt: new Date().toISOString() });
        void notifyTaskBroadcast(task.id, "task:updated", {});
      }
      log.warn(
        {
          taskId: task.id,
          executionOwner: executionBoundaryTask?.executionOwner ?? null,
        },
        "Auto-queue commit aborted at ownership boundary",
      );
      return { status: "not_required", commitSha: null };
    }
    await executeSubagentQuery({
      taskId: task.id,
      projectRoot: executionRoot,
      agentName: "aif-commit",
      prompt,
      profileMode: "task",
      workflowSpec,
      workflowKind: "commit",
      fallbackSlashCommand: "/aif-commit",
      sessionReusePolicy: "never",
      systemPromptAppend: PROJECT_SCOPE_APPEND,
      usageSource: UsageSource.COMMIT,
    });
  } catch (err) {
    runtimeError = err;
  }
  throwIfAborted();

  if (task.branchName && !task.isFix) {
    try {
      await assertCurrentBranch(executionRoot, task.branchName);
    } catch (err) {
      throwIfAborted();
      return blockForCommitFailure(
        task.id,
        "Auto-queue commit changed the task branch. Restore the task branch and retry.",
        err,
      );
    }
  }
  throwIfAborted();

  const afterSha = await getHeadCommitSha(executionRoot);
  const dirtyAfter = await describeDirtyWorkingTree(executionRoot);
  throwIfAborted();
  const commitVerified =
    Boolean(afterSha) &&
    !dirtyAfter &&
    (await isVerifiedSingleCommit(executionRoot, currentSha, afterSha));

  if (commitVerified && afterSha) {
    recordCommitOutcome(task.id, { status: "committed", commitSha: afterSha });
    return { status: "committed", commitSha: afterSha };
  }

  const reason = runtimeError
    ? "Auto-queue commit runtime failed before a clean commit was verified. Inspect agent logs and retry."
    : dirtyAfter
      ? "Auto-queue commit left uncommitted changes. Inspect the work tree and retry."
      : "Auto-queue commit did not create exactly one commit. Inspect agent logs and retry.";
  return blockForCommitFailure(task.id, reason, runtimeError);
}
