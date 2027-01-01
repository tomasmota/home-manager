interface Passage {
  start: number;
  end?: number;
  ordinal?: number;
  label: string;
  detail?: string;
}
type Open = Passage & { depth: number; level: number };
type Section = Open & { parent?: Section; prose?: boolean };

const numbered = /^(\*\*|__)?#?(\d{1,3})(?:[.):]|\s*[-–—])(\*\*|__)?\s+(.+)$/;
const divider = /^\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/;
const strong = /^(\*\*|__)(.+?)\1(.*)$/;

function plain(s: string, limit = 96) {
  const text = s.replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*`]|__/g, "").trim();
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

function describe(part: Passage, body: string) {
  const bold = strong.exec(part.label);
  const split = bold ? null : /^(.+?)(?:[.:]\s+|\s+[-–—]\s+)(.+)$/.exec(part.label);
  const title = bold ? bold[2].replace(/[:.]$/, "") : split?.[1] ?? part.label;
  const rest = bold ? bold[3].replace(/^\s*[:.\-–—]?\s*/, "") : split?.[2];
  const detail = rest || part.detail || body.match(/\n\s*(\S[^\r\n]*)/)?.[1] || "";
  const why = /^(?::::|```|~~~)/.test(detail) ? "" : plain(detail.replace(/^[-+*]\s+/, ""), 200);
  return { ...(part.ordinal !== undefined && { ordinal: part.ordinal }), title: plain(title), why, body };
}

function numberedParts(sections: Passage[], entries: Passage[], rows: Passage[]) {
  // A later recap isn't an index. Keep restarts: an ordinal identifies neither
  // a unique passage nor a unique slot in the index.
  const cutoff = sections.at(-1)?.start ?? Infinity;
  let index = sections;
  for (const source of [entries, rows]) {
    if (source.length <= index.length) continue;
    const candidate = source.filter(part => part.ordinal !== undefined && part.start < cutoff);
    if (candidate.length > index.length) index = candidate;
  }
  if (index === sections || !sections.length) return index;

  // Replace matching occurrences in index order, even if the details are
  // presented in a different order. Don't merge unrelated sequences.
  const positions = new Map<number | undefined, number[]>();
  for (let i = index.length - 1; i >= 0; i--) {
    const ordinal = index[i].ordinal, slots = positions.get(ordinal);
    if (slots) slots.push(i);
    else positions.set(ordinal, [i]);
  }
  for (const detail of sections) {
    const i = positions.get(detail.ordinal)?.pop();
    if (i === undefined || index[i].start > detail.start) return sections;
    index[i] = detail;
  }
  return index;
}

function namedParts(headings: Section[]) {
  const groups = new Map<string, Section[]>();
  for (const part of headings) {
    if (!part.prose) continue;
    const key = `${part.parent?.start}:${part.depth}:${part.level}`;
    const peers = groups.get(key);
    if (peers) peers.push(part);
    else groups.set(key, [part]);
  }
  for (const peers of groups.values()) {
    if (peers.length >= 2 && new Set(peers.map(part => plain(part.label).toLowerCase())).size === peers.length) return peers;
  }
  return [];
}

export function outline(text: string) {
  const sections: Passage[] = [], named: Section[] = [], entries: Passage[] = [], rows: Passage[] = [];
  let section: Section | undefined, entry: (Open & { block: boolean }) | undefined;
  let fence = "", depth = 0, table = false, end = 0;

  // Track offsets, not reconstructed Markdown. A closing directive ends only
  // passages opened inside it; cards and code inside a passage stay verbatim.
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    const raw = match[0], line = raw.trim();
    if (!line) continue;
    const start = match.index, previous = end;
    const gap = start > previous + (text[previous] === "\r" ? 2 : 1);
    end = start + raw.length;
    const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (fence) {
      if (marker === line && line.startsWith(fence)) fence = "";
      continue;
    }
    if (marker) { fence = marker; table = false; continue; }

    if (table && !gap && line.includes("|")) {
      const cells = line.replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(cell => cell.trim());
      const index = /^#?(\d{1,3})[.)]?$/.exec(plain(cells[0]));
      const column = index ? 1 : 0;
      const label = cells[column];
      if (label && section?.ordinal === undefined) rows.push({
        start, end, ordinal: index ? Number(index[1]) : undefined, label, detail: cells.slice(column + 1).join(" · "),
      });
      continue;
    }
    table = divider.test(line);
    if (table) continue;

    const closing = line === ":::";
    if (closing) depth = Math.max(0, depth - 1);
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    const content = heading?.[2] ?? bullet?.[1] ?? line;
    const number = numbered.exec(content);
    const bold = strong.exec(line);
    const item = number || bullet || bold;
    const indent = raw.indexOf(line);
    const rule = /^(?:-{3,}|\*{3,}|_{3,})$/.test(line);
    while (section && depth <= section.depth &&
        (depth < section.depth || rule || (heading && heading[1].length <= section.level))) {
      section.end = previous;
      section = section.parent;
    }
    if (entry && depth <= entry.depth &&
        (depth < entry.depth || rule || heading || (indent <= entry.level && (item || (gap && !entry.block))))) {
      entry.end = previous;
      entry = undefined;
    }
    if (closing || rule) continue;
    if (line.startsWith(":::")) { depth++; continue; }
    if (section?.ordinal !== undefined) continue;
    if (!item && !heading) {
      if (section && !entry && depth === section.depth && !line.includes("|")) section.prose = true;
      continue;
    }

    const ordinal = number ? Number(number[2]) : undefined;
    const label = number ? (number[3] ? "" : number[1] ?? "") + number[4] : content;
    if (heading) {
      section = { start, depth, level: heading[1].length, ordinal, label, parent: section };
      if (number) sections.push(section);
      else named.push(section);
    } else if (!entry) {
      entry = { start, depth, level: indent, ordinal, label, block: bold?.[3] === "" };
      entries.push(entry);
    }
  }

  if (sections.length < 2 && entries.length < 2 && rows.length < 2 && named.length < 2) return [];
  let parts = numberedParts(sections, entries, rows);
  if (parts.length < 2) parts = entries.length >= rows.length ? entries : rows;
  if (parts.length < 2 && named.length >= 2) parts = namedParts(named);
  return parts.length < 2 ? [] : parts.map(part => describe(part, text.slice(part.start, part.end ?? end)));
}
