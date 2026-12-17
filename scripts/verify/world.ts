// The test world of pnpm verify:push and pnpm verify:ui: the production build, a local database with
// all MIGRATIONS, the production server on a free port, and the seeded users, phones and session.
// It uses fresh random token keys, never the .env.local key, and never connects to production.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Client } from "@libsql/client";
import { createClient } from "../../lib/data/async-database.ts";
import { migrateHosted } from "../../lib/data/hosted-migrations.ts";
import { insertSession } from "../../lib/auth/session-store.ts";
import { ROOT, sleep, type LogEntry } from "./runner-sim.ts";

// The seeded phones. User 1 owns the session; user 2 is someone else.
export const RUN = { id: "phone-a001", cs: "verify-run-cs" };
export const STOPPED = { id: "phone-a002", cs: "verify-stop-cs" };
export const DELETED = { id: "phone-a003", cs: "verify-del-cs" };
export const OTHER = { id: "phone-b001", cs: "verify-other-cs" };

export type World = { database: Client; base: string; port: number; cookie: string; session: string; key: string; oldKey: string;
  kind: string; close(): void };

/**
 * Builds (unless skipBuild), starts the database and the server, and seeds. `name` names the
 * database file (.verify/<name>.db). `log` gets each step and each process line. `httpsBase` sets
 * EMULY_BASE_URL to https://127.0.0.1:<port>: the phone page turns the runner push on only for an
 * https base (runnerEventsUrl). The server still listens on plain http.
 */
export async function startWorld({ name, skipBuild, log, httpsBase = false }: { name: string; skipBuild: boolean; log: (entry: LogEntry) => void; httpsBase?: boolean }): Promise<World> {
  const children: ChildProcess[] = [];
  const close = () => { for (const child of children) stop(child); };
  const step: Step = async (what, work) => {
    const at = Date.now();
    console.log(`... ${what}`);
    await work();
    log({ step: what, ms: Date.now() - at });
  };
  const start: Start = (command, args, env) => {
    const child = spawn(command, args, { cwd: fileURLToPath(ROOT), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const label = command === process.execPath ? args[0]! : command;
    const output: string[] = [];
    const keep = (data: Buffer) => { for (const line of String(data).split("\n")) if (line.trim()) { output.push(line); log({ process: label, line }); } };
    child.stdout?.on("data", keep); child.stderr?.on("data", keep);
    return Object.assign(child, { output });
  };
  try {
    if (!skipBuild) await step("pnpm build", () => new Promise<void>((resolve, reject) => {
      // The prerender needs a base URL (llms-full.txt) and opens the local database (/v1/me). Set both
      // here, so a fresh clone with no .env.local and no .data/ (CI, a cloud sandbox) builds too.
      // The server gets its real base URL and database at start.
      const child = start(process.execPath, ["node_modules/next/dist/bin/next", "build"], { EMULY_BASE_URL: "https://verify.localhost",
        EMULY_DATABASE_URL: "", EMULY_DB: fileURLToPath(new URL(`.verify/${name}-build.db`, ROOT)) });
      child.on("exit", code => code === 0 ? resolve() : reject(new Error(`next build exited ${code}:\n${child.output.slice(-20).join("\n")}`)));
    }));
    const { database, env, kind } = await startDatabase(name, start, step);
    const key = randomBytes(32).toString("base64");
    const oldKey = randomBytes(32).toString("base64");
    const session = await seed(database);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const server = start(process.execPath, ["bin/server.mjs", "--production"], {
      PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "production", EMULY_BASE_URL: httpsBase ? base.replace(/^http:/, "https:") : base, ...env,
      // As on Vercel: instrumentation.ts starts no reconcile poller. Off Vercel it asks GitHub about
      // each running phone each 60 s; the seeded fake token cannot refresh, so it ends the test session.
      VERCEL: "1",
      EMULY_TOKEN_KEY: key, EMULY_TOKEN_KEY_OLD: oldKey, EMULY_COOKIE_INSECURE: "1",
    });
    await step("production server", () => until(async () => {
      const response = await fetch(`${base}/app/events`, { redirect: "manual" });
      check(response.status === 307, `status ${response.status}`);
    }, 60_000, server));
    return { database, base, port, cookie: `emuly_session=${session}`, session, key, oldKey, kind, close };
  } catch (error) { close(); throw error; }
}

/** Fails the scenario with a message that says what was expected. */
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Repeats `work` until it does not throw. `process` stops the wait early if it exits. */
export async function until(work: () => Promise<unknown>, timeoutMs: number, process?: ChildProcess & { output?: string[] }) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { return await work(); } catch (error) {
      if (process && process.exitCode !== null) throw new Error(`process exited ${process.exitCode}:\n${process.output?.slice(-20).join("\n")}`);
      if (Date.now() > end) throw error;
      await sleep(200);
    }
  }
}

export function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port")));
    });
  });
}

/** True when something accepts a TCP connection on 127.0.0.1:port. */
export function accepts(port: number) {
  return new Promise<boolean>(resolve => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

/** A TCP server that stands in for sshd's -R listener. */
export function listen(port: number) {
  return new Promise<Server>((resolve, reject) => {
    const server = createServer(socket => socket.destroy()).once("error", reject).listen(port, "127.0.0.1", () => resolve(server));
  });
}

// ---------------------------------------------------------------- details

type Start = (command: string, args: string[], env: Record<string, string>) => ChildProcess & { output: string[] };
type Step = (what: string, work: () => Promise<unknown>) => Promise<void>;

/**
 * `turso dev` (sqld) is the closest to Turso: network queries and the same server. sqld has no
 * Windows build, so without it the server uses a local libSQL file through the same client and
 * SQL. That run has no network hop between the server and the database; `kind` says so.
 */
async function startDatabase(name: string, start: Start, step: Step): Promise<{ database: Client; env: Record<string, string>; kind: string }> {
  const dbPort = await freePort();
  const turso = start("turso", ["dev", "--port", String(dbPort)], {});
  const remote = createClient({ url: `http://127.0.0.1:${dbPort}` });
  try {
    await step("turso dev and MIGRATIONS", async () => { await until(() => remote.execute("SELECT 1"), 20_000, turso); await migrateHosted(remote); });
    // libsql:// with tls=0 passes the hosted check in lib/data/async-db.ts and talks plain HTTP to turso dev.
    return { database: remote, kind: "turso dev (sqld over HTTP)",
      env: { EMULY_DATABASE_URL: `libsql://127.0.0.1:${dbPort}?tls=0`, EMULY_DATABASE_AUTH_TOKEN: "verify-local" } };
  } catch (error) {
    remote.close();
    if (!turso.output.some(line => line.includes("sqld"))) throw error;
    console.log("sqld is not installed (it has no Windows build), so the server uses a local libSQL file.");
  }
  const file = fileURLToPath(new URL(`.verify/${name}.db`, ROOT));
  for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  const database = createClient({ url: pathToFileURL(file).href });
  // As in lib/data/database.ts, so a read does not block a write. The file keeps this mode for the server too.
  await database.execute("PRAGMA journal_mode=WAL");
  await step("libSQL file and MIGRATIONS", () => migrateHosted(database));
  return { database, kind: "libSQL file (no network hop)", env: { EMULY_DATABASE_URL: "", EMULY_DB: file } };
}

/** Two users and four phones. Returns the session cookie value of user 1. */
async function seed(database: Client) {
  const now = new Date().toISOString();
  await database.executeMultiple(`
    INSERT INTO users (id, github_id, login, token_cipher, token_scopes, created_at, last_seen_at)
    VALUES (1, 9000001, 'verify-user', X'00', 'codespace', '${now}', '${now}'), (2, 9000002, 'verify-other', X'00', 'codespace', '${now}', '${now}');
    INSERT INTO phones (id, user_id, codespace_name, repo_full_name, machine, state, created_at) VALUES
      ('${RUN.id}', 1, '${RUN.cs}', 'verify/template', 'basicLinux32gb', 'running', '${now}'),
      ('${STOPPED.id}', 1, '${STOPPED.cs}', 'verify/template', 'basicLinux32gb', 'stopped', '${now}'),
      ('${DELETED.id}', 1, '${DELETED.cs}', 'verify/template', 'basicLinux32gb', 'deleted', '${now}'),
      ('${OTHER.id}', 2, '${OTHER.cs}', 'verify/template', 'basicLinux32gb', 'running', '${now}');
  `);
  return (await insertSession(database, 1)).value;
}

function stop(child: ChildProcess) {
  if (child.exitCode !== null || !child.pid) return;
  // turso dev starts sqld as a child, so on Windows the whole tree must go.
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}
