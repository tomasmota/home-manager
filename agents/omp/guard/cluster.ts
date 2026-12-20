import { delimiter, resolve } from "node:path";
import { environment, parseArgs, type Command, type Intent, type ParsedArgs } from "./policy.ts";
const unknown: Intent = { risk: "ask", reason: "unrecognized cluster operation" };
const change: Intent = { risk: "change" };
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

const sensitive = /^(?:ns|namespaces?|no|nodes?|pv|persistentvolumes?|pvc|persistentvolumeclaims?|sc|storageclass(?:es)?|volumeattachments?|volumesnapshot(?:s|contents?|class(?:es)?)?|crds?|customresourcedefinitions?|secrets?|sa|serviceaccounts?|(?:cluster)?role(?:binding)?s?)$/i;

function kubectl(args: ParsedArgs): Intent | undefined {
  const [verb, action] = args.pos;
  if (!verb || /^(?:get|describe|logs|top|explain|api-resources|api-versions|version|cluster-info|diff|events|wait|port-forward|kustomize|completion|options|help)$/.test(verb)) return;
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
  if ((verb === "apply" && enabled(args, "--prune")) || (verb === "replace" && enabled(args, "--force"))) {
    return { risk: "destructive", reason: "prunes or forcibly recreates Kubernetes resources" };
  }
  if (/^(?:delete|rollout|label|annotate|scale|set|patch|edit|cordon|uncordon)$/.test(verb) && selected(args)) {
    return { risk: "destructive", reason: "changes a selection of Kubernetes resources" };
  }
  if (verb === "delete" || verb === "rollout" || verb === "scale") {
    // Here `--` precedes literal resource operands, unlike the remote payload of exec/run.
    const resources = args.pos.slice(verb === "rollout" ? 2 : 1).concat(args.tail);
    const first = resources[0] ?? "";
    const kind = first.split(/[./]/, 1)[0];
    if (verb === "delete" && (sensitive.test(kind) || args.has("-f", "--filename", "-k", "--kustomize", "--raw"))) {
      return { risk: "destructive", reason: "deletes sensitive resources or an opaque resource set" };
    }
    const single = first.includes("/") ? 1 : 2;
    if (first.includes(",") || resources.length > single || (verb === "rollout" && resources.length < single)) {
      return { risk: "destructive", reason: "changes multiple Kubernetes resources" };
    }
    if (kind.includes("$")) return unknown;
  }
  return change;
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
    case "knettool": return { risk: "ask", reason: "starts a debug pod on the active cluster" };
    case "k":
    case "kubectl":
      args = parseArgs(cmd.args, kubectlFlags);
      intent = kubectl(args);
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
      return affirmative(args, "--help", "-h") ? undefined : argocd(cmd, args);
    default: return;
  }
  if (!intent || affirmative(args, "--help", "-h")) return;
  return intent.risk === "ask" ? intent : withCluster(cmd, args, intent);
}
