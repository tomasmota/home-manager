import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, NO_AUTH_SENTINEL, type Model, type ProviderSessionState } from "@oh-my-pi/pi-ai";
import { finalize } from "@oh-my-pi/pi-ai/error";
import { streamAntigravityCli } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import { writeAgentDefinition } from "@oh-my-pi/pi-ai/providers/antigravity-cli/acp";
import { agyGeminiDir, resolveAgyBinary } from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { sweepConversations } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { AgyHost, type AgyTransportOptions } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { McpBridge } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { logger } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";

const launcher = fileURLToPath(new URL("./agy-login.sh", import.meta.url));
// No agy-native tools, plugins or inherited instructions. Each OMP request
// supplies its own system prompt and tool set, including restricted workers.
const agent = `---
name: bridge
description: Host-provided system prompt and tools.
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
excludeDefaultComponents: true
---
`;

async function startTransport(opts: AgyTransportOptions) {
  const binary = await resolveAgyBinary();
  await mkdir(opts.geminiDir, { recursive: true, mode: 0o700 });
  await writeAgentDefinition(opts.geminiDir, "bridge", agent);
  opts.signal.throwIfAborted();

  const bridge = new McpBridge(opts.tools, opts.onCall, close);
  let child: Bun.Subprocess | undefined;
  function close() {
    bridge.close();
    child?.kill();
    child = undefined;
  }
  try {
    const { HOME, USER, TMPDIR, LANG } = process.env;
    const proc = Bun.spawn(["/bin/bash", launcher, binary, opts.geminiDir, String(bridge.port)], {
      cwd: opts.cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore",
      env: { HOME, USER, TMPDIR, LANG, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    child = proc;
    const input = new WritableStream<Uint8Array>({
      async write(bytes) { proc.stdin.write(bytes); await proc.stdin.flush(); },
      async close() { await proc.stdin.end(); },
    });
    const connection = new ClientSideConnection(() => ({
      requestPermission: ({ toolCall, options }) => {
        // Forward only an advertised bridge call. OMP still runs its own
        // approval hooks and returns the actual tool result to the parked turn.
        const name = /^Run mcp_ide-tools_([\w.-]+)\??$/.exec(toolCall.title ?? "")?.[1];
        const once = name && opts.tools.some(tool => tool.name === name)
          ? options.find(o => o.kind === "allow_once") : undefined;
        return once ? { outcome: { outcome: "selected", optionId: once.optionId } }
          : { outcome: { outcome: "cancelled" } };
      },
      sessionUpdate: opts.onUpdate,
    }), ndJsonStream(input, proc.stdout));
    return { connection, exited: proc.exited, close };
  } catch (error) {
    close();
    throw error;
  }
}

// Keep OMP's session key for replay/compaction, but never reuse a transport
// across a change between native login and explicit OMP credentials.
class NativeHost extends AgyHost {}

export default function nativeAgy(pi: ExtensionAPI) {
  // Worker RPC can forward a session ID without the worker's state map.
  const workers = new Map<string, ProviderSessionState>();
  pi.on("session_shutdown", () => {
    for (const host of workers.values()) host.close();
    workers.clear();
  });
  pi.registerProvider("antigravity-cli", {
    stream(model, context, opts) {
      const { sessionId, providerSessionState, oneOff, signal, cwd } = opts;
      const id = sessionId ?? "default";
      const key = `antigravity-acp:${id}`;
      const states = oneOff ? undefined : providerSessionState ?? (sessionId ? workers : undefined);
      const prior = states?.get(key);
      const native = opts.apiKey === NO_AUTH_SENTINEL;
      if (prior && native !== (prior instanceof NativeHost)) {
        prior.close();
        states!.delete(key);
      }
      if (!native) return streamAntigravityCli(model as Model<"antigravity-acp">, context, opts);

      const stream = createAssistantMessageEventStream();
      const writer = new StepWriter(model, stream);
      const host = prior instanceof NativeHost ? prior : new NativeHost({ startTransport },
        states && { id, key, states, ownerId: sessionId });
      if (host !== prior) states?.set(key, host);
      const root = agyGeminiDir();
      void sweepConversations(root).catch(error => logger.debug("Antigravity conversation sweep failed", { error: String(error) }));
      const reasoning = "reasoning" in opts && typeof opts.reasoning === "string" ? opts.reasoning : undefined;
      void host.step(model, context, { geminiDir: join(root, "native"), cwd, signal, reasoning }, writer)
        .finally(() => {
          if (!states) return host.dispose();
          if (states === workers && !host.hasPendingTurn && workers.get(key) === host) {
            workers.delete(key);
            host.close();
          }
        })
        .catch(async error => writer.fail(await finalize(error, { model: model.id, provider: model.provider, api: model.api, signal })));
      return stream;
    },
  });
}
