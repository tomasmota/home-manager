import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { messageSource, redact, referenceHeader } from "./sources.ts";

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
export interface Topic extends Idea { sources: string[] }
export interface Summary {
  goal: string;
  takeaway: string;
  changed: string;
  open: string;
  topics: Topic[];
}
export interface Snapshot extends Summary { through: string; updatedAt: string }
export interface Input {
  sources: Source[];
  previous?: Snapshot;
  goal?: string;
  hidden: Idea[];
  nextId: number;
}
export type Change =
  | { type: "enable"; enabled: boolean }
  | { type: "goal"; goal?: string }
  | { type: "snapshot"; value: Snapshot }
  | { type: "hide"; id: number }
  | { type: "undo" }
  | { type: "import"; item: Idea };
export const entryType = "dev.tomasmota.overview";
export interface Lookup { query?: string; id?: number }
export type Status = "idle" | "updating" | "error";
export interface Widget { status: Status; enabled: boolean; title: string }
export interface Action {
  type: "reference" | "ask" | "launch" | "keep" | "hide" | "undo" | "retry" | "source" | "goal" | "pause";
  id?: number;
  origin?: string;
  key?: string;
}
export interface PanelView {
  status: Status;
  enabled: boolean;
  goal: string;
  pinned: boolean;
  takeaway: string;
  changed: string;
  open: string;
  updatedAt: string;
  fresh: boolean;
  topics: Topic[];
  items: Idea[];
  sources: Omit<Source, "text">[];
  reading?: Source;
  kept: Kept[];
  origin: string;
  undo?: string;
  library: boolean;
}

type Legacy = { type: "offer"; ideas: Idea[] } | { type: "dismiss"; id: number } | { type: "undo" };
export const reference = (item: Idea) => `[@${item.title} · ${String(item.id).padStart(2, "0")}]`;
export const titleKey = (title: string) => title.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const emptyBrief = { goal: "", takeaway: "", changed: "", open: "" };
const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit) + "…" : text;
const index = ({ id, title, why }: Idea) => ({ id, title: clip(title, 160), why: clip(why, 480) });

// A branch is a journal: snapshots revise the explanation, never the originals.
// Keep archived topics addressable by exact chip even when folded out of the brief.
export class Deck {
  enabled = false;
  goal?: string;
  nextId = 1;
  readonly hidden: Idea[] = [];
  private brief?: Snapshot;
  private readonly records = new Map<number, Idea | Topic>();
  private readonly originals = new Map<string, Source>();
  private visibleSources?: Source[];
  private readonly noteKeys = new Map<number, string>();
  private readonly hiddenKeys = new Set<string>();
  private readonly hiddenTitles = new Set<string>();

  constructor(branch: readonly SessionEntry[]) {
    const start = branch.findLastIndex(entry => entry.type === "reset_boundary") + 1;
    for (let i = start; i < branch.length; i++) {
      const entry = branch[i];
      if (entry.type === "custom") {
        if (!entry.data) continue;
        if (entry.customType === entryType) this.apply(entry.data as Change);
        if (entry.customType === "dev.tomasmota.aside") {
          const change = entry.data as Legacy;
          if (change.type === "offer") {
            for (const item of change.ideas) this.note(item, `${entry.id}:${item.id}`, entry.timestamp);
          } else if (change.type === "dismiss") this.apply({ type: "hide", id: change.id });
          else if (change.type === "undo") this.apply(change);
        }
      } else {
        const source = messageSource(entry);
        if (source) this.originals.set(source.key, source);
      }
    }
  }

  private note({ id, title, why, body }: Idea, key: string, at = "") {
    this.nextId = Math.max(this.nextId, id + 1);
    if (this.records.has(id) || this.hiddenTitles.has(titleKey(title))) return;
    const item = { id, title: redact(title), why: redact(why), body: redact(body) };
    this.records.set(id, item);
    this.noteKeys.set(id, key);
    this.originals.set(key, { key, kind: "note", title: item.title, text: item.body, at });
    this.visibleSources = undefined;
  }

  private accept(value: Snapshot) {
    const topics: Topic[] = [];
    for (const { id, title, why, body, sources } of value.topics) {
      this.nextId = Math.max(this.nextId, id + 1);
      if (this.hidden.some(item => item.id === id) || this.hiddenTitles.has(titleKey(title)) ||
          sources.some(key => this.hiddenKeys.has(key))) continue;
      const topic = {
        id, title: this.records.get(id)?.title ?? redact(title), why: redact(why), body: redact(body),
        sources: sources.filter(key => this.originals.has(key)),
      };
      if (!topic.sources.length) continue;
      this.records.set(id, topic);
      topics.push(topic);
    }
    const { goal, takeaway, changed, open, updatedAt, through } = value;
    const brief = topics.length === value.topics.length
      ? { goal: redact(goal), takeaway: redact(takeaway), changed: redact(changed), open: redact(open) }
      : emptyBrief;
    this.brief = { ...brief, updatedAt, through, topics };
  }

  apply(change: Change): void {
    switch (change.type) {
      case "enable": this.enabled = change.enabled; return;
      case "import": this.note(change.item, `import:${change.item.id}`); return;
      case "snapshot": this.accept(change.value); return;
      case "goal": this.goal = change.goal ? redact(change.goal) : undefined; break;
      case "hide": {
        const item = this.find(change.id);
        if (!item) return;
        this.hidden.push(item);
        this.hiddenTitles.add(titleKey(item.title));
        const key = this.noteKeys.get(item.id);
        if (key) {
          this.hiddenKeys.add(key);
          this.visibleSources = undefined;
        }
        // Aggregates can name this item even if we drop its card and citations.
        if (this.brief) this.brief = { ...this.brief, ...emptyBrief, through: "" };
        return;
      }
      case "undo": {
        const item = this.hidden.pop();
        if (!item) return;
        this.hiddenTitles.delete(titleKey(item.title));
        const key = this.noteKeys.get(item.id);
        if (key) {
          this.hiddenKeys.delete(key);
          this.visibleSources = undefined;
        }
        break;
      }
    }
    // User edits need a new pass even when the last transcript entry is unchanged.
    if (this.brief) this.brief = { ...this.brief, through: "" };
  }

  get sources(): Source[] {
    if (!this.visibleSources) {
      this.visibleSources = [];
      for (const source of this.originals.values()) if (!this.hiddenKeys.has(source.key)) this.visibleSources.push(source);
    }
    return this.visibleSources;
  }

  private visible(item: Idea | Topic) {
    if (!this.hidden.length) return true;
    if (this.hiddenTitles.has(titleKey(item.title))) return false;
    // A previous explanation of a now-hidden note can itself quote the note.
    return !("sources" in item && item.sources.some(key => this.hiddenKeys.has(key)));
  }

  get items(): Idea[] {
    return [...this.records.values()].filter(item => this.visible(item));
  }

  get topics(): Topic[] {
    const topics = this.brief?.topics ?? [];
    return this.hidden.length ? topics.filter(item => this.visible(item)) : topics;
  }

  get snapshot(): Snapshot | undefined {
    return this.brief && this.hidden.length ? { ...this.brief, topics: this.topics } : this.brief;
  }

  get fresh(): boolean {
    const through = this.brief?.through;
    return !!through && through === this.sources.at(-1)?.key;
  }

  find(id: number) {
    const item = this.records.get(id);
    return item && this.visible(item) ? item : undefined;
  }

  input(): Input {
    return { sources: this.sources, previous: this.snapshot, goal: this.goal, hidden: this.hidden, nextId: this.nextId };
  }

  // Match the exact name AND number. Never resolve a recalled draft to a
  // different idea just because a new conversation also has an item 01.
  *mentions(text: string) {
    if (!text.includes("[@")) return;
    for (const m of text.matchAll(/\[@[^\]\n]+ · (\d+)\]/gu)) {
      const idea = this.find(Number(m[1]));
      if (idea && reference(idea) === m[0]) yield { idea, from: m.index, to: m.index + m[0].length };
    }
  }

  context(text: string): string | undefined {
    const items = new Set<Idea>();
    for (const { idea } of this.mentions(text)) items.add(idea);
    if (items.size) return referenceHeader + JSON.stringify([...items]);
  }

  private sourceKeys(item: Idea | Topic): string[] {
    if ("sources" in item) return item.sources;
    const key = this.noteKeys.get(item.id);
    return key === undefined ? [] : [key];
  }

  lookup({ id, query }: Lookup, status: Status): string {
    const brief = this.snapshot;
    const state = {
      status, enabled: this.enabled, updatedAt: brief?.updatedAt ?? "",
      fresh: this.fresh,
      goal: clip(this.goal ?? brief?.goal ?? "", 1200), pinned: !!this.goal,
    };
    if (id !== undefined) {
      const item = this.find(id);
      if (!item) return JSON.stringify({ ...state, item: null });
      const sources = [];
      for (const key of this.sourceKeys(item)) {
        const source = this.originals.get(key);
        if (!source) continue;
        const { kind, title, text, at } = source;
        sources.push({ key, kind, title: clip(title, 160), at, excerpt: clip(text, 640) });
        if (sources.length === 8) break;
      }
      return JSON.stringify({ ...state, item, sources });
    }
    const topics = brief?.topics ?? [];
    const needle = query && titleKey(query);
    if (needle) {
      const matches = (item: Idea) => titleKey(item.title).includes(needle) || titleKey(item.why).includes(needle) ||
        titleKey(item.body).includes(needle);
      const current = topics.filter(matches);
      const open = brief && titleKey(brief.open).includes(needle) ? clip(brief.open, 1600) : undefined;
      const results = current.length || open ? current : this.items.filter(matches);
      return JSON.stringify({ ...state, open, matches: results.slice(0, 6).map(item => {
        const pos = item.body.toLowerCase().indexOf(needle);
        const excerpt = pos < 0 ? undefined : clip(item.body.slice(Math.max(0, pos - 120)), 480);
        return { ...index(item), excerpt };
      }) });
    }
    const items = this.items.filter(item => !topics.some(topic => topic.id === item.id)).slice(-12)
      .map(({ id, title }) => ({ id, title: clip(title, 160) }));
    return JSON.stringify({
      ...state, takeaway: clip(brief?.takeaway ?? "", 1200), changed: clip(brief?.changed ?? "", 1200),
      open: clip(brief?.open ?? "", 1600), topics: topics.slice(0, 12).map(index), items,
    });
  }
}
