import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { check } from "./guard.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    file(name, contents) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
      return path;
    },
    expect(command, expected, env = {}) {
      const result = check(command, root, true, { env: { HOME: root, ...env } });
      assert.equal(result?.level, expected, command);
    },
  };
}

const removeNamespace = "kubectl delete namespace preview";
const restart = "kubectl rollout restart deployment/web";
const destroyKey = "gcloud kms keys versions destroy 2 --key=logs --keyring=app --location=global";
const start = "gcloud compute instances start worker --zone=us-central1-a";

test("quoted YAML current context protects production unless explicitly overridden", t => {
  const { file, expect } = fixture(t);
  file(".kube/config", `apiVersion: v1
kind: Config
current-context: "example-prod" # active cluster
contexts:
- name: example-prod
  context: {cluster: example-prod}
- name: dev
  context: {cluster: dev}
`);
  expect(removeNamespace, "deny");
  expect(restart, "ask");
  expect(`${removeNamespace} --context=dev`, "ask");
  expect(`${restart} --context=dev`, undefined);
});

test("KUBECONFIG skips missing files, uses the first current context and yields to --kubeconfig", t => {
  const { root, file, expect } = fixture(t);
  file(".kube/config", "current-context: dev\n");
  const first = file("first", JSON.stringify({ "current-context": "example-prod" }));
  const second = file("second", "current-context: 'dev'\n");
  const env = { KUBECONFIG: [join(root, "missing"), first, second].join(delimiter) };
  expect(removeNamespace, "deny", env);
  expect(`${removeNamespace} --kubeconfig=second`, "ask", env);
  expect(`${removeNamespace} --kubeconfig=first`, "deny");
  expect(removeNamespace, "ask", { KUBECONFIG: [second, first].join(delimiter) });
  expect(restart, "ask");
});

test("missing and unreadable config files never authorize writes", t => {
  const { root, expect } = fixture(t);
  expect(restart, "ask");
  expect(start, "ask");
  expect(`${start} --configuration=dev`, "ask");
  // A directory cannot be read as a file, even by a privileged test runner.
  mkdirSync(join(root, ".kube/config"), { recursive: true });
  mkdirSync(join(root, ".config/gcloud/configurations/config_dev"), { recursive: true });
  expect(restart, "ask");
  expect(`${start} --configuration=dev`, "ask");
});

test("gcloud resolves aliases from core.project, not their names or unrelated sections", t => {
  const { file, expect } = fixture(t);
  const configs = ".config/gcloud/configurations";
  file(".config/gcloud/active_config", "123\n");
  file(`${configs}/config_123`, "[other]\nproject = example-dev\n[core]\nproject = example-prod\n");
  file(`${configs}/config_release`, "[core]\nproject = example-dev\n[other]\nproject = example-prod\n");
  file(`${configs}/config_dev`, "[other]\nproject = example-dev\n");
  file(`${configs}/config_green`, "[core]\nproject = shared-tools\n");
  file(`${configs}/config_blue`, "[core]\nproject = example-control\n");
  expect(destroyKey, "deny");
  expect(`${destroyKey} --configuration=123`, "deny", { CLOUDSDK_ACTIVE_CONFIG_NAME: "release" });
  expect(`${start} --configuration release`, undefined);
  expect(`${start} --configuration=dev`, "ask");
  expect(`${start} --configuration=green`, "ask");
  expect(`${start} --configuration=blue`, "ask");
  for (const name of ["release", "green", "blue", "123"]) {
    expect(start, "ask", { CLOUDSDK_ACTIVE_CONFIG_NAME: name });
  }
});

test("gcloud project flag overrides the environment, which overrides the selected configuration", t => {
  const { root, file, expect } = fixture(t);
  file("sdk/active_config", "release\n");
  file("sdk/configurations/config_release", "[core]\nproject = example-prod\n");
  file("sdk/configurations/config_green", "[core]\nproject = example-dev\n");
  const env = { CLOUDSDK_CONFIG: join(root, "sdk") };
  expect(destroyKey, "deny", env);
  expect(destroyKey, "ask", { ...env, CLOUDSDK_ACTIVE_CONFIG_NAME: "green" });
  expect(`${destroyKey} --configuration=release`, "deny", { ...env, CLOUDSDK_ACTIVE_CONFIG_NAME: "green" });
  expect(destroyKey, "ask", { ...env, CLOUDSDK_CORE_PROJECT: "example-dev" });
  const prod = { ...env, CLOUDSDK_CORE_PROJECT: "example-prod" };
  expect(`${destroyKey} --configuration=green`, "deny", prod);
  expect(`${start} --project=example-dev`, undefined, prod);
  expect(`${destroyKey} --project=example-prod`, "deny", { ...env, CLOUDSDK_CORE_PROJECT: "example-dev" });
});
