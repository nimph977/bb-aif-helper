import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExperimentalHostRpcHandlers } from "@get-bb/plugin-sdk";
import {
  assertCurrentBranch,
  assertWorkingTreeClean,
  branchExists,
  buildTaskWorktreePath,
  countCommitsBetween,
  describeDirtyWorkingTree,
  ensureFeatureBranch,
  ensureTaskWorktree,
  getCurrentBranch,
  getHeadCommitSha,
  isBranchIsolationError,
  isGitRepo,
  projectSupportsTaskWorktrees,
  projectUsesSharedBranchIsolation,
  restorePersistedBranch,
  validateBranchName,
  workingTreeClean,
} from "../shared/gitIsolation.js";
import { clearProjectConfigCache, getProjectConfig } from "../shared/projectConfig.js";
import { getCanonicalPlanPath } from "../shared/planFile.js";
import { writeHandoffLog } from "./log-sink.js";
import {
  AIF_DIR,
  assertAifConfigAllowed,
  isRefusedAifLink,
  isStrictlyInsideRoot,
  locateAifPath,
  type TrustedAifDirs,
} from "./trusted-aif-dir.js";
import type {
  DirtyFileEntry,
  HwaError,
  HwaHostContract,
  HwaMethodName,
  HwaResult,
} from "./host-contract.js";

const GIT_STATUS_TIMEOUT_MS = 30_000;
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Disable interactive Git credential/terminal prompts for the duration of a synchronous host call.
 */
export function withNonInteractiveGit<T>(fn: () => T): T {
  const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
  const prevGcm = process.env.GCM_INTERACTIVE;
  process.env.GIT_TERMINAL_PROMPT = "0";
  process.env.GCM_INTERACTIVE = "never";
  try {
    return fn();
  } finally {
    if (prevPrompt === undefined) {
      delete process.env.GIT_TERMINAL_PROMPT;
    } else {
      process.env.GIT_TERMINAL_PROMPT = prevPrompt;
    }
    if (prevGcm === undefined) {
      delete process.env.GCM_INTERACTIVE;
    } else {
      process.env.GCM_INTERACTIVE = prevGcm;
    }
  }
}

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all` into structured entries.
 */
export function parsePorcelainDirtyFiles(projectRoot: string): DirtyFileEntry[] {
  if (!projectRoot || !isAbsolute(projectRoot) || !existsSync(projectRoot)) {
    return [];
  }

  let stdout = "";
  try {
    stdout = execFileSync(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      {
        cwd: projectRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_STATUS_TIMEOUT_MS,
      },
    );
  } catch {
    return [];
  }

  if (!stdout) return [];

  const entries: DirtyFileEntry[] = [];
  // Do not trim: leading space on the first `XY path` entry is meaningful.
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record || record.length < 4) continue;

    const x = record[0]!;
    const y = record[1]!;
    const filePath = record.slice(3);
    if (!filePath) continue;
    if (x === "!" && y === "!") continue;

    // Under `-z`, renames/copies emit `XY new_path\0old_path\0`.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
    }

    if (x === "?" && y === "?") {
      entries.push({
        path: filePath,
        staged: false,
        unstaged: false,
        untracked: true,
      });
      continue;
    }

    entries.push({
      path: filePath,
      staged: x !== " " && x !== "?",
      unstaged: y !== " " && y !== "?",
      untracked: false,
    });
  }

  return entries;
}

function assertAbsoluteProjectRoot(projectRoot: string): void {
  if (!projectRoot || !isAbsolute(projectRoot)) {
    throw new Error(`projectRoot must be an absolute path: ${projectRoot}`);
  }
}

function safeGetCurrentBranch(projectRoot: string): string | null {
  try {
    if (!projectRoot || !isAbsolute(projectRoot) || !existsSync(projectRoot)) {
      return null;
    }
    return getCurrentBranch(projectRoot);
  } catch {
    return null;
  }
}

function resolveContainedPath(
  projectRoot: string,
  targetPath: string,
  trusted?: TrustedAifDirs,
): string | null {
  assertAbsoluteProjectRoot(projectRoot);
  const realRoot = realpathSync(projectRoot);
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`projectRoot must be an existing directory: ${projectRoot}`);
  }

  const candidate = resolve(realRoot, targetPath);
  // An absolute target may be spelled through a non-canonical projectRoot.
  const viaInputRoot = relative(resolve(projectRoot), resolve(projectRoot, targetPath));
  const relTarget = [viaInputRoot, relative(realRoot, candidate)].find(
    (rel) => rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`),
  );
  const located = relTarget ? locateAifPath(realRoot, relTarget, trusted) : null;
  if (located?.trusted) {
    try {
      assertNoSymlinkSegments(located.base, located.segments, targetPath, "any");
      const target = realpathSync(resolve(located.base, ...located.segments));
      return target === located.base || isStrictlyInsideRoot(located.base, target) ? target : null;
    } catch {
      return null;
    }
  }
  // A link that was not allowed is refused wherever it points, inside the checkout too.
  if (located?.segments[0] === AIF_DIR && isRefusedAifLink(realRoot, trusted)) return null;
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return null;
  }

  return isStrictlyInsideRoot(realRoot, realTarget) ? realTarget : null;
}

function assertNoSymlinkSegments(
  realRoot: string,
  parts: readonly string[],
  rawCanonical: string,
  leaf: "file" | "any" = "file",
): void {
  let cur = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || part === "." || part === "..") {
      throw new Error(`Invalid plan path segment in: ${rawCanonical}`);
    }
    cur = resolve(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Plan path must not traverse symbolic links: ${rawCanonical}`);
    }
    const isLast = i === parts.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new Error(`Plan path ancestor is not a directory: ${rawCanonical}`);
    }
    if (isLast && leaf === "file" && st.isDirectory()) {
      throw new Error(`Plan path points to a directory: ${rawCanonical}`);
    }
  }
}

const configSources = new Map<string, string | null>();

/**
 * Runs before every handoff-core call that reads the config. The core caches it by checkout and file time
 * only, so when the link has moved to another project's folder the cached config must go.
 */
function checkAifConfig(projectRoot: string, trusted: TrustedAifDirs): void {
  const source = assertAifConfigAllowed(projectRoot, trusted);
  if (configSources.get(projectRoot) === source) return;
  clearProjectConfigCache(projectRoot);
  configSources.set(projectRoot, source);
}

/** The same check for the coordinator's yes/no questions, which must not fail: see their handlers. */
function mayReadAifConfig(projectRoot: string, trusted: TrustedAifDirs): boolean {
  try {
    checkAifConfig(projectRoot, trusted);
    return true;
  } catch {
    return false;
  }
}

function resolveContainedCanonicalPlanTarget(input: {
  projectRoot: string;
  isFix: boolean;
  planPath?: string | null;
  trustedAifDirs?: TrustedAifDirs;
}): { canonicalPath: string; realTargetPath: string } {
  assertAbsoluteProjectRoot(input.projectRoot);
  if (input.planPath?.includes("\0")) {
    throw new Error("Plan path must not contain NUL bytes");
  }
  const realRoot = realpathSync(input.projectRoot);
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`projectRoot must be an existing directory: ${input.projectRoot}`);
  }

  checkAifConfig(input.projectRoot, input.trustedAifDirs);

  const resolvedInputRoot = resolve(input.projectRoot);
  const canonicalPath = getCanonicalPlanPath({
    projectRoot: input.projectRoot,
    isFix: input.isFix,
    planPath: input.planPath ?? undefined,
  });
  if (canonicalPath.includes("\0")) {
    throw new Error("Plan path must not contain NUL bytes");
  }

  const relFromRoot = relative(resolvedInputRoot, canonicalPath);
  if (
    !relFromRoot ||
    relFromRoot === "." ||
    relFromRoot === ".." ||
    relFromRoot.startsWith(`..${sep}`) ||
    isAbsolute(relFromRoot)
  ) {
    throw new Error(`Plan path escapes projectRoot: ${canonicalPath}`);
  }

  const { base, segments, trusted } = locateAifPath(realRoot, relFromRoot, input.trustedAifDirs);
  const realTargetPath = trusted ? resolve(base, ...segments) : resolve(realRoot, relFromRoot);
  if (!isStrictlyInsideRoot(base, realTargetPath)) {
    throw new Error(`Plan path escapes projectRoot: ${canonicalPath}`);
  }

  assertNoSymlinkSegments(base, segments, canonicalPath);
  if (trusted) assertSharedPlanFile(input.projectRoot, relFromRoot, canonicalPath);
  return { canonicalPath, realTargetPath };
}

/** The external folder may serve several checkouts: Handoff may only touch plan files there. */
function assertSharedPlanFile(projectRoot: string, relFromRoot: string, canonicalPath: string): void {
  const { paths } = getProjectConfig(projectRoot);
  const root = resolve(projectRoot);
  const rel = (value: string) => relative(root, resolve(root, value));
  const isPlan =
    [paths.plan, paths.fix_plan].some((file) => rel(file) === relFromRoot) ||
    relFromRoot.startsWith(`${rel(paths.plans)}${sep}`);
  const inSkillContext = relFromRoot.startsWith(`${rel(".ai-factory/skill-context")}${sep}`);
  if (!isPlan || inSkillContext || !relFromRoot.toLowerCase().endsWith(".md")) {
    throw new Error(`Only plan files may be used in a linked .ai-factory folder: ${canonicalPath}`);
  }
}

function toHwaError(err: unknown): HwaError {
  if (isBranchIsolationError(err)) {
    const rawActual = (err as { actualBranch?: unknown }).actualBranch;
    const actualBranch =
      typeof rawActual === "string" || rawActual === null
        ? rawActual
        : safeGetCurrentBranch(err.projectRoot);
    return {
      type: "branch_isolation",
      kind: err.kind,
      message: err.message,
      branchName: err.branchName,
      actualBranch,
      projectRoot: err.projectRoot,
      dirtyFiles: parsePorcelainDirtyFiles(err.projectRoot),
    };
  }

  if (err instanceof Error) {
    return {
      type: "error",
      name: err.name || "Error",
      message: err.message,
    };
  }

  return {
    type: "error",
    name: "Error",
    message: String(err),
  };
}

function runGuarded<T>(method: HwaMethodName, fn: () => T): HwaResult<T> {
  const startedAt = Date.now();
  try {
    const value = withNonInteractiveGit(fn);
    writeHandoffLog("debug", "[handoff:host]", method, {
      elapsedMs: Date.now() - startedAt,
      outcome: "ok",
    });
    return { ok: true, value };
  } catch (err) {
    const error = withNonInteractiveGit(() => toHwaError(err));
    writeHandoffLog("debug", "[handoff:host]", method, {
      elapsedMs: Date.now() - startedAt,
      outcome: error.type,
      ...(error.type === "branch_isolation" ? { kind: error.kind } : { name: error.name }),
    });
    return { ok: false, error };
  }
}

export const hwaHandlers: ExperimentalHostRpcHandlers<HwaHostContract> = {
  hwaIsGitRepo: (input) =>
    runGuarded("hwaIsGitRepo", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return isGitRepo(input.projectRoot);
    }),

  hwaGetCurrentBranch: (input) =>
    runGuarded("hwaGetCurrentBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return getCurrentBranch(input.projectRoot);
    }),

  hwaGetHeadCommitSha: (input) =>
    runGuarded("hwaGetHeadCommitSha", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return getHeadCommitSha(input.projectRoot);
    }),

  hwaCountCommitsBetween: (input) =>
    runGuarded("hwaCountCommitsBetween", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return countCommitsBetween(input.projectRoot, input.baseSha, input.headSha);
    }),

  hwaBranchExists: (input) =>
    runGuarded("hwaBranchExists", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return branchExists(input.projectRoot, input.branchName);
    }),

  hwaWorkingTreeClean: (input) =>
    runGuarded("hwaWorkingTreeClean", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return workingTreeClean(input.projectRoot);
    }),

  hwaDescribeDirtyWorkingTree: (input) =>
    runGuarded("hwaDescribeDirtyWorkingTree", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return describeDirtyWorkingTree(input.projectRoot);
    }),

  hwaProjectUsesSharedBranchIsolation: (input) =>
    runGuarded("hwaProjectUsesSharedBranchIsolation", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      // The coordinator asks this on every poll for every project, so an error here would stop the queues of
      // the others. Without reading the config the answer is the careful one: run one task at a time. The
      // stage itself is then refused before it touches git.
      if (!mayReadAifConfig(input.projectRoot, input.trustedAifDirs)) return true;
      return projectUsesSharedBranchIsolation(input.projectRoot, input.gitOverride);
    }),

  hwaProjectSupportsTaskWorktrees: (input) =>
    runGuarded("hwaProjectSupportsTaskWorktrees", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      // As above: no task worktrees for a checkout whose config may not be read.
      if (!mayReadAifConfig(input.projectRoot, input.trustedAifDirs)) return false;
      return projectSupportsTaskWorktrees(input.projectRoot, input.gitOverride);
    }),

  hwaAssertWorkingTreeClean: (input) =>
    runGuarded("hwaAssertWorkingTreeClean", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      assertWorkingTreeClean(input.projectRoot, input.branchName);
      return null;
    }),

  hwaAssertCurrentBranch: (input) =>
    runGuarded("hwaAssertCurrentBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      assertCurrentBranch(input.projectRoot, input.expected);
      return null;
    }),

  hwaValidateBranchName: (input) =>
    runGuarded("hwaValidateBranchName", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      validateBranchName(input.projectRoot, input.branchName);
      return null;
    }),

  hwaEnsureFeatureBranch: (input) =>
    runGuarded("hwaEnsureFeatureBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      checkAifConfig(input.projectRoot, input.trustedAifDirs);
      const res = ensureFeatureBranch(input);
      return {
        action: res.action,
        branchName: res.branchName,
        reason: res.reason ?? null,
      };
    }),

  hwaRestorePersistedBranch: (input) =>
    runGuarded("hwaRestorePersistedBranch", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      checkAifConfig(input.projectRoot, input.trustedAifDirs);
      restorePersistedBranch(input);
      return null;
    }),

  hwaEnsureTaskWorktree: (input) =>
    runGuarded("hwaEnsureTaskWorktree", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      checkAifConfig(input.projectRoot, input.trustedAifDirs);
      const res = ensureTaskWorktree(input);
      return {
        action: res.action,
        branchName: res.branchName,
        worktreePath: res.worktreePath,
        reason: res.reason ?? null,
      };
    }),

  hwaBuildTaskWorktreePath: (input) =>
    runGuarded("hwaBuildTaskWorktreePath", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      return buildTaskWorktreePath(input.projectRoot, input.branchName, input.taskId);
    }),

  hwaGetProjectConfig: (input) =>
    runGuarded("hwaGetProjectConfig", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      checkAifConfig(input.projectRoot, input.trustedAifDirs);
      const cfg = getProjectConfig(input.projectRoot);
      // AI Factory 2.22+ allows `workflow.plan_id_format: sequential`, which AI Factory itself
      // force-disables in Handoff mode (HANDOFF_BRANCH_PREPARED=1) in favor of `slug`.
      // Normalize unknown enum values so host RPC output validation never rejects valid project configs.
      const rawPlanIdFormat = cfg.workflow.plan_id_format as string;
      const planIdFormat: "slug" | "timestamp" | "uuid" =
        rawPlanIdFormat === "slug" || rawPlanIdFormat === "timestamp" || rawPlanIdFormat === "uuid"
          ? rawPlanIdFormat
          : "slug";
      const rawVerifyMode = cfg.workflow.verify_mode as string;
      const verifyMode: "strict" | "normal" | "lenient" =
        rawVerifyMode === "strict" || rawVerifyMode === "normal" || rawVerifyMode === "lenient"
          ? rawVerifyMode
          : "normal";
      return {
        ...cfg,
        workflow: {
          auto_create_dirs: typeof cfg.workflow.auto_create_dirs === "boolean" ? cfg.workflow.auto_create_dirs : true,
          plan_id_format: planIdFormat,
          analyze_updates_architecture:
            typeof cfg.workflow.analyze_updates_architecture === "boolean"
              ? cfg.workflow.analyze_updates_architecture
              : true,
          architecture_updates_roadmap:
            typeof cfg.workflow.architecture_updates_roadmap === "boolean"
              ? cfg.workflow.architecture_updates_roadmap
              : true,
          verify_mode: verifyMode,
        },
        task_defaults: {
          autoMode: cfg.task_defaults.autoMode ?? null,
          plannerMode: cfg.task_defaults.plannerMode ?? null,
          skipReview: cfg.task_defaults.skipReview ?? null,
          useSubagents: cfg.task_defaults.useSubagents ?? null,
          planTests: cfg.task_defaults.planTests ?? null,
          maxReviewIterations: cfg.task_defaults.maxReviewIterations ?? null,
        },
      };
    }),

  hwaGetCanonicalPlanPath: (input) =>
    runGuarded("hwaGetCanonicalPlanPath", () => {
      return resolveContainedCanonicalPlanTarget(input).canonicalPath;
    }),

  hwaSyncPlanText: (input) =>
    runGuarded("hwaSyncPlanText", () => {
      const { canonicalPath, realTargetPath } = resolveContainedCanonicalPlanTarget(input);
      // Resolve everything again, including the trusted link, so a swap in between aborts the write.
      const assertSameTarget = () => {
        if (resolveContainedCanonicalPlanTarget(input).realTargetPath !== realTargetPath) {
          throw new Error(`Plan path changed during write: ${canonicalPath}`);
        }
      };
      mkdirSync(dirname(realTargetPath), { recursive: true });
      assertSameTarget();
      const normalized = (input.planText ?? "").trimEnd();
      const tmp = `${realTargetPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, `${normalized}\n`, { encoding: "utf8", flag: "wx" });
        assertSameTarget();
        renameSync(tmp, realTargetPath);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          // Best-effort temp file cleanup
        }
        throw err;
      }
      return canonicalPath;
    }),

  hwaFileExists: (input) =>
    runGuarded("hwaFileExists", () => {
      const realTarget = resolveContainedPath(input.projectRoot, input.targetPath, input.trustedAifDirs);
      if (!realTarget) return false;
      return existsSync(realTarget);
    }),

  hwaReadTextFile: (input) =>
    runGuarded("hwaReadTextFile", () => {
      const realTarget = resolveContainedPath(input.projectRoot, input.targetPath, input.trustedAifDirs);
      if (!realTarget) return null;
      const st = statSync(realTarget);
      if (!st.isFile()) return null;
      if (st.size > MAX_TEXT_FILE_BYTES) {
        throw new Error(`File exceeds 2 MiB limit (${st.size} bytes).`);
      }
      return readFileSync(realTarget, "utf8");
    }),

  hwaGitStatus: (input) =>
    runGuarded("hwaGitStatus", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      if (!isGitRepo(input.projectRoot)) {
        return {
          isRepo: false,
          branch: null,
          headSha: null,
          dirtyFiles: [],
        };
      }
      return {
        isRepo: true,
        branch: getCurrentBranch(input.projectRoot),
        headSha: getHeadCommitSha(input.projectRoot),
        dirtyFiles: parsePorcelainDirtyFiles(input.projectRoot),
      };
    }),

  hwaGitChangedFiles: (input) =>
    runGuarded("hwaGitChangedFiles", () => {
      assertAbsoluteProjectRoot(input.projectRoot);
      if (!isGitRepo(input.projectRoot)) {
        return [];
      }
      const stdout = execFileSync(
        "git",
        ["diff", "--name-only", "-z", input.baseSha, input.headSha],
        {
          cwd: input.projectRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: GIT_STATUS_TIMEOUT_MS,
        },
      );
      return stdout.split("\0").filter(Boolean);
    }),
};
