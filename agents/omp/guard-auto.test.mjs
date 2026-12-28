import assert from "node:assert/strict";
import test from "node:test";
import { installGuard } from "./guard.ts";

function host({ reviewAvailable = true, verdict = "routine" } = {}) {
  let toolCall;
  const events = [];
  const prompts = [];
  const decisions = [];
  installGuard({
    on(name, handler) { if (name === "tool_call") toolCall = handler; },
    registerCommand() {},
  }, async () => {
    events.push("review");
    if (!reviewAvailable) return;
    return { verdict, summary: "Checks the worker.", impact: "Reports worker status." };
  }, undefined, row => decisions.push(row));
  const ctx = {
    cwd: "/work/infra/live/dev", agent: { kind: "main" }, hasUI: true,
    sessionManager: { getSessionFile: () => "/sessions/example.jsonl", getSessionId: () => "example" },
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
  return { call, events, prompts, decisions };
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

test("routine named production changes proceed after review without a prompt", async () => {
  for (const source of [
    start, create, `env CI=1 timeout 30s ${start}`, `curl ${post}`, query(insert),
    setImage,
    `${jsonPatch} -p '[{"op":"test","path":"${imagePath}","value":"example.invalid/web:v1"},` +
      `{"op":"replace","path":"${imagePath}","value":"example.invalid/web:v2"}]'`,
    `${patch} -p '{"spec":{"replicas":2}}'`,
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

test("cloud reads skip review even in parallel on an unfamiliar project, without covering writes", async () => {
  const batch = [
    "gcloud compute target-http-proxies list --project=example-legacy",
    "gcloud compute target-https-proxies list --project=example-legacy --format='table(name,urlMap.basename())'",
    "gcloud compute forwarding-rules list --global --project=example-legacy",
    "gcloud certificate-manager maps entries list --map=web --location=global --project=example-legacy",
    "wait",
  ].join(" & ");
  const { call, events } = host({ reviewAvailable: false });
  for (const source of [
    batch, policies,
    "gcloud compute reservations list --project example-prod --filter='status=READY' --format=json",
    "gcloud compute forwarding-rules describe api --project=example-prod --region=europe-west1",
  ]) assert.equal(await call(source), undefined, source);
  assert.equal(await call(`await sh(${JSON.stringify(batch)})`, "eval"), undefined);
  assert.deepEqual(events, []);
  await requiresApproval(`${policies} && ${deleteVm}`);
  await requiresApproval(`${batch}; gcloud compute url-maps delete list --project=example-prod`);
  await requiresApproval(`gcloud certificate-manager maps entries update describe --map=web --project=example-dev & ${batch}`);
});

const lookup = "gcloud monitoring uptime list-configs --project=example-legacy";

test("read-only review clears unfamiliar cloud lookups across a whole batch or literal eval", async () => {
  const batch = [
    "gcloud compute instances list --project=example-prod",
    "gcloud beta monitoring metrics-scopes describe example-prod --configuration=blue | jq -r .name",
    "gcloud alpha resource-manager liens list --project=example-prod | awk 'END {print NR}'",
    `${lookup} | sed -n '1,10p'`,
    "gcloud compute shared-vpc get-host-project example-prod --project=example-prod",
    "wait",
  ].join(" & ");
  for (const [source, tool] of [
    [batch, "bash"], [`await sh(${JSON.stringify(batch)})`, "eval"],
    ["if command -v bq >/dev/null; then bq ls --project_id=example-prod; fi; gcloud dns response-policies list --project=example-prod", "bash"],
    [`for kind in service-attachments health-checks; do
       gcloud compute "$kind" list --project=example-prod | awk -v kind="$kind" 'END { print kind, NR }' &
       if (( $(jobs -p | wc -l) >= 2 )); then wait; fi
     done; wait`, "bash"],
    ["gcloud compute new-collection list --project=example-prod --filter='name:delete'", "bash"],
  ]) {
    const { call, decisions, events } = host({ verdict: "read_only" });
    assert.equal(await call(source, tool), undefined, source);
    assert.deepEqual(events, ["review"], source);
    const [row] = decisions;
    assert.deepEqual([row.policy, row.rule, row.reviewer, row.via, row.prompts, row.outcome],
      ["ask", "unknown-operation", "read_only", "auto-review", [], "allow"]);
  }
});

test("review can resolve unfamiliar lookup options but not options hidden in a file", async () => {
  const { call, decisions } = host({ verdict: "read_only" });
  const wait = "gcloud container operations wait op-1 --project=example-prod --region=us-central1";
  assert.equal(await call(`${wait} --timeout=30`), undefined);
  assert.equal(decisions[0].via, "auto-review");
  assert.equal((await call(`${wait} --flags-file=options.yaml`))?.block, true);
  assert.equal((await call(`${lookup}; gcloud services list --project=example-prod --flags-file=options.yaml`))?.block, true);
});

test("only explicit read-only advice clears unfamiliar reads", async () => {
  for (const options of [{}, { verdict: "check" }, { verdict: "mismatch" }, { reviewAvailable: false }]) {
    const { call, events, decisions } = host(options);
    assert.equal((await call(lookup))?.block, true);
    assert.deepEqual(events, ["review", "prompt"]);
    assert.equal(decisions[0].prompts[0].preselected, "reject");
  }
});

test("a mistaken read-only verdict never authorizes a write or an opaque call", async () => {
  const { call, decisions } = host({ verdict: "read_only" });
  for (const source of [
    start, deleteVm, "kubectl config use-context dev", "terraform apply",
    "gcloud compute url-maps delete list --project=example-prod",
    "gcloud compute unknown-group update describe --project=example-dev",
    "gcloud compute unknown-group get-credentials --project=example-prod",
    `${lookup} --flags-file=extra.yml`, `${lookup} > inventory.txt`,
    `${lookup} | awk -f script.awk`, `${lookup} | awk '{system($0)}'`, `${lookup} | awk '{print > "out"}'`,
    `${lookup} | awk '{print $0 | "sh"}'`, `${lookup} | sed -i 's/a/b/' file`,
    `${lookup}; ./helper`, `bash -c "$SCRIPT"; ${lookup}`, `${lookup}; kubectl --context prod custom-plugin list`,
    `gcloud compute "$RESOURCE" list --project=example-prod; ${lookup}`,
  ]) {
    assert.equal((await call(source))?.block, true, source);
    assert.equal(decisions.at(-1).prompts[0].preselected, "reject", source);
  }
  assert.equal((await call(`await sh("${lookup}"); await cleanup()`, "eval"))?.block, true);
  assert.equal((await call(`${lookup}; gcloud projects delete example-prod`))?.block, true);
  assert.equal(decisions.at(-1).reviewer, "not-requested");
});

test("neither review can approve a lookup mixed with a change, in either order", async () => {
  for (const verdict of ["read_only", "routine"]) {
    const { call, decisions } = host({ verdict });
    for (const change of [start, "kubectl --context dev delete pod preview", "curl -X DELETE https://example.invalid/items/1"]) {
      for (const [a, b] of [[lookup, change], [change, lookup]]) {
        assert.equal((await call(`${a} & ${b} & wait`))?.block, true);
        assert.equal((await call(`await sh("${a}"); await sh("${b}")`, "eval"))?.block, true);
        assert.equal(decisions.at(-1).prompts[0].preselected, "reject");
      }
    }
  }
});

test("a playground flag does not establish ownership of an unknown account", async () => {
  const { call, prompts } = host();
  const result = await call('gcloud iam service-accounts delete "$ACCOUNT" --project=example-playground');
  assert.equal(result?.block, true);
  assert.match(prompts[0], /owning project.*--project alone is not enough/);
  assert.match(prompts[0], /value="reject" checked/);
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
  const { call, events, decisions } = host();
  const [first, deletion, last] = await Promise.all([call(start), call(deleteVm), call(create)]);
  assert.equal(first, undefined);
  assert.equal(deletion?.block, true);
  assert.equal(last, undefined);
  assert.deepEqual(events, ["review", "review", "review", "prompt"]);
  assert.deepEqual(decisions.map(d => [d.via, d.outcome, d.prompts[0]?.decision]), [
    ["auto-review", "allow", undefined], ["auto-review", "allow", undefined], ["prompt", "block", "reject"],
  ]);
});
