import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { keptStore } from "./aside/kept.ts";
import { install } from "./aside/session.ts";

const first = "019401ab-1234-7000-8000-000000000001", second = "019401ab-1234-7000-8000-000000000002";
const user = content => ({ type: "message", message: { role: "user", content } });
const answer = text => ({
  type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
});
const offer = ideas => ({ type: "custom", customType: "dev.tomasmota.aside", data: { type: "offer", ideas } });
const notes = [
  { id: 1, title: "Meadow", why: "Support bees", body: "Plant a strip of **wildflowers**." },
  { id: 2, title: "Sundial", why: "Teach astronomy", body: "Mark the hours with stones." },
];
const ideas = [
  "1. **Canopy** — Cover the outdoor stage with canvas.",
  "2. **Cistern** — Collect rainwater for the herb garden.",
  "3. **Boardwalk** — Connect the two entrances with a raised path.",
  "4. **Map** — Print directions on recycled paper.",
  "5. **Pergola** — Grow vines over the seating area.",
  "6. **Observatory** — Host a monthly stargazing evening.",
  "7. **Nursery** — Raise seedlings in reusable pots.",
];
const garden = [user("Give me seven ideas for the community garden."), answer(ideas.join("\n"))];
const library = [user("Suggest three improvements to the library."), answer([
  "1. **Ramp** — Make the main entrance accessible.",
  "2. **Kiosk** — Allow self-service returns.",
  "3. **Catalogue** — Add a subject index.",
].join("\n"))];

// Run the actual extension hooks, branch replay, kept store and widget actions.
// Only the surrounding editor, native surface and new-session launcher are external.
async function host(t, { history = [], seed, kind = "main", native = true, hasUI = true, initial = "", launch } = {}) {
  const root = mkdtempSync(join(tmpdir(), "circle-back-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const sessions = new Map([[first, []], [second, []]]), hooks = {}, commands = {};
  const sent = [], notices = [], launches = [];
  let current = first, serial = 0, idle = true, draft = initial, tools = ["read", "circle_back"];
  let rendered, decorate, visible = true, onSurface;
  const branch = () => sessions.get(current);
  function append(entry) {
    const id = (++serial).toString(16).padStart(8, "0");
    const timestamp = new Date(Date.UTC(2025, 0, 1, 0, 0, serial)).toISOString();
    branch().push({ id, parentId: branch().at(-1)?.id ?? null, timestamp, ...entry });
  }
  history.forEach(append);
  const ctx = {
    cwd: root, hasUI, agent: { kind }, isIdle: () => idle,
    sessionManager: { getBranch: () => branch().slice(), getSessionId: () => current },
    ui: {
      composer: { addDecorator(fn) { decorate = fn; return () => { decorate = undefined; }; } },
      setWidget(_key, factory) { rendered = factory?.()(); },
      getEditorText: () => draft, pasteToEditor(text) { draft += text; },
      notify(text) { notices.push(text); },
    },
  };
  const lookup = install({
    registerCommand(name, def) { commands[name] = def; },
    on(name, fn) { hooks[name] = fn; },
    appendEntry(customType, data) { append({ type: "custom", customType, data: structuredClone(data) }); },
    getActiveTools: () => tools, setActiveTools(next) { tools = next; },
    sendMessage(message) { sent.push(message); }, sendUserMessage(message) { sent.push(message); },
  }, {
    native: () => native ? {
      visible: { peek: () => visible }, onEvent(fn) { onSurface = fn; return () => { onSurface = undefined; }; },
    } : undefined,
    store: keptStore(root),
    takeIdea() { const selected = seed; seed = undefined; return selected; },
    async openIdea(item, cwd) { launches.push({ item, cwd }); await launch?.(); },
    render: (widget, act) => ({ widget, act }),
  });
  const emit = (name, event = {}, caller = ctx) => hooks[name]?.(event, caller);
  const prompt = (prompt, caller) => emit("before_agent_start", { reason: "prompt", prompt, systemPrompt: [] }, caller);
  function start(text) {
    idle = false;
    append(user(text));
    return emit("agent_start");
  }
  function finish(text) {
    const entry = answer(text);
    append(entry);
    idle = true;
    return emit("agent_end", { messages: [entry.message], willContinue: false });
  }
  await emit("session_start");
  t.after(() => emit("session_shutdown"));
  return {
    ctx, sent, notices, launches, branch, append, emit, prompt, start, finish,
    tools: () => tools, widget: () => rendered?.widget, actions: () => rendered.act,
    act: (action, item) => rendered.act(action, item), cmd: (args = "") => commands.circle.handler(args, ctx),
    read: (request, caller = ctx) => JSON.parse(lookup(typeof request === "string" ? { query: request } : request, caller)),
    input: (text, source = "interactive") => emit("input", { source, text }),
    type: text => { draft = text; }, draft: () => draft, marks: () => decorate(draft),
    show(value) { visible = value; onSurface({ ev: "visible" }); },
    switch(id) { current = id; draft = ""; idle = true; return emit("session_switch", { reason: "resume" }); },
  };
}

test("a fresh chat stays quiet; the first settled exchange is available without a refresh or an opt-in", async t => {
  const h = await host(t);
  assert.equal(h.widget(), undefined);
  await h.cmd();
  assert.deepEqual(h.widget().points, []);
  await h.cmd();
  assert.equal(h.widget(), undefined);
  h.start("Thanks for the tour.");
  h.emit("agent_end", { messages: [], willContinue: true });
  assert.equal(h.widget(), undefined);
  h.finish("You are welcome.");
  assert.equal(h.widget().expanded, false);
  const before = structuredClone(h.branch());
  h.act("toggle");
  assert.equal(h.widget().selected.body, "You are welcome.");
  h.act("kept");
  assert.deepEqual(h.widget().points, []);
  h.act("back");
  assert.equal(h.widget().page, "home");
  h.act("toggle");
  assert.deepEqual(h.branch(), before);
  assert.deepEqual(h.launches, []);
  assert.deepEqual(h.sent, []);
});

test("a cold open recovers the first list; the tool also sees the user's choices mid-turn", async t => {
  const h = await host(t, { history: garden });
  assert.equal(h.widget().expanded, false);
  h.act("toggle");
  assert.deepEqual(h.widget().points[0].items.map(item => item.ordinal), [1, 2, 3, 4, 5, 6, 7]);
  h.act("toggle");
  h.start("Do 1 and 2, skip 3. Do 4 5 and 7 too.");
  const before = structuredClone(h.branch());
  const result = h.read({ query: "index", i: "Finding remaining garden ideas" });
  assert.match(JSON.stringify(result.suggestions[0].lead), /Observatory/);
  assert.deepEqual(h.branch(), before);
  assert.equal(h.widget().expanded, false);
  h.finish("I prepared the plan for those five changes.");
  await h.cmd();
  assert.equal(h.widget().selected.ordinal, 6);
  assert.match(h.widget().selected.body, /monthly stargazing/);
  assert.equal(h.draft(), "");
  assert.deepEqual(h.sent, []);
});

test("settling an open list selects its visible lead; search and All items retain the discussion", async t => {
  const h = await host(t, { history: garden });
  await h.cmd();
  assert.equal(h.widget().selected.body, ideas.join("\n"));
  h.start("Do 1 and 2, skip 3. Do 4 5 and 7 too.");
  h.finish("I prepared the plan for those five changes.");
  assert.equal(h.widget().selected.ordinal, 6);
  h.act("reference");
  const { message } = h.prompt(h.draft());
  assert.match(message.content, /monthly stargazing/);
  assert.doesNotMatch(message.content, /Boardwalk|Nursery/);
  assert.deepEqual(h.sent, []);

  await h.cmd("#7");
  assert.equal(h.widget().selected.state, "mentioned");
  h.act("items");
  const { group } = h.widget();
  assert.deepEqual(group.items.map(item => item.state), ["mentioned", "mentioned", "skipped", "mentioned", "mentioned", undefined, "mentioned"]);
  h.act("select", group);
  h.start("Thanks.");
  h.finish("You're welcome.");
  assert.equal(h.widget().page, "items");
  assert.equal(h.widget().selected.body, ideas.join("\n"));
});

test("All items and Back preserve the second matching number in one reply across refresh", async t => {
  const history = [user("List the routes."), answer("## North\n### 1. Lake\n### 2. Cliff\n## South\n### 1. Stream\n### 2. Port")];
  const h = await host(t, { history });
  await h.cmd("#1");
  const [north, south] = h.widget().points;
  assert.equal(north.id, south.id);
  assert.equal(north.lead.title, "Lake");
  assert.equal(south.lead.title, "Stream");
  h.act("items", south.lead);
  assert.equal(h.widget().selected.id, south.lead.id);
  h.start("Thanks.");
  h.finish("You're welcome.");
  assert.equal(h.widget().selected.id, south.lead.id);
  h.act("back");
  assert.equal(h.widget().page, "search");
  assert.equal(h.widget().selected.id, south.lead.id);
  h.act("reference");
  const { message } = h.prompt(h.draft());
  assert.match(message.content, /Stream/);
  assert.doesNotMatch(message.content, /Lake|Cliff|Port/);
  assert.deepEqual(h.sent, []);
});

test("search after compaction preserves ambiguous list numbers and opens exactly the chosen passage", async t => {
  const history = [...garden, { type: "compaction", summary: "We discussed a garden." }, ...library];
  const h = await host(t, { history });
  const before = structuredClone(h.branch());
  const { matches } = h.read({ i: "Finding item two", query: " #2 " });
  assert.equal(matches.length, 2);
  assert.deepEqual(h.read("2").matches, matches);
  assert.match(JSON.stringify(matches), /Cistern/);
  assert.match(JSON.stringify(matches), /Kiosk/);
  for (const match of matches) assert.equal(h.read(match.selector).item.id, match.id);
  for (const request of [undefined, null, {}, { query: 2 }, { query: " " }, { query: "index", i: {} },
    { query: "all", action: "hide" }, { query: "index", id: 1 }]) assert.throws(() => h.read(request), /read-only/);
  assert.equal(h.widget().expanded, false);
  for (const query of ["#2", "2"]) {
    await h.cmd(query);
    assert.equal(h.widget().page, "search");
    assert.deepEqual(h.widget().points.map(point => point.lead.ordinal), [2, 2]);
    assert.equal(h.draft(), "");
  }
  h.ctx.ui.input = async () => "rainwater";
  h.act("search");
  await setImmediate();
  const { points: [point], selected } = h.widget();
  assert.equal(h.widget().query, "rainwater");
  assert.equal(selected.ordinal, 2);
  assert.equal(h.read(`@${selected.id}`).item.body, selected.body);
  h.act("items", point);
  assert.equal(h.widget().group.items.length, 7);
  h.act("select", point.items[2]);
  h.act("read");
  assert.equal(h.widget().reading, true);
  assert.match(h.widget().selected.body, /raised path/);
  h.act("back");
  assert.equal(h.widget().reading, false);
  h.act("select", point);
  assert.equal(h.widget().selected.body, ideas.join("\n"));
  h.act("back");
  assert.equal(h.widget().page, "search");
  assert.equal(h.widget().selected.id, selected.id);
  h.act("back");
  assert.equal(h.widget().page, "home");
  assert.deepEqual(h.branch(), before);
  assert.deepEqual(h.launches, []);
  assert.deepEqual(h.sent, []);
});

test("reference appends an exact unsent chip; only its member is attached once, including while steering", async t => {
  const h = await host(t, { history: garden, initial: "Compare against my draft" });
  await h.cmd();
  const point = h.widget().points[0];
  h.act("items", point);
  const member = point.items[5];
  h.act("select", member);
  h.act("read");
  h.act("reference");
  assert.match(h.draft(), /^Compare against my draft \[@.+ · c[0-9a-z]+\] $/);
  const [mark] = h.marks();
  const chip = h.draft().slice(mark.from, mark.to);
  assert.equal(h.input(h.draft()), undefined);
  const { message } = h.prompt(h.draft() + chip);
  assert.equal(message.display, false);
  assert.equal(message.content, h.prompt(chip).message.content);
  assert.match(message.content, /monthly stargazing/);
  assert.doesNotMatch(message.content, /rainwater|Boardwalk|Nursery/);
  assert.equal(h.prompt(member.title), undefined);
  assert.equal(h.prompt(chip.replace(member.title, "Other")), undefined);
  assert.deepEqual(h.sent, []);
  assert.equal(h.branch().length, garden.length);
  h.start("Continue the sketch.");
  const steer = h.input(h.draft()).text;
  assert.match(steer, /monthly stargazing/);
  assert.equal(h.prompt(steer), undefined);
  assert.equal(h.input(h.draft(), "extension"), undefined);
  for (const prefix of ["!echo ", "$ ", "/other "]) assert.equal(h.input(prefix + chip), undefined);
  await h.switch(second);
  h.append(user("Another community garden."));
  h.append(garden[1]);
  await h.emit("session_tree");
  assert.equal(h.prompt(chip), undefined);
});

test("Ask protects existing drafts and commands; legacy chips still work for ? and /btw", async t => {
  const h = await host(t, { history: [offer(notes)] });
  await h.cmd("Meadow");
  for (const draft of ["!echo ", "  /other ", "$ cat "]) {
    h.type(draft);
    h.act("reference");
    assert.equal(h.draft(), draft);
  }
  h.type("A thought I haven't sent");
  h.act("ask");
  assert.equal(h.draft(), "A thought I haven't sent");
  h.type("");
  h.act("ask");
  assert.equal(h.draft(), "? [@Meadow · 01] ");
  const question = h.draft().replace(/^\?/, "/btw") + "What about spring?";
  for (const text of [question, h.draft()]) {
    const { text: expanded } = h.input(text);
    assert.ok(expanded.includes(notes[0].body));
    assert.ok(!expanded.includes(notes[1].body));
    assert.equal(h.prompt(expanded), undefined);
  }
  await h.cmd("Meadow");
  h.type("/btw Compare");
  h.act("ask");
  assert.equal(h.draft(), "/btw Compare [@Meadow · 01] ");
  await h.cmd("Meadow");
  h.act("hide");
  assert.equal(h.input(question), undefined);
  assert.deepEqual(h.sent, []);
});

test("hide revokes older controls, chips and group excerpts; undo survives resume and a second hide", async t => {
  const h = await host(t, { history: garden });
  await h.cmd("rainwater");
  const { points: [point], selected } = h.widget();
  h.act("reference");
  const chip = h.draft();
  h.type("");
  await h.cmd("rainwater");
  const stale = h.actions();
  h.act("hide");
  stale("undo");
  stale("reference", selected);
  assert.equal(h.draft(), "");
  assert.equal(h.widget().undo, selected.title);
  assert.equal(h.prompt(chip), undefined);
  assert.equal(h.read(`@${selected.id}`).item, null);
  assert.doesNotMatch(JSON.stringify(h.read(`@${point.id}`)), /rainwater/);
  await h.switch(second);
  await h.switch(first);
  assert.equal(h.prompt(chip), undefined);
  await h.cmd();
  assert.equal(h.widget().undo, selected.title);
  h.act("undo");
  assert.match(h.prompt(chip).message.content, /rainwater/);
  await h.cmd("rainwater");
  h.act("hide");
  await h.cmd("undo");
  assert.match(h.prompt(chip).message.content, /rainwater/);
});

test("a reset boundary wins even before session_clear; old controls and a pending search cannot follow a switch", async t => {
  const h = await host(t, { history: garden });
  await h.cmd("rainwater");
  h.act("reference");
  const chip = h.draft();
  h.type("");
  await h.cmd("rainwater");
  const stale = h.actions();
  h.append({ type: "reset_boundary" });
  assert.equal(h.prompt(chip), undefined);
  stale("reference");
  assert.equal(h.draft(), "");
  await h.emit("session_clear");
  assert.equal(h.widget(), undefined);
  library.forEach(h.append);
  await h.emit("session_branch");
  assert.deepEqual(h.read("rainwater").matches, []);
  await h.cmd("Kiosk");
  const pending = Promise.withResolvers();
  h.ctx.ui.input = () => pending.promise;
  const former = h.actions();
  h.act("search");
  await h.switch(second);
  former("reference");
  former("launch");
  pending.resolve("returns");
  await setImmediate();
  assert.equal(h.widget(), undefined);
  assert.equal(h.draft(), "");
  assert.deepEqual(h.branch(), []);
  assert.deepEqual(h.launches, []);
});

test("keeps with colliding legacy IDs stay separate; only the chosen original enters the other chat", async t => {
  const h = await host(t, { history: [offer(notes)] });
  for (const note of notes) {
    await h.cmd(note.title);
    h.act("keep");
    assert.equal(h.widget().saved, true);
  }
  h.act("hide");
  await h.switch(second);
  const local = { id: 1, title: "Mural", why: "Brighten the entrance", body: "Paint a sunrise." };
  h.append(offer([local]));
  await h.emit("session_tree");
  await h.cmd("Mural");
  h.act("keep");
  await h.cmd("kept");
  const { points } = h.widget();
  assert.deepEqual(points.map(p => p.title).sort(), ["Meadow", "Mural", "Sundial"]);
  const chosen = points.find(p => p.id === 1 && p.origin === first);
  h.act("select", chosen);
  assert.equal(h.widget().selected.title, "Meadow");
  assert.doesNotMatch(JSON.stringify(h.read("all")), /Meadow|Sundial/);
  h.type("!echo ");
  h.act("reference");
  assert.equal(h.branch().length, 1);
  h.type("");
  h.act("reference");
  const chip = h.draft();
  assert.match(h.prompt(chip).message.content, /wildflowers/);
  assert.doesNotMatch(h.prompt(chip).message.content, /sunrise|Sundial/);
  assert.doesNotMatch(JSON.stringify(h.branch()), /Sundial/);
  assert.deepEqual(Object.keys(h.branch().at(-1).data.item).sort(), ["body", "id", "title", "why"]);
  await h.switch(first);
  await h.switch(second);
  assert.match(h.prompt(chip).message.content, /wildflowers/);
  await h.cmd("kept");
  h.act("keep", chosen);
  assert.deepEqual(h.widget().points.map(p => p.title).sort(), ["Mural", "Sundial"]);
  assert.match(h.prompt(chip).message.content, /wildflowers/);
  assert.deepEqual(h.sent, []);
});

test("New session only launches on request, once, and seeds an unsent draft without sibling items", async t => {
  const pending = Promise.withResolvers();
  const source = await host(t, { history: garden, launch: () => pending.promise });
  await source.cmd("rainwater");
  const { id, title, why, body } = source.read(`@${source.widget().selected.id}`).item;
  assert.deepEqual(source.launches, []);
  source.act("launch");
  source.act("launch");
  assert.equal(source.widget().launching, true);
  assert.deepEqual(source.launches, [{ item: { id, title, why, body }, cwd: source.ctx.cwd }]);
  pending.resolve();
  await setImmediate();
  assert.equal(source.widget().launching, false);
  const seed = source.launches[0].item;
  const h = await host(t, { seed });
  assert.match(h.prompt(h.draft()).message.content, /rainwater/);
  assert.doesNotMatch(JSON.stringify(h.branch()), /Boardwalk|Nursery/);
  assert.deepEqual(h.sent, []);
  const busy = await host(t, { seed, initial: "!echo " });
  assert.equal(busy.draft(), "!echo ");
});

test("a submitted main turn keeps its references and lookup when the main view is inactive, not its controls", async t => {
  const h = await host(t, { history: [offer(notes)] });
  const chip = "[@Meadow · 01]";
  h.type(chip);
  for (const view of [active => h.show(active), active => h.emit("agent_view_changed", { agentId: active ? undefined : "helper" })]) {
    await h.cmd("Meadow");
    const stale = h.actions();
    await view(false);
    assert.equal(h.widget(), undefined);
    assert.match(h.prompt(chip).message.content, /wildflowers/);
    h.start(chip);
    assert.equal(h.read("@1").item.body, notes[0].body);
    assert.deepEqual(h.marks(), []);
    assert.equal(h.input(chip), undefined);
    assert.equal(h.input(`/btw ${chip}`), undefined);
    h.finish("A spring planting sounds good.");
    await view(true);
    stale("reference");
    assert.equal(h.draft(), chip);
    assert.equal(h.marks().length, 1);
  }
});

test("workers, noninteractive callers and other sessions cannot borrow a native chat's references or lookup", async t => {
  const h = await host(t, { history: [offer(notes)] });
  const chip = "[@Meadow · 01]";
  for (const other of [{ agent: { kind: "sub" } }, { hasUI: false }, { sessionManager: { getSessionId: () => second } }]) {
    const caller = { ...h.ctx, ...other };
    assert.throws(() => h.read("index", caller), /main native Tern chat only/);
    assert.equal(h.prompt(chip, caller), undefined);
  }
  for (const options of [{ kind: "sub" }, { hasUI: false }, { native: false }]) {
    const child = await host(t, { history: [offer(notes)], ...options });
    assert.deepEqual(child.tools(), ["read"]);
    assert.throws(() => child.read("index"), /main native Tern chat only/);
    assert.equal(child.prompt(chip), undefined);
    assert.equal(child.widget(), undefined);
  }
});
