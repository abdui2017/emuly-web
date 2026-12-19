import type { DatabaseQueries } from "../data/async-database.ts";
import { approveDeviceCode, denyDeviceCode, getDeviceRequest } from "../data/agents.ts";
import { AGENT_DEVICE_MESSAGE, forbidAgent } from "./scope.ts";

export type DeviceActionResult = { ok: boolean; message: string };
type DeviceUser = { id: number; authKind?: "session" | "agent" };

const CODE_CHECKS_PER_MINUTE = 10;
export const DEVICE_LIMIT_MESSAGE = "Too many tries. Wait a minute, then try again.";

/**
 * Stops a signed-in user from guessing other people's codes: a hit would connect a stranger's agent
 * to this user's account. Every check counts, right or wrong, because the caller does not know yet.
 * The key is the user, not the IP. One statement counts and inserts, so parallel checks cannot pass it.
 * Old rows are deleted by allowAttempts in agent.ts, which runs for each new device code.
 */
async function allowCodeCheck(database: DatabaseQueries, userId: number, now: number) {
  const result = await database.execute({ sql: `INSERT INTO rate_limit_hits (bucket, key, ts)
    SELECT 'device_code_check', ?1, ?2 WHERE (SELECT count(*) FROM rate_limit_hits
      WHERE bucket = 'device_code_check' AND key = ?1 AND ts > ?3) < ?4`,
    args: [String(userId), now, now - 60_000, CODE_CHECKS_PER_MINUTE] });
  return result.rowsAffected > 0;
}

/** Reads a request for the `/link` page. "limited" when this user checked too many codes. */
export async function lookUpDeviceRequest(database: DatabaseQueries, userId: number, code: unknown, now = Date.now()) {
  if (!await allowCodeCheck(database, userId, now)) return "limited" as const;
  return getDeviceRequest(database, code, now);
}

/** A browser session approves a device login. An agent bearer key is never allowed to. */
export async function approveDeviceRequest(database: DatabaseQueries, user: DeviceUser,
  code: unknown, now = Date.now()): Promise<DeviceActionResult> {
  if (forbidAgent(user, AGENT_DEVICE_MESSAGE, "/link")) return { ok: false, message: AGENT_DEVICE_MESSAGE };
  if (!await allowCodeCheck(database, user.id, now)) return { ok: false, message: DEVICE_LIMIT_MESSAGE };
  switch (await approveDeviceCode(database, code, user.id, now)) {
    case "approved": return { ok: true, message: "Approved. You can go back to your agent." };
    case "expired": return { ok: false, message: "This code expired. Ask your agent for a new link." };
    case "denied": return { ok: false, message: "This sign-in request was already denied." };
    case "used": return { ok: false, message: "This code was already used." };
    default: return { ok: false, message: "That code doesn't match a sign-in request." };
  }
}

/** A browser session denies a pending device login. An agent bearer key is never allowed to. */
export async function denyDeviceRequest(database: DatabaseQueries, user: DeviceUser,
  code: unknown, now = Date.now()): Promise<DeviceActionResult> {
  if (forbidAgent(user, AGENT_DEVICE_MESSAGE, "/link")) return { ok: false, message: AGENT_DEVICE_MESSAGE };
  if (!await allowCodeCheck(database, user.id, now)) return { ok: false, message: DEVICE_LIMIT_MESSAGE };
  switch (await denyDeviceCode(database, code, now)) {
    case "denied": return { ok: true, message: "Denied. Your agent was not connected." };
    case "expired": return { ok: false, message: "This code expired. Ask your agent for a new link." };
    case "approved": return { ok: false, message: "This sign-in request was already approved." };
    case "used": return { ok: false, message: "This code was already used." };
    default: return { ok: false, message: "That code doesn't match a sign-in request." };
  }
}
