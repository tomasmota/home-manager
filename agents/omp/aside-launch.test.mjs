import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openIdea, takeIdea } from "./aside/launch.ts";
import { Deck, reference } from "./aside/model.ts";

const answer = new Deck([{
  type: "message", id: "recovery-options",
  message: {
    role: "assistant", stopReason: "stop",
    content: "1. Retry the upload: Send the file again.\n2. Restore the draft: Keep unsent changes.\n   @file\n   ' $(touch unowned); private draft",
  },
}]);
const { id, title, why, body } = answer.points[0].items[1];
const idea = { id, title, why, body };

// macOS posix_spawnp searches the native PATH, not a replacement process.env object.
function replaceEnv(values) {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, values);
}

// Only these fixtures are on PATH. The split records argv and simulates the child's
// session_start in a separate process, never running a shell, Tern or omp.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "aside-test-"));
  const cwd = join(root, "repo ' $(touch unowned)");
  const temp = join(root, "tmp");
  const env = { ...process.env };
  t.after(() => {
    replaceEnv(env);
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(cwd);
  mkdirSync(temp);
  replaceEnv({ PATH: root, TMPDIR: temp, TERN_PANE: "41", TERN_PANE_SOCKET: join(root, "socket") });
  const script = (name, body) => writeFileSync(join(root, name), `#!${process.execPath}\n${body}`, { mode: 0o700 });
  script("direnv", `console.log(JSON.stringify({ state: { foundRC: { allowed: Number(process.env.BLOCKED ?? 0) } } }));`);
  script("tern", `
    import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
    import { randomUUID } from "node:crypto";
    import { takeIdea } from ${JSON.stringify(new URL("./aside/launch.ts", import.meta.url).href)};
    const args = process.argv.slice(2);
    appendFileSync("calls", JSON.stringify(args) + "\\n");
    if (process.env.NO_RECEIPT) { console.log("{}"); process.exit(); }
    const id = args[args.indexOf("--session-id") + 1];
    const file = args.find(arg => arg.startsWith("OMP_ASIDE_DRAFT=")).slice("OMP_ASIDE_DRAFT=".length);
    const mode = statSync(file).mode;
    const queued = JSON.parse(readFileSync(file, "utf8"));
    process.env.OMP_ASIDE_DRAFT = file;
    const other = takeIdea(randomUUID());
    const draft = takeIdea(id);
    process.env.OMP_ASIDE_DRAFT = file;
    const replay = takeIdea(id);
    writeFileSync("receipt", JSON.stringify({ mode, other, queued, draft, replay }));
    console.log(JSON.stringify({ block: 42 }));
  `);
  const calls = () => existsSync(join(cwd, "calls"))
    ? readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { cwd, temp, calls };
}

test("only the addressed chat gets the private draft once, with no prompt on the command line", async t => {
  const { cwd, temp, calls } = fixture(t);
  assert.ok(Number.isSafeInteger(idea.id) && idea.id >= 2 ** 48);
  await openIdea({ ...idea, origin: "old-session" }, cwd);
  const [args, ...others] = calls();
  assert.deepEqual(others, []);
  assert.deepEqual(args.slice(0, 7), ["split", "41", "right", "--cwd", cwd, "--json", "--"]);
  for (const text of [idea.title, idea.why, idea.body]) assert.ok(!args.join(" ").includes(text));
  const id = args.at(-1);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(args.slice(args.indexOf(process.execPath)), [process.execPath, "--cwd", cwd, "--session-id", id]);
  const { mode, other, draft, replay } = JSON.parse(readFileSync(join(cwd, "receipt"), "utf8"));
  assert.equal(mode & 0o077, 0);
  assert.equal(other, undefined);
  assert.deepEqual(draft, idea);
  assert.equal(replay, undefined);
  assert.deepEqual(readdirSync(temp), []);
});

test("handoffs and unsent chips redact credentials even for already queued drafts", async t => {
  const { cwd, temp } = fixture(t);
  const old = {
    ...idea, title: "Authorization: Bearer private-marker", why: "token=private-marker",
    body: "Before\r\n  secret: >-\r\n    private-marker\r\n    private-marker\r\n  After\r\n" +
      "password:\r\n  private-marker\r\nAuthorization: Bearer\r\n  private-marker\r\nNext question",
  };
  await openIdea(old, cwd);
  const { queued, draft } = JSON.parse(readFileSync(join(cwd, "receipt"), "utf8"));
  assert.doesNotMatch(JSON.stringify(queued), /private-marker/);
  assert.match(queued.body, /^Before\r\n.*\r\n  After\r\n.*\r\nNext question$/s);
  assert.deepEqual(draft, queued);

  const file = join(temp, "aside-legacy.json");
  writeFileSync(file, JSON.stringify(old), { mode: 0o600 });
  process.env.OMP_ASIDE_DRAFT = file;
  const imported = takeIdea("legacy");
  assert.deepEqual(imported, queued);
  assert.doesNotMatch(reference(imported), /private-marker/);
  assert.equal(existsSync(file), false);
});

test("an ambiguous split is not retried and its unclaimed draft is removed", async t => {
  const { cwd, temp, calls } = fixture(t);
  process.env.NO_RECEIPT = "1";
  await assert.rejects(openIdea(idea, cwd), /Check for a new pane/);
  assert.equal(calls().length, 1);
  assert.deepEqual(readdirSync(temp), []);
});

test("no split for a focus alias or an unapproved direnv", async t => {
  const { cwd, temp, calls } = fixture(t);
  process.env.TERN_PANE = "@focused";
  await assert.rejects(openIdea(idea, cwd), /requires a Tern pane/);
  process.env.TERN_PANE = "41";
  process.env.BLOCKED = "1";
  await assert.rejects(openIdea(idea, cwd), /direnv has not allowed/);
  assert.deepEqual(calls(), []);
  assert.deepEqual(readdirSync(temp), []);
});
