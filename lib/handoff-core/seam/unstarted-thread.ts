import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { readSdkErrorDetails } from "./child-archiver.js";
import { writeHandoffLog } from "./log-sink.js";

type ThreadResponse = Awaited<ReturnType<PluginBbSdk["threads"]["get"]>>;
type ThreadQueuedMessage = Awaited<ReturnType<PluginBbSdk["threads"]["queuedMessages"]["list"]>>[number];

interface UnstartedThreadSdk {
  threads: Pick<PluginBbSdk["threads"], "get"> & {
    archive?: PluginBbSdk["threads"]["archive"];
    queuedMessages: Pick<PluginBbSdk["threads"]["queuedMessages"], "list">;
  };
}

/** The thread has never started a turn: its first message still waits, or was taken out of the queue. */
function isUnstarted(thread: ThreadResponse): boolean {
  return thread.status === "pending" && thread.runtime.displayStatus === "pending";
}

function hasLiveRow(rows: readonly ThreadQueuedMessage[]): boolean {
  return rows.some((row) => row.state !== "failed_exhausted" && row.waitingOn?.kind !== "superseded");
}

/**
 * Makes sure that a thread which has never started will not start. `threads.stop` does nothing to such a thread, and
 * without a message it stays `pending` for ever. An empty queue is no proof: bb hides a message while it is sending it,
 * and the thread is still `pending` then. Archiving is the proof, because bb starts no archived thread, and it decides on
 * both in one transaction: afterwards the thread is either `pending` for good or already starting, to be stopped as usual.
 */
export async function closeUnstartedThread(input: {
  sdk: UnstartedThreadSdk;
  threadId: string;
  thread: ThreadResponse;
  queuedRows: readonly ThreadQueuedMessage[];
}): Promise<boolean> {
  const { sdk, threadId } = input;
  if (!isUnstarted(input.thread) || hasLiveRow(input.queuedRows)) return false;
  if (input.thread.archivedAt == null) {
    if (!sdk.threads.archive) return false;
    try {
      await sdk.threads.archive({ threadId });
    } catch (err) {
      // It may have gone through all the same: the thread is read again.
      const details = readSdkErrorDetails(err);
      writeHandoffLog("warn", "[handoff:runtime]", "Failed to archive a child thread that never started", {
        bbThreadId: threadId,
        httpStatus: details.httpStatus,
        error: details.message,
      });
    }
  }
  const [thread, queuedRows] = await Promise.all([
    sdk.threads.get({ threadId }),
    sdk.threads.queuedMessages.list({ threadId }),
  ]);
  const closed = isUnstarted(thread) && thread.archivedAt != null && !hasLiveRow(queuedRows);
  if (closed) {
    writeHandoffLog("info", "[handoff:runtime]", "Closed a child thread that never started", { bbThreadId: threadId });
  }
  return closed;
}
