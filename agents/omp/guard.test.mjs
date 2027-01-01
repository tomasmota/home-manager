import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { check, checkEval, installGuard } from "./guard.ts";
import { decisionLog } from "./guard/audit.ts";
import { review } from "./guard/review.ts";

const cwd = "/work/infra/live/dev";

const devRuntime = {
  env: {},
  kubeContext: () => "playground",
  gcloudProject: cfg => {
    if (cfg === "prod-cfg") return "company-prod-core";
    if (cfg === "control-cfg") return "company-control-core";
    if (cfg === "green") return "example-dev-platform";
    return "example-playground-platform";
  },
};

const prodActiveRuntime = {
  env: {},
  kubeContext: () => "prod",
  gcloudProject: () => "example-prod-platform",
};

test("destructive production ops and org-wide GCP mutations are denied in both modes", () => {
  const cases = [
    ["kubectl --context prod delete namespace app", cwd],
    ["kubectl --context prod delete pod --all", cwd],
    ["kubectl --context prod delete pvc data", cwd],
    ["kubectl --context prod delete node gke-node-1", cwd],
    ["kubectl --context prod delete secret app-creds", cwd],
    ["kubectl --context prod drain gke-node-1", cwd],
    ["kubectl --context prod taint nodes gke-node-1 key=val:NoSchedule", cwd],
    ["kubectl --context prod auth reconcile -f roles.yaml", cwd],
    ["kubectl config use-context prod", cwd],
    ["helm --kube-context prod uninstall app", cwd],
    ["helmfile -e prod destroy", cwd],
    ["flux uninstall --context prod", cwd],
    ["argocd app delete prod-billing", cwd],
    ["gcloud config set project company-prod-core", cwd],
    ["gcloud config configurations activate prod-cfg", cwd],
    ["gcloud storage rm -r gs://company-prod-backups/dump", cwd],
    ["gcloud --project example-prod-core kms keys versions destroy 1 --key k --keyring kr --location global", cwd],
    ["gcloud --impersonate-service-account operator@example.invalid --project example-prod kms keys versions destroy 1 --key k --keyring kr --location global", cwd],
    ["gcloud billing projects unlink some-project", cwd],
    ["gcloud access-context-manager perimeters delete my-perim", cwd],
    ["gsutil -m rm -r gs://company-prod-data/export", cwd],
    ["bq rm -f company-prod-core:analytics.events", cwd],
    ["tofu apply", "/work/infra/live/prod/app"],
    ["terraform -chdir=../prod apply", cwd],
    ["terragrunt run --all -- destroy", "/work/infra/live/prd"],
    ["cd ../prod && tofu state rm app.test", cwd],
    ["pushd ../prod && tofu apply", cwd],
    ["tofu -chdir='../prod with spaces' apply", cwd],
    ["tofu workspace select prod", cwd],
    ["tfa", "/work/infra/live/prod"],
    ["env -u FOO kubectl --context prod delete namespace app", cwd],
    ["timeout 30 kubectl --context prod delete pod --all", cwd],
    ["sh -c 'kubectl --context prod delete pvc data'", cwd],
    ['echo "$(kubectl --context prod drain node-1)"', cwd],
    ["kubectl --context control apply -f a; kubectl --context prod delete ns b", cwd],
  ];
  for (const [command, dir] of cases) {
    for (const on of [true, false]) {
      assert.equal(check(command, dir, on, devRuntime)?.level, "deny", `${command}; ${dir}; on=${on}`);
    }
  }
});

test("surgical production mutations ask in both modes (including wrappers, env vars and active prod)", () => {
  const cases = [
    ["kubectl --context prod delete pod stuck-123", devRuntime],
    ["kubectl --context prod apply -f app.yaml", devRuntime],
    ["/usr/bin/kubectl --cluster=production patch deploy app -p '{}'", devRuntime],
    ["k --context prod rollout restart deploy app", devRuntime],
    ["kubectl -n logs delete pod test --context prod", devRuntime],
    ["kubectl --context prod01 delete pod stuck-123", devRuntime],
    ["helm --kube-context prod upgrade app ./chart", devRuntime],
    ["helm -n status upgrade app ./chart --kube-context prod", devRuntime],
    ["HELM_KUBECONTEXT=prod helm upgrade app ./chart", devRuntime],
    ["helmfile -e prod sync", devRuntime],
    ["flux reconcile kustomization app --context prod", devRuntime],
    ["argocd app sync prod-billing", devRuntime],
    ["gcloud --project=example-prod-core compute instances delete vm", devRuntime],
    ["gcloud compute instances stop vm --project example-production-core", devRuntime],
    ["CLOUDSDK_CORE_PROJECT=example-prod-core gcloud compute instances stop vm", devRuntime],
    ["gcloud --configuration prod-cfg compute instances stop vm", devRuntime],
    ["env -u FOO kubectl --context prod delete pod test", devRuntime],
    ["timeout 30 kubectl --context prod delete pod test", devRuntime],
    ["sh -c 'kubectl --context prod delete pod test'", devRuntime],
    ['echo "$(kubectl --context prod delete pod test)"', devRuntime],
    ["kubectl delete pod stuck-123", prodActiveRuntime],
    ["kubectl apply -f app.yaml", prodActiveRuntime],
    ["helm upgrade app ./chart", prodActiveRuntime],
    ["gcloud compute instances stop vm", prodActiveRuntime],
  ];
  for (const [command, rt] of cases) {
    for (const on of [true, false]) {
      assert.equal(check(command, cwd, on, rt)?.level, "ask", `${command}; on=${on}`);
    }
  }
  // Destructive implicit active-prod ops stay denied.
  for (const command of ["kubectl delete namespace app", "kubectl drain node-1", "helm uninstall app"]) {
    for (const on of [true, false]) {
      assert.equal(check(command, cwd, on, prodActiveRuntime)?.level, "deny", `${command}; on=${on}`);
    }
  }
});

test("control, unknown and unflagged mutations and context switches stay guarded in both modes", () => {
  for (const command of [
    "kubectl --context unknown apply -f app.yaml",
    "kubectl --context isolated-demo delete pod test",
    "gcloud --project=shared-core-123 compute instances create vm",
    "tofu workspace new staging",
    "tofu workspace new dev",
    "tfat", // The root picker can select a target outside the current directory.
    "kubectl --context control apply -f app.yaml",
    "gcloud --project=example-control-core compute instances create vm",
    "gcloud --configuration control-cfg compute instances create vm",
    "helm --kube-context control upgrade app ./chart",
    "kubectl apply -f app.yaml",
    "gcloud compute instances create vm",
    "kubectl config use-context dev",
    "gcloud config set project example-dev-platform",
  ]) {
    for (const on of [true, false]) {
      assert.equal(check(command, cwd, on, devRuntime)?.level, "ask", `${command}; on=${on}`);
    }
  }
});

test("dev IaC and bulk deletes ask while guarded and relax when guard is off", () => {
  for (const command of [
    "tofu apply",
    "tofu destroy",
    "terraform import module.app id",
    "terragrunt run-all apply",
    "tofu state mv old new",
    "tofu refresh",
    "tfa",
    "tfd",
    "tfu",
    "kubectl --context dev delete namespace test",
    "kubectl --context dev delete pod --all",
    "kubectl --context dev delete -n test pvc data",
    "kubectl --context dev delete pod --all=true",
    "kubectl --context dev delete pod,pvc agent-test",
    "kubectl --context playground delete crd examples.test",
    "kubectl --context dev delete pod -A test",
    "kubectl --context dev drain node1",
    "helm --kube-context dev uninstall test",
    "helmfile -e dev destroy",
  ]) {
    assert.equal(check(command, cwd, true, devRuntime)?.level, "ask", `${command}; on=true`);
    assert.equal(check(command, cwd, false, devRuntime), undefined, `${command}; on=false`);
  }
});

test("ordinary dev/playground operations and production reads stay allowed", () => {
  for (const command of [
    "kubectl --context prod get pods",
    "kubectl --context prod logs pod/test",
    "kubectl --context prod rollout status deploy/app",
    "kubectl --context prod auth can-i delete pods",
    "kubectl config get-contexts",
    "kubectl config current-context",
    "kubectl --kubeconfig /tmp/dev-config --context dev get pods",
    "gcloud --impersonate-service-account operator@example.invalid --project example-prod compute instances list",
    "helm --kube-context prod list",
    "helmfile -e prod diff",
    "flux get kustomizations --context prod",
    "gcloud --project=example-prod-core compute instances list",
    "gcloud config list",
    "gcloud config configurations list",
    "gcloud storage cp gs://company-prod-logs/app.log ./app.log",
    "gsutil cp gs://company-prod-logs/app.log ./app.log",
    "gsutil iam get gs://company-prod-logs",
    "tofu -chdir=../prod plan",
    "tofu state show module.app",
    "tofu plan -var 'operation=apply'",
    "kubectl --context dev apply -f production.yaml",
    "kubectl --context dev delete pod agent-test",
    "kubectl --context dev delete pod agent-test --all=false",
    "kubectl --context playground create namespace test",
    "gcloud --project=example-dev-platform compute instances create vm",
    "gcloud --configuration green compute instances create vm",
    "git push -u origin feature/test",
    "git config user.name Example",
    "git commit -m 'tofu apply; kubectl --context prod delete ns test'",
    "glab mr create --title 'delete dead feature flag'",
    "echo 'kubectl --context prod delete ns test'",
    "tofu plan # tofu apply\ntrue",
  ]) {
    for (const on of [true, false]) {
      assert.equal(check(command, cwd, on, devRuntime), undefined, `${command}; on=${on}`);
    }
  }
});

test("eval shell and subprocess calls follow the command policy", () => {
  assert.equal(
    checkEval('await sh("kubectl --context prod delete pod foo")', cwd, false, devRuntime)?.level,
    "ask",
  );
  assert.equal(
    checkEval('subprocess.run(["kubectl", "--context", "prod", "delete", "namespace", "foo"])', cwd, false, devRuntime)?.level,
    "deny",
  );
  assert.equal(
    checkEval('await sh("tofu apply")', cwd, true, devRuntime)?.level,
    "ask",
  );
  // Read-only eval scripts stay allowed.
  assert.equal(
    checkEval('await sh("kubectl --context prod get pods -o json")', cwd, true, devRuntime),
    undefined,
  );
});

test("inline interpreter scripts use the enclosing directory, environment and policy", () => {
  for (const command of [
    `python3.12 -Ic 'import os; os.system("kubectl --context prod delete namespace jobs")'`,
    `python - <<'PY'\nimport subprocess\nsubprocess.run(["kubectl", "--context=prod", "delete", "pvc", "data"])\nPY`,
    `node --input-type=module --eval='child_process.execSync("gcloud projects delete example-dev")'`,
    `node -e 'child_process.execSync("kubectl --context prod drain worker")'`,
    `node - <<'JS'\nrequire("child_process").execSync("helm --kube-context prod uninstall api")\nJS`,
    `cd ../prod && python3 -c 'import os; os.system("tofu apply")'`,
    `TF_WORKSPACE=prod python3 -c 'import os; os.system("tofu apply")'`,
    `python3 -c 'import os; os.system("kubectl --context prod delete pod stuck")'; gcloud projects delete example-dev`,
  ]) {
    for (const on of [true, false]) assert.equal(check(command, cwd, on, devRuntime)?.level, "deny", command);
  }
  for (const command of [
    `python -c 'print("kubectl --context prod delete ns jobs")'`,
    `node -e 'console.log("gcloud projects delete example-dev")'`,
    `python example.py -c 'os.system("gcloud projects delete example-dev")'`,
    `node example.js <<'DATA'\nchild_process.execSync("gcloud projects delete example-dev")\nDATA`,
  ]) assert.equal(check(command, cwd, true, devRuntime), undefined, command);

  const nested = `await sh("python3 -c 'import os; os.system(\\"tofu apply\\")'")`;
  assert.equal(checkEval(nested, cwd, true, devRuntime)?.level, "ask");
  assert.equal(checkEval(nested, cwd, false, devRuntime), undefined);
  assert.equal(checkEval(nested, "/work/infra/live/prod", false, devRuntime)?.level, "deny");
});

test("nested interpreter depth cannot silently bypass inspection", () => {
  let argv = ["kubectl", "--context=prod", "delete", "ns", "jobs"];
  for (let i = 0; i < 10; i++) argv = ["python3", "-c", `subprocess.run(${JSON.stringify(argv)})`];
  assert.ok(checkEval(`subprocess.run(${JSON.stringify(argv)})`, cwd, false, devRuntime));
});

function host({ id = "review", entries = [], kind = "main", hasUI = true, reviewer = async () => undefined, io, record } = {}) {
  const handlers = {};
  const reviews = [];
  const decisions = [];
  let command;
  const statuses = [];
  const session = { file: `/sessions/${id}.jsonl`, entries };
  const pi = {
    on: (name, fn) => { handlers[name] = fn; },
    registerCommand: (_name, spec) => { command = spec.handler; },
    appendEntry: (customType, data) => session.entries.push({ type: "custom", customType, data }),
  };
  const context = {
    cwd,
    hasUI,
    agent: { kind },
    sessionManager: { getBranch: () => session.entries, getSessionFile: () => session.file, getSessionId: () => id },
    ui: {
      setStatus: (_name, status) => statuses.push(status),
      notify: () => {},
      confirm: async () => false,
    },
  };
  installGuard(pi, (ctx, input) => {
    reviews.push({ ctx, input });
    return reviewer(ctx, input);
  }, io, record ?? (row => decisions.push(row)));
  return {
    handlers, context, session, statuses, reviews, decisions,
    command: args => command(args, context),
    start: () => handlers.session_start({}, context),
    call: (input, toolName = "bash") => handlers.tool_call({ toolName, input }, context),
  };
}

const restart = { command: "kubectl --context control rollout restart deployment/web" };
const restricted = { command: "kubectl --context control delete pod preview" };
const destructive = { command: "kubectl --context prod delete namespace preview" };
const devChange = { command: "tofu apply" };
const approve = { data: { decision: "approve" } };

const routine = { verdict: "routine", summary: "Restarts web.", impact: "Pods will be replaced in turn." };

function journal(t) {
  const dir = mkdtempSync(join(tmpdir(), "guard-journal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "guard");
}

const sessionId = "00000000-0000-4000-8000-000000000001";
const toolCallId = "call_0123456789abcdef0123456789abcdef|fc_0123456789abcdef0123456789abcdef0123456789abcdef01";

test("private JSONL joins the original call without command, chat, target, reviewer or form text", async t => {
  const root = journal(t);
  const marker = "sensitive-marker";
  const h = host({
    id: sessionId, entries: [{ type: "message", message: { role: "user", content: marker } }],
    reviewer: async () => ({ ...routine, summary: marker, impact: marker }), record: decisionLog(root),
  });
  const input = {
    code: `await sh("kubectl --context ${marker}-control delete pod preview --token=${marker}")\n// ${"x".repeat(220)}`,
    title: marker, cwd: `../${marker}`, language: "js",
  };
  const answers = ["inspect", "approve", marker];
  h.context.ui.formDialog = async () => ({ data: { decision: answers.shift(), notes: marker } });
  const run = () => h.handlers.tool_call({ toolName: "eval", toolCallId, input }, h.context);
  assert.equal(await run(), undefined);
  assert.equal((await run())?.block, true);
  assert.equal(h.reviews.length, 2);
  assert.equal(await h.call({ command: marker }, "write"), undefined);
  const rows = readdirSync(root).flatMap(name => {
    const file = join(root, name);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const contents = readFileSync(file, "utf8");
    assert.doesNotMatch(contents, /sensitive-marker|--token|preview|await sh|\/sessions|\/work|x{100}/);
    return contents.trimEnd().split("\n").map(line => JSON.parse(line));
  });
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(rows.length, 2);
  const [first, second] = rows;
  assert.equal(first.sessionId, sessionId);
  assert.equal(first.toolCallId, toolCallId);
  assert.equal(first.tool, "eval");
  assert.equal(first.program, "kubectl");
  assert.equal(first.environment, "control");
  assert.equal(first.rule, "replacement");
  assert.equal(first.policy, "ask");
  assert.equal(first.reviewer, "routine");
  assert.equal(first.prompted, true);
  assert.deepEqual(first.prompts.map(p => [p.preselected, p.decision]), [["reject", "inspect"], ["reject", "approve"]]);
  assert.equal(first.outcome, "allow");
  assert.equal(second.prompts[0].decision, "invalid");
  assert.equal(second.outcome, "block");
  assert.ok(Number.isFinite(Date.parse(first.timestamp)));
  assert.ok(first.guardVersion);
});

test("UTC rollover retains exactly 90 dates and never prunes other files or links", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T23:59:59Z") });
  const root = journal(t);
  const h = host({ record: decisionLog(root) });
  const read = { command: "gcloud compute url-maps list --project=example-playground" };
  await h.call(read);
  const first = join(root, "decisions-2026-01-01.jsonl");
  const other = join(root, "other-2020-01-01.jsonl");
  const link = join(root, "decisions-2020-01-01.jsonl");
  writeFileSync(other, "unrelated");
  symlinkSync(other, link);
  t.mock.timers.tick(89 * 86_400_000);
  await h.call(read);
  assert.equal(existsSync(first), true);
  const row = JSON.parse(readFileSync(first, "utf8"));
  assert.deepEqual([row.classification, row.environment, row.reviewer, row.prompted, row.outcome],
    ["no-change", "playground", "not-requested", false, "allow"]);
  t.mock.timers.tick(1000);
  await h.call(read);
  assert.equal(existsSync(first), false);
  assert.equal(readFileSync(link, "utf8"), "unrelated");
  assert.equal(existsSync(join(root, "decisions-2026-03-31.jsonl")), true);
  assert.equal(existsSync(join(root, "decisions-2026-04-01.jsonl")), true);
});

test("an unsafe journal never discloses a decision, changes a verdict or repeats warnings", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const root = journal(t);
  const file = join(root, "decisions-2026-01-01.jsonl");
  const other = `${root}-private-marker`;
  writeFileSync(other, "unrelated", { mode: 0o600 });
  const h = host({ record: decisionLog(root) });
  const warnings = [];
  h.context.ui.notify = message => warnings.push(message);
  h.context.ui.formDialog = async () => approve;
  mkdirSync(root, { mode: 0o700 });
  symlinkSync(other, file);
  assert.equal(await h.call(restricted), undefined);
  rmSync(file);
  linkSync(other, file);
  assert.equal((await h.call(destructive))?.block, true);
  assert.equal(readFileSync(other, "utf8"), "unrelated");
  rmSync(file);
  chmodSync(root, 0o755);
  assert.equal(await h.call({ command: "pwd" }), undefined);
  assert.equal(existsSync(file), false);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /private-marker|preview|\.jsonl/);
});

test("worker and nested decisions link to the root session and enclosing call, not the worker path", async () => {
  const h = host({ id: `2026-01-01T12-00-00-000Z_${sessionId}/worker/private-marker`, kind: "sub" });
  const nested = "js-bash-00000000-0000-4000-8000-000000000002";
  const result = await h.handlers.tool_call({
    toolName: "bash", toolCallId: nested, parentToolCallId: toolCallId, input: restart,
  }, h.context);
  assert.equal(result?.block, true);
  const [row] = h.decisions;
  assert.deepEqual([row.sessionId, row.agent, row.toolCallId, row.parentToolCallId], [sessionId, "sub", nested, toolCallId]);
  assert.deepEqual([row.policy, row.via, row.outcome, row.reviewer, row.prompts], ["ask", "noninteractive", "block", "not-requested", []]);
  assert.doesNotMatch(JSON.stringify(row), /private-marker/);
});

test("report the winning rule, even for mixed calls, alternate cwd, parse failures and guard off", async () => {
  const h = host();
  await h.start();
  await h.command("off");
  await h.call(devChange);
  await h.call({ command: `${restart.command}; ${destructive.command}` });
  await h.call({ ...devChange, cwd: "../prod" });
  await h.call({ command: "gcloud compute list; done" });
  await h.call(null, "eval");
  assert.deepEqual(h.decisions.map(d => [d.guardOn, d.rule, d.environment, d.outcome]), [
    [false, "guard-off", "dev", "allow"],
    [false, "protected-target", "prod", "block"],
    [false, "protected-target", "prod", "block"],
    [false, "shell-parse", "unknown", "block"],
    [false, "invalid-input", "unknown", "block"],
  ]);
  await h.handlers.session_shutdown({}, h.context);
});

test("record prompt defaults and outcomes without turning past choices into future approvals", async () => {
  const h = host({ reviewer: async () => routine });
  const input = { command: "kubectl --context staging rollout restart deployment/web" };
  for (const answer of [approve, { data: { decision: "reject" } }, undefined, { ...approve, timedOut: true }]) {
    h.context.ui.formDialog = async () => answer;
    await h.call(input);
  }
  h.context.ui.formDialog = async (_html, opts) => { opts.onTimeout(); return approve; };
  await h.call(input);
  h.context.ui.formDialog = async () => { throw new Error("private-marker"); };
  await h.call(input);
  assert.deepEqual(h.decisions.map(d => [d.prompts[0].preselected, d.prompts[0].decision, d.outcome]), [
    ["approve", "approve", "allow"], ["approve", "reject", "block"], ["approve", "cancel", "block"],
    ["approve", "timeout", "block"], ["approve", "timeout", "block"], ["approve", "error", "block"],
  ]);
  assert.doesNotMatch(JSON.stringify(h.decisions), /private-marker/);
});

test("a routine review lets a named restart proceed in bash or literal eval without a prompt", async () => {
  const h = host({ reviewer: async () => routine });
  let prompts = 0;
  h.context.ui.formDialog = async () => { prompts++; };
  for (const input of [restart, { command: "kubectl --context prod rollout restart deployment/web", cwd: "../prod" }]) {
    assert.equal(await h.call(input), undefined);
    assert.equal(await h.call({ code: `await sh("${input.command}")`, language: "js" }, "eval"), undefined);
  }
  assert.equal(h.reviews.length, 4);
  assert.equal(prompts, 0);
});

test("a previous routine review cannot stand in for missing, uncertain or mismatched advice", async () => {
  let advice = routine;
  const h = host({ reviewer: async () => advice });
  let answer;
  let prompts = 0;
  h.context.ui.formDialog = async () => { prompts++; return answer; };
  assert.equal(await h.call(restart), undefined);
  for (advice of [undefined, { ...routine, verdict: "check" }, { ...routine, verdict: "mismatch" }]) {
    answer = undefined;
    assert.equal((await h.call(restart))?.block, true);
    answer = approve;
    assert.equal(await h.call(restart), undefined);
  }
  assert.equal(prompts, 6);
  assert.equal(h.reviews.length, 7);
});

const version = "1.33.4-gke.1234000";
const upgrade = (pool, env = "prod") => ({
  command: `gcloud container clusters upgrade ${env} --project=example-${env} --region=us-central1 --cluster-version=${version} ` +
    `${pool ? `--node-pool=${pool}` : "--master"} --quiet --async --format='json(name,status,operationType,targetLink)'`,
});

function rolloutHost(...answers) {
  const live = {
    id: "cluster-1", name: "prod", location: "us-central1", currentMasterVersion: "1.33.3-gke.1000000", status: "RUNNING",
    nodePools: ["alpha", "beta"].map(name => ({ name, version: "1.33.3-gke.1000000", status: "RUNNING" })),
  };
  const output = {
    "--raw=/readyz": "ok", nodes: `True v${version}`, node: "alpha true",
    pod: "pod-uid node-a ReplicaSet web-123 rs-uid", replicaset: "rs-uid Deployment 2 2 2 2",
  };
  const io = {
    cluster: async () => live,
    context: name => name === "prod" ? "gke_example-prod_us-central1_prod" : undefined,
    kube: async (context, args) => context === "prod" ? output[args[1]] : undefined,
  };
  const h = host({ reviewer: async () => routine, io });
  const prompts = [];
  h.context.ui.formDialog = async html => {
    prompts.push(html);
    return { data: { decision: answers.shift() ?? "reject" } };
  };
  return { ...h, live, output, io, prompts };
}

test("playground validation batches bypass both reviewer and approval UI for main and workers", async () => {
  const project = "example-playground-platform";
  const setup = `export KUBECONFIG="$sandbox/client.kubeconfig"; ctx=gke_${project}_us-central1_playground`;
  const client = 'k=(kubectl --context="$ctx" --request-timeout=12s)';
  const k = '"${k[@]}"';
  const iam = `gcloud policy-intelligence troubleshoot-policy iam //cloudresourcemanager.googleapis.com/projects/${project} --project=${project}`;
  const cases = [
    `set -euo pipefail; (${setup}; ${client}; ${k} auth can-i patch pods; ${k} -n apps logs api | grep ready)`,
    `set -euo pipefail; (${setup}; ${client}; files=(); for f in a b; do files+=(-f "$sandbox/$f.yml"); done; ${k} apply --dry-run=server "\${files[@]}" -o name)`,
    `set -euo pipefail; (${setup}; ${client}; ${k} annotate storageclass example=false --all --overwrite --dry-run=server -o name | awk 'END {print NR}')`,
    `${iam} --principal-email=viewer@example.invalid --permission=container.clusters.connect --no-user-output-enabled=false --quiet 2>&1 | sed -E 's#@.*#...#g' | head -15`,
    `access() { ${iam} --principal-email="$1" --permission="\${2:-container.clusters.connect}" --format=json; }; access viewer@example.invalid`,
    ...["", `--billing-project ${project}`].map(billing =>
      `set -euo pipefail; (umask 077; export KUBECONFIG="$sandbox/client.kubeconfig"; test ! -e "$KUBECONFIG"; ctx=gke_${project}_us-central1_playground;
       gcloud --project ${project} ${billing} container clusters get-credentials playground --region us-central1 --dns-endpoint;
       kubectl --context="$ctx" config get-contexts; ${client}; ${k} config view --minify -o json | jq .clusters; ${k} get ns)`),
  ];
  for (const kind of ["main", "sub"]) {
    const h = host({ kind });
    for (const command of cases) {
      assert.equal(await h.call({ command }), undefined, command);
      assert.equal(await h.call({ language: "js", code: `await sh(${JSON.stringify(command)})` }, "eval"), undefined, command);
    }
    assert.equal(h.reviews.length, 0);
    for (const row of h.decisions) {
      assert.deepEqual([row.via, row.outcome, row.prompts], ["policy", "allow", []]);
      assert.equal(row.environment, "playground");
    }
    assert.equal(h.decisions.at(-1).classification, "change");
  }
});

test("main and workers can do the playground upgrade without review, not protected or mixed upgrades", async () => {
  for (const kind of ["main", "sub"]) {
    const h = host({ kind, io: { cluster: async () => undefined }, reviewer: async () => routine });
    for (const env of ["playground", "dev"]) {
      assert.equal(await h.call(upgrade(undefined, env)), undefined);
      assert.equal(await h.call({ command: upgrade("alpha", env).command + " &" }), undefined);
      assert.equal(await h.call({ command: `kubectl --context ${env} delete pod stuck` }), undefined);
      assert.equal(await h.call({ command: `gcloud container operations wait operation-1 --project=example-${env} --region=us-central1` }), undefined);
    }
    assert.equal(h.reviews.length, 0);
    for (const command of [
      upgrade().command, upgrade("alpha", "control").command, `${upgrade("alpha", "dev").command}; ./opaque`,
      `for x in a b; do ${upgrade("alpha", "dev").command}; done`,
    ]) assert.equal((await h.call({ command }))?.block, true, command);
    assert.equal(h.reviews.length, kind === "main" ? 4 : 0);
  }
});

test("rollout consent binds cluster, version and original pools; async submission is not readiness", async () => {
  const { call, prompts, live, reviews, output, decisions } = rolloutHost("rollout");
  assert.equal(await call(upgrade()), undefined);
  assert.equal(decisions[0].prompts[0].decision, "rollout");
  assert.match(prompts[0], /value="reject" checked/);
  assert.match(prompts[0], /example-prod \/ us-central1 \/ prod.*alpha, beta/);
  const a = upgrade("alpha");
  for (const input of [
    upgrade(), a, upgrade("new-pool"), upgrade("alpha", "control"),
    { command: a.command.replace(version, "1.33.5-gke.1234000") },
    { command: a.command.replace("us-central1", "us-east1") },
    { command: a.command.replace("example-prod", "other-prod") },
    { command: a.command.replace("upgrade prod", "upgrade other") },
  ]) assert.equal((await call(input))?.block, true, input.command);
  live.currentMasterVersion = version;
  live.status = "RECONCILING";
  assert.equal((await call(a))?.block, true);
  live.status = "RUNNING";
  output["--raw=/readyz"] = undefined;
  assert.equal((await call(a))?.block, true);
  output["--raw=/readyz"] = "ok";
  const [submitted, duplicate] = await Promise.all([call(a), call(a)]);
  assert.equal(submitted, undefined);
  assert.equal(duplicate?.block, true);
  assert.deepEqual(decisions.slice(-2).map(d => [d.via, d.prompts.length, d.outcome]).sort(),
    [["rollout", 0, "allow"], ["rollout", 0, "block"]]);
  assert.equal((await call(upgrade("beta")))?.block, true);
  live.nodePools[0].version = version;
  output.nodes = `True v${version}\nFalse v${version}`;
  assert.equal((await call(upgrade("beta")))?.block, true);
  output.nodes = `True v${version}`;
  live.id = "recreated";
  assert.equal((await call(upgrade("beta")))?.block, true);
  live.id = "cluster-1";
  assert.equal(await call(upgrade("beta")), undefined);
  assert.equal((await call(upgrade("beta")))?.block, true);
  assert.equal(prompts.length, 1);
  assert.equal(reviews.length, 1);
});

test("rollout consent cannot come from a one-off decision, missing evidence, navigation or an earlier turn", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const reason of ["once", "unavailable", "input", "end", "branch", "expired", "revoke"]) {
    const h = rolloutHost(reason === "once" ? "approve" : "rollout");
    if (reason === "unavailable") h.io.cluster = async () => undefined;
    const result = await h.call(upgrade());
    if (reason === "unavailable") {
      assert.equal(result?.block, true);
      assert.doesNotMatch(h.prompts[0], /value="rollout"/);
      continue;
    }
    assert.equal(result, undefined);
    h.live.currentMasterVersion = version;
    if (reason === "input") h.handlers.input({ source: "interactive" });
    if (reason === "end") h.handlers.agent_end({ willContinue: false });
    if (reason === "branch") h.handlers.session_branch({}, h.context);
    if (reason === "expired") t.mock.timers.tick(4 * 60 * 60 * 1000);
    if (reason === "revoke") await h.command("on");
    assert.equal((await h.call(upgrade("alpha")))?.block, true, reason);
    assert.equal(h.prompts.length, 2, reason);
  }
});

test("rollout remediation only covers one UID-bound eviction of a replicated Deployment in the draining pool", async () => {
  const body = JSON.stringify({ apiVersion: "policy/v1", kind: "Eviction", metadata: { name: "web-0", namespace: "shop" },
    deleteOptions: { preconditions: { uid: "pod-uid" } } });
  const command = `kubectl --context prod create --raw=/api/v1/namespaces/shop/pods/web-0/eviction -f - <<< '${body}'`;
  for (const choice of ["rollout", "eviction"]) {
    const { call, live, output, prompts, decisions } = rolloutHost(choice);
    live.currentMasterVersion = version;
    assert.equal(await call(upgrade("alpha")), undefined);
    live.nodePools[0].status = "RECONCILING";
    if (choice === "rollout") {
      assert.equal((await call({ command }))?.block, true);
      continue;
    }
    for (const unsafe of [
      "kubectl --context prod delete pod web-0 -n shop", command.replace("pod-uid", "stale-uid"),
      command.replace("prod", "control"), `${command}; echo extra`, command.replace("shop", "other"),
    ]) assert.equal((await call({ command: unsafe }))?.block, true, unsafe);
    for (const [field, value] of [
      ["node", "other true"], ["node", "alpha false"], ["pod", "pod-uid node-a StatefulSet db uid"],
      ["replicaset", "rs-uid Deployment 2 2 2 1"], ["replicaset", "rs-uid Deployment 3 2 2 2"],
    ]) {
      const previous = output[field];
      output[field] = value;
      assert.equal((await call({ command }))?.block, true, value);
      output[field] = previous;
    }
    const before = prompts.length;
    assert.equal(await call({ command }), undefined);
    assert.equal(prompts.length, before);
    assert.deepEqual([decisions.at(-1).via, decisions.at(-1).outcome], ["eviction", "allow"]);
    assert.equal((await call({ command }))?.block, true);
    live.nodePools[0].status = "RUNNING";
    live.nodePools[0].version = version;
    output.replicaset = "rs-uid Deployment 2 2 2 1";
    assert.equal((await call(upgrade("beta")))?.block, true);
    output.replicaset = "rs-uid Deployment 2 2 2 2";
    assert.equal(await call(upgrade("beta")), undefined);
  }
});

test("a late routine verdict cannot approve a restart after the review deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers();
  let signal;
  const h = host({
    entries: [{ type: "message", message: { role: "user", content: "Restart web in control." } }],
    reviewer: (ctx, input) => review(ctx, input, (_model, _request, options) => {
      signal = options.signal;
      return late.promise;
    }),
  });
  h.context.modelRegistry = { find: () => ({}), resolver: () => async () => "synthetic" };
  h.context.sessionManager.getSessionId = () => "example";
  let html;
  h.context.ui.formDialog = async form => { html = form; };
  const pending = h.call(restart);
  t.mock.timers.tick(8_000);
  assert.equal(signal.aborted, true);
  late.resolve({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify(routine) }] });
  assert.equal((await pending)?.block, true);
  assert.match(html, /review unavailable/i);
});

test("routine advice still requires a decision for destructive, uncertain and mixed calls", async () => {
  const h = host({ reviewer: async () => routine });
  let prompts = 0;
  h.context.ui.formDialog = async () => { prompts++; };
  async function needsApproval(input, tool) {
    const before = prompts;
    const source = input.command ?? input.code;
    assert.equal((await h.call(input, tool))?.block, true, source);
    assert.equal(prompts, before + 1, source);
  }
  for (const command of [
    "kubectl --context prod delete pod preview",
    "kubectl --context control delete pod preview",
    "gcloud --project example-control compute instances delete preview",
    "tofu apply",
    "kubectl rollout restart deployment/web",
    "kubectl --context staging rollout restart deployment/web",
    "kubectl --context control --context staging rollout restart deployment/web",
    'kubectl --context "prod-$region" rollout restart deployment/web',
    'kubectl --context control -n "$namespace" rollout restart deployment/web',
    "kubectl --context control unknown deployment/web",
    "kubectl config use-context dev",
  ]) await needsApproval({ command });
  for (const other of [
    "kubectl --context dev delete pod preview",
    "kubectl --context control delete pod preview",
    "curl -X DELETE https://api.example.invalid/items/preview",
  ]) {
    for (const [first, second] of [[restart.command, other], [other, restart.command]]) {
      await needsApproval({ command: `${first}; ${second}` });
      await needsApproval({ code: `await sh("${first}"); await sh("${second}")`, language: "js" }, "eval");
    }
  }
});

test("a routine review of a deletion summarizes long source but never grants or carries over approval", async () => {
  const routine = { verdict: "routine", summary: "Deletes the preview pod.", impact: "Its replacement may take a moment." };
  const { call, context, reviews } = host({ reviewer: async () => routine });
  const command = `${restricted.command} # ${"x".repeat(2100)}\n# </pre><input> && tail`;
  const input = { command, cwd: "../a&b", i: "Replacing preview pod" };
  let html;
  let answer;
  let prompts = 0;
  context.ui.formDialog = async form => {
    prompts++;
    html = form;
    return answer;
  };
  for (answer of [undefined, {}, { data: {} }, { data: { decision: "reject" } }, { ...approve, timedOut: true }]) {
    assert.equal((await call(input))?.block, true);
  }
  assert.equal(reviews[0].ctx, context);
  assert.deepEqual(reviews[0].input, {
    tool: "bash", language: "Bash", source: command, intent: input.i,
    where: `/work/infra/live/a&b (session: ${cwd})`, reason: check(command, cwd, true).reason,
  });
  assert.ok(html.includes(routine.summary));
  assert.ok(html.includes(routine.impact));
  assert.match(html, /control/i);
  assert.match(html, /a&amp;b/);
  assert.doesNotMatch(html, /x{100}|<input> && tail/);
  answer = approve;
  assert.equal(await call(input), undefined);
  answer = undefined;
  assert.equal((await call(input))?.block, true);
  assert.equal(prompts, 7);
  assert.equal(reviews.length, prompts);
});

test("eval reviews use the tool's language and title; missing advice still requires a decision", async () => {
  const { call, context, reviews } = host();
  let html;
  let answer;
  context.ui.formDialog = async form => { html = form; return answer; };
  const code = `await sh("kubectl --context prod delete pod stuck") // \x1b[2J<input>`;
  const title = "Replacing stuck pod";
  assert.equal((await call({ code, language: "js", title }, "eval"))?.block, true);
  assert.match(html, /review unavailable/i);
  assert.ok(html.includes("\\u001b[2J&lt;input&gt;"));
  assert.deepEqual(reviews[0].input, {
    tool: "eval", language: "JavaScript", source: code, intent: title, where: cwd, reason: checkEval(code, cwd, true).reason,
  });
  answer = approve;
  for (const [language, expected] of [["py", "Python"], [undefined, "eval"], ["other", "eval"]]) {
    const input = { code: `sh("${restricted.command}")`, language, title: 42, i: "Ignored" };
    assert.equal(await call(input, "eval"), undefined);
    assert.equal(reviews.at(-1).input.language, expected);
    assert.equal(reviews.at(-1).input.intent, undefined);
  }
});

test("confirmation fallback requires true and defaults to No", async () => {
  const { call, context } = host();
  let options;
  let text;
  context.ui.confirm = async (_title, message, opts) => {
    text = message;
    options = opts;
    return true;
  };
  assert.equal(await call(restricted), undefined);
  assert.ok(text.includes(restricted.command));
  assert.equal(options.initialIndex, 1);
  assert.ok(options.timeout > 0);
  context.ui.confirm = async () => "yes";
  assert.equal((await call(restricted))?.block, true);
  context.ui.confirm = async (_title, _message, opts) => { opts.onTimeout(); return true; };
  assert.equal((await call(restricted))?.block, true);
  context.ui.confirm = async () => { throw new Error("UI unavailable"); };
  assert.equal((await call(restricted))?.block, true);
});

test("a failed, unsupported or timed-out form cannot fall through to a second prompt", async () => {
  const { call, context } = host();
  let fallback = 0;
  context.ui.confirm = async () => { fallback++; return true; };
  context.ui.formDialog = async () => { throw new Error("UI unavailable"); };
  assert.equal((await call(restricted))?.block, true);
  context.ui.formDialog = async (_html, opts) => { opts.onTimeout(); return approve; };
  assert.equal((await call(restricted))?.block, true);
  context.ui.formDialog = async () => undefined;
  assert.equal((await call(restricted))?.block, true);
  assert.equal(fallback, 0);
  delete context.ui.formDialog;
  delete context.ui.confirm;
  assert.equal((await call(restricted))?.block, true);
});

test("only interactive requests for approval reach the reviewer or UI", async () => {
  const { context, call, reviews } = host({ reviewer: async () => routine });
  let prompts = 0;
  context.ui.formDialog = async () => { prompts++; return approve; };
  for (const [command, kind, hasUI, mode] of [
    [destructive.command, "main", true, "tui"],
    [restricted.command, "main", false, "tui"],
    [restricted.command, "main", true, "print"],
    [restricted.command, "main", true, "json"],
    [restricted.command, "sub", false, "rpc"],
    [restricted.command, "sub", true, "tui"],
  ]) {
    context.agent.kind = kind;
    context.hasUI = hasUI;
    context.mode = mode;
    const result = await call({ command: `${command} --token=private-marker` });
    assert.equal(result?.block, true);
    assert.doesNotMatch(result.reason, /private-marker|--token|preview/);
    if (command !== destructive.command) assert.equal((await call(restart))?.block, true);
  }
  context.agent.kind = "main";
  assert.equal(await call({ command: "kubectl --context prod get pods" }), undefined);
  assert.equal(await call({ command: "git push --force origin main" }), undefined);
  assert.equal(prompts, 0);
  assert.equal(reviews.length, 0);
});

test("malformed shell and eval calls fail closed without intercepting unrelated tools", async () => {
  const { call, context, reviews } = host();
  context.ui.confirm = async () => true;
  for (const input of [undefined, null, {}, { command: [] }, { command: "pwd", cwd: {} }, { command: "pwd\0" }]) {
    assert.equal((await call(input))?.block, true);
  }
  for (const input of [null, { code: 12 }, { command: restricted.command }]) {
    assert.equal((await call(input, "eval"))?.block, true);
  }
  assert.equal(await call({ command: destructive.command }, "write"), undefined);
  assert.equal((await call({ ...devChange, cwd: "../prod" }))?.block, true);
  context.cwd = "/work/infra/live/prod";
  assert.equal((await call({ ...devChange, cwd: "../dev" }))?.block, true);
  assert.equal(reviews.length, 0);
});

test("session choice persists on resume and follows the active branch, not abandoned entries", async () => {
  const parent = host({ id: "history" });
  await parent.start();
  assert.equal((await parent.call(devChange))?.block, true);
  await parent.command("off");
  assert.equal(parent.statuses.at(-1), "guard off");
  assert.equal(await parent.call(devChange), undefined);
  const offBranch = parent.session.entries.slice();
  await parent.handlers.session_shutdown({}, parent.context);

  const resumed = host({ id: "history", entries: [...offBranch] });
  await resumed.start();
  assert.equal(await resumed.call(devChange), undefined);
  await resumed.command("on");
  assert.equal((await resumed.call(devChange))?.block, true);
  const onBranch = resumed.session.entries;
  resumed.session.entries = offBranch;
  await resumed.handlers.session_tree({}, resumed.context);
  assert.equal(await resumed.call(devChange), undefined);
  resumed.session.entries = onBranch;
  await resumed.handlers.session_branch({}, resumed.context);
  assert.equal((await resumed.call(devChange))?.block, true);
  resumed.session.entries = [...offBranch, { ...offBranch[0], data: { on: "false" } }];
  await resumed.handlers.session_tree({}, resumed.context);
  assert.equal((await resumed.call(devChange))?.block, true);
  resumed.session.entries = [];
  await resumed.handlers.session_branch({}, resumed.context);
  assert.equal(resumed.statuses.at(-1), undefined);
  resumed.context.ui.confirm = async () => true;
  assert.equal(await resumed.call(devChange), undefined);
});

test("parallel session trees share only their own switch, with no child or stale approvals", async () => {
  const parent = host({ id: "alpha" });
  const child = host({ id: "alpha/worker", kind: "sub", hasUI: false });
  const nested = host({ id: "alpha/worker/helper", kind: "sub" });
  const other = host({ id: "alpha-2" });
  const unrelated = host({ id: "alpha-2/worker", kind: "sub" });
  for (const h of [parent, child, nested, other, unrelated]) await h.start();
  assert.equal((await child.call(devChange))?.block, true);
  nested.context.ui.confirm = async () => true;
  await nested.command("off");
  assert.equal((await nested.call(devChange))?.block, true);
  await parent.command("off");
  for (const h of [parent, child, nested]) {
    assert.equal(await h.call(devChange), undefined);
    assert.equal((await h.call(restricted))?.block, true);
    assert.equal((await h.call({ ...devChange, cwd: "../prod" }))?.block, true);
  }
  for (const h of [other, unrelated]) assert.equal((await h.call(devChange))?.block, true);
  const saved = parent.session.entries;
  parent.session.file = "/sessions/fresh.jsonl";
  parent.session.entries = [];
  await parent.handlers.session_switch({ reason: "new" }, parent.context);
  for (const h of [parent, child, nested]) assert.equal((await h.call(devChange))?.block, true);
  parent.session.file = "/sessions/alpha.jsonl";
  parent.session.entries = saved;
  await parent.handlers.session_switch({ reason: "resume" }, parent.context);
  assert.equal(await child.call(devChange), undefined);
  await parent.handlers.session_shutdown({}, parent.context);
  assert.equal((await child.call(devChange))?.block, true);
});

test("navigation or UI loss invalidates a pending review before it can allow or prompt", async () => {
  const lookup = { command: "gcloud monitoring uptime list-configs --project=example-prod" };
  for (const change of ["branch", "session", "file", "ui"]) {
    for (const [input, verdict] of [[restart, "routine"], [lookup, "read_only"]]) {
      const advice = Promise.withResolvers();
      const h = host({ reviewer: () => advice.promise });
      let prompts = 0;
      h.context.ui.formDialog = async () => { prompts++; return approve; };
      const pending = h.call(input);
      assert.equal(h.reviews.length, 1);
      if (change === "branch") await h.handlers.session_tree({}, h.context);
      if (change === "session") await h.handlers.session_switch({ reason: "new" }, h.context);
      if (change === "file") h.session.file = "/sessions/other.jsonl";
      if (change === "ui") h.context.hasUI = false;
      advice.resolve({ ...routine, verdict });
      assert.equal((await pending)?.block, true);
      assert.equal(prompts, 0);
    }
  }
});

test("a stale dialog cannot approve a pending call after navigation or UI loss", async () => {
  for (const navigate of [true, false]) {
    const h = host({ id: sessionId });
    const dialog = Promise.withResolvers();
    const opened = Promise.withResolvers();
    h.context.ui.formDialog = () => { opened.resolve(); return dialog.promise; };
    const pending = h.call(restricted);
    await opened.promise;
    h.context.sessionManager.getSessionId = () => "different-session";
    if (navigate) await h.handlers.session_tree({}, h.context);
    else h.context.hasUI = false;
    dialog.resolve(approve);
    assert.equal((await pending)?.block, true);
    const [row] = h.decisions;
    assert.deepEqual([row.sessionId, row.prompts[0].decision, row.via, row.outcome], [sessionId, "approve", "stale", "block"]);
  }
});
