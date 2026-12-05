import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export default function statusLine(pi: ExtensionAPI): void {
  let context: ExtensionContext | undefined;
  let timer: Timer | undefined;

  const render = () => {
    if (!context || context.agent.kind !== "main") return;
    const usage = context.getContextUsage();
    const window = usage?.contextWindow ?? context.model?.contextWindow;
    const tokens = usage ? compactTokens(usage.tokens) : "?";
    const capacity = window ? compactTokens(window) : "?";
    context.ui.setStatus("custom-metrics", `ctx ${tokens}/${capacity}`);
  };

  const refresh = (_event: unknown, ctx: ExtensionContext) => {
    context = ctx;
    render();
  };

  const start = (_event: unknown, ctx: ExtensionContext) => {
    if (timer) ctx.clearTimer(timer);
    context = ctx;
    if (ctx.agent.kind === "main" && ctx.hasUI) {
      render();
      timer = ctx.setInterval(render, 1000);
    }
  };

  pi.on("session_start", start);
  pi.on("session_switch", start);
  pi.on("session_branch", start);
  pi.on("session_tree", refresh);
  pi.on("session_compact", refresh);
  pi.on("model_select", refresh);
  pi.on("message_end", refresh);
  pi.on("agent_end", refresh);
  pi.on("turn_end", refresh);
  pi.on("session_shutdown", (_event, ctx) => {
    if (timer) ctx.clearTimer(timer);
  });
}
