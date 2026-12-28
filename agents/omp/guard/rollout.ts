import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Approval } from "./approval.ts";
import type { Upgrade } from "./policy.ts";
import { clusterFor, executable } from "./runtime.ts";

type Pool = { name: string; version: string; status: string };
type Cluster = { id: string; name: string; location: string; currentMasterVersion: string; status: string; nodePools: Pool[] };
export type Observations = {
  cluster: (step: Upgrade) => Promise<Cluster | undefined>;
  context: (name: string) => string | undefined;
  kube: (context: string, args: string[]) => Promise<string | undefined>;
};

// Never execute the submitted script. Read only the fields needed for a gate,
// with fixed binaries and argv independent of the command's cwd and environment.
const run = promisify(execFile);
async function read(tool: "gcloud" | "kubectl", args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run(executable(tool), args, { timeout: 10_000, maxBuffer: 256 * 1024, encoding: "utf8" });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

export const observations: Observations = {
  async cluster({ project, cluster, location }) {
    const text = await read("gcloud", ["container", "clusters", "describe", cluster, `--project=${project}`, `--location=${location}`,
      "--quiet", "--format=json(id,name,location,currentMasterVersion,status,nodePools)"]);
    if (!text) return;
    try { return JSON.parse(text); } catch { return; }
  },
  context: clusterFor,
  kube: (context, args) => read("kubectl", ["--context", context, "--request-timeout=8s", ...args]),
};

type Recovery = { context: string; namespace: string; rs: string; uid: string };
type Grant = {
  id: string;
  step: Upgrade;
  remaining: Map<string, string>;
  expires: number;
  eviction: boolean;
  recovery?: Recovery;
};

function identity(step: Upgrade): string {
  return `gke_${step.project}_${step.location}_${step.cluster}`;
}

function poolPlan(step: Upgrade, live: Cluster): Map<string, string> | undefined {
  if (typeof live.id !== "string" || !live.id || live.status !== "RUNNING" || live.name !== step.cluster || live.location !== step.location ||
      !live.currentMasterVersion || !Array.isArray(live.nodePools)) return;
  if (step.pool ? live.currentMasterVersion !== step.version : live.currentMasterVersion === step.version) return;
  const pools = new Map<string, string>();
  for (const pool of live.nodePools) {
    if (pool.status !== "RUNNING" || !pool.version || typeof pool.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(pool.name)) return;
    if (pool.version !== step.version) pools.set(pool.name, pool.version);
  }
  if (pools.size && (!step.pool || pools.has(step.pool))) return pools;
}

async function ready(io: Observations, step: Upgrade): Promise<boolean> {
  if (io.context(step.cluster) !== identity(step)) return false;
  if (!step.pool) return await io.kube(step.cluster, ["get", "--raw=/readyz"]) === "ok";
  const nodes = await io.kube(step.cluster, ["get", "nodes", "-l", `cloud.google.com/gke-nodepool=${step.pool}`,
    '-o=jsonpath={range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{" "}{.status.nodeInfo.kubeletVersion}{" "}{.spec.unschedulable}{"\\n"}{end}']);
  return !!nodes && nodes.split("\n").every(line => line.trimEnd() === `True v${step.version}` || line === `True v${step.version} false`);
}

// Only a single literal, UID-bound policy/v1 Eviction may use this grant. The
// API server enforces the disruption budget. Never retry as a raw pod delete.
const eviction = /^kubectl --context[= ]([\w.-]+) create --raw=\/api\/v1\/namespaces\/([a-z0-9-]+)\/pods\/([a-z0-9.-]+)\/eviction -f - <<< '([^'\r\n]+)'$/;

async function replicas(io: Observations, { context, namespace, rs, uid }: Recovery, recovering: boolean): Promise<boolean> {
  const state = await io.kube(context, ["get", "replicaset", rs, "-n", namespace,
    '-o=jsonpath={.metadata.uid} {.metadata.ownerReferences[?(@.controller==true)].kind} {.metadata.generation} {.status.observedGeneration} {.spec.replicas} {.status.availableReplicas} {.metadata.deletionTimestamp}']);
  const [id, owner, generation, observed, desired, available, deleting] = state?.split(" ") ?? [];
  return id === uid && owner === "Deployment" && !!generation && generation === observed && !deleting &&
    Number(desired) > 0 && Number(available) >= (recovering ? Number(desired) : Math.max(2, Number(desired)));
}

async function verifyEviction(io: Observations, grant: Grant, match: RegExpExecArray): Promise<Recovery | undefined> {
  const [, context, namespace, name, body] = match;
  const { step } = grant;
  if (!step.pool || context.startsWith("-") || namespace.startsWith("-") || name.startsWith("-") || io.context(context) !== identity(step)) return;
  const pod = await io.kube(context, ["get", "pod", name, "-n", namespace,
    '-o=jsonpath={.metadata.uid} {.spec.nodeName} {.metadata.ownerReferences[?(@.controller==true)].kind} {.metadata.ownerReferences[?(@.controller==true)].name} {.metadata.ownerReferences[?(@.controller==true)].uid} {.metadata.deletionTimestamp}']);
  const [podUID, node, kind, rs, uid, deleting] = pod?.split(" ") ?? [];
  if (!podUID || !node || node.startsWith("-") || kind !== "ReplicaSet" || !rs || rs.startsWith("-") || !uid || deleting) return;
  if (body !== JSON.stringify({ apiVersion: "policy/v1", kind: "Eviction", metadata: { name, namespace },
    deleteOptions: { preconditions: { uid: podUID } } })) return;
  const target = { context, namespace, rs, uid };
  const draining = await io.kube(context, ["get", "node", node, '-o=jsonpath={.metadata.labels.cloud\\.google\\.com/gke-nodepool} {.spec.unschedulable}']);
  if (draining !== `${step.pool} true` || !await replicas(io, target, false)) return;
  const live = await io.cluster(step);
  if (live?.id === grant.id && live.nodePools.some(p => p.name === step.pool && p.status === "RECONCILING")) return target;
}

// Per interactive branch, never persisted or inherited by workers. Consume a
// step before letting the command through; an async return is not completion.
export class Rollout {
  private grant?: Grant;
  private busy = false;
  private readonly io: Observations;

  constructor(io: Observations) { this.io = io; }

  private current(): Grant | undefined {
    if (this.grant && Date.now() >= this.grant.expires) this.grant = undefined;
    return this.grant;
  }

  async permitsEviction(source: string): Promise<boolean> {
    const grant = this.current();
    if (!grant?.eviction || this.busy) return false;
    const match = eviction.exec(source.trim());
    if (!match) return false;
    this.busy = true;
    try {
      const recovery = await verifyEviction(this.io, grant, match);
      if (!recovery || this.current() !== grant) return false;
      grant.eviction = false;
      grant.recovery = recovery;
      return true;
    } finally { this.busy = false; }
  }

  async upgrade(step: Upgrade, ask: (offer?: string) => Promise<Approval>): Promise<string | undefined> {
    if (this.busy) return "another rollout decision is in progress";
    this.busy = true;
    try {
      const grant = this.current();
      if (grant && (identity(grant.step) !== identity(step) || grant.step.version !== step.version ||
          !step.pool || !grant.remaining.has(step.pool))) {
        return "outside the approved rollout or already submitted; reconcile before resetting with /guard on";
      }
      const live = await this.io.cluster(step);
      const pools = live && poolPlan(step, live);
      if (grant) {
        const last = grant.step;
        if (!live || live.id !== grant.id || !pools || !step.pool || pools.get(step.pool) !== grant.remaining.get(step.pool) ||
            (last.pool && !live.nodePools.some(p => p.name === last.pool && p.version === step.version)) ||
            !await ready(this.io, last) || (grant.recovery && !await replicas(this.io, grant.recovery, true)) || this.current() !== grant) {
          return "previous rollout step or readiness not verified; reconcile before proceeding";
        }
        grant.remaining.delete(step.pool);
        grant.step = step;
        grant.recovery = undefined;
        return;
      }
      const offer = pools && `${step.project} / ${step.location} / ${step.cluster} → ${step.version}. ` +
        `First: ${step.pool ?? "control plane"}. Pools, one at a time: ${[...pools.keys()].join(", ")}. ` +
        "This turn only, up to 4 hours. No raw pod deletion. /guard on revokes.";
      const choice = await ask(offer);
      if (choice === true) return;
      if (!choice || !live || !pools) return "upgrade not approved";
      if (step.pool) pools.delete(step.pool);
      this.grant = { id: live.id, step, remaining: pools, expires: Date.now() + 4 * 60 * 60 * 1000, eviction: choice === "eviction" };
    } finally { this.busy = false; }
  }
}
