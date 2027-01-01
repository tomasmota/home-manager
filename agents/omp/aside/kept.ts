import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Kept } from "./model.ts";
import { redactIdea } from "./sources.ts";

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Only the explicitly kept idea crosses the session boundary, never surrounding chat state.
function record(item: Kept): Kept {
  const { origin, id, title, why, body } = item;
  if (typeof origin !== "string" || !SESSION.test(origin) || !Number.isSafeInteger(id) || id < 1 ||
      typeof title !== "string" || typeof why !== "string" || typeof body !== "string") {
    throw new TypeError("Invalid kept idea");
  }
  return { origin, ...redactIdea(item) };
}

function filename(item: Kept): string {
  return `${item.origin}-${item.id}.json`;
}

// A different chat can unkeep between readdir and read.
function ifPresent<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export interface KeptStore {
  list(): Kept[];
  save(item: Kept): void;
  remove(item: Kept): void;
}

export function keptStore(root = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "omp", "aside", "kept")): KeptStore {
  return {
    list(): Kept[] {
      const items: Kept[] = [];
      for (const entry of ifPresent(() => readdirSync(root, { withFileTypes: true })) ?? []) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const text = ifPresent(() => readFileSync(join(root, entry.name), "utf8"));
        if (text === undefined) continue;
        try {
          const item = record(JSON.parse(text));
          if (filename(item) === entry.name) items.push(item);
        } catch (error) {
          // A malformed record must not hide the rest of the collection.
          if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
        }
      }
      return items;
    },
    save(item: Kept): void {
      const kept = record(item);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const temp = join(root, `.${randomUUID()}.tmp`);
      const fd = openSync(temp, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(kept));
        } finally {
          closeSync(fd);
        }
        // Replace just this idea, never a shared snapshot of other chats' keeps.
        renameSync(temp, join(root, filename(kept)));
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    },
    remove(item: Kept): void {
      rmSync(join(root, filename(record(item))), { force: true });
    },
  };
}
