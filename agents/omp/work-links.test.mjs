import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
 import { displayLinks } from "./work-links/model.ts";
import { created, edit, empty, fromPrompt } from "./work-links/pins.ts";
import { install } from "./work-links/session.ts";

const jira = "https://example.atlassian.net/browse/OPS-482";
const nodes = "https://git.example.org/team/infra/nodes/-/merge_requests/127";
const policy = "https://git.example.org/team/policy/-/merge_requests/63";
const ready = { url: nodes, state: "ready", title: "Update nodes" };
const waiting = { url: policy, state: "waiting", blockers: ["Needs 1 approval"] };
const data = { ticket: { key: "OPS-482", url: jira, status: "In review", comment: "Reviewing" }, mrs: [ready, waiting] };

test("work links keep the ticket first and put merged MRs last in pin order", () => {
  const first = { url: "https://git.example.org/team/app/-/merge_requests/8", state: "merged" };
  const second = { url: "https://git.example.org/team/app/-/merge_requests/3", state: "merged" };
  const closed = { url: "https://git.example.org/team/app/-/merge_requests/5", state: "closed" };
  const mrs = Object.freeze([first, waiting, second, closed, ready]);
  assert.deepEqual([...displayLinks({ ticket: data.ticket, mrs })], [data.ticket, waiting, closed, ready, first, second]);
});

test("work links preserve pin order when all or no MRs are merged", () => {
  const merged = data.mrs.map(mr => ({ ...mr, state: "merged" }));
  for (const mrs of [merged, data.mrs]) {
    assert.deepEqual([...displayLinks({ mrs })], mrs);
  }
});

test("ignore ambiguous prompts, unrelated URLs, code and quoted keys; first clear ticket wins", () => {
  const blank = empty();
  for (const text of ["OPS-15 vs OPS-16", "UTF-8 DNS-01 SHA-256", "https://example.org/OPS-71", "```\nAUX-18\n```", "> OTHER-10", "/new OPS-123"]) {
    assert.equal(fromPrompt(blank, text), blank, text);
  }
  const pinned = fromPrompt(blank, `Please review [OPS-482](${jira}?source=recent) and ${nodes}/diffs#note_3.`);
  assert.deepEqual(pinned.ticket, { key: "OPS-482", url: jira });
  assert.deepEqual(pinned.mrs, [nodes]);
  assert.equal(fromPrompt(pinned, `Compare with OPS-118 ${policy}`), pinned);
  assert.equal(fromPrompt(pinned, "OPS-482"), pinned);
  assert.deepEqual(edit(blank, "OPS-482 mr://git.example.org/team/policy/63/diff").mrs, [policy]);
  assert.equal(edit(blank, "https://user:pass@git.example.org/group/app/-/merge_requests/1"), undefined);
  assert.equal(edit(blank, "OPS-482 OPS-19"), undefined);
  assert.equal(edit(blank, `https://git.example.org/team/${"a".repeat(2048)}/-/merge_requests/8`), undefined);
});

test("MR creation is distinguished from pasted logs, unrelated tickets and competing links", () => {
  const pins = edit(empty(), "OPS-482");
  assert.equal(created(pins, "glab mr list", policy), pins);
  assert.equal(created(pins, "glab mr create -t OTHER-9", policy), pins);
  assert.equal(created(pins, "glab mr create", `${policy}\n${nodes}`), pins);
  assert.deepEqual(created(pins, "cd dir && glab mr create -t OPS-482", `Created: ${policy}`).mrs, [policy]);
});

// Model the conversation boundary and native visibility notifications, not the renderer.
function host(read, branch = []) {
  const hooks = {}, scheduled = new Set(), listeners = new Set();
  let command, current, shown = true, id = "first", composer = "Existing draft";
  const ctx = {
    hasUI: true, agent: { kind: "main" },
    sessionManager: { getBranch: () => branch, getSessionId: () => id },
    setTimeout(fn) { scheduled.add(fn); return fn; },
    clearTimer(fn) { scheduled.delete(fn); },
    ui: {
      setWidget(_key, factory) { current = factory?.({ size: () => ({ columns: 100 }) })(); },
      getEditorText: () => composer,
      setEditorText(text) { composer = text; },
    },
  };
  install({
    on(name, fn) { hooks[name] = fn; },
    registerCommand(_name, def) { command = def; },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); },
  }, () => ({
    visible: { peek: () => shown },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  }), read, (view, act) => ({ view, act }));
  hooks.session_start({}, ctx);
  return {
    scheduled, hooks, branch, listeners, ctx,
    view: () => current?.view,
    act: (type, url) => current.act({ type, url }),
    draft: () => composer,
    input: text => hooks.input({ text, source: "interactive" }, ctx),
    command: value => command.handler(value, ctx),
    select(value) { shown = value; for (const fn of listeners) fn({ ev: "visible" }); },
    switch(next, entries) { id = next; branch = entries; hooks.session_switch({ reason: "resume" }, ctx); },
  };
}

test("discovery sticks to this branch, ignores dismissed MRs, and remembers only references", async () => {
  const h = host(async () => data);
  h.input("Check OPS-482");
  await setImmediate();
  assert.deepEqual(h.view().mrs, [ready, waiting]);
  assert.doesNotMatch(JSON.stringify(h.branch), /Reviewing|In review|Update nodes/);
  assert.equal(h.branch.at(-1).data.ticket.url, jira);
  h.act("unpin-mr", nodes);
  await setImmediate();
  assert.deepEqual(h.view().mrs, [waiting]);
  h.switch("other", []);
  assert.equal(h.view(), undefined);
  h.switch("first", h.branch);
  await setImmediate();
  assert.deepEqual(h.view().mrs, [waiting]);
  await h.command(`OPS-482 ${nodes} ${policy}`);
  await setImmediate();
  assert.deepEqual(h.view().mrs, [ready, waiting]);
  h.act("draft");
  assert.match(h.draft(), /Existing draft\n\nOPS-482 — In review/);
  assert.ok(h.draft().includes(`${nodes} — Ready to merge`));
  assert.ok(h.draft().includes(`${policy} — Needs 1 approval`));
  await h.command("clear");
  h.input("Look at OPS-482 again");
  assert.equal(h.view(), undefined);
  assert.equal(h.scheduled.size, 0);
  assert.equal(h.listeners.size, 0);
});

test("hidden chats and subagents stop polling; stale results cannot cross into another conversation", async () => {
  const pending = [];
  const h = host((pins, signal) => {
    const request = Promise.withResolvers();
    pending.push({ pins, signal, ...request });
    return request.promise;
  });
  h.input("Check OPS-482");
  h.select(false);
  assert.ok(pending[0].signal.aborted);
  h.select(true);
  pending[1].resolve(data);
  await setImmediate();
  assert.equal(h.view().ticket.status, "In review");
  assert.equal(h.scheduled.size, 1);
  h.hooks.agent_view_changed({ agentId: "helper" });
  assert.equal(h.view(), undefined);
  assert.equal(h.scheduled.size, 0);
  h.hooks.agent_view_changed({ agentId: undefined });
  h.switch("other", [{ type: "message", message: { role: "user", content: [{ type: "text", text: "Review OPS-55" }] } }]);
  assert.ok(pending[2].signal.aborted);
  assert.equal(pending[3].pins.ticket.key, "OPS-55");
  pending[2].resolve(data);
  pending[0].resolve(data);
  await setImmediate();
  assert.equal(h.view().ticket.key, "OPS-55");
  assert.deepEqual(h.view().mrs, []);
  h.hooks.session_shutdown();
  assert.ok(pending[3].signal.aborted);
  assert.equal(h.listeners.size, 0);
});

test("refresh failure preserves last-known evidence but cannot claim a green MR in a draft", async () => {
  let first = true;
  const h = host(async () => {
    if (!first) throw Error("sensitive transport error");
    first = false;
    return data;
  });
  h.input(jira);
  await setImmediate();
  await [...h.scheduled][0]();
  assert.equal(h.view().mrs[0].title, ready.title);
  assert.equal(h.view().mrs[0].state, "unknown");
  assert.equal(h.view().ticket.comment, undefined);
  assert.doesNotMatch(JSON.stringify(h.view()), /sensitive/);
  h.act("draft");
  assert.match(h.draft(), /Status not verified/);
  assert.doesNotMatch(h.draft(), /Ready to merge|In review/);
});
