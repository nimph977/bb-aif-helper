import type Database from "better-sqlite3";
import { getDb } from "../shared/db.js";
import { logger } from "../shared/logger.js";

/**
 * Tests the plan leaves for after the cycle: they need a password, a database or an access the agents do
 * not have. The planner lists them in the last section of the plan:
 *
 *     ## Tests after the cycle            (or: ## Тесты после цикла)
 *     - Command: `npm run test:sql`       (or: Команда)
 *       Needs: the test database          (or: Нужно)
 *       Run by: the maintainer            (or: Запускает)
 *
 * The section is copied when coding starts for the first time, before the coder runs. Pauses, retries and
 * reworks keep that copy, so no agent of the cycle can add a test that is in its way; only new planning
 * replaces it. Anything unclear is left out: such a test is then an ordinary one.
 *
 * A listed test that did run and failed is an ordinary one too, until Verify passes or the task is planned again.
 */
const log = logger("tests-after-cycle");

export interface TestAfterCycle {
  command: string;
  needs?: string;
  runBy?: string;
  /** It ran in this Verify and failed: it holds the stage until it passes. */
  failed?: boolean;
}

const SECTION = /^ {0,3}(#{1,6})\s+(?:Тесты после цикла|Tests after the cycle)\s*:?\s*#*\s*$/i;
const HEADING = /^ {0,3}(#{1,6})\s/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BULLET = /^ {0,3}[-*+]\s/;
// A checkbox is tolerated: plan-checker or the planner may have turned the bullet into one.
const COMMAND = /^ {0,3}[-*+]\s+(?:\[[ xX]\]\s+)?(?:Команда|Command)\s*:\s*(`+)(.+?)\1\s*$/i;
const NEEDS = /^\s+(?:Нужно|Needs)\s*:\s*(\S.*)$/i;
const RUN_BY = /^\s+(?:Запускает|Run by)\s*:\s*(\S.*)$/i;

export function parseTestsAfterCycle(planText: string | null | undefined): TestAfterCycle[] {
  const tests: TestAfterCycle[] = [];
  let fence = "";
  let level = 0;
  let current: TestAfterCycle | null = null;
  for (const line of (planText ?? "").replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const mark = FENCE.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = "";
      current = null;
      continue;
    }
    if (fence) continue;
    const heading = HEADING.exec(line);
    if (heading) {
      const section = SECTION.exec(line);
      if (section) level = section[1]!.length;
      else if (heading[1]!.length <= level) level = 0;
      current = null;
      continue;
    }
    if (level === 0) continue;
    const command = COMMAND.exec(line);
    if (command && !command[2]!.includes("`") && command[2]!.trim()) {
      current = { command: command[2]!.trim() };
      tests.push(current);
    } else if (BULLET.test(line)) {
      current = null;
    } else if (current) {
      const needs = NEEDS.exec(line)?.[1];
      const runBy = RUN_BY.exec(line)?.[1];
      if (needs) current.needs = needs.trim();
      if (runBy) current.runBy = runBy.trim();
    }
  }
  return tests;
}

export function ensureTestsAfterCycleTable(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS aifh_tests_after_cycle (
      task_id TEXT PRIMARY KEY,
      tests_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS trg_aifh_tests_after_cycle_new_plan
      AFTER UPDATE OF status ON tasks
      FOR EACH ROW
      WHEN NEW.status IN ('backlog', 'planning', 'improve', 'verified')
      BEGIN
        DELETE FROM aifh_tests_after_cycle WHERE task_id = NEW.id;
      END;
    CREATE TRIGGER IF NOT EXISTS trg_aifh_tests_after_cycle_task_delete
      AFTER DELETE ON tasks
      FOR EACH ROW
      BEGIN
        DELETE FROM aifh_tests_after_cycle WHERE task_id = OLD.id;
      END;
  `);
}

function client(): Database.Database {
  return (getDb() as unknown as { $client: Database.Database }).$client;
}

/** Called before the coder runs. Only the first call after planning counts, even if it finds no section. */
export function rememberTestsAfterCycle(taskId: string, planText: string | null | undefined): void {
  const tests = parseTestsAfterCycle(planText);
  const { changes } = client()
    .prepare("INSERT OR IGNORE INTO aifh_tests_after_cycle (task_id, tests_json, created_at) VALUES (?, ?, ?)")
    .run(taskId, JSON.stringify(tests), new Date().toISOString());
  if (changes > 0 && tests.length > 0) log.info({ taskId, tests: tests.length }, "Plan leaves tests for after the cycle");
}

/** Remembers listed tests that ran and failed; `null` forgets them once Verify passes. */
export function markFailedAfterCycle(taskId: string, commands: readonly string[] | null): void {
  const tests = testsAfterCycle(taskId);
  if (commands ? commands.length === 0 : !tests.some(({ failed }) => failed)) return;
  const next = tests.map(({ failed, ...test }) =>
    commands && (failed || commands.includes(test.command)) ? { ...test, failed: true } : test,
  );
  client().prepare("UPDATE aifh_tests_after_cycle SET tests_json = ? WHERE task_id = ?").run(JSON.stringify(next), taskId);
}

export function testsAfterCycle(taskId: string): TestAfterCycle[] {
  const row = client().prepare("SELECT tests_json FROM aifh_tests_after_cycle WHERE task_id = ?").get(taskId) as
    | { tests_json: string }
    | undefined;
  return row ? (JSON.parse(row.tests_json) as TestAfterCycle[]) : [];
}
