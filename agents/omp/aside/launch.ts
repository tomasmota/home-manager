import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Idea } from "./model.ts";
import { redactIdea } from "./sources.ts";

const run = promisify(execFile);

export function takeIdea(sessionId: string): Idea | undefined {
  const file = process.env.OMP_ASIDE_DRAFT;
  if (!file || !isAbsolute(file) || basename(file) !== `aside-${sessionId}.json`) return;
  try {
    const item = JSON.parse(readFileSync(file, "utf8"));
    const { id, title, why, body } = item;
    if (!Number.isSafeInteger(id) || typeof title !== "string" || typeof why !== "string" || typeof body !== "string") {
      throw new Error("Invalid Aside draft");
    }
    const draft = redactIdea(item);
    // Only the reader that removes the file can return the draft, even if two readers raced.
    unlinkSync(file);
    delete process.env.OMP_ASIDE_DRAFT;
    return draft;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Could not read the private Aside draft.");
  }
}

export async function openIdea(idea: Idea, cwd: string): Promise<void> {
  const pane = process.env.TERN_PANE;
  if (!process.env.TERN_PANE_SOCKET || !pane || !/^\d+$/.test(pane) || !Number.isSafeInteger(Number(pane))) {
    throw new Error("Open in a new chat requires a Tern pane.");
  }
  const shell = userInfo().shell;
  if (!shell || !isAbsolute(shell) || !isAbsolute(cwd)) throw new Error("Cannot resolve the login shell or working directory.");
  let rc;
  try {
    const { stdout } = await run("direnv", ["status", "--json"], { cwd, timeout: 5_000 });
    rc = JSON.parse(stdout).state.foundRC;
  } catch {
    throw new Error("Could not check direnv in the working directory. No chat was opened.");
  }
  if (rc && rc.allowed !== 0) throw new Error("direnv has not allowed this directory. No chat was opened.");

  const sessionId = randomUUID();
  const directory = mkdtempSync(join(tmpdir(), "omp-aside-"));
  const file = join(directory, `aside-${sessionId}.json`);
  try {
    writeFileSync(file, JSON.stringify(redactIdea(idea)), { mode: 0o600, flag: "wx" });
    // Tern supplies a fresh login environment. Load the interactive rc and direnv just as
    // for a manually opened pane. A new --session-id bypasses omp's auto-resume.
    const command = [shell, "-i", "-c", 'exec "$@"', "omp-aside", "direnv", "exec", cwd,
      "/usr/bin/env", `OMP_ASIDE_DRAFT=${file}`, process.execPath, "--cwd", cwd, "--session-id", sessionId];
    let block;
    try {
      const { stdout } = await run("tern", ["split", pane, "right", "--cwd", cwd, "--json", "--", ...command],
        { cwd, timeout: 15_000 });
      block = JSON.parse(stdout).block;
    } catch {
      throw new Error("Tern did not confirm the split. Check for a new pane before retrying.");
    }
    if (!Number.isSafeInteger(block)) throw new Error("Tern returned no block. Check for a new pane before retrying.");

    // A split receipt alone doesn't mean the extension loaded in the new chat.
    const deadline = Date.now() + 20_000;
    while (existsSync(file)) {
      if (Date.now() >= deadline) throw new Error(`Tern block ${block} did not pick up the draft. Check that omp loaded Aside there.`);
      await sleep(100);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
