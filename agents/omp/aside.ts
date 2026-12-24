import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { jsx, nativeTspConnection } from "@oh-my-pi/pi-tui";
import { keptStore } from "./aside/kept.ts";
import { openIdea, takeIdea } from "./aside/launch.ts";
import { install } from "./aside/session.ts";
import { render } from "./aside/view.ts";

export default function aside(pi: ExtensionAPI) {
  const z = pi.zod;
  const run = install(pi, { native: nativeTspConnection, render, store: keptStore(), openIdea, takeIdea });
  pi.registerTool({
    name: "aside",
    label: "Aside",
    loadMode: "essential",
    approval: "write",
    description: "Before replying with multiple substantial, independently explorable ideas or findings, offer them together in the user's Aside widget. Put the original reasoning and evidence in each body; keep chat concise but surface risks and requested deliverables. Not tasks, implementation steps or routine bullets. Never include secrets. When the user refers back by name or number, list to recover IDs, read for context, focus only on an explicit pivot. Never re-offer dismissed ideas. A reference does not authorize work.",
    parameters: z.object({
      action: z.enum(["offer", "list", "read", "focus"]),
      items: z.array(z.object({
        title: z.string().min(1).max(46).describe("Short, distinct name; reuse it for the same idea"),
        why: z.string().min(1).max(140).describe("One distinguishing reason to care"),
        body: z.string().min(1).describe("Full original Markdown, self-contained, including relevant links and caveats"),
      })).optional(),
      id: z.number().optional().describe("Stable item number for read or focus"),
    }),
    async execute(_call, args, _signal, _update, ctx) {
      const text = run(args, ctx);
      return { content: [{ type: "text", text }], details: {} };
    },
    renderCall(args) {
      return jsx("text", { spans: [{ t: "Aside  ", s: "accent strong" },
        { t: args.action === "offer" ? "Ideas above the prompt" : "Idea lookup", s: "muted" }] });
    },
    renderResult: () => undefined,
  });
}
