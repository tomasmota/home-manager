import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { restrictToLookup, strongest, type Command, type Finding, type ReviewScope, type Runtime } from "./policy.ts";
import { interpreter, shellScript, unwrap } from "./wrappers.ts";

// mvdan/sh typed JSON tags only interface fields. Empty fields are omitted.
type Lit = { Value: string };
type Word = { Parts?: Part[] };
type Part = Word & {
  Type: string; Value?: string; Dollar?: unknown; Stmts?: Stmt[]; Param?: Lit;
  Exp?: { Op: string; Word?: Word }; Index?: Word; Repl?: unknown; Slice?: unknown; Excl?: boolean; Length?: boolean;
};
type Assign = {
  Name?: Lit; Value?: Word; Append?: boolean; Naked?: boolean; Index?: unknown;
  Array?: { Elems?: { Index?: unknown; Value?: Word }[] };
};
type Branch = { Cond?: Stmt[]; Then?: Stmt[]; Else?: Branch };
type Test = Word & { Type: string; Op?: string; X?: Test; Y?: Test };
type Node =
  | { Type: "CallExpr"; Args?: Word[]; Assigns?: Assign[] }
  | { Type: "DeclClause"; Variant: Lit; Args?: Assign[]; Assigns?: Assign[] }
  | { Type: "BinaryCmd"; Op: string; X: Stmt; Y: Stmt }
  | { Type: "Block" | "Subshell"; Stmts?: Stmt[] }
  | { Type: "TimeClause" | "CoprocClause"; Stmt?: Stmt }
  | { Type: "FuncDecl"; Name: Lit; Body: Stmt }
  | ({ Type: "IfClause" } & Branch)
  | { Type: "CaseClause"; Word: Word; Items?: { Patterns?: Word[]; Stmts?: Stmt[] }[] }
  | { Type: "WhileClause"; Cond?: Stmt[]; Do?: Stmt[] }
  | { Type: "ForClause"; Loop: { Name?: Lit; Items?: Word[] }; Do?: Stmt[] }
  | { Type: "TestClause"; X: Test }
  | { Type: "ArithmCmd" | "LetClause" };
type Stmt = { Cmd?: Node; Background?: boolean; Negated?: boolean; Redirs?: { Op: string; N?: Lit; Word: Word; Hdoc?: Word }[] };

const adjacent = fileURLToPath(new URL("../shfmt", import.meta.url));
const shfmt = adjacent.startsWith("/nix/store/") || existsSync(adjacent) ? adjacent : "shfmt";
const dynamic = "$DYNAMIC";
const maxLength = 256 * 1024;
const unavailable = Symbol();

function parse(input: string): Stmt[] | undefined {
  const child = spawnSync(shfmt, ["--to-json", "-ln=bash"], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], env: shfmt === adjacent ? {} : { PATH: process.env.PATH },
    timeout: 1500, maxBuffer: 8 * 1024 * 1024,
  });
  if (child.error) throw unavailable;
  if (child.status !== 0) return;
  try {
    const file = JSON.parse(child.stdout);
    if (file?.Type === "File" && (file.Stmts === undefined || Array.isArray(file.Stmts))) return file.Stmts ?? [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

// A hint for incomplete analysis, not a policy decision about parsed text.
// Keep "$tf" and longer names like tfa, but not the archive flag in `tar -tf`.
const hint = /\b(?:kubectl|k|ks|kn|knettool|helm(?:file)?|flux|argocd|gcloud|gsutil|bq|googleapis\.com|tofu|terraform|terragrunt|tf\w+|(?<!-)tf|KUBECONFIG|CLOUDSDK_\w+)\b|--(?:kube-)?(?:context|project|configuration)\b/;
function possibleInfra(text: string) {
  return hint.test(text) || (/[\\'"`]/.test(text) && hint.test(text.replace(/\\\r?\n|[\\'"`]/g, "")));
}

// No finding can mean either a classified read or a command outside the
// guard's remit. Only the former and known inert helpers can share a review.
export const classified = /^(?:kubectl|k|ks|kn|knettool|helmfile|helm|flux|argocd|gcloud|gsutil|curl|bq|terraform|tofu|terragrunt|tfi|tfp|tfpt|tfs|tfv|tfa|tfat|tfd|tfu)$/;
const helpers = /^(?::|true|false|echo|pwd|test|\[|set|shift|wait|break|continue|return|exit|cd|pushd|popd|sleep|cat|wc|head|tail|grep|egrep|fgrep|cut|tr)$/;

function understood({ tool, args, stdin }: Command): boolean {
  // Even an otherwise recognized read must not hide options or extra effects
  // from review of another command in the same batch.
  if ((tool === "gcloud" || tool === "gsutil") &&
      args.some(arg => /^--(?:flags-file|command|command-file|output-file)(?:=|$)/.test(arg))) return false;
  if (classified.test(tool) || helpers.test(tool)) return true;
  if (tool === "printf") return !args[0]?.startsWith("-v") && !args[0]?.includes("%n");
  if (tool === "jq") return !args.some(arg => /\bsystem\s*\(|^(?:-\w*f|--from-file)/.test(arg));
  if (tool === "sort" || tool === "uniq") return args.every(arg => /^-[bcdfginru]+$/.test(arg));
  // Inline code is visited by guard.ts; a filename or preload is not.
  return interpreter(tool, args, stdin)?.code !== undefined &&
    (!args.length || /^(?:-|-[cep]|-pe|--(?:eval|print)(?:=.*)?)$/.test(args[0]));
}

// Allow the reviewer to assess visible inventory filters, not external scripts,
// subprocesses or output files. This must not expand routine write approvals.
function lookupFilter({ tool, args }: Command): boolean {
  if (tool === "command") return args.length === 2 && /^-[vV]$/.test(args[0]);
  if (tool === "jobs") return args.length === 1 && args[0] === "-p";
  if (tool === "sed") return args.length === 2 && args[0] === "-n" && /^\d+(?:,\d+)?p$/.test(args[1]);
  if (tool !== "awk") return false;
  let i = 0;
  while (args[i] === "-v" && /^[a-zA-Z_]\w*=/.test(args[i + 1])) i += 2;
  if (i !== args.length - 1) return false;
  const program = args[i];
  if (/^-|@|>|\\\r?\n|\b(?:system|getline)\b/.test(program)) return false;
  const print = program.search(/\bprintf?\b/);
  return print < 0 || !program.includes("|", print);
}

// Arrays are snapshots: forks share them until an assignment replaces the value.
type Value = string | readonly string[];
type Scope = Pick<Command, "cwd" | "env" | "runtime" | "unsetVars" | "clearEnv"> & {
  vars: Map<string, Value>; funcs: Map<string, Stmt>; params: string[]; dirs: string[];
  previous?: string; locals?: Set<string>; batch?: boolean;
};

function fresh(cwd: string, runtime: Runtime, params: string[] = []): Scope {
  return { cwd, runtime, params, env: {}, vars: new Map(), funcs: new Map(), dirs: [] };
}

// env and unsetVars are copy-on-write. A subshell, unlike a fresh interpreter,
// inherits unexported variables, functions and the directory stack too.
function fork(s: Scope): Scope {
  return { ...s, vars: new Map(s.vars), funcs: new Map(s.funcs), dirs: [...s.dirs], locals: s.locals && new Set(s.locals) };
}

function lookup(s: Scope, name: string): string {
  if (name === "PWD") return s.cwd;
  if (name === "OLDPWD") return s.previous ?? dynamic;
  if (/^\d+$/.test(name)) return s.params[Number(name)] ?? dynamic;
  const value = s.vars.get(name);
  if (value !== undefined) return typeof value === "string" ? value : dynamic;
  if (Object.hasOwn(s.env, name)) return s.env[name] ?? dynamic;
  if (!s.clearEnv && !s.unsetVars?.includes(name) && /^(?:HOME|KUBECONFIG|KUBE_CONTEXT|HELM_KUBECONTEXT|TF_WORKSPACE|CLOUDSDK_(?:CORE_PROJECT|ACTIVE_CONFIG_NAME|CONFIG)|GOOGLE_CLOUD_PROJECT|GCLOUD_PROJECT)$/.test(name)) {
    return s.runtime.env[name] ?? dynamic;
  }
  return dynamic;
}

function bind(s: Scope, name: string, value: Value, exported = false) {
  s.vars.set(name, value);
  if (exported || Object.hasOwn(s.env, name) || (!s.clearEnv && !s.unsetVars?.includes(name) && Object.hasOwn(s.runtime.env, name))) {
    s.env = { ...s.env, [name]: typeof value === "string" ? value : dynamic };
    if (s.unsetVars?.includes(name)) s.unsetVars = s.unsetVars.filter(key => key !== name);
  }
}

function unset(s: Scope, names: string[]) {
  s.env = { ...s.env };
  for (const name of names) {
    const index = name.indexOf("[");
    if (index > 0) s.vars.delete(name.slice(0, index));
    s.vars.delete(name);
    delete s.env[name];
  }
  s.unsetVars = [...(s.unsetVars ?? []), ...names];
}

// At a join, a value that only one branch established isn't a known-safe target.
function merge(s: Scope, other: Scope) {
  if (s.cwd !== other.cwd) s.cwd = `/${dynamic}`;
  if (s.previous !== other.previous) s.previous = dynamic;
  for (const name of new Set([...s.vars.keys(), ...other.vars.keys(), ...(s.unsetVars ?? []), ...(other.unsetVars ?? [])])) {
    const exported = Object.hasOwn(s.env, name) || Object.hasOwn(other.env, name);
    const a = s.vars.get(name), b = other.vars.get(name);
    const differs = Array.isArray(a) || Array.isArray(b) ? a !== b : lookup(s, name) !== lookup(other, name);
    if (differs || s.env[name] !== other.env[name]) bind(s, name, dynamic, exported);
  }
  for (const [name, body] of other.funcs) if (!s.funcs.has(name)) s.funcs.set(name, body);
}

function changeDir(s: Scope, tool: string, args: string[]) {
  let path = args.find(arg => arg === "-" || !arg.startsWith("-"));
  if (tool === "popd") path = s.dirs.pop() ?? dynamic;
  if (tool === "pushd") {
    path ??= s.dirs.pop() ?? dynamic;
    s.dirs.push(s.cwd);
  }
  if (path === "-") path = s.previous ?? dynamic;
  path ??= "~";
  if (path === "~" || path.startsWith("~/")) path = lookup(s, "HOME") + path.slice(1);
  s.previous = s.cwd;
  s.cwd = resolve(s.cwd, path);
}

function ansi(text: string): string {
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", e: "\x1b", a: "\x07" };
  return text.replace(/\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|[0-7]{1,3}|[ntrbfvea\\"'])/g, (_, code: string) => {
    if (code.length === 1 && !/\d/.test(code)) return escapes[code] ?? code;
    return String.fromCharCode(/^[xu]/.test(code) ? parseInt(code.slice(1), 16) : parseInt(code, 8));
  });
}

function solePart(word?: Word): Part | undefined {
  return word?.Parts?.length === 1 ? word.Parts[0] : undefined;
}

function literal(word?: Word): string | undefined {
  const part = solePart(word);
  return part?.Type === "Lit" ? part.Value : undefined;
}

function scalarName(part?: Part): string | undefined {
  if (part?.Type !== "ParamExp" || part.Exp || part.Index || part.Slice || part.Repl || part.Excl || part.Length) return;
  const name = part.Param?.Value;
  if (name && /^[a-zA-Z]\w*$/.test(name)) return name;
}

function simpleArgument(word: Word): boolean {
  // No word splitting, globbing, assignments or command substitutions.
  for (const part of word.Parts ?? []) {
    if (part.Type === "Lit" && !/[\[*?{]/.test(part.Value ?? "")) continue;
    if (part.Type === "SglQuoted") continue;
    if (part.Type !== "DblQuoted" || part.Dollar || !part.Parts?.every(p => p.Type === "Lit" || scalarName(p))) return false;
  }
  return true;
}

function failFast(stmt?: Stmt): boolean {
  if (stmt?.Cmd?.Type !== "CallExpr" || stmt.Cmd.Assigns || stmt.Negated || stmt.Background || stmt.Redirs) return false;
  const args = stmt.Cmd.Args;
  return !!args && literal(args[0]) === "set" && /^-(?:eu?|ue)(?:o pipefail)?$/.test(args.slice(1).map(literal).join(" "));
}

// A persistent shell can reuse an earlier temporary directory that we cannot
// resolve. Require a subshell and a fail-fast check of the actual exported file.
// Bind the check to one invocation, not to a variable name or the entire batch.
function freshConfigCall(stmts: Stmt[]): Word[] | undefined {
  const outer = failFast(stmts[0]);
  const group = stmts[outer ? 1 : 0];
  if (group?.Cmd?.Type !== "Subshell" || group.Negated || group.Redirs) return;
  const body = group.Cmd.Stmts ?? [];
  const inner = failFast(body[0]);
  if (!outer && !inner) return;
  let exported = false, checked = false;
  for (let i = inner ? 1 : 0; i < body.length; i++) {
    const { Cmd: cmd, Redirs, Negated, Background } = body[i];
    if (Negated || Background || Redirs) return;
    if (cmd?.Type === "DeclClause" && cmd.Variant.Value === "export" && !cmd.Assigns && cmd.Args?.length === 1) {
      const arg = cmd.Args[0];
      if (arg.Name?.Value !== "KUBECONFIG" || arg.Append || arg.Index || !arg.Value || !simpleArgument(arg.Value)) return;
      exported = true;
      checked = false;
      continue;
    }
    if (exported && cmd?.Type === "TestClause" && cmd.X.Op === "!" && cmd.X.X?.Op === "-e") {
      const path = solePart(cmd.X.X.X);
      if (scalarName(path?.Type === "DblQuoted" && !path.Dollar ? solePart(path) : path) !== "KUBECONFIG") return;
      checked = true;
      continue;
    }
    if (cmd?.Type !== "CallExpr") return;
    if (cmd.Assigns) {
      if (cmd.Args || !cmd.Assigns.every(a => a.Name?.Value !== "KUBECONFIG" && !a.Index && a.Value && simpleArgument(a.Value))) return;
      continue;
    }
    const args = cmd.Args;
    if (!args) return;
    const tool = literal(args[0]);
    if (tool === "umask" && args.length === 2 && /^0?[0-7]{3}$/.test(literal(args[1]) ?? "")) continue;
    if (exported && ((tool === "test" && args.length === 4) || (tool === "[" && args.length === 5 && literal(args[4]) === "]")) &&
        literal(args[1]) === "!" && literal(args[2]) === "-e") {
      const path = solePart(args[3]);
      if (path?.Type !== "DblQuoted" || path.Dollar || scalarName(solePart(path)) !== "KUBECONFIG") return;
      checked = true;
      continue;
    }
    return checked && tool === "gcloud" ? args : undefined;
  }
}

// Only a top-level fail-fast list (or a directly launched subshell) can
// establish these facts. In a conditional, Bash may silently ignore set -e.
// Bind evidence to individual argument nodes, never to a later shell call.
function checkedPatterns(body: Stmt[]): Map<Word, string> | undefined {
  let i = 0;
  let group = body[i];
  while (group?.Cmd?.Type === "DeclClause" && group.Cmd.Variant.Value === "export") group = body[++i];
  if (group?.Cmd?.Type === "Subshell" && !group.Negated && !group.Redirs) {
    body = group.Cmd.Stmts ?? [];
    i = 0;
  }
  const setup = body[i++], test = body[i++];
  if (!failFast(setup) || test?.Cmd?.Type !== "TestClause" || test.Negated || test.Background || test.Redirs) return;

  const patterns = new Map<string, string>();
  function collect(expr: Test): boolean {
    if (expr.Type !== "BinaryTest" || !expr.X || !expr.Y) return false;
    if (expr.Op === "&&") return collect(expr.X) && collect(expr.Y);
    if (expr.Op !== "==" || expr.X.Type !== "Word" || expr.Y.Type !== "Word") return false;
    const left = solePart(expr.X);
    const name = scalarName(left?.Type === "DblQuoted" && !left.Dollar ? solePart(left) : left);
    const pattern = literal(expr.Y);
    if (!name || !pattern) return false;
    patterns.set(name, pattern);
    return true;
  }
  if (!collect(test.Cmd.X)) return;
  const checked = new Map<Word, string>();
  for (; i < body.length; i++) {
    const { Cmd: call, Redirs } = body[i];
    if (call?.Type !== "CallExpr" || call.Assigns || Redirs || !call.Args ||
        literal(call.Args[0]) !== "gcloud" || !call.Args.every(simpleArgument)) break;
    for (const arg of call.Args) {
      const part = solePart(arg);
      const name = part?.Type === "DblQuoted" && scalarName(solePart(part));
      const pattern = name && patterns.get(name);
      if (pattern) checked.set(arg, pattern);
    }
  }
  return checked;
}

export function walkShell(
  source: string | string[],
  cwd: string,
  runtime: Runtime,
  visit: (cmd: Command, direct: boolean) => Finding | undefined,
  scope?: ReviewScope,
): Finding | undefined {
  if (!source.length || (typeof source === "string" && !source.trim())) return;
  let finding: Finding | undefined;
  let steps = 4096, depth = 0, remaining = 4 * maxLength;
  const limit = Symbol();
  const parsed = new Map<string, Stmt[]>();
  let directCall: Node | undefined;
  let checked: Map<Word, string> | undefined;
  let freshConfig: Word[] | undefined;

  // Bound aggregate expansion too: small functions can repeatedly double "$@".
  function charge(value: string) {
    if ((remaining -= value.length + 1) < 0) throw limit;
  }

  function uncertain(rule: Finding["rule"], reason: string, text?: string) {
    if (scope) scope.eligible = false;
    if (possibleInfra(text ?? "") || (typeof source === "string" ? possibleInfra(source) : source.some(possibleInfra))) {
      finding = strongest(finding, { level: "ask", rule, reason });
    }
  }

  function script(input: string, s: Scope, stdin?: string) {
    if (input.length > maxLength) throw limit;
    let body = parsed.get(input);
    if (!body) {
      if (parsed.size >= 24) throw limit;
      body = parse(input);
      if (!body) {
        uncertain("shell-parse", "Cannot parse a possible infrastructure command safely", input);
        body = [];
      }
      parsed.set(input, body);
    }
    if (depth === 0 && body.length === 1 && !body[0].Redirs?.length) directCall = body[0].Cmd;
    if (depth === 0 && input.includes("[[") && input.includes("gcloud")) checked = checkedPatterns(body);
    if (depth === 0 && input.includes("KUBECONFIG") && input.includes("get-credentials")) freshConfig = freshConfigCall(body);
    list(body, s, stdin);
  }

  // Arithmetic, tests, array subscripts and complex parameter expansions may
  // run substitutions even when their resulting value cannot be determined.
  function substitutions(node: unknown, s: Scope) {
    if (!node || typeof node !== "object") return;
    const part = node as Part;
    if (part.Type === "CmdSubst" || part.Type === "ProcSubst") list(part.Stmts, fork(s));
    else for (const child of Object.values(node)) substitutions(child, s);
  }

  function word(w: Word | undefined, s: Scope, quote: "plain" | "double" | "heredoc" | "raw" = "plain"): string {
    let out = "";
    for (const part of w?.Parts ?? []) {
      const value = part.Value ?? "";
      if (part.Type === "Lit") {
        // Globs and brace expansions can turn one operand into many.
        if (scope && quote === "plain" && value !== "[" && /[\[*?{]/.test(value)) scope.eligible = false;
        if (quote === "raw") out += value;
        else if (quote === "plain") out += value.replace(/\\(.)/gs, "$1");
        else out += value.replace(quote === "double" ? /\\([\\$`"])/g : /\\([\\$`])/g, "$1");
      } else if (part.Type === "SglQuoted") out += part.Dollar ? ansi(value) : value;
      else if (part.Type === "DblQuoted") out += word(part, s, "double");
      else if (part.Type === "ParamExp" && part.Param && !part.Index && !part.Slice && !part.Repl && !part.Excl && !part.Length) {
        const name = part.Param.Value;
        const current = lookup(s, name);
        if (!part.Exp) out += current;
        else if (/^:?[+-]$/.test(part.Exp.Op) && (current !== dynamic || s.unsetVars?.includes(name))) {
          const set = current !== dynamic && (current !== "" || !part.Exp.Op.startsWith(":"));
          const alternate = part.Exp.Op.endsWith("+");
          out += set === alternate ? word(part.Exp.Word, s, quote) : alternate ? "" : current;
        } else {
          substitutions(part.Exp, s);
          out += dynamic;
        }
      } else {
        substitutions(part, s);
        out += dynamic;
      }
      if (out.length > maxLength) throw limit;
    }
    if (scope && out.includes(dynamic)) scope.eligible = false;
    charge(out);
    return out;
  }

  function words(input: Word[] | undefined, s: Scope): string[] {
    const result: string[] = [];
    for (const w of input ?? []) {
      const part = w.Parts?.length === 1 ? w.Parts[0] : undefined;
      const param = part?.Type === "DblQuoted" && part.Parts?.length === 1 ? part.Parts[0] : part;
      // Only a standalone "${name[@]}" preserves argv boundaries. Never
      // interpret an unquoted, sliced, indirect or transformed expansion.
      const array = part?.Type === "DblQuoted" && !part.Dollar && param?.Type === "ParamExp" && param.Param &&
        literal(param.Index) === "@" && !param.Exp && !param.Slice && !param.Repl && !param.Excl && !param.Length
        ? s.vars.get(param.Param.Value) : undefined;
      const positional = param?.Type === "ParamExp" && param.Param?.Value === "@" && s.params.length;
      const values = positional ? s.params : array;
      if (values !== undefined && typeof values !== "string") {
        for (let i = positional ? 1 : 0; i < values.length; i++) {
          charge(values[i]);
          result.push(values[i]);
        }
      } else {
        const value = word(w, s);
        if (part?.Type === "ParamExp" && /\s/.test(value)) {
          for (const arg of value.trim().split(/\s+/)) result.push(arg);
        } else result.push(value);
      }
      if (result.length > 8192) throw limit;
    }
    return result;
  }

  function assignments(items: Assign[], s: Scope, variant: string) {
    let exported = variant === "export" || variant === "inline";
    let unexport = false;
    let indexed = true;
    for (const item of items) {
      let name = item.Name?.Value;
      if (name && indexed && item.Array && !item.Index && !item.Array.Elems?.some(e => e.Index || !e.Value || !simpleArgument(e.Value))) {
        if (variant === "local" || variant === "declare" || variant === "typeset") s.locals?.add(name);
        const elements = item.Array.Elems?.map(e => word(e.Value, s)) ?? [];
        const prior = item.Append ? s.vars.get(name) : undefined;
        if (!item.Append) bind(s, name, elements, exported);
        else if (prior && typeof prior !== "string") {
          for (const arg of prior) charge(arg);
          bind(s, name, prior.concat(elements), exported);
        } else bind(s, name, dynamic, exported);
        continue;
      }
      let value = word(item.Value, s);
      if (item.Array || item.Index) {
        if (scope) scope.eligible = false;
        substitutions(item.Array, s);
        substitutions(item.Index, s);
        value = dynamic;
      }
      if (!name && /^[+-]/.test(value)) {
        if (!/^-[arx]+$/.test(value)) indexed = false;
        if (value.startsWith("-") && value.includes("x")) exported = true;
        if ((variant === "export" && value.includes("n")) || value === "+x") unexport = true;
        continue;
      }
      if (unexport) {
        name ??= value;
        const previous = lookup(s, name);
        unset(s, [name]);
        s.vars.set(name, previous);
        continue;
      }
      if (!name && value.includes("=")) {
        name = value.slice(0, value.indexOf("="));
        value = value.slice(name.length + 1);
      } else if (item.Naked) {
        name ??= value;
        if (!s.vars.has(name) && variant !== "local") continue;
        value = lookup(s, name);
      }
      if (!name) continue;
      if (variant === "local" || variant === "declare" || variant === "typeset") s.locals?.add(name);
      if (item.Append) value = lookup(s, name) + value;
      bind(s, name, value, exported);
    }
  }

  function invoke(body: Stmt, s: Scope, args: string[], stdin?: string) {
    const call = fork(s);
    call.params = [s.params[0] ?? dynamic, ...args];
    call.locals = new Set();
    statement(body, call, stdin);
    for (const name of call.locals) {
      if (s.vars.has(name)) call.vars.set(name, s.vars.get(name)!);
      else call.vars.delete(name);
      call.env = { ...call.env };
      if (Object.hasOwn(s.env, name)) call.env[name] = s.env[name];
      else delete call.env[name];
    }
    Object.assign(s, call, { params: s.params, locals: s.locals });
  }

  function run(argv: string[], s: Scope, stdin?: string, direct = false, raw?: Word[]): string | undefined {
    const { cmd, wrapped, external, split, batch } = unwrap(argv, {
      cwd: s.cwd, runtime: s.runtime, env: s.env, unsetVars: s.unsetVars, clearEnv: s.clearEnv, stdin,
    });
    const { tool, args } = cmd;
    const body = !wrapped && s.funcs.get(argv[0]);
    if (body) {
      invoke(body, s, args, stdin);
      return;
    }
    if (tool === "unset" && !external) {
      const names = args.filter(arg => !arg.startsWith("-"));
      if (args.includes("-f")) for (const name of names) s.funcs.delete(name);
      else unset(s, names);
      return;
    }
    if (freshConfig && raw === freshConfig && !wrapped) cmd.freshKubeconfig = true;
    if (tool === "gcloud" && args[0] === "iam" && !wrapped && raw?.length === argv.length && args.includes(dynamic) && raw.every(simpleArgument)) {
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== dynamic) continue;
        const arg = raw[i + 1], part = solePart(arg);
        if (part?.Type === "DblQuoted" && scalarName(solePart(part))) {
          (cmd.quotedArgs ??= new Map()).set(i, checked?.get(arg) ?? "*");
        }
      }
    }
    // Model repeated deletes as TYPE NAME NAME, even if xargs supplies all
    // operands. The cluster classifier still decides verb, dry-run and target.
    const repeated = s.batch || batch;
    if (scope) {
      const at = argv.length - args.length - 1;
      if (repeated || /^\.\.?\//.test(argv[at])) scope.eligible = false;
      // Wrapper side effects are outside the wrapped command's classification.
      for (let i = 0; i < at; i++) {
        if (/^(?:direnv$|-o|--(?:output|edit|chroot)(?:=|$))/.test(argv[i])) scope.eligible = false;
      }
    }
    if (repeated && (tool === "kubectl" || tool === "k") && args.includes("delete")) args.push(dynamic, dynamic, dynamic);
    finding = strongest(finding, visit(cmd, direct && !wrapped && argv[0] === tool));
    if (finding?.level === "deny") return;
    if (tool.includes("$")) uncertain("shell-executable", "Cannot resolve a possible infrastructure executable", argv.join(" "));
    const nested = split === undefined ? shellScript(cmd) : { mode: "shell", source: split, stdin: cmd.stdin, params: undefined };
    if (scope && scope.eligible !== false) {
      if (nested) {
        if (args.some(arg => /^(?:--(?:rcfile|init-file)(?:=|$)|(?:-o)?(?:Proxy|Local)Command[ =])/.test(arg))) scope.eligible = false;
      } else if (!understood(cmd)) {
        if (lookupFilter(cmd)) restrictToLookup(scope);
        else scope.eligible = false;
      }
    }
    if (nested) {
      let child = s;
      if (nested.mode === "remote") {
        // A remote shell has neither this working tree nor local active contexts.
        child = fresh(`/${dynamic}`, { env: {}, kubeContext: () => undefined, aiCluster: () => undefined, gcloudProject: () => undefined });
      } else if (nested.mode !== "eval" || external) {
        child = { ...fresh(cmd.cwd, cmd.runtime, nested.params), env: cmd.env, unsetVars: cmd.unsetVars, clearEnv: cmd.clearEnv };
      }
      child.batch = repeated;
      script(nested.source, child, nested.stdin);
    } else if (!external && (tool === "cd" || tool === "pushd" || tool === "popd")) changeDir(s, tool, args);
    else if (!external && tool === "set" && args[0] === "--") s.params = [s.params[0] ?? dynamic, ...args.slice(1)];
    else if (!external && (tool === "read" || tool === "mapfile" || tool === "readarray" || (tool === "printf" && args[0]?.startsWith("-v")))) {
      // These builtins can replace array entries without an assignment node.
      for (const arg of args) {
        const name = arg.replace(/^-v/, "").split("[", 1)[0];
        if ((tool === "read" && /^[a-zA-Z_]\w*$/.test(name)) || Array.isArray(s.vars.get(name))) bind(s, name, dynamic);
      }
    } else if (tool === "cat" && !args.length) return cmd.stdin;
    else if (tool === "echo" && !args[0]?.startsWith("-")) return args.join(" ") + "\n";
    else if (tool === "printf" && args.length === 1 && !args[0].includes("%")) return ansi(args[0]);
    else if (tool === "printf" && (args[0] === "%s" || args[0] === "%s\\n")) return args.slice(1).join(args[0] === "%s" ? "" : "\n");
  }

  function branch(node: Branch, s: Scope, stdin?: string) {
    list(node.Cond, s, stdin);
    const other = fork(s);
    list(node.Then, s, stdin);
    if (node.Else) branch(node.Else, other, stdin);
    if (node.Cond) merge(s, other);
  }

  function command(node: Node, s: Scope, stdin: string | undefined, successOnly: boolean): string | undefined {
    switch (node.Type) {
      case "CallExpr": {
        if (!node.Args) {
          assignments(node.Assigns ?? [], s, "assign");
          return;
        }
        // Prefix assignments affect the program's environment, not expansion of its argv.
        const argv = words(node.Args, s);
        const call = node.Assigns ? fork(s) : s;
        if (node.Assigns) assignments(node.Assigns, call, "inline");
        const direct = node === directCall && !node.Assigns?.length && node.Args.every(arg =>
          arg.Parts?.every(part => part.Type === "Lit" || part.Type === "SglQuoted" ||
            (part.Type === "DblQuoted" && part.Parts?.every(p => p.Type === "Lit"))));
        const output = run(argv, call, stdin, direct, node.Args);
        if (call !== s) {
          s.cwd = call.cwd;
          s.previous = call.previous;
          s.dirs = call.dirs;
        }
        return output;
      }
      case "DeclClause":
        if (node.Assigns) assignments(node.Assigns, s, "assign");
        assignments(node.Args ?? [], s, node.Variant.Value);
        return;
      case "FuncDecl": s.funcs.set(node.Name.Value, node.Body); return;
      case "Block": return list(node.Stmts, s, stdin);
      case "Subshell": return list(node.Stmts, fork(s), stdin);
      case "TimeClause": return statement(node.Stmt, s, stdin);
      case "CoprocClause": return statement(node.Stmt, fork(s), stdin);
      case "BinaryCmd": {
        if (node.Op === "|" || node.Op === "|&") {
          const output = statement(node.X, fork(s), stdin);
          return statement(node.Y, fork(s), output);
        }
        // Inside an && chain the next command sees the successful path. After
        // the chain, changes on its optional right-hand side are no longer certain.
        const alternate = node.Op === "||" ? fork(s) : undefined;
        statement(node.X, s, stdin, !alternate);
        const skipped = !alternate && !successOnly ? fork(s) : undefined;
        statement(node.Y, alternate ?? s, stdin, successOnly);
        if (alternate) merge(s, alternate);
        if (skipped) merge(s, skipped);
        return;
      }
      case "IfClause": branch(node, s, stdin); return;
      case "CaseClause": {
        word(node.Word, s);
        const initial = fork(s);
        for (const item of node.Items ?? []) {
          const arm = fork(initial);
          words(item.Patterns, arm);
          list(item.Stmts, arm, stdin);
          merge(s, arm);
        }
        return;
      }
      case "ForClause": {
        const name = node.Loop.Name?.Value;
        if (!name) substitutions(node.Loop, s);
        const items = node.Loop.Items ? words(node.Loop.Items, s) : s.params.slice(1);
        for (const item of items.length ? items : [dynamic]) {
          if (name) bind(s, name, item);
          list(node.Do, s, stdin);
        }
        return;
      }
      case "WhileClause": {
        list(node.Cond, s, stdin);
        const body = fork(s);
        body.batch = true;
        list(node.Do, body, stdin);
        merge(s, body);
        return;
      }
      default: substitutions(node, s);
    }
  }

  function statement(stmt: Stmt | undefined, s: Scope, stdin?: string, successOnly = false): string | undefined {
    if (!stmt || finding?.level === "deny") return;
    if (--steps < 0 || ++depth > 96) throw limit;
    if (stmt.Background) s = fork(s);
    for (const redir of stmt.Redirs ?? []) {
      const value = word(redir.Word, s);
      // A redirection can truncate a file even on a read or a bare statement.
      if (scope && !/^(?:<|<<|<<-|<<<|<&)$/.test(redir.Op) && value !== "/dev/null" &&
          !(redir.Op === ">&" && /^(?:\d+|-)$/.test(value))) scope.eligible = false;
      let input: string | undefined;
      if (redir.Op === "<<" || redir.Op === "<<-") {
        const quoted = redir.Word.Parts?.some(part => part.Type !== "Lit" || part.Value?.includes("\\"));
        input = word(redir.Hdoc, s, quoted ? "raw" : "heredoc");
        if (redir.Op === "<<-") input = input.replace(/^\t+/gm, "");
      } else if (redir.Op === "<<<") input = value + "\n";
      if ((!redir.N || redir.N.Value === "0") && redir.Op.startsWith("<")) stdin = input;
    }
    const output = stmt.Cmd && command(stmt.Cmd, s, stdin, successOnly);
    depth--;
    return output;
  }

  function list(stmts: Stmt[] | undefined, s: Scope, stdin?: string): string | undefined {
    if (stmts?.length === 1) return statement(stmts[0], s, stdin);
    for (const stmt of stmts ?? []) {
      if (finding?.level === "deny") break;
      statement(stmt, s, stdin);
    }
  }

  const root = fresh(cwd, runtime);
  try {
    if (typeof source === "string") {
      // No shell constructs, assignments or expansions in these ordinary calls.
      // Still visit them so adding a new classifier never requires changing the hint.
      if (source.length < 4096 && /^[ \t]*[\w./-]+(?:[ \t]+[\w./,:=-]+)*[ \t]*$/.test(source) && !hint.test(source)) {
        run(source.trim().split(/[ \t]+/), root);
      } else script(source, root);
    } else {
      let size = 0;
      for (const arg of source) if ((size += arg.length + 1) > maxLength) throw limit;
      run(source, root);
    }
  } catch (error) {
    if (error === unavailable) {
      if (scope) scope.eligible = false;
      finding = strongest(finding, { level: "ask", rule: "shell-parser-unavailable", reason: "Shell parser unavailable; cannot rule out infrastructure changes" });
    } else {
      if (error !== limit && !(error instanceof RangeError)) throw error;
      uncertain("shell-limit", "Possible infrastructure command exceeds shell analysis limits");
    }
  }
  return finding;
}
