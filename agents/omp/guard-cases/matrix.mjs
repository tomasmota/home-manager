import cluster from "./cluster.mjs";
import cloud from "./cloud.mjs";
import http from "./http.mjs";
import shell from "./shell.mjs";
import state from "./state.mjs";
import evalCases from "./eval.mjs";

const suites = { cluster, cloud, http, shell, state, eval: evalCases };
const projects = new Map([
  ["blue", "example-prod"],
  ["green", "example-dev"],
  ["hub", "example-control"],
]);
const contexts = new Map([
  ["/tmp/prod-config", "prod"],
  ["/tmp/dev-config", "dev"],
]);

function fixture(runtime) {
  const active = runtime === "unknown" ? undefined : runtime;
  return {
    env: {},
    kubeContext: path => path === undefined ? active : contexts.get(path),
    aiCluster: () => runtime === "ai" ? "gke_example-lab_us-central1_ai" : undefined,
    gcloudProject: name => name === undefined ? active : projects.get(name),
  };
}

export function evaluate(guard) {
  const results = [];
  for (const [suite, cases] of Object.entries(suites)) {
    for (const { command, code, expect, off = expect, cwd = "/work/infra/live/dev", runtime = "dev" } of cases) {
      const input = code ?? command;
      const check = code === undefined ? guard.check : guard.checkEval;
      for (const on of [true, false]) {
        const actual = check(input, cwd, on, fixture(runtime))?.level ?? "allow";
        results.push({ suite, input, cwd, runtime, on, expected: on ? expect : off, actual });
      }
    }
  }
  return results;
}
