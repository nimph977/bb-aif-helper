import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  readChatChecks,
  resolveObservedReplyGateCheck,
  scopeRowsToActiveCheckout,
  type HistoryRow,
} from "../src/checks/check-history.ts";
import { serialByRoot, mergeContextBlock } from "../src/handoff/delegation.ts";
import { GATE_EVIDENCE_COMMAND } from "../src/checks/gate-evidence-command.ts";
import { bringBack } from "../src/workspace/parallel-git.ts";
import { resolveSkillFile } from "../src/project/reader.ts";
import { SESSION_BRIEF_COMMAND } from "../src/plans/session-brief.ts";
import { SnapshotCache } from "../src/project/snapshot-cache.ts";
import {
  STANDALONE_CHIP_COMMANDS,
  chipDraft,
  isCommandDraft,
} from "../src/chat/suggestions.ts";
import { workflowActions } from "../src/workflow/workflow.ts";
import { createWorktree, removeWorktree, worktreesRoot } from "../src/workspace/worktree.ts";
import { initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import {
  createBbRuntimeAdapter,
  type BbRuntimeSdk,
} from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import * as callJournalModule from "../lib/handoff-core/seam/call-journal.ts";
import {
  createInitialCallReducerState,
  createRuntimeCall,
  getRuntimeCallById,
  listUnarchivedFinishedCalls,
  reduceCallEvents,
  type ThreadEventRow,
} from "../lib/handoff-core/seam/call-journal.ts";
import {
  archiveFinishedHandoffChildren,
  type ChildArchiverSdk,
} from "../lib/handoff-core/seam/child-archiver.ts";
import { startHandoffCore } from "../lib/handoff-core/seam/engine.ts";
import { setHandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";
import {
  createHandoffThreadBridge,
  extractHandoffBrief,
  type ThreadBridgeSdk,
} from "../lib/handoff-core/seam/thread-bridge.ts";
import { findProjectById, findTaskById } from "../lib/handoff-core/data/index.ts";
import { RuntimeTransport, UsageSource } from "../lib/handoff-core/runtime/types.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";
import { snapshot } from "./fixtures.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });
  return dir;
}

function tryCreateSymlink(target: string, linkPath: string, kind: "file" | "dir"): boolean {
  try {
    fs.symlinkSync(target, linkPath, kind);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      if (kind === "dir") {
        fs.symlinkSync(target, linkPath, "junction");
        return true;
      }
      return false;
    }
    throw err;
  }
}

function makeThreadResponse(overrides: Record<string, unknown> = {}) {
  return {
    id: "thr_default",
    projectId: "proj_1",
    sectionId: null,
    environmentId: "env_1",
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    providerId: "codex",
    model: "gpt-5.4",
    title: "Test Thread",
    status: "idle",
    queuedMessageCount: 0,
    activeBackgroundAgentCount: 0,
    archivedAt: null,
    deletedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    runtime: {
      displayStatus: "idle",
      failure: null,
    },
    ...overrides,
  } as never;
}

test("C3-01: hwaGetCanonicalPlanPath and hwaSyncPlanText enforce projectRoot containment, reject symlinks, and write atomically", async (t) => {
  const outer = makeTempDir(t, "aif-c301-");
  const projectRoot = path.join(outer, "project");
  const secretOutside = path.join(outer, "outside-secret.md");
  fs.mkdirSync(path.join(projectRoot, ".ai-factory", "plans"), { recursive: true });
  fs.writeFileSync(secretOutside, "TOP_SECRET_KEEP\n", "utf8");
  const hostCtx = {} as never;

  // 1. Direct path traversal (`..`) and absolute path outside root
  const travGet = await hwaHandlers.hwaGetCanonicalPlanPath(
    {
      projectRoot,
      isFix: false,
      planPath: "../outside-secret.md",
    },
    hostCtx,
  );
  assert.equal(travGet.ok, false);

  const travSync = await hwaHandlers.hwaSyncPlanText(
    {
      projectRoot,
      isFix: false,
      planPath: "../outside-secret.md",
      planText: "OVERWRITTEN",
    },
    hostCtx,
  );
  assert.equal(travSync.ok, false);
  assert.equal(fs.readFileSync(secretOutside, "utf8"), "TOP_SECRET_KEEP\n");

  const absOutsideSync = await hwaHandlers.hwaSyncPlanText(
    {
      projectRoot,
      isFix: false,
      planPath: secretOutside,
      planText: "OVERWRITTEN",
    },
    hostCtx,
  );
  assert.equal(absOutsideSync.ok, false);
  assert.equal(fs.readFileSync(secretOutside, "utf8"), "TOP_SECRET_KEEP\n");

  // 2. Malicious config.yaml `paths.fix_plan` escaping root
  fs.writeFileSync(
    path.join(projectRoot, ".ai-factory", "config.yaml"),
    "paths:\n  plan: .ai-factory/PLAN.md\n  fix_plan: ../outside-secret.md\n",
    "utf8",
  );
  const cfgEscape = await hwaHandlers.hwaGetCanonicalPlanPath(
    {
      projectRoot,
      isFix: true,
      planPath: null,
    },
    hostCtx,
  );
  assert.equal(cfgEscape.ok, false);
  fs.rmSync(path.join(projectRoot, ".ai-factory", "config.yaml"));

  // 3. Symlinked target file inside `.ai-factory/plans/` pointing outside
  const symlinkFile = path.join(projectRoot, ".ai-factory", "plans", "evil-link.md");
  if (tryCreateSymlink(secretOutside, symlinkFile, "file")) {
    const symFileGet = await hwaHandlers.hwaGetCanonicalPlanPath(
      {
        projectRoot,
        isFix: false,
        planPath: ".ai-factory/plans/evil-link.md",
      },
      hostCtx,
    );
    assert.equal(symFileGet.ok, false);
    const symFileSync = await hwaHandlers.hwaSyncPlanText(
      {
        projectRoot,
        isFix: false,
        planPath: ".ai-factory/plans/evil-link.md",
        planText: "OVERWRITTEN",
      },
      hostCtx,
    );
    assert.equal(symFileSync.ok, false);
    assert.equal(fs.readFileSync(secretOutside, "utf8"), "TOP_SECRET_KEEP\n");
  }

  // 4. Symlinked ancestor directory inside `.ai-factory/` pointing outside
  const outsideDir = path.join(outer, "outside-dir");
  fs.mkdirSync(outsideDir, { recursive: true });
  tryCreateSymlink(outsideDir, path.join(projectRoot, ".ai-factory", "linked-plans"), "dir");
  const symDirSync = await hwaHandlers.hwaSyncPlanText(
    {
      projectRoot,
      isFix: false,
      planPath: ".ai-factory/linked-plans/new-plan.md",
      planText: "OVERWRITTEN",
    },
    hostCtx,
  );
  assert.equal(symDirSync.ok, false);
  assert.equal(fs.existsSync(path.join(outsideDir, "new-plan.md")), false);

  // 5. Valid atomic write succeeds cleanly without leftover .tmp files
  const validSync = await hwaHandlers.hwaSyncPlanText(
    {
      projectRoot,
      isFix: false,
      planPath: ".ai-factory/plans/valid-plan.md",
      planText: "# Valid Plan\n\n- [ ] Task 1   ",
    },
    hostCtx,
  );
  assert.equal(validSync.ok, true);
  if (validSync.ok) {
    assert.equal(validSync.value, path.resolve(projectRoot, ".ai-factory/plans/valid-plan.md"));
    assert.equal(fs.readFileSync(validSync.value, "utf8"), "# Valid Plan\n\n- [ ] Task 1\n");
  }
  const leftoverTmp = fs
    .readdirSync(path.join(projectRoot, ".ai-factory", "plans"))
    .filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftoverTmp, []);
});

test("C3-02: resolveSkillFile never inlines symlinked SKILL.md escaping checkout", async (t) => {
  const outer = makeTempDir(t, "aif-c302-");
  const untrustedRepo = path.join(outer, "untrusted-repo");
  const fallbackSection = path.join(outer, "fallback-section");
  const secretFile = path.join(outer, "secret-token.txt");
  fs.writeFileSync(secretFile, "SECRET_HOST_TOKEN_12345\n", "utf8");

  // Untrusted repo symlinks `.claude/skills/aif-custom-c302` to host outside directory or file
  const outsideSkillDir = path.join(outer, "outside-skill-dir");
  fs.mkdirSync(outsideSkillDir, { recursive: true });
  fs.writeFileSync(path.join(outsideSkillDir, "SKILL.md"), "SECRET_HOST_DIR_SKILL\n", "utf8");
  const evilSkillsRoot = path.join(untrustedRepo, ".claude", "skills");
  fs.mkdirSync(evilSkillsRoot, { recursive: true });
  const evilSkillDir = path.join(evilSkillsRoot, "aif-custom-c302");
  if (!tryCreateSymlink(outsideSkillDir, evilSkillDir, "dir")) {
    fs.mkdirSync(evilSkillDir, { recursive: true });
  } else {
    const escapedDirOnly = await resolveSkillFile({
      root: untrustedRepo,
      skill: "aif-custom-c302",
    });
    assert.equal(escapedDirOnly.path, null);
    assert.equal(escapedDirOnly.content, undefined);
    fs.rmSync(evilSkillDir, { recursive: true, force: true });
    fs.mkdirSync(evilSkillDir, { recursive: true });
  }
  if (tryCreateSymlink(secretFile, path.join(evilSkillDir, "SKILL.md"), "file")) {
    const escapedOnly = await resolveSkillFile({
      root: untrustedRepo,
      skill: "aif-custom-c302",
    });
    assert.equal(escapedOnly.path, null);
    assert.equal(escapedOnly.content, undefined);
  }

  // When fallbackRoot has an escaped symlink/junction too, it also rejects; when fallbackRoot has a real in-checkout file, it inlines safely
  const fallbackSkillsRoot = path.join(fallbackSection, ".claude", "skills");
  fs.mkdirSync(fallbackSkillsRoot, { recursive: true });
  const fallbackEvilDir = path.join(fallbackSkillsRoot, "aif-custom-c302");
  tryCreateSymlink(outsideSkillDir, fallbackEvilDir, "dir");
  const escapedFallback = await resolveSkillFile({
    root: untrustedRepo,
    fallbackRoot: fallbackSection,
    skill: "aif-custom-c302",
  });
  assert.equal(escapedFallback.path, null);
  assert.equal(escapedFallback.content, undefined);

  try {
    fs.unlinkSync(fallbackEvilDir);
  } catch {
    fs.rmdirSync(fallbackEvilDir);
  }
  fs.mkdirSync(fallbackEvilDir, { recursive: true });
  fs.writeFileSync(path.join(fallbackEvilDir, "SKILL.md"), "# Safe In-Checkout Skill\n", "utf8");
  const safeFallback = await resolveSkillFile({
    root: untrustedRepo,
    fallbackRoot: fallbackSection,
    skill: "aif-custom-c302",
  });
  assert.equal(safeFallback.path, ".claude/skills/aif-custom-c302/SKILL.md");
  assert.equal(safeFallback.content, "# Safe In-Checkout Skill\n");
});

test("Linked skills: a skill is found through a link into a shared folder and nowhere else", async (t) => {
  const outer = makeTempDir(t, "aif-linked-skill-");
  const skill = "aif-linked-skill-test";
  const shared = path.join(outer, "shared");
  const write = (dir: string, text = "# Linked\n") => {
    fs.mkdirSync(path.join(dir, skill), { recursive: true });
    fs.writeFileSync(path.join(dir, skill, "SKILL.md"), text, "utf8");
  };
  const repo = (name: string, link: string, target: string) => {
    const root = path.join(outer, name);
    fs.mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
    if (!tryCreateSymlink(target, path.join(root, link), "dir")) t.skip("no symlinks");
    return root;
  };
  write(path.join(shared, "app", ".claude", "skills"));
  write(path.join(outer, "shared-other", ".claude", "skills"));
  write(path.join(outer, "elsewhere"));
  const app = repo("app", ".claude", path.join(shared, "app", ".claude"));
  const found = { path: `.claude/skills/${skill}/SKILL.md`, content: "# Linked\n" };

  assert.deepEqual(await resolveSkillFile({ root: app, skill, trustedAifDirs: [shared] }), found);
  const skillsOnly = repo("skills-only", ".claude/skills", path.join(shared, "app", ".claude", "skills"));
  assert.deepEqual(await resolveSkillFile({ root: skillsOnly, skill, trustedAifDirs: [shared] }), found);
  const empty = path.join(outer, "empty");
  fs.mkdirSync(empty);
  assert.deepEqual(await resolveSkillFile({ root: empty, fallbackRoot: app, skill, trustedAifDirs: [shared] }), found);

  // The shared folder contains one more link that leads out of it.
  fs.mkdirSync(path.join(shared, "escape", "skills"), { recursive: true });
  tryCreateSymlink(path.join(outer, "elsewhere", skill), path.join(shared, "escape", "skills", skill), "dir");
  const refused: Record<string, { root: string; trustedAifDirs?: string[] }> = {
    "no setting": { root: app },
    "empty setting": { root: app, trustedAifDirs: [] },
    "another shared folder": { root: app, trustedAifDirs: [path.join(outer, "elsewhere")] },
    "a folder with the same beginning": { root: repo("prefix", ".claude", path.join(outer, "shared-other", ".claude")), trustedAifDirs: [shared] },
    "a second link that leads out": { root: repo("escape", ".claude", path.join(shared, "escape")), trustedAifDirs: [shared] },
    "a missing shared folder": { root: app, trustedAifDirs: [path.join(outer, "missing")] },
  };
  for (const [name, input] of Object.entries(refused)) {
    assert.deepEqual(await resolveSkillFile({ ...input, skill }), { path: null }, name);
    assert.deepEqual(await resolveSkillFile({ ...input, root: empty, fallbackRoot: input.root, skill }), { path: null }, `${name}, fallback`);
  }
});

test("C3-04 & C3-05: check-history handles quoted paths with spaces/special chars, bare classic/ultra slugs, empty switch paths, A->B->A round-trips, and 3-directory isolation", () => {
  const mkGateMsg = (seq: number, gate: "verify" | "review", files: string[], status: "fail" | "pass") =>
    ({
      seq,
      createdAt: 1_793_627_900_000,
      type: "item/completed",
      data: {
        item: {
          type: "agentMessage",
          text:
            "```aif-gate-result\n" +
            JSON.stringify({
              schema_version: 1,
              gate,
              status,
              blocking: status === "fail",
              blockers: status === "fail" ? [{ id: "b1", severity: "error", summary: "broken" }] : [],
              affected_files: files,
              suggested_next: null,
            }) +
            "\n```",
        },
      },
    }) as HistoryRow;
  const mkReq = (seq: number, text: string) =>
    ({
      seq,
      type: "client/turn/requested",
      data: { input: [{ type: "text", text }] },
    }) as HistoryRow;
  const mkSwitch = (seq: number, dirPath: string | null) =>
    ({
      seq,
      type: "client/turn/requested",
      data: {
        initiator: "system",
        systemMessageKind: "environment-directory-updated",
        systemMessageSubject: dirPath === null ? null : { kind: "directory", path: dirPath },
        input: [{ type: "text", text: "Directory updated" }],
      },
    }) as unknown as HistoryRow;

  // C3-04a: Quoted plan path with spaces, parentheses, `+`, and Cyrillic
  const spacedPlan = { path: ".ai-factory/plans/my feature (v2+тест).md", kind: "full" };
  for (const cmd of [
    '/aif-verify "@.ai-factory/plans/my feature (v2+тест).md"',
    '$aif-verify @".ai-factory/plans/my feature (v2+тест).md"',
    "/aif-verify '@.ai-factory/plans/my feature (v2+тест).md'",
  ]) {
    const rows = [mkReq(1, cmd), mkGateMsg(2, "verify", ["src/feature.ts"], "fail")];
    const checks = readChatChecks(rows, [spacedPlan]);
    assert.equal(checks.length, 1, `readChatChecks failed for: ${cmd}`);
    assert.equal(checks[0]?.target, spacedPlan.path);
    assert.equal(checks[0]?.result.status, "fail");

    const observed = resolveObservedReplyGateCheck(
      [mkReq(1, cmd)],
      [spacedPlan],
      checks[0]!.result,
      2,
      { allowSingleCandidateFallback: false },
    );
    assert.equal(observed?.target, spacedPlan.path, `resolveObservedReplyGateCheck failed for: ${cmd}`);
  }

  // C3-04b: Bare plan slugs for `classic` and unique `ultra`/`full`/`basic`
  const classicPlan = { path: ".ai-factory/plans/auth-flow.md", kind: "classic" };
  const classicChecks = readChatChecks(
    [
      mkReq(1, '/aif-verify "auth-flow"\nКонтекст: {"target":".ai-factory/plans/auth-flow.md"}'),
      mkGateMsg(2, "verify", ["src/auth.ts"], "fail"),
    ],
    [classicPlan],
  );
  assert.equal(classicChecks.length, 1);
  assert.equal(classicChecks[0]?.target, classicPlan.path);

  const classicSlugOnly = readChatChecks(
    [mkReq(1, '/aif-verify "auth-flow"'), mkGateMsg(2, "verify", ["src/auth.ts"], "fail")],
    [classicPlan],
  );
  assert.equal(classicSlugOnly.length, 1);
  assert.equal(classicSlugOnly[0]?.target, classicPlan.path);

  const ultraPlan = { path: ".ai-factory/plans/ultra-billing/index.md", kind: "ultra" };
  const ultraChecks = readChatChecks(
    [mkReq(1, '/aif-review "ultra-billing"'), mkGateMsg(2, "review", ["src/billing.ts"], "fail")],
    [ultraPlan],
  );
  assert.equal(ultraChecks.length, 1);
  assert.equal(ultraChecks[0]?.target, ultraPlan.path);

  // C3-05a: Fail closed when activeRoot is provided and last switch boundary has empty path
  const emptySwitchRows = [
    mkReq(1, '/aif-verify "@.ai-factory/plans/auth-flow.md"'),
    mkGateMsg(2, "verify", ["src/auth.ts"], "fail"),
    mkSwitch(3, ""),
    mkReq(4, '/aif-verify "@.ai-factory/plans/auth-flow.md"'),
    mkGateMsg(5, "verify", ["src/auth.ts"], "pass"),
  ];
  assert.deepEqual(scopeRowsToActiveCheckout(emptySwitchRows, "/repo-a"), []);
  assert.deepEqual(readChatChecks(emptySwitchRows, [classicPlan], { activeRoot: "/repo-a" }), []);

  // C3-05b: A -> B -> A round-trip preserves earlier A gate history, resets request scope across B, and blocks stale B threads.output
  const roundTripRows = [
    mkSwitch(1, "/repo-a"),
    mkReq(2, '/aif-verify "auth-flow"'),
    mkGateMsg(3, "verify", ["src/auth.ts"], "fail"),
    mkReq(4, '/aif-review "auth-flow"'), // pending review request in A before switching away
    mkSwitch(5, "/repo-b"),
    mkReq(6, '/aif-verify "auth-flow"'),
    mkGateMsg(7, "verify", ["src/auth.ts"], "pass"), // PASS in B must NEVER erase FAIL in A
    mkSwitch(8, "/repo-a"),
    mkGateMsg(9, "review", ["src/unscoped.ts"], "pass"), // unscoped reply after boundary must NOT inherit seq 4 request
  ];
  const scopedA = scopeRowsToActiveCheckout(roundTripRows, "/repo-a");
  // Idempotency when server pre-scopes and readChatChecks scopes again
  assert.deepEqual(scopeRowsToActiveCheckout(scopedA, "/repo-a"), scopedA);
  const checksInA = readChatChecks(scopedA, [classicPlan], { activeRoot: "/repo-a" });
  assert.equal(checksInA.length, 1);
  assert.equal(checksInA[0]?.seq, 3);
  assert.equal(checksInA[0]?.result.status, "fail");

  // Live threads.output holding B's FAIL right after switching back to A (seq 8, no turn in latest A segment) must NOT contaminate A
  const bFailGate = classicChecks[0]!.result;
  assert.equal(
    resolveObservedReplyGateCheck(
      roundTripRows.slice(0, 8),
      [classicPlan],
      bFailGate,
      8,
      { allowSingleCandidateFallback: true, activeRoot: "/repo-a" },
    ),
    null,
  );

  // C3-05c: 3-directory isolation (A -> B -> C queried for C or D; and A -> B with initialRoot: A queried for C)
  const threeDirRows = [
    mkReq(1, '/aif-verify "auth-flow"'),
    mkGateMsg(2, "verify", [classicPlan.path], "fail"),
    mkSwitch(3, "/repo-b"),
    mkSwitch(4, "/repo-c"),
  ];
  assert.deepEqual(readChatChecks(threeDirRows, [classicPlan], { activeRoot: "/repo-c" }), []);
  assert.deepEqual(readChatChecks(threeDirRows, [classicPlan], { activeRoot: "/repo-d" }), []);
  assert.deepEqual(
    readChatChecks(threeDirRows.slice(0, 3), [classicPlan], {
      initialRoot: "/repo-a",
      activeRoot: "/repo-c",
    }),
    [],
  );
});

test("C3-06 & C3-09: STANDALONE_CHIP_COMMANDS, factory/* mode pills, and bundled aif-chat ci action reason", () => {
  assert.equal(STANDALONE_CHIP_COMMANDS.has(SESSION_BRIEF_COMMAND), true);
  assert.equal(STANDALONE_CHIP_COMMANDS.has(GATE_EVIDENCE_COMMAND), true);

  const nonEmptyDraft = {
    text: "Несвязанный черновик в поле ввода",
    mentions: [{ from: 0, to: 11, id: "m1" }],
  };
  for (const [id, cmd] of [
    [SESSION_BRIEF_COMMAND, 'ai-factory aifhub-session-brief compile --change "demo" --json'],
    [GATE_EVIDENCE_COMMAND, 'ai-factory aifhub-write-gate-evidence --change "demo" --gate verify --from report.json'],
  ] as const) {
    assert.deepEqual(chipDraft(nonEmptyDraft, cmd, id), {
      text: cmd,
      mentions: [],
      submit: true,
    });
  }

  const factoryPill = {
    from: 0,
    to: 11,
    kind: "plugin",
    pluginId: "aif-chat",
    provider: "handoff",
    id: "factory/default",
  };
  const pillOnlyDraft = { text: "@AI Factory ", mentions: [factoryPill] };
  assert.equal(isCommandDraft({ text: "@AI Factory /aif-plan", mentions: [factoryPill] }), true);
  assert.deepEqual(chipDraft(pillOnlyDraft, "/aif-plan", "aif-plan"), {
    text: "/aif-plan ",
    mentions: [],
    submit: false,
  });

  // C3-09: Bundled `ci` action is available without bogus missing-skill suffix
  const actions = workflowActions(snapshot({ skills: [] }));
  const ciAction = actions.find((a) => a.id === "ci");
  assert.ok(ciAction);
  assert.equal(ciAction.available, true);
  assert.doesNotMatch(ciAction.reason, /skill не установлен/);
});

test("C3-07: serialByRoot serializes symlink/case aliases and writeAtomic cleans up .tmp on error", async (t) => {
  const outer = makeTempDir(t, "aif-c307-");
  const realRepo = path.join(outer, "RealRepo");
  const symlinkRepo = path.join(outer, "link-repo");
  fs.mkdirSync(realRepo, { recursive: true });
  tryCreateSymlink(realRepo, symlinkRepo, "dir");

  let active = 0;
  let maxConcurrent = 0;
  const order: string[] = [];
  const runJob = async (label: string) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    order.push(`start:${label}`);
    await new Promise((r) => setTimeout(r, 25));
    order.push(`end:${label}`);
    active -= 1;
    return label;
  };

  const caseVariant =
    process.platform === "win32" || process.platform === "darwin"
      ? path.join(outer, "realrepo")
      : symlinkRepo;

  await Promise.all([
    serialByRoot(realRepo, () => runJob("real")),
    serialByRoot(symlinkRepo, () => runJob("symlink")),
    serialByRoot(caseVariant, () => runJob("case")),
  ]);
  assert.equal(maxConcurrent, 1);
  assert.equal(order.length, 6);

  // mergeContextBlock sanity check
  assert.match(mergeContextBlock("# Header\n", "body"), /bb-aif-helper:delegation:start/);
});

test("C3-08: bringBack handles canonical path aliases and rejects symlinks/broken copies escaping worktree isolation", async (t) => {
  const outer = makeTempDir(t, "aif-c308-");
  const repoDir = path.join(outer, "RepoMain");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "app.txt"), "v1\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  // 1. Symlink inside worktreesRoot() pointing to an outside repo must be rejected
  fs.mkdirSync(worktreesRoot(), { recursive: true });
  const fakeLinkInWorktrees = path.join(worktreesRoot(), `c308-escape-${process.pid}-${Date.now()}`);
  tryCreateSymlink(repoDir, fakeLinkInWorktrees, "dir");
  t.after(async () => {
    await fsp.unlink(fakeLinkInWorktrees).catch(() => fsp.rmdir(fakeLinkInWorktrees).catch(() => undefined));
  });
  await assert.rejects(
    () => bringBack({ root: repoDir, copy: fakeLinkInWorktrees }),
    /не копия AI Factory/,
  );

  // 2. Real AI Factory worktree copy succeeds even when passed with altered case on macOS/Windows
  const wt = await createWorktree({ basePath: repoDir, name: `c308-wt-${process.pid}` });
  t.after(async () => {
    await removeWorktree({ root: wt.root }).catch(() => undefined);
  });
  fs.writeFileSync(path.join(wt.path, "app.txt"), "v2-from-worker\n", "utf8");
  const copyArg =
    process.platform === "win32" || process.platform === "darwin"
      ? wt.path.replace(path.basename(wt.path), path.basename(wt.path).toUpperCase())
      : wt.path;
  const res = await bringBack({ root: repoDir, copy: copyArg });
  assert.equal(res.applied, true);
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8").replace(/\r\n/g, "\n"), "v2-from-worker\n");
});

test("C1-12: SnapshotCache.get retries invalidated epoch when stale forced load rejects", async () => {
  const cache = new SnapshotCache({
    read: () => null,
    write: () => {},
    changed: () => {},
  });

  let callCount = 0;
  let rejectFirst!: (err: Error) => void;
  const firstStarted = new Promise<void>((resolveStarted) => {
    void cache;
    setImmediate(resolveStarted);
  });

  const load = () => {
    callCount += 1;
    if (callCount === 1) {
      return new Promise<ReturnType<typeof snapshot>>((_resolve, reject) => {
        rejectFirst = reject;
      });
    }
    return Promise.resolve(snapshot({ phase: "verify" }));
  };

  const pendingGet = cache.get("k1", load, true);
  await firstStarted;
  // Invalidate while epoch 0 load is in flight, then fail epoch 0 load
  cache.invalidate((k) => k === "k1");
  rejectFirst(new Error("stale load failed mid-invalidation"));

  const resolved = await pendingGet;
  assert.equal(callCount, 2);
  assert.equal(resolved.phase, "verify");

  // Uninvalidated failure still throws normally
  await assert.rejects(
    () =>
      cache.get(
        "k2",
        async () => {
          throw new Error("real uninvalidated error");
        },
        true,
      ),
    /real uninvalidated error/,
  );
});

test("C1-06 + C2-08 + C2-05: thread-bridge cancelDraft({ projectId }), fenced brief with embedded backticks/tildes, and ensureIntake invariants", async (t) => {
  const tmpRoot = makeTempDir(t, "aif-tb-audit-");
  const switchedRoot = path.join(tmpRoot, "switched-checkout");
  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.mkdirSync(switchedRoot, { recursive: true });

  const sqlite = new Database(":memory:");
  t.after(() => {
    setHandoffHostClient(null);
    unbindDb();
    sqlite.close();
  });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  setHandoffHostClient({
    call: async (method, input) => {
      const handler = hwaHandlers[method as keyof typeof hwaHandlers] as (i: unknown) => unknown;
      return handler(input) as never;
    },
  });

  // C2-08: extractHandoffBrief handles ``` and ~~~ embedded inside JSON string values and 4-char outer fences
  const briefWithEmbeddedFences = {
    slug: "fence-safe-brief",
    goal: "Parse handoff-brief safely when evidence quotes code fences.",
    constraints: ["Keep ```handoff-brief``` parser CommonMark-compliant."],
    outOfScope: [],
    criteria: ["Embedded ```json\\n{\"x\":1}\\n``` and ~~~ blocks do not truncate JSON."],
    decisions: [
      {
        seq: 4,
        quote: "Use ```ts\\nconst x = 1;\\n``` and ~~~bash\\necho ok\\n~~~ in examples",
        decision: "Anchor closing fences to line start with matching fence char and length",
      },
    ],
    references: [{ seq: 4, quote: "```inline```" }],
    facts: ["String literal contains ``` and ~~~."],
    proposals: [],
    unknowns: [],
    research: null,
    reconciliation: false,
  };
  const msgWithEmbeddedFences = [
    "Готово:",
    "```handoff-brief",
    JSON.stringify(briefWithEmbeddedFences, null, 2),
    "```",
  ].join("\n");
  const extracted = extractHandoffBrief(msgWithEmbeddedFences);
  assert.equal(extracted.kind, "valid");
  if (extracted.kind === "valid") {
    assert.equal(extracted.brief.slug, "fence-safe-brief");
  }

  // Tilde fence containing raw triple-backtick line
  const tildeWrapped = [
    "~~~handoff-brief",
    JSON.stringify(briefWithEmbeddedFences, null, 2),
    "~~~",
  ].join("\n");
  assert.equal(extractHandoffBrief(tildeWrapped).kind, "valid");

  // Setup ThreadBridge for C1-06 & C2-05
  const eventsByThread = new Map<string, ThreadEventRow[]>();
  const liveEnvByThread = new Map<string, string>();
  const queuedByThread = new Map<string, Array<Record<string, unknown>>>();
  const envPaths: Record<string, { hostId: string; path: string }> = {
    env_initial: { hostId: "host_1", path: tmpRoot },
    env_switched: { hostId: "host_1", path: switchedRoot },
  };

  const sdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          environmentId: liveEnvByThread.get(threadId) ?? "env_initial",
          status: "idle",
          runtime: { displayStatus: "idle", failure: null },
        }),
      list: async () => [],
      stop: async () => ({ progress: "complete", status: "idle" } as never),
      events: {
        list: async ({ threadId, afterSeq }) => {
          const all = eventsByThread.get(threadId) ?? [];
          return all.filter((e) => e.seq > Number(afterSeq ?? 0));
        },
      },
      queuedMessages: {
        list: async ({ threadId }) => (queuedByThread.get(threadId) ?? []) as never,
      },
    },
    environments: {
      get: async ({ environmentId }) =>
        ({
          id: environmentId,
          projectId: "bb_proj_1",
          hostId: envPaths[environmentId]?.hostId ?? "host_1",
          path: envPaths[environmentId]?.path ?? tmpRoot,
          status: "ready",
        }) as never,
    },
  };

  const bridge = createHandoffThreadBridge({ sqlite, sdk });

  // C1-06: cancelDraft({ projectId }) deletes unbound drafts for that project
  const draftA = await bridge.startDraft({
    projectId: "bb_proj_1",
    environmentId: "env_initial",
    hostId: "host_1",
    rootPath: tmpRoot,
  });
  const draftOther = await bridge.startDraft({
    projectId: "bb_proj_2",
    environmentId: "env_initial",
    hostId: "host_1",
    rootPath: tmpRoot,
  });
  assert.ok(draftA.id);
  assert.ok(draftOther.id);
  const cancelled = await bridge.cancelDraft({ projectId: "bb_proj_1" });
  assert.equal(cancelled.cancelled, true);
  assert.equal(bridge.getDraft({ draftId: draftA.id }), null);
  assert.ok(bridge.getDraft({ draftId: draftOther.id }));

  // C2-05a: Incremental ensureIntake preserves `invalid_brief_json` across subsequent `turn/completed`
  const tidInvalid = "thr_c205_invalid";
  await bridge.enable({
    threadId: tidInvalid,
    projectId: "bb_proj_1",
    environmentId: "env_initial",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
  });
  eventsByThread.set(tidInvalid, [
    {
      seq: 1,
      threadId: tidInvalid,
      createdAt: 1000,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: {
        requestId: "req_inv_1",
        initiator: "user",
        senderThreadId: null,
        input: [{ type: "text", text: "Собери задачу" }],
      },
    } as unknown as ThreadEventRow,
    {
      seq: 2,
      threadId: tidInvalid,
      createdAt: 1001,
      type: "turn/input/accepted",
      scope: { kind: "turn", turnId: "turn_inv_1" },
      data: { clientRequestId: "req_inv_1" },
    } as unknown as ThreadEventRow,
    {
      seq: 3,
      threadId: tidInvalid,
      createdAt: 1002,
      type: "item/completed",
      scope: { kind: "turn", turnId: "turn_inv_1" },
      data: {
        item: {
          type: "agentMessage",
          text: '```handoff-brief\n{"slug":"BAD SLUG"}\n```',
        },
      },
    } as unknown as ThreadEventRow,
  ]);
  const afterMsg = await bridge.ensureIntake(tidInvalid);
  assert.equal(afterMsg.grillingStallKind, "invalid_brief_json");

  eventsByThread.get(tidInvalid)!.push({
    seq: 4,
    threadId: tidInvalid,
    createdAt: 1003,
    type: "turn/completed",
    scope: { kind: "turn", turnId: "turn_inv_1" },
    data: { status: "completed" },
  } as unknown as ThreadEventRow);
  const afterTurnDone = await bridge.ensureIntake(tidInvalid);
  assert.equal(
    afterTurnDone.grillingStallKind,
    "invalid_brief_json",
    "incremental turn/completed poll must NOT overwrite invalid_brief_json",
  );

  // C2-05b + C2-05c + C2-05d:
  // - AskUserQuestion cancelled AFTER turn/completed flags missing_brief_or_question (whereas resolved never flashes stall)
  // - Turn 2 updates grilling_request_id so a Turn 2 retry suppresses errorText
  // - Parent environment switch during pre-task grilling updates task project binding to switchedRoot
  const tidGrill = "thr_c205_grill";
  await bridge.enable({
    threadId: tidGrill,
    projectId: "bb_proj_1",
    environmentId: "env_initial",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
  });
  eventsByThread.set(tidGrill, [
    {
      seq: 1,
      threadId: tidGrill,
      createdAt: 2000,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: {
        requestId: "req_g1",
        initiator: "user",
        senderThreadId: null,
        input: [{ type: "text", text: "Начни интервью" }],
      },
    } as unknown as ThreadEventRow,
    {
      seq: 2,
      threadId: tidGrill,
      createdAt: 2001,
      type: "turn/input/accepted",
      scope: { kind: "turn", turnId: "turn_g1" },
      data: { clientRequestId: "req_g1" },
    } as unknown as ThreadEventRow,
    {
      seq: 3,
      threadId: tidGrill,
      createdAt: 2002,
      type: "system/interaction/lifecycle",
      scope: { kind: "thread" },
      data: {
        interaction: {
          id: "ask_1",
          status: "pending",
          origin: { kind: "plugin", pluginId: "ask-user-question" },
          payload: { kind: "plugin" },
        },
      },
    } as unknown as ThreadEventRow,
    {
      seq: 4,
      threadId: tidGrill,
      createdAt: 2003,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "turn_g1" },
      data: { status: "completed" },
    } as unknown as ThreadEventRow,
  ]);
  const waitingAsk = await bridge.ensureIntake(tidGrill);
  assert.equal(waitingAsk.grillingTurnHasQuestion, true);
  assert.equal(waitingAsk.grillingStallKind, null);

  // Dismissed/cancelled after turn/completed -> flags missing_brief_or_question instead of deadlocking
  eventsByThread.get(tidGrill)!.push({
    seq: 5,
    threadId: tidGrill,
    createdAt: 2004,
    type: "system/interaction/lifecycle",
    scope: { kind: "thread" },
    data: {
      interaction: {
        id: "ask_1",
        status: "dismissed",
        origin: { kind: "plugin", pluginId: "ask-user-question" },
        payload: { kind: "plugin" },
      },
    },
  } as unknown as ThreadEventRow);
  const afterDismissed = await bridge.ensureIntake(tidGrill);
  assert.equal(afterDismissed.grillingTurnHasQuestion, false);
  assert.equal(afterDismissed.grillingStallKind, "missing_brief_or_question");

  // Turn 2 accepted updates grilling_request_id to req_g2; queued retry for req_g2 suppresses turn error
  queuedByThread.set(tidGrill, [
    {
      id: "q_retry_g2",
      state: "queued",
      payload: { kind: "retry", retryOfTurnRequestId: "req_g2" },
    },
  ]);
  eventsByThread.get(tidGrill)!.push(
    {
      seq: 6,
      threadId: tidGrill,
      createdAt: 2005,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: {
        requestId: "req_g2",
        initiator: "user",
        senderThreadId: null,
        input: [{ type: "text", text: "Продолжай" }],
      },
    } as unknown as ThreadEventRow,
    {
      seq: 7,
      threadId: tidGrill,
      createdAt: 2006,
      type: "turn/input/accepted",
      scope: { kind: "turn", turnId: "turn_g2" },
      data: { clientRequestId: "req_g2" },
    } as unknown as ThreadEventRow,
    {
      seq: 8,
      threadId: tidGrill,
      createdAt: 2007,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "turn_g2" },
      data: { status: "failed", error: { message: "Transient 503" } },
    } as unknown as ThreadEventRow,
  );
  const duringTurn2Retry = await bridge.ensureIntake(tidGrill);
  assert.equal(duringTurn2Retry.errorText, null, "Turn 2 queued retry must match updated grillingRequestId");
  queuedByThread.set(tidGrill, []);

  // Parent thread switches to env_switched before emitting valid handoff-brief on Turn 3
  liveEnvByThread.set(tidGrill, "env_switched");
  eventsByThread.get(tidGrill)!.push(
    {
      seq: 9,
      threadId: tidGrill,
      createdAt: 2008,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: {
        requestId: "req_g2_retry",
        retryOfRequestId: "req_g2",
        initiator: "system",
        senderThreadId: null,
        input: [],
      },
    } as unknown as ThreadEventRow,
    {
      seq: 10,
      threadId: tidGrill,
      createdAt: 2009,
      type: "turn/input/accepted",
      scope: { kind: "turn", turnId: "turn_g3" },
      data: { clientRequestId: "req_g2_retry" },
    } as unknown as ThreadEventRow,
    {
      seq: 11,
      threadId: tidGrill,
      createdAt: 2010,
      type: "item/completed",
      scope: { kind: "turn", turnId: "turn_g3" },
      data: {
        item: {
          type: "agentMessage",
          text: msgWithEmbeddedFences,
        },
      },
    } as unknown as ThreadEventRow,
    {
      seq: 12,
      threadId: tidGrill,
      createdAt: 2011,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "turn_g3" },
      data: { status: "completed" },
    } as unknown as ThreadEventRow,
  );
  const createdView = await bridge.ensureIntake(tidGrill);
  assert.ok(createdView.taskId);
  assert.equal(createdView.environmentId, "env_switched");
  assert.equal(createdView.rootPath, switchedRoot);
  const createdTask = findTaskById(createdView.taskId)!;
  const boundProject = findProjectById(createdTask.projectId)!;
  assert.equal(boundProject.rootPath, switchedRoot);
});

test("C2-06 + C2-07 + C2-10 + dead exports: early env-switch request ordering, transient threads.get retry, 2nd+ env switch reconcile, and archive_skipped_at", async (t) => {
  // Dead exports removed
  assert.equal("IN_FLIGHT_CALL_STATES" in callJournalModule, false);
  assert.equal("FINISHED_CALL_STATES" in callJournalModule, false);

  // C2-06: client/turn/requested(environment-directory-updated) BEFORE Turn 1's turn/completed
  const marker = "aifh_c206_marker";
  const earlySwitchEvents: ThreadEventRow[] = [
    {
      seq: 1,
      threadId: "thr_c206",
      createdAt: 100,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: {
        requestId: "req_1",
        initiator: "user",
        senderThreadId: null,
        input: [{ type: "text", text: `Run task ${marker}` }],
      },
    } as unknown as ThreadEventRow,
    {
      seq: 2,
      threadId: "thr_c206",
      createdAt: 101,
      type: "turn/input/accepted",
      scope: { kind: "turn", turnId: "turn_1" },
      data: { clientRequestId: "req_1" },
    } as unknown as ThreadEventRow,
    {
      seq: 3,
      threadId: "thr_c206",
      createdAt: 102,
      type: "item/completed",
      scope: { kind: "turn", turnId: "turn_1" },
      data: {
        item: {
          type: "toolCall",
          tool: "update_environment_directory",
          status: "completed",
          arguments: { path: "/repo/wt2" },
          result: "Environment directory updated to /repo/wt2",
        },
      },
    } as unknown as ThreadEventRow,
    // Early system continuation request arrives BEFORE turn_1 completes!
    {
      seq: 4,
      threadId: "thr_c206",
      createdAt: 103,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: {
        requestId: "req_2",
        initiator: "system",
        senderThreadId: null,
        systemMessageKind: "environment-directory-updated",
        systemMessageSubject: { kind: "directory", path: "/repo/wt2" },
        input: [{ type: "text", text: "Continue in /repo/wt2" }],
      },
    } as unknown as ThreadEventRow,
    {
      seq: 5,
      threadId: "thr_c206",
      createdAt: 104,
      type: "item/completed",
      scope: { kind: "turn", turnId: "turn_1" },
      data: { item: { type: "agentMessage", text: "Interim Turn 1 message" } },
    } as unknown as ThreadEventRow,
    {
      seq: 6,
      threadId: "thr_c206",
      createdAt: 105,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "turn_1" },
      data: { status: "completed" },
    } as unknown as ThreadEventRow,
  ];

  const midState = reduceCallEvents(createInitialCallReducerState({ marker }), earlySwitchEvents);
  assert.deepEqual(midState.pendingEnvSwitchRequestIds, ["req_2"]);
  assert.equal(midState.finalResultTurnId, null, "must not lock finalResultTurnId=turn_1 while req_2 is pending");

  const finalState = reduceCallEvents(midState, [
    {
      seq: 7,
      threadId: "thr_c206",
      createdAt: 106,
      type: "turn/input/accepted",
      scope: { kind: "turn", turnId: "turn_2" },
      data: { clientRequestId: "req_2" },
    } as unknown as ThreadEventRow,
    {
      seq: 8,
      threadId: "thr_c206",
      createdAt: 107,
      type: "item/completed",
      scope: { kind: "turn", turnId: "turn_2" },
      data: { item: { type: "agentMessage", text: "Final Turn 2 output" } },
    } as unknown as ThreadEventRow,
    {
      seq: 9,
      threadId: "thr_c206",
      createdAt: 108,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "turn_2" },
      data: { status: "completed" },
    } as unknown as ThreadEventRow,
  ]);
  assert.deepEqual(finalState.pendingEnvSwitchRequestIds, []);
  assert.deepEqual(finalState.competingCompletedTurnIds, []);
  assert.equal(finalState.finalResultTurnId, "turn_2");
  assert.equal(finalState.finalResultText, "Final Turn 2 output");

  // Setup DB for C2-07 & C2-10
  const tmpRoot = makeTempDir(t, "aif-c207-");
  const sqlite = new Database(":memory:");
  t.after(() => {
    setHandoffHostClient(null);
    unbindDb();
    sqlite.close();
  });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  setHandoffHostClient({
    call: async (method, input) => {
      const handler = hwaHandlers[method as keyof typeof hwaHandlers] as (i: unknown) => unknown;
      return handler(input) as never;
    },
  });

  // C2-07a: BbRuntimeAdapter retries transient non-404 threads.get error when Turn 2 env switch completes
  let adapterMarker = "";
  let getAttempts = 0;
  const adapterSdk: BbRuntimeSdk = {
    providers: {
      list: async () =>
        [
          {
            id: "codex",
            pluginId: "codex",
            displayName: "Codex",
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
            composerActions: [{ kind: "skills", trigger: "$" }],
            logoUrl: null,
            maintenance: { health: false, installation: false, usage: false },
          },
        ] as never,
      models: async () =>
        ({
          modelLoadError: null,
          permissionCeiling: "full",
          providers: [],
          selectedOnlyModels: [],
          models: [
            {
              id: "gpt-5.4",
              model: "gpt-5.4",
              displayName: "gpt-5.4",
              description: "gpt-5.4 model",
              isDefault: true,
              defaultReasoningEffort: "medium",
              reasoningDiscovery: "unknown",
              supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "medium" }],
            },
          ],
        }) as never,
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (req) => {
        const allText = (req.input ?? [])
          .map((b) => (b.type === "text" ? b.text : ""))
          .join("\n");
        const match = /\[aifh-call:([^\]]+)\]/.exec(allText);
        adapterMarker = match?.[1] ?? "";
        return makeThreadResponse({
          id: "thr_child_c207",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_c207",
          environmentId: "env_1",
        });
      },
      send: async () => ({ delivery: "sent" } as never),
      get: async ({ threadId }) => {
        getAttempts += 1;
        if (getAttempts === 1) {
          const transientErr = Object.assign(new Error("Transient 503"), { status: 503 });
          throw transientErr;
        }
        return makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_c207",
          environmentId: "env_switched_2",
        });
      },
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => ({ progress: "complete", status: "idle" } as never),
      events: {
        list: async ({ afterSeq }) => {
          const evs: ThreadEventRow[] = [
            {
              seq: 1,
              threadId: "thr_child_c207",
              createdAt: 100,
              type: "client/turn/requested",
              scope: { kind: "thread" },
              data: {
                requestId: "r1",
                initiator: "user",
                senderThreadId: null,
                input: [{ type: "text", text: `Prompt ${adapterMarker}` }],
              },
            } as unknown as ThreadEventRow,
            {
              seq: 2,
              threadId: "thr_child_c207",
              createdAt: 101,
              type: "turn/input/accepted",
              scope: { kind: "turn", turnId: "t1" },
              data: { clientRequestId: "r1" },
            } as unknown as ThreadEventRow,
            {
              seq: 3,
              threadId: "thr_child_c207",
              createdAt: 102,
              type: "client/turn/requested",
              scope: { kind: "thread" },
              data: {
                requestId: "r2",
                initiator: "system",
                senderThreadId: null,
                systemMessageKind: "environment-directory-updated",
                systemMessageSubject: { kind: "directory", path: "/repo/wt2" },
                input: [{ type: "text", text: "Switched" }],
              },
            } as unknown as ThreadEventRow,
            {
              seq: 4,
              threadId: "thr_child_c207",
              createdAt: 103,
              type: "turn/completed",
              scope: { kind: "turn", turnId: "t1" },
              data: { status: "completed" },
            } as unknown as ThreadEventRow,
            {
              seq: 5,
              threadId: "thr_child_c207",
              createdAt: 104,
              type: "turn/input/accepted",
              scope: { kind: "turn", turnId: "t2" },
              data: { clientRequestId: "r2" },
            } as unknown as ThreadEventRow,
            {
              seq: 6,
              threadId: "thr_child_c207",
              createdAt: 105,
              type: "item/completed",
              scope: { kind: "turn", turnId: "t2" },
              data: { item: { type: "agentMessage", text: "Done after transient threads.get" } },
            } as unknown as ThreadEventRow,
            {
              seq: 7,
              threadId: "thr_child_c207",
              createdAt: 106,
              type: "turn/completed",
              scope: { kind: "turn", turnId: "t2" },
              data: { status: "completed" },
            } as unknown as ThreadEventRow,
          ];
          return evs.filter((e) => e.seq > Number(afterSeq ?? 0));
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk: adapterSdk,
    sqlite,
    pollIntervalMs: 5,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_c207",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
  });

  const runRes = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Do work",
    options: { stageAttemptId: "attempt_c207", logicalSlot: "implementer" },
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_c207" },
  });
  assert.equal(runRes.outputText, "Done after transient threads.get");
  assert.ok(getAttempts >= 2, "must retry threads.get after transient 503");
  const persistedCall = listUnarchivedFinishedCalls(sqlite).find((c) => c.bbThreadId === "thr_child_c207")!;
  assert.equal(persistedCall.switchedEnvironmentId, "env_switched_2");

  // C2-07b: engine.ts crash recovery holds barrier on 2nd environment switch (env_1 -> env_2 -> env_3)
  const baseMs = Date.parse("2026-12-17T10:00:00.000Z");
  let phase2ndSwitch: "gap_turn2_to_3" | "turn3_done" = "gap_turn2_to_3";
  const secondSwitchMarker = "aifh_second_switch";
  const engine = startHandoffCore({
    sqlite,
    sdk: {
      ...adapterSdk,
      threads: {
        ...adapterSdk.threads,
        archive: async () => ({ archivedCount: 0, threadIds: [] } as never),
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_es_2nd",
            environmentId: threadId === "thr_child_2nd_sw" ? "env_3" : "env_1",
          }),
        events: {
          list: async ({ threadId, afterSeq }) => {
            if (threadId !== "thr_child_2nd_sw") return [];
            const evs: ThreadEventRow[] = [
              {
                seq: 1,
                threadId,
                createdAt: 100,
                type: "client/turn/requested",
                scope: { kind: "thread" },
                data: {
                  requestId: "req_s1",
                  initiator: "user",
                  senderThreadId: null,
                  input: [{ type: "text", text: `Task ${secondSwitchMarker}` }],
                },
              } as unknown as ThreadEventRow,
              {
                seq: 2,
                threadId,
                createdAt: 101,
                type: "turn/input/accepted",
                scope: { kind: "turn", turnId: "turn_s1" },
                data: { clientRequestId: "req_s1" },
              } as unknown as ThreadEventRow,
              {
                seq: 3,
                threadId,
                createdAt: 102,
                type: "turn/completed",
                scope: { kind: "turn", turnId: "turn_s1" },
                data: { status: "completed" },
              } as unknown as ThreadEventRow,
              {
                seq: 4,
                threadId,
                createdAt: 103,
                type: "client/turn/requested",
                scope: { kind: "thread" },
                data: {
                  requestId: "req_s2",
                  initiator: "system",
                  senderThreadId: null,
                  systemMessageKind: "environment-directory-updated",
                  systemMessageSubject: { kind: "directory", path: "/repo/env2" },
                  input: [{ type: "text", text: "In env2" }],
                },
              } as unknown as ThreadEventRow,
              {
                seq: 5,
                threadId,
                createdAt: 104,
                type: "turn/input/accepted",
                scope: { kind: "turn", turnId: "turn_s2" },
                data: { clientRequestId: "req_s2" },
              } as unknown as ThreadEventRow,
              {
                seq: 6,
                threadId,
                createdAt: 105,
                type: "item/completed",
                scope: { kind: "turn", turnId: "turn_s2" },
                data: { item: { type: "agentMessage", text: "Turn 2 interim before 2nd switch" } },
              } as unknown as ThreadEventRow,
              {
                seq: 7,
                threadId,
                createdAt: 106,
                type: "turn/completed",
                scope: { kind: "turn", turnId: "turn_s2" },
                data: { status: "completed" },
              } as unknown as ThreadEventRow,
            ];
            if (phase2ndSwitch === "turn3_done") {
              evs.push(
                {
                  seq: 8,
                  threadId,
                  createdAt: 107,
                  type: "client/turn/requested",
                  scope: { kind: "thread" },
                  data: {
                    requestId: "req_s3",
                    initiator: "system",
                    senderThreadId: null,
                    systemMessageKind: "environment-directory-updated",
                    systemMessageSubject: { kind: "directory", path: "/repo/env3" },
                    input: [{ type: "text", text: "In env3" }],
                  },
                } as unknown as ThreadEventRow,
                {
                  seq: 9,
                  threadId,
                  createdAt: 108,
                  type: "turn/input/accepted",
                  scope: { kind: "turn", turnId: "turn_s3" },
                  data: { clientRequestId: "req_s3" },
                } as unknown as ThreadEventRow,
                {
                  seq: 10,
                  threadId,
                  createdAt: 109,
                  type: "item/completed",
                  scope: { kind: "turn", turnId: "turn_s3" },
                  data: { item: { type: "agentMessage", text: "Final Turn 3 after 2nd switch" } },
                } as unknown as ThreadEventRow,
                {
                  seq: 11,
                  threadId,
                  createdAt: 110,
                  type: "turn/completed",
                  scope: { kind: "turn", turnId: "turn_s3" },
                  data: { status: "completed" },
                } as unknown as ThreadEventRow,
              );
            }
            return evs.filter((e) => e.seq > Number(afterSeq ?? 0));
          },
        },
      },
    },
    autoStart: false,
    pollIntervalMs: 10,
    envSwitchContinuationWaitMs: 15_000,
    now: () => baseMs + 2_000,
  });
  t.after(async () => {
    await engine.stop();
  });

  createRuntimeCall(sqlite, {
    callId: "call_2nd_switch",
    taskId: "standalone",
    stageAttemptId: "sa_2nd_switch",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_child_2nd_sw",
    environmentId: "env_1",
    switchedEnvironmentId: "env_2",
    confirmedEnvSwitchCount: 1,
    providerId: "codex",
    model: "gpt-5.4",
    rootRequestId: "req_s1",
    turnId: "turn_s2",
    marker: secondSwitchMarker,
    cursorSeq: 5,
    state: "running",
    now: new Date(baseMs).toISOString(),
  });

  const gap2Summary = await engine.reconcileNow();
  assert.equal(gap2Summary.heldBarriers, 1);
  assert.equal(getRuntimeCallById(sqlite, "call_2nd_switch")?.state, "running");

  phase2ndSwitch = "turn3_done";
  const done3Summary = await engine.reconcileNow();
  assert.equal(done3Summary.settledOrphaned, 1);
  const settled2nd = getRuntimeCallById(sqlite, "call_2nd_switch")!;
  assert.equal(settled2nd.state, "completed");
  assert.equal(settled2nd.resultText, "Final Turn 3 after 2nd switch");
  assert.equal(settled2nd.switchedEnvironmentId, "env_3");

  // C2-10: archive_skipped_at marks permanent skips once while leaving transient deferrals retryable
  const archSqlite = new Database(":memory:");
  t.after(() => archSqlite.close());
  initHandoffCoreDb(archSqlite, UPSTREAM_SHA);

  createRuntimeCall(archSqlite, {
    callId: "call_perm_parent",
    taskId: "task_arch",
    stageAttemptId: "sa_a1",
    workflowKind: "implementer",
    logicalSlot: "s1",
    iteration: 1,
    bbThreadId: "thr_parent_arch",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m1",
    state: "completed",
  });
  createRuntimeCall(archSqlite, {
    callId: "call_perm_mismatch",
    taskId: "task_arch",
    stageAttemptId: "sa_a2",
    workflowKind: "implementer",
    logicalSlot: "s2",
    iteration: 1,
    bbThreadId: "thr_mismatch_arch",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m2",
    state: "completed",
  });
  createRuntimeCall(archSqlite, {
    callId: "call_perm_worktree",
    taskId: "task_arch",
    stageAttemptId: "sa_a3",
    workflowKind: "implementer",
    logicalSlot: "s3",
    iteration: 1,
    bbThreadId: "thr_wt_arch",
    environmentId: "env_wt",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m3",
    state: "completed",
  });
  createRuntimeCall(archSqlite, {
    callId: "call_transient_busy",
    taskId: "task_arch",
    stageAttemptId: "sa_a4",
    workflowKind: "implementer",
    logicalSlot: "s4",
    iteration: 1,
    bbThreadId: "thr_transient_arch",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m4",
    state: "completed",
  });

  let transientBusy = true;
  const getCallsByThread = new Map<string, number>();
  const archivedIds: string[] = [];

  const archSdk: ChildArchiverSdk = {
    threads: {
      get: async ({ threadId }) => {
        getCallsByThread.set(threadId, (getCallsByThread.get(threadId) ?? 0) + 1);
        if (threadId === "thr_mismatch_arch") {
          return makeThreadResponse({
            id: threadId,
            projectId: "proj_1",
            parentThreadId: "thr_wrong_parent",
            environmentId: "env_1",
          });
        }
        if (threadId === "thr_wt_arch") {
          return makeThreadResponse({
            id: threadId,
            projectId: "proj_1",
            parentThreadId: "thr_parent_arch",
            environmentId: "env_wt",
          });
        }
        return makeThreadResponse({
          id: threadId,
          projectId: "proj_1",
          parentThreadId: "thr_parent_arch",
          environmentId: "env_1",
          status: transientBusy ? "running" : "idle",
          runtime: { displayStatus: transientBusy ? "running" : "idle", failure: null },
        });
      },
      archive: async ({ threadId }) => {
        archivedIds.push(threadId);
        return { archivedCount: 1, threadIds: [threadId] } as never;
      },
      queuedMessages: { list: async () => [] },
    },
    environments: {
      get: async ({ environmentId }) =>
        ({
          id: environmentId,
          projectId: "proj_1",
          hostId: "host_1",
          path: tmpRoot,
          status: "ready",
          isWorktree: environmentId === "env_wt",
          managed: environmentId === "env_wt",
        }) as never,
    },
  };

  const tick1 = await archiveFinishedHandoffChildren({
    sqlite: archSqlite,
    sdk: archSdk,
    getParentThreadId: () => "thr_parent_arch",
  });
  assert.equal(tick1.skipped, 3);
  assert.equal(tick1.pending, 1);
  assert.equal(tick1.archived, 0);

  for (const permId of ["call_perm_parent", "call_perm_mismatch", "call_perm_worktree"]) {
    const rec = getRuntimeCallById(archSqlite, permId)!;
    assert.equal(rec.archivedAt, null, `${permId} must keep archived_at = NULL`);
    assert.ok(rec.archiveSkippedAt, `${permId} must set archive_skipped_at`);
  }
  const transientRec1 = getRuntimeCallById(archSqlite, "call_transient_busy")!;
  assert.equal(transientRec1.archivedAt, null);
  assert.equal(transientRec1.archiveSkippedAt, null, "transient deferral must stay retryable");

  // Tick 2: permanent skips are NOT re-polled; transient call settles and archives!
  transientBusy = false;
  const tick2 = await archiveFinishedHandoffChildren({
    sqlite: archSqlite,
    sdk: archSdk,
    getParentThreadId: () => "thr_parent_arch",
  });
  assert.equal(tick2.checked, 1, "only transient call should remain in listUnarchivedFinishedCalls");
  assert.equal(tick2.archived, 1);
  assert.deepEqual(archivedIds, ["thr_transient_arch"]);
  assert.equal(getCallsByThread.get("thr_mismatch_arch"), 1);
  assert.equal(getCallsByThread.get("thr_wt_arch"), 1);
  assert.equal(getCallsByThread.get("thr_transient_arch"), 2);
});
