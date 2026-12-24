import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keptStore } from "./aside/kept.ts";
import { install } from "./aside/session.ts";

const original = [
  { title: "Throw", why: "Move between panes", body: "Use a **single pane** and return to the source draft." },
  { title: "Harpoon", why: "Keep positions stable", body: "Choose four fixed directions." },
  { title: "Black Box", why: "Rehearse events", body: "Replay the original incident on a simulator." },
];
const first = "019401ab-1234-7000-8000-000000000001", second = "019401ab-1234-7000-8000-000000000002";

// Model the conversation boundary and deliver real widget actions. No model or live Tern required.
function host(t, seed) {
  const root = mkdtempSync(join(tmpdir(), "aside-chats-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const entries = new Map([[first, []], [second, []]]), hooks = {}, timers = new Set(), notices = [];
  let current = first, widget, decorate, draft = "", command, idle = true;
  const ctx = {
    hasUI: true, agent: { kind: "main" }, isIdle: () => idle,
    sessionManager: { getEntries: () => entries.get(current), getSessionId: () => current },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimer(fn) { timers.delete(fn); },
    ui: {
      composer: { addDecorator(fn) { decorate = fn; return () => { decorate = undefined; }; } },
      setWidget(_key, factory) { widget = factory?.()(); },
      getEditorText: () => draft, pasteToEditor(text) { draft += text; },
      notify(text) { notices.push(text); },
    },
  };
  const request = install({
    registerCommand(_key, def) { command = def; },
    on(name, fn) { hooks[name] = fn; },
    appendEntry(customType, data) { entries.get(current).push({ type: "custom", customType, data }); },
  }, {
    native: () => true, render: (view, act) => ({ view, act }), store: keptStore(root),
    takeIdea() { const selected = seed; seed = undefined; return selected; },
  });
  hooks.session_start({}, ctx);
  return {
    hooks, ctx, notices, timers,
    run: params => JSON.parse(request(params, ctx)),
    act: (action, item = widget.view.selected) => widget.act(action, item),
    view: () => widget?.view, draft: () => draft, marks: () => decorate(draft),
    type: text => { draft = text; }, busy: () => { idle = false; },
    input: text => hooks.input({ source: "interactive", text }, ctx),
    prompt: prompt => hooks.before_agent_start({ reason: "prompt", prompt, systemPrompt: [] }, ctx),
    cmd: args => command.handler(args, ctx),
    switch(id) { current = id; draft = ""; hooks.session_switch({ reason: "resume" }, ctx); },
  };
}

test("an unopened sibling remains available across focus, dismissal, re-offer, rewind and resume", async t => {
  const h = host(t);
  assert.equal(h.view(), undefined);
  h.run({ action: "offer", items: original });
  h.run({ action: "focus", id: 2 });
  h.act("toggle");
  assert.equal(h.view().current.title, "Harpoon");
  assert.deepEqual(h.view().items.map(i => i.id), [1, 3]);
  h.act("read");
  assert.equal(h.view().selected.body, original[0].body);
  assert.ok(h.view().reading);
  h.act("dismiss");
  assert.equal(h.view().undo, "Throw");
  h.hooks.session_tree({}, h.ctx);
  const retry = h.run({ action: "offer", items: [{ ...original[0], title: "THROW" }, ...original, { ...original[1], title: "Another" }] });
  assert.deepEqual(retry.map(i => i.id), [2, 3, 4]);
  assert.throws(() => h.run({ action: "read", id: 1 }), /No such/);
  h.switch(second);
  assert.equal(h.view(), undefined);
  h.switch(first);
  assert.equal(h.view().current.id, 2);
  const update = h.prompt("Any other ideas?").message;
  assert.match(update.content, /Current Aside: 2.*Dismissed IDs .*: 1/);
  assert.ok(!update.content.includes("Throw"));
  assert.equal(h.prompt("And then?"), undefined);
  await h.cmd("undo");
  assert.deepEqual(h.view().items.map(i => i.id), [1, 3, 4]);
  assert.equal(h.run({ action: "read", id: 1 }).body, original[0].body);
});

test("multiple references preserve the draft and attach only the requested originals, once", async t => {
  const h = host(t);
  h.run({ action: "offer", items: original });
  h.type("Compare already typed text");
  await h.cmd("1");
  await h.cmd("3");
  assert.match(h.draft(), /^Compare already typed text /);
  assert.deepEqual(h.marks().map(m => h.draft().slice(m.from, m.to)), ["[@Throw · 01]", "[@Black Box · 03]"]);
  assert.equal(h.input(h.draft()), undefined);
  const { message } = h.prompt(h.draft() + h.draft());
  assert.equal(message.display, false);
  assert.ok(message.content.includes(original[2].body));
  assert.equal(message.content.split(original[0].body).length, 2);
  assert.ok(!message.content.includes(original[1].body));
  assert.equal(h.prompt("What else?"), undefined);
  h.busy();
  assert.ok(h.input(h.draft()).text.includes(original[0].body));
  assert.equal(h.input(`!echo ${h.draft()}`), undefined);
  assert.equal(h.input(`/other ${h.draft()}`), undefined);
  const old = h.draft();
  h.switch(second);
  h.run({ action: "offer", items: [original[1]] });
  assert.equal(h.prompt(old), undefined);
});

test("a side question never replaces a normal draft, sends itself, or leaks a dismissed idea", t => {
  const h = host(t);
  h.run({ action: "offer", items: [original[0]] });
  h.act("toggle");
  h.type("!echo ");
  h.act("reference");
  assert.equal(h.draft(), "!echo ");
  h.type("unsent");
  h.act("ask");
  assert.equal(h.draft(), "unsent");
  h.type("");
  h.act("ask");
  assert.match(h.draft(), /^\? /);
  const question = h.draft().replace(/^\?/, "/btw") + "What about mobile?";
  assert.ok(h.input(question).text.includes(original[0].body));
  h.act("toggle");
  h.act("dismiss");
  assert.equal(h.input(question), undefined);
  for (const fn of h.timers) fn();
  assert.equal(h.view(), undefined);
});

test("keeps are opt-in, survive dismissal undo and import only the chosen item into a second chat", async t => {
  const h = host(t);
  h.run({ action: "offer", items: original });
  h.act("toggle");
  h.act("keep");
  h.act("dismiss");
  await h.cmd("kept");
  assert.deepEqual(h.view().items, []);
  h.act("undo");
  h.switch(second);
  assert.equal(h.view(), undefined);
  await h.cmd("kept");
  assert.deepEqual(h.view().items.map(i => i.title), ["Throw"]);
  assert.equal(h.prompt("Throw"), undefined);
  h.act("reference");
  const draft = h.draft();
  assert.deepEqual(h.run({ action: "list" }).map(i => i.title), ["Throw"]);
  h.switch(second);
  assert.ok(h.prompt(draft).message.content.includes(original[0].body));
  await h.cmd("kept");
  h.act("keep");
  h.switch(first);
  await h.cmd("kept");
  assert.deepEqual(h.view().items, []);
  assert.equal(h.run({ action: "read", id: 1 }).title, "Throw");
});

test("the focus header is readable without losing the selected actions on return", t => {
  const h = host(t);
  h.run({ action: "offer", items: original });
  h.run({ action: "focus", id: 2 });
  h.act("toggle");
  h.act("read", h.view().current);
  assert.equal(h.view().selected.body, original[1].body);
  h.act("read");
  assert.equal(h.view().selected.id, 1);
  h.act("focus");
  assert.equal(h.view().current.id, 1);
  assert.deepEqual(h.view().items.map(i => i.id), [2, 3]);
});

test("a seeded session opens on its own idea; switching to a subagent hides it and disables references", t => {
  const h = host(t, { ...original[0], id: 7 });
  assert.equal(h.view().current.id, 7);
  assert.ok(h.prompt(h.draft()).message.content.includes(original[0].body));
  h.hooks.agent_view_changed({ agentId: "helper" });
  assert.equal(h.view(), undefined);
  assert.equal(h.prompt(h.draft()), undefined);
  h.hooks.agent_view_changed({});
  assert.equal(h.view().current.id, 7);
  const next = h.run({ action: "offer", items: [original[1]] });
  assert.deepEqual(next.map(i => i.id), [7, 8]);
});
