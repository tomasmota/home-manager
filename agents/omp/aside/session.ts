import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { curate } from "./curator.ts";
import type { KeptStore } from "./kept.ts";
import {
  Deck, entryType, reference, titleKey, type Action, type Change, type Idea, type Kept, type Lookup,
  type PanelView, type Source, type Status, type Widget,
} from "./model.ts";
import type { Panel } from "./panel.ts";
import { schedule } from "./schedule.ts";

interface Surface {
  visible?: { peek(): boolean };
  onEvent?(listener: (event: { ev: string }) => void): () => void;
}
interface Services {
  native(): Surface | undefined;
  store: KeptStore;
  takeIdea(sessionId: string): Idea | undefined;
  openIdea(idea: Idea, cwd: string): Promise<void>;
  render(widget: Widget, open: () => void): JSXNode;
  panel(act: (action: Action) => void, closed: () => void): Panel;
  curate: typeof curate;
}

interface Session {
  alive(caller?: ExtensionContext): boolean;
  context(text: string): string | undefined;
  view(active: boolean): void;
  begin(): void;
  settle(): void;
  stop(): void;
  command(args: string): Promise<void>;
  lookup(request: Lookup): string;
}

// A clear can change the active conversation without changing its session ID.
// Entries from unrelated widgets don't supersede a pending pass.
function checkpoint(branch: SessionEntry[]) {
  return branch.findLast(e => e.type === "message" || e.type === "reset_boundary" ||
    (e.type === "custom" && (e.customType === entryType || e.customType === "dev.tomasmota.aside")))?.id;
}

function showWidget(deck: Deck): boolean {
  if (deck.enabled || deck.snapshot || deck.goal || deck.hidden.length) return true;
  let prompts = 0;
  for (const source of deck.sources) {
    if (source.kind === "user") prompts++;
    if (source.kind === "note" || (source.kind === "answer" && prompts >= 2)) return true;
  }
  return false;
}

function start(pi: ExtensionAPI, ctx: ExtensionContext, services: Services, screen: Surface): Session {
  const { sessionManager: manager, ui } = ctx;
  const origin = manager.getSessionId();
  const initial = manager.getBranch();
  let deck = new Deck(initial), head = checkpoint(initial);
  let main = true, visible = screen.visible?.peek() ?? true, stopped = false, running = false;
  let revision = 0, attempted: number | undefined, status: Status = "idle";
  let reader: Panel | undefined, library = false, kept: Kept[] = [];
  let opening = 0, launching = false, editing: AbortController | undefined;
  const alive = (caller = ctx) => !stopped && main && visible && manager.getSessionId() === origin &&
    caller.agent.kind === "main" && caller.hasUI && caller.sessionManager.getSessionId() === origin;
  const undecorate = ui.composer?.addDecorator((text: string) => {
    if (!alive()) return [];
    return Array.from(deck.mentions(text), ({ from, to }) => ({ from, to, s: "mono mark strong accent" }));
  });

  function sync() {
    const branch = manager.getBranch();
    const next = checkpoint(branch);
    if (next === head) return;
    deck = new Deck(branch);
    head = next;
    revision++;
  }

  function record(change: Change) {
    pi.appendEntry(entryType, change);
    deck.apply(change);
    head = checkpoint(manager.getBranch());
    revision++;
  }

  function view(reading?: Source): PanelView {
    const brief = deck.snapshot;
    const topics = deck.topics;
    const current = new Set(topics.map(topic => topic.id));
    return {
      status, enabled: deck.enabled, goal: deck.goal ?? brief?.goal ?? "", pinned: !!deck.goal,
      takeaway: brief?.takeaway ?? "", changed: brief?.changed ?? "", open: brief?.open ?? "",
      updatedAt: brief?.updatedAt ?? "", fresh: deck.fresh,
      topics, items: deck.items.filter(item => !current.has(item.id)),
      sources: deck.sources.map(({ key, kind, title, at }) => ({ key, kind, title, at })),
      reading, kept, origin, undo: deck.hidden.at(-1)?.title, library,
    };
  }

  function paint() {
    if (stopped) return;
    if (!alive() || !showWidget(deck)) ui.setWidget("overview", undefined);
    else {
      const widget = { status, enabled: deck.enabled, title: deck.goal ?? deck.snapshot?.goal ?? "" };
      ui.setWidget("overview", () => () => services.render(widget, () => void open()), { placement: "aboveEditor" });
    }
    if (reader && alive()) reader.update(view());
  }

  const work = schedule(ctx, async signal => {
    const captured = attempted;
    const current = () => !signal.aborted && alive() && !running && ctx.isIdle() && deck.enabled &&
      captured === revision && head === checkpoint(manager.getBranch());
    if (!current()) return;
    const input = deck.input();
    const through = input.sources.at(-1)!.key;
    let summary;
    try {
      summary = await services.curate(ctx, input, signal);
    } catch (error) {
      if (current()) throw error;
      return;
    }
    if (current()) record({ type: "snapshot", value: { ...summary, through, updatedAt: new Date().toISOString() } });
  }, next => {
    status = next;
    paint();
  });

  function cancel() {
    if (status === "updating") attempted = undefined;
    work.cancel();
  }

  function refresh(force = false) {
    const prior = status;
    const last = deck.sources.at(-1);
    if (!alive() || !deck.enabled || running || !ctx.isIdle() || !last || last.kind === "user") cancel();
    else if (force || (!deck.fresh && attempted !== revision)) {
      attempted = revision;
      work.request();
    }
    if (status === prior) paint();
  }

  function close() {
    opening++;
    editing?.abort();
    const pane = reader;
    reader = undefined;
    kept = [];
    pane?.close();
  }

  async function open(saved = false) {
    if (!alive()) return;
    const attempt = ++opening;
    try {
      sync();
      library = saved;
      kept = services.store.list();
      if (!saved) {
        if (!deck.enabled) record({ type: "enable", enabled: true });
        refresh();
      }
      if (!reader) {
        const pane: Panel = services.panel(action => {
          if (reader === pane && alive()) act(action);
        }, () => {
          if (reader !== pane) return;
          reader = undefined;
          kept = [];
        });
        reader = pane;
      }
      await reader.open(view());
    } catch {
      if (attempt !== opening || !alive()) return;
      close();
      ui.notify("Could not open Overview. Check Tern for an existing pane before retrying.", "error");
    }
  }

  function pause() {
    if (deck.enabled) record({ type: "enable", enabled: false });
    refresh();
  }

  function undo() {
    if (!deck.hidden.length) return ui.notify("Nothing hidden to restore.", "info");
    record({ type: "undo" });
    refresh();
  }

  async function goal(value?: string) {
    editing?.abort();
    const request = new AbortController();
    editing = request;
    try {
      value ??= await ui.input("Overview goal · leave blank to infer from the chat", deck.goal ?? deck.snapshot?.goal,
        { signal: request.signal });
      if (value === undefined || request.signal.aborted || !alive()) return;
      const next = value.trim() || undefined;
      if (next && next.length > 2000) return ui.notify("Use up to 2,000 characters for the goal. Goal unchanged.", "warning");
      sync();
      if (next === deck.goal) return;
      record({ type: "goal", goal: next });
      refresh();
    } catch {
      if (!request.signal.aborted && alive()) ui.notify("Could not update the Overview goal.", "error");
    } finally {
      if (editing === request) editing = undefined;
    }
  }

  // Import just the selected original. A title already hidden here stays hidden.
  function localize(item: Idea) {
    if (!("origin" in item)) return item;
    const { title, why, body } = item;
    const existing = deck.items.find(i => i.title === title && i.why === why && i.body === body);
    if (existing) return existing;
    const name = titleKey(title);
    if (deck.items.some(i => titleKey(i.title) === name) || deck.hidden.some(i => titleKey(i.title) === name)) {
      ui.notify("That title is already used or hidden here. Open it in a new chat instead.", "warning");
      return;
    }
    const copy = { id: deck.nextId, title, why, body };
    record({ type: "import", item: copy });
    refresh();
    return copy;
  }

  function cite(item: Idea, side: boolean) {
    const draft = ui.getEditorText();
    const isSide = /^(?:\?|\/btw)(?:\s|$)/.test(draft.trimStart());
    if (!isSide && /^\s*[/!$]/.test(draft)) {
      return ui.notify("Finish the command before inserting a reference.", "info");
    }
    if (side && draft.trim() && !isSide) {
      return ui.notify("Your draft is intact. Finish it first or prefix it with ? to ask aside.", "info");
    }
    const local = localize(item);
    if (!local) return;
    const prefix = side && !isSide ? "? " : draft && !/\s$/.test(draft) ? " " : "";
    ui.pasteToEditor(`${prefix}${reference(local)} `);
  }

  async function launch(item: Idea) {
    if (launching) return;
    launching = true;
    const source = reader;
    try {
      await services.openIdea(item, ctx.cwd);
    } catch {
      if (alive() && reader === source) ui.notify("Could not confirm a new chat. Check Tern before retrying.", "error");
    } finally {
      launching = false;
    }
  }

  function act(action: Action) {
    try {
      sync();
      switch (action.type) {
        case "pause": return pause();
        case "retry":
          if (!deck.enabled) record({ type: "enable", enabled: true });
          return refresh(true);
        case "goal": return void goal();
        case "undo": return undo();
        case "source": {
          const source = deck.sources.find(s => s.key === action.key);
          if (source) reader?.update(view(source));
          return;
        }
      }
      if (action.id === undefined) return;
      const item = action.origin === undefined ? deck.find(action.id)
        : kept.find(k => k.origin === action.origin && k.id === action.id);
      if (!item) return;
      switch (action.type) {
        case "reference": case "ask": return cite(item, action.type === "ask");
        case "launch": return void launch(item);
        case "hide":
          if (action.origin !== undefined) return;
          record({ type: "hide", id: item.id });
          return refresh();
        case "keep": {
          const saved = kept.find(k => k.origin === (action.origin ?? origin) && k.id === item.id);
          if (saved) services.store.remove(saved);
          else services.store.save({ ...item, origin });
          kept = services.store.list();
          reader?.update(view());
        }
      }
    } catch {
      ui.notify("Could not apply that Overview action.", "error");
    }
  }

  function visibility() {
    if (!alive()) close();
    else sync();
    refresh();
  }
  const unsubscribe = screen.onEvent?.(event => {
    if (event.ev !== "visible" && event.ev !== "resize") return;
    const next = screen.visible!.peek();
    if (visible === next) return;
    visible = next;
    visibility();
  });

  try {
    const seed = services.takeIdea(origin);
    if (seed) {
      record({ type: "import", item: seed });
      ui.pasteToEditor(`${reference(seed)} `);
    }
  } catch {
    ui.notify("Could not load the private Overview draft.", "error");
  }
  // Restoring a chat or opening its saved library alone must not dispatch its history.
  paint();

  return {
    alive,
    context(text) {
      if (!text.includes("[@")) return;
      sync();
      return deck.context(text);
    },
    view(active: boolean) { main = active; visibility(); },
    begin() { running = true; cancel(); },
    settle() {
      running = false;
      if (!alive()) return;
      sync();
      refresh();
    },
    stop() {
      stopped = true;
      cancel();
      close();
      unsubscribe?.();
      undecorate?.();
      ui.setWidget("overview", undefined);
    },
    async command(args: string) {
      if (!args || args === "kept") return open(!!args);
      if (args === "goal" || /^goal\s/.test(args)) return goal(args.slice(4).trim() || undefined);
      try {
        sync();
        if (args === "off") { close(); return pause(); }
        if (args === "undo") return undo();
        const item = /^\d+$/.test(args) && deck.find(Number(args));
        if (item) return cite(item, false);
        ui.notify("Use /overview [number | kept | undo | goal [text] | off].", "warning");
      } catch {
        ui.notify("Could not apply that Overview command.", "error");
      }
    },
    lookup(request: Lookup) {
      sync();
      return deck.lookup(request, status);
    },
  };
}

// OMP may include its own intent label (i). Never forward metadata to the deck.
function parseLookup(request: { query: string; i?: string }): Lookup {
  if (request && typeof request === "object" && !Array.isArray(request) &&
      Object.keys(request).every(key => key === "query" || key === "i") &&
      (request.i === undefined || typeof request.i === "string") && typeof request.query === "string") {
    const query = request.query.trim();
    if (query === "index") return {};
    const number = /^#?(\d+)$/.exec(query);
    if (number) {
      const id = Number(number[1]);
      if (Number.isSafeInteger(id) && id > 0) return { id };
    } else if (query && !query.startsWith("#") && Number.isNaN(Number(query))) {
      return { query };
    }
  }
  throw new Error("Overview is read-only. Supply only query: 'index', a positive item number as a string, or a search phrase.");
}

export function install(pi: ExtensionAPI, services: Services) {
  let session: Session | undefined;
  function reset(ctx: ExtensionContext) {
    session?.stop();
    session = undefined;
    if (ctx.agent.kind !== "main" || !ctx.hasUI) return;
    const screen = services.native();
    if (screen) session = start(pi, ctx, services, screen);
  }
  pi.on("session_start", async (_, ctx) => {
    reset(ctx);
    if (!session) {
      const tools = pi.getActiveTools();
      if (tools.includes("overview")) await pi.setActiveTools(tools.filter(name => name !== "overview"));
    }
  });
  pi.on("session_switch", (_, ctx) => reset(ctx));
  pi.on("session_branch", (_, ctx) => reset(ctx));
  pi.on("session_tree", (_, ctx) => reset(ctx));
  pi.on("session_clear", (_, ctx) => reset(ctx));
  pi.on("session_shutdown", () => { session?.stop(); session = undefined; });
  pi.on("agent_view_changed", event => session?.view(!event.agentId));
  pi.on("agent_start", () => session?.begin());
  pi.on("agent_end", event => event.willContinue ? session?.begin() : session?.settle());
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !session?.alive(ctx)) return;
    // Side questions and live steering can bypass before_agent_start. Never rewrite shell or other slash commands.
    if (!/^(?:\?|\/btw)\s/.test(event.text) && (ctx.isIdle() || /^\s*[/!$]/.test(event.text))) return;
    const context = session.context(event.text);
    if (context) return { text: `${event.text}\n\n${context}` };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (event.reason !== "prompt" || !session?.alive(ctx)) return;
    const context = session.context(event.prompt);
    if (context && !event.prompt.includes(context)) {
      return { message: { customType: entryType + ".reference", content: context, display: false } };
    }
  });
  pi.registerCommand("overview", {
    description: "Open this chat’s living overview: /overview [number | kept | undo | goal [text] | off]",
    handler: async (args, ctx) => {
      if (session?.alive(ctx)) await session.command(args.trim());
      else ctx.ui.notify("Overview needs the main chat in native Tern.", "info");
    },
  });
  return (request: { query: string; i?: string }, ctx: ExtensionContext) => {
    if (!session?.alive(ctx)) throw new Error("Overview is available in the main native Tern chat only.");
    return session.lookup(parseLookup(request));
  };
}
