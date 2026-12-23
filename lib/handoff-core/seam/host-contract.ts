import type { defineRpcContract as DefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// Browser-safe contract definitions for Server <-> Host Workspace Adapter (HWA).
// Keep this module strictly free of `node:*` imports because `contract.ts` is bundled into `app.tsx`.
const defineRpcContract: typeof DefineRpcContract = (contract) => contract;

const pathSchema = z.string().min(1).max(4096);
const projectRootInputSchema = z.object({ projectRoot: pathSchema }).strict();

/** Shared folders from the plugin settings: a `.ai-factory` link is accepted only if it leads strictly inside one of them. */
export const trustedAifDirsSchema = z.array(pathSchema).max(100);

export const hwaGitOverrideSchema = z
  .object({
    enabled: z.boolean().optional(),
    base_branch: z.string().min(1).optional(),
    create_branches: z.boolean().optional(),
    branch_prefix: z.string().optional(),
    skip_push_after_commit: z.boolean().optional(),
    strict_base_update: z.boolean().optional(),
  })
  .strict();
export type HwaGitOverride = z.infer<typeof hwaGitOverrideSchema>;

export const dirtyFileEntrySchema = z.object({
  path: z.string(),
  staged: z.boolean(),
  unstaged: z.boolean(),
  untracked: z.boolean(),
});
export type DirtyFileEntry = z.infer<typeof dirtyFileEntrySchema>;

export const branchIsolationKindSchema = z.enum([
  "dirty_worktree",
  "branch_missing",
  "branch_drift",
  "base_branch_unavailable",
  "base_update_failed",
  "checkout_failed",
  "create_failed",
  "invalid_branch_name",
  "git_disabled_with_persisted_branch",
  "not_a_repo_with_persisted_branch",
  "worktree_create_failed",
  "worktree_path_collision",
]);
export type BranchIsolationKind = z.infer<typeof branchIsolationKindSchema>;

export const hwaErrorSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("branch_isolation"),
    kind: branchIsolationKindSchema,
    message: z.string(),
    branchName: z.string().nullable(),
    actualBranch: z.string().nullable(),
    projectRoot: z.string(),
    dirtyFiles: z.array(dirtyFileEntrySchema),
  }),
  z.object({
    type: z.literal("error"),
    name: z.string(),
    message: z.string(),
  }),
]);
export type HwaError = z.infer<typeof hwaErrorSchema>;

export type HwaResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HwaError };

/**
 * Wrap a HWA method payload in a serializable success/error envelope.
 */
export function hwaResultSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: valueSchema }),
    z.object({ ok: z.literal(false), error: hwaErrorSchema }),
  ]);
}

export const hwaEnsureFeatureBranchResultSchema = z.object({
  action: z.enum(["skipped", "created", "switched"]),
  branchName: z.string().nullable(),
  reason: z.string().nullable(),
});
export type HwaEnsureFeatureBranchResult = z.infer<typeof hwaEnsureFeatureBranchResultSchema>;

export const hwaEnsureTaskWorktreeResultSchema = z.object({
  action: z.enum(["skipped", "created", "reused"]),
  branchName: z.string().nullable(),
  worktreePath: z.string().nullable(),
  reason: z.string().nullable(),
});
export type HwaEnsureTaskWorktreeResult = z.infer<typeof hwaEnsureTaskWorktreeResultSchema>;

export const hwaProjectConfigSchema = z.object({
  paths: z.object({
    plan: z.string(),
    plans: z.string(),
    fix_plan: z.string(),
    roadmap: z.string(),
    description: z.string(),
    architecture: z.string(),
    docs: z.string(),
    research: z.string(),
    rules_file: z.string(),
    security: z.string(),
    references: z.string(),
    patches: z.string(),
    evolutions: z.string(),
    evolution: z.string(),
    specs: z.string(),
    rules: z.string(),
    qa: z.string(),
  }),
  workflow: z.object({
    auto_create_dirs: z.boolean(),
    plan_id_format: z.enum(["slug", "timestamp", "uuid"]),
    analyze_updates_architecture: z.boolean(),
    architecture_updates_roadmap: z.boolean(),
    verify_mode: z.enum(["strict", "normal", "lenient"]),
  }),
  git: z.object({
    enabled: z.boolean(),
    base_branch: z.string(),
    create_branches: z.boolean(),
    branch_prefix: z.string(),
    skip_push_after_commit: z.boolean(),
    strict_base_update: z.boolean(),
  }),
  language: z.object({
    ui: z.string(),
    artifacts: z.string(),
    technical_terms: z.enum(["keep", "translate"]),
  }),
  task_defaults: z.object({
    autoMode: z.boolean().nullable(),
    plannerMode: z.enum(["fast", "full"]).nullable(),
    skipReview: z.boolean().nullable(),
    useSubagents: z.boolean().nullable(),
    planTests: z.boolean().nullable(),
    maxReviewIterations: z.number().int().nullable(),
  }),
});
export type HwaProjectConfig = z.infer<typeof hwaProjectConfigSchema>;

export const hwaGitStatusSchema = z.object({
  isRepo: z.boolean(),
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  dirtyFiles: z.array(dirtyFileEntrySchema),
});
export type HwaGitStatus = z.infer<typeof hwaGitStatusSchema>;

export const hwaHostContract = defineRpcContract({
  hwaIsGitRepo: {
    input: projectRootInputSchema,
    output: hwaResultSchema(z.boolean()),
    experimental_retryable: true,
  },
  hwaGetCurrentBranch: {
    input: projectRootInputSchema,
    output: hwaResultSchema(z.string().nullable()),
    experimental_retryable: true,
  },
  hwaGetHeadCommitSha: {
    input: projectRootInputSchema,
    output: hwaResultSchema(z.string().nullable()),
    experimental_retryable: true,
  },
  hwaCountCommitsBetween: {
    input: z
      .object({
        projectRoot: pathSchema,
        baseSha: z.string().min(1),
        headSha: z.string().min(1),
      })
      .strict(),
    output: hwaResultSchema(z.number().int().nullable()),
    experimental_retryable: true,
  },
  hwaBranchExists: {
    input: z
      .object({
        projectRoot: pathSchema,
        branchName: z.string(),
      })
      .strict(),
    output: hwaResultSchema(z.boolean()),
    experimental_retryable: true,
  },
  hwaWorkingTreeClean: {
    input: projectRootInputSchema,
    output: hwaResultSchema(z.boolean()),
    experimental_retryable: true,
  },
  hwaDescribeDirtyWorkingTree: {
    input: projectRootInputSchema,
    output: hwaResultSchema(z.string().nullable()),
    experimental_retryable: true,
  },
  hwaProjectUsesSharedBranchIsolation: {
    input: z
      .object({
        projectRoot: pathSchema,
        gitOverride: hwaGitOverrideSchema.optional(),
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(z.boolean()),
    experimental_retryable: true,
  },
  hwaProjectSupportsTaskWorktrees: {
    input: z
      .object({
        projectRoot: pathSchema,
        gitOverride: hwaGitOverrideSchema.optional(),
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(z.boolean()),
    experimental_retryable: true,
  },
  hwaAssertWorkingTreeClean: {
    input: z
      .object({
        projectRoot: pathSchema,
        branchName: z.string().nullable(),
      })
      .strict(),
    output: hwaResultSchema(z.null()),
    experimental_retryable: true,
  },
  hwaAssertCurrentBranch: {
    input: z
      .object({
        projectRoot: pathSchema,
        expected: z.string(),
      })
      .strict(),
    output: hwaResultSchema(z.null()),
    experimental_retryable: true,
  },
  hwaValidateBranchName: {
    input: z
      .object({
        projectRoot: pathSchema,
        branchName: z.string(),
      })
      .strict(),
    output: hwaResultSchema(z.null()),
    experimental_retryable: true,
  },
  hwaEnsureFeatureBranch: {
    input: z
      .object({
        projectRoot: pathSchema,
        taskId: z.string(),
        title: z.string(),
        explicitBranchName: z.string().nullable().optional(),
        switchOnly: z.boolean().optional(),
        gitOverride: hwaGitOverrideSchema.optional(),
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(hwaEnsureFeatureBranchResultSchema),
    experimental_retryable: false,
  },
  hwaRestorePersistedBranch: {
    input: z
      .object({
        projectRoot: pathSchema,
        taskId: z.string(),
        persistedBranchName: z.string(),
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(z.null()),
    experimental_retryable: false,
  },
  hwaEnsureTaskWorktree: {
    input: z
      .object({
        projectRoot: pathSchema,
        taskId: z.string(),
        title: z.string(),
        explicitBranchName: z.string().nullable().optional(),
        explicitWorktreePath: z.string().nullable().optional(),
        gitOverride: hwaGitOverrideSchema.optional(),
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(hwaEnsureTaskWorktreeResultSchema),
    experimental_retryable: false,
  },
  hwaBuildTaskWorktreePath: {
    input: z
      .object({
        projectRoot: pathSchema,
        branchName: z.string(),
        taskId: z.string(),
      })
      .strict(),
    output: hwaResultSchema(z.string()),
    experimental_retryable: true,
  },
  hwaGetProjectConfig: {
    input: projectRootInputSchema.extend({ trustedAifDirs: trustedAifDirsSchema.optional() }),
    output: hwaResultSchema(hwaProjectConfigSchema),
    experimental_retryable: true,
  },
  hwaGetCanonicalPlanPath: {
    input: z
      .object({
        projectRoot: pathSchema,
        isFix: z.boolean(),
        planPath: z.string().nullable().optional(),
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(z.string()),
    experimental_retryable: true,
  },
  hwaSyncPlanText: {
    input: z
      .object({
        projectRoot: pathSchema,
        isFix: z.boolean(),
        planPath: z.string().nullable().optional(),
        planText: z.string().nullable(),
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(z.string()),
    experimental_retryable: true,
  },
  hwaFileExists: {
    input: z
      .object({
        projectRoot: pathSchema,
        targetPath: pathSchema,
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(z.boolean()),
    experimental_retryable: true,
  },
  hwaReadTextFile: {
    input: z
      .object({
        projectRoot: pathSchema,
        targetPath: pathSchema,
        trustedAifDirs: trustedAifDirsSchema.optional(),
      })
      .strict(),
    output: hwaResultSchema(z.string().nullable()),
    experimental_retryable: true,
  },
  hwaGitStatus: {
    input: projectRootInputSchema,
    output: hwaResultSchema(hwaGitStatusSchema),
    experimental_retryable: true,
  },
  hwaGitChangedFiles: {
    input: z
      .object({
        projectRoot: pathSchema,
        baseSha: z.string().min(1),
        headSha: z.string().min(1),
      })
      .strict(),
    output: hwaResultSchema(z.array(z.string())),
    experimental_retryable: true,
  },
});

export type HwaHostContract = typeof hwaHostContract;
export type HwaMethodName = keyof HwaHostContract;
