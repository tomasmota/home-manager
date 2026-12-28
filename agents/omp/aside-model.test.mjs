import assert from "node:assert/strict";
import test from "node:test";
import { Deck, entryType, reference } from "./aside/model.ts";

const at = "2026-03-05T17:00:00.000Z";
const text = text => ({ type: "text", text });
const user = (id, content, fields) => ({ type: "message", id, timestamp: at, message: { role: "user", content, ...fields } });
const answer = (id, content, fields) => ({
  type: "message", id, timestamp: at,
  message: { role: "assistant", content: typeof content === "string" ? [text(content)] : content, stopReason: "stop", ...fields },
});
const change = (id, data, customType = entryType) => ({ type: "custom", id, timestamp: at, customType, data });
const legacy = (id, data) => change(id, data, "dev.tomasmota.aside");
const snapshot = (through, topics, fields) => change(`s-${through}`, { type: "snapshot", value: {
  through, updatedAt: at, goal: "Choose a route", takeaway: "The trains differ in cost.", changed: "Fares published.",
  open: "Compare the night train and ferry.", topics, ...fields,
} });
const lookup = (deck, request = {}, status = "idle") => JSON.parse(deck.lookup(request, status));
const rail = { id: 2, title: "Rail fare", why: "Compare with the boat.", body: "**Rail**: 18 credits.\n\n[Schedule](https://rail.example.org/)" };
const boat = { id: 4, title: "Boat fare", why: "Crossing times matter.", body: "Board by 19:45. No later departure." };
const compare = { id: 6, title: "Evening options", why: "Both arrive by dawn.", body: "Compare rail and ferry.", sources: ["reply"] };

test("a reset cuts off prior controls, notes and sources; compaction doesn't cut off the opening prompts or steers", () => {
  const deck = new Deck([
    user("old", "old history"), legacy("old-offer", { type: "offer", ideas: [boat] }),
    change("on", { type: "enable", enabled: true }), change("pin", { type: "goal", goal: "Old question" }),
    snapshot("old", [{ ...compare, sources: ["old"] }]), { type: "reset_boundary" },
    user("start", "  I need to cross the bay.\n"),
    { type: "compaction", summary: "not evidence" }, { type: "branch_summary", summary: "another path" },
    user("steer", [text("Before dawn."), { type: "image", data: "noise" }, text("No car.")], { steering: true, liveSteered: true }),
    user("generated", "noise", { synthetic: true }), user("agent", "noise", { attribution: "agent" }),
    user("irc", "noise", { parentIrc: { from: "agent", body: "noise" } }),
    { type: "message", message: { role: "toolResult", content: [text("noise")] } },
    { type: "message", message: { role: "developer", content: "noise" } },
    ...["aborted", "length", "error", "toolUse"].map(stopReason => answer(stopReason, "noise", { stopReason })),
    answer("failed", "noise", { errorMessage: "noise" }),
    answer("reply", [
      { type: "thinking", thinking: "noise" }, { type: "toolCall", arguments: { data: "noise" } },
      { ...text("noise"), textSignature: '{"v":1,"phase":"commentary"}' },
      text("The crossing is short."), text("\n**Rail** is faster."),
    ], { providerPayload: "noise" }),
  ]);
  assert.deepEqual(deck.sources.map(s => [s.key, s.kind, s.text, s.at]), [
    ["start", "user", "  I need to cross the bay.\n", at], ["steer", "user", "Before dawn.\nNo car.", at],
    ["reply", "answer", "The crossing is short.\n\n**Rail** is faster.", at],
  ]);
  assert.equal(deck.enabled, false);
  assert.equal(deck.goal, undefined);
  assert.equal(deck.snapshot, undefined);
  assert.equal(deck.find(boat.id), undefined);
  assert.equal(deck.nextId, 1);
});

test("relayed voice requests are identifiable, without private transcripts, metadata or duplicate attached context", () => {
  const entry = legacy("offer", { type: "offer", ideas: [boat] });
  const prompt = "What if I miss [@Boat fare · 04]?";
  const context = new Deck([entry]).context(prompt);
  const deck = new Deck([
    entry,
    change("mic", { role: "user", text: "private conversation" }, "live-transcript"),
    { type: "custom_message", id: "voice", customType: "live-delegation", content: "Prefer a late departure.",
      attribution: "agent", details: { conversation: [{ role: "user", text: "private conversation" }] } },
    { type: "custom_message", customType: "live-delegation", content: "private conversation", excludeFromContext: true },
    { type: "custom_message", customType: entryType + ".reference", content: context },
    user("old", `${prompt}\n\n${context.replace("Overview", "Aside")}`, { steering: true }),
    user("new", [text(`${prompt}\n\n${context}`), text("Also check the return.")]),
  ]);
  assert.match(deck.sources[1].title, /^Relayed voice request · /);
  assert.deepEqual(deck.sources.map(s => [s.key, s.text]), [
    ["offer:4", boat.body], ["voice", "Prefer a late departure."], ["old", prompt], ["new", `${prompt}\nAlso check the return.`],
  ]);
  assert.doesNotMatch(JSON.stringify(deck.input()), /private conversation/);
});

test("overlapping branches resolve only their own exact title-number pair, without mutating their common prefix", () => {
  const prefix = [user("question", "How can I get there?"), answer("reply", "Rail or ferry."), snapshot("reply", [compare])];
  const fork = (key, title) => new Deck([...prefix, answer(key, `Only on ${key}`),
    snapshot(key, [{ id: 7, title, why: "A different route.", body: `Only on ${key}`, sources: [key] }])]);
  const left = fork("left", "Long bridge"), right = fork("right", "Footpath");
  const chip = "[@Long bridge · 07]";
  assert.equal(right.context(chip), undefined);
  assert.equal(left.context("[@Long bridge · 7]"), undefined);
  assert.deepEqual([...left.mentions(`Compare ${chip}!`)].map(({ from, to }) => `Compare ${chip}!`.slice(from, to)), [chip]);
  const context = left.context(`${chip} and ${chip}`);
  assert.equal(context.split("Only on left").length, 2);
  assert.doesNotMatch(context, /Only on right|Rail or ferry/);
  left.apply({ type: "hide", id: 6 });
  assert.equal(left.context(reference(compare)), undefined);
  assert.match(right.context(reference(compare)), /Compare rail and ferry/);
  assert.equal(new Deck(prefix).topics[0].title, "Evening options");
});

test("legacy dismissals and undo, local imports and subsequent hides replay in order without re-offering an old note", () => {
  const seed = { ...boat, id: 11, title: "Tide chart", body: "Low tide at midday." };
  const journal = [
    legacy("fares", { type: "offer", ideas: [rail, boat] }), legacy("focus", { type: "focus", id: 4 }),
    legacy("no-rail", { type: "dismiss", id: 2, kept: true }), legacy("no-boat", { type: "dismiss", id: 4, kept: false }),
    legacy("restore-boat", { type: "undo" }), legacy("retry", { type: "offer", ideas: [{ ...rail, id: 8, title: "ＲＡＩＬ  FARE" }] }),
    change("copy", { type: "import", item: seed }), change("hide", { type: "hide", id: 11 }),
  ];
  const deck = new Deck(journal);
  assert.deepEqual(deck.hidden.map(i => i.id), [2, 11]);
  assert.deepEqual(deck.sources.map(s => s.text), [boat.body]);
  assert.equal(deck.nextId, 12);
  assert.deepEqual(lookup(deck).items, [{ id: 4, title: "Boat fare" }]);
  assert.equal(lookup(deck, { id: 2 }).item, null);
  const restored = new Deck([...journal, change("return", { type: "undo" })]);
  assert.equal(restored.find(2), undefined);
  assert.deepEqual(restored.sources.map(s => [s.key, s.text]), [["fares:4", boat.body], ["import:11", seed.body]]);
  restored.apply({ type: "undo" });
  assert.deepEqual(restored.sources.map(s => s.text), [rail.body, boat.body, seed.body]);
  assert.equal(restored.context("[@ＲＡＩＬ  FARE · 08]"), undefined);
  assert.equal(lookup(restored, { id: 2 }).item.body, rail.body);
});

test("folding evidence preserves the old chip, archived detail, complete originals and only the cited excerpts", () => {
  const details = ["Rail", "Ferry", "Walk", "Cycle", "Bus", "Tram"].map((mode, i) => ({
    id: i + 1, title: `${mode} schedule`, why: "Evening service", body: `${mode} departs at 20:0${i}.`,
  }));
  const first = { ...compare, id: 7, sources: ["fares:1", "fares:2"] };
  const earlier = { id: 10, title: "Folding bikes", why: "Avoid a reservation.", body: "No bike fee.", sources: ["reply"] };
  const deck = new Deck([
    user("start", "Compare the evening services."), legacy("fares", { type: "offer", ideas: details }),
    answer("reply", "Folding bikes need no reservation."), snapshot("reply", [first, earlier]),
    answer("late", "Six leave after dinner."), snapshot("late", [{
      ...first, title: "Renamed by the editor", body: "Investigate bus and tram; last ferry too early.",
      sources: [...details.map(i => `fares:${i.id}`), "abandoned-branch"],
    }], { open: "Investigate bus and tram." }),
  ]);
  const summary = lookup(deck);
  assert.deepEqual(summary.topics.map(t => t.title), ["Evening options"]);
  assert.equal(summary.open, "Investigate bus and tram.");
  assert.equal(summary.fresh, true);
  assert.doesNotMatch(JSON.stringify(summary), /departs at|No bike fee/);
  assert.equal(deck.nextId, 11);
  assert.match(deck.context("[@Evening options · 07]"), /Investigate bus and tram/);
  assert.equal(deck.context("[@Renamed by the editor · 07]"), undefined);
  assert.equal(lookup(deck, { id: 10 }).sources[0].excerpt, "Folding bikes need no reservation.");
  assert.equal(lookup(deck, { query: "bike fee" }).matches[0].id, 10);
  const group = lookup(deck, { query: "INVESTIGATE" });
  assert.deepEqual(group.matches.map(m => m.id), [7]);
  assert.match(group.open, /bus and tram/);
  assert.deepEqual(lookup(deck, { id: 7 }).sources.map(s => s.excerpt), details.map(i => i.body));
  assert.deepEqual(deck.sources.filter(s => s.kind === "note").map(s => s.text), details.map(i => i.body));
  assert.equal(deck.find(1).body, details[0].body);
});

test("hiding immediately withholds stale aggregates and dependent explanations; later snapshots cannot reverse the user's decision", () => {
  const journal = [
    user("question", "When should I leave?"), legacy("price", { type: "offer", ideas: [rail] }),
    answer("reply", "Plan around rush hour."), snapshot("reply", [compare, {
      id: 7, title: "Tickets", why: "Rail fare estimate.", body: rail.body, sources: ["price:2", "reply"],
    }], { goal: "Rail fare", takeaway: "Rail fare", changed: "Rail fare", open: "Rail fare" }),
    change("hide", { type: "hide", id: 2 }),
  ];
  const deck = new Deck(journal);
  assert.deepEqual(deck.input().previous.topics.map(t => t.id), [6]);
  assert.deepEqual(deck.sources.map(s => s.key), ["question", "reply"]);
  assert.equal(deck.find(7), undefined);
  assert.equal(lookup(deck).fresh, false);
  for (const request of [{}, { id: 2 }, { id: 7 }, { query: "rail fare" }]) {
    assert.doesNotMatch(deck.lookup(request, "updating"), /Rail fare|18 credits|rail\.example/);
  }
  const stale = snapshot("reply", [
    { ...compare, id: 2, title: "Another title" }, { ...compare, id: 9, title: "ＲＡＩＬ   FARE" }, compare,
  ], { open: "Rail fare" });
  const latest = new Deck([...journal, stale]);
  assert.deepEqual(latest.topics.map(t => t.id), [6]);
  assert.doesNotMatch(latest.lookup({}, "idle"), /Another title|FARE|Rail fare/);
  const restored = new Deck([...journal, stale, change("undo", { type: "undo" })]);
  assert.equal(restored.find(2).body, rail.body);
  assert.equal(restored.find(9), undefined);
  assert.equal(lookup(restored).fresh, false);
});

test("pinned interpretation wins across revisions; resetting it and new branch evidence invalidate freshness without destroying the brief", () => {
  const base = [answer("reply", "Compare rail and ferry."), change("on", { type: "enable", enabled: true }),
    snapshot("reply", [compare]), change("pin", { type: "goal", goal: "Reach the island car-free." })];
  const pending = new Deck(base);
  assert.equal(lookup(pending, {}, "updating").goal, "Reach the island car-free.");
  assert.equal(lookup(pending).fresh, false);
  const updated = [...base, snapshot("reply", [compare], { goal: "Inspect the map" })];
  const current = new Deck(updated);
  assert.equal(lookup(current).goal, "Reach the island car-free.");
  assert.equal(lookup(current).pinned, true);
  assert.equal(lookup(current).fresh, true);
  const behind = new Deck([...updated, user("later", "Wait for the later train.")]);
  const failed = lookup(behind, {}, "error");
  assert.equal(failed.status, "error");
  assert.equal(failed.fresh, false);
  assert.equal(failed.updatedAt, at);
  assert.equal(failed.topics[0].title, "Evening options");
  const cleared = new Deck([...updated, change("clear", { type: "goal" }), change("off", { type: "enable", enabled: false })]);
  assert.equal(lookup(cleared).enabled, false);
  assert.equal(lookup(cleared).pinned, false);
  assert.equal(lookup(cleared).goal, "Inspect the map");
  assert.equal(lookup(cleared).fresh, false);
});

test("credential lines, masked handles and private keys never reach the reader, lookup, reference or editor", () => {
  const note = { ...rail, body: "Public fare.\nexport CLOUD_API_KEY=private-marker\nEnd of note." };
  const deck = new Deck([
    user("q", "Plan a route.\n--password private-marker"), user("url", "https://someone:private-marker@example.invalid/"),
    user("masked", "Use the saved key: $$SEC7$$"), user("key", "-----BEGIN RSA PRIVATE KEY-----\nprivate-marker\n-----END RSA PRIVATE KEY-----"),
    answer("reply", "Ride at noon.\nAuthorization: Bearer private-marker\nglpat-test-private-marker"),
    legacy("old", { type: "offer", ideas: [note] }),
    change("pin", { type: "goal", goal: "Reach the island.\nclient_secret: private-marker" }),
  ]);
  assert.deepEqual(deck.sources.map(s => s.key), ["q", "masked", "reply", "old:2"]);
  const projected = JSON.stringify([deck.sources, deck.input(), deck.items, deck.context(reference(rail)), lookup(deck, { id: 2 })]);
  assert.doesNotMatch(projected, /private-marker|SEC7|PRIVATE KEY/);
  assert.match(projected, /Plan a route/);
  assert.match(projected, /Ride at noon/);
  assert.match(projected, /Public fare/);
  assert.match(projected, /End of note/);
});
