import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { KeptStore } from "./kept.ts";
import { Deck, entryType, reference, type Change, type Idea, type Kept, type Point } from "./model.ts";
import { messageSource } from "./sources.ts";

export type Widget = {
  expanded: boolean;
  page: "home" | "items" | "search" | "kept";
  points: Point[];
  group?: Point;
  selected?: Idea;
  reading: boolean;
  saved: boolean;
  undo?: string;
  query?: string;
  launching: boolean;
};
export type Act = (
  action: "toggle" | "items" | "back" | "select" | "read" | "reference" | "ask" | "launch" | "keep" | "hide" | "undo" | "search" | "kept",
  item?: Idea,
) => void;

interface Surface {
  visible?: { peek(): boolean };
  onEvent?(listener: (event: { ev: string }) => void): () => void;
}
interface Services {
  native(): Surface | undefined;
  store: KeptStore;
  takeIdea(sessionId: string): Idea | undefined;
  openIdea(idea: Idea, cwd: string): Promise<void>;
  render(widget: Widget, act: Act): JSXNode;
}
interface Session {
  alive(caller: ExtensionContext): boolean;
  active(caller: ExtensionContext): boolean;
  context(text: string): string | undefined;
  view(active: boolean): void;
  settle(): void;
  stop(): void;
  command(args: string): void;
  lookup(query: string): string;
}

const widgetKey = "circle-back";
const sideQuestion = /^\s*(?:\?|\/btw)(?:\s|$)/;
const command = /^\s*[/!$]/;
const isKept = (item: Idea): item is Kept => "origin" in item;
const same = (a?: Idea, b?: Idea) => !!a && !!b && a.id === b.id &&
  (isKept(a) ? a.origin : undefined) === (isKept(b) ? b.origin : undefined);
const sameRow = (point: Point, target?: Idea & { lead?: Idea }) =>
  same(point.lead ?? point, target?.lead ?? target);
const original = ({ id, title, why, body }: Idea): Idea => ({ id, title, why, body });

// Only the suffix after the previous tip can invalidate the local index. Tool
// results, compaction summaries and unrelated extension entries don't change it.
function checkpoint(branch: readonly SessionEntry[], tip?: string, previous?: string) {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.id === tip) return previous;
    if (entry.type === "reset_boundary") return;
    if (entry.type === "custom") {
      if (entry.customType === entryType || entry.customType === "dev.tomasmota.aside" ||
          entry.customType === "dev.tomasmota.overview") return entry.id;
    } else if (messageSource(entry)) return entry.id;
  }
}

function home(deck: Deck): Point[] {
  if (deck.suggestions.length) return deck.suggestions;
  const first = deck.points.find(point => point.kind === "answer") ?? deck.points[0];
  if (!first) return [];
  const reason = first.kind === "answer" ? "Opening answer" : first.kind === "user" ? "Opening request" : "Earlier note";
  return [{ ...first, reason }];
}

function selection(points: Point[], group?: Point, target?: Idea): Idea | undefined {
  if (!target) return;
  if (group) return same(group, target) ? group : group.items.find(item => same(item, target));
  const point = points.find(point => sameRow(point, target));
  return point?.lead ?? point;
}

function start(pi: ExtensionAPI, ctx: ExtensionContext, services: Services, screen: Surface): Session {
  const { sessionManager: manager, ui } = ctx;
  const origin = manager.getSessionId();
  let main = true, visible = screen.visible?.peek() ?? true, stopped = false;
  const alive = (caller: ExtensionContext) => !stopped && manager.getSessionId() === origin &&
    caller.agent.kind === "main" && caller.hasUI && caller.sessionManager.getSessionId() === origin;
  const active = (caller = ctx) => main && visible && alive(caller);
  let branch = manager.getBranch(), head = checkpoint(branch);
  let cached: Deck | undefined;
  const deck = () => cached ??= new Deck(branch);

  function sync() {
    const next = manager.getBranch();
    const latest = checkpoint(next, branch.at(-1)?.id, head);
    branch = next;
    if (latest === head) return;
    head = latest;
    cached = undefined;
  }

  function record(change: Change) {
    pi.appendEntry(entryType, change);
    sync();
  }

  const undecorate = ui.composer?.addDecorator((text: string) => {
    if (!active() || !text.includes("[@")) return [];
    return Array.from(deck().mentions(text), ({ from, to }) => ({ from, to, s: "mono mark strong accent" }));
  });

  let kept: Kept[] = [], launching = false, editing: AbortController | undefined;
  const saved = (item: Idea) => kept.find(k => k.id === item.id && k.origin === (isKept(item) ? item.origin : origin));
  const compact: Widget = { expanded: false, page: "home", points: [], reading: false, saved: false, launching: false };
  let widget = compact;

  function paint(next = widget) {
    const shown = widget = {
      ...next, launching, saved: !!next.selected && !!saved(next.selected), undo: cached?.hidden.at(-1)?.title,
    };
    if (!active() || (!shown.expanded && head === undefined)) return ui.setWidget(widgetKey, undefined);
    const renderedAt = head;
    const dispatch: Act = (action, item) => {
      if (shown !== widget || !active()) return;
      try {
        sync();
        if (renderedAt !== head && action !== "toggle") return refresh();
        editing?.abort();
        act(action, item ?? shown.selected);
      } catch {
        ui.notify("Could not apply that Circle back action.", "error");
      }
    };
    ui.setWidget(widgetKey, () => () => services.render(shown, dispatch), { placement: "aboveEditor" });
  }

  function close() {
    editing?.abort();
    kept = [];
    paint(compact);
  }

  function show(page: "home" | "search" | "kept", query?: string, previous?: Widget) {
    if (!widget.expanded || page === "kept") kept = services.store.list();
    const index = deck();
    const points: Point[] = page === "search" ? index.search(query!) : page === "home" ? home(index) :
      kept.map(item => ({ ...item, items: [], kind: "note", at: "" }));
    const group = previous?.group && points.find(point => point.items.length &&
      (query ? sameRow(point, previous.group) : same(point, previous.group)));
    const first = group ?? points[0];
    const retained = selection(points, group, previous?.selected);
    paint({
      expanded: true, page: group ? "items" : page, points, group, query,
      selected: retained ?? first?.lead ?? first, reading: !!retained && !!previous?.reading, saved: false, launching,
    });
  }

  function refresh() {
    if (!widget.expanded) return paint();
    show(widget.query ? "search" : widget.page === "kept" ? "kept" : "home", widget.query, widget);
  }

  async function search() {
    const request = editing = new AbortController();
    try {
      const query = await ui.input("Circle back · phrase or #number", widget.query, { signal: request.signal });
      if (request.signal.aborted || !active() || !query?.trim()) return;
      sync();
      show("search", query.trim());
    } catch {
      if (!request.signal.aborted && active()) ui.notify("Could not search this chat.", "error");
    } finally {
      if (editing === request) editing = undefined;
    }
  }

  // Old libraries can contain the same small ID in several different chats.
  // Reusing a keep here must resolve to its own import, never another original.
  function localize(item: Idea) {
    if (!isKept(item)) return item;
    const id = item.origin === origin ? item.id : 2 ** 48 + createHash("sha256")
      .update(`${origin}:${item.origin}:${item.id}`).digest().readUIntBE(0, 6);
    const existing = deck().find(id);
    if (existing && existing.title === item.title && existing.body === item.body) return existing;
    if (existing || item.origin === origin || deck().hidden.some(hidden => hidden.id === id)) {
      ui.notify("That original is hidden or no longer here. Restore it or open a new chat instead.", "info");
      return;
    }
    record({ type: "import", item: { ...original(item), id } });
    return deck().find(id);
  }

  function cite(item: Idea, side: boolean) {
    const draft = ui.getEditorText();
    const isSide = sideQuestion.test(draft);
    if (!isSide && command.test(draft)) return ui.notify("Finish the command before inserting a reference.", "info");
    if (side && draft.trim() && !isSide) {
      return ui.notify("Your draft is intact. Finish it first or prefix it with ? to ask aside.", "info");
    }
    const local = localize(item);
    if (!local) return;
    const prefix = side && !isSide ? "? " : draft && !/\s$/.test(draft) ? " " : "";
    ui.pasteToEditor(`${prefix}${reference(local)} `);
    close();
  }

  async function launch(item: Idea) {
    if (launching) return;
    launching = true;
    paint();
    try {
      await services.openIdea(original(item), ctx.cwd);
    } catch {
      if (active()) ui.notify("Could not confirm a new chat. Check Tern before retrying.", "error");
    } finally {
      launching = false;
      if (active()) paint();
    }
  }

  function undo() {
    if (!deck().hidden.length) return ui.notify("Nothing hidden to restore.", "info");
    record({ type: "undo" });
    refresh();
  }

  const act: Act = (action, target) => {
    switch (action) {
      case "toggle": return widget.expanded ? close() : show("home");
      case "kept": return show("kept");
      case "search": return void search();
      case "undo": return undo();
      case "back": {
        if (widget.reading) return paint({ ...widget, reading: false });
        if (!widget.group) return show("home");
        return paint({ ...widget, page: widget.query ? "search" : "home", group: undefined,
          selected: widget.group.lead ?? widget.group });
      }
      case "items": {
        const group = widget.points.find(point => sameRow(point, target));
        if (group?.items.length) paint({ ...widget, page: "items", group, selected: group.lead ?? group, reading: false });
        return;
      }
    }
    const selected = selection(widget.points, widget.group, target);
    if (!selected) return;
    if (action === "select" || action === "read") {
      const reading = action === "read" && (!widget.reading || !same(selected, widget.selected));
      return paint({ ...widget, selected, reading });
    }
    const item = isKept(selected) ? selected : deck().find(selected.id);
    if (!item) return;
    switch (action) {
      case "reference": case "ask": return cite(item, action === "ask");
      case "launch": return void launch(item);
      case "hide":
        if (isKept(item)) return;
        record({ type: "hide", id: item.id });
        return refresh();
      case "keep": {
        const existing = saved(item);
        if (existing) services.store.remove(existing);
        else services.store.save({ ...original(item), origin });
        if (widget.page === "kept") return show("kept");
        kept = services.store.list();
        return paint();
      }
    }
  };

  function visibility() {
    if (!active()) return close();
    sync();
    refresh();
  }
  const unsubscribe = screen.onEvent?.(event => {
    if (event.ev !== "visible" && event.ev !== "resize") return;
    const next = screen.visible?.peek() ?? true;
    if (visible === next) return;
    visible = next;
    visibility();
  });

  try {
    const seed = services.takeIdea(origin);
    if (seed) {
      record({ type: "import", item: original(seed) });
      if (!ui.getEditorText().trim()) ui.pasteToEditor(`${reference(seed)} `);
      else ui.notify("The new original is in Circle back. Your draft is intact.", "info");
    }
  } catch {
    ui.notify("Could not load the private Circle back draft.", "error");
  }
  paint();

  return {
    alive, active,
    context(text: string) {
      if (!text.includes("[@")) return;
      sync();
      const context = deck().context(text);
      if (context && !text.includes(context)) return context;
    },
    view(active: boolean) { main = active; visibility(); },
    settle() {
      if (!active()) return;
      sync();
      refresh();
    },
    stop() {
      stopped = true;
      editing?.abort();
      unsubscribe?.();
      undecorate?.();
      ui.setWidget(widgetKey, undefined);
    },
    command(args: string) {
      try {
        editing?.abort();
        sync();
        if (!args) return act("toggle");
        if (args === "kept") return show("kept");
        if (args === "undo") return undo();
        show("search", args);
      } catch {
        ui.notify("Could not apply that Circle back command.", "error");
      }
    },
    lookup(query: string) {
      sync();
      return deck().lookup(query);
    },
  };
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
      if (tools.includes("circle_back")) await pi.setActiveTools(tools.filter(name => name !== "circle_back"));
    }
  });
  pi.on("session_switch", (_, ctx) => reset(ctx));
  pi.on("session_branch", (_, ctx) => reset(ctx));
  pi.on("session_tree", (_, ctx) => reset(ctx));
  pi.on("session_clear", (_, ctx) => reset(ctx));
  pi.on("session_shutdown", () => { session?.stop(); session = undefined; });
  pi.on("agent_view_changed", event => session?.view(!event.agentId));
  pi.on("agent_end", event => { if (!event.willContinue) session?.settle(); });
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !session?.active(ctx)) return;
    // Side questions and live steering can bypass before_agent_start.
    if (!sideQuestion.test(event.text) && (ctx.isIdle() || command.test(event.text))) return;
    const context = session.context(event.text);
    if (context) return { text: `${event.text}\n\n${context}` };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (event.reason !== "prompt" || !session?.alive(ctx)) return;
    const context = session.context(event.prompt);
    if (context) return { message: { customType: entryType + ".reference", content: context, display: false } };
  });
  pi.registerCommand("circle", {
    description: "Circle back to originals in this chat: /circle [phrase | #number | kept | undo]",
    handler: async (args, ctx) => {
      if (session?.active(ctx)) session.command(args.trim());
      else if (ctx.hasUI && ctx.agent.kind === "main") ctx.ui.notify("Circle back needs the main chat in native Tern.", "info");
    },
  });
  return (request: { query: string; i?: string }, ctx: ExtensionContext) => {
    if (!session?.alive(ctx)) throw new Error("Circle back is available in the main native Tern chat only.");
    if (!request || typeof request.query !== "string" || !request.query.trim() ||
        (request.i !== undefined && typeof request.i !== "string") || Object.keys(request).some(k => k !== "query" && k !== "i")) {
      throw new Error("Circle back is read-only. Supply only a non-empty query.");
    }
    return session.lookup(request.query.trim());
  };
}
