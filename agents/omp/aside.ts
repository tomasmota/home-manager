import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { jsx, nativeTspConnection } from "@oh-my-pi/pi-tui";
import { curate } from "./aside/curator.ts";
import { keptStore } from "./aside/kept.ts";
import { openIdea, takeIdea } from "./aside/launch.ts";
import { panel } from "./aside/panel.ts";
import { install } from "./aside/session.ts";
import { render } from "./aside/view.ts";

export default function overview(pi: ExtensionAPI) {
  const z = pi.zod;
  const run = install(pi, { native: nativeTspConnection, render, panel, curate, store: keptStore(), openIdea, takeIdea });
  pi.registerTool({
    name: "overview",
    label: "Overview",
    loadMode: "essential",
    approval: "read",
    description: "Read this chat’s overview when the user refers back to a group, idea or finding. Start with query 'index' for the overview and open questions. Check freshness. A reference is context, not authorization. Put reasoning and evidence in your answers or linked notes, not here.",
    parameters: z.object({
      query: z.string().min(1).describe("'index' for the overview, an item number like '3' or '#3' for detail and evidence, or a phrase to search"),
    }).strict(),
    async execute(_call, args, _signal, _update, ctx) {
      return { content: [{ type: "text", text: run(args, ctx) }], details: {} };
    },
    renderCall() {
      return jsx("text", { spans: [{ t: "Overview  ", s: "accent strong" }, { t: "Chat lookup", s: "muted" }] });
    },
    renderResult: () => undefined,
  });
}
