import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { writeHandoffLog } from "./log-sink.js";

const LOG_PREFIX = "handoff:start-notice";

export const START_NOTICE =
  "Это сообщение плагина Handoff, не человека. По последнему сообщению запущен цикл Handoff: план и код ведут его агенты, координатор ведёт задачу в фоне. Не начинай своё планирование или реализацию, начатое останови. Файлов не создавай. Если ты уже создал файл со своим планом, назови его путь и не удаляй его. Ответь одной строкой.";

type InputBlock = { type: string; visibility?: string };

/**
 * Input that is hidden from the owner as a whole. People and other threads always send something visible,
 * so this is the plugin's own note and never a request, an answer or the start of a task.
 */
export function isHiddenInput(blocks: readonly InputBlock[]): boolean {
  return blocks.length > 0 && blocks.every((block) => block.type === "text" && block.visibility === "agent-only");
}

export function isStartNotice(blocks: ReadonlyArray<InputBlock & { text?: string }>): boolean {
  return isHiddenInput(blocks) && blocks.some((block) => block.text === START_NOTICE);
}

/** Thread history without the plugin's own note: it is not a request, so it neither answers a question nor changes what a reply belongs to. */
export function withoutStartNotice<T extends { type: string; data?: unknown }>(rows: readonly T[]): T[] {
  return rows.filter((row) => {
    const input = row.type === "client/turn/requested" ? (row.data as { input?: InputBlock[] } | undefined)?.input : undefined;
    return !Array.isArray(input) || !isStartNotice(input);
  });
}

export interface StartNoticeSdk {
  threads: Pick<PluginBbSdk["threads"], "get"> &
    Partial<Pick<PluginBbSdk["threads"], "send">> & {
      events: Pick<PluginBbSdk["threads"]["events"], "list">;
      queuedMessages: Partial<Pick<PluginBbSdk["threads"]["queuedMessages"], "delete">>;
    };
}

/**
 * Tells a thread whose turn has just started a cycle to leave the work to that cycle. A live provider session
 * keeps the instructions it was opened with, and a message from another thread carries no @Handoff mention,
 * so without this the thread plans the same task next to the cycle.
 *
 * Joins that turn only and never waits in the queue. Never rejects: the cycle does not depend on the notice.
 */
export async function sendStartNotice(
  sdk: StartNoticeSdk,
  input: { threadId: string; turnId: string; taskId: string },
  isRunning: () => boolean,
): Promise<void> {
  const skip = (reason: string, error?: unknown) =>
    writeHandoffLog("warn", LOG_PREFIX, "Start notice not delivered", {
      ...input,
      reason,
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
    });
  try {
    if (!sdk.threads.send) return skip("send is unavailable");
    const thread = await sdk.threads.get({ threadId: input.threadId });
    // BB does not publish which providers accept a message inside a turn. Some ACP agents get it only after
    // the turn, which would start new work, so none of them is written to.
    if (thread.providerId.startsWith("acp-")) return skip("the provider may not accept a message inside a turn");
    const [latest] = await sdk.threads.events.list({
      threadId: input.threadId,
      types: ["turn/started", "turn/completed"],
      order: "desc",
      limit: "1",
    });
    if (thread.status !== "active" || latest?.type !== "turn/started" || latest.scope.kind !== "turn" || latest.scope.turnId !== input.turnId) {
      return skip("the starting turn is over");
    }
    if (!isRunning()) return skip("the cycle was stopped");
    // If the turn ends from here on, the plugin's own `message.dispatch` hook refuses the message.
    const sent = await sdk.threads.send({
      threadId: input.threadId,
      mode: "steer-if-supported",
      input: [{ type: "text", text: START_NOTICE, mentions: [], visibility: "agent-only" }],
    });
    if (sent.delivery === "queued") {
      await sdk.threads.queuedMessages.delete?.({ threadId: input.threadId, queuedMessageId: sent.queuedMessage.id });
      return skip("BB queued it instead of joining the turn");
    }
    writeHandoffLog("info", LOG_PREFIX, "Start notice delivered", input);
  } catch (error) {
    skip("BB refused it", error);
  }
}
