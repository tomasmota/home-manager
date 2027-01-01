import { resolve } from "node:path";
import { environment, parseArgs, type Command, type Intent, type ParsedArgs } from "./policy.ts";

const GCLOUD_VALUES =
  "--access-token-file --account --billing-project --configuration --flags-file --flatten --format --impersonate-service-account --project --trace-token --verbosity " +
  "--filter --sort-by --limit --page-size --zone --region --location --organization --folder --billing-account --parent --scope --resource --policy " +
  "--iam-account --instance --cluster --database --key --keyring --member --role --condition --labels --display-name --message --description --delete-disks --keep-disks " +
  "--additional-headers --canned-acl --predefined-acl -a --content-md5 --manifest-path -L --storage-class -s --exclude -x --gzip-in-flight -j --gzip-local -z " +
  "--decryption-keys --encryption-key --cache-control --content-disposition --content-encoding --content-language --content-type --custom-time " +
  "--custom-contexts --custom-contexts-file --remove-custom-contexts --update-custom-contexts --custom-metadata --remove-custom-metadata --update-custom-metadata " +
  "--if-generation-match --if-metageneration-match --retain-until --retention-mode";

const locations = ["--location", "--region", "--zone", "-z"];
const iamCheckValues = ["--permission", "--principal-email", "--destination-ip", "--destination-port",
  "--request-time", "--resource-name", "--resource-service", "--resource-type"];
const roleValues = ["--title", "--permissions", "--stage"];
const gkeValues = ["--cluster-version", "--node-pool", "--num-nodes", "--min-nodes", "--max-nodes",
  "--total-min-nodes", "--total-max-nodes", "--max-surge-upgrade", "--max-unavailable-upgrade", "--machine-type",
  "--node-locations", "--release-channel", "--maintenance-window", "--update-labels", "--remove-labels",
  "--node-labels", "--node-taints", "--logging", "--monitoring"];

const napConfig = "--autoprovisioning-config-file";
const gkeArguments = [...gkeValues, napConfig];

// A command-specific option can consume a word only on its own command path.
function gcloudOptions(args: string[]): ParsedArgs {
  const opts = parseArgs(args, GCLOUD_VALUES);
  const index = /^(alpha|beta|preview)$/.test(opts.pos[0]) ? 1 : 0;
  const service = opts.pos[index];
  const resource = opts.pos[index + 1];
  const troubleshoot = service === "policy-intelligence" && resource === "troubleshoot-policy" && opts.pos[index + 2] === "iam";
  const extra = service === "container" && (resource === "clusters" || resource === "node-pools") ? gkeArguments :
    service === "certificate-manager" && resource === "maps" && opts.pos[index + 2] === "entries" ? ["--map"] :
    service === "iam" && resource === "roles" && opts.pos[index + 2] === "create" ? roleValues :
    troubleshoot || (service === "policy-troubleshoot" && resource === "iam") ? iamCheckValues : undefined;
  const parsed = extra && args.some(arg => extra.includes(arg)) ? parseArgs(args, `${GCLOUD_VALUES} ${extra.join(" ")}`) : opts;
  // Both CLI spellings use the same permission-check arguments.
  if (troubleshoot) parsed.pos.splice(index, 2, "policy-troubleshoot");
  return parsed;
}

// gsutil global flags have different meanings after the command, e.g. -d (debug vs. prune).
function gsutilOptions(args: string[]): ParsedArgs {
  let i = 0;
  while (args[i]?.startsWith("-") && args[i] !== "--" && args[i] !== "--help" && args[i] !== "-v") {
    i += /^-[ohui]$/.test(args[i]) ? 2 : 1;
  }
  const verb = args[i];
  const rest = i ? args.slice(i) : args;
  if (verb === "mb") return parseArgs(rest, "-p -l -c -b");
  // -a takes an ACL for cp/mv, but is a switch for rm (all versions) and rsync.
  if (verb !== "rsync") return parseArgs(rest, verb === "cp" || verb === "mv" ? "-h -a -L -z -j" : "-h");
  // Split short bundles only up to the first value flag: -rdx PATTERN, -rxPATTERN.
  const expanded: string[] = [];
  for (let j = 0; j < rest.length; j++) {
    const arg = rest[j];
    if (arg === "--") {
      expanded.push(...rest.slice(j));
      break;
    }
    if (!/^-[a-zA-Z]/.test(arg)) {
      expanded.push(arg);
      continue;
    }
    for (let k = 1; k < arg.length; k++) {
      if (arg[k] === "x" || arg[k] === "j") {
        expanded.push(`-${arg.slice(k)}`);
        if (k === arg.length - 1 && j + 1 < rest.length) expanded.push(rest[++j]);
        break;
      }
      expanded.push(`-${arg[k]}`);
    }
  }
  return parseArgs(expanded, "-x -j");
}

// Only skip known command groups. Never search through operands for something that looks like a verb.
const PERSISTENT = new Set(`backend-services backups buckets clusters databases datasets disks environments functions
  images instance-groups instance-templates instances keys keyrings logs managed-zones networks node-groups node-pools
  node-templates objects pools queues repositories routers secrets service-accounts services snapshots subscriptions
  subnets tables target-pools topics volumes vpn-gateways vpn-tunnels workload-identity-pools`.split(/\s+/));
const GROUPS = new Set([...PERSISTENT, ...`accounts addresses alerts application-default artifacts autoscaling-policies
  attached aws azure bindings budgets builds certificates channels configurations connectors container crypto-keys
  dashboards deployments dns dry-run entries findings firewall-rules fleet folders gateways iam identity jobs levels locations
  managed managed-folders memberships metrics models muteconfigs notifications operations org-policies perimeters policies
  projects providers record-sets regions revisions roles routes sinks ssl-certificates tags triggers unmanaged versions
  views zones`.split(/\s+/)]);
const GSUTIL_GROUPS = new Set("acl cors defacl defstorageclass iam kms label lifecycle logging notification pap retention ubla versioning web".split(" "));
const READS = new Set(`list ls describe read tail show get get-value config-helper get-iam-policy test-iam-permissions
  get-ancestors get-ancestors-iam-policy get-serial-port-output get-health get-status list-usable list-effective-tags
  list-instances list-custom-constraints describe-custom-constraint
  search-all-resources search-all-iam-policies analyze-iam-policy print-access-token print-identity-token access
  cat stat du hash help version`.split(/\s+/));
const CHANGES = new Set(`create delete update set unset patch deploy resize enable disable reset start stop restart suspend resume
  undelete move attach detach import rollback ssh scp restore unlink link revoke failover promote migrate replace replace-all
  commit abandon deprecate recreate cancel abort drain evict export set-mute bulk-mute set-state enable-enforce disable-enforce set-policy allow deny
  set-iam-policy add-iam-policy-binding remove-iam-policy-binding add-labels remove-labels add-metadata remove-metadata
  add-tags remove-tags update-traffic publish pull ack seek submit execute invoke call run apply add remove bind unbind
  get-credentials destroy purge flush truncate bulk-delete delete-instances set-custom-constraint delete-custom-constraint
  rm rb mb cp mv rsync ch rewrite compose setmeta lock release`.split(/\s+/));

const routineFlags = ["--project", "--configuration", "--format", "--verbosity", "--quiet", "-q", "--async"];

// parseArgs intentionally accepts repeated options and treats a trailing flag
// without its value as "true". Neither is safe for an exact command match.
function directFlags(cmd: Command, opts: ParsedArgs, values: string[], switches: string[], ...validated: string[]): boolean {
  if (!opts.only(...values, ...switches, ...validated) || values.includes(cmd.args.at(-1)!) ||
      opts.values(...values).some(value => !value || /^[-@]/.test(value)) ||
      opts.values(...locations).length > 1 || opts.values("-q", "--quiet").length > 1) return false;
  const seen = new Set<string>();
  for (const arg of cmd.args) {
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === "--" || seen.has(name)) return false;
    if (eq !== -1 && switches.includes(name) && !/^--(?:no-)?user-output-enabled=(?:true|false)$/.test(arg)) return false;
    seen.add(name);
  }
  return true;
}

const readValues = ["--project", "--configuration", "--format", "--verbosity", "--account", "--access-token-file",
  "--billing-project", "--impersonate-service-account", "--flatten", "--trace-token"];
const readSwitches = ["--quiet", "-q", "--log-http", "--user-output-enabled", "--no-user-output-enabled"];

// A read-shaped path is evidence for review, never permission by itself.
// Unknown groups can hide a mutation followed by a resource named "list".
function lookupCandidate(opts: ParsedArgs, unknownPath?: number): boolean {
  if (opts.tail.length) return false;
  // cloudRead already identified the lookup; only its arguments were unfamiliar.
  let lookup = unknownPath === undefined;
  for (let i = unknownPath ?? 1; i < opts.pos.length; i++) {
    const word = opts.pos[i];
    if (CHANGES.has(word) || word === "upgrade" || word.startsWith("@")) return false;
    if (READS.has(word) || /^(?:get|list|describe|search|show|read|lookup|inspect)(?:-|$)/.test(word)) lookup = true;
  }
  return lookup;
}

function cloudRead(cmd: Command, opts: ParsedArgs): Intent | undefined {
  const [, resource, arg, operation] = opts.pos;
  const iam = resource === "iam";
  const config = resource === "get-server-config";
  const values = iam ? iamCheckValues : config ? [...locations, "--filter", "--limit", "--sort-by"] :
    resource === "node-pools" ? [...locations, "--cluster"] : locations;
  const operand = iam ? arg : operation;
  if (opts.pos.length === (iam ? 3 : config ? 2 : 4) && (config || (operand && !/^[-@]/.test(operand))) &&
      (!iam || (opts.has("--permission") && opts.has("--principal-email"))) &&
      directFlags(cmd, opts, [...readValues, ...values], readSwitches)) return;
  return { risk: "ask", rule: "ambiguous-lookup", reason: "ambiguous cloud lookup", lookupCandidate: lookupCandidate(opts) };
}

const gkeName = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;
function playgroundProject(project?: string): project is string {
  return !!project && gkeName.test(project) && environment(project) === "safe" && /(?:^|-)playground\d*(?:-|$)/.test(project);
}

const gkeTargetValues = ["--project", ...locations, "--format", "--verbosity"];
const gkeSwitches = ["--quiet", "-q", "--async"];

function gkeLocation(opts: ParsedArgs): string | undefined {
  const value = opts.last(...locations);
  if (!value || !/^[a-z]+-[a-z]+\d+(?:-[a-z])?$/.test(value)) return;
  const zonal = /-[a-z]$/.test(value);
  if (zonal ? opts.has("--region") : opts.has("--zone", "-z")) return;
  return value;
}

function gkeOverride(cmd: Command): boolean {
  return !!cmd.clearEnv || Object.keys(cmd.env).some(key => /^(?:CLOUDSDK_|HOME$|GOOGLE_CLOUD_PROJECT$|GCLOUD_PROJECT$)/.test(key)) ||
    (!!cmd.runtime.env.CLOUDSDK_API_ENDPOINT_OVERRIDES_CONTAINER && !cmd.unsetVars?.includes("CLOUDSDK_API_ENDPOINT_OVERRIDES_CONTAINER"));
}

function protectedName(name: string): boolean {
  const kind = environment(name);
  return kind === "prod" || kind === "control";
}

function markAi(cmd: Command, intent: Intent, project: string | undefined, location: string | undefined, cluster: string) {
  if (cluster === "ai" && project && location && intent.targets?.length === 1 && intent.targets[0] === project && !protectedName(project) &&
      cmd.runtime.aiCluster() === `gke_${project}_${location}_ai`) intent.aiCluster = true;
}

function clusterUpgrade(cmd: Command, opts: ParsedArgs): Intent {
  const project = opts.last("--project");
  const cluster = opts.pos[3];
  const location = gkeLocation(opts);
  const version = opts.last("--cluster-version");
  const pool = opts.last("--node-pool");
  const format = opts.last("--format");
  if (opts.pos.length !== 4 || !gkeName.test(cluster) || !project || !gkeName.test(project) || !location ||
      !version || !/^\d+\.\d+\.\d+-gke\.\d+$/.test(version) ||
      opts.has("--master") === (pool !== undefined) || (pool !== undefined && !gkeName.test(pool)) ||
      (protectedName(cluster) && environment(cluster) !== environment(project)) ||
      (pool && protectedName(pool) && environment(pool) !== environment(project)) ||
      (format !== undefined && !/^(?:json|yaml|value|table|csv)(?:\([\w., ]+\))?$/.test(format)) ||
      (opts.has("--verbosity") && !/^(?:none|error|warning|info|debug|critical)$/.test(opts.last("--verbosity")!)) ||
      gkeOverride(cmd) || !directFlags(cmd, opts, [...gkeTargetValues, "--cluster-version", "--node-pool"], [...gkeSwitches, "--master"])) {
    return { risk: "ask", rule: "upgrade-shape", reason: "ambiguous or unsupported GKE upgrade" };
  }
  const upgrade: NonNullable<Intent["upgrade"]> = { project, location, cluster, version };
  if (pool) upgrade.pool = pool;
  const intent: Intent = { risk: "change", targets: [project], upgrade };
  markAi(cmd, intent, project, location, cluster);
  return intent;
}

const gkeChangeValues = [...gkeTargetValues, ...gkeValues, "--configuration", "--cluster", "--labels"];
const gkeChangeSwitches = [...gkeSwitches, "--enable-autoscaling", "--no-enable-autoscaling", "--enable-autorepair",
  "--no-enable-autorepair", "--enable-autoupgrade", "--no-enable-autoupgrade", "--enable-managed-prometheus",
  "--enable-network-policy", "--enable-shielded-nodes", "--enable-cost-allocation", "--enable-ip-alias",
  "--enable-surge-upgrade", "--internal-ip", "--dns-endpoint"];

function isolatedCredentials(cmd: Command, opts: ParsedArgs, project?: string): boolean {
  const file = cmd.env.KUBECONFIG;
  if (!cmd.freshKubeconfig || !file || !playgroundProject(project) || !gkeLocation(opts)) return false;
  // gcloud writes the first file in a path list, not the path tested by Bash.
  if (file.includes(":") || file.split("/").includes("..") || /(?:^|\/)\.kube\/config$/.test(file) ||
      !/\/[\w.-]+$/.test(file) || cmd.runtime.env.KUBECONFIG?.split(":").includes(file)) return false;
  if (opts.has("--billing-project") && opts.last("--billing-project") !== project) return false;
  return directFlags(cmd, opts, [...gkeTargetValues, "--billing-project"], ["--quiet", "-q", "--dns-endpoint", "--internal-ip"]);
}

// A default project alone cannot discount a protected cluster name, a second
// project, or a resource URI. Keep visible denials even when the shape is unclear.
function narrowGke(cmd: Command, opts: ParsedArgs, intent: Intent, verb: string, operands: string[]) {
  const pools = opts.pos[1] === "node-pools";
  const cluster = pools ? opts.last("--cluster") : operands[0];
  const project = opts.last("--project");
  const location = gkeLocation(opts);
  // Only the inline permission check is understood. A general NAP config can
  // also select identities, networks and resource limits outside this request.
  const permissionCheck = !pools && verb === "update" && opts.last(napConfig) === "-" &&
    /^\s*\{\s*"autoprovisioningRestrictionConfig"\s*:\s*\{\s*"serviceAccountPermissionCheck"\s*:\s*"ENABLED"\s*\}\s*\}\s*$/.test(cmd.stdin ?? "");
  const names = opts.values("--cluster", "--project", "--node-pool");
  names.push(...operands);
  for (const name of names) {
    if (protectedName(name) && !intent.targets?.includes(name)) (intent.targets ??= []).push(name);
  }
  const credentials = !pools && verb === "get-credentials" && isolatedCredentials(cmd, opts, project);
  if (opts.pos[2] !== verb || operands.length !== 1 || !gkeName.test(operands[0]) || !cluster || !gkeName.test(cluster) ||
      opts.has(pools ? "--node-pool" : "--cluster") || (opts.has(...locations) && !location) ||
      (verb !== "create" && opts.has("--cluster-version")) ||
      (project !== undefined && (!gkeName.test(project) || opts.has("--configuration"))) ||
      (opts.has("--node-pool") && !gkeName.test(opts.last("--node-pool")!)) ||
      gkeOverride(cmd) || (!credentials && !directFlags(cmd, opts, gkeChangeValues, gkeChangeSwitches, ...permissionCheck ? [napConfig] : []))) {
    (intent.targets ??= []).push("");
  } else if (credentials && intent.targets?.length === 1 && intent.targets[0] === project) {
    intent.risk = "change";
    intent.reason = "writes a new, isolated Kubernetes configuration";
  } else if (/^(?:update|resize|add-labels|remove-labels|delete)$/.test(verb) || (pools && verb === "create")) {
    markAi(cmd, intent, project, location, cluster);
  }
}

// Require an exact service/resource/action and constrain options as well as the
// verb: even an instance create can run scripts or attach an existing disk.
function routineCloud(opts: ParsedArgs): boolean {
  const [service, resource, verb, name] = opts.pos;
  if (opts.pos.length !== 4 || opts.tail.length || !/^[a-z0-9][a-z0-9._-]*$/i.test(name)) return false;
  if (service === "compute" && resource === "instances") {
    if (verb === "create") return opts.only(...routineFlags, "--zone", "--machine-type", "--labels");
    if (verb === "add-labels") return opts.has("--labels") && opts.only(...routineFlags, "--zone", "--labels");
    return /^(?:start|restart|resume)$/.test(verb) && opts.only(...routineFlags, "--zone");
  }
  if (service === "sql" && resource === "instances" && verb === "restart") return opts.only(...routineFlags);
  if (service === "pubsub" && resource === "topics" && verb === "create") return opts.only(...routineFlags, "--labels");
  if (service === "run" && resource === "services" && verb === "update") {
    return /^[1-9]\d*$/.test(opts.last("--min-instances") ?? "") && opts.only(...routineFlags, "--region", "--min-instances");
  }
  return false;
}

// Recognize reads only. Adding these collections to GROUPS would also enable
// the generic mutation rules for operations we don't yet classify.
const regionalCompute = /^(?:forwarding-rules|ssl-policies|target-https?-proxies|url-maps)$/;
const globalSwitches = [...readSwitches, "--global"];
const listValues = [...readValues, "--filter", "--sort-by", "--limit", "--page-size"];

// Playground inventory needn't wait for a reviewer each time gcloud adds a
// collection. Accept only literal paths, ordinary read flags and the exact
// list/describe arity. A mutation followed by a resource named "list" isn't one.
function playgroundInventory(cmd: Command, opts: ParsedArgs, index: number): boolean {
  if (!playgroundProject(opts.last("--project")) || opts.has("--configuration")) return false;
  const words = opts.pos;
  const list = /^list(?:-[a-z0-9-]+)?$/.test(words.at(-1)!);
  const end = words.length - (list ? 1 : 2);
  if (end < index || (!list && (words[end] !== "describe" || !/^[\w.-]+$/.test(words[end + 1])))) return false;
  for (let i = 0; i < end; i++) {
    if (!/^[a-z][a-z0-9-]*$/.test(words[i]) || CHANGES.has(words[i].split("-", 1)[0])) return false;
  }
  return directFlags(cmd, opts, [...(list ? listValues : readValues), ...locations], globalSwitches);
}

function resourceLookup(cmd: Command, opts: ParsedArgs): boolean {
  const [service, resource, sub] = opts.pos;
  if (service !== "compute" && service !== "certificate-manager") return false;
  const entries = resource === "maps" && sub === "entries";
  const endpoints = resource === "network-endpoint-groups";
  const index = entries ? 3 : 2;
  const verb = opts.pos[index];
  if (verb === "list") {
    if (opts.pos.length !== index + 1) return false;
  } else if ((verb !== "describe" && !(endpoints && verb === "list-network-endpoints")) ||
      opts.pos.length !== index + 2 || !/^\w[\w.-]*$/.test(opts.pos[index + 1])) return false;

  const targets = opts.values("--project", "--configuration");
  if (targets.length !== 1 || !/^\w[\w.-]*$/.test(targets[0])) return false;
  const values = verb === "describe" ? readValues : listValues;
  if (service === "certificate-manager") {
    if (entries) return opts.has("--map") && directFlags(cmd, opts, [...values, "--location", "--map"], readSwitches);
    return (resource === "maps" || resource === "dns-authorizations") && directFlags(cmd, opts, [...values, "--location"], readSwitches);
  }
  if (resource === "reservations" || resource === "accelerator-types") return directFlags(cmd, opts, [...values, "--zone"], readSwitches);
  if (!endpoints && !regionalCompute.test(resource)) return false;
  if (opts.has("--global") && opts.has("--region", "--zone")) return false;
  return directFlags(cmd, opts, endpoints ? [...values, "--region", "--zone"] : [...values, "--region"], globalSwitches);
}

function configuredProject(cmd: Command, name?: string): string | undefined {
  const dir = cmd.env.CLOUDSDK_CONFIG;
  if (name === "" || name?.includes("$") || dir?.includes("$") || dir?.split("/").includes("..")) return;
  if (!dir && (cmd.clearEnv || cmd.env.HOME !== undefined || cmd.unsetVars?.includes("CLOUDSDK_CONFIG"))) return;
  return cmd.runtime.gcloudProject(name, dir && !dir.startsWith("~") ? resolve(cmd.cwd, dir) : dir);
}

// Flags override properties; environment properties override the configuration file.
// A configuration's name is not evidence about the project it selects.
export function cloudProject(cmd: Command, project?: string, configuration?: string): Pick<Intent, "targets" | "implicit"> {
  const explicit = project ?? cmd.env.CLOUDSDK_CORE_PROJECT;
  if (explicit !== undefined) return { targets: [explicit] };
  const inherited = cmd.runtime.env.CLOUDSDK_CORE_PROJECT;
  if (inherited && !cmd.clearEnv && !cmd.unsetVars?.includes("CLOUDSDK_CORE_PROJECT")) return { implicit: inherited };
  const name = configuration ?? cmd.env.CLOUDSDK_ACTIVE_CONFIG_NAME;
  if (name !== undefined) return { targets: [configuredProject(cmd, name) ?? ""] };
  if (cmd.unsetVars?.some(key => (key === "CLOUDSDK_CORE_PROJECT" || key === "CLOUDSDK_ACTIVE_CONFIG_NAME") && cmd.runtime.env[key])) return {};
  return { implicit: configuredProject(cmd) };
}

function resourceProject(resource: string): string | undefined {
  const project = /(?:^|\/)projects\/([^/]+)/.exec(resource)?.[1];
  if (project && project !== "-") return project;
  return /@([^.@/]+)\.iam\.gserviceaccount\.com(?:\/|$)/.exec(resource)?.[1];
}

// A new account or custom role takes a local ID. An existing account is
// addressed by email and can belong to a different project than --project.
function quotedIamProject(cmd: Command, opts: ParsedArgs): string | undefined {
  const [service, group, verb, id] = opts.pos;
  const pattern = cmd.quotedArgs?.get(3);
  const project = opts.last("--project");
  if (!pattern || !project || !gkeName.test(project) || environment(project) !== "safe" || opts.pos.length !== 4 ||
      cmd.args[0] !== service || cmd.args[1] !== group || cmd.args[2] !== verb || cmd.args[3] !== id) return;
  const values = ["--project", "--format", "--verbosity"];
  if (verb === "create" && (group === "service-accounts" || group === "roles")) {
    values.push("--description", ...group === "roles" ? roleValues : ["--display-name"]);
  } else if (verb === "add-iam-policy-binding" && group === "service-accounts") {
    const owner = /^[a-z][a-z0-9-]*\*?@([a-z][a-z0-9-]*)\.iam\.gserviceaccount\.com$/.exec(pattern)?.[1];
    if (owner !== project || !opts.has("--member") || !opts.has("--role")) return;
    values.push("--member", "--role", "--condition");
  } else return;
  if (directFlags(cmd, opts, values, ["--quiet", "-q"])) return project;
}

function scope(cmd: Command, opts: ParsedArgs, service: string, verb: string, operands: string[]): Pick<Intent, "targets" | "implicit"> {
  const first = operands[0] ?? "";
  if (service === "projects") return { targets: [resourceProject(first) ?? first] };
  const account = opts.last("--iam-account");
  if (account !== undefined) return { targets: [resourceProject(account) ?? ""] };
  if (service === "iam" && cmd.quotedArgs) {
    const project = quotedIamProject(cmd, opts);
    if (project) return { targets: [project] };
  }
  if (service === "iam" && opts.pos[1] === "service-accounts" && opts.pos[2] === verb && verb !== "create") {
    return { targets: [resourceProject(first) ?? ""] };
  }
  const targets: string[] = [];
  let useDefault = !first;
  for (const resource of operands) {
    const project = resourceProject(resource);
    if (project) targets.push(project);
    else {
      useDefault = true;
      if (resource.includes("$") || resource.includes("@")) targets.push("");
    }
    if (verb !== "delete") break;
  }
  for (const value of opts.values("--parent", "--resource", "--scope", "--instance", "--cluster", "--database", "--key", "--keyring")) {
    const project = resourceProject(value);
    if (project) targets.push(project);
  }
  if (!useDefault) return { targets };
  const fallback = cloudProject(cmd, opts.last("--project"), opts.last("--configuration"));
  if (!targets.length) return fallback;
  targets.push(...(fallback.targets ?? [""]));
  return { targets, implicit: fallback.implicit };
}

function bucket(path: string): string | undefined {
  const match = /^(?:gs|s3):\/\/([^/]*)/i.exec(path);
  if (match) return match[1];
  if (path.includes("$") || (/^[a-z]+:\/\//i.test(path) && !path.startsWith("file://"))) return "";
  return undefined;
}

function storage(cmd: Command, opts: ParsedArgs, verb: string, operands: string[]): Intent | undefined {
  const gsutil = cmd.tool === "gsutil";
  const transfer = verb === "cp" || verb === "rsync" || verb === "mv" || verb === "compose";
  const destination = transfer ? bucket(operands.pop() ?? "$") : undefined;
  if (transfer && verb !== "mv" && destination === undefined) return;
  let prune = false;
  if (verb === "rsync") {
    if (gsutil) {
      if (opts.has("-n")) return;
      prune = opts.has("-d");
    } else {
      if (opts.last("--dry-run") === "true" && !opts.has("--no-dry-run")) return;
      const remove = opts.last("--delete-unmatched-destination-objects");
      prune = remove !== undefined && remove !== "false";
    }
  }

  const targets: string[] = [];
  if (!transfer || verb === "mv") {
    if ((verb === "rm" || verb === "mv") && opts.has("-I", "--read-paths-from-stdin")) {
      if (!cmd.stdin) targets.push("");
      else for (const line of cmd.stdin.split(/\r?\n/)) operands.push(line);
    }
    for (const path of operands) {
      const name = bucket(path);
      if (name !== undefined) targets.push(name);
    }
  }
  if (transfer) {
    // A move deletes the source, but only writes the destination.
    if (targets.length && (targets.some(protectedName) || destination === undefined || environment(destination) === "safe")) {
      return { risk: "destructive", targets, reason: "move removes source objects" };
    }
    if (destination === undefined) return;
    return prune
      ? { risk: "destructive", targets: [destination], reason: "sync removes unmatched destination objects" }
      : { risk: "change", targets: [destination] };
  }
  if (verb === "mb" || (verb === "create" && opts.pos[1] === "buckets" && opts.pos[2] === verb)) {
    const owner = cloudProject(cmd, opts.last("--project", "-p"), opts.last("--configuration"));
    targets.push(...(owner.targets ?? [""]));
    const intent: Intent = { risk: "change", targets, implicit: owner.implicit };
    if (operands.length === 1 && /^gs:\/\/[a-z0-9][a-z0-9._-]*\/?$/.test(operands[0]) &&
        (gsutil ? cmd.args[0] === "mb" && opts.only("-p", "-l", "-c") :
          verb === "create" && opts.only(...routineFlags, "--location", "--storage-class"))) intent.autoEligible = true;
    return intent;
  }
  return { risk: /^(rm|rb|delete|purge|destroy)$/.test(verb) ? "destructive" : "change", targets };
}

export function cloud(cmd: Command): Intent | undefined {
  const gsutil = cmd.tool === "gsutil";
  if (!gsutil && cmd.tool !== "gcloud") return;
  const opts = gsutil ? gsutilOptions(cmd.args) : gcloudOptions(cmd.args);
  cmd.targetHint = gsutil ? opts.last("-p") : opts.last("--project");
  const words = opts.pos;
  if (!gsutil && /^(alpha|beta|preview)$/.test(words[0])) words.shift();
  const [service, sub] = words;
  if (opts.has("--help") || (!gsutil && opts.has("-h")) || /^(help|version|info|topic)$/.test(service)) return;
  if (!service && opts.has("--version", "-v")) return;
  if (!gsutil && service === "container") {
    if (sub === "get-server-config" || (sub === "operations" && words[2] === "wait") ||
        ((sub === "clusters" || sub === "node-pools") && words[2] === "get-upgrade-info")) return cloudRead(cmd, opts);
    if (sub === "clusters" && words[2] === "upgrade") return clusterUpgrade(cmd, opts);
  }
  if (!gsutil && service === "policy-troubleshoot" && sub === "iam") return cloudRead(cmd, opts);
  if (!gsutil && service === "resource-manager" && sub === "liens" && words[2] === "list" &&
      words.length === 3 && directFlags(cmd, opts, listValues, readSwitches)) return;
  const groups = gsutil ? GSUTIL_GROUPS : GROUPS;
  let index = gsutil ? 0 : 1;
  while (groups.has(words[index])) index++;
  const verb = words[index];
  if (READS.has(verb)) return;
  const operands = words.slice(index + 1);
  if (opts.tail.length) operands.push(...opts.tail);

  if (service === "auth" && verb === "revoke") return { risk: "deny", rule: "credential-revocation", reason: "revokes Google Cloud credentials" };
  if (service === "projects" && verb === "delete") {
    cmd.targetHint = operands[0];
    return { risk: "deny", rule: "project-deletion", reason: "deletes a Google Cloud project" };
  }
  if (service === "config") {
    if (verb === "activate" && sub === "configurations") {
      return { risk: "switch", targets: [configuredProject(cmd, operands[0] ?? "") ?? ""], reason: "activates a Google Cloud configuration" };
    }
    if (verb === "set" && /^(core\/)?project$/.test(operands[0])) return { risk: "switch", targets: [operands[1] ?? ""] };
    return { risk: "ask", rule: "configuration", reason: "changes Google Cloud CLI configuration" };
  }
  if (!CHANGES.has(verb)) {
    if (!gsutil && resourceLookup(cmd, opts)) return;
    const lookup = lookupCandidate(opts, index);
    if (!gsutil && lookup && playgroundInventory(cmd, opts, index)) return;
    return { risk: "ask", rule: "unknown-operation", reason: "unrecognized cloud operation", lookupCandidate: lookup };
  }
  let intent: Intent | undefined;
  if (gsutil || service === "storage") {
    intent = storage(cmd, opts, verb, operands);
  } else {
    // A project-scoped reset has an explicit target. A policy file can name its own parent.
    const orgPolicy = service === "org-policies" || (service === "resource-manager" && sub === "org-policies");
    const scopedPolicy = opts.has("--project") && /^(reset|delete|enable-enforce|disable-enforce|allow|deny)$/.test(verb);
    if (/^(organizations|billing|access-context-manager)$/.test(service) ||
        (service === "resource-manager" && sub === "folders") || (orgPolicy && !scopedPolicy) ||
        opts.has("--organization", "--folder", "--billing-account") ||
        [operands[0], ...opts.values("--parent", "--scope", "--resource")].some(value => /^(?:(?:https?:)?\/\/[^/]+\/(?:v\d+\/)?)?(organizations|folders|billingAccounts)\//.test(value))) {
      return { risk: "deny", rule: "organization-policy", reason: "changes Google Cloud organization, folder, billing or perimeter policy" };
    }
    const resource = words[index - 1];
    const singleVm = service === "compute" && resource === "instances" && operands.length === 1 && !/[$*?,{}\[\]]/.test(operands[0]);
    const destructive = /^(destroy|purge|truncate|flush|bulk-delete|delete-instances)$/.test(verb) ||
      (verb === "delete" && (opts.has("--delete-disks", "--all") || operands.length > 1 ||
        (PERSISTENT.has(resource) && !singleVm) || sub === "instance-groups")) ||
      service === "deployment-manager" || service === "infra-manager";
    const target = scope(cmd, opts, service, verb, operands);
    if (verb === "get-credentials") {
      intent = { risk: "switch", ...target, reason: "updates the active Kubernetes context" };
    } else {
      intent = { risk: destructive ? "destructive" : "change", ...target };
      if (!destructive && routineCloud(opts)) intent.autoEligible = true;
      if (verb.includes("iam-policy")) intent.reason = "changes an IAM policy";
      if (service === "iam" && sub === "service-accounts" && words[2] === verb && verb !== "create" && target.targets?.[0] === "") {
        intent.rule = "account-owner";
        intent.reason = "cannot verify the service account's owning project from its address; --project alone is not enough";
      }
    }
    if (service === "container" && (sub === "clusters" || sub === "node-pools")) narrowGke(cmd, opts, intent, verb, operands);
  }
  // A flags file can supply additional targets. Preserve any visible production denial.
  if (opts.has("--flags-file")) {
    if (!intent) return { risk: "ask", rule: "flags-file", reason: "cloud transfer options are supplied by a file" };
    intent.targets?.push("");
  }
  return intent;
}
