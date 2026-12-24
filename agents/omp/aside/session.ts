import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { KeptStore } from "./kept.ts";
import { Deck, entryType, reference, type Act, type Change, type Idea, type Kept, type Offer, type View } from "./model.ts";

interface Services {
  native(): unknown;
  store: KeptStore;
  takeIdea(sessionId: string): Idea | undefined;
  openIdea(idea: Idea, cwd: string): Promise<void>;
  render(view: View, act: Act): JSXNode;
}
interface Request { action: "offer" | "list" | "read" | "focus"; items?: Offer[]; id?: number }

interface Session {
  deck: Deck;
  alive(): boolean;
  view(active: boolean): void;
  stop(): void;
  command(args: string): void;
  run(request: Request): string;
}

function start(pi: ExtensionAPI, ctx: ExtensionContext, services: Services): Session {
  const origin = ctx.sessionManager.getSessionId();
  const deck = new Deck();
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "custom" && entry.customType === entryType) deck.apply(entry.data as Change);
  }
  const { store } = services;
  let expanded = false, library = false, reading = false, launching = false, main = true, stopped = false;
  let selected: Idea | undefined, undoTimer: Timer | undefined;
  let kept: Kept[] = [];
  const alive = () => !stopped && main && ctx.sessionManager.getSessionId() === origin;
  const undecorate = ctx.ui.composer?.addDecorator(text => {
    if (!alive()) return [];
    return Array.from(deck.mentions(text), ({ from, to }) => ({ from, to, s: "mono mark strong accent" }));
  });

  function record(change: Change) {
    pi.appendEntry(entryType, change);
    deck.apply(change);
  }

  function paint() {
    if (stopped) return;
    const local = deck.visible();
    const undo = undoTimer ? deck.lastDismissed()?.title : undefined;
    if (!alive() || (!local.length && !library && !undo)) {
      ctx.ui.setWidget("aside", undefined);
      return;
    }
    const current = library || !deck.current ? undefined : deck.find(deck.current);
    const items = library ? kept : local.filter(i => i !== current);
    if (!selected || (!items.includes(selected) && !(reading && selected === current))) {
      selected = items[0] ?? current;
      reading = false;
    }
    const saved = library || kept.some(k => k.origin === origin && k.id === selected?.id);
    const view = { expanded, library, current, items, selected, saved, reading, undo, launching };
    ctx.ui.setWidget("aside", () => () => services.render(view, act), { placement: "aboveEditor" });
  }

  function show(open: boolean, saved = false) {
    if (open) kept = store.list();
    expanded = open;
    library = open && saved;
    selected = undefined;
    reading = false;
    paint();
  }

  function focus(item?: Idea) {
    if (deck.current === item?.id) return;
    record({ type: "focus", id: item?.id });
    selected = undefined;
    reading = false;
    paint();
  }

  function dismiss(item: Idea) {
    const saved = store.list().find(k => k.origin === origin && k.id === item.id);
    if (saved) store.remove(saved);
    record({ type: "dismiss", id: item.id, kept: !!saved });
    kept = kept.filter(k => k.origin !== origin || k.id !== item.id);
    if (undoTimer) ctx.clearTimer(undoTimer);
    undoTimer = ctx.setTimeout(() => { undoTimer = undefined; paint(); }, 6000);
    paint();
  }

  function undo() {
    const last = deck.lastDismissed();
    if (!last) return ctx.ui.notify("No dismissed ideas to restore.", "info");
    if (deck.dismissed.get(last.id)) store.save({ ...last, origin });
    record({ type: "undo" });
    if (undoTimer) ctx.clearTimer(undoTimer);
    undoTimer = undefined;
    show(true);
  }

  // Copy only the explicitly referenced keep, not the original chat's other ideas.
  function localize(item: Idea): Idea {
    if (!("origin" in item)) return item;
    const existing = deck.visible().find(i => i.title === item.title && i.body === item.body);
    if (existing) return existing;
    const [copy] = deck.additions([item]);
    if (!copy) throw new Error("This name is already in use or dismissed here. Open it in a new session instead.");
    record({ type: "offer", ideas: [copy] });
    return copy;
  }

  function cite(item: Idea, side: boolean) {
    const draft = ctx.ui.getEditorText();
    const isSide = /^(?:\?|\/btw)(?:\s|$)/.test(draft.trimStart());
    if (!isSide && /^\s*[/!$]/.test(draft)) {
      ctx.ui.notify("Finish the command before inserting a reference.", "info");
      return;
    }
    if (side && draft.trim() && !isSide) {
      ctx.ui.notify("Your draft is intact. Finish it first or prefix it with ? to ask aside.", "info");
      return;
    }
    const chip = reference(localize(item));
    const prefix = side && !isSide ? "? " : draft && !/\s$/.test(draft) ? " " : "";
    ctx.ui.pasteToEditor(`${prefix}${chip} `);
    show(false);
  }

  const act: Act = (action, item) => {
    if (!alive()) return;
    try {
      if (action === "toggle") return show(!expanded);
      if (action === "library") return show(true, !library);
      if (action === "undo") return undo();
      if (!item || !(library ? kept.includes(item as Kept) : deck.find(item.id) === item)) return;
      switch (action) {
        case "select": selected = item; reading = false; break;
        case "read": reading = !reading || selected !== item; selected = item; break;
        case "focus": return focus(item.id === deck.current ? undefined : item);
        case "dismiss": return dismiss(item);
        case "reference": case "ask": return cite(item, action === "ask");
        case "keep": {
          const target = library ? item as Kept : { ...item, origin };
          if (library || kept.some(k => k.origin === origin && k.id === item.id)) store.remove(target);
          else store.save(target);
          kept = store.list();
          break;
        }
        case "launch":
          if (launching) return;
          launching = true;
          void services.openIdea(item, ctx.cwd).catch(error => {
            if (alive()) ctx.ui.notify(error.message, "error");
          }).finally(() => { launching = false; if (alive()) paint(); });
          break;
      }
      paint();
    } catch (error) {
      ctx.ui.notify((error as Error).message, "error");
    }
  };

  const seed = services.takeIdea(origin);
  if (seed) {
    record({ type: "offer", ideas: [seed] });
    focus(seed);
    ctx.ui.pasteToEditor(`${reference(seed)} `);
  }
  paint();

  return {
    alive, deck,
    view(active: boolean) { main = active; paint(); },
    stop() {
      stopped = true;
      undecorate?.();
      if (undoTimer) ctx.clearTimer(undoTimer);
      ctx.ui.setWidget("aside", undefined);
    },
    command(args: string) {
      if (!alive()) return;
      if (args === "kept") return show(true, true);
      if (args === "undo") return undo();
      if (!args) {
        if (!deck.visible().length && !library) return show(true, true);
        return show(!expanded);
      }
      const [, action, id] = /^(?:(focus|dismiss) +)?(\d+)$/.exec(args) ?? [];
      const item = deck.find(Number(id));
      if (!item) return ctx.ui.notify("Use /aside [number | kept | undo | focus N | dismiss N].", "warning");
      if (library) show(false);
      act(action === "focus" || action === "dismiss" ? action : "reference", item);
    },
    run({ action, items, id }: Request) {
      if (action === "offer") {
        if (!items?.length || items.some(i => !i.title.trim() || /[\[\]\p{Cc}\p{Cf}]/u.test(i.title) ||
          !i.why.trim() || /[\r\n]/.test(i.why) || !i.body.trim())) {
          throw new Error("Provide a group of ideas with plain one-line titles, distinct reasons and original bodies.");
        }
        const ideas = deck.additions(items);
        if (ideas.length) { record({ type: "offer", ideas }); paint(); }
      } else if (action !== "list") {
        const item = deck.find(id!);
        if (!item) throw new Error("No such active idea. Use list for available numbers.");
        if (action === "focus") focus(item);
        return JSON.stringify(item);
      }
      return JSON.stringify(deck.visible().map(({ id, title, why }) => ({ id, title, why, current: id === deck.current })));
    },
  };
}

export function install(pi: ExtensionAPI, services: Services) {
  let session: Session | undefined;
  let previousState = "";
  function reset(ctx: ExtensionContext) {
    previousState = "";
    session?.stop();
    session = undefined;
    if (ctx.agent.kind === "main" && ctx.hasUI && services.native()) session = start(pi, ctx, services);
  }
  pi.on("session_start", async (_, ctx) => {
    reset(ctx);
    if (!session) {
      const tools = pi.getActiveTools();
      if (tools.includes("aside")) await pi.setActiveTools(tools.filter(name => name !== "aside"));
    }
  });
  pi.on("session_switch", (_, ctx) => reset(ctx));
  pi.on("session_branch", (_, ctx) => reset(ctx));
  pi.on("session_tree", (_, ctx) => reset(ctx));
  pi.on("session_shutdown", () => { session?.stop(); session = undefined; });
  pi.on("agent_view_changed", event => session?.view(!event.agentId));
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !session?.alive()) return;
    // /btw and live steering can bypass before_agent_start. Never rewrite shell or other slash commands.
    if (!/^\/btw\s/.test(event.text) && (ctx.isIdle() || /^\s*[/!$]/.test(event.text))) return;
    const context = session.deck.context(event.text);
    if (context) return { text: `${event.text}\n\n${context}` };
  });
  pi.on("before_agent_start", event => {
    if (!session?.alive() || event.reason !== "prompt") return;
    const { deck } = session;
    const context = deck.context(event.prompt);
    // Clicks don't appear in the model's transcript. Report changes once, without
    // rewriting the prompt prefix or sending the library or dismissed titles.
    const state = deck.current || deck.dismissed.size
      ? `Current Aside: ${deck.current ?? "none"}. Dismissed IDs (do not suggest): ${[...deck.dismissed.keys()].join(", ") || "none"}.`
      : "";
    const updates: string[] = [];
    if (state !== previousState) {
      updates.push(state || "No current or dismissed Aside items.");
      previousState = state;
    }
    if (context && !event.prompt.includes(context)) updates.push(context);
    if (updates.length) {
      return { message: { customType: entryType + ".reference", content: updates.join("\n"), display: false } };
    }
  });
  pi.registerCommand("aside", {
    description: "Explore this chat's ideas: /aside [number | kept | undo | focus N | dismiss N]",
    handler: async (args, ctx) => {
      if (session?.alive()) session.command(args.trim());
      else ctx.ui.notify("Aside needs the main chat in native Tern.", "info");
    },
  });
  return (request: Request, ctx: ExtensionContext) => {
    if (!session || ctx.agent.kind !== "main") throw new Error("Aside is available in native Tern chats only.");
    return session.run(request);
  };
}
