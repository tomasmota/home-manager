import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { nativeTspConnection } from "@oh-my-pi/pi-tui";
import type { Data } from "./work-links/model.ts";
import type { Selection } from "./work-links/pins.ts";
import { install } from "./work-links/session.ts";
import { render } from "./work-links/view.ts";

// Nix supplies the same read-only implementation as the Tern MR board. Do
// not put ticket references on the command line or return stderr to the chat.
const reader = fileURLToPath(new URL("./work-links/read", import.meta.url));
async function read(pins: Selection, signal: AbortSignal): Promise<Data> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = execFile(reader, [], { signal, timeout: 45_000, encoding: "utf8" }, (error, stdout) => {
    if (error) reject(error);
    else resolve(stdout);
  });
  child.stdin!.on("error", reject).end(JSON.stringify({ ...pins, discover: !!pins.ticket }));
  return JSON.parse(await promise);
}

export default function workLinks(pi: ExtensionAPI): void {
  install(pi, nativeTspConnection, read, render);
}
