import { jsx, type JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import type { Choice, Idea, Point } from "./model.ts";
import type { Act, Widget } from "./session.ts";
import css from "./view.css" with { type: "text" };

installNativeStylesheet("circle-back", css);

function group(cls: string, children: JSXNode[], key?: string) {
  return jsx("el", { tag: "div", class: cls, children, key });
}
function label(cls: string, text: string) {
  return jsx("el", { tag: "span", class: cls, text, title: text });
}
function key(item: Idea) {
  return `${"origin" in item ? item.origin : "local"}-${item.id}`;
}
function name(item: Choice) {
  return item.ordinal === undefined ? item.title : `#${item.ordinal}  ${item.title}`;
}
function searchPreview(item: Choice, excerpt?: string) {
  if (!excerpt) return item.why;
  // A body excerpt can begin with the numbered Markdown heading already on screen.
  const at = excerpt.indexOf(item.title);
  if (at < 0 || !/^[\s#*`_+|\d.):–—-]*$/.test(excerpt.slice(0, at))) return excerpt;
  const rest = excerpt.slice(at + item.title.length);
  const separator = /^(?:\*\*|__|`)?(?:\s*[.:|–—-])?(?:\s+|$)/.exec(rest);
  return separator ? rest.slice(separator[0].length) : excerpt;
}

const states = { mentioned: "Mentioned", skipped: "Skipped", later: "Later" };
const sources = { user: "Your message", answer: "Full reply", note: "Notes" };

export function render(widget: Widget, act: Act): JSXNode {
  const { expanded, page, points, group: original, selected, reading } = widget;
  const active = selected && key(selected);

  function button(action: Parameters<Act>[0], content: string | JSXNode[], title: string, item?: Idea) {
    const role = `circle.${action}`;
    const busy = action === "launch" && widget.launching;
    return jsx("el", {
      tag: "button", class: `cb-btn cb-${action}`, role, key: role, title, aria: title,
      attrs: action === "toggle" ? { "aria-expanded": expanded } : undefined,
      ...(typeof content === "string" ? { text: content } : { children: content }),
      actions: busy ? undefined : { click: role },
      onAction: (clicked: string) => { if (!busy && clicked === role) act(action, item); },
    });
  }

  function tools(item: Choice, current: boolean) {
    const buttons = [button("reference", "Reference", `Insert ${name(item)} into your draft without sending`, item)];
    if (!reading) buttons.push(button("read", "Read original", `Read ${name(item)}`, item));
    if (current) {
      const secondary = [
        button("ask", "Ask", "Draft a /btw question without sending", item),
        button("launch", widget.launching ? "Opening…" : "New session", "Open a new chat with an unsent reference", item),
        button("keep", widget.saved ? "Unkeep" : "Keep", widget.saved ? "Remove from Kept" : "Keep across chats", item),
      ];
      if (page !== "kept") secondary.push(button("hide", "Hide", `Hide ${name(item)} in this chat`, item));
      buttons.push(group("cb-secondary", secondary));
    }
    return group("cb-tools", buttons);
  }

  function row(item: Choice, point?: Point) {
    const id = key(item);
    const current = active === id;
    const summary: JSXNode[] = [];
    const context = point && (page === "items" ? sources[point.kind] : point.title);
    if (context && context !== item.title) summary.push(label("cb-context", context));
    const heading = [label("cb-name", item.title)];
    if (item.ordinal !== undefined) heading.unshift(label("cb-ordinal", `#${item.ordinal}`));
    if (item.state) heading.push(label("cb-state", states[item.state]));
    summary.push(jsx("el", { tag: "span", class: "cb-heading", children: heading }));
    const why = page === "search" ? searchPreview(item, point?.reason) : item.why;
    const reason = page === "search" ? undefined : point?.reason;
    if ((page !== "items" || current) && why && why !== item.title && why !== context && why !== reason) {
      summary.push(label("cb-why", why));
    }
    if (reason && reason !== item.title && reason !== context) summary.push(label("cb-reason", reason));

    const line = [button("select", summary, `Select ${name(item)}`, item)];
    if (page !== "items" && point?.items.length) {
      const count = point.items.length;
      line.push(button("items", count === 1 ? "1 item" : `All ${count} items`, `Browse ${point.title} in original order`, item));
    }
    const content = [group("cb-line", line)];
    if (current || page !== "items") content.push(tools(item, current));
    return group(current ? "cb-row cb-current" : "cb-row", content, id);
  }

  const home = page === "home" && !reading;
  const toggle = button("toggle", home || !expanded ? "Circle back" : "Close", expanded ? "Collapse Circle back" : "Circle back");
  const children: JSXNode[] = [];
  if (!expanded) {
    children.push(toggle);
  } else {
    const head: JSXNode[] = [];
    if (home) head.push(toggle);
    else {
      const caption = reading && selected ? name(selected)
        : page === "kept" ? "Kept across chats"
        : page === "search" ? `${points.length} result${points.length === 1 ? "" : "s"} for “${widget.query}”`
        : "Original list";
      head.push(button("back", "Back", "Go back"), label("cb-caption", caption));
    }
    if (home || (page === "search" && !reading)) head.push(button("search", "Search", "Search this chat by phrase or list number"));
    if (home) head.push(button("kept", "Kept", "Browse items kept across chats"));
    else head.push(toggle);
    children.push(group(home ? "cb-head cb-home" : "cb-head", head));

    if (reading && selected) {
      // History is untrusted. Show the entire original as inert, wrapping text, never live Markdown.
      children.push(jsx("scroll", {
        role: "circle.original", key: `read-${active}`, variant: "bar", max: { h: "12lines" },
        children: [jsx("el", { tag: "div", class: "cb-body", text: selected.body })],
      }), tools(selected, true));
    } else if (original && page === "items" || points.length) {
      const rows = page === "items" && original
        ? [row(original, original), ...original.items.map(item => row(item))]
        : points.map(point => row(point.lead ?? point, point));
      children.push(jsx("scroll", {
        role: "circle.points", key: `${page}-${original?.id ?? widget.query ?? ""}`, variant: "bar", max: { h: "15lines" },
        children: [group("cb-list", rows)],
      }));
    } else {
      children.push(label("cb-empty", page === "kept" ? "Keep an item to find it here across chats."
        : page === "search" ? "No matches. Try a phrase or a list number like #3." : "No earlier messages to revisit."));
    }
    if (widget.undo) children.push(group("cb-notice", [
      label("cb-hidden", `Hidden: ${widget.undo}`), button("undo", "Undo", `Restore ${widget.undo}`),
    ]));
  }
  return jsx("el", {
    tag: "section", role: "circle", aria: "Circle back", class: expanded ? "cb cb-open" : "cb cb-compact", children,
  });
}
