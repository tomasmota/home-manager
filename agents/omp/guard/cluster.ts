import { delimiter, resolve } from "node:path";
import { environment, parseArgs, type Command, type Intent, type ParsedArgs } from "./policy.ts";
const unknown: Intent = { risk: "ask", rule: "unknown-operation", reason: "unrecognized cluster operation" };
const change: Intent = { risk: "change" };
const routine: Intent = { risk: "change", autoEligible: true };
const routineFlags = ["-n", "--namespace", "--context", "--cluster", "--request-timeout", "--timeout"];
const replacementFlags = [...routineFlags, "--kubeconfig", "--dry-run", "--force", "--wait", "-o", "--output"];
const unresolved = /[$*?{}\[\]]/;
const resourceName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const literalImage = /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*(?::[\w][\w.-]{0,127}|@sha256:[a-f0-9]{64})$/;
const kubeFlags = "-n --namespace --context --cluster --kubeconfig --server --user --token --as --as-group --as-uid --certificate-authority --client-certificate --client-key --cache-dir --tls-server-name --request-timeout -l --selector --field-selector --timeout -v --v";
const kubectlFlags = `${kubeFlags} -s --as-user-extra --username --password --proxy-url -f --filename -k --kustomize -o --output --raw --grace-period --cascade --chunk-size --log-dir --log-file --profile --profile-output --kuberc --replicas --current-replicas --resource-version --subresource --type -p --patch --patch-file --prune-allowlist --field-manager --to-revision --revision`;
const helmFlags = "-n --namespace --kube-context --kubeconfig --kube-apiserver --server --kube-token --kube-as-user --kube-as-group --kube-ca-file --kube-tls-server-name --registry-config --repository-config --repository-cache --qps --burst-limit -f --values --set --set-string --set-file --set-json --timeout --history-max --output -o --version";
const helmfileFlags = `${helmFlags} --file -e --environment --context -l --selector --state-values-file --state-values-set --state-values-set-string --helm-binary --log-level --args --helm-args`;
const fluxFlags = `${kubeFlags} --label-selector --source --path --branch --url --kube-api-qps --kube-api-burst`;
const argoFlags = "--argocd-context --kube-context --kubeconfig --server --auth-token --config --grpc-web-root-path --header -H --loglevel --logformat --client-crt --client-crt-key --server-crt --port-forward-namespace --controller-name --server-name -o --output -N --app-namespace --project -l --selector --dest-server --dest-name --dest-namespace --name --revision --repo --path -f --file -p --parameter --resource --timeout";

function setting(cmd: Command, key: string): string | undefined {
  if (Object.hasOwn(cmd.env, key)) return cmd.env[key];
  if (!cmd.clearEnv && !cmd.unsetVars?.includes(key)) return cmd.runtime.env[key];
}

function currentContext(cmd: Command, config?: string): string | undefined {
  let value = config || setting(cmd, "KUBECONFIG");
  if (!value && (cmd.runtime.env.KUBECONFIG || cmd.env.HOME)) value = `${setting(cmd, "HOME") || "~"}/.kube/config`;
  if (value?.includes("$")) return undefined;
  const paths = value?.split(delimiter).map(path => !path || path.startsWith("~/") ? path : resolve(cmd.cwd, path));
  return cmd.runtime.kubeContext(paths?.join(delimiter));
}

// A server URL overrides even a named dev context. It can identify danger, never grant permission.
function endpoint(url: string): string {
  const kind = environment(url);
  return kind === "safe" ? "other" : kind;
}

// The alias is resolved against the default local kubeconfig, not arbitrary
// files, servers or context-like Helmfile environment names from the command.
function aiContext(cmd: Command, args: ParsedArgs, helm: boolean, name: string): string | undefined {
  if (!args.has(helm ? "--kube-context" : "--context") ||
      args.has(helm ? "--context" : "--kube-context", "--kubeconfig", "--cluster", "--current", "--kuberc",
        "--server", "-s", "--kube-apiserver", "--proxy-url", "--tls-server-name", "--kube-tls-server-name",
        "--args", "--helm-args", "--helm-binary")) return;
  if (cmd.clearEnv || setting(cmd, "HOME") !== cmd.runtime.env.HOME || setting(cmd, "KUBECONFIG") ||
      cmd.runtime.env.KUBECONFIG || setting(cmd, "KUBERC") || setting(cmd, "KUBERNETES_MASTER")) return;
  const inherited = helm && setting(cmd, "HELM_KUBECONTEXT");
  if (inherited && inherited !== name) return;
  const full = cmd.runtime.aiCluster();
  if (name === "ai" || name === full) return full;
}

function withCluster(cmd: Command, args: ParsedArgs, intent: Intent): Intent {
  const helm = cmd.tool === "helm" || cmd.tool === "helmfile";
  const targets = helm ? args.values("--kube-context") : args.values("--context", "--cluster");
  if (cmd.tool === "helmfile") targets.push(...args.values("--context"));
  const helmContext = helm && !targets.length ? setting(cmd, "HELM_KUBECONTEXT") : undefined;
  if (cmd.tool === "helmfile") {
    targets.push(...args.values("-e", "--environment"));
    for (const forwarded of args.values("--args", "--helm-args")) {
      if (/\$|--(?:kube-context|kube-apiserver|server|kubeconfig)\b/.test(forwarded)) targets.push(endpoint(forwarded));
    }
  }
  if (intent.targets) targets.push(...intent.targets);
  const servers = helm ? args.values("--kube-apiserver", "--server") : args.values("--server", "-s");
  const helmServer = helm && !servers.length ? setting(cmd, "HELM_KUBEAPISERVER") : undefined;
  if (helmServer) servers.push(helmServer);
  for (const server of servers) targets.push(endpoint(server));
  if (helmContext && targets.length) targets.push(helmContext);
  // An inherited or inline default is evidence of production, not an explicit safe destination.
  const implicit = !targets.some(Boolean) || enabled(args, "--current")
    ? helmContext || currentContext(cmd, args.last("--kubeconfig")) : undefined;
  const ai = targets.findIndex(target => target === "ai" || /^gke_[a-z0-9-]+_[a-z0-9-]+_ai$/.test(target));
  if (ai !== -1) {
    const full = targets.length === 1 && !implicit && aiContext(cmd, args, helm, targets[ai]);
    if (full) {
      targets[0] = full;
      return { ...intent, targets, aiCluster: true };
    }
    // A dev-looking project in a different GKE context is not verification.
    if (environment(targets[ai]) === "safe") targets[ai] = "other";
    return { ...intent, targets, implicit, autoEligible: false };
  }
  return { ...intent, targets, implicit };
}

function enabled(args: ParsedArgs, ...names: string[]): boolean {
  const value = args.last(...names);
  return value !== undefined && !/^(?:false|f|0)$/i.test(value);
}

function affirmative(args: ParsedArgs, ...names: string[]): boolean {
  return /^(?:true|t|1)$/i.test(args.last(...names) ?? "");
}

function selected(args: ParsedArgs): boolean {
  return args.has("-l", "--selector", "--field-selector", "--label-selector") || enabled(args, "--all") || enabled(args, "-A", "--all-namespaces");
}

function dryRun(args: ParsedArgs): boolean {
  return /^(?:true|t|1|client|server)$/i.test(args.last("--dry-run") ?? "");
}

const ambiguousReplacement: Intent = { risk: "ask", rule: "replacement", reason: "cannot resolve a single ordinary Kubernetes deletion or replacement" };
const evictionPath = /^\/api\/v1\/namespaces\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/pods\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\/eviction$/;

function rawMutation(args: ParsedArgs): Intent {
  const paths = args.values("--raw");
  const files = args.values("-f", "--filename");
  if (args.pos.length === 1 && args.pos[0] === "create" && !args.tail.length &&
      args.only(...routineFlags, "--raw", "-f", "--filename") && paths.length === 1 && evictionPath.test(paths[0]) &&
      files.length === 1 && files[0] === "-") {
    return { risk: "ask", rule: "eviction", reason: "pod eviction requires verified rollout authorization" };
  }
  return { risk: "destructive", reason: "writes directly to the Kubernetes API" };
}

function replacement(cmd: Command, args: ParsedArgs): Intent {
  const grace = args.values("--grace-period");
  if (enabled(args, "--force") || enabled(args, "--now") || grace.some(value => /^[+-]?0(?:[box])?[0_]*$/i.test(value))) {
    return { risk: "destructive", reason: "forces resource removal or bypasses graceful termination" };
  }
  const deleting = args.pos[0] === "delete";
  if (deleting) {
    if (args.has("-f", "--filename", "-k", "--kustomize")) {
      return { risk: "destructive", reason: "deletes an opaque resource set" };
    }
    // Only core pods are eligible. An arbitrary kind (even pods.<group>)
    // may be an operator-managed resource with persistent dependants.
    const words = args.tail.length ? args.pos.concat(args.tail) : args.pos;
    const first = words[1] ?? "";
    const slash = first.indexOf("/");
    if (words.length > (slash < 0 ? 3 : 2) || first.includes(",") || words[2]?.includes(",")) {
      return { risk: "destructive", reason: "deletes multiple Kubernetes resources" };
    }
    const kind = slash < 0 ? first : first.slice(0, slash);
    if (!kind || unresolved.test(kind)) return ambiguousReplacement;
    if (!/^(?:po|pods?)$/.test(kind)) return { risk: "destructive", reason: "deletes a non-pod Kubernetes resource" };
    const name = slash < 0 ? words[2] : first.slice(slash + 1);
    if (!name || !resourceName.test(name) || !args.only(...replacementFlags, "--grace-period", "--now",
        "--all", "-A", "--all-namespaces", "--ignore-not-found", "--interactive", "-i")) return ambiguousReplacement;
  } else {
    const files = args.values("-f", "--filename");
    if (args.pos.length !== 1 || args.tail.length || files.length !== 1 || !/^[\w./-]+\.(?:ya?ml|json)$/i.test(files[0]) ||
        !args.only(...replacementFlags, "-f", "--filename", "--field-manager", "--save-config", "--validate")) return ambiguousReplacement;
  }
  const config = args.last("--kubeconfig") || setting(cmd, "KUBECONFIG") || setting(cmd, "HOME");
  if ((config && unresolved.test(config)) || cmd.args.some(arg => unresolved.test(arg)) ||
      args.values("--context", "--cluster").length > 1 ||
      args.values("-n", "--namespace").length > 1 || args.values("--kubeconfig").length > 1 ||
      grace.length > 1 || (grace.length && !/^(?:-1|[1-9]\d*)$/.test(grace[0]))) return ambiguousReplacement;
  return deleting ? { risk: "change", podDelete: true } : change;
}

function exactFields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

function routinePatch(args: ParsedArgs): boolean {
  if (!args.only(...routineFlags, "-o", "--output", "--type", "-p", "--patch")) return false;
  const bodies = args.values("-p", "--patch");
  const types = args.values("--type");
  if (bodies.length !== 1 || types.length > 1) return false;
  const type = types[0] ?? "strategic";
  let patch: unknown;
  try { patch = JSON.parse(bodies[0]); } catch { return false; }

  if (type === "json") {
    if (!Array.isArray(patch) || !patch.length || patch.length > 3) return false;
    const path = patch.at(-1)?.path;
    if (typeof path !== "string" || !/^\/spec\/template\/spec\/containers\/(?:0|[1-9]\d*)\/image$/.test(path)) return false;
    for (let i = 0; i < patch.length; i++) {
      const op = patch[i];
      const last = i === patch.length - 1;
      if (!exactFields(op, "op", "path", "value") || op.op !== (last ? "replace" : "test") || typeof op.value !== "string") return false;
      if (op.path === path) {
        if (!literalImage.test(op.value)) return false;
      } else if (last || op.path !== path.replace(/image$/, "name") || !resourceName.test(op.value)) return false;
    }
  } else {
    if ((type !== "merge" && type !== "strategic") || !exactFields(patch, "spec") || !exactFields(patch.spec, "replicas")) return false;
    const replicas = patch.spec.replicas;
    if (typeof replicas !== "number" || !Number.isSafeInteger(replicas) || replicas < 1) return false;
  }
  // These shapes contain no whitespace in strings. Reject duplicate keys that JSON.parse silently discarded.
  return JSON.stringify(patch) === bodies[0].replace(/\s/g, "");
}

// A single resource can be spelled either TYPE NAME or TYPE/NAME. Never infer
// eligibility from "change": that includes deletes, arbitrary execs and patches.
function routineKubectl(args: ParsedArgs): boolean {
  const [verb, action] = args.pos;
  if (verb === "exec") {
    const [program, path] = args.tail;
    return args.pos.length === 2 && /^(?:(?:pod|po|deploy|deployment)\/)?[a-z0-9][a-z0-9.-]*$/.test(action) &&
      args.only(...routineFlags, "--container", "-c") &&
      ((args.tail.length === 1 && /^(?:hostname|id|whoami|pwd|uname)$/.test(program)) ||
       (args.tail.length === 2 && program === "cat" && /^\/etc\/(?:os-release|hostname)$/.test(path)));
  }
  if (args.tail.length) return false;
  const output = args.last("-o", "--output");
  if (output !== undefined && !/^(?:name|json|yaml|wide)$/.test(output)) return false;
  if (verb === "cordon" || verb === "uncordon") {
    return args.pos.length === 2 && resourceName.test(action) && args.only(...routineFlags);
  }
  if (verb === "create") {
    return /^(?:namespace|ns|configmap|cm)$/.test(action) && args.pos.length === 3 &&
      resourceName.test(args.pos[2]) && args.only(...routineFlags, "-o", "--output");
  }
  const setImage = verb === "set" && action === "image";
  if (!setImage && !/^(?:rollout|scale|label|annotate|patch)$/.test(verb)) return false;
  const start = verb === "rollout" || setImage ? 2 : 1;
  const first = args.pos[start] ?? "";
  const slash = first.indexOf("/");
  const kind = slash < 0 ? first : first.slice(0, slash);
  const name = slash < 0 ? args.pos[start + 1] : first.slice(slash + 1);
  const end = start + (slash < 0 ? 2 : 1);
  if (!name || !resourceName.test(name)) return false;
  const workload = /^(?:deploy(?:ments?)?|sts|statefulsets?|ds|daemonsets?)(?:\.apps)?$/.test(kind);
  if (verb === "label" || verb === "annotate") {
    return (workload || /^(?:po|pods?|svc|services?|cm|configmaps?)$/.test(kind)) &&
      args.pos.length === end + 1 && /^(?:app\.kubernetes\.io\/)?[\w.-]+=[\w.-]+$/.test(args.pos[end]) &&
      args.only(...routineFlags, "-o", "--output", "--overwrite");
  }
  if (!workload) return false;
  if (setImage) {
    if (args.pos.length !== end + 1 || !args.only(...routineFlags, "-o", "--output", "--field-manager")) return false;
    const assignment = args.pos[end];
    const eq = assignment.indexOf("=");
    return eq > 0 && resourceName.test(assignment.slice(0, eq)) && literalImage.test(assignment.slice(eq + 1));
  }
  if (args.pos.length !== end) return false;
  if (verb === "patch") return routinePatch(args);
  if (verb === "rollout") {
    return /^(?:restart|pause|resume)$/.test(action) && args.only(...routineFlags, "-o", "--output", "--field-manager");
  }
  const replicas = args.last("--replicas") ?? "";
  const current = args.last("--current-replicas");
  return /^[1-9]\d*$/.test(replicas) && (current === undefined || (/^\d+$/.test(current) && Number(replicas) >= Number(current))) &&
    args.only(...routineFlags, "-o", "--output", "--replicas", "--current-replicas", "--resource-version");
}

function kubectl(cmd: Command, args: ParsedArgs): Intent | undefined {
  const [verb, action] = args.pos;
  if (!verb || /^(?:get|describe|logs|top|explain|api-resources|api-versions|version|cluster-info|diff|events|wait|port-forward|kustomize|completion|options|help)$/.test(verb)) return;
  if (args.has("--raw")) return rawMutation(args);
  if (verb === "config") {
    if (!action || /^(?:get-contexts|get-clusters|get-users|current-context|view)$/.test(action)) return;
    if (!/^(?:use-context|set|unset|set-context|set-cluster|set-credentials|delete-context|delete-cluster|delete-user|rename-context)$/.test(action)) return unknown;
    const targets = args.pos.slice(2).concat(args.tail);
    if (action === "set" && targets[0] === "current-context") targets.shift();
    return { risk: "switch", targets, reason: "changes Kubernetes configuration" };
  }
  if (verb === "plugin" && action === "list") return;
  if (verb === "auth") {
    if (action === "can-i" || action === "whoami") return;
    if (action !== "reconcile") return unknown;
    if (dryRun(args)) return;
    return { risk: "destructive", reason: "reconciles Kubernetes permissions" };
  }
  if (verb === "rollout") {
    if (action === "history" || action === "status") return;
    if (!/^(?:restart|pause|resume|undo)$/.test(action)) return unknown;
  } else if (verb === "set") {
    if (!/^(?:env|image|resources|selector|serviceaccount|subject)$/.test(action)) return unknown;
    if (action === "env" && affirmative(args, "--list")) return;
  } else if (verb === "certificate") {
    if (action !== "approve" && action !== "deny") return unknown;
  } else if (verb === "apply" && action === "view-last-applied") return;
  else if (!/^(?:apply|create|delete|patch|replace|edit|scale|autoscale|label|annotate|taint|drain|cordon|uncordon|expose|run|exec|cp|debug|attach)$/.test(verb)) return unknown;

  if ((verb === "label" || verb === "annotate") && affirmative(args, "--list")) return;
  if (dryRun(args) && !/^(?:exec|cp|debug|attach|edit)$/.test(verb)) return;
  if (verb === "drain" || verb === "taint") return { risk: "destructive", reason: "evicts workloads or changes node taints" };
  if (verb === "apply" && (enabled(args, "--prune") || enabled(args, "--force"))) {
    return { risk: "destructive", reason: "prunes or forcibly recreates Kubernetes resources" };
  }
  if (/^(?:delete|replace|rollout|label|annotate|scale|set|patch|edit|cordon|uncordon)$/.test(verb) && selected(args)) {
    return { risk: "destructive", reason: "changes a selection of Kubernetes resources" };
  }
  if (verb === "delete" || verb === "replace") return replacement(cmd, args);
  if (verb === "rollout" || verb === "scale") {
    // Here `--` precedes literal resource operands, unlike the remote payload of exec/run.
    const resources = args.pos.slice(verb === "rollout" ? 2 : 1).concat(args.tail);
    const first = resources[0] ?? "";
    const kind = first.split(/[./]/, 1)[0];
    const single = first.includes("/") ? 1 : 2;
    if (first.includes(",") || resources.length > single || (verb === "rollout" && resources.length < single)) {
      return { risk: "destructive", reason: "changes multiple Kubernetes resources" };
    }
    if (kind.includes("$")) return unknown;
  }
  return routineKubectl(args) ? routine : change;
}

function release(args: ParsedArgs, helmfile: boolean): Intent | undefined {
  const [verb, action] = args.pos;
  if (!verb || /^(?:help|version|completion|list|status|template|lint|diff)$/.test(verb)) return;
  if (helmfile) {
    if (/^(?:build|deps|repos|fetch|write-values|show-dag|print-env|cache|init)$/.test(verb)) return;
    if (!/^(?:apply|sync|test|destroy|delete)$/.test(verb)) return unknown;
  } else {
    if (/^(?:ls|history|inspect|show|search|dependency|dep|package|pull|env|create|verify)$/.test(verb)) return;
    if (verb === "get" && /^(?:all|hooks|manifest|metadata|notes|values)$/.test(action)) return;
    if (verb === "repo" && /^(?:list|ls|add|update|remove|rm|index)$/.test(action)) return;
    if (verb === "plugin" && (action === "list" || action === "ls")) return;
    if (!/^(?:install|upgrade|rollback|test|uninstall|delete|del)$/.test(verb)) return unknown;
    if (dryRun(args)) return;
  }
  if (/^(?:destroy|delete|del|uninstall)$/.test(verb)) return { risk: "destructive", reason: "removes Helm releases" };
  return change;
}

function flux(args: ParsedArgs): Intent | undefined {
  const [verb] = args.pos;
  if (!verb || /^(?:get|logs|events|stats|trace|tree|version|check|diff|export|completion|help|build)$/.test(verb)) return;
  if (!/^(?:reconcile|suspend|resume|create|delete|install|uninstall|bootstrap)$/.test(verb)) return unknown;
  if ((verb === "create" || verb === "install") && affirmative(args, "--export")) return;
  if (verb === "uninstall" || verb === "delete" || selected(args)) return { risk: "destructive", reason: "removes Flux resources or changes a selection" };
  if (!args.tail.length && args.only(...routineFlags)) {
    if (verb === "suspend" && args.pos.length === 3 && /^(?:helmrelease|kustomization)$/.test(args.pos[1]) && resourceName.test(args.pos[2])) return routine;
    if (/^(?:suspend|resume|reconcile)$/.test(verb) && args.pos.length === 4 && args.pos[1] === "source" &&
        /^(?:git|helm|oci|bucket)$/.test(args.pos[2]) && resourceName.test(args.pos[3])) return routine;
  }
  return change;
}

const argoWrites: Record<string, RegExp> = {
  app: /^(?:sync|create|delete|delete-resource|set|unset|patch|patch-resource|rollback|terminate-op|edit)$/,
  appset: /^(?:create|delete)$/,
  cluster: /^(?:add|rm|set|rotate-auth)$/,
  repo: /^(?:add|rm)$/,
  repocreds: /^(?:add|rm)$/,
  proj: /^(?:create|delete|set|(?:add|remove)-[a-z-]+)$/,
  account: /^(?:delete-token|generate-token|update-password)$/,
  cert: /^(?:add-ssh|add-tls|rm)$/,
  gpg: /^(?:add|rm)$/,
};

function argocd(cmd: Command, args: ParsedArgs): Intent | undefined {
  const [group, verb, action] = args.pos;
  if (!group || /^(?:help|version|completion)$/.test(group)) return;
  if (group === "context" || group === "login" || group === "logout") {
    if (group === "context" && !verb && !args.has("--delete")) return;
    return { risk: "switch", targets: args.pos.slice(1).concat(args.values("--server", "--argocd-context")), reason: "changes the Argo CD session" };
  }
  if (!Object.hasOwn(argoWrites, group)) return unknown;
  if (/^(?:list|ls|get)$/.test(verb)) return;
  if (group === "app" && (/^(?:diff|history|wait|manifests|resources|logs|get-resource)$/.test(verb) || (verb === "actions" && action === "list"))) return;
  if (group === "account" && /^(?:get-user-info|can-i)$/.test(verb)) return;
  if (group === "appset" && verb === "generate") return;
  if (group === "app" && verb === "sync" && dryRun(args)) return;
  if (!argoWrites[group].test(verb) && !(group === "app" && verb === "actions" && action === "run")) return unknown;
  const remove = /^(?:delete|rm|delete-resource|delete-token)$/.test(verb);

  const targets = args.values("--argocd-context", "--kube-context", "--dest-name");
  const servers = args.values("--server");
  const server = setting(cmd, "ARGOCD_SERVER");
  if (!servers.length && server) servers.push(server);
  for (const url of servers.concat(args.values("--dest-server"))) targets.push(endpoint(url));
  const many = group === "app" && (verb === "sync" || verb === "delete");
  const names = args.pos.slice(verb === "actions" ? 3 : 2).concat(args.tail);
  if (!many && names.length > 1) names.length = 1;
  // App/project names can expose production behind a generic server, but cannot authorize a write.
  for (const name of names.concat(args.values("--name", "--project", "--selector", "-l"))) {
    const kind = environment(name);
    if (kind === "prod" || kind === "control" || name.includes("$")) targets.push(name);
  }
  if (remove || selected(args) || enabled(args, "--prune") || (many && (names.length > 1 || args.has("--project")))) {
    return { risk: "destructive", targets, reason: "removes Argo CD resources or changes multiple applications" };
  }
  return { risk: "change", targets };
}

export function cluster(cmd: Command): Intent | undefined {
  let args: ParsedArgs;
  let intent: Intent | undefined;
  switch (cmd.tool) {
    case "ks": return { risk: "switch", targets: cmd.args, reason: "selects a Kubernetes context interactively" };
    case "kn": return { risk: "switch", implicit: currentContext(cmd), reason: "changes the current Kubernetes namespace" };
    case "knettool": return { risk: "ask", rule: "debug-pod", reason: "starts a debug pod on the active cluster" };
    case "k":
    case "kubectl":
      args = parseArgs(cmd.args, kubectlFlags);
      intent = kubectl(cmd, args);
      break;
    case "helm":
    case "helmfile":
      args = parseArgs(cmd.args, cmd.tool === "helm" ? helmFlags : helmfileFlags);
      intent = release(args, cmd.tool === "helmfile");
      break;
    case "flux":
      args = parseArgs(cmd.args, fluxFlags);
      intent = flux(args);
      break;
    case "argocd":
      args = parseArgs(cmd.args, argoFlags);
      cmd.targetHint = args.last("--argocd-context", "--kube-context", "--dest-name");
      return affirmative(args, "--help", "-h") ? undefined : argocd(cmd, args);
    default: return;
  }
  cmd.targetHint = args.last("--context", "--kube-context", "--cluster");
  if (!intent || affirmative(args, "--help", "-h")) return;
  return intent.risk === "ask" ? intent : withCluster(cmd, args, intent);
}
