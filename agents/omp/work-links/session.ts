import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { Action, Data, View } from "./model.ts";
import { created, edit, empty, fromPrompt, identifiers, include, limit, type Selection } from "./pins.ts";

const entryType = "dev.tomasmota.work-links";
const widget = "work-links";
const interval = 60_000;
interface Surface {
  visible: { peek(): boolean };
  onEvent(listener: (event: { ev: string }) => void): () => void;
}
interface Session {
  prompt(text: string): void;
  created(command: string, output: string): void;
  editLinks(args: string): Promise<void>;
  view(focused: boolean): void;
  stop(): void;
}
type Reader = (pins: Selection, signal: AbortSignal) => Promise<Data>;
type Render = (view: View, act: (action: Action) => void) => JSXNode;

function restore(ctx: ExtensionContext): Selection {
  const branch = ctx.sessionManager.getBranch();
  const saved = branch.findLast(e => e.type === "custom" && e.customType === entryType);
  if (saved?.type === "custom") return saved.data as Selection;
  // Existing sessions predate this extension. Only consider user-authored text.
  let pins = empty();
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string" ? content
      : content.map(part => part.type === "text" ? part.text : "").join("\n");
    pins = fromPrompt(pins, text);
    if (pins.ticket) break;
  }
  return pins;
}

// A failed refresh can keep the last useful detail, never a green verdict.
function combine(pins: Selection, prev: Data, fresh?: Data): Data {
  const issue = fresh?.ticket;
  const ticket = pins.ticket && {
    ...pins.ticket,
    ...(issue?.error && prev.ticket?.url === pins.ticket.url && prev.ticket?.key === pins.ticket.key
      ? { title: prev.ticket.title } : undefined),
    ...issue,
  };
  const mrs = pins.mrs.map(url => {
    const next = fresh?.mrs.find(m => m.url === url);
    if (next && !next.error) return next;
    const old = prev.mrs.find(m => m.url === url);
    return { title: old?.title, ...next, url, state: "unknown" as const };
  });
  return { ticket, mrs, discoveryError: fresh?.discoveryError };
}

function draft(data: Data, stale: boolean): string {
  const issue = data.ticket!;
  const lines = [`${issue.key} — ${stale || !issue.status ? "Status not verified" : issue.status}`];
  for (const mr of data.mrs) {
    let status: string;
    if (stale || mr.error || !mr.state || mr.state === "unknown") status = "Status not verified";
    else if (mr.state === "ready") status = "Ready to merge";
    else if (mr.state === "merged" || mr.state === "closed") status = mr.state === "merged" ? "Merged" : "Closed";
    else status = mr.blockers?.join(", ") || (mr.state === "blocked" ? "Blocked" : "Waiting");
    lines.push(`- ${mr.url} — ${status}`);
  }
  return lines.join("\n");
}

export function install(pi: ExtensionAPI, surface: () => Surface | undefined, read: Reader, render: Render) {
  let session: Session | undefined;

  function start(ctx: ExtensionContext, screen: Surface, initial: Selection) {
    const id = ctx.sessionManager.getSessionId();
    let pins = initial;
    let data: Data = combine(pins, { mrs: [] });
    let expanded = false, main = true, stopped = false;
    let updated: number | undefined;
    let request: AbortController | undefined;
    let timer: Timer | undefined;
    let unsubscribe: (() => void) | undefined;
    const alive = () => !stopped && id === ctx.sessionManager.getSessionId();
    const visible = () => alive() && main && screen.visible.peek();
    const linked = () => !!pins.ticket || pins.mrs.length > 0;

    function paint() {
      if (!alive()) return;
      if (!main || !linked()) {
        ctx.ui.setWidget(widget, undefined);
        return;
      }
      const stale = updated !== undefined && Date.now() - updated > interval * 2;
      ctx.ui.setWidget(widget, () => () => render({
        ...data, expanded, loading: !!request, stale,
      }, act), { placement: "aboveEditor" });
    }

    function pause() {
      if (timer) ctx.clearTimer(timer);
      timer = undefined;
      request?.abort();
      request = undefined;
    }

    function remember(next: Selection) {
      pins = next;
      pi.appendEntry(entryType, pins);
    }

    async function refresh() {
      if (!visible() || !linked() || request) return;
      if (timer) ctx.clearTimer(timer);
      timer = undefined;
      const pending = new AbortController();
      request = pending;
      paint();
      let result: Data;
      try {
        result = await read(pins, pending.signal);
      } catch {
        if (pending.signal.aborted) return;
        const error = "Refresh failed. Retry when connected.";
        result = { ticket: pins.ticket && { ...pins.ticket, error }, mrs: pins.mrs.map(url => ({ url, error })) };
      }
      if (pending !== request || !visible()) return;
      request = undefined;
      let next = include(pins, result.mrs.map(m => m.url));
      // Resolve a bare key once. Don't silently follow an account to another Jira site.
      if (next.ticket && !next.ticket.url && result.ticket?.url) {
        next = { ...next, ticket: { key: next.ticket.key, url: result.ticket.url } };
      }
      if (next !== pins) remember(next);
      data = combine(pins, data, result);
      if (data.ticket?.status || data.mrs.some(mr => !mr.error)) updated = Date.now();
      paint();
      timer = ctx.setTimeout(refresh, interval);
    }

    function sync() {
      pause();
      if (!linked() || !main) {
        unsubscribe?.();
        unsubscribe = undefined;
        paint();
        return;
      }
      if (!unsubscribe) {
        let shown = screen.visible.peek();
        unsubscribe = screen.onEvent(event => {
          if (event.ev !== "visible" && event.ev !== "resize") return;
          const now = screen.visible.peek();
          if (shown === now) return;
          shown = now;
          sync();
        });
      }
      if (visible()) void refresh();
      else paint();
    }

    function change(next: Selection) {
      if (!alive() || next === pins) return;
      remember(next);
      data = combine(pins, data);
      updated = undefined;
      if (!linked()) expanded = false;
      sync();
    }

    async function editLinks(args = "") {
      const value = args || await ctx.ui.editor("Work links · one Jira key or URL, then MR URLs", identifiers(pins));
      if (value === undefined || !alive() || !main) return;
      const next = edit(pins, value === "clear" ? "" : value);
      if (next) change(next);
      else ctx.ui.notify(`Use one Jira key or URL and up to ${limit} GitLab MR URLs. Pins unchanged.`, "warning");
    }

    function act(action: Action) {
      if (!visible()) return;
      switch (action.type) {
        case "toggle": expanded = !expanded; paint(); break;
        case "refresh": void refresh(); break;
        case "edit": void editLinks(); break;
        case "unpin-ticket": change(edit(pins, pins.mrs.join("\n"))!); break;
        case "unpin-mr": change(edit(pins, identifiers({ ...pins, mrs: pins.mrs.filter(url => url !== action.url) }))!); break;
        case "draft": {
          if (!data.ticket) return;
          const stale = !updated || Date.now() - updated > interval * 2;
          const previous = ctx.ui.getEditorText();
          ctx.ui.setEditorText((previous ? previous + "\n\n" : "") + draft(data, stale));
          break;
        }
      }
    }

    if (linked()) sync();
    return {
      prompt(text: string) { if (main) change(fromPrompt(pins, text)); },
      created(command: string, output: string) { change(created(pins, command, output)); },
      editLinks,
      view(focused: boolean) { main = focused; sync(); },
      stop() {
        stopped = true;
        pause();
        unsubscribe?.();
        ctx.ui.setWidget(widget, undefined);
      },
    };
  }

  function reset(ctx: ExtensionContext, fresh = false) {
    session?.stop();
    session = undefined;
    if (!ctx.hasUI || ctx.agent.kind !== "main") return;
    const screen = surface();
    if (screen) session = start(ctx, screen, fresh ? empty() : restore(ctx));
  }

  pi.on("session_start", (_, ctx) => reset(ctx));
  pi.on("session_switch", (event, ctx) => reset(ctx, event.reason === "new"));
  pi.on("session_branch", (_, ctx) => reset(ctx));
  pi.on("session_tree", (_, ctx) => reset(ctx));
  pi.on("session_shutdown", () => { session?.stop(); session = undefined; });
  pi.on("agent_view_changed", event => session?.view(!event.agentId));
  pi.on("input", event => { if (event.source === "interactive") session?.prompt(event.text); });
  pi.on("tool_result", event => {
    if (!session || event.isError || event.toolName !== "bash") return;
    const command = event.input.command;
    if (typeof command !== "string" || !command.includes("glab")) return;
    session.created(command, event.content.map(part => part.type === "text" ? part.text : "").join("\n"));
  });
  pi.registerCommand("work", {
    description: "Edit this chat's Jira and MR links: /work [KEY MR_URL … | clear]",
    handler: async (args, ctx) => {
      if (session) await session.editLinks(args.trim());
      else ctx.ui.notify("Work links need a native Tern chat.", "info");
    },
  });
}
