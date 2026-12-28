import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { schedule } from "./aside/schedule.ts";

function host(onStatus) {
  const timers = new Set(), jobs = [], statuses = [];
  const scheduler = schedule({
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimer(fn) { timers.delete(fn); },
  }, signal => {
    const job = { signal, ...Promise.withResolvers() };
    jobs.push(job);
    return job.promise;
  }, status => {
    statuses.push(status);
    onStatus?.(status);
  });
  return {
    ...scheduler, timers, jobs, statuses,
    start() {
      assert.equal(timers.size, 1);
      const [fire] = timers;
      timers.delete(fire);
      fire();
      return jobs.at(-1);
    },
  };
}

test("bursts debounce and queued callbacks cannot start work after cancellation or reuse", async () => {
  const h = host();
  h.request();
  const [first] = h.timers;
  h.request();
  assert.equal(h.timers.size, 1);
  const [second] = h.timers;
  h.cancel();
  h.cancel();
  assert.equal(h.timers.size, 0);
  h.request();
  first();
  second();
  assert.deepEqual(h.jobs, []);
  assert.deepEqual(h.statuses, ["updating", "idle", "updating"]);
  h.start().resolve();
  await setImmediate();
  assert.equal(h.statuses.at(-1), "idle");
});

test("a superseded rejection cannot mark the replacement failed or detach its abort signal", async () => {
  const h = host();
  h.request();
  const old = h.start();
  h.request();
  assert.ok(old.signal.aborted);
  const current = h.start();
  old.reject(Error("late provider failure"));
  await setImmediate();
  assert.deepEqual(h.statuses, ["updating"]);
  h.cancel();
  assert.ok(current.signal.aborted);
  current.reject(current.signal.reason);
  await setImmediate();
  assert.deepEqual(h.statuses, ["updating", "idle"]);
});

test("late success cannot clear a newer failure, and retry recovers", async () => {
  const h = host();
  h.request();
  const old = h.start();
  h.cancel();
  h.request();
  h.start().reject(Error("unavailable"));
  await setImmediate();
  old.resolve();
  await setImmediate();
  assert.equal(h.statuses.at(-1), "error");
  h.request();
  h.start().resolve();
  await setImmediate();
  assert.deepEqual(h.statuses.slice(-3), ["error", "updating", "idle"]);
});

test("an abort listener can request a replacement before cancel returns", async () => {
  const h = host();
  h.request();
  const old = h.start();
  old.signal.addEventListener("abort", h.request, { once: true });
  h.cancel();
  assert.deepEqual(h.statuses, ["updating"]);
  old.reject(old.signal.reason);
  const fresh = h.start();
  assert.equal(fresh.signal.aborted, false);
  fresh.resolve();
  await setImmediate();
  assert.deepEqual(h.statuses, ["updating", "idle"]);
});

test("state listeners can cancel waiting work and retry synchronously on error", async () => {
  let pause = true;
  const h = host(status => {
    if (status === "updating" && pause) h.cancel();
    if (status === "error") h.request();
  });
  h.request();
  assert.equal(h.timers.size, 0);
  pause = false;
  h.request();
  h.start().reject(Error("temporary failure"));
  await setImmediate();
  assert.deepEqual(h.statuses, ["updating", "idle", "updating", "error", "updating"]);
  h.start().resolve();
  await setImmediate();
  assert.equal(h.statuses.at(-1), "idle");
});
