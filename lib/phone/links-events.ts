import type { Client } from "@libsql/client";
import { transaction, type DatabaseQueries } from "../data/async-database.ts";
import { bumpPushVersion, runningPhoneOf } from "./runner-push-store.ts";
import { decideLinksEvent, parseLinksSummary, type LinksEvent, type LinksResult, type LinksSummary } from "./links-state.ts";

/**
 * SQL condition for a links row of this run. `l` is phone_links_state and `p` is phones.
 * A row from before the last start can show links that the runner no longer has.
 * The runner pushes at start, and an unchanged push still moves updated_at, so a live phone passes.
 */
export const FRESH_LINKS = "l.updated_at >= coalesce(p.last_started_at, '')";

/** Stores the summary for the running phone of this codespace. Throws on a database failure. */
export async function applyLinksEvent(database: Client, codespace: string, event: LinksEvent, now: number): Promise<LinksResult> {
  const body = JSON.stringify(event.summary);
  return transaction(database, async queries => {
    const phone = await runningPhoneOf(queries, codespace);
    if (!phone) return "stale";
    const row = (await queries.execute({ sql: "SELECT seq, body FROM phone_links_state WHERE phone_id = ?", args: [phone.id] })).rows[0];
    const decision = decideLinksEvent(row && { seq: Number(row.seq), body: String(row.body) }, { seq: event.seq, body });
    // Even unchanged state advances seq so a delayed push cannot restore an old link.
    // Refresh this run's timestamp without waking the dashboard.
    if (decision === "already") {
      await queries.execute({ sql: "UPDATE phone_links_state SET seq = ?, updated_at = ? WHERE phone_id = ?", args: [event.seq, new Date(now).toISOString(), phone.id] });
    }
    if (decision !== "apply") return decision;
    await queries.execute({ sql: `INSERT INTO phone_links_state (phone_id, seq, body, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(phone_id) DO UPDATE SET seq = excluded.seq, body = excluded.body, updated_at = excluded.updated_at`,
    args: [phone.id, event.seq, body, new Date(now).toISOString()] });
    await bumpPushVersion(queries, phone.userId);
    return "applied";
  });
}

/**
 * The stored links summary of one running phone of this user, or null when there is none for this run.
 * The phone page renders it at once, so the browser does not ask the runner through GitHub (1 to 4 s).
 */
export async function storedLinks(database: DatabaseQueries, userId: number, phoneId: string): Promise<LinksSummary | null> {
  const row = (await database.execute({ sql: `SELECT l.body FROM phone_links_state l JOIN phones p ON p.id = l.phone_id
    WHERE p.user_id = ? AND p.id = ? AND p.state = 'running' AND ${FRESH_LINKS}`, args: [userId, phoneId] })).rows[0];
  if (!row) return null;
  try { return parseLinksSummary(JSON.parse(String(row.body))) ?? null; } catch { return null; }
}
