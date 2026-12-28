import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@oh-my-pi/pi-coding-agent";
import type { Prompt } from "./approval.ts";
import { environment, strongest, type Command, type EnvKind, type Finding, type Intent } from "./policy.ts";
import type { Review } from "./review.ts";
import { classified } from "./shell.ts";

const version = /\/nix\/store\/([a-z0-9]{32})-omp-infra-guard\//.exec(import.meta.url)?.[1] ?? "source";
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const rootSession = new RegExp(`_(${uuid})/`, "i");
const opaque = new RegExp(`^(?:(?:(?:js|py|prelude)-(?:bash|eval)-)?${uuid}|call_[a-z0-9]+(?:\\|fc_[a-z0-9]+)?|toolu_[a-z0-9]+)$`, "i");

// Host IDs, never paths or model-supplied arguments. An unfamiliar provider's
// ID can still be joined by digest without treating arbitrary text as an ID.
function identifier(id?: string): string | undefined {
  if (!id) return;
  return opaque.test(id) ? id : `sha256:${createHash("sha256").update(id).digest("hex")}`;
}

type Origin = {
  sessionId?: string;
  toolCallId?: string;
  parentToolCallId?: string;
  agent: "main" | "sub";
};

export function origin(ctx: ExtensionContext, event: ToolCallEvent): Origin {
  // archive.calls(subagents: true) indexes a worker under its root transcript.
  const link: Origin = { agent: ctx.agent.kind };
  try {
    link.toolCallId = identifier(event.toolCallId);
    link.parentToolCallId = identifier(event.parentToolCallId);
    const file = ctx.agent.kind === "sub" && ctx.sessionManager.getSessionFile();
    const parent = file && rootSession.exec(file)?.[1];
    link.sessionId = identifier(parent || ctx.sessionManager.getSessionId());
  } catch {
    // A missing session reference must not affect authorization.
  }
  return link;
}

type Target = EnvKind | "playground" | "dev" | "unknown" | "mixed";
function target(value?: string): Target {
  if (!value) return "unknown";
  const kind = environment(value);
  if (kind !== "safe") return kind;
  if (/(?:^|[\/_.-])playground\d*(?=$|[\/_.-])/i.test(value)) return "playground";
  if (/(?:^|[\/_.-])dev(?:elopment)?\d*(?=$|[\/_.-])/i.test(value)) return "dev";
  return kind;
}

function destination(cmd: Command, intent?: Intent): Target {
  let result = intent?.implicit === undefined ? undefined : target(intent.implicit);
  if (result === "prod") return result;
  for (const name of intent?.targets ?? []) {
    const kind = target(name);
    if (kind === "prod") return kind;
    if (kind === "control" || !result) result = kind;
    else if (result !== kind && result !== "control") result = "mixed";
  }
  return result ?? target(cmd.targetHint);
}

type Subject = {
  program?: string;
  classification: Intent["risk"] | "no-change" | "other" | "unresolved";
  environment: Target;
  rule: Finding["rule"] | "guard-off" | "safe-target" | "no-guarded-change" | "invalid-input" | "inspection-error";
};

// Keep the command that actually won strongest(), including across nested
// interpreters and the second cwd pass. A parser finding has no such command.
export class Classification {
  private match?: Finding;
  private program?: string;
  private risk?: Intent["risk"];
  private environment: Target = "unknown";

  observe(cmd: Command, intent: Intent | undefined, finding: Finding | undefined) {
    if (this.match && strongest(this.match, finding) !== finding) return;
    if (!classified.test(cmd.tool) || (!intent && this.risk)) return;
    const scope = destination(cmd, intent);
    if (!finding && this.program && !!this.risk === !!intent) {
      if (this.environment !== scope) this.environment = "mixed";
      if (this.program !== cmd.tool) this.program = "mixed";
      if (this.risk !== "destructive") this.risk = intent?.risk;
      return;
    }
    this.match = finding;
    this.program = cmd.tool;
    this.risk = intent?.risk;
    this.environment = scope;
  }

  summary(finding: Finding | undefined, via: Resolution): Subject {
    if (via === "invalid-input" || via === "inspection-error") {
      return { classification: "unresolved", environment: "unknown", rule: via };
    }
    if (finding && finding !== this.match) return { classification: "unresolved", environment: "unknown", rule: finding.rule };
    const { program, risk, environment } = this;
    const classification = risk ?? (program && program !== "curl" ? "no-change" : "other");
    const rule = finding?.rule ?? (risk === "destructive" ? "guard-off" : risk ? "safe-target" : "no-guarded-change");
    return { program, classification, environment, rule };
  }
}

export type Resolution = "policy" | "invalid-input" | "noninteractive" | "auto-review" | "prompt" | "stale" |
  "rollout" | "eviction" | "inspection-error";
export type Decision = Origin & Subject & {
  tool: "bash" | "eval";
  guardOn: boolean;
  policy: "allow" | "ask" | "deny";
  reviewer: Review["verdict"] | "unavailable" | "not-requested";
  prompts: Prompt[];
  outcome: "allow" | "block";
  via: Resolution;
};

function logRoot(): string {
  const base = process.env.XDG_STATE_HOME;
  return join(base && isAbsolute(base) ? base : join(homedir(), ".local", "state"), "omp", "guard");
}

const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const daily = /^decisions-\d{4}-\d{2}-\d{2}\.jsonl$/;

export function decisionLog(root = logRoot()): (entry: Decision) => void {
  let pruned: string | undefined;
  return entry => {
    const now = new Date();
    const timestamp = now.toISOString();
    const day = timestamp.slice(0, 10);
    let dir = lstatSync(root, { throwIfNoEntry: false });
    if (!dir) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      dir = lstatSync(root);
    }
    if (!dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o077)) throw new Error("Unsafe guard log directory");
    if (pruned !== day) {
      // Ninety UTC dates including today. Other files (including links) are not ours.
      const oldest = new Date(now.getTime() - 89 * 86_400_000).toISOString().slice(0, 10);
      for (const file of readdirSync(root, { withFileTypes: true })) {
        if (file.isFile() && daily.test(file.name) && file.name < `decisions-${oldest}.jsonl`) {
          rmSync(join(root, file.name), { force: true });
        }
      }
      pruned = day;
    }
    const fd = openSync(join(root, `decisions-${day}.jsonl`), flags, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid || (stat.mode & 0o077)) throw new Error("Unsafe guard log file");
      // One append per decision, even with multiple omp processes sharing the day.
      writeSync(fd, JSON.stringify({ timestamp, guardVersion: version, ...entry, prompted: entry.prompts.length > 0 }) + "\n");
    } finally {
      closeSync(fd);
    }
  };
}
