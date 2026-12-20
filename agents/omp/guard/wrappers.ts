import { basename, resolve } from "node:path";
import type { Command } from "./policy.ts";

// Wrapper options end at the first operand. A general CLI flag parser would
// eat the wrapped command's own flags (notably its target).
const wrappers: Record<string, string> = {
  command: "", exec: "-a", nohup: "", builtin: "",
  env: "-u --unset -C --chdir -S --split-string -a --argv0",
  sudo: "-u --user -g --group -C --close-from -h --host -p --prompt -r --role -t --type -U --other-user -D --chdir -R --chroot -T --command-timeout",
  timeout: "-k --kill-after -s --signal", nice: "-n --adjustment",
  time: "-f --format -o --output", caffeinate: "-t -w",
  ionice: "-c --class -n --classdata -p --pid -P --pgid -u --uid",
  stdbuf: "-i --input -o --output -e --error",
  xargs: "-I -n --max-args -P --max-procs -L --max-lines -d --delimiter -E --eof -J -s --max-chars -a --arg-file -R -S --process-slot-var",
};

function operands(argv: string[], at: number, values: string, option?: (name: string, value: string) => void): number {
  const flags = values.split(" ");
  while (argv[at]?.startsWith("-") && argv[at] !== "-") {
    const token = argv[at++];
    if (token === "--") break;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq < 0 ? token : token.slice(0, eq);
      const value = eq >= 0 ? token.slice(eq + 1) : flags.includes(name) ? argv[at++] ?? "" : "";
      option?.(name, value);
      continue;
    }
    for (let i = 1; i < token.length; i++) {
      const name = `-${token[i]}`;
      if (flags.includes(name)) {
        const value = token.slice(i + 1) || (argv[at++] ?? "");
        option?.(name, value);
        break;
      }
      option?.(name, "");
    }
  }
  return at;
}

// uv run forwards the command's own arguments verbatim. Only cross options
// whose arity we know; e.g. --module and --script select other execution modes.
export function uvRun(argv: string[], at: number): number | undefined {
  if (argv[at + 1] !== "run") return;
  for (let i = at + 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") return i + 1;
    if (!arg.startsWith("-")) return i;
    if (/^(?:--offline|--no-project|--no-config|--isolated|--no-sync|--locked|--frozen|-q|--quiet|-v|--verbose)$/.test(arg)) continue;
    if (!/^(?:-p|--python|--project|--with|--with-requirements)(?:=|$)/.test(arg)) return;
    if (!arg.includes("=")) i++;
  }
}

// Inline inspection and argv uncertainty must agree on where code ends.
// An unfamiliar flag doesn't prevent finding inline code, but its operand
// could be mistaken for a script, so don't certify a filename after it.
export function interpreter(tool: string, args: string[], stdin?: string, start = 0) {
  const python = /^(?:python|pypy)(?:[23](?:\.\d+)?)?$/.test(tool);
  if (!python && !/^(?:node(?:js)?|bun)$/.test(tool)) return;
  let known = true;
  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-") return { code: stdin };
    if (arg === "--") {
      if (i + 1 === args.length || args[i + 1] === "-") return { code: stdin };
      return known ? { file: i + 1 } : undefined;
    }
    if (!arg.startsWith("-")) return known ? { file: i } : undefined;
    if (python) {
      const inline = /^-[bBdEhiIOPqRsStuvVx]*c([\s\S]*)$/.exec(arg);
      if (inline) return { code: inline[1] || args[i + 1] };
      if (/^-[bBdEhiIOPqRsStuvVx]*m/.test(arg)) return;
      if (/^(?:-W|-X|--check-hash-based-pycs)$/.test(arg)) i++;
      else if (!/^-[bBdEhiIOPqRsStuvVx]+$/.test(arg)) known = false;
    } else {
      if (/^(?:-e|-p|-pe|--eval|--print)$/.test(arg)) return { code: args[i + 1] };
      if (/^--(?:eval|print)=/.test(arg)) return { code: arg.slice(arg.indexOf("=") + 1) };
      if (/^(?:-r|--require|--import|--loader|--experimental-loader|--input-type|--env-file)$/.test(arg)) i++;
      else if (!/^(?:--no-warnings|--enable-source-maps|--experimental-strip-types|--strip-types)$/.test(arg)) known = false;
    }
  }
  return { code: stdin };
}

export function unwrap(argv: string[], base: Omit<Command, "tool" | "args">) {
  const cmd: Command = { ...base, tool: "", args: [] };
  let at = 0, external = false, batch = false;
  while (at < argv.length) {
    const tool = basename(argv[at]);
    if (tool === "uv") {
      const command = uvRun(argv, at);
      if (command === undefined) break;
      external = true;
      at = command;
      continue;
    }
    if (tool === "direnv" && argv[at + 1] === "exec") {
      external = true;
      at += 3;
      continue;
    }
    if (!Object.hasOwn(wrappers, tool)) break;
    const flags = wrappers[tool];
    let lookup = false, otherInput = false;
    let split: string | undefined, replace: string | undefined;
    const next = operands(argv, at + 1, flags, (name, value) => {
      if (tool === "command" && (name === "-v" || name === "-V")) lookup = true;
      if (tool === "xargs") {
        if (name === "-I" || name === "-J" || name === "-i" || name === "--replace") replace = value || "{}";
        if (name === "-a" || name === "--arg-file" || name === "-d" || name === "--delimiter") otherInput = true;
      }
      if ((tool === "sudo" && (name === "-D" || name === "--chdir")) ||
          (tool === "env" && (name === "-C" || name === "--chdir"))) cmd.cwd = resolve(cmd.cwd, value);
      if ((tool === "exec" && name === "-c") || (tool === "env" && (name === "-i" || name === "--ignore-environment"))) {
        cmd.env = {};
        cmd.clearEnv = true;
      }
      if (tool === "env" && (name === "-u" || name === "--unset")) {
        cmd.unsetVars = [...(cmd.unsetVars ?? []), value];
        cmd.env = { ...cmd.env };
        delete cmd.env[value];
      }
      if (tool === "env" && (name === "-S" || name === "--split-string")) split = value;
    });
    if (lookup) break;
    if (tool !== "command" && tool !== "builtin") external = true;
    at = next;
    if (tool === "env" && argv[at] === "-") {
      at++;
      cmd.env = {};
      cmd.clearEnv = true;
    }
    if (split !== undefined) {
      // Only -S's operand needs tokenization. Preserve every following argv element.
      const tail = argv.slice(at).map(arg => `'${arg.replaceAll("'", "'\\''")}'`);
      return { cmd, wrapped: true, external, batch, split: ["env", split, ...tail].join(" ") };
    }
    if (tool === "env" || tool === "sudo") {
      while (at < argv.length && /^[a-zA-Z_]\w*=/.test(argv[at])) {
        const arg = argv[at++], eq = arg.indexOf("=");
        cmd.env = { ...cmd.env, [arg.slice(0, eq)]: arg.slice(eq + 1) };
      }
    }
    if (tool === "timeout") at++; // duration
    if (tool === "xargs") {
      // -n1 and -I limit each invocation, not the number of invocations.
      // Only expand a short, unambiguous literal, never an arbitrary stream.
      const item = !otherInput && cmd.stdin?.match(/^([\w./:-]{1,512})[\n\0]?$/)?.[1];
      cmd.stdin = undefined;
      if (!item) batch = true;
      else if (at < argv.length) {
        if (!replace) argv = [...argv, item];
        else if (argv.includes(replace, at)) argv = argv.map((arg, i) => i >= at && arg === replace ? item : arg);
      }
    }
  }
  cmd.tool = basename(argv[at] ?? "");
  cmd.args = argv.slice(at + 1);
  return { cmd, wrapped: at !== 0, external, batch };
}

export function shellScript({ tool, args, stdin }: Command) {
  if (tool === "eval") return { mode: "eval", source: args.join(" "), stdin };
  if (tool === "ssh") {
    const host = operands(args, 0, "-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -P -p -Q -R -S -W -w");
    if (host + 1 < args.length) return { mode: "remote", source: args.slice(host + 1).join(" "), stdin };
    if (stdin !== undefined) return { mode: "remote", source: stdin };
  }
  if (!/^(?:bash|dash|sh|zsh|ksh|ash)$/.test(tool)) return;
  let command = false, fromStdin = false;
  const at = operands(args, 0, "-o -O --rcfile --init-file", name => {
    if (name === "-c") command = true;
    if (name === "-s") fromStdin = true;
  });
  if (command && at < args.length) return { mode: "shell", source: args[at], params: args.slice(at + 1), stdin };
  if (stdin !== undefined && (fromStdin || at === args.length || args[at] === "-" || args[at] === "/dev/stdin")) {
    return { mode: "shell", source: stdin, params: [tool, ...args.slice(at)] };
  }
}
