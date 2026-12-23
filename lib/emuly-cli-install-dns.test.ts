import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const MIB = 1024 * 1024;
const HOST = "test-phone-8791.app.github.dev";
const listen = (server: Server) => new Promise<number>(done => server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)));

/**
 * Runs `emuly install` on a network with a chosen DNS. A preload stands in for the network only: `fetch` to the phone
 * fails as `dns` says, 1.1.1.1 answers with `answer`, and node:https reaches a local "phone".
 */
async function install(sizeMiB: number, network: { dns: string; answer?: string[]; phoneStatus?: number }) {
  const directory = mkdtempSync(join(tmpdir(), "emuly-dns-"));
  const relayed: number[] = [], direct: { size: number; authorization?: string; host?: string }[] = [];
  const read = async (request: AsyncIterable<Buffer>) => { let size = 0; for await (const part of request) size += part.length; return size; };
  const phone = createServer(async (request, response) => {
    direct.push({ size: await read(request), authorization: request.headers.authorization, host: request.headers.host });
    response.writeHead(network.phoneStatus ?? 200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, exit_code: 0 }));
  });
  const emuly = createServer(async (request, response) => {
    const size = await read(request);
    const reply = (value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.url!.endsWith("/adb/upload")) return reply({ url: `https://${HOST}/adb`, headers: { authorization: "Emuly-Upload t" } });
    if (request.url!.endsWith("/content")) { relayed.push(size); return reply({}); }
    if (request.url!.endsWith("/complete")) return reply({ id: "op", stage: "succeeded" });
    if (request.url!.includes("/app-installs")) return reply({ id: "op", stage: "uploading", bytesReceived: 0, direct: { url: `https://${HOST}`, ticket: "t" } });
    response.writeHead(404).end();
  });
  const [phonePort, emulyPort] = await Promise.all([listen(phone), listen(emuly)]);
  const preload = join(directory, "network.cjs"), apk = join(directory, "app.apk");
  writeFileSync(apk, Buffer.alloc(sizeMiB * MIB, 1));
  writeFileSync(preload, `const http = require("node:http"), https = require("node:https");
const real = fetch, network = ${JSON.stringify(network)};
globalThis.fetch = async (url, init) => {
  const { hostname, searchParams } = new URL(url);
  if (hostname === "1.1.1.1") {
    console.error("ASKED " + searchParams.get("name"));
    if (!network.answer) throw new TypeError("fetch failed");
    return Response.json({ Answer: network.answer.map(data => ({ type: 1, data })) });
  }
  if (hostname !== ${JSON.stringify(HOST)}) return real(url, init);
  if (network.dns !== "ok") throw new TypeError("fetch failed", { cause: { code: network.dns } });
  return real("http://127.0.0.1:${phonePort}/", init);
};
https.request = (url, options, reply) => {
  if (options.rejectUnauthorized === false || options.checkServerIdentity) throw new Error("The certificate check is off.");
  options.lookup(new URL(url).hostname, { all: true }, (error, found) => console.error("CONNECT " + found.map(x => x.address).join()));
  return http.request({ host: "127.0.0.1", port: ${phonePort}, method: options.method, signal: options.signal,
    headers: { ...options.headers, host: new URL(url).hostname } }, reply);
};
`);
  try {
    const child = spawn(process.execPath, ["--require", preload, resolve("bin/emuly.mjs"), "install", "phone", apk],
      { env: { ...process.env, EMULY_BASE_URL: `http://127.0.0.1:${emulyPort}`, EMULY_KEY: "test-key" } });
    let stderr = "", stdout = "";
    child.stderr.on("data", data => { stderr += data; });
    child.stdout.on("data", data => { stdout += data; });
    const status = await new Promise(done => child.on("close", done));
    assert.equal(status, 0, stderr);
    const total = (sizes: number[]) => sizes.reduce((sum, size) => sum + size, 0) / MIB;
    return { route: JSON.parse(stdout).route, relayed: total(relayed), direct: total(direct.map(put => put.size)), puts: direct,
      asked: stderr.split("ASKED ").length - 1, stderr };
  } finally {
    for (const server of [phone, emuly]) { server.closeAllConnections(); server.close(); }
    rmSync(directory, { recursive: true, force: true });
  }
}

test("install: when DNS refuses the phone's address, 1.1.1.1 gives it and nothing goes through the relay", async () => {
  for (const [size, dns] of [[5, "ENOTFOUND"], [18, "EAI_AGAIN"], [18, "EAI_FAIL"]] as const) {
    const result = await install(size, { dns, answer: ["203.0.113.7"] });
    assert.deepEqual([result.direct, result.relayed, result.asked], [size, 0, 1], result.stderr);
    assert.match(result.stderr, /CONNECT 203\.0\.113\.7/);
    assert.ok(result.puts.every(put => put.host === HOST && put.authorization?.startsWith("Emuly-")));
  }
});

test("install: when 1.1.1.1 does not help, the relay takes the whole APK and 1.1.1.1 is asked once", async () => {
  for (const answer of [undefined, []]) {
    const result = await install(18, { dns: "ENOTFOUND", answer });
    assert.deepEqual([result.direct, result.relayed, result.asked], [0, 18, 1], result.stderr);
  }
  // A 5 MiB APK tries /adb/upload first, then the chunks of the Apps endpoint.
  const small = await install(5, { dns: "ENOTFOUND" });
  assert.deepEqual([small.route, small.relayed, small.asked], ["app-installs", 5, 1], small.stderr);
});

test("install: 1.1.1.1 is never asked when DNS works, or after a failure that is not DNS", async () => {
  const normal = await install(18, { dns: "ok" });
  assert.deepEqual([normal.direct, normal.relayed, normal.asked], [18, 0, 0], normal.stderr);
  const reset = await install(18, { dns: "ECONNRESET", answer: ["203.0.113.7"] });
  assert.deepEqual([reset.direct, reset.relayed, reset.asked], [0, 18, 0], reset.stderr);
});
