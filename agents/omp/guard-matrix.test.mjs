import assert from "node:assert/strict";
import test from "node:test";
import * as guard from "./guard.ts";
import { evaluate } from "./guard-cases/matrix.mjs";

const groups = Map.groupBy(evaluate(guard), row => `${row.suite} (guard ${row.on ? "on" : "off"})`);
for (const [name, rows] of groups) {
  test(`infrastructure guard: ${name}`, () => {
    const failures = [];
    for (const { input, cwd, runtime, expected, actual } of rows) {
      if (expected !== actual) {
        failures.push(`expected ${expected}, got ${actual} [${runtime}, ${cwd}]: ${JSON.stringify(input)}`);
      }
    }
    if (failures.length) assert.fail(failures.join("\n"));
  });
}
