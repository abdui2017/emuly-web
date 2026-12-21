import { createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { once } from "node:events";

const MAX_BYTES = 4 * 1024 * 1024, MAX_ROWS = 10000, MAX_QUEUE = 128 * 1024;
/**
 * A reader that just connected can have no root window for a moment. Read again soon: after 300 ms with
 * no read it disconnects (UiReader.java), and the next read would meet the same problem.
 */
const ROOT_RETRY_MS = 70, ROOT_TRIES = 4;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const labels = new Set(["Sign in", "Log in", "Email", "Password", "Invalid credentials", "Loading", "Settings", "Next", "Cancel", "OK", "Back", "Save"]);
const knownLabels = new Map([...labels].map(label => [label.toLowerCase(), label]));
const roles = new Set(["Button", "Switch", "CheckBox", "ProgressBar", "RadioButton", "ImageButton", "TextView", "WebView", "SeekBar", "View"]);
const actions = new Map([["tap","tap"], ["swipe","swipe"], ["keyevent","key"], ["text","type"]]);

// No raw shell strings, key values, typed text, package names or resource ids reach the writer.
export function adbAction(args) {
  if (args[0] === "text") return "type";
  if (args[0] !== "shell" || args[1] !== "input") return;
  const kind = actions.get(args[2]);
  if (kind === "type") return kind;
  if (kind === "key") return args.length === 4 && /^\w+$/.test(args[3]) ? kind : undefined;
  if (kind && (kind === "tap" ? args.length === 5 : [7,8].includes(args.length)) &&
      args.slice(3).every(n => /^-?\d+$/.test(n))) return kind;
}

export function project(tree, targets = [], unique = new Map()) {
  const rows = [];
  for (const node of tree.nodes.slice(0, 256)) {
    const flags = node.flags ?? [];
    if (flags.includes("password") || node.class === "EditText") continue;
    const role = roles.has(node.class) ? node.class : "View";
    const label = typeof node.text === "string" && node.text.length <= 32 ?
      knownLabels.get(node.text.trim().toLowerCase()) ?? role : role;
    if (labels.has(label) && node.bounds?.length === 4) targets.push({ label, bounds: node.bounds });
    const states = ["checked","selected","disabled"].filter(flag => flags.includes(flag));
    const description = states.length ? label + " (" + states.join(", ") + ")" : label;
    rows.push(description);
    // The lookup key never becomes part of an event. Duplicate list item IDs
    // deliberately fall back to a multiset change.
    const key = JSON.stringify([tree.package, node.id, role, label]);
    unique.set(key, unique.has(key) ? null : { label, description, checked: flags.includes("checked"),
      selected: flags.includes("selected"), enabled: !flags.includes("disabled") });
  }
  return rows.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

// Multiset comparison keeps duplicate rows and ignores reorder and coordinate jitter.
function difference(a, b) {
  const counts = new Map();
  for (const label of b) counts.set(label, (counts.get(label) ?? 0) + 1);
  return a.filter(label => {
    if (!counts.get(label)) return true;
    counts.set(label, counts.get(label) - 1);
    return false;
  });
}

function updates(before, next, added, removed) {
  const result = [];
  for (const [key, row] of next) {
    const old = before.get(key);
    if (!old || !row || row.description === old.description) continue;
    const i = added.indexOf(row.description), j = removed.indexOf(old.description);
    if (i < 0 || j < 0) continue;
    added.splice(i, 1);
    removed.splice(j, 1);
    for (const field of ["checked","selected","enabled"]) {
      if (row[field] !== old[field]) result.push({ label: row.label, field, value: row[field] });
    }
  }
  return result;
}

export function diff(previous, rows, before = new Map(), next = new Map()) {
  if (!previous) return { kind: "screen", labels: rows.slice(0, 20), omitted: Math.max(0, rows.length - 20) };
  const added = difference(rows, previous), removed = difference(previous, rows);
  const updated = updates(before, next, added, removed);
  if (added.length || removed.length || updated.length) return { kind: "change", added: added.slice(0, 10), removed: removed.slice(0, 10),
    ...(updated.length ? { updated: updated.slice(0, 8) } : {}),
    omitted: Math.max(0, added.length - 10) + Math.max(0, removed.length - 10) + Math.max(0, updated.length - 8) };
}

export function createTimeline({ path, sample, clock = () => performance.now(), mode = sample ? "sampled" : "actions_only" }) {
  // The bounded array doubles as a direct sequence index. Only projected rows are retained.
  const rows = [];
  let stream, pending = "", bytes = 0, flushTimer, sealed = false, partial = false, dropped = 0;
  let anchor, base = 0, lastAction, previous, timer, dirtyAt, reading = false, nextRead = 0, lastChange;
  let gaps = 0, misses = 0, rootTries = 0, blockedUntil = 0, running, lastPicture;
  let targets = [], targetsAt = -Infinity, identities = new Map();
  const time = () => Math.max(rows.at(-1)?.t_s ?? 0, Math.round(base + clock() - anchor) / 1000);
  const fail = () => { partial = true; sealed = true; clearTimeout(timer); clearTimeout(flushTimer); };
  function flush() {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (pending && !stream.destroyed) stream.write(pending);
    pending = "";
  }
  function index(row) {
    rows.push(row);
    if (row.kind === "change") lastChange = row;
    if (row.kind === "gap") gaps++;
    if (row.kind === "gap" || row.omitted) partial = true;
  }
  function append(event) {
    if (sealed || anchor === undefined) return;
    const row = { seq: rows.length + 1, t_s: time(), ...event };
    const line = JSON.stringify(row) + "\n";
    const size = Buffer.byteLength(line);
    if (event.reason !== "storage_limit" && (rows.length >= MAX_ROWS - 1 || size > 2048 ||
        bytes + size > MAX_BYTES - 256 || stream.writableLength + pending.length + size > MAX_QUEUE - 256)) {
      dropped++;
      gap("storage_limit");
      fail();
      return;
    }
    bytes += size;
    index(row);
    pending += line;
    if (pending.length >= 32768) flush();
    else flushTimer ??= setTimeout(flush, 250);
    return row;
  }
  function gap(reason) {
    misses++;
    previous = lastAction = undefined;
    targets = [];
    if (rows.at(-1)?.reason !== reason) append({ kind: "gap", reason });
  }
  async function observe() {
    timer = dirtyAt = undefined;
    reading = true;
    nextRead = clock() + 250;
    const action = lastAction;
    try {
      const tree = await sample();
      if (sealed) return;
      if (tree.nodes.length > 256) partial = true;
      rootTries = 0;
      targets = [];
      const unique = new Map();
      const next = project(tree, targets, unique);
      targetsAt = clock();
      const event = diff(previous, next, identities, unique);
      identities = unique;
      previous = next;
      if (event) {
        if (action && action === lastAction && time() - action.t_s <= 5) {
          event.after = action.seq;
          event.action = action.action;
        }
        append(event);
      }
    } catch (error) {
      if (sealed) return;
      // Look again even if Android has already stopped sending frames.
      const noRoot = error?.message === "UI reader: IllegalStateException";
      if (noRoot && ++rootTries < ROOT_TRIES) {
        dirtyAt ??= clock();
        return;
      }
      rootTries = 0;
      gap(noRoot ? "no_window" : error?.reason === "accessibility" ? "accessibility" : "reader_busy");
      nextRead = blockedUntil = clock() + 1000;
    } finally {
      reading = false;
      if (rootTries && !sealed) schedule(ROOT_RETRY_MS);
      else if (dirtyAt !== undefined) dirty();
    }
  }
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(() => { running = observe(); }, Math.max(0, ms));
  }
  function dirty() {
    if (!sample || sealed || anchor === undefined) return;
    dirtyAt ??= clock();
    if (reading || rootTries) return; // A retry has its own, shorter time.
    schedule(Math.max(nextRead, Math.min(clock() + 120, dirtyAt + 500)) - clock());
  }
  /**
   * Call before the video ends. A change just before the stop still waits for its read, so do that read
   * now, while the video can show it. With nothing to read, or a busy reader, it returns at once.
   */
  async function settle(ms) {
    const end = clock() + ms;
    const pending = () => !sealed && (reading || dirtyAt !== undefined) && clock() >= blockedUntil && clock() < end;
    for (let last = false; pending() && !last;) {
      if (!reading) {
        if (rootTries) await wait(Math.min(ROOT_RETRY_MS, end - clock()));
        if (!pending()) return;
        if (!reading) { clearTimeout(timer); running = observe(); }
        last = true;
      }
      await Promise.race([running, wait(end - clock())]);
      if (rootTries) last = false;
    }
  }
  function video(ms, picture) {
    if (sealed) return;
    if (anchor === undefined) {
      stream = createWriteStream(path, { flags: "wx", mode: 0o600 });
      stream.on("error", fail);
    } else if (Math.abs(base + clock() - anchor - ms) > 500) gap("clock_shift");
    base = ms;
    anchor = clock();
    if (picture === undefined || picture !== lastPicture) dirty();
    lastPicture = picture;
  }
  function targetAt(point) {
    if (!point || clock() - targetsAt > 1000) return;
    const [x, y] = point;
    const matches = targets.filter(({ bounds: [l,t,r,b] }) => x >= l && x < r && y >= t && y < b);
    return matches.length === 1 ? matches[0].label : undefined;
  }
  function action(kind, source = "adb", point) {
    if (!["tap","swipe","key","type","touch"].includes(kind)) return;
    const target = targetAt(point);
    targets = [];
    lastAction = append({ kind: "action", action: kind, source, ...(target ? { target } : {}) });
    dirty();
  }
  async function finish() {
    sealed = true;
    identities.clear();
    targets = [];
    clearTimeout(timer);
    if (!stream) { partial = true; return; }
    if (reading || dirtyAt !== undefined) partial = true;
    flush();
    if (stream.closed) return;
    const timeout = setTimeout(() => { fail(); stream.destroy(); }, 150);
    try {
      const closed = once(stream, "close");
      stream.end();
      await closed;
    } catch { fail(); }
    finally { clearTimeout(timeout); }
  }
  function trim(ms) {
    while (rows.length && rows.at(-1).t_s * 1000 > ms + 0.001) {
      if (rows.pop().kind === "gap") gaps--;
      partial = true;
      dropped++;
    }
    if (lastChange?.seq > rows.length) lastChange = rows.findLast(row => row.kind === "change");
  }
  async function restore(meta, ms) {
    sealed = true;
    partial = meta.coverage !== "ok";
    misses = meta.misses ?? 0;
    dropped = meta.dropped ?? 0;
    let file;
    try {
      file = await open(path, "r");
      if ((await file.stat()).size > MAX_BYTES) return fail();
      const lines = (await file.readFile("utf8")).split("\n");
      if (lines.pop()) partial = true;
      for (const line of lines) {
        const row = JSON.parse(line);
        if (!validRow(row, rows) || Buffer.byteLength(line) > 2048 || rows.length >= MAX_ROWS) return fail();
        index(row);
      }
      if (rows.length !== meta.event_count) partial = true;
    } catch { fail(); }
    finally { await file?.close(); trim(ms); }
  }
  function status() {
    return { version: 1, mode, coverage: partial ? rows.length ? "partial" : "unavailable" : "ok", event_count: rows.length, gaps, misses, dropped };
  }
  function page(after, limit, cap) {
    const events = [];
    const result = { ...status(), events, next_after: null };
    if (lastChange && lastChange.seq > after) result.last_change = lastChange;
    for (const row of rows.slice(after, after + limit)) {
      events.push(row);
      result.next_after = row.seq < rows.length ? row.seq : null;
      if (Buffer.byteLength(JSON.stringify(result)) > cap) {
        events.pop();
        result.next_after = events.at(-1).seq;
        break;
      }
    }
    if (result.next_after === null) delete result.last_change;
    return result;
  }
  return { video, action, settle, finish, restore, trim, status, page, event: seq => rows[seq - 1] };
}

function validRow(row, rows) {
  if (row.seq !== rows.length + 1 || !Number.isFinite(row.t_s) || row.t_s < (rows.at(-1)?.t_s ?? 0)) return false;
  if (row.after !== undefined && (!Number.isSafeInteger(row.after) || rows[row.after - 1]?.kind !== "action")) return false;
  const safe = value => typeof value === "string" && (roles.has(value.split(" (")[0]) || labels.has(value.split(" (")[0])) &&
    /^[a-zA-Z ]+(?: \((?:checked|selected|disabled)(?:, (?:checked|selected|disabled)){0,2}\))?$/.test(value);
  const fields = { screen: ["labels"], change: ["added","removed"], gap: ["reason"], action: ["source"] };
  if (typeof row.kind !== "string" || !Object.hasOwn(fields, row.kind)) return false;
  if (row.target !== undefined && (row.kind !== "action" || !labels.has(row.target))) return false;
  if (row.updated !== undefined && (row.kind !== "change" || !Array.isArray(row.updated) ||
      !row.updated.every(update => Object.keys(update).length === 3 && safe(update.label) &&
        ["enabled","checked","selected"].includes(update.field) && typeof update.value === "boolean"))) return false;
  const keys = ["seq","kind","t_s","after","action","target","omitted","updated", ...fields[row.kind]];
  return Object.keys(row).every(key => keys.includes(key)) &&
    (row.omitted === undefined || Number.isSafeInteger(row.omitted)) &&
    (row.action === undefined || ["type","tap","key","swipe","touch"].includes(row.action)) &&
    (row.after === undefined || Number.isSafeInteger(row.after)) &&
    fields[row.kind].every(key => key === "source" ? ["adb","stream"].includes(row.source) :
      key === "reason" ? ["reader_busy","clock_shift","storage_limit","no_window","accessibility"].includes(row.reason) : Array.isArray(row[key]) && row[key].every(safe));
}
