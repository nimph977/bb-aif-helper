import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { grillingContainsQuestion } from "../../../src/chat/confirmation.js";
import grillingText from "../../grilling-text.json" with { type: "json" };
import { getActiveStageAbortController } from "../agent/stageAbort.js";
import {
  createProject,
  createTask,
  deleteTask,
  findProjectById,
  findTaskById,
  setTaskFields,
} from "../data/index.js";
import { applyTaskAction, transitionTaskStatus } from "../data/taskTransitions.js";
import { resolveTaskAction } from "../shared/stateMachine.js";
import type { TaskStatus } from "../shared/types.js";
import type { TaskThreadContext } from "./bb-runtime-adapter.js";
import {
  bindProject,
  findExactProjectBinding,
  getProjectBinding,
  normalizeBindingRootKey,
  unbindProject,
  type PathFlavor,
} from "./bindings.js";
import {
  createInitialCallReducerState,
  ensureRuntimeJournalTables,
  getThreadIntakeByParentAndRoot,
  listActiveCallsForTask,
  listThreadIntakesByParent,
  reduceCallEvents,
  updateRuntimeCall,
  upsertThreadIntake,
  type RuntimeCallRecord,
  type ThreadEventRow,
  type ThreadIntakeRecord,
} from "./call-journal.js";
import { isThreadSettledStatus, readSdkErrorDetails } from "./child-archiver.js";
import { getProjectConfig, getProjectConfigRefusal, isProjectConfigRefused } from "./host-config.js";
import { readFileSync as hostReadFileSync } from "./host-fs.js";
import {
  isAbsolute as hostIsAbsolute,
  relative as hostRelative,
  resolve as hostResolve,
} from "./host-path.js";
import { writeHandoffLog } from "./log-sink.js";
import { isRetryUndecided } from "./provider-retry.js";
import { isHiddenInput, sendStartNotice } from "./start-notice.js";
import { closeUnstartedThread } from "./unstarted-thread.js";

const LOG_PREFIX = "[handoff:intake]";

/** True when `environmentId` is missing or a synthetic pre-thread draft placeholder (`env:<host>:<path>`). */
export function isSyntheticEnvironmentId(environmentId: string | null | undefined): boolean {
  if (!environmentId) return true;
  const trimmed = environmentId.trim();
  return trimmed.length === 0 || trimmed.startsWith("env:");
}

const NON_NATIVE_QUESTION_HINT =
  "Когда задаёшь пользователю вопросы с вариантами выбора, вызывай MCP-тул `bb-bridge:AskUserQuestion` (если доступен), вместо встроенного `ask_question` или нумерованного текстового списка.";

const BRIEF_INSTRUCTIONS =
  "Заверши интервью итоговым блоком Markdown handoff-brief с JSON. Поля: slug (английское имя темы через дефис), goal, constraints[], outOfScope[], criteria[], decisions[{seq,quote,decision}], references[{seq,quote}], facts[], proposals[], unknowns[], research (путь RESEARCH.md или null), reconciliation (boolean). В criteria перечисли наблюдаемое поведение продукта, которое предстоит подтвердить на Verify. Для ссылок возьми seq и точную цитату из журнала исходного треда BB. Пока решений недостаточно, задай вопрос без блока handoff-brief.";

const INTERVIEW_INSTRUCTIONS_PREFIX =
  "с дословным сообщением владельца как темой. Перед текстом темы поставь слово «Тема:», чтобы первые слова запроса всегда оставались частью темы. Веди интервью в этом треде. Ответы продолжают начатое интервью. ";

type ThreadQueuedMessage = Awaited<
  ReturnType<PluginBbSdk["threads"]["queuedMessages"]["list"]>
>[number];

export interface ThreadBridgeSdk {
  threads: Pick<PluginBbSdk["threads"], "get" | "list" | "stop"> & Partial<Pick<PluginBbSdk["threads"], "send" | "archive">> & {
    events: Pick<PluginBbSdk["threads"]["events"], "list">;
    queuedMessages: Pick<PluginBbSdk["threads"]["queuedMessages"], "list"> &
      Partial<Pick<PluginBbSdk["threads"]["queuedMessages"], "delete">>;
    getPluginMetadata?: PluginBbSdk["threads"]["getPluginMetadata"];
  };
  environments?: Partial<Pick<PluginBbSdk["environments"], "get">>;
  plugins?: Partial<Pick<PluginBbSdk["plugins"], "callRpc">>;
}

export type GrillingStallKind = "missing_brief_or_question" | "invalid_brief_json";

export type PlanReferenceClassification =
  | { kind: "ordinary" }
  | { kind: "adopt"; ref: string }
  | { kind: "invalid_explicit"; reason: string };

const nonEmptyTrimmed = z.string().trim().min(1);
const briefQuoteSchema = z.object({
  seq: z.number().int().positive(),
  quote: nonEmptyTrimmed,
});

export const handoffBriefSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(50),
  goal: nonEmptyTrimmed,
  constraints: z.array(nonEmptyTrimmed),
  criteria: z.array(nonEmptyTrimmed).min(1),
  outOfScope: z.array(nonEmptyTrimmed),
  decisions: z.array(briefQuoteSchema.extend({ decision: nonEmptyTrimmed })),
  references: z.array(briefQuoteSchema),
  facts: z.array(nonEmptyTrimmed),
  proposals: z.array(nonEmptyTrimmed),
  unknowns: z.array(nonEmptyTrimmed),
  research: nonEmptyTrimmed.nullable(),
  reconciliation: z.boolean(),
});
export type HandoffBrief = z.infer<typeof handoffBriefSchema>;

export interface BridgeProviderCapabilities {
  providerId?: string | null;
  supportsNativeUserQuestion?: boolean | null;
  nativeGrilling?: boolean | null;
}

export interface EnableHandoffInput {
  threadId: string;
  projectId?: string;
  environmentId?: string;
  hostId?: string;
  rootPath?: string;
  projectName?: string;
  explore?: boolean;
  grilling?: boolean;
  autoMode?: boolean;
  plannerMode?: "fast" | "full";
  providerId?: string | null;
  forceNew?: boolean;
  /** Optional bridge generation captured by the caller before pre-enable async lookups. */
  expectedGeneration?: number;
}

export interface StartDraftInput {
  draftId?: string;
  projectId: string;
  environmentId: string;
  hostId: string;
  rootPath: string;
  projectName?: string;
  threadId?: string | null;
  explore?: boolean;
  grilling?: boolean;
  autoMode?: boolean;
  plannerMode?: "fast" | "full";
  activation?: string;
  requireMention?: boolean;
  providerId?: string | null;
}

export interface DraftLocatorInput {
  draftId?: string;
  id?: string;
  projectId?: string;
  environmentId?: string;
  threadId?: string;
}

export interface HandoffDraftRecord {
  id: string;
  projectId: string;
  environmentId: string;
  hostId: string;
  rootPath: string;
  projectName: string;
  explore: boolean;
  grilling: boolean;
  autoMode: boolean;
  plannerMode: "fast" | "full";
  activation: string;
  requireMention: boolean;
  threadId: string | null;
  status: "draft" | "bound";
  createdAt: string;
  updatedAt: string;
}

export interface HandoffThreadBridgeView {
  parentThreadId: string;
  mode: "off" | "armed" | "grilling" | "active" | "stopping" | "stopped" | "error";
  activation: string | null;
  projectId: string | null;
  bbProjectId: string | null;
  environmentId: string | null;
  hostId: string | null;
  rootPath: string | null;
  explore: boolean;
  grilling: boolean;
  autoMode: boolean;
  plannerMode: "fast" | "full";
  stopRequested: boolean;
  intakeId: string | null;
  rootRequestId: string | null;
  route: string | null;
  taskId: string | null;
  taskStatus: TaskStatus | null;
  grillingTurnHasQuestion?: boolean;
  grillingStallKind: GrillingStallKind | null;
  brief: HandoffBrief | null;
  errorText: string | null;
}

export interface IntakeSettings {
  explore?: boolean;
  grilling?: boolean;
  autoMode?: boolean;
  plannerMode?: "fast" | "full";
  runPlanImprove?: boolean;
  runPostVerify?: boolean;
  skipReview?: boolean;
  maxReviewIterations?: number;
  planTests?: boolean;
  planDocs?: boolean;
  useSubagents?: boolean;
}

export interface ThreadBridgeDeps {
  sqlite: Database.Database;
  sdk: ThreadBridgeSdk;
  wake?: (reason: string) => void | Promise<void>;
  invalidateThread?: (threadId: string) => void;
  resolveIntakeSettings?: (threadId: string) =>
    | Promise<IntakeSettings | null>
    | IntakeSettings
    | null;
  /** Whether a message from this BB thread may start an armed cycle. Without it only a human may. */
  mayStartHandoff?: (senderThreadId: string) => boolean;
  serializeCheckoutMutation?: <T>(
    hostId: string,
    rootPath: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
  hasActiveCheckoutRun?: (
    hostId: string,
    rootPath: string,
    excludeTaskId?: string,
  ) => boolean;
  confirmExtraTaskWorkStopped?: (taskId: string) => Promise<boolean>;
  now?: () => number;
}

interface BridgeStateRow {
  parent_thread_id: string;
  project_id: string;
  bb_project_id: string;
  bb_environment_id: string;
  host_id: string;
  root_path: string;
  project_name: string;
  activation: string;
  activation_since_seq: number;
  from_draft: number;
  require_mention: number;
  explore: number;
  grilling: number;
  auto_mode: number;
  planner_mode: string;
  provider_id: string | null;
  stop_requested: number;
  state: string;
  cursor_seq: number;
  active_intake_id: string | null;
  grilling_request_id: string | null;
  grilling_turn_ids_json: string;
  grilling_turn_has_question: number;
  grilling_stall_kind: string | null;
  root_request_text: string | null;
  root_attachments_json: string | null;
  error_text: string | null;
  created_at: string;
  updated_at: string;
}

interface DraftDbRow {
  id: string;
  project_id: string;
  environment_id: string;
  host_id: string;
  root_path: string;
  project_name: string;
  explore: number;
  grilling: number;
  auto_mode: number;
  planner_mode: string;
  activation: string;
  require_mention: number;
  thread_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

function ensureColumn(
  sqlite: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === column)) {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Create bridge state and draft tables (without touching BB's `_bb_migrations`).
 */
export function ensureThreadBridgeTables(sqlite: Database.Database): void {
  ensureRuntimeJournalTables(sqlite);
  ensureColumn(sqlite, "aifh_thread_intake", "stop_requested", "INTEGER NOT NULL DEFAULT 0");

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS aifh_thread_bridge_state (
      parent_thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      bb_project_id TEXT NOT NULL,
      bb_environment_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      root_path TEXT NOT NULL,
      project_name TEXT NOT NULL DEFAULT '',
      activation TEXT NOT NULL,
      activation_since_seq INTEGER NOT NULL DEFAULT 0,
      from_draft INTEGER NOT NULL DEFAULT 0,
      require_mention INTEGER NOT NULL DEFAULT 0,
      explore INTEGER NOT NULL DEFAULT 0,
      grilling INTEGER NOT NULL DEFAULT 1,
      auto_mode INTEGER NOT NULL DEFAULT 1,
      planner_mode TEXT NOT NULL DEFAULT 'fast',
      provider_id TEXT,
      stop_requested INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'armed',
      cursor_seq INTEGER NOT NULL DEFAULT 0,
      active_intake_id TEXT,
      grilling_request_id TEXT,
      grilling_turn_ids_json TEXT NOT NULL DEFAULT '[]',
      grilling_turn_has_question INTEGER NOT NULL DEFAULT 0,
      grilling_stall_kind TEXT,
      root_request_text TEXT,
      root_attachments_json TEXT,
      error_text TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aifh_thread_drafts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      root_path TEXT NOT NULL,
      project_name TEXT NOT NULL DEFAULT '',
      explore INTEGER NOT NULL DEFAULT 0,
      grilling INTEGER NOT NULL DEFAULT 1,
      auto_mode INTEGER NOT NULL DEFAULT 1,
      planner_mode TEXT NOT NULL DEFAULT 'fast',
      activation TEXT NOT NULL,
      require_mention INTEGER NOT NULL DEFAULT 0,
      thread_id TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aifh_thread_drafts_scope
      ON aifh_thread_drafts (project_id, environment_id, status);
    CREATE INDEX IF NOT EXISTS idx_aifh_thread_drafts_thread
      ON aifh_thread_drafts (thread_id);
  `);
}

function rowToDraft(row: DraftDbRow): HandoffDraftRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    hostId: row.host_id,
    rootPath: row.root_path,
    projectName: row.project_name,
    explore: row.explore === 1,
    grilling: row.grilling === 1,
    autoMode: row.auto_mode === 1,
    plannerMode: row.planner_mode === "full" ? "full" : "fast",
    activation: row.activation,
    requireMention: row.require_mention === 1,
    threadId: row.thread_id,
    status: row.status === "bound" ? "bound" : "draft",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getBridgeStateRow(
  sqlite: Database.Database,
  parentThreadId: string,
): BridgeStateRow | null {
  ensureThreadBridgeTables(sqlite);
  const row = sqlite
    .prepare("SELECT * FROM aifh_thread_bridge_state WHERE parent_thread_id = ?")
    .get(parentThreadId) as BridgeStateRow | undefined;
  return row ?? null;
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

function unquotePlanArg(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function validateExplicitPlanToken(rawToken: string): PlanReferenceClassification {
  let token = unquotePlanArg(rawToken)
    .replace(/^[@(\[]+/, "")
    .replace(/[)\].,;:`"']+$/, "")
    .trim();
  token = unquotePlanArg(token);

  if (!token) {
    return {
      kind: "invalid_explicit",
      reason: "Указана пустая ссылка на файл плана.",
    };
  }
  if (token.startsWith("-")) {
    return {
      kind: "invalid_explicit",
      reason: `Ожидался путь к файлу плана вместо флага «${token}».`,
    };
  }
  if (/^https?:\/\//i.test(token) || /^file:\/\//i.test(token)) {
    return {
      kind: "invalid_explicit",
      reason: `Ссылка на план должна указывать на файл в проекте, а не на URL («${token}»).`,
    };
  }
  if (token.startsWith("~")) {
    return {
      kind: "invalid_explicit",
      reason: `Путь к плану не может использовать домашний каталог «~»: «${token}».`,
    };
  }
  if (token === ".." || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token) || token.includes("..")) {
    return {
      kind: "invalid_explicit",
      reason: `Путь к плану не может выходить за пределы проекта («${token}»).`,
    };
  }
  if (token.endsWith("/") || token.endsWith("\\")) {
    return {
      kind: "invalid_explicit",
      reason: `Указан каталог вместо файла плана: «${token}».`,
    };
  }
  return { kind: "adopt", ref: token };
}

/**
 * Three-way plan reference classifier:
 * - `'ordinary'`: normal task request without explicit plan reference
 * - `{ kind: 'adopt', ref }`: explicit reference to an existing plan file
 * - `{ kind: 'invalid_explicit', reason }`: explicit adoption intent with missing/unsafe/broken reference
 */
export function classifyPlanReference(text: string): PlanReferenceClassification {
  const stripped = text.replace(/^\s*(?:@handoff\b\s*)+/i, "").trim();
  if (!stripped) return { kind: "ordinary" };

  // 1. `/aif-implement ...` or `$aif-implement ...`
  const cmdMatch = /^([/$])aif-implement(?=$|[\s\r\n])([\s\S]*)$/i.exec(stripped);
  if (cmdMatch) {
    const rest = (cmdMatch[2] ?? "").trim();
    if (!rest) {
      return {
        kind: "invalid_explicit",
        reason: "Не указан путь к файлу плана после команды aif-implement.",
      };
    }
    const quotedArg = /^(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`)/.exec(rest);
    const firstArg = quotedArg
      ? (quotedArg[1] ?? quotedArg[2] ?? quotedArg[3] ?? "")
      : (rest.split(/\s+/)[0] ?? "");
    return validateExplicitPlanToken(firstArg);
  }

  // 2. Explicit verb with "existing/готовый/существующий" plan
  const explicitExistingVerb =
    /^(?:реализуй|выполни|запусти|сделай|подхвати|implement|execute|run|adopt)\s+(?:готовый|существующий|existing)\s+(?:план|plan)(?:[ \t]+([^\n,;]+))?/i.exec(
      stripped,
    );
  if (explicitExistingVerb) {
    const rest = (explicitExistingVerb[1] ?? "").trim();
    if (!rest) {
      return {
        kind: "invalid_explicit",
        reason: "Указано намерение выполнить готовый план, но путь к файлу не задан.",
      };
    }
    const firstArg = rest.split(/\s+/)[0] ?? "";
    return validateExplicitPlanToken(firstArg);
  }

  // 3. Verb + plan + path-like token
  const verbPlanPath =
    /^(?:реализуй|выполни|запусти|сделай|implement|execute|run)\s+(?:план|plan)\s+([^\s\n,;]+)/i.exec(
      stripped,
    );
  if (verbPlanPath) {
    const candidate = verbPlanPath[1]!;
    if (
      candidate.includes("/") ||
      candidate.includes("\\") ||
      candidate.includes("..") ||
      /\.md$/i.test(candidate) ||
      candidate.startsWith("@") ||
      candidate.startsWith("~") ||
      /^https?:\/\//i.test(candidate)
    ) {
      return validateExplicitPlanToken(candidate);
    }
  }

  // 4. Direct `.ai-factory/plans/...` or `.ai-factory/PLAN.md` or `.ai-factory/FIX_PLAN.md`
  const aifPathMatch = /^@?(\.ai-factory[\\/](?:plans(?:[\\/][^\s\n,;:]*)?|PLAN\.md|FIX_PLAN\.md))(?:\s|$)/i.exec(
    stripped,
  );
  if (aifPathMatch) {
    return validateExplicitPlanToken(aifPathMatch[1]!);
  }

  // 5. Explicit relative or absolute `.md` file path at start of request
  const explicitMdMatch = /^@?((?:"[^"\n]+\.md"|'[^'\n]+\.md'|[^\s\n,;:]+\.md))(?:\s|$)/i.exec(
    stripped,
  );
  if (explicitMdMatch) {
    return validateExplicitPlanToken(explicitMdMatch[1]!);
  }

  return { kind: "ordinary" };
}

const BRIEF_SIGNATURE_OPTIONAL_KEYS = [
  "constraints",
  "outOfScope",
  "decisions",
  "references",
  "facts",
  "proposals",
  "unknowns",
  "research",
  "reconciliation",
] as const;

function hasHandoffBriefSignature(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  if (!("slug" in obj) || !("goal" in obj) || !("criteria" in obj)) {
    return false;
  }
  let optionalHits = 0;
  for (const key of BRIEF_SIGNATURE_OPTIONAL_KEYS) {
    if (key in obj) optionalHits += 1;
  }
  return optionalHits >= 3;
}

function parseAndValidateHandoffBriefJson(
  rawJson: string,
): { kind: "valid"; brief: HandoffBrief } | { kind: "invalid"; reason: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch (err) {
    return {
      kind: "invalid",
      reason: `Некорректный JSON в блоке handoff-brief: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = handoffBriefSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const fieldPath = issue?.path?.join(".") || "brief";
    return {
      kind: "invalid",
      reason: `Блок handoff-brief не прошёл проверку поля "${fieldPath}": ${issue?.message ?? "invalid format"}`,
    };
  }

  return { kind: "valid", brief: parsed.data };
}

export function extractHandoffBrief(
  text: string,
):
  | { kind: "none" }
  | { kind: "valid"; brief: HandoffBrief }
  | { kind: "invalid"; reason: string } {
  const briefHeadingRe =
    /^[ \t]*(?:#{1,6}[ \t]+|\*{1,2})?`?handoff-brief`?(?:\*{1,2})?[ \t]*:?[ \t]*$/i;
  const openFenceRe = /^[ \t]*((`|~)\2{2,})[ \t]*([^\r\n]*)$/;
  const closeFenceRe = /^[ \t]*((`|~)\2{2,})[ \t]*$/;

  const fencedBlocks: Array<{
    info: string;
    precededByBriefHeading: boolean;
    body: string;
  }> = [];

  let openFence: {
    char: string;
    length: number;
    info: string;
    precededByBriefHeading: boolean;
    bodyLines: string[];
  } | null = null;
  let lastNonBlankLine = "";

  for (const line of text.split(/\r?\n/)) {
    if (openFence === null) {
      const openMatch = openFenceRe.exec(line);
      if (openMatch) {
        const fenceRun = openMatch[1]!;
        const fenceChar = openMatch[2]!;
        const info = (openMatch[3] ?? "").trim();
        // Per CommonMark, a backtick code fence's info string cannot contain backticks.
        if (!(fenceChar === "`" && info.includes("`"))) {
          openFence = {
            char: fenceChar,
            length: fenceRun.length,
            info,
            precededByBriefHeading: briefHeadingRe.test(lastNonBlankLine),
            bodyLines: [],
          };
          continue;
        }
      }
      if (line.trim().length > 0) {
        lastNonBlankLine = line;
      }
    } else {
      const closeMatch = closeFenceRe.exec(line);
      if (
        closeMatch &&
        closeMatch[2] === openFence.char &&
        closeMatch[1]!.length >= openFence.length
      ) {
        fencedBlocks.push({
          info: openFence.info,
          precededByBriefHeading: openFence.precededByBriefHeading,
          body: openFence.bodyLines.join("\n").trim(),
        });
        openFence = null;
        lastNonBlankLine = "";
      } else {
        openFence.bodyLines.push(line);
      }
    }
  }

  // 1. Canonical ```handoff-brief fenced block (last match wins)
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const block = fencedBlocks[i]!;
    if (/^handoff-brief$/i.test(block.info)) {
      return parseAndValidateHandoffBriefJson(block.body);
    }
  }

  // 2. Explicit Markdown heading/label `## handoff-brief` followed by a ```json or ``` code block
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const block = fencedBlocks[i]!;
    if (block.precededByBriefHeading && /^(?:jsonc?)?$/i.test(block.info)) {
      const result = parseAndValidateHandoffBriefJson(block.body);
      writeHandoffLog("info", LOG_PREFIX, "[FIX] Extracted handoff-brief from heading-prefixed JSON fence", {
        resultKind: result.kind,
      });
      return result;
    }
  }

  // 3. Fallback: ```json fence carrying the unmistakable handoff-brief object signature
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const block = fencedBlocks[i]!;
    if (!/^jsonc?$/i.test(block.info)) continue;
    let parsedCandidate: unknown;
    try {
      parsedCandidate = JSON.parse(block.body);
    } catch {
      continue;
    }
    if (!hasHandoffBriefSignature(parsedCandidate)) {
      continue;
    }
    const result = parseAndValidateHandoffBriefJson(block.body);
    writeHandoffLog("info", LOG_PREFIX, "[FIX] Extracted handoff-brief from signature-matched JSON fence", {
      resultKind: result.kind,
    });
    return result;
  }

  return { kind: "none" };
}

function extractVisibleTextAndAttachments(
  input: Extract<ThreadEventRow, { type: "client/turn/requested" }>["data"]["input"],
): { text: string; attachments: unknown[] } {
  const textParts: string[] = [];
  const attachments: unknown[] = [];

  for (const block of input) {
    if (block.type !== "text") {
      if (block.visibility !== "agent-only") {
        attachments.push(block);
      }
      continue;
    }
    if (block.visibility === "agent-only") continue;

    let visible = block.text;
    const mentions = [...(block.mentions ?? [])].sort((a, b) => b.start - a.start);
    for (const m of mentions) {
      if (m.resource.kind === "plugin" && m.resource.pluginId === "aif-chat") {
        visible = visible.slice(0, m.start) + visible.slice(m.end);
      }
    }
    textParts.push(visible);
  }

  return {
    text: textParts.join("").trim(),
    attachments,
  };
}

/** BB puts this line above a message from another thread; left in, it hides `/aif-implement <plan>` and becomes the task title. */
function stripThreadMessageHeader(text: string, senderThreadId: string | null | undefined): string {
  const header = `[bb message from thread:${senderThreadId}]`;
  return senderThreadId && text.startsWith(header) ? text.slice(header.length).trim() : text;
}

function hasAifPluginMention(
  input: Extract<ThreadEventRow, { type: "client/turn/requested" }>["data"]["input"],
): boolean {
  for (const block of input) {
    if (block.type !== "text" || block.visibility === "agent-only") continue;
    for (const mention of block.mentions ?? []) {
      if (mention.resource.kind === "plugin" && mention.resource.pluginId === "aif-chat") {
        return true;
      }
    }
  }
  return false;
}

function deriveTaskTitle(rawText: string, fallback = "Handoff task"): string {
  const cleaned = rawText
    .replace(/^\s*(?:@handoff\b\s*)+/i, "")
    .replace(/^\s*(?:\/|\$)aif-implement\b\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 120 ? `${cleaned.slice(0, 117).trimEnd()}...` : cleaned;
}

function parseTurnIdList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isOwnedQueuedRow(
  row: ThreadQueuedMessage,
  knownRequestIds: ReadonlySet<string>,
  marker?: string | null,
): boolean {
  if (row.payload.kind === "retry") {
    return knownRequestIds.has(row.payload.retryOfTurnRequestId);
  }
  if (!marker) return false;
  return row.content.some((part) => part.type === "text" && part.text.includes(marker));
}

export function isLiveQueuedRow(row: ThreadQueuedMessage): boolean {
  return row.state !== "failed_exhausted" && row.waitingOn?.kind !== "superseded";
}

/**
 * Locate a child thread spawned right before a crash (`dispatch_unknown`).
 */
export async function locateChildThreadForCall(
  sdk: ThreadBridgeSdk,
  call: RuntimeCallRecord,
  taskCtx: { parentThreadId: string; projectId: string },
): Promise<string | null> {
  const matches: string[] = [];
  const seen = new Set<string>();
  const limit = 100;

  for (const archived of [false, true]) {
    let offset = 0;
    for (let page = 0; page < 20; page += 1) {
      const rows = await sdk.threads.list({
        parentThreadId: taskCtx.parentThreadId,
        projectId: taskCtx.projectId,
        archived,
        includeHidden: true,
        limit,
        offset,
      });

      for (const thread of rows) {
        if (seen.has(thread.id)) continue;
        seen.add(thread.id);

        let matched = false;
        if (sdk.threads.getPluginMetadata) {
          const meta = await sdk.threads
            .getPluginMetadata({ threadId: thread.id })
            .catch(() => null);
          if (meta && (meta as Record<string, unknown>).callId === call.callId) {
            matched = true;
          }
        }
        if (!matched) {
          const events = await sdk.threads.events
            .list({
              threadId: thread.id,
              order: "asc",
              limit: "20",
              types: ["client/turn/requested"],
            })
            .catch(() => []);
          const reduced = reduceCallEvents(
            createInitialCallReducerState({ marker: call.marker }),
            events,
          );
          if (reduced.rootRequestId) {
            matched = true;
          }
        }
        if (matched) {
          matches.push(thread.id);
        }
      }

      if (rows.length < limit) break;
      offset += rows.length;
    }
  }

  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Attempt to physically stop a single `aifh_runtime_calls` entry and confirm
 * BOTH `status` and `runtime.displayStatus` in `{'idle','error'}` with empty owned queue.
 * Returns `true` only when Stop is physically confirmed (or nothing was ever dispatched).
 */
export async function confirmRuntimeCallStop(input: {
  sqlite: Database.Database;
  sdk: ThreadBridgeSdk;
  call: RuntimeCallRecord;
  now?: () => number;
}): Promise<boolean> {
  const { sqlite, sdk, call } = input;
  const nowIso = new Date((input.now ?? Date.now)()).toISOString();

  if (!call.bbThreadId) {
    if (call.state === "prepared") {
      updateRuntimeCall(sqlite, call.callId, {
        state: "cancelled",
        stopRequested: true,
        now: nowIso,
      });
      return true;
    }
    updateRuntimeCall(sqlite, call.callId, {
      state: "stop_pending",
      stopRequested: true,
      now: nowIso,
    });
    return false;
  }

  const bbThreadId = call.bbThreadId;
  const knownRequestIds = new Set<string>();
  if (call.rootRequestId) knownRequestIds.add(call.rootRequestId);

  try {
    const events = await sdk.threads.events.list({
      threadId: bbThreadId,
      order: "asc",
      limit: "100",
      types: ["client/turn/requested"],
    });
    const reduced = reduceCallEvents(
      createInitialCallReducerState({
        marker: call.marker,
        rootRequestId: call.rootRequestId,
      }),
      events,
    );
    for (const reqId of Object.keys(reduced.requestGraph)) {
      knownRequestIds.add(reqId);
    }
  } catch {
    // Best-effort event scan before stop
  }

  // Asked before the queue is emptied: a retry decided on later would enter it unseen.
  const undecided = await isRetryUndecided({
    sdk,
    threadId: bbThreadId,
    providerId: call.providerId,
    nowMs: (input.now ?? Date.now)(),
  });

  // Cancel ONLY queued messages belonging to this call
  try {
    const queued = await sdk.threads.queuedMessages.list({ threadId: bbThreadId });
    if (sdk.threads.queuedMessages.delete) {
      for (const row of queued) {
        if (isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, call.marker)) {
          await sdk.threads.queuedMessages
            .delete({ threadId: bbThreadId, queuedMessageId: row.id })
            .catch(() => undefined);
        }
      }
    }
  } catch {
    // Proceed to stop
  }

  let stopResult: Awaited<ReturnType<typeof sdk.threads.stop>> | undefined;
  try {
    stopResult = await sdk.threads.stop({ threadId: bbThreadId });
  } catch (err) {
    const details = readSdkErrorDetails(err);
    writeHandoffLog("warn", LOG_PREFIX, "threads.stop failed; keeping stop_pending", {
      callId: call.callId,
      taskId: call.taskId,
      bbThreadId,
      httpStatus: details.httpStatus,
      error: details.message,
    });
    updateRuntimeCall(sqlite, call.callId, {
      state: "stop_pending",
      stopRequested: true,
      now: nowIso,
    });
    return false;
  }

  if (undecided) {
    updateRuntimeCall(sqlite, call.callId, { state: "stop_pending", stopRequested: true, now: nowIso });
    return false;
  }

  if (
    stopResult?.progress === "complete" &&
    (stopResult.status === "idle" || stopResult.status === "error")
  ) {
    let queuedRows: Awaited<ReturnType<ThreadBridgeSdk["threads"]["queuedMessages"]["list"]>>;
    try {
      queuedRows = await sdk.threads.queuedMessages.list({ threadId: bbThreadId });
    } catch (queueErr) {
      const details = readSdkErrorDetails(queueErr);
      writeHandoffLog("warn", LOG_PREFIX, "queuedMessages.list after stop().progress=complete failed; keeping stop_pending", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId,
        httpStatus: details.httpStatus,
        error: details.message,
      });
      updateRuntimeCall(sqlite, call.callId, {
        state: details.httpStatus === 404 ? "uncertain" : "stop_pending",
        stopRequested: true,
        now: nowIso,
      });
      return false;
    }

    const hasOwnedLiveQueue = queuedRows.some(
      (row) => isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, call.marker),
    );
    if (!hasOwnedLiveQueue) {
      writeHandoffLog("info", LOG_PREFIX, "Fast-confirmed child stop via stop().progress", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId,
        progress: stopResult.progress,
        status: stopResult.status,
      });
      updateRuntimeCall(sqlite, call.callId, {
        state: "cancelled",
        stopRequested: true,
        now: nowIso,
      });
      return true;
    }

    writeHandoffLog("warn", LOG_PREFIX, "Child stop().progress=complete but owned queued messages remain; keeping stop_pending", {
      callId: call.callId,
      taskId: call.taskId,
      bbThreadId,
      progress: stopResult.progress,
      status: stopResult.status,
      hasOwnedLiveQueue,
    });
    updateRuntimeCall(sqlite, call.callId, {
      state: "stop_pending",
      stopRequested: true,
      now: nowIso,
    });
    return false;
  }

  try {
    const [thread, queuedRows] = await Promise.all([
      sdk.threads.get({ threadId: bbThreadId }),
      sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
    ]);

    if (thread.deletedAt != null) {
      updateRuntimeCall(sqlite, call.callId, {
        state: "uncertain",
        stopRequested: true,
        now: nowIso,
      });
      return false;
    }

    const hasOwnedLiveQueue = queuedRows.some(
      (row) => isLiveQueuedRow(row) && isOwnedQueuedRow(row, knownRequestIds, call.marker),
    );
    if (
      isThreadSettledStatus(thread) &&
      (thread.activeBackgroundAgentCount ?? 0) === 0 &&
      !hasOwnedLiveQueue
    ) {
      updateRuntimeCall(sqlite, call.callId, {
        state: "cancelled",
        stopRequested: true,
        now: nowIso,
      });
      return true;
    }

    if (await closeUnstartedThread({ sdk, threadId: bbThreadId, thread, queuedRows })) {
      updateRuntimeCall(sqlite, call.callId, {
        state: "cancelled",
        stopRequested: true,
        archivedAt: nowIso,
        now: nowIso,
      });
      return true;
    }

    writeHandoffLog("warn", LOG_PREFIX, "Child thread not yet settled after stop; keeping stop_pending", {
      callId: call.callId,
      taskId: call.taskId,
      bbThreadId,
      status: thread.status,
      displayStatus: thread.runtime.displayStatus,
      hasOwnedLiveQueue,
    });
    updateRuntimeCall(sqlite, call.callId, {
      state: "stop_pending",
      stopRequested: true,
      now: nowIso,
    });
    return false;
  } catch (getErr) {
    const details = readSdkErrorDetails(getErr);
    writeHandoffLog("warn", LOG_PREFIX, "threads.get after stop failed; keeping stop_pending", {
      callId: call.callId,
      taskId: call.taskId,
      bbThreadId,
      httpStatus: details.httpStatus,
      error: details.message,
    });
    updateRuntimeCall(sqlite, call.callId, {
      state: details.httpStatus === 404 ? "uncertain" : "stop_pending",
      stopRequested: true,
      now: nowIso,
    });
    return false;
  }
}

export interface LaunchFromPlanInput {
  threadId: string;
  projectId: string;
  environmentId: string;
  hostId: string;
  rootPath: string;
  projectName?: string;
  providerId?: string | null;
  planPath: string;
  planTitle: string;
  planContent: string;
  isFix?: boolean;
  verifyOnly?: boolean;
  branchName?: string | null;
  autoMode?: boolean;
  plannerMode?: "fast" | "full";
  originContext?: string | null;
  rootRequestId?: string;
  seq?: number;
}

export interface HandoffThreadBridge {
  enable(input: EnableHandoffInput): Promise<HandoffThreadBridgeView>;
  launchFromPlan(input: LaunchFromPlanInput): Promise<HandoffThreadBridgeView>;
  startDraft(input: StartDraftInput): Promise<HandoffDraftRecord>;
  cancelDraft(input: DraftLocatorInput): Promise<{ cancelled: boolean }>;
  getDraft(input: DraftLocatorInput): HandoffDraftRecord | null;
  setResearch(
    threadId: string,
    enabled: boolean,
    options?: { grilling?: boolean },
  ): Promise<HandoffThreadBridgeView>;
  refresh(threadId: string): Promise<HandoffThreadBridgeView>;
  ensureIntake(threadId: string): Promise<HandoffThreadBridgeView>;
  stop(threadId: string): Promise<HandoffThreadBridgeView>;
  finalizeStopForThread(threadId: string): Promise<boolean>;
  finalizeStopForTask(taskId: string): Promise<boolean>;
  instructions(threadId: string, providerCapabilities?: BridgeProviderCapabilities): string;
  view(threadId: string): HandoffThreadBridgeView;
  syncEnvironmentId(
    threadId: string,
    environmentId: string,
    options?: { rootPath?: string | null; hostId?: string | null },
  ): boolean;
  resolveTaskThreadContext(taskId: string): TaskThreadContext | null;
  getParentThreadId(taskId: string): string | null;
  findResumableTask(threadId: string): { id: string; status: TaskStatus; title: string } | null;
  listActiveParentThreadIds(): string[];
  getBridgeGeneration(threadId: string): number;
}

export function createHandoffThreadBridge(deps: ThreadBridgeDeps): HandoffThreadBridge {
  const { sqlite, sdk } = deps;
  const nowFn = deps.now ?? Date.now;
  ensureThreadBridgeTables(sqlite);

  const bridgeGenerations = new Map<string, number>();
  const bumpBridgeGeneration = (threadId: string): number => {
    const next = (bridgeGenerations.get(threadId) ?? 0) + 1;
    bridgeGenerations.set(threadId, next);
    return next;
  };
  const getBridgeGeneration = (threadId: string): number => bridgeGenerations.get(threadId) ?? 0;

  const sameCheckout = (
    hostA: string | null | undefined,
    pathA: string | null | undefined,
    hostB: string | null | undefined,
    pathB: string | null | undefined,
  ): boolean => {
    if (!hostA || !hostB || !pathA || !pathB) return false;
    return (
      hostA === hostB &&
      normalizeBindingRootKey(pathA, detectPathFlavor(pathA)) ===
        normalizeBindingRootKey(pathB, detectPathFlavor(pathB))
    );
  };

  const actor = {
    kind: "agent" as const,
    id: "thread-bridge",
    displayNameSnapshot: "Thread Bridge",
  };

  const ensureProjectBinding = (input: {
    bbProjectId: string;
    bbEnvironmentId: string;
    hostId: string;
    rootPath: string;
    projectName?: string;
  }) => {
    const existing = findExactProjectBinding(input.rootPath);
    if (existing) {
      if (existing.hostId !== input.hostId) {
        throw new Error(
          `Путь «${input.rootPath}» уже привязан к Handoff на хосте «${existing.hostId}».`,
        );
      }
      if (!findProjectById(existing.projectId)) {
        unbindProject(existing.projectId);
        const created = createProject({
          name: input.projectName || input.bbProjectId,
          rootPath: input.rootPath,
        });
        if (!created) {
          throw new Error(`Не удалось создать проект Handoff для «${input.rootPath}».`);
        }
        bindProject({
          projectId: created.id,
          hostId: input.hostId,
          rootPath: input.rootPath,
          pathFlavor: detectPathFlavor(input.rootPath),
          bbProjectId: input.bbProjectId,
          bbEnvironmentId: input.bbEnvironmentId,
        });
        return getProjectBinding(created.id)!;
      }
      const nextBbEnvironmentId =
        isSyntheticEnvironmentId(input.bbEnvironmentId) &&
        !isSyntheticEnvironmentId(existing.bbEnvironmentId)
          ? existing.bbEnvironmentId!
          : input.bbEnvironmentId;
      if (
        existing.bbProjectId !== input.bbProjectId ||
        existing.bbEnvironmentId !== nextBbEnvironmentId
      ) {
        bindProject({
          projectId: existing.projectId,
          hostId: input.hostId,
          rootPath: existing.rootPath,
          pathFlavor: existing.pathFlavor,
          bbProjectId: input.bbProjectId,
          bbEnvironmentId: nextBbEnvironmentId,
        });
      }
      return getProjectBinding(existing.projectId)!;
    }

    const created = createProject({
      name: input.projectName || input.bbProjectId,
      rootPath: input.rootPath,
    });
    if (!created) {
      throw new Error(`Не удалось создать проект Handoff для «${input.rootPath}».`);
    }
    bindProject({
      projectId: created.id,
      hostId: input.hostId,
      rootPath: input.rootPath,
      pathFlavor: detectPathFlavor(input.rootPath),
      bbProjectId: input.bbProjectId,
      bbEnvironmentId: input.bbEnvironmentId,
    });
    return getProjectBinding(created.id)!;
  };

  const updateBridgeState = (
    parentThreadId: string,
    patch: Partial<{
      projectId: string;
      bbProjectId: string;
      bbEnvironmentId: string;
      hostId: string;
      rootPath: string;
      explore: boolean;
      grilling: boolean;
      autoMode: boolean;
      plannerMode: "fast" | "full";
      providerId: string | null;
      stopRequested: boolean;
      state: string;
      cursorSeq: number;
      activeIntakeId: string | null;
      grillingRequestId: string | null;
      grillingTurnIds: string[];
      grillingTurnHasQuestion: boolean;
      grillingStallKind: GrillingStallKind | null;
      rootRequestText: string | null;
      rootAttachmentsJson: string | null;
      errorText: string | null;
    }>,
  ): void => {
    const sets: string[] = [];
    const values: unknown[] = [];

    if (patch.projectId !== undefined) {
      sets.push("project_id = ?");
      values.push(patch.projectId);
    }
    if (patch.bbProjectId !== undefined) {
      sets.push("bb_project_id = ?");
      values.push(patch.bbProjectId);
    }
    if (patch.bbEnvironmentId !== undefined) {
      sets.push("bb_environment_id = ?");
      values.push(patch.bbEnvironmentId);
    }
    if (patch.hostId !== undefined) {
      sets.push("host_id = ?");
      values.push(patch.hostId);
    }
    if (patch.rootPath !== undefined) {
      sets.push("root_path = ?");
      values.push(patch.rootPath);
    }
    if (patch.explore !== undefined) {
      sets.push("explore = ?");
      values.push(patch.explore ? 1 : 0);
    }
    if (patch.grilling !== undefined) {
      sets.push("grilling = ?");
      values.push(patch.grilling ? 1 : 0);
    }
    if (patch.autoMode !== undefined) {
      sets.push("auto_mode = ?");
      values.push(patch.autoMode ? 1 : 0);
    }
    if (patch.plannerMode !== undefined) {
      sets.push("planner_mode = ?");
      values.push(patch.plannerMode);
    }
    if (patch.providerId !== undefined) {
      sets.push("provider_id = ?");
      values.push(patch.providerId);
    }
    if (patch.stopRequested !== undefined) {
      sets.push("stop_requested = ?");
      values.push(patch.stopRequested ? 1 : 0);
    }
    if (patch.state !== undefined) {
      sets.push("state = ?");
      values.push(patch.state);
    }
    if (patch.cursorSeq !== undefined) {
      sets.push("cursor_seq = MAX(cursor_seq, ?)");
      values.push(patch.cursorSeq);
    }
    if (patch.activeIntakeId !== undefined) {
      sets.push("active_intake_id = ?");
      values.push(patch.activeIntakeId);
    }
    if (patch.grillingRequestId !== undefined) {
      sets.push("grilling_request_id = ?");
      values.push(patch.grillingRequestId);
    }
    if (patch.grillingTurnIds !== undefined) {
      sets.push("grilling_turn_ids_json = ?");
      values.push(JSON.stringify(patch.grillingTurnIds));
    }
    if (patch.grillingTurnHasQuestion !== undefined) {
      sets.push("grilling_turn_has_question = ?");
      values.push(patch.grillingTurnHasQuestion ? 1 : 0);
    }
    if (patch.grillingStallKind !== undefined) {
      sets.push("grilling_stall_kind = ?");
      values.push(patch.grillingStallKind);
    }
    if (patch.rootRequestText !== undefined) {
      sets.push("root_request_text = ?");
      values.push(patch.rootRequestText);
    }
    if (patch.rootAttachmentsJson !== undefined) {
      sets.push("root_attachments_json = ?");
      values.push(patch.rootAttachmentsJson);
    }
    if (patch.errorText !== undefined) {
      sets.push("error_text = ?");
      values.push(patch.errorText);
    }

    sets.push("updated_at = ?");
    values.push(new Date(nowFn()).toISOString());
    values.push(parentThreadId);

    sqlite
      .prepare(`UPDATE aifh_thread_bridge_state SET ${sets.join(", ")} WHERE parent_thread_id = ?`)
      .run(...values);
  };

  const getActiveIntake = (row: BridgeStateRow): ThreadIntakeRecord | null => {
    const all = listThreadIntakesByParent(sqlite, row.parent_thread_id);
    if (row.active_intake_id) {
      const byId = all.find((i) => i.id === row.active_intake_id);
      if (byId) return byId;
    }
    const matchingActivation = all.filter((i) => i.activation === row.activation);
    return matchingActivation.at(-1) ?? null;
  };

  const view = (threadId: string): HandoffThreadBridgeView => {
    const row = getBridgeStateRow(sqlite, threadId);
    if (!row) {
      return {
        parentThreadId: threadId,
        mode: "off",
        activation: null,
        projectId: null,
        bbProjectId: null,
        environmentId: null,
        hostId: null,
        rootPath: null,
        explore: false,
        grilling: true,
        autoMode: true,
        plannerMode: "fast",
        stopRequested: false,
        intakeId: null,
        rootRequestId: null,
        route: null,
        taskId: null,
        taskStatus: null,
        grillingStallKind: null,
        brief: null,
        errorText: null,
      };
    }

    const intake = getActiveIntake(row);
    const task = intake?.taskId ? findTaskById(intake.taskId) : undefined;
    let brief: HandoffBrief | null = null;
    if (intake?.briefJson) {
      try {
        brief = JSON.parse(intake.briefJson) as HandoffBrief;
      } catch {
        brief = null;
      }
    }

    let mode: HandoffThreadBridgeView["mode"] = "armed";
    if (row.state === "off" || row.state === "idle") mode = "off";
    else if (row.state === "stopping") mode = "stopping";
    else if (row.state === "stopped") mode = "stopped";
    else if (row.state === "grilling") mode = "grilling";
    else if (row.state === "error") mode = "error";
    else if (row.state === "active") mode = "active";

    const stallKind =
      row.grilling_stall_kind === "missing_brief_or_question" ||
      row.grilling_stall_kind === "invalid_brief_json"
        ? row.grilling_stall_kind
        : null;

    return {
      parentThreadId: threadId,
      mode,
      activation: row.activation,
      projectId: row.project_id,
      bbProjectId: row.bb_project_id,
      environmentId: row.bb_environment_id,
      hostId: row.host_id,
      rootPath: row.root_path,
      explore: row.explore === 1,
      grilling: row.grilling === 1,
      autoMode: row.auto_mode === 1,
      plannerMode: row.planner_mode === "full" ? "full" : "fast",
      stopRequested: row.stop_requested === 1,
      intakeId: intake?.id ?? row.active_intake_id ?? null,
      rootRequestId: intake?.rootRequestId ?? null,
      route: intake?.route ?? null,
      taskId: intake?.taskId ?? null,
      taskStatus: task?.status ?? null,
      grillingTurnHasQuestion: row.grilling_turn_has_question === 1,
      grillingStallKind: stallKind,
      brief,
      errorText: row.error_text ?? intake?.errorText ?? null,
    };
  };

  const resolveEnvironmentContext = async (input: {
    threadId: string;
    projectId?: string;
    environmentId?: string;
    hostId?: string;
    rootPath?: string;
    providerId?: string | null;
  }) => {
    let projectId = input.projectId;
    let environmentId = input.environmentId;
    let hostId = input.hostId;
    let rootPath = input.rootPath;
    let providerId = input.providerId ?? null;

    if (!projectId || !environmentId || !providerId) {
      const thread = await sdk.threads.get({ threadId: input.threadId });
      projectId ??= thread.projectId;
      environmentId ??= thread.environmentId ?? undefined;
      providerId ??= thread.providerId;
    }

    if ((!hostId || !rootPath) && environmentId && sdk.environments?.get) {
      const env = await sdk.environments.get({ environmentId });
      hostId ??= env.hostId;
      rootPath ??= env.path ?? undefined;
    }

    if (!projectId || !environmentId || !hostId || !rootPath) {
      throw new Error(
        `Недостаточно данных среды для включения Handoff на треде «${input.threadId}».`,
      );
    }

    return { projectId, environmentId, hostId, rootPath, providerId };
  };

  const findResumableStoppedIntake = (
    threadId: string,
  ): { intake: ThreadIntakeRecord; task: NonNullable<ReturnType<typeof findTaskById>> } | null => {
    const intakes = listThreadIntakesByParent(sqlite, threadId);
    for (let i = intakes.length - 1; i >= 0; i -= 1) {
      const intake = intakes[i]!;
      if (!intake.taskId) continue;
      const task = findTaskById(intake.taskId);
      if (!task) continue;
      if (task.status === "verified") return null;
      return { intake, task };
    }
    return null;
  };

  const findResumableTask = (
    threadId: string,
  ): { id: string; status: TaskStatus; title: string } | null => {
    const row = getBridgeStateRow(sqlite, threadId);
    if (row && row.state === "active" && row.active_intake_id) return null;
    const found = findResumableStoppedIntake(threadId);
    if (!found) return null;
    const taskBinding = getProjectBinding(found.task.projectId);
    const taskProject = findProjectById(found.task.projectId);
    const resumeHostId = taskBinding?.hostId ?? row?.host_id ?? null;
    const resumeRootPath = taskBinding?.rootPath ?? taskProject?.rootPath ?? row?.root_path ?? null;
    if (row && !sameCheckout(row.host_id, row.root_path, resumeHostId, resumeRootPath)) {
      return null;
    }
    return {
      id: found.task.id,
      status: found.task.status,
      title: found.task.title,
    };
  };

  const enable = async (input: EnableHandoffInput): Promise<HandoffThreadBridgeView> => {
    const initialGeneration = input.expectedGeneration ?? getBridgeGeneration(input.threadId);
    const existing = getBridgeStateRow(sqlite, input.threadId);
    if (getBridgeGeneration(input.threadId) !== initialGeneration) {
      throw new Error(
        "Включение Handoff отменено: во время подготовки была запрошена остановка или состояние чата изменилось.",
      );
    }
    if (existing && ["grilling", "stopping"].includes(existing.state)) {
      return view(input.threadId);
    }
    const assertNoActiveWorkOnTask = (task: NonNullable<ReturnType<typeof findTaskById>>) => {
      const hasRunningCommit =
        task.autoQueueCommitStatus === "pending" || task.autoQueueCommitStatus === "running";
      const hasActiveRuntimeCalls = listActiveCallsForTask(sqlite, task.id).length > 0;
      let hasActiveRecoveryFix = false;
      try {
        hasActiveRecoveryFix = Boolean(
          sqlite
            .prepare("SELECT 1 FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') LIMIT 1")
            .get(task.id),
        );
      } catch {
        // Table may not exist in minimal unit tests.
      }
      const activeAbort = getActiveStageAbortController(task.id);
      const hasLiveAbortController = Boolean(activeAbort && !activeAbort.signal.aborted);
      if (hasRunningCommit || hasActiveRuntimeCalls || hasActiveRecoveryFix || hasLiveAbortController) {
        if (activeAbort && !activeAbort.signal.aborted) {
          activeAbort.abort(new Error("owner_stop"));
        }
        throw new Error(
          "Нельзя запустить новый цикл, пока выполняется фоновый коммит или шаг текущей задачи. Остановите Handoff и дождитесь завершения.",
        );
      }
    };
    const assertNoConcurrentStop = () => {
      const latestRow = getBridgeStateRow(sqlite, input.threadId);
      if (
        getBridgeGeneration(input.threadId) !== initialGeneration ||
        latestRow?.state === "stopping" ||
        (latestRow?.stop_requested === 1 && existing?.stop_requested !== 1)
      ) {
        throw new Error(
          "Включение Handoff отменено: во время подготовки была запрошена остановка или состояние чата изменилось.",
        );
      }
    };

    let detachTarget: { intakeId: string | null; taskId: string; pauseIfDone: boolean } | null = null;
    if (existing && existing.state === "active") {
      const activeIntake = getActiveIntake(existing);
      const task = activeIntake?.taskId ? findTaskById(activeIntake.taskId) : undefined;
      if (task) {
        if (task.status !== "verified" && (!input.forceNew || (!task.paused && task.status !== "done"))) {
          return view(input.threadId);
        }
        // Check active background work BEFORE detaching ANY task (including verified tasks with a running commit).
        assertNoActiveWorkOnTask(task);
        if (task.status !== "verified") {
          detachTarget = {
            intakeId: activeIntake?.id ?? null,
            taskId: task.id,
            pauseIfDone: task.status === "done" && !task.paused,
          };
        }
      }
    }

    if (!input.forceNew) {
      const resumable = findResumableStoppedIntake(input.threadId);
      if (resumable && existing && (!existing.active_intake_id || existing.state === "stopped" || existing.state === "off")) {
        const nowIso = new Date(nowFn()).toISOString();
        const taskBinding = getProjectBinding(resumable.task.projectId);
        const taskProject = findProjectById(resumable.task.projectId);
        const resumeHostId = taskBinding?.hostId ?? existing.host_id ?? input.hostId;
        const resumeRootPath = taskBinding?.rootPath ?? taskProject?.rootPath ?? existing.root_path ?? input.rootPath;
        let currentHostId = input.hostId;
        let currentRootPath = input.rootPath;
        let currentEnvironmentId = input.environmentId;
        if (!currentHostId || !currentRootPath) {
          try {
            const resolved = await resolveEnvironmentContext(input);
            currentHostId ??= resolved.hostId;
            currentRootPath ??= resolved.rootPath;
            currentEnvironmentId ??= resolved.environmentId;
          } catch {
            // Fall back to existing row values only when no live environment context can be resolved.
          }
        }
        assertNoConcurrentStop();
        if (
          currentHostId &&
          currentRootPath &&
          resumeHostId &&
          resumeRootPath &&
          !sameCheckout(currentHostId, currentRootPath, resumeHostId, resumeRootPath)
        ) {
          throw new Error(
            "Рабочая папка чата не совпадает с исходной папкой остановленной задачи. Верните чат в исходную папку или запустите новый цикл Handoff.",
          );
        }
        if (
          resumeHostId &&
          resumeRootPath &&
          deps.hasActiveCheckoutRun?.(resumeHostId, resumeRootPath, resumable.task.id)
        ) {
          throw new Error(
            "На этой рабочей папке уже запущен другой активный цикл Handoff. Дождитесь его завершения или остановите перед возобновлением.",
          );
        }
        const keepPaused = !["done", "blocked_external"].includes(resumable.task.status);
        setTaskFields(resumable.task.id, {
          paused: keepPaused,
          updatedAt: nowIso,
        });
        sqlite
          .prepare(
            `
            UPDATE aifh_thread_intake
            SET state = 'task_created', stop_requested = 0, updated_at = ?
            WHERE id = ?
            `,
          )
          .run(nowIso, resumable.intake.id);
        const nextEnvId =
          currentEnvironmentId && !isSyntheticEnvironmentId(currentEnvironmentId)
            ? currentEnvironmentId
            : taskBinding?.bbEnvironmentId && !isSyntheticEnvironmentId(taskBinding.bbEnvironmentId)
              ? taskBinding.bbEnvironmentId
              : existing.bb_environment_id;
        sqlite
          .prepare(
            `
            UPDATE aifh_thread_bridge_state
            SET project_id = ?,
                bb_environment_id = ?,
                host_id = ?,
                root_path = ?,
                provider_id = COALESCE(?, provider_id),
                activation = ?,
                stop_requested = 0,
                state = 'active',
                active_intake_id = ?,
                error_text = NULL,
                updated_at = ?
            WHERE parent_thread_id = ?
            `,
          )
          .run(
            resumable.task.projectId,
            nextEnvId,
            resumeHostId ?? existing.host_id,
            resumeRootPath ?? existing.root_path,
            input.providerId ?? null,
            resumable.intake.activation,
            resumable.intake.id,
            nowIso,
            input.threadId,
          );
        bumpBridgeGeneration(input.threadId);
        deps.invalidateThread?.(input.threadId);
        writeHandoffLog("info", LOG_PREFIX, "Re-attached stopped Handoff task", {
          threadId: input.threadId,
          taskId: resumable.task.id,
          status: resumable.task.status,
          paused: keepPaused,
        });
        return view(input.threadId);
      }
    }

    if (existing && existing.state === "armed") {
      return view(input.threadId);
    }

    const ctx = await resolveEnvironmentContext(input);
    const binding = ensureProjectBinding({
      bbProjectId: ctx.projectId,
      bbEnvironmentId: ctx.environmentId,
      hostId: ctx.hostId,
      rootPath: ctx.rootPath,
      projectName: input.projectName,
    });

    const settings = deps.resolveIntakeSettings
      ? await deps.resolveIntakeSettings(input.threadId)
      : null;

    const tail = await Promise.resolve(
      sdk.threads.events.list({ threadId: input.threadId, order: "desc", limit: "1" }),
    ).catch(() => []);
    const sinceSeq = tail[0]?.seq ?? 0;

    // Re-verify generation, concurrent stop, and active task work synchronously AFTER all awaits
    // so a concurrent stopHandoff can never be overwritten with state='armed' / stop_requested=0.
    assertNoConcurrentStop();
    const latestActiveRow = getBridgeStateRow(sqlite, input.threadId);
    if (latestActiveRow && latestActiveRow.state === "active") {
      const latestIntake = getActiveIntake(latestActiveRow);
      const latestTask = latestIntake?.taskId ? findTaskById(latestIntake.taskId) : undefined;
      if (latestTask) {
        assertNoActiveWorkOnTask(latestTask);
      }
    }

    const nowIso = new Date(nowFn()).toISOString();
    if (detachTarget) {
      const detachAbort = getActiveStageAbortController(detachTarget.taskId);
      if (detachAbort && !detachAbort.signal.aborted) {
        detachAbort.abort(new Error("owner_stop"));
      }
      if (detachTarget.intakeId) {
        sqlite
          .prepare(
            "UPDATE aifh_thread_intake SET state = 'stopped', stop_requested = 1, updated_at = ? WHERE id = ?",
          )
          .run(nowIso, detachTarget.intakeId);
      }
      if (detachTarget.pauseIfDone) {
        setTaskFields(detachTarget.taskId, { paused: true, updatedAt: nowIso });
      }
    }
    const activation = randomUUID();
    const explore = input.explore ?? settings?.explore ?? false;
    const grilling = input.grilling ?? settings?.grilling ?? true;
    const autoMode = input.autoMode ?? settings?.autoMode ?? true;
    const plannerMode = input.plannerMode ?? settings?.plannerMode ?? "fast";

    sqlite
      .prepare(
        `
        INSERT INTO aifh_thread_bridge_state (
          parent_thread_id, project_id, bb_project_id, bb_environment_id, host_id, root_path, project_name,
          activation, activation_since_seq, from_draft, require_mention, explore, grilling, auto_mode, planner_mode,
          provider_id, stop_requested, state, cursor_seq, active_intake_id, grilling_request_id,
          grilling_turn_ids_json, grilling_turn_has_question, grilling_stall_kind,
          root_request_text, root_attachments_json, error_text, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, 0, 'armed', ?, NULL, NULL, '[]', 0, NULL, NULL, NULL, NULL, ?, ?)
        ON CONFLICT(parent_thread_id) DO UPDATE SET
          project_id = excluded.project_id,
          bb_project_id = excluded.bb_project_id,
          bb_environment_id = excluded.bb_environment_id,
          host_id = excluded.host_id,
          root_path = excluded.root_path,
          project_name = excluded.project_name,
          activation = excluded.activation,
          activation_since_seq = excluded.activation_since_seq,
          from_draft = 0,
          require_mention = 0,
          explore = excluded.explore,
          grilling = excluded.grilling,
          auto_mode = excluded.auto_mode,
          planner_mode = excluded.planner_mode,
          provider_id = excluded.provider_id,
          stop_requested = 0,
          state = 'armed',
          cursor_seq = excluded.cursor_seq,
          active_intake_id = NULL,
          grilling_request_id = NULL,
          grilling_turn_ids_json = '[]',
          grilling_turn_has_question = 0,
          grilling_stall_kind = NULL,
          root_request_text = NULL,
          root_attachments_json = NULL,
          error_text = NULL,
          updated_at = excluded.updated_at
        `,
      )
      .run(
        input.threadId,
        binding.projectId,
        ctx.projectId,
        ctx.environmentId,
        ctx.hostId,
        ctx.rootPath,
        input.projectName ?? "",
        activation,
        sinceSeq,
        explore ? 1 : 0,
        grilling ? 1 : 0,
        autoMode ? 1 : 0,
        plannerMode,
        ctx.providerId,
        sinceSeq,
        nowIso,
        nowIso,
      );

    bumpBridgeGeneration(input.threadId);
    deps.invalidateThread?.(input.threadId);
    writeHandoffLog("info", LOG_PREFIX, "Enabled Handoff on parent thread", {
      threadId: input.threadId,
      projectId: binding.projectId,
      environmentId: ctx.environmentId,
      explore,
      grilling,
      sinceSeq,
    });
    return view(input.threadId);
  };

  const startDraft = async (input: StartDraftInput): Promise<HandoffDraftRecord> => {
    const binding = ensureProjectBinding({
      bbProjectId: input.projectId,
      bbEnvironmentId: input.environmentId,
      hostId: input.hostId,
      rootPath: input.rootPath,
      projectName: input.projectName,
    });

    const settings =
      input.threadId && deps.resolveIntakeSettings
        ? await deps.resolveIntakeSettings(input.threadId)
        : null;

    const nowIso = new Date(nowFn()).toISOString();
    const draftId = input.draftId ?? `draft_${randomUUID()}`;
    const activation = input.activation ?? randomUUID();
    const explore = input.explore ?? settings?.explore ?? false;
    const grilling = input.grilling ?? settings?.grilling ?? true;
    const autoMode = input.autoMode ?? settings?.autoMode ?? true;
    const plannerMode = input.plannerMode ?? settings?.plannerMode ?? "fast";
    const requireMention = input.requireMention ?? false;
    const status = input.threadId ? "bound" : "draft";

    sqlite
      .prepare(
        `
        INSERT INTO aifh_thread_drafts (
          id, project_id, environment_id, host_id, root_path, project_name,
          explore, grilling, auto_mode, planner_mode, activation, require_mention,
          thread_id, status, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          environment_id = CASE
            WHEN excluded.environment_id LIKE 'env:%' AND aifh_thread_drafts.environment_id NOT LIKE 'env:%'
              THEN aifh_thread_drafts.environment_id
            ELSE excluded.environment_id
          END,
          host_id = excluded.host_id,
          root_path = excluded.root_path,
          explore = excluded.explore,
          grilling = excluded.grilling,
          auto_mode = excluded.auto_mode,
          planner_mode = excluded.planner_mode,
          activation = excluded.activation,
          require_mention = excluded.require_mention,
          thread_id = COALESCE(excluded.thread_id, aifh_thread_drafts.thread_id),
          status = excluded.status,
          updated_at = excluded.updated_at
        `,
      )
      .run(
        draftId,
        input.projectId,
        input.environmentId,
        input.hostId,
        input.rootPath,
        input.projectName ?? "",
        explore ? 1 : 0,
        grilling ? 1 : 0,
        autoMode ? 1 : 0,
        plannerMode,
        activation,
        requireMention ? 1 : 0,
        input.threadId ?? null,
        status,
        nowIso,
        nowIso,
      );

    if (input.threadId) {
      sqlite
        .prepare(
          `
          INSERT INTO aifh_thread_bridge_state (
            parent_thread_id, project_id, bb_project_id, bb_environment_id, host_id, root_path, project_name,
            activation, activation_since_seq, from_draft, require_mention, explore, grilling, auto_mode, planner_mode,
            provider_id, stop_requested, state, cursor_seq, active_intake_id, grilling_request_id,
            grilling_turn_ids_json, grilling_turn_has_question, grilling_stall_kind,
            root_request_text, root_attachments_json, error_text, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, 0, 'armed', 0, NULL, NULL, '[]', 0, NULL, NULL, NULL, NULL, ?, ?)
          ON CONFLICT(parent_thread_id) DO NOTHING
          `,
        )
        .run(
          input.threadId,
          binding.projectId,
          input.projectId,
          input.environmentId,
          input.hostId,
          input.rootPath,
          input.projectName ?? "",
          activation,
          requireMention ? 1 : 0,
          explore ? 1 : 0,
          grilling ? 1 : 0,
          autoMode ? 1 : 0,
          plannerMode,
          input.providerId ?? null,
          nowIso,
          nowIso,
        );
      deps.invalidateThread?.(input.threadId);
    }

    const row = sqlite
      .prepare("SELECT * FROM aifh_thread_drafts WHERE id = ?")
      .get(draftId) as DraftDbRow;
    return rowToDraft(row);
  };

  const getDraft = (input: DraftLocatorInput): HandoffDraftRecord | null => {
    if (input.draftId) {
      const row = sqlite
        .prepare("SELECT * FROM aifh_thread_drafts WHERE id = ?")
        .get(input.draftId) as DraftDbRow | undefined;
      return row ? rowToDraft(row) : null;
    }
    if (input.threadId) {
      const row = sqlite
        .prepare(
          "SELECT * FROM aifh_thread_drafts WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(input.threadId) as DraftDbRow | undefined;
      return row ? rowToDraft(row) : null;
    }
    if (input.projectId && input.environmentId) {
      const row = sqlite
        .prepare(
          `
          SELECT * FROM aifh_thread_drafts
          WHERE project_id = ? AND environment_id = ? AND status = 'draft'
          ORDER BY updated_at DESC LIMIT 1
          `,
        )
        .get(input.projectId, input.environmentId) as DraftDbRow | undefined;
      return row ? rowToDraft(row) : null;
    }
    return null;
  };

  const cancelDraft = async (input: DraftLocatorInput): Promise<{ cancelled: boolean }> => {
    let changes = 0;
    const targetDraftId = input.draftId ?? input.id;
    if (targetDraftId) {
      changes = sqlite
        .prepare("DELETE FROM aifh_thread_drafts WHERE id = ?")
        .run(targetDraftId).changes;
    } else if (input.threadId) {
      changes = sqlite
        .prepare("DELETE FROM aifh_thread_drafts WHERE thread_id = ?")
        .run(input.threadId).changes;
      const bridge = getBridgeStateRow(sqlite, input.threadId);
      if (bridge && bridge.from_draft === 1 && bridge.state === "armed" && !bridge.active_intake_id) {
        updateBridgeState(input.threadId, { state: "off" });
        deps.invalidateThread?.(input.threadId);
      }
    } else if (input.projectId && input.environmentId) {
      changes = sqlite
        .prepare(
          "DELETE FROM aifh_thread_drafts WHERE project_id = ? AND environment_id = ? AND status = 'draft'",
        )
        .run(input.projectId, input.environmentId).changes;
    } else if (input.projectId) {
      changes = sqlite
        .prepare(
          "DELETE FROM aifh_thread_drafts WHERE project_id = ? AND status = 'draft'",
        )
        .run(input.projectId).changes;
    }
    return { cancelled: changes > 0 };
  };

  const setResearch = async (
    threadId: string,
    enabled: boolean,
    options?: { grilling?: boolean },
  ): Promise<HandoffThreadBridgeView> => {
    const row = getBridgeStateRow(sqlite, threadId);
    if (!row || row.state === "off" || row.state === "idle") {
      throw new Error("Сначала включите режим Handoff для этого треда.");
    }
    const activeIntake = getActiveIntake(row);
    if (row.state !== "armed" || activeIntake?.taskId) {
      throw new Error("Настройки исследования можно изменить только до запуска задачи.");
    }

    updateBridgeState(threadId, {
      explore: enabled,
      ...(options?.grilling !== undefined ? { grilling: options.grilling } : {}),
    });
    deps.invalidateThread?.(threadId);
    writeHandoffLog("debug", LOG_PREFIX, "Updated pre-task research setting", {
      threadId,
      explore: enabled,
      grilling: options?.grilling ?? row.grilling === 1,
    });
    return view(threadId);
  };

  const getParentThreadTurnEvents = async (
    threadId: string,
    afterSeq: number,
  ): Promise<ThreadEventRow[]> => {
    const all: ThreadEventRow[] = [];
    let cursor = String(afterSeq);
    for (let pageIdx = 0; pageIdx < 100; pageIdx += 1) {
      const page = await sdk.threads.events.list({
        threadId,
        afterSeq: cursor,
        order: "asc",
        limit: "100",
      });
      if (page.length === 0) break;
      all.push(...page);
      if (page.length < 100) break;
      const nextCursor = String(page[page.length - 1]!.seq);
      if (nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return all;
  };

  const isParentGrillingTurnActive = async (
    threadId: string,
    grillingTurnIds: readonly string[],
  ): Promise<boolean> => {
    if (grillingTurnIds.length === 0) return false;
    const recent = await sdk.threads.events
      .list({
        threadId,
        order: "desc",
        limit: "40",
        types: ["turn/started", "turn/completed"],
      })
      .catch(() => []);
    const completed = new Set<string>();
    for (const ev of recent) {
      if (ev.type === "turn/completed" && ev.scope.kind === "turn") {
        completed.add(ev.scope.turnId);
      }
      if (ev.type === "turn/started" && ev.scope.kind === "turn") {
        if (!completed.has(ev.scope.turnId)) {
          return grillingTurnIds.includes(ev.scope.turnId);
        }
      }
    }
    return false;
  };

  const finalizeStopForThread = async (threadId: string): Promise<boolean> => {
    const row = getBridgeStateRow(sqlite, threadId);
    if (!row) return true;
    if (row.state === "stopped") return true;
    if (row.state !== "stopping" && row.stop_requested !== 1) return false;
    const intake = getActiveIntake(row);

    let allCallsSettled = true;
    if (intake?.taskId) {
      const activeCalls = listActiveCallsForTask(sqlite, intake.taskId);
      for (const call of activeCalls) {
        let targetCall = call;
        if (!targetCall.bbThreadId && targetCall.state === "dispatch_unknown") {
          const locatedId = await locateChildThreadForCall(sdk, targetCall, {
            parentThreadId: threadId,
            projectId: row.bb_project_id,
          }).catch(() => null);
          if (locatedId) {
            updateRuntimeCall(sqlite, targetCall.callId, {
              bbThreadId: locatedId,
              stopRequested: true,
              state: "stop_pending",
              now: new Date(nowFn()).toISOString(),
            });
            targetCall = { ...targetCall, bbThreadId: locatedId, stopRequested: true, state: "stop_pending" };
          }
        }
        const confirmed = await confirmRuntimeCallStop({
          sqlite,
          sdk,
          call: targetCall,
          now: nowFn,
        });
        if (!confirmed) {
          allCallsSettled = false;
        }
      }
    }

    // Check own grilling turn on parent thread (never interrupt foreign manual turns!)
    let grillingSettled = true;
    if (row.state === "grilling" || (row.state === "stopping" && !intake?.taskId)) {
      const grillingTurnIds = parseTurnIdList(row.grilling_turn_ids_json);
      try {
        const parentThread = await sdk.threads.get({ threadId });
        if (!isThreadSettledStatus(parentThread)) {
          const ownTurnActive = await isParentGrillingTurnActive(threadId, grillingTurnIds);
          if (ownTurnActive) {
            try {
              const stopResult = await sdk.threads.stop({ threadId });
              if (
                stopResult?.progress === "complete" &&
                (stopResult.status === "idle" || stopResult.status === "error")
              ) {
                writeHandoffLog("info", LOG_PREFIX, "Fast-confirmed parent grilling stop via stop().progress", {
                  threadId,
                  progress: stopResult.progress,
                  status: stopResult.status,
                });
              } else {
                const recheck = await sdk.threads.get({ threadId });
                if (!isThreadSettledStatus(recheck)) {
                  grillingSettled = false;
                }
              }
            } catch (stopErr) {
              const details = readSdkErrorDetails(stopErr);
              writeHandoffLog("warn", LOG_PREFIX, "Parent grilling threads.stop failed; keeping stopping", {
                threadId,
                httpStatus: details.httpStatus,
                error: details.message,
              });
              grillingSettled = false;
            }
          }
        }
      } catch (getErr) {
        const details = readSdkErrorDetails(getErr);
        if (details.httpStatus !== 404) {
          grillingSettled = false;
        }
      }
    }

    let extraWorkSettled = true;
    if (intake?.taskId && deps.confirmExtraTaskWorkStopped) {
      try {
        extraWorkSettled = await deps.confirmExtraTaskWorkStopped(intake.taskId);
      } catch {
        extraWorkSettled = false;
      }
    }

    if (allCallsSettled && grillingSettled && extraWorkSettled) {
      const nowIso = new Date(nowFn()).toISOString();
      if (intake) {
        sqlite
          .prepare(
            "UPDATE aifh_thread_intake SET state = 'stopped', stop_requested = 1, updated_at = ? WHERE id = ?",
          )
          .run(nowIso, intake.id);
      }
      updateBridgeState(threadId, {
        stopRequested: true,
        state: "stopped",
      });
      bumpBridgeGeneration(threadId);
      deps.invalidateThread?.(threadId);
      writeHandoffLog("info", LOG_PREFIX, "Confirmed Handoff stop", {
        threadId,
        taskId: intake?.taskId ?? null,
      });
      return true;
    }

    if (row.state !== "stopping" || row.stop_requested !== 1) {
      updateBridgeState(threadId, {
        stopRequested: true,
        state: "stopping",
      });
      bumpBridgeGeneration(threadId);
      deps.invalidateThread?.(threadId);
    }
    return false;
  };

  const finalizeStopForTask = async (taskId: string): Promise<boolean> => {
    const parentThreadId = getParentThreadId(taskId);
    if (!parentThreadId) return true;
    return finalizeStopForThread(parentThreadId);
  };

  const stop = async (threadId: string): Promise<HandoffThreadBridgeView> => {
    const initialRow = getBridgeStateRow(sqlite, threadId);
    if (!initialRow || initialRow.state === "off" || initialRow.state === "idle") {
      return view(threadId);
    }

    const markStoppingNow = (row: BridgeStateRow) => {
      const nowIso = new Date(nowFn()).toISOString();
      const intake = getActiveIntake(row);

      sqlite
        .prepare(
          "UPDATE aifh_thread_intake SET stop_requested = 1, updated_at = ? WHERE parent_thread_id = ? AND activation = ?",
        )
        .run(nowIso, threadId, row.activation);

      updateBridgeState(threadId, {
        stopRequested: true,
        state: "stopping",
      });
      bumpBridgeGeneration(threadId);

      if (intake?.taskId) {
        setTaskFields(intake.taskId, { paused: true });
        const activeAbort = getActiveStageAbortController(intake.taskId);
        if (activeAbort && !activeAbort.signal.aborted) {
          activeAbort.abort(new Error("owner_stop"));
        }
        const activeCalls = listActiveCallsForTask(sqlite, intake.taskId);
        for (const call of activeCalls) {
          updateRuntimeCall(sqlite, call.callId, {
            stopRequested: true,
            state: call.state === "prepared" ? "prepared" : "stop_pending",
            now: nowIso,
          });
        }
      }
    };

    // Signal stop_requested synchronously BEFORE waiting on the checkout lock so any in-flight
    // createAndTransitionTask awaiting settings sees the stop immediately and aborts cleanly.
    markStoppingNow(initialRow);

    const runFinalize = async (): Promise<HandoffThreadBridgeView> => {
      const latestRow = getBridgeStateRow(sqlite, threadId);
      if (latestRow && latestRow.activation === initialRow.activation && latestRow.state !== "off" && latestRow.state !== "idle") {
        markStoppingNow(latestRow);
        await finalizeStopForThread(threadId);
      }
      return view(threadId);
    };

    return deps.serializeCheckoutMutation && initialRow.host_id && initialRow.root_path
      ? deps.serializeCheckoutMutation(initialRow.host_id, initialRow.root_path, runFinalize)
      : runFinalize();
  };

  const recordIntakeError = (input: {
    threadId: string;
    activation: string;
    rootRequestId: string;
    route: string;
    seq: number;
    reason: string;
    /** The intake that is already stored for this request, if any: one request has one row. */
    intakeId?: string;
  }): void => {
    const intakeId = input.intakeId ?? `intake_${randomUUID()}`;
    upsertThreadIntake(sqlite, {
      id: intakeId,
      parentThreadId: input.threadId,
      activation: input.activation,
      rootRequestId: input.rootRequestId,
      taskId: null,
      route: input.route,
      state: "invalid_explicit",
      cursorSeq: input.seq,
      errorText: input.reason,
      now: new Date(nowFn()).toISOString(),
    });
    updateBridgeState(input.threadId, {
      state: "error",
      activeIntakeId: intakeId,
      cursorSeq: input.seq,
      errorText: input.reason,
    });
    deps.invalidateThread?.(input.threadId);
    writeHandoffLog("warn", LOG_PREFIX, "Rejected invalid explicit plan intake", {
      threadId: input.threadId,
      rootRequestId: input.rootRequestId,
      route: input.route,
      reason: input.reason,
    });
  };

  const createAndTransitionTask = async (input: {
    row: BridgeStateRow;
    intakeId: string;
    rootRequestId: string;
    route: "adopt" | "direct" | "grilling";
    title: string;
    description: string;
    attachments: unknown[];
    planPath?: string;
    isFix?: boolean;
    planContent?: string;
    verifyOnly?: boolean;
    branchName?: string | null;
    brief?: HandoffBrief;
    seq: number;
  }): Promise<void> => {
    const isBridgeStoppedOrSuperseded = (): boolean => {
      const latestRow = getBridgeStateRow(sqlite, input.row.parent_thread_id);
      return (
        !latestRow ||
        latestRow.activation !== input.row.activation ||
        latestRow.state === "stopped" ||
        latestRow.state === "stopping" ||
        latestRow.state === "off" ||
        latestRow.stop_requested === 1
      );
    };

    const isCheckoutBusy = (excludeTaskId?: string): boolean =>
      Boolean(
        input.row.host_id &&
          input.row.root_path &&
          deps.hasActiveCheckoutRun?.(input.row.host_id, input.row.root_path, excludeTaskId),
      );
    const markCheckoutBusy = (): null => {
      const busyMsg =
        "На этой рабочей папке уже запущен активный цикл Handoff. Дождитесь завершения или остановите текущий запуск.";
      updateBridgeState(input.row.parent_thread_id, {
        state: "error",
        errorText: busyMsg,
      });
      deps.invalidateThread?.(input.row.parent_thread_id);
      return null;
    };

    const runCreate = async (): Promise<string | null> => {
      if (isBridgeStoppedOrSuperseded()) {
        return null;
      }
      // Check duplicate intake for the SAME rootRequestId / active intake BEFORE checking checkout occupancy
      // so two parallel ensureIntake calls on the same accepted message never mark the active bridge as error.
      const existing = getThreadIntakeByParentAndRoot(
        sqlite,
        input.row.parent_thread_id,
        input.row.activation,
        input.rootRequestId,
      );
      if (existing?.taskId) {
        return null;
      }
      const latestRow = getBridgeStateRow(sqlite, input.row.parent_thread_id);
      if (latestRow && getActiveIntake(latestRow)?.taskId) {
        return null;
      }
      if (isCheckoutBusy()) {
        return markCheckoutBusy();
      }

    const binding = ensureProjectBinding({
      bbProjectId: input.row.bb_project_id,
      bbEnvironmentId: input.row.bb_environment_id,
      hostId: input.row.host_id,
      rootPath: input.row.root_path,
      projectName: input.row.project_name || undefined,
    });

    const latestSettings = deps.resolveIntakeSettings
      ? await deps.resolveIntakeSettings(input.row.parent_thread_id)
      : null;
    if (isBridgeStoppedOrSuperseded()) {
      return null;
    }

    const autoMode = latestSettings?.autoMode ?? (input.row.auto_mode === 1);
    let plannerMode: "fast" | "full" =
      latestSettings?.plannerMode ?? (input.row.planner_mode === "full" ? "full" : "fast");
    if (input.route === "adopt" && input.planPath) {
      const cfg = await getProjectConfig(input.row.root_path);
      if (isBridgeStoppedOrSuperseded()) {
        return null;
      }
      if (input.planPath === cfg.paths.plan && plannerMode === "full") {
        // Avoid `createTask`'s full-mode auto-generation overriding an explicit default `paths.plan`.
        plannerMode = "fast";
      }
    }

    if (isBridgeStoppedOrSuperseded()) {
      return null;
    }
    if (isCheckoutBusy()) {
      return markCheckoutBusy();
    }

    const created = await createTask({
      projectId: binding.projectId,
      title: input.title,
      description: input.description,
      attachments: input.attachments,
      autoMode,
      plannerMode,
      planPath: input.planPath,
      isFix: input.isFix ?? false,
      useSubagents: input.verifyOnly ? false : (latestSettings?.useSubagents ?? false),
      ...(latestSettings?.runPlanImprove !== undefined
        ? { runPlanImprove: latestSettings.runPlanImprove }
        : {}),
      ...(input.verifyOnly
        ? { runPostVerify: true }
        : latestSettings?.runPostVerify !== undefined
          ? { runPostVerify: latestSettings.runPostVerify }
          : {}),
      ...(latestSettings?.skipReview !== undefined
        ? { skipReview: latestSettings.skipReview }
        : {}),
      ...(latestSettings?.maxReviewIterations !== undefined
        ? { maxReviewIterations: latestSettings.maxReviewIterations }
        : {}),
      ...(latestSettings?.planTests !== undefined
        ? { planTests: latestSettings.planTests }
        : {}),
      ...(latestSettings?.planDocs !== undefined
        ? { planDocs: latestSettings.planDocs }
        : {}),
      actor: {
        kind: "anonymous",
        id: null,
        displayNameSnapshot: "Owner",
      },
    });
    if (!created) {
      throw new Error("Не удалось создать задачу Handoff.");
    }
    if (isBridgeStoppedOrSuperseded()) {
      deleteTask(created.id);
      return null;
    }
    if (isCheckoutBusy(created.id)) {
      deleteTask(created.id);
      return markCheckoutBusy();
    }

    if (input.route === "adopt" && input.planPath) {
      setTaskFields(created.id, {
        planPath: input.planPath,
        ...(input.planContent !== undefined ? { plan: input.planContent } : {}),
        ...(input.branchName && !input.isFix ? { branchName: input.branchName } : {}),
      });
    }

    const freshTask = findTaskById(created.id)!;
    const event = input.route === "adopt" ? "accept_existing_plan" : "start_ai";
    const resolution = resolveTaskAction(
      {
        status: freshTask.status,
        autoMode: freshTask.autoMode,
        executionOwner: freshTask.executionOwner,
        assignees: freshTask.assignees,
        blockedFromStatus: freshTask.blockedFromStatus,
        skipReview: freshTask.skipReview,
        runPostVerify: freshTask.runPostVerify,
      },
      event,
      { participantsModeEnabled: false, actor },
    );
    if (!resolution.ok) {
      throw new Error(`Переход задачи "${event}" отклонён: ${resolution.error}`);
    }

    const transition = applyTaskAction({
      taskId: created.id,
      event,
      expectedStatus: "backlog",
      participantsModeEnabled: false,
      actor,
    });
    if (!transition.ok) {
      throw new Error(`Не удалось применить переход "${event}": ${transition.message}`);
    }

    if (input.route === "adopt" && input.verifyOnly) {
      // Completed plans launched with "Проверить в Handoff" jump straight to `verify`
      // regardless of checkbox format, autoMode, or useSubagents.
      setTaskFields(created.id, {
        implementationLog:
          "Skipped implementation: launched existing completed plan directly for Handoff verification & review.",
      });
      const toVerify = transitionTaskStatus({
        taskId: created.id,
        expectedStatus: "plan_ready",
        status: "verify",
        actor,
        action: "task.verify_only_launch",
      });
      if (!toVerify.ok) {
        throw new Error(`Не удалось перевести задачу на верификацию: ${toVerify.message}`);
      }
    }

    const nowIso = new Date(nowFn()).toISOString();
    upsertThreadIntake(sqlite, {
      id: input.intakeId,
      parentThreadId: input.row.parent_thread_id,
      activation: input.row.activation,
      rootRequestId: input.rootRequestId,
      taskId: created.id,
      route: input.route,
      state: "task_created",
      cursorSeq: input.seq,
      briefJson: input.brief ? JSON.stringify(input.brief) : null,
      errorText: null,
      now: nowIso,
    });

    updateBridgeState(input.row.parent_thread_id, {
      state: "active",
      activeIntakeId: input.intakeId,
      cursorSeq: input.seq,
      grillingTurnHasQuestion: false,
      grillingStallKind: null,
      errorText: null,
    });

    deps.invalidateThread?.(input.row.parent_thread_id);
    const wakeReason =
      input.route === "adopt"
        ? "accept_existing_plan"
        : input.route === "grilling"
          ? "grilling_brief"
          : "start_ai";
      writeHandoffLog("info", LOG_PREFIX, "Created and queued handoff task", {
        threadId: input.row.parent_thread_id,
        taskId: created.id,
        route: input.route,
        event,
        autoMode,
        planPath: freshTask.planPath,
      });
      return wakeReason;
    };

    let wakeReason: string | null;
    try {
      wakeReason =
        deps.serializeCheckoutMutation && input.row.host_id && input.row.root_path
          ? await deps.serializeCheckoutMutation(input.row.host_id, input.row.root_path, runCreate)
          : await runCreate();
    } catch (err) {
      // `createTask` reads the config before it writes anything. The callers of these two routes drop
      // errors, so without a record Handoff would stay armed and silent. The adopt route records its own.
      if (input.route === "adopt" || !isProjectConfigRefused(err)) throw err;
      if (!isBridgeStoppedOrSuperseded()) {
        recordIntakeError({
          threadId: input.row.parent_thread_id,
          activation: input.row.activation,
          rootRequestId: input.rootRequestId,
          route: input.route,
          seq: input.seq,
          reason: err.message,
          intakeId: input.intakeId,
        });
      }
      return;
    }
    if (wakeReason) {
      await deps.wake?.(wakeReason);
    }
  };

  const launchFromPlan = async (input: LaunchFromPlanInput): Promise<HandoffThreadBridgeView> => {
    const existing = getBridgeStateRow(sqlite, input.threadId);
    if (existing) {
      const activeIntake = getActiveIntake(existing);
      if (activeIntake?.taskId) {
        return view(input.threadId);
      }
    }

    const binding = ensureProjectBinding({
      bbProjectId: input.projectId,
      bbEnvironmentId: input.environmentId,
      hostId: input.hostId,
      rootPath: input.rootPath,
      projectName: input.projectName,
    });

    const settings = deps.resolveIntakeSettings
      ? await deps.resolveIntakeSettings(input.threadId)
      : null;

    const nowIso = new Date(nowFn()).toISOString();
    const activation = randomUUID();
    const autoMode = input.autoMode ?? settings?.autoMode ?? true;
    const plannerMode = input.plannerMode ?? settings?.plannerMode ?? "full";
    const seq = input.seq ?? 1;

    sqlite
      .prepare(
        `
        INSERT INTO aifh_thread_bridge_state (
          parent_thread_id, project_id, bb_project_id, bb_environment_id, host_id, root_path, project_name,
          activation, activation_since_seq, from_draft, require_mention, explore, grilling, auto_mode, planner_mode,
          provider_id, stop_requested, state, cursor_seq, active_intake_id, grilling_request_id,
          grilling_turn_ids_json, grilling_turn_has_question, grilling_stall_kind,
          root_request_text, root_attachments_json, error_text, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, 0, 'armed', ?, NULL, NULL, '[]', 0, NULL, NULL, NULL, NULL, ?, ?)
        ON CONFLICT(parent_thread_id) DO UPDATE SET
          project_id = excluded.project_id,
          bb_project_id = excluded.bb_project_id,
          bb_environment_id = excluded.bb_environment_id,
          host_id = excluded.host_id,
          root_path = excluded.root_path,
          project_name = excluded.project_name,
          activation = excluded.activation,
          activation_since_seq = excluded.activation_since_seq,
          from_draft = 0,
          require_mention = 0,
          explore = 0,
          grilling = 0,
          auto_mode = excluded.auto_mode,
          planner_mode = excluded.planner_mode,
          provider_id = excluded.provider_id,
          stop_requested = 0,
          state = 'armed',
          cursor_seq = excluded.cursor_seq,
          active_intake_id = NULL,
          grilling_request_id = NULL,
          grilling_turn_ids_json = '[]',
          grilling_turn_has_question = 0,
          grilling_stall_kind = NULL,
          root_request_text = NULL,
          root_attachments_json = NULL,
          error_text = NULL,
          updated_at = excluded.updated_at
        `,
      )
      .run(
        input.threadId,
        binding.projectId,
        input.projectId,
        input.environmentId,
        input.hostId,
        input.rootPath,
        input.projectName ?? "",
        activation,
        seq,
        autoMode ? 1 : 0,
        plannerMode,
        input.providerId ?? null,
        seq,
        nowIso,
        nowIso,
      );

    const row = getBridgeStateRow(sqlite, input.threadId);
    if (!row) {
      throw new Error("Не удалось инициализировать Handoff-состояние треда.");
    }

    const cleanTitle = input.planTitle.trim() || input.planPath;
    const baseDescription = input.verifyOnly
      ? `Verify and review completed plan: ${input.planPath}`
      : `Implement existing plan: ${input.planPath}`;
    const originNote = input.originContext?.trim();
    const description = originNote ? `${baseDescription}\n\n${originNote}` : baseDescription;

    await createAndTransitionTask({
      row,
      intakeId: `intake_${randomUUID()}`,
      rootRequestId: input.rootRequestId ?? `plan_launch_${randomUUID()}`,
      route: "adopt",
      title: cleanTitle,
      description,
      attachments: [],
      planPath: input.planPath,
      planContent: input.planContent,
      isFix: input.isFix ?? false,
      verifyOnly: input.verifyOnly ?? false,
      branchName: input.branchName ?? null,
      seq,
    });

    return view(input.threadId);
  };

  const ensureIntake = async (threadId: string): Promise<HandoffThreadBridgeView> => {
    let row = getBridgeStateRow(sqlite, threadId);
    if (!row || row.state === "off" || row.state === "idle") {
      return view(threadId);
    }

    if (row.state === "stopped") {
      return view(threadId);
    }

    if (row.stop_requested === 1 || row.state === "stopping") {
      await finalizeStopForThread(threadId);
      return view(threadId);
    }

    const syncPreTaskEnvironmentFromLiveThread = async (
      currentRow: BridgeStateRow,
    ): Promise<BridgeStateRow> => {
      if (getActiveIntake(currentRow)?.taskId) {
        return currentRow;
      }
      try {
        const liveThread = await sdk.threads.get({ threadId });
        const realEnvId = liveThread?.environmentId?.trim();
        if (realEnvId && !isSyntheticEnvironmentId(realEnvId)) {
          let envPath: string | null = null;
          let envHostId: string | null = null;
          if (sdk.environments?.get) {
            const env = await sdk.environments.get({ environmentId: realEnvId }).catch(() => null);
            if (env?.path) envPath = env.path;
            if (env?.hostId) envHostId = env.hostId;
          }
          if (
            isSyntheticEnvironmentId(currentRow.bb_environment_id) ||
            realEnvId !== currentRow.bb_environment_id ||
            (envPath !== null && envPath !== currentRow.root_path) ||
            (envHostId !== null && envHostId !== currentRow.host_id)
          ) {
            syncEnvironmentId(threadId, realEnvId, {
              rootPath: envPath,
              hostId: envHostId,
            });
            return getBridgeStateRow(sqlite, threadId) ?? currentRow;
          }
        }
      } catch {
        // Non-fatal: `BbRuntimeAdapter` also self-heals on stage execution.
      }
      return currentRow;
    };

    // Heal synthetic draft environment ID (`env:...`) or pre-task environment switches from BB.
    if (!getActiveIntake(row)?.taskId) {
      row = await syncPreTaskEnvironmentFromLiveThread(row);
    }

    // If an intake already created a task, no further parent-thread intake parsing is needed
    const currentIntake = getActiveIntake(row);
    if (currentIntake?.taskId) {
      return view(threadId);
    }

    const GRILLING_CONTINUATION_SYSTEM_KINDS = new Set([
      "tool-result-delivered",
      "environment-directory-updated",
      "child-completed",
      "child-outcome-batch",
    ]);

    let events = await getParentThreadTurnEvents(threadId, row.cursor_seq);
    let processedSeq = row.cursor_seq;
    if (
      events.length === 0 &&
      row.state === "grilling" &&
      currentIntake &&
      !currentIntake.taskId &&
      row.cursor_seq > currentIntake.cursorSeq &&
      row.grilling_stall_kind === "missing_brief_or_question"
    ) {
      const candidateEvents = await getParentThreadTurnEvents(threadId, currentIntake.cursorSeq);
      const existingTurns = new Set(parseTurnIdList(row.grilling_turn_ids_json));
      const missedReqIds = new Set<string>();
      for (const ev of candidateEvents) {
        if (
          ev.type === "client/turn/requested" &&
          ev.seq > row.activation_since_seq &&
          !ev.data.senderThreadId &&
          ev.data.systemMessageKind &&
          GRILLING_CONTINUATION_SYSTEM_KINDS.has(ev.data.systemMessageKind)
        ) {
          missedReqIds.add(ev.data.requestId);
        }
      }
      const hasMissedGrillingTurn = candidateEvents.some(
        (ev) =>
          ev.type === "turn/input/accepted" &&
          ev.scope.kind === "turn" &&
          !existingTurns.has(ev.scope.turnId) &&
          missedReqIds.has(ev.data.clientRequestId),
      );
      if (hasMissedGrillingTurn) {
        events = candidateEvents;
        processedSeq = currentIntake.cursorSeq;
      }
    }
    if (events.length === 0) {
      return view(threadId);
    }

    // Build request map (hydrating earlier `client/turn/requested` if any `retryOfRequestId` points before cursor_seq)
    const requestsById = new Map<
      string,
      Extract<ThreadEventRow, { type: "client/turn/requested" }>
    >();
    for (const ev of events) {
      if (ev.type === "client/turn/requested") {
        requestsById.set(ev.data.requestId, ev);
      }
    }

    const needsRequestHistory = events.some(
      (ev) =>
        (ev.type === "client/turn/requested" &&
          ev.data.retryOfRequestId &&
          !requestsById.has(ev.data.retryOfRequestId)) ||
        (ev.type === "turn/input/accepted" && !requestsById.has(ev.data.clientRequestId)),
    );
    if (needsRequestHistory && row.cursor_seq > 0) {
      let reqCursor = "0";
      for (let p = 0; p < 50; p += 1) {
        const reqPage = await sdk.threads.events.list({
          threadId,
          afterSeq: reqCursor,
          order: "asc",
          limit: "100",
          types: ["client/turn/requested"],
        });
        if (reqPage.length === 0) break;
        for (const ev of reqPage) {
          if (ev.type === "client/turn/requested") {
            requestsById.set(ev.data.requestId, ev);
          }
        }
        if (reqPage.length < 100) break;
        const nextCursor = String(reqPage[reqPage.length - 1]!.seq);
        if (nextCursor === reqCursor) break;
        reqCursor = nextCursor;
      }
    }

    const resolveUserRootRequest = (
      requestId: string,
    ): Extract<ThreadEventRow, { type: "client/turn/requested" }> | null => {
      const visited = new Set<string>();
      let currentId: string | undefined = requestId;
      while (currentId) {
        if (visited.has(currentId)) return null;
        visited.add(currentId);
        const req = requestsById.get(currentId);
        if (!req) return null;
        if (!req.data.retryOfRequestId) {
          const isPlainMessage =
            !isHiddenInput(req.data.input) &&
            (!req.data.systemMessageKind || req.data.systemMessageKind === "unlabeled") &&
            req.seq > row!.activation_since_seq;
          const isHumanRoot = req.data.initiator === "user" && !req.data.senderThreadId;
          // An allowed thread may only start the cycle: during the interview just its own starting
          // request (a retry of it) counts, and the answers still come from a human.
          const isAllowedThreadRoot =
            req.data.initiator === "agent" &&
            Boolean(req.data.senderThreadId && deps.mayStartHandoff?.(req.data.senderThreadId)) &&
            (row!.state !== "grilling" ||
              getActiveIntake(row!)?.rootRequestId === req.data.requestId);
          return isPlainMessage && (isHumanRoot || isAllowedThreadRoot) ? req : null;
        }
        currentId = req.data.retryOfRequestId;
      }
      return null;
    };

    const resolveGrillingContinuationRequest = (
      requestId: string,
    ): Extract<ThreadEventRow, { type: "client/turn/requested" }> | null => {
      const visited = new Set<string>();
      let currentId: string | undefined = requestId;
      while (currentId) {
        if (visited.has(currentId)) return null;
        visited.add(currentId);
        const req = requestsById.get(currentId);
        if (!req) return null;
        if (!req.data.retryOfRequestId) {
          const isContinuation =
            !req.data.senderThreadId &&
            req.seq > row!.activation_since_seq &&
            Boolean(
              req.data.systemMessageKind &&
                GRILLING_CONTINUATION_SYSTEM_KINDS.has(req.data.systemMessageKind),
            );
          return isContinuation ? req : null;
        }
        currentId = req.data.retryOfRequestId;
      }
      return null;
    };

    /** After a thread's message has created a task: at most once, only the pass whose own intake became the task sends it. */
    const noticeStartingThread = (
      intakeId: string,
      rootReq: Extract<ThreadEventRow, { type: "client/turn/requested" }>,
      accepted: Extract<ThreadEventRow, { type: "turn/input/accepted" }>,
    ): void => {
      if (rootReq.data.initiator !== "agent" || accepted.scope.kind !== "turn") return;
      const target = requestsById.get(accepted.data.clientRequestId)?.data.target?.kind;
      if (target !== "new-turn" && target !== "thread-start") return;
      const intake = getActiveIntake(row!);
      if (!intake?.taskId || intake.id !== intakeId) return;
      void sendStartNotice(sdk, { threadId, turnId: accepted.scope.turnId, taskId: intake.taskId }, () => {
        const latest = getBridgeStateRow(sqlite, threadId);
        return latest?.state === "active" && latest.stop_requested !== 1 && latest.active_intake_id === intakeId;
      });
    };

    const grillingTurns = new Set<string>(parseTurnIdList(row.grilling_turn_ids_json));
    let turnHasQuestion = row.grilling_turn_has_question === 1;
    let turnHadInvalidBrief = row.grilling_stall_kind === "invalid_brief_json";
    const openQuestionInteractionIds = new Set<string>();
    const acceptedRequestIds = new Set<string>();
    for (const ev of events) {
      if (ev.type === "turn/input/accepted" && ev.seq <= processedSeq) {
        acceptedRequestIds.add(ev.data.clientRequestId);
      }
    }

    for (const ev of events) {
      if (ev.seq <= processedSeq) continue;
      processedSeq = ev.seq;

      if (ev.type === "turn/input/accepted") {
        acceptedRequestIds.add(ev.data.clientRequestId);
        const rootReq = resolveUserRootRequest(ev.data.clientRequestId);
        if (!rootReq) {
          if (
            row.state === "grilling" &&
            ev.scope.kind === "turn" &&
            resolveGrillingContinuationRequest(ev.data.clientRequestId)
          ) {
            grillingTurns.add(ev.scope.turnId);
            openQuestionInteractionIds.clear();
            turnHasQuestion = false;
            turnHadInvalidBrief = false;
            updateBridgeState(threadId, {
              cursorSeq: ev.seq,
              grillingRequestId: ev.data.clientRequestId,
              grillingTurnIds: [...grillingTurns],
              grillingTurnHasQuestion: false,
              grillingStallKind: null,
              errorText: null,
            });
            deps.invalidateThread?.(threadId);
            row = getBridgeStateRow(sqlite, threadId)!;
            continue;
          }
          updateBridgeState(threadId, { cursorSeq: ev.seq });
          row = getBridgeStateRow(sqlite, threadId)!;
          continue;
        }

        const rootRequestId = rootReq.data.requestId;
        const existingIntake = getThreadIntakeByParentAndRoot(
          sqlite,
          threadId,
          row.activation,
          rootRequestId,
        );

        if (existingIntake?.taskId || existingIntake?.state === "invalid_explicit") {
          updateBridgeState(threadId, { cursorSeq: ev.seq });
          row = getBridgeStateRow(sqlite, threadId)!;
          continue;
        }

        if (row.state === "grilling") {
          if (ev.scope.kind === "turn") {
            grillingTurns.add(ev.scope.turnId);
            openQuestionInteractionIds.clear();
            turnHasQuestion = false;
            turnHadInvalidBrief = false;
            updateBridgeState(threadId, {
              cursorSeq: ev.seq,
              grillingRequestId: ev.data.clientRequestId,
              grillingTurnIds: [...grillingTurns],
              grillingTurnHasQuestion: false,
              grillingStallKind: null,
              errorText: null,
            });
            deps.invalidateThread?.(threadId);
            row = getBridgeStateRow(sqlite, threadId)!;
          }
          continue;
        }

        if (row.state !== "armed" && row.state !== "error") {
          updateBridgeState(threadId, { cursorSeq: ev.seq });
          row = getBridgeStateRow(sqlite, threadId)!;
          continue;
        }

        if (row.require_mention === 1 && !hasAifPluginMention(rootReq.data.input)) {
          updateBridgeState(threadId, { cursorSeq: ev.seq });
          row = getBridgeStateRow(sqlite, threadId)!;
          continue;
        }

        const { text: rawText, attachments } = extractVisibleTextAndAttachments(
          rootReq.data.input,
        );
        const visibleText = stripThreadMessageHeader(rawText, rootReq.data.senderThreadId);
        const classification = classifyPlanReference(visibleText);

        writeHandoffLog("debug", LOG_PREFIX, "Classified owner intake request", {
          threadId,
          senderThreadId: rootReq.data.senderThreadId ?? null,
          rootRequestId,
          acceptedRequestId: ev.data.clientRequestId,
          classification: classification.kind,
          explore: row.explore === 1,
        });

        if (classification.kind === "invalid_explicit") {
          recordIntakeError({
            threadId,
            activation: row.activation,
            rootRequestId,
            route: "invalid_explicit",
            seq: ev.seq,
            reason: classification.reason,
          });
          row = getBridgeStateRow(sqlite, threadId)!;
          continue;
        }

        if (classification.kind === "adopt") {
          try {
            if (!getActiveIntake(row)?.taskId) {
              row = await syncPreTaskEnvironmentFromLiveThread(row);
            }
            ensureProjectBinding({
              bbProjectId: row.bb_project_id,
              bbEnvironmentId: row.bb_environment_id,
              hostId: row.host_id,
              rootPath: row.root_path,
              projectName: row.project_name || undefined,
            });
            const absPlanPath = hostResolve(row.root_path, classification.ref);
            const relPlanPath = hostRelative(row.root_path, absPlanPath);
            const escapedProject =
              !relPlanPath ||
              relPlanPath === "." ||
              relPlanPath === ".." ||
              relPlanPath.startsWith("../") ||
              relPlanPath.startsWith("..\\") ||
              hostIsAbsolute(relPlanPath);

            if (escapedProject) {
              recordIntakeError({
                threadId,
                activation: row.activation,
                rootRequestId,
                route: "adopt",
                seq: ev.seq,
                reason: `Путь к плану «${classification.ref}» выходит за пределы каталога проекта.`,
              });
              row = getBridgeStateRow(sqlite, threadId)!;
              continue;
            }

            // Otherwise a plan behind a link that is not allowed looks like a missing file.
            const configRefusal = await getProjectConfigRefusal(row.root_path);
            if (configRefusal) throw new Error(configRefusal);

            let planContent: string;
            try {
              planContent = await hostReadFileSync(absPlanPath, "utf8");
            } catch (readErr) {
              const code = (readErr as NodeJS.ErrnoException | null)?.code;
              const reason =
                code === "ENOENT"
                  ? `Файл плана не найден: «${relPlanPath}».`
                  : `Не удалось прочитать файл плана «${relPlanPath}»: ${readErr instanceof Error ? readErr.message : String(readErr)}`;
              recordIntakeError({
                threadId,
                activation: row.activation,
                rootRequestId,
                route: "adopt",
                seq: ev.seq,
                reason,
              });
              row = getBridgeStateRow(sqlite, threadId)!;
              continue;
            }

            if (!planContent.trim()) {
              recordIntakeError({
                threadId,
                activation: row.activation,
                rootRequestId,
                route: "adopt",
                seq: ev.seq,
                reason: `Файл плана «${relPlanPath}» пуст.`,
              });
              row = getBridgeStateRow(sqlite, threadId)!;
              continue;
            }

            const cfg = await getProjectConfig(row.root_path);
            const normalizedRel = relPlanPath.replaceAll("\\", "/");
            const isFix =
              normalizedRel === cfg.paths.fix_plan || normalizedRel === "FIX_PLAN.md";
            const intakeId = `intake_${randomUUID()}`;
            await createAndTransitionTask({
              row,
              intakeId,
              rootRequestId,
              route: "adopt",
              title: deriveTaskTitle(visibleText, normalizedRel),
              description: visibleText || `Adopted existing plan: ${normalizedRel}`,
              attachments,
              planPath: normalizedRel,
              isFix,
              planContent,
              seq: ev.seq,
            });
            row = getBridgeStateRow(sqlite, threadId)!;
            noticeStartingThread(intakeId, rootReq, ev);
            break;
          } catch (adoptErr) {
            recordIntakeError({
              threadId,
              activation: row.activation,
              rootRequestId,
              route: "adopt",
              seq: ev.seq,
              reason:
                adoptErr instanceof Error ? adoptErr.message : String(adoptErr),
            });
            row = getBridgeStateRow(sqlite, threadId)!;
            continue;
          }
        }

        // Ordinary request: explore === false -> direct task + start_ai -> planning
        if (row.explore === 0) {
          if (!getActiveIntake(row)?.taskId) {
            row = await syncPreTaskEnvironmentFromLiveThread(row);
          }
          const intakeId = `intake_${randomUUID()}`;
          await createAndTransitionTask({
            row,
            intakeId,
            rootRequestId,
            route: "direct",
            title: deriveTaskTitle(visibleText),
            description: visibleText,
            attachments,
            seq: ev.seq,
          });
          row = getBridgeStateRow(sqlite, threadId)!;
          noticeStartingThread(intakeId, rootReq, ev);
          break;
        }

        // Ordinary request with explore === true -> stay in pre-task `grilling`
        const intakeId = `intake_${randomUUID()}`;
        const turnId = ev.scope.kind === "turn" ? ev.scope.turnId : null;
        if (turnId) grillingTurns.add(turnId);
        turnHasQuestion = false;
        turnHadInvalidBrief = false;

        upsertThreadIntake(sqlite, {
          id: intakeId,
          parentThreadId: threadId,
          activation: row.activation,
          rootRequestId,
          taskId: null,
          route: "grilling",
          state: "grilling",
          cursorSeq: ev.seq,
          briefJson: null,
          errorText: null,
          now: new Date(nowFn()).toISOString(),
        });

        updateBridgeState(threadId, {
          state: "grilling",
          cursorSeq: ev.seq,
          activeIntakeId: intakeId,
          grillingRequestId: rootRequestId,
          grillingTurnIds: [...grillingTurns],
          grillingTurnHasQuestion: false,
          grillingStallKind: null,
          rootRequestText: visibleText,
          rootAttachmentsJson: JSON.stringify(attachments),
          errorText: null,
        });
        row = getBridgeStateRow(sqlite, threadId)!;
        deps.invalidateThread?.(threadId);
        continue;
      }

      // Events during active pre-task `grilling`
      if (row.state === "grilling") {
        const intake = getActiveIntake(row);
        if (!intake || intake.taskId || !intake.rootRequestId) {
          updateBridgeState(threadId, { cursorSeq: ev.seq });
          row = getBridgeStateRow(sqlite, threadId)!;
          continue;
        }

        const isGrillingScoped =
          (ev.scope.kind === "turn" && grillingTurns.has(ev.scope.turnId)) ||
          ev.type === "system/userQuestion/lifecycle" ||
          ev.type === "system/interaction/lifecycle";

        if (!isGrillingScoped) {
          updateBridgeState(threadId, { cursorSeq: ev.seq });
          row = getBridgeStateRow(sqlite, threadId)!;
          continue;
        }

        if (
          ev.type === "item/completed" &&
          ev.data.item.type === "agentMessage" &&
          !ev.data.item.parentToolCallId
        ) {
          const msgText = ev.data.item.text;
          const briefResult = extractHandoffBrief(msgText);
          if (briefResult.kind === "valid") {
            let rootAttachments: unknown[] = [];
            if (row.root_attachments_json) {
              try {
                const parsed = JSON.parse(row.root_attachments_json);
                if (Array.isArray(parsed)) rootAttachments = parsed;
              } catch {
                rootAttachments = [];
              }
            }
            const originalReq = row.root_request_text ?? briefResult.brief.goal;
            const description = `${originalReq}\n\nExplore Brief:\n${JSON.stringify(briefResult.brief, null, 2)}`;
            if (!getActiveIntake(row)?.taskId) {
              row = await syncPreTaskEnvironmentFromLiveThread(row);
            }
            await createAndTransitionTask({
              row,
              intakeId: intake.id,
              rootRequestId: intake.rootRequestId,
              route: "grilling",
              title: deriveTaskTitle(briefResult.brief.goal, deriveTaskTitle(originalReq)),
              description,
              attachments: rootAttachments,
              brief: briefResult.brief,
              seq: ev.seq,
            });
            row = getBridgeStateRow(sqlite, threadId)!;
            break;
          }
          if (briefResult.kind === "invalid") {
            turnHadInvalidBrief = true;
            updateBridgeState(threadId, {
              cursorSeq: ev.seq,
              grillingStallKind: "invalid_brief_json",
              errorText: briefResult.reason,
            });
            row = getBridgeStateRow(sqlite, threadId)!;
            deps.invalidateThread?.(threadId);
            continue;
          }
          if (grillingContainsQuestion(msgText)) {
            turnHasQuestion = true;
            updateBridgeState(threadId, {
              cursorSeq: ev.seq,
              grillingTurnHasQuestion: true,
              grillingStallKind: null,
              errorText: null,
            });
            row = getBridgeStateRow(sqlite, threadId)!;
            deps.invalidateThread?.(threadId);
            continue;
          }
        } else if (
          ev.type === "system/userQuestion/lifecycle" ||
          ev.type === "system/interaction/lifecycle"
        ) {
          const payload =
            ev.type === "system/userQuestion/lifecycle" ? ev.data : ev.data.interaction;
          const origin =
            "origin" in payload && payload.origin && typeof payload.origin === "object"
              ? (payload.origin as { kind?: unknown; pluginId?: unknown; rendererId?: unknown })
              : null;
          const isQuestionInteraction =
            payload.payload.kind === "user_question" ||
            (origin?.kind === "plugin" &&
              (origin.pluginId === "ask-user-question" || origin.rendererId === "ask-user-question"));
          if (isQuestionInteraction) {
            const interactionId =
              "id" in payload && typeof payload.id === "string" && payload.id.trim().length > 0
                ? payload.id
                : "default";
            if (payload.status === "pending" || payload.status === "resolving") {
              openQuestionInteractionIds.add(interactionId);
              turnHasQuestion = true;
              updateBridgeState(threadId, {
                cursorSeq: ev.seq,
                grillingTurnHasQuestion: true,
                grillingStallKind: null,
                errorText: null,
              });
              row = getBridgeStateRow(sqlite, threadId)!;
              deps.invalidateThread?.(threadId);
              continue;
            }
            if (typeof payload.status === "string") {
              openQuestionInteractionIds.delete(interactionId);
              const stillOpen = openQuestionInteractionIds.size > 0;
              turnHasQuestion = stillOpen;
              writeHandoffLog(
                "debug",
                LOG_PREFIX,
                "[FIX] Question interaction settled during pre-task explore",
                {
                  threadId,
                  interactionId,
                  status: payload.status,
                  stillOpen,
                  seq: ev.seq,
                },
              );
              const nonAnswerTerminalStatuses = new Set([
                "cancelled",
                "dismissed",
                "rejected",
                "expired",
              ]);
              if (
                !stillOpen &&
                !turnHadInvalidBrief &&
                nonAnswerTerminalStatuses.has(payload.status)
              ) {
                const hasUnacceptedFollowUpInBatch = events.some(
                  (later) =>
                    later.type === "client/turn/requested" &&
                    !acceptedRequestIds.has(later.data.requestId) &&
                    (resolveUserRootRequest(later.data.requestId) !== null ||
                      resolveGrillingContinuationRequest(later.data.requestId) !== null),
                );
                let hasActiveGrillingTurn = false;
                if (!hasUnacceptedFollowUpInBatch && grillingTurns.size > 0) {
                  const historyEvents = await getParentThreadTurnEvents(
                    threadId,
                    row.activation_since_seq,
                  ).catch(() => events);
                  const endedTurns = new Set<string>();
                  let latestAcceptedTurn: string | null = null;
                  for (const h of historyEvents) {
                    if (h.seq > ev.seq) break;
                    if (h.type === "turn/input/accepted" && h.scope.kind === "turn") {
                      latestAcceptedTurn = h.scope.turnId;
                    } else if (h.type === "turn/started" && h.scope.kind === "turn") {
                      latestAcceptedTurn = h.scope.turnId;
                    } else if (h.type === "turn/completed" && h.scope.kind === "turn") {
                      endedTurns.add(h.scope.turnId);
                    } else if (h.type === "system/thread/interrupted" && latestAcceptedTurn) {
                      endedTurns.add(latestAcceptedTurn);
                    }
                  }
                  hasActiveGrillingTurn = [...grillingTurns].some((tid) => !endedTurns.has(tid));
                }
                if (!hasUnacceptedFollowUpInBatch && !hasActiveGrillingTurn) {
                  const [liveThread, queued] = await Promise.all([
                    sdk.threads.get({ threadId }).catch(() => null),
                    sdk.threads.queuedMessages.list({ threadId }).catch(() => []),
                  ]);
                  const threadSettled = liveThread ? isThreadSettledStatus(liveThread) : false;
                  const hasLiveQueuedFollowUp = queued.some(
                    (q) => isLiveQueuedRow(q) && q.payload.kind !== "retry",
                  );
                  if (threadSettled && !hasLiveQueuedFollowUp) {
                    updateBridgeState(threadId, {
                      cursorSeq: ev.seq,
                      grillingTurnHasQuestion: false,
                      grillingStallKind: "missing_brief_or_question",
                      errorText:
                        "Интервью завершилось без вопроса владельцу и без итогового блока handoff-brief.",
                    });
                    row = getBridgeStateRow(sqlite, threadId)!;
                    deps.invalidateThread?.(threadId);
                    continue;
                  }
                }
              }
              updateBridgeState(threadId, {
                cursorSeq: ev.seq,
                grillingTurnHasQuestion: stillOpen,
                ...(turnHadInvalidBrief ? {} : { grillingStallKind: null, errorText: null }),
              });
              row = getBridgeStateRow(sqlite, threadId)!;
              deps.invalidateThread?.(threadId);
              continue;
            }
          }
        } else if (ev.type === "turn/completed") {
          if (ev.data.status === "completed") {
            if (!turnHasQuestion && !turnHadInvalidBrief) {
              const hasUnacceptedFollowUpInBatch = events.some(
                (later) =>
                  later.type === "client/turn/requested" &&
                  !acceptedRequestIds.has(later.data.requestId) &&
                  (resolveUserRootRequest(later.data.requestId) !== null ||
                    resolveGrillingContinuationRequest(later.data.requestId) !== null),
              );
              let hasLiveQueuedFollowUp = false;
              if (!hasUnacceptedFollowUpInBatch) {
                const queued = await sdk.threads.queuedMessages
                  .list({ threadId })
                  .catch(() => []);
                hasLiveQueuedFollowUp = queued.some(
                  (q) => isLiveQueuedRow(q) && q.payload.kind !== "retry",
                );
              }
              if (!hasUnacceptedFollowUpInBatch && !hasLiveQueuedFollowUp) {
                updateBridgeState(threadId, {
                  cursorSeq: ev.seq,
                  grillingTurnHasQuestion: false,
                  grillingStallKind: "missing_brief_or_question",
                  errorText:
                    "Интервью завершилось без вопроса владельцу и без итогового блока handoff-brief.",
                });
                row = getBridgeStateRow(sqlite, threadId)!;
                deps.invalidateThread?.(threadId);
                continue;
              }
            }
          } else {
            // Check if a retry is already queued before flagging error
            const queued = await sdk.threads.queuedMessages
              .list({ threadId })
              .catch(() => []);
            const hasRetry = queued.some(
              (q) =>
                isLiveQueuedRow(q) &&
                q.payload.kind === "retry" &&
                row!.grilling_request_id != null &&
                q.payload.retryOfTurnRequestId === row!.grilling_request_id,
            );
            if (!hasRetry) {
              updateBridgeState(threadId, {
                cursorSeq: ev.seq,
                errorText: ev.data.error?.message ?? "Ход интервью завершился с ошибкой.",
              });
              row = getBridgeStateRow(sqlite, threadId)!;
              deps.invalidateThread?.(threadId);
              continue;
            }
          }
        }
      }

      updateBridgeState(threadId, { cursorSeq: ev.seq });
      row = getBridgeStateRow(sqlite, threadId)!;
    }

    return view(threadId);
  };

  const refresh = async (threadId: string): Promise<HandoffThreadBridgeView> => {
    return ensureIntake(threadId);
  };

  const instructions = (
    threadId: string,
    providerCapabilities?: BridgeProviderCapabilities,
  ): string => {
    const row = getBridgeStateRow(sqlite, threadId);
    if (!row || row.state === "off" || row.state === "idle") {
      return "";
    }

    const intake = getActiveIntake(row);
    const inPreTaskExplore =
      row.explore === 1 &&
      !intake?.taskId &&
      (row.state === "armed" || row.state === "grilling" || row.state === "error");

    if (inPreTaskExplore) {
      const providerId = providerCapabilities?.providerId ?? row.provider_id;
      const prefix = providerId === "codex" ? "$" : "/";
      const grill = row.grilling === 1;
      const command = grill ? `${prefix}aif-explore --grilling` : `${prefix}aif-explore`;
      const embeddedGrilling =
        grill && providerCapabilities?.nativeGrilling === false
          ? `\n\nПрименяй это дополнение перед базовыми инструкциями aif-explore:\n${grillingText}`
          : "";

      const base = `Вызови ${command} ${INTERVIEW_INSTRUCTIONS_PREFIX}${BRIEF_INSTRUCTIONS}${embeddedGrilling}`;
      if (providerCapabilities?.supportsNativeUserQuestion === false) {
        return `${base}\n${NON_NATIVE_QUESTION_HINT}`;
      }
      return base;
    }

    return "Координатор ведёт задачу в фоне. Ответ владельца передаётся при необходимости; не начинай своё планирование или реализацию.";
  };

  const syncEnvironmentId = (
    threadId: string,
    environmentId: string,
    options?: { rootPath?: string | null; hostId?: string | null },
  ): boolean => {
    const trimmed = environmentId.trim();
    if (!trimmed || isSyntheticEnvironmentId(trimmed)) return false;
    const row = getBridgeStateRow(sqlite, threadId);
    if (!row) return false;
    const nextRootPath = options?.rootPath?.trim() || row.root_path;
    const nextHostId = options?.hostId?.trim() || row.host_id;
    const activeIntakeForSync = getActiveIntake(row);
    const hasLiveTaskBinding =
      Boolean(activeIntakeForSync?.taskId) &&
      ["active", "grilling", "stopping"].includes(row.state);
    if (hasLiveTaskBinding) {
      const providedCheckout = Boolean(options?.hostId?.trim() && options?.rootPath?.trim());
      if (
        (!providedCheckout && !isSyntheticEnvironmentId(row.bb_environment_id)) ||
        !sameCheckout(nextHostId, nextRootPath, row.host_id, row.root_path)
      ) {
        writeHandoffLog("warn", LOG_PREFIX, "Refused unverified or cross-checkout environment sync for active Handoff task", {
          threadId,
          previousEnvironmentId: row.bb_environment_id,
          attemptedEnvironmentId: trimmed,
          previousRootPath: row.root_path,
          attemptedRootPath: nextRootPath,
          providedCheckout,
        });
        return false;
      }
    }
    const changed =
      row.bb_environment_id !== trimmed ||
      nextRootPath !== row.root_path ||
      nextHostId !== row.host_id;
    if (!changed) return false;
    const prevEnvId = row.bb_environment_id;
    const prevRootPath = row.root_path;
    const nowIso = new Date(nowFn()).toISOString();

    let nextProjectId = row.project_id;
    if (nextRootPath !== prevRootPath || nextHostId !== row.host_id) {
      try {
        const rebound = ensureProjectBinding({
          bbProjectId: row.bb_project_id,
          bbEnvironmentId: trimmed,
          hostId: nextHostId,
          rootPath: nextRootPath,
          projectName: row.project_name || undefined,
        });
        nextProjectId = rebound.projectId;
      } catch {
        // Keep existing project binding if root_key is owned by another host.
      }
    }

    updateBridgeState(threadId, {
      projectId: nextProjectId,
      bbEnvironmentId: trimmed,
      hostId: nextHostId,
      rootPath: nextRootPath,
    });
    sqlite
      .prepare(
        "UPDATE aifh_thread_drafts SET environment_id = ?, host_id = ?, root_path = ?, updated_at = ? WHERE thread_id = ?",
      )
      .run(trimmed, nextHostId, nextRootPath, nowIso, threadId);

    const binding = getProjectBinding(nextProjectId);
    if (
      binding &&
      (isSyntheticEnvironmentId(binding.bbEnvironmentId) || binding.bbEnvironmentId === prevEnvId)
    ) {
      bindProject({
        projectId: binding.projectId,
        hostId: binding.hostId,
        rootPath: binding.rootPath,
        pathFlavor: binding.pathFlavor,
        bbProjectId: binding.bbProjectId ?? row.bb_project_id,
        bbEnvironmentId: trimmed,
      });
    }

    writeHandoffLog("info", LOG_PREFIX, "Healed BB environmentId on thread bridge", {
      threadId,
      previousEnvironmentId: prevEnvId,
      environmentId: trimmed,
      previousRootPath: prevRootPath,
      rootPath: nextRootPath,
    });
    deps.invalidateThread?.(threadId);
    return true;
  };

  const resolveTaskThreadContext = (taskId: string): TaskThreadContext | null => {
    const task = findTaskById(taskId);
    const binding = task ? getProjectBinding(task.projectId) : null;
    const intakeRow = sqlite
      .prepare(
        `
        SELECT parent_thread_id FROM aifh_thread_intake
        WHERE task_id = ?
        ORDER BY updated_at DESC LIMIT 1
        `,
      )
      .get(taskId) as { parent_thread_id: string } | undefined;

    if (intakeRow) {
      const bridge = getBridgeStateRow(sqlite, intakeRow.parent_thread_id);
      if (bridge) {
        const checkoutMatchesBinding =
          !binding ||
          sameCheckout(bridge.host_id, bridge.root_path, binding.hostId, binding.rootPath);
        if (checkoutMatchesBinding) {
          return {
            projectId: bridge.bb_project_id,
            parentThreadId: bridge.parent_thread_id,
            environmentId: bridge.bb_environment_id,
            hostId: bridge.host_id,
            rootPath: bridge.root_path,
            useSubagents: false,
          };
        }
        if (binding?.bbProjectId && binding.bbEnvironmentId) {
          return {
            projectId: binding.bbProjectId,
            parentThreadId: bridge.parent_thread_id,
            environmentId: binding.bbEnvironmentId,
            hostId: binding.hostId,
            rootPath: binding.rootPath,
            useSubagents: false,
          };
        }
        return null;
      }
    }

    if (!task) return null;
    if (!binding || !binding.bbProjectId || !binding.bbEnvironmentId) return null;
    const parentRow = sqlite
      .prepare(
        `
        SELECT parent_thread_id FROM aifh_thread_bridge_state
        WHERE project_id = ?
        ORDER BY updated_at DESC LIMIT 1
        `,
      )
      .get(task.projectId) as { parent_thread_id: string } | undefined;
    if (!parentRow) return null;

    return {
      projectId: binding.bbProjectId,
      parentThreadId: parentRow.parent_thread_id,
      environmentId: binding.bbEnvironmentId,
      hostId: binding.hostId,
      rootPath: binding.rootPath,
      useSubagents: false,
    };
  };

  const getParentThreadId = (taskId: string): string | null => {
    return resolveTaskThreadContext(taskId)?.parentThreadId ?? null;
  };

  const listActiveParentThreadIds = (): string[] => {
    const rows = sqlite
      .prepare(
        `
        SELECT parent_thread_id FROM aifh_thread_bridge_state
        WHERE state IN ('armed', 'grilling', 'active', 'stopping')
        ORDER BY updated_at ASC
        `,
      )
      .all() as Array<{ parent_thread_id: string }>;
    return rows.map((r) => r.parent_thread_id);
  };

  return {
    enable,
    launchFromPlan,
    startDraft,
    cancelDraft,
    getDraft,
    setResearch,
    refresh,
    ensureIntake,
    stop,
    finalizeStopForThread,
    finalizeStopForTask,
    instructions,
    view,
    syncEnvironmentId,
    resolveTaskThreadContext,
    getParentThreadId,
    findResumableTask,
    listActiveParentThreadIds,
    getBridgeGeneration,
  };
}
