import assert from "node:assert/strict";
import test from "node:test";
import guard, { check, checkEval } from "./guard.ts";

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
    "kubectl --context ai apply -f app.yaml",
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

function host({ id = "review", entries = [], kind = "main", hasUI = true } = {}) {
  const handlers = {};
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
    sessionManager: { getBranch: () => session.entries, getSessionFile: () => session.file },
    ui: {
      setStatus: (_name, status) => statuses.push(status),
      notify: () => {},
      confirm: async () => false,
    },
  };
  guard(pi);
  return {
    handlers, context, session, statuses,
    command: args => command(args, context),
    start: () => handlers.session_start({}, context),
    call: (input, toolName = "bash") => handlers.tool_call({ toolName, input }, context),
  };
}

const restricted = { command: "kubectl --context control delete pod preview" };
const destructive = { command: "kubectl --context prod delete namespace preview" };
const devChange = { command: "tofu apply" };
const approve = { data: { decision: "approve" } };

test("approval shows the whole command as text, defaults to reject and grants only this call", async () => {
  const { call, context } = host();
  const command = `${restricted.command} # ${"x".repeat(2100)}\n# </pre><input> && tail`;
  let html;
  let answer;
  let prompts = 0;
  context.ui.formDialog = async form => {
    prompts++;
    html = form;
    return answer;
  };
  for (answer of [undefined, {}, { data: {} }, { data: { decision: "reject" } }, { ...approve, timedOut: true }]) {
    assert.equal((await call({ command }))?.block, true);
  }
  assert.match(html, /<p>[^<]*control/i);
  assert.match(html, /value="reject" checked>/);
  assert.doesNotMatch(html, /value="approve" checked>/);
  assert.ok(html.includes(`${"x".repeat(2100)}\n# &lt;/pre&gt;&lt;input&gt; &amp;&amp; tail</pre>`));
  answer = approve;
  assert.equal(await call({ command }), undefined);
  answer = undefined;
  assert.equal((await call({ command }))?.block, true);
  assert.equal(prompts, 7);
  const code = `await sh("kubectl --context prod delete pod stuck") // \x1b[2J<input>`;
  answer = approve;
  assert.equal(await call({ code }, "eval"), undefined);
  assert.ok(html.includes("eval in " + cwd));
  assert.ok(html.includes("\\u001b[2J&lt;input&gt;</pre>"));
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
  assert.ok(text.endsWith(restricted.command));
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

test("dangerous calls never prompt or leak arguments to the agent when approval is impossible", async () => {
  const { context, call } = host();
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
  }
  assert.equal(prompts, 0);
  assert.equal(await call({ command: "kubectl --context prod get pods" }), undefined);
  assert.equal(await call({ command: "git push --force origin main" }), undefined);
});

test("malformed shell and eval calls fail closed without intercepting unrelated tools", async () => {
  const { call, context } = host();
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

test("a stale dialog cannot approve a pending call after navigation or UI loss", async () => {
  for (const navigate of [true, false]) {
    const h = host({ id: "pending" });
    const dialog = Promise.withResolvers();
    h.context.ui.formDialog = () => dialog.promise;
    const pending = h.call(restricted);
    if (navigate) await h.handlers.session_tree({}, h.context);
    else h.context.hasUI = false;
    dialog.resolve(approve);
    assert.equal((await pending)?.block, true);
  }
});
