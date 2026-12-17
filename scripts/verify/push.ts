// pnpm verify:push: the runner pushes (install.state, links.state) end to end, close to production.
// world.ts builds the app, starts the database with all MIGRATIONS, starts the
// production server on a free port, seeds test users and phones, and runs each scenario of
// docs/verify-and-ci-plan.md section 2.4. Each scenario checks the HTTP answer, the database row
// and the message a stream client gets from /app/events. Exit 0 only when all pass.
// It uses fresh random token keys, never the .env.local key, and never connects to production.
// Flags: --skip-build (reuse .next), --only <text> (run the scenarios whose name has the text),
// --slow (also the scenarios that wait on long real timers, about 35 s more).
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import type { Client } from "@libsql/client";
import { runnerEventKey } from "../../lib/phone/runner-events.ts";
import { adbEventMeta } from "../../lib/phone/agent-action.ts";
import { hotReadPlanFaults } from "../../lib/phone/hot-read-plans.ts";
import { createLinks, LINK_LOST_MS, LINK_UNUSED_MS } from "../../phone/runner/links.mjs";
import { createSim, LINK_STATES, linksBody, operation, ROOT, sleep, upload, type LinkState, type LogEntry, type Sim } from "./runner-sim.ts";
import { accepts, check, DELETED, freePort, listen, OTHER, RUN, startWorld, STOPPED, until } from "./world.ts";
import type { Server } from "node:net";

const LOG = new URL(".verify/push.jsonl", ROOT);
const argv = process.argv.slice(2);
const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] ?? "" : "";
const slow = argv.includes("--slow");

type Result = { group: string; name: string; ok: boolean; ms: number; detail: string };
const results: Result[] = [];
const write = (entry: LogEntry) => appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n");

// ---------------------------------------------------------------- main

/** Builds, starts the database and the server, runs the scenarios, prints the table. */
async function main() {
  mkdirSync(new URL(".verify/", ROOT), { recursive: true });
  writeFileSync(LOG, "");
  const started = Date.now();
  let exitCode = 1;
  let close = () => {};
  try {
    const { database, base, cookie, key, oldKey, kind, close: stopWorld } = await startWorld({ name: "push", skipBuild: argv.includes("--skip-build"), log: write });
    close = stopWorld;
    databaseKind = kind;
    const runnerLogs: string[] = [];
    const sim = createSim({ base, secret: key, log: entry => {
      if (typeof entry.runnerLog === "string") runnerLogs.push(entry.runnerLog);
      write(entry);
    } });
    const world: World = { database, sim, base, cookie, key, oldKey, runnerLogs };
    for (const [group, name, scenario] of [...SCENARIOS, ...(slow ? SLOW_SCENARIOS : [])]) {
      if (only && !`${group} ${name}`.includes(only)) continue;
      await database.executeMultiple("DELETE FROM phone_app_installs; DELETE FROM phone_links_state;");
      sim.network.down = false;
      await record(group, name, () => scenario(world));
    }
    exitCode = results.every(result => result.ok) ? 0 : 1;
  } catch (error) {
    console.error(`verify:push stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    close();
    printTable();
    console.log(`${results.filter(r => r.ok).length}/${results.length} passed in ${((Date.now() - started) / 1000).toFixed(1)} s. Log: .verify/push.jsonl`);
    process.exit(exitCode);
  }
}

// ---------------------------------------------------------------- scenarios

type World = { database: Client; sim: Sim; base: string; cookie: string; key: string; oldKey: string; runnerLogs: string[] };
type Scenario = (world: World) => Promise<string | void>;
type InstallView = { id: string; stage: string; seq?: number };
type Message = { version?: string; phones?: { id: string; state: string }[]; installs?: Record<string, InstallView>;
  links?: Record<string, { links: { port: number; open: boolean }[]; egress: { mode: string; laptop_connected: boolean | null } }>;
  log?: { id?: number }[]; actions?: { id: number }[] };

const FINAL = ["succeeded", "failed", "cancelled", "expired", "interrupted"];
const stored = async (database: Client, phoneId = RUN.id) => {
  const row = (await database.execute({ sql: "SELECT operation_id, seq, state FROM phone_app_installs WHERE phone_id = ?", args: [phoneId] })).rows[0];
  return row && { id: String(row.operation_id), seq: Number(row.seq), stage: (JSON.parse(String(row.state)) as InstallView).stage };
};
const push = (sim: Sim, seq: number, op: Record<string, unknown>, codespace = RUN.cs) => sim.raw({ type: "install.state", seq, operation: op }, { codespace });
async function finished(apps: { status(id: string): InstallView }, id: string, timeoutMs = 10_000) {
  await until(async () => check(FINAL.includes(apps.status(id).stage), `stage ${apps.status(id).stage}`), timeoutMs);
  return apps.status(id);
}

const SCENARIOS: [string, string, Scenario][] = [
  ["installs", "APK upload through every stage to done", async ({ sim, database, base, cookie }) => {
    const stream = await openStream(base, "/app/events", cookie);
    try {
      const { apps, notifier } = await sim.installRunner(RUN.cs);
      const from = sim.sent.length;
      const o = await upload(apps, { bytes: 8 * 1024, chunk: 1024 });
      await apps.complete(o.id);
      const end = await finished(apps, o.id);
      await notifier.idle();
      check(end.stage === "succeeded", `runner stage ${end.stage}`);
      const mine = sim.sent.slice(from).filter(s => s.key === o.id);
      check(mine.every(s => s.status === 200 && ["applied", "already"].includes(s.result ?? "")), `answers ${mine.map(s => `${s.status}/${s.result}`).join(",")}`);
      check(mine.at(-1)?.stage === "succeeded", "the last push is succeeded");
      const row = await stored(database);
      check(row?.id === o.id && row.stage === "succeeded" && row.seq === end.seq, `row ${JSON.stringify(row)}`);
      await stream.waitFor(m => m.installs?.[RUN.id]?.id === o.id && m.installs?.[RUN.id]?.stage === "succeeded", 6000, "stream shows succeeded");
      return `${mine.length} pushes, stages ${[...new Set(mine.map(s => s.stage))].join(">")}`;
    } finally { stream.close(); }
  }],
  ["installs", "two URL installs, one ends while the network is down", async ({ sim, database, base, cookie }) => {
    const stream = await openStream(base, "/app/events", cookie);
    try {
      const notifier = sim.installNotifier(RUN.cs, { maxPauseMs: 300 });
      const now = Date.now();
      const older = operation({ createdAt: new Date(now - 1000).toISOString(), filename: "older.example.com" });
      const newer = operation({ createdAt: new Date(now).toISOString(), filename: "newer.example.com" });
      notifier.notify({ ...older, seq: 1 }); notifier.notify({ ...newer, seq: 1 });
      await notifier.idle();
      sim.network.down = true;
      // The done goes first and the other install's progress after it: one shared "latest wins"
      // queue (runner 43) dropped the done here.
      notifier.notify({ ...newer, seq: 2, stage: "succeeded", canCancel: false, packageId: "com.example.newer" });
      notifier.notify({ ...older, seq: 2, bytesReceived: 50 });
      await sleep(800);
      sim.network.down = false;
      await notifier.idle();
      const done = sim.sent.find(s => s.key === newer.id && s.stage === "succeeded" && s.status === 200);
      check(done?.result === "applied", `done answer ${done?.result}`);
      const row = await stored(database);
      check(row?.id === newer.id && row.stage === "succeeded", `row ${JSON.stringify(row)}`);
      await stream.waitFor(m => m.installs?.[RUN.id]?.id === newer.id && m.installs?.[RUN.id]?.stage === "succeeded", 6000, "stream shows the newer done");
      return `done arrived after ${sim.sent.filter(s => s.key === newer.id && s.status === 0).length} failed tries`;
    } finally { stream.close(); }
  }],
  ["installs", "progress of two parallel installs: at most one push in 5 s each", async ({ sim }) => {
    const notifier = sim.installNotifier(RUN.cs);
    const from = sim.sent.length;
    const a = operation({ filename: "a.example.com" }); const b = operation({ filename: "b.example.com" });
    const until = Date.now() + 5500;
    for (let seq = 1; Date.now() < until; seq++) {
      notifier.notify({ ...a, seq, bytesReceived: seq }); notifier.notify({ ...b, seq, bytesReceived: seq });
      await sleep(100);
    }
    await notifier.idle();
    const gaps: number[] = [];
    for (const op of [a, b]) {
      const times = sim.sent.slice(from).filter(s => s.key === op.id).map(s => s.at);
      check(times.length >= 2, `${times.length} pushes for one install`);
      for (let i = 1; i < times.length; i++) gaps.push(times[i]! - times[i - 1]!);
    }
    check(gaps.every(gap => gap >= 4900), `gaps ${gaps.join(",")} ms`);
    return `gaps ${gaps.join(", ")} ms`;
  }],
  ["installs", "an old retry after a newer state is stale", async ({ sim, database }) => {
    const op = operation({ stage: "installing" });
    const first = await push(sim, 5, op);
    const late = await push(sim, 3, { ...op, stage: "downloading" });
    const again = await push(sim, 5, op);
    check(first.result === "applied" && late.result === "stale" && again.result === "already", `${first.result}, ${late.result}, ${again.result}`);
    const row = await stored(database);
    check(row?.seq === 5 && row.stage === "installing", `row ${JSON.stringify(row)}`);
  }],
  ["installs", "two operations in the same millisecond: one order wins both ways", async ({ sim, database }) => {
    const createdAt = new Date().toISOString();
    const a = operation({ id: `aaaaaaaa-${randomUUID().slice(9)}`, createdAt });
    const b = operation({ id: `bbbbbbbb-${randomUUID().slice(9)}`, createdAt });
    const answers: string[] = [];
    for (const order of [[a, b], [b, a]]) {
      await database.execute("DELETE FROM phone_app_installs");
      for (const op of order) answers.push(String((await push(sim, 1, op)).result));
      for (const op of order) answers.push(String((await push(sim, 2, op)).result)); // retries with a higher seq
      const row = await stored(database);
      check(row?.id === b.id, `order ${order.map(op => op.id[0]).join("")}: row ${row?.id.slice(0, 8)}`);
    }
    check(answers.join(",") === "applied,applied,stale,applied,applied,stale,applied,stale", answers.join(","));
    return "b wins both ways";
  }],
  ["installs", "runner restart during an upload: seq continues from disk", async ({ sim, database }) => {
    const first = await sim.installRunner(RUN.cs);
    const o = await first.apps.create({ source: "upload", key: randomUUID(), filename: "restart.apk", totalBytes: 4096 });
    await first.notifier.idle();
    const before = first.apps.status(o.id).seq!;
    const second = await sim.installRunner(RUN.cs, { root: first.root });
    await second.notifier.idle();
    const after = second.apps.status(o.id);
    check(after.stage === "expired" && after.seq! > before, `stage ${after.stage}, seq ${before} -> ${after.seq}`);
    const row = await stored(database);
    check(row?.seq === after.seq && row.stage === "expired", `row ${JSON.stringify(row)}`);
    return `seq ${before} -> ${after.seq}`;
  }],
  ["installs", "runner restart during install: interrupted", async ({ sim, database }) => {
    const first = await sim.installRunner(RUN.cs, { install: () => new Promise<void>(() => {}) }); // adb never answers
    const o = await upload(first.apps, { bytes: 1024, chunk: 1024 });
    await first.apps.complete(o.id);
    await until(async () => check(first.apps.status(o.id).stage === "installing", first.apps.status(o.id).stage), 5000);
    await first.notifier.idle();
    const second = await sim.installRunner(RUN.cs, { root: first.root });
    await second.notifier.idle();
    const row = await stored(database);
    check(second.apps.status(o.id).stage === "interrupted" && row?.stage === "interrupted", `runner ${second.apps.status(o.id).stage}, row ${row?.stage}`);
  }],
  ["installs", "failed and cancelled installs", async ({ sim, database, base, cookie }) => {
    const stream = await openStream(base, "/app/events", cookie);
    try {
      const failing = await sim.installRunner(RUN.cs, { install: async () => {
        throw Object.assign(new Error("adb failed"), { stdout: "Failure [INSTALL_FAILED_INVALID_APK]", stderr: "" }); } });
      const f = await upload(failing.apps, { bytes: 2048, chunk: 1024 });
      await failing.apps.complete(f.id);
      check((await finished(failing.apps, f.id)).stage === "failed", "runner failed");
      await failing.notifier.idle();
      check((await stored(database))?.stage === "failed", "row failed");
      await stream.waitFor(m => m.installs?.[RUN.id]?.stage === "failed", 6000, "stream shows failed");
      const cancelling = await sim.installRunner(RUN.cs);
      const c = await cancelling.apps.create({ source: "upload", key: randomUUID(), filename: "cancel.apk", totalBytes: 4096 });
      await cancelling.apps.cancel(c.id);
      check((await finished(cancelling.apps, c.id)).stage === "cancelled", "runner cancelled");
      await cancelling.notifier.idle();
      check((await stored(database))?.stage === "cancelled", "row cancelled");
      await stream.waitFor(m => m.installs?.[RUN.id]?.stage === "cancelled", 6000, "stream shows cancelled");
    } finally { stream.close(); }
  }],
  ["installs", "the phone stops during an install: no install on the stream", async ({ sim, database, base, cookie }) => {
    const op = operation();
    check((await push(sim, 1, op)).result === "applied", "push applied");
    const stream = await openStream(base, "/app/events", cookie);
    try {
      await stream.waitFor(m => m.installs?.[RUN.id]?.id === op.id, 6000, "stream shows the install");
      await database.execute({ sql: "UPDATE phones SET state = 'stopped' WHERE id = ?", args: [RUN.id] });
      await stream.waitFor(m => m.phones?.find(p => p.id === RUN.id)?.state === "stopped" && !m.installs?.[RUN.id], 6000, "stopped phone has no install");
      check((await push(sim, 2, op)).result === "stale", "a push for the stopped phone is stale");
    } finally {
      await database.execute({ sql: "UPDATE phones SET state = 'running' WHERE id = ?", args: [RUN.id] });
      stream.close();
    }
  }],

  ["links", "a link is added, waits, and is pruned with no tunnel", async ({ sim, base, cookie }) => {
    const stream = await openStream(base, "/app/events", cookie);
    const links = createLinks({ adb: async () => "", booted: async () => true, onChange: () => { void notifier.check(); } });
    const notifier = sim.linksRunner(RUN.cs, async () => ({ links: (await links.list()).links, egress: LINK_STATES.direct.egress }));
    try {
      await links.add({ ports: [8081], route: "ssh" });
      await notifier.idle();
      await stream.waitFor(m => m.links?.[RUN.id]?.links.some(l => l.port === 8081 && !l.open) ?? false, 6000, "stream shows 8081 waiting");
      // A fake clock: links.mjs removes a link that never got a tunnel after LINK_UNUSED_MS.
      await links.prune(Date.now() + LINK_UNUSED_MS);
      await notifier.idle();
      await stream.waitFor(m => m.links?.[RUN.id]?.links.length === 0, 6000, "stream shows the link gone");
    } finally { notifier.stop(); links.clear(); stream.close(); }
  }],
  ["links", "a real TCP tunnel: waits, opens, stops, pruned after LINK_LOST_MS", async ({ sim, database, base, cookie }) => {
    const port = await freePort();
    const stream = await openStream(base, "/app/events", cookie);
    // The real links.mjs. Only the port check is the laptop's: a TCP connect, not /proc/net/tcp.
    const links = createLinks({ adb: async () => "", booted: async () => true, onChange: () => { void notifier.check(); },
      listening: async () => new Set(await accepts(port) ? [port] : []) } as never);
    const notifier = sim.linksRunner(RUN.cs, async () => ({ links: (await links.list()).links, egress: LINK_STATES.direct.egress }));
    const link = (m: Message) => m.links?.[RUN.id]?.links.find(l => l.port === port);
    const body = async () => {
      const row = (await database.execute({ sql: "SELECT body FROM phone_links_state WHERE phone_id = ?", args: [RUN.id] })).rows[0];
      return row ? JSON.parse(String(row.body)) as { links: { port: number; open: boolean }[] } : undefined;
    };
    const sendsFrom = sim.sent.length;
    let tunnel: Server | undefined;
    try {
      await links.add({ ports: [port], route: "ssh" });
      await notifier.idle();
      await stream.waitFor(m => link(m)?.open === false, 6000, "stream shows the link waiting");
      check((await body())?.links[0]?.open === false, "row: waiting");

      tunnel = await listen(port);
      await notifier.check(); await notifier.idle();
      await stream.waitFor(m => link(m)?.open === true, 6000, "stream shows the tunnel open");
      check((await body())?.links[0]?.open === true, "row: open");
      const seen = Date.now();
      await links.prune(seen);

      await new Promise(resolve => tunnel!.close(resolve)); tunnel = undefined;
      await notifier.check(); await notifier.idle();
      await stream.waitFor(m => link(m)?.open === false, 6000, "stream shows the tunnel gone");
      await links.prune(seen + 1000); // Lost now.
      await links.prune(seen + LINK_LOST_MS - 1);
      check(links.count() === 1, "kept before LINK_LOST_MS");
      await links.prune(seen + 1000 + LINK_LOST_MS);
      await notifier.idle();
      await stream.waitFor(m => (m.links?.[RUN.id]?.links.length ?? 1) === 0, 6000, "stream shows the link pruned");
      check((await body())?.links.length === 0, "row: no links");
      const sends = sim.sent.slice(sendsFrom).filter(s => s.type === "links.state");
      check(sends.length >= 4 && sends.every(s => s.status === 200 && s.result === "applied"), sends.map(s => `${s.status} ${s.result}`).join(","));
      return `port ${port}, ${sends.length} pushes`;
    } finally { tunnel?.close(); notifier.stop(); links.clear(); stream.close(); }
  }],
  ["links", "a tunnel opens and drops; the laptop proxy drops back to direct", async ({ sim, base, cookie }) => {
    const stream = await openStream(base, "/app/events", cookie);
    let state: LinkState = "sshWait";
    const notifier = sim.linksRunner(RUN.cs, async () => LINK_STATES[state]);
    const show = async (name: LinkState, test: (m: Message) => boolean) => {
      state = name; await notifier.check(); await notifier.idle();
      await stream.waitFor(test, 6000, `stream shows ${name}`);
    };
    const mine = (m: Message) => m.links?.[RUN.id];
    try {
      await show("sshOpen", m => mine(m)?.links[0]?.open === true);
      await show("sshWait", m => mine(m)?.links[0]?.open === false);
      await show("proxyOn", m => mine(m)?.egress.mode === "laptop" && mine(m)?.egress.laptop_connected === true);
      await show("proxyPaused", m => mine(m)?.egress.laptop_connected === false);
      await show("direct", m => mine(m)?.egress.mode === "direct");
    } finally { notifier.stop(); stream.close(); }
  }],
  ["links", "read() fails 10 times: one log line", async ({ sim, runnerLogs }) => {
    let failing = true;
    const notifier = sim.linksRunner(RUN.cs, async () => { if (failing) throw new Error("secret host data"); return LINK_STATES.empty; });
    const from = runnerLogs.length;
    for (let i = 0; i < 10; i++) await notifier.check();
    const lines = runnerLogs.slice(from).filter(line => line.includes("could not read"));
    failing = false; await notifier.check();
    failing = true; await notifier.check();
    const after = runnerLogs.slice(from).filter(line => line.includes("could not read"));
    notifier.stop();
    check(lines.length === 1, `${lines.length} lines`);
    check(after.length === 2, "a new run of failures logs again");
    check(!runnerLogs.some(line => line.includes("secret host data")), "the error text is not logged");
  }],

  ["security", "bad signature, another phone's key, the old key, missing headers", async ({ sim, key, oldKey }) => {
    const body = linksBody(Date.now(), "sshWait");
    const answers = {
      bad: await sim.raw(body, { codespace: RUN.cs, sign: false }),
      other: await sim.raw(body, { codespace: RUN.cs, key: runnerEventKey(OTHER.cs, key) }),
      noPhone: await sim.raw(body, { codespace: RUN.cs, headers: { "x-emuly-phone": null } }),
      noSignature: await sim.raw(body, { codespace: RUN.cs, headers: { "x-emuly-signature": null } }),
      old: await sim.raw(body, { codespace: RUN.cs, key: runnerEventKey(RUN.cs, oldKey) }),
    };
    const got = Object.entries(answers).map(([name, a]) => `${name} ${a.status}/${a.result}`).join(", ");
    check(answers.bad.status === 401 && answers.other.status === 401 && answers.noSignature.status === 401, got);
    check(answers.noPhone.status === 400, got);
    check(answers.old.status === 200 && answers.old.result === "applied", got);
    return got;
  }],
  ["security", "a body over the limit in bytes, under it in characters", async ({ sim }) => {
    const install = { type: "install.state", seq: 1, operation: operation(), pad: "é".repeat(2100) };
    const links = { ...linksBody(Date.now(), "empty"), pad: "é".repeat(520) };
    const answers = [await sim.raw(install, { codespace: RUN.cs }), await sim.raw(links, { codespace: RUN.cs })];
    const sizes = [install, links].map(body => `${JSON.stringify(body).length} chars/${Buffer.byteLength(JSON.stringify(body))} bytes`);
    check(answers.every(a => a.status === 400), answers.map(a => `${a.status}/${a.result}`).join(", "));
    return sizes.join(", ");
  }],
  ["security", "a push for a stopped, deleted or unknown phone is stale", async ({ sim, database }) => {
    const answers: string[] = [];
    for (const codespace of [STOPPED.cs, DELETED.cs, "verify-none-cs"]) {
      answers.push(String((await push(sim, 1, operation(), codespace)).result));
      answers.push(String((await sim.raw(linksBody(Date.now(), "sshOpen"), { codespace })).result));
    }
    check(answers.every(a => a === "stale"), answers.join(","));
    const rows = (await database.execute({ sql: `SELECT (SELECT count(*) FROM phone_app_installs WHERE phone_id IN (?, ?))
      + (SELECT count(*) FROM phone_links_state WHERE phone_id IN (?, ?)) AS n`, args: [STOPPED.id, DELETED.id, STOPPED.id, DELETED.id] })).rows[0];
    check(Number(rows?.n) === 0, `${rows?.n} rows stored`);
  }],
  ["security", "/app/events with another user's phone, a deleted phone, no session", async ({ base, cookie }) => {
    const status = async (path: string, withCookie = true) => {
      const response = await fetch(`${base}${path}`, { headers: withCookie ? { cookie } : {}, redirect: "manual" });
      await response.body?.cancel(); return response.status;
    };
    const got = [await status(`/app/events?phone=${OTHER.id}`), await status(`/app/events?phone=${DELETED.id}`),
      await status("/app/events?phone=nonsense"), await status("/app/events", false)];
    // No cookie: proxy.ts sends the browser to /login before the route runs.
    check(got.join(",") === "404,404,404,307", got.join(","));
  }],
  ["security", "a push for another user's phone stays on that user's stream", async ({ sim, base, cookie }) => {
    const stream = await openStream(base, "/app/events", cookie);
    try {
      check((await push(sim, 1, operation(), OTHER.cs)).result === "applied", "applied for user 2");
      await sleep(2000);
      check(stream.messages.every(m => !m.installs?.[OTHER.id] && !m.links?.[OTHER.id]), "user 1 never sees phone-b001");
    } finally { stream.close(); }
  }],

  ["stream", "an install or links push changes installs or links, not version", async ({ sim, base, cookie }) => {
    const stream = await openStream(base, "/app/events", cookie);
    try {
      const first = await stream.waitFor(() => true, 6000, "first message");
      const op = operation();
      await push(sim, 1, op);
      const installed = await stream.waitFor(m => m.installs?.[RUN.id]?.id === op.id, 6000, "install on the stream");
      await sim.raw(linksBody(Date.now(), "relayOpen"), { codespace: RUN.cs });
      const linked = await stream.waitFor(m => m.links?.[RUN.id]?.links.length === 2, 6000, "links on the stream");
      check(installed.version === first.version && linked.version === first.version, `version ${first.version} -> ${installed.version} -> ${linked.version}`);
    } finally { stream.close(); }
  }],
  ["stream", "an agent adb row comes once as a Log row and keeps version", async ({ database, base, cookie }) => {
    const stream = await openStream(base, `/app/events?phone=${RUN.id}`, cookie);
    try {
      const first = await stream.waitFor(() => true, 6000, "first message");
      const id = await insertAction(database);
      await stream.waitFor(m => m.log?.some(row => row.id === id) ?? false, 6000, "the Log row");
      await sleep(2000); // Later reads must not send it again.
      const logged = stream.messages.flatMap(m => m.log ?? []).filter(row => row.id === id).length;
      const acted = stream.messages.flatMap(m => m.actions ?? []).filter(item => item.id === id).length;
      check(logged === 1 && acted === 1, `${logged} Log rows, ${acted} actions`);
      check(stream.messages.every(m => m.version === first.version), "version unchanged");
    } finally { stream.close(); }
  }],
  ["stream", "read delay: 4 s on a quiet phone, 400 ms after an agent action", async ({ database, base, cookie }) => {
    const stream = await openStream(base, `/app/events?phone=${RUN.id}`, cookie);
    try {
      await stream.waitFor(() => true, 6000, "first message");
      await until(async () => check(stream.beats.length >= 2, "two heartbeats"), 12_000);
      const quiet = stream.beats[1]! - stream.beats[0]!;
      await insertAction(database);
      await stream.waitFor(m => (m.actions?.length ?? 0) > 0, 6000, "the action");
      const from = stream.beats.length;
      await sleep(2500);
      const fast = stream.beats.slice(from);
      const gaps = fast.slice(1).map((at, i) => at - fast[i]!);
      check(quiet >= 3500 && quiet <= 5000, `quiet gap ${quiet} ms`);
      check(gaps.length >= 3 && gaps.every(gap => gap < 900), `active gaps ${gaps.join(",")} ms`);
      return `quiet ${quiet} ms, active ${Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length)} ms. --slow checks the 1.5 s tier`;
    } finally { stream.close(); }
  }],
  ["stream", "a reconnect with no change: the same version", async ({ base, cookie }) => {
    const versions: string[] = [];
    for (let i = 0; i < 2; i++) {
      const stream = await openStream(base, "/app/events", cookie);
      versions.push(String((await stream.waitFor(() => true, 6000, "first message")).version));
      stream.close();
    }
    check(versions[0] === versions[1], versions.join(" -> "));
  }],

  ["database", "EXPLAIN QUERY PLAN of the hot reads on libSQL", async ({ database }) => {
    const sessionId = String((await database.execute("SELECT id FROM sessions LIMIT 1")).rows[0]?.id);
    const faults = await hotReadPlanFaults(database, { sessionId, userId: 1, phoneId: RUN.id, codespace: RUN.cs });
    // On a local file the plan reads leave a read open on this connection. After the server writes, each
    // write here then fails with SQLITE_BUSY_SNAPSHOT, which no wait can fix. A new connection is clean.
    if (database.protocol === "file") await database.reconnect();
    check(faults.length === 0, faults.join("\n"));
  }],
];

/** Only with --slow. */
const SLOW_SCENARIOS: [string, string, Scenario][] = [
  ["stream", "read delay: 1.5 s from 30 s to 5 min after an agent action", async ({ database, base, cookie }) => {
    const stream = await openStream(base, `/app/events?phone=${RUN.id}`, cookie);
    try {
      await stream.waitFor(() => true, 6000, "first message");
      await insertAction(database);
      await stream.waitFor(m => (m.actions?.length ?? 0) > 0, 6000, "the action");
      await sleep(31_000);
      const from = stream.beats.length;
      await sleep(6000);
      const beats = stream.beats.slice(from);
      const gaps = beats.slice(1).map((at, i) => at - beats[i]!);
      check(gaps.length >= 2 && gaps.every(gap => gap >= 1200 && gap <= 2200), `gaps ${gaps.join(",")} ms`);
      return `gaps ${gaps.join(",")} ms`;
    } finally { stream.close(); }
  }],
];

/** An agent tap row, as recordPhoneAdb in lib/phone/phone-activity.ts writes it. */
async function insertAction(database: Client) {
  const args = ["shell", "input", "keyevent", "4"];
  const result = await database.execute({ sql: "INSERT INTO events (user_id, phone_id, ts, kind, message, meta) VALUES (1, ?, ?, 'adb', ?, ?)",
    args: [RUN.id, new Date().toISOString(), "adb shell input keyevent 4 [agent key 1]", adbEventMeta(args, 0, 1)] });
  return Number(result.lastInsertRowid);
}

// ---------------------------------------------------------------- processes and output

type Stream = { messages: Message[]; beats: number[]; close(): void;
  waitFor(test: (message: Message) => boolean, timeoutMs: number, what: string): Promise<Message> };

/** An EventSource client over fetch, so it can send the session cookie. The wire format is the same. */
async function openStream(base: string, path: string, cookie: string): Promise<Stream> {
  const abort = new AbortController();
  const response = await fetch(`${base}${path}`, { headers: { cookie, accept: "text/event-stream" }, signal: abort.signal });
  check(response.ok && response.body, `stream ${path}: ${response.status}`);
  const messages: Message[] = [];
  const beats: number[] = [];
  const waiters = new Set<() => void>();
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          // A phone stream sends an "id: <cursor>" line before the data line.
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (data) messages.push(JSON.parse(data.slice(6)) as Message);
          else if (frame.startsWith(":")) beats.push(Date.now());
          for (const wake of waiters) wake();
        }
      }
    } catch { /* Closed by close(). */ }
  })();
  return { messages, beats, close: () => abort.abort(),
    waitFor(test, timeoutMs, what) {
      const from = 0;
      return new Promise((resolve, reject) => {
        const look = () => {
          const found = messages.slice(from).findLast(test);
          if (found) { done(); resolve(found); }
        };
        const timer = setTimeout(() => { done(); reject(new Error(`no stream message: ${what}`)); }, timeoutMs);
        const done = () => { clearTimeout(timer); waiters.delete(look); };
        waiters.add(look); look();
      });
    } };
}

let databaseKind = "";

async function record(group: string, name: string, scenario: () => Promise<string | void>) {
  const at = Date.now();
  let result: Result;
  try { result = { group, name, ok: true, ms: 0, detail: (await scenario()) ?? "" }; }
  catch (error) { result = { group, name, ok: false, ms: 0, detail: error instanceof Error ? error.message : String(error) }; }
  result.ms = Date.now() - at;
  results.push(result);
  write({ result });
  console.log(`${result.ok ? "PASS" : "FAIL"} ${group}: ${name} (${result.ms} ms)${result.ok ? "" : ` - ${result.detail}`}`);
}

function printTable() {
  if (!results.length) return;
  const rows = results.map(r => [r.ok ? "PASS" : "FAIL", r.group, r.name, `${(r.ms / 1000).toFixed(1)} s`]);
  const widths = [0, 1, 2, 3].map(i => Math.max(...rows.map(row => row[i]!.length)));
  console.log(`
Database: ${databaseKind}`);
  for (const row of rows) console.log(row.map((cell, i) => cell.padEnd(widths[i]!)).join("  "));
}

await main();
