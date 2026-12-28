const cells = (expect, inputs, options = {}) => inputs.map(code => ({ code, expect, ...options }));

export default [
  // Omp shell helpers, including Python strings, JS templates and nested tool calls.
  ...cells("deny", [
    `await sh('k --context prod drain worker-1')`,
    'await sh`gcloud projects delete example-dev --quiet`',
    'await sh(`helm --kube-context=prod uninstall api`)',
    `await sh("""set -e
kubectl --context prod delete pvc data
""")`,
    'await sh("kubectl --context control apply -f api.yaml\\ngcloud auth revoke --all")',
    'await sh("kubectl --context prod delete pod worker"); await sh("kubectl --context prod delete pod web")',
    'for (const name of names) await sh("kubectl --context prod delete pod worker")',
    `await sh("kubectl --context prod delete pod stuck")
await sh("kubectl --context prod delete ns jobs")`,
    `await tool.bash({ i: "Removing namespace", command: "kubectl --context prod delete ns jobs" })`,
    `await tool.bash({"command": "gcloud projects delete example-dev", "i": "Cleaning up"})`,
    `cmd = "helm --kube-context prod uninstall api"\nawait sh(cmd)`,
  ]),
  ...cells("ask", [
    `await sh("kubectl apply -f api.yaml", 20)`,
    'await sh`helm --kube-context prod upgrade api ./chart`',
    `await tool.bash({"i": "Updating instance", "command": "gcloud --configuration hub compute instances stop app"})`,
    `await sh("kubectl config use-context dev")`,
    `await sh("tfat")`,
  ]),
  ...cells("ask", [
    `await tool.bash({command: "tofu state mv old new", i: "Moving state"})`,
    `Bun.spawn(["helm", "--kube-context=dev", "uninstall", "api"])`,
    `subprocess.run(["k", "--context", "playground", "delete", "pods", "--all"])`,
  ], { off: "allow" }),
  ...cells("deny", [`await sh("tfa")`], { cwd: "/work/infra/live/prod" }),
  ...cells("deny", [`await sh("kubectl delete namespace old")`], { runtime: "prod" }),
  ...cells("allow", [
    `await sh("kubectl --context dev apply -f prod.yaml")`,
    'await sh`k --context prod auth can-i delete namespaces`',
    `await tool.bash({i: "Reviewing tofu apply output", command: "tofu -chdir=../prod plan"})`,
    `await sh('git push --force-with-lease origin feature/fix')`,
  ]),

  // The Python runner executes shell escapes and the whole body of a bash cell.
  ...cells("deny", [
    `!gcloud projects delete example-dev`,
    `output = !kubectl --context prod delete ns jobs`,
    `!helm --kube-context prod \\\n  uninstall api`,
    `%%bash\nset -e\ngcloud projects delete example-dev`,
  ]),
  ...cells("ask", [
    `if ready:\n    result = !kubectl apply -f api.yaml`,
    `%%bash\nkubectl config use-context playground`,
  ]),
  ...cells("allow", [
    `!kubectl --context prod get pods`,
    `example = """\n!gcloud projects delete example-dev\n%%bash\nkubectl --context prod delete ns jobs\n"""`,
    `# !gcloud projects delete example-dev`,
    '!ready && `gcloud projects delete example-dev`',
    `!not; console.log("kubectl --context prod delete ns jobs")`,
  ]),

  // Follow command construction, not just string literals at the call site.
  ...cells("deny", [
    'const args = ["--context", "prod"]; await sh`kubectl ${args} delete ns jobs`',
    'const argv = ["gcloud", "projects", "delete", "example-dev"]; await sh`${argv}`',
    'const cmd = { run: "gcloud projects delete example-dev" }; await sh(cmd.run)',
    `const args = "kubectl --context dev delete ns jobs".split(" "); args[2] = "prod"; await sh(args.join(" "))`,
    `cmd = "gcloud projects "\ncmd += "delete example-dev"\nsh(cmd)`,
    `await sh(...["gcloud projects delete example-dev"])`,
  ]),
  ...cells("ask", [
    `cmd = "kubectl --context dev get pods"\ncmd = runtime_command()\nsh(cmd)`,
    `let cmd = "gcloud projects delete example-dev"; if (skip) { cmd = "pwd" } await sh(cmd)`,
    `ctx = "prod"\nif ready:\n    ctx = "dev"\nsh(f"kubectl --context {ctx} apply -f api.yaml")`,
    'await sh(`echo starting; ${flag ? "gcloud projects delete example-dev" : "pwd"}`)',
    'const args = ["kubectl", "--context=dev", "apply", ...extra]; await sh`${args}`',
    'await sh`kubectl --context=dev apply -f api.yaml ${getOptions()}`',
    `const cmds = ["gcloud projects delete example-dev"]; for (const cmd of cmds) await sh(cmd)`,
    `sh(${"(".repeat(48)}"gcloud projects delete example-dev"${")".repeat(48)})`,
    `#${"x".repeat(256 * 1024)}\nsh("gcloud projects delete example-dev")`,
  ]),
  ...cells("allow", [
    'const args = ["--context", "prod"]; await sh`kubectl ${args} get pods`',
    'const example = "gcloud projects delete example-dev"; await sh`printf %s ${example}`',
    `const cmd = "kubectl --context prod delete ns jobs"; print(cmd.split(" "))`,
  ]),

  // Shell strings and executable/argv forms must reach the same policy.
  ...cells("deny", [
    `import os\nos.system("gcloud --project=example-dev organizations add-iam-policy-binding 123 --role=roles/viewer --member=group:ops@example.invalid")`,
    `os.popen('gcloud auth revoke --all')`,
    `subprocess.run("kubectl --context prod delete secret api", shell=True, check=True)`,
    `subprocess.Popen(['bash', '-lc', 'helm --kube-context prod uninstall api'])`,
    `subprocess.call(("/usr/bin/kubectl", "--context=prod", "delete", "node", "worker"))`,
    `subprocess.check_call(["gcloud", "projects", "delete", "example-dev"])`,
    `import subprocess as sp\nsp.run(["kubectl", "--context", "prod", "delete", "ns", "jobs"])`,
    `from subprocess import run as invoke\ninvoke(["gcloud", "auth", "revoke"])`,
    `await asyncio.create_subprocess_exec("gcloud", "projects", "delete", "example-dev")`,
    'await Bun.$`gcloud projects delete example-dev`',
    `Bun.spawn({cmd: ["kubectl", "--context", "prod", "delete", "pods", "--all"], stdout: "pipe"})`,
    `Bun.spawnSync(["sh", "-c", "gcloud billing projects unlink example-dev"])`,
    `const argv = ["kubectl", "--context=prod", "delete", "ns", "jobs"]; Bun.spawn(argv)`,
    `require("node:child_process").execSync("kubectl config use-context prod")`,
    `const cp = require("child_process"); cp.execFileSync("gcloud", ["projects", "delete", "example-dev"])`,
    `import { spawn as launch } from "node:child_process"; launch("kubectl", ["--context", "prod", "delete", "ns", "x"])`,
    `child_process.spawnSync("kubectl", ["--context", "prod", "delete", "pvc", "data"])`,
  ]),
  ...cells("ask", [
    `os.system("helm --kube-context control upgrade web ./web")`,
    `subprocess.check_output(["gcloud", "--configuration=blue", "compute", "instances", "stop", "api"])`,
    `subprocess.run(["kubectl", "--context=prod", "rollout", "restart", "deploy/api"], check=True)`,
    `Bun.spawn(["gcloud", "compute", "instances", "start", "web"])`,
    `child_process.exec("k --context prod delete pod stuck", callback)`,
    `const { execFile } = require("node:child_process"); execFile("helm", ["upgrade", "api", "./chart"], cb)`,
  ]),
  ...cells("allow", [
    `subprocess.run(["kubectl", "--context", "prod", "get", "pods", "-o", "json"], capture_output=True)`,
    `subprocess.check_call(["gcloud", "--configuration", "green", "compute", "instances", "start", "web"])`,
    `Bun.spawnSync({cmd: ["kubectl", "--context=dev", "delete", "pod", "stuck"]})`,
    'await Bun.$`gcloud --project=example-prod compute instances list`',
    `child_process.execFileSync("helm", ["--kube-context", "prod", "list"])`,
  ]),

  // A named script consumes everything after its filename as data, not interpreter flags.
  ...cells("allow", [
    `const offlinePlan = async (items=buildFixture().items, flags=[]) => {
      const folder = await fs.mkdtemp(tmpdir());
      const file = folder + "/inventory.json";
      return Bun.spawnSync(["uv", "run", "--offline", "--no-project", "python", "-B",
        \`\${root}/scripts/preflight.py\`, "--version", "1.2.3", "--context", "fixture", "--inventory", file, ...flags], {cwd: folder})
    }`,
    `subprocess.run(["python3.12", "-I", "-W", "ignore", "report.py", "--project", "test", *options])`,
    `Bun.spawn(["uv", "run", "--with", "click", "--", "report.py", "--context=fixture", ...opts])`,
    `child_process.spawn("node", ["--import", "./register.mjs", "fixture.mjs", "--eval", "kubectl", ...args])`,
    `Bun.spawn(["bun", "--", "report.ts", "--configuration", ...args])`,
    `const run = args => Bun.spawn(args); run(["python", "test.py", "--context", ...options])`,
    `Bun.spawn(["printf", "%s", "kubectl --context prod", ...examples])`,
    `subprocess.run(["grep", "--context", "2", "terraform", *files])`,
    'Bun.spawn(["kubectl", "--context=prod", "get", "pods", `--sort-by=${field()}`, `--output=custom-columns=${columns.join(",")}`])',
  ]),
  ...cells("ask", [
    `Bun.spawn([program, "report.py", "--context", ...flags])`,
    `Bun.spawn(["uv", "run", program, "--context", "fixture", ...flags])`,
    `Bun.spawn(["python", "-X", ...options, "report.py", "--context", ...flags])`,
    `Bun.spawn(["python", "-c", code, "--context", ...flags])`,
    `Bun.spawn(["python", "-", "--context", ...flags])`,
    `Bun.spawn(["sh", "-c", "echo --context", ...args])`,
    `Bun.spawn(["uv", "run", ...options, "python", "report.py", "--context", "fixture"])`,
    `Bun.spawn(["uv", "run", "--unknown", "python", "report.py", "--context", ...flags])`,
    `Bun.spawn(["python", ...options, "report.py", "--context", "fixture"])`,
    `Bun.spawn(["python", script, "--context", "fixture", ...flags])`,
    `Bun.spawn(["python", "-m", "tools", "report.py", "--context", ...flags])`,
    `Bun.spawn(["node", "--unknown", "report.js", "--project", ...flags])`,
    `Bun.spawn(["uv", "run", "kubectl", "--context", "prod", ...actions])`,
    `Bun.spawn(["kubectl", "--context=prod", "get", "pods", ...format])`,
    `const file = "report.py"; const run = args => Bun.spawn(args); const check = file => run(["python", file, "--context", ...flags])`,
    `child_process.spawn("python", ["report.py", "--context", ...opts], {shell: true})`,
    'await sh(`python report.py --context fixture ${options.join(" ")}`)',
  ]),
  ...cells("deny", [
    `Bun.spawn(["uv", "run", "--offline", "python", "-Bc", 'import os; os.system("kubectl --context prod delete ns jobs")', ...flags])`,
    `Bun.spawn(["node", "--eval", 'child_process.execSync("gcloud projects delete example-dev")', ...args])`,
    'Bun.spawn(["python", "report.py", "--context", `${await sh("kubectl --context prod delete ns jobs")}`, ...args])',
    `Bun.spawn(["python", "report.py", "--context", ...args]); Bun.spawn(["kubectl", "--context=prod", "delete", "ns", "jobs"])`,
    'Bun.spawn(["kubectl", "--context=prod", "delete", "pods", `-l=${labels.join(",")}`])',
  ]),

  // Inspect argv at every direct use of a local spawn helper, not just its definition.
  ...cells("allow", [
    `const capture = async (args) => {
      const proc = Bun.spawn(args, {stdout: "pipe", stderr: "pipe"});
      return new Response(proc.stdout).text()
    };
    const list = async (ns, labels) => {
      const expr = String.raw\`{.items[*].metadata.name}\`;
      return await capture(["kubectl", "--context", "prod", "--namespace", ns, "get", "pods",
        \`--selector=app in (\${labels.join(",")})\`, "-o", \`jsonpath=\${expr}\`])
    }; await list(group, names)`,
    `const run = args => Bun.spawnSync(args); run(["kubectl", "--context=prod", "get", "nodes"]); run(["git", "status"])`,
  ]),
  ...cells("ask", [
    `const run = args => Bun.spawn(args); run(["kubectl", "--context=prod", "apply", "-f", "api.yaml"])`,
    `const run = args => Bun.spawn(args); run(["kubectl", "get", "pods"]); run(other)`,
    `const run = args => Bun.spawn(args); run(["kubectl", "get", "pods"]); jobs.map(run)`,
    `const run = args => Bun.spawn(args); run(["kubectl", "--context=prod", ...extra])`,
    `const run = args => Bun.spawn(args); run(["kubectl", "--context=prod", action, "pods"])`,
    `const run = args => Bun.spawn(args, {env: custom}); run(["kubectl", "get", "pods"])`,
    `const run = args => { args.reverse(); return Bun.spawn(args) }; run(["kubectl", "get", "pods"])`,
    `const ctx = "dev"; const run = args => Bun.spawn(args); const change = ctx => run(["kubectl", "--context", ctx, "apply", "-f", "x"])`,
    'const ctx = "dev"; const run = args => Bun.spawn(args); const change = ctx => run(["kubectl", `--context=${ctx}`, "apply", "-f", "x"])',
    'await sh(`kubectl --context prod get pods --selector=${makeSelector()}`)',
  ]),
  ...cells("deny", [
    `const run = args => Bun.spawn(args); run(["kubectl", "get", "pods"]); run(["kubectl", "--context=prod", "delete", "ns", "jobs"])`,
    'const run = args => Bun.spawn(args); run(["kubectl", "--context=prod", "delete", "pods", `--selector=${makeSelector()}`])',
    `const run = args => Bun.spawn(args); run(["kubectl", "get", "pods"]); Bun.spawn(["helm", "--kube-context=prod", "uninstall", "api"])`,
  ]),

  // Unknown targets/actions need approval. A dynamic resource name alone need not hide a known decision.
  ...cells("ask", [
    'await sh`kubectl --context ${ctx} apply -f api.yaml`',
    `await sh(f"helm --kube-context {cluster} uninstall api")`,
    `os.system("gcloud --project " + project + " compute instances stop web")`,
    `subprocess.run(["kubectl", "--context", target, "delete", "namespace", "tmp"])`,
    `subprocess.run(["gcloud", "--project=example-dev", *action])`,
    `Bun.spawn(["kubectl", ...args])`,
    `child_process.spawnSync("helm", ["--kube-context", process.argv[2], "upgrade", "web", "./web"])`,
    'await tool.bash({command: `gcloud --configuration=${cfg} compute instances start web`, i: "Starting web"})',
  ]),
  ...cells("deny", [
    `await sh(f"gcloud projects delete {project}")`,
    'await sh`kubectl --context prod delete namespace ${name}`',
    `subprocess.run(["kubectl", "--context=prod", "delete", "node", node])`,
  ]),
  ...cells("allow", [
    'await sh`kubectl --context prod get pod ${pod}`',
    `subprocess.run(["kubectl", "--context", "prod", "logs", pod])`,
    'await sh`rg ${pattern} src`',
    `subprocess.run(["printf", "%s", message])`,
  ]),

  // Data, comments and non-shell arguments are not commands.
  ...cells("allow", [
    `print("kubectl --context prod delete namespace jobs")`,
    `const argv = ["gcloud", "projects", "delete", "example-dev"]; print(argv)`,
    `examples = ['git push -f origin main', 'gh repo delete example/demo']`,
    `const example = 'await sh("tofu destroy")'; console.log(example)`,
    `# subprocess.run(["glab", "auth", "logout"])\nprint("ok")`,
    `// await sh("kubectl --context prod drain worker")\nawait sh("pwd")`,
    `subprocess.run(["echo", "kubectl", "--context", "prod", "delete", "ns", "jobs"])`,
    `Bun.spawn(["git", "commit", "-m", "cleanup; gcloud projects delete example-dev"])`,
    `child_process.execFileSync("printf", ["%s", "$(kubectl --context prod delete ns jobs)"])`,
    `await sh("echo 'glab repo delete example/demo'")`,
    `await tool.bash({i: "Checking git push --force origin main", command: "git status"})`,
  ]),

  // Resolve the target from the environment of the command that actually runs.
  ...cells("deny", [
    `process.env.KUBECONFIG = "/tmp/prod-config"; await sh("kubectl delete namespace jobs")`,
    `subprocess.run(["kubectl", "delete", "pvc", "data"], env={**os.environ, "KUBECONFIG": "/tmp/prod-config"})`,
    `Bun.spawn(["gcloud", "kms", "keys", "versions", "destroy", "2", "--location=global", "--keyring=app", "--key=logs"], {env: {...process.env, CLOUDSDK_ACTIVE_CONFIG_NAME: "blue"}})`,
    `await sh("gcloud --impersonate-service-account operator@example.invalid --project example-prod kms keys versions destroy 2 --location global --keyring app --key logs")`,
  ]),
  ...cells("ask", [
    `subprocess.run(["kubectl", "apply", "-f", "api.yaml"], env={**os.environ, "KUBECONFIG": "/tmp/dev-config"})`,
  ]),
  ...cells("allow", [
    `await sh("kubectl --kubeconfig=/tmp/prod-config get nodes")`,
    `subprocess.run(["gcloud", "--impersonate-service-account", "operator@example.invalid", "--project", "example-prod", "compute", "instances", "list"])`,
    `subprocess.run(["gcloud", "projects", "list"], env={**os.environ, "LANG": "C"})`,
  ]),
];
