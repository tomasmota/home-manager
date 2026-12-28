import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Action, PanelView } from "./model.ts";

export interface Panel {
  open(view: PanelView): Promise<void>;
  update(view: PanelView): void;
  close(): void;
}

const reader = fileURLToPath(new URL("./reader.py", import.meta.url));
// A Dock-started Tern need not have the same PATH as the chat.
const adjacent = join(dirname(reader), "uv");
const uv = existsSync(adjacent) ? adjacent : "uv";
const run = promisify(execFile);

async function tern(args: string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await run("tern", args, { signal, timeout: 15_000 });
  return stdout;
}

// The reader can point at an object in its view, never supply its contents.
function allowed(value: unknown, view: PanelView): value is Action {
  if (!value || typeof value !== "object") return false;
  const { type, id, key, origin } = value as Action;
  const size = Object.keys(value).length;
  switch (type) {
    case "retry": case "goal": return size === 1;
    case "pause": return size === 1 && view.enabled;
    case "undo": return size === 1 && !!view.undo;
    case "source": return size === 2 && view.sources.some(source => source.key === key);
    case "ask": case "reference": case "launch": case "keep": case "hide":
      if (id === undefined || !Number.isSafeInteger(id) || id < 1) return false;
      if (origin !== undefined) {
        return type !== "hide" && size === 3 && view.kept.some(item => item.origin === origin && item.id === id);
      }
      return size === 2 && (view.topics.some(item => item.id === id) || view.items.some(item => item.id === id));
    default: return false;
  }
}

export function panel(act: (action: Action) => void, closed: () => void, command = tern): Panel {
  let active: Panel | undefined;

  function start(view: PanelView) {
    const pane = process.env.TERN_PANE;
    if (!pane || !/^\d+$/.test(pane) || !Number.isSafeInteger(Number(pane))) {
      throw new Error("Overview requires a Tern pane.");
    }
    const window = process.env.TERN_WINDOW_KEY;
    const directory = mkdtempSync("/tmp/omp-overview-");
    const path = join(directory, "reader.sock");
    const controller = new AbortController();
    const { signal } = controller;
    const ready = Promise.withResolvers<void>();
    let peer: Socket | undefined, block: number | undefined;
    let connected = false, blocked = false, show = true;
    let revision = 1, sent = 0;
    const server = createServer(accept);
    const timer = setTimeout(() => stop("The Overview reader did not connect in time."), 30_000);

    function stop(error?: string) {
      if (signal.aborted) return;
      active = undefined;
      controller.abort();
      clearTimeout(timer);
      if (server.listening) server.close();
      peer?.destroy();
      rmSync(directory, { recursive: true, force: true });
      if (!connected) ready.reject(error ? new Error(error) : signal.reason);
      else if (error) closed();
    }

    function send() {
      if (signal.aborted || !connected || !peer || blocked) return;
      blocked = !peer.write(JSON.stringify({ revision, view, show }) + "\n");
      sent = revision;
      show = false;
    }

    function replace(next: PanelView, explicit: boolean) {
      // Coalesce updates during startup/backpressure without losing an explicit destination.
      view = show && !explicit && view.library !== next.library ? { ...next, library: view.library } : next;
      show ||= explicit;
      revision++;
      send();
    }

    function receive(line: string) {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!Number.isSafeInteger(message?.revision) || !message.action || Object.keys(message).length !== 2) return;
      if (message.revision !== revision || sent !== revision) return send();
      if (allowed(message.action, view)) act(message.action);
    }

    // The split receipt and the reader's connection can arrive in either order.
    function begin() {
      if (signal.aborted || !peer || block === undefined) return;
      clearTimeout(timer);
      connected = true;
      send();
      ready.resolve();
    }

    function accept(socket: Socket) {
      if (signal.aborted || peer) return socket.destroy();
      peer = socket;
      server.close();
      const disconnect = () => stop("The Overview reader disconnected.");
      socket.on("error", disconnect).on("close", disconnect).on("end", disconnect);
      socket.on("drain", () => {
        blocked = false;
        if (sent !== revision) send();
      });
      let input = "";
      socket.setEncoding("utf8");
      socket.on("data", chunk => {
        if (!connected) return;
        input += chunk;
        let start = 0;
        while (!signal.aborted) {
          const end = input.indexOf("\n", start);
          if ((end < 0 ? input.length : end) - start > 4096) return disconnect();
          if (end < 0) {
            input = input.slice(start);
            return;
          }
          receive(input.slice(start, end));
          start = end + 1;
        }
      });
      begin();
    }

    async function split() {
      if (signal.aborted) return;
      try {
        const stdout = await command(["split", pane!, "right", "--cwd", dirname(reader), "--json", "--",
          uv, "run", "--no-project", "--script", reader, path], signal);
        const id = JSON.parse(stdout).block;
        if (!Number.isSafeInteger(id) || id < 0) throw new Error();
        block = id;
      } catch {
        return stop("Tern did not confirm the Overview split. Check for a new pane before retrying.");
      }
      begin();
    }

    active = {
      async open(next) {
        replace(next, true);
        if (!connected) return ready.promise;
        try {
          await command(["focus", ...(window ? ["--window", window] : []), String(block)], signal);
        } catch {
          if (!signal.aborted) throw new Error("Could not focus the existing Overview pane.");
        }
      },
      update(next) { replace(next, false); },
      close() { stop(); },
    };
    const unavailable = () => stop("Could not listen for the Overview reader.");
    server.on("error", unavailable);
    try { server.listen(path, split); } catch { unavailable(); }
    return ready.promise;
  }

  return {
    async open(view) { return active ? active.open(view) : start(view); },
    update(view) { active?.update(view); },
    close() { active?.close(); },
  };
}
