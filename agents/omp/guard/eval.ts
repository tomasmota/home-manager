import { basename, resolve } from "node:path";
import { strongest, type Finding, type ReviewScope } from "./policy.ts";
import { interpreter, uvRun } from "./wrappers.ts";

// Group delimiters once. Only calls, not arbitrary strings that resemble commands,
// are execution sites. Interpolations have their own tokens (including nested calls).
type Token = { key: string; body?: Token[]; parts?: (string | Token[])[]; raw?: string[]; indented?: boolean };
const limit = Symbol("analysis limit");

function tokenize(code: string, scope?: ReviewScope): Token[] {
  const atom = /[^\S\n]+|\\\r?\n|#.*|\/\/.*|\/\*|[frbu]{0,2}("""|'''|["'`])|[\w$]+|\.\.\.|\*\*|\?\.|===?|!==?|\?\?=|\|\|=|&&=|[<>=!+\-*/%|&?]=|[\s\S]/iy;
  if (code.length > 256 * 1024) throw limit;
  let i = 0, remaining = 32768;
  function scan(end: string, depth: number): Token[] {
    if (depth > 40) throw limit;
    const result: Token[] = [];
    let lineStart = i;
    while (i < code.length) {
      if (--remaining < 0) throw limit;
      atom.lastIndex = i;
      const [key, quote] = atom.exec(code)!;
      i = atom.lastIndex;
      if (key === end) return result;
      // Preserve the best-effort scan for denials even on malformed input.
      if (scope && (key === ")" || key === "]" || key === "}")) scope.eligible = false;
      // The Python runner hands ! lines and %%bash bodies directly to a shell.
      // Consume the payload here, outside strings/comments, before lexing its quotes.
      if (depth === 0 && (key === "!" || key === "%")) {
        const start = !result.length || result.at(-1)?.key === "\n";
        const assignment = result.at(-1)?.key === "=" && /^[ \t]*[A-Za-z_][\w.[\], \t]*=[ \t]*$/.test(code.slice(lineStart, i - 1));
        const bash = start && key === "%" && /^%[ \t]*bash(?:\s|$)/.test(code.slice(i));
        if (bash || (key === "!" && (start || assignment))) {
          let eol = code.indexOf("\n", i);
          while (!bash && !assignment && eol >= 0 && code[eol - (code[eol - 1] === "\r" ? 2 : 1)] === "\\") {
            eol = code.indexOf("\n", eol + 1);
          }
          if (eol < 0) eol = code.length;
          const cmd = bash ? code.slice(eol + 1) : code.slice(i, eol).replaceAll(/\\\r?\n/g, "").trim();
          // The same inspector sees JS. Leave !ready, !fn(...), !await sh(...) etc. to it.
          const unary = /^(?:await\b|typeof\b|new\b|[({`]|[\w$?.]+\s*(?:\(|\[|[!=]=|(?:;|&&|\|\||\?)\s*(?:await\b|[!'"`(\[]|[\w$.]+\s*[(`])))/.test(cmd) ||
            (/^[\w$.?]+;?$/.test(cmd) && !infra.test(cmd));
          if (bash || !unary) {
            result.push({ key: "__omp_shell" }, { key: "(", body: [{ key: '"', parts: [cmd] }] });
            i = bash ? code.length : eol;
            continue;
          }
        }
      }
      if (key === "/*") {
        const close = code.indexOf("*/", i);
        if (scope && close < 0) scope.eligible = false;
        i = close < 0 ? code.length : close + 2;
      } else if (quote) {
        const parts: (string | Token[])[] = [];
        const formatted = /f/i.test(key), raw = /r/i.test(key);
        const chunks = quote === "`" ? [] as string[] : undefined;
        let chunk = "", from = i;
        while (i < code.length && !code.startsWith(quote, i)) {
          if (code[i] === "\\") {
            const escaped = code[++i] ?? "";
            i++;
            if (raw) chunk += `\\${escaped}`;
            else if (escaped === "x" || escaped === "u") {
              const width = escaped === "x" ? 2 : 4;
              const hex = code.slice(i, i + width);
              if (hex.length === width && /^[\da-f]+$/i.test(hex)) {
                chunk += String.fromCharCode(parseInt(hex, 16));
                i += width;
              } else chunk += escaped;
            } else chunk += escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped === "r" ? "\r" : escaped === "\n" ? "" : escaped;
          } else if (formatted && (code.startsWith("{{", i) || code.startsWith("}}", i))) {
            chunk += code[i];
            i += 2;
          } else if ((formatted && code[i] === "{") || (quote === "`" && code.startsWith("${", i))) {
            chunks?.push(code.slice(from, i));
            i += formatted ? 1 : 2;
            parts.push(chunk, scan("}", depth + 1));
            from = i;
            chunk = "";
          } else chunk += code[i++];
        }
        if (scope && i >= code.length) scope.eligible = false;
        chunks?.push(code.slice(from, i));
        i += quote.length;
        parts.push(chunk);
        result.push({ key: quote, parts, raw: chunks });
      } else if (key === "(" || key === "[" || key === "{") {
        result.push({ key, body: scan(key === "(" ? ")" : key === "[" ? "]" : "}", depth + 1) });
      } else if (key === "\n") {
        result.push({ key });
        lineStart = i;
      } else if (!/^(?:\s|#|\/\/|\\\r?\n)/.test(key)) {
        const indented = i - key.length > lineStart && (!result.length || result.at(-1)?.key === "\n");
        result.push(indented ? { key, indented } : { key });
      }
    }
    if (scope && end) scope.eligible = false;
    return result;
  }
  return scan("", 0);
}

function split(tokens: Token[], separator: string): Token[][] {
  const groups: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    if (token.key === separator || (separator === ";" && token.key === "\n")) {
      if (current.length) groups.push(current);
      current = [];
    } else if (token.key !== "\n") current.push(token);
  }
  if (current.length) groups.push(current);
  return groups;
}

type Fields = Map<string, Value>;
type Value = string | string[] | Fields;
const unknown = "$__eval_arg", opaque = "$__eval_infra", spreadArg = "$__eval_spread", inherited = "\0";
const infra = /\b(?:kubectl|k|ks|kn|knettool|helmfile|helm|gcloud|gsutil|bq|terraform|tofu|terragrunt|flux|argocd|tfi|tfa|tfat|tfd|tfu)\b|--(?:kube-context|context|project|configuration)\b|gs:\/\/|\.googleapis\.com\b/;
const kubeData = /^(?:--(?:field-selector|selector|sort-by)|-l|(?:--output=|-o=)?(?:jsonpath|jsonpath-as-json|custom-columns))=/;
const envName = /^(?:process\.env|Bun\.env|os\.environ)$/;
const scalar = (v: Value | undefined) => typeof v === "string" ? v : unknown;
const library = (name: string) => name === "bun" ? "Bun" : name.replace(/^node:/, "");
const runnerModule = /^(?:os|subprocess|asyncio|(?:node:)?child_process|bun)$/;
const shell = /^(?:(?:globalThis\.)?sh|__omp_shell|\$|Bun\.\$|os\.(?:system|popen)|asyncio\.create_subprocess_shell|subprocess\.(?:getoutput|getstatusoutput)|(?:child_process\.)?exec(?:Sync)?)$/;
const argv = /^(?:subprocess\.(?:run|call|check_call|check_output|Popen)|Bun\.spawn(?:Sync)?)$/;
const node = /^(?:child_process\.)?(?:spawn|execFile)(?:Sync)?$/;
function executable(name: string) {
  return shell.test(name) || argv.test(name) || node.test(name) || name === "tool.bash" || name === "asyncio.create_subprocess_exec";
}

// Only native argv has a data boundary. In a shell string, trailing text
// can start another command. Nested calls still get their own inspection.
function dataArguments(argv: string[], forwarded?: Token[][]): boolean {
  const uv = basename(argv[0] ?? "") === "uv";
  const at = uv ? uvRun(argv, 0) : 0;
  if (at === undefined || !argv[at]) return false;
  const tool = basename(argv[at]);
  const plain = /^(?:echo|printf|cat|wc|grep|egrep|fgrep)$/.test(tool);
  const end = plain || (uv && tool.endsWith(".py")) ? at : interpreter(tool, argv, undefined, at + 1)?.file;
  if (end === undefined) return false;
  for (let i = 0; i <= end; i++) {
    // At a forwarded call a local binding can shadow any nonliteral prefix.
    if (forwarded && (forwarded[i]?.length !== 1 || forwarded[i][0].parts?.length !== 1)) return false;
    if (argv[i].includes("$__eval_")) {
      // A single interpolated directory plus a fixed script path is one
      // operand, unlike a bare unknown, a spread, or an opaque expression.
      if (plain || i !== end || !argv[i].startsWith(`${unknown}/`) || argv[i].includes("$__eval_", unknown.length)) return false;
    }
  }
  return plain || /\.(?:py|[cm]?[jt]sx?)$/.test(argv[end]);
}

// A local runner may capture output after spawning. Only move inspection to
// its callers when the very first operation forwards the sole parameter
// unchanged, with no options that could affect the command or its target.
function spawnForwarder(line: Token[]): Token | undefined {
  if (line[0].key !== "const" || line[2]?.key !== "=" || !/^[\w$]+$/.test(line[1].key)) return;
  let i = line[3]?.key === "async" ? 4 : 3;
  const param = line[i++];
  if (line[i++]?.key !== "=" || line[i++]?.key !== ">") return;
  const id = param.key === "(" && param.body?.length === 1 ? param.body[0].key : param.key;
  if (!/^[\w$]+$/.test(id)) return;
  const block = line[i]?.key === "{";
  const first = block ? split(line[i].body!, ";")[0] : line.slice(i);
  if (!first) return;
  const start = first[0].key === "const" && first[2]?.key === "=" ? 3 : first[0].key === "return" ? 1 : 0;
  const [base, dot, method, call] = first.slice(start);
  if (base?.key !== "Bun" || dot?.key !== "." || !/^spawn(?:Sync)?$/.test(method?.key) || call?.key !== "(") return;
  const params = split(call.body!, ",");
  if (params[0]?.length !== 1 || params[0][0].key !== id || params.length > 2) return;
  if (params[1]) {
    const [options] = params[1];
    if (params[1].length !== 1 || options.key !== "{") return;
    for (const field of split(options.body!, ",")) {
      if (field.length !== 3 || !/^std(?:in|out|err)$/.test(field[0].key) ||
          field[1].key !== ":" || field[2].parts?.length !== 1) return;
    }
  }
  return call;
}

export function inspectEval(
  code: string,
  cwd: string,
  inspect: (source: string | string[], dir?: string) => Finding | undefined,
  scope?: ReviewScope,
): Finding | undefined {
  const aliases = new Map<string, string>();
  const bindings = new Map<string, Value>();
  const env: Fields = new Map([[inherited, "true"]]);
  let finding: Finding | undefined;
  let budget = 131072 + 8 * code.length, calls = 64;
  let sawInfra = false;
  const runners = new Map<string, { declaration: Token; used: boolean }>();
  const forwarded = new Set<Token>();
  let infraInCell = false;
  const unresolved: Finding = { level: "ask", rule: "eval-unresolved", reason: "eval builds an unresolved infrastructure command" };
  function spend(size: number) {
    budget -= size;
    if (budget < 0) throw limit;
  }
  function record(next: Finding | undefined) {
    if (scope && next === unresolved) scope.eligible = false;
    finding = strongest(finding, next);
  }

  function keyOf(t: Token): string {
    if (!t.parts) return t.key;
    return t.parts.length === 1 ? String(t.parts[0]) : unknown;
  }
  function member(ts: Token[], start = 0) {
    let i = start;
    const base = ts[i++]?.key;
    let name = aliases.get(base) ?? base;
    if (base === "(" && ts[start].body?.length) {
      const inner = ts[start].body!;
      const ref = member(inner, inner[0].key === "await" ? 1 : 0);
      name = ref.end === inner.length ? ref.name : unknown;
    } else if ((base === "require" || base === "import") && ts[i]?.key === "(") {
      const arg = ts[i++].body?.[0];
      name = arg?.parts ? library(keyOf(arg)) : unknown;
    }
    while (i < ts.length) {
      if (ts[i].key === "?." && ts[i + 1]?.key === "(") {
        i++;
        break;
      } else if ((ts[i].key === "." || ts[i].key === "?.") && ts[i + 1]) {
        name += `.${ts[i + 1].key}`;
        i += 2;
      } else if (ts[i].key === "[" && ts[i].body?.length === 1) {
        const field = ts[i++].body![0];
        name += `.${field.parts || /^\d+$/.test(field.key) ? keyOf(field) : scalar(value([field]))}`;
      } else break;
    }
    return { name, end: i };
  }
  function bindNames(module: string, names: Token[]) {
    for (const part of split(names, ",")) {
      const key = part[0].key;
      aliases.set(part[2]?.key ?? key, key === "*" ? module : `${module}.${key}`);
    }
  }
  function imports(ts: Token[]) {
    if (ts[0].key === "from" && ts[2]?.key === "import") {
      if (scope && !runnerModule.test(ts[1].key)) scope.eligible = false;
      bindNames(ts[1].key, ts[3]?.body ?? ts.slice(3));
    } else if (ts[0].key === "import" && ts[1]?.key !== "(") {
      const from = ts.findIndex(t => t.key === "from");
      if (from > 1 && ts[from + 1]?.parts) {
        if (scope && !runnerModule.test(keyOf(ts[from + 1]))) scope.eligible = false;
        const module = library(keyOf(ts[from + 1]));
        for (const item of split(ts.slice(1, from), ",")) {
          if (item[0].body) bindNames(module, item[0].body);
          else aliases.set(item.at(-1)!.key, module);
        }
      } else for (const item of split(ts.slice(1), ",")) {
        if (scope && (!runnerModule.test(item[0].key) || item[1]?.key === ".")) scope.eligible = false;
        if (item[1]?.key === "as" && item[2]) aliases.set(item[2].key, item[0].key);
      }
    }
  }

  function evidence(v: Value | undefined, depth = 0): boolean {
    if (v === undefined) return false;
    if (depth > 40) throw limit;
    spend(typeof v === "string" ? v.length + 1 : 1);
    if (typeof v === "string") return v.includes(opaque) || infra.test(v);
    for (const item of v.values()) if (evidence(item, depth + 1)) return true;
    return false;
  }
  function hints(ts: Token[]): boolean {
    return ts.some(t => evidence(bindings.get(t.key)) ||
      t.parts?.some(p => typeof p === "string" ? evidence(p) : hints(p)) || (t.body && hints(t.body)));
  }
  function template(t: Token, tagged = false, raw = false): string {
    return t.parts!.map((part, i) => {
      if (typeof part === "string") return raw ? t.raw![i / 2] : part;
      const v = value(part);
      if (!tagged) return typeof v === "string" ? v : evidence(v) ? opaque : unknown;
      // The shell tag quotes substitutions. Do not turn interpolated data into shell syntax.
      return (Array.isArray(v) ? v : [scalar(v)]).map(s => `'${s.replaceAll("'", "'\\''")}'`).join(" ");
    }).join("");
  }
  function fields(items: Token[][]): Fields {
    const out: Fields = new Map();
    for (const part of items) {
      if (part[0].key === "..." || part[0].key === "**") {
        const spread = value(part.slice(1));
        if (spread instanceof Map) for (const [key, v] of spread) out.set(key, v);
      } else {
        const key = keyOf(part[0]);
        out.set(key, value(part.length === 1 ? part : part.slice(2)));
      }
    }
    return out;
  }
  function list(items: Token[][]): string[] {
    const out: string[] = [];
    for (const part of items) {
      const spread = part[0].key === "..." || part[0].key === "*";
      const v = value(spread ? part.slice(1) : part);
      if (spread && Array.isArray(v)) for (const arg of v) out.push(arg);
      else if (typeof v !== "string" || spread) out.push(evidence(v) ? opaque : spreadArg);
      else out.push(v);
    }
    return out;
  }
  // Charge all lookups, including collection elements. A tiny sequence of
  // assignments can otherwise double one referenced string or array each time.
  function bound(v: Value): Value {
    if (Array.isArray(v)) for (const arg of v) spend(arg.length + 1);
    else spend(v instanceof Map ? v.size : v.length);
    return v;
  }
  // Deliberately small constant folder. Unknown operands keep their position;
  // never infer a target from the fallback branch of an arbitrary expression.
  function value(ts: Token[]): Value {
    if (!ts.length) return unknown;
    const first = ts[0];
    if (ts.length === 1) {
      if (first.parts) return template(first);
      if (first.body) {
        const items = split(first.body, ",");
        if (first.key === "{") return fields(items);
        if (first.key === "(" && items.length === 1 && first.body.at(-1)?.key !== ",") return value(items[0]);
        return list(items);
      }
      if (/^(?:true|false|True|False|\d+)$/.test(first.key)) return first.key;
      return bound(bindings.get(first.key) ?? unknown);
    }
    if (ts.every(t => t.parts)) return ts.map(t => template(t)).join("");
    if (ts.some(t => t.key === "+")) {
      const parts = split(ts, "+").map(value);
      if (parts.every(Array.isArray)) return parts.flat();
      return parts.map(p => typeof p === "string" ? p : evidence(p) ? opaque : unknown).join("");
    }
    if ((ts.length === 2 && ts[1].key === "[") || (ts.length === 3 && ts[1].key === ".")) {
      const base = value([first]);
      const key = ts.length === 2 ? scalar(value(ts[1].body!)) : ts[2].key;
      if (Array.isArray(base) && /^\d+$/.test(key) && Number(key) < base.length) return base[Number(key)];
      if (base instanceof Map && base.has(key)) return bound(base.get(key)!);
    }
    const { name, end } = member(ts);
    if (end === ts.length && envName.test(name)) return env;
    if (name === "shlex.split" && end + 1 === ts.length && ts[end]?.body) return value(split(ts[end].body!, ",")[0] ?? []);
    if (ts.length === 4 && ts[1].key === "." && ts[3].body) {
      if (ts[2].key === "join" && keyOf(first) === " ") {
        const parts = value(ts[3].body);
        if (Array.isArray(parts)) return parts.join(" ");
      } else if (ts[3].body.length === 1 && ts[3].body[0].parts && keyOf(ts[3].body[0]) === " ") {
        const base = value([first]);
        if (ts[2].key === "join" && Array.isArray(base)) return base.join(" ");
        if (ts[2].key === "split" && typeof base === "string" && !base.includes("$__eval_")) return base.split(" ");
      }
    }
    return hints(ts) ? opaque : spreadArg;
  }

  function execute(name: string, call: Token, forwardedArgs?: Token[][]) {
    if (--calls < 0) throw limit;
    const tag = call.key === "`";
    const params = tag ? [] : split(call.body!, ",");
    const keywords = params.filter(part => part[1]?.key === "=");
    const positional = params.filter(part => part[1]?.key !== "=");
    const args: Value[] = tag ? [template(call, true, name === "sh" || name === "globalThis.sh")]
      : name === "asyncio.create_subprocess_exec" ? [list(positional)]
      : positional[0]?.[0].key === "..." || positional[0]?.[0].key === "*" ? list(positional) : positional.map(value);
    const options = args.find(v => v instanceof Map) ?? fields(keywords);
    const first = args[0] ?? options.get("args") ?? options.get("command") ?? options.get("cmd") ?? unknown;
    let source: string | string[];
    if (name === "tool.bash") source = scalar(options.get("command") ?? first);
    else if (node.test(name) && typeof first === "string") {
      const rest = args[1];
      source = [scalar(first), ...(Array.isArray(rest) ? rest : typeof rest === "string" ? [unknown] : [])];
      if (options.has("shell") && options.get("shell") !== "false") source = source.join(" ");
    } else {
      const arg = first instanceof Map ? first.get("cmd") : first;
      source = Array.isArray(arg) ? arg : scalar(arg);
      if (Array.isArray(source) && options.get("shell") === "True") source = source[0] ?? unknown;
    }
    const text = typeof source === "string" ? source : source.join(" ");
    spend(text.length);
    if (scope) {
      // Even unresolved data arguments, callbacks and executable overrides
      // matter for permission to run the *whole* cell without confirmation.
      if (!text || text.includes("$__eval_") || args.some(v => typeof v === "string" && v.includes("$__eval_"))) scope.eligible = false;
      for (const [key, v] of options) {
        if (key === "command" || key === "args" || key === "cmd") continue;
        if (typeof v !== "string" || v.includes("$__eval_") ||
            !/^(?:i|cwd|timeout|check|capture_output|text|encoding|stdin|stdout|stderr|shell)$/.test(key) ||
            (key === "shell" && !/^(?:true|false)$/i.test(v))) scope.eligible = false;
      }
    }
    const head = typeof source === "string" ? source.trimStart().split(/\s+/, 1)[0] : source[0];
    const suspected = infra.test(text);
    sawInfra ||= suspected;
    // A computed kubectl selector or output format within one argv element
    // cannot supply another flag. Spreads and shell strings still can.
    const uncertainArgs = suspected && text.includes(spreadArg) &&
      (!Array.isArray(source) || (head !== "kubectl" && head !== "k") ||
        source.some(arg => arg.includes(spreadArg) && !kubeData.test(arg)));
    const uncertainHead = head?.includes("$__eval_") && (suspected || infraInCell || (tag ? hints([call]) : hints(positional[0] ?? [])));
    if (uncertainHead) record(unresolved);
    else if (text.includes(opaque) || uncertainArgs || forwardedArgs) {
      const viaShell = options.has("shell") && !/^(?:false|False)$/.test(scalar(options.get("shell")));
      if (viaShell || !Array.isArray(source) || !dataArguments(source, forwardedArgs)) record(unresolved);
    }
    if (finding?.level === "deny") return;
    const child = options.get("env");
    const vars = child instanceof Map ? child : env;
    if (vars.size !== 1 || !vars.has(inherited)) {
      const prefix = ["env"];
      if (!vars.has(inherited)) prefix.push("-i");
      for (const [k, v] of vars) if (k !== inherited) prefix.push(`${k}=${scalar(v)}`);
      source = prefix.concat(typeof source === "string" ? ["sh", "-c", source] : source);
    }
    const dir = options.get("cwd");
    record(inspect(source, dir === undefined ? cwd : resolve(cwd, scalar(dir))));
  }

  function visit(tokens: Token[], statements = false, nested = false) {
    for (const line of split(tokens, ";")) {
      if (finding?.level === "deny") return;
      if (statements) imports(line);
      for (const ts of split(line, ",")) {
        // A call (including computed members and tagged templates) is opaque
        // unless its callee was resolved below. Still visit every argument.
        let inspected: Token | undefined;
        for (let i = 0; i < ts.length; i++) {
          const t = ts[i];
          if (scope && (t.key === "(" || t.key === "`") && t !== inspected && (i > 0 || statements)) {
            const prev = ts[i - 1]?.key;
            const load = (prev === "require" || prev === "import") && t.body?.length === 1 &&
              t.body[0].parts && runnerModule.test(keyOf(t.body[0]));
            if (!load && prev !== "=" && prev !== ":") scope.eligible = false;
          }
          if (scope && /^(?:new|class|function|def|del|delete|\.\.\.|\*\*)$/.test(t.key)) scope.eligible = false;
          if (t.body) visit(t.body, t.key === "{", true);
          if (t.parts) for (const p of t.parts) if (typeof p !== "string") visit(p);
          const runner = runners.get(t.key);
          if (runner && t !== runner.declaration) {
            const call = ts[i + 1];
            const args = call?.key === "(" ? call.body! : [];
            if (args.length === 1 && args[0].key === "[" && ts[i - 1]?.key !== "." && ts[i - 1]?.key !== "?.") {
              runner.used = true;
              // A nested caller may shadow outer bindings. Only trust literals,
              // unbound names (kept unknown), and fixed kubectl data arguments.
              const items = split(args[0].body!, ",");
              const kube = items.length && /^(?:kubectl|k)$/.test(keyOf(items[0][0]));
              const uncertain = infraInCell && items.some(([arg, extra]) =>
                extra || (arg.parts ? arg.parts.length !== 1 && !(kube && kubeData.test(String(arg.parts[0])))
                                    : arg.body || bindings.has(arg.key)));
              execute("Bun.spawn", call, uncertain ? items : undefined);
            } else if (infraInCell) record(unresolved);
          }
          if (ts[i - 1]?.key === "." || ts[i - 1]?.key === "?.") continue;
          if (!/^[\w$]+$/.test(t.key) && t.key !== "{" && !(t.key === "(" && /^(?:\.|\(|`)$/.test(ts[i + 1]?.key))) continue;
          const { name, end } = member(ts, i);
          const next = ts[end];
          const assign = /^(?:=|[+\-*/%|&?]=|\?\?=|\|\|=|&&=)$/.test(next?.key ?? "");
          const remove = ts[i - 1]?.key === "delete" || ts[i - 1]?.key === "del";
          const dot = name.lastIndexOf(".");
          const parent = name.slice(0, dot), field = name.slice(dot + 1);
          if (scope && assign && (end > i + 1 || ts[end + 1]?.key === ">")) scope.eligible = false;
          if (assign) spend(ts.length - end);
          if (envName.test(name) && end > i + 1 && (assign || remove)) {
            const replacement = remove ? undefined : value(ts.slice(end + 1));
            if (replacement !== env) {
              env.clear();
              if (replacement instanceof Map) for (const [k, v] of replacement) env.set(k, v);
            }
          } else if (envName.test(parent) && (assign || remove)) {
            if (remove) env.delete(field);
            else env.set(field, value(ts.slice(end + 1)));
          } else if (assign && end > i + 1 && bindings.has(t.key)) {
            const base = value([t]);
            const rhs = value(ts.slice(end + 1));
            const uncertain = nested || i !== 0 || t.indented || next.key !== "=";
            if (Array.isArray(base)) {
              if (!uncertain && /^\d+$/.test(field) && Number(field) < base.length) base[Number(field)] = scalar(rhs);
              else {
                const marker = evidence(base) || evidence(rhs) ? opaque : spreadArg;
                base.length = 0;
                base.push(marker);
              }
            } else if (base instanceof Map) {
              base.set(field, uncertain ? evidence(base.get(field)) || evidence(rhs) ? opaque : unknown : rhs);
            }
          } else if (statements && assign && end === i + 1) {
            const rhs = ts.slice(end + 1 + Number(ts[end + 1]?.key === "await"));
            const ref = member(rhs);
            if (t.key === "{") bindNames(ref.name, t.body!);
            else {
              const alias = executable(ref.name) || envName.test(ref.name) || /^(?:os|subprocess|asyncio|Bun|child_process|tool|process|shlex)$/.test(ref.name);
              if (ref.end === rhs.length && alias) aliases.set(t.key, ref.name);
              else aliases.delete(t.key);
              const prior = bindings.get(t.key);
              let assigned = value(rhs);
              const conditional = nested || t.indented || (i !== 0 && !/^(?:let|const|var)$/.test(ts[i - 1].key));
              if (next.key === "+=" && typeof prior === "string" && typeof assigned === "string") {
                spend(prior.length);
                assigned = prior + assigned;
              } else if (next.key !== "=") assigned = evidence(assigned) ? opaque : unknown;
              // Neither a runtime reassignment nor the last arm of a conditional
              // proves that a previously observed infrastructure command is safe.
              if (prior !== undefined && conditional && prior !== assigned) {
                assigned = evidence(prior) || evidence(assigned) ? opaque : unknown;
              } else if (typeof assigned === "string" && assigned.includes("$__eval_") && evidence(prior)) {
                assigned = opaque;
              }
              bindings.set(t.key, assigned);
            }
          }
          if (next?.key !== "(" && next?.key !== "`") continue;
          if (executable(name)) {
            inspected = next;
            if (scope && bindings.has(t.key) && !aliases.has(t.key)) scope.eligible = false;
            if (!forwarded.has(next)) execute(name, next);
          } else if (scope && next.body && /^(?:print|console\.(?:log|info|warn|error))$/.test(name) && !bindings.has(t.key) &&
                     !next.body.some(t => t.key === "file")) {
            inspected = next;
          } else if (next.body && /^(?:push|append|extend|splice|unshift|pop|shift|reverse|sort)$/.test(field) && Array.isArray(bindings.get(parent))) {
            const base = value([t]) as string[];
            const items = split(next.body, ",");
            if (!nested && i === 0 && !t.indented && (field === "push" || field === "append")) {
              for (const arg of list(items)) base.push(arg);
            } else {
              const marker = evidence(base) || hints(next.body) ? opaque : spreadArg;
              base.length = 0;
              base.push(marker);
            }
          } else if (next.body && (envName.test(parent) || name === "Object.assign" || name === "os.putenv" || name === "os.unsetenv" || name === "env")) {
            const params = split(next.body, ",");
            if (field === "clear") {
              env.clear();
            } else if (field === "pop" || name === "os.putenv" || name === "os.unsetenv" || (name === "env" && params.length > 1)) {
              const key = scalar(value(params[0] ?? []));
              if (name === "os.putenv" || name === "env") env.set(key, value(params[1] ?? []));
              else env.delete(key);
            } else if (field === "update" || (name === "Object.assign" && envName.test(member(params[0] ?? []).name))) {
              for (const p of params.slice(name === "Object.assign" ? 1 : 0)) {
                const changes = p[1]?.key === "=" ? fields([p]) : value(p);
                if (changes instanceof Map) for (const [k, v] of changes) env.set(k, v);
              }
            }
          }
        }
      }
    }
  }
  try {
    const tokens = tokenize(code, scope);
    infraInCell = infra.test(code);
    if (code.includes("Bun") && code.includes("spawn")) {
      for (const line of split(tokens, ";")) {
        const call = spawnForwarder(line);
        if (!call) continue;
        runners.set(line[1].key, { declaration: line[1], used: false });
        forwarded.add(call);
      }
    }
    visit(tokens, true);
    if (infraInCell) for (const runner of runners.values()) if (!runner.used) record(unresolved);
  } catch (error) {
    if (error !== limit) throw error;
    if (scope) scope.eligible = false;
    if (sawInfra || infra.test(code)) record({ level: "ask", rule: "eval-limit", reason: "eval exceeds the infrastructure analysis limit" });
  }
  return finding;
}
