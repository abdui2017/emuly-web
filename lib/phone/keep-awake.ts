import type { Client } from "@libsql/client";
import { AWAKE_RETRY_MS, awakeEveryMs } from "../shared/idle.ts";

/**
 * Keeps GitHub's own idle timer from stopping a phone that someone still uses.
 *
 * Why: GitHub stops a codespace after provider_idle_min (240 min for new phones) with no use it can see.
 * Taps, video and agent calls go through a forwarded port, and GitHub does not see them. So a person who
 * uses a phone for more than 4 hours without a break would lose it to GitHub, not to Emuly's idle stop.
 *
 * How: the scheduler on the VM calls this once a minute (lib/phone/scheduler-parts.ts). A phone that is
 * still in use (inside its own idle_timeout_min, or kept) gets one keepAlive when GitHub's timer is
 * AWAKE_MARGIN_MIN from its end. That is one call each 210 min for a new phone.
 *
 * Only the VM scheduler runs this, never /api/cron: the last ping times live in memory, and a
 * stateless run would ping every in-use phone each minute.
 *
 * Proof (2 Dec 2026, 5 min codespaces): an ssh echo every 2 min did not stop GitHub's timer.
 * The gRPC keepAlive (codespaceKeepAlive) did, and the codespace stopped 5 min after the pings ended.
 */
export function createKeepAwake({ database, ping, clock = Date.now, log = console.log }: {
  database: Client;
  /** Sends one keepAlive with the owner's token. Rejects on failure. */
  ping: (phone: AwakePhone) => Promise<unknown>;
  clock?: () => number;
  log?: (line: string) => void;
}) {
  /** Key: phone id + codespace. Value: the time GitHub's timer last restarted because of us. */
  const lastPing = new Map<string, number>();
  /** Phones whose last ping failed: no new try before this time. */
  const retryAt = new Map<string, number>();

  return async function keepPhonesAwake() {
    const rows = (await database.execute(`SELECT p.user_id, p.id, p.codespace_name, p.idle_timeout_min, p.provider_idle_min,
        p.last_started_at, COALESCE(p.last_activity_at, p.android_started_at, p.last_started_at) AS since,
        EXISTS (SELECT 1 FROM phone_keeps k WHERE k.phone_id = p.id) AS kept
      FROM phones p JOIN users u ON u.id = p.user_id WHERE p.state = 'running' AND u.blocked = 0`)).rows;
    const now = clock();
    const running = new Set<string>();
    const due: { phone: AwakePhone; key: string }[] = [];
    for (const row of rows) {
      const phone = { userId: Number(row.user_id), id: row.id as string, codespaceName: row.codespace_name as string };
      const key = `${phone.id}:${phone.codespaceName}`;
      running.add(key);
      const isDue = awakeDue({ now, kept: Number(row.kept) === 1, since: parseTime(row.since), idleMin: Number(row.idle_timeout_min),
        providerIdleMin: row.provider_idle_min === null ? Number(row.idle_timeout_min) : Number(row.provider_idle_min),
        startedAt: parseTime(row.last_started_at), lastPing: lastPing.get(key), retryAt: retryAt.get(key) });
      if (isDue) due.push({ phone, key });
    }
    // At most PARALLEL pings at once, so a slow codespace cannot hold up the idle stop in the same minute.
    const send = async ({ phone, key }: { phone: AwakePhone; key: string }) => {
      try {
        await ping(phone);
        lastPing.set(key, clock());
        retryAt.delete(key);
        log(`[keep-awake] ${phone.id}: ok`);
      } catch (error) {
        retryAt.set(key, clock() + AWAKE_RETRY_MS);
        // Only the error class: a message can hold a token.
        log(`[keep-awake] ${phone.id}: failed ${error instanceof Error ? error.name : "unknown"}`);
      }
    };
    const queue = [...due];
    await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await send(next);
    }));
    // A stopped phone starts a new GitHub timer when it starts again, so forget it.
    for (const key of lastPing.keys()) if (!running.has(key)) lastPing.delete(key);
    for (const key of retryAt.keys()) if (!running.has(key)) retryAt.delete(key);
  };
}

const PARALLEL = 4;

export type AwakePhone = { userId: number; id: string; codespaceName: string };

/**
 * True when a phone needs a keepAlive now. Pure, so every case is a unit test.
 * - In use: kept, or the last action is newer than the phone's own idle time. A phone past its idle
 *   time gets no ping; Emuly's idle stop ends it.
 * - Due: GitHub's timer started at the last ping or, before any ping, at the codespace start. The ping
 *   goes out awakeEveryMs(providerIdleMin) after that.
 * - A failed ping waits AWAKE_RETRY_MS before the next try.
 */
export function awakeDue({ now, kept, since, idleMin, providerIdleMin, startedAt, lastPing, retryAt }: {
  now: number; kept: boolean; since: number | null; idleMin: number; providerIdleMin: number;
  startedAt: number | null; lastPing?: number; retryAt?: number;
}) {
  const inUse = kept || (since !== null && now - since < idleMin * 60_000);
  if (!inUse) return false;
  if (retryAt !== undefined && now < retryAt) return false;
  const timerStart = Math.max(lastPing ?? -Infinity, startedAt ?? -Infinity);
  // No known start: ping now, the safe choice.
  if (!Number.isFinite(timerStart)) return true;
  return now - timerStart >= awakeEveryMs(providerIdleMin);
}

function parseTime(value: unknown) {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}
