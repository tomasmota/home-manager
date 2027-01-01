import type { Choice, Point } from "./model.ts";

type State = NonNullable<Choice["state"]>;
type Group = { point: Point; marked: number; when: number };
type Target = { group: Group; item: Choice; words: string[] };

const request = /\b(?:brainstorm|audit|review|list|rank|compare|suggest|recommend|ideas|options|choices|alternatives|approaches|findings|suggestions|recommendations|ways|improvements|what (?:would|could|should|can) (?:you|we|i) improve)\b/;
const later = /\b(?:(?<!\bor\s+)later|defer|park|postpone|shelve|not now)\b/;
const deferred = "You asked to come back later";
const skip = /\b(?:skip|ignore|drop|discard|forget|don't do|don’t do)\b/;
const revisit = /\b(?:back to|return to|resume|revisit|now)\b/;
const action = /\b(?:do|pick|choose|try|fix|take|implement|explore|discuss|prefer|like|what about|how about|go with|start with|look at|focus on)\b/;
const common = /^(?:the|and|but|for|with|from|what|else|when|where|why|how|this|that|you|can|could|would|should|are|has|was|have|been|not|let|please|just|out|all|too|first|next|then|more|back|about|things?|point|option|item|number|task|add|use|make|check|update|change|show|get)$/;

// A distinctive word can survive a spoken paraphrase. A shared word can't
// tell us which original was meant, even if one of them was more recent.
function terms(text: string) {
  return (text.toLowerCase().match(/[\p{L}][\p{L}\p{N}]{2,}/gu) ?? []).filter(word =>
    !common.test(word) && !action.test(word) && !later.test(word) && !skip.test(word) && !revisit.test(word));
}

const spoken = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const cardinal = new RegExp(`\\b(?:${spoken.join("|")})\\b`, "g");
// A sequence can trail off into dictation. A lone number needs a clear
// ending or an explicit item label, otherwise it may just be a quantity.
const selection = /(?:^|\b(?:do|take|pick|choose|try|fix|implement|skip|ignore|drop|leave|park|defer|points?|items?|options?|numbers?|what about|how about|more about|back to|go with|start with)\s+)(#?\d{1,3}(?:[\s&+]+(?:and\s+)?#?\d{1,3})*)(?=$|\s)/g;
const ending = /^(?:$|\s+(?:too|please|as well|now|first|next|later|for later|for now|instead|only|skip|ignore|because|until)\b)/;

function clauses(text: string) {
  return text.replace(/^\s*(?:[-*+>]|\d+[.)])\s+.*$/gm, "")
    .replace(cardinal, word => String(spoken.indexOf(word) + 1))
    .replace(/(\d),\s*(?=(?:and\s+)?#?\d)/g, "$1 ")
    .replace(/,\s*(skip|ignore|later)(?: it| that)?(?=\s*(?:[.!?;]|$))/g, " $1")
    .split(/[,;!?\n]|\.(?!\d)|\b(?:and|but)\s+(?=(?:do|skip|ignore|drop|leave|park|defer)\b)/);
}

function evidence(items: Choice[]) {
  const parts = [];
  for (const [state, label] of [["mentioned", "Mentioned"], ["skipped", "Skipped"], ["later", "For later"]] as const) {
    const matches = items.filter(item => item.state === state);
    if (!matches.length) continue;
    const names = matches.slice(0, matches[0].ordinal === undefined ? 2 : 6)
      .map(item => item.ordinal ?? (item.title.length > 24 ? item.title.slice(0, 23) + "…" : item.title));
    const more = matches.length - names.length;
    parts.push(`${label} ${names.join(", ")}${more ? ` +${more}` : ""}`);
  }
  return parts.join(" · ");
}

export function suggest(points: readonly (Point | null)[], states = new Map<number, State>()): Point[] {
  states.clear();
  const groups = new Map<Point, Group>();
  const names = new Map<string, Target | null>();
  const numbers = new Map<number, Target | null>();
  const waiting = new Map<Point, string>();
  let requested: Point | undefined, previous: Point | undefined;
  let asked = false, followUp = false;

  function groupOf(point: Point, when: number) {
    let group = groups.get(point);
    if (!group) {
      group = { point, marked: 0, when };
      groups.set(point, group);
    }
    return group;
  }

  for (const [when, point] of points.entries()) {
    if (!point) {
      // A hidden turn may have answered a request or replaced the numbering.
      numbers.clear();
      previous = undefined;
      asked = followUp = false;
      continue;
    }
    if (point.kind === "note") continue;
    if (point.kind === "user") {
      const steering: boolean = previous?.kind === "user" && !previous.items.length && asked && !followUp;
      if (!steering && previous?.kind === "user" && !previous.items.length && /\?\s*$/.test(previous.body) && !waiting.has(previous) && terms(previous.body).length) {
        groupOf(previous, when);
        waiting.set(previous, "Another message came before a reply");
      }
      const text = point.body.toLowerCase();
      asked = steering || request.test(text);
      followUp = false;
      for (const raw of clauses(text)) {
        const part = raw.trim();
        if (!part) continue;
        const state = skip.test(part) ? "skipped" : later.test(part) ? "later" : "mentioned";
        const words = names.size || waiting.size ? terms(part) : [];
        const nickname = part.match(/(?:^|\b(?:the|that) )([\p{L}\p{N}-]+) thing$/u)?.[1];
        const direct = action.test(part) || revisit.test(part) || words[0] === part || !!nickname;
        let matched = false;
        function mark(target: Target | null | undefined) {
          if (!target) return;
          const { group, item } = target;
          if (!states.has(item.id)) group.marked++;
          states.set(item.id, state);
          group.when = when;
          waiting.delete(group.point);
          matched = followUp = true;
        }
        if (numbers.size || names.size || state === "later") {
          for (const match of part.matchAll(selection)) {
            // Don't reinterpret an ambiguous number or a quantity as a name
            // or as a standalone reminder.
            matched = true;
            const run = match[1].match(/\d+/g)!;
            if (run.length === 1 && !/^(?:points?|items?|options?)\s/.test(match[0]) &&
                !ending.test(part.slice(match.index + match[0].length))) continue;
            for (const n of run) mark(numbers.get(Number(n)));
          }
        }
        if (!matched && names.size && (state !== "mentioned" || (direct && !steering))) {
          // A short nickname or an explicit rejection can stand alone. In
          // longer requests, require a second distinct word from that title.
          const subject = new Set(words);
          for (const word of subject) {
            const target = names.get(word);
            if (target && (word === nickname || subject.size === 1 || (state !== "mentioned" && word === words[0]) ||
                target.words.some(other => other !== word && subject.has(other)))) mark(target);
          }
        }
        if (state === "later" && !matched && (direct || /\b(?:park|defer|postpone|shelve|leave|come back|circle back|for later|not now)\b|^later$/.test(part))) {
          const subject = previous && (/\b(?:it|this|that)\b/.test(part) || /^(?:later|not now)$/.test(part)) ? previous : point;
          groupOf(subject, when).when = when;
          waiting.set(subject, deferred);
        } else if (state === "mentioned" && direct) {
          for (const subject of waiting.keys()) {
            if (terms(subject.title + " " + subject.body).some(word => words.includes(word))) waiting.delete(subject);
          }
        }
      }
    }

    // Steps in a reply to a selection aren't a replacement menu. A new
    // independent list starts its own numbering; names can still reach back.
    if (point.items.length > 1 && asked && !followUp) {
      const group = groupOf(point, when);
      requested = point;
      numbers.clear();
      for (const item of point.items) {
        const target = { group, item, words: terms(item.title) };
        if (item.ordinal !== undefined) numbers.set(item.ordinal, numbers.has(item.ordinal) ? null : target);
        for (const word of target.words) {
          const prior = names.get(word);
          names.set(word, prior === undefined || prior?.item === item ? target : null);
        }
      }
    }
    previous = point;
  }

  const ranked = [];
  for (const group of groups.values()) {
    const { point, marked } = group;
    const reason = waiting.get(point);
    const laterItem = marked && point.items.find(item => states.get(item.id) === "later");
    const sole = marked > 0 && point.items.length === marked + 1;
    if (!reason && !laterItem && (!marked ? point !== requested : marked === point.items.length)) continue;
    const lead = laterItem || (sole ? point.items.find(item => !states.has(item.id)) : undefined);
    const priority = laterItem || reason === deferred ? 4 : reason ? 3 : sole ? 2 : marked ? 1 : 0;
    ranked.push({ group, priority, lead, reason });
  }
  return ranked.sort((a, b) => b.priority - a.priority || b.group.when - a.group.when).slice(0, 3)
    .map(({ group: { point, marked }, lead, reason }) => {
      const items = marked ? point.items.map(item => {
        const state = states.get(item.id);
        return state ? { ...item, state } : item;
      }) : point.items;
      return { ...point, items, lead: lead && items[point.items.indexOf(lead)], reason: reason ?? (marked ? evidence(items) : "Original list") };
    });
}
