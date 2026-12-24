import type { Pins, Ticket } from "./model.ts";

// Persist identifiers, never titles, comments, API responses or URL credentials.
export type Selection = Pins & { omitted: string[] };
export const empty = (): Selection => ({ mrs: [], omitted: [] });
export const limit = 20;
const key = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d{0,9}$/;
const issuePath = /^\/browse\/([^/]+)\/?$/;
const mergePath = /^(\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)\/-\/merge_requests\/([1-9]\d{0,9})(?:\/|$)/;

function reference(text: string): Ticket | string | undefined {
  if (key.test(text)) return { key: text };
  if (text.length > 2048 || !/^(?:https|mr):\/\//i.test(text) || /[\\\s]|\/\.{1,2}\//.test(text)) return;
  const url = URL.parse(text);
  if (!url || url.port || url.username || url.password || !/^[a-z0-9.-]+$/i.test(url.hostname)) return;
  if (url.protocol === "https:" && /^[a-z0-9-]+\.atlassian\.net$/i.test(url.hostname)) {
    const id = issuePath.exec(url.pathname)?.[1];
    if (id && key.test(id)) return { key: id, url: `${url.origin}/browse/${id}` };
    return;
  }
  const path = url.protocol === "mr:"
    ? url.pathname.replace(/\/(\d+)(?:\/diff(?:\/\d+)?)?$/, "/-/merge_requests/$1")
    : url.pathname;
  const match = mergePath.exec(path);
  if (!match) return;
  const canonical = `https://${url.hostname.toLowerCase()}${match[1]}/-/merge_requests/${match[2]}`;
  if (canonical.length <= 2048) return canonical;
}

// A manual edit is a complete list, not an addition. A removed MR should not
// reappear at the very next title search, even after resuming this branch.
export function edit(pins: Selection, value: string): Selection | undefined {
  let ticket: Ticket | undefined;
  const mrs = new Set<string>();
  for (const word of value.trim().split(/\s+/)) {
    if (!word) continue;
    const ref = reference(word);
    if (!ref) return;
    if (typeof ref === "string") mrs.add(ref);
    else if (!ticket) ticket = ref;
    else return;
  }
  if (mrs.size > limit) return;
  const omitted = new Set(pins.omitted);
  if (pins.ticket && pins.ticket.key !== ticket?.key) omitted.add(pins.ticket.key);
  if (ticket) omitted.delete(ticket.key);
  for (const url of pins.mrs) omitted.add(url);
  for (const url of mrs) omitted.delete(url);
  return { ticket, mrs: [...mrs], omitted: [...omitted] };
}

export function include(pins: Selection, urls: string[]): Selection {
  let next = pins;
  for (const url of urls) {
    if (next.mrs.length === limit) break;
    if (reference(url) !== url || next.omitted.includes(url) || next.mrs.includes(url)) continue;
    if (next === pins) next = { ...pins, mrs: [...pins.mrs] };
    next.mrs.push(url);
  }
  return next;
}

// Only the user's own prompt can nominate a ticket. Ignore quoted examples,
// source code, standard identifiers, and keys embedded in unrelated URLs.
export function fromPrompt(pins: Selection, prompt: string): Selection {
  if (prompt.trimStart().startsWith("/")) return pins;
  const text = prompt.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/^\s*>.*$/gm, " ");
  const tickets = new Map<string, Ticket>();
  const urls: string[] = [];
  const mentions = /[a-z][a-z\d+.-]*:\/\/[^\s<>`"']+|(?<![\w/-])[A-Z][A-Z0-9]{1,9}-[1-9]\d{0,9}(?![\w/-])/gi;
  for (const [word] of text.matchAll(mentions)) {
    if (/^(?:UTF|SHA|RFC|ISO|CVE|HTTP|GPT|TLS|AES|RSA)-/.test(word)) continue;
    const ref = reference(word.replace(/[)\].,:;!?]+$/, ""));
    if (typeof ref === "string") urls.push(ref);
    else if (ref && (ref.url || !tickets.has(ref.key))) tickets.set(ref.key, ref);
  }
  if (tickets.size > 1) return pins;
  const [ticket] = tickets.values();
  if (ticket && (pins.omitted.includes(ticket.key) || (pins.ticket && pins.ticket.key !== ticket.key))) return pins;
  const attach = ticket && (!pins.ticket || (!pins.ticket.url && ticket.url));
  return include(attach ? { ...pins, ticket } : pins, urls);
}

// Recognize the result of a create, not a random URL printed in a build log.
export function created(pins: Selection, command: string, output: string): Selection {
  if (!/(?:^|[;&|\n])\s*glab\s+mr\s+create\b/.test(command)) return pins;
  const keys = command.match(/\b[A-Z][A-Z0-9]{1,9}-[1-9]\d{0,9}\b/g);
  if (pins.ticket && keys?.length && !keys.includes(pins.ticket.key)) return pins;
  const refs = output.match(/https:\/\/[^\s<>"']+\/-\/merge_requests\/[1-9]\d*\b/g);
  return refs?.length === 1 ? include(pins, refs) : pins;
}

export function identifiers(pins: Pins): string {
  return [pins.ticket?.url ?? pins.ticket?.key, ...pins.mrs].filter(Boolean).join("\n");
}
