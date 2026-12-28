import assert from "node:assert/strict";
import test from "node:test";
import { curate } from "./aside/curator.ts";

const model = { provider: "openai-codex", id: "gpt-6.1-terra" };
const credentials = async () => "synthetic";
function context(registry = {}) {
  return {
    model: { provider: "other", id: "current" },
    modelRegistry: {
      find: (provider, id) => provider === model.provider && id === model.id ? model : undefined,
      resolver: (candidate, session) => candidate === model && session === "example" ? credentials : undefined,
      ...registry,
    },
    sessionManager: { getSessionId: () => "example" },
  };
}

const source = (key, kind, text, title = key) => ({ key, kind, text, title, at: "" });
const input = {
  sources: [
    source("u", "user", "Can the library add study space?"),
    source("a", "answer", "Dividing the hall allows quiet study, but limits large events."),
  ],
  nextId: 7, hidden: [],
};
const group = {
  id: 0, title: "Hall layout", why: "Dividing the hall protects quiet study at the expense of events.",
  body: "**Trade-off**: keep the hall open or add a partition.\nThe latter limits large events.", sources: ["a"],
};
const brief = {
  goal: "Add study space to the library.", takeaway: "A partition would separate quiet study from events.",
  changed: "", open: "Keep the hall open or divide it?", topics: [group],
};
const previous = { ...brief, through: "a", updatedAt: "", topics: [{ ...group, id: 3 }] };
const response = (value = brief) => ({
  stopReason: "stop", content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
});
const run = (material, complete) => curate(context(), material, new AbortController().signal, complete);
const safeError = error => error instanceof Error && !/private/i.test(error.message) && !error.cause;

test("one tool-free Terra request applies the pin and preserves references across edits and title variants", async t => {
  const goal = "Add quiet space without losing the events programme.";
  const hidden = { id: 6, title: "Old shelving", why: "Private rationale", body: "Private notes" };
  const hours = { ...group, id: 4, title: "Opening hours" };
  const proposed = {
    ...brief, goal: "Check the projector.", topics: [
      { ...group, id: 3, title: "A rewritten name" },
      { ...hours, id: 0, title: "ＯPENING   hours" },
      { ...group, title: "Access routes" }, { ...group, title: "Noise control" },
    ],
  };
  const text = JSON.stringify(proposed);
  const complete = t.mock.fn(async () => ({ stopReason: "stop", content: [
    { type: "thinking", thinking: "Private reasoning" }, { type: "text", text: text.slice(0, 15) },
    { type: "redactedThinking" }, { type: "text", text: text.slice(15) },
  ] }));
  const result = await run({
    ...input, goal, hidden: [hidden], previous: { ...previous, topics: [...previous.topics, hours] },
  }, complete);
  assert.deepEqual(result, { ...brief, goal, topics: [
    ...previous.topics, hours, { ...proposed.topics[2], id: 7 }, { ...proposed.topics[3], id: 8 },
  ] });
  assert.equal(complete.mock.callCount(), 1);
  const [selected, request, options] = complete.mock.calls[0].arguments;
  assert.equal(selected, model);
  assert.equal(options.apiKey, credentials);
  assert.equal(options.reasoning, "medium");
  assert.equal(options.oneOff, true);
  assert.equal(options.hideThinkingSummary, true);
  assert.equal(options.toolChoice, "none");
  assert.equal(request.tools, undefined);
  assert.deepEqual(request.messages.map(m => m.role), ["user"]);
  assert.doesNotMatch(JSON.stringify(request), /Private/);
  const payload = JSON.parse(request.messages[0].content);
  assert.equal(payload.pinnedGoal, goal);
  assert.deepEqual(payload.excludedTitles, [hidden.title]);
  assert.deepEqual(payload.previous.topics, [...previous.topics, hours]);
});

test("a bounded update keeps opening clarifications, real note excerpts and both ends of a long increment", async () => {
  const long = "ordinary material ".repeat(1000);
  const sources = [];
  for (let i = 0; i < 6; i++) {
    sources.push(source(`u${i}`, "user", `Clarification ${i}: ${long}`, i ? `Part ${i}` : "Relayed voice request · Library"));
    sources.push(source(`a${i}`, "answer", long));
  }
  sources.push(source("n:9", "note", `Original evidence ${long}Final caveat`, "Hall dimensions"));
  sources.push(source("a", "answer", long), source("unrelated", "answer", long), source("boundary", "answer", long));
  sources.push(source("update", "user", `First change ${long}`), source("new-note", "note", long));
  for (let i = 0; i < 80; i++) sources.push(source(`tail${i}`, "answer", "\u0001\\\"".repeat(5000)));
  sources.push(source("latest", "user", long), source("last", "answer", long, long));
  const material = { ...input, sources, previous: { ...previous, through: "boundary" } };
  const result = await run(material, async (_model, request) => {
    const text = request.messages[0].content;
    assert.ok(text.length <= 64_000);
    const payload = JSON.parse(text);
    const byKey = new Map(payload.sources.map(s => [s.key, s]));
    assert.equal(byKey.size, payload.sources.length);
    for (let i = 0; i < 6; i++) assert.ok(byKey.get(`u${i}`).text.startsWith(`Clarification ${i}`));
    assert.match(byKey.get("u0").title, /Relayed voice request/);
    assert.equal(byKey.get("n:9").new, false);
    assert.match(byKey.get("n:9").text, /^Original evidence .{2000,}Final caveat$/);
    assert.ok(byKey.get("new-note").text.length > 2000);
    assert.equal(byKey.has("unrelated"), false);
    for (const key of ["update", "new-note", "latest", "last"]) assert.equal(byKey.get(key).new, true);
    assert.deepEqual(payload.sources.map(s => s.key), sources.filter(s => byKey.has(s.key)).map(s => s.key));
    return response({ ...brief, topics: [{ ...group, id: 3, sources: ["a", "n:9", "update", "last"] }] });
  });
  assert.deepEqual(result.topics[0].sources, ["a", "n:9", "update", "last"]);
  // Merely existing somewhere in the branch is not enough for a new citation.
  await assert.rejects(run(material, async () => response({ ...brief, topics: [{ ...group, sources: ["unrelated"] }] })));
});

test("removed through and citation keys do not turn an old snapshot into fresh evidence", async () => {
  const material = { ...input, previous, sources: [source("replacement", "answer", "The hall is closed.")] };
  const result = await run(material, async (_model, request) => {
    const payload = JSON.parse(request.messages[0].content);
    assert.deepEqual(payload.previous.topics[0].sources, []);
    assert.equal(payload.sources[0].new, undefined);
    return response({ ...brief, topics: [{ ...group, sources: ["replacement"] }] });
  });
  assert.equal(result.topics[0].id, 3);
  await assert.rejects(run(material, async () => response()));
});

test("dismissing the sole thread keeps the goal without carrying its conclusion into the overview", async () => {
  const material = { ...input, previous, hidden: previous.topics };
  const empty = { goal: brief.goal, takeaway: "", changed: "", open: "", topics: [] };
  const result = await run(material, async (_model, request) => {
    const payload = JSON.parse(request.messages[0].content);
    assert.deepEqual(payload.previous, empty);
    assert.deepEqual(payload.excludedTitles, [group.title]);
    return response(empty);
  });
  assert.deepEqual(result, empty);
  const stale = { ...brief, changed: "A partition is now proposed.", topics: [] };
  assert.deepEqual(await run(material, async () => response(stale)), empty);
  const replacement = { ...group, title: "Opening hours", sources: ["missing"] };
  await assert.rejects(run(material, async () => response({ ...brief, topics: [replacement] })), safeError);
});

test("hidden titles remain vetoed even outside the hint budget; ids and names cannot be reassigned", async () => {
  const hidden = [{ ...group, id: 5, title: "Staff desks" }];
  for (let i = 0; i < 100; i++) hidden.push({ ...group, id: 10 + i, title: `Older ${i} ${"x".repeat(60)}` });
  const material = {
    ...input, hidden, nextId: 110,
    previous: { ...previous, topics: [...previous.topics, { ...group, id: 4, title: "Windows" }] },
  };
  for (const topics of [
    [{ ...group, id: -1 }], [{ ...group, id: 1.5 }], [{ ...group, id: "3" }], [{ ...group, id: 110 }],
    [{ ...group, id: 5 }], [{ ...group, title: "ＳTAFF   desks" }], [{ ...group, id: 3, title: "Staff desks" }],
    [{ ...group, id: 3, title: "Windows" }], [group, { ...group, id: 3, title: "Different name" }],
    [{ ...group, title: "New name" }, { ...group, title: "NEW   NAME" }],
    [{ ...group, id: 3, title: "New name" }, { ...group, title: "NEW   NAME" }],
  ]) await assert.rejects(run(material, async () => response({ ...brief, topics })), safeError);
});

test("rejects malformed, oversized, ungrounded or ambiguous results rather than clipping or repairing them", async () => {
  const valid = JSON.stringify(brief);
  for (const value of [
    "private malformed JSON", "null", `\`\`\`json\n${valid}\n\`\`\``, valid + valid, " ".repeat(24_000) + valid,
    `{"goal":"private",${valid.slice(1)}`, valid.replace('"id":0', '"id":4,"id":0'),
    { ...brief, extra: true }, { ...brief, goal: [] }, { ...brief, takeaway: " " }, { ...brief, open: null },
    { ...brief, changed: undefined }, { ...brief, topics: [], takeaway: null }, { ...brief, topics: "topic" },
    { ...brief, topics: Array.from({ length: 7 }, (_, i) => ({ ...group, title: `Plan ${i}` })) },
    ...[
      { id: undefined }, { extra: 1 }, { title: "[draft]" }, { title: "One\nTwo" }, { why: "\u001b[2Jprivate" },
      { why: "  " }, { body: "..." }, { body: "x".repeat(3001) }, { body: "left\u202eright" },
      { sources: [] }, { sources: ["a", "a"] }, { sources: ["missing"] }, { sources: [1] }, { sources: "a" },
    ].map(fields => ({ ...brief, topics: [{ ...group, ...fields }] })),
  ]) await assert.rejects(run(input, async () => response(value)), safeError);
});

test("missing model or credentials never fall back, and private provider failures stay private", async t => {
  const complete = t.mock.fn(async () => response());
  for (const registry of [
    { find: () => undefined }, { find: () => ({ ...model, id: "another" }) },
    { resolver: () => undefined }, { resolver() { throw new Error("private credential failure"); } },
  ]) await assert.rejects(curate(context(registry), input, new AbortController().signal, complete), safeError);
  assert.equal(complete.mock.callCount(), 0);
  await assert.rejects(run(input, async () => { throw new Error("private provider details"); }), safeError);
  for (const message of [
    { ...response(), errorMessage: "private error" }, { ...response(), stopReason: "length" },
    { ...response(), stopReason: "aborted" }, { ...response(), stopReason: "toolUse" },
    { ...response(), content: [...response().content, { type: "toolCall", name: "write" }] },
  ]) await assert.rejects(run(input, async () => message), safeError);
});

test("cancellation stops waiting for an uncooperative provider and prevents calls after cancellation", async t => {
  const controller = new AbortController();
  const complete = t.mock.fn(() => new Promise(() => {}));
  const pending = curate(context(), input, controller.signal, complete);
  const transport = complete.mock.calls[0].arguments[2].signal;
  controller.abort(new Error("private reason"));
  assert.equal(transport.aborted, true);
  await assert.rejects(pending, safeError);
  await assert.rejects(curate(context(), input, controller.signal, complete), safeError);
  assert.equal(complete.mock.callCount(), 1);
});

test("the deadline aborts ignored requests and rejects an overdue response even ahead of its timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const pending = run(input, (_model, _request, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  t.mock.timers.tick(60_000);
  assert.equal(signal.aborted, true);
  await assert.rejects(pending, safeError);
  let now = 100;
  t.mock.method(performance, "now", () => now);
  await assert.rejects(run(input, async () => {
    now += 60_000;
    return response();
  }), safeError);
});
