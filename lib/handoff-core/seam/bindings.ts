import type Database from "better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { bindDb } from "../shared/db.js";
import { logger } from "../shared/logger.js";
import type * as schema from "../shared/schema.js";
import { ensureTestsAfterCycleTable } from "./tests-after-cycle.js";
import { ensureVerifyClosureTable } from "./verify-closure.js";

const dbLog = logger("db");
const log = logger("bindings");

export type PathFlavor = "posix" | "win32";

export interface BindProjectInput {
  projectId: string;
  hostId: string;
  rootPath: string;
  pathFlavor: PathFlavor;
  bbProjectId?: string | null;
  bbEnvironmentId?: string | null;
}

export interface ProjectBinding {
  projectId: string;
  hostId: string;
  rootPath: string;
  rootKey: string;
  pathFlavor: PathFlavor;
  bbProjectId: string | null;
  bbEnvironmentId: string | null;
  createdAt: string;
}

interface BindingDbRow {
  project_id: string;
  host_id: string;
  root_path: string;
  root_key: string;
  path_flavor: PathFlavor;
  bb_project_id: string | null;
  bb_environment_id: string | null;
  created_at: string;
}

const UPSTREAM_TABLES = [
  "projects",
  "app_settings",
  "participants",
  "participant_sessions",
  "tasks",
  "task_comments",
  "task_assignments",
  "task_executor_history",
  "audit_events",
  "github_repositories",
  "github_issues",
  "runtime_profiles",
  "chat_sessions",
  "thread_objectives",
  "thread_task_links",
  "chat_messages",
  "usage_events",
  "runtime_warmup_sessions",
  "codex_sessions",
  "codex_session_files",
  "codex_limit_heads",
  "codex_limit_history",
  "codex_index_cursors",
] as const;

let _sqlite: Database.Database | null = null;

function requireSqlite(): Database.Database {
  if (!_sqlite) {
    throw new Error("handoff-core: bindings database is not initialized");
  }
  return _sqlite;
}

function rowToBinding(row: BindingDbRow): ProjectBinding {
  return {
    projectId: row.project_id,
    hostId: row.host_id,
    rootPath: row.root_path,
    rootKey: row.root_key,
    pathFlavor: row.path_flavor,
    bbProjectId: row.bb_project_id,
    bbEnvironmentId: row.bb_environment_id,
    createdAt: row.created_at,
  };
}

function detectPathFlavor(rawPath: string): PathFlavor {
  if (
    /^[A-Za-z]:([\\/]|$)/.test(rawPath) ||
    /^\\\\[^\\/]+[\\/]+[^\\/]+/.test(rawPath) ||
    /^\/\/[^/]+\/[^/]+/.test(rawPath)
  ) {
    return "win32";
  }
  return "posix";
}

function assertAbsoluteForFlavor(rawPath: string, flavor: PathFlavor): void {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("Путь к проекту не может быть пустым.");
  }
  if (flavor === "win32") {
    const isDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
    const isUnc = /^(\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+/.test(trimmed);
    if (!isDrive && !isUnc) {
      throw new Error(`Ожидался абсолютный путь Windows, получено: «${rawPath}».`);
    }
    return;
  }
  if (!trimmed.startsWith("/")) {
    throw new Error(`Ожидался абсолютный POSIX-путь, получено: «${rawPath}».`);
  }
}

/**
 * Normalize a workspace path into a canonical lookup/uniqueness key:
 * - normalizes slashes and trims trailing separators (preserving `/` and `c:/`)
 * - maps macOS `/private/var` and `/private/tmp` symlinks to `/var` and `/tmp`
 * - lowercases Windows paths always and POSIX paths on macOS (`darwin`)
 */
export function normalizeBindingRootKey(rawPath: string, flavor: PathFlavor): string {
  const trimmed = rawPath.trim();
  if (flavor === "win32") {
    let p = trimmed.replaceAll("\\", "/");
    if (p.startsWith("//")) {
      p = `//${p.slice(2).replace(/\/+/g, "/")}`;
    } else {
      p = p.replace(/\/+/g, "/");
    }
    if (/^[A-Za-z]:$/.test(p)) {
      p = `${p}/`;
    } else if (!/^[A-Za-z]:\/$/.test(p)) {
      p = p.replace(/\/+$/, "");
    }
    return p.toLowerCase();
  }

  let p = trimmed.replaceAll("\\", "/").replace(/\/+/g, "/");
  if (p.length > 1) {
    p = p.replace(/\/+$/, "") || "/";
  }
  if (p.startsWith("/private/var/")) p = p.slice("/private".length);
  else if (p === "/private/var") p = "/var";
  else if (p.startsWith("/private/tmp/")) p = p.slice("/private".length);
  else if (p === "/private/tmp") p = "/tmp";

  const isDarwin = typeof process !== "undefined" && process.platform === "darwin";
  return isDarwin ? p.toLowerCase() : p;
}

function isSegmentPrefix(targetKey: string, rootKey: string): boolean {
  if (targetKey === rootKey) return true;
  if (rootKey === "/") return targetKey.startsWith("/");
  if (rootKey.endsWith("/")) return targetKey.startsWith(rootKey);
  return targetKey.startsWith(`${rootKey}/`);
}

function upsertMeta(sqlite: Database.Database, key: string, value: string): void {
  sqlite
    .prepare(
      `
      INSERT INTO aifh_meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `,
    )
    .run(key, value);
}

function readMeta(sqlite: Database.Database, key: string): string | undefined {
  const row = sqlite.prepare("SELECT value FROM aifh_meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/**
 * Initialize `aifh_meta` and `aifh_project_bindings`, guard against foreign
 * schemas occupying the same SQLite database, and bind `handoff-core` tables.
 */
export function initHandoffCoreDb(
  sqlite: Database.Database,
  upstreamSha: string,
): BetterSQLite3Database<typeof schema> {
  const startMs = Date.now();

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS aifh_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS aifh_project_bindings (
      project_id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      root_path TEXT NOT NULL,
      root_key TEXT NOT NULL UNIQUE,
      path_flavor TEXT NOT NULL CHECK (path_flavor IN ('posix', 'win32')),
      bb_project_id TEXT,
      bb_environment_id TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const coreInitialized = readMeta(sqlite, "core_initialized");
  if (coreInitialized !== "1") {
    const userVersion = (sqlite.pragma("user_version", { simple: true }) as number) ?? 0;
    const placeholders = UPSTREAM_TABLES.map(() => "?").join(", ");
    const existingTables = sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`,
      )
      .all(...UPSTREAM_TABLES) as Array<{ name: string }>;

    if (userVersion !== 0 || existingTables.length > 0) {
      const tableList = existingTables.map((row) => row.name).join(", ") || "none";
      throw new Error(
        `База данных уже занята чужим кодом до инициализации handoff-core (PRAGMA user_version=${userVersion}, конфликтующие таблицы: ${tableList}).`,
      );
    }
  }

  const db = bindDb(sqlite);
  ensureVerifyClosureTable(sqlite);
  ensureTestsAfterCycleTable(sqlite);
  _sqlite = sqlite;

  const userVersion = (sqlite.pragma("user_version", { simple: true }) as number) ?? 0;
  const foreignKeys = (sqlite.pragma("foreign_keys", { simple: true }) as number) ?? 0;
  const journalMode = String(sqlite.pragma("journal_mode", { simple: true }) ?? "");

  upsertMeta(sqlite, "core_initialized", "1");
  upsertMeta(sqlite, "upstream_sha", upstreamSha);
  upsertMeta(sqlite, "core_user_version", String(userVersion));

  const elapsedMs = Date.now() - startMs;
  dbLog.info(
    { userVersion, foreignKeys, journalMode, elapsedMs },
    "initialized",
  );

  return db;
}

/**
 * Bind a `handoff-core` project to a BB host and root path.
 * Enforces the v1 invariant that one normalized `root_key` cannot belong to two hosts.
 */
export function bindProject(input: BindProjectInput): void {
  const sqlite = requireSqlite();
  assertAbsoluteForFlavor(input.rootPath, input.pathFlavor);
  const rootKey = normalizeBindingRootKey(input.rootPath, input.pathFlavor);

  const existingByKey = sqlite
    .prepare("SELECT * FROM aifh_project_bindings WHERE root_key = ?")
    .get(rootKey) as BindingDbRow | undefined;

  if (existingByKey) {
    if (existingByKey.host_id !== input.hostId) {
      log.debug(
        {
          projectId: input.projectId,
          hostId: input.hostId,
          ownerHostId: existingByKey.host_id,
          rootKey,
        },
        "bindProject rejected due to root_key collision across hosts",
      );
      throw new Error(
        `Путь «${input.rootPath}» уже привязан к Handoff на хосте «${existingByKey.host_id}». В v1 один путь нельзя подключать одновременно на двух хостах.`,
      );
    }

    if (existingByKey.project_id !== input.projectId) {
      log.debug(
        {
          projectId: input.projectId,
          existingProjectId: existingByKey.project_id,
          hostId: input.hostId,
          rootKey,
        },
        "bindProject rejected due to root_key already bound to another project",
      );
      throw new Error(
        `Путь «${input.rootPath}» уже привязан к проекту «${existingByKey.project_id}» на хосте «${existingByKey.host_id}».`,
      );
    }
  }

  const now = new Date().toISOString();
  sqlite
    .prepare(
      `
      INSERT INTO aifh_project_bindings (
        project_id,
        host_id,
        root_path,
        root_key,
        path_flavor,
        bb_project_id,
        bb_environment_id,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        host_id = excluded.host_id,
        root_path = excluded.root_path,
        root_key = excluded.root_key,
        path_flavor = excluded.path_flavor,
        bb_project_id = excluded.bb_project_id,
        bb_environment_id = excluded.bb_environment_id
      `,
    )
    .run(
      input.projectId,
      input.hostId,
      input.rootPath,
      rootKey,
      input.pathFlavor,
      input.bbProjectId ?? null,
      input.bbEnvironmentId ?? null,
      now,
    );

  log.debug(
    {
      projectId: input.projectId,
      hostId: input.hostId,
      pathFlavor: input.pathFlavor,
      rootKey,
    },
    "bindProject saved",
  );
}

/**
 * Remove a project binding unless the project still has active pipeline tasks.
 */
export function unbindProject(projectId: string): void {
  const sqlite = requireSqlite();
  const existing = sqlite
    .prepare("SELECT project_id FROM aifh_project_bindings WHERE project_id = ?")
    .get(projectId) as { project_id: string } | undefined;

  if (!existing) return;

  const activeRow = sqlite
    .prepare(
      `
      SELECT count(*) AS count
      FROM tasks
      WHERE project_id = ?
        AND status NOT IN ('backlog', 'done', 'verified')
      `,
    )
    .get(projectId) as { count: number };

  if (activeRow.count > 0) {
    throw new Error(
      `Нельзя отвязать проект «${projectId}»: у него есть активные задачи (${activeRow.count}).`,
    );
  }

  sqlite
    .prepare("DELETE FROM aifh_project_bindings WHERE project_id = ?")
    .run(projectId);

  log.debug({ projectId }, "unbindProject removed");
}

export function getProjectBinding(projectId: string): ProjectBinding | null {
  const sqlite = requireSqlite();
  const row = sqlite
    .prepare("SELECT * FROM aifh_project_bindings WHERE project_id = ?")
    .get(projectId) as BindingDbRow | undefined;
  return row ? rowToBinding(row) : null;
}

export function listProjectBindings(): ProjectBinding[] {
  const sqlite = requireSqlite();
  const rows = sqlite
    .prepare("SELECT * FROM aifh_project_bindings ORDER BY created_at ASC, project_id ASC")
    .all() as BindingDbRow[];
  return rows.map(rowToBinding);
}

/**
 * Find a binding whose normalized `root_key` matches `targetPath` exactly.
 * Unlike `hostForPath`, never falls back to an ancestor/parent project binding.
 */
export function findExactProjectBinding(targetPath: string): ProjectBinding | null {
  const sqlite = requireSqlite();
  const trimmed = targetPath.trim();
  if (!trimmed) return null;

  const targetFlavor = detectPathFlavor(trimmed);
  if (targetFlavor === "posix" && !trimmed.startsWith("/")) {
    return null;
  }

  const targetKey = normalizeBindingRootKey(trimmed, targetFlavor);
  const row = sqlite
    .prepare("SELECT * FROM aifh_project_bindings WHERE root_key = ? AND path_flavor = ?")
    .get(targetKey, targetFlavor) as BindingDbRow | undefined;

  const resolved = row ? rowToBinding(row) : null;
  log.debug(
    {
      targetFlavor,
      targetKey,
      matchedProjectId: resolved?.projectId ?? null,
      matchedHostId: resolved?.hostId ?? null,
    },
    "findExactProjectBinding lookup",
  );
  return resolved;
}

/**
 * Find the binding whose `root_key` is the longest segment-boundary prefix of `targetPath`.
 */
export function hostForPath(targetPath: string): ProjectBinding | null {
  const sqlite = requireSqlite();
  const trimmed = targetPath.trim();
  if (!trimmed) return null;

  const targetFlavor = detectPathFlavor(trimmed);
  if (targetFlavor === "posix" && !trimmed.startsWith("/")) {
    return null;
  }

  const targetKey = normalizeBindingRootKey(trimmed, targetFlavor);
  const rows = sqlite
    .prepare("SELECT * FROM aifh_project_bindings WHERE path_flavor = ?")
    .all(targetFlavor) as BindingDbRow[];

  let best: BindingDbRow | null = null;
  for (const row of rows) {
    if (!isSegmentPrefix(targetKey, row.root_key)) continue;
    if (!best || row.root_key.length > best.root_key.length) {
      best = row;
    }
  }

  const resolved = best ? rowToBinding(best) : null;
  log.debug(
    {
      targetFlavor,
      targetKey,
      matchedProjectId: resolved?.projectId ?? null,
      matchedHostId: resolved?.hostId ?? null,
    },
    "hostForPath lookup",
  );
  return resolved;
}
