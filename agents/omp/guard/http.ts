import { decide, parseArgs, type Command, type Intent } from "./policy.ts";

const DATA = "-d --data --data-ascii --data-binary --data-raw --data-urlencode --json -F --form --form-string".split(" ");
const VALUES = `${DATA.join(" ")} -T --upload-file -X --request --url -H --header -K --config ` +
  "-o --output -w --write-out -u --user -A --user-agent -e --referer -b --cookie -x --proxy --url-query";

function endpoint(raw: string, method: string): Intent | undefined {
  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    return;
  }
  if (!/^https?:$/.test(url.protocol)) return;
  const service = /^(.+)\.googleapis\.com\.?$/.exec(url.hostname)?.[1];
  if (!service) return;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).replace(/\/+$/, "");
  } catch {
    return { risk: "ask", rule: "unknown-operation", reason: "unrecognized Google Cloud resource path" };
  }
  if (method === "POST" && ((service === "logging" && path === "/v2/entries:list") ||
      (service === "cloudresourcemanager" && /^\/v\w+\/(organizations|folders):search$/.test(path)) ||
      /^\/v\w+\/(?:projects|organizations|folders|billingAccounts)\/[^:]+:(getIamPolicy|testIamPermissions)$/.test(path))) return;

  if (method === "DELETE" && service === "cloudresourcemanager" && /^\/v[\w.]+\/projects\/[^/]+$/.test(path)) {
    return { risk: "deny", rule: "project-deletion", reason: "deletes a Google Cloud project" };
  }
  if (/^(cloudbilling|billingbudgets|orgpolicy|accesscontextmanager)$/.test(service) ||
      /^\/v[\w.]+\/(organizations|folders|billingAccounts)(?:[/:]|$)/.test(path)) {
    return { risk: "deny", rule: "organization-policy", reason: "changes Google Cloud organization, folder, billing or perimeter policy" };
  }

  // Storage JSON, path-style XML and virtual-hosted XML all address buckets directly.
  const json = /^\/(?:upload\/)?storage\/v1\/b\/([^/]+)/.exec(path);
  const virtual = /^(.+)\.storage$/.exec(service)?.[1];
  const bucket = virtual ?? (service === "storage" ? json?.[1] ?? path.split("/", 2)[1] : service === "www" ? json?.[1] : undefined);
  if (bucket) {
    if (method === "DELETE") return { risk: "destructive", targets: [bucket] };
    if ((!json && method === "PUT" && (virtual ? path : /^\/[^/]+\//.test(path))) ||
        (method === "POST" && /^\/upload\/storage\/v1\/b\/[^/]+\/o$/.test(path))) {
      return { risk: "change", targets: [bucket] };
    }
  }

  // Never infer a destination from the request body or a quota/billing project.
  const project = /^\/(?:[\w-]+\/)?(?:v[\w.]+|beta|alpha)\/projects\/([^/:]+)/.exec(path)?.[1];
  if (project && !bucket) {
    if (method === "DELETE") {
      if (service === "compute" && /\/zones\/[^/]+\/instances\/[^/]+$/.test(path)) return { risk: "change", targets: [project] };
      if (/\/(clusters|nodePools|instances|disks|secrets|snapshots|databases|datasets|tables|backups|repositories|topics|subscriptions|serviceAccounts)\/[^/]+$/.test(path)) {
        return { risk: "destructive", targets: [project] };
      }
    }
    if (/:(destroy|purge|bulkDelete|truncate|flush)$/.test(path)) return { risk: "destructive", targets: [project] };
    if (method === "POST" && service === "compute" && /\/instances\/[^/]+\/(start|stop|reset)$/.test(path)) {
      const autoEligible = /^https:\/\/compute\.googleapis\.com\/compute\/v1\/projects\/[\w-]+\/zones\/[\w-]+\/instances\/[\w-]+\/start$/.test(raw);
      return { risk: "change", targets: [project], autoEligible };
    }
    if (method === "POST" && service === "pubsub" && /\/topics\/[^/]+:publish$/.test(path)) return { risk: "change", targets: [project] };
  }
  return { risk: "ask", rule: "api-mutation", reason: "Google Cloud API mutation" };
}

export function cloudHttp({ tool, args }: Command): Intent | undefined {
  if (tool !== "curl") return;
  let approval: Intent | undefined;
  let guarded: Intent | undefined;
  let eligible = true;
  // --next resets request options. A later transfer must not mask an earlier denial.
  for (let start = 0, end = 0; end <= args.length; end++) {
    if (end < args.length && args[end] !== "--next" && args[end] !== "-:") continue;
    const transfer = args.slice(start, end);
    for (let i = 0; i < transfer.length; i++) {
      // The short-option normalization below can hide redirects or disabled TLS checks.
      if (/^-[fsSkLviqNg46]*[kL]/.test(transfer[i])) eligible = false;
      transfer[i] = transfer[i].replace(/^-[fsSkLviqNg46]+(?=[XHTdFIG])/, "-");
    }
    start = end + 1;
    const opts = parseArgs(transfer, VALUES);
    const urls = [...opts.pos, ...opts.tail, ...opts.values("--url")];
    const headers = opts.values("-H", "--header");
    // Check even transfers that have no static finding (e.g. GET with file output).
    if (!urls.length || !urls.every(url => /^https:\/\/[\w.-]+\.googleapis\.com\/[\w./:-]+$/.test(url)) ||
        !opts.only("-X", "--request", "--url", "-s", "-S", "-sS", "-f", "-fsS", "--silent", "--show-error", "--fail",
          "-H", "--header", "-d", "--data", "--data-raw", "--json", "-I", "--head") ||
        opts.values("-X", "--request").length > 1 ||
        headers.some(h => !/^(?:authorization|content-type|accept):[^\r\n$]*$/i.test(h)) ||
        opts.values(...DATA).some(body => body !== "" && body !== "{}")) eligible = false;
    let method = opts.last("-X", "--request")?.toUpperCase();
    if (!method) {
      if (opts.has("-T", "--upload-file")) method = "PUT";
      else if (opts.has("-G", "--get", "-I", "--head")) continue;
      else if (opts.has(...DATA)) method = "POST";
      else if (opts.has("-K", "--config")) method = "unknown";
      else continue;
    }
    if (method === "GET" || method === "HEAD") continue;
    if (method === "POST") {
      for (const header of headers) {
        if (/^x-http-method-override:\s*delete\s*$/i.test(header)) method = "DELETE";
      }
    }
    for (const raw of urls) {
      const intent = endpoint(raw, method);
      if (!intent?.autoEligible) eligible = false;
      if (!intent) continue;
      // Compare transfers independently: a dev deletion and a prod write are not a prod deletion.
      const level = decide(tool, intent, false)?.level;
      if (level === "deny") return intent;
      if (level === "ask") approval = intent;
      else if (intent.risk === "destructive") guarded = intent;
    }
  }
  const best = approval ?? guarded;
  return best?.autoEligible && !eligible ? { ...best, autoEligible: false } : best;
}
