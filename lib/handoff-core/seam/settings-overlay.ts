import type { AifProjectGit } from "../shared/projectConfig.js";
import type { AutoReviewStrategy } from "../shared/types.js";

export type HandoffCommitMode = "none" | "commit" | "commit_and_push";

export type HandoffReviewStrategy = AutoReviewStrategy | "search_then_close";

/** `closure_after_second`: two full verifications, then only what the second one left open. */
export type HandoffVerifyStrategy = "full" | "closure_after_second";

export interface HandoffReviewSettingsOverride {
  reviewStrategy?: HandoffReviewStrategy;
  runSecurityAudit?: boolean;
}

export interface HandoffGitOverride {
  enabled: boolean;
  base_branch: string;
  branch_prefix: string;
  create_branches: boolean;
  skip_push_after_commit: boolean;
  commitMode: HandoffCommitMode;
}

export interface HandoffRuntimeSettingsResolver {
  resolveVerifyMaxFixAttempts?: (taskId: string) => Promise<number | null> | number | null;
  resolveVerifyStrategy?: (
    taskId: string,
  ) => Promise<HandoffVerifyStrategy | null> | HandoffVerifyStrategy | null;
  resolveReviewSettings?: (
    taskId: string,
  ) => Promise<HandoffReviewSettingsOverride | null> | HandoffReviewSettingsOverride | null;
  resolveGitOverride?: (input: {
    taskId?: string;
    projectRoot: string;
  }) => Promise<HandoffGitOverride | null> | HandoffGitOverride | null;
}

let activeResolver: HandoffRuntimeSettingsResolver | null = null;

export function setHandoffRuntimeSettingsResolver(
  resolver: HandoffRuntimeSettingsResolver | null,
): void {
  activeResolver = resolver;
}

export async function resolveVerifyMaxFixAttemptsOverride(
  taskId: string,
): Promise<number | null> {
  if (!activeResolver?.resolveVerifyMaxFixAttempts) return null;
  const value = await activeResolver.resolveVerifyMaxFixAttempts(taskId);
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return Math.min(10, value);
}

export async function resolveVerifyStrategyOverride(
  taskId: string,
): Promise<HandoffVerifyStrategy> {
  const value = await activeResolver?.resolveVerifyStrategy?.(taskId);
  return value === "closure_after_second" ? value : "full";
}

export async function resolveReviewSettingsOverride(
  taskId: string,
): Promise<HandoffReviewSettingsOverride | null> {
  if (!activeResolver?.resolveReviewSettings) return null;
  const value = await activeResolver.resolveReviewSettings(taskId);
  if (!value || typeof value !== "object") return null;
  const out: HandoffReviewSettingsOverride = {};
  if (
    value.reviewStrategy === "closure_first" ||
    value.reviewStrategy === "search_then_close" ||
    value.reviewStrategy === "full_re_review"
  ) {
    out.reviewStrategy = value.reviewStrategy;
  }
  if (typeof value.runSecurityAudit === "boolean") {
    out.runSecurityAudit = value.runSecurityAudit;
  }
  return out.reviewStrategy !== undefined || out.runSecurityAudit !== undefined ? out : null;
}

export function resolveEffectiveAutoReviewStrategy(
  configured: HandoffReviewStrategy | undefined,
  fallback: AutoReviewStrategy,
  iteration: number,
  maxIterations: number,
): AutoReviewStrategy {
  if (configured === "search_then_close") {
    return iteration >= Math.max(1, maxIterations) ? "closure_first" : "full_re_review";
  }
  return configured ?? fallback;
}

export async function resolveGitOverride(input: {
  taskId?: string;
  projectRoot: string;
}): Promise<HandoffGitOverride | null> {
  if (!activeResolver?.resolveGitOverride) return null;
  return (await activeResolver.resolveGitOverride(input)) ?? null;
}

export function toHostGitOverride(
  override: HandoffGitOverride | null | undefined,
): Partial<AifProjectGit> | undefined {
  if (!override) return undefined;
  return {
    enabled: override.enabled,
    base_branch: override.base_branch,
    branch_prefix: override.branch_prefix,
    create_branches: override.create_branches,
    skip_push_after_commit: override.skip_push_after_commit,
  };
}
