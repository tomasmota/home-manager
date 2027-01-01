// Only fixed rule IDs may leave the guard. Reasons are for the interactive UI.
type Rule = "protected-target" | "switch-target" | "implicit-target" | "unknown-target" | "destructive-change" |
  "unknown-operation" | "ambiguous-lookup" | "upgrade-shape" | "credential-revocation" | "project-deletion" |
  "configuration" | "organization-policy" | "flags-file" | "account-owner" | "replacement" | "eviction" |
  "debug-pod" | "query-destination" | "api-mutation" | "nested-limit" | "eval-unresolved" | "eval-limit" |
  "shell-parse" | "shell-executable" | "shell-parser-unavailable" | "shell-limit" | "approval-required" | "forbidden";
export type Finding = { level: "ask" | "deny"; reason: string; rule: Rule };
export type Env = Record<string, string | undefined>;
export type RuntimeContext = {
  env?: Env;
  kubeContext?: (kubeconfig?: string) => string | undefined;
  aiCluster?: () => string | undefined;
  gcloudProject?: (configName?: string, gcloudDir?: string) => string | undefined;
};
export type Runtime = Required<RuntimeContext>;
export type Command = {
  tool: string;
  args: string[];
  cwd: string;
  env: Env;
  runtime: Runtime;
  unsetVars?: string[];
  clearEnv?: boolean;
  stdin?: string;
  // A subshell exported and checked a fresh destination before this call.
  freshKubeconfig?: boolean;
  // An explicit selector for reporting reads and unknown operations only.
  targetHint?: string;
  // Index in args -> enforced shell pattern for a single quoted scalar,
  // or "*" if the variable is quoted but its contents are unknown.
  quotedArgs?: Map<number, string>;
};
export type Upgrade = { project: string; location: string; cluster: string; version: string; pool?: string };
export type Intent = {
  risk: "change" | "destructive" | "switch" | "ask" | "deny";
  autoEligible?: boolean;
  lookupCandidate?: boolean;
  aiCluster?: boolean;
  upgrade?: Upgrade;
  podDelete?: boolean;
  targets?: string[];
  implicit?: string;
  reason?: string;
  rule?: Rule;
};

// Shared across the entire call. Neither kind of review can authorize a mix
// of unrecognized lookups and changes, even changes allowed on their own.
export type ReviewScope = { eligible?: "auto" | "prompt" | "read_only" | false; upgrade?: Upgrade };

export function restrictToLookup(scope: ReviewScope) {
  scope.eligible = scope.eligible === undefined || scope.eligible === "read_only" ? "read_only" : false;
}

const PROD = /(?:^|[^a-z0-9])(?:prod(?:uction)?|prd)\d*(?![a-z0-9])/i;
const CONTROL = /(?:^|[^a-z0-9])control\d*(?![a-z0-9])/i;
const SAFE = /(?:^|[_.-])(?:dev(?:elopment)?|playground|kind|minikube|k3d|docker-desktop)\d*(?=$|[_.-])/i;
const AMBIGUOUS = /(?:^|[_.-])(?:non|not|nondev|preprod|stage|staging|stg|qa|uat|test|testing|shared)\d*(?=$|[_.-])/i;

export type EnvKind = "prod" | "control" | "safe" | "other";

export function environment(target: string): EnvKind {
  if (PROD.test(target)) return "prod";
  if (CONTROL.test(target)) return "control";
  if (/[$*?{}\[\]]/.test(target)) return "other";

  // A checkout under ~/dev is not a dev deployment. Only trust the environment
  // directly under an environment root, or the final component of a plain path.
  let name = target;
  if (target.includes("/")) {
    const path = target.replace(/\/+$/, "");
    const scoped = /^(?:.*\/)?(?:live|envs?|environments?|stacks?)\/([^/]+)/i.exec(path);
    name = scoped?.[1] ?? path.slice(path.lastIndexOf("/") + 1);
  }
  return /^[a-z0-9_.-]+$/i.test(name) && SAFE.test(name) && !AMBIGUOUS.test(name) ? "safe" : "other";
}

export function strongest(a: Finding | undefined, b: Finding | undefined): Finding | undefined {
  return !a || (a.level === "ask" && b?.level === "deny") ? b : a;
}

export function decide(tool: string, intent: Intent | undefined, on: boolean): Finding | undefined {
  if (!intent) return;
  const { risk, targets, implicit, reason } = intent;
  if (risk === "deny" || risk === "ask") {
    const fallback = risk === "deny" ? "blocked infrastructure operation" : "infrastructure operation requires approval";
    return { level: risk, reason: `${tool}: ${reason ?? fallback}`, rule: intent.rule ?? (risk === "deny" ? "forbidden" : "approval-required") };
  }

  const active = implicit === undefined ? undefined : environment(implicit);
  let prod = active === "prod";
  let control = active === "control";
  let allSafe = true;
  for (const target of targets ?? []) {
    const kind = environment(target);
    if (kind === "prod") prod = true;
    if (kind === "control") control = true;
    if (kind !== "safe" && !(intent.aiCluster && targets?.length === 1 && target)) allSafe = false;
  }

  function finding(level: Finding["level"], rule: Rule, why: string): Finding {
    return { level, rule: intent?.rule ?? rule, reason: `${tool}: ${why}${reason ? ` (${reason})` : ""}` };
  }
  if (prod || control) {
    const name = prod ? "production" : "the control environment";
    if (risk === "switch") return finding("deny", "protected-target", `switches the active target to ${name}`);
    if (risk === "destructive") return finding("deny", "protected-target", `destructive operation against ${name}`);
    return finding("ask", "protected-target", `changes ${name}`);
  }
  if (risk === "switch") return finding("ask", "switch-target", "changes active infrastructure configuration");
  if (!targets?.length || active !== undefined) return finding("ask", "implicit-target", "uses an implicit or missing target");
  if (!allSafe) return finding("ask", "unknown-target", "not all targets are known development or playground environments");
  if (on && risk === "destructive") return finding("ask", "destructive-change", "destructive operation or infrastructure state change");
}

export type ParsedArgs = {
  pos: string[];
  tail: string[];
  values: (...names: string[]) => string[];
  last: (...names: string[]) => string | undefined;
  has: (...names: string[]) => boolean;
  only: (...names: string[]) => boolean;
};

// Keep occurrences in command-line order, including across alternative spellings.
export function parseArgs(args: string[], valueFlags: string): ParsedArgs {
  const takesValue = new Set(valueFlags.split(" "));
  const flags: [string, string][] = [];
  const pos: string[] = [];
  let tail: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      tail = args.slice(i + 1);
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      pos.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (name.length > 2 && name[1] !== "-" && !takesValue.has(name) && takesValue.has(name.slice(0, 2))) {
      flags.push([name.slice(0, 2), arg.slice(2)]);
    } else if (eq >= 0) {
      flags.push([name, arg.slice(eq + 1)]);
    } else if (takesValue.has(name) && i + 1 < args.length && args[i + 1] !== "--") {
      flags.push([name, args[++i]]);
    } else {
      flags.push([name, "true"]);
    }
  }
  return {
    pos,
    tail,
    values(...names: string[]) {
      const values: string[] = [];
      for (const [name, value] of flags) if (names.includes(name)) values.push(value);
      return values;
    },
    last: (...names: string[]) => flags.findLast(([name]) => names.includes(name))?.[1],
    has: (...names: string[]) => flags.some(([name]) => names.includes(name)),
    only: (...names: string[]) => flags.every(([name]) => names.includes(name)),
  };
}
