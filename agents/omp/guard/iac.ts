import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs, type Command, type Intent, type ParsedArgs } from "./policy.ts";

const aliases: Record<string, string> = {
  tfi: "init", tfp: "plan", tfpt: "plan", tfs: "show", tfv: "validate",
  tfa: "apply", tfat: "apply", tfd: "destroy", tfu: "force-unlock",
};
const flags = "chdir state state-out backup lock-timeout var var-file backend-config out target target-file exclude exclude-file replace invoke parallelism"
  .split(" ").map(name => `-${name} --${name}`).join(" ");
const tgFlags = flags + " --working-dir --terragrunt-working-dir --config --terragrunt-config --tf-path --terragrunt-tfpath" +
  " --source --terragrunt-source --download-dir --terragrunt-download-dir --log-level --terragrunt-log-level" +
  " --iam-role --terragrunt-iam-role --parallelism --terragrunt-parallelism --filter --queue-include-dir --queue-exclude-dir" +
  " --terragrunt-include-dir --terragrunt-exclude-dir --log-format --terragrunt-log-format --report-file --out-dir --json-out-dir";

// Only consult the standard workspace marker. Never follow a redirected data
// directory, a symlink, or an arbitrary path supplied as a command argument.
function workspace(dir: string): string | undefined {
  const data = join(dir, ".terraform");
  let fd: number | undefined;
  try {
    if (!lstatSync(data).isDirectory()) return "$";
    fd = openSync(join(data, "environment"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256) return "$";
    const buf = Buffer.alloc(stat.size);
    if (readSync(fd, buf) !== stat.size) return "$";
    return buf.toString().trim() || undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "$";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function directory(base: string, path: string | undefined, home: string | undefined): string {
  if (!path) return base;
  const expanded = path.replace(/^~(?=\/|$)/, () => home || "$HOME");
  if (/[$*?\[~]/.test(expanded) || (!isAbsolute(expanded) && base.includes("$"))) return "$";
  return resolve(base, expanded);
}

// Only deployment selectors carry target evidence. Resource addresses, ordinary
// input values, output paths and plan descriptions can contain arbitrary text.
const selector = /(?:^|[_-])(?:project|cluster|env(?:ironment)?|workspace)(?:[_-]?(?:id|name|number))?$/i;
function targetVariable(name: string): boolean {
  return selector.test(name.replace(/([a-z])([A-Z])/g, "$1_$2"));
}

function overrides(args: ParsedArgs, targets: string[]) {
  targets.push(...args.values("-var-file", "--var-file", "-state", "--state", "-state-out", "--state-out"));
  for (const assignment of args.values("-var", "--var")) {
    const eq = assignment.indexOf("=");
    const name = assignment.slice(0, eq).trim();
    if (eq < 0 || name.includes("$")) targets.push("$");
    else if (targetVariable(name)) targets.push(assignment.slice(eq + 1).trim());
  }
  for (const config of args.values("-backend-config", "--backend-config")) {
    const eq = config.indexOf("=");
    if (eq < 0) {
      targets.push(config);
      continue;
    }
    const key = config.slice(0, eq).trim();
    if (targetVariable(key) || /^(?:bucket|key|prefix|path|address)$/i.test(key)) targets.push(config.slice(eq + 1));
  }
}

// TF_CLI_ARGS[_verb] inserts shell-quoted arguments after the subcommand.
// Split without executing or expanding anything, keeping quoted payloads whole.
function cliArgs(value: string): string[] {
  const words: string[] = [];
  let word = "", quote = "";
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === "\\" && quote !== "'") word += value[++i] ?? "$";
    else if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === "'" || c === '"') quote = c;
    else if (/\s/.test(c)) {
      if (word) words.push(word);
      word = "";
    } else word += c;
  }
  if (word) words.push(word);
  return words;
}

export function iac(cmd: Command): Intent | undefined {
  const tg = cmd.tool === "terragrunt";
  const alias = Object.hasOwn(aliases, cmd.tool) ? aliases[cmd.tool] : undefined;
  if (!tg && !alias && cmd.tool !== "terraform" && cmd.tool !== "tofu") return;

  const outer = parseArgs(cmd.args, tg ? tgFlags : flags);
  const forwarded = tg && /^(?:run|run-all|graph)$/.test(outer.pos[0]);
  const inner = tg && outer.tail.length ? parseArgs(outer.tail, flags) : outer;
  if (outer.last("-help", "--help", "-h") === "true" || inner.last("-help", "--help", "-h") === "true") return;
  const start = forwarded ? 1 : 0;
  const pos = inner !== outer ? outer.pos.concat(inner.pos, inner.tail)
    : outer.tail.length ? outer.pos.concat(outer.tail) : outer.pos;
  let verb = alias ?? pos[start];
  if (!verb) return;
  if (tg) verb = verb.replace(/-all$/, "");
  const env = (key: string) => cmd.env[key] ?? (cmd.clearEnv || cmd.unsetVars?.includes(key) ? undefined : cmd.runtime.env[key]);
  const extra = env("TF_CLI_ARGS");
  const specific = env(`TF_CLI_ARGS_${verb}`);
  const injected = extra || specific ? parseArgs(cliArgs(`${extra ?? ""} ${specific ?? ""}`), flags) : undefined;
  const sub = pos[start + 1];
  let target: string | undefined;
  let risk: Intent["risk"] = "destructive";
  if (verb === "workspace" || verb === "env") {
    if (!sub || sub === "list" || sub === "show") return;
    if (sub === "new" || sub === "select") risk = "switch";
    else if (sub !== "delete") return { risk: "ask", rule: "unknown-operation", reason: "Unknown Terraform workspace operation" };
    target = pos[start + 2] ?? "$";
  } else if (verb === "state") {
    if (!sub || /^(?:show|pull|list)$/.test(sub)) return;
    if ((sub === "mv" || sub === "rm") && inner.last("-dry-run", "--dry-run") === "true") return;
    if (!/^(?:mv|rm|push|replace-provider)$/.test(sub)) return { risk: "ask", rule: "unknown-operation", reason: "Unknown Terraform state operation" };
  } else if (verb === "init") {
    const migration = ["-migrate-state", "--migrate-state", "-force-copy", "--force-copy"];
    if (!outer.has(...migration) && !inner.has(...migration) && !injected?.has(...migration)) return;
  } else if (tg && verb === "backend") {
    if (!sub || sub === "show") return;
  } else if (!/^(?:apply|destroy|import|taint|untaint|force-unlock|refresh|test)$/.test(verb)) {
    if (/^(?:plan|show|output|validate|fmt|providers|version)$/.test(verb)) return;
    if (verb.includes("$") || (tg && (verb === "exec" || (!forwarded && outer.tail.length)))) {
      return { risk: "ask", rule: "unknown-operation", reason: "Unknown infrastructure command" };
    }
    return;
  }

  const workingDir = tg ? outer.last("--working-dir", "--terragrunt-working-dir") ?? env("TG_WORKING_DIR") ?? env("TERRAGRUNT_WORKING_DIR") : undefined;
  const base = directory(cmd.cwd, workingDir, env("HOME"));
  const dir = directory(base, inner.last("-chdir", "--chdir") ?? outer.last("-chdir", "--chdir"), env("HOME"));
  const targets = [dir];
  // tfat picks the root interactively; the invocation directory alone cannot
  // establish that the chosen root or its workspace is development.
  const selected = target || env("TF_WORKSPACE");
  if (selected) targets.push(selected);
  if (cmd.tool === "tfat") targets.push("$");
  else if (!selected) {
    const current = env("TF_DATA_DIR") || !isAbsolute(dir) || dir.includes("$") ? "$" : workspace(dir);
    if (current) targets.push(current);
  }

  overrides(outer, targets);
  if (inner !== outer) overrides(inner, targets);
  if (injected) {
    overrides(injected, targets);
    if (verb === "apply") targets.push(...injected.pos, ...injected.tail);
    else if (injected.pos.length || injected.tail.length) targets.push("$");
  }
  if (pos.some(arg => arg.startsWith("$"))) targets.push("$");
  if (verb === "apply") {
    const plan = pos[alias ? 0 : start + 1];
    if (plan !== undefined) targets.push(plan);
  } else if (verb === "state" && sub === "push") {
    targets.push(pos[start + 2] ?? "$");
  }
  if (tg) {
    targets.push(...outer.values("--config", "--terragrunt-config", "--queue-include-dir", "--terragrunt-include-dir", "--filter"));
    const config = env("TG_CONFIG") ?? env("TERRAGRUNT_CONFIG");
    if (config) targets.push(config);
  }
  for (const vars of cmd.clearEnv ? [cmd.env] : [cmd.env, cmd.runtime.env]) {
    for (const name in vars) {
      if (!name.startsWith("TF_VAR_") || !targetVariable(name.slice(7))) continue;
      const value = env(name);
      if (value !== undefined) targets.push(value);
    }
  }
  const reason = verb === "state" ? `state ${sub}` : /^(?:workspace|env)$/.test(verb) ? `workspace ${sub}` : verb;
  return { risk, targets, reason };
}
