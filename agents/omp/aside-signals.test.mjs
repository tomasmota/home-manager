import assert from "node:assert/strict";
import test from "node:test";
import { suggest } from "./aside/signals.ts";

const message = (id, kind, body) => ({ id, kind, at: "", title: body, why: "", body, items: [] });
const user = (id, body) => message(id, "user", body);
const answer = (id, body) => message(id, "answer", body);
function list(id, titles, numbered = true) {
  const items = titles.map((title, i) => ({
    id: id * 100 + i, title, why: "", ordinal: numbered ? i + 1 : undefined,
    body: `${numbered ? `${i + 1}.` : "-"} **${title}**: original details.`,
  }));
  return { ...answer(id, items.map(item => item.body).join("\n")), items };
}

const audit = list(2, ["Atlas index", "Birch queue", "Clover import", "Delta labels", "Ember sync", "Frost cache", "Garden feed"]);
const opening = [user(1, "Audit the sample project."), audit];

test("the first requested list is available without guessing a preference or filling the page with recaps", () => {
  const [original] = suggest(opening);
  assert.equal(original.body, audit.body);
  assert.equal(original.lead, undefined);
  assert.deepEqual(suggest([user(1, "Apply the patch."), answer(2, "Applied it.")]), []);
  const later = list(4, ["River", "Rail"]);
  assert.deepEqual(suggest([...opening, user(3, "Compare travel options."), later]).map(point => point.id), [later.id]);
});

test("ordinary questions and instructions don't turn answer steps into a menu", () => {
  const tasks = list(2, ["Open settings", "Select profile", "Save changes"]);
  for (const prompt of ["Does this work?", "How can I update my profile?", "What are the setup steps?", "Give me the installation procedure."]) {
    assert.deepEqual(suggest([user(1, prompt), tasks]), []);
  }
});

test("a steer before the reply keeps the new request open, not the old numbers", () => {
  const old = list(2, ["Contrast tools", "Motion"]);
  const findings = list(5, ["Dim links", "Faint borders"]);
  for (const prompt of [
    [user(3, "Audit the app."), user(4, "Focus on contrast.")],
    [user(3, "What would you improve?")],
  ]) {
    const groups = suggest([user(1, "Compare tools."), old, ...prompt, findings, user(6, "pick 1")]);
    assert.deepEqual(groups.map(group => [group.id, group.lead?.title]), [[findings.id, "Faint borders"]]);
  }
});

test("hidden turns break number scope and pending requests, not earlier evidence", () => {
  const states = new Map();
  const groups = suggest([...opening, user(3, "skip 2"), user(4, "Audit the app."), null,
    list(6, ["Open settings", "Save changes"]), user(7, "pick 1. skip #4 because of the Atlas index.")], states);
  assert.deepEqual([...states], [[audit.items[1].id, "skipped"]]);
  assert.deepEqual(groups.map(group => group.id), [audit.id]);
  assert.deepEqual(suggest([user(1, "Where is the station?"), null, user(3, "Check the fare.")]), []);
});

test("restarted ordinals cannot select either occurrence or create a standalone reminder", () => {
  const sections = [list(2, ["North", "South"]), list(3, ["East", "West", "Central"])];
  const routes = { ...sections[0], body: sections.map(part => part.body).join("\n\n"), items: sections.flatMap(part => part.items) };
  const groups = suggest([user(1, "Compare routes."), routes, user(4, "skip one. defer two. pick 3.")]);
  assert.deepEqual(groups.map(group => group.reason), ["Mentioned 3"]);
});

test("the only unmentioned finding stands out; only explicit rejection is labeled skipped", () => {
  for (const [rejection, tail] of [
    ["skip 3", "too"],
    ["Clover hasn't been used in a while, ignore", "too"],
    ["Clover import has not been used, ignore", "toom orchestrate"],
    ["skip 3", "while keeping the current layout"],
  ]) {
    const [group] = suggest([...opening, user(3, `do 1 and 2, ${rejection}. do 4 5 and 7 ${tail}`)]);
    assert.equal(group.lead?.body, audit.items[5].body);
    assert.equal(group.reason, "Mentioned 1, 2, 4, 5, 7 · Skipped 3");
    assert.deepEqual(group.items.map(item => item.state), ["mentioned", "mentioned", "skipped", "mentioned", "mentioned", undefined, "mentioned"]);
  }
  assert.ok(audit.items.every(item => item.state === undefined));
});

test("spoken names can reach an older unnumbered brainstorm, but a shared word cannot select a route", () => {
  const routes = list(2, ["Pine route", "Maple route", "Spruce route", "Ivy route", "Birch route", "Oak route"], false);
  const turns = [user(1, "Brainstorm routes."), routes, user(3, "the maple thing"), answer(4, "Here is the timetable."),
    user(5, "Suggest places to eat."), list(6, ["Library café", "Market stalls"]), user(7, "Back to the Ivy thing now.")];
  const [group] = suggest([...turns, answer(8, "It closes at dusk."), user(9, "try the route thing")]);
  assert.equal(group.id, routes.id);
  assert.deepEqual(group.items.filter(item => item.state).map(item => item.title), ["Maple route", "Ivy route"]);
  assert.match(group.reason, /Maple route, Ivy route/);
  assert.equal(group.lead, undefined);
});

test("conversational filler around a distinctive nickname still identifies the original", () => {
  const ideas = list(2, ["Build a Lantern tour", "Plan a picnic"], false);
  for (const prefix of ["oh yes", "omg yes"]) {
    const [group] = suggest([user(1, "Brainstorm activities."), ideas, user(3, `${prefix} the Lantern thing. I need that.`)]);
    assert.equal(group.items[0].state, "mentioned");
    assert.equal(group.lead?.title, "Plan a picnic");
  }
});

test("incidental words across old lists don't select unrelated titles", () => {
  const routes = list(4, ["Pine trail", "River crossing", "Maple path"], false);
  const meals = list(6, ["Market stalls", "Station café", "Bakery"]);
  const turns = [...opening, user(3, "Brainstorm routes."), routes, user(5, "Suggest lunch options."), meals];
  for (const text of [
    "There is a thing about the queue and the crossing.",
    "Please fix the queue before we start work on the crossing near the station.",
  ]) {
    const groups = suggest([...turns, user(7, text)]);
    assert.deepEqual(groups.map(group => group.id), [meals.id]);
    assert.ok(groups[0].items.every(item => item.state === undefined));
  }
  const [group] = suggest([...turns, user(7, "Please fix the Birch queue before we start work on the crossing near the station.")]);
  assert.equal(group.reason, "Mentioned 2");
  assert.equal(group.id, audit.id);
});

test("asking for more options about one selection doesn't replace the original numbering", () => {
  const routes = list(2, ["Train", "Ferry", "Tram"]);
  const details = list(4, ["Buy ticket", "Book seat", "Pack bags"]);
  const groups = suggest([user(1, "Compare routes."), routes, user(3, "What are the options for point one in detail?"),
    details, user(5, "do 3")]);
  assert.deepEqual(groups.map(group => [group.id, group.lead?.title]), [[routes.id, "Ferry"]]);
});

test("a reply's nested tasks don't renumber a menu; a new requested list does", () => {
  const first = list(2, ["Train", "Ferry", "Tram"]);
  const tasks = list(4, ["Buy ticket", "Book seat", "Pack bags"]);
  const second = list(8, ["Museum", "Gallery", "Park"]);
  const groups = suggest([user(1, "List the routes."), first, user(3, "do 1"), tasks,
    user(5, "point three"), answer(6, "It's direct."), user(7, "Give me options for sightseeing."), second, user(9, "do 2 and 3")]);
  assert.deepEqual(groups.map(group => group.lead?.title), ["Museum", "Ferry"]);
});

test("years, ticket IDs, quantities, nested instructions and even a long answer aren't user selections", () => {
  const [group] = suggest([...opening, user(3, "What else?"), answer(4, "Do 1 and 3. Skip 2. Choose Clover. ".repeat(200)),
    user(5, "Do 2 retries on JOB-3 in 2025. Review PR #4 and version 1.7. Try 2.5 seconds. Use about 6.\n1. do 1\n   - skip 5\n2. do 6 and 7")]);
  assert.equal(group.id, audit.id);
  assert.ok(group.items.every(item => item.state === undefined));
  assert.equal(group.lead, undefined);
});

test("quantities and a version range are not choices or reminders", () => {
  const version = user(3, "How do I support Node 20 or later?");
  assert.deepEqual(suggest([version]), []);
  const groups = suggest([...opening, version, answer(4, "Set the minimum version."), user(5, "Try two retries. Skip three tests. Park two cars.")]);
  assert.deepEqual(groups.map(group => group.reason), ["Original list"]);
});

test("spoken runs keep their intent across commas; an explanation can trail a selection", () => {
  const [spoken] = suggest([...opening, user(3, "skip one, three, and five; defer two, four, and six.")]);
  assert.equal(spoken.reason, "Skipped 1, 3, 5 · For later 2, 4, 6");
  const [explained] = suggest([...opening, user(3, "skip #3 because it breaks compatibility. park 2 until next sprint.")]);
  assert.equal(explained.reason, "Skipped 3 · For later 2");
  assert.equal(explained.lead?.ordinal, 2);
});

test("later is explicit and reversible, even when every member was mentioned", () => {
  const routes = list(2, ["Train", "Ferry", "Tram"]);
  const turns = [user(1, "Compare these routes."), routes, user(3, "do 1 and 3. leave point two for later."), answer(4, "Here are the fares.")];
  const [group] = suggest(turns);
  assert.equal(group.lead?.title, "Ferry");
  assert.equal(group.lead?.state, "later");
  assert.deepEqual(suggest([...turns, user(5, "let's go back to the ferry thing")]), []);
});

test("a comma can continue the same selection or introduce a different intention", () => {
  const [group] = suggest([...opening, user(3, "do 1, 2, and 4 now, 3 later. skip 5, 6")]);
  assert.equal(group.lead?.ordinal, 3);
  assert.deepEqual(group.items.map(item => item.state), ["mentioned", "mentioned", "later", "mentioned", "skipped", "skipped", undefined]);
});

test("only a question overtaken before a reply is surfaced, not a pending turn or one already answered", () => {
  const question = user(1, "How much is bicycle storage?");
  const detour = user(2, "First, check the bus schedule.");
  const reply = answer(3, "Every half hour.");
  assert.deepEqual(suggest([question]), []);
  assert.deepEqual(suggest([question, answer(4, "Two coins."), detour, reply]), []);
  const [original] = suggest([question, detour, reply]);
  assert.equal(original.body, question.body);
  assert.match(original.reason, /before a reply/);
  assert.deepEqual(suggest([question, detour, reply, user(4, "Back to bicycle storage now.")]), []);
});

test("a standalone deferral keeps the original until the subject comes back", () => {
  const original = answer(2, "The Harbor pass is cheaper on weekdays.");
  const turns = [user(1, "Which pass is cheapest?"), original, user(3, "Let's park that for later."), answer(4, "All right.")];
  assert.equal(suggest(turns)[0].body, original.body);
  assert.deepEqual(suggest([...turns, user(5, "Now let's look at the Harbor pass.")]), []);
  const routes = list(6, ["Train", "Bus"]);
  const interrupted = user(9, "When does the library close?");
  const ranked = suggest([...turns, user(5, "Compare routes."), routes, user(7, "park 1"), answer(8, "All right."),
    interrupted, user(10, "Check the weather.")]);
  assert.deepEqual(ranked.map(group => group.id), [routes.id, original.id, interrupted.id]);
});

test("only three groups rank, but the latest evidence survives for every marked member", () => {
  const turns = [10, 20, 30, 40, 50].flatMap(id => [user(id, "Compare two options."),
    list(id + 1, ["Window", "Aisle"]), user(id + 2, "choose 1")]);
  const finished = list(61, ["Rail", "Bus"]);
  const states = new Map();
  const groups = suggest([...turns, user(60, "Compare routes."), finished, user(62, "skip 2. pick 1 and 2.")], states);
  assert.deepEqual(groups.map(group => group.id), [51, 41, 31]);
  assert.equal(states.get(turns[1].items[0].id), "mentioned");
  assert.deepEqual(finished.items.map(item => states.get(item.id)), ["mentioned", "mentioned"]);
  assert.ok(finished.items.every(item => item.state === undefined));
});
