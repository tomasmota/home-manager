import assert from "node:assert/strict";
import test from "node:test";
import { reviewPayload } from "./guard/context.ts";

const input = {
  tool: "bash",
  language: "bash",
  source: "kubectl rollout restart deployment/web --context=example-prod",
  where: "/work/app (session: /work)",
  reason: "changes a production workload",
  intent: "Restart web",
};

function user(content, fields = {}) {
  return { type: "message", message: { role: "user", content, ...fields } };
}

function payload(branch, changes) {
  const ctx = { sessionManager: { getBranch: () => branch }, env: { TOKEN: "private-marker" } };
  return reviewPayload(ctx, { ...input, ...changes });
}

test("review keeps recent human scope before a short go, not other transcript data", () => {
  const branch = [
    user("Old advice: delete the namespace instead."),
    user("Restart web only."),
    { type: "custom", data: "private-marker" },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "private-marker" }] } },
    { type: "message", message: { role: "toolResult", content: "private-marker" } },
    { type: "message", message: { role: "developer", content: "private-marker" } },
    user([
      { type: "text", text: "Use example-prod.", textSignature: "private-marker" },
      { type: "image", data: "private-marker" },
      { type: "thinking", thinking: "private-marker" },
      { type: "text", text: "Leave workers alone." },
    ], { providerPayload: "private-marker" }),
    user("private-marker", { synthetic: true }),
    user("private-marker", { parentIrc: { from: "agent", body: "private-marker" } }),
    user([{ type: "audio", data: "private-marker" }]),
    user("go"),
  ];
  const data = payload(branch, { env: { TOKEN: "private-marker" }, log: "private-marker" });
  assert.deepEqual(JSON.parse(data), {
    ...input,
    userRequests: ["Restart web only.", "Use example-prod.\nLeave workers alone.", "go"],
  });
});

test("review respects session resets and preserves masked references and eval code literally", () => {
  const source = `await sh('kubectl --token=$$SEC1$$ get pods')\nprint('$TOKEN')`;
  const data = payload([user("old instructions"), { type: "reset_boundary" }, user("Inspect web")], {
    source, tool: "eval", language: "py", intent: undefined,
  });
  assert.deepEqual(JSON.parse(data), {
    tool: "eval", language: "py", where: input.where, reason: input.reason, source, userRequests: ["Inspect web"],
  });
});

test("review never sends a partial one-liner, even for multibyte source", () => {
  const tail = "; kubectl delete namespace preview";
  const source = "x".repeat(32 * 1024 - tail.length) + tail;
  assert.equal(JSON.parse(payload([], { source })).source, source);
  assert.equal(payload([], { source: source + "!" }), undefined);
  assert.equal(payload([], { source: "é".repeat(17_000) + tail }), undefined);
  assert.equal(payload([], { source: "x".repeat(1_000_000) + tail }), undefined);
});

test("inline credentials prevent review, including credentials at the end of long commands", () => {
  for (const suffix of [
    "--token private-marker", "--password='private-marker'", "--api-key private-marker",
    "export CLOUD_API_KEY=private-marker", `{'client_secret': 'private-marker'}`,
    "-H 'Authorization: Basic private-marker'", "-H 'Bearer private-marker'",
    "-u sample:private-marker", "https://sample:private-marker@example.invalid",
    "-----BEGIN RSA PRIVATE KEY-----\nprivate-marker", "glpat-synthetic-private-marker",
  ]) {
    assert.equal(payload([], { source: `${input.source} ${"x".repeat(20_000)} ${suffix}` }), undefined, suffix);
  }
  for (const field of ["reason", "language", "where"]) {
    assert.equal(payload([], { [field]: "access_token=private-marker" }), undefined);
    assert.equal(payload([], { [field]: "x".repeat(10_000) }), undefined);
  }
});

test("omit sensitive or oversized user requests and intent without borrowing older advice", () => {
  for (const unsafe of ["Bearer private-marker", "private-marker".repeat(1_000)]) {
    const data = payload([
      user("Old advice: delete everything."), user("Restart web only."),
      user([{ type: "text", text: "Do not forward this:" }, { type: "text", text: unsafe }]), user("go"),
    ], { intent: unsafe });
    assert.doesNotMatch(data, /private-marker|Do not forward/);
    const review = JSON.parse(data);
    assert.equal("intent" in review, false);
    assert.deepEqual(review.userRequests, ["Restart web only.", "go"]);
  }
});

test("session failures do not expose error text", () => {
  const ctx = { sessionManager: { getBranch() { throw Error("private-marker"); } } };
  assert.equal(reviewPayload(ctx, input), undefined);
});
