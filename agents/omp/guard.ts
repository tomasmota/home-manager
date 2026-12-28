// Classify infrastructure commands statically. Rollout gates use fixed reads,
// never the submitted script. This is not a sandbox.
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { requestApproval } from "./guard/approval.ts";
import { cloud } from "./guard/cloud.ts";
import { cluster } from "./guard/cluster.ts";
import { bq } from "./guard/data.ts";
import { inspectEval } from "./guard/eval.ts";
import { cloudHttp } from "./guard/http.ts";
import { iac } from "./guard/iac.ts";
import {
  decide, environment, strongest, type Command, type Env, type Finding, type Intent, type ReviewScope, type Runtime, type RuntimeContext,
} from "./guard/policy.ts";
import { review, type ReviewInput } from "./guard/review.ts";
import { observations, Rollout, type Observations } from "./guard/rollout.ts";
import { runtimeFor } from "./guard/runtime.ts";
import { walkShell } from "./guard/shell.ts";
import { interpreter } from "./guard/wrappers.ts";

export { environment, type EnvKind, type Finding, type RuntimeContext } from "./guard/policy.ts";

function scriptRuntime(cmd: Command): Runtime {
  if (!cmd.clearEnv && !cmd.unsetVars?.length && !Object.keys(cmd.env).length) return cmd.runtime;
  const env: Env = cmd.clearEnv ? {} : { ...cmd.runtime.env };
  for (const key of cmd.unsetVars ?? []) delete env[key];
  const alternate = cmd.clearEnv || cmd.env.KUBECONFIG !== undefined || cmd.env.HOME !== undefined || cmd.unsetVars?.includes("KUBECONFIG");
  return { ...cmd.runtime, env: Object.assign(env, cmd.env), aiCluster: alternate ? () => undefined : cmd.runtime.aiCluster };
}

// Only the inline patch value vetted by the cluster classifier may contain
// JSON braces or brackets. Substitutions and wildcards still veto the call.
function concreteArgs({ tool, args }: Command): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!/[$*?{}\[\]]/.test(arg)) continue;
    if (/[$*?]/.test(arg) || (tool !== "kubectl" && tool !== "k") || !args.includes("patch")) return false;
    if (/^(?:--patch=|-p=?)\s*[\[{]/.test(arg)) continue;
    if ((args[i - 1] !== "--patch" && args[i - 1] !== "-p") || !/^\s*[\[{]/.test(arg)) return false;
  }
  return true;
}

function inspect(source: string, cwd: string, on: boolean, runtime: Runtime, cell: boolean, scope?: ReviewScope): Finding | undefined {
  let firstPod: Intent | undefined;
  // An eval cell may launch a shell which launches another interpreter. Bound
  // that crossing independently of nesting within either language's parser.
  function script(code: string, dir: string, rt: Runtime, depth: number): Finding | undefined {
    if (depth > 8) {
      if (scope) scope.eligible = false;
      return { level: "ask", reason: "Nested scripts are too deep to inspect for infrastructure changes" };
    }
    return inspectEval(code, dir, (command, at = dir) => shell(command, at, rt, depth), scope);
  }

  function shell(command: string | string[], dir: string, rt: Runtime, depth: number): Finding | undefined {
    return walkShell(command, dir, rt, (cmd, direct) => {
      const code = interpreter(cmd.tool, cmd.args, cmd.stdin)?.code;
      if (code !== undefined) return script(code, cmd.cwd, scriptRuntime(cmd), depth + 1);
      const intent = cluster(cmd) ?? cloud(cmd) ?? cloudHttp(cmd) ?? bq(cmd) ?? iac(cmd);
      // Even a dev deletion that needs no prompt alone vetoes a mixed call.
      // An unclassified curl can write outside the cloud API rules.
      if (scope && scope.eligible !== false && (intent || cmd.tool === "curl")) {
        // Some single-resource deletions are classified as "change". Only
        // positively recognized non-destructive work may default to approval.
        if (!intent?.autoEligible || !(intent.risk === "change" || (cmd.tool === "gcloud" && intent.risk === "ask"))) {
          scope.eligible = false;
        } else if (scope.eligible !== "prompt") {
          const knownTarget = intent.implicit === undefined && !!intent.targets?.length &&
            intent.targets.every(target => /^[\w.-]+$/.test(target) && environment(target) !== "other");
          scope.eligible = knownTarget && concreteArgs(cmd) ? "auto" : "prompt";
        }
      }
      if (intent?.podDelete) {
        // Count across shell statements, loops, nested interpreters and eval
        // calls. A later dev target cannot mask an earlier protected pod.
        if (firstPod || ((cell || depth) && /\b(?:for|while|map|forEach)\b/.test(source))) {
          const bulk = { risk: "destructive", reason: "multiple pod deletions" } as const;
          return strongest(firstPod && decide(cmd.tool, { ...firstPod, ...bulk }, on), decide(cmd.tool, { ...intent, ...bulk }, on));
        }
        firstPod = intent;
      }
      if (intent?.upgrade) {
        if (cell || depth || !direct) return { level: "ask", reason: "submit each GKE upgrade as a separate literal command" };
        const target = environment(intent.upgrade.project);
        if (scope && (target === "prod" || target === "control")) scope.upgrade = intent.upgrade;
      }
      return decide(cmd.tool, intent, on);
    }, scope);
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
type Branch = { on: boolean; file?: string; rollout?: Rollout };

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

function block(reason: string) {
  return { block: true, reason: `Guard: ${reason}` };
}

export default function guard(pi: ExtensionAPI): void {
  installGuard(pi, review);
}

export function installGuard(pi: ExtensionAPI, reviewer: typeof review, io: Observations = observations): void {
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
  pi.on("input", event => { if (event.source === "interactive") branch.rollout = undefined; });
  pi.on("before_agent_start", event => { if (event.reason === "prompt") branch.rollout = undefined; });
  pi.on("agent_end", event => { if (!event.willContinue) branch.rollout = undefined; });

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
      if (choice) branch.rollout = undefined;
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
      const input = event.input as Record<string, unknown> | null;
      const source = tool === "bash" ? input?.command : input?.code;
      const dir = input?.cwd;
      if (typeof source !== "string" || !source.trim() || source.includes("\0") ||
          typeof ctx.cwd !== "string" || !ctx.cwd ||
          (dir !== undefined && (typeof dir !== "string" || dir.includes("\0") || dir.includes("://")))) {
        return block(`denied: invalid ${tool} input`);
      }
      const current = branch;
      const on = guarded(ctx, current);
      const scope: ReviewScope | undefined = interactive(ctx) ? {} : undefined;
      const runtime = runtimeFor();
      const cell = tool === "eval";
      let finding = inspect(source, ctx.cwd, on, runtime, cell, scope);
      // Omp normally runs in the session directory. A supplied cwd must not
      // conceal a production operation on a host that ignores that field.
      const cwd = dir ? resolve(ctx.cwd, dir.replace(/^~(?=\/|$)/, () => homedir())) : ctx.cwd;
      if (cwd !== ctx.cwd && finding?.level !== "deny") {
        finding = strongest(finding, inspect(source, cwd, on, runtime, cell, scope));
      }
      if (!finding) return;
      if (finding.level === "deny") return block(`denied: ${finding.reason}. Do not retry or work around this.`);
      if (!scope) return block(`approval required: ${finding.reason}`);
      const file = ctx.sessionManager.getSessionFile();
      const active = () => current === branch && interactive(ctx) && file === ctx.sessionManager.getSessionFile();
      const intent = tool === "bash" ? input?.i : input?.title;
      const request: ReviewInput = {
        tool,
        language: tool === "bash" ? "Bash" : input?.language === "py" ? "Python" : input?.language === "js" ? "JavaScript" : "eval",
        source,
        where: cwd === ctx.cwd ? cwd : `${cwd} (session: ${ctx.cwd})`,
        reason: finding.reason,
      };
      if (typeof intent === "string") request.intent = intent;
      if (scope.upgrade && cwd === ctx.cwd) {
        const rollout = current.rollout ??= new Rollout(io);
        const reason = await rollout.upgrade(scope.upgrade, async offer => {
          const advice = await reviewer(ctx, request);
          return active() && current.rollout === rollout && requestApproval(ctx.ui, request, advice, false, offer);
        });
        if (reason) return block(`not approved: ${reason}.`);
        if (!active() || current.rollout !== rollout) return block("not approved: rollout scope changed.");
        return;
      }
      if (!cell && cwd === ctx.cwd && current.rollout) {
        const rollout = current.rollout;
        if (await rollout.permitsEviction(source)) {
          if (!active() || current.rollout !== rollout) return block("not approved: rollout scope changed.");
          return;
        }
      }
      const advice = await reviewer(ctx, request);
      if (!active()) return block("not approved: the session or UI changed during review.");
      if (scope.eligible === "auto" && advice?.verdict === "routine") return;
      if (await requestApproval(ctx.ui, request, advice, scope.eligible === "prompt") !== true || !active()) {
        return block("not approved: this call needs an explicit one-time decision.");
      }
    } catch {
      return block(`denied: could not safely inspect the ${tool} call`);
    }
  });
}
