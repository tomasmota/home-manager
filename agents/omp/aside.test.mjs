import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { keptStore } from "./aside/kept.ts";
import { install } from "./aside/session.ts";

const first = "019401ab-1234-7000-8000-000000000001", second = "019401ab-1234-7000-8000-000000000002";
const original = [
  { id: 1, title: "Throw", why: "Move between panes", body: "Use a **single pane** and return to the source draft." },
  { id: 2, title: "Harpoon", why: "Keep positions stable", body: "Choose four fixed directions." },
  { id: 3, title: "Black Box", why: "Rehearse events", body: "Replay the original incident on a simulator." },
];
const legacy = data => ({ type: "custom", customType: "dev.tomasmota.aside", data });
const offer = ideas => legacy({ type: "offer", ideas });
const user = content => ({ type: "message", message: { role: "user", content } });
const answer = text => ({
  type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
});
const opening = [user("Why are library returns so slow?"), answer("Let's compare each step at the counter.")];

// Exercise the real session, journal replay and debounce. Only the editor, pane and provider are external.
async function host(t, { history = [], seed, kind = "main" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "overview-chats-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const sessions = new Map([[first, []], [second, []]]), hooks = {}, commands = {}, timers = new Set();
  const calls = [], notices = [], launches = [];
  let current = first, serial = 0, idle = true, draft = "", tools = ["read", "overview"];
  let widget, decorate, view, act, closed;
  const branch = () => sessions.get(current);
  function append(entry) {
    const id = (++serial).toString(16).padStart(8, "0");
    const timestamp = new Date(Date.UTC(2025, 0, 1, 0, 0, serial)).toISOString();
    branch().push({ id, parentId: branch().at(-1)?.id ?? null, timestamp, ...entry });
  }
  history.forEach(append);
  const ctx = {
    cwd: root, hasUI: true, agent: { kind }, isIdle: () => idle,
    sessionManager: { getBranch: () => branch().slice(), getSessionId: () => current },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimer(fn) { timers.delete(fn); },
    ui: {
      composer: { addDecorator(fn) { decorate = fn; return () => { decorate = undefined; }; } },
      setWidget(_key, factory) { widget = factory?.()(); },
      getEditorText: () => draft, pasteToEditor(text) { draft += text; },
      notify(text) { notices.push(text); },
    },
  };
  const lookup = install({
    registerCommand(name, def) { commands[name] = def; },
    on(name, fn) { hooks[name] = fn; },
    appendEntry(customType, data) { append({ type: "custom", customType, data: structuredClone(data) }); },
    getActiveTools: () => tools, setActiveTools(next) { tools = next; },
  }, {
    native: () => true, store: keptStore(root),
    takeIdea() { const selected = seed; seed = undefined; return selected; },
    async openIdea(item, cwd) { launches.push({ item, cwd }); },
    render: (state, open) => ({ state, open }),
    panel(action, onClose) {
      act = action;
      closed = onClose;
      return {
        async open(next) { view = next; },
        update(next) { if (view) view = next; },
        close() { view = undefined; },
      };
    },
    curate(_ctx, input, signal) {
      const job = Promise.withResolvers();
      calls.push({ input, signal, resolve: job.resolve, reject: job.reject });
      return job.promise; // Deliberately allow an uncooperative provider to finish after cancellation.
    },
  });
  const emit = (name, event = {}) => hooks[name]?.(event, ctx);
  const prompt = prompt => emit("before_agent_start", { reason: "prompt", prompt, systemPrompt: [] });
  function start(text) {
    prompt(text);
    idle = false;
    append(user(text));
    return emit("agent_start");
  }
  function finish(text, willContinue = false, timestamp) {
    const entry = answer(text);
    if (timestamp !== undefined) entry.timestamp = timestamp;
    append(entry);
    idle = !willContinue;
    return emit("agent_end", { messages: [entry.message], willContinue });
  }
  await emit("session_start");
  t.after(() => emit("session_shutdown"));
  return {
    ctx, calls, notices, launches, branch, append, emit, prompt, start, finish,
    tools: () => tools, widget: () => widget?.state, open: () => widget.open(), view: () => view,
    act: action => act(action), close() { view = undefined; closed(); },
    read: params => lookup(params, ctx), cmd: (args = "") => commands.overview.handler(args, ctx),
    input: text => emit("input", { source: "interactive", text }),
    type: text => { draft = text; }, draft: () => draft, marks: () => decorate(draft),
    async turn(text, response) { await start(text); await finish(response); },
    async tick() {
      for (const fn of [...timers]) if (timers.delete(fn)) fn();
      await setImmediate();
    },
    switch(id) { current = id; draft = ""; idle = true; return emit("session_switch", { reason: "resume" }); },
  };
}

async function complete({ input, resolve }, changes = {}) {
  const summary = {
    goal: "Choose the next trial for the returns desk.",
    takeaway: "The delay starts after scanning.", changed: "The scanner is no longer a suspect.",
    open: "Investigate: compare the print queue and the receipt format.",
    topics: [{
      id: input.previous?.topics[0]?.id ?? input.nextId, title: "Investigate",
      why: "Check the print queue and receipt format before replacing hardware.",
      body: "Measure **queue latency** and time a shorter receipt.", sources: [input.sources.at(-1).key],
    }],
    ...changes,
  };
  resolve(summary);
  await setImmediate();
  return summary;
}

test("a quiet chat, a lookup and the saved library never opt in; opening on an empty chat waits for material", async t => {
  const h = await host(t);
  await h.turn("What is the queue?", "Jobs waiting for a printer.");
  assert.equal(h.widget(), undefined);
  await h.turn("How long?", "Two minutes.");
  assert.equal(h.widget().enabled, false);
  assert.equal(h.view(), undefined);
  const before = h.branch().length;
  h.read({ query: "printer" });
  await h.cmd("kept");
  assert.equal(h.view().library, true);
  assert.equal(h.view().enabled, false);
  await h.tick();
  assert.equal(h.calls.length, 0);
  assert.equal(h.branch().length, before);
  await h.switch(second);
  await h.cmd();
  await h.tick();
  assert.equal(h.calls.length, 0);
  await h.turn("What happened?", "A receipt was delayed.");
  await h.tick();
  assert.equal(h.calls.length, 1);
  await h.cmd("off");
  assert.ok(h.calls[0].signal.aborted);
  assert.equal(h.view(), undefined);
  await h.turn("Next job?", "Also delayed.");
  await h.tick();
  assert.equal(h.calls.length, 1);
});

test("one read-only query selects the index, a search or a legacy original without opening Overview", async t => {
  const link = "https://example.org/pane-notes";
  const note = { ...original[0], body: `${original[0].body} [Sketch](${link})` };
  const h = await host(t, { history: [offer([note, ...original.slice(1)])] });
  const before = structuredClone(h.branch());
  const index = h.read({ query: "index" });
  assert.deepEqual(JSON.parse(index).items, original.map(({ id, title }) => ({ id, title })));
  const search = h.read({ i: "Finding pane ideas", query: "between panes" });
  assert.deepEqual(JSON.parse(search).matches.map(item => item.id), [1]);
  for (const result of [index, search]) {
    assert.ok(!result.includes(note.body));
    assert.ok(!result.includes(link));
  }
  const detail = h.read({ i: "Reading requested overview item", query: "1" });
  assert.equal(JSON.parse(detail).item.body, note.body);
  assert.equal(JSON.parse(h.read({ query: "#3" })).item.body, original[2].body);
  assert.equal(JSON.parse(h.read({ query: "999" })).item, null);
  assert.deepEqual(JSON.parse(h.read({ query: "unknown phrase" })).matches, []);
  for (const request of [
    undefined, null, {}, { id: 1 }, { query: "1", id: 1 }, { query: 1 }, { query: "" }, { query: "  " },
    { query: "0" }, { query: "-1" }, { query: "1.5" }, { query: "#oops" }, { query: "9007199254740992" },
    { query: "1", action: "hide" }, { query: "index", enabled: true }, { query: "index", i: { action: "undo" } },
  ]) assert.throws(() => h.read(request), /read-only/);
  await h.tick();
  assert.equal(h.widget().enabled, false);
  assert.equal(h.view(), undefined);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.branch(), before);
});

test("a clarified opening survives a detour and 24 old notes; one named group links back to six originals", async t => {
  const notes = Array.from({ length: 24 }, (_, i) => ({
    id: i + 1, title: `Counter ${i + 1}`, why: "Time each step", body: `Receipt took ${i + 30} seconds after scanning.`,
  }));
  const clarify = "Choose a trial for faster returns, not a new reporting system.";
  const detour = "How do I zoom this chart on my tablet?";
  const history = [...opening, user(clarify), answer("Here are the timings."),
    offer(notes.slice(0, 12)), offer(notes.slice(12)), user(detour), answer("Pinch to zoom.")];
  const h = await host(t, { history });
  await h.tick();
  assert.equal(h.calls.length, 0);
  await h.open();
  await h.tick();
  const [job] = h.calls;
  const { sources, nextId } = job.input;
  assert.deepEqual(sources.filter(s => s.kind === "user").map(s => s.text), [opening[0].message.content, clarify, detour]);
  assert.equal(sources.at(-1).text, "Pinch to zoom.");
  const evidence = sources.filter(s => s.kind === "note");
  assert.equal(new Set(evidence.map(s => s.key)).size, 24);
  assert.ok(nextId > 24);
  const keys = evidence.slice(0, 6).map(s => s.key);
  const group = { id: nextId, title: "Investigate", why: "Compare print queues and receipt templates.",
    body: "Time a **short receipt** on each queue.", sources: keys };
  const summary = await complete(job, { topics: [group, {
    id: nextId + 1, title: "Training", why: "Prepare the staff.", body: "Schedule a walkthrough.", sources: [sources[1].key],
  }] });
  assert.equal(h.view().goal, summary.goal);
  assert.deepEqual(h.view().topics.map(item => item.title), ["Investigate", "Training"]);
  assert.deepEqual(h.view().topics[0].sources, keys);
  assert.ok(h.view().sources.every(s => !("text" in s)));
  h.act({ type: "source", key: keys[0] });
  assert.ok(h.view().reading.text.includes(notes[0].body));
  assert.doesNotMatch(JSON.stringify(h.branch().slice(history.length)), /Pinch to zoom|Receipt took 30 seconds/);

  const before = h.branch().length;
  assert.ok(h.read({ query: "index" }).includes(summary.open));
  const result = h.read({ query: "Investigate" });
  assert.match(result, /Investigate/);
  assert.doesNotMatch(result, /Training|walkthrough/);
  const detail = h.read({ query: String(group.id) });
  assert.ok(detail.includes(group.body));
  assert.ok(detail.includes(notes[0].body));
  assert.throws(() => h.read({ action: "hide", id: group.id }));
  assert.equal(h.prompt("Do the other Investigate ones."), undefined);
  assert.equal(h.branch().length, before);
  h.close();
  await h.cmd();
  await h.tick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.view().takeaway, summary.takeaway);
});

test("refresh waits for the settled answer, keeps the last good brief on error and retries without leaking provider details", async t => {
  const h = await host(t, { history: opening });
  await h.cmd();
  await h.tick();
  const summary = await complete(h.calls[0]);
  assert.equal(h.view().fresh, true);
  const updatedAt = h.view().updatedAt;
  await h.start("Does changing the receipt help?");
  await h.finish("Checking the print queue.", true);
  await h.tick();
  assert.equal(h.calls.length, 1);
  await h.finish("The short receipt cleared immediately.", false, updatedAt);
  await h.tick();
  const refresh = h.calls[1];
  assert.equal(refresh.input.previous.through, h.calls[0].input.sources.at(-1).key);
  assert.equal(refresh.input.sources.at(-1).text, "The short receipt cleared immediately.");
  assert.equal(h.view().status, "updating");
  assert.equal(h.view().takeaway, summary.takeaway);
  refresh.reject(new Error("private-provider-details"));
  await setImmediate();
  assert.equal(h.view().status, "error");
  assert.equal(h.view().takeaway, summary.takeaway);
  assert.equal(h.view().fresh, false);
  const index = h.read({ query: "index" });
  assert.match(index, /error/i);
  assert.doesNotMatch(JSON.stringify([h.view(), h.notices, index]), /private-provider-details/);
  h.act({ type: "retry" });
  await h.tick();
  const latest = await complete(h.calls[2], { takeaway: "Use shorter receipts." });
  assert.equal(h.view().status, "idle");
  assert.equal(h.view().takeaway, latest.takeaway);
  assert.equal(h.view().fresh, true);
  await h.switch(second);
  await h.switch(first);
  assert.equal(h.view(), undefined);
  await h.cmd();
  await h.tick();
  assert.equal(h.view().takeaway, latest.takeaway);
  assert.equal(h.calls.length, 3);
});

test("late failure cannot mark a newer refresh failed, and a late success cannot follow a session switch", async t => {
  const h = await host(t, { history: opening });
  await h.cmd();
  await h.tick();
  await h.start("Check another desk.");
  assert.ok(h.calls[0].signal.aborted);
  await h.finish("The same problem occurred there.");
  await h.tick();
  h.calls[0].reject(new Error("old failure"));
  await setImmediate();
  assert.equal(h.view().status, "updating");
  assert.equal(h.widget().status, "updating");
  await h.switch(second);
  assert.ok(h.calls[1].signal.aborted);
  assert.equal(h.view(), undefined);
  await h.turn("Where are the new books?", "On the top shelf.");
  await h.cmd();
  await h.tick();
  await complete(h.calls[1], { takeaway: "Stale result from another chat." });
  assert.equal(h.view().status, "updating");
  assert.doesNotMatch(JSON.stringify(h.branch()), /Stale result/);
  await complete(h.calls[2], { takeaway: "Look on the top shelf." });
  assert.equal(h.view().takeaway, "Look on the top shelf.");
  await h.switch(first);
  assert.doesNotMatch(JSON.stringify(h.branch()), /Stale result|top shelf/);
});

test("the user's goal overrides a generated goal across replay; clearing it resumes inference", async t => {
  const h = await host(t, { history: opening });
  await h.cmd();
  await h.tick();
  const pinned = "Reduce the wait at the weekend desk only.";
  await h.cmd(`goal ${pinned}`);
  assert.equal(h.view().goal, pinned);
  assert.equal(h.view().pinned, true);
  assert.ok(h.calls[0].signal.aborted);
  await h.tick();
  assert.equal(h.calls[1].input.goal, pinned);
  await complete(h.calls[1]);
  await h.emit("session_tree");
  await h.cmd();
  assert.equal(h.view().goal, pinned);
  h.ctx.ui.input = async () => "";
  h.act({ type: "goal" });
  await setImmediate();
  assert.equal(h.view().pinned, false);
  await h.tick();
  assert.equal(h.calls[2].input.goal, undefined);
  const next = await complete(h.calls[2]);
  assert.equal(h.view().goal, next.goal);
});

test("hiding a topic suppresses stale summaries and references; undo survives closing, refresh and resume", async t => {
  const h = await host(t, { history: opening });
  await h.cmd();
  await h.tick();
  const { topics: [topic] } = await complete(h.calls[0]);
  await h.cmd(String(topic.id));
  const chip = h.draft();
  assert.ok(h.prompt(chip).message.content.includes(topic.body));
  h.act({ type: "hide", id: topic.id });
  assert.equal(h.view().undo, topic.title);
  assert.equal(h.view().topics.length, 0);
  assert.equal(h.prompt(chip), undefined);
  assert.doesNotMatch(h.read({ query: "index" }), /Investigate|queue latency/);
  h.close();
  await h.tick();
  const refresh = h.calls[1];
  assert.deepEqual(refresh.input.hidden.map(i => i.id), [topic.id]);
  assert.deepEqual(refresh.input.previous.topics, []);
  await complete(refresh, { open: "", topics: [] });
  await h.switch(second);
  await h.switch(first);
  await h.cmd();
  assert.equal(h.view().undo, topic.title);
  assert.equal(h.prompt(chip), undefined);
  await h.cmd("undo");
  assert.ok(h.prompt(chip).message.content.includes(topic.body));
  await h.tick();
  assert.deepEqual(h.calls[2].input.hidden, []);
});

test("reset drops prior opt-in, notes and references before the next answer", async t => {
  const h = await host(t, { history: [...opening, offer(original)] });
  await h.cmd();
  await h.tick();
  await complete(h.calls[0]);
  await h.cmd("1");
  const chip = h.draft();
  h.append({ type: "reset_boundary" });
  await h.turn("Where are the maps?", "In the atlas room.");
  await h.tick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.prompt(chip), undefined);
  await h.cmd();
  await h.tick();
  assert.deepEqual(h.calls[1].input.sources.map(s => s.text), ["Where are the maps?", "In the atlas room."]);
  assert.equal(h.calls[1].input.previous, undefined);
});

test("exact references preserve a draft and attach only the requested originals, once", async t => {
  const h = await host(t, { history: [offer(original), legacy({ type: "focus", id: 2 })] });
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
  await h.start("Go on.");
  assert.ok(h.input(h.draft()).text.includes(original[0].body));
  assert.equal(h.input(`!echo ${h.draft()}`), undefined);
  assert.equal(h.input(`/other ${h.draft()}`), undefined);
  const old = h.draft();
  await h.switch(second);
  h.append(offer([{ ...original[1], id: 1 }]));
  await h.emit("session_tree");
  assert.equal(h.prompt(old), undefined);
});

test("side questions leave commands and unsent drafts intact; /btw cannot expand a hidden note", async t => {
  const h = await host(t, { history: [offer(original)] });
  await h.cmd();
  h.type("!echo ");
  h.act({ type: "reference", id: 1 });
  assert.equal(h.draft(), "!echo ");
  h.type("unsent");
  h.act({ type: "ask", id: 1 });
  assert.equal(h.draft(), "unsent");
  h.type("");
  h.act({ type: "ask", id: 1 });
  assert.match(h.draft(), /^\? \[@Throw · 01\]/);
  const question = h.draft().replace(/^\?/, "/btw") + "What about mobile?";
  const expanded = h.input(question).text;
  assert.ok(expanded.includes(original[0].body));
  assert.equal(h.prompt(expanded), undefined);
  h.act({ type: "hide", id: 1 });
  assert.equal(h.input(question), undefined);
});

test("saving an old note is independent of hiding it; only the chosen keep enters another chat", async t => {
  const h = await host(t, { history: [offer(original)] });
  await h.cmd("kept");
  assert.deepEqual(h.view().kept, []);
  await h.cmd();
  h.act({ type: "keep", id: 1 });
  h.act({ type: "keep", id: 2 });
  h.act({ type: "hide", id: 1 });
  h.act({ type: "undo" });
  await h.switch(second);
  assert.equal(h.widget(), undefined);
  await h.cmd("kept");
  assert.deepEqual(h.view().kept.map(i => i.title).sort(), ["Harpoon", "Throw"]);
  assert.equal(h.prompt("Throw"), undefined);
  assert.doesNotMatch(h.read({ query: "index" }), /Throw|Harpoon/);
  h.act({ type: "reference", origin: first, id: 1 });
  const chip = h.draft();
  assert.doesNotMatch(JSON.stringify(h.branch()), /Harpoon|Black Box/);
  await h.switch(first);
  await h.switch(second);
  assert.ok(h.prompt(chip).message.content.includes(original[0].body));
  await h.cmd("kept");
  h.act({ type: "keep", origin: first, id: 1 });
  await h.switch(first);
  await h.cmd("kept");
  assert.deepEqual(h.view().kept.map(i => i.title), ["Harpoon"]);
  assert.ok(h.read({ query: "1" }).includes(original[0].body));
  await h.tick();
  assert.equal(h.calls.length, 0);
});

test("a launched note seeds an unsent draft; the subagent view hides it and cannot expand it", async t => {
  const source = await host(t, { history: [offer(original)] });
  await source.cmd();
  source.act({ type: "launch", id: 3 });
  await setImmediate();
  assert.equal(source.launches[0].cwd, source.ctx.cwd);
  assert.deepEqual(source.launches[0].item, original[2]);
  const h = await host(t, { seed: source.launches[0].item });
  assert.equal(h.draft().trim(), "[@Black Box · 03]");
  assert.ok(h.prompt(h.draft()).message.content.includes(original[2].body));
  assert.equal(h.view(), undefined);
  await h.emit("agent_view_changed", { agentId: "helper" });
  assert.equal(h.widget(), undefined);
  assert.equal(h.prompt(h.draft()), undefined);
  assert.equal(h.input(`/btw ${h.draft()}`), undefined);
  await h.emit("agent_view_changed", { agentId: undefined });
  assert.ok(h.prompt(h.draft()).message.content.includes(original[2].body));
  await h.tick();
  assert.equal(h.calls.length, 0);
  const child = await host(t, { kind: "subagent", history: [offer(original)] });
  assert.deepEqual(child.tools(), ["read"]);
  assert.throws(() => child.read({ query: "1" }), /main native Tern chat only/);
  assert.equal(child.prompt(h.draft()), undefined);
});
