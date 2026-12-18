import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinksNotifier, linksSummary } from "../../phone/runner/links-notifier.mjs";

type View = { seq: number; links: unknown[]; egress: Record<string, unknown> };
const direct = { mode: "direct", port: null, lock: false, laptop_connected: null, udp: "open" };

async function folder(t: { after(callback: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "links-notifier-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "sub", "links-state.json");
}

test("linksSummary uses the panel's open rule and keeps only panel fields", () => {
  const summary = linksSummary({ links: [
    { port: 3000, route: "ssh", listening: true, relay_connected: false, created_at: "x", applied: true },
    { port: 4000, route: "relay", listening: true, relay_connected: false },
  ] }, { mode: "laptop", port: 5000, lock: true, laptop_connected: false, udp: "blocked", since: "x", dns: "laptop" });
  assert.deepEqual(summary, { links: [{ port: 3000, route: "ssh", open: true }, { port: 4000, route: "relay", open: false }],
    egress: { mode: "laptop", port: 5000, lock: true, laptop_connected: false, udp: "blocked" } });
});

test("sends only when the summary changed, with a rising seq kept on disk", async t => {
  const file = await folder(t);
  let state = { links: [], egress: direct };
  const sent: View[] = [];
  const notifier = createLinksNotifier({ file, read: async () => state, send: async (view: View) => { sent.push(view); } });
  t.after(() => notifier.stop());
  await notifier.check();
  await notifier.check();
  await notifier.idle();
  assert.deepEqual(sent.map(view => view.seq), [1]);
  state = { links: [{ port: 3000, route: "ssh", open: false }] as never, egress: direct };
  await notifier.check();
  await notifier.idle();
  assert.deepEqual(sent.map(view => view.seq), [1, 2]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { seq: 2 });

  // A restart reads seq from disk and sends its first summary even when it is the same.
  const again: View[] = [];
  const restarted = createLinksNotifier({ file, read: async () => state, send: async (view: View) => { again.push(view); } });
  t.after(() => restarted.stop());
  await restarted.check();
  await restarted.idle();
  assert.deepEqual(again.map(view => view.seq), [3]);
});

test("a failed counter write cannot publish a sequence the next runner will reuse", async t => {
  const file = await folder(t);
  const sent: View[] = [];
  let open = false;
  const start = () => createLinksNotifier({ file,
    read: async () => ({ links: open ? [{ port: 3000, route: "ssh", open }] : [], egress: direct }),
    send: async (view: View) => { sent.push(view); return true; } });
  const first = start();
  t.after(() => first.stop());
  await first.check();
  await first.idle();
  await mkdir(`${file}.new`);
  open = true;
  await first.check();
  await first.idle();
  assert.equal(sent.length, 1);
  await rmdir(`${file}.new`);
  // The next tick must retry the same summary once the disk recovers.
  await first.check();
  await first.idle();
  first.stop();
  open = false;
  const restarted = start();
  t.after(() => restarted.stop());
  await restarted.check();
  await restarted.idle();
  assert.deepEqual(sent.map(view => [view.seq, view.links.length]), [[1, 0], [2, 1], [3, 0]]);
});

test("during a slow send only the newest summary waits, and the old one is marked stale", async t => {
  const file = await folder(t);
  let port = 3000;
  const sent: number[] = [];
  const staleSeen: boolean[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const notifier = createLinksNotifier({ file, read: async () => ({ links: [{ port, route: "ssh", open: true }], egress: direct }),
    send: async (view: View, isStale: () => boolean) => {
      sent.push(view.seq);
      if (view.seq === 1) { await blocked; staleSeen.push(isStale()); }
    } });
  t.after(() => notifier.stop());
  await notifier.check();
  for (const next of [3001, 3002, 3003]) { port = next; await notifier.check(); }
  release();
  await notifier.idle();
  assert.deepEqual(sent, [1, 4]);
  assert.deepEqual(staleSeen, [true]);
});

test("a failed read or send never throws", async t => {
  const file = await folder(t);
  const notifier = createLinksNotifier({ file, read: async () => { throw new Error("adb down"); }, send: async () => { throw new Error("x"); } });
  t.after(() => notifier.stop());
  await notifier.check();
  await notifier.idle();
});

test("a state that failed to send goes again after resendMs, and a sent one does not", async t => {
  const file = await folder(t);
  let clock = 0, ok = false;
  const sent: View[] = [];
  const notifier = createLinksNotifier({ file, resendMs: 300_000, now: () => clock, read: async () => ({ links: [], egress: direct }),
    send: async (view: View) => { sent.push(view); return ok; } });
  t.after(() => notifier.stop());
  await notifier.check(); await notifier.idle();
  clock = 299_999; await notifier.check(); await notifier.idle();
  assert.equal(sent.length, 1, "no resend before resendMs");
  ok = true; clock = 300_000; await notifier.check(); await notifier.idle();
  assert.equal(sent.length, 2, "resend after resendMs");
  assert.ok(sent[1]!.seq > sent[0]!.seq);
  clock = 900_000; await notifier.check(); await notifier.idle();
  assert.equal(sent.length, 2, "a delivered state is not sent again");
});
