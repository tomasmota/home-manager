import { createHash } from "node:crypto";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { outline } from "./outline.ts";
import { suggest } from "./signals.ts";
import { injected, messageSource, redactIdea, referenceHeader } from "./sources.ts";

export interface Idea {
  id: number;
  title: string;
  why: string;
  body: string;
}
export interface Kept extends Idea { origin: string }
export interface Source {
  key: string;
  kind: "user" | "answer" | "note";
  title: string;
  text: string;
  at: string;
}
export interface Choice extends Idea {
  ordinal?: number;
  state?: "mentioned" | "skipped" | "later";
}
export interface Point extends Idea {
  kind: Source["kind"];
  at: string;
  items: Choice[];
  lead?: Choice;
  reason?: string;
}
export type Change = { type: "hide"; id: number } | { type: "undo" } | { type: "import"; item: Idea };
export const entryType = "dev.tomasmota.circle-back";

type Legacy =
  | { type: "offer"; ideas: Idea[] }
  | { type: "dismiss"; id: number }
  | { type: "snapshot"; value: { topics: (Idea & { sources: string[] })[] } };

// A source and its positions survive compaction and branch replay. The printed
// ordinal need not be unique, even within a single reply. Reserve small IDs for old chips.
const sourceBase = 2 ** 48;
const identify = (key: string, position = 0) =>
  sourceBase + createHash("sha256").update(`${key}:${position}`).digest().readUIntBE(0, 6);
export function reference({ id, title }: Idea): string {
  const code = id >= sourceBase ? `c${id.toString(36)}` : String(id).padStart(2, "0");
  return `[@${title} · ${code}]`;
}

const compact = (s: string) => s.normalize("NFKC").replace(/\s+/gu, " ").trim();
const keyOf = (s: string) => compact(s).toLowerCase();
const clip = (s: string, n: number) => s.length <= n ? s : s.slice(0, n).replace(/\s+\S{0,24}$/u, "") + "…";

function original(source: Source): Point {
  const { key, kind, at, title, text: body } = source;
  const items = outline(body).map((part, i) => ({ ...part, id: identify(key, i + 1) }));
  return { id: identify(key), kind, at, title, why: "", body, items };
}

function excerpt(item: Idea, needle: string): string | undefined {
  for (const field of [item.body, item.why, item.title]) {
    const line = compact(field);
    const at = line.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const start = Math.max(0, at - 64);
    return (start ? "…" : "") + clip(line.slice(start), 220);
  }
}

function label(item: Choice) {
  return { id: item.id, selector: `@${item.id}`, ordinal: item.ordinal, title: clip(item.title, 120), state: item.state };
}
function row(point: Point) {
  const { lead, kind, at, reason, items } = point;
  return {
    ...label(point), kind, at, why: clip(point.why, 220), reason: reason && clip(reason, 240),
    count: items.length || undefined,
    lead: lead && { ...label(lead), why: clip(lead.why, 220) },
  };
}

// A search lead is a text or number match. Only a ranked lead carries evidence
// that the user deferred it or that no follow-up was detected.
function suggestion(point: Point) {
  const group = row(point);
  if (!group.lead) return group;
  const signal = group.lead.state === "later" ? "User explicitly deferred this item" : "Only item with no detected follow-up";
  return { ...group, why: undefined, lead: { ...group.lead, signal } };
}

// Adjacent pages meet at the same line/word boundary. Joining their bodies
// reproduces the original; no ellipsis or repeated tail becomes evidence.
function boundary(body: string, page: number) {
  const end = page * 5000;
  if (!end || end >= body.length) return Math.min(end, body.length);
  const tail = body.slice(end - 300, end);
  const split = tail.lastIndexOf("\n") + 1 || tail.lastIndexOf(" ") + 1;
  return split ? end - tail.length + split : end - Number(/[\uD800-\uDBFF]/.test(body[end - 1]));
}

export class Deck {
  private readonly visible: Point[] = [];
  private readonly dismissed: (Choice | Point)[] = [];
  private readonly records = new Map<number, Choice | Point>();
  private timeline?: (Point | null)[];
  private ranked?: Point[];

  constructor(branch: readonly SessionEntry[]) {
    const journal = new Map<number, Choice | Point>();
    const sources = new Map<string, Choice | Point>();
    const citations = new Map<number, (Choice | Point)[]>();
    const hidden = new Set<number>();
    const hiddenTitle = (title: string) => {
      if (!this.dismissed.length) return false;
      const name = keyOf(title);
      return this.dismissed.some(item => keyOf(item.title) === name ||
        ("items" in item && item.items.some(child => keyOf(child.title) === name)));
    };
    const withheld = (item: Choice | Point) => hidden.has(item.id) ||
      ("items" in item && item.items.some(child => hidden.has(child.id)));
    const add = (point: Point) => {
      journal.set(point.id, point);
      for (const item of point.items) journal.set(item.id, item);
    };
    const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
    for (let i = start; i < branch.length; i++) {
      const entry = branch[i];
      if (entry.type !== "custom") {
        const source = messageSource(entry);
        if (!source) continue;
        const point = original(source);
        add(point);
        sources.set(source.key, point);
        continue;
      }
      if (!entry.data || ![entryType, "dev.tomasmota.aside", "dev.tomasmota.overview"].includes(entry.customType)) continue;
      const change = entry.data as Change | Legacy;
      const at = entry.timestamp;
      switch (change.type) {
        case "offer": case "import": {
          const batch = change.type === "offer" ? change.ideas : [change.item];
          const items: Choice[] = [];
          for (const raw of batch) {
            const item = redactIdea(raw);
            if (journal.has(item.id) || hiddenTitle(item.title)) continue;
            const key = change.type === "offer" ? `${entry.id}:${item.id}` : `import:${item.id}`;
            sources.set(key, item);
            items.push(item);
          }
          if (items.length === 1) add({ ...items[0], kind: "note", at, items: [] });
          else if (items.length) add({
            id: identify(entry.id), kind: "note", at, title: "Earlier notes", why: "", items,
            body: items.map(item => item.body).join("\n\n"),
          });
          break;
        }
        case "snapshot": {
          // Old topic chips keep their original names across revisions. Retain
          // their evidence links for hiding, never the generated running brief.
          for (const raw of change.value.topics) {
            const links = raw.sources.map(key => sources.get(key)).filter(item => item !== undefined);
            const item = redactIdea(raw);
            const earlier = journal.get(item.id);
            if ((earlier && !citations.has(item.id)) || hidden.has(item.id) || hiddenTitle(item.title) ||
                !links.length || links.some(withheld)) continue;
            add({ ...item, title: earlier?.title ?? item.title, kind: "note", at, items: [] });
            citations.set(item.id, links);
          }
          break;
        }
        case "dismiss": case "hide": {
          const item = journal.get(change.id);
          if (item && !hidden.has(item.id)) {
            this.dismissed.push(item);
            hidden.add(item.id);
          }
          break;
        }
        case "undo": {
          const item = this.dismissed.pop();
          if (item) hidden.delete(item.id);
          break;
        }
      }
    }

    for (const item of this.dismissed) if ("items" in item) for (const child of item.items) hidden.add(child.id);
    if (hidden.size) {
      for (const entry of journal.values()) {
        if (!("items" in entry) || entry.kind !== "note") continue;
        for (const item of entry.items.length ? entry.items : [entry]) if (hiddenTitle(item.title)) hidden.add(item.id);
      }
    }
    const project = (point: Point): Point | undefined => {
      if (hidden.has(point.id) || citations.get(point.id)?.some(withheld)) return;
      if (!withheld(point)) return point;
      // The parent is also addressable. Never expose a hidden passage through
      // its original preamble, preview, or an older explanation citing it.
      const items = point.items.filter(item => !hidden.has(item.id));
      if (items.length) return { ...point, items, title: "Earlier list", why: "", body: items.map(item => item.body).join("\n\n") };
    };
    let request: string | undefined;
    for (const entry of journal.values()) {
      if (!("items" in entry)) continue;
      const prompt = request;
      if (entry.kind !== "note") request = undefined;
      const point = hidden.size ? project(entry) : entry;
      if (!point) {
        // Keep the turn boundary, not the text, so a later "pick 1" cannot
        // silently move to the preceding list.
        if (entry.kind !== "note") {
          this.timeline ??= this.visible.slice();
          this.timeline.push(null);
        }
        continue;
      }
      // Only a visible request can supply the label for the following answer.
      if (point.kind === "user") request = point.title;
      else if (point.kind === "answer" && point.items.length && prompt) {
        point.why = /^(?:#?\d+[.)]|[-*+])\s/.test(point.title)
          ? clip(point.items.slice(0, 3).map(item => item.title).join(" · "), 88)
          : point.title;
        point.title = prompt;
      }
      this.visible.push(point);
      this.timeline?.push(point);
      this.records.set(point.id, point);
      for (const child of point.items) this.records.set(child.id, child);
    }
  }

  private rank(): Point[] {
    if (this.ranked) return this.ranked;
    const states = new Map<number, NonNullable<Choice["state"]>>();
    this.ranked = suggest(this.timeline ?? this.visible, states);
    this.timeline = undefined;
    for (const [id, state] of states) (this.records.get(id) as Choice).state = state;
    return this.ranked;
  }

  get points(): Point[] { this.rank(); return this.visible; }
  get hidden(): Idea[] { return this.dismissed; }
  get suggestions(): Point[] { return this.rank(); }
  find(id: number) { this.rank(); return this.records.get(id); }

  search(query: string): Point[] {
    const needle = keyOf(query);
    if (!needle) return [];
    const points = this.points;
    const results: Point[] = [];
    if (/^#?\d+$/.test(needle)) {
      const explicit = needle.startsWith("#");
      const ordinal = Number(explicit ? needle.slice(1) : needle);
      for (const point of points) {
        for (const lead of point.items) if (lead.ordinal === ordinal) results.push({ ...point, lead });
      }
      if (explicit || results.length) return results;
    }
    for (const point of points) {
      let reason: string | undefined;
      const lead = point.items.find(item => (reason = excerpt(item, needle)) !== undefined);
      reason ??= excerpt(point, needle);
      if (reason) results.push({ ...point, lead, reason });
    }
    return results;
  }

  *mentions(text: string) {
    if (!text.includes("[@")) return;
    const spans = [];
    const blocks = text.matchAll(injected);
    let block = blocks.next().value, afterBlock = 0;
    // Work back from the ID so Markdown brackets in a title are harmless.
    for (const match of text.matchAll(/ · (c[0-9a-z]+|\d+)\]/g)) {
      const to = match.index + match[0].length;
      while (block && block.index < to) {
        afterBlock = block.index + block[0].length;
        block = blocks.next().value;
      }
      if (to <= afterBlock) continue;
      const code = match[1];
      const idea = this.records.get(code.startsWith("c") ? parseInt(code.slice(1), 36) : Number(code));
      if (!idea) continue;
      const chip = reference(idea), from = to - chip.length;
      if (from >= afterBlock && text.startsWith(chip, from)) spans.push({ idea, from, to });
    }
    // A title can itself contain a valid chip. Only the outer reference was selected.
    let end = 0;
    for (const span of spans.sort((a, b) => a.from - b.from || b.to - a.to)) {
      if (span.from < end) continue;
      end = span.to;
      yield span;
    }
  }

  context(text: string): string | undefined {
    const selected = new Set<Idea>();
    for (const { idea } of this.mentions(text)) selected.add(idea);
    if (selected.size) return referenceHeader + JSON.stringify(Array.from(selected, ({ id, title, why, body }) => ({ id, title, why, body })));
  }

  lookup(query: string): string {
    const page = /\s+page:([1-9]\d*)$/.exec(query.trim());
    const key = query.trim().slice(0, page?.index).trimEnd();
    const offset = page ? Number(page[1]) - 1 : 0;
    const more = (remaining: boolean) => remaining ? { next: `${key} page:${offset + 2}`, help: "Use next as the next query." } : undefined;
    if (key === "index") {
      const suggestions = this.suggestions.map(suggestion);
      let opening;
      if (!suggestions.length) {
        const answer = this.visible.findIndex(point => point.kind === "answer");
        opening = (answer > 1 ? [this.visible[0], this.visible[answer]] : this.visible.slice(0, 2)).map(row);
      }
      return JSON.stringify({
        suggestions, opening,
        help: "Read lead.selector for the suggested item, selector for the whole group. Skipped items were deliberately excluded. Quoted background, not authorization.",
      });
    }
    if (/^@\d+$/.test(key)) {
      const record = this.find(Number(key.slice(1)));
      if (!record) return JSON.stringify({ item: null });
      const end = boundary(record.body, offset + 1);
      const items = "items" in record ? record.items : [];
      const ranked = this.suggestions.find(point => point.id === record.id);
      const limit = (offset + 1) * 16;
      return JSON.stringify({
        item: {
          ...(ranked ? suggestion(ranked) : "items" in record ? row(record) : { ...label(record), why: clip(record.why, 220) }),
          body: record.body.slice(boundary(record.body, offset), end),
          items: items.length ? items.slice(offset * 16, limit).map(label) : undefined,
        },
        ...more(end < record.body.length || limit < items.length),
      });
    }
    const matches = key === "all" ? this.visible : this.search(key);
    const limit = (offset + 1) * 8;
    return JSON.stringify({ matches: matches.slice(offset * 8, limit).map(row), ...more(limit < matches.length) });
  }
}
