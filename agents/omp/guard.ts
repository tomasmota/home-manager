// Static checks for infrastructure commands, not a sandbox. Never run inspected code.
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { cloud } from "./guard/cloud.ts";
import { cluster } from "./guard/cluster.ts";
import { bq } from "./guard/data.ts";
import { inspectEval } from "./guard/eval.ts";
import { cloudHttp } from "./guard/http.ts";
import { iac } from "./guard/iac.ts";
import { decide, strongest, type Command, type Env, type Finding, type Runtime, type RuntimeContext } from "./guard/policy.ts";
import { runtimeFor } from "./guard/runtime.ts";
import { walkShell } from "./guard/shell.ts";

export { environment, type EnvKind, type Finding, type RuntimeContext } from "./guard/policy.ts";

// Stop at the script filename: flags and stdin after it are data, not code.
function inlineScript({ tool, args, stdin }: Command): string | undefined {
  const python = /^(?:python|pypy)(?:[23](?:\.\d+)?)?$/.test(tool);
  if (!python && !/^(?:node(?:js)?|bun)$/.test(tool)) return;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-") return stdin;
    if (arg === "--") return i + 1 === args.length || args[i + 1] === "-" ? stdin : undefined;
    if (!arg.startsWith("-")) return;
    if (python) {
      const inline = /^-[bBdEhiIOPqRsStuvVx]*c([\s\S]*)$/.exec(arg);
      if (inline) return inline[1] || args[i + 1];
      if (/^-[bBdEhiIOPqRsStuvVx]*m/.test(arg)) return;
      if (/^(?:-W|-X|--check-hash-based-pycs)$/.test(arg)) i++;
    } else {
      if (/^(?:-e|-p|-pe|--eval|--print)$/.test(arg)) return args[i + 1];
      if (/^--(?:eval|print)=/.test(arg)) return arg.slice(arg.indexOf("=") + 1);
      if (/^(?:-r|--require|--import|--loader|--experimental-loader|--input-type|--env-file)$/.test(arg)) i++;
    }
  }
  return stdin;
}

function scriptRuntime(cmd: Command): Runtime {
  if (!cmd.clearEnv && !cmd.unsetVars?.length && !Object.keys(cmd.env).length) return cmd.runtime;
  const env: Env = cmd.clearEnv ? {} : { ...cmd.runtime.env };
  for (const key of cmd.unsetVars ?? []) delete env[key];
  return { ...cmd.runtime, env: Object.assign(env, cmd.env) };
}

function inspect(source: string, cwd: string, on: boolean, runtime: Runtime, cell: boolean): Finding | undefined {
  // An eval cell may launch a shell which launches another interpreter. Bound
  // that crossing independently of nesting within either language's parser.
  function script(code: string, dir: string, rt: Runtime, depth: number): Finding | undefined {
    if (depth > 8) return { level: "ask", reason: "Nested scripts are too deep to inspect for infrastructure changes" };
    return inspectEval(code, dir, (command, at = dir) => shell(command, at, rt, depth));
  }

  function shell(command: string | string[], dir: string, rt: Runtime, depth: number): Finding | undefined {
    return walkShell(command, dir, rt, cmd => {
      const code = inlineScript(cmd);
      if (code !== undefined) return script(code, cmd.cwd, scriptRuntime(cmd), depth + 1);
      const intent = cluster(cmd) ?? cloud(cmd) ?? cloudHttp(cmd) ?? bq(cmd) ?? iac(cmd);
      return decide(cmd.tool, intent, on);
    });
  }

  return cell ? script(source, cwd, runtime, 0) : shell(source, cwd, runtime, 0);
}

export function check(line: string, cwd: string, on: boolean, runtimeInput?: RuntimeContext): Finding | undefined {
  return inspect(line, cwd, on, runtimeFor(runtimeInput), false);
}

export function checkEval(code: string, cwd: string, on: boolean, runtimeInput?: RuntimeContext): Finding | undefined {
  return inspect(code, cwd, on, runtimeFor(runtimeInput), true);
}

const ENTRY_TYPE = "dev.tomasmota.guard";
const APPROVAL_TIMEOUT = 120_000;
type Branch = { on: boolean; file?: string };

// Omp rebinds this factory for each child. A child transcript lives below
// <parent-without-.jsonl>/; advisors use the parent's own session manager.
// Share only identified, currently relaxed roots, never a process-wide switch.
const relaxed = new Map<string, Branch>();

function interactive(ctx: ExtensionContext): boolean {
  return ctx.agent.kind === "main" && ctx.hasUI === true && ctx.mode !== "print" && ctx.mode !== "json";
}

function guarded(ctx: ExtensionContext, branch: Branch): boolean {
  if (ctx.agent.kind === "main") return branch.on || branch.file !== ctx.sessionManager.getSessionFile();
  if (!relaxed.size) return true;
  const file = ctx.sessionManager.getSessionFile();
  if (!file) return true;
  if (relaxed.has(file)) return false;
  for (const root of relaxed.keys()) {
    if (root.endsWith(".jsonl") && file.startsWith(`${root.slice(0, -6)}/`)) return false;
  }
  return true;
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function visible(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

async function approveOnce(ui: ExtensionContext["ui"], reason: string, preview: string): Promise<boolean> {
  const title = "Guard: allow this infrastructure change once?";
  // The host may submit the current form values on timeout. Also bound hosts
  // that never answer a dialog or ignore its configured countdown.
  const controller = new AbortController();
  const expired = Promise.withResolvers<boolean>();
  const cancel = () => {
    expired.resolve(false);
    controller.abort();
  };
  const timer = setTimeout(cancel, APPROVAL_TIMEOUT);
  const options = { signal: controller.signal, timeout: APPROVAL_TIMEOUT, onTimeout: cancel };
  try {
    const answer = ui.formDialog
      ? ui.formDialog(`<form>
    <h2>${title}</h2>
    <p>${escapeHtml(reason)}</p>
    <pre>${escapeHtml(preview)}</pre>
    <label><input type="radio" name="decision" value="reject" checked> Reject</label>
    <label><input type="radio" name="decision" value="approve"> Approve once</label>
  </form>`, options).then(result => result?.data?.decision === "approve" && (result.timedOut === undefined || result.timedOut === false))
      : ui.confirm(title, `${reason}\n\n${preview}`, { ...options, initialIndex: 1 }).then(yes => yes === true);
    return await Promise.race([expired.promise, answer]) && !controller.signal.aborted;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function block(reason: string) {
  return { block: true, reason: `Guard: ${reason}` };
}

export default function guard(pi: ExtensionAPI): void {
  let branch: Branch = { on: true };

  const detach = () => {
    if (branch.file && relaxed.get(branch.file) === branch) relaxed.delete(branch.file);
    branch = { on: true };
  };
  const publish = (ctx: ExtensionContext, on: boolean) => {
    branch = { on, file: ctx.sessionManager.getSessionFile() };
    if (branch.file) {
      if (on) relaxed.delete(branch.file);
      else relaxed.set(branch.file, branch);
    }
    if (ctx.hasUI) ctx.ui.setStatus("guard", on ? undefined : "guard off");
  };
  const restore = (ctx: ExtensionContext, fresh = false) => {
    if (ctx.agent.kind !== "main") return;
    detach();
    const saved = fresh ? undefined : ctx.sessionManager.getBranch().findLast(
      entry => entry.type === "custom" && entry.customType === ENTRY_TYPE,
    );
    publish(ctx, saved?.type !== "custom" || (saved.data as { on?: unknown } | undefined)?.on !== false);
  };
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_switch", (event, ctx) => restore(ctx, event.reason === "new"));
  pi.on("session_branch", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_clear", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", detach);

  pi.registerCommand("guard", {
    description: "Infrastructure guard for this session: /guard [on|off]",
    getArgumentCompletions: prefix => {
      const choices = [
        { value: "on", label: "on", description: "Ask before dev/playground IaC and destructive changes" },
        { value: "off", label: "off", description: "Relax only explicit dev/playground IaC and destructive changes" },
      ].filter(item => item.value.startsWith(prefix.trim().toLowerCase()));
      return choices.length ? choices : null;
    },
    handler: async (args, ctx) => {
      if (!interactive(ctx)) return;
      const choice = args.trim().toLowerCase();
      if (choice && choice !== "on" && choice !== "off") {
        ctx.ui.notify("Usage: /guard [on|off]", "error");
        return;
      }
      if (choice && (choice === "on") !== branch.on) {
        const on = choice === "on";
        pi.appendEntry(ENTRY_TYPE, { on });
        detach();
        publish(ctx, on);
      }
      ctx.ui.notify(branch.on
        ? "Guard on: dev/playground IaC and destructive changes also require approval."
        : "Guard off for this session: only explicit dev/playground IaC and destructive changes are relaxed.", "info");
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    const tool = event.toolName;
    if (tool !== "bash" && tool !== "eval") return;
    try {
      const input = event.input as { command?: unknown; code?: unknown; cwd?: unknown } | null;
      const source = tool === "bash" ? input?.command : input?.code;
      const dir = input?.cwd;
      if (typeof source !== "string" || !source.trim() || source.includes("\0") ||
          typeof ctx.cwd !== "string" || !ctx.cwd ||
          (dir !== undefined && (typeof dir !== "string" || dir.includes("\0") || dir.includes("://")))) {
        return block(`denied: invalid ${tool} input`);
      }
      const current = branch;
      const on = guarded(ctx, current);
      const run = tool === "bash" ? check : checkEval;
      let finding = run(source, ctx.cwd, on);
      // Omp normally runs in the session directory. A supplied cwd must not
      // conceal a production operation on a host that ignores that field.
      const cwd = dir ? resolve(ctx.cwd, dir.replace(/^~(?=\/|$)/, () => homedir())) : ctx.cwd;
      if (cwd !== ctx.cwd && finding?.level !== "deny") finding = strongest(finding, run(source, cwd, on));
      if (!finding) return;
      if (finding.level === "deny") return block(`denied: ${finding.reason}. Do not retry or work around this.`);
      if (!interactive(ctx)) return block(`approval required: ${finding.reason}`);
      const where = cwd === ctx.cwd ? cwd : `${cwd} (session: ${ctx.cwd})`;
      const approved = await approveOnce(ctx.ui, finding.reason, visible(`${tool} in ${where}\n${source}`));
      if (!approved || current !== branch || !interactive(ctx)) {
        return block("not approved: this call needs an explicit one-time decision.");
      }
    } catch {
      return block(`denied: could not safely inspect the ${tool} call`);
    }
  });
}
