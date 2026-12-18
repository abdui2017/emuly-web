/** One budget per caller. A shared phone connection can outlive that caller. */
export type UiRead = {
  start: number;
  deadline: number;
  signal: AbortSignal;
  connecting?: number;
  connected?: number;
};

export function uiRead(signal: AbortSignal, ms = 15_000): UiRead {
  const start = Date.now();
  return { start, deadline: start + ms, signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) };
}

export async function waitUi<T>(read: UiRead, work: Promise<T>): Promise<T> {
  const { signal } = read;
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([aborted, work]); }
  finally { signal.removeEventListener("abort", cancel); }
}

export function uiTimings(read: UiRead, raw?: unknown) {
  const now = Date.now();
  const times: Record<string, number> = { total_ms: now - read.start };
  if (read.connecting !== undefined) times.connection_ms = (read.connected ?? now) - read.connecting;
  if (raw && typeof raw === "object") {
    const { runner_ms, queue_ms } = raw as Record<string, unknown>;
    if (typeof runner_ms === "number" && Number.isSafeInteger(runner_ms) && runner_ms >= 0 &&
        typeof queue_ms === "number" && Number.isSafeInteger(queue_ms) && queue_ms >= 0 && queue_ms <= runner_ms) {
      times.runner_ms = runner_ms;
      times.queue_ms = queue_ms;
      times.extraction_ms = runner_ms - queue_ms;
    }
  }
  return times;
}

export function uiAdvice(id: string, reason: string, owner?: unknown) {
  const screenshot = `/v1/phones/${encodeURIComponent(id)}/screenshot`;
  const fallback = `Discard previous tap targets. Use GET ${screenshot} for a fresh image.`;
  const helper = reason === "busy" && owner === "agent-device";
  const action = helper
    ? "Use agent-device snapshot -i in your own session, or run agent-device close there and request /ui again."
    : reason === "busy" || reason === "adb_dump"
      ? "Wait until the other Android reader finishes before requesting /ui again."
      : "Wait 1 s and retry /ui once.";
  return { ...(helper ? { owner: "agent-device" } : {}), fix: { method: "GET", path: screenshot },
    ...(reason === "busy" || reason === "adb_dump" ? { max_retries: 0 } : { retry_after: 1, max_retries: 1 }),
    next_action: `${action} ${fallback}` };
}
