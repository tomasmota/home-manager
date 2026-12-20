import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import type { Env, Runtime, RuntimeContext } from "./policy.ts";

function expandHome(path: string, env: Env): string {
  return env.HOME && (path === "~" || path.startsWith("~/")) ? env.HOME + path.slice(1) : path;
}

// Paths can come from the command under review. Don't follow a leaf symlink,
// open a device, block on a pipe or let a growing file defeat the size bound.
function configFile(path: string, env: Env): string | undefined {
  const file = expandHome(path, env);
  if (!file || file.startsWith("~") || file.includes("$") || /(?:^|\/)\.\.(?:\/|$)/.test(file)) return;
  let fd: number | undefined;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) return;
    const data = Buffer.allocUnsafe(stat.size);
    if (readSync(fd, data, 0, data.length, 0) === data.length) return data.toString("utf8");
  } catch {
    // Missing or unreadable configuration leaves the target unknown.
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function scalar(raw: string): string | undefined {
  const value = raw.trim();
  if (!value || /^[#;]/.test(value)) return;
  if (value.startsWith('"') || value.startsWith("'")) {
    const end = value.lastIndexOf(value[0]);
    return end > 1 ? value.slice(1, end) : undefined;
  }
  const comment = value.search(/[ \t][#;]/);
  return comment === -1 ? value : value.slice(0, comment).trimEnd();
}

function currentContext(text: string): string | undefined {
  const content = text.trimStart();
  if (content.startsWith("{")) {
    try {
      const context = JSON.parse(content)["current-context"];
      return typeof context === "string" && context ? context : undefined;
    } catch {
      return;
    }
  }
  const match = /^(?:current-context|"current-context"|'current-context')[ \t]*:[ \t]*([^\r\n]*)/m.exec(content);
  return match ? scalar(match[1]) : undefined;
}

function kubeContext(env: Env, override?: string): string | undefined {
  const paths = override || env.KUBECONFIG || "~/.kube/config";
  for (const path of paths.split(":")) {
    const text = configFile(path, env);
    const context = text && currentContext(text);
    if (context) return context;
  }
}

function gcloudProject(env: Env, configName?: string, gcloudDir?: string): string | undefined {
  if (!configName && env.CLOUDSDK_CORE_PROJECT) return env.CLOUDSDK_CORE_PROJECT;
  const dir = gcloudDir || env.CLOUDSDK_CONFIG || "~/.config/gcloud";
  const name = configName || env.CLOUDSDK_ACTIVE_CONFIG_NAME || configFile(`${dir}/active_config`, env)?.trim() || "default";
  if (!/^[\w][\w.-]*$/.test(name)) return;
  const text = configFile(`${dir}/configurations/config_${name}`, env);
  if (!text) return;
  let core = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) core = /^\[core\]\s*(?:[#;].*)?$/i.test(trimmed);
    else if (core) {
      const match = /^project\s*=\s*(.*)$/i.exec(trimmed);
      if (match) return scalar(match[1]);
    }
  }
}

export function runtimeFor(input: RuntimeContext = {}): Runtime {
  const env = input.env ?? process.env;
  return {
    env,
    kubeContext: input.kubeContext ?? (path => kubeContext(env, path)),
    gcloudProject: input.gcloudProject ?? ((name, dir) => gcloudProject(env, name, dir)),
  };
}
