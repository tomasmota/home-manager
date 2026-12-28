// Classify infrastructure commands statically. Rollout gates use fixed reads,
// never the submitted script. This is not a sandbox.
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { requestApproval } from "./guard/approval.ts";
import { Classification, decisionLog, origin, type Decision, type Resolution } from "./guard/audit.ts";
import { cloud } from "./guard/cloud.ts";
import { cluster } from "./guard/cluster.ts";
import { bq } from "./guard/data.ts";
import { inspectEval } from "./guard/eval.ts";
import { cloudHttp } from "./guard/http.ts";
import { iac } from "./guard/iac.ts";
import {
  decide, environment, restrictToLookup, strongest, type Command, type Env, type Finding, type Intent, type ReviewScope, type Runtime, type RuntimeContext,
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

function inspect(source: string, cwd: string, on: boolean, runtime: Runtime, cell: boolean, scope?: ReviewScope, audit?: Classification): Finding | undefined {
  let firstPod: Intent | undefined;
  function evaluate(cmd: Command, intent: Intent | undefined) {
    const finding = decide(cmd.tool, intent, on);
    audit?.observe(cmd, intent, finding);
    return finding;
  }
  // An eval cell may launch a shell which launches another interpreter. Bound
  // that crossing independently of nesting within either language's parser.
  function script(code: string, dir: string, rt: Runtime, depth: number): Finding | undefined {
    if (depth > 8) {
      if (scope) scope.eligible = false;
      return { level: "ask", rule: "nested-limit", reason: "Nested scripts are too deep to inspect for infrastructure changes" };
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
        if (intent?.lookupCandidate) {
          restrictToLookup(scope);
        } else if (scope.eligible === "read_only" || !intent?.autoEligible || intent.risk !== "change") {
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
          return strongest(firstPod && evaluate(cmd, { ...firstPod, ...bulk }), evaluate(cmd, { ...intent, ...bulk }));
        }
        firstPod = intent;
      }
      if (intent?.upgrade) {
        if (cell || depth || !direct) return { level: "ask", rule: "upgrade-shape", reason: "submit each GKE upgrade as a separate literal command" };
        const target = environment(intent.upgrade.project);
        if (scope && (target === "prod" || target === "control")) scope.upgrade = intent.upgrade;
      }
      return evaluate(cmd, intent);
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

export function installGuard(pi: ExtensionAPI, reviewer: typeof review, io: Observations = observations, record = decisionLog()): void {
  let branch: Branch = { on: true };
  let warned = false;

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
    const audit = new Classification();
    const prompts: Decision["prompts"] = [];
    let verdict: Decision["reviewer"] = "not-requested";
    let finding: Finding | undefined;
    let on = true;
    // Capture the original session before review or UI can switch branches.
    const link = origin(ctx, event);
    const finish = (via: Resolution, reason?: string) => {
      const result = reason === undefined ? undefined : block(reason);
      try {
        record({
          ...link, tool, guardOn: on, ...audit.summary(finding, via),
          policy: via === "invalid-input" || via === "inspection-error" ? "deny" : finding?.level ?? "allow",
          reviewer: verdict, prompts, via, outcome: result ? "block" : "allow",
        });
      } catch {
        // Audit storage is not part of authorization. Never expose a filesystem error.
        if (!warned && interactive(ctx)) {
          warned = true;
          try { ctx.ui.notify("Guard decision log unavailable; protection is unchanged.", "warning"); } catch {}
        }
      }
      return result;
    };
    try {
      const current = branch;
      on = guarded(ctx, current);
      const input = event.input as Record<string, unknown> | null;
      const source = tool === "bash" ? input?.command : input?.code;
      const dir = input?.cwd;
      if (typeof source !== "string" || !source.trim() || source.includes("\0") ||
          typeof ctx.cwd !== "string" || !ctx.cwd ||
          (dir !== undefined && (typeof dir !== "string" || dir.includes("\0") || dir.includes("://")))) {
        return finish("invalid-input", `denied: invalid ${tool} input`);
      }
      const scope: ReviewScope | undefined = interactive(ctx) ? {} : undefined;
      const runtime = runtimeFor();
      const cell = tool === "eval";
      finding = inspect(source, ctx.cwd, on, runtime, cell, scope, audit);
      // Omp normally runs in the session directory. A supplied cwd must not
      // conceal a production operation on a host that ignores that field.
      const cwd = dir ? resolve(ctx.cwd, dir.replace(/^~(?=\/|$)/, () => homedir())) : ctx.cwd;
      if (cwd !== ctx.cwd && finding?.level !== "deny") {
        finding = strongest(finding, inspect(source, cwd, on, runtime, cell, scope, audit));
      }
      if (!finding) return finish("policy");
      if (finding.level === "deny") return finish("policy", `denied: ${finding.reason}. Do not retry or work around this.`);
      if (!scope) return finish("noninteractive", `approval required: ${finding.reason}`);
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
      const getAdvice = async () => {
        verdict = "unavailable";
        const advice = await reviewer(ctx, request);
        if (advice) verdict = advice.verdict;
        return advice;
      };
      if (scope.upgrade && cwd === ctx.cwd) {
        const rollout = current.rollout ??= new Rollout(io);
        const reason = await rollout.upgrade(scope.upgrade, async offer => {
          const advice = await getAdvice();
          return active() && current.rollout === rollout && requestApproval(ctx.ui, request, advice, false, offer, prompts);
        });
        if (reason) return finish("rollout", `not approved: ${reason}.`);
        if (!active() || current.rollout !== rollout) return finish("stale", "not approved: rollout scope changed.");
        return finish("rollout");
      }
      if (!cell && cwd === ctx.cwd && current.rollout) {
        const rollout = current.rollout;
        if (await rollout.permitsEviction(source)) {
          if (!active() || current.rollout !== rollout) return finish("stale", "not approved: rollout scope changed.");
          return finish("eviction");
        }
      }
      const advice = await getAdvice();
      if (!active()) return finish("stale", "not approved: the session or UI changed during review.");
      if ((scope.eligible === "read_only" && advice?.verdict === "read_only") ||
          (scope.eligible === "auto" && advice?.verdict === "routine")) return finish("auto-review");
      const approved = await requestApproval(ctx.ui, request, advice, scope.eligible === "prompt", undefined, prompts);
      if (approved !== true || !active()) {
        return finish(approved === true ? "stale" : "prompt", "not approved: this call needs an explicit one-time decision.");
      }
      return finish("prompt");
    } catch {
      return finish("inspection-error", `denied: could not safely inspect the ${tool} call`);
    }
  });
}
