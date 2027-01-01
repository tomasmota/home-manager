import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keptStore } from "./aside/kept.ts";

const idea = { origin: "019401ab-1234-7000-8000-000000000001", id: 1, title: "Split view", why: "Compare drafts", body: "Show both drafts." };
const other = { ...idea, origin: "019401ab-1234-7000-8000-000000000002", body: "Compare two revisions." };

function directory(t) {
  const base = mkdtempSync(join(tmpdir(), "aside-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, "kept");
}

test("overlapping chats independently keep and unkeep the same title and number", t => {
  const root = directory(t);
  const a = keptStore(root), b = keptStore(root);
  assert.deepEqual(a.list(), []);
  b.remove(other);
  assert.equal(existsSync(root), false);
  a.save(idea);
  b.save(other);
  const revised = { ...idea, body: "Show the changes inline." };
  a.save(revised);
  assert.deepEqual(new Set(keptStore(root).list()), new Set([revised, other]));
  a.remove(idea);
  a.remove(idea);
  assert.deepEqual(b.list(), [other]);
});

test("only the selected idea is written, in a private directory and file", t => {
  const root = directory(t);
  keptStore(root).save({ ...idea, transcript: "not part of this idea" });
  const [name] = readdirSync(root);
  const path = join(root, name);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), idea);
});

test("old keeps are redacted in memory and new keeps on disk without losing the outline", t => {
  const root = directory(t);
  const store = keptStore(root);
  const headings = "### 1. Auth: missing validation\n2. Validate Bearer tokens on upgrade\n* Password: still using a short hash";
  const item = {
    ...idea, title: "Bearer private-marker", why: "--password private-marker",
    body: `${headings}\n### 3. Check token=private-marker\n- Password: private-marker\napi_key: |\n  private-marker\n  private-marker\nNext question`,
  };
  store.save(item);
  const path = join(root, readdirSync(root)[0]);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.doesNotMatch(JSON.stringify(saved), /private-marker/);
  assert.ok(saved.body.startsWith(`${headings}\n### 3. [redacted]\n- [redacted]\n`));
  assert.ok(saved.body.endsWith("\nNext question"));

  const legacy = JSON.stringify(item);
  writeFileSync(path, legacy);
  assert.deepEqual(store.list(), [saved]);
  assert.equal(readFileSync(path, "utf8"), legacy);
});

test("invalid identities cannot access paths or masquerade as another keep", t => {
  const root = directory(t);
  const store = keptStore(root);
  for (const change of [{ origin: "../outside" }, { id: "1" }, { id: -1 }, { id: 1.5 }, { id: 2 ** 53 }]) {
    assert.throws(() => store.save({ ...idea, ...change }), TypeError);
    assert.throws(() => store.remove({ ...idea, ...change }), TypeError);
  }
  store.save(idea);
  const path = join(root, readdirSync(root)[0]);
  store.save(other);
  for (const text of ["{", "null", JSON.stringify(other), JSON.stringify({ ...idea, body: {} })]) {
    writeFileSync(path, text);
    assert.deepEqual(store.list(), [other]);
  }
});

test("failed publication leaves no draft and filesystem errors reach the caller", t => {
  const root = directory(t);
  const store = keptStore(root);
  store.save(idea);
  const [name] = readdirSync(root);
  store.remove(idea);
  mkdirSync(join(root, name));
  assert.throws(() => store.save(idea));
  assert.deepEqual(readdirSync(root), [name]);
  assert.throws(() => store.remove(idea));
  store.save(other);
  const file = join(root, readdirSync(root).find(entry => entry !== name));
  assert.throws(() => keptStore(file).list(), { code: "ENOTDIR" });
});
