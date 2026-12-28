import assert from "node:assert/strict";
import test from "node:test";
import { requestApproval } from "./guard/approval.ts";

const input = {
  tool: "bash", language: "Bash", where: "/work/demo", reason: "control cluster mutation",
  source: "kubectl --context control rollout restart deployment/web",
};
const long = { ...input, source: `${input.source}\n# ${"x".repeat(2100)}\n# </pre><input> && tail` };
const review = { verdict: "routine", summary: "Restart web in control.", impact: "Pods will be replaced in turn." };
const approve = { data: { decision: "approve" } };
const inspect = { data: { decision: "inspect" } };
const reject = { data: { decision: "reject" } };

function forms(...answers) {
  const prompts = [];
  return {
    prompts,
    async formDialog(html, options) {
      prompts.push({ html, options });
      return answers.shift();
    },
  };
}

function confirmations(...answers) {
  const prompts = [];
  return {
    prompts,
    async confirm(title, message, options) {
      prompts.push({ title, message, options });
      return answers.shift();
    },
  };
}

test("only Looks good preselects approval for non-destructive work; explicit rejection wins", async () => {
  for (const [verdict, label] of [
    ["routine", "Looks good"], ["read_only", "Review says read-only; guard requires confirmation"],
    ["check", "Worth checking"], ["mismatch", "Scope mismatch"],
  ]) {
    const ui = forms(reject);
    assert.equal(await requestApproval(ui, input, { ...review, verdict }, true), false);
    const [{ html }] = ui.prompts;
    assert.match(html, new RegExp(`^\\s*<form>\\s*<h2>Guard · ${label}</h2>`));
    assert.ok(html.includes(`<p>${review.summary}</p>`));
    assert.ok(html.includes(`<p>${review.impact}</p>`));
    assert.ok(html.includes(`<p>Guard rule: ${input.reason}</p>`));
    assert.ok(html.includes(`1 line of Bash · ${input.where}`));
    assert.ok(html.includes(`<pre>${input.source}</pre>`));
    assert.deepEqual(html.match(/value="\w+"(?: checked)?/g), verdict === "routine"
      ? ['value="approve" checked', 'value="reject"']
      : ['value="reject" checked', 'value="approve"']);
    assert.doesNotMatch(html, /value="inspect"/);
  }
  assert.equal(await requestApproval(forms(approve), input, { ...review, verdict: "mismatch" }), true);
});

test("Looks good lists approval first but keeps explicit opt-in for unclassified work and rollout grants", async () => {
  for (const rollout of [undefined, "Upgrade workers"]) {
    const ui = forms(reject);
    assert.equal(await requestApproval(ui, input, review, !!rollout, rollout), false);
    const [{ html }] = ui.prompts;
    assert.deepEqual(html.match(/value="\w+"(?: checked)?/g).slice(0, 2), ['value="approve"', 'value="reject" checked']);
  }
});

test("preview limits apply to total length, displayed line width and physical lines independently", async () => {
  for (const [source, lines, shown] of [
    ["a\nb\nc\n", 3, true], ["a\nb\nc\nd", 4, false],
    ["x".repeat(100), 1, true], ["x".repeat(101), 1, false], ["x".repeat(8192), 1, false],
    ["x".repeat(80) + "\n" + "y".repeat(79), 2, true],
    ["x".repeat(80) + "\n" + "y".repeat(80), 2, false],
    ["\x1b".repeat(30), 1, false],
  ]) {
    const ui = forms(approve);
    assert.equal(await requestApproval(ui, { ...input, tool: "eval", language: "Python", source }, review), true);
    const [{ html }] = ui.prompts;
    assert.ok(html.includes(`${lines} ${lines === 1 ? "line" : "lines"} of Python`));
    assert.equal(html.includes("<pre>"), shown);
    assert.equal(html.includes('value="inspect"'), !shown);
    if (!shown) assert.ok(!html.includes(source));
  }
});

test("script, location, rule and model text cannot insert controls or terminal escapes", async () => {
  const ui = forms(approve);
  const call = {
    ...input, tool: "eval", language: "JavaScript", where: "/a&b\r<dir>", reason: "rule\u202e</p>",
    source: "// \x1b[2J</pre><input>\nawait sh('a && b')",
  };
  const advice = { ...review, summary: '</p><input value="approve" checked>\nFake', impact: "\x9b\u2067<b>&" };
  assert.equal(await requestApproval(ui, call, advice), true);
  const [{ html }] = ui.prompts;
  assert.ok(html.includes("2 lines of JavaScript · /a&amp;b\\u000d&lt;dir&gt;"));
  assert.ok(html.includes("rule\\u202e&lt;/p&gt;"));
  assert.ok(html.includes("\\u001b[2J&lt;/pre&gt;&lt;input&gt;\nawait sh('a &amp;&amp; b')"));
  assert.ok(html.includes("&lt;/p&gt;&lt;input "));
  assert.ok(html.includes("\\u000aFake"));
  assert.ok(html.includes("\\u009b\\u2067&lt;b&gt;&amp;"));
  assert.equal(html.match(/<input/g).length, 2);
});

test("inspection reveals the complete script with the same details and needs a fresh explicit decision", async () => {
  for (const answer of [reject, inspect, undefined, { ...approve, timedOut: true }, approve]) {
    const ui = forms(inspect, answer);
    assert.equal(await requestApproval(ui, long, review, true), answer === approve);
    assert.equal(ui.prompts.length, 2);
    const [{ html: compact }, { html: full }] = ui.prompts;
    for (const text of [review.summary, review.impact, input.reason, input.where, "3 lines of Bash"]) {
      assert.ok(compact.includes(text) && full.includes(text));
    }
    assert.ok(!compact.includes(input.source));
    assert.match(compact, /value="inspect"> View full script/);
    assert.ok(full.includes(`<pre>${input.source}\n# ${"x".repeat(2100)}\n# &lt;/pre&gt;&lt;input&gt; &amp;&amp; tail</pre>`));
    assert.match(compact, /value="approve" checked>/);
    assert.match(full, /value="approve" checked>/);
    assert.doesNotMatch(full, /value="inspect"/);
  }
});

test("without advice, only a prompt showing the source can approve", async () => {
  const short = forms(approve);
  assert.equal(await requestApproval(short, input, undefined, true), true);
  assert.match(short.prompts[0].html, /value="reject" checked>/);
  assert.ok(short.prompts[0].html.includes(input.source));
  const forged = forms(approve);
  assert.equal(await requestApproval(forged, long, undefined), false);
  assert.match(forged.prompts[0].html, /<h2>Guard · Review unavailable<\/h2>\s*<p>View the full script before approving\.<\/p>/);
  assert.match(forged.prompts[0].html, /value="inspect"> View full script/);
  assert.doesNotMatch(forged.prompts[0].html, /value="approve"|<pre>/);
  const ui = forms(inspect, approve);
  assert.equal(await requestApproval(ui, long, undefined), true);
  assert.match(ui.prompts[1].html, /<h2>Guard · Review unavailable<\/h2>/);
  assert.doesNotMatch(ui.prompts[1].html, /before approving/);
  assert.match(ui.prompts[1].html, /value="approve"> Approve once/);
  assert.ok(ui.prompts[1].html.includes(input.source));
});

test("a cancelled, failed or timed-out form cannot fall through to confirmation or inspection", async () => {
  let fallback = 0;
  for (const formDialog of [
    async () => undefined, async () => ({}), async () => ({ data: {} }),
    async () => { throw new Error("UI unavailable"); },
    async () => ({ ...approve, timedOut: true }), async () => ({ ...inspect, timedOut: true }),
    async (_html, opts) => { opts.onTimeout(); return approve; },
  ]) {
    let calls = 0;
    const ui = {
      formDialog: (...args) => { calls++; return formDialog(...args); },
      confirm: async () => { fallback++; return true; },
    };
    assert.equal(await requestApproval(ui, long, review, true), false);
    assert.equal(calls, 1);
  }
  assert.equal(fallback, 0);
  assert.equal(await requestApproval({}, input, review), false);
});

test("confirmation prefers Yes only for a routine non-destructive approval, never for inspection", async () => {
  const routine = confirmations(true, false);
  assert.equal(await requestApproval(routine, long, review, true), false);
  assert.deepEqual(routine.prompts.map(p => p.options.initialIndex), [1, 0]);
  const destructive = confirmations(false);
  assert.equal(await requestApproval(destructive, input, review, false), false);
  assert.equal(destructive.prompts[0].options.initialIndex, 1);
  for (const advice of [{ ...review, verdict: "mismatch" }, undefined]) {
    const headline = advice ? "Guard · Scope mismatch" : "Guard · Review unavailable";
    const short = confirmations(true);
    assert.equal(await requestApproval(short, input, advice, true), true);
    assert.equal(short.prompts[0].title, `${headline} — Approve once?`);
    assert.ok(short.prompts[0].message.endsWith(input.source));
    assert.equal(short.prompts[0].options.initialIndex, 1);
    for (const answer of [false, undefined, "yes", true]) {
      const ui = confirmations(true, answer);
      assert.equal(await requestApproval(ui, long, advice), answer === true);
      const [compact, full] = ui.prompts;
      assert.equal(compact.title, `${headline} — View full script before deciding?`);
      assert.equal(full.title, `${headline} — Approve once?`);
      for (const prompt of [compact, full]) {
        if (advice) assert.ok(prompt.message.startsWith(`${review.summary}\n${review.impact}\n`));
        assert.ok(prompt.message.includes(`Guard rule: ${input.reason}`));
      }
      assert.ok(!compact.message.includes(input.source));
      assert.ok(full.message.endsWith(long.source));
      assert.equal(compact.options.initialIndex, 1);
      assert.equal(full.options.initialIndex, 1);
    }
  }
  const declined = confirmations(false, true);
  assert.equal(await requestApproval(declined, long, review), false);
  assert.equal(declined.prompts.length, 1);
  const confirm = async (_title, _message, opts) => { opts.onTimeout(); return true; };
  assert.equal(await requestApproval({ confirm }, input, review, true), false);
});

test("a hung inspection cannot extend the original 120-second deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const shown = Promise.withResolvers();
  const ui = {
    async formDialog(html, options) {
      if (html.includes('value="inspect"')) {
        t.mock.timers.tick(35_000);
        return inspect;
      }
      shown.resolve(options);
      return new Promise(() => {});
    },
  };
  const pending = requestApproval(ui, long, review);
  const options = await shown.promise;
  assert.equal(options.timeout, 85_000);
  t.mock.timers.tick(85_000);
  assert.equal(await pending, false);
  assert.equal(options.signal.aborted, true);
});
