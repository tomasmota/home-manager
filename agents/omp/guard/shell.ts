import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { strongest, type Command, type Finding, type ReviewScope, type Runtime } from "./policy.ts";
import { interpreter, shellScript, unwrap } from "./wrappers.ts";

// mvdan/sh typed JSON tags only interface fields. Empty fields are omitted.
type Lit = { Value: string };
type Word = { Parts?: Part[] };
type Part = Word & {
  Type: string; Value?: string; Dollar?: unknown; Stmts?: Stmt[]; Param?: Lit;
  Exp?: { Op: string; Word?: Word }; Index?: unknown; Repl?: unknown; Slice?: unknown; Excl?: boolean; Length?: boolean;
};
type Assign = { Name?: Lit; Value?: Word; Append?: boolean; Naked?: boolean; Array?: unknown; Index?: unknown };
type Branch = { Cond?: Stmt[]; Then?: Stmt[]; Else?: Branch };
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
  | { Type: "ArithmCmd" | "TestClause" | "LetClause" };
type Stmt = { Cmd?: Node; Background?: boolean; Redirs?: { Op: string; N?: Lit; Word: Word; Hdoc?: Word }[] };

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
const hint = /\b(?:kubectl|k|ks|kn|knettool|helm(?:file)?|flux|argocd|gcloud|gsutil|bq|googleapis\.com|tofu|terraform|terragrunt|tf\w*|KUBECONFIG|CLOUDSDK_\w+)\b|--(?:kube-)?(?:context|project|configuration)\b/;
function possibleInfra(text: string) {
  return hint.test(text) || (/[\\'"`]/.test(text) && hint.test(text.replace(/\\\r?\n|[\\'"`]/g, "")));
}

// No finding can mean either a classified read or a command outside the
// guard's remit. Only the former and known inert helpers can share a review.
const classified = /^(?:kubectl|k|ks|kn|knettool|helmfile|helm|flux|argocd|gcloud|gsutil|curl|bq|terraform|tofu|terragrunt|tfi|tfp|tfpt|tfs|tfv|tfa|tfat|tfd|tfu)$/;
const helpers = /^(?::|true|false|echo|pwd|test|\[|set|shift|wait|break|continue|return|exit|cd|pushd|popd|sleep|cat|wc|head|tail|grep|egrep|fgrep|cut|tr)$/;

function understood({ tool, args, stdin }: Command): boolean {
  if (classified.test(tool) || helpers.test(tool)) return true;
  if (tool === "printf") return !args[0]?.startsWith("-v") && !args[0]?.includes("%n");
  if (tool === "jq") return !args.some(arg => /\bsystem\s*\(|^(?:-\w*f|--from-file)/.test(arg));
  if (tool === "sort" || tool === "uniq") return args.every(arg => /^-[bcdfginru]+$/.test(arg));
  // Inline code is visited by guard.ts; a filename or preload is not.
  return interpreter(tool, args, stdin)?.code !== undefined &&
    (!args.length || /^(?:-|-[cep]|-pe|--(?:eval|print)(?:=.*)?)$/.test(args[0]));
}

type Scope = Pick<Command, "cwd" | "env" | "runtime" | "unsetVars" | "clearEnv"> & {
  vars: Map<string, string>; funcs: Map<string, Stmt>; params: string[]; dirs: string[];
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
  if (s.vars.has(name)) return s.vars.get(name)!;
  if (Object.hasOwn(s.env, name)) return s.env[name] ?? dynamic;
  if (!s.clearEnv && !s.unsetVars?.includes(name) && /^(?:HOME|KUBECONFIG|KUBE_CONTEXT|HELM_KUBECONTEXT|TF_WORKSPACE|CLOUDSDK_(?:CORE_PROJECT|ACTIVE_CONFIG_NAME|CONFIG)|GOOGLE_CLOUD_PROJECT|GCLOUD_PROJECT)$/.test(name)) {
    return s.runtime.env[name] ?? dynamic;
  }
  return dynamic;
}

function bind(s: Scope, name: string, value: string, exported = false) {
  s.vars.set(name, value);
  if (exported || Object.hasOwn(s.env, name) || (!s.clearEnv && !s.unsetVars?.includes(name) && Object.hasOwn(s.runtime.env, name))) {
    s.env = { ...s.env, [name]: value };
    if (s.unsetVars?.includes(name)) s.unsetVars = s.unsetVars.filter(key => key !== name);
  }
}

function unset(s: Scope, names: string[]) {
  s.env = { ...s.env };
  for (const name of names) {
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
    if (lookup(s, name) !== lookup(other, name) || s.env[name] !== other.env[name]) bind(s, name, dynamic, exported);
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

  // Bound aggregate expansion too: small functions can repeatedly double "$@".
  function charge(value: string) {
    if ((remaining -= value.length + 1) < 0) throw limit;
  }

  function uncertain(reason: string, text?: string) {
    if (scope) scope.eligible = false;
    if (possibleInfra(text ?? "") || (typeof source === "string" ? possibleInfra(source) : source.some(possibleInfra))) {
      finding = strongest(finding, { level: "ask", reason });
    }
  }

  function script(input: string, s: Scope, stdin?: string) {
    if (input.length > maxLength) throw limit;
    let body = parsed.get(input);
    if (!body) {
      if (parsed.size >= 24) throw limit;
      body = parse(input);
      if (!body) {
        uncertain("Cannot parse a possible infrastructure command safely", input);
        body = [];
      }
      parsed.set(input, body);
    }
    if (depth === 0 && body.length === 1 && !body[0].Redirs?.length) directCall = body[0].Cmd;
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
      if (param?.Type === "ParamExp" && param.Param?.Value === "@" && s.params.length) {
        for (let i = 1; i < s.params.length; i++) {
          charge(s.params[i]);
          result.push(s.params[i]);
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
    for (const item of items) {
      let name = item.Name?.Value;
      let value = word(item.Value, s);
      if (item.Array || item.Index) {
        if (scope) scope.eligible = false;
        substitutions(item.Array ?? item.Index, s);
        value = dynamic;
      }
      if (!name && /^[+-]/.test(value)) {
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

  function run(argv: string[], s: Scope, stdin?: string, direct = false): string | undefined {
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
    if (tool.includes("$")) uncertain("Cannot resolve a possible infrastructure executable", argv.join(" "));
    const nested = split === undefined ? shellScript(cmd) : { mode: "shell", source: split, stdin: cmd.stdin, params: undefined };
    if (scope && scope.eligible !== false && (nested
      ? args.some(arg => /^(?:--(?:rcfile|init-file)(?:=|$)|(?:-o)?(?:Proxy|Local)Command[ =])/.test(arg))
      : !understood(cmd))) scope.eligible = false;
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
    else if (!external && tool === "read") {
      for (const name of args) if (/^[a-zA-Z_]\w*$/.test(name)) bind(s, name, dynamic);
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
        const output = run(argv, call, stdin, direct);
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
      finding = strongest(finding, { level: "ask", reason: "Shell parser unavailable; cannot rule out infrastructure changes" });
    } else {
      if (error !== limit && !(error instanceof RangeError)) throw error;
      uncertain("Possible infrastructure command exceeds shell analysis limits");
    }
  }
  return finding;
}
