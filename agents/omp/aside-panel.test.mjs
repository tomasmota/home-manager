import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { panel } from "./aside/panel.ts";

const item = { id: 2, title: "A note", why: "An explanation", body: "private\n' $(not-a-command)" };
const view = {
  status: "idle", enabled: true, goal: "Private goal", pinned: false, takeaway: "", changed: "", open: "", updatedAt: "",
  topics: [{ ...item, id: 1, title: "Topic", sources: ["página"] }], items: [item],
  sources: [{ key: "página", kind: "answer", title: "Answer", at: "" }],
  kept: [{ ...item, origin: "other" }], origin: "here", undo: "An older note", library: false,
};

// Only the Tern CLI is substituted. The peer talks to the actual private Unix socket.
function fixture(t, command = () => '{"block":42}') {
  const env = process.env;
  process.env = { TERN_PANE: "41", TERN_WINDOW_KEY: "test-window" };
  const events = new EventEmitter();
  const calls = [], actions = [];
  let exits = 0;
  const host = panel(action => actions.push(action), () => {
    exits++;
    events.emit("closed");
  }, async (args, signal) => {
    calls.push(args);
    if (args[0] === "split") events.emit("split", args.at(-1), signal);
    return command(args, signal);
  });
  t.after(() => {
    process.env = env;
    host.close();
  });
  function start(initial = view) {
    const split = once(events, "split");
    return { split, ready: host.open(initial) };
  }
  return { host, start, calls, actions, events, get exits() { return exits; } };
}

async function reader(t, path) {
  const socket = createConnection(path);
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  await once(socket, "connect");
  return {
    socket,
    async next() {
      const { value, done } = await lines.next();
      assert.equal(done, false, "reader lost its connection");
      return JSON.parse(value);
    },
    send(revision, action) { socket.write(JSON.stringify({ revision, action }) + "\n"); },
  };
}

test("only a connected reader gets the latest view; reopening reuses the anchored split", async t => {
  const f = fixture(t);
  f.host.update(view);
  process.env.TERN_PANE = "@focused";
  await assert.rejects(f.host.open(view), /requires a Tern pane/);
  process.env.TERN_PANE = "41";
  const { split, ready } = f.start();
  let opened = false;
  const first = ready.then(() => { opened = true; });
  const [path] = await split;
  const script = fileURLToPath(new URL("./aside/reader.py", import.meta.url));
  assert.deepEqual(f.calls, [["split", "41", "right", "--cwd", dirname(script), "--json", "--",
    "uv", "run", "--no-project", "--script", script, path]]);
  assert.equal(dirname(dirname(path)), "/tmp");
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dirname(path)), [basename(path)]);
  assert.ok(statSync(path).isSocket());
  const second = f.host.open({ ...view, library: true });
  const latest = { ...view, takeaway: "New while waiting" };
  f.host.update(latest);
  await setImmediate();
  assert.equal(opened, false);
  const client = await reader(t, path);
  await Promise.all([first, second]);
  const initial = await client.next();
  assert.equal(initial.show, true);
  assert.deepEqual(initial.view, { ...latest, library: true });
  const other = createConnection(path);
  t.after(() => other.destroy());
  await assert.rejects(once(other, "connect"), /ENOENT|ECONNREFUSED/);

  f.host.update(view);
  const update = await client.next();
  assert.ok(update.revision > initial.revision);
  assert.equal(update.show, false);
  await f.host.open(view);
  const reopened = await client.next();
  assert.ok(reopened.revision > update.revision);
  assert.equal(reopened.show, true);
  assert.equal(reopened.view.library, false);
  assert.deepEqual(f.calls.slice(1), [["focus", "--window", "test-window", "42"]]);
  const ended = once(client.socket, "close");
  f.host.close();
  f.host.update(view);
  await ended;
  assert.equal(f.exits, 0);
  assert.ok(!existsSync(dirname(path)));
});

test("stale clicks redraw, invalid requests cannot act, and fragmented UTF-8 references round-trip", async t => {
  const f = fixture(t);
  const { split, ready } = f.start();
  const [path] = await split;
  const client = await reader(t, path);
  await ready;
  const old = await client.next();
  f.host.update({ ...view, changed: "New context" });
  const current = await client.next();
  const { revision } = current;
  client.send(old.revision, { type: "hide", id: 1 });
  assert.deepEqual(await client.next(), current);
  client.socket.write("not JSON\nnull\n" + JSON.stringify({ revision, action: { type: "retry" }, command: "bad" }) + "\n");
  for (const action of [null, "pause", { type: "exec" }, { type: "goal", text: "not a prompt" },
    { type: "hide", id: 2, origin: "other" }, { type: "launch", id: 2, origin: "wrong" },
    { type: "reference", id: "2" }, { type: "source", key: "unlisted" }, { type: "keep", id: 55 },
    { type: "launch", id: 2, body: "injected" }]) client.send(revision, action);
  const source = { type: "source", key: "página" };
  const packet = Buffer.from(JSON.stringify({ revision, action: source }) + "\n");
  const at = packet.indexOf("á") + 1;
  client.socket.write(packet.subarray(0, at));
  await setImmediate();
  client.socket.write(packet.subarray(at));
  const actions = [{ type: "reference", id: 1 }, { type: "ask", id: 2 }, { type: "keep", id: 2, origin: "other" },
    { type: "launch", id: 2, origin: "other" }, { type: "hide", id: 2 }, { type: "undo" },
    { type: "retry" }, { type: "goal" }, { type: "pause" }];
  for (const action of actions) client.send(revision, action);
  client.send(old.revision, { type: "pause" });
  assert.deepEqual(await client.next(), current);
  assert.deepEqual(f.actions, [source, ...actions]);
  const closed = once(f.events, "closed");
  client.socket.write("x".repeat(8192));
  await closed;
  assert.ok(!existsSync(dirname(path)));
  assert.equal(f.exits, 1);
});

test("a connection without a valid split receipt receives no chat; a fresh open can recover", async t => {
  const receipt = Promise.withResolvers();
  let first = true;
  const f = fixture(t, () => first ? receipt.promise : '{"block":22}');
  const attempt = f.start();
  const failed = assert.rejects(attempt.ready, /did not confirm/);
  const [path] = await attempt.split;
  const early = await reader(t, path);
  const ended = once(early.socket, "close");
  receipt.resolve('{"block":"@focused"}');
  await Promise.all([failed, ended]);
  assert.equal(early.socket.bytesRead, 0);
  assert.ok(!existsSync(dirname(path)));
  first = false;
  const fresh = f.start();
  const [next] = await fresh.split;
  const client = await reader(t, next);
  await fresh.ready;
  assert.deepEqual((await client.next()).view, view);
  const closed = once(f.events, "closed");
  client.socket.end();
  await closed;
  assert.equal(f.exits, 1);
  assert.ok(!existsSync(dirname(next)));
});

test("closing mid-launch invalidates late callbacks without taking down a replacement", async t => {
  const late = Promise.withResolvers();
  let first = true;
  const f = fixture(t, () => first ? late.promise : '{"block":42}');
  const attempt = f.start();
  const aborted = assert.rejects(attempt.ready, { name: "AbortError" });
  const [path, signal] = await attempt.split;
  f.host.close();
  await aborted;
  assert.ok(signal.aborted);
  assert.ok(!existsSync(dirname(path)));
  first = false;
  const next = f.start();
  const [replacement] = await next.split;
  const client = await reader(t, replacement);
  await next.ready;
  await client.next();
  late.reject(new Error("old split"));
  await setImmediate();
  f.host.update({ ...view, goal: "Still connected" });
  assert.equal((await client.next()).view.goal, "Still connected");
  assert.equal(f.exits, 0);
});

test("a split that never connects expires and releases the private listener", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const { split, ready } = f.start();
  const failed = assert.rejects(ready, /did not connect/);
  const [path] = await split;
  t.mock.timers.tick(60_000);
  await failed;
  assert.ok(!existsSync(dirname(path)));
  assert.equal(f.calls.length, 1);
});
