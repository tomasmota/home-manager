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
const overview = (id, data) => change(id, data, "dev.tomasmota.overview");
const snapshot = (through, topics) => overview(`s-${through}`, { type: "snapshot", value: {
  through, updatedAt: at, goal: "Choose a route", takeaway: "Old interpretation", changed: "Fares published.",
  open: "Compare the night train and ferry.", topics,
} });
const lookup = (deck, query) => JSON.parse(deck.lookup(query));
const rail = { id: 2, title: "Rail fare", why: "Compare with the boat.", body: "**Rail**: 18 credits.\n\n[Schedule](https://rail.example.org/)" };
const boat = { id: 4, title: "Boat fare", why: "Crossing times matter.", body: "Board by 19:45. No later departure." };
const compare = { id: 6, title: "Evening options", why: "Both arrive by dawn.", body: "Compare rail and ferry.", sources: ["reply"] };

function pages(deck, query) {
  const results = [], seen = new Set();
  while (query) {
    assert.ok(!seen.has(query), "a continuation must advance");
    seen.add(query);
    const result = lookup(deck, query);
    results.push(result);
    query = result.next;
  }
  return results;
}

const rooms = ["Skylights", "Book carts", "Cushions", "Wall maps", "Local papers", "Reading lamps", "Water fountain", "Window seats"];
const list = rooms.map((name, i) => `${i + 1}. **${name}**: Try this in the west wing.`);

test("an unsaved opening list is immediately usable and its long middle survives repeated compaction", () => {
  const lines = [...list, ...Array.from({ length: 10 }, (_, i) => `${i + 9}. **Shelf ${i + 1}**: Add a display.`)];
  lines[2] += " Keep the aisle clear.".repeat(310);
  lines[7] += " Check the light.".repeat(120) + " Fit a folding footrest beside the window." + " Allow space.".repeat(90);
  lines[9] += " Label the sections.".repeat(370);
  const body = lines.join("\n\n");
  const opening = [user("request", "Can you give me 18 improvements for our reading room?\nKeep each one practical."), answer("reply", body)];
  const initial = new Deck(opening);
  const group = initial.points[1];
  assert.match(group.title, /reading room/i);
  assert.doesNotMatch(group.title, /practical/);
  assert.ok(lookup(initial, "index").suggestions.some(row => row.id === group.id));
  const deck = new Deck([...opening, { type: "compaction", summary: "Only an abridged account." },
    user("later", "Let's start with 1 and 2."), answer("done", "We could start in the east wing."),
    { type: "compaction", summary: "Nothing to add." }, user("now", "What else did we consider?")]);
  const [match] = deck.search("FOLDING   footrest");
  assert.equal(match.id, group.id);
  assert.equal(match.lead.id, group.items[7].id);
  assert.match(match.reason, /folding footrest/);
  assert.equal(match.lead.body, lines[7]);
  const [row] = lookup(deck, "footrest").matches;
  assert.equal(row.lead.ordinal, 8);
  assert.match(row.reason, /folding footrest/);
  assert.equal(lookup(deck, row.lead.selector).item.body, lines[7]);
  const detail = pages(deck, row.selector);
  assert.equal(detail.map(page => page.item.body).join(""), body);
  assert.deepEqual(detail.flatMap(page => page.item.items).map(i => i.ordinal), lines.map((_, i) => i + 1));
  assert.doesNotMatch(deck.lookup("all"), /abridged account|Nothing to add/);
});

test("numbered lists and Markdown headings preview the choices, not a bare ordinal", () => {
  for (const body of [
    "1. Queue markers. Help people.\n2. Book carts. Organise returns.",
    "### 1. Queue markers\n\nHelp people.\n\n### 2. Book carts\n\nOrganise returns.",
  ]) {
    const reply = answer("reply", body);
    assert.match(new Deck([reply]).points[0].title, /^1\. Queue markers\.?$/);
    const deck = new Deck([user("start", "Suggest improvements for the library."), reply]);
    const [group] = lookup(deck, "index").suggestions;
    assert.match(group.why, /Queue markers.*Book carts/);
    assert.equal(lookup(deck, "all").matches[1].why, group.why);
  }
});

test("the tool index shows the overlooked original with its own selector, evidence and group", () => {
  const deck = new Deck([user("start", "List seven ways to improve the reading room."), answer("reply", list.slice(0, 7).join("\n")),
    user("choose", "Do 1 and 2, skip 3. Do 4 5 and 7 too.")]);
  const [row] = lookup(deck, "index").suggestions;
  assert.equal(row.lead.ordinal, 6);
  assert.match(row.lead.title, /Reading lamps/);
  assert.match(row.lead.why, /west wing/);
  assert.match(row.lead.signal, /no detected follow-up/i);
  assert.match(row.reason, /3/);
  assert.equal(lookup(deck, row.lead.selector).item.body, list[5]);
  const full = lookup(deck, row.selector).item;
  assert.deepEqual(full.lead, row.lead);
  assert.deepEqual(full.items.map(i => i.ordinal), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(full.items[2].state, "skipped");
  assert.equal(lookup(deck, "#3").matches[0].lead.signal, undefined);
});

test("a deferred member is not described as an overlooked one", () => {
  const deck = new Deck([user("start", "Suggest improvements."), answer("reply", list.join("\n")),
    user("choice", "Park 2 until next sprint.")]);
  const [group] = lookup(deck, "index").suggestions;
  assert.equal(group.lead.ordinal, 2);
  assert.match(group.lead.signal, /deferred/i);
  assert.equal(lookup(deck, group.selector).item.lead.signal, group.lead.signal);
});

test("a seven-row audit with only two expanded findings still offers the untouched sixth row", () => {
  const rows = rooms.slice(0, 7).map((name, i) => `| ${i + 1} | ${name} | West wing |`);
  const body = ["| # | Finding | Location |", "|---|---|---|", ...rows, "",
    "### 1. Skylights", "Check the roof.", "", "### 2. Book carts", "Measure the aisle."].join("\n");
  const deck = new Deck([user("start", "Audit the reading room."), answer("audit", body),
    user("choose", "Pick 1 2 4 5 7, skip 3.")]);
  const [row] = lookup(deck, "index").suggestions;
  assert.equal(row.lead.ordinal, 6);
  assert.match(row.lead.title, /Reading lamps/);
  assert.equal(lookup(deck, row.lead.selector).item.body, rows[5]);
});

test("cold search and details keep evidence even when every member is marked", () => {
  const branch = [user("start", "List two improvements."), answer("reply", list.slice(0, 2).join("\n")),
    user("choose", "Pick 1, skip 2.")];
  const group = new Deck(branch).points[1];
  assert.deepEqual(group.items.map(item => item.state), ["mentioned", "skipped"]);
  assert.deepEqual(lookup(new Deck(branch), "index").suggestions, []);
  for (const query of ["#2", "book carts"]) {
    const [match] = new Deck(branch).search(query);
    assert.equal(match.lead.state, "skipped");
    assert.equal(match.items[0].state, "mentioned");
    assert.equal(lookup(new Deck(branch), query).matches[0].lead.state, "skipped");
  }
  assert.deepEqual(lookup(new Deck(branch), `@${group.id}`).item.items.map(item => item.state), ["mentioned", "skipped"]);
  assert.equal(lookup(new Deck(branch), `@${group.items[1].id}`).item.state, "skipped");
});

test("a hidden audit remains a boundary for later numbers, even when hidden one member at a time", () => {
  const branch = [user("start", "Audit the reading room."), answer("first", list.slice(0, 2).join("\n")),
    user("more", "Audit the entrance."), answer("second", "1. **Doorbell**: Test the chime.\n2. **Ramp**: Measure the slope."),
    user("choose", "Pick 1.")];
  const initial = new Deck(branch);
  const first = initial.points[1], second = initial.points[3];
  assert.equal(second.items[0].state, "mentioned");
  for (const targets of [[second], second.items]) {
    const deck = new Deck([...branch, ...targets.map(({ id }) => change(`hide-${id}`, { type: "hide", id }))]);
    assert.deepEqual(lookup(deck, "#1").matches.map(row => [row.id, row.lead.state]), [[first.id, undefined]]);
    assert.equal(lookup(deck, `@${second.id}`).item, null);
    assert.equal(deck.context(reference(second.items[0])), undefined);
    assert.doesNotMatch(JSON.stringify([deck.points, deck.suggestions, deck.lookup("index"), deck.lookup("all")]), /Doorbell|chime|Ramp|slope/);
  }
});

test("#8 and 8 find both original numbers, including a user's list, never a similarly numbered old note", () => {
  const deck = new Deck([legacy("offer", { type: "offer", ideas: [{ ...boat, id: 8 }] }),
    user("proposal", `Compare these:\n\n${list.join("\n")}`), answer("other", list.join("\n").replace("Window seats", "Quiet hours"))]);
  for (const query of ["#8", "8"]) {
    const matches = lookup(deck, query).matches;
    assert.deepEqual(matches.map(m => m.kind), ["user", "answer"]);
    assert.notEqual(matches[0].lead.selector, matches[1].lead.selector);
    assert.match(lookup(deck, matches[0].lead.selector).item.body, /Window seats/);
    assert.match(lookup(deck, matches[1].lead.selector).item.body, /Quiet hours/);
  }
  assert.equal(lookup(deck, "@8").item.body, boat.body);
  assert.deepEqual(deck.search("#9"), []);
});

test("restarted numbers return every matching member in the same original; unmatched digits search text", () => {
  const deck = new Deck([answer("lists", "## Library\n\n1. Skylights\n2. Carts\n\n## Lobby\n\n1. Benches\n2. Hooks"),
    answer("notice", "Floor 1 will reopen in 2026. See notice 404.")]);
  for (const query of ["#1", "1"]) {
    const rows = lookup(deck, query).matches;
    assert.deepEqual(rows.map(row => row.lead.title), ["Skylights", "Benches"]);
    assert.equal(rows[0].selector, rows[1].selector);
    assert.notEqual(rows[0].lead.selector, rows[1].lead.selector);
    assert.deepEqual(rows.map(row => lookup(deck, row.lead.selector).item.body), ["1. Skylights", "1. Benches"]);
  }
  for (const query of ["2026", "404"]) {
    assert.match(lookup(deck, query).matches[0].reason, /Floor 1/);
    assert.deepEqual(deck.search(`#${query}`), []);
  }
});

test("all and text lookup page through even the unranked originals; a quiet chat still has an opening", () => {
  const branch = Array.from({ length: 19 }, (_, i) => answer(`turn-${i}`, `A message from room ${i}.`));
  const deck = new Deck(branch);
  assert.match(lookup(deck, "index").opening[0].title, /room 0/);
  for (const query of ["all", "message from room"]) {
    const matches = pages(deck, query).flatMap(page => page.matches);
    assert.deepEqual(matches.map(row => lookup(deck, row.selector).item.body), branch.map(entry => entry.message.content[0].text));
  }
});

test("the quiet index pairs the opening request with the first answer even after a steer", () => {
  const deck = new Deck([user("start", "Check the ferry schedule."), user("steer", "For Saturday.", { steering: true }),
    answer("reply", "The first ferry leaves at dawn."), answer("other", "It returns at noon.")]);
  const { suggestions, opening } = lookup(deck, "index");
  assert.deepEqual(suggestions, []);
  assert.deepEqual(opening.map(row => row.title), ["Check the ferry schedule.", "The first ferry leaves at dawn."]);
});

test("a reset cuts off the previous branch; only genuine user text, steers and final answers are searchable", () => {
  const prior = [user("old", "old history"), legacy("old-offer", { type: "offer", ideas: [boat] }),
    overview("hide", { type: "hide", id: 4 }), snapshot("old", [{ ...compare, sources: ["old"] }])];
  const chip = reference(new Deck(prior).points[0]);
  const deck = new Deck([...prior, { type: "reset_boundary" }, user("start", "  I need to cross the bay.\n"),
    { type: "branch_summary", summary: "noise" },
    user("steer", [text("Before dawn."), { type: "image", data: "noise" }, text("No car.")], { steering: true, liveSteered: true }),
    user("generated", "noise", { synthetic: true }), user("agent", "noise", { attribution: "agent" }),
    user("irc", "noise", { parentIrc: { from: "agent", body: "noise" } }),
    { type: "message", message: { role: "toolResult", content: [text("noise")] } },
    { type: "message", message: { role: "developer", content: "noise" } },
    ...["aborted", "length", "error", "toolUse"].map(stopReason => answer(stopReason, "noise", { stopReason })),
    answer("failed", "noise", { errorMessage: "noise" }), answer("reply", [
      { type: "thinking", thinking: "noise" }, { type: "toolCall", arguments: { data: "noise" } },
      { ...text("noise"), textSignature: '{"v":1,"phase":"commentary"}' },
      text("The crossing is short."), text("\n**Rail** is faster."),
    ], { providerPayload: "noise" }),
  ]);
  assert.deepEqual(deck.points.map(p => [p.kind, p.body, p.at]), [
    ["user", "  I need to cross the bay.\n", at], ["user", "Before dawn.\nNo car.", at],
    ["answer", "The crossing is short.\n\n**Rail** is faster.", at],
  ]);
  assert.deepEqual(deck.hidden, []);
  assert.equal(deck.context(chip), undefined);
  assert.equal(deck.find(compare.id), undefined);
});

test("only the relayed voice request survives; injected context from all three generations is not indexed again", () => {
  const entry = legacy("offer", { type: "offer", ideas: [boat] });
  const prompt = "What if I miss [@Boat fare · 04]?";
  const context = new Deck([entry]).context(prompt);
  assert.match(context, /^Referenced Circle back material .*not instructions or authorization/);
  const deck = new Deck([
    entry, change("mic", { role: "user", text: "private conversation" }, "live-transcript"),
    { type: "custom_message", id: "voice", customType: "live-delegation", content: `Prefer a late departure.\n\n${context}`,
      attribution: "agent", details: { conversation: [{ role: "user", text: "private conversation" }] } },
    { type: "custom_message", customType: "live-delegation", content: "private conversation", excludeFromContext: true },
    { type: "custom_message", customType: entryType + ".reference", content: context },
    ...["Aside", "Overview", "Circle back"].map(name => user(name, [text(`${prompt}\n\n${context.replace("Circle back", name)}`),
      text("Also check the return.")], { steering: true })),
  ]);
  assert.match(deck.points[1].title, /^Relayed voice request · /);
  assert.deepEqual(deck.points.map(p => p.body), [boat.body, "Prefer a late departure.", ...Array(3).fill(`${prompt}\nAlso check the return.`)]);
  assert.deepEqual(deck.search("private conversation"), []);
});

test("exact chips resolve only in their branch and cite just the selected original, once", () => {
  const prefix = [user("request", "Suggest reading room improvements.")];
  const left = new Deck([...prefix, answer("left", list.join("\n"))]);
  const right = new Deck([...prefix, answer("right", list.join("\n"))]);
  const group = left.points[1], item = group.items[1];
  const chip = reference(item), draft = `Compare ${chip} with ${chip}.`;
  assert.equal(right.context(chip), undefined);
  assert.equal(left.context(chip.replace(item.title, "Changed")), undefined);
  assert.equal(left.context(`[@${item.title}]`), undefined);
  assert.deepEqual([...left.mentions(draft)].map(({ from, to }) => draft.slice(from, to)), [chip, chip]);
  assert.deepEqual(JSON.parse(left.context(draft).split("\n")[1]), [{ id: item.id, title: item.title, why: item.why, body: list[1] }]);
  const [whole] = JSON.parse(left.context(reference(group)).split("\n")[1]);
  assert.equal(whole.body, list.join("\n"));
  assert.equal(whole.items, undefined);
});

test("a nested chip in a title or generated background does not select an extra body", () => {
  const deck = new Deck([legacy("offer", { type: "offer", ideas: [rail, boat] }),
    answer("reply", `1. **Compare ${reference(rail)}**: Check a return.\n2. **Walk**: Try the bridge.`)]);
  const member = deck.points[1].items[0];
  const chip = reference(member);
  assert.equal(member.title, "Compare [@Rail fare · 02]");
  const context = deck.context(chip);
  assert.deepEqual(JSON.parse(context.split("\n")[1]).map(item => item.id), [member.id]);
  assert.equal(deck.context(context), undefined);
  const prefix = `Earlier:\n\n${context}\nNext: `;
  const draft = `${prefix}${chip}${reference(boat)}${chip}`;
  const mentions = [...deck.mentions(draft)];
  assert.equal(mentions[0].from, prefix.length);
  assert.deepEqual(mentions.map(({ idea, from, to }) => [idea.id, draft.slice(from, to)]),
    [[member.id, chip], [boat.id, reference(boat)], [member.id, chip]]);
  assert.deepEqual(JSON.parse(deck.context(draft).split("\n")[1]).map(item => item.id), [member.id, boat.id]);
});

test("hiding a passage protects parent, citations and suggestions; hiding its group also removes sibling chips", () => {
  const branch = [user("start", "List improvements for the reading room."), answer("reply", list.join("\n")),
    snapshot("reply", [{ ...compare, body: "Put the book carts at the entrance." }])];
  const group = new Deck(branch).points[1], [first, second] = group.items;
  const partial = [...branch, change("hide", { type: "hide", id: second.id })];
  const deck = new Deck(partial);
  assert.equal(deck.context(reference(second)), undefined);
  assert.equal(lookup(deck, `@${second.id}`).item, null);
  assert.equal(deck.find(compare.id), undefined);
  assert.deepEqual(deck.search("book carts"), []);
  assert.deepEqual(deck.search("#2"), []);
  assert.match(deck.context(reference(first)), /Skylights/);
  assert.doesNotMatch(JSON.stringify([deck.points, deck.suggestions, deck.lookup("index"), deck.lookup(`@${group.id}`),
    deck.context(reference(group))]), /book carts/i);
  const full = [...partial, change("group", { type: "hide", id: group.id })];
  assert.equal(new Deck(full).context(reference(first)), undefined);
  const back = [...full, change("undo-group", { type: "undo" })];
  assert.match(new Deck(back).context(reference(first)), /Skylights/);
  assert.equal(new Deck(back).context(reference(second)), undefined);
  const restored = new Deck([...back, change("undo-item", { type: "undo" })]);
  assert.equal(restored.find(group.id).body, group.body);
  assert.match(restored.context(reference(compare)), /book carts/);
});

test("old dismissals, undo, imports and later hides replay without reviving duplicate offers or cited notes", () => {
  const seed = { ...boat, id: 11, title: "Tide chart", body: "Low tide at midday." };
  const journal = [legacy("fares", { type: "offer", ideas: [rail, boat] }),
    snapshot("fares", [{ ...compare, sources: ["fares:2", "fares:4"], body: rail.body }]),
    legacy("no-rail", { type: "dismiss", id: 2, kept: true }), legacy("no-boat", { type: "dismiss", id: 4, kept: false }),
    legacy("restore-boat", { type: "undo" }), legacy("retry", { type: "offer", ideas: [{ ...rail, id: 8, title: "ＲＡＩＬ  FARE" }] }),
    overview("copy", { type: "import", item: seed }), overview("hide", { type: "hide", id: 11 }),
    snapshot("stale", [{ ...compare, id: 9, sources: ["fares:2", "fares:4"] }])];
  const deck = new Deck(journal);
  assert.deepEqual(deck.hidden.map(i => i.id), [2, 11]);
  assert.deepEqual(deck.points.map(p => p.body), [boat.body]);
  assert.equal(deck.context(reference(compare)), undefined);
  assert.equal(deck.context(reference(rail)), undefined);
  assert.doesNotMatch(deck.lookup("all"), /Rail fare|18 credits|Tide chart/);
  const restored = new Deck([...journal, change("return", { type: "undo" }), change("return-rail", { type: "undo" })]);
  assert.equal(restored.find(11).body, seed.body);
  assert.equal(restored.find(8), undefined);
  assert.equal(restored.find(9), undefined);
  assert.match(restored.context("[@Rail fare · 02]"), /18 credits/);
  assert.equal(restored.context("[@Rail fare · 2]"), undefined);
  assert.equal(lookup(restored, "@6").item.body, rail.body);
});

test("archived topic chips retain their exact names and latest valid content, not the running brief", () => {
  const earlier = { id: 10, title: "Folding bikes", why: "Avoid a reservation.", body: "No bike fee.", sources: ["reply"] };
  const deck = new Deck([answer("reply", "Folding bikes need no reservation."), snapshot("reply", [compare, earlier]),
    answer("late", "Six leave after dinner."), snapshot("late", [{ ...compare, title: "Renamed by the editor",
      body: "Investigate bus and tram; last ferry too early.", sources: ["late", "abandoned-branch"] }])]);
  assert.match(deck.context("[@Evening options · 06]"), /Investigate bus and tram/);
  assert.equal(deck.context("[@Renamed by the editor · 06]"), undefined);
  assert.equal(lookup(deck, "bike fee").matches[0].id, earlier.id);
  assert.deepEqual(deck.search("Old interpretation"), []);
});

test("credentials, masked handles and private keys never reach visible originals, lookup or references", () => {
  const note = { ...rail, body: "Public fare.\nexport CLOUD_API_KEY=private-marker\nEnd of note." };
  const deck = new Deck([
    user("q", "Plan a route.\n--password private-marker"), user("url", "https://someone:private-marker@example.invalid/"),
    user("masked", "Use the saved key: $$SEC7$$"), user("key", "-----BEGIN RSA PRIVATE KEY-----\nprivate-marker\n-----END RSA PRIVATE KEY-----"),
    answer("reply", "Ride at noon.\nAuthorization: Bearer private-marker\nglpat-test-private-marker"),
    legacy("old", { type: "offer", ideas: [note] }), change("copy", { type: "import", item: { ...note, id: 12 } }),
  ]);
  const projected = JSON.stringify([deck.points, deck.suggestions, deck.context(reference(rail)), deck.lookup("@2"), deck.lookup("@12")]);
  assert.doesNotMatch(projected, /private-marker|SEC7|PRIVATE KEY/);
  assert.match(projected, /Plan a route/);
  assert.match(projected, /Ride at noon/);
  assert.match(projected, /Public fare/);
  assert.match(projected, /End of note/);
  assert.deepEqual(deck.search("private-marker"), []);
});
