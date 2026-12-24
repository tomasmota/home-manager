import { Buffer } from "node:buffer";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ReviewInput } from "./review.ts";

const SOURCE_BYTES = 32 * 1024;
const CONTEXT_BYTES = 2 * 1024;
const REQUESTS = 3;

// Omp masks registered secrets. Screen for common inline credentials too, without
// resolving references or rewriting anything the reviewer would see.
const credentialFields = [
  /(?:^|[^a-z0-9])(?:(?:access|refresh|id)?token|pass(?:word|wd)|(?:client)?secret|(?:api|private|secret(?:[-_]?access)?)[-_]?key|auth(?:orization)?)["']?\s*[:=]\s*/gi,
  /(?:--(?:[\w-]+-)?(?:token|password|passwd|secret|api-key|auth)|\bbearer)\s+/gi,
];
const reference = /^(?:["']?(?:bearer|basic)\s+)?["']?(?:\$\$[A-Z0-9_]+(?::[ULCM])?\$\$|\$[A-Z_]\w*|\$\{[A-Z_]\w*\})["']?(?:\s|$)/i;

function shareable(text: string, limit = CONTEXT_BYTES): boolean {
  if (text.length > limit || Buffer.byteLength(text) > limit) return false;
  if (/-----BEGIN [\w ]*PRIVATE KEY-----|:\/\/[^\s/@]+@|(?:^|\s)(?:-u|--user)[ =]+\S+:\S+/i.test(text)) return false;
  if (/\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[baprs]-|AIza|AKIA)[\w-]{12,}/.test(text)) return false;
  for (const field of credentialFields) {
    for (const match of text.matchAll(field)) {
      if (!reference.test(text.slice(match.index + match[0].length))) return false;
    }
  }
  return true;
}

function recentRequests(ctx: ExtensionContext): string[] {
  const branch = ctx.sessionManager.getBranch();
  const requests: string[] = [];
  let seen = 0;
  for (let i = branch.length - 1; i >= 0 && seen < REQUESTS; i--) {
    const entry = branch[i];
    if (entry.type === "reset_boundary") break;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "user" || message.synthetic || message.parentIrc) continue;
    let text = "";
    if (typeof message.content === "string") text = message.content;
    else {
      for (const part of message.content) {
        if (part.type !== "text") continue;
        text += (text ? "\n" : "") + part.text;
        if (text.length > CONTEXT_BYTES) break;
      }
    }
    if (text.length <= CONTEXT_BYTES && !text.trim()) continue;
    // An omitted request still occupies its slot. Never backfill with older advice.
    seen++;
    if (shareable(text)) requests.push(text);
  }
  return requests.reverse();
}

export function reviewPayload(ctx: ExtensionContext, input: ReviewInput): string | undefined {
  const { tool, language, where, reason, source, intent } = input;
  if (!shareable(source, SOURCE_BYTES) || !shareable(language) || !shareable(where) || !shareable(reason)) return;
  try {
    return JSON.stringify({
      tool, language, where, reason, source,
      intent: intent && shareable(intent) ? intent : undefined,
      userRequests: recentRequests(ctx),
    });
  } catch {
    // Session errors can contain private details. Fall back to the local decision.
    return undefined;
  }
}
