import type { PluginBbSdk } from "@get-bb/plugin-sdk";

type ThreadResponse = Awaited<ReturnType<PluginBbSdk["threads"]["get"]>>;
type ThreadQueuedMessage = Awaited<ReturnType<PluginBbSdk["threads"]["queuedMessages"]["list"]>>[number];

/** How long a stage stays open while its thread is quiet. Offloading a context normally takes one to three minutes. */
export const STAGE_HOLD_LIMIT_MS = 15 * 60_000;
export const STAGE_HOLD_CODE = "bb_stage_not_finished";

/** Why a stage is still open although a turn of its thread has ended. */
export type StageHoldReason = "offload" | "queue" | "unreadable";

const OFFLOAD_LINE = /^[*`]*РАЗГРУЗКА(?:, жду)?:[*`]*[ \t]*[*`]*\/[\p{L}\p{N}_./-]+[*`]*$/u;

/**
 * The agent ended its turn to have its context cleared and goes on in the next turn: the last non-empty line,
 * outside a code block, is `РАЗГРУЗКА: <absolute path>`. The rules match the script that clears the context.
 */
export function endsWithOffload(text: string | null | undefined): boolean {
  let last = "";
  let fenced = false;
  for (const line of (text ?? "").split(/\r?\n/)) {
    if (line.startsWith("```")) {
      fenced = !fenced;
      last = "";
    } else if (line.trim()) {
      last = fenced ? "" : line;
    }
  }
  return OFFLOAD_LINE.test(last.trimEnd());
}

/** The thread runs a turn or a background agent right now. */
export function isThreadWorking(thread: ThreadResponse): boolean {
  const live = (status: string) => status === "active" || status === "starting" || status === "stopping";
  return live(thread.status) || live(thread.runtime.displayStatus) || (thread.activeBackgroundAgentCount ?? 0) > 0;
}

/** Messages that are due now. An alarm set for later is not work in progress. */
export function hasReadyQueue(rows: readonly ThreadQueuedMessage[], nowMs: number): boolean {
  return rows.some(
    (row) =>
      row.state !== "failed_exhausted" &&
      row.waitingOn?.kind !== "superseded" &&
      (row.sendAt == null || row.sendAt <= nowMs),
  );
}

export function stageHoldExpiredReason(reason: StageHoldReason, waitedMs: number): string {
  const minutes = Math.max(1, Math.round(waitedMs / 60_000));
  const what = {
    offload: `агент закончил ход строкой «РАЗГРУЗКА», а продолжения не было ${minutes} мин`,
    queue: `ход агента закончен, но сообщение из очереди его треда не ушло за ${minutes} мин`,
    unreadable: `ход агента закончен, но состояние его треда не удалось прочитать за ${minutes} мин`,
  }[reason];
  return `Этап не завершён: ${what}. Проверьте тред этапа и рабочую папку, затем повторите этап.`;
}
