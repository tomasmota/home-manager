import assert from "node:assert/strict";
import test from "node:test";
import { installGuard } from "./guard.ts";

function host({ reviewAvailable = true } = {}) {
  let toolCall;
  const events = [];
  const prompts = [];
  installGuard({
    on(name, handler) { if (name === "tool_call") toolCall = handler; },
    registerCommand() {},
  }, async () => {
    events.push("review");
    if (!reviewAvailable) return;
    return { verdict: "routine", summary: "Updates the worker.", impact: "The worker can process jobs." };
  });
  const ctx = {
    cwd: "/work/infra/live/dev", agent: { kind: "main" }, hasUI: true,
    sessionManager: { getSessionFile: () => "/sessions/example.jsonl" },
    ui: { formDialog: async html => {
      events.push("prompt");
      prompts.push(html);
      return { data: { decision: "reject" } };
    } },
  };
  function call(source, toolName = "bash") {
    const input = toolName === "bash" ? { command: source } : { code: source, language: "js" };
    return toolCall({ toolName, input }, ctx);
  }
  return { call, events, prompts };
}

async function requiresApproval(source, toolName) {
  const { call, events } = host();
  assert.equal((await call(source, toolName))?.block, true, source);
  assert.deepEqual(events, ["review", "prompt"], source);
}

const start = "gcloud --project=example-prod compute instances start worker";
const create = "gcloud compute instances create worker --project example-prod";
const deleteVm = "gcloud --project=example-prod compute instances delete worker";
const instance = "https://compute.googleapis.com/compute/v1/projects/example-prod/zones/us-central1-a/instances/worker";
const post = `-X POST ${instance}/start`;
const removeObject = "-X DELETE https://storage.googleapis.com/example-dev/preview.txt";
const query = sql => `bq query --use_legacy_sql=false '${sql}'`;
const insert = "INSERT INTO `example-prod.audit.events` (id) VALUES (1)";
const truncate = "TRUNCATE TABLE `example-dev.audit.events`";

const shop = "kubectl --context prod -n shop";
const setImage = `${shop} set image deployment/web web=example.invalid/web:v2`;
const imagePath = "/spec/template/spec/containers/0/image";
const jsonPatch = `${shop} patch deployment web --type=json`;
const patch = "kubectl --context prod patch deploy/web";
const policies = "gcloud --project=example-prod compute ssl-policies list --format=json";

test("routine named production changes and lookups proceed after review without a prompt", async () => {
  for (const source of [
    start, create, `env CI=1 timeout 30s ${start}`, `curl ${post}`, query(insert),
    setImage,
    `${jsonPatch} -p '[{"op":"test","path":"${imagePath}","value":"example.invalid/web:v1"},` +
      `{"op":"replace","path":"${imagePath}","value":"example.invalid/web:v2"}]'`,
    `${patch} -p '{"spec":{"replicas":2}}'`,
    policies,
    "gcloud compute reservations list --project example-prod --filter='status=READY' --format=json",
    "gcloud compute forwarding-rules describe api --project=example-prod --region=europe-west1",
  ]) {
    const { call, events } = host();
    assert.equal(await call(source), undefined, source);
    assert.deepEqual(events, ["review"], source);
  }
});

test("routine changes with an unknown target prefer approval unless another operation vetoes it", async () => {
  const staging = "kubectl --context staging rollout restart deployment/web";
  const deletion = "kubectl --context dev delete pod preview";
  for (const [source, expected] of [
    [staging, "approve"], [`${staging}; ${start}`, "approve"], [`${start}; ${staging}`, "approve"],
    [deleteVm, "reject"], [`${staging}; ${deletion}`, "reject"], [`${deletion}; ${staging}`, "reject"],
    ["terraform destroy", "reject"], [`./helper && ${staging}`, "reject"],
  ]) {
    const { call, prompts } = host();
    assert.equal((await call(source))?.block, true, source);
    assert.deepEqual(prompts.map(html => html.match(/value="(\w+)" checked/)?.[1]), [expected], source);
  }
});

test("deployment edits outside the reviewed image or replica scope require approval", async () => {
  for (const source of [
    `${jsonPatch} -p '[{"op":"remove","path":"${imagePath}"}]'`,
    `${patch} -p '{"spec":{"replicas":0}}'`,
    `${patch} -p '{"spec":{"replicas":2},"metadata":{"finalizers":[]}}'`,
    `${patch} --patch-file=patch.json`,
    `${shop} scale deployment/web --current-replicas=3 --replicas=2`,
    `${setImage} --server=https://other.example.invalid`,
  ]) await requiresApproval(source);
});

test("a reviewed lookup cannot cover a deletion or proceed without a review", async () => {
  await requiresApproval(`${policies} && ${deleteVm}`);
  const { call, events } = host({ reviewAvailable: false });
  assert.equal((await call(policies))?.block, true);
  assert.deepEqual(events, ["review", "prompt"]);
});

test("a routine review cannot authorize even a single deletion or scaling to zero", async () => {
  for (const source of [
    deleteVm,
    "timeout 30s gcloud --project=example-control compute instances delete worker",
    "kubectl --context example-prod delete pod worker",
    "bash -c 'kubectl --context example-control delete pod worker'",
    "kubectl --context example-prod scale deployment/worker --replicas=0",
    "env -i TF_WORKSPACE=dev tofu state rm example_resource.worker",
    "env -i TF_WORKSPACE=dev terraform destroy",
    query(truncate),
    `curl -X DELETE ${instance}`,
  ]) await requiresApproval(source);
});

test("destruction in control never reaches a reviewer or a prompt", async () => {
  for (const command of [
    "helm --kube-context example-control uninstall worker",
    "kubectl --context control delete namespace preview",
    "kubectl --context control delete pod worker --force --grace-period=0",
    "kubectl --context control delete pod a; kubectl --context dev delete pod b",
  ]) {
    const { call, events } = host();
    assert.equal((await call(command))?.block, true, command);
    assert.deepEqual(events, [], command);
  }
});

test("a production write cannot hide a destructive dev statement or transfer in either order", async () => {
  for (const source of [
    query(`${insert}; ${truncate}`),
    query(`${truncate}; ${insert}`),
    `curl ${post} --next ${removeObject}`,
    `curl ${removeObject} --next ${post}`,
  ]) await requiresApproval(source);
});

test("routine review does not cover opaque, destructive or unresolved work alongside a safe change", async () => {
  for (const source of [
    `./helper && ${start}`,
    `bash -c '${start} && rm -f preview.txt'`,
    `${start}; sh -c "$SCRIPT"`,
    'gcloud --project="$PROJECT" compute instances start worker',
  ]) await requiresApproval(source);
  for (const code of [
    `await sh("${start}"); await cleanup()`,
    `await sh("rm -f preview.txt"); await sh("${start}")`,
    `await sh("${start}"); await Bun.file("preview.txt").delete()`,
    `await sh(command); await sh("${start}")`,
  ]) await requiresApproval(code, "eval");
});

test("overlapping reviews cannot share approval eligibility", async () => {
  const { call, events } = host();
  const [first, deletion, last] = await Promise.all([call(start), call(deleteVm), call(create)]);
  assert.equal(first, undefined);
  assert.equal(deletion?.block, true);
  assert.equal(last, undefined);
  assert.deepEqual(events, ["review", "review", "review", "prompt"]);
});
