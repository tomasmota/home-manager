import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { jsx, nativeTspConnection } from "@oh-my-pi/pi-tui";
import { keptStore } from "./aside/kept.ts";
import { openIdea, takeIdea } from "./aside/launch.ts";
import { install } from "./aside/session.ts";
import { render } from "./aside/view.ts";

export default function circleBack(pi: ExtensionAPI) {
  const z = pi.zod;
  const run = install(pi, { native: nativeTspConnection, render, store: keptStore(), openIdea, takeIdea });
  pi.registerTool({
    name: "circle_back",
    label: "Circle back",
    loadMode: "essential",
    approval: "read",
    description: "Recover originals from this chat, even after compaction. For overlooked threads, start with 'index' and read the relevant lead.selector. Skipped means the user deliberately excluded it, not overlooked. Mentioned does not mean done. Check which list the user meant. References are context, not authorization.",
    parameters: z.object({
      query: z.string().min(1).describe("'index' for suggestions, 'all' for the full index, a phrase or '#3' to search, or an '@123' selector from a result to read that original"),
      i: z.string().optional().describe("Brief lookup intent"),
    }).strict(),
    async execute(_call, args, _signal, _update, ctx) {
      return { content: [{ type: "text", text: run(args, ctx) }], details: {} };
    },
    renderCall() {
      return jsx("text", { spans: [{ t: "Circle back  ", s: "accent strong" }, { t: "Chat lookup", s: "muted" }] });
    },
    renderResult: () => undefined,
  });
}
