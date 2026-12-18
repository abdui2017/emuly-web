// Push the links and proxy state to Emuly (events.mjs "links.state"), so the Links panel needs no
// 30 s poll. The summary holds only what the panel shows. It goes only when it changed, and only
// the newest one waits during a network loss (latest-queue.mjs).
// seq is kept on disk, so after a runner restart Emuly still drops older pushes.
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { createLatestQueue } from "./latest-queue.mjs";
import { linkOpen } from "./links-protocol.mjs";

export const LINKS_STATE_FILE = "/workspaces/.emuly/links-state.json";
export const LINKS_TICK_MS = 15_000;
/** After a send that failed for good, the same state goes again, but at most this often. */
export const LINKS_RESEND_MS = 5 * 60_000;

/** The panel's view of GET /links and GET /egress. `open` is linkOpen(), the rule the page also uses for an old runner. */
export function linksSummary(list, egress) {
  return {
    links: (list?.links ?? []).map(link => ({ port: link.port, route: link.route, open: linkOpen(link) })),
    egress: { mode: egress?.mode ?? "direct", port: egress?.port ?? null, lock: Boolean(egress?.lock),
      laptop_connected: typeof egress?.laptop_connected === "boolean" ? egress.laptop_connected : null,
      udp: egress?.udp === "blocked" ? "blocked" : "open" },
  };
}

export function createLinksNotifier({ read, send, file = LINKS_STATE_FILE, tickMs = LINKS_TICK_MS, resendMs = LINKS_RESEND_MS, log = () => {}, now = Date.now }) {
  let lastJson;
  // Set when the newest state did not reach Emuly. The tick then sends it again after resendMs.
  let failedAt;
  let seq;
  let checking;
  let again = false;
  // True while read() keeps failing, so a run of failures logs one line, not one each tick.
  let readFailing = false;
  const queue = createLatestQueue({
    send,
    // Only the newest state matters. Without a resend, an open tab could show it wrong until the next change.
    sent(_key, _view, ok, superseded) { if (!superseded) failedAt = ok ? undefined : now(); },
  });

  async function nextSeq() {
    if (seq === undefined) {
      try {
        const saved = JSON.parse(await readFile(file, "utf8")).seq;
        if (!Number.isSafeInteger(saved) || saved < 1) throw new Error("Invalid links sequence");
        seq = saved;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        seq = 0;
      }
    }
    const next = seq + 1;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.new`, JSON.stringify({ seq: next }), { mode: 0o600 });
    await rename(`${file}.new`, file);
    seq = next;
    return next;
  }

  async function checkOnce() {
    let summary;
    try { summary = await read(); } catch {
      // A fixed text: the error can hold host data.
      if (!readFailing) log("[links] could not read the links state");
      readFailing = true;
      return;
    }
    readFailing = false;
    const json = JSON.stringify(summary);
    const resend = failedAt !== undefined && now() - failedAt >= resendMs;
    if (json === lastJson && !resend) return;
    // A restart must never reuse a published seq. Leave lastJson alone on failure
    // so the next check retries the latest summary.
    const saved = await nextSeq().catch(() => { log("[links] could not save seq"); });
    if (saved === undefined) return;
    failedAt = undefined;
    lastJson = json;
    queue.push("links", { seq: saved, ...summary });
  }

  /** Reads the state again. Calls during a read join one more read, so the newest state wins. */
  function check() {
    if (checking) { again = true; return checking; }
    checking = (async () => {
      do { again = false; await checkOnce(); } while (again);
    })().finally(() => { checking = undefined; });
    return checking;
  }

  const tick = setInterval(() => { void check(); }, tickMs);
  tick.unref?.();

  return {
    check,
    stop() { clearInterval(tick); },
    /** Resolves when nothing is checked, pending or sending. */
    async idle() { while (checking) await checking; await queue.idle(); },
  };
}
