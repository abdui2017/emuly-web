import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { adbAction, createTimeline, diff, project } from "../../phone/runner/timeline.mjs";
import { extractFrame } from "../../phone/runner/recording-frame.mjs";

test("structural evidence omits secrets, edits and shell commands and ignores reorder", () => {
  const tree = { nodes: [
    { class: "EditText", text: "CANARY" }, { class: "Button", text: "Sign in" },
    { class: "TextView", flags: ["password"], text: "Password" },
    { class: "CANARY", text: "\x1b[31mCANARY", id: "CANARY" },
    { class: "TextView", text: "https://user:CANARY@example.com" }
  ] };
  const screen = project(tree);
  assert.deepEqual(screen, ["Sign in", "TextView", "View"]);
  assert.equal(diff(screen, project({ nodes: tree.nodes.reverse() })), undefined);
  assert.deepEqual(diff(["Switch", "Switch"], ["Switch", "Switch (checked)"]),
    { kind: "change", added: ["Switch (checked)"], removed: ["Switch"], omitted: 0 });
  assert.equal(adbAction(["shell","input tap 4 5"]), undefined);
  assert.equal(adbAction(["shell","input","text","CANARY"]), "type");
  assert.equal(adbAction(["shell","input","keyevent","4"]), "key");
});

test("capture bounds the log, preserves same-time order and survives a failed writer", async t => {
  const dir = await mkdtemp(join(tmpdir(), "timeline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "log");
  const log = createTimeline({ path, sample: undefined, clock: () => 1 });
  log.video(0);
  for (let i = 0; i < 10005; i++) log.action("tap");
  await log.finish();
  assert.equal(log.status().coverage, "partial");
  const page = log.page(0, 20, 8192);
  assert.equal(page.next_after, 20);
  assert.equal(page.events[0].t_s, 0);
  const first = await readFile(path, "utf8");
  assert.ok(first.length <= 4194304);
  const blocked = createTimeline({ path, sample: undefined });
  blocked.video(0);
  await blocked.finish();
  assert.notEqual(blocked.status().coverage, "ok");
  assert.equal(await readFile(path, "utf8"), first);
});

const decoder = ["ffmpeg","ffprobe"].every(command => spawnSync(command, ["-version"]).status === 0);
test("sparse MP4 selects the displayed frame, rejects parallel work and preserves the endpoint", { skip: !decoder }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "timeline-frame-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "fixture.mp4");
  execFileSync("ffmpeg", ["-loglevel","error","-f","lavfi","-i","testsrc2=s=96x96:r=10:d=6",
    "-vf","select=eq(n\\,0)+eq(n\\,3)+eq(n\\,59)","-fps_mode","vfr","-c:v","mpeg4","-bf","0","-video_track_timescale","90000",file]);
  const middle = extractFrame(file, 5.899, undefined);
  await assert.rejects(extractFrame(file, 0, undefined), { code: "frame_busy" });
  const result = await middle;
  assert.equal(result.time, 300);
  assert.equal((await extractFrame(file, 0, undefined)).time, 0);
  const end = await extractFrame(file, 6, undefined);
  assert.equal(end.time, 5900);
  assert.notDeepEqual(result.jpeg, end.jpeg);
});

test("sample after a tap records a delayed error and a gap breaks association", async t => {
  const dir = await mkdtemp(join(tmpdir(), "timeline-screen-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = 0;
  const states = ["Sign in", "Loading", "Invalid credentials", "", "Back"];
  const log = createTimeline({ path: join(dir, "log"), clock: () => now, sample: async () => {
    const label = states.shift();
    if (!label) throw new Error("CANARY");
    return { nodes: [{ class: "Button", text: label }] };
  } });
  for (let i = 0; i < 5; i++) {
    now = i * 1000;
    log.video(now);
    if (i === 1) log.action("tap");
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  await log.finish();
  const page = log.page(0, 20, 8192);
  assert.deepEqual(page.events.map((row: { kind: string }) => row.kind), ["screen", "action", "change", "change", "gap", "screen"]);
  assert.equal(log.event(4).after, 2);
  assert.equal(log.event(6).after, undefined);
  assert.doesNotMatch(JSON.stringify(page), /CANARY/);
});

test("unique controls report boolean updates and omit their private resource names", () => {
  const a = new Map(), b = new Map();
  const toggle = { class: "Switch", id: "CANARY", text: "Private title" };
  const before = project({ nodes: [toggle] }, [], a);
  const after = project({ nodes: [{ ...toggle, flags: ["checked"] }] }, [], b);
  const event = diff(before, after, a, b);
  assert.deepEqual(event, { kind: "change", added: [], removed: [], omitted: 0,
    updated: [{ label: "Switch", field: "checked", value: true }] });
});

test("a stop reads a change that just happened, and does not wait for a still or busy screen", async t => {
  const dir = await mkdtemp(join(tmpdir(), "timeline-settle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let label = "Loading", reads = 0, error: Error | undefined;
  const log = createTimeline({ path: join(dir, "log"), sample: async () => {
    reads++;
    await new Promise(resolve => setTimeout(resolve, 20));
    if (error) throw error;
    return { nodes: [{ class: "Button", text: label }] };
  } });
  log.video(0);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(reads, 1);
  await log.settle(250);
  assert.equal(reads, 1, "a still screen needs no read");
  label = "Invalid credentials";
  log.video(200, 1);
  await log.settle(250);
  assert.equal(reads, 2);
  assert.deepEqual(log.event(2).added, ["Invalid credentials"]);
  error = Object.assign(new Error("busy"), { reason: "busy" });
  log.video(400, 2);
  await log.settle(250);
  log.video(410, 3);
  await log.settle(250);
  assert.equal(reads, 3, "a busy reader is left alone");
  assert.equal(log.event(3).reason, "reader_busy");
  await log.finish();
});

test("a reader with no window yet is read again before it disconnects", async t => {
  const dir = await mkdtemp(join(tmpdir(), "timeline-root-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at: number[] = [];
  const log = createTimeline({ path: join(dir, "log"), sample: async () => {
    at.push(performance.now());
    if (at.length < 3) throw new Error("UI reader: IllegalStateException");
    return { nodes: [{ class: "Button", text: "Sign in" }] };
  } });
  log.video(0);
  await new Promise(resolve => setTimeout(resolve, 450));
  await log.finish();
  assert.equal(at.length, 3);
  assert.ok(at[1] - at[0] < 200 && at[2] - at[1] < 200, "each retry comes in the 300 ms before the reader disconnects");
  assert.deepEqual(log.page(0, 20, 8192).events.map((row: { kind: string }) => row.kind), ["screen"]);
});
