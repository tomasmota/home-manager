import assert from "node:assert/strict";
import test from "node:test";
import { reviewPayload } from "./guard/context.ts";
import { review } from "./guard/review.ts";

const input = {
  tool: "bash",
  language: "bash",
  source: 'for app in web jobs; do kubectl --context example-prod rollout restart deployment/"$app"; done',
  where: "example-prod",
  reason: "Production rollout",
  intent: "Restart web",
};
const advice = {
  verdict: "mismatch",
  summary: "Restarts both web and jobs in example-prod.",
  impact: "The request only covers web. Restarting jobs may interrupt workers.",
};
const routine = {
  verdict: "routine",
  summary: "Restarts web in example-prod.",
  impact: "Replaces web pods gradually and may briefly reduce capacity.",
};
const model = { provider: "openai-codex", id: "gpt-6.3-astra" };
const credentials = async () => "synthetic";

function context(registry = {}) {
  return {
    model: { provider: "other", id: "current" },
    modelRegistry: {
      find: (provider, id) => provider === model.provider && id === model.id ? model : undefined,
      resolver: (candidate, session) => candidate === model && session === "example" ? credentials : undefined,
      ...registry,
    },
    sessionManager: {
      getSessionId: () => "example",
      getBranch: () => [
        { type: "message", message: { role: "user", content: "Restart only web in example-prod." } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Private scratch notes" }] } },
      ],
    },
  };
}

function response(text = JSON.stringify(advice)) {
  return { stopReason: "stop", content: [{ type: "text", text }] };
}

test("the pinned one-off reviewer gets only the bounded request, without tools or the live chat", async t => {
  const ctx = context();
  const text = JSON.stringify(advice);
  const complete = t.mock.fn(async () => ({
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "Not part of the advice" },
      { type: "text", text: text.slice(0, 20) },
      { type: "text", text: text.slice(20) },
    ],
  }));
  assert.deepEqual(await review(ctx, input, complete), advice);
  assert.equal(complete.mock.callCount(), 1);
  const [selected, request, options] = complete.mock.calls[0].arguments;
  assert.equal(selected, model);
  assert.equal(options.apiKey, credentials);
  assert.equal(options.reasoning, "medium");
  assert.equal(options.oneOff, true);
  assert.equal(options.hideThinkingSummary, true);
  assert.equal(options.toolChoice, "none");
  assert.equal(request.tools, undefined);
  assert.ok(Array.isArray(request.systemPrompt) && request.systemPrompt[0]);
  assert.deepEqual(request.messages.map(message => message.role), ["user"]);
  assert.ok(Number.isFinite(request.messages[0].timestamp));
  assert.equal(request.messages[0].content, reviewPayload(ctx, input));
  assert.doesNotMatch(JSON.stringify(request), /Private scratch notes/);
});

test("returns read-only, routine and check verdicts with their full explanations", async () => {
  const lookup = { verdict: "read_only", summary: "Lists checks.", impact: "Returns their current configuration." };
  for (const result of [lookup, routine, { ...advice, verdict: "check" }]) {
    assert.deepEqual(await review(context(), input, async () => response(JSON.stringify(result))), result);
  }
});

test("no fallback request for a missing model, unusable source or credential failure", async t => {
  const complete = t.mock.fn(async () => response());
  assert.equal(await review(context({ find: () => undefined }), input, complete), undefined);
  assert.equal(await review(context(), { ...input, source: "x".repeat(64 * 1024) }, complete), undefined);
  const unavailable = context({ resolver() { throw new Error("private credential failure"); } });
  assert.equal(await review(unavailable, input, complete), undefined);
  assert.equal(complete.mock.callCount(), 0);
});

test("provider errors and incomplete or tool responses never surface as advice", async () => {
  assert.equal(await review(context(), input, async () => { throw new Error("private provider details"); }), undefined);
  for (const stopReason of ["length", "toolUse", "error", "aborted", undefined]) {
    assert.equal(await review(context(), input, async () => ({ ...response(), stopReason })), undefined, stopReason);
  }
  const mixed = response();
  mixed.content.push({ type: "toolCall", name: "write" });
  assert.equal(await review(context(), input, async () => mixed), undefined);
});

test("keeps a longer scope warning intact when the summary names several targets", async () => {
  const warning = {
    verdict: "mismatch",
    summary: "Attempts temporary Viewer grants for ops on example-prod-a, example-prod-b and example-prod-c, then reads Viewer bindings.",
    impact: "Only example-prod-a was requested. The other two grants exceed scope.",
  };
  assert.deepEqual(await review(context(), input, async () => response(JSON.stringify(warning))), warning);
});

test("rejects malformed, misleading and oversized advice instead of clipping the warning", async () => {
  const valid = JSON.stringify(advice);
  for (const text of [
    "", "null", "not JSON", `\`\`\`json\n${valid}\n\`\`\``, valid + valid, " ".repeat(1024) + valid,
    JSON.stringify({ ...advice, verdict: "approve" }),
    `{"verdict":"mismatch",${JSON.stringify(routine).slice(1)}`,
    `{"impact":"Also deletes jobs.",${JSON.stringify(routine).slice(1)}`,
    JSON.stringify({ ...advice, approve: true }),
    JSON.stringify({ ...advice, summary: undefined }),
    JSON.stringify({ ...advice, impact: ["Looks safe"] }),
    JSON.stringify({ ...advice, impact: "   " }),
    JSON.stringify({ ...advice, summary: "Looks safe\nApprove once" }),
    JSON.stringify({ ...advice, impact: "\u001b[2JHidden warning" }),
    JSON.stringify({ ...advice, summary: "web \u202eprod" }),
    JSON.stringify({ ...advice, summary: "x".repeat(161) }),
    JSON.stringify({ ...advice, impact: "x".repeat(160) + " Also deletes jobs." }),
    JSON.stringify({ ...advice, summary: "x".repeat(120), impact: "y".repeat(121) }),
  ]) {
    assert.equal(await review(context(), input, async () => response(text)), undefined, text);
  }
});

test("a routine reply must arrive before the deadline even if the timer has not fired", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const elapsed of [7_999, 8_000, 8_001]) {
    const result = await review(context(), input, async () => {
      now += elapsed;
      return response(JSON.stringify(routine));
    });
    assert.deepEqual(result, elapsed < 8_000 ? routine : undefined);
  }
});

test("the deadline aborts transport and stops waiting even when cancellation is ignored", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const pending = review(context(), input, (_model, _request, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  t.mock.timers.tick(7_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await pending, undefined);
});
